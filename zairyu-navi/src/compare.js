// 多方案比较：把几种做法按同样的几个方面（维度）并排列出来，每一格写明依据（资料已核实、资料待核实、你填的、无资料、本应用的做法）。
// 纯逻辑，不碰数据库；收一个按账号建好的引擎（src/state.js 的 engineFor），不自己建引擎。
// 合规（docs/design-options.md）：
// - 只是并列资料和用户自己的记录，不是推荐，也不是能否获批的判断；不写“最适合你”“推荐”“首选”、通过率、获批的可能性（test/compare.test.js 的 RANKWORDS 查）。
// - 排序只按用户自己选的重点（“按你选的重点排序”），资料不全的维度不排；能否加分待确认、资料整理中的选项一律排在后面，也从不标“最好”。
// - “资料可靠程度”说的是资料有多扎实（已核实几项、待核实几项、资料里已公布的规则变动），不是批不批得下来。
// - 不算税和社保的金额，只引用资料的原话；资料整理中的节点只给概要和官方链接；待核实又涉及期限、条件的行数字已经隐去（引擎的 launchView），这里不给数值。
// - 不算“性价比”之类的综合分：费用和时间并排显示，不相除、不合成一个分数。
const DATA = require('../data/compare.json');

// 维度：key、中文、方向（asc 越小越省；none 不能排序）
const DIMS = [
  ['costOnce', '一次性费用', 'asc'],
  ['costYear', '每年持续的费用', 'asc'],
  ['time', '到目标要多久', 'asc'],
  ['effort', '本人要花的精力（材料、跑几趟、学习）', 'asc'],
  ['reliability', '资料可靠程度和规则变动', 'none'],
  ['language', '日语门槛和中文支持', 'none'],
  ['family', '对家人的影响', 'none'],
  ['flex', '灵活性和能不能回头', 'none'],
  ['stability', '在留稳定性（期间、更新）', 'none'],
  ['taxSocial', '税和社保', 'none'],
  ['life', '生活上的便利（贷款、租房）', 'none'],
  ['china', '和中国的关系（要自己确认的事项）', 'none'],
  ['pro', '要不要找专业人士', 'none'],
  // 某些比较才有的
  ['uses', '结果用在哪里', 'none'],
  ['sessions', '一年几次', 'none']
].map(([key, label, dir]) => ({ key, label, dir }));
const DIM = Object.fromEntries(DIMS.map((d) => [d.key, d]));
// 用户选的重点对应哪些维度（顺序就是排序时先看哪个）。键和 validate.PRIORITY_KEYS 一致
const PRIORITIES = {
  cost: { label: '省钱', dims: ['costOnce', 'costYear'] },
  fast: { label: '快', dims: ['time'] },
  easy: { label: '省事', dims: ['effort', 'pro'] },
  safe: { label: '稳妥可靠', dims: ['reliability', 'stability'] },
  family: { label: '家人', dims: ['family'] },
  jp: { label: '日语压力小', dims: ['language'] },
  flex: { label: '灵活可回头', dims: ['flex'] },
  other: { label: '其他', dims: [] }
};
const BASIS_LABEL = { verified: '资料（已核实）', unverified: '资料（待核实）', user: '你填的', none: '无资料', app: '本应用的做法', ai: '助手按你说的事实写的' };
// 每张比较上都有的一句说明（“待核实”是什么意思）
const LEGEND = '待核实＝我们还没对照官网核对，请以官网为准';
const DISCLAIMER = '这里列的是资料写的条件和你记录的情况，不是能否获批的判断；个别判断请咨询行政书士。';
// 这一期能比较的种类（每一部分加自己的种类：PART 1 加了 exams、study）
const KINDS = ['pr-paths', 'goals', 'points', 'route', 'exams', 'study'];
const NONE = '无资料';

