// 缴费记录的接口：登录和条款、校验（期、日期、收据放在哪里不收号码）、限流、上限、补记要先预览再确认、删除算“收回”、删账号时清空、留痕不记内容。
const test = require('node:test');
const assert = require('node:assert/strict');
const { createApp, TERMS_VERSION: V } = require('../src/server');
const { LEDGER_MAX } = require('../src/store');

async function start(opts) {
  const app = createApp(Object.assign({ now: '2026-12-07T03:00:00Z' }, opts));
  await new Promise((ok) => app.server.listen(0, '127.0.0.1', ok));
  const base = 'http://127.0.0.1:' + app.server.address().port;
  const call = async (method, p, body, token) => {
    const r = await fetch(base + p, { method, headers: Object.assign(body ? { 'content-type': 'application/json' } : {}, token ? { authorization: 'Bearer ' + token } : {}), body: body ? JSON.stringify(body) : undefined });
    const text = await r.text();
    return { status: r.status, body: text && /json/.test(r.headers.get('content-type') || '') ? JSON.parse(text) : text };
  };
  // 自己交国民年金、按缴款单交住民税的大阪市民
  const newUser = async () => {
    const u = (await call('POST', '/api/users', { accept: V })).body;
    const r = await call('PATCH', `/api/users/${u.id}/profile`, { status: 'work', entry: '2020-04-01', addr: '2020-04-03', arrive: '2020-04-01', ins: false, age: true, city: 'osaka-shi', jumin: 'normal' }, u.token);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    return u;
  };
  return { app, call, newUser, stop: async () => { app.server.close(); await app.store.close(); } };
}

test('第一次设置缴费记录（city 或 jumin）的日子由服务器记为 ledgerOn，客户端传的不用，以后不变', async () => {
  const s = await start();
  try {
    const u = (await s.call('POST', '/api/users', { accept: V })).body, P = (b) => s.call('PATCH', `/api/users/${u.id}/profile`, b, u.token);
    assert.equal((await P({ ledgerOn: '2020-01-01' })).body.ledgerOn, '', '客户端不能设');
    assert.equal((await P({ city: 'osaka-shi' })).body.ledgerOn, '2026-12-07');
    assert.equal((await P({ city: 'bad' })).status, 422); assert.equal((await P({ jumin: 'x' })).status, 422);
    assert.equal((await P({ jumin: 'special', ledgerOn: '' })).body.ledgerOn, '2026-12-07', '以后改设置不动');
  } finally { s.stop(); }
});

