// 日语考试的引擎部分（src/engine.js 的 examEffects、examView、examReminders，src/exams.js 的纯函数）：
// 4-11、4-12 是参考（不算经验值、不进下一关、不能标完成）；提醒里你填的日期标“考试”、待核实的资料日期标“考试待核实”；
// 结果的影响是自测：积分照 hspPoints 算、已在日本取得学位的 N2 不另外加分、BJT 不给数字、永住那一行的数字隐去；不写“能批”。
const test = require('node:test');
const assert = require('node:assert/strict');
const createEngine = require('../src/engine');
const exams = require('../src/exams');
const { EMPTY_PROFILE } = require('../src/store');
const { assertNoJudgment, assertNoRank } = require('./no-judgment');
const PERSONAS = require('./fixtures/personas.json');

const PNAMES = Object.keys(PERSONAS).filter((k) => !k.startsWith('_'));
const eng = (profile, extra, now) => createEngine(Object.assign({ profile: Object.assign({}, EMPTY_PROFILE, { cond: {} }, profile), now: now || '2026-08-01' }, extra || {}));
const COND = { pEdu: '20', pAge: '30', pInc: '600', pExp: '5', pJp: 'none' };

test('4-11、4-12 是参考：不算经验值、不进下一关和助手的待办；选了永住的提一句 5-1（不复述待核实的内容）', () => {
  for (const name of PNAMES) {
    const e = eng(PERSONAS[name]), R = e.compute();
    for (const id of ['4-11', '4-12']) assert.ok(['ref', 'na', 'locked'].includes(R[id].state), name + ' ' + id);
    const nq = e.nextQuest(R); assert.ok(!nq || !['4-11', '4-12'].includes(nq.id));
    assert.ok(e.plan().tasks.every((t) => !['4-11', '4-12'].includes(t.id)));
    for (const n of e.routeView().nodes.filter((x) => ['4-11', '4-12'].includes(x.id))) { assert.equal(n.xp, 0); assert.equal(n.ref, true); }
  }
  const pr = eng(Object.assign({}, PERSONAS.work, { lifeGoal: 'pr' })).compute()['4-11'];
  assert.equal(pr.state, 'ref'); assert.match(pr.note, /见 5-1（待核实，以入管厅公布为准）/); assert.doesNotMatch(pr.note.replace('5-1', ''), /考虑要素|B1|\d/);
  // 2026-12-25 核对后不再是资料整理中；永住的日语一行只有搜索摘录，还是待核实、隐去数字
  const n = eng({}).NODES.find((x) => x.id === '4-11');
  assert.ok(!n.pending); assert.match(n.rows.find((r) => r[0] === '永住新指南里的日语能力')[1], /^待核实：/);
});

test('提醒：你填的日期和核对官网后记下的标“考试”（带邮件用的一句，不写“到期”）；待核实的资料日期标“考试待核实”，只在页面上', () => {
  const plans = [
    { id: 'a', examId: 'jlpt', sessionId: '2026-12', dates: { applyClose: { date: '2026-09-07', src: 'user', from: 'data' } } },
    { id: 'b', examId: 'jft', sessionId: null, dates: { exam: { date: '2026-10-15', src: 'user' } } }
  ];
  const rs = eng(PERSONAS.work, { examPlans: plans }).reminders().filter((r) => /^考试/.test(r.tag));
  const by = (t) => rs.find((r) => r.txt === t);
  const open = by('考试：JLPT（2026年12月）报名开始（待核实，请以官网为准）');
  assert.equal(open.tag, '考试待核实'); assert.equal(open.mail, null); assert.equal(open.dl, false);
  const close = by('考试：JLPT（2026年12月）报名截止（你核对官网后记下的）');
  assert.equal(close.tag, '考试'); assert.equal(close.mail, '考试：JLPT 报名截止（你核对官网后记下的）'); assert.equal(close.dl, false, '不写“到期”');
  const jft = by('考试：JFT-Basic（自己填的日期）考试日（你填的）');
  assert.equal(jft.tag, '考试'); assert.equal(jft.date, '2026-10-15');
  assert.equal(by('考试：JLPT（2026年12月）考试日（待核实，请以官网为准）').tag, '考试待核实');
  // 过了的日子不提醒；人还在中国的（没有在留卡）也有
  assert.equal(eng(PERSONAS.work, { examPlans: plans }, '2026-12-07').reminders().filter((r) => /^考试/.test(r.tag)).length, 0);
  assert.ok(eng({ status: 'none' }, { examPlans: plans }).reminders().some((r) => r.tag === '考试'));
});