// ---- 从资料文字里读数（只读资料原文里写着的数，读不出就不给 v，不估算） ----
// 第一个“X日元 / X万日元”；“不用花钱”算 0。人民币、美元等不换算（v 为 null）
function parseYen(s) {
  s = String(s == null ? '' : s);
  if (/^不用花钱/.test(s)) return 0;
  const m = /(\d[\d,]*(?:\.\d+)?)\s*(万)?日元/.exec(s);
  if (!m) return null;
  const n = parseFloat(m[1].replace(/,/g, '')) * (m[2] ? 10000 : 1);
  return isFinite(n) ? Math.round(n) : null;
}
// 第一个“N年 / N年半 / N个月 / N天”（范围“1至2年”取前一个数），换成月；四位数的“2026年”是年份，跳过
function parseMonths(s) {
  const re = /(\d+(?:\.\d+)?)(?:\s*至\s*\d+(?:\.\d+)?)?\s*(年半|年|个月|天)/g;
  let m;
  while ((m = re.exec(String(s == null ? '' : s)))) {
    const n = parseFloat(m[1]);
    if (m[2] !== '天' && m[2] !== '个月' && n >= 1000) continue;
    if (/\d年$/.test(m[0]) && /^月/.test(String(s).slice(re.lastIndex))) continue; // “2026年6月”这类日期
    return Math.round((m[2] === '年半' ? n * 12 + 6 : m[2] === '年' ? n * 12 : m[2] === '个月' ? n : n / 30) * 10) / 10;
  }
  return null;
}

// ---- 一格 ----
// 官方链接只收 https；地址里碰巧有像个人编号的长串数字（例如国税厅 PDF 的文件名）的不放进来，免得助手的历史被自己的敏感号码过滤拦下
const { findSensitive } = require('./validate');
const https = (l) => Array.isArray(l) && /^https:\/\//.test(l[1]) && !findSensitive(String(l[1]));
function srcOf(n, k) { return (n && n.src ? n.src : []).filter(https).slice(0, k || 2); }
function noneCell(text) { return { text: text || NONE, basis: 'none' }; }
function appCell(text, extra) { return Object.assign({ text, basis: 'app' }, extra || {}); }
// 资料整理中的节点：只给概要和官方链接
function pendingCell(eng, id) {
  const n = eng.nodeOf(id);
  if (!n) return Object.assign(noneCell('资料整理中'), { pending: true });
  return { text: n.sum + '（资料整理中，请看官方链接）', basis: 'unverified', pending: true, node: id, links: srcOf(n) };
}
// 节点的一行：已核实的照原文；待核实的带【待核实】；数字已隐去的不给 v；找不到这一行返回 null
function rowCell(eng, ref, num) {
  const n = eng.nodeOf(ref[0]);
  if (!n) return null;
  if (n.pending) return pendingCell(eng, ref[0]);
  const r = eng.rowOf(ref[0], ref[1]);
  if (!r) return null;
  const hidden = /^待核实：/.test(r.text);
  const c = { text: eng.tagged(r), basis: r.verified ? 'verified' : 'unverified', node: ref[0], row: ref[1], links: srcOf(n, 1) };
  if (hidden) { c.hidden = true; c.links = srcOf(n); }
  else if (num) { const v = num(r.text); if (v != null) c.v = v; }
  return c;
}
// 几行合成一格：每一行照原文（parts 里逐行留着，方便核对），都已核实才算已核实
function rowsCell(eng, refs) {
  const parts = refs.map((x) => rowCell(eng, x)).filter(Boolean);
  if (!parts.length) return null;
  if (parts.some((p) => p.pending)) return parts.find((p) => p.pending);
  return { text: parts.map((p) => p.row + '：' + p.text).join('；'), basis: parts.every((p) => p.basis === 'verified') ? 'verified' : 'unverified', node: parts[0].node, parts: parts.map((p) => ({ node: p.node, row: p.row, text: p.text, basis: p.basis })), links: parts[0].links, hidden: parts.some((p) => p.hidden) || undefined };
}
// compare.json 里的一条对照 → 一格（num：这一维要读数时的函数）
function mappedCell(eng, m, num) {
  if (!m) return null;
  if (m.node) return pendingOrSum(eng, m.node);
  if (m.rows) return rowsCell(eng, m.rows);
  if (m.row) return rowCell(eng, m.row, num);
  return null;
}
function pendingOrSum(eng, id) { const n = eng.nodeOf(id); return !n ? null : n.pending ? pendingCell(eng, id) : { text: n.sum, basis: 'unverified', node: id, summary: true, links: srcOf(n) }; }
function mappingOf(kind, option, dim) {
  const cells = (DATA.kinds[kind] && DATA.kinds[kind].cells) || [];
  return cells.find((c) => c.option === option && c.dim === dim) || cells.find((c) => c.option === '*' && c.dim === dim) || null;
}
const NUM = { costOnce: parseYen, costYear: parseYen, time: parseMonths };

