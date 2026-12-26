// 缴费记录：离职、入职、搬家、改年龄以后，以前的期照当时的回答算（profile.ledgerHist，由 validate.finishProfilePatch 写）；
// 由家人扶养的人、年中加入国保的人、资料里还没有的年度；住民税按年度数；按期与否；“不用交”再恢复；缴费提醒的邮件。
// 2026-12-26 审查发现的问题的回归测试：核实纳期以前这些都被“待核实”挡着。
const test = require('node:test');
const assert = require('node:assert/strict');
const createEngine = require('../src/engine');
const { EMPTY_PROFILE } = require('../src/store');
const { finishProfilePatch, validateProfilePatch } = require('../src/validate');
const { itemsOf, mailableOf } = require('../src/scheduler');
const { TEXTS } = require('../src/mailer');
const { createApp, TERMS_VERSION: V } = require('../src/server');

const P0 = Object.assign({}, EMPTY_PROFILE, { status: 'work', entry: '2020-04-01', addr: '2020-04-03', arrive: '2020-04-01', setup: 'done' });
const SELF = { insBy: 'self', city: 'osaka-shi', jumin: 'normal' }, COMPANY = { insBy: 'company', city: 'osaka-shi', jumin: 'special' };
// 依次在某天改概况（和 PATCH /profile 一样走校验和后处理）
const live = (...steps) => steps.reduce((p, [on, patch]) => Object.assign({}, p, finishProfilePatch(validateProfilePatch(patch), p, on, { explicit: true })), P0);
const eng = (profile, now, ledger) => createEngine({ profile, now: now + 'T03:00:00Z', ledger: ledger || [], done: { '1-1': true, '1-3': true } });
const H = (p) => p.ledgerHist.map((h) => h.to + ' ' + h.k + '=' + h.v);
const st = (e) => Object.fromEntries(e.ledgerView().slots.map((s) => [s.kind + ' ' + s.period, s.status + (s.inferred ? '*' : '')]));
const over = (e) => e.ledgerView().overdue.map((s) => s.kind + ' ' + s.period);
const pays = (e) => e.reminders().filter((r) => r.tag === '缴费').map((r) => r.date + ' ' + r.mail.replace(/^缴费期限：|。.*$/g, ''));

test('离职改成自己交：公司扣过的月份仍是公司代扣，不变成“过了期限”；离职那个月起按自己交列，国保头两个月和住民税剩下的期不套统一的日期', () => {
  const p = live(['2026-12-26', COMPANY], ['2027-06-11', SELF]);
  assert.deepEqual(H(p), ['2027-06-11 insBy=company', '2027-06-11 jumin=special']);
  const e = eng(p, '2027-07-05'), s = st(e);
  assert.deepEqual(over(e), []);
  assert.equal(s['pension 2027-05'], 'company*'); assert.equal(s['pension 2027-06'], 'due');
  assert.ok(!('health 2027-04' in s) || s['health 2027-04'] === 'company*');
  const h = e.ledgerView().slots.find((x) => x.kind === 'health' && x.period === '2027-07');
  assert.equal(h.due, null); assert.match(h.dueText, /年度中途加入的，收到通知书后/);
  assert.equal(e.ledgerView().slots.find((x) => x.kind === 'health' && x.period === '2027-08').due, '2027-08-31');
  assert.match(e.prCoverage().pension.text, /视为公司代扣/);
});

test('入职改成公司扣：以前自己没交的期还在，过了期限的照样提示，上个月的年金照样提醒；从入职那个月起才推定公司代扣', () => {
  const p = live(['2026-12-26', SELF], ['2027-04-06', COMPANY]), e = eng(p, '2027-04-10'), s = st(e);
  assert.deepEqual(over(e).filter((x) => /^pension/.test(x)), ['pension 2026-11', 'pension 2026-12', 'pension 2027-01', 'pension 2027-02']);
  assert.ok(over(e).includes('health 2027-03') && over(e).includes('jumin FY2026-4'));
  assert.equal(s['pension 2027-04'], 'company*');
  assert.deepEqual(pays(e), ['2027-04-30 年金（2027年3月份）']);
  assert.ok(e.reminders().some((r) => r.tag === '缴费逾期' && /^年金/.test(r.txt)));
});

