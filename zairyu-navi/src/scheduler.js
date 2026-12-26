// 期限提醒邮件的定时任务。本文件只用 Node 自带的模块（数据库经 src/store.js）。
// 做的事：找出同意收提醒的账号，用规则引擎（src/engine.js，日期一律是日本时间的日历日）算出各自的提醒，
// 到期前 7 天、前 1 天、当天各发一封；同一位用户同一轮里到期的几件事合成一封（确定申告的第一封离期限还有 7 天以上，单独一封，见 mailsOf）。
// 引擎标了 once 的（每年的年末调整、住民税）只发 7 天前那一封；标了 first、second 的（确定申告）也是三封，日子不一样：
// 2 月 16 日（受理开始）、3 月 8 日、3 月 15 日（到期那天），前一天没有（windowsOf）。确定申告的说明和“今年不用申告”的链接见 itemsOf、render。
// 不会重复发：每条提醒的每一档先在 reminder_sends 表里占一行（主键是 账号、提醒、到期日、档），占到了才发；
// 占位和排进发件箱在同一个事务里，所以重启、两轮同时跑、两个进程一起跑都只发一次。
// 运行方式：npm start 时设 REMINDERS_ENABLED=1（进程里的定时器）；或者由 cron 跑 npm run remind（跑一轮就退出）。
const crypto = require('node:crypto');
const path = require('node:path');
const { engineFor, engineStates } = require('./state');
const { TEXTS, deliverOutbox } = require('./mailer');

const STAGES = [7, 1, 0]; // 账本里的三档：平常是到期前几天；确定申告是第一封、第二封、最后一封（windowsOf）
const DAY = 24 * 60 * 60 * 1000;
// 只提醒有确定日期的事：法定期限、在留、事件、银行、每年的税务日期。其中真正的期限由引擎标出（dl），
// 其余（在留更新的几个准备节点、入境满 6 个月去银行、住民税缴款单、年末调整）是该留意的日子，邮件里不写“到期”。
// “路线”“习惯”“方案”“每月”“邮箱示例”这些标签，和“现在是……的时期”这类提醒，日期总是“今天”或每月滚动，不是期限，不发邮件。
// “缴费”：缴费记录里下一期的期限（依据已核实的资料算的，或用户照缴款单填的），邮件里只写种类和哪一期（“缴费期限：年金（2026年11月份）”），不写在留资格。
// “缴费逾期”只在页面上提示，不发邮件。
// “考试”：日语考试计划里你填的日期、你核对官网后记下的日期和已核实的资料日期（报名截止、考试日等），邮件里只写“考试：JLPT 报名截止（你填的）”，不写“到期”；
// “考试待核实”（资料里没核实过的日期）只在页面上显示，不发邮件（C6）。
const TAGS = new Set(['法定期限', '在留', '事件', '银行', '每年', '缴费', '考试']);
const NOT_A_DEADLINE = /^现在是|示例|订阅/;
const rkeyOf = (tag, txt) => crypto.createHash('sha256').update(tag + '|' + txt).digest('hex');
// 日本时间的日历日，用 UTC 零点的毫秒数表示（和引擎里的算法一样，和服务器所在时区无关）
const jstDayMs = (ms) => Math.floor((ms + 9 * 60 * 60 * 1000) / DAY) * DAY;
const jstHour = (ms) => new Date(ms + 9 * 60 * 60 * 1000).getUTCHours();
const dayMs = (ymd) => Date.parse(ymd + 'T00:00:00Z'), ymdOf = (ms) => new Date(ms).toISOString().slice(0, 10);
// 一条提醒的每一档从哪天到哪天发（日历日的毫秒数，两头都算；从早到晚排）。一天只属于一档：中途才打开提醒、或停机几天后恢复，补发当下的那一档，一封而不是三封。
// 平常的：到期前 7 天到前 2 天、前 1 天、当天；once 的只有第一档。r：{ due, once, first, second }（mailableOf 的一条；账本里的一行只有 due，当成平常的）。
// 确定申告：2 月 16 日到 3 月 7 日、3 月 8 日到 14 日、3 月 15 日。第二封在账本里记成 1（意思是“第二封”，不是前一天）：不用迁移，退回旧版本时 3 月 14 日也不会再发一封
function windowsOf(r) {
  const due = dayMs(r.due), w = (stage, from, to) => ({ stage, from, to });
  if (r.first) return [w(7, dayMs(r.first), dayMs(r.second) - DAY), w(1, dayMs(r.second), due - DAY), w(0, due, due)];
  const l = [w(7, due - 7 * DAY, due - 2 * DAY), w(1, due - DAY, due - DAY), w(0, due, due)];
  return r.once ? l.slice(0, 1) : l;
}

