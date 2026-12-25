// 确定申告的三封邮件：2 月 16 日（受理开始）、3 月 8 日、3 月 15 日（到期那天）。2026-12-23 负责人决定，docs/handoff/owner-inputs.md；3 月 14 日没有了。
// 每一封有自己的窗口（日本时间的日历日）：2 月 16 日到 3 月 7 日、3 月 8 日到 14 日、3 月 15 日，在窗口里才打开提醒的补当下的那一封。第一封离期限还有 7 天以上，单独一封，不和别的事合在一起。
// 账本里记成 7、1、0（1 是“第二封”，不是前一天）：不用迁移，退回旧版本不会发两封；新旧进程一起跑的那几分钟里有一种例外，见 docs/ops.md 的“第一次发布”。邮件不联网，从发件箱里读；时间用假的时钟拨。两种存储都跑（npm run test:pg）。
const test = require('node:test');
const assert = require('node:assert/strict');
const { createApp } = require('../src/server');
const { createScheduler, itemsOf, mailableOf, rkeyOf, jstDayMs, STAGES } = require('../src/scheduler');
const { createSender, deliverOutbox, TEXTS } = require('../src/mailer');
const { reminderPrio, mailLane, PRIO_LAST, retryMs } = require('../src/store-common');
const createEngine = require('../src/engine');

const WIDE = { max: 100000, windowMs: 3600000 }, DAY = 24 * 3600e3, APP = 'https://navi.example.jp';
const at = (jst) => Date.parse(jst + (jst.includes('T') ? '' : 'T12:00') + ':00+09:00');
const FAR = { status: 'work', entry: '2025-01-10', addr: '2025-01-10', exp: '2032-01-10', ins: true, lifeGoal: 'work' };
async function start(t0) {
  let t = at(t0);
  const app = createApp({ adminToken: 'adm', clock: () => t, signupLimit: WIDE, appUrl: APP });
  await new Promise((ok) => app.server.listen(0, '127.0.0.1', ok));
  const base = 'http://127.0.0.1:' + app.server.address().port;
  const call = async (method, p, body, token, headers) => {
    const r = await fetch(base + p, { method, headers: Object.assign(body && typeof body === 'object' ? { 'content-type': 'application/json' } : {}, token ? { authorization: 'Bearer ' + token } : {}, headers || {}), body: body ? (typeof body === 'string' ? body : JSON.stringify(body)) : undefined });
    const text = await r.text(); await app.settle();
    let json = null; try { json = text ? JSON.parse(text) : null; } catch (e) { /* 网页 */ }
    return { status: r.status, body: json, text, headers: r.headers };
  };
  let n = 0;
  const s = {
    app, call, store: app.store, now: () => t, set: (x) => { t = at(x); },
    user: async (profile, noMail) => {
      const u = (await call('POST', '/api/users', { accept: app.termsVersion })).body;
      const r = await call('PATCH', `/api/users/${u.id}/profile`, Object.assign({}, FAR, profile), u.token); assert.equal(r.status, 200, r.text);
      u.mail = 'yt' + (++n) + '@example.com';
      if (!noMail) { await app.store.bindEmail(u.id, u.mail, 'v', null, null); await app.store.setRemindOptIn(u.id, true); u.unsub = (await app.store.remindTarget(u.id)).unsubToken; }
      return u;
    },
    mails: async (u) => (await app.store.listOutbox({})).filter((m) => m.kind === 'reminder' && m.userId === u.id),
    // 一天一天跑，返回 [日子, 这天发出的正文]
    days: async (u, from, to) => {
      const out = [];
      for (let d = at(from); d <= at(to); d += DAY) {
        t = d; const seen = new Set((await s.mails(u)).filter((m) => m.status === 'sent').map((m) => m.id));
        await app.remind(); await app.deliver();
        for (const m of await s.mails(u)) if (m.status === 'sent' && !seen.has(m.id)) out.push([new Date(d + 9 * 3600e3).toISOString().slice(0, 10), m.body]);
      }
      return out;
    },
    skip: (u, y, undo, method) => call(method || 'POST', '/api/tax-skip?t=' + (u.unsub || u) + '&y=' + y + (undo ? '&undo=1' : '')),
    stop: async () => { await app.deliver(); app.server.close(); app.server.closeAllConnections(); await app.store.close(); }
  };
  return s;
}
const TAX = /确定申告截止/;
const has = (list, re) => list.filter(([, b]) => re.test(b)).map(([d]) => d);
const left = (list, d) => +(/3月15日（还有 (\d+) 天）/.exec(list.find((x) => x[0] === d)[1]) || [])[1];
const eng = (now, x) => createEngine(Object.assign({ now, profile: FAR, done: {} }, x));
const taxOf = (when, x) => itemsOf(eng(at(when), x), at(when)).filter((it) => it.topic === 'kakutei').map((it) => [it.daysLeft, it.stage, (it.later || []).map((d) => d.slice(5)).join(' '), !!it.early]);
const taxDone = (s, u, on) => s.call('PUT', `/api/users/${u.id}/tasks/4-5/done`, { done: on }, u.token);
const taxRows = async (s, u) => (await s.store.listReminderSends(u.id)).filter((r) => r.due.endsWith('-03-15')).map((r) => [r.stage, r.status]);

test('哪一天是哪一封（日本时间零点换）：2 月 16 日到 3 月 7 日第一封，3 月 8 日到 14 日第二封，3 月 15 日最后一封；闰年日子一样；只有确定申告带 first、second', () => {
  const A = '03-08 03-15', B = '03-15';
  assert.deepEqual(taxOf('2027-02-15T23:59'), []); assert.deepEqual(taxOf('2027-02-16T00:00'), [[27, 7, A, true]]);
  assert.deepEqual(taxOf('2027-03-07T23:59'), [[8, 7, A, true]]); assert.deepEqual(taxOf('2027-03-08T00:00'), [[7, 1, B, false]]);
  assert.deepEqual(taxOf('2027-03-13T23:59'), [[2, 1, B, false]]); assert.deepEqual(taxOf('2027-03-14T00:00'), [[1, 1, B, false]]); assert.deepEqual(taxOf('2027-03-14T23:59'), [[1, 1, B, false]]);
  assert.deepEqual(taxOf('2027-03-15T00:00'), [[0, 0, '', false]]); assert.deepEqual(taxOf('2027-03-15T23:59'), [[0, 0, '', false]]);
  assert.deepEqual(taxOf('2027-03-16T00:00'), []);
  assert.deepEqual(taxOf('2028-02-15T23:59'), []); assert.deepEqual(taxOf('2028-02-16T00:00'), [[28, 7, A, true]]); assert.deepEqual(taxOf('2028-02-29'), [[15, 7, A, true]]);
  assert.deepEqual(taxOf('2028-03-07T23:59'), [[8, 7, A, true]]); assert.deepEqual(taxOf('2028-03-08T00:00'), [[7, 1, B, false]]); assert.deepEqual(taxOf('2028-03-15T00:00'), [[0, 0, '', false]]);
  // 邮件里换了说法，去重用的仍是原来那句话（旧版本认得）
  const tx = itemsOf(eng(at('2027-02-16')), at('2027-02-16')).find((x) => x.topic === 'kakutei'); assert.equal(tx.rkey, rkeyOf('每年', '确定申告截止（需要申告的人）：2月16日起受理，纳税期限同日')); assert.match(tx.txt, /申告和纳税的期限都是3月15日/);
  const e = eng(at('2027-02-16'), { profile: Object.assign({}, FAR, { ins: false, exp: '2027-06-20' }), events: [{ id: 'a', type: 'move', date: '2027-02-10' }] });
  const l = e.reminders(); assert.ok(l.length >= 5); assert.deepEqual(l.filter((r) => r.first || r.second).map((r) => [r.topic, r.date, r.first, r.second]), [['kakutei', '2027-03-15', '2027-02-16', '2027-03-08']]);
});

