// 助手：对话历史、用量和花费、“资料库暂无”的按天统计、“一个账号同时只答一句”的租约和预留的花费。
// SQLite 版；PostgreSQL 版是 src/store/pg/chat.js（同样的方法、参数、返回值和错误，并排看）。
// saveChat、recordAiUsage 在同一个方法里确认账号还在（不在就不写）。claimChat、admitChat 和 PostgreSQL 的同名方法行为一样（上界的推导在 src/aicost.js 开头）。
// 由 src/store.js 的 createSqliteStore 拼进 impl：c 是各块共用的东西（db、now、log、mustUser…，见那里），方法里的 this 是拼好的整个 impl。
// 规则（事务回调必须同步、有名字的方法、按账号写之前 mustUser）见 src/store.js 开头。
const { jsonOr, aiUsageRow, chatTimes, CHAT_LEASE_MIN_MS } = require('../../store-common');

module.exports = function chatArea(c) {
  const { db, clock, now, mustUser } = c;
  return {
    // ---- 助手的对话历史 ----
    // 内容不进留痕；删除账号时一并删掉（deleteUser）。存进来的已经按整轮裁剪过。
    getChat(userId) {
      const r = db.prepare('SELECT messages FROM chat_history WHERE user_id=?').get(userId);
      if (!r) return [];
      try { const m = JSON.parse(r.messages); return Array.isArray(m) ? m : []; } catch (e) { return []; }
    },
    // opts.newRound：这次保存比上次多了一轮（新问的一句）。每一轮开始的时间记在 round_times（和存着的几轮从后往前对齐），
    // 最早的一个记在 oldest_at：保存期限到了按轮删（applyRetention）。缺时间的轮（旧行）按上次保存的时间补。
    // 账号已经删了（例如这一轮回答的中途被删）就不写，返回 false：查和写在同一个方法里，调用方不用先 getUser（换 store-pg 时两次往返之间会插进删除）。
    saveChat(userId, messages, opts) {
      if (!messages || !messages.length) { db.prepare('DELETE FROM chat_history WHERE user_id=?').run(userId); return true; }
      if (!db.prepare('SELECT 1 FROM users WHERE id=?').get(userId)) return false;
      const r = db.prepare('SELECT round_times, updated_at FROM chat_history WHERE user_id=?').get(userId);
      const t = now(), times = chatTimes(r, messages, opts, t);
      db.prepare('INSERT INTO chat_history (user_id, messages, updated_at, round_times, oldest_at) VALUES (?,?,?,?,?) ON CONFLICT(user_id) DO UPDATE SET messages=excluded.messages, updated_at=excluded.updated_at, round_times=excluded.round_times, oldest_at=excluded.oldest_at')
        .run(userId, JSON.stringify(messages), t, JSON.stringify(times), times[0]);
    },
    // 测试用：每一轮开始的时间
    chatRoundTimes(userId) { const r = db.prepare('SELECT round_times FROM chat_history WHERE user_id=?').get(userId); return r ? jsonOr(r.round_times, []) : []; },
    clearChat(userId) { return db.prepare('DELETE FROM chat_history WHERE user_id=?').run(userId).changes > 0; },
    // ---- 助手的用量和花费（src/aicost.js；不存对话内容） ----
    // 一次对话（含工具循环里的几次请求）用完以后记一笔：按天和模型合计（ai_usage），并记到这个账号当天的花费上（ai_user_spend）。
    // userId 为空、或账号已经删了（这一轮回答的中途被删）时只记全站的：账号在不在由这里在同一个事务里查，调用方不用先 getUser。costMicro 是百万分之一美元（整数）。
    recordAiUsage(userId, day, model, u, costMicro, downgraded) {
      const n = (k) => (u && Number.isFinite(u[k]) ? Math.max(0, Math.round(u[k])) : 0), c = Math.max(0, Math.round(costMicro || 0)), t = now();
      this.tx(() => {
        db.prepare('INSERT INTO ai_usage (day, model, chats, requests, input_tokens, output_tokens, cache_write_tokens, cache_read_tokens, cost_micro, downgraded, created_at) VALUES (?,?,1,?,?,?,?,?,?,?,?) ' +
          'ON CONFLICT (day, model) DO UPDATE SET chats=chats+1, requests=requests+excluded.requests, input_tokens=input_tokens+excluded.input_tokens, output_tokens=output_tokens+excluded.output_tokens, ' +
          'cache_write_tokens=cache_write_tokens+excluded.cache_write_tokens, cache_read_tokens=cache_read_tokens+excluded.cache_read_tokens, cost_micro=cost_micro+excluded.cost_micro, downgraded=downgraded+excluded.downgraded')
          .run(day, String(model).slice(0, 80), n('requests'), n('input_tokens'), n('output_tokens'), n('cache_creation_input_tokens'), n('cache_read_input_tokens'), c, downgraded ? 1 : 0, t);
        if (userId && db.prepare('SELECT 1 FROM users WHERE id=?').get(userId)) db.prepare('INSERT INTO ai_user_spend (user_id, day, cost_micro, chats, created_at) VALUES (?,?,?,1,?) ON CONFLICT (user_id, day) DO UPDATE SET cost_micro=cost_micro+excluded.cost_micro, chats=chats+1').run(userId, day, c, t);
      });
    },
    // 全站这一天、这个月（monthStart 到 day）花了多少；userId 给了的话再加这个账号这一天的。都是百万分之一美元。
    aiSpend(day, monthStart, userId) {
      const sum = (sql, ...a) => (db.prepare(sql).get(...a) || {}).n || 0;
      return {
        day: sum('SELECT SUM(cost_micro) AS n FROM ai_usage WHERE day=?', day),
        month: sum('SELECT SUM(cost_micro) AS n FROM ai_usage WHERE day>=? AND day<=?', monthStart, day),
        user: userId ? sum('SELECT cost_micro AS n FROM ai_user_spend WHERE user_id=? AND day=?', userId, day) : 0
      };
    },
    listAiUsage(from, to) {
      return db.prepare('SELECT day, model, chats, requests, input_tokens, output_tokens, cache_write_tokens, cache_read_tokens, cost_micro, downgraded FROM ai_usage WHERE day>=? AND day<=? ORDER BY day DESC, model').all(from, to).map(aiUsageRow);
    },
    // ---- “资料库暂无”的按天统计（kb_gaps）：只有日期、类别、节点编号和次数 ----
    bumpKbGap(day, category, nodes) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || !/^[A-G?]$/.test(category) || typeof nodes !== 'string' || !/^([0-6]-\d{1,2}(,[0-6]-\d{1,2}){0,9})?$/.test(nodes)) throw new Error('kb_gaps 的值不对');
      db.prepare('INSERT INTO kb_gaps (day, category, nodes, n) VALUES (?,?,?,1) ON CONFLICT (day, category, nodes) DO UPDATE SET n=n+1').run(day, category, nodes);
    },
    listKbGaps(from, to) { return db.prepare('SELECT day, category, nodes, n FROM kb_gaps WHERE day>=? AND day<=? ORDER BY day DESC, category, nodes').all(from, to).map((r) => ({ day: r.day, category: r.category, nodes: r.nodes, n: r.n })); },
    // ---- 助手的租约和预留的花费（chat_leases，1a 第 ④ 项）。几台应用机共用一个库时也只有一句在答 ----
    // 占下这个账号的“正在回答”：没有人占着、或者占着的已经过期（expires_at 到了）就占下，返回 true；有人占着且没过期返回 false。
    // holder：这一句的随机编号（放开、预留花费都要对上它）；ttlMs：多久以后作废，要比一句话最长的回答时间（总时限）长。
    claimChat(userId, holder, ttlMs) {
      return this.tx(() => {
        mustUser(userId);
        const t = clock(), exp = t + Math.max(CHAT_LEASE_MIN_MS, ttlMs | 0);
        return db.prepare('INSERT INTO chat_leases (user_id, holder, reserve_micro, expires_at, created_at) VALUES (?,?,0,?,?) ON CONFLICT (user_id) DO UPDATE SET holder=excluded.holder, reserve_micro=0, expires_at=excluded.expires_at, created_at=excluded.created_at WHERE chat_leases.expires_at<=?')
          .run(userId, String(holder), exp, now(), t).changes === 1;
      });
    },
    // 判断这一句能不能答，能的话预留花费（一步做完，几台应用机同时来也是一个一个判断）。
    // decide(spend) 是纯函数（src/aicost.js 的 decide），spend：{ day, month, user, reserved }，reserved 是别的正在答的句子（没过期的租约）预留的花费合计；
    // 返回 decide 的结果；结果是 ok 时把这一句的 reserve_micro 记成 reserveMicro（租约还是 holder 的才记）。
    admitChat(userId, holder, day, monthStart, decide, reserveMicro) {
      return this.tx(() => {
        const t = clock();
        const reserved = db.prepare('SELECT COALESCE(SUM(reserve_micro), 0) AS n FROM chat_leases WHERE expires_at>? AND NOT (user_id=? AND holder=?)').get(t, userId, String(holder)).n;
        const dec = decide(Object.assign(this.aiSpend(day, monthStart, userId), { reserved }));
        if (dec && dec.ok) db.prepare('UPDATE chat_leases SET reserve_micro=? WHERE user_id=? AND holder=?').run(Math.max(0, Math.round(reserveMicro || 0)), userId, String(holder));
        return dec;
      });
    },
    // 答完（或出错、被拒）放开：只删 holder 对得上的那一行（过期后已经被别的请求接手的不动）。返回删了没有
    releaseChat(userId, holder) { return db.prepare('DELETE FROM chat_leases WHERE user_id=? AND holder=?').run(userId, String(holder)).changes === 1; },
  };
};