test('搬家：搬进大阪市以前的国保不按大阪市的纳期算逾期；搬出去以后，1月1日还住在大阪市的那一年度住民税照样提醒', () => {
  const into = eng(live(['2026-12-26', Object.assign({}, SELF, { city: 'other' })], ['2027-09-11', { city: 'osaka-shi' }]), '2027-09-20');
  assert.deepEqual(over(into).filter((x) => !/^pension/.test(x)), []);
  const out = eng(live(['2026-12-26', SELF], ['2027-01-11', { city: 'other' }]), '2027-01-20');
  assert.ok(pays(out).includes('2027-02-01 住民税（2026年度第4期）'));
  assert.ok(!pays(out).some((x) => /医疗保险/.test(x)), '国保从搬走那个月起不按大阪市的');
});

test('满20岁才开始自己交年金：以前的月份不算；满60岁以后，以前没记的月份还算“还没记录”，不变成记录齐全', () => {
  const e = eng(live(['2026-12-26', Object.assign({ age: false }, SELF)], ['2027-09-11', { age: true }]), '2027-11-10');
  assert.deepEqual(over(e).filter((x) => /^pension/.test(x)), ['pension 2027-09'], '满20岁那个月起自己交，过了期限的照常提示');
  assert.equal(st(e)['pension 2027-08'], undefined); assert.equal(st(e)['pension 2027-10'], 'due');
  const old = eng(live(['2026-12-26', SELF], ['2027-06-11', { age: false }]), '2027-06-20', [{ kind: 'pension', period: '2027-04', via: 'self', paidOn: '2027-05-20', onTime: 'yes' }]).prCoverage();
  assert.ok(old.pension.unrecorded > 20); assert.equal(old.pension.ok, false); assert.equal(old.ok, false);
});

test('改回答的几种情形：同一天再改算更正；补上没答过的不算变化；从以前某天起、全部按新的算；从哪天起不能晚于今天；网页整份带回来的历史不用', () => {
  assert.deepEqual(live(['2026-12-26', COMPANY], ['2026-12-26', SELF]).ledgerHist, []);
  assert.deepEqual(live(['2026-12-26', { city: 'osaka-shi' }], ['2027-02-01', { insBy: 'self', jumin: 'unknown' }], ['2027-03-01', { jumin: 'normal' }]).ledgerHist, []);
  assert.deepEqual(live(['2026-12-26', COMPANY], ['2027-07-05', Object.assign({ ledgerFrom: '2027-06-30' }, SELF)]).ledgerHist.map((h) => h.to), ['2027-06-30', '2027-06-30']);
  assert.deepEqual(live(['2026-12-26', COMPANY], ['2027-06-01', SELF], ['2027-07-05', Object.assign({ ledgerFrom: 'all' }, COMPANY)]).ledgerHist, []);
  // 每一项各记各的：后来补报更早的搬家，不影响离职的那天
  const p = live(['2026-12-26', COMPANY], ['2027-06-01', SELF], ['2027-08-01', { city: 'other', ledgerFrom: '2027-03-01' }]);
  assert.deepEqual(H(p), ['2027-03-01 city=osaka-shi', '2027-06-01 insBy=company', '2027-06-01 jumin=special']);
  assert.deepEqual([over(eng(p, '2027-08-02')), over(eng(p, '2027-08-03'))], [[], ['pension 2027-06']], '3月到5月公司扣过，不逾期');
  assert.throws(() => live(['2026-12-26', COMPANY], ['2027-01-01', Object.assign({ ledgerFrom: '2027-01-03' }, SELF)]), /不晚于今天/);
  assert.deepEqual(live(['2026-12-26', COMPANY], ['2027-06-30', Object.assign({ ledgerFrom: '2027-07-01' }, SELF)]).ledgerHist.map((h) => h.to), ['2027-07-01', '2027-07-01'], '最后一天上班的当晚就能填第二天');
  assert.throws(() => validateProfilePatch({ ledgerFrom: '昨天' }), /ledgerFrom/);
  const cur = live(['2026-12-26', COMPANY]);
  const put = finishProfilePatch(validateProfilePatch(Object.assign({}, cur, { ledgerHist: [{ to: '2020-01-01' }] })), cur, '2027-01-05');
  assert.ok(!('ledgerHist' in put) && !('ledgerFrom' in put));
  // 整份同步带着默认的 ins=false 不算答过；从“是”改成“否”才算
  assert.equal(finishProfilePatch({ ins: false }, P0, '2026-12-26').insBy, undefined);
  assert.equal(finishProfilePatch({ ins: false }, P0, '2026-12-26', { explicit: true }).insBy, 'self');
  assert.equal(finishProfilePatch({ ins: false, insBy: 'company' }, cur, '2027-01-05').insBy, 'self');
  assert.equal(finishProfilePatch({ insBy: 'spouse' }, cur, '2027-01-05').ins, false);
});

