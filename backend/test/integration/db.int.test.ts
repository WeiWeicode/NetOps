/**
 * NetOps SQL Server 2012 整合測試(DB-1;docs/DATABASE.md §0.2、企劃 §6):
 *   - 只使用專用整合測試庫 giganexus_gw_poc_test(NETOPS_TEST_DB_NAME),嚴禁指向 giganexus_gw_test / giganexus_gw
 *   - 只清空並重建 netops schema,不碰 gw.* / file_svc.*
 *   - 驗證:從零建表、baseline 冪等、netops.__netops_migrations、SQL 2012 執行期檢查、netops_app 無法存取 gw.*、
 *     且對 incident_entry / incident_evidence 的 UPDATE / DELETE 被資料庫拒絕
 *
 * 執行:cd backend && npm run test:db-int(需在 .env 設定 NETOPS_DB_HOST、NETOPS_TEST_DB_NAME=giganexus_gw_poc_test、
 *      NETOPS_MIGRATE_USER/PASSWORD、NETOPS_DB_USER/PASSWORD)。
 * 未設定 NETOPS_TEST_DB_NAME 時略過(避免影響 CI check:ingest-int 的 Redis/ClickHouse 整合測試)。
 */
import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import { after, before, describe, it } from 'node:test';
import { eq } from 'drizzle-orm';
import type sql from 'mssql';
import {
  createNetOpsDb,
  dailyMetric,
  incident,
  incidentEntry,
  incidentEvidence,
  incidentKey,
  incidentSeq,
  openNetOpsPool,
  report,
  reportHistory,
  rowVerToHex,
  type NetOpsDatabase,
} from '../../src/infra/db/index.js';
import { MIGRATIONS_SCHEMA, MIGRATIONS_TABLE, migrateSqlConfig, runMigrations } from '../../src/infra/db/migrate.js';
import { createVpnSessionDbStore } from '../../src/infra/db/vpn-sessions.js';
import type { VpnSession } from '../../src/modules/vpn/core/pairing.js';

const ALLOWED_TEST_DB = 'giganexus_gw_poc_test';
const testDbName = process.env.NETOPS_TEST_DB_NAME?.trim();

if (testDbName && testDbName !== ALLOWED_TEST_DB) {
  throw new Error(`NETOPS_TEST_DB_NAME 必須為 ${ALLOWED_TEST_DB}(收到 ${testDbName};整合測試會清空 netops schema,白名單不允許其他資料庫)`);
}

