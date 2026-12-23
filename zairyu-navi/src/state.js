// 按一个账号在库里的数据建规则引擎。服务器、助手、定时提醒、eval 都从这里建，保证引擎看到的是同一套数据：
// 概况、已完成的任务、选方案的条件、授权、事件（含“我已经办了”的日期）、任务标记完成的日期（done_log）、“今年不用提醒”的几件（reminder_mutes）。
// 以后加的表（例如缴费记录、日语考试）也只加在这里一处。
// 不经过这里的 createEngine 调用只有：取静态数据的（server.js 的 ref、billing.js、notifier.js、assistant.js 取 OPTION_PARAMS、validate.js 取积分条件）、
// forms.js 按表格里的日期单算一个期限（没有账号），以及 eval/run.js 的提示词指纹（固定的测试用户，没有库）。test/engine.test.js 查这份名单。
const createEngine = require('./engine');

// store 的方法都返回 Promise（见 src/store.js 开头），所以 engineState 和 engineFor 也是异步的。几张表一起读（store-pg 时可以并行）。
// store 为空（没有库，例如 eval 的提示词指纹）时这几项都是空的。
async function engineState(store, u, now) {
  const id = u && u.id;
  const read = (k) => (store && id && store[k] ? store[k](id) : []);
  // 日语考试的计划和成绩：“日语考试”页、助手的 save_exam_plan、record_exam_result
  const [events, doneLog, ledger, examPlans, examResults, mutes] = await Promise.all(['listEvents', 'listDoneLog', 'listLedger', 'listExamPlans', 'listExamResults', 'listReminderMutes'].map(read));
  return stateOf(u, { events, doneLog, ledger, examPlans, examResults, mutes }, now);
}
// 账号和几张表的行 → 引擎的输入（上面的 engineState 和下面一批一批的 engineStates 共用）
const stateOf = (u, t, now) => ({ profile: u.profile, done: u.done, plan: u.plan, auth: u.auth, events: t.events, doneLog: t.doneLog, ledger: t.ledger, examPlans: t.examPlans, examResults: t.examResults, mutes: t.mutes, now });

async function engineFor(store, u, now) { return createEngine(await engineState(store, u, now)); }

// 一批账号（定时提醒按页处理，src/scheduler.js）：store.reminderStates 每张表一条语句读这一批，结果和逐个 engineState 的一样。
// 返回和 ids 一样长的数组：{ user, sends, engine() }（engine() 才建引擎：一个账号建不成只影响它自己），账号已经不在的是 null。
// sends：提醒的账本里到期日在今天（日本时间）以后的几行 { rkey, due, stage, status }，定时提醒用它跳过已经占过的（不交给引擎）
async function engineStates(store, ids, now) {
  const today = new Date((now == null ? Date.now() : new Date(now).getTime()) + 9 * 60 * 60 * 1000).toISOString().slice(0, 10);
  return (await store.reminderStates(ids, today)).map((r) => (r ? { user: r.user, sends: r.sends, engine: () => createEngine(stateOf(r.user, r, now)) } : null));
}

module.exports = { engineState, engineFor, engineStates };
