/**
 * AO-7 SmartIT 串接(S1–S3)單元與 API 測試(docs/AD-OBJECT-VPN-PLAN.md §7.1、Q12–Q15):
 *   - S1: /v1/vpn/sessions 附 smartItManaged / smartItSerial;/v1/vpn/permission-review 產出 ⑥ 非 SmartIT 納管電腦(不分大小寫、去網域後綴)
 *   - S2: /v1/ad/health-checks 產出 AD 工作站與 Server 未納管 SmartIT(分開呈現、排除 Domain Controller 與停用/久未登入電腦)
 *   - S3: /v1/ad/health-checks 產出 SmartIT 端點對應 AD 停用/到期/離職 OU 帳號(附最後回報時間與 serial)
 *   - 降級保護:SmartIT 無法連線時僅 SmartIT 相關項標示 smartItAvailable=false,整頁與其餘所有檢查均回 200 不受影響
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { after, before, describe, it } from 'node:test';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { buildApp } from '../../src/app.js';
import { loadConfig } from '../../src/config.js';
import {
  AD_FLAG_DISABLED,
  type AdDirectoryDomainSummary,
  type AdDirectoryStore,
  type AdGroupMemberRow,
  type AdObjectChangeRow,
  type AdObjectRow,
  type AdSyncRunRow,
  type AdVpnGroupRow,
} from '../../src/infra/db/ad-directory.js';
import type {
  VpnDayRow,
  VpnSessionPageFilter,
  VpnSessionQueryStore,
  VpnSessionRangeFilter,
  VpnSessionRow,
} from '../../src/infra/db/vpn-sessions.js';
import type { SmartItEndpointSource } from '../../src/infra/mssql/smartit-endpoints.js';
import { buildMembershipGraph } from '../../src/modules/ad-directory/core/ou-tree.js';
import { computeAdHealthChecks } from '../../src/modules/ad-directory/core/health.js';
import { normalizeComputerName, type SmartItCrossRefSnapshot } from '../../src/modules/endpoints/service.js';
import { isMobileVpnOs } from '../../src/modules/vpn/core/ad-linkage.js';

const NOW_MS = Date.parse('2026-12-11T08:00:00Z');
const RECENT_ISO = '2026-12-09T03:00:00.000Z';
const OLD_ISO = '2026-01-01T03:00:00.000Z';

const U_ACTIVE = '17000000-0000-4000-8000-000000000001';
const U_DISABLED = '17000000-0000-4000-8000-000000000002';
const U_RESIGNED = '17000000-0000-4000-8000-000000000003';
const C_MANAGED = '37000000-0000-4000-8000-000000000001';
const C_WS_MISSING = '37000000-0000-4000-8000-000000000002';
const C_SRV_MISSING = '37000000-0000-4000-8000-000000000003';
const C_DC_OU = '37000000-0000-4000-8000-000000000004';
const C_DC_FLAG = '37000000-0000-4000-8000-000000000005';
const C_STALE = '37000000-0000-4000-8000-000000000006';
const C_DISABLED = '37000000-0000-4000-8000-000000000007';

function makeObj(partial: Partial<AdObjectRow> & { objectGuid: string; objectClass: AdObjectRow['objectClass'] }): AdObjectRow {
  return {
    domain: 'gsmc.com.tw',
    dn: `CN=${partial.name ?? 'obj'},DC=gsmc,DC=com,DC=tw`,
    ouPath: '',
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
    lockoutKnown: partial.objectClass === 'user' ? true : null,
    accountExpiresAt: null,
    lastLogonAt: RECENT_ISO,
    pwdLastSetAt: null,
    groupScope: partial.objectClass === 'group' ? 'global' : null,
    groupSecurity: partial.objectClass === 'group' ? true : null,
    managedBy: null,
    dnsHostName: null,
    os: null,
    osVersion: null,
    hasGpLink: null,
    usnChanged: 1,
    createdAt: '2025-01-01T00:00:00.000Z',
    changedAt: '2026-12-01T00:00:00.000Z',
    deletedAt: null,
    syncedAt: '2026-12-11T03:00:00.000Z',
    ...partial,
  };
}

class FakeAdStore implements AdDirectoryStore {
  objects = new Map<string, AdObjectRow>();
  members: AdGroupMemberRow[] = [];
  changes: AdObjectChangeRow[] = [];
  runs = new Map<string, AdSyncRunRow>();
  vpnGroups = new Map<string, AdVpnGroupRow>();

  async getRunById(id: string) { return this.runs.get(id) ?? null; }
  async getLastOkFullRunTotal() { return this.objects.size; }
  async listActiveObjectsByDomain(d: string) { return [...this.objects.values()].filter((o) => o.domain === d.toLowerCase() && !o.deletedAt); }
  async listAllActiveObjects(d?: string) { return d ? this.listActiveObjectsByDomain(d) : [...this.objects.values()].filter((o) => !o.deletedAt); }
  async getObjectByGuid(g: string) { return this.objects.get(g.toLowerCase()) ?? null; }
  async listObjectsByGuids(gs: readonly string[]) { return gs.map((g) => this.objects.get(g.toLowerCase())).filter((x): x is AdObjectRow => Boolean(x)); }
  async listGroupMembersByGroups(gs: readonly string[]) { const s = new Set(gs.map((x) => x.toLowerCase())); return this.members.filter((m) => s.has(m.groupGuid)); }
  async listAllGroupMembersByDomain() { return [...this.members]; }
  async listAllGroupMembers() { return [...this.members]; }
  async listMemberOfGroups(m: string) { return buildMembershipGraph(this.members, new Set(this.objects.keys())).effectiveMemberOf(m); }
  async listEffectiveGroupMembers(g: string) { return [...buildMembershipGraph(this.members, new Set(this.objects.keys())).effectiveMembers(g).entries()].map(([memberGuid, minDepth]) => ({ memberGuid, minDepth })); }
  async applySyncBatch() { return { applied: true, duplicateRun: false, skippedMembers: 0 }; }
  async recordSyncRun() { return true; }
  async confirmDeletionWarning() { return { ok: false as const, reason: 'not-found' as const }; }
  async listDomainStatuses(): Promise<AdDirectoryDomainSummary[]> {
    return [{
      domain: 'gsmc.com.tw',
      counts: { total: this.objects.size, users: 3, enabledUsers: 2, disabledUsers: 1, groups: 0, computers: 7, ous: 0 },
      lastRun: {
        runId: 'r-1', domain: 'gsmc.com.tw', computer: 'GSMC-DC1', dcDnsHostName: null, invocationId: null, kind: 'full',
        snapshotId: 's1', usnFrom: null, highestCommittedUsn: 100, segmentCount: 1, totalObjects: this.objects.size,
        upsertedCount: this.objects.size, deletedCount: 0, changeCount: 0, startedAt: RECENT_ISO,
        finishedAt: RECENT_ISO, status: 'ok', message: null,
      },
      lastFullRun: null,
    }];
  }
  async listRecentSyncRuns() { return []; }
  async listObjectChanges() { return []; }
  async listRecentGroupChanges() { return []; }
  async upsertVpnGroup(): Promise<never> { throw new Error('unused'); }
  async getVpnGroup(g: string) { return this.vpnGroups.get(g.toLowerCase()) ?? null; }
  async listVpnGroups() { return [...this.vpnGroups.values()]; }
}

class FakeVpnStore implements VpnSessionQueryStore {
  sessions: VpnSessionRow[] = [];
  days: VpnDayRow[] = [];
  async replaceDay() {}
  async recordDay() {}
  async purgeBefore() { return 0; }
  async readDays(fromDay: string, toDay: string) { return this.days.filter((d) => d.day >= fromDay && d.day <= toDay); }
  async readSessions(filter: VpnSessionRangeFilter) {
    return this.sessions.filter((s) => s.loginDay >= filter.fromDay && s.loginDay <= filter.toDay);
  }
  async querySessionsPage(filter: VpnSessionPageFilter) {
    const items = this.sessions.filter((s) => s.loginDay >= filter.fromDay && s.loginDay <= filter.toDay);
    return { items, total: items.length };
  }
  async readEarliestDay() { return '2026-12-01'; }
}

function buildObjects(): AdObjectRow[] {
  return [
    makeObj({ objectGuid: U_ACTIVE, objectClass: 'user', sam: 'S100001', name: 'Active', displayName: '在職王' }),
    makeObj({ objectGuid: U_DISABLED, objectClass: 'user', sam: 'S100002', name: 'Disabled', displayName: '停用陳', flags: AD_FLAG_DISABLED }),
    makeObj({ objectGuid: U_RESIGNED, objectClass: 'user', sam: 'S100003', name: 'Resigned', displayName: '離職林', ouPath: '離職員工' }),
    makeObj({ objectGuid: C_MANAGED, objectClass: 'computer', name: 'NB-MANAGED', sam: 'NB-MANAGED$', os: 'Windows 11 Pro', lastLogonAt: RECENT_ISO }),
    makeObj({ objectGuid: C_WS_MISSING, objectClass: 'computer', name: 'NB-UNMANAGED', sam: 'NB-UNMANAGED$', os: 'Windows 11 Pro', lastLogonAt: RECENT_ISO }),
    makeObj({ objectGuid: C_SRV_MISSING, objectClass: 'computer', name: 'APP-SRV01', sam: 'APP-SRV01$', os: 'Windows Server 2022 Standard', lastLogonAt: RECENT_ISO }),
    // DC(透過 OU 排除)
    makeObj({ objectGuid: C_DC_OU, objectClass: 'computer', name: 'GSMC-DC1', sam: 'GSMC-DC1$', ouPath: 'Domain Controllers', dn: 'CN=GSMC-DC1,OU=Domain Controllers,DC=gsmc,DC=com,DC=tw', os: 'Windows Server 2022 Standard', lastLogonAt: RECENT_ISO }),
    // DC(透過 SERVER_TRUST_ACCOUNT 0x2000 排除)
    makeObj({ objectGuid: C_DC_FLAG, objectClass: 'computer', name: 'GSMC-DC2', sam: 'GSMC-DC2$', flags: 0x2000, os: 'Windows Server 2022 Standard', lastLogonAt: RECENT_ISO }),
    // 超過 90 天未登入(不列 S2,改列久未登入電腦)
    makeObj({ objectGuid: C_STALE, objectClass: 'computer', name: 'NB-STALE', sam: 'NB-STALE$', os: 'Windows 10 Pro', lastLogonAt: OLD_ISO }),
    // 已停用電腦(不列 S2)
    makeObj({ objectGuid: C_DISABLED, objectClass: 'computer', name: 'NB-DISABLED', sam: 'NB-DISABLED$', flags: AD_FLAG_DISABLED, os: 'Windows 11 Pro', lastLogonAt: RECENT_ISO }),
  ];
}

describe('AO-7 normalizeComputerName 與健康檢查 S2 / S3 純函式', () => {
  it('normalizeComputerName 去除網域後綴與尾端 $ 並轉大寫', () => {
    assert.equal(normalizeComputerName('nb-001.gsmc.com.tw'), 'NB-001');
    assert.equal(normalizeComputerName('NB-002$'), 'NB-002');
    assert.equal(normalizeComputerName('  pc-10  '), 'PC-10');
    assert.equal(normalizeComputerName(''), '');
  });

  it('S2 區分工作站與 Server 並排除 DC,S3 列出 SmartIT 對應停用與離職 OU 使用者', () => {
    const objects = buildObjects();
    const ep1 = {
      serial: 'SER-001',
      computerName: 'NB-MANAGED.gsmc.com.tw',
      normalizedName: 'NB-MANAGED',
      domain: 'gsmc.com.tw',
      ip: '10.10.10.11',
      userAccount: 'S100002', // 停用帳號
      userName: '停用陳',
      department: '研發部',
      agentOnline: true,
      agentLastCheckAt: '2026-12-11T07:00:00.000Z',
      auditAt: '2026-12-10T01:00:00.000Z',
    };
    const ep2 = {
      serial: 'SER-002',
      computerName: 'NB-RESIGNED',
      normalizedName: 'NB-RESIGNED',
      domain: 'GSMCTW',
      ip: '10.10.10.12',
      userAccount: 'S100003', // 離職 OU
      userName: '離職林',
      department: '業務部',
      agentOnline: false,
      agentLastCheckAt: '2026-12-01T02:00:00.000Z',
      auditAt: '2026-12-01T01:00:00.000Z',
    };
    const smartIt: SmartItCrossRefSnapshot = {
      available: true,
      reason: 'ok',
      notice: null,
      generatedAt: RECENT_ISO,
      byName: new Map([
        ['NB-MANAGED', ep1],
        ['NB-RESIGNED', ep2],
      ]),
      endpoints: [ep1, ep2],
    };

    const res = computeAdHealthChecks({
      objects,
      members: [],
      recentGroupChanges: [],
      vpnGroupGuids: new Set(),
      privilegedGroups: ['Domain Admins'],
      resignedOus: ['離職員工'],
      staleDays: 90,
      lockoutDurationMin: 30,
      nowMs: NOW_MS,
      smartIt,
      knownDcHosts: new Set(['GSMC-DC1']),
      netbiosMap: { gsmctw: 'gsmc.com.tw' },
    });

    assert.equal(res.smartItAvailable, true);
    assert.deepEqual(res.adComputersNotInSmartIt.map((x) => x.name), ['NB-UNMANAGED']);
    assert.deepEqual(res.adServersNotInSmartIt.map((x) => x.name), ['APP-SRV01']);
    // 確認兩台 DC、停用與久未登入電腦都沒出現在 S2
    const allS2 = [...res.adComputersNotInSmartIt, ...res.adServersNotInSmartIt].map((x) => x.name);
    assert.ok(!allS2.includes('GSMC-DC1'));
    assert.ok(!allS2.includes('GSMC-DC2'));
    assert.ok(!allS2.includes('NB-STALE'));
    assert.ok(!allS2.includes('NB-DISABLED'));

    // S3 抓出 S100002(停用)與 S100003(離職 OU)
    assert.equal(res.smartItDisabledUsers.length, 2);
    const bySam = new Map(res.smartItDisabledUsers.map((x) => [x.adSam, x]));
    assert.deepEqual(bySam.get('S100002')?.reasons, ['disabled']);
    assert.equal(bySam.get('S100002')?.serial, 'SER-001');
    assert.deepEqual(bySam.get('S100003')?.reasons, ['resigned-ou']);
  });
});

describe('AO-7 HTTP API 整合測試(S1/S2/S3 正常與 SmartIT 無法連線降級)', () => {
  let tmpDir: string;
  let jwksServer: http.Server;
  let jwksUrl: string;
  let signToken: () => Promise<string>;

  before(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'netops-ao7-'));
    const { publicKey, privateKey } = await generateKeyPair('ES256');
    const jwk = { ...(await exportJWK(publicKey)), kid: 'k1', alg: 'ES256', use: 'sig' };
    jwksServer = http.createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ keys: [jwk] }));
    });
    await new Promise<void>((r) => jwksServer.listen(0, '127.0.0.1', r));
    jwksUrl = `http://127.0.0.1:${(jwksServer.address() as AddressInfo).port}/.well-known/jwks.json`;
    signToken = () =>
      new SignJWT({ sub: '1', emp: 'S112009', name: 'Admin', dept: 'S1800', roles: ['netops-admin'] })
        .setProtectedHeader({ alg: 'ES256', kid: 'k1' })
        .setIssuer('giganexus-bff')
        .setAudience('netops-api')
        .setExpirationTime('10m')
        .sign(privateKey);
  });

  after(async () => {
    await new Promise<void>((r) => jwksServer.close(() => r()));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function makeStores() {
    const adStore = new FakeAdStore();
    for (const o of buildObjects()) adStore.objects.set(o.objectGuid.toLowerCase(), o);
    const vpnStore = new FakeVpnStore();
    vpnStore.days = [{ day: '2026-12-09', status: 'final', sessionCount: 3, openCount: 0, pairVersion: 1, error: null, computedAt: RECENT_ISO }];
    const t = Date.parse('2026-12-09T02:00:00Z');
    vpnStore.sessions = [
      {
        loginDay: '2026-12-09', account: 'S100001', accountRaw: 'GSMCTW\\S100001',
        machine: 'nb-managed.gsmc.com.tw', // 不分大小寫 + 網域後綴應比對成功
        loginAt: t, logoutAt: t + 3600_000, durationSec: 3600, endReason: 'logout',
        publicIp: '203.0.113.10', privateIp: '172.16.3.10', region: 'TW', clientVer: '6.2', os: 'Windows',
      },
      {
        loginDay: '2026-12-09', account: 'S100001', accountRaw: 'GSMCTW\\S100001',
        machine: 'HOME-BYOD-PC', // 不在 SmartIT
        loginAt: t + 1000, logoutAt: t + 1801_000, durationSec: 1800, endReason: 'logout',
        publicIp: '203.0.113.11', privateIp: '172.16.3.11', region: 'TW', clientVer: '6.2', os: 'Windows',
      },
      {
        loginDay: '2026-12-09', account: 'S100001', accountRaw: 'GSMCTW\\S100001',
        machine: 'Alice-iPhone', // AO 驗收:行動裝置另列,不算非公司電腦
        loginAt: t + 2000, logoutAt: t + 602_000, durationSec: 600, endReason: 'logout',
        publicIp: '203.0.113.12', privateIp: '172.16.3.12', region: 'TW', clientVer: '6.2', os: 'Apple iOS 17.1',
      },
    ];
    return { adStore, vpnStore };
  }

  it('SmartIT 正常連線時 S1(sessions + permission-review ⑥)與 S2/S3(health-checks)皆正確回傳', async () => {
    const { adStore, vpnStore } = makeStores();
    const fakeSmartIt: SmartItEndpointSource = {
      snapshot: async () => ({
        computers: [
          {
            serial: 'SER-001',
            computerName: 'NB-MANAGED',
            userId: 'S100002',
            lastUserId: 'S100002',
            ip: '10.10.10.11',
            mac: null,
            domain: 'gsmc.com.tw',
            os: 'Microsoft Windows 11 Pro',
            osDisplayVersion: '24H2',
            osBuild: '26100',
            cpu: null,
            cpuCores: null,
            memoryMb: null,
            diskMb: null,
            diskFreeMb: null,
            manufacturer: null,
            model: null,
            serialNumber: null,
            lastBoot: null,
            auditDate: '20261210090000',
            firstSeen: '20250101090000',
            agentVersion: '5.1',
            policyName: 'default',
            policyApplySwitch: 'Y',
            agentOnline: 'Y',
            agentLastCheck: '20261211150000',
          },
        ],
        lastHotfix: new Map(),
        logs: [],
        people: [],
      }),
      detail: async () => { throw new Error('unused'); },
    };

    const app = await buildApp(
      loadConfig({ GW_ENV: 'dev', SERVICE_CODE: 'netops-api', GW_JWKS_URL: jwksUrl, LOG_LEVEL: 'silent', NETOPS_DATA_DIR: tmpDir }),
      {
        adDirectory: { store: adStore, redis: null, worker: false, now: () => NOW_MS },
        vpn: { store: vpnStore, reader: null, schedule: false, now: () => NOW_MS },
        endpoints: { source: fakeSmartIt, warm: false, now: () => NOW_MS },
      },
    );
    const headers = { 'x-internal-token': await signToken() };

    try {
      const rSess = await app.inject({ method: 'GET', url: '/v1/vpn/sessions?from=2026-12-09&to=2026-12-09', headers });
      assert.equal(rSess.statusCode, 200);
      const sessBody = rSess.json();
      assert.equal(sessBody.smartItAvailable, true);
      const byM = new Map<string, { smartItManaged: boolean; smartItSerial: string | null }>(
        sessBody.items.map((x: { machine: string; smartItManaged: boolean; smartItSerial: string | null }) => [x.machine, x]),
      );
      assert.equal(byM.get('nb-managed.gsmc.com.tw')?.smartItManaged, true);
      assert.equal(byM.get('nb-managed.gsmc.com.tw')?.smartItSerial, 'SER-001');
      assert.equal(byM.get('HOME-BYOD-PC')?.smartItManaged, false);

      const rRev = await app.inject({ method: 'GET', url: '/v1/vpn/permission-review?from=2026-12-09&to=2026-12-09', headers });
      assert.equal(rRev.statusCode, 200);
      const revBody = rRev.json();
      assert.equal(revBody.smartItAvailable, true);
      assert.equal(revBody.summary.unmanagedVpnMachines, 1);
      assert.equal(revBody.unmanagedVpnMachines[0].machine, 'HOME-BYOD-PC');
      assert.equal(revBody.summary.mobileVpnMachines, 1);
      assert.equal(revBody.mobileVpnMachines[0].machine, 'Alice-iPhone');

      const rHealth = await app.inject({ method: 'GET', url: '/v1/ad/health-checks', headers });
      assert.equal(rHealth.statusCode, 200);
      const hBody = rHealth.json();
      assert.equal(hBody.smartItAvailable, true);
      assert.equal(hBody.summary.adComputersNotInSmartIt, 1);
      assert.equal(hBody.summary.adServersNotInSmartIt, 1);
      assert.equal(hBody.summary.smartItDisabledUsers, 1);
    } finally {
      await app.close();
    }
  });

  it('SmartIT 無法連線時降級標示 smartItAvailable=false,整頁與其餘檢查皆維持 200 正常運作', async () => {
    const { adStore, vpnStore } = makeStores();
    const brokenSmartIt: SmartItEndpointSource = {
      snapshot: async () => { throw new Error('ETIMEDOUT SmartIT SQL Server'); },
      detail: async () => { throw new Error('ETIMEDOUT'); },
    };

    const app = await buildApp(
      loadConfig({ GW_ENV: 'dev', SERVICE_CODE: 'netops-api', GW_JWKS_URL: jwksUrl, LOG_LEVEL: 'silent', NETOPS_DATA_DIR: tmpDir }),
      {
        adDirectory: { store: adStore, redis: null, worker: false, now: () => NOW_MS },
        vpn: { store: vpnStore, reader: null, schedule: false, now: () => NOW_MS },
        endpoints: { source: brokenSmartIt, warm: false, now: () => NOW_MS },
      },
    );
    const headers = { 'x-internal-token': await signToken() };

    try {
      const rSess = await app.inject({ method: 'GET', url: '/v1/vpn/sessions?from=2026-12-09&to=2026-12-09', headers });
      assert.equal(rSess.statusCode, 200);
      assert.equal(rSess.json().smartItAvailable, false);
      assert.equal(rSess.json().items[0].smartItManaged, null);

      const rRev = await app.inject({ method: 'GET', url: '/v1/vpn/permission-review?from=2026-12-09&to=2026-12-09', headers });
      assert.equal(rRev.statusCode, 200);
      assert.equal(rRev.json().smartItAvailable, false);
      assert.equal(rRev.json().unmanagedVpnMachines.length, 0);
      assert.ok(rRev.json().smartItNotice?.includes('SmartIT'));

      const rHealth = await app.inject({ method: 'GET', url: '/v1/ad/health-checks', headers });
      assert.equal(rHealth.statusCode, 200);
      const h = rHealth.json();
      assert.equal(h.smartItAvailable, false);
      assert.equal(h.adComputersNotInSmartIt.length, 0);
      assert.equal(h.adServersNotInSmartIt.length, 0);
      assert.equal(h.smartItDisabledUsers.length, 0);
      // 原本 9 項健康檢查照常有資料(NB-STALE)
      assert.equal(h.summary.staleComputers, 1);
    } finally {
      await app.close();
    }
  });
});

describe('AO 驗收:⑥ 行動裝置判斷', () => {
  it('isMobileVpnOs 認得 iOS / iPadOS / Android,Windows / macOS / 空白不算', () => {
    for (const os of ['iOS', 'Apple iOS 17.1', 'iPadOS 17', 'Android', 'Android 14', 'Google Android']) assert.equal(isMobileVpnOs(os), true, os);
    for (const os of ['Windows', 'Microsoft Windows 11', 'Mac', 'macOS 14', 'Linux', '', null]) assert.equal(isMobileVpnOs(os), false, String(os));
  });
});