test('改回答的更多情形（第二轮审查）：只改日子、分两次报同一天、改正一项、补报、开始前就离职、从零开始、点错又取消', () => {
  const company = ['2026-12-26', COMPANY], quit = ['2027-06-01', SELF];
  // 回答不变、只带日期：什么都不改（改日期用 ledgerFix）
  assert.deepEqual(H(live(company, ['2027-07-20', SELF], ['2027-07-25', Object.assign({ ledgerFrom: '2027-04-11' }, SELF)])), ['2027-07-20 insBy=company', '2027-07-20 jumin=special']);
  // 同一天生效的两项分两次报：都留着，公司扣过的月份不逾期
  const two = live(company, ['2027-06-03', { insBy: 'self', ledgerFrom: '2027-06-01' }], ['2027-07-20', { jumin: 'normal', ledgerFrom: '2027-06-01' }]);
  assert.deepEqual(H(two), ['2027-06-01 insBy=company', '2027-06-01 jumin=special']); assert.deepEqual(over(eng(two, '2027-07-20')), []);
  // 城市当初选错了：只改正城市，离职的历史留着
  const city = live(company, quit, ['2027-08-10', { city: 'other', ledgerFrom: 'all' }]);
  assert.deepEqual(H(city), ['2027-06-01 insBy=company', '2027-06-01 jumin=special']);
  assert.deepEqual(over(eng(city, '2027-08-10')).filter((x) => x < 'pension 2027-06'), []);
  // 第一次打开缴费记录之前就离职：以前答过“上了社保”的，说了日期就记下
  const early = live(['2026-12-01', { insBy: 'company' }], ['2026-12-26', Object.assign({ ledgerFrom: '2026-12-10' }, SELF)]);
  assert.deepEqual(H(early), ['2026-12-10 insBy=company']);
  assert.ok(!over(eng(early, '2027-01-06')).includes('pension 2026-11')); assert.ok(!pays(eng(early, '2026-12-28')).some((x) => /医疗保险（2026年12月/.test(x)));
  // 原来是“不知道”、现在说了从哪天起：那天以前不算逾期；没说日子的是补上回答
  const ju = live(['2026-12-26', { insBy: 'company', city: 'osaka-shi', jumin: 'unknown' }], ['2027-07-05', { jumin: 'normal', ledgerFrom: '2027-06-01' }]);
  assert.deepEqual(H(ju), ['2027-06-01 jumin=unknown']); assert.ok(!over(eng(ju, '2027-07-05')).some((x) => /jumin/.test(x)));
  // 没答过年金怎么交、后来说从4月起公司扣：4月以前不推定公司代扣
  const un = live(['2026-12-26', { city: 'osaka-shi', jumin: 'normal' }], ['2027-04-05', { insBy: 'company', ledgerFrom: '2027-04-01' }]);
  assert.equal(st(eng(un, '2027-05-10'))['pension 2027-02'], undefined); assert.equal(st(eng(un, '2027-05-10'))['pension 2027-04'], 'company*');
  // 从零开始：历史和设置的日子一起清掉
  const zero = live(company, quit, ['2027-07-05', { insBy: '', ins: false, city: '', jumin: '' }]);
  assert.deepEqual([zero.ledgerOn, zero.ledgerHist], ['', []]);
  assert.deepEqual(over(eng(live(company, quit, ['2027-07-05', { insBy: '', city: '', jumin: '' }], ['2027-07-06', SELF]), '2027-07-06')), []);
  // 同一天里改过去又改回来：不留痕迹
  assert.deepEqual(live(company, ['2027-07-05', { insBy: 'self' }], ['2027-07-05', { insBy: 'company' }]).ledgerHist, []);
  // 先报更早的日子、同一天又改正选项：是更正，分界的日子不动
  assert.deepEqual(H(live(company, ['2027-07-05', { insBy: 'self', ledgerFrom: '2027-06-30' }], ['2027-07-05', { insBy: 'spouse' }])), ['2027-06-30 insBy=company']);
  // 坏的、旧格式的历史不影响
  for (const ledgerHist of [null, 'x', [null, { to: '2027-06-01', insBy: 'company' }, { k: 'insBy', v: 'company', to: '不是日期' }]]) assert.ok(eng(Object.assign(live(company), { ledgerHist }), '2027-07-05').ledgerView().slots.length);
});

