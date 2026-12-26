// issue #280 的**真库**核心用例：空库 → baseline(schema.sql) → bootstrap.sql → 全部增量迁移，
// 且**故意以非属主角色（超级用户）跑** —— 这正是「只设 DATABASE_URL」的手工/救灾路径
// （config.js 的 migrateDatabaseUrl 缺省回退 DATABASE_URL）。此前仓库没有任何测试覆盖这条真实
// 顺序，所以「0016 的 CREATE SEQUENCE + ALTER SEQUENCE … OWNED BY 要求与表同属主」这颗雷才能长期存活。
//
// 环境门（口径同 portal/test/litellm-live.test.js 的 env 门 + docs/testing.md §2.2.1）：
//   有 PG：TEST_DATABASE_URL 指向一次性 postgres:16（必须是超级用户——bootstrap 要 CREATE ROLE）：
//     docker run -d --rm -p 127.0.0.1:15499:5432 -e POSTGRES_USER=station \
//       -e POSTGRES_PASSWORD=test -e POSTGRES_DB=station_test postgres:16
//     TEST_DATABASE_URL=postgres://station:test@127.0.0.1:15499/station_test node --test portal/test/migrate-fresh-db.test.js
//   无 PG：TEST_DATABASE_URL 未设置 ⇒ 整个文件 skip（不 fail，不参与假通过）。
// 隔离约定（docs/testing.md §2.2.4）：只连注入的 URL，每个用例自建新库自建角色、用完即删；
//   绝不碰真实 dev 库（station-db）与真实容器。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

import { createPool } from '../src/db.js';
import { migrate, computeExpectedVersions } from '../src/migrate.js';
import { createPgFixture, guardPoolErrors } from './pg-fixture.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SUPER_DATABASE_URL = (process.env.TEST_DATABASE_URL || '').trim();
const SKIP = SUPER_DATABASE_URL
  ? false
  : 'TEST_DATABASE_URL 未设置：真库用例需一次性 postgres:16（docs/testing.md §2.2.1），无 PG 时整体跳过';

// 一次性容器内的测试口令（不是凭据，不进仓库口径的密钥管理；容器 --rm 即焚）。
const TEST_PW = 'w280-test-only';

/** 平台库角色名从 bootstrap.sql 里读（它才是属主归正的目标），避免在测试里写死。 */
function platformRoleFromBootstrap() {
  const sql = fs.readFileSync(path.join(HERE, '../../docs/data/bootstrap.sql'), 'utf8');
  const m = sql.match(/OWNER TO\s+([A-Za-z_][A-Za-z0-9_$]*)/);
  assert.ok(m, 'bootstrap.sql 里应能找到属主归正目标角色');
  return m[1];
}

const PLATFORM = platformRoleFromBootstrap();
// issue #502 F-1：建库/删库与**跨进程文件锁**一起搬进 `pg-fixture.js`（本文件与
// `delta-not-persisted-db.test.js` 各带一份复制版时，两条腿会在两个新建库里同时改
// `pg_authid` 同一行（bootstrap.sql:37-38 的 ALTER ROLE + 本文件自己的 ALTER/CREATE ROLE），
// advisory lock 按 database OID 分域 ⇒ 互相看不见 ⇒ 偶发 `tuple concurrently updated`。
const fixture = SUPER_DATABASE_URL ? createPgFixture(SUPER_DATABASE_URL, { prefix: 'w280' }) : null;
const adminPool = fixture ? fixture.adminPool : null;
const LOGIN_ROLE = fixture ? fixture.loginRole : '';
const LOGIN_PW = fixture ? fixture.loginPw : '';

const suffix = () => crypto.randomBytes(4).toString('hex');

/** 在注入的实例上换库 / 换登录角色拼连接串（只碰注入的那台）。 */
const dbUrl = (database, user, pw) => fixture.dbUrl(database, user, pw);

/**
 * 建一个全新空库并在结束时删掉（WITH (FORCE)：pg 池可能还占着连接）。
 * `migrate: false` —— 本文件的每条用例**自己控制迁移身份**（超级用户跑 / 平台角色跑 /
 * 非属主角色 fail fast），夹具不许替它先跑一遍。锁仍然整段持有，因为本文件在用例体里
 * 就发集群级 `ALTER ROLE` / `CREATE ROLE`。
 */
const withFreshDatabase = (fn) => fixture.withFreshDatabase(({ database }) => fn(database), { migrate: false });

// 本文件**自己直建**的池也必须挂 error 监听：夹具 `DROP … FORCE` 拆库时，
// 池里正在关闭的空闲客户端可能收到 57P01；pg Pool 无监听者时
// EventEmitter 直接抛出成 uncaughtException ⇒ 整条腿随机红（#758 下半场，
// 口径同 pg-fixture.js）。只加监听，不改断言语义。
const mkPool = (url, opts) => guardPoolErrors(
  createPool(url, opts), (m) => console.error(`[migrate-fresh-db] ${m}`));

/**
 * 把一份迁移 SQL 按**顶层** `;` 切成一条条语句，用来忠实模拟 `psql -f`（无 -1）逐条执行的语义。
 * 跳过 `$$ ... $$` dollar-quote 与 `'...'` 单引号内部的 `;`（DO 块体内有分号不能切）。
 * **同样跳过 `--` 行注释内部的 `;`**：psql 本身认注释，不会在注释里的分号上切语句；
 *   若不跳，头注里形如 `` `UPDATE … NOT NULL;` `` 的示例分号会把注释切碎、残片以反引号开头送到 psql
 *   ⇒ 凭空多出 `42601 syntax error at or near "`"` 碎片（非迁移真错）。注释行仍并入它后面那条语句（合法 SQL）。
 * 注释行会并入它后面那条语句（合法 SQL）；返回体已去首尾空白。剔纯注释语句。
 */
function splitTopLevelStatements(sql) {
  const out = [];
  let cur = '';
  let inDollar = false;
  let inQuote = false;
  for (let i = 0; i < sql.length; i += 1) {
    const c = sql[i];
    if (!inQuote && sql.startsWith('$$', i)) { inDollar = !inDollar; cur += '$$'; i += 1; continue; }
    // `--` 行注释（非 dollar/引号内）：整行摄进 cur，行内的 `;` 不当成语句边界（psql 也不会在注释里切）。
    if (!inDollar && !inQuote && c === '-' && sql[i + 1] === '-') {
      const nl = sql.indexOf('\n', i);
      const seg = nl === -1 ? sql.slice(i) : sql.slice(i, nl);
      cur += seg; i += seg.length - 1; continue;
    }
    if (!inDollar && c === "'") { inQuote = !inQuote; cur += c; continue; }
    if (!inDollar && !inQuote && c === ';') { out.push(cur); cur = ''; continue; }
    cur += c;
  }
  if (cur.trim()) out.push(cur);
  return out
    .map((s) => s.trim())
    .filter((s) => s.replace(/--[^\n]*/g, '').trim().length > 0);
}

