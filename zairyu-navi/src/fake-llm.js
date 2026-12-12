// 压测用的假模型（docs/loadtest-2026-12.md 第 7 节、docs/ops.md 第 12 节）：云上压测时网页进程（ECS 的 web 任务）里的助手不调用真实的模型，
// 固定等 FAKE_LLM_MS 毫秒（默认 800）后回一句固定的话，并报一份固定的用量（按价目表算花费，和真的一样走限流和花费上限）。不花钱、不连外网。
// tools/loadtest.js 自己起的网页进程（--serve）也用这一个。
//
// 开关：LOADTEST_FAKE_LLM=1。只有压测环境能开，写错了或用错了地方就不启动（fakeLlmConfig 抛错，src/server.js 报一行原因退出）：
// - DEPLOY_ENV 必须是 loadtest（Terraform 给每个环境的任务都设 DEPLOY_ENV：正式环境是 prod，deploy/aws/envs/loadtest 是 loadtest）；
// - 不能同时配 ANTHROPIC_API_KEY（真 key 和假模型同时在，说明配错了环境）；
// - MAIL_SENDER 必须是 outbox（压测会要验证码、开关提醒，邮件只留在库里，不能真的发出去）。
// 没设或设成 0：不用假模型（正式环境的样子）。

const FAKE_TEXT = '【A】（压测用的假回答）好的。';

function fakeLlmConfig(env) {
  env = env || {};
  const v = env.LOADTEST_FAKE_LLM;
  if (v == null || v === '' || v === '0') return null;
  if (v !== '1') throw new Error('LOADTEST_FAKE_LLM 须是 1 或 0');
  if (env.DEPLOY_ENV !== 'loadtest') throw new Error('LOADTEST_FAKE_LLM=1（压测用的假模型）只能在压测环境用（DEPLOY_ENV=loadtest），现在是 DEPLOY_ENV=' + (env.DEPLOY_ENV || '（没设）'));
  if (env.ANTHROPIC_API_KEY) throw new Error('LOADTEST_FAKE_LLM=1 时不能同时配 ANTHROPIC_API_KEY（压测环境不放真的 key）');
  if ((env.MAIL_SENDER || 'outbox') !== 'outbox') throw new Error('LOADTEST_FAKE_LLM=1 时 MAIL_SENDER 须是 outbox（压测不真的发信）');
  let ms = 800;
  if (env.FAKE_LLM_MS != null && env.FAKE_LLM_MS !== '') {
    ms = Number(env.FAKE_LLM_MS);
    if (!Number.isInteger(ms) || ms < 0 || ms > 60000) throw new Error('FAKE_LLM_MS 须是 0 到 60000 的整数（毫秒）');
  }
  return { delayMs: ms };
}

// 和 src/assistant.js 的 anthropicLLM 一样的调用方式：(body, opts) → 接口的回答。用量是固定的（输入 3000、输出 200、缓存读 2500）
function fakeLlm(delayMs) {
  const ms = delayMs == null ? 800 : delayMs;
  return async () => {
    await new Promise((ok) => setTimeout(ok, ms));
    return { stop_reason: 'end_turn', content: [{ type: 'text', text: FAKE_TEXT }], usage: { input_tokens: 3000, output_tokens: 200, cache_read_input_tokens: 2500, cache_creation_input_tokens: 0 } };
  };
}

module.exports = { fakeLlmConfig, fakeLlm, FAKE_TEXT };