test('一整季一天一天跑：2 月 16 日、3 月 8 日、3 月 15 日各一封，3 月 14 日没有，剩几天写得对；闰年一样；别的年份、别的提醒的日子不变', async () => {
  const s = await start('2027-01-20');
  try {
    const u = await s.user({ ins: false, age: false, city: 'other' }); // 不带年金、国保、住民税的缴费提醒，只看确定申告和事件
    await s.store.addEvent(u.id, { type: 'move', date: '2027-02-28' }); // 期限 3 月 14 日
    const y1 = await s.days(u, '2027-02-01', '2027-03-20');
    assert.deepEqual(has(y1, TAX), ['2027-02-16', '2027-03-08', '2027-03-15']); assert.deepEqual([left(y1, '2027-02-16'), left(y1, '2027-03-08')], [27, 7]);
    assert.deepEqual(has(y1, /搬进新住址/), ['2027-03-07', '2027-03-13', '2027-03-14']); assert.deepEqual(y1.map((x) => x[0]), ['2027-02-16', '2027-03-07', '2027-03-08', '2027-03-13', '2027-03-14', '2027-03-15']);
    const b = y1.find((x) => x[0] === '2027-02-16')[1];
    assert.match(b, /后面还有两封邮件，3月8日和3月15日各一封。选了“我今年不用申告”/); assert.match(b, /tax-skip\?t=/); assert.match(b, /离期限还有一段时间/); assert.match(b, /2月16日起受理；申告和纳税的期限都是3月15日/); assert.doesNotMatch(b, /期限同日/, '2 月 16 日收到，会被看成当天要纳税'); assert.doesNotMatch(b, /快到期/);
    const c = y1.find((x) => x[0] === '2027-03-08')[1], z = y1.find((x) => x[0] === '2027-03-15')[1];
    assert.match(c, /下面的事快到期限了：/); assert.match(c, /后面还有一封邮件，3月15日发。选了“我今年不用申告”，或者办完以后在应用里把任务“年末调整和确定申告”标成已完成的，就不再发。/); assert.match(c, /tax-skip\?t=/);
    assert.match(z, /3月15日（今天到期）/); assert.doesNotMatch(z, /后面还有/); assert.match(z, /tax-skip\?t=/);
    assert.deepEqual((await taxRows(s, u)).sort(), [[0, 'sent'], [1, 'sent'], [7, 'sent']]);
    const rest = await s.days(u, '2027-03-21', '2028-03-20');
    assert.deepEqual(has(rest, /^   住民税：/m), ['2027-05-25']); assert.deepEqual(has(rest, /年末调整：/), ['2027-10-25']);
    assert.deepEqual(has(rest, TAX), ['2028-02-16', '2028-03-08', '2028-03-15']); assert.deepEqual([left(rest, '2028-02-16'), left(rest, '2028-03-08')], [28, 7]);
    assert.match(rest.find((x) => x[0] === '2028-02-16')[1], /3月8日和3月15日各一封/);
  } finally { await s.stop(); }
});

test('窗口里才打开提醒的：马上补当下的那一封，只一封，天数是当下的；更早的不补', async () => {
  const s = await start('2027-02-15');
  try {
    for (const [on, want, n] of [['2027-02-15', ['2027-02-16', '2027-03-08', '2027-03-15']], ['2027-02-25', ['2027-02-25', '2027-03-08', '2027-03-15'], 18], ['2027-03-07', ['2027-03-07', '2027-03-08', '2027-03-15'], 8],
      ['2027-03-08', ['2027-03-08', '2027-03-15'], 7], ['2027-03-10', ['2027-03-10', '2027-03-15'], 5], ['2027-03-14', ['2027-03-14', '2027-03-15']], ['2027-03-15', ['2027-03-15']]]) {
      s.set(on); const u = await s.user(), got = await s.days(u, on, '2027-03-16');
      assert.deepEqual(has(got, TAX), want, on); if (n) assert.equal(left(got, on), n, on);
      // 3 月 14 日才发的第二封：明天到期；说明里照样写后面还有一封
      if (on === '2027-03-14') { const m = (await s.mails(u)).find((x) => /明天/.test(x.body)); assert.equal(m.subject, '【在留导航】有 1 件事明天到期'); assert.match(m.body, /3月15日（明天到期）/); assert.match(m.body, /后面还有一封邮件，3月15日发/); assert.equal(m.prio, reminderPrio(1, true)); }
      const st = Object.fromEntries(await taxRows(s, u)); assert.deepEqual(st, on < '2027-03-08' ? { 7: 'sent', 1: 'sent', 0: 'sent' } : on < '2027-03-15' ? { 7: 'skipped', 1: 'sent', 0: 'sent' } : { 7: 'skipped', 1: 'skipped', 0: 'sent' }, on);
    }
  } finally { await s.stop(); }
});

