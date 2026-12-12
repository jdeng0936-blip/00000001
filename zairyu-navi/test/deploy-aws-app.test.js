// 放到 AWS（deploy/aws，docs/ops.md 第 12 节）时应用这边的几处：
// - ALB 在前面时的来源地址：TRUST_PROXY=1 取 X-Forwarded-For 的最后一段。ALB 用 append 模式（deploy/aws 写死的）把连接的对端地址追加在最后，
//   客户端自己带的排在前面，所以限流和日志里的地址伪造不了，应用不用改（这里按 ALB 转过来的样子验证）；
// - PROXY_REQUEST_ID=0：ALB 不生成 X-Request-Id、会把客户端带的原样转过来，AWS 上一律自己生成；
// - KEEPALIVE_TIMEOUT_MS：连接空闲多久后关，要比 ALB 的空闲超时（150 秒）长，不然偶尔 502；
// - LOADTEST_FAKE_LLM：云上压测时网页进程里的假模型，只有 DEPLOY_ENV=loadtest 能开（src/fake-llm.js）。
// 两种存储都跑（npm test 是 SQLite，npm run test:pg 是 PostgreSQL）。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const net = require('node:net');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { createApp, opsConfig } = require('../src/server');
const { fakeLlmConfig, fakeLlm, FAKE_TEXT } = require('../src/fake-llm');

const ROOT = path.join(__dirname, '..');
const WIDE = { max: 100000, windowMs: 3600000 };
async function start(opts) {
  const app = createApp(Object.assign({ now: '2026-12-12', emailLimits: { reqEmail: [WIDE], reqEmailAll: [WIDE], reqIp: [WIDE], reqUser: [WIDE], verIp: [WIDE], verUser: [WIDE] } }, opts));
  await new Promise((ok) => app.server.listen(0, '127.0.0.1', ok));
  const port = app.server.address().port, base = 'http://127.0.0.1:' + port;
  const call = async (method, p, body, token, headers) => {
    const r = await fetch(base + p, { method, headers: Object.assign(body ? { 'content-type': 'application/json' } : {}, token ? { authorization: 'Bearer ' + token } : {}, headers || {}), body: body ? JSON.stringify(body) : undefined });
    const text = await r.text();
    let j = null; try { j = text ? JSON.parse(text) : null; } catch (e) { j = text; }
    return { status: r.status, body: j, headers: r.headers };
  };
  return { app, base, port, call, stop: async () => { app.server.close(); app.server.closeAllConnections(); try { await app.store.close(); } catch (e) { /* 已经关了 */ } } };
}
// ALB（append 模式）转给应用的 X-Forwarded-For：客户端自己带的（可能是假的）在前，ALB 看到的对端地址追加在最后
const viaAlb = (clientSent, peer) => ({ 'x-forwarded-for': (clientSent ? clientSent + ', ' : '') + peer });

test('ALB 后面的来源地址：客户端自己带的 X-Forwarded-For 改不了限流的 key 和日志里的地址（取 ALB 追加的最后一段）', async () => {
  const logs = [];
  const s = await start({ trustProxy: true, proxyRequestId: false, signupLimit: { max: 2, windowMs: 3600000 }, log: (o) => logs.push(o) });
  try {
    const signup = (h) => s.call('POST', '/api/users', { accept: s.app.termsVersion }, null, h);
    // 同一个真实地址，每次带一个不同的假地址：第三次照样被限
    assert.equal((await signup(viaAlb('198.51.100.1', '203.0.113.9'))).status, 201);
    assert.equal((await signup(viaAlb('198.51.100.2, 192.0.2.77', '203.0.113.9'))).status, 201);
    const third = await signup(viaAlb('198.51.100.3', '203.0.113.9'));
    assert.equal(third.status, 429, '换了客户端带的 X-Forwarded-For 也绕不过去');
    // 另一个真实地址不受影响（假地址和上面一样也没关系）
    assert.equal((await signup(viaAlb('198.51.100.3', '203.0.113.10'))).status, 201);
    const ips = logs.filter((o) => o.route === '/api/users').map((o) => o.ip);
    assert.deepEqual(ips, ['203.0.113.0', '203.0.113.0', '203.0.113.0', '203.0.113.0'], '日志里是 ALB 追加的那一段（截短）');
  } finally { await s.stop(); }
});

