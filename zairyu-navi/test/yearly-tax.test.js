// 每年的税务提醒（2026-12-23 负责人决定，docs/handoff/owner-inputs.md）：
// - 年末调整、住民税只发 7 天前那一封；别的（在留更新的准备、考试、去银行、缴费、真正的期限）照旧三档；
// - 确定申告：2 月 16 日、3 月 8 日、3 月 15 日各一封（日子和档见 test/tax-first-mail.test.js；这里的用例多半在 3 月 8 日才打开提醒，从第二封开始）发给所有人，带一般条件、国税厅的页面和“我今年不用申告”；说过不用、或 4-5 在这一次标了完成的，之后的不发；
// - “今年不用”只管那一次，不用登录、GET 不改、POST 才改，能改回来；旧链接不影响别的年份；
// - 4-5 标完成按完成日期看是哪一次：3 月 16 日到第二年 3 月 15 日。
// 邮件不联网，从发件箱里读；时间用假的时钟拨。两种存储都跑（npm run test:pg）。
const test = require('node:test');
const assert = require('node:assert/strict');
const { createApp } = require('../src/server');
const { createScheduler, rkeyOf } = require('../src/scheduler');
const { deliverOutbox } = require('../src/mailer');
const createEngine = require('../src/engine');
const NODES = require('../data/nodes.json');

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
const mutes = async (s, u) => (await s.store.listReminderMutes(u.id)).map((x) => ({ topic: x.topic, due: x.due }));
const has = (list, re) => list.filter(([, b]) => re.test(b)).map(([d]) => d);
const eng = (now, x) => createEngine(Object.assign({ now, profile: FAR, done: {} }, x));
const txts = (e) => e.reminders().map((r) => r.date + ' ' + r.txt.slice(0, 4));

test('年末调整和住民税只在 7 天前发一封；晚开提醒的还剩 2 天以上也补这一封，最后两天才开的不发（网页上看得到）', async () => {
  const s = await start('2026-10-20');
  try {
    const u = await s.user({ ins: false });
    assert.deepEqual(has(await s.days(u, '2026-10-23', '2026-11-03'), /年末调整/), ['2026-10-25']);
    const j = await s.days(u, '2027-05-23', '2027-06-02');
    assert.deepEqual(has(j, /住民税/), ['2027-05-25']); assert.match(j.find(([, b]) => /住民税/.test(b))[1], /还有 7 天/);
    for (const [on, want] of [['2027-10-27', ['2027-10-27']], ['2027-10-30', ['2027-10-30']], ['2027-10-31', []], ['2027-11-01', []]]) {
      s.set(on); const v = await s.user();
      const got = await s.days(v, on, '2027-11-02');
      assert.deepEqual(has(got, /年末调整/), want, on);
      if (want.length) assert.match(got[0][1], new RegExp('还有 ' + (on === '2027-10-27' ? 5 : 2) + ' 天'));
      s.set(on); assert.ok((await s.call('GET', `/api/users/${v.id}/reminders`, null, v.token)).body.some((r) => /^年末调整/.test(r.text)));
    }
  } finally { await s.stop(); }
});

