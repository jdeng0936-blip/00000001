// data/exams.json（日语考试和学习资源）：格式、核实标记、场次日期只写资料原文里出现过的、下次复核日期、
// 不写民间学校的名字、没有保证类用语、不把某个级别等同于 B1（C3）、没有像给模型下指令的话。
const test = require('node:test');
const assert = require('node:assert/strict');
const D = require('../data/exams.json');
const NODES = require('../data/nodes.json');
const OPTIONS = require('../data/options.json');
const { hasClaims, hasInstructions } = require('../src/validate');
const exams = require('../src/exams');

const ROW = (r) => Array.isArray(r) && r.length >= 3 && r.length <= 4 && typeof r[0] === 'string' && r[0] && typeof r[1] === 'string' && r[1] && [0, 1].includes(r[2]) && (r.length === 3 || [0, 1].includes(r[3]));
const SRC = (s) => Array.isArray(s) && s.length === 2 && typeof s[0] === 'string' && /^https:\/\//.test(s[1]);
const cn = (iso) => (+iso.slice(0, 4)) + '年' + (+iso.slice(5, 7)) + '月' + (+iso.slice(8, 10)) + '日';
const allText = () => JSON.stringify(Object.assign({}, D, { _说明: '' })); // 说明里写着“不写……”，不查

test('格式：每个考试、学法、资源都有官方链接；行是 [行名, 文字, 0 或 1, 法定?]；引用的行都在', () => {
  const ids = new Set();
  for (const ex of D.exams) {
    assert.ok(/^[a-z]+$/.test(ex.id) && !ids.has(ex.id), ex.id); ids.add(ex.id);
    for (const k of ['short', 'name', 'ja', 'org']) assert.ok(typeof ex[k] === 'string' && ex[k], ex.id + ' ' + k);
    assert.ok(['paper', 'cbt'].includes(ex.format), ex.id);
    assert.ok(['level', 'score', 'none'].includes(ex.scale.kind), ex.id);
    assert.ok(ex.rows.length && ex.rows.every(ROW), ex.id);
    assert.ok(ex.src.length && ex.src.every(SRC), ex.id);
    const keys = new Set(ex.rows.map((r) => r[0]));
    for (const k of ['fee', 'perYear', 'result', 'effort', 'change']) if (ex[k]) assert.ok(keys.has(ex[k].row), ex.id + ' ' + k + ' 指向的行不存在');
    for (const u of ex.uses) {
      assert.ok(['hsp', 'pr', 'ssw', 'nat'].includes(u.goal), ex.id);
      if (u.row) { const n = NODES.find((x) => x.id === u.row[0]); assert.ok(n && n.rows.some((r) => r[0] === u.row[1]), ex.id + ' 引用的节点行不存在：' + u.row.join(' ')); }
      if (u.options) assert.ok(OPTIONS.topics[u.options[0]].items.some((x) => x.id === u.options[1]), ex.id + ' 引用的方案不存在：' + u.options.join(' '));
    }
  }
  assert.deepEqual([...ids], ['jlpt', 'bjt', 'jft', 'jtest', 'nattest']);
  assert.ok(!ids.has('eju'), 'EJU 资料不足，不放（在 staging）');
  for (const r of D.routes) { assert.ok(r.rows.every(ROW) && r.src.every(SRC), r.id); for (const v of Object.values(r.cells || {})) assert.ok(r.rows.some((x) => x[0] === v), r.id + ' cells 指向的行不存在：' + v); }
  for (const r of D.resources) { assert.ok([0, 1].includes(r.v) && SRC(r.src) && r.title && r.text, r.id); assert.ok(['class', 'material', 'search'].includes(r.kind)); }
});

