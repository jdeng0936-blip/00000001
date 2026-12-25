// 几台应用机（几个 createApp，各自一个连接池）和单独的定时任务进程共用一个 PostgreSQL 时的安全性（docs/tech-stack-options.md 第四节 1a 第 ④ 项，
// docs/TODO.md 第 20 条）。每个场景同时从两台“机器”打过去，查不变量：每个上限只有一个赢家、邮件和通知和账单和提醒不重复、助手的占位跨机器互斥、
// 删号时同时写进来的不留行、花费最多超出文档写的那一句（src/aicost.js 开头）。
// - PostgreSQL：两个 store（两个连接池）指向同一个临时 schema，各接一个 createApp。没有 PostgreSQL 时这一半跳过并说明原因（见 test/pg-helper.js）。
// - SQLite：同样的场景，两个 createApp 共用一个 store（一个库文件），结果要和 PostgreSQL 一样（SQLite 只用于单机部署，见 README“数据库”）。
// - 故意改坏的版本（break）：把 store 的一个方法换成“先查再写”或进程内存里的旧写法，同样的场景必须查出违规——证明这些测试真的抓得到并发问题。
//   至少覆盖：助手的占位（slot）、花费上限（cap）、发件箱（outbox）、事件的条数上限（events）。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createApp, PROVIDER_TERMS_VERSION: PV, WRITE_LIMITS, EMAIL_LIMITS } = require('../src/server');
const { createStore, jstToday, MAX_ATTEMPTS } = require('../src/store');
const { MAX_SESSIONS } = require('../src/store-common');
const { deliverOutbox } = require('../src/mailer');
const { EVENTS_MAX } = require('../src/validate');
const { pgTarget, stopPg, newSchema, dropSchema } = require('./pg-helper');

const WIDE = { max: 100000, windowMs: 3600000 };
const wideOf = (o) => Object.fromEntries(Object.keys(o).map((k) => [k, [WIDE]]));
const ALICE = 'alice-token-0123456789abcdef';
const MIN = 60 * 1000;
const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));
const MODEL = 'claude-sonnet-5-5';
const DEADLINE = 5000, LEASE = DEADLINE + 60 * 1000; // server.js 的租约：总时限 + 60 秒

// ---- 一组“机器”：kind 'pg' 两个连接池，'sqlite' 两个 app 共用一个 store。o.wrap(store, i) 换掉 store 的方法（故意改坏的版本） ----
async function cluster(kind, o) {
  o = o || {};
  const clk = { t: Date.parse(o.at || '2026-11-27T03:00:00Z') };
  const clock = () => clk.t;
  let base, url = null, schema = null, dir = null, file = null;
  if (kind === 'pg') {
    url = (await pgTarget()).url; schema = newSchema();
    base = [0, 1].map(() => createStore(null, { backend: 'pg', databaseUrl: url, schema, clock, poolMax: 8 }));
    for (const s of base) await s.ready();
  } else {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zn-cc-')); file = path.join(dir, 'a.db');
    const s = createStore(file, { backend: 'sqlite', clock }); base = [s, s];
  }
  // 直接查表（故意改坏的版本和核对用）。语句用 ? 占位
  let rawDb = null;
  const raw = async (sql, ...a) => {
    if (kind === 'pg') {
      if (!rawDb) { const pg = require('pg'); rawDb = new pg.Pool({ connectionString: url, max: 4, options: '-c search_path=' + schema, types: { getTypeParser: (oid, f) => (oid === 20 || oid === 1700 ? (v) => (v === null ? null : Number(v)) : pg.types.getTypeParser(oid, f)) } }); }
      let i = 0; return (await rawDb.query(sql.replace(/\?/g, () => '$' + (++i)), a)).rows;
    }
    if (!rawDb) { const { DatabaseSync } = require('node:sqlite'); rawDb = new DatabaseSync(file); rawDb.exec('PRAGMA busy_timeout = 5000'); }
    const st = rawDb.prepare(sql);
    return /^\s*select/i.test(sql) ? st.all(...a) : (st.run(...a), []);
  };
  const stores = base.map((s, i) => (o.wrap ? o.wrap(s, i, { raw, clock }) : s));
  const cl = { kind, clk, clock, stores, raw, sent: [], llmCalls: 0, llmDelay: o.llmDelay || 120, usage: o.usage || { input_tokens: 100, output_tokens: 50 } };
  const llm = async () => { cl.llmCalls++; await sleep(cl.llmDelay); return { stop_reason: 'end_turn', usage: cl.usage, content: [{ type: 'text', text: '【A】好的。' }] }; };
  cl.senders = [0, 1].map((i) => ({ name: 'test', dev: true, timeoutMs: 1000, async send(m) { await sleep(o.sendDelay || 1); cl.sent.push({ via: i, id: m.id, to: m.to, subject: m.subject }); return {}; } }));
  cl.apps = stores.map((store, i) => createApp(Object.assign({
    store, clock, adminTokens: { alice: ALICE }, emailLimits: wideOf(EMAIL_LIMITS), applyLimit: [WIDE], signupLimit: WIDE,
    writeLimits: wideOf(WRITE_LIMITS), chatDailyMax: 100000, chatDeadlineMs: DEADLINE, appUrl: 'https://navi.example.jp', sender: cl.senders[i], llm,
    notify: { delayMin: 0, intervalMin: 60 }
  }, o.app || {})));
  for (const a of cl.apps) await new Promise((ok) => a.server.listen(0, '127.0.0.1', ok));
  const bases = cl.apps.map((a) => 'http://127.0.0.1:' + a.server.address().port);
  cl.call = async (i, method, p, body, token) => {
    const r = await fetch(bases[i % 2] + p, { method, headers: Object.assign(body ? { 'content-type': 'application/json' } : {}, token ? { authorization: 'Bearer ' + token } : {}), body: body ? JSON.stringify(body) : undefined });
    const text = await r.text();
    let b = null; try { b = text ? JSON.parse(text) : null; } catch (e) { b = text; }
    return { status: r.status, body: b };
  };
  cl.settle = async () => { for (const a of cl.apps) await a.settle(); };
  cl.newUser = async (i) => { const r = await cl.call(i || 0, 'POST', '/api/users', { accept: cl.apps[0].termsVersion }); assert.equal(r.status, 201, JSON.stringify(r.body)); return r.body; };
  cl.codeTo = async (email) => { await cl.settle(); const m = (await base[0].listOutbox({ to: email })).filter((x) => x.kind === 'code').pop(); return m && (/验证码：(\d{6})/.exec(m.body) || [])[1]; };
  // 服务商：申请（邮箱验证码）、批准、领取令牌，都走第一台机器的接口
  cl.apply = async (email) => {
    const c = await cl.call(0, 'POST', '/api/provider-apply/code', { email }); assert.equal(c.status, 202, JSON.stringify(c.body));
    const r = await cl.call(0, 'POST', '/api/provider-apply', { challengeId: c.body.challengeId, code: await cl.codeTo(email), category: 'gyosei', name: '大阪中文行政书士事务所', address: '大阪府大阪市北区梅田1-2-3', licenseNo: '第１２３４５６７８号', licenseBody: '大阪府行政書士会', feeNote: '首次咨询30分钟5,500日元', area: '大阪', langs: '中文', agree: PV });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    return base[0].applicationByRef(r.body.ref);
  };
  cl.approveBody = (a) => ({ licenseCheck: { method: 'association_search', checkedOn: jstToday(clk.t), note: '会员检索一致' }, reviewKey: a.reviewKey });
  cl.onboard = async (email) => {
    const a = await cl.apply(email);
    const ap = await cl.call(0, 'POST', '/api/admin/applications/' + a.id + '/approve', cl.approveBody(a), ALICE); assert.equal(ap.status, 200, JSON.stringify(ap.body));
    const c = await cl.call(0, 'POST', '/api/provider-claim/code', { email }); assert.equal(c.status, 202);
    const t = await cl.call(0, 'POST', '/api/provider-claim', { challengeId: c.body.challengeId, code: await cl.codeTo(email) }); assert.equal(t.status, 200, JSON.stringify(t.body));
    return { providerId: ap.body.providerId, token: t.body.token };
  };
  cl.close = async () => {
    for (const a of cl.apps) { await a.settle(); a.server.close(); a.server.closeAllConnections(); }
    if (rawDb) { if (kind === 'pg') await rawDb.end(); else rawDb.close(); }
    for (const s of new Set(base)) await s.close();
    if (schema) { try { await dropSchema(url, schema); } catch (e) { /* 库已经停了 */ } }
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  };
  return cl;
}
// store 的一份拷贝，换掉其中几个方法（schema 是不可枚举的，另外带上）
const patch = (s, over) => Object.defineProperty(Object.assign({}, s, over), 'schema', { value: s.schema, enumerable: false });
const tally = (rs) => { const c = {}; for (const r of rs) c[r.status] = (c[r.status] || 0) + 1; return c; };

