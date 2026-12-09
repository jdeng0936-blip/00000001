// 发件箱和提醒邮件：排信、占一封来发、发出和失败、提醒的开关和退订、提醒的去重账本。
// SQLite 版；PostgreSQL 版是 src/store/pg/mail.js（同样的方法、参数、返回值和错误，并排看）。
// 发件方式在 src/mailer.js；这里只管 outbox 和 reminder_sends 两张表。queueReminderMail 在一个事务里占档、排信、记账。
// 由 src/store.js 的 createSqliteStore 拼进 impl：c 是各块共用的东西（db、now、log、mustUser…，见那里），方法里的 this 是拼好的整个 impl。
// 规则（事务回调必须同步、有名字的方法、按账号写之前 mustUser）见 src/store.js 开头。
const crypto = require('node:crypto');
const { BACKOFF_MIN, CODE_TTL_MS, isoOf, row, lrow, eprow, errow } = require('../../store-common');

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
    // 一批账号建规则引擎要的数据（定时提醒用，src/state.js 的 engineStates）：和逐个调 getUser、listEvents、listDoneLog、listLedger、listExamPlans、listExamResults
    // 得到的一样（每张表一条语句取这一批的，排序和逐个取的一样），只是少了几千次来回。返回和 ids 一样长的数组，账号已经不在的那一项是 null
    reminderStates(ids) {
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
      return asked.map((id) => users.has(id) ? { user: users.get(id), events: events.get(id) || [], doneLog: doneLog.get(id) || [], ledger: ledger.get(id) || [], examPlans: plans.get(id) || [], examResults: results.get(id) || [] } : null);
    },
    // 发提醒邮件要用的收件信息。没开提醒、退信了的返回 null。
    remindTarget(userId) {
      const r = db.prepare('SELECT email, unsub_token FROM user_emails WHERE user_id=? AND remind_opt_in_at IS NOT NULL AND bounced_at IS NULL').get(userId);
      return r ? { email: r.email, unsubToken: r.unsub_token } : null;
    },
    // 占下“这条提醒、这个到期日、这一档”。占到了返回 true（只有这一次会是 true），已经有人占过返回 false。
    claimReminder(userId, rkey, due, stage, status) {
      mustUser(userId);
      return db.prepare('INSERT OR IGNORE INTO reminder_sends (user_id,rkey,due,stage,status,outbox_id,created_at) VALUES (?,?,?,?,?,NULL,?)').run(userId, rkey, due, stage, status, now()).changes === 1;
    },
    // 把刚占下的几条记到同一封邮件名下
    attachReminders(userId, items, outboxId) {
      for (const it of items) db.prepare("UPDATE reminder_sends SET outbox_id=? WHERE user_id=? AND rkey=? AND due=? AND stage=?").run(outboxId, userId, it.rkey, it.due, it.stage);
    },
    // 一封提醒邮件里有哪几条
    remindersOfMail(outboxId) { return db.prepare('SELECT rkey, due, stage FROM reminder_sends WHERE outbox_id=?').all(outboxId); },
    // 账本（测试和排查用）
    listReminderSends(userId) { return db.prepare('SELECT rkey, due, stage, status, outbox_id AS outboxId FROM reminder_sends WHERE user_id=? ORDER BY due, stage DESC, rkey').all(userId); },
    // 用户关掉提醒、退订、换掉或解除邮箱：还在排队的提醒邮件不发了，清掉正文和地址，记为 dropped。
    // 账本里这几条（从没发出去过）直接删掉，不记成 dropped：用户马上又打开提醒的话，这一档还能重新排上，不会白白少一封。
    dropReminderMails(userId, why) {
      for (const r of db.prepare("SELECT id FROM outbox WHERE user_id=? AND kind='reminder' AND status='queued'").all(userId)) {
        db.prepare("DELETE FROM reminder_sends WHERE outbox_id=? AND status='queued'").run(r.id);
        this.dropMail(r.id, why);
      }
    },
    // ---- 发件箱 ----
    enqueueMail(m) {
      mustUser(m.userId);
      const id = crypto.randomUUID();
      db.prepare('INSERT INTO outbox (id,user_id,kind,to_addr,subject,body,headers,status,tries,next_try_at,last_error,created_at,sent_at) VALUES (?,?,?,?,?,?,?,?,0,?,NULL,?,NULL)')
        .run(id, m.userId || null, m.kind, m.to, m.subject, m.body, m.headers ? JSON.stringify(m.headers) : null, 'queued', now(), now());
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
    // 验证码过期以后，还没发出去的验证码邮件不再发：记为 dropped，清掉正文和地址
    dropStaleCodes() {
      db.prepare("UPDATE outbox SET status='dropped', next_try_at=NULL, body='', to_addr='', headers=NULL, last_error='验证码已过期' WHERE kind='code' AND status='queued' AND created_at<=?").run(isoOf(clock() - CODE_TTL_MS));
    },
    // 取出一封到时间该发的邮件（没有就返回 null），并把它的下次重试时间先推后 leaseMs（默认 10 分钟，要比发一封最慢的情况长）。
    // 一封一封地占：占下之后马上就发，所以这一轮发得再久，排在后面的邮件也不会因为“占得太久”被另一个进程再发一遍；
    // 发到一半进程退出的，过了这段时间会再试。
    claimNext(leaseMs) {
      this.dropStaleCodes();
      const t = now(), later = isoOf(clock() + (leaseMs || 10 * 60 * 1000));
      for (;;) {
        const r = db.prepare("SELECT id, user_id AS userId, kind, to_addr AS \"to\", subject, body, headers FROM outbox WHERE status='queued' AND next_try_at<=? ORDER BY next_try_at, created_at, rowid LIMIT 1").get(t);
        if (!r) return null;
        // 别的进程刚好先占了这一封：再取下一封
        if (db.prepare("UPDATE outbox SET next_try_at=? WHERE id=? AND status='queued' AND next_try_at<=?").run(later, r.id, t).changes === 1) return Object.assign(r, { headers: r.headers ? JSON.parse(r.headers) : null });
      }
    },
    // blankCode：真实发信时，验证码邮件发完就把正文和收件地址清掉。发给已换掉的邮箱的最后一封（last）不管哪种发件方式都清。
    markSent(id, blankCode) {
      this.tx(() => {
        const r = db.prepare('SELECT kind FROM outbox WHERE id=?').get(id);
        const blank = r && (r.kind === 'last' || (blankCode && r.kind === 'code'));
        db.prepare("UPDATE outbox SET status='sent', sent_at=?, tries=tries+1, next_try_at=NULL, last_error=NULL" + (blank ? ", body='', to_addr=''" : '') + ' WHERE id=?').run(now(), id);
        db.prepare("UPDATE reminder_sends SET status='sent' WHERE outbox_id=?").run(id);
      });
    },
    // 发之前发现不该发了（已办完、已退订、邮箱换了）：不发，清掉正文和地址，只留一条记录
    dropMail(id, why) {
      db.prepare("UPDATE outbox SET status='dropped', next_try_at=NULL, body='', to_addr='', headers=NULL, last_error=? WHERE id=? AND status='queued'").run(String(why || '').slice(0, 300), id);
      db.prepare("UPDATE reminder_sends SET status='dropped' WHERE outbox_id=? AND status='queued'").run(id);
    },
    // 发之前按最新情况重写了标题和正文
    updateMail(id, m) { db.prepare('UPDATE outbox SET subject=?, body=?, headers=? WHERE id=?').run(m.subject, m.body, m.headers ? JSON.stringify(m.headers) : null, id); },
    // 发送失败：1 分钟、5 分钟、30 分钟、2 小时、12 小时后各重试一次，第 5 次重试还失败就记为 failed，不再发
    // 只改还在排队的（status='queued'）：占的时间过了、另一个进程已经接手发出去（sent）或放弃了的，这边晚到的失败不再把它改回排队，不会多发一遍
    markFailed(id, err) {
      const r = db.prepare('SELECT tries, kind, status FROM outbox WHERE id=?').get(id); if (!r || r.status !== 'queued') return;
      const tries = r.tries + 1, giveUp = tries > BACKOFF_MIN.length;
      db.prepare('UPDATE outbox SET status=?, tries=?, next_try_at=?, last_error=? WHERE id=?').run(giveUp ? 'failed' : 'queued', tries, giveUp ? null : isoOf(clock() + BACKOFF_MIN[tries - 1] * 60 * 1000), String(err).slice(0, 300), id);
      if (giveUp) db.prepare("UPDATE reminder_sends SET status='failed' WHERE outbox_id=?").run(id);
      // 放弃的验证码邮件、发给已换掉的邮箱的最后一封：地址和正文不留
      if (giveUp && (r.kind === 'code' || r.kind === 'last')) db.prepare("UPDATE outbox SET body='', to_addr='', headers=NULL WHERE id=?").run(id);
    },
    // 测试、本地开发和运维排查用。f：{ status, to }
    listOutbox(f) {
      f = f || {};
      return db.prepare('SELECT id, user_id AS userId, kind, to_addr AS "to", subject, body, headers, status, tries, next_try_at AS nextTryAt, last_error AS lastError, created_at AS createdAt, sent_at AS sentAt FROM outbox WHERE kind<>\'pad\' ORDER BY created_at, rowid').all()
        .filter((r) => (!f.status || r.status === f.status) && (!f.to || r.to === f.to)).map((r) => Object.assign(r, { headers: r.headers ? JSON.parse(r.headers) : null }));
    },
    // 一个账号这一轮的期限提醒邮件（一个事务，scheduler.runOnce 用）：再确认一次还开着提醒（刚退订的不发）；每条占下自己的一档，
    // 更早的档记成 skipped（以后也不补发）；新占到的合成一封排进发件箱。items：[{ rkey, due, stage, … }]；stages：全部的档（[7, 1, 0]）；
    // mailFor(新占到的几条, { email, unsubToken }) 返回 { subject, body, headers }。返回排进去的条数（0 表示没排）
    queueReminderMail(userId, items, stages, mailFor) {
      return this.tx(() => {
        const target = this.remindTarget(userId);
        if (!target) return 0;
        const fresh = [];
        for (const it of items) {
          if (this.claimReminder(userId, it.rkey, it.due, it.stage, 'queued')) fresh.push(it);
          for (const s of stages) if (s > it.stage) this.claimReminder(userId, it.rkey, it.due, s, 'skipped');
        }
        if (!fresh.length) return 0;
        const m = mailFor(fresh, target);
        this.attachReminders(userId, fresh, this.enqueueMail({ userId, kind: 'reminder', to: target.email, subject: m.subject, body: m.body, headers: m.headers }));
        return fresh.length;
      });
    },
  };
};
