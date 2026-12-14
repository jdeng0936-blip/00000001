// deploy/aws/lambda 的两个小函数（docs/ops.md 12.7）：PITR 落后多少（backup-lag）、外部拨测（uptime-probe）。
// 换掉 AWS SDK 和 fetch（deps），不连 AWS、不连外网；另外查提交的 zip 就是现在的源码打出来的（build.mjs 打包是定的）。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const DIR = path.join(__dirname, '..', 'deploy', 'aws', 'lambda');
const load = (rel) => import(pathToFileURL(path.join(DIR, rel)).href);
const NOW = Date.parse('2027-03-01T05:00:00Z');
const ago = (min) => new Date(NOW - min * 60000);

function lagDeps(o) {
  const puts = [], logs = [];
  return {
    puts, logs,
    describeInstance: async (id) => { if (o.primaryErr) throw o.primaryErr; return o.primary === undefined ? { DBInstanceIdentifier: id, DBInstanceStatus: 'available', LatestRestorableTime: ago(4) } : o.primary; },
    describeReplica: async (arn) => { if (o.replicaErr) throw o.replicaErr; return o.replica === undefined ? { DBInstanceAutomatedBackupsArn: arn, Status: 'replicating', RestoreWindow: { EarliestTime: ago(60 * 24 * 14), LatestTime: ago(20) } } : o.replica; },
    putMetrics: async (ns, data) => { if (o.putErr) throw o.putErr; puts.push({ ns, data }); },
    log: (x) => logs.push(x)
  };
}
const ENV = { DB_INSTANCE_ID: 'zairyu-prod', REPLICA_BACKUP_ARN: 'arn:aws:rds:ap-northeast-3:123456789012:auto-backup:ab-example', REPLICA_REGION: 'ap-northeast-3' };

test('backup-lag：主库和大阪的备份各落后几秒，写进 ZairyuNavi/Backup（按实例名），日志一行', async () => {
  const { check, NAMESPACE } = await load('backup-lag/index.mjs');
  const d = lagDeps({});
  const out = await check(d, ENV, NOW);
  assert.equal(out.primarySec, 240); assert.equal(out.replicaSec, 1200); assert.deepEqual(out.errors, []);
  assert.equal(NAMESPACE, 'ZairyuNavi/Backup');
  assert.equal(d.puts.length, 1); assert.equal(d.puts[0].ns, 'ZairyuNavi/Backup');
  assert.deepEqual(d.puts[0].data.map((m) => [m.MetricName, m.Value, m.Unit, m.Dimensions]), [
    ['PrimaryRestoreLagSeconds', 240, 'Seconds', [{ Name: 'DBInstanceIdentifier', Value: 'zairyu-prod' }]],
    ['ReplicaRestoreLagSeconds', 1200, 'Seconds', [{ Name: 'DBInstanceIdentifier', Value: 'zairyu-prod' }]]
  ]);
  assert.equal(d.puts[0].data[0].Timestamp.getTime(), NOW);
  assert.deepEqual(d.logs, [out]);
  // 不复制时（REPLICA_BACKUP_ARN 空）只看主库
  const d2 = lagDeps({});
  const out2 = await check(d2, { DB_INSTANCE_ID: 'zairyu-prod' }, NOW);
  assert.equal(out2.replicaSec, null); assert.equal(d2.puts[0].data.length, 1);
});

