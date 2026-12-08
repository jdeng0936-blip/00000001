// 助手的花费控制（第 0 阶段，docs/tech-stack-options.md 第四节“0. 马上”第 ④⑥ 项）。本文件只用 Node 自带的模块。
// - 价目表：每百万 token 的美元价格（Anthropic 第一方 API 的标价）。缓存写入按 5 分钟的缓存（输入价 × 1.25），缓存读取按各模型的价格。
//   价格改了要改这里，eval 的估算也用这一张（eval/run.js）。
// - 按金额的上限（环境变量，启动时检查，写错不启动）：
//   AI_DAILY_USD      全站每天（日本时间）最多花多少美元，默认 300
//   AI_MONTHLY_USD    全站每月（日本时间的日历月）最多花多少美元，默认 6000
//   AI_USER_DAILY_USD 每个账号每天最多花多少美元，默认 1
//   AI_DOWNGRADE_MODEL 全站花到上限的 AI_DOWNGRADE_AT（默认 0.8）以后改用的便宜模型（不填就不换，到上限直接停）。换用的模型要先跑过 eval。
//   AI_RESERVE_USD    每一句开始回答时先预留的花费（美元，默认 0.5，不能超过 AI_DAILY_USD），按“一句最多花多少”估。见下面“正在答的几句”。
//   到了上限：账号的额度用完返回 429，全站的用完返回 429，都带中文说明和 retry-after（到日本时间的第二天 0 点或下个月 1 日）。
// - 花费是对话结束以后才知道的：判断“有没有超”用的是已经记下的数，加上别的正在答的句子预留的数（1a 第 ④ 项，几台应用机共用一个库时也成立）：
//   · 每个账号：同一时间只答一句（store.claimChat 的租约，几台机器之间也互斥），判断时没有别的句子在答，所以每个账号最多超出一句的花费。
//   · 全站每天、每月：store.admitChat 在一把全站的锁里判断“已经记下的 + 别的正在答的句子预留的（每句 AI_RESERVE_USD）< 上限”，通过了才把这一句的预留记上。
//     没有别的句子在答时和原来一样（已经记下的 < 上限就答）。只要每一句实际花的不超过 AI_RESERVE_USD，全站最多超出一句的花费；
//     有一句花得比预留多，超出的上界再加上那一句多出来的部分（实际花费 − 预留）。快到上限、同时在答的句子多时，会比原来早一点停（差的是正在答的那几句的预留）。
//   · 记账（recordAiUsage）在放开租约之前做：有一小段时间这一句既算了预留又算了实际，只会更早停，不会多放行。
//     进程崩了的那一句：租约过期（总时限 + 60 秒）后不再算预留，它的实际花费也记不上（少记，和以前一样）。
// 默认值是给 4 人计划的上线前用的估计数，**要负责人按预算定**（docs/handoff/owner-inputs.md 第 11 节）。Anthropic 控制台另外要设花费上限和告警。
const PRICES = {
  'claude-sonnet-5-5': { input: 2, output: 10, cacheWrite: 2.5, cacheRead: 0.1 },
  'claude-opus-5-5': { input: 4, output: 20, cacheWrite: 5, cacheRead: 0.2 },
  'claude-haiku-5-5': { input: 0.1, output: 0.5, cacheWrite: 0.125, cacheRead: 0.01 }
};

// 一组用量的估算花费（美元，保留到百万分之一）。不在价目表里的模型返回 null。
function costOf(model, u) {
  const p = PRICES[model];
  if (!p || !u) return null;
  const usd = ((u.input_tokens || 0) * p.input + (u.output_tokens || 0) * p.output + (u.cache_creation_input_tokens || 0) * p.cacheWrite + (u.cache_read_input_tokens || 0) * p.cacheRead) / 1e6;
  return Math.round(usd * 1e6) / 1e6;
}
const microOf = (usd) => Math.round(usd * 1e6);

const DEFAULTS = { dailyUsd: 300, monthlyUsd: 6000, userDailyUsd: 1, downgradeModel: null, downgradeAt: 0.8, reserveUsd: 0.5 };

