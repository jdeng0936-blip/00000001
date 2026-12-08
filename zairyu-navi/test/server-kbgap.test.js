// 资料缺口的统计：助手回答里说了“资料库暂无”的，按天、类别和提到的节点编号记次数（kb_gaps）。
// 不带账号、不带对话内容；拒答不算；管理后台凭令牌看；保存 400 天。模型用假的注入。
const test = require('node:test');
const assert = require('node:assert/strict');
const { createApp } = require('../src/server');

const DAY = 864e5;
async function start(opts) {
  let t = Date.parse('2026-11-26T03:00:00Z');
  const app = createApp(Object.assign({ clock: () => t, adminToken: 'adm-kbgap-token' }, opts));
  await new Promise((ok) => app.server.listen(0, '127.0.0.1', ok));
  const base = 'http://127.0.0.1:' + app.server.address().port;
  const call = async (method, path, body, token) => {
    const r = await fetch(base + path, { method, headers: Object.assign(body ? { 'content-type': 'application/json' } : {}, token ? { authorization: 'Bearer ' + token } : {}), body: body ? JSON.stringify(body) : undefined });
    const text = await r.text();
    return { status: r.status, body: text ? JSON.parse(text) : null };
  };
  const newUser = async () => (await call('POST', '/api/users', { accept: app.termsVersion })).body;
  return { app, call, newUser, setNow: (iso) => { t = Date.parse(iso); }, addDays: (n) => { t += n * DAY; }, stop: async () => { app.server.close(); await app.store.close(); } };
}
const say = (text) => ({ stop_reason: 'end_turn', content: [{ type: 'text', text }] });

test('资料缺口：答“资料库暂无”的按天、类别、节点编号计数；同一天同样的再问一次加到 2', async () => {
  const replies = ['【A】资料库暂无这方面的说明，相关的规定见 4-9 和 99-1。', '【A】资料库暂无这方面的说明，相关的规定见 4-9 和 99-1。', '【A】这件事见 4-1。'];
  let i = 0;
  const s = await start({ llm: async () => say(replies[i++]) });
  try {
    const u = await s.newUser();
    for (let k = 0; k < 3; k++) assert.equal((await s.call('POST', `/api/users/${u.id}/chat`, { message: '缺口测试' + k }, u.token)).status, 200);
    const rows = await s.app.store.listKbGaps('2026-01-01', '2026-12-31');
    assert.deepEqual(rows, [{ day: '2026-11-26', category: 'A', nodes: '4-9', n: 2 }], '只留存在的编号（99-1 不是节点）；没说“资料库暂无”的不算');
  } finally { s.stop(); }
});

test('资料缺口：工具调用里的节点编号也算；记录里没有账号和对话内容（表里只有四列）；删除账号不影响', async () => {
  let n = 0;
  const llm = async () => { n++;
    if (n === 1) return { stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 't1', name: 'mark_done', input: { nodeId: '1-1' } }] };
    return say('【B】已经记下了。这一项的费用资料库暂无，另见 6-5。'); };
  const s = await start({ llm });
  try {
    const u = await s.newUser();
    assert.equal((await s.call('POST', `/api/users/${u.id}/chat`, { message: '我住民登记办完了，费用多少？我的电话是这个' }, u.token)).status, 200);
    assert.deepEqual(await s.app.store.listKbGaps('2026-11-26', '2026-11-26'), [{ day: '2026-11-26', category: 'B', nodes: '1-1,6-5', n: 1 }]);
    // 表里没有 user_id，也没有放对话文字的列
    assert.ok(!(await s.app.store.userTables()).includes('kb_gaps'), 'kb_gaps 没有 user_id 列，和账号没有关联（删除账号的检查不扫它）');
    const dump = JSON.stringify(await s.app.store.listKbGaps('2000-01-01', '2100-01-01'));
    assert.doesNotMatch(dump, new RegExp(u.id)); assert.doesNotMatch(dump, /电话|住民登记|已经记下/);
    assert.equal((await s.call('DELETE', `/api/users/${u.id}`, null, u.token)).status, 204);
    assert.equal((await s.app.store.listKbGaps('2026-11-26', '2026-11-26')).length, 1, '删除账号不删统计（统计里没有账号）');
  } finally { s.stop(); }
});

