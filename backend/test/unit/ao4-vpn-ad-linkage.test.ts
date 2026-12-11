/**
 * AO-4 VPN 使用紀錄與 AD 群組連動(V1–V5)單元與 API 測試(docs/AD-OBJECT-VPN-PLAN.md §6、§8、§10):
 *   - V1: /v1/vpn/sessions 附 vpnGroups、AD 姓名 / 部門,並支援 group 篩選(含巢狀成員、空群組、不存在回 404)
 *   - V2: /v1/vpn/groups 與 /v1/vpn/groups/:guid/members(含 90 天未使用統計、historyShorterThanThreshold 與成員異動)
 *   - V3: /v1/vpn/permission-review 驗證五大異常 ①–⑤(含 ④ 區分「網域未納管」vs「AD 查無此帳號」)
 *   - V4: IncidentSource ad-object(白名單清理絕不存 description、支援 account / group key 與 open-by-key)
 *   - V5: /v1/vpn/timeline?group=... 依群組選人(上限 20 人截取標示 truncated)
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
import type { VpnDayRow, VpnSessionPageFilter, VpnSessionQueryStore, VpnSessionRangeFilter, VpnSessionRow } from '../../src/infra/db/vpn-sessions.js';
import { buildMembershipGraph } from '../../src/modules/ad-directory/core/ou-tree.js';
import { prepareEvidencePayload } from '../../src/modules/incident/sources.js';

const U_NORMAL = '11000000-0000-4000-8000-000000000001';
const U_DISABLED = '11000000-0000-4000-8000-000000000002';
const U_INACTIVE = '11000000-0000-4000-8000-000000000003';
const U_NO_GROUP = '11000000-0000-4000-8000-000000000004';
const U_HIGH_PRIV = '11000000-0000-4000-8000-000000000005';
const G_BASE = '21000000-0000-4000-8000-000000000001';
const G_MGMT = '21000000-0000-4000-8000-000000000002';
const G_EMPTY = '21000000-0000-4000-8000-000000000003';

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
    lastLogonAt: null,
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
    syncedAt: '2026-12-10T03:00:00.000Z',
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
  async listDomainStatuses(): Promise<AdDirectoryDomainSummary[]> {
    if (this.objects.size === 0) return [];
    return [{
      domain: 'gsmc.com.tw',
      counts: { total: this.objects.size, users: 5, enabledUsers: 4, disabledUsers: 1, groups: 3, computers: 0, ous: 0 },
      lastRun: {
        runId: 'r1', domain: 'gsmc.com.tw', computer: 'GSMC-DC1', dcDnsHostName: null, invocationId: null, kind: 'full',
        snapshotId: 's1', usnFrom: null, highestCommittedUsn: 100, segmentCount: 1, totalObjects: this.objects.size,
        upsertedCount: this.objects.size, deletedCount: 0, changeCount: 0, startedAt: '2026-12-10T03:00:00.000Z',
        finishedAt: '2026-12-10T03:00:05.000Z', status: 'ok', message: null,
      },
      lastFullRun: null,
    }];
  }
  async listRecentSyncRuns() { return []; }
  async listObjectChanges() { return [...this.changes]; }
  async listRecentGroupChanges(f?: { groupGuid?: string }) {
    return this.changes.filter((c) => !f?.groupGuid || c.objectGuid === f.groupGuid.toLowerCase());
  }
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
  async readDays(fromDay: string, toDay: string) {
    return this.days.filter((d) => d.day >= fromDay && d.day <= toDay);
  }
  async readSessions(filter: VpnSessionRangeFilter) {
    return this.sessions.filter((s) => {
      if (s.loginDay < filter.fromDay || s.loginDay > filter.toDay) return false;
      if (filter.account && !s.account.toLowerCase().includes(filter.account.toLowerCase())) return false;
      if (filter.accounts !== undefined) {
        if (filter.accounts.length === 0) return false;
        const set = new Set(filter.accounts.map((a) => a.toUpperCase()));
        if (!set.has(s.account.toUpperCase())) return false;
      }
      return true;
    });
  }
  async querySessionsPage(filter: VpnSessionPageFilter) {
    const all = await this.readSessions(filter);
    const start = (filter.page - 1) * filter.pageSize;
    return { items: all.slice(start, start + filter.pageSize), total: all.length };
  }
  async readAccountLastLogin(fromDay: string) {
    const map = new Map<string, number>();
    for (const s of this.sessions) {
      if (s.loginDay < fromDay || s.endReason === 'unknown') continue;
      const acc = s.account.toUpperCase();
      const prev = map.get(acc);
      if (prev === undefined || s.loginAt > prev) map.set(acc, s.loginAt);
    }
    return map;
  }
  async readEarliestDay() {
    const sorted = this.days.filter((d) => d.status === 'final' || d.status === 'partial').map((d) => d.day).sort();
    return sorted[0] ?? null;
  }
}

describe('AO-4 V4: IncidentSource ad-object 白名單與 key 萃取', () => {
  it('保留白名單欄位、丟棄 description / message,並萃取出 account 與 group 鍵', () => {
    const res = prepareEvidencePayload({
      source: 'ad-object',
      kind: 'vpn-review',
      data: {
        checkType: 'non-tw-high-priv-vpn',
        account: 's112009',
        displayName: '王小明',
        groups: ['VPN-GSMC-mgmt'],
        region: 'JP',
        publicIp: '198.51.100.10',
        description: '密碼:DO_NOT_STORE',
        message: 'raw message DO_NOT_STORE',
      },
    });
    assert.equal('description' in res.sanitizedData, false);
    assert.equal('message' in res.sanitizedData, false);
    assert.ok(res.keys.some((k) => k.type === 'account' && k.value === 'S112009'));
    assert.ok(res.keys.some((k) => k.type === 'group' && k.value === 'VPN-GSMC-mgmt'));
    assert.ok(res.keys.some((k) => k.type === 'ip' && k.value === '198.51.100.10'));
  });
});

describe('AO-4 V1–V5 HTTP API 測試', () => {
  let jwks: http.Server;
  let jwksUrl: string;
  let sign: (claims: Record<string, unknown>) => Promise<string>;
  let dataDir: string;

  before(async () => {
    const { publicKey, privateKey } = await generateKeyPair('ES256');
    const jwk = { ...(await exportJWK(publicKey)), kid: 'test', alg: 'ES256', use: 'sig' };
    jwks = http.createServer((_req, res) => res.setHeader('content-type', 'application/json').end(JSON.stringify({ keys: [jwk] })));
    await new Promise<void>((r) => jwks.listen(0, '127.0.0.1', r));
    jwksUrl = `http://127.0.0.1:${(jwks.address() as AddressInfo).port}/.well-known/jwks.json`;
    sign = (claims) =>
      new SignJWT(claims).setProtectedHeader({ alg: 'ES256', kid: 'test' }).setIssuer('giganexus-bff').setAudience('netops-api').setExpirationTime('60s').sign(privateKey);
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'netops-ao4-'));
  });

  after(() => {
    jwks.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  it('V1 群組篩選與附帶 VPN 群組、V2 群組總覽與成員抽屜、V3 五大盤點異常(含未納管網域)、V5 時間軸依群組選人', async () => {
    const adStore = new FakeAdStore();
    for (const o of [
      makeObj({ objectGuid: U_NORMAL, objectClass: 'user', name: 'AMERI1', sam: 'AMERI1', displayName: '美商顧問', department: '顧問', ouPath: 'External' }),
      makeObj({ objectGuid: U_DISABLED, objectClass: 'user', name: 'S099999', sam: 'S099999', displayName: '離職者', department: '研發部', ouPath: '離職員工', flags: AD_FLAG_DISABLED }),
      makeObj({ objectGuid: U_INACTIVE, objectClass: 'user', name: 'S077777', sam: 'S077777', displayName: '久未用VPN', department: '業務部', ouPath: 'Sales' }),
      makeObj({ objectGuid: U_NO_GROUP, objectClass: 'user', name: 'S066666', sam: 'S066666', displayName: '無群組登入', department: '財務部', ouPath: 'Finance' }),
      makeObj({ objectGuid: U_HIGH_PRIV, objectClass: 'user', name: 'S112009', sam: 'S112009', displayName: '網管', department: '資訊部', ouPath: 'IT' }),
      makeObj({ objectGuid: G_BASE, objectClass: 'group', name: 'VPNuse', sam: 'VPNUSE', ouPath: 'VPN Group' }),
      makeObj({ objectGuid: G_MGMT, objectClass: 'group', name: 'VPN-GSMC-mgmt', sam: 'VPN-GSMC-MGMT', ouPath: 'VPN Group' }),
      makeObj({ objectGuid: G_EMPTY, objectClass: 'group', name: 'VPN-GSMC-Empty', sam: 'VPN-GSMC-EMPTY', ouPath: 'VPN Group' }),
    ]) {
      adStore.objects.set(o.objectGuid, o);
    }
    adStore.members = [
      { groupGuid: G_BASE, memberGuid: U_NORMAL, syncedAt: '2026-12-10T03:00:00.000Z' },
      { groupGuid: G_BASE, memberGuid: U_DISABLED, syncedAt: '2026-12-10T03:00:00.000Z' },
      { groupGuid: G_BASE, memberGuid: U_INACTIVE, syncedAt: '2026-12-10T03:00:00.000Z' },
      { groupGuid: G_BASE, memberGuid: U_HIGH_PRIV, syncedAt: '2026-12-10T03:00:00.000Z' },
      { groupGuid: G_MGMT, memberGuid: U_HIGH_PRIV, syncedAt: '2026-12-10T03:00:00.000Z' },
    ];
    adStore.changes = [
      {
        id: 10,
        occurredAt: '2026-12-08T10:00:00.000Z',
        domain: 'gsmc.com.tw',
        objectGuid: G_MGMT,
        objectClass: 'group',
        changeType: 'member_add',
        relatedGuid: U_HIGH_PRIV,
        changes: null,
        source: 'snapshot',
        runId: 'r1',
      },
    ];

    const vpnStore = new FakeVpnStore();
    vpnStore.days = [
      { day: '2026-12-08', status: 'final', sessionCount: 5, openCount: 0, pairVersion: 1, error: null, computedAt: '2026-12-09T03:00:00.000Z' },
      { day: '2026-12-09', status: 'final', sessionCount: 5, openCount: 0, pairVersion: 1, error: null, computedAt: '2026-12-10T03:00:00.000Z' },
    ];
    const tBase = Date.parse('2026-12-09T01:00:00.000Z');
    vpnStore.sessions = [
      // 非工號帳號(測試 AD 姓名部門補齊 + V1 群組附帶)
      { loginDay: '2026-12-09', account: 'AMERI1', accountRaw: 'GSMCTW\\Ameri1', machine: 'NB-A1', loginAt: tBase, logoutAt: tBase + 7200_000, durationSec: 7200, endReason: 'logout', publicIp: '203.0.113.1', privateIp: '172.16.3.1', region: 'TW', clientVer: '6.2', os: 'Windows' },
      // ⑤ 非台灣登入高權限群組
      { loginDay: '2026-12-09', account: 'S112009', accountRaw: 'GSMCTW\\S112009', machine: 'NB-IT1', loginAt: tBase + 1000, logoutAt: tBase + 3601_000, durationSec: 3600, endReason: 'logout', publicIp: '198.51.100.8', privateIp: '172.16.3.2', region: 'JP', clientVer: '6.2', os: 'Windows' },
      // ③ 登入但不在任何 VPN 群組
      { loginDay: '2026-12-09', account: 'S066666', accountRaw: 'GSMCTW\\S066666', machine: 'NB-FIN', loginAt: tBase + 2000, logoutAt: tBase + 1802_000, durationSec: 1800, endReason: 'logout', publicIp: '203.0.113.3', privateIp: '172.16.3.3', region: 'TW', clientVer: '6.2', os: 'Windows' },
      // ④ wholesun 未納管網域帳號
      { loginDay: '2026-12-09', account: 'W001', accountRaw: 'WHOLESUN\\W001', machine: 'NB-WS', loginAt: tBase + 3000, logoutAt: tBase + 1803_000, durationSec: 1800, endReason: 'logout', publicIp: '203.0.113.4', privateIp: '172.16.3.4', region: 'TW', clientVer: '6.2', os: 'Windows' },
      // ④ gsmctw 真的在 AD 找不到
      { loginDay: '2026-12-09', account: 'GHOST01', accountRaw: 'GSMCTW\\ghost01', machine: 'NB-G', loginAt: tBase + 4000, logoutAt: tBase + 1804_000, durationSec: 1800, endReason: 'logout', publicIp: '203.0.113.5', privateIp: '172.16.3.5', region: 'TW', clientVer: '6.2', os: 'Windows' },
    ];

    const clock = Date.UTC(2026, 11, 10, 4, 0, 0);
    const app = await buildApp(
      loadConfig({ GW_ENV: 'dev', SERVICE_CODE: 'netops-api', GW_JWKS_URL: jwksUrl, LOG_LEVEL: 'silent', NETOPS_DATA_DIR: dataDir }),
      {
        adDirectory: { store: adStore, redis: null, worker: false, now: () => clock },
        vpn: { store: vpnStore, reader: null, schedule: false, now: () => clock },
      },
    );
    const token = await sign({ sub: '1', emp: 'S112009', name: '佳緯', dept: 'S1800', roles: ['netops-admin'] });
    const headers = { 'x-internal-token': token };

    try {
      // OpenAPI 權限驗證(V2 / V3 綁 netops.ad-object.read + meta 稽核)
      const doc = (await app.inject('/openapi.json')).json();
      for (const p of ['/v1/vpn/groups', '/v1/vpn/groups/{guid}/members', '/v1/vpn/permission-review']) {
        assert.equal(doc.paths[p].get['x-permission'], 'netops.ad-object.read', p);
        assert.equal(doc.paths[p].get['x-audit-level'], 'meta', p);
      }

      // V1: 連線紀錄附 vpnGroups 與 AD 姓名/部門
      const sAll = (await app.inject({ method: 'GET', url: '/v1/vpn/sessions?from=2026-12-08&to=2026-12-09', headers })).json();
      assert.equal(sAll.adSynced, true);
      const ameri = sAll.items.find((x: { account: string }) => x.account === 'AMERI1');
      assert.equal(ameri.name, '美商顧問');
      assert.equal(ameri.department, '顧問');
      assert.equal(ameri.vpnGroups[0].name, 'VPNuse');

      // V1: 依群組篩選
      const sMgmt = (await app.inject({ method: 'GET', url: `/v1/vpn/sessions?from=2026-12-08&to=2026-12-09&group=${G_MGMT}`, headers })).json();
      assert.equal(sMgmt.total, 1);
      assert.equal(sMgmt.items[0].account, 'S112009');

      // V1: 空群組篩選回 0 筆不報錯;不存在群組回 404
      const sEmpty = (await app.inject({ method: 'GET', url: `/v1/vpn/sessions?from=2026-12-08&to=2026-12-09&group=${G_EMPTY}`, headers })).json();
      assert.equal(sEmpty.total, 0);
      const sBadGrp = await app.inject({ method: 'GET', url: '/v1/vpn/sessions?from=2026-12-08&to=2026-12-09&group=NOPE', headers });
      assert.equal(sBadGrp.statusCode, 404);

      // V2: VPN 群組清單與單一群組成員抽屜
      const gRes = await app.inject({ method: 'GET', url: '/v1/vpn/groups?from=2026-12-08&to=2026-12-09', headers });
      assert.equal(gRes.statusCode, 200);
      const gBody = gRes.json();
      assert.equal(gBody.items.length, 3);
      assert.equal(gBody.historyInfo.historyShorterThanThreshold, true, '歷史僅 3 天 < 90 天應明確標示');
      const baseGrp = gBody.items.find((x: { groupGuid: string }) => x.groupGuid === G_BASE);
      assert.equal(baseGrp.memberCount, 4);
      assert.equal(baseGrp.activeMemberCount, 2);
      assert.equal(baseGrp.disabledMemberCount, 1);

      const mRes = await app.inject({ method: 'GET', url: `/v1/vpn/groups/${G_MGMT}/members?from=2026-12-08&to=2026-12-09`, headers });
      assert.equal(mRes.statusCode, 200);
      assert.equal(mRes.json().members.length, 1);
      assert.equal(mRes.json().recentChanges.length, 1);

      // V3: 權限盤點異常 ①–⑤
      const rvRes = await app.inject({ method: 'GET', url: '/v1/vpn/permission-review?from=2026-12-08&to=2026-12-09', headers });
      assert.equal(rvRes.statusCode, 200);
      const rv = rvRes.json();
      assert.equal(rv.summary.disabledOrResignedInGroup, 1);
      assert.equal(rv.disabledOrResignedInGroup[0].account, 'S099999');
      assert.deepEqual(rv.disabledOrResignedInGroup[0].reasons, ['disabled', 'resigned-ou']);

      assert.equal(rv.summary.inactiveMembers, 1);
      assert.equal(rv.inactiveMembers[0].account, 'S077777');

      assert.equal(rv.summary.noVpnGroup, 1);
      assert.equal(rv.loggedInWithoutVpnGroup[0].account, 'S066666');

      assert.equal(rv.summary.unknownUnmanagedDomain, 1);
      assert.equal(rv.summary.unknownNotFound, 1);
      const ws = rv.unknownAdAccounts.find((x: { account: string }) => x.account === 'W001');
      assert.equal(ws.classification, 'unmanaged-domain');
      assert.equal(ws.detectedDomain, 'wholesun.com.tw');
      const ghost = rv.unknownAdAccounts.find((x: { account: string }) => x.account === 'GHOST01');
      assert.equal(ghost.classification, 'not-found');

      assert.equal(rv.summary.nonTwHighPrivLogins, 1);
      assert.equal(rv.nonTwHighPrivLogins[0].account, 'S112009');
      assert.deepEqual(rv.nonTwHighPrivLogins[0].highPrivGroups, ['VPN-GSMC-mgmt']);

      // V5: 人員時間軸依群組選人
      const tlRes = await app.inject({ method: 'GET', url: `/v1/vpn/timeline?from=2026-12-08&to=2026-12-09&group=${G_MGMT}`, headers });
      assert.equal(tlRes.statusCode, 200);
      assert.deepEqual(tlRes.json().accounts, ['S112009']);
      assert.equal(tlRes.json().people[0].name, '網管');
      assert.equal(tlRes.json().group.name, 'VPN-GSMC-mgmt');
      assert.equal(tlRes.json().group.truncated, false);
    } finally {
      await app.close();
    }
  });
});
