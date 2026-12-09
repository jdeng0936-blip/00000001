// 文书准备：草稿、等确认的稿（form_pending）、行政书士的核对（form_reviews）。
// PostgreSQL 版；SQLite 版是 src/store/sqlite/forms.js（同样的方法、参数、返回值和错误，并排看）。
// 先查再写的办法（编号见 src/store-pg.js 开头）：
//   - createFormDraft 的条数上限：④ 按“账号 + 表”加锁，再数、再写。
//   - saveFormReview：① 咨询那一行 FOR UPDATE（是这家服务商的、还在、没结束）+ ③ ON CONFLICT DO UPDATE … WHERE confirmed_at IS NULL（确认过的不改，看 rowCount）；
//     不行返回 null，服务器按此刻的原因答 404 / 409。confirmFormReview 也先锁咨询、结束了的不确认；unconfirmFormReview 先锁咨询（和 deleteUser 同一个先后）。
//   - updateFormDraft（版本号）、confirm/unconfirmFormReview：② 本来就是一条条件 UPDATE。takeFormPending 是 DELETE … RETURNING。
// 由 src/store-pg.js 的 ops 拼进 o：c 是各块共用的东西（q、one、all、run、o…，见那里）；o 是拼好的整套方法，o.tx(async (t) => …) 的 t 是绑在事务那个连接上的一套。
// 连接、事务和重试的规则见 src/store-pg.js 开头。
const crypto = require('node:crypto');
const { DAY, isoOf, drow, rrow, draftSummary, fullError, LIMIT_MSG } = require('../../store-common');

