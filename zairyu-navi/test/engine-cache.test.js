// 引擎共用按上线规则处理过的静态资料（src/engine.js 开头的 LAUNCH、EXAMS；docs/loadtest-2026-12.md：原来每建一次引擎深拷贝一遍 data/nodes.json，
// 占定时提醒一轮 CPU 的一半以上，每个请求也多约 1 毫秒）：
// - 共用的那一份结果和每次自己拷贝一份（state.nodes 的路，和改之前一样）逐个接口一样；
// - 共用的资料是冻结的，几个账号轮流用过所有接口以后，和刚处理出来的一份仍然一模一样（没有人改过它，不会串到别的账号）。
const test = require('node:test');
const assert = require('node:assert/strict');
const createEngine = require('../src/engine');
const RAW_NODES = require('../data/nodes.json');

const NOW = '2026-11-27';
const STATES = [
  {},
  { profile: { status: 'student', entry: '2025-04-01', addr: '2025-04-03', exp: '2026-12-02', ins: false, age: true, pr: false, trips: [] }, done: { '1-1': true, '1-3': true } },
  { profile: { status: 'work', entry: '2019-04-01', addr: '2019-04-05', exp: '2027-03-01', ins: true, age: true, pr: true, lifeGoal: 'pr', hsp: '70', jp: 'n2', ledgerOn: '2026-01-10', city: 'osaka-shi', jumin: 'normal', trips: [['2026-08-10', '2026-08-20']] },
    done: { '1-1': true, '4-1': true }, events: [{ id: 'e1', type: 'move', date: '2026-11-25', note: null, doneOn: null }, { id: 'e2', type: 'job_change', date: '2026-10-01', note: null, doneOn: '2026-10-05' }],
    ledger: [{ kind: 'pension', period: '2026-10', via: 'self', due: '2026-11-30', dueSrc: 'rule', paidOn: '2026-11-20', onTime: 'yes', method: 'conbini', receipt: '', backfill: false, updatedAt: '2026-11-20T00:00:00.000Z' }],
    examPlans: [{ id: 'p1', examId: 'jlpt', sessionId: '2026-12', target: 'N1', dates: { applyClose: { date: '2026-12-01' } }, createdAt: '2026-08-01T00:00:00.000Z', updatedAt: '2026-08-01T00:00:00.000Z' }],
    examResults: [{ id: 'r1', examId: 'jlpt', takenOn: '2025-12-07', sessionId: null, level: 'N2', score: 120, passed: 'yes', certOn: null, note: '', applied: false, createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z' }],
    doneLog: [{ nodeId: '4-1', doneOn: '2026-03-01', dueOn: '2026-03-31' }] },
  { profile: { status: 'pr', entry: '2012-04-01', addr: '2012-04-05', exp: '', ins: true, age: true, pr: true, lifeGoal: 'nat', trips: [] } }
];
// 不带参数（或带固定参数）的接口，每个都调一遍；出错的记下错误说明（两条路要一样）
const CALLS = [['compute'], ['progress', '<R>'], ['nextQuest', '<R>'], ['plan'], ['routeView'], ['reminders'], ['advice'], ['prCheck'], ['options', 'phone'], ['options', 'drive'], ['kb'], ['profileText'],
  ['roadmap'], ['goalGaps'], ['pathsPR'], ['keepClean'], ['prCoverage'], ['prTimeline'], ['compareView'], ['yearSummary'], ['ledgerView', null, null], ['examView'], ['examData'], ['examEffects', 'jlpt', 'N2', null],
  ['latestExamPassed'], ['hspPoints'], ['ledgerBrief'], ['nodeOf', '4-1'], ['reviewOf', '4-1'], ['linksOf', '4-1'], ['eventDeadlines', { type: 'move', date: '2026-11-25' }]];
const outputs = (e) => CALLS.map(([k, ...a]) => { try { const args = a.map((x) => (x === '<R>' ? e.compute() : x)); return JSON.stringify(typeof e[k] === 'function' ? e[k](...args) : e[k]); } catch (err) { return '错误：' + err.message; } });

test('引擎共用静态资料：逐个接口和每次自己拷贝一份的结果一样；资料是冻结的，用过之后没有被改', () => {
  const fresh = createEngine({ nodes: RAW_NODES, now: NOW }).NODES; // 自己拷贝、处理的一份（不共用）
  assert.ok(!Object.isFrozen(fresh));
  for (const st of STATES) {
    const errs = outputs(createEngine(Object.assign({}, st, { now: NOW }))).filter((x) => /^错误/.test(x));
    assert.deepEqual(errs, [], '每个接口都有结果：' + errs.join('；'));
    const a = createEngine(Object.assign({}, st, { now: NOW }));
    const b = createEngine(Object.assign({}, st, { now: NOW, nodes: RAW_NODES }));
    assert.deepEqual(outputs(a), outputs(b));
  }
  const shared = createEngine({ now: NOW });
  assert.equal(shared.NODES, createEngine({}).NODES, '同一个进程里共用一份');
  assert.ok(Object.isFrozen(shared.NODES) && Object.isFrozen(shared.NODES[0]) && Object.isFrozen(shared.NODES[0].rows), '冻结的');
  assert.ok(Object.isFrozen(shared.examData()) && Object.isFrozen(shared.examData().exams[0]));
  assert.deepEqual(JSON.parse(JSON.stringify(shared.NODES)), JSON.parse(JSON.stringify(fresh)), '轮流用过以后和刚处理出来的一样');
  assert.deepEqual(JSON.parse(JSON.stringify(shared.examData())), JSON.parse(JSON.stringify(require('../src/exams').loadExams(shared.hideRow))), '日语考试的资料也一样');
});