// 每个场景跑在一种存储上（拿到 cluster），返回结果；check 返回违规的说明（空数组 = 没问题）
async function runOn(kind, scenario, o) { const cl = await cluster(kind, o); try { return await scenario(cl); } finally { await cl.close(); } }
async function pgOr(t) { const pg = await pgTarget(); if (!pg.url) { t.skip(pg.why); return false; } return true; }

// ==== 1. 助手“同一个账号同一时间只答一句” ====
async function slotScenario(cl) {
  const u = await cl.newUser();
  const rs = await Promise.all(Array.from({ length: 8 }, (_, i) => cl.call(i, 'POST', `/api/users/${u.id}/chat`, { message: '问一句' + i }, u.token)));
  return { u, codes: tally(rs), llmCalls: cl.llmCalls };
}
const slotCheck = (r) => {
  const v = [];
  if (r.codes[200] !== 1) v.push('同时答了 ' + (r.codes[200] || 0) + ' 句（应为 1）');
  if (r.codes[409] !== 7) v.push('409 有 ' + (r.codes[409] || 0) + ' 个（应为 7）');
  if (r.llmCalls !== 1) v.push('模型被调了 ' + r.llmCalls + ' 次');
  return v;
};
// 故意改坏：每台机器自己在内存里记“正在答”（第 ④ 项之前的写法）
const brokenSlot = (s) => { const busy = new Set(); return patch(s, { async claimChat(u) { if (busy.has(u)) return false; busy.add(u); return true; }, async releaseChat(u) { busy.delete(u); return true; } }); };

for (const kind of ['sqlite', 'pg']) {
  test('[' + kind + '] 助手的占位跨机器互斥：两台机器同时来 8 句只答 1 句；答完放开；占着的进程崩了，租约过期后能接手', { timeout: 60000 }, async (t) => {
    if (kind === 'pg' && !await pgOr(t)) return;
    await runOn(kind, async (cl) => {
      const r = await slotScenario(cl);
      assert.deepEqual(slotCheck(r), []);
      const chat = (i) => cl.call(i, 'POST', `/api/users/${r.u.id}/chat`, { message: '再问' }, r.u.token);
      assert.equal((await chat(1)).status, 200, '答完放开了，另一台机器接着能问');
      // 另一台机器占着就崩了（没放开）：租约没过期时 409，过期以后接手
      assert.equal(await cl.stores[0].claimChat(r.u.id, 'crashed-instance', LEASE), true);
      assert.equal((await chat(1)).status, 409);
      cl.clk.t += LEASE - 1000; assert.equal((await chat(1)).status, 409, '还没过期');
      cl.clk.t += 1001; assert.equal((await chat(1)).status, 200, '过期以后接手');
      assert.equal(await cl.stores[1].releaseChat(r.u.id, 'crashed-instance'), false, '崩掉的那一句晚到的放开不会删掉别人的租约');
      // 过期的租约由定期清理删掉
      assert.equal(await cl.stores[0].claimChat(r.u.id, 'crashed-again', LEASE), true);
      cl.clk.t += LEASE; await cl.apps[0].purge();
      assert.equal((await cl.raw('SELECT COUNT(*) AS n FROM chat_leases'))[0].n, 0);
    });
  });
}
test('故意改坏（每台机器自己在内存里记“正在答”）：两台机器各答一句，查得出来', { timeout: 60000 }, async (t) => {
  for (const kind of ['sqlite', 'pg']) {
    if (kind === 'pg' && !(await pgTarget()).url) { t.diagnostic('PostgreSQL 那一半跳过：' + (await pgTarget()).why); continue; }
    const v = slotCheck(await runOn(kind, slotScenario, { wrap: brokenSlot }));
    assert.ok(v.length > 0, kind + '：改坏的版本应查出违规');
    t.diagnostic(kind + ' 改坏的版本：' + v.join('；'));
  }
});