async function ownersOf(database) {
  const pool = mkPool(dbUrl(database), { max: 1 });
  try {
    const tbl = await pool.query(
      `SELECT tableowner FROM pg_tables WHERE schemaname = 'public' AND tablename = 'transcript_rounds'`,
    );
    const seq = await pool.query(
      `SELECT sequenceowner FROM pg_sequences WHERE schemaname = 'public' AND sequencename = 'transcript_rounds_append_seq_seq'`,
    );
    const ledger = await pool.query(
      `SELECT tableowner FROM pg_tables WHERE schemaname = 'public' AND tablename = 'schema_migrations'`,
    );
    const canWriteLedger = await pool.query(
      `SELECT has_table_privilege($1, 'public.schema_migrations', 'INSERT') AS ins,
              has_table_privilege($1, 'public.schema_migrations', 'UPDATE') AS upd`,
      [PLATFORM],
    );
    return {
      table: tbl.rows[0]?.tableowner ?? null,
      sequence: seq.rows[0]?.sequenceowner ?? null,
      ledger: ledger.rows[0]?.tableowner ?? null,
      ledgerPrivileges: canWriteLedger.rows[0],
    };
  } finally {
    await pool.end();
  }
}

test('全新空库以超级用户跑全流程（issue #280 现场）：一路到 head，序列与表同属主，台账以平台角色可写', { skip: SKIP }, async () => {
  await withFreshDatabase(async (database) => {
    // 只设 DATABASE_URL（救灾/手工路径的形状）：runner 连的是超级用户，不是表属主。
    const pool = mkPool(dbUrl(database), { max: 1 });
    try {
      const summary = await migrate(pool, {
        env: { DATABASE_URL: dbUrl(database) },
        log: { log: () => {} },
      });
      assert.match(summary.baselineChecksum, /^sha256:[0-9a-f]{64}$/);

      const expected = computeExpectedVersions();
      const ledger = await pool.query(`SELECT version FROM schema_migrations ORDER BY version`);
      assert.deepEqual(
        ledger.rows.map((r) => r.version),
        [...expected].sort(),
        '台账 = baseline + 全部增量（0016 必须在内，正是原失败点）',
      );
      // 行数**从仓库里量**，不写常数：写死「22」的断言在 0022 落地那天就已经过期，
      // 只是本文件无 TEST_DATABASE_URL 时整体 skip ⇒ 拖到 #472 才暴（常数 = 拖过的错话）。
      assert.equal(ledger.rows.length, expected.length,
        `台账行数 = baseline + 全部增量（当前 head=${expected[expected.length - 1]}）`);

      // 这颗雷本身：序列属主必须与表属主一致（PG process_owned_by 的硬要求）。
      const owners = await ownersOf(database);
      assert.equal(owners.table, PLATFORM, '表属主 = bootstrap 归正目标');
      assert.equal(owners.sequence, PLATFORM, '0016 新建的序列属主必须与表同 = 平台角色');
      // 要求 4：SET ROLE 之后循环里的 schema_migrations 写入确实以平台角色执行 ⇒ 它必须有 INSERT/UPDATE。
      assert.equal(owners.ledger, PLATFORM, 'schema_migrations 属主 = 平台角色');
      assert.deepEqual(owners.ledgerPrivileges, { ins: true, upd: true }, '平台角色必须能写台账');

      // RESET ROLE 钉桩：pool max=1 ⇒ 这里拿到的必定是迁移用过的那条连接，角色必须已还原。
      const now = await pool.query('SELECT current_user AS role');
      assert.equal(now.rows[0].role, LOGIN_ROLE, '迁移结束必须还原到连接登录角色');

      // #472 片 A：**PostgreSQL 真的执行了 0029**（不是一段静态字符串里有 IF NOT EXISTS）——
      // 列存在 + 类型/默认值/可空性与迁移文件一致，且对存量行生效（DEFAULT 在 ADD COLUMN 时写入）。
      const col = await pool.query(
        `SELECT column_name, data_type, is_nullable, column_default
           FROM information_schema.columns
          WHERE table_schema = 'public' AND table_name = 'users' AND column_name = 'file_upload_enabled'`,
      );
      assert.equal(col.rows.length, 1, 'users.file_upload_enabled 必须存在于真库');
      assert.equal(col.rows[0].data_type, 'boolean', '类型必须是 boolean');
      assert.equal(col.rows[0].is_nullable, 'NO', 'NOT NULL');
      assert.equal(String(col.rows[0].column_default), 'false', 'DEFAULT false');
      // 重放幂等（单文件约定：可重放）：重跑一次 0029 本体必须不报错。
      await pool.query(fs.readFileSync(path.join(HERE, '../../deploy/migrations/0029-user-file-upload.sql'), 'utf8'));
      const dup = await pool.query(
        `SELECT count(*)::int AS n FROM information_schema.columns
          WHERE table_schema = 'public' AND table_name = 'users' AND column_name = 'file_upload_enabled'`,
      );
      assert.equal(dup.rows[0].n, 1, '重放 0029 不得报错也不得多长一列（ADD COLUMN IF NOT EXISTS）');
    } finally {
      await pool.end();
    }
  });
});

test('compose 形态（连接角色已是平台角色）再跑一遍：幂等 + 一条 SET/RESET ROLE 都不发（不回退 no-op）', { skip: SKIP }, async () => {
  await withFreshDatabase(async (database) => {
    // 这条 `ALTER ROLE` 原本在 `withFreshDatabase` **外面** ⇒ 落在锁外，正是 F-1 那个
    // 「两个进程同时改 pg_authid 同一行」的现场之一。搬进夹具体内 = 在锁内。
    await adminPool.query(`ALTER ROLE ${PLATFORM} PASSWORD '${TEST_PW}' LOGIN`);
    const superPool = mkPool(dbUrl(database), { max: 1 });
    try {
      await migrate(superPool, { env: {}, log: { log: () => {} } });
    } finally {
      await superPool.end();
    }

    // 以平台角色连接（compose 的 MIGRATE_DATABASE_URL 形状），记录语句序列验证「零角色语句」。
    // bootstrap 步骤必须另给超级用户连接（compose 就是这么拆的：BOOTSTRAP_DATABASE_URL）——
    // bootstrap.sql 要 CREATE ROLE / ALTER ROLE / GRANT，非超级用户跑不动（实测 42501）。
    const recorded = [];
    const inner = mkPool(dbUrl(database, PLATFORM, TEST_PW), { max: 1 });
    const recorder = {
      async connect() {
        const c = await inner.connect();
        return {
          query: async (sql, params) => {
            recorded.push(String(sql).replace(/\s+/g, ' ').trim());
            return c.query(sql, params);
          },
          release: () => c.release(),
        };
      },
    };
    const logs = [];
    const composeBootstrapPool = mkPool(dbUrl(database), { max: 1 });
    try {
      const summary = await migrate(recorder, {
        bootstrapPool: composeBootstrapPool,
        env: { MIGRATE_DATABASE_URL: dbUrl(database, PLATFORM, TEST_PW) },
        log: { log: (m) => logs.push(String(m)) },
      });
      assert.match(summary.baselineChecksum, /^sha256:[0-9a-f]{64}$/);
      assert.deepEqual(
        recorded.filter((q) => /^(SET|RESET) ROLE/i.test(q)),
        [],
        `已是平台角色时不得发任何角色语句：${JSON.stringify(recorded.filter((q) => /ROLE/i.test(q)))}`,
      );
      assert.ok(
        logs.some((l) => l.includes('no-op') && l.includes(PLATFORM)),
        `no-op 要留可诊断日志，实得：${JSON.stringify(logs.filter((l) => /no-op/.test(l)))}`,
      );
      const role = await inner.query('SELECT current_user AS role');
      assert.equal(role.rows[0].role, PLATFORM, 'compose 路径的连接角色全程不变（零副作用）');
      const ledger = await inner.query('SELECT count(*)::int AS n FROM schema_migrations');
      assert.equal(ledger.rows[0].n, computeExpectedVersions().length, '重放幂等：台账行数不变');
    } finally {
      await inner.end();
      await composeBootstrapPool.end();
    }
  });
});

