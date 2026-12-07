// 文书准备（FORMS_ENABLED）：接口、助手的两个写工具、发给行政书士、工作台的核对和确认、删除账号。模型用假的注入。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { createApp } = require('../src/server');
const { createStore } = require('../src/store');
const forms = require('../src/forms');

const V = '2026-11-27';
const WIDE = [{ max: 100000, windowMs: 3600000 }];
async function start(opts) {
  const app = createApp(Object.assign({ now: '2026-12-07', adminToken: 'adm', allowDirectProvider: true, forms: true, allowDirectConfirm: true, writeLimits: { inqUser: WIDE, inqPair: WIDE, inqIp: WIDE } }, opts));
  await new Promise((ok) => app.server.listen(0, '127.0.0.1', ok));
  const base = 'http://127.0.0.1:' + app.server.address().port;
  const call = async (method, p, body, token) => {
    const r = await fetch(base + p, { method, headers: Object.assign(body ? { 'content-type': 'application/json' } : {}, token ? { authorization: 'Bearer ' + token } : {}), body: body ? JSON.stringify(body) : undefined });
    const text = await r.text();
    return { status: r.status, body: text ? JSON.parse(text) : null, raw: text };
  };
  const newUser = async () => (await call('POST', '/api/users', { accept: V })).body;
  const newProvider = async (name, category) => (await call('POST', '/api/admin/providers', { name, category: category || 'gyosei', licenseNo: category && category !== 'gyosei' ? undefined : '第12345678号', licenseBody: '大阪府行政書士会' }, 'adm')).body;
  return { app, call, newUser, newProvider, stop: () => { app.server.close(); app.store.close(); } };
}
const say = (text) => ({ stop_reason: 'end_turn', content: [{ type: 'text', text }] });
const use = (id, name, input) => ({ stop_reason: 'tool_use', content: [{ type: 'tool_use', id, name, input }] });
const S1 = '私は大阪の会社でソフトウェア開発の仕事を3年間続けています。';
const S2 = '今後も同じ会社で開発の仕事を続ける予定です。';
const FACTS = [{ text: '在大阪的公司做软件开发 3 年', from: 'chat' }, { text: '打算继续在同一家公司工作', from: 'chat' }];
const opt = (ja, zh, relies, approach) => ({ approach: approach || '突出工作的连续性', strengths: '事实清楚', risks: '没有写收入', points: ['工作连续'], sentences: [{ ja, zh, relies }] });
const FIRST = { formId: 'zairyu-renewal', field: 'reason', facts: FACTS, gaps: ['年收入'], option: opt(S1, '我在大阪的公司做软件开发已经3年。', [0]) };
const SECOND = { formId: 'zairyu-renewal', field: 'reason', option: opt(S2, '今后也打算在同一家公司继续做开发。', [1], '突出今后的计划') };

test('文书准备默认关着：接口 404，助手看不到工具，发咨询不收 formDraftId', async () => {
  const seen = [];
  const s = await start({ forms: undefined, llm: async (b) => { seen.push(b); return say('【A】好的。'); } });
  try {
    const u = await s.newUser(), p = await s.newProvider('关着测试事务所');
    assert.equal((await s.call('GET', '/api/forms')).status, 404);
    assert.equal((await s.call('GET', '/api/forms/zairyu-renewal')).status, 404);
    assert.equal((await s.call('GET', `/api/users/${u.id}/form-drafts`, null, u.token)).status, 404);
    assert.equal((await s.call('POST', `/api/users/${u.id}/form-drafts`, { formId: 'zairyu-renewal' }, u.token)).status, 404);
    const r = await s.call('POST', `/api/users/${u.id}/inquiries`, { consent: true, category: 'gyosei', summary: '想请行政书士看看材料。', providerIds: [p.id], formDraftId: 'x', formDraftVersion: 0 }, u.token);
    assert.equal(r.status, 422);
    assert.equal((await s.call('POST', `/api/users/${u.id}/chat/confirm`, { tool: 'save_form_drafts', input: { pendingId: 'x' } }, u.token)).status, 422);
    const c = await s.call('POST', `/api/users/${u.id}/chat`, { message: '你好' }, u.token);
    assert.equal(c.status, 200); assert.equal(c.body.formDraft, undefined);
    assert.ok(!seen[0].tools.some((t) => t.name === 'list_forms' || t.name === 'save_form_drafts'));
    assert.ok(!('formDraftId' in seen[0].tools.find((t) => t.name === 'create_inquiry').input_schema.properties));
    assert.match(seen[0].system, /D 官方文书制作/); assert.doesNotMatch(seen[0].system, /save_form_drafts/);
  } finally { s.stop(); }
});

