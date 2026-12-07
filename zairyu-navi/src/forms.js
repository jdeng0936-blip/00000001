// 文书准备：表格栏目（data/forms.json）的读取和检查、值和稿的校验、交给行政书士的快照、给用户看的视图、基础资料表、泄露检查。
// 纯逻辑，不碰数据库。接口（src/server.js）和助手（src/assistant.js）共用同一套规则。
// 原则（docs/compliance-review.md）：平台和 AI 不把可以直接递交的官方文书交给用户。给用户的只有基础资料表（文本）和判断栏各个写法的思路、要点；
// 判断栏的全文由行政书士确认之后才给用户看（FORM_POLICY）。敏感栏（号码、要配慮個人情報）一律不收集。
const createEngine = require('./engine');
const { HttpError, isDate, sensitiveLabel, hasClaims } = require('./validate');

// 判断栏的 AI 稿什么时候给用户看全文。'after_confirm'：行政书士确认后才给（默认，负责人以后可能改）；'always'：一直给。
// 只改这一处：userView、GET 接口、聊天的泄露兜底都读它。createApp({ formPolicy }) 可以覆盖（测试用），经 ctx.formPolicy 传进助手。
const FORM_POLICY = Object.freeze({ draftTextToUser: 'after_confirm' });
const FIELD_TYPES = ['self', 'profile', 'judgment', 'sensitive'];
const INPUTS = ['text', 'date', 'select', 'textarea'];
const PROFILE_KEYS = ['status', 'exp', 'addr', 'arrive'];
const VALUE_STATUS = ['provided', 'profile_unconfirmed', 'blank']; // 另有自动的 'paper'（sensitive）、'pro'（judgment）和 'empty'（还没填）
const SOURCES = ['page', 'assistant', 'profile'];
const REVIEW_STATUS = ['confirmed', 'corrected', 'todo'];
const SHEET_LABEL = '这是你的基础资料整理，不是可以直接递交的申请书；正式文书由行政书士确认和制作。';
const PAPER_TEXT = '由本人或行政书士在纸面上填写（本应用不收集）';
const JUDGMENT_TEXT = '这一栏需要专业判断：请让助手问你几个问题后写几个写法交行政书士';
const CARE_TEXT = '这类信息（健康、犯罪等）这里不记录，请直接告诉你选的行政书士';
const DRAFT_HIDDEN_TEXT = '稿子已经存进“文书准备”。在行政书士确认之前，这里不显示稿子的全文：你可以在“文书准备”页看每个写法的思路和要点，挑一个更喜欢的、写下意见，然后交给行政书士确认。正式文书由行政书士确认和制作。';
const SNAPSHOT_NOTICE = '以下是用户本人提供的基础资料和助手按用户所说事实写的备选稿，尚未经行政书士确认；不是申请书。敏感栏未收集，由本人或行政书士在纸面上填写。';
const FORM_DRAFTS_MAX = 20, VALUE_MAX = 300, TEXTAREA_MAX = 600, REASON_MAX = 100, SNAPSHOT_MAX_BYTES = 64000;
const KANA_MAX = 15; // 思路、要点里假名到这个数就当成日文句子
const OPTIONS_MIN = 2, OPTIONS_MAX = 3, FACTS_MAX = 20, GAPS_MAX = 10, SENTENCES_MAX = 40, COMMENT_MAX = 300;
const LABEL = { src: { page: '自己填写', assistant: '助手记录', profile: '来自我的情况' }, status: { provided: '已提供', profile_unconfirmed: '待你确认', blank: '空着', paper: '纸面填写', pro: '待行政书士', empty: '还没填' }, review: { confirmed: '确认', corrected: '更正', todo: '待补全' } };
// “我的情况”的身份 → 在留卡上的写法。配偶分不清是“日本人の配偶者等”还是“永住者の配偶者等”，不预填。
const STATUS_JA = { short: '短期滞在', student: '留学', work: '技術・人文知識・国際業務', hsp: '高度専門職', family: '家族滞在', ssw: '特定技能', biz: '経営・管理', pr: '永住者' };

const isObj = (x) => !!x && typeof x === 'object' && !Array.isArray(x);
const bad = (msg) => new HttpError(422, msg);
const nfkc = (s) => String(s).normalize('NFKC');
const squash = (s) => nfkc(s).replace(/[\s​-‏⁠﻿]+/g, '');

