// 多方案比较（src/compare.js、data/compare.json）：每一格写明依据、已核实的格子就是资料原文、隐去数字的行不给数；
// 只按用户选的重点排序，资料不全不排，待确认和资料整理中的一律排最后；文字里没有推荐、排名、获批可能性的说法（docs/design-options.md）。
const test = require('node:test');
const assert = require('node:assert/strict');
const createEngine = require('../src/engine');
const compare = require('../src/compare');
const { EMPTY_PROFILE } = require('../src/store');
const { PRIORITY_KEYS } = require('../src/validate');
const { assertNoJudgment, assertNoRank } = require('./no-judgment');
const PERSONAS = require('./fixtures/personas.json');
const RAW = require('../data/nodes.json');

const BASES = Object.keys(compare.BASIS_LABEL);
const DATES = ['2026-11-27', '2027-04-01', '2028-06-15'];
const people = Object.keys(PERSONAS).filter((k) => !k.startsWith('_'));
const engOf = (profile, now) => createEngine({ profile: Object.assign({}, EMPTY_PROFILE, { cond: {} }, profile), now });
const rawRow = (id, key) => { const n = RAW.find((x) => x.id === id); return n && n.rows.find((r) => r[0] === key); };
// 引擎自己写的（不是引用资料原文的）文字
const ownText = (c) => ['app', 'user', 'none', 'ai'].includes(c.basis);

function eachView(fn) {
  for (const who of people) for (const now of DATES) for (const kind of compare.KINDS) for (const pri of [[], ['cost', 'fast'], ['safe', 'jp', 'family']]) {
    const eng = engOf(PERSONAS[who], now);
    fn(compare.compare(eng, kind, {}, pri), eng, who + ' ' + now + ' ' + kind + ' ' + pri.join(','));
  }
}

