// src/forms.js 的规则：值的校验、助手写的稿（事实、数字、承诺）、快照、给用户看的内容、泄露检查。
const test = require('node:test');
const assert = require('node:assert/strict');
const forms = require('../src/forms');

const F = forms.formOf('zairyu-renewal');
const AT = '2026-12-07T00:00:00Z';
const FACTS = [{ text: '在大阪的公司做软件开发 3 年', from: 'chat' }, { text: '打算继续在同一家公司工作', from: 'chat' }];
const S1 = '私は大阪の会社でソフトウェア開発の仕事を3年間続けています。';
const opt = (ja, zh, relies) => ({ approach: '突出工作的连续性', strengths: '事实清楚', risks: '没有写收入', points: ['工作连续'], sentences: [{ ja, zh, relies }] });
const first = () => forms.applyDraft(F, {}, {}, { field: 'reason', facts: FACTS, gaps: ['年收入'], option: opt(S1, '我在大阪的公司做软件开发已经3年。', [0]) }, AT);

test('预填“我的情况”：待确认；配偶分不清的不预填，写明理由', () => {
  const v = forms.prefillValues(F, { status: 'work', exp: '2027-03-01' }, AT);
  assert.deepEqual(v.current_status, { v: '技術・人文知識・国際業務', src: 'profile', status: 'profile_unconfirmed', at: AT });
  assert.equal(v.current_expiry.v, '2027-03-01');
  const sp = forms.prefillValues(F, { status: 'spouse' }, AT);
  assert.equal(sp.current_status.status, 'blank'); assert.match(sp.current_status.reason, /配偶者/);
});

test('值：日期、选项、长度、敏感号码、在留卡号、要配慮的内容', () => {
  const ok = forms.validateValues(F, { birth_date: { value: '1990-01-02' }, sex: { value: F.fields.find((x) => x.key === 'sex').options[0] } }, 'page', {}, AT);
  assert.equal(ok.set.birth_date.v, '1990-01-02');
  const no = (patch, re) => assert.throws(() => forms.validateValues(F, patch, 'page', {}, AT), re);
  no({ birth_date: { value: '1990-02-30' } }, /YYYY-MM-DD/);
  no({ sex: { value: '其他' } }, /之一/);
  no({ name: { value: 'x'.repeat(301) } }, /1至300字/);
  no({ card_no: { value: 'AB12345678CD' } }, /纸面/);
  no({ reason: { value: '工作' } }, /专业判断/);
  no({ name: { value: '在留卡号码 AB12345678CD' } }, /在留卡号/);
  no({ work_history: { value: '2023年因为抑郁症休职' } }, /健康、犯罪/);
  no({ phone: { blank: true, reason: '' } }, /理由/);
  no({ current_status: { confirm: true } }, /没有待确认/);
  no({ nope: { value: 'x' } }, /没有这一栏/);
});

test('助手的稿：第一次带事实，之后每次追加一个；最多三个；replaceN 保留选择', () => {
  const j1 = first();
  assert.equal(j1.options.length, 1); assert.equal(j1.options[0].ja, S1); assert.deepEqual(j1.options[0].relies, [0]);
  const add = (j, o, extra) => forms.applyDraft(F, { reason: j }, {}, Object.assign({ field: 'reason', option: o }, extra), AT);
  const o2 = opt('今後も同じ会社で開発の仕事を続ける予定です。', '今后也打算在同一家公司继续做开发。', [1]);
  let j = add(j1, o2); j = add(j, o2);
  assert.equal(j.options.length, 3);
  assert.throws(() => add(j, o2), /已经有3个写法/);
  j = Object.assign({}, j, { pick: 2, comment: '喜欢第二个' });
  const r = add(j, o2, { replaceN: 1 });
  assert.equal(r.pick, 2); assert.equal(r.comment, '喜欢第二个'); assert.equal(r.options[0].ja, o2.sentences[0].ja);
  assert.throws(() => add(j1, o2, { facts: FACTS }), /replace: true/);
  const re = add(j, o2, { replace: true, facts: FACTS });
  assert.equal(re.options.length, 1); assert.equal(re.pick, null);
  assert.equal(forms.judgmentIncomplete(F, { judgment: { reason: j1 } }).length, 1);
  assert.equal(forms.judgmentIncomplete(F, { judgment: { reason: add(j1, o2) } }).length, 0);
});

