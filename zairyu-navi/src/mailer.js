// 发邮件：发件方式（sender）、邮件的文字、把发件箱里排队的邮件发出去。本文件只用 Node 自带的模块（和 src/store-common.js 的几个常量）。
// 所有邮件都先写进 outbox 表，再由 deliverOutbox 交给 sender。除了 console 这种本地方式，任何地方都不把邮件正文和收件地址写进日志。
// MAIL_SENDER 选发件方式：
//   outbox（默认）不联网，邮件留在 outbox 表里，测试和本地开发从那里读；
//   console        同上，另外把邮件打印出来；
//   http           向 MAIL_HTTP_URL 发一个 POST（Authorization: Bearer MAIL_HTTP_KEY），正式环境先用这个；
//   smtp           465 端口的 TLS 直连（不支持 STARTTLS），AUTH PLAIN；对方只支持 LOGIN 时用 AUTH LOGIN。
const tls = require('node:tls');
const os = require('node:os');
const crypto = require('node:crypto');
const { PRIO } = require('./store-common');

const oneLine = (s, what) => { s = String(s); if (/[\r\n\0]/.test(s)) throw new Error(what + '里不能有换行'); return s; };
const addrOf = (from) => (/<([^<>]+)>\s*$/.exec(from) || [null, from])[1].trim(); // “名称 <a@b>” 取出 a@b

