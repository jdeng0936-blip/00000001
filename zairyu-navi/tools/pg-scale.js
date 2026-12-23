// 在合成的大库上（tools/gen-dataset.js 灌的）看语句和定时任务的实际用时（docs/loadtest-2026-12.md）。只用 Node 自带的模块和 pg。
// 只给压测用的库：explain 的写语句都在 BEGIN … ROLLBACK 里、不留下改动；jobs 会真的跑定时任务（排提醒邮件、按保存期限删、标记发出）。
//
// 用法：
//   DATABASE_URL=… node tools/pg-scale.js explain [--json]
//       tools/hot-queries.js 里的热点语句（第 0 阶段索引测试的那一批）和定时任务的语句，各取库里真实的账号、咨询、截止时间做参数，
//       EXPLAIN (ANALYZE, BUFFERS)。列出用时、读了多少页、有没有整表扫描（Seq Scan）；超过 50 毫秒或整表扫描一万行以上的标出来。
//   DATABASE_URL=… node tools/pg-scale.js jobs [--only=maintain,remind,notify,billing,outbox] [--undo-remind]
//       按顺序各跑一次（--only 可以重复写同一个，也可以写 purge、retention 把清理和保存期限分开跑）：清理和保存期限（jobs.maintain）、提醒（scheduler.runOnce）、新咨询通知、展示费、发件箱（假的发信，只记数）。
//       每个任务：用时、返回的数量、改了几行（pg_stat_user_tables 前后的差）、跑的时候每 0.2 秒看一次锁：
//       任务自己的连接拿着几把锁、有没有别的连接在等锁（压测时同时有网页请求）。--undo-remind：提醒跑完把它这次排的邮件和记录删掉（前后对比时用）。
//   REMIND_CONCURRENCY、REMIND_BATCH 照 src/scheduler.js 的说明传给提醒任务。REMIND_AT（ISO 时刻）：提醒这一轮按这个时刻算（scheduler.runOnce(at)），
//   例如合成数据用 --now 生成在某个高峰日的日本时间 9 点之前，REMIND_AT 写那天 9 点，量“一天里的第一轮”；不写按现在。
const pg = require('pg');
const path = require('node:path');
const { HOT, JOBS } = require('./hot-queries');

const DAY = 864e5;
const isoOf = (ms) => new Date(ms).toISOString();
const jstDay = (ms) => new Date(ms + 9 * 3600e3).toISOString().slice(0, 10);

