const test = require('node:test');
const assert = require('node:assert/strict');
const createEngine = require('../src/engine');
const { EMPTY_PROFILE } = require('../src/store');

const NOW = '2026-11-26';
const eng = (profile, done, plan) => createEngine({ profile: Object.assign({}, EMPTY_PROFILE, profile), done, plan, now: NOW });

test('节点数据：37个节点，每条数据都有核实标记', () => {
  const e = eng({});
  // PART 3 加了 5-4、5-5 和第 6 关的 6-1 至 6-7（docs/content-drafts）
  assert.equal(e.NODES.length, 37);
  for (const n of require('../data/nodes.json')) {
    assert.ok(n.t && n.sum && Array.isArray(n.rows) && n.rows.length, n.id);
    for (const r of n.rows) assert.ok((r.length === 3 || (r.length === 4 && r[3] === 1)) && (r[2] === 0 || r[2] === 1), n.id + ' ' + r[0]);
    assert.ok(n.cost && n.time && Array.isArray(n.steps) && n.steps.length, n.id + ' 缺少费用、用时或步骤');
    // 核对日期不晚于这一轮内容导入的日子（PART 2 加缴费记录用的行时把 1-3、1-4、4-4、5-2 改成了 2026-12-07；2026-12-25 对照入管厅和厚生劳动省原文改了 4-1、4-2、5-1 至 5-4、6-1、6-3）
    assert.ok(e.isDate(n.checked) && n.checked <= '2026-12-25', n.id + ' 要有核对日期（checked，页面上每个节点按它显示）');
  }
});

test('路线：刚入境的就职者，下一步是住民登记，期限是定下住所后14天', () => {
  const e = eng({ status: 'work', entry: '2026-11-18', addr: '2026-11-20', exp: '2027-11-20', ins: true });
  const p = e.plan();
  assert.equal(p.next.id, '1-1');
  const t = p.tasks.find((x) => x.id === '1-1');
  assert.equal(t.state, 'todo');
  assert.equal(t.due, '2026年12月4日');
});

test('路线：没办住民登记时，电话卡是锁定的；办完后解锁', () => {
  const base = { status: 'work', entry: '2026-11-18', addr: '2026-11-20', exp: '2027-11-20', ins: true };
  assert.equal(eng(base).compute()['2-2'].state, 'locked');
  assert.equal(eng(base, { '1-1': true }).compute()['2-2'].state, 'todo');
  assert.equal(eng(base, { '1-1': true }).compute()['1-1'].state, 'done');
});

test('路线：公司有社保的人不用办国保和国民年金', () => {
  const R = eng({ status: 'work', entry: '2026-11-18', addr: '2026-11-20', ins: true }).compute();
  assert.notEqual(R['1-3'].state, 'todo');
  assert.notEqual(R['1-4'].state, 'todo');
});

test('路线：人还在中国、资料全空时不报错，下一步在来日前阶段', () => {
  const p = eng({}).plan();
  assert.ok(p.next && p.next.id.startsWith('0-'), JSON.stringify(p.next));
  assert.doesNotThrow(() => { const e = eng({}); e.reminders(); e.advice(); e.prCheck(); });
});

test('积分：34岁、本科、年收500万、5年经验、无日语，共45分', () => {
  const e = eng({});
  const s = e.hspPoints({ pEdu: '10', pAge: '34', pInc: '500', pExp: '5', pJp: 'none', pJd: 'no', pTop: 'no', pCert: '0' });
  assert.equal(s.total, 45);
});

test('积分：资格1项5分、2项10分；N1是15分', () => {
  const e = eng({});
  const base = { pEdu: '10', pAge: '34', pInc: '500', pExp: '5', pJp: 'none', pJd: 'no', pTop: 'no', pCert: '0' };
  assert.equal(e.hspPoints(Object.assign({}, base, { pCert: '1' })).total, 50);
  assert.equal(e.hspPoints(Object.assign({}, base, { pCert: '2' })).total, 55);
  assert.equal(e.hspPoints(Object.assign({}, base, { pJp: 'n1' })).total, 60);
});

test('积分规划：只会中文的人，最省的达标组合是 N1 加 2项考试', () => {
  const o = eng({}).options('points', { pEdu: '10', pAge: '34', pInc: '500', pExp: '5', pJp: 'none', pJd: 'no', pTop: 'no', pCert: '0', pLang: 'zh' }).options;
  const combo = o.find((x) => /两样一起做/.test(x.name));
  assert.ok(combo, '应当给出组合方案');
  assert.match(combo.name, /N1/); assert.match(combo.name, /2项/); assert.match(combo.price, /70/);
});

test('选方案：七个主题都能出结果，日元金额后带人民币折算', () => {
  const e = eng({});
  for (const t of e.PLT) {
    const r = e.options(t[0]);
    assert.ok(r.options.length >= 2, t[0]); assert.ok(r.note.length > 10, t[0] + ' 缺说明');
  }
  assert.match(e.options('phone').options[0].price, /日元（约[\d,.]+元）/);
  assert.throws(() => e.options('nope'));
});

test('选方案：配偶是日本人或永住者时，配偶路线排第一', () => {
  const e = eng({});
  assert.equal(e.options('route', { jsp: 'yes' }).options[0].name, '日本人或永住者的配偶');
  assert.notEqual(e.options('route', { jsp: 'no' }).options[0].name, '日本人或永住者的配偶');
});

test('选方案：没有信用卡时，排第一的电话卡不能是只收信用卡的', () => {
  const o = eng({}).options('phone', { card: 'no', usage: '10' }).options;
  assert.ok(!o[0].off, '第一名不应带“不适用”说明：' + o[0].off);
});

test('预算：单身、每月生活费9万日元时，第一年约237.7万日元（电话费按不用信用卡也能付款的最便宜一家算）', () => {
  const o = eng({}).options('budget', { bLife: '9', usage: '10', card: 'no', shop: 'no' }).options;
  assert.match(o[0].price, /237\.7万日元/);
  assert.equal(o.length, 3);
});

test('人民币折算：加号相连的分项不逐个折算，区间两端都折算', () => {
  const e = eng({});
  assert.match(e.cny('约108.6万日元'), /万日元（约[\d.]+万元）/);
  const s = e.cny('译文6,600 + 申请2,500 + 发证2,350日元');
  assert.equal((s.match(/约/g) || []).length <= 1, true);
});

test('合规：士业类别都标为受监管，学校和升学服务不是', () => {
  const e = eng({});
  for (const k of ['gyosei', 'zeirishi', 'sharoshi', 'shiho']) assert.ok(e.REGULATED[k], k);
  assert.ok(!e.REGULATED.edu);
});

test('合规：助手提示词里有不作保证、不记个人编号、只讲正规学历的规则', () => {
  const s = eng({}).SYS;
  for (const w of ['不说“一定能批”', '个人编号', '买学历', '不制作', '资料库暂无']) assert.ok(s.includes(w), w);
});

test('合规：面向用户的数据里没有保证类用语', () => {
  const e = eng({});
  const texts = [];
  for (const t of e.PLT) for (const o of e.options(t[0]).options) texts.push(o.name, o.price, o.sub || '', ...(o.pts || []));
  for (const n of e.NODES) texts.push(n.sum, ...n.rows.map((r) => r[1]), ...n.steps);
  for (const s of texts) assert.ok(!/包过|必过|一定能批|保证获批|保证加分|100%通过/.test(s), s);
});

