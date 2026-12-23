// 发件箱和提醒邮件：排信、占一封来发、发出和失败、提醒的开关和退订、提醒的去重账本。
// PostgreSQL 版；SQLite 版是 src/store/sqlite/mail.js（同样的方法、参数、返回值和错误，并排看）。
// 先查再写的办法（编号见 src/store-pg.js 开头）：
//   - claimNext（发件箱一封一封地占，先急后缓）：一条 UPDATE … WHERE id=COALESCE((SELECT … FOR UPDATE SKIP LOCKED), …) RETURNING，几个进程同时发不会占到同一封。
//     “至少发一次”：占的时间过了还没 markSent 的会被别人接手再发；markFailed 只改还在排队的（① FOR UPDATE 后看 status），
//     晚到的失败不把别人已经发出的改回排队；重发的同一封带同样的编号（src/mailer.js：Message-ID、Idempotency-Key）。
//   - releaseMail、takeMailSlot、mailProbeDone：② 一条条件 UPDATE。mailThrottled：① 锁住 mail_gate 那一行再看是不是已经停着了。
//   - mailCheck（发之前最后看一眼）：只读一句。看完到真的发出去之间改的来不及，和原来“prepare 之后马上发”一样，只差几毫秒。
//   - queueReminderMail：① user_emails 那一行 FOR SHARE（刚退订的不发）+ ③ claimReminder（同一档只排一封）。
//   - detachReminders：在 markSent、markFailed 的事务里（已经锁了 outbox 那一行），② 条件 UPDATE（只动还在这一封名下、还没发的）。
//   - claimReminder：③ ON CONFLICT DO NOTHING + rowCount；接过作废的一档是 ② 一条条件 UPDATE。
//   - setRemindOptIn：② 本来就是一条条件 UPDATE。unsubscribeByToken：① 在一个事务里先锁再改。
//   - setReminderMute：③ INSERT … ON CONFLICT DO NOTHING + rowCount；要改的几封 ① FOR UPDATE（和 markSent、dropMail 一样先锁 outbox、再动账本）。
//     setReminderMuteByToken：① user_emails 那一行 FOR SHARE（令牌此刻还在这个账号上）。
//   - remindablePage、reminderStates（定时提醒按页读）：只读，不先查再写；同时有人改的话读到的是改之前或之后的，和逐个读一样（真正排信时 queueReminderMail 再在事务里确认）。
// 由 src/store-pg.js 的 ops 拼进 o：c 是各块共用的东西（q、one、all、run、o…，见那里）；o 是拼好的整套方法，o.tx(async (t) => …) 的 t 是绑在事务那个连接上的一套。
// 连接、事务和重试的规则见 src/store-pg.js 开头。
const crypto = require('node:crypto');
const { retryMs, CODE_TTL_MS, isoOf, row, lrow, eprow, errow, PRIO_SQL, NOT_DONE_SQL, pickAnySql, staleSql, dueSql, mailLane, GATE, throttleNext } = require('../../store-common');