test('窗口里改回来：当下那一封没收到过的，取消“今年不用”、取消完成以后补上；收到过的不再发一遍；一直不用的一封都没有', async () => {
  const s = await start('2027-02-01');
  try {
    for (const [off, on] of [[(u) => s.skip(u, 2027), (u) => s.skip(u, 2027, true)], [(u) => taxDone(s, u, true), (u) => taxDone(s, u, false)]]) {
      s.set('2027-02-01'); const a = await s.user(), b = await s.user(), c = await s.user(); await off(a); await off(c);
      const got = { a: [], b: [] }, go = async (f, t) => { for (let d = at(f); d <= at(t); d += DAY) { const day = new Date(d + 9 * 3600e3).toISOString().slice(0, 10); got.a.push(...await s.days(a, day, day)); got.b.push(...(await s.mails(b)).filter((m) => m.status === 'sent' && Date.parse(m.sentAt) === d).map((m) => [day, m.body])); } };
      await go('2027-02-14', '2027-02-20'); assert.deepEqual(has(got.a, TAX), []); assert.deepEqual(has(got.b, TAX), ['2027-02-16']);
      s.set('2027-02-20T20:00'); await off(b); await go('2027-02-21', '2027-02-28'); s.set('2027-02-28T20:00'); await on(a); await on(b);
      await go('2027-03-01', '2027-03-16');
      assert.deepEqual(has(got.a, TAX), ['2027-03-01', '2027-03-08', '2027-03-15']); assert.equal(left(got.a, '2027-03-01'), 14);
      assert.deepEqual(has(got.b, TAX), ['2027-02-16', '2027-03-08', '2027-03-15']); assert.equal((await s.mails(c)).length, 0);
      // 第二封的窗口：d 在 3 月 5 日说不用、10 日改回来，当天补第二封（还有 5 天）；e 收到了第二封以后说不用、又改回来，不再发一遍；f 11 日说不用，15 日的不发
      s.set('2027-02-15'); const d = await s.user(), e = await s.user(), f = await s.user(), at3 = { d: [], e: [], f: [] };
      const go3 = async (from, to) => { for (let t = at(from); t <= at(to); t += DAY) { const day = new Date(t + 9 * 3600e3).toISOString().slice(0, 10); at3.d.push(...await s.days(d, day, day)); for (const [k, u] of [['e', e], ['f', f]]) at3[k].push(...(await s.mails(u)).filter((m) => m.status === 'sent' && Date.parse(m.sentAt) === t).map((m) => [day, m.body])); } };
      await go3('2027-02-16', '2027-03-05'); s.set('2027-03-05T20:00'); await off(d); await go3('2027-03-06', '2027-03-09'); s.set('2027-03-09T20:00'); await off(e); await off(f); await go3('2027-03-10', '2027-03-10'); s.set('2027-03-10T09:00'); await on(d); await on(e); s.set('2027-03-10T13:00');
      await go3('2027-03-10', '2027-03-16');
      assert.deepEqual(has(at3.d, TAX), ['2027-02-16', '2027-03-10', '2027-03-15']); assert.equal(left(at3.d, '2027-03-10'), 5); assert.deepEqual(has(at3.e, TAX), ['2027-02-16', '2027-03-08', '2027-03-15']); assert.deepEqual(has(at3.f, TAX), ['2027-02-16', '2027-03-08']);
    }
  } finally { await s.stop(); }
});

test('排久了：第一封 3 月 7 日 24 点以前、第二封 3 月 14 日 24 点以前都照发，天数是当下的；过了就不发这一封（记成来不及，后面还有），最后一封过了当天就没有了', async () => {
  const s = await start('2027-02-16T10:00');
  try {
    const u = await s.user(), sch = createScheduler({ store: s.store, clock: s.now, appUrl: APP }); assert.equal((await sch.runOnce()).mails, 1);
    const rowOf = async () => { const m = (await s.mails(u)).filter((x) => x.status === 'queued').pop(); return { id: m.id, kind: 'reminder', userId: u.id, to: u.mail, prio: m.prio }; };
    const check = async (row, days, note, keep) => { for (const [d, n, subj] of days) { s.set(d); const p = await sch.prepare(row); assert.match(p.text, n === 1 ? /3月15日（明天到期）/ : new RegExp('3月15日（还有 ' + n + ' 天）')); assert.equal(p.subject, '【在留导航】有 1 件事' + subj, d); assert.match(p.text, note); assert.equal(p.keepUntil, at(keep)); assert.equal((await sch.runOnce()).mails, 0, '不另排一封 ' + d); } };
    const one = await rowOf(); assert.equal(one.prio, PRIO_LAST);
    await check(one, [['2027-02-16', 27, '要留意'], ['2027-03-01', 14, '要留意'], ['2027-03-07T23:59', 8, '要留意']], /后面还有两封邮件，3月8日和3月15日各一封/, '2027-03-08T00:00');
    s.set('2027-03-08T00:00'); assert.deepEqual(await sch.prepare(one), { late: true, last: false }); s.set('2027-03-13T12:00'); assert.deepEqual(await sch.prepare(one), { late: true, last: false }); s.set('2027-03-20T12:00'); assert.deepEqual(await sch.prepare(one), { late: true, last: false });
    s.set('2027-03-08T09:00'); assert.equal((await sch.runOnce()).mails, 1); await s.store.dropMail(one.id, '排得太久，过了日子');
    const two = await rowOf(); assert.equal(two.prio, reminderPrio(7, true), '离到期还有 7 天：不在“明天到期”那一档');
    await check(two, [['2027-03-08T09:10', 7, '快到期限'], ['2027-03-10', 5, '快到期限'], ['2027-03-13T23:59', 2, '快到期限'], ['2027-03-14T00:00', 1, '明天到期'], ['2027-03-14T23:59', 1, '明天到期']], /后面还有一封邮件，3月15日发/, '2027-03-15T00:00');
    s.set('2027-03-15T00:00'); assert.deepEqual(await sch.prepare(two), { late: true, last: false }); s.set('2027-03-16T12:00'); assert.deepEqual(await sch.prepare(two), { late: true, last: false });
    s.set('2027-03-15T09:00'); assert.equal((await sch.runOnce()).mails, 1); await s.store.dropMail(two.id, '排得太久，过了日子');
    const three = await rowOf(); s.set('2027-03-15T23:59'); const p = await sch.prepare(three); assert.match(p.text, /3月15日（今天到期）/); assert.doesNotMatch(p.text, /后面还有/); assert.equal(p.subject, '【在留导航】有 1 件事今天到期');
    s.set('2027-03-16T00:00'); assert.deepEqual(await sch.prepare(three), { late: true, last: true });
    // 排着的时候标了完成的，过了日子也不算来不及
    s.set('2027-03-07'); const v = await s.user(); await sch.runOnce(); const m = (await s.mails(v))[0]; await taxDone(s, v, true); s.set('2027-03-08T12:00'); assert.equal(await sch.prepare({ id: m.id, kind: 'reminder', userId: v.id, to: v.mail }), null);
  } finally { await s.stop(); }
});

