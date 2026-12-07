// 按一个账号在库里的数据建规则引擎。服务器、助手、定时提醒、eval 都从这里建，保证引擎看到的是同一套数据：
// 概况、已完成的任务、选方案的条件、授权、事件（含“我已经办了”的日期）、任务标记完成的日期（done_log）。
// 以后加的表（例如缴费记录、日语考试）也只加在这里一处。
// 不经过这里的 createEngine 调用只有：取静态数据的（server.js 的 ref、billing.js、notifier.js、assistant.js 取 OPTION_PARAMS、validate.js 取积分条件）、
// forms.js 按表格里的日期单算一个期限（没有账号），以及 eval/run.js 的提示词指纹（固定的测试用户，没有库）。test/engine.test.js 查这份名单。
const createEngine = require('./engine');

function engineState(store, u, now) {
  const id = u && u.id;
  return {
    profile: u.profile, done: u.done, plan: u.plan, auth: u.auth,
    events: store && id ? store.listEvents(id) : [],
    doneLog: store && id && store.listDoneLog ? store.listDoneLog(id) : [],
    ledger: store && id && store.listLedger ? store.listLedger(id) : [],
    // 日语考试的计划和成绩（“日语考试”页、助手的 save_exam_plan、record_exam_result）
    examPlans: store && id && store.listExamPlans ? store.listExamPlans(id) : [],
    examResults: store && id && store.listExamResults ? store.listExamResults(id) : [],
    now
  };
}

function engineFor(store, u, now) { return createEngine(engineState(store, u, now)); }

module.exports = { engineState, engineFor };