// ==== 2. 花费上限：同时开始的几句最多超出一句的花费（src/aicost.js 开头） ====
// 每句实际花 0.10 美元（输出 10000 token × 10 美元/百万），预留 0.20；全站每天上限 1 美元，已经花了 0.95
const CAP = { dailyUsd: 1, monthlyUsd: 100, userDailyUsd: 1, downgradeModel: null, downgradeAt: 0.8, reserveUsd: 0.2 };
const ANSWER = 100000, CAP_MICRO = 1000000;
async function capScenario(cl) {
  const day = jstToday(cl.clk.t);
  await cl.stores[0].recordAiUsage(null, day, MODEL, { requests: 1, output_tokens: 95000 }, 950000);
  const users = []; for (let i = 0; i < 6; i++) users.push(await cl.newUser(i));
  const rs = await Promise.all(users.map((u, i) => cl.call(i, 'POST', `/api/users/${u.id}/chat`, { message: '问一句' }, u.token)));
  return { codes: tally(rs), capped: rs.filter((r) => r.status === 429 && /总预算已经用完/.test(r.body.error)).length, spent: (await cl.stores[0].aiSpend(day, day.slice(0, 8) + '01')).day, leases: (await cl.raw('SELECT COUNT(*) AS n FROM chat_leases'))[0].n };
}
const capCheck = (r) => {
  const v = [];
  if (r.spent > CAP_MICRO + ANSWER) v.push('花了 ' + r.spent / 1e6 + ' 美元，超过上限 + 一句（' + (CAP_MICRO + ANSWER) / 1e6 + '）');
  if (!(r.codes[200] >= 1)) v.push('一句都没答');
  return v;
};
// 故意改坏：只看已经记下的花费（不算正在答的句子的预留），第 ④ 项之前的写法
const brokenCap = (s) => patch(s, { async admitChat(u, h, day, monthStart, decide) { return decide(await s.aiSpend(day, monthStart, u)); } });

for (const kind of ['sqlite', 'pg']) {
  test('[' + kind + '] 花费上限：两台机器同时开始 6 句，全站只多花一句（预留算进上限），其余 429；租约都放开了', { timeout: 60000 }, async (t) => {
    if (kind === 'pg' && !await pgOr(t)) return;
    const r = await runOn(kind, capScenario, { app: { aiCost: CAP }, usage: { input_tokens: 0, output_tokens: 10000 } });
    assert.deepEqual(capCheck(r), []);
    assert.deepEqual(r.codes, { 200: 1, 429: 5 }); assert.equal(r.capped, 5);
    assert.equal(r.spent, 1050000, '0.95 + 一句 0.10');
    assert.equal(r.leases, 0);
  });
}
test('故意改坏（不算正在答的句子的预留）：6 句都放行，花费超出上限 + 一句，查得出来', { timeout: 60000 }, async (t) => {
  for (const kind of ['sqlite', 'pg']) {
    if (kind === 'pg' && !(await pgTarget()).url) { t.diagnostic('PostgreSQL 那一半跳过'); continue; }
    const r = await runOn(kind, capScenario, { app: { aiCost: CAP }, usage: { input_tokens: 0, output_tokens: 10000 }, wrap: brokenCap });
    const v = capCheck(r);
    assert.ok(v.length > 0, kind + '：改坏的版本应查出违规（' + JSON.stringify(r) + '）');
    t.diagnostic(kind + ' 改坏的版本：' + v.join('；'));
  }
});

// ==== 3. 发件箱：几台机器同时发，每封只发一次；晚到的失败不把别人发出的改回排队；重发带同样的编号 ====
async function outboxScenario(cl) {
  for (let i = 0; i < 40; i++) await cl.stores[0].enqueueMail({ kind: 'notice', to: 'o' + i + '@example.com', subject: 's' + i, body: 'b' });
  await Promise.all([0, 1, 0, 1].map((i) => deliverOutbox(cl.stores[i % 2], cl.senders[i % 2])));
  const ids = cl.sent.map((x) => x.id);
  const rows = await cl.stores[0].listOutbox();
  return { sent: ids.length, distinct: new Set(ids).size, bothSent: new Set(cl.sent.map((x) => x.via)).size, statusSent: rows.filter((x) => x.status === 'sent').length, idsMatch: cl.sent.every((x) => rows.some((r) => r.id === x.id && r.to === x.to)) };
}
const outboxCheck = (r) => {
  const v = [];
  if (r.sent !== r.distinct) v.push('发了 ' + r.sent + ' 次，只有 ' + r.distinct + ' 封不同的（有重复）');
  if (r.distinct !== 40) v.push('不同的邮件 ' + r.distinct + ' 封（应为 40）');
  if (r.statusSent !== 40) v.push('标成已发的 ' + r.statusSent + ' 封');
  return v;
};
// 故意改坏：先查出一封，再（另一条语句）推后它的重试时间，中间没有锁、没有条件
const brokenOutbox = (s, i, x) => patch(s, {
  async claimNext(leaseMs) {
    const nowIso = new Date(x.clock()).toISOString();
    const r = (await x.raw("SELECT id, user_id AS \"userId\", kind, to_addr AS \"to\", subject, body, headers FROM outbox WHERE status='queued' AND next_try_at<=? ORDER BY next_try_at, created_at LIMIT 1", nowIso))[0];
    if (!r) return null;
    await sleep(2);
    await x.raw('UPDATE outbox SET next_try_at=? WHERE id=?', new Date(x.clock() + leaseMs).toISOString(), r.id);
    return Object.assign(r, { headers: r.headers ? JSON.parse(r.headers) : null });
  }
});

