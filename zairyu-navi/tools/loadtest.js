// 压力测试（npm run loadtest）。只用 Node 自带的 fetch、child_process，和已有的依赖 pg（只在合成数据的模式下读统计）。
// 两种模式：
//
// 一、默认（和以前一样）：不给 BASE 时自己起一个 npm start 一样的服务器（子进程，/tmp 下的新库，空闲端口，不写请求日志），跑完关掉并删掉库；
//   给了 BASE（例如 BASE=http://127.0.0.1:8787）就打那台已经起好的服务器（只打自己建的测试账号，不碰别的数据）。不调助手接口，不发邮件。
//   先建 USERS 个账号（默认 20；新建账号每个来源地址每小时最多 30 个，所以不要超过 30），每个账号填好在留资格和日期；
//   然后 CONCURRENCY 个并发的“用户”（默认 20）在 DURATION 秒（默认 20）里不停地发请求，每次按权重挑一种：
//     读：打开页面（/、/index.js）、全部节点（/api/nodes?full=1）、路线（/plan）、提醒（/reminders）、判断（/advice）、永驻体检（/pr-check）、选方案（/options/phone）
//     写：保存概况和进度（PUT /state）、修改概况（PATCH /profile）、完成任务（PUT /tasks/:id/done）、记录事件再删掉（POST、DELETE /events）
//
// 二、合成数据（SYNTH_USERS=账号数，docs/loadtest-2026-12.md）：打 tools/gen-dataset.js 灌好的 PostgreSQL 库（DATABASE_URL 必须给）。
//   - 起 SERVERS 个网页进程（默认 1；子进程，同一个库，各自的连接池 PG_POOL_MAX，JOBS_IN_WEB=0：定时任务另外用 tools/pg-scale.js jobs 测；
//     给了 BASE=地址1,地址2… 时不起，轮流打这几台已经起好的服务器，例如云上的应用机，这时没有网页进程的 CPU 和连接池的数字，限流要 TRUST_PROXY=1 才按假的来源地址分散），
//     请求轮流打到各个进程（相当于前面有负载均衡）。网页进程里的助手接一个假的模型（固定延迟 FAKE_LLM_MS，默认 800 毫秒，不花钱、不连外网），
//     TRUST_PROXY=1，每个请求带一个假的来源地址（X-Forwarded-For: 10.x.x.x），按来源地址的限流和真实的多用户一样分散。
//   - 登录的是合成库里的账号（synthUser(SYNTH_SEED, i) 算出编号和令牌），从最近 30 天活跃的账号里（约 30%，和生成数据时同一个规则，含 1% 的重度用户）挑出 POOL 个（默认 20000）；
//     每个请求挑哪个账号按来的次数加权（重度用户来的次数是别人的 5 倍，挑到的机会也是 5 倍：挑到的账号里约 3%，按账号的请求里约 14%）。
//   - 请求的组成（按权重，见 SYNTH_MIX；读约 80%、写约 20%）：打开页面和静态文件、路线、提醒、判断、永驻体检、选方案、缴费记录、事件、
//     咨询列表、对话记录、邮箱；保存进度、改概况、完成任务、记事件再删、记一期缴费、开关提醒、发一条咨询、问助手一句（假模型）、找回登录要验证码。
//   - CONCURRENCY 可以写成一串（例如 10,20,40,80）：一级一级加，每级 DURATION 秒；某一级 p95 超过 P95_LIMIT（默认 300 毫秒）或出现非 2xx 就停。
//   - 每一级另外报：PostgreSQL 和网页进程、压测进程各用了几个核（读 /proc，Linux 才有）、库的连接数（每秒看一次 pg_stat_activity 的最大值）、
//     连接池等连接的时间（网页进程里量的 p95、最大值和同时在等的最多几个）、每个请求花在库里的时间（pg_stat_statements 的合计 ÷ 请求数；
//     库里没装这个扩展就不报）和最费时的几条语句。
//   - GEN_THREADS（默认 1）：发请求的线程数（worker_threads，并发数平均分给它们；主线程只管计时和读库的统计）。一个线程最多用满一个核，
//     每秒上千次时压测这一头会先满（每一级报的 genCores 接近线程数时会提示），云上的发压任务（4 vCPU）用 3 个（deploy/aws/loadtest.sh）。
//   - 压测进程用 nice 起会更公平：nice -n 10 node tools/loadtest.js（网页进程是它的子进程，会继承 nice；所以这个模式下网页进程用 renice 改回 0）。
//   本机上网页进程、PostgreSQL 和压测进程挤在同几个核上，绝对数字比正式部署低，看的是形状和瓶颈。
//
// 输出每种请求的次数、非 2xx 的次数、每秒多少次、耗时的 p50、p95、p99、最大值（毫秒），以及合计。JSON=1 时输出 JSON。
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const net = require('node:net');
const { spawn, spawnSync } = require('node:child_process');
const { Worker, isMainThread, workerData, parentPort } = require('node:worker_threads');

