// 服务商：资料和展示、入驻申请和审核、联系邮箱和领取令牌、新咨询通知。
// PostgreSQL 版；SQLite 版是 src/store/sqlite/providers.js（同样的方法、参数、返回值和错误，并排看）。
// 先查再写的办法（编号见 src/store-pg.js 开头）：
//   - submitApplication（同一邮箱只能有一份在审核）：④ 按邮箱加锁；approveApplication 也按联系邮箱加同一把锁，再查 provider_contacts。
//   - decideApplication、approveApplication：① 申请那一行 FOR UPDATE（只能从 pending 改），reviewKey 在锁住之后再算。
//     两位管理员同时审：只有一个成，其余 409，说明和事先检查拦下的一样（src/server.js）。
//   - queueProviderNotice：① provider_notices 那一行 FOR UPDATE，再看 pending_since 还是不是读到的那个值（一轮通知只排一封）。
//   - resubmit/withdrawApplication：② 本来就是一条条件 UPDATE。
// 由 src/store-pg.js 的 ops 拼进 o：c 是各块共用的东西（q、one、all、run、o…，见那里）；o 是拼好的整套方法，o.tx(async (t) => …) 的 t 是绑在事务那个连接上的一套。
// 连接、事务和重试的规则见 src/store-pg.js 开头。
const crypto = require('node:crypto');
const { jstToday, safeCode, isoOf, hash, newToken, reviewKeyOf, arow, prow, pmeta, listingOf, PRIO } = require('../../store-common');

