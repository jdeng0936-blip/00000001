// 缴费记录（引擎）：每一期、期限只用已核实的资料算、过了期限、永驻要看的计数、提醒、到最早时点的时间线。
// 合规：没核实的纳期不出日期（也不从期数、月份上漏出来）；不拿用户没来得及记的旧账说“过了期限”；永驻体检的缴费一行从不是 bad；不写迟交会让年数重新起算。
const test = require('node:test');
const assert = require('node:assert/strict');
const createEngine = require('../src/engine');
const { assertNoJudgment } = require('./no-judgment');
const RAW = require('../data/nodes.json');
const LG = require('../data/ledger.json');
const PERSONAS = require('./fixtures/personas.json');

const NOW = '2026-12-07T03:00:00Z';
// 自己交国民年金和国保、按缴款单交住民税的大阪市民（12 月 1 日设置了缴费记录）
const SELF = { status: 'work', entry: '2020-04-01', addr: '2020-04-03', arrive: '2020-04-01', work: '2020-04-01', exp: '2027-11-20', ins: false, insBy: 'self', age: true, city: 'osaka-shi', jumin: 'normal', ledgerOn: '2026-12-01', lifeGoal: 'pr', pr: true, jp: 'n2', trips: [] };
const eng = (profile, ledger, opts) => createEngine(Object.assign({ profile, ledger: ledger || [], now: NOW, nodes: UNV }, opts || {}));
// 纳期等依据行 2026-12-25 已按官方全文核实。这里默认把它们改回“待核实”（UNV），两种情形都查；真实数据的情形见“真实数据”那一条
const BASIS_KEYS = ['1-4|纳付期限和时效', '1-3|纳期（大阪市）', '1-3|交不起保险料时', '4-4|2026年度纳期限（大阪市）'];
const setV = (nodes, keys, v) => nodes.map((n) => Object.assign({}, n, { rows: n.rows.map((r) => keys.includes(n.id + '|' + r[0]) ? [r[0], r[1], v].concat(r.length > 3 ? [r[3]] : []) : r) }));
const UNV = setV(RAW, BASIS_KEYS, 0);
const verified = (...keys) => setV(UNV, keys, 1);
const ALL_BASIS = ['1-4|纳付期限和时效', '1-3|纳期（大阪市）', '4-4|2026年度纳期限（大阪市）'];
const slot = (v, kind, period) => v.slots.find((s) => s.kind === kind && s.period === period);

test('年金：依据行（1-4“纳付期限和时效”）待核实时期限是“待核实”；人工抽查改成已核实后，期限是下个月的最后一天（遇休息日顺延到下一个平日）', () => {
  const s0 = slot(eng(SELF).ledgerView(), 'pension', '2026-11');
  assert.equal(s0.due, null); assert.match(s0.dueText, /待核实/); assert.equal(s0.verified, false);
  const e1 = eng(SELF, [], { nodes: verified('1-4|纳付期限和时效') });
  const s1 = slot(e1.ledgerView(), 'pension', '2026-11');
  // 11月份的期限：12月31日是年末年始（12月29日至1月3日），顺延到 2027年1月4日（周一）
  assert.equal(s1.due, '2027-01-04'); assert.match(s1.dueText, /2027年1月4日（原定2026年12月31日，遇休息日顺延）/); assert.equal(s1.verified, true);
  const s0b = slot(e1.ledgerView(), 'pension', '2026-10');
  assert.equal(s0b.due, '2026-11-30'); assert.match(s0b.dueText, /^期限：2026年11月30日（遇休息日顺延）$/, '平日不顺延');
  assert.equal(slot(e1.ledgerView(), 'pension', '2027-01').due, '2027-03-01', '翌月末：2月按月末算，2027年2月28日是周日，顺延到3月1日');
});

test('住民税（大阪市、自己交）：依据行待核实时不生成分期；核实后第3、4期是资料上的日期，第1、2期只有“月末”从不给日期', () => {
  const v0 = eng(SELF).ledgerView();
  assert.equal(v0.slots.filter((s) => s.kind === 'jumin').length, 0, '分几期本身就是待核实的内容');
  assert.equal(v0.kinds.find((k) => k.kind === 'jumin').manual, true);
  const v1 = eng(SELF, [], { nodes: verified('4-4|2026年度纳期限（大阪市）') }).ledgerView();
  const j = (n) => v1.slots.find((s) => s.period === 'FY2026-' + n);
  assert.equal(j(3).due, '2026-11-02'); assert.equal(j(4).due, '2027-02-01');
  for (const n of [1, 2]) { assert.equal(j(n).due, null); assert.match(j(n).dueText, /月末（只写月末/); }
});

