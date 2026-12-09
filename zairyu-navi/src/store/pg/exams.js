// 日语考试的计划和成绩（exam_plans、exam_results）。
// PostgreSQL 版；SQLite 版是 src/store/sqlite/exams.js（同样的方法、参数、返回值和错误，并排看）。
// 先查再写的办法（编号见 src/store-pg.js 开头）：
//   - addExamPlan、addExamResult 的条数上限：④ 按“账号 + 表”加锁，再数、再写。
//   - recordExamResult：记成绩、改概况、标 applied 在同一个事务里（加成绩时的条数上限同上）。
// 由 src/store-pg.js 的 ops 拼进 o：c 是各块共用的东西（q、one、all、run、o…，见那里）；o 是拼好的整套方法，o.tx(async (t) => …) 的 t 是绑在事务那个连接上的一套。
// 连接、事务和重试的规则见 src/store-pg.js 开头。
const crypto = require('node:crypto');
const { eprow, errow, fullError, LIMIT_MSG } = require('../../store-common');

module.exports = function examsArea(c) {
  const { o, one, all, run, now } = c;
  return {
    // ---- 日语考试的计划和成绩 ----
    async listExamPlans(userId) { return (await all('SELECT * FROM exam_plans WHERE user_id=$1 ORDER BY created_at, id', [userId])).map(eprow); },
    async getExamPlan(userId, id) { return eprow(await one('SELECT * FROM exam_plans WHERE user_id=$1 AND id=$2', [userId, String(id)])); },
    async addExamPlan(userId, p, max) {
      return o.tx(async (t) => {
        if (max) {
          await t._lock('exam_plans', userId);
          if ((await t._one('SELECT COUNT(*) AS n FROM exam_plans WHERE user_id=$1', [userId])).n >= max) throw fullError(LIMIT_MSG.examPlans(max));
        }
        const id = crypto.randomUUID(), ts = now();
        await t._q('INSERT INTO exam_plans (id, user_id, exam_id, session_id, target, dates, created_at, updated_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)', [id, userId, p.examId, p.sessionId || null, p.target || null, JSON.stringify(p.dates || {}), ts, ts]);
        await t._log(userId, 'exam.plan.save');
        return t.getExamPlan(userId, id);
      });
    },
    async updateExamPlan(userId, id, p) {
      return o.tx(async (t) => {
        const ok = (await t._run('UPDATE exam_plans SET target=$1, dates=$2, updated_at=$3 WHERE user_id=$4 AND id=$5', [p.target || null, JSON.stringify(p.dates || {}), now(), userId, String(id)])) > 0;
        if (ok) await t._log(userId, 'exam.plan.save');
        return ok ? t.getExamPlan(userId, id) : null;
      });
    },
    async deleteExamPlan(userId, id) {
      return o.tx(async (t) => {
        const ok = (await t._run('DELETE FROM exam_plans WHERE user_id=$1 AND id=$2', [userId, String(id)])) > 0;
        if (ok) await t._log(userId, 'exam.plan.delete');
        return ok;
      });
    },
    async listExamResults(userId) { return (await all('SELECT * FROM exam_results WHERE user_id=$1 ORDER BY COALESCE(taken_on, substr(created_at,1,10)), created_at, seq', [userId])).map(errow); },
    async getExamResult(userId, id) { return errow(await one('SELECT * FROM exam_results WHERE user_id=$1 AND id=$2', [userId, String(id)])); },
    async addExamResult(userId, r, max) {
      return o.tx(async (t) => {
        if (max) {
          await t._lock('exam_results', userId);
          if ((await t._one('SELECT COUNT(*) AS n FROM exam_results WHERE user_id=$1', [userId])).n >= max) throw fullError(LIMIT_MSG.examResults(max));
        }
        const id = crypto.randomUUID(), ts = now();
        await t._q('INSERT INTO exam_results (id, user_id, exam_id, taken_on, session_id, level, score, passed, cert_on, note, applied, created_at, updated_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,0,$11,$12)',
          [id, userId, r.examId, r.takenOn || null, r.sessionId || null, r.level || null, r.score == null ? null : r.score, r.passed, r.certOn || null, r.note || null, ts, ts]);
        await t._log(userId, 'exam.result.save');
        return t.getExamResult(userId, id);
      });
    },
    async updateExamResult(userId, id, r) {
      return o.tx(async (t) => {
        const ok = (await t._run('UPDATE exam_results SET exam_id=$1, taken_on=$2, session_id=$3, level=$4, score=$5, passed=$6, cert_on=$7, note=$8, updated_at=$9 WHERE user_id=$10 AND id=$11',
          [r.examId, r.takenOn || null, r.sessionId || null, r.level || null, r.score == null ? null : r.score, r.passed, r.certOn || null, r.note || null, now(), userId, String(id)])) > 0;
        if (ok) await t._log(userId, 'exam.result.save');
        return ok ? t.getExamResult(userId, id) : null;
      });
    },
    async markExamResultApplied(userId, id) { return (await run('UPDATE exam_results SET applied=1 WHERE user_id=$1 AND id=$2', [userId, String(id)])) > 0; },
    async deleteExamResult(userId, id) {
      return o.tx(async (t) => {
        const ok = (await t._run('DELETE FROM exam_results WHERE user_id=$1 AND id=$2', [userId, String(id)])) > 0;
        if (ok) await t._log(userId, 'exam.result.delete');
        return ok;
      });
    },
    async recordExamResult(userId, x) {
      return o.tx(async (t) => {
        const saved = x.resultId ? await t.updateExamResult(userId, x.resultId, x.r) : await t.addExamResult(userId, x.r, x.max);
        if (!saved || !x.apply) return { saved, version: null };
        const v = await t.saveUser(x.apply.user, 'profile.update', x.apply.detail);
        await t.markExamResultApplied(userId, saved.id);
        return { saved: await t.getExamResult(userId, saved.id), version: v };
      });
    },
  };
};