test('核实：已核实（v=1）的只有和 nodes.json 里已核实的行一字不差的（2026-12-25 按官方全文核对）；下次复核日期没过', () => {
  for (const x of D.exams.concat(D.routes)) for (const r of x.rows) if (r[2]) assert.ok(NODES.some((n) => n.rows.some((y) => y[2] === 1 && y[1] === r[1])), x.id + ' ' + r[0] + '：nodes.json 里没有同样文字的已核实的行，不能是 1');
  assert.deepEqual(D.exams.concat(D.routes).flatMap((x) => x.rows.filter((r) => r[2]).map((r) => x.id + ' ' + r[0])), ['local 大阪市的识字・日语教室', 'local 时间和等位', 'local 初学者课程', 'nintei 制度', 'nintei 告示机关的过渡期']);
  for (const r of D.resources) assert.equal(r.v, 0);
  const today = process.env.EXAMS_REVIEW_ON || new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10);
  assert.ok(D.nextReviewOn >= today, 'data/exams.json 的下次复核日期（' + D.nextReviewOn + '）已过，请重新核对考试日程和费用后改日期');
  assert.ok(D.checkedOn <= D.nextReviewOn);
});

test('场次的日期：只写资料原文里出现过的（“Y年M月D日”要在那一行的文字里），没有的写 null；2027 年的都是 null', () => {
  for (const ex of D.exams) for (const se of ex.sessions) {
    assert.ok(/^\d{4}-\d{2}$/.test(se.id) && se.label, ex.id);
    assert.deepEqual(Object.keys(se.dates).sort(), exams.DATE_KEYS.slice().sort(), ex.id + ' ' + se.id);
    for (const [k, d] of Object.entries(se.dates)) {
      if (d == null) continue;
      const r = ex.rows.find((x) => x[0] === d.row);
      assert.ok(r, ex.id + ' ' + se.id + ' ' + k + ' 指向的行不存在');
      assert.ok(r[1].includes(cn(d.date)), ex.id + ' ' + se.id + ' ' + k + '：' + cn(d.date) + ' 不在“' + d.row + '”的原文里');
    }
    if (se.id.startsWith('2027')) assert.ok(Object.values(se.dates).every((d) => d == null), '2027 年的日期还没找到正式公布，由用户自己填');
  }
});

test('合规：不写民间学校的名字、没有保证类用语、不把某个级别等同于 B1（C3）、没有给模型下指令的话', () => {
  const t = allText();
  // 民间日语学校的名字（jp-learning 的来源和 options.json 里出现过的）
  for (const name of ['ISI', '某日语学校大阪校', 'YMCA', 'ECC', 'ヒューマン', 'KCP', 'アークアカデミー', '日本語学院']) assert.ok(!t.includes(name), '不写民间学校的名字：' + name);
  for (const x of D.exams.concat(D.routes)) for (const r of x.rows) { assert.equal(hasClaims(r[1]), false, x.id + ' ' + r[0]); assert.equal(hasInstructions(r[1]), false); }
  for (const r of D.resources) { assert.equal(hasClaims(r.text), false, r.id); assert.equal(hasInstructions(r.text), false); }
  assert.doesNotMatch(t, /N[1-5].{0,6}(相当|对应|=).{0,4}B1/, '不把 JLPT 的级别说成相当于 B1');
  assert.doesNotMatch(t, /B1.{0,6}(相当|对应|=).{0,4}N[1-5]/);
  assert.doesNotMatch(t, /考过就能|合格就能|保证合格|包过|一定能考过/);
  // 节点 4-11、4-12 的概要不写待核实的内容（review 15）
  for (const id of ['4-11', '4-12']) {
    const n = NODES.find((x) => x.id === id);
    assert.doesNotMatch(n.sum, /[0-9０-９]|B1|永住|积分|特定技能/, id + ' 概要不复述待核实的内容：' + n.sum);
    assert.ok(n.src.every((s) => /^https:\/\//.test(s[1])));
    assert.equal(typeof n.ja, 'string');
  }
});

test('loadExams：按上线规则处理（法定行待核实又有数字的隐去，带已核实和待核实的行数）；不改原始数据', () => {
  const createEngine = require('../src/engine');
  const X = createEngine({}).examData();
  const nintei = X.routes.find((r) => r.id === 'nintei');
  const r = nintei.rows.find((x) => x[0] === '告示机关的过渡期');
  assert.match(r[1], /2029年3月31日/, '已核实的照原文显示');
  assert.equal(nintei.unverified, 1); assert.equal(nintei.verifiedN, 2);
  assert.match(D.routes.find((x) => x.id === 'nintei').rows[2][1], /2029年3月31日/, '原始数据不变');
});