// 一个账号的引擎算出的、会发邮件的全部提醒（不看日期远近）：{ rkey, due, tag, txt, src, dl, once, first, second, topic, note }，按日期排好。once：只发 7 天前那一封；first、second：第一封、第二封最早哪天发（YYYY-MM-DD，没有就是 7 天前、1 天前）；topic：用户可以说“今年不用”的那一件（现在只有 kakutei）。
// 下面的 itemsOf 从这里取眼下要发的；tools/gen-dataset.js 也用它给合成账号算提醒记录（rkey 和定时任务算的一样）。
function mailableOf(eng) {
  const out = [], seen = new Set();
  for (const r of eng.reminders()) {
    if (!TAGS.has(r.tag) || NOT_A_DEADLINE.test(r.txt)) continue;
    const rkey = rkeyOf(r.tag, r.txt);
    if (seen.has(rkey + r.date)) continue; // 同一件事记了两次（例如同一天的两条相同事件）只算一条
    seen.add(rkey + r.date);
    // 邮件里用不分在留资格的说明和依据（规则里有 mail 的用 mail）；去重用的 rkey 仍按页面上的那句话算
    out.push({ rkey, due: r.date, tag: r.tag, txt: r.mail || r.txt, src: (r.mail ? r.msrc || r.src : r.src) || null, dl: !!r.dl, once: !!r.once, first: r.first || null, second: r.second || null, topic: r.topic || null, note: r.note || '' });
  }
  return out; // 引擎已按日期排好
}
// 这个账号的引擎在 ms 这一刻要发邮件的提醒：今天落在哪一档的那几天里（windowsOf，日本时间的日历日）就是哪一档，都不在的没有。
// once 的只在还剩 2 到 7 天时排（中途才打开提醒的也补这一封）；最后两天才打开的不再发，网页上照样看得到。
// queued 为 true 是给已经排着的邮件看的（prepare）：once 的只有这一封，拖到前一天、当天才轮到也还发，仍算 7 天前那一档。
// later：确定申告后面还有哪几封（YYYY-MM-DD，邮件里写明；最后一封没有）；early：离到期超过 7 天（只有确定申告的第一封：自己单独一封，不写“快到期”，发信排在别的提醒后面，见 mailsOf 和 store-common 的 mailLane）。
// 确定申告那一条带上 filing（引擎的 filingInfo：4-5 里已核实的一般条件和国税厅的页面），邮件里写给所有收到的人
function itemsOf(eng, ms, queued) {
  const today = jstDayMs(ms), out = [];
  for (const r of mailableOf(eng)) {
    const due = dayMs(r.due), all = windowsOf(r), w = all.find((x) => today >= x.from && today <= (r.once && queued ? due : x.to));
    if (!w) continue;
    const daysLeft = Math.round((due - today) / DAY), it = { rkey: r.rkey, due: r.due, daysLeft, stage: w.stage, txt: r.txt, src: r.src, dl: r.dl };
    if (r.once) it.once = true;
    if (daysLeft > STAGES[0]) it.early = true;
    if (r.first && w.stage) it.later = all.filter((x) => x.from > today).map((x) => ymdOf(x.from));
    if (r.note) it.note = r.note;
    if (r.tag === '缴费') it.pay = true; // 停这一条要在“缴费记录”里记，标任务完成没有用（mailer 的 doneText）
    // 每年的几件（4-5、“今年不用”管的）：排着的那封作废以后（标了完成）又取消的，这一档还能再排（store.claimReminder 的 again）
    if (r.once || r.topic) it.again = true;
    if (r.topic === 'kakutei') { it.topic = r.topic; it.filing = eng.filingInfo(); }
    out.push(it);
  }
  return out;
}

