// 日语考试的接口：资料（不用登录）、计划（日期只用资料里的和你填的，“我核对过官网”记为你填的并留着来源）、成绩（不记受验番号）、
// 用成绩更新“我的情况”（只在 JLPT 合格时；比原来低的先问；没填过积分条件的不替他填）、结果的影响（自测，不保存）、
// 限流和上限、删除算“收回”、留痕不记考试名、删账号时清空。
const test = require('node:test');
const assert = require('node:assert/strict');
const { createApp, TERMS_VERSION: V } = require('../src/server');
const exams = require('../src/exams');
const { assertNoJudgment } = require('./no-judgment');

async function start(opts) {
  const app = createApp(Object.assign({ now: '2026-12-07T03:00:00Z' }, opts));
  await new Promise((ok) => app.server.listen(0, '127.0.0.1', ok));
  const base = 'http://127.0.0.1:' + app.server.address().port;
  const call = async (method, p, body, token) => {
    const r = await fetch(base + p, { method, headers: Object.assign(body ? { 'content-type': 'application/json' } : {}, token ? { authorization: 'Bearer ' + token } : {}), body: body ? JSON.stringify(body) : undefined });
    const text = await r.text();
    return { status: r.status, body: text && /json/.test(r.headers.get('content-type') || '') ? JSON.parse(text) : text };
  };
  const newUser = async (profile) => {
    const u = (await call('POST', '/api/users', { accept: V })).body;
    const r = await call('PATCH', `/api/users/${u.id}/profile`, Object.assign({ status: 'work', entry: '2020-04-01', addr: '2020-04-03', arrive: '2020-04-01' }, profile || {}), u.token);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    return u;
  };
  return { app, call, newUser, stop: async () => { app.server.close(); await app.store.close(); } };
}