const env = process.env;
const num = (name, def, min, max) => { const v = env[name] == null || env[name] === '' ? def : Number(env[name]); if (!Number.isInteger(v) || v < min || v > max) { console.error(name + ' 须是 ' + min + ' 到 ' + max + ' 的整数'); process.exit(1); } return v; };

const freePort = () => new Promise((ok, fail) => { const s = net.createServer(); s.on('error', fail); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => ok(p)); }); });
async function startServer() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zairyu-load-'));
  const port = await freePort();
  const child = spawn(process.execPath, ['--no-warnings', path.join(__dirname, '..', 'src', 'server.js')], { env: Object.assign({}, env, { PORT: String(port), DB_FILE: path.join(dir, 'load.db'), LOG_REQUESTS: '0', MAIL_SENDER: 'outbox', REMINDERS_ENABLED: '0', ANTHROPIC_API_KEY: '' }), stdio: ['ignore', 'pipe', 'inherit'] });
  await new Promise((ok, fail) => { let buf = ''; child.stdout.on('data', (d) => { buf += d; if (/已启动/.test(buf)) ok(); }); child.on('exit', (c) => fail(new Error('服务器没有启动（退出码 ' + c + '）'))); });
  return { base: 'http://127.0.0.1:' + port, stop: () => new Promise((ok) => { child.on('exit', ok); child.kill('SIGTERM'); }).then(() => fs.rmSync(dir, { recursive: true, force: true })) };
}

const pct = (sorted, p) => sorted.length ? sorted[Math.min(sorted.length - 1, Math.ceil(p / 100 * sorted.length) - 1)] : 0;
const PROFILE = { status: 'work', entry: '2026-04-01', addr: '2026-04-05', exp: '2027-04-01', ins: true, pr: true, trips: [['2026-08-10', '2026-08-20']] };

// 汇总：次数含被限流的（429）；非 2xx 不含 429；耗时（p50 等）只算没被限流的请求
function summarize(stats, secs) {
  const rows = Object.entries(stats).map(([name, s]) => { const ms = s.ms.slice().sort((a, b) => a - b); return { name, n: s.n, bad: s.bad, codes: s.codes, limited: s.limited || 0, rps: +(s.n / secs).toFixed(1), p50: +pct(ms, 50).toFixed(1), p95: +pct(ms, 95).toFixed(1), p99: +pct(ms, 99).toFixed(1), max: +(ms[ms.length - 1] || 0).toFixed(1) }; });
  const all = Object.values(stats).flatMap((s) => s.ms).sort((a, b) => a - b);
  const n = rows.reduce((a, r) => a + r.n, 0);
  const total = { name: '合计', n, bad: rows.reduce((a, r) => a + r.bad, 0), limited: rows.reduce((a, r) => a + r.limited, 0), rps: +(n / secs).toFixed(1), p50: +pct(all, 50).toFixed(1), p95: +pct(all, 95).toFixed(1), p99: +pct(all, 99).toFixed(1), max: +(all[all.length - 1] || 0).toFixed(1) };
  return { rows, total };
}
// Markdown 表格；“限流 429”一列是被限流的次数（不算非 2xx）
function table(rows, total) {
  const lines = ['| 请求 | 次数 | 非 2xx | 限流 429 | 每秒 | p50 ms | p95 ms | p99 ms | 最大 ms |', '|---|---|---|---|---|---|---|---|---|'];
  for (const r of rows.concat([total])) lines.push('| ' + [r.name, r.n, r.bad + (r.codes && r.bad ? ' ' + JSON.stringify(r.codes) : ''), r.limited || 0, r.rps, r.p50, r.p95, r.p99, r.max].join(' | ') + ' |');
  return lines.join('\n');
}

// 一次请求（记进 stats）。ok：算成功的状态码（默认 2xx）；429 记在 limited、不进耗时
function caller(stats, headersOf) {
  return async (name, method, base, p, body, token, ok) => {
    const t0 = performance.now();
    let status = 0;
    try {
      const r = await fetch(base + p, { method, headers: Object.assign(body ? { 'content-type': 'application/json' } : {}, token ? { authorization: 'Bearer ' + token } : {}, headersOf ? headersOf() : {}), body: body ? JSON.stringify(body) : undefined });
      status = r.status;
      const text = await r.text();
      return { status, text };
    } catch (e) { status = 0; return { status: 0, text: '' }; } finally {
      const s = stats[name] || (stats[name] = { n: 0, bad: 0, ms: [], codes: {} });
      s.n++;
      if (status === 429) s.limited = (s.limited || 0) + 1;
      else { s.ms.push(performance.now() - t0); if (ok ? !ok(status) : (status < 200 || status >= 300)) { s.bad++; s.codes[status] = (s.codes[status] || 0) + 1; } }
    }
  };
}

