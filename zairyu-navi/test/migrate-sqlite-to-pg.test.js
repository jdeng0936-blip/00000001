// tools/migrate-sqlite-to-pg.js：把 SQLite 库搬进空的 PostgreSQL。库用 test/store-scenario.js 那串操作（test/store-parity.test.js 两边比对的同一串）
// 再补几笔造出来，每张表都有数据；搬完逐表比行数，再用两边的 store 读同样的东西逐个比对（含同一毫秒写进去的几行的先后）。
// 要 PostgreSQL（没有时跳过并说明原因，见 test/pg-helper.js）。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { createStore } = require('../src/store');
const { scenario, T0 } = require('./store-scenario');
const { pgTarget, stopPg, newSchema, dropSchema, withClient } = require('./pg-helper');

const ROOT = path.join(__dirname, '..');
const TOOL = path.join(ROOT, 'tools', 'migrate-sqlite-to-pg.js');
test.after(() => stopPg());

// 造一个各张表都有数据的 SQLite 库（文件），返回 { file, dir, clk, u2 }
async function fixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zn-mig-'));
  const file = path.join(dir, 'src.db');
  const clk = { t: T0 };
  const s = createStore(file, { backend: 'sqlite', clock: () => clk.t });
  let u2;
  try {
    await scenario(s, clk);
    // 那串操作最后删了号、过了保存期限：再补一个账号，把按账号的表都写上（同一毫秒写几行，核对先后）
    u2 = await s.createUser('v');
    await s.createSession(u2.id, 'recover');
    await s.saveChat(u2.id, [{ role: 'user', content: '你好' }, { role: 'assistant', content: '【A】你好' }], { newRound: true });
    for (let i = 0; i < 3; i++) await s.addEvent(u2.id, { type: 'move', date: '2026-12-0' + (i + 1), note: '同一毫秒' + i });
    await s.createChallengeWithMail({ purpose: 'bind', userId: u2.id, email: 'u2@example.com', code: '123456' }, 600000, { userId: u2.id, kind: 'code', to: 'u2@example.com', subject: '验证码', body: '123456' });
    await s.bindEmail(u2.id, 'u2@example.com', 'v', null, null);
    await s.hit([{ key: s.rateKey('mig', u2.id), max: 10, windowMs: 3600000 }]);
    await s.hit([{ key: s.rateKey('chat-all', 'all'), max: 10, windowMs: 86400000, perMinute: true }]);
    await s.claimReminder(u2.id, 'k1', '2026-12-20', 7, 'sent');
    await s.setReminderMute(u2.id, { topic: 'kakutei', due: '2027-03-15', rkey: 'k2' }, true);
    const d = await s.createFormDraft(u2.id, 'zairyu-koshin', '2026-11-01', { name: { v: '李四', src: 'user', status: 'ok', at: 'x' } }, 5);
    await s.addFormPending(u2.id, d.id, 'reason', { entry: '待确认' });
    const pv = await s.createProvider({ name: '行政书士事务所', category: 'gyosei', area: '东京', langs: '中文', feeNote: '定额', feeModel: 'fixed_listing', address: '东京都' });
    const iq = await s.addInquiries(u2.id, [{ providerId: pv.id, nodeId: '2-1', category: 'gyosei', summary: '想更新签证（搬库测试）', formDraftId: d.id, formSnapshot: { formId: 'zairyu-koshin', ja: '在留期間更新許可申請書', zh: '在留期间更新', vals: { name: '李四' } } }], { formDraftId: d.id, maxFormProviders: 3 });
    await s.addReply(iq[0], '可以');
    await s.saveFormReview(iq[0], pv.id, { fields: { name: 'ok' }, judgment: { reason: '写得可以' }, note: '无' });
    await s.logDone(u2.id, '1-2', '2026-12-10', '2026-11-20');
    await s.upsertLedger(u2.id, { kind: 'pension', period: '2026-10', via: 'self', due: '2026-11-30', dueSrc: 'rule', paidOn: '2026-11-20', onTime: 'yes', method: 'conbini', receipt: '抽屉' });
    await s.addExamPlan(u2.id, { examId: 'jlpt', sessionId: '2026-12', target: 'N2', dates: { exam: { date: '2026-12-06', src: 'user' } } }, 10);
    await s.addExamResult(u2.id, { examId: 'jlpt', takenOn: '2026-07-05', level: 'N2', score: 120, passed: 'yes', note: '' }, 30);
    await s.recordAiUsage(u2.id, '2026-11-27', 'model-a', { requests: 2, input_tokens: 1000, output_tokens: 200, cache_creation_input_tokens: 10, cache_read_input_tokens: 5 }, 1234, false);
    await s.claimChat(u2.id, 'holder-1', 60000);
    await s.audit('mig.test', { n: 2 });
    await s.takeMailSlot({ ratePerSec: 5, urgent: true }); // 发信的闸（mail_gate）那一行
  } finally { await s.close(); }
  return { file, dir, clk, u2 };
}
// SQLite 那边每张表的行数
function liteCounts(file) {
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(file, { readOnly: true });
  try { return Object.fromEntries(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all().map((r) => [r.name, db.prepare('SELECT COUNT(*) AS n FROM "' + r.name + '"').get().n])); } finally { db.close(); }
}
const tool = (args, env) => spawnSync(process.execPath, [TOOL, ...args], { cwd: ROOT, env: Object.assign({}, process.env, { NODE_OPTIONS: '--no-warnings', PG_TEST_SCHEMAS: '' }, env), encoding: 'utf8', timeout: 120000 });