test('第三轮检查：同一天生效的第二次改动不丢掉更早的回答；改日期、去掉一次变化只动那一条；all 不动没改的项；设置以前点错不留痕迹', () => {
  const company = ['2026-12-26', COMPANY], fix = (p, on, k, to, date) => Object.assign({}, p, finishProfilePatch(validateProfilePatch({ ledgerFix: { k, to, date } }), p, on, { explicit: true }));
  // 前一晚填了第二天离职，第二天又勾回公司社保：全程公司扣
  assert.deepEqual(H(live(company, ['2027-05-31', { insBy: 'self', ledgerFrom: '2027-06-01' }], ['2027-06-01', { insBy: 'company' }])), []);
  // 6月1日离职自己交，之后更正成从6月1日起由家人扶养：以前仍是公司扣
  const fam = live(company, ['2027-06-03', { insBy: 'self', ledgerFrom: '2027-06-01' }], ['2027-07-02', { city: 'other', ledgerFrom: '2027-07-01' }], ['2027-07-10', { insBy: 'family', ledgerFrom: '2027-06-01' }]);
  assert.deepEqual(H(fam), ['2027-06-01 insBy=company', '2027-07-01 city=osaka-shi']); assert.deepEqual(over(eng(fam, '2027-07-10')), []);
  // 改日期：只动那一项那一次，要在前后两次变化之间
  const p = live(company, ['2027-04-02', { insBy: 'self', ledgerFrom: '2027-04-01' }], ['2027-06-02', { insBy: 'company', ledgerFrom: '2027-06-01' }], ['2027-08-10', { jumin: 'normal', ledgerFrom: '2027-06-01' }]);
  assert.deepEqual(H(fix(p, '2027-08-11', 'insBy', '2027-06-01', '2027-05-20')), ['2027-04-01 insBy=company', '2027-05-20 insBy=self', '2027-06-01 jumin=special']);
  for (const [to, d] of [['2027-06-01', '2027-03-31'], ['2027-06-01', '2027-04-01'], ['2027-04-01', '2027-06-01']]) assert.throws(() => fix(p, '2027-08-11', 'insBy', to, d), /之间/);
  assert.throws(() => fix(p, '2027-08-11', 'insBy', '2027-06-01', '2027-08-13'), /不晚于今天/); assert.throws(() => fix(p, '2027-08-11', 'city', '2027-06-01', null), /没有这一次变化/);
  // 去掉中间“自己交”的那次：前后都是公司扣，两条都没有了
  assert.deepEqual(H(fix(p, '2027-08-11', 'insBy', '2027-06-01', null)), ['2027-06-01 jumin=special']);
  assert.throws(() => validateProfilePatch({ ledgerFix: { k: 'pay', to: '2027-06-01', date: null } }), /ledgerFix/);
  // all：没改的项、没传的项都不动
  assert.deepEqual(H(live(company, ['2027-06-01', SELF], ['2027-08-01', { city: 'osaka-shi', ledgerFrom: 'all' }])), ['2027-06-01 insBy=company', '2027-06-01 jumin=special']);
  // 设置以前误点“上了社保”又取消：第一次设置以后年金、国保照常有期限
  const mis = live(['2026-12-26', { ins: true }], ['2026-12-26', { ins: false }], ['2026-12-27', SELF]);
  assert.deepEqual(mis.ledgerHist, []); assert.deepEqual(pays(eng(mis, '2026-12-28')).slice(0, 2), ['2027-01-04 年金（2026年11月份）', '2027-01-04 医疗保险（2026年12月的那一期）']);
  // 从零开始：以前没答过 insBy 的也清干净；整份同步（不是 explicit）也一样
  const z = finishProfilePatch({ insBy: '', ins: false, city: '', jumin: '' }, live(['2026-12-26', { city: 'osaka-shi', jumin: 'normal' }]), '2027-04-05', { explicit: true });
  assert.deepEqual([z.insBy, z.ledgerOn, z.ledgerHist], ['', '', []]);
  // 一直没答过的人，整份同步里三项也都是空的：不是从零开始，刚勾的“公司社保”要存下来
  const whole = finishProfilePatch(Object.assign({}, P0, { ins: true }), P0, '2026-12-26');
  assert.deepEqual([whole.ins, whole.insBy], [true, 'company']);
  // 只在这一次用的两个键从不存进概况（存了的话，网页整份同步会把它们一再带回来）
  for (const q of [live(company, ['2027-06-03', { insBy: 'self', ledgerFrom: '2027-06-01' }]), fix(p, '2027-08-11', 'insBy', '2027-06-01', null)]) assert.ok(!('ledgerFrom' in q) && !('ledgerFix' in q));
  // 搬进大阪市的那一年度，住民税还是交给原来的市：写明照那边的缴款单添加
  const k = eng(live(['2026-12-26', Object.assign({}, SELF, { city: 'other' })], ['2027-01-20', { city: 'osaka-shi', ledgerFrom: '2027-01-10' }]), '2027-01-25').ledgerView().kinds.find((x) => x.kind === 'jumin');
  assert.equal(k.manual, true); assert.match(k.hint, /2026年1月1日住的那个市/);
});

