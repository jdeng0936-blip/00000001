-- 005_rate_events_vacuum：限流记录（rate_events）让 autovacuum 勤一点（只改 PostgreSQL 的存储参数，SQLite 没有对应的东西，两种存储的行为不变）。
-- 原因（docs/loadtest-2026-12.md）：限流先数再记（store.hit），数的是 rate_bucket (bucket, at) 上的 index-only scan；刚写进去、还没 VACUUM 过的行
-- 要回表确认（Heap Fetches）。全站一个桶的“助手每 24 小时最多 CHAT_DAILY_MAX 句”（chat-all）在 100 万用户的合成库上一个窗口里约 7 千行，
-- 每问一句数一次要 13.5 毫秒（全部回表），VACUUM 之后 3.3 毫秒；它是在全站一把 advisory lock 里数的，所有问助手的请求排着队等。
-- 默认的插入触发是“插入数超过表的 20%”：这张表每天新写的行和表一样大，要几个小时才清一次。改成每 2 万次插入或 2% 的行变动就清一次
-- （100 万用户时约每 15 分钟一次；VACUUM 这张表一次约 0.2 秒）。
ALTER TABLE rate_events SET (autovacuum_vacuum_insert_scale_factor = 0, autovacuum_vacuum_insert_threshold = 20000, autovacuum_vacuum_scale_factor = 0.02, autovacuum_analyze_scale_factor = 0.02);
