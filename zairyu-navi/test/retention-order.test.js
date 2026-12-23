// 保存期限（applyRetention）按批删：每张表先按（时间列, 主键）的先后取出这一轮要删的行，再按主键分批删（2026-12-11，docs/loadtest-2026-12.md 第 4 节）。
// - 积压比一轮能删的（batch × maxBatches）多时，删的是最早的那些，按（时间, 主键）的先后，同一时刻的按主键；两种存储删的是同样的行、返回同样的数
//   （原来每批取“过期的前 batch 行”不排序：PostgreSQL 按堆里的先后，SQLite 按索引里的 rowid，同一时刻写进去的删哪几行两边不一样）；
//   时间列是日期的几张表（提醒记录和“今年不用提醒”的到期日、每人每天的助手花费）只按日期：先删早的那几天，同一天里删哪几行两边可以不一样，返回的数一样
//   （同一天的行很多，按主键排要每批读一整天的行，见 test/phase0.test.js 和 src/store-common.js 的 RETENTION_TABLES）；
// - 一轮最多 maxBatches 批、每批最多 batch 行，返回的形状不变；删不完的下一轮接着删，最后和原来一样全删光。
// 两种存储都跑（npm test 是 SQLite，npm run test:pg 是 PostgreSQL），期望的行是按同一个规则算出来的，两边比的是同一份答案。
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { createStore } = require('../src/store');
const { onPg } = require('./db-helper');

const T0 = Date.parse('2026-01-10T00:00:00Z');
const LATER = Date.parse('2027-06-11T00:00:00Z'); // 留痕、发件箱、提醒记录都过了 13 个月，咨询还没过 24 个月
// 按字节比（和库的 COLLATE "C"、SQLite 的 BINARY 一样）
const cmp = (a, b) => (typeof a === 'number' ? a - b : Buffer.compare(Buffer.from(a), Buffer.from(b)));
const byKeys = (...ks) => (x, y) => { for (const k of ks) { const c = cmp(x[k], y[k]); if (c) return c; } return 0; };

test('保存期限：积压比一轮能删的多时，按（时间, 主键）删最早的那些，同一时刻的按主键；两种存储一样；下一轮接着删', async () => {
  const clk = { t: T0 };
  const s = createStore(onPg() ? '/x/retention-order-' + crypto.randomUUID() + '.db' : ':memory:', { clock: () => clk.t });
  try {
    const u = await s.createUser('v');
    // 留痕：三个时刻，同一时刻好几行（主键 id 是写进去的先后）；新的时刻先写，看得出不是按写进去的先后
    const at = [T0 + 2000, T0, T0 + 1000];
    for (let i = 0; i < 9; i++) { clk.t = at[i % 3]; await s.audit('old.' + i); }
    // 发件箱：同一时刻的 7 封已发的（主键是随机的 UUID）和 1 封还在排队的（不删）
    clk.t = T0;
    for (let i = 0; i < 7; i++) { const id = await s.enqueueMail({ kind: 'notice', to: 'a' + i + '@example.com', subject: 's', body: 'b' }); await s.markSent(id); }
    const queued = await s.enqueueMail({ kind: 'notice', to: 'q@example.com', subject: 's', body: 'b' });
    // 提醒记录：同一个到期日 6 条，rkey 倒着写进去（写进去的先后和主键的先后相反）；另一个更早的到期日 1 条最后写
    for (const k of ['f', 'e', 'd', 'c', 'b', 'a']) await s.claimReminder(u.id, 'k-' + k, '2026-01-05', 7, 'sent');
    await s.claimReminder(u.id, 'k-z', '2026-01-04', 1, 'sent');
    clk.t = LATER;
    await s.audit('new.one');
    // 期望：每张表过期的行按（时间, 主键）排好，一轮删前 batch × maxBatches 行
    // 留痕里还有建号、发信等别的动作写的几行（都在 T0 前后、都过期了）：一起排
    const auditOld = (await s.auditRows()).map((r, i) => ({ at: r.at, id: i + 1, tag: i + 1 + ':' + r.action })).filter((r) => r.at < new Date(LATER).toISOString() && !r.tag.endsWith(':new.one'));
    const N = auditOld.length;
    assert.ok(N >= 10);
    const outboxOld = (await s.listOutbox()).filter((m) => m.status !== 'queued');
    const sends = await s.listReminderSends(u.id);
    const B = 2, M = 2;
    const r1 = await s.applyRetention({ batch: B, maxBatches: M });
    assert.deepEqual(r1, { audit: 4, outbox: 4, reminderSends: 4, reminderMutes: 0, chat: 0, chatRounds: 0, aiUserSpend: 0, aiUsage: 0, inquiries: 0 }, '一轮最多 2 批、每批 2 行');
    // 留痕：剩下的是按（at, id）排在第 5 个以后的
    const tags = async () => (await s.auditRows()).map((r) => r.action);
    const wantAudit = auditOld.slice().sort(byKeys('at', 'id')).slice(4).map((r) => r.tag.split(':')[1]).sort();
    assert.deepEqual((await tags()).filter((a) => a !== 'new.one').sort(), wantAudit);
    // 发件箱：同一时刻的按 id（UUID）删最小的 4 封
    const wantOutbox = outboxOld.map((m) => m.id).sort((a, b) => cmp(a, b)).slice(4).concat([queued]).sort();
    assert.deepEqual((await s.listOutbox()).map((m) => m.id).sort(), wantOutbox);
    // 提醒记录：先是更早的到期日那条，再是同一个到期日的 3 条（同一天里删哪几条不定，两种存储可以不一样）
    const sendsLeft = (await s.listReminderSends(u.id)).map((r) => r.rkey);
    assert.equal(sendsLeft.length, 3); assert.ok(!sendsLeft.includes('k-z'), '更早的到期日先删');
    assert.ok(sendsLeft.every((k) => /^k-[a-f]$/.test(k)));
    assert.equal(sends.length, 7);
    // 下一轮接着删，最后全删光（还在排队的、新的不删）
    const r2 = await s.applyRetention({ batch: B, maxBatches: M });
    assert.deepEqual([r2.audit, r2.outbox, r2.reminderSends], [Math.min(4, N - 4), 3, 3]);
    for (let k = 8; k < N; k += 4) assert.equal((await s.applyRetention({ batch: B, maxBatches: M })).audit, Math.min(4, N - k));
    assert.deepEqual((await s.auditRows()).map((r) => r.action), ['new.one']);
    assert.deepEqual((await s.listOutbox()).map((m) => m.id), [queued]);
    assert.deepEqual(await s.listReminderSends(u.id), []);
  } finally { await s.close(); }
});