test('过了期限的住民税那一期，之后同一个月里改成公司扣也还在；年度中途改的，补记照样列出自己交的几期，推定的部分不算“记录齐全”', () => {
  const p = live(['2026-12-26', SELF], ['2027-02-10', COMPANY]);
  assert.ok(over(eng(p, '2027-02-10')).includes('jumin FY2026-4'));
  const q = live(['2026-12-26', SELF], ['2027-01-10', COMPANY]);
  assert.deepEqual(eng(q, '2027-01-20').ledgerBackfillPeriods('jumin', '2026-06', '2027-01', 'self'), ['FY2026-1', 'FY2026-2', 'FY2026-3']);
  const paid = [[1, '2026-06-20'], [2, '2026-08-20'], [3, '2026-10-30']].map(([n, on]) => ({ kind: 'jumin', period: 'FY2026-' + n, via: 'self', paidOn: on, onTime: 'yes' }));
  const c = eng(Object.assign({}, q, { hsp: '80' }), '2027-01-20', paid).prCoverage().jumin; assert.equal(c.companyInferred, 1); assert.equal(c.ok, false);
});

test('改正了住在哪个市以后，按期与否按新的回答重算；离职以后 1-3 的 14 天从离职那天算', () => {
  const L = [{ kind: 'health', period: '2026-11', via: 'self', paidOn: '2026-12-10', onTime: 'late' }];
  const p = live(['2026-12-26', SELF], ['2027-01-05', { city: 'osaka-other', ledgerFrom: 'all' }]);
  assert.equal(eng(p, '2027-01-05', L).ledgerView().slots.find((s) => s.period === '2026-11' && s.kind === 'health').onTime, 'unknown');
  assert.equal(eng(live(['2026-12-26', SELF]), '2027-01-05', L).prCoverage().health.late, 1);
  const e = createEngine({ profile: live(['2026-12-26', COMPANY], ['2027-06-10', SELF]), now: '2027-06-12T03:00:00Z', done: { '1-1': true } });
  assert.equal(e.compute()['1-3'].due.toISOString().slice(0, 10), '2027-06-24');
});

