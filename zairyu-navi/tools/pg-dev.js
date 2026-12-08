// 本地起一个用完就删的 PostgreSQL（开发和测试用；正式环境用托管 PG，见 README“数据库”）。
// 用法：
//   npm run pg:dev                          起一个临时库，打印 DATABASE_URL，按 Ctrl+C 停掉并删掉
//   npm run test:pg [-- 测试文件…]           起临时库，用 PostgreSQL 跑测试（默认 test/*.test.js），跑完停掉并删掉；退出码是测试的
//   node tools/pg-dev.js run -- 命令…        起临时库，带着 DATABASE_URL 跑一个命令（例如 npm start、npm run e2e），命令结束后停掉并删掉
// 已经设了 DATABASE_URL（例如 CI 里的 PostgreSQL 服务容器）时不起新库，直接用它；test 跑之前和跑完都删掉测试建的 zt_ 开头的 schema。
//
// 临时库：PostgreSQL 16 的 initdb 和 pg_ctl（PG_BIN，默认 /usr/lib/postgresql/16/bin，没有就找 PATH 上的），放在系统临时目录下的新目录里，
// 只听 127.0.0.1 的一个空闲端口，本机免密码（trust），unix socket 也放在这个目录里。不碰系统里已有的库。
// 以 root 运行时，initdb 和 pg_ctl 用 postgres 这个系统用户跑（PostgreSQL 不让 root 起服务）。
const fs = require('node:fs');
const os = require('node:os');
const net = require('node:net');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..');