// 邮件标题里的非 ASCII 文字按 RFC 2047 编码，每段不超过 75 个字符（按字切，不把一个字切成两半）
function encodeHeader(s) {
  s = oneLine(s, '邮件标题');
  if (/^[\x20-\x7e]*$/.test(s)) return s;
  const out = []; let cur = '';
  for (const ch of s) {
    if (Buffer.byteLength(cur + ch, 'utf8') > 45) { out.push(cur); cur = ''; }
    cur += ch;
  }
  if (cur) out.push(cur);
  return out.map((p) => '=?UTF-8?B?' + Buffer.from(p, 'utf8').toString('base64') + '?=').join('\r\n ');
}
// 收件地址里不能有空白和尖括号（不然能往 SMTP 命令里夹东西）
const mailbox = (to) => { to = oneLine(to, '收件人'); if (!to || /[\s<>]/.test(to)) throw new Error('收件地址无效'); return to; };
// 发件人写成“名称 <a@b>”时，名称里的中文要编码
function fromHeader(from) {
  const m = /^(.*)<([^<>\s]+)>\s*$/.exec(oneLine(from, '发件人'));
  if (!m) return mailbox(from.trim());
  const name = m[1].trim().replace(/^"|"$/g, '');
  return (name ? (/^[\x20-\x7e]*$/.test(name) ? '"' + name.replace(/["\\]/g, '') + '"' : encodeHeader(name)) + ' ' : '') + '<' + m[2] + '>';
}
// 一封完整的邮件（头和正文，行尾 CRLF）。正文按 base64 传，中文不会乱码。
function buildMessage(m, from, nowMs) {
  const head = [
    'From: ' + fromHeader(from), 'To: ' + mailbox(m.to), 'Subject: ' + encodeHeader(m.subject),
    'Date: ' + new Date(nowMs == null ? Date.now() : nowMs).toUTCString().replace('GMT', '+0000'),
    // 发件箱里的邮件用它的编号（m.id）：同一封重发时 Message-ID 不变，收件方和发信商可以按它去重（发件箱是“至少发一次”，见 deliverOutbox）
    'Message-ID: <' + (m.id && /^[0-9a-f-]{36}$/.test(m.id) ? m.id : crypto.randomUUID()) + '@' + (addrOf(from).split('@')[1] || 'localhost') + '>',
    'MIME-Version: 1.0', 'Content-Type: text/plain; charset=utf-8', 'Content-Transfer-Encoding: base64'
  ];
  for (const k of Object.keys(m.headers || {})) { if (!/^[A-Za-z0-9-]+$/.test(k)) throw new Error('邮件头的名称无效'); head.push(k + ': ' + oneLine(m.headers[k], '邮件头')); }
  const body = Buffer.from(String(m.text), 'utf8').toString('base64').replace(/.{1,76}/g, '$&\r\n');
  return head.join('\r\n') + '\r\n\r\n' + body;
}
// SMTP 的 DATA 段：行尾统一成 CRLF，以点开头的行前面再加一个点，最后以单独一行的点结束
function smtpData(message) {
  const lines = String(message).replace(/\r\n|\r|\n/g, '\n').replace(/\n$/, '').split('\n');
  return lines.map((l) => (l.startsWith('.') ? '.' + l : l)).join('\r\n') + '\r\n.\r\n';
}

// 对方说“太快了”（限流）：抛出的错误带 throttled，说了等多久的带 retryAfterMs。deliverOutbox 收到后让所有进程一起停一会儿，这一封不算试过。
const throttled = (msg, retryAfterMs) => Object.assign(new Error(msg), { throttled: true, retryAfterMs: retryAfterMs == null || !Number.isFinite(retryAfterMs) ? null : Math.max(0, retryAfterMs) });
// 对方不收这个地址（HTTP 400、422，SMTP 对 RCPT TO 答 5xx）：抛出的错误带 rejected。地址的问题多半等不好，deliverOutbox 不为它一直试到 keepUntil。
// 401、403 这类是账号、密钥的问题，等我们改好就能发，不算
const rejected = (msg) => Object.assign(new Error(msg), { rejected: true });
// Retry-After：秒数，或一个时刻（HTTP 日期）。看不懂的当没说
const retryAfterOf = (v, nowMs) => {
  v = String(v || '').trim();
  if (/^\d{1,9}$/.test(v)) return +v * 1000;
  const t = /[a-z]{3}/i.test(v) ? Date.parse(v) : NaN;
  return Number.isNaN(t) ? null : Math.max(0, t - (nowMs == null ? Date.now() : nowMs));
};
// SMTP 的应答是不是限流。421 是“现在不行，断开了”；别的 4xx 要文字里说到速率、限额才算（各家写法不一样，例如 “454 Throttling failure: Maximum sending rate exceeded”）；
// 灰名单、收件人自己的信箱满了（4.2.x、mailbox）、地址的问题（4.1.x、5.1.x）不算，那只是这一封的事，照旧按退避重试。5xx 只有明说发信的每日、每小时限额用完的才算（不然积压的邮件会一封封试完次数、作废）。
// 应答里常常带着收件地址，而地址是要验证码的人随便填的（quota@…、…@rate.example）：先把地址、它的 @ 前后两半去掉再看文字，不然一个人填一个这样的地址就能让全部的信停下。
// w：{ to（收件地址）, rcpt（这是对 RCPT TO 的应答） }。RCPT TO 的应答本来是说这一个收件人的：除了 421，还要扩展状态码说的是策略、流量（x.7.x、x.4.5、x.5.x）才算。
function smtpThrottled(line, w) {
  line = String(line); w = w || {};
  if (/^421/.test(line)) return true;
  if (!/^[45]\d\d/.test(line)) return false;
  const st = (/^\d{3}[ -](\d)\.(\d{1,3})\.(\d{1,3})\b/.exec(line) || []).slice(1).map(Number);
  if (st[1] === 1 || st[1] === 2) return false;
  if (w.rcpt && !(st[1] === 7 || st[1] === 5 || (st[1] === 4 && st[2] === 5))) return false;
  let text = line.replace(/<[^>]*>/g, ' ').replace(/\S+@\S+/g, ' ');
  const at = String(w.to || '').lastIndexOf('@');
  if (at > 0) for (const x of [w.to.slice(at + 1), w.to.slice(0, at)]) text = text.replace(new RegExp('(?<![a-z0-9])' + x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '(?![a-z0-9])', 'gi'), ' ');
  if (/mailbox|gr[ae]y-?list/i.test(text)) return false;
  if (/^4/.test(line)) return /throttl|too (many|fast|quick)|\brate\b|rate.?limit|limit exceeded|exceeded .{0,30}limit|quota|slow down/i.test(text);
  return /\b(daily|hourly|sending)\b.{0,30}\b(quota|limit|rate)\b/i.test(text);
}

function httpSender(cfg) {
  return {
    name: 'http', dev: false, timeoutMs: cfg.timeoutMs,
    async send(m) {
      const r = await fetch(cfg.url, {
        method: 'POST', signal: AbortSignal.timeout(cfg.timeoutMs),
        // Idempotency-Key：发件箱那一封的编号，重发同一封时不变（发信商支持的话按它去重）
        headers: Object.assign({ 'content-type': 'application/json', authorization: 'Bearer ' + cfg.key }, m.id ? { 'idempotency-key': String(m.id) } : {}),
        body: JSON.stringify({ from: cfg.from, to: m.to, subject: m.subject, text: m.text, headers: m.headers || {} })
      });
      const text = await r.text().catch(() => '');
      // 429，或 503 而且说了等多久：对方嫌太快
      const after = r.headers.get('retry-after');
      if (r.status === 429 || (r.status === 503 && after)) throw throttled('邮件接口返回 ' + r.status + '（太快了）', retryAfterOf(after));
      if (r.status === 400 || r.status === 422) throw rejected('邮件接口返回 ' + r.status);
      if (!r.ok) throw new Error('邮件接口返回 ' + r.status);
      let id; try { id = JSON.parse(text).id; } catch (e) { /* 对方没有返回 JSON，不要紧 */ }
      return typeof id === 'string' ? { id } : {};
    }
  };
}

function smtpSender(cfg) {
  return {
    name: 'smtp', dev: false, timeoutMs: cfg.timeoutMs,
    send(m) {
      const message = buildMessage(m, cfg.from); // 写法不对的地址、标题在连接之前就报错
      const rcpt = mailbox(m.to);
      return new Promise((ok, fail) => {
        const sock = tls.connect(Object.assign({ host: cfg.host, port: cfg.port, servername: cfg.host }, cfg.tls || {}));
        let buf = '', step = 0, rcptStep = -1, done = false, accepted = false, reply = [];
        // 邮件被对方接受（DATA 之后的 250）以后，连接怎么结束都算发成了
        const finish = (err) => { if (done) return; done = true; sock.destroy(); if (err && !accepted) fail(err); else ok({}); };
        const b64 = (x) => Buffer.from(x, 'utf8').toString('base64');
        const rest = [
          [235, () => 'MAIL FROM:<' + addrOf(cfg.from) + '>\r\n'],
          [250, () => { rcptStep = step + 1; return 'RCPT TO:<' + rcpt + '>\r\n'; }],
          [250, () => 'DATA\r\n'],
          [354, () => smtpData(message)],
          [250, () => 'QUIT\r\n']
        ];
        // 每一步：期待的应答码，和收到之后要发的下一条命令。登录的几步要看对方在 EHLO 里说支持哪种方式，收到之后再排进来。
        const steps = [
          [220, () => 'EHLO ' + (cfg.helo || os.hostname() || 'localhost') + '\r\n'],
          [250, (lines) => {
            const auth = (lines.find((l) => /^250[ -]AUTH[ =]/i.test(l)) || '').toUpperCase().split(/[ =]+/).slice(1);
            // 优先 PLAIN；对方只说了 LOGIN 就用 LOGIN（账号、密码各发一次，每次等一个 334）；什么都没说也按 PLAIN 试
            if (auth.includes('LOGIN') && !auth.includes('PLAIN')) {
              steps.push([334, () => b64(cfg.user) + '\r\n'], [334, () => b64(cfg.pass) + '\r\n'], ...rest);
              return 'AUTH LOGIN\r\n';
            }
            steps.push(...rest);
            return 'AUTH PLAIN ' + b64('\0' + cfg.user + '\0' + cfg.pass) + '\r\n';
          }]
        ];
        sock.setEncoding('utf8');
        sock.setTimeout(cfg.timeoutMs, () => finish(new Error('SMTP 超时')));
        sock.on('error', (e) => finish(new Error('SMTP 连接失败：' + e.message)));
        sock.on('close', () => finish(new Error('SMTP 连接中断')));
        sock.on('data', (d) => {
          buf += d;
          let i;
          while (!done && (i = buf.indexOf('\n')) >= 0) {
            const line = buf.slice(0, i).replace(/\r$/, ''); buf = buf.slice(i + 1);
            reply.push(line);
            if (/^\d{3}-/.test(line)) continue; // 多行应答，等最后一行
            const lines = reply; reply = [];
            if (accepted) return finish(); // 对方对 QUIT 的应答（221）
            const code = +line.slice(0, 3);
            if (code !== steps[step][0]) {
              const msg = 'SMTP 第 ' + (step + 1) + ' 步被拒绝：' + line.slice(0, 120);
              return finish(smtpThrottled(lines.join(' '), { to: rcpt, rcpt: step === rcptStep }) ? throttled(msg) : step === rcptStep && code >= 500 ? rejected(msg) : new Error(msg));
            }
            sock.write(steps[step][1](lines)); step++;
            if (step === steps.length) { accepted = true; sock.setTimeout(2000); } // QUIT 已发出：等对方说再见，等不到也不算失败
          }
        });
      });
    }
  };
}

// env 是环境变量那样的对象。设置不全时直接抛错，服务器不启动（比上线后才发现发不出邮件要好）。
function createSender(env, deps) {
  env = env || {}; deps = deps || {};
  const kind = env.MAIL_SENDER || 'outbox';
  const need = (names) => { const miss = names.filter((n) => !env[n]); if (miss.length) throw new Error('MAIL_SENDER=' + kind + ' 需要配置 ' + miss.join('、')); };
  const timeoutMs = +env.MAIL_TIMEOUT_MS || 15000;
  if (kind === 'outbox') return { name: 'outbox', dev: true, send: async () => ({}) };
  if (kind === 'console') {
    const print = deps.log || console.log;
    return { name: 'console', dev: true, send: async (m) => { print('—— 邮件 ——\nTo: ' + m.to + '\nSubject: ' + m.subject + '\n\n' + m.text + '\n————'); return {}; } };
  }
  if (kind === 'http') {
    need(['MAIL_FROM', 'MAIL_HTTP_URL', 'MAIL_HTTP_KEY']);
    if (!/^https?:\/\//.test(env.MAIL_HTTP_URL)) throw new Error('MAIL_HTTP_URL 须以 http:// 或 https:// 开头');
    // 各家邮件服务的请求格式不一样，选定服务商后在这里加；现在只有通用格式
    if (env.MAIL_HTTP_PRESET && env.MAIL_HTTP_PRESET !== 'generic') throw new Error('MAIL_HTTP_PRESET 现在只支持 generic');
    return httpSender({ url: env.MAIL_HTTP_URL, key: env.MAIL_HTTP_KEY, from: oneLine(env.MAIL_FROM, 'MAIL_FROM'), timeoutMs });
  }
  if (kind === 'smtp') {
    need(['MAIL_FROM', 'SMTP_HOST', 'SMTP_USER', 'SMTP_PASS']);
    return smtpSender({ host: env.SMTP_HOST, port: +env.SMTP_PORT || 465, user: env.SMTP_USER, pass: env.SMTP_PASS, from: oneLine(env.MAIL_FROM, 'MAIL_FROM'), timeoutMs, tls: deps.tls, helo: deps.helo });
  }
  throw new Error('MAIL_SENDER 须为 outbox、console、http、smtp 之一');
}

// 发信的快慢（环境变量，写错了不启动）：
//   MAIL_CONCURRENCY   一个进程的一轮里同时发几封，1 到 50，默认 4；
//   MAIL_RATE_PER_SEC  每秒最多几封，0.1 到 500，默认 5。PostgreSQL 上所有进程（网页进程的验证码、worker 的积压）合在一起算（库里的 mail_gate）。
// 默认值故意取得低：发信商的限额还没确认之前，宁可慢也不要被限流（怎么按限额调见 docs/ops.md 第 2 节）。本地方式（outbox、console）不联网，不限速、一封一封地做。
function mailConfig(env, sender) {
  env = env || {};
  const num = (k, def, min, max, int) => {
    const v = env[k] == null ? '' : String(env[k]).trim(); if (!v) return def;
    if (!(int ? /^\d+$/ : /^\d+(\.\d+)?$/).test(v) || +v < min || +v > max) throw new Error(k + ' 须是 ' + min + ' 到 ' + max + ' 的' + (int ? '整' : '') + '数');
    return +v;
  };
  const c = { concurrency: num('MAIL_CONCURRENCY', 4, 1, 50, true), ratePerSec: num('MAIL_RATE_PER_SEC', 5, 0.1, 500, false) };
  return sender && sender.dev ? { concurrency: 1, ratePerSec: 0 } : c;
}

// ---- 邮件的文字。验证码只出现在正文里，不放进标题；验证码和通知邮件里不放链接（防仿冒邮件骗人点链接）。 ----
// 提醒邮件有四种链接：这条期限的依据（官方页面，规则里有的才带）、打开在留导航、退订，和确定申告那一条的“我今年不用申告”。
const SIGN = '\n\n—— 在留导航\n这是系统自动发出的邮件，请不要直接回复。';
const jst = (ms) => new Date(ms + 9 * 60 * 60 * 1000).toISOString().slice(0, 16).replace('T', ' ') + '（日本时间）';
// YYYY-MM-DD 写成“2026年12月4日”。提醒的到期日是日本时间的日历日，直接按文字拆，不经过时区换算。
const cnDate = (ymd) => { const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(ymd); return m ? m[1] + '年' + (+m[2]) + '月' + (+m[3]) + '日' : String(ymd); };
// 真正的期限写“到期”；只是该留意、该开始准备的日子（在留更新的准备、入境满 6 个月去银行、住民税缴款单这类）不写“到期”。
// mark：这一封里两种都有，还有几天的期限也写“到期”（“还有 4 天到期”），不然按开头那句话它就成了“该留意的日子”
const leftText = (n, dl, mark) => (n === 0 ? '今天' : n === 1 ? '明天' : '还有 ' + n + ' 天') + (dl && (mark || n <= 1) ? '到期' : '');
// 依据里的链接只接受 https 开头、没有空白的地址（和网页上的规则一样）
const okUrl = (u) => typeof u === 'string' && /^https:\/\/\S+$/.test(u);
// 确定申告那一条下面的说明（2026-12-23 负责人决定：第一封发给所有人，写清哪些情况要申告；同一天又定三封在 2 月 16 日、3 月 8 日、3 月 15 日发）。只照抄 4-5 里已核实的一般条件（引擎的 filingInfo），
// 不说收件人要不要申告；没有核实的行不带，一行都没有时只留国税厅的页面。skipUrl：不用登录的“我今年不用申告”（src/server.js 的 /api/tax-skip）。
// later：后面还有哪几封（YYYY-MM-DD，src/scheduler.js 的 itemsOf），写明是哪天、怎么就不再发；最后一封没有
function filingLines(x) {
  const y = +x.due.slice(0, 4) - 1, f = x.filing, l = ['   说的是 ' + y + ' 年 1 月到 12 月的收入（' + y + ' 年分）。你要不要申告，我们不判断。'];
  if (f.rows.length) l.push('   下面是资料里的一般条件，说的是领工资的人；只列了常见的几种，全部情形看国税厅的页面：', ...f.rows.map((r) => '   ・' + r.key + '：' + r.text));
  l.push('   自己做生意、领年金等情况，条件不一样。拿不准的，请问税务署或税理士。');
  const src = f.src.filter((s) => okUrl(s.url));
  if (src.length) l.push('   依据：', ...src.flatMap((s) => ['   ' + s.title, '   ' + s.url]));
  if (x.later) {
    const md = x.later.map((d) => cnDate(d).replace(/^\d+年/, ''));
    l.push('', '   这件事后面还有' + (md.length > 1 ? '两封邮件，' + md.join('和') + '各一封' : '一封邮件，' + md[0] + '发') + '。选了“我今年不用申告”，或者办完以后在应用里把任务“年末调整和确定申告”标成已完成的，就不再发。');
  }
  if (x.skipUrl) l.push('', '   我今年不用申告，别再提醒这件事（不用登录，打开后还要点一次确认；只管 ' + y + ' 年分这一次，可以改回来，别的提醒不受影响）：', '   ' + x.skipUrl);
  return l;
}
// 应用链接前面的那句。“标了以后不再提醒”要对这封里的每一条都成立：年末调整、确定申告（again）标了只停这一次；住民税（带 note，说明写在那一条下面）标完成停不了
function doneText(items) {
  if (items.every((x) => x.note || x.pay)) return '查看全部提醒';
  return '查看全部提醒、把办完的事标成已完成（标了以后不再提醒' + (items.some((x) => x.again && !x.note) ? '；年末调整和确定申告标了只停这一次，下一次到时候还会提醒' : '') + (items.some((x) => x.note) ? '；每年6月的住民税除外' : '') + (items.some((x) => x.pay) ? '；缴费的另外记，见下面' : '') + '）';
}
// 提醒邮件。items：[{ due: 'YYYY-MM-DD', daysLeft, txt, src, dl, early }]（按日期排好；dl 为真的是期限，其余是该留意的日子；early 是离期限超过 7 天的第一封，单独一封，不能说成“快到期”）；appUrl：应用的地址；unsubUrl：这位用户的退订链接。
// 带 filing 的（确定申告）下面多一段一般条件和“我今年不用申告”的链接（filingLines）。
// 邮件里只有：日期、还有几天、这件事的说明、依据的链接（规则里有的才带）、应用的链接、退订链接。不写姓名、在留资格的类型、账号编号，也不写别的提醒。
// 事件期限的说明用的是不分在留资格的写法（引擎规则里的 mail），所以从邮件的文字看不出收件人是哪种在留资格。
function reminderMail(items, appUrl, unsubUrl) {
  const n = items.length, soon = Math.min.apply(null, items.map((x) => x.daysLeft)), early = items.every((x) => x.early), allDl = items.every((x) => x.dl && !x.early);
  // 这一封里全是快到的期限才说“到期”；混着别的日子、或者离期限还早的（early）就说“要留意”。标题里从来不写是哪件事
  // 几件不是同一天到期的（3 月 8 日和今天到期的事合在一封里的确定申告还有 7 天），不能说成全都今天、明天到期：只说最早的那件
  const when = soon === 0 ? '今天到期' : soon === 1 ? '明天到期' : '快到期限', mixed = soon <= 1 && items.some((x) => x.daysLeft !== soon);
  const subject = '【在留导航】有 ' + n + ' 件事' + (!allDl ? '要留意' : mixed ? '快到期限，最早的' + when : when);
  const blocks = items.map((x, i) => {
    const lines = [(i + 1) + '. ' + cnDate(x.due) + '（' + leftText(x.daysLeft, x.dl, !early && !allDl) + '）', '   ' + x.txt];
    const s = x.src;
    if (s && okUrl(s.url)) { lines.push('   依据：' + s.law + '（' + s.title + '）', '   ' + s.url); }
    for (const m of (s && Array.isArray(s.more) ? s.more : [])) if (okUrl(m.url)) lines.push('   ' + m.title, '   ' + m.url);
    if (x.note) lines.push('   ' + x.note);
    if (x.filing) lines.push(...filingLines(x));
    return lines.join('\n');
  });
  const text = '你在在留导航里打开了邮件提醒。' + (early ? '下面这件事离期限还有一段时间，先提醒一次，要办的人可以早点准备：' : allDl ? '下面的事快到期限了：' : '下面的事到了该留意的日子（写着“到期”的是期限，其余是该开始办或该留意的日子）：') + '\n\n' + blocks.join('\n\n') +
    '\n\n' + doneText(items) + '：\n' + appUrl + '/#reminders' +
    (items.some((x) => x.pay) ? '\n\n缴费的：已经交了或者不用你交的，在“缴费记录”里点那一期的“我交了”或“这一期不用交”，就不再提醒那一期；已经不是自己交的，点“改这三个回答”：\n' + appUrl + '/#ledger' : '') +
    '\n\n日期是按你填的情况推算的，只供参考，不是针对你个人情况的意见；期限以官署的通知和说明为准。邮件可能晚到或收不到，请不要只靠邮件记期限。' +
    '\n\n不想再收到提醒邮件：打开下面的链接点“退订”，不用登录；也可以在应用的“账号和邮箱”里关掉。\n' + unsubUrl + SIGN;
  // 邮件客户端的“退订”按钮用这两个头（RFC 8058 的一键退订）
  return { subject, text, headers: { 'List-Unsubscribe': '<' + unsubUrl + '>', 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' } };
}
// ---- 服务商入驻、账单、新咨询通知的邮件。所有邮件里都不出现服务商令牌（令牌只在工作台上用联系邮箱的验证码领取，只显示一次）。 ----
const yen = (n) => String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ',') + ' 日元';
// 账单的几行：参考编号、期间、金额；填了适格请求书的登记号（regNo）时加上登记号、税率和税额
function invoiceLines(inv, regNo) {
  const l = ['参考编号：' + inv.refCode, '期间：' + cnDate(inv.periodStart) + ' 至 ' + cnDate(inv.periodEnd), '金额：' + yen(inv.amountYen) + '（含税）'];
  if (regNo) l.push('其中消费税（10%）：' + yen(inv.taxYen), '适格请求书发行事业者登记号：' + regNo);
  l.push('付款期限：' + cnDate(inv.dueDate));
  return l.join('\n');
}
const PSIGN = '\n\n—— 在留导航（服务商事务）\n这是系统自动发出的邮件，请不要直接回复。';
const STAGE_TEXT = { '-7': '还有 7 天到付款期限', '-1': '明天是付款期限', '+1': '已经过了付款期限' };
const TEXTS = {
  reminder: reminderMail,
  applyCode: (code) => ({ subject: '【在留导航】服务商入驻申请的验证码', text: '你正在用这个邮箱申请成为在留导航的服务商，或查看、修改已经提交的申请。\n\n验证码：' + code + '\n\n10 分钟内有效，只能用一次，请在刚才的页面里输入。\n\n不是你本人操作的话，不用理会这封邮件。请不要把验证码告诉任何人，我们不会向你要验证码。' + PSIGN }),
  applyReceived: (ref) => ({ subject: '【在留导航】已收到服务商入驻申请', text: '我们已经收到你的入驻申请。\n\n申请编号：' + ref + '\n\n审核时我们会对照所属会的公开检索核对登录番号等资料，结果会发到这个邮箱。审核期间可以在申请页面的“查看或修改申请”里用这个邮箱查看进度，或者撤回申请。' + PSIGN }),
  applyChanges: (ref, msg) => ({ subject: '【在留导航】入驻申请需要修改', text: '你的入驻申请（编号 ' + ref + '）需要修改后重新提交。审核人员的说明：\n\n' + msg + '\n\n请在申请页面的“查看或修改申请”里，用这个邮箱收验证码后修改并重新提交。' + PSIGN }),
  applyRejected: (ref, reason) => ({ subject: '【在留导航】入驻申请的审核结果', text: '很抱歉，你的入驻申请（编号 ' + ref + '）没有通过审核。说明：\n\n' + reason + '\n\n申请资料会在 90 天后删除。' + PSIGN }),
  // 批准：写明怎么领取令牌（不写令牌本身）和 30 天免费期（规则见 src/billing.js 开头）
  // inv 是免费期的记录（period_start 批准日，period_end 免费期最后一天）；first 是 billing.firstPaid 算的第一张账单（期间、按天折算的金额、开出日、期限）
  applyApproved: (ref, workbenchUrl, inv, issueDays, first, graceDays) => {
    const iss = issueDays || 14, g = graceDays == null ? 7 : graceDays;
    const firstText = first ? '第一张账单是 ' + cnDate(first.periodStart) + ' 至 ' + cnDate(first.periodEnd) + (first.prorated
      ? ' 的展示费，不是整月，按天折算：月额 × 收费天数 ÷ 当月天数，不足 1 日元的部分舍去（按现在的价目表是 ' + yen(first.amountYen) + '，月额 ' + yen(first.fullYen) + '）'
      : ' 的整月展示费（按现在的价目表是 ' + yen(first.amountYen) + '）') +
      '，会在 ' + cnDate(first.issueOn) + ' 前后开出、发到这个邮箱（开始收费的那天之前 ' + iss + ' 天），付款期限是 ' + cnDate(first.dueDate) + (first.dueDate === inv.periodEnd ? '（免费期的最后一天）' : '') + '，过了期限还有 ' + g + ' 天宽限。之后每个月的账单在那个月开始前 ' + iss + ' 天开出，期限是那个月开始的前一天' + (iss <= 7 ? '（离开出不到 7 天的，期限是开出后的第 ' + (first.firstDueDays || 14) + ' 天）' : '') + '。金额以账单为准。' : '';
    return { subject: '【在留导航】入驻申请已批准', text: '你的入驻申请（编号 ' + ref + '）已经批准。\n\n第一步：领取工作台的令牌\n打开服务商工作台 ' + workbenchUrl + ' ，点“第一次使用或令牌丢了：用联系邮箱领取”，填这个邮箱，再填收到的验证码。令牌只显示一次，请保存好；我们不会用邮件发送令牌，也不会向你要令牌。领取令牌后，你的事务所就会出现在名单上。\n\n展示费：批准后 30 天免费\n从批准日（' + cnDate(inv.periodStart) + '）的第二天起算 30 天，到 ' + cnDate(inv.periodEnd) + ' 为止不收展示费（批准当天也免费），这期间没有要付的账单。免费期按批准日算，和什么时候领取令牌无关；领取令牌之前不开账单，也不在名单上展示。免费期过后才领取令牌的，从领取那天起收费（那个月按天折算），领取之前的日子不收。\n免费期结束后按自然月收固定的展示费（不按咨询数或成交数收费）。' + firstText + PSIGN };
  },
  claimCode: (code) => ({ subject: '【在留导航】领取服务商令牌的验证码', text: '你正在用服务商的联系邮箱领取在留导航服务商工作台的令牌。\n\n验证码：' + code + '\n\n10 分钟内有效，只能用一次，请在刚才的页面里输入。领取后原来的令牌立即失效。\n\n不是你本人操作的话，不用理会这封邮件；没有验证码对方领不到令牌。请不要把验证码告诉任何人。' + PSIGN }),
  tokenIssued: (ms) => ({ subject: '【在留导航】服务商令牌已重新发放', text: '刚才有人用发到这个邮箱的验证码领取了服务商工作台的新令牌，原来的令牌已经失效。\n\n领取时间：' + jst(ms) + '\n\n是你本人的话，不用做任何事。不是你本人的话：说明别人能收到这个邮箱的邮件，请先改邮箱密码，再用这个邮箱重新领取一次（对方拿到的令牌随之失效）。' + PSIGN }),
  invoiceIssued: (inv, payText, regNo) => ({ subject: '【在留导航】展示费账单（' + inv.refCode + '）', text: '下一期的展示费账单已经开出。展示费是固定的，不按咨询数或成交数收费。\n\n' + invoiceLines(inv, regNo) + '\n\n' + payText + PSIGN }),
  // stage：'-7'、'-1'、'+1'
  invoiceReminder: (inv, stage, payText, regNo, graceDays) => ({ subject: '【在留导航】展示费付款提醒（' + inv.refCode + '）', text: STAGE_TEXT[stage] + '。' + (stage === '+1' ? '过了付款期限 ' + graceDays + ' 天仍没有确认到付款的话，你的事务所会暂时不在名单上展示（工作台照常能用）。已经付过的话请忽略这封邮件，入账确认需要一点时间。' : '') + '\n\n' + invoiceLines(inv, regNo) + '\n\n' + payText + PSIGN }),
  listingHidden: (inv) => ({ subject: '【在留导航】你的事务所暂时不在名单上展示', text: '账单（参考编号 ' + inv.refCode + '）过了付款期限和宽限期，还没有确认到付款，所以你的事务所暂时不在名单上展示。\n\n工作台照常能用：已经收到的咨询可以继续回复。付款确认后会重新展示（付款的方式见之前的账单邮件，或工作台里的账单列表）。' + PSIGN }),
  // 新咨询通知：只有数量、类别、工作台链接和关闭通知的链接；不写咨询内容、节点、用户的任何信息
  newInquiry: (n, catName, workbenchUrl, unsubUrl) => ({ subject: '【在留导航】有 ' + n + ' 条新咨询', text: '你在在留导航有 ' + n + ' 条新咨询（类别：' + catName + '）。\n\n咨询内容只在工作台里看：\n' + workbenchUrl + '\n\n不想再收到新咨询通知：打开下面的链接点“关闭通知”，不用登录；也可以在工作台里关掉。\n' + unsubUrl + PSIGN, headers: { 'List-Unsubscribe': '<' + unsubUrl + '>', 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' } }),
  bindCode: (code) => ({ subject: '【在留导航】绑定邮箱的验证码', text: '你正在把这个邮箱绑定到在留导航的账号上。\n\n验证码：' + code + '\n\n10 分钟内有效，只能用一次，请在刚才的页面里输入。\n\n不是你本人操作的话，不用理会这封邮件，什么都不会发生。请不要把验证码告诉任何人，我们不会向你要验证码。' + SIGN }),
  recoverCode: (code) => ({ subject: '【在留导航】找回账号的验证码', text: '你正在用这个邮箱在另一台设备上找回在留导航的账号。\n\n验证码：' + code + '\n\n10 分钟内有效，只能用一次，请在刚才的页面里输入。\n\n不是你本人操作的话，不用理会这封邮件，没有验证码对方进不了你的账号。请不要把验证码告诉任何人，我们不会向你要验证码。' + SIGN }),
  taken: () => ({ subject: '【在留导航】这个邮箱已经绑定过账号', text: '刚才有人想把这个邮箱绑定到一个在留导航账号上，但这个邮箱已经绑定了另一个账号，所以没有绑定成功，也没有发验证码。\n\n是你本人的话：想回到原来的账号，在新设备上打开在留导航，在“开始之前”的窗口里点“已有账号？用邮箱找回”；想把邮箱换到新账号上，先在原来的账号里解除绑定。\n\n不是你本人的话，不用理会这封邮件。' + SIGN }),
  // 更换、解除邮箱之前，发到现在绑定的（原来的）邮箱的验证码。action：'change' 或 'remove'。
  oldCode: (action, code) => {
    const what = action === 'remove' ? '解除' : '更换';
    return { subject: '【在留导航】' + what + '邮箱的验证码', text: '你正在' + what + '在留导航账号绑定的邮箱。为了确认是本人，验证码发到了现在绑定的这个邮箱。\n\n验证码：' + code + '\n\n10 分钟内有效，只能用一次，请在刚才的页面里输入。' + (action === 'remove' ? '' : '输入后还要再收一次新邮箱的验证码，才算换好。') + '\n\n不是你本人操作的话：说明有人正登录着你的账号。请不要把验证码告诉任何人，我们不会向你要验证码；在自己的设备上打开在留导航，到“闯关”页的“我的情况”里找到“账号和邮箱”，点“让其他设备退出登录”。' + SIGN };
  },
  // 换绑、解除时发给原来那个邮箱的告知。不写新邮箱是什么。
  // 换绑、解除都要先输入发到这个邮箱的验证码，所以“不是本人”就说明别人能收到这个邮箱的邮件：先改邮箱密码。
  emailChanged: (ms) => ({ subject: '【在留导航】账号绑定的邮箱已经更换', text: '你的在留导航账号原来绑定的是这个邮箱，刚才已经换成了另一个邮箱（更换时输入了发到这个邮箱的验证码）。从现在起，这个邮箱不能再用来找回账号，也不会再收到在留导航的邮件。\n\n更换时间：' + jst(ms) + '\n\n是你本人的话，不用做任何事。\n\n不是你本人的话：说明别人能收到这个邮箱的邮件，请先改这个邮箱的密码。再在还登录着的设备上打开在留导航，到“闯关”页的“我的情况”里找到“账号和邮箱”，点“让其他设备退出登录”。账号现在绑着的是对方的邮箱，要换掉它需要那个邮箱收到的验证码，对方也还能用它重新登录；想彻底断开，请在“我的情况”里删除账号后重新开始。' + SIGN }),
  emailRemoved: (ms) => ({ subject: '【在留导航】账号绑定的邮箱已经解除', text: '你的在留导航账号原来绑定的是这个邮箱，刚才已经解除了绑定（解除时输入了发到这个邮箱的验证码），我们保存的这个邮箱地址已删除。从现在起，这个邮箱不能再用来找回账号，也不会再收到在留导航的邮件。\n\n解除时间：' + jst(ms) + '\n\n是你本人的话，不用做任何事。\n\n不是你本人的话：说明别人能收到这个邮箱的邮件，请先改这个邮箱的密码。再在还登录着的设备上打开在留导航，到“闯关”页的“我的情况”里找到“账号和邮箱”，点“让其他设备退出登录”，然后重新绑定邮箱。' + SIGN }),
  newDevice: (ms) => ({ subject: '【在留导航】有一台新设备登录了你的账号', text: '有人用发到这个邮箱的验证码，在一台新设备上登录了你的在留导航账号。原来的设备仍然保持登录。\n\n登录时间：' + jst(ms) + '\n\n是你本人的话，不用做任何事。\n\n不是你本人的话：在自己的设备上打开在留导航，到“闯关”页的“我的情况”里找到“账号和邮箱”，点“让其他设备退出登录”，并留意这个邮箱本身的安全（改邮箱密码）。' + SIGN })
};

// 错误说明要存进库、可能进日志：里面像邮箱的东西一律换掉（SMTP 服务器的拒绝说明里常带着收件地址）
const scrub = (e) => String(e && e.message ? e.message : e).replace(/[^\s<>"(),;:]+@[^\s<>"'(),;:]+/g, '［邮箱］'); // @ 前面可以有单引号（o'brien@…）

// 把发件箱里到时间的邮件交给 sender。发不出去的按退避重试（次数和间隔在 store.markFailed）。
// 先急后缓：验证码和账号安全的通知最先，再是服务商和账单，最后是提醒（store.claimNext，先后见 src/store-common.js 的 PRIO）。
// 一封一封地占下再发（store.claimNext）：占的时间只要比发一封最慢的情况长就够，一轮发多久都不会让另一个进程把同一封再发一遍。
// 几台应用机和单独的 npm run jobs 同时发（1a 第 ④ 项）：claimNext 在 PostgreSQL 上是 FOR UPDATE SKIP LOCKED 的一条语句，同一封只有一个进程占到。
// 这是“至少发一次”：发出去了、还没来得及 markSent 进程就崩了的，占的时间过了会再发一遍。重发的同一封带同样的编号
// （Message-ID 和 http 发件方式的 Idempotency-Key 都用发件箱的编号），发信商和收件方可以按它去重；晚到的 markFailed 不会把别人已经发出的改回排队。
// 用 outbox、console 这两种本地方式时邮件原样留着；真实发信时验证码邮件发完就清掉正文和收件地址。
// 一轮里 opts.concurrency 个循环同时跑，各自“占一封、prepare、在闸上排一个时刻（store.takeMailSlot）、等到时刻、再看一眼（store.mailCheck）、发、记结果”。
// 每秒封数的上限对所有进程一起算；提醒只在下一个时刻快到了才排得上，验证码可以直接排在它们前面，所以积压再多也占不满。
// prepare 在排时刻之前做（不该发的不白占一个时刻：过了半夜要一口气丢掉的可能有几万封），等的时间长了（RECHECK_MS）、或者等过了半夜，发之前再做一次；
// 不管等了多久，发之前都用 mailCheck 看一眼这一封还在不在（退订、关提醒、删号都会把它作废或删掉）、是不是又停了。
// 对方说太快了（错误带 throttled）：所有进程一起停（store.mailThrottled），这一封放回去、不算试过；停完先放一封去试，放开以后速度也先降一截、再慢慢回来
//（src/store-common.js 的 GATE）。每停一次写一行 mail.throttled。只是某一封自己的问题（别的发得出去、它总是这样）时不停，那一封按普通的失败算。
// 只有发信本身（sender.send）和 prepare 出错才算这一封试过一次。读写库出错：这一封放回去、这一轮结束、错误抛出去，和占不到一样；已经发出去、只是记不下来的，
// 多记两次，还不行就留着（占的时间过了会重发，“至少发一次”）。
// 还要停很久的话这一轮就结束（结果里有 paused，没有 more，不会马上再来一轮），下一分钟再看；排了 24 小时还在被限流的邮件按普通的失败算，不会永远转下去。
// opts.prepare(row)：发之前再看一眼（提醒邮件用；可以返回 Promise）。返回 null 表示不该发了，这封记为 dropped；返回 { subject, text, headers } 则按它发（另带 keepUntil 的：重试都用完了也不放弃，到那一刻为止每 12 小时再试，最后半天越试越密）；
// missed（{ late, last } 或 null）：照发，但有几条排得太久、过了日子没写进去，发出以后和下面的 late 一样算一封。
// 返回 { late: true, last } 表示本来该发、排得太久过了日子（last：以后也没有别的一档了）：也记为 dropped，另外算在结果的 late 里，一轮写一行 mail.late（docs/ops.md 12.10）。
// opts.concurrency、opts.ratePerSec：见 mailConfig；不给就是一封一封地发、不限速（测试和本地开发）。
// opts.maxPrio：只发到这一档为止（网页进程请求之后马上发的那一次只发最急的，不去碰积压的提醒）。
// opts.budgetMs：一轮最多发多久（毫秒，只在两封之间看，所以最多再多一封的时间）。到了就停下、结果里加 more: 1，剩下的留给下一轮。
// pg-boss 的 zn-outbox 用它（src/jobs.js 的 taskSet）：积压很多时一轮也能在几分钟里做完，job.done 照常出现，
// 不会被当成卡住（docs/ops.md 12.10）。不给时和原来一样一直发到发件箱空（SQLite 的定时器）。
// opts.signal：停机时 abort：不再占新的，占下了还没发的放回去，正在发的发完（结果里有 stopped: 1）。
// opts.now：取时间的函数（默认 Date.now；测试用）。opts.sleep(ms)：等一会儿（测试用）。opts.log(对象)：默认写到标准输出，一行 JSON。
const PAUSE_WAIT_MS = 30 * 1000; // 停得比这个短就在这一轮里等
const RECHECK_MS = 1000; // prepare 之后等得比这个久，发之前再做一次
const jstDay = (ms) => Math.floor((ms + 9 * 60 * 60 * 1000) / (24 * 60 * 60 * 1000));
const THROTTLE_GIVE_UP_MS = 24 * 60 * 60 * 1000;
// 对方不收这个地址的（错误带 rejected），keepUntil 最多算到排进来 3 天：地址真的坏了，2 月 16 日那封不会一直试到 3 月 7 日；对方一时认错的，坏一两天也还等得到
const REJECT_KEEP_MS = 3 * 24 * 60 * 60 * 1000;
// 提醒的 prepare 自己出错（读库超时、断线）：和发信商无关，这时也不知道 keepUntil。平常的重试已经用完的不因此放弃，照样每 12 小时再试；最多到排进来 30 天，过了日子的 prepare 自己会丢掉
const PREPARE_KEEP_MS = 30 * 24 * 60 * 60 * 1000;
// 每种发件方式最近发一封最急的邮件平均要多久：占位行也占这么久的位置，后面排着的验证码不会因为前面是占位行就快一些
const urgentMs = new WeakMap();
async function deliverOutbox(store, sender, opts) {
  const o = opts || {}, prepare = o.prepare, signal = o.signal || null;
  const budget = o.budgetMs || 0, now = o.now || Date.now, t0 = now();
  const rate = o.ratePerSec > 0 ? o.ratePerSec : 0;
  // 上限很低时同时占着几十封只是干等：最多占一分钟发得完的
  const loops = Math.max(1, Math.min(o.concurrency || 1, rate ? Math.ceil(rate * 60) : Infinity));
  const lease = Math.max(10 * 60 * 1000, 4 * (sender.timeoutMs || 0));
  const log = (x) => (o.log || ((l) => console.log(JSON.stringify(l))))(Object.assign({ t: new Date().toISOString() }, x));
  const wait = (ms) => (!(ms > 0) || (signal && signal.aborted) ? Promise.resolve() : o.sleep ? o.sleep(ms) : new Promise((ok) => {
    const done = () => { clearTimeout(t); if (signal) signal.removeEventListener('abort', done); ok(); };
    const t = setTimeout(done, ms); if (signal) signal.addEventListener('abort', done);
  }));
  const over = () => budget > 0 && now() - t0 >= budget;
  const r = { sent: 0, failed: 0, dropped: 0 }, extra = { throttled: 0, late: 0, last: 0 }, probeMs = (sender.timeoutMs || 0) + 5000;
  const flying = new Set(), done = new Set();
  let started = 0, end = null, err = null; // end：'empty' 之外的结束原因（more、paused、stopped）
  // 在闸上排一个时刻。返回 { probe } 表示可以发了，null 表示这一轮不发它了（end 里有原因）
  const slot = async (urgent) => {
    for (;;) {
      if (signal && signal.aborted) { end = 'stopped'; return null; }
      if (end) return null;
      const g = await store.takeMailSlot({ ratePerSec: rate, urgent, probeMs });
      if (g.ok) {
        await wait(g.waitMs);
        if (signal && signal.aborted) { end = 'stopped'; if (g.probe) await store.mailProbeDone(false, g.token); return null; }
        return g;
      }
      if (g.paused && (g.waitMs > PAUSE_WAIT_MS || (budget > 0 && now() - t0 + g.waitMs >= budget))) { end = 'paused'; return null; }
      if (over()) { end = 'more'; return null; }
      await wait(Math.max(1, Math.min(1000, g.waitMs)));
    }
  };
  // 不急的一个一个地去问闸：几个循环同时问也只有一个排得上，白白多几次读写
  let turn = Promise.resolve();
  const bulkSlot = () => { const p = turn.then(() => slot(false)); turn = p.catch(() => {}); return p; };
  const quiet = async (fn) => { try { await fn(); } catch (e) { /* 库还是不行：占的时间过了自然会有人接手 */ } };
  const one = async (row) => {
    const urgent = row.prio === PRIO.urgent, pad = row.kind === 'pad', c0 = now();
    let g = null, m = null, at = 0, accepted = false, saved = row, keepUntil = 0, left = null, missed = null;
    // 手上这一封是停完以后去试的、又没有真的去试：让下一封去试
    const giveBack = async () => { const t = g && g.probe ? g.token : 0; g = null; if (t) await store.mailProbeDone(false, t); };
    const fail = async (e, keep) => { done.delete(row.id); await store.markFailed(row.id, scrub(e), { keepUntil: keep == null ? keepUntil : keep, rejected: !!(e && e.rejected), left }); r.failed++; }; // done：到了重试的时间，在同一轮里就可以再试
    const age = (ms) => Date.parse(row.createdAt) + ms, countLate = (x) => { if (x) { extra.late++; if (x.last) extra.last++; } };
    const drop = async (why) => { await store.dropMail(row.id, why); r.dropped++; return false; };
    // 按眼下的情况准备好要发的 m。返回 false 表示不发了（已经记好）
    const ready = async () => {
      at = now(); m = { id: row.id, to: row.to, subject: row.subject, text: row.body, headers: row.headers || undefined };
      if (!prepare) return true;
      let p;
      try { p = await prepare(row); } catch (e) { await fail(e, row.kind === 'reminder' ? age(PREPARE_KEEP_MS) : 0); return false; } // 可以是异步的（billing、notifier、scheduler 的 prepare 都要读库）
      if (p === null) return drop('发之前已不需要');
      if (p && p.late) { countLate(p); return drop('排得太久，过了日子'); }
      if (p) {
        keepUntil = p.keepUntil || 0; left = p.left || null; missed = p.missed || null;
        m = { id: row.id, to: row.to, subject: p.subject, text: p.text, headers: p.headers || undefined };
        if (p.subject !== saved.subject || p.text !== saved.body) { await store.updateMail(row.id, { subject: p.subject, body: p.text, headers: p.headers }); saved = { subject: p.subject, body: p.text }; }
      }
      return true;
    };
    // 排时刻，等到了再看一眼。返回 true 就马上发
    const take = async () => {
      if (sender.dev) return true;
      for (;;) {
        g = await (urgent ? slot(true) : bulkSlot());
        // 等得太久、占的时间过了一半：不冒险发（可能快有别人接手了），放回去重新占
        if (g && now() - c0 > lease / 2) await giveBack();
        if (!g) { await store.releaseMail(row.id, row.lease, { at: row.was }); done.delete(row.id); return false; }
        if (m && (now() - at > RECHECK_MS || jstDay(now()) !== jstDay(at)) && !await ready()) { await giveBack(); return false; }
        const c = await store.mailCheck(row.id, row.lease, g.token);
        if (!c.mine) { await giveBack(); r.dropped++; return false; } // 等的时候退订了、删号了：store 那边已经作废
        if (!c.paused) return true; // 等的时候又停了（或者去试的不再是它）：重新排
      }
    };
    try {
      // 占位行不是邮件（见 store.enqueuePad）：不发，做完同样的读写就删掉。排时刻、等暂停、占位置的时间都和验证码一样
      if (pad) {
        if (!await take()) return;
        await wait(sender.dev ? 0 : urgentMs.get(sender) || 0);
        await store.finishPad(row.id); await giveBack(); return;
      }
      if (!await ready() || !await take()) return;
      const s0 = Date.now(); let bad = null;
      try { await sender.send(m); accepted = true; } catch (e) { bad = e || new Error('发送失败'); }
      if (accepted) {
        if (urgent && !sender.dev) { const ms = Date.now() - s0, was = urgentMs.get(sender); urgentMs.set(sender, was == null ? ms : Math.round(was * 0.8 + ms * 0.2)); }
        for (let i = 0; ; i++) { try { await store.markSent(row.id, !sender.dev, left); break; } catch (e) { if (i >= 2) throw e; await wait(200 * (i + 1)); } }
        r.sent++; countLate(missed);
      } else if (bad.throttled && !sender.dev) {
        const p = await store.mailThrottled({ id: row.id, retryAfterMs: bad.retryAfterMs, token: g ? g.token : 0, ratePerSec: rate });
        extra.throttled++;
        if (p.own) await giveBack(); else {
          g = null;
          if (p.counted) log({ msg: 'mail.throttled', pauseMs: p.pauseMs, streak: p.streak, ratePerSec: p.ratePerSec, retryAfterMs: bad.retryAfterMs == null ? null : Math.round(bad.retryAfterMs) });
          if (now() - Date.parse(row.createdAt) < THROTTLE_GIVE_UP_MS) { done.delete(row.id); await store.releaseMail(row.id, row.lease, { afterMs: p.retryMs, why: scrub(bad) }); return; }
        }
        await fail(bad);
      } else await fail(bad, bad.rejected ? Math.min(keepUntil, age(REJECT_KEEP_MS)) : keepUntil);
      // 对方没有再说太快（发成了，或者是别的错）：放开
      if (g && g.probe) { const t = g.token; g = null; await store.mailProbeDone(true, t); log({ msg: 'mail.resumed' }); }
    } catch (e) { // 读写库出错
      done.delete(row.id);
      await quiet(giveBack);
      if (!accepted) await quiet(() => store.releaseMail(row.id, row.lease, { at: row.was }));
      throw e;
    }
  };
  // 队列空了、别的循环手上还有：先歇着，不退出（这时可能正在一批批地排进来）。有谁又占到一封就叫醒一个，都做完了还是空的才一起结束
  const parked = [];
  const loop = async () => {
    try {
      while (!end && !err) {
        if (signal && signal.aborted) { end = 'stopped'; return; }
        if (started && over()) { end = 'more'; return; }
        const row = await store.claimNext(lease, o.maxPrio);
        if (!row) { if (!flying.size) return; await new Promise((ok) => parked.push(ok)); continue; }
        if (flying.has(row.id)) continue; // 另一个循环还在发，占的时间过了：不发第二次
        if (done.has(row.id)) return; // 同一封在一轮里不发第二次
        if (end || err) { await store.releaseMail(row.id, row.lease, { at: row.was }); return; }
        started++; flying.add(row.id); done.add(row.id);
        if (parked.length) parked.shift()();
        try { await one(row); } finally { flying.delete(row.id); }
      }
    } catch (e) { if (!err) err = e; } finally { for (const ok of parked.splice(0)) ok(); }
  };
  // 一个循环出错：别的把手上的一封做完就停，再把错误抛出去
  await Promise.all(Array.from({ length: loops }, loop));
  if (extra.late) { r.late = extra.late; log({ msg: 'mail.late', n: extra.late, last: extra.last }); }
  if (err) throw err;
  if (extra.throttled) r.throttled = extra.throttled;
  if (end) r[end] = 1;
  return r;
}

module.exports = { createSender, mailConfig, deliverOutbox, TEXTS, buildMessage, smtpData, smtpThrottled, retryAfterOf, encodeHeader, scrub };
