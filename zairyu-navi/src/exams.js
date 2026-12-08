// 日语考试：考试资料（data/exams.json）、考试计划的日期、考试结果的校验和“用结果更新我的情况”。纯逻辑，不碰数据库。
// 引擎（src/engine.js）要用这里的日期算提醒，所以这里不能反过来 require 引擎（会循环）：上线规则里“隐去数字”的那一步由引擎把 hideRow 传进来（loadExams(hideRow)），不在这里另写一遍。
// 合规（README“日语考试”）：
// - 资料全部待核实（v=0）：页面和助手照标“待核实，请以官网为准”；资料里没有的日期不编，由用户自己填（src: 'user'）。
// - 用户点“我核对过官网”的资料日期记为 { src: 'user', from: 'data' }，页面和邮件写“你核对官网后记下的”。
// - 不记受验番号：备注 60 字以内，过敏感号码检查，不收 7 位以上连着的数字和“受験番号、准考证号”一类的字眼；请求里出现这类字段名直接 422。
// - 考试结果只在 JLPT 合格时改“我的情况”里的日语水平（BJT 能否加分待确认，见 C5）；比原来低的不自动改，先问用户；积分条件（cond）用户没填过的不替他填（review 12）。
const { HttpError, isDate, assertNoSensitive } = require('./validate');
const RAW = require('../data/exams.json');

// 计划里的几个日子（顺序就是时间线的顺序）
const DATE_KEYS = ['applyOpen', 'applyClose', 'exam', 'result', 'cert'];
const DATE_LABEL = { applyOpen: '报名开始', applyClose: '报名截止', exam: '考试日', result: '发布成绩', cert: '收到证明书' };
const PASSED = ['yes', 'no', 'na'];
const PLANS_MAX = 10, RESULTS_MAX = 30, NOTE_MAX = 60;
// 不收这些字段名（受验番号之类）
const FORBIDDEN_KEYS = /受験番号|受验番号|准考证|examNo|ticket|my.?number|passport/i;
// 备注里不写受验番号
const TICKET_WORDS = /受験番号|受验番号|受験票|受验票|准考证|准考證|考号|examinee|ticket/i;
const KANJI_DIGIT = { '〇': '0', '零': '0', '一': '1', '二': '2', '三': '3', '四': '4', '五': '5', '六': '6', '七': '7', '八': '8', '九': '9' };
const digitsRun = (t) => /\d{7,}/.test(String(t).normalize('NFKC').replace(/[〇零一二三四五六七八九]/g, (c) => KANJI_DIGIT[c]).replace(/(?<=\d)(?:[^\p{L}\d]|ー)+(?=\d)/gu, ''));

// 按上线规则处理过的资料：待核实又涉及法定期限、在留资格条件的行隐去数字（hideRow 由引擎给）；每个考试、每种学法带已核实、待核实的行数
function loadExams(hideRow) {
  const d = JSON.parse(JSON.stringify(RAW));
  const fix = (x) => { const un = x.rows.filter((r) => !r[2]).length; x.unverified = un; x.verifiedN = x.rows.length - un; x.rows = x.rows.map((r) => (hideRow ? hideRow(r) : r)); return x; };
  d.exams.forEach(fix); d.routes.forEach(fix);
  return d;
}
function examOf(data, id) { return (typeof id === 'string' && data.exams.find((e) => e.id === id)) || null; }
function sessionOf(exam, sid) { return (exam && typeof sid === 'string' && exam.sessions.find((s) => s.id === sid)) || null; }
function rowOf(exam, key) { const r = exam && exam.rows.find((x) => x[0] === key); return r ? { key: r[0], text: r[1], verified: !!r[2], hidden: /^待核实：/.test(r[1]) } : null; }
// 引用一行：待核实的带【待核实】（隐去数字的行原文已以“待核实：”开头）
function tagged(r) { return !r ? '' : r.verified || r.hidden ? r.text : '【待核实】' + r.text; }