function pgBin(env) {
  env = env || process.env;
  const cands = [env.PG_BIN, '/usr/lib/postgresql/16/bin'].filter(Boolean);
  for (const d of cands) if (fs.existsSync(path.join(d, 'initdb'))) return d;
  const w = spawnSync('sh', ['-c', 'command -v initdb'], { encoding: 'utf8' });
  if (w.status === 0 && w.stdout.trim()) return path.dirname(w.stdout.trim());
  return null;
}
const freePort = () => new Promise((ok, no) => { const s = net.createServer(); s.unref(); s.on('error', no); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => ok(p)); }); });
const isRoot = () => typeof process.getuid === 'function' && process.getuid() === 0;
const shq = (s) => "'" + String(s).replace(/'/g, "'\\''") + "'";
// 以 postgres 用户（root 时）或当前用户跑一个程序
function runAs(bin, args) {
  const r = isRoot()
    ? spawnSync('su', ['postgres', '-s', '/bin/sh', '-c', [bin, ...args].map(shq).join(' ')], { encoding: 'utf8' })
    : spawnSync(bin, args, { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(path.basename(bin) + ' 失败：' + String((r.stderr || '') + (r.stdout || '') || r.error || '').trim().slice(-500));
  return r.stdout;
}

// 临时库的 max_connections：默认 100，和 PostgreSQL 的默认值、CI 的服务容器（postgres 镜像）一样，
// 本机的 npm run test:pg 连接用多了（例如测试开了 store 不关）在这里就会报 too many clients，不会等到 CI 才发现。PG_DEV_MAX_CONNECTIONS 可以改
function maxConnectionsOf(env) {
  const v = env.PG_DEV_MAX_CONNECTIONS;
  if (v == null || v === '') return 100;
  const n = Number(v);
  if (!Number.isInteger(n) || n < 20 || n > 2000) throw new Error('PG_DEV_MAX_CONNECTIONS 须是 20 到 2000 的整数');
  return n;
}

// 起一个临时库。返回 { url, dir, port, stop() }（stop 停掉并删掉目录，可以调多次）
async function startCluster(o) {
  o = o || {};
  const bin = pgBin(o.env);
  if (!bin) throw new Error('找不到 PostgreSQL（initdb）：装 PostgreSQL 16，或用 PG_BIN 指到它的 bin 目录，或直接设 DATABASE_URL');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zn-pg-'));
  fs.chmodSync(dir, 0o700);
  if (isRoot()) spawnSync('chown', ['postgres:postgres', dir]);
  const data = path.join(dir, 'data'), port = await freePort();
  let started = false;
  const stop = () => {
    if (started) { try { runAs(path.join(bin, 'pg_ctl'), ['-D', data, '-m', 'immediate', '-w', 'stop']); } catch (e) { /* 已经停了 */ } started = false; }
    fs.rmSync(dir, { recursive: true, force: true });
  };
  try {
    runAs(path.join(bin, 'initdb'), ['-D', data, '-U', 'postgres', '--auth=trust', '--encoding=UTF8', '--locale=C.UTF-8', '-N']);
    // 临时库不要持久化的保证，关掉 fsync 快一些
    fs.appendFileSync(path.join(data, 'postgresql.conf'), [
      '', '# tools/pg-dev.js', "listen_addresses = '127.0.0.1'", 'port = ' + port, "unix_socket_directories = '" + dir + "'",
      'max_connections = ' + (o.maxConnections || maxConnectionsOf(process.env)), 'shared_buffers = 64MB', 'fsync = off', 'synchronous_commit = off', 'full_page_writes = off', "timezone = 'UTC'", ''
    ].join('\n'));
    runAs(path.join(bin, 'pg_ctl'), ['-D', data, '-l', path.join(dir, 'server.log'), '-w', '-t', '60', 'start']);
    started = true;
    const base = 'postgres://postgres@127.0.0.1:' + port + '/';
    // 建一个专用的库（不用默认的 postgres 库）
    const pg = require('pg');
    const c = new pg.Client({ connectionString: base + 'postgres' });
    await c.connect();
    try { await c.query('CREATE DATABASE zairyu'); } finally { await c.end(); }
    return { url: base + 'zairyu', dir, port, stop };
  } catch (e) { stop(); throw e; }
}

// 删掉测试建的 schema（PG_TEST_SCHEMAS=1 时每个库一个，名字以 zt_ 开头）
async function dropTestSchemas(url) {
  const pg = require('pg');
  const c = new pg.Client({ connectionString: url });
  await c.connect();
  try {
    const rows = (await c.query("SELECT nspname FROM pg_namespace WHERE nspname LIKE 'zt\\_%'")).rows;
    for (const r of rows) if (/^zt_[a-f0-9]+$/.test(r.nspname)) await c.query('DROP SCHEMA "' + r.nspname + '" CASCADE');
    return rows.length;
  } finally { await c.end(); }
}

// 有 DATABASE_URL 就用它，否则起一个临时库
async function useOrStart() {
  if (process.env.DATABASE_URL) return { url: process.env.DATABASE_URL, stop() {}, external: true };
  return startCluster();
}

function runChild(cmd, args, env) {
  return new Promise((ok) => {
    const ch = spawn(cmd, args, { stdio: 'inherit', env, cwd: ROOT });
    const fwd = (sig) => { try { ch.kill(sig); } catch (e) { /* 已经退出 */ } };
    process.on('SIGINT', fwd); process.on('SIGTERM', fwd);
    ch.on('exit', (code, sig) => { process.off('SIGINT', fwd); process.off('SIGTERM', fwd); ok(code == null ? (sig ? 1 : 0) : code); });
  });
}

module.exports = { startCluster, dropTestSchemas, pgBin, maxConnectionsOf };

if (require.main === module) {
  const { redactUrl } = require('../src/store-pg');
  const [mode, ...rest] = process.argv.slice(2);
  (async () => {
    let db;
    try { db = await useOrStart(); } catch (e) { console.error('起不了 PostgreSQL：' + e.message); process.exit(1); }
    const cleanup = () => { try { db.stop(); } catch (e) { /* 已经停了 */ } };
    process.on('exit', cleanup);
    const env = Object.assign({}, process.env, { DATABASE_URL: db.url });
    if (mode === 'test') {
      const files = rest.filter((x) => x !== '--');
      if (db.external) await dropTestSchemas(db.url);
      const testFiles = files.length ? files : fs.readdirSync(path.join(ROOT, 'test')).filter((f) => f.endsWith('.test.js')).sort().map((f) => path.join('test', f));
      console.error('用 PostgreSQL 跑测试：' + redactUrl(db.url) + (db.external ? '（DATABASE_URL）' : '（临时库）'));
      // 和 npm test 一样的 node --test（不加 --test-force-exit：哪条用例没关服务器或连接池、让进程退不出去，要在这里暴露出来）。
      // PG_TEST_SCHEMAS=1：每个 createStore 用自己的 zt_ schema（见 src/store.js 的 createStore）
      const code = await runChild(process.execPath, ['--test', ...testFiles], Object.assign(env, { PG_TEST_SCHEMAS: '1', PG_POOL_MAX: env.PG_POOL_MAX || '4' }));
      if (db.external) { try { await dropTestSchemas(db.url); } catch (e) { /* 库已经不在了 */ } }
      cleanup(); process.exit(code);
    } else if (mode === 'run') {
      const cmd = rest[0] === '--' ? rest.slice(1) : rest;
      if (!cmd.length) { console.error('用法：node tools/pg-dev.js run -- 命令…'); cleanup(); process.exit(2); }
      console.error('DATABASE_URL=' + redactUrl(db.url));
      const code = await runChild(cmd[0], cmd.slice(1), env);
      cleanup(); process.exit(code);
    } else if (!mode) {
      if (db.external) { console.log('已经设了 DATABASE_URL，不另起：' + redactUrl(db.url)); process.exit(0); }
      console.log('临时的 PostgreSQL 已经起好（目录 ' + db.dir + '），按 Ctrl+C 停掉并删掉：');
      console.log('DATABASE_URL=' + db.url);
      const done = () => { cleanup(); process.exit(0); };
      process.on('SIGINT', done); process.on('SIGTERM', done);
      setInterval(() => {}, 1 << 30);
    } else { console.error('用法见 tools/pg-dev.js 开头'); cleanup(); process.exit(2); }
  })();
}