test('别的提醒照旧三档：在留期满和开始准备、搬家、考试、缴费、满 6 个月去银行（这几条引擎里都没有 once）', async () => {
  const s = await start('2027-01-05');
  try {
    // 在留期满 2027-05-20：3 个月前“可以开始准备”是 2027-02-20
    const u = await s.user({ exp: '2027-05-20', entry: '2026-08-25', addr: '2026-08-25', ins: false, status: 'student' });
    await s.store.addEvent(u.id, { type: 'move', date: '2027-02-01' });
    await s.call('PUT', `/api/users/${u.id}/ledger/pension/2026-12`, { via: 'self', due: '2027-01-29' }, u.token);
    const x = await s.call('POST', `/api/users/${u.id}/exam-plans`, { examId: 'jlpt', sessionId: '2027-07', target: 'N2', dates: { applyClose: '2027-04-09' } }, u.token);
    assert.ok(x.status < 300, x.text);
    s.set('2027-01-05');
    const items = require('../src/scheduler').mailableOf(await require('../src/state').engineFor(s.store, await s.store.getUser(u.id), s.now()));
    assert.deepEqual(items.filter((i) => i.once).map((i) => i.txt.slice(0, 4)), ['住民税：', '年末调整']);
    const got = await s.days(u, '2027-01-06', '2027-05-21');
    let kinds = 0;
    for (const i of items.filter((q) => !q.once && q.due > '2027-01-15' && q.due <= '2027-05-20')) {
      if (i.topic) continue; kinds++;
      const due = Date.parse(i.due), iso = (d) => new Date(d).toISOString().slice(0, 10), key = i.txt.slice(0, 12);
      const days = has(got, new RegExp(key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
      for (const k of [7, 1, 0]) assert.ok(days.includes(iso(due - k * DAY)), key + ' ' + k + ' 天前：' + days);
    }
    assert.ok(kinds >= 4, '查到的种类数 ' + kinds);
  } finally { await s.stop(); }
});

test('只有一封的邮件拖到前一天、当天才轮到：照发，写实际还剩几天；过了当天不发，记成来不及（也没有下一封）', async () => {
  const s = await start('2026-10-25T10:00');
  try {
    const us = [await s.user(), await s.user(), await s.user()], sch = createScheduler({ store: s.store, clock: s.now, appUrl: APP });
    assert.equal((await sch.runOnce()).mails, 3);
    const box = await s.store.listOutbox({}), row = (k) => { const m = box.find((x) => x.userId === us[k].id); return { id: m.id, kind: 'reminder', userId: m.userId, to: us[k].mail }; };
    for (const [d, re] of [['2026-10-30', /还有 2 天/], ['2026-10-31T23:59', /明天|还有 1 天/], ['2026-11-01', /今天/], ['2026-11-01T23:59', /今天/]]) {
      s.set(d); const m = await sch.prepare(row(0)); assert.ok(m && m.text, d); assert.match(m.subject + m.text, re, d);
      assert.match(m.text, /年末调整/);
    }
    // 这几天里再跑一轮，也不会多排一封
    s.set('2026-10-31'); assert.equal((await sch.runOnce()).mails, 0); s.set('2026-11-01'); assert.equal((await sch.runOnce()).mails, 0);
    s.set('2026-11-02T00:00'); assert.deepEqual(await sch.prepare(row(0)), { late: true, last: true });
    // 排着的时候标了完成：不是来不及，是不需要了
    s.set('2026-10-31'); await s.call('PUT', `/api/users/${us[1].id}/tasks/4-5/done`, { done: true }, us[1].token);
    assert.equal(await sch.prepare(row(1)), null); s.set('2026-11-02'); assert.equal(await sch.prepare(row(1)), null);
    const logs = [], r = await deliverOutbox(s.store, { name: 'fake', dev: true, send: async () => {} }, { now: s.now, prepare: (x) => sch.prepare(x), log: (l) => logs.push(l) });
    assert.equal(r.sent, 0); assert.equal(r.late, 2);
  } finally { await s.stop(); }
});

test('确定申告的邮件：只写资料里已核实的一般条件和国税厅的页面，分清必须申告和可以退税，不说收件人要不要申告；带“今年不用”的链接', async () => {
  const s = await start('2027-03-08');
  try {
    const u = await s.user(), [[, body]] = await s.days(u, '2027-03-08', '2027-03-08');
    assert.match(body, /确定申告截止（需要申告的人）/); assert.match(body, /说的是 2026 年 1 月到 12 月的收入（2026 年分）。你要不要申告，我们不判断/);
    assert.match(body, /可以申告退税的情形（不是必须）/); assert.match(body, /shotoku\/1900\.htm/); assert.match(body, /shotoku\/2030\.htm/);
    assert.match(body, /请问税务署或税理士/); assert.match(body, /年末调整和确定申告标了只停这一次，下一次到时候还会提醒/);
    assert.ok(body.includes(APP + '/api/tax-skip?t=' + u.unsub + '&y=2027'), body);
    // 不对个人下结论；没核实的行一条都不带
    assert.doesNotMatch(body, /你(必须|需要|应该|不用|不需要|不必)(做|去)?(确定)?申告/); assert.doesNotMatch(body, /待核实/);
    const n = NODES.find((x) => x.id === '4-5'), info = eng('2027-03-08').filingInfo();
    for (const r of n.rows) assert.equal(info.rows.some((x) => x.key === (r.key || r[0])), body.includes(r.text || r[1]), JSON.stringify(r).slice(0, 60));
    // 有一行变成没核实：那一行就不进邮件
    const nodes = JSON.parse(JSON.stringify(NODES)); const row = nodes.find((x) => x.id === '4-5').rows.find((r) => (r.key || r[0]) === '多数上班族');
    if (Array.isArray(row)) row[2] = false; else row.verified = false;
    assert.ok(!eng('2027-03-08', { nodes }).filingInfo().rows.some((r) => r.key === '多数上班族'));
    // 中途才打开、从第二封或最后一封开始的，也有说明和链接
    for (const d of ['2027-03-14', '2027-03-15']) { s.set(d); const v = await s.user(), got = await s.days(v, d, d); assert.equal(got.length, 1, d); assert.match(got[0][1], /可以申告退税的情形/); assert.match(got[0][1], /tax-skip\?t=/); }
    // 没理会的人照旧三封
    s.set('2027-02-16'); const w = await s.user(); assert.deepEqual(has(await s.days(w, '2027-02-16', '2027-03-16'), /确定申告/), ['2027-02-16', '2027-03-08', '2027-03-15']);
  } finally { await s.stop(); }
});

test('“我今年不用申告”：GET 不改任何东西，POST 才改；之后这一次的不发、网页不显示；别的提醒照旧；能改回来；明年照常提醒', async () => {
  const s = await start('2027-03-08');
  try {
    const u = await s.user();
    await s.store.addEvent(u.id, { type: 'move', date: '2027-03-01' }); // 期限也在 3 月 15 日
    await s.days(u, '2027-03-08', '2027-03-08');
    for (const m of ['GET', 'HEAD']) await s.skip(u, 2027, false, m);
    const ask = await s.skip(u, 2027, false, 'GET');
    assert.equal(ask.status, 200); assert.match(ask.text, /<form method="post"/); assert.match(ask.text, /2026 年分/); assert.doesNotMatch(ask.text, /<script/);
    assert.match(ask.headers.get('content-security-policy'), /default-src 'none'/); assert.match(ask.headers.get('content-security-policy'), /form-action 'self'/);
    assert.equal(ask.headers.get('referrer-policy'), 'no-referrer'); assert.match(ask.headers.get('cache-control') || '', /no-store/);
    assert.deepEqual(await s.store.listReminderMutes(u.id), []);
    const done = await s.call('POST', '/api/tax-skip?t=' + u.unsub + '&y=2027', 'x=1', null, { 'content-type': 'application/x-www-form-urlencoded' });
    assert.equal(done.status, 200); assert.match(done.text, /id="tax-skip-done"/); assert.match(done.text, /undo=1/);
    assert.deepEqual(await mutes(s, u), [{ topic: 'kakutei', due: '2027-03-15' }]);
    // 乱写的令牌：和真的一模一样（除了页面里原样带着的令牌），什么都不改
    const fake = 'x'.repeat(u.unsub.length), bad = await s.skip(fake, 2027); assert.equal(bad.status, 200); assert.equal(bad.text.split(fake).join('T'), done.text.split(u.unsub).join('T'));
    assert.equal((await s.skip(fake, 2027, false, 'GET')).text.split(fake).join('T'), ask.text.split(u.unsub).join('T'));
    assert.match((await s.skip('短', 2027)).text, /链接不完整/); assert.match((await s.skip(u, '20x7')).text, /链接不完整/);
    const got = await s.days(u, '2027-03-14', '2027-03-15');
    assert.deepEqual(got.map(([d]) => d), ['2027-03-14', '2027-03-15'], '搬家的照发'); assert.ok(got.every(([, b]) => !/确定申告/.test(b)));
    s.set('2027-03-14');
    const rem = () => s.call('GET', `/api/users/${u.id}/reminders`, null, u.token), kk = (r) => r.body.filter((x) => /^确定申告/.test(x.text)).map((x) => x.dateText);
    assert.deepEqual(kk(await rem()), []);
    // 改回来：页面上又看得到（邮件怎么补见 test/tax-first-mail.test.js）
    assert.match((await s.skip(u, 2027, true, 'GET')).text, /id="tax-undo-go"/); assert.equal((await s.store.listReminderMutes(u.id)).length, 1);
    assert.match((await s.skip(u, 2027, true)).text, /id="tax-undo-done"/); assert.deepEqual(await s.store.listReminderMutes(u.id), []);
    assert.equal(kk(await rem()).length, 1);
    await s.skip(u, 2027);
    // 过了 3 月 15 日，明年的照常
    s.set('2027-03-16'); assert.match(kk(await rem())[0], /2028年3月15日/);
    assert.deepEqual(has(await s.days(u, '2028-02-14', '2028-03-16'), /确定申告/), ['2028-02-16', '2028-03-08', '2028-03-15']);
    const audit = (await s.store.auditRows()).filter((r) => r.action === 'remind.mute'); assert.equal(audit.length, 3); assert.ok(!JSON.stringify(audit).includes(u.unsub));
  } finally { await s.stop(); }
});

test('旧链接：过了那一年的 3 月 15 日（或还没到 1 月 1 日）打开和点都不改，令牌对不对同一页；边界按日本时间', async () => {
  const s = await start('2026-12-20');
  try {
    const u = await s.user();
    const tryAt = async (when, y, on) => {
      s.set(when);
      for (const m of ['GET', 'POST']) {
        const r = await s.skip(u, y, false, m), z = await s.skip('z'.repeat(43), y, false, m); assert.equal(r.status, 200);
        assert.equal(/id="tax-skip-off"/.test(r.text), !on, when + ' ' + m); assert.equal(z.text.split('z'.repeat(43)).join(u.unsub), r.text);
      }
      const l = await mutes(s, u);
      assert.deepEqual(l, on ? [{ topic: 'kakutei', due: y + '-03-15' }] : [], when);
      if (on) await s.skip(u, y, true);
    };
    await tryAt('2026-12-31T23:59', 2027, false); await tryAt('2027-01-01T00:00', 2027, true);
    await tryAt('2027-03-15T23:59', 2027, true); await tryAt('2027-03-16T00:00', 2027, false);
    await tryAt('2028-03-08', 2027, false); await tryAt('2027-03-08', 2028, false); await tryAt('2028-03-08', 2028, true);
  } finally { await s.stop(); }
});

test('排着的时候点了“今年不用”：只有这一条的作废，还有别的事的去掉这一条再发；正好写好正文、最后看一眼之前点的也拦得住；改回来能重新排', async () => {
  const s = await start('2027-03-08');
  try {
    const sch = createScheduler({ store: s.store, clock: s.now, appUrl: APP }), sent = [];
    const sender = { name: 'fake', send: async (m) => { sent.push([m.to, m.text]); } }, o = (prepare) => ({ now: s.now, sleep: async () => {}, prepare: prepare || ((r) => sch.prepare(r)), log: () => {} });
    const a = await s.user(), b = await s.user(), c = await s.user(), d = await s.user();
    for (const x of [b, d]) await s.store.addEvent(x.id, { type: 'move', date: '2027-03-01' });
    assert.equal((await sch.runOnce()).mails, 4);
    // a、b：排着的时候点（一个从邮件、一个从应用里）
    await s.skip(a, 2027);
    const p = await s.call('PUT', `/api/users/${b.id}/tax-skip`, { on: true, due: '2027-03-15' }, b.token); assert.equal(p.status, 200); assert.equal(p.body.muted, true);
    assert.deepEqual((await s.mails(a)).map((m) => [m.status, m.body]), [['dropped', '']]);
    // c、d：正文写好了（prepare 之后），发之前点的
    s.set('2027-03-08T12:01');
    const own = [];
    await deliverOutbox(s.store, sender, o(async (r) => { const m = await sch.prepare(r); if (r.userId === c.id) m.subject += '（改过）'; if (r.userId === c.id || r.userId === d.id) { own.push(r.userId); await s.skip(r.userId === c.id ? c : d, 2027); } return m; }));
    assert.deepEqual([...new Set(own)].sort(), [c.id, d.id].sort());
    assert.deepEqual(sent.map((x) => x[0]), [b.mail], 'c 作废，d 这一轮没有发'); assert.match(sent[0][1], /搬家|转入/); assert.doesNotMatch(sent[0][1], /确定申告/);
    assert.deepEqual((await s.mails(c)).map((m) => [m.status, m.body, m.to]), [['dropped', '', '']], '作废以后没有把正文写回去');
    // 占的时间过了以后，d 那一封去掉这一条再发，只发一次
    s.set('2027-03-08T13:00'); await deliverOutbox(s.store, sender, o()); await deliverOutbox(s.store, sender, o());
    assert.deepEqual(sent.map((x) => x[0]), [b.mail, d.mail]); assert.doesNotMatch(sent[1][1], /确定申告/);
    // 再跑一轮不会把点掉的又排上；改回来以后这一档重新排
    assert.equal((await sch.runOnce()).mails, 0);
    await s.skip(a, 2027, true); assert.equal((await sch.runOnce()).mails, 1); await deliverOutbox(s.store, sender, o()); assert.equal(sent.length, 3); assert.equal(sent[2][0], a.mail); assert.match(sent[2][1], /确定申告/);
    // 已经收到过这一封的（b 没有收到这一条，算没发过）：点了又改回来，发过的不会再发一遍
    await s.skip(a, 2027); await s.skip(a, 2027, true); assert.equal((await sch.runOnce()).mails, 0);
    // 收到以后点、改回来都不影响退订的链接：还能退订，也没有被退订
    assert.ok((await s.store.getEmail(a.id)).remindOptIn || (await s.store.remindTarget(a.id)));
  } finally { await s.stop(); }
});

test('4-5 标完成按完成日期分哪一次：3 月 15 日还是这一次，16 日起是下一次；没有日期的照样提醒；取消完成就恢复；住民税不受影响', async () => {
  const E = (now, on, x) => eng(now, Object.assign({ done: { '4-5': true }, doneLog: on ? [{ nodeId: '4-5', doneOn: on, dueOn: null }] : [], profile: Object.assign({}, FAR, { ins: false }) }, x));
  const T = (now, on, x) => txts(E(now, on, x)).filter((t) => /年末|确定|现在/.test(t));
  const all = ['2026-12-23 现在是年', '2027-03-15 确定申告', '2027-11-01 年末调整'];
  assert.deepEqual(T('2026-12-23', null, { done: {} }), all);
  assert.deepEqual(T('2026-12-23', '2026-12-20'), ['2027-11-01 年末调整']);
  assert.deepEqual(T('2026-12-23', '2026-03-16'), ['2027-11-01 年末调整']);
  assert.deepEqual(T('2026-12-23', '2026-03-15'), all, '上一次标的'); assert.deepEqual(T('2026-12-23', null), all, '没有日期'); assert.deepEqual(T('2026-12-23', '2024-02-20'), all);
  assert.deepEqual(T('2026-12-23', '2026-12-20', { done: {} }), all, '取消了完成（日期还留着也不算）');
  assert.ok(txts(E('2026-12-23', '2026-12-20')).some((t) => t === '2027-06-01 住民税：'));
  for (const [now, on, muted] of [['2027-03-15', '2027-03-15', true], ['2027-03-16', '2027-03-15', false], ['2027-03-16', '2027-03-16', true], ['2027-10-25', '2027-03-15', false], ['2027-10-25', '2027-04-02', true], ['2028-03-15', '2027-04-02', true], ['2028-03-16', '2027-04-02', false]]) {
    const e = E(now, on), next = e.taxYear();
    assert.equal(!e.reminders().some((r) => r.topic === 'kakutei' && r.date === next.due), muted, now + ' ← ' + on); assert.equal(next.doneNow, muted);
    assert.equal(next.doneAgain, !muted);
  }
  // 日本时间的 3 月 16 日零点（UTC 还是 15 日）
  assert.equal(E('2027-03-15T14:59:00Z', '2027-03-15').taxYear().cycle, 2027); assert.equal(E('2027-03-15T15:00:00Z', '2027-03-15').taxYear().cycle, 2028);
  // 说明：2 月 16 日以前标的要讲 3 月的提醒也会停
  assert.match(eng('2026-12-23').taxDoneWarn(), /2026年分的年末调整和确定申告（2027年3月15日截止）两件都不再提醒.*还没到2027年2月16日.*请先不要标完成/);
  assert.match(eng('2027-02-15').taxDoneWarn(), /还没到/); assert.doesNotMatch(eng('2027-02-16').taxDoneWarn(), /还没到/); assert.match(eng('2027-02-16').taxDoneWarn(), /等申告交了再标/);
  assert.match(eng('2027-04-01').taxDoneWarn(), /^现在标完成，算的是2026年分的（完成日期记2027年3月15日）；2027年分的年末调整和确定申告（2028年3月15日截止）照常会提醒。$/);
  assert.equal(eng('2026-12-23', { profile: { status: 'short' } }).taxDoneWarn(), '');
});

test('4-5 标完成（接口和邮件）：这一次的两件都不发；下一次照常；“这一次也办完了”只改日期，不加经验', async () => {
  const s = await start('2026-10-20');
  try {
    const u = await s.user(), done = (on) => s.call('PUT', `/api/users/${u.id}/tasks/4-5/done`, Object.assign({ done: true }, on ? { on } : {}), u.token);
    const plan = async () => (await s.call('GET', `/api/users/${u.id}/plan`, null, u.token)).body.view;
    assert.equal((await done()).status, 200);
    assert.deepEqual(has(await s.days(u, '2026-10-24', '2026-11-02'), /年末调整|确定申告/), []); assert.deepEqual(has(await s.days(u, '2027-02-14', '2027-03-16'), /确定申告/), []);
    let v = await plan(); assert.equal(v.tax.doneAgain, true); const xp = v.xp;
    assert.deepEqual(has(await s.days(u, '2027-10-24', '2027-11-02'), /年末调整/), ['2027-10-25']);
    s.set('2027-12-10'); assert.equal((await done('2027-12-10')).status, 200);
    v = await plan(); assert.equal(v.tax.doneNow, true); assert.equal(v.tax.doneAgain, false); assert.equal(v.xp, xp, '经验不变');
    assert.deepEqual(has(await s.days(u, '2028-02-14', '2028-03-16'), /确定申告/), []);
    assert.deepEqual(has(await s.days(u, '2028-10-24', '2028-10-26'), /年末调整/), ['2028-10-25']);
  } finally { await s.stop(); }
});

test('应用里的“今年不用申告”：没绑邮箱的人也能选、能改回来；日期对不上、不在 1 月到 3 月 15 日、写法不对都不改；别人的改不了', async () => {
  const s = await start('2026-12-23');
  try {
    const u = await s.user(null, true), v = await s.user(null, true), put = (b, tok) => s.call('PUT', `/api/users/${u.id}/tax-skip`, b, tok || u.token);
    assert.equal((await put({ on: true, due: '2027-03-15' })).status, 409, '还没到 1 月');
    s.set('2027-02-01');
    for (const b of [null, {}, { on: 1, due: '2027-03-15' }, { on: true }]) assert.equal((await put(b)).status, 422);
    assert.equal((await put({ on: true, due: '2026-03-15' })).status, 409); assert.equal((await put({ on: true, due: '2028-03-15' })).status, 409);
    assert.ok([401, 403, 404].includes((await put({ on: true, due: '2027-03-15' }, v.token)).status)); assert.deepEqual(await s.store.listReminderMutes(u.id), []);
    const r = await put({ on: true, due: '2027-03-15' }); assert.equal(r.status, 200); assert.equal(r.body.muted, true);
    const g = await s.call('GET', `/api/users/${u.id}/tax-skip`, null, u.token); assert.equal(g.status, 200); assert.equal(g.body.muted, true); assert.equal(g.body.info.src.length, 3); assert.match(g.body.doneWarn, /请先不要标完成/);
    assert.ok([401, 403, 404].includes((await s.call('GET', `/api/users/${u.id}/tax-skip`, null, v.token)).status));
    const plan = (await s.call('GET', `/api/users/${u.id}/plan`, null, u.token)).body; assert.deepEqual(plan.view.tax, { applies: true, show: true, muted: true, doneNow: false, doneAgain: false }); assert.ok(!plan.reminders.some((x) => /确定申告/.test(x.text)));
    assert.match(plan.taxNote, /用户自己选了.*不是任何人判断过他不用申告/);
    assert.equal((await put({ on: false, due: '2027-03-15' })).body.muted, false);
    s.set('2027-03-16'); assert.equal((await put({ on: true, due: '2027-03-15' })).status, 409); assert.equal((await put({ on: true, due: '2028-03-15' })).status, 409);
    // 短期滞在的人本来就没有这两件
    const w = await s.user({ status: 'short' }, true); s.set('2028-02-01'); assert.equal((await s.call('PUT', `/api/users/${w.id}/tax-skip`, { on: true, due: '2028-03-15' }, w.token)).status, 409);
  } finally { await s.stop(); }
});

test('保存期限：“今年不用”在到期日 13 个月以后删；提醒的文字没有换（rkey 不变，升级当天不会多发一封）', async () => {
  const s = await start('2027-03-10');
  try {
    const u = await s.user(); await s.skip(u, 2027);
    s.set('2028-04-15'); assert.equal((await s.store.applyRetention()).reminderMutes, 0); s.set('2028-04-17'); assert.equal((await s.store.applyRetention()).reminderMutes, 1);
    const Y = eng('2027-03-10').YEARLY;
    assert.deepEqual([Y.jumin, Y.nencho, Y.kakutei].map((x) => rkeyOf('每年', x.txt).slice(0, 12)), ['4ae0d871b87e', '7645d613febd', '14be4e6a0597']);
  } finally { await s.stop(); }
});

// ---- 复核（2026-12-23）找到的几处 ----
test('3 月 16 日到 9 月标 4-5：没有另外写日期的算刚过去的那一次（完成日期记 3 月 15 日），下一次照常提醒；3 月 15 日以后建账号的人也能把日期改到上一次', async () => {
  const s = await start('2027-04-10');
  try {
    const done = (u, b) => s.call('PUT', `/api/users/${u.id}/tasks/4-5/done`, Object.assign({ done: true }, b), u.token);
    const log = async (u) => ((await s.store.getDoneLog(u.id, '4-5')) || {}).doneOn;
    const us = [await s.user(), await s.user(), await s.user(), await s.user()];
    // 三个入口：任务的接口、网页整体同步、助手
    assert.equal((await done(us[0])).status, 200);
    const st = (await s.call('GET', `/api/users/${us[1].id}`, null, us[1].token)).body;
    assert.equal((await s.call('PUT', `/api/users/${us[1].id}/state`, { profile: {}, done: Object.assign({}, st.done, { '4-5': true, '4-4': true }) }, us[1].token)).status, 200);
    const { execTool } = require('../src/assistant'), ctx = { store: s.store, user: await s.store.getUser(us[2].id), now: s.now() };
    const r = await execTool('mark_done', { id: '4-5' }, ctx); assert.match(r.note, /算的是2026年分的（完成日期记2027年3月15日）/);
    for (const u of us.slice(0, 3)) assert.equal(await log(u), '2027-03-15');
    assert.equal((await s.store.getDoneLog(us[1].id, '4-4')).doneOn, '2027-04-10', '别的任务照旧记今天');
    const t = (await s.call('GET', `/api/users/${us[0].id}/tax-skip`, null, us[0].token)).body;
    assert.deepEqual([t.near, t.doneNow, t.doneAgain, t.doneLast], [false, false, true, true]);
    // 自己写了日期的按写的算；写今天的算下一次，再改回上一次也行：建账号（4 月 10 日）之前的日子，4-5 可以，别的任务不行
    assert.equal((await done(us[3], { on: '2027-04-10' })).status, 200); assert.equal((await s.call('GET', `/api/users/${us[3].id}/tax-skip`, null, us[3].token)).body.doneNow, true);
    assert.equal((await done(us[3], { on: '2027-03-10' })).status, 200); assert.equal(await log(us[3]), '2027-03-10');
    assert.equal((await done(us[3], { on: '2026-03-16' })).status, 200); assert.equal((await done(us[3], { on: '2026-03-15' })).status, 422, '再上一次的不收'); assert.equal((await done(us[3], { on: '2027-04-11' })).status, 422);
    assert.equal((await done(us[3], { on: '2027-03-15' })).status, 200);
    assert.equal((await s.call('PUT', `/api/users/${us[3].id}/tasks/4-4/done`, { done: true, on: '2027-03-10' }, us[3].token)).status, 422);
    await s.days(us[0], '2027-10-24', '2027-11-02'); await s.days(us[0], '2028-02-14', '2028-03-16');
    for (const u of us) {
      const l = (await s.mails(u)).filter((m) => m.status === 'sent').map((m) => [new Date(Date.parse(m.sentAt) + 9 * 3600e3).toISOString().slice(0, 10), m.body]);
      assert.deepEqual(has(l, /年末调整：/), ['2027-10-25']); assert.deepEqual(has(l, /确定申告截止/), ['2028-02-16', '2028-03-08', '2028-03-15']);
    }
    // 10 月以后没写日期的照旧记今天
    s.set('2028-10-01'); const w = await s.user(); await done(w); assert.equal(await log(w), '2028-10-01');
    s.set('2028-09-30T23:59'); const x = await s.user(); await done(x); assert.equal(await log(x), '2028-03-15');
  } finally { await s.stop(); }
});

test('只发一封的那几件：发信商坏了一天多（重试都用完了）也不放弃，每 12 小时再试，到当天为止；好了以后发出一封，写实际还剩几天；别的提醒照旧', async () => {
  const s = await start('2026-10-25T09:05');
  try {
    const a = await s.user(), b = await s.user();
    await s.store.addEvent(b.id, { type: 'move', date: '2026-10-18' }); // 搬家：到期日 2026-11-01，另外一条真正的期限和年末调整在同一封里
    const c = await s.user(); await s.call('PUT', `/api/users/${c.id}/tasks/4-5/done`, { done: true }, c.token); await s.store.addEvent(c.id, { type: 'move', date: '2026-10-18' }); // 只有搬家
    const sch = createScheduler({ store: s.store, clock: s.now, appUrl: APP }), sent = [];
    let down = true;
    const sender = { name: 'fake', send: async (m) => { if (down) throw new Error('ECONNREFUSED'); sent.push([m.to, new Date(s.now() + 9 * 3600e3).toISOString().slice(0, 16), m.text]); } };
    const run = async (from, to) => { for (let t = at(from); t <= at(to); t += 30 * 60e3) { s.set(new Date(t + 9 * 3600e3).toISOString().slice(0, 16)); await sch.runOnce(); await deliverOutbox(s.store, sender, { now: s.now, sleep: async () => {}, prepare: (r) => sch.prepare(r), log: () => {} }); } };
    await run('2026-10-25T09:05', '2026-10-27T02:05');
    assert.deepEqual((await s.mails(a)).map((m) => [m.status, m.tries > 5]), [['queued', true]]);
    assert.deepEqual((await s.mails(c)).map((m) => m.status), ['failed'], '有下一封的照旧：重试用完就放弃');
    down = false; await run('2026-10-27T02:35', '2026-11-02T12:05');
    const of = (u) => sent.filter((x) => x[0] === u.mail);
    assert.equal(of(a).length, 1); assert.match(of(a)[0][1], /^2026-10-2[78]/); assert.match(of(a)[0][2], /年末调整[\s\S]*/); assert.match(of(a)[0][2], /还有 [45] 天/);
    assert.equal(of(b).filter((x) => /年末调整：/.test(x[2])).length, 1); assert.equal(of(c).length, 2, '前一天和当天');
    // 一直坏到当天：当天以后不再试，记为 failed 或“来不及”，不会永远排着
    s.set('2027-10-25T09:05'); const d = await s.user(); down = true; await run('2027-10-25T09:05', '2027-11-02T12:05');
    const m = (await s.mails(d)).filter((x) => /年末|^$/.test(x.body)); assert.equal(m.length, 1); assert.ok(['failed', 'dropped'].includes(m[0].status), m[0].status); assert.ok(m[0].tries >= 16 && m[0].tries <= 24, '最后半天多试几次，不会没完没了：试了 ' + m[0].tries + ' 次');
  } finally { await s.stop(); }
});

test('排着的时候误标 4-5 完成、邮件作废以后又取消（或把日期改到上一次）：还剩 2 天以上的重新排上这一封，最后两天的不再发；已经发过的不重发', async () => {
  const s = await start('2026-10-25T09:05');
  try {
    const put = (u, b) => s.call('PUT', `/api/users/${u.id}/tasks/4-5/done`, b, u.token), tick = async (d) => { s.set(d); await s.app.remind(); await s.app.deliver(); };
    const sch = createScheduler({ store: s.store, clock: s.now, appUrl: APP }), us = []; for (let i = 0; i < 4; i++) us.push(await s.user());
    const [a, b, c, sent] = us;
    assert.equal((await sch.runOnce()).mails, 4);
    s.set('2026-10-25T09:06'); for (const u of [a, b, c]) assert.equal((await put(u, { done: true })).status, 200);
    await s.app.deliver();
    assert.deepEqual((await s.mails(a)).map((m) => m.status), ['dropped']); assert.deepEqual((await s.mails(sent)).map((m) => m.status), ['sent']);
    await tick('2026-10-25T09:08'); assert.equal((await s.mails(a)).length, 1, '还标着完成：不重新排');
    s.set('2026-10-25T09:10'); assert.equal((await put(a, { done: false })).status, 200);
    await s.store.redateDone(b.id, '4-5', '2026-03-10');
    await tick('2026-10-25T10:05');
    for (const u of [a, b]) { const l = (await s.mails(u)).filter((m) => m.status === 'sent'); assert.equal(l.length, 1); assert.match(l[0].body, /年末调整[\s\S]*/); }
    await put(sent, { done: true }); await put(sent, { done: false }); await tick('2026-10-26T09:05');
    for (const u of [a, b, sent]) assert.equal((await s.mails(u)).filter((m) => m.status === 'sent').length, 1, '发过的不重发');
    // 最后两天才取消的：不再发（页面上看得到）
    s.set('2026-10-31T08:00'); await put(c, { done: false }); await tick('2026-10-31T09:05'); await tick('2026-11-01T09:05');
    assert.equal((await s.mails(c)).filter((m) => m.status === 'sent').length, 0);
    assert.equal((await s.store.listReminderSends(a.id)).filter((x) => x.due === '2026-11-01').length, 1);
  } finally { await s.stop(); }
});

test('确定申告的说明：预扣所得税的条件、发工资的一方不预扣的情形都写上，说明不全、另外可能要申报住民税；住民税的邮件不说“标完成就不提醒”', async () => {
  const s = await start('2027-03-08');
  try {
    const u = await s.user({ ins: false, age: false, city: 'other' }), [[, body]] = await s.days(u, '2027-03-08', '2027-03-08'); // 不带年金、国保的缴费提醒
    assert.match(body, /只有一处工资、而且工资全部要预扣所得税的，工资和退职以外的所得合计超过20万日元/);
    assert.match(body, /没有预扣义务、工资里不预扣所得税的（例如有些在日外国使领馆的职员、家事使用人）/); assert.match(body, /只列了常见的几种/);
    assert.match(body, /不用做所得税的确定申告/); assert.match(body, /做住民税的申报.*市区町村/); assert.match(body, /shinkoku-nagare\.htm/);
    assert.doesNotMatch(body, /万日元的，不用申告/);
    assert.match(body, /年末调整和确定申告标了只停这一次/); assert.doesNotMatch(body, /每年都有的事只停这一次/);
    const [[, j]] = await s.days(u, '2027-05-25', '2027-05-25'); assert.match(j, /住民税：6月前后/); assert.match(j, /\n查看全部提醒：\n/); assert.doesNotMatch(j, /标了以后不再提醒/); assert.match(j, /每年只发这一封.*标完成.*不影响/); assert.doesNotMatch(body, /每年只发这一封/);
    await s.call('PUT', `/api/users/${u.id}/tasks/4-4/done`, { done: true }, u.token);
    const g = (await s.call('GET', `/api/users/${u.id}/tax-skip`, null, u.token)).body; assert.match(g.juminNote, /标完成不会停/);
    assert.ok((await s.call('GET', `/api/users/${u.id}/reminders`, null, u.token)).body.some((r) => /^住民税/.test(r.text)));
    const v = await s.user({ ins: true }); assert.equal((await s.call('GET', `/api/users/${v.id}/tax-skip`, null, v.token)).body.juminNote, '');
  } finally { await s.stop(); }
});

test('“今年不用”的次数有上限：每个账号 1 小时 20 次，超过的不改、不留痕，链接的页面不变；改回来不限；另一个账号不受影响', async () => {
  const s = await start('2027-03-08');
  try {
    const u = await s.user(), v = await s.user(), audit = async () => (await s.store.auditRows()).filter((r) => r.action === 'remind.mute').length;
    let page = null;
    for (let i = 0; i < 60; i++) { const r = await s.skip(u, 2027, i % 2 === 1); assert.equal(r.status, 200); if (i === 0) page = r.text; if (i % 2 === 0) assert.equal(r.text, page); }
    assert.equal(await audit(), 40, '20 次点、20 次改回来'); assert.deepEqual(await mutes(s, u), []);
    const p = await s.call('PUT', `/api/users/${u.id}/tax-skip`, { on: true, due: '2027-03-15' }, u.token); assert.equal(p.status, 429); assert.ok(p.headers.get('retry-after'));
    await s.skip(v, 2027); assert.equal((await mutes(s, v)).length, 1);
    s.set('2027-03-08T13:01'); await s.skip(u, 2027); assert.equal((await mutes(s, u)).length, 1);
    // 已经点过的再点：不算次数、不留痕
    const n = await audit(); for (let i = 0; i < 25; i++) await s.skip(u, 2027); assert.equal(await audit(), n);
    assert.equal((await s.call('PUT', `/api/users/${u.id}/tax-skip`, { on: false, due: '2027-03-15' }, u.token)).body.muted, false);
    assert.equal((await s.call('PUT', `/api/users/${u.id}/tax-skip`, { on: true, due: '2027-03-15' }, u.token)).status, 200);
  } finally { await s.stop(); }
});

test('确认页对谁都带“已经点过、想改回来”的链接，和应用“提醒”页的链接', async () => {
  const s = await start('2027-03-08');
  try {
    const u = await s.user(), before = (await s.skip(u, 2027, false, 'GET')).text;
    const link = /<a id="tax-undo-link" href="(\/api\/tax-skip\?t=[^"]+undo=1)"/.exec(before); assert.ok(link, before); assert.match(before, /已经点过/); assert.match(before, /所得税的确定申告；不用做的人，有时还要向市区町村申报住民税/); assert.match(before, /href="\/#reminders"/);
    const done = await s.skip(u, 2027); assert.match(done.text, /href="\/#reminders"/);
    assert.equal((await s.skip(u, 2027, false, 'GET')).text, before, '点过以后再打开还是同一页');
    const r = await s.call('GET', link[1].replace(/&amp;/g, '&')); assert.match(r.text, /id="tax-undo-go"/); assert.equal((await mutes(s, u)).length, 1);
  } finally { await s.stop(); }
});

