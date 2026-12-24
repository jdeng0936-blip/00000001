// 压测的合成数据（tools/gen-dataset.js）像不像真的：在 PostgreSQL 上灌一个小库（3,000 个账号），跑 tools/dataset-check.js 的全部核对；
// 同样的参数再灌一份，两份每张表的内容一样；有数据的库拒绝再灌。前面几条不连库（提醒记录占档的算法、挑人的规则）。
// 要 PostgreSQL 的几条没有时跳过并说明原因（见 test/pg-helper.js）。docs/loadtest-2026-12.md 2026-12-15 那一节。
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { traitsOf, reminderRuns, withPastYears, markFrom, nowOf, nowArg, SPAN, WIN } = require('../tools/gen-dataset');
const dsCheck = require('../tools/dataset-check');
const { pgTarget, stopPg, newSchema, dropSchema, withClient } = require('./pg-helper');

const ROOT = path.join(__dirname, '..');
const DAY = 864e5;
test.after(() => stopPg());
async function pgOr(t) { const pg = await pgTarget(); if (!pg.url) { t.skip(pg.why); return null; } return pg.url; }

test('合成数据：重度用户约 1%，最近 30 天活跃的约三成（含最近 30 天注册的），序号越小注册得越早', () => {
  const N = 50000; let heavy = 0, active = 0, recent = 0, last = -1, heavyActive = 0;
  for (let i = 0; i < N; i++) {
    const t = traitsOf(1, N, i);
    assert.ok(t.frac > last && t.frac < 1); last = t.frac;
    if (t.heavy) heavy++;
    if (t.activeNow) active++;
    if (t.recent) recent++;
    if (t.heavy && t.activeNow) heavyActive++;
  }
  assert.ok(heavy > 0.008 * N && heavy < 0.012 * N, '重度用户 ' + heavy);
  assert.equal(heavyActive, heavy, '重度用户每一段都活跃（压测挑人时按比例挑得到）');
  assert.ok(active > 0.29 * N && active < 0.33 * N, '最近 30 天活跃的 ' + active);
  assert.ok(Math.abs(recent / N - WIN / SPAN) < 0.002, '最近 30 天注册的 ' + recent);
  assert.deepEqual(traitsOf(1, N, 123), traitsOf(1, N, 123), '同样的参数算出来一样');
});

