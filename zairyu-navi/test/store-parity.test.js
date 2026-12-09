// 两种存储（src/store.js 的 SQLite、src/store-pg.js 的 PostgreSQL）跑同一串操作，逐步比对返回值（含出错时的说明、status、code）。
// - 用同一个拨动的时钟，同一时刻写进去的几行（排序的键相同）也要按同样的先后返回。
// - 随机的值（编号、令牌、参考编号）按第一次出现的先后换成 <R1>、<R2>…，两边各自换，所以“哪一行在前”不同也会比出来。
// - PostgreSQL：有 DATABASE_URL 就用它（npm run test:pg、CI 的服务容器），表放在一个用完就删的 zt_ 开头的 schema 里；
//   没有就用 tools/pg-dev.js 起一个临时库（本机装了 PostgreSQL 16 时）；都不行就跳过 PG 这一半，并说明原因。
const test = require('node:test');
const assert = require('node:assert');
const { createStore, RETENTION } = require('../src/store');

const T0 = Date.parse('2026-11-27T03:00:00.000Z');

const { pgTarget, stopPg, newSchema, dropSchema } = require('./pg-helper');

// ---- 随机值换成占位 ----
const RANDOM = [
  /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, // crypto.randomUUID
  /(?<![A-Za-z0-9_-])[A-Za-z0-9_-]{43}(?![A-Za-z0-9_-])/g, // newToken（32 字节 base64url）
  /ZN\d{4}-[2-9A-HJKMNP-Z]{6}/g, // 账单的参考编号
  /(?<![A-Za-z0-9])A[2-9A-HJKMNP-Z]{7}(?![A-Za-z0-9])/g // 申请编号
];
function normalizer() {
  const map = new Map();
  const sub = (s) => { let out = s; for (const re of RANDOM) out = out.replace(re, (m) => { if (!map.has(m)) map.set(m, '<R' + (map.size + 1) + '>'); return map.get(m); }); return out; };
  const walk = (v) => {
    if (typeof v === 'string') return sub(v);
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === 'object') { const o = {}; for (const k of Object.keys(v)) o[k] = walk(v[k]); return o; }
    return v;
  };
  return walk;
}

// ---- 一串操作：在 test/store-scenario.js（tools/migrate-sqlite-to-pg.js 的测试也用它造一个各张表都有数据的库） ----
const { scenario } = require('./store-scenario');

async function runOn(make) {
  const clk = { t: T0 };
  const s = make(() => clk.t);
  try { return await scenario(s, clk); } finally { await s.close(); }
}

test('两种存储跑同一串操作，每一步的返回值一样（PostgreSQL 那一半没有库时跳过）', { timeout: 120000 }, async (t) => {
  const lite = await runOn((clock) => createStore(':memory:', { backend: 'sqlite', clock }));
  assert.ok(lite.length > 250, '步骤数：' + lite.length);
  // SQLite 自己跑两遍也一样（占位换得对，比对本身可信）
  const lite2 = await runOn((clock) => createStore(':memory:', { backend: 'sqlite', clock }));
  assert.deepStrictEqual(normalizer()(lite2), normalizer()(lite));
  const pg = await pgTarget();
  if (!pg.url) { t.skip(pg.why); return; }
  const schema = newSchema();
  try {
    const pgl = await runOn((clock) => createStore(null, { backend: 'pg', databaseUrl: pg.url, schema, clock }));
    const a = normalizer()(lite), b = normalizer()(pgl);
    assert.equal(b.length, a.length);
    for (let i = 0; i < a.length; i++) assert.deepStrictEqual(b[i], a[i], '第 ' + (i + 1) + ' 步（' + a[i][0] + '）两边不一样');
  } finally {
    try { await dropSchema(pg.url, schema); } catch (e) { /* 库已经停了 */ }
  }
});