test('文书准备：表格、新建（预填我的情况）、按版本修改、敏感栏和要配慮的内容不收、删除', async () => {
  const s = await start();
  try {
    const u = await s.newUser();
    const list = await s.call('GET', '/api/forms');
    assert.equal(list.status, 200); assert.equal(list.body.forms.length, 4); assert.equal(list.body.sheetLabel, forms.SHEET_LABEL);
    const f = await s.call('GET', '/api/forms/zairyu-renewal');
    assert.equal(f.body.paperText, forms.PAPER_TEXT); assert.ok(f.body.fields.some((x) => x.type === 'judgment' && x.ask.length));
    assert.equal((await s.call('GET', '/api/forms/nope')).status, 404);
    await s.call('PATCH', `/api/users/${u.id}/profile`, { status: 'work', exp: '2027-03-01' }, u.token);
    const c = await s.call('POST', `/api/users/${u.id}/form-drafts`, { formId: 'zairyu-renewal' }, u.token);
    assert.equal(c.status, 201);
    const d = c.body;
    assert.deepEqual(d.values.current_status, { v: '技術・人文知識・国際業務', src: 'profile', status: 'profile_unconfirmed' });
    assert.deepEqual(d.values.passport_no, { status: 'paper' }); assert.deepEqual(d.values.reason, { status: 'pro' });
    assert.match(d.sheet, /^这是你的基础资料整理，不是可以直接递交的申请书/);
    assert.equal((await s.call('POST', `/api/users/${u.id}/form-drafts`, { formId: 'nope' }, u.token)).status, 422);
    const P = (body) => s.call('PATCH', `/api/users/${u.id}/form-drafts/${d.id}`, body, u.token);
    assert.equal((await P({ values: { name: { value: '王小明' } } })).status, 422, '没有 version');
    const ok = await P({ version: 0, values: { name: { value: 'WANG XIAOMING' }, current_status: { confirm: true }, phone: { blank: true, reason: '刚换号码' } } });
    assert.equal(ok.status, 200, ok.raw); assert.equal(ok.body.version, 1);
    assert.equal(ok.body.values.current_status.status, 'provided'); assert.equal(ok.body.values.phone.status, 'blank');
    const stale = await P({ version: 0, values: { name: { value: 'X' } } });
    assert.equal(stale.status, 409); assert.equal(stale.body.error, '另一台设备改过，已读回最新内容，请再改一次'); assert.equal(stale.body.current.version, 1);
    assert.equal((await P({ version: 1, values: { passport_no: { value: 'TK1234567' } } })).status, 422, '敏感栏不收');
    assert.equal((await P({ version: 1, values: { reason: { value: '工作' } } })).status, 422, '判断栏不能直接填');
    const care = await P({ version: 1, values: { work_history: { value: '2023年住院三个月后复职' } } });
    assert.equal(care.status, 422); assert.match(care.body.error, /健康、犯罪/);
    assert.equal((await P({ version: 1, values: { name: { value: 'AB12345678CD' } } })).status, 422, '在留卡号的形状也不收');
    const asks = await P({ version: 1, asks: { reason: ['继续在现在的公司做开发'] } });
    assert.equal(asks.status, 200); assert.equal(asks.body.asks.reason[0], '继续在现在的公司做开发');
    // 列表不带内容；别人读不到；删除
    const l = (await s.call('GET', `/api/users/${u.id}/form-drafts`, null, u.token)).body;
    assert.equal(l.length, 1); assert.equal(l[0].ja, forms.formOf('zairyu-renewal').ja); assert.equal(l[0].vals, undefined);
    const other = await s.newUser();
    assert.equal((await s.call('GET', `/api/users/${other.id}/form-drafts/${d.id}`, null, other.token)).status, 404);
    assert.equal((await s.call('DELETE', `/api/users/${u.id}/form-drafts/${d.id}`, null, u.token)).status, 204);
    assert.equal((await s.call('GET', `/api/users/${u.id}/form-drafts/${d.id}`, null, u.token)).status, 404);
    // 留痕不写表格名和内容
    const logs = s.app.store.auditRows().filter((x) => x.action.startsWith('form.'));
    assert.ok(logs.every((x) => x.userId === u.id), '文书准备的留痕记着账号（删除账号时一起清）');
    assert.ok(logs.some((x) => x.action === 'form.draft.create'));
    for (const x of logs) assert.doesNotMatch(String(x.detail), /zairyu|WANG|在留|公司/);
  } finally { s.stop(); }
});