// 资料可靠程度：这几个节点已核实几项、待核实几项，加上资料里已公布的规则变动（引用原文）。本应用按资料数出来的，不是审查的可能性
function relCell(eng, ids, changes) {
  const seen = new Set(), parts = [];
  for (const id of ids || []) {
    const n = eng.nodeOf(id);
    if (!n || seen.has(id)) continue; seen.add(id);
    parts.push(id + (n.pending ? ' 资料整理中' : '') + '：已核实 ' + (n.verifiedN || 0) + ' 项、待核实 ' + (n.unverified || 0) + ' 项');
  }
  const ch = (changes || []).filter((c) => seen.has(c[0])).map((c) => eng.rowOf(c[0], c[1])).filter(Boolean).map((r) => '规则变动（' + r.node + '“' + r.key + '”）：' + eng.tagged(r));
  if (!parts.length) return noneCell();
  return appCell('按资料的核对情况：' + parts.join('；') + (ch.length ? '。' + ch.join('；') : ''), { links: [...seen].map((id) => srcOf(eng.nodeOf(id), 1)[0]).filter(Boolean) });
}
// 要不要找专业人士：这些任务能找哪类服务商（服务商名单在“找人帮忙”，名单上的都付固定展示费、不按推荐排）
function proCell(eng, ids) {
  const cats = [];
  for (const id of ids || []) for (const l of eng.linksOf(id)) if (!cats.includes(l[1])) cats.push(l[1]);
  if (!cats.length) return appCell('资料整理中：这件事由哪类专业人士办理，本应用还没确认');
  const name = (k) => { const c = eng.CATS.find((x) => x[0] === k); return (c ? c[1] : k) + (eng.REGULATED[k] ? '' : '（含推广）'); };
  return appCell('个别情况可以找：' + cats.map(name).join('、') + '（名单在“找人帮忙”）', { provider: cats.includes('gyosei') ? 'gyosei' : cats[0] });
}
function selfCheckCell(eng, sc) {
  const n = sc.node ? eng.nodeOf(sc.node) : null;
  // 链接用节点里中国一侧的官方页面（srcMatch），找不到时用节点的前两个官方链接
  const own = sc.srcMatch && n ? n.src.filter((x) => https(x) && x[1].includes(sc.srcMatch)) : [];
  return appCell(sc.lead + '：' + sc.items.join('；') + '。' + sc.tail + '。', { selfCheck: true, node: sc.node || undefined, links: own.length ? own : srcOf(n) });
}

// ---- 各种比较 ----
// 到永住的几条路（引擎的 pathsPR）：只有和现在身份对应的那一条给最早时点（按你填的日期和已核实的年数条件算）
function buildPrPaths(eng) {
  const K = DATA.kinds['pr-paths'];
  const firstRow = { general: ['5-1', '在留年数'], hsp: ['4-3', '永驻捷径'] };
  const options = eng.pathsPR().map((p) => {
    const cells = {};
    for (const d of K.dims) cells[d] = mappedCell(eng, mappingOf('pr-paths', p.key, d), NUM[d]) || noneCell();
    let t;
    if (p.applies === 'current' && p.earliestText) t = { text: p.earliestText + (p.dataVerified ? '（按你填的日期和已核实的年数条件算）' : '（按你填的日期和资料写的年数条件算，年数待核实）'), basis: 'user', node: '5-1' };
    else t = firstRow[p.key] ? rowCell(eng, firstRow[p.key]) : { text: p.dataText, basis: p.dataVerified ? 'verified' : 'unverified', node: p.dataNode };
    if (t && p.why) t.note = p.why;
    cells.time = t;
    cells.reliability = relCell(eng, K.nodes[p.key], K.changes);
    cells.pro = proCell(eng, ['5-1', '5-2']);
    const nodes = K.nodes[p.key] || [];
    return { key: p.key, title: p.title, sub: p.mine, cells, flags: { current: p.applies === 'current', notMine: p.applies === 'not' ? p.why : '' },
      links: { src: nodes.map((id) => srcOf(eng.nodeOf(id), 1)[0]).filter(Boolean), nodes, provider: { category: 'gyosei', label: '找行政书士问个别情况' } } };
  });
  return { kind: 'pr-paths', title: K.title, lead: K.lead, dims: K.dims, options, baseOrder: '按资料里的顺序（一般、高度人才、配偶）', note: '只有和你现在的身份对应的那一条按你填的日期算了最早时点；其他几条只列资料写的条件。' };
}

