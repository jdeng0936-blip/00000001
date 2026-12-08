// 长期目标的接口：开始的问题（概况的新字段）、路线图、这一年、事件“我已经办了”、任务标记完成的日期、节点的复核标记。
const test = require('node:test');
const assert = require('node:assert/strict');
const { createApp, TERMS_VERSION: V } = require('../src/server');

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

test('概况的新字段：存得进、读得回；取值不对 422；积分条件只认积分规划的键，数字限范围，键排好序；填写日由服务器记', async () => {
  const s = await start();
  try {
    const u = await s.newUser(), P = (b) => s.call('PATCH', `/api/users/${u.id}/profile`, b, u.token);
    const ok = await P({ setup: 'done', lifeGoal: 'return', goalYears: '3-5', spouseKind: 'cn_jp', kids: 'both', parents: 'maybe', job: 'own', cond: { pInc: '650', pAge: 33, pEdu: '20' }, condOn: '1999-01-01' });
    assert.equal(ok.status, 200);
    const got = (await s.call('GET', `/api/users/${u.id}`, null, u.token)).body.profile;
    assert.deepEqual([got.setup, got.lifeGoal, got.goalYears, got.spouseKind, got.kids, got.parents, got.job], ['done', 'return', '3-5', 'cn_jp', 'both', 'maybe', 'own']);
    assert.deepEqual(Object.keys(got.cond), ['pAge', 'pEdu', 'pInc'], '键按字母排好');
    assert.deepEqual(got.cond, { pAge: '33', pEdu: '20', pInc: '650' });
    assert.equal(got.condOn, '2026-11-28', '填写日由服务器记为今天（日本时间），客户端传的不用');
    // 条件没变：填写日不动
    { const x = await s.app.store.getUser(u.id); x.profile.condOn = '2026-01-01'; await s.app.store.saveUser(x, 'test'); }
    await P({ cond: { pEdu: '20', pAge: '33', pInc: '650' } });
    assert.equal((await s.call('GET', `/api/users/${u.id}`, null, u.token)).body.profile.condOn, '2026-01-01');
    for (const bad of [{ lifeGoal: 'rich' }, { setup: 'yes' }, { spouseKind: 'cn' }, { kids: 2 }, { parents: true }, { job: 'boss' }, { goalYears: '10' },
      { cond: { pAge: 'abc' } }, { cond: { pAge: '14' } }, { cond: { pAge: '81' } }, { cond: { pInc: '5001' } }, { cond: { pEdu: '15' } }, { cond: { name: '张三' } }, { cond: [] }, { cond: 'x' }]) {
      assert.equal((await P(bad)).status, 422, JSON.stringify(bad));
    }
    assert.equal((await s.call('GET', `/api/users/${u.id}`, null, u.token)).body.profile.lifeGoal, 'return', '被拒的不改');
  } finally { s.stop(); }
});

test('长期打算和“以永驻为目标”两边对齐：改哪一项另一项跟着改；PUT /state 合并后不一致时按改动的那一项', async () => {
  const s = await start();
  try {
    const u = await s.newUser(), G = async () => (await s.call('GET', `/api/users/${u.id}`, null, u.token)).body.profile;
    await s.call('PATCH', `/api/users/${u.id}/profile`, { lifeGoal: 'pr' }, u.token);
    assert.deepEqual([(await G()).lifeGoal, (await G()).pr], ['pr', true]);
    await s.call('PATCH', `/api/users/${u.id}/profile`, { lifeGoal: 'nat' }, u.token);
    assert.deepEqual([(await G()).lifeGoal, (await G()).pr], ['nat', false]);
    // 旧的网页只改 pr
    await s.call('PATCH', `/api/users/${u.id}/profile`, { pr: true }, u.token);
    assert.deepEqual([(await G()).lifeGoal, (await G()).pr], ['pr', true]);
    await s.call('PATCH', `/api/users/${u.id}/profile`, { pr: false }, u.token);
    assert.deepEqual([(await G()).lifeGoal, (await G()).pr], ['', false], '取消永驻目标时长期打算清空（原来是永住）');
    await s.call('PATCH', `/api/users/${u.id}/profile`, { lifeGoal: 'work' }, u.token);
    await s.call('PATCH', `/api/users/${u.id}/profile`, { pr: false }, u.token);
    assert.equal((await G()).lifeGoal, 'work', 'pr 没变时长期打算不动');
    // 整体同步：网页发两项。改了长期打算、pr 还是旧的（另一台设备合并来的）→ 按长期打算
    const cur = await G();
    await s.call('PUT', `/api/users/${u.id}/state`, { profile: Object.assign({}, cur, { lifeGoal: 'pr', pr: false }), done: {} }, u.token);
    assert.deepEqual([(await G()).lifeGoal, (await G()).pr], ['pr', true]);
    // 只改了 pr（旧页面）→ 按 pr
    const c2 = await G();
    await s.call('PUT', `/api/users/${u.id}/state`, { profile: Object.assign({}, c2, { pr: false }), done: {} }, u.token);
    assert.deepEqual([(await G()).lifeGoal, (await G()).pr], ['', false]);
  } finally { s.stop(); }
});