test('上线规则 1：待核实的法定期限、罚则、在留资格条件不显示具体数字', () => {
  const raw = require('../data/nodes.json'), e = eng({});
  let hidden = 0;
  for (const n of raw) {
    const v = e.NODES.find((x) => x.id === n.id);
    if (v.pending) continue;
    n.rows.forEach((r, i) => {
      const s = v.rows[i]; assert.equal(s[0], r[0]); assert.equal(s[2], r[2]);
      if (!r[2] && r[3]) { assert.doesNotMatch(s[1], /[0-9０-９]/, n.id + ' ' + r[0]); if (s[1] !== r[1]) { hidden++; assert.match(s[1], /待核实/); } }
      else assert.equal(s[1], r[1], n.id + ' ' + r[0] + ' 其他行原样显示');
    });
  }
  assert.ok(hidden > 0, '至少有一行被隐去数字（例如 4-1 可以开始申请的时期）');
  assert.match(e.NODES.find((x) => x.id === '4-1').rows.find((r) => r[0] === '可以开始申请的时期')[1], /^待核实：/);
  // 永驻体检：出国天数和日语的标准没核实，不显示标准的数字，也不判“未达到”
  const r = eng({ status: 'work', pr: true, arrive: '2010-01-01', work: '2012-01-01', jp: 'low', trips: [['2020-01-01', '2020-12-01']] }).prCheck();
  for (const name of ['单次出国', '近10年累计出国', '日语能力']) { const x = r.rows.find((y) => y[0] === name); assert.doesNotMatch(x[1], /半年|2年6个月|B1|183|913/, name); assert.notEqual(x[2], 'bad', name); }
  assert.equal(r.when, null); assert.match(r.why, /出国时间较长/);
});

test('上线规则 2：待核实超过一半的节点显示“资料整理中”，只给官方链接', () => {
  const raw = require('../data/nodes.json'), e = eng({});
  const expect = raw.filter((n) => n.rows.filter((r) => !r[2]).length * 2 > n.rows.length).map((n) => n.id);
  assert.deepEqual(e.NODES.filter((n) => n.pending).map((n) => n.id), expect);
  // PART 3 新加的节点没有核对过的，上线时都是资料整理中（负责人已接受，见 docs/content-drafts/README.md 第 3 节）；其余的 2026-12-25 按能打开的官方全文核对过（docs/handoff/spot-check-2026-12-25.md、spot-check-2026-12-25-2.md）
  assert.deepEqual(expect, ['5-4'], '变了要同步 docs/compliance-review.md 第二节');
  for (const n of e.NODES.filter((x) => x.pending)) {
    assert.deepEqual(n.rows, []); assert.equal(n.cost, '资料整理中'); assert.equal(n.time, '资料整理中'); assert.ok(n.src.length > 0, '要给官方链接');
    assert.deepEqual(n.steps, ['资料整理中：步骤还没对照官方页面核实，请看官方链接'], n.id + ' 的步骤也不显示（3-2 的步骤曾经带着待核实行里的考场和预约规则）');
  }
  assert.ok(!/335日|4个月至6个月/.test(e.kb()), '助手的知识里也不带资料整理中节点的数据');
  assert.ok(!/备齐“永驻材料准备”/.test(e.kb()), '助手的知识里也不带资料整理中节点的步骤');
  assert.ok(!raw.some((n) => /待调研/.test(n.cost + n.time)), '不给用户看内部用语');
});

test('配偶身份：永驻体检按婚姻3年加在留1年算（2027年3月31日以前申请），并写明2027年4月起的年数', () => {
  const r = eng({ status: 'spouse', pr: true, arrive: '2025-06-01', married: '2023-01-10', jp: 'n2' }).prCheck();
  const names = r.rows.map((x) => x[0]);
  assert.ok(names.includes('婚姻持续年数')); assert.ok(!names.includes('就劳或居住资格年数'));
  const m = r.rows.find((x) => x[0] === '婚姻持续年数');
  assert.equal(m[2], 'ok'); assert.match(m[1], /2027年4月1日/); assert.match(m[1], /婚姻5年以上、在留3年以上/, '入管厅 10_00279 第3の1 的原文读过');
  assert.equal(r.rows.find((x) => x[0] === '在留年数')[2], 'ok');
  assert.equal(r.when.getFullYear(), 2026);
});

test('配偶身份：赶不上2027年3月31日的，按婚姻5年加在留3年算；两边的界线正好在4月1日', () => {
  const pc = (now, p) => at(now, Object.assign({ status: 'spouse', pr: true, jp: 'n2' }, p)).prCheck();
  const now = '2026-12-25T03:00:00Z';
  // 旧年数在 2027-03-31 满：还能按旧的
  let r = pc(now, { arrive: '2025-01-01', married: '2024-03-31' });
  assert.equal(r.whenDate, '2027-03-31'); assert.equal(r.needY, 1); assert.equal(r.needM, 3); assert.match(r.note, /只对2027年3月31日以前提交的申请有效/);
  // 晚一天就只能按新的：以前会错写成 2027-04-01
  r = pc(now, { arrive: '2025-01-01', married: '2024-04-01' });
  assert.equal(r.whenDate, '2029-04-01'); assert.equal(r.needY, 3); assert.equal(r.needM, 5); assert.equal(r.note, '');
  assert.match(r.rows.find((x) => x[0] === '婚姻持续年数')[1], /需实际持续5年以上/); assert.match(r.rows[0][1], /需连续3年/);
  // 结婚早、来日晚：看在留年数；新年数先满足也不早于 2027-04-01
  assert.equal(pc(now, { arrive: '2026-04-01', married: '2015-01-01' }).whenDate, '2029-04-01');
  assert.equal(pc(now, { arrive: '2026-03-31', married: '2015-01-01' }).whenDate, '2027-03-31');
  // 到了 2027-04-01 以后，旧年数够了也要按新的
  const p = { arrive: '2025-06-01', married: '2023-01-10' };
  assert.equal(pc('2027-03-31T03:00:00Z', p).whenDate, '2026-06-01');
  r = pc('2027-04-01T03:00:00Z', p); assert.equal(r.whenDate, '2028-06-01'); assert.equal(r.rows[0][2], 'bad');
  // 首页的建议、目标页的路、时间线都带上同一个提醒
  const e = at(now, { status: 'spouse', pr: true, jp: 'n2', lifeGoal: 'pr', arrive: '2025-01-01', married: '2024-03-01' });
  assert.match(e.advice().find((x) => x[0] === '永驻最早什么时候')[1], /只对2027年3月31日以前/);
  assert.match(e.pathsPR().find((x) => x.key === 'spouse').earliestText, /只对2027年3月31日以前/); assert.match(e.prTimeline().earliestText, /只对2027年3月31日以前/);
  // 别的身份不受影响
  assert.equal(at(now, { status: 'work', pr: true, jp: 'n2', arrive: '2020-01-01', work: '2020-01-01' }).prCheck().note, '');
});

test('永驻体检：半年按日历算，只看近10年；到4月新年数也满的配偶不提醒；配偶的别的路更早时提一句；高度人才不看日语', () => {
  const pc = (p) => at('2026-12-25T03:00:00Z', Object.assign({ pr: true, jp: 'n2' }, p)).prCheck();
  const row = (r, k) => r.rows.find((x) => x[0] === k);
  const work = { status: 'work', arrive: '2008-01-01', work: '2010-01-01' };
  // 2025-01-01 到 2025-07-01 是整整半年，只有181天
  let r = pc(Object.assign({ trips: [['2025-01-01', '2025-07-01']] }, work));
  assert.equal(row(r, '单次出国')[5], '建议咨询'); assert.match(row(r, '单次出国')[1], /181天/); assert.equal(r.when, null);
  r = pc(Object.assign({ trips: [['2025-01-01', '2025-06-30']] }, work)); assert.equal(row(r, '单次出国')[5], '已记录'); assert.ok(r.when);
  // 10年以前就回来了的不算
  r = pc(Object.assign({ trips: [['2013-01-01', '2013-11-01']] }, work)); assert.match(row(r, '单次出国')[1], /最长一次0天/); assert.ok(r.when);
  // 2027-04-01 时新年数也满了：不提醒
  assert.equal(pc({ status: 'spouse', arrive: '2010-01-01', married: '2010-01-01' }).note, '');
  assert.match(pc({ status: 'spouse', arrive: '2025-06-01', married: '2023-01-10' }).note, /^按现在这个年数只对2027年3月31日以前.*2028年6月1日起满足/);
  // 配偶同时有80分：按积分更早，只提示，不改日期
  r = pc({ status: 'spouse', arrive: '2025-12-01', married: '2025-06-01', hsp: '80' });
  assert.equal(r.whenDate, '2030-06-01'); assert.match(r.note, /可能更早（年数现在已经满了），按哪一条申请请咨询行政书士/);
  assert.equal(row(pc({ status: 'hsp', arrive: '2025-01-01', jp: 'low' }), '日语能力')[5], '按指南不看');
  assert.equal(row(pc(Object.assign({}, work, { jp: 'low' })), '日语能力')[5], '待确认');
});

