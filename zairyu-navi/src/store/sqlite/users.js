// 账号和登录：建号、令牌、条款同意、保存概况（带版本号和完成日期）、删号、别的设备的登录。
// SQLite 版；PostgreSQL 版是 src/store/pg/users.js（同样的方法、参数、返回值和错误，并排看）。
// deleteUser 在一个事务里逐表删（表的清单要和 PostgreSQL 的那边一样）；createSession 最多留 MAX_SESSIONS 个找回登录。
// 由 src/store.js 的 createSqliteStore 拼进 impl：c 是各块共用的东西（db、now、log、mustUser…，见那里），方法里的 this 是拼好的整个 impl。
// 规则（事务回调必须同步、有名字的方法、按账号写之前 mustUser）见 src/store.js 开头。
const crypto = require('node:crypto');
const { EMPTY_PROFILE, MAX_SESSIONS, hash, newToken, same, row, goneError } = require('../../store-common');

module.exports = function usersArea(c) {
  const { db, clock, now, log, mustUser, dropRate } = c;
  return {
    // ---- 用户 ----
    createUser(consentVersion) {
      const id = crypto.randomUUID(), token = newToken(); // 令牌只在创建时返回一次，库里只存它的哈希
      db.prepare('INSERT INTO users (id,token_hash,created_at,consent_version,consent_at,profile,done,plan,auth) VALUES (?,?,?,?,?,?,?,?,?)').run(id, hash(token), now(), consentVersion || 'test', now(), JSON.stringify(EMPTY_PROFILE), '{}', '{}', JSON.stringify({ mail: false, cal: false, push: false }));
      log(id, 'user.create', { consentVersion: consentVersion || 'test' });
      return Object.assign(this.getUser(id), { token });
    },
    getUser(id) { return row(db.prepare('SELECT * FROM users WHERE id=?').get(id)); },
    // 令牌对得上注册时的令牌，或者对得上这个账号的某个找回登录，都算登录。
    checkToken(id, token) {
      const u = db.prepare('SELECT token_hash FROM users WHERE id=?').get(id);
      if (!u || typeof token !== 'string') return false;
      const h = hash(token);
      if (same(u.token_hash, h)) return true;
      const s = db.prepare('SELECT last_used_at FROM sessions WHERE token_hash=? AND user_id=?').get(h, id);
      if (!s) return false;
      // 最后使用时间只用来给用户看“哪台设备还在用”，一分钟最多写一次
      if (!s.last_used_at || Date.parse(s.last_used_at) < clock() - 60 * 1000) db.prepare('UPDATE sessions SET last_used_at=? WHERE token_hash=?').run(now(), h);
      return true;
    },
    // 条款改版后重新同意：只更新版本和时间
    // 账号不在（删号和这次请求同时发生）：什么都不写（留痕也不写），抛 goneError
    renewConsent(id, version) {
      if (db.prepare('UPDATE users SET consent_version=?, consent_at=? WHERE id=?').run(version, now(), id).changes !== 1) throw goneError();
      log(id, 'consent.renew', { consentVersion: version });
    },
    // 保存概况、进度等，version 加一，返回新的 version。
    // expected 是调用方读到的 version：传了就只在库里还是这个 version 时才保存（比较和保存是同一条语句），对不上返回 null、什么都不改。
    // doneLog（可选）：{ set: [{ nodeId, dueOn, doneOn, keep }], unset: [nodeId] }，保存成功时在同一个事务里改完成日期（done_log）；
    //   keep：已经有这一行就不动（只补没有的）。保存没成（版本对不上）什么都不写。和概况一起成或一起不成，两台设备同时改也不会对不上。
    saveUser(u, action, detail, expected, doneLog) {
      return this.tx(() => {
        const vals = [JSON.stringify(u.profile), JSON.stringify(u.done), JSON.stringify(u.plan), JSON.stringify(u.auth), u.id];
        const r = expected == null ? db.prepare('UPDATE users SET profile=?, done=?, plan=?, auth=?, version=version+1 WHERE id=?').run(...vals)
          : db.prepare('UPDATE users SET profile=?, done=?, plan=?, auth=?, version=version+1 WHERE id=? AND version=?').run(...vals, expected);
        if (r.changes !== 1) return null;
        u.version = db.prepare('SELECT version FROM users WHERE id=?').get(u.id).version;
        log(u.id, action, detail);
        if (doneLog) {
          for (const x of doneLog.set || []) {
            if (x.keep) db.prepare('INSERT INTO done_log (user_id, node_id, done_on, due_on) VALUES (?,?,?,?) ON CONFLICT (user_id, node_id) DO NOTHING').run(u.id, x.nodeId, x.doneOn, x.dueOn || null);
            else this.logDone(u.id, x.nodeId, x.dueOn, x.doneOn);
          }
          for (const k of doneLog.unset || []) this.unlogDone(u.id, k);
        }
        return u.version;
      });
    },
    // 删除账号：一个事务里删掉全部数据，并把留痕表里这个用户的痕迹抹掉。
    // 留痕只保留“什么时候发生过什么动作”，用户 id 和细节（改了哪些字段、发给了哪家服务商、咨询 id）都清空。
    deleteUser(id) {
      this.tx(() => {
        for (const q of db.prepare('SELECT id FROM inquiries WHERE user_id=?').all(id)) {
          db.prepare('DELETE FROM replies WHERE inquiry_id=?').run(q.id);
          db.prepare('DELETE FROM form_reviews WHERE inquiry_id=?').run(q.id);
          // 服务商回复、核对文书准备时留下的痕迹不带用户 id，但带咨询 id，一并清掉
          db.prepare("UPDATE audit SET detail=NULL WHERE action IN ('inquiry.reply','form.review.save','form.review.confirm','form.review.unconfirm') AND detail=?").run(JSON.stringify({ id: q.id }));
        }
        // 文书准备的草稿和等确认的稿；发出去的快照在 inquiries 那一行里，下面随咨询一起删
        db.prepare('DELETE FROM form_drafts WHERE user_id=?').run(id);
        db.prepare('DELETE FROM form_pending WHERE user_id=?').run(id);
        db.prepare('DELETE FROM inquiries WHERE user_id=?').run(id);
        db.prepare('DELETE FROM events WHERE user_id=?').run(id);
        db.prepare('DELETE FROM done_log WHERE user_id=?').run(id);
        db.prepare('DELETE FROM ledger_items WHERE user_id=?').run(id);
        db.prepare('DELETE FROM exam_plans WHERE user_id=?').run(id);
        db.prepare('DELETE FROM exam_results WHERE user_id=?').run(id);
        db.prepare('DELETE FROM chat_history WHERE user_id=?').run(id);
        db.prepare('DELETE FROM ai_user_spend WHERE user_id=?').run(id);
        db.prepare('DELETE FROM chat_leases WHERE user_id=?').run(id);
        db.prepare('DELETE FROM reminder_mutes WHERE user_id=?').run(id);
        // 邮箱、验证码、别的设备的登录、发给这个邮箱的邮件、按这个邮箱和账号记的限流次数，全部删掉
        const em = db.prepare('SELECT email FROM user_emails WHERE user_id=?').get(id);
        const addr = em ? em.email : '';
        db.prepare('DELETE FROM sessions WHERE user_id=?').run(id);
        db.prepare('DELETE FROM email_challenges WHERE user_id=?').run(id);
        db.prepare('DELETE FROM outbox WHERE user_id=?').run(id);
        // 按地址删的只在有地址时做：发完或不用发的邮件记录地址是空的，不能因为这个账号没绑邮箱就把别人的记录一起删掉
        if (addr) {
          db.prepare('DELETE FROM email_challenges WHERE email=?').run(addr);
          db.prepare('DELETE FROM outbox WHERE to_addr=?').run(addr);
        }
        db.prepare('DELETE FROM user_emails WHERE user_id=?').run(id);
        db.prepare('DELETE FROM reminder_sends WHERE user_id=?').run(id);
        for (const v of [id].concat(addr ? [addr] : [])) dropRate(v);
        db.prepare('DELETE FROM users WHERE id=?').run(id);
        db.prepare('UPDATE audit SET user_id=NULL, detail=NULL WHERE user_id=?').run(id);
        log(null, 'user.delete');
      });
    },
    // ---- 别的设备的登录 ----
    // 找回账号时发一个新令牌（只返回这一次，库里存哈希）。注册时的令牌不动，原来的设备不掉线。
    createSession(userId, via) {
      mustUser(userId);
      const token = newToken();
      db.prepare('INSERT INTO sessions VALUES (?,?,?,?,?)').run(hash(token), userId, now(), null, via);
      // 一个账号最多留 MAX_SESSIONS 个找回登录，多出来的把最早的去掉
      db.prepare('DELETE FROM sessions WHERE user_id=? AND token_hash NOT IN (SELECT token_hash FROM sessions WHERE user_id=? ORDER BY created_at DESC, rowid DESC LIMIT ?)').run(userId, userId, MAX_SESSIONS);
      log(userId, 'session.recover');
      return token;
    },
    // 发请求的这个令牌是怎么来的：{ via: 'signup' 或 'recover', createdAt }。对不上返回 null。
    sessionOf(userId, token) {
      const u = db.prepare('SELECT token_hash, created_at FROM users WHERE id=?').get(userId);
      if (!u || typeof token !== 'string') return null;
      const h = hash(token);
      if (same(u.token_hash, h)) return { via: 'signup', createdAt: u.created_at };
      const s = db.prepare('SELECT via, created_at FROM sessions WHERE token_hash=? AND user_id=?').get(h, userId);
      return s ? { via: s.via, createdAt: s.created_at } : null;
    },
    // 列出这个账号的登录。current 标出发请求的这一个。不返回令牌和哈希。
    listSessions(userId, token) {
      const u = db.prepare('SELECT token_hash, created_at FROM users WHERE id=?').get(userId);
      if (!u) return [];
      const h = typeof token === 'string' ? hash(token) : '';
      const out = u.token_hash.startsWith('revoked:') ? [] : [{ createdAt: u.created_at, lastUsedAt: null, via: 'signup', current: same(u.token_hash, h) }];
      for (const s of db.prepare('SELECT token_hash, created_at, last_used_at, via FROM sessions WHERE user_id=? ORDER BY created_at, rowid').all(userId)) out.push({ createdAt: s.created_at, lastUsedAt: s.last_used_at, via: s.via, current: same(s.token_hash, h) });
      return out;
    },
    // 让其他设备退出登录：只留下发请求的这个令牌。返回退出了几个。
    revokeOtherSessions(userId, token) {
      const u = db.prepare('SELECT token_hash FROM users WHERE id=?').get(userId);
      if (!u || typeof token !== 'string') return 0;
      const h = hash(token);
      return this.tx(() => {
        let n = db.prepare('DELETE FROM sessions WHERE user_id=? AND token_hash<>?').run(userId, h).changes;
        // 发请求的不是注册时的令牌：把注册时的令牌换成一个谁也用不了的值
        if (!same(u.token_hash, h) && !u.token_hash.startsWith('revoked:')) { db.prepare('UPDATE users SET token_hash=? WHERE id=?').run('revoked:' + newToken(), userId); n++; }
        log(userId, 'session.revoke', { count: n });
        return n;
      });
    },
    // 用邮箱找回登录：发新令牌，并在同一个事务里排一封“有新设备登录”的通知。mail：{ userId, kind, to, subject, body }
    // email（可选）：找回登录时要求这个邮箱此刻仍绑在这个账号上（发码之后解除了绑定、换了邮箱、删了账号的不发令牌），查和发在同一个事务里；不是的话返回 null
    createSessionWithMail(userId, via, mail, email) {
      return this.tx(() => {
        if (email != null && this.userByEmail(email) !== userId) return null;
        const token = this.createSession(userId, via); this.enqueueMail(mail); return token;
      });
    },
  };
};
