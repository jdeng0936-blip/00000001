// 限流、留痕、定期清理和保存期限。
// PostgreSQL 版；SQLite 版是 src/store/sqlite/maintenance.js（同样的方法、参数、返回值和错误，并排看）。
// 先查再写的办法（编号见 src/store-pg.js 开头）：
//   - hit（限流：先数再记）：④ 按每个 key 加锁（排好序再加，不会互相等死），锁住之后再数、再记。按行数的规则记一行（rate_events）；
//     按分钟累计的规则（perMinute，现在只有助手的全站限额 chat-all）在这一分钟那一行上加 1（③ INSERT … ON CONFLICT DO UPDATE，仍在同一把 key 锁里）。
//     全站一个桶的 chat-all 原来在这把锁里数 24 小时的每一行（和每天的句数成正比），现在最多数 1,441 行（docs/loadtest-2026-12.md 第 4 节）。
//   - applyRetention 删对话里过期的几轮、过期的咨询：① FOR UPDATE SKIP LOCKED（正在被改的那一行这一轮先跳过，下一轮再删）。
// 还没有用库的办法、并发时只会多一点无害结果的（docs/TODO.md 第 20 条“还要做”）：限流记录里按账号哈希记的那几行在删号之后可能再写进一行
// （没有外键，24 小时后 purgeExpired 删掉）。
// 由 src/store-pg.js 的 ops 拼进 o：c 是各块共用的东西（q、one、all、run、o…，见那里）；o 是拼好的整套方法，o.tx(async (t) => …) 的 t 是绑在事务那个连接上的一套。
// 连接、事务和重试的规则见 src/store-pg.js 开头。
const { DAY, KB_GAP_KEEP_FROM, jstToday, RETENTION, monthsBefore, isoOf, hash, trimChat, minuteOf, rateFromMinute, rateWaitOf } = require('../../store-common');