test('助手改这几项：确认的那句话用中文，日期不对当场就说；概况里写明怎么交', async () => {
  const { prepareWrite } = require('../src/assistant');
  const ctx = { user: { id: 'x', profile: live(['2026-12-26', COMPANY]), done: {} }, now: '2027-07-08T03:00:00Z' };
  const t = (await prepareWrite('update_profile', { insBy: 'spouse', jumin: 'special', city: 'osaka-shi', ledgerFrom: 'all' }, ctx)).text;
  assert.match(t, /由加入厚生年金的配偶扶养/); assert.match(t, /大阪市/); assert.match(t, /以前的期也按新的回答算/); assert.doesNotMatch(t, /spouse|osaka|special|all/);
  await assert.rejects(async () => prepareWrite('update_profile', { insBy: 'self', ledgerFrom: '2027-08-01' }, ctx), /不晚于今天/);
  await assert.rejects(async () => prepareWrite('update_profile', { ledgerFrom: '2027-06-01' }, ctx), /没有变/);
  await assert.rejects(async () => prepareWrite('update_profile', { ledgerFix: { k: 'insBy', to: '2027-06-01', date: null } }, ctx), /缴费记录/);
});

test('由配偶扶养：年金、国保都不列、不提醒、不逾期，1-3、1-4 不适用；由其他家人扶养：只有年金自己交；两种都不会显示“记录齐全”', () => {
  const S = Object.assign({}, SELF, { jumin: 'unknown' });
  const sp = eng(live(['2026-12-26', Object.assign({}, S, { insBy: 'spouse' })]), '2027-03-10'), fa = eng(live(['2026-12-26', Object.assign({}, S, { insBy: 'family' })]), '2027-03-10');
  assert.deepEqual(sp.ledgerView().slots, []); assert.deepEqual(pays(sp), []); assert.ok(!sp.reminders().some((r) => /国民年金|国民健康保险/.test(r.txt)));
  assert.deepEqual(['1-3', '1-4'].map((id) => sp.compute()[id].state), ['na', 'na']);
  assert.match(sp.ledgerView().kinds[0].hint, /由配偶的公司保险扶养/);
  assert.deepEqual(pays(fa), ['2027-03-31 年金（2027年2月份）']); assert.equal(fa.compute()['1-3'].state, 'na'); assert.notEqual(fa.compute()['1-4'].state, 'na');
  for (const e of [sp, fa]) assert.equal(e.prCoverage().ok, false);
});

test('刚来日本：来日那个月和下个月的国保不套统一的日期，不会几天后就“过了期限”', () => {
  const p = Object.assign({}, live(['2027-01-28', SELF]), { entry: '2027-01-25', arrive: '2027-01-25', addr: '2027-01-26' });
  assert.deepEqual(over(eng(p, '2027-02-20')).filter((x) => /^health/.test(x)), []);
  assert.ok(!pays(eng(p, '2027-01-28')).some((x) => /医疗保险（2027年1月/.test(x)));
  assert.ok(pays(eng(p, '2027-03-05')).includes('2027-03-31 医疗保险（2027年3月的那一期）'));
});

