// 事件、任务完成的日期（done_log）、缴费记录（ledger_items）。
// PostgreSQL 版；SQLite 版是 src/store/sqlite/plan.js（同样的方法、参数、返回值和错误，并排看）。
// 先查再写的办法（编号见 src/store-pg.js 开头）：
//   - addEvent、upsertLedger、backfillLedger 的条数上限：④ 按“账号 + 表”加锁，再数、再写。
//   - logDone：③ ON CONFLICT DO UPDATE。redateDone：① users 那一行 FOR SHARE，此刻仍是完成才改日期。
//   - clearLedger：写的 audit 没有指向 users 的外键，先 ① users FOR SHARE（_mustUser），账号不在抛 goneError。
// 由 src/store-pg.js 的 ops 拼进 o：c 是各块共用的东西（q、one、all、run、o…，见那里）；o 是拼好的整套方法，o.tx(async (t) => …) 的 t 是绑在事务那个连接上的一套。
// 连接、事务和重试的规则见 src/store-pg.js 开头。
const crypto = require('node:crypto');
const { LEDGER_MAX, jsonOr, lrow, fullError, LIMIT_MSG } = require('../../store-common');

module.exports = function planArea(c) {
  const { o, q, one, all, run, now } = c;
  return {
    // ---- 事件 ----
    async addEvent(userId, ev, max) {
      return o.tx(async (t) => {
        if (max) {
          await t._lock('events', userId);
          if (await t.countEvents(userId) >= max) throw fullError(LIMIT_MSG.events(max));
        }
        const id = crypto.randomUUID();
        await t._q('INSERT INTO events (id, user_id, type, date, note, created_at) VALUES ($1,$2,$3,$4,$5,$6)', [id, userId, ev.type, ev.date, ev.note || null, now()]);
        await t._log(userId, 'event.create', { type: ev.type });
        return id;
      });
    },
    async countEvents(userId) { return (await one('SELECT COUNT(*) AS n FROM events WHERE user_id=$1', [userId])).n; },
    async listEvents(userId) { return all('SELECT id, type, date, note, done_on AS "doneOn" FROM events WHERE user_id=$1 ORDER BY date, seq', [userId]); },
    async deleteEvent(userId, id) { return (await run('DELETE FROM events WHERE user_id=$1 AND id=$2', [userId, id])) > 0; },
    async setEventDone(userId, id, doneOn) {
      return o.tx(async (t) => {
        const ok = (await t._run('UPDATE events SET done_on=$1 WHERE user_id=$2 AND id=$3', [doneOn || null, userId, id])) > 0;
        if (ok) await t._log(userId, 'event.done', { on: !!doneOn });
        return ok;
      });
    },
    // ---- 任务完成的日期（done_log） ----
    async logDone(userId, nodeId, dueOn, doneOn) {
      await q('INSERT INTO done_log (user_id, node_id, done_on, due_on) VALUES ($1,$2,$3,$4) ON CONFLICT (user_id, node_id) DO UPDATE SET done_on=excluded.done_on, due_on=excluded.due_on', [userId, nodeId, doneOn, dueOn || null]);
    },
    async unlogDone(userId, nodeId) { return (await run('DELETE FROM done_log WHERE user_id=$1 AND node_id=$2', [userId, nodeId])) > 0; },
    async listDoneLog(userId) { return all('SELECT node_id AS "nodeId", done_on AS "doneOn", due_on AS "dueOn" FROM done_log WHERE user_id=$1 ORDER BY node_id', [userId]); },
    async getDoneLog(userId, nodeId) { return (await one('SELECT node_id AS "nodeId", done_on AS "doneOn", due_on AS "dueOn" FROM done_log WHERE user_id=$1 AND node_id=$2', [userId, nodeId])) || null; },
    // ---- 缴费记录 ----
    LEDGER_MAX,
    async listLedger(userId) { return (await all('SELECT * FROM ledger_items WHERE user_id=$1 ORDER BY kind, period', [userId])).map(lrow); },
    async getLedger(userId, kind, period) { return lrow(await one('SELECT * FROM ledger_items WHERE user_id=$1 AND kind=$2 AND period=$3', [userId, kind, period])); },
    async countLedger(userId) { return (await one('SELECT COUNT(*) AS n FROM ledger_items WHERE user_id=$1', [userId])).n; },
    async upsertLedger(userId, item) {
      return o.tx(async (t) => {
        await t._lock('ledger', userId);
        const had = await t._one('SELECT id, created_at FROM ledger_items WHERE user_id=$1 AND kind=$2 AND period=$3', [userId, item.kind, item.period]);
        if (!had && await t.countLedger(userId) >= LEDGER_MAX) throw fullError(LIMIT_MSG.ledger());
        await t._ledgerWrite(userId, item, had);
        await t._log(userId, 'ledger.save', { n: 1 });
        return t.getLedger(userId, item.kind, item.period);
      });
    },
    async backfillLedger(userId, items, overwrite) {
      return o.tx(async (t) => {
        await t._lock('ledger', userId);
        let n = 0;
        for (const item of items) {
          const had = await t._one('SELECT id, created_at FROM ledger_items WHERE user_id=$1 AND kind=$2 AND period=$3', [userId, item.kind, item.period]);
          if (had && !overwrite) continue;
          if (!had && await t.countLedger(userId) >= LEDGER_MAX) throw fullError(LIMIT_MSG.ledger());
          await t._ledgerWrite(userId, Object.assign({}, item, { backfill: true }), had); n++;
        }
        await t._log(userId, 'ledger.backfill', { n });
        return n;
      });
    },
    async deleteLedger(userId, kind, period) {
      return o.tx(async (t) => {
        const ok = (await t._run('DELETE FROM ledger_items WHERE user_id=$1 AND kind=$2 AND period=$3', [userId, kind, period])) > 0;
        if (ok) await t._log(userId, 'ledger.delete');
        return ok;
      });
    },
    async clearLedger(userId) {
      return o.tx(async (t) => { await t._mustUser(userId); const n = await t._run('DELETE FROM ledger_items WHERE user_id=$1', [userId]); await t._log(userId, 'ledger.clear', { n }); return n; });
    },
    // 已经标完成的任务改日期：users 那一行 FOR SHARE（和 saveUser 的 UPDATE 互斥），此刻仍是完成才写
    async redateDone(userId, nodeId, doneOn) {
      return o.tx(async (t) => {
        const r = await t._one('SELECT done FROM users WHERE id=$1 FOR SHARE', [userId]);
        if (!r || !jsonOr(r.done, {})[nodeId]) return false;
        await t._q('INSERT INTO done_log (user_id, node_id, done_on, due_on) VALUES ($1,$2,$3,NULL) ON CONFLICT (user_id, node_id) DO UPDATE SET done_on=excluded.done_on', [userId, nodeId, doneOn]);
        return true;
      });
    },
  };
};
