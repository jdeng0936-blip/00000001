// 端到端：真实浏览器打开网页，数据应当存到服务器，换一个“设备”带同一账号能读回来。
// 运行：npm run e2e（e2e/run.js 起好服务器再跑这里）。服务器要开 allowDirectProvider（前面几步直接入驻服务商）、ADMIN_TOKEN 和 ADMIN_TOKENS 里的 e2e 要和这里的一致，
// 新咨询通知不延迟；这几项只能用 createApp 的参数设，所以对着 npm start 起的服务器跑不了服务商的那几步。
// 需要已安装 playwright。助手没有配置密钥也能跑：助手接口（发送）的返回在浏览器里用 page.route 替换成固定内容，
// 其余请求（发咨询、删账号、保存等）都打到真实的服务器上。
// E2E_KEEP_GOING=1 时某一步失败后继续跑后面的步骤，最后一并报告（用来确认新加的检查在旧页面上确实会失败）。
const { chromium } = require(process.env.PLAYWRIGHT_PATH || 'playwright');
const base = process.env.BASE || 'http://localhost:8787';
const assert = require('node:assert/strict');
const keepGoing = process.env.E2E_KEEP_GOING === '1';
const failed = [];
// E2E_ONLY=正则：只跑名字对得上的步骤（排查用；后面的步骤多半依赖前面的，单独跑不一定能过）。E2E_VERBOSE=1 时失败的说明整段打出来。
const only = process.env.E2E_ONLY ? new RegExp(process.env.E2E_ONLY) : null;
// 绕过接口直接改库（只有两处：模拟别的设备改过文书准备、模拟过了 24 小时）。npm run e2e 告诉我们库在哪：
// SQLite 是 E2E_DB（库文件），PostgreSQL 是 DATABASE_URL 加 E2E_PG_SCHEMA（e2e/run.js 建的临时 schema）。语句用 ? 占位
async function dbRun(sql, ...args) {
  if (process.env.E2E_PG_SCHEMA) {
    const pg = require('pg');
    const c = new pg.Client({ connectionString: process.env.DATABASE_URL });
    await c.connect();
    try {
      await c.query('SET search_path TO "' + process.env.E2E_PG_SCHEMA.replace(/[^a-z0-9_]/g, '') + '"');
      let i = 0;
      return (await c.query(sql.replace(/\?/g, () => '$' + (++i)), args)).rowCount;
    } finally { await c.end(); }
  }
  if (!process.env.E2E_DB) throw new Error('要用 npm run e2e 跑（需要 E2E_DB 或 E2E_PG_SCHEMA）');
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(process.env.E2E_DB);
  try { db.exec('PRAGMA busy_timeout=5000'); return db.prepare(sql).run(...args).changes; } finally { db.close(); }
}
async function step(name, fn) {
  if (only && !only.test(name)) return;
  try { await fn(); console.log('通过：' + name); } catch (e) {
    if (!keepGoing) throw new Error(name + '：' + e.message);
    failed.push(name); console.log('失败：' + name + '：' + (process.env.E2E_VERBOSE === '1' ? String(e.message).slice(0, 3000) : String(e.message).split('\n')[0]));
  }
}
(async () => {
  const b = await chromium.launch(); const errs = [];
  // 内容安全策略（CSP）：浏览器拦下内联脚本、内联样式、外站资源时会在控制台报一条。每个上下文里的每个页面都收集起来，最后一步要求一条都没有。
  const cspErrs = [];
  const newContext = b.newContext.bind(b);
  b.newContext = async (o) => { const c = await newContext(o); c.on('page', (pg) => pg.on('console', (m) => { if (/Content Security Policy|Refused to (load|execute|apply|connect|frame)/i.test(m.text())) cspErrs.push(pg.url() + '：' + m.text().slice(0, 200)); })); return c; };
  const ctx = await b.newContext({ viewport: { width: 390, height: 844 } });
  const p = await ctx.newPage(); p.on('pageerror', (e) => errs.push(e.message));
  let dialogs = [], acceptDialog = true;
  p.on('dialog', (d) => { dialogs.push(d.message()); return acceptDialog ? d.accept() : d.dismiss(); });
  const adm = { authorization: 'Bearer ' + (process.env.ADMIN_TOKEN || 'e2e-admin'), 'content-type': 'application/json' };
  // 有名字的管理员令牌（ADMIN_TOKENS 里的 e2e），审核入驻申请用：核对记录里记下的核对人是 e2e
  const REVIEWER = process.env.E2E_REVIEWER_TOKEN || 'e2e-reviewer-token-0123456789';
  const json = async (path, opt) => (await fetch(base + path, opt)).json();
  const go = (hash) => p.evaluate((x) => { location.hash = x; }, hash);
  const apiReady = (page) => page.waitForFunction(() => window.ZAIRYU_API === true, null, { timeout: 8000 });
  // 新账号同意之后先到“开始的四个问题”（#start）：不关心这几个问题的步骤点“全部跳过”，回到闯关页
  const skipStart = async (page) => {
    await page.waitForFunction(() => location.hash === '#start' && !!document.getElementById('st-skipall'), null, { timeout: 5000 });
    await page.click('#st-skipall');
    await page.waitForFunction(() => location.hash === '#route', null, { timeout: 5000 });
  };
  let acct, h, get, plan, provA, provB;
  const provInq = (prov) => json('/api/provider/inquiries', { headers: { authorization: 'Bearer ' + prov.token } });
  const row2 = (pg, id) => pg.locator('.fm-f', { has: pg.locator('#' + id) });
  const NAME_A = '端到端行政书士事务所甲<img src=x onerror="window.__xss=1">', NAME_B = '端到端行政书士事务所乙';

  await step('同意之前不建账号；同意后建账号，新用户是空白资料', async () => {
    await p.goto(base + '/');
    await p.waitForSelector('#consent-ok', { timeout: 5000 });
    assert.equal(await p.evaluate(() => localStorage.getItem('zairyu-account')), null, '同意之前不应当有账号');
    for (const doc of ['/terms.html', '/privacy.html']) assert.equal((await fetch(base + doc)).status, 200, doc);
    await p.screenshot({ path: '/tmp/e2e-consent.png' });
    await p.click('#consent-ok');
    await apiReady(p);
    await skipStart(p);
    acct = await p.evaluate(() => JSON.parse(localStorage.getItem('zairyu-account')));
    assert.ok(acct.id && acct.token, '应当建好账号');
    h = { authorization: 'Bearer ' + acct.token, 'content-type': 'application/json' };
    get = () => json(`/api/users/${acct.id}`, { headers: h });
    assert.equal((await get()).profile.status, 'none', '新用户应当是空白资料，不是演示人物');
    assert.equal(await p.evaluate(() => P.status), 'none');
  });

  await step('填情况、完成任务都存到服务器，页面和服务器算出的下一步一致', async () => {
    await p.evaluate(() => { P.status = 'work'; P.entry = '2026-11-18'; P.addr = '2026-11-20'; P.ins = true; save(); bind(); renderAll(); });
    await p.waitForTimeout(800);
    const saved = (await get()).profile; assert.deepEqual([saved.status, saved.ins], ['work', true], '填的情况应当已存到服务器');
    await p.evaluate(() => complete('1-1', true)); await p.waitForTimeout(800);
    assert.deepEqual((await get()).done, { '1-1': true });
    plan = await json(`/api/users/${acct.id}/plan`, { headers: h });
    // 页面不自己算：显示的下一步就是服务器算的
    await p.waitForFunction((id) => VIEW && VIEW.next === id, plan.next.id, { timeout: 5000 });
    assert.ok((await p.innerText('#next')).includes(plan.next.title), '页面显示的下一步就是服务器算出的那一件');
  });

  await step('上线规则：资料整理中的节点只给官方链接；待核实的罚则不显示数字', async () => {
    await go('#route');
    // 要点点到哪个任务才读（不随首页下载）：等读出来再看
    const detail = async (id) => { await p.evaluate((x) => { SEL = x; renderRoute(); }, id); await p.waitForFunction((x) => !!nodeOf(x).rows && !/正在读取要点/.test(document.getElementById('detail').textContent), id, { timeout: 5000 }); return p.evaluate(() => document.getElementById('detail').textContent); };
    const d = await p.evaluate(() => { SEL = '5-4'; renderRoute(); const el = document.getElementById('detail'); return { text: el.textContent, links: el.querySelectorAll('.src a').length, open: el.querySelector('details').open }; });
    assert.match(d.text, /资料整理中/); assert.ok(d.links > 0, '要给官方链接'); assert.ok(d.open, '依据默认展开');
    assert.ok(!/335|4个月至6个月/.test(d.text), '不显示待核实的要点和用时'); assert.ok(!/备齐“永驻材料准备”/.test(d.text), '步骤也不显示');
    assert.match(d.text, /核对日期：2026年12月25日/, '核对日期按节点显示');
    const d53 = await detail('5-3');
    assert.ok(!/2027年4月1日/.test(d53), '5-3 施行日没核实：概要、要点、依据标题里都不显示日期');
    const d45 = await detail('4-5');
    assert.match(d45, /核对日期：2026年1[12]月/);
    await detail('4-1'); const t = await p.evaluate(() => { return [...document.querySelectorAll('#detail tr')].map((r) => r.textContent).find((x) => x.startsWith('可以开始申请的时期')); });
    assert.ok(t && !/[0-9]/.test(t), t);
    // 6-1、6-3 核对过，不再是资料整理中；罚则按条文显示数字
    const d61 = await detail('6-1');
    assert.ok(!/资料整理中/.test(d61)); assert.match(d61, /90天至330天/);
    const d63 = await detail('6-3');
    assert.match(d63, /原到期日起经过2个月/);
    // 手机上要点表格不能左右切掉（项目名长、内容多的 6-1、6-3）
    for (const id of ['6-1', '6-3']) {
      await detail(id); const cut = await p.evaluate(() => { showDetail(true); document.querySelector('#detail details').open = true; const t = document.querySelector('#detail details .tw'); const o = { cut: t.scrollWidth - t.clientWidth, w: t.clientWidth }; showDetail(false); return o; });
      assert.ok(cut.w > 250 && cut.cut <= 0, id + ' 的要点表格在手机上被切掉 ' + JSON.stringify(cut));
    }
    // 要点读不出来：写明原因，点“再读一次”能读到；准备单等要点读到了才生成
    await p.evaluate(() => { delete nodeOf('4-7').rows; }); await p.route('**/api/nodes/4-7', (r) => r.abort());
    await p.evaluate(() => { SEL = '4-7'; renderRoute(); showDetail(true); document.querySelector('#detail details').open = true; }); // 手机上说明默认收着，先展开
    await p.waitForFunction(() => /要点没有读出来/.test(document.getElementById('detail').textContent), null, { timeout: 8000 });
    await p.unroute('**/api/nodes/4-7'); await p.click('#detail details .tw button');
    await p.waitForFunction(() => document.querySelectorAll('#detail details .tw tr').length > 3, null, { timeout: 5000 });
    const sheet = await p.evaluate(async () => { const n = nodeOf('4-7'), add = addDoc; delete n.rows; let body = null; addDoc = (k, t, b) => { body = b; }; try { prepSheet('4-7'); const early = body; await withRows(n); await new Promise((ok) => setTimeout(ok, 50)); return { early, body, keys: n.rows.map((x) => x.key) }; } finally { addDoc = add; showDetail(false); location.hash = '#route'; } });
    assert.equal(sheet.early, null, '要点没读到以前不生成缺要点的准备单'); assert.ok(sheet.keys.length > 3 && sheet.keys.every((k) => sheet.body.includes('- ' + k + '：')), '准备单里要有全部要点');
    await p.evaluate(() => { SEL = null; renderAll(); });
  });

  await step('选方案：服务器按情况排好的方案，每套写着核对日期；换条件后重新排', async () => {
    await go('#plans');
    await p.waitForFunction(() => document.querySelectorAll('#pl-list .card').length > 3, null, { timeout: 5000 });
    const first = await p.innerText('#pl-list .card');
    assert.match(first, /核对日期：\d{4}年\d{1,2}月\d{1,2}日/, '方案卡片上有核对日期');
    assert.match(await p.innerText('#pl-note'), /人民币按2026年12月24日的人民币汇率中间价折算/);
    const srv = await json(`/api/users/${acct.id}/options/phone?usage=max`, { headers: h });
    await p.selectOption('#pq-u', 'max');
    await p.waitForFunction((n) => document.querySelector('#pl-list .card h3').textContent === n, srv.options[0].name, { timeout: 5000 });
    const shownDate = /核对日期：(\d+)年(\d+)月(\d+)日/.exec(await p.innerText('#pl-list .card'));
    assert.equal([shownDate[1], shownDate[2].padStart(2, '0'), shownDate[3].padStart(2, '0')].join('-'), srv.options[0].checkedOn, '显示的就是数据文件里的核对日期');
    // 顺序只说明按什么排，不标“最适合你”（C1）
    assert.match(await p.innerText('#pl-order'), /按你填的条件排序/);
    assert.doesNotMatch(await p.innerText('#v-plans'), /最适合|推荐你/);
    // 积分：并排比较（点了才加载 /compare.js）
    await p.click('[data-k="pl-points"]');
    await p.waitForSelector('#pl-cmp-b', { timeout: 5000 }); await p.click('#pl-cmp-b');
    await p.waitForFunction(() => document.querySelectorAll('#pl-cmp .cmp-opt').length >= 2, null, { timeout: 5000 });
    const pc = await p.innerText('#pl-cmp');
    assert.match(pc, /待核实＝我们还没对照官网核对，请以官网为准/); assert.match(pc, /资料（待核实）|你填的/); assert.match(pc, /不是能否获批的判断/);
    assert.doesNotMatch(pc, /最适合|推荐|通过率/);
    await go('#route');
  });

  await step('没有“恢复示例”（没有演示模式），有“删除我的账号和全部数据”', async () => {
    await go('#route'); await p.evaluate(() => { document.getElementById('prof').open = true; });
    assert.equal(await p.locator('#reset').count(), 0, '不应当有“恢复示例”');
    assert.equal(await p.isVisible('#del-account'), true, '应当有删除账号的按钮');
    await p.waitForTimeout(300);
    const u = await get();
    if (u.profile.arrive === '2019-04-01') { // 旧页面：示例已经盖上去了。恢复原样，让后面的步骤接着跑
      await p.evaluate(() => { P.arrive = ''; P.work = ''; P.trips = []; P.status = 'work'; P.entry = '2026-11-18'; P.addr = '2026-11-20'; P.ins = true; DONE = { '1-1': 1 }; save(); bind(); renderAll(); }); await p.waitForTimeout(700);
    }
    assert.notEqual(u.profile.arrive, '2019-04-01', '示例人物的来日日期不应当出现在服务器上');
    assert.deepEqual(u.done, { '1-1': true }, '已完成的任务不应当被清空');
  });

  await step('记录“换工作”，提醒里出现14天期限，并带法条和官方页面的链接', async () => {
    await go('#reminders'); await p.waitForSelector('#ev-add');
    await p.selectOption('#ev-type', 'job_change'); await p.fill('#ev-date', '2026-11-30'); await p.click('#ev-add');
    await p.waitForFunction(() => document.getElementById('rem').innerText.includes('所属机关'), null, { timeout: 5000 });
    const link = p.locator('#rem a[href^="https://www.moj.go.jp/isa/applications/procedures/nyuukokukanri10_00015"]');
    assert.equal(await link.count(), 1, '换工作的期限应当带入管厅页面的链接');
    assert.match(await link.innerText(), /入管法第19条/, '链接文字里应当有法条');
  });

  await step('高度专门职的换工作期限带两个官方页面；短期滞在记录孩子出生有出生届的期限；没有登记到期限时不下“没有法定期限”的结论', async () => {
    // 改身份：等服务器存上、页面按新的身份重新读完提醒
    const setStatus = async (x) => {
      await p.evaluate((v) => { P.status = v; save(); bind(); }, x);
      const t0 = Date.now(); while ((await get()).profile.status !== x && Date.now() - t0 < 5000) await p.waitForTimeout(100);
      await p.waitForFunction(() => document.getElementById('sync-state').hidden, null, { timeout: 5000 }); await p.waitForTimeout(300);
    };
    const record = async (type, date) => { await p.selectOption('#ev-type', type); await p.fill('#ev-date', date); await p.click('#ev-add'); await p.waitForFunction(() => /已记下/.test(document.getElementById('toast').textContent), null, { timeout: 5000 }); return p.innerText('#toast'); };
    await setStatus('hsp'); await go('#reminders');
    await p.waitForSelector('#rem a[href*="nyuukokukanri10_00014"]', { timeout: 5000 });
    assert.equal(await p.locator('#rem a[href*="nyuukokukanri10_00015"]').count(), 1, '契约机关届出的页面');
    assert.equal(await p.locator('#rem a[href*="nyuukokukanri10_00014"]').count(), 1, '高度专门职还应当带活动机关届出的页面');
    await setStatus('short'); await p.evaluate(() => { document.getElementById('toast').textContent = ''; });
    const none = await record('divorce', '2026-11-02');
    assert.match(none, /没有登记到对应的期限.*以入管厅或区役所的说明为准/, '应当说明只是这里没有登记到');
    assert.doesNotMatch(none, /没有法定的申报期限/, '不应当下“没有法定期限”的结论');
    await p.evaluate(() => { document.getElementById('toast').textContent = ''; });
    assert.match(await record('birth', '2026-11-01'), /期限已加进提醒/);
    await p.waitForFunction(() => document.getElementById('rem').innerText.includes('出生届'), null, { timeout: 5000 });
    assert.equal(await p.locator('#rem a[href^="https://www.moj.go.jp/ONLINE/FAMILYREGISTER/"]').count(), 1, '短期滞在的出生届期限也带依据');
    // 恢复：删掉这一步记的两件事，身份改回去
    for (const ev of await json(`/api/users/${acct.id}/events`, { headers: h })) if (ev.type !== 'job_change') await fetch(`${base}/api/users/${acct.id}/events/${ev.id}`, { method: 'DELETE', headers: h });
    await setStatus('work'); await p.waitForTimeout(800);
    assert.equal((await get()).profile.status, 'work');
    await p.reload(); await apiReady(p);
  });

  await step('咨询申请：没勾同意不能发；服务商或文字一变，同意的勾就取消；疑似敏感号码被拒并说明原因', async () => {
    const mk = (name) => json('/api/admin/providers', { method: 'POST', headers: adm, body: JSON.stringify({ name, category: 'gyosei', area: '大阪', langs: '中文', feeNote: '首次咨询免费30分钟', licenseNo: '第12345678号', licenseBody: '大阪府行政書士会' }) });
    provA = await mk(NAME_A); provB = await mk(NAME_B);
    assert.ok(provA.token && provB.token, '应当拿到服务商令牌');
    await go('#providers'); await p.selectOption('#pv-cat', 'gyosei');
    await p.waitForFunction(() => document.querySelectorAll('#pv-list input[type=checkbox]').length >= 2, null, { timeout: 5000 });
    assert.equal(await p.locator('#pv-list img').count(), 0, '服务商名称里的标签不应当被当成 HTML');
    const boxOf = (name) => p.locator('#pv-list .card', { hasText: name }).locator('input[type=checkbox]');
    await boxOf('事务所甲').check(); await p.fill('#pv-msg', '想咨询在留期间更新，明年到期。');
    await p.click('#pv-send'); assert.match(await p.innerText('#pv-note'), /同意/, '没勾同意不能发');
    // 勾了同意以后再加一家：同意要重新勾
    await p.check('#pv-ok'); await boxOf('事务所乙').check();
    assert.equal(await p.isChecked('#pv-ok'), false, '多选了一家服务商，同意的勾应当取消');
    assert.ok((await p.innerText('#pv-form-h')).includes('事务所乙'));
    // 勾了同意以后改文字：同意要重新勾
    await p.check('#pv-ok'); await p.fill('#pv-msg', '想咨询在留期间更新，明年到期。另外想问报酬。');
    assert.equal(await p.isChecked('#pv-ok'), false, '改了咨询内容，同意的勾应当取消');
    // 勾了同意以后换类别：表单收起，勾取消
    await p.check('#pv-ok'); await p.selectOption('#pv-cat', 'zeirishi'); await p.waitForTimeout(400);
    assert.equal(await p.isChecked('#pv-ok'), false, '换了类别，同意的勾应当取消');
    assert.equal(await p.isVisible('#pv-form'), false, '没有选中的服务商时表单应当收起');
    await p.selectOption('#pv-cat', 'gyosei');
    await p.waitForFunction(() => document.querySelectorAll('#pv-list input[type=checkbox]').length >= 2);
    // 疑似护照号：服务器拒绝，页面把原因显示出来，什么都没发出去
    await boxOf('事务所甲').check(); await p.fill('#pv-msg', '我的护照号 E12345678，想咨询更新。'); await p.check('#pv-ok'); await p.click('#pv-send');
    await p.waitForFunction(() => /护照号/.test(document.getElementById('pv-note').textContent), null, { timeout: 5000 });
    assert.match(await p.innerText('#pv-note'), /疑似.*护照号.*删掉/, '应当说明是因为疑似含有敏感号码');
    assert.equal((await provInq(provA)).length, 0, '被拒的咨询不应当到服务商那里');
    assert.equal(await p.isChecked('#pv-ok'), false, '发送失败后要重新勾同意');
  });

  await step('咨询申请：发出去的就是页面上显示的全文', async () => {
    await p.fill('#pv-msg', '想咨询在留期间更新，明年到期。'); await p.check('#pv-ok');
    const shown = await p.evaluate(() => document.getElementById('pv-pack').textContent);
    assert.ok(shown.includes('想咨询在留期间更新') && shown.includes('身份：'), '显示的全文里应当有咨询内容和情况说明');
    await p.click('#pv-send');
    await p.waitForFunction(() => document.getElementById('inq-list').innerText.includes('事务所甲'), null, { timeout: 5000 });
    const got = await provInq(provA);
    assert.equal(got.length, 1); assert.equal(got[0].summary, shown.trim(), '服务商收到的应当和用户看到并同意的文字一样');
    assert.equal((await provInq(provB)).length, 0, '没选的服务商不应当收到');
  });

  // 之后的助手请求（发送）都换成固定内容；chat 是当前这一轮要返回的东西。读取和清空对话记录（GET、DELETE）照常打到服务器
  const chatReqs = []; let chat = null;
  await p.route('**/api/users/*/chat', async (route) => {
    if (route.request().method() !== 'POST') return route.continue();
    const body = JSON.parse(route.request().postData()); chatReqs.push(body);
    const r = chat(body); await route.fulfill({ status: r.status || 200, contentType: 'application/json', body: JSON.stringify(r.body) });
  });
  const ask = async (q) => { await p.evaluate((x) => ask(x), q); await p.waitForFunction(() => busy === false, null, { timeout: 8000 }); };
  const lastAns = () => p.evaluate(() => [...document.querySelectorAll('#chat .msg.a .body')].pop().textContent);

  await step('助手的咨询草稿：显示成卡片，同意的勾默认不勾，用户点了发送才发出去', async () => {
    const summary = '想请行政书士看一下在留期间更新的材料。\n在留期满日：2027-11-20。<b>不是标签</b>';
    chat = (body) => ({ body: { text: '草稿准备好了，请在下面核对，同意后由你点发送。', category: null, toolCalls: [{ name: 'create_inquiry', ok: true }],
      draft: { category: 'gyosei', nodeId: '4-1', summary, providerIds: [provA.id, provB.id], providers: [{ id: provA.id, name: NAME_A }, { id: provB.id, name: NAME_B }] } } });
    const before = (await json(`/api/users/${acct.id}/inquiries`, { headers: h })).length;
    await p.evaluate(() => openDrawer()); await ask('帮我问问行政书士');
    const card = p.locator('#chat .draft');
    assert.equal(await card.count(), 1, '应当出现草稿卡片');
    const txt = await card.innerText();
    assert.ok(txt.includes('事务所甲') && txt.includes('事务所乙'), '卡片上应当有服务商的名字');
    assert.ok(txt.includes('固定的展示费'), '草稿卡片上也要写明服务商付展示费');
    assert.equal(await card.locator('.draft-promo').count(), 0, '士业不标含推广');
    assert.ok(txt.includes('想请行政书士看一下在留期间更新的材料') && txt.includes('<b>不是标签</b>'), '卡片上应当原样显示摘要');
    assert.equal(await p.locator('#chat .draft img, #chat .draft b').count(), 0, '名字和摘要里的标签不应当被当成 HTML');
    assert.equal(await p.evaluate(() => window.__xss), undefined, '不应当执行注入的脚本');
    assert.equal(await card.locator('input[type=checkbox]').isChecked(), false, '同意的勾默认不勾');
    assert.equal((await json(`/api/users/${acct.id}/inquiries`, { headers: h })).length, before, '只是草稿，什么都还没发');
    assert.equal((await provInq(provB)).length, 0, '服务商此时不应当收到任何东西');
    await card.locator('.draft-send').click();
    assert.match(await card.locator('.draft-note').innerText(), /同意/, '没勾同意点发送，不发');
    await p.waitForTimeout(300);
    assert.equal((await provInq(provB)).length, 0, '没勾同意时不应当发出去');
    await card.locator('input[type=checkbox]').check(); await card.locator('.draft-send').click();
    await p.waitForFunction(() => /已发出/.test(document.querySelector('#chat .draft').textContent), null, { timeout: 5000 });
    const gotB = await provInq(provB), gotA = await provInq(provA);
    assert.equal(gotB.length, 1); assert.equal(gotB[0].summary, summary, '服务商收到的应当是卡片上显示的摘要');
    assert.equal(gotA.length, 2, '两家都应当收到');
    assert.equal(await card.locator('.draft-send').count(), 0, '发出以后不能再点一次');
    await p.screenshot({ path: '/tmp/e2e-draft.png' });
    await p.evaluate(() => closeDrawer());
  });

  await step('助手的咨询草稿：非士业的服务商在卡片上标“含推广”', async () => {
    chat = (body) => ({ body: { text: '草稿准备好了。', category: null, toolCalls: [{ name: 'create_inquiry', ok: true }],
      draft: { category: 'edu', nodeId: null, summary: '想了解在职读硕士的课程。', providerIds: ['00000000-0000-4000-8000-000000000001'], providers: [{ id: '00000000-0000-4000-8000-000000000001', name: '某学校<i>x</i>' }] } } });
    await p.evaluate(() => openDrawer()); await ask('帮我问问学校');
    const card = p.locator('#chat .draft:not(.sent)');
    assert.equal(await card.count(), 1);
    assert.equal(await card.locator('.draft-promo').innerText(), '含推广');
    assert.ok((await card.innerText()).includes('某学校<i>x</i>'), '名字原样显示');
    assert.equal(await card.locator('i').count(), 0);
    await card.locator('.draft-drop').click();
    await p.evaluate(() => closeDrawer());
  });

  await step('助手想改数据时（对话里出现过服务商的文字之后）：显示成卡片，用户点确认才生效，点“不用了”什么都不改', async () => {
    const evs0 = (await json(`/api/users/${acct.id}/events`, { headers: h })).length, prof0 = (await get()).profile;
    chat = () => ({ body: { text: '请在页面上确认这项修改。', category: 'B', toolCalls: [{ name: 'suggest_providers', ok: true }, { name: 'add_event', ok: true, pending: true }, { name: 'update_profile', ok: true, pending: true }], draft: null,
      pending: [{ tool: 'add_event', input: { type: 'move', date: '2026-11-20' }, text: '记录事件：搬家，日期 2026-11-20<b>x</b>' }, { tool: 'update_profile', input: { status: 'short', exp: '2020-01-01' }, text: '修改“我的情况”：身份 → 短期滞在（旅游签）' }] } });
    await p.evaluate(() => openDrawer()); await ask('我搬家了');
    const cards = p.locator('#chat .pending');
    assert.equal(await cards.count(), 2, '每项改动一张卡片');
    assert.ok((await cards.nth(0).innerText()).includes('<b>x</b>'), '说明只当文字显示');
    assert.equal(await p.locator('#chat .pending b').count(), 0);
    assert.equal((await json(`/api/users/${acct.id}/events`, { headers: h })).length, evs0, '没点确认，什么都没改');
    await cards.nth(1).locator('.pending-drop').click();
    assert.equal(await p.locator('#chat .pending').count(), 1);
    await p.locator('#chat .pending .pending-ok').click();
    await p.waitForFunction(() => /已保存/.test(document.querySelector('#chat .pending').textContent), null, { timeout: 5000 });
    const evs = await json(`/api/users/${acct.id}/events`, { headers: h });
    const made = evs.find((e) => e.type === 'move' && e.date === '2026-11-20');
    assert.ok(made, '点了确认，事件记下了'); assert.equal(evs.length, evs0 + 1);
    assert.equal(await p.locator('#chat .pending .pending-ok').count(), 0, '确认以后不能再点一次');
    const prof = (await get()).profile;
    assert.equal(prof.status, prof0.status); assert.equal(prof.exp, prof0.exp, '点了“不用了”的那项没有改');
    if (made) assert.equal((await fetch(`${base}/api/users/${acct.id}/events/${made.id}`, { method: 'DELETE', headers: h })).status, 204);
    await p.evaluate(() => closeDrawer());
  });

  await step('助手对话：页面只发新的一句（不带历史）；被拒、限流、上一条还在回答的说明显示给用户，原话放回输入框；对话记录从服务器读回；清空要先确认', async () => {
    await p.evaluate(() => openDrawer());
    chat = () => ({ body: { text: '好的', category: 'A', toolCalls: [], draft: null } });
    const n0 = chatReqs.length;
    for (let i = 1; i <= 3; i++) { await ask('第 ' + i + ' 轮'); assert.equal(await lastAns(), '好的'); }
    for (const r of chatReqs.slice(n0)) assert.deepEqual(Object.keys(r), ['message'], '只发新的一句，没有 history');
    assert.match(chatReqs[chatReqs.length - 1].message, /第 3 轮$/);
    // 消息里有敏感号码：把服务器的说明显示出来，原话放回输入框
    chat = () => ({ status: 422, body: { error: '消息里疑似含有护照号。为了保护你，这里不接收这类号码，请删掉后再发' } });
    await ask('我的护照号是 E12345678');
    assert.match(await lastAns(), /疑似含有护照号.*请删掉后再发/, '应当显示被拒的原因');
    assert.equal(await p.inputValue('#ask-t'), '我的护照号是 E12345678', '原话放回输入框');
    await p.fill('#ask-t', '');
    chat = () => ({ status: 429, body: { error: '提问太频繁，请在30秒后再试' } });
    await ask('再问'); assert.match(await lastAns(), /提问太频繁/); await p.fill('#ask-t', '');
    chat = () => ({ status: 409, body: { error: '上一条还在回答，请等它答完再问' } });
    await ask('又问'); assert.match(await lastAns(), /上一条还在回答/); await p.fill('#ask-t', '');
    // 503 有两种：助手忙（显示服务器的说明，原话放回）；助手没配置（不显示内部的配置名，说明可以先做什么）
    chat = () => ({ status: 503, body: { error: '助手现在忙不过来，请过一会儿再试' } });
    await ask('忙吗'); assert.match(await lastAns(), /忙不过来.*放回输入框/); assert.equal(await p.inputValue('#ask-t'), '忙吗'); await p.fill('#ask-t', '');
    chat = () => ({ status: 503, body: { error: '助手还没有配置（缺少 ANTHROPIC_API_KEY）' } });
    await ask('配了吗'); assert.match(await lastAns(), /还没有开通.*找人帮忙/); assert.doesNotMatch(await lastAns(), /API_KEY/);
    // 刷新页面：对话记录从服务器读回来（这里用固定内容代替服务器上存的）
    await p.route('**/api/users/*/chat', (route) => route.request().method() === 'GET' ? route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ messages: [{ role: 'user', text: '住民登记要带什么？' }, { role: 'assistant', text: '带在留卡和护照。<b>不是标签</b>', category: 'A' }] }) }) : route.fallback());
    await p.reload(); await apiReady(p);
    const shown = await p.evaluate(() => [...document.querySelectorAll('#chat .msg')].map((m) => m.textContent));
    assert.ok(shown.some((t) => t === '住民登记要带什么？'), '用户说过的话'); assert.ok(shown.some((t) => t.includes('流程说明') && t.includes('带在留卡和护照。<b>不是标签</b>')), '助手的回答和类别，标签原样显示');
    assert.equal(await p.locator('#chat b').count(), 0);
    await p.unroute('**/api/users/*/chat');
    // 清空对话记录：先确认，确认后服务器上的记录删掉，对话区只剩开头的招呼
    await p.evaluate(() => openDrawer());
    dialogs = []; acceptDialog = false; await p.click('#d-clear'); acceptDialog = true;
    assert.equal(dialogs.length, 1, '清空之前先确认'); assert.ok((await p.locator('#chat .msg').count()) > 1, '取消时不清空');
    await p.click('#d-clear');
    await p.waitForFunction(() => document.querySelectorAll('#chat .msg').length === 1, null, { timeout: 5000 });
    assert.deepEqual(await json(`/api/users/${acct.id}/chat`, { headers: h }), { messages: [] });
    await p.evaluate(() => closeDrawer());
  });
  await p.unroute('**/api/users/*/chat').catch(() => {});

  await step('助手没配置时，页面给出明确提示', async () => {
    await ask('住民登记要带什么？');
    console.log('助手回复：', await lastAns());
  });

  await step('服务商工作台：令牌不对和连不上分开说；名单读不出来有提示和重试；没发出去的草稿不丢；被拒的回复说明原因', async () => {
    const pw = await ctx.newPage(); pw.on('pageerror', (e) => errs.push(e.message));
    await pw.goto(base + '/provider.html');
    await pw.fill('#tok', 'not-a-token'); await pw.click('#go');
    await pw.waitForFunction(() => document.getElementById('msg').textContent !== '');
    assert.match(await pw.innerText('#msg'), /令牌不对/, '令牌错了应当说令牌不对');
    await pw.route('**/api/provider/me', (r) => r.abort());
    await pw.fill('#tok', provA.token); await pw.click('#go');
    await pw.waitForFunction(() => /连不上/.test(document.getElementById('msg').textContent), null, { timeout: 5000 });
    assert.doesNotMatch(await pw.innerText('#msg'), /令牌不对/, '连不上服务器时不应当说令牌不对');
    await pw.unroute('**/api/provider/me');
    // 登录成功但名单读不出来：有看得见的提示和重试
    let failList = true;
    await pw.route('**/api/provider/inquiries', (r) => (failList ? r.fulfill({ status: 500, contentType: 'application/json', body: '{"error":"服务器内部错误"}' }) : r.continue()));
    await pw.click('#go'); await pw.waitForSelector('#list-retry', { timeout: 5000 });
    assert.ok(await pw.isVisible('#list-msg'), '名单读不出来时应当有看得见的提示');
    assert.doesNotMatch(await pw.innerText('#list-msg'), /令牌不对/);
    failList = false; await pw.click('#list-retry'); await pw.waitForSelector('#list textarea');
    await pw.unroute('**/api/provider/inquiries');
    assert.ok(!(await pw.innerText('body')).includes(acct.id), '服务商页面上不应出现用户账号');
    assert.equal(await pw.locator('#list textarea').count(), 2, '应当有两条咨询');
    assert.equal(await pw.locator('#list b, #list img').evaluateAll((l) => l.filter((x) => x.tagName === 'IMG' || x.textContent === '不是标签').length), 0, '摘要里的标签不应当被当成 HTML');
    // 第二条里写了草稿没发，回复第一条以后草稿还在
    await pw.locator('#list textarea').nth(1).fill('这一条还没写完');
    // 回复里有银行账号：被拒，说明原因，草稿留着
    await pw.locator('#list textarea').nth(0).fill('请把报酬汇到银行账号 1234567。');
    await pw.locator('#list .card').nth(0).locator('button', { hasText: '发送回复' }).click();
    await pw.waitForFunction(() => /银行账号/.test(document.querySelector('#list .card [role=status]').textContent), null, { timeout: 5000 });
    assert.equal(await pw.locator('#list textarea').nth(0).inputValue(), '请把报酬汇到银行账号 1234567。', '被拒的回复应当留在输入框里');
    await pw.locator('#list textarea').nth(0).fill('可以办理。报酬5万日元起，请带在留卡和课税证明。');
    await pw.locator('#list .card').nth(0).locator('button', { hasText: '发送回复' }).click();
    await pw.waitForFunction(() => document.getElementById('list').innerText.includes('你的回复'), null, { timeout: 5000 });
    assert.deepEqual(await pw.locator('#list textarea').evaluateAll((l) => l.map((x) => x.value)), ['', '这一条还没写完'], '回复一条以后，另一条没发出去的草稿应当还在');
    // 结束咨询失败：有提示
    await pw.route('**/api/provider/inquiries/*/status', (r) => r.abort());
    await pw.locator('#list .card').nth(1).locator('button', { hasText: '结束这条咨询' }).click();
    await pw.waitForFunction(() => /没有结束成功/.test(document.querySelectorAll('#list .card')[1].querySelector('[role=status]').textContent), null, { timeout: 5000 });
    await pw.screenshot({ path: '/tmp/e2e-provider.png', fullPage: true }); await pw.close();
  });

  await step('用户看到服务商的回复', async () => {
    await p.reload(); await apiReady(p); await go('#providers');
    await p.waitForFunction(() => document.getElementById('inq-list').innerText.includes('对方已回复'), null, { timeout: 5000 });
    assert.ok((await p.innerText('#inq-list')).includes('报酬5万日元起'), '用户应当看到回复');
    await p.screenshot({ path: '/tmp/e2e-inquiry.png', fullPage: true });
    // 七个页面都能打开
    for (const hash of ['#route', '#goal', '#plans', '#city', '#docs', '#reminders', '#pr-check', '#providers']) { await go(hash); await p.waitForTimeout(120); }
    // 永驻体检并进了“目标”页：旧的 #pr-check 打开目标页
    await go('#pr-check'); await p.waitForTimeout(100);
    assert.equal(await p.isVisible('#v-goal'), true); assert.equal(await p.isVisible('#pr-out'), true);
  });

  // ---- 长期目标：开始的四个问题、路线图、离目标还差什么、复核标记、这一年 ----
  let gx = null, gc = null, ga = null, gh = null;
  const isoDay = (n) => new Date(Date.now() + 9 * 3600e3 + n * 864e5).toISOString().slice(0, 10);
  await step('开始的四个问题：同意后先到这一页；只用键盘回答（单选用方向键和空格，Tab 到“下一步”）；服务器上存下长期打算和条件；路线图写着资料写的条件和免责说明，没有“能批”', async () => {
    gc = await b.newContext({ viewport: { width: 1280, height: 800 } }); gx = await gc.newPage(); gx.on('pageerror', (e) => errs.push(e.message));
    const focusedIs = (q) => gx.evaluate((x) => !!document.activeElement && document.activeElement.matches(x), q);
    const tabTo = async (sel) => { for (let i = 0; i < 80; i++) { if (await focusedIs(sel)) return; await gx.keyboard.press('Tab'); } throw new Error('按 Tab 到不了 ' + sel); };
    await gx.goto(base + '/'); await gx.waitForSelector('#consent-ok', { timeout: 5000 }); await gx.click('#consent-ok'); await apiReady(gx);
    await gx.waitForFunction(() => location.hash === '#start' && document.getElementById('v-start').classList.contains('on'), null, { timeout: 5000 });
    assert.match(await gx.innerText('#st-count'), /第 1 步，共 4 步/);
    ga = await gx.evaluate(() => JSON.parse(localStorage.getItem('zairyu-account'))); gh = { authorization: 'Bearer ' + ga.token, 'content-type': 'application/json' };
    // 第 1 步：在日本（方向键换选项），身份默认是技人国，日期照在留卡填
    await gx.focus('#st-where-cn'); await gx.keyboard.press('ArrowDown');
    assert.equal(await gx.isChecked('#st-where-jp'), true, '方向键选中“已经在日本”');
    await gx.waitForSelector('#st-status', { state: 'visible' });
    await tabTo('#st-entry'); await gx.fill('#st-entry', isoDay(-5));
    await tabTo('#st-addr'); await gx.fill('#st-addr', isoDay(-3));
    await tabTo('#st-exp'); await gx.fill('#st-exp', isoDay(360));
    await tabTo('#st-work'); await gx.fill('#st-work', isoDay(-5));
    await tabTo('#st-next-0'); await gx.keyboard.press('Enter');
    await gx.waitForFunction(() => !document.getElementById('st-1').hidden && document.activeElement && document.activeElement.id === 'st-h-1', null, { timeout: 5000 });
    assert.match(await gx.innerText('#st-count'), /第 2 步/);
    // 第 2 步：永住（第一个选项，空格选中）
    await tabTo('input[name=st-goal]'); await gx.keyboard.press('Space');
    assert.equal(await gx.isChecked('#st-goal-pr'), true);
    // 你最看重什么（第 2 步里，不加第五步）：先省钱、再快，下面一行写出顺序
    await tabTo('#sp-cost'); await gx.keyboard.press('Space');
    await tabTo('#sp-fast'); await gx.keyboard.press('Space');
    assert.equal(await gx.innerText('#sp-order'), '第1：省钱，第2：快');
    assert.equal(await gx.getAttribute('#sp-order', 'aria-live'), 'polite');
    assert.equal(await gx.isVisible('#st-ai'), false, '“用一句话告诉助手”在第 1 步');
    await tabTo('#st-next-1'); await gx.keyboard.press('Enter');
    await gx.waitForFunction(() => !document.getElementById('st-2').hidden, null, { timeout: 5000 });
    assert.match(await gx.innerText('#st-2'), /只问类别，不问家人的姓名和证件/);
    await tabTo('input[name=st-spouse]'); await gx.keyboard.press('Space');
    await tabTo('input[name=st-kids]'); await gx.keyboard.press('Space');
    await tabTo('#st-next-2'); await gx.keyboard.press('Enter');
    await gx.waitForFunction(() => !document.getElementById('st-3').hidden, null, { timeout: 5000 });
    // 第 4 步：学历（大专、本科）、日语 N2、在公司上班、公司上了社保、年收、年龄、工作年数
    await tabTo('#st-edu'); await gx.keyboard.press('ArrowDown'); await gx.keyboard.press('ArrowDown');
    await tabTo('#st-jp'); await gx.keyboard.press('ArrowDown'); await gx.keyboard.press('ArrowDown');
    await tabTo('input[name=st-job]'); await gx.keyboard.press('Space');
    await tabTo('input[name=st-ins]'); await gx.keyboard.press('Space');
    await tabTo('#st-inc'); await gx.keyboard.type('abc');
    await tabTo('#st-next-3'); await gx.keyboard.press('Enter');
    await gx.waitForFunction(() => /年收请填/.test(document.getElementById('st-msg').textContent), null, { timeout: 3000 });
    await gx.fill('#st-inc', ''); await gx.focus('#st-inc'); await gx.keyboard.type('500');
    await tabTo('#st-age'); await gx.keyboard.type('30');
    await tabTo('#st-pexp'); for (let i = 0; i < 3; i++) await gx.keyboard.press('ArrowDown');
    await tabTo('#st-next-3'); await gx.keyboard.press('Enter');
    await gx.waitForFunction(() => location.hash === '#goal', null, { timeout: 5000 });
    await gx.waitForTimeout(800);
    const u = await json(`/api/users/${ga.id}`, { headers: gh });
    assert.equal(u.profile.lifeGoal, 'pr'); assert.equal(u.profile.pr, true, '长期打算是永住时，旧的“以永驻为目标”跟着对上'); assert.equal(u.profile.setup, 'done');
    assert.equal(u.profile.status, 'work'); assert.equal(u.profile.addr, isoDay(-3)); assert.equal(u.profile.arrive, isoDay(-5), '连续居住不填时按入境日');
    assert.deepEqual(u.profile.cond, { pAge: '30', pEdu: '10', pExp: '5', pInc: '500', pJp: 'n2' });
    assert.equal(u.profile.condOn, isoDay(0)); assert.equal(u.profile.ins, true); assert.equal(u.profile.job, 'company'); assert.equal(u.profile.spouseKind, 'none');
    assert.deepEqual(u.profile.priorities, ['cost', 'fast'], '按选的先后存下看重什么');
    // 路线图：几条路的卡片，资料写的条件、你记录的情况、免责说明；不说能不能批
    await gx.waitForSelector('#gl-body .gl-path', { timeout: 5000 });
    const g = await gx.innerText('#v-goal');
    assert.match(g, /资料写的条件/); assert.match(g, /你记录的情况/); assert.match(g, /不是能否获批的判断/);
    assert.doesNotMatch(g, /能批|获批了|你符合|你够了/);
    assert.equal(await gx.locator('.gl-path[data-path="general"] .gl-when').count(), 1, '和现在身份对应的那条路给出按年数条件算的日期');
    assert.match(await gx.innerText('.gl-path[data-path="general"] .gl-when'), new RegExp('最早（按年数条件算，在留 10 年等）：' + (+isoDay(-5).slice(0, 4) + 10) + '年'));
    assert.equal(await gx.locator('.gl-path[data-path="hsp"] .gl-when').count(), 0, '别的路不给日期');
    assert.match(await gx.innerText('.gl-path[data-path="hsp"]'), /自测 \d+ 分（积分以入管审查为准）/);
    // 首页最先看到的是最要紧的一件（住民登记和它的期限），然后才是离目标还差什么
    await gx.evaluate(() => { location.hash = '#route'; });
    await gx.waitForFunction(() => /住民登记/.test(document.getElementById('next').textContent), null, { timeout: 5000 });
    assert.match(await gx.innerText('#next'), /还有\d+天/);
    const order = await gx.evaluate(() => { const a = document.getElementById('next').getBoundingClientRect().top, b = document.getElementById('gap-box').getBoundingClientRect().top; return a < b; });
    assert.ok(order, '下一步在“离目标还差什么”上面');
    // 换到闯关页停在页面顶上；打开的任务就是下一步；电脑上七关都看得见；状态标签不拉成长条
    const lay = await gx.evaluate(() => { const rt = document.getElementById('stages'), tg = document.querySelector('#gaps .tag'); return { y: scrollY, detail: document.querySelector('#detail h2').textContent, cut: rt.scrollWidth - rt.clientWidth, tag: tg.offsetWidth / tg.parentNode.offsetWidth }; });
    assert.equal(lay.y, 0, '换页后在顶上'); assert.match(lay.detail, /住民登记/); assert.ok(lay.cut <= 1, '七关横排被切掉 ' + lay.cut + 'px'); assert.ok(lay.tag < 0.3, '状态标签被拉长');
    // 用户自己点的任务，哪怕正好是之前自动选的那一件，也不跳回“下一步”
    const mine = await gx.evaluate(() => { AUTO = '4-4'; document.querySelector('[data-k="node-4-4"]').click(); const a = SEL; renderRoute(); const b = SEL; SEL = null; renderRoute(); return [a, b, SEL === VIEW.next]; });
    assert.deepEqual(mine, ['4-4', '4-4', true]);
    assert.equal(await gx.isVisible('#gap-start'), false, '答完了就不再提示回答');
  });

  await step('离目标还差什么会随任务更新：把永驻的三个任务标完成后，这一项变成“已记录”', async () => {
    const tag = () => gx.innerText('#gaps [data-gap="tasks"]');
    // 永驻的任务：5-1、5-2 和 PART 3 加的 5-4（永住申请的递交和审查）
    assert.match(await tag(), /待办/); assert.match(await tag(), /完成 0 \/ 3/);
    for (const id of ['5-1', '5-2', '5-4']) assert.equal((await fetch(`${base}/api/users/${ga.id}/tasks/${id}/done`, { method: 'PUT', headers: gh, body: JSON.stringify({ done: true }) })).status, 200);
    await gx.reload(); await apiReady(gx);
    await gx.waitForFunction(() => { const e = document.querySelector('#gaps [data-gap="tasks"]'); return e && /完成 3 \/ 3/.test(e.textContent); }, null, { timeout: 5000 });
    assert.match(await tag(), /已记录/); assert.doesNotMatch(await tag(), /已满足|✓/);
    // 任务详情里有标记完成的日期，可以改
    await gx.evaluate(() => { SEL = '5-1'; renderRoute(); });
    assert.equal(await gx.inputValue('#done-on'), isoDay(0));
  });

  await step('并排比较：选了重点（省钱、快）后，目标页几条路按重点排列，写着按你选的重点怎么排的，每格写明依据；页面上没有“最适合”“推荐”；只用键盘换重点焦点不丢；“找行政书士”带上类别', async () => {
    await gx.evaluate(() => { location.hash = '#goal'; });
    await gx.waitForSelector('#gl-cmp-pr', { timeout: 5000 });
    await gx.click('#gl-cmp-pr');
    await gx.waitForFunction(() => document.querySelectorAll('#gl-body .cmp-opt').length === 3, null, { timeout: 5000 });
    const sec = () => gx.innerText('#gl-body .cmp');
    const t = await sec();
    assert.match(await gx.innerText('#gl-body .cmp-order'), /你选的重点（省钱、快）|按你选的重点排序：省钱/);
    assert.match(t, /待核实＝我们还没对照官网核对/);
    assert.match(t, /你的重点/); assert.match(t, /一次性费用/);
    assert.doesNotMatch(t, /最适合|推荐|通过率|获批率/);
    assert.match(t, /不是能否获批的判断/);
    // 每一格都有依据的文字（不只靠颜色）
    const cells = await gx.evaluate(() => [...document.querySelectorAll('#gl-body .cmp-row dd')].map((d) => !!d.querySelector('.basis') && d.querySelector('.basis').textContent.length > 0));
    assert.ok(cells.length >= 9 && cells.every(Boolean), '每格写明依据');
    assert.match(t, /资料（已核实）/); assert.match(t, /你填的/);
    // 和现在身份对应的那条（一般）写着按你填的日期算
    assert.match(await gx.innerText('#gl-body .cmp-opt.cur'), /按你填的日期和已核实的年数条件算/);
    // 只用键盘：按下“日语压力小”，服务器重排后焦点还在这个按钮上，按钮变成按下
    const k = '[data-k="cmp-pr-paths-by-jp"]';
    await gx.focus(k); await gx.keyboard.press('Enter');
    await gx.waitForFunction((q) => { const b = document.querySelector(q); return b && b.getAttribute('aria-pressed') === 'true' && document.activeElement === b; }, k, { timeout: 5000 });
    assert.match(await gx.innerText('#gl-body .cmp-order'), /日语压力小/);
    // 只是这次看：服务器上的重点没变
    assert.deepEqual((await json(`/api/users/${ga.id}`, { headers: gh })).profile.priorities, ['cost', 'fast']);
    // 展开全部：行变多，焦点留在按钮上
    const rows0 = await gx.locator('#gl-body .cmp-opt').first().locator('.cmp-row').count();
    await gx.focus('[data-k="cmp-pr-paths-more"]'); await gx.keyboard.press('Enter');
    await gx.waitForFunction((n) => document.querySelector('#gl-body .cmp-opt').querySelectorAll('.cmp-row').length > n && document.activeElement && document.activeElement.getAttribute('data-k') === 'cmp-pr-paths-more', rows0, { timeout: 5000 });
    assert.match(await sec(), /和中国的关系/); assert.match(await sec(), /生活上的便利/);
    // 卡片上的“找行政书士问个别情况”：到找人帮忙，类别选好行政书士
    await gx.locator('#gl-body .cmp-foot a[href="#providers?cat=gyosei"]').first().click();
    await gx.waitForFunction(() => document.getElementById('v-providers').classList.contains('on') && document.getElementById('pv-cat').value === 'gyosei', null, { timeout: 5000 });
    // “我的情况”里也能改看重什么（和开始的问题同一个控件），保存到服务器
    await gx.evaluate(() => { location.hash = '#route'; document.getElementById('prof').open = true; });
    assert.equal(await gx.isChecked('#fp-cost'), true); assert.equal(await gx.isChecked('#fp-fast'), true);
    await gx.check('#fp-family');
    let pri = null;
    for (let i = 0; i < 40; i++) { pri = (await json(`/api/users/${ga.id}`, { headers: gh })).profile.priorities; if (pri.length === 3) break; await gx.waitForTimeout(150); }
    assert.deepEqual(pri, ['cost', 'fast', 'family']);
  });

  await step('复核标记：永驻的节点显示“待行政书士复核”和原因；别的节点不显示', async () => {
    await gx.evaluate(() => { SEL = '5-2'; renderRoute(); });
    const d = await gx.innerText('#detail');
    assert.match(d, /待行政书士复核/); assert.match(d, /行政书士复核后这里会显示日期/);
    await gx.evaluate(() => { SEL = '1-1'; renderRoute(); });
    assert.equal(await gx.locator('#detail .badge.review').count(), 0);
  });

  await step('生活事件关：第 6 关写“遇到时看”，没有通关徽章和进度条；看 6-1 不改等级、不能标完成；5-4 是资料整理中，只给官方链接', async () => {
    await gx.evaluate(() => { location.hash = '#route'; });
    await gx.waitForSelector('.stage.ref', { timeout: 5000 });
    const col = gx.locator('.stage.ref');
    assert.equal(await col.count(), 1);
    const ct = await col.innerText();
    assert.match(ct, /第6关 生活事件/); assert.match(ct, /遇到时看/); assert.doesNotMatch(ct, /通关|经验/);
    assert.equal(await col.locator('.sbar').count(), 0, '没有进度条');
    assert.doesNotMatch(await gx.innerText('#h-badges'), /生活事件/, '没有关卡徽章');
    const lv = await gx.innerText('#h-lv'), xp = await gx.innerText('#h-nums');
    await col.locator('summary').click();
    await col.locator('[data-k="node-6-1"]').click();
    await gx.waitForFunction(() => /失业和离职以后/.test(document.querySelector('#detail h2').textContent), null, { timeout: 5000 });
    const d = await gx.innerText('#detail');
    assert.match(d, /遇到时看的参考，不算进度/); assert.doesNotMatch(d, /办完了，领/);
    assert.equal(await gx.innerText('#h-lv'), lv); assert.equal(await gx.innerText('#h-nums'), xp);
    await gx.evaluate(() => { SEL = '5-4'; renderRoute(); });
    const d54 = await gx.innerText('#detail');
    assert.match(d54, /永住申请的递交和审查/); assert.match(d54, /资料整理中/);
    assert.ok(await gx.locator('#detail a[href^="https://www.moj.go.jp/"]').count() >= 1, '给入管厅的官方链接');
  });

  await step('长期打算是入籍：路线图先列入籍自己的资料（5-5，法律写的年数旁边写明审查时可能要求更长），永住体检等不显示；点 5-5 跳到任务详情；参考任务的期限一栏不写 note', async () => {
    const patch = (b) => fetch(`${base}/api/users/${ga.id}/profile`, { method: 'PATCH', headers: gh, body: JSON.stringify(b) });
    assert.equal((await patch({ lifeGoal: 'nat' })).status, 200);
    await gx.reload(); await apiReady(gx);
    await gx.evaluate(() => { location.hash = '#goal'; });
    await gx.waitForFunction(() => /入籍：居住年数/.test(document.getElementById('gl-body').textContent), null, { timeout: 5000 });
    const g = await gx.innerText('#gl-body');
    assert.ok(g.indexOf('入籍：居住年数') < g.indexOf('永住的在留年数'), '入籍自己的资料在前');
    assert.match(g, /审查时要求的年数可能更长/); assert.match(g, /只是对照，不是入籍的条件/); assert.doesNotMatch(g, /1-3 国民健康保险\s*不适用/);
    for (const id of ['pr-check', 'pr-tl', 'pr-more']) assert.equal(await gx.isVisible('#' + id), false, id + ' 只针对永住');
    await gx.locator('#gl-body a[data-node="5-5"]').first().click();
    await gx.waitForFunction(() => location.hash === '#route' && /入籍/.test(document.querySelector('#detail h2').textContent) && document.activeElement === document.querySelector('#detail h2'), null, { timeout: 5000 });
    await gx.waitForFunction(() => { const r = document.getElementById('detail').getBoundingClientRect(); return r.top < innerHeight && r.bottom > 0; }, null, { timeout: 5000 });
    const d = await gx.innerText('#detail');
    assert.match(d, /期限\s*遇到时才办，没有固定期限/);
    assert.equal((await patch({ lifeGoal: 'pr' })).status, 200);
    await gx.reload(); await apiReady(gx);
    await gx.evaluate(() => { location.hash = '#goal'; });
    await gx.waitForFunction(() => !document.getElementById('pr-check').hidden, null, { timeout: 5000 });
    assert.equal(await gx.isVisible('#pr-only'), false, '打算是永住时不用另外说明');
  });

  await step('这一年帮你守住了什么：标记“我已经办了”之后，展开就看到按你自己的记录整理的句子', async () => {
    const ev = await (await fetch(`${base}/api/users/${ga.id}/events`, { method: 'POST', headers: gh, body: JSON.stringify({ type: 'job_change', date: isoDay(-20) }) })).json();
    assert.ok(ev.id);
    await gx.evaluate(() => { location.hash = '#reminders'; }); await gx.reload(); await apiReady(gx);
    await gx.waitForSelector(`[data-k="ev-done-${ev.id}"]`, { timeout: 5000 });
    await gx.click(`[data-k="ev-done-${ev.id}"]`);
    await gx.waitForFunction(() => /你标了已办/.test(document.getElementById('ev-box').textContent), null, { timeout: 5000 });
    const evs = await json(`/api/users/${ga.id}/events`, { headers: gh });
    assert.equal(evs[0].doneOn, isoDay(0));
    await gx.evaluate(() => { location.hash = '#route'; document.getElementById('ys').open = true; });
    await gx.waitForFunction(() => document.querySelectorAll('#ys-list li').length >= 2, null, { timeout: 5000 });
    const t = await gx.innerText('#ys');
    assert.match(t, /你在本应用里标记完成了 3 件任务/); assert.match(t, /在期限内标了“我已经办了”的有 0 个/);
    assert.match(t, /不代表入管、区役所或年金机构的记录/);
    await gc.close();
  });

  // ---- 缴费记录（#ledger）：设置三个问题、期限待核实、照缴款单填期限、我交了（收据放在哪里不收号码）、补记要预览和确认、永驻体检按记录计数、时间线、逾期 ----
  let lc, lx, la, lh;
  await step('缴费记录：回答三个问题后列出每一期；住在大阪市的写出已核实的期限，也可以照缴款单填；“我交了”时收据写号码被拒、输入保留；补记先预览、勾确认才补记；永驻体检的缴费一行按记录计数，时间线排出来', async () => {
    lc = await b.newContext({ viewport: { width: 390, height: 844 } }); lx = await lc.newPage(); lx.on('pageerror', (e) => errs.push(e.message));
    await lx.goto(base + '/'); await lx.waitForSelector('#consent-ok', { timeout: 5000 }); await lx.click('#consent-ok'); await apiReady(lx); await skipStart(lx);
    la = await lx.evaluate(() => JSON.parse(localStorage.getItem('zairyu-account'))); lh = { authorization: 'Bearer ' + la.token, 'content-type': 'application/json' };
    const prof = { status: 'work', entry: isoDay(-400), addr: isoDay(-398), arrive: isoDay(-400), work: isoDay(-400), exp: isoDay(300), lifeGoal: 'pr', setup: 'done' };
    assert.equal((await fetch(`${base}/api/users/${la.id}/profile`, { method: 'PATCH', headers: lh, body: JSON.stringify(prof) })).status, 200);
    await lx.evaluate(() => { location.hash = '#ledger'; }); await lx.reload(); await apiReady(lx);
    await lx.waitForSelector('#lg-setup-card', { timeout: 5000 });
    assert.equal(await lx.locator('#nav a[href="#ledger"]').count(), 0, '缴费记录不占导航，从目标和提醒进来');
    await lx.check('#lg-city-osaka-shi'); await lx.check('#lg-ins-self'); await lx.check('#lg-jumin-normal');
    await lx.click('[data-k="lg-setup-save"]');
    await lx.waitForFunction(() => !document.getElementById('lg-setup-card') && !!document.querySelector('.lg-kind[data-kind="pension"] li'), null, { timeout: 8000 });
    const u = await json(`/api/users/${la.id}`, { headers: lh });
    assert.deepEqual([u.profile.city, u.profile.jumin, u.profile.ins, u.profile.ledgerOn], ['osaka-shi', 'normal', false, isoDay(0)]);
    const body = await lx.innerText('#lg-body');
    assert.match(body, /国民年金（自己交）/); assert.doesNotMatch(body, /待核实：以纳付书或纳税通知书上的日期为准/, '国民年金、大阪市的国保和住民税的纳期已核实，写出日期');
    assert.ok((await lx.locator('.lg-kind[data-kind="health"] li').count()) >= 1 && (await lx.locator('.lg-kind[data-kind="jumin"] li').count()) >= 1, '国保、住民税按大阪市的纳期列出每一期');
    // 照缴款单填期限
    const dueBtn = lx.locator('.lg-kind[data-kind="pension"] [data-k^="lg-due-pension/"]').first();
    const slotKey = (await dueBtn.getAttribute('data-k')).replace('lg-due-', '');
    await dueBtn.click(); await lx.fill('#lg-f-due', isoDay(20)); await lx.click('[data-k="lg-f-due-save"]');
    await lx.waitForFunction((k) => { const li = document.querySelector('[data-slot="' + k + '"]'); return li && /你照缴款单填的/.test(li.textContent); }, slotKey, { timeout: 5000 });
    // 按资料算出日期的那几期：可以改成缴款单上的日期，也可以标“这一期不用交”（不再提醒），删掉记录就恢复
    const jk = await lx.evaluate(() => { const li = [...document.querySelectorAll('.lg-kind[data-kind="health"] li')].find((x) => x.querySelector('[data-k^="lg-skip-"]')); return li.querySelector('[data-k^="lg-skip-"]').getAttribute('data-k').replace('lg-skip-', ''); });
    assert.ok(await lx.locator('[data-k="lg-due-' + jk + '"]').count(), '有日期的期也能照缴款单改');
    await lx.click('[data-k="lg-skip-' + jk + '"]'); await lx.selectOption('#lg-f-skip', 'none'); await lx.click('[data-k="lg-f-skip-save"]');
    await lx.waitForFunction((k) => { const li = document.querySelector('[data-slot="' + k + '"]'); return li && /不用交/.test(li.querySelector('.tag').textContent) && !li.querySelector('[data-k^="lg-skip-"]'); }, jk, { timeout: 5000 });
    await lx.waitForFunction(() => document.activeElement && document.activeElement !== document.body, null, { timeout: 5000 }); // 保存以后焦点不能掉到页面开头
    await lx.click('.lg-kind[data-kind="health"] .lg-past summary'); await lx.click('[data-k="lg-undo-' + jk + '"]');
    await lx.waitForFunction((k) => { const li = document.querySelector('[data-slot="' + k + '"]'); return li && !!li.querySelector('[data-k^="lg-skip-"]'); }, jk, { timeout: 5000 });
    // 取消：焦点回到打开表单的按钮
    await lx.click('[data-k="lg-skip-' + jk + '"]'); await lx.focus('[data-k="lg-f-cancel"]'); await lx.keyboard.press('Enter');
    assert.equal(await lx.evaluate(() => document.activeElement.getAttribute('data-k')), 'lg-skip-' + jk);
    // 改这三个回答：换成由配偶扶养（从今天起），年金和国保不再列以后的期；再说以前选错了，全部改回来
    await lx.click('[data-k="lg-setup-edit"]'); assert.equal(await lx.isChecked('#lg-ins-self'), true, '预先选好现在的回答'); assert.equal(await lx.isVisible('#lg-whybox'), false, '没改以前答过的，不问为什么');
    await lx.click('[data-k="lg-setup-save"]'); assert.match(await lx.innerText('#lg-setup-msg'), /都没有改/);
    await lx.check('#lg-ins-spouse'); await lx.click('[data-k="lg-setup-save"]'); assert.match(await lx.innerText('#lg-setup-msg'), /请选从哪天起变的/, '不猜日期');
    await lx.fill('#lg-from', isoDay(-1)); await lx.click('[data-k="lg-setup-save"]');
    await lx.waitForFunction(() => /由配偶的公司保险扶养/.test(document.getElementById('lg-body').textContent) && !document.getElementById('lg-setup-card'), null, { timeout: 8000 });
    // 以前的变化列出来：改日期，再去掉；再把回答改回来（以前就是这样）
    await lx.click('[data-k="lg-setup-edit"]'); assert.match(await lx.innerText('#lg-hist'), /年金和医保：.*以前是“自己交国民年金和国民健康保险”/);
    await lx.click('[data-k="lg-hedit-insBy/' + isoDay(-1) + '"]'); await lx.fill('#lg-h-insBy-' + isoDay(-1), isoDay(-2)); await lx.click('[data-k="lg-hsave-insBy/' + isoDay(-1) + '"]');
    await lx.waitForSelector('[data-k="lg-hdel-insBy/' + isoDay(-2) + '"]', { timeout: 8000 });
    await lx.check('#lg-ins-self'); await lx.check('#lg-why-all'); assert.equal(await lx.isVisible('#lg-from'), false); await lx.click('[data-k="lg-setup-save"]');
    await lx.waitForFunction((k) => !document.getElementById('lg-setup-card') && !!document.querySelector('[data-slot="' + k + '"] [data-k^="lg-skip-"]'), jk, { timeout: 8000 });
    const u2 = await json(`/api/users/${la.id}`, { headers: lh }); assert.deepEqual([u2.profile.insBy, u2.profile.ins, u2.profile.ledgerHist], ['self', false, []]);
    // “我的情况”里勾“公司社保”：不悄悄按今天算，带到这里选日子；取消就什么都没改
    await lx.evaluate(() => { const c = document.getElementById('f-ins'); c.checked = true; c.dispatchEvent(new Event('change')); });
    await lx.waitForFunction(() => location.hash === '#ledger' && document.getElementById('lg-ins-company') && document.getElementById('lg-ins-company').checked && !document.getElementById('lg-whybox').hidden, null, { timeout: 5000 });
    assert.equal(await lx.isChecked('#f-ins'), false); await lx.click('[data-k="lg-setup-cancel"]'); await lx.waitForSelector('[data-k="lg-setup-edit"]', { timeout: 5000 });
    assert.equal((await json(`/api/users/${la.id}`, { headers: lh })).profile.insBy, 'self');
    // 我交了：收据写了号码，服务器拒绝，说明原样显示，输入留着
    await lx.click('[data-k="lg-paid-' + slotKey + '"]');
    assert.equal(await lx.inputValue('#lg-f-date'), isoDay(0));
    assert.match(await lx.innerText('.lg-form'), /不要写账号、卡号等号码，也不能上传照片/);
    await lx.selectOption('#lg-f-method', 'conbini'); await lx.fill('#lg-f-receipt', '1234567'); await lx.click('[data-k="lg-f-save"]');
    await lx.waitForFunction(() => /不写号码|疑似/.test(document.getElementById('lg-f-msg').textContent), null, { timeout: 5000 });
    assert.equal(await lx.inputValue('#lg-f-receipt'), '1234567', '输入保留');
    await lx.fill('#lg-f-receipt', '蓝色文件夹'); await lx.click('[data-k="lg-f-save"]');
    await lx.waitForFunction((k) => { const li = document.querySelector('[data-slot="' + k + '"]'); return li && /收据：蓝色文件夹/.test(li.textContent) && /在期限当天或之前/.test(li.textContent); }, slotKey, { timeout: 5000 });
    // 补记以前的：预览 → 勾“是我自己的记录” → 补记
    await lx.click('#lg-bf summary');
    const from = isoDay(-300).slice(0, 7), to = isoDay(-240).slice(0, 7);
    await lx.selectOption('#lg-b-kind', 'pension'); await lx.selectOption('#lg-b-fy', from.slice(0, 4)); await lx.selectOption('#lg-b-fm', from.slice(5)); await lx.selectOption('#lg-b-ty', to.slice(0, 4)); await lx.selectOption('#lg-b-tm', to.slice(5));
    await lx.check('#lg-b-via-self'); await lx.check('#lg-b-on-yes'); await lx.click('[data-k="lg-b-preview"]');
    await lx.waitForSelector('#lg-b-ok', { timeout: 5000 });
    const n = +/会补记 (\d+) 期/.exec(await lx.innerText('#lg-b-out'))[1];
    assert.ok(n >= 2, '预览列出会补记的期');
    assert.equal(await lx.isDisabled('#lg-b-go'), true, '没勾确认不能补记');
    assert.equal((await json(`/api/users/${la.id}/ledger`, { headers: lh })).slots.filter((x) => x.backfill).length, 0, '预览不写');
    await lx.check('#lg-b-ok'); assert.equal(await lx.isDisabled('#lg-b-go'), false); await lx.click('#lg-b-go');
    await lx.waitForFunction(() => !document.getElementById('lg-b-out') || !document.getElementById('lg-b-ok'), null, { timeout: 5000 });
    const v = await json(`/api/users/${la.id}/ledger`, { headers: lh });
    assert.equal(v.slots.filter((x) => x.backfill).length, n);
    assert.match(await lx.innerText('#lg-cov'), /你记录的：年金 \d+个月中：记录 \d+个月/);
    // 永驻体检：缴费一行按记录计数（不是“达到”），时间线排出来
    await lx.click('#lg-pr-link');
    await lx.waitForFunction(() => /税和社保按期缴纳/.test(document.getElementById('pr-out').textContent) && document.querySelectorAll('#tl-list li').length >= 2, null, { timeout: 8000 });
    const row = await lx.innerText('#pr-out');
    assert.match(row, /你记录的：年金 \d+个月中：记录 \d+个月（按期 \d+/); assert.match(row, /待确认/);
    const tl = await lx.innerText('#pr-tl');
    assert.match(tl, /今天/); assert.match(tl, /最早时点（按年数条件算/); assert.match(tl, /这些情况可能打断计算/); assert.match(tl, /待核实/);
    assert.doesNotMatch(tl + row, /能批|获批了|你符合|你够了|重新起算.*迟交|迟交.*重新起算/);
  });

  await step('缴费记录：用户照缴款单填的期限过了还没记缴纳，顶上提示“过了期限”，带资料里的补救说明和任务链接；提醒页有“缴费逾期”', async () => {
    const per = isoDay(-60).slice(0, 7);
    assert.equal((await fetch(`${base}/api/users/${la.id}/ledger/pension/${per}`, { method: 'PUT', headers: lh, body: JSON.stringify({ via: 'self', due: isoDay(-3) }) })).status, 200);
    await lx.evaluate(() => { location.hash = '#ledger'; }); await lx.reload(); await apiReady(lx);
    await lx.waitForSelector('#lg-banner:not([hidden])', { timeout: 5000 });
    const bn = await lx.innerText('#lg-banner');
    assert.match(bn, /有 1 期过了期限还没记录缴纳/); assert.match(bn, /资料写的：/); assert.doesNotMatch(bn, /待核实/); assert.match(bn, /看 1-4/);
    await lx.click('#lg-banner a.gl-node');
    await lx.waitForFunction(() => location.hash === '#route' && /国民年金/.test(document.getElementById('detail').textContent), null, { timeout: 5000 });
    await lx.evaluate(() => { location.hash = '#reminders'; });
    await lx.waitForFunction(() => /缴费逾期/.test(document.getElementById('rem').textContent), null, { timeout: 5000 });
    assert.ok(await lx.locator('#rem-ledger-link').isVisible());
  });

  await step('缴费记录：住在大阪市以外时国保、住民税照缴款单“添加一期”，期限照填', async () => {
    assert.equal((await fetch(`${base}/api/users/${la.id}/profile`, { method: 'PATCH', headers: lh, body: JSON.stringify({ city: 'other' }) })).status, 200);
    await lx.evaluate(() => { location.hash = '#ledger'; }); await lx.reload(); await apiReady(lx);
    await lx.waitForSelector('.lg-kind[data-kind="health"]', { timeout: 5000 });
    assert.match(await lx.innerText('.lg-kind[data-kind="health"]'), /添加一期/);
    await lx.click('#lg-add summary');
    await lx.selectOption('#lg-a-kind', 'health'); await lx.selectOption('#lg-a-year', isoDay(0).slice(0, 4)); await lx.selectOption('#lg-a-month', isoDay(0).slice(5, 7)); await lx.fill('#lg-a-due', isoDay(10));
    await lx.click('[data-k="lg-a-save"]');
    await lx.waitForFunction(() => { const k = document.querySelector('.lg-kind[data-kind="health"]'); return k && /你照缴款单填的/.test(k.textContent); }, null, { timeout: 5000 });
    // 一次照通知书加 4 期住民税：后面几期也看得到（收在“以后的”里，刚加的展开）
    for (let n = 1; n <= 4; n++) {
      const y = +isoDay(0).slice(0, 4) + (isoDay(0).slice(5) >= '06' ? 0 : -1), due = isoDay(20 + n * 30);
      if (!(await lx.evaluate(() => document.getElementById('lg-add').open))) await lx.click('#lg-add summary');
      await lx.selectOption('#lg-a-kind', 'jumin'); await lx.selectOption('#lg-a-year', String(y)); await lx.selectOption('#lg-a-n', String(n)); await lx.fill('#lg-a-due', due); await lx.click('[data-k="lg-a-save"]');
      await lx.waitForFunction((k) => { const li = document.querySelector('[data-slot="' + k + '"]'); return li && li.getBoundingClientRect().height > 0 && /你照缴款单填的/.test(li.textContent); }, 'jumin/FY' + y + '-' + n, { timeout: 5000 });
    }
    await lc.close();
  });

  // ---- 日语考试（#exams）：比较考试和学法、考试计划（资料日期待核实、自己填的进提醒）、记录成绩（不记受验番号）、更新我的情况、删除 ----
  await step('日语考试：比较考试和学法；建考试计划（资料里的日期标“待核实”，自己填的日期进提醒）；记录 JLPT N2 合格并更新我的情况后，积分自测和目标页的“日语”一项变化；删除记录后恢复', async () => {
    const { assertNoRank } = require('../test/no-judgment');
    const ec = await b.newContext({ viewport: { width: 390, height: 844 } }); const ex = await ec.newPage(); ex.on('pageerror', (e) => errs.push(e.message));
    const exDialogs = []; ex.on('dialog', (d) => { exDialogs.push(d.message()); return d.accept(); });
    await ex.goto(base + '/'); await ex.waitForSelector('#consent-ok', { timeout: 5000 }); await ex.click('#consent-ok'); await apiReady(ex); await skipStart(ex);
    const ea = await ex.evaluate(() => JSON.parse(localStorage.getItem('zairyu-account'))), eh = { authorization: 'Bearer ' + ea.token, 'content-type': 'application/json' };
    const prof = { status: 'work', entry: isoDay(-2000), addr: isoDay(-1998), arrive: isoDay(-2000), work: isoDay(-2000), exp: isoDay(300), lifeGoal: 'pr', pr: true, setup: 'done', jp: 'n3', cond: { pEdu: '20', pAge: '30', pInc: '600', pExp: '5', pJp: 'none' } };
    assert.equal((await fetch(`${base}/api/users/${ea.id}/profile`, { method: 'PATCH', headers: eh, body: JSON.stringify(prof) })).status, 200);
    await ex.reload(); await apiReady(ex);
    // 首页“离目标还差什么”的日语一项链接到日语考试页
    // 手机上这一块平时收着，先点开
    await ex.waitForFunction(() => document.querySelector('[data-gap="jp"]'), null, { timeout: 5000 });
    assert.equal(await ex.isVisible('[data-gap="jp"]'), false); await ex.click('#gap-box summary');
    await ex.waitForSelector('[data-gap="jp"]', { timeout: 5000 });
    assert.equal(await ex.locator('#gaps li:has([data-gap="jp"]) a[href="#exams"]').count(), 1, '日语一项链接到 #exams');
    assert.doesNotMatch(await ex.innerText('[data-gap="jp"]'), /JLPT N2 合格/);
    assert.equal(await ex.locator('#nav a[href="#exams"]').count(), 0, '日语考试不占导航');
    assert.equal(await ex.locator('#pl-exams-link').count(), 1, '选方案页有入口'); assert.equal(await ex.locator('#rem-exams-link').count(), 1, '提醒页有入口');
    await ex.click('#gaps li:has([data-gap="jp"]) a[href="#exams"]');
    await ex.waitForSelector('#ex-plans', { timeout: 8000 });
    const top = await ex.innerText('#ex-body');
    assert.match(top, /第一次考日语？先看这三点/); assert.match(top, /待核实＝我们还没对照官网核对/); assert.match(top, /不保证考试结果/);
    // 积分自测：换成 N2 合格后（什么都不保存）
    // 刚打开应用时整个应用还会再重读一次（index.js 重读路线时叫 ZExams.load）：内容没变就不重画，选了一半的、出来的结果都不丢
    await ex.selectOption('#ex-ef-lv', 'N2'); await ex.evaluate(() => ZExams.load()); assert.equal(await ex.inputValue('#ex-ef-lv'), 'N2', '重读以后选的级别还在');
    await ex.click('[data-k="ex-ef-go"]');
    await ex.waitForFunction(() => /现在 \d+ 分，换成 N2 合格后 \d+ 分/.test(document.getElementById('ex-body').innerText), null, { timeout: 5000 });
    await ex.evaluate(() => ZExams.load()); assert.match(await ex.innerText('#ex-body'), /换成 N2 合格后 \d+ 分/, '重读以后自测的结果还在');
    assert.match(await ex.innerText('#ex-body'), /自测，不是能否获批的判断/);
    const before = /现在 (\d+) 分，换成 N2 合格后 (\d+) 分/.exec(await ex.innerText('#ex-body'));
    assert.equal((await json(`/api/users/${ea.id}`, { headers: eh })).profile.jp, 'n3', '自测不保存');
    // 并排比较考试和学法（ZNCompare）：每格写依据，没有推荐、排名的说法
    await ex.click('[data-k="ex-cmp-exams"]'); await ex.waitForSelector('#cmp-exams-h', { timeout: 8000 });
    await ex.click('[data-k="ex-cmp-study"]'); await ex.waitForSelector('#cmp-study-h', { timeout: 8000 });
    const cmpText = await ex.innerText('#ex-body');
    // 一格里的几个来源链接各占一行，不连成一串；和卡片底部“来源”重复的地址不在每一行再列
    const glued = await ex.evaluate(() => { let n = 0; for (const dd of document.querySelectorAll('#cmp-exams .cmp-row dd')) { const a = [...dd.querySelectorAll('.src-link')]; for (let i = 1; i < a.length; i++) if (a[i].getBoundingClientRect().top === a[i - 1].getBoundingClientRect().top) n++; } return n; });
    assert.equal(glued, 0, '同一格的来源链接不在同一行');
    const dup = await ex.evaluate(() => { let n = 0; for (const card of document.querySelectorAll('#cmp-exams .cmp-opt')) { const foot = new Set([...card.querySelectorAll('.cmp-foot a')].map((a) => a.href)); for (const a of card.querySelectorAll('.cmp-row .src-link')) if (foot.has(a.href)) n++; } return n; });
    assert.equal(dup, 0, '和底部“来源”重复的链接不在行里再列');
    assert.match(cmpText, /JFT-Basic/); assert.match(cmpText, /地域的日语教室/); assertNoRank(cmpText.replace(/平台不推荐某一家/g, ''), '日语考试页');
    // 新建计划：默认选下一个还没考的场次（不是最后一个）；考试日已过的标“（已过）”
    await ex.click('#ex-new summary');
    const sess = await ex.evaluate(() => ({ v: document.getElementById('ex-n-sess').value, opts: [...document.getElementById('ex-n-sess').options].map((o) => [o.value, o.textContent]) }));
    const exd = (await json('/api/exams')).exams.find((x) => x.id === 'jlpt'), tday = await ex.evaluate(() => VIEW.today);
    const isPast = (x) => !!(x.dates.exam && x.dates.exam.date < tday), next = exd.sessions.find((x) => !isPast(x));
    assert.equal(sess.v, next ? next.id : '', '默认是下一个还没考的场次：' + JSON.stringify(sess));
    for (const x of exd.sessions) assert.equal(/（已过）/.test(sess.opts.find((o) => o[0] === x.id)[1]), isPast(x), x.id);
    // 2027年7月的场次资料里没有日期，自己填报名截止和考试日（进提醒） await ex.selectOption('#ex-n-exam', 'jlpt'); await ex.selectOption('#ex-n-sess', '2027-07'); await ex.selectOption('#ex-n-target', 'N2');
    await ex.fill('#ex-n-close', isoDay(120)); await ex.fill('#ex-n-day', isoDay(200)); await ex.click('[data-k="ex-n-save"]');
    await ex.waitForFunction(() => document.querySelectorAll('#ex-plans li[data-plan]').length === 1, null, { timeout: 5000 });
    assert.match(await ex.innerText('#ex-plans'), /报名截止：.*（你填的）/);
    await ex.waitForFunction(() => document.activeElement && document.activeElement.id === 'ex-plan-h', null, { timeout: 5000 }); await ex.waitForTimeout(400);
    assert.equal(await ex.evaluate(() => document.activeElement && document.activeElement.id), 'ex-plan-h', '保存后焦点在“我的考试计划”标题上（不掉到页面开头）');
    // 2026年12月的场次：资料里的日期标“待核实，请以官网为准”，不进提醒
    await ex.click('#ex-new summary'); await ex.selectOption('#ex-n-sess', '2026-12'); await ex.click('[data-k="ex-n-save"]');
    await ex.waitForFunction(() => document.querySelectorAll('#ex-plans li[data-plan]').length === 2, null, { timeout: 5000 });
    assert.match(await ex.innerText('#ex-plans'), /考试日：2026年12月6日（待核实，请以官网为准）/);
    assert.match(await ex.innerText('#ex-plans li[data-plan="' + (await json(`/api/users/${ea.id}/exams`, { headers: eh })).plans.find((x) => x.sessionId === '2026-12').id + '"]'), /提醒里不会出现/, '没有进提醒的日期时说清楚');
    // 日期还没公布的场次（2027年12月），什么都不填：说清楚提醒里不会出现，“自己填或改日期”是打开的
    await ex.click('#ex-new summary'); await ex.selectOption('#ex-n-sess', '2027-12'); await ex.click('[data-k="ex-n-save"]');
    await ex.waitForFunction(() => document.querySelectorAll('#ex-plans li[data-plan]').length === 3, null, { timeout: 5000 });
    const emptyId = (await json(`/api/users/${ea.id}/exams`, { headers: eh })).plans.find((x) => x.sessionId === '2027-12').id;
    assert.match(await ex.innerText('#ex-plans li[data-plan="' + emptyId + '"]'), /这份计划还没有日期，提醒里不会出现/);
    assert.equal(await ex.evaluate((id) => document.querySelector('#ex-plans li[data-plan="' + id + '"] details').open, emptyId), true);
    await ex.click('[data-k="ex-plan-del-' + emptyId + '"]');
    await ex.waitForFunction(() => document.querySelectorAll('#ex-plans li[data-plan]').length === 2, null, { timeout: 5000 });
    const rem = (await json(`/api/users/${ea.id}/reminders`, { headers: eh })).filter((x) => /^考试/.test(x.tag || ''));
    assert.deepEqual(rem.map((x) => [x.tag, /（你填的）/.test(x.text)]), [['考试', true], ['考试', true]], '只有自己填的日期进提醒');
    await ex.evaluate(() => { location.hash = '#reminders'; }); await ex.waitForFunction(() => /考试：JLPT（2027年7月）报名截止（你填的）/.test(document.getElementById('rem').textContent), null, { timeout: 5000 });
    await ex.click('#rem-exams-link'); await ex.waitForSelector('#ex-results', { timeout: 5000 });
    // 记录成绩：备注里写受验番号被拒，输入保留
    await ex.selectOption('#ex-r-exam', 'jlpt'); await ex.selectOption('#ex-r-lv', 'N2'); await ex.fill('#ex-r-day', isoDay(-2)); await ex.check('#ex-r-pass-yes');
    await ex.fill('#ex-r-note', '受験番号 12345678'); await ex.click('[data-k="ex-r-save"]');
    await ex.waitForFunction(() => /受验番号/.test(document.getElementById('ex-r-msg').textContent), null, { timeout: 5000 });
    assert.equal(await ex.inputValue('#ex-r-note'), '受験番号 12345678', '被拒时输入保留');
    assert.equal((await json(`/api/users/${ea.id}/exams`, { headers: eh })).results.length, 0);
    await ex.fill('#ex-r-note', '在大阪考的'); assert.ok(await ex.isChecked('#ex-r-apply'), '默认用成绩更新我的情况');
    await ex.click('[data-k="ex-r-save"]');
    await ex.waitForFunction(() => document.querySelectorAll('#ex-results li[data-result]').length === 1, null, { timeout: 8000 });
    const u = await json(`/api/users/${ea.id}`, { headers: eh });
    assert.deepEqual([u.profile.jp, u.profile.cond.pJp], ['n2', 'n2'], '日语水平和积分条件跟着改');
    assert.match(await ex.innerText('#ex-results'), /JLPT N2 合格.*已更新日语水平/s);
    await ex.waitForFunction(() => document.activeElement && document.activeElement.id === 'ex-res-h', null, { timeout: 5000 }); await ex.waitForTimeout(400);
    assert.equal(await ex.evaluate(() => document.activeElement && document.activeElement.id), 'ex-res-h', '记下后焦点在“记录考试结果”标题上');
    await ex.waitForFunction(() => /按你记录的：JLPT N2 合格/.test(document.getElementById('ex-body').innerText), null, { timeout: 5000 });
    const after = /按你记录的：JLPT N2 合格[^\n]*\n[^\n]*现在 (\d+) 分/.exec(await ex.innerText('#ex-body'));
    assert.ok(after && +after[1] === +before[2], '积分自测按新的日语水平算：' + (after && after[1]) + ' / ' + before[2]);
    assert.match(await ex.innerText('#ex-body'), /现在 \d+ 分，已经按 N2 合格算进去了/, '记录之后不再写“换成 N2 合格后”同样的分数');
    // 本机的“我的情况”也跟着变（不会被旧内容盖回去）
    await ex.waitForFunction(() => P.jp === 'n2', null, { timeout: 5000 });
    // 目标页的“日语”一项：你记录的是最近的合格结果
    await ex.evaluate(() => { location.hash = '#route'; });
    await ex.waitForFunction(() => /你记录的：JLPT N2 合格/.test((document.querySelector('[data-gap="jp"]') || {}).textContent || ''), null, { timeout: 5000 });
    await ex.evaluate(() => { location.hash = '#goal'; }); await ex.waitForSelector('#gl-exams-link', { timeout: 5000 });
    assert.match(await ex.innerText('#gl-body'), /你记录的：JLPT N2 合格/);
    // 删除记录（先确认）：记录没了，“离目标还差什么”回到“我的情况”里的日语水平
    await ex.click('#gl-exams-link'); await ex.waitForSelector('#ex-results li[data-result]', { timeout: 5000 });
    exDialogs.length = 0; await ex.click('#ex-results [data-k^="ex-res-del-"]');
    await ex.waitForFunction(() => document.querySelectorAll('#ex-results li[data-result]').length === 0, null, { timeout: 5000 });
    assert.equal(exDialogs.length, 1, '删除前先确认'); assert.match(exDialogs[0], /“目标”页的永住体检里改“日语水平”/, '指向真的能改日语水平的地方');
    assert.equal((await json(`/api/users/${ea.id}/exams`, { headers: eh })).results.length, 0);
    await ex.evaluate(() => { location.hash = '#route'; });
    await ex.waitForFunction(() => { const t = (document.querySelector('[data-gap="jp"]') || {}).textContent || ''; return /你记录的：N2/.test(t) && !/JLPT N2 合格/.test(t); }, null, { timeout: 5000 });
    // 删除计划：提醒里的日期也去掉
    await ex.evaluate(() => { location.hash = '#exams'; }); await ex.waitForSelector('#ex-plans li[data-plan]', { timeout: 5000 });
    for (let i = 0; i < 2; i++) { await ex.click('#ex-plans [data-k^="ex-plan-del-"]'); await ex.waitForFunction((n) => document.querySelectorAll('#ex-plans li[data-plan]').length === n, 1 - i, { timeout: 5000 }); }
    assert.equal((await json(`/api/users/${ea.id}/reminders`, { headers: eh })).filter((x) => /^考试/.test(x.tag || '')).length, 0);
    // 助手的一句话入口：打开对话框并带上例句
    await ex.click('[data-k="ex-ai"]'); assert.equal(await ex.inputValue('#ask-t'), '', '例句不填进输入框（点了发送等于替用户说“合格了”）');
    assert.match(await ex.getAttribute('#ask-t', 'placeholder'), /照这样说你自己的：.*N2/);
    await ec.close();
  });

  // ---- 文书准备（e2e/run.js 用 forms: true 起服务器；判断栏的写法直接写进库里，代替助手） ----
  let formDid = null;
  const formsLib = require('../src/forms');
  await step('文书准备：导航里出现；开始整理一份表格，本人的栏逐栏保存，来自我的情况的栏要确认，敏感栏没有输入框；页面和下载的资料表都写明不是申请书', async () => {
    await p.reload(); await apiReady(p);
    // 手机上在底部导航的“更多”里
    await p.waitForSelector('#nav-forms:not([hidden])', { timeout: 5000, state: 'attached' });
    await p.click('#nav-more'); assert.equal(await p.isVisible('#nav-forms'), true); await p.click('#nav-more');
    assert.match(await p.innerText('#ask-note'), /官方文书只帮你整理资料和写备选稿/);
    await go('#forms');
    await p.waitForSelector('#fm-forms .fm-new', { timeout: 5000 });
    await p.locator('#fm-forms .fm-new').first().click();
    await p.waitForSelector('#fm-h', { timeout: 5000 });
    assert.match(await p.locator('#fm-edit [role=note]').innerText(), /不是可以直接递交的申请书/);
    assert.equal(await p.locator('#fm-passport_no, #fm-card_no').count(), 0, '敏感栏没有输入框');
    const row = (id) => p.locator('.fm-f', { has: p.locator('#' + id) });
    await p.fill('#fm-name', 'WANG XIAOMING'); await row('fm-name').locator('button', { hasText: '保存' }).first().click();
    await p.waitForFunction(() => /已提供/.test(document.querySelector('#fm-name').parentNode.querySelector('.fm-st').textContent), null, { timeout: 5000 });
    await row('fm-current_status').locator('.fm-confirm').click();
    await p.waitForFunction(() => /已提供（来自我的情况）/.test(document.querySelector('#fm-current_status').parentNode.querySelector('.fm-st').textContent), null, { timeout: 5000 });
    const l = await json(`/api/users/${acct.id}/form-drafts`, { headers: h });
    assert.equal(l.length, 1); formDid = l[0].id;
    const v = await json(`/api/users/${acct.id}/form-drafts/${formDid}`, { headers: h });
    assert.equal(v.values.name.v, 'WANG XIAOMING'); assert.equal(v.values.current_status.status, 'provided');
    // 无头的 Chromium 不认中文的下载文件名（suggestedFilename 变成 download），文件名从链接的 download 属性上看
    await p.evaluate(() => { const c = HTMLAnchorElement.prototype.click; HTMLAnchorElement.prototype.click = function () { window.__dlName = this.download; return c.call(this); }; });
    const [dl] = await Promise.all([p.waitForEvent('download'), p.locator('#fm-edit button', { hasText: '下载基础资料表' }).click()]);
    assert.equal(await p.evaluate(() => window.__dlName), '基础资料表-在留期間更新許可申請書.txt');
    const txt = require('node:fs').readFileSync(await dl.path(), 'utf8');
    assert.equal(txt.split('\n')[0], formsLib.SHEET_LABEL);
  });

  const S1 = '私は大阪の会社でソフトウェア開発の仕事を3年間続けています。';
  await step('文书准备：助手写的两个写法只显示思路、依据的事实和数字，不显示全文；挑一个、写意见、勾事实；另一台设备改过时读回最新内容并提示', async () => {
    const F = formsLib.formOf('zairyu-renewal');
    const opt = (ja, zh, relies, ap) => ({ approach: ap, strengths: '事实清楚', risks: '没有写收入', points: ['工作连续'], sentences: [{ ja, zh, relies }] });
    let j = formsLib.applyDraft(F, {}, {}, { field: 'reason', facts: [{ text: '在大阪的公司做软件开发 3 年', from: 'chat' }, { text: '打算继续在同一家公司工作', from: 'chat' }], option: opt(S1, '我在大阪的公司做软件开发已经3年。', [0], '突出工作的连续性') }, new Date().toISOString());
    j = formsLib.applyDraft(F, { reason: j }, {}, { field: 'reason', option: opt('今後も同じ会社で開発の仕事を続ける予定です。', '今后也打算在同一家公司继续做开发。', [1], '突出今后的计划') }, new Date().toISOString());
    assert.equal(await dbRun('UPDATE form_drafts SET judgment=?, version=version+1 WHERE id=?', JSON.stringify({ reason: j }), formDid), 1);
    await p.evaluate((id) => FORMS.open(id), formDid);
    await p.waitForFunction(() => document.querySelectorAll('#fm-edit .fm-o').length === 2, null, { timeout: 5000 });
    const page = await p.innerText('#fm-edit');
    assert.ok(!page.includes('ソフトウェア'), '行政书士确认之前不显示稿的全文');
    assert.match(page, /写法1（思路）：突出工作的连续性/); assert.match(page, /用到的数字：3/); assert.match(page, /第1句依据的事实（你说的）：在大阪的公司做软件开发 3 年/); assert.match(page, /顺序是助手写的先后，不代表好坏/);
    // 按意见重写：打开助手，输入框里预填好（不自动发送）
    await p.locator('#fm-edit .fm-o').nth(0).locator('button', { hasText: '按我的意见重写这个写法' }).click();
    assert.match(await p.inputValue('#ask-t'), /第1个写法（replaceN: 1）/); await p.evaluate(() => { document.getElementById('ask-t').value = ''; }); await p.click('#d-close');
    await p.check('input[name="fm-p-reason"][value="2"]'); await p.fill('#fm-c-reason', '更喜欢第二个');
    // 先清掉上一步留下的“已保存”，下面等的才是这一次保存的提示（PostgreSQL 上保存慢一点时，不清的话会在保存完成之前就去读）
    await p.evaluate(() => { document.getElementById('toast').textContent = ''; }); await p.locator('#fm-edit button', { hasText: '保存选择' }).click();
    await p.waitForFunction(() => /已保存/.test(document.getElementById('toast').textContent), null, { timeout: 5000 });
    let v = await json(`/api/users/${acct.id}/form-drafts/${formDid}`, { headers: h });
    assert.equal(v.judgment.reason.pick, 2); assert.equal(v.judgment.reason.comment, '更喜欢第二个');
    const facts = p.locator('#fm-edit .fm-j fieldset').nth(1).locator('input[type=checkbox]');
    await facts.nth(0).check(); await facts.nth(1).check();
    await p.evaluate(() => { document.getElementById('toast').textContent = ''; }); await p.locator('#fm-edit button', { hasText: '保存勾选' }).click();
    await p.waitForFunction(() => /已保存/.test(document.getElementById('toast').textContent), null, { timeout: 5000 });
    // 另一台设备先改了：这台再存时读回最新的内容并提示
    v = await json(`/api/users/${acct.id}/form-drafts/${formDid}`, { headers: h });
    assert.deepEqual(v.judgment.reason.facts.map((x) => x.ok), [true, true]);
    const r = await fetch(base + `/api/users/${acct.id}/form-drafts/${formDid}`, { method: 'PATCH', headers: h, body: JSON.stringify({ version: v.version, values: { phone: { value: '090-0000-0000' } } }) });
    assert.equal(r.status, 200);
    await p.fill('#fm-name', 'WANG XM'); await row2(p, 'fm-name').locator('button', { hasText: '保存' }).first().click();
    await p.waitForFunction(() => /另一台设备改过，已读回最新内容/.test(document.getElementById('toast').textContent), null, { timeout: 5000 });
    assert.equal(await p.inputValue('#fm-phone'), '090-0000-0000', '读回了另一台设备的修改');
    assert.equal(await p.inputValue('#fm-name'), 'WANG XIAOMING', '这台的修改没有存上，要再改一次');
  });

  await step('交给行政书士确认：转到找人帮忙（行政书士），列出附上的内容和报酬说明；同意后发出，对接记录里写着附上的文书准备', async () => {
    await p.locator('#fm-edit .fm-hand').click();
    await p.waitForFunction(() => location.hash === '#providers' && document.getElementById('pv-cat').value === 'gyosei', null, { timeout: 5000 });
    await p.waitForFunction(() => document.querySelectorAll('#pv-list input[type=checkbox]').length >= 2, null, { timeout: 5000 });
    await p.locator('#pv-list .card', { hasText: NAME_B }).locator('input[type=checkbox]').check();
    await p.waitForSelector('#pv-att:not([hidden])');
    assert.match(await p.innerText('#pv-att'), /写的 2 个写法.*你选了第 2 个/); assert.match(await p.innerText('#pv-att'), /平台不按件收费/);
    await p.check('#pv-ok'); await p.click('#pv-send');
    await p.waitForFunction(() => /附上的文书准备/.test(document.getElementById('inq-list').innerText), null, { timeout: 5000 });
    const q = (await provInq(provB)).find((x) => x.form);
    assert.ok(q, '行政书士收到了附着文书准备的咨询'); assert.equal(q.form.formId, 'zairyu-renewal');
  });

  await step('服务商工作台：打开附上的文书准备，看得到写法全文，以一个写法为底稿；勾选声明后确认；用户这边显示经哪位行政书士确认', async () => {
    const ph = { authorization: 'Bearer ' + provB.token, 'content-type': 'application/json' };
    const iid = (await provInq(provB)).find((x) => x.form).id;
    const w = await json(`/api/provider/inquiries/${iid}/form`, { headers: ph });
    const fields = Object.fromEntries(w.snapshot.fields.filter((x) => x.type !== 'sensitive').map((x) => [x.key, { status: 'todo', note: '面谈时确认' }]));
    const judgment = Object.fromEntries(w.snapshot.judgment.filter((x) => x.key !== 'reason').map((x) => [x.key, { status: 'todo', note: '面谈时问' }]));
    assert.equal((await fetch(base + `/api/provider/inquiries/${iid}/form/review`, { method: 'PUT', headers: ph, body: JSON.stringify({ fields, judgment }) })).status, 200);
    const pw = await ctx.newPage(); pw.on('pageerror', (e) => errs.push(e.message));
    await pw.goto(base + '/provider.html'); await pw.fill('#tok', provB.token); await pw.click('#go');
    await pw.waitForSelector('#list .fm-open', { timeout: 5000 }); await pw.locator('#list .fm-open').first().click();
    await pw.waitForSelector('.fm-panel table', { timeout: 5000 });
    assert.ok((await pw.innerText('.fm-panel')).includes(S1), '行政书士看得到全文');
    await pw.locator('.fm-panel button', { hasText: '以这个为底稿' }).first().click();
    await pw.locator('.fm-panel button', { hasText: '保存核对' }).click();
    await pw.waitForFunction(() => !/还没核对/.test(document.querySelector('.fm-panel').innerText), null, { timeout: 5000 });
    await pw.locator('.fm-panel label', { hasText: '确认表示你已核对这些资料和文字' }).locator('input').check();
    await pw.locator('.fm-panel button', { hasText: /^确认$/ }).click();
    await pw.waitForFunction(() => /已确认/.test(document.querySelector('.fm-panel').innerText), null, { timeout: 5000 });
    await pw.close();
    await p.evaluate((id) => FORMS.open(id), formDid);
    await p.waitForFunction(() => /经行政书士【端到端行政书士事务所乙】确认（\d{4}-\d{2}-\d{2}）/.test(document.getElementById('fm-edit').innerText), null, { timeout: 5000 });
    assert.ok((await p.innerText('#fm-edit')).includes(S1), '确认之后给用户看确认后的全文');
    await go('#providers'); await p.reload(); await apiReady(p); await go('#providers');
    await p.waitForFunction(() => /经行政书士【端到端行政书士事务所乙】确认/.test(document.getElementById('inq-list').innerText), null, { timeout: 5000 });
  });

  await step('另一台设备：带同一账号打开，读回同样的进度', async () => {
    const ctx2 = await b.newContext(); const p2 = await ctx2.newPage(); p2.on('pageerror', (e) => errs.push(e.message));
    await p2.addInitScript((a) => localStorage.setItem('zairyu-account', JSON.stringify(a)), acct);
    await p2.goto(base + '/'); await apiReady(p2);
    assert.equal(await p2.evaluate(() => P.status), 'work'); assert.equal(await p2.evaluate(() => !!DONE['1-1']), true);
    await ctx2.close();
  });

  await step('两台设备同时修改：改不同的项，两边的修改都留下；改同一项，以后存的那台为准并提示', async () => {
    const ctx2 = await b.newContext(); const p2 = await ctx2.newPage(); p2.on('pageerror', (e) => errs.push(e.message));
    await p2.addInitScript((a) => localStorage.setItem('zairyu-account', JSON.stringify(a)), acct);
    await p2.goto(base + '/'); await apiReady(p2);
    const before = await get();
    const saved = async (page) => { await page.waitForFunction(() => document.getElementById('sync-state').hidden && !localStorage.getItem('zairyu-unsaved'), null, { timeout: 8000 }); };
    // 这台改在留期满日；另一台（读到的还是旧版本）把“长期打算”改成永住（旧的“以永驻为目标”跟着对上）
    await go('#route'); await p.evaluate(() => { document.getElementById('prof').open = true; });
    await p.fill('#f-exp', '2027-11-20'); await p.dispatchEvent('#f-exp', 'change'); await saved(p);
    await p2.evaluate(() => { document.getElementById('prof').open = true; });
    const goal2 = before.profile.lifeGoal === 'pr' ? 'work' : 'pr';
    await p2.selectOption('#f-goal', goal2); await saved(p2);
    let u = await get();
    assert.equal(u.profile.exp, '2027-11-20', '先存的那台改的还在'); assert.equal(u.profile.lifeGoal, goal2, '后存的那台改的也存上了'); assert.equal(u.profile.pr, goal2 === 'pr', '两项对齐');
    assert.equal(u.version, before.version + 2);
    assert.equal(await p2.inputValue('#f-exp'), '2027-11-20', '后存的那台合并后显示了另一台改的');
    // 同一项：另一台先把身份改成留学，这台（版本已经过时）改成永住者的配偶
    await p2.selectOption('#f-status', 'student'); await saved(p2);
    await p.evaluate(() => { document.getElementById('toast').textContent = ''; });
    await p.selectOption('#f-status', 'spouse'); await saved(p);
    u = await get();
    assert.equal(u.profile.status, 'spouse', '后存的那台刚改的为准');
    assert.equal(u.profile.lifeGoal, goal2, '另一台改的别的项没被盖掉'); assert.equal(u.profile.pr, goal2 === 'pr');
    await p.waitForFunction(() => /另一台设备也改了同样的项（当前身份）/.test(document.getElementById('toast').textContent), null, { timeout: 5000 });
    // 另一台刷新后看到合并的结果
    await p2.reload(); await apiReady(p2);
    assert.equal(await p2.evaluate(() => P.status), 'spouse');
    await ctx2.close();
    // 恢复原样，后面的步骤接着用
    await p.evaluate((x) => { P.status = x.status; P.exp = x.exp; P.pr = x.pr; P.lifeGoal = x.lifeGoal; save(); bind(); }, before.profile); await saved(p);
    u = await get();
    assert.deepEqual([u.profile.status, u.profile.exp, u.profile.pr, u.profile.lifeGoal], [before.profile.status, before.profile.exp, before.profile.pr, before.profile.lifeGoal]);
  });

  await step('打开页面时服务器出错（500）：账号留着，显示重试，重试后读回原来的内容', async () => {
    const me = '**/api/users/' + acct.id;
    await p.route(me, (r) => r.fulfill({ status: 500, contentType: 'application/json', body: '{"error":"服务器内部错误"}' }));
    await p.reload(); await p.waitForSelector('#sync-retry', { timeout: 8000 });
    assert.equal(await p.locator('#consent').count(), 0, '服务器出错时不应当让用户重新建账号');
    assert.equal((await p.evaluate(() => JSON.parse(localStorage.getItem('zairyu-account')))).id, acct.id, '本机保存的账号应当还在');
    assert.match(await p.innerText('#sync-state'), /连不上服务器/);
    await p.unroute(me); await p.click('#sync-retry'); await apiReady(p);
    assert.equal(await p.evaluate(() => P.status), 'work', '重试后应当读回原来的内容');
    assert.equal(await p.isVisible('#sync-state'), false, '连上以后提示应当消失');
    // 连不上（网络错误）也一样留着账号
    await p.route('**/api/health', (r) => r.abort());
    await p.reload(); await p.waitForSelector('#sync-retry', { timeout: 8000 });
    assert.equal(await p.locator('#consent').count(), 0);
    await p.unroute('**/api/health'); await p.click('#sync-retry'); await apiReady(p);
    assert.equal((await p.evaluate(() => JSON.parse(localStorage.getItem('zairyu-account')))).id, acct.id);
  });

  await step('保存失败：有提示；刷新页面后本机的修改不被服务器的旧内容盖掉；恢复后自动重试并存上', async () => {
    const st = '**/api/users/*/state'; let puts = 0;
    await p.route(st, (r) => { puts++; return r.abort(); });
    await go('#route'); await p.evaluate(() => { document.getElementById('prof').open = true; });
    await p.selectOption('#f-status', 'hsp');
    await p.waitForFunction(() => /还没保存到服务器/.test(document.getElementById('sync-state').textContent), null, { timeout: 5000 });
    assert.equal((await get()).profile.status, 'work', '保存被拦住，服务器上应当还是旧的');
    await p.reload(); await apiReady(p);
    assert.equal(await p.evaluate(() => P.status), 'hsp', '刷新后本机没存上的修改应当还在');
    await p.waitForFunction(() => /还没保存到服务器/.test(document.getElementById('sync-state').textContent), null, { timeout: 5000 });
    const before = puts;
    await p.unroute(st);
    // 不点任何东西，等自动重试
    const t0 = Date.now(); while ((await get()).profile.status !== 'hsp' && Date.now() - t0 < 10000) await p.waitForTimeout(250);
    assert.equal((await get()).profile.status, 'hsp', '网络恢复后应当自动重试并存到服务器');
    assert.ok(before >= 2, '失败期间应当重试过');
    await p.waitForFunction(() => document.getElementById('sync-state').hidden, null, { timeout: 5000 });
    await p.reload(); await apiReady(p);
    assert.equal(await p.evaluate(() => P.status), 'hsp');
  });

  // 发到某个邮箱的最后一封验证码邮件里的验证码（本地发件方式下，邮件留在发件箱里，从管理接口读）
  const mailCode = async (to, after) => {
    const t0 = Date.now();
    while (Date.now() - t0 < 5000) {
      const rows = (await json('/api/admin/outbox?to=' + encodeURIComponent(to), { headers: adm })).filter((r) => r.kind === 'code' && !(after || []).includes(r.id));
      if (rows.length) { const r = rows[rows.length - 1]; return { id: r.id, code: /验证码：(\d{6})/.exec(r.body)[1] }; }
      await p.waitForTimeout(100);
    }
    throw new Error('发件箱里没有发给 ' + to + ' 的验证码邮件');
  };
  const MAIL = 'e2e.user@example.com';
  let bindMail;

  await step('绑定邮箱：不勾同意不发；填验证码后绑定，页面只显示打码的地址；能看到登录着的设备', async () => {
    await go('#route'); await p.evaluate(() => { document.getElementById('prof').open = true; });
    await p.waitForSelector('#em-addr', { timeout: 5000 });
    assert.match(await p.innerText('#em-state'), /还没有绑定邮箱/);
    assert.equal(await p.locator('#ses-list li').count(), 1); assert.match(await p.innerText('#ses-list'), /注册时的设备（这台设备）/);
    assert.equal(await p.isVisible('#ses-revoke'), false, '只有一台设备时没有“让其他设备退出登录”');
    await p.fill('#em-addr', ' E2E.User@Example.com ');
    await p.click('#em-send');
    assert.match(await p.innerText('#em-msg'), /请先勾选同意/);
    assert.equal((await json('/api/admin/outbox', { headers: adm })).length, 0, '没勾同意时不应当发邮件');
    await p.check('#em-ok'); await p.click('#em-send');
    await p.waitForSelector('#em-code', { timeout: 5000 });
    bindMail = await mailCode(MAIL);
    // 填错：说明原因，输入框还在
    await p.fill('#em-code', bindMail.code === '000000' ? '111111' : '000000'); await p.click('#em-verify');
    await p.waitForFunction(() => /验证码不对或已过期/.test(document.getElementById('em-msg').textContent), null, { timeout: 5000 });
    assert.equal((await json(`/api/users/${acct.id}/email`, { headers: h })).email, null, '验证码不对时不应当绑定');
    await p.fill('#em-code', bindMail.code); await p.click('#em-verify');
    await p.waitForFunction(() => /已绑定邮箱：e\*\*\*@example\.com/.test(document.getElementById('em-state').textContent), null, { timeout: 5000 });
    assert.deepEqual(await json(`/api/users/${acct.id}/email`, { headers: h }), { email: 'e***@example.com', verified: true, remindOptIn: false });
    assert.ok(!(await p.innerText('#acct-box')).includes('e2e.user'), '页面上不显示完整的邮箱');
    assert.equal(await p.isVisible('#em-remove'), true);
    await p.screenshot({ path: '/tmp/e2e-email.png', fullPage: true });
  });

  await step('清空浏览器后用邮箱找回：验证码从发件箱读；回到同一个账号，内容读回来；原来的令牌还能用；收到新设备登录的通知', async () => {
    const want = await get();
    const old = { id: acct.id, token: acct.token };
    await p.evaluate(() => localStorage.clear());
    await p.reload();
    await p.waitForSelector('#consent-ok', { timeout: 5000 });
    assert.equal(await p.evaluate(() => localStorage.getItem('zairyu-account')), null);
    assert.equal(await p.isVisible('#rc-addr'), false, '找回的表单点了才展开');
    await p.click('#recover-open');
    // 没绑定过的邮箱：页面的提示和绑定过的一样，不说“没有这个账号”
    await p.fill('#rc-addr', 'nobody.e2e@example.com'); await p.click('#rc-send');
    await p.waitForSelector('#rc-code', { state: 'visible', timeout: 5000 });
    const unknownMsg = await p.innerText('#rc-msg');
    assert.match(unknownMsg, /如果这个邮箱绑定过账号/);
    await p.fill('#rc-code', '123456'); await p.click('#rc-verify');
    await p.waitForFunction(() => /没有找回：验证码不对或已过期/.test(document.getElementById('rc-msg').textContent), null, { timeout: 5000 });
    assert.equal(await p.evaluate(() => localStorage.getItem('zairyu-account')), null, '验证码不对时不应当登录');
    // 绑定过的邮箱
    await p.fill('#rc-addr', MAIL); await p.click('#rc-send');
    await p.waitForFunction((m) => document.getElementById('rc-msg').textContent === m, unknownMsg, { timeout: 5000 });
    const m = await mailCode(MAIL, [bindMail.id]);
    await p.screenshot({ path: '/tmp/e2e-recover.png' });
    await p.fill('#rc-code', m.code); await p.click('#rc-verify');
    await apiReady(p);
    acct = await p.evaluate(() => JSON.parse(localStorage.getItem('zairyu-account')));
    assert.equal(acct.id, old.id, '应当回到原来的账号'); assert.notEqual(acct.token, old.token, '这台设备拿到的是新令牌');
    h = { authorization: 'Bearer ' + acct.token, 'content-type': 'application/json' };
    assert.equal(await p.isVisible('#consent'), false);
    assert.equal(await p.evaluate(() => P.status), want.profile.status, '概况应当从服务器读回来');
    assert.deepEqual(await p.evaluate(() => DONE), want.done);
    assert.equal((await fetch(`${base}/api/users/${old.id}`, { headers: { authorization: 'Bearer ' + old.token } })).status, 200, '原来的设备不掉线');
    const notice = (await json('/api/admin/outbox?to=' + encodeURIComponent(MAIL), { headers: adm })).filter((r) => r.kind === 'notice');
    assert.equal(notice.length, 1); assert.match(notice[0].subject, /新设备/);
    // 找回之后改的内容照常存到服务器
    await go('#route'); await p.evaluate(() => { document.getElementById('prof').open = true; });
    await p.check('#f-lic'); await p.waitForTimeout(800);
    assert.equal((await get()).profile.lic, true);
    await p.uncheck('#f-lic'); await p.waitForTimeout(800);
    // 刚用邮箱找回登录的设备不能马上解除邮箱：页面显示服务器的说明，邮箱还绑着
    await p.waitForSelector('#em-remove', { timeout: 5000 });
    await p.click('#em-remove');
    await p.waitForFunction(() => /没有解除成功：这台设备是刚用邮箱找回登录的，24 小时内不能更换或解除绑定的邮箱/.test(document.getElementById('em-msg').textContent), null, { timeout: 5000 });
    assert.equal((await json(`/api/users/${acct.id}/email`, { headers: h })).email, 'e***@example.com');

    // 刚找回的设备也不能马上让其他设备退出：页面显示服务器的说明，原来的设备还在
    await p.waitForSelector('#ses-revoke', { timeout: 5000 });
    assert.equal(await p.locator('#ses-list li').count(), 2);
    assert.match(await p.innerText('#ses-list'), /用邮箱找回登录的设备（这台设备）/);
    dialogs = [];
    await p.click('#ses-revoke');
    await p.waitForFunction(() => /没有操作成功：这台设备是刚用邮箱找回登录的，24 小时内不能让其他设备退出/.test(document.getElementById('acct-box').textContent), null, { timeout: 5000 });
    assert.equal((await fetch(`${base}/api/users/${old.id}`, { headers: { authorization: 'Bearer ' + old.token } })).status, 200, '原来的设备还在');
    // 模拟过了 24 小时：把这次找回的登录改成 25 小时前的（只改库里的时间，服务器的时钟不动）
    assert.ok(await dbRun("UPDATE sessions SET created_at=? WHERE user_id=? AND via='recover'", new Date(Date.now() - 25 * 3600000).toISOString(), acct.id) >= 1);
    // 让其他设备退出登录：原来的令牌失效，这台设备还在
    await p.reload(); await apiReady(p); await go('#route'); await p.evaluate(() => { document.getElementById('prof').open = true; });
    await p.waitForSelector('#ses-revoke', { timeout: 5000 });
    dialogs = [];
    await p.click('#ses-revoke');
    await p.waitForFunction(() => document.querySelectorAll('#ses-list li').length === 1, null, { timeout: 5000 });
    assert.equal(dialogs.length, 1, '退出其他设备之前先确认');
    assert.equal((await fetch(`${base}/api/users/${old.id}`, { headers: { authorization: 'Bearer ' + old.token } })).status, 401, '原来的令牌应当失效');
    assert.equal((await get()).profile.status, want.profile.status, '这台设备还登录着');
    // 被退出的设备再打开：提示登录失效，并能用邮箱找回
    const ctx4 = await b.newContext(); const p4 = await ctx4.newPage(); p4.on('pageerror', (e) => errs.push(e.message));
    await p4.addInitScript((a) => { if (!sessionStorage.getItem('seeded')) { sessionStorage.setItem('seeded', '1'); localStorage.setItem('zairyu-account', JSON.stringify(a)); } }, old);
    await p4.goto(base + '/'); await p4.waitForSelector('#consent-ok', { timeout: 5000 });
    assert.match(await p4.innerText('#consent'), /已经失效/); assert.match(await p4.innerText('#consent'), /用邮箱找回/);
    await ctx4.close();
  });

  await step('邮件提醒：默认关；在“提醒”页打开后，跑一轮定时任务，发件箱里有提醒邮件（全文、依据、应用和退订链接），再跑不重发；打开退订链接点“退订”，服务器和页面上都变成关的', async () => {
    const E = `/api/users/${acct.id}/email`;
    // 记一件 10 天前的“换工作”：14 天的期限还剩 4 天（按日本时间的今天算）
    const jstDay = (offset) => new Date(Math.floor((Date.now() + 9 * 3600000) / 86400000) * 86400000 + offset * 86400000).toISOString().slice(0, 10);
    // 前面“记录换工作”那一步留着一件固定日期（2026-11-30）的“换工作”：日本时间 2026-12-10 那天 jstDay(-10) 正好也是 11-30，
    // 再记一件就是两条一样的期限（以前在这一天一定失败）。已经有同一天的就用它，不另记、最后也不删
    const had = (await json(`/api/users/${acct.id}/events`, { headers: h })).some((ev) => ev.type === 'job_change' && ev.date === jstDay(-10));
    const made = had ? null : await (await fetch(`${base}/api/users/${acct.id}/events`, { method: 'POST', headers: h, body: JSON.stringify({ type: 'job_change', date: jstDay(-10) }) })).json();
    const due = (await json(`/api/users/${acct.id}/reminders`, { headers: h })).filter((r) => r.tag === '事件' && r.date === jstDay(4));
    assert.equal(due.length, 1, '应当有一条 4 天后到期的事件期限');
    await p.reload(); await apiReady(p); await go('#reminders');
    await p.waitForSelector('#rm-mail-on', { timeout: 5000 });
    assert.equal(await p.isChecked('#rm-mail-on'), false, '默认是关的');
    assert.match(await p.innerText('#rm-mail'), /期限前 7 天、前 1 天和当天各发一封（.*确定申告从 2 月 16 日、3 月 8 日起各发一封，3 月 15 日当天再发一封）/);
    assert.match(await p.innerText('#rm-mail-state'), /还没有打开。绑定的邮箱是 e\*\*\*@example\.com/);
    assert.equal(await p.locator('#au-push-row, #au-mail, #au-cal').count(), 0, '没有演示用的“授权”和“邮件提醒”的勾');
    assert.equal((await json(E, { headers: h })).remindOptIn, false);
    // 没打开时跑定时任务：不发
    const run = async () => (await fetch(base + '/api/admin/reminders/run', { method: 'POST', headers: adm })).json();
    const reminderMails = async () => (await json('/api/admin/outbox?to=' + encodeURIComponent(MAIL), { headers: adm })).filter((r) => r.kind === 'reminder');
    assert.deepEqual([(await run()).mails, (await reminderMails()).length], [0, 0]);
    // 打开
    await p.check('#rm-mail-on');
    await p.waitForFunction(() => /邮件提醒已打开/.test((document.getElementById('rm-mail-msg') || {}).textContent || ''), null, { timeout: 5000 });
    assert.equal((await json(E, { headers: h })).remindOptIn, true);
    assert.equal(await p.isChecked('#rm-mail-on'), true);
    await go('#route'); await p.evaluate(() => { document.getElementById('prof').open = true; });
    assert.equal(await p.isChecked('#em-remind'), true, '“账号和邮箱”里的开关是同一个设置');
    await go('#reminders');
    await p.screenshot({ path: '/tmp/e2e-remind.png', fullPage: true });
    // 跑一轮：发出一封；再跑一轮：不重发
    const first = await run();
    assert.deepEqual([first.users, first.mails, first.sent, first.failed], [1, 1, 1, 0]);
    assert.ok(first.items >= 1);
    const again = await run();
    assert.deepEqual([again.mails, again.sent], [0, 0], '同一档只发一次');
    const mails = await reminderMails();
    assert.equal(mails.length, 1); assert.equal(mails[0].status, 'sent');
    const body = mails[0].body;
    assert.match(mails[0].subject, /^【在留导航】有 \d+ 件事/);
    // 事件期限在邮件里用不分在留资格的写法（页面上的那句按身份写，邮件要经过邮件服务商）
    assert.match(body, /所属机关有变动（离开或加入）：自变动之日起14天内，向入管提交所属机关的届出/, '邮件里写明是哪件事');
    assert.doesNotMatch(body, /高度专门职|技术·人文知识|留学|家族滞在|特定技能|经营·管理/, '邮件里不出现在留资格的名称');
    assert.match(body, /（还有 4 天）/);
    assert.ok(body.includes(due[0].src.url), '带官方页面的链接');
    assert.match(body, /https?:\/\/[^\s]+\/#reminders/, '带打开应用的链接');
    assert.ok(!body.includes(MAIL) && !body.includes(acct.id) && !body.includes(acct.token), '邮件里没有邮箱、账号编号和令牌');
    const link = /(https?:\/\/[^\s/]+)(\/api\/unsubscribe\?t=[\w-]+)/.exec(body);
    assert.ok(link, '带退订链接');
    // 退订：另开一个没有登录的浏览器打开邮件里的链接
    const ctx5 = await b.newContext(); const p5 = await ctx5.newPage(); p5.on('pageerror', (e) => errs.push(e.message));
    await p5.goto(base + link[2]);
    await p5.waitForSelector('#unsub-go', { timeout: 5000 });
    assert.equal(await p5.evaluate(() => localStorage.getItem('zairyu-account')), null, '退订不用登录');
    assert.equal((await json(E, { headers: h })).remindOptIn, true, '只是打开链接不会退订');
    await p5.screenshot({ path: '/tmp/e2e-unsub.png' });
    await p5.click('#unsub-go');
    await p5.waitForSelector('#unsub-done', { timeout: 5000 });
    assert.match(await p5.innerText('body'), /已退订/);
    await ctx5.close();
    assert.equal((await json(E, { headers: h })).remindOptIn, false, '服务器上已经关掉');
    await p.reload(); await apiReady(p); await go('#reminders');
    await p.waitForSelector('#rm-mail-on', { timeout: 5000 });
    assert.equal(await p.isChecked('#rm-mail-on'), false, '页面上也是关的');
    assert.match(await p.innerText('#rm-mail-state'), /还没有打开/);
    assert.deepEqual([(await run()).users, (await reminderMails()).length], [0, 1], '退订后不再发');
    // 收尾：删掉这件事，后面的步骤不受影响
    if (made) assert.equal((await fetch(`${base}/api/users/${acct.id}/events/${made.id}`, { method: 'DELETE', headers: h })).status, 204);
  });

  await step('确定申告（钟拨到 2 月 16 日的另一个服务器）：这天发第一封，邮件里写还有 27 天、后面还有哪两封、一般条件和“我今年不用申告”的链接；打开只问一次，点了才改，可以改回来；“提醒”页里也能选、能改回来；标 4-5 完成之前写明 3 月的提醒也会停', async () => {
    const { createApp } = require('../src/server'), { createStore } = require('../src/store');
    let t = Date.parse('2027-02-15T14:59:00Z');
    const app = createApp({ store: createStore(':memory:', { backend: 'sqlite', clock: () => t }), clock: () => t, adminToken: 'x', appUrl: () => at });
    await new Promise((ok) => app.server.listen(0, '127.0.0.1', ok));
    const at = 'http://127.0.0.1:' + app.server.address().port, req = async (m, x, body, tok) => (await fetch(at + x, { method: m, headers: Object.assign({ 'content-type': 'application/json' }, tok ? { authorization: 'Bearer ' + tok } : {}), body: body ? JSON.stringify(body) : undefined })).json();
    const tc = await b.newContext({ viewport: { width: 390, height: 844 } });
    try {
      const u = await req('POST', '/api/users', { accept: app.termsVersion });
      await req('PATCH', '/api/users/' + u.id + '/profile', { status: 'work', entry: '2025-01-10', addr: '2025-01-10', exp: '2032-01-10', ins: true, lifeGoal: 'work', setup: 'done' }, u.token);
      await app.store.bindEmail(u.id, 'tax@example.com', 'v', null, null); await app.store.setRemindOptIn(u.id, true);
      assert.equal((await app.remind()).mails, 0, '2 月 15 日（日本时间）还不发'); t = Date.parse('2027-02-16T03:00:00Z'); await app.remind(); await app.deliver();
      const mail = (await app.store.listOutbox({ to: 'tax@example.com' })).filter((m) => m.kind === 'reminder').pop();
      assert.equal(mail.subject, '【在留导航】有 1 件事要留意'); assert.match(mail.body, /3月15日（还有 27 天）/); assert.match(mail.body, /后面还有两封邮件，3月8日和3月15日各一封/);
      assert.match(mail.body, /可以申告退税的情形（不是必须）/); const link = /https?:\/\/\S+\/api\/tax-skip\?t=[\w-]+&y=2027/.exec(mail.body); assert.ok(link, '带“我今年不用申告”的链接');
      const muted = async () => (await app.store.listReminderMutes(u.id)).length;
      const m1 = await tc.newPage(); m1.on('pageerror', (e) => errs.push(e.message));
      await m1.goto(link[0]); await m1.waitForSelector('#tax-skip-go', { timeout: 5000 });
      assert.equal(await muted(), 0, '只是打开链接不改'); await m1.screenshot({ path: '/tmp/e2e-tax-ask.png', fullPage: true });
      await m1.click('#tax-skip-go'); await m1.waitForSelector('#tax-skip-done', { timeout: 5000 }); assert.equal(await muted(), 1); await m1.screenshot({ path: '/tmp/e2e-tax-done.png', fullPage: true });
      await m1.click('#tax-undo-go'); await m1.waitForSelector('#tax-undo-done', { timeout: 5000 }); assert.equal(await muted(), 0);
      // 点过、关了页面，再从邮件里打开：问的那一页上就有怎么改回来
      await m1.goto(link[0]); await m1.click('#tax-skip-go'); await m1.waitForSelector('#tax-skip-done', { timeout: 5000 });
      await m1.goto(link[0]); await m1.click('#tax-undo-link'); await m1.waitForSelector('#tax-undo-go', { timeout: 5000 }); assert.equal(await muted(), 1); await m1.click('#tax-undo-go'); await m1.waitForSelector('#tax-undo-done', { timeout: 5000 }); assert.equal(await muted(), 0);
      // 应用里的“提醒”页
      const tx = await tc.newPage(); tx.on('pageerror', (e) => errs.push(e.message));
      await tx.addInitScript((a) => localStorage.setItem('zairyu-account', JSON.stringify(a)), { id: u.id, token: u.token });
      await tx.goto(at + '/#reminders'); await apiReady(tx); await tx.waitForSelector('#tax-skip', { timeout: 8000 });
      assert.match(await tx.innerText('#rm-tax'), /不是对你个人的判断/); assert.match(await tx.innerText('#rem'), /确定申告截止/); assert.equal(await tx.locator('#rm-tax a[href*="nta.go.jp"]').count(), 3); assert.match(await tx.innerText('#rm-tax'), /只列了常见的几种/);
      await tx.locator('#rm-tax').scrollIntoViewIfNeeded(); await tx.screenshot({ path: '/tmp/e2e-tax-page.png', fullPage: true });
      const { audit } = require('./a11y'); assert.deepEqual(await audit(tx, { mobile: true }), []);
      await tx.click('#tax-skip'); await tx.waitForSelector('#tax-undo', { timeout: 5000 }); assert.equal(await muted(), 1); assert.doesNotMatch(await tx.innerText('#rem'), /确定申告截止/);
      await tx.click('#tax-undo'); await tx.waitForSelector('#tax-skip', { timeout: 5000 }); assert.equal(await muted(), 0);
      // 4-5：标完成之前写明两件都会停；标了以后提醒页说停到什么时候；下一次可以点“这一次也办完了”
      const open45 = async () => { await tx.evaluate(() => { location.hash = '#route'; }); await tx.waitForSelector('#all-n:not(:empty)', { timeout: 5000 });
        // 手机：点开“全部任务”和第4关（已经开着就不点）
        for (const q of ['#all > summary', '[data-k="stage-4"]']) if (!(await tx.evaluate((x) => document.querySelector(x).parentNode.open, q))) await tx.click(q);
        await tx.click('[data-k="node-4-5"]'); };
      await open45(); await tx.waitForFunction(() => /2026年分的年末调整和确定申告（2027年3月15日截止）两件都不再提醒/.test(document.getElementById('tax-warn').textContent) && !document.querySelector('[data-k="done-toggle"]').disabled, null, { timeout: 5000 });
      await tx.click('[data-k="done-toggle"]'); await tx.waitForFunction(() => /完成“/.test(document.getElementById('toast').textContent), null, { timeout: 5000 });
      await tx.evaluate(() => { location.hash = '#reminders'; }); await tx.waitForSelector('[data-tax="now"]', { timeout: 5000 }); assert.doesNotMatch(await tx.innerText('#rem'), /确定申告截止/);
      // 4 月：下一次还没开始办，不给“这一次也办完了”；取消以后再标，算的是刚过去的那一次，秋天照常提醒。4-4 写明标完成停不了住民税的提醒
      t = Date.parse('2027-04-10T03:00:00Z'); await req('PATCH', '/api/users/' + u.id + '/profile', { ins: false }, u.token); await tx.reload(); await apiReady(tx);
      await open45(); await tx.waitForSelector('#tax-warn [data-tax="wait"]', { timeout: 5000 }); assert.match(await tx.innerText('#tax-warn'), /2026年分的，已经算办完，不用再点/); assert.equal(await tx.locator('[data-k="tax-again"]').count(), 0); await tx.locator('#tax-warn').scrollIntoViewIfNeeded(); await tx.screenshot({ path: '/tmp/e2e-tax-april.png', fullPage: true });
      // 标完成、取消以后页面会跳到下一个任务，每次重新点开 4-5
      const again45 = async () => { await tx.waitForTimeout(300); await tx.click('[data-k="node-4-5"]'); };
      await tx.click('[data-k="done-toggle"]'); await again45(); await tx.waitForFunction(() => /现在标完成，算的是2026年分的（完成日期记2027年3月15日）/.test((document.getElementById('tax-warn') || {}).textContent) && !document.querySelector('[data-k="done-toggle"]').disabled, null, { timeout: 5000 });
      await tx.click('[data-k="done-toggle"]'); await again45(); await tx.waitForSelector('#tax-warn [data-tax="wait"]', { timeout: 5000 }); assert.equal(await tx.inputValue('#done-on'), '2027-03-15'); assert.match(await tx.textContent('#rem'), /年末调整[\s\S]*确定申告截止/);
      await tx.click('[data-k="node-4-4"]'); await tx.waitForFunction(() => /标完成不会停它/.test((document.getElementById('tax-warn') || {}).textContent), null, { timeout: 5000 });
      await tx.evaluate(() => { location.hash = '#reminders'; });
      t = Date.parse('2027-12-10T03:00:00Z'); await tx.reload(); await apiReady(tx); await tx.waitForSelector('[data-tax="again"]', { timeout: 5000 });
      assert.match(await tx.innerText('#rem'), /确定申告截止/); assert.match(await tx.innerText('#rm-tax'), /还没到2028年2月16日/); await tx.screenshot({ path: '/tmp/e2e-tax-again.png', fullPage: true });
      await tx.click('[data-k="tax-again"]'); await tx.waitForSelector('[data-tax="now"]', { timeout: 5000 }); assert.doesNotMatch(await tx.innerText('#rem'), /确定申告截止/);
    } finally { await tc.close(); app.server.close(); app.server.closeAllConnections(); await app.store.close(); }
  });

  await step('条款改版：同意的是旧版本的账号再打开时先弹出重新同意，同意后才进入；服务器记下新版本', async () => {
    // 服务器上的版本改不了，这里把读取账号的返回改成“同意的是旧版本”，对话框和之后的请求都是真的
    const me = '**/api/users/' + acct.id; let faked = 0;
    await p.route(me, async (r) => {
      if (r.request().method() !== 'GET') return r.continue();
      const res = await r.fetch(); const j = await res.json(); j.consentVersion = '2020-01-01'; faked++;
      return r.fulfill({ response: res, json: j });
    });
    await p.reload();
    await p.waitForSelector('#reconsent-ok', { timeout: 5000 });
    assert.ok(faked >= 1);
    // 对话框：有名字、aria-modal、焦点在里面；Tab 出不去
    const { audit, tabWalk } = require('./a11y');
    assert.deepEqual((await audit(p, { mobile: true })).filter((t) => /对话框/.test(t)), []);
    const wk = await tabWalk(p, 8); assert.ok(wk.seen.every((e) => e && e.dialog === 'reconsent'), JSON.stringify(wk.seen));
    assert.equal(await p.evaluate(() => document.querySelector('main').inert), true, '背后的页面 inert');
    assert.match(await p.innerText('#reconsent'), /条款有更新/); assert.match(await p.innerText('#reconsent'), /主要变化/);
    assert.equal(await p.evaluate(() => window.ZAIRYU_API === true), false, '重新同意之前不进入');
    assert.equal(await p.isVisible('#reconsent-del'), true, '不同意的人可以直接删除账号');
    await p.screenshot({ path: '/tmp/e2e-reconsent.png' });
    await p.unroute(me);
    let posted = null;
    p.on('request', (q) => { if (q.method() === 'POST' && /\/consent$/.test(q.url())) posted = q.postDataJSON(); });
    await p.click('#reconsent-ok');
    await apiReady(p);
    assert.equal(await p.isVisible('#reconsent'), false);
    const terms = await json('/api/terms');
    assert.deepEqual(posted, { accept: terms.version }, '同意时带的是当前版本');
    assert.equal((await get()).consentVersion, terms.version);
    assert.ok(await p.evaluate(() => localStorage.getItem('zairyu-account')), '账号还在');
  });

  await step('本机保存的账号在服务器上不存在（401）：才丢掉账号，重新走同意流程', async () => {
    const ctx3 = await b.newContext(); const p3 = await ctx3.newPage(); p3.on('pageerror', (e) => errs.push(e.message));
    await p3.addInitScript(() => { if (!sessionStorage.getItem('seeded')) { sessionStorage.setItem('seeded', '1'); localStorage.setItem('zairyu-account', JSON.stringify({ id: 'no-such-account', token: 'x' })); } });
    await p3.goto(base + '/'); await p3.waitForSelector('#consent-ok', { timeout: 5000 });
    assert.equal(await p3.evaluate(() => localStorage.getItem('zairyu-account')), null, '失效的账号应当从本机清掉');
    assert.match(await p3.innerText('#consent'), /已经失效/);
    await ctx3.close();
  });

  await step('删除我的账号和全部数据：先确认；失败时账号留着；成功后服务器和本机都清空', async () => {
    await go('#route'); await p.evaluate(() => { document.getElementById('prof').open = true; });
    // 在确认框里点取消：什么都不发生
    acceptDialog = false; dialogs = [];
    await p.click('#del-account'); await p.waitForTimeout(300);
    assert.equal(dialogs.length, 1, '应当先弹出确认'); assert.match(dialogs[0], /不能恢复/);
    assert.equal((await fetch(`${base}/api/users/${acct.id}`, { headers: h })).status, 200, '取消后账号应当还在');
    acceptDialog = true;
    // 服务器出错：账号和本机数据都留着，并说明没删成
    const me = '**/api/users/' + acct.id;
    await p.route(me, (r) => (r.request().method() === 'DELETE' ? r.fulfill({ status: 500, contentType: 'application/json', body: '{"error":"服务器内部错误"}' }) : r.continue()));
    await p.click('#del-account');
    await p.waitForFunction(() => /没有删除成功/.test(document.getElementById('sync-state').textContent), null, { timeout: 5000 });
    assert.ok(await p.evaluate(() => localStorage.getItem('zairyu-account')), '没删成时本机的账号不能清掉');
    await p.unroute(me);
    // 真的删除
    assert.equal((await provInq(provA)).length, 2);
    await p.click('#del-account');
    await p.waitForSelector('#consent-ok', { timeout: 8000 });
    assert.deepEqual(await p.evaluate(() => ['zairyu-account', 'zairyu-demo-v3', 'zairyu-unsaved', 'zairyu-cache-owner'].map((k) => localStorage.getItem(k))), [null, null, null, null], '本机保存的内容应当清空');
    assert.equal((await fetch(`${base}/api/users/${acct.id}`, { headers: h })).status, 401, '服务器上的账号应当已经删除');
    assert.equal((await provInq(provA)).length, 0, '发给服务商的咨询也应当一并删除');
    assert.equal(await p.evaluate(() => localStorage.getItem('zairyu-account')), null, '删除后没有再同意之前不应当新建账号');
  });

  await step('更换邮箱：先输入发到原来邮箱的验证码，再输入发到新邮箱的验证码（两个都从发件箱读）；原来的邮箱收到告知；解除也要原来邮箱的验证码', async () => {
    // 新开一个“设备”建一个新账号（注册时的设备没有 24 小时的冷静期）
    const ctx6 = await b.newContext({ viewport: { width: 390, height: 844 } }); const p6 = await ctx6.newPage(); p6.on('pageerror', (e) => errs.push(e.message));
    const d6 = []; p6.on('dialog', (d) => { d6.push(d.message()); return d.accept(); });
    await p6.goto(base + '/'); await p6.waitForSelector('#consent-ok', { timeout: 5000 }); await p6.click('#consent-ok'); await apiReady(p6);
    const a6 = await p6.evaluate(() => JSON.parse(localStorage.getItem('zairyu-account')));
    const h6 = { authorization: 'Bearer ' + a6.token };
    const OLD = 'e2e.change.old@example.com', NEW = 'e2e.change.new@example.com';
    await p6.evaluate(() => { location.hash = '#route'; }); await p6.evaluate(() => { document.getElementById('prof').open = true; });
    await p6.waitForSelector('#em-addr', { timeout: 5000 });
    await p6.fill('#em-addr', OLD); await p6.check('#em-ok'); await p6.click('#em-send');
    await p6.waitForSelector('#em-code', { timeout: 5000 });
    const first = await mailCode(OLD);
    await p6.fill('#em-code', first.code); await p6.click('#em-verify');
    await p6.waitForFunction(() => /已绑定邮箱：e\*\*\*@example\.com/.test(document.getElementById('em-state').textContent), null, { timeout: 5000 });
    // 绑着邮箱时没有直接填新邮箱的输入框；有“更换邮箱”“解除绑定”和原邮箱收不到信时的说明
    assert.equal(await p6.isVisible('#em-addr'), false, '没验证原来的邮箱之前不能填新邮箱');
    assert.match(await p6.innerText('#em-lost'), /没有别的办法绕过/);
    await p6.click('#em-change');
    await p6.waitForSelector('#em-old-code', { timeout: 5000 });
    assert.match(await p6.innerText('#em-msg'), /验证码已经发到现在绑定的邮箱（e\*\*\*@example\.com）/);
    const oldMail = await mailCode(OLD, [first.id]);
    // 填错：说明原因，还停在这一步
    await p6.fill('#em-old-code', oldMail.code === '000000' ? '111111' : '000000'); await p6.click('#em-old-verify');
    await p6.waitForFunction(() => /验证码没有通过：验证码不对或已过期/.test(document.getElementById('em-msg').textContent), null, { timeout: 5000 });
    assert.equal(await p6.isVisible('#em-addr'), false);
    await p6.fill('#em-old-code', oldMail.code); await p6.click('#em-old-verify');
    await p6.waitForSelector('#em-addr', { timeout: 5000 });
    assert.match(await p6.innerText('#em-msg'), /原来的邮箱已确认/);
    await p6.fill('#em-addr', NEW); await p6.check('#em-ok'); await p6.click('#em-send');
    await p6.waitForSelector('#em-code', { timeout: 5000 });
    const newMail = await mailCode(NEW);
    await p6.fill('#em-code', newMail.code); await p6.click('#em-verify');
    await p6.waitForFunction(() => /邮箱已更换/.test(document.getElementById('em-msg').textContent), null, { timeout: 5000 });
    assert.deepEqual(await json(`/api/users/${a6.id}/email`, { headers: h6 }), { email: 'e***@example.com', verified: true, remindOptIn: false });
    // 原来的邮箱收到“已经更换”的告知（发出后记录里不留地址）
    const t0 = Date.now(); let bye = [];
    while (Date.now() - t0 < 5000 && !bye.length) { bye = (await json('/api/admin/outbox', { headers: adm })).filter((r) => r.kind === 'last' && /已经更换/.test(r.subject) && r.status === 'sent'); if (!bye.length) await p6.waitForTimeout(100); }
    assert.equal(bye.length, 1, '原来的邮箱应当收到告知'); assert.equal(bye[0].to, '', '告知发出后不留地址');
    await p6.screenshot({ path: '/tmp/e2e-change-email.png', fullPage: true });
    // 解除：先确认，再输入发到现在这个邮箱（NEW）的验证码
    await p6.click('#em-remove');
    await p6.waitForSelector('#em-old-code', { timeout: 5000 });
    assert.equal(d6.length, 1); assert.match(d6[0], /解除之前要先输入发到这个邮箱的验证码/);
    const rmMail = await mailCode(NEW, [newMail.id]);
    await p6.fill('#em-old-code', rmMail.code); await p6.click('#em-old-verify');
    await p6.waitForFunction(() => /还没有绑定邮箱/.test(document.getElementById('em-state').textContent), null, { timeout: 5000 });
    assert.match(await p6.innerText('#em-msg'), /已解除绑定/);
    assert.deepEqual(await json(`/api/users/${a6.id}/email`, { headers: h6 }), { email: null, verified: false, remindOptIn: false });
    assert.ok(!(await p6.innerText('#acct-box')).includes('e2e.change'), '页面上不显示完整的邮箱');
    await ctx6.close();
  });

  await step('服务商入驻：申请页填写（验证码从发件箱读）→ 管理后台批准（要填核对方式）→ 工作台用联系邮箱领取令牌 → 30 天免费期，领取后就展示 → 免费期之后的第一期账单开出了就标记已付款 → 用户发咨询 → 通知邮件里没有咨询内容 → 工作台回复 → 关掉通知 → 下架后 401', async () => {
    const PE = 'e2e.office@example.jp', PNAME = '端到端中文行政书士事务所<b>不是标签</b>', SUM = '想咨询经营管理签证的更新，公司第二年。';
    const reviewer = { authorization: 'Bearer ' + REVIEWER, 'content-type': 'application/json' };
    const code = async (to, after) => {
      const t0 = Date.now();
      while (Date.now() - t0 < 5000) {
        const rows = (await json('/api/admin/outbox?to=' + encodeURIComponent(to), { headers: reviewer })).filter((r) => r.kind === 'code' && !(after || []).includes(r.id));
        if (rows.length) { const r = rows[rows.length - 1]; return { id: r.id, code: /验证码：(\d{6})/.exec(r.body)[1] }; }
        await p.waitForTimeout(100);
      }
      throw new Error('发件箱里没有发给 ' + to + ' 的验证码邮件');
    };
    const page = async (path) => { const x = await ctx.newPage(); x.on('pageerror', (e) => errs.push(e.message)); x.on('dialog', (d) => d.accept()); await x.goto(base + path); return x; };
    // 1. 申请页：验证码从发件箱读；没勾条款、收费说明里有保证类用语都被拦下并显示服务器的说明
    const pa = await page('/provider-apply.html');
    await pa.waitForFunction(() => document.querySelectorAll('#ap-cat option').length > 3, null, { timeout: 5000 });
    await pa.fill('#ap-email', PE); await pa.click('#ap-send');
    await pa.waitForFunction(() => /已发出/.test(document.getElementById('ap-send-msg').textContent), null, { timeout: 5000 });
    const c1 = await code(PE);
    await pa.fill('#ap-code', c1.code); await pa.selectOption('#ap-cat', 'gyosei');
    assert.equal(await pa.isVisible('#ap-body'), true, '士业要填所属会');
    await pa.fill('#ap-name', PNAME); await pa.fill('#ap-address', '大阪府大阪市中央区本町1-1-1'); await pa.fill('#ap-lic', '第１２３４５６７８号'); await pa.fill('#ap-body', '大阪府行政書士会');
    await pa.fill('#ap-fee', '首次咨询30分钟5,500日元，包过'); await pa.fill('#ap-area', '大阪'); await pa.fill('#ap-langs', '中文、日语');
    await pa.click('#ap-submit'); assert.match(await pa.innerText('#ap-msg'), /同意服务商条款/);
    await pa.check('#ap-agree'); await pa.click('#ap-submit');
    await pa.waitForFunction(() => /保证类/.test(document.getElementById('ap-msg').textContent), null, { timeout: 5000 });
    await pa.fill('#ap-fee', '首次咨询30分钟5,500日元'); await pa.click('#ap-submit');
    await pa.waitForSelector('#ap-done:not([hidden])', { timeout: 5000 });
    const ref = await pa.evaluate(() => document.getElementById('ap-done').dataset.ref);
    assert.match(ref, /^A[0-9A-Z]{7}$/); assert.match(await pa.innerText('#ap-done'), new RegExp(ref));
    await pa.screenshot({ path: '/tmp/e2e-provider-apply.png', fullPage: true }); await pa.close();
    // 2. 管理后台：不选核对方式批准不了；选了才批准，记下核对人
    const pad = await page('/admin.html');
    await pad.fill('#adm-token', REVIEWER); await pad.click('#adm-go');
    const card = pad.locator('#apps .card', { hasText: ref });
    await card.waitFor({ timeout: 5000 });
    assert.equal(await pad.locator('#apps b').evaluateAll((l) => l.filter((x) => x.textContent === '不是标签').length), 0, '名称里的标签不应当被当成 HTML');
    // 审核表单里动态生成的栏（核对方式、日期、备注、理由）都有标签，手机上也合格
    assert.deepEqual(await require('./a11y').audit(pad, { mobile: true }), [], '管理后台的审核表单');
    assert.match(await card.innerText(), /e\*\*\*@example\.jp/, '管理员看到的邮箱是打码的');
    await card.locator('button.approve').click();
    await pad.waitForFunction((r) => /核对/.test(document.querySelector('#apps .card[data-ref="' + r + '"] [role=status]').textContent), ref, { timeout: 5000 });
    await card.locator('select.chk-method').selectOption('association_search'); await card.locator('input.chk-note').fill('会员检索一致');
    await card.locator('button.approve').click();
    await pad.waitForFunction((r) => !document.querySelector('#apps .card[data-ref="' + r + '"]'), ref, { timeout: 5000 });
    const app = (await json('/api/admin/applications?status=approved', { headers: reviewer })).find((x) => x.ref === ref);
    assert.equal(app.licenseCheck.checkedBy, 'e2e', '核对人是用哪个管理员令牌批准的');
    // 3. 工作台：用联系邮箱领取令牌（验证码从发件箱读），令牌只显示一次；批准邮件里没有令牌
    const pw = await page('/provider.html');
    await pw.click('#claim-box summary'); await pw.fill('#cl-email', PE); await pw.click('#cl-send');
    await pw.waitForFunction(() => /验证码已经发出/.test(document.getElementById('cl-send-msg').textContent), null, { timeout: 5000 });
    const c2 = await code(PE, [c1.id]);
    await pw.fill('#cl-code', c2.code); await pw.click('#cl-go');
    await pw.waitForSelector('#cl-out:not([hidden])', { timeout: 5000 });
    const ptok = await pw.innerText('#cl-token');
    assert.ok(ptok.length >= 40, '应当显示新令牌');
    const pmails = await json('/api/admin/outbox?to=' + encodeURIComponent(PE), { headers: reviewer });
    assert.ok(pmails.some((m) => /已批准/.test(m.subject)), '应当有批准邮件'); assert.ok(pmails.every((m) => !m.body.includes(ptok)), '任何邮件里都没有令牌');
    await pw.click('#cl-use');
    await pw.waitForSelector('#listing', { timeout: 5000 });
    assert.match(await pw.innerText('#listing'), /名单上展示中/, '免费期：领取令牌后就展示');
    assert.match(await pw.innerText('#free-until'), /免费期到 \d{4}-\d{2}-\d{2}（批准日 \+ 30 天，日本时间）。之后的第一张账单从 \d{4}-\d{2}-\d{2} 起收费，(收到那个月底，按天折算|是整月)，在那天之前 14 天开出/, '工作台写着免费期到哪天、第一期从哪天起');
    {
      // 整月还是按天折算，要和第一期开始的那天是不是 1 日一致
      const ft = await pw.innerText('#free-until'), fs = /从 (\d{4}-\d{2}-(\d{2})) 起收费/.exec(ft);
      assert.equal(/按天折算/.test(ft), fs[2] !== '01', ft);
    }
    await pw.waitForFunction(() => /展示费账单/.test(document.getElementById('billing').innerText), null, { timeout: 5000 });
    assert.match(await pw.innerText('#billing'), /还没有账单。之后的第一张账单从 \d{4}-\d{2}-\d{2} 起收费/, '免费期的记录不是账单，不列出');
    assert.ok(pmails.some((m) => /已批准/.test(m.subject) && /批准后 30 天免费/.test(m.body) && /第一张账单是/.test(m.body) && !/参考编号/.test(m.body)), '批准邮件里写 30 天免费期和第一期，没有账单');
    // 4. 首页名单上已经有这家（不用先付款）
    const pid = app.providerId;
    assert.ok((await json('/api/providers?category=gyosei')).some((x) => x.id === pid), '领取令牌后就在名单上');
    // 5. 跑一轮展示费：刚批准时还在免费期里，第一期的账单要在免费期结束前 14 天才开（端到端用真实时钟，所以这里一般没有账单；开出了就在管理后台标记已付款）
    await json('/api/admin/billing/run', { method: 'POST', headers: reviewer });
    const next = (await json('/api/admin/invoices?status=issued', { headers: reviewer })).filter((i) => i.providerId === pid);
    if (next.length) {
      await pw.evaluate(() => loadInvoices()); await pw.waitForFunction(() => /待付款/.test(document.getElementById('billing').innerText), null, { timeout: 5000 });
      assert.match(await pw.innerText('#billing'), /ZN\d{4}-/);
      await pad.click('#tab-invoices');
      const icard = pad.locator('#invoices .card', { hasText: PNAME });
      await icard.waitFor({ timeout: 5000 }); await icard.locator('button.mark-paid').click();
      await pad.waitForFunction((n) => ![...document.querySelectorAll('#invoices .card')].some((c) => c.textContent.includes(n)), PNAME, { timeout: 5000 });
    }
    // 6. 用户（新设备）在首页看到这家：名单上方写着展示费；所属会和事务所地址
    const cu = await b.newContext({ viewport: { width: 390, height: 844 } }); const pu = await cu.newPage(); pu.on('pageerror', (e) => errs.push(e.message));
    await pu.goto(base + '/'); await pu.waitForSelector('#consent-ok', { timeout: 5000 }); await pu.click('#consent-ok'); await apiReady(pu);
    await pu.evaluate(() => { location.hash = '#providers'; }); await pu.selectOption('#pv-cat', 'zeirishi'); await pu.selectOption('#pv-cat', 'gyosei');
    const pcard = pu.locator('#pv-list .card', { hasText: '端到端中文行政书士事务所' });
    await pcard.waitFor({ timeout: 5000 });
    assert.equal(await pu.isVisible('#pv-fee'), true); assert.match(await pu.innerText('#pv-fee'), /支付固定的展示费；士业不按成交或咨询数付费；排列按入驻先后/);
    const ptext = await pcard.innerText();
    assert.match(ptext, /所属会：大阪府行政書士会/); assert.match(ptext, /事务所地址：大阪府大阪市中央区本町1-1-1/); assert.match(ptext, /登录番号 12345678/);
    assert.equal(await pcard.locator('b b').count(), 0, '名称里的标签不应当被当成 HTML');
    assert.ok(!ptext.includes('@'), '联系邮箱不公开');
    // 7. 用户发咨询
    await pcard.locator('input[type=checkbox]').check(); await pu.fill('#pv-msg', SUM); await pu.check('#pv-ok'); await pu.click('#pv-send');
    await pu.waitForFunction(() => document.getElementById('inq-list').innerText.includes('端到端中文行政书士事务所'), null, { timeout: 5000 });
    // 8. 跑一轮：联系邮箱收到新咨询通知，里面没有咨询内容
    const run = await json('/api/admin/billing/run', { method: 'POST', headers: reviewer });
    assert.equal(run.notices, 1, '跑一轮应当排一封新咨询通知：' + JSON.stringify(run));
    const note = (await json('/api/admin/outbox?to=' + encodeURIComponent(PE), { headers: reviewer })).filter((m) => m.kind === 'pnotice');
    assert.equal(note.length, 1); assert.match(note[0].subject, /有 1 条新咨询/); assert.match(note[0].body, /类别：行政书士/);
    const uacct = await pu.evaluate(() => JSON.parse(localStorage.getItem('zairyu-account')));
    for (const bad of [SUM, '经营管理', uacct.id]) assert.ok(!note[0].body.includes(bad), '通知邮件里不应当有：' + bad);
    // 9. 工作台回复
    await pw.evaluate(() => load()); await pw.waitForSelector('#list textarea', { timeout: 5000 });
    assert.match(await pw.innerText('#list'), /经营管理签证的更新/);
    await pw.locator('#list textarea').first().fill('可以办理。请准备决算书和纳税证明，报酬8万日元起。');
    await pw.locator('#list .card').first().locator('button', { hasText: '发送回复' }).click();
    await pw.waitForFunction(() => document.getElementById('list').innerText.includes('你的回复'), null, { timeout: 5000 });
    await pu.reload(); await apiReady(pu); await pu.evaluate(() => { location.hash = '#providers'; });
    await pu.waitForFunction(() => document.getElementById('inq-list').innerText.includes('报酬8万日元起'), null, { timeout: 5000 });
    // 10. 关掉新咨询通知
    await pw.reload(); await pw.fill('#tok', ptok); await pw.click('#go'); await pw.waitForSelector('#notify', { timeout: 5000 });
    assert.equal(await pw.isChecked('#notify'), true);
    await pw.uncheck('#notify'); await pw.waitForTimeout(400);
    assert.equal((await json('/api/provider/me', { headers: { authorization: 'Bearer ' + ptok } })).notify, false);
    await pw.screenshot({ path: '/tmp/e2e-provider-onboard.png', fullPage: true });
    // 11. 管理后台下架：工作台马上 401
    await pad.click('#tab-providers');
    const prow = pad.locator('#providers .card', { hasText: '端到端中文行政书士事务所' });
    await prow.waitFor({ timeout: 5000 }); await prow.locator('button.deactivate').click();
    await pad.waitForFunction(() => /已下架/.test(document.getElementById('providers').innerText), null, { timeout: 5000 });
    await pw.evaluate(() => load());
    await pw.waitForFunction(() => /令牌不对/.test(document.getElementById('list-msg').textContent), null, { timeout: 5000 });
    assert.ok(!(await json('/api/providers?category=gyosei')).some((x) => x.id === pid), '下架后不在名单上');
    await pad.screenshot({ path: '/tmp/e2e-admin.png', fullPage: true });
    await pad.close(); await pw.close(); await cu.close();
  });

  // 无障碍和手机布局：e2e/a11y.js 在浏览器里查（不加依赖）。每个页面、每种状态在手机（390×844）和电脑（1280×800）、浅色和深色下各查一遍，
  // 有问题就列出来（哪个元素、量到多少、要求多少）。截图放在 /tmp/e2e-a11y-*.png。
  await step('资料缺口和 AI 花费：管理后台“资料缺口”按天列出助手答“资料库暂无”的类别、提到的任务和次数，“AI 花费”按天、按模型列出用量和估算花费（e2e/run.js 先经 store 各记了一条；真的对话路径在 test/server-kbgap.test.js、test/phase0.test.js）；没有账号和对话内容', async () => {
    const c = await b.newContext({ viewport: { width: 390, height: 844 } });
    const x = await c.newPage(); x.on('pageerror', (e) => errs.push(e.message));
    await x.goto(base + '/admin.html');
    await x.fill('#adm-token', REVIEWER); await x.click('#adm-go'); await x.waitForSelector('#app:not([hidden])', { timeout: 5000 });
    await x.click('#tab-gaps');
    await x.waitForSelector('#gaps table.gaps tr[data-cat="A"]', { timeout: 5000 });
    assert.equal(await x.getAttribute('#tab-gaps', 'aria-pressed'), 'true');
    const cells = await x.locator('#gaps tr[data-cat="A"] td').allInnerTexts();
    assert.equal(cells[1], 'A 流程说明'); assert.equal(cells[2], '4-9'); assert.equal(cells[3], '1');
    assert.match(await x.innerText('#gap-msg'), /共 1 次/);
    const api = await json('/api/admin/kb-gaps', { headers: { authorization: 'Bearer ' + REVIEWER } });
    assert.deepEqual(Object.keys(api.rows[0]).sort(), ['category', 'day', 'n', 'nodes'], '只有日期、类别、任务编号和次数');
    assert.equal((await fetch(base + '/api/admin/kb-gaps')).status, 401);
    // AI 花费：按天、按模型的用量和估算花费（e2e/run.js 先经 store 记了一笔），上限设置；没有账号和对话内容
    await x.click('#tab-ai');
    await x.waitForSelector('#ai table.gaps td', { timeout: 5000 });
    assert.equal(await x.getAttribute('#tab-ai', 'aria-pressed'), 'true');
    assert.equal(await x.isHidden('#sec-gaps'), true);
    const ai = await x.locator('#ai table.gaps tr').nth(1).locator('td').allInnerTexts();
    assert.equal(ai[1], 'claude-sonnet-5-5'); assert.equal(ai[2], '1'); assert.equal(ai[7], '20000'); assert.equal(ai[8], '$0.01');
    assert.match(await x.innerText('#ai'), /每个账号每天 \$1\.00/);
    const aiApi = await json('/api/admin/ai-usage', { headers: { authorization: 'Bearer ' + REVIEWER } });
    assert.deepEqual(Object.keys(aiApi.rows[0]).sort(), ['cacheReadTokens', 'cacheWriteTokens', 'chats', 'costMicro', 'day', 'downgraded', 'inputTokens', 'model', 'outputTokens', 'requests', 'usd'], '没有账号和对话内容');
    assert.equal((await fetch(base + '/api/admin/ai-usage')).status, 401);
    await c.close();
  });

  await step('无障碍和手机布局：所有页面在手机和电脑、浅色和深色下都没有横向滚动；点按目标、字号、标签、对比度（WCAG AA）、标题顺序和对话框都合格', async () => {
    const { audit } = require('./a11y');
    // 工作台要有一条咨询（才有回复框）：用接口建一个账号发给 provA
    const terms = await json('/api/terms');
    const u = await json('/api/users', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ accept: terms.version }) });
    const uh = { authorization: 'Bearer ' + u.token, 'content-type': 'application/json' };
    const sent = await fetch(`${base}/api/users/${u.id}/inquiries`, { method: 'POST', headers: uh, body: JSON.stringify({ consent: true, category: 'gyosei', providerIds: [provA.id], summary: '想咨询在留期间更新。' }) });
    assert.equal(sent.status, 201, '建咨询');
    const problems = [];
    for (const [w, hgt, scheme] of [[390, 844, 'light'], [1280, 800, 'light'], [390, 844, 'dark'], [1280, 800, 'dark']]) {
      const mobile = w < 500, tag = scheme + '-' + w;
      const c = await b.newContext({ viewport: { width: w, height: hgt }, colorScheme: scheme });
      const x = await c.newPage(); x.on('pageerror', (e) => errs.push(e.message)); x.on('dialog', (d) => d.accept());
      await x.route('**/api/users/*/chat', (r) => r.request().method() !== 'POST' ? r.continue() : r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ text: '草稿准备好了，请核对。', category: null, toolCalls: [], draft: { category: 'gyosei', summary: '想咨询在留期间更新。', providerIds: [provA.id], providers: [{ id: provA.id, name: NAME_A }] } }) }));
      const check = async (name, shot) => {
        const r = await audit(x, { mobile });
        r.forEach((t) => problems.push(tag + ' ' + name + '：' + t));
        if (shot) await x.screenshot({ path: '/tmp/e2e-a11y-' + tag + '-' + name + '.png', fullPage: true });
      };
      await x.goto(base + '/'); await x.waitForSelector('#consent-ok', { timeout: 5000 });
      await check('consent', true);
      await x.click('#recover-open'); await check('consent-recover');
      await x.click('#consent-ok'); await apiReady(x);
      // 开始的四个问题：第一步和最后一步
      await x.waitForFunction(() => location.hash === '#start' && !!document.getElementById('st-0'), null, { timeout: 5000 });
      await x.check('#st-where-jp'); await check('start', true);
      await x.evaluate(() => { ZStart.draw(); for (let i = 0; i < 3; i++) document.getElementById('st-' + i).hidden = true; document.getElementById('st-3').hidden = false; });
      await check('start-4');
      await x.evaluate(() => { P.status = 'work'; P.entry = '2026-11-18'; P.addr = '2026-11-20'; P.trips = [['2026-01-02', '2026-01-10']]; P.lifeGoal = 'pr'; P.pr = true; P.arrive = '2019-04-01'; P.work = '2021-04-01'; P.setup = 'done'; save(); bind(); renderAll(); location.hash = '#route'; });
      await x.waitForFunction(() => VIEW && VIEW.done === 0 && document.querySelectorAll('.node').length > 5 && VIEW.goal.goal === 'pr', null, { timeout: 5000 });
      for (const v of ['route', 'goal', 'goal-compare', 'goal-undecided', 'ledger', 'exams', 'plans', 'city', 'docs', 'reminders', 'providers']) {
        await x.evaluate((h) => { location.hash = h; }, '#' + v.replace('-undecided', '').replace('-compare', ''));
        // 闯关页：第 6 关“遇到时看”展开
        if (v === 'route') { await check('route-folded', true); await x.evaluate(() => { document.querySelectorAll('.fold, details.stage').forEach((d) => { d.open = true; }); showDetail(true); document.getElementById('prof').open = true; document.querySelector('#detail details').open = true; document.getElementById('ys').open = true; document.querySelector('.stage.ref details').open = true; }); await x.waitForSelector('#em-addr', { timeout: 5000 }); await x.waitForFunction(() => document.querySelectorAll('#ys-list li').length > 0 && document.querySelectorAll('#gaps li').length > 0, null, { timeout: 5000 }); }
        if (v === 'goal') { await x.waitForSelector('#gl-body .gl-path', { timeout: 5000 }); await x.waitForFunction(() => document.querySelectorAll('#tl-list li').length >= 2, null, { timeout: 5000 }); }
        // 缴费记录：设置的三个问题、每一期、添加一期和补记（预览出来、有确认的勾）都打开
        if (v === 'ledger') { await x.waitForSelector('#lg-setup-card', { timeout: 5000 }); await x.click('#lg-add summary'); await x.click('#lg-bf summary'); await x.check('#lg-b-on-yes'); await x.click('[data-k="lg-b-preview"]'); await x.waitForSelector('#lg-b-ok', { timeout: 5000 }); await x.evaluate(() => { document.querySelectorAll('.lg-past').forEach((d) => { d.open = true; }); }); }
        // 并排比较（到永住的几条路）：展开全部
        if (v === 'goal-compare') { await x.waitForSelector('#gl-cmp-pr', { timeout: 5000 }); await x.click('#gl-cmp-pr'); await x.waitForSelector('#gl-body .cmp-opt', { timeout: 5000 }); await x.click('[data-k="cmp-pr-paths-more"]'); await x.waitForFunction(() => document.activeElement && document.activeElement.getAttribute('data-k') === 'cmp-pr-paths-more', null, { timeout: 5000 }); }
        // 还没想好：四个打算并排比较（展开全部）
        if (v === 'goal-undecided') { await x.evaluate(() => { P.lifeGoal = 'undecided'; P.pr = false; save(); }); await x.waitForSelector('#gl-cmp-goals .cmp-opt', { timeout: 8000 }); await x.click('[data-k="cmp-goals-more"]'); await x.waitForFunction(() => document.querySelectorAll('#gl-cmp-goals .cmp-opt .cmp-row').length >= 40, null, { timeout: 5000 }); }
        // 日语考试：一份计划（有时间线和“自己填或改日期”）、并排比较考试，所有收起的部分都展开
        if (v === 'exams') { await x.waitForSelector('#ex-plans', { timeout: 8000 }); if (!(await x.locator('#ex-plans li[data-plan]').count())) { await x.evaluate(() => LGH.api('POST', '/users/' + LGH.uid() + '/exam-plans', { examId: 'jlpt', sessionId: '2026-12' }).then(() => ZExams.load())); await x.waitForSelector('#ex-plans li[data-plan]', { timeout: 5000 }); } await x.click('[data-k="ex-cmp-exams"]'); await x.waitForSelector('#ex-body .cmp-opt', { timeout: 8000 }); await x.evaluate(() => { document.querySelectorAll('#ex-body details').forEach((d) => { d.open = true; }); }); }
        if (v === 'plans') await x.waitForFunction(() => document.querySelectorAll('#pl-list .card').length > 2, null, { timeout: 5000 });
        if (v === 'docs') { await x.evaluate(() => routeSheet()); }
        if (v === 'reminders') await x.waitForSelector('#ev-add', { timeout: 5000 });
        if (v === 'providers') { await x.selectOption('#pv-cat', 'gyosei'); await x.waitForFunction(() => document.querySelectorAll('#pv-list input[type=checkbox]').length > 0, null, { timeout: 5000 }); await x.locator('#pv-list input[type=checkbox]').first().check(); }
        await check(v, v === 'route' || v === 'providers');
      }
      await x.evaluate(() => openDrawer()); await x.fill('#ask-t', '帮我准备咨询'); await x.click('#ask-b');
      await x.waitForSelector('#chat .draft', { timeout: 5000 });
      await check('drawer', true);
      for (const pg of ['terms', 'privacy', 'provider-terms', 'provider-apply']) { await x.goto(base + '/' + pg + '.html'); await x.waitForLoadState('load'); await check(pg, pg === 'provider-apply'); }
      await x.goto(base + '/provider.html'); await x.click('#claim-box summary'); await check('provider-login');
      await x.fill('#tok', provA.token); await x.click('#go'); await x.waitForSelector('#list textarea', { timeout: 5000 });
      await check('provider', true);
      await x.goto(base + '/admin.html'); await check('admin-login');
      await x.fill('#adm-token', REVIEWER); await x.click('#adm-go'); await x.waitForSelector('#app:not([hidden])', { timeout: 5000 });
      await x.selectOption('#app-status', ''); await x.waitForSelector('#apps .card', { timeout: 5000 });
      await check('admin-apps', true);
      await x.click('#tab-providers'); await x.waitForSelector('#providers .card', { timeout: 5000 }); await check('admin-providers');
      await x.click('#tab-invoices'); await x.selectOption('#inv-status', ''); await x.waitForTimeout(300); await check('admin-invoices');
      await x.click('#tab-gaps'); await x.waitForSelector('#gaps table.gaps', { timeout: 5000 }); await check('admin-kb-gaps', true);
      await x.click('#tab-ai'); await x.waitForSelector('#ai table.gaps', { timeout: 5000 }); await check('admin-ai-usage', true);
      await c.close();
    }
    assert.deepEqual(problems, [], '无障碍和手机布局的问题：\n' + problems.join('\n'));
  });

  await step('手机的底部导航和首页：首页只展开进度和下一步；说明在下一步下面打开、能收起；“更多”能开能关；办完一件后回到顶上，网络慢时不打断正在做的事；宽度变了重排；助手记下的能直接打开', async () => {
    // 减少动态效果：不用平滑滚动，免得滚到一半就点下一处
    const c = await b.newContext({ viewport: { width: 360, height: 740 }, reducedMotion: 'reduce' }); const x = await c.newPage(); x.on('pageerror', (e) => errs.push(e.message));
    await x.goto(base + '/'); await x.waitForSelector('#consent-ok', { timeout: 5000 }); await x.click('#consent-ok'); await apiReady(x); await skipStart(x);
    await x.waitForSelector('#next button.act', { timeout: 5000 });
    const focus = () => x.evaluate(() => document.activeElement.id || document.activeElement.textContent.slice(0, 20)), y = () => x.evaluate(() => scrollY);
    // 首页：说明、任务、判断都收着；整页不超过两屏
    for (const q of ['#detail', '#stages', '#advice', '#gaps']) assert.equal(await x.isVisible(q) && await x.evaluate((s0) => !document.querySelector(s0).closest('details:not([open])'), q), false, q + ' 应当收着');
    assert.equal(await x.isVisible('#gap-start'), true, '没答过开始的问题时，提示不能跟着收起来');
    assert.ok(await x.evaluate(() => document.body.scrollHeight) < 740 * 2, '首页太长');
    // 底部导航固定在屏幕底，五格都点得到，“问助手”不挡别的格子
    await x.evaluate(() => scrollTo(0, 400));
    const hit = await x.evaluate(() => [...document.querySelectorAll('#nav>a,#nav-more,#fab')].map((e) => { const q = e.getBoundingClientRect(), t = document.elementFromPoint(q.left + q.width / 2, q.top + q.height / 2); return (e.contains(t) && q.bottom <= innerHeight) ? 'ok' : e.textContent; }));
    assert.deepEqual(hit, ['ok', 'ok', 'ok', 'ok', 'ok']);
    // 看怎么办 → 说明在“下一步”下面；收起后焦点回到“看怎么办”
    await x.evaluate(() => scrollTo(0, 0)); await x.click('#next button.act'); await x.waitForSelector('#detail h2', { timeout: 5000 });
    assert.ok(await x.evaluate(() => document.getElementById('detail').offsetTop < document.getElementById('gap-box').offsetTop), '说明在其他几块上面');
    await x.click('#detail-x'); assert.equal(await x.isVisible('#detail'), false); assert.equal(await focus(), '看怎么办');
    // 任务列表：点任务打开说明；收起后回到那个任务
    await x.click('#all > summary'); const k = await x.evaluate(() => [...document.querySelectorAll('details.stage[open] .node')].map((e) => e.getAttribute('data-k'))[0]);
    await x.click('[data-k="' + k + '"]'); assert.equal(await x.isVisible('#detail'), true); await x.click('#detail-x');
    assert.equal(await x.evaluate(() => document.activeElement.getAttribute('data-k')), k);
    // 关卡点开后，重画也不收回去
    await x.click('[data-k="stage-4"]'); await x.evaluate(() => renderRoute()); assert.equal(await x.evaluate(() => document.querySelector('[data-k="stage-4"]').parentNode.open), true);
    // “更多”：打开时焦点进去，Esc 收起并回到按钮；点外面只收起、不点到下面的东西；选一页后收起并标出来
    await x.click('#nav-more'); assert.equal(await x.getAttribute('#nav-more', 'aria-expanded'), 'true'); assert.equal(await focus(), '目标');
    await x.keyboard.press('Escape'); assert.equal(await x.isVisible('#nav-sub'), false); assert.equal(await focus(), 'nav-more');
    await x.evaluate(() => scrollTo(0, 0)); await x.click('#nav-more'); const bt = await x.locator('#next button.act').boundingBox();
    await x.mouse.click(bt.x + 10, 5); assert.equal(await x.isVisible('#nav-sub'), false); assert.equal(await x.isVisible('#detail'), false);
    await x.click('#nav-more'); await x.click('#nav-sub a[href="#goal"]'); await x.waitForFunction(() => location.hash === '#goal', null, { timeout: 5000 });
    assert.equal(await x.isVisible('#nav-sub'), false); await x.waitForFunction(() => document.getElementById('nav-more').classList.contains('cur'), null, { timeout: 5000 });
    // 我的情况和账号：直接打开并滚过去；再点“闯关”回到顶上
    await x.click('#nav-more'); await x.click('#nav-sub a[href="#me"]'); await x.waitForFunction(() => document.getElementById('prof').open && scrollY > 100, null, { timeout: 5000 });
    assert.equal(await x.isVisible('#f-status'), true); await x.click('#nav a[href="#route"]'); await x.waitForFunction(() => scrollY === 0, null, { timeout: 5000 });
    // 办完一件：说明收起，回到顶上，显示新的下一步
    await x.evaluate(() => { P.status = 'work'; P.entry = P.addr = VIEW.today; save(); bind(); }); await x.waitForFunction(() => VIEW.next === '1-1', null, { timeout: 5000 });
    await x.click('#next button.act'); await x.click('#detail [data-k="done-toggle"]'); await x.waitForFunction(() => VIEW.done === 1 && !document.getElementById('v-route').classList.contains('picked'), null, { timeout: 5000 });
    assert.equal(await y(), 0); assert.doesNotMatch(await x.innerText('#next h2'), /住民登记/);
    // 办完 → 取消 → 再办完：取消后留在这一件上；再办完照样收起、回到顶上，焦点在“看怎么办”（重画也不掉），不会悄悄换成另一件的说明
    await x.evaluate(() => openNode('1-1')); await x.waitForFunction(() => document.activeElement.textContent === '住民登记', null, { timeout: 5000 });
    await x.click('#detail [data-k="done-toggle"]'); await x.waitForFunction(() => VIEW.done === 0, null, { timeout: 5000 }); await x.waitForTimeout(100);
    assert.equal(await x.innerText('#detail h2'), '住民登记'); assert.match(await x.innerText('#detail [data-k="done-toggle"]'), /办完了/);
    await x.click('#detail [data-k="done-toggle"]'); await x.waitForFunction(() => VIEW.done === 1 && !document.getElementById('v-route').classList.contains('picked'), null, { timeout: 5000 });
    assert.equal(await y(), 0); await x.evaluate(() => renderRoute()); assert.equal(await focus(), '看怎么办');
    // 横过来再转回去：点开过的照旧开着，菜单收起；任务说明在页面里的位置跟着看到的顺序走（Tab、读屏）
    const inDom = () => x.evaluate(() => document.getElementById('detail').previousElementSibling.id || document.getElementById('detail').previousElementSibling.firstElementChild.id);
    assert.equal(await inDom(), 'next');
    await x.click('#nav-more');
    await x.setViewportSize({ width: 1000, height: 740 }); await x.waitForFunction(() => document.getElementById('gap-box').querySelector('details').open && !document.querySelector('details.stage'), null, { timeout: 5000 });
    assert.equal(await inDom(), 'all');
    assert.equal(await x.isVisible('#detail'), true); assert.equal(await x.isVisible('#nav-more'), false); assert.equal(await x.isVisible('#nav a[href="#goal"]'), true);
    await x.setViewportSize({ width: 360, height: 740 }); await x.waitForFunction(() => document.querySelector('details.stage'), null, { timeout: 5000 });
    assert.deepEqual(await x.evaluate(() => [...document.querySelectorAll('.fold')].map((d) => d.open)), [false, false, true], '只有自己点开过的“全部任务”还开着');
    assert.equal(await x.isVisible('#nav-sub'), false); assert.equal(await inDom(), 'next');
    // 菜单打开时：点“问助手”一次就打开；Tab 走出底部导航就收起
    await x.click('#nav-more'); await x.click('#fab'); assert.equal(await x.isVisible('#ask-t'), true); assert.equal(await x.isVisible('#nav-sub'), false); await x.click('#d-close');
    await x.click('#nav-more'); for (let n = 0; n < 12 && await x.evaluate(() => document.getElementById('nav').contains(document.activeElement)); n++) await x.keyboard.press('Tab');
    await x.waitForFunction(() => !document.getElementById('nav').classList.contains('more'), null, { timeout: 5000 }); assert.notEqual(await focus(), 'nav-more', '不把焦点抢回来');
    // 已经在“我的情况和账号”时往回滚，再点一次：还是到那一块，不是回到顶上
    const me = async () => { await x.click('#nav-more'); await x.click('#nav-sub a[href="#me"]'); await x.waitForFunction(() => Math.abs(document.getElementById('prof').getBoundingClientRect().top) < 60, null, { timeout: 5000 }); };
    await me(); await x.evaluate(() => { scrollTo(0, 0); document.getElementById('prof').open = false; }); await me(); assert.equal(await x.isVisible('#f-status'), true);
    // 收起说明以后，助手以为用户在看的是首页上的下一步，不是收起的那一件
    await x.click('#nav a[href="#route"]'); await x.waitForFunction(() => location.hash === '#route' && scrollY === 0, null, { timeout: 5000 });
    await x.evaluate(() => { openNode('4-1'); }); await x.waitForFunction(() => /在留期/.test(document.querySelector('#detail h2').textContent) && document.activeElement.tagName === 'H2', null, { timeout: 5000 });
    await x.click('#detail-x'); assert.equal(await x.evaluate(() => SEL === VIEW.next && document.getElementById('d-ctx').textContent.includes(nodeOf(VIEW.next).t)), true);
    // 网络慢：点“办完了”之后已经在和助手说话、或在看别的任务，存上时不抢焦点、不滚、不收起正在看的
    let slow = 0; await x.route('**/state', async (r) => { if (slow) await new Promise((k) => setTimeout(k, slow)); await r.continue(); });
    const done = async () => { slow = 0; await x.click('#nav a[href="#route"]'); await x.evaluate(() => scrollTo(0, 0)); await x.click('#next button.act'); slow = 900; const n = await x.evaluate(() => VIEW.done); await x.click('#detail [data-k="done-toggle"]'); return () => x.waitForFunction((k) => VIEW.done === k + 1, n, { timeout: 5000 }); };
    let saved = await done(); await x.click('#fab'); await x.keyboard.type('ab'); await saved(); await x.waitForTimeout(100); await x.keyboard.type('cd');
    assert.equal(await x.inputValue('#ask-t'), 'abcd'); await x.fill('#ask-t', ''); await x.click('#d-close'); assert.equal(await x.isVisible('#detail'), false, '办完的那件的说明收起了');
    saved = await done(); await x.evaluate(() => openNode('4-1')); await saved(); await x.waitForTimeout(100);
    assert.match(await x.innerText('#detail h2'), /在留期/); assert.equal(await x.isVisible('#detail'), true);
    saved = await done(); await x.click('#nav a[href="#reminders"]'); await saved(); await x.waitForTimeout(100); slow = 0;
    await x.click('#nav a[href="#route"]'); assert.equal(await x.isVisible('#detail'), false, '回到首页时不会开着下一件的说明');
    // 助手标了完成：“刚记下的”直接打开那个任务，能取消
    await x.route('**/chat', (r) => r.fulfill({ json: { text: '记下了', category: 'A', toolCalls: [{ name: 'mark_done', ok: true, id: '1-1' }, { name: 'update_profile', ok: true }], pending: [] } }));
    await x.click('#fab'); await x.fill('#ask-t', '办完了'); await x.keyboard.press('Enter'); await x.click('.msg-act a:has-text("任务进度“住民登记”")');
    await x.waitForFunction(() => document.activeElement.textContent === '住民登记', null, { timeout: 5000 }); assert.equal(await x.innerText('#detail [data-k="done-toggle"]'), '取消完成');
    await x.click('#fab'); await x.click('.msg-act a:has-text("我的情况")'); await x.waitForFunction(() => document.getElementById('prof').open && Math.abs(document.getElementById('prof').getBoundingClientRect().top) < 60, null, { timeout: 5000 });
    await c.close();
  });

  await step('只用键盘：同意对话框里焦点出不去、看得见；建账号、看任务、标记办完、问助手、发咨询都能只用键盘做完；读屏能听到异步的结果', async () => {
    const { tabWalk } = require('./a11y');
    const c = await b.newContext({ viewport: { width: 1280, height: 800 } });
    const x = await c.newPage(); x.on('pageerror', (e) => errs.push(e.message));
    await x.route('**/api/users/*/chat', (r) => r.request().method() !== 'POST' ? r.continue() : r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ text: '住民登记带在留卡和护照去区役所。', category: 'A', toolCalls: [], draft: null }) }));
    const focused = () => x.evaluate(() => { const e = document.activeElement; return e ? (e.id || e.getAttribute('data-k') || e.tagName.toLowerCase()) : null; });
    // 按 Tab 直到焦点落到 sel 上（最多按 max 次）
    const tabTo = async (sel, max) => {
      for (let i = 0; i < (max || 150); i++) { if (await x.evaluate((q) => !!document.activeElement && document.activeElement.matches(q), sel)) return; await x.keyboard.press('Tab'); }
      throw new Error('按 Tab 到不了 ' + sel + '，焦点停在 ' + (await focused()));
    };
    await x.goto(base + '/'); await x.waitForSelector('#consent-ok', { timeout: 5000 });
    // 对话框：一打开焦点就在里面，背后的页面 inert，有名字和说明
    assert.equal(await focused(), 'consent-ok', '焦点应当在“同意并开始”上');
    const dlg = await x.evaluate(() => { const d = document.getElementById('consent'); return { modal: d.getAttribute('aria-modal'), name: document.getElementById(d.getAttribute('aria-labelledby')).textContent, desc: !!document.getElementById(d.getAttribute('aria-describedby')), inert: ['main', 'header', '#fab', '#drawer'].every((q) => document.querySelector(q).inert) }; });
    assert.deepEqual(dlg, { modal: 'true', name: '开始之前', desc: true, inert: true });
    await x.click('#recover-open'); // 找回的表单展开后对话框里能拿到焦点的东西更多
    for (const shift of [false, true]) {
      const wk = await tabWalk(x, 14, { shift });
      assert.ok(wk.seen.every((e) => e && e.dialog === 'consent'), (shift ? 'Shift+Tab' : 'Tab') + ' 不应当离开对话框：' + JSON.stringify(wk.seen));
      assert.deepEqual(wk.noRing, [], '每个拿到焦点的元素都要有看得见的焦点框');
    }
    await tabTo('#consent-ok'); await x.keyboard.press('Enter'); await apiReady(x);
    assert.equal(await x.evaluate(() => document.querySelector('main').inert), false, '同意之后页面恢复可用');
    // 同意之后先到“开始的四个问题”：只用键盘点“全部跳过”，回到闯关页
    await x.waitForFunction(() => location.hash === '#start' && !!document.getElementById('st-skipall'), null, { timeout: 5000 });
    await tabTo('#st-skipall'); await x.keyboard.press('Enter');
    await x.waitForFunction(() => location.hash === '#route', null, { timeout: 5000 });
    const acc = await x.evaluate(() => JSON.parse(localStorage.getItem('zairyu-account')));
    const ah = { authorization: 'Bearer ' + acc.token };
    // 页面上 Tab 走一遍：焦点框都看得见
    await x.evaluate(() => document.activeElement && document.activeElement.blur());
    const walk = await tabWalk(x, 30);
    assert.deepEqual(walk.noRing, [], '焦点框看不见：' + walk.noRing.join('、'));
    // “看怎么办”：焦点移到任务详情的标题；“办完了”之后焦点还在详情里的按钮上，服务器上记下了
    await tabTo('#next button.act'); await x.keyboard.press('Enter');
    assert.equal(await x.evaluate(() => document.activeElement === document.querySelector('#detail h2')), true, '焦点应当移到任务详情的标题');
    await x.evaluate(() => renderRoute()); assert.equal(await focused(), 'detail-h', '正好这时重画，焦点也留在标题上');
    const nextId = await x.evaluate(() => VIEW.next);
    await tabTo('[data-k="done-toggle"]'); await x.keyboard.press('Enter');
    await x.waitForFunction((id) => DONE[id] && !document.querySelector('#sync-state:not([hidden])'), nextId, { timeout: 5000 });
    await x.waitForTimeout(800);
    assert.ok((await json(`/api/users/${acc.id}`, { headers: ah })).done[nextId], '办完的任务存到了服务器');
    assert.notEqual(await focused(), 'body', '重画之后焦点不应当掉到页面开头');
    // 关卡里的任务按钮：Enter 之后焦点还在同一个按钮上
    await tabTo('.node.todo'); const k = await focused(); await x.keyboard.press('Enter');
    assert.equal(await focused(), k, '选任务之后焦点留在原来的按钮上');
    // 助手：Enter 打开，输入后按 Enter 发送，回答进 role="log" 的对话区；Esc 收起，焦点回到“问助手”
    await tabTo('#fab'); await x.keyboard.press('Enter');
    assert.equal(await focused(), 'ask-t');
    await x.keyboard.type('住民登记要带什么？'); await x.keyboard.press('Enter');
    await x.waitForFunction(() => /区役所/.test(document.getElementById('chat').textContent), null, { timeout: 5000 });
    assert.equal(await x.getAttribute('#chat', 'role'), 'log');
    await x.keyboard.press('Escape');
    assert.equal(await x.isVisible('#drawer'), false); assert.equal(await focused(), 'fab', '收起后焦点回到“问助手”');
    // 发咨询：导航 → 类别（方向键）→ 勾选服务商（空格）→ 写内容 → 勾同意 → 提交
    await tabTo('#nav a[href="#providers"]'); await x.keyboard.press('Enter');
    await tabTo('#pv-cat');
    for (let i = 0; i < 10 && (await x.inputValue('#pv-cat')) !== 'gyosei'; i++) await x.keyboard.press('ArrowDown');
    assert.equal(await x.inputValue('#pv-cat'), 'gyosei', '方向键能换类别');
    await x.waitForFunction(() => document.querySelectorAll('#pv-list input[type=checkbox]').length > 0, null, { timeout: 5000 });
    await tabTo('#pv-list input[type=checkbox]'); await x.keyboard.press('Space');
    await tabTo('#pv-msg'); await x.keyboard.type('想咨询在留期间更新，用键盘发的。');
    await tabTo('#pv-ok'); await x.keyboard.press('Space');
    await tabTo('#pv-send'); await x.keyboard.press('Enter');
    await x.waitForFunction(() => /已发出/.test(document.getElementById('toast').textContent), null, { timeout: 5000 });
    assert.equal((await json(`/api/users/${acc.id}/inquiries`, { headers: ah })).length, 1, '咨询发出去了');
    // 异步的结果读屏听得到：保存状态、提示、咨询表的说明、助手的说明都在 role="status" 或 aria-live 的区域里
    const live = await x.evaluate(() => ['sync-state', 'toast', 'sr-status', 'pv-note', 'dv-note', 'ask-state', 'chat'].filter((id) => { const e = document.getElementById(id); return !(e && (e.getAttribute('role') === 'status' || e.getAttribute('role') === 'log' || e.getAttribute('aria-live'))); }));
    assert.deepEqual(live, [], '这些区域应当是 live region');
    await c.close();
  });

  // 页面大小和可交互的时间：在本机量（模拟慢 4G：延迟 150ms、下行 1.6Mbps），打出来看；预算卡住明显的退步。
  // 首页的“可交互”算到读完账号和路线（window.ZAIRYU_API），别的页面算到 load。
  await step('页面大小和可交互时间：首页在慢 4G 下 6 秒内可用；压缩后首页合计不超过 100KB、其余页面不超过 20KB；<head> 里没有挡住首次绘制的脚本', async () => {
    const rows = [];
    for (const [path, budget] of [['/', 100], ['/terms.html', 20], ['/privacy.html', 20], ['/provider-terms.html', 20], ['/provider-apply.html', 20], ['/provider.html', 20], ['/admin.html', 20]]) {
      const c = await b.newContext({ viewport: { width: 390, height: 844 } }); const x = await c.newPage(); x.on('pageerror', (e) => errs.push(e.message));
      const cdp = await c.newCDPSession(x); await cdp.send('Network.enable');
      await cdp.send('Network.emulateNetworkConditions', { offline: false, latency: 150, downloadThroughput: 1.6e6 / 8, uploadThroughput: 750e3 / 8 });
      const t0 = Date.now();
      await x.goto(base + path);
      if (path === '/') { await x.waitForSelector('#consent-ok', { timeout: 15000 }); await x.click('#consent-ok'); await x.waitForFunction(() => window.ZAIRYU_API === true, null, { timeout: 20000 }); } else await x.waitForLoadState('load');
      // 等两帧再量：静态页面的首次绘制可能在 load 之后才记下
      const m = await x.evaluate(async () => {
        await new Promise((ok) => requestAnimationFrame(() => requestAnimationFrame(ok)));
        const fcp = await new Promise((ok) => { const t = setTimeout(() => ok(null), 1000); new PerformanceObserver((l) => { const e = l.getEntriesByName('first-contentful-paint')[0]; if (e) { clearTimeout(t); ok(e); } }).observe({ type: 'paint', buffered: true }); });
        const n = performance.getEntriesByType('navigation')[0], all = [n].concat(performance.getEntriesByType('resource'));
        const head = [...document.head.querySelectorAll('script')].filter((s) => !s.defer && !s.async && s.type !== 'module').length;
        return { files: all.length, kb: Math.round(all.reduce((a, r) => a + (r.encodedBodySize || 0), 0) / 1024), rawKb: Math.round(all.reduce((a, r) => a + (r.decodedBodySize || 0), 0) / 1024), fcp: fcp ? Math.round(fcp.startTime) : null, dcl: Math.round(n.domContentLoadedEventEnd), head, css: document.querySelectorAll('link[rel=stylesheet]').length };
      });
      m.ready = Date.now() - t0; rows.push(path + '：' + m.files + ' 个请求，压缩后 ' + m.kb + 'KB（原文 ' + m.rawKb + 'KB），首次绘制 ' + (m.fcp == null ? '没有记下' : m.fcp + 'ms') + '，DOMContentLoaded ' + m.dcl + 'ms，可交互 ' + m.ready + 'ms');
      assert.ok(m.kb <= budget, path + ' 压缩后 ' + m.kb + 'KB，超过 ' + budget + 'KB');
      assert.equal(m.head, 0, path + ' 的 <head> 里有同步脚本'); assert.ok(m.css <= 1, path + ' 不应当有多个样式表');
      if (path === '/') assert.ok(m.ready < 6000, '首页在慢 4G 下 ' + m.ready + 'ms 才可用');
      await c.close();
    }
    // 打开时才加载的脚本（不算进首页）：日语考试页压缩后不超过 8KB，每年的税务不超过 3KB
    for (const [f, kb] of [['/exams.js', 8], ['/tax.js', 3]]) { const r = await fetch(base + f, { headers: { 'accept-encoding': 'gzip' } }); const n = require('node:zlib').gzipSync(Buffer.from(await r.arrayBuffer())).length; rows.push(f + '（点开才加载）：压缩后约 ' + (n / 1024).toFixed(1) + 'KB'); assert.ok(n <= kb * 1024, f + ' 压缩后 ' + n + ' 字节，超过 ' + kb + 'KB'); }
    console.log('  ' + rows.join('\n  '));
  });

  await step('每个页面都能打开、样式和脚本都加载了，没有违反内容安全策略（CSP）', async () => {
    const pc = await b.newContext({ viewport: { width: 390, height: 844 } });
    for (const [path, ready] of [['/', '#consent-ok'], ['/terms.html', 'main'], ['/privacy.html', 'main'], ['/provider-terms.html', 'main'], ['/provider-apply.html', 'main'], ['/provider.html', 'main'], ['/admin.html', 'main']]) {
      const x = await pc.newPage(); x.on('pageerror', (e) => errs.push(e.message));
      const r = await x.goto(base + path); assert.equal(r.status(), 200, path);
      assert.match(r.headers()['content-security-policy'] || '', /script-src 'self'/, path);
      await x.waitForSelector(ready, { timeout: 5000 });
      // 样式表生效了（不是浏览器默认的白底、8px 外边距）
      const look = await x.evaluate(() => ({ margin: getComputedStyle(document.body).margin, sheets: document.styleSheets.length }));
      assert.ok(look.sheets >= 1 && look.margin !== '8px', path + ' 的样式没有加载：' + JSON.stringify(look));
      await x.close();
    }
    // 检查本身管用：往页面里塞一段内联脚本，CSP 会拦下来，这里要能看到
    const x = await pc.newPage(); await x.goto(base + '/terms.html');
    const before = cspErrs.length;
    const ran = await x.evaluate(() => { const sc = document.createElement('script'); sc.textContent = 'window.__inline = 1'; document.body.appendChild(sc); return window.__inline === 1; });
    await x.waitForTimeout(300);
    assert.equal(ran, false, '内联脚本应当被 CSP 拦下'); assert.ok(cspErrs.length > before, '应当收到 CSP 的报错');
    cspErrs.splice(before);
    await pc.close();
    assert.deepEqual(cspErrs, [], '页面不应当违反 CSP');
  });
  await step('页面没有脚本错误', async () => { assert.deepEqual(errs, [], '页面不应有脚本错误'); });
  await b.close();
  if (failed.length) { console.error('端到端失败 ' + failed.length + ' 步：\n- ' + failed.join('\n- ')); process.exit(1); }
  console.log('端到端通过' + (plan ? '，下一步任务：' + plan.next.id + ' ' + plan.next.title : ''));
})().catch((e) => { console.error('端到端失败：', e.message); process.exit(1); });