// 一个账号这一轮的几条分成几封：离期限还早的（early）自己单独一封，别的合成一封。
// 旧版本的进程（滚动发布时和新的一起跑、退回旧版本以后）不认识 7 天以外的：单独的会整封丢掉、记成 dropped，之后还能再排；和别的事合在一起的话，它会去掉这一条照发，
// 账本却记成发过，这个人就收不到第一封了。分开以后也不会互相拖累：说今天、明天的事的那封过了日子，照旧算来不及（mail.late）
const mailsOf = (items) => [items.filter((it) => !it.early), items.filter((it) => it.early)].filter((l) => l.length);
// 账本里已经占过的（store.reminderStates 和这一页的数据一起读的 sends）不用再开事务去占一次：每小时一轮，2 月 16 日到 3 月 15 日几乎每个账号都有一条在窗口里。
// 只用来少做没用的事：占没占到仍然只看事务里的 claimReminder（读完以后被别人占了的、作废了的，都由它和下一轮来定）。
// 作废了又能再排的（again）不算占过；更早的档（skipped）是和这一档在同一个事务里记的，这一档占过就不用看
const unclaimed = (items, sends) => {
  const done = new Map(sends.map((s) => [s.rkey + s.due + '|' + s.stage, s.status]));
  return items.filter((it) => { const st = done.get(it.rkey + it.due + '|' + it.stage); return st == null || (it.again && st === 'dropped'); });
};
// 再没有别的邮件来补，或者离下一封还有几天到几周的：发信商坏了、平常的重试都用完了也不放弃，到这一刻为止每 12 小时再试，最后半天越试越密（mailer.js 交给 store.markFailed，隔多久见 store-common 的 retryMs）。
// once 的到当天 24 点（日本时间）；确定申告的第一封、第二封到下一封的那天 0 点（3 月 8 日、3 月 15 日）
const keepOf = (it) => (it.once ? Date.parse(it.due + 'T24:00:00+09:00') : Date.parse(it.later[0] + 'T00:00:00+09:00'));