test('PROXY_REQUEST_ID=0：TRUST_PROXY=1 也不用客户端（经 ALB 原样转来）带的 X-Request-Id，一律自己生成；默认（Caddy）照旧沿用', async () => {
  const logs = [];
  const s = await start({ trustProxy: true, proxyRequestId: false, log: (o) => logs.push(o) });
  try {
    const r = await fetch(s.base + '/api/nodes', { headers: { 'x-request-id': 'client-chosen-id-123', 'x-forwarded-for': '203.0.113.9' } });
    await r.arrayBuffer();
    assert.match(r.headers.get('x-request-id'), /^[0-9a-f-]{36}$/);
    assert.equal(logs.find((o) => o.route === '/api/nodes').rid, r.headers.get('x-request-id'));
  } finally { await s.stop(); }
  const t = await start({ trustProxy: true });
  try {
    const r = await fetch(t.base + '/api/health', { headers: { 'x-request-id': 'caddy-req-0123456789' } });
    await r.arrayBuffer();
    assert.equal(r.headers.get('x-request-id'), 'caddy-req-0123456789', '默认（PROXY_REQUEST_ID 没设）和以前一样');
  } finally { await t.stop(); }
});

test('opsConfig：KEEPALIVE_TIMEOUT_MS、PROXY_REQUEST_ID 写错了不启动；默认和以前一样', () => {
  assert.deepEqual(opsConfig({}), { logRequests: true, shutdownTimeoutMs: 25000, keepAliveTimeoutMs: null, proxyRequestId: true });
  const c = opsConfig({ KEEPALIVE_TIMEOUT_MS: '160000', PROXY_REQUEST_ID: '0', SHUTDOWN_TIMEOUT_MS: '25000' });
  assert.equal(c.keepAliveTimeoutMs, 160000); assert.equal(c.proxyRequestId, false);
  for (const v of ['0', '999', '290001', '1.5', 'abc']) assert.throws(() => opsConfig({ KEEPALIVE_TIMEOUT_MS: v }), /KEEPALIVE_TIMEOUT_MS 须是 1000 到 290000/, v);
  assert.throws(() => opsConfig({ PROXY_REQUEST_ID: 'no' }), /PROXY_REQUEST_ID 须是 1 或 0/);
});

test('KEEPALIVE_TIMEOUT_MS：空闲的长连接按它关（headersTimeout 跟着长 1 秒）；不设时是 Node 的默认 5 秒', async () => {
  const s = await start({ keepAliveTimeoutMs: 160000 });
  try {
    assert.equal(s.app.server.keepAliveTimeout, 160000);
    assert.equal(s.app.server.headersTimeout, 161000);
    assert.ok(s.app.server.requestTimeout >= s.app.server.headersTimeout, 'requestTimeout 不比 headersTimeout 短');
  } finally { await s.stop(); }
  const d = await start({});
  try { assert.equal(d.app.server.keepAliveTimeout, 5000); } finally { await d.stop(); }
  // 真的按它关：设 1 秒，问一次以后空着，1 秒多一点连接被服务器关掉
  const k = await start({ keepAliveTimeoutMs: 1000 });
  try {
    const sock = net.connect(k.port, '127.0.0.1');
    await new Promise((ok) => sock.once('connect', ok));
    const t0 = Date.now();
    const closed = new Promise((ok) => sock.once('close', ok));
    sock.on('data', () => {}); sock.on('error', () => {});
    sock.write('GET /api/health HTTP/1.1\r\nHost: x\r\nConnection: keep-alive\r\n\r\n');
    await closed;
    const ms = Date.now() - t0;
    assert.ok(ms >= 900 && ms < 4000, '空闲约 1 秒后关：' + ms);
  } finally { await k.stop(); }
});