for (const kind of ['sqlite', 'pg']) {
  test('[' + kind + '] 发件箱：两台机器、四轮同时发 40 封，每封只发一次、都标成已发；晚到的失败不改回排队；同一封重发时编号（Message-ID）不变', { timeout: 60000 }, async (t) => {
    if (kind === 'pg' && !await pgOr(t)) return;
    await runOn(kind, async (cl) => {
      const r = await outboxScenario(cl);
      assert.deepEqual(outboxCheck(r), []);
      assert.ok(r.idsMatch, '交给发件方式的 id 就是发件箱的编号');
      if (kind === 'pg') assert.equal(r.bothSent, 2, '两台机器都发了一部分');
      // 第一台占下一封、发得太久（占的时间过了）；第二台接手发出；第一台晚到的失败不能把它改回排队
      const id = await cl.stores[0].enqueueMail({ kind: 'notice', to: 'late@example.com', subject: 's', body: 'b' });
      const a = await cl.stores[0].claimNext(1000);
      assert.equal(a.id, id);
      assert.equal(await cl.stores[1].claimNext(60000), null, '占着的时候别人占不到');
      cl.clk.t += 1001;
      const b = await cl.stores[1].claimNext(60000);
      assert.equal(b.id, id, '占的时间过了，另一台接手（至少发一次）');
      await cl.stores[1].markSent(id, false);
      await cl.stores[0].markFailed(id, '超时');
      const row = (await cl.stores[0].listOutbox({ to: 'late@example.com' }))[0];
      assert.equal(row.status, 'sent'); assert.equal(row.tries, 1); assert.equal(row.lastError, null);
      // 同一封重发：Message-ID 用发件箱的编号
      const { buildMessage } = require('../src/mailer');
      const msg = (n) => /Message-ID: <([^>]+)@/.exec(buildMessage({ id, to: 'late@example.com', subject: 's', text: 'b' }, 'a@navi.example.jp', n))[1];
      assert.equal(msg(1), id); assert.equal(msg(2), id);
    }, { sendDelay: 3 });
  });
}
test('故意改坏（先查出一封再推后重试时间，中间没有锁）：两台机器发了同一封，查得出来', { timeout: 60000 }, async (t) => {
  for (const kind of ['pg']) {
    if (!(await pgTarget()).url) { t.skip((await pgTarget()).why); return; }
    const v = outboxCheck(await runOn(kind, outboxScenario, { wrap: brokenOutbox, sendDelay: 3 }));
    assert.ok(v.length > 0, kind + '：改坏的版本应查出违规');
    t.diagnostic(kind + ' 改坏的版本：' + v.join('；'));
  }
});

// ==== 4. 按账号的条数上限、重复的咨询、文书准备份数、限流：两台机器同时打，每个上限只有一个赢家 ====
async function eventsScenario(cl) {
  const u = await cl.newUser();
  for (let i = 0; i < EVENTS_MAX - 1; i++) await cl.stores[0].addEvent(u.id, { type: 'move', date: '2026-11-01' });
  const rs = await Promise.all(Array.from({ length: 10 }, (_, i) => cl.call(i, 'POST', `/api/users/${u.id}/events`, { type: 'move', date: '2026-11-0' + (1 + (i % 9)) }, u.token)));
  return { codes: tally(rs), count: await cl.stores[0].countEvents(u.id) };
}
const eventsCheck = (r) => (r.count === EVENTS_MAX && r.codes[201] === 1 && r.codes[409] === 9 ? [] : ['事件 ' + r.count + ' 条（上限 ' + EVENTS_MAX + '），答复 ' + JSON.stringify(r.codes)]);
// 故意改坏：数和写分成两步（调用方先数再写，第 ② 项之前的写法）
// 机器忙的时候 10 个请求可能排着队来，固定等 50 毫秒不一定撞得上：等到有两个都数完了再写，每次都撞上
const brokenEvents = () => {
  let counted = 0;
  return (s) => patch(s, { async addEvent(u, ev, max) {
    if (max) {
      if (await s.countEvents(u) >= max) throw Object.assign(new Error('满了'), { status: 409 });
      counted++; for (let i = 0; i < 2000 && counted < 2; i++) await sleep(5);
    }
    return s.addEvent(u, ev);
  } });
};

for (const kind of ['sqlite', 'pg']) {
  test('[' + kind + '] 条数上限和重复：事件、文书准备份数、重复的咨询、同一份文书准备最多三家、新建账号的限流，两台机器同时打只有一个赢家', { timeout: 90000 }, async (t) => {
    if (kind === 'pg' && !await pgOr(t)) return;
    await runOn(kind, async (cl) => {
      assert.deepEqual(eventsCheck(await eventsScenario(cl)), []);
      // 文书准备：还差一份到上限
      const u = await cl.newUser();
      const { FORM_DRAFTS_MAX } = require('../src/forms');
      for (let i = 0; i < FORM_DRAFTS_MAX - 1; i++) await cl.stores[0].createFormDraft(u.id, 'koushin', '2026-12-01', {});
      const fd = await Promise.all(Array.from({ length: 8 }, (_, i) => cl.call(i, 'POST', `/api/users/${u.id}/form-drafts`, { formId: 'zairyu-renewal' }, u.token)));
      assert.deepEqual(tally(fd), { 201: 1, 409: 7 }); assert.equal(await cl.stores[0].countFormDrafts(u.id), FORM_DRAFTS_MAX);
      // 重复的咨询：同样的摘要同时发给同一家 10 次，只进一条
      const p = await cl.stores[0].createProvider({ name: '甲事务所', category: 'gyosei', licenseNo: '1', feeModel: 'fixed_listing' });
      const summary = '想咨询在留期间更新，明年三月到期，现在是技人国。';
      const iq = await Promise.all(Array.from({ length: 10 }, (_, i) => cl.call(i, 'POST', `/api/users/${u.id}/inquiries`, { consent: true, category: 'gyosei', providerIds: [p.id], summary }, u.token)));
      assert.deepEqual(tally(iq), { 201: 1, 409: 9 }); assert.equal((await cl.stores[0].listInquiries(u.id)).length, 1);
      // 同一份文书准备最多交给三家：已经交给两家，同时交给另外四家（每次一家），只有一家进得去
      const ps = []; for (let i = 0; i < 6; i++) ps.push(await cl.stores[0].createProvider({ name: '事务所' + i, category: 'gyosei', licenseNo: String(10 + i), feeModel: 'fixed_listing' }));
      const d = (await cl.stores[0].listFormDrafts(u.id))[0];
      await cl.stores[0].addInquiries(u.id, [ps[0], ps[1]].map((x) => ({ providerId: x.id, category: 'gyosei', summary: '文书' + x.id, formDraftId: d.id, formSnapshot: { formId: 'koushin' } })), { formDraftId: d.id, maxFormProviders: 3 });
      const fr = await Promise.allSettled(ps.slice(2).map((x, i) => cl.stores[i % 2].addInquiries(u.id, [{ providerId: x.id, category: 'gyosei', summary: '文书' + x.id, formDraftId: d.id, formSnapshot: { formId: 'koushin' } }], { formDraftId: d.id, maxFormProviders: 3 })));
      assert.equal(fr.filter((x) => x.status === 'fulfilled').length, 1); assert.ok(fr.filter((x) => x.status === 'rejected').every((x) => x.reason.code === 'formMax'));
      assert.equal((await cl.stores[0].formInquiryProviders(u.id, d.id)).length, 3);
    });
    // 限流（新建账号每个来源地址最多 5 个）：15 个同时来，正好 5 个建成
    await runOn(kind, async (cl) => {
      const rs = await Promise.all(Array.from({ length: 15 }, (_, i) => cl.call(i, 'POST', '/api/users', { accept: cl.apps[0].termsVersion })));
      assert.deepEqual(tally(rs), { 201: 5, 429: 10 });
    }, { app: { signupLimit: { max: 5, windowMs: 3600000 } } });
  });
}
test('故意改坏（事件的上限先数再写，分成两步）：超过上限，查得出来', { timeout: 60000 }, async (t) => {
  for (const kind of ['sqlite', 'pg']) {
    if (kind === 'pg' && !(await pgTarget()).url) { t.diagnostic('PostgreSQL 那一半跳过'); continue; }
    const v = eventsCheck(await runOn(kind, eventsScenario, { wrap: brokenEvents() }));
    assert.ok(v.length > 0, kind + '：改坏的版本应查出违规');
    t.diagnostic(kind + ' 改坏的版本：' + v.join('；'));
  }
});