// 回国、长期工作、永住、入籍：一行里只要有一个打算的资料还在整理（或没有资料），这一行都只给概要和官方链接（不让一边详一边略）
function buildGoals(eng) {
  const K = DATA.kinds.goals, opts = K.options, g = eng.goalOf();
  const raw = {};
  for (const [goal] of opts) { raw[goal] = {}; for (const d of K.dims) raw[goal][d] = mappedCell(eng, mappingOf('goals', goal, d), NUM[d]); }
  const special = { reliability: 1, china: 1, pro: 1 };
  const parity = {};
  for (const d of K.dims) {
    if (special[d]) continue;
    const anyMapped = opts.some(([goal]) => mappingOf('goals', goal, d));
    if (!anyMapped) continue; // 谁都没有资料：都是“无资料”
    if (opts.some(([goal]) => { const c = raw[goal][d]; return !c || c.pending || c.summary; })) parity[d] = true;
  }
  const options = opts.map(([goal, primary]) => {
    const n = eng.nodeOf(primary), cells = {};
    for (const d of K.dims) {
      if (special[d]) continue;
      if (parity[d]) {
        const m = mappingOf('goals', goal, d), id = m ? (m.node || (m.row || (m.rows && m.rows[0]) || [])[0]) : primary, x = eng.nodeOf(id) || n;
        cells[d] = x.pending ? pendingCell(eng, x.id) : { text: '这一行有的打算资料还在整理，为了并列公平这里只列概要：' + x.sum + '（详见官方链接）', basis: 'unverified', pending: true, node: x.id, links: srcOf(x) };
      } else cells[d] = raw[goal][d] || noneCell();
    }
    cells.reliability = relCell(eng, K.nodes[goal], K.changes);
    cells.china = selfCheckCell(eng, K.selfCheck);
    cells.pro = proCell(eng, K.nodes[goal]);
    return { key: goal, title: eng.GOAL_LABEL[goal], sub: n ? n.sum : '', subData: true, cells, flags: { current: g === goal, pending: !!(n && n.pending) },
      links: { src: srcOf(n), nodes: K.nodes[goal], provider: { category: 'gyosei', label: '找行政书士问个别情况' } } };
  });
  return { kind: 'goals', title: K.title, lead: K.lead, dims: K.dims, options, baseOrder: '按资料里的顺序（回国、长期工作、永住、入籍）', note: '这里只并列资料写的条件；哪条适合你属于个别判断，请咨询专业人士。“和中国的关系”一行四个打算列的是同一张自己确认的清单。' };
}

// 高度人才积分的几种做法（引擎的 get_options points）：分数是按你填的条件推算的自测，能否加分待确认的不显示分数、排在后面
function itemOf(eng, topic, name) {
  const items = eng.OPTION_DATA.topics[topic].items;
  return items.find((x) => x.name === name) || items.find((x) => x.name && x.name.includes('{n}') && new RegExp('^' + x.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace('\\{n\\}', '\\d+') + '$').test(name)) || null;
}
const LANG = { ja: '要用日语上课', en: '要用英语上课', zh: '可以用中文上课' };
function ptOf(o, pre) { const p = (o.pts || []).find((x) => x.startsWith(pre)); return p ? p.slice(pre.length) : null; }
function buildPoints(eng, params) {
  const K = DATA.kinds.points, r = eng.options('points', params || {}), cur = r.options[0];
  const options = r.options.slice(1).map((o, i) => {
    const it = itemOf(eng, 'points', o.name), cost = ptOf(o, '花费：'), time = ptOf(o, '时间：'), cells = {};
    cells.uses = o.unconfirmed ? { text: '能否加分待确认（确认之前不显示加分数字）', basis: 'unverified' } : { text: o.price + '；' + o.sub + '（按你填的条件推算的自测，积分以入管审查为准）', basis: 'user' };
    cells.costOnce = cost ? Object.assign({ text: cost, basis: 'unverified' }, parseYen(cost) != null ? { v: parseYen(cost) } : {}) : noneCell();
    cells.time = time ? Object.assign({ text: time, basis: 'unverified' }, parseMonths(time) != null ? { v: parseMonths(time) } : {}) : noneCell();
    const notes = it && Array.isArray(it.notes) ? it.notes.filter((x) => !/^算分/.test(x)) : [];
    cells.effort = notes.length ? { text: notes.join('；'), basis: 'unverified' } : noneCell();
    cells.language = it && LANG[it.lang] ? { text: LANG[it.lang], basis: 'unverified' } : noneCell();
    cells.reliability = { text: (o.unconfirmed ? '能否加分待确认：' + (it && it.unconfirmed ? it.unconfirmed : '') + '；' : '') + '资料出处：' + (o.st || '') + (o.checkedOn ? '；核对日期 ' + o.checkedOn : ''), basis: 'unverified' };
    cells.pro = o.link ? appCell('个别情况可以找：学校和升学服务（含推广）、行政书士（名单在“找人帮忙”）', { provider: 'gyosei' }) : proCell(eng, ['4-3']);
    const src = Array.isArray(o.src) && https(o.src) ? [o.src] : [];
    return { key: it ? it.id : /^两样一起做/.test(o.name) ? 'combo' : 'opt' + i, title: o.name, sub: o.off ? '你填的条件：' + o.off : '', cells, flags: { unconfirmed: !!o.unconfirmed, off: o.off || '' },
      links: { src, nodes: ['4-3'], provider: { category: 'gyosei', label: '找行政书士问个别情况' } } };
  });
  return { kind: 'points', title: K.title, lead: K.lead + (cur ? '你现在：' + cur.price + '（自测）。' : ''), dims: K.dims, options, baseOrder: '按你填的条件排的顺序', given: r.given, defaults: r.defaults, labels: { uses: '加几分（按你填的条件自测）' }, note: r.note || '' };
}