test('国保（大阪市、自己交）：核实前不生成分期；核实后6月到翌年3月每月一期，12月那一期是翌年第一个营业日（1月4日）', () => {
  assert.equal(eng(SELF).ledgerView().slots.filter((s) => s.kind === 'health').length, 0);
  const v = eng(SELF, [], { nodes: verified('1-3|纳期（大阪市）') }).ledgerView();
  const hs = v.slots.filter((s) => s.kind === 'health').map((s) => +s.period.slice(5));
  assert.ok(hs.length && hs.every((m) => [6, 7, 8, 9, 10, 11, 12, 1, 2, 3].includes(m)), '没有4月、5月');
  assert.equal(slot(v, 'health', '2026-11').due, '2026-11-30');
  assert.equal(slot(v, 'health', '2026-12').due, '2027-01-04'); assert.match(slot(v, 'health', '2026-12').dueText, /翌年第一个营业日/);
});

test('大阪市以外：国保和住民税不生成期限（用户照缴款单添加）；年金不看市，照样列出', () => {
  const p = Object.assign({}, SELF, { city: 'other' });
  const v = eng(p, [], { nodes: verified(...ALL_BASIS) }).ledgerView();
  assert.equal(v.slots.filter((s) => s.kind !== 'pension').length, 0);
  assert.ok(v.kinds.filter((k) => k.kind !== 'pension').every((k) => k.manual && /缴款单/.test(k.hint)));
  assert.ok(slot(v, 'pension', '2026-11').due, '年金是全国一样的');
  // 用户照缴款单添加的一期：期限是他自己填的
  const v2 = eng(p, [{ kind: 'health', period: '2026-12', via: 'self', due: '2026-12-25', dueSrc: 'user' }]).ledgerView();
  assert.equal(slot(v2, 'health', '2026-12').due, '2026-12-25'); assert.match(slot(v2, 'health', '2026-12').dueText, /你照缴款单填的/);
});

test('过了期限：只有设置缴费记录之后才过期的、或用户自己填的期限，才算“过了期限”；新账号以前的24个月是“还没记录”，不吓人', () => {
  const fresh = Object.assign({}, SELF, { ledgerOn: '2026-12-07' });
  const v = eng(fresh, [], { nodes: verified(...ALL_BASIS) }).ledgerView();
  assert.deepEqual(v.overdue, [], '核实后的日期也不把以前的期算成过期');
  assert.ok(v.unrecorded >= 20);
  // 用户自己填的期限过了还没记缴纳：过了期限，带资料里的补救说明（依据待核实又涉及期限的，数字隐去）
  const v2 = eng(SELF, [{ kind: 'pension', period: '2026-10', via: 'self', due: '2026-11-30', dueSrc: 'user' }]).ledgerView();
  assert.equal(v2.overdue.length, 1);
  assert.equal(v2.overdue[0].remedy.node, '1-4'); assert.match(v2.overdue[0].remedy.text, /^待核实：/);
  assert.doesNotMatch(v2.overdue[0].remedy.text, /2年/);
  // 住民税没有补救说明的资料：照说资料库暂无
  const v3 = eng(SELF, [{ kind: 'jumin', period: 'FY2026-3', via: 'self', due: '2026-11-02', dueSrc: 'user' }]).ledgerView();
  assert.match(v3.overdue[0].remedy.text, /资料库暂无/);
  // 设置之后才到期的（按已核实的日期）也算
  const v4 = eng(Object.assign({}, SELF, { ledgerOn: '2026-10-01' }), [], { nodes: verified('1-4|纳付期限和时效') }).ledgerView();
  assert.deepEqual(v4.overdue.map((s) => s.period), ['2026-09', '2026-10'], '期限（翌月末）在 10 月 1 日以后的两期');
});

