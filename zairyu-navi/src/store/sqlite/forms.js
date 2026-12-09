// 文书准备：草稿、等确认的稿（form_pending）、行政书士的核对（form_reviews）。
// SQLite 版；PostgreSQL 版是 src/store/pg/forms.js（同样的方法、参数、返回值和错误，并排看）。
// 草稿带版本号（updateFormDraft 的 expected）；条数上限（createFormDraft 的 max）在同一个方法里先数再写。
// 由 src/store.js 的 createSqliteStore 拼进 impl：c 是各块共用的东西（db、now、log、mustUser…，见那里），方法里的 this 是拼好的整个 impl。
// 规则（事务回调必须同步、有名字的方法、按账号写之前 mustUser）见 src/store.js 开头。
const crypto = require('node:crypto');
const { DAY, isoOf, drow, rrow, draftSummary } = require('../../store-common');

module.exports = function formsArea(c) {
  const { db, clock, now, log, mustUser, touchInquiry, inqUser } = c;
  return {
    // ---- 文书准备 ----
    // max：同 addEvent（满了抛 409）
    createFormDraft(userId, formId, checkedOn, vals, max) {
      mustUser(userId);
      if (max && this.countFormDrafts(userId) >= max) throw Object.assign(new Error('文书准备最多存 ' + max + ' 份，请先删掉不需要的'), { status: 409 });
      const id = crypto.randomUUID(), t = now();
      db.prepare('INSERT INTO form_drafts (id,user_id,form_id,form_checked_on,vals,judgment,created_at,updated_at,version) VALUES (?,?,?,?,?,?,?,?,0)').run(id, userId, formId, checkedOn, JSON.stringify(vals || {}), '{}', t, t);
      log(userId, 'form.draft.create', {}); // 不写表格名
      return this.getFormDraft(userId, id);
    },
    countFormDrafts(userId) { return db.prepare('SELECT COUNT(*) AS n FROM form_drafts WHERE user_id=?').get(userId).n; },
    // 不是这个用户的返回 null
    getFormDraft(userId, id) { return drow(db.prepare('SELECT * FROM form_drafts WHERE id=? AND user_id=?').get(String(id), userId)); },
    latestFormDraft(userId, formId) { return drow(db.prepare('SELECT * FROM form_drafts WHERE user_id=? AND form_id=? ORDER BY updated_at DESC, rowid DESC LIMIT 1').get(userId, formId)); },
    // 列表只给编号、表格、修改时间、版本和填了几栏（filled：有值或写明空着的栏数；judgment：有写法的判断栏数）
    listFormDrafts(userId) {
      return db.prepare('SELECT * FROM form_drafts WHERE user_id=? ORDER BY updated_at DESC, rowid DESC').all(userId).map(drow).map(draftSummary);
    },
    // 这个账号全部草稿的判断栏，加上还没确认的稿（聊天的泄露兜底用）
    judgmentsOf(userId) {
      const out = [];
      for (const r of db.prepare('SELECT judgment FROM form_drafts WHERE user_id=?').all(userId)) out.push(...Object.values(JSON.parse(r.judgment)));
      for (const r of db.prepare('SELECT payload FROM form_pending WHERE user_id=?').all(userId)) { const p = JSON.parse(r.payload); if (p.entry) out.push(p.entry); }
      return out;
    },
    // 同一条语句比对 version 并加一，对不上返回 null。patch：{ vals?, judgment? }（整份替换）；action、detail 写进留痕（不写内容）
    updateFormDraft(userId, id, patch, expected, action, detail) {
      const d = this.getFormDraft(userId, id);
      if (!d || (expected != null && d.version !== expected)) return null;
      const r = db.prepare('UPDATE form_drafts SET vals=?, judgment=?, updated_at=?, version=version+1 WHERE id=? AND user_id=? AND version=?')
        .run(JSON.stringify(patch.vals || d.vals), JSON.stringify(patch.judgment || d.judgment), now(), d.id, userId, d.version);
      if (r.changes !== 1) return null;
      if (action) log(userId, action, detail || null);
      return this.getFormDraft(userId, id);
    },
    deleteFormDraft(userId, id) {
      const ok = db.prepare('DELETE FROM form_drafts WHERE id=? AND user_id=?').run(String(id), userId).changes > 0;
      if (ok) { db.prepare('DELETE FROM form_pending WHERE draft_id=? AND user_id=?').run(String(id), userId); log(userId, 'form.draft.delete'); }
      return ok;
    },
    // 等用户确认的稿（见建表处的说明）
    addFormPending(userId, draftId, field, payload) {
      mustUser(userId);
      const id = crypto.randomUUID();
      db.prepare('INSERT INTO form_pending (id,user_id,draft_id,field,payload,created_at) VALUES (?,?,?,?,?,?)').run(id, userId, draftId || null, field, JSON.stringify(payload), now());
      return id;
    },
    // 只读出来，不删：写库成功之后再用 dropFormPending 删（写失败时这份稿还在，用户可以再确认）
    getFormPending(userId, id) {
      const r = db.prepare('SELECT * FROM form_pending WHERE id=? AND user_id=? AND created_at>=?').get(String(id), userId, isoOf(clock() - DAY));
      return r ? JSON.parse(r.payload) : null;
    },
    dropFormPending(userId, id) { return db.prepare('DELETE FROM form_pending WHERE id=? AND user_id=?').run(String(id), userId).changes > 0; },
    // 这个用户还没过期的、等确认的稿，按存进来的先后：[{ id, draftId, field, payload }]
    listFormPending(userId) {
      return db.prepare('SELECT * FROM form_pending WHERE user_id=? AND created_at>=? ORDER BY created_at, rowid').all(userId, isoOf(clock() - DAY))
        .map((r) => ({ id: r.id, draftId: r.draft_id, field: r.field, payload: JSON.parse(r.payload) }));
    },
    takeFormPending(userId, id) {
      const p = this.getFormPending(userId, id);
      if (p) this.dropFormPending(userId, id);
      return p;
    },
    // 这份草稿发出的咨询（含快照和行政书士的核对），给用户看
    formReviewsOfDraft(userId, draftId) {
      return db.prepare('SELECT i.id, i.status, i.form_snapshot AS snap, p.name AS providerName, r.fields, r.judgment, r.note, r.confirmed_at, r.confirmed_by, r.attested_at FROM inquiries i JOIN providers p ON p.id=i.provider_id LEFT JOIN form_reviews r ON r.inquiry_id=i.id WHERE i.user_id=? AND i.form_draft_id=? ORDER BY i.created_at').all(userId, draftId)
        .map((x) => ({ inquiryId: x.id, status: x.status, providerName: x.providerName, snapshot: x.snap ? JSON.parse(x.snap) : null, review: x.fields ? rrow(x) : null }));
    },
    // 同一份草稿发给过哪几家（不论结束与否）
    formInquiryProviders(userId, draftId) { return db.prepare('SELECT DISTINCT provider_id AS p FROM inquiries WHERE user_id=? AND form_draft_id=?').all(userId, draftId).map((r) => r.p); },
    hasOpenFormInquiry(userId, providerId, draftId) { return !!db.prepare("SELECT 1 FROM inquiries WHERE user_id=? AND provider_id=? AND form_draft_id=? AND status<>'closed'").get(userId, providerId, draftId); },
    // 服务商：自己的这条咨询和快照（不带快照的返回 null）
    inquiryFormOf(providerId, inquiryId) {
      const r = db.prepare('SELECT id, status, form_snapshot AS snap FROM inquiries WHERE provider_id=? AND id=?').get(providerId, String(inquiryId));
      return r && r.snap ? { id: r.id, status: r.status, snapshot: JSON.parse(r.snap) } : null;
    },
    // 核对的留痕记在发咨询的用户名下（删除账号时一起清空详情）
    getFormReview(inquiryId) { const r = db.prepare('SELECT * FROM form_reviews WHERE inquiry_id=?').get(inquiryId); return r ? rrow(r) : null; },
    // 保存核对。查和写在同一个方法里：咨询是这家服务商的、还在、没结束，而且核对还没确认过，才写；不行返回 null、什么都不写
    // （服务器按原因答 404 或 409）。原来这些检查在调用方，和写入隔着几次 await：删号、结束咨询、另一个标签页的确认都可能插进来
    saveFormReview(inquiryId, providerId, r) {
      return this.tx(() => {
        const i = db.prepare('SELECT user_id, status FROM inquiries WHERE id=? AND provider_id=?').get(String(inquiryId), providerId);
        if (!i || i.status === 'closed') return null;
        if (db.prepare('INSERT INTO form_reviews (inquiry_id,provider_id,fields,judgment,note,updated_at) VALUES (?,?,?,?,?,?) ON CONFLICT(inquiry_id) DO UPDATE SET fields=excluded.fields, judgment=excluded.judgment, note=excluded.note, updated_at=excluded.updated_at WHERE form_reviews.confirmed_at IS NULL')
          .run(String(inquiryId), providerId, JSON.stringify(r.fields), JSON.stringify(r.judgment), r.note || null, now()).changes !== 1) return null;
        touchInquiry(String(inquiryId));
        log(i.user_id, 'form.review.save', { id: String(inquiryId) });
        return this.getFormReview(String(inquiryId));
      });
    },
    // by：确认那一刻的服务商资料副本 { providerId, name, licenseNo, licenseBody }。没确认过、咨询没结束才写，返回是否写上
    confirmFormReview(inquiryId, by) {
      const t = now();
      const i = db.prepare('SELECT status FROM inquiries WHERE id=?').get(inquiryId);
      if (!i || i.status === 'closed') return false;
      const ok = db.prepare('UPDATE form_reviews SET confirmed_at=?, confirmed_by=?, attested_at=?, updated_at=? WHERE inquiry_id=? AND confirmed_at IS NULL').run(t, JSON.stringify(by), t, t, inquiryId).changes === 1;
      if (ok) { touchInquiry(inquiryId); log(inqUser(inquiryId), 'form.review.confirm', { id: inquiryId }); }
      return ok;
    },
    unconfirmFormReview(inquiryId) {
      if (!db.prepare('SELECT 1 FROM inquiries WHERE id=?').get(inquiryId)) return false;
      const ok = db.prepare('UPDATE form_reviews SET confirmed_at=NULL, confirmed_by=NULL, attested_at=NULL, updated_at=? WHERE inquiry_id=? AND confirmed_at IS NOT NULL').run(now(), inquiryId).changes === 1;
      if (ok) { touchInquiry(inquiryId); log(inqUser(inquiryId), 'form.review.unconfirm', { id: inquiryId }); }
      return ok;
    },
  };
};
