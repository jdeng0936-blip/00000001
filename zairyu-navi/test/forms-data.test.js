// data/forms.json：格式检查、和闯关节点对得上、敏感栏和判断栏齐全。
// 复核日（nextReviewOn）：FORMS_REVIEW_ON=YYYY-MM-DD 时按那一天查（想提前看哪些快到期：FORMS_REVIEW_ON=2027-01-01 npm test）；
// 没给日期时，显式设了 FORMS_ENABLED=1 才按日本时间的今天查，否则不查（测试不因为日期过了变红；运行时过了复核日由 server.js 启动时提示）。
const test = require('node:test');
const assert = require('node:assert/strict');
const forms = require('../src/forms');
const createEngine = require('../src/engine');
const data = require('../data/forms.json');

test('forms.json 通过启动时的检查，只有五份表格（PART 2 加了永住許可申請書）', () => {
  assert.doesNotThrow(() => forms.checkForms(JSON.parse(JSON.stringify(data))));
  assert.deepEqual(data.forms.map((f) => f.id), ['zairyu-renewal', 'juminhyo-tennyu', 'hoiku-moushikomi', 'riyusho-pr', 'pr-application']);
});

test('永住許可申請書：敏感栏（护照号、在留卡号、犯罪、亲属的在留卡号、担保人）没有输入框；家人的栏写明要取得同意；理由一栏是判断栏', () => {
  const f = data.forms.find((x) => x.id === 'pr-application');
  for (const k of ['passport_no', 'card_no', 'criminal', 'relatives_card', 'guarantor']) { const x = f.fields.find((y) => y.key === k); assert.equal(x.type, 'sensitive', k); assert.equal(x.input, undefined, k); }
  for (const k of ['relatives', 'supporter_employer', 'supporter_income']) assert.match(f.fields.find((y) => y.key === k).explain, /取得他们同意/, k);
  const r = f.fields.find((y) => y.key === 'reason'); assert.equal(r.type, 'judgment'); assert.equal(r.draftMax, 300);
  assert.deepEqual(r.ask, data.forms.find((x) => x.id === 'riyusho-pr').fields.find((y) => y.key === 'letter').ask, '要问的事实和理由书一样');
  assert.equal(f.fields.find((y) => y.key === 'arrived').profileKey, 'arrive');
  assert.match(data.forms.find((x) => x.id === 'riyusho-pr').unverifiedNote, /就劳资格、家族滞在、定住者申请永住时要另交理由书1份/);
});

test('每份表格：节点存在、来源是 https、都还没经行政书士核实（照说待核实）', () => {
  const ids = new Set(createEngine({}).NODES.map((n) => n.id));
  for (const f of data.forms) {
    assert.ok(ids.has(f.nodeId), f.id + ' 的节点 ' + f.nodeId);
    assert.ok(f.src.every((s) => s[1].startsWith('https://')));
    assert.equal(f.verified, false, f.id); assert.match(f.unverifiedNote, /待核实|行政书士/);
  }
});

test('敏感栏没有输入框；在留卡号、护照号、个人编号、犯罪、健康这类栏都标成 sensitive', () => {
  const all = data.forms.flatMap((f) => f.fields.map((x) => Object.assign({ form: f.id }, x)));
  for (const k of ['passport_no', 'card_no', 'criminal', 'mynumber', 'health', 'relatives_card', 'guarantor']) {
    const hit = all.filter((x) => x.key === k);
    assert.ok(hit.length, k); for (const x of hit) { assert.equal(x.type, 'sensitive', x.form + '.' + k); assert.equal(x.input, undefined); }
  }
});

test('判断栏：每份要写说明文字的表格都有，带 3 个以上要问的事实和字数上限', () => {
  for (const f of data.forms) {
    const js = f.fields.filter((x) => x.type === 'judgment');
    if (f.id !== 'juminhyo-tennyu') assert.ok(js.length, f.id);
    for (const x of js) { assert.ok(x.ask.length >= 3, f.id + '.' + x.key); assert.ok(x.draftMax >= 100 && x.draftMax <= 1200); assert.equal(x.input, 'textarea'); }
  }
});

test('检查会拦下写错的表格', () => {
  const bad = (mut) => { const d = JSON.parse(JSON.stringify(data)); mut(d.forms[0]); return () => forms.checkForms(d); };
  assert.throws(bad((f) => { f.fields[0].type = 'x'; }), /type 无效/);
  assert.throws(bad((f) => { f.fields.find((x) => x.type === 'sensitive').input = 'text'; }), /sensitive 栏没有输入框/);
  assert.throws(bad((f) => { f.fields.find((x) => x.type === 'judgment').ask = ['一个']; }), /ask/);
  assert.throws(bad((f) => { f.fields[0].explain = '保证通过'; }), /保证类/);
  assert.throws(bad((f) => { f.src = [['x', 'http://a']]; }), /https/);
  assert.throws(bad((f) => { f.fields[1].key = f.fields[0].key; }), /重复/);
});

const reviewDay = process.env.FORMS_REVIEW_ON || (process.env.FORMS_ENABLED === '1' ? new Date(Date.now() + 9 * 3600 * 1000).toISOString().slice(0, 10) : null);
test('复核日没有过', { skip: reviewDay ? false : '文书准备关着，没有给 FORMS_REVIEW_ON' }, () => {
  assert.match(reviewDay, /^\d{4}-\d{2}-\d{2}$/, 'FORMS_REVIEW_ON 须为 YYYY-MM-DD');
  const late = data.forms.filter((f) => f.nextReviewOn < reviewDay).map((f) => f.id + '（' + f.nextReviewOn + '）');
  assert.deepEqual(late, [], '复核日已经过了：请找行政书士重新核对栏目，更新 checkedOn 和 nextReviewOn');
});
