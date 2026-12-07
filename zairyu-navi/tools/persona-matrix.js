// 六个人物（test/fixtures/personas.json）在引擎里走一遍：每个节点对每个人物是什么状态，以及每个人物的路线概要。
// 用法：node tools/persona-matrix.js          打印两张 Markdown 表
//       node tools/persona-matrix.js --write  按现在的引擎和节点数据重写 docs/personas.md 里两段标记之间的表
// test/personas-doc.test.js 查 docs/personas.md 里的表和这里的输出一字不差（节点或规则改了，文档要跟着重新生成）。
const fs = require('node:fs');
const path = require('node:path');
const createEngine = require('../src/engine');
const { EMPTY_PROFILE } = require('../src/store');
const PERSONAS = require('../test/fixtures/personas.json');

const NOW = '2026-11-27';
const DOC = path.join(__dirname, '..', 'docs', 'personas.md');
const NAMES = { student: '留学生', work: '技人国', spouse_jp: '日本人配偶', biz: '经营管理', family: '家族滞在', in_china: '在中国准备来日' };
const KEYS = Object.keys(NAMES);
const engineOf = (k) => createEngine({ profile: Object.assign({}, EMPTY_PROFILE, { cond: {} }, PERSONAS[k]), now: NOW });

// 一格：状态（todo 待办、ref 遇到时看、na 不适用、locked 未解锁）；节点是“资料整理中”且对这个人物不是 na 的，加“ 整理中”
function cell(state, pending) { return state + (pending && state !== 'na' ? ' 整理中' : ''); }

function matrix() {
  const es = KEYS.map(engineOf), Rs = es.map((e) => e.compute()), nodes = es[0].NODES;
  const lines = ['| 节点 | ' + KEYS.map((k) => NAMES[k]).join(' | ') + ' |', '|---|' + KEYS.map(() => '---').join('|') + '|'];
  for (const n of nodes) lines.push('| ' + n.id + ' ' + n.t + ' | ' + Rs.map((R) => cell(R[n.id].state, !!n.pending)).join(' | ') + ' |');
  return lines.join('\n');
}

function journey() {
  const lines = ['| 人物 | 身份和长期打算 | 下一步 | 路线图里的相关任务 | 离目标还差什么 | 缴费记录要先设置 |', '|---|---|---|---|---|---|'];
  for (const k of KEYS) {
    const e = engineOf(k), R = e.compute(), nq = e.nextQuest(R), road = e.roadmap(), gaps = e.goalGaps(), led = e.ledgerView();
    const nodes = road.nodes.map((x) => x.id ? x.id + (x.pending ? '（整理中）' : '') : '（占位）').join('、') || '—';
    lines.push('| ' + NAMES[k] + ' | ' + (e.STATUS_NAME[PERSONAS[k].status] || PERSONAS[k].status) + '；' + road.label + ' | ' + (nq ? nq.id + ' ' + nq.t : '—') + ' | ' + nodes + ' | ' + gaps.map((g) => g.title).join('、') + ' | ' + (led.applicable ? (led.setupNeeded.length ? led.setupNeeded.join('、') : '不用') : '没有在留卡，不适用') + ' |');
  }
  return lines.join('\n');
}

const BLOCKS = { matrix, journey };
const mark = (name, end) => '<!-- persona-' + name + ':' + (end ? 'end' : 'start') + ' -->';
// 文档里两段标记之间的内容（不含标记本身前后的换行）
function docBlock(text, name) {
  const a = text.indexOf(mark(name)), b = text.indexOf(mark(name, true));
  if (a < 0 || b < a) return null;
  return text.slice(a + mark(name).length, b).trim();
}
function write() {
  let text = fs.readFileSync(DOC, 'utf8');
  for (const [name, fn] of Object.entries(BLOCKS)) {
    const a = text.indexOf(mark(name)), b = text.indexOf(mark(name, true));
    if (a < 0 || b < a) throw new Error('docs/personas.md 里没有 ' + mark(name) + ' 和 ' + mark(name, true));
    text = text.slice(0, a + mark(name).length) + '\n' + fn() + '\n' + text.slice(b);
  }
  fs.writeFileSync(DOC, text);
}

module.exports = { matrix, journey, docBlock, NAMES, NOW, DOC };
if (require.main === module) {
  if (process.argv.includes('--write')) { write(); console.log('已重写 ' + path.relative(process.cwd(), DOC)); }
  else console.log(matrix() + '\n\n' + journey());
}