// ==== 5. 验证码：同一个码两台机器同时验，只成一次；错的码试再多次，次数也不超过上限 ====
for (const kind of ['sqlite', 'pg']) {
  test('[' + kind + '] 找回登录的验证码：同时验 8 次只发一个令牌；同时试 12 个错码，次数停在上限，之后对的码也不行；邮箱刚解除时不发令牌', { timeout: 60000 }, async (t) => {
    if (kind === 'pg' && !await pgOr(t)) return;
    await runOn(kind, async (cl) => {
      const u = await cl.newUser(), email = 'r@example.com';
      assert.equal(await cl.stores[0].bindEmail(u.id, email, 'v'), true);
      const ask = async () => { const r = await cl.call(0, 'POST', '/api/auth/recover', { email }); assert.equal(r.status, 202); return { id: r.body.challengeId, code: await cl.codeTo(email) }; };
      let c = await ask();
      const ok = await Promise.all(Array.from({ length: 8 }, (_, i) => cl.call(i, 'POST', '/api/auth/recover/verify', { challengeId: c.id, code: c.code })));
      assert.deepEqual(tally(ok), { 200: 1, 422: 7 });
      assert.equal((await cl.stores[0].listSessions(u.id)).length, 2, '注册时的一个 + 找回的一个');
      c = await ask();
      const wrong = String((Number(c.code) + 1) % 1000000).padStart(6, '0');
      const bad = await Promise.all(Array.from({ length: 12 }, (_, i) => cl.call(i, 'POST', '/api/auth/recover/verify', { challengeId: c.id, code: wrong })));
      assert.deepEqual(tally(bad), { 422: 12 });
      assert.equal((await cl.raw('SELECT attempts FROM email_challenges WHERE id=?', c.id))[0].attempts, MAX_ATTEMPTS);
      assert.equal((await cl.call(1, 'POST', '/api/auth/recover/verify', { challengeId: c.id, code: c.code })).status, 422, '次数用完，对的码也不行');
      // 码对了，但邮箱在验之前解除了：不发令牌（查和发在同一个事务里）
      c = await ask();
      assert.equal(await cl.stores[1].removeEmail(u.id, null, null), false, '要原邮箱的确认');
      await cl.raw('DELETE FROM user_emails WHERE user_id=?', u.id);
      assert.equal((await cl.call(1, 'POST', '/api/auth/recover/verify', { challengeId: c.id, code: c.code })).status, 422);
      assert.equal((await cl.stores[0].listSessions(u.id)).length, 2);
      // 同一个账号同时找回很多次：找回的登录最多留 MAX_SESSIONS 个（加上注册时的一个）
      await Promise.all(Array.from({ length: 12 }, (_, i) => cl.stores[i % 2].createSession(u.id, 'recover')));
      assert.equal((await cl.stores[0].listSessions(u.id)).length, MAX_SESSIONS + 1);
    });
  });
}

// ==== 6. 管理员：两位管理员在两台机器上同时批准、拒绝同一份申请，只有一个成 ====
for (const kind of ['sqlite', 'pg']) {
  test('[' + kind + '] 审核：两台机器上同时批准 4 次、拒绝 2 次、要求修改 2 次，只有一个成，只建一家服务商、只发一封审核结果', { timeout: 60000 }, async (t) => {
    if (kind === 'pg' && !await pgOr(t)) return;
    await runOn(kind, async (cl) => {
      const a = await cl.apply('apply@example.jp');
      const A = '/api/admin/applications/' + a.id;
      const reqs = [];
      for (let i = 0; i < 4; i++) reqs.push(cl.call(i, 'POST', A + '/approve', cl.approveBody(a), ALICE));
      for (let i = 0; i < 2; i++) reqs.push(cl.call(i, 'POST', A + '/reject', { reason: '资料不全，请补充登录证明。', reviewKey: a.reviewKey }, ALICE));
      for (let i = 0; i < 2; i++) reqs.push(cl.call(i, 'POST', A + '/request-changes', { message: '请补充事务所的详细地址。', reviewKey: a.reviewKey }, ALICE));
      const rs = await Promise.all(reqs);
      assert.equal(rs.filter((r) => r.status === 200).length, 1, JSON.stringify(tally(rs)));
      assert.equal(rs.filter((r) => r.status === 409).length, 7, JSON.stringify(rs.map((r) => [r.status, r.body.error])));
      const st = (await cl.stores[0].getApplication(a.id)).status;
      for (const r of rs) if (r.status === 409) assert.equal(r.body.error, '这份申请不在审核中（' + st + '）', '晚到的和事先检查拦下的说明一样');
      assert.equal((await cl.stores[0].listAllProviders()).length, st === 'approved' ? 1 : 0);
      await cl.settle();
      assert.equal((await cl.stores[0].listOutbox({ to: 'apply@example.jp' })).filter((m) => m.kind === 'notice').length, 2, '“已收到”一封 + 审核结果一封');
    });
  });
}

