// 在留导航 第一期后端：路线、提醒、选方案、对接咨询。本文件只用 Node 22 自带的模块；数据库经 src/store.js（SQLite，或设了 DATABASE_URL 时的 PostgreSQL）。
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const createEngine = require('./engine');
const { engineFor: engineOfUser } = require('./state');
const { createStore, CODE_TTL_MS, PROOF_TTL_MS, KB_GAP_DAYS } = require('./store');
const { TEXT_NUL_MSG, PRIO } = require('./store-common');

const { EVENTS_MAX, finishProfilePatch, validateProfilePatch, validateInquiry, validateApplication, assertNoClaims, checkLicense, assertListingText, feeModelOf, LICENSE_RULES, isDate, assertNoSensitive, sensitiveLabel, normalizeEmail, maskEmail, HttpError } = require('./validate');
const assistant = require('./assistant');
const crypto = require('node:crypto');
const zlib = require('node:zlib');
const { createSender, mailConfig, deliverOutbox, TEXTS, scrub } = require('./mailer');
const { createScheduler, startReminderTimer, rkeyOf } = require('./scheduler');
const { createBilling, billingConfig, prepareFor, CHECK_METHODS, FREE, NO_REG_NO } = require('./billing');
const { createNotifier, notifyConfig } = require('./notifier');
const aicost = require('./aicost');
const { fakeLlmConfig, fakeLlm } = require('./fake-llm');
const { subLlmConfig, subLlm } = require('./sub-llm');
const { maintain, jobsConfig, retentionText } = require('./jobs');
const forms = require('./forms');
const compare = require('./compare');
const exams = require('./exams');

// 使用条款和隐私政策的版本。文本改了就改这个版本号：老用户下次打开时要重新同意，同意之前只能读取或删除自己的数据。
// TERMS_CHANGES 是给老用户看的“这次改了什么”，和版本号一起改。
const TERMS_VERSION = '2026-12-07';
const TERMS_CHANGES = '新增“长期目标”和“缴费记录”（都可选）：开始时可以回答你的长期打算、家庭类别（不问家人的姓名和证件）和学历、日语、年收、年龄等条件，用来排路线和算积分；缴费记录保存你自己记下的每期缴纳日期、方式和收据放在哪里（不记金额，不能上传图片，不收账号和卡号）。助手回答时会用到这些。我们还按天统计助手答“资料库暂无”的次数和涉及的任务编号，不带账号和对话内容。';
const HOUR = 60 * 60 * 1000;
// 服务商条款（web/provider-terms.html）的版本。条款改了就改这个版本号；入驻申请要同意当前版本。
const PROVIDER_TERMS_VERSION = '2026-11-27';
// 入驻申请：查看或修改申请用的确认 30 分钟有效；每个来源地址每天最多提交 5 次
const APPLY_PROOF_TTL_MS = 30 * 60 * 1000;
const APPLY_LIMIT = [{ max: 5, windowMs: 24 * HOUR }];
// 验证码的限流（次数存在数据库里，重启不清零）。
// “发验证码”：reqEmail 是比较紧的一档，找回按（来源地址，邮箱）计，绑定按（账号，邮箱）计——各人算各人的，
//   别人对着你的邮箱点“发送”，耗不掉你自己的次数；reqEmailAll 是每个邮箱合计的上限（绑定和找回分开计），管住发到同一个邮箱的邮件总量；
//   另外按来源地址、按账号各算一次。
// “核对验证码”按来源地址、账号算；每个验证码另外最多错 5 次（store.verifyChallenge），次数记在验证码自己那一行上，不按邮箱合计
//   （按邮箱合计的话，谁都能用自己要来的验证码把这个邮箱的次数耗光，让本人验不了）。
const EMAIL_LIMITS = {
  reqEmail: [{ max: 1, windowMs: 60 * 1000 }, { max: 5, windowMs: HOUR }, { max: 10, windowMs: 24 * HOUR }],
  reqEmailAll: [{ max: 12, windowMs: HOUR }, { max: 30, windowMs: 24 * HOUR }],
  reqIp: [{ max: 10, windowMs: HOUR }],
  reqUser: [{ max: 5, windowMs: HOUR }],
  verIp: [{ max: 30, windowMs: HOUR }],
  verUser: [{ max: 30, windowMs: HOUR }]
};
// 刚用邮箱找回登录的设备，这么久之内不能更换或解除绑定的邮箱。
// 拿到一次验证码（或一时能看到邮箱）的人因此不能马上把邮箱换成自己的；本人收到“有新设备登录”的通知后，有时间在自己的设备上让它退出。
const EMAIL_COOLDOWN_MS = 24 * HOUR;
// 同样在这段时间里，刚用邮箱找回登录的设备也不能删除账号、不能让其他设备退出（安全检查 2026-11-28 第 1 条）：
// 不然拿到一次验证码的人可以先把本人的设备踢下线，再把账号和全部数据删掉，本人只能事后收到一封通知。
// 本人在注册时用的那台设备（或更早找回、已过了这段时间的设备）上随时可以删除和让其他设备退出。

// 助手、新建账号、咨询和事件的限流（次数存在库里，重启不清零；超过返回 429 和 retry-after）。
// 来源地址按 limIp 计：IPv4 按整个地址，IPv6 按前 64 位（同一户、同一台服务器通常分到一整段，换着用里面的地址绕不过去）。
// 助手：每问一句最多调 CHAT 次模型（assistant 的 maxTurns），模型的费用按这个算。
//   chatUser 每个账号；chatIp 每个来源地址（新建账号不要钱，只按账号限的话换个账号就能接着问）；
//   全站每 24 小时最多 CHAT_DAILY_MAX 句（环境变量，默认 5000），到了先停，运维看日志里的“助手全站限额已用完”。
//   全站这一条按分钟累计（规则带 perMinute，库里每分钟一行，2026-12-10 负责人同意）：“滚动 24 小时”按分钟取整，往严的方向最多偏 1 分钟
//   （src/store-common.js 的 rateWaitOf）；每问一句在全站一把锁里最多数 1,441 行，不随每天的句数变慢。别的限流照旧一次一行、按毫秒算。
// 新建账号：每个来源地址 1 小时 30 个。
// 咨询：每次提交（一次最多三家）按账号、来源地址计；同一个账号对同一家服务商 24 小时最多 3 次；同样的内容发给同一家、对方还没关掉的，不再收。
// 事件：每个账号 1 小时 30 条、24 小时 100 条，最多存 EVENTS_MAX 条。
const WRITE_LIMITS = {
  chatUser: [{ max: 20, windowMs: 10 * 60 * 1000 }, { max: 200, windowMs: 24 * HOUR }],
  chatIp: [{ max: 60, windowMs: HOUR }, { max: 300, windowMs: 24 * HOUR }],
  signupIp: [{ max: 30, windowMs: HOUR }],
  inqUser: [{ max: 5, windowMs: HOUR }, { max: 10, windowMs: 24 * HOUR }],
  inqPair: [{ max: 3, windowMs: 24 * HOUR }],
  inqIp: [{ max: 30, windowMs: 24 * HOUR }],
  evUser: [{ max: 30, windowMs: HOUR }, { max: 100, windowMs: 24 * HOUR }],
  // 文书准备：新建草稿每个账号 1 小时 10 份、24 小时 30 份；页面上的修改（含确认助手写的稿）1 小时 120 次、24 小时 600 次；
  // 服务商保存核对每家 1 小时 200 次
  formNew: [{ max: 10, windowMs: HOUR }, { max: 30, windowMs: 24 * HOUR }],
  formUser: [{ max: 120, windowMs: HOUR }, { max: 600, windowMs: 24 * HOUR }],
  provReview: [{ max: 200, windowMs: HOUR }],
  // 缴费记录：逐期保存每个账号 1 小时 120 次、24 小时 600 次；补记（一次最多 60 期）1 小时 10 次、24 小时 30 次
  ledgerUser: [{ max: 120, windowMs: HOUR }, { max: 600, windowMs: 24 * HOUR }],
  ledgerBulk: [{ max: 10, windowMs: HOUR }, { max: 30, windowMs: 24 * HOUR }],
  // 日语考试的计划和成绩（页面和助手合计）：每个账号 1 小时 30 次、24 小时 150 次
  examUser: [{ max: 30, windowMs: HOUR }, { max: 150, windowMs: 24 * HOUR }],
  // “我今年不用申告”（邮件里的链接和“提醒”页合计）：每个账号 1 小时 20 次，只数“不用了”，改回来不限（改回来的次数不会比它多）。
  // 链接那边满了就不改、不留痕，页面不变（令牌对不对要看不出来）；这时提醒照常发，不会反过来漏掉
  taxSkip: [{ max: 20, windowMs: HOUR }]
};
const CHAT_DAILY_MAX = 5000;
// 发到“还没验证过的邮箱”的验证码（绑定新邮箱、入驻申请）全站合计每小时的上限：这两种谁都能填任意地址，
// 防止有人换着来源地址把本站当成往任意地址发信的工具。到了上限这一小时里新的绑定和申请要等一等。
const NEW_ADDR_CODES_PER_HOUR = 300;
// 限流用的来源地址：IPv4 原样（去掉 ::ffff: 前缀），IPv6 取前 64 位，写成 2001:db8:1:2::/64。认不出的写法原样返回。
function limIpOf(ip) {
  ip = String(ip || '').trim().toLowerCase().replace(/%.*$/, '');
  const m4 = /^(?:::ffff:)?(\d{1,3}(?:\.\d{1,3}){3})$/.exec(ip);
  if (m4) return m4[1];
  if (!ip.includes(':')) return ip;
  const parts = ip.split('::');
  if (parts.length > 2) return ip;
  const grp = (x) => { const g = x ? x.split(':') : []; if (g.length && g[g.length - 1].includes('.')) g.splice(g.length - 1, 1, '0', '0'); return g; }; // 末尾嵌着 IPv4 的算两段
  const h = grp(parts[0]), t = parts.length === 2 ? grp(parts[1]) : null;
  const all = t ? h.concat(Array(Math.max(0, 8 - h.length - t.length)).fill('0'), t) : h;
  if (all.length !== 8 || !all.every((g) => /^[0-9a-f]{1,4}$/.test(g))) return ip;
  return all.slice(0, 4).map((g) => parseInt(g, 16).toString(16)).join(':') + '::/64';
}

// 退订页面：不用登录、不带脚本的一小页。文字都是固定的，令牌只出现在表单的地址里（已限定为字母、数字、横线、下划线）。
const UNSUB_TOKEN = /^[A-Za-z0-9_-]{20,100}$/;
// 样式是固定的一段，CSP 里按它的哈希放行（不用 'unsafe-inline'）。
const PAGE_CSS = 'body{font:16px/1.7 system-ui,sans-serif;max-width:32em;margin:12vh auto;padding:0 20px;color:#1c2733}h1{font-size:20px}button{font:inherit;padding:10px 22px;border:0;border-radius:8px;background:#1f6feb;color:#fff;cursor:pointer}p.s{color:#5b6775;font-size:14px}';
const PAGE_CSP = "default-src 'none'; style-src '" + 'sha256-' + crypto.createHash('sha256').update(PAGE_CSS).digest('base64') + "'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'";
const page = (title, inner) => '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>' + title + ' - 在留导航</title>' +
  '<style>' + PAGE_CSS + '</style></head><body><h1>' + title + '</h1>' + inner + '</body></html>';
const UNSUB_ASK = (t) => page('退订提醒邮件', '<p>点下面的按钮后，在留导航不再向这个邮箱发期限提醒邮件。账号、已填的内容和用邮箱找回账号的功能都不受影响。</p>' +
  (t ? '<form method="post" action="/api/unsubscribe?t=' + t + '"><button type="submit" id="unsub-go">退订</button></form>' : '<p>这个退订链接不完整，请从邮件里重新打开。</p>') +
  '<p class="s">以后想再收到提醒，在应用的“账号和邮箱”里重新打开“邮件提醒”。</p>');
const UNSUB_DONE = page('已退订', '<p id="unsub-done">已退订。在留导航不会再向这个邮箱发期限提醒邮件。</p><p class="s">提醒仍然可以在应用的“提醒”页里看。以后想再收到邮件，在应用的“账号和邮箱”里重新打开“邮件提醒”。</p>');

// 确定申告那封提醒邮件里的“我今年不用申告”（2026-12-23）：和退订页同一个做法，不用登录、不带脚本，GET 只问一次、POST 才改，令牌对不对返回的页面都一样。
// y 是到期日的年份（2027 就是 2026 年分、2027 年 3 月 15 日截止），只管这一次。只在那一年的 1 月 1 日到 3 月 15 日有用（日本时间）；别的日子打开，
// 不管令牌对不对都是同一页“什么都没有改”，所以过了季节再点旧邮件里的链接不会影响别的年份。文字只说这个链接做什么，不说收件人要不要申告。
const TAX_YEAR = /^20\d{2}$/;
const taxWhat = (y) => (y - 1) + ' 年分的确定申告（' + (y - 1) + ' 年 1 月到 12 月的收入，' + y + ' 年 3 月 15 日截止）';
const taxForm = (t, y, undo, id, label) => '<form method="post" action="/api/tax-skip?t=' + t + '&amp;y=' + y + (undo ? '&amp;undo=1' : '') + '"><button type="submit" id="' + id + '">' + label + '</button></form>';
const TAX_NTA = '<p class="s">哪些情况要申告，看国税厅的页面：<a href="https://www.nta.go.jp/taxes/shiraberu/taxanswer/shotoku/1900.htm">在公司领工资的人什么时候要确定申告（日文）</a>。要不要申告我们不判断；拿不准的先不要点，请问税务署或税理士。</p>';
// 两句都对谁都一样写：点过以后再打开邮件里的链接，看到的还是问的那一页，要在这里找得到怎么改回来
const TAX_LOCAL = '<p class="s">这里说的只是所得税的确定申告；不用做的人，有时还要向市区町村申报住民税，请问住处的市区町村窗口。</p>';
const TAX_APP = '<p class="s">也可以在应用的<a href="/#reminders">“提醒”页</a>里改。</p>';
const TAX_ASK = (t, y) => page('我今年不用申告', '<p>点下面的按钮后，在留导航不再提醒你' + taxWhat(y) + '，邮件里和应用的“提醒”页里都不再出现。</p>' + taxForm(t, y, false, 'tax-skip-go', '今年不用申告，别再提醒') +
  '<p>已经点过、想改回来：<a id="tax-undo-link" href="/api/tax-skip?t=' + t + '&amp;y=' + y + '&amp;undo=1">继续提醒我确定申告</a></p>' +
  TAX_NTA + TAX_LOCAL + '<p class="s">只管这一次，明年到时候还会再提醒；在留期限、届出、保险这些别的提醒不受影响。</p>' + TAX_APP);
const TAX_UNDO_ASK = (t, y) => page('继续提醒我确定申告', '<p>点下面的按钮后，在留导航照常提醒你' + taxWhat(y) + '。</p>' + taxForm(t, y, true, 'tax-undo-go', '改回来，继续提醒我'));
const TAX_DONE = (t, y) => page('不再提醒了', '<p id="tax-skip-done">好的，不再提醒你' + taxWhat(y) + '。明年到时候还会再提醒；别的提醒照旧。</p><p>点错了，或者后来发现还是要申告：</p>' + taxForm(t, y, true, 'tax-undo-go', '改回来，继续提醒我') +
  TAX_LOCAL + TAX_APP);
const TAX_UNDONE = (t, y) => page('已改回来', '<p id="tax-undo-done">好的，照常提醒你' + taxWhat(y) + '。</p><p class="s">开着邮件提醒的，还没到的那几封照常发；已经过了的不补发。任务“年末调整和确定申告”标了已完成的，要先在应用里取消完成，才会再提醒。</p>');
const TAX_BAD = page('链接不完整', '<p>这个链接不完整，什么都没有改。请从邮件里重新打开，或者在应用的“提醒”页里选。</p>');
const TAX_OFF = (y) => page('这个链接现在用不了', '<p id="tax-skip-off">这个链接只管' + taxWhat(y) + '的提醒，只在 ' + y + ' 年 1 月 1 日到 3 月 15 日有用。现在什么都没有改，别的年份的提醒也不受影响。</p>');

// 提醒邮件的设置（npm start 和 npm run remind 共用）。env 是环境变量那样的对象；设置不对就抛错，不启动。
// APP_URL：邮件里“打开在留导航”和退订链接用的地址。接了真实发信（http、smtp）时必须填，不然发出去的链接指向 localhost。
// CHAT_DAILY_MAX：助手全站每 24 小时最多回答几句（1 至 1000000，默认 5000；滚动 24 小时，按分钟取整）。写错了不启动。
function chatDailyMaxOf(env) {
  const v = env && env.CHAT_DAILY_MAX;
  if (v == null || v === '') return CHAT_DAILY_MAX;
  const n = Number(v);
  if (!Number.isInteger(n) || n < 1 || n > 1000000) throw new Error('CHAT_DAILY_MAX 须是 1 到 1000000 的整数');
  return n;
}

