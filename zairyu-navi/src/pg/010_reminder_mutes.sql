-- 010_reminder_mutes：用户自己说“今年不用，别再提醒这件事”（2026-12-23 负责人同意，docs/handoff/owner-inputs.md；现在只有确定申告一件，topic 是 kakutei）。
-- 一行只管一件事的一次：due 是那一次的到期日（日本时间的日历日，例如 2027-03-15），别的年份、别的提醒都不受影响；改回来就删掉这一行。
-- 不用 users.done：那是一直有效的标记，标一次会把以后每一年都关掉。也不改 users，所以不动 users.version（和 events、exam_plans 一样）。
-- - 按账号的表，外键指向 users（ON DELETE CASCADE），deleteUser 也逐表删。
-- - reminder_mutes_due：保存期限按到期日删（到期日 13 个月以后，和 reminder_sends 一样，src/store-common.js 的 RETENTION_TABLES）。
-- 建表和建索引都是空表，几毫秒。不改 users 的结构和内容，但外键指向 users，PostgreSQL 要在 users 上加 SHARE ROW EXCLUSIVE 锁，拿到以后一直到迁移提交才放：
-- 要先等正开着的、写过 users 的事务结束；等的时候和拿着的时候，别的写 users 的请求（保存、注册、删号）都排在它后面（读不受影响）。
-- 平常的写事务都很短，只差几毫秒；有长的写事务开着时，写会停到它结束，等过 lock_timeout（默认 10 秒）迁移就失败、整个回滚，什么都没改，直接再跑一次就行。
-- SQLite 那边是同名的表和索引（src/store/sqlite/schema.js 的 lateSql 最后）。
CREATE TABLE reminder_mutes (user_id TEXT COLLATE "C" NOT NULL REFERENCES users (id) ON DELETE CASCADE, topic TEXT COLLATE "C" NOT NULL, due TEXT COLLATE "C" NOT NULL, created_at TEXT COLLATE "C" NOT NULL, PRIMARY KEY (user_id, topic, due));
CREATE INDEX reminder_mutes_due ON reminder_mutes (due);
