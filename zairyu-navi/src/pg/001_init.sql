-- 001_init：PostgreSQL 的第一版表结构。从 src/store.js 的 SQLite 建表语句（schemaSql、lateSql 和打开旧库时补的列）逐条翻译，
-- 表、列、索引的名字和 SQLite 一样（schemaNames、就绪检查按名字核对；顺序也一样）。由 src/pg/migrate.js 在一个事务里执行，记进 schema_migrations。
-- 改结构不改这个文件（已经执行过的会核对校验值），另写 002_….sql。
--
-- 和 SQLite 的不同（接口的返回一样）：
-- - 文字列都是 COLLATE "C"：按字节比较和排序，和 SQLite 的默认（BINARY）一样。日期、时间存成 ISO 文字（由代码按 opts.clock 生成），
--   大小比较、ORDER BY 的结果才和 SQLite 一致；不依赖库的默认排序规则（托管 PG 常是 en_US.UTF-8，会忽略标点）。
-- - JSON 照旧存成文字（不用 jsonb）：读出来键的顺序和写进去的一样。布尔值照旧存 0/1 整数。
-- - AUTOINCREMENT → BIGINT GENERATED ALWAYS AS IDENTITY（audit、rate_events）。
-- - SQLite 的 rowid 是插入的先后（UPDATE 不变）。按它排序的几张表（sessions、outbox、providers、provider_applications、invoice_reminders、
--   form_drafts、form_pending），和排序的键可能相同（同一毫秒写进去的几行）、SQLite 实际按插入先后返回的几张表（events、inquiries、replies、
--   invoices、exam_results、provider_notices、user_emails、reminder_sends）加了 seq（identity 列，只用来排序）。PG 的堆表没有稳定的插入顺序
--   （UPDATE 会挪动行），没有 seq 时同一毫秒的几行返回的先后会和 SQLite 不一样。
-- - 计数和花费的累计列用 BIGINT（SQLite 的 INTEGER 是 64 位）；读出来由 store-pg 转成 Number。
-- - 按账号的表加了指向 users(id) 的外键（ON DELETE CASCADE）：删号和新写入同时发生时不会留下没有主人的行（docs/TODO.md 第 20 条）。
--   deleteUser 照旧逐表删（行为和留痕和 SQLite 一样），外键只是兜底。email_challenges 不加：入驻申请的确认（ok-papply）在 user_id 里存的是申请编号。
CREATE TABLE users (id TEXT COLLATE "C" PRIMARY KEY, token_hash TEXT COLLATE "C" NOT NULL, created_at TEXT COLLATE "C" NOT NULL, consent_version TEXT COLLATE "C" NOT NULL, consent_at TEXT COLLATE "C" NOT NULL, profile TEXT COLLATE "C" NOT NULL, done TEXT COLLATE "C" NOT NULL, plan TEXT COLLATE "C" NOT NULL, auth TEXT COLLATE "C" NOT NULL, version INTEGER NOT NULL DEFAULT 0);
CREATE TABLE chat_history (user_id TEXT COLLATE "C" PRIMARY KEY REFERENCES users (id) ON DELETE CASCADE, messages TEXT COLLATE "C" NOT NULL, updated_at TEXT COLLATE "C" NOT NULL, round_times TEXT COLLATE "C", oldest_at TEXT COLLATE "C");
CREATE TABLE events (id TEXT COLLATE "C" PRIMARY KEY, user_id TEXT COLLATE "C" NOT NULL REFERENCES users (id) ON DELETE CASCADE, type TEXT COLLATE "C" NOT NULL, date TEXT COLLATE "C" NOT NULL, note TEXT COLLATE "C", created_at TEXT COLLATE "C" NOT NULL, done_on TEXT COLLATE "C", seq BIGINT GENERATED ALWAYS AS IDENTITY);
CREATE TABLE providers (id TEXT COLLATE "C" PRIMARY KEY, token_hash TEXT COLLATE "C" NOT NULL, name TEXT COLLATE "C" NOT NULL, category TEXT COLLATE "C" NOT NULL, area TEXT COLLATE "C", langs TEXT COLLATE "C", fee_note TEXT COLLATE "C", license_no TEXT COLLATE "C", fee_model TEXT COLLATE "C" NOT NULL, active INTEGER NOT NULL, created_at TEXT COLLATE "C" NOT NULL, seq BIGINT GENERATED ALWAYS AS IDENTITY);
CREATE TABLE inquiries (id TEXT COLLATE "C" PRIMARY KEY, user_id TEXT COLLATE "C" NOT NULL REFERENCES users (id) ON DELETE CASCADE, provider_id TEXT COLLATE "C" NOT NULL, node_id TEXT COLLATE "C", category TEXT COLLATE "C" NOT NULL, summary TEXT COLLATE "C" NOT NULL, consent_at TEXT COLLATE "C" NOT NULL, status TEXT COLLATE "C" NOT NULL, created_at TEXT COLLATE "C" NOT NULL, form_draft_id TEXT COLLATE "C", form_snapshot TEXT COLLATE "C", last_at TEXT COLLATE "C", seq BIGINT GENERATED ALWAYS AS IDENTITY);
CREATE TABLE replies (id TEXT COLLATE "C" PRIMARY KEY, inquiry_id TEXT COLLATE "C" NOT NULL, text TEXT COLLATE "C" NOT NULL, created_at TEXT COLLATE "C" NOT NULL, seq BIGINT GENERATED ALWAYS AS IDENTITY);
CREATE TABLE audit (id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY, at TEXT COLLATE "C" NOT NULL, user_id TEXT COLLATE "C", action TEXT COLLATE "C" NOT NULL, detail TEXT COLLATE "C");
CREATE TABLE sessions (token_hash TEXT COLLATE "C" PRIMARY KEY, user_id TEXT COLLATE "C" NOT NULL REFERENCES users (id) ON DELETE CASCADE, created_at TEXT COLLATE "C" NOT NULL, last_used_at TEXT COLLATE "C", via TEXT COLLATE "C" NOT NULL, seq BIGINT GENERATED ALWAYS AS IDENTITY);
CREATE INDEX sessions_user ON sessions (user_id);
CREATE TABLE user_emails (user_id TEXT COLLATE "C" PRIMARY KEY REFERENCES users (id) ON DELETE CASCADE, email TEXT COLLATE "C" NOT NULL UNIQUE, verified_at TEXT COLLATE "C" NOT NULL, consent_version TEXT COLLATE "C" NOT NULL, remind_opt_in_at TEXT COLLATE "C", unsub_token TEXT COLLATE "C" NOT NULL UNIQUE, bounced_at TEXT COLLATE "C", seq BIGINT GENERATED ALWAYS AS IDENTITY);
CREATE TABLE email_challenges (id TEXT COLLATE "C" PRIMARY KEY, purpose TEXT COLLATE "C" NOT NULL, user_id TEXT COLLATE "C", email TEXT COLLATE "C" NOT NULL, code_hash TEXT COLLATE "C" NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, expires_at TEXT COLLATE "C" NOT NULL, used_at TEXT COLLATE "C", created_at TEXT COLLATE "C" NOT NULL);
CREATE TABLE rate_events (id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY, bucket TEXT COLLATE "C" NOT NULL, at BIGINT NOT NULL);
CREATE INDEX rate_bucket ON rate_events (bucket, at);
CREATE TABLE outbox (id TEXT COLLATE "C" PRIMARY KEY, user_id TEXT COLLATE "C" REFERENCES users (id) ON DELETE CASCADE, kind TEXT COLLATE "C" NOT NULL, to_addr TEXT COLLATE "C" NOT NULL, subject TEXT COLLATE "C" NOT NULL, body TEXT COLLATE "C" NOT NULL, headers TEXT COLLATE "C", status TEXT COLLATE "C" NOT NULL, tries INTEGER NOT NULL DEFAULT 0, next_try_at TEXT COLLATE "C", last_error TEXT COLLATE "C", created_at TEXT COLLATE "C" NOT NULL, sent_at TEXT COLLATE "C", seq BIGINT GENERATED ALWAYS AS IDENTITY);
CREATE TABLE reminder_sends (user_id TEXT COLLATE "C" NOT NULL REFERENCES users (id) ON DELETE CASCADE, rkey TEXT COLLATE "C" NOT NULL, due TEXT COLLATE "C" NOT NULL, stage INTEGER NOT NULL, status TEXT COLLATE "C" NOT NULL, outbox_id TEXT COLLATE "C", created_at TEXT COLLATE "C" NOT NULL, seq BIGINT GENERATED ALWAYS AS IDENTITY, PRIMARY KEY (user_id, rkey, due, stage));
CREATE INDEX reminder_outbox ON reminder_sends (outbox_id);
CREATE INDEX outbox_due ON outbox (status, next_try_at);
CREATE TABLE provider_applications (id TEXT COLLATE "C" PRIMARY KEY, ref TEXT COLLATE "C" NOT NULL UNIQUE, status TEXT COLLATE "C" NOT NULL, category TEXT COLLATE "C" NOT NULL, name TEXT COLLATE "C" NOT NULL, address TEXT COLLATE "C" NOT NULL, license_no TEXT COLLATE "C", license_body TEXT COLLATE "C", fee_note TEXT COLLATE "C", area TEXT COLLATE "C", langs TEXT COLLATE "C", fee_model TEXT COLLATE "C" NOT NULL, email TEXT COLLATE "C" NOT NULL, email_verified_at TEXT COLLATE "C" NOT NULL, terms_version TEXT COLLATE "C" NOT NULL, agreed_at TEXT COLLATE "C" NOT NULL, review_msg TEXT COLLATE "C", license_check_method TEXT COLLATE "C", license_check_note TEXT COLLATE "C", license_checked_on TEXT COLLATE "C", license_checked_by TEXT COLLATE "C", decided_by TEXT COLLATE "C", decided_at TEXT COLLATE "C", provider_id TEXT COLLATE "C", created_at TEXT COLLATE "C" NOT NULL, updated_at TEXT COLLATE "C" NOT NULL, seq BIGINT GENERATED ALWAYS AS IDENTITY);
CREATE INDEX papp_email ON provider_applications (email);
CREATE TABLE provider_meta (provider_id TEXT COLLATE "C" PRIMARY KEY, source TEXT COLLATE "C" NOT NULL, application_id TEXT COLLATE "C", address TEXT COLLATE "C", license_body TEXT COLLATE "C", terms_version TEXT COLLATE "C", claimed_at TEXT COLLATE "C");
CREATE TABLE provider_contacts (provider_id TEXT COLLATE "C" PRIMARY KEY, email TEXT COLLATE "C" NOT NULL UNIQUE, verified_at TEXT COLLATE "C" NOT NULL, notify_on INTEGER NOT NULL DEFAULT 1, unsub_token TEXT COLLATE "C" NOT NULL UNIQUE, bounced_at TEXT COLLATE "C");
CREATE TABLE invoices (id TEXT COLLATE "C" PRIMARY KEY, provider_id TEXT COLLATE "C" NOT NULL, period TEXT COLLATE "C" NOT NULL, period_start TEXT COLLATE "C" NOT NULL, period_end TEXT COLLATE "C" NOT NULL, plan TEXT COLLATE "C" NOT NULL, amount_yen INTEGER NOT NULL, tax_yen INTEGER NOT NULL, plan_version TEXT COLLATE "C" NOT NULL, method TEXT COLLATE "C" NOT NULL, ref_code TEXT COLLATE "C" NOT NULL UNIQUE, status TEXT COLLATE "C" NOT NULL, issued_at TEXT COLLATE "C" NOT NULL, due_date TEXT COLLATE "C" NOT NULL, paid_on TEXT COLLATE "C", paid_by TEXT COLLATE "C", paid_note TEXT COLLATE "C", void_reason TEXT COLLATE "C", seq BIGINT GENERATED ALWAYS AS IDENTITY);
-- 同一家同一期只有一张有效的账单；作废的不算，作废后可以重新开
CREATE UNIQUE INDEX invoice_period ON invoices (provider_id, period) WHERE status<>'void';
CREATE TABLE invoice_reminders (invoice_id TEXT COLLATE "C" NOT NULL, stage TEXT COLLATE "C" NOT NULL, outbox_id TEXT COLLATE "C", created_at TEXT COLLATE "C" NOT NULL, seq BIGINT GENERATED ALWAYS AS IDENTITY, PRIMARY KEY (invoice_id, stage));
CREATE TABLE provider_notices (provider_id TEXT COLLATE "C" PRIMARY KEY, pending_since TEXT COLLATE "C", last_sent_at TEXT COLLATE "C", outbox_id TEXT COLLATE "C", win_start TEXT COLLATE "C", win_end TEXT COLLATE "C", seq BIGINT GENERATED ALWAYS AS IDENTITY);
CREATE TABLE form_drafts (id TEXT COLLATE "C" PRIMARY KEY, user_id TEXT COLLATE "C" NOT NULL REFERENCES users (id) ON DELETE CASCADE, form_id TEXT COLLATE "C" NOT NULL, form_checked_on TEXT COLLATE "C" NOT NULL, vals TEXT COLLATE "C" NOT NULL, judgment TEXT COLLATE "C" NOT NULL, created_at TEXT COLLATE "C" NOT NULL, updated_at TEXT COLLATE "C" NOT NULL, version INTEGER NOT NULL DEFAULT 0, seq BIGINT GENERATED ALWAYS AS IDENTITY);
CREATE INDEX form_drafts_user ON form_drafts (user_id);
CREATE TABLE form_reviews (inquiry_id TEXT COLLATE "C" PRIMARY KEY, provider_id TEXT COLLATE "C" NOT NULL, fields TEXT COLLATE "C" NOT NULL, judgment TEXT COLLATE "C" NOT NULL, note TEXT COLLATE "C", confirmed_at TEXT COLLATE "C", confirmed_by TEXT COLLATE "C", attested_at TEXT COLLATE "C", updated_at TEXT COLLATE "C" NOT NULL);
CREATE TABLE form_pending (id TEXT COLLATE "C" PRIMARY KEY, user_id TEXT COLLATE "C" NOT NULL REFERENCES users (id) ON DELETE CASCADE, draft_id TEXT COLLATE "C", field TEXT COLLATE "C" NOT NULL, payload TEXT COLLATE "C" NOT NULL, created_at TEXT COLLATE "C" NOT NULL, seq BIGINT GENERATED ALWAYS AS IDENTITY);
CREATE TABLE done_log (user_id TEXT COLLATE "C" NOT NULL REFERENCES users (id) ON DELETE CASCADE, node_id TEXT COLLATE "C" NOT NULL, done_on TEXT COLLATE "C" NOT NULL, due_on TEXT COLLATE "C", PRIMARY KEY (user_id, node_id));
CREATE TABLE ledger_items (id TEXT COLLATE "C" PRIMARY KEY, user_id TEXT COLLATE "C" NOT NULL REFERENCES users (id) ON DELETE CASCADE, kind TEXT COLLATE "C" NOT NULL, period TEXT COLLATE "C" NOT NULL, via TEXT COLLATE "C" NOT NULL, due TEXT COLLATE "C", due_src TEXT COLLATE "C", paid_on TEXT COLLATE "C", on_time TEXT COLLATE "C", method TEXT COLLATE "C", receipt TEXT COLLATE "C", backfill INTEGER NOT NULL DEFAULT 0, created_at TEXT COLLATE "C" NOT NULL, updated_at TEXT COLLATE "C" NOT NULL, UNIQUE (user_id, kind, period));
CREATE TABLE exam_plans (id TEXT COLLATE "C" PRIMARY KEY, user_id TEXT COLLATE "C" NOT NULL REFERENCES users (id) ON DELETE CASCADE, exam_id TEXT COLLATE "C" NOT NULL, session_id TEXT COLLATE "C", target TEXT COLLATE "C", dates TEXT COLLATE "C" NOT NULL, created_at TEXT COLLATE "C" NOT NULL, updated_at TEXT COLLATE "C" NOT NULL);
CREATE INDEX exam_plans_user ON exam_plans (user_id);
CREATE TABLE exam_results (id TEXT COLLATE "C" PRIMARY KEY, user_id TEXT COLLATE "C" NOT NULL REFERENCES users (id) ON DELETE CASCADE, exam_id TEXT COLLATE "C" NOT NULL, taken_on TEXT COLLATE "C", session_id TEXT COLLATE "C", level TEXT COLLATE "C", score INTEGER, passed TEXT COLLATE "C" NOT NULL, cert_on TEXT COLLATE "C", note TEXT COLLATE "C", applied INTEGER NOT NULL DEFAULT 0, created_at TEXT COLLATE "C" NOT NULL, updated_at TEXT COLLATE "C" NOT NULL, seq BIGINT GENERATED ALWAYS AS IDENTITY);
CREATE INDEX exam_results_user ON exam_results (user_id);
CREATE TABLE kb_gaps (day TEXT COLLATE "C" NOT NULL, category TEXT COLLATE "C" NOT NULL, nodes TEXT COLLATE "C" NOT NULL, n BIGINT NOT NULL, PRIMARY KEY (day, category, nodes));
CREATE TABLE ai_usage (day TEXT COLLATE "C" NOT NULL, model TEXT COLLATE "C" NOT NULL, chats BIGINT NOT NULL DEFAULT 0, requests BIGINT NOT NULL DEFAULT 0, input_tokens BIGINT NOT NULL DEFAULT 0, output_tokens BIGINT NOT NULL DEFAULT 0, cache_write_tokens BIGINT NOT NULL DEFAULT 0, cache_read_tokens BIGINT NOT NULL DEFAULT 0, cost_micro BIGINT NOT NULL DEFAULT 0, downgraded BIGINT NOT NULL DEFAULT 0, created_at TEXT COLLATE "C" NOT NULL, PRIMARY KEY (day, model));
CREATE TABLE ai_user_spend (user_id TEXT COLLATE "C" NOT NULL REFERENCES users (id) ON DELETE CASCADE, day TEXT COLLATE "C" NOT NULL, cost_micro BIGINT NOT NULL DEFAULT 0, chats BIGINT NOT NULL DEFAULT 0, created_at TEXT COLLATE "C" NOT NULL, PRIMARY KEY (user_id, day));
CREATE INDEX ai_user_spend_day ON ai_user_spend (day);
-- 第 0 阶段补的索引（SQLite 那边的说明见 src/store.js）
CREATE INDEX events_user ON events (user_id, date);
CREATE INDEX audit_user ON audit (user_id);
CREATE INDEX audit_action ON audit (action, detail);
CREATE INDEX audit_at ON audit (at);
CREATE INDEX outbox_user ON outbox (user_id);
CREATE INDEX outbox_to ON outbox (to_addr);
CREATE INDEX outbox_created ON outbox (created_at);
CREATE INDEX rate_at ON rate_events (at);
CREATE INDEX inquiries_user ON inquiries (user_id);
CREATE INDEX inquiries_provider ON inquiries (provider_id, created_at);
CREATE INDEX replies_inquiry ON replies (inquiry_id, created_at);
CREATE INDEX challenges_user ON email_challenges (user_id);
CREATE INDEX challenges_email ON email_challenges (email);
CREATE INDEX challenges_code ON email_challenges (code_hash);
CREATE INDEX challenges_expires ON email_challenges (expires_at);
CREATE INDEX form_pending_user ON form_pending (user_id);
CREATE INDEX form_pending_created ON form_pending (created_at);
CREATE INDEX reminder_due ON reminder_sends (due);
CREATE INDEX papp_status ON provider_applications (status, updated_at);
CREATE INDEX chat_updated ON chat_history (updated_at);
-- SQLite 那边建在补出来的列上的（lateSql）
CREATE INDEX chat_oldest ON chat_history (oldest_at);
CREATE INDEX inquiries_last ON inquiries (last_at);