function reminderConfig(env, sender) {
  env = env || {};
  const raw = env.APP_URL || '';
  if (raw && !/^https?:\/\/[^\s/?#]+(\/[^\s?#]*)?$/.test(raw)) throw new Error('APP_URL 须是 http:// 或 https:// 开头的地址，不带参数');
  if (!raw && sender && !sender.dev) throw new Error('MAIL_SENDER=' + sender.name + ' 时需要配置 APP_URL（邮件里的链接要用）');
  const num = (name, def, min, max) => { if (env[name] == null || env[name] === '') return def; const n = Number(env[name]); if (!Number.isInteger(n) || n < min || n > max) throw new Error(name + ' 须是 ' + min + ' 到 ' + max + ' 的整数'); return n; };
  if (env.REMINDERS_ENABLED != null && !['', '0', '1'].includes(env.REMINDERS_ENABLED)) throw new Error('REMINDERS_ENABLED 须是 1 或 0');
  return { appUrl: (raw || 'http://localhost:' + (+env.PORT || 8787)).replace(/\/+$/, ''), enabled: env.REMINDERS_ENABLED === '1', intervalMin: num('REMINDER_INTERVAL_MIN', 60, 1, 1440), hour: num('REMINDER_HOUR', 9, 0, 23) };
}

// 服务商新咨询通知的退订页（同上，不带脚本）
const PUNSUB_ASK = (t) => page('关闭新咨询通知', '<p>点下面的按钮后，在留导航不再向这个邮箱发新咨询通知。工作台、账单邮件都不受影响。</p>' +
  (t ? '<form method="post" action="/api/provider-unsubscribe?t=' + t + '"><button type="submit" id="punsub-go">关闭通知</button></form>' : '<p>这个链接不完整，请从邮件里重新打开。</p>') +
  '<p class="s">以后想再收到通知，在服务商工作台里重新打开“新咨询通知”。</p>');
const PUNSUB_DONE = page('已关闭通知', '<p id="punsub-done">已关闭。在留导航不会再向这个邮箱发新咨询通知。</p><p class="s">新咨询仍然可以在服务商工作台里看。</p>');

// 管理员令牌。ADMIN_TOKENS 写成“名字:令牌,名字:令牌”（也可以传 { 名字: 令牌 } 对象），名字记进留痕和审核记录（谁批准、谁核对、谁确认入账）。
// 名字是 1 至 32 个小写字母、数字、横线、下划线，令牌至少 24 个字符。写错了就抛错，不启动。ADMIN_TOKEN 继续可用，名字记为 admin。
// 运维相关的设置（npm start 读）：LOG_REQUESTS（1 或 0，默认 1）写请求日志；SHUTDOWN_TIMEOUT_MS（1000 至 120000，默认 25000）停机时最多等手上的请求多久。
// compose.yaml 的 stop_grace_period（ECS 的 stopTimeout）要比它长，不然没等完就被强制结束。
// KEEPALIVE_TIMEOUT_MS（1000 至 290000，不设时用 Node 的默认 5 秒）：连接空闲多久后由服务器关掉。放在 AWS 的负载均衡（ALB）后面时
//   要比 ALB 的空闲超时长（deploy/aws 里 ALB 是 150 秒、这里设 160000）：不然服务器先关了 ALB 还在复用的连接，用户偶尔看到 502。
//   headersTimeout 跟着设成它加 1 秒（Node 的说明：要比 keepAliveTimeout 长）。
// PROXY_REQUEST_ID（1 或 0，默认 1）：TRUST_PROXY=1 时用不用反向代理给的 X-Request-Id。Caddy 每个请求都自己生成一个（deploy/Caddyfile），
//   ALB 不生成、会把客户端自己带的原样转过来，所以 AWS 上设 0：一律自己生成（docs/ops.md 第 12 节）。
function opsConfig(env) {
  env = env || {};
  if (env.LOG_REQUESTS != null && !['', '0', '1'].includes(env.LOG_REQUESTS)) throw new Error('LOG_REQUESTS 须是 1 或 0');
  let t = 25000;
  if (env.SHUTDOWN_TIMEOUT_MS != null && env.SHUTDOWN_TIMEOUT_MS !== '') { t = Number(env.SHUTDOWN_TIMEOUT_MS); if (!Number.isInteger(t) || t < 1000 || t > 120000) throw new Error('SHUTDOWN_TIMEOUT_MS 须是 1000 到 120000 的整数（毫秒）'); }
  let ka = null;
  if (env.KEEPALIVE_TIMEOUT_MS != null && env.KEEPALIVE_TIMEOUT_MS !== '') { ka = Number(env.KEEPALIVE_TIMEOUT_MS); if (!Number.isInteger(ka) || ka < 1000 || ka > 290000) throw new Error('KEEPALIVE_TIMEOUT_MS 须是 1000 到 290000 的整数（毫秒）'); }
  if (env.PROXY_REQUEST_ID != null && !['', '0', '1'].includes(env.PROXY_REQUEST_ID)) throw new Error('PROXY_REQUEST_ID 须是 1 或 0');
  return { logRequests: env.LOG_REQUESTS !== '0', shutdownTimeoutMs: t, keepAliveTimeoutMs: ka, proxyRequestId: env.PROXY_REQUEST_ID !== '0' };
}

function adminTokens(v) {
  if (v == null || v === '') return [];
  const pairs = typeof v === 'string' ? v.split(',').map((x) => x.trim()).filter(Boolean).map((x) => { const i = x.indexOf(':'); return i < 0 ? [x, ''] : [x.slice(0, i), x.slice(i + 1)]; }) : Object.entries(v);
  const out = [], seen = new Set();
  for (const [name, token] of pairs) {
    if (!/^[a-z0-9_-]{1,32}$/.test(name)) throw new Error('ADMIN_TOKENS 的名字须是 1 至 32 个小写字母、数字、横线或下划线（写法：名字:令牌,名字:令牌）');
    if (typeof token !== 'string' || token.length < 24 || /[\s,]/.test(token)) throw new Error('ADMIN_TOKENS 里 ' + name + ' 的令牌至少 24 个字符，不能有空白和逗号');
    if (seen.has(name)) throw new Error('ADMIN_TOKENS 里的名字 ' + name + ' 重复了');
    seen.add(name); out.push({ name, token });
  }
  return out;
}

class Html { constructor(text) { this.text = text; } }

// ---- 安全相关的响应头（每个响应都带） ----
// 网页：脚本和样式只从本站的文件加载（web/*.js、web/*.css），不允许内联脚本、内联样式和 on…= 属性，不连别的站点，不允许被嵌进别的页面。
// 接口返回的 JSON 也带同一套（浏览器直接打开接口地址时一样受限）。退订页（不带脚本的小页面）用自己的一条，按样式的哈希放行。
const CSP = "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; connect-src 'self'; manifest-src 'self'; form-action 'self'; base-uri 'none'; object-src 'none'; frame-ancestors 'none'";
const SECURITY_HEADERS = {
  'content-security-policy': CSP,
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer', // 退订链接、服务商工作台的地址里有令牌，跳到官方页面时一律不带来源
  'x-frame-options': 'DENY', // 老浏览器不认 frame-ancestors
  'permissions-policy': 'camera=(), microphone=(), geolocation=(), payment=(), usb=()',
  'cross-origin-opener-policy': 'same-origin',
  'cross-origin-resource-policy': 'same-origin'
};
// HSTS：只在 TRUST_PROXY=1 且反向代理说这次是 HTTPS（X-Forwarded-Proto 的最后一段是 https）时发。直接用 http 访问时发了也没有用。
const HSTS = 'max-age=31536000';
// 静态文件：文件名没有带内容的哈希，所以不让浏览器直接用缓存，每次带着 ETag 问一下（没变就是 304，不重新下载），发布新版本后马上生效。
const STATIC_CACHE = 'no-cache';
// 静态文件放在内存里：同一个版本（ETag 不变）只读一次盘；文字类的文件（HTML、JS、CSS、JSON、SVG）1KB 以上再存一份 gzip，
// 浏览器的 Accept-Encoding 里有 gzip（q 不为 0）时发压缩的（首页的 index.js 约 80KB，压缩后约 29KB）。大于 STATIC_MEM_MAX 的文件照旧按流发、不压缩。
const STATIC_MEM_MAX = 2 * 1024 * 1024;
const COMPRESSIBLE = new Set(['.html', '.js', '.css', '.json', '.svg']);
// 网页的脚本和样式发出去之前去掉“整行都是注释”的行（源文件不动；换成空行，浏览器报错的行号不变）。首页压缩后少约 8KB。
// 只认一整行：// 开头的行，和 CSS 里一行写完的 /* … */。网页的脚本不用反引号的多行文字（test/ops.test.js 查），所以不会误删。
function leanWeb(ext, body) {
  if (ext === '.js') return Buffer.from(body.toString('utf8').replace(/^[ \t]*\/\/.*$/gm, ''));
  if (ext === '.css') return Buffer.from(body.toString('utf8').replace(/^[ \t]*\/\*(?:(?!\*\/).)*\*\/[ \t]*$/gm, ''));
  return body;
}
function acceptsGzip(h) {
  return String(h || '').split(',').some((part) => {
    const [name, ...params] = part.trim().toLowerCase().split(';').map((x) => x.trim());
    if (name !== 'gzip' && name !== '*') return false;
    const q = params.find((x) => x.startsWith('q='));
    return !q || Number(q.slice(2)) > 0;
  });
}

// 请求体里（任意深度的键和值）有没有空字符 U+0000
function hasNul(v) {
  if (typeof v === 'string') return v.includes('\0');
  if (Array.isArray(v)) return v.some(hasNul);
  if (v && typeof v === 'object') return Object.keys(v).some((k) => k.includes('\0') || hasNul(v[k]));
  return false;
}

// ---- 请求日志 ----
// 一行一个 JSON：时间、请求编号、方法、路由的模板（/api/users/:id/plan，不是真实地址）、状态码、耗时。
// 不写请求体、查询参数（退订链接的令牌在查询参数里）、令牌、邮箱；来源地址只在 TRUST_PROXY=1 时写，并且截短（IPv4 去掉最后一段，IPv6 只留前 3 段）。
// 路由模板：已知的固定段原样写，其余（账号编号、节点编号、申请编号等）按前一段换成参数名，所以日志里不会出现用户能随意写进去的内容。
const ROUTE_WORDS = new Set(['admin', 'reject', 'old', 'verify', 'reminders', 'run', 'me', 'invoices', 'inquiries', 'code', 'providers', 'done', 'void', 'status', 'request-changes', 'reply', 'paid', 'approve', 'active', 'notify', 'webhook', 'recover', 'outbox', 'open', 'categories', 'billing', 'applications', 'users', 'unsubscribe', 'tax-skip', 'terms', 'provider-unsubscribe', 'provider-terms', 'provider-claim', 'provider-apply', 'provider', 'options', 'nodes', 'links', 'health', 'ready', 'event-types', 'auth', 'consent', 'email', 'sessions', 'events', 'state', 'profile', 'tasks', 'plan', 'advice', 'pr-check', 'city', 'chat', 'confirm', 'forms', 'form-drafts', 'form', 'review', 'roadmap', 'year-summary', 'ledger', 'backfill', 'pr-timeline', 'kb-gaps', 'compare', 'meta', 'exams', 'effects', 'exam-plans', 'exam-results', 'ai-usage']);
const ROUTE_PARAM = { users: ':id', tasks: ':nodeId', events: ':eid', options: ':topic', nodes: ':id', inquiries: ':id', providers: ':id', applications: ':id', invoices: ':id', 'provider-apply': ':ref', webhook: ':method', forms: ':formId', 'form-drafts': ':did', ledger: ':kind', compare: ':kind', 'exam-plans': ':pid', 'exam-results': ':rid', pension: ':period', health: ':period', jumin: ':period' };
function routeOf(pathname, webFiles) {
  if (!pathname.startsWith('/api/')) return pathname === '/' ? '/' : webFiles.has(pathname.slice(1)) ? pathname : '/*';
  const seg = pathname.split('/').filter(Boolean);
  if (seg.length > 7) return '/api/*';
  return '/' + seg.map((x, i) => i === 0 || ROUTE_WORDS.has(x) ? x : ROUTE_PARAM[seg[i - 1]] || ':param').join('/');
}
// 截短的来源地址：203.0.113.45 → 203.0.113.0，2001:db8:1:2::5 → 2001:db8:1::
function truncateIp(ip) {
  ip = String(ip || '').replace(/^::ffff:(?=\d+\.)/, '');
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.\d{1,3}$/.exec(ip);
  if (v4) return v4[1] + '.' + v4[2] + '.' + v4[3] + '.0';
  if (ip.includes(':')) return (ip.split('::')[0] ? ip.split('::')[0].split(':').slice(0, 3).join(':') : '') + '::';
  return '';
}
// 请求编号：TRUST_PROXY=1 时沿用反向代理给的 X-Request-Id（只收字母、数字和 . _ : -，8 至 128 个字符），否则自己生成。响应头里带回去。
// PROXY_REQUEST_ID=0（opts.proxyRequestId=false）时 TRUST_PROXY=1 也一律自己生成（ALB 不生成这个头，客户端带的会原样转过来）。
const REQ_ID = /^[A-Za-z0-9._:-]{8,128}$/;

function createApp(opts) {
  opts = opts || {};
  // clock：毫秒时间，验证码过期和限流用；测试里可以拨。now 是引擎用的“今天”，两者互不影响。
  const clock = opts.clock || (() => Date.now());
  // 没给 clock 时不传（PostgreSQL 的发信闸要用数据库的时钟，src/store/pg/mail.js 的 gateUs）
  const store = opts.store || createStore(opts.dbFile, opts.clock ? { clock } : {});
  // 发件方式：不传就是 outbox（不联网，邮件留在库里）。正式启动时由文件末尾按环境变量建好传进来，测试不会误发真邮件。
  const sender = opts.sender || createSender({});
  const termsVersion = opts.termsVersion || TERMS_VERSION;
  const limits = Object.assign({}, EMAIL_LIMITS, opts.emailLimits || {});
  const cooldownMs = opts.emailCooldownMs != null ? opts.emailCooldownMs : EMAIL_COOLDOWN_MS;
  const trustProxy = opts.trustProxy != null ? !!opts.trustProxy : process.env.TRUST_PROXY === '1';
  const proxyRequestId = opts.proxyRequestId != null ? !!opts.proxyRequestId : process.env.PROXY_REQUEST_ID !== '0';
  const wl = Object.assign({}, WRITE_LIMITS, opts.writeLimits || {});
  // 文书准备（README“文书准备”）：默认打开（2026-12-07 负责人决定），环境变量 FORMS_ENABLED=0 或 opts.forms=false 关掉。关着时相关接口一律 404，助手看不到相关工具，用旧的 D 类口径。
  // formPolicy：覆盖 forms.FORM_POLICY（测试用）；allowDirectConfirm：允许管理员直接入驻的服务商（source direct，只在测试和 e2e 里有）确认文书准备
  const formsOn = opts.forms != null ? !!opts.forms : process.env.FORMS_ENABLED !== '0';
  const formPolicy = opts.formPolicy || forms.FORM_POLICY;
  const allowDirectConfirm = !!opts.allowDirectConfirm;
  // 旧的参数名（测试在用）：chatLimit、chatDailyLimit 是每个账号的两档，signupLimit 是每个来源地址
  if (opts.chatLimit || opts.chatDailyLimit) wl.chatUser = [opts.chatLimit || WRITE_LIMITS.chatUser[0], opts.chatDailyLimit || WRITE_LIMITS.chatUser[1]];
  if (opts.signupLimit) wl.signupIp = [opts.signupLimit];
  const chatDailyMax = opts.chatDailyMax != null ? opts.chatDailyMax : chatDailyMaxOf(process.env);
  // 助手按金额的上限（src/aicost.js）：opts.aiCost 是 aicost.aiCostConfig 的结果（测试用），不传就按环境变量
  const aiCost = opts.aiCost || aicost.aiCostConfig(process.env, assistant.llmConfig(process.env).model);
  // 每一次对话的用量和估算花费写一行日志（不带账号、不带内容）；opts.usageLog 测试用，默认和请求日志一起
  const usageLog = opts.usageLog || opts.log || null;
  const newAddrPerHour = opts.newAddrCodesPerHour != null ? opts.newAddrCodesPerHour : NEW_ADDR_CODES_PER_HOUR;
  // 来源地址。TRUST_PROXY=1 时取 X-Forwarded-For 的最后一段（紧挨着的那层反向代理写的），否则取连接的对端地址。
  // 前面只能有一层代理（Caddy，或 AWS 的 ALB），并且应用只让这一层连（ECS 的安全组只放行 ALB）：客户端自己带的 X-Forwarded-For
  // 排在前面，最后一段是代理按连接的对端地址追加的，伪造不了（ALB 要用 append 模式、不带端口，deploy/aws 里写死了；test/deploy-aws-app.test.js）。
  const clientIp = (req) => {
    if (trustProxy) { const last = String(req.headers['x-forwarded-for'] || '').split(',').pop().trim(); if (last) return last; }
    return req.socket.remoteAddress || '';
  };
  const limIp = (req) => limIpOf(clientIp(req));
  // 引擎用的“今天”：传了 now 就固定用它；只传了 clock（测试里拨时间）就跟着 clock 走；都没传用真实时间。
  const nowOf = () => opts.now || (opts.clock ? clock() : undefined);
  const engineFor = (u) => engineOfUser(store, u, nowOf()); // 返回 Promise
  // 日本时间的今天（YYYY-MM-DD），和引擎的“今天”同一个来源
  const jstTodayIso = () => { const t = nowOf(); const ms = t == null ? Date.now() : new Date(t).getTime(); return new Date((isNaN(ms) ? Date.now() : ms) + 9 * HOUR).toISOString().slice(0, 10); };
  // 建账号那天（日本时间）：用户改“标记完成的日期”不能早于它
  const createdIso = (u) => new Date(Date.parse(u.createdAt) + 9 * HOUR).toISOString().slice(0, 10);
  // 任务标记完成的日期：给了 on 就用（不早于建账号的日子、不晚于今天），否则今天。4-5（每年都有）另算，见引擎的 doneDate、doneFrom：
  // 没给 on 的可能记刚过去的 3 月 15 日，给了的可以早到上一次（3 月 15 日以后才建账号的人要能写“上一次就办完了”）
  const doneOnOf = (u, on, e, id) => {
    if (on == null) return e ? e.doneDate(id) : jstTodayIso();
    const made = createdIso(u), from = e && e.doneFrom(id) && e.doneFrom(id) < made ? e.doneFrom(id) : made;
    if (!isDate(on) || on > jstTodayIso() || on < from) throw new HttpError(422, 'on 须为 YYYY-MM-DD，不早于' + (from === made ? '建账号的日子' : '上一次的开始') + '（' + from + '）、不晚于今天');
    return on;
  };
  const adminToken = opts.adminToken || process.env.ADMIN_TOKEN || null;
  const admins = adminTokens(opts.adminTokens !== undefined ? opts.adminTokens : process.env.ADMIN_TOKENS).concat(adminToken ? [{ name: 'admin', token: adminToken }] : []);
  const bearer = (req) => (/^Bearer (.+)$/.exec(req.headers.authorization || '') || [])[1];
  const sha = (x) => crypto.createHash('sha256').update(String(x)).digest();
  // 返回管理员的名字。逐个比较（比较哈希，长度一样），不提前结束。
  const admin = (req) => {
    if (!admins.length) throw new HttpError(503, '管理接口还没有配置（缺少 ADMIN_TOKEN 或 ADMIN_TOKENS）');
    const t = sha(bearer(req) || ''); let who = null;
    for (const a of admins) if (crypto.timingSafeEqual(t, sha(a.token)) && !who) who = a.name;
    if (!who) throw new HttpError(401, '需要管理员令牌');
    return who;
  };
  const provider = async (req) => { const p = await store.providerByToken(bearer(req)); if (!p) throw new HttpError(401, '需要服务商令牌'); return p; };
  const ref = createEngine({ now: nowOf() }); // 只用来取静态数据
  // 到期日是 due 的那一次确定申告，给 store.setReminderMute（rkey 和定时提醒占档用的一样，才找得到已经排着的那一封）
  const taxMute = (due) => ({ topic: ref.YEARLY.kakutei.x.topic, due, rkey: rkeyOf('每年', ref.YEARLY.kakutei.txt) });
  const nodeIds = new Set(ref.NODES.map((n) => n.id));
  // “资料库暂无”的回答提到了哪些节点：回答文字里的编号（如 4-9）和工具调用参数里的 id、nodeId，只留存在的编号，排序去重，最多 10 个
  const kbGapNodes = (r) => {
    const ids = new Set();
    for (const m of String(r.text || '').matchAll(/(?<![\d-])([0-6]-\d{1,2})(?![\d-])/g)) if (nodeIds.has(m[1])) ids.add(m[1]);
    for (const t of r.toolCalls || []) for (const k of ['id', 'nodeId']) { const v = t && t.input && t.input[k]; if (typeof v === 'string' && nodeIds.has(v)) ids.add(v); }
    const key = (id) => id.split('-').map(Number);
    return [...ids].sort((a, b) => { const x = key(a), y = key(b); return x[0] - y[0] || x[1] - y[1]; }).slice(0, 10).join(',');
  };
  const catKeys = new Set(ref.CATS.map((c) => c[0]));
  const evTypes = new Set(Object.keys(ref.EVRULES)); // 用集合判断，'constructor' 这类继承来的键不算事件类型
  // 咨询只能发给此刻在名单上展示的服务商（在架，并且展示费已付或不收费）
  const inquiryDeps = { hasCategory: (k) => catKeys.has(k), hasNode: (id) => nodeIds.has(id), getProvider: async (id) => { const p = await store.getProvider(id); return p && Object.assign(p, { active: p.active && (await store.providerListing(id, billing.todayOf())).listed }); } };

  let lastChatAlarm = -Infinity, lastCostAlarm = -Infinity;
  const tooMany = (wait, msg) => new HttpError(429, msg + '，请在' + (wait >= 120 ? Math.ceil(wait / 60) + '分钟' : wait + '秒') + '后再试', { 'retry-after': String(wait) });

  // 发请求的设备是刚用邮箱找回登录的、账号上绑着邮箱、还没过 cooldownMs：不让做 what 这件事（403）
  const recoverCooldown = async (u, req, what) => {
    const ses = await store.sessionOf(u.id, bearer(req));
    const left = ses && ses.via === 'recover' && await store.getEmail(u.id) ? Date.parse(ses.createdAt) + cooldownMs - clock() : 0;
    if (left > 0) throw new HttpError(403, '这台设备是刚用邮箱找回登录的，' + Math.round(cooldownMs / HOUR) + ' 小时内不能' + what + '。请在' + (left >= HOUR ? Math.ceil(left / HOUR) + '小时' : Math.ceil(left / 60000) + '分钟') + '后再试，或者在注册时用的那台设备上操作');
  };
  // ---- 邮箱验证码 ----
  const rules = (list, prefix, ...values) => list.map((r) => ({ key: store.rateKey(prefix, ...values), max: r.max, windowMs: r.windowMs }));
  // 全站合计的一条（发到还没验证过的邮箱的验证码，见 NEW_ADDR_CODES_PER_HOUR）
  const newAddrRule = () => [{ key: store.rateKey('code-new-all', 'all'), max: newAddrPerHour, windowMs: HOUR }];
  const limit = async (rs, msg) => { const wait = await store.hit(rs); if (wait) throw tooMany(wait, msg); };
  // ---- 缴费记录的校验 ----
  // 一期的内容：{ via, paidOn?, due?, method?, receipt?, onTime? }。paidOn 不晚于今天；有缴纳日时按期与否由服务器算（用期限：你照缴款单填的，或按已核实的资料算的），
  // 没有缴纳日时 onTime 才由用户说（补记）。receipt 只写收据放在哪里：60 字以内，过敏感检查，不收 7 位以上连着的数字。
  const LEDGER_KEYS = new Set(['via', 'paidOn', 'due', 'method', 'receipt', 'onTime', 'fresh']);
  const LEDGER_VIA = ['self', 'company', 'exempt', 'none'], LEDGER_METHOD = ['furikae', 'conbini', 'bank', 'card', 'app', 'window', 'other'], ON_TIME = ['yes', 'late', 'unknown'];
  // 7 位以上的数字：汉字数字（〇一二…九、零）换成数字，数字之间的空格、标点和符号（/ _ | 等，不论几个）都去掉再数；字母和汉字不算分隔
  const KANJI_DIGIT = { '〇': '0', '零': '0', '一': '1', '二': '2', '三': '3', '四': '4', '五': '5', '六': '6', '七': '7', '八': '8', '九': '9' };
  const digitsRun = (t) => /\d{7,}/.test(String(t).normalize('NFKC').replace(/[〇零一二三四五六七八九]/g, (c) => KANJI_DIGIT[c]).replace(/(?<=\d)(?:[^\p{L}\d]|ー)+(?=\d)/gu, ''));
  const ledgerItemOf = async (u, e, kind, period, b) => {
    if (!b || typeof b !== 'object' || Array.isArray(b)) throw new HttpError(422, '内容须为对象');
    for (const k of Object.keys(b)) if (!LEDGER_KEYS.has(k)) throw new HttpError(422, '未知字段：' + k);
    if (!LEDGER_VIA.includes(b.via)) throw new HttpError(422, 'via 须为 self（自己交）、company（公司代扣）、exempt（免除或猶予）、none（不是对象）');
    const today = jstTodayIso(), self = b.via === 'self';
    if (b.paidOn != null && (!isDate(b.paidOn) || b.paidOn > today)) throw new HttpError(422, '缴纳日须为 YYYY-MM-DD，且不晚于今天');
    if (b.due != null && !isDate(b.due)) throw new HttpError(422, '期限须为 YYYY-MM-DD');
    if (!self && (b.paidOn != null || b.due != null)) throw new HttpError(422, '只有自己交的期才记缴纳日和期限');
    if (b.method != null && !LEDGER_METHOD.includes(b.method)) throw new HttpError(422, 'method 无效');
    if (b.receipt != null) {
      if (typeof b.receipt !== 'string' || b.receipt.length > 60) throw new HttpError(422, '收据放在哪里须为60字以内');
      assertNoSensitive(b.receipt, '收据放在哪里');
      if (digitsRun(b.receipt)) throw new HttpError(422, '收据放在哪里：这里只写放在哪里（例如“蓝色文件夹”），不写号码');
    }
    if (b.onTime != null && (b.paidOn != null || !ON_TIME.includes(b.onTime))) throw new HttpError(422, b.paidOn != null ? '有缴纳日时，按期与否由服务器按期限算，不用填 onTime' : 'onTime 须为 yes、late、unknown');
    const had = await store.getLedger(u.id, kind, period);
    // “添加一期”（fresh）：已经记过缴纳、公司扣或不用交的，不盖掉
    if (b.fresh === true && had && (had.paidOn || had.onTime || had.via !== 'self')) throw new HttpError(409, '这一期已经记过了，没有改动。要改的话，请在那一期点“改”或“恢复成要交的”');
    // 没传 due 时，留着以前照缴款单填的期限。标成“不用交”（none、exempt）和从那里改回来时，方式和收据没传的也留着：点错了能回到原来的样子
    const due = Object.hasOwn(b, 'due') ? (b.due || null) : (had && had.dueSrc === 'user' ? had.due : null), off = (v) => v === 'none' || v === 'exempt';
    const keep = had && (off(b.via) || off(had.via)), kept = (k) => (Object.hasOwn(b, k) ? b[k] : keep ? had[k] : null);
    const onTime = !self ? null : b.paidOn ? e.ledgerOnTime(kind, period, b.paidOn, due) : (b.onTime || null), hold = due && (self || off(b.via));
    const receipt = kept('receipt');
    return { kind, period, via: b.via, due: hold ? due : null, dueSrc: hold ? 'user' : null, paidOn: self ? (b.paidOn || null) : null, onTime, method: kept('method') || null, receipt: receipt ? receipt.trim() : null };
  };
  // 补记以前的：先 preview 看会写哪几期（不写库），再带 confirm 写。一次最多 60 期；已经记过的期跳过（overwrite 为 true 时覆盖）
  const BACKFILL_KEYS = new Set(['kind', 'from', 'to', 'via', 'onTime', 'preview', 'confirm', 'overwrite']);
  const ledgerBackfill = async (u, b) => {
    for (const k of Object.keys(b)) if (!BACKFILL_KEYS.has(k)) throw new HttpError(422, '未知字段：' + k);
    const e = await engineFor(u), ym = /^\d{4}-(0[1-9]|1[0-2])$/;
    if (!['pension', 'health', 'jumin'].includes(b.kind)) throw new HttpError(422, 'kind 须为 pension、health、jumin');
    const thisMonth = jstTodayIso().slice(0, 7);
    if (!ym.test(b.from) || !ym.test(b.to) || b.from > b.to || b.to > thisMonth) throw new HttpError(422, 'from、to 须为 YYYY-MM，from 不晚于 to，to 不晚于这个月');
    if (!LEDGER_VIA.includes(b.via)) throw new HttpError(422, 'via 须为 self、company、exempt、none');
    if (b.via === 'self' && !['yes', 'unknown'].includes(b.onTime)) throw new HttpError(422, '自己交的要说明是否都按期：onTime 须为 yes 或 unknown');
    // 哪几期由引擎按现在的设置算（住民税自己交的按分期、不补还没到期的期；大阪市国保没有 4 月、5 月那一期）
    const periods = e.ledgerBackfillPeriods(b.kind, b.from, b.to, b.via);
    if (periods.length > 60) throw new HttpError(422, '一次最多补记 60 期，请分几次');
    if (!periods.length) throw new HttpError(422, '这段时间里没有已经到期、可以补记的期（自己交的住民税只补已经到期的期或已经结束的年度）');
    const skipped = [];
    for (const p of periods) if (await store.getLedger(u.id, b.kind, p)) skipped.push(p);
    const todo = b.overwrite === true ? periods : periods.filter((p) => !skipped.includes(p));
    const label = (p) => e.ledgerPeriodText(b.kind, p);
    if (b.preview === true) return { n: todo.length, periods: todo.map(label), skipped: b.overwrite === true ? [] : skipped.map(label), preview: true };
    if (b.confirm !== true) throw new HttpError(422, '要先预览并确认：先带 preview: true 看会补记哪几期，确认后再带 confirm: true');
    await limit(rules(wl.ledgerBulk, 'ledger-bulk', u.id), '补记得太频繁');
    const items = todo.map((p) => ({ kind: b.kind, period: p, via: b.via, onTime: b.via === 'self' ? b.onTime : null }));
    let n;
    try { n = await store.backfillLedger(u.id, items, b.overwrite === true); } catch (err) { if (err && err.status === 409) throw new HttpError(409, err.message); throw err; }
    return { n, skipped: b.overwrite === true ? [] : skipped.map(label) };
  };
  const newCode = () => String(crypto.randomInt(0, 1000000)).padStart(6, '0');
  const BAD_CODE = '验证码不对或已过期。请重新发送验证码再试';
  const codeOf = (b) => { if (!b || typeof b.challengeId !== 'string' || b.challengeId.length > 64 || typeof b.code !== 'string' || !/^\d{6}$/.test(b.code.trim())) throw new HttpError(422, BAD_CODE); return b.code.trim(); };
  // 邮件在响应发出之后再交给发件方式，发得快慢不影响接口的响应时间。
  // 发送那一步自己也要写库，会占住进程几毫秒；找回时邮箱没绑定过就排一行占位（store.enqueuePad），让这一步做的事一样多，
  // 外面的人量紧跟着的下一个请求的快慢，也分不出邮箱绑没绑定过。
  let delivering = Promise.resolve(), waiting = 0;
  // 期限提醒邮件的定时任务。这里只建好，不自己定时跑：npm start 按环境变量开定时器，测试直接调 remind()。
  // appUrl：邮件里的链接用的地址（字符串，或返回字符串的函数）；不传就是这个服务器自己监听的端口。
  // ---- 文书准备：行政书士的工作台（/api/provider/inquiries/:id/form...） ----
  // 只有行政书士（gyosei）、登记了许可编号、经入驻申请批准（apply）或老服务商（legacy）才能“确认”；核对可以先存。
  const CONFIRM_ATTEST = '确认表示你已核对这些资料和文字；正式文书仍由你本人制作。报酬由你和用户直接约定，平台不按件收费。';
  const confirmBlock = async (p) => {
    if (p.category !== 'gyosei') return '只有行政书士可以确认文书准备';
    if (!p.licenseNo) return '要先登记行政书士的登录番号才能确认';
    const src = (await store.providerMeta(p.id) || {}).source;
    if (!['apply', 'legacy'].includes(src) && !(allowDirectConfirm && src === 'direct')) return '经入驻申请审核的行政书士才能确认文书准备';
    return null;
  };
  // store 拒绝写核对、确认时（同一个事务里再查的结果）按此刻的状态说明原因：咨询没了 404，结束了 409，否则是 fallback（已经确认过）
  const formRefused = async (p, q, fallback) => {
    const now2 = await store.inquiryFormOf(p.id, q.id);
    if (!now2) throw new HttpError(404, '这条咨询没有附文书准备');
    if (now2.status === 'closed') throw new HttpError(409, '这条咨询已经结束');
    throw new HttpError(409, fallback);
  };
  const providerForm = async (p, q, seg, m, body) => {
    if (!formsOn) throw new HttpError(404, '没有这个接口');
    const f = await store.inquiryFormOf(p.id, q.id);
    if (!f) throw new HttpError(404, '这条咨询没有附文书准备');
    const cur = await store.getFormReview(q.id) || { fields: {}, judgment: {}, note: '', confirmedAt: null };
    const view = async (r) => ({ snapshot: f.snapshot, review: r, missing: forms.reviewMissing(f.snapshot, r), confirmBlocked: await confirmBlock(p), attestText: CONFIRM_ATTEST, status: q.status });
    if (!seg[5] && m === 'GET') return await view(cur);
    if (seg[5] === 'review' && !seg[6] && m === 'PUT') {
      if (q.status === 'closed') throw new HttpError(409, '这条咨询已经结束');
      if (cur.confirmedAt) throw new HttpError(409, '已经确认过；要修改请先撤销确认');
      await limit(rules(wl.provReview, 'prov-review', p.id), '保存得太频繁');
      const r = forms.validateReview(f.snapshot, cur, body);
      // 上面的检查和写入之间隔着几次 await（删号、结束咨询、另一个标签页的确认都可能插进来）：store 在写的同一个事务里再查一次，不行返回 null，按原因答
      const saved = await store.saveFormReview(q.id, p.id, r);
      if (!saved) await formRefused(p, q, '已经确认过；要修改请先撤销确认');
      return await view(saved);
    }
    if (seg[5] === 'confirm' && !seg[6] && m === 'POST') {
      if (!body || typeof body !== 'object' || body.attest !== true || Object.keys(body).length !== 1) throw new HttpError(422, '确认时要声明：' + CONFIRM_ATTEST + '（body 为 { attest: true }）');
      const why = await confirmBlock(p); if (why) throw new HttpError(403, why);
      if (q.status === 'closed') throw new HttpError(409, '这条咨询已经结束');
      const miss = forms.reviewMissing(f.snapshot, cur);
      if (!await store.getFormReview(q.id) || miss.length) throw new HttpError(422, '还有没核对的栏目：' + (miss.join('、') || '全部'));
      if (!await store.confirmFormReview(q.id, { providerId: p.id, name: p.name, licenseNo: p.licenseNo, licenseBody: (await store.providerMeta(p.id) || {}).licenseBody || '' })) await formRefused(p, q, '已经确认过');
      return await view(await store.getFormReview(q.id));
    }
    if (seg[5] === 'confirm' && !seg[6] && m === 'DELETE') {
      if (!await store.unconfirmFormReview(q.id)) throw new HttpError(409, '还没有确认');
      return await view(await store.getFormReview(q.id));
    }
    throw new HttpError(404, '没有这个接口');
  };
  // ---- 文书准备：用户这边（/api/users/:id/form-drafts...） ----
  const todayIso = () => new Date(nowOf() || clock()).toISOString().slice(0, 10);
  const formView = async (u, d) => forms.userView(forms.formOf(d.formId), d, await store.formReviewsOfDraft(u.id, d.id), formPolicy, { profile: u.profile, today: todayIso() });
  const formDrafts = async (u, seg, m, body) => {
    if (!formsOn) throw new HttpError(404, '没有这个接口');
    if (!seg[4] && m === 'GET') return (await store.listFormDrafts(u.id)).map((d) => { const f = forms.formOf(d.formId); return Object.assign(d, { ja: f ? f.ja : d.formId, zh: f ? f.zh : '' }); });
    if (!seg[4] && m === 'POST') {
      const b = body || {};
      for (const k of Object.keys(b)) if (k !== 'formId') throw new HttpError(422, '未知字段：' + k);
      const form = typeof b.formId === 'string' ? forms.formOf(b.formId) : null;
      if (!form) throw new HttpError(422, '没有这份表格');
      if (await store.countFormDrafts(u.id) >= forms.FORM_DRAFTS_MAX) throw new HttpError(409, '文书准备最多存 ' + forms.FORM_DRAFTS_MAX + ' 份，请先删掉不需要的');
      await limit(rules(wl.formNew, 'form-new', u.id), '新建得太频繁');
      let d;
      try { d = await store.createFormDraft(u.id, form.id, form.checkedOn, forms.prefillValues(form, u.profile, new Date(clock()).toISOString()), forms.FORM_DRAFTS_MAX); } catch (err) { if (err && err.status === 409) throw new HttpError(409, err.message); throw err; }
      return [201, await formView(u, d)];
    }
    const d = seg[4] && !seg[5] ? await store.getFormDraft(u.id, seg[4]) : null;
    if (!d) throw new HttpError(404, '没有这份草稿');
    const form = forms.formOf(d.formId);
    if (!form) throw new HttpError(404, '这份表格已经不在文书准备里了');
    if (m === 'GET') return await formView(u, d);
    if (m === 'DELETE') { await store.deleteFormDraft(u.id, d.id); return [204, null]; }
    if (m === 'PATCH') {
      const b = body || {};
      for (const k of Object.keys(b)) if (!['version', 'values', 'picks', 'asks', 'factsOk'].includes(k)) throw new HttpError(422, '未知字段：' + k);
      if (!Number.isInteger(b.version)) throw new HttpError(422, 'version 须为整数（上次读到的版本号）');
      if (b.values == null && b.picks == null && b.asks == null && b.factsOk == null) throw new HttpError(422, '没有要修改的内容');
      const stale = async () => [409, { error: '另一台设备改过，已读回最新内容，请再改一次', current: await formView(u, await store.getFormDraft(u.id, d.id)) }];
      if (b.version !== d.version) return await stale();
      await limit(rules(wl.formUser, 'form-u', u.id), '修改得太频繁');
      const at = new Date(clock()).toISOString();
      const vals = Object.assign({}, d.vals), judgment = Object.assign({}, d.judgment);
      let n = 0;
      if (b.values != null) { const r = forms.validateValues(form, b.values, 'page', d.vals, at); Object.assign(vals, r.set); r.cleared.forEach((k) => delete vals[k]); n += Object.keys(r.set).length + r.cleared.length; }
      if (b.asks != null) { const r = forms.validateAsks(form, b.asks, at); Object.assign(vals, r); n += Object.keys(r).length; }
      if (b.picks != null) { const r = forms.applyPicks(form, judgment, b.picks, at); Object.assign(judgment, r); n += Object.keys(r).length; }
      if (b.factsOk != null) { const r = forms.applyFactsOk(form, judgment, b.factsOk); Object.assign(judgment, r); n += Object.keys(r).length; }
      const action = b.values != null || b.asks != null ? 'form.values.save' : 'form.pick.save';
      const nd = await store.updateFormDraft(u.id, d.id, { vals, judgment }, b.version, action, { via: 'page', n });
      if (!nd) return await stale();
      return await formView(u, nd);
    }
    throw new HttpError(404, '没有这个接口');
  };
  // 发咨询时附上文书准备：返回 { formDraftId, formSnapshot, summary（没写摘要时的预填） }。规则见 README“文书准备”
  const formAttach = async (u, b) => {
    if (!formsOn) throw new HttpError(422, '未知字段：formDraftId');
    if (b.category !== 'gyosei') throw new HttpError(422, '文书准备只能交给行政书士');
    const d = typeof b.formDraftId === 'string' ? await store.getFormDraft(u.id, b.formDraftId) : null;
    if (!d) throw new HttpError(404, '没有这份草稿');
    if (b.formDraftVersion !== d.version) throw new HttpError(409, '发送之前文书准备又改过，请重新核对');
    const form = forms.formOf(d.formId);
    const inc = forms.judgmentIncomplete(form, d);
    if (inc.length) throw new HttpError(422, '写法还没写完：' + inc.join('、') + '（每栏至少 2 个写法，请让助手接着写）');
    return { d, form, snapshot: forms.buildSnapshot(form, d, clock()) };
  };

  const appUrlOf = () => String((typeof opts.appUrl === 'function' ? opts.appUrl() : opts.appUrl) || 'http://localhost:' + ((server.address() || {}).port || 8787)).replace(/\/+$/, '');
  const scheduler = createScheduler({ store, clock, now: opts.now, appUrl: appUrlOf });
  // 展示费和新咨询通知。opts.billing、opts.notify 是 billingConfig、notifyConfig 的结果；不传就是默认值（不读环境变量）。
  const billing = createBilling({ store, clock, config: opts.billing || billingConfig({}), methods: opts.billingMethods, method: opts.billingMethod, appUrl: appUrlOf });
  const notifier = createNotifier({ store, clock, config: opts.notify || notifyConfig({}), appUrl: appUrlOf });
  // 老服务商（这套机制之前就有的）在建好时就迁移，不等第一轮定时任务：没迁移之前它们没有已付款的账单，会被当成没付展示费而不展示
  // store 的方法都返回 Promise：迁移在这里开始（SQLite 时其实已经同步做完），每个请求先等它做完（handle 开头）
  const ready = billing.migrate().catch((e) => { console.error('老服务商迁移出错：' + scrub(e).slice(0, 200)); });
  const providerTerms = opts.providerTermsVersion || PROVIDER_TERMS_VERSION;
  const applyLimit = opts.applyLimit || APPLY_LIMIT;
  let lastDeliver = { sent: 0, failed: 0, dropped: 0 };
  // 日志里只写错误说明，并把像邮箱的东西换掉
  const mailErr = (e) => { if (!closed) console.error('发邮件时出错：' + scrub(e).slice(0, 200)); };
  // 发信的快慢（src/mailer.js 的 mailConfig）。不传就是一封一封地发、不限速（不读环境变量）
  const mail = Object.assign({ concurrency: 1, ratePerSec: 0 }, opts.mail || {});
  // 停机：bulkStop 一开始就停（占下还没发的放回去），urgentStop 到了时限才停（停机时刚回答完的请求排的验证码还是发出去）
  const bulkStop = new AbortController(), urgentStop = new AbortController();
  const round = (o) => deliverOutbox(store, sender, Object.assign({ prepare: prepareFor({ scheduler, billing, notifier }), concurrency: mail.concurrency, ratePerSec: mail.ratePerSec, sleep: mail.sleep, log: opts.log || undefined, signal: bulkStop.signal }, o));
  // 把到时间的全部发一轮，提醒也在内：只给定时任务和测试用，网页请求不调它
  const deliver = () => { waiting++; delivering = delivering.then(() => round()).then((r) => { lastDeliver = r; return r; }).catch(mailErr).finally(() => { waiting--; }); return delivering; };
  // 定时器用：上一轮还没发完（高峰日要发几个小时）就不再往后排
  const deliverIdle = () => (waiting ? delivering : deliver());
  // 管理员手动“现在跑一轮”之后发信。真实发信时只发到服务商和账单那一档、最多 10 秒：积压的提醒由定时任务发（一分钟内开始），不在网页请求里等几个小时
  const deliverNow = async () => (sender.dev ? (await deliver()) || lastDeliver : await round({ maxPrio: PRIO.provider, budgetMs: 10000 }).catch((e) => { mailErr(e); return { sent: 0, failed: 0, dropped: 0 }; }));
  // 服务商的定时任务：新咨询通知每次都看，展示费最多每小时跑一轮（两者都可以重复跑，不会重复发）
  let lastBilling = -Infinity;
  const providerTick = async () => { const r = {}; if (clock() - lastBilling >= HOUR) { lastBilling = clock(); r.billing = await billing.runOnce(); } r.notify = await notifier.runOnce(); return r; };
  let closed = false;
  // 请求里排了邮件（验证码等）时，响应发出去之后马上发一次（不让响应等发信）。kicks：排下了、还没开始的几次。
  // 只发最急的一档（验证码、账号安全的通知和占位行）：积压的提醒和服务商的邮件等定时任务，网页进程不会因为一个验证码去发几十万封提醒。
  // 不排在 deliver() 后面：正在发积压的时候也马上发。同时最多 mail.concurrency 轮，再多的记下来（again），有一轮做完就补一轮
  let kicks = 0;
  const kick = () => { kicks++; setImmediate(() => { kicks--; if (!closed) urgent(); }); };
  const urgents = new Set(); let again = false;
  const urgent = () => {
    if (urgents.size >= mail.concurrency) { again = true; return; }
    const p = round({ maxPrio: PRIO.urgent, concurrency: 1, signal: urgentStop.signal }).catch(mailErr).then(() => { urgents.delete(p); if (again && !closed) { again = false; urgent(); } });
    urgents.add(p);
  };
  const urgentIdle = async () => { while (urgents.size) await Promise.all([...urgents]); };
  // settle：等请求里排下的“马上发一次”做完，不另起一轮，最多等 timeoutMs。测试在读发件箱之前用：
  // 响应先回去，PostgreSQL 上发一轮要几次往返，不等的话测试读到的可能还是“排队中”（SQLite 上几乎是同步做完的）
  const settle = async (timeoutMs) => {
    const end = Date.now() + (timeoutMs || 5000);
    while (kicks > 0 && Date.now() < end) await new Promise((ok) => setImmediate(ok));
    await Promise.race([Promise.all([delivering, urgentIdle()]), new Promise((ok) => setTimeout(ok, Math.max(0, end - Date.now())).unref())]);
  };
  // 定期清理和保存期限（src/jobs.js 的 maintain）不在网页请求里做：npm start 每分钟一轮（JOBS_IN_WEB=1 时），或 cron 跑 npm run jobs；PostgreSQL 时是 pg-boss 的 zn-maintain（src/queue.js）

  const user = async (id, req) => {
    const tok = /^Bearer (.+)$/.exec(req.headers.authorization || '');
    // 没有令牌和令牌不对都返回同样的 401，不透露这个 id 是否存在。
    if (!tok || !await store.checkToken(id, tok[1])) throw new HttpError(401, '需要登录');
    // 查令牌和读账号是两次往返：中间账号被删掉了（另一台机器上的删号）也答 401，和删号之后再来的请求一样
    const u = await store.getUser(id);
    if (!u) throw new HttpError(401, '需要登录');
    return u;
  };

  // 申请人看到的申请（邮箱打码）；管理员看到的再加上核对记录和去哪里核对
  const applicantView = (a) => ({ ref: a.ref, status: a.status, category: a.category, name: a.name, address: a.address, licenseNo: a.licenseNo, licenseBody: a.licenseBody, feeNote: a.feeNote, area: a.area, langs: a.langs, feeModel: a.feeModel, email: maskEmail(a.email), reviewMsg: ['changes_requested', 'rejected'].includes(a.status) ? a.reviewMsg : '', termsVersion: a.termsVersion, createdAt: a.createdAt, updatedAt: a.updatedAt });
  const adminView = (a) => Object.assign(applicantView(a), { id: a.id, reviewKey: a.reviewKey, reviewMsg: a.reviewMsg, licenseCheck: a.licenseCheck, decidedBy: a.decidedBy, decidedAt: a.decidedAt, providerId: a.providerId, regulated: !!ref.REGULATED[a.category], checkWhere: LICENSE_RULES[a.category] ? LICENSE_RULES[a.category].where : null });
  // 登录番号的核对记录：士业和不动产必须有。核对日期不能晚于今天（日本时间）；核对人是发请求的管理员、核对时间是服务器时间，都不由请求指定。
  const licenseCheckOf = (lc, category) => {
    const need = !!LICENSE_RULES[category];
    if (lc == null) { if (need) throw new HttpError(422, '士业和不动产要先对照所属会的检索核对登录番号，再填写核对方式和核对日期'); return null; }
    if (typeof lc !== 'object' || Array.isArray(lc)) throw new HttpError(422, 'licenseCheck 须为对象');
    for (const k of Object.keys(lc)) if (!['method', 'checkedOn', 'note'].includes(k)) throw new HttpError(422, '未知字段：licenseCheck.' + k);
    if (!CHECK_METHODS.includes(lc.method)) throw new HttpError(422, '核对方式须为 ' + CHECK_METHODS.join('、') + ' 之一');
    if (!isDate(lc.checkedOn) || lc.checkedOn > billing.todayOf()) throw new HttpError(422, '核对日期须为 YYYY-MM-DD，不能晚于今天');
    if (lc.note != null && (typeof lc.note !== 'string' || lc.note.length > 200)) throw new HttpError(422, '核对备注须为200字以内');
    assertNoSensitive(lc.note, '核对备注');
    return { method: lc.method, checkedOn: lc.checkedOn, note: lc.note ? lc.note.trim() : '' };
  };

  // 选方案：引擎的结果加上人民币汇率（网页的说明里写折算用的汇率和日期）
  const optionsOf = (eng, topic, url) => {
    const params = Object.fromEntries(url.searchParams);
    let r; try { r = eng.options(topic, params); } catch (e) { throw new HttpError(404, e.message); }
    return Object.assign(r, { rate: { value: eng.RATE, on: eng.RATE_ON } });
  };
  // 多方案比较（src/compare.js）。by 只认重点的键（不重复、最多 8 个），不对就 422；kind 不认得就 404
  const compareOf = (eng, u, kind, url) => {
    const params = Object.fromEntries(url.searchParams); delete params.by;
    let by = null;
    if (url.searchParams.has('by')) {
      const raw = url.searchParams.get('by');
      by = raw === '' ? [] : raw.split(',');
      try { validateProfilePatch({ priorities: by }); } catch (e) { throw new HttpError(422, 'by 须为逗号分隔的重点：' + Object.keys(compare.PRIORITIES).join('、') + '，不重复'); }
    }
    try { return compare.compare(eng, kind, ['points', 'route'].includes(kind) ? params : {}, u.profile.priorities, { by }); } catch (e) { if (e.code === 'kind') throw new HttpError(404, e.message); throw e; }
  };
  // 状态有版本：带着过时的 version 保存时返回 409 和服务器上现在的内容（current），网页端逐项合并后重试
  const conflict = async (u) => [409, { error: '另一台设备刚改过你的情况，服务器上的内容比这台设备的新。合并后再保存', current: await store.getUser(u.id) }];
  const versionOf = (b) => {
    if (b == null || b.version == null) return null;
    if (!Number.isInteger(b.version) || b.version < 0) throw new HttpError(422, 'version 须为非负整数');
    return b.version;
  };
  // 记下一次对话（含工具循环里的几次请求、出错和超时前已经花掉的）的用量和估算花费：按天和模型合计、记到这个账号当天的额度上，写一行日志。
  // 日志和库里都没有对话内容；日志里也不写账号。记不上不影响回答。
  // 账号在这一轮里被删了的只记全站的：store.recordAiUsage 在同一个事务里查账号还在不在（不在这里先 getUser）
  const recordUsage = async (userId, day, dec, usage, ok) => {
    if (!usage.requests) return;
    try {
      const usd = aicost.costOf(dec.model, usage) || 0;
      await store.recordAiUsage(userId, day, dec.model, usage, aicost.microOf(usd), dec.downgraded);
      if (usageLog) usageLog({ t: new Date(clock()).toISOString(), msg: 'chat.usage', model: dec.model, downgraded: !!dec.downgraded, ok: !!ok, requests: usage.requests, inputTokens: usage.input_tokens, outputTokens: usage.output_tokens, cacheWriteTokens: usage.cache_creation_input_tokens, cacheReadTokens: usage.cache_read_input_tokens, usd });
    } catch (e) { console.error('助手的用量没有记上：' + String(e && e.message).slice(0, 200)); }
  };
  // 助手的对话一个账号同一时间只答一条（历史存在服务器上，两条一起答会互相覆盖）。占位是库里的租约（store.claimChat，几台应用机之间也互斥），
  // 过了总时限再加 60 秒作废：进程崩了没放开的，之后的请求可以接手
  const chatLeaseMs = (opts.chatDeadlineMs || assistant.CHAT_DEADLINE_MS) + 60 * 1000;
  async function route(req, url, body) {
    const seg = url.pathname.split('/').filter(Boolean); // ['api', ...]
    const m = req.method;
    if (seg[0] !== 'api') return null;
    // 存活检查（liveness）：进程还能回答就是 200，不碰数据库。容器的 HEALTHCHECK 用它；停机收尾的时候也照样 200。
    if (seg[1] === 'health' && !seg[2] && m === 'GET') return { ok: true, nodes: ref.NODES.length };
    // 就绪检查（readiness）：能不能接新的流量。库的表和补列都在、库能写，并且没有在停机收尾，才是 200；否则 503 和没过的几项（不带细节）。
    if (seg[1] === 'ready' && !seg[2] && m === 'GET') {
      const r = draining ? { ok: false, failed: ['shutting-down'] } : await store.readiness();
      return [r.ok ? 200 : 503, r];
    }
    if (seg[1] === 'nodes' && m === 'GET') {
      // review：复核标记（待复核，或复核过的人和日期）；rawHash 是内部核对用的，不发
      // ?links=0：不带每个节点的服务商对照（网页另外读 /api/links，这里再带一份是重复的；首页的大小有预算）
      // links=0、rows=0 只对 ?full=1 用：首页不带要点（约占一半大小），点开哪个任务再读 /api/nodes/:id
      const noLinks = url.searchParams.get('links') === '0', noRows = !seg[2] && url.searchParams.get('rows') === '0';
      const full = (n) => { const o = Object.assign({}, n, { rows: n.rows.map((r) => ({ key: r[0], value: r[1], verified: !!r[2] })), links: ref.linksOf(n.id).map((l) => ({ category: l[1], what: l[2], bring: l[3] })), review: ref.reviewOf(n) }); if (noLinks) delete o.links; if (noRows) delete o.rows; delete o.rawHash; delete o.unverified; delete o.verifiedN; return o; };
      // ?full=1：全部节点的完整资料（网页打开时读一次，带 links=0&rows=0）
      if (!seg[2]) return url.searchParams.get('full') === '1' ? ref.NODES.map(full) : ref.NODES.map((n) => ({ id: n.id, stage: n.s, title: n.t, summary: n.sum }));
      const n = ref.NODES.find((x) => x.id === seg[2]); if (!n) throw new HttpError(404, '没有这个节点');
      return full(n);
    }
    if (seg[1] === 'options' && m === 'GET' && seg[2]) return optionsOf(ref, seg[2], url);
    // 日语考试的资料（不用登录）：按上线规则处理过（待核实的照标，涉及在留条件的数字隐去）；日期只写资料里出现过的
    if (seg[1] === 'exams' && !seg[2] && m === 'GET') { const X = ref.examData(); return { exams: X.exams, routes: X.routes, resources: X.resources, checkedOn: X.checkedOn, nextReviewOn: X.nextReviewOn, note: '资料全部待核实，请以各考试和各机关的官网为准；平台不代报名，也不保证考试结果。' }; }
    // 多方案比较的维度、重点和依据的标签（页面画“你最看重什么”和图例用）
    if (seg[1] === 'compare' && seg[2] === 'meta' && !seg[3] && m === 'GET') return compare.meta();
    // 每个环节可以找哪类服务商（网页“找人帮忙”的对照表）
    if (seg[1] === 'links' && !seg[2] && m === 'GET') return ref.LINKS.map((l) => ({ nodeId: l[0], title: ref.linkTitle(l[0]), category: l[1], categoryName: (ref.CATS.find((c) => c[0] === l[1]) || [])[1] || l[1], what: l[2], bring: l[3] }));
    // 会产生期限的事件有哪几种
    if (seg[1] === 'event-types' && !seg[2] && m === 'GET') return Object.keys(ref.EVRULES).map((k) => ({ type: k, label: ref.EVRULES[k][0] }));
    if (seg[1] === 'terms' && m === 'GET') return { version: termsVersion, changes: TERMS_CHANGES, terms: '/terms.html', privacy: '/privacy.html' };
    // 发件箱：本地开发和测试从这里读验证码邮件，运维用它看有没有发不出去的邮件。没配 ADMIN_TOKEN 时是 503。
    // 正文和完整的收件地址只在本地发件方式（outbox、console）下返回；接了真实发信之后只返回状态，地址打码。
    if (seg[1] === 'admin' && seg[2] === 'outbox' && m === 'GET') {
      admin(req);
      const to = url.searchParams.get('to');
      return (await store.listOutbox({ status: url.searchParams.get('status') || undefined, to: to ? to.trim().toLowerCase() : undefined }))
        .map((r) => Object.assign({ id: r.id, kind: r.kind, to: sender.dev || !r.to ? r.to : maskEmail(r.to), subject: r.subject, status: r.status, tries: r.tries, lastError: r.lastError, createdAt: r.createdAt, sentAt: r.sentAt }, sender.dev ? { body: r.body } : {}));
    }
    // 资料缺口：助手答“资料库暂无”的按天统计（管理员令牌）。from、to 为 YYYY-MM-DD，默认最近 30 天，最长 400 天。
    // 只有日期、类别、节点编号和次数（没有账号、没有对话内容）；另给按类别、按节点的合计
    if (seg[1] === 'admin' && seg[2] === 'kb-gaps' && !seg[3] && m === 'GET') {
      admin(req);
      const today = jstTodayIso(), back = (d, n) => new Date(Date.parse(d + 'T00:00:00Z') - n * 864e5).toISOString().slice(0, 10);
      const to = url.searchParams.get('to') || today;
      if (!isDate(to)) throw new HttpError(422, 'from、to 须为 YYYY-MM-DD，from 不晚于 to');
      const from = url.searchParams.get('from') || back(to, 29);
      if (!isDate(from) || from > to) throw new HttpError(422, 'from、to 须为 YYYY-MM-DD，from 不晚于 to');
      if (from < back(to, KB_GAP_DAYS - 1)) throw new HttpError(422, '一次最多看 ' + KB_GAP_DAYS + ' 天');
      const rows = await store.listKbGaps(from, to), byCategory = {}, byNode = {};
      for (const x of rows) { byCategory[x.category] = (byCategory[x.category] || 0) + x.n; for (const id of x.nodes ? x.nodes.split(',') : ['']) byNode[id || '（没提到节点）'] = (byNode[id || '（没提到节点）'] || 0) + x.n; }
      return { from, to, rows, byCategory, byNode, total: rows.reduce((a, x) => a + x.n, 0) };
    }
    // 助手的用量和花费（管理员令牌）：按天、按模型合计的请求数、token 数（含提示缓存的写入和读取）和估算花费。from、to 同资料缺口，默认最近 30 天，最长 400 天。
    // 另给今天、这个月的合计和现在的上限设置。没有账号、没有对话内容
    if (seg[1] === 'admin' && seg[2] === 'ai-usage' && !seg[3] && m === 'GET') {
      admin(req);
      const jd = aicost.jstDays(clock()), back = (d, n) => new Date(Date.parse(d + 'T00:00:00Z') - n * 864e5).toISOString().slice(0, 10);
      const to = url.searchParams.get('to') || jd.day;
      if (!isDate(to)) throw new HttpError(422, 'from、to 须为 YYYY-MM-DD，from 不晚于 to');
      const from = url.searchParams.get('from') || back(to, 29);
      if (!isDate(from) || from > to) throw new HttpError(422, 'from、to 须为 YYYY-MM-DD，from 不晚于 to');
      if (from < back(to, 399)) throw new HttpError(422, '一次最多看 400 天');
      const usd = (micro) => Math.round(micro) / 1e6;
      const rows = (await store.listAiUsage(from, to)).map((x) => Object.assign(x, { usd: usd(x.costMicro) }));
      const total = { chats: 0, requests: 0, inputTokens: 0, outputTokens: 0, cacheWriteTokens: 0, cacheReadTokens: 0, costMicro: 0 };
      for (const x of rows) for (const k of Object.keys(total)) total[k] += x[k];
      const inTok = total.inputTokens + total.cacheWriteTokens + total.cacheReadTokens;
      const sp = await store.aiSpend(jd.day, jd.monthStart);
      return { from, to, rows, total: Object.assign(total, { usd: usd(total.costMicro), cacheReadShare: inTok ? Math.round(total.cacheReadTokens / inTok * 1000) / 1000 : null }), today: { day: jd.day, usd: usd(sp.day) }, month: { from: jd.monthStart, usd: usd(sp.month) },
        caps: { dailyUsd: aiCost.dailyUsd, monthlyUsd: aiCost.monthlyUsd, userDailyUsd: aiCost.userDailyUsd, downgradeModel: aiCost.downgradeModel, downgradeAt: aiCost.downgradeModel ? aiCost.downgradeAt : null }, model: assistant.llmConfig(process.env).model };
    }
    // 定时提醒的手动入口（管理员令牌）：现在就跑一轮。本地方式时把到时间的邮件也发掉；真实发信时提醒由定时任务在一分钟内开始发（deliverNow）。运维补跑和端到端检查用；跑多少次都不会重复发。
    if (seg[1] === 'admin' && seg[2] === 'reminders' && seg[3] === 'run' && !seg[4] && m === 'POST') {
      admin(req);
      const r = await scheduler.runOnce();
      const d = await deliverNow();
      return Object.assign(r, { sent: d.sent, failed: d.failed, dropped: d.dropped });
    }
    // 退订提醒邮件：凭邮件里的链接，不用登录。GET 只显示确认页，什么都不改（邮件服务会预先打开链接，不能因此退订）；POST 才退订。
    // 令牌对不对、原来开没开，返回的页面都一样。
    if (seg[1] === 'unsubscribe' && !seg[2] && (m === 'GET' || m === 'POST')) {
      const t = url.searchParams.get('t') || '', ok = UNSUB_TOKEN.test(t);
      if (m === 'GET') return new Html(UNSUB_ASK(ok ? t : ''));
      if (ok) await store.unsubscribeByToken(t);
      return new Html(UNSUB_DONE);
    }
    // “我今年不用申告”（见上面 TAX_ASK）：凭邮件里的链接，不用登录。GET 什么都不改；POST 才改，带 undo=1 的是改回来
    if (seg[1] === 'tax-skip' && !seg[2] && (m === 'GET' || m === 'POST')) {
      const t = url.searchParams.get('t') || '', y = url.searchParams.get('y') || '', undo = url.searchParams.get('undo') === '1', today = jstTodayIso();
      if (!UNSUB_TOKEN.test(t) || !TAX_YEAR.test(y)) return new Html(TAX_BAD);
      if (!(today >= y + '-01-01' && today <= ref.taxDue(y))) return new Html(TAX_OFF(+y));
      if (m === 'GET') return new Html((undo ? TAX_UNDO_ASK : TAX_ASK)(t, +y));
      await store.setReminderMuteByToken(t, taxMute(ref.taxDue(y)), !undo, (uid) => rules(wl.taxSkip, 'tax-skip', uid));
      return new Html((undo ? TAX_UNDONE : TAX_DONE)(t, +y));
    }
    // 找回账号：只凭邮箱，不用登录。不管这个邮箱有没有绑定过账号，返回的内容都一样。
    if (seg[1] === 'auth' && seg[2] === 'recover' && m === 'POST') {
      if (!seg[3]) {
        const email = normalizeEmail(body && body.email); // 只看写法，和有没有绑定无关
        await limit(rules(limits.reqEmail, 'req-recover-ie', limIp(req), email).concat(rules(limits.reqEmailAll, 'req-recover-em', email), rules(limits.reqIp, 'req-ip', limIp(req))), '验证码发得太频繁');
        const owner = await store.userByEmail(email), code = newCode(), mail = TEXTS.recoverCode(code);
        // 绑定过：存验证码并发邮件。没绑定过：存一个永远验不过的验证码，不发邮件，排一行占位。两种情况都是一次提交、写的行数一样。
        const challengeId = await store.createChallengeWithMail({ purpose: 'recover', userId: owner, email, code: owner ? code : null }, CODE_TTL_MS,
          owner ? { userId: owner, kind: 'code', to: email, subject: mail.subject, body: mail.text } : null);
        kick();
        return [202, { challengeId, expiresInSec: CODE_TTL_MS / 1000 }];
      }
      if (seg[3] === 'verify' && !seg[4]) {
        const code = codeOf(body);
        await limit(rules(limits.verIp, 'ver-ip', limIp(req)), '验证码试得太频繁');
        const c = await store.verifyChallenge(body.challengeId, 'recover', code);
        if (!c || !c.userId) throw new HttpError(422, BAD_CODE);
        const mail = TEXTS.newDevice(clock());
        // 新令牌只返回这一次；原来设备的令牌不动。验证码对了，还要这个邮箱此刻仍然绑在那个账号上（发码之后解除了绑定、换了邮箱、删了账号的不算）：
        // 查和发令牌在 store.createSessionWithMail 的同一个事务里（传 c.email），不是的话返回 null
        const token = await store.createSessionWithMail(c.userId, 'recover', { userId: c.userId, kind: 'notice', to: c.email, subject: mail.subject, body: mail.text }, c.email);
        if (!token) throw new HttpError(422, BAD_CODE);
        kick();
        return { id: c.userId, token };
      }
    }
    // ---- 服务商入驻：条款、申请、领取令牌、退订新咨询通知（都不用登录） ----
    if (seg[1] === 'provider-terms' && !seg[2] && m === 'GET') return { version: providerTerms, url: '/provider-terms.html' };
    // 在线支付的回调：以后接刷卡、在线支付时在这里按 :method 交给 billing 的 verifyWebhook。现在没有接入。
    if (seg[1] === 'billing' && seg[2] === 'webhook') throw new HttpError(404, '在线支付还没有接入');
    if (seg[1] === 'provider-apply') {
      const appDeps = { hasCategory: (k) => catKeys.has(k), regulated: (k) => !!ref.REGULATED[k], termsVersion: providerTerms };
      // 第一步：向这个邮箱发验证码。谁都能申请，所以对任何邮箱都一样发（返回内容、花的时间都不看邮箱的情况）。
      if (seg[2] === 'code' && !seg[3] && m === 'POST') {
        const email = normalizeEmail(body && body.email);
        await limit(rules(limits.reqEmail, 'req-papply-ie', limIp(req), email).concat(rules(limits.reqEmailAll, 'req-papply-em', email), rules(limits.reqIp, 'req-ip', limIp(req)), newAddrRule()), '验证码发得太频繁');
        const code = newCode(), mail = TEXTS.applyCode(code);
        const challengeId = await store.createChallengeWithMail({ purpose: 'papply', userId: null, email, code }, CODE_TTL_MS, { kind: 'code', to: email, subject: mail.subject, body: mail.text });
        kick();
        return [202, { challengeId, expiresInSec: CODE_TTL_MS / 1000 }];
      }
      // 核对 papply 的验证码，对了返回验证过的邮箱
      const verified = async (b) => {
        const code = codeOf(b);
        await limit(rules(limits.verIp, 'ver-ip', limIp(req)), '验证码试得太频繁');
        const c = await store.verifyChallenge(b.challengeId, 'papply', code);
        if (!c) throw new HttpError(422, BAD_CODE);
        return c.email;
      };
      // 提交申请：先校验内容（不对的话验证码不会白白用掉），再核对验证码
      if (!seg[2] && m === 'POST') {
        const b = body || {};
        codeOf(b);
        const a = validateApplication(b, appDeps);
        await limit(rules(applyLimit, 'papply-submit', limIp(req)), '提交得太频繁');
        const email = await verified(b);
        // 这时邮箱已经验证过，告诉本人“已经有一份在审核”不算泄露
        if (await store.openApplicationByEmail(email)) throw new HttpError(409, '这个邮箱已经有一份在审核中或等待修改的申请。请在“查看或修改申请”里查看');
        if (await store.providerByContact(email)) throw new HttpError(409, '这个邮箱已经是一家服务商的联系邮箱');
        const r = await store.submitApplication(Object.assign({}, a, { email, termsVersion: providerTerms }), (ref) => { const mm = TEXTS.applyReceived(ref); return { subject: mm.subject, body: mm.text }; });
        // 同时提交的另一份刚好先写进去了：和上面同样的答复
        if (r.conflict === 'open') throw new HttpError(409, '这个邮箱已经有一份在审核中或等待修改的申请。请在“查看或修改申请”里查看');
        if (r.conflict === 'provider') throw new HttpError(409, '这个邮箱已经是一家服务商的联系邮箱');
        kick();
        return [201, { ref: r.ref }];
      }
      // 查看或修改：凭验证码拿到这个邮箱最近的一份申请和确认（30 分钟内用来修改、撤回）
      if (seg[2] === 'open' && !seg[3] && m === 'POST') {
        const email = await verified(body || {});
        const a = await store.latestApplicationByEmail(email);
        if (!a) throw new HttpError(404, '这个邮箱还没有提交过入驻申请');
        return { application: applicantView(a), proof: await store.createApplyProof(a.id, email, APPLY_PROOF_TTL_MS), expiresInSec: APPLY_PROOF_TTL_MS / 1000 };
      }
      if (seg[2] && seg[2] !== 'code' && seg[2] !== 'open' && !seg[3] && (m === 'PUT' || m === 'DELETE')) {
        const a = await store.applicationByRef(seg[2]);
        if (!a || !await store.applyProofOk(a.id, body && body.proof)) throw new HttpError(403, '确认已过期或不对。请重新用邮箱收验证码，打开“查看或修改申请”');
        if (m === 'DELETE') {
          if (!await store.withdrawApplication(a.id)) throw new HttpError(409, '这份申请已经审核完，不能撤回');
          return [204, null];
        }
        if (a.status !== 'changes_requested') throw new HttpError(409, '只有被要求修改的申请才能重新提交');
        const x = validateApplication(body || {}, appDeps);
        if (!await store.resubmitApplication(a.id, x, providerTerms)) throw new HttpError(409, '只有被要求修改的申请才能重新提交');
        const mm = TEXTS.applyReceived(a.ref);
        await store.enqueueMail({ kind: 'notice', prio: PRIO.provider, to: a.email, subject: mm.subject, body: mm.text });
        kick();
        return { application: applicantView(await store.getApplication(a.id)) };
      }
      throw new HttpError(404, '没有这个接口');
    }
    // 领取服务商令牌：凭联系邮箱的验证码。不管邮箱是不是在架服务商的联系邮箱，返回的都一样（不是的话存一个永远验不过的验证码，排一行占位）。
    if (seg[1] === 'provider-claim' && m === 'POST') {
      if (seg[2] === 'code' && !seg[3]) {
        const email = normalizeEmail(body && body.email);
        await limit(rules(limits.reqEmail, 'req-pclaim-ie', limIp(req), email).concat(rules(limits.reqEmailAll, 'req-pclaim-em', email), rules(limits.reqIp, 'req-ip', limIp(req))), '验证码发得太频繁');
        const owner = await store.claimableProviderByEmail(email), code = newCode(), mail = TEXTS.claimCode(code);
        const challengeId = await store.createChallengeWithMail({ purpose: 'pclaim', userId: owner, email, code: owner ? code : null }, CODE_TTL_MS,
          owner ? { kind: 'code', to: email, subject: mail.subject, body: mail.text } : null);
        kick();
        return [202, { challengeId, expiresInSec: CODE_TTL_MS / 1000 }];
      }
      if (!seg[2]) {
        const code = codeOf(body);
        await limit(rules(limits.verIp, 'ver-ip', limIp(req)), '验证码试得太频繁');
        const c = await store.verifyChallenge(body.challengeId, 'pclaim', code);
        // 验证码对了，还要这个邮箱此刻仍是那家在架服务商的联系邮箱（发码之后下架了的不算）
        if (!c || !c.userId || await store.claimableProviderByEmail(c.email) !== c.userId) throw new HttpError(422, BAD_CODE);
        const mm = TEXTS.tokenIssued(clock());
        const token = await store.claimProviderToken(c.userId, { to: c.email, subject: mm.subject, body: mm.text });
        kick();
        return { token };
      }
    }
    // 关闭新咨询通知：凭邮件里的链接，不用登录。GET 只显示确认页，POST 才关。令牌对不对、原来开没开，返回的页面都一样。
    if (seg[1] === 'provider-unsubscribe' && !seg[2] && (m === 'GET' || m === 'POST')) {
      const t = url.searchParams.get('t') || '', ok = UNSUB_TOKEN.test(t);
      if (m === 'GET') return new Html(PUNSUB_ASK(ok ? t : ''));
      if (ok) await store.providerUnsubscribe(t);
      return new Html(PUNSUB_DONE);
    }
    if (seg[1] === 'providers' && !seg[2] && m === 'GET') {
      // 名单上公开：名称、类别、区域、语言、收费说明、登录番号、所属会、事务所地址；联系邮箱不公开
      const pub = (p) => ({ id: p.id, name: p.name, category: p.category, area: p.area, langs: p.langs, feeNote: p.feeNote, licenseNo: p.licenseNo, licenseBody: p.licenseBody, address: p.address, promoted: !ref.REGULATED[p.category] }); // 含推广：非士业一律标，按类别定，不看库里存的收费方式
      return (await store.listProviders(url.searchParams.get('category') || undefined, billing.todayOf())).map(pub);
    }
    // ---- 管理员：入驻申请的审核 ----
    if (seg[1] === 'admin' && seg[2] === 'applications') {
      const who = admin(req);
      if (!seg[3] && m === 'GET') return (await store.listApplications(url.searchParams.get('status') || undefined)).map(adminView);
      const a = seg[3] ? await store.getApplication(seg[3]) : null;
      if (!a) throw new HttpError(404, '没有这份申请');
      if (!seg[4] && m === 'GET') return adminView(a);
      // 批准、拒绝、要求修改都要带上管理员看到的 reviewKey（GET 返回的）：看完之后申请人又改过就返回 409，要重新打开再审
      const CHANGED = '申请在你打开之后有过修改（例如申请人重新提交了），请重新打开这份申请、核对新的内容后再操作';
      const sameVersion = (x, b) => { if (typeof b.reviewKey !== 'string' || !b.reviewKey) throw new HttpError(422, '要带上 reviewKey（打开申请时看到的版本）'); if (x.reviewKey !== b.reviewKey) throw new HttpError(409, CHANGED); };
      const onlyKeys = (b, keys) => { for (const k of Object.keys(b || {})) if (!keys.includes(k)) throw new HttpError(422, k === 'amount' ? '金额只按价目表，不能指定' : '未知字段：' + k); };
      if (seg[4] === 'approve' && !seg[5] && m === 'POST') {
        const b = body || {};
        onlyKeys(b, ['licenseCheck', 'reviewKey']);
        const check = licenseCheckOf(b.licenseCheck, a.category);
        if (a.status !== 'pending') throw new HttpError(409, '这份申请不在审核中（' + a.status + '）');
        sameVersion(a, b);
        if (billing.config.chargeBlocked) throw new HttpError(409, NO_REG_NO);
        const inv = billing.firstInvoice(a.category);
        const r = await store.approveApplication(a.id, who, check, inv, (x) => { const mm = TEXTS.applyApproved(a.ref, appUrlOf() + '/provider.html', x, billing.config.issueDays, billing.firstPaid(a.category, x.periodEnd), billing.config.graceDays); return { subject: mm.subject, body: mm.text }; }, b.reviewKey);
        // 批准本身在事务里再查一次（申请那一行 FOR UPDATE）。两位管理员同时批准时，晚到的那位和事先检查拦下的答复一样（同样的说明）
        if (!r) { const now2 = await store.getApplication(a.id); throw new HttpError(409, now2.status !== 'pending' ? '这份申请不在审核中（' + now2.status + '）' : now2.reviewKey !== b.reviewKey ? CHANGED : '申请的联系邮箱已经是别家服务商的联系邮箱'); }
        kick();
        return r; // 没有令牌：令牌由服务商自己用联系邮箱领取
      }
      if ((seg[4] === 'reject' || seg[4] === 'request-changes') && !seg[5] && m === 'POST') {
        const b = body || {}, key = seg[4] === 'reject' ? 'reason' : 'message';
        onlyKeys(b, [key, 'reviewKey']);
        const msg = b[key];
        if (typeof msg !== 'string' || msg.trim().length < 5 || msg.length > 500) throw new HttpError(422, (key === 'reason' ? '理由' : '说明') + '须为5至500字（会写进发给申请人的邮件）');
        assertNoSensitive(msg, key === 'reason' ? '理由' : '说明');
        if (a.status !== 'pending') throw new HttpError(409, '这份申请不在审核中（' + a.status + '）');
        sameVersion(a, b);
        const mm = seg[4] === 'reject' ? TEXTS.applyRejected(a.ref, msg.trim()) : TEXTS.applyChanges(a.ref, msg.trim());
        if (!await store.decideApplication(a.id, seg[4] === 'reject' ? 'rejected' : 'changes_requested', who, msg.trim(), { to: a.email, subject: mm.subject, body: mm.text }, b.reviewKey)) { const now2 = await store.getApplication(a.id); throw new HttpError(409, now2.status !== 'pending' ? '这份申请不在审核中（' + now2.status + '）' : CHANGED); }
        kick();
        return adminView(await store.getApplication(a.id));
      }
      throw new HttpError(404, '没有这个接口');
    }
    // ---- 管理员：账单 ----
    if (seg[1] === 'admin' && seg[2] === 'invoices') {
      const who = admin(req);
      if (!seg[3] && m === 'GET') return Promise.all((await store.listInvoices({ status: url.searchParams.get('status') || undefined })).map(async (i) => Object.assign(i, { providerName: (await store.getProvider(i.providerId) || {}).name || '' })));
      const inv = seg[3] ? await store.getInvoice(seg[3]) : null;
      if (!inv) throw new HttpError(404, '没有这张账单');
      const b = body || {};
      if (seg[4] === 'paid' && !seg[5] && m === 'POST') {
        for (const k of Object.keys(b)) if (!['paidOn', 'note'].includes(k)) throw new HttpError(422, k === 'amount' || k === 'amountYen' ? '金额只按价目表，不能指定' : '未知字段：' + k);
        if (!isDate(b.paidOn) || b.paidOn > billing.todayOf()) throw new HttpError(422, 'paidOn 须为 YYYY-MM-DD 的入账日，不能晚于今天');
        if (b.note != null && (typeof b.note !== 'string' || b.note.length > 200)) throw new HttpError(422, '备注须为200字以内');
        assertNoSensitive(b.note, '备注');
        if (!await store.markInvoicePaid(inv.id, b.paidOn, who, b.note ? b.note.trim() : '')) throw new HttpError(409, '这张账单不是待付款状态（' + inv.status + '）');
        return await store.getInvoice(inv.id);
      }
      if (seg[4] === 'void' && !seg[5] && m === 'POST') {
        for (const k of Object.keys(b)) if (k !== 'reason') throw new HttpError(422, '未知字段：' + k);
        if (typeof b.reason !== 'string' || b.reason.trim().length < 2 || b.reason.length > 200) throw new HttpError(422, '作废理由须为2至200字');
        assertNoSensitive(b.reason, '理由');
        if (!await store.voidInvoice(inv.id, b.reason.trim(), who)) throw new HttpError(409, '这张账单不是待付款状态（' + inv.status + '）');
        return await store.getInvoice(inv.id);
      }
      throw new HttpError(404, '没有这个接口');
    }
    // 现在跑一轮：老服务商迁移、开账单、付款提醒、新咨询通知，再把到时间的邮件发掉。跑多少次都不会重复发。
    if (seg[1] === 'admin' && seg[2] === 'billing' && seg[3] === 'run' && !seg[4] && m === 'POST') {
      admin(req);
      const r = await billing.runOnce(), n = await notifier.runOnce();
      const d = await deliverNow();
      return Object.assign(r, { notices: n.mails, sent: d.sent, failed: d.failed, dropped: d.dropped });
    }
    if (seg[1] === 'admin' && seg[2] === 'providers') {
      admin(req);
      if (!seg[3] && m === 'GET') {
        return Promise.all((await store.listAllProviders()).map(async (p) => {
          const meta = await store.providerMeta(p.id) || {}, c = await store.providerContact(p.id), inv = (await store.listInvoices({ providerId: p.id }))[0] || null;
          return Object.assign(p, await store.providerListing(p.id, billing.todayOf()), { freeUntil: await billing.freeEndOf(p.id), source: meta.source || 'legacy', address: meta.address || '', licenseBody: meta.licenseBody || '', claimed: !!meta.claimedAt, contact: c ? maskEmail(c.email) : null, notify: !!c && c.notify, latestInvoice: inv && { id: inv.id, refCode: inv.refCode, period: inv.period, status: inv.status, dueDate: inv.dueDate, amountYen: inv.amountYen } });
        }));
      }
      // 管理员直接入驻：会把令牌返回给管理员，所以只在 createApp({ allowDirectProvider: true }) 时开（测试和端到端用），正式环境 404
      if (!seg[3] && m === 'POST' && opts.allowDirectProvider) {
        const b = body || {};
        if (typeof b.name !== 'string' || b.name.trim().length < 2 || b.name.length > 80) throw new HttpError(422, '名称须为2至80字');
        if (!catKeys.has(b.category)) throw new HttpError(422, '服务类别无效');
        const regulated = !!ref.REGULATED[b.category];
        // 收费方式只按类别定（士业 fixed_listing，其余 affiliate_disclosed，都只付固定的展示费），请求里的 feeModel 只能和它一致。
        const feeModel = feeModelOf(regulated);
        if (b.feeModel != null && b.feeModel !== feeModel) throw new HttpError(422, regulated ? '士业只能按固定展示费入驻，不能按成交抽成' : '非士业的收费方式固定为 affiliate_disclosed（同样只付固定的展示费，名单上标明含推广），不能指定');
        for (const k of ['area', 'langs', 'feeNote', 'licenseNo', 'licenseBody', 'address']) if (b[k] != null && (typeof b[k] !== 'string' || b[k].length > 200)) throw new HttpError(422, k + ' 须为200字以内的文字');
        for (const k of ['name', 'area', 'langs', 'feeNote', 'address']) assertNoSensitive(b[k], k);
        // 和入驻申请同一套检查：名单上的文字没有保证类用语，登录番号的格式和所属会
        assertListingText(b);
        const lic = checkLicense(b.category, b.licenseNo, b.licenseBody);
        return [201, await store.createProvider({ name: b.name.trim(), category: b.category, area: b.area, langs: b.langs, feeNote: b.feeNote, address: b.address, licenseNo: lic.licenseNo || null, licenseBody: lic.licenseBody || null, feeModel })];
      }
      if (m === 'PUT' && seg[3] && seg[4] === 'active' && !seg[5]) { if (!await store.getProvider(seg[3])) throw new HttpError(404, '没有这个服务商'); await store.setProviderActive(seg[3], !body || body.active !== false); return { ok: true }; }
      throw new HttpError(404, '没有这个接口');
    }
    if (seg[1] === 'provider') {
      const p = await provider(req);
      if (seg[2] === 'me' && !seg[3] && m === 'GET') {
        const meta = await store.providerMeta(p.id) || {}, c = await store.providerContact(p.id);
        // free：免费期和之后第一期从哪天起收费（工作台按它写说明）；issueDays：账单在开始收费之前几天开出
        return Object.assign(p, await store.providerListing(p.id, billing.todayOf()), { freeUntil: await billing.freeEndOf(p.id), free: await billing.freeInfo(p.id), issueDays: billing.config.issueDays, address: meta.address || '', licenseBody: meta.licenseBody || '', termsVersion: meta.termsVersion || null, notify: !!c && c.notify, contact: c ? maskEmail(c.email) : null });
      }
      if (seg[2] === 'me' && seg[3] === 'notify' && !seg[4] && m === 'PUT') {
        if (!body || typeof body.on !== 'boolean') throw new HttpError(422, 'on 须为 true 或 false');
        if (!await store.setProviderNotify(p.id, body.on)) throw new HttpError(409, '没有登记联系邮箱，收不到通知');
        return { notify: body.on };
      }
      // 自己的账单，带付款说明（振込先和参考编号）；管理员的入账备注不给
      if (seg[2] === 'invoices' && !seg[3] && m === 'GET') {
        // 免费期的覆盖记录不是账单，不列出。prorated：免费期之后（或免费期过后才领取时领取之后）的第一期不是整月，金额按天折算
        return (await store.listInvoices({ providerId: p.id })).filter((i) => i.method !== FREE).map((i) => ({ id: i.id, refCode: i.refCode, period: i.period, periodStart: i.periodStart, periodEnd: i.periodEnd, prorated: i.periodStart !== i.period + '-01', amountYen: i.amountYen, taxYen: billing.config.regNo ? i.taxYen : null, regNo: billing.config.regNo || null, status: i.status, dueDate: i.dueDate, paidOn: i.paidOn, payText: i.status === 'issued' ? billing.payText(i) : '' }));
      }
      if (seg[2] === 'inquiries' && !seg[3] && m === 'GET') return await store.listInquiriesFor(p.id);
      if (seg[2] === 'inquiries' && seg[3]) {
        const q = await store.inquiryOf(p.id, seg[3]); if (!q) throw new HttpError(404, '没有这条咨询');
        if (seg[4] === 'form') return await providerForm(p, q, seg, m, body);
        if (seg[4] === 'reply' && m === 'POST') {
          const t = body && body.text;
          if (typeof t !== 'string' || t.trim().length < 2 || t.length > 3000) throw new HttpError(422, '回复须为2至3000字');
          assertNoSensitive(t, '回复');
          assertNoClaims(t, '回复'); // 服务商条款第 5 条：回复里也不能写“包过”“保证获批”这类话（“不能保证”这种提醒可以写）
          if (q.status === 'closed') throw new HttpError(409, '这条咨询已经结束');
          // 事先查过一次；同时点了“结束”的（另一台设备、另一台机器）由 store.addReply 在同一个事务里再拦一次
          if (!await store.addReply(q.id, t.trim())) throw new HttpError(409, '这条咨询已经结束');
          return [201, { ok: true }];
        }
        if (seg[4] === 'status' && m === 'PUT') {
          if (!['viewed', 'closed'].includes(body && body.status)) throw new HttpError(422, 'status 须为 viewed 或 closed');
          if (!(body.status === 'viewed' && q.status !== 'sent')) await store.setInquiryStatus(q.id, body.status);
          return { ok: true };
        }
      }
      throw new HttpError(404, '没有这个接口');
    }
    // 文书准备的表格（不用登录）：列表和一份表格的全部栏目
    if (seg[1] === 'forms' && formsOn && m === 'GET' && !seg[3]) {
      const all = forms.loadForms();
      if (!seg[2]) return { version: all.version, sheetLabel: forms.SHEET_LABEL, forms: all.list.map(forms.formSummary) };
      const f = forms.formOf(seg[2]); if (!f) throw new HttpError(404, '没有这份表格');
      return Object.assign({}, f, { paperText: forms.PAPER_TEXT, judgmentText: forms.JUDGMENT_TEXT, sheetLabel: forms.SHEET_LABEL });
    }
    if (seg[1] === 'providers' && seg[2] === 'categories' && m === 'GET') {
      // 所有服务商都只付固定的展示费，不按咨询数、成交或结果付费。feeModel 只区分标不标“含推广”：
      // 士业 fixed_listing（不标），其余 affiliate_disclosed（名单上标明含推广；名字是早先定的，为了兼容没有改，不表示有佣金）。
      return ref.CATS.map((c) => ({ key: c[0], name: c[1], what: c[2], regulated: !!ref.REGULATED[c[0]], feeModel: feeModelOf(!!ref.REGULATED[c[0]]), promoted: !ref.REGULATED[c[0]] }));
    }
    if (seg[1] === 'users') {
      if (!seg[2] && m === 'POST') {
        if (!body || body.accept !== termsVersion) throw new HttpError(422, '要先同意使用条款和隐私政策（版本 ' + termsVersion + '）');
        await limit(rules(wl.signupIp, 'signup-ip', limIp(req)), '新建账号太频繁');
        return [201, await store.createUser(termsVersion)];
      }
      const u = await user(seg[2], req);
      const sub = seg[3];
      if (!sub && m === 'GET') return u;
      // 刚用邮箱找回登录的设备：cooldownMs 之内不能删除账号（见 EMAIL_COOLDOWN_MS 下面的说明）
      if (!sub && m === 'DELETE') {
        await recoverCooldown(u, req, '删除账号（防止别人拿到一次验证码就删掉你的全部数据）');
        await store.deleteUser(u.id); return [204, null];
      }
      // 条款改版后重新同意。accept 必须是当前版本。
      if (sub === 'consent' && m === 'POST' && !seg[4]) {
        if (!body || body.accept !== termsVersion) throw new HttpError(422, '要先同意使用条款和隐私政策（版本 ' + termsVersion + '）');
        if (u.consentVersion !== termsVersion) await store.renewConsent(u.id, termsVersion);
        return await store.getUser(u.id);
      }
      // 同意的还是旧版本：只能读取自己的数据、删除账号、重新同意（上面三个），其余一律先拦下。
      // 例外是“收回”类的操作：查看绑定的邮箱、关掉邮件提醒、解除邮箱（连同解除之前验证原来的邮箱）。不同意新条款的人也要能让我们不再给他发邮件、不再留着他的邮箱。
      // 解除邮箱要先验证原来的邮箱，所以“验证原邮箱以便解除”（action: 'remove'）的两步也算在收回里。
      // 清空助手的对话记录也算收回
      // 删除一份文书准备的草稿也算收回
      // 删除缴费记录（一期或全部）也算收回
      // 删除日语考试的计划或成绩也算收回
      const withdraw = (['exam-plans', 'exam-results'].includes(sub) && !!seg[4] && !seg[5] && m === 'DELETE') || (sub === 'chat' && !seg[4] && m === 'DELETE') || (sub === 'ledger' && m === 'DELETE' && (!seg[4] || (!!seg[5] && !seg[6]))) || (sub === 'form-drafts' && !!seg[4] && !seg[5] && m === 'DELETE') || sub === 'email' && ((!seg[4] && (m === 'GET' || m === 'DELETE')) || (seg[4] === 'reminders' && !seg[5] && m === 'PUT' && !!body && body.on === false) ||
        (seg[4] === 'old' && (!seg[5] || (seg[5] === 'verify' && !seg[6])) && m === 'POST' && !!body && body.action === 'remove'));
      if (u.consentVersion !== termsVersion && !withdraw) throw new HttpError(409, '使用条款和隐私政策已更新（版本 ' + termsVersion + '）。请刷新页面，重新确认后继续使用');
      // ---- 邮箱：绑定、查看、解除 ----
      if (sub === 'email') {
        // 这台设备是刚用邮箱找回登录的、账号上已经绑着邮箱：暂时不能换绑或解除
        const cooldown = () => recoverCooldown(u, req, '更换或解除绑定的邮箱（防止别人拿到一次验证码就把你的邮箱换掉）');
        // 账号上已经绑着邮箱时，更换（action 'change'）和解除（'remove'）都要带上原来的邮箱验证过之后拿到的确认 proof（见下面的 /email/old）。
        // 从哪台设备操作都一样。原来的邮箱收不到信了的人：不能换绑也不能解除（没有绕过的办法，客服也不替人改），可以删除账号重新开始。
        const needProof = async (action, proof) => {
          if (await store.getEmail(u.id) && !await store.proofOk(u.id, action, proof)) throw new HttpError(403, '要先输入发到原来邮箱的验证码，确认是你本人在' + (action === 'remove' ? '解除' : '更换') + '邮箱（确认后 ' + PROOF_TTL_MS / 60000 + ' 分钟内有效，过期了请重新验证原来的邮箱）');
        };
        const actionOf = (b) => { if (!b || !['change', 'remove'].includes(b.action)) throw new HttpError(422, "action 须为 'change' 或 'remove'"); return b.action; };
        if (!seg[4] && m === 'GET') { const e = await store.getEmail(u.id); return { email: e ? maskEmail(e.email) : null, verified: !!e, remindOptIn: !!e && e.remindOptIn }; }
        // 验证原来的邮箱，第一步：向账号现在绑着的邮箱发验证码。body { action }。
        if (seg[4] === 'old' && !seg[5] && m === 'POST') {
          const action = actionOf(body);
          const cur = await store.getEmail(u.id);
          if (!cur) throw new HttpError(409, '这个账号没有绑定邮箱');
          await cooldown();
          await limit(rules(limits.reqEmail, 'req-old-ue', u.id, cur.email).concat(rules(limits.reqEmailAll, 'req-old-em', cur.email), rules(limits.reqIp, 'req-ip', limIp(req)), rules(limits.reqUser, 'req-u', u.id)), '验证码发得太频繁');
          const code = newCode(), mail = TEXTS.oldCode(action, code);
          const challengeId = await store.createChallengeWithMail({ purpose: 'old-' + action, userId: u.id, email: cur.email, code }, CODE_TTL_MS, { userId: u.id, kind: 'code', to: cur.email, subject: mail.subject, body: mail.text });
          kick();
          return [202, { challengeId, expiresInSec: CODE_TTL_MS / 1000 }];
        }
        // 第二步：body { action, challengeId, code }，对了返回 { proof, expiresInSec }（proof 只返回这一次）。
        if (seg[4] === 'old' && seg[5] === 'verify' && !seg[6] && m === 'POST') {
          const action = actionOf(body), code = codeOf(body);
          await limit(rules(limits.verIp, 'ver-ip', limIp(req)).concat(rules(limits.verUser, 'ver-u', u.id)), '验证码试得太频繁');
          await cooldown();
          const c = await store.verifyChallenge(body.challengeId, 'old-' + action, code, u.id);
          const cur = await store.getEmail(u.id);
          // 验证的必须是账号此刻绑着的邮箱（发码之后已经换掉、解除的不算）
          if (!c || !cur || cur.email !== c.email) throw new HttpError(422, BAD_CODE);
          return { proof: await store.createProof(u.id, c.email, action, PROOF_TTL_MS), expiresInSec: PROOF_TTL_MS / 1000 };
        }
        if (!seg[4] && m === 'POST') {
          const b = body || {};
          const email = normalizeEmail(b.email);
          if (b.consent !== true) throw new HttpError(422, '绑定之前要先同意我们保存这个邮箱地址，用于找回账号、发送验证码和新设备登录通知');
          await cooldown();
          await needProof('change', b.proof); // 只查不用掉：新邮箱的验证码可以重发；真正用掉在 /verify 换绑的那一刻
          await limit(rules(limits.reqEmail, 'req-bind-ue', u.id, email).concat(rules(limits.reqEmailAll, 'req-bind-em', email), rules(limits.reqIp, 'req-ip', limIp(req)), rules(limits.reqUser, 'req-u', u.id), newAddrRule()), '验证码发得太频繁');
          // 这个邮箱已经绑在别的账号上：返回的内容一样，但发过去的是“已经绑定过”的说明，存下的验证码永远验不过。
          const owner = await store.userByEmail(email), taken = !!owner && owner !== u.id;
          const code = newCode(), mail = taken ? TEXTS.taken() : TEXTS.bindCode(code);
          const challengeId = await store.createChallengeWithMail({ purpose: 'bind', userId: u.id, email, code: taken ? null : code }, CODE_TTL_MS, { userId: taken ? owner : u.id, kind: taken ? 'notice' : 'code', to: email, subject: mail.subject, body: mail.text });
          kick();
          return [202, { challengeId, expiresInSec: CODE_TTL_MS / 1000 }];
        }
        if (seg[4] === 'verify' && !seg[5] && m === 'POST') {
          const code = codeOf(body);
          await limit(rules(limits.verIp, 'ver-ip', limIp(req)).concat(rules(limits.verUser, 'ver-u', u.id)), '验证码试得太频繁');
          await cooldown();
          await needProof('change', body.proof); // 先查，确认不对时不白白用掉新邮箱的验证码
          const c = await store.verifyChallenge(body.challengeId, 'bind', code, u.id);
          // 换了邮箱：给原来的邮箱发一封告知（不写新邮箱是什么），原来的邮箱因此不会被人悄悄换掉。确认在换绑的同一个事务里用掉。
          const bye = TEXTS.emailChanged(clock());
          if (!c || !await store.bindEmail(u.id, c.email, termsVersion, { subject: bye.subject, body: bye.text }, body.proof)) throw new HttpError(422, BAD_CODE);
          kick();
          if (body.remindOptIn === true) await store.setRemindOptIn(u.id, true); // 绑定时顺便打开提醒邮件（要明确传 true）
          return { email: maskEmail(c.email), verified: true, remindOptIn: (await store.getEmail(u.id)).remindOptIn };
        }
        if (!seg[4] && m === 'DELETE') {
          await cooldown();
          const proof = body && body.proof;
          await needProof('remove', proof);
          const bye = TEXTS.emailRemoved(clock()); // 给解除掉的邮箱发最后一封告知，发出后地址就不留了
          // 确认在解除的同一个事务里用掉；刚好同时被别的请求用掉了的，邮箱还在，按没确认处理
          if (!await store.removeEmail(u.id, { subject: bye.subject, body: bye.text }, proof) && await store.getEmail(u.id)) await needProof('remove', null);
          kick();
          return [204, null];
        }
        // 提醒邮件的开关。默认关；只有绑定并验证过邮箱才能开。换绑邮箱后要重新开。
        if (seg[4] === 'reminders' && !seg[5] && m === 'PUT') {
          if (!body || typeof body.on !== 'boolean') throw new HttpError(422, 'on 须为 true 或 false');
          if (!await store.getEmail(u.id)) throw new HttpError(409, '要先绑定邮箱，才能打开邮件提醒');
          await store.setRemindOptIn(u.id, body.on);
          return { remindOptIn: (await store.getEmail(u.id)).remindOptIn };
        }
        throw new HttpError(404, '没有这个接口');
      }
      // ---- 登录的设备：查看、让其他设备退出 ----
      if (sub === 'sessions' && !seg[4]) {
        if (m === 'GET') return await store.listSessions(u.id, bearer(req));
        if (m === 'DELETE') {
          await recoverCooldown(u, req, '让其他设备退出（防止别人拿到一次验证码就让你自己的设备掉线）');
          await store.revokeOtherSessions(u.id, bearer(req)); return [204, null];
        }
      }
      if (sub === 'events') {
        if (m === 'GET') return (await store.listEvents(u.id)).map((ev) => Object.assign(ev, { label: evTypes.has(ev.type) ? ref.EVRULES[ev.type][0] : '' }));
        if (m === 'POST') {
          const b = body || {};
          if (typeof b.type !== 'string' || !evTypes.has(b.type)) throw new HttpError(422, '事件类型无效');
          if (!isDate(b.date)) throw new HttpError(422, 'date 须为 YYYY-MM-DD，且是真实存在的日期');
          if (b.note != null && (typeof b.note !== 'string' || b.note.length > 200)) throw new HttpError(422, 'note 须为200字以内');
          assertNoSensitive(b.note, '备注');
          if (await store.countEvents(u.id) >= EVENTS_MAX) throw new HttpError(409, '记录的事件已经有 ' + EVENTS_MAX + ' 条了，请先删掉不需要的再记');
          await limit(rules(wl.evUser, 'ev-u', u.id), '记录得太频繁');
          // deadlines：按现在的身份，这件事产生几条期限（0 时网页说明“这里没有登记到对应的期限”，不说没有法定期限）
          let evId;
          try { evId = await store.addEvent(u.id, { type: b.type, date: b.date, note: b.note }, EVENTS_MAX); } catch (err) { if (err && err.status === 409) throw new HttpError(409, '记录的事件已经有 ' + EVENTS_MAX + ' 条了，请先删掉不需要的再记'); throw err; }
          return [201, { id: evId, deadlines: (await engineFor(u)).eventDeadlines({ type: b.type, date: b.date }).length }];
        }
        if (m === 'DELETE' && seg[4] && !seg[5]) { if (!await store.deleteEvent(u.id, seg[4])) throw new HttpError(404, '没有这个事件'); return [204, null]; }
        // “我已经办了”：body { done: true, on?: 日期（默认今天，不早于事件那天、不晚于今天） } 或 { done: false } 取消
        if (m === 'PUT' && seg[4] && seg[5] === 'done' && !seg[6]) {
          const b = body || {};
          if (typeof b.done !== 'boolean') throw new HttpError(422, 'done 须为 true 或 false');
          for (const k of Object.keys(b)) if (k !== 'done' && k !== 'on') throw new HttpError(422, '未知字段：' + k);
          const ev = (await store.listEvents(u.id)).find((x) => x.id === seg[4]);
          if (!ev) throw new HttpError(404, '没有这个事件');
          let on = null;
          if (b.done) {
            on = b.on == null ? jstTodayIso() : b.on;
            if (!isDate(on) || on > jstTodayIso() || on < ev.date) throw new HttpError(422, 'on 须为 YYYY-MM-DD，不早于这件事的日期（' + ev.date + '）、不晚于今天');
          }
          await limit(rules(wl.evUser, 'ev-u', u.id), '记录得太频繁');
          await store.setEventDone(u.id, ev.id, on);
          return { id: ev.id, doneOn: on };
        }
      }
      // ---- 缴费记录（只记日期、方式和收据放在哪里，不记金额，不收图片、账号、卡号） ----
      if (sub === 'ledger') {
        if (!seg[4] && m === 'GET') {
          const from = url.searchParams.get('from'), to = url.searchParams.get('to');
          if ((from && !isDate(from)) || (to && !isDate(to)) || (from && to && from > to)) throw new HttpError(422, 'from、to 须为 YYYY-MM-DD，from 不晚于 to');
          // 范围有上限：一次最多看 10 年前到 2 年后（默认是住民税近 5 个年度、年金和医保近 24 个月到 12 个月后），不让一个请求生成几万期
          const today = jstTodayIso(), lo = (+today.slice(0, 4) - 10) + today.slice(4), hi = (+today.slice(0, 4) + 2) + today.slice(4);
          if ((from && from < lo) || (to && to > hi) || (from && !to && from > hi) || (to && !from && to < lo)) throw new HttpError(422, 'from、to 须在 ' + lo + ' 至 ' + hi + ' 之间');
          return (await engineFor(u)).ledgerView(from || null, to || null);
        }
        if (!seg[4] && m === 'DELETE') return { n: await store.clearLedger(u.id) };
        if (seg[4] === 'backfill' && !seg[5] && m === 'POST') return await ledgerBackfill(u, body || {});
        if (seg[4] && seg[5] && !seg[6]) {
          let period;
          try { period = decodeURIComponent(seg[5]); } catch { period = null; }
          const kind = seg[4], e = await engineFor(u);
          if (!e.ledgerPeriodOk(kind, period)) throw new HttpError(422, '缴费的种类或期无效（年金、医保写 YYYY-MM，住民税写 FY年度 或 FY年度-第几期）');
          if (m === 'DELETE') { if (!await store.deleteLedger(u.id, kind, period)) throw new HttpError(404, '没有这一期的记录'); return [204, null]; }
          if (m === 'PUT') {
            const item = await ledgerItemOf(u, e, kind, period, body);
            await limit(rules(wl.ledgerUser, 'ledger-u', u.id), '记录得太频繁');
            try { await store.upsertLedger(u.id, item); } catch (err) { if (err && err.status === 409) throw new HttpError(409, err.message); throw err; }
            return { item: await store.getLedger(u.id, kind, period) };
          }
        }
        throw new HttpError(404, '没有这个接口');
      }
      // ---- 日语考试：计划（日期只用资料里的和你填的）、成绩（不记受验番号）、结果对各目标的影响（自测） ----
      if (sub === 'exams') {
        if (!seg[4] && m === 'GET') {
          const e = await engineFor(u), v = e.examView();
          return Object.assign(v, { effects: v.latestPassed ? e.examEffects(v.latestPassed.examId, v.latestPassed.level, v.latestPassed.score) : [] });
        }
        if (seg[4] === 'effects' && !seg[5] && m === 'GET') {
          const e = await engineFor(u), X = e.examData(), ex = exams.examOf(X, url.searchParams.get('exam'));
          if (!ex) throw new HttpError(422, 'exam 须为 ' + X.exams.map((x) => x.id).join('、') + ' 之一');
          const lv = url.searchParams.get('level'), sc = url.searchParams.get('score');
          let level = null, score = null;
          if (lv) { if (!ex.scale || ex.scale.kind !== 'level' || !ex.scale.levels.includes(lv.toUpperCase())) throw new HttpError(422, 'level 无效'); level = lv.toUpperCase(); }
          if (sc) { const r = ex.scale && (ex.scale.kind === 'score' ? ex.scale : ex.scale.score); if (!r || !/^\d{1,4}$/.test(sc) || +sc < r.min || +sc > r.max) throw new HttpError(422, 'score 无效'); score = +sc; }
          return { exam: ex.id, level, score, effects: e.examEffects(ex.id, level, score), selfTest: true, note: '自测，不是能否获批的判断；什么都没有保存。' };
        }
        throw new HttpError(404, '没有这个接口');
      }
      if (sub === 'exam-plans' || sub === 'exam-results') {
        const X = (await engineFor(u)).examData(), today = jstTodayIso(), plans = sub === 'exam-plans';
        const view = async () => (await engineFor(await store.getUser(u.id))).examView();
        if (seg[4] && !seg[5] && m === 'DELETE') {
          if (!(plans ? await store.deleteExamPlan(u.id, seg[4]) : await store.deleteExamResult(u.id, seg[4]))) throw new HttpError(404, plans ? '没有这份考试计划' : '没有这条考试记录');
          return [204, null];
        }
        if (plans && !seg[4] && m === 'POST') {
          const p = exams.validatePlan(body, X, today);
          await limit(rules(wl.examUser, 'exam-u', u.id), '记录得太频繁');
          let saved;
          try { saved = await store.addExamPlan(u.id, p, exams.PLANS_MAX); } catch (err) { if (err && err.status === 409) throw new HttpError(409, err.message); throw err; }
          return [201, { plan: (await view()).plans.find((x) => x.id === saved.id) }];
        }
        if (plans && seg[4] && !seg[5] && m === 'PUT') {
          const had = await store.getExamPlan(u.id, seg[4]);
          if (!had) throw new HttpError(404, '没有这份考试计划');
          const p = exams.validatePlanPatch(body, had, X, today);
          await limit(rules(wl.examUser, 'exam-u', u.id), '记录得太频繁');
          await store.updateExamPlan(u.id, had.id, p);
          return { plan: (await view()).plans.find((x) => x.id === had.id) };
        }
        if (!plans && ((!seg[4] && m === 'POST') || (seg[4] && !seg[5] && m === 'PUT'))) {
          // apply：用这个结果更新“我的情况”里的日语水平（JLPT 合格才改；比原来低的先返回 needConfirm，带 allowDowngrade: true 再提交才改）
          const b = Object.assign({}, body || {}), apply = b.apply === true, allowDowngrade = b.allowDowngrade === true;
          if (b.apply != null && typeof b.apply !== 'boolean') throw new HttpError(422, 'apply 须为 true 或 false');
          delete b.apply; delete b.allowDowngrade;
          await limit(rules(wl.examUser, 'exam-u', u.id), '记录得太频繁');
          let r;
          try {
            r = await exams.applyResult({ store, user: u, data: X, todayIso: today, finishProfilePatch, validateProfilePatch }, b, { apply, allowDowngrade, resultId: seg[4] || null });
          } catch (err) { if (err && err.status === 409 && !(err instanceof HttpError)) throw new HttpError(409, err.message); throw err; }
          const out = { result: (await view()).results.find((x) => x.id === r.result.id) || r.result, applied: r.applied };
          if (r.applied) Object.assign(out, { profile: r.profile, version: r.version });
          if (r.needConfirm) out.needConfirm = r.needConfirm;
          if (r.same) out.same = true;
          return seg[4] ? out : [201, out];
        }
        throw new HttpError(404, '没有这个接口');
      }
      // 从今天到最早时点（永驻）：里程碑和会打断计算的事，只用资料和你记录的日期
      if (sub === 'pr-timeline' && !seg[4] && m === 'GET') return (await engineFor(u)).prTimeline();
      if (sub === 'state' && m === 'PUT') {
        // 网页端整体同步：概况和已完成的任务一起存。带 version 时只在服务器上还是这个版本时才存，否则 409 并返回现在的内容。
        const b = body || {};
        const expected = versionOf(b);
        const profile = finishProfilePatch(validateProfilePatch(b.profile || {}), u.profile, jstTodayIso());
        const done = {};
        for (const k of Object.keys(b.done || {})) { if (!nodeIds.has(k)) throw new HttpError(422, '节点无效：' + k); if (b.done[k]) done[k] = true; }
        if (expected != null && expected !== u.version) return await conflict(u);
        // 标记完成的日期：新标完成的任务记下当时（存之前算）的期限和今天（4-5 见引擎的 doneDate）；取消完成的删掉。存成功之后才写（409 时什么都不写）
        const before = u.done || {}, eg = await engineFor(u), R = eg.compute();
        const added = Object.keys(done).filter((k) => !before[k]), removed = Object.keys(before).filter((k) => before[k] && !done[k]);
        Object.assign(u.profile, profile); u.done = done;
        // 参考（ref）不算任务：网页端不会把它标完成，旧页面带来了也不记完成日期。完成日期和概况在同一个事务里写（store.saveUser 的 doneLog）
        const set = added.filter((k) => !(R[k] && R[k].state === 'ref')).map((k) => ({ nodeId: k, dueOn: R[k] && R[k].due ? R[k].due.toISOString().slice(0, 10) : null, doneOn: eg.doneDate(k) }));
        const v = await store.saveUser(u, 'state.sync', null, expected, { set, unset: removed });
        if (v == null) return await conflict(u);
        return { ok: true, version: v };
      }
      if (sub === 'profile' && m === 'PATCH') {
        // 只改传了的字段。body 里可以带 version（同上）；新的版本号在响应头 x-state-version 里
        const b = Object.assign({}, body || {}), expected = versionOf(b); delete b.version;
        const patch = finishProfilePatch(validateProfilePatch(b), u.profile, jstTodayIso(), { explicit: true });
        if (expected != null && expected !== u.version) return await conflict(u);
        Object.assign(u.profile, patch);
        const v = await store.saveUser(u, 'profile.update', { keys: Object.keys(b) }, expected);
        if (v == null) return await conflict(u);
        return [200, u.profile, { 'x-state-version': String(v) }];
      }
      if (sub === 'tasks' && seg[4] && seg[5] === 'done' && m === 'PUT') {
        if (!nodeIds.has(seg[4])) throw new HttpError(404, '没有这个节点');
        // body { done: false } 取消；{ done: true, on?: 日期 } 标记完成，on 是实际办完的日子（默认今天，见 doneOnOf）。已经完成的任务带 on 时只改日期
        const on = !body || body.done !== false;
        let st = null, doneOn = null;
        if (on) {
          const e = await engineFor(u);
          st = e.compute()[seg[4]];
          if (st.state === 'locked') throw new HttpError(409, '这个任务还没解锁：' + (st.note || ''));
          // 遇到时看的参考（第 6 关、5-5）不算任务，不能标完成
          if (st.state === 'ref') throw new HttpError(409, '这是遇到时看的参考，不用标记完成');
          doneOn = doneOnOf(u, body && body.on, e, seg[4]);
          if (u.done[seg[4]] && body && body.on != null) {
            // 只改日期（期限沿用原来记的）；另一台设备刚好取消了完成的不再写回（store.redateDone 在同一个事务里看 users.done）
            await store.redateDone(u.id, seg[4], doneOn);
            return (await engineFor(u)).plan();
          }
          u.done[seg[4]] = true;
        } else delete u.done[seg[4]];
        // 完成日期和“已完成”在同一个事务里写：没带 on 时已经有的完成日期不动（keep），带了 on 的按它改
        await store.saveUser(u, 'task.done', { id: seg[4], on }, null,
          on ? { set: [{ nodeId: seg[4], dueOn: st.due ? st.due.toISOString().slice(0, 10) : null, doneOn, keep: !(body && body.on != null) }] } : { unset: [seg[4]] });
        return (await engineFor(u)).plan();
      }
      // GET：每年的税务现在的样子（引擎的 taxYear 和标完成之前要说的话），web/tax.js 用
      const taxOf = (e) => Object.assign(e.taxYear(), { doneWarn: e.taxDoneWarn(), juminNote: e.juminNote() });
      if (sub === 'tax-skip' && !seg[4] && m === 'GET') return taxOf(await engineFor(u));
      // PUT：“我今年不用申告，别再提醒这件事”和改回来（“提醒”页；邮件里的链接走 /api/tax-skip）。body { on, due }：due 是页面上那一次的到期日，
      // 对不上（页面是上一次的季节打开的）或不在 1 月 1 日到 3 月 15 日的不改。返回这一次现在的样子（引擎的 taxYear）
      if (sub === 'tax-skip' && !seg[4] && m === 'PUT') {
        if (!body || typeof body.on !== 'boolean' || typeof body.due !== 'string') throw new HttpError(422, '请求体须为 { on: true 或 false, due: 到期日 }');
        const y = (await engineFor(u)).taxYear();
        if (!y.applies || !y.open || body.due !== y.due) throw new HttpError(409, '现在没有可以改的确定申告提醒，请刷新页面再看');
        if (body.on && !y.muted) await limit(rules(wl.taxSkip, 'tax-skip', u.id), '改得太频繁');
        await store.setReminderMute(u.id, taxMute(y.due), body.on);
        return taxOf(await engineFor(u));
      }
      // view：网页“闯关”页用的进度和每个任务的状态、期限（get_plan 工具的结果不带它）
      if (sub === 'plan' && m === 'GET') { const e = await engineFor(u); return Object.assign(e.plan(), { view: e.routeView() }); }
      // 我的路线图：按长期打算整理的资料写的条件和你记录的情况（不判断能否获批）
      if (sub === 'roadmap' && !seg[4] && m === 'GET') return (await engineFor(u)).roadmap();
      // 这一年帮你守住了什么：to 是这一年的最后一天（默认今天，不能晚于今天）
      if (sub === 'year-summary' && !seg[4] && m === 'GET') {
        const to = url.searchParams.get('to') || jstTodayIso();
        if (!isDate(to) || to > jstTodayIso()) throw new HttpError(422, 'to 须为 YYYY-MM-DD，且不晚于今天');
        return (await engineFor(u)).yearSummary(to);
      }
      // date 是日本时间的日历日（YYYY-MM-DD 的文字，不是时刻）；src 是事件期限的依据（法条、官方页面），没有则为 null；
      // dateText 是写成“2026年12月1日”的同一天，days 是离今天（日本时间）几天，过了是负数
      if (sub === 'reminders' && m === 'GET') { const e = await engineFor(u), t = e.today(); return e.reminders().map((r) => ({ date: r.date, text: r.txt, tag: r.tag, src: r.src || null, topic: r.topic || null, dateText: e.fmt(r.d), days: e.days(t, r.d) })); }
      // href、action：网页上那一条后面的链接（去哪一页、链接文字）
      if (sub === 'advice' && m === 'GET') return (await engineFor(u)).advice().map((a) => ({ title: a[0], text: a[1], href: a[2], action: a[3] }));
      // whenText：when 写成“2027年4月1日”；reached：今天（日本时间）已经到了 when
      if (sub === 'pr-check' && m === 'GET') { const e = await engineFor(u), r = e.prCheck(); return Object.assign(r, { whenText: r.when ? e.fmt(r.when) : '', reached: !!r.when && r.when <= e.today() }); }
      // 带上这个人的情况算的选方案（驾照那一题要看有没有中国驾照）
      if (sub === 'options' && seg[4] && !seg[5] && m === 'GET') return optionsOf(await engineFor(u), seg[4], url);
      // 多方案比较：按这个人选的重点（priorities）排列；?by=cost,fast 是这次临时换一种排法（不保存）。积分、路线的条件和 /options 一样从查询参数读
      if (sub === 'compare' && seg[4] && !seg[5] && m === 'GET') return compareOf(await engineFor(u), u, seg[4], url);
      // 同城的示例信息；招聘按这个人的在留资格标出能不能做
      if (sub === 'city' && !seg[4] && m === 'GET') {
        const e = await engineFor(u), row = (x) => ({ title: x[0], sub: x[1], place: x[2] });
        return { jobs: e.JOBS.map((j) => { const f = e.jobFit(j[1], j[2]); return { title: j[0], type: j[1], place: j[3], fit: f[0], fitText: f[1] }; }), house: e.CITY.house.map(row), used: e.CITY.used.map(row), life: e.CITY.life.map(row) };
      }
      // 助手的对话记录存在服务器上（每个账号一行，按整轮裁剪到最近几轮）。网页端只发新的一句，不再保存和带回历史，
      // 所以没法伪造助手说过的话或工具的结果。GET 返回能显示的文字（用户的话和助手的回答），DELETE 清空。
      if (sub === 'form-drafts') return await formDrafts(u, seg, m, body);
      if (sub === 'chat' && !seg[4] && m === 'GET') return { messages: assistant.displayHistory(await store.getChat(u.id)) };
      if (sub === 'chat' && !seg[4] && m === 'DELETE') { if (await store.clearChat(u.id)) await store.audit('chat.clear'); return [204, null]; }
      if (sub === 'chat' && !seg[4] && m === 'POST') {
        // 有人在等：每次请求的时限和重试次数都比 eval 短得多（assistant.CHAT_LLM_OPTS），整轮另有总时限
        const llm = opts.llm || (process.env.ANTHROPIC_API_KEY ? assistant.anthropicLLM(process.env.ANTHROPIC_API_KEY, null, assistant.CHAT_LLM_OPTS) : null);
        if (!llm) throw new HttpError(503, '助手还没有配置（缺少 ANTHROPIC_API_KEY）');
        const b = body || {};
        // 旧的网页会带 history：空的照常收（旧页面清空历史后重试时就是空的），有内容的拒绝，说明以 history 开头，旧页面据此清空后重试
        if (b.history != null && !(Array.isArray(b.history) && b.history.length === 0)) throw new HttpError(422, 'history 不再接受：对话记录已经存在服务器上，只发新的一句即可');
        for (const k of Object.keys(b)) if (k !== 'message' && k !== 'history') throw new HttpError(422, '未知字段：' + k);
        if (typeof b.message !== 'string' || !b.message.trim() || b.message.length > 2000) throw new HttpError(422, 'message 须为1至2000字');
        // 对话内容会转给模型服务商，敏感号码在这里拦下
        assertNoSensitive(b.message, '消息');
        // 文书准备打开时另拦在留卡号（用户可能照着表格念出来）
        const fl = formsOn && forms.findFormSensitive(b.message);
        if (fl) throw new HttpError(422, '消息里疑似含有' + fl + '。文书准备不收集' + fl + '，' + forms.PAPER_TEXT + '，请删掉后再发');
        // 上一句还在回答时直接 409，不算次数。查和占是同一条语句（store.claimChat）：下面查限流、查花费都要 await，先占上，同一个账号同时来的第二句
        // （同一台机器或另一台机器）也是 409
        const holder = crypto.randomUUID();
        if (!await store.claimChat(u.id, holder, chatLeaseMs)) throw new HttpError(409, '上一条还在回答，请等它答完再问');
        try {
          // 账号、来源地址、全站三组一起记：有一条满了就哪一组都不记（全站满了时反复重试不会耗掉自己的次数）。
          // 先看账号和来源地址，都没满再看全站的（全站的满了说明有人在大量调用，记一行错误日志给运维）
          const own = rules(wl.chatUser, 'chat-u', u.id).concat(rules(wl.chatIp, 'chat-ip', limIp(req)));
          // 全站的按分钟累计（perMinute：库里每分钟一行，窗口按分钟取整，见文件开头 WRITE_LIMITS 上面的说明）
          const allRule = [{ key: store.rateKey('chat-all', 'all'), max: chatDailyMax, windowMs: 24 * HOUR, perMinute: true }];
          const ownWait = await store.peek(own);
          if (ownWait) throw tooMany(ownWait, '提问太频繁');
          const allWait = await store.peek(allRule);
          if (allWait) {
            if (clock() - lastChatAlarm >= HOUR) { lastChatAlarm = clock(); console.error('助手全站限额已用完（CHAT_DAILY_MAX=' + chatDailyMax + '）'); }
            throw new HttpError(429, '助手今天的回答次数已经到了上限，请明天再试。期限和手续可以先看“闯关”和“提醒”页', { 'retry-after': String(allWait) });
          }
          // 按金额的上限（src/aicost.js）：这个账号今天、全站今天和这个月已经记下的花费，加上别的正在答的句子预留的花费（全站的两项）。超了就停（不记次数），
          // 快到全站上限时换便宜模型（设了 AI_DOWNGRADE_MODEL 的话）。判断和给这一句预留在 store.admitChat 里一步做完（几台机器同时来也一个一个判断）
          const jd = aicost.jstDays(clock()), baseModel = assistant.llmConfig(process.env).model, at = clock();
          const dec = await store.admitChat(u.id, holder, jd.day, jd.monthStart, (spend) => aicost.decide(aiCost, spend, baseModel, at), aicost.reserveMicroOf(aiCost));
          if (!dec.ok) {
            if (dec.scope !== 'user' && clock() - lastCostAlarm >= HOUR) { lastCostAlarm = clock(); console.error('助手全站花费上限已到（' + (dec.scope === 'day' ? 'AI_DAILY_USD=' + aiCost.dailyUsd : 'AI_MONTHLY_USD=' + aiCost.monthlyUsd) + '）'); }
            throw new HttpError(429, dec.message, { 'retry-after': String(dec.retryAfter) });
          }
          await limit(own.concat(allRule), '提问太频繁');
          // 存着的历史再查一遍再用：形状不对（旧版本存的、库被改过）或者里面有疑似敏感号码（例如模型复述了号码）时整段丢掉重新开始，
          // 不把它转给模型。每一段文字都查：用户的话、助手的话、工具调用的参数、工具结果。
          let history;
          try { history = assistant.validateHistory(await store.getChat(u.id), { forms: formsOn }); } catch (e) { history = []; }
          if (assistant.historyTexts(history).some((t) => sensitiveLabel(t) || (formsOn && forms.findFormSensitive(t)))) history = [];
          let r, ok = false;
          const usage = assistant.newUsage();
          // 整轮的总时限：到了就中断正在发的请求，不再发新的、不再执行工具（不替已经没人等的请求改数据）
          const ac = new AbortController(), deadline = setTimeout(() => ac.abort(assistant.abortError('deadline')), opts.chatDeadlineMs || assistant.CHAT_DEADLINE_MS);
          // 模型接口忙（429、529 overloaded、5xx）或连不上、超时、超过总时限，anthropicLLM 已经退避重试过：告诉用户稍后再试（503），不当成服务器内部错误。
          // retry-after：接口要求等的秒数（比重试时肯等的还长时 anthropicLLM 直接抛出），没有就是 30 秒
          try { r = await assistant.chat({ user: u, store, now: nowOf(), forms: formsOn, formPolicy }, history, b.message, Object.assign({ llm, signal: ac.signal, usage }, dec.downgraded ? { model: dec.model } : {})); ok = true; } catch (e) {
            if (e && typeof e.status === 'number' && (e.status === 0 || e.status === 429 || e.status >= 500)) {
              console.error('助手：模型接口 ' + (e.status || e.type));
              const after = e.wait > 0 ? Math.min(3600, Math.ceil(e.wait / 1000)) : 30;
              throw new HttpError(503, '助手现在忙不过来，请过一会儿再试', { 'retry-after': String(after) });
            }
            throw e;
          } finally { clearTimeout(deadline); await recordUsage(u.id, jd.day, dec, usage, ok); }
          // r.messages 已按整轮裁剪（条数、字节和 trimHistory 一样）。账号在这一轮里被删掉了就不再写回（saveChat 自己在同一个方法里查，不在这里先 getUser）。拒答时历史不多一轮
          await store.saveChat(u.id, assistant.trimHistory(r.messages), { newRound: !r.refusal });
          // 回答里说了“资料库暂无”的，按天记一次（只有日期、类别和提到的节点编号；不带账号和对话内容）。记不上也不影响回答
          if (!r.refusal && /资料库暂无/.test(r.text || '')) { try { await store.bumpKbGap(jstTodayIso(), /^[A-G]$/.test(r.category || '') ? r.category : '?', kbGapNodes(r)); } catch (e) { console.error('资料缺口的统计没有记上：' + e.message); } }
          // draft：助手准备的咨询草稿（没有则为 null）。草稿没有发送，网页端显示给用户核对，用户同意后调 POST /inquiries。
          // pending：等用户确认的改动（对话里出现过服务商写的文字之后，助手改数据要用户在页面上点确认，确认时调 POST /chat/confirm）
          // formDraft：这一轮碰过的文书准备草稿 { draftId, formId }（页面上给“打开文书准备”的卡片）；hidden：回答里出现了稿的全文，已换成固定文字
          // notice：换成便宜模型时的一句说明（网页端显示在回答下面）
          return Object.assign({ text: r.text, category: r.category, notice: dec.downgraded ? aicost.DOWNGRADE_NOTICE : null, toolCalls: r.toolCalls.map((t) => Object.assign({ name: t.name, ok: t.ok }, t.pending ? { pending: true } : {}, t.hidden ? { hidden: true } : {},
            // 刚标记完成的是哪个任务：页面上“刚记下的”链接直接打开它（那里能取消）
            t.name === 'mark_done' && t.ok && !t.pending ? { id: t.input.id } : {})), draft: r.draft, pending: r.pending || [] },
            formsOn ? { formDraft: r.formDraft || null, hidden: !!r.hidden } : {});
        } finally {
          // 放开租约（预留一起去掉）。放不掉（库连不上）也不影响这次的答复：租约到时间自己作废
          try { await store.releaseChat(u.id, holder); } catch (e) { console.error('助手的租约没有放开：' + String(e && e.message).slice(0, 200)); }
        }
      }
      // 用户确认助手准备的改动：body { tool, input }，tool 只能是改数据的那四个工具，和助手直接执行时走同一段代码（同样的校验）。
      // 只是替用户做他自己在页面上也能做的事，所以不需要别的凭据；返回 { ok, text }（做了什么）
      if (sub === 'chat' && seg[4] === 'confirm' && !seg[5] && m === 'POST') {
        const b = body || {};
        if (typeof b.tool !== 'string' || !assistant.WRITE_TOOLS.has(b.tool) || (!formsOn && assistant.FORM_TOOLS.has(b.tool))) throw new HttpError(422, 'tool 无效');
        if (b.tool === 'add_event') await limit(rules(wl.evUser, 'ev-u', u.id), '记录得太频繁');
        if (b.tool === 'record_payment') await limit(rules(wl.ledgerUser, 'ledger-u', u.id), '记录得太频繁');
        if (b.tool === 'save_exam_plan' || b.tool === 'record_exam_result') await limit(rules(wl.examUser, 'exam-u', u.id), '记录得太频繁');
        if (assistant.FORM_TOOLS.has(b.tool)) await limit(rules(wl.formUser, 'form-u', u.id), '修改得太频繁');
        const ctx = { user: u, store, now: nowOf(), forms: formsOn, formPolicy };
        try {
          // save_form_drafts 只收 { pendingId }（稿的全文存在服务器上，见 assistant.confirmWrite）
          return { ok: true, text: (await assistant.confirmWrite(b.tool, b.input, ctx)).text };
        } catch (e) { if (e instanceof HttpError) throw e; throw new HttpError(422, e.message); }
      }
      if (sub === 'inquiries' && m === 'GET') return await store.listInquiries(u.id);
      if (sub === 'inquiries' && m === 'POST') {
        const b = body || {};
        if (b.consent !== true) throw new HttpError(422, '发给服务商之前必须先让用户看过摘要并明确同意');
        // 附上文书准备（formDraftId + formDraftVersion）：发的是这一刻的快照；同一份草稿合计最多交给三家，同一家没结束的不重复发
        const fa = b.formDraftId != null ? await formAttach(u, b) : null;
        const q = await validateInquiry(fa && b.summary == null ? Object.assign({}, b, { summary: forms.summaryOf(fa.form, fa.d) }) : b, inquiryDeps); // 和助手准备草稿用同一套校验
        if (fa) {
          const had = await store.formInquiryProviders(u.id, fa.d.id);
          if (new Set(had.concat(q.providerIds)).size > 3) throw new HttpError(422, '同一份文书准备最多交给三家行政书士（已经交给过 ' + had.length + ' 家）');
          for (const pid of q.providerIds) if (await store.hasOpenFormInquiry(u.id, pid, fa.d.id)) throw new HttpError(409, '这份文书准备已经交给这家行政书士了，请在“找人帮忙”里等对方回复');
        }
        for (const pid of q.providerIds) if (await store.hasOpenInquiry(u.id, pid, q.summary)) throw new HttpError(409, '同样的内容已经发给这家服务商了，请在“找人帮忙”里等对方回复');
        await limit(rules(wl.inqUser, 'inq-u', u.id).concat(rules(wl.inqIp, 'inq-ip', limIp(req)), ...q.providerIds.map((pid) => rules(wl.inqPair, 'inq-up', u.id, pid))), '发咨询太频繁');
        // 写的时候在同一个事务里再查一遍上面三条（同时来的同样请求只进一条），答复和上面一样
        const items = q.providerIds.map((pid) => Object.assign({ providerId: pid, nodeId: q.nodeId, category: q.category, summary: q.summary }, fa ? { formDraftId: fa.d.id, formSnapshot: fa.snapshot } : {}));
        let ids;
        try { ids = await store.addInquiries(u.id, items, { summary: q.summary, formDraftId: fa ? fa.d.id : null, maxFormProviders: 3 }); } catch (err) {
          if (err && err.code === 'formMax') throw new HttpError(422, '同一份文书准备最多交给三家行政书士（已经交给过 ' + (await store.formInquiryProviders(u.id, fa.d.id)).length + ' 家）');
          if (err && err.code === 'formDup') throw new HttpError(409, '这份文书准备已经交给这家行政书士了，请在“找人帮忙”里等对方回复');
          if (err && err.code === 'dup') throw new HttpError(409, '同样的内容已经发给这家服务商了，请在“找人帮忙”里等对方回复');
          throw err;
        }
        return [201, { ids }];
      }
    }
    throw new HttpError(404, '没有这个接口');
  }

  const webDir = opts.webDir || path.join(__dirname, '..', 'web');
  const staticFiles = new Map(); // 文件路径 → { etag, body, gz }（见 STATIC_MEM_MAX）
  const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon' };
  async function handle(req, res, send) {
    try {
      // 解析地址也放在 try 里：像 "//" 这样解析不了的请求返回 400，而不是让进程退出
      let url;
      try { url = new URL(req.url, 'http://localhost'); } catch (e) { throw new HttpError(400, '请求地址无效'); }
      // 查询参数里的空字符（%00）：和请求体一样不收（有的会原样进数据库的查询，PostgreSQL 会报错）
      if (url.pathname.startsWith('/api/') && url.search.includes('%00') && [...url.searchParams].some(([k, v]) => k.includes('\0') || v.includes('\0'))) throw new HttpError(400, '地址里不能有空字符（%00）');
      if (!url.pathname.startsWith('/api/')) {
        if (req.method !== 'GET' && req.method !== 'HEAD') throw new HttpError(405, '不支持这个方法');
        const f = path.join(webDir, url.pathname === '/' ? 'index.html' : path.normalize(url.pathname).replace(/^([/\\]|\.\.)+/, ''));
        if (f.includes('\0') || !(f === webDir || f.startsWith(webDir + path.sep)) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) return send(404, { error: '没有这个页面' });
        // 带 ETag 和 Last-Modified；浏览器带着 If-None-Match 来问、文件没变时回 304，不重新下载
        const st = fs.statSync(f), etag = 'W/"' + st.size.toString(16) + '-' + Math.floor(st.mtimeMs).toString(16) + '"';
        const ext = path.extname(f), meta = { 'content-type': TYPES[ext] || 'application/octet-stream', 'cache-control': STATIC_CACHE, etag, 'last-modified': st.mtime.toUTCString() };
        if (COMPRESSIBLE.has(ext)) meta.vary = 'accept-encoding';
        if (String(req.headers['if-none-match'] || '').split(',').map((x) => x.trim()).includes(etag)) { res.writeHead(304, meta); return res.end(); }
        if (st.size <= STATIC_MEM_MAX) {
          let c = staticFiles.get(f);
          if (!c || c.etag !== etag) {
            const body = leanWeb(ext, fs.readFileSync(f));
            c = { etag, body, gz: COMPRESSIBLE.has(ext) && body.length >= 1024 ? zlib.gzipSync(body, { level: 9 }) : null };
            staticFiles.set(f, c);
          }
          const gz = !!c.gz && acceptsGzip(req.headers['accept-encoding']), out = gz ? c.gz : c.body;
          if (gz) meta['content-encoding'] = 'gzip';
          meta['content-length'] = out.length;
          res.writeHead(200, meta);
          return res.end(req.method === 'HEAD' ? undefined : out);
        }
        const stream = fs.createReadStream(f);
        // 文件读到一半出错（被删、磁盘错误）不能变成未处理的 error 事件
        stream.on('error', (e) => { console.error(e); if (!res.headersSent) send(500, { error: '服务器内部错误' }); else res.destroy(); });
        stream.once('open', () => { res.writeHead(200, meta); if (req.method === 'HEAD') { stream.destroy(); res.end(); } else stream.pipe(res); });
        res.on('close', () => stream.destroy());
        return;
      }
      let body = null;
      // 别的网站的页面不能替访问者发写请求（安全检查 2026-11-28 第 3 条）：浏览器说是从别的站点发来的（Sec-Fetch-Site 是 cross-site 或 same-site）一律 403；
      // 请求体只收 Content-Type: application/json（别的网站能不经预检发出的只有表单和 text/plain，这样就发不进来）。
      // 例外是两个退订地址和“我今年不用申告”：邮件客户端的一键退订和这几页的表单发的是表单。
      const unsub = ['/api/unsubscribe', '/api/provider-unsubscribe', '/api/tax-skip'].includes(url.pathname);
      if (['POST', 'PATCH', 'PUT', 'DELETE'].includes(req.method) && !unsub && ['cross-site', 'same-site'].includes(String(req.headers['sec-fetch-site'] || '').toLowerCase())) throw new HttpError(403, '不接受从别的网站发来的请求');
      if (['POST', 'PATCH', 'PUT', 'DELETE'].includes(req.method)) { // DELETE 的请求体只有解除邮箱用（带原邮箱的确认），其余 DELETE 不看
        const chunks = []; let size = 0;
        for await (const c of req) { size += c.length; if (size > 64 * 1024) throw new HttpError(413, '请求太大'); chunks.push(c); }
        const raw = Buffer.concat(chunks).toString('utf8');
        // 退订的请求体不是 JSON（邮件客户端的一键退订发的是表单），读完就丢，不解析
        if (raw && !unsub && !/^application\/json\s*(;|$)/i.test(String(req.headers['content-type'] || ''))) throw new HttpError(415, '请求体须为 JSON（Content-Type: application/json）');
        if (raw && !unsub) { try { body = JSON.parse(raw); } catch (e) { throw new HttpError(400, '请求体须为 JSON'); } }
        if (body !== null && (typeof body !== 'object' || Array.isArray(body))) throw new HttpError(400, '请求体须为 JSON 对象');
        // 文字里的空字符（U+0000）：PostgreSQL 的 text 存不了（会变成 500），SQLite 会悄悄截掉后面的字。在这里一律 422，两种存储答得一样
        if (body !== null && hasNul(body)) throw new HttpError(422, TEXT_NUL_MSG);
      }
      await ready; // 建好时开始的老服务商迁移（见 ready）
      const r = await route(req, url, body);
      if (r instanceof Html) return send(200, r, { 'content-type': 'text/html; charset=utf-8', 'content-security-policy': PAGE_CSP });
      if (Array.isArray(r) && typeof r[0] === 'number') return send(r[0], r[1], r[2]);
      send(200, r);
    } catch (e) {
      if (e instanceof HttpError) return send(e.status, { error: e.message }, e.headers);
      // 账号在这个请求中途被删掉（store 的 goneError：PostgreSQL 的外键、SQLite 的同一方法里的检查）：和删号之后再来的请求一样答“需要登录”
      if (e && e.code === 'gone' && e.status === 404) return send(401, { error: '需要登录' });
      // 兜底：没经过上面的检查、却带着空字符写进 PostgreSQL 的文字（store-pg 把数据库的 22021 换成这个）
      if (e && e.code === 'bad_text' && e.status === 422) return send(422, { error: TEXT_NUL_MSG });
      console.error(e); send(500, { error: '服务器内部错误' });
    }
  }
  // 请求日志：opts.log 是收一个对象的函数（npm start 传写一行 JSON 的函数；测试里收集起来看）；不传就不记
  const logReq = typeof opts.log === 'function' ? opts.log : null;
  const webFiles = new Set(fs.existsSync(webDir) ? fs.readdirSync(webDir) : []);
  // 正在处理的请求数，停机收尾时等它变成 0
  let inflight = 0, draining = false, drained = null;
  const server = http.createServer((req, res) => {
    const t0 = process.hrtime.bigint();
    const given = trustProxy && proxyRequestId ? String(req.headers['x-request-id'] || '') : '';
    const rid = REQ_ID.test(given) ? given : crypto.randomUUID();
    inflight++;
    res.on('close', () => {
      inflight--;
      let route = '/*'; try { route = routeOf(new URL(req.url, 'http://localhost').pathname, webFiles); } catch (e) { /* 解析不了的地址 */ }
      // 存活和就绪检查（容器每 30 秒、Caddy 每 10 秒各一次）成功时不记，免得淹没别的请求；失败的照记
      if (logReq && !((route === '/api/health' || route === '/api/ready') && res.statusCode === 200)) {
        const o = { t: new Date().toISOString(), msg: 'request', rid, method: String(req.method).slice(0, 10), route, status: res.statusCode, ms: Math.round(Number(process.hrtime.bigint() - t0) / 1e4) / 100 };
        if (!res.writableFinished) o.aborted = true; // 响应没发完连接就断了
        if (trustProxy) o.ip = truncateIp(clientIp(req));
        try { logReq(o); } catch (e) { /* 日志写不出去不影响请求 */ }
      }
      if (draining && inflight === 0 && drained) drained();
    });
    // 安全相关的头（每个响应都带）；HSTS 只在反向代理说是 HTTPS 时带
    for (const [k, v] of Object.entries(SECURITY_HEADERS)) res.setHeader(k, v);
    if (trustProxy && String(req.headers['x-forwarded-proto'] || '').split(',').pop().trim() === 'https') res.setHeader('strict-transport-security', HSTS);
    res.setHeader('x-request-id', rid);
    // 停机收尾时：手上的请求照常回答，回答完关掉连接（不再保持长连接）。在写响应头的那一刻看（请求可能是收尾之前进来的）
    const writeHead = res.writeHead;
    res.writeHead = function () { if (draining && !this.headersSent) this.setHeader('connection', 'close'); return writeHead.apply(this, arguments); };
    // send 自己不会抛错：响应已经发出或连接已断时什么都不做
    const send = (status, obj, headers) => {
      try {
        if (res.headersSent || res.destroyed) { if (!res.writableEnded) res.destroy(); return; }
        const h = Object.assign({ 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }, headers || {});
        let body = obj == null ? '' : obj instanceof Html ? obj.text : JSON.stringify(obj);
        // 读接口（GET 的 200）1KB 以上的 JSON 按 Accept-Encoding 压缩（/api/nodes?full=1 约 60KB，压缩后约 21KB）。
        // 只压 GET：令牌只出现在 POST 的返回里，不和用户能控制的内容一起压缩（BREACH 一类的攻击要靠这个）
        if (status === 200 && req.method === 'GET' && !(obj instanceof Html) && Buffer.byteLength(body) >= 1024) {
          h.vary = 'accept-encoding';
          if (acceptsGzip(req.headers['accept-encoding'])) { body = zlib.gzipSync(body); h['content-encoding'] = 'gzip'; }
        }
        res.writeHead(status, h);
        res.end(body);
      } catch (e) { console.error(e); try { res.destroy(); } catch (e2) { /* 连接已经没了 */ } }
    };
    req.on('error', () => {}); res.on('error', () => {});
    // 最后一道兜底：handle 里任何没接住的错误都在这里结束，不会变成未处理的 rejection 让进程退出
    handle(req, res, send).catch((e) => { console.error(e); send(500, { error: '服务器内部错误' }); });
  });
  server.on('close', () => { closed = true; });
  // 连接空闲多久关掉（KEEPALIVE_TIMEOUT_MS，见 opsConfig）：放在 ALB 后面时要比 ALB 的空闲超时长
  if (opts.keepAliveTimeoutMs) { server.keepAliveTimeout = opts.keepAliveTimeoutMs; server.headersTimeout = opts.keepAliveTimeoutMs + 1000; }
  // 停机收尾（SIGTERM）：不再接新连接，就绪检查变成 503；手上的请求在 timeoutMs 之内照常回答完（之后强制断开）；
  // 等正在发的那一轮邮件发完（同样有时限），再关数据库。定时器由启动的地方（文件末尾的 main）先停掉。多次调用返回同一个 Promise。
  let shutting = null;
  const shutdown = (o) => {
    if (shutting) return shutting;
    const timeoutMs = (o && o.timeoutMs) || 25000;
    draining = true; bulkStop.abort();
    const wait = (p, ms) => Promise.race([p, new Promise((ok) => { const t = setTimeout(ok, ms); t.unref(); })]);
    shutting = (async () => {
      const closedP = new Promise((ok) => { if (!server.listening) return ok(); server.close(() => ok()); });
      server.closeIdleConnections();
      const idle = inflight === 0 ? Promise.resolve() : new Promise((ok) => { drained = ok; });
      const t1 = Date.now();
      await wait(idle, timeoutMs);
      const forced = inflight;
      if (inflight) server.closeAllConnections();
      await wait(closedP, 1000);
      while (kicks > 0) await new Promise((ok) => setImmediate(ok));
      await wait(Promise.all([delivering, urgentIdle()]), Math.max(1000, timeoutMs - (Date.now() - t1)));
      if (urgents.size) { urgentStop.abort(); await wait(urgentIdle(), 1000); }
      closed = true;
      try { await store.close(); } catch (e) { /* 已经关了 */ }
      return { forced };
    })();
    return shutting;
  };
  // deliver：现在就把发件箱里到时间的邮件发一轮（定时重试和测试用）；settle：等请求里排下的那一次发完（测试用，见上）；purge：清理过期的验证码等；maintain：purge 加上按保存期限删除（每分钟由 npm start 调，或 npm run jobs）
  // deliverIdle：同 deliver，但上一轮还没发完就不再排（每分钟的定时器用）
  // remind(at)：跑一轮提醒（at 可以把“现在”定在某个时刻，测试用），只排进发件箱；发出去还要调 deliver()
  // billing、notifier：展示费和新咨询通知；providerTick：每分钟由 npm start 调（通知每次都看，展示费最多每小时一轮）
  // shutdown：停机收尾（见上）；isDraining：是不是正在收尾；ready：建好时开始的老服务商迁移做完（请求都先等它）
  // 以上 deliver、purge、maintain、remind、providerTick 都返回 Promise（store 是异步的接口）
  return { server, store, sender, deliver, deliverIdle, settle, shutdown, isDraining: () => draining, purge: () => store.purgeExpired(), maintain: (o) => maintain(store, o), termsVersion, scheduler, remind: (at) => scheduler.runOnce(at), billing, notifier, providerTick, ready };
}

module.exports = { createApp, leanWeb, validateProfilePatch, TERMS_VERSION, PROVIDER_TERMS_VERSION, reminderConfig, adminTokens, opsConfig, routeOf, truncateIp, EMAIL_LIMITS, WRITE_LIMITS, SECURITY_HEADERS, limIpOf, chatDailyMaxOf };

if (require.main === module) {
  const port = +process.env.PORT || 8787;
  let sender, mc, rem, bc, nc, app;
  // 发信、提醒、展示费、新咨询通知的设置不全就不启动，并说清楚缺什么
  try { sender = createSender(process.env); mc = mailConfig(process.env, sender); rem = reminderConfig(process.env, sender); } catch (e) { console.error('邮件发送没有配置好：' + e.message); process.exit(1); }
  try { bc = billingConfig(process.env, sender); nc = notifyConfig(process.env); adminTokens(process.env.ADMIN_TOKENS); } catch (e) { console.error('服务商相关的设置不对，没有启动：' + e.message); process.exit(1); }
  if (bc.chargeBlocked) console.error('提示：' + NO_REG_NO);
  if (process.env.FORMS_ENABLED !== '0') {
    const jst = new Date(Date.now() + 9 * 3600 * 1000).toISOString().slice(0, 10);
    const late = forms.loadForms().list.filter((f) => f.nextReviewOn < jst).map((f) => f.id);
    if (late.length) console.error('提示：文书准备的表格栏目已过复核日，请找行政书士重新核对：' + late.join('、'));
  }
  // 助手的模型、EFFORT、MAX_TOKENS 写错就不启动
  try { aicost.aiCostConfig(process.env, assistant.llmConfig(process.env).model); chatDailyMaxOf(process.env); } catch (e) { console.error('助手的设置不对，没有启动：' + e.message); process.exit(1); }
  // 定时任务在不在网页进程里跑（JOBS_IN_WEB，src/jobs.js）。写错了、或和 REMINDERS_ENABLED 冲突就不启动
  let jobs;
  try { jobs = jobsConfig(process.env); } catch (e) { console.error('定时任务的设置不对，没有启动：' + e.message); process.exit(1); }
  // 运维相关：请求日志（默认开，LOG_REQUESTS=0 关）、停机收尾最多等几秒（SHUTDOWN_TIMEOUT_MS）。写错了不启动
  let ops;
  try { ops = opsConfig(process.env); } catch (e) { console.error('运维设置不对，没有启动：' + e.message); process.exit(1); }
  // 压测用的假模型（LOADTEST_FAKE_LLM=1，src/fake-llm.js）：只有压测环境能开，用错了地方不启动
  let fake;
  try { fake = fakeLlmConfig(process.env); } catch (e) { console.error('助手的设置不对，没有启动：' + e.message); process.exit(1); }
  if (fake) console.error('提示：压测用的假模型（LOADTEST_FAKE_LLM=1，每句等 ' + fake.delayMs + ' 毫秒）：助手不调用真实的模型');
  // 本机试用：助手用订阅里的 Claude（ASSISTANT_SUBSCRIPTION=1，src/sub-llm.js）。部署环境不能开；打开时只听 127.0.0.1（LISTEN_HOST：只听这个地址，npm run local 用）
  let sub;
  try { sub = subLlmConfig(process.env); } catch (e) { console.error('助手的设置不对，没有启动：' + e.message); process.exit(1); }
  // 库文件（有邮箱等个人信息）只给运行服务器的用户读写
  process.umask(0o077);
  app = createApp({ dbFile: process.env.DB_FILE || path.join(__dirname, '..', 'zairyu.db'), sender, mail: mc, appUrl: rem.appUrl, billing: bc, notify: nc, log: ops.logRequests ? (o) => process.stdout.write(JSON.stringify(o) + '\n') : null, keepAliveTimeoutMs: ops.keepAliveTimeoutMs, proxyRequestId: ops.proxyRequestId, llm: fake ? fakeLlm(fake.delayMs) : sub ? subLlm(sub) : undefined });
  app.server.listen(port, sub ? '127.0.0.1' : process.env.LISTEN_HOST || undefined, () => console.log('在留导航 后端已启动： http://localhost:' + port + ' （数据库：' + (app.store.backend === 'pg' ? 'PostgreSQL' : 'SQLite') + '；邮件：' + sender.name + '；提醒邮件：' + (rem.enabled ? '每 ' + rem.intervalMin + ' 分钟检查一次，日本时间 ' + rem.hour + ' 点以后发' : '定时任务没开') + (app.store.backend === 'pg' ? (jobs.inWeb ? '；定时任务：pg-boss，本进程也领任务' : '；定时任务：pg-boss，由 npm run jobs 领任务（JOBS_IN_WEB=0）') : (jobs.inWeb ? '' : '；定时任务在单独的进程里跑（JOBS_IN_WEB=0）')) + '）'));
  // 每分钟（JOBS_IN_WEB=1，默认）：重试没发出去的邮件，清理过期的验证码和限流记录，按保存期限分批删除
  // 服务商：新咨询通知每分钟看一次，展示费（开账单、付款提醒、过了宽限期不再展示）每小时一轮；日志只有数量和错误说明
  // JOBS_IN_WEB=0：这些都不在网页进程里跑，由 cron 每分钟跑 npm run jobs（见 docs/ops.md）
  const providers = async () => { try { const r = await app.providerTick(); if (r.billing && (r.billing.issued || r.billing.reminders || r.billing.hidden)) console.log('展示费：开出 ' + r.billing.issued + ' 张账单，' + r.billing.reminders + ' 封付款提醒，' + r.billing.hidden + ' 封不再展示的告知'); } catch (e) { console.error('服务商定时任务出错：' + scrub(e).slice(0, 200)); } };
  const tidy = async () => { try { const r = await app.maintain(); const t = retentionText(r.retention); if (t) console.log('保存期限：删掉 ' + t); } catch (e) { console.error('清理出错：' + scrub(e).slice(0, 200)); } };
  // 一个接一个做（和改异步之前的顺序一样）：服务商的任务排好的邮件在同一分钟里发出去
  const minute = async () => { await providers(); app.deliverIdle(); await tidy(); };
  // PostgreSQL（设了 DATABASE_URL）时不用进程里的定时器，交给 pg-boss（src/queue.js）：JOBS_IN_WEB=1 时这个进程也是工作者，0 时不是
  const usePg = app.store.backend === 'pg';
  const timers = jobs.inWeb && !usePg ? [setTimeout(providers, 5000), setInterval(minute, 60 * 1000)] : [];
  timers.forEach((t) => t.unref());
  let remTimer = null, runner = null;
  const mailStop = new AbortController(); // 停机时让工作者正在发的那一轮不再占新的（src/mailer.js 的 opts.signal）
  if (jobs.inWeb && usePg) {
    const { startJobRunner } = require('./queue');
    const { taskSet } = require('./jobs');
    // 连不上库时多试几次（最多约 4 分钟）；还不行就退出，让容器重启（库都连不上时网页也不就绪）
    app.ready.then(() => startJobRunner({ rem, tasks: taskSet({ store: app.store, sender, scheduler: app.scheduler, billing: app.billing, notifier: app.notifier, rem, mail: mc, signal: mailStop.signal }), instanceName: 'zairyu-navi-web', attempts: 8 }))
      .then((r) => { runner = r; if (stopping) r.stop(); }, (e) => { console.error('定时任务（pg-boss）起不来：' + scrub(e).slice(0, 200)); process.exit(1); });
  }
  // 提醒邮件（REMINDERS_ENABLED=1 才开）：启动后先看一次，之后每隔 REMINDER_INTERVAL_MIN 分钟看一次；日本时间 REMINDER_HOUR 点之前不发，到点补跑一次。
  // 一天里看多少次都只发一次（去重在 reminder_sends 表）。日志只有数量。PostgreSQL 时是 pg-boss 的 zn-remind 队列（不论 JOBS_IN_WEB）。
  if (rem.enabled && !usePg) {
    // 轮到的时候还没到 REMINDER_HOUR 点，定时器会另外等到那个点再跑一次（src/scheduler.js 的 startReminderTimer）
    remTimer = startReminderTimer(rem, async () => {
      try { const r = await app.remind(); if (r.mails || r.errors || r.fallbackPages) console.log('提醒邮件：新排了 ' + r.mails + ' 封（' + r.items + ' 条）' + (r.errors ? '，' + r.errors + ' 个账号处理出错' : '') + (r.fallbackPages ? '，' + r.fallbackPages + ' 页改成了逐个读（慢）' : '')); app.deliverIdle(); } catch (e) { console.error('提醒邮件：这一轮出错：' + scrub(e).slice(0, 200)); }
    });
  }
  // 停机（SIGTERM：docker stop、compose 重新部署；SIGINT：终端里按 Ctrl+C）：先停定时器，不再接新连接，
  // 手上的请求和正在发的邮件在 SHUTDOWN_TIMEOUT_MS 之内做完，关数据库后以 0 退出。再收到一次信号就不等了。
  let stopping = false;
  const stop = (sig) => {
    if (stopping) { console.error('又收到 ' + sig + '，不等了'); process.exit(1); }
    stopping = true;
    console.log(JSON.stringify({ t: new Date().toISOString(), msg: 'shutdown', signal: sig }));
    timers.forEach((t) => clearTimeout(t)); if (remTimer) remTimer.stop();
    mailStop.abort();
    // pg-boss：不再领新任务，手上的那一轮做完（最多 SHUTDOWN_TIMEOUT_MS），再关数据库
    (runner ? runner.stop({ timeoutMs: ops.shutdownTimeoutMs }) : Promise.resolve()).then(() => app.shutdown({ timeoutMs: ops.shutdownTimeoutMs })).then((r) => {
      console.log(JSON.stringify({ t: new Date().toISOString(), msg: 'stopped', forced: r.forced }));
      process.exit(0);
    }, (e) => { console.error('停机时出错：' + scrub(e).slice(0, 200)); process.exit(1); });
  };
  process.on('SIGTERM', () => stop('SIGTERM'));
  process.on('SIGINT', () => stop('SIGINT'));
}