// 目标（target）：只收这个考试的级别（N1…）或分数范围里的整数，没有自由文字（review 14）
function targetOf(exam, v) {
  if (v == null || v === '') return null;
  const sc = exam.scale || {};
  if (sc.kind === 'level' && typeof v === 'string' && sc.levels.includes(v.toUpperCase())) return v.toUpperCase();
  const range = sc.kind === 'score' ? sc : sc.score;
  if (range && /^\d{1,4}$/.test(String(v)) && +v >= range.min && +v <= range.max) return String(+v);
  throw new HttpError(422, 'target 须为' + (sc.kind === 'level' ? ' ' + sc.levels.join('、') + ' 之一' : '') + (range ? (sc.kind === 'level' ? '或' : '') + ' ' + range.min + ' 至 ' + range.max + ' 之间的分数' : '') + (sc.kind === 'none' ? '空（这个考试没有级别和分数的资料）' : ''));
}
const yearOk = (s, todayIso) => { const y = +s.slice(0, 4), t = +todayIso.slice(0, 4); return y >= t - 1 && y <= t + 5; };
// 用户自己填的日期：{ key: 'YYYY-MM-DD' 或 ''（清掉） }
function userDates(dates, todayIso) {
  if (dates == null) return {};
  if (typeof dates !== 'object' || Array.isArray(dates)) throw new HttpError(422, 'dates 须为对象');
  const out = {};
  for (const k of Object.keys(dates)) {
    if (!DATE_KEYS.includes(k)) throw new HttpError(422, 'dates 只收 ' + DATE_KEYS.join('、'));
    const v = dates[k];
    if (v === '' || v == null) { out[k] = null; continue; }
    if (!isDate(v) || !yearOk(v, todayIso)) throw new HttpError(422, 'dates.' + k + ' 须为 YYYY-MM-DD（去年到5年后）');
    out[k] = { date: v, src: 'user' };
  }
  return out;
}
function noForbidden(b) { for (const k of Object.keys(b)) if (FORBIDDEN_KEYS.test(k)) throw new HttpError(422, '这里不记受验番号、准考证号等号码'); }

// 新建计划：{ examId, sessionId?, target?, dates? }。只存用户自己填的日期和场次；资料里的日期读的时候再按 exams.json 取（review 27）
function validatePlan(body, data, todayIso) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new HttpError(422, '内容须为对象');
  noForbidden(body);
  for (const k of Object.keys(body)) if (!['examId', 'sessionId', 'target', 'dates'].includes(k)) throw new HttpError(422, '未知字段：' + k);
  const exam = examOf(data, body.examId);
  if (!exam) throw new HttpError(422, 'examId 须为 ' + data.exams.map((e) => e.id).join('、') + ' 之一');
  let sessionId = null;
  if (body.sessionId != null && body.sessionId !== '') { if (!sessionOf(exam, body.sessionId)) throw new HttpError(422, '没有这个场次'); sessionId = body.sessionId; }
  const dates = {};
  for (const [k, v] of Object.entries(userDates(body.dates, todayIso))) if (v) dates[k] = v;
  if (!sessionId && !Object.keys(dates).length) throw new HttpError(422, '请选一个场次，或者自己填至少一个日期');
  return { examId: exam.id, sessionId, target: targetOf(exam, body.target), dates };
}
// 修改计划：{ target?, dates?, adopt?: ['applyClose', …] }。adopt：用户核对过官网，把资料里的日期记成“你核对官网后记下的”
function validatePlanPatch(body, plan, data, todayIso) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new HttpError(422, '内容须为对象');
  noForbidden(body);
  for (const k of Object.keys(body)) if (!['target', 'dates', 'adopt'].includes(k)) throw new HttpError(422, '未知字段：' + k);
  const exam = examOf(data, plan.examId);
  const dates = Object.assign({}, plan.dates || {});
  for (const [k, v] of Object.entries(userDates(body.dates, todayIso))) { if (v) dates[k] = v; else delete dates[k]; }
  if (body.adopt != null) {
    if (!Array.isArray(body.adopt) || !body.adopt.every((k) => DATE_KEYS.includes(k))) throw new HttpError(422, 'adopt 须为 ' + DATE_KEYS.join('、') + ' 的列表');
    const s = sessionOf(exam, plan.sessionId);
    for (const k of body.adopt) {
      const d = s && s.dates[k];
      if (!d) throw new HttpError(422, '资料里没有“' + DATE_LABEL[k] + '”的日期，请自己填');
      dates[k] = { date: d.date, src: 'user', from: 'data' };
    }
  }
  const out = { target: Object.hasOwn(body, 'target') ? targetOf(exam, body.target) : plan.target, dates };
  if (!plan.sessionId && !Object.keys(dates).length) throw new HttpError(422, '没选场次的计划至少要有一个自己填的日期');
  return out;
}
// 计划的时间线：用户填的（含核对官网后记下的）优先，其次是资料里这个场次的日期（带那一行是否已核实）
function resolveDates(plan, data) {
  const exam = examOf(data, plan.examId), s = sessionOf(exam, plan.sessionId), out = [];
  for (const k of DATE_KEYS) {
    const u = plan.dates && plan.dates[k];
    if (u && isDate(u.date)) { out.push({ key: k, label: DATE_LABEL[k], date: u.date, src: 'user', from: u.from === 'data' ? 'data' : null, verified: false, row: null }); continue; }
    const d = s && s.dates[k];
    if (d) { const r = rowOf(exam, d.row); out.push({ key: k, label: DATE_LABEL[k], date: d.date, src: 'data', from: null, verified: !!(r && r.verified), row: d.row }); }
  }
  return out.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
}
// 一个日子后面的说明（页面、提醒、邮件用同一套写法）
function dateNote(x) { return x.src === 'user' ? (x.from === 'data' ? '（你核对官网后记下的）' : '（你填的）') : x.verified ? '' : '（待核实，请以官网为准）'; }