test('backup-lag：拿不到的那一项不写指标（告警按缺数据算），写完拿得到的、记下日志以后抛出去', async () => {
  const { check } = await load('backup-lag/index.mjs');
  // 大阪没有权限
  const d = lagDeps({ replicaErr: Object.assign(new Error('User is not authorized to perform: rds:DescribeDBInstanceAutomatedBackups'), { name: 'AccessDenied' }) });
  await assert.rejects(check(d, ENV, NOW), /大阪的备份：AccessDenied/);
  assert.deepEqual(d.puts[0].data.map((m) => m.MetricName), ['PrimaryRestoreLagSeconds']);
  assert.equal(d.logs.length, 1); assert.equal(d.logs[0].replicaSec, null);
  // 主库没有 LatestRestorableTime（备份没开）、大阪的还没有第一份
  const d2 = lagDeps({ primary: { DBInstanceStatus: 'creating' }, replica: { Status: 'creating' } });
  await assert.rejects(check(d2, ENV, NOW), (e) => /LatestRestorableTime.*creating/.test(e.message) && /RestoreWindow\.LatestTime/.test(e.message));
  assert.equal(d2.puts.length, 0, '一个指标都没有就不调 PutMetricData');
  // 写指标失败
  const d3 = lagDeps({ putErr: new Error('throttled') });
  await assert.rejects(check(d3, ENV, NOW), /写指标/);
  assert.equal(d3.logs[0].primarySec, 240);
  await assert.rejects(check(lagDeps({}), {}, NOW), /DB_INSTANCE_ID/);
  // 时间在“未来”（时钟偏差）记 0，不记负数
  const d4 = lagDeps({ primary: { LatestRestorableTime: new Date(NOW + 5000) } });
  assert.equal((await check(d4, { DB_INSTANCE_ID: 'x' }, NOW)).primarySec, 0);
});

function probeDeps(answers, o) {
  o = o || {};
  const puts = [], logs = [], calls = [];
  let t = 1000;
  return {
    puts, logs, calls,
    now: () => t,
    fetch: async (url, opt) => {
      calls.push({ url, opt });
      const a = answers[new URL(url).pathname];
      t += a.ms || 30;
      if (a.throw) throw a.throw;
      return { status: a.status, json: async () => { if (typeof a.body !== 'object') throw new SyntaxError('not json'); return a.body; } };
    },
    putMetrics: async (ns, data) => { if (o.putErr) throw o.putErr; puts.push({ ns, data }); },
    log: (x) => logs.push(x)
  };
}
const PENV = { PROBE_BASE_URL: 'https://navi.example.jp' };

test('uptime-probe：/api/ready 200 且 ok、/api/health 200 时两项都是 1；不带 Cookie 和查询参数、不跟跳转、有超时', async () => {
  const { probe, NAMESPACE } = await load('uptime-probe/index.mjs');
  const d = probeDeps({ '/api/ready': { status: 200, body: { ok: true, failed: [] }, ms: 40 }, '/api/health': { status: 200, body: { ok: true, nodes: 10 } } });
  const out = await probe(d, PENV, NOW);
  assert.equal(out.ok, true); assert.equal(NAMESPACE, 'ZairyuNavi/Probe');
  assert.deepEqual(d.calls.map((c) => c.url).sort(), ['https://navi.example.jp/api/health', 'https://navi.example.jp/api/ready']);
  for (const c of d.calls) {
    assert.equal(c.opt.redirect, 'manual'); assert.ok(c.opt.signal);
    assert.deepEqual(Object.keys(c.opt.headers).sort(), ['cache-control', 'user-agent']);
  }
  const m = d.puts[0].data;
  assert.equal(d.puts[0].ns, 'ZairyuNavi/Probe');
  assert.deepEqual(m.filter((x) => x.MetricName === 'ProbeOk').map((x) => [x.Dimensions, x.Value]), [
    [[{ Name: 'Site', Value: 'navi.example.jp' }, { Name: 'Check', Value: 'ready' }], 1],
    [[{ Name: 'Site', Value: 'navi.example.jp' }, { Name: 'Check', Value: 'health' }], 1]
  ]);
  assert.equal(m.find((x) => x.MetricName === 'ProbeLatencyMs').Unit, 'Milliseconds');
  assert.deepEqual(d.logs, [out]);
});

