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
const { systemText } = require('../src/assistant');

const V = require('../src/server').TERMS_VERSION;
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
  return { app, call, newUser, newProvider, stop: async () => { app.server.close(); await app.store.close(); } };
}
const say = (text) => ({ stop_reason: 'end_turn', content: [{ type: 'text', text }] });
const use = (id, name, input) => ({ stop_reason: 'tool_use', content: [{ type: 'tool_use', id, name, input }] });
const S1 = '私は大阪の会社でソフトウェア開発の仕事を3年間続けています。';
const S2 = '今後も同じ会社で開発の仕事を続ける予定です。';
const FACTS = [{ text: '在大阪的公司做软件开发 3 年', from: 'chat' }, { text: '打算继续在同一家公司工作', from: 'chat' }];
const opt = (ja, zh, relies, approach) => ({ approach: approach || '突出工作的连续性', strengths: '事实清楚', risks: '没有写收入', points: ['工作连续'], sentences: [{ ja, zh, relies }] });
const FIRST = { formId: 'zairyu-renewal', field: 'reason', facts: FACTS, gaps: ['年收入'], option: opt(S1, '我在大阪的公司做软件开发已经3年。', [0]) };
const SECOND = { formId: 'zairyu-renewal', field: 'reason', option: opt(S2, '今后也打算在同一家公司继续做开发。', [1], '突出今后的计划') };

test('文书准备默认打开；FORMS_ENABLED=0 关掉：接口 404，助手看不到工具，发咨询不收 formDraftId', async () => {
  const prev = process.env.FORMS_ENABLED;
  delete process.env.FORMS_ENABLED;
  const on = await start({ forms: undefined });
  try { assert.equal((await on.call('GET', '/api/forms')).status, 200, '没设 FORMS_ENABLED 时默认打开'); } finally { on.stop(); }
  const seen = [];
  process.env.FORMS_ENABLED = '0';
  let s;
  try { s = await start({ forms: undefined, llm: async (b) => { seen.push(b); return say('【A】好的。'); } }); } finally { if (prev === undefined) delete process.env.FORMS_ENABLED; else process.env.FORMS_ENABLED = prev; }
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
    assert.match(systemText(seen[0].system), /D 官方文书制作/); assert.doesNotMatch(systemText(seen[0].system), /save_form_drafts/);
  } finally { s.stop(); }
});

test('文书准备：表格、新建（预填我的情况）、按版本修改、敏感栏和要配慮的内容不收、删除', async () => {
  const s = await start();
  try {
    const u = await s.newUser();
    const list = await s.call('GET', '/api/forms');
    assert.equal(list.status, 200); assert.equal(list.body.forms.length, 5); assert.equal(list.body.sheetLabel, forms.SHEET_LABEL);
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
    const logs = (await s.app.store.auditRows()).filter((x) => x.action.startsWith('form.'));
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
    assert.ok(seen[0].tools.some((t) => t.name === 'save_form_drafts')); assert.match(systemText(seen[0].system), /文书准备/);
    assert.equal(r.body.hidden, true); assert.equal(r.body.text, forms.DRAFT_HIDDEN_TEXT); assert.equal(r.body.category, 'D');
    assert.deepEqual(r.body.toolCalls.map((t) => t.name), ['save_form_drafts', 'save_form_drafts']);
    assert.ok(r.body.toolCalls.every((t) => t.hidden));
    assert.equal(r.body.formDraft.formId, 'zairyu-renewal');
    assert.ok(!r.raw.includes('ソフトウェア'), '回答里没有稿的句子');
    const stored = JSON.stringify(await s.app.store.getChat(u.id));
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
    assert.equal(await s.app.store.countFormDrafts(u.id), 0, '一个都没存上，也没建草稿');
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
    const d = await s.app.store.latestFormDraft(u.id, 'zairyu-renewal');
    assert.equal(d.judgment.reason.options.length, 1);
  } finally { s.stop(); }
});

// 直接在库里准备一份写了两个写法的草稿
async function seedDraft(store, uid, profile) {
  const form = forms.formOf('zairyu-renewal');
  const d = await store.createFormDraft(uid, form.id, form.checkedOn, forms.prefillValues(form, profile || {}, '2026-12-07T00:00:00Z'));
  let j = forms.applyDraft(form, {}, d.vals, FIRST, 'x');
  j = forms.applyDraft(form, { reason: j }, d.vals, SECOND, 'x');
  return await store.updateFormDraft(uid, d.id, { judgment: { reason: j } }, d.version);
}