test('保存期限：咨询和对话里过期的几轮也按（时间, 主键）的先后分批；一轮最多 maxBatches 批', async () => {
  const clk = { t: T0 };
  const s = createStore(onPg() ? '/x/retention-order-' + crypto.randomUUID() + '.db' : ':memory:', { clock: () => clk.t });
  try {
    const users = [];
    for (let i = 0; i < 5; i++) users.push(await s.createUser('v'));
    // 咨询：同一时刻 5 条（主键是随机的 UUID）
    const ids = [];
    for (const u of users) ids.push(await s.addInquiry(u.id, { providerId: 'p1', category: 'gyosei', summary: '咨询' }));
    // 对话：5 个账号同一时刻各一轮
    const r1 = [{ role: 'user', content: '第一轮' }, { role: 'assistant', content: [{ type: 'text', text: '【A】一' }] }];
    for (const u of users) await s.saveChat(u.id, r1, { newRound: true });
    clk.t = Date.parse('2028-02-11T00:00:00Z'); // 咨询过了 24 个月，对话过了 12 个月
    // 对话整行过期的先由 chat 那一项删（同样按先后：updated_at, user_id）；这里每批 1 行、一轮 2 批
    let r = await s.applyRetention({ batch: 1, maxBatches: 2 });
    assert.equal(r.inquiries, 2); assert.equal(r.chat, 2); assert.equal(r.chatRounds, 2, '整行删掉两个以后，剩下的 3 个里按（oldest_at, user_id）再删两个的过期的几轮');
    const sorted = ids.slice().sort((a, b) => cmp(a, b));
    const left = (await s.listInquiriesFor('p1')).map((q) => q.id);
    assert.deepEqual(left.sort((a, b) => cmp(a, b)), sorted.slice(2), '删的是主键最小的两条');
    const chatLeft = [];
    for (const u of users) if ((await s.getChat(u.id)).length) chatLeft.push(u.id);
    assert.deepEqual(chatLeft, users.map((u) => u.id).sort((a, b) => cmp(a, b)).slice(4), '主键最大的那个还在');
    r = await s.applyRetention();
    assert.equal(r.inquiries, 3); assert.equal(r.chat, 1); assert.equal(r.chatRounds, 0);
  } finally { await s.close(); }
});
