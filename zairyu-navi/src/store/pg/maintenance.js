// 限流、留痕、定期清理和保存期限。
// PostgreSQL 版；SQLite 版是 src/store/sqlite/maintenance.js（同样的方法、参数、返回值和错误，并排看）。
// 先查再写的办法（编号见 src/store-pg.js 开头）：
//   - hit（限流：先数再记）：④ 按每个 key 加锁（排好序再加，不会互相等死），锁住之后再数、再记。按行数的规则记一行（rate_events）；
//     按分钟累计的规则（perMinute，现在只有助手的全站限额 chat-all）在这一分钟那一行上加 1（③ INSERT … ON CONFLICT DO UPDATE，仍在同一把 key 锁里）。
//     全站一个桶的 chat-all 原来在这把锁里数 24 小时的每一行（和每天的句数成正比），现在最多数 1,441 行（docs/loadtest-2026-12.md 第 4 节）。
//   - applyRetention 删对话里过期的几轮、过期的咨询：① FOR UPDATE SKIP LOCKED（正在被改的那一行这一轮先跳过，下一轮再删）。
//     每批按（时间列, 主键）接着上一批往后取（2026-12-11，见下面 applyRetention），不再每批从头找。
// 还没有用库的办法、并发时只会多一点无害结果的（docs/TODO.md 第 20 条“还要做”）：限流记录里按账号哈希记的那几行在删号之后可能再写进一行
// （没有外键，24 小时后 purgeExpired 删掉）。
// 由 src/store-pg.js 的 ops 拼进 o：c 是各块共用的东西（q、one、all、run、o…，见那里）；o 是拼好的整套方法，o.tx(async (t) => …) 的 t 是绑在事务那个连接上的一套。
// 连接、事务和重试的规则见 src/store-pg.js 开头。
const { DAY, KB_GAP_KEEP_FROM, isoOf, trimChat, minuteOf, rateFromMinute, rateWaitOf, rateKeyOf, assertRateKey, RETENTION_TABLES, RETENTION_PICKS, retentionCuts, lastKeyOf } = require('../../store-common');

// 保存期限一批的语句（tools/hot-queries.js 也用这两个函数拼）。more：接着上一批往后，参数依次是 $1 截止、$2… 上一批最后一行的（时间列, 主键…）（时间列 >= $2），最后是 batch。
// 排序的列只有时间列一列的（日期的几张表，见 src/store-common.js 的 RETENTION_TABLES）只有“时间列 >= $2”：同一天剩下的行接着删。
// 几列的主键用 (列, 列) IN (SELECT …)；取咨询和对话的那一句加 FOR UPDATE SKIP LOCKED
const afterSql = (cols) => ' AND ' + cols[0] + '>=$2' + (cols.length > 1 ? ' AND (' + cols.join(', ') + ') > (' + cols.map((c, j) => '$' + (j + 2)).join(', ') + ')' : '');
const limitOf = (cols, more) => ' ORDER BY ' + cols.join(', ') + ' LIMIT $' + (more ? cols.length + 2 : 2);
const retentionSql = {
  del: (table, cols, pk, where, more) => 'DELETE FROM ' + table + ' WHERE ' + (pk.length === 1 ? pk[0] : '(' + pk.join(', ') + ')') + ' IN (SELECT ' + pk.join(', ') + ' FROM ' + table + ' WHERE ' + where + (more ? afterSql(cols) : '') + limitOf(cols, more) + ') RETURNING ' + cols.join(', '),
  pick: (sql, cols, more) => sql + (more ? afterSql(cols) : '') + limitOf(cols, more) + ' FOR UPDATE SKIP LOCKED'
};

