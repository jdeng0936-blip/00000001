// 账号和登录：建号、令牌、条款同意、保存概况（带版本号和完成日期）、删号、别的设备的登录。
// PostgreSQL 版；SQLite 版是 src/store/sqlite/users.js（同样的方法、参数、返回值和错误，并排看）。
// 先查再写的办法（编号见 src/store-pg.js 开头）：
//   - deleteUser：① users 那一行 FOR UPDATE，再把这个账号的咨询 FOR UPDATE（回复、核对没有 user_id，同时来的 addReply、saveFormReview 要么先提交、
//     这里看得见一起删，要么等这里提交后什么都不写；003 号迁移另加了 replies、form_reviews → inquiries 的外键 ON DELETE CASCADE 兜底），再逐表删；
//     同时写进来的按账号的行要么等删完（外键检查要锁 users 那一行）后因外键失败（clean 换成 goneError：404、code 'gone'，服务器答 401“需要登录”），
//     要么先写完再被删掉。SQLite 那边在同一个方法里先查 users（mustUser），抛同一个错。
//   - createSession：① users 那一行 FOR NO KEY UPDATE（同一个账号的找回一个一个来，最多留 MAX_SESSIONS 个；不挡外键检查）。
//   - createSessionWithMail（找回登录）：传了 email 时 ① user_emails 那一行 FOR SHARE，邮箱此刻仍绑在这个账号上才发令牌（原来在调用方先查）。
//   - saveUser：② 一条带版本号的条件 UPDATE；带 doneLog 时完成日期和“已完成”在同一个事务里写（原来在调用方分两步）。
//   - renewConsent：看 UPDATE users 改到没有（账号不在抛 goneError）。revokeOtherSessions：① 或在一个事务里先锁再改。
// 由 src/store-pg.js 的 ops 拼进 o：c 是各块共用的东西（q、one、all、run、o…，见那里）；o 是拼好的整套方法，o.tx(async (t) => …) 的 t 是绑在事务那个连接上的一套。
// 连接、事务和重试的规则见 src/store-pg.js 开头。
const crypto = require('node:crypto');
const { EMPTY_PROFILE, MAX_SESSIONS, hash, newToken, same, row, goneError } = require('../../store-common');

