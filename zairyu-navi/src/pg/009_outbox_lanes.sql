-- 009_outbox_lanes：发件箱分先后（2026-12-22 负责人同意方案 A：高峰日的提醒邮件怎么发；docs/loadtest-2026-12.md 第 9 节）。
-- 原来所有邮件按时间排一个队：高峰日先排进 36 万封提醒，后面要的登录验证码排在它们后面，10 分钟过期、收不到。
-- - prio：先后（数字小的先发，src/store-common.js 的 PRIO）。0 验证码、账号安全的通知、占位行；1 服务商和账单；2 到 7 期限提醒（今天、明天、2 到 7 天，
--   每一档里真正的期限在“该留意的日子”前面）。可以为空：空着时按 kind 算（下面索引里的式子），旧的行、滚动发布时旧进程写的行都不用补数据，照样发得出去
--   （旧进程写的提醒不知道是哪一档，按“今天到期”的那一档，宁早不晚）。
-- - outbox_lane：占一封（store.claimNext）按“先后、到时间的先后”从这个索引取第一行。只收还要发的行（发出、丢弃、放弃以后 next_try_at 都是空的），
--   所以大小跟着排队的封数走，不跟着几百万封发过的走。条件用 next_try_at IS NOT NULL、不用 status='queued'：查的那句也不写 status='queued'，
--   规划器就不会去用原来的 outbox_due（status, next_try_at）。一下子排进几十万封时统计信息还是旧的（以为只有几封在排队），用了它每占一封都要把排队的全看一遍。
-- - outbox_stale：过期的验证码和占位行（每占一封之前先清掉）。原来没有合适的索引，排队的多时每占一封都要看过全部排队的行。
-- 式子要和 store 里查的一模一样（store 从 src/store-common.js 的 PRIO_SQL 取；test/mail-lanes.test.js 核对）。SQLite 那边是同名的列、索引和表（src/store/sqlite/schema.js）。
-- outbox_due 留着：滚动发布时还在跑的旧进程要用，等旧版本都换掉以后再写一号迁移删（迁移只加不删）。
-- 加列不重写表、本身很快，但要最高一级的锁（ACCESS EXCLUSIVE），而迁移是一个事务（migrate.js），锁拿到以后一直到提交才放：
-- 后面建两个索引、把发件箱看一遍的时候，发件箱不能写、也不能读（网站上收发验证码、后台任务都等着；别的表不受影响）。
-- 表越大、数据不在内存里，就越久（100 万用户的合成库 436 万行、都在内存里不到 1 秒，见报告第 9 节）。挑没什么人用的时候跑。
-- limited_us：这一封最近一次被发信商限流的时刻（微秒，和 mail_gate 同一个时钟；没有就空着）。同一封被限过、之后别的信发得出去、它又被限，就是它自己的事，不再让大家一起停。
ALTER TABLE outbox ADD COLUMN prio INTEGER, ADD COLUMN limited_us BIGINT;
CREATE INDEX outbox_lane ON outbox ((COALESCE(prio, CASE WHEN kind IN ('pnotice','billing') THEN 1 WHEN kind='reminder' THEN 2 ELSE 0 END)), next_try_at, created_at, seq) WHERE next_try_at IS NOT NULL;
CREATE INDEX outbox_stale ON outbox (created_at) WHERE kind IN ('code','pad') AND next_try_at IS NOT NULL;
-- mail_gate：发信的闸，只有一行（id=1，第一次用时由 store 写进去）。所有进程（网页进程的验证码、worker 的积压）发每一封之前都在这一行上排一个时刻，
-- 每秒封数的上限（MAIL_RATE_PER_SEC）和“对方说太快了”的暂停因此对全部进程一起算。时刻都是微秒，用数据库的时钟（几台机器的时钟不一定一样）。
-- next_us：下一封最早什么时候发；paused_until_us：在这之前谁都不发；streak：连着几次被对方限流（算暂停多久，发成一封就清零）；
-- slow_step_us、slow_at_us：被限流以后自己降的速（那时定的两封之间的间隔、从什么时候起慢慢放快，src/store-common.js 的 gateStep）；resumed_us：最近一次停完又发得出去的时刻。没有个人信息。
CREATE TABLE mail_gate (id INTEGER PRIMARY KEY, next_us BIGINT NOT NULL, paused_until_us BIGINT NOT NULL, streak INTEGER NOT NULL, slow_step_us BIGINT NOT NULL, slow_at_us BIGINT NOT NULL, resumed_us BIGINT NOT NULL);
-- 勤清理：占一封、记下发出各让那一行在索引里留一个作废的位置，都在这一档的最前面，占下一封时要从它们上面走过去。默认的门槛是表的两成（400 多万行时约 90 万行），
-- 高峰日一整天也到不了，验证码那一档平时更是要攒几个星期。改成每 5 万行作废就清一次，不跟着表变大（量过的数在报告第 9 节）。
ALTER TABLE outbox SET (autovacuum_vacuum_scale_factor = 0, autovacuum_vacuum_threshold = 50000);