test('永驻要看的缴费年数按身份：就劳5年和2年、配偶3年和2年、70分3年、80分1年和1年', () => {
  const txt = (p) => at('2026-12-25T03:00:00Z', Object.assign({ pr: true }, p)).prCheck().rows.find((x) => x[0] === '税和社保按期缴纳')[1];
  for (const [p, j, n] of [[{ status: 'work' }, 5, 2], [{ status: 'spouse' }, 3, 2], [{ status: 'hsp' }, 3, 2], [{ status: 'work', hsp: '80' }, 1, 1]])
    assert.ok(txt(p).startsWith('资料写的：近' + j + '年住民税、近' + n + '年年金和医保的缴纳资料'), JSON.stringify(p) + ' ' + txt(p).slice(0, 40));
  const T = at('2026-12-25T03:00:00Z', { status: 'spouse', pr: true, arrive: '2026-04-01', married: '2025-06-01' }).prTimeline();
  assert.equal(T.earliest, '2030-06-01'); assert.ok(T.milestones.some((m) => m.date === '2027-06-01' && /住民税.*近3年/.test(m.text)));
});

test('有法定期限的任务没填日期时，写清楚期限怎么算（以前页面显示“无法定期限”）', () => {
  let v = eng({ status: 'work' }).compute();
  assert.match(v['1-1'].note, /14天内/); assert.equal(v['1-1'].due, null); assert.match(v['4-1'].note, /到期以前/); assert.equal(v['4-1'].due, null);
  v = eng({ status: 'work', addr: '2026-11-20', exp: '2027-11-20' }).compute();
  assert.equal(v['1-1'].note, ''); assert.equal(v['4-1'].note, ''); assert.ok(v['1-1'].due && v['4-1'].due);
});

test('配偶身份：路线里的申报任务提示离婚或配偶去世时14天内申报；工作不受限制', () => {
  const e = eng({ status: 'spouse', entry: '2026-11-18', addr: '2026-11-20' });
  assert.match(e.compute()['4-2'].note, /14天内/);
  assert.equal(e.jobFit('全职', 'site')[0], 'ok');
});

test('特定技能：就劳5年那一项提示不算在内；找工作提示只能做所属行业', () => {
  const e = eng({ status: 'ssw', pr: true, arrive: '2019-01-01', work: '2019-01-01', jp: 'n2' });
  const row = e.prCheck().rows.find((x) => x[0] === '就劳或居住资格年数');
  assert.equal(row[2], 'warn'); assert.match(row[1], /不算在内/);
  assert.equal(e.jobFit('全职', 'pro')[0], 'warn');
});

// ---------- 2026-11-27 审查的回归测试（docs/review-2026-11-27.md，engine-logic 和法条核对两节） ----------
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const ENGINE = path.join(__dirname, '..', 'src', 'engine.js');
const at = (now, profile, events) => createEngine({ profile: Object.assign({}, EMPTY_PROFILE, profile), events, now });
const evDates = (e) => e.reminders().filter((r) => r.tag === '事件').map((r) => r.date + ' ' + r.txt);
const state = (r, name) => (r.rows.find((x) => x[0] === name) || [])[2];

test('时区：服务器在 UTC 或洛杉矶时，“今天”和期限仍按日本时间的日历日算', () => {
  // 2026-12-03T15:30Z 是日本时间12月4日0点30分，正好是住民登记的期限日
  const script = `const E=require(${JSON.stringify(ENGINE)});
    const e=E({profile:{status:'work',entry:'2026-08-31',addr:'2026-11-20',exp:'2027-03-31',ins:true,trips:[]},now:'2026-12-03T15:30:00Z',events:[{type:'birth',date:'2026-12-01'}]});
    const late=E({profile:{status:'work',addr:'2026-11-20',ins:true,trips:[]},now:'2026-12-04T14:59:00Z'});
    console.log(JSON.stringify({advice:e.advice()[0][1],today:e.fmt(e.today()),late:late.advice()[0][1],rem:e.reminders().map(r=>[r.date,e.fmt(r.d),JSON.parse(JSON.stringify(r.d)).slice(0,10)])}))`;
  const outs = ['UTC', 'America/Los_Angeles', 'Asia/Tokyo', 'Pacific/Kiritimati'].map((TZ) => JSON.parse(execFileSync(process.execPath, ['-e', script], { env: Object.assign({}, process.env, { TZ }), encoding: 'utf8' })));
  for (const o of outs) {
    assert.match(o.advice, /2026年12月4日（今天）/);
    assert.equal(o.today, '2026年12月4日');
    assert.match(o.late, /2026年12月4日（今天）/, '日本时间12月4日23点59分仍是期限当天');
    assert.deepEqual(o, outs[0], '不同时区下结果应当完全一样');
    for (const r of o.rem) { assert.equal(r[2], r[0], '序列化后的日期部分要和日历日一致'); const m = /^(\d+)-(\d+)-(\d+)$/.exec(r[0]); assert.equal(r[1], +m[1] + '年' + +m[2] + '月' + +m[3] + '日'); }
  }
  assert.ok(outs[0].rem.some((r) => r[0] === '2026-12-04'));
});

test('月份加减：目标月没有这一天时取月末，不滚到下个月', () => {
  const dates = (p) => { const m = {}; at('2026-11-27T03:00:00Z', Object.assign({ status: 'work', ins: true }, p)).reminders().forEach((r) => { m[r.txt] = r.date; }); return m; };
  let m = dates({ entry: '2026-08-31', exp: '2027-03-31' });
  assert.equal(m['在留更新：开始准备材料'], '2026-11-30');
  assert.equal(m['在留更新：确认可以开始申请的时期'], '2026-12-31');
  assert.equal(m['在留更新：尽快递交'], '2027-02-28');
  assert.equal(m['入境满6个月：去银行办理账户的居住者变更'], '2027-02-28');
  m = dates({ entry: '2026-08-30', exp: '2027-05-31' });
  assert.equal(m['在留更新：确认可以开始申请的时期'], '2027-02-28');
  assert.equal(m['在留更新：尽快递交'], '2027-04-30');
  assert.equal(m['入境满6个月：去银行办理账户的居住者变更'], '2027-02-28');
  assert.equal(dates({ exp: '2028-03-31' })['在留更新：尽快递交'], '2028-02-29', '闰年取2月29日');
  assert.equal(dates({ entry: '2026-10-15', exp: '2028-01-15' })['入境满6个月：去银行办理账户的居住者变更'], '2027-04-15', '普通日期不受影响');
  // 2月29日来日的人，1年的周年日是2月28日
  assert.equal(at('2026-11-27', { status: 'spouse', pr: true, arrive: '2024-02-29', married: '2020-01-01', jp: 'n2' }).prCheck().whenDate, '2025-02-28');
});