test('结果的影响（自测）：积分照 hspPoints 换 pJp 算；已在日本取得学位的 N2 不加分；没填积分条件的不算；BJT 不给数字；永住一行数字隐去', () => {
  const e = eng({ status: 'work', cond: COND });
  const n1 = e.examEffects('jlpt', 'N1').find((x) => x.goal === 'hsp');
  const c = e.condNow();
  assert.equal(n1.from, e.hspPoints(c).total); assert.equal(n1.to, e.hspPoints(Object.assign({}, c, { pJp: 'n1' })).total);
  assert.equal(n1.basis, 'user'); assert.match(n1.text, /按你填的积分条件自测：现在 \d+ 分，换成 N1 合格后 \d+ 分（积分以入管审查为准）/);
  // 积分条件里的日语已经是 N2（刚用这条成绩更新过）：不写“现在 50 分，换成 N2 合格后 50 分”
  const e2 = eng({ status: 'work', cond: Object.assign({}, COND, { pJp: 'n2' }) }), done = e2.examEffects('jlpt', 'N2').find((x) => x.goal === 'hsp');
  assert.equal(done.already, true); assert.equal(done.from, done.to); assert.equal(done.from, e2.hspPoints(e2.condNow()).total);
  assert.match(done.text, /^按你填的积分条件自测：现在 \d+ 分，已经按 N2 合格算进去了（积分以入管审查为准）；/); assert.doesNotMatch(done.text, /换成/);
  assert.match(e2.examEffects('jlpt', 'N1').find((x) => x.goal === 'hsp').text, /现在 \d+ 分，换成 N1 合格后 \d+ 分/, '别的级别照旧写换成之后');
  const jd = eng({ status: 'work', cond: Object.assign({}, COND, { pJd: 'yes' }) }).examEffects('jlpt', 'N2').find((x) => x.goal === 'hsp');
  assert.equal(jd.to, jd.from, '在日本取得学位的，N2 不另外加分'); assert.match(jd.text, /N2 不另外加分/);
  const none = eng({ status: 'work' }).examEffects('jlpt', 'N2').find((x) => x.goal === 'hsp');
  assert.equal(none.basis, 'none'); assert.match(none.text, /填了积分条件才能自测/); assert.equal(none.to, undefined);
  const n3 = e.examEffects('jlpt', 'N3').find((x) => x.goal === 'hsp');
  assert.match(n3.text, /N3 没有日语加分/); assert.equal(n3.to, undefined);
  const bjt = e.examEffects('bjt', null, 480).find((x) => x.goal === 'hsp');
  assert.equal(bjt.unconfirmed, true); assert.doesNotMatch(bjt.text, /\d+\s*分/, 'BJT 不给加分数字（C5）');
  const pr = e.examEffects('jlpt', 'N2').find((x) => x.goal === 'pr');
  assert.equal(pr.hidden, true); assert.doesNotMatch(pr.text.replace(/5-1/g, ''), /[0-9０-９]/, '永住一行待核实、数字隐去（C3）');
  assert.doesNotMatch(pr.text, /B1/);
  assert.equal(e.examEffects('eju', 'N2').length, 0);
});