// 一级压力：conc 个并发的“用户”一直发请求，直到 endMs（Date.now() 的毫秒）。ctx 里是挑好的账号、服务商、地址（BASE），
// 主线程和发压的线程（GEN_THREADS）都用这一个。返回每种请求的统计（caller 的格式）
async function driveLevel(ctx, conc, endMs) {
  const stats = {};
  const { users, mailUsers, providers, today, month, bases } = ctx;
  let rr = Math.floor(Math.random() * bases.length);
  const baseOf = () => bases[(rr++) % bases.length];
  const call = caller(stats, () => ({ 'x-forwarded-for': fakeIp() }));
  const U = (u) => '/api/users/' + u.id;
  // 按“来的次数”挑：重度用户每段来的次数是别人的 HEAVY_VISITS 倍（tools/gen-dataset.js），挑到的机会也是那么多倍（u.w；没有 w 的算 1）
  const weighted = (list) => { const ix = []; list.forEach((u, k) => { for (let j = 0; j < (u.w || 1); j++) ix.push(k); }); return () => list[ix[Math.floor(Math.random() * ix.length)]]; };
  const randUser = weighted(users), randMail = mailUsers.length ? weighted(mailUsers) : null;
  const randMailUser = () => (randMail ? randMail() : randUser());
  // [名称, 权重, 做法]。权重按“每次打开网站调几个接口”的比例定（容量模型：页面 + 路线 + 提醒是每次都有的，写约两成）
  const MIX = [
    ['GET /', 4, () => call('GET /', 'GET', baseOf(), '/')],
    ['GET /index.js', 4, () => call('GET /index.js', 'GET', baseOf(), '/index.js')],
    ['GET /api/nodes?full=1', 2, () => call('GET /api/nodes?full=1', 'GET', baseOf(), '/api/nodes?full=1')],
    ['GET plan', 14, (u) => call('GET plan', 'GET', baseOf(), U(u) + '/plan', null, u.token)],
    ['GET reminders', 10, (u) => call('GET reminders', 'GET', baseOf(), U(u) + '/reminders', null, u.token)],
    ['GET advice', 4, (u) => call('GET advice', 'GET', baseOf(), U(u) + '/advice', null, u.token)],
    ['GET pr-check', 3, (u) => call('GET pr-check', 'GET', baseOf(), U(u) + '/pr-check', null, u.token)],
    ['GET options/phone', 3, (u) => call('GET options/phone', 'GET', baseOf(), U(u) + '/options/phone', null, u.token)],
    ['GET ledger', 4, (u) => call('GET ledger', 'GET', baseOf(), U(u) + '/ledger', null, u.token)],
    ['GET events', 3, (u) => call('GET events', 'GET', baseOf(), U(u) + '/events', null, u.token)],
    ['GET inquiries', 2, (u) => call('GET inquiries', 'GET', baseOf(), U(u) + '/inquiries', null, u.token)],
    ['GET chat', 2, (u) => call('GET chat', 'GET', baseOf(), U(u) + '/chat', null, u.token)],
    ['GET email', 2, (u) => call('GET email', 'GET', baseOf(), U(u) + '/email', null, u.token)],
    ['PUT state', 4, (u) => call('PUT state', 'PUT', baseOf(), U(u) + '/state', { profile: PROFILE, done: { '1-1': true } }, u.token)],
    ['PATCH profile', 2, (u) => call('PATCH profile', 'PATCH', baseOf(), U(u) + '/profile', { exp: Math.random() < 0.5 ? '2027-04-01' : '2027-05-01' }, u.token)],
    ['PUT task done', 3, (u) => call('PUT task done', 'PUT', baseOf(), U(u) + '/tasks/1-1/done', { done: true }, u.token, (s) => s === 200 || s === 409)],
    ['POST+DELETE event', 2, async (u) => {
      const r = await call('POST event', 'POST', baseOf(), U(u) + '/events', { type: 'move', date: today }, u.token, (s) => s === 201 || s === 409);
      if (r.status === 201) await call('DELETE event', 'DELETE', baseOf(), U(u) + '/events/' + JSON.parse(r.text).id, null, u.token);
    }],
    ['PUT ledger', 2, (u) => call('PUT ledger', 'PUT', baseOf(), U(u) + '/ledger/pension/' + month, { via: 'self', paidOn: today, method: 'conbini' }, u.token)],
    ['PUT reminders', 1, () => { const u = randMailUser(); return call('PUT reminders', 'PUT', baseOf(), U(u) + '/email/reminders', { on: Math.random() < 0.8 }, u.token); }],
    ['POST inquiry', 0.5, (u) => call('POST inquiry', 'POST', baseOf(), U(u) + '/inquiries', { consent: true, category: 'gyosei', nodeId: '4-1', summary: '（压测）想咨询在留更新的材料，第 ' + Math.floor(Math.random() * 1e9) + ' 号。', providerIds: [providers[Math.floor(Math.random() * providers.length)]] }, u.token, (s) => s === 201 || s === 409 || s === 422)],
    // 409：同一个账号上一句还没答完（每个账号同时只答一句，src/server.js），账号少、并发高时会碰上，那是规则，不算出错
    ['POST chat', 1.5, (u) => call('POST chat', 'POST', baseOf(), U(u) + '/chat', { message: '（压测）在留更新要提前多久准备？' }, u.token, (s) => s === 200 || s === 409)],
    ['POST auth/recover', 1, () => { const u = randMailUser(); return call('POST auth/recover', 'POST', baseOf(), '/api/auth/recover', { email: u.email || 'none@example.invalid' }); }]
  ];
  const total = MIX.reduce((a, m) => a + m[1], 0);
  const pick = () => { let x = Math.random() * total; for (const m of MIX) { x -= m[1]; if (x < 0) return m; } return MIX[0]; };
  await Promise.all(Array.from({ length: conc }, async () => { while (Date.now() < endMs) await pick()[2](randUser()); }));
  return stats;
}