test('每一种比较 × 六个人物 × 三个日子：每个选项每个维度都有一格，依据只用那几种；已核实的格子就是资料原文（r[2]=1）', () => {
  eachView((v, eng, where) => {
    assert.ok(v.options.length >= 2, where + ' 至少两个选项');
    assert.equal(v.legend, '待核实＝我们还没对照官网核对，请以官网为准');
    for (const o of v.options) for (const d of v.dims) {
      const c = o.cells[d.key];
      assert.ok(c && typeof c.text === 'string' && c.text, where + ' ' + o.key + ' 缺 ' + d.key);
      assert.ok(BASES.includes(c.basis), where + ' 依据 ' + c.basis);
      if (c.basis === 'verified' && c.exam) {
        // 日语考试的格子：data/exams.json 里 v=1 的行的原文
        const X = require('../data/exams.json'), it = X.exams.concat(X.routes).find((x) => x.id === c.exam), r = it && it.rows.find((x) => x[0] === c.row);
        assert.ok(r && r[2] === 1 && c.text === r[1], where + ' 已核实的考试格子要是资料原文');
      } else if (c.basis === 'verified') {
        const parts = c.parts || [{ node: c.node, row: c.row, text: c.text }];
        for (const p of parts) {
          const r = eng.rowOf(p.node, p.row);
          assert.ok(r && r.verified && r.text === p.text, where + ' ' + o.key + ' ' + d.key + ' 已核实的格子要是资料原文：' + p.text);
          assert.equal(rawRow(p.node, p.row)[2], 1, where + ' 原始资料 r[2]=1');
        }
      }
      if (c.hidden) { assert.doesNotMatch(c.text, /[0-9０-９]/, where + ' 隐去数字的行不能有数字'); assert.equal(c.v, undefined, '隐去数字的行不给数值'); }
      if (c.v != null) assert.equal(typeof c.v, 'number');
      for (const l of [].concat(c.links || [])) assert.match(l[1], /^https:\/\//);
    }
  });
});

test('文字合规：引擎写的说明、顺序、各格（不是资料原文的）没有“能批”一类的结论，也没有推荐、排名、通过率的说法', () => {
  eachView((v, eng, where) => {
    for (const t of [v.title, v.lead, v.order.text, v.note, v.disclaimer, v.legend]) { assertNoJudgment(t, where); assertNoRank(t, where); }
    for (const o of v.options) {
      // goals 的 sub 是节点概要（资料原文，subData），只查排名的说法
      for (const t of [o.title, o.subData ? '' : o.sub, o.flags.notMine || '', o.flags.off || '']) { assertNoJudgment(t, where); assertNoRank(t, where); }
      assertNoRank(o.sub, where);
      for (const d of v.dims) { const c = o.cells[d.key]; if (ownText(c)) { assertNoJudgment(c.text, where + ' ' + d.key); assertNoRank(c.text, where + ' ' + d.key); } }
      assert.equal(o.best, undefined); assert.equal(o.recommended, undefined); assert.equal(o.rank, undefined);
    }
    assert.doesNotMatch(JSON.stringify(v), /"(score|ratio|value_for_money|costPerf)"/, '不算综合分，费用和时间只并排显示');
  });
});

test('回国、长期工作、永住、入籍：一行里只要有一个打算资料整理中或没有资料，这一行都只给概要和官方链接（并列公平）；“和中国的关系”四个打算是同一张清单', () => {
  for (const who of people) {
    const v = compare.compare(engOf(PERSONAS[who], '2026-11-27'), 'goals', {}, []);
    assert.deepEqual(v.options.map((o) => o.key), ['return', 'work', 'pr', 'nat']);
    for (const d of v.dims) {
      if (['reliability', 'china', 'pro'].includes(d.key)) continue;
      const pend = v.options.map((o) => !!o.cells[d.key].pending);
      assert.ok(pend.every(Boolean) || !pend.some(Boolean), who + ' ' + d.key + ' 一行里有的详有的略：' + pend);
    }
    const ch = v.options.map((o) => o.cells.china.text);
    assert.ok(ch.every((t) => t === ch[0]), '四个打算的清单一样，不引导');
    assert.equal(v.options[3].flags.pending, true, '入籍（5-5 资料整理中）标资料整理中');
  }
});

test('“要自己确认的事项”只列要确认什么，不对中国法律下结论（C2）', () => {
  const sc = compare.DATA.kinds.goals.selfCheck;
  assert.equal(sc.app, true);
  for (const t of sc.items.concat([sc.tail, sc.lead])) {
    assert.doesNotMatch(t, /自动丧失|必须注销|不能保留|可以保留|会丧失|双重国籍/, t);
    assert.doesNotMatch(t, /会|必须|可以|不能/, '只写要确认的事，不写结论：' + t);
  }
  assert.match(sc.tail, /中国驻日本使领馆/, '不只写一个总领事馆');
  // 链接指向 5-5 里中国一侧的官方页面（C2 的人工抽查对象）
  assert.ok(RAW.find((n) => n.id === sc.node).src.some((x) => x[1].includes(sc.srcMatch)), '5-5 的 src 里有 ' + sc.srcMatch);
  const v = compare.compare(engOf(PERSONAS.work, '2026-11-27'), 'goals', {}, []);
  assert.ok(v.options[0].cells.china.links.every((l) => l[1].includes(sc.srcMatch)));
  for (const k of ['子女的国籍和户口', '往国内或从国内汇款的额度和手续', '入籍后回中国的签证', '国内社保和医保断缴怎么办']) assert.ok(sc.items.includes(k), k);
});

test('data/compare.json：引用的节点和行都在 nodes.json 里；app 文字没有推荐和结论；下次复核日期没过', () => {
  const D = compare.DATA;
  const ids = new Set(RAW.map((n) => n.id));
  for (const [kind, K] of Object.entries(D.kinds)) {
    assert.ok(compare.KINDS.includes(kind), '对照表里的种类要在 KINDS 里：' + kind);
    for (const d of K.dims) assert.ok(compare.DIMS.some((x) => x.key === d), kind + ' 未知维度 ' + d);
    for (const c of K.cells) {
      assert.ok(compare.DIMS.some((x) => x.key === c.dim), kind + ' 未知维度 ' + c.dim);
      for (const r of [].concat(c.row ? [c.row] : [], c.rows || [])) assert.ok(rawRow(r[0], r[1]), kind + ' 引用的行不存在：' + r.join(' '));
      if (c.node) assert.ok(ids.has(c.node), kind + ' 引用的节点不存在：' + c.node);
      // 在留年数这类条件行不能放在“资料可靠程度”里（可靠程度说的是资料扎不扎实）
      assert.notEqual(c.dim, 'reliability', kind + '：可靠程度由本应用按核对情况数出来，不映射条件行');
    }
    for (const r of K.changes || []) assert.ok(rawRow(r[0], r[1]), kind + ' 规则变动的行不存在：' + r.join(' '));
    for (const list of Object.values(K.nodes || {})) for (const id of list) assert.ok(ids.has(id), kind + ' 节点不存在 ' + id);
    for (const t of [K.title, K.lead]) { assertNoRank(t, kind); assertNoJudgment(t, kind); }
  }
  const today = process.env.COMPARE_REVIEW_ON || new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10);
  assert.ok(D.nextReviewOn >= today, 'data/compare.json 的下次复核日期（' + D.nextReviewOn + '）已过，请重新核对对照表后改日期');
  assert.ok(D.checkedOn <= D.nextReviewOn);
});

