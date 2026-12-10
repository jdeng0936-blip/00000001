-- 006_rate_minutes：按分钟累计的限流（2026-12-10 负责人同意：助手的全站限额“滚动 24 小时”按分钟取整，docs/handoff/owner-inputs.md）。
-- 原因（docs/loadtest-2026-12.md 第 4 节）：全站一个桶的“助手每 24 小时最多 CHAT_DAILY_MAX 句”（chat-all）原来每问一句在全站一把 advisory lock 里
-- 数一遍 rate_events 里 24 小时的每一行，和每天的句数成正比（100 万用户的合成库上约 7 千行时 13.5 毫秒；容量模型说每天 2.5 万到 5 万句）。
-- 改成每个 key 每分钟一行（minute = floor(毫秒 / 60000)，n 是这一分钟记了几次），一个 24 小时的窗口最多 1,441 行。
-- 只有规则带 perMinute 的才记在这里（现在只有 chat-all，src/server.js）；别的限流照旧一次一行记在 rate_events。窗口的算法见 src/store-common.js 的 rateWaitOf。
-- SQLite 那边是同名的表（src/store/sqlite/schema.js 的 lateSql 最后）。bucket 和 rate_events 一样只有哈希，COLLATE "C" 和 001 号一样。
CREATE TABLE rate_minutes (bucket TEXT COLLATE "C" NOT NULL, minute BIGINT NOT NULL, n INTEGER NOT NULL, PRIMARY KEY (bucket, minute));
-- 升级时不忘掉已经记下的 chat-all（不然改版后的头 24 小时最多会放过 2 倍的 CHAT_DAILY_MAX）：rate_events 里的 chat-all 行按分钟合计抄过来。
-- 只抄不删（迁移只加不删，docs/ops.md 11.4）：新版本按分钟的规则只读 rate_minutes，留在 rate_events 的行不会重复算，定期清理 24 小时内删掉；
-- 这样滚动发布时还在跑的旧进程、回滚回去的旧镜像数到的 chat-all 和升级前一样，不会从零数起。迁移只跑一次（schema_migrations），不会抄两遍。
-- 分钟号按向下取整算（负数也对，和 SQLite 那边同一个式子）。
-- 'chat-all;' 是 'chat-all:' 的下一个字符（按字节比较），这个范围就是“以 chat-all: 开头”，走 rate_bucket 索引。
-- 注意：迁移以后两边各数各的。滚动发布时，迁移之后、旧进程停掉之前旧进程记的句数新版本不算，新版本记的旧进程也不算（各差那几分钟问的句数）；
-- 回滚到上一版时，旧镜像数得到升级前的，数不到新版本这段时间记的（最多再放过新版本跑的那段时间里问的句数，不超过一个 CHAT_DAILY_MAX）。
-- 回滚以后再升级不会再抄（迁移已经跑过），回滚期间旧镜像记的新版本也不算。
INSERT INTO rate_minutes (bucket, minute, n)
  SELECT bucket, (at - ((at % 60000) + 60000) % 60000) / 60000, COUNT(*) FROM rate_events WHERE bucket >= 'chat-all:' AND bucket < 'chat-all;' GROUP BY 1, 2;