test('助手的稿：每句要有依据，数字只能用事实里的，不能有获批承诺，不写要配慮的事实，不写敏感栏', () => {
  const no = (input, re) => assert.throws(() => forms.applyDraft(F, {}, {}, Object.assign({ field: 'reason', facts: FACTS }, input), AT), re);
  no({ option: opt('私は5年間働いています。', '我工作了5年。', [0]) }, /数字在事实里找不到（5）/);
  no({ option: opt(S1, '我在大阪做开发3年。', []) }, /relies/);
  no({ option: opt(S1, '我在大阪做开发3年。', [7]) }, /relies/);
  no({ option: opt('この申請は必ず許可されると考えます。', '一定能批。', [0]) }, /获批的承诺/);
  no({ option: Object.assign(opt(S1, '我做开发3年。', [0]), { approach: '保证通过的写法' }) }, /保证类/);
  no({ facts: [{ text: '去年住院两个月', from: 'chat' }], option: opt('入院しました。', '住院了。', [0]) }, /健康、犯罪/);
  no({ facts: [{ text: '在大阪工作', from: 'value:name' }], option: opt('大阪で働いています。', '在大阪工作。', [0]) }, /还没有已提供的值/);
  assert.throws(() => forms.applyDraft(F, {}, {}, { field: 'passport_no', facts: FACTS, option: opt(S1, '3年', [0]) }, AT), /纸面/);
  assert.throws(() => forms.applyDraft(F, {}, {}, { field: 'name', facts: FACTS, option: opt(S1, '3年', [0]) }, AT), /save_form_values/);
  assert.throws(() => forms.applyDraft(F, {}, {}, { field: 'reason', facts: FACTS, option: opt('あ'.repeat(301) + '3', '3', [0]) }, AT), /字以内/);
  // 页面上回答过的问题可以当依据
  const vals = forms.validateAsks(F, { reason: ['在大阪做开发 3 年'] }, AT);
  assert.ok(forms.applyDraft(F, {}, vals, { field: 'reason', facts: [{ text: '在大阪做开发 3 年', from: 'ask:0' }], option: opt(S1, '我做开发3年。', [0]) }, AT));
  assert.throws(() => forms.applyDraft(F, {}, vals, { field: 'reason', facts: [{ text: 'x', from: 'ask:1' }], option: opt(S1, '3', [0]) }, AT), /没有回答/);
});

test('获批承诺：否定的说法可以写', () => {
  assert.equal(forms.hasApprovalPromise('不能保证获批，请以入管的判断为准'), false);
  assert.equal(forms.hasApprovalPromise('許可されることは確実です'), true);
  assert.equal(forms.hasApprovalPromise('保证 许可'), true);
});

test('快照：敏感栏不带值，带事实是否经用户确认、草稿版本；超长不发', () => {
  const j = first();
  const d = { id: 'd', version: 4, formCheckedOn: '2026-12-07', vals: { name: { v: 'WANG', src: 'page', status: 'provided' } }, judgment: { reason: Object.assign({}, j, { factsOk: [0] }) } };
  const s = forms.buildSnapshot(F, d, Date.parse(AT));
  assert.equal(s.draftVersion, 4); assert.equal(s.takenAt, AT.replace('Z', '.000Z'));
  assert.deepEqual(s.fields.find((x) => x.key === 'card_no'), { key: 'card_no', ja: s.fields.find((x) => x.key === 'card_no').ja, zh: s.fields.find((x) => x.key === 'card_no').zh, type: 'sensitive', status: 'paper' });
  assert.equal(s.fields.find((x) => x.key === 'name').value, 'WANG');
  const r = s.judgment.find((x) => x.key === 'reason');
  assert.deepEqual(r.facts.map((x) => x.userConfirmed), [true, false]);
  assert.ok(!JSON.stringify(s).includes('"d"'), '不带草稿 id');
  assert.match(forms.summaryOf(F, d), /^文书准备：/);
});