test('永驻体检：年数在周年当天就算达标，和 when、建议里的说法一致', () => {
  const p = { status: 'work', pr: true, arrive: '2016-11-27', work: '2021-11-27', jp: 'n2' };
  const on = at('2026-11-27T03:00:00Z', p), r = on.prCheck();
  assert.equal(state(r, '在留年数'), 'ok'); assert.equal(state(r, '就劳或居住资格年数'), 'ok');
  assert.match(r.rows[0][1], /现10\.0年/); assert.equal(r.rows[0][3], 1);
  assert.equal(r.whenDate, '2026-11-27');
  assert.match(on.advice().find((x) => x[0] === '永驻最早什么时候')[1], /年数条件已满/);
  const before = at('2026-11-26T03:00:00Z', p), rb = before.prCheck();
  assert.equal(state(rb, '在留年数'), 'bad'); assert.equal(state(rb, '就劳或居住资格年数'), 'bad');
  assert.match(rb.rows[0][1], /现9\.9年/, '差一天时不能显示成10.0年');
  assert.equal(rb.whenDate, '2026-11-27');
  assert.match(before.advice().find((x) => x[0] === '永驻最早什么时候')[1], /2026年11月27日.*还有 1 天/);
  const sp = at('2026-11-27T03:00:00Z', { status: 'spouse', pr: true, arrive: '2025-11-27', married: '2023-11-27', jp: 'n2' }).prCheck();
  assert.equal(state(sp, '在留年数'), 'ok'); assert.equal(state(sp, '婚姻持续年数'), 'ok'); assert.equal(sp.whenDate, '2026-11-27');
});

test('永驻体检：身份是高度专门职、积分没填时按70分（3年）算，不按10年和就劳5年', () => {
  const e = at('2026-11-27T03:00:00Z', { status: 'hsp', pr: true, arrive: '2023-01-01', work: '2023-01-01', hsp: '0', jp: 'n2' }), r = e.prCheck();
  assert.match(r.rows[0][1], /需连续3年/); assert.equal(r.rows[0][2], 'ok');
  assert.ok(!r.rows.some((x) => x[0] === '就劳或居住资格年数'));
  assert.equal(r.whenDate, '2026-01-01'); assert.equal(r.needY, 3);
  assert.match(e.advice().find((x) => x[0] === '永驻最早什么时候')[1], /在留 3 年/);
  for (const hsp of ['', undefined]) assert.equal(at('2026-11-27', { status: 'hsp', pr: true, arrive: '2025-01-01', hsp, jp: 'n2' }).prCheck().whenDate, '2028-01-01');
  assert.equal(at('2026-11-27', { status: 'hsp', pr: true, arrive: '2025-01-01', hsp: '80', jp: 'n2' }).prCheck().whenDate, '2026-01-01');
  assert.equal(at('2026-11-27', { status: 'work', pr: true, arrive: '2025-01-01', work: '2025-01-01', hsp: '0', jp: 'n2' }).prCheck().needY, 10, '其他身份不受影响');
});

test('永驻体检：缺日期、特定技能、长期出国或有不达标的项目时，不给出已经过去的“最早时点”', () => {
  const cases = [
    [{ status: 'work', arrive: '2010-01-01', work: '' }, /开始持有工作类签证（就劳资格）的日期.*永驻体检/],
    [{ status: 'spouse', arrive: '2020-01-01', married: '' }, /结婚日期/],
    [{ status: 'ssw', arrive: '2015-01-01', work: '2020-01-01' }, /特定技能1号/],
    [{ status: 'work', arrive: '2010-01-01', work: '2012-01-01', trips: [['2020-01-01', '2022-06-01']] }, /出国时间较长/],
    [{ status: 'work', arrive: '', work: '2012-01-01' }, /来日日期/],
    [{ status: 'work', arrive: '2010-02-30', work: '2012-01-01' }, /来日日期/],
  ];
  for (const [p, why] of cases) {
    const e = at('2026-11-27T03:00:00Z', Object.assign({ pr: true, jp: 'n2' }, p)), r = e.prCheck();
    assert.equal(r.when, null, JSON.stringify(p)); assert.equal(r.whenDate, ''); assert.match(r.why, why);
    const a = e.advice().find((x) => x[0] === '永驻最早什么时候');
    assert.ok(!/年数条件已满（|在留年数已满/.test(a[1]), a[1]);
  }
  // 条件都达标时照常给出日期；年数还没满时给出将来的日期
  const ok = at('2026-11-27T03:00:00Z', { status: 'work', pr: true, jp: 'n2', arrive: '2010-01-01', work: '2012-01-01' }).prCheck();
  assert.equal(ok.whenDate, '2020-01-01'); assert.equal(ok.why, '');
  assert.ok(ok.when instanceof Date);
  const fut = at('2026-11-27T03:00:00Z', { status: 'work', pr: true, jp: 'n2', arrive: '2019-04-01', work: '2023-04-01' }).prCheck();
  assert.equal(fut.whenDate, '2029-04-01');
  // 缴费不再按自报的勾选（pay）判断：没勾也照常给日期，这一项只并列资料写的和你记录的，永远不是“未达到”
  const np = at('2026-11-27T03:00:00Z', { status: 'work', pr: true, jp: 'n2', arrive: '2010-01-01', work: '2012-01-01', pay: false }).prCheck();
  assert.equal(np.whenDate, '2020-01-01');
  const payRow = np.rows.find((x) => x[0] === '税和社保按期缴纳');
  assert.equal(payRow[2], 'warn'); assert.match(payRow[1], /资料写的：.*你记录的：/);
  for (const pay of [true, false]) assert.notEqual(at('2026-11-27', { status: 'work', pr: true, pay }).prCheck().rows.find((x) => x[0] === '税和社保按期缴纳')[2], 'bad');
  // 只要 when 有值且已过，就不能有不达标的项目
  for (const [p] of cases) { const r = at('2026-11-27', Object.assign({ pr: true, jp: 'n2' }, p)).prCheck(); assert.ok(!(r.when && r.rows.some((x) => x[2] === 'bad'))); }
});

test('积分规划：已有指定大学或资格加分时，“提高年收”仍给出最近的一档', () => {
  for (const x of [{}, { pTop: 'yes' }, { pCert: '2' }, { pTop: 'yes', pCert: '2' }]) {
    const o = eng({}).options('points', Object.assign({ pAge: '34', pInc: '500', pEdu: '10', pExp: '5', pJp: 'n1', pJd: 'no', pTop: 'no', pCert: '0' }, x)).options.filter((c) => /年收提高/.test(c.name));
    assert.equal(o.length, 1, JSON.stringify(x)); assert.match(o[0].name, /600万日元/); assert.match(o[0].price, /^加 5 分/);
  }
});

test('积分：年龄没填或不是数字时不给年龄分', () => {
  const e = eng({});
  for (const pAge of ['', 'abc']) { const s = e.hspPoints({ pAge, pInc: '500' }); assert.equal(s.b['年龄'], 0); assert.equal(s.b['年收'], 0); assert.ok(Number.isFinite(s.total)); }
  assert.equal(e.hspPoints({ pAge: '29' }).b['年龄'], 15);
  assert.doesNotThrow(() => eng({}).options('points', { pAge: '' }));
});