// opts：{ store, appUrl（字符串或返回字符串的函数）, clock（毫秒时间）, now（固定的“今天”，测试用）, batch（一页几个账号，默认 500）, concurrency（同时排几封，默认 4） }
function createScheduler(opts) {
  const store = opts.store;
  const clock = opts.clock || (() => Date.now());
  const appUrl = () => String(typeof opts.appUrl === 'function' ? opts.appUrl() : opts.appUrl || 'http://localhost:8787').replace(/\/+$/, '');
  const nowMs = (at) => (at != null ? new Date(at).getTime() : opts.now != null ? new Date(opts.now).getTime() : clock());

  // 这个账号眼下要发的提醒（itemsOf）。办完的任务、删掉的事件、改过的日期，引擎算出来就已经没有了。
  async function dueItems(u, ms, queued) { return itemsOf(await engineFor(store, u, ms), ms, queued); }
  // 确定申告的“我今年不用申告”链接：用同一个退订令牌，另带到期日的年份（只管那一次，src/server.js 的 /api/tax-skip）
  const render = (items, target) => {
    const t = encodeURIComponent(target.unsubToken);
    return TEXTS.reminder(items.map((it) => it.topic === 'kakutei' ? Object.assign({}, it, { skipUrl: appUrl() + '/api/tax-skip?t=' + t + '&y=' + it.due.slice(0, 4) }) : it), appUrl(), appUrl() + '/api/unsubscribe?t=' + t);
  };

  // 另一个进程正占着库、等了也没等到（SQLite 报 locked 或 busy）：这个账号再试两次，还不行才算出错
  const busyRetry = async (fn) => { for (let i = 0; ; i++) { try { return await fn(); } catch (e) { if (i >= 2 || !/locked|busy/i.test(String(e && e.message))) throw e; } } };

  // 一页多少个账号、同时排几封信（docs/loadtest-2026-12.md：100 万用户、约 40 万人开着提醒时，原来逐个账号读 6 次库，一轮要几十分钟）
  const batch = Math.max(1, Math.min(5000, opts.batch || 500)), conc = Math.max(1, Math.min(32, opts.concurrency || 4));
  const fail = (res, e) => { res.errors++; console.error('提醒邮件：有一个账号没有处理成：' + String(e && e.message ? e.message : e).slice(0, 200)); };

  // 跑一轮。at：把“现在”定在某个时刻（测试、补跑用），不传就用时钟。
  // 按账号编号一页一页地取开着提醒的账号（store.remindablePage），一页的数据每张表一条语句读出来（state.engineStates → store.reminderStates），
  // 在内存里算各自的提醒，去掉账本里已经占过的（unclaimed）；还有要发的才排信，几个账号同时排（每个是一个短事务）。一页读不出来（例如库断了一下）时这一页退回逐个账号读。
  // 返回 { users 看了几个账号, mails 排了几封（一个账号可能两封，见 mailsOf）, items 这几封里一共几条, errors 几个账号处理出错 }；有页退回逐个读时另有 fallbackPages（几页）
  async function runOnce(at) {
    const ms = nowMs(at), res = { users: 0, mails: 0, items: 0, errors: 0 };
    const mailFor = (fresh, target) => { const m = render(fresh, target); return { subject: m.subject, body: m.text, headers: m.headers }; };
    // 在事务里再确认一次还开着提醒（刚刚退订的不发）、占档（更早的档记成“错过”，以后也不补发）、排进发件箱：store.queueReminderMail
    const queue = async ([userId, items]) => {
      try {
        const n = await busyRetry(() => store.queueReminderMail(userId, items, STAGES, mailFor));
        if (n) { res.mails++; res.items += n; }
      } catch (e) { fail(res, e); } // 一个账号出错不影响别的账号；日志里不写账号编号、邮箱和提醒内容
    };
    let after = '';
    for (;;) {
      const ids = await store.remindablePage(after, batch);
      if (!ids.length) break;
      after = ids[ids.length - 1];
      let states = null;
      try { states = await engineStates(store, ids, ms); } catch (e) {
        // 结果照样对，但这一页慢约 4 倍：记在返回值里（只在出了时才有这一项）、一轮只写一行日志（错误说明，不写账号编号），免得一直退回逐个读也没人发现
        states = null;
        res.fallbackPages = (res.fallbackPages || 0) + 1;
        if (res.fallbackPages === 1) console.error('提醒邮件：一页账号没能一次读出来，这一页改成逐个读（慢约 4 倍；这一轮再有也只记数）：' + String(e && e.message ? e.message : e).slice(0, 200));
      }
      const todo = [];
      for (let k = 0; k < ids.length; k++) {
        res.users++;
        try {
          let eng, sends = [];
          if (states) { if (!states[k]) continue; eng = states[k].engine(); sends = states[k].sends; } else {
            const u = await store.getUser(ids[k]);
            if (!u) continue;
            eng = await engineFor(store, u, ms);
          }
          const items = unclaimed(itemsOf(eng, ms), sends);
          for (const l of mailsOf(items)) todo.push([ids[k], l]);
        } catch (e) { fail(res, e); }
      }
      let next = 0;
      await Promise.all(Array.from({ length: Math.min(conc, todo.length) }, async () => { while (next < todo.length) await queue(todo[next++]); }));
    }
    return res;
  }

  // 发之前再看一眼（deliverOutbox 的 prepare）。排队期间（包括失败后等重试的那段时间）用户可能已经办完、改了日期、删了事件、退订、换了邮箱：
  // 还没过期、还在提醒里的那几条按当下的天数重写正文（没写进去的那几条里有排得太久、过了日子的，另带 missed，发出以后算进 mail.late）；一条都不剩，或者不该再发，就返回 null（不发）。
  // 一条都不剩、只是因为排得太久过了日子（按现在的资料，在它还该发的最后那一天算是要发的）：返回 { late: true, last }，和“办完了、不需要了”分开记，
  // 不然高峰日发得太慢、有人收不到时没有人知道。last：里面有当天到期的那一档，以后也不会再有邮件说这件事了。
  async function prepare(row, at) {
    if (row.kind !== 'reminder') return undefined;
    const target = row.userId ? await store.remindTarget(row.userId) : null;
    const u = target && target.email === row.to ? await store.getUser(row.userId) : null;
    if (!u) return null;
    // 只留“还是当初那一档”的：拖到下一档的日子才轮到重试的，由下一档自己的那封邮件来说（once 的没有下一档，到当天为止都还是这一封）
    const mine = await store.remindersOfMail(row.id), ms = nowMs(at), today = jstDayMs(ms), eng = await engineFor(store, u, ms);
    const want = new Map(mine.map((r) => [r.rkey + r.due, r.stage]));
    const items = itemsOf(eng, ms, true).filter((it) => want.get(it.rkey + it.due) === it.stage);
    if (items.length) {
      // left：这一封里没有写的几条（办完了、改了日期、到了下一档）。发出去、放弃的时候不跟着记成发过（store.detachReminders；4-5 标了完成又取消的，才能再排上一封）。
      // 不在这里就动账本：没发成、再试之前又取消了完成的，还写回这一封
      const left = mine.filter((r) => !items.some((it) => it.rkey === r.rkey && it.due === r.due)), keep = items.filter((it) => it.once || it.later).map(keepOf);
      const m = Object.assign(render(items, target), { left, missed: await lateOf(u, eng, left, today) });
      // 每次再试之前都重看一遍：同一封里别的事过了自己那一档就不写了，不会跟着拖到以后才说
      return keep.length ? Object.assign(m, { keepUntil: Math.max(...keep) }) : m;
    }
    return lateOf(u, eng, mine, today);
  }
  // 账本里的这几行，有没有只是因为排得太久过了日子的：有就返回 { late: true, last }，没有返回 null。
  // 账本里只有到期日和档，确定申告每一档到哪天为止要看引擎眼下算出的那一条（eng）；过了到期日算不出来的，按平常的日子算也已经过了，结果一样
  async function lateOf(u, eng, rows, today) {
    const tax = rows.length ? mailableOf(eng).filter((x) => x.first) : [];
    let late = false, last = false;
    for (const r of rows) {
      const due = dayMs(r.due), lastDay = windowsOf(tax.find((x) => x.rkey === r.rkey && x.due === r.due) || { due: r.due }).find((w) => w.stage === r.stage).to; // 这一档最后一个还该发的日历日
      if (!(today > lastDay)) continue;
      const it = (await dueItems(u, lastDay + 3 * 60 * 60 * 1000)).find((x) => x.rkey === r.rkey && x.due === r.due); // 那天日本时间中午
      if (!it || (it.once && !(today > due))) continue; // once 的过了当天才算来不及
      late = true;
      if (r.stage === 0 || it.once) last = true; // once 的只有这一封
    }
    return late ? { late, last } : null;
  }

  return { runOnce, prepare, dueItems };
}