// ==== 7. 定时任务：几台机器（和单独的 npm run jobs）同时跑提醒、展示费、新咨询通知，每封只排一次 ====
for (const kind of ['sqlite', 'pg']) {
  test('[' + kind + '] 定时任务同时跑：提醒邮件、展示费账单和账单邮件、新咨询通知，各只排一次', { timeout: 90000 }, async (t) => {
    if (kind === 'pg' && !await pgOr(t)) return;
    await runOn(kind, async (cl) => {
      // 提醒：就劳身份，11 月 20 日定下住所（住民登记 12 月 4 日到期，7 天前那一档今天到）
      const u = await cl.newUser();
      const user = await cl.stores[0].getUser(u.id);
      Object.assign(user.profile, { status: 'work', entry: '2026-11-18', addr: '2026-11-20', exp: '2028-11-20', ins: true });
      await cl.stores[0].saveUser(user, 'profile.update');
      await cl.stores[0].bindEmail(u.id, 'remind@example.com', 'v'); await cl.stores[0].setRemindOptIn(u.id, true);
      // 另一个进程（npm run jobs 那样，单独的 store）也一起跑
      const runs = await Promise.all([cl.apps[0].remind(), cl.apps[1].remind(), cl.apps[0].remind(), cl.apps[1].remind()]);
      const mails = (await cl.stores[0].listOutbox({ to: 'remind@example.com' })).filter((m) => m.kind === 'reminder');
      assert.equal(mails.length, 1, '提醒邮件只排一封：' + JSON.stringify(runs));
      const sends = await cl.stores[0].listReminderSends(u.id);
      assert.equal(new Set(sends.map((x) => x.rkey + x.due + x.stage)).size, sends.length);
      assert.ok(sends.filter((x) => x.status === 'queued').every((x) => x.outboxId === mails[0].id));
      // 展示费：12 月 18 日 12 月（折算）和 1 月的账单都该开出
      const p = await cl.onboard('bill@example.jp');
      cl.clk.t = Date.parse('2026-12-18T03:00:00Z');
      await Promise.all([cl.apps[0].billing.runOnce(), cl.apps[1].billing.runOnce(), cl.apps[0].billing.runOnce(), cl.apps[1].billing.runOnce()]);
      const invs = await cl.stores[0].listInvoices({ providerId: p.providerId });
      assert.equal(new Set(invs.filter((i) => i.status !== 'void').map((i) => i.period)).size, invs.filter((i) => i.status !== 'void').length, '同一期只有一张');
      assert.ok(invs.some((i) => i.period === '2027-01'));
      const bills = (await cl.stores[0].listOutbox({ to: 'bill@example.jp' })).filter((m) => m.kind === 'billing');
      let stages = 0; for (const i of invs) stages += (await cl.stores[0].listInvoiceReminders(i.id)).filter((x) => x.outboxId).length;
      assert.equal(bills.length, stages, '每张账单的每一档只有一封邮件');
      assert.equal(new Set(bills.map((m) => m.subject)).size, bills.length);
      // 新咨询通知：两条咨询，四轮同时跑，只排一封
      const v = await cl.newUser();
      for (let i = 0; i < 2; i++) assert.equal((await cl.call(i, 'POST', `/api/users/${v.id}/inquiries`, { consent: true, category: 'gyosei', providerIds: [p.providerId], summary: '想咨询永驻申请，第' + i + '次。' }, v.token)).status, 201);
      cl.clk.t += MIN;
      await Promise.all([cl.apps[0].notifier.runOnce(), cl.apps[1].notifier.runOnce(), cl.apps[0].notifier.runOnce(), cl.apps[1].notifier.runOnce()]);
      assert.equal((await cl.stores[0].listOutbox({ to: 'bill@example.jp' })).filter((m) => m.kind === 'pnotice').length, 1);
      // 最后两台机器同时把发件箱发掉：每封只发一次
      cl.sent.length = 0;
      await Promise.all([cl.apps[0].deliver(), cl.apps[1].deliver()]);
      const ids = cl.sent.map((x) => x.id);
      assert.equal(new Set(ids).size, ids.length, '没有发两次的');
    });
  });
}

// ==== 8. 删号和写入同时发生：删完之后不留这个账号的任何一行，写在删号之后的答“需要登录”，没有 500 ====
for (const kind of ['sqlite', 'pg']) {
  test('[' + kind + '] 删号的同时两台机器写进来 42 个请求：不留任何一行，答复只有成功、401 或业务上的 4xx，没有 500', { timeout: 90000 }, async (t) => {
    if (kind === 'pg' && !await pgOr(t)) return;
    await runOn(kind, async (cl) => {
      for (let round = 0; round < 3; round++) {
        const u = await cl.newUser();
        await cl.stores[0].bindEmail(u.id, 'del' + round + '@example.com', 'v');
        await cl.call(0, 'PATCH', `/api/users/${u.id}/profile`, { status: 'work', entry: '2026-11-18', addr: '2026-11-20', exp: '2028-11-20', ins: true }, u.token);
        await cl.stores[0].addEvent(u.id, { type: 'move', date: '2026-11-01' });
        const P = `/api/users/${u.id}`, writes = [];
        for (let i = 0; i < 6; i++) {
          writes.push(cl.call(i, 'POST', P + '/events', { type: 'move', date: '2026-11-0' + (1 + i) }, u.token));
          writes.push(cl.call(i + 1, 'POST', P + '/form-drafts', { formId: 'zairyu-renewal' }, u.token));
          writes.push(cl.call(i, 'PUT', P + '/ledger/pension/2026-0' + (1 + i), { via: 'self', paidOn: '2026-11-20' }, u.token));
          writes.push(cl.call(i + 1, 'PUT', P + '/tasks/1-1/done', { done: i % 2 === 0 }, u.token));
          writes.push(cl.call(i, 'PATCH', P + '/profile', { lifeGoal: 'pr' }, u.token));
          writes.push(cl.call(i + 1, 'POST', P + '/chat', { message: '你好' + i }, u.token));
          writes.push(cl.call(i, 'POST', P + '/exam-plans', { examId: 'jlpt', target: 'N2' }, u.token));
          if (i === 2 + round) writes.push(cl.call(0, 'DELETE', P, null, u.token));
        }
        const rs = await Promise.all(writes);
        const del = rs.find((r, i) => r.status === 204);
        assert.ok(del, '删号成功了：' + JSON.stringify(tally(rs)));
        // PostgreSQL 上两台机器真的交错（删号前后都有写入）；SQLite 一个进程里删号往往先做完（同一个方法同步执行），交错的情况见下一条
        if (kind === 'pg') assert.ok(rs.some((r) => r.status === 401) && rs.some((r) => r.status === 200 || r.status === 201), '删号前后都有写入（真的同时发生了）：' + JSON.stringify(tally(rs)));
        for (const r of rs) assert.ok(r.status < 500, '没有 500：' + r.status + ' ' + JSON.stringify(r.body));
        await cl.settle();
        for (const tb of await cl.stores[0].userTables()) assert.equal(await cl.stores[0].countRows(tb, u.id), 0, tb + ' 里留下了删掉的账号的行');
        assert.ok(!await cl.stores[0].getUser(u.id));
        const fp = await cl.stores[0].emailFootprint(u.id, 'del' + round + '@example.com');
        assert.deepEqual(Object.assign({}, fp, { rate: 0 }), { sessions: 0, emails: 0, challenges: 0, outbox: 0, reminders: 0, rate: 0 });
      }
    });
  });
}