test('迁移角色无权限承担 DDL 属主 ⇒ fail fast 报可操作错误（不让人在 0016 里读 PG 内部报错）', { skip: SKIP }, async () => {
  const intruder = `w280_intr_${suffix()}`;
  await withFreshDatabase(async (database) => {
    const superPool = mkPool(dbUrl(database), { max: 1 });
    try {
      await migrate(superPool, { env: {}, log: { log: () => {} } });
      // 模拟「baseline + bootstrap 已就位、增量未落账」的中间态（迁移跑到一半炸掉后的形状）：
      // 增量全是幂等的，重放安全（deploy/migrations/README.md 单文件约定）。
      await superPool.query(`DELETE FROM schema_migrations WHERE version <> '0000_baseline'`);
    } finally {
      await superPool.end();
    }

    await adminPool.query(
      `DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${intruder}') THEN
         CREATE ROLE ${intruder} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE PASSWORD '${TEST_PW}';
       END IF; END $$;`,
    );
    const intruderUrl = dbUrl(database, intruder, TEST_PW);
    const intruderPool = mkPool(intruderUrl, { max: 1 });
    // bootstrap 给超级用户（生产拆分形状）；迁移本体走 intruder（非属主、非成员）。
    // schema 级授权是**分库**的 ⇒ 必须连到该库上发（owner 已由 bootstrap 归正给平台角色，
    // 这里由超级用户代授）。
    const bootstrapPool = mkPool(dbUrl(database), { max: 1 });
    try {
      await bootstrapPool.query(`GRANT CONNECT ON DATABASE ${database} TO ${intruder}`);
      await bootstrapPool.query(`GRANT USAGE ON SCHEMA public TO ${intruder}`);
      await bootstrapPool.query(`GRANT SELECT ON schema_migrations TO ${intruder}`);

      const err = await migrate(intruderPool, {
        bootstrapPool,
        env: { MIGRATE_DATABASE_URL: intruderUrl },
        log: { log: () => {} },
      }).then(() => null, (e) => e);
      assert.ok(err, '非属主且非成员的角色必须失败（静默跳过 = 陷阱还在）');
      const msg = String(err.message);
      assert.match(msg, /MIGRATE_DATABASE_URL/, '必须给出可操作出口');
      assert.ok(msg.includes(PLATFORM), '必须点名目标平台角色');
      assert.ok(msg.includes(intruder), '必须点名当前连接角色');
      assert.match(msg, /DDL 属主/, '必须说清为什么承担不了');
      assert.doesNotMatch(
        msg,
        /sequence must have same owner/,
        '必须在 0016 之前就报人话，而不是把 PG 内部报错甩给人读',
      );
      const role = await intruderPool.query('SELECT current_user AS role');
      assert.equal(role.rows[0].role, intruder, '失败路径也不能把角色残留在这条连接上');
      const applied = await bootstrapPool.query(
        `SELECT count(*)::int AS n FROM schema_migrations WHERE version <> '0000_baseline'`,
      );
      assert.equal(applied.rows[0].n, 0, 'fail fast 后一条增量都不落账');
    } finally {
      await intruderPool.end();
      await bootstrapPool.end();
      await adminPool.query(`DROP ROLE IF EXISTS ${intruder}`).catch(() => {});
    }
  });
});