// 参数：在库里挑真实的值（数据最多的那类账号：有咨询、有事件、绑了邮箱）
async function sample(c) {
  const { KB_GAP_KEEP_FROM, hash } = require('../src/store-common');
  const now = Date.now();
  const one = async (sql) => (await c.query(sql)).rows[0] || {};
  const u = await one("SELECT i.user_id AS id FROM inquiries i JOIN user_emails e ON e.user_id=i.user_id JOIN events v ON v.user_id=i.user_id LIMIT 1");
  const user = u.id || (await one('SELECT id FROM users LIMIT 1')).id;
  const em = (await c.query('SELECT email FROM user_emails WHERE user_id=$1', [user])).rows[0];
  const inquiry = (await c.query('SELECT id FROM inquiries WHERE user_id=$1 LIMIT 1', [user])).rows[0];
  const inq = inquiry ? inquiry.id : (await one('SELECT id FROM inquiries LIMIT 1')).id || 'none';
  const provider = (await one('SELECT provider_id AS id FROM inquiries GROUP BY provider_id ORDER BY COUNT(*) DESC LIMIT 1')).id || (await one('SELECT id FROM providers LIMIT 1')).id;
  const ch = await one('SELECT code_hash, email, user_id FROM email_challenges LIMIT 1');
  const send = (await c.query('SELECT rkey, due FROM reminder_sends WHERE user_id=$1 LIMIT 1', [user])).rows[0] || {};
  const bucket = (await one('SELECT bucket FROM rate_events LIMIT 1')).bucket || 'x';
  const pageIds = (await c.query("SELECT user_id FROM user_emails WHERE remind_opt_in_at IS NOT NULL AND bounced_at IS NULL AND user_id>'8' ORDER BY user_id LIMIT 500")).rows.map((r) => r.user_id);
  // 删号时清限流记录：库里真有的一个哈希（key 的第一个哈希；合成数据的 key 和正式的一样是 sha256，2026-12-15 起）
  const rateHash = (await one("SELECT substr(bucket, strpos(bucket, ':') + 1, 64) AS h FROM rate_events LIMIT 1")).h || 'x';
  // 展示费：账单最多的那家服务商
  const billingProvider = (await one('SELECT provider_id AS id FROM invoices GROUP BY 1 ORDER BY COUNT(*) DESC LIMIT 1')).id || 'none';
  // 保存期限：每种的截止，和“上一批的最后一行”（按排序的列排的第 500 行；过期的不到 500 行时没有，参数是空的，explain 不跑那一句、标“无积压”）
  const { retentionCuts, RETENTION_TABLES, RETENTION_PICKS } = require('../src/store-common');
  const cuts = retentionCuts(now), ret = {};
  for (const k of Object.keys(cuts)) ret['cut.' + k] = cuts[k];
  const lastRow = async (k, from, where, cols) => {
    const r = (await c.query('SELECT ' + cols.join(', ') + ' FROM ' + from + ' WHERE ' + where + ' ORDER BY ' + cols.join(', ') + ' LIMIT 1 OFFSET 499', [cuts[k]])).rows[0];
    for (const col of cols) ret['last.' + k + '.' + col] = r ? r[col] : null;
  };
  for (const [k, table, cols, , where] of RETENTION_TABLES) await lastRow(k, table, where, cols);
  for (const [k, sql, cols] of RETENTION_PICKS) { const m = /FROM (\w+) WHERE (.*)$/.exec(sql); await lastRow(k, m[1], m[2], cols); }
  return {
    user, rkey: send.rkey || 'x', due: send.due || '2027-03-15', email: em ? em.email : 'none@example.invalid', inquiry: inq, inquiryDetail: JSON.stringify({ id: inq }), provider,
    codeHash: ch.code_hash || 'x', purpose: 'ok-change', bucket, rateHash, billingProvider, pageIds, pageAfter: '8', chatAllBucket: 'chat-all:' + hash('all'),
    nowIso: isoOf(now), nowMs: now, monthAgo: isoOf(now - 30 * DAY), hourAgoMs: now - 3600e3, hourAgoIso: isoOf(now - 3600e3), dayAgoIso: isoOf(now - DAY), dayAgoMs: now - DAY, nowMinute: Math.floor(now / 60000), dayAgoMinute: Math.floor((now - DAY) / 60000),
    fiveMinAgoIso: isoOf(now - 5 * 60e3), tenMinAgoIso: isoOf(now - 10 * 60e3), tenMinLaterIso: isoOf(now + 10 * 60e3), days90AgoIso: isoOf(now - 90 * DAY),
    today: jstDay(now), monthAgoDay: jstDay(now - 30 * DAY), kbKeepFrom: KB_GAP_KEEP_FROM(now), batch: 500, issued: 'issued',
    ...ret
  };
}

// 计划里的节点：类型、表、索引、实际行数；整表扫描的行数
function walk(plan) {
  const nodes = [];
  (function w(n) {
    nodes.push({ type: n['Node Type'], rel: n['Relation Name'] || null, index: n['Index Name'] || null, rows: n['Actual Rows'] * (n['Actual Loops'] || 1), removed: n['Rows Removed by Filter'] || 0 });
    for (const x of n.Plans || []) w(x);
  })(plan);
  return nodes;
}

