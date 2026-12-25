// 长期目标：路线图、离目标还差什么、这一年、复核标记（引擎，纯逻辑）。
// 合规的底线：引擎写出来的句子只并列“资料写的条件”和“你记录的情况”，不判断能不能批（assertNoJudgment），
// 日期只给和现在身份对应的那条路，并且就是永驻体检（prCheck）算出来的那个。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const createEngine = require('../src/engine');
const { EMPTY_PROFILE } = require('../src/store');
const PERSONAS = require('./fixtures/personas.json');

const NOW = '2026-11-27';
const at = (now, profile, extra) => createEngine(Object.assign({ profile: Object.assign({}, EMPTY_PROFILE, { cond: {} }, profile), now }, extra || {}));
const NAMES = Object.keys(PERSONAS).filter((k) => !k.startsWith('_'));

const { assertNoJudgment } = require('./no-judgment');
// 引擎写的句子：路线图、离目标还差什么、这一年里除了资料原文以外的字段
function engineSentences(e) {
  const out = [], R = e.roadmap();
  out.push(['lead', R.lead], ['disclaimer', R.disclaimer]);
  (R.paths || []).forEach((p) => out.push(['path.mine', p.mine], ['path.why', p.why], ['path.earliestText', p.earliestText], ['path.title', p.title]));
  (R.keep || []).forEach((k) => out.push(['keep.mine', k.mine], ['keep.title', k.title]));
  if (R.holdOrSwitch) out.push(['holdOrSwitch', R.holdOrSwitch.text.split('；').pop()]);
  if (R.compare) out.push(['compare.note', R.compare.note]);
  e.goalGaps().forEach((g) => out.push(['gap.mine', g.mine], ['gap.title', g.title]));
  const y = e.yearSummary();
  y.lines.forEach((l) => out.push(['year', l])); out.push(['year.note', y.note]);
  const p = e.plan().goal;
  (p.paths || []).forEach((x) => out.push(['plan.path', x.mine], ['plan.why', x.why], ['plan.earliest', x.earliestText]));
  return out.filter((x) => x[1]);
}

test('长期打算：旧数据只有 pr:true 的按永住算；lifeGoal 优先', () => {
  const e = at(NOW, { status: 'work' });
  assert.equal(e.goalOf({ pr: true }), 'pr');
  assert.equal(e.goalOf({ pr: false }), '');
  assert.equal(e.goalOf({ pr: true, lifeGoal: 'nat' }), 'nat');
  assert.equal(at(NOW, { status: 'work', pr: true }).compute()['5-1'].state, 'todo', '旧数据照样有永驻任务');
  assert.equal(at(NOW, { status: 'work', lifeGoal: 'pr' }).compute()['5-1'].state, 'todo', '新数据只填 lifeGoal 也有');
  assert.equal(at(NOW, { status: 'work', lifeGoal: 'work' }).compute()['5-1'].state, 'na');
});

test('六个人物：路线图、离目标还差什么、这一年都有内容，引擎写的句子不下结论', () => {
  for (const name of NAMES) {
    for (const now of ['2026-11-27', '2027-04-01', '2030-01-15', '2040-06-30']) {
      const e = at(now, PERSONAS[name]);
      const R = e.roadmap();
      assert.ok(R.lead && R.disclaimer && R.common.length, name);
      assert.ok(e.goalGaps().length > 0 && e.goalGaps().length <= 6, name + ' 离目标还差什么 1 至 6 项');
      assert.ok(e.yearSummary().lines.length > 0, name);
      for (const [k, t] of engineSentences(e)) assertNoJudgment(t, name + ' ' + now + ' ' + k);
      for (const g of e.goalGaps()) { assert.ok(['ok', 'todo', 'unknown'].includes(g.state), name); assert.match(g.mine, /^你记录的/, name + ' ' + g.key); }
    }
  }
});

