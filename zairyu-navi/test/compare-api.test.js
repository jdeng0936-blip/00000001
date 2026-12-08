// 多方案比较的接口：GET /api/compare/meta（不用登录）、GET /api/users/:id/compare/:kind（要令牌和同意现在的条款）；
// 概况里的 priorities（你最看重什么）：存得进、读得回，不对的 422，比较按它排列，?by= 临时换排法不保存。
const test = require('node:test');
const assert = require('node:assert/strict');
const { createApp, TERMS_VERSION: V } = require('../src/server');
const { PRIORITY_KEYS } = require('../src/validate');

async function start(opts) {
  const app = createApp(Object.assign({ now: '2026-11-28T03:00:00Z' }, opts));
  await new Promise((ok) => app.server.listen(0, '127.0.0.1', ok));
  const base = 'http://127.0.0.1:' + app.server.address().port;
  const call = async (method, p, body, token) => {
    const r = await fetch(base + p, { method, headers: Object.assign(body ? { 'content-type': 'application/json' } : {}, token ? { authorization: 'Bearer ' + token } : {}), body: body ? JSON.stringify(body) : undefined });
    const text = await r.text();
    return { status: r.status, body: text && /json/.test(r.headers.get('content-type') || '') ? JSON.parse(text) : text };
  };
  const newUser = async () => (await call('POST', '/api/users', { accept: V })).body;
  return { app, call, newUser, stop: async () => { app.server.close(); await app.store.close(); } };
}

test('GET /api/compare/meta：维度、重点（和 validate 的名单一致）、依据的标签和图例，不用登录', async () => {
  const s = await start();
  try {
    const r = await s.call('GET', '/api/compare/meta');
    assert.equal(r.status, 200);
    assert.deepEqual(r.body.priorities.map((p) => p.key), PRIORITY_KEYS);
    assert.deepEqual(r.body.priorities.map((p) => p.label), ['省钱', '快', '省事', '稳妥可靠', '家人', '日语压力小', '灵活可回头', '其他']);
    assert.equal(r.body.basisLabels.verified, '资料（已核实）'); assert.equal(r.body.basisLabels.none, '无资料');
    assert.match(r.body.legend, /待核实＝我们还没对照官网核对/);
    assert.ok(r.body.dims.some((d) => d.key === 'life'), '生活上的便利（贷款、租房）');
  } finally { s.stop(); }
});

test('priorities：有先后的多选，存得进、读得回；重复、不认得、超过 8 项、不是数组的都 422；PUT /state 也一样', async () => {
  const s = await start();
  try {
    const u = await s.newUser(), P = (b) => s.call('PATCH', `/api/users/${u.id}/profile`, b, u.token), me = async () => (await s.call('GET', `/api/users/${u.id}`, null, u.token)).body.profile;
    assert.deepEqual((await me()).priorities, [], '新账号是空的');
    assert.equal((await P({ priorities: ['fast', 'cost', 'family'] })).status, 200);
    assert.deepEqual((await me()).priorities, ['fast', 'cost', 'family'], '照选的先后保存');
    for (const bad of [['cost', 'cost'], ['rich'], 'cost', [1], PRIORITY_KEYS.concat(['cost']), { a: 1 }, [null]]) assert.equal((await P({ priorities: bad })).status, 422, JSON.stringify(bad));
    const r = await P({ priorities: ['cost', 'cost'] });
    assert.match(r.body.error, /priorities 须为不重复的 cost、fast/);
    assert.equal((await P({ priorities: PRIORITY_KEYS })).status, 200, '8 项都选也可以');
    assert.equal((await P({ priorities: [] })).status, 200, '清空也可以');
    assert.deepEqual((await me()).priorities, []);
    // finishProfilePatch 走一遍：别的字段照常对齐，priorities 原样留着
    assert.equal((await P({ lifeGoal: 'pr', priorities: ['safe'] })).status, 200);
    const got = await me(); assert.equal(got.pr, true); assert.deepEqual(got.priorities, ['safe']);
    const st = (await s.call('GET', `/api/users/${u.id}`, null, u.token)).body;
    assert.equal((await s.call('PUT', `/api/users/${u.id}/state`, { profile: Object.assign({}, st.profile, { priorities: ['x'] }), done: st.done, version: st.version }, u.token)).status, 422);
    assert.equal((await s.call('PUT', `/api/users/${u.id}/state`, { profile: Object.assign({}, st.profile, { priorities: ['jp', 'cost'] }), done: st.done, version: st.version }, u.token)).status, 200);
    assert.deepEqual((await me()).priorities, ['jp', 'cost']);
  } finally { s.stop(); }
});

test('GET /api/users/:id/compare/:kind：按这个人选的重点排列；?by= 临时换（不保存）；不认得的种类 404，by 不对 422，没令牌 401，旧条款 409', async () => {
  const s = await start();
  try {
    const u = await s.newUser(), G = (p, t) => s.call('GET', `/api/users/${u.id}/compare/` + p, null, t === undefined ? u.token : t);
    await s.call('PATCH', `/api/users/${u.id}/profile`, { status: 'work', lifeGoal: 'pr', arrive: '2018-04-01', work: '2018-04-01', priorities: ['fast', 'cost'] }, u.token);
    const v = await G('pr-paths');
    assert.equal(v.status, 200);
    assert.deepEqual(v.body.priorities, ['fast', 'cost']);
    assert.deepEqual(v.body.dims.slice(0, 2).map((d) => d.key), ['time', 'costOnce']); assert.ok(v.body.dims[0].mine);
    assert.ok(v.body.options.every((o) => Object.keys(o.cells).length === v.body.dims.length));
    assert.match(v.body.disclaimer, /不是能否获批的判断/);
    const by = await G('points?by=cost&pEdu=10&pAge=30&pInc=500');
    assert.equal(by.status, 200); assert.deepEqual(by.body.priorities, ['cost'], '临时按省钱排'); assert.equal(by.body.given.pEdu, '10', '积分的条件和 /options 一样从查询参数读');
    assert.deepEqual((await s.call('GET', `/api/users/${u.id}`, null, u.token)).body.profile.priorities, ['fast', 'cost'], 'by 不保存');
    for (const k of ['goals', 'route']) assert.equal((await G(k)).status, 200, k);
    assert.equal((await G('nope')).status, 404);
    assert.equal((await G('contact')).status, 404, '这一期还没有联系方式的比较');
    assert.equal((await G('exams')).status, 200, 'PART 1 加了日语考试的比较');
    assert.deepEqual((await G('pr-paths?by=')).body.priorities, [], 'by 空着：这次不按重点排');
    for (const bad of ['rich', 'cost,cost', 'cost,,fast']) assert.equal((await G('pr-paths?by=' + bad)).status, 422, bad);
    assert.equal((await G('pr-paths', null)).status, 401);
    const other = await s.newUser();
    assert.equal((await G('pr-paths', other.token)).status, 401, '别人的令牌不行');
  } finally { s.stop(); }
  const s2 = await start({ termsVersion: '2099-01-01' });
  try {
    const u = await s2.app.store.createUser('2000-01-01');
    assert.equal((await s2.call('GET', `/api/users/${u.id}/compare/goals`, null, u.token)).status, 409, '没同意新条款时不能看');
  } finally { s2.stop(); }
});