describe('NetOps SQL Server 2012(schema netops,giganexus_gw_poc_test)', { skip: !testDbName ? '未設定 NETOPS_TEST_DB_NAME,略過 SQL Server 整合測試' : false }, () => {
  const migrateCfg = testDbName ? migrateSqlConfig(process.env, testDbName) : null;
  let pool: sql.ConnectionPool;
  let db: NetOpsDatabase;

  /** 只清空 netops schema 的 FK 與資料表(含 __netops_migrations);只用 SQL Server 2012 語法 */
  async function resetNetopsSchema(): Promise<void> {
    const admin = await openNetOpsPool(migrateCfg!, { appName: 'giganexus-netops-int-reset', poolMax: 1 });
    try {
      await admin.request().batch(`
        DECLARE @stmt NVARCHAR(MAX) = N'';
        SELECT @stmt = @stmt + N'ALTER TABLE ' + QUOTENAME(s.name) + N'.' + QUOTENAME(t.name)
          + N' DROP CONSTRAINT ' + QUOTENAME(fk.name) + N';' + CHAR(10)
        FROM sys.foreign_keys fk
        JOIN sys.tables t ON t.object_id = fk.parent_object_id
        JOIN sys.schemas s ON s.schema_id = t.schema_id
        WHERE s.name = N'netops';
        IF LEN(@stmt) > 0 EXEC sp_executesql @stmt;

        SET @stmt = N'';
        SELECT @stmt = @stmt + N'DROP TABLE ' + QUOTENAME(s.name) + N'.' + QUOTENAME(t.name) + N';' + CHAR(10)
        FROM sys.tables t
        JOIN sys.schemas s ON s.schema_id = t.schema_id
        WHERE s.name = N'netops';
        IF LEN(@stmt) > 0 EXEC sp_executesql @stmt;
      `);
    } finally {
      await admin.close();
    }
  }

  before(async () => {
    await resetNetopsSchema();
    await runMigrations(migrateCfg!);
    // 模擬 baseline 情境:表都已在,清掉 __netops_migrations 後重跑 migration 不可報錯、不重建
    const admin = await openNetOpsPool(migrateCfg!, { appName: 'giganexus-netops-int-baseline', poolMax: 1 });
    try {
      await admin.request().query(`DROP TABLE [${MIGRATIONS_SCHEMA}].[${MIGRATIONS_TABLE}];`);
    } finally {
      await admin.close();
    }
    await runMigrations(migrateCfg!);

    pool = await openNetOpsPool(
      {
        ...migrateCfg!,
        user: process.env.NETOPS_DB_USER!,
        password: process.env.NETOPS_DB_PASSWORD!,
        connectTimeoutMs: 5000,
        requestTimeoutMs: 15_000,
      },
      { appName: 'giganexus-netops-int', poolMax: 4 },
    );
    db = createNetOpsDb(pool, true);
  });

  after(async () => {
    await pool?.close();
  });

  it('migration 紀錄在 netops.__netops_migrations,且 app 帳號無法存取 gw.*', async () => {
    const r = await pool.request().query(`SELECT COUNT(*) AS n FROM [${MIGRATIONS_SCHEMA}].[${MIGRATIONS_TABLE}]`);
    assert.equal(r.recordset[0].n, readdirSync(new URL('../../db/migrations/', import.meta.url)).length);
    await assert.rejects(pool.request().query('SELECT TOP 1 * FROM gw.api_route'), /permission|權限|denied|Invalid object/i);
  });

  it('Drizzle 讀寫事件單 / 統計 / 報告(含 ROWVERSION 與 SQL 2012 執行期守門),且 incident_entry / incident_evidence 禁止 UPDATE / DELETE', async () => {
    const now = new Date('2026-12-04T00:00:00.000Z');
    await db.insert(incidentSeq).values({ year: 2026, lastNo: 1 });

    await db.insert(incident).values({
      code: 'INC-2026-0001',
      title: '測試事件單',
      severity: 'high',
      category: 'scan',
      status: 'open',
      sources: 'pa',
      openedAt: now,
      openedByEmp: 'S112009',
      openedByName: '測試員',
      updatedAt: now,
      updatedByEmp: 'S112009',
    });

    const [created] = await db.select().from(incident).where(eq(incident.code, 'INC-2026-0001'));
    assert.ok(created);
    assert.match(rowVerToHex(created.rowVer), /^[0-9a-f]{16}$/);

    await db.insert(incidentKey).values({ incidentId: created.id, keyType: 'ip', keyValue: '203.0.113.5' });
    await db.insert(incidentEvidence).values({
      incidentId: created.id,
      source: 'pa',
      kind: 'ip',
      summary: '外部掃描',
      data: JSON.stringify({ ip: '203.0.113.5' }),
      capturedAt: now,
      capturedByEmp: 'S112009',
      capturedByName: '測試員',
    });
    await db.insert(incidentEntry).values({
      incidentId: created.id,
      at: now,
      byEmp: 'S112009',
      byName: '測試員',
      type: 'note',
      text: '建單說明',
    });

    // 稽核防竄改:netops_app 對 incident_entry / incident_evidence 的 UPDATE 與 DELETE 必須被 SQL Server 拒絕
    await assert.rejects(
      () => db.update(incidentEntry).set({ text: '竄改' }).where(eq(incidentEntry.incidentId, created.id)),
      /permission|權限|denied/i,
    );
    await assert.rejects(
      () => db.delete(incidentEntry).where(eq(incidentEntry.incidentId, created.id)),
      /permission|權限|denied/i,
    );
    await assert.rejects(
      () => db.update(incidentEvidence).set({ summary: '竄改' }).where(eq(incidentEvidence.incidentId, created.id)),
      /permission|權限|denied/i,
    );
    await assert.rejects(
      () => db.delete(incidentEvidence).where(eq(incidentEvidence.incidentId, created.id)),
      /permission|權限|denied/i,
    );

    // 每日統計與報告表也可正常讀寫
    await db.insert(dailyMetric).values({ day: '2026-12-03', source: 'pa', metric: 'threat_total', value: 42 });
    await db.insert(report).values({
      type: 'weekly',
      periodKey: '2026-W49',
      status: 'draft',
      content: JSON.stringify({ sections: [] }),
      generatedAt: now,
    });
    const [rep] = await db.select().from(report).where(eq(report.periodKey, '2026-W49'));
    assert.ok(rep);
    await db.insert(reportHistory).values({
      reportId: rep.id,
      content: rep.content,
      archivedAt: now,
    });
  });

  it('VP-2 vpn_session:同一天重寫冪等、日結狀態 upsert(failed 不動筆數)、保留年限刪除', async () => {
    const store = createVpnSessionDbStore({ withDb: (fn) => fn(db, pool), ping: async () => true, close: async () => undefined });
    const t = Date.UTC(2026, 11, 8, 1, 0, 0);
    const s1: VpnSession = {
      account: 'S000001', accountRaw: 'corp\\S000001', machine: 'NB000-S000001', loginAt: t, logoutAt: t + 3_600_000, durationSec: 3600, endReason: 'logout',
      publicIp: '203.0.113.10', privateIp: '172.16.3.20', region: 'TW', clientVer: '6.2.1', os: 'Windows',
    };
    const s2: VpnSession = { ...s1, machine: 'iPhone', loginAt: t + 7_200_000, logoutAt: null, durationSec: null, endReason: 'open' };
    const at = new Date();
    await store.replaceDay('2026-12-08', [s1, s2], 'partial', 1, at);
    await store.replaceDay('2026-12-08', [s1, s2], 'partial', 1, at);
    const rows = await pool.request().query<{ n: number }>(`SELECT COUNT(*) AS n FROM netops.vpn_session WHERE login_day = '2026-12-08'`);
    assert.equal(rows.recordset[0]!.n, 2, '重寫同一天不重複');
    const [day] = await store.readDays('2026-12-08', '2026-12-08');
    assert.deepEqual([day!.status, day!.sessionCount, day!.openCount], ['partial', 2, 1]);
    await store.recordDay('2026-12-08', 'failed', 1, 'ClickHouse 查詢失敗', at);
    const [failed] = await store.readDays('2026-12-08', '2026-12-08');
    assert.deepEqual([failed!.status, failed!.sessionCount, failed!.error], ['failed', 2, 'ClickHouse 查詢失敗']);
    const [back] = (await pool.request().query<{ account_raw: string; logout_at: Date | null }>(`SELECT account_raw, logout_at FROM netops.vpn_session WHERE machine = N'iPhone'`)).recordset;
    assert.equal(back!.account_raw, 'corp\\S000001');
    assert.equal(back!.logout_at, null);
    assert.equal(await store.purgeBefore('2026-12-09'), 2);
    assert.deepEqual(await store.readDays('2026-12-01', '2026-12-31'), []);
  });
});