test('真实数据：年金、国保、住民税的纳期已核实，页面给出日期和依据；提醒每一种只有下一期', () => {
  const e = eng(SELF, [], { nodes: RAW, done: { '1-1': true } }), v = e.ledgerView();
  assert.equal(slot(v, 'pension', '2026-11').due, '2027-01-04'); assert.equal(slot(v, 'health', '2026-11').due, '2026-11-30'); assert.equal(v.slots.find((s) => s.period === 'FY2026-4').due, '2027-02-01');
  assert.ok(v.kinds.every((k) => k.verified));
  const pay = e.reminders().filter((x) => x.tag === '缴费');
  assert.deepEqual(pay.map((x) => x.mail.replace(/（.*/, '')).sort(), ['缴费期限：住民税', '缴费期限：医疗保险', '缴费期限：年金'].sort());
  assert.ok(pay.every((x) => x.dl && /^https:\/\/www\.(nenkin\.go|city\.osaka\.lg)\.jp\//.test(x.src.url)));
  // 不是大阪市的：国保和住民税不给日期
  assert.deepEqual(eng(Object.assign({}, SELF, { city: 'other' }), [], { nodes: RAW, done: { '1-1': true } }).reminders().filter((x) => x.tag === '缴费').length, 1);
});

test('刚来日本的人：来日在那一年1月1日以后的，那一年度没有住民税，不列也不提醒；国保、住民税的提醒写明以缴款单为准；标了“不用交”的不再提醒', () => {
  const at = (arrive, L) => eng(Object.assign({}, SELF, { entry: arrive, arrive, addr: arrive, ledgerOn: '2026-12-01' }), L || [], { nodes: RAW, done: { '1-1': true }, now: '2027-01-28T03:00:00Z' });
  const jumin = (e) => e.reminders().filter((x) => x.tag === '缴费' && /住民税/.test(x.mail));
  const late = at('2026-01-02'), ok = at('2026-01-01');
  assert.equal(late.ledgerView().slots.filter((s) => /^FY2026/.test(s.period)).length, 0); assert.equal(jumin(late).length, 0);
  assert.equal(late.prCoverage().jumin.periods, 0, '永驻要看的年度里也不算这一年');
  assert.equal(ok.ledgerView().slots.filter((s) => /^FY2026/.test(s.period)).length, 4); assert.equal(jumin(ok).length, 1);
  assert.match(jumin(ok)[0].mail, /^缴费期限：住民税（2026年度第4期）。以缴款单上的日期为准；用口座振替的在期限当天扣款，请留意账户余额；两样都没有的请问区役所$/);
  assert.match(jumin(ok)[0].txt, /口座振替.*请问区役所/);
  for (const via of ['none', 'exempt']) assert.equal(jumin(at('2026-01-01', [{ kind: 'jumin', period: 'FY2026-4', via }])).length, 0, via);
  // 自己记过的年度照样列出（以前住过日本、又回来的人）
  assert.ok(at('2026-05-01', [{ kind: 'jumin', period: 'FY2026-4', via: 'self', due: '2027-02-01', dueSrc: 'user' }]).ledgerView().slots.some((x) => x.period === 'FY2026-4'));
});

test('没设置过缴费记录的人（没答社保，默认是“没有”）：不按资料推算的日期提醒缴费，邮件里也没有；自己照缴款单填的照样提醒；设置以后才提醒', () => {
  const { mailableOf } = require('../src/scheduler'), { EMPTY_PROFILE } = require('../src/store');
  const at = (p, L) => createEngine({ profile: Object.assign({}, EMPTY_PROFILE, { status: 'work', entry: '2026-06-01', addr: '2026-06-02', setup: 'done' }, p), ledger: L || [], nodes: RAW, now: NOW, done: { '1-1': true } });
  const pay = (e) => mailableOf(e).filter((x) => x.tag === '缴费');
  assert.deepEqual(pay(at({})), []); assert.ok(at({}).reminders().some((x) => x.tag === '每月'), '页面上还留着每月的一句');
  assert.equal(pay(at({}, [{ kind: 'pension', period: '2026-12', via: 'self', due: '2027-01-31', dueSrc: 'user' }])).length, 1);
  assert.deepEqual(pay(at({ city: 'osaka-shi', ledgerOn: '2026-12-01' })), [], '只说了住在哪个市、没答过怎么交：照样不提醒');
  assert.deepEqual(at({ city: 'osaka-shi', ledgerOn: '2026-12-01' }).ledgerView().setupNeeded, ['jumin', 'ins']);
  assert.deepEqual(Object.keys(at({ city: 'osaka-shi', ledgerOn: '2026-12-01' }).ledgerNext()), [], '助手的 next 也没有');
  assert.equal(pay(at({ city: 'osaka-shi', ledgerOn: '2026-12-01', insBy: 'self' })).length, 2);
  assert.deepEqual(pay(at({ ins: true, city: 'osaka-shi', jumin: 'special', ledgerOn: '2026-12-01' })), []);
});

test('待核实的纳期不会从缴费记录、时间线、提醒、补救说明里漏出来（期数、月份、日期）', () => {
  const hidden = [];
  for (const n of UNV) for (const r of n.rows) if (!r[2] && r[3] && LG.rules.some((x) => x.basis && x.basis.node === n.id && x.basis.row === r[0])) hidden.push(r[1]);
  assert.ok(hidden.length >= 3);
  const toks = [...new Set(hidden.flatMap((t) => t.normalize('NFKC').match(/\d+年\d+月\d+日|\d+月末|\d+次|翌月末日|6月到翌年3月/g) || []))];
  assert.ok(toks.includes('2026年11月2日') && toks.includes('10次') && toks.includes('翌月末日'));
  for (const p of [SELF, Object.assign({}, SELF, { ins: true, jumin: 'special' }), Object.assign({}, SELF, { city: 'other' })]) {
    const e = eng(p, [{ kind: 'pension', period: '2026-09', via: 'self', due: '2026-10-31', dueSrc: 'user' }]);
    const out = JSON.stringify([e.ledgerView(), e.prTimeline(), e.reminders(), e.plan().ledger, e.prCheck(), e.keepClean()]);
    for (const t of toks) assert.ok(!out.includes(t), t + ' 漏出来了');
  }
});

test('ledger.json 里的每个日期和月份都在依据行的原文里（人工抽查一改成已核实就会用上，写错了这里拦下）', () => {
  const raw = (node, row) => { const n = RAW.find((x) => x.id === node); const r = n && n.rows.find((x) => x[0] === row); return r ? r[1] : null; };
  const jp = (iso) => { const [y, m, d] = iso.split('-').map(Number); return y + '年' + m + '月' + d + '日'; };
  for (const r of LG.rules) {
    const t = raw(r.basis.node, r.basis.row);
    assert.ok(t, r.kind + ' 的依据行不存在：' + r.basis.node + ' ' + r.basis.row);
    if (r.basis.url) assert.ok(RAW.find((x) => x.id === r.basis.node).src.some((s) => s[1] === r.basis.url), '依据的链接要在节点的来源里');
    if (r.months) { assert.ok(t.includes(r.months[0] + '月到翌年' + r.months[r.months.length - 1] + '月')); assert.ok(t.includes(r.months.length + '次')); }
    if (r.fy) for (const [, list] of Object.entries(r.fy)) for (const x of list) assert.ok(x.date ? t.includes(jp(x.date)) : t.includes('第' + x.n + '期' + x.text), JSON.stringify(x));
    if (r.due && r.due.type === 'endOfNextMonth') assert.ok(t.includes('翌月末日'));
    if (r.due && r.due.type === 'endOfMonth') assert.ok(t.includes('每月末日'));
    if (r.due && r.due.exceptions) for (const m of Object.keys(r.due.exceptions)) assert.ok(t.includes(m + '月期'));
    if (r.remedy) assert.ok(raw(r.remedy.node, r.remedy.row), '补救说明的行不存在');
  }
  for (const w of Object.values(LG.windows)) assert.ok(raw(w.node, w.row), w.row);
});

test('公司代扣：只从设置缴费记录那天起按“我的情况”推定，之前的是“还没记录”；计数写明“按你的设置视为公司代扣”', () => {
  const p = Object.assign({}, SELF, { ins: true, jumin: 'special', ledgerOn: '2026-10-15' });
  const v = eng(p).ledgerView();
  assert.equal(slot(v, 'pension', '2026-10').status, 'company'); assert.equal(slot(v, 'pension', '2026-10').inferred, true);
  assert.equal(slot(v, 'pension', '2026-09').status, 'unrecorded');
  const c = eng(p).prCoverage();
  assert.equal(c.pension.companyInferred, 2); assert.match(c.pension.text, /按你的设置视为公司代扣 2个月（实际缴纳以ねんきん定期便或年金记录为准）/);
  assert.equal(c.ok, false, '推定的不算你的记录');
  // 没设置过缴费记录：一期都不推定
  assert.equal(eng(Object.assign({}, p, { ledgerOn: '' })).prCoverage().pension.companyInferred, 0);
});

test('永驻体检的缴费一行：按记录计数，只有每一种都有自己的记录、没有没记的、迟交的、免除的、不记得的才是 ok（页面写“记录齐全”），从不是 bad', () => {
  const months = []; for (let i = 24; i >= 1; i--) { const d = new Date(Date.UTC(2026, 11 - i, 1)); months.push(d.toISOString().slice(0, 7)); }
  const p = Object.assign({}, SELF, { ins: true, jumin: 'special' });
  const full = months.flatMap((m) => [{ kind: 'pension', period: m, via: 'company' }, { kind: 'health', period: m, via: 'company' }]).concat([2022, 2023, 2024, 2025, 2026].map((y) => ({ kind: 'jumin', period: 'FY' + y, via: 'company' })));
  const ok = eng(p, full).prCheck().rows.find((r) => r[0] === '税和社保按期缴纳');
  assert.equal(ok[2], 'ok'); assert.equal(ok[5], '记录齐全'); assert.match(ok[1], /^资料写的：近5年住民税、近2年年金和医保/); assert.match(ok[1], /你记录的：年金 24个月中：记录 24个月（公司代扣 24）/);
  const late = full.slice(); late[0] = { kind: 'pension', period: months[0], via: 'self', paidOn: '2025-01-15', due: '2025-01-05', dueSrc: 'user', onTime: 'late' };
  const ex = full.slice(); ex[0] = { kind: 'pension', period: months[0], via: 'exempt' };
  for (const [name, L] of [['迟交', late], ['免除', ex], ['空', []], ['少一期', full.slice(1)]]) {
    const r = eng(p, L).prCheck().rows.find((x) => x[0] === '税和社保按期缴纳');
    assert.equal(r[2], 'warn', name); assert.notEqual(r[5], '记录齐全');
  }
  assert.match(eng(p, ex).prCheck().rows.find((x) => x[0] === '税和社保按期缴纳')[1], /免除期间怎么评价：待核实，见 1-4/);
  assert.match(eng(p, late).prCheck().rows.find((x) => x[0] === '税和社保按期缴纳')[1], /过了期限 1/);
  // 以前的自报勾选 pay 不再起作用
  assert.equal(eng(Object.assign({}, p, { pay: true })).prCheck().rows.find((x) => x[0] === '税和社保按期缴纳')[2], 'warn');
  for (const L of [full, late, ex, []]) for (const r of eng(p, L).prCheck().rows) assert.notEqual(r[0] === '税和社保按期缴纳' && r[2], 'bad');
});

test('离目标还差什么、每年要守住的：缴费一项按记录变化（没记录 unknown、齐全 ok、其余 todo），链接到缴费记录', () => {
  const g = (L) => eng(SELF, L).goalGaps().find((x) => x.key === 'pay');
  assert.equal(g([]).state, 'unknown'); assert.equal(g([]).href, '#ledger');
  assert.equal(g([{ kind: 'pension', period: '2026-10', via: 'self', paidOn: '2026-11-20', onTime: 'unknown' }]).state, 'todo');
  assert.match(g([{ kind: 'pension', period: '2026-10', via: 'self', paidOn: '2026-11-20', onTime: 'unknown' }]).mine, /^你记录的：年金 24个月中：记录 1个月/);
});

test('提醒：每一种只提醒下一期有日期的（用户照缴款单填的或依据已核实的），标“缴费”、是真正的期限；过了期限的标“缴费逾期”（页面上看）；年金有日期时不再放每月的泛泛提醒', () => {
  const L = [{ kind: 'pension', period: '2026-12', via: 'self', due: '2027-01-31', dueSrc: 'user' }, { kind: 'pension', period: '2027-01', via: 'self', due: '2027-03-02', dueSrc: 'user' }, { kind: 'pension', period: '2026-10', via: 'self', due: '2026-11-30', dueSrc: 'user' }];
  const r = eng(SELF, L, { done: { '1-1': true } }).reminders();
  const pay = r.filter((x) => x.tag === '缴费');
  assert.equal(pay.length, 1, '同一种只提醒下一期'); assert.equal(pay[0].date, '2027-01-31'); assert.equal(pay[0].dl, true);
  assert.equal(pay[0].mail, '缴费期限：年金（2026年12月份）');
  // 期限是你照缴款单填的：不挂官方页面（不把你自己填的日期说成官方依据）
  assert.equal(pay[0].src, null); assert.match(pay[0].txt, /你照缴款单填的/);
  const od = r.filter((x) => x.tag === '缴费逾期');
  assert.equal(od.length, 1); assert.equal(od[0].date, '2026-12-07'); assert.match(od[0].txt, /有 1 期过了期限还没记录缴纳（2026年10月份）/); assert.match(od[0].txt, /待核实/);
  assert.ok(!r.some((x) => x.tag === '每月'), '有带日期的一期时去掉每月的泛泛提醒');
  assert.ok(eng(SELF, [], { done: { '1-1': true } }).reminders().some((x) => x.tag === '每月'), '没有带日期的期时还留着');
  assert.ok(r.some((x) => x.txt === '永驻目标：缴费后在“缴费记录”里记下日期和收据放在哪里'));
  assert.ok(!r.some((x) => /拍照存档收据/.test(x.txt)));
});

test('这一年：按缴费记录里记的缴纳日数（在期限当天或之前、过了期限、不知道期限）', () => {
  const L = [{ kind: 'pension', period: '2026-10', via: 'self', paidOn: '2026-11-20', due: '2026-11-30', dueSrc: 'user', onTime: 'yes' }, { kind: 'jumin', period: 'FY2026-3', via: 'self', paidOn: '2026-11-05', due: '2026-11-02', dueSrc: 'user', onTime: 'late' }, { kind: 'pension', period: '2026-09', via: 'self', paidOn: '2026-10-20', onTime: 'unknown' }, { kind: 'pension', period: '2024-01', via: 'self', paidOn: '2024-02-01', onTime: 'yes' }];
  const y = eng(SELF, L).yearSummary('2026-12-07');
  assert.deepEqual([y.payTotal, y.payOnTime, y.payLate], [3, 1, 1]);
  assert.ok(y.lines.some((t) => /缴费记录里记了 3 期/.test(t)));
  y.lines.forEach((t) => assertNoJudgment(t, 'yearSummary'));
});

test('到最早时点的时间线：只放引擎已经知道的日子（不放每一周年），最早时点和永驻体检一致；打断计算的只写资料有的，不说迟交会重新起算', () => {
  const e = eng(SELF), t = e.prTimeline(), pc = e.prCheck();
  assert.equal(t.earliest, pc.whenDate);
  assert.deepEqual(t.milestones.map((m) => m.date), t.milestones.map((m) => m.date).slice().sort());
  assert.equal(t.milestones[0].date, '2026-12-07');
  assert.ok(t.milestones.some((m) => m.date === t.earliest && /按年数条件算/.test(m.text)));
  assert.ok(t.milestones.some((m) => m.date === '2027-04-01' && m.node === '5-1'));
  assert.ok(t.milestones.some((m) => m.date === '2027-11-20' && m.node === '4-1'), '在留期满在最早时点之前');
  assert.ok(!t.milestones.some((m) => /满\d+年$|周年/.test(m.text)));
  assert.ok(t.milestones.every((m) => m.date >= '2026-12-07'));
  assert.ok(t.breaks.length >= 2 && t.breaks.every((b) => b.node === '4-9' || b.node === '5-1'));
  for (const b of t.breaks) assert.doesNotMatch(b.text, /迟交.*重新起算|重新起算.*迟交|迟交.*清零/);
  assert.ok(t.breaks.some((b) => b.node === '5-1' && !b.verified && /^【待核实】/.test(b.text)));
  // 算不出最早时点：照永驻体检说原因
  const n = eng(Object.assign({}, SELF, { arrive: '' })).prTimeline();
  assert.equal(n.earliest, null); assert.match(n.why, /还没填来日日期/);
});

test('不下结论：缴费记录、时间线、计数的每一句（六个人物 × 几个日期）都过“不判断能否获批”的检查', () => {
  for (const [name, p] of Object.entries(PERSONAS)) {
    if (name.startsWith('_')) continue;
    for (const now of ['2026-12-07T03:00:00Z', '2027-06-01T03:00:00Z', '2029-04-02T03:00:00Z']) {
      const L = [{ kind: 'pension', period: '2026-10', via: 'self', paidOn: '2026-11-20', onTime: 'unknown' }, { kind: 'jumin', period: 'FY2025', via: 'company' }];
      const e = createEngine({ profile: Object.assign({}, p, { city: 'osaka-shi', jumin: 'normal', ledgerOn: '2026-12-01' }), ledger: L, now });
      const v = e.ledgerView(), t = e.prTimeline(), c = e.prCoverage();
      const texts = [v.note, v.why].concat(v.kinds.map((k) => k.hint), v.slots.map((s) => s.dueText), c.mineText, t.why, t.earliestText, t.note, t.milestones.map((m) => m.text), e.reminders().filter((r) => /缴费/.test(r.tag)).map((r) => r.txt));
      for (const x of texts.flat()) if (x) assertNoJudgment(x, name);
    }
  }
});