test('日期校验：不存在的日期不通过，也不会产生 NaN 的期限', () => {
  const e = at('2026-11-27T03:00:00Z', { status: 'spouse', exp: '2027-02-30', entry: '2026-13-01', addr: '2026-00-10', trips: [['2026-02-30', '2026-03-05']] },
    [{ type: 'divorce', date: '2026-13-01' }, { type: 'move', date: '2026-02-30' }, { type: 'move', date: '2026-00-10' }, { type: 'birth', date: 'abc' }, { type: 'birth' }, { type: 'constructor', date: '2026-11-01' }, { type: 'move', date: '2026-11-01' }]);
  for (const s of ['2026-13-01', '2026-02-30', '2026-00-10', '2027-02-29', '2026-04-31', '2026-1-1', '', null, undefined, 20261101]) assert.equal(e.isDate(s), false, String(s));
  for (const s of ['2026-11-27', '2028-02-29', '2026-12-31']) assert.equal(e.isDate(s), true, s);
  const rem = e.reminders();
  assert.deepEqual(rem.filter((r) => r.tag === '事件').map((r) => r.date), ['2026-11-15']);
  for (const r of rem) { assert.ok(!Number.isNaN(r.d.getTime())); assert.match(r.date, /^\d{4}-\d{2}-\d{2}$/); assert.ok(!/NaN/.test(e.fmt(r.d))); }
  assert.ok(!/NaN/.test(JSON.stringify(e.plan()) + JSON.stringify(e.advice()) + JSON.stringify(e.prCheck())));
  assert.ok(!e.reminders().some((r) => r.tag === '在留'), '不存在的期满日不产生更新提醒');
});

test('事件：出生届把出生当天算第1天，期限是出生日加13天；在留资格取得是30天', () => {
  const r = evDates(at('2026-11-27T03:00:00Z', { status: 'work' }, [{ type: 'birth', date: '2026-11-27' }]));
  assert.equal(r.length, 2);
  assert.match(r[0], /^2026-12-10 孩子出生：14天内到区役所办出生届/);
  assert.match(r[1], /^2026-12-27 孩子出生：30天内向入管申请在留资格取得/);
});

test('事件：所属机关的届出只对有这项义务的身份提醒，配偶、家族滞在、永住者没有', () => {
  const ev = [{ type: 'job_change', date: '2026-11-01' }];
  for (const s of ['work', 'hsp', 'student', 'ssw', 'biz']) {
    const r = at('2026-11-27', { status: s }, ev).reminders().filter((x) => x.tag === '事件');
    assert.equal(r.length, 1, s); assert.equal(r[0].date, '2026-11-15'); assert.match(r[0].txt, /所属机关/); assert.match(r[0].src.law, /第19条の16/);
  }
  for (const s of ['spouse', 'family', 'pr', 'none', 'short']) assert.equal(evDates(at('2026-11-27', { status: s }, ev)).length, 0, s);
  const src = (s) => at('2026-11-27', { status: s }, ev).reminders().find((x) => x.tag === '事件').src;
  assert.match(src('work').url, /nyuukokukanri10_00015/); assert.match(src('ssw').law, /第2号/);
  assert.match(src('student').url, /nyuukokukanri10_00014/); assert.match(src('biz').law, /第1号/);
});

test('事件：配偶者的届出只对配偶身份和家族滞在提醒；家族滞在的说法限定为以配偶身份持有的人', () => {
  const ev = [{ type: 'divorce', date: '2026-11-01' }];
  const sp = at('2026-11-27', { status: 'spouse' }, ev).reminders().filter((x) => x.tag === '事件');
  assert.equal(sp.length, 1); assert.equal(sp[0].date, '2026-11-15'); assert.match(sp[0].txt, /^离婚或配偶去世：14天内/);
  const fa = at('2026-11-27', { status: 'family' }, ev).reminders().filter((x) => x.tag === '事件');
  assert.equal(fa.length, 1); assert.match(fa[0].txt, /^如果你是以配偶身份持有家族滞在/); assert.equal(fa[0].date, '2026-11-15');
  for (const r of [sp[0], fa[0]]) { assert.match(r.src.law, /第19条の16第3号/); assert.match(r.src.url, /nyuukokukanri10_00016/); }
  for (const s of ['work', 'hsp', 'student', 'ssw', 'biz', 'pr']) assert.equal(evDates(at('2026-11-27', { status: s }, ev)).length, 0, s);
});

test('路线：4-2 申报任务对家族滞在显示配偶者的届出，对永住者不适用', () => {
  const st = (s) => at('2026-11-27', { status: s, entry: '2026-11-18', addr: '2026-11-20' }).compute()['4-2'];
  for (const s of ['work', 'hsp', 'student', 'ssw', 'biz']) { assert.equal(st(s).state, 'todo', s); assert.match(st(s).note, /换工作/); }
  assert.equal(st('spouse').state, 'todo'); assert.match(st('spouse').note, /^离婚或配偶去世/);
  assert.equal(st('family').state, 'todo'); assert.match(st('family').note, /^如果你是以配偶身份持有家族滞在/); assert.match(st('family').note, /14天内/);
  assert.equal(st('pr').state, 'na');
  const src = eng({}).NODES.find((n) => n.id === '4-2').src.map((x) => x[1]).join(' ');
  for (const k of ['nyuukokukanri10_00014', 'nyuukokukanri10_00015', 'nyuukokukanri10_00016']) assert.ok(src.includes(k), k);
});

