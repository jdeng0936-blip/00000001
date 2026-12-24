// 在自己的电脑上试用：npm run local。一条命令起好服务，助手用订阅里的 Claude（src/sub-llm.js），邮件不真的发出去、直接显示在这个终端里。
// 库文件是 zairyu-navi/local.db（不进 git），关掉再开数据还在；npm run local -- --reset 清空重来。只能在这台电脑上打开。
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { subEnv } = require('../src/sub-llm');

const ROOT = path.join(__dirname, '..'), DB = path.join(ROOT, 'local.db'), TOKEN = path.join(ROOT, 'local-admin.token');

// 本机试用的环境变量。在已有的设置上加；库、发信、部署环境这几项固定，不受终端里别的设置影响
function localEnv(env, token, claudeOk) {
  const e = Object.assign({ PORT: '8787', LOG_REQUESTS: '0', REMINDERS_ENABLED: '1', AI_USER_DAILY_USD: '50' }, env,
    { DB_FILE: DB, MAIL_SENDER: 'console', LISTEN_HOST: '127.0.0.1', ADMIN_TOKENS: 'local:' + token });
  for (const k of ['DATABASE_URL', 'DEPLOY_ENV', 'ANTHROPIC_API_KEY', 'LOADTEST_FAKE_LLM', 'APP_URL', 'JOBS_IN_WEB', 'ADMIN_TOKEN']) delete e[k];
  if (claudeOk) e.ASSISTANT_SUBSCRIPTION = '1'; else delete e.ASSISTANT_SUBSCRIPTION;
  return e;
}

// claude 命令能不能用：返回 null（可以）或一句说明
function claudeProblem(run, bin) {
  const r = run(bin, ['auth', 'status'], { encoding: 'utf8', timeout: 20000, env: subEnv(process.env) });
  if (r.error) return r.error.code === 'ENOENT' ? '没有找到 claude 命令。请先安装 Claude Code，再在终端里运行 claude 登录订阅' : 'claude 命令没有运行成功（' + (r.error.code || r.error.message) + '）';
  try {
    const j = JSON.parse(r.stdout);
    if (j.loggedIn && !/api_?key|console/i.test(String(j.authMethod))) return null;
    return j.loggedIn ? 'claude 现在用的是 API key，不是订阅。请在终端里运行 claude，输入 /login，用订阅账号登录' : 'claude 还没有登录。请在终端里运行 claude，用订阅账号登录';
  } catch (e) { return r.status === 0 ? null : 'claude 还没有登录，或版本太旧。请在终端里运行 claude 登录，或运行 claude update'; }
}

function adminToken() {
  try { const t = fs.readFileSync(TOKEN, 'utf8').trim(); if (t.length >= 24) return t; } catch (e) { /* 第一次 */ }
  const t = crypto.randomBytes(24).toString('hex');
  fs.writeFileSync(TOKEN, t + '\n', { mode: 0o600 });
  return t;
}

function main() {
  const [maj, min] = process.versions.node.split('.').map(Number);
  if (maj < 22 || (maj === 22 && min < 12)) { console.error('需要 Node 22.12 以上，现在是 ' + process.versions.node + '。请到 nodejs.org 装新版'); process.exit(1); }
  if (!fs.existsSync(path.join(ROOT, 'node_modules', 'pg'))) { console.error('还没有装依赖，请先运行：npm ci'); process.exit(1); }
  if (process.argv.includes('--reset')) { for (const x of ['', '-wal', '-shm']) fs.rmSync(DB + x, { force: true }); console.log('已清空本机的试用数据'); }
  const token = adminToken(), bad = claudeProblem(spawnSync, process.env.CLAUDE_BIN || 'claude');
  const env = localEnv(process.env, token, !bad), base = 'http://localhost:' + env.PORT;
  console.log(['', '在留导航（本机试用）', '  用户页面：    ' + base, '  管理后台：    ' + base + '/admin.html', '    令牌：      ' + token, '  服务商申请：  ' + base + '/provider-apply.html', '  服务商工作台：' + base + '/provider.html',
    '  助手：        ' + (bad ? '没有打开。' + bad + '，然后重新运行' : '用你的订阅回答（占用订阅额度，不另外收费）'), '  邮件：        不会真的发出，验证码等内容显示在下面', '  停止：        按 Ctrl+C', ''].join('\n'));
  Object.keys(process.env).forEach((k) => { if (!(k in env)) delete process.env[k]; });
  Object.assign(process.env, env);
  require('node:module')._load(path.join(ROOT, 'src', 'server.js'), null, true); // 和 npm start 走同一段启动代码
}

module.exports = { localEnv, claudeProblem };
if (require.main === module) main();
