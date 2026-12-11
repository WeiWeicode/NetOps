import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  AD_FLAG_DISABLED,
  AD_FLAG_PWD_NEVER_EXPIRES,
  AD_FLAG_PWD_NOT_REQUIRED,
  createAdDirectoryDbStore,
  decodeAdFlags,
  encodeAdFlags,
  extractOuPath,
  findMigrationBoundaryViolations,
  findSql2012Violations,
  isAccountLockedOut,
  type NetOpsDbClient,
} from '../../src/infra/db/index.js';

describe('AO-2a migration 靜態檢查(SQL Server 2012、schema 邊界、冪等與稽核 DENY)', () => {
  it('ao2a-ad-directory migration 符合 2012 語法、含 5 張表冪等保護、lockout / expires 欄位與 ad_object_change DENY', () => {
    const dir = path.resolve(process.cwd(), 'db/migrations');
    const folder = readdirSync(dir)
      .sort()
      .find((name) => name.includes('ao2a-ad-directory'));
    assert.ok(folder, '應存在 ao2a-ad-directory migration 資料夾');
    const sqlText = readFileSync(path.join(dir, folder, 'migration.sql'), 'utf8');

    assert.deepEqual(findSql2012Violations(sqlText), []);
    assert.deepEqual(findMigrationBoundaryViolations(sqlText), []);

    for (const tbl of ['ad_object', 'ad_group_member', 'ad_object_change', 'ad_vpn_group', 'ad_sync_run']) {
      assert.match(sqlText, new RegExp(`IF OBJECT_ID\\(N'\\[netops\\]\\.\\[${tbl}\\]', N'U'\\) IS NULL`), `缺少 ${tbl} 冪等保護`);
    }
    for (const fk of ['fk_ad_group_member_group', 'fk_ad_group_member_member', 'fk_ad_vpn_group_object']) {
      assert.match(sqlText, new RegExp(`sys\\.foreign_keys WHERE name = N'${fk}'`), `缺少 ${fk} 冪等保護`);
    }
    for (const ix of [
      'ix_ad_group_member_member',
      'ix_ad_object_domain_class',
      'ix_ad_object_domain_sam',
      'ix_ad_object_sam',
      'ix_ad_object_change_obj_at',
      'ix_ad_object_change_related_at',
      'ix_ad_object_change_domain_at',
      'ix_ad_sync_run_domain_started',
    ]) {
      assert.match(sqlText, new RegExp(`sys\\.indexes WHERE name = N'${ix}'`), `缺少 ${ix} 冪等保護`);
    }
    // Q16 必填欄位
    assert.match(sqlText, /\[lockout_at\] datetime2\(3\)/);
    assert.match(sqlText, /\[lockout_known\] bit/);
    assert.match(sqlText, /\[account_expires_at\] datetime2\(3\)/);
    // 稽核不可變表 DENY
    assert.match(sqlText, /IF DATABASE_PRINCIPAL_ID\(N'netops_app_role'\) IS NULL/);
    assert.match(sqlText, /DENY UPDATE, DELETE ON OBJECT::\[netops\]\.\[ad_object_change\] TO \[netops_app_role\]/);
  });

  it('AO-1 fixture 已複製到 backend/test/fixtures 且格式完整', () => {
    const raw = readFileSync(path.resolve(process.cwd(), 'test/fixtures/directory-payload.json'), 'utf8');
    const data = JSON.parse(raw) as { schemaVersion: number; domain: string; sync: { kind: string; runId: string }; objects: unknown[] };
    assert.equal(data.schemaVersion, 1);
    assert.equal(data.domain, 'gsmc.com.tw');
    assert.equal(data.sync.kind, 'full');
    assert.equal(data.objects.length, 4);
  });
});

