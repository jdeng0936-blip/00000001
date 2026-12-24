// 本机试用（npm run local）：助手用订阅里的 Claude（src/sub-llm.js）。claude 命令用假的代替，不联网
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { Writable } = require('node:stream');
const { spawnSync } = require('node:child_process');
const { subLlmConfig, subLlm, systemOf, promptOf, responseOf, subEnv } = require('../src/sub-llm');
const { localEnv, claudeProblem } = require('../tools/local');
const { chat } = require('../src/assistant');
const { createStore } = require('../src/store');

const ROOT = path.join(__dirname, '..');
const reply = (o, x) => JSON.stringify(Object.assign({ is_error: false, stop_reason: 'tool_use', usage: { input_tokens: 5, output_tokens: 7, cache_read_input_tokens: 3 }, structured_output: o }, x));
// 假的 claude 命令：outs 依次是每次的输出；seen 记下参数、输入、系统提示和环境
function fakeSpawn(outs, seen, o) {
  return (bin, args, opt) => {
    const p = new EventEmitter(); p.stdout = new EventEmitter(); p.stderr = new EventEmitter(); const inp = [];
    p.kill = (sig) => { seen.killed = sig; setImmediate(() => p.emit('close', null)); };
    p.stdin = new Writable({ write(c, e, cb) { inp.push(c); cb(); } });
    p.stdin.on('finish', () => {
      const file = args[args.indexOf('--system-prompt-file') + 1];
      seen.push({ bin, args, cwd: opt.cwd, env: opt.env, input: Buffer.concat(inp).toString('utf8'), system: fs.readFileSync(file, 'utf8'), mode: fs.statSync(file).mode & 0o777 });
      if (o && o.hang) return;
      setTimeout(() => { const x = Buffer.from(outs.shift()); if (x.length) p.stdout.emit('data', x); p.emit('close', 0); }, 5);
    });
    if (o && o.error) setImmediate(() => p.emit('error', Object.assign(new Error('x'), { code: o.error })));
    return p;
  };
}

test('开关：默认关；只有本机试用能开（部署环境、配了 key、开着假模型、真的发信都不启动）', () => {
  for (const e of [{}, { ASSISTANT_SUBSCRIPTION: '' }, { ASSISTANT_SUBSCRIPTION: '0' }]) assert.equal(subLlmConfig(e), null);
  assert.deepEqual(subLlmConfig({ ASSISTANT_SUBSCRIPTION: '1', MAIL_SENDER: 'console' }), { bin: 'claude' });
  for (const [e, re] of [[{ DEPLOY_ENV: 'prod' }, /DEPLOY_ENV/], [{ ANTHROPIC_API_KEY: 'k' }, /ANTHROPIC_API_KEY/], [{ LOADTEST_FAKE_LLM: '1' }, /LOADTEST_FAKE_LLM/], [{ MAIL_SENDER: 'smtp' }, /MAIL_SENDER/]])
    assert.throws(() => subLlmConfig(Object.assign({ ASSISTANT_SUBSCRIPTION: '1' }, e)), re);
  assert.throws(() => subLlmConfig({ ASSISTANT_SUBSCRIPTION: 'yes' }), /须是 1 或 0/);
  const r = spawnSync(process.execPath, ['src/server.js'], { cwd: ROOT, encoding: 'utf8', timeout: 20000, env: { PATH: process.env.PATH, ASSISTANT_SUBSCRIPTION: '1', DEPLOY_ENV: 'prod', DB_FILE: ':memory:', PORT: '0' } });
  assert.equal(r.status, 1); assert.match(r.stderr, /没有启动.*ASSISTANT_SUBSCRIPTION/);
});

test('走真的助手循环：先调工具（真的执行、写进库）再回答；命令没有自带工具，不带 API key，临时文件用完就删', async () => {
  const store = createStore(), user = await store.createUser(), seen = [];
  const outs = [reply({ text: '', calls: [{ name: 'update_profile', input: { status: 'work', entry: '2026-12-10' } }] }), reply({ text: '【B】已经记下。', calls: [] })];
  process.env.ANTHROPIC_API_KEY = 'secret-for-test';
  let r;
  try { r = await chat({ user, store, now: '2026-12-24', forms: true }, [], '帮我记一下', { llm: subLlm({ bin: 'claude' }, { spawn: fakeSpawn(outs, seen) }) }); } finally { delete process.env.ANTHROPIC_API_KEY; }
  assert.equal(r.text, '已经记下。'); assert.equal(r.category, 'B'); assert.deepEqual(r.toolCalls.map((t) => [t.name, t.ok]), [['update_profile', true]]);
  assert.equal((await store.getUser(user.id)).profile.entry, '2026-12-10');
  assert.equal(r.usage.requests, 2); assert.equal(r.usage.output_tokens, 14);
  assert.equal(seen.length, 2);
  for (const s of seen) {
    assert.equal(s.args[s.args.indexOf('--tools') + 1], '', '命令自带的工具（读写文件、运行命令）全部关掉');
    for (const f of ['--safe-mode', '--strict-mcp-config', '--no-session-persistence']) assert.ok(s.args.includes(f), f);
    assert.ok(!('ANTHROPIC_API_KEY' in s.env)); assert.equal(s.mode, 0o600); assert.equal(fs.existsSync(s.cwd), false);
    assert.match(s.system, /update_profile/);
    assert.ok(!s.args.some((a) => /帮我记一下/.test(a)), '对话不放在命令行参数里（别的进程看得到参数）');
  }
  const m = JSON.parse(seen[1].input); assert.deepEqual(m.map((x) => x.role), ['user', 'assistant', 'user']); assert.equal(m[2].content[0].type, 'tool_result');
  await store.close();
});

