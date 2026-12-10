// 限流、留痕、定期清理和保存期限。
// SQLite 版；PostgreSQL 版是 src/store/pg/maintenance.js（同样的方法、参数、返回值和错误，并排看）。
// purgeExpired（过期的验证码、限流记录、发完的邮件正文等）和 applyRetention（按 store-common 的 RETENTION 分批删）由定时任务调（src/jobs.js）。
// 由 src/store.js 的 createSqliteStore 拼进 impl：c 是各块共用的东西（db、now、log、mustUser…，见那里），方法里的 this 是拼好的整个 impl。
// 规则（事务回调必须同步、有名字的方法、按账号写之前 mustUser）见 src/store.js 开头。
const { DAY, KB_GAP_KEEP_FROM, jstToday, RETENTION, monthsBefore, isoOf, hash, trimChat, minuteOf, rateFromMinute, rateWaitOf } = require('../../store-common');

module.exports = function maintenanceArea(c) {
  const { db, clock, log } = c;
  return {
    // ---- 限流 ----
    // rules：[{ key, max, windowMs, perMinute? }]，key 的冒号后面是哈希（不放来源地址和邮箱的原文）。
    // 任何一条满了就返回还要等多少秒，这次不计数；都没满才给每个 key 记一次，返回 0。
    // 按行数的规则（默认）每次在 rate_events 写一行；perMinute 的规则在 rate_minutes 这一分钟的那一行上加 1（没有就建，INSERT … ON CONFLICT DO UPDATE），
    // 窗口和要等的秒数的算法见 src/store-common.js 的 rateWaitOf。同一个 key 两种规则都有时两边各记一次（每条规则只数自己那一边）。
    hit(rules) {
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
    // 几个值各自哈希后用冒号连起来（例如 来源地址 + 邮箱）；删除账号、解除邮箱时按其中一段找出来删掉
    rateKey(prefix, ...values) { return prefix + ':' + values.map((v) => hash(String(v))).join(':'); },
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
    // 保存期限（RETENTION，见 src/store-common.js）。按批删：每批最多 batch 行、一个短事务，一次最多 maxBatches 批（删不完的下一轮接着删），
    // 不会一次锁住库很久。由定时任务（npm start 的每分钟一轮，或 npm run jobs）调；返回每种删了几行（不带内容）。
    applyRetention(o) {
      o = o || {};
      const batch = o.batch || 500, maxBatches = o.maxBatches || 20, t = clock();
      const iso = (ms) => isoOf(ms), day = (ms) => jstToday(ms);
      const del = (sql, ...args) => {
        let n = 0;
        for (let i = 0; i < maxBatches; i++) { const c = db.prepare(sql).run(...args, batch).changes; n += c; if (c < batch) break; }
        return n;
      };
      const chatCut = iso(monthsBefore(t, RETENTION.chatMonths));
      const out = {
        audit: del('DELETE FROM audit WHERE id IN (SELECT id FROM audit WHERE at<? LIMIT ?)', iso(monthsBefore(t, RETENTION.auditMonths))),
        // 还在排队的不删（照常发或放弃之后再按期限删）
        outbox: del("DELETE FROM outbox WHERE id IN (SELECT id FROM outbox WHERE created_at<? AND status<>'queued' LIMIT ?)", iso(monthsBefore(t, RETENTION.outboxRowMonths))),
        // 到期日（日本时间的日历日）以后 13 个月：这一档早就不会再发，去重用不上了
        reminderSends: del('DELETE FROM reminder_sends WHERE rowid IN (SELECT rowid FROM reminder_sends WHERE due<? LIMIT ?)', day(monthsBefore(t, RETENTION.reminderMonthsAfterDue))),
        // 助手对话：最后一次对话已经超过 12 个月的整行删掉；还在用的，删掉超过 12 个月的那几轮
        chat: del('DELETE FROM chat_history WHERE user_id IN (SELECT user_id FROM chat_history WHERE updated_at<? LIMIT ?)', chatCut),
        chatRounds: 0,
        aiUserSpend: del('DELETE FROM ai_user_spend WHERE rowid IN (SELECT rowid FROM ai_user_spend WHERE day<? LIMIT ?)', day(t - (RETENTION.aiUserSpendDays - 1) * DAY)),
        aiUsage: del('DELETE FROM ai_usage WHERE rowid IN (SELECT rowid FROM ai_usage WHERE day<? LIMIT ?)', day(t - (RETENTION.aiUsageDays - 1) * DAY)),
        inquiries: 0
      };
      // 咨询：最后一次动静之后 24 个月，连同回复和行政书士的核对一起删（一批一个事务）。用户和服务商两边都看不到了；
      // 操作记录里带咨询 id 的几条只留 13 个月，早就删掉了。
      const inqCut = iso(monthsBefore(t, RETENTION.inquiryMonths));
      for (let i = 0; i < maxBatches; i++) {
        const ids = db.prepare('SELECT id FROM inquiries WHERE last_at<? LIMIT ?').all(inqCut, batch).map((r) => r.id);
        this.tx(() => {
          for (const id of ids) {
            db.prepare('DELETE FROM replies WHERE inquiry_id=?').run(id);
            db.prepare('DELETE FROM form_reviews WHERE inquiry_id=?').run(id);
            db.prepare('DELETE FROM inquiries WHERE id=?').run(id);
          }
        });
        out.inquiries += ids.length;
        if (ids.length < batch) break;
      }
      for (let i = 0; i < maxBatches; i++) {
        const rows = db.prepare('SELECT user_id, messages, round_times FROM chat_history WHERE oldest_at<? LIMIT ?').all(chatCut, batch);
        this.tx(() => {
          for (const r of rows) {
            // 超过 12 个月的几轮删掉；一轮都不剩（或对不上）的整行删掉（src/store-common.js 的 trimChat）
            const k = trimChat(r, chatCut);
            if (!k) db.prepare('DELETE FROM chat_history WHERE user_id=?').run(r.user_id);
            else db.prepare('UPDATE chat_history SET messages=?, round_times=?, oldest_at=? WHERE user_id=?').run(JSON.stringify(k.messages), JSON.stringify(k.times), k.times[0], r.user_id);
            out.chatRounds++;
          }
        });
        if (rows.length < batch) break;
      }
      return out;
    },
    audit(action, detail) { log(null, action, detail); },
    // 留痕记录（测试和运维排查用，不经接口对外）
    auditRows() { return db.prepare('SELECT at, user_id AS userId, action, detail FROM audit ORDER BY id').all(); },
    auditCount() { return db.prepare('SELECT COUNT(*) AS n FROM audit').get().n; },
  };
};
