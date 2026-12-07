// 节点的“资料整理中”平衡：缴费记录和永驻体检要用的已核实的行（5-2 的“年金和医保 近2年”“住民税 近5年”等）不能因为加了待核实的行而被藏起来。
// 加行之前先看这里：待核实的行超过一半，整个节点就只剩官方链接（src/engine.js 的 launchView）。放不下的候选行留在 data/nodes-staging.json。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const createEngine = require('../src/engine');
const LG = require('../data/ledger.json');
const STAGING = require('../data/nodes-staging.json');

const CORE = ['1-3', '1-4', '4-4', '4-9', '5-1', '5-2', '4-1'];

test('缴费记录和永驻体检依赖的节点都不是“资料整理中”（待核实不超过一半）', () => {
  const e = createEngine({});
  for (const id of CORE) {
    const n = e.NODES.find((x) => x.id === id);
    assert.ok(n, id);
    assert.ok(!n.pending, id + ' 变成了资料整理中：待核实 ' + n.unverified + ' 行，共 ' + n.rows.length + ' 行');
    assert.ok(n.unverified * 2 <= n.rows.length, id);
  }
  // 5-2 的两行已核实：缴费记录的“近2年”“近5年”用它们
  const r52 = e.NODES.find((x) => x.id === '5-2').rows;
  for (const k of ['年金和医保', '住民税']) assert.equal(r52.find((r) => r[0] === k)[2], 1, k);
});

test('ledger.json 的依据、补救说明、期间引用的行都存在', () => {
  const e = createEngine({}), has = (node, row) => e.NODES.some((n) => n.id === node && n.rows.some((r) => r[0] === row));
  for (const r of LG.rules) { assert.ok(has(r.basis.node, r.basis.row), r.basis.node + ' ' + r.basis.row); if (r.remedy) assert.ok(has(r.remedy.node, r.remedy.row), r.remedy.row); }
  for (const w of Object.values(LG.windows)) assert.ok(has(w.node, w.row), w.row);
});

test('nodes-staging.json：每行写明节点、出处、来源和原因；不和节点里的行重复；src/ 和网页都不读它', () => {
  const raw = require('../data/nodes.json');
  assert.ok(Array.isArray(STAGING.rows) && STAGING.rows.length);
  for (const x of STAGING.rows) {
    assert.ok(raw.some((n) => n.id === x.node), x.node);
    assert.ok(Array.isArray(x.row) && x.row.length === 4 && x.row[2] === 0, x.draft + ' 待核实（r[2]=0）');
    assert.ok(Array.isArray(x.src) && /^https:\/\//.test(x.src[1]), x.draft);
    assert.match(x.draft, /\.md 行\d+/); assert.ok(x.reason, x.draft);
    assert.ok(!raw.find((n) => n.id === x.node).rows.some((r) => r[0] === x.row[0]), x.row[0] + ' 已经在节点里');
  }
  for (const dir of ['src', 'web']) for (const f of fs.readdirSync(path.join(__dirname, '..', dir))) {
    if (!/\.(js|html)$/.test(f)) continue;
    assert.doesNotMatch(fs.readFileSync(path.join(__dirname, '..', dir, f), 'utf8'), /nodes-staging/, dir + '/' + f + ' 不能读 nodes-staging.json');
  }
});