test('发信商坏了几天：恢复以后补上，只一封，天数对；别的事由它自己的那封来说', async () => {
  const s = await start('2027-02-16T09:05');
  try {
    let down = true; const got = [];
    const sender = { name: 'fake', dev: true, send: async (m) => { if (down) throw new Error('连不上'); got.push([m.to, m.text]); } };
    const sch = createScheduler({ store: s.store, clock: s.now, appUrl: APP }), hour = async () => { await sch.runOnce(); await deliverOutbox(s.store, sender, { now: s.now, prepare: (r) => sch.prepare(r), log: () => {} }); };
    const a = await s.user(), b = await s.user(); await s.store.addEvent(b.id, { type: 'move', date: '2027-02-06' }); // 期限 2 月 20 日
    const T0 = at('2027-02-16T09:05'), iso = (t) => new Date(t + 9 * 3600e3).toISOString().slice(0, 16);
    for (let t = T0; t < T0 + 60 * 3600e3; t += 3600e3) { s.set(iso(t)); await hour(); }
    assert.deepEqual(await taxRows(s, a), [[7, 'queued']]); assert.deepEqual((await s.mails(b)).map((m) => m.status).sort(), ['failed', 'queued'], '搬家那封照旧试 5 次');
    s.set('2027-02-19T09:05'); down = false;
    for (let t = at('2027-02-19T09:05'); t < at('2027-02-21T09:05'); t += 3600e3) { s.set(iso(t)); await hour(); }
    const of = (u) => got.filter((x) => x[0] === u.mail).map((x) => x[1]);
    assert.equal(of(a).length, 1); assert.match(of(a)[0], /3月15日（还有 2[45] 天）/);
    assert.equal(of(b).filter((x) => TAX.test(x)).length, 1); for (const x of of(b)) if (TAX.test(x)) assert.doesNotMatch(x, /搬家/);
    assert.equal(of(b).filter((x) => /搬进新住址.*/.test(x)).length, 2, '前一天、当天各一封');
    // 一直坏到 3 月 8 日以后：第一封放弃，第二封照排
    down = true; s.set('2027-02-22'); const c = await s.user();
    for (let t = at('2027-02-22T09:05'); t < at('2027-03-08T12:00'); t += 6 * 3600e3) { s.set(iso(t)); await hour(); }
    const st = Object.fromEntries(await taxRows(s, c)); assert.ok(['failed', 'dropped'].includes(st[7]), st[7]); assert.equal(st[1], 'queued');
    // 第二封也赶上发信商坏了一天多（平常的重试约 15 小时就用完）：10 日好了照发，只一封，天数对
    got.length = 0; for (let t = at('2027-03-08T12:05'); t < at('2027-03-10T12:00'); t += 3600e3) { s.set(iso(t)); await hour(); }
    assert.equal((await taxRows(s, c)).find((r) => r[0] === 1)[1], 'queued'); down = false;
    for (let t = at('2027-03-10T12:05'); t < at('2027-03-12T12:00'); t += 3600e3) { s.set(iso(t)); await hour(); }
    assert.equal(of(c).length, 1); assert.match(of(c)[0], /3月15日（还有 [45] 天）/); assert.match(of(c)[0], /后面还有一封邮件，3月15日发/); assert.deepEqual((await taxRows(s, c)).filter((r) => r[0] === 1), [[1, 'sent']]);
    // 坏到 15 日：第二封不再发，15 日的照排
    down = true; s.set('2027-03-13T09:05'); const e = await s.user(); for (let t = at('2027-03-13T09:05'); t < at('2027-03-15T10:00'); t += 3600e3) { s.set(iso(t)); await hour(); }
    const se = Object.fromEntries(await taxRows(s, e)); assert.ok(['failed', 'dropped'].includes(se[1]), se[1]); assert.equal(se[0], 'queued');
  } finally { await s.stop(); }
});

test('发信商在窗口最后一天的下午才好：第二封到 3 月 14 日 24 点以前还赶得上（当天才排的也一样），只一封；一直没好的不拖到 15 日，也不会没完没了地试；对方不收地址的不加试', async () => {
  const s = await start('2027-03-13T10:05');
  try {
    let bad = new Error('连不上'); const got = [], sch = createScheduler({ store: s.store, clock: s.now, appUrl: APP });
    const go = async (...l) => { for (const d of l) { s.set(d); await deliverOutbox(s.store, { name: 'fake', dev: true, send: async (m) => { if (bad) throw bad; got.push([m.to, m.subject, m.text]); } }, { now: s.now, prepare: (r) => sch.prepare(r), log: () => {} }); } };
    const hours = (day, from, to) => Array.from({ length: to - from + 1 }, (_, i) => day + 'T' + String(from + i).padStart(2, '0') + ':45'), one = async (u) => (await s.mails(u))[0];
    // 13 日上午打开提醒，一直坏到 14 日 13 点：平常的重试在 14 日 12:41 用完，下一次要到 15 日
    const a = await s.user(); await sch.runOnce(); await go('2027-03-13T10:05', '2027-03-13T10:06', '2027-03-13T10:11', '2027-03-13T10:41', '2027-03-13T12:41', '2027-03-14T00:41');
    s.set('2027-03-14T10:05'); const b = await s.user(); await sch.runOnce(); await go('2027-03-14T10:05', '2027-03-14T10:06', '2027-03-14T10:11', '2027-03-14T10:41', '2027-03-14T12:41'); // b：14 日才打开
    assert.deepEqual([(await one(a)).tries, (await one(a)).status, (await one(b)).status], [7, 'queued', 'queued']);
    bad = null; await go(...hours('2027-03-14', 13, 23));
    assert.deepEqual(got.map((x) => x.slice(0, 2)).sort(), [a, b].map((u) => [u.mail, '【在留导航】有 1 件事明天到期']).sort()); for (const x of got) assert.match(x[2], /3月15日（明天到期）/);
    assert.deepEqual(await taxRows(s, a), [[7, 'skipped'], [1, 'sent']]);
    // 一直没好
    s.set('2027-03-13T10:05'); bad = new Error('连不上'); got.length = 0; const c = await s.user(); await sch.runOnce();
    const all = [...hours('2027-03-13', 10, 23), ...hours('2027-03-14', 0, 23)]; await go(...all);
    const m = await one(c); assert.equal(m.status, 'failed'); assert.ok(m.tries >= 8 && m.tries <= 12, '试了 ' + m.tries + ' 次'); bad = null; await go('2027-03-15T00:05', '2027-03-15T03:05'); assert.equal(got.length, 0);
  } finally { await s.stop(); }
  // 隔多久：放得下 12 小时的照旧；放不下的隔剩下的一半，不到 1 小时就不再试；没有 keepUntil 的、对方不收地址的和原来一样
  const H = 3600e3, k = (h, x) => Object.assign({ keepUntil: h * H }, x);
  assert.deepEqual([retryMs(6, 0, k(13)), retryMs(6, 0, k(12)), retryMs(6, 0, k(2)), retryMs(6, 0, k(1.9)), retryMs(5, 0, k(11)), retryMs(5, 0, k(1)), retryMs(4, 0, k(3))], [12 * H, 6 * H, H, null, 5.5 * H, 12 * H, 2 * H]);
  assert.deepEqual([retryMs(5, 0), retryMs(6, 0), retryMs(6, 0, { keepUntil: 0 }), retryMs(5, 0, k(11, { rejected: true })), retryMs(6, 0, k(11, { rejected: true })), retryMs(6, 0, k(13, { rejected: true }))], [12 * H, null, null, 12 * H, null, 12 * H]);
});