test('[pg] 搬库：每张表的行数和校验值对上，搬完用两边的 store 读同样的东西一样（含先后）；identity 的序列接上；目标不是空的就拒绝', { timeout: 120000 }, async (t) => {
  const pg = await pgTarget(); if (!pg.url) { t.skip(pg.why); return; }
  const fx = await fixture();
  const schema = newSchema();
  try {
    const before = liteCounts(fx.file);
    const empty = Object.keys(before).filter((k) => !before[k]);
    assert.deepEqual(empty, [], '造的库每张表都有数据');
    const srcBytes = fs.readFileSync(fx.file);
    const r = tool([fx.file], { DATABASE_URL: pg.url, PG_SCHEMA: schema });
    assert.equal(r.status, 0, r.stderr);
    const out = JSON.parse(r.stdout.trim());
    assert.equal(out.msg, 'migrate.sqlite-to-pg'); assert.equal(out.schema, schema);
    for (const [tname, n] of Object.entries(before)) assert.equal(out.tables[tname].rows, n, tname + ' 的行数');
    assert.ok(Object.values(out.tables).every((x) => /^[0-9a-f]{16}$/.test(x.sha256)));
    assert.ok(!r.stdout.includes('u2@example.com') && !r.stdout.includes('李四'), '输出里没有内容');
    assert.ok(srcBytes.equals(fs.readFileSync(fx.file)), '原来的库文件没有被改');
    // 两边用 store 读：同样的结果
    const lite = createStore(fx.file, { backend: 'sqlite', clock: () => fx.clk.t });
    const pgs = createStore(null, { backend: 'pg', databaseUrl: pg.url, schema, clock: () => fx.clk.t });
    try {
      assert.deepEqual((await pgs.readiness()).ok, true);
      const u = fx.u2.id;
      const reads = async (s) => ({
        user: await s.getUser(u), events: await s.listEvents(u), outbox: await s.listOutbox({}), audit: (await s.auditRows()).slice(-5),
        providers: await s.listProviders(undefined, '2026-11-27'), inquiries: await s.listInquiries(u), drafts: await s.listFormDrafts(u),
        sends: await s.listReminderSends(u), chatAll: await s.peek([{ key: s.rateKey('chat-all', 'all'), max: 1, windowMs: 86400000, perMinute: true }]), tables: await (async () => { const o = {}; for (const x of await s.userTables()) o[x] = await s.countRows(x, u); return o; })()
      });
      // JSON 一来一回：SQLite 的行是没有原型的对象
      const plain = (x) => JSON.parse(JSON.stringify(x));
      assert.deepEqual(plain(await reads(pgs)), plain(await reads(lite)));
      // identity：新写的编号接在搬过来的后面，不冲突
      await pgs.audit('after.migrate', { n: 1 });
      await pgs.hit([{ key: pgs.rateKey('after', 'x'), max: 10, windowMs: 3600000 }]);
      const ids = await withClient(pg.url, async (c) => (await c.query('SELECT id FROM "' + schema + '".audit ORDER BY id')).rows.map((x) => Number(x.id)));
      assert.equal(new Set(ids).size, ids.length); assert.equal(ids[ids.length - 1], Math.max(...ids));
      const seqs = await withClient(pg.url, async (c) => (await c.query('SELECT seq FROM "' + schema + '".events ORDER BY seq')).rows.map((x) => Number(x.seq)));
      await pgs.addEvent(u, { type: 'move', date: '2026-12-09' });
      const seq2 = await withClient(pg.url, async (c) => Number((await c.query('SELECT MAX(seq) AS m FROM "' + schema + '".events')).rows[0].m));
      assert.ok(seq2 > Math.max(...seqs));
    } finally { await lite.close(); await pgs.close(); }
    // 再搬一次：目标不是空的，拒绝，什么都不写
    const again = tool([fx.file], { DATABASE_URL: pg.url, PG_SCHEMA: schema });
    assert.equal(again.status, 1);
    assert.match(again.stderr, /已经有数据/);
    const n = await withClient(pg.url, async (c) => Number((await c.query('SELECT COUNT(*) AS n FROM "' + schema + '".users')).rows[0].n));
    assert.equal(n, before.users);
  } finally {
    await dropSchema(pg.url, schema);
    fs.rmSync(fx.dir, { recursive: true, force: true });
  }
});