test('压测用的假模型：只有 DEPLOY_ENV=loadtest、没有真 key、邮件只进发件箱时能开', () => {
  assert.equal(fakeLlmConfig({}), null);
  assert.equal(fakeLlmConfig({ LOADTEST_FAKE_LLM: '0', DEPLOY_ENV: 'prod' }), null);
  assert.deepEqual(fakeLlmConfig({ LOADTEST_FAKE_LLM: '1', DEPLOY_ENV: 'loadtest' }), { delayMs: 800 });
  assert.deepEqual(fakeLlmConfig({ LOADTEST_FAKE_LLM: '1', DEPLOY_ENV: 'loadtest', FAKE_LLM_MS: '0', MAIL_SENDER: 'outbox' }), { delayMs: 0 });
  assert.throws(() => fakeLlmConfig({ LOADTEST_FAKE_LLM: '1' }), /DEPLOY_ENV=loadtest.*没设/);
  assert.throws(() => fakeLlmConfig({ LOADTEST_FAKE_LLM: '1', DEPLOY_ENV: 'prod' }), /只能在压测环境用.*DEPLOY_ENV=prod/);
  assert.throws(() => fakeLlmConfig({ LOADTEST_FAKE_LLM: '1', DEPLOY_ENV: 'loadtest', ANTHROPIC_API_KEY: 'sk-real' }), /不能同时配 ANTHROPIC_API_KEY/);
  assert.throws(() => fakeLlmConfig({ LOADTEST_FAKE_LLM: '1', DEPLOY_ENV: 'loadtest', MAIL_SENDER: 'http' }), /MAIL_SENDER 须是 outbox/);
  assert.throws(() => fakeLlmConfig({ LOADTEST_FAKE_LLM: 'yes', DEPLOY_ENV: 'loadtest' }), /LOADTEST_FAKE_LLM 须是 1 或 0/);
  assert.throws(() => fakeLlmConfig({ LOADTEST_FAKE_LLM: '1', DEPLOY_ENV: 'loadtest', FAKE_LLM_MS: '60001' }), /FAKE_LLM_MS/);
});

test('假模型接进 createApp：助手照常回答（固定的一句），记用量；不调用真实的模型', async () => {
  const lines = [];
  const s = await start({ llm: fakeLlm(0), trustProxy: true, usageLog: (o) => lines.push(o) });
  try {
    const u = (await s.call('POST', '/api/users', { accept: s.app.termsVersion }, null, viaAlb('', '203.0.113.20'))).body;
    const r = await s.call('POST', '/api/users/' + u.id + '/chat', { message: '你好' }, u.token, viaAlb('', '203.0.113.20'));
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.ok(JSON.stringify(r.body).includes(FAKE_TEXT.replace(/^【A】/, '')), JSON.stringify(r.body));
    const use = lines.find((o) => o.msg === 'chat.usage');
    assert.ok(use && use.inputTokens === 3000 && use.outputTokens === 200 && use.usd > 0, JSON.stringify(lines));
  } finally { await s.stop(); }
});

// 起真的 node src/server.js（和 ECS 的 web 任务一样的入口）
function serverProc(env) {
  const ch = spawn(process.execPath, ['src/server.js'], { cwd: ROOT, env: Object.assign({}, process.env, { NODE_OPTIONS: '--no-warnings', LOG_REQUESTS: '0', JOBS_IN_WEB: '0', REMINDERS_ENABLED: '0', MAIL_SENDER: '', ANTHROPIC_API_KEY: '', LOADTEST_FAKE_LLM: '', DEPLOY_ENV: '' }, env) });
  const out = { stdout: '', stderr: '' };
  ch.stdout.on('data', (d) => { out.stdout += d; }); ch.stderr.on('data', (d) => { out.stderr += d; });
  const exited = new Promise((ok) => ch.on('exit', (code) => ok(code)));
  return { ch, out, exited };
}
const freePort = () => new Promise((ok, fail) => { const s = net.createServer(); s.on('error', fail); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => ok(p)); }); });

