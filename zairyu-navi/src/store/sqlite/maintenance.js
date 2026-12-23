// 限流、留痕、定期清理和保存期限。
// SQLite 版；PostgreSQL 版是 src/store/pg/maintenance.js（同样的方法、参数、返回值和错误，并排看）。
// purgeExpired（过期的验证码、限流记录、发完的邮件正文等）和 applyRetention（按 store-common 的 RETENTION 分批删）由定时任务调（src/jobs.js）。
// applyRetention 每批按（时间列, 主键）接着上一批往后删（时间列是日期的几张表只按日期；2026-12-11，表和条件是 store-common 的 RETENTION_TABLES、RETENTION_PICKS，两种存储同一份；
// 拼一批的语句的 retentionSql 另外导出给 tools/hot-queries.js）。rateKey 只收 1 到 2 个值（删号时按哈希的表达式索引找，见 store-common 的 rateKeyOf）。
// 由 src/store.js 的 createSqliteStore 拼进 impl：c 是各块共用的东西（db、now、log、mustUser…，见那里），方法里的 this 是拼好的整个 impl。
// 规则（事务回调必须同步、有名字的方法、按账号写之前 mustUser）见 src/store.js 开头。
const { DAY, KB_GAP_KEEP_FROM, isoOf, trimChat, minuteOf, rateFromMinute, rateWaitOf, rateKeyOf, assertRateKey, RETENTION_TABLES, RETENTION_PICKS, retentionCuts, lastKeyOf } = require('../../store-common');

// 保存期限一批的语句（tools/hot-queries.js 也用这两个函数拼，索引测试查的就是 applyRetention 发出去的语句）。where 是 RETENTION_TABLES 里的条件，$1 换成 ?；
// more：接着上一批往后（时间列 >= 上一批最后一行的时间，(时间列, 主键…) 比它大），参数依次是截止、那一行的时间、那一行的（时间列, 主键…），最后是 batch。
// 排序的列只有时间列一列的（日期的几张表，见 src/store-common.js 的 RETENTION_TABLES）只有“时间列 >= 那一天”，参数是截止、那一天、batch（afterArgs）
const sqliteWhere = (w) => w.replace(/\$1/g, '?');
const afterSql = (cols) => ' AND ' + cols[0] + '>=?' + (cols.length > 1 ? ' AND (' + cols.join(', ') + ') > (' + cols.map(() => '?').join(', ') + ')' : '');
const afterArgs = (cols, last) => (cols.length > 1 ? [last[0], ...last] : last);
const retentionSql = {
  del: (table, cols, where, more) => 'DELETE FROM ' + table + ' WHERE rowid IN (SELECT rowid FROM ' + table + ' WHERE ' + sqliteWhere(where) + (more ? afterSql(cols) : '') + ' ORDER BY ' + cols.join(', ') + ' LIMIT ?) RETURNING ' + cols.join(', '),
  pick: (sql, cols, more) => sqliteWhere(sql) + (more ? afterSql(cols) : '') + ' ORDER BY ' + cols.join(', ') + ' LIMIT ?'
};