// 来日本或换在留资格的几条路（引擎的 get_options route）
function buildRoute(eng, params) {
  const K = DATA.kinds.route, r = eng.options('route', params || {});
  const options = r.options.map((o, i) => {
    const it = itemOf(eng, 'route', o.name), cells = {};
    cells.costOnce = Object.assign({ text: o.price, basis: 'unverified' }, parseYen(o.price) != null ? { v: parseYen(o.price) } : {});
    cells.time = /天|月/.test(o.sub || '') ? Object.assign({ text: o.sub, basis: 'unverified' }, parseMonths(o.sub) != null ? { v: parseMonths(o.sub) } : {}) : noneCell();
    cells.stability = it && it.prNote ? { text: it.prNote, basis: 'unverified' } : noneCell();
    cells.reliability = { text: '资料出处：' + (o.st || '') + (o.checkedOn ? '；核对日期 ' + o.checkedOn : ''), basis: 'unverified' };
    cells.pro = appCell('能不能换、什么时候换属于个别判断，可以找：行政书士（名单在“找人帮忙”）', { provider: 'gyosei' });
    for (const d of K.dims) if (!cells[d]) cells[d] = mappedCell(eng, mappingOf('route', it ? it.id : '', d), NUM[d]) || noneCell();
    const src = Array.isArray(o.src) && https(o.src) ? [o.src] : [];
    return { key: it ? it.id : 'opt' + i, title: o.name, sub: o.off ? '你填的条件：' + o.off : '', cells, flags: { off: o.off || '' },
      links: { src, nodes: K.nodes['*'], provider: { category: 'gyosei', label: '找行政书士问个别情况' } } };
  });
  return { kind: 'route', title: K.title, lead: K.lead, dims: K.dims, options, baseOrder: '按你填的条件排的顺序', given: r.given, defaults: r.defaults, labels: { stability: '到永住的年数（资料）' }, note: eng.ASK_PRO };
}