test('npm start：LOADTEST_FAKE_LLM=1 在正式环境（DEPLOY_ENV=prod）不启动；在压测环境启动，助手回假的一句', { timeout: 60000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zn-fake-'));
  try {
    const bad = serverProc({ LOADTEST_FAKE_LLM: '1', DEPLOY_ENV: 'prod', DB_FILE: path.join(dir, 'a.db'), PORT: String(await freePort()) });
    assert.equal(await bad.exited, 1);
    assert.match(bad.out.stderr, /助手的设置不对，没有启动：LOADTEST_FAKE_LLM=1（压测用的假模型）只能在压测环境用/);
    const port = await freePort();
    const p = serverProc({ LOADTEST_FAKE_LLM: '1', DEPLOY_ENV: 'loadtest', FAKE_LLM_MS: '10', DB_FILE: path.join(dir, 'b.db'), PORT: String(port), TRUST_PROXY: '1', PROXY_REQUEST_ID: '0', KEEPALIVE_TIMEOUT_MS: '160000' });
    try {
      const base = 'http://127.0.0.1:' + port;
      const end = Date.now() + 30000;
      for (;;) { try { if ((await fetch(base + '/api/ready')).status === 200) break; } catch (e) { /* 还没起来 */ } if (Date.now() > end) assert.fail('没起来：' + p.out.stderr); await new Promise((ok) => setTimeout(ok, 100)); }
      assert.match(p.out.stderr, /压测用的假模型（LOADTEST_FAKE_LLM=1，每句等 10 毫秒）/);
      const h = { 'content-type': 'application/json', 'x-forwarded-for': '203.0.113.30' };
      const u = await (await fetch(base + '/api/users', { method: 'POST', headers: h, body: JSON.stringify({ accept: require('../src/server').TERMS_VERSION }) })).json();
      const r = await fetch(base + '/api/users/' + u.id + '/chat', { method: 'POST', headers: Object.assign({ authorization: 'Bearer ' + u.token }, h), body: JSON.stringify({ message: '你好' }) });
      const text = await r.text();
      assert.equal(r.status, 200, text);
      assert.ok(text.includes('压测用的假回答'), text);
    } finally { p.ch.kill('SIGTERM'); assert.equal(await p.exited, 0, p.out.stderr); }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

// verify-full 只写在连接串里；NODE_TLS_REJECT_UNAUTHORIZED=0 会让 Node 不校验证书（pg 只把 CA 交给 Node），所以应用自己也拒绝。
// Terraform 那边 app_env 不收 NODE_*、PGHOST 一类（modules/zairyu/variables.tf，guards.tftest.hcl 有一条）
test('连数据库：NODE_TLS_REJECT_UNAUTHORIZED=0 时就算写了 verify-full 也不启动；本机的库、PG_ALLOW_INSECURE=1 不受影响', { timeout: 30000 }, async () => {
  const { tlsProblem } = require('../src/store-pg');
  const remote = 'postgres://app:pw@db.example.internal:5432/zairyu?sslmode=verify-full';
  assert.equal(tlsProblem(remote, {}), null);
  assert.match(String(tlsProblem(remote, { NODE_TLS_REJECT_UNAUTHORIZED: '0' })), /NODE_TLS_REJECT_UNAUTHORIZED=0/);
  assert.equal(tlsProblem(remote, { NODE_TLS_REJECT_UNAUTHORIZED: '1' }), null);
  assert.equal(tlsProblem('postgres://app:pw@127.0.0.1:5432/zairyu', { NODE_TLS_REJECT_UNAUTHORIZED: '0' }), null, '本机的库不要求 TLS');
  assert.equal(tlsProblem(remote, { NODE_TLS_REJECT_UNAUTHORIZED: '0', PG_ALLOW_INSECURE: '1' }), null, '本地开发明说不要 TLS 时');
  // 真的 node src/server.js：在连库之前就停下，报出原因（不带连接串）
  const p = serverProc({ DATABASE_URL: remote, NODE_TLS_REJECT_UNAUTHORIZED: '0', PORT: String(await freePort()) });
  const code = await Promise.race([p.exited, new Promise((ok) => setTimeout(() => ok('timeout'), 20000))]);
  if (code === 'timeout') p.ch.kill('SIGKILL');
  assert.notEqual(code, 0, p.out.stderr);
  assert.notEqual(code, 'timeout', p.out.stderr);
  assert.match(p.out.stderr, /NODE_TLS_REJECT_UNAUTHORIZED=0：Node 不再校验数据库的证书/);
  assert.ok(!p.out.stderr.includes(':pw@'), '不打印连接串里的密码');
});
