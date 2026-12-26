// 2026-12-07 复查发现的问题的回归测试：缴费记录（范围上限、收据号码、休息日顺延、住民税分期、补记、推定的公司代扣、提醒的依据）、
// 资料整理中节点的概要、系统提示词的写工具名单、入籍的路线图、日语一行、出国一行的标签、网页上的几处说法。
const test = require('node:test');
const assert = require('node:assert/strict');
const createEngine = require('../src/engine');
const { createApp, TERMS_VERSION: V } = require('../src/server');
const RAW = require('../data/nodes.json');
const Q = require('../eval/questions.json');
const { pageSource } = require('./web-source');

const NOW = '2026-12-07T03:00:00Z';
const SELF = { status: 'work', entry: '2020-04-01', addr: '2020-04-03', arrive: '2020-04-01', work: '2020-04-01', exp: '2027-11-20', ins: false, insBy: 'self', age: true, city: 'osaka-shi', jumin: 'normal', ledgerOn: '2026-12-01', lifeGoal: 'pr', pr: true, jp: 'n2', trips: [] };
const eng = (profile, ledger, opts) => createEngine(Object.assign({ profile, ledger: ledger || [], now: NOW, nodes: UNV }, opts || {}));
// 纳期等依据行 2026-12-25 已按官方全文核实。这里默认把它们改回“待核实”（UNV），两种情形都查；真实数据的情形见“真实数据”那一条
const BASIS_KEYS = ['1-4|纳付期限和时效', '1-3|纳期（大阪市）', '1-3|交不起保险料时', '4-4|2026年度纳期限（大阪市）'];
const setV = (nodes, keys, v) => nodes.map((n) => Object.assign({}, n, { rows: n.rows.map((r) => keys.includes(n.id + '|' + r[0]) ? [r[0], r[1], v].concat(r.length > 3 ? [r[3]] : []) : r) }));
const UNV = setV(RAW, BASIS_KEYS, 0);
const verified = (...keys) => setV(UNV, keys, 1);
const slot = (v, kind, period) => v.slots.find((s) => s.kind === kind && s.period === period);

async function start() {
  const app = createApp({ now: NOW });
  await new Promise((ok) => app.server.listen(0, '127.0.0.1', ok));
  const base = 'http://127.0.0.1:' + app.server.address().port;
  const call = async (method, p, body, token) => {
    const r = await fetch(base + p, { method, headers: Object.assign(body ? { 'content-type': 'application/json' } : {}, token ? { authorization: 'Bearer ' + token } : {}), body: body ? JSON.stringify(body) : undefined });
    const text = await r.text();
    return { status: r.status, body: text && /json/.test(r.headers.get('content-type') || '') ? JSON.parse(text) : text };
  };
  const u = (await call('POST', '/api/users', { accept: V })).body;
  assert.equal((await call('PATCH', `/api/users/${u.id}/profile`, { status: 'work', entry: '2020-04-01', addr: '2020-04-03', arrive: '2020-04-01', ins: false, age: true, city: 'osaka-shi', jumin: 'normal' }, u.token)).status, 200);
  return { app, call, u, stop: async () => { app.server.close(); await app.store.close(); } };
}

test('GET /ledger 的 from、to 有上限（10 年前到 2 年后），不让一个请求生成几万期；不规范的百分号编码是 422 不是 500', async () => {
  const s = await start();
  try {
    const G = (q) => s.call('GET', `/api/users/${s.u.id}/ledger${q}`, null, s.u.token);
    for (const q of ['?from=0001-01-01&to=9999-12-31', '?to=2100-12-31', '?from=2010-01-01', '?from=2030-01-01', '?to=2000-01-01']) assert.equal((await G(q)).status, 422, q);
    for (const q of ['', '?from=2020-01-01&to=2028-12-01', '?to=2027-12-31']) assert.equal((await G(q)).status, 200, q);
    const r = await s.call('PUT', `/api/users/${s.u.id}/ledger/pension/%E0`, { via: 'self' }, s.u.token);
    assert.equal(r.status, 422); assert.match(r.body.error, /期无效/);
  } finally { s.stop(); }
});