test('重点：compare 的 PRIORITIES、引擎的中文标签、validate 的名单是同一套', () => {
  assert.deepEqual(Object.keys(compare.PRIORITIES), PRIORITY_KEYS);
  const lab = createEngine({}).PRIORITY_LABEL;
  for (const k of PRIORITY_KEYS) assert.equal(compare.PRIORITIES[k].label, lab[k]);
  assert.deepEqual(compare.meta().priorities.map((p) => p.key), PRIORITY_KEYS);
  for (const p of Object.values(compare.PRIORITIES)) for (const d of p.dims) assert.ok(compare.DIMS.some((x) => x.key === d));
});

// 排序的单元测试：手工搭一个比较
const fake = (opts, dims) => ({ kind: 'x', title: 't', lead: '', dims: dims || ['costOnce', 'time', 'reliability'], baseOrder: '按原来的顺序', options: opts });
const opt = (key, cost, time, flags) => ({ key, title: key, sub: '', flags: flags || {}, cells: { costOnce: cost == null ? { text: '无资料', basis: 'none' } : { text: cost + '日元', basis: 'verified', v: cost }, time: time == null ? { text: '无资料', basis: 'none' } : { text: time + '个月', basis: 'unverified', v: time }, reliability: { text: 'x', basis: 'app' } } });

test('排序：重点的维度排前面；每个没标记的选项都有数值才排；标“待确认”“资料整理中”的一律最后；没选重点保持原来的顺序', () => {
  const a = opt('a', 300, 5), b = opt('b', 100, 9), c = opt('c', 200, 1), u = opt('u', 1, 1, { unconfirmed: true }), p = opt('p', 2, 2, { pending: true });
  let v = compare.sortView(fake([u, a, p, b, c]), ['cost']);
  assert.deepEqual(v.options.map((o) => o.key), ['b', 'c', 'a', 'u', 'p'], '按一次性费用从少到多，待确认、资料整理中在后面');
  assert.equal(v.dims[0].key, 'costOnce'); assert.equal(v.dims[0].mine, true); assert.equal(v.dims[1].mine, false);
  assert.match(v.order.text, /^按你选的重点排序：省钱（一次性费用/); assert.doesNotMatch(v.order.text, /含待核实/, '费用是已核实的');
  v = compare.sortView(fake([a, b, c]), ['fast', 'cost']);
  assert.deepEqual(v.options.map((o) => o.key), ['c', 'a', 'b']); assert.deepEqual(v.dims.slice(0, 2).map((d) => d.key), ['time', 'costOnce']);
  assert.match(v.order.text, /（含待核实的资料，以官网为准）/, '用了待核实的数值要说明');
  // 有一个没有数值：不按这一项排，换下一个重点
  v = compare.sortView(fake([a, opt('n', null, 3), c]), ['cost', 'fast']);
  assert.deepEqual(v.options.map((o) => o.key), ['c', 'n', 'a']); assert.match(v.order.text, /省钱这几项资料不全，没有按它排/);
  // 都不行：保持原来的顺序
  v = compare.sortView(fake([a, opt('n', null, null), c]), ['cost', 'fast']);
  assert.deepEqual(v.options.map((o) => o.key), ['a', 'n', 'c']); assert.match(v.order.text, /资料不全或不能比大小，没有按它排序，保持原来的顺序/);
  // 没选重点
  v = compare.sortView(fake([c, a, b]), []);
  assert.deepEqual(v.options.map((o) => o.key), ['c', 'a', 'b']); assert.match(v.order.text, /^你还没选重点：按原来的顺序（可以在“我的情况”里选你最看重什么）/);
  // 数值全一样：等于没排，按“不能比大小”说
  v = compare.sortView(fake([opt('x', 5, null), opt('y', 5, null)]), ['cost']);
  assert.match(v.order.text, /没有按它排序/);
  // by 临时换排法，不改 priorities 本身以外的东西
  v = compare.sortView(fake([a, b, c]), ['cost'], ['fast']);
  assert.deepEqual(v.options.map((o) => o.key), ['c', 'a', 'b']); assert.deepEqual(v.priorities, ['fast']);
  v = compare.sortView(fake([c, a, b]), ['cost'], []);
  assert.deepEqual(v.priorities, [], 'by 是空数组：这次不按重点排'); assert.deepEqual(v.options.map((o) => o.key), ['c', 'a', 'b']);
  // 排在前面、但对应的维度只能并排看的重点（日语压力小）：说出来，不悄悄跳过
  v = compare.sortView(fake([a, b, c], ['costOnce', 'time', 'language', 'family']), ['jp', 'cost']);
  assert.deepEqual(v.options.map((o) => o.key), ['b', 'c', 'a']);
  assert.match(v.order.text, /^按你选的重点排序：省钱（一次性费用，从少到多）；日语压力小这一项不能比大小，没有按它排，请看“日语门槛和中文支持”那一行$/);
  v = compare.sortView(fake([a, b, c], ['costOnce', 'time', 'language', 'family']), ['jp', 'family', 'cost']);
  assert.match(v.order.text, /；日语压力小、家人这几项不能比大小，没有按它排，请看“日语门槛和中文支持”、“对家人的影响”这几行$/);
  v = compare.sortView(fake([a, b, c]), ['jp', 'cost']);
  assert.doesNotMatch(v.order.text, /日语压力小/, '这张比较里没有那一行的不提');
  v = compare.sortView(fake([a, b, c], ['costOnce', 'time', 'language']), ['cost', 'jp']);
  assert.doesNotMatch(v.order.text, /日语压力小/, '排在用上的重点后面的不提');
  for (const pri of [['cost'], ['fast'], ['safe'], [], ['jp', 'cost']]) { const w = compare.sortView(fake([u, a, p, b]), pri); assert.deepEqual(w.options.slice(-2).map((o) => o.key), ['u', 'p']); assertNoRank(w.order.text); }
});

