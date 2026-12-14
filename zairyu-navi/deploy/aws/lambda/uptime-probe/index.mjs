// 外部拨测（docs/ops.md 12.7 的“外部拨测”）：大阪的 Lambda（不在网站所在的东京、不在 VPC 里），EventBridge 每分钟叫一次，
// 像访问者一样经公网打 https://<域名>/api/ready 和 /api/health：DNS、证书（过期、换错了 fetch 直接失败）、ALB 的监听、东京整个区域的路，
// 哪一段坏了这里都是失败。结果写成大阪的 CloudWatch 指标（命名空间 ZairyuNavi/Probe），告警和大阪的 P1 主题在 deploy/aws/modules/zairyu/probe.tf：
// 连续 3 分钟 /api/ready 不是 200（或这个函数自己没跑、指标缺了）就叫 P1。
// 请求不带任何账号的东西（没有 Cookie、令牌、查询参数）；应用不记成功的 /api/ready、/api/health（docs/ops.md 第 2 节“请求日志”）。
// 日志一行：每项的状态码、毫秒数、出错的类别（例如 ENOTFOUND、CERT_HAS_EXPIRED、TimeoutError）、/api/ready 没过的几项（readable 一类），没有个人信息。
// 不带依赖：fetch 是 Node 自带的，CloudWatch 用 Lambda 的 Node.js 运行时自带的 @aws-sdk/client-cloudwatch（不进 package.json）。
// 改了这个文件要重新打包：node deploy/aws/lambda/build.mjs（test/deploy-aws-lambda.test.js 查包和源码一致，并换掉 deps 跑下面的 probe）。

export const NAMESPACE = 'ZairyuNavi/Probe';
export const CHECKS = [['ready', '/api/ready'], ['health', '/api/health']];

// 打一个地址：只认 200（不跟跳转：/api/ready 不该跳）；/api/ready 还要回 { ok: true }
async function one(deps, url, name, timeoutMs) {
  const t0 = deps.now();
  const r = { check: name, ok: false, status: 0, ms: 0 };
  try {
    const res = await deps.fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(timeoutMs), headers: { 'user-agent': 'zairyu-navi-probe', 'cache-control': 'no-cache' } });
    r.status = res.status;
    let body = null;
    try { body = await res.json(); } catch (e) { /* 不是 JSON（ALB 自己回的 502、503 页面一类） */ }
    r.ok = res.status === 200 && (name !== 'ready' || !!(body && body.ok === true));
    if (body && Array.isArray(body.failed) && body.failed.length) r.failed = body.failed.filter((x) => typeof x === 'string').slice(0, 8).map((x) => x.slice(0, 40));
  } catch (e) {
    r.error = String((e && e.cause && e.cause.code) || (e && e.name) || 'Error').slice(0, 60);
  }
  r.ms = Math.round(deps.now() - t0);
  return r;
}

// deps：{ fetch, now(), putMetrics(namespace, data), log(obj) }；env：PROBE_BASE_URL（https://域名）、PROBE_TIMEOUT_MS（默认 10000）
// 打不通不算这个函数出错（那是要测的结果，指标写 0）；指标写不进去才抛出去（缺数据，告警照样叫）
export async function probe(deps, env, nowMs) {
  const base = String(env.PROBE_BASE_URL || '').replace(/\/+$/, '');
  if (!/^https:\/\/[a-z0-9.-]+$/i.test(base)) throw new Error('PROBE_BASE_URL 要是 https://域名');
  const site = base.slice('https://'.length);
  const timeoutMs = Math.min(Math.max(Number(env.PROBE_TIMEOUT_MS) || 10000, 1000), 20000);
  const results = await Promise.all(CHECKS.map(([name, p]) => one(deps, base + p, name, timeoutMs)));
  const at = new Date(nowMs);
  const dims = (name) => [{ Name: 'Site', Value: site }, { Name: 'Check', Value: name }];
  const data = results.map((r) => ({ MetricName: 'ProbeOk', Dimensions: dims(r.check), Timestamp: at, Value: r.ok ? 1 : 0, Unit: 'Count' }));
  const ready = results.find((r) => r.check === 'ready');
  if (ready.status) data.push({ MetricName: 'ProbeLatencyMs', Dimensions: dims('ready'), Timestamp: at, Value: ready.ms, Unit: 'Milliseconds' });
  const out = { msg: 'probe', site, ok: results.every((r) => r.ok), results };
  try { await deps.putMetrics(NAMESPACE, data); } catch (e) {
    out.error = '写指标：' + String((e && e.name) || 'Error') + ': ' + String((e && e.message) || e).slice(0, 300);
    deps.log(out);
    throw new Error(out.error);
  }
  deps.log(out);
  return out;
}

async function awsDeps() {
  const { CloudWatchClient, PutMetricDataCommand } = await import('@aws-sdk/client-cloudwatch');
  const cw = new CloudWatchClient({ maxAttempts: 2 });
  return {
    fetch: (u, o) => fetch(u, o),
    now: () => performance.now(),
    putMetrics: (ns, data) => cw.send(new PutMetricDataCommand({ Namespace: ns, MetricData: data })),
    log: (x) => console.log(JSON.stringify(x))
  };
}

let deps;
export const handler = async () => {
  deps = deps || awsDeps();
  return probe(await deps, process.env, Date.now());
};