test('SQLite：退回旧版本期间删掉的账号留下的“今年不用”，再升级打开库时清掉（别人的不动），搬到 PostgreSQL 不会被它挡住', async () => {
  const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), { createStore } = require('../src/store'), { DatabaseSync } = require('node:sqlite');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zn-mute-')), file = path.join(dir, 'a.db'), M = { topic: 'kakutei', due: '2027-03-15', rkey: 'x' };
  try {
    let st = createStore(file, { backend: 'sqlite' }); const a = await st.createUser('v'), b = await st.createUser('v');
    await st.setReminderMute(a.id, M, true); await st.setReminderMute(b.id, M, true); await st.close();
    const db = new DatabaseSync(file); db.exec('PRAGMA foreign_keys=OFF'); db.prepare('DELETE FROM sessions WHERE user_id=?').run(a.id); db.prepare('DELETE FROM users WHERE id=?').run(a.id); db.close(); // 旧版本删号：不认识这张表
    st = createStore(file, { backend: 'sqlite' });
    assert.deepEqual(await st.listReminderMutes(a.id), []); assert.equal((await st.listReminderMutes(b.id)).length, 1); await st.close();
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('隐私政策：发给 AI 模型的那一段写了“今年不用申告”和标完成的日期（get_plan 的 taxNote 会带出去），给律师的交接文件里引的是同一段', () => {
  const fs = require('node:fs'), path = require('node:path'), read = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
  const e = eng('2027-02-01', { mutes: [{ topic: 'kakutei', due: '2027-03-15' }] }); assert.match(e.plan().taxNote, /我今年不用申告/);
  assert.match(eng('2027-02-01', { done: { '4-5': true }, doneLog: [{ nodeId: '4-5', doneOn: '2025-12-20', dueOn: null }] }).plan().taxNote, /2025年12月20日/);
  const ai = /<b>AI 模型<\/b>([^\n]*?)<\/li>/.exec(read('web/privacy.html'))[1];
  assert.match(ai, /标了完成的日期/); assert.match(ai, /我今年不用申告/); assert.match(ai, /Anthropic, PBC/);
  assert.ok(read('docs/handoff/lawyer.md').includes(ai), '第 28 条那一问里引的原文和隐私政策不一样了');
});
