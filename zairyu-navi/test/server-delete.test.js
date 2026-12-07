// 删除账号要么全部完成，要么什么都不动。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { createStore } = require('../src/store');

test('删除账号：中途失败时整体回滚，不留下删了一半的账号', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zairyu-del-')), file = path.join(dir, 't.db');
  const store = createStore(file);
  try {
    const u = store.createUser('v'), p = store.createProvider({ name: '甲', category: 'gyosei', licenseNo: '1', feeModel: 'fixed_listing' });
    store.addEvent(u.id, { type: 'move', date: '2026-12-01' });
    const qid = store.addInquiry(u.id, { providerId: p.id, category: 'gyosei', summary: '想咨询在留更新的手续。' });
    store.addReply(qid, '可以办理。');
    // 用另一个连接加一个触发器，让“删 users 这一步”失败（前面的几步已经执行过）
    const other = new DatabaseSync(file);
    other.exec("CREATE TRIGGER block_delete BEFORE DELETE ON users BEGIN SELECT RAISE(ABORT, '模拟失败'); END;"); other.close();
    assert.throws(() => store.deleteUser(u.id), /模拟失败/);
    assert.ok(store.getUser(u.id), '账号还在');
    assert.equal(store.listEvents(u.id).length, 1, '事件没有被删掉一半');
    const mine = store.listInquiries(u.id);
    assert.equal(mine.length, 1); assert.equal(mine[0].replies.length, 1, '咨询和回复都还在');
    assert.ok(store.auditRows().some((a) => a.userId === u.id), '留痕也没有被改');
    assert.ok(!store.auditRows().some((a) => a.action === 'user.delete'), '没删成就不记删除');
    // 去掉触发器后可以正常删，库还能继续用（事务没有卡住）
    const again = new DatabaseSync(file); again.exec('DROP TRIGGER block_delete'); again.close();
    store.deleteUser(u.id);
    assert.equal(store.getUser(u.id), undefined);
    assert.equal(store.listEvents(u.id).length, 0); assert.equal(store.listInquiriesFor(p.id).length, 0);
    assert.ok(!JSON.stringify(store.auditRows()).includes(u.id)); assert.ok(!JSON.stringify(store.auditRows()).includes(qid));
  } finally { store.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('删除账号：每张带 user_id 的表都清空（以后加的表自动查到；留痕表的 user_id 改成空，单独查）', () => {
  const store = createStore();
  try {
    const keep = store.createUser('v'), u = store.createUser('v'), p = store.createProvider({ name: '甲', category: 'gyosei', licenseNo: '1', feeModel: 'fixed_listing' });
    // 每张表都写一行（用 store 的方法，不经过接口）
    for (const x of [keep, u]) {
      store.saveChat(x.id, [{ role: 'user', content: '你好' }]);
      const ev = store.addEvent(x.id, { type: 'move', date: '2026-11-01' }); store.setEventDone(x.id, ev, '2026-11-05');
      store.addInquiry(x.id, { providerId: p.id, category: 'gyosei', summary: '想咨询在留更新的手续。' });
      store.createSession(x.id, 'recover');
      store.bindEmail(x.id, x.id.slice(0, 8) + '@example.com', 'v');
      store.createChallenge({ purpose: 'bind', userId: x.id, email: 'c' + x.id.slice(0, 6) + '@example.com', code: '123456' }, 60000);
      store.enqueueMail({ userId: x.id, kind: 'notice', to: 'n' + x.id.slice(0, 6) + '@example.com', subject: 's', body: 'b' });
      store.claimReminder(x.id, 'k', '2026-12-01', 7, 'queued');
      const d = store.createFormDraft(x.id, 'koushin', '2026-12-01', {});
      store.addFormPending(x.id, d.id, 'reason', { tool: 'save_form_drafts', input: {} });
      store.logDone(x.id, '1-1', '2026-12-04', '2026-11-28');
      store.upsertLedger(x.id, { kind: 'pension', period: '2026-10', via: 'self', paidOn: '2026-11-20', onTime: 'unknown', receipt: '蓝色文件夹' });
      store.addExamPlan(x.id, { examId: 'jlpt', sessionId: '2026-12', target: 'N2', dates: { exam: { date: '2026-12-06', src: 'user' } } });
      store.addExamResult(x.id, { examId: 'jlpt', takenOn: '2026-07-05', level: 'N2', score: 120, passed: 'yes', note: '证书在文件夹里' });
    }
    // 带 user_id 列的表（留痕 audit 除外：删除时 user_id 改成空，下面单独查）
    const count = () => {
      const out = {};
      for (const t of store.userTables()) out[t] = store.countRows(t, u.id);
      return out;
    };
    const before = count();
    const tables = Object.keys(before);
    for (const t of ['chat_history', 'events', 'inquiries', 'sessions', 'user_emails', 'email_challenges', 'outbox', 'reminder_sends', 'form_drafts', 'form_pending', 'done_log', 'ledger_items', 'exam_plans', 'exam_results']) assert.ok(tables.includes(t), t);
    assert.ok(!tables.includes('audit'));
    for (const t of tables) assert.ok(before[t] > 0, t + ' 要先有这个账号的行，才查得出删没删');
    store.deleteUser(u.id);
    for (const [t, n] of Object.entries(count())) assert.equal(n, 0, t + ' 还留着这个账号的行');
    assert.equal(store.countRows('audit', u.id), 0, '留痕里没有这个账号的 id');
    for (const t of tables) assert.ok(store.countRows(t, keep.id) > 0, t + '：别的账号的行不能删');
  } finally { store.close(); }
});