module.exports = function providersArea(c) {
  const { o, q, one, all, clock, now, listing } = c;
  return {
    // ---- 服务商 ----
    async createProvider(p) {
      const id = crypto.randomUUID(), token = newToken();
      await o.tx(async (t) => {
        await t._q('INSERT INTO providers (id, token_hash, name, category, area, langs, fee_note, license_no, fee_model, active, created_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)', [id, hash(token), p.name, p.category, p.area || null, p.langs || null, p.feeNote || null, p.licenseNo || null, p.feeModel, 1, now()]);
        await t._q('INSERT INTO provider_meta (provider_id,source,application_id,address,license_body,terms_version,claimed_at) VALUES ($1,$2,$3,$4,$5,$6,$7)', [id, 'direct', null, p.address || null, p.licenseBody || null, null, now()]);
        await t._log(null, 'provider.create', { id, category: p.category });
      });
      return Object.assign(await o.getProvider(id), { token });
    },
    async getProvider(id) { return prow(await one('SELECT * FROM providers WHERE id=$1', [id])); },
    async providerByToken(token) { return typeof token === 'string' && token ? prow(await one('SELECT * FROM providers WHERE token_hash=$1 AND active=1', [hash(token)])) : null; },
    async providerMeta(id) { return pmeta(await one('SELECT * FROM provider_meta WHERE provider_id=$1', [id])); },
    configureListing(c) { if (c && Number.isInteger(c.graceDays)) listing.graceDays = c.graceDays; },
    async providerListing(id, today) {
      today = today || jstToday(clock());
      const p = await one('SELECT p.active, m.source, m.claimed_at FROM providers p LEFT JOIN provider_meta m ON m.provider_id=p.id WHERE p.id=$1', [id]);
      if (!p) return listingOf(null);
      return listingOf(p, await all("SELECT period_start, period_end, due_date, status, method FROM invoices WHERE provider_id=$1 AND status IN ('paid','issued') ORDER BY period_start, seq", [id]), today, listing.graceDays);
    },
    async listProviders(category, today) {
      const rows = category ? await all('SELECT * FROM providers WHERE active=1 AND category=$1 ORDER BY created_at, seq', [category]) : await all('SELECT * FROM providers WHERE active=1 ORDER BY created_at, seq');
      const out = [];
      for (const r of rows) {
        if (!(await o.providerListing(r.id, today)).listed) continue;
        const m = (await o.providerMeta(r.id)) || { address: '', licenseBody: '' };
        out.push(Object.assign(prow(r), { address: m.address, licenseBody: m.licenseBody }));
      }
      return out;
    },
    async listAllProviders() { return (await all('SELECT * FROM providers ORDER BY created_at, seq')).map(prow); },
    async setProviderActive(id, on) {
      await o.tx(async (t) => {
        await t._q('UPDATE providers SET active=$1 WHERE id=$2', [on ? 1 : 0, id]);
        if (!on) {
          await t._q('UPDATE providers SET token_hash=$1 WHERE id=$2', ['revoked:' + newToken(), id]);
          await t.dropProviderMails(id, '服务商已下架');
          await t._q('UPDATE provider_notices SET pending_since=NULL WHERE provider_id=$1', [id]);
          await t._log(null, 'provider.revoke', { id });
        }
        await t._log(null, 'provider.active', { id, on: !!on });
      });
    },
    async dropProviderMails(id, why) {
      const c = await one('SELECT email FROM provider_contacts WHERE provider_id=$1', [id]);
      if (!c) return;
      for (const r of await all("SELECT id FROM outbox WHERE to_addr=$1 AND kind IN ('pnotice','billing') AND status NOT IN ('sent','failed','dropped') ORDER BY seq", [c.email])) await o.dropMail(r.id, why);
    },
    // ---- 入驻申请 ----
    async createApplication(a) {
      const id = crypto.randomUUID(), ref = 'A' + safeCode(7), ts = now();
      await o.tx(async (t) => {
        await t._q('INSERT INTO provider_applications (id,ref,status,category,name,address,license_no,license_body,fee_note,area,langs,fee_model,email,email_verified_at,terms_version,agreed_at,created_at,updated_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18)',
          [id, ref, 'pending', a.category, a.name, a.address, a.licenseNo || null, a.licenseBody || null, a.feeNote || null, a.area || null, a.langs || null, a.feeModel, a.email, ts, a.termsVersion, ts, ts, ts]);
        await t._log(null, 'papply.submit', { id, category: a.category });
      });
      return { id, ref };
    },
    async getApplication(id) { return arow(await one('SELECT * FROM provider_applications WHERE id=$1', [String(id)])); },
    async applicationByRef(ref) { return arow(await one('SELECT * FROM provider_applications WHERE ref=$1', [String(ref)])); },
    async latestApplicationByEmail(email) { return arow(await one('SELECT * FROM provider_applications WHERE email=$1 ORDER BY created_at DESC, seq DESC LIMIT 1', [email])); },
    async openApplicationByEmail(email) { return arow(await one("SELECT * FROM provider_applications WHERE email=$1 AND status IN ('pending','changes_requested') ORDER BY seq LIMIT 1", [email])); },
    async providerByContact(email) { const r = await one('SELECT provider_id FROM provider_contacts WHERE email=$1', [email]); return r ? r.provider_id : null; },
    async listApplications(status) {
      const rows = status ? await all('SELECT * FROM provider_applications WHERE status=$1 ORDER BY created_at, seq', [status]) : await all('SELECT * FROM provider_applications ORDER BY created_at, seq');
      return rows.map(arow);
    },
    async resubmitApplication(id, a, termsVersion) {
      return o.tx(async (t) => {
        const n = await t._run("UPDATE provider_applications SET status='pending', category=$1, name=$2, address=$3, license_no=$4, license_body=$5, fee_note=$6, area=$7, langs=$8, fee_model=$9, terms_version=$10, agreed_at=$11, updated_at=$12 WHERE id=$13 AND status='changes_requested'",
          [a.category, a.name, a.address, a.licenseNo || null, a.licenseBody || null, a.feeNote || null, a.area || null, a.langs || null, a.feeModel, termsVersion, now(), now(), id]);
        if (n === 1) await t._log(null, 'papply.resubmit', { id });
        return n === 1;
      });
    },
    async withdrawApplication(id) {
      return o.tx(async (t) => {
        const n = await t._run("UPDATE provider_applications SET status='withdrawn', updated_at=$1, decided_at=$2 WHERE id=$3 AND status IN ('pending','changes_requested')", [now(), now(), id]);
        if (n === 1) await t._log(null, 'papply.withdraw', { id });
        return n === 1;
      });
    },
    async decideApplication(id, status, by, msg, notice, key) {
      return o.tx(async (t) => {
        const a = await t._one("SELECT * FROM provider_applications WHERE id=$1 AND status='pending' FOR UPDATE", [id]);
        if (!a || reviewKeyOf(a) !== key) return false;
        if ((await t._run("UPDATE provider_applications SET status=$1, review_msg=$2, decided_by=$3, decided_at=$4, updated_at=$5 WHERE id=$6 AND status='pending'", [status, msg, by, now(), now(), id])) !== 1) return false;
        if (notice) await t.enqueueMail({ kind: 'notice', prio: PRIO.provider, to: notice.to, subject: notice.subject, body: notice.body });
        await t._log(null, status === 'rejected' ? 'papply.reject' : 'papply.changes', { id, by });
        return true;
      });
    },
    async approveApplication(id, by, check, invoice, mail, key) {
      return o.tx(async (t) => {
        const a = await t._one("SELECT * FROM provider_applications WHERE id=$1 AND status='pending' FOR UPDATE", [id]);
        if (!a || reviewKeyOf(a) !== key) return null;
        await t._lock('contact', a.email);
        if (await t._one('SELECT 1 FROM provider_contacts WHERE email=$1', [a.email])) return null;
        const pid = crypto.randomUUID(), ts = now();
        await t._q('INSERT INTO providers (id, token_hash, name, category, area, langs, fee_note, license_no, fee_model, active, created_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)', [pid, 'unclaimed:' + newToken(), a.name, a.category, a.area, a.langs, a.fee_note, a.license_no, a.fee_model, 1, ts]);
        await t._q('INSERT INTO provider_meta (provider_id,source,application_id,address,license_body,terms_version,claimed_at) VALUES ($1,$2,$3,$4,$5,$6,NULL)', [pid, 'apply', id, a.address, a.license_body, a.terms_version]);
        await t._q('INSERT INTO provider_contacts (provider_id,email,verified_at,notify_on,unsub_token,bounced_at) VALUES ($1,$2,$3,1,$4,NULL)', [pid, a.email, a.email_verified_at, newToken()]);
        await t._q("UPDATE provider_applications SET status='approved', provider_id=$1, license_check_method=$2, license_check_note=$3, license_checked_on=$4, license_checked_by=$5, decided_by=$6, decided_at=$7, updated_at=$8 WHERE id=$9",
          [pid, check ? check.method : null, check ? check.note || null : null, check ? check.checkedOn : null, check ? by : null, by, ts, ts, id]);
        const inv = await t.createInvoice(Object.assign({}, invoice, { providerId: pid }));
        const m = mail(await t.getInvoice(inv));
        await t.enqueueMail({ kind: 'notice', prio: PRIO.provider, to: a.email, subject: m.subject, body: m.body });
        await t._log(null, 'papply.approve', { id, providerId: pid, by, method: check ? check.method : null });
        return { providerId: pid, freeUntil: invoice.periodEnd };
      });
    },
    // ---- 服务商的联系邮箱和令牌 ----
    async providerContact(id) {
      const c = await one('SELECT email, notify_on, unsub_token, bounced_at FROM provider_contacts WHERE provider_id=$1', [id]);
      return c ? { email: c.email, notify: !!c.notify_on, unsubToken: c.unsub_token, bounced: !!c.bounced_at } : null;
    },
    async claimableProviderByEmail(email) {
      const r = await one("SELECT p.id FROM provider_contacts c JOIN providers p ON p.id=c.provider_id JOIN provider_meta m ON m.provider_id=p.id WHERE c.email=$1 AND p.active=1 AND m.source='apply'", [email]);
      return r ? r.id : null;
    },
    async claimProviderToken(id, notice) {
      const token = newToken();
      await o.tx(async (t) => {
        await t._q('UPDATE providers SET token_hash=$1 WHERE id=$2', [hash(token), id]);
        await t._q('UPDATE provider_meta SET claimed_at=COALESCE(claimed_at, $1) WHERE provider_id=$2', [now(), id]);
        if (notice) await t.enqueueMail({ kind: 'notice', prio: PRIO.provider, to: notice.to, subject: notice.subject, body: notice.body });
        await t._log(null, 'provider.claim', { id });
      });
      return token;
    },
    async setProviderNotify(id, on) {
      return o.tx(async (t) => {
        if ((await t._run('UPDATE provider_contacts SET notify_on=$1 WHERE provider_id=$2', [on ? 1 : 0, id])) !== 1) return false;
        if (!on) {
          const c = await t._one('SELECT email FROM provider_contacts WHERE provider_id=$1', [id]);
          for (const m of await t._all("SELECT id FROM outbox WHERE to_addr=$1 AND kind='pnotice' AND status NOT IN ('sent','failed','dropped') ORDER BY seq", [c.email])) await t.dropMail(m.id, '已关闭新咨询通知');
          await t._q('UPDATE provider_notices SET pending_since=NULL WHERE provider_id=$1', [id]);
        }
        await t._log(null, 'provider.notify', { id, on: !!on });
        return true;
      });
    },
    async providerUnsubscribe(token) {
      const r = typeof token === 'string' && token ? await one('SELECT provider_id FROM provider_contacts WHERE unsub_token=$1 AND notify_on=1', [token]) : null;
      return r ? o.setProviderNotify(r.provider_id, false) : false;
    },
    // ---- 新咨询通知 ----
    async dueNotices(delayMs, intervalMs) {
      const ts = clock();
      return all("SELECT n.provider_id AS \"providerId\", n.pending_since AS \"pendingSince\" FROM provider_notices n WHERE n.pending_since IS NOT NULL AND n.pending_since<=$1 AND (n.last_sent_at IS NULL OR n.last_sent_at<=$2) AND NOT EXISTS (SELECT 1 FROM outbox o WHERE o.id=n.outbox_id AND o.status NOT IN ('sent','failed','dropped')) ORDER BY n.seq",
        [isoOf(ts - delayMs), isoOf(ts - intervalMs)]);
    },
    async countInquiries(providerId, from, to) { return (await one('SELECT COUNT(*) AS n FROM inquiries WHERE provider_id=$1 AND created_at>=$2 AND created_at<=$3', [providerId, from, to])).n; },
    async noticeQueued(providerId, from, to, outboxId) {
      await q('UPDATE provider_notices SET pending_since=NULL, last_sent_at=CASE WHEN $1::text IS NULL THEN last_sent_at ELSE $2 END, outbox_id=COALESCE($1::text, outbox_id), win_start=$3, win_end=$4 WHERE provider_id=$5', [outboxId == null ? null : outboxId, now(), from, to, providerId]);
    },
    async noticeOfMail(outboxId) { return (await one('SELECT provider_id AS "providerId", win_start AS "winStart", win_end AS "winEnd" FROM provider_notices WHERE outbox_id=$1', [outboxId])) || null; },
    async submitApplication(a, mailFor) {
      return o.tx(async (t) => {
        await t._lock('contact', a.email);
        if (await t.openApplicationByEmail(a.email)) return { conflict: 'open' };
        if (await t.providerByContact(a.email)) return { conflict: 'provider' };
        const x = await t.createApplication(a), m = mailFor(x.ref);
        await t.enqueueMail({ kind: 'notice', prio: PRIO.provider, to: a.email, subject: m.subject, body: m.body });
        return x;
      });
    },
    async noticeTarget(providerId) {
      const p = await o.getProvider(providerId), c = p && p.active ? await o.providerContact(providerId) : null;
      return c && c.notify && !c.bounced ? { p, c } : null;
    },
    async queueProviderNotice(providerId, from, to, mailFor) {
      return o.tx(async (t) => {
        const cur = await t._one('SELECT pending_since AS p FROM provider_notices WHERE provider_id=$1 FOR UPDATE', [providerId]);
        if (!cur || cur.p !== from) return false;
        const n = await t.countInquiries(providerId, from, to), tg = await t.noticeTarget(providerId);
        if (!n || !tg) { await t.noticeQueued(providerId, from, to, null); return false; }
        const m = mailFor(n, tg.p.category, tg.c.unsubToken);
        await t.noticeQueued(providerId, from, to, await t.enqueueMail({ kind: 'pnotice', to: tg.c.email, subject: m.subject, body: m.body, headers: m.headers }));
        return true;
      });
    },
  };
};