test('合成数据的提醒记录：按“每小时一轮、日本时间 9 点以后”的稳态补出每一轮占的档，开提醒之前、“现在”之后的不占', () => {
  const now = nowOf('2026-12-15T03:00'); // 日本时间 12:00
  const it = (due) => ({ rkey: 'k' + due, due, tag: '在留' });
  // 很早就开了提醒：到期前 7 天（stage 7）、前 1 天、当天各占一档；今天 9 点那一轮已经跑过（今天到期的当天那一档已经占了），明天的还没有
  const runs = reminderRuns([it('2026-12-15'), it('2026-12-18'), it('2026-12-16')], Date.parse('2026-01-01T00:00:00Z'), now, 0);
  const claims = runs.flatMap((r) => r.claims.map((c) => [new Date(r.at).toISOString(), c.due, c.stage, c.skipped.join(',')]));
  assert.deepEqual(claims, [
    ['2026-12-08T00:00:00.000Z', '2026-12-15', 7, ''],
    ['2026-12-09T00:00:00.000Z', '2026-12-16', 7, ''],
    ['2026-12-11T00:00:00.000Z', '2026-12-18', 7, ''],
    ['2026-12-14T00:00:00.000Z', '2026-12-15', 1, ''],
    ['2026-12-15T00:00:00.000Z', '2026-12-15', 0, ''],
    ['2026-12-15T00:00:00.000Z', '2026-12-16', 1, '']
  ]);
  // 同一轮的几条合成一封：今天 9 点那一轮有两条
  assert.equal(runs.find((r) => r.at === Date.parse('2026-12-15T00:00:00Z')).claims.length, 2);
  // 前一天日本时间 14:20 才开的提醒：下一个整点（15:00）那一轮占当时的那一档，更早的档记成 skipped
  const late = reminderRuns([it('2026-12-15')], Date.parse('2026-12-14T05:20:00Z'), now, 0);
  assert.deepEqual(late.map((r) => [new Date(r.at).toISOString(), r.claims[0].stage, r.claims[0].skipped]), [['2026-12-14T06:00:00.000Z', 1, [7]], ['2026-12-15T00:00:00.000Z', 0, []]]);
  // 日本时间 23 点以后开的：第二天 9 点那一轮（这时还剩 1 天，占前 1 天那一档）；还没到的那一轮（加上这个账号在一轮里的先后）不占
  assert.deepEqual(reminderRuns([it('2026-12-16')], Date.parse('2026-12-14T14:30:00Z'), now, 0).map((r) => [new Date(r.at).toISOString(), r.claims[0].stage, r.claims[0].skipped]), [['2026-12-15T00:00:00.000Z', 1, [7]]]);
  assert.deepEqual(reminderRuns([it('2026-12-15')], now - 10 * DAY, Date.parse('2026-12-15T00:01:00Z'), 120e3).map((r) => r.claims[0].stage), [7, 1], '今天那一轮轮到这个账号时还没到“现在”');
  // 开提醒以前就过了的不占
  assert.deepEqual(reminderRuns([it('2026-11-01')], now - 10 * DAY, now, 0), []);
  // “每年”的往前一年、两年（rkey 一样）
  assert.deepEqual(withPastYears([{ rkey: 'y', due: '2027-11-01', tag: '每年' }, { rkey: 'z', due: '2027-03-01', tag: '在留' }]).map((x) => x.rkey + x.due), ['y2027-11-01', 'z2027-03-01', 'y2026-11-01', 'y2025-11-01']);
  // 这一条的数据（例如事件）开提醒以后才记下：从记下的那一刻以后的第一轮起才占档（12-10 日本时间 14:20 记的、12-15 到期：那天 15 点那一轮占 stage 7）
  const src = Object.assign(it('2026-12-15'), { from: Date.parse('2026-12-10T05:20:00Z') });
  assert.deepEqual(reminderRuns([src], Date.parse('2026-01-01T00:00:00Z'), now, 0).map((r) => [new Date(r.at).toISOString(), r.claims[0].stage]),
    [['2026-12-10T06:00:00.000Z', 7], ['2026-12-14T00:00:00.000Z', 1], ['2026-12-15T00:00:00.000Z', 0]]);
  // 年末调整、住民税（once）只占 7 天前那一档；最后两天才开的不占
  const one = Object.assign(it('2026-12-15'), { once: true });
  assert.deepEqual(reminderRuns([one], Date.parse('2026-01-01T00:00:00Z'), now, 0).map((r) => [new Date(r.at).toISOString(), r.claims[0].stage]), [['2026-12-08T00:00:00.000Z', 7]]);
  assert.deepEqual(reminderRuns([one], Date.parse('2026-12-12T05:20:00Z'), now, 0).map((r) => r.claims[0].stage), [7]); assert.deepEqual(reminderRuns([one], Date.parse('2026-12-14T05:20:00Z'), now, 0), []);
  // 确定申告的三档：2 月 16 日、3 月 8 日、3 月 15 日（和定时任务用同一个 windowsOf）；3 月 10 日才开的从第二档起。先后用的 daysLeft 是真的还剩几天
  const tax = { rkey: 't', due: '2027-03-15', tag: '每年', first: '2027-02-16', second: '2027-03-08' }, taxRuns = (on) => reminderRuns([tax], Date.parse(on), nowOf('2027-03-15T03:00'), 0).map((r) => { const c = r.claims[0]; return [new Date(r.at).toISOString().slice(5, 13), c.stage, c.daysLeft, c.early, c.skipped.join('')]; });
  assert.deepEqual(taxRuns('2027-01-01T00:00:00Z'), [['02-16T00', 7, 27, true, ''], ['03-08T00', 1, 7, false, ''], ['03-15T00', 0, 0, false, '']]);
  assert.deepEqual(taxRuns('2027-03-10T05:20:00Z'), [['03-10T06', 1, 5, false, '7'], ['03-15T00', 0, 0, false, '']]);
  assert.deepEqual(withPastYears([tax]).map((x) => [x.due, x.first, x.second].join(' ')), ['2027-03-15 2027-02-16 2027-03-08', '2026-03-15 2026-02-16 2026-03-08', '2025-03-15 2025-02-16 2025-03-08']);
  // 标了完成、点了“今年不用”（until）以后不再占
  assert.deepEqual(reminderRuns([Object.assign(it('2026-12-15'), { until: Date.parse('2026-12-10T00:00:00Z') })], Date.parse('2026-01-01T00:00:00Z'), now, 0).map((r) => r.claims[0].stage), [7]);
  // markFrom：引擎在 s 以前算不出这一条时 from 记成 s；只看会占档的、到期日附近的时刻
  const full = [it('2026-12-15'), it('2026-06-01')];
  const engineAt = (s) => s; // 假的“引擎”：s 以后才有 12-15 那一条
  const mailable = (s) => (s >= Date.parse('2026-12-10T05:20:00Z') ? [{ rkey: 'k2026-12-15', due: '2026-12-15' }] : []);
  const built = markFrom(full, new Set(['k2026-12-15|2026-12-15']), [Date.parse('2026-11-01T00:00:00Z'), Date.parse('2026-12-09T00:00:00Z'), Date.parse('2026-12-10T05:20:00Z')], engineAt, mailable);
  assert.equal(built, 2, '11-01 离到期日太远，不用建引擎');
  assert.equal(full[0].from, Date.parse('2026-12-09T00:00:00Z'));
  assert.equal(full[1].from, undefined, '不占档的不看');
  // --now 的写法：两个工具同一个检查
  assert.throws(() => nowArg('2026-12-15T03:00:00'), /--now/);
  assert.throws(() => require('../tools/gen-dataset').parseArgs(['--mute=101']), /--mute/); assert.equal(require('../tools/gen-dataset').parseArgs(['--mute=0']).mute, 0);
  assert.throws(() => dsCheck.parseArgs(['--now=2026-12-15T03:00:00']), /--now/);
  assert.equal(dsCheck.parseArgs(['--now=2026-12-15T03:00']).now, '2026-12-15T03:00');
});