test('助手写稿：每次一个写法，存进草稿；回答里贴了全文就换成固定文字；历史里只留编号', async () => {
  let n = 0; const seen = [];
  const llm = async (b) => { seen.push(JSON.parse(JSON.stringify(b))); n++;
    if (n === 1) return use('t1', 'save_form_drafts', FIRST);
    if (n === 2) return use('t2', 'save_form_drafts', SECOND);
    if (n === 3) return say('【D】我写了两个写法。第一个：' + S1);
    return say('【D】好的。'); };
  const s = await start({ llm });
  try {
    const u = await s.newUser();
    const r = await s.call('POST', `/api/users/${u.id}/chat`, { message: '帮我写更新的理由' }, u.token);
    assert.equal(r.status, 200, r.raw);
    assert.ok(seen[0].tools.some((t) => t.name === 'save_form_drafts')); assert.match(seen[0].system, /文书准备/);
    assert.equal(r.body.hidden, true); assert.equal(r.body.text, forms.DRAFT_HIDDEN_TEXT); assert.equal(r.body.category, 'D');
    assert.deepEqual(r.body.toolCalls.map((t) => t.name), ['save_form_drafts', 'save_form_drafts']);
    assert.ok(r.body.toolCalls.every((t) => t.hidden));
    assert.equal(r.body.formDraft.formId, 'zairyu-renewal');
    assert.ok(!r.raw.includes('ソフトウェア'), '回答里没有稿的句子');
    const stored = JSON.stringify(s.app.store.getChat(u.id));
    assert.ok(!stored.includes('ソフトウェア'), '历史里不留稿的全文'); assert.match(stored, /"stored":true/);
    const v = (await s.call('GET', `/api/users/${u.id}/form-drafts/${r.body.formDraft.draftId}`, null, u.token)).body;
    assert.equal(v.judgment.reason.options.length, 2); assert.equal(v.policy, 'after_confirm');
    assert.equal(v.judgment.reason.options[0].ja, undefined, '确认之前不给全文');
    assert.deepEqual(v.judgment.reason.options[0].numbersUsed, ['3']);
    assert.deepEqual(v.judgment.reason.options[0].factsUsed, [{ n: 1, facts: ['在大阪的公司做软件开发 3 年'] }]);
    // 下一轮：历史里的工具调用是压缩过的
    await s.call('POST', `/api/users/${u.id}/chat`, { message: '谢谢' }, u.token);
    assert.ok(!JSON.stringify(seen[seen.length - 1].messages).includes('ソフトウェア'));
    // 页面上选一个写法、勾事实；意见里写了健康的事不收
    const P = (body) => s.call('PATCH', `/api/users/${u.id}/form-drafts/${v.id}`, body, u.token);
    assert.equal((await P({ version: v.version, picks: { reason: { pick: 2, comment: '我生病住院过' } } })).status, 422);
    const pk = await P({ version: v.version, picks: { reason: { pick: 2, comment: '更喜欢第二个' } }, factsOk: { reason: [0, 1] } });
    assert.equal(pk.status, 200, pk.raw); assert.equal(pk.body.judgment.reason.pick, 2); assert.ok(pk.body.judgment.reason.facts.every((x) => x.ok));
  } finally { s.stop(); }
});