test('[pg] 搬库：没有主人的行默认拒绝（什么都不写），--skip-orphans 时不搬并报数量；密码不出现在报错里', { timeout: 120000 }, async (t) => {
  const pg = await pgTarget(); if (!pg.url) { t.skip(pg.why); return; }
  const fx = await fixture();
  const schema = newSchema();
  try {
    // 模拟以前删号和写入同时发生时留下的一行（账号已经不在）
    const { DatabaseSync } = require('node:sqlite');
    const db = new DatabaseSync(fx.file);
    db.prepare("INSERT INTO events (id, user_id, type, date, note, created_at) VALUES ('ghost-ev', 'ghost-user', 'move', '2026-12-01', '', '2026-11-27T03:00:00.000Z')").run();
    // 咨询已经删掉的回复（003 号迁移以后 replies 有指向 inquiries 的外键，也搬不进去）
    db.prepare("INSERT INTO replies (id, inquiry_id, text, created_at) VALUES ('ghost-rp', 'ghost-inquiry', '您好', '2026-11-27T03:00:00.000Z')").run();
    db.close();
    const r = tool([fx.file], { DATABASE_URL: pg.url, PG_SCHEMA: schema });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /没有主人的行.*events 1 行/); assert.match(r.stderr, /replies 1 行/);
    assert.equal(await withClient(pg.url, async (c) => Number((await c.query('SELECT COUNT(*) AS n FROM "' + schema + '".users')).rows[0].n)), 0, '拒绝时什么都没写');
    const ok = tool(['--skip-orphans', fx.file], { DATABASE_URL: pg.url, PG_SCHEMA: schema });
    assert.equal(ok.status, 0, ok.stderr);
    const out = JSON.parse(ok.stdout.trim());
    assert.deepEqual(out.skippedOrphans, { events: 1, replies: 1 });
    assert.equal(out.tables.events.rows, liteCounts(fx.file).events - 1);
    assert.equal(out.tables.replies.rows, liteCounts(fx.file).replies - 1);
    // 连不上：说明里没有密码
    const bad = tool([fx.file], { DATABASE_URL: 'postgres://zn:sekret-pw-9@127.0.0.1:1/x' });
    assert.equal(bad.status, 1); assert.ok(!bad.stderr.includes('sekret'), bad.stderr); assert.match(bad.stderr, /^搬库失败：/);
    const none = tool([path.join(fx.dir, 'nope.db')], { DATABASE_URL: pg.url, PG_SCHEMA: schema });
    assert.equal(none.status, 1); assert.match(none.stderr, /库文件不存在/);
  } finally {
    await dropSchema(pg.url, schema);
    fs.rmSync(fx.dir, { recursive: true, force: true });
  }
});

// 审查 2026-12-08：副本以前放在 os.tmpdir()，compose 里容器的 /tmp 是 64MB 的 tmpfs，正式的库一大就“磁盘已满”。
// 现在默认放在库文件旁边（.zn-migrate-XXXX，0700，跑完删掉），--tmp-dir 可以另指；先查空间，不够直接说。
test('[pg] 搬库：副本放在库文件旁边（不用系统临时目录）、跑完删掉；--tmp-dir 另指；空间不够先报', { timeout: 120000 }, async (t) => {
  const pg = await pgTarget(); if (!pg.url) { t.skip(pg.why); return; }
  const fx = await fixture();
  const schema = newSchema(), schema2 = newSchema();
  try {
    // TMPDIR 指到一个用不了的地方（一个普通文件）：以前 mkdtemp 在这里就失败了
    const notDir = path.join(fx.dir, 'not-a-dir'); fs.writeFileSync(notDir, '');
    const r = tool([fx.file], { DATABASE_URL: pg.url, PG_SCHEMA: schema, TMPDIR: notDir, TMP: notDir, TEMP: notDir });
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(fs.readdirSync(fx.dir).filter((f) => f.startsWith('.zn-migrate-')), [], '库文件旁边的副本跑完删掉了');
    // --tmp-dir：指到的目录不存在时报一行原因
    const bad = tool(['--tmp-dir', path.join(fx.dir, 'nope'), fx.file], { DATABASE_URL: pg.url, PG_SCHEMA: schema2 });
    assert.equal(bad.status, 1); assert.match(bad.stderr, /^搬库失败：放临时副本的目录用不了/);
    const other = fs.mkdtempSync(path.join(os.tmpdir(), 'zn-mig-tmp-'));
    try {
      const ok = tool(['--tmp-dir', other, fx.file], { DATABASE_URL: pg.url, PG_SCHEMA: schema2 });
      assert.equal(ok.status, 0, ok.stderr);
      assert.deepEqual(fs.readdirSync(other), [], '--tmp-dir 里的副本也删掉了');
    } finally { fs.rmSync(other, { recursive: true, force: true }); }
    // 空间不够：不复制，直接报（这里把 statfs 换成只剩 1MB）
    const { run } = require('../tools/migrate-sqlite-to-pg');
    await assert.rejects(run({ file: fx.file, env: { DATABASE_URL: pg.url, PG_SCHEMA: newSchema() }, statfs: () => ({ bavail: 256, bsize: 4096 }) }), /空间不够.*只剩 1 MB.*--tmp-dir/);
    assert.deepEqual(fs.readdirSync(fx.dir).filter((f) => f.startsWith('.zn-migrate-')), []);
  } finally {
    await dropSchema(pg.url, schema); await dropSchema(pg.url, schema2);
    fs.rmSync(fx.dir, { recursive: true, force: true });
  }
});