// issue #503 / 工单 fix-261113-01：迁移 0032 撤三张退役/备份表（`llm_models_retired`、`llm_providers_retired`、
// `transcript_rounds_shape4_bak_20261027`）。静态断言（migrations.test.js）只看文件写了什么；**只有真库能证明
// 下面这四件事**，所以它们全在这里：
//   ① 全新库（baseline → 全部增量）**跑得到 head**——第三张表是 261027 手工建的夹具、不在任何迁移里，
//      全新库里根本没有它 ⇒ 谁把 `IF EXISTS` 写成裸 `DROP TABLE`，新库首次起栈就当场炸（`MIGRATE_ON_START=1`）；
//   ② 三张表**撤完确实不存在**（不是「以为撤了」）；
//   ③ **重放 rc=0**：在已经撤过表的库上把 0032 整文件再跑一遍必须不报错——这是 `IF EXISTS` 的语义证明，
//      不是形式（README「单文件约定」要求每个迁移可整体重放）；
//   ④ **外键那颗雷是真的**：照 0002 + 0010 复现一次改名现场 ⇒ 约束名仍是 `llm_models_provider_id_fkey`
//      （PG 改名不连带重命名约束），且**先撤父表**必然 2BP01、**先撤子表**才过得去。
//      ⇒ 「`llm_models_retired` 必须排在 `llm_providers_retired` 之前」不是洁癖，是顺序错了就红。
test('0032 撤退役/备份表：全新库跑到 head、三张表确实不在、重放 rc=0、外键顺序反过来会炸（2BP01）', { skip: SKIP }, async () => {
  const MIG0032 = fs.readFileSync(
    path.join(HERE, '../../deploy/migrations/0032-drop-retired-tables.sql'), 'utf8');
  const RETIRED = ['llm_models_retired', 'llm_providers_retired', 'transcript_rounds_shape4_bak_20261027'];

  await withFreshDatabase(async (database) => {
    const pool = mkPool(dbUrl(database), { max: 1 });
    try {
      // ① 全新库一路到 head（含 0032）。第三张表不存在 ⇒ 这一步本身就是「IF EXISTS 有没有漏」的判据。
      await migrate(pool, { env: { DATABASE_URL: dbUrl(database) }, log: { log: () => {} } });
      const ledger = await pool.query(`SELECT version FROM schema_migrations ORDER BY version`);
      assert.ok(
        ledger.rows.some((r) => r.version === '0032-drop-retired-tables'),
        '台账必须有 0032（迁移 runner 真的应用了它，而不是只躺在目录里）',
      );
      assert.equal(ledger.rows.length, computeExpectedVersions().length, '台账 = baseline + 全部增量，head 就是最后一个文件');

      // ② 三张表都不在（用 to_regclass：不存在返回 NULL，不会因缺表而报错）。
      for (const t of RETIRED) {
        const r = await pool.query('SELECT to_regclass($1) AS reg', [t]);
        assert.equal(r.rows[0].reg, null, `0032 之后 ${t} 必须已不存在（全新库里也一样撤得掉/本来就没有）`);
      }

      // ③ 重放：库已经撤干净，再整文件跑一遍必须 rc=0（不报错 = IF EXISTS 生效）。
      await pool.query(MIG0032);
      for (const t of RETIRED) {
        const r = await pool.query('SELECT to_regclass($1) AS reg', [t]);
        assert.equal(r.rows[0].reg, null, `重放 0032 不得报错，也不得凭空长出 ${t}`);
      }

      // ③′ 反向自证：同样的第三句去掉 IF EXISTS，在**全新库**上必须炸（42P01）。
      //     这条就是「为什么不许写裸 DROP」的读数，而不是留在注释里的一句相信。
      const bare = await pool
        .query('DROP TABLE transcript_rounds_shape4_bak_20261027')
        .then(() => null, (e) => e);
      assert.ok(bare, '裸 DROP 一张不存在的表必须报错（否则 ③′ 什么都没证明）');
      assert.equal(bare.code, '42P01', `裸 DROP 缺表应是 42P01，实得 ${bare.code}`);

      // ④ 复现 0010 的改名现场：0002 的两张原始表 + 0010 的两条 RENAME（逐字取自那两个迁移文件）。
      const m0002 = fs.readFileSync(path.join(HERE, '../../deploy/migrations/0002-llm-config.sql'), 'utf8');
      const m0010 = fs.readFileSync(path.join(HERE, '../../deploy/migrations/0010-litellm-bindings.sql'), 'utf8');
      const stmtOf = (sql, re, label) => {
        const m = re.exec(sql);
        assert.ok(m, `迁移文件里应能找到 ${label}`);
        return m[0];
      };
      await pool.query(stmtOf(m0002, /CREATE TABLE IF NOT EXISTS llm_providers \([\s\S]*?\n\);/, '0002 建 llm_providers'));
      await pool.query(stmtOf(m0002, /CREATE TABLE IF NOT EXISTS llm_models \([\s\S]*?\n\);/, '0002 建 llm_models'));
      await pool.query(stmtOf(m0010, /ALTER TABLE IF EXISTS llm_providers RENAME TO llm_providers_retired;/, '0010 改名 providers'));
      await pool.query(stmtOf(m0010, /ALTER TABLE IF EXISTS llm_models RENAME TO llm_models_retired;/, '0010 改名 models'));

      // 约束名跟着 child 的**旧表名**（PG 的 RENAME TABLE 不重命名约束）⇒ 0032 头注释里点的那个名字是事实。
      const fk = await pool.query(
        `SELECT con.conname, child.relname AS child, parent.relname AS parent
           FROM pg_constraint con
           JOIN pg_class child  ON child.oid  = con.conrelid
           JOIN pg_class parent ON parent.oid = con.confrelid
          WHERE con.contype = 'f' AND child.relname = 'llm_models_retired'`,
      );
      assert.equal(fk.rows.length, 1, '改名后外键必须还在（它才是决定删除顺序的那个对象）');
      assert.equal(fk.rows[0].conname, 'llm_models_provider_id_fkey', '约束名仍是旧表名那一套（0032 头注释点名的就是它）');
      assert.equal(fk.rows[0].parent, 'llm_providers_retired', 'parent 是 llm_providers_retired ⇒ 它必须后撤');

      // 反着来：先撤父表 ⇒ 必然被依赖挡住（2BP01）。这就是 migrations.test.js 那条 indexOf 顺序断言的真库依据。
      const wrong = await pool.query('DROP TABLE IF EXISTS llm_providers_retired').then(() => null, (e) => e);
      assert.ok(wrong, '先撤父表必须失败（否则删除顺序这条断言是空的）');
      assert.equal(wrong.code, '2BP01', `先撤父表应是 dependent_objects_still_exist（2BP01），实得 ${wrong.code}`);

      // 顺着来：子表先撤，然后父表，两句都过得去 ⇒ 0032 的语句顺序在真库里成立。
      await pool.query('DROP TABLE IF EXISTS llm_models_retired');
      await pool.query('DROP TABLE IF EXISTS llm_providers_retired');
      // 整文件重放仍然 rc=0（此刻三张表都不在）。
      await pool.query(MIG0032);
    } finally {
      await pool.end();
    }
  });
});