test('助手写稿：数字不在事实里、获批承诺、要配慮的事实都被拒绝', async () => {
  const bad = [
    Object.assign({}, FIRST, { option: opt('私は大阪の会社で5年間働いています。', '我在大阪的公司工作了5年。', [0]) }),
    Object.assign({}, FIRST, { option: opt('この申請は必ず許可されると考えます。', '这次一定能批。', [0]) }),
    Object.assign({}, FIRST, { facts: [{ text: '去年住院两个月', from: 'chat' }] }),
    Object.assign({}, FIRST, { field: 'passport_no' })
  ];
  let i = 0;
  const llm = async (b) => { const last = b.messages[b.messages.length - 1];
    if (typeof last.content === 'string') return use('b' + i, 'save_form_drafts', bad[i]);
    const res = last.content.find((x) => x.type === 'tool_result'); assert.equal(res.is_error, true, res.content); i++; return say('【D】好。'); };
  const s = await start({ llm });
  try {
    const u = await s.newUser();
    for (let k = 0; k < bad.length; k++) { const r = await s.call('POST', `/api/users/${u.id}/chat`, { message: '写稿' + k }, u.token); assert.equal(r.status, 200); assert.equal(r.body.toolCalls[0].ok, false); }
    assert.equal(i, bad.length);
    assert.equal(s.app.store.countFormDrafts(u.id), 0, '一个都没存上，也没建草稿');
  } finally { s.stop(); }
});

test('对话里出现过服务商资料之后：稿存在服务器上，网页只拿到编号；只能按编号确认，确认一次', async () => {
  let n = 0, pid;
  const llm = async () => { n++;
    if (n === 1) return use('s1', 'suggest_providers', { category: 'gyosei' });
    if (n === 2) return use('s2', 'save_form_drafts', FIRST);
    return say('【D】请在页面上确认。'); };
  const s = await start({ llm });
  try {
    const u = await s.newUser(); pid = (await s.newProvider('名单里的事务所')).id; assert.ok(pid);
    const r = await s.call('POST', `/api/users/${u.id}/chat`, { message: '找行政书士，再帮我写理由' }, u.token);
    assert.equal(r.status, 200, r.raw);
    assert.equal(r.body.pending.length, 1);
    const pd = r.body.pending[0];
    assert.equal(pd.tool, 'save_form_drafts'); assert.deepEqual(Object.keys(pd.input), ['pendingId']);
    assert.ok(!r.raw.includes('ソフトウェア') && !r.raw.includes('软件开发已经'), '响应里没有稿的句子');
    const C = (input) => s.call('POST', `/api/users/${u.id}/chat/confirm`, { tool: 'save_form_drafts', input }, u.token);
    assert.equal((await C(FIRST)).status, 422, '不能从页面直接送一份稿进来');
    assert.equal((await C({ pendingId: pd.input.pendingId, field: 'reason' })).status, 422);
    const ok = await C(pd.input);
    assert.equal(ok.status, 200, ok.raw); assert.match(ok.body.text, /更新の理由|理由/);
    assert.equal((await C(pd.input)).status, 422, '同一份只能确认一次');
    const other = await s.newUser();
    assert.equal((await s.call('POST', `/api/users/${other.id}/chat/confirm`, { tool: 'save_form_drafts', input: pd.input }, other.token)).status, 422);
    const d = s.app.store.latestFormDraft(u.id, 'zairyu-renewal');
    assert.equal(d.judgment.reason.options.length, 1);
  } finally { s.stop(); }
});

// 直接在库里准备一份写了两个写法的草稿
function seedDraft(store, uid, profile) {
  const form = forms.formOf('zairyu-renewal');
  const d = store.createFormDraft(uid, form.id, form.checkedOn, forms.prefillValues(form, profile || {}, '2026-12-07T00:00:00Z'));
  let j = forms.applyDraft(form, {}, d.vals, FIRST, 'x');
  j = forms.applyDraft(form, { reason: j }, d.vals, SECOND, 'x');
  return store.updateFormDraft(uid, d.id, { judgment: { reason: j } }, d.version);
}