test('出错：额度用完是 429，找不到命令、返回不是 JSON、超时、中止都抛出带 status 的错误；日志里没有对话', async () => {
  const body = { model: 'm', system: 's', tools: [], messages: [{ role: 'user', content: '机密的话' }] }, logs = [];
  const run = (outs, o, call, cfg) => { const seen = []; return subLlm({ bin: 'claude' }, Object.assign({ spawn: fakeSpawn(outs, seen, o), log: (x) => logs.push(x) }, cfg))(body, call); };
  await assert.rejects(run([JSON.stringify({ is_error: true, result: "You've hit your usage limit" })]), (e) => e.status === 429);
  await assert.rejects(run(['不是 JSON']), (e) => e.status === 0 && e.type === 'bad_output');
  await assert.rejects(run([], { error: 'ENOENT', hang: true }), (e) => e.type === 'spawn' && /Claude Code/.test(e.detail));
  await assert.rejects(run([], { hang: true }, null, { timeoutMs: 30 }), (e) => e.type === 'timeout');
  const ac = new AbortController(); setTimeout(() => ac.abort(), 30);
  await assert.rejects(run([], { hang: true }, { signal: ac.signal }), (e) => e.type === 'aborted' && e.status === 0);
  assert.equal(logs.length, 4); assert.ok(!logs.some((x) => /机密/.test(x)));
});

test('对话里的 @文件路径 不会让 claude 命令去读本机的文件：发出去的内容里没有 @，模型读到的意思不变', () => {
  const messages = [{ role: 'user', content: '看 @/etc/passwd' }, { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'x', content: '{"intro":"@~/.ssh/config a@b.jp"}' }] }], out = promptOf({ messages });
  assert.ok(!out.includes('@')); assert.deepEqual(JSON.parse(out), messages);
});

test('只用订阅：API key、别家云的设置都不传给 claude 命令；命令太旧时把它的说明写进终端', async () => {
  assert.deepEqual(subEnv({ PATH: '/bin', HOME: '/h', ANTHROPIC_API_KEY: 'a', ANTHROPIC_AUTH_TOKEN: 'b', ANTHROPIC_BASE_URL: 'c', CLAUDE_CODE_USE_BEDROCK: '1', CLAUDE_CODE_USE_VERTEX: '1' }), { PATH: '/bin', HOME: '/h' });
  assert.match(claudeProblem(() => ({ status: 0, stdout: '{"loggedIn":true,"authMethod":"api_key"}' }), 'claude'), /不是订阅/);
  const logs = [], old = (bin, args, opt) => { const p = fakeSpawn([''], [])(bin, args, opt); setImmediate(() => p.stderr.emit('data', Buffer.from("error: unknown option '--safe-mode'"))); return p; };
  await assert.rejects(subLlm({ bin: 'claude' }, { spawn: old, log: (x) => logs.push(x) })({ model: 'm', messages: [] }), (e) => e.type === 'no_output' && e.status === 0);
  assert.match(logs[0], /unknown option.*claude update/);
});

test('格式换算：拒答、思考块、系统提示分段', () => {
  assert.equal(responseOf(reply(null, { stop_reason: 'refusal' })).stop_reason, 'refusal');
  assert.equal(responseOf(reply({ text: '好', calls: [] })).stop_reason, 'end_turn');
  assert.deepEqual(JSON.parse(promptOf({ messages: [{ role: 'assistant', content: [{ type: 'thinking', thinking: 'x' }, { type: 'text', text: 'y' }] }] }))[0].content, [{ type: 'text', text: 'y' }]);
  assert.match(systemOf({ system: [{ text: '甲' }, { text: '乙' }], tools: [{ name: 't1', input_schema: {}, cache_control: {} }] }), /^甲乙[\s\S]*"name":"t1"/);
});

test('npm run local 的设置：只听本机、不真的发信、不用终端里残留的正式设置；claude 不能用时说明怎么办', () => {
  const e = localEnv({ PORT: '9000', DATABASE_URL: 'postgres://x', DEPLOY_ENV: 'prod', ANTHROPIC_API_KEY: 'k', MAIL_SENDER: 'smtp', APP_URL: 'https://a.jp' }, 't'.repeat(48), true);
  assert.equal(e.PORT, '9000'); assert.equal(e.LISTEN_HOST, '127.0.0.1'); assert.equal(e.MAIL_SENDER, 'console'); assert.equal(e.ASSISTANT_SUBSCRIPTION, '1');
  for (const k of ['DATABASE_URL', 'DEPLOY_ENV', 'ANTHROPIC_API_KEY', 'APP_URL']) assert.ok(!(k in e), k);
  assert.ok(subLlmConfig(e)); assert.ok(!('ASSISTANT_SUBSCRIPTION' in localEnv({ ASSISTANT_SUBSCRIPTION: '1' }, 't', false)));
  assert.match(claudeProblem(() => ({ error: { code: 'ENOENT' } }), 'claude'), /安装 Claude Code/);
  assert.match(claudeProblem(() => ({ status: 1, stdout: '{"loggedIn":false}' }), 'claude'), /登录/);
  assert.equal(claudeProblem(() => ({ status: 0, stdout: '{"loggedIn":true}' }), 'claude'), null);
});