// 进程里的定时器（npm start 且 REMINDERS_ENABLED=1）：启动 5 秒后看一次，之后每隔 intervalMin 分钟看一次；日本时间 hour 点之前不跑。
// 轮到的时候还没到点，就另外定一个到点的闹钟：不然间隔很长（例如 1440 分钟）而每次都落在几点之前的话，会一封都发不出去。
// deps：{ now, setTimeout, setInterval }，测试用假的；返回 { tick }。
function startReminderTimer(cfg, run, deps) {
  deps = deps || {};
  const now = deps.now || (() => Date.now()), st = deps.setTimeout || setTimeout, si = deps.setInterval || setInterval;
  // 建过的定时器都记下来，stop() 一起清掉（停机时用）；停了之后 tick 不再跑
  const handles = [], ct = deps.clearTimeout || clearTimeout;
  const unref = (h) => { handles.push(h); if (h && typeof h.unref === 'function') h.unref(); return h; };
  let waiting = false, stopped = false;
  const tick = () => {
    if (stopped) return;
    const t = now();
    if (jstHour(t) < cfg.hour) {
      if (!waiting) { waiting = true; unref(st(() => { waiting = false; tick(); }, jstDayMs(t) + cfg.hour * 60 * 60 * 1000 - (t + 9 * 60 * 60 * 1000) + 1000)); }
      return;
    }
    run();
  };
  unref(st(tick, 5000));
  unref(si(tick, cfg.intervalMin * 60 * 1000));
  return { tick, stop() { stopped = true; handles.forEach((h) => ct(h)); } };
}

