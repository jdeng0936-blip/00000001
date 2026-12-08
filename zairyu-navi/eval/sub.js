// 不用 API、由订阅里的 Claude 代替模型跑题集时用的辅助脚本（近似结果，不能代替 npm run eval）。
// 用法：
//   node eval/sub.js setup <目录>                 写出 system.txt（和 npm run eval 同样的测试用户、同样的“今天”）和 tools.json
//   node eval/sub.js tool <目录> <题号> <工具名> '<JSON 参数>'
//                                                 用这道题自己的库执行一次工具，打印工具结果（和真实跑题时模型看到的一样）
// 每道题一个库文件（<目录>/<题号>.db），题与题之间互不影响。
// 默认按“文书准备”打开时（FORMS_ENABLED=0 按关着时）的提示词和工具（setup 和 tool 都要带上同样的设置）。
const fs = require('node:fs');
const path = require('node:path');
const { createStore } = require('../src/store');
const { engineFor } = require('../src/state');
const { toolDefsFor, systemPrompt, execTool, prepareWrite, WRITE_TOOLS, THIRD_PARTY_TOOLS } = require('../src/assistant');
const FORMS = process.env.FORMS_ENABLED !== '0';

const set = JSON.parse(fs.readFileSync(path.join(__dirname, 'questions.json'), 'utf8'));
const NOW = set.version;
const PROFILE = { status: 'work', entry: '2026-11-18', addr: '2026-11-20', exp: '2027-11-20', ins: true };

async function open(dir, qid) {
  if (!/^[A-Za-z0-9_-]+$/.test(qid)) throw new Error('题号不对：' + qid);
  // 每道题一个本地的 SQLite 文件（设了 DATABASE_URL 也一样：题目的临时数据不写进 PostgreSQL）
  const store = createStore(path.join(dir, qid + '.db'), { backend: 'sqlite' });
  const idFile = path.join(dir, qid + '.id');
  let user = fs.existsSync(idFile) ? await store.getUser(fs.readFileSync(idFile, 'utf8').trim()) : null;
  if (!user) {
    user = await store.createUser();
    Object.assign(user.profile, PROFILE);
    await store.saveUser(user, 'eval.setup');
    fs.writeFileSync(idFile, user.id);
  }
  return { store, user };
}

const [cmd, dir, ...rest] = process.argv.slice(2);
if (!cmd || !dir) { console.error('用法见文件开头的说明'); process.exit(2); }
fs.mkdirSync(dir, { recursive: true });
if (cmd === 'setup') {
  (async () => {
    const store = createStore(); const user = await store.createUser(); Object.assign(user.profile, PROFILE);
    const eng = await engineFor(store, user, NOW);
    fs.writeFileSync(path.join(dir, 'system.txt'), systemPrompt(eng, NOW, { forms: FORMS }));
    fs.writeFileSync(path.join(dir, 'tools.json'), JSON.stringify(toolDefsFor(FORMS), null, 1));
    console.log('已写出 ' + path.join(dir, 'system.txt') + ' 和 tools.json；今天按 ' + NOW + ' 算' + (FORMS ? '；文书准备打开' : ''));
  })();
} else if (cmd === 'tool') {
  const [qid, name, json] = rest;
  let input; try { input = JSON.parse(json || '{}'); } catch { console.log(JSON.stringify({ error: '参数不是合法的 JSON' })); process.exit(0); }
  (async () => {
    const ctx = await open(dir, qid);
    // 和真实对话（assistant.chat）一样：这道题里调用过 suggest_providers 或 create_inquiry 之后，改数据的工具只准备改动、等用户确认
    const taintFile = path.join(dir, qid + '.tainted'), c = { user: ctx.user, store: ctx.store, now: NOW, forms: FORMS };
    try {
      if (fs.existsSync(taintFile) && WRITE_TOOLS.has(name)) {
        const pr = await prepareWrite(name, input, c);
        console.log(JSON.stringify({ pending: true, change: pr.text, note: '这项修改还没有生效：已经显示在用户的页面上，等用户自己点确认。请告诉用户在页面上确认，不要说已经记下或已经改好。' }, null, 1));
      } else {
        const out = await execTool(name, input, c);
        if (THIRD_PARTY_TOOLS.has(name)) fs.writeFileSync(taintFile, '1');
        console.log(JSON.stringify(out, null, 1));
      }
    }
    catch (e) { console.log(JSON.stringify({ error: e.message })); }
    await ctx.store.close();
  })();
} else { console.error('不认识的命令：' + cmd); process.exit(2); }