// ---- 日语考试和学日语（data/exams.json，引擎的 examData 已按上线规则处理过） ----
// exams.json 的一行 → 一格：v=1 的照原文（已核实），v=0 的带【待核实】；隐去数字的不给数值
function examRowCell(item, rowName, num, prefix) {
  const r = item && rowName ? item.rows.find((x) => x[0] === rowName) : null;
  if (!r) return null;
  const hidden = /^待核实：/.test(r[1]);
  const c = { text: (prefix || '') + (r[2] || hidden ? r[1] : '【待核实】' + r[1]), basis: r[2] ? 'verified' : 'unverified', exam: item.id, row: r[0], links: (item.src || []).filter(https).slice(0, 1) };
  if (hidden) c.hidden = true;
  else if (num) { const v = num(r[1]); if (v != null) c.v = v; }
  return c;
}
function examRel(item, changeRow) {
  const ch = changeRow ? examRowCell(item, changeRow) : null;
  return appCell('按资料的核对情况：已核实 ' + (item.verifiedN || 0) + ' 项、待核实 ' + (item.unverified || 0) + ' 项' + (ch ? '。规则变动（“' + ch.row + '”）：' + ch.text : ''), { links: (item.src || []).filter(https).slice(0, 2) });
}
// 学日语的服务商：只写类别和“含推广”，不写服务商的名字（review 17）
function jplangCell(what) { return appCell((what || '个别辅导') + '可以找：日语学习（不是士业，名单上的服务商含推广，按入驻先后排；名单在“找人帮忙”）', { provider: 'jplang' }); }
const FORMAT = { paper: '纸笔考试，到指定考场', cbt: '电脑考试（CBT），在考试中心预约' };
// 考试结果在资料里用在哪里（一般的说明，不带用户的条件；按你填的条件自测在“日语考试”页的“考试结果会改变什么”）
function usesCell(eng, ex) {
  const parts = [];
  const seen = new Set();
  let pending = false;
  for (const u of ex.uses || []) {
    if (seen.has(u.goal)) continue; seen.add(u.goal);
    if (u.goal === 'hsp') parts.push(u.unconfirmed ? '高度人才积分：' + (ex.pointsUnconfirmed || '能否加分待确认') : '高度人才积分：选方案“高度人才积分规划”的资料里 N1、N2 有日语加分（待核实；按你填的条件自测见“日语考试”页）');
    else if (u.row) {
      const n = eng.nodeOf(u.row[0]), name = { pr: '永住', ssw: '特定技能', nat: '入籍' }[u.goal] || u.goal;
      if (!n || n.pending) { pending = true; parts.push(name + '：' + u.row[0] + ' 资料整理中，请看官方链接'); continue; }
      const r = eng.rowOf(u.row[0], u.row[1]);
      parts.push(name + '：' + (r ? u.row[0] + '“' + r.key + '”' + eng.tagged(r) : '见 ' + u.row[0] + ' 的官方链接') + (u.goal === 'pr' ? '（证明方法以入管厅公布为准）' : ''));
    }
  }
  if (!parts.length) { const r = examRowCell(ex, '能用在哪里'); return r || noneCell('资料库暂无：资料没有写这个考试能用在哪些在留手续上'); }
  return { text: parts.join('；') + '。不把某个级别说成等于某个要求', basis: 'unverified', links: (ex.src || []).filter(https).slice(0, 1), pending: pending || undefined };
}
function buildExams(eng) {
  const K = DATA.kinds.exams, X = eng.examData();
  const options = X.exams.map((ex) => {
    const cells = {};
    cells.costOnce = (ex.fee && examRowCell(ex, ex.fee.row, parseYen)) || noneCell('无资料（考试费没有找到，请看官网）');
    cells.time = (ex.result && examRowCell(ex, ex.result.row)) || noneCell('无资料（多久出成绩没有找到，请看官网）');
    const py = ex.perYear;
    if (py && py.cbt) cells.sessions = Object.assign(examRowCell(ex, py.row, null, '随时预约（资料）：') || noneCell(), {});
    else if (py) { cells.sessions = examRowCell(ex, py.row) || noneCell(); if (cells.sessions.basis !== 'none' && py.n) cells.sessions.n = py.n; }
    else cells.sessions = noneCell('无资料（一年几次没有找到）');
    const ef = ex.effort ? examRowCell(ex, ex.effort.row) : null;
    cells.effort = ef ? Object.assign(ef, { text: (FORMAT[ex.format] ? FORMAT[ex.format] + '。' : '') + ef.text }) : FORMAT[ex.format] ? { text: FORMAT[ex.format] + '（资料）', basis: 'unverified' } : noneCell();
    cells.reliability = examRel(ex, ex.change && ex.change.row);
    cells.uses = usesCell(eng, ex);
    cells.language = noneCell('无资料（资料没有写有没有中文说明；考试用日语出题）');
    cells.pro = jplangCell('考试辅导');
    // BJT：能否加分待确认（和积分的“待确认”一样排在后面，C5）；考试费和日期都没找到的：资料整理中（排在后面）
    const flags = { unconfirmed: !!ex.pointsUnconfirmed, pending: !ex.fee };
    return { key: ex.id, title: ex.name, sub: ex.ja + '（' + ex.org + '）', cells, flags,
      links: { src: (ex.src || []).filter(https), nodes: ['4-11'], provider: { category: 'jplang', label: '找“日语学习”类服务商（含推广）' } } };
  });
  return { kind: 'exams', title: K.title, lead: K.lead, dims: K.dims, options, baseOrder: '按资料里的顺序', labels: { time: '多久出成绩', costOnce: '考试费（一次）' }, note: '报名、考场、日期以各考试的官网为准；本应用不代报名，也不保证考试结果。' };
}
function buildStudy(eng) {
  const K = DATA.kinds.study, X = eng.examData();
  const options = X.routes.map((rt) => {
    const cells = {}, m = rt.cells || {};
    cells.costOnce = (m.costOnce && examRowCell(rt, m.costOnce, parseYen)) || noneCell();
    cells.time = noneCell('到某个级别要多久，资料库暂无；可以按你每周能学的时间请助手排计划');
    cells.effort = (m.effort && examRowCell(rt, m.effort)) || noneCell();
    cells.flex = (m.flex && examRowCell(rt, m.flex)) || noneCell();
    cells.language = (m.language && examRowCell(rt, m.language)) || noneCell();
    cells.reliability = examRel(rt);
    cells.pro = jplangCell('课程和学习安排');
    return { key: rt.id, title: rt.name, sub: '', cells, flags: {},
      links: { src: (rt.src || []).filter(https), nodes: ['4-12'], provider: { category: 'jplang', label: '找“日语学习”类服务商（含推广）' } } };
  });
  return { kind: 'study', title: K.title, lead: K.lead, dims: K.dims, options, baseOrder: '按资料里的顺序', labels: { costOnce: '要花的钱（资料里写的）' }, note: '学了不代表满足任何在留要件；要学多久才能到某个级别，资料库暂无。' };
}