function gen(url, schema, extra) {
  return spawnSync(process.execPath, [path.join(ROOT, 'tools', 'gen-dataset.js'), '--users=3000', '--seed=5', '--now=2026-12-15T03:00', '--jobs=2', '--batch=700'].concat(extra || []),
    { encoding: 'utf8', env: Object.assign({}, process.env, { DATABASE_URL: url, PG_SCHEMA: schema }), cwd: ROOT, timeout: 120000 });
}

test('合成数据（PostgreSQL，3,000 个账号）：tools/dataset-check.js 的每一项都过；同样的参数灌两遍内容一样；有数据的库拒绝再灌', async (t) => {
  const url = await pgOr(t); if (!url) return;
  const a = newSchema(), b = newSchema();
  try {
    const g1 = gen(url, a);
    assert.equal(g1.status, 0, g1.stderr);
    const out = JSON.parse(g1.stdout.trim().split('\n').pop());
    assert.equal(out.tables.users.rows, 3000);
    const ck = spawnSync(process.execPath, [path.join(ROOT, 'tools', 'dataset-check.js'), '--json', '--sample=1000'], { encoding: 'utf8', env: Object.assign({}, process.env, { DATABASE_URL: url, PG_SCHEMA: a }), cwd: ROOT, timeout: 120000 });
    const r = JSON.parse(ck.stdout);
    const failed = r.checks.filter((x) => !x.ok);
    assert.deepEqual(failed, [], '核对不过的项：' + JSON.stringify(failed));
    assert.equal(ck.status, 0);
    assert.equal(r.now, '2026-12-15T03:00:00.000Z', '“现在”从库里读出来，和生成时一样');
    const byName = (s) => r.checks.find((x) => x.name.includes(s));
    assert.ok(byName('rkey').matchPct >= 95, '在生成时的“现在”，到期的几乎都已经占过档');
    assert.equal(byName('rkey').wouldQueueNow.notExplainedByLastHour, 0, '没占的只有最近一小时才开提醒、才记下数据的');
    assert.ok(byName('rkey').claimsChecked > 100, '核对了占了档的提醒记录：' + byName('rkey').claimsChecked);
    assert.equal(byName('rkey').claimsBeforeSourceRecorded, 0, '没有数据还没记下就先占了档的');
    const Y = byName('rkey').yearly; assert.deepEqual([Y.onceAtOtherStages, Y.afterDone, Y.afterMute, Y.mutesWithoutOptIn], [0, 0, 0, 0], '每年的几件：' + JSON.stringify(Y)); assert.ok(Y.mutes > 20, '有人点过“今年不用”：' + Y.mutes);
    assert.ok(byName('对得上').lastDayVsMedianOf7 > 0.6 && byName('对得上').lastDayVsMedianOf7 < 1.5, '最近一天来过的人数和前几天差不多');
    assert.ok(byName('rkey').itemsInWindow > 20, '挑的账号里有 0 到 7 天内到期的提醒：' + byName('rkey').itemsInWindow);
    assert.ok(byName('ai_user_spend').expired.aiUserSpend > 0);
    // 再灌一份：除了自增的列（seq、id）和写进去的先后，每张表的内容一样
    const g2 = gen(url, b);
    assert.equal(g2.status, 0, g2.stderr);
    await withClient(url, async (c) => {
      const tables = (await c.query("SELECT table_name FROM information_schema.tables WHERE table_schema=$1 AND table_name <> 'schema_migrations' ORDER BY 1", [a])).rows.map((x) => x.table_name);
      assert.ok(tables.length >= 25);
      for (const tb of tables) {
        const cols = (await c.query("SELECT column_name FROM information_schema.columns WHERE table_schema=$1 AND table_name=$2 AND is_identity='NO' ORDER BY ordinal_position", [a, tb])).rows.map((x) => '"' + x.column_name + '"');
        const sum = async (s) => (await c.query('SELECT COUNT(*) AS n, md5(COALESCE(string_agg(x, \'\' ORDER BY x), \'\')) AS h FROM (SELECT md5(ROW(' + cols.join(',') + ')::text) AS x FROM "' + s + '"."' + tb + '") q')).rows[0];
        assert.deepEqual(await sum(b), await sum(a), tb + ' 两遍不一样');
      }
    });
    // 有数据的库拒绝再灌
    const g3 = gen(url, a);
    assert.notEqual(g3.status, 0);
    assert.match(g3.stderr, /users 表不是空的/);
  } finally { await dropSchema(url, a); await dropSchema(url, b); }
});