test('资料缺口：拒答不算；类别不是 A 至 G 的记作 ?；统计出错也不影响回答', async () => {
  const replies = [{ stop_reason: 'refusal', content: [], stop_details: { category: 'x', explanation: '资料库暂无' } }, say('资料库暂无。')];
  let i = 0;
  const s = await start({ llm: async () => replies[i++] });
  try {
    const u = await s.newUser();
    assert.equal((await s.call('POST', `/api/users/${u.id}/chat`, { message: '问题一' }, u.token)).status, 200);
    assert.equal((await s.app.store.listKbGaps('2026-11-26', '2026-11-26')).length, 0, '拒答不算');
    // 统计出错（例如库被改坏）时照常回答
    const orig = s.app.store.bumpKbGap; s.app.store.bumpKbGap = () => { throw new Error('坏了'); };
    const err = console.error; console.error = () => {};
    try { assert.equal((await s.call('POST', `/api/users/${u.id}/chat`, { message: '问题二' }, u.token)).status, 200); } finally { console.error = err; s.app.store.bumpKbGap = orig; }
    await s.app.store.bumpKbGap('2026-11-26', '?', '');
    assert.deepEqual(await s.app.store.listKbGaps('2026-11-26', '2026-11-26'), [{ day: '2026-11-26', category: '?', nodes: '', n: 1 }]);
    await assert.rejects(async () => await s.app.store.bumpKbGap('2026-11-26', 'A', '你好'), /不对/, '只收节点编号，不收文字');
  } finally { s.stop(); }
});

test('资料缺口：管理后台凭令牌看（没配令牌 503、令牌不对 401），默认最近 30 天，最多 400 天，给出按类别和节点的合计', async () => {
  const s = await start({});
  try {
    await s.app.store.bumpKbGap('2026-11-26', 'A', '4-9');
    await s.app.store.bumpKbGap('2026-11-26', 'A', '4-9');
    await s.app.store.bumpKbGap('2026-11-20', 'E', '5-1,5-4');
    await s.app.store.bumpKbGap('2026-09-01', 'A', '');
    assert.equal((await s.call('GET', '/api/admin/kb-gaps')).status, 401);
    assert.equal((await s.call('GET', '/api/admin/kb-gaps', null, 'wrong-token-wrong-token-xx')).status, 401);
    const r = await s.call('GET', '/api/admin/kb-gaps', null, 'adm-kbgap-token');
    assert.equal(r.status, 200);
    assert.deepEqual([r.body.from, r.body.to, r.body.total], ['2026-10-28', '2026-11-26', 3]);
    assert.deepEqual(r.body.byCategory, { A: 2, E: 1 });
    assert.deepEqual(r.body.byNode, { '4-9': 2, '5-1': 1, '5-4': 1 });
    const all = await s.call('GET', '/api/admin/kb-gaps?from=2026-01-01&to=2026-11-26', null, 'adm-kbgap-token');
    assert.equal(all.body.total, 4); assert.equal(all.body.byNode['（没提到节点）'], 1);
    for (const q of ['from=2026-11-27&to=2026-11-26', 'from=abc', 'to=2026-13-01', 'from=2025-01-01&to=2026-11-26']) assert.equal((await s.call('GET', '/api/admin/kb-gaps?' + q, null, 'adm-kbgap-token')).status, 422, q);
    assert.equal((await s.call('GET', '/api/admin/kb-gaps?from=2025-10-23&to=2026-11-26', null, 'adm-kbgap-token')).status, 200, '正好 400 天');
  } finally { s.stop(); }
  const none = await start({ adminToken: undefined, adminTokens: '' });
  try { assert.equal((await none.call('GET', '/api/admin/kb-gaps', null, 'x')).status, 503); } finally { none.stop(); }
});

test('资料缺口：保存 400 天，之后清掉', async () => {
  const s = await start({});
  try {
    await s.app.store.bumpKbGap('2026-11-26', 'A', '4-9');
    await s.app.store.bumpKbGap('2025-10-23', 'A', '4-9');
    await s.app.store.bumpKbGap('2025-10-22', 'A', '4-9');
    await s.app.purge();
    assert.deepEqual((await s.app.store.listKbGaps('2000-01-01', '2100-01-01')).map((x) => x.day), ['2026-11-26', '2025-10-23'], '含今天保存 400 天（和管理后台一次能看的范围一样），更早的删掉');
    s.addDays(1); await s.app.purge();
    assert.deepEqual((await s.app.store.listKbGaps('2000-01-01', '2100-01-01')).map((x) => x.day), ['2026-11-26']);
    s.addDays(398); await s.app.purge();
    assert.deepEqual((await s.app.store.listKbGaps('2000-01-01', '2100-01-01')).map((x) => x.day), ['2026-11-26'], '第 400 天还在');
    s.addDays(1); await s.app.purge();
    assert.deepEqual(await s.app.store.listKbGaps('2000-01-01', '2100-01-01'), []);
  } finally { s.stop(); }
});
