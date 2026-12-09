// 展示费账单：开票、付款、作废、账单邮件的去重账本、老服务商的迁移。
// PostgreSQL 版；SQLite 版是 src/store/sqlite/billing.js（同样的方法、参数、返回值和错误，并排看）。
// 先查再写的办法（编号见 src/store-pg.js 开头）：
//   - claimInvoiceReminder、migrateLegacyProviders 的补充资料、createInvoice（同一期一张、参考编号不重）：③ ON CONFLICT DO NOTHING + rowCount。
//     issueInvoice、sendInvoiceStage 在同一个事务里先占档再排邮件：几台机器同时跑展示费，每张账单的每一档只排一封。
//   - markInvoicePaid、voidInvoice：② 本来就是一条条件 UPDATE。
// 由 src/store-pg.js 的 ops 拼进 o：c 是各块共用的东西（q、one、all、run、o…，见那里）；o 是拼好的整套方法，o.tx(async (t) => …) 的 t 是绑在事务那个连接上的一套。
// 连接、事务和重试的规则见 src/store-pg.js 开头。
const crypto = require('node:crypto');
const { jstToday, safeCode, irow, prow } = require('../../store-common');

module.exports = function billingArea(c) {
  const { o, q, one, all, run, clock, now } = c;
  return {
    // ---- 账单 ----
    // 同一家同一期只有一张有效的（invoice_period），参考编号不重（ref_code UNIQUE）：ON CONFLICT DO NOTHING 之后按 rowCount 判断
    async createInvoice(inv) {
      const id = crypto.randomUUID();
      return o.tx(async (t) => {
        for (let i = 0; ; i++) {
          const ref = 'ZN' + inv.period.slice(2, 4) + inv.period.slice(5, 7) + '-' + safeCode(6);
          const n = await t._run('INSERT INTO invoices (id,provider_id,period,period_start,period_end,plan,amount_yen,tax_yen,plan_version,method,ref_code,status,issued_at,due_date,paid_on,paid_by,paid_note,void_reason) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,NULL,NULL) ON CONFLICT DO NOTHING',
            [id, inv.providerId, inv.period, inv.periodStart, inv.periodEnd, inv.plan, inv.amountYen, inv.taxYen, inv.planVersion, inv.method, ref, inv.status || 'issued', now(), inv.dueDate, inv.paidOn || null, inv.paidBy || null]);
          if (n !== 1) {
            if (await t._one("SELECT 1 FROM invoices WHERE provider_id=$1 AND period=$2 AND status<>'void'", [inv.providerId, inv.period])) return null;
            if (i < 5) continue;
            throw new Error('参考编号生成失败');
          }
          await t._log(null, 'invoice.issue', { id, providerId: inv.providerId, period: inv.period });
          return id;
        }
      });
    },
    async getInvoice(id) { return irow(await one('SELECT * FROM invoices WHERE id=$1', [String(id)])); },
    async invoiceFor(providerId, period) { return irow(await one("SELECT * FROM invoices WHERE provider_id=$1 AND period=$2 AND status<>'void'", [providerId, period])); },
    async listInvoices(f) {
      f = f || {};
      const where = [], args = [];
      if (f.status) { args.push(f.status); where.push('status=$' + args.length); }
      if (f.providerId) { args.push(f.providerId); where.push('provider_id=$' + args.length); }
      return (await all('SELECT * FROM invoices' + (where.length ? ' WHERE ' + where.join(' AND ') : '') + ' ORDER BY period DESC, issued_at DESC, seq', args)).map(irow);
    },
    async markInvoicePaid(id, paidOn, by, note) {
      return o.tx(async (t) => {
        const n = await t._run("UPDATE invoices SET status='paid', paid_on=$1, paid_by=$2, paid_note=$3 WHERE id=$4 AND status='issued'", [paidOn, by, note || null, String(id)]);
        if (n === 1) { await t.dropInvoiceMails(id, '账单已付款'); await t._log(null, 'invoice.paid', { id, by }); }
        return n === 1;
      });
    },
    async voidInvoice(id, reason, by) {
      return o.tx(async (t) => {
        const n = await t._run("UPDATE invoices SET status='void', void_reason=$1 WHERE id=$2 AND status='issued'", [reason, String(id)]);
        if (n === 1) { await t.dropInvoiceMails(id, '账单已作废'); await t._log(null, 'invoice.void', { id, by }); }
        return n === 1;
      });
    },
    async dropInvoiceMails(id, why) {
      for (const r of await all("SELECT outbox_id FROM invoice_reminders WHERE invoice_id=$1 AND outbox_id IS NOT NULL AND stage<>'hidden' ORDER BY seq", [String(id)])) await o.dropMail(r.outbox_id, why);
    },
    async billableProviders() { return all("SELECT p.id, p.category FROM providers p JOIN provider_meta m ON m.provider_id=p.id WHERE p.active=1 AND (m.source='legacy' OR (m.source='apply' AND m.claimed_at IS NOT NULL)) ORDER BY p.created_at, p.seq"); },
    async claimInvoiceReminder(invoiceId, stage) { return (await run('INSERT INTO invoice_reminders (invoice_id,stage,outbox_id,created_at) VALUES ($1,$2,NULL,$3) ON CONFLICT DO NOTHING', [invoiceId, String(stage), now()])) === 1; },
    async attachInvoiceReminder(invoiceId, stage, outboxId) { await q('UPDATE invoice_reminders SET outbox_id=$1 WHERE invoice_id=$2 AND stage=$3', [outboxId, invoiceId, String(stage)]); },
    async invoiceReminderOfMail(outboxId) { return (await one('SELECT invoice_id AS "invoiceId", stage FROM invoice_reminders WHERE outbox_id=$1', [outboxId])) || null; },
    async listInvoiceReminders(invoiceId) { return all('SELECT stage, outbox_id AS "outboxId" FROM invoice_reminders WHERE invoice_id=$1 ORDER BY created_at, seq', [invoiceId]); },
    async migrateLegacyProviders(period, periodStart, periodEnd, check, feeModel) {
      const out = [];
      for (const p of await all('SELECT * FROM providers WHERE id NOT IN (SELECT provider_id FROM provider_meta) ORDER BY seq')) {
        const r = await o.tx(async (t) => {
          const issues = check ? check(prow(p)) : [];
          if (feeModel) await t._q('UPDATE providers SET fee_model=$1 WHERE id=$2', [feeModel(p.category), p.id]);
          if ((await t._run('INSERT INTO provider_meta (provider_id,source,application_id,address,license_body,terms_version,claimed_at) VALUES ($1,$2,NULL,NULL,NULL,NULL,NULL) ON CONFLICT DO NOTHING', [p.id, issues.length ? 'legacy-hold' : 'legacy'])) !== 1) return null;
          if (issues.length) {
            await t._log(null, 'provider.migrate', { id: p.id, held: issues });
            return { id: p.id, held: issues };
          }
          const inv = await t.createInvoice({ providerId: p.id, period, periodStart, periodEnd, plan: 'migration', amountYen: 0, taxYen: 0, planVersion: 'migration', method: 'migration', dueDate: periodStart, status: 'paid', paidOn: jstToday(clock()), paidBy: 'migration' });
          await t._log(null, 'provider.migrate', { id: p.id, invoiceId: inv });
          return { id: p.id, held: null };
        });
        if (r) out.push(r);
      }
      return out;
    },
    async issueInvoice(inv, mailFor) {
      return o.tx(async (t) => {
        const id = await t.createInvoice(inv);
        if (!id) return null;
        const c = await t.providerContact(inv.providerId);
        if (c && !c.bounced && await t.claimInvoiceReminder(id, 'issued')) {
          const m = mailFor(await t.getInvoice(id));
          await t.attachInvoiceReminder(id, 'issued', await t.enqueueMail({ kind: 'billing', to: c.email, subject: m.subject, body: m.body }));
        }
        return id;
      });
    },
    async sendInvoiceStage(invoiceId, x) {
      return o.tx(async (t) => {
        for (const s of x.missed || []) await t.claimInvoiceReminder(invoiceId, s);
        if (x.skipOnly) { await t.claimInvoiceReminder(invoiceId, x.stage); return false; }
        if (!await t.claimInvoiceReminder(invoiceId, x.stage)) return false;
        const m = x.mail();
        await t.attachInvoiceReminder(invoiceId, x.stage, await t.enqueueMail({ kind: 'billing', to: x.to, subject: m.subject, body: m.body }));
        if (x.audit) await t._log(null, x.audit[0], x.audit[1]);
        return true;
      });
    },
  };
};
