// 删除账号要么全部完成，要么什么都不动。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { openRaw } = require('./db-helper');
const { createStore } = require('../src/store');

test('删除账号：中途失败时整体回滚，不留下删了一半的账号', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zairyu-del-')), file = path.join(dir, 't.db');
  const store = createStore(file);
  try {
    const u = await store.createUser('v'), p = await store.createProvider({ name: '甲', category: 'gyosei', licenseNo: '1', feeModel: 'fixed_listing' });
    await store.addEvent(u.id, { type: 'move', date: '2026-12-01' });
    const qid = await store.addInquiry(u.id, { providerId: p.id, category: 'gyosei', summary: '想咨询在留更新的手续。' });
    await store.addReply(qid, '可以办理。');
    // 用另一个连接加一个触发器，让“删 users 这一步”失败（前面的几步已经执行过）
    const other = await openRaw(file);
    if (other.kind === 'pg') {
      await other.exec("CREATE FUNCTION block_delete() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION '模拟失败'; END $$");
      await other.exec('CREATE TRIGGER block_delete BEFORE DELETE ON users FOR EACH ROW EXECUTE FUNCTION block_delete()');
    } else await other.exec("CREATE TRIGGER block_delete BEFORE DELETE ON users BEGIN SELECT RAISE(ABORT, '模拟失败'); END;");
    await other.close();
    await assert.rejects(async () => await store.deleteUser(u.id), /模拟失败/);
    assert.ok(await store.getUser(u.id), '账号还在');
    assert.equal((await store.listEvents(u.id)).length, 1, '事件没有被删掉一半');
    const mine = await store.listInquiries(u.id);
    assert.equal(mine.length, 1); assert.equal(mine[0].replies.length, 1, '咨询和回复都还在');
    assert.ok((await store.auditRows()).some((a) => a.userId === u.id), '留痕也没有被改');
    assert.ok(!(await store.auditRows()).some((a) => a.action === 'user.delete'), '没删成就不记删除');
    // 去掉触发器后可以正常删，库还能继续用（事务没有卡住）
    const again = await openRaw(file); await again.exec(again.kind === 'pg' ? 'DROP TRIGGER block_delete ON users' : 'DROP TRIGGER block_delete'); await again.close();
    await store.deleteUser(u.id);
    assert.equal(await store.getUser(u.id), undefined);
    assert.equal((await store.listEvents(u.id)).length, 0); assert.equal((await store.listInquiriesFor(p.id)).length, 0);
    assert.ok(!JSON.stringify(await store.auditRows()).includes(u.id)); assert.ok(!JSON.stringify(await store.auditRows()).includes(qid));
  } finally { await store.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('删除账号：每张带 user_id 的表都清空（以后加的表自动查到；留痕表的 user_id 改成空，单独查）', async () => {
  const store = createStore();
  try {
    const keep = await store.createUser('v'), u = await store.createUser('v'), p = await store.createProvider({ name: '甲', category: 'gyosei', licenseNo: '1', feeModel: 'fixed_listing' });
    // 每张表都写一行（用 store 的方法，不经过接口）
    for (const x of [keep, u]) {
      await store.saveChat(x.id, [{ role: 'user', content: '你好' }]);
      const ev = await store.addEvent(x.id, { type: 'move', date: '2026-11-01' }); await store.setEventDone(x.id, ev, '2026-11-05');
      await store.addInquiry(x.id, { providerId: p.id, category: 'gyosei', summary: '想咨询在留更新的手续。' });
      await store.createSession(x.id, 'recover');
      await store.bindEmail(x.id, x.id.slice(0, 8) + '@example.com', 'v');
      await store.createChallenge({ purpose: 'bind', userId: x.id, email: 'c' + x.id.slice(0, 6) + '@example.com', code: '123456' }, 60000);
      await store.enqueueMail({ userId: x.id, kind: 'notice', to: 'n' + x.id.slice(0, 6) + '@example.com', subject: 's', body: 'b' });
      await store.claimReminder(x.id, 'k', '2026-12-01', 7, 'queued');
      await store.setReminderMute(x.id, { topic: 'kakutei', due: '2027-03-15', rkey: 'k2' }, true);
      const d = await store.createFormDraft(x.id, 'koushin', '2026-12-01', {});
      await store.addFormPending(x.id, d.id, 'reason', { tool: 'save_form_drafts', input: {} });
      await store.logDone(x.id, '1-1', '2026-12-04', '2026-11-28');
      await store.upsertLedger(x.id, { kind: 'pension', period: '2026-10', via: 'self', paidOn: '2026-11-20', onTime: 'unknown', receipt: '蓝色文件夹' });
      await store.addExamPlan(x.id, { examId: 'jlpt', sessionId: '2026-12', target: 'N2', dates: { exam: { date: '2026-12-06', src: 'user' } } });
      await store.addExamResult(x.id, { examId: 'jlpt', takenOn: '2026-07-05', level: 'N2', score: 120, passed: 'yes', note: '证书在文件夹里' });
      await store.recordAiUsage(x.id, '2026-12-08', 'claude-sonnet-5-5', { requests: 1, input_tokens: 10 }, 20);
      assert.equal(await store.claimChat(x.id, 'h-' + x.id, 60000), true);
    }
    // 带 user_id 列的表（留痕 audit 除外：删除时 user_id 改成空，下面单独查）
    const count = async () => {
      const out = {};
      for (const t of await store.userTables()) out[t] = await store.countRows(t, u.id);
      return out;
    };
    const before = await count();
    const tables = Object.keys(before);
    for (const t of ['chat_history', 'events', 'inquiries', 'sessions', 'user_emails', 'email_challenges', 'outbox', 'reminder_sends', 'form_drafts', 'form_pending', 'done_log', 'ledger_items', 'exam_plans', 'exam_results', 'ai_user_spend', 'chat_leases', 'reminder_mutes']) assert.ok(tables.includes(t), t);
    assert.ok(!tables.includes('audit'));
    for (const t of tables) assert.ok(before[t] > 0, t + ' 要先有这个账号的行，才查得出删没删');
    await store.deleteUser(u.id);
    for (const [t, n] of Object.entries(await count())) assert.equal(n, 0, t + ' 还留着这个账号的行');
    assert.equal(await store.countRows('audit', u.id), 0, '留痕里没有这个账号的 id');
    for (const t of tables) assert.ok(await store.countRows(t, keep.id) > 0, t + '：别的账号的行不能删');
  } finally { await store.close(); }
});