test('离期限还早的单独一封：标题、开头、先后各写各的；说 7 天以内的事的邮件排在前面，占下又还回去也不掉到后面', async () => {
  const s = await start('2027-02-16T09:05');
  try {
    const mk = async (ev, p) => { const u = await s.user(p); if (ev) await s.store.addEvent(u.id, { type: 'move', date: ev }); return u; };
    const early = await mk(), today = await mk('2027-02-02'), week = await mk('2027-02-06'), soft = await mk(null, { exp: '2027-05-20' }); // soft：2 月 20 日“可以开始准备更新”，不是期限
    const sch = createScheduler({ store: s.store, clock: s.now, appUrl: APP }); assert.deepEqual(await sch.runOnce(), { users: 4, mails: 7, items: 7, errors: 0 });
    const m = async (u) => (await s.mails(u)).map((x) => [x.subject, x.prio]).sort((a, b) => a[1] - b[1]), TAX1 = ['【在留导航】有 1 件事要留意', 7];
    assert.deepEqual(await m(early), [TAX1]);
    assert.deepEqual(await m(today), [['【在留导航】有 1 件事今天到期', 2], TAX1]);
    assert.deepEqual(await m(week), [['【在留导航】有 1 件事快到期限', 6], TAX1]);
    assert.deepEqual(await m(soft), [TAX1, TAX1]);
    for (const u of [today, week, soft]) for (const { body: b } of await s.mails(u)) if (TAX.test(b)) { assert.match(b, /下面这件事离期限还有一段时间，先提醒一次/); assert.match(b, /3月15日（还有 27 天）/); assert.match(b, /我今年不用申告/); assert.doesNotMatch(b, /^2\. /m); } else assert.doesNotMatch(b, /3月15日/);
    // 占下没发、还回去（一轮到时间了，积压时每一轮都有）：下一次占到的还是它，不排到早说的后面
    const kind = (x) => [x.to, TAX.test(x.body || x.text) ? '税' : '近'], first = []; for (let i = 0; i < 3; i++) first.push(await s.store.claimNext(600e3));
    assert.deepEqual(first.map(kind), [[today.mail, '近'], [week.mail, '近'], [soft.mail, '近']]);
    for (const x of first) assert.equal(await s.store.releaseMail(x.id, x.lease, { at: x.was }), true);
    const got = []; await deliverOutbox(s.store, { name: 'fake', dev: true, send: async (x) => { got.push(kind(x)); } }, { now: s.now, prepare: (r) => sch.prepare(r), log: () => {} });
    assert.deepEqual(got.slice(0, 3), [[today.mail, '近'], [week.mail, '近'], [soft.mail, '近']]); assert.deepEqual(got.slice(3).map((x) => x[1]), ['税', '税', '税', '税']);
    // 同一个算法：早说的不占“期限”那一档
    assert.deepEqual(mailLane([{ stage: 7, daysLeft: 27, dl: true, early: true }]), { prio: 7, aheadMs: 0 }); assert.equal(mailLane([{ stage: 7, daysLeft: 2, dl: true }]).prio, reminderPrio(7, true)); assert.ok(mailLane([{ stage: 7, daysLeft: 7, dl: false }]).aheadMs > 27 * DAY);
    assert.deepEqual(mailLane([{ stage: 7, daysLeft: 27, dl: true, early: true }, { stage: 1, daysLeft: 1, dl: true }]), { prio: 4, aheadMs: 0 });
    // 今天、明天到期的积压（mail.behind）不把早说的算进去
    s.set('2027-02-16T09:10'); const n0 = await s.store.mailDueBacklog(); await mk(); await sch.runOnce(); assert.equal(await s.store.mailDueBacklog(), n0);
  } finally { await s.stop(); }
});

test('3 月 8 日的第二封排在“2 到 7 天”那一档：别人真的“今天、明天到期”的先发；看还剩几天，不看账本里的档；和别的事合在一封里的按最急的那件；不算进当天要发完的积压', async () => {
  const s = await start('2027-03-08T09:05');
  try {
    const mk = async (ev, p) => { const u = await s.user(p); if (ev) await s.store.addEvent(u.id, { type: 'move', date: ev }); return u; };
    const plain = []; for (let i = 0; i < 5; i++) plain.push(await mk());
    // 后排的：明天到期的（自己的确定申告已经发过，这里用标完成去掉）、今天到期的、明天到期和确定申告合在一起的、只有“该留意的日子”的
    const tomorrow = await mk('2027-02-23'), today = await mk('2027-02-22'), both = await mk('2027-02-23'), soft = await mk(null, { exp: '2027-06-14' });
    for (const u of [tomorrow, today, soft]) await taxDone(s, u, true);
    const sch = createScheduler({ store: s.store, clock: s.now, appUrl: APP }); assert.equal((await sch.runOnce()).mails, 9);
    const prio = async (u) => (await s.mails(u)).map((x) => x.prio);
    for (const u of plain) { assert.deepEqual(await prio(u), [6]); assert.deepEqual((await taxRows(s, u)).sort(), [[1, 'queued'], [7, 'skipped']]); }
    assert.deepEqual([await prio(today), await prio(tomorrow), await prio(both), await prio(soft)], [[2], [4], [4], [7]]);
    const b = (await s.mails(both))[0]; assert.match(b.body, TAX); assert.match(b.body, /搬进新住址/); assert.equal(b.subject, '【在留导航】有 2 件事快到期限，最早的明天到期', '确定申告还有 7 天，不能说成两件都明天到期'); assert.match(b.body, /3月15日（还有 7 天）/);
    assert.equal(await s.store.mailDueBacklog(), 3, '今天、明天到期的三封；第二封到 14 日都有效，不算');
    const got = []; await deliverOutbox(s.store, { name: 'fake', dev: true, send: async (x) => { got.push(x.to); } }, { now: s.now, prepare: (r) => sch.prepare(r), log: () => {} });
    assert.equal(got[0], today.mail); assert.deepEqual(got.slice(1, 3).sort(), [tomorrow.mail, both.mail].sort()); assert.deepEqual(got.slice(3, 8).sort(), plain.map((u) => u.mail).sort()); assert.equal(got[8], soft.mail);
  } finally { await s.stop(); }
});