test('给用户看：确认之前不给全文（policy always 才给），确认之后用户又改了的栏标出来', () => {
  const j = first();
  const d = { id: 'd', version: 2, vals: {}, judgment: { reason: j } };
  const v = forms.userView(F, d, [], null, { today: '2026-12-07' });
  assert.equal(v.judgment.reason.options[0].ja, undefined); assert.deepEqual(v.judgment.reason.options[0].numbersUsed, ['3']);
  assert.equal(forms.userView(F, d, [], { draftTextToUser: 'always' }, { today: '2026-12-07' }).judgment.reason.options[0].ja, S1);
  const snap = forms.buildSnapshot(F, { version: 1, vals: { name: { v: 'A', src: 'page', status: 'provided' } }, judgment: { reason: j } }, Date.parse(AT));
  const d2 = { id: 'd', version: 2, vals: { name: { v: 'B', src: 'page', status: 'provided' } }, judgment: { reason: j } };
  const rv = forms.userView(F, d2, [{ inquiryId: 'i', providerName: 'P', status: 'sent', snapshot: snap, review: { fields: {}, judgment: { reason: { text: S1 } }, note: '', confirmedAt: '2026-12-08T01:00:00Z', confirmedBy: { name: '某行政书士事务所' } } }], null, { today: '2026-12-07' }).reviews[0];
  assert.deepEqual(rv.changed, ['name']); assert.equal(rv.stale, true); assert.equal(rv.by.name, '某行政书士事务所');
});

test('一致性提醒：只说请确认', () => {
  const J = forms.formOf('juminhyo-tennyu');
  const c = forms.checksOf(J, { vals: { move_date: { v: '2026-11-01', src: 'page', status: 'provided' } } }, {}, '2026-12-07');
  assert.ok(c.some((x) => /转入的期限按 1-1 是 .*今天已经过了这一天/.test(x)), c.join('\n'));
  assert.ok(c.every((x) => !/应该填/.test(x)));
});

test('核对：确认后的文字不能有获批承诺；敏感栏不能核对；未知字段不收', () => {
  const snap = forms.buildSnapshot(F, { version: 1, vals: {}, judgment: { reason: first() } }, Date.parse(AT));
  const cur = { fields: {}, judgment: {}, note: '' };
  assert.throws(() => forms.validateReview(snap, cur, { judgment: { reason: { status: 'confirmed', text: '必ず許可されます。' } } }), /获批的承诺/);
  assert.throws(() => forms.validateReview(snap, cur, { fields: { card_no: { status: 'confirmed' } } }), /纸面/);
  assert.throws(() => forms.validateReview(snap, cur, { x: 1 }), /未知字段/);
  assert.throws(() => forms.validateReview(snap, cur, { note: '包过' }), /保证类/);
  const r = forms.validateReview(snap, cur, { judgment: { reason: { status: 'confirmed', basedOn: 1, text: S1 } } });
  assert.ok(forms.reviewMissing(snap, r).length > 0, '其他栏还没核对');
});

test('泄露检查：稿的句子（日文或中文，15 字以上）出现在回答里；长段日文', () => {
  const j = first();
  assert.equal(forms.leaksDraftText('第一个写法：' + S1, [j]), true);
  assert.equal(forms.leaksDraftText('第一个写法：我在大阪的公司做软件开发已经3年。', [j]), true);
  assert.equal(forms.leaksDraftText('第一个写法的思路是突出工作的连续性。', [j]), false);
  assert.equal(forms.leaksDraftText(S1.replace(/ /g, ''), []), false);
  assert.equal(forms.longJapanese('私は'.repeat(110)), true);
  assert.equal(forms.longJapanese('我在大阪工作'.repeat(50)), false);
});

test('在留卡号（只在文书准备里拦）；历史里的稿压缩成编号', () => {
  assert.equal(forms.findFormSensitive('卡号 AB12345678CD'), '在留卡号');
  assert.equal(forms.findFormSensitive('在留カード番号：XY98765432'), '在留卡号');
  assert.equal(forms.findFormSensitive('我住在大阪'), null);
  assert.deepEqual(forms.compactToolInput('save_form_drafts', { formId: 'zairyu-renewal', draftId: 'd1', field: 'reason', option: { sentences: [] }, replaceN: 2 }), { formId: 'zairyu-renewal', draftId: 'd1', field: 'reason', stored: true, replaceN: 2 });
  const other = { a: 1 }; assert.equal(forms.compactToolInput('add_trip', other), other);
});

test('基础资料表：第一行写明不是申请书，敏感栏写纸面填写', () => {
  const v = forms.userView(F, { id: 'd', version: 0, vals: {}, judgment: {} }, [], null, { today: '2026-12-07' });
  const lines = v.sheet.split('\n');
  assert.equal(lines[0], forms.SHEET_LABEL);
  assert.ok(lines.some((l) => l.includes(forms.PAPER_TEXT)));
  assert.match(v.sheet, /正式文书由行政书士确认和制作。$/);
});

