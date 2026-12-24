// 发件箱和提醒邮件：排信、占一封来发、发出和失败、提醒的开关和退订、提醒的去重账本。
// SQLite 版；PostgreSQL 版是 src/store/pg/mail.js（同样的方法、参数、返回值和错误，并排看）。
// 发件方式在 src/mailer.js；这里只管 outbox、reminder_sends 和 reminder_mutes 三张表。queueReminderMail 在一个事务里占档、排信、记账。
// 由 src/store.js 的 createSqliteStore 拼进 impl：c 是各块共用的东西（db、now、log、mustUser…，见那里），方法里的 this 是拼好的整个 impl。
// 规则（事务回调必须同步、有名字的方法、按账号写之前 mustUser）见 src/store.js 开头。
const crypto = require('node:crypto');
const { retryMs, CODE_TTL_MS, isoOf, row, lrow, eprow, errow, PRIO_SQL, pickAnySql, staleSql, dueSql, mailLane, GATE, gateStep, throttleNext } = require('../../store-common');

const GATE_ROW = 'INSERT OR IGNORE INTO mail_gate (id, next_us, paused_until_us, streak, slow_step_us, slow_at_us, resumed_us) VALUES (1, 0, 0, 0, 0, 0, 0)';

module.exports = function mailArea(c) {
  const { db, clock, now, log, mustUser } = c;
  return {
    // ---- 提醒邮件：开关、退订、去重账本 ----
    // 打开或关掉提醒邮件。没有绑定邮箱时返回 false。
    setRemindOptIn(userId, on) {
      const r = db.prepare('UPDATE user_emails SET remind_opt_in_at=? WHERE user_id=?').run(on ? now() : null, userId);
      if (r.changes !== 1) return false;
      // 关掉时，还在排队的提醒邮件不再发
      if (!on) this.dropReminderMails(userId, '已关闭提醒');
      log(userId, 'email.remind', { on: !!on });
      return true;
    },
    // 凭邮件里的退订令牌关掉提醒，不用登录。令牌不存在、已经关掉的，什么都不改；返回有没有改动（接口不把它告诉对方）。
    unsubscribeByToken(token) {
      const r = typeof token === 'string' && token ? db.prepare('SELECT user_id FROM user_emails WHERE unsub_token=? AND remind_opt_in_at IS NOT NULL').get(token) : null;
      if (!r) return false;
      return this.tx(() => {
        db.prepare('UPDATE user_emails SET remind_opt_in_at=NULL WHERE user_id=?').run(r.user_id);
        this.dropReminderMails(r.user_id, '已退订');
        log(r.user_id, 'email.unsubscribe');
        return true;
      });
    },
    // 定时任务用：同意收提醒、邮箱没有退信的账号
    remindableUsers() { return db.prepare('SELECT user_id FROM user_emails WHERE remind_opt_in_at IS NOT NULL AND bounced_at IS NULL').all().map((r) => r.user_id); },
    // 同上，一页一页地取（定时提醒用；100 万用户时开着提醒的约 40 万个，不一次全读进内存）：账号编号大于 after 的前 limit 个，按编号排。
    // 下一页从这一页最后一个编号接着取；返回空数组就是取完了。按编号（主键）翻页，中途有人开关提醒、删号也不会漏掉或重复别的账号
    remindablePage(after, limit) {
      return db.prepare('SELECT user_id FROM user_emails WHERE remind_opt_in_at IS NOT NULL AND bounced_at IS NULL AND user_id>? ORDER BY user_id LIMIT ?').all(String(after || ''), Math.max(1, Math.min(5000, limit | 0))).map((r) => r.user_id);
    },
    // 一批账号建规则引擎要的数据（定时提醒用，src/state.js 的 engineStates）：和逐个调 getUser、listEvents、listDoneLog、listLedger、listExamPlans、listExamResults、listReminderMutes
    // 得到的一样（每张表一条语句取这一批的，排序和逐个取的一样），只是少了几千次来回。返回和 ids 一样长的数组，账号已经不在的那一项是 null。
    // 另带 sends：提醒的账本里到期日在 from（YYYY-MM-DD）以后的几行，给 runOnce 跳过已经占过的（src/scheduler.js 的 unclaimed）
    reminderStates(ids, from) {
      const asked = ids.map(String);
      ids = [...new Set(asked)];
      const arg = JSON.stringify(ids);
      const IN = 'user_id IN (SELECT value FROM json_each(?))';
      const by = (rows, map) => { const m = new Map(); for (const r of rows) { const k = r.user_id; if (!m.has(k)) m.set(k, []); m.get(k).push(map(r)); } return m; };
      // 去掉 user_id 列（逐个读时没有这一列）；node:sqlite 的行是没有原型的对象，这里也一样
      const strip = ({ user_id, ...r }) => Object.assign(Object.create(null), r);
      const users = new Map(db.prepare('SELECT * FROM users WHERE id IN (SELECT value FROM json_each(?))').all(arg).map((u) => [u.id, row(u)]));
      const events = by(db.prepare('SELECT user_id, id, type, date, note, done_on AS doneOn FROM events WHERE ' + IN + ' ORDER BY user_id, date, rowid').all(arg), strip);
      const doneLog = by(db.prepare('SELECT user_id, node_id AS nodeId, done_on AS doneOn, due_on AS dueOn FROM done_log WHERE ' + IN + ' ORDER BY user_id, node_id').all(arg), strip);
      const ledger = by(db.prepare('SELECT * FROM ledger_items WHERE ' + IN + ' ORDER BY user_id, kind, period').all(arg), lrow);
      const plans = by(db.prepare('SELECT * FROM exam_plans WHERE ' + IN + ' ORDER BY user_id, created_at, id').all(arg), eprow);
      const results = by(db.prepare('SELECT * FROM exam_results WHERE ' + IN + ' ORDER BY user_id, COALESCE(taken_on, substr(created_at,1,10)), created_at, rowid').all(arg), errow);
      const mutes = by(db.prepare('SELECT user_id, topic, due FROM reminder_mutes WHERE ' + IN + ' ORDER BY user_id, due, topic').all(arg), strip);
      const sends = by(db.prepare('SELECT user_id, rkey, due, stage, status FROM reminder_sends WHERE ' + IN + ' AND due>=? ORDER BY user_id, rkey, due, stage').all(arg, String(from || '')), strip);
      return asked.map((id) => users.has(id) ? { user: users.get(id), events: events.get(id) || [], doneLog: doneLog.get(id) || [], ledger: ledger.get(id) || [], examPlans: plans.get(id) || [], examResults: results.get(id) || [], mutes: mutes.get(id) || [], sends: sends.get(id) || [] } : null);
    },
    // 发提醒邮件要用的收件信息。没开提醒、退信了的返回 null。
    remindTarget(userId) {
      const r = db.prepare('SELECT email, unsub_token FROM user_emails WHERE user_id=? AND remind_opt_in_at IS NOT NULL AND bounced_at IS NULL').get(userId);
      return r ? { email: r.email, unsubToken: r.unsub_token } : null;
    },
    // 占下“这条提醒、这个到期日、这一档”。占到了返回 true（只有这一次会是 true），已经有人占过返回 false。
    // again：占过、但那一封作废了（dropped：从没发出去过）的，接过来重新排。每年的几件用：排着的时候标了 4-5 完成、又取消的，年末调整没有下一封来补
    claimReminder(userId, rkey, due, stage, status, again) {
      mustUser(userId);
      if (db.prepare('INSERT OR IGNORE INTO reminder_sends (user_id,rkey,due,stage,status,outbox_id,created_at) VALUES (?,?,?,?,?,NULL,?)').run(userId, rkey, due, stage, status, now()).changes === 1) return true;
      return !!again && db.prepare("UPDATE reminder_sends SET status=?, outbox_id=NULL, created_at=? WHERE user_id=? AND rkey=? AND due=? AND stage=? AND status='dropped'").run(status, now(), userId, rkey, due, stage).changes === 1;
    },
    // 把刚占下的几条记到同一封邮件名下
    attachReminders(userId, items, outboxId) {
      for (const it of items) db.prepare("UPDATE reminder_sends SET outbox_id=? WHERE user_id=? AND rkey=? AND due=? AND stage=?").run(outboxId, userId, it.rkey, it.due, it.stage);
    },
    // 一封提醒邮件里有哪几条
    remindersOfMail(outboxId) { return db.prepare('SELECT rkey, due, stage FROM reminder_sends WHERE outbox_id=?').all(outboxId); },
    // 这一封最后没有写进去的几条（发之前重看时已经办完、改了日期、到了下一档；scheduler.prepare 的 left）：markSent 和放弃时的 markFailed 先从这一封名下拿掉，
    // 记成 dropped（没发出去过），不跟着记成发过
    detachReminders(outboxId, rows) {
      for (const r of rows) db.prepare("UPDATE reminder_sends SET status='dropped', outbox_id=NULL WHERE outbox_id=? AND rkey=? AND due=? AND stage=? AND status='queued'").run(outboxId, r.rkey, r.due, r.stage);
    },
    // 账本（测试和排查用）
    listReminderSends(userId) { return db.prepare('SELECT rkey, due, stage, status, outbox_id AS outboxId FROM reminder_sends WHERE user_id=? ORDER BY due, stage DESC, rkey').all(userId); },
    // 用户关掉提醒、退订、换掉或解除邮箱：还在排队的提醒邮件不发了，清掉正文和地址，记为 dropped。
    // 账本里这几条（从没发出去过）直接删掉，不记成 dropped：用户马上又打开提醒的话，这一档还能重新排上，不会白白少一封。
    dropReminderMails(userId, why) {
      for (const r of db.prepare("SELECT id FROM outbox WHERE user_id=? AND kind='reminder' AND status NOT IN ('sent','failed','dropped')").all(userId)) {
        db.prepare("DELETE FROM reminder_sends WHERE outbox_id=? AND status='queued'").run(r.id);
        this.dropMail(r.id, why);
      }
    },
    // ---- “今年不用，别再提醒这件事”（reminder_mutes） ----
    // 一行只管一件事（topic）的一次（due，到期日）；引擎的 reminders() 里就没有这一条了（src/state.js 读进去）
    listReminderMutes(userId) { return db.prepare('SELECT topic, due FROM reminder_mutes WHERE user_id=? ORDER BY due, topic').all(userId); },
    // 说“不用了”（on 为真）或改回来。m：{ topic, due, rkey（这条提醒在账本里的编号，src/scheduler.js 的 rkeyOf） }。返回有没有改动。
    // 说“不用了”时，已经排着、还没发出去的邮件里有这一条的：只有这一条的整封作废；还有别的事的留着，发之前会按最新情况重写（scheduler.prepare）。
    // 手上正占着它、可能已经写好了正文的那个进程：把“占到什么时候”往后挪 1 毫秒，它发之前最后看一眼（mailCheck）就知道不是原来那一封了，不发；
    // 占的时间过了（最多 10 分钟）再由下一轮重写了发。不直接放回去：对方正好已经在发的话，马上被别人占到会发两遍。
    // 账本里没发出去的几行删掉（和 dropReminderMails 一样）：改回来以后，这一档还能重新排上。
    setReminderMute(userId, m, on) {
      return this.tx(() => {
        mustUser(userId);
        const key = [userId, m.topic, m.due];
        const n = on ? db.prepare('INSERT OR IGNORE INTO reminder_mutes (user_id,topic,due,created_at) VALUES (?,?,?,?)').run(...key, now()).changes
          : db.prepare('DELETE FROM reminder_mutes WHERE user_id=? AND topic=? AND due=?').run(...key).changes;
        if (n !== 1) return false;
        const it = [userId, m.rkey, m.due];
        if (on) {
          for (const r of db.prepare("SELECT o.id, o.next_try_at FROM outbox o WHERE o.status='queued' AND o.id IN (SELECT outbox_id FROM reminder_sends WHERE user_id=? AND rkey=? AND due=? AND status='queued')").all(...it)) {
            db.prepare("DELETE FROM reminder_sends WHERE user_id=? AND rkey=? AND due=? AND outbox_id=? AND status='queued'").run(...it, r.id);
            if (!db.prepare('SELECT 1 FROM reminder_sends WHERE outbox_id=? LIMIT 1').get(r.id)) this.dropMail(r.id, '用户说今年不用提醒');
            else db.prepare('UPDATE outbox SET next_try_at=? WHERE id=?').run(isoOf(Date.parse(r.next_try_at) + 1), r.id);
          }
        } else db.prepare("DELETE FROM reminder_sends WHERE user_id=? AND rkey=? AND due=? AND status='dropped'").run(...it);
        log(userId, 'remind.mute', { on: !!on });
        return true;
      });
    },
    // 同上，凭邮件里的退订令牌，不用登录。令牌不存在的什么都不改；返回有没有改动（接口不把它告诉对方）。关掉了邮件提醒的也照样记（页面上的提醒也用它）
    // rulesOf(账号)：说“不用了”的次数限制（hit 的 rules）；查到是哪个账号以后才数，乱写的令牌不会在限流表里写行。满了就不改。已经说过的再点不算一次
    setReminderMuteByToken(token, m, on, rulesOf) {
      return this.tx(() => {
        const r = typeof token === 'string' && token ? db.prepare('SELECT user_id FROM user_emails WHERE unsub_token=?').get(token) : null;
        if (!r) return false;
        if (on && rulesOf && (db.prepare('SELECT 1 FROM reminder_mutes WHERE user_id=? AND topic=? AND due=?').get(r.user_id, m.topic, m.due) || this.hit(rulesOf(r.user_id)))) return false;
        return this.setReminderMute(r.user_id, m, on);
      });
    },
    // ---- 发件箱 ----
    // m.prio：先后（src/store-common.js 的 PRIO）；不给就空着，按 kind 算（验证码、账号安全的通知最先）。m.aheadMs：在这一档里往前排（next_try_at 写早这么多毫秒，store-common 的 mailLane）
    enqueueMail(m) {
      mustUser(m.userId);
      const id = crypto.randomUUID();
      db.prepare('INSERT INTO outbox (id,user_id,kind,to_addr,subject,body,headers,status,tries,next_try_at,last_error,created_at,sent_at,prio) VALUES (?,?,?,?,?,?,?,?,0,?,NULL,?,NULL,?)')
        .run(id, m.userId || null, m.kind, m.to, m.subject, m.body, m.headers ? JSON.stringify(m.headers) : null, 'queued', m.aheadMs ? isoOf(clock() - m.aheadMs) : now(), now(), m.prio == null ? null : m.prio);
      return id;
    },
    // 不是邮件的占位行。找回账号时邮箱没绑定过就不发邮件，但发邮件那一步要写几次库、会占住进程几毫秒，
    // 外面的人紧跟着再发一个请求就能量出来“这个邮箱绑定过”。所以没绑定过时也排一行占位，发送那一步对它做同样多的读写，然后删掉。
    enqueuePad() {
      const id = crypto.randomUUID();
      db.prepare('INSERT INTO outbox (id,user_id,kind,to_addr,subject,body,headers,status,tries,next_try_at,last_error,created_at,sent_at) VALUES (?,?,?,?,?,?,?,?,0,?,NULL,?,NULL)')
        .run(id, null, 'pad', '', '', '', null, 'queued', now(), now());
      return id;
    },
    finishPad(id) {
      this.tx(() => {
        db.prepare('SELECT kind FROM outbox WHERE id=?').get(id);
        db.prepare("DELETE FROM outbox WHERE id=? AND kind='pad'").run(id);
        db.prepare("UPDATE reminder_sends SET status='sent' WHERE outbox_id=?").run(id);
      });
    },
    // 验证码过期以后，还没发出去的验证码邮件不再发：记为 dropped，清掉正文和地址。代替验证码的占位行到了同样的时间也不再排（直接删掉），两种一样对待。
    dropStaleCodes() {
      const cut = isoOf(clock() - CODE_TTL_MS), stale = ' WHERE ' + staleSql('?');
      db.prepare("UPDATE outbox SET status='dropped', next_try_at=NULL, body='', to_addr='', headers=NULL, last_error='验证码已过期'" + stale + " AND kind='code'").run(cut);
      db.prepare('DELETE FROM outbox' + stale + " AND kind='pad'").run(cut);
    },
    // 取出一封到时间该发的邮件（没有就返回 null），并把它的下次重试时间先推后 leaseMs（默认 10 分钟，要比发一封最慢的情况长）。
    // 先后：先按 prio 那一档（src/store-common.js 的 PRIO），同一档里按到时间的先后。maxPrio：只取到这一档为止（网页进程只发最急的一档）。
    // 一封一封地占：占下之后马上就发，所以这一轮发得再久，排在后面的邮件也不会因为“占得太久”被另一个进程再发一遍；
    // 发到一半进程退出的，过了这段时间会再试。返回里的 lease 是推后到的时间：没发就要还回去时凭它（releaseMail）；was 是占之前的 next_try_at。
    claimNext(leaseMs, maxPrio) {
      this.dropStaleCodes();
      const t = now(), later = isoOf(clock() + (leaseMs || 10 * 60 * 1000));
      // 每一档一个子查询，前一档有就不看后面的（COALESCE 从左到右，找到就停）：每档都是在 outbox_lane 上取第一行，积压多少封都一样快
      const pick = 'SELECT id, user_id AS userId, kind, to_addr AS "to", subject, body, headers, created_at AS createdAt, ' + PRIO_SQL + ' AS prio, next_try_at AS was FROM outbox WHERE id=' + pickAnySql(maxPrio, '?1', 'rowid');
      for (;;) {
        const r = db.prepare(pick).get(t);
        if (!r) return null;
        // 别的进程刚好先占了这一封：再取下一封
        if (db.prepare("UPDATE outbox SET next_try_at=? WHERE id=? AND status='queued' AND next_try_at<=?").run(later, r.id, t).changes === 1) return Object.assign(r, { headers: r.headers ? JSON.parse(r.headers) : null, lease: later });
      }
    },
    // 占下了但没有发（停机、这一轮到时间了、对方限流）：还回去，不算试过一次。只还自己占的（lease 是 claimNext 返回的）：占的时间过了、别人已经接手的不动。
    // o.afterMs：过这么久再发（对方限流时）；o.at：放回占之前的时间（claimNext 的 was），在这一档里还是原来的位置（往前排过的也是，store-common 的 mailLane）；都不给就按排进来的时间。o.why：记下原因
    releaseMail(id, lease, o) {
      const at = o && o.afterMs != null ? isoOf(clock() + o.afterMs) : (o && o.at) || null;
      return db.prepare("UPDATE outbox SET next_try_at=COALESCE(?, created_at), last_error=COALESCE(?, last_error) WHERE id=? AND status='queued' AND next_try_at=?").run(at, o && o.why ? String(o.why).slice(0, 300) : null, id, lease).changes === 1;
    },
    // ---- 发信的闸（mail_gate，src/store-common.js 的 GATE）：所有进程共用的每秒封数上限和限流后的暂停 ----
    // 排一个时刻。o：{ ratePerSec（0 是不限）, urgent（最急的一档：可以一直往后排）, probeMs（去试的那一封最多给多久，不给或比 GATE.probeMs 短就用它） }。
    // 返回 { ok: true, waitMs（过这么久再发）, probe（暂停以后去试的那一封）, token（去试的凭据，结果出来时交给 mailProbeDone、mailThrottled） }
    // 或 { ok: false, waitMs（过这么久再来问）, paused（是因为暂停）, streak }
    takeMailSlot(o) {
      return this.tx(() => {
        db.prepare(GATE_ROW).run();
        const g = db.prepare('SELECT * FROM mail_gate WHERE id=1').get(), us = Math.round(clock() * 1000), sane = us + GATE.sanityMs * 1000;
        if (g.paused_until_us > us && g.paused_until_us <= sane) return { ok: false, waitMs: Math.ceil((g.paused_until_us - us) / 1000), paused: true, streak: g.streak };
        const next = g.next_us > sane ? us : g.next_us, step = gateStep(o.ratePerSec > 0 ? Math.round(1e6 / o.ratePerSec) : 0, g, us);
        if (step && !o.urgent && next > us + GATE.lookaheadMs * 1000) return { ok: false, waitMs: Math.ceil((next - us) / 1000) - GATE.lookaheadMs, paused: false, streak: g.streak };
        const slot = step ? Math.max(next, us) : us, probe = g.streak > 0, until = probe ? us + Math.max(GATE.probeMs, o.probeMs || 0) * 1000 : g.paused_until_us;
        if (step || probe) db.prepare('UPDATE mail_gate SET next_us=?, paused_until_us=? WHERE id=1').run(step ? slot + step : g.next_us, until);
        return { ok: true, waitMs: (slot - us) / 1000, probe, token: probe ? until : 0 };
      });
    },
    // 等到了时刻、马上要发之前最后看一眼（等的时候可能有人退订、删号，或者又开始停了）。返回：
    // mine：这一封还在、还在排队、还是我占的（lease 是 claimNext 返回的）；paused：这会儿不能发（在停着；去试的那一封看是不是还轮到它，token 是排时刻时给的）
    mailCheck(id, lease, token) {
      const mine = !!db.prepare("SELECT 1 FROM outbox WHERE id=? AND status='queued' AND next_try_at=?").get(id, lease);
      const g = db.prepare('SELECT paused_until_us AS until FROM mail_gate WHERE id=1').get(), until = g ? g.until : 0, us = Math.round(clock() * 1000);
      return { mine, paused: token ? until !== token : until > us && until <= us + GATE.sanityMs * 1000 };
    },
    // 对方说太快了：全部进程一起停（规则见 src/store-common.js 的 throttleNext）。
    // o：{ id（哪一封，可以不给）, retryAfterMs, token（这一封是暂停以后去试的那一封时给）, ratePerSec（设的上限） }。
    // 返回 { own: true }：只是这一封的事，没有停，按普通的失败算；
    // 或 { own: false, pauseMs（从现在起还要停多久）, retryMs（这一封过多久再发）, streak, counted, ratePerSec（降到每秒几封） }，
    // counted 为 false：已经在停着了（同时发出去的几封一起被限），只算一次
    mailThrottled(o) {
      return this.tx(() => {
        db.prepare(GATE_ROW).run();
        const g = db.prepare('SELECT * FROM mail_gate WHERE id=1').get(), us = Math.round(clock() * 1000);
        const m = o.id ? db.prepare('SELECT limited_us FROM outbox WHERE id=?').get(o.id) : null;
        const x = throttleNext(g, us, Object.assign({}, o, { limitedUs: m && m.limited_us }));
        if (x.own) return { own: true };
        db.prepare('UPDATE mail_gate SET streak=?, paused_until_us=?, slow_step_us=?, slow_at_us=? WHERE id=1').run(x.streak, x.until, x.slowStep, x.slowAt);
        if (o.id) db.prepare('UPDATE outbox SET limited_us=? WHERE id=?').run(us, o.id);
        return { own: false, pauseMs: x.pauseMs, retryMs: x.retryMs, streak: x.streak, counted: x.counted, ratePerSec: x.ratePerSec };
      });
    },
    // 去试的那一封有结果了。sent 为真：对方没有再说太快，放开；为假：没有真的去试（占位行、停机、不用发了），让下一封去试。
    // 只动它自己那一次（token 对得上）：这期间别的信带回来更长的暂停，或者已经换了一封去试，就不动
    mailProbeDone(sent, token) {
      const us = Math.round(clock() * 1000);
      if (sent) db.prepare('UPDATE mail_gate SET paused_until_us=0, streak=0, resumed_us=? WHERE id=1 AND streak>0 AND paused_until_us=?').run(us, token);
      else db.prepare('UPDATE mail_gate SET paused_until_us=0 WHERE id=1 AND streak>0 AND paused_until_us=?').run(token);
    },
    // blankCode：真实发信时，验证码邮件发完就把正文和收件地址清掉。发给已换掉的邮箱的最后一封（last）不管哪种发件方式都清。
    markSent(id, blankCode, left) {
      this.tx(() => {
        const r = db.prepare('SELECT kind FROM outbox WHERE id=?').get(id);
        const blank = r && (r.kind === 'last' || (blankCode && r.kind === 'code'));
        db.prepare("UPDATE outbox SET status='sent', sent_at=?, tries=tries+1, next_try_at=NULL, last_error=NULL" + (blank ? ", body='', to_addr=''" : '') + ' WHERE id=?').run(now(), id);
        if (left) this.detachReminders(id, left);
        db.prepare("UPDATE reminder_sends SET status='sent' WHERE outbox_id=?").run(id);
      });
    },
    // 发之前发现不该发了（已办完、已退订、邮箱换了）：不发，清掉正文和地址，只留一条记录
    dropMail(id, why) {
      db.prepare("UPDATE outbox SET status='dropped', next_try_at=NULL, body='', to_addr='', headers=NULL, last_error=? WHERE id=? AND status='queued'").run(String(why || '').slice(0, 300), id);
      db.prepare("UPDATE reminder_sends SET status='dropped' WHERE outbox_id=? AND status='queued'").run(id);
    },
    // 发之前按最新情况重写了标题和正文
    // 正写着正文的时候被作废了的（退订、说今年不用），不把正文写回去
    updateMail(id, m) { db.prepare("UPDATE outbox SET subject=?, body=?, headers=? WHERE id=? AND status='queued'").run(m.subject, m.body, m.headers ? JSON.stringify(m.headers) : null, id); },
    // 发送失败：1 分钟、5 分钟、30 分钟、2 小时、12 小时后各重试一次，第 5 次重试还失败就记为 failed，不再发
    // 只改还在排队的（status='queued'）：占的时间过了、另一个进程已经接手发出去（sent）或放弃了的，这边晚到的失败不再把它改回排队，不会多发一遍
    // opt.keepUntil（毫秒）：没有下一封来补的（只发一封的年末调整、住民税）、离下一封还有几天到几周的（确定申告的第一封到 3 月 7 日、第二封到 3 月 14 日为止）重试用完了也不放弃，每 12 小时再试，最后半天越试越密，一直试到那一刻之前 2 小时以内才记为 failed；opt.rejected：对方不收这个地址，最后半天不加试（store-common 的 retryMs）
    markFailed(id, err, opt) {
      const r = db.prepare('SELECT tries, kind, status FROM outbox WHERE id=?').get(id); if (!r || r.status !== 'queued') return;
      const tries = r.tries + 1, wait = retryMs(tries, clock(), opt), giveUp = wait == null;
      db.prepare('UPDATE outbox SET status=?, tries=?, next_try_at=?, last_error=? WHERE id=?').run(giveUp ? 'failed' : 'queued', tries, giveUp ? null : isoOf(clock() + wait), String(err).slice(0, 300), id);
      if (giveUp && opt && opt.left) this.detachReminders(id, opt.left);
      if (giveUp) db.prepare("UPDATE reminder_sends SET status='failed' WHERE outbox_id=?").run(id);
      // 放弃的验证码邮件、发给已换掉的邮箱的最后一封：地址和正文不留
      if (giveUp && (r.kind === 'code' || r.kind === 'last')) db.prepare("UPDATE outbox SET body='', to_addr='', headers=NULL WHERE id=?").run(id);
    },
    // 今天、明天到期的提醒还排着几封（过了半夜就不发了）
    mailDueBacklog() { return db.prepare('SELECT COUNT(*) AS n FROM outbox WHERE ' + dueSql).get().n; },
    // 测试、本地开发和运维排查用。f：{ status, to }
    listOutbox(f) {
      f = f || {};
      return db.prepare('SELECT id, user_id AS userId, kind, to_addr AS "to", subject, body, headers, status, tries, next_try_at AS nextTryAt, last_error AS lastError, created_at AS createdAt, sent_at AS sentAt, ' + PRIO_SQL + ' AS prio FROM outbox WHERE kind<>\'pad\' ORDER BY created_at, rowid').all()
        .filter((r) => (!f.status || r.status === f.status) && (!f.to || r.to === f.to)).map((r) => Object.assign(r, { headers: r.headers ? JSON.parse(r.headers) : null }));
    },
    // 一个账号这一轮的期限提醒邮件（一个事务，scheduler.runOnce 用）：再确认一次还开着提醒（刚退订的不发）；每条占下自己的一档，
    // 更早的档记成 skipped（以后也不补发）；新占到的合成一封排进发件箱。items：[{ rkey, due, stage, daysLeft, dl, early, … }]（这一封的先后按最急的那一条，mailLane）；stages：全部的档（[7, 1, 0]）；
    // mailFor(新占到的几条, { email, unsubToken }) 返回 { subject, body, headers }。返回排进去的条数（0 表示没排）
    queueReminderMail(userId, items, stages, mailFor) {
      return this.tx(() => {
        const target = this.remindTarget(userId);
        if (!target) return 0;
        const fresh = [];
        for (const it of items) {
          if (this.claimReminder(userId, it.rkey, it.due, it.stage, 'queued', it.again)) fresh.push(it);
          for (const s of stages) if (s > it.stage) this.claimReminder(userId, it.rkey, it.due, s, 'skipped');
        }
        if (!fresh.length) return 0;
        const m = mailFor(fresh, target);
        this.attachReminders(userId, fresh, this.enqueueMail({ userId, kind: 'reminder', to: target.email, subject: m.subject, body: m.body, headers: m.headers, ...mailLane(fresh) }));
        return fresh.length;
      });
    },
  };
};