// 几个线程的统计合在一起（次数、非 2xx、限流相加，耗时的样本接在一起）
function mergeStats(list) {
  const out = {};
  for (const stats of list) {
    for (const [name, s] of Object.entries(stats || {})) {
      const o = out[name] || (out[name] = { n: 0, bad: 0, ms: [], codes: {}, limited: 0 });
      o.n += s.n; o.bad += s.bad; o.limited += s.limited || 0;
      for (const x of s.ms) o.ms.push(x);
      for (const [c, k] of Object.entries(s.codes || {})) o.codes[c] = (o.codes[c] || 0) + k;
    }
  }
  return out;
}
// 并发数分给几个线程（差最多 1 个）
const splitConc = (conc, threads) => Array.from({ length: threads }, (_, k) => Math.floor(conc / threads) + (k < conc % threads ? 1 : 0));
const fakeIp = () => '10.' + Math.floor(Math.random() * 250) + '.' + Math.floor(Math.random() * 250) + '.' + (1 + Math.floor(Math.random() * 250));

// ==== 模式一：默认 ====
async function basic() {
  const CONC = num('CONCURRENCY', 20, 1, 1000), DURATION = num('DURATION', 20, 1, 3600), USERS = num('USERS', 20, 1, 30);
  const own = env.BASE ? null : await startServer();
  const base = env.BASE || own.base;
  const stats = {};
  const c0 = caller(stats);
  const call = (name, method, p, body, token) => c0(name, method, base, p, body, token).then((r) => r.status);
  try {
    const version = (await (await fetch(base + '/api/terms')).json()).version;
    const users = [];
    for (let i = 0; i < USERS; i++) {
      const r = await fetch(base + '/api/users', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ accept: version }) });
      if (r.status !== 201 && r.status !== 200) throw new Error('建账号失败：' + r.status + '（新建账号每个来源地址每小时最多 30 个；对着已经起好的服务器反复跑时会撞上）');
      const u = await r.json(); users.push(u);
      const s = await fetch(base + '/api/users/' + u.id + '/state', { method: 'PUT', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + u.token }, body: JSON.stringify({ profile: PROFILE, done: { '1-1': true } }) });
      if (s.status !== 200) throw new Error('填概况失败：' + s.status);
    }
    // 完成任务只挑这个概况下（只完成了 1-1）已经解锁的、1-1 以外的任务（没解锁的会是 409，那是规则，不是故障）；保存进度时总是只带 1-1
    const view = (await (await fetch(base + '/api/users/' + users[0].id + '/plan', { headers: { authorization: 'Bearer ' + users[0].token } })).json()).view;
    const open = view.nodes.filter((n) => n.state !== 'locked' && n.id !== '1-1').map((n) => n.id).slice(0, 6);
    if (!open.length) throw new Error('没有已解锁的任务');
    // [名称, 权重, 做法]
    const MIX = [
      ['GET /', 3, () => call('GET /', 'GET', '/')],
      ['GET /index.js', 3, () => call('GET /index.js', 'GET', '/index.js')],
      ['GET /api/nodes?full=1', 4, () => call('GET /api/nodes?full=1', 'GET', '/api/nodes?full=1')],
      ['GET plan', 10, (u) => call('GET plan', 'GET', '/api/users/' + u.id + '/plan', null, u.token)],
      ['GET reminders', 10, (u) => call('GET reminders', 'GET', '/api/users/' + u.id + '/reminders', null, u.token)],
      ['GET advice', 5, (u) => call('GET advice', 'GET', '/api/users/' + u.id + '/advice', null, u.token)],
      ['GET pr-check', 5, (u) => call('GET pr-check', 'GET', '/api/users/' + u.id + '/pr-check', null, u.token)],
      ['GET options/phone', 5, (u) => call('GET options/phone', 'GET', '/api/users/' + u.id + '/options/phone', null, u.token)],
      ['PUT state', 6, (u) => call('PUT state', 'PUT', '/api/users/' + u.id + '/state', { profile: PROFILE, done: { '1-1': true } }, u.token)],
      ['PATCH profile', 4, (u) => call('PATCH profile', 'PATCH', '/api/users/' + u.id + '/profile', { exp: Math.random() < 0.5 ? '2027-04-01' : '2027-05-01' }, u.token)],
      ['PUT task done', 4, (u) => call('PUT task done', 'PUT', '/api/users/' + u.id + '/tasks/' + open[Math.floor(Math.random() * open.length)] + '/done', { done: Math.random() < 0.5 }, u.token)],
      ['POST+DELETE event', 2, async (u) => {
        // 429：每个账号记事件有限流（1 小时 30 条），跑久了会撞上，那是规则，不是故障；记在 limited 里（表里“限流 429”那一列），
        // 不算非 2xx，耗时也不算进 p50 等（被限的请求很快，混进去会把记事件的耗时拉低）
        const r = await c0('POST event', 'POST', base, '/api/users/' + u.id + '/events', { type: 'move', date: '2026-12-01' }, u.token, (s) => s === 201);
        if (r.status !== 201) return;
        await call('DELETE event', 'DELETE', '/api/users/' + u.id + '/events/' + JSON.parse(r.text).id, null, u.token);
      }]
    ];
    const total = MIX.reduce((a, m) => a + m[1], 0);
    const pick = () => { let x = Math.random() * total; for (const m of MIX) { x -= m[1]; if (x < 0) return m; } return MIX[0]; };
    const end = Date.now() + DURATION * 1000, t0 = performance.now();
    await Promise.all(Array.from({ length: CONC }, async (_, i) => { while (Date.now() < end) await pick()[2](users[i % users.length]); }));
    const secs = (performance.now() - t0) / 1000;
    const { rows, total: sum } = summarize(stats, secs);
    const out = { at: new Date().toISOString(), node: process.version, cpus: os.cpus().length, cpu: (os.cpus()[0] || {}).model, concurrency: CONC, durationSec: DURATION, users: USERS, target: env.BASE ? 'BASE' : 'npm start（子进程）', rows, total: sum };
    if (env.JSON === '1') console.log(JSON.stringify(out, null, 2));
    else {
      console.log('并发 ' + CONC + '，' + DURATION + ' 秒，' + USERS + ' 个账号；Node ' + process.version + '，' + out.cpus + ' 核 ' + out.cpu);
      console.log(table(rows, sum));
    }
    if (sum.bad) process.exitCode = 1;
  } finally { if (own) await own.stop(); }
}