module.exports = function maintenanceArea(c) {
  const { db, clock, log } = c;
  return {
    // ---- 限流 ----
    // rules：[{ key, max, windowMs, perMinute? }]，key 的冒号后面是哈希（不放来源地址和邮箱的原文）。
    // 任何一条满了就返回还要等多少秒，这次不计数；都没满才给每个 key 记一次，返回 0。
    // 按行数的规则（默认）每次在 rate_events 写一行；perMinute 的规则在 rate_minutes 这一分钟的那一行上加 1（没有就建，INSERT … ON CONFLICT DO UPDATE），
    // 窗口和要等的秒数的算法见 src/store-common.js 的 rateWaitOf。同一个 key 两种规则都有时两边各记一次（每条规则只数自己那一边）。
    hit(rules) {
      for (const r of rules) assertRateKey(r.key); // 只记 rateKey 生成的样子（删号时按索引找得到）
      const wait = this.peek(rules);
      if (wait) return wait;
      const t = clock();
      const rows = new Set(), mins = new Set();
      for (const r of rules) (r.perMinute ? mins : rows).add(r.key);
      for (const k of rows) db.prepare('INSERT INTO rate_events (bucket, at) VALUES (?,?)').run(k, t);
      for (const k of mins) db.prepare('INSERT INTO rate_minutes (bucket, minute, n) VALUES (?,?,1) ON CONFLICT (bucket, minute) DO UPDATE SET n=rate_minutes.n+1').run(k, minuteOf(t));
      return 0;
    },
    // 只看不记：有哪条满了就返回要等的秒数，否则 0。用来分清是哪一组满了（hit 是同步的，看完紧接着 hit 中间不会插进别的请求）
    peek(rules) {
      const t = clock(); let wait = 0;
      for (const r of rules) {
        const q = r.perMinute
          ? db.prepare('SELECT COALESCE(SUM(n),0) AS n, MIN(minute) AS first FROM rate_minutes WHERE bucket=? AND minute>=?').get(r.key, rateFromMinute(t, r.windowMs))
          : db.prepare('SELECT COUNT(*) AS n, MIN(at) AS first FROM rate_events WHERE bucket=? AND at>?').get(r.key, t - r.windowMs);
        wait = Math.max(wait, rateWaitOf(r, q.n, q.first, t));
      }
      return wait;
    },
    // 几个值（1 到 2 个）各自哈希后用冒号连起来（例如 来源地址 + 邮箱）；删除账号、解除邮箱时按其中一段找出来删掉（key 的样子和为什么最多两个见 src/store-common.js 的 rateKeyOf）
    rateKey(prefix, ...values) { return rateKeyOf(prefix, values); },
    // 定期清理：验证码过期 24 小时后删掉；限流记录留 24 小时（按分钟累计的留到那一分钟整个过去 24 小时：最长的窗口是 24 小时，见 rateWaitOf）；验证码邮件的正文 1 小时后清空（还在排队的不清空，过期就整封不发了）；
    // 发完或失败的邮件 30 天后清掉正文和收件地址，只留“发过一封什么类型的邮件”。
    purgeExpired() {
      const t = clock();
      db.prepare('DELETE FROM email_challenges WHERE expires_at<?').run(isoOf(t - DAY));
      db.prepare('DELETE FROM rate_events WHERE at<?').run(t - DAY);
      db.prepare('DELETE FROM rate_minutes WHERE minute<?').run(rateFromMinute(t, DAY));
      this.dropStaleCodes();
      db.prepare("UPDATE outbox SET body='' WHERE kind='code' AND status<>'queued' AND body<>'' AND created_at<?").run(isoOf(t - 60 * 60 * 1000));
      db.prepare("UPDATE outbox SET body='', to_addr='', headers=NULL WHERE status<>'queued' AND to_addr<>'' AND created_at<?").run(isoOf(t - 30 * DAY));
      // 助手写的、等用户确认的稿 24 小时后删掉
      db.prepare('DELETE FROM form_pending WHERE created_at<?').run(isoOf(t - DAY));
      // 被拒绝、撤回的入驻申请 90 天后整行删掉（邮箱、地址、理由都不留）
      db.prepare("DELETE FROM provider_applications WHERE status IN ('rejected','withdrawn') AND updated_at<?").run(isoOf(t - 90 * DAY));
      // “资料库暂无”的按天统计保存 400 天（按日本时间的日期）
      db.prepare('DELETE FROM kb_gaps WHERE day<?').run(KB_GAP_KEEP_FROM(t));
      // 过期的助手租约（进程崩了没放开的）
      db.prepare('DELETE FROM chat_leases WHERE expires_at<=?').run(t);
    },
    // 保存期限（RETENTION，见 src/store-common.js）。按批删：每批最多 batch 行、一条语句或一个短事务，一次最多 maxBatches 批（删不完的下一轮接着删），
    // 不会一次锁住库很久。由定时任务（npm start 的每分钟一轮，或 npm run jobs）调；返回每种删了几行（不带内容）。
    // 哪几张表、什么条件、按什么先后：src/store-common.js 的 RETENTION_TABLES、RETENTION_PICKS（两种存储同一份）。每批按（时间列, 主键）的先后删过期的
    // 前 batch 行，下一批从上一批删掉的最后一行往后接着删（时间列 >= 那一行的时间，再按（时间列, 主键）比），不再每批从头找。积压时删的是最早的那些，
    // 两种存储删的是同样的行（时间列是日期的提醒记录和每人每天的助手花费只按日期排：同一天的行一轮删不完时删哪几行两边可以不一样，
    // 见 src/store-common.js 的 RETENTION_TABLES）（2026-12-11；原来每批都是“过期的前 batch 行”、不排序：PostgreSQL 上后面的批要从头跨过前面刚删的行，
    // 同一时刻的几行删哪几行两边也不一样（SQLite 按索引里的 rowid、PostgreSQL 按堆里的位置）；docs/loadtest-2026-12.md 第 4 节）。
    applyRetention(o) {
      o = o || {};
      const batch = o.batch || 500, maxBatches = o.maxBatches || 20, cuts = retentionCuts(clock());
      const out = { audit: 0, outbox: 0, reminderSends: 0, reminderMutes: 0, chat: 0, chatRounds: 0, aiUserSpend: 0, aiUsage: 0, inquiries: 0 };
      // 每批一条语句（自动提交），RETURNING 删掉的行的（时间列, 主键）
      for (const [k, table, cols, , where] of RETENTION_TABLES) {
        let last = null;
        for (let i = 0; i < maxBatches; i++) {
          const rows = db.prepare(retentionSql.del(table, cols, where, !!last)).all(cuts[k], ...(last ? afterArgs(cols, last) : []), batch);
          out[k] += rows.length;
          if (rows.length < batch) break;
          last = lastKeyOf(rows, cols);
        }
      }
      // 咨询（最后一次动静之后 24 个月，连同回复和行政书士的核对一起删；用户和服务商两边都看不到了，操作记录里带咨询 id 的几条只留 13 个月，早就删掉了）
      // 和对话里过期的几轮：每批先按（时间列, 主键）取出接着上一批往后的前 batch 行，一个事务里处理
      for (const [k, sql, cols] of RETENTION_PICKS) {
        let last = null;
        for (let i = 0; i < maxBatches; i++) {
          const rows = db.prepare(retentionSql.pick(sql, cols, !!last)).all(cuts[k], ...(last ? afterArgs(cols, last) : []), batch);
          this.tx(() => {
            for (const r of rows) {
              if (k === 'inquiries') {
                db.prepare('DELETE FROM replies WHERE inquiry_id=?').run(r.id);
                db.prepare('DELETE FROM form_reviews WHERE inquiry_id=?').run(r.id);
                db.prepare('DELETE FROM inquiries WHERE id=?').run(r.id);
                continue;
              }
              // 超过 12 个月的几轮删掉；一轮都不剩（或对不上）的整行删掉（src/store-common.js 的 trimChat）
              const kept = trimChat(r, cuts.chatRounds);
              if (!kept) db.prepare('DELETE FROM chat_history WHERE user_id=?').run(r.user_id);
              else db.prepare('UPDATE chat_history SET messages=?, round_times=?, oldest_at=? WHERE user_id=?').run(JSON.stringify(kept.messages), JSON.stringify(kept.times), kept.times[0], r.user_id);
            }
          });
          out[k] += rows.length;
          if (rows.length < batch) break;
          last = cols.map((c) => rows[rows.length - 1][c]);
        }
      }
      return out;
    },
    audit(action, detail) { log(null, action, detail); },
    // 留痕记录（测试和运维排查用，不经接口对外）
    auditRows() { return db.prepare('SELECT at, user_id AS userId, action, detail FROM audit ORDER BY id').all(); },
    auditCount() { return db.prepare('SELECT COUNT(*) AS n FROM audit').get().n; },
  };
};
module.exports.retentionSql = retentionSql;
