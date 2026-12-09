// store 改成异步接口（第 1a 阶段第 ② 项）：接口全部返回 Promise、调用方不持有事务、事务回调保持同步、两个重叠的请求不会在同一个事务里交错，
// 以及扫源码的检查（tx 回调里没有 await、store.js 以外不开事务、调用方的 store 调用都 await 了）和 SQLite 专用写法清单的条数。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createStore, storeKind } = require('../src/store');
// 下面两条只对 SQLite 成立（事务回调必须同步、事务开着时没有别的调用）：PostgreSQL 的事务在自己的连接上，回调可以 await，
// 别的请求同时走别的连接（npm run test:pg 时跳过；PG 上并发时的上限和锁见 test/store-parity.test.js）
const SQLITE_ONLY = storeKind(':memory:', {}, process.env) === 'pg' ? '只适用于 SQLite：事务回调必须同步、事务开着时没有别的调用（PostgreSQL 的事务在自己的连接上，规则见 src/store-pg.js 开头）' : false;
const { createApp, TERMS_VERSION: V } = require('../src/server');
const { EVENTS_MAX } = require('../src/validate');

const ROOT = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8');
// 目录下（含子目录）的 .js 文件，路径相对项目根目录。src/store/ 下按业务分的块也在里面，新加的文件自动扫到
const jsIn = (dir) => fs.readdirSync(path.join(ROOT, dir), { recursive: true }).map((f) => String(f).split(path.sep).join('/')).filter((f) => f.endsWith('.js') && !f.split('/').includes('node_modules')).sort().map((f) => dir + '/' + f);
// SQLite 版的 store：入口 src/store.js 加 src/store/sqlite/ 下的每一块（事务回调必须同步的规则管的就是这些文件）
const SQLITE_STORE = ['src/store.js', ...jsIn('src/store/sqlite')];
// PostgreSQL 版的 store：入口 src/store-pg.js 加 src/store/pg/ 下的每一块（事务在连接池的一个连接上，回调可以 await）
const PG_STORE = ['src/store-pg.js', ...jsIn('src/store/pg')];
const SYNC = new Set(['rateKey', 'configureListing', 'schemaNames']);

test('store 的接口全部返回 Promise（出错也是被拒绝的 Promise，不同步抛出）；tx 不对外；同步的只有 rateKey、configureListing、schemaNames', async () => {
  const st = createStore(':memory:');
  assert.ok(!('tx' in st), 'tx 不对外');
  assert.ok(!('_testTx' in st), '测试用的入口默认没有');
  const fns = Object.keys(st).filter((k) => typeof st[k] === 'function');
  assert.ok(fns.length > 150, '方法数：' + fns.length);
  for (const k of fns) {
    if (SYNC.has(k) || k === 'close') continue;
    let r;
    // 参数随便给（大多数会出错）：要的是“返回的是 Promise”，而不是同步抛出
    try { r = st[k]('x-' + k, 'y', 'z'); } catch (e) { assert.fail('store.' + k + ' 同步抛出了：' + e.message); }
    assert.ok(r && typeof r.then === 'function', 'store.' + k + ' 没有返回 Promise');
    await r.catch(() => {});
  }
  assert.equal(typeof st.rateKey('a', 'b'), 'string');
  assert.ok(Array.isArray(st.schemaNames()));
  const c = st.close();
  assert.ok(c && typeof c.then === 'function'); await c;
});

