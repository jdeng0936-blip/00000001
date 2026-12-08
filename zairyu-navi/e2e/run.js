// npm run e2e：自己起一个服务器（空闲端口、临时目录里的新数据库；设了 DATABASE_URL 时是 PostgreSQL 里的临时 schema），跑 e2e/browser.js，跑完关掉。
// 在 PostgreSQL 上跑：npm run e2e:pg（tools/pg-dev.js 起一个临时库），或自己设好 DATABASE_URL 再 npm run e2e。
// 网页端的行为（账号、保存、同意、草稿卡片、服务商工作台）只有这里在检查，`npm test` 不跑它；发布前两个都要跑。
// 需要 playwright：全局装了的话用 PLAYWRIGHT_PATH 指过去，例如 PLAYWRIGHT_PATH=/opt/node-tools/node_modules/playwright npm run e2e
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { createApp } = require('../src/server');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zairyu-e2e-'));
const adminToken = process.env.ADMIN_TOKEN || 'e2e-admin';
// 有名字的管理员令牌：审核入驻申请那一步用它，核对记录里的核对人是 e2e
const reviewerToken = 'e2e-reviewer-token-0123456789';
// appUrl：提醒邮件里的链接指向这个临时服务器（端口在 listen 之后才知道，所以传函数）
// allowDirectProvider：前面几步用管理员直接入驻的服务商（只有测试里开）；forms、allowDirectConfirm：打开文书准备，直接入驻的行政书士也能确认（只有测试里开）；notify：新咨询通知不延迟，跑一轮就排
// E2E_DB（SQLite 的库文件）或 E2E_PG_SCHEMA（PostgreSQL 的临时 schema）：browser.js 绕过接口直接改库的两处用（模拟别的设备改过文书准备；把刚找回的登录改成 25 小时前的，模拟过了冷静期，服务器的时钟不动，提醒的“今天”才对得上）
// 库：没设 DATABASE_URL 用临时目录里的 SQLite 文件；设了就用 PostgreSQL，表放在一个新建的临时 schema（zt_ 开头，跑完删掉；不碰 public 里的数据）
const crypto = require('node:crypto');
const { createStore } = require('../src/store');
const pgSchema = process.env.DATABASE_URL ? 'zt_' + crypto.randomBytes(10).toString('hex') : null;
const store = pgSchema ? createStore(null, { backend: 'pg', schema: pgSchema }) : createStore(path.join(dir, 'e2e.db'), { backend: 'sqlite' });
const dropPgSchema = async () => {
  if (!pgSchema) return;
  const pg = require('pg');
  const c = new pg.Client({ connectionString: process.env.DATABASE_URL });
  try { await c.connect(); await c.query('DROP SCHEMA IF EXISTS "' + pgSchema + '" CASCADE'); } catch (e) { console.error('删临时 schema 没成功：' + String(e && e.code ? e.code : '')); } finally { await c.end().catch(() => {}); }
};
const app = createApp({ store, adminToken, adminTokens: { e2e: reviewerToken }, allowDirectProvider: true, forms: true, allowDirectConfirm: true, notify: { delayMin: 0, intervalMin: 1 }, appUrl: () => 'http://127.0.0.1:' + app.server.address().port });
const finish = async (code) => {
  app.server.close(); app.server.closeAllConnections();
  try { await app.store.close(); } catch (e) { /* 已经关了 */ }
  await dropPgSchema();
  fs.rmSync(dir, { recursive: true, force: true });
  process.exit(code);
};
// 资料缺口（kb_gaps）：e2e 的服务器没有接模型，先经 store 记一条“今天、A 类、提到 4-9”，管理后台那一步读它（真的对话路径在 test/server-kbgap.test.js）
// store 的方法返回 Promise：两笔都记好以后再起服务器
const seed = async () => {
  await app.store.bumpKbGap(new Date(Date.now() + 9 * 3600 * 1000).toISOString().slice(0, 10), 'A', '4-9');
  // 助手的用量（ai_usage）：同样先经 store 记一笔（今天、claude-sonnet-5-5、1 句、0.0123 美元），管理后台“AI 花费”那一步读它（真的对话路径在 test/phase0.test.js）
  await app.store.recordAiUsage(null, new Date(Date.now() + 9 * 3600 * 1000).toISOString().slice(0, 10), 'claude-sonnet-5-5', { requests: 2, input_tokens: 3000, output_tokens: 200, cache_creation_input_tokens: 0, cache_read_input_tokens: 20000 }, 12300);
};
seed().then(() => app.server.listen(0, '127.0.0.1', () => {
  const base = 'http://127.0.0.1:' + app.server.address().port;
  console.log('端到端：服务器在 ' + base + '，数据库' + (pgSchema ? '是 PostgreSQL（临时 schema ' + pgSchema + '）' : '在 ' + dir));
  const child = spawn(process.execPath, [path.join(__dirname, 'browser.js')], { stdio: 'inherit', env: Object.assign({}, process.env, { BASE: base, ADMIN_TOKEN: adminToken, E2E_REVIEWER_TOKEN: reviewerToken }, pgSchema ? { E2E_PG_SCHEMA: pgSchema } : { E2E_DB: path.join(dir, 'e2e.db') }) });
  child.on('error', (e) => { console.error('端到端没有跑起来：', e.message); finish(1); });
  child.on('exit', (code) => finish(code == null ? 1 : code));
}), (e) => { console.error('端到端没有跑起来：', e.message); finish(1); });
