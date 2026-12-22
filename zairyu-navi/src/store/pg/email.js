// 邮箱和验证码：绑定、换绑、解除、验证码、原邮箱的确认、入驻申请邮箱的确认。
// PostgreSQL 版；SQLite 版是 src/store/sqlite/email.js（同样的方法、参数、返回值和错误，并排看）。
// 先查再写的办法（编号见 src/store-pg.js 开头）：
//   - bindEmail（这个邮箱是不是已经绑在别的账号上）：④ 按邮箱加锁，在事务里再查；user_emails.email 本来就是 UNIQUE。
//   - verifyChallenge（次数、用掉）：② 次数 +1 是一条带 attempts<上限 的条件 UPDATE，用掉是 used_at IS NULL 的条件 UPDATE：同一个码同时验只成一次，次数不超过上限。
//   - createProof、createChallenge（登录以后的几种）：写的表（email_challenges、audit）没有指向 users 的外键，先 ① users FOR SHARE（_mustUser），
//     账号不在抛 goneError。删号之后不再写进带着邮箱或账号编号的行。
//   - useProof：② 本来就是一条条件 UPDATE（used_at IS NULL）。
// 由 src/store-pg.js 的 ops 拼进 o：c 是各块共用的东西（q、one、all、run、o…，见那里）；o 是拼好的整套方法，o.tx(async (t) => …) 的 t 是绑在事务那个连接上的一套。
// 连接、事务和重试的规则见 src/store-pg.js 开头。
const crypto = require('node:crypto');
const { MAX_ATTEMPTS, UNAUTH_PURPOSES, isoOf, hash, newToken, same, rateHashWhere } = require('../../store-common');

