// 节点的复核标记（reviewedBy）：{ who, on, ref, rowsHash }。显示“已核实的内容经××确认（日期）”之前要满足：
// - who 和节点的领域对得上（第5关和在留类找行政书士；1-4 年金找社会保险劳务士；4-4、4-5、4-6 税找税理士），不写人名；
// - on 不晚于今天；ref 指向 docs/handoff/gyoseishoshi.md 里已经答复的问题（例如 "gyoseishoshi.md Q14"）；
// - rowsHash 是 data/nodes.json 里这个节点现在的要点行的哈希：要点改过就对不上，标记自动失效，要重新复核。
// 能不能在页面上写“经行政书士确认”要先得到许可（景品表示法，见 docs/handoff/gyoseishoshi.md 的问题和 owner-inputs.md），
// 所以现在一个都没有填。拿到许可、复核完一个节点后，在 data/nodes.json 里填上，并把下面的数字改成填了的个数。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const createEngine = require('../src/engine');
const NODES = require('../data/nodes.json');

const FILLED = 0; // 已经填了 reviewedBy 的节点数（现在没有）

test('复核标记：填了的每一项都完整、对得上；现在一个都没填', () => {
  const e = createEngine({ now: new Date().toISOString() });
  const handoff = fs.readFileSync(path.join(__dirname, '..', 'docs', 'handoff', 'gyoseishoshi.md'), 'utf8');
  const filled = NODES.filter((n) => n.reviewedBy);
  for (const n of filled) {
    const rb = n.reviewedBy, view = e.NODES.find((x) => x.id === n.id);
    assert.deepEqual(Object.keys(rb).sort(), ['on', 'ref', 'rowsHash', 'who'], n.id);
    assert.equal(rb.who, e.reviewerOf(view), n.id + '：复核的人和节点的领域要对得上');
    assert.ok(e.isDate(rb.on) && rb.on <= e.iso(e.today()), n.id + '：日期不晚于今天');
    const m = /^gyoseishoshi\.md (Q\d+)$/.exec(rb.ref);
    assert.ok(m, n.id + '：ref 写成 gyoseishoshi.md Q数字');
    assert.ok(new RegExp('###? ?' + m[1] + '[^\\d][\\s\\S]*?回答', 'm').test(handoff), n.id + '：' + m[1] + ' 要已经答复');
    assert.equal(rb.rowsHash, e.rowsHash(n.rows), n.id + '：要点改过了，要重新复核后再更新 rowsHash');
    assert.equal(e.reviewOf(view).state, 'done');
  }
  assert.equal(filled.length, FILLED, '现在还没有经许可的复核；填了以后改 FILLED');
});

test('复核标记只在第5关要求；标记不链接到服务商名单（不带服务商的名字和编号）', () => {
  const e = createEngine({ now: '2026-11-27' });
  for (const n of e.NODES) {
    const r = e.reviewOf(n);
    if (n.s === 5) assert.equal(r.state, 'pending', n.id); else assert.equal(r, null, n.id);
    if (r) assert.deepEqual(Object.keys(r).sort(), r.state === 'pending' ? ['explain', 'on', 'state', 'text', 'who'] : ['on', 'state', 'text', 'who']);
  }
});