test('2027年度的住民税纳期资料里还没有：6月起写明请照纳税通知书添加，以前的期还在；到时候要补 data/ledger.json', () => {
  const k = (now) => eng(live(['2026-12-26', SELF]), now).ledgerView().kinds.find((x) => x.kind === 'jumin');
  assert.equal(k('2027-05-20').hint, '');
  assert.match(k('2027-06-05').hint, /2027年度的纳期资料里还没有.*添加一期/); assert.equal(k('2027-06-05').manual, true);
});

test('住民税按年度数：有一期过了期限的不写“按期”；还有没到期的写“还没到期”；只填了将来期限的不算“不记得”；没有要交的年度时，可以记成不是对象', () => {
  const pay = (n, on) => ({ kind: 'jumin', period: 'FY2026-' + n, via: 'self', paidOn: on, onTime: 'yes' }), three = [pay(1, '2026-06-20'), pay(2, '2026-08-20'), pay(3, '2026-10-30')];
  const c = (L, now) => { const p = Object.assign(live(['2026-12-26', SELF]), { hsp: '80' }); return eng(p, now, L).prCoverage().jumin; };
  assert.deepEqual([c(three, '2027-03-10').unrecorded, c(three, '2027-03-10').onTime, c(three, '2027-03-10').ok], [1, 0, false]);
  assert.deepEqual([c(three, '2027-01-10').notDue, c([], '2027-03-10').unrecorded], [1, 1]);
  assert.equal(c(three.concat(pay(4, '2027-01-30')), '2027-03-10').onTime, 1);
  assert.equal(c([{ kind: 'jumin', period: 'FY2027-1', via: 'self', due: '2027-06-30', dueSrc: 'user' }], '2027-06-10').notDue, 1);
  const late = Object.assign(live(['2026-12-26', COMPANY]), { hsp: '80', arrive: '2026-02-10' });
  assert.match(eng(late, '2027-03-10').prCoverage().jumin.text, /来日以后还没有要交的年度/);
  assert.equal(eng(late, '2027-03-10', [{ kind: 'jumin', period: 'FY2026', via: 'none' }]).prCoverage().jumin.none, 1);
});

test('按期与否：12月的国保、只写“6月末”的住民税也能判断；一次交清整个年度的和第1期比；月底以后交的不下结论', () => {
  const e = eng(live(['2026-12-26', SELF]), '2027-01-20'), f = (...a) => e.ledgerOnTime(...a);
  assert.deepEqual([f('health', '2026-12', '2026-12-25'), f('health', '2026-12', '2027-01-04'), f('health', '2026-12', '2027-01-05')], ['yes', 'yes', 'late']);
  assert.deepEqual([f('jumin', 'FY2026-1', '2026-06-10'), f('jumin', 'FY2026-1', '2026-07-01'), f('jumin', 'FY2026', '2026-06-10')], ['yes', 'unknown', 'yes']);
  assert.equal(f('health', '2026-11', '2026-12-10', '2026-12-28'), 'yes', '照缴款单填的期限优先');
  assert.ok(pays(eng(live(['2026-12-26', SELF]), '2026-12-28')).includes('2027-01-04 医疗保险（2026年12月的那一期）'), '12月那一期也提醒');
});

test('每一种提醒最早到期的一期：照缴款单改过日期以后，先后不按月份', () => {
  const p = live(['2026-12-26', SELF]), L = [{ kind: 'health', period: '2027-01', via: 'self', due: '2027-03-31', dueSrc: 'user' }];
  assert.ok(pays(eng(p, '2027-02-22', L)).includes('2027-03-01 医疗保险（2027年2月的那一期）'));
  assert.match(eng(p, '2027-02-22', L).ledgerBrief().nextDue.text, /./);
});