// ---------------------------------------------------------------------------
// issue #640：`run_checkpoints` 随 erix-agent 0.33.0 退役（run snapshot 整条竖切）。
// 静态形状闸在 `portal/test/migrations.test.js`，这里补**只有真库能给**的四件事：
//   ① 全新库跑完整条迁移链（含 0041）不炸，head 是当前最后一个迁移（断言在用例里逐字钉住）；
//   ② 跑完之后 `run_checkpoints` **确实不存在**（「先按冻结 baseline 建、再由 0041 撤」这条路真的走通）；
//   ③ DROP 是真 DROP：把 baseline + 0006 的现场重建出来（带 0006 的 session 侧键与部分唯一索引），
//      再跑一遍 0041 ⇒ 表与它的索引一起没了，而 `runs`（FK 的 parent 端）毫发无伤；
//   ④ 幂等：表已没了再跑一遍 0041 仍 rc=0（`IF EXISTS` 生效），且裸 `DROP` 此刻必须 42P01
//      —— 这条反向自证就是「为什么 ①②③ 不是恒真」的读数。
// ---------------------------------------------------------------------------
test('0041 撤 run_checkpoints：全新库跑到 head、表确实不在、DROP 是真撤、重放 rc=0（#640）', { skip: SKIP }, async () => {
  const MIG0041 = fs.readFileSync(
    path.join(HERE, '../../deploy/migrations/0041-retire-run-checkpoints.sql'), 'utf8');
  const MIG0006 = fs.readFileSync(
    path.join(HERE, '../../deploy/migrations/0006-session-transcript.sql'), 'utf8');
  const BASELINE = fs.readFileSync(path.join(HERE, '../../docs/data/schema.sql'), 'utf8');

  await withFreshDatabase(async (database) => {
    const pool = mkPool(dbUrl(database), { max: 1 });
    try {
      // ① 空库 → baseline → bootstrap → 全部增量（含 0041）。0041 的 `SET LOCAL lock_timeout` 在
      //    runner 的事务里跑，这一步本身就是「没写 VACUUM / 没自己 BEGIN」的读数。
      await migrate(pool, { env: { DATABASE_URL: dbUrl(database) }, log: { log: () => {} } });
      const ledger = await pool.query(`SELECT version FROM schema_migrations ORDER BY version`);
      const versions = ledger.rows.map((r) => r.version);
      // includes('0041') 断「0041 确在链上」，head 断「链末」——两件事。
      assert.ok(versions.includes('0041-retire-run-checkpoints'),
        '台账必须有 0041（迁移 runner 真的应用了它，而不是只躺在目录里）');
      // #1015：原来这里把 head 硬钉成历史字符串（`0063-login-auth-methods`），迁移目录一往前走它就烂
      //（而且这文件只在设了 TEST_DATABASE_URL 时才跑 ⇒ CI 里永远看不见）。
      // 改成与迁移目录现算的清单**逐项**比：以后加迁移不用改这里，还比原来更严（中间漏一版也会红）。
      assert.deepEqual(versions, computeExpectedVersions(),
        '台账必须逐项等于当前迁移目录（baseline + 全部增量）');

      // ② 表真的不在了（`to_regclass` 不存在给 NULL，不因缺表报错）。
      const gone = await pool.query(`SELECT to_regclass('public.run_checkpoints') AS reg`);
      assert.equal(gone.rows[0].reg, null, '迁移链跑完 run_checkpoints 必须已不存在');
      // 冻结 baseline 没被改：它**继续包含**那句 CREATE TABLE（新库靠它先建表，才轮得到 0041 去撤）。
      assert.match(BASELINE, /CREATE TABLE run_checkpoints \(/,
        'baseline 是冻结件：删表只在 0041 里做，不许回写 baseline');

      // ③ DROP 是真撤：把现场重建出来（baseline 的建表 + 0006 的 session 侧键与部分唯一索引），
      //    再跑一遍 0041 ⇒ 表与随表的索引都没了，而 parent 端 `runs` 还在。
      const createStmt = /CREATE TABLE run_checkpoints \([\s\S]*?\n\);/.exec(BASELINE);
      assert.ok(createStmt, 'baseline 里应能找到 run_checkpoints 的建表语句（冻结件不许改）');
      // 0006 的两条（先加列、再建部分唯一索引）逐字取自那个冻结文件 —— 缺 `transcript_key` 就建不了索引。
      const addKey = /ALTER TABLE run_checkpoints ADD COLUMN IF NOT EXISTS transcript_key[^;]*;/.exec(MIG0006);
      const sessionIdx = /CREATE UNIQUE INDEX IF NOT EXISTS run_checkpoints_session_uidx[\s\S]*?;/.exec(MIG0006);
      assert.ok(addKey && sessionIdx, '0006 里应能找到 session 侧加列与部分唯一索引（冻结件不许改）');
      await pool.query(createStmt[0]);
      await pool.query(addKey[0]);
      await pool.query(sessionIdx[0]);
      const before = await pool.query(
        `SELECT conname, confdeltype, confrelid::regclass AS parent
           FROM pg_constraint
          WHERE conrelid = 'run_checkpoints'::regclass AND contype = 'f'`);
      assert.equal(before.rows.length, 1, '现场：FK 必须挂在 run_checkpoints（本站是 child 端）');
      assert.equal(before.rows[0].conname, 'run_checkpoints_run_id_fkey');
      assert.equal(String(before.rows[0].parent), 'runs', 'parent 是 runs ⇒ 撤 child 不动 parent');
      assert.equal(before.rows[0].confdeltype, 'a', 'confdeltype = a（NO ACTION）⇒ 撤表不牵连 runs 的行');

      await pool.query(MIG0041);
      assert.equal((await pool.query(`SELECT to_regclass('public.run_checkpoints') AS reg`)).rows[0].reg, null,
        '0041 必须真能把这张表撤掉');
      const idxLeft = await pool.query(
        `SELECT indexname FROM pg_indexes WHERE tablename = 'run_checkpoints'`);
      assert.equal(idxLeft.rows.length, 0, '随表的索引（主键 + 0006 的部分唯一）必须一起没了');
      assert.notEqual((await pool.query(`SELECT to_regclass('public.runs') AS reg`)).rows[0].reg, null,
        'runs（FK parent 端）不得被连带撤掉');

      // ④ 幂等 + 反向自证：此刻表已不在 ⇒ 再跑一遍 0041 必须 rc=0（`IF EXISTS` 生效），
      //    而**裸** DROP 必须 42P01——这条同时证明「②③ 的通过不是因为 PG 宽松」。
      await pool.query(MIG0041);
      assert.equal((await pool.query(`SELECT to_regclass('public.run_checkpoints') AS reg`)).rows[0].reg, null,
        '重放不得凭空长出这张表');
      const bare = await pool.query('DROP TABLE public.run_checkpoints').then(() => null, (e) => e);
      assert.ok(bare, '裸 DROP 一张已不存在的表必须报错（否则上面的幂等断言是恒真的）');
      assert.equal(bare.code, '42P01', `裸 DROP 缺表应是 42P01，实得 ${bare.code}`);

      // ⑤ 台账不许因为「表早没了」而少一行：重放整条链（migrate 再来一遍）仍然幂等。
      await migrate(pool, { env: { DATABASE_URL: dbUrl(database) }, log: { log: () => {} } });
      const again = await pool.query(`SELECT count(*)::int AS n FROM schema_migrations`);
      assert.equal(again.rows[0].n, versions.length, '重放整条迁移链：台账行数不变');
    } finally {
      await pool.end();
    }
  });
});

// ---------------------------------------------------------------------------
// #1034 #6：0054 幂等重放的**专属**断言。上面那些逐迁移重放测试（0029/0032/0041）都验的是
//   「IF EXISTS/IF NOT EXISTS 不报错」；这里进一步钉「重放两次零**变化**」：把 0054 整文件再跑
//   一遍，列与索引逐字不变（`CREATE ... IF NOT EXISTS` 的第二遍是零 DDL 空操作）。只在有 PG 时跑。
test('0054-password-reset-codes：全新库建表成功、整文件重放两次零变化（幂等）', { skip: SKIP }, async () => {
  const MIG0054 = fs.readFileSync(
    path.join(HERE, '../../deploy/migrations/0054-password-reset-codes.sql'), 'utf8');
  await withFreshDatabase(async (database) => {
    const pool = mkPool(dbUrl(database), { max: 1 });
    try {
      await migrate(pool, { env: { DATABASE_URL: dbUrl(database) }, log: { log: () => {} } });
      const ledger = await pool.query('SELECT version FROM schema_migrations ORDER BY version');
      const versions = ledger.rows.map((r) => r.version);
      assert.ok(versions.includes('0054-password-reset-codes'), '台账必须有 0054（runner 真应用了它）');
      assert.deepEqual(versions, computeExpectedVersions(),
        '台账必须逐项等于当前迁移目录（baseline + 全部增量）');

      // 建表确实到位（to_regclass 不存在给 NULL）。
      assert.notEqual(
        (await pool.query(`SELECT to_regclass('public.password_reset_codes') AS reg`)).rows[0].reg, null,
        'password_reset_codes 必须已建');

      // 抓 schema 指纹（列 + 索引），重放整文件后逐字对比。
      const snap = async () => {
        const cols = (await pool.query(
          `SELECT column_name, data_type, is_nullable FROM information_schema.columns
            WHERE table_schema = 'public' AND table_name = 'password_reset_codes'
            ORDER BY ordinal_position`)).rows;
        const idx = (await pool.query(
          `SELECT indexname, indexdef FROM pg_indexes
            WHERE schemaname = 'public' AND tablename = 'password_reset_codes'
            ORDER BY indexname`)).rows;
        return { cols, idx };
      };
      const first = await snap();
      // 指纹不许是空的（否则「重放后仍相等」是恒真的）：至少钉住 code_hash 列与两条索引（主键 + user_idx）。
      assert.ok(first.cols.some((c) => c.column_name === 'code_hash'), '指纹里必须有 code_hash（否则重放断言恒真）');
      assert.ok(first.idx.length >= 2, `至少主键 + password_reset_codes_user_idx 两条索引在指纹里（实得 ${first.idx.length}）`);
      assert.ok(first.idx.some((i) => i.indexname === 'password_reset_codes_user_idx'), 'user_idx 必须在');

      await pool.query(MIG0054); // 重放整文件（IF NOT EXISTS ⇒ 零 DDL）
      const second = await snap();
      assert.deepEqual(second.cols, first.cols, '重放 0054 不得改变任何列');
      assert.deepEqual(second.idx, first.idx, '重放 0054 不得改变索引（不得凭空多/少一条）');

      const again = (await pool.query('SELECT count(*)::int AS n FROM schema_migrations')).rows[0].n;
      assert.equal(again, versions.length, '重放整条链：台账行数不变');
    } finally {
      await pool.end();
    }
  });
});

// ---------------------------------------------------------------------------
// #1088：0057 的全新库效果 + 幂等重放。断两件事：
//   ① 迁移跑完 → runs 有 model 列（可空）、chat_sessions 无 model 列（死列已删）；
//   ② 再跑一遍 0057（IF [NOT] EXISTS）⇒ 列形状零变化（幂等）；同时证明**删列前的非 NULL 预检在列
//     已不存在时跳过**（不炸在「列不存在」上）。只在有 PG 时跑。
// ---------------------------------------------------------------------------
test('0057-runs-model：全新库 runs 有 model 列 / chat_sessions 无 model 列 + 重放幂等', { skip: SKIP }, async () => {
  const MIG0057 = fs.readFileSync(
    path.join(HERE, '../../deploy/migrations/0057-runs-model.sql'), 'utf8');
  await withFreshDatabase(async (database) => {
    const pool = mkPool(dbUrl(database), { max: 1 });
    try {
      await migrate(pool, { env: { DATABASE_URL: dbUrl(database) }, log: { log: () => {} } });
      const hasModel = async (table) => (await pool.query(
        `SELECT 1 FROM information_schema.columns
          WHERE table_schema = 'public' AND table_name = $1 AND column_name = 'model'`,
        [table])).rows.length;
      assert.equal(await hasModel('runs'), 1, '迁移后 runs 必须有 model 列');
      assert.equal(await hasModel('chat_sessions'), 0, '迁移后 chat_sessions 必须无 model 列（死列已删）');
      const nullable = await pool.query(
        `SELECT is_nullable FROM information_schema.columns
          WHERE table_schema = 'public' AND table_name = 'runs' AND column_name = 'model'`);
      assert.equal(nullable.rows[0].is_nullable, 'YES', 'runs.model 必须可空（历史行保持 NULL，不回填）');
      await pool.query(MIG0057); // 幂等重放（IF [NOT] EXISTS ⇒ 零 DDL；且此刻列已不存在 ⇒ 预检必须跳过而不是报错）
      assert.equal(await hasModel('runs'), 1, '重放 0057 后 runs.model 仍在');
      assert.equal(await hasModel('chat_sessions'), 0, '重放 0057 后 chat_sessions 仍无 model 列');
    } finally {
      await pool.end();
    }
  });
});

// ---------------------------------------------------------------------------
// #1088 评审第 2 轮（必改 1）：0057 的**删列前非 NULL 预检**（数据安全护栏）。
//   上一条用例给不了这个信号：全新库里 chat_sessions 一行都没有，「恒 NULL」是平凡的。
//   这里把「旧版本实例 / 其它部署真带着历史值」这个形状造出来：迁移跑完后把列补回来并插一行非 NULL，
//   再重跑 0057 ⇒ 必须**中止**（data_exception）且**列还在**（DDL 未执行、数据未丢）。
//   口径：**宁可让部署卡住、也不静默丢数据**（人工导出确认 → 清空 → 重跑）。只在有 PG 时跑。
// ---------------------------------------------------------------------------
test('0057-runs-model：chat_sessions.model 有非 NULL 值 ⇒ 迁移中止且列还在（删列护栏）', { skip: SKIP }, async () => {
  const MIG0057 = fs.readFileSync(
    path.join(HERE, '../../deploy/migrations/0057-runs-model.sql'), 'utf8');
  await withFreshDatabase(async (database) => {
    const pool = mkPool(dbUrl(database), { max: 1 });
    try {
      await migrate(pool, { env: { DATABASE_URL: dbUrl(database) }, log: { log: () => {} } });
      const hasModel = async (table) => (await pool.query(
        `SELECT 1 FROM information_schema.columns
          WHERE table_schema = 'public' AND table_name = $1 AND column_name = 'model'`,
        [table])).rows.length;

      // ① 干净库（model 全 NULL）：迁移成功、列被删。
      assert.equal(await hasModel('runs'), 1, '① runs.model 必须已加上');
      assert.equal(await hasModel('chat_sessions'), 0, '① 干净库（无非 NULL）迁移后 chat_sessions.model 必须已被删');

      // 还原成「旧实例带着历史值」的形状：列还在 + 1 行非 NULL（全新库表是空的，必须自己造）。
      await pool.query(`ALTER TABLE chat_sessions ADD COLUMN model text`);
      await pool.query(`
        WITH u AS (
          -- 0064 起 users.role_id 是 NOT NULL（角色表）⇒ 造行必须带上；这几格只在有 PG 时才跑，
          -- 0064 之后一直红着没人看见（#1015 同类）。
          INSERT INTO users (login, email, role_id) VALUES ('guardrail-user', 'guardrail@e.io', (SELECT id FROM roles WHERE name = 'fde')) RETURNING id
        ), p AS (
          INSERT INTO projects (user_id, name, repo_url, root_path, slot)
               SELECT id, 'guardrailproj', 'file:///srv/guardrailproj.git', '~/projects/guardrailproj', 0
                 FROM u RETURNING id, user_id
        )
        INSERT INTO chat_sessions (user_id, project_id, model)
             SELECT user_id, id, 'deepseek-v3 (legacy)' FROM p`);
      const nonNull = async () => (await pool.query(
        `SELECT count(*)::int AS n FROM chat_sessions WHERE model IS NOT NULL`)).rows[0].n;
      assert.equal(await nonNull(), 1, '前置条件：此刻确实有 1 行非 NULL');

      // ② 有非 NULL 值 ⇒ 重跑 0057 必须**报错中止**（而不是静默删列），且 DDL 一点没执行。
      const err = await pool.query(MIG0057).then(() => null, (e) => e);
      assert.ok(err, '② 有非 NULL 历史值时重跑 0057 必须报错（静默成功 = 静默丢数据）');
      assert.equal(err.code, '22000', `② 必须是 data_exception(22000)，实得 ${err.code} / ${err.message}`);
      assert.match(String(err.message), /chat_sessions\.model/, '② 错误要点名是哪一列');
      assert.match(String(err.message), /重跑/, '② 错误要告诉运维处置方式（人工确认后重跑）');
      assert.equal(await hasModel('chat_sessions'), 1, '② 中止后列必须还在（DDL 未执行 = 什么都没改）');
      assert.equal(await nonNull(), 1, '② 中止后那行历史值必须还在（没被删列带走）');

      // 处置走通（头注写的三步）：人工清空 ⇒ 重跑 ⇒ 列被删（护栏不是一堵死墙）。
      await pool.query(`UPDATE chat_sessions SET model = NULL WHERE model IS NOT NULL`);
      await pool.query(MIG0057);
      assert.equal(await hasModel('chat_sessions'), 0, '清空后重跑必须把列删掉');

      // ③ 重放：迁移已应用后再次执行同一文件 ⇒ 不报错（预检跳过）。
      const replay = await pool.query(MIG0057).then(() => null, (e) => e);
      assert.equal(replay, null, `③ 已应用后重放必须不报错（预检须容忍列已不存在），实得 ${replay?.message}`);
      assert.equal(await hasModel('runs'), 1, '③ 重放后 runs.model 仍在');

      // 反向自证：护栏不是恒真——此刻该列真的已不在，裸查它必须报「列不存在」（42703）；
      //   这同时说明上面③的通过靠的是预检先判存在性，而不是 PG 对缺列宽松。
      const bare = await pool.query(`SELECT count(*) FROM chat_sessions WHERE model IS NOT NULL`)
        .then(() => null, (e) => e);
      assert.ok(bare, '裸查已删的列必须报错（否则「预检先判存在性」那条断言是恒真的）');
      assert.equal(bare.code, '42703', `裸查缺列应是 42703，实得 ${bare.code}`);
    } finally {
      await pool.end();
    }
  });
});

// ---------------------------------------------------------------------------
// #1088 第 3 轮（本轮病根）：忠实模拟「裸跑 psql -f」——不包事务地逐条执行迁移文件的每条顶层语句。
//   【为什么不能直接 pool.query(整份文件)】实测结论（node-pg 8.23 + PG 16）：单次 query() 发多条
//   语句走 simple query protocol，在 PostgreSQL 侧是**一个隐式事务**——任一 RAISE 全块回滚。所以上面那几条
//   用 pool.query(MIG0057) 恰好也「中止且不丢数据」，抓不到裸跑漏洞。真实 `psql -f`（无 -1、无 ON_ERROR_STOP）
//   **不把整文件包成一个事务**——每条顶层语句各是独立隐式事务、一条错后续照跑，才是本轮发现的丢数据现场。
//   ⇒ 故这里用 splitTopLevelStatements 按顶层 `;` 切开，逐条 pool.query（每条 = 各自独立隐式事务），
//   出错就 catch 继续（模拟无 ON_ERROR_STOP 的 psql），断言事后：列/值仍在、runs.model 未加。
//   【钉住的事实】裸跑安全性依赖「预检与 DDL 在同一个 DO 块（单语句原子）」，**不依赖客户端行为**：
//   切开后没有任何一条顶层语句是裸 ALTER TABLE（DDL 全在 DO 块内），所以 DDL 所在那条 DO 块 RAISE 时整块回滚。
//   只在有 PG 时跑。
// ---------------------------------------------------------------------------
test('0057-runs-model：裸跑逐语句（模拟 psql -f 无事务包装）⇒ 非 NULL 时中止且列/值仍在、runs.model 未加', { skip: SKIP }, async () => {
  const MIG0057 = fs.readFileSync(
    path.join(HERE, '../../deploy/migrations/0057-runs-model.sql'), 'utf8');
  await withFreshDatabase(async (database) => {
    const pool = mkPool(dbUrl(database), { max: 1 });
    try {
      await migrate(pool, { env: { DATABASE_URL: dbUrl(database) }, log: { log: () => {} } });
      const hasModel = async (table) => (await pool.query(
        `SELECT 1 FROM information_schema.columns
          WHERE table_schema = 'public' AND table_name = $1 AND column_name = 'model'`,
        [table])).rows.length;

      // 还原成「旧实例带着历史值」的 0057 前形状：runs 无 model 列、chat_sessions 有 model 列 + 1 行非 NULL。
      await pool.query(`ALTER TABLE runs DROP COLUMN IF EXISTS model`);
      await pool.query(`ALTER TABLE chat_sessions DROP COLUMN IF EXISTS model`);
      await pool.query(`ALTER TABLE chat_sessions ADD COLUMN model text`);
      await pool.query(`
        WITH u AS (
          INSERT INTO users (login, email, role_id) VALUES ('bare-user', 'bare@e.io', (SELECT id FROM roles WHERE name = 'fde')) RETURNING id
        ), p AS (
          INSERT INTO projects (user_id, name, repo_url, root_path, slot)
               SELECT id, 'bareproj', 'file:///srv/bareproj.git', '~/projects/bareproj', 0
                 FROM u RETURNING id, user_id
        )
        INSERT INTO chat_sessions (user_id, project_id, model)
             SELECT user_id, id, 'deepseek-v3 (legacy)' FROM p`);
      const nonNull = async () => (await pool.query(
        `SELECT count(*)::int AS n FROM chat_sessions WHERE model IS NOT NULL`)).rows[0].n;
      assert.equal(await nonNull(), 1, '前置条件：此刻确实有 1 行非 NULL');

      // ★ 结构前提：切开后**没有一条顶层语句是裸 ALTER TABLE**，且 DDL 所在那条本身是 DO 块（与预检同块）。
      //   这正是「裸跑逐条也原子」的结构保证——若是旧形状（预检后跟裸 ALTER），此处会切出裸 ALTER。
      const stmts = splitTopLevelStatements(MIG0057);
      assert.ok(stmts.length >= 2, `切分应得 >= 2 条顶层语句（SET + DO…），实得 ${stmts.length}`);
      const bareAlter = stmts.filter((s) => /^\s*ALTER\s+TABLE/i.test(s.replace(/--[^\n]*/g, '').trim()));
      assert.equal(bareAlter.length, 0,
        `裸跑逐条时顶层不应有裸 ALTER TABLE（DDL 全在 DO 块内），实得 ${bareAlter.length} 条`);
      const ddlStmt = stmts.find((s) => /ALTER TABLE runs ADD COLUMN/i.test(s));
      assert.ok(ddlStmt, '有含 ADD runs.model 的语句');
      assert.match(ddlStmt, /DO\s+\$\$/i, 'ADD runs.model 所在的顶层语句本身就是 DO 块（DDL 与预检同块 ⇒ 单语句原子）');

      // ★ 逐条执行（每条 = 独立隐式事务）、出错就继续（模拟 psql 无 ON_ERROR_STOP）。
      const errs = [];
      for (const s of stmts) {
        const e = await pool.query(s).then(() => null, (err) => err);
        if (e) errs.push(e);
      }
      assert.ok(errs.length >= 1, '非 NULL 时至少预检那条 DO 块会报错（护栏真的触发了）');
      assert.ok(errs.some((e) => e.code === '22000'),
        `其中必须有一条是 data_exception(22000)（预检 RAISE），实得码：${errs.map((e) => e.code).join(',')}`);
      // ★ 修 2（第 4 轮）：预检中止后（runs.model 未加），末尾只读证据块不得再抛第二条 ERROR。
      //   旧形状里它会 `SELECT COUNT(*) FROM runs WHERE model IS NOT NULL` ⇒ `column "model" does not exist`，
      //   裸跑时表现为第二条 ERROR，让人误以为出了两件事。现在它先查 runs.model 存否⇒缺列跳过⇒全程恰好一条 ERROR。
      assert.equal(errs.length, 1,
        `中止后只应有预检这一条 ERROR（证据块缺列须跳过，不再有误导性第二条噪音），实得 ${errs.length} 条：${errs.map((e) => `${e.code}:${e.message}`.slice(0, 80)).join(' | ')}`);
      assert.match(errs[0].message, /chat_sessions\.model 有 1 行非 NULL/, '唯一那条 ERROR 必须是预检的数据护栏报错（不是缺列噪音）');

      // ★ 事后状态（本轮验收核心）：列未被删、历史值未丢、runs.model 未加——DDL 随预检同块回滚了。
      assert.equal(await hasModel('chat_sessions'), 1, '裸跑中止后 chat_sessions.model 必须还在（DDL 随块回滚）');
      assert.equal(await nonNull(), 1, '裸跑中止后那行历史值必须还在（没被删列带走）');
      assert.equal(await hasModel('runs'), 0, '裸跑中止后 runs.model 必须未加（同块回滚）');
    } finally {
      await pool.end();
    }
  });
});

// ---------------------------------------------------------------------------
// 0057 预检的**并发写窗口**（issue #1088 第 4 轮，评审必改）：`SELECT COUNT(*)` 只持读锁，
// 计数之后、DROP COLUMN 之前若有写入者提交一行非 NULL ⇒ 预检形同虚设、值被静默丢弃。
// 修法：计数之前先 `LOCK TABLE chat_sessions IN SHARE ROW EXCLUSIVE MODE`（与 INSERT/UPDATE/DELETE
// 互斥、与纯 SELECT 兼容）。本用例真库验两件事：
//   ① 该锁级别确实挡住并发 UPDATE：A 显式持锁且事务不放 ⇒ B 的 UPDATE 命中 statement_timeout(57014)；
//   ② 一个**已提交**的非 NULL 值（模拟滚动部署里还在跑的旧实例 / 手工 UPDATE 抢在计数前落地）⇒ 迁移预检必须中止。
// 为什么子用例①是确定性而非赌竞态：A 的 `BEGIN; LOCK …` 一旦返回，表锁就握在 A 打开的事务里直到 COMMIT/ROLLBACK，
//   与 B 何时发 UPDATE 无关——这把「SHARE ROW EXCLUSIVE ⊥ UPDATE 的 ROW EXCLUSIVE」钉成可复现事实；
//   「迁移确实用了这个锁、且在 COUNT 之前」由 migrations.test.js 的静态形状断言另行钉死。
// ---------------------------------------------------------------------------
test('0057-runs-model：预检表锁堵并发写窗口（SHARE ROW EXCLUSIVE 挡 UPDATE + 已提交非 NULL 令预检中止）', { skip: SKIP }, async () => {
  const MIG0057 = fs.readFileSync(
    path.join(HERE, '../../deploy/migrations/0057-runs-model.sql'), 'utf8');
  await withFreshDatabase(async (database) => {
    // 先跑到一个既有库（head），再还原成 0057 前形状：runs 无 model、chat_sessions 有 model 列 + 1 行 model IS NULL。
    const boot = mkPool(dbUrl(database), { max: 1 });
    try {
      await migrate(boot, { env: { DATABASE_URL: dbUrl(database) }, log: { log: () => {} } });
      await boot.query(`ALTER TABLE runs DROP COLUMN IF EXISTS model`);
      await boot.query(`ALTER TABLE chat_sessions DROP COLUMN IF EXISTS model`);
      await boot.query(`ALTER TABLE chat_sessions ADD COLUMN model text`);
      await boot.query(`
        WITH u AS (
          INSERT INTO users (login, email, role_id) VALUES ('race-user', 'race@e.io', (SELECT id FROM roles WHERE name = 'fde')) RETURNING id
        ), p AS (
          INSERT INTO projects (user_id, name, repo_url, root_path, slot)
               SELECT id, 'raceproj', 'file:///srv/raceproj.git', '~/projects/raceproj', 0
                 FROM u RETURNING id, user_id
        )
        INSERT INTO chat_sessions (user_id, project_id, model)
             SELECT user_id, id, NULL FROM p`);
    } finally {
      await boot.end();
    }

    const sessionHasModel = async (pool) => (await pool.query(
      `SELECT 1 FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'chat_sessions' AND column_name = 'model'`)).rows.length;

    const poolA = mkPool(dbUrl(database), { max: 1 });
    const poolB = mkPool(dbUrl(database), { max: 1 });
    try {
      // ★ 子用例①（真实并发·确定性）：A 持 SHARE ROW EXCLUSIVE 且事务不提交，B 的 UPDATE 必须被阻塞（57014）。
      const a = await poolA.connect();
      try {
        await a.query('BEGIN');
        await a.query('LOCK TABLE chat_sessions IN SHARE ROW EXCLUSIVE MODE');
        const b = await poolB.connect();
        try {
          await b.query('SET statement_timeout = 200');
          const upd = await b.query(`UPDATE chat_sessions SET model = 'racing-writer' WHERE model IS NULL`)
            .then(() => null, (err) => err);
          assert.ok(upd, 'A 持 SHARE ROW EXCLUSIVE 时，B 的 UPDATE 必须拿不到表锁（应报错而非静默成功）');
          assert.equal(upd.code, '57014',
            `B 的 UPDATE 应因等表锁命中 statement_timeout（57014），实得 ${upd.code}：${upd.message}`);
        } finally {
          b.release();
        }
        await a.query('ROLLBACK'); // 释放锁（未真正改数据）
      } finally {
        a.release();
      }
      // A 释放后，同一条 UPDATE 必须成功（区分「只是被锁挡住」与「被永久拒绝」）。
      const b2 = await poolB.connect();
      try {
        await b2.query('SET statement_timeout = 5000');
        await b2.query(`UPDATE chat_sessions SET model = 'after-release' WHERE model IS NULL`);
        const got = (await b2.query(
          `SELECT count(*)::int AS n FROM chat_sessions WHERE model = 'after-release'`)).rows[0].n;
        assert.equal(got, 1, '锁释放后同一条 UPDATE 必须成功 ⇒ 刚才只是被阻塞');
        await b2.query(`UPDATE chat_sessions SET model = NULL WHERE model = 'after-release'`); // 复位供子用例②
      } finally {
        b2.release();
      }

      // ★ 子用例②（行为正确性 / combo F）：另一连接写入非 NULL 并**提交**（抢在计数前落地的写入者），
      //   再逐条裸跑迁移 ⇒ 预检必须数到它并以 22000 中止（列不删、值不丢、runs.model 未加）。
      const b3 = await poolB.connect();
      try {
        await b3.query(`UPDATE chat_sessions SET model = 'committed-before-count' WHERE model IS NULL`);
      } finally {
        b3.release();
      }
      const runPool = mkPool(dbUrl(database), { max: 1 });
      try {
        const errs = [];
        for (const s of splitTopLevelStatements(MIG0057)) {
          const e = await runPool.query(s).then(() => null, (err) => err);
          if (e) errs.push(e);
        }
        assert.ok(errs.some((e) => e.code === '22000'),
          `并发提交的非 NULL 值必须让预检以 data_exception(22000) 中止，实得码：${errs.map((e) => e.code).join(',')}`);
        assert.equal(await sessionHasModel(runPool), 1, '预检中止 ⇒ chat_sessions.model 仍在（没被 DROP 带走）');
        const kept = (await runPool.query(
          `SELECT count(*)::int AS n FROM chat_sessions WHERE model = 'committed-before-count'`)).rows[0].n;
        assert.equal(kept, 1, '触发中止的那行值必须还在（预检守住了它，没被静默丢弃）');
      } finally {
        await runPool.end();
      }
    } finally {
      await poolA.end();
      await poolB.end();
    }
  });
});
