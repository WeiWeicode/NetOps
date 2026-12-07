import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { loadNetOpsDb } from '../../src/config.js';
import { AppError } from '../../src/errors.js';
import {
  createNetOpsDbClient,
  findMigrationBoundaryViolations,
  findSql2012Violations,
  isDbUnavailableError,
  rowVerFromHex,
  rowVerToHex,
} from '../../src/infra/db/index.js';

describe('SQL Server 2012 語法與 migration 邊界檢查(DB-1)', () => {
  it('偵測 SQL Server 2016+ 不支援語法,並忽略字串與註解', () => {
    const bad = `
      -- CREATE OR ALTER VIEW x AS SELECT 1
      SELECT 'DROP TABLE IF EXISTS a', JSON_VALUE(data, '$.a'), STRING_AGG(name, ','), TRIM(code) FROM netops.incident;
      DROP TABLE IF EXISTS netops.tmp;
    `;
    const v = findSql2012Violations(bad).map((x) => x.rule);
    assert.deepEqual(v.sort(), ['drop-if-exists', 'json-functions', 'string-agg', 'trim']);
  });

  it('偵測 migration 越界(CREATE SCHEMA 與其他 schema)', () => {
    const bad = `
      CREATE SCHEMA [netops];
      SELECT * FROM gw.api_route;
      SELECT * FROM [file_svc].file_object;
      DROP TABLE dbo.foo;
    `;
    const v = findMigrationBoundaryViolations(bad).map((x) => x.rule);
    assert.equal(v.filter((r) => r === 'create-schema').length, 1);
    assert.equal(v.filter((r) => r === 'forbidden-schema').length, 3);
  });

  it('baseline migration SQL 符合 2012 語法、只含 netops.、具冪等保護與 DENY 稽核防竄改', () => {
    const dir = path.resolve(process.cwd(), 'db/migrations');
    const folders = readdirSync(dir).sort();
    assert.ok(folders.length >= 1, '至少應有一支 baseline migration');
    const sql = readFileSync(path.join(dir, folders[0]!, 'migration.sql'), 'utf8');

    assert.deepEqual(findSql2012Violations(sql), []);
    assert.deepEqual(findMigrationBoundaryViolations(sql), []);

    for (const tbl of [
      'incident',
      'incident_key',
      'incident_evidence',
      'incident_entry',
      'incident_seq',
      'daily_metric',
      'daily_top',
      'daily_rollup_status',
      'report',
      'report_history',
    ]) {
      assert.match(sql, new RegExp(`IF OBJECT_ID\\(N'\\[netops\\]\\.\\[${tbl}\\]', N'U'\\) IS NULL`), `缺少 ${tbl} 冪等保護`);
    }
    assert.match(sql, /IF DATABASE_PRINCIPAL_ID\(N'netops_app_role'\) IS NULL/);
    assert.match(sql, /DENY UPDATE, DELETE ON OBJECT::\[netops\]\.\[incident_entry\] TO \[netops_app_role\]/);
    assert.match(sql, /DENY UPDATE, DELETE ON OBJECT::\[netops\]\.\[incident_evidence\] TO \[netops_app_role\]/);
  });
});

describe('rowVer 樂觀鎖轉換', () => {
  it('8-byte Buffer 與 16 位 hex 互轉;無效格式拋錯', () => {
    const buf = Buffer.from('00000000000007d1', 'hex');
    const hex = rowVerToHex(buf);
    assert.equal(hex, '00000000000007d1');
    assert.deepEqual(rowVerFromHex(hex), buf);
    assert.throws(() => rowVerFromHex('xyz'), /row_ver/);
    assert.throws(() => rowVerFromHex('0011'), /row_ver/);
  });
});

describe('loadNetOpsDb 設定(DB-1)', () => {
  it('未設定 NETOPS_DB_HOST 回 null;dev 可用明文密碼且連線逾時上限 5000ms', () => {
    const warnings: string[] = [];
    assert.equal(loadNetOpsDb({}, 'dev', warnings), null);

    const cfg = loadNetOpsDb(
      {
        NETOPS_DB_HOST: '10.10.130.220',
        NETOPS_DB_NAME: 'giganexus_gw_test',
        NETOPS_DB_USER: 'netops_app',
        NETOPS_DB_PASSWORD: 'secret',
      },
      'dev',
      warnings,
    );
    assert.ok(cfg);
    assert.equal(cfg.port, 1433);
    assert.equal(cfg.connectTimeoutMs, 5000);
    assert.throws(
      () =>
        loadNetOpsDb(
          {
            NETOPS_DB_HOST: '10.10.130.220',
            NETOPS_DB_NAME: 'giganexus_gw_test',
            NETOPS_DB_USER: 'netops_app',
            NETOPS_DB_PASSWORD: 'secret',
            NETOPS_DB_CONNECT_TIMEOUT_MS: '10000',
          },
          'dev',
          warnings,
        ),
      /NETOPS_DB_CONNECT_TIMEOUT_MS/,
    );
  });

  it('正式區設定明文 NETOPS_DB_PASSWORD 一律啟動失敗;test / prod 有設主機但缺密碼或必填欄也啟動失敗', () => {
    const warnings: string[] = [];
    assert.throws(() => loadNetOpsDb({ NETOPS_DB_PASSWORD: 'plain' }, 'prod', warnings), /NETOPS_DB_PASSWORD_FILE|明文/);
    assert.throws(
      () => loadNetOpsDb({ NETOPS_DB_HOST: '10.10.130.220', NETOPS_DB_NAME: 'giganexus_gw_test', NETOPS_DB_USER: 'netops_app' }, 'test', warnings),
      /NETOPS_DB_PASSWORD_FILE/,
    );
  });
});

describe('NetOpsDbClient 斷線轉 424 NETOPS_DB_UNAVAILABLE', () => {
  it('連線失敗與逾時轉成 424 NETOPS_DB_UNAVAILABLE,先記 warn(含錯誤代碼、不含密碼);ping 回 false', async () => {
    const logged: { obj: Record<string, unknown>; msg: string }[] = [];
    const client = createNetOpsDbClient(
      { host: '127.0.0.1', port: 1433, database: 'giganexus_gw_poc_test', user: 'netops_app', password: 'SUPER_SECRET_PASSWORD', connectTimeoutMs: 1000, requestTimeoutMs: 5000 },
      {
        log: { warn: (obj, msg) => logged.push({ obj, msg }) },
        openPool: async () => {
          const err = new Error('Login failed for user') as Error & { code: string };
          err.code = 'ELOGIN';
          throw err;
        },
      },
    );
    assert.equal(isDbUnavailableError({ code: 'ETIMEOUT' }), true);
    assert.equal(isDbUnavailableError({ code: 'OTHER' }), false);
    await assert.rejects(
      () => client.withDb(async () => 'ok'),
      (err: unknown) => err instanceof AppError && err.status === 424 && err.code === 'NETOPS_DB_UNAVAILABLE',
    );
    assert.equal(logged.length, 1);
    assert.equal(logged[0]!.obj.code, 'ELOGIN');
    assert.equal(JSON.stringify(logged[0]).includes('SUPER_SECRET_PASSWORD'), false);
    assert.equal(await client.ping(), false);
  });
});