test('永住的几条路：只有和现在身份对应的那条给日期，就是永驻体检算出来的那个；别的路只列条件', () => {
  for (const name of NAMES) {
    const e = at(NOW, Object.assign({}, PERSONAS[name], { lifeGoal: 'pr', pr: true })), ps = e.pathsPR(), pc = e.prCheck();
    for (const p of ps) {
      if (p.applies !== 'current') { assert.equal(p.earliest, null, name + ' ' + p.key); assert.equal(p.earliestText, '', name + ' ' + p.key); }
      else assert.equal(p.earliest, pc.when ? pc.whenDate : null, name + ' ' + p.key);
    }
    assert.ok(ps.filter((p) => p.applies === 'current').length <= 1, name);
  }
  // 技人国 2016 年来日、2020 年取得就劳资格：一般的那条是现在的路，日期是 2026-04-01
  const w = at(NOW, PERSONAS.work).pathsPR();
  assert.equal(w.find((p) => p.key === 'general').applies, 'current');
  assert.equal(w.find((p) => p.key === 'general').earliest, '2026-04-01');
  assert.match(w.find((p) => p.key === 'general').earliestText, /按年数条件算/);
  // 高度人才：开始的问题里填的条件只当自测，不进年数（只看永驻体检里选的计分）；身份不是高度专门职时不是“现在的路”
  const h = w.find((p) => p.key === 'hsp');
  assert.equal(h.applies, 'other'); assert.match(h.mine, /按你填的 5 项条件自测 \d+ 分（积分以入管审查为准）/);
  assert.doesNotMatch(h.mine, /差 ?\d+ ?分到80分|就能1年/);
  assert.equal(at(NOW, Object.assign({}, PERSONAS.work, { cond: { pEdu: '30', pAge: '29', pInc: '1000', pExp: '10', pJp: 'n1' } })).prCheck().needY, 10, '自测分数再高也不改年数');
  assert.equal(at(NOW, { status: 'hsp', lifeGoal: 'pr', arrive: '2025-01-01' }).pathsPR().find((p) => p.key === 'hsp').applies, 'current');
  // 配偶：单身的人这条路“不对应”；配偶身份的人是现在的路
  assert.equal(at(NOW, PERSONAS.student).pathsPR().find((p) => p.key === 'spouse').applies, 'not');
  const sp = at(NOW, Object.assign({}, PERSONAS.spouse_jp, { lifeGoal: 'pr' })).pathsPR().find((p) => p.key === 'spouse');
  assert.equal(sp.applies, 'current'); assert.match(sp.dataText, /2027年3月31日以前的申请：婚姻实际持续3年以上.*2027年4月1日以后的申请：婚姻5年以上，并连续在留3年以上/); assert.equal(sp.dataVerified, false);
  // 人在中国：没有“现在的路”，不给任何日期
  assert.ok(at(NOW, Object.assign({}, PERSONAS.in_china, { lifeGoal: 'pr' })).pathsPR().every((p) => p.applies !== 'current' && !p.earliest));
});

test('还没想好：对比只列资料写的条件，不说哪条更好；一行里有一边是“资料整理中”，两边都只给概要和官方链接', () => {
  const R = at(NOW, PERSONAS.spouse_jp).roadmap();
  assert.equal(R.goal, 'undecided'); assert.ok(R.compare && R.compare.rows.length >= 2);
  assert.doesNotMatch(JSON.stringify(R.compare), /更好|更适合|推荐|建议选/);
  for (const r of R.compare.rows) {
    const states = new Set(r.cells.map((c) => !!c.pending));
    assert.equal(states.size, 1, r.topic + '：两边要是同一种状态（都有资料，或都是资料整理中）');
  }
  // 永住和入籍那一行：两边都有已核实的资料；入籍写的是法律条文的年数，同一格里要写明审查时要求的可能更长
  const prNat = R.compare.rows.find((r) => r.cells.some((c) => c.goal === 'nat'));
  assert.ok(prNat.cells.every((c) => !c.pending));
  assert.match(prNat.cells.find((c) => c.goal === 'nat').text, /审查时要求的年数可能更长，申请前请先问管辖的法务局/);
  // 5-5 超过一半待核实时：两边都只给概要
  const un = require('../data/nodes.json').map((n) => n.id === '5-5' ? Object.assign({}, n, { rows: n.rows.map((r) => [r[0], r[1], 0].concat(r.length > 3 ? [r[3]] : [])) }) : n);
  const p2 = at(NOW, PERSONAS.spouse_jp, { nodes: un }).roadmap().compare.rows.find((r) => r.cells.some((c) => c.goal === 'nat'));
  assert.ok(p2.cells.every((c) => c.pending && c.text.includes('资料整理中')));
});