// 考试结果：{ examId, takenOn?, sessionId?, level?, score?, passed, certOn?, note? }（另有 apply、allowDowngrade 由调用方处理，这里不收）
function validateResult(body, data, todayIso, cur) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new HttpError(422, '内容须为对象');
  noForbidden(body);
  const keys = ['examId', 'takenOn', 'sessionId', 'level', 'score', 'passed', 'certOn', 'note'];
  for (const k of Object.keys(body)) if (!keys.includes(k)) throw new HttpError(422, '未知字段：' + k);
  const b = Object.assign({}, cur || {}, body);
  const exam = examOf(data, b.examId);
  if (!exam) throw new HttpError(422, 'examId 须为 ' + data.exams.map((e) => e.id).join('、') + ' 之一');
  if (!PASSED.includes(b.passed)) throw new HttpError(422, 'passed 须为 yes（合格）、no（不合格）、na（没有合格不合格）');
  for (const k of ['takenOn', 'certOn']) if (b[k] != null && b[k] !== '' && (!isDate(b[k]) || b[k] > todayIso)) throw new HttpError(422, k + ' 须为 YYYY-MM-DD，且不晚于今天');
  if (b.sessionId != null && b.sessionId !== '' && !sessionOf(exam, b.sessionId)) throw new HttpError(422, '没有这个场次');
  const sc = exam.scale || {};
  let level = null, score = null;
  if (b.level != null && b.level !== '') {
    if (sc.kind !== 'level' || typeof b.level !== 'string' || !sc.levels.includes(b.level.toUpperCase())) throw new HttpError(422, sc.kind === 'level' ? 'level 须为 ' + sc.levels.join('、') + ' 之一' : '这个考试没有级别，不用填 level');
    level = b.level.toUpperCase();
  }
  if (b.score != null && b.score !== '') {
    const range = sc.kind === 'score' ? sc : sc.score;
    if (!range || !Number.isInteger(+b.score) || +b.score < range.min || +b.score > range.max) throw new HttpError(422, range ? 'score 须为 ' + range.min + ' 至 ' + range.max + ' 之间的整数' : '这个考试没有分数的资料，不用填 score');
    score = +b.score;
  }
  if (b.passed === 'yes' && sc.kind === 'level' && !level) throw new HttpError(422, '合格的话要填级别（N1 至 N5）');
  let note = null;
  if (b.note != null && b.note !== '') {
    if (typeof b.note !== 'string' || b.note.length > NOTE_MAX) throw new HttpError(422, '备注须为' + NOTE_MAX + '字以内');
    if (TICKET_WORDS.test(b.note) || digitsRun(b.note)) throw new HttpError(422, '这里不记受验番号，请别写号码');
    assertNoSensitive(b.note, '备注');
    note = b.note.trim();
  }
  return { examId: exam.id, takenOn: b.takenOn || null, sessionId: b.sessionId || null, level, score, passed: b.passed, certOn: b.certOn || null, note };
}

