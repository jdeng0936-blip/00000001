-- 004_outbox_purge_idx：定期清理（purgeExpired，每分钟一次）里清发件箱正文和地址的两句原来只能整表扫：created_at 早于 1 小时、30 天前的几乎是整张表，
-- 已经清过的行（body=''、to_addr=''）也要一行一行看过去。100 万用户的合成库上发件箱 450 万行，这两句每分钟合计约 1.3 秒、读约 28 万页（docs/loadtest-2026-12.md）。
-- 部分索引只收还没清的行（验证码正文在 1 小时内、地址在 30 天内，加上还在排队的），这两句只看要清的那几行。SQLite 那边是同名、同样条件的部分索引（src/store/sqlite/schema.js 的 lateSql 最后）。
-- 在一个事务里建（src/pg/migrate.js），建的时候发件箱只能读不能写；正式库在上线前就迁移好，那时表还是空的。上线以后再加索引要另写 CREATE INDEX CONCURRENTLY 的步骤。
CREATE INDEX outbox_code_body ON outbox (created_at) WHERE kind='code' AND body<>'';
CREATE INDEX outbox_addr ON outbox (created_at) WHERE to_addr<>'';