async function explain(c, json) {
  const s = await sample(c);
  const list = HOT.map((x) => ({ label: null, sql: x[0], args: x[2] })).concat(JOBS.map((x) => ({ label: x[0], sql: x[1], args: x[2] })));
  const out = [];
  for (const it of list) {
    const args = it.args.map((k) => { if (!(k in s)) throw new Error('没有这个参数：' + k); return s[k]; });
    // 保存期限“接着上一批”的那几句：过期的不到一批（500 行）时库里没有“上一批的最后一行”，applyRetention 不会发这一句。
    // 不拿空参数去跑（时间列 >= NULL 什么都不找，看着像一句很快的语句），表里标“无积压”
    if (it.args.some((k) => /^last\./.test(k) && s[k] == null)) {
      out.push({ label: it.label, sql: it.sql, write: true, noBacklog: true, coldMs: null, ms: null, rows: null, hit: null, read: null, seq: [], index: [], flag: false });
      continue;
    }
    const write = /^\s*(UPDATE|DELETE|INSERT)/i.test(it.sql) || /FOR UPDATE/i.test(it.sql);
    await c.query('BEGIN');
    try {
      // 第一次把页读进缓存，第二次的数字才是“热的”（正式库上热点语句的页基本都在内存里）；两次都记
      const run = async () => (await c.query('EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ' + it.sql, args)).rows[0]['QUERY PLAN'][0];
      const cold = await run(); const hot = await run();
      const nodes = walk(hot.Plan);
      const seq = nodes.filter((n) => n.type === 'Seq Scan').map((n) => n.rel + '(' + (n.rows + n.removed) + ' 行)');
      const bigSeq = nodes.some((n) => n.type === 'Seq Scan' && n.rows + n.removed >= 10000);
      out.push({ label: it.label, sql: it.sql, write, coldMs: +cold['Execution Time'].toFixed(2), ms: +hot['Execution Time'].toFixed(2), rows: hot.Plan['Actual Rows'],
        hit: hot.Plan['Shared Hit Blocks'] || 0, read: (cold.Plan['Shared Read Blocks'] || 0), seq, index: [...new Set(nodes.filter((n) => n.index).map((n) => n.index))], flag: hot['Execution Time'] > 50 || bigSeq });
    } finally { await c.query('ROLLBACK'); }
  }
  if (json) { console.log(JSON.stringify(out, null, 1)); return out; }
  console.log('| # | 语句 | 热的 ms | 冷的 ms | 行 | 缓存页 | 读盘页 | 整表扫描 | 用的索引 | 标出 |');
  console.log('|---|---|---|---|---|---|---|---|---|---|');
  out.forEach((r, k) => console.log('| ' + (r.noBacklog ? [k + 1, '`' + r.sql.replace(/\s+/g, ' ').slice(0, 90) + (r.sql.length > 90 ? '…' : '') + '`', '无积压（过期的不到一批，不会发这一句；没跑）', '', '', '', '', '', '', ''] : [k + 1, (r.label ? r.label + '：' : '') + '`' + r.sql.replace(/\s+/g, ' ').slice(0, 90) + (r.sql.length > 90 ? '…' : '') + '`', r.ms, r.coldMs, r.rows, r.hit, r.read, r.seq.join(' ') || '—', r.index.join(' ') || '—', r.flag ? '**是**' : '']).join(' | ') + ' |'));
  return out;
}

// ==== 定时任务 ====
async function tableStats(c) {
  const r = (await c.query('SELECT relname, n_tup_ins AS i, n_tup_upd AS u, n_tup_del AS d FROM pg_stat_user_tables')).rows;
  return Object.fromEntries(r.map((x) => [x.relname, { i: Number(x.i), u: Number(x.u), d: Number(x.d) }]));
}
function diff(a, b) {
  const out = {};
  for (const k of Object.keys(b)) { const x = a[k] || { i: 0, u: 0, d: 0 }, y = b[k]; const d = { ins: y.i - x.i, upd: y.u - x.u, del: y.d - x.d }; if (d.ins || d.upd || d.del) out[k] = d; }
  return out;
}