test('交给行政书士：版本、写完、类别、最多三家、同一家不重复；工作台核对、声明后确认、撤销', async () => {
  const s = await start();
  try {
    const u = await s.newUser();
    const ps = []; for (const k of [1, 2, 3, 4]) ps.push(await s.newProvider('确认测试事务所' + k));
    const tax = await s.newProvider('税理士事务所', 'zeirishi');
    const d = await seedDraft(s.app.store, u.id);
    const send = (over) => s.call('POST', `/api/users/${u.id}/inquiries`, Object.assign({ consent: true, category: 'gyosei', providerIds: [ps[0].id], formDraftId: d.id, formDraftVersion: d.version }, over), u.token);
    assert.equal((await send({ formDraftVersion: d.version - 1 })).body.error, '发送之前文书准备又改过，请重新核对');
    assert.equal((await send({ category: 'zeirishi', providerIds: [tax.id] })).status, 422);
    assert.equal((await send({ formDraftId: 'nope' })).status, 404);
    // 只有一个写法的栏：不能发
    const one = await s.app.store.createFormDraft(u.id, 'zairyu-renewal', '2026-12-07', {});
    const j1 = forms.applyDraft(forms.formOf('zairyu-renewal'), {}, {}, FIRST, 'x');
    const one2 = await s.app.store.updateFormDraft(u.id, one.id, { judgment: { reason: j1 } }, 0);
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
    const d = await seedDraft(s.app.store, u.id);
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
    const d = await seedDraft(s.app.store, u.id);
    const pid = await s.app.store.addFormPending(u.id, d.id, 'reason', { input: FIRST });
    const r = await s.call('POST', `/api/users/${u.id}/inquiries`, { consent: true, category: 'gyosei', providerIds: [p.id], formDraftId: d.id, formDraftVersion: d.version }, u.token);
    await s.call('PUT', `/api/provider/inquiries/${r.body.ids[0]}/form/review`, { note: '先看一下' }, p.token);
    assert.equal((await s.call('DELETE', `/api/users/${u.id}`, null, u.token)).status, 204);
    assert.equal(await s.app.store.countFormDrafts(u.id), 0);
    assert.equal(await s.app.store.takeFormPending(u.id, pid), null);
    assert.equal(await s.app.store.getFormReview(r.body.ids[0]), null);
  } finally { s.stop(); }
});