test('事务回调必须同步：回调是 async（里面有 await）时拒绝并回滚，await 之前写的也不留下', { skip: SQLITE_ONLY }, async () => {
  const st = createStore(':memory:', { testTx: true });
  const u = await st.createUser('v');
  const never = new Promise(() => {}); // 永远不结束：回调 await 之后的部分不会再跑
  await assert.rejects(st._testTx(async (s) => { s.addEvent(u.id, { type: 'move', date: '2026-01-01' }); await never; }), /事务回调不能是异步的/);
  assert.equal(await st.countEvents(u.id), 0, 'await 之前的写入回滚了');
  // 不是 async 函数、但返回了 Promise 的回调同样拒绝
  await assert.rejects(st._testTx((s) => { s.addEvent(u.id, { type: 'move', date: '2026-01-02' }); return Promise.resolve(1); }), /事务回调不能是异步的/);
  assert.equal(await st.countEvents(u.id), 0);
  // 同步的回调照常提交
  assert.equal(await st._testTx((s) => { s.addEvent(u.id, { type: 'move', date: '2026-01-03' }); return 7; }), 7);
  assert.equal(await st.countEvents(u.id), 1);
  // 事务回调里调用对外的接口：直接抛错、回滚（回调里本来就不能 await）
  await assert.rejects(st._testTx((s) => { s.addEvent(u.id, { type: 'move', date: '2026-01-04' }); st.countEvents(u.id); }), /事务回调里不能调用对外的接口/);
  assert.equal(await st.countEvents(u.id), 1);
  // 有名字的方法收的回调（生成邮件）也一样：回调里碰 store 就整个不写
  const a = { category: 'gyosei', name: '示例事务所', address: '大阪市', feeModel: 'fixed_listing', email: 'apply@example.com', termsVersion: 'v' };
  await assert.rejects(st.submitApplication(a, () => { st.getUser(u.id); return { subject: 's', body: 'b' }; }), /事务回调里不能调用对外的接口/);
  assert.equal((await st.listApplications()).length, 0, '申请没有写进去');
  assert.equal((await st.listOutbox()).length, 0, '邮件也没有排');
  const ok = await st.submitApplication(a, (ref) => ({ subject: '已收到 ' + ref, body: 'b' }));
  assert.match(ok.ref, /^A/);
  assert.deepEqual(await st.submitApplication(a, () => ({ subject: 's', body: 'b' })), { conflict: 'open' }, '事务里再查一次：同一个邮箱已经有一份在审核');
  await st.close();
});

// 这条证明“两个重叠的请求不会在同一个事务里交错”：所有请求都只能经对外的接口碰库（每次调用记一笔 call），
// 而事务从 begin 到 commit 之间一次 call 都不会有（回调是同步的，JS 在这段时间里不会去跑别的请求）。
test('两个重叠的请求不会在同一个事务里交错：并发的请求下，每个事务从开始到提交之间没有别的接口调用；先数再写的上限不被并发突破', { skip: SQLITE_ONLY }, async () => {
  const trace = [];
  const store = createStore(':memory:', { trace: (ev, k) => trace.push(k ? ev + ':' + k : ev) });
  const app = createApp({ store, now: '2026-12-07T03:00:00Z', emailLimits: { reqEmail: [{ max: 1000, windowMs: 3600000 }], reqEmailAll: [{ max: 1000, windowMs: 3600000 }], reqIp: [{ max: 1000, windowMs: 3600000 }] } });
  await new Promise((ok) => app.server.listen(0, '127.0.0.1', ok));
  const base = 'http://127.0.0.1:' + app.server.address().port;
  const call = async (method, p, body, token) => {
    const r = await fetch(base + p, { method, headers: Object.assign(body ? { 'content-type': 'application/json' } : {}, token ? { authorization: 'Bearer ' + token } : {}), body: body ? JSON.stringify(body) : undefined });
    const text = await r.text();
    return { status: r.status, body: text ? JSON.parse(text) : null };
  };
  try {
    const u = (await call('POST', '/api/users', { accept: V })).body;
    assert.equal((await call('PATCH', `/api/users/${u.id}/profile`, { status: 'work', entry: '2020-04-01', addr: '2020-04-03', arrive: '2020-04-01', ins: false, age: true, city: 'osaka-shi', jumin: 'normal' }, u.token)).status, 200);
    // 事件只剩一个空位
    for (let i = 0; i < EVENTS_MAX - 1; i++) await store.addEvent(u.id, { type: 'move', date: '2026-01-01' });
    trace.length = 0;
    // 同时发：找回账号的验证码（验证码和邮件一个事务）、补记缴费（一个事务写好几期）、记考试成绩并改我的情况（一个事务）、
    // 新事件（只剩一个空位）、清空和读取，各几次，全部重叠
    const reqs = [];
    for (let i = 0; i < 12; i++) reqs.push(call('POST', '/api/auth/recover', { email: 'nobody' + i + '@example.com' }).then((r) => ['recover', r.status]));
    for (let i = 0; i < 6; i++) reqs.push(call('POST', `/api/users/${u.id}/events`, { type: 'move', date: '2026-02-0' + (i + 1) }, u.token).then((r) => ['event', r.status]));
    for (const kind of ['pension', 'health']) reqs.push(call('POST', `/api/users/${u.id}/ledger/backfill`, { kind, from: '2026-01', to: '2026-06', via: 'self', onTime: 'yes', confirm: true }, u.token).then((r) => ['backfill', r.status]));
    for (const level of ['N3', 'N2']) reqs.push(call('POST', `/api/users/${u.id}/exam-results`, { examId: 'jlpt', level, passed: 'yes', takenOn: '2026-07-05', apply: true, allowDowngrade: true }, u.token).then((r) => ['exam', r.status]));
    for (let i = 0; i < 6; i++) reqs.push(call('GET', `/api/users/${u.id}/plan`, null, u.token).then((r) => ['plan', r.status]));
    const got = await Promise.all(reqs);
    const by = (k) => got.filter((g) => g[0] === k).map((g) => g[1]);
    assert.ok(by('recover').every((x) => x === 202), JSON.stringify(by('recover')));
    assert.deepEqual(by('event').sort(), [201, 409, 409, 409, 409, 409], '只剩一个空位：同时来的六个只进一个');
    assert.equal(await store.countEvents(u.id), EVENTS_MAX);
    assert.ok(by('backfill').every((x) => x === 200), JSON.stringify(by('backfill')));
    assert.ok(by('exam').every((x) => x === 201), JSON.stringify(by('exam')));
    assert.ok(by('plan').every((x) => x === 200));
    // 事务的记录：begin 之后紧接着就是 commit 或 rollback，中间没有任何一次接口调用；不会两个 begin 连着
    let open = false, txs = 0;
    for (const ev of trace) {
      if (ev === 'begin') { assert.ok(!open, '事务里又开了一个事务'); open = true; txs++; continue; }
      if (ev === 'commit' || ev === 'rollback') { assert.ok(open, ev + ' 之前没有 begin'); open = false; continue; }
      assert.ok(!open, '事务开着的时候有别的接口调用：' + ev);
    }
    assert.ok(!open);
    assert.ok(txs >= 12 + 2 + 2, '这些请求确实开了事务：' + txs);
    assert.ok(trace.filter((e) => e.startsWith('call:')).length > 100, '请求确实交替着在调接口');
  } finally { app.server.close(); await store.close(); }
});