// 考试结果 → “我的情况”的改动。只有 JLPT 合格才改（其他考试返回 null，C5）。
// 返回 null（不改）、{ same: true }（已经是这个水平）、{ downgrade: true, patch }（比原来低，先问用户）或 { patch }。
// 积分条件（cond）只在用户填过积分条件时才一起改 pJp（没填过的不替他填，否则会出现“积分条件=已填 1 项”，按默认值自测，review 12）
const JP_RANK = { '': 0, low: 1, n3: 2, n2: 3, n1: 4 };
const LEVEL_TO = { N1: ['n1', 'n1'], N2: ['n2', 'n2'], N3: ['n3', 'none'], N4: ['low', 'none'], N5: ['low', 'none'] };
function levelToProfile(examId, level, passed, profile) {
  if (examId !== 'jlpt' || passed !== 'yes' || !LEVEL_TO[level]) return null;
  const [jp, pJp] = LEVEL_TO[level], p = profile || {}, cond = p.cond && typeof p.cond === 'object' ? p.cond : {};
  const patch = {};
  if ((p.jp || '') !== jp) patch.jp = jp;
  const hasCond = Object.keys(cond).length > 0;
  if (hasCond && (cond.pJp || 'none') !== pJp) patch.cond = Object.assign({}, cond, { pJp });
  if (!Object.keys(patch).length) return { same: true };
  const lower = JP_RANK[jp] < JP_RANK[p.jp || ''];
  return lower ? { downgrade: true, patch } : { patch };
}
// 结果的一句话（列表、离目标还差什么、助手用）
function resultText(exam, r) {
  const when = r.takenOn ? (+r.takenOn.slice(0, 4)) + '年' + (+r.takenOn.slice(5, 7)) + '月' : r.sessionId ? ((sessionOf(exam, r.sessionId) || {}).label || '').replace(/（.*$/, '') : '';
  const what = [r.level, r.score != null ? r.score + '分' : ''].filter(Boolean).join(' ');
  return (exam ? exam.short || exam.name : '') + (what ? ' ' + what : '') + (r.passed === 'yes' ? ' 合格' : r.passed === 'no' ? ' 不合格' : '') + (when ? '（' + when + '）' : '');
}

// 记一条结果（接口 POST /exam-results 和助手的 record_exam_result 共用，review 3）。
// ctx：{ store, user, data, todayIso, finishProfilePatch, validateProfilePatch }；opts：{ apply, allowDowngrade, resultId（改已有的一条） }
// 返回 { result, applied, profile?, version?, needConfirm?, same? }
async function applyResult(ctx, body, opts) {
  const { store, user, data, todayIso } = ctx;
  opts = opts || {};
  const had = opts.resultId ? await store.getExamResult(user.id, opts.resultId) : null;
  if (opts.resultId && !had) throw new HttpError(404, '没有这条考试记录');
  const r = validateResult(body, data, todayIso, had ? { examId: had.examId, takenOn: had.takenOn, sessionId: had.sessionId, level: had.level, score: had.score, passed: had.passed, certOn: had.certOn, note: had.note } : null);
  const ch = opts.apply ? levelToProfile(r.examId, r.level, r.passed, user.profile) : null;
  const go = ch && ch.patch && (!ch.downgrade || opts.allowDowngrade);
  // 改好的概况先算出来（不碰库）；记结果和改概况在同一个事务里（store.recordExamResult）
  const profile = go ? Object.assign({}, user.profile, ctx.finishProfilePatch(ctx.validateProfilePatch(ch.patch), user.profile, todayIso)) : null;
  const w = await store.recordExamResult(user.id, { resultId: had ? had.id : null, r, max: RESULTS_MAX, apply: go ? { user: Object.assign({}, user, { profile }), detail: { via: 'exam', keys: Object.keys(ch.patch) } } : null });
  if (!w.saved) throw new HttpError(404, '没有这条考试记录'); // 同时被删掉了
  const out = { result: w.saved, applied: false };
  if (go) {
    Object.assign(user.profile, profile); user.version = w.version;
    Object.assign(out, { applied: true, profile: user.profile, version: w.version });
  } else if (ch && ch.downgrade) out.needConfirm = 'downgrade';
  else if (ch && ch.same) out.same = true;
  return out;
}

module.exports = { RAW, DATE_KEYS, DATE_LABEL, PASSED, PLANS_MAX, RESULTS_MAX, NOTE_MAX, loadExams, examOf, sessionOf, rowOf, tagged, targetOf, validatePlan, validatePlanPatch, resolveDates, dateNote, validateResult, levelToProfile, resultText, applyResult };