test('积分的几种做法：能否加分待确认的不显示分数，排在最后；路线写着“到永住的年数（资料）”和个别判断要找行政书士', () => {
  const eng = engOf({ status: 'work', cond: { pEdu: '10', pAge: '30', pInc: '500', pExp: '5', pJp: 'none', pLang: 'both' } }, '2026-11-27');
  const v = compare.compare(eng, 'points', { pLang: 'both' }, ['cost']);
  const un = v.options.filter((o) => o.flags.unconfirmed);
  assert.ok(un.length >= 1, '有能否加分待确认的途径');
  for (const o of un) { assert.doesNotMatch(o.cells.uses.text, /\d+ ?分/, '待确认的不写分数'); assert.match(o.cells.uses.text, /能否加分待确认/); }
  const firstUn = v.options.findIndex((o) => o.flags.unconfirmed);
  assert.ok(v.options.slice(firstUn).every((o) => o.flags.unconfirmed), '待确认的都在最后');
  const r = compare.compare(eng, 'route', {}, []);
  assert.equal(r.dims.find((d) => d.key === 'stability').label, '到永住的年数（资料）');
  assert.equal(r.note, '能不能换、什么时候换属于个别判断，请咨询行政书士。');
  assert.equal(r.options[0].links.provider.category, 'gyosei');
});

test('到永住的几条路：只有和现在身份对应的那一条有按你填的日期算的最早时点（依据“你填的”），其余只引用资料', () => {
  const eng = engOf(PERSONAS.work, '2026-11-27');
  const v = compare.compare(eng, 'pr-paths', {}, []);
  const cur = v.options.filter((o) => o.flags.current);
  assert.equal(cur.length, 1);
  assert.equal(cur[0].cells.time.basis, 'user'); assert.match(cur[0].cells.time.text, /按你填的日期和已核实的年数条件算/);
  for (const o of v.options.filter((x) => !x.flags.current)) assert.notEqual(o.cells.time.basis, 'user');
  assert.match(v.options[0].cells.china.text, /资料整理中，请看官方链接/, '5-5 资料整理中，只给概要和链接');
});

