// 事件、任务完成的日期（done_log）、缴费记录（ledger_items）。
// SQLite 版；PostgreSQL 版是 src/store/pg/plan.js（同样的方法、参数、返回值和错误，并排看）。
// 条数上限（addEvent 的 max、缴费记录的 LEDGER_MAX）在同一个方法里先数再写。redateDone 只在 users.done 里此刻仍是完成时改日期。
// 由 src/store.js 的 createSqliteStore 拼进 impl：c 是各块共用的东西（db、now、log、mustUser…，见那里），方法里的 this 是拼好的整个 impl。
// 规则（事务回调必须同步、有名字的方法、按账号写之前 mustUser）见 src/store.js 开头。
const crypto = require('node:crypto');
const { LEDGER_MAX, jsonOr, lrow } = require('../../store-common');

module.exports = function planArea(c) {
  const { db, now, log, mustUser, ledgerWrite } = c;
  // 这个账号已经标完成的任务（users.done）
  const doneOf = (userId) => { const r = db.prepare('SELECT done FROM users WHERE id=?').get(userId); return r ? jsonOr(r.done, {}) : null; };
  return {
    // ---- 事件 ----
    // max：给了就在同一个方法里先数再写（满了抛 409），并发的请求也超不过
    addEvent(userId, ev, max) {
      mustUser(userId);
      if (max && this.countEvents(userId) >= max) throw Object.assign(new Error('记录的事件已经有 ' + max + ' 条了，请先删掉不需要的再记'), { status: 409 });
      const id = crypto.randomUUID();
      db.prepare('INSERT INTO events (id, user_id, type, date, note, created_at) VALUES (?,?,?,?,?,?)').run(id, userId, ev.type, ev.date, ev.note || null, now());
      log(userId, 'event.create', { type: ev.type });
      return id;
    },
    countEvents(userId) { return db.prepare('SELECT COUNT(*) AS n FROM events WHERE user_id=?').get(userId).n; },
    // doneOn：用户标“我已经办了”的日期，没标为 null
    listEvents(userId) { return db.prepare('SELECT id, type, date, note, done_on AS doneOn FROM events WHERE user_id=? ORDER BY date').all(userId); },
    deleteEvent(userId, id) { return db.prepare('DELETE FROM events WHERE user_id=? AND id=?').run(userId, id).changes > 0; },
    // 标记（doneOn 为日期）或取消（null）“我已经办了”。不是这个账号的事件返回 false。
    setEventDone(userId, id, doneOn) {
      const ok = db.prepare('UPDATE events SET done_on=? WHERE user_id=? AND id=?').run(doneOn || null, userId, id).changes > 0;
      if (ok) log(userId, 'event.done', { on: !!doneOn });
      return ok;
    },
    // ---- 任务完成的日期（done_log） ----
    // 留痕只记“标了或取消了哪个任务”，不记日期
    logDone(userId, nodeId, dueOn, doneOn) {
      mustUser(userId);
      db.prepare('INSERT OR REPLACE INTO done_log (user_id, node_id, done_on, due_on) VALUES (?,?,?,?)').run(userId, nodeId, doneOn, dueOn || null);
    },
    unlogDone(userId, nodeId) { return db.prepare('DELETE FROM done_log WHERE user_id=? AND node_id=?').run(userId, nodeId).changes > 0; },
    listDoneLog(userId) { return db.prepare('SELECT node_id AS nodeId, done_on AS doneOn, due_on AS dueOn FROM done_log WHERE user_id=? ORDER BY node_id').all(userId); },
    getDoneLog(userId, nodeId) { return db.prepare('SELECT node_id AS nodeId, done_on AS doneOn, due_on AS dueOn FROM done_log WHERE user_id=? AND node_id=?').get(userId, nodeId) || null; },
    // ---- 缴费记录（ledger_items） ----
    // 留痕只记动作和条数，不记期、日期和收据放在哪里
    LEDGER_MAX,
    listLedger(userId) { return db.prepare('SELECT * FROM ledger_items WHERE user_id=? ORDER BY kind, period').all(userId).map(lrow); },
    getLedger(userId, kind, period) { return lrow(db.prepare('SELECT * FROM ledger_items WHERE user_id=? AND kind=? AND period=?').get(userId, kind, period)); },
    countLedger(userId) { return db.prepare('SELECT COUNT(*) AS n FROM ledger_items WHERE user_id=?').get(userId).n; },
    // item：{ kind, period, via, due, dueSrc, paidOn, onTime, method, receipt, backfill }。已有同一期的就整行换掉。超过 LEDGER_MAX 期抛 409
    upsertLedger(userId, item) {
      return this.tx(() => {
        mustUser(userId);
        const had = db.prepare('SELECT id, created_at FROM ledger_items WHERE user_id=? AND kind=? AND period=?').get(userId, item.kind, item.period);
        if (!had && this.countLedger(userId) >= LEDGER_MAX) throw Object.assign(new Error('缴费记录已经有 ' + LEDGER_MAX + ' 期了，请先删掉不需要的再记'), { status: 409 });
        ledgerWrite(userId, item, had);
        log(userId, 'ledger.save', { n: 1 });
        return this.getLedger(userId, item.kind, item.period);
      });
    },
    // 补记：一个事务里写好几期。已有的期 overwrite 为 false 时跳过。返回写了几期
    backfillLedger(userId, items, overwrite) {
      return this.tx(() => {
        mustUser(userId);
        let n = 0;
        for (const item of items) {
          const had = db.prepare('SELECT id, created_at FROM ledger_items WHERE user_id=? AND kind=? AND period=?').get(userId, item.kind, item.period);
          if (had && !overwrite) continue;
          if (!had && this.countLedger(userId) >= LEDGER_MAX) throw Object.assign(new Error('缴费记录已经有 ' + LEDGER_MAX + ' 期了，请先删掉不需要的再记'), { status: 409 });
          ledgerWrite(userId, Object.assign({}, item, { backfill: true }), had); n++;
        }
        log(userId, 'ledger.backfill', { n });
        return n;
      });
    },
    deleteLedger(userId, kind, period) { const ok = db.prepare('DELETE FROM ledger_items WHERE user_id=? AND kind=? AND period=?').run(userId, kind, period).changes > 0; if (ok) log(userId, 'ledger.delete'); return ok; },
    clearLedger(userId) { mustUser(userId); const n = db.prepare('DELETE FROM ledger_items WHERE user_id=?').run(userId).changes; log(userId, 'ledger.clear', { n }); return n; },
    // 写一条不属于任何用户的留痕（只写编号和动作，不写邮箱、令牌、验证码）
    // ---- 已经标完成的任务改“办完的日期”（PUT …/tasks/:id/done 带 on）：只在 users.done 里此刻仍是完成时改（另一台设备刚取消了的不再写回）。
    // 期限（due_on）沿用原来记的；返回改了没有
    redateDone(userId, nodeId, doneOn) {
      return this.tx(() => {
        const done = doneOf(userId);
        if (!done || !done[nodeId]) return false;
        db.prepare('INSERT INTO done_log (user_id, node_id, done_on, due_on) VALUES (?,?,?,NULL) ON CONFLICT (user_id, node_id) DO UPDATE SET done_on=excluded.done_on').run(userId, nodeId, doneOn);
        return true;
      });
    },
  };
};
