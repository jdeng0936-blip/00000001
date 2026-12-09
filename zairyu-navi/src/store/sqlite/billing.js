// 展示费账单：开票、付款、作废、账单邮件的去重账本、老服务商的迁移。
// SQLite 版；PostgreSQL 版是 src/store/pg/billing.js（同样的方法、参数、返回值和错误，并排看）。
// 金额只按 src/billing.js 的价目表；issueInvoice、sendInvoiceStage 在一个事务里先占档再排邮件。
// 由 src/store.js 的 createSqliteStore 拼进 impl：c 是各块共用的东西（db、now、log、mustUser…，见那里），方法里的 this 是拼好的整个 impl。
// 规则（事务回调必须同步、有名字的方法、按账号写之前 mustUser）见 src/store.js 开头。
const crypto = require('node:crypto');
const { jstToday, safeCode, irow, prow } = require('../../store-common');

module.exports = function billingArea(c) {
  const { db, clock, now, log } = c;
  return {
    // ---- 账单 ----
    // inv：{ providerId, period, periodStart, periodEnd, plan, amountYen, taxYen, planVersion, method, dueDate, status?, paidOn?, paidBy? }。
    // 同一家同一期只有一张有效的（作废的不算），已经有了返回 null。参考编号形如 ZN2612-7KQ4MX。
    createInvoice(inv) {
      const id = crypto.randomUUID();
      for (let i = 0; ; i++) {
        const ref = 'ZN' + inv.period.slice(2, 4) + inv.period.slice(5, 7) + '-' + safeCode(6);
        {
          const r = db.prepare('INSERT OR IGNORE INTO invoices (id,provider_id,period,period_start,period_end,plan,amount_yen,tax_yen,plan_version,method,ref_code,status,issued_at,due_date,paid_on,paid_by,paid_note,void_reason) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,NULL,NULL)')
            .run(id, inv.providerId, inv.period, inv.periodStart, inv.periodEnd, inv.plan, inv.amountYen, inv.taxYen, inv.planVersion, inv.method, ref, inv.status || 'issued', now(), inv.dueDate, inv.paidOn || null, inv.paidBy || null);
          if (r.changes !== 1) {
            if (db.prepare("SELECT 1 FROM invoices WHERE provider_id=? AND period=? AND status<>'void'").get(inv.providerId, inv.period)) return null;
            if (i < 5) continue; // 参考编号撞上了：换一个再试
            throw new Error('参考编号生成失败');
          }
          log(null, 'invoice.issue', { id, providerId: inv.providerId, period: inv.period });
          return id;
        }
      }
    },
    getInvoice(id) { return irow(db.prepare('SELECT * FROM invoices WHERE id=?').get(String(id))); },
    invoiceFor(providerId, period) { return irow(db.prepare("SELECT * FROM invoices WHERE provider_id=? AND period=? AND status<>'void'").get(providerId, period)); },
    listInvoices(f) {
      f = f || {};
      const where = [], args = [];
      if (f.status) { where.push('status=?'); args.push(f.status); }
      if (f.providerId) { where.push('provider_id=?'); args.push(f.providerId); }
      return db.prepare('SELECT * FROM invoices' + (where.length ? ' WHERE ' + where.join(' AND ') : '') + ' ORDER BY period DESC, issued_at DESC').all(...args).map(irow);
    },
    // 标记已付款：只能从 issued 改。返回是否改成了。备注不进留痕。
    markInvoicePaid(id, paidOn, by, note) {
      const r = db.prepare("UPDATE invoices SET status='paid', paid_on=?, paid_by=?, paid_note=? WHERE id=? AND status='issued'").run(paidOn, by, note || null, String(id));
      if (r.changes === 1) { this.dropInvoiceMails(id, '账单已付款'); log(null, 'invoice.paid', { id, by }); }
      return r.changes === 1;
    },
    voidInvoice(id, reason, by) {
      const r = db.prepare("UPDATE invoices SET status='void', void_reason=? WHERE id=? AND status='issued'").run(reason, String(id));
      if (r.changes === 1) { this.dropInvoiceMails(id, '账单已作废'); log(null, 'invoice.void', { id, by }); }
      return r.changes === 1;
    },
    // 这张账单还在排队的提醒邮件不再发
    dropInvoiceMails(id, why) {
      for (const r of db.prepare("SELECT outbox_id FROM invoice_reminders WHERE invoice_id=? AND outbox_id IS NOT NULL AND stage<>'hidden'").all(String(id))) this.dropMail(r.outbox_id, why);
    },
    // 收展示费的服务商（经申请批准的和老服务商），在架的。经申请批准、还没领取令牌的不算：不展示、看不到咨询，
    // 所以不开账单、不发付款提醒，也不会收到“不再展示”的告知（领取之后下一轮 runOnce 再按普通规则开当期和下一期的账单）。
    billableProviders() { return db.prepare("SELECT p.id, p.category FROM providers p JOIN provider_meta m ON m.provider_id=p.id WHERE p.active=1 AND (m.source='legacy' OR (m.source='apply' AND m.claimed_at IS NOT NULL)) ORDER BY p.created_at, p.rowid").all(); },
    // 占下“这张账单的这一档邮件”。占到了返回 true（只有一次）。
    claimInvoiceReminder(invoiceId, stage) { return db.prepare('INSERT OR IGNORE INTO invoice_reminders (invoice_id,stage,outbox_id,created_at) VALUES (?,?,NULL,?)').run(invoiceId, String(stage), now()).changes === 1; },
    attachInvoiceReminder(invoiceId, stage, outboxId) { db.prepare('UPDATE invoice_reminders SET outbox_id=? WHERE invoice_id=? AND stage=?').run(outboxId, invoiceId, String(stage)); },
    invoiceReminderOfMail(outboxId) { const r = db.prepare('SELECT invoice_id AS invoiceId, stage FROM invoice_reminders WHERE outbox_id=?').get(outboxId); return r || null; },
    listInvoiceReminders(invoiceId) { return db.prepare('SELECT stage, outbox_id AS outboxId FROM invoice_reminders WHERE invoice_id=? ORDER BY created_at, rowid').all(invoiceId); },
    // 这套机制之前就有的服务商（没有 provider_meta 的）。check(row) 返回资料的问题（数组，空表示没问题；src/billing.js 按入驻申请的规则查：
    // 类别、登录番号的格式、所属会、保证类用语），feeModel(category) 返回按类别定的收费方式（不信库里存的值）。
    // - 没问题的：记为 legacy，补一张免费的当期账单（method migration），从下一期起照常收费。
    // - 有问题的：记为 legacy-hold，不展示、不开账单，令牌照常能用（还能回复以前的咨询）；要重新展示须走入驻申请（README“老服务商”）。
    // createApp 建好时和每一轮 runOnce 都会跑。返回 [{ id, held }]。留痕只写编号和问题的代号。
    migrateLegacyProviders(period, periodStart, periodEnd, check, feeModel) {
      const out = [];
      for (const p of db.prepare('SELECT * FROM providers WHERE id NOT IN (SELECT provider_id FROM provider_meta)').all()) {
        this.tx(() => {
          const issues = check ? check(prow(p)) : [];
          if (feeModel) db.prepare('UPDATE providers SET fee_model=? WHERE id=?').run(feeModel(p.category), p.id);
          if (db.prepare('INSERT OR IGNORE INTO provider_meta (provider_id,source,application_id,address,license_body,terms_version,claimed_at) VALUES (?,?,NULL,NULL,NULL,NULL,NULL)').run(p.id, issues.length ? 'legacy-hold' : 'legacy').changes !== 1) return;
          if (issues.length) {
            log(null, 'provider.migrate', { id: p.id, held: issues });
            out.push({ id: p.id, held: issues });
            return;
          }
          const inv = this.createInvoice({ providerId: p.id, period, periodStart, periodEnd, plan: 'migration', amountYen: 0, taxYen: 0, planVersion: 'migration', method: 'migration', dueDate: periodStart, status: 'paid', paidOn: jstToday(clock()), paidBy: 'migration' });
          log(null, 'provider.migrate', { id: p.id, invoiceId: inv });
          out.push({ id: p.id, held: null });
        });
      }
      return out;
    },
    // 开一张账单（createInvoice）；有联系邮箱、没退信时在同一个事务里排一封账单邮件（invoice_reminders 的 issued 一档）。
    // mailFor(账单) 返回 { subject, body }。同一期已经有了返回 null，否则返回新账单的 id
    issueInvoice(inv, mailFor) {
      return this.tx(() => {
        const id = this.createInvoice(inv);
        if (!id) return null;
        const c = this.providerContact(inv.providerId);
        if (c && !c.bounced && this.claimInvoiceReminder(id, 'issued')) {
          const m = mailFor(this.getInvoice(id));
          this.attachInvoiceReminder(id, 'issued', this.enqueueMail({ kind: 'billing', to: c.email, subject: m.subject, body: m.body }));
        }
        return id;
      });
    },
    // 账单的一档邮件（付款提醒 -7、-1、+1，不再展示 hidden），一个事务。o：{ missed, stage, skipOnly, to, mail, audit }：
    // missed 里的档记成“错过”（只占不发）；skipOnly 时这一档也只占不发，返回 false；这一档已经占过返回 false；
    // 否则 mail()（返回 { subject, body }）排进发件箱，有 audit（[动作, 细节]）时写一条留痕，返回 true
    sendInvoiceStage(invoiceId, o) {
      return this.tx(() => {
        for (const s of o.missed || []) this.claimInvoiceReminder(invoiceId, s);
        if (o.skipOnly) { this.claimInvoiceReminder(invoiceId, o.stage); return false; }
        if (!this.claimInvoiceReminder(invoiceId, o.stage)) return false;
        const m = o.mail();
        this.attachInvoiceReminder(invoiceId, o.stage, this.enqueueMail({ kind: 'billing', to: o.to, subject: m.subject, body: m.body }));
        if (o.audit) log(null, o.audit[0], o.audit[1]);
        return true;
      });
    },
  };
};