test('交给行政书士：版本、写完、类别、最多三家、同一家不重复；工作台核对、声明后确认、撤销', async () => {
  const s = await start();
  try {
    const u = await s.newUser();
    const ps = []; for (const k of [1, 2, 3, 4]) ps.push(await s.newProvider('确认测试事务所' + k));
    const tax = await s.newProvider('税理士事务所', 'zeirishi');
    const d = seedDraft(s.app.store, u.id);
    const send = (over) => s.call('POST', `/api/users/${u.id}/inquiries`, Object.assign({ consent: true, category: 'gyosei', providerIds: [ps[0].id], formDraftId: d.id, formDraftVersion: d.version }, over), u.token);
    assert.equal((await send({ formDraftVersion: d.version - 1 })).body.error, '发送之前文书准备又改过，请重新核对');
    assert.equal((await send({ category: 'zeirishi', providerIds: [tax.id] })).status, 422);
    assert.equal((await send({ formDraftId: 'nope' })).status, 404);
    // 只有一个写法的栏：不能发
    const one = s.app.store.createFormDraft(u.id, 'zairyu-renewal', '2026-12-07', {});
    const j1 = forms.applyDraft(forms.formOf('zairyu-renewal'), {}, {}, FIRST, 'x');
    const one2 = s.app.store.updateFormDraft(u.id, one.id, { judgment: { reason: j1 } }, 0);
    const inc = await send({ formDraftId: one2.id, formDraftVersion: one2.version });
    assert.equal(inc.status, 422); assert.match(inc.body.error, /^写法还没写完/);
    const r = await send();
    assert.equal(r.status, 201, JSON.stringify(r.body));
    assert.equal((await send()).status, 409, '同一家没结束的不重复发');
    assert.equal((await send({ providerIds: [ps[1].id, ps[2].id, ps[3].id] })).status, 422, '同一份合计最多三家');
    const mine = (await s.call('GET', `/api/users/${u.id}/inquiries`, null, u.token)).body;
    assert.match(mine[0].summary, /^文书准备：/); assert.equal(mine[0].form.formId, 'zairyu-renewal'); assert.equal(mine[0].review, null);
    // 工作台
    const p = ps[0], iid = r.body.ids[0];
    const W = (m, sub, body) => s.call(m, `/api/provider/inquiries/${iid}/form${sub}`, body, p.token);
    const g = await W('GET', '');
    assert.equal(g.status, 200); assert.equal(g.body.snapshot.notice, forms.SNAPSHOT_NOTICE); assert.equal(g.body.snapshot.judgment.find((x) => x.key === 'reason').options[0].ja, S1);
    assert.equal(g.body.snapshot.fields.find((x) => x.key === 'passport_no').status, 'paper'); assert.equal(g.body.snapshot.draftVersion, d.version);
    assert.equal((await s.call('GET', `/api/provider/inquiries/${iid}/form`, null, ps[1].token)).status, 404, '别家看不到');
    assert.equal((await W('POST', '/confirm', { attest: true })).status, 422, '还没核对完');
    assert.equal((await W('PUT', '/review', { judgment: { reason: { status: 'confirmed', basedOn: 1, text: 'この申請は必ず許可されます。' } } })).status, 422, '确认后的文字也不能有获批承诺');
    const fields = Object.fromEntries(g.body.snapshot.fields.filter((x) => x.type !== 'sensitive').map((x) => [x.key, { status: 'todo', note: '面谈时确认' }]));
    const sv = await W('PUT', '/review', { fields, judgment: Object.fromEntries(g.body.snapshot.judgment.map((x) => [x.key, x.key === 'reason' ? { status: 'confirmed', basedOn: 1, text: S1 + S2 } : { status: 'todo', note: '面谈时问' }])) });
    assert.equal(sv.status, 200, sv.raw); assert.deepEqual(sv.body.missing, []);
    assert.equal((await W('POST', '/confirm', {})).status, 422, '要声明');
    assert.equal((await W('POST', '/confirm', { attest: true, extra: 1 })).status, 422);
    const cf = await W('POST', '/confirm', { attest: true });
    assert.equal(cf.status, 200, cf.raw); assert.ok(cf.body.review.confirmedAt); assert.ok(cf.body.review.attestedAt);
    assert.equal((await W('PUT', '/review', { note: '改一下' })).status, 409, '确认之后要先撤销才能改');
    // 用户这边：谁确认的、哪天；确认后的全文给用户看
    const v = (await s.call('GET', `/api/users/${u.id}/form-drafts/${d.id}`, null, u.token)).body;
    const rv = v.reviews[0];
    assert.equal(rv.confirmed, true); assert.equal(rv.by.name, '确认测试事务所1'); assert.equal(rv.judgment.reason.text, S1 + S2);
    assert.match(v.sheet, /经行政书士【确认测试事务所1】确认（\d{4}-\d{2}-\d{2}）/);
    assert.equal((await s.call('GET', `/api/users/${u.id}/inquiries`, null, u.token)).body[0].review.by.name, '确认测试事务所1');
    // 确认之后用户又改了：标出来
    const ch = await s.call('PATCH', `/api/users/${u.id}/form-drafts/${d.id}`, { version: v.version, values: { name: { value: 'LI SI' } } }, u.token);
    assert.deepEqual(ch.body.reviews[0].changed, ['name']); assert.equal(ch.body.reviews[0].stale, true);
    assert.equal((await W('DELETE', '/confirm')).status, 200);
    assert.equal((await W('DELETE', '/confirm')).status, 409);
  } finally { s.stop(); }
});