describe('AO-2a 純函式(flags 位元、lockoutTime 三態判斷、DN 拆 OU 路徑)', () => {
  it('encodeAdFlags / decodeAdFlags 對應三個白名單旗標', () => {
    assert.equal(encodeAdFlags(null), 0);
    assert.equal(encodeAdFlags({ disabled: false }), 0);
    assert.equal(
      encodeAdFlags({ disabled: true, passwordNeverExpires: true, passwordNotRequired: false }),
      AD_FLAG_DISABLED | AD_FLAG_PWD_NEVER_EXPIRES,
    );
    assert.equal(
      encodeAdFlags({ disabled: true, passwordNeverExpires: true, passwordNotRequired: true }),
      AD_FLAG_DISABLED | AD_FLAG_PWD_NEVER_EXPIRES | AD_FLAG_PWD_NOT_REQUIRED,
    );
    assert.deepEqual(decodeAdFlags(AD_FLAG_DISABLED | AD_FLAG_PWD_NOT_REQUIRED), {
      disabled: true,
      passwordNeverExpires: false,
      passwordNotRequired: true,
    });
  });

  it('isAccountLockedOut 正確處理三態:省略(不明)回 null、null 回 false、有時間依鎖定期間判斷(Q16)', () => {
    const now = new Date('2026-12-10T10:30:00Z');
    // 欄位省略(無法解析或非 user):絕不當成未鎖定
    assert.equal(isAccountLockedOut(false, null, 30, now), null);
    assert.equal(isAccountLockedOut(null, null, 30, now), null);
    // 明確送 null(= 0):未鎖定
    assert.equal(isAccountLockedOut(true, null, 30, now), false);
    // 鎖定時間在 30 分鐘內:鎖定中
    assert.equal(isAccountLockedOut(true, '2026-12-10T10:15:00Z', 30, now), true);
    // 鎖定時間已超過 30 分鐘:已自動解鎖
    assert.equal(isAccountLockedOut(true, '2026-12-10T09:59:59Z', 30, now), false);
    // 鎖定期間為 0(需管理員手動解鎖):只要有時間就仍是鎖定中
    assert.equal(isAccountLockedOut(true, '2026-12-01T00:00:00Z', 0, now), true);
  });

  it('extractOuPath 正確由上而下組合 OU 路徑並處理跳脫逗號與預設容器', () => {
    assert.equal(extractOuPath('CN=S112009,OU=IT,DC=gsmc,DC=com,DC=tw'), 'IT');
    assert.equal(extractOuPath('CN=Alice,OU=Infra,OU=IT,DC=gsmc,DC=com,DC=tw'), 'IT/Infra');
    assert.equal(extractOuPath('OU=VPN Group,DC=gsmc,DC=com,DC=tw'), 'VPN Group');
    assert.equal(extractOuPath('CN=Doe\\, John,OU=Dept\\, A,OU=Corp,DC=gsmc,DC=com,DC=tw'), 'Corp/Dept, A');
    assert.equal(extractOuPath('CN=Administrator,CN=Users,DC=gsmc,DC=com,DC=tw'), '');
  });
});