test('路线图和这一年：接口返回引擎的结果；to 不对、晚于今天是 422；别人的令牌 401', async () => {
  const s = await start();
  try {
    const u = await s.newUser(), other = await s.newUser();
    await s.call('PUT', `/api/users/${u.id}/state`, { profile: { status: 'work', lifeGoal: 'pr', arrive: '2016-04-01', work: '2020-04-01', exp: '2027-11-20' }, done: {} }, u.token);
    const r = (await s.call('GET', `/api/users/${u.id}/roadmap`, null, u.token)).body;
    assert.equal(r.goal, 'pr'); assert.equal(r.paths.find((p) => p.applies === 'current').earliest, '2026-04-01');
    assert.match(r.disclaimer, /不是能否获批的判断/);
    const y = await s.call('GET', `/api/users/${u.id}/year-summary`, null, u.token);
    assert.equal(y.status, 200); assert.equal(y.body.to, '2026-11-28');
    assert.equal((await s.call('GET', `/api/users/${u.id}/year-summary?to=2026-06-30`, null, u.token)).body.from, '2025-07-01');
    for (const q of ['2026-11-29', '2026-02-30', 'x']) assert.equal((await s.call('GET', `/api/users/${u.id}/year-summary?to=${q}`, null, u.token)).status, 422, q);
    assert.equal((await s.call('GET', `/api/users/${u.id}/roadmap`, null, other.token)).status, 401);
    // get_plan 的结果（/plan）带 goal，网页的 view 带离目标还差什么
    const plan = (await s.call('GET', `/api/users/${u.id}/plan`, null, u.token)).body;
    assert.ok(plan.goal.gaps.length && plan.view.goal.gaps.length);
  } finally { s.stop(); }
});

test('任务标记完成的日期：标完成记下今天和当时的期限；取消就删；可以改成实际办完的日子（不早于建账号、不晚于今天）；版本冲突时什么都不记', async () => {
  const s = await start({ clock: () => Date.parse('2026-11-28T03:00:00Z'), now: undefined });
  try {
    const u = await s.newUser(), st = s.app.store;
    await s.call('PUT', `/api/users/${u.id}/state`, { profile: { status: 'work', addr: '2026-11-20', exp: '2027-11-20', ins: true }, done: {} }, u.token);
    const ver = (await s.call('GET', `/api/users/${u.id}`, null, u.token)).body.version;
    // PUT /state：新标完成的 1-1 记下期限（定下住所后14天）
    await s.call('PUT', `/api/users/${u.id}/state`, { profile: {}, done: { '1-1': true }, version: ver }, u.token);
    assert.deepEqual(Object.assign({}, await st.getDoneLog(u.id, '1-1')), { nodeId: '1-1', doneOn: '2026-11-28', dueOn: '2026-12-04' });
    // 版本冲突（409）：不记
    const c = await s.call('PUT', `/api/users/${u.id}/state`, { profile: {}, done: { '1-1': true, '2-1': true }, version: ver }, u.token);
    assert.equal(c.status, 409); assert.equal(await st.getDoneLog(u.id, '2-1'), null);
    // 取消完成：删掉
    const v2 = (await s.call('GET', `/api/users/${u.id}`, null, u.token)).body.version;
    await s.call('PUT', `/api/users/${u.id}/state`, { profile: {}, done: {}, version: v2 }, u.token);
    assert.equal(await st.getDoneLog(u.id, '1-1'), null);
    // PUT /tasks/:id/done 带 on
    assert.equal((await s.call('PUT', `/api/users/${u.id}/tasks/1-1/done`, { done: true }, u.token)).status, 200);
    assert.equal((await st.getDoneLog(u.id, '1-1')).doneOn, '2026-11-28');
    for (const on of ['2026-11-29', '2020-01-01', '2026-02-30', 'x']) assert.equal((await s.call('PUT', `/api/users/${u.id}/tasks/1-1/done`, { done: true, on }, u.token)).status, 422, on);
    assert.equal((await s.call('PUT', `/api/users/${u.id}/tasks/1-1/done`, { done: true, on: '2026-11-28' }, u.token)).status, 200);
    const view = (await s.call('GET', `/api/users/${u.id}/plan`, null, u.token)).body.view;
    assert.equal(view.nodes.find((n) => n.id === '1-1').doneOn, '2026-11-28');
    await s.call('PUT', `/api/users/${u.id}/tasks/1-1/done`, { done: false }, u.token);
    assert.equal(await st.getDoneLog(u.id, '1-1'), null);
    // 留痕不记日期
    assert.ok(!(await st.auditRows()).some((a) => /2026-11-28/.test(a.detail || '')));
  } finally { s.stop(); }
});