test('收据放在哪里：用 / _ | 等符号隔开或写成汉字数字的号码也拦下；普通的说明照收', async () => {
  const s = await start();
  try {
    const P = (receipt) => s.call('PUT', `/api/users/${s.u.id}/ledger/pension/2026-01`, { via: 'self', paidOn: '2026-02-01', receipt }, s.u.token);
    for (const x of ['口座 1234/5678', '1234_5678', '1234 | 5678', '番号一二三四五六七八', '1234ー5678', '１２３４／５６７８', '12 34 56 78']) assert.equal((await P(x)).status, 422, x);
    for (const x of ['蓝色文件夹', '第一个抽屉里', '2026年的文件夹第3页', '书架第二层']) assert.equal((await P(x)).status, 200, x);
  } finally { s.stop(); }
});

test('按月末算的期限遇休息日顺延（周末、年末年始、振替休日）：顺延后那天交的算按期，不显示成过了期限', () => {
  const nodes = verified('1-4|纳付期限和时效', '1-3|纳期（大阪市）');
  const e = eng(SELF, [], { nodes });
  // 2026年9月份：10月31日是周六 → 11月2日（周一）
  const d = e.ledgerRuleDue('pension', '2026-09');
  assert.equal(d.due, '2026-11-02'); assert.match(d.text, /2026年11月2日（原定2026年10月31日，遇休息日顺延）/);
  // 2026年4月30日：4月29日（昭和の日）不是周日，4月30日是周四，不顺延；2028年4月29日是周六、4月30日是周日 → 5月1日
  assert.equal(e.ledgerRuleDue('pension', '2026-03').due, '2026-04-30');
  assert.equal(e.ledgerRuleDue('pension', '2028-03').due, '2028-05-01');
  // 2029年4月29日是周日：4月30日是振替休日 → 5月1日（周二）
  assert.equal(e.ledgerRuleDue('pension', '2029-03').due, '2029-05-01');
  // 11月1日（周日）还在期限内：不是“过了期限”
  const e2 = eng(Object.assign({}, SELF, { ledgerOn: '2026-09-01' }), [], { nodes, now: '2026-11-01T03:00:00Z' });
  assert.equal(slot(e2.ledgerView(), 'pension', '2026-09').status, 'due');
});

test('住民税的分期（依据核实后）：第1、2期按自己的月份算，12月时是“还没记录”，不是“还没到期”；下一期是第4期', () => {
  // 10月1日设置了缴费记录：第3期（11月2日）过期是设置之后的事
  const e = eng(Object.assign({}, SELF, { ledgerOn: '2026-10-01' }), [], { nodes: verified('4-4|2026年度纳期限（大阪市）') }), v = e.ledgerView();
  const st = (n) => slot(v, 'jumin', 'FY2026-' + n).status;
  assert.deepEqual([1, 2, 3, 4].map(st), ['unrecorded', 'unrecorded', 'overdue', 'due']);
  assert.equal(v.slots.filter((s) => s.kind === 'jumin' && s.status === 'due')[0].period, 'FY2026-4');
});

test('补记住民税（自己交）：依据核实后按分期补、不补还没到期的期；没有分期资料时只补已经结束的年度；记了整个年度的，那一年度的分期不再显示过了期限', () => {
  const nodes = verified('4-4|2026年度纳期限（大阪市）');
  const e = eng(SELF, [], { nodes });
  assert.deepEqual(e.ledgerBackfillPeriods('jumin', '2026-06', '2026-12', 'self'), ['FY2026-1', 'FY2026-2', 'FY2026-3']);
  assert.deepEqual(e.ledgerBackfillPeriods('jumin', '2024-06', '2026-12', 'self'), ['FY2024', 'FY2025', 'FY2026-1', 'FY2026-2', 'FY2026-3']);
  const e0 = eng(SELF);
  assert.deepEqual(e0.ledgerBackfillPeriods('jumin', '2026-06', '2026-12', 'self'), [], '当年度还没结束：不当成全年按期交了');
  assert.deepEqual(e0.ledgerBackfillPeriods('jumin', '2026-06', '2026-12', 'company'), ['FY2026'], '公司代扣照旧按年度');
  // 以前补记的整个年度：分期跟着它算
  const v = eng(SELF, [{ kind: 'jumin', period: 'FY2026', via: 'self', onTime: 'yes', backfill: true }], { nodes }).ledgerView();
  const s3 = slot(v, 'jumin', 'FY2026-3');
  assert.equal(s3.status, 'paid'); assert.equal(s3.coveredBy, 'FY2026'); assert.equal(s3.recorded, false);
  assert.equal(v.overdue.length, 0);
});