// 账号已经删了以后（调用方查过令牌、还没写的时候被删）：每个按账号写一行的方法都抛同一个 gone，一行都不写（两种存储一样：PostgreSQL 是外键，SQLite 是同一方法里的检查）
for (const kind of ['sqlite', 'pg']) {
  test('[' + kind + '] 按账号写的方法在账号删掉之后都抛 gone（答复是 401），不留行；只读和“账号不在就不写”的方法照旧', { timeout: 60000 }, async (t) => {
    if (kind === 'pg' && !await pgOr(t)) return;
    await runOn(kind, async (cl) => {
      const s = cl.stores[0], u = await s.createUser('v'), p = await s.createProvider({ name: '甲', category: 'gyosei', licenseNo: '1', feeModel: 'fixed_listing' });
      const d = await s.createFormDraft(u.id, 'zairyu-renewal', '2026-12-01', {});
      await s.deleteUser(u.id);
      const writes = {
        addEvent: () => s.addEvent(u.id, { type: 'move', date: '2026-11-01' }, 200),
        logDone: () => s.logDone(u.id, '1-1', null, '2026-11-27'),
        upsertLedger: () => s.upsertLedger(u.id, { kind: 'pension', period: '2026-10', via: 'self' }),
        backfillLedger: () => s.backfillLedger(u.id, [{ kind: 'pension', period: '2026-09', via: 'self' }], false),
        addExamPlan: () => s.addExamPlan(u.id, { examId: 'jlpt' }, 10),
        addExamResult: () => s.addExamResult(u.id, { examId: 'jlpt', passed: 'na' }, 30),
        createFormDraft: () => s.createFormDraft(u.id, 'zairyu-renewal', '2026-12-01', {}, 20),
        addFormPending: () => s.addFormPending(u.id, d.id, 'reason', {}),
        addInquiries: () => s.addInquiries(u.id, [{ providerId: p.id, category: 'gyosei', summary: '想咨询。' }], { summary: '想咨询。' }),
        createSessionWithMail: () => s.createSessionWithMail(u.id, 'recover', { userId: u.id, kind: 'notice', to: 'x@example.com', subject: 's', body: 'b' }),
        bindEmail: () => s.bindEmail(u.id, 'gone@example.com', 'v'),
        enqueueMail: () => s.enqueueMail({ userId: u.id, kind: 'notice', to: 'x@example.com', subject: 's', body: 'b' }),
        claimReminder: () => s.claimReminder(u.id, 'k', '2026-12-01', 7, 'queued'),
        claimChat: () => s.claimChat(u.id, 'h', 60000),
        createChallengeWithMail: () => s.createChallengeWithMail({ purpose: 'bind', userId: u.id, email: 'x@example.com', code: '123456' }, 60000, { userId: u.id, kind: 'code', to: 'x@example.com', subject: 's', body: 'b' }),
        // 写的表没有指向 users 的外键（email_challenges、audit）：以前删号之后照样写进去，留下邮箱和账号编号（审查 2026-12-08）
        createChallenge: () => s.createChallenge({ purpose: 'bind', userId: u.id, email: 'new@example.com', code: '123456' }, 60000),
        createProof: () => s.createProof(u.id, 'victim@example.com', 'change', 600000),
        renewConsent: () => s.renewConsent(u.id, 'v2'),
        clearLedger: () => s.clearLedger(u.id)
      };
      for (const [k, fn] of Object.entries(writes)) await assert.rejects(fn(), (e) => e.code === 'gone' && e.status === 404, k);
      assert.equal(await s.saveChat(u.id, [{ role: 'user', content: '你好' }]), false, 'saveChat 账号不在就不写');
      await s.recordAiUsage(u.id, '2026-11-27', MODEL, { requests: 1 }, 1);
      assert.equal(await s.saveUser({ id: u.id, profile: {}, done: {}, plan: {}, auth: {} }, 'x'), null);
      assert.equal(await s.redateDone(u.id, '1-1', '2026-11-27'), false);
      for (const tb of await s.userTables()) assert.equal(await s.countRows(tb, u.id), 0, tb);
      assert.equal((await cl.raw('SELECT COUNT(*) AS n FROM email_challenges WHERE user_id=?', u.id))[0].n, 0, '验证码和邮件一起回滚');
      assert.equal((await cl.raw("SELECT COUNT(*) AS n FROM email_challenges WHERE email IN ('victim@example.com', 'new@example.com')"))[0].n, 0, '删掉的账号的邮箱没有写进验证码表');
      assert.deepEqual((await cl.raw('SELECT action FROM audit WHERE user_id=?', u.id)).map((r) => r.action), [], '留痕里没有删掉的账号的编号');
    });
  });
}