module.exports = function maintenanceArea(c) {
  const { o, q, one, all, run, log, clock } = c;
  return {
    // ---- 限流 ----
    // 规则和返回值见 src/store/sqlite/maintenance.js 的 hit；窗口和要等的秒数的算法见 src/store-common.js 的 rateWaitOf（两种存储同一个函数）
    async hit(rules) {
      for (const r of rules) assertRateKey(r.key); // 只记 rateKey 生成的样子（见 src/store/sqlite/maintenance.js 的 hit）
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
    rateKey(prefix, ...values) { return rateKeyOf(prefix, values); },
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
    // 保存期限（RETENTION）：规则和返回值见 src/store/sqlite/maintenance.js 的 applyRetention（哪几张表、条件、先后是 src/store-common.js 的同一份）。
    // 每批一条自动提交的语句，按主键删“过期的、按（时间列, 主键）排在上一批最后一行之后的”前 batch 行：走时间列的索引，从上一批停下的地方往后找
    // （时间列是日期的几张表只按日期排、从上一批最后的那一天接着删，见 src/store-common.js 的 RETENTION_TABLES）。
    // 原来每批都是 DELETE … WHERE 主键 IN (SELECT 主键 … WHERE 时间<截止 LIMIT batch)：第 N 批的子查询从头找，要跨过前 N−1 批刚删、
    // 别的连接的快照还看得见的行（一行回表看一次），批数越多读的页越多（docs/loadtest-2026-12.md 第 4 节，EXPLAIN 的数字在那里）。
    async applyRetention(o2) {
      o2 = o2 || {};
      const batch = o2.batch || 500, maxBatches = o2.maxBatches || 20, cuts = retentionCuts(clock());
      const out = { audit: 0, outbox: 0, reminderSends: 0, reminderMutes: 0, chat: 0, chatRounds: 0, aiUserSpend: 0, aiUsage: 0, inquiries: 0 };
      for (const [k, table, cols, pk, where] of RETENTION_TABLES) {
        let last = null;
        for (let i = 0; i < maxBatches; i++) {
          const rows = (await q(retentionSql.del(table, cols, pk, where, !!last), last ? [cuts[k], ...last, batch] : [cuts[k], batch])).rows;
          out[k] += rows.length;
          if (rows.length < batch) break;
          last = lastKeyOf(rows, cols);
        }
      }
      // 咨询和对话里过期的几轮：每批一个事务，按（时间列, 主键）取出接着上一批往后的前 batch 行并锁住（FOR UPDATE SKIP LOCKED：正在被改的先跳过，下一轮再删）。
      // 下一批从哪里接着在事务外面记（事务因为序列化失败重做时，用的还是这一批开始时的位置）
      for (const [k, sql, cols] of RETENTION_PICKS) {
        let last = null;
        for (let i = 0; i < maxBatches; i++) {
          const prev = last;
          const rows = await o.tx(async (t) => {
            const rs = await t._all(retentionSql.pick(sql, cols, !!prev), prev ? [cuts[k], ...prev, batch] : [cuts[k], batch]);
            for (const r of rs) {
              if (k === 'inquiries') {
                await t._q('DELETE FROM replies WHERE inquiry_id=$1', [r.id]);
                await t._q('DELETE FROM form_reviews WHERE inquiry_id=$1', [r.id]);
                await t._q('DELETE FROM inquiries WHERE id=$1', [r.id]);
                continue;
              }
              const kept = trimChat(r, cuts.chatRounds);
              if (!kept) await t._q('DELETE FROM chat_history WHERE user_id=$1', [r.user_id]);
              else await t._q('UPDATE chat_history SET messages=$1, round_times=$2, oldest_at=$3 WHERE user_id=$4', [JSON.stringify(kept.messages), JSON.stringify(kept.times), kept.times[0], r.user_id]);
            }
            return rs;
          });
          out[k] += rows.length;
          if (rows.length < batch) break;
          last = cols.map((c) => rows[rows.length - 1][c]);
        }
      }
      return out;
    },
    async audit(action, detail) { await log(null, action, detail); },
    async auditRows() { return all('SELECT at, user_id AS "userId", action, detail FROM audit ORDER BY id'); },
    async auditCount() { return (await one('SELECT COUNT(*) AS n FROM audit')).n; },
  };
};
module.exports.retentionSql = retentionSql;
