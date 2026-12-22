// 邮箱和验证码：绑定、换绑、解除、验证码、原邮箱的确认、入驻申请邮箱的确认。
// SQLite 版；PostgreSQL 版是 src/store/pg/email.js（同样的方法、参数、返回值和错误，并排看）。
// 换绑和解除时发给原邮箱的告知、验证码邮件和验证码一个事务（createChallengeWithMail）。findProof、useProof 在入口文件（users 的删号也用 dropRate）。
// 由 src/store.js 的 createSqliteStore 拼进 impl：c 是各块共用的东西（db、now、log、mustUser…，见那里），方法里的 this 是拼好的整个 impl。
// 规则（事务回调必须同步、有名字的方法、按账号写之前 mustUser）见 src/store.js 开头。
const crypto = require('node:crypto');
const { MAX_ATTEMPTS, UNAUTH_PURPOSES, isoOf, hash, newToken, same, rateHashWhere } = require('../../store-common');

module.exports = function emailArea(c) {
  const { db, clock, now, log, mustUser, dropRate, findProof, useProof } = c;
  return {
    // ---- 邮箱 ----
    getEmail(userId) {
      const r = db.prepare('SELECT email, verified_at, remind_opt_in_at FROM user_emails WHERE user_id=?').get(userId);
      return r ? { email: r.email, verifiedAt: r.verified_at, remindOptIn: !!r.remind_opt_in_at } : null;
    },
    userByEmail(email) { const r = db.prepare('SELECT user_id FROM user_emails WHERE email=?').get(email); return r ? r.user_id : null; },
    // 绑定（换绑时替换原来的）。邮箱已经绑在别的账号上时返回 false，什么都不改。留痕里不写邮箱。
    // notice：{ subject, body }，换了邮箱时发给原来那个邮箱的告知（不传就不发）。
    // proof：账号上已经绑着邮箱时必须有，是原来的邮箱验证过“更换”之后拿到的确认（createProof），在同一个事务里用掉；
    //   没有、不对、过期、用过、不是这个账号或不是现在这个邮箱的，返回 false，什么都不改。
    bindEmail(userId, email, consentVersion, notice, proof) {
      mustUser(userId);
      const owner = this.userByEmail(email);
      if (owner && owner !== userId) return false;
      return this.tx(() => {
        const old = db.prepare('SELECT email FROM user_emails WHERE user_id=?').get(userId);
        if (old && !useProof(userId, 'change', proof, old.email)) return false;
        if (old && old.email !== email) this.forgetAddress(userId, old.email, notice);
        if (old && old.email === email) db.prepare('UPDATE user_emails SET verified_at=?, consent_version=? WHERE user_id=?').run(now(), consentVersion, userId); // 同一个邮箱再验证一次：其他设置不动
        else {
          db.prepare('DELETE FROM user_emails WHERE user_id=?').run(userId);
          db.prepare('INSERT INTO user_emails VALUES (?,?,?,?,?,?,?)').run(userId, email, now(), consentVersion, null, newToken(), null);
        }
        log(userId, 'email.bind');
        return true;
      });
    },
    // 一个邮箱不再属于这个账号（换绑、解除）时清理：验证码、发完的邮件记录、按它记的限流次数都删掉，排着队的提醒邮件不发。
    // 还没发出去的通知（例如“有新设备登录”）照发，再加一封 notice 告知“邮箱已更换或解除”：
    // 这几封记为 last，发出或放弃后立即清掉地址和正文。原来的邮箱因此一定会收到消息，不会被人悄悄换掉。
    forgetAddress(userId, addr, notice) {
      db.prepare('DELETE FROM email_challenges WHERE email=?').run(addr);
      this.dropReminderMails(userId, '邮箱已更换或解除');
      db.prepare("DELETE FROM outbox WHERE to_addr=? AND (status<>'queued' OR kind='code')").run(addr);
      db.prepare("UPDATE outbox SET kind='last' WHERE to_addr=? AND status NOT IN ('sent','failed','dropped')").run(addr);
      if (notice) {
        db.prepare('INSERT INTO outbox (id,user_id,kind,to_addr,subject,body,headers,status,tries,next_try_at,last_error,created_at,sent_at) VALUES (?,?,?,?,?,?,NULL,?,0,?,NULL,?,NULL)')
          .run(crypto.randomUUID(), userId, 'last', addr, notice.subject, notice.body, 'queued', now(), now());
      }
      dropRate(addr);
    },
    // 解除绑定：邮箱、没用完的验证码、发给这个邮箱的邮件记录一并删掉（最后一封告知发出后也清掉）。账号还在。
    // proof：原来的邮箱验证过“解除”之后拿到的确认，在同一个事务里用掉。绑着邮箱而确认不对时返回 false，什么都不改。
    removeEmail(userId, notice, proof) {
      return this.tx(() => {
        const old = db.prepare('SELECT email FROM user_emails WHERE user_id=?').get(userId);
        if (old && !useProof(userId, 'remove', proof, old.email)) return false;
        db.prepare('DELETE FROM email_challenges WHERE user_id=?').run(userId); // 这个账号正在绑定别的邮箱的验证码也作废
        if (!old) return false;
        this.forgetAddress(userId, old.email, notice);
        db.prepare("DELETE FROM outbox WHERE user_id=? AND kind='code'").run(userId);
        db.prepare('DELETE FROM user_emails WHERE user_id=?').run(userId);
        log(userId, 'email.remove');
        return true;
      });
    },
    // ---- 验证码 ----
    // code 为空时存一个谁也猜不到的哈希：这行验证码永远验不过（邮箱没绑定过、或已绑在别的账号上时用）。
    // purpose：bind（绑定新邮箱）、recover（找回）、old-change / old-remove（更换、解除之前验证原来的邮箱）。
    // 重新发送时作废旧验证码，只限“同一个账号发起的同一种”（绑定、验证原邮箱）。找回是不登录的，谁都能对着一个邮箱点“发送”：
    // 要是新的一发就作废旧的，知道邮箱的人就能让本人手里的验证码一直失效。所以找回的验证码各自有效到过期或用掉（一个邮箱能同时有几个，由发送的限流管住）。
    createChallenge(c, ttlMs) {
      const id = crypto.randomUUID(), t = clock();
      // 登录以后发的（绑定、验证原邮箱）：账号要还在（找回、服务商的那几种不登录，userId 可能是服务商，不查）
      if (!UNAUTH_PURPOSES.has(c.purpose) && c.userId) mustUser(c.userId);
      if (!UNAUTH_PURPOSES.has(c.purpose) && c.userId) db.prepare('UPDATE email_challenges SET used_at=? WHERE used_at IS NULL AND purpose=? AND user_id=?').run(isoOf(t), c.purpose, c.userId);
      db.prepare('INSERT INTO email_challenges (id,purpose,user_id,email,code_hash,attempts,expires_at,used_at,created_at) VALUES (?,?,?,?,?,0,?,NULL,?)')
        .run(id, c.purpose, c.userId || null, c.email, hash(id + ':' + (c.code || newToken())), isoOf(t + ttlMs), isoOf(t));
      return id;
    },
    // 核对验证码。对了返回 { userId, email } 并作废这一行；其余情况（没有这一行、用途不对、不是这个账号的、过期、用过、错满次数、验证码不对）一律返回 null。
    // 每次核对先记一次尝试，再比较，所以同时发来的多个请求也超不过次数。次数记在这一行验证码上：别人不知道这一行的 id，耗不掉它的次数。
    verifyChallenge(id, purpose, code, userId) {
      const t = isoOf(clock());
      const hit = db.prepare('UPDATE email_challenges SET attempts=attempts+1 WHERE id=? AND purpose=? AND used_at IS NULL AND expires_at>? AND attempts<?').run(String(id), purpose, t, MAX_ATTEMPTS).changes === 1;
      const c = db.prepare('SELECT user_id, email, code_hash FROM email_challenges WHERE id=?').get(String(id));
      // 没有这一行时也做一次同样的比较
      const ok = same(c ? c.code_hash : hash('none'), hash(String(id) + ':' + String(code)));
      if (!hit || !c || !ok) return null;
      if (!UNAUTH_PURPOSES.has(purpose) && c.user_id !== userId) return null; // 绑定、验证原邮箱：只能是发起的那个账号
      if (db.prepare('UPDATE email_challenges SET used_at=? WHERE id=? AND used_at IS NULL').run(t, String(id)).changes !== 1) return null;
      // 用掉一个之后，同一用途、同一邮箱（绑定时还要同一账号）其余没用的一并作废
      db.prepare("UPDATE email_challenges SET used_at=? WHERE used_at IS NULL AND purpose=? AND email=? AND (purpose IN ('recover','papply','pclaim') OR user_id=?)").run(t, purpose, c.email, c.user_id || '');
      return { userId: c.user_id, email: c.email };
    },
    // ---- 原邮箱的确认 ----
    // 原来的邮箱验证过之后发一个确认（32 字节随机，只返回这一次，库里存哈希），存在验证码表里，purpose 是 ok-change 或 ok-remove。
    // 凭它才能更换（action 'change'）或解除（'remove'）现在这个邮箱；只能用一次，ttlMs 后失效。邮箱换掉、解除、账号删掉时随验证码一起删。
    createProof(userId, email, action, ttlMs) {
      const token = newToken(), t = clock();
      return this.tx(() => {
        mustUser(userId);
        db.prepare('UPDATE email_challenges SET used_at=? WHERE used_at IS NULL AND purpose=? AND user_id=?').run(isoOf(t), 'ok-' + action, userId);
        db.prepare('INSERT INTO email_challenges (id,purpose,user_id,email,code_hash,attempts,expires_at,used_at,created_at) VALUES (?,?,?,?,?,0,?,NULL,?)')
          .run(crypto.randomUUID(), 'ok-' + action, userId, email, hash('proof:' + token), isoOf(t + ttlMs), isoOf(t));
        log(userId, 'email.confirm', { action });
        return token;
      });
    },
    // 确认还能不能用（不用掉）：是这个账号的、这种操作的、没过期、没用过，而且验证的就是账号现在绑着的邮箱。
    proofOk(userId, action, token) {
      const cur = db.prepare('SELECT email FROM user_emails WHERE user_id=?').get(userId);
      return !!cur && !!findProof(userId, action, token, cur.email);
    },
    // ---- 入驻申请的确认 ----
    // 用 papply 验证码验证过申请人的邮箱之后发一个确认（32 字节随机，只返回这一次，库里存哈希），凭它查看、修改（要求修改时）、撤回这一份申请。
    // ttlMs 内可以用多次（改完再撤回不用再收一次验证码）；存在验证码表里，purpose 是 ok-papply。
    createApplyProof(appId, email, ttlMs) {
      const token = newToken(), t = clock();
      db.prepare('INSERT INTO email_challenges (id,purpose,user_id,email,code_hash,attempts,expires_at,used_at,created_at) VALUES (?,?,?,?,?,0,?,NULL,?)')
        .run(crypto.randomUUID(), 'ok-papply', appId, email, hash('proof:' + token), isoOf(t + ttlMs), isoOf(t));
      return token;
    },
    applyProofOk(appId, token) {
      if (typeof token !== 'string' || !token || token.length > 100) return false;
      const a = db.prepare('SELECT email FROM provider_applications WHERE id=?').get(String(appId));
      return !!a && !!db.prepare("SELECT 1 FROM email_challenges WHERE code_hash=? AND purpose='ok-papply' AND user_id=? AND email=? AND expires_at>?").get(hash('proof:' + token), String(appId), a.email, isoOf(clock()));
    },
    // 测试用：每张新表里和这个账号、这个邮箱有关的行数（rate 是 rate_events 和按分钟累计的 rate_minutes 的行数合计）
    emailFootprint(userId, email) {
      const n = (sql, ...a) => db.prepare(sql).get(...a).n;
      // 限流记录：key 里第一个或第二个哈希是这个账号或这个邮箱的（和 dropRate 一样按表达式索引找，见 src/store-common.js 的 rateKeyOf）
      const rateWhere = rateHashWhere('instr', '?1') + ' OR ' + rateHashWhere('instr', '?2');
      return {
        sessions: n('SELECT COUNT(*) AS n FROM sessions WHERE user_id=?', userId),
        emails: n('SELECT COUNT(*) AS n FROM user_emails WHERE user_id=? OR email=?', userId, email || ''),
        challenges: n('SELECT COUNT(*) AS n FROM email_challenges WHERE user_id=? OR email=?', userId, email || ''),
        outbox: n('SELECT COUNT(*) AS n FROM outbox WHERE user_id=? OR to_addr=?', userId, email || ''),
        reminders: n('SELECT COUNT(*) AS n FROM reminder_sends WHERE user_id=?', userId),
        rate: n('SELECT (SELECT COUNT(*) FROM rate_events WHERE ' + rateWhere + ') + (SELECT COUNT(*) FROM rate_minutes WHERE ' + rateWhere + ') AS n', hash(userId), hash(email || '\0'))
      };
    },
    // ---- 有名字的事务方法：调用方原来自己开事务的几处（第 1a 阶段第 ② 项），都挪进了 store（这里是 email 块的几个，别的块的在各自的文件里） ----
    // 回调参数（mailFor、mail、render）必须是纯函数：只拼文字，不碰 store（见 src/store.js 开头第 4 条）。
    // 存验证码并排一封邮件（同一个事务）。mail 为空时排一行占位（enqueuePad）：邮箱没绑定过时也写一样多的行。返回验证码的 id
    createChallengeWithMail(c, ttlMs, mail) {
      return this.tx(() => { const id = this.createChallenge(c, ttlMs); if (mail) this.enqueueMail(mail); else this.enqueuePad(); return id; });
    },
  };
};