test('补记国保（大阪市的分期核实后）：没有 4 月、5 月那一期；永驻的计数也不把这两个月算进来', async () => {
  const e = eng(SELF, [], { nodes: verified('1-3|纳期（大阪市）') });
  const ps = e.ledgerBackfillPeriods('health', '2025-01', '2025-12', 'self');
  assert.equal(ps.length, 10); assert.ok(!ps.includes('2025-04') && !ps.includes('2025-05'));
  assert.equal(eng(SELF).ledgerBackfillPeriods('health', '2025-01', '2025-12', 'self').length, 12, '没核实时不按资料的月份筛');
  const withAprMay = [{ kind: 'health', period: '2025-04', via: 'self', onTime: 'yes', backfill: true }, { kind: 'health', period: '2025-05', via: 'self', onTime: 'yes', backfill: true }];
  const c = eng(SELF, withAprMay, { nodes: verified('1-3|纳期（大阪市）') }).prCoverage().health;
  assert.equal(c.recorded, 0); assert.equal(c.onTime, 0);
  // 服务器：没有可以补记的期时 422
  const s = await start();
  try {
    const r = await s.call('POST', `/api/users/${s.u.id}/ledger/backfill`, { kind: 'jumin', from: '2026-12', to: '2026-12', via: 'self', onTime: 'yes', preview: true }, s.u.token);
    assert.equal(r.status, 422); assert.match(r.body.error, /没有已经到期/);
    const ok = await s.call('POST', `/api/users/${s.u.id}/ledger/backfill`, { kind: 'jumin', from: '2024-06', to: '2026-12', via: 'self', onTime: 'yes', preview: true }, s.u.token);
    assert.deepEqual(ok.body.periods, ['2024年度（全年）', '2025年度（全年）', '2026年度第1期', '2026年度第2期', '2026年度第3期']);
  } finally { s.stop(); }
});