// ---- 扫源码的检查 ----
// 找出 tx( 的每一次调用，按括号配对取出参数的原文（跳过字符串、模板字符串、注释），返回 [{ file, line, arg }]
function txCalls(file, text) {
  const out = [];
  const re = /\btx\(/g;
  let m;
  while ((m = re.exec(text))) {
    const before = text.slice(Math.max(0, m.index - 12), m.index);
    // 定义 tx(fn) { … } 本身不算
    if (/^\s*$/.test(text.slice(text.lastIndexOf('\n', m.index) + 1, m.index)) && /^tx\(fn\)\s*\{/.test(text.slice(m.index))) continue;
    if (/[\w$]$/.test(before)) continue;
    let i = m.index + 3, depth = 1;
    const start = i;
    while (i < text.length && depth > 0) {
      const c = text[i];
      if (c === "'" || c === '"' || c === '`') { const q = c; i++; while (i < text.length && text[i] !== q) { if (text[i] === '\\') i++; i++; } i++; continue; }
      if (c === '/' && text[i + 1] === '/') { while (i < text.length && text[i] !== '\n') i++; continue; }
      if (c === '/' && text[i + 1] === '*') { i = text.indexOf('*/', i + 2) + 2; continue; }
      if (c === '(') depth++;
      if (c === ')') depth--;
      i++;
    }
    out.push({ file, line: text.slice(0, m.index).split('\n').length, arg: text.slice(start, i - 1) });
  }
  return out;
}
const badTx = (c) => /^\s*async\b/.test(c.arg) || /\bawait\b/.test(c.arg);

test('扫源码：检查本身能抓到 tx 回调里的 await（自测）', () => {
  const sample = "x.tx(() => { a(); });\nthis.tx(async () => { await b(); });\nstore.tx(() => { const s = ')'; return c(await d()); });\nfoo.ntx(() => { await e(); });";
  const calls = txCalls('sample.js', sample);
  assert.equal(calls.length, 3, '找到三次 tx(（ntx 不算）');
  assert.deepEqual(calls.map(badTx), [false, true, true]);
});

test('扫源码：SQLite 版的 store（src/store.js 和 src/store/sqlite/*.js）里每个 tx 回调都没有 await、不是 async；store 以外没有人开事务（不调 tx、不写 BEGIN）', () => {
  assert.ok(SQLITE_STORE.length >= 13, 'SQLite 版的文件：' + SQLITE_STORE.join(' '));
  assert.deepEqual(PG_STORE.map((f) => f.replace(/^src\/store\/pg\//, '')).slice(1), SQLITE_STORE.map((f) => f.replace(/^src\/store\/sqlite\//, '')).slice(1), '两种存储按业务分的文件一一对应');
  const calls = SQLITE_STORE.flatMap((f) => txCalls(f, read(f)));
  assert.ok(calls.length >= 25, 'SQLite 版 store 里的事务：' + calls.length);
  assert.ok(new Set(calls.map((c) => c.file)).size >= 8, '事务分在好几个块里：' + [...new Set(calls.map((c) => c.file))].join(' '));
  const bad = calls.filter(badTx).map((c) => c.file + ':' + c.line);
  assert.deepEqual(bad, [], '事务回调里有 await 或是 async：' + bad.join('、'));
  // 调用方：src、tools、eval、e2e、test 里都不调 .tx(（test 里另开连接模拟“别的进程占着库”时写 BEGIN EXCLUSIVE，不算）
  // tools/sqlite-constructs.js 只是在清单里写着 BEGIN 这几个字（找 SQLite 专用写法用）
  // src/store-pg.js 和 src/store/pg/*.js 是 PostgreSQL 版的 store（事务在连接池的一个连接上，回调可以 await，规则见 src/store-pg.js 开头），src/pg/migrate.js 是它的迁移
  // tools/migrate-sqlite-to-pg.js 是换库那一次的搬库工具：停掉应用以后在一个 PostgreSQL 事务里整库搬（不经过 store、和请求无关）
  // tools/gen-dataset.js、tools/pg-scale.js 是压测的工具：直接连压测用的库（一批一批灌合成数据、EXPLAIN ANALYZE 的写语句在 BEGIN … ROLLBACK 里），不经过 store
  const files = ['src', 'tools', 'eval', 'e2e', 'test'].flatMap(jsIn).filter((f) => ![...SQLITE_STORE, ...PG_STORE, 'src/pg/migrate.js', 'test/store-async.test.js', 'tools/sqlite-constructs.js', 'tools/migrate-sqlite-to-pg.js', 'tools/gen-dataset.js', 'tools/pg-scale.js'].includes(f));
  assert.ok(files.includes('src/server.js') && files.includes('src/store-common.js') && files.includes('test/api.test.js'), '扫的文件里有调用方');
  for (const f of files) {
    const t = read(f);
    assert.ok(!/\.tx\(/.test(t), f + ' 里还在调 .tx(（事务要放进 store 里有名字的方法，src/store/sqlite/ 和 src/store/pg/ 下同一块的文件）');
    if (!f.startsWith('test/')) assert.ok(!/\bBEGIN\b/.test(t.replace(/^\s*\/\/.*$/gm, '')), f + ' 里自己开了事务');
  }
});

test('扫源码：src、tools、eval、e2e 里调用 store 的方法都 await 了（或直接 return、作为箭头函数的结果）', () => {
  const st = createStore(':memory:');
  const names = Object.keys(st).filter((k) => typeof st[k] === 'function' && !SYNC.has(k));
  st.close();
  const re = new RegExp('\\b((?:[\\w$]+\\.)*store)\\.(' + names.join('|') + ')\\(', 'g');
  const bad = [];
  for (const f of ['src', 'tools', 'eval', 'e2e'].flatMap(jsIn).filter((x) => !SQLITE_STORE.includes(x))) {
    const t = read(f);
    for (const m of t.matchAll(re)) {
      const before = t.slice(Math.max(0, m.index - 12), m.index);
      const lineStart = t.lastIndexOf('\n', m.index) + 1;
      if (/^\s*\/\//.test(t.slice(lineStart, m.index))) continue; // 注释
      if (!/(await\s*\(?|return\s+|=>\s*)$/.test(before)) bad.push(f + ':' + t.slice(0, m.index).split('\n').length + ' ' + m[0]);
    }
  }
  assert.deepEqual(bad, [], '没有 await 的 store 调用：\n' + bad.join('\n'));
});

test('SQLite 专用写法的清单（src/store.js 开头、docs/TODO.md 第 20 条）和代码里的位置逐条一致；扫的是 SQLite 版的全部文件', () => {
  const { scan, files, KINDS, comment, markdown } = require('../tools/sqlite-constructs');
  assert.deepEqual(files().filter((f) => f.startsWith('src/')), SQLITE_STORE, '清单扫的就是 SQLite 版 store 的全部文件（入口和每一块）');
  const rows = scan().filter((r) => r.refs.length);
  const head = read('src/store.js').split('SQLITE-LIST-BEGIN')[1].split('SQLITE-LIST-END')[0];
  const todo = read('docs/TODO.md');
  // 从清单的文字里按种类取出写着的“文件:行”（不是拿扫出来的去清单里找子串：billing.js:20 会被 billing.js:207 冒充，多写的也查不出来）
  const ref = /(?:src|tools)\/[\w./-]+\.js:\d+/g;
  const parse = (lines, startRe) => {
    const got = new Map(); let cur = null;
    for (const line of lines) {
      const m = startRe.exec(line);
      if (m) { cur = KINDS.find((k) => k[0] === m[1]); assert.ok(cur, '清单里有不认识的种类：' + m[1]); got.set(cur[0], { n: +m[2], refs: [] }); }
      else if (!/^\/\/ {5}/.test(line)) cur = null; // 注释清单的续行以“//     ”开头
      if (cur) got.get(cur[0]).refs.push(...(line.split(/改法：/)[0].match(ref) || []));
    }
    return got;
  };
  const inHead = parse(head.split('\n'), /^\/\/ - (.+?)（(\d+) 处）：/);
  const todoLines = todo.split('SQLite 专用写法（`node tools/sqlite-constructs.js` 生成')[1].split('\n').slice(1);
  const inTodo = parse(todoLines.slice(0, todoLines.findIndex((l) => !/^\s+- \*\*/.test(l))), /^\s+- \*\*(.+?)\*\*（(\d+) 处）：/);
  for (const [where, got, fix] of [['src/store.js 开头的清单', inHead, '运行 node tools/sqlite-constructs.js --write'], ['docs/TODO.md 第 20 条', inTodo, '运行 node tools/sqlite-constructs.js 贴进去']]) {
    assert.deepEqual([...got.keys()], rows.map((r) => r.name), where + '的种类和代码里扫出来的不一样（' + fix + '）');
    for (const r of rows) {
      const g = got.get(r.name);
      assert.equal(g.n, r.refs.length, where + '里 ' + r.name + ' 应为 ' + r.refs.length + ' 处（' + fix + '）');
      assert.deepEqual(g.refs, [...new Set(r.refs)], where + '里 ' + r.name + ' 的位置和代码里扫出来的不一样（行号过时了，或者多写、少写了：' + fix + '）');
    }
  }
  // 整段文字也和工具生成的一字不差
  assert.equal(head, '\n' + comment(scan()) + '\n// ', 'src/store.js 开头的清单不是工具生成的样子（运行 node tools/sqlite-constructs.js --write）');
  for (const line of markdown(scan()).split('\n')) assert.ok(todo.includes('      ' + line + '\n'), 'docs/TODO.md 第 20 条里没有这一行：' + line.slice(0, 60) + '…（运行 node tools/sqlite-constructs.js 贴进去）');
  // 每个位置那一行确实是那种写法（工具本身的核对）
  for (const r of rows) for (const x of new Set(r.refs)) {
    const [f, n] = x.split(':');
    const line = read(f).split('\n')[+n - 1];
    const kind = KINDS.find((k) => k[0] === r.name);
    assert.ok(line != null && new RegExp(kind[1].source).test(line), x + ' 这一行不是 ' + r.name);
  }
});