module.exports = { createScheduler, startReminderTimer, STAGES, jstHour, itemsOf, mailsOf, mailableOf, windowsOf, rkeyOf, jstDayMs };

// npm run remind：跑一轮，把到时间的邮件发掉，然后退出。给 cron 用；和正在运行的服务器用同一个数据库文件也不会重复发。
if (require.main === module) {
  const { createStore } = require('./store');
  const { createSender, mailConfig } = require('./mailer');
  const { reminderConfig } = require('./server');
  let sender, mc, cfg;
  try { sender = createSender(process.env); mc = mailConfig(process.env, sender); cfg = reminderConfig(process.env, sender); } catch (e) { console.error('提醒邮件没有配置好：' + e.message); process.exit(1); }
  // 库打不开（路径不对、另一个进程占着太久）：说清楚原因后退出，不打印一大段调用栈；cron 下一轮再跑
  let store;
  try { store = createStore(process.env.DB_FILE || path.join(__dirname, '..', 'zairyu.db')); } catch (e) { console.error('提醒邮件：数据库打不开：' + String(e && e.message ? e.message : e).slice(0, 200)); process.exit(1); }
  const sch = createScheduler({ store, appUrl: cfg.appUrl });
  (async () => {
    // PostgreSQL 在第一次用的时候才连：连不上（地址、密码、网络）时在这里说清楚原因后退出，不打印调用栈
    try { await store.ready(); } catch (e) { console.error('提醒邮件：数据库打不开：' + String(e && e.message ? e.message : e).slice(0, 200)); process.exit(1); }
    const r = await sch.runOnce();
    // cron 每小时起一个：真实发信时最多发 50 分钟，没发完的留给每分钟的 npm run jobs 和下一小时
    let d;
    try { d = await deliverOutbox(store, sender, Object.assign({ prepare: (row) => sch.prepare(row) }, mc, sender.dev ? {} : { budgetMs: 50 * 60 * 1000 })); } catch (e) { console.error('提醒邮件：发送时出错：' + String(e && e.message ? e.message : e).slice(0, 200)); process.exit(1); }
    console.log('提醒邮件：看了 ' + r.users + ' 个账号，新排了 ' + r.mails + ' 封（' + r.items + ' 条提醒）；发件箱这一轮发出 ' + d.sent + ' 封，失败 ' + d.failed + ' 封，不用发的 ' + d.dropped + ' 封' + (r.errors ? '；有 ' + r.errors + ' 个账号处理出错' : '') + (r.fallbackPages ? '；有 ' + r.fallbackPages + ' 页没能一次读出来、改成了逐个读（慢）' : ''));
    await store.close(); process.exit(r.errors ? 1 : 0);
  })();
}
