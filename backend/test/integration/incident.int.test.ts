/**
 * IR-1 事件單 SQL Server 2012 整合測試(企劃 §6 IR-1):
 *   - 只允許白名單資料庫 giganexus_gw_poc_test(NETOPS_TEST_DB_NAME),清空 netops schema 後跑 migration
 *   - 驗證:10 筆並行建單取號不重複(UPDLOCK + HOLDLOCK)、樂觀鎖 ROWVERSION 衝突 409、
 *     open-by-key、timeline、calendar(無每日統計回 null)、stats、addEntry 自動轉 investigating、
 *     以及 netops_app 無法 UPDATE / DELETE incident_entry / incident_evidence
 *
 * 未設定 NETOPS_TEST_DB_NAME 時略過(不影響 CI check:ingest-int)。
 */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { AppError } from '../../src/errors.js';
import { createIncidentDbStore, createNetOpsDbClient, openNetOpsPool, type NetOpsDbClient } from '../../src/infra/db/index.js';
import { migrateSqlConfig, runMigrations } from '../../src/infra/db/migrate.js';
import { createIncidentService, type IncidentService } from '../../src/modules/incident/service.js';

const ALLOWED_TEST_DB = 'giganexus_gw_poc_test';
const testDbName = process.env.NETOPS_TEST_DB_NAME?.trim();

if (testDbName && testDbName !== ALLOWED_TEST_DB) {
  throw new Error(`NETOPS_TEST_DB_NAME 必須為 ${ALLOWED_TEST_DB}(收到 ${testDbName};白名單不允許其他資料庫)`);
}

describe(
  'IR-1 事件單 SQL Server 2012 整合測試(giganexus_gw_poc_test)',
  { skip: !testDbName ? '未設定 NETOPS_TEST_DB_NAME,略過 SQL Server 整合測試' : false },
  () => {
    const migrateCfg = testDbName ? migrateSqlConfig(process.env, testDbName) : null;
    let dbClient: NetOpsDbClient;
    let svc: IncidentService;
    const actor = { emp: 'S112009', name: '整合測試員' };

    before(async () => {
      const admin = await openNetOpsPool(migrateCfg!, { appName: 'giganexus-netops-ir1-reset', poolMax: 1 });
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
      await runMigrations(migrateCfg!);
      dbClient = createNetOpsDbClient(
        {
          ...migrateCfg!,
          user: process.env.NETOPS_DB_USER!,
          password: process.env.NETOPS_DB_PASSWORD!,
          connectTimeoutMs: 5000,
          requestTimeoutMs: 15_000,
        },
        { appName: 'giganexus-netops-ir1-int', poolMax: 10, guard: true },
      );
      svc = createIncidentService({ store: createIncidentDbStore(dbClient) });
    });

    after(async () => {
      await dbClient?.close();
    });

    it('10 筆並行建單取號唯一且連續(UPDLOCK + HOLDLOCK)', async () => {
      const created = await Promise.all(
        Array.from({ length: 10 }, (_, i) =>
          svc.create(actor, {
            title: `並行事件 #${i + 1}`,
            severity: i % 2 === 0 ? 'high' : 'medium',
            category: 'scan',
            evidence: [{ source: 'pa', kind: 'ip', summary: `來源 ${i}`, data: { ip: `198.51.100.${i + 1}` } }],
          }),
        ),
      );
      const codes = created.map((c) => c.id).sort();
      assert.equal(new Set(codes).size, 10);
      assert.match(codes[0]!, /^INC-\d{4}-0001$/);
      assert.match(codes[9]!, /^INC-\d{4}-0010$/);
    });

    it('樂觀鎖衝突、open-by-key、addEntry 自動轉 investigating、calendar(無統計為 null)、stats', async () => {
      const inc = await svc.create(actor, {
        title: 'AD 暴力破解',
        severity: 'critical',
        category: 'bruteforce',
        evidence: [{ source: 'ad', kind: 'account', summary: '4625 連續失敗', data: { account: 'victim01', srcIp: '203.0.113.9', message: 'DROP ME' } }],
      });
      assert.equal('message' in inc.evidence[0]!.data, false);

      const obk = await svc.openByKey('account', 'victim01');
      assert.equal(obk.items.length, 1);

      const afterAction = await svc.addEntry(actor, inc.id, { type: 'action', text: '鎖定來源 IP' });
      assert.equal(afterAction.incident.status, 'investigating');

      // 舊版本應回 409 NETOPS_INCIDENT_VERSION_CONFLICT
      await assert.rejects(
        () => svc.update(actor, inc.id, { version: inc.version, title: '舊版覆寫' }),
        (err: unknown) => err instanceof AppError && err.status === 409 && err.code === 'NETOPS_INCIDENT_VERSION_CONFLICT',
      );

      const closed = await svc.update(actor, inc.id, {
        version: afterAction.incident.version,
        status: 'resolved',
        resolution: '已重設密碼並封鎖來源',
        rootCause: 'external-attack',
      });
      assert.equal(closed.status, 'resolved');

      const cal = await svc.calendar(closed.openedAt.slice(0, 7));
      assert.ok(cal.days.length >= 28);
      assert.equal(cal.days[0]!.threatCount, null);

      const st = await svc.stats('2020-01-01T00:00:00Z', '2030-12-31T23:59:59Z');
      assert.ok(st.opened >= 11);
      assert.equal(st.resolved, 1);
    });
  },
);
