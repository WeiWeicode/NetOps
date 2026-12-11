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
import {
  chunkAccounts,
  createVpnSessionDbStore,
  VPN_ACCOUNTS_BATCH_SIZE,
  type AccountLastLoginRow,
  type VpnDayRow,
  type VpnSessionPageFilter,
  type VpnSessionQueryStore,
  type VpnSessionRangeFilter,
  type VpnSessionRow,
} from '../../src/infra/db/vpn-sessions.js';
import type { NetOpsDbClient } from '../../src/infra/db/client.js';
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
  async confirmDeletionWarning() { return { ok: false as const, reason: 'not-found' as const }; }
  async listDomainStatuses(): Promise<AdDirectoryDomainSummary[]> {
    if (this.objects.size === 0) return [];
    const byDomain = new Map<string, AdDirectoryDomainSummary>();
    for (const o of this.objects.values()) {
      if (o.deletedAt) continue;
      let s = byDomain.get(o.domain);
      if (!s) {
        s = {
          domain: o.domain,
          counts: { total: 0, users: 0, enabledUsers: 0, disabledUsers: 0, groups: 0, computers: 0, ous: 0 },
          lastRun: {
            runId: `r-${o.domain}`, domain: o.domain, computer: 'DC1', dcDnsHostName: null, invocationId: null, kind: 'full',
            snapshotId: 's1', usnFrom: null, highestCommittedUsn: 100, segmentCount: 1, totalObjects: 0,
            upsertedCount: 0, deletedCount: 0, changeCount: 0, startedAt: '2026-12-10T03:00:00.000Z',
            finishedAt: '2026-12-10T03:00:05.000Z', status: 'ok', message: null,
          },
          lastFullRun: null,
        };
        byDomain.set(o.domain, s);
      }
      s.counts.total++;
      if (s.lastRun) s.lastRun.totalObjects = s.counts.total;
      if (o.objectClass === 'user') {
        s.counts.users++;
        if ((o.flags & AD_FLAG_DISABLED) !== 0) s.counts.disabledUsers++;
        s.counts.enabledUsers = s.counts.users - s.counts.disabledUsers;
      } else if (o.objectClass === 'group') s.counts.groups++;
      else if (o.objectClass === 'computer') s.counts.computers++;
      else if (o.objectClass === 'organizationalUnit') s.counts.ous++;
    }
    return [...byDomain.values()].sort((a, b) => a.domain.localeCompare(b.domain));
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
    // M4:FakeVpnStore 也採用與真實 DB 相同的 <= 500 分批合併語意(不靜默截斷)
    if (filter.accounts !== undefined) {
      const chunks = chunkAccounts(filter.accounts, VPN_ACCOUNTS_BATCH_SIZE);
      if (chunks.length === 0) return [];
      const merged: VpnSessionRow[] = [];
      for (const chunk of chunks) {
        assert.ok(chunk.length <= VPN_ACCOUNTS_BATCH_SIZE);
        const set = new Set(chunk);
        for (const s of this.sessions) {
          if (s.loginDay < filter.fromDay || s.loginDay > filter.toDay) continue;
          if (filter.account && !s.account.toLowerCase().includes(filter.account.toLowerCase())) continue;
          if (!set.has(s.account.toUpperCase())) continue;
          merged.push(s);
        }
      }
      return merged;
    }
    return this.sessions.filter((s) => {
      if (s.loginDay < filter.fromDay || s.loginDay > filter.toDay) return false;
      if (filter.account && !s.account.toLowerCase().includes(filter.account.toLowerCase())) return false;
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
  async readAccountLastLoginRows(fromDay: string): Promise<AccountLastLoginRow[]> {
    const byKey = new Map<string, AccountLastLoginRow>();
    for (const s of this.sessions) {
      if (s.loginDay < fromDay || s.endReason === 'unknown') continue;
      const acc = s.account.toUpperCase();
      const key = `${acc}|${s.accountRaw}`;
      const prev = byKey.get(key);
      if (!prev || s.loginAt > prev.lastLoginAt) {
        byKey.set(key, { account: acc, accountRaw: s.accountRaw, lastLoginAt: s.loginAt });
      }
    }
    return [...byKey.values()];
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

  it('S5: query / stats 套用子鍵白名單,丟棄巢狀 description / q / password 等自由文字', () => {
    const res = prepareEvidencePayload({
      source: 'ad-object',
      kind: 'health-check',
      data: {
        checkType: 'stale-users',
        account: 'S0001',
        query: { domain: 'gsmc.com.tw', staleDays: 90, q: 'secret-search', description: '密碼:1234', extra: 'drop' },
        stats: { count: 12, sessionsCount: 3, password: 'drop-me', note: 'arbitrary text' },
      },
    });
    assert.deepEqual(res.sanitizedData.query, { domain: 'gsmc.com.tw', staleDays: 90 });
    assert.deepEqual(res.sanitizedData.stats, { count: 12, sessionsCount: 3 });
    assert.doesNotMatch(res.serializedData, /secret-search|1234|drop-me|arbitrary/);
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

  it('M3 跨網域同名帳號隔離、S1 89/91 天邊界、S2 排除 unknown、巢狀群組有效成員、expired 與 missing-base-group', async () => {
    const U_SAME_GSMC = '12000000-0000-4000-8000-000000000001';
    const U_SAME_WS = '12000000-0000-4000-8000-000000000002';
    const U_NESTED_MEM = '12000000-0000-4000-8000-000000000003';
    const U_EXPIRED = '12000000-0000-4000-8000-000000000004';
    const U_89D = '12000000-0000-4000-8000-000000000005';
    const U_91D = '12000000-0000-4000-8000-000000000006';
    const U_MISSING_BASE = '12000000-0000-4000-8000-000000000007';
    const G_SUB = '22000000-0000-4000-8000-000000000009';
    const G_WS_BASE = '22000000-0000-4000-8000-000000000010';

    // 情境 A: 僅納管 gsmc.com.tw,未納管 wholesun.com.tw,但 WHOLESUN\S001 與 gsmc\S001 同名
    const adStoreA = new FakeAdStore();
    for (const o of [
      makeObj({ objectGuid: U_SAME_GSMC, objectClass: 'user', domain: 'gsmc.com.tw', name: 'S001', sam: 'S001', displayName: '碩禾王一', department: '碩禾IT' }),
      makeObj({ objectGuid: U_NESTED_MEM, objectClass: 'user', domain: 'gsmc.com.tw', name: 'S002', sam: 'S002', displayName: '巢狀成員', department: '研發' }),
      makeObj({ objectGuid: U_EXPIRED, objectClass: 'user', domain: 'gsmc.com.tw', name: 'S003', sam: 'S003', displayName: '已到期帳號', accountExpiresAt: '2026-12-01T00:00:00.000Z' }),
      makeObj({ objectGuid: U_89D, objectClass: 'user', domain: 'gsmc.com.tw', name: 'S089', sam: 'S089', displayName: '89天有登' }),
      makeObj({ objectGuid: U_91D, objectClass: 'user', domain: 'gsmc.com.tw', name: 'S091', sam: 'S091', displayName: '91天未登' }),
      makeObj({ objectGuid: U_MISSING_BASE, objectClass: 'user', domain: 'gsmc.com.tw', name: 'S004', sam: 'S004', displayName: '缺基本群組' }),
      makeObj({ objectGuid: G_BASE, objectClass: 'group', domain: 'gsmc.com.tw', name: 'VPNuse', sam: 'VPNUSE', ouPath: 'VPN Group' }),
      makeObj({ objectGuid: G_MGMT, objectClass: 'group', domain: 'gsmc.com.tw', name: 'VPN-GSMC-mgmt', sam: 'VPN-GSMC-MGMT', ouPath: 'VPN Group' }),
      makeObj({ objectGuid: G_SUB, objectClass: 'group', domain: 'gsmc.com.tw', name: 'IT-Sub', sam: 'IT-SUB', ouPath: 'IT' }),
    ]) {
      adStoreA.objects.set(o.objectGuid, o);
    }
    adStoreA.members = [
      { groupGuid: G_BASE, memberGuid: U_SAME_GSMC, syncedAt: '2026-12-10T03:00:00.000Z' },
      // 巢狀群組: G_BASE -> G_SUB -> U_NESTED_MEM (minDepth = 2)
      { groupGuid: G_BASE, memberGuid: G_SUB, syncedAt: '2026-12-10T03:00:00.000Z' },
      { groupGuid: G_SUB, memberGuid: U_NESTED_MEM, syncedAt: '2026-12-10T03:00:00.000Z' },
      { groupGuid: G_BASE, memberGuid: U_EXPIRED, syncedAt: '2026-12-10T03:00:00.000Z' },
      { groupGuid: G_BASE, memberGuid: U_89D, syncedAt: '2026-12-10T03:00:00.000Z' },
      { groupGuid: G_BASE, memberGuid: U_91D, syncedAt: '2026-12-10T03:00:00.000Z' },
      // U_MISSING_BASE 只在 access 群組(G_MGMT),不在 base 群組(G_BASE)
      { groupGuid: G_MGMT, memberGuid: U_MISSING_BASE, syncedAt: '2026-12-10T03:00:00.000Z' },
    ];

    // clock = 2026-12-10 14:00+08:00 (06:00 UTC)
    // cutoff(90d) = 2026-09-11 14:00+08:00 → today(2026-12-10) - 90 = 2026-09-11
    const clock = Date.parse('2026-12-10T14:00:00+08:00');
    const login89_5d = Date.parse('2026-09-11T18:00:00+08:00'); // 89.8 天前(loginDay = 2026-09-11,落在 today-90 當天!)
    const login91d = Date.parse('2026-09-10T10:00:00+08:00'); // 91.1 天前
    const tRecent = Date.parse('2026-12-09T09:00:00+08:00');

    const vpnStoreA = new FakeVpnStore();
    vpnStoreA.days = [
      { day: '2026-09-10', status: 'final', sessionCount: 1, openCount: 0, pairVersion: 1, error: null, computedAt: '2026-09-11T03:00:00.000Z' },
      { day: '2026-09-11', status: 'final', sessionCount: 1, openCount: 0, pairVersion: 1, error: null, computedAt: '2026-09-12T03:00:00.000Z' },
      { day: '2026-12-09', status: 'final', sessionCount: 4, openCount: 0, pairVersion: 1, error: null, computedAt: '2026-12-10T03:00:00.000Z' },
    ];
    vpnStoreA.sessions = [
      // M3: 未納管網域 WHOLESUN\S001 登入 → 不可配到 gsmc 的 S001,必須進 ④ unmanaged-domain 且 gsmc\S001 仍算久未登入 ②
      { loginDay: '2026-12-09', account: 'S001', accountRaw: 'WHOLESUN\\S001', machine: 'NB-WS1', loginAt: tRecent, logoutAt: tRecent + 3600_000, durationSec: 3600, endReason: 'logout', publicIp: '203.0.113.10', privateIp: '172.16.3.10', region: 'TW', clientVer: '6.2', os: 'Windows' },
      // 巢狀成員正常登入
      { loginDay: '2026-12-09', account: 'S002', accountRaw: 'GSMCTW\\S002', machine: 'NB-N1', loginAt: tRecent, logoutAt: tRecent + 3600_000, durationSec: 3600, endReason: 'logout', publicIp: '203.0.113.11', privateIp: '172.16.3.11', region: 'TW', clientVer: '6.2', os: 'Windows' },
      // missing-base-group 子類型
      { loginDay: '2026-12-09', account: 'S004', accountRaw: 'GSMCTW\\S004', machine: 'NB-MB', loginAt: tRecent, logoutAt: tRecent + 1800_000, durationSec: 1800, endReason: 'logout', publicIp: '203.0.113.12', privateIp: '172.16.3.12', region: 'TW', clientVer: '6.2', os: 'Windows' },
      // S2: unknown 連線不可觸發 ③ ④ ⑤
      { loginDay: '2026-12-09', account: 'UNKNOWN_GHOST', accountRaw: 'GSMCTW\\unknown_ghost', machine: 'NB-U', loginAt: tRecent, logoutAt: null, durationSec: null, endReason: 'unknown', publicIp: '198.51.100.99', privateIp: '172.16.3.99', region: 'US', clientVer: '6.2', os: 'Windows' },
      // S1 邊界: 89.8 天前(today-90 當天)不算未使用; 91 天前算未使用
      { loginDay: '2026-09-11', account: 'S089', accountRaw: 'GSMCTW\\S089', machine: 'NB-89', loginAt: login89_5d, logoutAt: login89_5d + 1800_000, durationSec: 1800, endReason: 'logout', publicIp: '203.0.113.89', privateIp: '172.16.3.89', region: 'TW', clientVer: '6.2', os: 'Windows' },
      { loginDay: '2026-09-10', account: 'S091', accountRaw: 'GSMCTW\\S091', machine: 'NB-91', loginAt: login91d, logoutAt: login91d + 1800_000, durationSec: 1800, endReason: 'logout', publicIp: '203.0.113.91', privateIp: '172.16.3.91', region: 'TW', clientVer: '6.2', os: 'Windows' },
    ];

    const appA = await buildApp(
      loadConfig({ GW_ENV: 'dev', SERVICE_CODE: 'netops-api', GW_JWKS_URL: jwksUrl, LOG_LEVEL: 'silent', NETOPS_DATA_DIR: dataDir }),
      {
        adDirectory: { store: adStoreA, redis: null, worker: false, now: () => clock },
        vpn: { store: vpnStoreA, reader: null, schedule: false, now: () => clock },
      },
    );
    const token = await sign({ sub: '1', emp: 'S112009', name: '佳緯', dept: 'S1800', roles: ['netops-admin'] });
    const headers = { 'x-internal-token': token };

    try {
      // V2 成員抽屜確認巢狀成員 minDepth = 2
      const memRes = (await appA.inject({ method: 'GET', url: `/v1/vpn/groups/${G_BASE}/members?from=2026-12-09&to=2026-12-09`, headers })).json();
      const nestedMem = memRes.members.find((m: { sam: string }) => m.sam === 'S002');
      assert.equal(nestedMem.minDepth, 2, '巢狀群組有效成員應展開並回傳 minDepth = 2');
      assert.equal(nestedMem.periodSessions, 1);

      // V3 權限盤點
      const rv = (await appA.inject({ method: 'GET', url: '/v1/vpn/permission-review?from=2026-12-09&to=2026-12-09', headers })).json();
      // expired 帳號進 ①
      const expItem = rv.disabledOrResignedInGroup.find((x: { account: string }) => x.account === 'S003');
      assert.ok(expItem, '到期帳號應進 ①');
      assert.deepEqual(expItem.reasons, ['expired']);

      // M3: WHOLESUN\S001 不可被當成 gsmc 的 S001 → 必須進 ④ unmanaged-domain,且 gsmc\S001 仍在 ② 未使用
      const wsUnknown = rv.unknownAdAccounts.find((x: { account: string }) => x.account === 'S001');
      assert.ok(wsUnknown, 'M3: 未納管網域 WHOLESUN\\S001 不可誤配為 gsmc\\S001');
      assert.equal(wsUnknown.classification, 'unmanaged-domain');
      assert.equal(wsUnknown.detectedDomain, 'wholesun.com.tw');
      assert.ok(rv.inactiveMembers.some((x: { account: string; domain: string }) => x.account === 'S001' && x.domain === 'gsmc.com.tw'));

      // S1: 89.8 天前(loginDay=today-90)不進 ②,91 天前進 ②
      assert.equal(rv.inactiveMembers.some((x: { account: string }) => x.account === 'S089'), false, 'S1: 89.8 天前有登入不應判為 90 天未使用');
      assert.equal(rv.inactiveMembers.some((x: { account: string }) => x.account === 'S091'), true, 'S1: 91 天前登入應判為 90 天未使用');

      // missing-base-group 子類型
      const mb = rv.loggedInWithoutVpnGroup.find((x: { account: string }) => x.account === 'S004');
      assert.ok(mb, '只在 access 群組不在 base 群組應進 ③');
      assert.equal(mb.subType, 'missing-base-group');

      // S2: unknown 連線不可進入 ④
      assert.equal(rv.unknownAdAccounts.some((x: { account: string }) => x.account === 'UNKNOWN_GHOST'), false, 'S2: unknown 連線應排除');

      // V1: WHOLESUN\S001 的 session 不應誤帶 gsmc\S001 的姓名與群組
      const sRes = (await appA.inject({ method: 'GET', url: '/v1/vpn/sessions?from=2026-12-09&to=2026-12-09', headers })).json();
      const wsSess = sRes.items.find((x: { accountRaw: string }) => x.accountRaw === 'WHOLESUN\\S001');
      assert.equal(wsSess.name, '', 'M3: 未納管網域同名帳號不可帶入 gsmc 姓名');
      assert.deepEqual(wsSess.vpnGroups, []);
    } finally {
      await appA.close();
    }

    // 情境 B(M3 雙網域皆納管):gsmc.com.tw 與 wholesun.com.tw 皆有 S001,各自精確對應,無前綴 S001 不誤配
    const adStoreB = new FakeAdStore();
    for (const o of [
      makeObj({ objectGuid: U_SAME_GSMC, objectClass: 'user', domain: 'gsmc.com.tw', name: 'S001', sam: 'S001', displayName: '碩禾S001', department: '碩禾部' }),
      makeObj({ objectGuid: U_SAME_WS, objectClass: 'user', domain: 'wholesun.com.tw', name: 'S001', sam: 'S001', displayName: '和鑫S001', department: '和鑫部' }),
      makeObj({ objectGuid: G_BASE, objectClass: 'group', domain: 'gsmc.com.tw', name: 'VPNuse', sam: 'VPNUSE', ouPath: 'VPN Group' }),
      makeObj({ objectGuid: G_WS_BASE, objectClass: 'group', domain: 'wholesun.com.tw', name: 'vpnuse-wholesun', sam: 'VPNUSE-WHOLESUN', ouPath: 'VPN Group' }),
    ]) {
      adStoreB.objects.set(o.objectGuid, o);
    }
    adStoreB.members = [
      { groupGuid: G_BASE, memberGuid: U_SAME_GSMC, syncedAt: '2026-12-10T03:00:00.000Z' },
      { groupGuid: G_WS_BASE, memberGuid: U_SAME_WS, syncedAt: '2026-12-10T03:00:00.000Z' },
    ];
    const vpnStoreB = new FakeVpnStore();
    vpnStoreB.days = [{ day: '2026-12-09', status: 'final', sessionCount: 3, openCount: 0, pairVersion: 1, error: null, computedAt: '2026-12-10T03:00:00.000Z' }];
    vpnStoreB.sessions = [
      { loginDay: '2026-12-09', account: 'S001', accountRaw: 'GSMCTW\\S001', machine: 'NB-G', loginAt: tRecent, logoutAt: tRecent + 3600_000, durationSec: 3600, endReason: 'logout', publicIp: '203.0.113.1', privateIp: '172.16.3.1', region: 'TW', clientVer: '6.2', os: 'Windows' },
      { loginDay: '2026-12-09', account: 'S001', accountRaw: 'WHOLESUN\\S001', machine: 'NB-W', loginAt: tRecent + 100, logoutAt: tRecent + 3600_100, durationSec: 3600, endReason: 'logout', publicIp: '203.0.113.2', privateIp: '172.16.3.2', region: 'TW', clientVer: '6.2', os: 'Windows' },
      { loginDay: '2026-12-09', account: 'S001', accountRaw: 'S001', machine: 'NB-NO-PREFIX', loginAt: tRecent + 200, logoutAt: tRecent + 3600_200, durationSec: 3600, endReason: 'logout', publicIp: '203.0.113.3', privateIp: '172.16.3.3', region: 'TW', clientVer: '6.2', os: 'Windows' },
    ];
    const appB = await buildApp(
      loadConfig({ GW_ENV: 'dev', SERVICE_CODE: 'netops-api', GW_JWKS_URL: jwksUrl, LOG_LEVEL: 'silent', NETOPS_DATA_DIR: dataDir }),
      {
        adDirectory: { store: adStoreB, redis: null, worker: false, now: () => clock },
        vpn: { store: vpnStoreB, reader: null, schedule: false, now: () => clock },
      },
    );
    try {
      const sB = (await appB.inject({ method: 'GET', url: '/v1/vpn/sessions?from=2026-12-09&to=2026-12-09', headers })).json();
      const gRow = sB.items.find((x: { accountRaw: string }) => x.accountRaw === 'GSMCTW\\S001');
      const wRow = sB.items.find((x: { accountRaw: string }) => x.accountRaw === 'WHOLESUN\\S001');
      const ambigRow = sB.items.find((x: { accountRaw: string }) => x.accountRaw === 'S001');
      assert.equal(gRow.name, '碩禾S001');
      assert.equal(gRow.vpnGroups[0].name, 'VPNuse');
      assert.equal(wRow.name, '和鑫S001');
      assert.equal(wRow.vpnGroups[0].name, 'vpnuse-wholesun');
      assert.equal(ambigRow.name, '', 'M3: 多網域同名且無前綴時不誤配給任一網域');
    } finally {
      await appB.close();
    }
  });

  it('M4: createVpnSessionDbStore 群組超過 500 人(650 人)自動分批查詢並精確合併,不靜默截斷', async () => {
    const allRows = [
      {
        login_day: '2026-12-09',
        account: 'U0001',
        account_raw: 'GSMCTW\\U0001',
        machine: 'PC-1',
        login_at: new Date('2026-12-09T01:00:00.000Z'),
        logout_at: new Date('2026-12-09T02:00:00.000Z'),
        duration_sec: 3600,
        end_reason: 'logout',
        public_ip: '203.0.113.1',
        private_ip: '172.16.3.1',
        region: 'TW',
        client_ver: '6.2',
        os: 'Windows',
      },
      {
        login_day: '2026-12-09',
        account: 'U0601',
        account_raw: 'GSMCTW\\U0601',
        machine: 'PC-601',
        login_at: new Date('2026-12-09T03:00:00.000Z'),
        logout_at: new Date('2026-12-09T04:00:00.000Z'),
        duration_sec: 3600,
        end_reason: 'logout',
        public_ip: '203.0.113.2',
        private_ip: '172.16.3.2',
        region: 'TW',
        client_ver: '6.2',
        os: 'Windows',
      },
    ];
    const batchSizes: number[] = [];
    const mockClient: NetOpsDbClient = {
      async withDb(fn) {
        const fakePool = {
          request() {
            const params = new Map<string, unknown>();
            return {
              input(k: string, _type: unknown, val: unknown) {
                params.set(k, val);
                return this;
              },
              async query(sqlText: string) {
                const accs = [...params.entries()]
                  .filter(([k]) => k.startsWith('acc_'))
                  .map(([, v]) => String(v).toUpperCase());
                assert.ok(accs.length <= VPN_ACCOUNTS_BATCH_SIZE, `單批參數不可超過 ${VPN_ACCOUNTS_BATCH_SIZE}`);
                if (sqlText.includes('COUNT(*)')) {
                  batchSizes.push(accs.length);
                  const set = new Set(accs);
                  const cnt = allRows.filter((r) => set.has(r.account)).length;
                  return { recordset: [{ total: cnt }] };
                }
                const set = new Set(accs);
                const matched = allRows.filter((r) => set.has(r.account));
                return { recordset: matched };
              },
            };
          },
        };
        return fn({} as never, fakePool as never);
      },
      async ping() {
        return true;
      },
      async close() {},
    };

    const dbStore = createVpnSessionDbStore(mockClient);
    const accounts650 = Array.from({ length: 650 }, (_, i) => `U${String(i + 1).padStart(4, '0')}`);
    const page = await dbStore.querySessionsPage({
      fromDay: '2026-12-09',
      toDay: '2026-12-09',
      accounts: accounts650,
      page: 1,
      pageSize: 20,
      sort: 'loginAt:desc',
    });
    assert.deepEqual(batchSizes, [500, 150], '650 人應切為 500 + 150 兩批查詢');
    assert.equal(page.total, 2, '應包含第 601 號成員,不靜默截斷');
    assert.deepEqual(
      page.items.map((x) => x.account),
      ['U0601', 'U0001'],
      '跨批合併應維持 loginAt:desc 精確排序',
    );
  });
});
