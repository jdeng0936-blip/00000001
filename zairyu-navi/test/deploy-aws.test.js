// deploy/aws（Terraform，docs/ops.md 第 12 节）里和隐私政策、安全要求直接相关的设置：不连网、不要 terraform，按文字查。
// 真正的语法和取值检查是 terraform validate、terraform test（离线的假 provider）和 checkov，见第 12 节“验证过的”；
// 这里守住的是“有人改了一个数，测试马上红”：备份 14 天、不留快照、多区域密钥加密、强制 TLS、日志不超过 90 天、
// 只用东京和大阪、Terraform 里没有密钥的值、正式环境必须有证书和删除保护、假模型只在压测环境。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const AWS = path.join(__dirname, '..', 'deploy', 'aws');
const JAPAN = ['ap-northeast-1', 'ap-northeast-3'];
const walk = (d, ext) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.name === '.terraform' ? [] : e.isDirectory() ? walk(path.join(d, e.name), ext) : e.name.endsWith(ext) ? [path.join(d, e.name)] : []));
// 去掉注释（整行的 # 和 //，以及行尾的 #；字符串里没有 #）
const code = (f) => fs.readFileSync(f, 'utf8').split('\n').filter((l) => !/^\s*(#|\/\/)/.test(l)).map((l) => l.replace(/\s+#.*$/, '')).join('\n');
const tf = (rel) => code(path.join(AWS, rel));
const TF = walk(AWS, '.tf');
const all = TF.map((f) => ({ f: path.relative(AWS, f), s: code(f) }));
// 一个块（resource "类型" "名字" { … }）的文字：按大括号配对
function block(src, header) {
  const i = src.indexOf(header);
  assert.ok(i >= 0, '找不到 ' + header);
  let depth = 0;
  for (let j = src.indexOf('{', i); j < src.length; j++) {
    if (src[j] === '{') depth++;
    if (src[j] === '}' && --depth === 0) return src.slice(i, j + 1);
  }
  throw new Error('没配对：' + header);
}
const attr = (src, name) => { const m = new RegExp('^\\s*' + name + '\\s*=\\s*(.+)$', 'm').exec(src); return m ? m[1].trim() : null; };

test('有这些文件：模块、三个环境（各带锁文件）、建状态桶、脚本、RDS 的根证书包', () => {
  for (const f of ['modules/zairyu/rds.tf', 'modules/zairyu/kms.tf', 'modules/zairyu/ecs.tf', 'modules/zairyu/alb.tf', 'modules/zairyu/alarms.tf', 'modules/zairyu/secrets.tf', 'modules/zairyu/network.tf', 'bootstrap/main.tf', 'envs/prod/main.tf', 'envs/loadtest/main.tf', 'envs/osaka-drill/main.tf', 'loadtest.sh', 'run-task.sh', 'build-image.sh', 'secret.sh', 'fetch-rds-ca.sh', 'ca/rds-ca.pem', 'ca/SHA256SUMS', '.checkov.yaml']) {
    assert.ok(fs.existsSync(path.join(AWS, f)), f);
  }
  for (const d of ['bootstrap', 'envs/prod', 'envs/loadtest', 'envs/osaka-drill']) {
    const lock = fs.readFileSync(path.join(AWS, d, '.terraform.lock.hcl'), 'utf8');
    assert.match(lock, /provider "registry\.terraform\.io\/hashicorp\/aws" \{\n\s+version\s+= "6\.74\.0"/, d);
    assert.ok((lock.match(/"h1:[A-Za-z0-9+/=]{44}"/g) || []).length >= 3, d + '：三个平台的哈希（linux_amd64、linux_arm64、darwin_arm64）');
  }
  assert.ok(!fs.existsSync(path.join(AWS, 'modules', 'zairyu', '.terraform.lock.hcl')), '模块不带锁文件（锁在根配置里）');
});

test('provider 固定到一个版本；Terraform 1.11 以上（S3 后端自带锁）', () => {
  for (const { f, s } of all) {
    for (const m of s.matchAll(/source\s*=\s*"hashicorp\/aws"\s*\n\s*version\s*=\s*"([^"]+)"/g)) assert.equal(m[1], '6.74.0', f + ' 的 aws provider 要写死版本');
    const rv = /required_version\s*=\s*"([^"]+)"/.exec(s);
    if (rv) assert.equal(rv[1], '>= 1.11.0', f);
  }
  for (const d of ['envs/prod', 'envs/loadtest', 'envs/osaka-drill']) assert.match(tf(d + '/main.tf'), /backend "s3" \{\}/, d + ' 的状态放 S3');
  for (const d of ['envs/prod', 'envs/loadtest', 'envs/osaka-drill']) assert.match(fs.readFileSync(path.join(AWS, d, 'backend.hcl.example'), 'utf8'), /^use_lockfile = true$/m);
});

test('只用东京和大阪：所有写出来的区域都在日本，模块在 plan 时也查', () => {
  for (const { f, s } of all) {
    for (const m of s.matchAll(/\b(?:us|eu|ap|sa|ca|me|af|il|mx|cn)-[a-z]+-\d\b/g)) assert.ok(JAPAN.includes(m[0]), f + ' 里有日本以外的区域：' + m[0]);
    for (const m of s.matchAll(/^\s*region\s*=\s*"([^"]+)"/mg)) assert.ok(JAPAN.includes(m[1]), f + '：' + m[1]);
  }
  const main = tf('modules/zairyu/main.tf');
  assert.match(main, /japan = \["ap-northeast-1", "ap-northeast-3"\]/);
  assert.match(main, /contains\(local\.japan, local\.region\) && contains\(local\.japan, data\.aws_region\.backup\.region\)/);
  assert.match(tf('modules/zairyu/ecr.tf'), /contains\(local\.japan, var\.ecr_replication_region\)/, '镜像只复制到日本');
  assert.match(tf('envs/prod/main.tf'), /region\s+= "ap-northeast-1"/); assert.match(tf('envs/osaka-drill/main.tf'), /region\s+= "ap-northeast-3"/);
});

test('数据库：正式环境备份和时间点恢复 14 天、复制到大阪也是 14 天；不留最终快照、删实例时删自动备份；不建手动快照', () => {
  const prod = block(tf('envs/prod/main.tf'), 'module "zairyu"');
  assert.equal(attr(prod, 'db_backup_retention_days'), '14');
  assert.equal(attr(prod, 'backup_replication'), 'true');
  const rds = tf('modules/zairyu/rds.tf');
  const db = block(rds, 'resource "aws_db_instance" "main"');
  assert.equal(attr(db, 'backup_retention_period'), 'var.db_backup_retention_days');
  assert.equal(attr(db, 'skip_final_snapshot'), 'true');
  assert.equal(attr(db, 'delete_automated_backups'), 'true');
  assert.equal(attr(db, 'final_snapshot_identifier'), null);
  const rep = block(rds, 'resource "aws_db_instance_automated_backups_replication" "backup"');
  assert.equal(attr(rep, 'retention_period'), 'var.db_backup_retention_days');
  assert.equal(attr(rep, 'provider'), 'aws.backup');
  // 变量本身只收 1 到 14：哪个环境都不能设得更长
  assert.match(block(tf('modules/zairyu/variables.tf'), 'variable "db_backup_retention_days"'), /var\.db_backup_retention_days >= 1 && var\.db_backup_retention_days <= 14/);
  for (const { f, s } of all) {
    assert.doesNotMatch(s, /resource "aws_db_snapshot"|resource "aws_db_snapshot_copy"|resource "aws_backup_plan"/, f + '：不建手动快照和 AWS Backup 的计划（14 天以外的副本）');
    for (const m of s.matchAll(/db_backup_retention_days\s*=\s*(\d+)/g)) assert.ok(+m[1] <= 14, f);
  }
  // 正式环境的 guards 也要求 14 天和复制
  assert.match(tf('modules/zairyu/main.tf'), /var\.environment != "prod" \|\| \(var\.db_multi_az && var\.db_deletion_protection && var\.backup_replication && var\.db_backup_retention_days == 14/);
});

test('加密：存储、Performance Insights、主账号密钥都用客户管理的多区域密钥；正式环境在大阪有副本，复制的备份用副本加密', () => {
  const kms = tf('modules/zairyu/kms.tf');
  const key = block(kms, 'resource "aws_kms_key" "main"');
  assert.equal(attr(key, 'multi_region'), 'true'); assert.equal(attr(key, 'enable_key_rotation'), 'true');
  const rep = block(kms, 'resource "aws_kms_replica_key" "backup"');
  assert.equal(attr(rep, 'provider'), 'aws.backup'); assert.equal(attr(rep, 'primary_key_arn'), 'aws_kms_key.main[0].arn');
  const db = block(tf('modules/zairyu/rds.tf'), 'resource "aws_db_instance" "main"');
  assert.equal(attr(db, 'storage_encrypted'), 'true');
  for (const a of ['kms_key_id', 'performance_insights_kms_key_id', 'master_user_secret_kms_key_id']) assert.equal(attr(db, a), 'local.kms_key_arn', a);
  assert.match(block(tf('modules/zairyu/rds.tf'), 'resource "aws_db_instance_automated_backups_replication" "backup"'), /kms_key_id\s+= var\.create_kms_key \? aws_kms_replica_key\.backup\[0\]\.arn/);
  // 日志组、密钥、SNS、ECR 也加密（大阪的日志组、主题用大阪的副本密钥：KMS 的密钥只在自己的区域用）
  for (const { f, s } of all) {
    for (const m of s.matchAll(/resource "aws_cloudwatch_log_group" "[^"]+"/g)) {
      const b = block(s, m[0]);
      assert.match(b, attr(b, 'provider') === 'aws.backup' ? /kms_key_id\s+= local\.backup_kms_key_arn/ : /kms_key_id\s+= local\.kms_key_arn/, f + ' ' + m[0]);
    }
    for (const m of s.matchAll(/resource "aws_sns_topic" "[^"]+"/g)) {
      const b = block(s, m[0]);
      assert.equal(attr(b, 'kms_master_key_id'), attr(b, 'provider') === 'aws.backup' ? 'local.backup_kms_key_arn' : 'local.kms_key_arn', f + ' ' + m[0]);
    }
    for (const m of s.matchAll(/resource "aws_secretsmanager_secret" "[^"]+"/g)) assert.match(block(s, m[0]), /kms_key_id\s+= local\.kms_key_arn/, f + ' ' + m[0]);
  }
});

test('TLS：参数组 rds.force_ssl=1；慢查询的日志不带参数的值；镜像里的根证书包和 SHA256SUMS 对得上，连接串一律 verify-full', () => {
  const rds = tf('modules/zairyu/rds.tf');
  const params = {};
  for (const m of rds.matchAll(/parameter \{\s*name\s*=\s*"([^"]+)"\s*value\s*=\s*"?([^"\n]+)"?/g)) params[m[1]] = m[2];
  assert.equal(params['rds.force_ssl'], '1');
  assert.equal(params.idle_in_transaction_session_timeout, '60000');
  assert.equal(params.log_min_duration_statement, '1000');
  assert.equal(params.log_parameter_max_length, '0', '慢查询的日志里不写绑定的参数（邮箱、令牌的哈希）');
  assert.equal(params.log_parameter_max_length_on_error, '0');
  assert.equal(params.log_error_verbosity, 'terse', '出错的日志不带 DETAIL（违反约束时 DETAIL 里是整行或键的值，例如邮箱）');
  assert.equal(params.log_connections, '1'); assert.equal(params.log_disconnections, '1');
  assert.equal(params.shared_preload_libraries, 'pg_stat_statements');
  const db = block(rds, 'resource "aws_db_instance" "main"');
  assert.equal(attr(db, 'publicly_accessible'), 'false'); assert.equal(attr(db, 'ca_cert_identifier'), '"rds-ca-rsa2048-g1"');
  assert.equal(attr(db, 'engine_version'), '"16"'); assert.equal(attr(db, 'auto_minor_version_upgrade'), 'true');
  assert.equal(attr(db, 'manage_master_user_password'), 'true');
  assert.match(tf('modules/zairyu/main.tf'), /tls_params = "sslmode=verify-full&sslrootcert=\$\{local\.ca_path\}"/);
  assert.match(tf('modules/zairyu/main.tf'), /ca_path\s+= "\/etc\/zairyu\/rds-ca\.pem"/);
  // 包是东京、大阪两个区域的连在一起，各 3 张根证书；切开以后和下载时记下的校验值一样
  const pem = fs.readFileSync(path.join(AWS, 'ca', 'rds-ca.pem'), 'utf8');
  const ends = [...pem.matchAll(/-----END CERTIFICATE-----\n/g)];
  assert.equal(ends.length, 6);
  const cut = ends[2].index + ends[2][0].length;
  const sums = Object.fromEntries(fs.readFileSync(path.join(AWS, 'ca', 'SHA256SUMS'), 'utf8').trim().split('\n').map((l) => l.split(/\s+/).reverse()));
  const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
  assert.equal(sha(pem.slice(0, cut)), sums['ap-northeast-1-bundle.pem']);
  assert.equal(sha(pem.slice(cut)), sums['ap-northeast-3-bundle.pem']);
  for (const c of pem.match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g)) {
    const x = new crypto.X509Certificate(c);
    assert.match(x.subject, /CN=Amazon RDS ap-northeast-[13] Root CA/); assert.ok(x.ca);
    assert.ok(new Date(x.validTo) > new Date('2060-01-01'), '根证书的有效期到 2061 年以后');
  }
});

test('日志最多留 90 天（隐私政策第 2 条）：CloudWatch 日志组按变量 60 天（删除有延迟），变量不收 60 以上的；ALB 不写访问日志', () => {
  for (const { f, s } of all) {
    for (const m of s.matchAll(/retention_in_days\s*=\s*(\S+)/g)) {
      if (/^\d+$/.test(m[1])) assert.ok(+m[1] <= 60, f + '：' + m[1]); else assert.equal(m[1], 'var.log_retention_days', f);
    }
  }
  const v = block(tf('modules/zairyu/variables.tf'), 'variable "log_retention_days"');
  assert.equal(attr(v, 'default'), '60');
  const allowed = /contains\(\[([\d, ]+)\], var\.log_retention_days\)/.exec(v)[1].split(',').map(Number);
  assert.ok(Math.max(...allowed) <= 60 && !allowed.includes(90));
  // RDS 导出的日志组先自己建（带期限）；ALB 的访问日志关着
  assert.match(tf('modules/zairyu/rds.tf'), /name\s+= "\/aws\/rds\/instance\/\$\{var\.name\}\/\$\{each\.key\}"/);
  assert.match(block(tf('modules/zairyu/alb.tf'), 'resource "aws_lb" "main"'), /access_logs \{\s*bucket\s*= ""\s*enabled = false\s*\}/);
  for (const { f, s } of all) assert.doesNotMatch(s, /resource "aws_flow_log"/, f + '：流日志里有访问者的地址，开的话要按 60 天');
});

test('Terraform 里没有密钥的值：不写 secret_string、不建密钥的版本、没有密码的字面量；主账号密码由 RDS 自己管', () => {
  for (const { f, s } of all) {
    assert.doesNotMatch(s, /aws_secretsmanager_secret_version|secret_string|secret_binary/, f);
    assert.doesNotMatch(s, /^\s*(password|master_password|master_user_password)\s*=/m, f);
    assert.doesNotMatch(s, /sk-ant-|AKIA[0-9A-Z]{16}|BEGIN (RSA |EC )?PRIVATE KEY/, f);
    assert.doesNotMatch(s, /aws_ssm_parameter/, f + '：机密不放 SSM 参数（状态里会有值）');
  }
  // app_env 不收机密
  const v = block(tf('modules/zairyu/variables.tf'), 'variable "app_env"');
  for (const k of ['DATABASE_URL', 'MIGRATOR_URL', 'ANTHROPIC_API_KEY', 'ADMIN_TOKENS', 'MAIL_HTTP_KEY', 'SMTP_PASS', 'PGPASSWORD', 'LOADTEST_FAKE_LLM', 'DEPLOY_ENV']) assert.ok(v.includes('"' + k + '"'), 'app_env 不能设 ' + k);
  // 示例的 tfvars 里没有机密的名字
  for (const f of walk(AWS, '.example')) assert.doesNotMatch(fs.readFileSync(f, 'utf8'), /ANTHROPIC_API_KEY|ADMIN_TOKENS|DATABASE_URL|password/i, f);
  // 任务执行角色只能读列出来的那几个密钥（不是 *）
  assert.match(tf('modules/zairyu/iam.tf'), /sid\s+= "Secrets"\s*actions\s+= \["secretsmanager:GetSecretValue"\]\s*resources = each\.value/);
});

test('正式环境：必须有证书（没有就不让 apply）、80 只跳 443、删除保护、多可用区、X-Forwarded-For 追加、不用假模型', () => {
  const prod = block(tf('envs/prod/main.tf'), 'module "zairyu"');
  for (const [k, v] of [['environment', '"prod"'], ['db_multi_az', 'true'], ['db_deletion_protection', 'true'], ['alb_deletion_protection', 'true'], ['allow_plain_http', 'false'], ['alb_internal', 'false'], ['alb_xff_mode', '"append"'], ['assistant_enabled', 'true']]) assert.equal(attr(prod, k), v, k);
  assert.equal(attr(prod, 'fake_llm'), null, '正式环境不提假模型');
  // 域名必填（没有默认值，写空串过不了校验）
  const dn = block(tf('envs/prod/variables.tf'), 'variable "domain_name"');
  assert.equal(attr(dn, 'default'), null); assert.match(dn, /validation \{/);
  const main = tf('modules/zairyu/main.tf');
  assert.match(main, /!var\.allow_plain_http && !var\.alb_internal && var\.alb_xff_mode == "append" && !var\.fake_llm && local\.https\)/);
  const alb = tf('modules/zairyu/alb.tf');
  assert.match(block(alb, 'resource "aws_lb_listener" "http"'), /condition\s+= local\.https \|\| \(var\.allow_plain_http && var\.alb_internal && var\.environment != "prod"\)/);
  assert.match(block(alb, 'resource "aws_lb_listener" "http"'), /type = "redirect"[\s\S]*protocol\s+= "HTTPS"/);
  assert.match(block(alb, 'resource "aws_lb_listener" "https"'), /ssl_policy\s+= "ELBSecurityPolicy-TLS13-1-2-Res-2021-06"/);
  const lb = block(alb, 'resource "aws_lb" "main"');
  assert.equal(attr(lb, 'drop_invalid_header_fields'), 'true'); assert.equal(attr(lb, 'enable_xff_client_port'), 'false');
  assert.equal(attr(lb, 'xff_header_processing_mode'), 'var.alb_xff_mode');
  assert.match(main, /var\.alb_xff_mode == "append" \|\| var\.environment == "loadtest"/, 'preserve 只给压测');
});

test('应用和 ALB 对得上：TRUST_PROXY=1、自己生成请求编号、空闲连接比 ALB 长、停机时限、健康检查 /api/ready、助手一轮答得完', () => {
  const ecs = tf('modules/zairyu/ecs.tf');
  const env = block(ecs, 'app_environment = merge(');
  for (const [k, v] of [['TRUST_PROXY', '"1"'], ['PROXY_REQUEST_ID', '"0"'], ['JOBS_IN_WEB', '"0"'], ['PG_MIGRATE', '"0"'], ['DEPLOY_ENV', 'var.environment'], ['KEEPALIVE_TIMEOUT_MS', 'tostring(local.keepalive)']]) assert.equal(attr(env, k), v, k);
  const main = tf('modules/zairyu/main.tf');
  assert.match(main, /keepalive\s+= \(var\.alb_idle_timeout \+ 10\) \* 1000/);
  assert.match(main, /stop_secs\s+= ceil\(var\.shutdown_timeout_ms \/ 1000\) \+ 10/);
  const v = tf('modules/zairyu/variables.tf');
  const idle = +attr(block(v, 'variable "alb_idle_timeout"'), 'default'), dereg = +attr(block(v, 'variable "deregistration_delay"'), 'default'), shut = +attr(block(v, 'variable "shutdown_timeout_ms"'), 'default');
  const { CHAT_DEADLINE_MS } = require('../src/assistant');
  assert.ok(idle * 1000 > CHAT_DEADLINE_MS, 'ALB 的空闲超时比助手一轮长');
  assert.ok((idle + 10) * 1000 <= 290000, 'KEEPALIVE_TIMEOUT_MS 在应用允许的范围里');
  assert.ok(dereg * 1000 + shut >= CHAT_DEADLINE_MS, '摘下后等的时间加停机收尾不短于助手一轮');
  assert.equal(shut, 25000);
  const tg = block(tf('modules/zairyu/alb.tf'), 'resource "aws_lb_target_group" "web"');
  assert.match(tg, /path\s+= "\/api\/ready"/);
  // 容器加固（和 compose.yaml 对应）
  const hard = block(ecs, 'hardening = {');
  for (const [k, val] of [['user', '"1000:1000"'], ['readonlyRootFilesystem', 'true'], ['privileged', 'false'], ['initProcessEnabled', 'true'], ['stopTimeout', 'local.stop_secs']]) assert.equal(attr(hard, k), val, k);
  assert.match(hard, /capabilities\s+= \{ drop = \["ALL"\], add = \[\] \}/);
  assert.match(hard, /containerPath = "\/tmp", readOnly = false/);
  // 任务没有 AWS 的角色（应用不调 AWS 的接口）
  assert.doesNotMatch(ecs, /task_role_arn/);
});

test('假模型只在压测环境：压测环境开着、没有 Anthropic 的 key；模块和应用两边都拒绝在别处开', () => {
  const lt = block(tf('envs/loadtest/main.tf'), 'module "zairyu"');
  assert.equal(attr(lt, 'environment'), '"loadtest"'); assert.equal(attr(lt, 'fake_llm'), 'true'); assert.equal(attr(lt, 'assistant_enabled'), 'false');
  assert.equal(attr(lt, 'mail_sender'), '"outbox"'); assert.equal(attr(lt, 'db_deletion_protection'), 'false'); assert.equal(attr(lt, 'db_multi_az'), 'false');
  assert.match(lt, /CHAT_DAILY_MAX\s+= "1000000"/);
  assert.match(tf('modules/zairyu/main.tf'), /!var\.fake_llm \|\| \(var\.environment == "loadtest" && !var\.assistant_enabled && var\.mail_sender == "outbox"\)/);
  assert.match(tf('modules/zairyu/ecs.tf'), /var\.fake_llm \? \{\s*LOADTEST_FAKE_LLM = "1"/);
  for (const d of ['envs/prod', 'envs/osaka-drill']) assert.doesNotMatch(tf(d + '/main.tf'), /fake_llm|LOADTEST_FAKE_LLM/, d);
  const { fakeLlmConfig } = require('../src/fake-llm');
  assert.throws(() => fakeLlmConfig({ LOADTEST_FAKE_LLM: '1', DEPLOY_ENV: 'prod' }));
});

test('脚本：都 set -euo pipefail，不在命令行上放密钥；压测脚本走完第 7 节的步骤', () => {
  for (const f of walk(AWS, '.sh')) {
    const s = fs.readFileSync(f, 'utf8');
    assert.match(s, /^#!\/usr\/bin\/env bash\n/, f); assert.match(s, /^set -euo pipefail$/m, f);
    assert.doesNotMatch(s, /--secret-string "\$/, f + '：密钥的值用 file:// 交给 aws CLI，不放在命令行参数里');
    assert.ok(fs.statSync(f).mode & 0o100, f + ' 可执行');
  }
  const lt = fs.readFileSync(path.join(AWS, 'loadtest.sh'), 'utf8');
  for (const step of ['up)', 'prepare)', 'gen)', 'explain)', 'jobs)', 'run)', 'cold)', 'collect)', 'teardown)']) assert.ok(lt.includes('\n  ' + step), step);
  assert.match(lt, /tools\/gen-dataset\.js/); assert.match(lt, /pg-scale\.js explain/); assert.match(lt, /pg-scale\.js jobs --undo-remind/);
  assert.match(lt, /POOL="\$\{POOL:-300000\}"/); assert.match(lt, /reboot-db-instance/); assert.match(lt, /tf destroy/);
  // 顺序：up 只建环境和填密钥（已经有值的不动，能重跑）；镜像推好以后 prepare 才建账号、迁移
  const body = (step) => lt.slice(lt.indexOf('\n  ' + step), lt.indexOf(';;', lt.indexOf('\n  ' + step)));
  assert.doesNotMatch(body('up)'), /run-task\.sh/, 'up 时还没有镜像，不跑一次性任务');
  assert.match(body('up)'), /filled app_database_url && filled migrator_url/);
  assert.match(body('prepare)'), /has_image[\s\S]*run-task\.sh" loadtest bootstrap[\s\S]*run-task\.sh" loadtest migrate/);
  // 每秒 2,000 次：默认 4 个网页任务、发压 3 个线程；collect 也存 web、worker、发压任务的 CPU
  assert.match(body('run)'), /scale "\$\{WEB:-4\}" 1/); assert.match(body('run)'), /GEN_THREADS="\$\{GEN_THREADS:-3\}"/);
  assert.match(body('collect)'), /AWS\/ECS CPUUtilization/); assert.match(body('collect)'), /TaskDefinitionFamily/);
  // teardown 先停掉还在跑的一次性任务（不然集群和子网删不掉）；run-task.sh 被中断时也停掉任务
  assert.match(body('teardown)'), /list-tasks[\s\S]*--started-by zairyu-ops[\s\S]*stop-task[\s\S]*tasks-stopped[\s\S]*tf destroy/);
  assert.match(fs.readFileSync(path.join(AWS, 'run-task.sh'), 'utf8'), /trap '[^']*stop-task[^']*' INT TERM HUP/);
  // 压测工具用 migrator 连库（应用的表归它，RDS 的主账号读不了），不给主账号的密码；建账号的任务在压测环境给 migrator 看统计的权限
  const ecs = tf('modules/zairyu/ecs.tf');
  assert.match(ecs, /loadtest_secrets = \[\{ name = "DATABASE_URL", valueFrom = local\.secret_arn\.migrator_url \}\]/);
  assert.doesNotMatch(block(ecs, 'resource "aws_ecs_task_definition" "loadtest"'), /PGPASSWORD|master_secret|db_admin/);
  assert.match(tf('modules/zairyu/iam.tf'), /local\.loadtest \? \{ loadtest = \[local\.secret_arn\.migrator_url\] \}/);
  assert.match(ecs, /local\.loadtest \? \[\{ name = "DEPLOY_ENV", value = var\.environment \}, \{ name = "LOADTEST_STATS_GRANTS", value = "1" \}\] : \[\]/);
  // 锁文件补了哈希时照样能构建（镜像里不带它），别的改动照旧拒绝
  assert.match(fs.readFileSync(path.join(AWS, 'build-image.sh'), 'utf8'), /status --porcelain -- ':\/' ':\(top,exclude,glob\)\*\*\/\.terraform\.lock\.hcl'/);
});

test('密钥策略只给真的在用的服务：CloudWatch Logs、CloudWatch 告警和 RDS 事件（往加密的 SNS 发）；预算、EventBridge 不在里面', () => {
  const kms = tf('modules/zairyu/kms.tf'), alarms = tf('modules/zairyu/alarms.tf'), probe = tf('modules/zairyu/probe.tf');
  const services = (src) => [...src.matchAll(/type\s+= "Service"\s*identifiers = \[([^\]]+)\]/g)].map((m) => m[1].split(',').map((x) => x.trim().replace(/"/g, '')));
  assert.deepEqual(services(kms), [['logs.${each.key}.amazonaws.com'], ['cloudwatch.amazonaws.com', 'events.rds.amazonaws.com']]);
  assert.deepEqual(services(alarms), [['cloudwatch.amazonaws.com', 'events.rds.amazonaws.com']]);
  assert.deepEqual(services(probe), [['cloudwatch.amazonaws.com']], '大阪的 P1 主题只收 CloudWatch 告警');
  for (const { f, s: src } of all) assert.doesNotMatch(src, /budgets\.amazonaws\.com/, f);
  // 注释和代码一致：有 EventBridge 的定时规则时，密钥策略上面的说明不能还写着“没有 EventBridge 规则”
  if (/resource "aws_cloudwatch_event_rule"/.test(probe)) assert.doesNotMatch(kms, /没有 EventBridge 规则/, 'kms.tf 的注释过时了');
  // EventBridge 只出现在“定时规则叫检查用的 Lambda”的授权里（只认那一条规则、本账号），不进密钥策略和主题策略
  for (const { f, s: src } of all) {
    for (const m of src.matchAll(/"events\.amazonaws\.com"/g)) {
      const head = src.lastIndexOf('resource "', m.index);
      const b = block(src, src.slice(head, src.indexOf('{', head)).trim());
      assert.match(b, /^resource "aws_lambda_permission"/, f + '：EventBridge 只能叫函数');
      assert.match(b, /source_arn\s+= aws_cloudwatch_event_rule\.[a-z_]+\[0\]\.arn/, f); assert.match(b, /source_account = local\.account_id/, f);
    }
  }
  // 预算只发邮件（不经 SNS），所以不用给它
  assert.doesNotMatch(block(alarms, 'resource "aws_budgets_budget" "monthly"'), /subscriber_sns_topic_arns/);
});

test('数据库的其余几项：不进收费的延长支持；增强监控的日志组 RDSOSMetrics 自己建（加密、有期限），只在一个环境；突发型的库有 CPU 积分的告警', () => {
  const rds = tf('modules/zairyu/rds.tf');
  assert.match(rds, /engine_lifecycle_support = var\.db_extended_support \? "open-source-rds-extended-support" : "open-source-rds-extended-support-disabled"/);
  assert.equal(attr(block(tf('modules/zairyu/variables.tf'), 'variable "db_extended_support"'), 'default'), 'false');
  const os = block(rds, 'resource "aws_cloudwatch_log_group" "rds_os_metrics"');
  assert.match(os, /name\s+= "RDSOSMetrics"/); assert.match(os, /count\s+= var\.db_enhanced_monitoring \? 1 : 0/);
  assert.match(rds, /monitoring_interval\s+= var\.db_enhanced_monitoring \? 60 : 0/);
  for (const d of ['envs/loadtest', 'envs/osaka-drill']) assert.match(tf(d + '/main.tf'), /db_enhanced_monitoring = false/, d + '：区域共用的日志组只归正式环境');
  assert.doesNotMatch(tf('envs/prod/main.tf'), /db_enhanced_monitoring/);
  const credits = block(tf('modules/zairyu/alarms.tf'), 'resource "aws_cloudwatch_metric_alarm" "db_cpu_credits"');
  assert.match(credits, /count\s+= startswith\(var\.db_instance_class, "db\.t"\) \? 1 : 0/); assert.match(credits, /metric_name\s+= "CPUSurplusCreditsCharged"/);
});

test('app_env 不收能绕过 verify-full 的环境变量（NODE_*、libpq 的 PGHOST 一类、OpenSSL 的）', () => {
  const v = block(tf('modules/zairyu/variables.tf'), 'variable "app_env"');
  const re = new RegExp(/regex\("([^"]+)", k\)/.exec(v)[1].replace(/\\\\/g, '\\'));
  for (const k of ['NODE_TLS_REJECT_UNAUTHORIZED', 'NODE_OPTIONS', 'NODE_EXTRA_CA_CERTS', 'PGSSLMODE', 'PGHOST', 'PGSSLROOTCERT', 'OPENSSL_CONF', 'SSL_CERT_FILE']) assert.ok(re.test(k), k);
  for (const k of ['PG_POOL_MAX', 'PG_SCHEMA', 'PGBOSS_SCHEMA', 'APP_URL', 'CHAT_DAILY_MAX']) assert.ok(!re.test(k), k);
});

// docs/ops.md 12.7 的三样：外部拨测（大阪）、PITR 落后、worker 卡住。只在正式环境开；告警的级别、缺数据算不算、权限最小
test('外部拨测、PITR 落后、worker 卡住：正式环境必须开（guards），压测和演练不开', () => {
  const prod = block(tf('envs/prod/main.tf'), 'module "zairyu"');
  for (const k of ['uptime_probe', 'backup_lag_check', 'job_stall_alarms']) {
    assert.equal(attr(prod, k), 'true', k);
    for (const d of ['envs/loadtest', 'envs/osaka-drill']) assert.doesNotMatch(tf(d + '/main.tf'), new RegExp(k), d + ' 不开 ' + k);
    assert.equal(attr(block(tf('modules/zairyu/variables.tf'), 'variable "' + k + '"'), 'default'), 'false', k + ' 默认不开');
  }
  const main = tf('modules/zairyu/main.tf');
  assert.match(main, /var\.environment != "prod" \|\| \(var\.uptime_probe && var\.backup_lag_check && var\.job_stall_alarms\)/);
  assert.match(main, /!var\.uptime_probe \|\| \(var\.domain_name != "" && local\.https && var\.backup_replication && var\.create_kms_key\)/);
});

test('外部拨测：大阪的 Lambda（不在 VPC 里）每分钟打 https://域名/api/ready，连续 3 分钟不通或缺数据发大阪的 P1；证书快到期 P2', () => {
  const p = tf('modules/zairyu/probe.tf');
  const fn = block(p, 'resource "aws_lambda_function" "probe"');
  assert.equal(attr(fn, 'provider'), 'aws.backup'); assert.equal(attr(fn, 'runtime'), '"nodejs24.x"');
  assert.doesNotMatch(fn, /vpc_config/, '从外面打，不放进 VPC');
  assert.equal(attr(fn, 'filename'), 'local.lambda_zip["uptime-probe"]'); assert.equal(attr(fn, 'source_code_hash'), 'filebase64sha256(local.lambda_zip["uptime-probe"])');
  assert.equal(attr(fn, 'PROBE_BASE_URL'), '"https://${var.domain_name}"');
  assert.equal(attr(fn, 'reserved_concurrent_executions'), 'var.monitor_reserved_concurrency');
  for (const r of ['aws_cloudwatch_log_group" "probe"', 'aws_cloudwatch_event_rule" "probe"', 'aws_cloudwatch_event_target" "probe"', 'aws_lambda_permission" "probe"', 'aws_sns_topic" "probe_p1"', 'aws_sns_topic_subscription" "probe_p1"', 'aws_cloudwatch_metric_alarm" "probe_ready"']) {
    assert.equal(attr(block(p, 'resource "' + r), 'provider'), 'aws.backup', r + ' 在大阪（和网站不在同一个区域）');
  }
  assert.equal(attr(block(p, 'resource "aws_cloudwatch_event_rule" "probe"'), 'schedule_expression'), '"rate(1 minute)"');
  const al = block(p, 'resource "aws_cloudwatch_metric_alarm" "probe_ready"');
  for (const [k, v] of [['metric_name', '"ProbeOk"'], ['period', '60'], ['evaluation_periods', '3'], ['treat_missing_data', '"breaching"'], ['alarm_actions', '[aws_sns_topic.probe_p1[0].arn]'], ['actions_enabled', 'var.web_desired_count > 0']]) assert.equal(attr(al, k), v, k);
  assert.match(al, /alarm_name\s+= "\$\{var\.name\}-probe-ready-p1"/);
  assert.equal(attr(block(p, 'resource "aws_sns_topic_subscription" "probe_p1"'), 'for_each'), 'toset(local.probe_on ? var.alarm_emails_p1 : [])', '订阅 P1 的邮箱');
  const cert = block(p, 'resource "aws_cloudwatch_metric_alarm" "cert_expiry"');
  assert.equal(attr(cert, 'metric_name'), '"DaysToExpiry"'); assert.equal(attr(cert, 'threshold'), '30'); assert.equal(attr(cert, 'alarm_actions'), 'local.p2');
  // 权限：只写自己的日志组、只往 ZairyuNavi/Probe 写指标
  const pol = block(p, 'data "aws_iam_policy_document" "probe"');
  assert.deepEqual([...pol.matchAll(/actions\s+= \[([^\]]+)\]/g)].map((m) => m[1]), ['"logs:CreateLogStream", "logs:PutLogEvents"', '"cloudwatch:PutMetricData"']);
  assert.match(pol, /variable = "cloudwatch:namespace"\s*values\s+= \["ZairyuNavi\/Probe"\]/);
});

test('PITR 落后：东京的 Lambda 每 5 分钟看主库和大阪的备份；主库 15 分钟 P1、大阪的 P2，缺数据都算；权限只到这个实例和这份备份', () => {
  const b = tf('modules/zairyu/backup_lag.tf');
  assert.match(b, /pitr_lag_p1_seconds = 15 \* 60/);
  const fn = block(b, 'resource "aws_lambda_function" "backup_lag"');
  assert.equal(attr(fn, 'provider'), null, '在东京'); assert.doesNotMatch(fn, /vpc_config/);
  assert.equal(attr(fn, 'DB_INSTANCE_ID'), 'aws_db_instance.main.identifier');
  assert.equal(attr(fn, 'REPLICA_BACKUP_ARN'), 'var.backup_replication ? aws_db_instance_automated_backups_replication.backup[0].id : ""');
  assert.equal(attr(fn, 'source_code_hash'), 'filebase64sha256(local.lambda_zip["backup-lag"])');
  assert.equal(attr(block(b, 'resource "aws_cloudwatch_event_rule" "backup_lag"'), 'schedule_expression'), '"rate(5 minutes)"');
  const p1 = block(b, 'resource "aws_cloudwatch_metric_alarm" "pitr_lag"');
  for (const [k, v] of [['metric_name', '"PrimaryRestoreLagSeconds"'], ['threshold', 'local.pitr_lag_p1_seconds'], ['treat_missing_data', '"breaching"'], ['alarm_actions', 'local.p1']]) assert.equal(attr(p1, k), v, k);
  const p2 = block(b, 'resource "aws_cloudwatch_metric_alarm" "replica_lag"');
  for (const [k, v] of [['metric_name', '"ReplicaRestoreLagSeconds"'], ['threshold', 'var.replica_lag_alarm_minutes * 60'], ['treat_missing_data', '"breaching"'], ['alarm_actions', 'local.p2']]) assert.equal(attr(p2, k), v, k);
  const pol = block(b, 'data "aws_iam_policy_document" "backup_lag"');
  assert.deepEqual([...pol.matchAll(/actions\s+= \[([^\]]+)\]/g)].map((m) => m[1]), ['"logs:CreateLogStream", "logs:PutLogEvents"', '"rds:DescribeDBInstances"', '"rds:DescribeDBInstanceAutomatedBackups"', '"cloudwatch:PutMetricData"']);
  assert.match(pol, /actions\s+= \["rds:DescribeDBInstances"\]\s*resources = \[aws_db_instance\.main\.arn\]/);
  assert.match(pol, /resources = \[aws_db_instance_automated_backups_replication\.backup\[0\]\.id, aws_db_instance\.main\.arn\]/);
  assert.match(pol, /variable = "cloudwatch:namespace"\s*values\s+= \["ZairyuNavi\/Backup"\]/);
  // 两个检查用的 Lambda 的包在仓库里（build.mjs 打的，test/deploy-aws-lambda.test.js 查和源码一致）
  assert.match(tf('modules/zairyu/main.tf'), /lambda_zip = \{ for f in \["backup-lag", "uptime-probe"\] : f => "\$\{path\.module\}\/\.\.\/\.\.\/lambda\/\$\{f\}\.zip" \}/);
  for (const f of ['backup-lag', 'uptime-probe']) assert.ok(fs.existsSync(path.join(AWS, 'lambda', f + '.zip')), f + '.zip');
});

test('发信的告警：一直限流、隔一会儿就限流（上限设高了）、今天的提醒发不完、过了日子没有发，都是 P2；看的字段和程序写的一样', () => {
  const a = tf('modules/zairyu/alarms.tf');
  const rows = Object.fromEntries([...block(a, 'log_alarms = {').matchAll(/"(mail-[a-z-]*)"\s*= \["(p\d)", "(web|worker)", "(\{.*?\})", /g)].map((m) => [m[1], m.slice(2)]));
  const hard = '{ ($.msg = \\"mail.throttled\\") && (($.streak >= 3) || ($.pauseMs >= 300000)) }', any = '{ $.msg = \\"mail.throttled\\" }';
  assert.deepEqual(rows, {
    'mail-throttled-web': ['p2', 'web', hard], 'mail-throttled': ['p2', 'worker', hard], 'mail-throttled-often-web': ['p2', 'web', any], 'mail-throttled-often': ['p2', 'worker', any],
    'mail-behind': ['p2', 'worker', '{ $.msg = \\"mail.behind\\" }'], 'mail-late': ['p2', 'worker', '{ ($.msg = \\"mail.late\\") && ($.n >= 10) }']
  });
  // “隔一会儿就限流”的两条数 30 分钟，别的照默认 5 分钟里一次
  assert.deepEqual([...block(a, 'log_alarm_windows = {').matchAll(/"([a-z-]+)"\s*= \[(\d+), (\d+)\]/g)].map((m) => m.slice(1)), [['mail-throttled-often-web', '1800', '3'], ['mail-throttled-often', '1800', '3']]);
  const res = block(a, 'resource "aws_cloudwatch_metric_alarm" "log" {');
  assert.match(res, /period\s*= lookup\(local\.log_alarm_windows, each\.key, \[300, 0\]\)\[0\]/); assert.match(res, /threshold\s*= lookup\(local\.log_alarm_windows, each\.key, \[300, 0\]\)\[1\]/);
  const src = (f) => fs.readFileSync(path.join(__dirname, '..', 'src', f), 'utf8');
  assert.match(src('mailer.js'), /log\(\{ msg: 'mail\.throttled', pauseMs: p\.pauseMs, streak: p\.streak,/);
  assert.match(src('mailer.js'), /log\(\{ msg: 'mail\.late', n: extra\.late,/);
  assert.match(src('jobs.js'), /msg: 'mail\.behind', n,/);
});

test('worker 卡住：按 worker 日志里的 job.done 数，每分钟的三个队列 10 分钟、展示费 2 小时一轮都没做完就 P2；job.slow、eventloop.stall 出现就 P2', () => {
  const a = tf('modules/zairyu/alarms.tf');
  const q = block(a, 'job_queues = {');
  const rows = Object.fromEntries([...q.matchAll(/"(zn-[a-z]+)"\s+= \[(\d+), (\d+),/g)].map((m) => [m[1], [+m[2], +m[3]]]));
  assert.deepEqual(rows, { 'zn-notify': [300, 2], 'zn-outbox': [300, 2], 'zn-maintain': [300, 2], 'zn-billing': [3600, 2] });
  const { jobPlan } = require('../src/queue');
  const plan = Object.fromEntries(jobPlan({ enabled: false }).map((p) => [p.queue, p.cron]));
  assert.deepEqual(Object.keys(rows).sort(), Object.keys(plan).sort(), '每个定时的队列都有');
  for (const [name, [period, n]] of Object.entries(rows)) assert.ok(period * n >= (plan[name] === '* * * * *' ? 600 : 7200), name);
  const f = block(a, 'resource "aws_cloudwatch_log_metric_filter" "job_done"');
  assert.equal(attr(f, 'log_group_name'), 'aws_cloudwatch_log_group.ecs["worker"].name');
  assert.equal(attr(f, 'for_each'), 'local.job_watch'); assert.match(a, /job_watch = var\.job_stall_alarms \? local\.job_queues : \{\}/);
  const al = block(a, 'resource "aws_cloudwatch_metric_alarm" "job_stalled"');
  for (const [k, v] of [['comparison_operator', '"LessThanThreshold"'], ['threshold', '1'], ['treat_missing_data', 'local.job_missing'], ['alarm_actions', 'local.p2']]) assert.equal(attr(al, k), v, k);
  assert.match(a, /job_missing  = var\.worker_desired_count > 0 \? "breaching" : "notBreaching"/);
  const r = block(a, 'resource "aws_cloudwatch_metric_alarm" "remind_stalled"');
  assert.equal(attr(r, 'period'), '3600'); assert.equal(attr(r, 'evaluation_periods'), '24');
  assert.match(block(a, 'resource "aws_cloudwatch_log_metric_filter" "hang"'), /log_group_name = aws_cloudwatch_log_group\.ecs\["worker"\]\.name/);
  assert.equal(attr(block(a, 'resource "aws_cloudwatch_metric_alarm" "hang"'), 'alarm_actions'), 'local.p2');
});
