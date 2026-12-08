// 测试里要用 PostgreSQL 时：有 DATABASE_URL 就用它（npm run test:pg、CI 的服务容器）；没有 DATABASE_URL 但有 PG_TEST_URL 时用 PG_TEST_URL
// （CI 跑 npm test 时：只给这几个 PostgreSQL 的测试用，别的测试照旧是 SQLite）；否则用 tools/pg-dev.js 起一个临时库（本机装了 PostgreSQL 16 时），
// 都不行返回 { url: null, why }，调用方跳过并说明原因。每个测试文件最多起一个临时库，文件跑完（test.after）停掉并删掉。
// 表放在测试自己建的 zt_ 开头的 schema 里（newSchema），用完 dropSchema。
const crypto = require('node:crypto');

let info = null;
async function pgTarget() {
  if (info) return info;
  const given = process.env.DATABASE_URL || process.env.PG_TEST_URL;
  if (given) { info = { url: given, stop() {} }; return info; }
  try {
    const { startCluster } = require('../tools/pg-dev');
    const c = await startCluster({ maxConnections: 60 });
    info = { url: c.url, stop: c.stop };
    // 测试进程中途退出（超时、出错）时也停掉临时库，不留下在跑的 PostgreSQL（stop 是同步的，可以在 exit 里调；调多次也没事）
    process.on('exit', () => c.stop());
  } catch (e) {
    info = { url: null, stop() {}, why: '没有 DATABASE_URL，tools/pg-dev.js 也起不了临时库（' + String(e && e.message ? e.message : e).split('\n')[0].slice(0, 160) + '）' };
  }
  return info;
}
function stopPg() { if (info) { info.stop(); info = null; } }
const newSchema = () => 'zt_' + crypto.randomBytes(8).toString('hex');
async function withClient(url, fn) {
  const pg = require('pg');
  const c = new pg.Client({ connectionString: url });
  await c.connect();
  try { return await fn(c); } finally { await c.end(); }
}
async function dropSchema(url, schema) {
  if (!/^zt_[a-f0-9]+$/.test(schema)) throw new Error('只删测试建的 schema');
  await withClient(url, (c) => c.query('DROP SCHEMA IF EXISTS "' + schema + '" CASCADE'));
}
module.exports = { pgTarget, stopPg, newSchema, withClient, dropSchema };