// ---- 只用在文书准备里的敏感检查 ----
// 先跑全站的 findSensitive（个人编号、护照号、银行账号和卡号），再加在留卡号：全站的过滤器不拦在留卡号（README“敏感号码过滤”），
// 文书准备（以及 FORMS_ENABLED 打开时的助手对话）另外拦。返回给用户看的类别名，没有命中返回 null。
const CARD_SHAPE = /(?<![A-Za-z0-9])[A-Z]{2}\d{8}[A-Z]{2}(?![A-Za-z0-9])/i;
const CARD_KEY = /(?:在留カード番号|在留卡号码?|在留卡编号|在留卡號碼?|residence\s*card\s*(?:no\.?|number|num\.?|#))[^A-Za-z0-9]{0,8}[A-Za-z0-9]{8,}/i;
function findFormSensitive(text) {
  if (typeof text !== 'string' || !text) return null;
  const l = sensitiveLabel(text);
  if (l) return l;
  const s = nfkc(text);
  return CARD_SHAPE.test(s) || CARD_KEY.test(s) ? '在留卡号' : null;
}
function assertFormText(text, what) {
  const l = findFormSensitive(text);
  if (l) throw bad((what ? what + '：' : '') + '疑似' + l + '，这类号码不收集，请删掉');
}
// 要配慮個人情報（个人信息保护法第 2 条第 3 款：病历、犯罪经历等）：文书准备里不记录。取得要本人另外同意，这里不做，交给行政书士直接谈。
const CARE = /病気|病气|疾病|生病|患病|入院|住院|障碍|障害|障がい|残疾|うつ病|抑郁|精神科|心療内科|犯罪|逮捕|起訴|起诉|前科|処分|处分|违章|違反|违反|服刑|拘留/;
function findCareInfo(text) { return typeof text === 'string' && CARE.test(squash(text)); }
function assertNoCare(text, what) { if (findCareInfo(text)) throw bad((what ? what + '：' : '') + CARE_TEXT); }
// 获批承诺：日文和中文的稿（ja、zh、行政书士确认的文字）用这一条。全站的 assertNoClaims 会拦“確保”“确保”“绝对”，
// 日文稿里“生活基盤を確保”、中文译文“确保生活基础”是正常说法，会被误拦，所以稿的正文只拦许可、获批的承诺。
const APPROVAL = /一定能?(?:批|获批|通过)|保证(?:许可|获批|通过)|肯定(?:批|获批|能批)|必定|包过|必过|合格保证|必ず許可|確実に許可|許可を保証|許可されることは確実|絶対に許可|間違いなく許可|許可が下りる見込みが高い/;
const APPROVAL_NEG = /(?:不|无法|不能|没法|不可能)(?:保证|一定)/g;
function hasApprovalPromise(text) { return typeof text === 'string' && APPROVAL.test(squash(text).replace(APPROVAL_NEG, '')); }
function assertNoApprovalPromise(text, what) { if (hasApprovalPromise(text)) throw bad((what || '内容') + '里不能有获批的承诺（例如“一定能批”“必ず許可”），也不能写许可的见通'); }
function assertNoClaimsHere(text, what) { if (hasClaims(text)) throw bad((what || '内容') + '里不能有保证类或夸大的用语（例如合格保证、包过、必过、绝对、确保、100%）'); }

// ---- 读取 data/forms.json ----
// 启动时读一次，按下面的规则检查，写错了就抛错（服务器不启动）。
function checkForms(data) {
  const fail = (m) => { throw new Error('data/forms.json：' + m); };
  if (!isObj(data) || !Array.isArray(data.forms) || !data.forms.length) fail('缺少 forms');
  const ids = new Set();
  for (const f of data.forms) {
    const at = (m) => fail((f && f.id) + '：' + m);
    if (!isObj(f) || typeof f.id !== 'string' || !/^[a-z0-9-]{2,40}$/.test(f.id) || ids.has(f.id)) fail('表格 id 无效或重复：' + (f && f.id));
    ids.add(f.id);
    for (const k of ['ja', 'zh', 'office', 'nodeId', 'unverifiedNote']) if (typeof f[k] !== 'string' || !f[k]) at('缺少 ' + k);
    if (typeof f.verified !== 'boolean') at('verified 须为 true 或 false');
    if (!isDate(f.checkedOn) || !isDate(f.nextReviewOn) || f.nextReviewOn < f.checkedOn) at('checkedOn、nextReviewOn 须为日期，复核日不早于核对日');
    if (!Array.isArray(f.src) || !f.src.length || !f.src.every((s) => Array.isArray(s) && s.length === 2 && typeof s[0] === 'string' && /^https:\/\//.test(s[1]))) at('src 须为 [标题, https 地址] 的列表');
    if (!Array.isArray(f.paperOnly) || !Array.isArray(f.sections) || !f.sections.length) at('缺少 paperOnly 或 sections');
    const secs = new Set(f.sections.map((s) => s.id)), keys = new Set();
    if (!Array.isArray(f.fields) || !f.fields.length) at('缺少 fields');
    for (const x of f.fields) {
      const fa = (m) => at((x && x.key) + '：' + m);
      if (!isObj(x) || typeof x.key !== 'string' || !/^[a-z][a-z0-9_]{0,39}$/.test(x.key) || keys.has(x.key)) at('栏目 key 无效或重复：' + (x && x.key));
      keys.add(x.key);
      if (!FIELD_TYPES.includes(x.type)) fa('type 无效');
      if (!secs.has(x.section)) fa('section 不在 sections 里');
      if (typeof x.ja !== 'string' || !x.ja || typeof x.zh !== 'string' || !x.zh) fa('缺少 ja 或 zh');
      if (typeof x.explain !== 'string' || !x.explain.trim()) fa('explain 不能为空');
      if (hasClaims(x.explain) || hasClaims(x.notes || '')) fa('说明里不能有保证类用语');
      if (x.type === 'sensitive') { if (x.input != null) fa('sensitive 栏没有输入框'); continue; }
      if (!INPUTS.includes(x.input)) fa('input 无效');
      if (x.input === 'select' && (!Array.isArray(x.options) || x.options.length < 2)) fa('select 要带 options');
      if (x.type === 'profile' && !PROFILE_KEYS.includes(x.profileKey)) fa('profileKey 只能是 ' + PROFILE_KEYS.join('、'));
      if (x.type !== 'profile' && x.profileKey != null) fa('只有 profile 栏可以带 profileKey');
      if (x.type === 'judgment') {
        if (!Number.isInteger(x.draftMax) || x.draftMax < 100 || x.draftMax > 1200) fa('judgment 要带 draftMax（100 至 1200）');
        if (!Array.isArray(x.ask) || x.ask.length < 3 || x.ask.length > 8 || !x.ask.every((q) => typeof q === 'string' && q && !hasClaims(q))) fa('judgment 要带 3 至 8 个 ask');
      }
    }
  }
  return data;
}
let cache = null;
function loadForms() {
  if (!cache) {
    const data = checkForms(JSON.parse(JSON.stringify(require('../data/forms.json'))));
    cache = { version: data.version, list: data.forms, byId: new Map(data.forms.map((f) => [f.id, f])) };
  }
  return cache;
}
const formOf = (id) => (typeof id === 'string' && loadForms().byId.get(id)) || null;
const fieldOf = (form, key) => (typeof key === 'string' && form.fields.find((x) => x.key === key)) || null;
const editable = (x) => x.type === 'self' || x.type === 'profile';
// 列表用：不带栏目
function formSummary(f) { return { id: f.id, ja: f.ja, zh: f.zh, office: f.office, nodeId: f.nodeId, verified: f.verified, unverifiedNote: f.unverifiedNote, checkedOn: f.checkedOn, fields: f.fields.length }; }

// ---- 新建时按“我的情况”预填 profile 栏 ----
// 状态 profile_unconfirmed（页面上要用户点确认）；取不到的留空并写明理由（status blank）。
function profileValue(x, profile) {
  const p = profile || {};
  if (x.profileKey === 'status') {
    if (p.status === 'spouse') return { blank: '“日本人の配偶者等”还是“永住者の配偶者等”从“我的情况”分不清，请照在留卡自己填写' };
    return STATUS_JA[p.status] ? { v: STATUS_JA[p.status] } : { blank: '“我的情况”里还没有在留资格' };
  }
  return isDate(p[x.profileKey]) ? { v: p[x.profileKey] } : { blank: '“我的情况”里还没有这个日期' };
}
function prefillValues(form, profile, at) {
  const vals = {};
  for (const x of form.fields) {
    if (x.type !== 'profile') continue;
    const r = profileValue(x, profile);
    vals[x.key] = r.v ? { v: r.v, src: 'profile', status: 'profile_unconfirmed', at } : { v: '', src: 'profile', status: 'blank', reason: r.blank, at };
  }
  return vals;
}

// ---- 用户的值 ----
// patch：{ key: { value } | { blank: true, reason } | { confirm: true } | null }。source：page 或 assistant。current：草稿现在的 vals。
// 返回 { set, cleared }。judgment、sensitive 栏一律拒绝；值和理由都过敏感检查，多行的栏另过要配慮的检查。
function validateValues(form, patch, source, current, at) {
  if (!isObj(patch)) throw bad('values 须为对象');
  if (!SOURCES.includes(source)) throw new Error('source 无效');
  const set = {}, cleared = [];
  for (const [k, x] of Object.entries(patch)) {
    const f = fieldOf(form, k);
    if (!f) throw bad('没有这一栏：' + k);
    if (f.type === 'judgment') throw bad(f.ja + '：' + JUDGMENT_TEXT);
    if (f.type === 'sensitive') throw bad(f.ja + '：' + PAPER_TEXT);
    if (x === null) { cleared.push(k); continue; }
    if (!isObj(x)) throw bad(f.ja + '：须为 { value } 或 { blank, reason }');
    for (const kk of Object.keys(x)) if (!['value', 'blank', 'reason', 'confirm'].includes(kk)) throw bad('未知字段：' + k + '.' + kk);
    if (x.confirm === true) {
      const cur = current && current[k];
      if (f.type !== 'profile' || !cur || cur.status !== 'profile_unconfirmed') throw bad(f.ja + '：没有待确认的预填值');
      set[k] = { v: cur.v, src: 'profile', status: 'provided', at };
      continue;
    }
    if (x.blank === true) {
      const r = typeof x.reason === 'string' ? x.reason.trim() : '';
      if (!r || r.length > REASON_MAX) throw bad(f.ja + '：空着的理由须为1至' + REASON_MAX + '字');
      assertFormText(r, f.ja); assertNoCare(r, f.ja);
      set[k] = { v: '', src: source, status: 'blank', reason: r, at };
      continue;
    }
    const max = f.input === 'textarea' ? TEXTAREA_MAX : VALUE_MAX;
    const v = typeof x.value === 'string' ? x.value.trim() : null;
    if (!v || v.length > max) throw bad(f.ja + '：须为1至' + max + '字');
    if (f.input === 'date' && !isDate(v)) throw bad(f.ja + '：须为 YYYY-MM-DD，且是真实存在的日期');
    if (f.input === 'select' && !f.options.includes(v)) throw bad(f.ja + '：须为 ' + f.options.join('、') + ' 之一');
    assertFormText(v, f.ja);
    if (f.input === 'textarea') assertNoCare(v, f.ja);
    set[k] = { v, src: source, status: 'provided', at };
  }
  return { set, cleared };
}

// 页面上自己先回答的问题（judgment 栏的 ask）：{ field: ['答案', ...] }，和 ask 一一对应，空字符串表示没答。存在 vals['_ask:<field>']。
function validateAsks(form, asks, at) {
  if (!isObj(asks)) throw bad('asks 须为对象');
  const out = {};
  for (const [k, a] of Object.entries(asks)) {
    const f = fieldOf(form, k);
    if (!f || f.type !== 'judgment') throw bad('asks 只能用在需要写稿的栏目：' + k);
    if (!Array.isArray(a) || a.length > f.ask.length || !a.every((x) => typeof x === 'string' && x.length <= VALUE_MAX)) throw bad(f.ja + '：每个问题的回答须为' + VALUE_MAX + '字以内');
    a.forEach((x) => { assertFormText(x, f.ja); assertNoCare(x, f.ja); });
    out['_ask:' + k] = { a: a.map((x) => x.trim()), at };
  }
  return out;
}

// ---- 判断栏的稿（助手写，save_form_drafts） ----
// 每次调用写一个写法（一次写三个日中两份会超出模型的输出上限）。input：{ field, facts?, addFacts?, gaps?, option, replace?, replaceN? }
// - 第一次（或 replace: true）：facts（1 至 20 条，每条 { text, from }）、gaps 和第 1 个写法，原来的选择和意见清空；
// - 之后每次追加一个写法，最多 3 个；replaceN: n 只替换第 n 个（用户按意见要求重写时），选择和意见保留；addFacts 追加事实。
// 每个写法是 { approach, strengths, risks, points[], sentences: [{ ja, zh, relies: [事实下标] }] }：每句至少依据一条事实，
// 句子里的数字（年份、金额、年数、人数）都要在它依据的事实原文里出现。ja、zh 全文由这里拼接。
// from：'chat'（用户在对话里说的）、'value:<key>'（那一栏必须是已提供）或 'ask:<n>'（页面上自己回答的第 n 题，从 0 数）。
// 句子和事实里的数字。汉字数字（二〇一九、十年、三人、一千万円、令和五年、两年）也换成阿拉伯数字再比对，正式的日文文书常用汉字数字；
// 数字后面接的“十、百、千、万、億”一并算进去（300万 → 3000000，和“三百万”一样），写法不同也能对上。
// 不当成数字的：单独的“一”（同一家、一日も早く、一般……），后面接“年”“か月”“个月”时除外；“十分”“万全”“万一”。“元年”当成 1 年；“半”（半年、一年半）不换算。
const KD = { '〇': 0, '零': 0, '一': 1, '二': 2, '两': 2, '兩': 2, '三': 3, '四': 4, '五': 5, '六': 6, '七': 7, '八': 8, '九': 9 };
const KM = { '十': 10, '百': 100, '千': 1000 }, KB = { '万': 1e4, '萬': 1e4, '億': 1e8, '亿': 1e8 };
function numValue(lead, run) {
  if (lead == null && ![...run].some((c) => KM[c] || KB[c])) return [...run].map((c) => KD[c]).join('');
  let total = 0, sec = 0, cur = lead;
  for (const c of run) {
    if (c in KD) cur = KD[c];
    else if (KM[c]) { sec += (cur == null ? 1 : cur) * KM[c]; cur = null; }
    else { const v = sec + (cur || 0); total += (v || 1) * KB[c]; sec = 0; cur = null; }
  }
  return String(Math.round((total + sec + (cur || 0)) * 1000) / 1000);
}
const nums = (s) => {
  const t = nfkc(s).replace(/元年/g, '1年').replace(/十分|万全|万一|万が一/g, ' '), out = [];
  for (const m of t.matchAll(/(\d+(?:[.,]\d+)*)([十百千万萬億亿]*)|[〇零一二两兩三四五六七八九十百千万萬億亿]+/g)) {
    if (m[1] != null) { const n = m[1].replace(/,/g, ''); out.push(m[2] ? numValue(Number(n), m[2]) : n); continue; }
    const run = m[0];
    if (run === '一' && !/^(?:年|か月|ヶ月|ケ月|カ月|个月|個月)/.test(t.slice(m.index + 1, m.index + 3))) continue;
    out.push(numValue(null, run));
  }
  return out;
};
function factsOf(list, min, form, field, vals) {
  if (!Array.isArray(list) || list.length < min) throw bad('facts 须为' + min + '至' + FACTS_MAX + '条');
  return list.map((x, i) => {
    const o = typeof x === 'string' ? { text: x } : x;
    if (!isObj(o) || typeof o.text !== 'string' || !o.text.trim() || o.text.length > 200) throw bad('第' + (i + 1) + '条事实须为1至200字');
    const from = o.from == null ? 'chat' : o.from;
    let m;
    if (from === 'chat') { /* 用户在对话里说的 */ } else if (typeof from === 'string' && (m = /^value:([a-z0-9_]+)$/.exec(from))) {
      const cur = vals && vals[m[1]];
      if (!fieldOf(form, m[1]) || !cur || cur.status !== 'provided') throw bad('第' + (i + 1) + '条事实的来源 ' + from + ' 那一栏还没有已提供的值');
    } else if (typeof from === 'string' && (m = /^ask:(\d+)$/.exec(from))) {
      const a = vals && vals['_ask:' + field.key];
      if (!a || !a.a[+m[1]]) throw bad('第' + (i + 1) + '条事实的来源 ' + from + ' 用户在页面上没有回答这一题');
    } else throw bad('第' + (i + 1) + '条事实的 from 须为 chat、value:<栏目> 或 ask:<题号>');
    assertFormText(o.text, '事实'); assertNoCare(o.text, '事实');
    return { text: o.text.trim(), from };
  });
}
function gapsOf(list) {
  if (list == null) return [];
  if (!Array.isArray(list) || list.length > GAPS_MAX || !list.every((x) => typeof x === 'string' && x.trim() && x.length <= 200)) throw bad('gaps 须为0至' + GAPS_MAX + '条、每条200字以内');
  list.forEach((x) => { assertFormText(x, '缺的事实'); assertNoCare(x, '缺的事实'); });
  return list.map((x) => x.trim());
}
function optionOf(o, facts, max) {
  if (!isObj(o)) throw bad('option 须为对象（每次写一个写法）');
  const txt = (k, label, lim) => { if (typeof o[k] !== 'string' || !o[k].trim() || o[k].length > lim) throw bad(label + '须为1至' + lim + '字'); assertFormText(o[k], label); assertNoClaimsHere(o[k], label); return o[k].trim(); };
  const out = { approach: txt('approach', '思路', 200), strengths: txt('strengths', '长处', 200), risks: txt('risks', '风险', 200) };
  if (!Array.isArray(o.points) || !o.points.length || o.points.length > 5) throw bad('points 须为1至5条');
  out.points = o.points.map((p) => { if (typeof p !== 'string' || !p.trim() || p.length > 100) throw bad('每条要点须为1至100字'); assertFormText(p, '要点'); assertNoClaimsHere(p, '要点'); return p.trim(); });
  if (!Array.isArray(o.sentences) || !o.sentences.length || o.sentences.length > SENTENCES_MAX) throw bad('sentences 须为1至' + SENTENCES_MAX + '句');
  const relied = new Set();
  out.sentences = o.sentences.map((s, i) => {
    const at = '第' + (i + 1) + '句';
    if (!isObj(s) || typeof s.ja !== 'string' || !s.ja.trim() || typeof s.zh !== 'string' || !s.zh.trim()) throw bad(at + '要有 ja 和 zh');
    if (!Array.isArray(s.relies) || !s.relies.length || new Set(s.relies).size !== s.relies.length || !s.relies.every((r) => Number.isInteger(r) && r >= 0 && r < facts.length)) throw bad(at + '的 relies 须为不重复的事实下标（0 至 ' + (facts.length - 1) + '），每句至少依据一条事实');
    for (const [t, lang] of [[s.ja, '日文'], [s.zh, '中文']]) { assertFormText(t, at); assertNoApprovalPromise(t, at + lang); assertNoCare(t, at); }
    // 数字检查：句子里的每个数字都要在它依据的事实原文里出现，模型不能自己算出或补上年份、金额、年数
    const have = new Set(s.relies.flatMap((r) => nums(facts[r].text)));
    const miss = nums(s.ja + ' ' + s.zh).filter((n) => !have.has(n));
    if (miss.length) throw bad(at + '的数字在事实里找不到（' + [...new Set(miss)].join('、') + '）：只能用用户说过的数字，缺的写进 gaps');
    s.relies.forEach((r) => relied.add(r));
    return { ja: s.ja.trim(), zh: s.zh.trim(), relies: s.relies.slice() };
  });
  out.ja = out.sentences.map((s) => s.ja).join('');
  out.zh = out.sentences.map((s) => s.zh).join('');
  if (out.ja.length > max || out.zh.length > max) throw bad('日文和中文各须在' + max + '字以内（这一栏的上限）');
  // 思路、长处、风险、要点在行政书士确认之前也给用户看：不能照抄稿的句子，也不能是日文句子（用中文写），免得全文从这里漏给用户
  const self = [{ options: [{ ja: out.ja, zh: out.zh }] }];
  for (const [t, label] of [[out.approach, '思路'], [out.strengths, '长处'], [out.risks, '风险']].concat(out.points.map((p) => [p, '要点']))) {
    if (leaksDraftText(t, self)) throw bad(label + '不能照抄稿的句子：只写思路和要点，全文由行政书士确认后才给用户看');
    if ((squash(t).match(/[぀-ヿ]/g) || []).length >= KANA_MAX) throw bad(label + '请用中文写，不要写日文的句子（日文的稿只放在 sentences 里）');
  }
  out.relies = [...relied].sort((a, b) => a - b);
  return out;
}
// 返回这一栏新的 judgment 条目
function applyDraft(form, judgment, vals, input, at) {
  if (!isObj(input)) throw bad('参数须为对象');
  const f = fieldOf(form, input.field);
  if (!f) throw bad('没有这一栏：' + input.field);
  if (f.type === 'sensitive') throw bad(f.ja + '：' + PAPER_TEXT);
  if (f.type !== 'judgment') throw bad(f.ja + '：这一栏是本人的事实，用 save_form_values 记，不写稿');
  const cur = judgment && judgment[f.key], fresh = !cur || input.replace === true;
  let facts, gaps, options;
  if (fresh) {
    if (input.replaceN != null) throw bad('这一栏还没有写法，不能 replaceN');
    facts = factsOf(input.facts, 1, form, f, vals); gaps = gapsOf(input.gaps); options = [];
  } else {
    if (input.facts != null) throw bad('这一栏已经有事实清单了：要整栏重写请带 replace: true，要补充事实用 addFacts');
    facts = cur.facts.concat(input.addFacts == null ? [] : factsOf(input.addFacts, 0, form, f, vals));
    gaps = input.gaps != null ? gapsOf(input.gaps) : cur.gaps; options = cur.options.slice();
  }
  if (facts.length > FACTS_MAX) throw bad('事实最多' + FACTS_MAX + '条');
  const o = optionOf(input.option, facts, f.draftMax);
  if (input.replaceN != null) {
    if (!Number.isInteger(input.replaceN) || input.replaceN < 1 || input.replaceN > options.length) throw bad('replaceN 须为 1 至 ' + options.length);
    options[input.replaceN - 1] = Object.assign({ n: input.replaceN }, o);
  } else {
    if (options.length >= OPTIONS_MAX) throw bad('这一栏已经有' + OPTIONS_MAX + '个写法了；要替换其中一个请带 replaceN');
    options.push(Object.assign({ n: options.length + 1 }, o));
  }
  return { facts, gaps, options, pick: fresh ? null : cur.pick, comment: fresh ? '' : cur.comment, factsOk: fresh ? [] : cur.factsOk || [], by: 'assistant', at };
}
// 用户的选择和意见：{ field: { pick: n|null, comment } }；事实的勾选：{ field: [下标] }
function applyPicks(form, judgment, picks, at) {
  if (!isObj(picks)) throw bad('picks 须为对象');
  const out = {};
  for (const [k, p] of Object.entries(picks)) {
    const f = fieldOf(form, k), j = judgment[k];
    if (!f || f.type !== 'judgment' || !j || !j.options.length) throw bad('这一栏还没有写法：' + k);
    if (!isObj(p) || (p.pick !== null && (!Number.isInteger(p.pick) || p.pick < 1 || p.pick > j.options.length))) throw bad(f.ja + '：pick 须为 1 至 ' + j.options.length + ' 或 null');
    const c = p.comment == null ? '' : p.comment;
    if (typeof c !== 'string' || c.length > COMMENT_MAX) throw bad(f.ja + '：意见须为' + COMMENT_MAX + '字以内');
    assertFormText(c, '意见'); assertNoCare(c, '意见');
    out[k] = Object.assign({}, j, { pick: p.pick, comment: c.trim(), at });
  }
  return out;
}
function applyFactsOk(form, judgment, factsOk) {
  if (!isObj(factsOk)) throw bad('factsOk 须为对象');
  const out = {};
  for (const [k, list] of Object.entries(factsOk)) {
    const j = judgment[k];
    if (!j) throw bad('这一栏还没有事实清单：' + k);
    if (!Array.isArray(list) || new Set(list).size !== list.length || !list.every((i) => Number.isInteger(i) && i >= 0 && i < j.facts.length)) throw bad('factsOk 须为事实的下标');
    out[k] = Object.assign({}, j, { factsOk: list.slice().sort((a, b) => a - b) });
  }
  return out;
}

// ---- 交给行政书士的快照 ----
// 敏感栏只写“纸面填写”，不带值；不带用户 id、草稿 id 和概况的其他内容。超过 SNAPSHOT_MAX_BYTES 就 422。
function judgmentIncomplete(form, draft) { return form.fields.filter((f) => f.type === 'judgment' && draft.judgment[f.key] && draft.judgment[f.key].options.length < OPTIONS_MIN).map((f) => f.ja); }
function buildSnapshot(form, draft, now) {
  const vals = draft.vals || {}, judgment = draft.judgment || {};
  const snap = { v: 1, formId: form.id, ja: form.ja, zh: form.zh, formCheckedOn: draft.formCheckedOn, verified: form.verified, unverifiedNote: form.unverifiedNote, takenAt: new Date(now).toISOString(), draftVersion: draft.version, notice: SNAPSHOT_NOTICE, paperOnly: form.paperOnly.slice(),
    fields: form.fields.filter((f) => f.type !== 'judgment').map((f) => {
      const base = { key: f.key, ja: f.ja, zh: f.zh, type: f.type };
      if (f.type === 'sensitive') return Object.assign(base, { status: 'paper' });
      const v = vals[f.key];
      if (!v) return Object.assign(base, { status: 'empty' });
      return Object.assign(base, v.status === 'blank' ? { status: 'blank', reason: v.reason, src: v.src } : { value: v.v, src: v.src, status: v.status });
    }),
    judgment: form.fields.filter((f) => f.type === 'judgment').map((f) => {
      const j = judgment[f.key], a = vals['_ask:' + f.key], ok = new Set((j && j.factsOk) || []);
      return { key: f.key, ja: f.ja, zh: f.zh, answers: f.ask.map((q, i) => ({ q, a: (a && a.a[i]) || '' })).filter((x) => x.a),
        facts: j ? j.facts.map((x, i) => ({ text: x.text, from: x.from, userConfirmed: ok.has(i) })) : [], gaps: j ? j.gaps.slice() : [],
        options: j ? j.options.map((o) => ({ n: o.n, approach: o.approach, strengths: o.strengths, risks: o.risks, points: o.points.slice(), relies: o.relies.slice(), sentences: o.sentences.map((s) => Object.assign({}, s)), ja: o.ja, zh: o.zh })) : [],
        userPick: j ? j.pick : null, userComment: j ? j.comment : '' };
    }) };
  if (Buffer.byteLength(JSON.stringify(snap)) > SNAPSHOT_MAX_BYTES) throw bad('文书准备的内容太长，发不出去，请删掉一些再发');
  return snap;
}
// 发咨询时预填的摘要（用户可以改）
function summaryOf(form, draft) {
  const fs = form.fields.filter(editable), vals = draft.vals || {};
  const provided = fs.filter((f) => vals[f.key] && vals[f.key].status === 'provided').length, blank = fs.filter((f) => !vals[f.key] || vals[f.key].status !== 'provided').length;
  const js = form.fields.filter((f) => f.type === 'judgment' && draft.judgment[f.key] && draft.judgment[f.key].options.length);
  const notes = js.map((f) => draft.judgment[f.key]).filter((j) => j.pick || j.comment).map((j, i) => (j.pick ? '选第' + j.pick + '个写法' : '') + (j.comment ? '，' + j.comment : '')).join('；');
  return '文书准备：' + form.ja + '；已提供 ' + provided + ' 栏、空着或待确认 ' + blank + ' 栏、判断栏 ' + js.length + ' 个（各附 2 至 3 个写法）；我的意见：' + (notes || '无') + '。请帮我确认和完成正式文书。';
}

// ---- 行政书士的确认（工作台） ----
// body：{ fields?: { key: { status, value?, note? } | null }, judgment?: { key: { basedOn, text, status, note? } | null }, note? }，按 key 合并进 cur。
function validateReview(snapshot, cur, b) {
  if (!isObj(b)) throw bad('须为对象');
  for (const k of Object.keys(b)) if (!['fields', 'judgment', 'note'].includes(k)) throw bad('未知字段：' + k);
  const out = { fields: Object.assign({}, cur.fields), judgment: Object.assign({}, cur.judgment), note: cur.note || '' };
  const txt = (s, max, what, ja) => { if (s == null || s === '') return ''; if (typeof s !== 'string' || s.length > max) throw bad(what + '须为' + max + '字以内'); assertFormText(s, what); if (ja) assertNoApprovalPromise(s, what); else assertNoClaimsHere(s, what); return s.trim(); };
  if (b.fields != null) {
    if (!isObj(b.fields)) throw bad('fields 须为对象');
    for (const [k, x] of Object.entries(b.fields)) {
      const f = snapshot.fields.find((y) => y.key === k);
      if (!f) throw bad('快照里没有这一栏：' + k);
      if (f.type === 'sensitive') throw bad(f.ja + '：' + PAPER_TEXT);
      if (x === null) { delete out.fields[k]; continue; }
      if (!isObj(x) || !REVIEW_STATUS.includes(x.status)) throw bad(f.ja + '：status 须为 ' + REVIEW_STATUS.join('、'));
      const r = { status: x.status };
      if (x.status === 'corrected') { if (typeof x.value !== 'string' || !x.value.trim() || x.value.length > VALUE_MAX * 2) throw bad(f.ja + '：更正后的值须为1至' + VALUE_MAX * 2 + '字'); r.value = txt(x.value, VALUE_MAX * 2, f.ja); }
      const n = txt(x.note, 300, f.ja + '的备注'); if (n) r.note = n;
      out.fields[k] = r;
    }
  }
  if (b.judgment != null) {
    if (!isObj(b.judgment)) throw bad('judgment 须为对象');
    for (const [k, x] of Object.entries(b.judgment)) {
      const j = snapshot.judgment.find((y) => y.key === k);
      if (!j) throw bad('快照里没有这一栏：' + k);
      if (x === null) { delete out.judgment[k]; continue; }
      if (!isObj(x) || !['confirmed', 'todo'].includes(x.status)) throw bad(j.ja + '：status 须为 confirmed 或 todo');
      if (x.basedOn != null && (!Number.isInteger(x.basedOn) || !j.options.some((o) => o.n === x.basedOn))) throw bad(j.ja + '：basedOn 须为写法的编号');
      const r = { status: x.status, basedOn: x.basedOn == null ? null : x.basedOn, text: txt(x.text, 4000, j.ja + '确认后的文字', true) };
      const n = txt(x.note, 300, j.ja + '的备注'); if (n) r.note = n;
      if (r.status === 'confirmed' && !r.text) throw bad(j.ja + '：确认时要写上确认后的文字');
      out.judgment[k] = r;
    }
  }
  if (b.note != null) out.note = txt(b.note, 1000, '整体备注');
  return out;
}
// 确认之前缺的：非 sensitive 栏都要有状态；判断栏要有确认后的文字，或者是带备注的“待补全”
function reviewMissing(snapshot, r) {
  const miss = snapshot.fields.filter((f) => f.type !== 'sensitive' && !r.fields[f.key]).map((f) => f.ja);
  for (const j of snapshot.judgment) { const x = r.judgment[j.key]; if (!x || !(x.text || (x.status === 'todo' && x.note))) miss.push(j.ja); }
  return miss;
}

// ---- 给用户看的 ----
// 一致性提醒（只读，不下判断）：日期的先后、转入的期限（引擎 1-1 的规则）、和“我的情况”不一致、还没填的栏。只说“请确认”，不说应该填什么。
function checksOf(form, draft, profile, today) {
  const vals = draft.vals || {}, v = (k) => vals[k] && vals[k].status === 'provided' ? vals[k].v : null, out = [];
  for (const f of form.fields) {
    if (f.input !== 'date' || !v(f.key)) continue;
    if (/birth/.test(f.key) && v(f.key) > today) out.push(f.ja + '（' + f.zh + '）晚于今天，请确认');
  }
  const exp = v('current_expiry') || v('expiry');
  if (exp && exp < today) out.push('在留期满日已经过了，请确认日期，并尽快问行政书士');
  if (exp && v('passport_expiry') && v('passport_expiry') < exp) out.push('护照有效期早于在留期满日，请确认');
  if (v('move_date')) {
    const e = createEngine({ profile: { status: 'work', addr: v('move_date') }, now: today }), due = e.compute()['1-1'].due;
    if (due) out.push('转入的期限按 1-1 是 ' + e.fmt(due) + '（开始住的日期起 14 天内）' + (e.days(e.today(), due) < 0 ? '；今天已经过了这一天，请尽快问窗口' : '，请确认'));
  }
  for (const f of form.fields) {
    if (f.type !== 'profile' || !vals[f.key] || vals[f.key].status !== 'provided') continue;
    const p = profileValue(f, profile);
    if (p.v && p.v !== vals[f.key].v) out.push(f.ja + '：和“我的情况”里的（' + p.v + '）不一样，请确认哪个对');
  }
  const left = form.fields.filter((f) => editable(f) && !vals[f.key]).length;
  if (left) out.push('还有 ' + left + ' 栏没填（不确定的可以勾“先空着”并写理由）');
  return out;
}
// reviews：store.formReviewsOfDraft 的结果 [{ inquiryId, providerName, status, snapshot, review }]
function userView(form, draft, reviews, policy, opts) {
  policy = policy || FORM_POLICY; opts = opts || {};
  const full = policy.draftTextToUser === 'always', vals = draft.vals || {};
  const values = {};
  for (const f of form.fields) {
    if (f.type === 'sensitive') values[f.key] = { status: 'paper' };
    else if (f.type === 'judgment') values[f.key] = { status: 'pro' };
    else if (vals[f.key]) values[f.key] = Object.assign({ v: vals[f.key].v, src: vals[f.key].src, status: vals[f.key].status }, vals[f.key].reason ? { reason: vals[f.key].reason } : {});
    else values[f.key] = { status: 'empty' };
  }
  const judgment = {}, asks = {};
  for (const f of form.fields.filter((x) => x.type === 'judgment')) {
    const a = vals['_ask:' + f.key]; asks[f.key] = f.ask.map((q, i) => (a && a.a[i]) || '');
    const j = draft.judgment[f.key];
    if (!j) continue;
    const ok = new Set(j.factsOk || []);
    judgment[f.key] = { facts: j.facts.map((x, i) => ({ text: x.text, from: x.from, ok: ok.has(i) })), gaps: j.gaps.slice(), pick: j.pick, comment: j.comment, incomplete: j.options.length < OPTIONS_MIN,
      options: j.options.map((o) => Object.assign({ n: o.n, approach: o.approach, strengths: o.strengths, risks: o.risks, points: o.points.slice(), reliesText: o.relies.map((r) => j.facts[r].text),
        // 用户看不到全文时也能核对：每句依据了哪几条事实（只列事实原文），稿里出现了哪些数字
        factsUsed: o.sentences.map((s, i) => ({ n: i + 1, facts: s.relies.map((r) => j.facts[r].text) })), numbersUsed: [...new Set(nums(o.ja + ' ' + o.zh))] }, full ? { ja: o.ja, zh: o.zh } : {})) };
  }
  const rv = (reviews || []).map((x) => {
    const r = x.review, conf = !!(r && r.confirmedAt), snap = x.snapshot || { fields: [], judgment: [] };
    const out = { inquiryId: x.inquiryId, provider: x.providerName, inquiryStatus: x.status, takenAt: snap.takenAt, snapshotVersion: snap.draftVersion, confirmed: conf };
    if (!conf) return out;
    // 确认之后用户又改过的栏：这一栏的确认不算数
    const changed = snap.fields.filter((f) => f.type !== 'sensitive' && JSON.stringify([f.value || '', f.status]) !== JSON.stringify([(vals[f.key] && vals[f.key].v) || '', vals[f.key] ? vals[f.key].status : 'empty'])).map((f) => f.key);
    return Object.assign(out, { confirmedAt: r.confirmedAt, by: r.confirmedBy, note: r.note || '', stale: draft.version > snap.draftVersion, changed, fields: r.fields, judgment: confirmedJudgment(r.judgment) });
  });
  const view = { id: draft.id, formId: form.id, version: draft.version, updatedAt: draft.updatedAt, values, asks, judgment, reviews: rv, policy: policy.draftTextToUser, checks: checksOf(form, draft, opts.profile, opts.today || new Date().toISOString().slice(0, 10)) };
  view.sheet = sheetText(form, view);
  return view;
}
// 行政书士的判断栏核对给用户看的部分：只有 confirmed 的带文字；todo（待补全）只给状态和备注，工作中的文字（可能是贴进去还没改完的 AI 稿）不给
function confirmedJudgment(j) {
  return Object.fromEntries(Object.entries(j || {}).map(([k, x]) => [k, x && x.status === 'confirmed' ? x : Object.assign({ status: x ? x.status : 'todo', basedOn: x ? x.basedOn : null }, x && x.note ? { note: x.note } : {})]));
}
// 基础资料表：纯文本，中日对照，不排版成官方样式。第一行是 SHEET_LABEL。
function sheetText(form, view) {
  const L = [SHEET_LABEL, '', form.ja + '（' + form.zh + '）', '提交到：' + form.office];
  if (!form.verified) L.push(form.unverifiedNote);
  L.push('纸面上填写的部分：' + form.paperOnly.join('、'), '', '栏目 ｜ 中文 ｜ 你提供的 ｜ 来源 ｜ 状态');
  for (const f of form.fields) {
    const v = view.values[f.key] || {};
    if (f.type === 'judgment') {
      const j = view.judgment[f.key];
      L.push(f.ja + ' ｜ ' + f.zh + ' ｜ ' + (j ? '助手写的 ' + j.options.length + ' 个写法' + (j.pick ? '，你选了第 ' + j.pick + ' 个' : '') : '还没有写法') + ' ｜ 助手根据你说的事实 ｜ 待行政书士');
      if (j) j.options.forEach((o) => L.push('　写法' + o.n + '：' + o.approach + '；要点：' + o.points.join('；')));
      continue;
    }
    const st = v.status === 'blank' ? '空着：' + v.reason : LABEL.status[v.status] || '';
    L.push(f.ja + ' ｜ ' + f.zh + ' ｜ ' + (v.status === 'paper' ? PAPER_TEXT : v.v || '') + ' ｜ ' + (LABEL.src[v.src] || '') + ' ｜ ' + st);
  }
  for (const r of view.reviews || []) {
    if (!r.confirmed) continue;
    L.push('', '经行政书士【' + r.by.name + '】确认（' + String(r.confirmedAt).slice(0, 10) + '）' + (r.changed && r.changed.length ? '。确认之后你又改过：' + r.changed.map((k) => (fieldOf(form, k) || {}).ja || k).join('、') + '，这几栏未经确认' : ''));
    for (const [k, x] of Object.entries(r.judgment || {})) {
      const ja = (fieldOf(form, k) || {}).ja || k;
      if (x.status === 'confirmed' && x.text) L.push(ja + '（确认后的全文）：', x.text);
      else if (x.status === 'todo') L.push(ja + '：行政书士标为待补全，还没有确认后的文字' + (x.note ? '（备注：' + x.note + '）' : ''));
    }
  }
  L.push('', '正式文书由行政书士确认和制作。');
  return L.join('\n');
}

// ---- 聊天的泄露兜底 ----
// 回答里出现了稿子的句子（15 字以上，NFKC、去空白后比对，日文和中文都查），就算泄露。drafts：judgment 条目的列表。
function leaksDraftText(reply, drafts) {
  if (typeof reply !== 'string' || !reply) return false;
  const r = squash(reply);
  for (const j of drafts || []) for (const o of (j && j.options) || []) for (const t of [o.ja, o.zh]) {
    for (const s of String(t || '').split(/[。．！？!?\n]/)) { const x = squash(s); if (x.length >= 15 && r.includes(x)) return true; }
  }
  return false;
}
// 连续的日文段落（假名加汉字，去掉空白后）超过 200 字，并且假名占两成以上（中文的回答没有假名）：分类为 D 的回答里出现时也当成泄露
function longJapanese(reply) {
  for (const run of squash(reply || '').split(/[^぀-ヿ一-鿿々〆ー、。「」（）()・0-9]+/)) {
    if (run.length > 200 && (run.match(/[぀-ヿ]/g) || []).length >= run.length * 0.2) return true;
  }
  return false;
}
// 存进对话历史的 save_form_drafts 参数：全文已经在 form_drafts 表里，历史里只留编号（HISTORY_BYTES 有上限）
function compactToolInput(name, input) {
  if (name !== 'save_form_drafts' || !isObj(input)) return input;
  return Object.assign({ formId: typeof input.formId === 'string' ? input.formId.slice(0, 40) : '', draftId: typeof input.draftId === 'string' ? input.draftId.slice(0, 40) : '', field: typeof input.field === 'string' ? input.field.slice(0, 40) : '', stored: true }, Number.isInteger(input.replaceN) ? { replaceN: input.replaceN } : {});
}

module.exports = { FORM_POLICY, FIELD_TYPES, VALUE_STATUS, SOURCES, REVIEW_STATUS, SHEET_LABEL, PAPER_TEXT, JUDGMENT_TEXT, CARE_TEXT, DRAFT_HIDDEN_TEXT, SNAPSHOT_NOTICE, FORM_DRAFTS_MAX, VALUE_MAX, TEXTAREA_MAX, REASON_MAX, SNAPSHOT_MAX_BYTES, OPTIONS_MIN, OPTIONS_MAX, STATUS_JA,
  checkForms, loadForms, formOf, fieldOf, formSummary, prefillValues, validateValues, validateAsks, applyDraft, applyPicks, applyFactsOk, judgmentIncomplete, buildSnapshot, summaryOf, validateReview, reviewMissing, checksOf, userView, sheetText,
  findFormSensitive, assertFormText, findCareInfo, hasApprovalPromise, assertNoApprovalPromise, leaksDraftText, longJapanese, compactToolInput };