test('事件：每条期限规则都带法条和官方链接，并带到提醒里', () => {
  const e = eng({}), urls = [];
  for (const k of Object.keys(e.EVRULES)) {
    const r = e.EVRULES[k];
    assert.equal(typeof r[0], 'string'); assert.ok(r[1].length > 0, k);
    for (const x of r[1]) { assert.ok(Number.isInteger(x.n) && x.txt, k); assert.ok(x.src && x.src.law && x.src.title, k); assert.match(x.src.url, /^https:\/\/www\.moj\.go\.jp\//); urls.push(x.src.url); }
  }
  for (const k of ['nyuukokukanri10_00014', 'nyuukokukanri10_00015', 'nyuukokukanri10_00016', 'nyuukokukanri10_00023', '16-10', 'FAMILYREGISTER/5-1']) assert.ok(urls.some((u) => u.includes(k)), k);
  const rem = at('2026-11-27', { status: 'work', entry: '2026-01-10', addr: '2026-01-12', exp: '2027-11-20', ins: true }, [{ type: 'move', date: '2026-11-20' }, { type: 'birth', date: '2026-11-20' }]).reminders();
  const evs = rem.filter((r) => r.tag === '事件');
  assert.equal(evs.length, 3);
  assert.deepEqual(evs.map((r) => r.src.law), ['戸籍法第49条', '入管法第19条の9第1項', '入管法第22条の2・第22条の3']);
  for (const r of rem) { assert.ok('src' in r && 'date' in r && r.d instanceof Date); if (r.tag !== '事件') assert.equal(r.src, null); }
});

test('事件：短期滞在记录孩子出生也有出生届和在留资格取得的期限；别的事件没有；人在中国的都没有', () => {
  const birth = [{ type: 'birth', date: '2026-11-01' }];
  const sh = at('2026-11-27', { status: 'short' }, birth).reminders();
  const ev = sh.filter((r) => r.tag === '事件');
  assert.deepEqual(ev.map((r) => r.date), ['2026-11-14', '2026-12-01']);
  assert.match(ev[0].src.law, /戸籍法第49条/); assert.match(ev[1].src.law, /第22条の2/);
  assert.ok(sh.some((r) => /第0关/.test(r.txt)), '原来的提示还在');
  assert.deepEqual(sh.map((r) => r.date), sh.map((r) => r.date).slice().sort(), '按日期排好');
  for (const type of ['job_change', 'move', 'divorce']) assert.equal(evDates(at('2026-11-27', { status: 'short' }, [{ type, date: '2026-11-01' }])).length, 0, type);
  assert.equal(evDates(at('2026-11-27', { status: 'none' }, birth)).length, 0);
  // eventDeadlines：单独问一件事按当前身份有没有期限（助手和页面用）
  assert.equal(at('2026-11-27', { status: 'short' }).eventDeadlines(birth[0]).length, 2);
  assert.equal(at('2026-11-27', { status: 'spouse' }).eventDeadlines({ type: 'job_change', date: '2026-11-01' }).length, 0);
  assert.equal(at('2026-11-27', { status: 'work' }).eventDeadlines({ type: 'constructor', date: '2026-11-01' }).length, 0);
});

test('事件：高度专门职换工作的期限带两个官方页面（契约机关和活动机关）', () => {
  const src = at('2026-11-27', { status: 'hsp' }, [{ type: 'job_change', date: '2026-11-01' }]).reminders().find((x) => x.tag === '事件').src;
  assert.match(src.url, /nyuukokukanri10_00015/);
  assert.equal(src.more.length, 1); assert.match(src.more[0].url, /^https:\/\/www\.moj\.go\.jp\/.*nyuukokukanri10_00014/); assert.match(src.more[0].title, /活动/);
});

test('路线：4-2 的标题、说明和步骤不只写换工作，配偶身份的人看到的也说得通', () => {
  const e = at('2026-11-27', { status: 'spouse', entry: '2026-11-18', addr: '2026-11-20' });
  const n = e.NODES.find((x) => x.id === '4-2'), t = e.plan().tasks.find((x) => x.id === '4-2');
  assert.doesNotMatch(n.t, /^换工作/); assert.match(n.t, /婚姻/); assert.equal(t.title, n.t);
  assert.match(n.sum, /离婚或配偶去世/); assert.match(n.sum, /换工作/);
  assert.ok(n.steps.some((s) => /配偶/.test(s) && /离婚或配偶去世后14天内/.test(s)), '步骤里要有配偶者届出');
  assert.ok(n.steps.some((s) => /就劳/.test(s) && /契约结束，或离开原学校、机构后14天内申报/.test(s) && /按签约日算/.test(s)), '所属机关届出的步骤写明适用的身份');
  // 期限提醒里提到这个任务时用的是现在的标题
  const txt = at('2026-11-27', { status: 'work' }, [{ type: 'job_change', date: '2026-11-01' }]).reminders().find((x) => x.tag === '事件').txt;
  assert.ok(txt.includes('见任务“' + n.t + '”'));
});

test('提示词：工具没有返回期限时不让助手下“没有法定届出”的结论', () => {
  const sys = eng({}).SYS;
  assert.doesNotMatch(sys, /说明按他现在的在留资格没有对应的法定届出/);
  assert.match(sys, /本工具没有登记到对应的期限，这不代表没有其他手续/); assert.match(sys, /以入管厅或区役所的说明为准/);
});

// 数字、金额、日期、期间：按 NFKC 统一全角，日期按整个“年月日”取
const numTokens = (s) => s.normalize('NFKC').match(/\d+年\d+月(?:\d+日)?|\d+月\d+日|\d[\d,.]*(?:万日元|日元|元|%|个月|天|岁|分|年度|年|日|月|期|次)?/g) || [];
// 一段文字里有没有这个数字：带单位的按前后不挨着数字的子串找；光是数字（如“第1期”的 1）只和那段文字里切出来的数字比，
// 不把“2026年度”里的 6、“1月1日”里的 1 当成泄露（PART 2 加的纳期行有很多一位数）
const hasToken = (txt, t) => {
  const s = txt.normalize('NFKC'), esc = t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  if (/^[\d,.]+$/.test(t)) return numTokens(s).includes(t);
  return new RegExp('(?<![\\d,.])' + esc + '(?![\\d])').test(s);
};
// 已知不是泄露的：1-4 依据的标题是指南本身的改定日（5-1 已核实的“适用时期”也写着），和待核实行讲的“免除期间怎么评价”不是一回事
// 4-4 依据的标题“2026年8月最终改订”是国税厅资料的改订月，和待核实的纳期限（第2期8月末）不是一回事
const LEAK_OK = { '1-4': ['2026年10月1日'], '4-4': ['8月'] };
test('上线规则 1、2 不能被绕过：待核实行里隐去的数字，也不出现在同一节点的概要、费用、用时、步骤和依据标题里', () => {
  const raw = require('../data/nodes.json'), e = eng({}), bad = [];
  for (const n of raw) {
    const v = e.NODES.find((x) => x.id === n.id);
    // 隐去的行：待核实又标了 r[3] 的（规则 1）；资料整理中的节点是全部待核实行（规则 2）
    const hidden = n.rows.filter((r) => !r[2] && (v.pending || r[3]) && /[0-9０-９]/.test(r[1]));
    const ok = n.rows.filter((r) => r[2]).map((r) => r[1].normalize('NFKC')).join('\n');
    const fields = { sum: v.sum, cost: v.cost, time: v.time, steps: v.steps.join('\n'), src: v.src.map((x) => x[0]).join('\n') };
    for (const r of hidden) for (const t of new Set(numTokens(r[1]))) {
      if (ok.includes(t) || (LEAK_OK[n.id] || []).includes(t)) continue; // 同一节点已核实的行里也有，不算泄露
      for (const [k, txt] of Object.entries(fields)) if (hasToken(txt, t)) bad.push(n.id + ' ' + r[0] + ' → ' + k + ' 里有 ' + t);
    }
  }
  assert.deepEqual(bad, []);
  // 5-3 的施行日没有官方的政令原文，概要和依据标题里都不写日期
  const v53 = e.NODES.find((x) => x.id === '5-3');
  assert.doesNotMatch(v53.sum + v53.src.map((x) => x[0]).join(''), /2027年4月1日/);
});

// 1-4 的国民年金保险料：依据里的日本年金机构页面上有，但没有单列成一行，也没有在这一轮重新打开核对（docs/compliance-review.md 第四节后的说明）
const COST_OK = { '1-4': ['17,920日元'] };
test('费用里的具体金额要么来自同一节点已核实的行，要么那一段标了待核实（4-6 曾经写着没有来源的银行手续费）', () => {
  const raw = require('../data/nodes.json'), e = eng({}), bad = [];
  for (const n of raw) {
    const v = e.NODES.find((x) => x.id === n.id);
    if (v.pending) continue;
    const ok = n.rows.filter((r) => r[2]).map((r) => r[1].normalize('NFKC')).join('\n');
    for (const seg of v.cost.split(/[；;]/)) {
      if (/待核实|待实测|待调研|待现场确认/.test(seg)) continue;
      for (const t of numTokens(seg)) if (/日元|元|%/.test(t) && !ok.includes(t) && !(COST_OK[n.id] || []).includes(t)) bad.push(n.id + ' 费用「' + seg + '」里的 ' + t);
    }
  }
  assert.deepEqual(bad, []);
  assert.doesNotMatch(e.NODES.find((x) => x.id === '4-6').cost, /三菱/);
});

test('4-1 手续费写明新标准的适用范围：2026年10月1日以后申请的才按新金额', () => {
  const n = eng({}).NODES.find((x) => x.id === '4-1');
  const fee = n.rows.find((r) => r[0] === '手续费（窗口）');
  for (const s of [fee[1], n.sum, n.cost]) { assert.match(s, /2026年10月1日以后/); assert.match(s, /6,000日元/); }
});

// N1（eval 第2轮）：routeOptions 把节点里标“待核实”的715元签证费写成了确定数字，模型照说。
// get_options 返回的金额，只要在节点资料里只出现在待核实的内容里（没有出现在已核实的行里），那一段就必须带待核实一类的标记。
test('方案里的金额：对应节点待核实内容的，必须带“待核实”（routeOptions 的签证费曾经没带）', () => {
  const raw = require('../data/nodes.json'), e = eng({}), bad = [];
  const MARK = /待核实|待实测|待调研|待查|待复核|待现场确认/;
  const ok = raw.flatMap((n) => n.rows.filter((r) => r[2]).map((r) => r[1])).join('\n').normalize('NFKC');
  const pending = raw.flatMap((n) => [...n.rows.filter((r) => !r[2]).map((r) => r[1]), ...[n.cost, n.time].flatMap((x) => x.split(/[；;]/)).filter((x) => MARK.test(x))]).join('\n').normalize('NFKC');
  const money = (s) => (s.normalize('NFKC').match(/\d[\d,.]*(?:万)?(?:日元|元)/g) || []);
  const variants = { route: [{}, { deg: 'yes', offer: 'yes' }, { spouse: 'yes' }, { jsp: 'yes' }, { deg: 'no', offer: 'no' }] };
  let checked = 0;
  for (const [topic] of e.PLT) for (const params of variants[topic] || [{}]) {
    const r = eng({}).options(topic, params);
    const texts = [r.note, ...r.options.flatMap((o) => [o.price, o.sub || '', ...(o.pts || [])])];
    for (const t of texts) for (const seg of t.replace(/（约[^）]*）/g, '').split(/[；;。]/)) {
      for (const tok of money(seg)) {
        if (!pending.includes(tok) || ok.includes(tok)) continue;
        checked++;
        if (!MARK.test(seg)) bad.push(topic + ' ' + JSON.stringify(params) + '「' + seg + '」里的 ' + tok);
      }
    }
  }
  assert.deepEqual(bad, []);
  assert.ok(checked > 0, '至少检查到一处（路线的签证费）');
});

test('积分规划：在线学位、同等学力这类能否算分还没确认的途径不显示加分数字，不当“最适合”，也不参加组合', () => {
  const e = eng({});
  const opts = e.options('points', { pEdu: '10', pAge: '32', pInc: '500', pExp: '5', pLang: 'both' }).options;
  const ids = ['美国金门大学在线MBA', '美国佐治亚理工学院在线计算机硕士', '美国伊利诺伊大学香槟分校在线MBA', '英国爱丁堡大学在线数据科学硕士', '美国金门大学在线DBA', '中国高校的同等学力申硕'];
  for (const name of ids) {
    const c = opts.find((o) => o.name.startsWith(name));
    assert.ok(c, name + ' 要列出来');
    assert.equal(c.unconfirmed, true);
    assert.doesNotMatch(c.price + c.sub + c.pts.join(''), /\d+ ?分/, name + ' 不能有加分数字');
    assert.match(c.pts.join(''), /行政书士/);
  }
  // 日本的大学院照常算分
  assert.match(opts.find((o) => o.name.startsWith('神户大学')).price, /加 \d+ 分/);
  // 只剩待确认的途径时组合里也不出现它们
  const low = e.options('points', { pEdu: '10', pAge: '42', pInc: '300', pExp: '3', pLang: 'zh', pJp: 'n1', pCert: '2' }).options;
  for (const o of low) if (/^两样一起做/.test(o.name)) for (const name of ids) assert.ok(!o.name.includes(name), o.name);
});

test('取得学历：在线学位那张卡也不写加分数字（能否算分还没确认）', () => {
  const e = eng({});
  for (const goal of ['work', 'points']) {
    const c = e.options('degree', { edu: 'ba', goal }).options.find((o) => /在线/.test(o.name));
    if (goal === 'points') assert.ok(c, '目标是加分时要列出在线学位');
    if (c) assert.doesNotMatch(c.name + c.price + c.sub + c.pts.join(''), /\d+ ?分/);
  }
});

test('积分卡片：不把“可作为永驻申请的在留期间要件之一”改写成“满几年可申请永驻”（第1条）', () => {
  const e = eng({});
  for (const p of [{ pEdu: '10', pAge: '32', pInc: '500', pExp: '5', pLang: 'both' }, { pEdu: '25', pAge: '29', pInc: '800', pExp: '10', pJp: 'n1', pJd: 'yes', pTop: 'yes' }]) {
    const all = e.options('points', p).options.map((o) => o.name + o.price + o.sub + o.pts.join('')).join('\n');
    assert.doesNotMatch(all, /可申请永驻/);
  }
  assert.match(e.options('points', { pEdu: '25', pAge: '29', pInc: '800', pExp: '10', pJp: 'n1', pJd: 'yes', pTop: 'yes' }).options[0].sub, /要件之一/);
});

test('引擎只在一处按账号建（src/state.js 的 engineState）：src/ 里别的 createEngine({ 只有取静态数据和不带账号的几处', () => {
  const fs = require('node:fs'), path = require('node:path'), dir = path.join(__dirname, '..', 'src');
  const hits = [];
  for (const f of fs.readdirSync(dir).filter((x) => x.endsWith('.js'))) {
    fs.readFileSync(path.join(dir, f), 'utf8').split('\n').forEach((l, i) => { if (/createEngine\(/.test(l) && !/function createEngine|require\(|^\s*\/\//.test(l)) hits.push(f + ':' + l.trim().slice(0, 90)); });
  }
  // 允许的：state.js（按账号建）；server.js 的 ref（静态数据）；billing、notifier（静态数据）；assistant 取 OPTION_PARAMS；forms 按表格里的日期单算一个期限（没有账号）
  const allowed = [/^state\.js:/, /^server\.js:const ref = createEngine\(\{ now: nowOf\(\) \}\)/, /^billing\.js:const REF = createEngine\(\{\}\)/, /^notifier\.js:const REF = createEngine\(\{\}\)/, /^assistant\.js:const OPTION_PARAMS = createEngine\(\)\.OPTION_PARAMS/, /^forms\.js:const e = createEngine\(\{ profile: \{ status: 'work', addr: v\('move_date'\) \}/, /^validate\.js:.*require\('\.\/engine'\)\(\)/];
  const bad = hits.filter((h) => !allowed.some((re) => re.test(h)));
  assert.deepEqual(bad, [], '按账号建引擎请用 src/state.js 的 engineState：\n' + bad.join('\n'));
  // eval/sub.js 也用 engineState（eval/run.js 的提示词指纹是固定的测试用户，没有库）
  assert.match(fs.readFileSync(path.join(__dirname, '..', 'eval', 'sub.js'), 'utf8'), /engineFor\(store, user, NOW\)/);
});

test('engineState：带上事件、标记完成的日期（done_log）和以后的缴费记录', async () => {
  const { createStore } = require('../src/store');
  const { engineState } = require('../src/state');
  const st = createStore(), u = await st.createUser('t');
  await st.addEvent(u.id, { type: 'move', date: '2026-11-01' }); await st.logDone(u.id, '1-1', '2026-12-04', '2026-11-25');
  const s = await engineState(st, await st.getUser(u.id), '2026-11-27');
  assert.equal(s.events.length, 1); assert.equal(s.events[0].doneOn, null);
  assert.deepEqual(s.doneLog.map((x) => Object.assign({}, x)), [{ nodeId: '1-1', doneOn: '2026-11-25', dueOn: '2026-12-04' }]);
  assert.deepEqual(s.ledger, []); assert.equal(s.now, '2026-11-27');
  await st.close();
});

// ---------- PART 3：新节点（5-4、5-5、第 6 关“生活事件”）的状态规则和数据 ----------
const PERSONAS = require('./fixtures/personas.json');
const PNAMES = Object.keys(PERSONAS).filter((k) => !k.startsWith('_'));
const at3 = (profile, extra) => createEngine(Object.assign({ profile: Object.assign({}, EMPTY_PROFILE, { cond: {} }, profile), now: '2026-11-27' }, extra || {}));

test('PART 3：每个节点在六个人物下都有状态（progress 不读到 undefined），参考节点的状态是 ref', () => {
  for (const name of PNAMES) {
    const e = at3(PERSONAS[name]), R = e.compute();
    for (const n of e.NODES) assert.ok(R[n.id] && ['todo', 'done', 'locked', 'na', 'ref'].includes(R[n.id].state), name + ' ' + n.id);
    const pg = e.progress(R);
    assert.ok(Number.isFinite(pg.xp) && Number.isFinite(pg.max) && pg.clear.length === 7, name);
    for (const n of e.NODES.filter((x) => x.s === 6 || x.id === '5-5')) assert.ok(['ref', 'na', 'locked'].includes(R[n.id].state), name + ' ' + n.id + ' 是参考，不是待办');
  }
});

test('PART 3：第 6 关和 5-5 不算经验值、不通关、不进等级和“下一关”，也不进给助手的待办', () => {
  const e = at3(Object.assign({}, PERSONAS.work, { lifeGoal: 'nat' }));
  const R = e.compute(), pg = e.progress(R), v = e.routeView();
  assert.equal(pg.clear[6], false); assert.deepEqual(v.countStages, [0, 1, 2, 3, 4, 5]);
  for (const n of v.nodes.filter((x) => x.stage === 6 || x.id === '5-5')) { assert.equal(n.xp, 0, n.id); assert.equal(n.ref, true, n.id); }
  // 第 1 至 5 关全标完成（有在留卡的人第 0 关是“已过此阶段”）：第 1 至 5 关都通关，不被第 6 关卡住
  const all = {}; for (const n of e.NODES) all[n.id] = true;
  const full = at3(Object.assign({}, PERSONAS.work, { status: 'pr', lifeGoal: 'pr' }), { done: all });
  const fp = full.progress(full.compute());
  assert.deepEqual(fp.clear.slice(1, 6), [true, true, true, true, true]); assert.equal(fp.level, 6); assert.equal(fp.clear[6], false);
  assert.ok(full.NODES.filter((n) => n.s === 6).every((n) => full.compute()[n.id].state !== 'done'), '参考节点不能标完成');
  const nq = e.nextQuest(R); assert.ok(!nq || (nq.s !== 6 && nq.id !== '5-5'));
  const plan = e.plan();
  assert.ok(plan.tasks.every((t) => t.state !== 'ref' && !/^6-/.test(t.id) && t.id !== '5-5'), '助手的待办里没有交通事故这类参考');
  assert.ok(plan.refs.some((t) => t.id === '6-4') && plan.refs.some((t) => t.id === '5-5'));
});

test('PART 3：参考节点按记录提示（换工作、离婚、在留期限快到、想接父母）；人在中国也能看接家人', () => {
  const work = PERSONAS.work;
  assert.match(at3(work, { events: [{ type: 'job_change', date: '2026-11-01' }] }).compute()['6-1'].note, /你记录了换工作或离职/);
  assert.equal(at3(work, { events: [{ type: 'job_change', date: '2026-05-01' }] }).compute()['6-1'].note, '失业或离职时看', '90 天以前的不提');
  // 新婚的日本人配偶：离婚那一项是“遇到时看”的参考，不是待办
  assert.equal(at3(PERSONAS.spouse_jp).compute()['6-2'].state, 'ref');
  assert.equal(at3(work).compute()['6-2'].state, 'na');
  assert.match(at3(work, { events: [{ type: 'divorce', date: '2026-11-01' }] }).compute()['6-2'].note, /你记录了离婚/);
  const near = at3(Object.assign({}, work, { exp: '2026-12-10' })).compute()['6-3'];
  assert.equal(near.state, 'ref'); assert.match(near.note, /快到了/); assert.equal(near.due.toISOString().slice(0, 10), '2026-12-10');
  assert.match(at3(Object.assign({}, work, { exp: '2026-11-01' })).compute()['6-3'].note, /已经过了/);
  const china = at3(PERSONAS.in_china).compute();
  assert.equal(china['6-5'].state, 'ref'); assert.match(china['6-5'].note, /你说过想接父母来/);
  assert.equal(china['6-1'].state, 'locked', '其余生活事件等拿到在留卡');
  assert.equal(at3(PERSONAS.family).compute()['6-7'].note, '你打算回国：年金怎么办看这一项');
  assert.equal(at3(PERSONAS.biz).compute()['5-5'].state, 'na', '选了长期工作的不显示入籍和永住的区别');
  assert.equal(at3(PERSONAS.work).compute()['5-4'].state, 'todo', '永住目标的人有 5-4');
});

test('PART 3：新节点的数据（官方链接、4-9 的脱退一时金、5-1 迟交的评价、长期目标和服务商链接的编号）', () => {
  const raw = require('../data/nodes.json'), e = eng({}), ids = new Set(e.NODES.map((n) => n.id));
  // 资料整理中的节点也要给官方链接
  for (const n of e.NODES.filter((x) => x.pending)) assert.ok(n.src.some((s) => /^https:\/\//.test(s[1])), n.id);
  for (const id of ['5-4', '5-5', '6-1', '6-2', '6-3', '6-4', '6-5', '6-6', '6-7']) assert.ok(ids.has(id), id);
  // 4-9：“上限8年”写明还没有实施、现在仍是60个月；15 行都已核实
  const r49 = raw.find((n) => n.id === '4-9');
  const cap = r49.rows.find((r) => /上限/.test(r[0]) && /8年/.test(r[0]));
  assert.ok(cap); assert.match(cap[1], /还没有实施/); assert.match(cap[1], /最高仍是60个月/);
  assert.match(r49.rows.find((r) => r[0] === '再入国许可期间不支付脱退一时金')[1], /公布后4年以内/);
  assert.ok(!r49.rows.some((r) => r[0] === '上限提高到8年、再入国许可期间不支付'), '旧的一行已经换掉');
  assert.equal(r49.rows.length, 15); assert.equal(r49.rows.filter((r) => !r[2]).length, 0);
  // 5-1 迟交的评价：照指南原文写“原则上”（2026-12-25 读过原文，以前只有摘录，写得太轻），永驻时间线的“可能打断”里照原话，不说重新起算
  const late = raw.find((n) => n.id === '5-1').rows.find((r) => r[0] === '迟交的评价');
  assert.equal(late[2], 0); assert.match(late[1], /即使申请时已经补交，原则上也会受到不利评价/); assert.match(late[1], /没有写迟交几天/);
  const tl = at3(PERSONAS.work).prTimeline();
  assert.ok(tl.breaks.some((b) => /不利评价/.test(b.text) && b.verified === false));
  assert.ok(tl.breaks.every((b) => !/重新起算|清零|重置/.test(b.text)));
  // 4-2：去掉“发布前需对照 e-Gov 核对”
  assert.doesNotMatch(JSON.stringify(raw.find((n) => n.id === '4-2').rows), /发布前/);
  // 长期打算的节点、服务商链接的节点都存在；5-5（帰化文书由哪种士业做还没确认）和 6-6（只有民间来源）不挂服务商
  for (const g of Object.keys(e.GOAL_NODES)) for (const id of e.GOAL_NODES[g]) assert.ok(ids.has(id), g + ' ' + id);
  for (const l of e.LINKS) if (!['co', 'deg'].includes(l[0])) assert.ok(ids.has(l[0]), 'LINKS ' + l[0]);
  assert.deepEqual(e.linksOf('5-5'), []); assert.deepEqual(e.linksOf('6-6'), []);
  assert.ok(e.linksOf('5-4').some((l) => l[1] === 'gyosei'));
  // 买房（6-6）不出现银行的名字
  assert.doesNotMatch(JSON.stringify(raw.find((n) => n.id === '6-6')), /銀行|银行」|イオン|SBI|新生/);
  // 5-5 的概要和对比里不推荐任何一方
  assert.doesNotMatch(raw.find((n) => n.id === '5-5').sum, /更好|更适合|推荐|建议/);
});