// env 是环境变量那样的对象；model 是助手平时用的模型（MODEL，默认 claude-sonnet-5-5）。写错了抛错（中文说明），不启动。
function aiCostConfig(env, model) {
  env = env || {};
  const usd = (name, def) => {
    const v = env[name];
    if (v == null || v === '') return def;
    const n = Number(v);
    if (!/^\d+(\.\d+)?$/.test(String(v).trim()) || !Number.isFinite(n) || n <= 0 || n > 10000000) throw new Error(name + ' 须是大于 0、不超过 10000000 的美元金额（例如 300 或 0.5）');
    return n;
  };
  const cfg = { dailyUsd: usd('AI_DAILY_USD', DEFAULTS.dailyUsd), monthlyUsd: usd('AI_MONTHLY_USD', DEFAULTS.monthlyUsd), userDailyUsd: usd('AI_USER_DAILY_USD', DEFAULTS.userDailyUsd), downgradeModel: null, downgradeAt: DEFAULTS.downgradeAt, reserveUsd: usd('AI_RESERVE_USD', DEFAULTS.reserveUsd) };
  if (cfg.monthlyUsd < cfg.dailyUsd) throw new Error('AI_MONTHLY_USD 不能小于 AI_DAILY_USD');
  if (cfg.reserveUsd > cfg.dailyUsd) throw new Error('AI_RESERVE_USD 不能大于 AI_DAILY_USD');
  if (cfg.userDailyUsd > cfg.dailyUsd) throw new Error('AI_USER_DAILY_USD 不能大于 AI_DAILY_USD');
  if (model && !PRICES[model]) throw new Error('模型 ' + model + ' 不在价目表里（src/aicost.js 的 PRICES），没法按金额控制花费：先把它的价格加进去');
  if (env.AI_DOWNGRADE_MODEL) {
    if (!PRICES[env.AI_DOWNGRADE_MODEL]) throw new Error('AI_DOWNGRADE_MODEL=' + env.AI_DOWNGRADE_MODEL + ' 不在价目表里（src/aicost.js 的 PRICES）');
    if (model && env.AI_DOWNGRADE_MODEL === model) throw new Error('AI_DOWNGRADE_MODEL 和助手平时用的模型一样，换了也省不了钱');
    cfg.downgradeModel = env.AI_DOWNGRADE_MODEL;
  }
  if (env.AI_DOWNGRADE_AT != null && env.AI_DOWNGRADE_AT !== '') {
    const a = Number(env.AI_DOWNGRADE_AT);
    if (!Number.isFinite(a) || a < 0.1 || a > 1) throw new Error('AI_DOWNGRADE_AT 须是 0.1 到 1 之间的数（全站花到上限的几成以后换便宜模型）');
    if (!cfg.downgradeModel) throw new Error('设了 AI_DOWNGRADE_AT 却没有设 AI_DOWNGRADE_MODEL');
    cfg.downgradeAt = a;
  }
  return cfg;
}

// 日本时间的日期和这个月 1 日（YYYY-MM-DD），以及到第二天 0 点、下个月 1 日 0 点还有几秒
const JST = 9 * 60 * 60 * 1000, DAY = 24 * 60 * 60 * 1000;
function jstDays(ms) {
  const day = new Date(ms + JST).toISOString().slice(0, 10);
  const d = new Date(ms + JST);
  const nextMonth = Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1) - JST;
  const nextDay = Math.floor((ms + JST) / DAY) * DAY + DAY - JST;
  return { day, monthStart: day.slice(0, 8) + '01', toNextDay: Math.max(1, Math.ceil((nextDay - ms) / 1000)), toNextMonth: Math.max(1, Math.ceil((nextMonth - ms) / 1000)) };
}

// 每一句预留的花费（百万分之一美元）。cfg 没有 reserveUsd（测试里手写的设置）时用默认值
const reserveMicroOf = (cfg) => microOf(cfg && cfg.reserveUsd != null ? cfg.reserveUsd : DEFAULTS.reserveUsd);

// 这一句该怎么办。spend：store.aiSpend 的结果（百万分之一美元），store.admitChat 另带 reserved（别的正在答的句子预留的合计，只算进全站的两项）。返回
//   { ok: true, model, downgraded }，或 { ok: false, scope: 'user' | 'day' | 'month', retryAfter（秒）, message（给用户看的中文） }
function decide(cfg, spend, model, ms) {
  const j = jstDays(ms);
  const m = (usd) => microOf(usd);
  const r = spend.reserved || 0;
  spend = { user: spend.user, day: spend.day + r, month: spend.month + r };
  if (spend.user >= m(cfg.userDailyUsd)) return { ok: false, scope: 'user', retryAfter: j.toNextDay, message: '你今天用助手的额度已经用完了（每个账号每天按费用计），日本时间明天 0 点以后恢复。期限和手续可以先看“闯关”和“提醒”页' };
  if (spend.month >= m(cfg.monthlyUsd)) return { ok: false, scope: 'month', retryAfter: j.toNextMonth, message: '助手这个月的总预算已经用完了，暂时停用，下个月 1 日（日本时间）恢复。期限和手续可以先看“闯关”和“提醒”页' };
  if (spend.day >= m(cfg.dailyUsd)) return { ok: false, scope: 'day', retryAfter: j.toNextDay, message: '助手今天的总预算已经用完了，暂时停用，日本时间明天 0 点以后恢复。期限和手续可以先看“闯关”和“提醒”页' };
  const near = cfg.downgradeModel && (spend.day >= m(cfg.dailyUsd * cfg.downgradeAt) || spend.month >= m(cfg.monthlyUsd * cfg.downgradeAt));
  return near ? { ok: true, model: cfg.downgradeModel, downgraded: true } : { ok: true, model, downgraded: false };
}

// 换成便宜模型时附在回答后面的一句说明
const DOWNGRADE_NOTICE = '今天用的人多，助手临时换成了简化的模型，回答可能简短一些；要紧的事请以官方说明为准。';

module.exports = { PRICES, costOf, microOf, aiCostConfig, decide, reserveMicroOf, jstDays, DEFAULTS, DOWNGRADE_NOTICE };