test('GET /api/exams：不用登录；资料全部待核实，带官方链接；不写民间学校的名字', async () => {
  const s = await start();
  try {
    const r = await s.call('GET', '/api/exams');
    assert.equal(r.status, 200);
    assert.deepEqual(r.body.exams.map((e) => e.id), ['jlpt', 'bjt', 'jft', 'jtest', 'nattest']);
    for (const e of r.body.exams.concat(r.body.routes)) { assert.ok(e.src.every((x) => /^https:\/\//.test(x[1]))); assert.equal(typeof e.unverified, 'number'); }
    assert.match(r.body.note, /待核实/);
  } finally { s.stop(); }
});

test('考试计划：选场次（资料里的日期标待核实、不发邮件）或自己填日期（进提醒）；“我核对过官网”记为你填的、留着来源；不收号码和自由文字', async () => {
  const s = await start();
  try {
    const u = await s.newUser(), other = await s.newUser(), P = `/api/users/${u.id}/exam-plans`;
    assert.equal((await s.call('POST', P, { examId: 'jlpt', sessionId: '2026-12' })).status, 401);
    assert.equal((await s.call('POST', P, { examId: 'jlpt', sessionId: '2026-12' }, other.token)).status, 401, '别人的令牌');
    // 校验
    for (const bad of [{ examId: 'eju' }, { examId: 'jlpt' }, { examId: 'jlpt', sessionId: 'x' }, { examId: 'jlpt', sessionId: '2026-12', target: 'N6' }, { examId: 'jlpt', sessionId: '2026-12', target: '我想考过' },
      { examId: 'jlpt', dates: { exam: '2027-02-30' } }, { examId: 'jlpt', dates: { foo: '2027-07-04' } }, { examId: 'jlpt', sessionId: '2026-12', extra: 1 }, { examId: 'jlpt', sessionId: '2026-12', 受験番号: '1234' }]) {
      assert.equal((await s.call('POST', P, bad, u.token)).status, 422, JSON.stringify(bad));
    }
    // 2027年7月的场次：资料里没有日期，自己填
    const a = await s.call('POST', P, { examId: 'jlpt', sessionId: '2027-07', target: 'n2', dates: { exam: '2027-07-04', applyClose: '2027-04-15' } }, u.token);
    assert.equal(a.status, 201, JSON.stringify(a.body));
    assert.equal(a.body.plan.target, 'N2');
    assert.deepEqual(a.body.plan.timeline.map((x) => [x.key, x.src, x.mailed]), [['applyClose', 'user', true], ['exam', 'user', true]]);
    assert.match(a.body.plan.timeline[0].note, /你填的/);
    // 2026年12月的场次（今天已经过了报名期，只剩考试日）
    const b = await s.call('POST', P, { examId: 'jlpt', sessionId: '2026-12' }, u.token);
    assert.equal(b.status, 201);
    const ex = b.body.plan.timeline.find((x) => x.key === 'exam');
    assert.deepEqual([ex.src, ex.verified, ex.mailed, ex.date], ['data', false, false, '2026-12-06']);
    assert.match(ex.note, /待核实，请以官网为准/);
    // 提醒页：你填的日期标“考试”，待核实的资料日期不在（已过）；另建一份明年的
    const rm = JSON.stringify((await s.call('GET', `/api/users/${u.id}/plan`, null, u.token)).body.reminders);
    assert.ok(rm.includes('考试：JLPT（2027年7月）考试日（你填的）'), rm);
    assert.ok(!rm.includes('考试：JLPT（2026年12月）'), '2026年12月6日已经过了');
    // 我核对过官网：只能采用资料里有的日期
    assert.equal((await s.call('PUT', P + '/' + a.body.plan.id, { adopt: ['exam'] }, u.token)).status, 422, '2027年7月资料里没有考试日');
    const c = await s.call('PUT', P + '/' + b.body.plan.id, { adopt: ['exam'] }, u.token);
    assert.equal(c.status, 200, JSON.stringify(c.body));
    const ce = c.body.plan.timeline.find((x) => x.key === 'exam');
    assert.deepEqual([ce.src, ce.from, ce.mailed], ['user', 'data', true]);
    assert.match(ce.note, /你核对官网后记下的/);
    // 清掉自己填的日期
    const d = await s.call('PUT', P + '/' + a.body.plan.id, { dates: { applyClose: '' }, target: '' }, u.token);
    assert.deepEqual(d.body.plan.timeline.map((x) => x.key), ['exam']); assert.equal(d.body.plan.target, null);
    const own = (await s.call('POST', P, { examId: 'bjt', target: '480', dates: { exam: '2027-01-20' } }, u.token)).body.plan;
    assert.equal(own.target, '480'); assert.equal(own.session, '');
    assert.equal((await s.call('PUT', P + '/' + own.id, { dates: { exam: '' } }, u.token)).status, 422, '没选资料场次时至少留一个日期');
    assert.equal((await s.call('DELETE', P + '/' + own.id, null, u.token)).status, 204);
    // 读：只读自己的
    const v = await s.call('GET', `/api/users/${u.id}/exams`, null, u.token);
    assert.equal(v.body.plans.length, 2); assert.match(v.body.note, /待核实的日期只在这一页显示/);
    assert.equal((await s.call('GET', `/api/users/${other.id}/exams`, null, other.token)).body.plans.length, 0);
    // 删除
    assert.equal((await s.call('DELETE', P + '/' + a.body.plan.id, null, other.token)).status, 401);
    assert.equal((await s.call('DELETE', `/api/users/${other.id}/exam-plans/` + a.body.plan.id, null, other.token)).status, 404);
    assert.equal((await s.call('DELETE', P + '/' + a.body.plan.id, null, u.token)).status, 204);
    assert.equal((await s.call('GET', `/api/users/${u.id}/exams`, null, u.token)).body.plans.length, 1);
  } finally { s.stop(); }
});

test('考试成绩：备注不收受验番号、7 位以上的数字、个人编号；考试日期不晚于今天；级别和分数要在范围里', async () => {
  const s = await start();
  try {
    const u = await s.newUser(), R = `/api/users/${u.id}/exam-results`;
    const bad = [
      [{ examId: 'jlpt', passed: 'yes', level: 'N2', note: '受験番号 12A3456' }, /受验番号/],
      [{ examId: 'jlpt', passed: 'yes', level: 'N2', note: '准考证在抽屉里' }, /受验番号/],
      [{ examId: 'jlpt', passed: 'yes', level: 'N2', note: '号码 1234 5678' }, /受验番号/],
      [{ examId: 'jlpt', passed: 'yes', level: 'N2', note: 'x'.repeat(61) }, /60/],
      [{ examId: 'jlpt', passed: 'yes', level: 'N2', takenOn: '2026-12-08' }, /不晚于今天/],
      [{ examId: 'jlpt', passed: 'yes' }, /级别/],
      [{ examId: 'jlpt', passed: 'yes', level: 'N6' }, /level/],
      [{ examId: 'jlpt', passed: 'yes', level: 'N2', score: 181 }, /score/],
      [{ examId: 'bjt', passed: 'na', level: 'N2' }, /级别/],
      [{ examId: 'bjt', passed: 'na', score: 801 }, /score/],
      [{ examId: 'jlpt', passed: 'maybe', level: 'N2' }, /passed/],
      [{ examId: 'jlpt', passed: 'yes', level: 'N2', examNo: '1' }, /受验番号/],
      [{ examId: 'jlpt', passed: 'yes', level: 'N2', foo: 1 }, /未知字段/]
    ];
    for (const [b, re] of bad) { const r = await s.call('POST', R, b, u.token); assert.equal(r.status, 422, JSON.stringify(b)); assert.match(r.body.error, re); }
    // 疑似个人编号（12 位）也被拦下（7 位以上数字的规则先拦）
    assert.equal((await s.call('POST', R, { examId: 'jlpt', passed: 'yes', level: 'N2', note: 'MyNumber 1234-5678-9012' }, u.token)).status, 422);
    const ok = await s.call('POST', R, { examId: 'jlpt', passed: 'yes', level: 'n2', score: 120, takenOn: '2026-07-05', note: '证书放在文件夹里' }, u.token);
    assert.equal(ok.status, 201, JSON.stringify(ok.body));
    assert.equal(ok.body.result.level, 'N2'); assert.equal(ok.body.result.score, 120); assert.equal(ok.body.applied, false, '没带 apply 不改我的情况');
    assert.equal(ok.body.result.text, 'JLPT N2 120分 合格（2026年7月）');
    const bjt = await s.call('POST', R, { examId: 'bjt', passed: 'na', score: 480, takenOn: '2026-10-01', apply: true }, u.token);
    assert.equal(bjt.status, 201); assert.equal(bjt.body.applied, false, 'BJT 能否加分待确认，不改我的情况（C5）');
    // 改一条
    const e = await s.call('PUT', R + '/' + ok.body.result.id, { certOn: '2026-09-20' }, u.token);
    assert.equal(e.status, 200, JSON.stringify(e.body)); assert.equal(e.body.result.certOn, '2026-09-20'); assert.equal(e.body.result.level, 'N2');
    assert.equal((await s.call('PUT', R + '/nope', { certOn: '2026-09-20' }, u.token)).status, 404);
  } finally { s.stop(); }
});

test('用成绩更新我的情况：JLPT 合格才改日语水平；积分条件只在填过时一起改；比原来低的先问；version 加一', async () => {
  const s = await start();
  try {
    const R = (u) => `/api/users/${u.id}/exam-results`;
    // 没填过积分条件：只改 jp，不替他填 cond（review 12）
    const a = await s.newUser({ lifeGoal: 'pr' });
    const r1 = await s.call('POST', R(a), { examId: 'jlpt', passed: 'yes', level: 'N2', takenOn: '2026-07-05', apply: true }, a.token);
    assert.equal(r1.status, 201); assert.equal(r1.body.applied, true);
    assert.equal(r1.body.profile.jp, 'n2'); assert.deepEqual(r1.body.profile.cond, {}); assert.equal(r1.body.profile.condOn, '');
    assert.ok(r1.body.version > 0);
    assert.equal(r1.body.result.applied, true);
    // 离目标还差什么：日语一项用最近一次合格的记录，点进去是“日语考试”页
    const st = s.app.store, { engineFor } = require('../src/state');
    const jp = (await engineFor(st, await st.getUser(a.id), '2026-12-07')).goalGaps().find((x) => x.key === 'jp');
    assert.equal(jp.mine, '你记录的：JLPT N2 合格（2026年7月）'); assert.equal(jp.href, '#exams');
    // 填过积分条件：一起改 pJp；积分自测跟着变
    const b = await s.newUser({ cond: { pEdu: '20', pAge: '30', pInc: '600', pExp: '5', pJp: 'none' } });
    const eff0 = await s.call('GET', `/api/users/${b.id}/exams/effects?exam=jlpt&level=N1`, null, b.token);
    assert.equal(eff0.status, 200); assert.equal(eff0.body.selfTest, true); assert.match(eff0.body.note, /自测，不是能否获批的判断/);
    const hsp = eff0.body.effects.find((x) => x.goal === 'hsp');
    assert.equal(hsp.basis, 'user'); assert.ok(hsp.to > hsp.from);
    for (const x of eff0.body.effects) assertNoJudgment(x.text, x.goal);
    const r2 = await s.call('POST', R(b), { examId: 'jlpt', passed: 'yes', level: 'N1', apply: true }, b.token);
    assert.equal(r2.body.profile.jp, 'n1'); assert.equal(r2.body.profile.cond.pJp, 'n1'); assert.equal(r2.body.profile.cond.pEdu, '20');
    // 比原来低：先问
    const r3 = await s.call('POST', R(b), { examId: 'jlpt', passed: 'yes', level: 'N3', apply: true }, b.token);
    assert.equal(r3.status, 201); assert.equal(r3.body.needConfirm, 'downgrade'); assert.equal(r3.body.applied, false);
    assert.equal((await s.call('GET', `/api/users/${b.id}`, null, b.token)).body.profile.jp, 'n1', '没改');
    const r4 = await s.call('PUT', R(b) + '/' + r3.body.result.id, { apply: true, allowDowngrade: true }, b.token);
    assert.equal(r4.status, 200, JSON.stringify(r4.body)); assert.equal(r4.body.applied, true); assert.equal(r4.body.profile.jp, 'n3'); assert.equal(r4.body.profile.cond.pJp, 'none');
    // 不合格的不改
    const r5 = await s.call('POST', R(b), { examId: 'jlpt', passed: 'no', level: 'N1', apply: true }, b.token);
    assert.equal(r5.body.applied, false); assert.equal(r5.body.needConfirm, undefined);
    // effects 的校验
    for (const q of ['exam=eju', 'exam=jlpt&level=N9', 'exam=bjt&score=900', 'exam=bjt&score=abc']) assert.equal((await s.call('GET', `/api/users/${b.id}/exams/effects?` + q, null, b.token)).status, 422, q);
    const bj = (await s.call('GET', `/api/users/${b.id}/exams/effects?exam=bjt&score=480`, null, b.token)).body.effects.find((x) => x.goal === 'hsp');
    assert.doesNotMatch(bj.text, /\d+\s*分/, 'BJT 不给加分数字'); assert.equal(bj.unconfirmed, true);
  } finally { s.stop(); }
});

test('上限 409、限流 429；删除算“收回”（条款改版后也能删）；留痕不记考试名；删账号时清空', async () => {
  const s = await start({ writeLimits: { examUser: [{ max: 1000, windowMs: 3600000 }] } });
  try {
    const u = await s.newUser(), P = `/api/users/${u.id}/exam-plans`;
    for (let i = 0; i < exams.PLANS_MAX; i++) assert.equal((await s.call('POST', P, { examId: 'jlpt', sessionId: '2026-12' }, u.token)).status, 201);
    const full = await s.call('POST', P, { examId: 'jlpt', sessionId: '2026-12' }, u.token);
    assert.equal(full.status, 409); assert.match(full.body.error, /最多存 10 份/);
    const res = await s.call('POST', `/api/users/${u.id}/exam-results`, { examId: 'jlpt', passed: 'yes', level: 'N2' }, u.token);
    // 留痕只有动作
    const audit = (await s.app.store.auditRows()).filter((r) => /^exam\./.test(r.action));
    assert.ok(audit.length >= 11);
    for (const a of audit) assert.ok(a.detail == null || !/jlpt|N2|2026/.test(JSON.stringify(a.detail)), JSON.stringify(a));
    assert.equal(res.status, 201);
    const plans = await s.app.store.listExamPlans(u.id);
    assert.equal((await s.call('DELETE', P + '/' + plans[0].id, null, u.token)).status, 204);
    assert.equal((await s.app.store.listExamPlans(u.id)).length, exams.PLANS_MAX - 1);
    // 删账号
    await s.call('POST', `/api/users/${u.id}/exam-results`, { examId: 'jlpt', passed: 'yes', level: 'N2' }, u.token);
    assert.equal((await s.call('DELETE', `/api/users/${u.id}`, null, u.token)).status, 204);
    assert.equal((await s.app.store.listExamPlans(u.id)).length, 0);
    assert.equal((await s.app.store.listExamResults(u.id)).length, 0);
  } finally { s.stop(); }
  const t = await start({ writeLimits: { examUser: [{ max: 2, windowMs: 3600000 }] } });
  try {
    const u = await t.newUser(), P = `/api/users/${u.id}/exam-plans`;
    assert.equal((await t.call('POST', P, { examId: 'jlpt', sessionId: '2026-12' }, u.token)).status, 201);
    assert.equal((await t.call('POST', `/api/users/${u.id}/exam-results`, { examId: 'jlpt', passed: 'no', level: 'N2' }, u.token)).status, 201);
    assert.equal((await t.call('POST', P, { examId: 'jlpt', sessionId: '2026-12' }, u.token)).status, 429, '页面和成绩合计计数');
  } finally { t.stop(); }
});

test('条款改版后没重新同意：考试的计划和成绩只能删（算“收回”），不能看、不能记', async () => {
  const s = await start({ termsVersion: '2099-01-01' });
  try {
    const st = s.app.store, u = await st.createUser('2000-01-01');
    const p = await st.addExamPlan(u.id, { examId: 'jlpt', sessionId: '2026-12', dates: {} }), r = await st.addExamResult(u.id, { examId: 'jlpt', passed: 'yes', level: 'N2' });
    assert.equal((await s.call('GET', `/api/users/${u.id}/exams`, null, u.token)).status, 409);
    assert.equal((await s.call('POST', `/api/users/${u.id}/exam-plans`, { examId: 'jlpt', sessionId: '2026-12' }, u.token)).status, 409);
    assert.equal((await s.call('PUT', `/api/users/${u.id}/exam-plans/${p.id}`, { target: 'N1' }, u.token)).status, 409);
    assert.equal((await s.call('POST', `/api/users/${u.id}/exam-results`, { examId: 'jlpt', passed: 'no', level: 'N1' }, u.token)).status, 409);
    assert.equal((await s.call('DELETE', `/api/users/${u.id}/exam-plans/${p.id}`, null, u.token)).status, 204);
    assert.equal((await s.call('DELETE', `/api/users/${u.id}/exam-results/${r.id}`, null, u.token)).status, 204);
    assert.equal((await s.call('DELETE', `/api/users/${u.id}/exam-results/${r.id}`, null, u.token)).status, 404);
  } finally { s.stop(); }
});
