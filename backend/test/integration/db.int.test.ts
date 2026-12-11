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
  AD_FLAG_DISABLED,
  AD_FLAG_PWD_NEVER_EXPIRES,
  adObjectChange,
  createAdDirectoryDbStore,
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
  type AdObjectInput,
  type NetOpsDatabase,
} from '../../src/infra/db/index.js';
import { AppError } from '../../src/errors.js';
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

  it('AO-2a AD 目錄快照 5 張表:交易套用、runId 冪等、巢狀展開防循環、ad_object_change 禁 UPDATE/DELETE、VPN 群組樂觀鎖', async () => {
    const store = createAdDirectoryDbStore({ withDb: (fn) => fn(db, pool), ping: async () => true, close: async () => undefined });
    const t0 = new Date('2026-12-10T03:00:00.000Z');
    const userGuid = '13121110-1514-1716-1819-1a1b1c1d1e1f';
    const grpAGuid = '23222120-2524-2726-2829-2a2b2c2d2e2f';
    const grpBGuid = '33323130-3534-3736-3839-3a3b3c3d3e3f';
    const ouGuid = '43424140-4544-4746-4849-4a4b4c4d4e4f';

    const baseObj = (over: Partial<AdObjectInput> & Pick<AdObjectInput, 'objectGuid' | 'objectClass' | 'dn'>): AdObjectInput => ({
      domain: 'gsmc.com.tw',
      ouPath: 'VPN Group',
      name: null,
      sam: null,
      upn: null,
      displayName: null,
      department: null,
      title: null,
      mail: null,
      description: null,
      flags: 0,
      lockoutAt: null,
      lockoutKnown: null,
      accountExpiresAt: null,
      lastLogonAt: null,
      pwdLastSetAt: null,
      groupScope: null,
      groupSecurity: null,
      managedBy: null,
      dnsHostName: null,
      os: null,
      osVersion: null,
      hasGpLink: null,
      usnChanged: null,
      createdAt: t0,
      changedAt: t0,
      deletedAt: null,
      syncedAt: t0,
      ...over,
    });

    const firstBatch = {
      run: {
        runId: 'GSMC-DC1-20261210T030000Z-F1',
        domain: 'gsmc.com.tw',
        computer: 'GSMC-DC1',
        dcDnsHostName: 'GSMC-DC1.gsmc.com.tw',
        invocationId: '6f1d2c3b-4a59-4e68-8f7a-0b1c2d3e4f50',
        kind: 'full' as const,
        snapshotId: 'GSMC-DC1-20261210T030000Z-F1',
        usnFrom: null,
        highestCommittedUsn: 120010,
        segmentCount: 1,
        totalObjects: 4,
        upsertedCount: 4,
        deletedCount: 0,
        changeCount: 2,
        startedAt: t0,
        finishedAt: t0,
        status: 'ok' as const,
        message: null,
      },
      syncedAt: t0,
      upserts: [
        baseObj({
          objectGuid: userGuid,
          objectClass: 'user',
          dn: 'CN=S112009,OU=IT,DC=gsmc,DC=com,DC=tw',
          ouPath: 'IT',
          name: 'S112009',
          sam: 'S112009',
          displayName: '測試使用者',
          department: '資訊部',
          flags: AD_FLAG_PWD_NEVER_EXPIRES,
          lockoutAt: new Date('2026-12-10T02:50:00.000Z'),
          lockoutKnown: true,
          accountExpiresAt: new Date('2027-12-31T00:00:00.000Z'),
          usnChanged: 120001,
        }),
        baseObj({
          objectGuid: grpAGuid,
          objectClass: 'group',
          dn: 'CN=VPN-GSMC-Notes,OU=VPN Group,DC=gsmc,DC=com,DC=tw',
          name: 'VPN-GSMC-Notes',
          sam: 'VPN-GSMC-NOTES',
          groupScope: 'global',
          groupSecurity: true,
          usnChanged: 120002,
        }),
        baseObj({
          objectGuid: grpBGuid,
          objectClass: 'group',
          dn: 'CN=VPN-Sub,OU=VPN Group,DC=gsmc,DC=com,DC=tw',
          name: 'VPN-Sub',
          sam: 'VPN-SUB',
          groupScope: 'global',
          groupSecurity: true,
          usnChanged: 120003,
        }),
        baseObj({
          objectGuid: ouGuid,
          objectClass: 'organizationalUnit',
          dn: 'OU=VPN Group,DC=gsmc,DC=com,DC=tw',
          name: 'VPN Group',
          hasGpLink: true,
          usnChanged: 120004,
        }),
      ],
      deleteGuids: [],
      // 刻意建立巢狀循環 grpA -> grpB -> grpA 與 grpB -> user,驗證遞迴 CTE 不會無窮迴圈
      memberAdds: [
        { groupGuid: grpAGuid, memberGuid: grpBGuid },
        { groupGuid: grpBGuid, memberGuid: grpAGuid },
        { groupGuid: grpBGuid, memberGuid: userGuid },
      ],
      memberRemoves: [],
      changes: [
        {
          occurredAt: t0,
          domain: 'gsmc.com.tw',
          objectGuid: userGuid,
          objectClass: 'user' as const,
          changeType: 'create' as const,
          source: 'snapshot',
        },
        {
          occurredAt: t0,
          domain: 'gsmc.com.tw',
          objectGuid: grpBGuid,
          objectClass: 'group' as const,
          changeType: 'member_add' as const,
          relatedGuid: userGuid,
          source: 'snapshot',
        },
      ],
    };

    const r1 = await store.applySyncBatch(firstBatch);
    assert.deepEqual(r1, { applied: true, duplicateRun: false, skippedMembers: 0 });
    // 同 runId 重送必須冪等略過
    const r2 = await store.applySyncBatch(firstBatch);
    assert.deepEqual(r2, { applied: false, duplicateRun: true, skippedMembers: 0 });

    // M1:memberAdds 含不存在於 ad_object 的成員(例跨網域 FSP、contact),交易成功、該邊略過並回傳 skippedMembers
    const missingMemberGuid = '99999999-9999-9999-9999-999999999999';
    const tSkip = new Date('2026-12-10T03:05:00.000Z');
    const rSkip = await store.applySyncBatch({
      run: {
        ...firstBatch.run,
        runId: 'GSMC-DC1-20261210T030500Z-I0',
        kind: 'incremental',
        snapshotId: null,
        usnFrom: 120011,
        highestCommittedUsn: 120012,
        totalObjects: 0,
        upsertedCount: 0,
        deletedCount: 0,
        changeCount: 0,
        startedAt: tSkip,
        finishedAt: tSkip,
      },
      syncedAt: tSkip,
      upserts: [],
      deleteGuids: [],
      memberAdds: [
        { groupGuid: grpAGuid, memberGuid: missingMemberGuid },
        { groupGuid: grpAGuid, memberGuid: userGuid },
      ],
      memberRemoves: [],
      changes: [],
    });
    assert.deepEqual(rSkip, { applied: true, duplicateRun: false, skippedMembers: 1 });
    const grpAMembersAfterSkip = await store.listGroupMembersByGroups([grpAGuid]);
    assert.deepEqual(
      grpAMembersAfterSkip.map((m) => m.memberGuid).sort(),
      [userGuid, grpBGuid].sort(),
      '不存在的成員邊應略過,有效成員邊應寫入',
    );
    // 清除測試新增的 grpA -> user 邊,保留原本 grpA -> grpB -> user 巢狀結構供下方深度測試驗證
    const tCleanup = new Date('2026-12-10T03:06:00.000Z');
    await store.applySyncBatch({
      run: {
        ...firstBatch.run,
        runId: 'GSMC-DC1-20261210T030600Z-I0',
        kind: 'incremental',
        snapshotId: null,
        usnFrom: 120013,
        highestCommittedUsn: 120013,
        totalObjects: 0,
        upsertedCount: 0,
        deletedCount: 0,
        changeCount: 0,
        startedAt: tCleanup,
        finishedAt: tCleanup,
      },
      syncedAt: tCleanup,
      upserts: [],
      deleteGuids: [],
      memberAdds: [],
      memberRemoves: [{ groupGuid: grpAGuid, memberGuid: userGuid }],
      changes: [],
    });

    // 巢狀展開含防循環:grpA 展開應得 grpB(depth 1)與 user(depth 2),不含自己且不爆遞迴
    const effective = await store.listEffectiveGroupMembers(grpAGuid, 10);
    assert.deepEqual(effective, [
      { memberGuid: grpBGuid, minDepth: 1 },
      { memberGuid: userGuid, minDepth: 2 },
    ]);

    // 雙向查異動歷史:查 user 可看到 create 與作為 relatedGuid 的 member_add
    const userChanges = await store.listObjectChanges(userGuid, 20);
    assert.equal(userChanges.length, 2);

    // 稽核防竄改:netops_app 對 ad_object_change 的 UPDATE 與 DELETE 必須被 SQL Server 拒絕
    await assert.rejects(
      () => db.update(adObjectChange).set({ source: 'tampered' }).where(eq(adObjectChange.objectGuid, userGuid)),
      /permission|權限|denied/i,
    );
    await assert.rejects(
      () => db.delete(adObjectChange).where(eq(adObjectChange.objectGuid, userGuid)),
      /permission|權限|denied/i,
    );

    // VPN 群組設定與樂觀鎖
    const vg1 = await store.upsertVpnGroup({
      groupGuid: grpAGuid,
      kind: 'access',
      paRules: ['VPN-GSMC-Notes'],
      descMatchesPolicy: false,
      note: '說明欄 IP 與規則不同',
      isManualKind: false,
      updatedAt: t0,
      updatedByEmp: null,
      updatedByName: null,
    });
    assert.match(vg1.version, /^[0-9a-f]{16}$/);
    const vg2 = await store.upsertVpnGroup({
      groupGuid: grpAGuid,
      kind: 'access',
      paRules: ['VPN-GSMC-Notes'],
      descMatchesPolicy: true,
      note: '已確認',
      isManualKind: false,
      updatedAt: new Date('2026-12-10T04:00:00.000Z'),
      updatedByEmp: 'S112009',
      updatedByName: '測試員',
      expectedVersion: vg1.version,
    });
    assert.notEqual(vg2.version, vg1.version);
    await assert.rejects(
      () =>
        store.upsertVpnGroup({
          groupGuid: grpAGuid,
          kind: 'base',
          paRules: [],
          descMatchesPolicy: null,
          note: null,
          isManualKind: true,
          updatedAt: new Date('2026-12-10T04:05:00.000Z'),
          updatedByEmp: 'S112009',
          updatedByName: '測試員',
          expectedVersion: vg1.version,
        }),
      (err: unknown) => err instanceof AppError && err.status === 409 && err.code === 'NETOPS_AD_VPN_GROUP_VERSION_CONFLICT',
    );

    // 軟刪除 + 停用帳號計數驗證
    const t1 = new Date('2026-12-10T03:15:00.000Z');
    await store.applySyncBatch({
      run: {
        ...firstBatch.run,
        runId: 'GSMC-DC1-20261210T031500Z-I1',
        kind: 'incremental',
        snapshotId: null,
        usnFrom: 120011,
        highestCommittedUsn: 120020,
        totalObjects: 1,
        upsertedCount: 1,
        deletedCount: 1,
        changeCount: 1,
        startedAt: t1,
        finishedAt: t1,
      },
      syncedAt: t1,
      upserts: [
        baseObj({
          objectGuid: userGuid,
          objectClass: 'user',
          dn: 'CN=S112009,OU=IT,DC=gsmc,DC=com,DC=tw',
          ouPath: 'IT',
          name: 'S112009',
          sam: 'S112009',
          flags: AD_FLAG_DISABLED,
          lockoutAt: null,
          lockoutKnown: false,
          syncedAt: t1,
        }),
      ],
      deleteGuids: [grpBGuid],
      memberAdds: [],
      memberRemoves: [],
      changes: [
        {
          occurredAt: t1,
          domain: 'gsmc.com.tw',
          objectGuid: grpBGuid,
          objectClass: 'group',
          changeType: 'delete',
          source: 'snapshot',
        },
      ],
    });

    const statuses = await store.listDomainStatuses();
    const gsmc = statuses.find((s) => s.domain === 'gsmc.com.tw');
    assert.ok(gsmc);
    assert.deepEqual(gsmc.counts, {
      total: 3,
      users: 1,
      enabledUsers: 0,
      disabledUsers: 1,
      groups: 1,
      computers: 0,
      ous: 1,
    });
    assert.equal(gsmc.lastRun?.runId, 'GSMC-DC1-20261210T031500Z-I1');
    assert.equal(gsmc.lastFullRun?.runId, 'GSMC-DC1-20261210T030000Z-F1');
    // grpB 軟刪除後其群組成員邊已清掉
    assert.deepEqual(await store.listGroupMembersByGroups([grpAGuid, grpBGuid]), []);
    // N4:檢驗 skippedMembers 寫入 ad_sync_run.message
    const skipRun = await store.getRunById('GSMC-DC1-20261210T030500Z-I0');
    assert.match(skipRun?.message ?? '', /略過 1 筆/);
  });

  it('AO-2c N3 效能基準:第一次完整快照(1,600 物件 + 3,000 群組成員邊)單一交易耗時量測', async () => {
    const store = createAdDirectoryDbStore({ withDb: (fn) => fn(db, pool), ping: async () => true, close: async () => undefined });
    const t0 = new Date('2026-12-10T04:00:00.000Z');
    const domain = 'bench.gsmc.local';
    const mkGuid = (prefix: string, idx: number) => `${prefix}-0000-4000-8000-${String(idx).padStart(12, '0')}`;

    const upserts: AdObjectInput[] = [];
    const base = (objectGuid: string, objectClass: AdObjectInput['objectClass'], dn: string, sam: string | null): AdObjectInput => ({
      objectGuid,
      domain,
      objectClass,
      dn,
      ouPath: 'Bench',
      name: sam,
      sam,
      upn: null,
      displayName: null,
      department: null,
      title: null,
      mail: null,
      description: null,
      flags: 0,
      lockoutAt: null,
      lockoutKnown: objectClass === 'user' ? true : null,
      accountExpiresAt: null,
      lastLogonAt: null,
      pwdLastSetAt: null,
      groupScope: objectClass === 'group' ? 'global' : null,
      groupSecurity: objectClass === 'group' ? true : null,
      managedBy: null,
      dnsHostName: null,
      os: null,
      osVersion: null,
      hasGpLink: objectClass === 'organizationalUnit' ? false : null,
      usnChanged: 1,
      createdAt: t0,
      changedAt: t0,
      deletedAt: null,
      syncedAt: t0,
    });

    // 貼近 GSMC 實況:533 user + 406 group + 439 computer + 222 OU = 1,600 物件
    for (let i = 1; i <= 533; i++) upserts.push(base(mkGuid('10000001', i), 'user', `CN=U${i},OU=Bench,DC=bench,DC=local`, `U${i}`));
    for (let i = 1; i <= 406; i++) upserts.push(base(mkGuid('20000002', i), 'group', `CN=G${i},OU=Bench,DC=bench,DC=local`, `G${i}`));
    for (let i = 1; i <= 439; i++) upserts.push(base(mkGuid('30000003', i), 'computer', `CN=PC${i},OU=Bench,DC=bench,DC=local`, `PC${i}$`));
    for (let i = 1; i <= 222; i++) upserts.push(base(mkGuid('40000004', i), 'organizationalUnit', `OU=O${i},DC=bench,DC=local`, null));

    const memberAdds: { groupGuid: string; memberGuid: string }[] = [];
    for (let g = 1; g <= 100; g++) {
      const groupGuid = mkGuid('20000002', g);
      for (let m = 1; m <= 30; m++) {
        const userIdx = ((g * 7 + m) % 533) + 1;
        memberAdds.push({ groupGuid, memberGuid: mkGuid('10000001', userIdx) });
      }
    }
    const changes = upserts.map((u) => ({
      occurredAt: t0,
      domain,
      objectGuid: u.objectGuid,
      objectClass: u.objectClass,
      changeType: 'create' as const,
      source: 'snapshot',
    }));

    const start = performance.now();
    const res = await store.applySyncBatch({
      run: {
        runId: 'BENCH-FULL-1600',
        domain,
        computer: 'BENCH-DC1',
        dcDnsHostName: 'BENCH-DC1.bench.local',
        invocationId: '00000000-0000-4000-8000-000000000001',
        kind: 'full',
        snapshotId: 'BENCH-FULL-1600',
        usnFrom: null,
        highestCommittedUsn: 999999,
        segmentCount: 4,
        totalObjects: upserts.length,
        upsertedCount: upserts.length,
        deletedCount: 0,
        changeCount: changes.length,
        startedAt: t0,
        finishedAt: t0,
        status: 'ok',
        message: null,
      },
      syncedAt: t0,
      upserts,
      deleteGuids: [],
      memberAdds,
      memberRemoves: [],
      changes,
    });
    const elapsedMs = Math.round(performance.now() - start);
    console.log(`[AO-2c N3] 第一次完整快照(${upserts.length} 物件 + ${memberAdds.length} 成員邊 + ${changes.length} 異動)單一交易耗時: ${elapsedMs} ms`);
    assert.deepEqual(res, { applied: true, duplicateRun: false, skippedMembers: 0 });
    const summary = (await store.listDomainStatuses()).find((d) => d.domain === domain);
    assert.equal(summary?.counts.total, 1600);
  });

  it('AO-2c MR !296 M1:getLastOkFullRunTotal 只回指定網域最近一次 status = ok 的完整快照筆數', async () => {
    const store = createAdDirectoryDbStore({ withDb: (fn) => fn(db, pool), ping: async () => true, close: async () => undefined });
    const domain = 'm1-safeguard.gsmc.local';
    const otherDomain = 'm1-other.gsmc.local';
    const mkRun = (
      runId: string,
      opts: {
        domain?: string;
        kind: 'full' | 'incremental';
        status: 'ok' | 'warning' | 'discarded' | 'failed';
        totalObjects: number;
        at: string;
      },
    ) => ({
      runId,
      domain: opts.domain ?? domain,
      computer: 'M1-DC1',
      dcDnsHostName: 'M1-DC1.m1-safeguard.gsmc.local',
      invocationId: '00000000-0000-4000-8000-000000000002',
      kind: opts.kind,
      snapshotId: opts.kind === 'full' ? runId : null,
      usnFrom: opts.kind === 'incremental' ? 100 : null,
      highestCommittedUsn: 200,
      segmentCount: 1,
      totalObjects: opts.totalObjects,
      upsertedCount: opts.totalObjects,
      deletedCount: 0,
      changeCount: 0,
      startedAt: new Date(opts.at),
      finishedAt: new Date(opts.at),
      status: opts.status,
      message: null,
    });

    // 尚無任何紀錄 → null
    assert.equal(await store.getLastOkFullRunTotal(domain), null);

    // 只有 incremental ok → 仍回 null
    await store.recordSyncRun(mkRun('M1-INC-1', { kind: 'incremental', status: 'ok', totalObjects: 50, at: '2026-12-11T01:00:00.000Z' }));
    assert.equal(await store.getLastOkFullRunTotal(domain), null);

    // 第 1 次完整快照 ok(1,600 筆)→ 回 1600
    await store.recordSyncRun(mkRun('M1-FULL-OK-1', { kind: 'full', status: 'ok', totalObjects: 1600, at: '2026-12-11T02:00:00.000Z' }));
    assert.equal(await store.getLastOkFullRunTotal(domain), 1600);

    // 後續出現 full warning(800)、discarded(0)、failed(0)與其他網域 ok(999)→ 基準仍回 1600
    await store.recordSyncRun(mkRun('M1-FULL-WARN-1', { kind: 'full', status: 'warning', totalObjects: 800, at: '2026-12-11T03:00:00.000Z' }));
    await store.recordSyncRun(mkRun('M1-FULL-DISC-1', { kind: 'full', status: 'discarded', totalObjects: 0, at: '2026-12-11T04:00:00.000Z' }));
    await store.recordSyncRun(mkRun('M1-FULL-FAIL-1', { kind: 'full', status: 'failed', totalObjects: 0, at: '2026-12-11T05:00:00.000Z' }));
    await store.recordSyncRun(mkRun('M1-OTHER-OK-1', { domain: otherDomain, kind: 'full', status: 'ok', totalObjects: 999, at: '2026-12-11T06:00:00.000Z' }));
    assert.equal(await store.getLastOkFullRunTotal(domain), 1600);

    // 確認 listDomainStatuses().lastFullRun 維持不變(仍包含 warning)
    const status = (await store.listDomainStatuses()).find((s) => s.domain === domain);
    assert.equal(status?.lastFullRun?.runId, 'M1-FULL-WARN-1');
    assert.equal(status?.lastFullRun?.status, 'warning');

    // 新的完整快照 ok(1,650 筆)→ 基準更新為 1650(大寫網域正規化亦符合)
    await store.recordSyncRun(mkRun('M1-FULL-OK-2', { kind: 'full', status: 'ok', totalObjects: 1650, at: '2026-12-11T07:00:00.000Z' }));
    assert.equal(await store.getLastOkFullRunTotal(domain.toUpperCase()), 1650);
  });
});