test('读数：只读资料原文里写着的数', () => {
  assert.equal(compare.parseYen('20万日元'), 200000); assert.equal(compare.parseYen('2年约135.4万日元'), 1354000); assert.equal(compare.parseYen('窗口：1年33,000日元'), 33000);
  assert.equal(compare.parseYen('只需报名费'), null); assert.equal(compare.parseYen('约2.2万美元'), null); assert.equal(compare.parseYen('不用花钱'), 0);
  assert.equal(compare.parseMonths('最短1年半，不用辞职'), 18); assert.equal(compare.parseMonths('2年'), 24); assert.equal(compare.parseMonths('约7个月'), 7);
  assert.equal(compare.parseMonths('2026年6月许可分'), null); assert.equal(compare.parseMonths('几个月'), null); assert.equal(compare.parseMonths('平均约60天（2026年6月许可分）'), 2);
});

test('文书准备的几个写法：同一套用语，不排序', () => {
  const v = compare.buildFormDrafts({ options: [{ approach: 'a', strengths: 'b', risks: 'c' }, { approach: 'd' }], facts: [{ text: '事实1' }], gaps: ['缺1'] });
  assert.deepEqual(v.extraDims.map((d) => d.label), ['思路', '长处', '要注意', '依据的事实（你说的）', '缺的事实']);
  assert.equal(v.order.text, '写法的顺序是助手写的先后，不代表好坏');
  assert.equal(v.options[0].cells.approach.basis, 'ai'); assert.equal(v.options[1].cells.risks.basis, 'none');
});

test('未知的种类抛错（接口回 404）', () => {
  assert.throws(() => compare.compare(createEngine({}), 'contact', {}, []), (e) => e.code === 'kind', 'contact 在 PART 2 才加');
  assert.throws(() => compare.compare(createEngine({}), 'form-drafts', {}, []), (e) => e.code === 'kind', '文书准备的写法不进 KINDS');
});

test('日语考试和学法的比较：BJT（能否加分待确认）和考试费没找到的（资料整理中）排在后面；按省钱排时用的是待核实的考试费并照说；服务商一格只写类别和“含推广”，不写名字', async () => {
  const eng = engOf(PERSONAS.work, '2026-12-07');
  const v = compare.compare(eng, 'exams', {}, ['cost']);
  assert.deepEqual(v.options.map((o) => o.key), ['jlpt', 'jft', 'bjt', 'jtest', 'nattest']);
  assert.match(v.order.text, /按你选的重点排序：省钱（考试费（一次），从少到多）（含待核实的资料，以官网为准）/);
  assert.equal(v.options.find((o) => o.key === 'bjt').flags.unconfirmed, true);
  // 第 1 重点是“日语压力小”时（日语门槛那一行只能并排看）：说出来没有按它排
  const vj = compare.compare(eng, 'exams', {}, ['jp', 'cost']);
  assert.deepEqual(vj.options.map((o) => o.key), v.options.map((o) => o.key));
  assert.match(vj.order.text, /；日语压力小这一项不能比大小，没有按它排，请看“日语门槛和中文支持”那一行。/);
  assert.doesNotMatch(v.options.find((o) => o.key === 'bjt').cells.uses.text, /\d+\s*分/, 'BJT 不给加分数字（C5）');
  for (const o of v.options) {
    assert.equal(o.cells.pro.provider, 'jplang'); assert.match(o.cells.pro.text, /含推广/);
    assert.doesNotMatch(JSON.stringify(o.cells), /N[1-5].{0,6}(相当|对应|=).{0,4}B1/, '不把级别等同于 B1（C3）');
  }
  const pr = v.options[0].cells.uses.text;
  assert.match(pr, /永住：5-1“日语能力”待核实：/, '永住一行数字隐去');
  const st = compare.compare(eng, 'study', {}, ['cost', 'fast']);
  assert.deepEqual(st.options.map((o) => o.key), ['local', 'online', 'nintei', 'school'], '费用资料不全，不排');
  assert.match(st.order.text, /资料不全/);
  for (const o of st.options) assert.match(o.cells.time.text, /资料库暂无/);
  // 服务商的名字不进比较（review 17）：建一家日语学习的服务商，比较里也没有它
  const { createStore } = require('../src/store');
  const store = createStore();
  try {
    await store.createProvider({ name: '甲日语教室', category: 'jplang', area: '大阪', langs: '中文', feeNote: '', licenseNo: '', feeModel: 'affiliate_disclosed' });
    assert.doesNotMatch(JSON.stringify(compare.compare(eng, 'study', {}, [])), /甲日语教室/);
  } finally { await store.close(); }
});