module.exports = function formsArea(c) {
  const { o, q, one, all, run, clock, now } = c;
  return {
    // ---- 文书准备 ----
    async createFormDraft(userId, formId, checkedOn, vals, max) {
      return o.tx(async (t) => {
        if (max) {
          await t._lock('form_drafts', userId);
          if (await t.countFormDrafts(userId) >= max) throw fullError(LIMIT_MSG.formDrafts(max));
        }
        const id = crypto.randomUUID(), ts = now();
        await t._q('INSERT INTO form_drafts (id,user_id,form_id,form_checked_on,vals,judgment,created_at,updated_at,version) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,0)', [id, userId, formId, checkedOn, JSON.stringify(vals || {}), '{}', ts, ts]);
        await t._log(userId, 'form.draft.create', {});
        return t.getFormDraft(userId, id);
      });
    },
    async countFormDrafts(userId) { return (await one('SELECT COUNT(*) AS n FROM form_drafts WHERE user_id=$1', [userId])).n; },
    async getFormDraft(userId, id) { return drow(await one('SELECT * FROM form_drafts WHERE id=$1 AND user_id=$2', [String(id), userId])); },
    async latestFormDraft(userId, formId) { return drow(await one('SELECT * FROM form_drafts WHERE user_id=$1 AND form_id=$2 ORDER BY updated_at DESC, seq DESC LIMIT 1', [userId, formId])); },
    async listFormDrafts(userId) { return (await all('SELECT * FROM form_drafts WHERE user_id=$1 ORDER BY updated_at DESC, seq DESC', [userId])).map(drow).map(draftSummary); },
    async judgmentsOf(userId) {
      const out = [];
      for (const r of await all('SELECT judgment FROM form_drafts WHERE user_id=$1 ORDER BY seq', [userId])) out.push(...Object.values(JSON.parse(r.judgment)));
      for (const r of await all('SELECT payload FROM form_pending WHERE user_id=$1 ORDER BY seq', [userId])) { const p = JSON.parse(r.payload); if (p.entry) out.push(p.entry); }
      return out;
    },
    async updateFormDraft(userId, id, patch, expected, action, detail) {
      return o.tx(async (t) => {
        const d = await t.getFormDraft(userId, id);
        if (!d || (expected != null && d.version !== expected)) return null;
        const n = await t._run('UPDATE form_drafts SET vals=$1, judgment=$2, updated_at=$3, version=version+1 WHERE id=$4 AND user_id=$5 AND version=$6',
          [JSON.stringify(patch.vals || d.vals), JSON.stringify(patch.judgment || d.judgment), now(), d.id, userId, d.version]);
        if (n !== 1) return null;
        if (action) await t._log(userId, action, detail || null);
        return t.getFormDraft(userId, id);
      });
    },
    async deleteFormDraft(userId, id) {
      return o.tx(async (t) => {
        const ok = (await t._run('DELETE FROM form_drafts WHERE id=$1 AND user_id=$2', [String(id), userId])) > 0;
        if (ok) { await t._q('DELETE FROM form_pending WHERE draft_id=$1 AND user_id=$2', [String(id), userId]); await t._log(userId, 'form.draft.delete'); }
        return ok;
      });
    },
    async addFormPending(userId, draftId, field, payload) {
      const id = crypto.randomUUID();
      await q('INSERT INTO form_pending (id,user_id,draft_id,field,payload,created_at) VALUES ($1,$2,$3,$4,$5,$6)', [id, userId, draftId || null, field, JSON.stringify(payload), now()]);
      return id;
    },
    async getFormPending(userId, id) {
      const r = await one('SELECT * FROM form_pending WHERE id=$1 AND user_id=$2 AND created_at>=$3', [String(id), userId, isoOf(clock() - DAY)]);
      return r ? JSON.parse(r.payload) : null;
    },
    async dropFormPending(userId, id) { return (await run('DELETE FROM form_pending WHERE id=$1 AND user_id=$2', [String(id), userId])) > 0; },
    async listFormPending(userId) {
      return (await all('SELECT * FROM form_pending WHERE user_id=$1 AND created_at>=$2 ORDER BY created_at, seq', [userId, isoOf(clock() - DAY)]))
        .map((r) => ({ id: r.id, draftId: r.draft_id, field: r.field, payload: JSON.parse(r.payload) }));
    },
    // 取出并删掉（一条语句：同时来的两次确认只有一次拿到）。过期的不取、也不删（和 SQLite 那边一样）
    async takeFormPending(userId, id) {
      const r = await one('DELETE FROM form_pending WHERE id=$1 AND user_id=$2 AND created_at>=$3 RETURNING payload', [String(id), userId, isoOf(clock() - DAY)]);
      return r ? JSON.parse(r.payload) : null;
    },
    async formReviewsOfDraft(userId, draftId) {
      return (await all('SELECT i.id, i.status, i.form_snapshot AS snap, p.name AS "providerName", r.fields, r.judgment, r.note, r.confirmed_at, r.confirmed_by, r.attested_at FROM inquiries i JOIN providers p ON p.id=i.provider_id LEFT JOIN form_reviews r ON r.inquiry_id=i.id WHERE i.user_id=$1 AND i.form_draft_id=$2 ORDER BY i.created_at, i.seq', [userId, draftId]))
        .map((x) => ({ inquiryId: x.id, status: x.status, providerName: x.providerName, snapshot: x.snap ? JSON.parse(x.snap) : null, review: x.fields ? rrow(x) : null }));
    },
    async formInquiryProviders(userId, draftId) { return (await all('SELECT provider_id AS p, MIN(seq) AS s FROM inquiries WHERE user_id=$1 AND form_draft_id=$2 GROUP BY provider_id ORDER BY s', [userId, draftId])).map((r) => r.p); },
    async hasOpenFormInquiry(userId, providerId, draftId) { return !!await one("SELECT 1 FROM inquiries WHERE user_id=$1 AND provider_id=$2 AND form_draft_id=$3 AND status<>'closed'", [userId, providerId, draftId]); },
    async inquiryFormOf(providerId, inquiryId) {
      const r = await one('SELECT id, status, form_snapshot AS snap FROM inquiries WHERE provider_id=$1 AND id=$2', [providerId, String(inquiryId)]);
      return r && r.snap ? { id: r.id, status: r.status, snapshot: JSON.parse(r.snap) } : null;
    },
    async getFormReview(inquiryId) { const r = await one('SELECT * FROM form_reviews WHERE inquiry_id=$1', [inquiryId]); return r ? rrow(r) : null; },
    // 查和写在一个事务里：① 咨询那一行 FOR UPDATE（是这家服务商的、还在、没结束），② 已经确认过的不改（ON CONFLICT DO UPDATE … WHERE confirmed_at IS NULL，看 rowCount）。
    // 不行返回 null、什么都不写（服务器按原因答 404 或 409）。原来这些检查在调用方，和写入隔着几次 await：删号、结束咨询、另一个标签页的确认都可能插进来
    async saveFormReview(inquiryId, providerId, r) {
      const ok = await o.tx(async (t) => {
        const i = await t._one('SELECT user_id, status FROM inquiries WHERE id=$1 AND provider_id=$2 FOR UPDATE', [String(inquiryId), providerId]);
        if (!i || i.status === 'closed') return false;
        if ((await t._run('INSERT INTO form_reviews (inquiry_id,provider_id,fields,judgment,note,updated_at) VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (inquiry_id) DO UPDATE SET fields=excluded.fields, judgment=excluded.judgment, note=excluded.note, updated_at=excluded.updated_at WHERE form_reviews.confirmed_at IS NULL',
          [String(inquiryId), providerId, JSON.stringify(r.fields), JSON.stringify(r.judgment), r.note || null, now()])) !== 1) return false;
        await t._touchInquiry(String(inquiryId));
        await t._log(i.user_id, 'form.review.save', { id: String(inquiryId) });
        return true;
      });
      return ok ? o.getFormReview(String(inquiryId)) : null;
    },
    // 确认：先锁咨询那一行（和 deleteUser、saveFormReview 同一个先后：先咨询、后核对），结束了的咨询不收确认
    async confirmFormReview(inquiryId, by) {
      const ts = now();
      return o.tx(async (t) => {
        const i = await t._one('SELECT status FROM inquiries WHERE id=$1 FOR UPDATE', [inquiryId]);
        if (!i || i.status === 'closed') return false;
        const ok = (await t._run('UPDATE form_reviews SET confirmed_at=$1, confirmed_by=$2, attested_at=$3, updated_at=$4 WHERE inquiry_id=$5 AND confirmed_at IS NULL', [ts, JSON.stringify(by), ts, ts, inquiryId])) === 1;
        if (ok) { await t._touchInquiry(inquiryId); await t._log(await t._inqUser(inquiryId), 'form.review.confirm', { id: inquiryId }); }
        return ok;
      });
    },
    async unconfirmFormReview(inquiryId) {
      return o.tx(async (t) => {
        if (!await t._one('SELECT 1 FROM inquiries WHERE id=$1 FOR UPDATE', [inquiryId])) return false;
        const ok = (await t._run('UPDATE form_reviews SET confirmed_at=NULL, confirmed_by=NULL, attested_at=NULL, updated_at=$1 WHERE inquiry_id=$2 AND confirmed_at IS NOT NULL', [now(), inquiryId])) === 1;
        if (ok) { await t._touchInquiry(inquiryId); await t._log(await t._inqUser(inquiryId), 'form.review.unconfirm', { id: inquiryId }); }
        return ok;
      });
    },
  };
};