test('记一期：要登录；缴纳日不晚于今天；按期与否由服务器按期限算；收据放在哪里不收号码、不超过60字；未知字段 422', async () => {
  const s = await start();
  try {
    const u = await s.newUser(), other = await s.newUser(), L = (k, p) => `/api/users/${u.id}/ledger/${k}/${p}`;
    assert.equal((await s.call('PUT', L('pension', '2026-10'), { via: 'self', paidOn: '2026-11-20' })).status, 401);
    assert.equal((await s.call('PUT', L('pension', '2026-10'), { via: 'self', paidOn: '2026-11-20' }, other.token)).status, 401);
    // 没填期限：按已核实的资料算（10月份的期限是11月30日），按期
    const a = await s.call('PUT', L('pension', '2026-10'), { via: 'self', paidOn: '2026-11-20', method: 'conbini', receipt: '蓝色文件夹' }, u.token);
    assert.equal(a.status, 200, JSON.stringify(a.body)); assert.equal(a.body.item.onTime, 'yes'); assert.equal(a.body.item.receipt, '蓝色文件夹');
    // 先照缴款单填期限，再记缴纳日：期限留着，按它算按期
    assert.equal((await s.call('PUT', L('pension', '2026-11'), { via: 'self', due: '2026-12-31' }, u.token)).status, 200);
    const b = await s.call('PUT', L('pension', '2026-11'), { via: 'self', paidOn: '2026-12-05' }, u.token);
    assert.equal(b.body.item.due, '2026-12-31'); assert.equal(b.body.item.dueSrc, 'user'); assert.equal(b.body.item.onTime, 'yes');
    const c = await s.call('PUT', L('jumin', 'FY2026-3'), { via: 'self', due: '2026-11-02', paidOn: '2026-11-05' }, u.token);
    assert.equal(c.body.item.onTime, 'late');
    const bad = async (k, p, body, re) => { const r = await s.call('PUT', L(k, p), body, u.token); assert.equal(r.status, 422, JSON.stringify(body)); if (re) assert.match(r.body.error, re); };
    await bad('pension', '2026-13', { via: 'self' }, /期无效/);
    await bad('pension', 'FY2026-3', { via: 'self' });
    await bad('jumin', '2026-10', { via: 'self' });
    await bad('tax', '2026-10', { via: 'self' });
    await bad('pension', '2026-10', { via: 'self', paidOn: '2026-12-08' }, /不晚于今天/);
    await bad('pension', '2026-10', { via: 'self', paidOn: '2026-02-30' });
    await bad('pension', '2026-10', { via: 'bank' }, /via/);
    await bad('pension', '2026-10', { via: 'company', paidOn: '2026-11-01' }, /只有自己交的期/);
    await bad('pension', '2026-10', { via: 'self', paidOn: '2026-11-20', onTime: 'yes' }, /由服务器按期限算/);
    await bad('pension', '2026-10', { via: 'self', amount: 17920 }, /未知字段：amount/);
    await bad('pension', '2026-10', { via: 'self', receipt: '1234567' }, /不写号码|疑似/);
    await bad('pension', '2026-10', { via: 'self', receipt: '口座 1234567' });
    await bad('pension', '2026-10', { via: 'self', receipt: '卡号 1234-5678-9012-3456' });
    await bad('pension', '2026-10', { via: 'self', receipt: '甲'.repeat(61) }, /60字/);
    assert.equal((await s.call('PUT', L('pension', '2026-10'), { via: 'self', receipt: '甲'.repeat(60) }, u.token)).status, 200);
    // 补记的期（没有缴纳日）可以由用户说按期与否
    assert.equal((await s.call('PUT', L('pension', '2025-01'), { via: 'self', onTime: 'yes' }, u.token)).body.item.onTime, 'yes');
    // 读回：缴费记录和永驻体检的缴费一行按记录计数（不是 bad）
    const v = (await s.call('GET', `/api/users/${u.id}/ledger`, null, u.token)).body;
    assert.ok(v.slots.some((x) => x.period === '2026-11' && x.status === 'paid'));
    const pc = (await s.call('GET', `/api/users/${u.id}/pr-check`, null, u.token)).body.rows.find((r) => r[0] === '税和社保按期缴纳');
    assert.equal(pc[2], 'warn'); assert.match(pc[1], /你记录的：年金 24个月中：记录 \d+个月/);
    assert.equal((await s.call('GET', `/api/users/${u.id}/ledger?from=2026-13-01`, null, u.token)).status, 422);
    assert.equal((await s.call('GET', `/api/users/${u.id}/pr-timeline`, null, u.token)).status, 200);
    // 留痕只记动作和条数，不记期、日期和收据放在哪里
    const audit = JSON.stringify((await s.app.store.auditRows()).filter((r) => /^ledger\./.test(r.action)).map((r) => [r.action, r.detail]));
    assert.match(audit, /ledger\.save/); assert.doesNotMatch(audit, /2026-1|蓝色|FY20/);
  } finally { s.stop(); }
});