test('一轮到时间了：真的发信时手上那封放回去，还是排在早说的前面', async () => {
  const s = await start('2027-02-16T09:05');
  try {
    const sch = createScheduler({ store: s.store, clock: s.now, appUrl: APP }); for (let i = 0; i < 4; i++) await s.user();
    await sch.runOnce(); s.set('2027-02-16T10:05'); const u = await s.user({ exp: '2027-05-20' }); await sch.runOnce();
    // 闸上排不到时刻、一轮的时间也到了：放回去
    let t = s.now(); const real = s.store.takeMailSlot, o = { now: () => t, budgetMs: 1000, sleep: async (ms) => { t += ms; }, prepare: (r) => sch.prepare(r), log: () => {} };
    s.store.takeMailSlot = async () => { t += 2000; return { ok: false, waitMs: 1, paused: false, streak: 0 }; };
    const got = [], sender = { name: 'fake', dev: false, timeoutMs: 1000, send: async (m) => { got.push([m.to, TAX.test(m.text)]); } };
    try { assert.equal((await deliverOutbox(s.store, sender, o)).more, 1); } finally { s.store.takeMailSlot = real; }
    await deliverOutbox(s.store, sender, Object.assign({}, o, { budgetMs: 0 })); assert.equal(got.length, 6); assert.deepEqual(got[0], [u.mail, false]);
  } finally { await s.stop(); }
});

test('3 月 8 日到 14 日和别的事合在一封里：两种都有时，还有几天的期限也写“到期”，和开头那句对得上；全是期限、全不是期限的写法不变', () => {
  const it = (dl, daysLeft, x) => Object.assign({ due: '2027-03-15', daysLeft, txt: 't', dl }, x), of = (...l) => TEXTS.reminder(l, APP, 'u');
  const mix = of(it(false, 4), it(true, 5, { later: ['2027-03-15'] })); assert.equal(mix.subject, '【在留导航】有 2 件事要留意'); assert.match(mix.text, /写着“到期”的是期限/); assert.match(mix.text, /（还有 4 天）[^]*（还有 5 天到期）/);
  assert.match(of(it(true, 5)).text, /快到期限了：[^]*（还有 5 天）/); assert.match(of(it(false, 5)).text, /（还有 5 天）/); assert.match(of(it(true, 27, { early: true })).text, /离期限还有一段时间[^]*（还有 27 天）/);
});

test('重试都用完以后读库又出一次错：2 月的邮件不因此放弃，库好了照发；对方不收这个地址的最多试 3 天', async () => {
  const s = await start('2027-02-16T09:05');
  try {
    const sch = createScheduler({ store: s.store, clock: s.now, appUrl: APP }), iso = (t) => new Date(t + 9 * 3600e3).toISOString().slice(0, 16);
    const go = async (from, to, send, prepare) => { for (let t = at(from); t < at(to); t += 3600e3) { s.set(iso(t)); await deliverOutbox(s.store, { name: 'fake', dev: true, send }, { now: s.now, prepare: prepare || ((r) => sch.prepare(r)), log: () => {} }); } };
    const down = async () => { throw new Error('连不上'); }, tries = async (u) => (await s.mails(u)).map((m) => [m.status, m.tries]), got = [], ok = async (m) => { got.push(m.text); };
    const u = await s.user(); await sch.runOnce(); await go('2027-02-16T09:05', '2027-02-18T01:00', down); assert.equal((await tries(u))[0][0], 'queued'); const n = (await tries(u))[0][1]; assert.ok(n > 5);
    await go('2027-02-18T01:05', '2027-02-18T13:00', ok, async () => { throw new Error('canceling statement due to statement timeout'); });
    assert.deepEqual(await tries(u), [['queued', n + 1]]); assert.equal(got.length, 0);
    await go('2027-02-18T13:05', '2027-02-20T09:00', ok); assert.equal(got.length, 1); assert.match(got[0], TAX); assert.deepEqual(await taxRows(s, u), [[7, 'sent']]);
    // 地址坏了
    s.set('2027-02-20T09:05'); const v = await s.user(); await sch.runOnce(); await go('2027-02-20T09:05', '2027-03-14T00:00', async () => { throw Object.assign(new Error('邮件接口返回 422'), { rejected: true }); });
    const [st, k] = (await tries(v))[0]; assert.equal(st, 'failed'); assert.ok(k >= 8 && k <= 12, '试了 ' + k + ' 次');
  } finally { await s.stop(); }
});

test('哪些算“对方不收这个地址”：HTTP 400、422 算；密钥、对方出错、限流不算', async () => {
  const f = globalThis.fetch, sender = createSender({ MAIL_SENDER: 'http', MAIL_FROM: 'a@example.com', MAIL_HTTP_URL: 'https://mail.example.invalid/x', MAIL_HTTP_KEY: 'k' });
  try {
    for (const [code, want] of [[400, true], [422, true], [401, false], [403, false], [404, false], [429, false], [500, false], [503, false]]) {
      globalThis.fetch = async () => new Response('{}', { status: code });
      await assert.rejects(sender.send({ to: 'b@example.com', subject: 's', text: 't' }), (e) => { assert.equal(!!e.rejected, want, String(code)); return true; });
    }
  } finally { globalThis.fetch = f; }
});