module.exports = function maintenanceArea(c) {
  const { o, q, one, all, run, log, clock } = c;
  return {
    // ---- 限流 ----
    // 规则和返回值见 src/store/sqlite/maintenance.js 的 hit；窗口和要等的秒数的算法见 src/store-common.js 的 rateWaitOf（两种存储同一个函数）
    async hit(rules) {
      const keys = [...new Set(rules.map((r) => r.key))];
      return o.tx(async (t) => {
        // 按排好序的 key 加锁（几个请求的 key 有重叠时不会互相等死），锁住以后再数，数完再记
        for (const k of keys.slice().sort()) await t._lock('rate', k);
        const wait = await t.peek(rules);
        if (wait) return wait;
        const ts = clock();
        const rows = new Set(), mins = new Set();
        for (const r of rules) (r.perMinute ? mins : rows).add(r.key);
        for (const k of rows) await t._q('INSERT INTO rate_events (bucket, at) VALUES ($1,$2)', [k, ts]);
        for (const k of mins) await t._q('INSERT INTO rate_minutes (bucket, minute, n) VALUES ($1,$2,1) ON CONFLICT (bucket, minute) DO UPDATE SET n=rate_minutes.n+1', [k, minuteOf(ts)]);
        return 0;
      });
    },
    async peek(rules) {
      const ts = clock(); let wait = 0;
      for (const r of rules) {
        const x = r.perMinute
          ? await one('SELECT COALESCE(SUM(n),0) AS n, MIN(minute) AS first FROM rate_minutes WHERE bucket=$1 AND minute>=$2', [r.key, rateFromMinute(ts, r.windowMs)])
          : await one('SELECT COUNT(*) AS n, MIN(at) AS first FROM rate_events WHERE bucket=$1 AND at>$2', [r.key, ts - r.windowMs]);
        wait = Math.max(wait, rateWaitOf(r, x.n, x.first, ts));
      }
      return wait;
    },
    rateKey(prefix, ...values) { return prefix + ':' + values.map((v) => hash(String(v))).join(':'); },
    async purgeExpired() {
      const ts = clock();
      await q('DELETE FROM email_challenges WHERE expires_at<$1', [isoOf(ts - DAY)]);
      await q('DELETE FROM rate_events WHERE at<$1', [ts - DAY]);
      await q('DELETE FROM rate_minutes WHERE minute<$1', [rateFromMinute(ts, DAY)]);
      await o.dropStaleCodes();
      await q("UPDATE outbox SET body='' WHERE kind='code' AND status<>'queued' AND body<>'' AND created_at<$1", [isoOf(ts - 60 * 60 * 1000)]);
      await q("UPDATE outbox SET body='', to_addr='', headers=NULL WHERE status<>'queued' AND to_addr<>'' AND created_at<$1", [isoOf(ts - 30 * DAY)]);
      await q('DELETE FROM form_pending WHERE created_at<$1', [isoOf(ts - DAY)]);
      await q("DELETE FROM provider_applications WHERE status IN ('rejected','withdrawn') AND updated_at<$1", [isoOf(ts - 90 * DAY)]);
      await q('DELETE FROM kb_gaps WHERE day<$1', [KB_GAP_KEEP_FROM(ts)]);
      await q('DELETE FROM chat_leases WHERE expires_at<=$1', [ts]);
    },
    // 保存期限（RETENTION）：按批删，每批一条语句（按主键选出最多 batch 行）
    async applyRetention(o2) {
      o2 = o2 || {};
      const batch = o2.batch || 500, maxBatches = o2.maxBatches || 20, ts = clock();
      const iso = (ms) => isoOf(ms), day = (ms) => jstToday(ms);
      const del = async (sql, ...args) => {
        let n = 0;
        for (let i = 0; i < maxBatches; i++) { const c = await run(sql, [...args, batch]); n += c; if (c < batch) break; }
        return n;
      };
      const chatCut = iso(monthsBefore(ts, RETENTION.chatMonths));
      const out = {
        audit: await del('DELETE FROM audit WHERE id IN (SELECT id FROM audit WHERE at<$1 LIMIT $2)', iso(monthsBefore(ts, RETENTION.auditMonths))),
        outbox: await del("DELETE FROM outbox WHERE id IN (SELECT id FROM outbox WHERE created_at<$1 AND status<>'queued' LIMIT $2)", iso(monthsBefore(ts, RETENTION.outboxRowMonths))),
        reminderSends: await del('DELETE FROM reminder_sends WHERE (user_id, rkey, due, stage) IN (SELECT user_id, rkey, due, stage FROM reminder_sends WHERE due<$1 LIMIT $2)', day(monthsBefore(ts, RETENTION.reminderMonthsAfterDue))),
        chat: await del('DELETE FROM chat_history WHERE user_id IN (SELECT user_id FROM chat_history WHERE updated_at<$1 LIMIT $2)', chatCut),
        chatRounds: 0,
        aiUserSpend: await del('DELETE FROM ai_user_spend WHERE (user_id, day) IN (SELECT user_id, day FROM ai_user_spend WHERE day<$1 LIMIT $2)', day(ts - (RETENTION.aiUserSpendDays - 1) * DAY)),
        aiUsage: await del('DELETE FROM ai_usage WHERE (day, model) IN (SELECT day, model FROM ai_usage WHERE day<$1 LIMIT $2)', day(ts - (RETENTION.aiUsageDays - 1) * DAY)),
        inquiries: 0
      };
      const inqCut = iso(monthsBefore(ts, RETENTION.inquiryMonths));
      for (let i = 0; i < maxBatches; i++) {
        const n = await o.tx(async (t) => {
          const ids = (await t._all('SELECT id FROM inquiries WHERE last_at<$1 LIMIT $2 FOR UPDATE SKIP LOCKED', [inqCut, batch])).map((r) => r.id);
          for (const id of ids) {
            await t._q('DELETE FROM replies WHERE inquiry_id=$1', [id]);
            await t._q('DELETE FROM form_reviews WHERE inquiry_id=$1', [id]);
            await t._q('DELETE FROM inquiries WHERE id=$1', [id]);
          }
          return ids.length;
        });
        out.inquiries += n;
        if (n < batch) break;
      }
      for (let i = 0; i < maxBatches; i++) {
        const n = await o.tx(async (t) => {
          const rows = await t._all('SELECT user_id, messages, round_times FROM chat_history WHERE oldest_at<$1 LIMIT $2 FOR UPDATE SKIP LOCKED', [chatCut, batch]);
          for (const r of rows) {
            const k = trimChat(r, chatCut);
            if (!k) await t._q('DELETE FROM chat_history WHERE user_id=$1', [r.user_id]);
            else await t._q('UPDATE chat_history SET messages=$1, round_times=$2, oldest_at=$3 WHERE user_id=$4', [JSON.stringify(k.messages), JSON.stringify(k.times), k.times[0], r.user_id]);
          }
          return rows.length;
        });
        out.chatRounds += n;
        if (n < batch) break;
      }
      return out;
    },
    async audit(action, detail) { await log(null, action, detail); },
    async auditRows() { return all('SELECT at, user_id AS "userId", action, detail FROM audit ORDER BY id'); },
    async auditCount() { return (await one('SELECT COUNT(*) AS n FROM audit')).n; },
  };
};