// 文书准备的几个写法（文书准备页用；不进 KINDS，因为要读用户的草稿而不是引擎）：只是统一用语，不排序
function buildFormDrafts(field) {
  const opts = (field && Array.isArray(field.options) ? field.options : []).map((o, i) => ({
    key: 'opt' + (i + 1), title: '写法 ' + (i + 1), sub: '',
    cells: { approach: { text: o.approach || NONE, basis: o.approach ? 'ai' : 'none' }, strengths: { text: o.strengths || NONE, basis: o.strengths ? 'ai' : 'none' }, risks: { text: o.risks || NONE, basis: o.risks ? 'ai' : 'none' },
      facts: { text: (field.facts || []).map((f) => f.text || f).filter(Boolean).join('；') || NONE, basis: (field.facts || []).length ? 'user' : 'none' }, gaps: { text: (field.gaps || []).join('；') || NONE, basis: (field.gaps || []).length ? 'user' : 'none' } },
    flags: {}, links: {} }));
  return { kind: 'form-drafts', title: '几个写法并排看', lead: '', dims: [], extraDims: [['approach', '思路'], ['strengths', '长处'], ['risks', '要注意'], ['facts', '依据的事实（你说的）'], ['gaps', '缺的事实']].map(([key, label]) => ({ key, label, mine: false, sortable: false })), options: opts,
    order: { by: null, text: '写法的顺序是助手写的先后，不代表好坏' }, basisLabels: BASIS_LABEL, legend: LEGEND, disclaimer: '这是给行政书士参考的备选稿，不是可以直接递交的申请书。' };
}

const BUILDERS = { 'pr-paths': (eng) => buildPrPaths(eng), goals: (eng) => buildGoals(eng), points: buildPoints, route: buildRoute, exams: (eng) => buildExams(eng), study: (eng) => buildStudy(eng) };