// ---- 同时来的请求：先查再写的几处在 PostgreSQL 上靠锁（src/store-pg.js 开头的编号、src/store/pg/ 各块开头的清单），结果要和 SQLite（一个方法同步执行完）一样 ----
async function concurrency(s) {
  const out = {};
  const settle = async (n, fn) => (await Promise.allSettled(Array.from({ length: n }, (_, i) => fn(i)))).map((r) => (r.status === 'fulfilled' ? { ok: r.value } : { err: r.reason && (r.reason.code || r.reason.status || r.reason.message) }));
  const okN = (rs, pred) => rs.filter((r) => 'ok' in r && (!pred || pred(r.ok))).length;
  const u = await s.createUser();
  const ev = await settle(20, (i) => s.addEvent(u.id, { type: 'move', date: '2026-12-0' + (1 + (i % 9)) }, 5));
  out.events = { ok: okN(ev), full: ev.filter((r) => r.err === 409).length, count: await s.countEvents(u.id) };
  const key = s.rateKey('cc', u.id);
  const hits = await settle(20, () => s.hit([{ key, max: 3, windowMs: 60000 }]));
  out.hit = { passed: okN(hits, (v) => v === 0), limited: okN(hits, (v) => v > 0) };
  for (let i = 0; i < 10; i++) await s.enqueueMail({ kind: 'notice', to: 'c' + i + '@example.com', subject: 's', body: 'b' });
  const cl = await settle(20, () => s.claimNext(60000));
  const ids = cl.filter((r) => r.ok).map((r) => r.ok.id);
  out.claim = { got: ids.length, distinct: new Set(ids).size, empty: okN(cl, (v) => v === null) };
  const pv = await s.createProvider({ name: '店', category: 'mobile', feeModel: 'affiliate_disclosed' });
  const iq = await settle(10, () => s.addInquiries(u.id, [{ providerId: pv.id, category: 'mobile', summary: '同一句话' }], { summary: '同一句话' }));
  out.inquiries = { ok: okN(iq), dup: iq.filter((r) => r.err === 'dup').length, listed: (await s.listInquiries(u.id)).length };
  const app = { category: 'mobile', name: '店', address: '大阪', feeModel: 'affiliate_disclosed', email: 'same@example.com', termsVersion: 't1' };
  const ap = await settle(10, () => s.submitApplication(app, (ref) => ({ subject: ref, body: ref })));
  out.apply = { ok: okN(ap, (v) => v && v.id), conflict: okN(ap, (v) => v && v.conflict === 'open'), listed: (await s.listApplications()).length };
  const plans = await settle(10, () => s.addExamPlan(u.id, { examId: 'jlpt' }, 3));
  out.plans = { ok: okN(plans), count: (await s.listExamPlans(u.id)).length };
  const res = await settle(10, () => s.addExamResult(u.id, { examId: 'jlpt', passed: 'na' }, 4));
  out.results = { ok: okN(res), count: (await s.listExamResults(u.id)).length };
  const drafts = await settle(10, () => s.createFormDraft(u.id, 'f', '2026-11-01', {}, 2));
  out.drafts = { ok: okN(drafts), count: await s.countFormDrafts(u.id) };
  const rem = await settle(10, () => s.claimReminder(u.id, 'k', '2026-12-01', 1, 'queued'));
  out.reminder = okN(rem, (v) => v === true);
  const led = await settle(12, (i) => s.upsertLedger(u.id, { kind: 'pension', period: '2026-0' + (1 + (i % 3)), via: 'self' }));
  out.ledger = { ok: okN(led), count: await s.countLedger(u.id) };
  await settle(10, () => s.recordAiUsage(u.id, '2026-11-27', 'm', { requests: 1, input_tokens: 10 }, 5, false));
  out.ai = { usage: await s.listAiUsage('2026-11-27', '2026-11-27'), spend: await s.aiSpend('2026-11-27', '2026-11-01', u.id) };
  await settle(10, () => s.bumpKbGap('2026-11-27', 'A', '1-1'));
  out.kb = await s.listKbGaps('2026-11-27', '2026-11-27');
  const user = await s.getUser(u.id);
  const saves = await settle(10, () => s.saveUser(Object.assign({}, user, { profile: Object.assign({}, user.profile) }), 'profile.update', null, user.version));
  out.saveUser = { ok: okN(saves, (v) => v === user.version + 1), stale: okN(saves, (v) => v === null) };
  return out;
}

test('同时来的请求：条数上限、限流、发件箱一封只占一次、重复的咨询和申请只进一条（两种存储结果一样）', { timeout: 120000 }, async (t) => {
  const lite = createStore(':memory:', { backend: 'sqlite' });
  let a;
  try { a = await concurrency(lite); } finally { await lite.close(); }
  assert.deepStrictEqual(a.events, { ok: 5, full: 15, count: 5 });
  assert.deepStrictEqual(a.hit, { passed: 3, limited: 17 });
  assert.deepStrictEqual(a.claim, { got: 10, distinct: 10, empty: 10 });
  assert.deepStrictEqual(a.inquiries, { ok: 1, dup: 9, listed: 1 });
  assert.deepStrictEqual(a.apply, { ok: 1, conflict: 9, listed: 1 });
  assert.equal(a.reminder, 1); assert.equal(a.saveUser.ok, 1);
  const pg = await pgTarget();
  if (!pg.url) { t.skip(pg.why); return; }
  const schema = newSchema();
  const s = createStore(null, { backend: 'pg', databaseUrl: pg.url, schema });
  try {
    const b = await concurrency(s);
    assert.deepStrictEqual(b, a);
    // 删号和写入同时发生：删完之后不留下这个账号的行（外键 ON DELETE CASCADE 加上 deleteUser 锁住 users 那一行）
    const u = await s.createUser();
    await s.saveChat(u.id, [{ role: 'user', content: '你好' }]);
    const writes = [s.deleteUser(u.id)];
    for (let i = 0; i < 8; i++) {
      writes.push(s.addEvent(u.id, { type: 'move', date: '2026-12-01' }));
      writes.push(s.upsertLedger(u.id, { kind: 'health', period: '2026-0' + (1 + i), via: 'self' }));
      writes.push(s.saveChat(u.id, [{ role: 'user', content: '再问' + i }]));
      writes.push(s.recordAiUsage(u.id, '2026-11-27', 'm', {}, 1, false));
    }
    const rs = await Promise.allSettled(writes);
    assert.equal(rs[0].status, 'fulfilled');
    for (const r of rs) if (r.status === 'rejected') assert.equal(r.reason.code, 'gone', '写在删号之后的只会因为账号不在而失败：' + r.reason.message);
    for (const tb of await s.userTables()) assert.equal(await s.countRows(tb, u.id), 0, tb + ' 里留下了删掉的账号的行');
  } finally {
    await s.close();
    try { await dropSchema(pg.url, schema); } catch (e) { /* 库已经停了 */ }
  }
});

test.after(() => stopPg());