// ==== 模式二：合成数据 ====
// 每个进程、每组进程用了多少 CPU（/proc/<pid>/stat 的 utime+stime，单位是时钟滴答，Linux 上通常每秒 100 个）
const TICK = 100;
function cpuTicks(match) {
  let sum = 0;
  let pids = [];
  try { pids = fs.readdirSync('/proc').filter((x) => /^\d+$/.test(x)); } catch (e) { return null; }
  for (const pid of pids) {
    try {
      const st = fs.readFileSync('/proc/' + pid + '/stat', 'utf8');
      const comm = st.slice(st.indexOf('(') + 1, st.lastIndexOf(')'));
      if (!match(Number(pid), comm)) continue;
      const f = st.slice(st.lastIndexOf(')') + 2).split(' ');
      sum += Number(f[11]) + Number(f[12]); // utime、stime（从第 3 个字段算起的第 14、15 个）
    } catch (e) { /* 进程已经没了 */ }
  }
  return sum;
}

// 网页进程（子进程）：createApp 加假的模型；量连接池等连接的时间，每秒报给父进程
function serve() {
  const pg = require('pg');
  const waits = []; let maxWaiting = 0;
  const orig = pg.Pool.prototype.connect;
  pg.Pool.prototype.connect = function (cb) {
    if (cb) return orig.call(this, cb);
    const t0 = performance.now();
    if (this.waitingCount + 1 > maxWaiting && this.idleCount === 0 && this.totalCount >= this.options.max) maxWaiting = Math.max(maxWaiting, this.waitingCount + 1);
    return orig.call(this).then((c) => { waits.push(performance.now() - t0); return c; });
  };
  const { createApp } = require('../src/server');
  const { createSender } = require('../src/mailer');
  // 假模型和云上压测环境的网页进程（LOADTEST_FAKE_LLM=1）用的是同一个（src/fake-llm.js）
  const llm = require('../src/fake-llm').fakeLlm(num('FAKE_LLM_MS', 800, 0, 60000));
  const app = createApp({ dbFile: path.join(os.tmpdir(), 'zairyu-load-unused.db'), sender: createSender({ MAIL_SENDER: 'outbox' }), llm, trustProxy: true, appUrl: 'https://example.invalid' });
  app.server.listen(Number(process.argv[3]), '127.0.0.1', () => process.send({ ready: true }));
  process.on('message', (m) => {
    if (m === 'stats') { const w = waits.splice(0).sort((a, b) => a - b); process.send({ stats: { n: w.length, p50: pct(w, 50), p95: pct(w, 95), max: w[w.length - 1] || 0, maxWaiting } }); maxWaiting = 0; }
    if (m === 'stop') app.shutdown({ timeoutMs: 5000 }).then(() => process.exit(0));
  });
}

