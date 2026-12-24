// 高峰日的发信（2026-12-22 负责人同意的方案 A；docs/loadtest-2026-12.md 第 9 节）：发件箱先急后缓、几封同时发、每秒封数的上限对全部进程一起算、
// 对方限流时一起停。规则在 src/store-common.js 的 PRIO、GATE，src/store/*/mail.js 的 claimNext、takeMailSlot、mailThrottled 和 src/mailer.js 的 deliverOutbox。
// 没有特别说明的用例两种存储都跑（npm test 是 SQLite，npm run test:pg 是 PostgreSQL）；名字以 [pg] 开头的要两个连接池，只在 PostgreSQL 上跑。
// 时间：用假的时钟（clk.t）和假的“等一会儿”（把时钟往前拨），不看真实过了多久；要看真实时间的只核对“至少过了多久”，机器慢不会让它失败。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { createStore } = require('../src/store');
const { createApp } = require('../src/server');
const { createSender, mailConfig, deliverOutbox, smtpThrottled, retryAfterOf } = require('../src/mailer');
const { PRIO, PRIO_SQL, PRIO_LAST, reminderPrio, GATE, throttlePauseMs, CODE_TTL_MS } = require('../src/store-common');
const { taskSet } = require('../src/jobs');
const { createScheduler } = require('../src/scheduler');
const { openRaw, onPg } = require('./db-helper');
const { pgTarget, stopPg, newSchema, dropSchema } = require('./pg-helper');
test.after(() => stopPg());

const MIN = 60 * 1000, HOUR = 60 * MIN;
const T0 = Date.parse('2026-10-25T00:05:00Z'); // 日本时间 9:05，年末调整那天的第一轮
const yieldNow = () => new Promise((ok) => setImmediate(ok));
const dirs = [];
const tmpDb = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'zn-lane-')); dirs.push(d); return path.join(d, 'a.db'); };
test.after(() => dirs.forEach((d) => fs.rmSync(d, { recursive: true, force: true })));

// 一个 store 和假的时钟；sleep 把时钟往前拨
async function world(fn) {
  const clk = { t: T0 }, file = tmpDb();
  const store = createStore(file, { clock: () => clk.t });
  const w = {
    clk, store, file, logs: [],
    sleep: async (ms) => { clk.t += Math.max(0, Math.ceil(ms)); await yieldNow(); },
    put: (kind, to, more) => { clk.t += 1; return kind === 'pad' ? store.enqueuePad() : store.enqueueMail(Object.assign({ kind, to: to + '@example.com', subject: to, body: 'x' }, more)); },
    opts: (o) => Object.assign({ now: () => clk.t, sleep: w.sleep, log: (x) => w.logs.push(x) }, o)
  };
  try { await fn(w); } finally { await w.store.close(); }
}
const reminder = (daysLeft, dl) => ({ prio: reminderPrio(daysLeft, dl) });
// 真实发信那样的假 sender（dev: false：会经过闸）
const fake = (send) => ({ name: 'fake', dev: false, timeoutMs: 1000, send });
const throttle = (ms) => Object.assign(new Error('邮件接口返回 429（太快了）'), { throttled: true, retryAfterMs: ms == null ? null : ms });

// ---- 先后 ----
test('先后：提醒按“今天、明天、2 到 7 天”，每一档里真正的期限在前；一封里有几件事的按最急的一件', async () => {
  assert.deepEqual([[0, true], [0, false], [1, true], [1, false], [7, true], [7, false]].map((x) => reminderPrio(...x)), [2, 3, 4, 5, 6, 7]);
  assert.equal(PRIO_LAST, 7); assert.ok(PRIO.urgent < PRIO.provider && PRIO.provider < PRIO.reminder);
  await world(async (w) => {
    const u = await w.store.createUser('v');
    await w.store.bindEmail(u.id, 'li@example.com', 'v'); await w.store.setRemindOptIn(u.id, true);
    const it = (rkey, stage, dl) => ({ rkey, due: '2026-10-2' + stage, stage, daysLeft: stage, dl });
    const mail = () => ({ subject: 's', body: 'b' });
    await w.store.queueReminderMail(u.id, [it('a', 7, false)], [7, 1, 0], mail);
    await w.store.queueReminderMail(u.id, [it('b', 7, false), it('c', 1, true), it('d', 0, false)], [7, 1, 0], mail);
    await w.store.queueReminderMail(u.id, [it('e', 7, false), it('f', 1, true)], [7, 1, 0], mail);
    // 已经占过档的那条（d）不在这一封里：不算它的
    await w.store.queueReminderMail(u.id, [it('d', 0, false), it('g', 7, true)], [7, 1, 0], mail);
    assert.deepEqual((await w.store.listOutbox({})).map((m) => m.prio), [7, 3, 4, 6]);
  });
});

test('先后：验证码、账号安全的通知和占位行最先，再是服务商和账单，再是提醒；同一档按到时间的先后；maxPrio 以后的不取', async () => {
  await world(async (w) => {
    const ids = {};
    ids.later = await w.put('reminder', 'later', reminder(7, false));
    ids.week = await w.put('reminder', 'week', reminder(7, true));
    ids.tomorrow2 = await w.put('reminder', 'tomorrow2', reminder(1, false));
    ids.tomorrow = await w.put('reminder', 'tomorrow', reminder(1, true));
    ids.today2 = await w.put('reminder', 'today2', reminder(0, false));
    ids.today = await w.put('reminder', 'today', reminder(0, true));
    ids.old = await w.put('reminder', 'old'); // 旧进程写的：没有 prio，算在今天到期的那一档，宁早不晚
    ids.billing = await w.put('billing', 'billing');
    ids.pnotice = await w.put('pnotice', 'pnotice');
    ids.apply = await w.put('notice', 'apply', { prio: PRIO.provider });
    ids.code = await w.put('code', 'code');
    ids.pad = await w.put('pad');
    ids.notice = await w.put('notice', 'notice');
    ids.last = await w.put('last', 'last');
    const order = ['code', 'pad', 'notice', 'last', 'billing', 'pnotice', 'apply', 'today', 'old', 'today2', 'tomorrow', 'tomorrow2', 'week', 'later'];
    const nameOf = Object.fromEntries(Object.entries(ids).map(([k, v]) => [v, k]));
    const got = [];
    for (let i = 0; i < 4; i++) got.push(nameOf[(await w.store.claimNext(HOUR, PRIO.urgent)).id]);
    assert.equal(await w.store.claimNext(HOUR, PRIO.urgent), null, '最急的一档没有了就是没有，不往下取');
    for (;;) { const r = await w.store.claimNext(HOUR); if (!r) break; got.push(nameOf[r.id]); }
    assert.deepEqual(got, order);
  });
});