test('六个人物 × 每个考试 × 级别：影响的文字没有“能批”一类的结论、没有排名的说法，都标自测', () => {
  for (const name of PNAMES) for (const cond of [{}, COND]) {
    const e = eng(Object.assign({}, PERSONAS[name], { cond }));
    for (const [id, lv, sc] of [['jlpt', 'N1'], ['jlpt', 'N2'], ['jlpt', 'N5'], ['jlpt', null], ['bjt', null, 600], ['jft', null, 200], ['jtest'], ['nattest']]) {
      for (const x of e.examEffects(id, lv, sc)) {
        assert.equal(x.selfTest, true); assertNoJudgment(x.text, name + ' ' + id + ' ' + x.goal); assertNoRank(x.text, name + ' ' + id);
        assert.ok(['user', 'unverified', 'verified', 'none'].includes(x.basis));
      }
    }
  }
});

test('离目标还差什么的日语一项：有合格记录时用最近一次（按考试日期），点进去是“日语考试”页；永住体检的日语一行只说“已记录”（C4）', () => {
  const results = [
    { id: 'r1', examId: 'jlpt', level: 'N3', passed: 'yes', takenOn: '2025-12-07' },
    { id: 'r2', examId: 'jlpt', level: 'N2', passed: 'yes', takenOn: '2026-07-05' },
    { id: 'r3', examId: 'jlpt', level: 'N1', passed: 'no', takenOn: '2026-12-06' }
  ];
  const e = eng(Object.assign({}, PERSONAS.work, { lifeGoal: 'pr', jp: 'n2' }), { examResults: results }, '2026-12-07');
  const g = e.goalGaps().find((x) => x.key === 'jp');
  assert.equal(g.mine, '你记录的：JLPT N2 合格（2026年7月）'); assert.equal(g.href, '#exams');
  assert.equal(e.examView().latestPassed.id, 'r2');
  assert.equal(e.roadmap().exams.href, '#exams'); assert.equal(e.roadmap().exams.latest.id, 'r2');
  const row = e.prCheck().rows.find((x) => x[0] === '日语能力');
  assert.ok(row, '永住体检有日语一行');
  assert.match(JSON.stringify(row), /已填 N2（入管厅认可的证明方法以官方公布为准）/);
});

test('src/exams.js：levelToProfile 只在 JLPT 合格时改；没填过积分条件的不替他填；比原来低的标 downgrade；其他考试返回 null（C5）', () => {
  assert.deepEqual(exams.levelToProfile('jlpt', 'N2', 'yes', { jp: '', cond: {} }), { patch: { jp: 'n2' } });
  assert.deepEqual(exams.levelToProfile('jlpt', 'N1', 'yes', { jp: 'n2', cond: COND }), { patch: { jp: 'n1', cond: Object.assign({}, COND, { pJp: 'n1' }) } });
  assert.deepEqual(exams.levelToProfile('jlpt', 'N4', 'yes', { jp: 'n2', cond: {} }), { downgrade: true, patch: { jp: 'low' } });
  assert.deepEqual(exams.levelToProfile('jlpt', 'N2', 'yes', { jp: 'n2', cond: {} }), { same: true });
  assert.equal(exams.levelToProfile('jlpt', 'N2', 'no', {}), null);
  assert.equal(exams.levelToProfile('bjt', null, 'na', {}), null);
  assert.equal(exams.levelToProfile('jft', null, 'yes', {}), null);
  // 计划的日期：用户填的优先，资料里的读的时候再取（review 27）
  const X = createEngine({}).examData();
  const t = exams.resolveDates({ examId: 'jlpt', sessionId: '2026-12', dates: { exam: { date: '2026-12-06', src: 'user', from: 'data' } } }, X);
  assert.deepEqual(t.map((x) => [x.key, x.src, x.from]), [['applyOpen', 'data', null], ['applyClose', 'data', null], ['exam', 'user', 'data']]);
  assert.equal(exams.dateNote(t[0]), '（待核实，请以官网为准）'); assert.equal(exams.dateNote(t[2]), '（你核对官网后记下的）');
  // 目标只收级别或分数（review 14）
  assert.equal(exams.targetOf(X.exams[0], 'n2'), 'N2'); assert.equal(exams.targetOf(X.exams[0], '120'), '120');
  assert.throws(() => exams.targetOf(X.exams[0], '想考过'), /target/); assert.throws(() => exams.targetOf(X.exams[3], 'N2'), /target/);
});