async function synth() {
  const pg = require('pg');
  const { synthUser, traitsOf, HEAVY_VISITS } = require('./gen-dataset');
  const N = num('SYNTH_USERS', 0, 1, 5000000), SEED = num('SYNTH_SEED', 1, 1, 1e9), SERVERS = num('SERVERS', 1, 1, 16);
  const DURATION = num('DURATION', 20, 1, 3600), POOL = num('POOL', 20000, 10, 1000000), P95_LIMIT = num('P95_LIMIT', 300, 1, 100000), GEN_THREADS = num('GEN_THREADS', 1, 1, 16);
  const levels = String(env.CONCURRENCY || '20').split(',').map((x) => Number(x.trim()));
  if (levels.some((x) => !Number.isInteger(x) || x < 1 || x > 2000)) { console.error('CONCURRENCY 须是 1 到 2000 的整数，或用逗号隔开的一串'); process.exit(1); }
  if (!env.DATABASE_URL) { console.error('SYNTH_USERS 模式要给 DATABASE_URL（tools/gen-dataset.js 灌好的库）'); process.exit(1); }
  const db = new pg.Client({ connectionString: env.DATABASE_URL, application_name: 'zairyu-navi-loadtest' });
  await db.connect();
  const hasPss = (await db.query("SELECT 1 FROM pg_extension WHERE extname='pg_stat_statements'")).rowCount > 0;
  // 账号：只挑最近 30 天活跃的（和 tools/gen-dataset.js 生成数据时同一个规则 traitsOf(…).activeNow：约 30%，含最近 30 天注册的和重度用户，
  // 所以挑出来的账号里重度用户的比例和这个月活跃的人里一样）；按一个固定的乱序挑，每次跑都一样。再查哪些绑了邮箱（开关提醒、要验证码只用这些）
  const users = [], seen = new Set();
  for (let k = 0; users.length < POOL && k < N; k++) {
    const i = Number((BigInt(k) * 2654435761n) % BigInt(N));
    if (seen.has(i)) continue;
    seen.add(i);
    const tr = traitsOf(SEED, N, i);
    if (tr.activeNow) users.push(Object.assign(synthUser(SEED, i), { i, heavy: tr.heavy, w: tr.heavy ? HEAVY_VISITS : 1 }));
  }
  if (users.length < POOL) console.error('压测：最近 30 天活跃的账号只有 ' + users.length + ' 个，不够 POOL=' + POOL + '（全用上了）');
  const heavyUsers = users.filter((u) => u.heavy).length;
  // 重度用户占请求的比例（按来的次数挑，见 driveLevel 的 randUser）
  const heavyShare = +(heavyUsers * HEAVY_VISITS / (users.length + heavyUsers * (HEAVY_VISITS - 1)) * 100).toFixed(1);
  const withMail = new Map((await db.query('SELECT user_id, email FROM user_emails WHERE user_id = ANY($1) AND bounced_at IS NULL', [users.map((u) => u.id)])).rows.map((r) => [r.user_id, r.email]));
  for (const u of users) u.email = withMail.get(u.id) || null;
  const mailUsers = users.filter((u) => u.email);
  const providers = (await db.query('SELECT p.id FROM providers p JOIN provider_meta m ON m.provider_id=p.id WHERE p.active=1 ORDER BY p.id LIMIT 200')).rows.map((r) => r.id);
  // 起网页进程；给了 BASE（逗号隔开的几个地址，例如云上的几台应用机）就不起，轮流打这几个（这时没有网页进程的 CPU 和连接池的数字）
  const procs = [];
  const bases = env.BASE ? env.BASE.split(',').map((x) => x.trim().replace(/\/+$/, '')).filter(Boolean) : [];
  for (const b of bases) procs.push({ ch: null, base: b, reniced: true });
  for (let k = 0; !bases.length && k < SERVERS; k++) {
    const port = await freePort();
    // 全站每天的对话句数上限（CHAT_DAILY_MAX，默认 5,000，滚动 24 小时）是管真钱的；这里是假模型，放到最大，不然连着跑几轮以后助手的请求全是 429（量不到）
    const ch = spawn(process.execPath, ['--no-warnings', __filename, '--serve', String(port)], { env: Object.assign({}, env, { LOG_REQUESTS: '0', JOBS_IN_WEB: '0', REMINDERS_ENABLED: '0', ANTHROPIC_API_KEY: '', CHAT_DAILY_MAX: env.CHAT_DAILY_MAX || '1000000' }), stdio: ['ignore', 'inherit', 'inherit', 'ipc'] });
    // 压测进程用 nice 起的话子进程会继承：网页进程改回普通优先级（改不了就算了，结果里会写）
    const rn = spawnSync('renice', ['-n', '0', '-p', String(ch.pid)], { encoding: 'utf8' });
    procs.push({ ch, base: 'http://127.0.0.1:' + port, reniced: rn.status === 0 });
    await new Promise((ok, fail) => { ch.once('message', (m) => (m && m.ready ? ok() : fail(new Error('网页进程没起来')))); ch.once('exit', (c) => fail(new Error('网页进程退出了：' + c))); });
  }
  const askStats = () => Promise.all(procs.map((p) => (p.ch ? new Promise((ok) => { p.ch.once('message', (m) => ok(m.stats)); p.ch.send('stats'); }) : { n: 0, p50: 0, p95: 0, max: 0, maxWaiting: 0 })));
  const ctx = { users, mailUsers, providers, today: new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10), bases: procs.map((p) => p.base) };
  ctx.month = ctx.today.slice(0, 7);
  // 发压的线程（GEN_THREADS，默认 1：就在主线程里发）。一个线程最多用满一个核，云上每秒 2,000 次要 2 到 3 个；主线程只管计时和读库的统计
  const parts = (conc) => splitConc(conc, GEN_THREADS);
  const gens = GEN_THREADS > 1 ? Array.from({ length: GEN_THREADS }, () => new Worker(__filename, { workerData: { loadtestGen: true, ctx } })) : [];
  let pss = hasPss;
  const results = [];
  try {
    for (const CONC of levels) {
      // 每秒看一次库的连接数
      let maxConns = 0, maxActive = 0, sampling = true;
      const sampler = (async () => { while (sampling) { const r = (await db.query("SELECT COUNT(*) AS n, COUNT(*) FILTER (WHERE state='active') AS a FROM pg_stat_activity WHERE application_name='zairyu-navi'")).rows[0]; maxConns = Math.max(maxConns, Number(r.n)); maxActive = Math.max(maxActive, Number(r.a)); await new Promise((ok) => setTimeout(ok, 1000)); } })();
      await askStats(); // 清掉上一级的连接池统计
      // 每一级清一次语句统计。没有权限清（不是超级用户，也没被授权）时不报“每个请求在库里的时间”，别的照常
      if (pss) { try { await db.query('SELECT pg_stat_statements_reset()'); } catch (e) { if (e.code !== '42501') throw e; pss = false; console.error('压测：没有权限清 pg_stat_statements（' + e.message + '），不报每个请求在库里的时间'); } }
      const serverPids = new Set(procs.filter((p) => p.ch).map((p) => p.ch.pid));
      const cpu0 = { pg: cpuTicks((pid, comm) => comm === 'postgres' || comm.startsWith('postgres')), app: cpuTicks((pid) => serverPids.has(pid)), gen: process.cpuUsage() };
      const end = Date.now() + DURATION * 1000, t0 = performance.now();
      const stats = gens.length
        ? mergeStats(await Promise.all(gens.map((w, k) => (parts(CONC)[k] ? new Promise((ok, fail) => { w.once('message', (m) => ok(m.stats)); w.once('error', fail); w.postMessage({ conc: parts(CONC)[k], end }); }) : {}))))
        : await driveLevel(ctx, CONC, end);
      const secs = (performance.now() - t0) / 1000;
      const cpu1 = { pg: cpuTicks((pid, comm) => comm === 'postgres' || comm.startsWith('postgres')), app: cpuTicks((pid) => serverPids.has(pid)), gen: process.cpuUsage(cpu0.gen) };
      sampling = false; await sampler;
      const pool = await askStats();
      const { rows, total: sum } = summarize(stats, secs);
      let dbMsPerReq = null, top = [];
      if (pss) {
        const r = (await db.query("SELECT query, calls, total_exec_time AS ms, mean_exec_time AS mean FROM pg_stat_statements WHERE dbid=(SELECT oid FROM pg_database WHERE datname=current_database()) AND query NOT LIKE '%pg_stat%' ORDER BY total_exec_time DESC")).rows;
        const totalMs = r.reduce((a, x) => a + Number(x.ms), 0);
        dbMsPerReq = sum.n ? +(totalMs / sum.n).toFixed(2) : null;
        top = r.slice(0, 8).map((x) => ({ query: x.query.replace(/\s+/g, ' ').slice(0, 140), calls: Number(x.calls), totalMs: +Number(x.ms).toFixed(0), meanMs: +Number(x.mean).toFixed(3) }));
      }
      const cores = (t) => (t == null ? null : +(t / TICK / secs).toFixed(2));
      // genCores：整个压测进程（主线程加发压的线程）用了几个核。接近线程数时是压测这一头满了，结果偏低（p95 也被拉长），要多开线程或多起一个发压的任务
      const genCores = +((cpu1.gen.user + cpu1.gen.system) / 1e6 / secs).toFixed(2);
      const level = { concurrency: CONC, secs: +secs.toFixed(1), rows, total: sum, pgCores: cores(cpu1.pg - cpu0.pg), appCores: bases.length ? null : cores(cpu1.app - cpu0.app), genCores, genThreads: GEN_THREADS, genSaturated: genCores >= 0.8 * GEN_THREADS,
        maxConns, maxActive, pool: pool.map((x) => ({ waits: x.n, p50: +x.p50.toFixed(2), p95: +x.p95.toFixed(2), max: +x.max.toFixed(1), maxWaiting: x.maxWaiting })), dbMsPerReq, top };
      results.push(level);
      if (env.JSON !== '1') {
        console.log('\n并发 ' + CONC + '，' + level.secs + ' 秒；' + (bases.length ? bases.length + ' 个地址（BASE）' : SERVERS + ' 个网页进程') + '；合成库 ' + N + ' 个账号（挑了 ' + users.length + ' 个，' + mailUsers.length + ' 个绑了邮箱，' + heavyUsers + ' 个重度用户、占按账号的请求约 ' + heavyShare + '%）');
        console.log(table(rows, sum));
        console.log('CPU（核）：PostgreSQL ' + level.pgCores + '，网页进程 ' + level.appCores + '，压测进程 ' + level.genCores + '（' + GEN_THREADS + ' 个线程）；库的连接最多 ' + maxConns + '（同时在执行的最多 ' + maxActive + '）');
        if (level.genSaturated) console.log('（压测进程快用满了 ' + GEN_THREADS + ' 个线程：这一级的数字偏低，加 GEN_THREADS 再跑）');
        console.log('连接池等连接（每个网页进程）：' + level.pool.map((x) => 'p95 ' + x.p95 + ' ms、最大 ' + x.max + ' ms、同时等的最多 ' + x.maxWaiting).join('；'));
        if (dbMsPerReq != null) { console.log('每个请求在库里的时间（pg_stat_statements 合计 ÷ 请求数）：' + dbMsPerReq + ' ms；最费时的语句：'); for (const x of top) console.log('  ' + x.totalMs + ' ms，' + x.calls + ' 次，平均 ' + x.meanMs + ' ms：' + x.query); }
      }
      if (sum.p95 > P95_LIMIT || sum.bad) { if (env.JSON !== '1') console.log('（p95 超过 ' + P95_LIMIT + ' ms 或有非 2xx，停在这一级）'); break; }
    }
  } finally {
    await Promise.all(gens.map((w) => w.terminate()));
    await Promise.all(procs.filter((p) => p.ch).map((p) => new Promise((ok) => { p.ch.once('exit', ok); p.ch.send('stop'); setTimeout(() => { try { p.ch.kill('SIGKILL'); } catch (e) { /* 已经退出 */ } }, 8000).unref(); })));
    await db.end();
  }
  const out = { at: new Date().toISOString(), node: process.version, cpus: os.cpus().length, cpu: (os.cpus()[0] || {}).model, synthUsers: N, pool: users.length, heavyInPool: heavyUsers, heavyRequestPct: heavyShare, servers: bases.length || SERVERS, base: bases.length ? 'BASE' : '子进程', reniced: procs.every((p) => p.reniced), durationSec: DURATION, levels: results };
  if (env.JSON === '1') console.log(JSON.stringify(out, null, 2));
  if (env.OUT) fs.writeFileSync(env.OUT, JSON.stringify(out, null, 1));
  if (results.some((r) => r.total.bad)) process.exitCode = 1;
}

module.exports = { summarize, table, mergeStats, splitConc };
if (!isMainThread) {
  // 发压的线程：主线程每一级发 { conc, end }，跑完回统计
  if (workerData && workerData.loadtestGen) parentPort.on('message', (m) => { driveLevel(workerData.ctx, m.conc, m.end).then((stats) => parentPort.postMessage({ stats })); });
} else if (require.main === module) {
  if (process.argv[2] === '--serve') serve();
  else (env.SYNTH_USERS ? synth() : basic()).catch((e) => { console.error('压力测试：' + e.message); process.exit(1); });
}