test('入籍、回国、长期工作：各自给出对应的资料；入籍的资料是 5-5', () => {
  const n = at(NOW, PERSONAS.in_china).roadmap();
  assert.equal(n.goal, 'nat'); assert.ok(n.nodes.some((x) => x.id === '5-5' && !x.pending));
  assert.ok(!n.nodes.some((x) => x.id === null), '节点有了就不再放占位');
  assert.ok(n.facts.some((f) => f.node === '5-1'), '对照写出永住的在留年数');
  const r = at(NOW, PERSONAS.family).roadmap();
  assert.equal(r.goal, 'return'); assert.ok(r.facts.length >= 2 && r.facts.every((f) => f.node === '4-9'));
  assert.match(r.lead, /3到5年后回国/);
  const w = at(NOW, PERSONAS.biz).roadmap();
  assert.equal(w.goal, 'work'); assert.ok(w.facts.some((f) => f.node === '4-1'));
  // 每个长期打算的节点编号都存在才列出（后面加的节点自动出现）
  const e = at(NOW, {});
  for (const g of Object.keys(e.GOAL_NODES)) for (const x of at(NOW, { lifeGoal: g, status: 'work' }).roadmap().nodes) if (x.id) assert.ok(e.NODES.some((nd) => nd.id === x.id), g + ' ' + x.id);
});

test('离目标还差什么：人在中国的先完成第0关；永住的各项只看你的记录，缴费在逐期记录做好之前是“还没记录”', () => {
  assert.equal(at(NOW, PERSONAS.in_china).goalGaps()[0].key, 'stage0');
  assert.equal(at(NOW, PERSONAS.in_china).goalGaps()[0].title, '先完成第0关');
  const g = at(NOW, PERSONAS.work).goalGaps();
  assert.deepEqual(g.map((x) => x.key), ['years', 'pay', 'trips', 'notify', 'jp', 'tasks']);
  assert.equal(g.find((x) => x.key === 'pay').state, 'unknown', '默认的 pay:true 不能显示成已记录');
  assert.equal(g.find((x) => x.key === 'years').state, 'ok'); assert.match(g.find((x) => x.key === 'years').mine, /^你记录的/);
  assert.equal(g.find((x) => x.key === 'tasks').state, 'todo');
  // PART 3 加了 5-4（永住申请的递交和审查）：永驻的任务是 5-1、5-2、5-4
  assert.equal(at(NOW, PERSONAS.work, { done: { '5-1': true, '5-2': true } }).goalGaps().find((x) => x.key === 'tasks').mine, '你记录的：完成 2 / 3');
  const done = at(NOW, PERSONAS.work, { done: { '5-1': true, '5-2': true, '5-4': true } }).goalGaps().find((x) => x.key === 'tasks');
  assert.equal(done.state, 'ok'); assert.equal(done.mine, '你记录的：完成 3 / 3');
  assert.equal(at(NOW, Object.assign({}, PERSONAS.work, { lifeGoal: '', pr: false })).goalGaps().find((x) => x.key === 'setup').href, '#start');
});

test('复核标记：第5关的节点待行政书士复核；填了 reviewedBy 但要点改过（哈希对不上）的仍是待复核；对得上才显示日期', () => {
  const e = at(NOW, {});
  const n52 = e.NODES.find((n) => n.id === '5-2');
  assert.deepEqual([e.reviewOf(n52).state, e.reviewOf(n52).text], ['pending', '待行政书士复核']);
  assert.match(e.reviewOf(n52).explain, /内容按官方页面整理/);
  assert.equal(e.reviewOf('1-1'), null, '别的节点不要求复核');
  const raw = require('../data/nodes.json').find((n) => n.id === '5-2');
  const good = Object.assign({}, n52, { reviewedBy: { who: '行政书士', on: '2026-11-20', ref: 'gyoseishoshi.md Q14', rowsHash: e.rowsHash(raw.rows) } });
  assert.equal(e.reviewOf(good).state, 'done');
  assert.match(e.reviewOf(good).text, /^已核实的内容经行政书士确认（2026年11月20日）；标“待核实”的行不在确认范围内$/);
  assert.equal(e.reviewOf(Object.assign({}, good, { reviewedBy: Object.assign({}, good.reviewedBy, { rowsHash: '0000000000000000' }) })).state, 'pending', '哈希对不上');
  assert.equal(e.reviewOf(Object.assign({}, good, { reviewedBy: Object.assign({}, good.reviewedBy, { who: '税理士' }) })).state, 'pending', '复核的人和节点的领域对不上');
  assert.equal(e.reviewerOf(e.NODES.find((n) => n.id === '4-4')), '税理士');
  assert.equal(e.reviewerOf(e.NODES.find((n) => n.id === '1-4')), '社会保险劳务士');
});

