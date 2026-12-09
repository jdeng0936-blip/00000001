// 咨询和服务商的回复。
// SQLite 版；PostgreSQL 版是 src/store/pg/inquiries.js（同样的方法、参数、返回值和错误，并排看）。
// addInquiries 在一个方法里查重复、查同一份文书准备最多三家、再写；addReply 先改状态（没结束的才改），改到了才写回复。
// 由 src/store.js 的 createSqliteStore 拼进 impl：c 是各块共用的东西（db、now、log、mustUser…，见那里），方法里的 this 是拼好的整个 impl。
// 规则（事务回调必须同步、有名字的方法、按账号写之前 mustUser）见 src/store.js 开头。
const crypto = require('node:crypto');

module.exports = function inquiriesArea(c) {
  const { db, now, log, mustUser } = c;
  const repliesOf = (id) => db.prepare('SELECT text, created_at AS createdAt FROM replies WHERE inquiry_id=? ORDER BY created_at').all(id);
  // 咨询列表里的 form（表格名）和 review（确认时间和名称）；快照本身不放进列表
  const formTag = (q) => {
    const snap = q.snap ? JSON.parse(q.snap) : null; delete q.snap;
    const r = snap ? db.prepare('SELECT confirmed_at, confirmed_by FROM form_reviews WHERE inquiry_id=?').get(q.id) : null;
    return Object.assign(q, { form: snap ? { formId: snap.formId, ja: snap.ja, zh: snap.zh } : null, review: r && r.confirmed_at ? { confirmedAt: r.confirmed_at, by: { name: JSON.parse(r.confirmed_by).name } } : null });
  };
  return {
    // ---- 咨询 ----
    // 和“记下有新咨询要通知”在同一个事务里：服务商开着通知、有联系邮箱、没退信时才记；已经记着的不动（合成一封）。
    addInquiry(userId, q) {
      const id = crypto.randomUUID(), t = now(); // 咨询的时间和“要通知”的起点用同一个时刻，通知统计的时间段才一定包含这一条
      this.tx(() => {
        mustUser(userId);
        db.prepare('INSERT INTO inquiries (id,user_id,provider_id,node_id,category,summary,consent_at,status,created_at,form_draft_id,form_snapshot,last_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)').run(id, userId, q.providerId, q.nodeId || null, q.category, q.summary, t, 'sent', t, q.formDraftId || null, q.formSnapshot ? JSON.stringify(q.formSnapshot) : null, t);
        if (db.prepare('SELECT 1 FROM provider_contacts WHERE provider_id=? AND notify_on=1 AND bounced_at IS NULL').get(q.providerId)) {
          db.prepare('INSERT INTO provider_notices (provider_id,pending_since) VALUES (?,?) ON CONFLICT(provider_id) DO UPDATE SET pending_since=COALESCE(pending_since, excluded.pending_since)').run(q.providerId, t);
        }
        log(userId, 'inquiry.create', Object.assign({ id, category: q.category, providerId: q.providerId }, q.formSnapshot ? { form: true } : {})); // 不写表格名（“保育”这类名字本身就透露有孩子）
      });
      return id;
    },
    // 这个账号已经把同样的摘要发给过这家服务商、对方还没关掉（重复发的不再收）
    hasOpenInquiry(userId, providerId, summary) { return !!db.prepare("SELECT 1 FROM inquiries WHERE user_id=? AND provider_id=? AND summary=? AND status<>'closed'").get(userId, providerId, summary); },
    // form：带着文书准备的那条写表格名；review：行政书士确认过的写确认时间和名称
    listInquiries(userId) {
      return db.prepare('SELECT i.id, i.node_id AS nodeId, i.category, i.summary, i.status, i.created_at AS createdAt, i.form_draft_id AS formDraftId, i.form_snapshot AS snap, p.name AS providerName FROM inquiries i JOIN providers p ON p.id=i.provider_id WHERE i.user_id=? ORDER BY i.created_at').all(userId)
        .map((q) => formTag(Object.assign(q, { replies: repliesOf(q.id) })));
    },
    // 服务商看到的咨询不带用户的 id，只有咨询本身。
    listInquiriesFor(providerId) {
      return db.prepare('SELECT id, node_id AS nodeId, category, summary, status, created_at AS createdAt, form_snapshot AS snap FROM inquiries WHERE provider_id=? ORDER BY created_at DESC').all(providerId)
        .map((q) => formTag(Object.assign(q, { replies: repliesOf(q.id) })));
    },
    inquiryOf(providerId, id) { return db.prepare('SELECT id, status FROM inquiries WHERE provider_id=? AND id=?').get(providerId, id); },
    // last_at：最后一次动静，咨询按它保存 24 个月（RETENTION.inquiryMonths）
    // 改状态。viewed 只从 sent 改（已经回复、已经结束的不退回“已读”）：查和改是同一条语句，几台机器同时点也一样
    setInquiryStatus(id, status) { db.prepare('UPDATE inquiries SET status=?, last_at=? WHERE id=?' + (status === 'viewed' ? " AND status='sent'" : '')).run(status, now(), id); },
    // 服务商回复：咨询已经结束的不收（返回 false，什么都不写），和改状态在同一个事务里（同时点“结束”和“回复”时不会把结束的咨询改回“已回复”）
    addReply(inquiryId, text) {
      const t = now();
      return this.tx(() => {
        if (db.prepare("UPDATE inquiries SET status='replied', last_at=? WHERE id=? AND status<>'closed'").run(t, inquiryId).changes !== 1) return false;
        db.prepare('INSERT INTO replies VALUES (?,?,?,?)').run(crypto.randomUUID(), inquiryId, text, t);
        log(null, 'inquiry.reply', { id: inquiryId });
        return true;
      });
    },
    // 发咨询（一次最多三家，一个事务）。items：addInquiry 的 q；guard：{ summary, formDraftId, maxFormProviders }。
    // 在事务里再查一次（同时来的同样请求只进一条）：同样的摘要已经发给这家、还没关掉 → 抛 409（code 'dup'）；
    // 同一份文书准备合计超过 maxFormProviders 家 → 422（code 'formMax'）；这份文书准备已经交给这家、还没结束 → 409（code 'formDup'）。返回新的几个 id
    addInquiries(userId, items, guard) {
      return this.tx(() => {
        const g = guard || {}, fail = (status, code) => { throw Object.assign(new Error(code), { status, code }); };
        const pids = items.map((q) => q.providerId);
        if (g.formDraftId) {
          const had = this.formInquiryProviders(userId, g.formDraftId);
          if (g.maxFormProviders && new Set(had.concat(pids)).size > g.maxFormProviders) fail(422, 'formMax');
          if (pids.some((pid) => this.hasOpenFormInquiry(userId, pid, g.formDraftId))) fail(409, 'formDup');
        }
        if (g.summary != null && pids.some((pid) => this.hasOpenInquiry(userId, pid, g.summary))) fail(409, 'dup');
        return items.map((q) => this.addInquiry(userId, q));
      });
    },
  };
};