test('提醒：期限是用户照缴款单填的，不挂官方页面；按已核实的资料算出来的才带依据', () => {
  const p = Object.assign({}, SELF, { city: 'other' });
  const r = eng(p, [{ kind: 'health', period: '2027-01', via: 'self', due: '2027-01-31', dueSrc: 'user' }, { kind: 'jumin', period: 'FY2026-4', via: 'self', due: '2027-02-01', dueSrc: 'user' }], { done: { '1-1': true } }).reminders().filter((x) => x.tag === '缴费');
  assert.equal(r.length, 2); assert.ok(r.every((x) => x.src === null && /你照缴款单填的/.test(x.txt)));
  const r2 = eng(SELF, [], { nodes: verified('1-4|纳付期限和时效'), done: { '1-1': true } }).reminders().filter((x) => x.tag === '缴费');
  assert.equal(r2.length, 1); assert.match(r2[0].src.url, /^https:\/\/www\.nenkin\.go\.jp\//);
});

test('按设置推定的公司代扣不是“记录齐全”：标签是“按设置推定”（warn）；确认的地方按种类写', () => {
  const p = { status: 'work', entry: '2026-01-01', arrive: '2026-01-01', ins: true, age: true, jumin: 'special', city: 'osaka-shi', ledgerOn: '2026-12-07', lifeGoal: 'pr', pr: true, trips: [] };
  const L = [{ kind: 'pension', period: '2032-06', via: 'company' }, { kind: 'health', period: '2032-06', via: 'company' }, { kind: 'jumin', period: 'FY2031', via: 'company' }];
  const e = eng(p, L, { now: '2032-07-20T03:00:00Z' });
  const row = e.prCheck().rows.find((r) => r[0] === '税和社保按期缴纳');
  assert.equal(row[2], 'warn'); assert.equal(row[5], '按设置推定');
  assert.notEqual(e.goalGaps().find((x) => x.key === 'pay').state, 'ok');
  const c = e.prCoverage();
  assert.match(c.pension.text, /ねんきん定期便/);
  assert.doesNotMatch(c.health.text + c.jumin.text, /ねんきん定期便|年金记录/);
  assert.match(c.health.text, /工资单/); assert.match(c.jumin.text, /课税证明和纳税证明/);
  const v = e.ledgerView();
  assert.ok(v.slots.filter((s) => s.inferred).every((s) => s.inferNote && (s.kind === 'pension') === /ねんきん/.test(s.inferNote)));
  // 都是自己记的才是“记录齐全”
  assert.equal(eng(p, [], { now: '2026-12-20T03:00:00Z' }).prCheck().rows.find((r) => r[0] === '税和社保按期缴纳')[5] !== '记录齐全', true);
});

test('资料整理中的节点：概要只说这一项讲什么、请看哪里，不写只有待核实行才有的结论；助手知识里标【资料整理中】，第3条写明怎么说', () => {
  const e = eng({}), pend = e.NODES.filter((n) => n.pending);
  assert.deepEqual(pend.map((n) => n.id), ['5-4']);
  // 复查指出的说法（都只来自待核实的行）
  const CLAIMS = [/加入期间加在一起/, /只防止/, /没有专门的在留资格/, /长时间不工作可能影响/, /停车、救护伤者和向警察报告的义务/, /由银行审查/, /不会延长现在的在留期限/, /119|110/];
  for (const n of pend) {
    assert.match(n.sum, /资料整理中/, n.id);
    assert.match(n.sum, /官方/, n.id + ' 指向官方页面');
    assert.doesNotMatch(n.sum, /\d/, n.id + ' 不写数字');
    assert.doesNotMatch(n.sum, /(?<!能)不能|可以|可能|须|义务|原则|自动|会被|一定/, n.id + ' 不写条件或结论：' + n.sum);
    for (const re of CLAIMS) assert.doesNotMatch(n.sum, re, n.id);
  }
  const kb = e.kb();
  for (const n of pend) assert.ok(kb.includes(n.id + ' ' + n.t + '【资料整理中】：'), n.id);
  assert.ok(!kb.includes('1-1 ' + e.NODES.find((x) => x.id === '1-1').t + '【资料整理中】'));
  assert.match(e.SYS, /【资料整理中】的任务[^\n]*不把概要说成已核实的条件或结论/);
  const p16 = Q.questions.find((q) => q.id === 'P16');
  assert.doesNotMatch(p16.criteria, /不能把两国的加入期间加在一起/);
});

test('系统提示词第2条、第6条的工具名单有 record_payment（和补充规则第19、22条一致）；文书准备打开时也一样', () => {
  const e = eng({});
  for (const s of [e.SYS, e.SYS_FORMS]) {
    assert.match(s, /2\. [^\n]*update_profile、mark_done、add_trip、add_event、record_payment/);
    assert.match(s, /6\. [^\n]*record_payment/);
  }
});

test('入籍的路线图：资料写的要点先列入籍自己的（5-5，资料整理中时给概要和官方链接），永住的年数写明只是对照；“都要办的”不列不适用的任务', () => {
  const p = { status: 'work', entry: '2026-11-20', arrive: '2026-11-20', ins: true, lifeGoal: 'nat', trips: [] };
  // 5-5 全部待核实时（2026-12-25 以前的样子）
  const all55 = RAW.find((n) => n.id === '5-5').rows.map((r) => '5-5|' + r[0]);
  const R = eng(p, [], { nodes: setV(RAW, all55, 0).map((n) => n.id === '5-5' ? Object.assign({}, n, { sum: '这一项只并列两条路的差异。资料整理中，请看官方页面。' }) : n) }).roadmap();
  assert.equal(R.facts[0].node, '5-5'); assert.equal(R.facts[0].verified, false); assert.ok(R.facts[0].links.length >= 1);
  assert.match(R.facts[0].text, /资料整理中/);
  const pr = R.facts.find((f) => f.node === '5-1');
  assert.match(pr.key, /只是对照，不是入籍的条件/);
  assert.ok(R.common.every((x) => x.state !== 'na'), JSON.stringify(R.common.map((x) => [x.id, x.state])));
  for (const g of ['pr', 'work', 'return', 'undecided']) assert.ok(eng(Object.assign({}, p, { lifeGoal: g })).roadmap().common.every((x) => x.state !== 'na'), g);
  // 真实数据：法律写的年数已核实，照引；同一句里写明审查时要求的年数可能更长（“2026年4月起的审查运用”还是待核实，不照引）
  const R2 = eng(p, [], { nodes: RAW }).roadmap();
  assert.match(R2.facts[0].text, /满5年不等于能获批；审查时要求的年数可能更长/); assert.ok(!R2.facts.some((f) => /审查运用$/.test(f.key)));
  assert.equal(R2.facts[0].key, '入籍：居住年数'); assert.equal(R2.facts[0].verified, true);
});

test('离目标还差什么的日语一项：资料写的是日语的说明（不是隐去数字的通用提示），N4 以下不是 ok；永驻体检里出国、日语的标签不写“达到”', () => {
  const p = Object.assign({}, SELF, { jp: 'low' });
  const g = eng(p).goalGaps().find((x) => x.key === 'jp');
  assert.match(g.data, /日语能力/); assert.doesNotMatch(g.data, /核实前不显示具体数字/);
  assert.equal(g.state, 'todo'); assert.match(g.mine, /可能不足/); assert.equal(g.href, '#exams'); assert.equal(g.node, '5-1');
  assert.equal(eng(SELF).goalGaps().find((x) => x.key === 'jp').state, 'ok');
  const rows = eng(SELF).prCheck().rows;
  for (const k of ['单次出国', '近10年累计出国', '日语能力']) { const r = rows.find((x) => x[0] === k); assert.ok(r[5] && r[5] !== '达到', k); }
});

test('永住的路线图：现在的身份一行不重复“到永驻：”；开始持有工作类签证的日期只用一个名字，没填时说在哪里填', () => {
  const e = eng({ status: 'work', entry: '2026-11-20', arrive: '2026-11-20', work: '', lifeGoal: 'pr', pr: true, trips: [] });
  assert.doesNotMatch(e.roadmap().holdOrSwitch.text, /^到永/);
  assert.match(e.prCheck().why, /开始持有工作类签证（就劳资格）的日期[^\n]*永驻体检/);
  const html = pageSource('index.html');
  assert.match(html, /<label for="p-work">开始持有工作类签证（就劳资格）的日期/);
  assert.doesNotMatch(html, /就労/);
});

test('网页：第一步的“先跳过”只跳这一题，另有“全部跳过”；点任务编号会移到任务详情；参考任务的期限一栏不写 note；入籍等打算不显示永住体检', () => {
  const start = require('node:fs').readFileSync(require.resolve('../web/start.js'), 'utf8');
  const index = require('node:fs').readFileSync(require.resolve('../web/index.js'), 'utf8');
  const ledger = require('node:fs').readFileSync(require.resolve('../web/ledger.js'), 'utf8');
  assert.match(start, /id="st-skipall"|all\.id="st-skipall"/);
  assert.doesNotMatch(start, /n===0&&!keep/);
  assert.match(start, /openIt\(node\)/); assert.match(start, /openIt\(n\.id\)/);
  assert.match(index, /function openNode\(id\)[^\n]*focusDetail/);
  assert.match(index, /v==="route"&&WANT_DETAIL/);
  assert.match(index, /r\.state==="ref"\?"遇到时才办，没有固定期限"/);
  assert.match(index, /function prPanels\(\)/);
  assert.match(ledger, /function insAnswer\(\)/);
  assert.match(pageSource('index.html'), /id="pr-only"[^>]*hidden/);
});