test('缴费的提醒邮件：写明在“缴费记录”里点“我交了”或“这一期不用交”，不说标成已完成就不再提醒；混着别的事时两句分开', () => {
  const now = '2027-01-25T03:00:00Z', e = createEngine({ profile: live(['2026-12-26', SELF]), now, done: { '1-1': true } });
  const it = itemsOf(e, Date.parse(now)); assert.ok(it.length && it.every((x) => x.pay));
  const only = TEXTS.reminder(it, 'https://a.example', 'https://a.example/u').text;
  assert.doesNotMatch(only, /标成已完成/); assert.match(only, /“我交了”或“这一期不用交”/); assert.match(only, /https:\/\/a\.example\/#ledger/);
  const mixed = TEXTS.reminder(it.concat([{ due: '2027-02-01', daysLeft: 7, txt: '别的事', src: null, dl: true }]), 'https://a.example', 'https://a.example/u').text;
  assert.match(mixed, /标了以后不再提醒；缴费的另外记，见下面/);
  assert.ok(!mailableOf(e).some((x) => /技|在留资格/.test(x.txt) && x.tag === '缴费'));
});

test('服务器：PATCH 记下历史；误点“不用交”再恢复，期限、方式、收据还在；记缴纳日时可以一起改期限', async () => {
  const app = createApp({ now: '2026-12-26T03:00:00Z' });
  await new Promise((ok) => app.server.listen(0, '127.0.0.1', ok));
  const base = 'http://127.0.0.1:' + app.server.address().port;
  const call = async (method, p, body, token) => { const r = await fetch(base + p, { method, headers: Object.assign(body ? { 'content-type': 'application/json' } : {}, token ? { authorization: 'Bearer ' + token } : {}), body: body ? JSON.stringify(body) : undefined }); return { status: r.status, body: await r.json().catch(() => null) }; };
  try {
    const u = (await call('POST', '/api/users', { accept: V })).body, path = '/api/users/' + u.id;
    const a = await call('PATCH', path + '/profile', Object.assign({ status: 'work', entry: '2020-04-01', arrive: '2020-04-01', addr: '2020-04-03' }, COMPANY), u.token);
    assert.equal(a.status, 200); assert.equal(a.body.ins, true); assert.equal(a.body.ledgerOn, '2026-12-26');
    const b = await call('PATCH', path + '/profile', Object.assign({ ledgerFrom: '2026-10-15' }, SELF), u.token);
    assert.equal(b.status, 200); assert.deepEqual(b.body.ledgerHist.map((h) => h.to), ['2026-10-15', '2026-10-15']); assert.ok(!('ledgerFrom' in b.body));
    assert.equal((await call('PATCH', path + '/profile', { ledgerFrom: '2027-01-01', city: 'other' }, u.token)).status, 422);
    const L = path + '/ledger/health/2027-01', get = async () => (await call('GET', path + '/ledger', null, u.token)).body.slots.find((s) => s.kind === 'health' && s.period === '2027-01');
    await call('PUT', L, { via: 'self', due: '2027-02-10', method: 'conbini', receipt: '蓝色文件夹' }, u.token);
    await call('PUT', L, { via: 'none' }, u.token); assert.equal((await get()).status, 'none');
    await call('PUT', L, { via: 'self' }, u.token);
    const s = await get(); assert.deepEqual([s.status, s.due, s.dueSrc, s.method, s.receipt], ['due', '2027-02-10', 'user', 'conbini', '蓝色文件夹']);
    const x = await call('PUT', path + '/ledger/health/2026-11', { via: 'self', paidOn: '2026-12-10', due: '2026-12-15' }, u.token);
    assert.equal(x.body.item.onTime, 'yes');
    // “添加一期”不盖掉已经记过缴纳的
    const dup = await call('PUT', path + '/ledger/health/2026-11', { via: 'self', due: '2026-12-20', fresh: true }, u.token);
    assert.equal(dup.status, 409); assert.match(dup.body.error, /已经记过/);
  } finally { app.server.close(); await app.store.close(); }
});