// ---- 回归（2026-12-07 复查） ----
const one = (fact, ja, zh) => forms.applyDraft(F, {}, {}, { field: 'reason', facts: [{ text: fact, from: 'chat' }], option: opt(ja, zh, [0]) }, AT);
test('回归：汉字数字也要在事实里：十年、三人、一千万円、令和五年、二〇一九年', () => {
  const no = (fact, ja, zh, re) => assert.throws(() => one(fact, ja, zh), re);
  no('在大阪的公司做软件开发', '大阪の会社で十年間ソフトウェア開発をしています。', '我在大阪的公司做了软件开发。', /（10）/);
  no('在大阪的公司做软件开发', '大阪の会社で、年収一千万円で働いています。', '我在大阪的公司工作。', /（10000000）/);
  no('团队一起做开发', '三人のチームで開発しています。', '我们团队一起做开发。', /（3）/);
  no('令和入职', '令和五年に入社しました。', '令和入职。', /（5）/);
  no('我在测试公司做系统工程师', '私は二〇一九年から勤務しております。', '我从二〇一九年起工作。', /（2019）/);
  no('入职很久了', '令和元年に入社しました。', '入职很久了。', /（1）/);
  // 写法不同但数一样：对得上
  const j = one('在大阪的公司做软件开发 10 年，年收 1000万，团队 3 人，令和5年入职', '大阪の会社で十年間、年収一千万円、三人のチームで、令和五年に入社しました。', '在大阪的公司做了10年，年收1000万日元，团队三人，令和5年入职。');
  const v = forms.userView(F, { id: 'd', version: 1, vals: {}, judgment: { reason: j } }, [], null, { today: '2026-12-07' });
  assert.deepEqual(v.judgment.reason.options[0].numbersUsed.sort(), ['10', '10000000', '3', '5'].sort());
  // 不是数字的“一”“十分”：不算
  assert.doesNotThrow(() => one('打算继续在同一家公司工作', '今後も同一の会社で十分な経験を積み、一日も早く貢献したいと考えています。', '今后也打算在同一家公司工作。'));
});

test('回归：思路、要点不能照抄稿的句子，也不能写日文句子', () => {
  const o = (patch) => Object.assign(opt(S1, '我在大阪的公司做软件开发已经3年。', [0]), patch);
  const run = (option) => forms.applyDraft(F, {}, {}, { field: 'reason', facts: FACTS, option }, AT);
  assert.throws(() => run(o({ points: ['正文：' + S1] })), /要点不能照抄稿的句子/);
  assert.throws(() => run(o({ points: ['我在大阪的公司做软件开发已经3年。'] })), /要点不能照抄/);
  assert.throws(() => run(o({ approach: '今後も同じ会社で開発の仕事を続けていきたいと考えております' })), /思路请用中文写/);
  assert.doesNotThrow(() => run(o({ points: ['突出“技術・人文知識・国際業務”的工作连续性'] })));
});

test('回归：待补全（todo）的判断栏：基础资料表不写“确认后的全文”，用户这边不带文字', () => {
  const j = first();
  const snap = forms.buildSnapshot(F, { version: 1, vals: {}, judgment: { reason: j } }, Date.parse(AT));
  const d = { id: 'd', version: 1, vals: {}, judgment: { reason: j } };
  const mk = (x) => forms.userView(F, d, [{ inquiryId: 'i', providerName: 'P', status: 'sent', snapshot: snap, review: { fields: {}, judgment: { reason: x }, note: '', confirmedAt: '2026-12-08T01:00:00Z', confirmedBy: { name: '某事务所' } } }], null, { today: '2026-12-07' });
  const todo = mk({ status: 'todo', basedOn: 1, text: S1, note: '还要补收入' });
  assert.deepEqual(todo.reviews[0].judgment.reason, { status: 'todo', basedOn: 1, note: '还要补收入' });
  assert.doesNotMatch(todo.sheet, /确认后的全文/); assert.ok(!todo.sheet.includes(S1)); assert.match(todo.sheet, /待补全/);
  const ok = mk({ status: 'confirmed', basedOn: 1, text: S1 });
  assert.equal(ok.reviews[0].judgment.reason.text, S1); assert.match(ok.sheet, /确认后的全文/);
});
