// 发件箱和提醒邮件：排信、占一封来发、发出和失败、提醒的开关和退订、提醒的去重账本。
// PostgreSQL 版；SQLite 版是 src/store/sqlite/mail.js（同样的方法、参数、返回值和错误，并排看）。
// 先查再写的办法（编号见 src/store-pg.js 开头）：
//   - claimNext（发件箱一封一封地占）：一条 UPDATE … WHERE id=(SELECT … FOR UPDATE SKIP LOCKED) RETURNING，几个进程同时发不会占到同一封。
//     “至少发一次”：占的时间过了还没 markSent 的会被别人接手再发；markFailed 只改还在排队的（① FOR UPDATE 后看 status），
//     晚到的失败不把别人已经发出的改回排队；重发的同一封带同样的编号（src/mailer.js：Message-ID、Idempotency-Key）。
//   - queueReminderMail：① user_emails 那一行 FOR SHARE（刚退订的不发）+ ③ claimReminder（同一档只排一封）。
//   - claimReminder：③ ON CONFLICT DO NOTHING + rowCount。
//   - setRemindOptIn：② 本来就是一条条件 UPDATE。unsubscribeByToken：① 在一个事务里先锁再改。
//   - remindablePage、reminderStates（定时提醒按页读）：只读，不先查再写；同时有人改的话读到的是改之前或之后的，和逐个读一样（真正排信时 queueReminderMail 再在事务里确认）。
// 由 src/store-pg.js 的 ops 拼进 o：c 是各块共用的东西（q、one、all、run、o…，见那里）；o 是拼好的整套方法，o.tx(async (t) => …) 的 t 是绑在事务那个连接上的一套。
// 连接、事务和重试的规则见 src/store-pg.js 开头。
const crypto = require('node:crypto');
const { BACKOFF_MIN, CODE_TTL_MS, isoOf, row, lrow, eprow, errow } = require('../../store-common');