test('入驻申请的收到、审核结果这类通知算服务商那一档，不和验证码抢；账号安全的通知（新设备登录、令牌重新发放）算最急的', async () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'server.js'), 'utf8');
  const provider = src.split('\n').filter((l) => /enqueueMail\(\{ kind: 'notice'/.test(l));
  assert.ok(provider.length >= 1);
  for (const l of provider) assert.match(l, /prio: PRIO\.provider/, l.trim());
  assert.match(src, /createSessionWithMail\(c\.userId, 'recover', \{ userId: c\.userId, kind: 'notice', to/, '新设备登录的通知不写 prio：按 kind 算是最急的');
  for (const kind of ['pg', 'sqlite']) for (const l of fs.readFileSync(path.join(__dirname, '..', 'src', 'store', kind, 'providers.js'), 'utf8').split('\n')) if (/enqueueMail\(\{ kind: 'notice'/.test(l)) assert.match(l, /prio: PRIO\.provider/, l.trim());
});

test('索引、迁移和查询用同一个先后的式子；升级前的库补上列和索引以后，旧的行照样按 kind 排、发得出去', async () => {
  const sql = fs.readFileSync(path.join(__dirname, '..', 'src', 'pg', '009_outbox_lanes.sql'), 'utf8');
  assert.ok(sql.includes('CREATE INDEX outbox_lane ON outbox ((' + PRIO_SQL + '), next_try_at, created_at, seq) WHERE next_try_at IS NOT NULL;'), '009 号迁移里的式子要和 PRIO_SQL 一字不差');
  await world(async (w) => {
    await w.put('reminder', 'r1'); await w.put('code', 'c1'); await w.put('billing', 'b1');
    const raw = await openRaw(w.file);
    try {
      if (raw.kind === 'sqlite') {
        // 做成升级之前的样子：没有这一列和两个索引、没有 mail_gate
        await w.store.close();
        await raw.exec('DROP INDEX outbox_lane; DROP INDEX outbox_stale; DROP TABLE mail_gate; ALTER TABLE outbox DROP COLUMN prio');
        w.store = createStore(w.file, { clock: () => w.clk.t });
        assert.deepEqual(await w.store.readiness(), { ok: true, failed: [] });
      }
      // 滚动发布时旧进程写的行：语句里没有 prio 这一列
      const t = new Date(w.clk.t).toISOString();
      await raw.run("INSERT INTO outbox (id,user_id,kind,to_addr,subject,body,headers,status,tries,next_try_at,last_error,created_at,sent_at) VALUES ('old-1',NULL,'code','o@example.com','old','x',NULL,'queued',0,?,NULL,?,NULL)", t, t);
    } finally { await raw.close(); }
    const sent = [];
    assert.deepEqual(await deliverOutbox(w.store, fake(async (m) => { sent.push(m.subject); }), w.opts()), { sent: 4, failed: 0, dropped: 0 });
    assert.deepEqual(sent, ['c1', 'old', 'b1', 'r1']);
    await w.store.close(); w.store = createStore(w.file, { clock: () => w.clk.t });
    assert.deepEqual(await w.store.readiness(), { ok: true, failed: [] });
  });
});

// ---- 占位行 ----
test('占位行和验证码一样对待：同一档里按先后、过期的一起清掉、在闸上一样排时刻、占的位置一样久；对方限流时也一样等', async () => {
  await world(async (w) => {
    // 过期：两种都不再占到，占位行删掉
    await w.put('pad'); await w.put('code', 'c0');
    w.clk.t += CODE_TTL_MS + 1000;
    assert.equal(await w.store.claimNext(HOUR), null);
    const raw = await openRaw(w.file);
    try { assert.equal((await raw.get("SELECT COUNT(*) AS n FROM outbox WHERE kind='pad'")).n, 0); } finally { await raw.close(); }
    // 发三封验证码和“验证码、占位行、验证码”：从闸上排的时刻、占位置的时间都一样。发信要 300 毫秒（真的等，不走假时钟）
    const run = async (kinds) => {
      const slots = [], waits = [], take = w.store.takeMailSlot;
      for (const k of kinds) await w.put(k, 'c');
      w.store.takeMailSlot = async (o) => { const g = await take.call(w.store, o); slots.push([o.urgent, g.ok]); return g; };
      try { await deliverOutbox(w.store, sender, w.opts({ ratePerSec: 5, sleep: async (ms) => { waits.push(ms); await w.sleep(ms); } })); } finally { w.store.takeMailSlot = take; }
      return { slots, waits };
    };
    const sender = fake(() => new Promise((ok) => setTimeout(ok, 30)));
    const a = await run(['code', 'code', 'code']), b = await run(['code', 'pad', 'code']);
    assert.deepEqual(a.slots, b.slots, '排时刻的次数和急不急一样');
    assert.deepEqual(a.slots, [[true, true], [true, true], [true, true]]);
    assert.ok(b.waits.some((ms) => ms >= 20), '占位行也占了发一封那么久：' + b.waits.join(','));
    // 停着的时候：占位行也不处理，放回去
    await w.store.mailThrottled({ retryAfterMs: HOUR });
    for (const k of ['code', 'pad']) {
      await w.put(k, 'c');
      const r = await deliverOutbox(w.store, sender, w.opts({ maxPrio: 0 }));
      assert.deepEqual(r, { sent: 0, failed: 0, dropped: 0, paused: 1 }, k);
    }
  });
});

// ---- 还回去 ----
test('releaseMail：占下没发的放回原来的位置，不算试过；占的时间过了、别人接手了的不动', async () => {
  await world(async (w) => {
    await w.put('reminder', 'a', reminder(0, true)); await w.put('reminder', 'b', reminder(0, true));
    const r = await w.store.claimNext(MIN);
    assert.equal(r.subject, 'a');
    assert.equal(await w.store.releaseMail(r.id, r.lease), true);
    assert.equal(await w.store.releaseMail(r.id, r.lease), false, '已经还了');
    const again = await w.store.claimNext(MIN); assert.equal(again.id, r.id, '回到原来的位置');
    await w.store.claimNext(HOUR); // b
    w.clk.t += 2 * MIN; // 占的时间过了，别人接手
    const other = await w.store.claimNext(MIN); assert.equal(other.id, r.id);
    assert.equal(await w.store.releaseMail(again.id, again.lease), false, '不动别人占的');
    await w.store.releaseMail(other.id, other.lease, { afterMs: 5 * MIN, why: '太快了' });
    const m = (await w.store.listOutbox({})).find((x) => x.id === r.id);
    assert.equal(m.tries, 0); assert.equal(m.status, 'queued'); assert.equal(m.lastError, '太快了');
    assert.equal(Date.parse(m.nextTryAt), w.clk.t + 5 * MIN);
  });
});

// ---- 闸 ----
test('闸：相邻两封至少隔 1/上限 秒；验证码直接往后排，提醒只在快轮到时才排得上，所以验证码前面最多只有一小会儿的提醒', async () => {
  await world(async (w) => {
    const take = (urgent) => w.store.takeMailSlot({ ratePerSec: 10, urgent });
    assert.deepEqual([await take(true), await take(true), await take(true)].map((g) => [g.ok, g.waitMs]), [[true, 0], [true, 100], [true, 200]]);
    // 下一个时刻是 300 毫秒以后：提醒现在排不上，要等到只差 200 毫秒
    assert.deepEqual(await take(false), { ok: false, waitMs: 300 - GATE.lookaheadMs, paused: false, streak: 0 });
    w.clk.t += 100;
    let g = await take(false); assert.deepEqual([g.ok, g.waitMs], [true, 200]);
    assert.equal((await take(false)).ok, false, '提醒不能接着往后排');
    g = await take(true); assert.deepEqual([g.ok, g.waitMs], [true, 300], '验证码可以：前面只有那一封提醒');
    // 闲了很久不攒着：不会一下子发很多封
    w.clk.t += HOUR;
    assert.deepEqual([(await take(true)).waitMs, (await take(true)).waitMs], [0, 100]);
    // 不限速时不用等
    assert.deepEqual(await w.store.takeMailSlot({ ratePerSec: 0, urgent: false }), { ok: true, waitMs: 0, probe: false, token: 0 });
  });
});

test('闸：限流后大家一起停；同时被限的几封只算一次；停完先放一封去试，试成了才放开，又被限就停得更久，最多 5 分钟', async () => {
  assert.deepEqual([1, 2, 3, 4, 5, 6, 7, 8, 100].map((n) => throttlePauseMs(n) / 1000), [5, 10, 20, 40, 80, 160, 300, 300, 300]);
  assert.equal(throttlePauseMs(1, 2000), 2000, '第一次按对方说的'); assert.equal(throttlePauseMs(1, 0), GATE.minMs); assert.equal(throttlePauseMs(1, 100 * HOUR), HOUR, '最多一小时');
  assert.equal(throttlePauseMs(4, 2000), 40000, '连着被限时不短于自己算的');
  await world(async (w) => {
    const take = (urgent) => w.store.takeMailSlot({ ratePerSec: 10, urgent }), hit = (ms, token) => w.store.mailThrottled({ retryAfterMs: ms, token });
    const x = { own: false, ratePerSec: null };
    assert.deepEqual(await hit(7000), { ...x, pauseMs: 7000, retryMs: 7000, streak: 1, counted: true });
    assert.deepEqual(await hit(null), { ...x, pauseMs: 7000, retryMs: 7000, streak: 1, counted: false }, '同时发出去的另一封也被限：不再加');
    assert.deepEqual(await hit(9000), { ...x, pauseMs: 9000, retryMs: 9000, streak: 1, counted: false }, '对方要求更久的听它的');
    let g = await take(true); assert.deepEqual([g.ok, g.paused, g.waitMs], [false, true, 9000], '验证码也停');
    w.clk.t += 9000;
    g = await take(false); assert.deepEqual([g.ok, g.probe], [true, true]); const p1 = g.token;
    g = await take(true); assert.deepEqual([g.ok, g.paused], [false, true], '只有一封去试');
    assert.deepEqual(await hit(null, p1), { ...x, pauseMs: 10000, retryMs: 10000 + GATE.asideMs, streak: 2, counted: true }, '去试的那一封多等一会儿，让别的信先去试');
    w.clk.t += 10000;
    g = await take(true); assert.equal(g.probe, true);
    await w.store.mailProbeDone(false, g.token); // 是占位行，没有真的去试
    g = await take(true); assert.deepEqual([g.ok, g.probe], [true, true], '下一封去试');
    await w.store.mailProbeDone(true, g.token);
    g = await take(true); assert.deepEqual([g.ok, g.probe], [true, false], '放开了');
    assert.equal((await hit(null)).streak, 1, '重新从头算');
    // 去试的那一封没了下文（进程死了）：过一会儿换一封去试，不会永远停着
    w.clk.t += 5000; g = await take(true); assert.equal(g.probe, true); const dead = g.token;
    w.clk.t += GATE.probeMs; g = await take(true); assert.equal(g.probe, true);
    await w.store.mailProbeDone(true, dead); assert.equal((await take(true)).ok, false, '晚到的结果不算：这会儿在等的是另一封');
    // 去试的时候，另一封早就发出去的信带回来更长的暂停：不管去试的那一封怎么样，都不能把它抹掉
    assert.equal((await hit(10 * MIN)).pauseMs, 10 * MIN);
    for (const sent of [false, true]) { await w.store.mailProbeDone(sent, g.token); assert.equal((await take(true)).waitMs, 10 * MIN, '还停着'); }
    assert.equal((await hit(1000, g.token)).pauseMs, 10 * MIN, '去试的又被限也不缩短它');
    // MAIL_TIMEOUT_MS 设得比 probeMs 长时，等去试的那一封也等那么久
    w.clk.t += 10 * MIN; g = await w.store.takeMailSlot({ ratePerSec: 0, urgent: true, probeMs: MIN }); assert.equal(g.token, (w.clk.t + MIN) * 1000);
  });
});

test('闸：正常发着的时候被限一次，速度就降到七成，以后每分钟快一成、回到设的上限为止；停着的时间不算；去试的又被限不再降；最慢每秒 0.5 封', async () => {
  await world(async (w) => {
    const gap = async (rate) => { const a = await w.store.takeMailSlot({ ratePerSec: rate, urgent: true }), b = await w.store.takeMailSlot({ ratePerSec: rate, urgent: true }); assert.ok(a.ok && b.ok); return b.waitMs - a.waitMs; };
    const resume = async () => { const g = await w.store.takeMailSlot({ ratePerSec: 10, urgent: true }); assert.equal(g.probe, true); await w.store.mailProbeDone(true, g.token); };
    const near = (a, b, why) => assert.ok(Math.abs(a - b) <= 0.02, why + '：' + a + ' 应是 ' + b);
    near(await gap(10), 100, '没被限过');
    assert.equal((await w.store.mailThrottled({ retryAfterMs: 5 * MIN, ratePerSec: 10 })).ratePerSec, 7);
    w.clk.t += 5 * MIN; await resume(); w.clk.t += 1000;
    near(await gap(10), 100 / 0.7 * 1.1 ** (-1 / 60), '停了 5 分钟不算放快的时间');
    w.clk.t += MIN - 1000; near(await gap(10), 100 / 0.7 / 1.1, '一分钟快一成');
    near(await gap(2), 500, '设的上限本来就更慢：按设的');
    w.clk.t += 10 * MIN; near(await gap(10), 100, '回到设的上限就不再快');
    // 连着降：每次从眼下的速度算；去试的又被限不降（对方还没放开，和快慢无关）
    assert.equal((await w.store.mailThrottled({ ratePerSec: 10 })).ratePerSec, 7);
    w.clk.t += 5000; let g = await w.store.takeMailSlot({ ratePerSec: 10, urgent: true });
    assert.equal((await w.store.mailThrottled({ ratePerSec: 10, token: g.token })).ratePerSec, 7);
    w.clk.t += 10000; await resume();
    assert.equal((await w.store.mailThrottled({ ratePerSec: 10 })).ratePerSec, 4.9);
    for (let i = 0; i < 10; i++) { w.clk.t += 5000; await resume(); g = await w.store.mailThrottled({ ratePerSec: 10 }); }
    assert.equal(g.ratePerSec, GATE.slowestPerSec);
  });
});

// ---- 一轮 ----
test('同时发几封：最多 concurrency 封，每封只发一次，先急后缓；一封出错不影响别的', async () => {
  await world(async (w) => {
    for (let i = 0; i < 12; i++) await w.put('reminder', 'r' + i, reminder(7, true));
    for (let i = 0; i < 4; i++) await w.put('code', 'c' + i);
    let now = 0, max = 0; const sent = [];
    const sender = fake(async (m) => { now++; max = Math.max(max, now); sent.push(m.subject); await new Promise((ok) => setTimeout(ok, 15)); now--; if (m.subject === 'r5') throw new Error('rejected'); });
    assert.deepEqual(await deliverOutbox(w.store, sender, w.opts({ concurrency: 4 })), { sent: 15, failed: 1, dropped: 0 });
    assert.equal(max, 4); assert.equal(new Set(sent).size, 16); assert.equal(sent.length, 16);
    assert.deepEqual(sent.slice(0, 4).sort(), ['c0', 'c1', 'c2', 'c3']);
    assert.equal((await w.store.listOutbox({ status: 'queued' })).map((m) => m.subject + m.tries).join(), 'r51');
  });
});

test('一轮里发不出去的，到了重试的时间在同一轮里可以再试（发几个小时的时候不因为它停下）；次数照样有限', async () => {
  await world(async (w) => {
    await w.put('code', 'bad');
    for (let i = 0; i < 30; i++) await w.put('reminder', 'r' + i, reminder(7, true));
    const sent = [];
    const sender = fake(async (m) => { w.clk.t += MIN; sent.push(m.subject); if (m.subject === 'bad') throw new Error('rejected'); });
    const r = await deliverOutbox(w.store, sender, w.opts());
    assert.equal(r.sent, 30, '每封都发了：' + JSON.stringify(r));
    assert.ok(r.failed >= 2 && r.failed <= 6);
    assert.equal(new Set(sent.filter((x) => x !== 'bad')).size, 30);
  });
});

test('停机：不再占新的，占下还没发的放回去（不算试过），正在发的发完；预算到了照样是 more', async () => {
  await world(async (w) => {
    for (let i = 0; i < 8; i++) await w.put('reminder', 'r' + i, reminder(7, true));
    const ac = new AbortController(); let go; const gate = new Promise((ok) => { go = ok; }); const sent = [];
    const sender = fake(async (m) => { sent.push(m.subject); await gate; });
    const p = deliverOutbox(w.store, sender, { concurrency: 3, ratePerSec: 1, signal: ac.signal, now: () => w.clk.t, sleep: () => new Promise((ok) => (ac.signal.aborted ? ok() : ac.signal.addEventListener('abort', ok))) });
    while (!sent.length) await new Promise((ok) => setTimeout(ok, 5));
    ac.abort(); go();
    assert.deepEqual(await p, { sent: 1, failed: 0, dropped: 0, stopped: 1 });
    const box = await w.store.listOutbox({});
    assert.equal(box.filter((m) => m.status === 'sent').length, 1);
    for (const m of box.filter((x) => x.status === 'queued')) { assert.equal(m.tries, 0); assert.ok(Date.parse(m.nextTryAt) <= w.clk.t, '马上就能再占：' + m.nextTryAt); }
    // 预算：到了时间停下，结果里有 more；下一轮接着发
    const tick = fake(async () => { w.clk.t += 100; });
    assert.deepEqual(await deliverOutbox(w.store, tick, w.opts({ budgetMs: 250 })), { sent: 3, failed: 0, dropped: 0, more: 1 });
    assert.deepEqual(await deliverOutbox(w.store, tick, w.opts({ budgetMs: 10000 })), { sent: 4, failed: 0, dropped: 0 });
  });
});

test('一个循环里库出错：别的做完手上的就停，错误抛出去（任务由 pg-boss 重试），不会有邮件被发两次', async () => {
  await world(async (w) => {
    for (let i = 0; i < 6; i++) await w.put('reminder', 'r' + i, reminder(7, true));
    const claim = w.store.claimNext; let n = 0;
    w.store.claimNext = async (...a) => { if (++n === 4) throw new Error('库断了'); return claim.apply(w.store, a); };
    const sent = [];
    await assert.rejects(deliverOutbox(w.store, fake(async (m) => { sent.push(m.id); }), w.opts({ concurrency: 3 })), /库断了/);
    w.store.claimNext = claim;
    await deliverOutbox(w.store, fake(async (m) => { sent.push(m.id); }), w.opts());
    assert.equal(sent.length, 6); assert.equal(new Set(sent).size, 6);
  });
});

// ---- 限流 ----
test('对方限流：停一会儿再发，不算这封试过；停得久的话这一轮结束、没有 more；日志每停一次一行', async () => {
  await world(async (w) => {
    for (let i = 0; i < 6; i++) await w.put('reminder', 'r' + i, reminder(7, true));
    let left = 2; const at = [];
    const sender = fake(async (m) => { at.push([w.clk.t, m.subject]); if (left > 0) { left--; throw throttle(3000); } });
    const r = await deliverOutbox(w.store, sender, w.opts({ ratePerSec: 100 }));
    assert.deepEqual(r, { sent: 5, failed: 0, dropped: 0, throttled: 2 }, '去试又被限的那一封多等一会儿，这一轮里没有轮到');
    w.clk.t += GATE.asideMs; assert.deepEqual(await deliverOutbox(w.store, sender, w.opts({ ratePerSec: 100 })), { sent: 1, failed: 0, dropped: 0 });
    assert.ok(at[1][0] - at[0][0] >= 3000, '停了对方说的那么久'); assert.ok(at[2][0] - at[1][0] >= 10000, '去试的又被限：停得更久');
    assert.deepEqual(w.logs.map((l) => [l.msg, l.pauseMs, l.streak, l.ratePerSec]), [['mail.throttled', 3000, 1, 70], ['mail.throttled', 10000, 2, 70], ['mail.resumed', undefined, undefined, undefined]]);
    assert.ok(w.logs.every((l) => l.t && !JSON.stringify(l).includes('@')));
    assert.ok((await w.store.listOutbox({})).every((m) => m.status === 'sent' && m.tries === 1), '被限的那两次没有算进去');
    // 要停很久：这一轮就结束
    await w.put('reminder', 'x', reminder(7, true));
    assert.deepEqual(await deliverOutbox(w.store, fake(async () => { throw throttle(10 * MIN); }), w.opts({ budgetMs: 2 * MIN })), { sent: 0, failed: 0, dropped: 0, throttled: 1 });
    assert.deepEqual(await deliverOutbox(w.store, fake(async () => { throw new Error('不该发'); }), w.opts()), { sent: 0, failed: 0, dropped: 0 }, '那一封也推后了：没有到时间的');
    const c = await w.put('code', 'c');
    assert.deepEqual(await deliverOutbox(w.store, fake(async () => { throw new Error('不该发'); }), w.opts()), { sent: 0, failed: 0, dropped: 0, paused: 1 });
    const m = (await w.store.listOutbox({})).find((x) => x.id === c); assert.equal(m.tries, 0); assert.ok(Date.parse(m.nextTryAt) <= w.clk.t, '放回去了');
  });
});

test('几封同时发、只被限了一次：别的循环在这一轮里等去试的那一封，不会整轮停掉、白等到下一分钟', async () => {
  assert.ok(GATE.probeMs < 30 * 1000 && GATE.probeMs > 15 * 1000, '比 mailer.js 的 PAUSE_WAIT_MS 短，比默认的 MAIL_TIMEOUT_MS 长');
  await world(async (w) => {
    for (let i = 0; i < 20; i++) await w.put('reminder', 'r' + i, reminder(7, true));
    let n = 0; const sender = fake(async () => { n++; await new Promise((ok) => setTimeout(ok, 10)); if (n === 6) { n++; throw throttle(null); } });
    const r = await deliverOutbox(w.store, sender, w.opts({ concurrency: 4, ratePerSec: 50 }));
    assert.equal(r.paused, undefined); assert.equal(r.failed, 0); assert.equal(r.sent, 20);
  });
});
test('一直被限流的发信商：不会空转（一小时里最多试十几次），每次都有日志；排了 24 小时以后按普通的失败算，最后放弃', async () => {
  await world(async (w) => {
    for (let i = 0; i < 20; i++) await w.put('reminder', 'r' + i, reminder(7, true));
    let tries = 0; const sender = fake(async () => { tries++; throw throttle(null); });
    const end = w.clk.t + HOUR;
    while (w.clk.t < end) { const r = await deliverOutbox(w.store, sender, w.opts({ concurrency: 4, ratePerSec: 50, budgetMs: 2 * MIN })); assert.equal(r.failed, 0); assert.ok(!r.more, '没有 more，不会马上再来一轮'); w.clk.t += MIN; }
    assert.ok(tries >= 5 && tries <= 25, '一小时试了 ' + tries + ' 次');
    const counted = w.logs.filter((l) => l.msg === 'mail.throttled');
    assert.ok(counted.length >= 5 && counted.length <= tries); assert.ok(counted.at(-1).streak >= 6, '告警看的就是这个数');
    assert.ok((await w.store.listOutbox({})).every((m) => m.tries === 0 && m.status === 'queued'));
    // 24 小时以后还在被限的：算失败，有次数，不会永远转
    w.clk.t += 25 * HOUR;
    for (let i = 0; i < 2000 && (await w.store.listOutbox({ status: 'queued' })).length; i++) { await deliverOutbox(w.store, sender, w.opts({ budgetMs: 2 * MIN })); w.clk.t += 6 * MIN; }
    assert.ok((await w.store.listOutbox({})).every((m) => m.status === 'failed'));
  });
});

test('哪些应答算限流：HTTP 429、带 Retry-After 的 503；SMTP 的 421 和说到速率、限额的 4xx。信箱满了、灰名单、一般的拒绝不算', async () => {
  assert.equal(retryAfterOf('30'), 30000); assert.equal(retryAfterOf('Sun, 25 Oct 2026 00:06:00 GMT', T0), MIN); assert.equal(retryAfterOf('Sun, 25 Oct 2026 00:00:00 GMT', T0), 0);
  for (const v of ['', null, undefined, '-5', 'soon', '1.5']) assert.equal(retryAfterOf(v), null, String(v));
  for (const l of ['421 4.7.0 Try again later, closing connection', '421 Too many messages', '454 Throttling failure: Maximum sending rate exceeded.', '454 Throttling failure: Daily message quota exceeded', '450 4.7.1 Rate limit exceeded', '451 4.7.0 Too many messages, slow down', '550 5.4.5 Daily user sending quota exceeded']) assert.equal(smtpThrottled(l), true, l);
  for (const l of ['450 4.2.1 The user you are trying to contact is receiving mail at a rate that prevents delivery', '452 4.2.2 Mailbox full, quota exceeded', '451 4.7.1 Greylisting in action, please come back later', '450 4.7.1 Greylisted by rate policy', '454 4.7.0 Temporary authentication failure', '550 5.1.1 No such user', '552 5.2.2 Mailbox quota exceeded', '535 Authentication failed']) assert.equal(smtpThrottled(l), false, l);
  let status = 429, headers = { 'retry-after': '12' };
  const srv = http.createServer((req, res) => { req.resume(); res.writeHead(status, headers); res.end('{}'); });
  await new Promise((ok) => srv.listen(0, '127.0.0.1', ok));
  try {
    const s = createSender({ MAIL_SENDER: 'http', MAIL_FROM: 'a@example.jp', MAIL_HTTP_URL: 'http://127.0.0.1:' + srv.address().port + '/', MAIL_HTTP_KEY: 'k' });
    const err = () => s.send({ to: 'li@example.com', subject: 's', text: 't' }).then(() => null, (e) => [e.throttled, e.retryAfterMs, e.message]);
    assert.deepEqual(await err(), [true, 12000, '邮件接口返回 429（太快了）']);
    headers = {}; assert.deepEqual((await err()).slice(0, 2), [true, null]);
    status = 503; assert.deepEqual(await err(), [undefined, undefined, '邮件接口返回 503']);
    headers = { 'retry-after': '5' }; assert.deepEqual((await err()).slice(0, 2), [true, 5000]);
  } finally { srv.closeAllConnections(); srv.close(); }
});

test('SMTP 应答里的收件地址不算：地址是要验证码的人随便填的，填一个 quota@…、…@rate.example 不能让全部的信停下；对 RCPT TO 的应答只有说到策略、流量的才算', () => {
  const rc = (l, to) => smtpThrottled(l, { to, rcpt: true });
  for (const [to, l] of [
    ['quota@no-such-domain.example', '450 4.1.2 <quota@no-such-domain.example>: Recipient address rejected: Domain not found'],
    ['li@rate.example', '450 4.1.2 <li@rate.example>: Recipient address rejected: Domain not found'],
    ['daily.limit@example.com', '550 5.1.1 <daily.limit@example.com>: Recipient address rejected: User unknown'],
    ['sending.quota@example.com', '550 5.7.1 <sending.quota@example.com>: Recipient address rejected: Access denied'],
    ['li@too.many.example', '450 4.7.1 Service unavailable for too.many.example'],
    ['too.many@x.example', '450 4.7.1 policy says no to too.many at this host'],
    ['quota@x.example', '450 quota@x.example rejected'],
    ['li@example.com', '450 rate limit exceeded'] // 没有扩展状态码：分不出是说这个收件人还是说我们，对 RCPT TO 的不算
  ]) { assert.equal(rc(l, to), false, l); if (l[0] !== '4' || !/^450 rate/.test(l)) assert.equal(smtpThrottled(l, { to }), false, l); }
  for (const l of ['450 4.7.1 <li@example.com>: Recipient address rejected: Rate limit exceeded', '450 4.7.1 Error: too many recipients from 192.0.2.1', '421 4.7.0 <li@example.com> slow down', '550 5.4.5 Daily user sending quota exceeded', '452 4.5.3 Too many recipients', '450 4.7.1 <rate@rate.example>: Rate limit exceeded']) assert.equal(rc(l, 'rate@rate.example'), true, l);
  assert.equal(smtpThrottled('450 rate limit exceeded', { to: 'li@example.com' }), true, '别的几步的应答照旧');
  assert.equal(smtpThrottled('452 4.5.3 x', { to: 'a+(b)[c]*@example.com' }), false, '地址里的符号不会弄坏正则');
});

test('只有某一封总是被说太快、别的都发得出去：那一封按普通的失败算，不会让全部的信一直停着', async () => {
  await world(async (w) => {
    await w.put('code', 'bad');
    for (let i = 0; i < 600; i++) await w.put('reminder', 'r' + i, reminder(7, true));
    const sender = fake(async (m) => { if (m.subject === 'bad') throw throttle(null); });
    const t0 = w.clk.t, r = await deliverOutbox(w.store, sender, w.opts({ ratePerSec: 5, concurrency: 1 }));
    assert.equal(r.sent, 600); assert.ok(r.failed >= 1, '第二次起按普通的失败算');
    assert.ok(w.logs.filter((l) => l.msg === 'mail.throttled').length <= 2, JSON.stringify(w.logs));
    assert.ok(w.clk.t - t0 < 4 * MIN, '600 封、每秒 5 封本来要 2 分钟：' + (w.clk.t - t0) / 1000 + ' 秒');
    assert.ok((await w.store.listOutbox({})).find((m) => m.subject === 'bad').tries >= 1);
  });
});

test('每秒上限设得比对方真实的限额高：自己降到限额附近来回，不会一直“发一小串、停 5 秒”；日志的行数够告警数出来', async () => {
  await world(async (w) => {
    for (let i = 0; i < 1500; i++) await w.put('reminder', 'r' + i, reminder(7, true));
    // 对方任意 1 秒里只收 2 封，多的 429，不说等多久
    const ok = []; let refused = 0, sent = 0;
    const sender = fake(async () => { while (ok.length && ok[0] <= w.clk.t - 1000) ok.shift(); if (ok.length >= 2) { refused++; throw throttle(null); } ok.push(w.clk.t); sent++; });
    const t0 = w.clk.t;
    while (w.clk.t - t0 < 10 * MIN) { const r = await deliverOutbox(w.store, sender, w.opts({ ratePerSec: 5, budgetMs: 2 * MIN })); assert.equal(r.failed, 0, '被限的不算试过'); w.clk.t += 2000; }
    const perSec = sent / ((w.clk.t - t0) / 1000);
    assert.ok(perSec > 1.3 && perSec <= 2, '每秒 ' + perSec.toFixed(2) + ' 封，对方收 2 封');
    assert.ok(refused <= 20, '被拒 ' + refused + ' 次');
    assert.ok(w.logs.filter((l) => l.msg === 'mail.throttled').length >= 3);
  });
});

// ---- 排上时刻以后、发出去之前 ----
async function people(w, n, item) {
  const ids = [];
  for (let i = 0; i < n; i++) {
    const u = await w.store.createUser('v'); ids.push(u.id);
    await w.store.bindEmail(u.id, 'u' + i + '@example.com', 'v'); await w.store.setRemindOptIn(u.id, true);
    w.clk.t += 1;
    if (item) await w.store.queueReminderMail(u.id, [item], [7, 1, 0], () => ({ subject: 'u' + i, body: 'x' }));
  }
  return ids;
}
test('等时刻、等暂停的时候退订、关提醒、删号：手上那几封不再发，一封都不多', async () => {
  await world(async (w) => {
    const ids = await people(w, 8, { rkey: 'k', due: '2026-10-26', stage: 1, daysLeft: 1, dl: true });
    const token = (await w.store.remindTarget(ids[1])).unsubToken, sent = []; let n = 0, done = false;
    const sender = fake(async (m) => { if (++n === 1) throw throttle(25000); sent.push(m.subject); });
    const sleep = async (ms) => { while (!w.logs.length) await yieldNow(); /* 第一封有了结果才拨时钟 */ if (!done) { done = true; await w.store.unsubscribeByToken(token); await w.store.setRemindOptIn(ids[2], false); await w.store.deleteUser(ids[3]); } await w.sleep(ms); };
    const prepare = async (row) => ((await w.store.remindTarget(row.userId)) ? { subject: row.subject, text: 'y' } : null);
    const r = await deliverOutbox(w.store, sender, w.opts({ ratePerSec: 5, concurrency: 4, prepare, sleep }));
    assert.ok(done); assert.deepEqual(sent.sort(), ['u0', 'u4', 'u5', 'u6', 'u7']); assert.equal(r.sent, 5); assert.equal(r.failed, 0);
    const box = await w.store.listOutbox({}); assert.equal(box.filter((m) => m.status === 'dropped').length, 2); assert.ok(box.filter((m) => m.status === 'dropped').every((m) => m.to === '' && m.body === ''), '作废的没有留下地址和正文');
  });
});

test('已经排上时刻的验证码，等到时刻时又停了：不发，放回去', async () => {
  await world(async (w) => {
    for (let i = 0; i < 4; i++) await w.put('code', 'c' + i);
    const at = [];
    const r = await deliverOutbox(w.store, fake(async (m) => { at.push(m.subject); throw throttle(10 * MIN); }), w.opts({ ratePerSec: 1, concurrency: 4,
      sleep: async (ms) => { while (!w.logs.length) await yieldNow(); await w.sleep(ms); } })); // 另外三封排在 1、2、3 秒以后：等第一封有了结果才拨时钟
    assert.equal(at.length, 1, '停了以后一封都没有再发：' + at.join()); assert.equal(r.paused, 1); assert.equal(r.throttled, 1);
    assert.ok((await w.store.listOutbox({})).every((m) => m.status === 'queued' && m.tries === 0));
  });
});

test('等的时候过了半夜：发之前重新写，不会第二天还说“今天到期”；排得太久过了日子的另外记（mail.late），和办完了、退订的分开', async () => {
  await world(async (w) => {
    const sch = createScheduler({ store: w.store, clock: () => w.clk.t, appUrl: 'https://navi.example.jp' });
    w.clk.t = Date.parse('2026-11-01T00:05:00Z');
    const ids = await people(w, 6);
    for (const id of ids) await w.store.saveUser(Object.assign(await w.store.getUser(id), { profile: Object.assign((await w.store.getUser(id)).profile, { status: 'work', entry: '2025-01-10', addr: '2025-01-10', exp: '2026-11-01', ins: true }) }), 'profile.update', {});
    for (const id of ids) await w.store.addEvent(id, { type: 'move', date: '2026-10-18' }); // 搬家：14 天的期限也在 11 月 1 日
    assert.equal((await sch.runOnce()).mails, 6);
    // 23:59:40 去发，第一封被限 29 秒：等完已经是第二天
    w.clk.t = Date.parse('2026-11-01T14:59:40Z');
    const sent = []; let first = true;
    const o = { ratePerSec: 5, concurrency: 4, prepare: (row) => sch.prepare(row) };
    const r = await deliverOutbox(w.store, fake(async (m) => { if (first) { first = false; throw throttle(29000); } sent.push([new Date(w.clk.t).toISOString(), m.text]); }), w.opts(o));
    // 停之前已经在路上的一两封不算（PostgreSQL 上几个循环交错着走）；过了半夜，说“今天”的一封都不发
    assert.ok(sent.length <= 3 && sent.every(([at]) => at < '2026-11-01T15:00'), JSON.stringify(sent.map((x) => x[0])));
    const n = 6 - sent.length; assert.deepEqual(r, { sent: sent.length, failed: 0, dropped: n, throttled: 1, late: n });
    const late = w.logs.filter((l) => l.msg === 'mail.late'); assert.deepEqual(late.map((l) => [l.n, l.last]), [[n, n]]); assert.ok(!JSON.stringify(late).includes('@'));
    assert.ok((await w.store.listOutbox({ status: 'dropped' })).every((m) => m.lastError === '排得太久，过了日子' && m.body === ''));
    // 同一封再问一次：在留期满日改过了（办完了），搬家那一条还在，照样是晚了；两条都没有了才是“不需要”
    const box = (await w.store.listOutbox({ status: 'dropped' }))[0], row = { id: box.id, kind: 'reminder', userId: box.userId, to: (await w.store.remindTarget(box.userId)).email };
    const u = await w.store.getUser(box.userId); u.profile.exp = '2028-11-01'; await w.store.saveUser(u, 'profile.update', {});
    assert.deepEqual(await sch.prepare(row), { late: true, last: true });
    await w.store.deleteEvent(box.userId, (await w.store.listEvents(box.userId))[0].id);
    assert.equal(await sch.prepare(row), null);
  });
});

test('读写库出错不算这封信试过：闸问不成时放回去、这一轮结束；已经发出去的只是记不下来，再记一次，不会发两遍', async () => {
  await world(async (w) => {
    await w.put('reminder', 'a', reminder(7, true));
    let sends = 0; const sender = fake(async () => { sends++; }), boom = () => { throw new Error('canceling statement due to lock timeout'); };
    for (const k of ['takeMailSlot', 'mailCheck']) {
      const f = w.store[k]; w.store[k] = async () => boom();
      for (let i = 0; i < 8; i++) await assert.rejects(deliverOutbox(w.store, sender, w.opts({ ratePerSec: 5 })), /lock timeout/, k);
      w.store[k] = f;
      const m = (await w.store.listOutbox({}))[0]; assert.deepEqual([m.status, m.tries, Date.parse(m.nextTryAt) <= w.clk.t], ['queued', 0, true], k); assert.equal(sends, 0);
    }
    // 停过以后去试的那一封发成了，放开闸的那一句出错：信已经记成发出，不再发
    await w.store.mailThrottled({}); w.clk.t += 5000;
    const pd = w.store.mailProbeDone; w.store.mailProbeDone = async () => boom();
    await assert.rejects(deliverOutbox(w.store, sender, w.opts({ ratePerSec: 5 })), /lock timeout/); w.store.mailProbeDone = pd;
    w.clk.t += HOUR; await deliverOutbox(w.store, sender, w.opts({ ratePerSec: 5 })); assert.equal(sends, 1);
    // 记“发出”时出错一次：再记
    await w.put('reminder', 'b', reminder(7, true));
    const ms = w.store.markSent; let bad = 1; w.store.markSent = async (...a) => (bad-- > 0 ? boom() : ms.apply(w.store, a));
    assert.equal((await deliverOutbox(w.store, sender, w.opts({ ratePerSec: 5 }))).sent, 1); w.store.markSent = ms;
    w.clk.t += HOUR; await deliverOutbox(w.store, sender, w.opts()); assert.equal(sends, 2);
    assert.ok((await w.store.listOutbox({})).every((m) => m.status === 'sent' && m.tries === 1));
  });
});

test('一轮开始时几乎没有信、中途才排进来一大批：几个循环都会起来，不会一直一封一封地发', async () => {
  await world(async (w) => {
    await w.put('reminder', 'r', reminder(7, true));
    let now = 0, max = 0, go; const first = new Promise((ok) => { go = ok; }); let n = 0;
    const sender = fake(async () => { now++; max = Math.max(max, now); if (++n === 1) await first; else await new Promise((ok) => setTimeout(ok, 10)); now--; });
    const p = deliverOutbox(w.store, sender, w.opts({ concurrency: 4 }));
    while (!n) await new Promise((ok) => setTimeout(ok, 5));
    for (let i = 0; i < 24; i++) await w.put('reminder', 'r' + i, reminder(7, true));
    await new Promise((ok) => setTimeout(ok, 30)); go();
    assert.deepEqual(await p, { sent: 25, failed: 0, dropped: 0 }); assert.equal(max, 4);
  });
});

test('今天、明天到期的提醒按这一轮的快慢半夜之前发不完：每轮写一行 mail.behind；发得完、只剩 7 天前那一档的不写', async () => {
  await world(async (w) => {
    w.clk.t = Date.parse('2026-11-01T14:00:00Z'); // 日本时间 23:00
    const lines = async (n, stage, rate) => {
      w.logs.length = 0;
      for (let i = 0; i < n; i++) await w.put('reminder', 'r', reminder(stage, false));
      const ts = taskSet({ store: w.store, sender: fake(async () => { w.clk.t += 1000 / rate; }), clock: () => w.clk.t, outboxBudgetMs: 5000, log: (x) => w.logs.push(x) });
      const d0 = Date.now; Date.now = () => w.clk.t; // taskSet 的 deliverOutbox 用 Date.now
      try { assert.equal((await ts.outbox()).more, 1); } finally { Date.now = d0; }
      return w.logs.filter((l) => l.msg === 'mail.behind');
    };
    assert.deepEqual(await lines(300, 7, 0.02), [], '7 天前那一档第二天还能发');
    const [l] = await lines(200, 0, 0.02); assert.ok(l, '写了一行'); assert.ok(l.n > l.canSend && l.n >= 199); assert.equal(l.perSec, 0);
    assert.deepEqual(await lines(1000, 1, 100), []);
  });
});

test('升级时几个进程同时打开同一个旧库：后一个等前一个补完列，不报 duplicate column name', { timeout: 60000 }, async (t) => {
  if (onPg()) return t.skip('只有 SQLite 是打开库时补列（PostgreSQL 的迁移有 advisory lock）');
  const { DatabaseSync } = require('node:sqlite'), { spawn } = require('node:child_process');
  const file = tmpDb(); await createStore(file).close();
  const db = new DatabaseSync(file);
  db.exec('DROP INDEX outbox_lane; DROP INDEX outbox_stale; ALTER TABLE outbox DROP COLUMN prio; ALTER TABLE outbox DROP COLUMN limited_us; ALTER TABLE users DROP COLUMN version');
  // 拿最先补的那一列试（后面几列前面有别的写入，会先在那里等到锁；都用同一个 addCol）。这边像另一个进程那样正在补列、还没提交；那边先看到没有这一列，等到锁的时候列已经有了
  db.exec('BEGIN IMMEDIATE'); db.exec('ALTER TABLE users ADD COLUMN version INTEGER NOT NULL DEFAULT 0');
  const p = spawn(process.execPath, ['-e', "const s=require(process.argv[1]).createStore(process.argv[2]);s.readiness().then((r)=>{console.log(JSON.stringify(r));return s.close()})", path.join(__dirname, '..', 'src', 'store.js'), file], { env: Object.assign({}, process.env, { DATABASE_URL: '' }) });
  let out = '', errs = ''; p.stdout.on('data', (d) => { out += d; }); p.stderr.on('data', (d) => { errs += d; });
  const end = new Promise((ok) => p.on('close', ok));
  await new Promise((ok) => setTimeout(ok, 1500)); db.exec('COMMIT'); db.close();
  assert.equal(await end, 0, errs); assert.deepEqual(JSON.parse(out), { ok: true, failed: [] });
});

// ---- 设置 ----
test('设置：MAIL_CONCURRENCY、MAIL_RATE_PER_SEC 的默认值和范围；写错了服务器和 npm run jobs 不启动；本地方式不限速', () => {
  const real = { dev: false };
  assert.deepEqual(mailConfig({}, real), { concurrency: 4, ratePerSec: 5 });
  assert.deepEqual(mailConfig({ MAIL_CONCURRENCY: '', MAIL_RATE_PER_SEC: ' ' }, real), { concurrency: 4, ratePerSec: 5 });
  assert.deepEqual(mailConfig({ MAIL_CONCURRENCY: '20', MAIL_RATE_PER_SEC: '12.5' }, real), { concurrency: 20, ratePerSec: 12.5 });
  assert.deepEqual(mailConfig({ MAIL_CONCURRENCY: '20', MAIL_RATE_PER_SEC: '50' }, { dev: true }), { concurrency: 1, ratePerSec: 0 });
  for (const v of ['0', '51', '2.5', '-1', 'x', '1e1']) assert.throws(() => mailConfig({ MAIL_CONCURRENCY: v }, real), /MAIL_CONCURRENCY 须是 1 到 50 的整数/, v);
  for (const v of ['0', '0.05', '501', 'x', '-3', '1e2', 'Infinity']) assert.throws(() => mailConfig({ MAIL_RATE_PER_SEC: v }, real), /MAIL_RATE_PER_SEC 须是 0\.1 到 500 的数/, v);
  assert.throws(() => mailConfig({ MAIL_RATE_PER_SEC: 'x' }, { dev: true }), /MAIL_RATE_PER_SEC/, '本地方式时写错了也报');
  const { spawnSync } = require('node:child_process');
  for (const [f, why] of [['server.js', /邮件发送没有配置好：MAIL_RATE_PER_SEC/], ['jobs.js', /定时任务没有配置好：MAIL_RATE_PER_SEC/], ['scheduler.js', /提醒邮件没有配置好：MAIL_RATE_PER_SEC/], ['billing.js', /展示费没有配置好：MAIL_RATE_PER_SEC/]]) {
    const r = spawnSync(process.execPath, [path.join(__dirname, '..', 'src', f)], { env: Object.assign({}, process.env, { MAIL_SENDER: 'outbox', MAIL_RATE_PER_SEC: 'fast', DB_FILE: tmpDb(), PORT: '0' }), encoding: 'utf8', timeout: 20000 });
    assert.equal(r.status, 1, f); assert.match(r.stderr, why);
  }
});

// ---- 网页进程 ----
async function web(o) {
  const clk = { t: T0 };
  const app = createApp(Object.assign({ dbFile: tmpDb(), clock: () => clk.t, now: '2026-10-25', log: () => {}, appUrl: 'https://navi.example.jp' }, o));
  await new Promise((ok) => app.server.listen(0, '127.0.0.1', ok));
  const base = 'http://127.0.0.1:' + app.server.address().port;
  const call = async (method, p, body, token) => { const r = await fetch(base + p, { method, headers: Object.assign({ 'content-type': 'application/json' }, token ? { authorization: 'Bearer ' + token } : {}), body: body == null ? undefined : JSON.stringify(body) }); return { status: r.status, body: await r.json().catch(() => null) }; };
  return { app, clk, call, user: async () => (await call('POST', '/api/users', { accept: app.termsVersion })).body, stop: async () => { app.server.close(); app.server.closeAllConnections(); await app.store.close(); } };
}

test('网页进程：要验证码的请求只发最急的一档，不去碰积压的提醒；正在发积压的时候验证码也马上发', async () => {
  const sent = []; let hold = null;
  const sender = fake(async (m) => { sent.push(m.subject); if (hold && /^r/.test(m.subject)) await hold; });
  const w = await web({ sender, mail: { concurrency: 2, ratePerSec: 0 } });
  try {
    const u = await w.user();
    for (let i = 0; i < 20; i++) await w.app.store.enqueueMail({ kind: 'notice', prio: 7, to: 'r@example.com', subject: 'r' + i, body: 'x' });
    assert.equal((await w.call('POST', `/api/users/${u.id}/email`, { email: 'li@example.com', consent: true }, u.token)).status, 202);
    await w.app.settle();
    assert.equal(sent.length, 1); assert.match(sent[0], /验证码/);
    assert.equal((await w.app.store.listOutbox({ status: 'queued' })).length, 20, '别的都还在排队');
    // 找回一个没绑定过的邮箱（占位行）：一样只处理那一行
    assert.equal((await w.call('POST', '/api/auth/recover', { email: 'nobody@example.com' })).status, 202); await w.app.settle();
    assert.equal(sent.length, 1); assert.equal((await w.app.store.listOutbox({ status: 'queued' })).length, 20);
    // 定时任务那一轮正卡在两封上：验证码不排在它后面
    let go; hold = new Promise((ok) => { go = ok; });
    const all = w.app.deliver();
    while (sent.length < 3) await new Promise((ok) => setTimeout(ok, 5));
    const u2 = await w.user(); w.clk.t += MIN;
    await w.call('POST', `/api/users/${u2.id}/email`, { email: 'wang@example.com', consent: true }, u2.token);
    const until = Date.now() + 5000; while (sent.filter((x) => /验证码/.test(x)).length < 2 && Date.now() < until) await new Promise((ok) => setTimeout(ok, 5));
    assert.equal(sent.filter((x) => /验证码/.test(x)).length, 2, '积压还卡着的时候验证码已经发出去了');
    assert.equal(sent.filter((x) => /^r/.test(x)).length, 2);
    go(); assert.equal((await all).sent, 20);
  } finally { await w.stop(); }
});

test('网页进程停机：正在发的积压马上停、没发的放回去；刚要的验证码照样发出去', async () => {
  const sent = []; let first = true;
  const sender = fake(async (m) => { sent.push(m.subject); if (first && m.subject === 'r0') { first = false; await new Promise((ok) => setTimeout(ok, 100)); } });
  const w = await web({ sender, mail: { concurrency: 1, ratePerSec: 0 } });
  const u = await w.user();
  for (let i = 0; i < 50; i++) await w.app.store.enqueueMail({ kind: 'notice', prio: 7, to: 'r@example.com', subject: 'r' + i, body: 'x' });
  const all = w.app.deliver();
  while (!sent.length) await new Promise((ok) => setTimeout(ok, 5));
  await w.call('POST', `/api/users/${u.id}/email`, { email: 'li@example.com', consent: true }, u.token);
  const left = []; const close = w.app.store.close; w.app.store.close = async () => { left.push(...await w.app.store.listOutbox({ status: 'queued' })); return close.call(w.app.store); };
  await w.app.shutdown({ timeoutMs: 5000 });
  const r = await all;
  assert.equal(r.stopped, 1); assert.ok(sent.some((x) => /验证码/.test(x)), '验证码发出去了');
  const n = sent.filter((x) => /^r/.test(x)).length;
  assert.ok(n < 50, '积压没有接着发完'); assert.equal(left.length, 50 - n); assert.ok(left.every((m) => m.tries === 0));
});

test('任务队列的发件箱：把同时发几封、每秒封数、停机的信号都传下去（src/jobs.js 的 taskSet）', async () => {
  await world(async (w) => {
    for (let i = 0; i < 6; i++) await w.put('last', 'm' + i);
    let now = 0, max = 0; const rates = [], take = w.store.takeMailSlot;
    w.store.takeMailSlot = async (o) => { rates.push(o.ratePerSec); return take.call(w.store, o); };
    const ac = new AbortController();
    const ts = taskSet({ store: w.store, sender: fake(async () => { now++; max = Math.max(max, now); await new Promise((ok) => setTimeout(ok, 10)); now--; }), mail: { concurrency: 3, ratePerSec: 400 }, signal: ac.signal });
    assert.deepEqual(await ts.outbox(), { sent: 6, failed: 0, dropped: 0 });
    assert.equal(max <= 3, true); assert.ok(rates.length >= 6 && rates.every((x) => x === 400));
    await w.put('last', 'z'); ac.abort();
    assert.deepEqual(await ts.outbox(), { sent: 0, failed: 0, dropped: 0, stopped: 1 });
  });
});

// ==== 两个连接池（两台机器） ====
async function twoPools(t, fn, o) {
  const pg = await pgTarget(); if (!pg.url) { t.skip(pg.why); return; }
  const schema = newSchema();
  const stores = [0, 1].map(() => createStore(null, Object.assign({ backend: 'pg', databaseUrl: pg.url, schema, poolMax: 8 }, o)));
  try {
    await stores[0].ready(); await stores[1].ready();
    const raw = await openRaw2(pg.url, schema);
    try { await fn(stores, raw); } finally { await raw.end(); }
  } finally { for (const s of stores) await s.close(); await dropSchema(pg.url, schema); }
}
async function openRaw2(url, schema) { const { Client } = require('pg'); const c = new Client({ connectionString: url }); await c.connect(); await c.query('SET search_path TO "' + schema + '"'); return c; }
const fill = (raw, n, more) => raw.query(`INSERT INTO outbox (id,user_id,kind,to_addr,subject,body,headers,status,tries,next_try_at,last_error,created_at,sent_at,prio)
  SELECT 'q'||g, NULL, 'reminder', 'q'||g||'@example.com', 'q'||g, 'x', NULL, $2::text, 0, CASE WHEN $2::text='queued' THEN $3::text END, NULL, $3::text, NULL, 7 FROM generate_series($1::int, $1::int + ${(+n) - 1}) g`, [more && more.from || 1, more && more.status || 'queued', new Date().toISOString()]);

test('[pg] 两台机器同时发：每封只发一次；每秒封数的上限对两台合在一起算（用数据库的时钟）', { timeout: 60000 }, async (t) => {
  await twoPools(t, async (stores, raw) => {
    await fill(raw, 60);
    const sent = [], t0 = Date.now(), slots = [];
    for (const s of stores) { const take = s.takeMailSlot; s.takeMailSlot = async (o) => { const g = await take.call(s, o); if (g.ok) slots.push(1); return g; }; }
    const rs = await Promise.all(stores.map((s, i) => deliverOutbox(s, fake(async (m) => { sent.push({ i, id: m.id }); await new Promise((ok) => setTimeout(ok, 5)); }), { concurrency: 5, ratePerSec: 40 })));
    const ms = Date.now() - t0;
    assert.equal(sent.length, 60); assert.equal(new Set(sent.map((x) => x.id)).size, 60); assert.equal(rs[0].sent + rs[1].sent, 60);
    // 60 封、每秒 40 封：第一封和最后一封的时刻至少隔 59 × 25 毫秒（真实发出去只会更晚；留 100 毫秒给计时的误差）
    assert.ok(ms >= 59 * 25 - 100, '两台合在一起没有超过上限：' + ms + ' 毫秒');
    assert.equal(slots.length, 60);
    const g = (await raw.query('SELECT * FROM mail_gate')).rows; assert.equal(g.length, 1);
  });
});

test('[pg] 积压很多时要验证码：排在所有提醒前面，前面最多只有正在发的几封', { timeout: 60000 }, async (t) => {
  await twoPools(t, async (stores, raw) => {
    await fill(raw, 3000);
    const order = [], ac = new AbortController();
    const sender = fake(async (m) => { order.push(m.subject); await new Promise((ok) => setTimeout(ok, 20)); });
    const worker = deliverOutbox(stores[1], sender, { concurrency: 4, ratePerSec: 100, signal: ac.signal });
    const between = [];
    for (let i = 0; i < 8; i++) {
      while (order.length < 10 * (i + 1)) await new Promise((ok) => setTimeout(ok, 5));
      await stores[0].enqueueMail({ kind: 'code', to: 'c@example.com', subject: 'code' + i, body: 'x' });
      const at = order.length;
      await deliverOutbox(stores[0], sender, { ratePerSec: 100, maxPrio: PRIO.urgent });
      while (!order.includes('code' + i)) await new Promise((ok) => setTimeout(ok, 5)); // 可能是 worker 占到的
      const k = order.indexOf('code' + i); between.push(k - at);
    }
    ac.abort(); const r = await worker;
    // 闸上最多提前排 0.2 秒（20 封）加正在发的 4 封；机器再慢，提醒也排不到更前面。放宽到 60
    assert.ok(between.every((n) => n < 60), '验证码前面插进来的提醒：' + between.join(','));
    assert.equal(r.stopped, 1); assert.ok(order.filter((x) => /^q/.test(x)).length < 3000);
    assert.equal(new Set(order).size, order.length, '没有发两次的');
  });
});

test('[pg] 一台机器被限流，两台都停；停完只有一封去试', { timeout: 60000 }, async (t) => {
  await twoPools(t, async (stores, raw) => {
    await fill(raw, 40);
    let on = true; const at = [], logs = [];
    // 前面的都被限；第一次停过以后放开
    const sender = fake(async () => { at.push(Date.now()); await new Promise((ok) => setTimeout(ok, 10)); if (on) throw throttle(1500); });
    setTimeout(() => { on = false; }, 1000);
    const rs = await Promise.all(stores.map((s) => deliverOutbox(s, sender, { concurrency: 3, ratePerSec: 200, log: (x) => logs.push(x) })));
    const gaps = at.slice(1).map((x, i) => x - at[i]), big = Math.max(...gaps), k = gaps.indexOf(big);
    assert.ok(big >= 1300, '两台一起停了：最长的间隔 ' + big + ' 毫秒');
    assert.ok(k + 1 <= 12, '停之前最多是已经在发的、已经排上时刻的几封：' + (k + 1));
    assert.equal(logs.filter((l) => l.msg === 'mail.throttled').length, 1, '同时被限的几封只写一行');
    assert.equal(logs.filter((l) => l.msg === 'mail.resumed').length, 1);
    const st = (await raw.query("SELECT status, MAX(tries) AS tries, COUNT(*)::int AS n FROM outbox GROUP BY 1")).rows;
    assert.equal(rs[0].failed + rs[1].failed, 0); assert.ok(st.every((x) => x.tries <= 1), JSON.stringify(st));
  });
});

test('[pg] 占一封、发之前再看一眼、被限、清过期的、作废、还回去都只看几行（数还剩几封的只看排着的）：积压很多而统计信息还是旧的时候也走 outbox_lane、outbox_stale 和主键，不用 outbox_due', { timeout: 60000 }, async (t) => {
  await twoPools(t, async (stores, raw) => {
    await fill(raw, 60000, { status: 'sent' });
    await raw.query('VACUUM ANALYZE outbox');
    await fill(raw, 6000, { from: 100001 }); // 没有 ANALYZE：规划器以为没有几封在排队
    // 走 store 自己发出去的语句：auto_explain 不一定装了，这里把 pg 的语句截下来再 EXPLAIN
    const { Client } = require('pg'); const seen = new Map(), q0 = Client.prototype.query;
    Client.prototype.query = function (a, b, ...r) { const text = typeof a === 'string' ? a : a && a.text, values = Array.isArray(b) ? b : a && a.values; if (/outbox/.test(text || '') && !/^EXPLAIN/.test(text)) seen.set(text, values || []); return q0.call(this, a, b, ...r); };
    try {
      const s = stores[0];
      const a = await s.claimNext(MIN); await s.releaseMail(a.id, a.lease);
      const b = await s.claimNext(MIN); await s.markSent(b.id, true);
      const c = await s.claimNext(MIN); await s.markFailed(c.id, 'x');
      const d = await s.claimNext(MIN); await s.dropMail(d.id, 'x');
      await s.dropReminderMails('nobody', 'x');
      const e = await s.claimNext(MIN); assert.equal((await s.mailCheck(e.id, e.lease, 0)).mine, true);
      await s.mailThrottled({ id: e.id, ratePerSec: 5 });
      assert.equal(await s.mailDueBacklog(), 0, '7 天前那一档（7）不算');
    } finally { Client.prototype.query = q0; }
    await raw.query('UPDATE outbox SET prio=3 WHERE seq%2=0 AND next_try_at IS NOT NULL'); // 今天到期那一档；统计信息仍是旧的
    const due = await stores[0].mailDueBacklog(); assert.ok(due > 2900 && due <= 3000, String(due));
    assert.ok(seen.size >= 10, '截到了 ' + seen.size + ' 句'); for (const re of [/^SELECT EXISTS \(SELECT 1 FROM outbox/, /limited_us/, /^SELECT COUNT\(\*\) AS n FROM outbox/]) assert.ok([...seen.keys()].some((x) => re.test(x)), String(re));
    for (const [sql, values] of seen) {
      const plan = (await raw.query('EXPLAIN (FORMAT JSON) ' + sql, values)).rows[0]['QUERY PLAN'][0].Plan, nodes = [];
      (function walk(n) { nodes.push([n['Node Type'], n['Relation Name'], n['Index Name'], n['Index Cond']]); for (const x of n.Plans || []) walk(x); })(plan);
      for (const [type, rel, idx, cond] of nodes) {
        if (type === 'Seq Scan') assert.notEqual(rel, 'outbox', sql);
        assert.notEqual(idx, 'outbox_due', '用了 outbox_due（要把排队的全看一遍）：' + sql);
        if (idx === 'outbox_lane') assert.match(cond, /COALESCE\(prio/, '在 outbox_lane 上先按那一档找：' + sql);
      }
    }
  });
});
