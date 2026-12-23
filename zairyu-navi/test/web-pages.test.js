// 服务商入驻的三个新页面：存在、不用 innerHTML、条款带版本号和【 】、除了“禁止事项”那一条没有保证类用语。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { hasClaims } = require('../src/validate');
const { PROVIDER_TERMS_VERSION } = require('../src/server');

// HTML 连同它引用的本站脚本（CSP 要求脚本放在单独的文件里）
const web = (f) => require('./web-source').pageSource(f);
// 样式表里的 width:100% 不是文字，检查用语之前去掉
const noStyle = (h) => h.replace(/<style>[\s\S]*?<\/style>/g, '');
const PAGES = ['provider-apply.html', 'admin.html', 'provider-terms.html'];

test('新的三个页面都存在；所有页面里都没有 innerHTML', () => {
  for (const f of PAGES) assert.ok(fs.existsSync(path.join(__dirname, '..', 'web', f)), f);
  for (const f of fs.readdirSync(path.join(__dirname, '..', 'web')).filter((x) => x.endsWith('.html'))) assert.ok(!/innerHTML|outerHTML|insertAdjacentHTML|document\.write/.test(web(f)), f + ' 里不应当拼 HTML');
});

test('条款页带当前版本号和【 】；条款页和申请页里，除了“禁止事项”那一条，没有保证类用语', () => {
  const terms = web('provider-terms.html');
  assert.ok(terms.includes(PROVIDER_TERMS_VERSION), '版本号和 PROVIDER_TERMS_VERSION 一致');
  assert.ok(terms.includes('【'), '空着的地方用【 】');
  assert.match(terms, /不按咨询数、成交数或报酬的比例收取/); assert.match(terms, /士业不向运营者支付任何介绍费或成交报酬/);
  const ban = /<section id="t5">[\s\S]*?<\/section>/.exec(terms);
  assert.ok(ban && /禁止事项/.test(ban[0]), '禁止事项单独一节');
  assert.ok(hasClaims(ban[0]), '禁止事项里列出了这些用语');
  const rest = noStyle(terms).replace(ban[0], '');
  for (const line of rest.split('\n')) assert.ok(!hasClaims(line), '条款里禁止事项以外不应当有：' + line.trim().slice(0, 60));
  for (const line of noStyle(web('provider-apply.html')).split('\n')) assert.ok(!hasClaims(line), '申请页里不应当有：' + line.trim().slice(0, 60));
});

test('首页的服务商名单：上方写明展示费；显示所属会和事务所地址；有申请入驻的链接；工作台有领取令牌', () => {
  const idx = web('index.html');
  assert.match(idx, /以下服务商向在留导航支付固定的展示费；士业不按成交或咨询数付费；排列按入驻先后/);
  assert.match(idx, /所属会："\+p\.licenseBody/); assert.match(idx, /事务所地址："\+p\.address/);
  assert.match(idx, /href="\/provider-apply\.html"/);
  const pv = web('provider.html');
  assert.match(pv, /用联系邮箱领取/); assert.match(pv, /只显示这一次/);
  assert.ok(!/localStorage|sessionStorage/.test(pv), '工作台不把令牌存进浏览器');
  const adm = web('admin.html');
  assert.ok(!/localStorage|sessionStorage/.test(adm), '管理员令牌只放在内存里');
  assert.match(adm, /noindex/);
  assert.ok(!idx.includes('/admin.html'), '首页不链接管理后台');
});

test('文书准备的页面：导航默认藏着（服务器打开才显示）；写明不是申请书；不拼 HTML；报酬说明；服务商确认要勾声明', () => {
  const idx = web('index.html'), fm = fs.readFileSync(path.join(__dirname, '..', 'web', 'forms.js'), 'utf8');
  assert.match(idx, /<a href="#forms" id="nav-forms" hidden>文书准备<\/a>/);
  assert.match(idx, /<script src="\/forms\.js"><\/script>\s*<script src="\/index\.js"><\/script>/, 'forms.js 在 index.js 之前');
  assert.match(idx, /role="note" id="fm-label">这是你的基础资料整理，不是可以直接递交的申请书；正式文书由行政书士确认和制作。/);
  assert.match(idx, /行政书士的报酬由你和行政书士直接约定，平台不按件收费/);
  assert.ok(!/innerHTML|outerHTML|insertAdjacentHTML|document\.write|style=/.test(fm), 'forms.js 不拼 HTML、不写内联样式');
  assert.match(fm, /官方文书只帮你整理资料和写备选稿，由行政书士确认和制作/);
  assert.match(fm, /基础资料表-/);
  assert.match(web('index.html'), /D:"需要行政书士确认"/);
  const pv = web('provider.html');
  assert.match(pv, /attest:true/); assert.match(pv, /以这个为底稿/);
});

