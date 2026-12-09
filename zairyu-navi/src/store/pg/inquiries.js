// 咨询和服务商的回复。
// PostgreSQL 版；SQLite 版是 src/store/sqlite/inquiries.js（同样的方法、参数、返回值和错误，并排看）。
// 先查再写的办法（编号见 src/store-pg.js 开头）：
//   - addInquiries（重复的摘要、同一份文书准备最多三家）：④ 按账号加锁，再查、再写。
//   - addInquiry 的“要通知”：③ ON CONFLICT DO UPDATE。
//   - addReply：② 先 UPDATE inquiries … WHERE status<>'closed'，改到了才写回复（同时点“结束”时不把结束的咨询改回“已回复”）；
//     setInquiryStatus 的 viewed 只从 sent 改。
// 由 src/store-pg.js 的 ops 拼进 o：c 是各块共用的东西（q、one、all、run、o…，见那里）；o 是拼好的整套方法，o.tx(async (t) => …) 的 t 是绑在事务那个连接上的一套。
// 连接、事务和重试的规则见 src/store-pg.js 开头。
const crypto = require('node:crypto');

module.exports = function inquiriesArea(c) {
  const { o, q, one, all, now } = c;
  const repliesOf = (id) => all('SELECT text, created_at AS "createdAt" FROM replies WHERE inquiry_id=$1 ORDER BY created_at, seq', [id]);
  // 咨询列表里的 form（表格名）和 review（确认时间和名称）；快照本身不放进列表
  const formTag = async (x) => {
    const snap = x.snap ? JSON.parse(x.snap) : null; delete x.snap;
    const r = snap ? await one('SELECT confirmed_at, confirmed_by FROM form_reviews WHERE inquiry_id=$1', [x.id]) : null;
    return Object.assign(x, { form: snap ? { formId: snap.formId, ja: snap.ja, zh: snap.zh } : null, review: r && r.confirmed_at ? { confirmedAt: r.confirmed_at, by: { name: JSON.parse(r.confirmed_by).name } } : null });
  };
  return {
    // ---- 咨询 ----
    async addInquiry(userId, x) {
      const id = crypto.randomUUID(), ts = now();
      await o.tx(async (t) => {
        await t._q('INSERT INTO inquiries (id,user_id,provider_id,node_id,category,summary,consent_at,status,created_at,form_draft_id,form_snapshot,last_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)',
          [id, userId, x.providerId, x.nodeId || null, x.category, x.summary, ts, 'sent', ts, x.formDraftId || null, x.formSnapshot ? JSON.stringify(x.formSnapshot) : null, ts]);
        if (await t._one('SELECT 1 FROM provider_contacts WHERE provider_id=$1 AND notify_on=1 AND bounced_at IS NULL', [x.providerId])) {
          await t._q('INSERT INTO provider_notices (provider_id,pending_since) VALUES ($1,$2) ON CONFLICT (provider_id) DO UPDATE SET pending_since=COALESCE(provider_notices.pending_since, excluded.pending_since)', [x.providerId, ts]);
        }
        await t._log(userId, 'inquiry.create', Object.assign({ id, category: x.category, providerId: x.providerId }, x.formSnapshot ? { form: true } : {}));
      });
      return id;
    },
    async hasOpenInquiry(userId, providerId, summary) { return !!await one("SELECT 1 FROM inquiries WHERE user_id=$1 AND provider_id=$2 AND summary=$3 AND status<>'closed'", [userId, providerId, summary]); },
    async listInquiries(userId) {
      const rows = await all('SELECT i.id, i.node_id AS "nodeId", i.category, i.summary, i.status, i.created_at AS "createdAt", i.form_draft_id AS "formDraftId", i.form_snapshot AS snap, p.name AS "providerName" FROM inquiries i JOIN providers p ON p.id=i.provider_id WHERE i.user_id=$1 ORDER BY i.created_at, i.seq', [userId]);
      const out = [];
      for (const x of rows) out.push(await formTag(Object.assign(x, { replies: await repliesOf(x.id) })));
      return out;
    },
    async listInquiriesFor(providerId) {
      const rows = await all('SELECT id, node_id AS "nodeId", category, summary, status, created_at AS "createdAt", form_snapshot AS snap FROM inquiries WHERE provider_id=$1 ORDER BY created_at DESC, seq DESC', [providerId]);
      const out = [];
      for (const x of rows) out.push(await formTag(Object.assign(x, { replies: await repliesOf(x.id) })));
      return out;
    },
    async inquiryOf(providerId, id) { return one('SELECT id, status FROM inquiries WHERE provider_id=$1 AND id=$2', [providerId, id]); },
    async setInquiryStatus(id, status) { await q('UPDATE inquiries SET status=$1, last_at=$2 WHERE id=$3' + (status === 'viewed' ? " AND status='sent'" : ''), [status, now(), id]); },
    // 条件 UPDATE（②）先改状态：结束了的不收回复，改到了才写回复（UPDATE 锁住那一行，同时来的“结束”要等它提交）
    async addReply(inquiryId, text) {
      const ts = now();
      return o.tx(async (t) => {
        if ((await t._run("UPDATE inquiries SET status='replied', last_at=$1 WHERE id=$2 AND status<>'closed'", [ts, inquiryId])) !== 1) return false;
        await t._q('INSERT INTO replies (id, inquiry_id, text, created_at) VALUES ($1,$2,$3,$4)', [crypto.randomUUID(), inquiryId, text, ts]);
        await t._log(null, 'inquiry.reply', { id: inquiryId });
        return true;
      });
    },
    async addInquiries(userId, items, guard) {
      return o.tx(async (t) => {
        await t._lock('inquiries', userId);
        const g = guard || {}, fail = (status, code) => { throw Object.assign(new Error(code), { status, code }); };
        const pids = items.map((x) => x.providerId);
        if (g.formDraftId) {
          const had = await t.formInquiryProviders(userId, g.formDraftId);
          if (g.maxFormProviders && new Set(had.concat(pids)).size > g.maxFormProviders) fail(422, 'formMax');
          for (const pid of pids) if (await t.hasOpenFormInquiry(userId, pid, g.formDraftId)) fail(409, 'formDup');
        }
        if (g.summary != null) for (const pid of pids) if (await t.hasOpenInquiry(userId, pid, g.summary)) fail(409, 'dup');
        const ids = [];
        for (const x of items) ids.push(await t.addInquiry(userId, x));
        return ids;
      });
    },
  };
};
