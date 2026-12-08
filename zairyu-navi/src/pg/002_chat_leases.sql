-- 002_chat_leases：助手“同一个账号同一时间只答一句”的租约和正在答的那几句预留的花费（docs/tech-stack-options.md 第四节 1a 第 ④ 项，docs/TODO.md 第 20 条）。
-- 原来是网页进程内存里的一个集合，几台应用机共用一个库时挡不住同一个账号在两台机器上同时问；换成库里的一行（SQLite 那边是同名的表，放在 lateSql 的最后）。
-- - holder：这一句的随机编号；expires_at：毫秒，到了就作废（进程崩了没放开也会过期，之后的请求可以接手）。占、放开、预留都按 holder 对。
-- - reserve_micro：这一句先预留的花费（百万分之一美元）。判断全站每天、每月的上限时，已经记下的花费加上别的没过期的租约预留的合计（store.admitChat）。
-- - 按账号的表，外键指向 users（ON DELETE CASCADE），deleteUser 也逐表删。
CREATE TABLE chat_leases (user_id TEXT COLLATE "C" PRIMARY KEY REFERENCES users (id) ON DELETE CASCADE, holder TEXT COLLATE "C" NOT NULL, reserve_micro BIGINT NOT NULL DEFAULT 0, expires_at BIGINT NOT NULL, created_at TEXT COLLATE "C" NOT NULL);