test('确认的资格：管理员直接入驻的（没开 allowDirectConfirm）和不是行政书士的不能确认', async () => {
  const s = await start({ allowDirectConfirm: false });
  try {
    const u = await s.newUser(), p = await s.newProvider('直接入驻事务所');
    const d = seedDraft(s.app.store, u.id);
    const r = await s.call('POST', `/api/users/${u.id}/inquiries`, { consent: true, category: 'gyosei', providerIds: [p.id], formDraftId: d.id, formDraftVersion: d.version }, u.token);
    const g = await s.call('GET', `/api/provider/inquiries/${r.body.ids[0]}/form`, null, p.token);
    assert.match(g.body.confirmBlocked, /入驻申请/);
    const c = await s.call('POST', `/api/provider/inquiries/${r.body.ids[0]}/form/confirm`, { attest: true }, p.token);
    assert.equal(c.status, 403);
  } finally { s.stop(); }
});

test('删除账号：草稿、等确认的稿、核对记录一起删掉', async () => {
  const s = await start();
  try {
    const u = await s.newUser(), p = await s.newProvider('删除测试事务所');
    const d = seedDraft(s.app.store, u.id);
    const pid = s.app.store.addFormPending(u.id, d.id, 'reason', { input: FIRST });
    const r = await s.call('POST', `/api/users/${u.id}/inquiries`, { consent: true, category: 'gyosei', providerIds: [p.id], formDraftId: d.id, formDraftVersion: d.version }, u.token);
    await s.call('PUT', `/api/provider/inquiries/${r.body.ids[0]}/form/review`, { note: '先看一下' }, p.token);
    assert.equal((await s.call('DELETE', `/api/users/${u.id}`, null, u.token)).status, 204);
    assert.equal(s.app.store.countFormDrafts(u.id), 0);
    assert.equal(s.app.store.takeFormPending(u.id, pid), null);
    assert.equal(s.app.store.getFormReview(r.body.ids[0]), null);
  } finally { s.stop(); }
});

test('旧库升级：没有文书准备的表和列的库，打开后补上，就绪检查通过', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zn-forms-'));
  const file = path.join(dir, 'old.db');
  try {
    createStore(file).close();
    const db = new DatabaseSync(file);
    db.exec('DROP TABLE form_drafts; DROP TABLE form_reviews; DROP TABLE form_pending; ALTER TABLE inquiries DROP COLUMN form_draft_id; ALTER TABLE inquiries DROP COLUMN form_snapshot;');
    db.close();
    const st = createStore(file);
    try {
      assert.deepEqual(st.readiness().failed || [], []);
      const u = st.createUser(V);
      assert.ok(st.createFormDraft(u.id, 'zairyu-renewal', '2026-12-07', {}).id);
    } finally { st.close(); }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