test('拖过了半夜：说“今天到期”的那封算来不及（mail.late），2 月的那封照发；合在一封里、只有一部分过了日子的，照发也照样算', async () => {
  const s = await start('2027-02-16T09:05');
  try {
    const sch = createScheduler({ store: s.store, clock: s.now, appUrl: APP }), logs = [], got = [];
    const go = () => deliverOutbox(s.store, { name: 'fake', dev: true, send: async (m) => { got.push(m.text); } }, { now: s.now, prepare: (r) => sch.prepare(r), log: (x) => logs.push([x.msg, x.n, x.last]) });
    const u = await s.user(); await s.store.addEvent(u.id, { type: 'move', date: '2027-02-02' }); await sch.runOnce();
    s.set('2027-02-17T00:30'); const r = await go(); assert.deepEqual([r.sent, r.dropped, r.late], [1, 1, 1]); assert.deepEqual(logs, [['mail.late', 1, 1]]); assert.equal(got.length, 1); assert.match(got[0], TAX);
    // 3 月 8 日才打开提醒：确定申告（还有 7 天）和今天到期的搬家合在一封
    logs.length = 0; got.length = 0; s.set('2027-03-08T09:05'); const v = await s.user(); await s.store.addEvent(v.id, { type: 'move', date: '2027-02-22' }); await sch.runOnce(); assert.equal((await s.mails(v)).length, 1);
    s.set('2027-03-09T00:30'); const r2 = await go(); assert.deepEqual([r2.sent, r2.dropped, r2.late], [2, 0, 1], '另一封是 u 的第二封'); assert.deepEqual(logs, [['mail.late', 1, 1]]); assert.equal(got.length, 2); for (const t of got) { assert.match(t, TAX); assert.doesNotMatch(t, /搬进新住址/); }
    // 办完了的不算来不及
    logs.length = 0; const w = await s.user(); const ev = await s.store.addEvent(w.id, { type: 'move', date: '2027-02-23' }); assert.ok(ev); s.set('2027-03-09T09:05'); await sch.runOnce(); await s.store.deleteEvent(w.id, (await s.store.listEvents(w.id))[0].id);
    assert.equal((await go()).sent, 1); assert.deepEqual(logs, []);
    // 第一封被第二封接上了（7 日才打开提醒，过了半夜才轮到）：算一封来不及，不算“以后没有了”；第二封照发
    logs.length = 0; got.length = 0; s.set('2027-03-07T21:00'); const x = await s.user(); await sch.runOnce(); s.set('2027-03-08T00:30'); const r3 = await go(); assert.deepEqual([r3.sent, r3.dropped, r3.late], [0, 1, 1]); assert.deepEqual(logs, [['mail.late', 1, 0]]);
    s.set('2027-03-08T09:05'); await sch.runOnce(); logs.length = 0; await go(); assert.deepEqual(logs, []); assert.equal((await s.mails(x)).filter((m) => m.status === 'sent' && TAX.test(m.body)).length, 1);
    // 第二封和还没过日子的事合在一封里，拖过了 14 日半夜：那件事照发，确定申告算来不及（15 日还有一封）
    s.set('2027-03-14T21:00'); const y = await s.user(); await s.store.addEvent(y.id, { type: 'move', date: '2027-03-06' }); await sch.runOnce(); assert.equal((await s.mails(y)).length, 1); // 期限 3 月 20 日
    logs.length = 0; got.length = 0; s.set('2027-03-15T00:30'); const r4 = await go(); assert.deepEqual([r4.sent, r4.dropped, r4.late], [1, 0, 1]); assert.deepEqual(logs, [['mail.late', 1, 0]]); assert.match(got[0], /搬进新住址/); assert.doesNotMatch(got[0], TAX);
    s.set('2027-03-15T09:05'); await sch.runOnce(); got.length = 0; await go(); assert.ok(got.some((t) => /3月15日（今天到期）/.test(t)));
  } finally { await s.stop(); }
});

test('合在一封里排着的时候标了完成、又取消：没有写进那一封的不记成发过，取消以后补上，只一封', async () => {
  const s = await start('2027-03-08T09:05');
  try {
    const u = await s.user(); await s.store.addEvent(u.id, { type: 'move', date: '2027-02-27' });
    await s.app.remind(); await taxDone(s, u, true); await s.app.deliver();
    const sent = async () => (await s.mails(u)).filter((m) => m.status === 'sent').map((m) => m.body);
    assert.equal((await sent()).length, 1); assert.doesNotMatch((await sent())[0], TAX); assert.deepEqual(await taxRows(s, u), [[7, 'skipped'], [1, 'dropped']]);
    await s.app.remind(); await s.app.deliver(); assert.equal((await sent()).length, 1, '还标着完成的不发');
    await taxDone(s, u, false);
    for (let i = 0; i < 3; i++) { await s.app.remind(); await s.app.deliver(); }
    assert.equal((await sent()).length, 2); assert.match((await sent())[1], TAX); assert.doesNotMatch((await sent())[1], /搬家/); assert.deepEqual(await taxRows(s, u), [[7, 'skipped'], [1, 'sent']]);
    // 没发成、再试之前又取消了完成的：还写回同一封
    const v = await s.user(); await s.store.addEvent(v.id, { type: 'move', date: '2027-02-27' });
    let down = true; const got = [], sch = createScheduler({ store: s.store, clock: s.now, appUrl: APP }), go = () => deliverOutbox(s.store, { name: 'fake', dev: true, send: async (m) => { if (down) throw new Error('连不上'); got.push(m.text); } }, { now: s.now, prepare: (r) => sch.prepare(r), log: () => {} });
    await sch.runOnce(); await taxDone(s, v, true); await go(); await taxDone(s, v, false); await sch.runOnce(); down = false; s.set('2027-03-08T09:20'); await go();
    assert.equal(got.length, 1); assert.match(got[0], TAX); assert.match(got[0], /搬家/);
  } finally { await s.stop(); }
});

// 旧版本的算法：feb 是第一封已经提前到 2 月 16 日、第二封还在 3 月 14 日的那一版（提交 edb10a6）；不给 feb 的更早，第一封 3 月 8 日（f39ebba）。两版都把 3 月 8 日到 13 日当成第一档，14 日是第二档。都没有部署过
const oldItems = (e, ms, feb) => mailableOf(e).map((r) => Object.assign({}, r, { daysLeft: (Date.parse(r.due) - jstDayMs(ms)) / DAY })).filter((r) => r.daysLeft >= 0 && (r.daysLeft <= 7 || (feb && r.first && Date.parse(r.first) <= jstDayMs(ms))))
  .map((r) => ({ rkey: r.rkey, due: r.due, dl: r.dl, daysLeft: r.daysLeft, early: r.daysLeft > 7, stage: r.daysLeft === 0 ? 0 : r.daysLeft === 1 ? 1 : 7, again: !!r.topic }));