test('多方案比较的页面（web/compare.js）：只画服务器给的结果，不含规则、不拼 HTML；页面上不再有“最适合”，比较的字符串没有推荐、排名的说法', () => {
  const { assertNoRank } = require('./no-judgment');
  const cmp = fs.readFileSync(path.join(__dirname, '..', 'web', 'compare.js'), 'utf8');
  assert.ok(!/innerHTML|outerHTML|insertAdjacentHTML|document\.write|style=|setAttribute\(\s*["']style/.test(cmp), 'compare.js 不拼 HTML、不写内联样式属性');
  assert.doesNotMatch(cmp, /hspPoints|prCheck|pathsPR|\b[0-6]-\d{1,2}\b/, '不含规则和节点编号');
  for (const s of cmp.match(/"[^"\n]*[一-鿿][^"\n]*"/g) || []) assertNoRank(s, 'web/compare.js');
  for (const f of fs.readdirSync(path.join(__dirname, '..', 'web')).filter((x) => /\.(js|html)$/.test(x))) assert.doesNotMatch(fs.readFileSync(path.join(__dirname, '..', 'web', f), 'utf8'), /最适合/, f + ' 里不应当再有“最适合”');
  const idx = web('index.html'), js = fs.readFileSync(path.join(__dirname, '..', 'web', 'index.js'), 'utf8');
  assert.doesNotMatch(idx, /<script src="\/compare\.js"/, 'compare.js 点了才加载，不在首页的 script 里');
  assert.match(js, /addJs\("\/compare\.js"/);
  assert.match(js, /l\.href="\/compare\.css"/, '比较的样式也是点了才加载'); assert.doesNotMatch(fs.readFileSync(path.join(__dirname, '..', 'web', 'index.html'), 'utf8'), /compare\.(css|js)/); assert.match(js, /"\/compare\/"\+kind/);
  assert.match(idx, /id="f-prio"/, '“我的情况”里能选你最看重什么');
});

test('日语考试的页面（web/exams.js）：点开才加载；只画服务器给的资料和自测，不拼 HTML；没有推荐、排名、通过率的说法；不记受验番号；资料日期标待核实；服务商链接写明含推广', () => {
  const { assertNoRank } = require('./no-judgment');
  const ex = fs.readFileSync(path.join(__dirname, '..', 'web', 'exams.js'), 'utf8');
  const idx = fs.readFileSync(path.join(__dirname, '..', 'web', 'index.html'), 'utf8'), js = fs.readFileSync(path.join(__dirname, '..', 'web', 'index.js'), 'utf8');
  assert.ok(!/innerHTML|outerHTML|insertAdjacentHTML|document\.write|style=|setAttribute\(\s*["']style/.test(ex), 'exams.js 不拼 HTML、不写内联样式');
  assert.doesNotMatch(idx, /exams\.js/, '不在首页的 script 里'); assert.match(js, /addJs\("\/exams\.js"/);
  assert.match(idx, /<div class="view" id="v-exams">/); assert.doesNotMatch(idx, /<nav[^>]*>[\s\S]*href="#exams"[\s\S]*<\/nav>/, '不占导航');
  for (const s of ex.match(/"[^"\n]*[一-鿿][^"\n]*"/g) || []) assertNoRank(s, 'web/exams.js');
  assert.doesNotMatch(ex, /hspPoints|levelToProfile|\/\^\\d\{7/, '不含规则（积分、换算、号码检查都在服务器）');
  assert.match(ex, /备注（不要写受验番号、准考证号）/);
  assert.match(ex, /待核实＝我们还没对照官网核对，请以官网为准/);
  assert.match(ex, /我核对过官网，记为我填的/); assert.match(ex, /请先打开官网/);
  assert.match(ex, /自测/); assert.match(ex, /不保证考试结果/);
  assert.match(ex, /找“日语学习”类服务商（含推广）/); assert.match(ex, /#providers\?cat=jplang/);
  assert.ok(ex.indexOf('免费的学习资源') < ex.indexOf('找“日语学习”类服务商'), '服务商链接在免费资源下面');
  assert.match(ex, /用这个结果更新我记录的日语水平/); assert.match(ex, /allowDowngrade:true/, '比原来低的先问再改');
  // “我的情况”那一栏里没有日语水平：不能叫用户去那里改，要指向真的地方（目标页的永住体检、选方案的积分规划），并给链接
  assert.doesNotMatch(ex, /在“我的情况”里改|“我的情况”里的日语水平|“我的情况”里记的日语水平/);
  assert.doesNotMatch(idx.slice(idx.indexOf('<details id="prof">'), idx.indexOf('</details>', idx.indexOf('<details id="prof">'))), /日语|JLPT/, '前提：我的情况里确实没有日语一栏');
  assert.match(idx, /<label for="p-jp">日语水平/); assert.match(ex, /“目标”页的永住体检/); assert.match(ex, /\.href="#goal"/); assert.match(ex, /\.href="#plans"/);
  // 保存、删除后焦点放回的标题要能拿到焦点
  assert.match(ex, /function sec\(id,title\)\{[^\n]*h\.tabIndex=-1/);
  // 新建计划：默认选下一个还没考的场次，考过的标“（已过）”
  assert.doesNotMatch(ex, /sessions\[e\.sessions\.length-1\]/); assert.match(ex, /（已过）/);
  // 没有进提醒的日期时说清楚
  assert.match(ex, /提醒里不会出现/);
  // “用一句话告诉助手”：例句只放进提示文字，不填进输入框（不替用户说“合格了”）
  for (const f of ['exams.js', 'start.js']) assert.doesNotMatch(fs.readFileSync(path.join(__dirname, '..', 'web', f), 'utf8'), /\$\("ask-t"\);if\(t&&!t\.value\)t\.value=/, f);
  assert.match(js, /function askExample\(ex\)\{[^\n]*t\.placeholder=/);
});

test('每年的税务的说明（web/tax.js）：用到时才加载；文字由服务器给，不拼 HTML；不对用户下“要申告／不用申告”的结论', () => {
  const read = (f) => fs.readFileSync(path.join(__dirname, '..', 'web', f), 'utf8'), tx = read('tax.js');
  assert.ok(!/innerHTML|outerHTML|insertAdjacentHTML|document\.write|style=|setAttribute\(\s*["']style/.test(tx), 'tax.js 不拼 HTML、不写内联样式');
  assert.doesNotMatch(read('index.html'), /tax\.js/, '不在首页的 script 里'); assert.match(read('index.js'), /addJs\("\/tax\.js"/);
  assert.match(tx, /不是对你个人的判断/); assert.doesNotMatch(tx, /你(必须|需要|应该|不用|不需要|不必)(确定)?申告/);
});
