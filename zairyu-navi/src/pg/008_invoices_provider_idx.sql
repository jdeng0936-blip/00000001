-- 008_invoices_provider_idx：展示费（src/billing.js 的 runOnce，每小时一轮）对每家服务商按服务商取账单：listInvoices({ providerId })、
-- listInvoices({ providerId, status: 'issued' })、providerListing 里取已付款和已开出的那一句。原来没有能用的索引（invoice_period 是只收没作废的部分索引，
-- 不带状态条件、或状态是参数时用不上），每次整表扫：100 万用户的合成库上 1.7 万行、每家 1 到 3 毫秒、一轮 4 到 5 秒，随服务商数和账单月数线性变慢
-- （docs/loadtest-2026-12.md 第 4 节）。每家的账单只有十几张，按 provider_id 一列就够（排序在这十几行里做）。
-- SQLite 那边是同名的索引（src/store/sqlite/schema.js 的 lateSql 最后）。在一个事务里建；上线以后再加要另写 CREATE INDEX CONCURRENTLY 的步骤。
CREATE INDEX invoices_provider ON invoices (provider_id);
