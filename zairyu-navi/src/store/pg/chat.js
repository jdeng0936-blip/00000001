// 助手：对话历史、用量和花费、“资料库暂无”的按天统计、“一个账号同时只答一句”的租约和预留的花费。
// PostgreSQL 版；SQLite 版是 src/store/sqlite/chat.js（同样的方法、参数、返回值和错误，并排看）。
// 先查再写的办法（编号见 src/store-pg.js 开头）：
//   - 助手“同一个账号同一时间只答一句”（claimChat）：一条 INSERT INTO chat_leases … ON CONFLICT (user_id) DO UPDATE … WHERE 已过期，占到看 rowCount。
//     租约带过期时间（总时限 + 60 秒，进程崩了也会放开），放开（releaseChat）只删 holder 对得上的那一行。原来是网页进程内存里的集合，挡不住两台机器。
//   - 花费上限（admitChat）：④ 全站一把锁（ai-admit），锁住以后算“已经记下的 + 别的没过期的租约预留的”，判断通过才把这一句的预留记上。
//     全站最多超出一句（每句实际花费不超过预留时），每个账号最多超出一句；上界的推导写在 src/aicost.js 开头。
//   - recordAiUsage、bumpKbGap、saveChat：③ ON CONFLICT DO UPDATE（累计在一条语句里做）。
//   - saveChat、recordAiUsage 的“账号还在不在”：① users 那一行 FOR SHARE（和 deleteUser 的 FOR UPDATE 互斥）+ ⑤。
// 由 src/store-pg.js 的 ops 拼进 o：c 是各块共用的东西（q、one、all、run、o…，见那里）；o 是拼好的整套方法，o.tx(async (t) => …) 的 t 是绑在事务那个连接上的一套。
// 连接、事务和重试的规则见 src/store-pg.js 开头。
const { jsonOr, aiUsageRow, chatTimes, CHAT_LEASE_MIN_MS, KB_GAP_OK } = require('../../store-common');

