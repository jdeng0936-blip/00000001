// 数据库的时间点恢复（PITR）落后多少（docs/ops.md 11.1、12.7 的“PITR 落后”）。东京的 Lambda，EventBridge 每 5 分钟叫一次。
// - 主库：DescribeDBInstances 的 LatestRestorableTime。现在减去它，就是“现在出事、做时间点恢复最多丢多久的数据”。
// - 大阪：复制过去的自动备份（大阪的 DescribeDBInstanceAutomatedBackups）的 RestoreWindow.LatestTime，东京整个用不了时能恢复到哪一刻。
// 两个落后的秒数写成 CloudWatch 的自定义指标（命名空间 ZairyuNavi/Backup，东京），告警在 deploy/aws/modules/zairyu/backup_lag.tf：
// 缺数据也算告警，所以这个函数自己挂了、没权限、被删了也会叫。CloudWatch 没有现成的这个指标（RDS 的指标里没有可恢复时间）。
// 只读这两个时间，不碰库里的数据；日志一行，只有秒数和出错的说明（AWS 返回的错误，里面没有个人信息）。
// 不带依赖：AWS SDK 用 Lambda 的 Node.js 运行时自带的 @aws-sdk/client-rds、@aws-sdk/client-cloudwatch（不进 package.json）。
// 改了这个文件要重新打包：node deploy/aws/lambda/build.mjs（test/deploy-aws-lambda.test.js 查包和源码一致，并换掉 deps 跑下面的 check）。

export const NAMESPACE = 'ZairyuNavi/Backup';

const reason = (e) => String((e && (e.name || e.code)) || 'Error') + ': ' + String((e && e.message) || e).slice(0, 300);

// deps：{ describeInstance(id), describeReplica(arn), putMetrics(namespace, data), log(obj) }；env：DB_INSTANCE_ID、REPLICA_BACKUP_ARN（不复制时空）
// 返回日志的那一行；有一项拿不到（或指标写不进去）时在写完日志以后抛出去（Lambda 记一次 Errors，指标缺了那一项，告警按缺数据算）
export async function check(deps, env, nowMs) {
  const id = env.DB_INSTANCE_ID;
  if (!id) throw new Error('没有设 DB_INSTANCE_ID');
  const at = new Date(nowMs);
  const lag = (t) => Math.max(0, Math.round((nowMs - new Date(t).getTime()) / 1000));
  const metric = (name, v) => ({ MetricName: name, Dimensions: [{ Name: 'DBInstanceIdentifier', Value: id }], Timestamp: at, Value: v, Unit: 'Seconds' });
  const out = { msg: 'backup.lag', db: id, primarySec: null, replicaSec: null, errors: [] };
  const data = [];
  try {
    const db = await deps.describeInstance(id);
    if (db && db.LatestRestorableTime) { out.primarySec = lag(db.LatestRestorableTime); data.push(metric('PrimaryRestoreLagSeconds', out.primarySec)); }
    else out.errors.push('主库没有 LatestRestorableTime（自动备份没开、刚建好还没有第一份备份，或实例不在；状态 ' + ((db && db.DBInstanceStatus) || '无') + '）');
  } catch (e) { out.errors.push('主库：' + reason(e)); }
  if (env.REPLICA_BACKUP_ARN) {
    try {
      const b = await deps.describeReplica(env.REPLICA_BACKUP_ARN);
      const t = b && b.RestoreWindow && b.RestoreWindow.LatestTime;
      if (t) { out.replicaSec = lag(t); data.push(metric('ReplicaRestoreLagSeconds', out.replicaSec)); }
      else out.errors.push('大阪的备份没有 RestoreWindow.LatestTime（复制刚开始还没有第一份，或复制停了；状态 ' + ((b && b.Status) || '无') + '）');
    } catch (e) { out.errors.push('大阪的备份：' + reason(e)); }
  }
  if (data.length) {
    try { await deps.putMetrics(NAMESPACE, data); } catch (e) { out.errors.push('写指标：' + reason(e)); }
  }
  deps.log(out);
  if (out.errors.length) throw new Error(out.errors.join('；'));
  return out;
}

// 真的在 Lambda 上跑时用的 deps（运行时自带的 SDK；本机没有这两个包，测试不走这里）
async function awsDeps(env) {
  const { RDSClient, DescribeDBInstancesCommand, DescribeDBInstanceAutomatedBackupsCommand } = await import('@aws-sdk/client-rds');
  const { CloudWatchClient, PutMetricDataCommand } = await import('@aws-sdk/client-cloudwatch');
  const rds = new RDSClient({ maxAttempts: 2 });
  const replica = new RDSClient({ region: env.REPLICA_REGION, maxAttempts: 2 });
  const cw = new CloudWatchClient({ maxAttempts: 2 });
  return {
    describeInstance: async (id) => ((await rds.send(new DescribeDBInstancesCommand({ DBInstanceIdentifier: id }))).DBInstances || [])[0],
    describeReplica: async (arn) => ((await replica.send(new DescribeDBInstanceAutomatedBackupsCommand({ DBInstanceAutomatedBackupsArn: arn }))).DBInstanceAutomatedBackups || [])[0],
    putMetrics: (ns, data) => cw.send(new PutMetricDataCommand({ Namespace: ns, MetricData: data })),
    log: (x) => console.log(JSON.stringify(x))
  };
}

let deps;
export const handler = async () => {
  deps = deps || awsDeps(process.env);
  return check(await deps, process.env, Date.now());
};