// ==== 8b. 删号和服务商的回复、核对同时发生（审查 2026-12-08）====
// replies、form_reviews 没有 user_id：以前 deleteUser 先不加锁地列出咨询、按咨询删回复，看不见对方还没提交的那一行；删完咨询它才提交，
// 留下没有主人的回复和核对（里面有用户的资料），回复的留痕详情（咨询编号）也没清掉。PostgreSQL 上用一个只加延时的触发器把对方的
// INSERT 拖慢（代替两台机器之间两条语句的网络往返），让删号一定插在中间；SQLite 一个方法同步执行完，同样的检查也要过。
for (const kind of ['sqlite', 'pg']) {
  test('[' + kind + '] 删号和服务商回复、保存核对同时发生：回复、核对、留痕里的咨询编号都不留下', { timeout: 60000 }, async (t) => {
    if (kind === 'pg' && !await pgOr(t)) return;
    await runOn(kind, async (cl) => {
      const [a, b] = cl.stores;
      const p = await a.createProvider({ name: '甲', category: 'gyosei', licenseNo: '1', feeModel: 'fixed_listing' });
      const snap = { formId: 'zairyu-renewal', ja: '在留期間更新許可申請書', zh: '在留期间更新' };
      for (let round = 0; round < 2; round++) {
        const u = await a.createUser('v');
        const i1 = await a.addInquiry(u.id, { providerId: p.id, category: 'gyosei', summary: '想咨询签证更新。', formSnapshot: snap });
        const i2 = await a.addInquiry(u.id, { providerId: p.id, category: 'gyosei', summary: '想请看看文书。', formSnapshot: snap });
        await a.saveFormReview(i2, p.id, { fields: { name: 'todo' }, judgment: {}, note: '' });
        // 第一轮：回复和核对先开始（对方的 INSERT 被拖慢），删号插在中间；第二轮：删号先开始（它删咨询时被拖慢，锁着咨询），回复和核对插在中间
        const slow = round === 0 ? ['INSERT', ['replies', 'form_reviews']] : ['DELETE', ['inquiries']];
        if (kind === 'pg') {
          await cl.raw('CREATE OR REPLACE FUNCTION zt_slow() RETURNS trigger AS $$ BEGIN PERFORM pg_sleep(0.6); RETURN COALESCE(NEW, OLD); END $$ LANGUAGE plpgsql');
          for (const tb of slow[1]) await cl.raw('CREATE TRIGGER zt_slow BEFORE ' + slow[0] + ' ON ' + tb + ' FOR EACH ROW EXECUTE FUNCTION zt_slow()');
        }
        const writes = () => [b.addReply(i1, '您好，关于您的在留卡…'), b.saveFormReview(i2, p.id, { fields: { name: 'ok', addr: '東京都…' }, judgment: {}, note: '王小明' })];
        let rs;
        if (round === 0) { const w = writes(); await sleep(kind === 'pg' ? 200 : 0); rs = await Promise.all([...w, a.deleteUser(u.id)]); } else { const d = a.deleteUser(u.id); await sleep(kind === 'pg' ? 200 : 0); rs = await Promise.all([...writes(), d]); }
        if (kind === 'pg') for (const tb of slow[1]) await cl.raw('DROP TRIGGER zt_slow ON ' + tb);
        assert.ok(!await a.getUser(u.id));
        assert.equal((await cl.raw('SELECT COUNT(*) AS n FROM replies WHERE inquiry_id IN (?, ?)', i1, i2))[0].n, 0, '第 ' + (round + 1) + ' 轮：回复留下了（addReply → ' + rs[0] + '）');
        assert.equal((await cl.raw('SELECT COUNT(*) AS n FROM form_reviews WHERE inquiry_id IN (?, ?)', i1, i2))[0].n, 0, '第 ' + (round + 1) + ' 轮：核对留下了');
        assert.equal((await cl.raw('SELECT COUNT(*) AS n FROM audit WHERE detail IN (?, ?)', JSON.stringify({ id: i1 }), JSON.stringify({ id: i2 })))[0].n, 0, '第 ' + (round + 1) + ' 轮：留痕里还有咨询编号');
        if (round === 0) assert.equal(rs[0], true, '回复先提交了（之后被删号一起删掉）');
        if (round === 1) assert.deepEqual([rs[0], rs[1]], [false, null], '删号先锁住了咨询：回复和核对等它提交后什么都不写');
      }
      // 没有主人的回复、核对在 PostgreSQL 上写不进去（003 号迁移的外键）
      if (kind === 'pg') await assert.rejects(cl.raw("INSERT INTO replies (id, inquiry_id, text, created_at) VALUES ('r-x', 'no-such-inquiry', 'x', '2026-11-27')"), (e) => e.code === '23503');
    });
  });
}

// ==== 9. 任务完成的日期和“已完成”一起写：两台机器同时标完成、取消，最后两者对得上 ====
for (const kind of ['sqlite', 'pg']) {
  test('[' + kind + '] 标完成和取消同时来：完成日期（done_log）和已完成（users.done）在同一个事务里，最后对得上', { timeout: 60000 }, async (t) => {
    if (kind === 'pg' && !await pgOr(t)) return;
    await runOn(kind, async (cl) => {
      const u = await cl.newUser();
      await cl.call(0, 'PATCH', `/api/users/${u.id}/profile`, { status: 'work', entry: '2026-11-18', addr: '2026-11-20', exp: '2028-11-20', ins: true }, u.token);
      assert.equal((await cl.call(0, 'PUT', `/api/users/${u.id}/tasks/1-1/done`, { done: true }, u.token)).status, 200);
      for (let round = 0; round < 4; round++) {
        const rs = await Promise.all(Array.from({ length: 12 }, (_, i) => cl.call(i, 'PUT', `/api/users/${u.id}/tasks/1-1/done`, i % 3 === 2 ? { done: true, on: '2026-11-27' } : { done: i % 3 === 0 }, u.token)));
        for (const r of rs) assert.ok([200, 409].includes(r.status), r.status + ' ' + JSON.stringify(r.body));
        const done = !!(await cl.stores[0].getUser(u.id)).done['1-1'], log = await cl.stores[0].getDoneLog(u.id, '1-1');
        assert.equal(!!log, done, '第 ' + (round + 1) + ' 轮：已完成 ' + done + '，完成日期 ' + JSON.stringify(log));
      }
    });
  });
}

test.after(() => stopPg());