// 排序（纯函数）。priorities：用户选的重点（有先后）；by：这次临时按哪些重点排（不保存），不传（null）就用 priorities
// 1. 维度：用户选的重点对应的维度排前面（mine），其余按 DIMS 的顺序
// 2. 选项：取第一个“能排序、并且每个没标待确认或资料整理中的选项都有数值 v”的重点维度，从小到大稳定排序；标了的一律排最后
// 3. 都不满足就保持原来的顺序；从不写“最好”“推荐”
function sortView(view, priorities, by) {
  // by 是数组（哪怕是空的）就用它：页面上把按钮全松开等于这次不按重点排
  const pri = (Array.isArray(by) ? by : Array.isArray(priorities) ? priorities : []).filter((k) => Object.hasOwn(PRIORITIES, k));
  const labels = view.labels || {};
  const mineDims = [];
  for (const k of pri) for (const d of PRIORITIES[k].dims) if (view.dims.includes(d) && !mineDims.includes(d)) mineDims.push(d);
  const rest = DIMS.map((d) => d.key).filter((d) => view.dims.includes(d) && !mineDims.includes(d));
  const dims = mineDims.concat(rest).map((d) => ({ key: d, label: labels[d] || DIM[d].label, mine: mineDims.includes(d), sortable: DIM[d].dir === 'asc' }));
  const flagged = (o) => !!(o.flags && (o.flags.unconfirmed || o.flags.pending));
  const plain = view.options.filter((o) => !flagged(o)), last = view.options.filter(flagged);
  let used = null, usedPri = null, unverified = false;
  const skipped = [], flat = []; // flat：这张比较里有对应的维度、但那几行只能并排看、不能比大小的重点（例如“日语压力小”）
  outer: for (const k of pri) {
    for (const d of PRIORITIES[k].dims) {
      if (!view.dims.includes(d) || DIM[d].dir !== 'asc') continue;
      // 都有数值、而且不全一样（全一样排了也等于没排）
      if (plain.length > 1 && plain.every((o) => o.cells[d] && typeof o.cells[d].v === 'number') && new Set(plain.map((o) => o.cells[d].v)).size > 1) { used = d; usedPri = k; break outer; }
    }
    if (PRIORITIES[k].dims.some((d) => view.dims.includes(d) && DIM[d].dir === 'asc')) skipped.push(PRIORITIES[k].label);
    else if (PRIORITIES[k].dims.some((d) => view.dims.includes(d))) flat.push(k);
  }
  // 不能比大小的重点也说出来（不悄悄跳过）：看哪几行
  const flatDims = [];
  for (const k of flat) for (const d of PRIORITIES[k].dims) if (view.dims.includes(d) && !flatDims.includes(d)) flatDims.push(d);
  const flatText = flat.length ? '；' + flat.map((k) => PRIORITIES[k].label).join('、') + (flat.length > 1 ? '这几项' : '这一项') + '不能比大小，没有按它排，请看' +
    flatDims.map((d) => '“' + (labels[d] || DIM[d].label) + '”').join('、') + (flatDims.length > 1 ? '这几行' : '那一行') : '';
  let ordered = plain.slice();
  if (used) {
    ordered = plain.map((o, i) => [o, i]).sort((a, b) => a[0].cells[used].v - b[0].cells[used].v || a[1] - b[1]).map((x) => x[0]);
    unverified = plain.some((o) => o.cells[used].basis === 'unverified');
  }
  let text;
  if (!pri.length) text = '你还没选重点：' + view.baseOrder + '（可以在“我的情况”里选你最看重什么）';
  else if (used) text = '按你选的重点排序：' + PRIORITIES[usedPri].label + '（' + (labels[used] || DIM[used].label) + '，从少到多）' + (skipped.length ? '；' + skipped.join('、') + '这几项资料不全，没有按它排' : '') + (unverified ? '（含待核实的资料，以官网为准）' : '') + flatText;
  else text = '你选的重点（' + pri.map((k) => PRIORITIES[k].label).join('、') + '）这几项资料不全或不能比大小，没有按它排序，保持原来的顺序：' + view.baseOrder;
  if (last.length) text += '。标着“待确认”“资料整理中”的放在最后';
  return Object.assign({}, view, { dims, options: ordered.concat(last), order: { by: used, priority: usedPri, text }, priorities: pri });
}

// 取一种比较：kind 不认得时抛 404 用的错误（code = 'kind'）
function compare(eng, kind, params, priorities, opts) {
  if (!Object.hasOwn(BUILDERS, kind) || !KINDS.includes(kind)) { const e = new Error('没有这种比较：' + kind + '（可用：' + KINDS.join('、') + '）'); e.code = 'kind'; throw e; }
  const v = sortView(BUILDERS[kind](eng, params), priorities, opts && opts.by);
  delete v.baseOrder;
  return Object.assign(v, { basisLabels: BASIS_LABEL, legend: LEGEND, disclaimer: DISCLAIMER, checkedOn: DATA.checkedOn });
}
// GET /api/compare/meta：维度、重点、依据的标签（页面画选择框用）
function meta() {
  return { dims: DIMS.map((d) => ({ key: d.key, label: d.label, sortable: d.dir === 'asc' })), priorities: Object.keys(PRIORITIES).map((k) => ({ key: k, label: PRIORITIES[k].label, dims: PRIORITIES[k].dims })), basisLabels: BASIS_LABEL, legend: LEGEND, kinds: KINDS };
}

module.exports = { DIMS, PRIORITIES, BASIS_LABEL, LEGEND, KINDS, DATA, compare, sortView, meta, parseYen, parseMonths, buildFormDrafts };