test('事件“我已经办了”：默认今天；不早于事件那天、不晚于今天；取消；别人的事件 404；没同意新条款时不行', async () => {
  const s = await start();
  try {
    const u = await s.newUser(), other = await s.newUser();
    await s.call('PATCH', `/api/users/${u.id}/profile`, { status: 'work' }, u.token);
    const ev = (await s.call('POST', `/api/users/${u.id}/events`, { type: 'job_change', date: '2026-11-10' }, u.token)).body;
    const D = (b, tk) => s.call('PUT', `/api/users/${u.id}/events/${ev.id}/done`, b, tk || u.token);
    assert.deepEqual((await D({ done: true })).body, { id: ev.id, doneOn: '2026-11-28' });
    assert.equal((await s.call('GET', `/api/users/${u.id}/events`, null, u.token)).body[0].doneOn, '2026-11-28');
    for (const b of [{ done: true, on: '2026-11-29' }, { done: true, on: '2026-11-09' }, { done: 'yes' }, { done: true, note: 'x' }]) assert.equal((await D(b)).status, 422, JSON.stringify(b));
    assert.equal((await D({ done: true, on: '2026-11-12' })).body.doneOn, '2026-11-12');
    const y = (await s.call('GET', `/api/users/${u.id}/year-summary`, null, u.token)).body;
    assert.deepEqual([y.eventsTotal, y.eventsDoneOnTime], [1, 1]);
    assert.equal((await D({ done: false })).body.doneOn, null);
    // 别人的事件：用别人的账号路径去改不存在的事件
    assert.equal((await s.call('PUT', `/api/users/${other.id}/events/${ev.id}/done`, { done: true }, other.token)).status, 404);
    assert.equal((await D({ done: true }, other.token)).status, 401);
  } finally { s.stop(); }
  const s2 = await start({ termsVersion: '2099-01-01' });
  try {
    const st = s2.app.store, u = await st.createUser('2000-01-01');
    const id = await st.addEvent(u.id, { type: 'move', date: '2026-11-01' });
    assert.equal((await s2.call('PUT', `/api/users/${u.id}/events/${id}/done`, { done: true }, u.token)).status, 409, '没同意新条款时不能写');
  } finally { s2.stop(); }
});

test('节点资料带复核标记：第5关是“待行政书士复核”，别的为 null；内部用的哈希不发给网页', async () => {
  const s = await start();
  try {
    const nodes = (await s.call('GET', '/api/nodes?full=1')).body;
    assert.deepEqual(nodes.find((n) => n.id === '5-1').review, { state: 'pending', who: '行政书士', on: null, text: '待行政书士复核', explain: '内容按官方页面整理；行政书士复核后这里会显示日期' });
    assert.equal(nodes.find((n) => n.id === '1-1').review, null);
    assert.ok(nodes.every((n) => !('rawHash' in n) && !('unverified' in n)));
    assert.equal((await s.call('GET', '/api/nodes/5-2')).body.review.state, 'pending');
  } finally { s.stop(); }
});