module.exports = function emailArea(c) {
  const { o, q, one, run, clock, now, findProof, insertChallenge } = c;
  return {
    // ---- 邮箱 ----
    async getEmail(userId) {
      const r = await one('SELECT email, verified_at, remind_opt_in_at FROM user_emails WHERE user_id=$1', [userId]);
      return r ? { email: r.email, verifiedAt: r.verified_at, remindOptIn: !!r.remind_opt_in_at } : null;
    },
    async userByEmail(email) { const r = await one('SELECT user_id FROM user_emails WHERE email=$1', [email]); return r ? r.user_id : null; },
    async bindEmail(userId, email, consentVersion, notice, proof) {
      return o.tx(async (t) => {
        await t._lock('email', email);
        const owner = await t.userByEmail(email);
        if (owner && owner !== userId) return false;
        const old = await t._one('SELECT email FROM user_emails WHERE user_id=$1 FOR UPDATE', [userId]);
        if (old && !await t._useProof(userId, 'change', proof, old.email)) return false;
        if (old && old.email !== email) await t.forgetAddress(userId, old.email, notice);
        if (old && old.email === email) await t._q('UPDATE user_emails SET verified_at=$1, consent_version=$2 WHERE user_id=$3', [now(), consentVersion, userId]);
        else {
          await t._q('DELETE FROM user_emails WHERE user_id=$1', [userId]);
          await t._q('INSERT INTO user_emails (user_id, email, verified_at, consent_version, remind_opt_in_at, unsub_token, bounced_at) VALUES ($1,$2,$3,$4,$5,$6,$7)', [userId, email, now(), consentVersion, null, newToken(), null]);
        }
        await t._log(userId, 'email.bind');
        return true;
      });
    },
    async forgetAddress(userId, addr, notice) {
      await o.tx(async (t) => {
        await t._q('DELETE FROM email_challenges WHERE email=$1', [addr]);
        await t.dropReminderMails(userId, '邮箱已更换或解除');
        await t._q("DELETE FROM outbox WHERE to_addr=$1 AND (status<>'queued' OR kind='code')", [addr]);
        await t._q("UPDATE outbox SET kind='last' WHERE to_addr=$1 AND status NOT IN ('sent','failed','dropped')", [addr]);
        if (notice) await t._insertOutbox(crypto.randomUUID(), userId, 'last', addr, notice.subject, notice.body, null, now());
        await t._dropRate(addr);
      });
    },
    async removeEmail(userId, notice, proof) {
      return o.tx(async (t) => {
        const old = await t._one('SELECT email FROM user_emails WHERE user_id=$1 FOR UPDATE', [userId]);
        if (old && !await t._useProof(userId, 'remove', proof, old.email)) return false;
        await t._q('DELETE FROM email_challenges WHERE user_id=$1', [userId]);
        if (!old) return false;
        await t.forgetAddress(userId, old.email, notice);
        await t._q("DELETE FROM outbox WHERE user_id=$1 AND kind='code'", [userId]);
        await t._q('DELETE FROM user_emails WHERE user_id=$1', [userId]);
        await t._log(userId, 'email.remove');
        return true;
      });
    },
    // ---- 验证码 ----
    async createChallenge(c, ttlMs) {
      const id = crypto.randomUUID(), ts = clock();
      await o.tx(async (t) => {
        // 登录以后发的（绑定、验证原邮箱）：账号要还在（找回、服务商的那几种不登录，userId 可能是服务商，不查）
        if (!UNAUTH_PURPOSES.has(c.purpose) && c.userId) await t._mustUser(c.userId);
        if (!UNAUTH_PURPOSES.has(c.purpose) && c.userId) await t._q('UPDATE email_challenges SET used_at=$1 WHERE used_at IS NULL AND purpose=$2 AND user_id=$3', [isoOf(ts), c.purpose, c.userId]);
        await t._insertChallenge(id, c.purpose, c.userId || null, c.email, hash(id + ':' + (c.code || newToken())), isoOf(ts + ttlMs), isoOf(ts));
      });
      return id;
    },
    async verifyChallenge(id, purpose, code, userId) {
      const ts = isoOf(clock());
      const hit = (await run('UPDATE email_challenges SET attempts=attempts+1 WHERE id=$1 AND purpose=$2 AND used_at IS NULL AND expires_at>$3 AND attempts<$4', [String(id), purpose, ts, MAX_ATTEMPTS])) === 1;
      const c = await one('SELECT user_id, email, code_hash FROM email_challenges WHERE id=$1', [String(id)]);
      const ok = same(c ? c.code_hash : hash('none'), hash(String(id) + ':' + String(code)));
      if (!hit || !c || !ok) return null;
      if (!UNAUTH_PURPOSES.has(purpose) && c.user_id !== userId) return null;
      if ((await run('UPDATE email_challenges SET used_at=$1 WHERE id=$2 AND used_at IS NULL', [ts, String(id)])) !== 1) return null;
      await q("UPDATE email_challenges SET used_at=$1 WHERE used_at IS NULL AND purpose=$2 AND email=$3 AND (purpose IN ('recover','papply','pclaim') OR user_id=$4)", [ts, purpose, c.email, c.user_id || '']);
      return { userId: c.user_id, email: c.email };
    },
    async createProof(userId, email, action, ttlMs) {
      const token = newToken(), ts = clock();
      return o.tx(async (t) => {
        await t._mustUser(userId);
        await t._q('UPDATE email_challenges SET used_at=$1 WHERE used_at IS NULL AND purpose=$2 AND user_id=$3', [isoOf(ts), 'ok-' + action, userId]);
        await t._insertChallenge(crypto.randomUUID(), 'ok-' + action, userId, email, hash('proof:' + token), isoOf(ts + ttlMs), isoOf(ts));
        await t._log(userId, 'email.confirm', { action });
        return token;
      });
    },
    async proofOk(userId, action, token) {
      const cur = await one('SELECT email FROM user_emails WHERE user_id=$1', [userId]);
      return !!cur && !!await findProof(userId, action, token, cur.email);
    },
    async createApplyProof(appId, email, ttlMs) {
      const token = newToken(), ts = clock();
      await insertChallenge(crypto.randomUUID(), 'ok-papply', appId, email, hash('proof:' + token), isoOf(ts + ttlMs), isoOf(ts));
      return token;
    },
    async applyProofOk(appId, token) {
      if (typeof token !== 'string' || !token || token.length > 100) return false;
      const a = await one('SELECT email FROM provider_applications WHERE id=$1', [String(appId)]);
      return !!a && !!await one("SELECT 1 FROM email_challenges WHERE code_hash=$1 AND purpose='ok-papply' AND user_id=$2 AND email=$3 AND expires_at>$4", [hash('proof:' + token), String(appId), a.email, isoOf(clock())]);
    },
    async emailFootprint(userId, email) {
      const n = async (sql, a) => (await one(sql, a)).n;
      // 限流记录：key 里第一个或第二个哈希是这个账号或这个邮箱的（和 dropRate 一样按表达式索引找，见 src/store-common.js 的 rateKeyOf）
      const rateWhere = rateHashWhere('strpos', '$1') + ' OR ' + rateHashWhere('strpos', '$2');
      return {
        sessions: await n('SELECT COUNT(*) AS n FROM sessions WHERE user_id=$1', [userId]),
        emails: await n('SELECT COUNT(*) AS n FROM user_emails WHERE user_id=$1 OR email=$2', [userId, email || '']),
        challenges: await n('SELECT COUNT(*) AS n FROM email_challenges WHERE user_id=$1 OR email=$2', [userId, email || '']),
        outbox: await n('SELECT COUNT(*) AS n FROM outbox WHERE user_id=$1 OR to_addr=$2', [userId, email || '']),
        reminders: await n('SELECT COUNT(*) AS n FROM reminder_sends WHERE user_id=$1', [userId]),
        rate: await n('SELECT (SELECT COUNT(*) FROM rate_events WHERE ' + rateWhere + ') + (SELECT COUNT(*) FROM rate_minutes WHERE ' + rateWhere + ') AS n', [hash(userId), hash(email || '\0')])
      };
    },
    // ---- 有名字的事务方法（见 src/store/sqlite/ 下同一块的同名方法；别的块的在各自的文件里） ----
    async createChallengeWithMail(c, ttlMs, mail) {
      return o.tx(async (t) => { const id = await t.createChallenge(c, ttlMs); if (mail) await t.enqueueMail(mail); else await t.enqueuePad(); return id; });
    },
  };
};