describe('AO-2a AdDirectoryStore 查詢語法(SQL 2012 合規與分批參數保護)', () => {
  function createMockClient(onQuery: (sqlText: string, params: Record<string, unknown>) => unknown[] = () => []): NetOpsDbClient {
    const fakePool = {
      request() {
        const params: Record<string, unknown> = {};
        return {
          input(name: string, _type: unknown, value: unknown) {
            params[name] = value;
            return this;
          },
          async query(sqlText: string) {
            return { recordset: onQuery(sqlText, params), rowsAffected: [1] };
          },
        };
      },
    };
    return {
      withDb: (fn) => fn({} as never, fakePool as never),
      ping: async () => true,
      close: async () => undefined,
    };
  }

  it('所有讀取查詢皆通過 SQL Server 2012 靜態語法檢查與 schema 邊界檢查', async () => {
    const queries: string[] = [];
    const store = createAdDirectoryDbStore(
      createMockClient((q) => {
        queries.push(q);
        return [];
      }),
    );

    await store.getRunById('run-1');
    await store.getLastOkFullRunTotal('gsmc.com.tw');
    await store.listActiveObjectsByDomain('GSMC.COM.TW');
    await store.listObjectsByGuids(['13121110-1514-1716-1819-1a1b1c1d1e1f']);
    await store.listGroupMembersByGroups(['23222120-2524-2726-2829-2a2b2c2d2e2f']);
    await store.listAllGroupMembersByDomain('gsmc.com.tw');
    await store.listDomainStatuses();
    await store.listRecentSyncRuns('gsmc.com.tw', 10);
    await store.listEffectiveGroupMembers('23222120-2524-2726-2829-2a2b2c2d2e2f', 10);
    await store.listObjectChanges('13121110-1514-1716-1819-1a1b1c1d1e1f', 50);
    await store.listVpnGroups('gsmc.com.tw');

    assert.ok(queries.length >= 13);
    for (const q of queries) {
      assert.deepEqual(findSql2012Violations(q), [], `SQL 違反 2012 語法:${q}`);
      assert.deepEqual(findMigrationBoundaryViolations(q), [], `SQL 越界:${q}`);
    }
  });

  it('listObjectsByGuids 與 listGroupMembersByGroups 超過 500 筆自動分批查詢,不觸發 SQL Server 2100 參數上限', async () => {
    const objBatchSizes: number[] = [];
    const grpBatchSizes: number[] = [];
    const store = createAdDirectoryDbStore(
      createMockClient((q, params) => {
        if (q.includes('FROM netops.ad_object')) objBatchSizes.push(Object.keys(params).length);
        if (q.includes('FROM netops.ad_group_member')) grpBatchSizes.push(Object.keys(params).length);
        return [];
      }),
    );

    const guids = Array.from({ length: 505 }, (_, i) => `00000000-0000-0000-0000-${String(i).padStart(12, '0')}`);
    await store.listObjectsByGuids(guids);
    await store.listGroupMembersByGroups(guids);

    assert.deepEqual(objBatchSizes, [500, 5]);
    assert.deepEqual(grpBatchSizes, [500, 5]);
  });

  it('listDomainStatuses 正確彙整各網域物件計數與最新 / 最新完整快照', async () => {
    const t1 = new Date('2026-12-10T03:00:00.000Z');
    const t2 = new Date('2026-12-10T03:15:00.000Z');
    const store = createAdDirectoryDbStore(
      createMockClient((q) => {
        if (q.includes('GROUP BY domain, object_class')) {
          return [
            { domain: 'gsmc.com.tw', object_class: 'user', cnt: 10, disabled_users: 3 },
            { domain: 'gsmc.com.tw', object_class: 'group', cnt: 5, disabled_users: 0 },
            { domain: 'gsmc.com.tw', object_class: 'computer', cnt: 4, disabled_users: 0 },
            { domain: 'gsmc.com.tw', object_class: 'organizationalUnit', cnt: 2, disabled_users: 0 },
          ];
        }
        if (q.includes("kind = 'full'")) {
          return [
            {
              run_id: 'run-full-1',
              domain: 'gsmc.com.tw',
              computer: 'GSMC-DC1',
              dc_dns_host_name: 'GSMC-DC1.gsmc.com.tw',
              invocation_id: 'inv-1',
              kind: 'full',
              snapshot_id: 'run-full-1',
              usn_from: null,
              highest_committed_usn: 120010,
              segment_count: 1,
              total_objects: 21,
              upserted_count: 21,
              deleted_count: 0,
              change_count: 21,
              started_at: t1,
              finished_at: t1,
              status: 'ok',
              message: null,
            },
          ];
        }
        return [
          {
            run_id: 'run-inc-2',
            domain: 'gsmc.com.tw',
            computer: 'GSMC-DC1',
            dc_dns_host_name: 'GSMC-DC1.gsmc.com.tw',
            invocation_id: 'inv-1',
            kind: 'incremental',
            snapshot_id: null,
            usn_from: 120011,
            highest_committed_usn: 120020,
            segment_count: 1,
            total_objects: 2,
            upserted_count: 2,
            deleted_count: 0,
            change_count: 2,
            started_at: t2,
            finished_at: t2,
            status: 'ok',
            message: null,
          },
        ];
      }),
    );

    const list = await store.listDomainStatuses();
    assert.equal(list.length, 1);
    assert.deepEqual(list[0]!.counts, {
      total: 21,
      users: 10,
      enabledUsers: 7,
      disabledUsers: 3,
      groups: 5,
      computers: 4,
      ous: 2,
    });
    assert.equal(list[0]!.lastRun?.runId, 'run-inc-2');
    assert.equal(list[0]!.lastFullRun?.runId, 'run-full-1');
  });

  it('M1:ad-directory.ts applySyncBatch 成員寫入 SQL 確認 member_guid 存在於 ad_object 且符合 SQL 2012', () => {
    const src = readFileSync(path.resolve(process.cwd(), 'src/infra/db/ad-directory.ts'), 'utf8');
    assert.match(src, /IF EXISTS \(SELECT 1 FROM netops\.ad_object WHERE object_guid = @memberGuid\)/);
    assert.match(src, /skippedMembers/);
  });

  it('MR !296 M1:getLastOkFullRunTotal 只查指定網域最近一次 kind = full 且 status = ok 的 total_objects', async () => {
    const captured: { sql: string; params: Record<string, unknown> }[] = [];
    const storeHit = createAdDirectoryDbStore(
      createMockClient((q, params) => {
        captured.push({ sql: q, params });
        return [{ total_objects: 1600 }];
      }),
    );
    const hit = await storeHit.getLastOkFullRunTotal('GSMC.COM.TW');
    assert.equal(hit, 1600);
    assert.equal(captured.length, 1);
    assert.equal(captured[0]!.params.domain, 'gsmc.com.tw');
    assert.match(captured[0]!.sql, /kind\s*=\s*'full'/);
    assert.match(captured[0]!.sql, /status\s*=\s*'ok'/);
    assert.doesNotMatch(captured[0]!.sql, /warning/);

    const storeEmpty = createAdDirectoryDbStore(createMockClient(() => []));
    assert.equal(await storeEmpty.getLastOkFullRunTotal('gsmc.com.tw'), null);
  });
});