module.exports = function mailArea(c) {
  const { o, q, one, all, run, clock, now, insertOutbox } = c;
  return {
    // ---- 提醒邮件：开关、退订、去重账本 ----
    async setRemindOptIn(userId, on) {
      return o.tx(async (t) => {
        if ((await t._run('UPDATE user_emails SET remind_opt_in_at=$1 WHERE user_id=$2', [on ? now() : null, userId])) !== 1) return false;
        if (!on) await t.dropReminderMails(userId, '已关闭提醒');
        await t._log(userId, 'email.remind', { on: !!on });
        return true;
      });
    },
    async unsubscribeByToken(token) {
      if (!(typeof token === 'string' && token)) return false;
      return o.tx(async (t) => {
        const r = await t._one('SELECT user_id FROM user_emails WHERE unsub_token=$1 AND remind_opt_in_at IS NOT NULL FOR UPDATE', [token]);
        if (!r) return false;
        await t._q('UPDATE user_emails SET remind_opt_in_at=NULL WHERE user_id=$1', [r.user_id]);
        await t.dropReminderMails(r.user_id, '已退订');
        await t._log(r.user_id, 'email.unsubscribe');
        return true;
      });
    },
    async remindableUsers() { return (await all('SELECT user_id FROM user_emails WHERE remind_opt_in_at IS NOT NULL AND bounced_at IS NULL ORDER BY seq')).map((r) => r.user_id); },
    async remindablePage(after, limit) {
      return (await all('SELECT user_id FROM user_emails WHERE remind_opt_in_at IS NOT NULL AND bounced_at IS NULL AND user_id>$1 ORDER BY user_id LIMIT $2', [String(after || ''), Math.max(1, Math.min(5000, limit | 0))])).map((r) => r.user_id);
    },
    // 一批账号建规则引擎要的数据：每张表一条 = ANY($1) 的语句（排序和逐个取的一样，seq 对应 SQLite 的 rowid），不在一个事务里（和逐个取一样，各读各的）
    async reminderStates(ids) {
      const asked = ids.map(String);
      ids = [...new Set(asked)];
      const by = (rows, map) => { const m = new Map(); for (const r of rows) { const k = r.user_id; if (!m.has(k)) m.set(k, []); m.get(k).push(map(r)); } return m; };
      const strip = ({ user_id, ...r }) => r;
      const [u, ev, dl, lg, ep, er] = await Promise.all([
        all('SELECT * FROM users WHERE id = ANY($1::text[])', [ids]),
        all('SELECT user_id, id, type, date, note, done_on AS "doneOn" FROM events WHERE user_id = ANY($1::text[]) ORDER BY user_id, date, seq', [ids]),
        all('SELECT user_id, node_id AS "nodeId", done_on AS "doneOn", due_on AS "dueOn" FROM done_log WHERE user_id = ANY($1::text[]) ORDER BY user_id, node_id', [ids]),
        all('SELECT * FROM ledger_items WHERE user_id = ANY($1::text[]) ORDER BY user_id, kind, period', [ids]),
        all('SELECT * FROM exam_plans WHERE user_id = ANY($1::text[]) ORDER BY user_id, created_at, id', [ids]),
        all('SELECT * FROM exam_results WHERE user_id = ANY($1::text[]) ORDER BY user_id, COALESCE(taken_on, substr(created_at,1,10)), created_at, seq', [ids])
      ]);
      const users = new Map(u.map((x) => [x.id, row(x)]));
      const events = by(ev, strip), doneLog = by(dl, strip), ledger = by(lg, lrow), plans = by(ep, eprow), results = by(er, errow);
      return asked.map((id) => users.has(id) ? { user: users.get(id), events: events.get(id) || [], doneLog: doneLog.get(id) || [], ledger: ledger.get(id) || [], examPlans: plans.get(id) || [], examResults: results.get(id) || [] } : null);
    },
    async remindTarget(userId) {
      const r = await one('SELECT email, unsub_token FROM user_emails WHERE user_id=$1 AND remind_opt_in_at IS NOT NULL AND bounced_at IS NULL', [userId]);
      return r ? { email: r.email, unsubToken: r.unsub_token } : null;
    },
    async claimReminder(userId, rkey, due, stage, status) {
      return (await run('INSERT INTO reminder_sends (user_id,rkey,due,stage,status,outbox_id,created_at) VALUES ($1,$2,$3,$4,$5,NULL,$6) ON CONFLICT DO NOTHING', [userId, rkey, due, stage, status, now()])) === 1;
    },
    async attachReminders(userId, items, outboxId) {
      for (const it of items) await q('UPDATE reminder_sends SET outbox_id=$1 WHERE user_id=$2 AND rkey=$3 AND due=$4 AND stage=$5', [outboxId, userId, it.rkey, it.due, it.stage]);
    },
    async remindersOfMail(outboxId) { return all('SELECT rkey, due, stage FROM reminder_sends WHERE outbox_id=$1 ORDER BY seq', [outboxId]); },
    async listReminderSends(userId) { return all('SELECT rkey, due, stage, status, outbox_id AS "outboxId" FROM reminder_sends WHERE user_id=$1 ORDER BY due, stage DESC, rkey', [userId]); },
    async dropReminderMails(userId, why) {
      for (const r of await all("SELECT id FROM outbox WHERE user_id=$1 AND kind='reminder' AND status='queued' ORDER BY seq", [userId])) {
        await q("DELETE FROM reminder_sends WHERE outbox_id=$1 AND status='queued'", [r.id]);
        await o.dropMail(r.id, why);
      }
    },
    // ---- 发件箱 ----
    async enqueueMail(m) {
      const id = crypto.randomUUID();
      await insertOutbox(id, m.userId || null, m.kind, m.to, m.subject, m.body, m.headers ? JSON.stringify(m.headers) : null, now());
      return id;
    },
    async enqueuePad() {
      const id = crypto.randomUUID();
      await insertOutbox(id, null, 'pad', '', '', '', null, now());
      return id;
    },
    async finishPad(id) {
      await o.tx(async (t) => {
        await t._one('SELECT kind FROM outbox WHERE id=$1', [id]);
        await t._q("DELETE FROM outbox WHERE id=$1 AND kind='pad'", [id]);
        await t._q("UPDATE reminder_sends SET status='sent' WHERE outbox_id=$1", [id]);
      });
    },
    async dropStaleCodes() {
      await q("UPDATE outbox SET status='dropped', next_try_at=NULL, body='', to_addr='', headers=NULL, last_error='验证码已过期' WHERE kind='code' AND status='queued' AND created_at<=$1", [isoOf(clock() - CODE_TTL_MS)]);
    },
    // 取出一封到时间该发的邮件并把下次重试时间推后 leaseMs。一条语句占下：别的进程正锁着的跳过（SKIP LOCKED），不会两个进程占到同一封
    async claimNext(leaseMs) {
      await o.dropStaleCodes();
      const ts = now(), later = isoOf(clock() + (leaseMs || 10 * 60 * 1000));
      const r = await one("UPDATE outbox o SET next_try_at=$2 WHERE o.id=(SELECT id FROM outbox WHERE status='queued' AND next_try_at<=$1 ORDER BY next_try_at, created_at, seq LIMIT 1 FOR UPDATE SKIP LOCKED) AND o.status='queued' AND o.next_try_at<=$1 " +
        'RETURNING o.id, o.user_id AS "userId", o.kind, o.to_addr AS "to", o.subject, o.body, o.headers', [ts, later]);
      return r ? Object.assign(r, { headers: r.headers ? JSON.parse(r.headers) : null }) : null;
    },
    async markSent(id, blankCode) {
      await o.tx(async (t) => {
        const r = await t._one('SELECT kind FROM outbox WHERE id=$1 FOR UPDATE', [id]);
        const blank = r && (r.kind === 'last' || (blankCode && r.kind === 'code'));
        await t._q("UPDATE outbox SET status='sent', sent_at=$1, tries=tries+1, next_try_at=NULL, last_error=NULL" + (blank ? ", body='', to_addr=''" : '') + ' WHERE id=$2', [now(), id]);
        await t._q("UPDATE reminder_sends SET status='sent' WHERE outbox_id=$1", [id]);
      });
    },
    async dropMail(id, why) {
      await o.tx(async (t) => {
        await t._q("UPDATE outbox SET status='dropped', next_try_at=NULL, body='', to_addr='', headers=NULL, last_error=$1 WHERE id=$2 AND status='queued'", [String(why || '').slice(0, 300), id]);
        await t._q("UPDATE reminder_sends SET status='dropped' WHERE outbox_id=$1 AND status='queued'", [id]);
      });
    },
    async updateMail(id, m) { await q('UPDATE outbox SET subject=$1, body=$2, headers=$3 WHERE id=$4', [m.subject, m.body, m.headers ? JSON.stringify(m.headers) : null, id]); },
    async markFailed(id, err) {
      await o.tx(async (t) => {
        // 只改还在排队的：占的时间过了、另一个进程已经接手发出去（sent）的，这边晚到的失败不把它改回排队（不会多发一遍）
        const r = await t._one('SELECT tries, kind, status FROM outbox WHERE id=$1 FOR UPDATE', [id]); if (!r || r.status !== 'queued') return;
        const tries = r.tries + 1, giveUp = tries > BACKOFF_MIN.length;
        await t._q('UPDATE outbox SET status=$1, tries=$2, next_try_at=$3, last_error=$4 WHERE id=$5', [giveUp ? 'failed' : 'queued', tries, giveUp ? null : isoOf(clock() + BACKOFF_MIN[tries - 1] * 60 * 1000), String(err).slice(0, 300), id]);
        if (giveUp) await t._q("UPDATE reminder_sends SET status='failed' WHERE outbox_id=$1", [id]);
        if (giveUp && (r.kind === 'code' || r.kind === 'last')) await t._q("UPDATE outbox SET body='', to_addr='', headers=NULL WHERE id=$1", [id]);
      });
    },
    async listOutbox(f) {
      f = f || {};
      return (await all('SELECT id, user_id AS "userId", kind, to_addr AS "to", subject, body, headers, status, tries, next_try_at AS "nextTryAt", last_error AS "lastError", created_at AS "createdAt", sent_at AS "sentAt" FROM outbox WHERE kind<>\'pad\' ORDER BY created_at, seq'))
        .filter((r) => (!f.status || r.status === f.status) && (!f.to || r.to === f.to)).map((r) => Object.assign(r, { headers: r.headers ? JSON.parse(r.headers) : null }));
    },
    async queueReminderMail(userId, items, stages, mailFor) {
      return o.tx(async (t) => {
        const r = await t._one('SELECT email, unsub_token FROM user_emails WHERE user_id=$1 AND remind_opt_in_at IS NOT NULL AND bounced_at IS NULL FOR SHARE', [userId]);
        if (!r) return 0;
        const target = { email: r.email, unsubToken: r.unsub_token };
        const fresh = [];
        for (const it of items) {
          if (await t.claimReminder(userId, it.rkey, it.due, it.stage, 'queued')) fresh.push(it);
          for (const s of stages) if (s > it.stage) await t.claimReminder(userId, it.rkey, it.due, s, 'skipped');
        }
        if (!fresh.length) return 0;
        const m = mailFor(fresh, target);
        await t.attachReminders(userId, fresh, await t.enqueueMail({ userId, kind: 'reminder', to: target.email, subject: m.subject, body: m.body, headers: m.headers }));
        return fresh.length;
      });
    },
  };
};