module.exports = function usersArea(c) {
  const { o, q, one, all, clock, now } = c;
  return {
    // ---- 用户 ----
    async createUser(consentVersion) {
      const id = crypto.randomUUID(), token = newToken();
      await o.tx(async (t) => {
        await t._q('INSERT INTO users (id,token_hash,created_at,consent_version,consent_at,profile,done,plan,auth) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)', [id, hash(token), now(), consentVersion || 'test', now(), JSON.stringify(EMPTY_PROFILE), '{}', '{}', JSON.stringify({ mail: false, cal: false, push: false })]);
        await t._log(id, 'user.create', { consentVersion: consentVersion || 'test' });
      });
      return Object.assign(await o.getUser(id), { token });
    },
    async getUser(id) { return row(await one('SELECT * FROM users WHERE id=$1', [id])); },
    async checkToken(id, token) {
      const u = await one('SELECT token_hash FROM users WHERE id=$1', [id]);
      if (!u || typeof token !== 'string') return false;
      const h = hash(token);
      if (same(u.token_hash, h)) return true;
      const s = await one('SELECT last_used_at FROM sessions WHERE token_hash=$1 AND user_id=$2', [h, id]);
      if (!s) return false;
      // 最后使用时间只用来给用户看“哪台设备还在用”，一分钟最多写一次
      if (!s.last_used_at || Date.parse(s.last_used_at) < clock() - 60 * 1000) await q('UPDATE sessions SET last_used_at=$1 WHERE token_hash=$2', [now(), h]);
      return true;
    },
    async renewConsent(id, version) {
      await o.tx(async (t) => {
        // 账号不在（删号和这次请求同时发生）：什么都不写（留痕也不写），抛 goneError
        if ((await t._run('UPDATE users SET consent_version=$1, consent_at=$2 WHERE id=$3', [version, now(), id])) !== 1) throw goneError();
        await t._log(id, 'consent.renew', { consentVersion: version });
      });
    },
    async saveUser(u, action, detail, expected, doneLog) {
      return o.tx(async (t) => {
        const vals = [JSON.stringify(u.profile), JSON.stringify(u.done), JSON.stringify(u.plan), JSON.stringify(u.auth), u.id];
        const r = expected == null ? await t._q('UPDATE users SET profile=$1, done=$2, plan=$3, auth=$4, version=version+1 WHERE id=$5 RETURNING version', vals)
          : await t._q('UPDATE users SET profile=$1, done=$2, plan=$3, auth=$4, version=version+1 WHERE id=$5 AND version=$6 RETURNING version', [...vals, expected]);
        if (r.rowCount !== 1) return null;
        u.version = r.rows[0].version;
        await t._log(u.id, action, detail);
        // 完成日期和概况在同一个事务里（users 那一行已经被这条 UPDATE 锁住，redateDone 的 FOR SHARE 要等它提交）
        if (doneLog) {
          for (const x of doneLog.set || []) {
            if (x.keep) await t._q('INSERT INTO done_log (user_id, node_id, done_on, due_on) VALUES ($1,$2,$3,$4) ON CONFLICT (user_id, node_id) DO NOTHING', [u.id, x.nodeId, x.doneOn, x.dueOn || null]);
            else await t.logDone(u.id, x.nodeId, x.dueOn, x.doneOn);
          }
          for (const k of doneLog.unset || []) await t.unlogDone(u.id, k);
        }
        return u.version;
      });
    },
    // 删除账号：一个事务里删掉全部数据，并把留痕表里这个用户的痕迹抹掉（和 SQLite 那边逐条一样；外键 ON DELETE CASCADE 只是兜底）
    async deleteUser(id) {
      await o.tx(async (t) => {
        await t._q('SELECT 1 FROM users WHERE id=$1 FOR UPDATE', [id]);
        // 咨询那几行也先锁住（FOR UPDATE）：同时来的服务商回复（addReply）、核对和确认文书（saveFormReview、confirm/unconfirmFormReview）
        // 都先锁同一行，要么在这之前提交（它写的回复、核对、留痕下面看得见、一起删），要么等这里提交后发现咨询已经没了、什么都不写。
        // 不锁的话，这里删回复时还看不见对方没提交的那一行，删完咨询它才提交，留下没有主人的回复和没清掉详情的留痕。
        // 003 号迁移另给 replies、form_reviews 加了指向 inquiries 的外键（ON DELETE CASCADE）兜底
        for (const x of await t._all('SELECT id FROM inquiries WHERE user_id=$1 ORDER BY seq FOR UPDATE', [id])) {
          await t._q('DELETE FROM replies WHERE inquiry_id=$1', [x.id]);
          await t._q('DELETE FROM form_reviews WHERE inquiry_id=$1', [x.id]);
          await t._q("UPDATE audit SET detail=NULL WHERE action IN ('inquiry.reply','form.review.save','form.review.confirm','form.review.unconfirm') AND detail=$1", [JSON.stringify({ id: x.id })]);
        }
        for (const tb of ['form_drafts', 'form_pending', 'inquiries', 'events', 'done_log', 'ledger_items', 'exam_plans', 'exam_results', 'chat_history', 'ai_user_spend', 'chat_leases', 'reminder_mutes']) await t._q('DELETE FROM ' + tb + ' WHERE user_id=$1', [id]);
        const em = await t._one('SELECT email FROM user_emails WHERE user_id=$1', [id]);
        const addr = em ? em.email : '';
        await t._q('DELETE FROM sessions WHERE user_id=$1', [id]);
        await t._q('DELETE FROM email_challenges WHERE user_id=$1', [id]);
        await t._q('DELETE FROM outbox WHERE user_id=$1', [id]);
        if (addr) {
          await t._q('DELETE FROM email_challenges WHERE email=$1', [addr]);
          await t._q('DELETE FROM outbox WHERE to_addr=$1', [addr]);
        }
        await t._q('DELETE FROM user_emails WHERE user_id=$1', [id]);
        await t._q('DELETE FROM reminder_sends WHERE user_id=$1', [id]);
        for (const v of [id].concat(addr ? [addr] : [])) await t._dropRate(v);
        await t._q('DELETE FROM users WHERE id=$1', [id]);
        await t._q('UPDATE audit SET user_id=NULL, detail=NULL WHERE user_id=$1', [id]);
        await t._log(null, 'user.delete');
      });
    },
    // ---- 别的设备的登录 ----
    async createSession(userId, via) {
      const token = newToken();
      await o.tx(async (t) => {
        // 同一个账号的找回登录一个一个来（users 那一行 FOR NO KEY UPDATE：不挡按账号写入的外键检查，挡同时的 createSession 和 deleteUser），
        // 最多留 MAX_SESSIONS 个，几台机器同时找回也不会多出来
        await t._q('SELECT 1 FROM users WHERE id=$1 FOR NO KEY UPDATE', [userId]);
        await t._q('INSERT INTO sessions (token_hash, user_id, created_at, last_used_at, via) VALUES ($1,$2,$3,$4,$5)', [hash(token), userId, now(), null, via]);
        await t._q('DELETE FROM sessions WHERE user_id=$1 AND token_hash NOT IN (SELECT token_hash FROM sessions WHERE user_id=$1 ORDER BY created_at DESC, seq DESC LIMIT $2)', [userId, MAX_SESSIONS]);
        await t._log(userId, 'session.recover');
      });
      return token;
    },
    async sessionOf(userId, token) {
      const u = await one('SELECT token_hash, created_at FROM users WHERE id=$1', [userId]);
      if (!u || typeof token !== 'string') return null;
      const h = hash(token);
      if (same(u.token_hash, h)) return { via: 'signup', createdAt: u.created_at };
      const s = await one('SELECT via, created_at FROM sessions WHERE token_hash=$1 AND user_id=$2', [h, userId]);
      return s ? { via: s.via, createdAt: s.created_at } : null;
    },
    async listSessions(userId, token) {
      const u = await one('SELECT token_hash, created_at FROM users WHERE id=$1', [userId]);
      if (!u) return [];
      const h = typeof token === 'string' ? hash(token) : '';
      const out = u.token_hash.startsWith('revoked:') ? [] : [{ createdAt: u.created_at, lastUsedAt: null, via: 'signup', current: same(u.token_hash, h) }];
      for (const s of await all('SELECT token_hash, created_at, last_used_at, via FROM sessions WHERE user_id=$1 ORDER BY created_at, seq', [userId])) out.push({ createdAt: s.created_at, lastUsedAt: s.last_used_at, via: s.via, current: same(s.token_hash, h) });
      return out;
    },
    async revokeOtherSessions(userId, token) {
      if (typeof token !== 'string') return 0;
      const h = hash(token);
      return o.tx(async (t) => {
        const u = await t._one('SELECT token_hash FROM users WHERE id=$1 FOR UPDATE', [userId]);
        if (!u) return 0;
        let n = await t._run('DELETE FROM sessions WHERE user_id=$1 AND token_hash<>$2', [userId, h]);
        if (!same(u.token_hash, h) && !u.token_hash.startsWith('revoked:')) { await t._q('UPDATE users SET token_hash=$1 WHERE id=$2', ['revoked:' + newToken(), userId]); n++; }
        await t._log(userId, 'session.revoke', { count: n });
        return n;
      });
    },
    async createSessionWithMail(userId, via, mail, email) {
      return o.tx(async (t) => {
        // 邮箱此刻仍绑在这个账号上：锁住 user_emails 那一行（FOR SHARE），解除、换绑、删号要等这个事务提交，或者这里先看到它们的结果
        if (email != null) {
          const b = await t._one('SELECT user_id FROM user_emails WHERE email=$1 FOR SHARE', [email]);
          if (!b || b.user_id !== userId) return null;
        }
        const token = await t.createSession(userId, via); await t.enqueueMail(mail); return token;
      });
    },
  };
};