module.exports = function mailArea(c) {
  const { o, q, one, all, run, clock, now, insertOutbox, ownClock } = c;
  // 发信的闸的时刻（微秒）：几台机器的时钟不一定一样，用数据库的；测试给了 clock 的用它（往前拨时间的测试才说得通）
  const gateUs = () => (ownClock ? Math.round(clock() * 1000) + '::bigint' : '(EXTRACT(EPOCH FROM clock_timestamp())*1000000)::bigint');
  // 眼下相邻两封至少隔多少微秒：和 src/store-common.js 的 gateStep 同一个算法（$1 是按设的上限算的间隔，$5 是 sanityMs 的微秒数）
  const STEP_SQL = '(CASE WHEN $1::bigint>0 AND g.slow_step_us>$1::bigint AND g.slow_at_us<=n.us+$5::bigint ' +
    'THEN GREATEST($1::bigint, round(g.slow_step_us*power(' + GATE.speedUp + '::float8, -LEAST(1000, GREATEST(0, n.us-g.slow_at_us)/6e7::float8)))::bigint) ELSE $1::bigint END)';
  const GATE_ROW = 'INSERT INTO mail_gate (id, next_us, paused_until_us, streak, slow_step_us, slow_at_us, resumed_us) VALUES (1, 0, 0, 0, 0, 0, 0) ON CONFLICT (id) DO NOTHING';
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
    // from：账本（sends）只读到期日在这一天以后的（主键 user_id, rkey, due, stage：按账号找，到期日在索引里就筛掉了）
    async reminderStates(ids, from) {
      const asked = ids.map(String);
      ids = [...new Set(asked)];
      const by = (rows, map) => { const m = new Map(); for (const r of rows) { const k = r.user_id; if (!m.has(k)) m.set(k, []); m.get(k).push(map(r)); } return m; };
      const strip = ({ user_id, ...r }) => r;
      const [u, ev, dl, lg, ep, er, mu, se] = await Promise.all([
        all('SELECT * FROM users WHERE id = ANY($1::text[])', [ids]),
        all('SELECT user_id, id, type, date, note, done_on AS "doneOn" FROM events WHERE user_id = ANY($1::text[]) ORDER BY user_id, date, seq', [ids]),
        all('SELECT user_id, node_id AS "nodeId", done_on AS "doneOn", due_on AS "dueOn" FROM done_log WHERE user_id = ANY($1::text[]) ORDER BY user_id, node_id', [ids]),
        all('SELECT * FROM ledger_items WHERE user_id = ANY($1::text[]) ORDER BY user_id, kind, period', [ids]),
        all('SELECT * FROM exam_plans WHERE user_id = ANY($1::text[]) ORDER BY user_id, created_at, id', [ids]),
        all('SELECT * FROM exam_results WHERE user_id = ANY($1::text[]) ORDER BY user_id, COALESCE(taken_on, substr(created_at,1,10)), created_at, seq', [ids]),
        all('SELECT user_id, topic, due FROM reminder_mutes WHERE user_id = ANY($1::text[]) ORDER BY user_id, due, topic', [ids]),
        all('SELECT user_id, rkey, due, stage, status FROM reminder_sends WHERE user_id = ANY($1::text[]) AND due>=$2 ORDER BY user_id, rkey, due, stage', [ids, String(from || '')])
      ]);
      const users = new Map(u.map((x) => [x.id, row(x)]));
      const events = by(ev, strip), doneLog = by(dl, strip), ledger = by(lg, lrow), plans = by(ep, eprow), results = by(er, errow), mutes = by(mu, strip), sends = by(se, strip);
      return asked.map((id) => users.has(id) ? { user: users.get(id), events: events.get(id) || [], doneLog: doneLog.get(id) || [], ledger: ledger.get(id) || [], examPlans: plans.get(id) || [], examResults: results.get(id) || [], mutes: mutes.get(id) || [], sends: sends.get(id) || [] } : null);
    },
    async remindTarget(userId) {
      const r = await one('SELECT email, unsub_token FROM user_emails WHERE user_id=$1 AND remind_opt_in_at IS NOT NULL AND bounced_at IS NULL', [userId]);
      return r ? { email: r.email, unsubToken: r.unsub_token } : null;
    },
    async claimReminder(userId, rkey, due, stage, status, again) {
      if ((await run('INSERT INTO reminder_sends (user_id,rkey,due,stage,status,outbox_id,created_at) VALUES ($1,$2,$3,$4,$5,NULL,$6) ON CONFLICT DO NOTHING', [userId, rkey, due, stage, status, now()])) === 1) return true;
      // ② 条件 UPDATE：两个进程同时来接，后到的等前一个提交以后看到已经不是 dropped，改到 0 行
      return !!again && (await run("UPDATE reminder_sends SET status=$1, outbox_id=NULL, created_at=$2 WHERE user_id=$3 AND rkey=$4 AND due=$5 AND stage=$6 AND status='dropped'", [status, now(), userId, rkey, due, stage])) === 1;
    },
    async attachReminders(userId, items, outboxId) {
      for (const it of items) await q('UPDATE reminder_sends SET outbox_id=$1 WHERE user_id=$2 AND rkey=$3 AND due=$4 AND stage=$5', [outboxId, userId, it.rkey, it.due, it.stage]);
    },
    async remindersOfMail(outboxId) { return all('SELECT rkey, due, stage FROM reminder_sends WHERE outbox_id=$1 ORDER BY seq', [outboxId]); },
    async detachReminders(outboxId, rows) {
      for (const r of rows) await q("UPDATE reminder_sends SET status='dropped', outbox_id=NULL WHERE outbox_id=$1 AND rkey=$2 AND due=$3 AND stage=$4 AND status='queued'", [outboxId, r.rkey, r.due, r.stage]);
    },
    async listReminderSends(userId) { return all('SELECT rkey, due, stage, status, outbox_id AS "outboxId" FROM reminder_sends WHERE user_id=$1 ORDER BY due, stage DESC, rkey', [userId]); },
    async dropReminderMails(userId, why) {
      for (const r of await all("SELECT id FROM outbox WHERE user_id=$1 AND kind='reminder' AND status NOT IN ('sent','failed','dropped') ORDER BY seq", [userId])) {
        await q("DELETE FROM reminder_sends WHERE outbox_id=$1 AND status='queued'", [r.id]);
        await o.dropMail(r.id, why);
      }
    },
    // ---- “今年不用，别再提醒这件事”（reminder_mutes；规则和为什么挪 1 毫秒见 SQLite 那边） ----
    async listReminderMutes(userId) { return all('SELECT topic, due FROM reminder_mutes WHERE user_id=$1 ORDER BY due, topic', [userId]); },
    async setReminderMute(userId, m, on) {
      return o.tx(async (t) => {
        const key = [userId, m.topic, m.due], it = [userId, m.rkey, m.due];
        await t._mustUser(userId);
        const n = on ? await t._run('INSERT INTO reminder_mutes (user_id,topic,due,created_at) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING', [...key, now()])
          : await t._run('DELETE FROM reminder_mutes WHERE user_id=$1 AND topic=$2 AND due=$3', key);
        if (n !== 1) return false;
        if (on) {
          for (const r of await t._all("SELECT id, next_try_at FROM outbox WHERE id IN (SELECT outbox_id FROM reminder_sends WHERE user_id=$1 AND rkey=$2 AND due=$3 AND status='queued') AND " + NOT_DONE_SQL + ' ORDER BY seq FOR UPDATE', it)) {
            await t._q("DELETE FROM reminder_sends WHERE user_id=$1 AND rkey=$2 AND due=$3 AND outbox_id=$4 AND status='queued'", [...it, r.id]);
            if (!await t._one('SELECT 1 AS x FROM reminder_sends WHERE outbox_id=$1 LIMIT 1', [r.id])) await t.dropMail(r.id, '用户说今年不用提醒');
            else await t._q('UPDATE outbox SET next_try_at=$1 WHERE id=$2', [isoOf(Date.parse(r.next_try_at) + 1), r.id]);
          }
        } else await t._q("DELETE FROM reminder_sends WHERE user_id=$1 AND rkey=$2 AND due=$3 AND status='dropped'", it);
        await t._log(userId, 'remind.mute', { on: !!on });
        return true;
      });
    },
    async setReminderMuteByToken(token, m, on, rulesOf) {
      if (!(typeof token === 'string' && token)) return false;
      return o.tx(async (t) => {
        const r = await t._one('SELECT user_id FROM user_emails WHERE unsub_token=$1 FOR SHARE', [token]);
        if (!r) return false;
        if (on && rulesOf && (await t._one('SELECT 1 AS x FROM reminder_mutes WHERE user_id=$1 AND topic=$2 AND due=$3', [r.user_id, m.topic, m.due]) || await t.hit(rulesOf(r.user_id)))) return false;
        return t.setReminderMute(r.user_id, m, on);
      });
    },
    // ---- 发件箱 ----
    async enqueueMail(m) {
      const id = crypto.randomUUID();
      await insertOutbox(id, m.userId || null, m.kind, m.to, m.subject, m.body, m.headers ? JSON.stringify(m.headers) : null, m.aheadMs ? isoOf(clock() - m.aheadMs) : now(), m.prio);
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
    // 过期的验证码和占位行（两种一样对待，见 SQLite 那边），按 outbox_stale 找。先看有没有（每占一封都看一次，几乎总是没有），有才改：
    // 直接改的那句规划器会高估行数，积压几十万封、统计信息是新的时候要为它做 JIT 编译，每次白花约 10 毫秒
    async dropStaleCodes() {
      const stale = staleSql('$1'), cut = isoOf(clock() - CODE_TTL_MS);
      if (!await one('SELECT id FROM outbox WHERE ' + stale + ' ORDER BY created_at LIMIT 1', [cut])) return;
      await q('WITH p AS (DELETE FROM outbox WHERE ' + stale + " AND kind='pad') " +
        "UPDATE outbox SET status='dropped', next_try_at=NULL, body='', to_addr='', headers=NULL, last_error='验证码已过期' WHERE " + stale + " AND kind='code'", [cut]);
    },
    // 取出一封到时间该发的邮件并把下次重试时间推后 leaseMs。一条语句占下：别的进程正锁着的跳过（SKIP LOCKED），不会两个进程占到同一封。
    // 先后（prio 的每一档一个子查询，前一档有就不执行后面的）、maxPrio、lease 见 SQLite 那边。每个子查询都是在 outbox_lane 上取第一行，
    // 不写 status='queued'（写了可能改用 outbox_due，积压几十万封时每占一封要把排队的全看一遍，src/pg/009_outbox_lanes.sql）。
    // was：占之前的 next_try_at（RETURNING 里的子查询看到的是这条语句开始时的那一版），没发时还回去用（releaseMail）。
    // 外层只写 id=…：到没到时间、是不是还在排队在里面锁住那一行时已经看过了（锁到的是最新的一版）。外层再写一遍 next_try_at<=… 的话，
    // 统计信息还是旧的时候规划器会用那个条件去找，36 万封积压时每占一封 0.35 秒（docs/loadtest-2026-12.md 第 9 节）
    async claimNext(leaseMs, maxPrio) {
      await o.dropStaleCodes();
      const ts = now(), later = isoOf(clock() + (leaseMs || 10 * 60 * 1000));
      const r = await one('UPDATE outbox SET next_try_at=$2 WHERE id=' + pickAnySql(maxPrio, '$1', 'seq', ' FOR UPDATE SKIP LOCKED') + ' ' +
        'RETURNING id, user_id AS "userId", kind, to_addr AS "to", subject, body, headers, created_at AS "createdAt", ' + PRIO_SQL + ' AS prio, (SELECT w.next_try_at FROM outbox w WHERE w.id=outbox.id) AS was', [ts, later]);
      return r ? Object.assign(r, { headers: r.headers ? JSON.parse(r.headers) : null, lease: later }) : null;
    },
    // 占下了但没有发的还回去（SQLite 那边有说明）：一条条件 UPDATE，只还自己占的。COALESCE 是为了只按主键找，不让规划器去翻 next_try_at 的索引
    async releaseMail(id, lease, w) {
      const at = w && w.afterMs != null ? isoOf(clock() + w.afterMs) : (w && w.at) || null;
      return (await run("UPDATE outbox SET next_try_at=COALESCE($1, created_at), last_error=COALESCE($2, last_error) WHERE id=$3 AND status NOT IN ('sent','failed','dropped') AND COALESCE(next_try_at,'')=$4", [at, w && w.why ? String(w.why).slice(0, 300) : null, id, lease])) === 1;
    },
    // ---- 发信的闸（mail_gate；参数、返回值和规则见 SQLite 那边和 src/store-common.js 的 GATE） ----
    // 都是对那一行的一条条件 UPDATE，几台机器同时来也一个一个地排；时刻用数据库的时钟（测试给了 clock 的用它）。
    async takeMailSlot(w) {
      const step = w.ratePerSec > 0 ? Math.round(1e6 / w.ratePerSec) : 0, urgent = !!w.urgent;
      for (let i = 0; ; i++) {
        const r = await one('UPDATE mail_gate g SET next_us=CASE WHEN $1::bigint>0 THEN GREATEST(CASE WHEN g.next_us>n.us+$5::bigint THEN n.us ELSE g.next_us END, n.us)+' + STEP_SQL + ' ELSE g.next_us END, ' +
          'paused_until_us=CASE WHEN g.streak>0 THEN n.us+$4::bigint ELSE g.paused_until_us END FROM (SELECT ' + gateUs() + ' AS us) n ' +
          'WHERE g.id=1 AND (g.paused_until_us<=n.us OR g.paused_until_us>n.us+$5::bigint) AND ($2::boolean OR $1::bigint=0 OR g.next_us<=n.us+$3::bigint OR g.next_us>n.us+$5::bigint) ' +
          'RETURNING g.next_us AS next, g.streak, g.paused_until_us AS until, n.us, ' + STEP_SQL + ' AS step', [step, urgent, GATE.lookaheadMs * 1000, Math.max(GATE.probeMs, w.probeMs || 0) * 1000, GATE.sanityMs * 1000]);
        if (r) return { ok: true, waitMs: step ? Math.max(0, (r.next - r.step - r.us) / 1000) : 0, probe: r.streak > 0, token: r.streak > 0 ? r.until : 0 };
        const g = await one('SELECT next_us, paused_until_us, streak, ' + gateUs() + ' AS us FROM mail_gate WHERE id=1');
        if (!g) { await q(GATE_ROW); if (i < 5) continue; }
        if (g && g.paused_until_us > g.us) return { ok: false, waitMs: Math.ceil((g.paused_until_us - g.us) / 1000), paused: true, streak: g.streak };
        return { ok: false, waitMs: g ? Math.max(1, Math.ceil((g.next_us - g.us) / 1000) - GATE.lookaheadMs) : 1000, paused: false, streak: g ? g.streak : 0 };
      }
    },
    async mailCheck(id, lease, token) {
      const r = await one('SELECT EXISTS (SELECT 1 FROM outbox WHERE id=$1 AND ' + NOT_DONE_SQL + " AND COALESCE(next_try_at,'')=$2) AS mine, COALESCE((SELECT paused_until_us FROM mail_gate WHERE id=1), 0) AS until, " + gateUs() + ' AS us', [id, lease]);
      return { mine: r.mine, paused: token ? r.until !== token : r.until > r.us && r.until <= r.us + GATE.sanityMs * 1000 };
    },
    async mailThrottled(w) {
      return o.tx(async (t) => {
        await t._q(GATE_ROW);
        await t._one('SELECT id FROM mail_gate WHERE id=1 FOR UPDATE'); // ① 先锁住，再看是不是已经停着了
        const g = await t._one('SELECT paused_until_us, streak, slow_step_us, slow_at_us, resumed_us, ' + gateUs() + ' AS us FROM mail_gate WHERE id=1');
        const m = w.id ? await t._one('SELECT limited_us FROM outbox WHERE id=$1', [w.id]) : null;
        const x = throttleNext(g, g.us, Object.assign({}, w, { limitedUs: m && m.limited_us }));
        if (x.own) return { own: true };
        await t._q('UPDATE mail_gate SET streak=$1, paused_until_us=$2, slow_step_us=$3, slow_at_us=$4 WHERE id=1', [x.streak, x.until, x.slowStep, x.slowAt]);
        if (w.id) await t._q('UPDATE outbox SET limited_us=$1 WHERE id=$2', [g.us, w.id]);
        return { own: false, pauseMs: x.pauseMs, retryMs: x.retryMs, streak: x.streak, counted: x.counted, ratePerSec: x.ratePerSec };
      });
    },
    async mailProbeDone(sent, token) {
      await q('UPDATE mail_gate SET paused_until_us=0' + (sent ? ', streak=0, resumed_us=' + gateUs() : '') + ' WHERE id=1 AND streak>0 AND paused_until_us=$1', [token]);
    },
    async markSent(id, blankCode, left) {
      await o.tx(async (t) => {
        const r = await t._one('SELECT kind FROM outbox WHERE id=$1 FOR UPDATE', [id]);
        const blank = r && (r.kind === 'last' || (blankCode && r.kind === 'code'));
        await t._q("UPDATE outbox SET status='sent', sent_at=$1, tries=tries+1, next_try_at=NULL, last_error=NULL" + (blank ? ", body='', to_addr=''" : '') + ' WHERE id=$2', [now(), id]);
        if (left) await t.detachReminders(id, left);
        await t._q("UPDATE reminder_sends SET status='sent' WHERE outbox_id=$1", [id]);
      });
    },
    async dropMail(id, why) {
      await o.tx(async (t) => {
        await t._q("UPDATE outbox SET status='dropped', next_try_at=NULL, body='', to_addr='', headers=NULL, last_error=$1 WHERE id=$2 AND status NOT IN ('sent','failed','dropped')", [String(why || '').slice(0, 300), id]);
        await t._q("UPDATE reminder_sends SET status='dropped' WHERE outbox_id=$1 AND status='queued'", [id]);
      });
    },
    async updateMail(id, m) { await q('UPDATE outbox SET subject=$1, body=$2, headers=$3 WHERE id=$4 AND ' + NOT_DONE_SQL, [m.subject, m.body, m.headers ? JSON.stringify(m.headers) : null, id]); },
    async markFailed(id, err, opt) {
      await o.tx(async (t) => {
        // 只改还在排队的：占的时间过了、另一个进程已经接手发出去（sent）的，这边晚到的失败不把它改回排队（不会多发一遍）
        const r = await t._one('SELECT tries, kind, status FROM outbox WHERE id=$1 FOR UPDATE', [id]); if (!r || r.status !== 'queued') return;
        const tries = r.tries + 1, wait = retryMs(tries, clock(), opt && opt.keepUntil), giveUp = wait == null;
        await t._q('UPDATE outbox SET status=$1, tries=$2, next_try_at=$3, last_error=$4 WHERE id=$5', [giveUp ? 'failed' : 'queued', tries, giveUp ? null : isoOf(clock() + wait), String(err).slice(0, 300), id]);
        if (giveUp && opt && opt.left) await t.detachReminders(id, opt.left);
        if (giveUp) await t._q("UPDATE reminder_sends SET status='failed' WHERE outbox_id=$1", [id]);
        if (giveUp && (r.kind === 'code' || r.kind === 'last')) await t._q("UPDATE outbox SET body='', to_addr='', headers=NULL WHERE id=$1", [id]);
      });
    },
    async mailDueBacklog() { return (await one('SELECT COUNT(*) AS n FROM outbox WHERE ' + dueSql)).n; },
    async listOutbox(f) {
      f = f || {};
      return (await all('SELECT id, user_id AS "userId", kind, to_addr AS "to", subject, body, headers, status, tries, next_try_at AS "nextTryAt", last_error AS "lastError", created_at AS "createdAt", sent_at AS "sentAt", ' + PRIO_SQL + ' AS prio FROM outbox WHERE kind<>\'pad\' ORDER BY created_at, seq'))
        .filter((r) => (!f.status || r.status === f.status) && (!f.to || r.to === f.to)).map((r) => Object.assign(r, { headers: r.headers ? JSON.parse(r.headers) : null }));
    },
    async queueReminderMail(userId, items, stages, mailFor) {
      return o.tx(async (t) => {
        const r = await t._one('SELECT email, unsub_token FROM user_emails WHERE user_id=$1 AND remind_opt_in_at IS NOT NULL AND bounced_at IS NULL FOR SHARE', [userId]);
        if (!r) return 0;
        const target = { email: r.email, unsubToken: r.unsub_token };
        const fresh = [];
        for (const it of items) {
          if (await t.claimReminder(userId, it.rkey, it.due, it.stage, 'queued', it.again)) fresh.push(it);
          for (const s of stages) if (s > it.stage) await t.claimReminder(userId, it.rkey, it.due, s, 'skipped');
        }
        if (!fresh.length) return 0;
        const m = mailFor(fresh, target);
        await t.attachReminders(userId, fresh, await t.enqueueMail({ userId, kind: 'reminder', to: target.email, subject: m.subject, body: m.body, headers: m.headers, ...mailLane(fresh) }));
        return fresh.length;
      });
    },
  };
};