test('限流：逐期保存和补记各有上限（429）；每个账号最多 LEDGER_MAX 期（409）', async () => {
  const s = await start({ writeLimits: { ledgerUser: [{ max: 3, windowMs: 3600000 }], ledgerBulk: [{ max: 1, windowMs: 3600000 }] } });
  try {
    const u = await s.newUser(), L = (p) => `/api/users/${u.id}/ledger/pension/${p}`;
    for (const p of ['2026-01', '2026-02', '2026-03']) assert.equal((await s.call('PUT', L(p), { via: 'self' }, u.token)).status, 200);
    assert.equal((await s.call('PUT', L('2026-04'), { via: 'self' }, u.token)).status, 429);
    const B = { kind: 'health', from: '2025-01', to: '2025-02', via: 'company' };
    assert.equal((await s.call('POST', `/api/users/${u.id}/ledger/backfill`, Object.assign({ confirm: true }, B), u.token)).status, 200);
    assert.equal((await s.call('POST', `/api/users/${u.id}/ledger/backfill`, Object.assign({ preview: true }, B, { from: '2024-01' }), u.token)).status, 200, '预览不算次数');
    assert.equal((await s.call('POST', `/api/users/${u.id}/ledger/backfill`, Object.assign({ confirm: true }, B, { from: '2024-01' }), u.token)).status, 429);
  } finally { s.stop(); }
  const s2 = await start();
  try {
    const u = await s2.newUser(), st = s2.app.store, items = [];
    for (let i = 0; items.length < LEDGER_MAX; i++) { const y = 1900 + Math.floor(i / 12), m = String(i % 12 + 1).padStart(2, '0'); items.push({ kind: 'pension', period: y + '-' + m, via: 'self', onTime: 'yes' }); }
    assert.equal(await st.backfillLedger(u.id, items, false), LEDGER_MAX);
    const r = await s2.call('PUT', `/api/users/${u.id}/ledger/health/2026-10`, { via: 'self' }, u.token);
    assert.equal(r.status, 409); assert.match(r.body.error, new RegExp(String(LEDGER_MAX)));
    assert.equal((await s2.call('PUT', `/api/users/${u.id}/ledger/pension/1900-01`, { via: 'company' }, u.token)).status, 200, '改已有的期不算新的一期');
  } finally { s2.stop(); }
});

test('补记：先 preview（不写库，列出会补记哪几期、跳过哪几期），再 confirm 才写；没有 preview 和 confirm 时 422；一次最多 60 期；已记过的跳过', async () => {
  const s = await start();
  try {
    const u = await s.newUser(), B = (b) => s.call('POST', `/api/users/${u.id}/ledger/backfill`, b, u.token);
    await s.call('PUT', `/api/users/${u.id}/ledger/pension/2025-03`, { via: 'self', paidOn: '2025-04-20' }, u.token);
    const body = { kind: 'pension', from: '2025-01', to: '2025-06', via: 'self', onTime: 'yes' };
    const pv = await B(Object.assign({ preview: true }, body));
    assert.equal(pv.status, 200); assert.equal(pv.body.n, 5); assert.deepEqual(pv.body.skipped, ['2025年3月份']); assert.equal(pv.body.periods[0], '2025年1月份');
    assert.equal(await s.app.store.countLedger(u.id), 1, '预览不写库');
    const no = await B(body); assert.equal(no.status, 422); assert.match(no.body.error, /要先预览并确认/);
    const ok = await B(Object.assign({ confirm: true }, body)); assert.equal(ok.body.n, 5);
    assert.equal(await s.app.store.countLedger(u.id), 6);
    assert.equal((await s.app.store.getLedger(u.id, 'pension', '2025-03')).paidOn, '2025-04-20', '已记过的不覆盖');
    assert.equal((await s.app.store.getLedger(u.id, 'pension', '2025-01')).backfill, true);
    // 住民税按年度补记
    const j = await B({ kind: 'jumin', from: '2022-06', to: '2025-05', via: 'company', preview: true });
    assert.deepEqual(j.body.periods, ['2022年度（全年）', '2023年度（全年）', '2024年度（全年）']);
    for (const b of [{ kind: 'pension', from: '2020-01', to: '2025-12', via: 'self', onTime: 'yes', preview: true }, { kind: 'pension', from: '2025-06', to: '2025-01', via: 'self', onTime: 'yes', preview: true },
      { kind: 'pension', from: '2025-01', to: '2027-01', via: 'self', onTime: 'yes', preview: true }, { kind: 'pension', from: '2025-01', to: '2025-02', via: 'self', preview: true }, { kind: 'pension', from: '2025-01', to: '2025-02', via: 'self', onTime: 'yes', preview: true, receipt: '文件夹' }]) {
      assert.equal((await B(b)).status, 422, JSON.stringify(b));
    }
    assert.match(JSON.stringify((await s.app.store.auditRows()).filter((r) => r.action === 'ledger.backfill').map((r) => r.detail)), /\{\\"n\\":5\}/);
  } finally { s.stop(); }
});

