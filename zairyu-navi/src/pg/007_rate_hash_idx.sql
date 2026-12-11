-- 007_rate_hash_idx：删号、换绑和解除邮箱时按一个值的哈希删限流记录（store 的 dropRate），原来是 bucket LIKE '%:' || 哈希 || '%'，只能整表扫：
-- 100 万用户的合成库上 rate_events 200 万行，每次 0.12 到 0.24 秒，在删号的事务里（docs/loadtest-2026-12.md 第 4 节）。
-- key 的样子是“前缀:哈希”或“前缀:哈希:哈希”（哈希都是 64 位十六进制，前缀里没有冒号；src/store-common.js 的 rateKeyOf，hit 只记这个样子的）。
-- 对第一个冒号后面的 64 个字符（第一个哈希）和再往后隔一个冒号的 64 个字符（第二个哈希）各建一个表达式索引，按“第一个或第二个等于这个哈希”查，
-- 删的行和原来的 LIKE 一样。式子要和 store 里查的一模一样（store-pg 从 src/store-common.js 的 rateHashExprs('strpos') 取）；
-- SQLite 那边是同名的索引，式子里找冒号用 instr（src/store/sqlite/schema.js 的 lateSql 最后）。
-- 式子只看 bucket：建索引时已有的行（旧版本写的、滚动发布时旧进程写的）一起收进去，不用补数据，也不用改写入的语句。
-- 只有哈希进索引，和 bucket 一样不放原文。rate_minutes 现在只有全站的 chat-all（key 是 hash('all')），机制是通用的，一起建。
-- 在一个事务里建（src/pg/migrate.js），从建索引到整个迁移事务提交，这两张表只能读不能写（限流的 hit 要等）：正式样子的 key（sha256，三成两个哈希）
-- 每百万行 rate_events 建两个索引约 1.1 到 1.3 秒（200 万行 2.1 到 2.5 秒；合成数据的 md5 key 偏快，数字见报告第 4 节）。
-- 上线以后再加这种索引要另写 CREATE INDEX CONCURRENTLY 的步骤（和 004 号一样）。
CREATE INDEX rate_hash1 ON rate_events (substr(bucket, strpos(bucket, ':') + 1, 64));
CREATE INDEX rate_hash2 ON rate_events (substr(bucket, strpos(bucket, ':') + 66, 64));
CREATE INDEX rate_minutes_hash1 ON rate_minutes (substr(bucket, strpos(bucket, ':') + 1, 64));
CREATE INDEX rate_minutes_hash2 ON rate_minutes (substr(bucket, strpos(bucket, ':') + 66, 64));
