// 日语考试的计划和成绩（exam_plans、exam_results）。
// SQLite 版；PostgreSQL 版是 src/store/pg/exams.js（同样的方法、参数、返回值和错误，并排看）。
// recordExamResult 在一个事务里记成绩、按 o.apply 改“我的情况”（src/exams.js 的 applyResult 用）。
// 由 src/store.js 的 createSqliteStore 拼进 impl：c 是各块共用的东西（db、now、log、mustUser…，见那里），方法里的 this 是拼好的整个 impl。
// 规则（事务回调必须同步、有名字的方法、按账号写之前 mustUser）见 src/store.js 开头。
const crypto = require('node:crypto');
const { eprow, errow } = require('../../store-common');

module.exports = function examsArea(c) {
  const { db, now, log, mustUser } = c;
  return {
    // ---- 日语考试的计划和成绩（exam_plans、exam_results） ----
    // 留痕只记动作（exam.plan.save 等），不记考试名、日期、级别
    listExamPlans(userId) { return db.prepare('SELECT * FROM exam_plans WHERE user_id=? ORDER BY created_at, id').all(userId).map(eprow); },
    getExamPlan(userId, id) { return eprow(db.prepare('SELECT * FROM exam_plans WHERE user_id=? AND id=?').get(userId, String(id))); },
    // p：{ examId, sessionId, target, dates }；超过 max 份抛 409
    addExamPlan(userId, p, max) {
      return this.tx(() => {
        mustUser(userId);
        if (max && db.prepare('SELECT COUNT(*) AS n FROM exam_plans WHERE user_id=?').get(userId).n >= max) throw Object.assign(new Error('考试计划最多存 ' + max + ' 份，请先删掉不需要的'), { status: 409 });
        const id = crypto.randomUUID(), t = now();
        db.prepare('INSERT INTO exam_plans (id, user_id, exam_id, session_id, target, dates, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)').run(id, userId, p.examId, p.sessionId || null, p.target || null, JSON.stringify(p.dates || {}), t, t);
        log(userId, 'exam.plan.save');
        return this.getExamPlan(userId, id);
      });
    },
    updateExamPlan(userId, id, p) {
      const ok = db.prepare('UPDATE exam_plans SET target=?, dates=?, updated_at=? WHERE user_id=? AND id=?').run(p.target || null, JSON.stringify(p.dates || {}), now(), userId, String(id)).changes > 0;
      if (ok) log(userId, 'exam.plan.save');
      return ok ? this.getExamPlan(userId, id) : null;
    },
    deleteExamPlan(userId, id) { const ok = db.prepare('DELETE FROM exam_plans WHERE user_id=? AND id=?').run(userId, String(id)).changes > 0; if (ok) log(userId, 'exam.plan.delete'); return ok; },
    listExamResults(userId) { return db.prepare('SELECT * FROM exam_results WHERE user_id=? ORDER BY COALESCE(taken_on, substr(created_at,1,10)), created_at').all(userId).map(errow); },
    getExamResult(userId, id) { return errow(db.prepare('SELECT * FROM exam_results WHERE user_id=? AND id=?').get(userId, String(id))); },
    // r：{ examId, takenOn, sessionId, level, score, passed, certOn, note }；超过 max 条抛 409
    addExamResult(userId, r, max) {
      return this.tx(() => {
        mustUser(userId);
        if (max && db.prepare('SELECT COUNT(*) AS n FROM exam_results WHERE user_id=?').get(userId).n >= max) throw Object.assign(new Error('考试记录最多存 ' + max + ' 条，请先删掉不需要的'), { status: 409 });
        const id = crypto.randomUUID(), t = now();
        db.prepare('INSERT INTO exam_results (id, user_id, exam_id, taken_on, session_id, level, score, passed, cert_on, note, applied, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,0,?,?)').run(id, userId, r.examId, r.takenOn || null, r.sessionId || null, r.level || null, r.score == null ? null : r.score, r.passed, r.certOn || null, r.note || null, t, t);
        log(userId, 'exam.result.save');
        return this.getExamResult(userId, id);
      });
    },
    updateExamResult(userId, id, r) {
      const ok = db.prepare('UPDATE exam_results SET exam_id=?, taken_on=?, session_id=?, level=?, score=?, passed=?, cert_on=?, note=?, updated_at=? WHERE user_id=? AND id=?').run(r.examId, r.takenOn || null, r.sessionId || null, r.level || null, r.score == null ? null : r.score, r.passed, r.certOn || null, r.note || null, now(), userId, String(id)).changes > 0;
      if (ok) log(userId, 'exam.result.save');
      return ok ? this.getExamResult(userId, id) : null;
    },
    markExamResultApplied(userId, id) { return db.prepare('UPDATE exam_results SET applied=1 WHERE user_id=? AND id=?').run(userId, String(id)).changes > 0; },
    deleteExamResult(userId, id) { const ok = db.prepare('DELETE FROM exam_results WHERE user_id=? AND id=?').run(userId, String(id)).changes > 0; if (ok) log(userId, 'exam.result.delete'); return ok; },
    // 记一条日语考试的成绩（新的，或改 o.resultId 那一条），o.apply 时在同一个事务里改“我的情况”（exams.applyResult 用）。
    // o：{ resultId, r, max, apply: { user（整份账号，profile 已经改好）, detail } 或 null }。返回 { saved, version }；resultId 那一条已经不在了返回 { saved: null }
    recordExamResult(userId, o) {
      return this.tx(() => {
        const saved = o.resultId ? this.updateExamResult(userId, o.resultId, o.r) : this.addExamResult(userId, o.r, o.max);
        if (!saved || !o.apply) return { saved, version: null };
        const v = this.saveUser(o.apply.user, 'profile.update', o.apply.detail);
        this.markExamResultApplied(userId, saved.id);
        return { saved: this.getExamResult(userId, saved.id), version: v };
      });
    },
  };
};