module.exports = function chatArea(c) {
  const { o, q, one, all, run, clock, now } = c;
  return {
    // ---- 助手的对话历史 ----
    async getChat(userId) {
      const r = await one('SELECT messages FROM chat_history WHERE user_id=$1', [userId]);
      if (!r) return [];
      try { const m = JSON.parse(r.messages); return Array.isArray(m) ? m : []; } catch (e) { return []; }
    },
    async saveChat(userId, messages, opts2) {
      if (!messages || !messages.length) { await q('DELETE FROM chat_history WHERE user_id=$1', [userId]); return true; }
      return o.tx(async (t) => {
        if (!await t._one('SELECT 1 FROM users WHERE id=$1 FOR SHARE', [userId])) return false;
        const r = await t._one('SELECT round_times, updated_at FROM chat_history WHERE user_id=$1 FOR UPDATE', [userId]);
        const ts = now(), times = chatTimes(r, messages, opts2, ts);
        await t._q('INSERT INTO chat_history (user_id, messages, updated_at, round_times, oldest_at) VALUES ($1,$2,$3,$4,$5) ON CONFLICT (user_id) DO UPDATE SET messages=excluded.messages, updated_at=excluded.updated_at, round_times=excluded.round_times, oldest_at=excluded.oldest_at',
          [userId, JSON.stringify(messages), ts, JSON.stringify(times), times[0]]);
        return undefined;
      });
    },
    async chatRoundTimes(userId) { const r = await one('SELECT round_times FROM chat_history WHERE user_id=$1', [userId]); return r ? jsonOr(r.round_times, []) : []; },
    async clearChat(userId) { return (await run('DELETE FROM chat_history WHERE user_id=$1', [userId])) > 0; },
    // ---- 助手的用量和花费 ----
    async recordAiUsage(userId, dayStr, model, u, costMicro, downgraded) {
      const n = (k) => (u && Number.isFinite(u[k]) ? Math.max(0, Math.round(u[k])) : 0), c = Math.max(0, Math.round(costMicro || 0)), ts = now();
      await o.tx(async (t) => {
        await t._q('INSERT INTO ai_usage (day, model, chats, requests, input_tokens, output_tokens, cache_write_tokens, cache_read_tokens, cost_micro, downgraded, created_at) VALUES ($1,$2,1,$3,$4,$5,$6,$7,$8,$9,$10) ' +
          'ON CONFLICT (day, model) DO UPDATE SET chats=ai_usage.chats+1, requests=ai_usage.requests+excluded.requests, input_tokens=ai_usage.input_tokens+excluded.input_tokens, output_tokens=ai_usage.output_tokens+excluded.output_tokens, ' +
          'cache_write_tokens=ai_usage.cache_write_tokens+excluded.cache_write_tokens, cache_read_tokens=ai_usage.cache_read_tokens+excluded.cache_read_tokens, cost_micro=ai_usage.cost_micro+excluded.cost_micro, downgraded=ai_usage.downgraded+excluded.downgraded',
        [dayStr, String(model).slice(0, 80), n('requests'), n('input_tokens'), n('output_tokens'), n('cache_creation_input_tokens'), n('cache_read_input_tokens'), c, downgraded ? 1 : 0, ts]);
        if (userId && await t._one('SELECT 1 FROM users WHERE id=$1 FOR SHARE', [userId])) {
          await t._q('INSERT INTO ai_user_spend (user_id, day, cost_micro, chats, created_at) VALUES ($1,$2,$3,1,$4) ON CONFLICT (user_id, day) DO UPDATE SET cost_micro=ai_user_spend.cost_micro+excluded.cost_micro, chats=ai_user_spend.chats+1', [userId, dayStr, c, ts]);
        }
      });
    },
    async aiSpend(dayStr, monthStart, userId) {
      const sum = async (sql, a) => ((await one(sql, a)) || {}).n || 0;
      return {
        day: await sum('SELECT SUM(cost_micro) AS n FROM ai_usage WHERE day=$1', [dayStr]),
        month: await sum('SELECT SUM(cost_micro) AS n FROM ai_usage WHERE day>=$1 AND day<=$2', [monthStart, dayStr]),
        user: userId ? await sum('SELECT cost_micro AS n FROM ai_user_spend WHERE user_id=$1 AND day=$2', [userId, dayStr]) : 0
      };
    },
    async listAiUsage(from, to) {
      return (await all('SELECT day, model, chats, requests, input_tokens, output_tokens, cache_write_tokens, cache_read_tokens, cost_micro, downgraded FROM ai_usage WHERE day>=$1 AND day<=$2 ORDER BY day DESC, model', [from, to])).map(aiUsageRow);
    },
    // ---- “资料库暂无”的按天统计 ----
    async bumpKbGap(dayStr, category, nodes) {
      if (!KB_GAP_OK(dayStr, category, nodes)) throw new Error('kb_gaps 的值不对');
      await q('INSERT INTO kb_gaps (day, category, nodes, n) VALUES ($1,$2,$3,1) ON CONFLICT (day, category, nodes) DO UPDATE SET n=kb_gaps.n+1', [dayStr, category, nodes]);
    },
    async listKbGaps(from, to) { return (await all('SELECT day, category, nodes, n FROM kb_gaps WHERE day>=$1 AND day<=$2 ORDER BY day DESC, category, nodes', [from, to])).map((r) => ({ day: r.day, category: r.category, nodes: r.nodes, n: r.n })); },
    // ---- 助手的租约和预留的花费（chat_leases，见 src/store/sqlite/chat.js 的同名方法） ----
    // 一条 INSERT … ON CONFLICT DO UPDATE … WHERE 已过期：几台机器同时占同一个账号，只有一条语句占到（冲突的那一行被锁住、按最新的版本再判断 WHERE）
    async claimChat(userId, holder, ttlMs) {
      const ts = clock(), exp = ts + Math.max(CHAT_LEASE_MIN_MS, ttlMs | 0);
      return (await run('INSERT INTO chat_leases (user_id, holder, reserve_micro, expires_at, created_at) VALUES ($1,$2,0,$3,$4) ON CONFLICT (user_id) DO UPDATE SET holder=excluded.holder, reserve_micro=0, expires_at=excluded.expires_at, created_at=excluded.created_at WHERE chat_leases.expires_at<=$5',
        [userId, String(holder), exp, now(), ts])) === 1;
    },
    // 全站一把 advisory lock（④，ai-admit）：判断和预留一个一个来，两台机器不会都按“还没人预留”放行。只在开始回答前拿一下（一个短事务），不影响回答本身
    async admitChat(userId, holder, dayStr, monthStart, decide, reserveMicro) {
      return o.tx(async (t) => {
        await t._lock('ai-admit', 'all');
        const ts = clock();
        const reserved = (await t._one('SELECT COALESCE(SUM(reserve_micro), 0) AS n FROM chat_leases WHERE expires_at>$1 AND NOT (user_id=$2 AND holder=$3)', [ts, userId, String(holder)])).n;
        const dec = decide(Object.assign(await t.aiSpend(dayStr, monthStart, userId), { reserved }));
        if (dec && dec.ok) await t._q('UPDATE chat_leases SET reserve_micro=$1 WHERE user_id=$2 AND holder=$3', [Math.max(0, Math.round(reserveMicro || 0)), userId, String(holder)]);
        return dec;
      });
    },
    async releaseChat(userId, holder) { return (await run('DELETE FROM chat_leases WHERE user_id=$1 AND holder=$2', [userId, String(holder)])) === 1; },
  };
};
