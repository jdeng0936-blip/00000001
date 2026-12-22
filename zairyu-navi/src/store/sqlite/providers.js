// 服务商：资料和展示、入驻申请和审核、联系邮箱和领取令牌、新咨询通知。
// SQLite 版；PostgreSQL 版是 src/store/pg/providers.js（同样的方法、参数、返回值和错误，并排看）。
// 展示规则的宽限天数（configureListing，同步）记在入口文件的 listing 里。submitApplication、approveApplication、queueProviderNotice 各是一个事务。
// 由 src/store.js 的 createSqliteStore 拼进 impl：c 是各块共用的东西（db、now、log、mustUser…，见那里），方法里的 this 是拼好的整个 impl。
// 规则（事务回调必须同步、有名字的方法、按账号写之前 mustUser）见 src/store.js 开头。
const crypto = require('node:crypto');
const { jstToday, safeCode, isoOf, hash, newToken, reviewKeyOf, arow, prow, pmeta, listingOf, PRIO } = require('../../store-common');

module.exports = function providersArea(c) {
  const { db, clock, now, log, listing } = c;
  return {
    // ---- 服务商 ----
    // 管理员直接入驻（只有 createApp({ allowDirectProvider: true }) 时接口才开，测试和端到端用）。会返回令牌，所以正式环境不开。
    // source 记为 direct：不收展示费、在架就展示。
    createProvider(p) {
      const id = crypto.randomUUID(), token = newToken();
      this.tx(() => {
        db.prepare('INSERT INTO providers VALUES (?,?,?,?,?,?,?,?,?,?,?)').run(id, hash(token), p.name, p.category, p.area || null, p.langs || null, p.feeNote || null, p.licenseNo || null, p.feeModel, 1, now());
        db.prepare('INSERT INTO provider_meta (provider_id,source,application_id,address,license_body,terms_version,claimed_at) VALUES (?,?,?,?,?,?,?)').run(id, 'direct', null, p.address || null, p.licenseBody || null, null, now());
        log(null, 'provider.create', { id, category: p.category });
      });
      return Object.assign(this.getProvider(id), { token });
    },
    getProvider(id) { return prow(db.prepare('SELECT * FROM providers WHERE id=?').get(id)); },
    providerByToken(token) { return typeof token === 'string' && token ? prow(db.prepare('SELECT * FROM providers WHERE token_hash=? AND active=1').get(hash(token))) : null; },
    providerMeta(id) {
      return pmeta(db.prepare('SELECT * FROM provider_meta WHERE provider_id=?').get(id));
    },
    // 展示规则：在架（active=1），并且 direct（不收费），或者今天落在一段“已付款的覆盖”里。
    // 覆盖按账单的期间先后接起来（作废的不算）：
    // - 已付款的一张：接得上前一段（开始日不晚于前一段结束的第二天）就把这段延到它的 本期结束 + 宽限天数，接不上就另起一段。
    //   所以下架再上架、作废了中间一期、拖欠了几期之后，只要付了当期，当期就展示，不会被以前的旧覆盖挡住。
    // - 已开出还没付的一张：只能接在已付款的一段后面，把这段延到它的 付款期限 + 宽限天数（期限没过就不因为它下架；
    //   和 src/billing.js 发“不再展示”告知的条件 付款期限 + 宽限天数 < 今天 一致）。没有付过款的那一段不展示。
    // legacy-hold（老服务商迁移时资料没过检查）不展示；经申请批准、还没领取令牌的不展示。
    // 30 天免费期（src/billing.js 的 firstInvoice）记成一张金额 0 的已付款记录（period_start 批准日、period_end 批准日 + 30 天），按同一套规则接，
    // 只是它本身只覆盖到免费期最后一天、不加宽限（“展示到批准日 + 30 天”）；第一张账单的期限就是免费期最后一天，没付的照常再宽限 BILLING_GRACE_DAYS 天。
    // 免费期之后按天折算的第一期从免费期结束的第二天开始，正好接上。
    // 宽限天数由 configureListing 设（src/billing.js 按 BILLING_GRACE_DAYS 设好），默认 7。返回 { listed, listedUntil }，listedUntil 是展示到哪一天（direct 为 null）。
    configureListing(cfg) { if (cfg && Number.isInteger(cfg.graceDays)) listing.graceDays = cfg.graceDays; },
    providerListing(id, today) {
      today = today || jstToday(clock());
      const p = db.prepare('SELECT p.active, m.source, m.claimed_at FROM providers p LEFT JOIN provider_meta m ON m.provider_id=p.id WHERE p.id=?').get(id);
      if (!p) return listingOf(null);
      // 按上面的规则把账单接成一段段的覆盖（src/store-common.js 的 listingOf）
      return listingOf(p, db.prepare("SELECT period_start, period_end, due_date, status, method FROM invoices WHERE provider_id=? AND status IN ('paid','issued') ORDER BY period_start").all(id), today, listing.graceDays);
    },
    // 公开名单：按展示规则过滤，排列按入驻先后
    listProviders(category, today) {
      const rows = category ? db.prepare('SELECT * FROM providers WHERE active=1 AND category=? ORDER BY created_at, rowid').all(category) : db.prepare('SELECT * FROM providers WHERE active=1 ORDER BY created_at, rowid').all();
      return rows.filter((r) => this.providerListing(r.id, today).listed).map((r) => Object.assign(prow(r), (({ address, licenseBody }) => ({ address, licenseBody }))(this.providerMeta(r.id) || { address: '', licenseBody: '' })));
    },
    // 管理员看的全部服务商（含下架的）
    listAllProviders() { return db.prepare('SELECT * FROM providers ORDER BY created_at, rowid').all().map(prow); },
    // 上架或下架。下架时换掉令牌（谁也用不了的值），重新上架后要重新领取；还在排队的新咨询通知和账单邮件不再发。
    setProviderActive(id, on) {
      this.tx(() => {
        db.prepare('UPDATE providers SET active=? WHERE id=?').run(on ? 1 : 0, id);
        if (!on) {
          db.prepare('UPDATE providers SET token_hash=? WHERE id=?').run('revoked:' + newToken(), id);
          this.dropProviderMails(id, '服务商已下架');
          db.prepare('UPDATE provider_notices SET pending_since=NULL WHERE provider_id=?').run(id);
          log(null, 'provider.revoke', { id });
        }
        log(null, 'provider.active', { id, on: !!on });
      });
    },
    // 发给这家服务商、还在排队的新咨询通知（pnotice）和账单邮件（billing）不再发
    dropProviderMails(id, why) {
      const c = db.prepare('SELECT email FROM provider_contacts WHERE provider_id=?').get(id);
      if (!c) return;
      for (const r of db.prepare("SELECT id FROM outbox WHERE to_addr=? AND kind IN ('pnotice','billing') AND status NOT IN ('sent','failed','dropped')").all(c.email)) this.dropMail(r.id, why);
    },
    // ---- 入驻申请 ----
    // a：validateApplication 整理好的字段，加上 email、termsVersion。返回 { id, ref }。
    createApplication(a) {
      const id = crypto.randomUUID(), ref = 'A' + safeCode(7), t = now();
      db.prepare('INSERT INTO provider_applications (id,ref,status,category,name,address,license_no,license_body,fee_note,area,langs,fee_model,email,email_verified_at,terms_version,agreed_at,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
        .run(id, ref, 'pending', a.category, a.name, a.address, a.licenseNo || null, a.licenseBody || null, a.feeNote || null, a.area || null, a.langs || null, a.feeModel, a.email, t, a.termsVersion, t, t, t);
      log(null, 'papply.submit', { id, category: a.category });
      return { id, ref };
    },
    getApplication(id) { return arow(db.prepare('SELECT * FROM provider_applications WHERE id=?').get(String(id))); },
    applicationByRef(ref) { return arow(db.prepare('SELECT * FROM provider_applications WHERE ref=?').get(String(ref))); },
    // 这个邮箱最近的一份申请（查看或修改申请用）
    latestApplicationByEmail(email) { return arow(db.prepare('SELECT * FROM provider_applications WHERE email=? ORDER BY created_at DESC, rowid DESC LIMIT 1').get(email)); },
    // 这个邮箱有没有还在审核中（pending）或等着修改（changes_requested）的申请
    openApplicationByEmail(email) { return arow(db.prepare("SELECT * FROM provider_applications WHERE email=? AND status IN ('pending','changes_requested') LIMIT 1").get(email)); },
    // 这个邮箱是不是已经是某家服务商的联系邮箱
    providerByContact(email) { const r = db.prepare('SELECT provider_id FROM provider_contacts WHERE email=?').get(email); return r ? r.provider_id : null; },
    listApplications(status) {
      const rows = status ? db.prepare('SELECT * FROM provider_applications WHERE status=? ORDER BY created_at, rowid').all(status) : db.prepare('SELECT * FROM provider_applications ORDER BY created_at, rowid').all();
      return rows.map(arow);
    },
    // 要求修改后重新提交：只在 changes_requested 时能改，状态回到 pending。返回是否改成了。
    resubmitApplication(id, a, termsVersion) {
      const r = db.prepare("UPDATE provider_applications SET status='pending', category=?, name=?, address=?, license_no=?, license_body=?, fee_note=?, area=?, langs=?, fee_model=?, terms_version=?, agreed_at=?, updated_at=? WHERE id=? AND status='changes_requested'")
        .run(a.category, a.name, a.address, a.licenseNo || null, a.licenseBody || null, a.feeNote || null, a.area || null, a.langs || null, a.feeModel, termsVersion, now(), now(), id);
      if (r.changes === 1) log(null, 'papply.resubmit', { id });
      return r.changes === 1;
    },
    withdrawApplication(id) {
      const r = db.prepare("UPDATE provider_applications SET status='withdrawn', updated_at=?, decided_at=? WHERE id=? AND status IN ('pending','changes_requested')").run(now(), now(), id);
      if (r.changes === 1) log(null, 'papply.withdraw', { id });
      return r.changes === 1;
    },
    // 拒绝（rejected）或要求修改（changes_requested）。只能从 pending 改。理由存在申请里（发邮件要用），不进留痕。
    // notice：{ to, subject, body }，同一个事务里排进发件箱。
    // key：管理员看到的 reviewKey，和库里的对不上时不改，返回 false。
    decideApplication(id, status, by, msg, notice, key) {
      return this.tx(() => {
        const a = db.prepare("SELECT * FROM provider_applications WHERE id=? AND status='pending'").get(id);
        if (!a || reviewKeyOf(a) !== key) return false;
        const r = db.prepare("UPDATE provider_applications SET status=?, review_msg=?, decided_by=?, decided_at=?, updated_at=? WHERE id=? AND status='pending'").run(status, msg, by, now(), now(), id);
        if (r.changes !== 1) return false;
        if (notice) this.enqueueMail({ kind: 'notice', prio: PRIO.provider, to: notice.to, subject: notice.subject, body: notice.body });
        log(null, status === 'rejected' ? 'papply.reject' : 'papply.changes', { id, by });
        return true;
      });
    },
    // 批准：一个事务里建服务商（不发令牌：token_hash 是谁也用不了的 unclaimed:随机值，用联系邮箱领取）、补充资料、联系邮箱和免费期的覆盖记录，
    // 再排一封批准邮件。check：{ method, checkedOn, note } 登录番号的核对记录。invoice：billing.firstInvoice 算好的免费期记录。mail(inv)：返回 { subject, body }。
    // 只能从 pending 批准；key（管理员看到的 reviewKey）对不上、联系邮箱已经是别家服务商的时返回 null。返回 { providerId, freeUntil }（免费期的最后一天：批准日 + 30 天，日本时间）。
    approveApplication(id, by, check, invoice, mail, key) {
      return this.tx(() => {
        const a = db.prepare("SELECT * FROM provider_applications WHERE id=? AND status='pending'").get(id);
        if (!a || reviewKeyOf(a) !== key || db.prepare('SELECT 1 FROM provider_contacts WHERE email=?').get(a.email)) return null;
        const pid = crypto.randomUUID(), t = now();
        db.prepare('INSERT INTO providers VALUES (?,?,?,?,?,?,?,?,?,?,?)').run(pid, 'unclaimed:' + newToken(), a.name, a.category, a.area, a.langs, a.fee_note, a.license_no, a.fee_model, 1, t);
        db.prepare('INSERT INTO provider_meta (provider_id,source,application_id,address,license_body,terms_version,claimed_at) VALUES (?,?,?,?,?,?,NULL)').run(pid, 'apply', id, a.address, a.license_body, a.terms_version);
        db.prepare('INSERT INTO provider_contacts (provider_id,email,verified_at,notify_on,unsub_token,bounced_at) VALUES (?,?,?,1,?,NULL)').run(pid, a.email, a.email_verified_at, newToken());
        db.prepare("UPDATE provider_applications SET status='approved', provider_id=?, license_check_method=?, license_check_note=?, license_checked_on=?, license_checked_by=?, decided_by=?, decided_at=?, updated_at=? WHERE id=?")
          .run(pid, check ? check.method : null, check ? check.note || null : null, check ? check.checkedOn : null, check ? by : null, by, t, t, id);
        const inv = this.createInvoice(Object.assign({}, invoice, { providerId: pid }));
        const m = mail(this.getInvoice(inv));
        this.enqueueMail({ kind: 'notice', prio: PRIO.provider, to: a.email, subject: m.subject, body: m.body });
        log(null, 'papply.approve', { id, providerId: pid, by, method: check ? check.method : null });
        return { providerId: pid, freeUntil: invoice.periodEnd };
      });
    },
    // ---- 服务商的联系邮箱和令牌 ----
    providerContact(id) {
      const c = db.prepare('SELECT email, notify_on, unsub_token, bounced_at FROM provider_contacts WHERE provider_id=?').get(id);
      return c ? { email: c.email, notify: !!c.notify_on, unsubToken: c.unsub_token, bounced: !!c.bounced_at } : null;
    },
    // 能用联系邮箱领取令牌的服务商：经申请批准、在架、联系邮箱是这个。没有返回 null。
    claimableProviderByEmail(email) {
      const r = db.prepare("SELECT p.id FROM provider_contacts c JOIN providers p ON p.id=c.provider_id JOIN provider_meta m ON m.provider_id=p.id WHERE c.email=? AND p.active=1 AND m.source='apply'").get(email);
      return r ? r.id : null;
    },
    // 发新令牌（只返回这一次，库里存哈希），旧令牌立即失效。notice：{ to, subject, body } 同一事务里排进发件箱。
    claimProviderToken(id, notice) {
      const token = newToken();
      this.tx(() => {
        db.prepare('UPDATE providers SET token_hash=? WHERE id=?').run(hash(token), id);
        // claimed_at 只记第一次领取（换令牌不改）：展示费从第一次领取那天算（src/billing.js 的 claimDayOf）
        db.prepare('UPDATE provider_meta SET claimed_at=COALESCE(claimed_at, ?) WHERE provider_id=?').run(now(), id);
        if (notice) this.enqueueMail({ kind: 'notice', prio: PRIO.provider, to: notice.to, subject: notice.subject, body: notice.body });
        log(null, 'provider.claim', { id });
      });
      return token;
    },
    // 新咨询通知的开关。关掉时还在排队的通知不发。没有联系邮箱返回 false。
    setProviderNotify(id, on) {
      return this.tx(() => {
        const r = db.prepare('UPDATE provider_contacts SET notify_on=? WHERE provider_id=?').run(on ? 1 : 0, id);
        if (r.changes !== 1) return false;
        if (!on) {
          const c = db.prepare('SELECT email FROM provider_contacts WHERE provider_id=?').get(id);
          for (const m of db.prepare("SELECT id FROM outbox WHERE to_addr=? AND kind='pnotice' AND status NOT IN ('sent','failed','dropped')").all(c.email)) this.dropMail(m.id, '已关闭新咨询通知');
          db.prepare('UPDATE provider_notices SET pending_since=NULL WHERE provider_id=?').run(id);
        }
        log(null, 'provider.notify', { id, on: !!on });
        return true;
      });
    },
    // 凭通知邮件里的退订令牌关掉新咨询通知。令牌不存在、已经关掉的什么都不改。
    providerUnsubscribe(token) {
      const r = typeof token === 'string' && token ? db.prepare('SELECT provider_id FROM provider_contacts WHERE unsub_token=? AND notify_on=1').get(token) : null;
      return r ? this.setProviderNotify(r.provider_id, false) : false;
    },
    // ---- 新咨询通知 ----
    // 到时间该排一封通知的服务商：第一条新咨询之后过了 delayMs，离上一封过了 intervalMs，没有还在排队的一封
    dueNotices(delayMs, intervalMs) {
      const t = clock();
      return db.prepare("SELECT n.provider_id AS providerId, n.pending_since AS pendingSince FROM provider_notices n WHERE n.pending_since IS NOT NULL AND n.pending_since<=? AND (n.last_sent_at IS NULL OR n.last_sent_at<=?) AND NOT EXISTS (SELECT 1 FROM outbox o WHERE o.id=n.outbox_id AND o.status NOT IN ('sent','failed','dropped'))")
        .all(isoOf(t - delayMs), isoOf(t - intervalMs));
    },
    // 这段时间里发给这家的新咨询有几条（用户删了账号的已经不在了）
    countInquiries(providerId, from, to) { return db.prepare('SELECT COUNT(*) AS n FROM inquiries WHERE provider_id=? AND created_at>=? AND created_at<=?').get(providerId, from, to).n; },
    // 记下“这一封通知统计的是 from 到 to”，清掉 pending_since。outboxId 为空表示数量是 0、不发。
    noticeQueued(providerId, from, to, outboxId) {
      db.prepare('UPDATE provider_notices SET pending_since=NULL, last_sent_at=CASE WHEN ? IS NULL THEN last_sent_at ELSE ? END, outbox_id=COALESCE(?, outbox_id), win_start=?, win_end=? WHERE provider_id=?').run(outboxId, now(), outboxId, from, to, providerId);
    },
    noticeOfMail(outboxId) { const r = db.prepare('SELECT provider_id AS providerId, win_start AS winStart, win_end AS winEnd FROM provider_notices WHERE outbox_id=?').get(outboxId); return r || null; },
    // 提交入驻申请并排一封“已收到”的邮件（同一个事务）。mailFor(ref) 返回 { subject, body }。
    // 事务里再查一次：这个邮箱已经有审核中或等修改的申请、或已经是服务商的联系邮箱时什么都不写，返回 { conflict: 'open' 或 'provider' }
    submitApplication(a, mailFor) {
      return this.tx(() => {
        if (this.openApplicationByEmail(a.email)) return { conflict: 'open' };
        if (this.providerByContact(a.email)) return { conflict: 'provider' };
        const x = this.createApplication(a), m = mailFor(x.ref);
        this.enqueueMail({ kind: 'notice', prio: PRIO.provider, to: a.email, subject: m.subject, body: m.body });
        return x;
      });
    },
    // 现在能不能给这家发新咨询通知：在架、有联系邮箱、开着通知、没退信。能的话返回 { p, c }（getProvider、providerContact 的结果）
    noticeTarget(providerId) {
      const p = this.getProvider(providerId), c = p && p.active ? this.providerContact(providerId) : null;
      return c && c.notify && !c.bounced ? { p, c } : null;
    },
    // 排一封新咨询通知（一个事务，notifier.runOnce 用）：from 到 to 的新咨询是 0 条、或现在不能发，只清掉 pending_since，返回 false。
    // mailFor(条数, 类别, 退订令牌) 返回 { subject, body, headers }
    // 事务里先再看一次 pending_since 还是不是 from：dueNotices 是在事务外读的，两轮重叠（同一进程的定时器和 admin billing/run，
    // 或者另一个进程的 npm run jobs）时，先跑完的那一轮已经清掉了它，后面这一轮就不再排（返回 false，什么都不动；之后来的新咨询留给下一轮）。
    queueProviderNotice(providerId, from, to, mailFor) {
      return this.tx(() => {
        const cur = db.prepare('SELECT pending_since AS p FROM provider_notices WHERE provider_id=?').get(providerId);
        if (!cur || cur.p !== from) return false;
        const n =this.countInquiries(providerId, from, to), tg = this.noticeTarget(providerId);
        if (!n || !tg) { this.noticeQueued(providerId, from, to, null); return false; }
        const m = mailFor(n, tg.p.category, tg.c.unsubToken);
        this.noticeQueued(providerId, from, to, this.enqueueMail({ kind: 'pnotice', to: tg.c.email, subject: m.subject, body: m.body, headers: m.headers }));
        return true;
      });
    },
  };
};