test('删除一期、清空：条款改版后没重新同意也能删（算“收回”），但不能记；删除账号时一并删掉', async () => {
  const s = await start({ termsVersion: '2099-01-01' });
  try {
    const st = s.app.store, u = await st.createUser('2000-01-01');
    await st.upsertLedger(u.id, { kind: 'pension', period: '2026-10', via: 'self', paidOn: '2026-11-20', onTime: 'unknown' });
    await st.upsertLedger(u.id, { kind: 'pension', period: '2026-09', via: 'self' });
    await st.upsertLedger(u.id, { kind: 'pension', period: '2026-08', via: 'self' });
    assert.equal((await s.call('PUT', `/api/users/${u.id}/ledger/pension/2026-07`, { via: 'self' }, u.token)).status, 409, '没同意新条款不能记');
    assert.equal((await s.call('GET', `/api/users/${u.id}/ledger`, null, u.token)).status, 409);
    assert.equal((await s.call('DELETE', `/api/users/${u.id}/ledger/pension/2026-10`, null, u.token)).status, 204);
    assert.equal((await s.call('DELETE', `/api/users/${u.id}/ledger/pension/2026-10`, null, u.token)).status, 404);
    assert.deepEqual((await s.call('DELETE', `/api/users/${u.id}/ledger`, null, u.token)).body, { n: 2 });
    assert.equal(await st.countLedger(u.id), 0);
    await st.upsertLedger(u.id, { kind: 'jumin', period: 'FY2025', via: 'company' });
    assert.equal((await s.call('DELETE', `/api/users/${u.id}`, null, u.token)).status, 204);
    assert.equal(await st.countRows('ledger_items', u.id), 0);
    assert.doesNotMatch(JSON.stringify((await st.auditRows()).map((r) => r.detail)), /FY2025|2026-10/);
  } finally { s.stop(); }
});

test('助手的 record_payment：对话里出现过服务商的文字之后不直接生效，显示在页面上等用户确认；/chat/confirm 走同一套校验后写进缴费记录', async () => {
  const say = (text) => ({ stop_reason: 'end_turn', content: [{ type: 'text', text }] });
  const use = (id, name, input) => ({ stop_reason: 'tool_use', content: [{ type: 'tool_use', id, name, input }] });
  let n = 0;
  const llm = async () => { n++;
    if (n === 1) return use('t1', 'suggest_providers', { category: 'sharoshi' });
    if (n === 2) return use('t2', 'record_payment', { kind: 'pension', period: '2026-10', paidOn: '2026-10-20' });
    return say('【B】请在页面上确认这项修改。');
  };
  const s = await start({ llm });
  try {
    const u = await s.newUser();
    const r = await s.call('POST', `/api/users/${u.id}/chat`, { message: '国民年金10月份的10月20号交了' }, u.token);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.deepEqual(r.body.toolCalls, [{ name: 'suggest_providers', ok: true }, { name: 'record_payment', ok: true, pending: true }]);
    assert.deepEqual(r.body.pending, [{ tool: 'record_payment', input: { kind: 'pension', period: '2026-10', via: 'self', paidOn: '2026-10-20' }, text: '记下缴费：国民年金（自己交） 2026年10月份，缴纳日 2026-10-20' }]);
    assert.equal(await s.app.store.countLedger(u.id), 0, '没有确认，没写');
    const ok = await s.call('POST', `/api/users/${u.id}/chat/confirm`, { tool: 'record_payment', input: r.body.pending[0].input }, u.token);
    assert.equal(ok.status, 200); assert.equal(ok.body.text, r.body.pending[0].text);
    assert.equal((await s.app.store.getLedger(u.id, 'pension', '2026-10')).paidOn, '2026-10-20');
    assert.equal((await s.call('POST', `/api/users/${u.id}/chat/confirm`, { tool: 'record_payment', input: { kind: 'pension', period: '2026-10', paidOn: '2027-01-01' } }, u.token)).status, 422, '同一套校验');
  } finally { s.stop(); }
});