test('uptime-probe：503（库不可写）、ALB 的 502 页面、证书过期、DNS 找不到、超时、跳转都记 0，日志里有原因；不算函数出错', async () => {
  const { probe } = await load('uptime-probe/index.mjs');
  const cases = [
    [{ status: 503, body: { ok: false, failed: ['writable'] } }, { status: 200, body: { ok: true } }, (r) => r.status === 503 && r.failed[0] === 'writable'],
    [{ status: 502, body: '<html>' }, { status: 502, body: '<html>' }, (r) => r.status === 502 && !r.failed],
    [{ throw: Object.assign(new TypeError('fetch failed'), { cause: { code: 'CERT_HAS_EXPIRED' } }) }, { throw: Object.assign(new TypeError('fetch failed'), { cause: { code: 'CERT_HAS_EXPIRED' } }) }, (r) => r.error === 'CERT_HAS_EXPIRED' && r.status === 0],
    [{ throw: Object.assign(new TypeError('fetch failed'), { cause: { code: 'ENOTFOUND' } }) }, { status: 200, body: { ok: true } }, (r) => r.error === 'ENOTFOUND'],
    [{ throw: new DOMException('The operation was aborted due to timeout', 'TimeoutError') }, { status: 200, body: { ok: true } }, (r) => r.error === 'TimeoutError'],
    [{ status: 301, body: '' }, { status: 200, body: { ok: true } }, (r) => r.status === 301],
    [{ status: 200, body: { ok: false } }, { status: 200, body: { ok: true } }, (r) => r.status === 200]
  ];
  for (const [ready, health, why] of cases) {
    const d = probeDeps({ '/api/ready': ready, '/api/health': health });
    const out = await probe(d, PENV, NOW);
    const r = out.results.find((x) => x.check === 'ready');
    assert.equal(out.ok, false); assert.equal(r.ok, false); assert.ok(why(r), JSON.stringify(r));
    assert.equal(d.puts[0].data.find((x) => x.MetricName === 'ProbeOk' && x.Dimensions[1].Value === 'ready').Value, 0);
    // 连不上时没有延迟可记
    assert.equal(d.puts[0].data.some((x) => x.MetricName === 'ProbeLatencyMs'), r.status !== 0);
  }
});

test('uptime-probe：指标写不进去时记日志并抛出去（缺数据，告警照样叫）；PROBE_BASE_URL 只收 https://域名', async () => {
  const { probe } = await load('uptime-probe/index.mjs');
  const d = probeDeps({ '/api/ready': { status: 200, body: { ok: true } }, '/api/health': { status: 200, body: {} } }, { putErr: new Error('AccessDenied') });
  await assert.rejects(probe(d, PENV, NOW), /写指标/);
  assert.equal(d.logs.length, 1);
  for (const bad of ['', 'http://navi.example.jp', 'https://navi.example.jp/x?y', 'https://user:pw@navi.example.jp']) await assert.rejects(probe(probeDeps({}), { PROBE_BASE_URL: bad }, NOW), /PROBE_BASE_URL/, bad);
  assert.ok((await probe(probeDeps({ '/api/ready': { status: 200, body: { ok: true } }, '/api/health': { status: 200, body: {} } }), { PROBE_BASE_URL: 'https://navi.example.jp/' }, NOW)).ok);
});

test('两个函数只用 Lambda 运行时自带的 SDK（不进 package.json）、不在模块顶层 import（本机没有 SDK 也能测）；提交的 zip 就是现在的源码打出来的', async () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8'));
  assert.deepEqual(Object.keys(pkg.dependencies).sort(), ['pg', 'pg-boss']);
  for (const name of ['backup-lag', 'uptime-probe']) {
    const src = fs.readFileSync(path.join(DIR, name, 'index.mjs'), 'utf8');
    assert.doesNotMatch(src, /^import /m, name + '：SDK 用动态 import');
    for (const m of src.matchAll(/import\('([^']+)'\)/g)) assert.match(m[1], /^@aws-sdk\/client-(rds|cloudwatch)$/, name);
    assert.match(src, /export const handler = async/);
  }
  const { buildOne, zipPath, FUNCTIONS } = await load('build.mjs');
  assert.deepEqual(FUNCTIONS, ['backup-lag', 'uptime-probe']);
  for (const name of FUNCTIONS) {
    const want = buildOne(name), have = fs.readFileSync(zipPath(name));
    assert.ok(have.equals(want), name + '.zip 和源码对不上：跑 node deploy/aws/lambda/build.mjs');
    assert.deepEqual(buildOne(name), want, '打两次一样');
    // 包里只有 index.mjs，内容原样（不压缩）
    assert.equal(have.readUInt32LE(0), 0x04034b50); assert.equal(have.readUInt16LE(8), 0);
    const n = have.readUInt16LE(26);
    assert.equal(have.subarray(30, 30 + n).toString(), 'index.mjs');
    assert.ok(have.subarray(30 + n, 30 + n + have.readUInt32LE(18)).equals(fs.readFileSync(path.join(DIR, name, 'index.mjs'))));
  }
});