test('滚动发布、退回旧版本：第二封已经发过的，旧版本 3 月 14 日不再发；没发出去就被旧进程丢掉的，由旧版本 14 日补；每一封最多发一次', async () => {
  const s = await start('2027-02-16');
  try {
    const sch = createScheduler({ store: s.store, clock: s.now, appUrl: APP }), sent = async (u) => (await s.mails(u)).filter((m) => m.status === 'sent').length;
    const deliver = (prepare) => deliverOutbox(s.store, { name: 'fake', dev: true, send: async () => {} }, { now: s.now, prepare, log: () => {} }), fresh = (r) => sch.prepare(r);
    const oldPrep = (feb) => async (r) => { const rows = await s.store.remindersOfMail(r.id), l = oldItems(eng(s.now(), { events: await s.store.listEvents(r.userId) }), s.now(), feb).filter((x) => rows.some((y) => y.rkey === x.rkey && y.stage === x.stage)); return l.length ? { subject: 's', text: 'b', left: rows.filter((y) => !l.some((x) => x.rkey === y.rkey)) } : null; };
    const oldRun = async (u, feb) => { const l = oldItems(eng(s.now(), { events: await s.store.listEvents(u.id) }), s.now(), feb); return l.length ? s.store.queueReminderMail(u.id, l, STAGES, () => ({ subject: 's', body: 'b' })) : 0; };
    // 新版本发过前两封以后退回：两个旧版本 3 月 9 日、14 日都不再发，15 日照发一封
    const a = await s.user(); await sch.runOnce(); await deliver(fresh); s.set('2027-03-08'); assert.equal((await sch.runOnce()).mails, 1); await deliver(fresh); assert.equal(await sent(a), 2);
    for (const d of ['2027-03-09', '2027-03-13', '2027-03-14']) { s.set(d); for (const feb of [true, false]) assert.equal(await oldRun(a, feb), 0, d); }
    s.set('2027-03-15'); assert.equal(await oldRun(a, true), 1); assert.equal((await sch.runOnce()).mails, 0, '再升级也不多发'); await deliver(fresh); assert.equal(await sent(a), 3);
    // 滚动发布：旧进程（edb10a6）在 3 月 8 日拿到第二封，不认识，丢掉；新进程下一轮再排，最后只一封
    s.set('2027-02-20'); const b = await s.user(); await sch.runOnce(); await deliver(fresh); s.set('2027-03-08'); await sch.runOnce(); assert.equal(await oldRun(b, true), 0, '旧进程那一档（第一封）发过了'); await deliver(oldPrep(true));
    assert.deepEqual(await taxRows(s, b), [[7, 'sent'], [1, 'dropped']]); s.set('2027-03-08T13:00'); assert.equal((await sch.runOnce()).mails, 1); await deliver(fresh); assert.equal(await sent(b), 2); assert.equal((await sch.runOnce()).mails, 0);
    // 和别的事合在一封里、被旧进程（edb10a6）拿到：去掉确定申告照发，账本记 dropped，新进程再补一封
    s.set('2027-02-20'); const c = await s.user(); await s.store.addEvent(c.id, { type: 'move', date: '2027-02-26' }); await sch.runOnce(); await deliver(fresh); // 期限 3 月 12 日
    s.set('2027-03-08'); await sch.runOnce(); await deliver(oldPrep(true)); assert.equal(await sent(c), 2); assert.deepEqual(await taxRows(s, c), [[7, 'sent'], [1, 'dropped']]);
    s.set('2027-03-08T13:00'); assert.equal((await sch.runOnce()).mails, 1); await deliver(fresh); assert.deepEqual(await taxRows(s, c), [[7, 'sent'], [1, 'sent']]);
    // 丢掉以后就退回去了：旧版本 3 月 14 日自己补上
    s.set('2027-02-20'); const d = await s.user(); await sch.runOnce(); await deliver(fresh); s.set('2027-03-08'); await sch.runOnce(); await deliver(oldPrep(true)); assert.equal(await sent(d), 1);
    s.set('2027-03-10'); assert.equal(await oldRun(d, true), 0); s.set('2027-03-14'); assert.equal(await oldRun(d, true), 1); await deliver(oldPrep(true)); assert.equal(await sent(d), 2);
    // 旧版本 2 月 16 日发过第一封，之后才升级：第一封不再发，3 月 8 日第二封
    s.set('2027-02-16'); const e = await s.user(); assert.equal(await oldRun(e, true), 1); await deliver(oldPrep(true)); s.set('2027-02-17'); assert.equal((await sch.runOnce()).mails, 0); s.set('2027-03-08'); assert.equal((await sch.runOnce()).mails, 1); await deliver(fresh); assert.equal(await sent(e), 2);
    // 旧版本 3 月 14 日发过第二封，当天升级：不再发
    s.set('2027-03-14'); const f = await s.user(); assert.equal(await oldRun(f, true), 1); await deliver(oldPrep(true)); assert.equal((await sch.runOnce()).mails, 0); s.set('2027-03-15'); await sch.runOnce(); await deliver(fresh); assert.equal(await sent(f), 2);
  } finally { await s.stop(); }
});

test('同一天的第二轮不开事务；作废了又能排的照排；一页读不出来退回逐个读也不多发；两个进程同时跑只排一封', async () => {
  const s = await start('2027-02-16T09:05');
  try {
    const us = []; for (let i = 0; i < 6; i++) us.push(await s.user());
    await s.store.addEvent(us[0].id, { type: 'move', date: '2027-02-06' });
    const st = s.store, real = st.queueReminderMail; let n = 0; st.queueReminderMail = function (...a) { n++; return real.apply(st, a); };
    const mk = () => createScheduler({ store: st, clock: s.now, appUrl: APP }), sch = mk();
    const r = await Promise.all([sch.runOnce(), mk().runOnce()]); assert.equal(r[0].mails + r[1].mails, 7, '有别的事的那个人两封'); assert.equal(r[0].errors + r[1].errors, 0);
    n = 0; assert.deepEqual(await sch.runOnce(), { users: 6, mails: 0, items: 0, errors: 0 }); assert.equal(n, 0, '排着的时候');
    await s.app.deliver(); s.set('2027-02-17'); assert.equal((await sch.runOnce()).mails, 0); assert.equal(n, 0, '发过以后');
    // 3 月 8 日起换到第二封：第一轮每人一封，同一天和第二天的都不开事务
    const back = s.now(); s.set('2027-03-08T09:05'); assert.equal((await sch.runOnce()).mails, 6); n = 0; assert.equal((await sch.runOnce()).mails, 0); assert.equal(n, 0); await s.app.deliver(); s.set('2027-03-09'); assert.equal((await sch.runOnce()).mails, 0); s.set('2027-03-14'); assert.equal((await sch.runOnce()).mails, 0); assert.equal(n, 0, '3 月 9 日、14 日');
    s.set(new Date(back + 9 * 3600e3).toISOString().slice(0, 16));
    // 又有新的事：只带新的那件
    await st.addEvent(us[1].id, { type: 'move', date: '2027-02-05' }); assert.deepEqual(await sch.runOnce(), { users: 6, mails: 1, items: 1, errors: 0 }); assert.equal(n, 1);
    const rs = st.reminderStates; st.reminderStates = async () => { throw new Error('断了'); }; const e = console.error; console.error = () => {};
    let f; try { f = await sch.runOnce(); } finally { console.error = e; st.reminderStates = rs; } assert.equal(f.mails, 0); assert.equal(f.fallbackPages, 1);
    // 读完以后、排信以前被别的进程占了：事务里占不到，不多发
    const v = await s.user(); st.reminderStates = async (...a) => { const x = await rs.apply(st, a); await real.call(st, v.id, itemsOf(eng(s.now()), s.now()), STAGES, () => ({ subject: 's', body: 'b' })); return x; };
    try { assert.equal((await sch.runOnce()).mails, 0); } finally { st.reminderStates = rs; } assert.equal((await s.mails(v)).length, 1);
    st.queueReminderMail = real;
  } finally { await s.stop(); }
});