test('积分条件：年龄按填写日往后加满的年数；选方案的积分规划和路线图用同一份', () => {
  const p = { status: 'work', cond: { pAge: '34', pEdu: '10', pInc: '500', pExp: '5' }, condOn: '2025-11-28' };
  assert.equal(at('2026-11-27', p).condNow().pAge, '34', '还没满一年');
  assert.equal(at('2026-11-28', p).condNow().pAge, '35');
  assert.equal(at('2028-12-01', p).condNow().pAge, '37');
  const o = at('2028-12-01', p).options('points', {});
  assert.equal(o.defaults.pAge, '37', '积分规划用的也是加过的年龄'); assert.equal(o.defaults.pEdu, '10');
  assert.equal(at('2026-11-27', {}).condNow().pAge, undefined, '没填的不补默认值');
});

test('这一年：只数你在本应用里的记录；标记日期等于期限也算在期限内；事件按“我已经办了”的日期', () => {
  const e = at('2026-11-27', { status: 'work', trips: [['2026-02-01', '2026-02-20'], ['2024-01-01', '2024-01-05']] }, {
    doneLog: [{ nodeId: '1-1', doneOn: '2026-11-20', dueOn: '2026-11-20' }, { nodeId: '1-2', doneOn: '2026-11-21', dueOn: '2026-11-20' }, { nodeId: '2-1', doneOn: '2026-06-01', dueOn: null }, { nodeId: '2-2', doneOn: '2025-01-01', dueOn: null }],
    events: [{ id: 'a', type: 'job_change', date: '2026-10-01', doneOn: '2026-10-10' }, { id: 'b', type: 'move', date: '2026-09-01', doneOn: null }]
  });
  const y = e.yearSummary('2026-11-27');
  assert.deepEqual([y.from, y.to, y.tasksDone, y.tasksWithDue, y.tasksOnTime], ['2025-11-28', '2026-11-27', 3, 2, 1]);
  assert.deepEqual([y.eventsTotal, y.eventsDoneOnTime], [2, 1]);
  assert.deepEqual(y.trips, { n: 1, longest: 19, allBackWithin1y: true });
  assert.equal(y.payTotal, 0);
  assert.match(y.lines[0], /^你在本应用里标记完成了 3 件任务；其中有期限的 2 件，标记完成的日期在期限当天或之前的有 1 件。$/);
  assert.ok(y.lines.some((l) => /每次出国都在1年内回来；视同再入国许可的期限见 4-9/.test(l)));
  assert.ok(!y.lines.some((l) => /没超标准|符合/.test(l)));
  assert.match(y.note, /不代表入管、区役所或年金机构的记录/);
  assert.deepEqual(at('2026-11-27', {}).yearSummary().lines, ['这一年还没有可以总结的记录。']);
});

test('get_plan 带 goal：离目标还差什么和几条路；概况文字写长期打算和家庭类别，不写年收、年龄的数值', () => {
  const e = at(NOW, PERSONAS.work), p = e.plan();
  assert.ok(Array.isArray(p.goal.gaps) && p.goal.gaps.length);
  assert.equal(p.goal.goal, 'pr'); assert.ok(p.goal.paths.length === 3 && p.goal.paths.every((x) => 'earliestText' in x && 'dataText' in x && 'mine' in x));
  const t = e.profileText();
  assert.match(t, /长期打算=永住/); assert.match(t, /家庭（类别）=配偶是中国人、在日本、孩子在日本、想接父母来/); assert.match(t, /积分条件=已填 5 项/);
  assert.doesNotMatch(t, /650|33岁/);
  assert.equal(e.routeView().goal.gaps.length, p.goal.gaps.length);
});

test('孩子、工作、回国年数这几项都有用处（不收没用的数据）：任务的说明跟着变', () => {
  assert.match(at(NOW, { status: 'work', kids: 'jp' }).compute()['4-8'].note, /孩子在日本/);
  assert.match(at(NOW, { status: 'work', job: 'none' }).compute()['4-2'].note, /现在没有工作/);
  assert.match(at(NOW, { status: 'work', lifeGoal: 'return', goalYears: '1-3' }).compute()['4-9'].note, /1到3年后/);
});

test('网页的开始问题和路线图（web/start.js）只显示服务器的结果，不含规则', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'web', 'start.js'), 'utf8');
  assert.doesNotMatch(src, /function (roadmap|goalGaps|yearSummary|pathsPR|prCheck|compute|hspPoints)\(/);
  assert.doesNotMatch(src, /innerHTML|outerHTML|insertAdjacentHTML|document\.write|style=/);
});