async function jobs(c, o) {
  const { createStore } = require('../src/store');
  const { maintain } = require('../src/jobs');
  const { createScheduler } = require('../src/scheduler');
  const { createNotifier } = require('../src/notifier');
  const { createBilling, billingConfig, prepareFor } = require('../src/billing');
  const { deliverOutbox } = require('../src/mailer');
  const store = createStore(path.join(__dirname, 'unused.db'));
  await store.ready();
  let sent = 0;
  const sender = { name: 'fake', send: async () => { sent++; return {}; } };
  const scheduler = createScheduler({ store, appUrl: 'https://example.invalid', batch: Number(process.env.REMIND_BATCH) || undefined, concurrency: Number(process.env.REMIND_CONCURRENCY) || undefined });
  const notifier = createNotifier({ store, appUrl: 'https://example.invalid' });
  const billing = createBilling({ store, config: billingConfig({}), appUrl: 'https://example.invalid' });
  const all = {
    maintain: () => maintain(store),
    purge: () => store.purgeExpired(),
    retention: () => store.applyRetention(),
    remind: () => scheduler.runOnce(process.env.REMIND_AT || undefined),
    notify: () => notifier.runOnce(),
    billing: async () => { await billing.migrate(); return billing.runOnce(); },
    outbox: async () => { const r = await deliverOutbox(store, sender, { prepare: prepareFor({ scheduler, billing, notifier }) }); return Object.assign(r, { fakeSent: sent }); }
  };
  const names = o.only || Object.keys(all);
  const res = [];
  for (const name of names) {
    if (!all[name]) throw new Error('没有这个任务：' + name);
    const before = await tableStats(c);
    const startIso = new Date().toISOString();
    // 每 0.2 秒看一次：store 的连接（application_name zairyu-navi）拿着几把锁、有没有任何连接在等锁
    let maxHeld = 0, maxWaiting = 0, maxConns = 0, samples = 0;
    let stop = false;
    const mon = (async () => {
      const m = new pg.Client({ connectionString: process.env.DATABASE_URL }); await m.connect();
      try {
        while (!stop) {
          const r = (await m.query("SELECT COUNT(*) FILTER (WHERE a.application_name='zairyu-navi' AND l.granted AND l.locktype IN ('relation','tuple','transactionid','advisory') AND l.mode NOT IN ('AccessShareLock')) AS held, COUNT(*) FILTER (WHERE NOT l.granted) AS waiting, COUNT(DISTINCT a.pid) FILTER (WHERE a.application_name='zairyu-navi' AND a.state<>'idle') AS conns FROM pg_locks l JOIN pg_stat_activity a ON a.pid=l.pid")).rows[0];
          maxHeld = Math.max(maxHeld, Number(r.held)); maxWaiting = Math.max(maxWaiting, Number(r.waiting)); maxConns = Math.max(maxConns, Number(r.conns)); samples++;
          await new Promise((ok) => setTimeout(ok, 200));
        }
      } finally { await m.end(); }
    })();
    const t0 = Date.now(); let out, err = null;
    try { out = await all[name](); } catch (e) { err = String(e && e.message || e).slice(0, 200); }
    const secs = +((Date.now() - t0) / 1000).toFixed(2);
    stop = true; await mon;
    // 空闲的连接最多隔 10 秒才把统计汇总到 pg_stat_user_tables：等一下再读，改了几行才算到这个任务头上
    await new Promise((ok) => setTimeout(ok, 11000)); await c.query('SELECT pg_stat_clear_snapshot()');
    const after = await tableStats(c);
    const r = { job: name, secs, result: out, error: err, rowsChanged: diff(before, after), maxLocksHeld: maxHeld, maxLockWaiters: maxWaiting, maxBusyConns: maxConns, samples };
    if (name === 'remind' && o.undoRemind) {
      const a = await c.query('DELETE FROM reminder_sends WHERE created_at>=$1', [startIso]);
      const b = await c.query("DELETE FROM outbox WHERE kind='reminder' AND created_at>=$1", [startIso]);
      r.undone = { reminderSends: a.rowCount, outbox: b.rowCount };
    }
    console.error(name + '：' + secs + ' 秒' + (err ? '（出错：' + err + '）' : ''));
    res.push(r);
  }
  await store.close();
  console.log(JSON.stringify(res, null, 1));
  return res;
}

async function main() {
  const [mode, ...rest] = process.argv.slice(2);
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error('要设 DATABASE_URL（只给压测用的库）');
  require('../src/store-pg').assertTls(url, process.env);
  const { quoteIdent } = require('../src/pg/migrate');
  const c = new pg.Client({ connectionString: url, application_name: 'zairyu-navi-scale' });
  await c.connect();
  await c.query('SET search_path TO ' + quoteIdent(process.env.PG_SCHEMA || 'public'));
  try {
    if (mode === 'explain') await explain(c, rest.includes('--json'));
    else if (mode === 'jobs') {
      const only = (rest.find((x) => x.startsWith('--only=')) || '').slice(7);
      await jobs(c, { only: only ? only.split(',') : null, undoRemind: rest.includes('--undo-remind') });
    } else throw new Error('用法见 tools/pg-scale.js 开头');
  } finally { await c.end(); }
}

module.exports = { sample, walk, explain };
if (require.main === module) main().catch((e) => { console.error('pg-scale：' + (e && e.message ? e.message : e)); process.exit(1); });