test('旧库升级：没有文书准备的表和列的库，打开后补上，就绪检查通过', async (t) => {
  if (require('./db-helper').onPg()) { t.skip('只适用于 SQLite：旧的库文件打开时补表、补列；PostgreSQL 没有旧库，表结构按编号迁移（test/store-pg.test.js 的迁移几条）'); return; }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zn-forms-'));
  const file = path.join(dir, 'old.db');
  try {
    createStore(file).close();
    const db = new DatabaseSync(file);
    db.exec('DROP TABLE form_drafts; DROP TABLE form_reviews; DROP TABLE form_pending; ALTER TABLE inquiries DROP COLUMN form_draft_id; ALTER TABLE inquiries DROP COLUMN form_snapshot;');
    db.close();
    const st = createStore(file);
    try {
      assert.deepEqual((await st.readiness()).failed || [], []);
      const u = await st.createUser(V);
      assert.ok((await st.createFormDraft(u.id, 'zairyu-renewal', '2026-12-07', {})).id);
    } finally { await st.close(); }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

// ---- 回归：泄露兜底和等确认的稿（2026-12-07 复查） ----
test('回归：和 save_form_drafts 一起来的文字块里贴了稿，不进对话记录（GET /chat 看不到），hidden 为 true', async () => {
  let n = 0;
  const llm = async () => { n++;
    if (n === 1) return { stop_reason: 'tool_use', content: [{ type: 'text', text: '第1个写法全文：' + S1 }, { type: 'tool_use', id: 'k1', name: 'save_form_drafts', input: FIRST }] };
    if (n === 2) return { stop_reason: 'tool_use', content: [{ type: 'text', text: '接着写第2个。' }, { type: 'tool_use', id: 'k2', name: 'save_form_drafts', input: SECOND }] };
    return say('【D】已存好两个写法。'); };
  const s = await start({ llm });
  try {
    const u = await s.newUser();
    const r = await s.call('POST', `/api/users/${u.id}/chat`, { message: '帮我写更新的理由' }, u.token);
    assert.equal(r.status, 200, r.raw);
    assert.equal(r.body.hidden, true); assert.equal(r.body.text, '已存好两个写法。');
    assert.ok(r.body.toolCalls.every((t) => t.ok && t.hidden));
    const h = await s.call('GET', `/api/users/${u.id}/chat`, null, u.token);
    assert.ok(!h.raw.includes('ソフトウェア'), '对话记录里没有稿的句子');
    assert.ok(h.body.messages.some((x) => x.text === '接着写第2个。'), '没泄露的文字块照常留着');
    assert.ok(!JSON.stringify(await s.app.store.getChat(u.id)).includes('ソフトウェア'));
    assert.equal((await s.app.store.latestFormDraft(u.id, 'zairyu-renewal')).judgment.reason.options.length, 2, '稿照常存上');
  } finally { s.stop(); }
});

test('回归：没存上的稿贴在文字块里也拦（比对这一轮送来的稿）；长段日文的文字块也拦', async () => {
  let n = 0;
  const badNum = Object.assign({}, FIRST, { option: opt('私は大阪の会社で5年間働いております。', '我在大阪的公司工作了5年。', [0]) });
  const llm = async () => { n++;
    if (n === 1) return { stop_reason: 'tool_use', content: [{ type: 'text', text: '稿：私は大阪の会社で5年間働いております。' }, { type: 'tool_use', id: 'k1', name: 'save_form_drafts', input: badNum }] };
    if (n === 2) return { stop_reason: 'tool_use', content: [{ type: 'text', text: 'わたしはおおさかのかいしゃではたらいています。'.repeat(10) }, { type: 'tool_use', id: 'k2', name: 'get_form', input: { formId: 'zairyu-renewal' } }] };
    return say('【D】数字要用你说过的。'); };
  const s = await start({ llm });
  try {
    const u = await s.newUser();
    const r = await s.call('POST', `/api/users/${u.id}/chat`, { message: '帮我写' }, u.token);
    assert.equal(r.status, 200, r.raw); assert.equal(r.body.toolCalls[0].ok, false); assert.equal(r.body.hidden, true);
    const h = await s.call('GET', `/api/users/${u.id}/chat`, null, u.token);
    assert.ok(!h.raw.includes('5年間') && !h.raw.includes('おおさか'), h.raw);
  } finally { s.stop(); }
});

test('回归：create_inquiry 的摘要里贴了稿的句子是工具错误，草稿不给页面；不写摘要用自动生成的', async () => {
  let n = 0, pid;
  const llm = async (b) => { n++;
    if (n === 1) return use('c1', 'create_inquiry', { category: 'gyosei', providerIds: [pid], formDraftId: (await s.app.store.latestFormDraft(uid, 'zairyu-renewal')).id, summary: '理由书第1稿：' + S1 + S2 });
    if (n === 2) { const last = b.messages[b.messages.length - 1].content[0]; assert.equal(last.is_error, true, last.content); assert.match(last.content, /摘要里不能贴稿子/);
      return use('c2', 'create_inquiry', { category: 'gyosei', providerIds: [pid], formDraftId: (await s.app.store.latestFormDraft(uid, 'zairyu-renewal')).id }); }
    return say('【D】草稿已经准备好，请在页面上核对后确认发送。'); };
  let uid;
  const s = await start({ llm });
  try {
    const u = await s.newUser(); uid = u.id; pid = (await s.newProvider('摘要测试事务所')).id;
    await seedDraft(s.app.store, u.id);
    const r = await s.call('POST', `/api/users/${u.id}/chat`, { message: '交给行政书士' }, u.token);
    assert.equal(r.status, 200, r.raw);
    assert.deepEqual(r.body.toolCalls.map((t) => t.ok), [false, true]);
    assert.ok(!r.raw.includes('ソフトウェア'), '页面拿到的草稿里没有稿的句子');
    assert.match(r.body.draft.summary, /^文书准备：/);
  } finally { s.stop(); }
});

test('回归：等确认的稿：同一轮写第 2 个写法不用再带 facts；按先后确认都能存上；写不进去时等确认的稿还在', async () => {
  let n = 0;
  const llm = async () => { n++;
    if (n === 1) return use('s1', 'suggest_providers', { category: 'gyosei' });
    if (n === 2) return use('s2', 'save_form_drafts', FIRST);
    if (n === 3) return use('s3', 'save_form_drafts', SECOND);
    return say('【D】请在页面上确认。'); };
  const s = await start({ llm });
  try {
    const u = await s.newUser(); await s.newProvider('等确认测试事务所');
    const r = await s.call('POST', `/api/users/${u.id}/chat`, { message: '找行政书士，再帮我写理由' }, u.token);
    assert.equal(r.status, 200, r.raw);
    assert.deepEqual(r.body.toolCalls.map((t) => [t.name, t.ok]), [['suggest_providers', true], ['save_form_drafts', true], ['save_form_drafts', true]]);
    assert.equal(r.body.pending.length, 2); assert.match(r.body.pending[1].text, /第 2 个/);
    const C = (input) => s.call('POST', `/api/users/${u.id}/chat/confirm`, { tool: 'save_form_drafts', input }, u.token);
    // 先确认第 2 份：前面那份还没确认，写不进去，但这份还在
    const early = await C(r.body.pending[1].input);
    assert.equal(early.status, 422); assert.match(early.body.error, /请先确认同一栏前面那份稿/);
    assert.equal((await C(r.body.pending[0].input)).status, 200);
    const ok2 = await C(r.body.pending[1].input);
    assert.equal(ok2.status, 200, ok2.raw);
    assert.equal((await s.app.store.latestFormDraft(u.id, 'zairyu-renewal')).judgment.reason.options.length, 2);
    assert.equal((await C(r.body.pending[1].input)).status, 422, '确认过的不能再确认');
  } finally { s.stop(); }
});

test('回归：行政书士标为待补全（todo）的判断栏，用户这边不给文字，也不标“确认后的全文”', async () => {
  const s = await start();
  try {
    const u = await s.newUser(), p = await s.newProvider('待补全测试事务所');
    const d = await seedDraft(s.app.store, u.id);
    const r = await s.call('POST', `/api/users/${u.id}/inquiries`, { consent: true, category: 'gyosei', providerIds: [p.id], formDraftId: d.id, formDraftVersion: d.version }, u.token);
    const W = (m, sub, body) => s.call(m, `/api/provider/inquiries/${r.body.ids[0]}/form${sub}`, body, p.token);
    const g = await W('GET', '');
    const fields = Object.fromEntries(g.body.snapshot.fields.filter((x) => x.type !== 'sensitive').map((x) => [x.key, { status: 'confirmed' }]));
    const judgment = Object.fromEntries(g.body.snapshot.judgment.map((x) => [x.key, x.key === 'reason' ? { status: 'todo', basedOn: 1, text: S1 + S2, note: '收入还要补' } : { status: 'todo', note: '面谈时问' }]));
    assert.equal((await W('PUT', '/review', { fields, judgment })).status, 200);
    assert.equal((await W('POST', '/confirm', { attest: true })).status, 200);
    const v = await s.call('GET', `/api/users/${u.id}/form-drafts/${d.id}`, null, u.token);
    assert.equal(v.body.reviews[0].confirmed, true);
    assert.equal(v.body.reviews[0].judgment.reason.text, undefined); assert.equal(v.body.reviews[0].judgment.reason.status, 'todo');
    assert.ok(!v.raw.includes('ソフトウェア'), '待补全的文字不给用户');
    assert.doesNotMatch(v.body.sheet, /确认后的全文/); assert.match(v.body.sheet, /行政书士标为待补全.*收入还要补/);
  } finally { s.stop(); }
});

// 审查 2026-12-08：服务器先查（咨询还在、没结束、没确认过），隔几次 await 才写。另一个标签页的确认、结束咨询、删号插在中间时，
// 以前照样写进去（确认之后的核对被改掉而确认的时间、声明还留着；删号以后留下一行带用户资料的核对）。现在 store 在写的同一个事务里再查，
// 服务器按此刻的原因答 409 / 404。这里把 store 的 saveFormReview、confirmFormReview 包一层，在真正写之前做“插进来的那件事”。
test('回归：保存核对、确认时插进来别的标签页的确认、结束咨询、删号：不写，答 409 / 404，确认之后的核对不被改', async () => {
  const base = createStore();
  let before = null;
  const hook = (fn) => async (...a) => { if (before) { const f = before; before = null; await f(); } return fn(...a); };
  const store = Object.defineProperty(Object.assign({}, base, { saveFormReview: hook(base.saveFormReview), confirmFormReview: hook(base.confirmFormReview) }), 'schema', { value: base.schema, enumerable: false });
  const s = await start({ store });
  try {
    const setup = async (name) => {
      const u = await s.newUser(), p = await s.newProvider(name);
      const d = await seedDraft(store, u.id);
      const r = await s.call('POST', `/api/users/${u.id}/inquiries`, { consent: true, category: 'gyosei', providerIds: [p.id], formDraftId: d.id, formDraftVersion: d.version }, u.token);
      assert.equal(r.status, 201, JSON.stringify(r.body));
      const iid = r.body.ids[0];
      const W = (m, sub, body) => s.call(m, `/api/provider/inquiries/${iid}/form${sub}`, body, p.token);
      const g = await W('GET', '');
      const fields = Object.fromEntries(g.body.snapshot.fields.filter((x) => x.type !== 'sensitive').map((x) => [x.key, { status: 'confirmed' }]));
      const judgment = Object.fromEntries(g.body.snapshot.judgment.map((x) => [x.key, { status: 'todo', note: '面谈时问' }]));
      return { u, p, iid, W, fields, judgment };
    };
    // ① 另一个标签页先确认了：这次保存不写（以前改掉了已确认的内容，确认时间和声明还留着）
    const a = await setup('并发确认测试事务所');
    assert.equal((await a.W('PUT', '/review', { fields: a.fields, judgment: a.judgment })).status, 200);
    before = async () => { assert.equal(await store.confirmFormReview(a.iid, { providerId: a.p.id, name: 'x', licenseNo: '1', licenseBody: '' }), true); };
    const r1 = await a.W('PUT', '/review', { fields: a.fields, judgment: a.judgment, note: '确认之后又改' });
    assert.deepEqual([r1.status, r1.body.error], [409, '已经确认过；要修改请先撤销确认']);
    const rv = await store.getFormReview(a.iid);
    assert.ok(rv.confirmedAt); assert.equal(rv.note, '', '确认过的核对没被改（备注还是空的）');
    // ② 同时结束了咨询：保存和确认都不写，答“已经结束”
    const b = await setup('并发结束测试事务所');
    assert.equal((await b.W('PUT', '/review', { fields: b.fields, judgment: b.judgment })).status, 200);
    before = () => store.setInquiryStatus(b.iid, 'closed');
    const r2 = await b.W('PUT', '/review', { fields: b.fields, judgment: b.judgment, note: '结束之后' });
    assert.deepEqual([r2.status, r2.body.error], [409, '这条咨询已经结束']);
    assert.equal((await store.getFormReview(b.iid)).note, '');
    const b2 = await setup('并发结束确认测试事务所');
    assert.equal((await b2.W('PUT', '/review', { fields: b2.fields, judgment: b2.judgment })).status, 200);
    before = () => store.setInquiryStatus(b2.iid, 'closed');
    const r3 = await b2.W('POST', '/confirm', { attest: true });
    assert.deepEqual([r3.status, r3.body.error], [409, '这条咨询已经结束']);
    assert.equal((await store.getFormReview(b2.iid)).confirmedAt, null, '结束的咨询没被确认');
    // ③ 同时删了号：不留下带用户资料的核对，答 404
    const c = await setup('并发删号测试事务所');
    before = () => store.deleteUser(c.u.id);
    const r4 = await c.W('PUT', '/review', { fields: c.fields, judgment: c.judgment, note: '王小明 東京都…' });
    assert.deepEqual([r4.status, r4.body.error], [404, '这条咨询没有附文书准备']);
    assert.equal(await store.getFormReview(c.iid), null, '删号以后没有留下核对');
    // store 本身：咨询不是这家的、不在了，返回 null
    assert.equal(await store.saveFormReview(a.iid, 'other-provider', { fields: {}, judgment: {}, note: '' }), null);
    assert.equal(await store.saveFormReview(c.iid, c.p.id, { fields: {}, judgment: {}, note: '' }), null);
  } finally { await s.stop(); }
});
