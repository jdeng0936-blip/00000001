// 文字里的空字符（U+0000）：PostgreSQL 的 text 存不了（以前答 500，日志里一整段调用栈），SQLite 会悄悄截掉后面的字（以前答 201）。
// 现在服务器收请求时一律拦下（请求体 422，查询参数 400），两种存储答得一模一样，不写库、不打日志。每个场景两种存储各跑一遍再比对。
// PostgreSQL 那一半没有库时跳过并说明原因（见 test/pg-helper.js）。
const test = require('node:test');
const assert = require('node:assert/strict');
const { createApp } = require('../src/server');
const { createStore } = require('../src/store');
const { TEXT_NUL_MSG } = require('../src/store-common');
const { pgTarget, stopPg, newSchema, dropSchema } = require('./pg-helper');

test.after(() => stopPg());

async function appOn(kind) {
  let store, url = null, schema = null;
  if (kind === 'pg') { url = (await pgTarget()).url; schema = newSchema(); store = createStore(null, { backend: 'pg', databaseUrl: url, schema }); await store.ready(); } else store = createStore(':memory:', { backend: 'sqlite' });
  const app = createApp({ store, now: '2026-11-27', adminToken: 'adm', allowDirectProvider: true });
  await new Promise((ok) => app.server.listen(0, '127.0.0.1', ok));
  const base = 'http://127.0.0.1:' + app.server.address().port;
  const call = async (method, p, body, token) => {
    const r = await fetch(base + p, { method, headers: Object.assign(body ? { 'content-type': 'application/json' } : {}, token ? { authorization: 'Bearer ' + token } : {}), body: body ? (typeof body === 'string' ? body : JSON.stringify(body)) : undefined });
    const text = await r.text();
    return { status: r.status, body: text ? JSON.parse(text) : null };
  };
  const stop = async () => { await app.settle(); app.server.close(); app.server.closeAllConnections(); await store.close(); if (schema) await dropSchema(url, schema); };
  return { app, store, call, stop };
}

// 一串请求：不登录的（找回登录的验证码）、登录的（事件的备注、键名里的空字符）、服务商的回复、查询参数。返回每一步的答复
async function scenario(s) {
  const out = {};
  const u = (await s.call('POST', '/api/users', { accept: s.app.termsVersion })).body;
  const P = '/api/users/' + u.id;
  out.recoverVerify = await s.call('POST', '/api/auth/recover/verify', { challengeId: '\u0000', code: '123456' });
  out.eventNote = await s.call('POST', P + '/events', { type: 'move', date: '2026-11-01', note: 'a\u0000b' }, u.token);
  out.eventKey = await s.call('POST', P + '/events', { type: 'move', date: '2026-11-01', ['no\u0000te']: 'x' }, u.token);
  // JSON 里写成转义（\u0000）和直接的字节一样处理
  out.rawEscape = await s.call('POST', P + '/events', '{"type":"move","date":"2026-11-01","note":"x\\u0000y"}', u.token);
  out.events = await s.call('GET', P + '/events', null, u.token);
  out.ledger = await s.call('PUT', P + '/ledger/pension/2026-10', { via: 'self', receipt: '抽屉\u0000里' }, u.token);
  const p = (await s.call('POST', '/api/admin/providers', { name: '空字符测试事务所', category: 'gyosei', licenseNo: '第12345678号', licenseBody: '大阪府行政書士会' }, 'adm')).body;
  out.inquiry = await s.call('POST', P + '/inquiries', { consent: true, category: 'gyosei', summary: '想咨询\u0000签证更新。', providerIds: [p.id] }, u.token);
  const ok = await s.call('POST', P + '/inquiries', { consent: true, category: 'gyosei', summary: '想咨询签证更新。', providerIds: [p.id] }, u.token);
  out.inquiryOk = ok.status;
  out.reply = await s.call('POST', '/api/provider/inquiries/' + ok.body.ids[0] + '/reply', { text: '您好\u0000，可以' }, p.token);
  out.replies = (await s.call('GET', P + '/inquiries', null, u.token)).body.map((x) => x.replies);
  out.query = await s.call('GET', '/api/providers?category=%00');
  out.queryOk = (await s.call('GET', '/api/providers?category=gyosei')).status;
  return out;
}

test('请求体或查询参数里有空字符（U+0000）：两种存储都答 422 / 400、一样的说明，不写库、不出 500', { timeout: 60000 }, async (t) => {
  const errs = [], orig = console.error;
  console.error = (...a) => { errs.push(a.map(String).join(' ')); };
  const res = {};
  try {
    for (const kind of ['sqlite', 'pg']) {
      if (kind === 'pg' && !(await pgTarget()).url) { res.pg = null; continue; }
      const s = await appOn(kind);
      try { res[kind] = await scenario(s); } finally { await s.stop(); }
    }
  } finally { console.error = orig; }
  const lite = res.sqlite;
  for (const k of ['recoverVerify', 'eventNote', 'eventKey', 'rawEscape', 'ledger', 'inquiry', 'reply']) assert.deepEqual(lite[k], { status: 422, body: { error: TEXT_NUL_MSG } }, k);
  assert.deepEqual(lite.query, { status: 400, body: { error: '地址里不能有空字符（%00）' } });
  assert.deepEqual(lite.events, { status: 200, body: [] }, '没有写进去（以前 SQLite 存成截断的 "a"）');
  assert.equal(lite.inquiryOk, 201); assert.deepEqual(lite.replies, [[]]); assert.equal(lite.queryOk, 200);
  assert.deepEqual(errs.filter((x) => /22021|服务器内部错误|invalid byte sequence/.test(x)), [], '没有 500，日志里没有调用栈');
  if (res.pg === null) { t.diagnostic('PostgreSQL 那一半跳过：' + (await pgTarget()).why); return; }
  assert.deepEqual(res.pg, lite, 'PostgreSQL 的每一步和 SQLite 一样');
});

test('[pg] 兜底：没经过服务器检查、直接带空字符写进 PostgreSQL 的文字，store 抛 422 的 bad_text（不是 500 的数据库错误）', { timeout: 60000 }, async (t) => {
  const pg = await pgTarget();
  if (!pg.url) { t.skip(pg.why); return; }
  const schema = newSchema();
  const s = createStore(null, { backend: 'pg', databaseUrl: pg.url, schema });
  try {
    const u = await s.createUser('v');
    await assert.rejects(s.addEvent(u.id, { type: 'move', date: '2026-11-01', note: 'a\u0000b' }, 200), (e) => e.code === 'bad_text' && e.status === 422 && e.message === TEXT_NUL_MSG);
    assert.deepEqual(await s.listEvents(u.id), []);
  } finally { await s.close(); await dropSchema(pg.url, schema); }
});
