// docs/personas.md 的两张表（覆盖矩阵、路线概要）由 tools/persona-matrix.js 按引擎生成：文档里的和工具现在的输出要一字不差。
// 节点或状态规则改了：运行 node tools/persona-matrix.js --write，再看文字说明要不要跟着改。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { matrix, journey, docBlock, DOC, NAMES } = require('../tools/persona-matrix');
const PERSONAS = require('./fixtures/personas.json');

test('人物文档：覆盖矩阵和路线概要和工具的输出一致', () => {
  const text = fs.readFileSync(DOC, 'utf8');
  assert.equal(docBlock(text, 'matrix'), matrix(), '覆盖矩阵过时了：运行 node tools/persona-matrix.js --write');
  assert.equal(docBlock(text, 'journey'), journey(), '路线概要过时了：运行 node tools/persona-matrix.js --write');
});

test('人物文档：六个人物都在，矩阵每个节点一行，格子只用约定的状态名', () => {
  assert.deepEqual(Object.keys(NAMES), Object.keys(PERSONAS).filter((k) => !k.startsWith('_')));
  const rows = matrix().split('\n').slice(2), n = require('../data/nodes.json').length;
  assert.equal(rows.length, n);
  for (const r of rows) for (const c of r.split('|').slice(2, -1)) assert.match(c.trim(), /^(todo|done|ref|na|locked)( 整理中)?$/, r);
  const text = fs.readFileSync(DOC, 'utf8');
  for (const name of Object.values(NAMES)) assert.ok(text.includes(name), name);
  // 文档不写能不能批
  assert.doesNotMatch(text, /能批|获批的可能|一定能|保证(能|获批|通过|许可)/);
});
