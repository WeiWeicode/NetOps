/**
 * AO-6 VPN 實際使用 vs 授權(V6)與設定一致性(V7)單元與 API 測試(docs/AD-OBJECT-VPN-PLAN.md §6):
 *   - PA Snapshot 解析 groupMappings(含新快照與舊快照相容)
 *   - V6: 多群組規則歸屬到使用者所屬群組、有授權但 30 天未用到、規則從未命中、依 deny 規則被擋使用者、TTL 短於查詢天數提醒
 *   - V7: AD 說明與 PA 目的不符、停用規則仍有成員、有成員無 PA 規則、PA Group Mapping 與 AD 差異(含未納管網域與空白 include-list)
 *   - API: /v1/vpn/usage-audit(days>30 回 422、ClickHouse 逾時回 503、未同步回 424、x-permission/x-audit-level)與 /v1/vpn/consistency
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
import { ClickHouseError } from '../../src/infra/clickhouse/index.js';
import type { ClickHouseReader, VpnTrafficUserRuleRow } from '../../src/infra/clickhouse/reader.js';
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
import { buildMembershipGraph } from '../../src/modules/ad-directory/core/ou-tree.js';
import type { PaPolicyRedis } from '../../src/infra/redis/pa-policy.js';
import { createAdDirectoryService } from '../../src/modules/ad-directory/service.js';
import { parseSnapshot, type PolicyRule, type Snapshot as PolicySnapshot } from '../../src/modules/pa-policy/core.js';
import { computeVpnConsistencyCheck, computeVpnUsageAudit } from '../../src/modules/vpn/core/usage-consistency.js';
import {
  extractCnFromDn,
  extractDomainFromDn,
  normalizeDn,
  parsePolicySourceUser,
  resolveVpnGroups,
} from '../../src/modules/ad-directory/core/vpn-groups.js';

const U_ALICE = '16000000-0000-4000-8000-000000000001';
const U_BOB = '16000000-0000-4000-8000-000000000002';
const U_CAROL = '16000000-0000-4000-8000-000000000003';
const G_ERP = '26000000-0000-4000-8000-000000000001';
const G_CRM = '26000000-0000-4000-8000-000000000002';
const G_OLD = '26000000-0000-4000-8000-000000000003';
const G_ORPHAN = '26000000-0000-4000-8000-000000000004';

const NOW_MS = Date.parse('2026-12-11T08:00:00Z');

function makeObj(partial: Partial<AdObjectRow> & { objectGuid: string; objectClass: AdObjectRow['objectClass'] }): AdObjectRow {
  return {
    domain: 'gsmc.com.tw',
    dn: `CN=${partial.name ?? 'obj'},OU=VPN Group,DC=gsmc,DC=com,DC=tw`,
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
    syncedAt: '2026-12-11T03:00:00.000Z',
    ...partial,
  };
}

function makeRule(partial: Partial<PolicyRule> & { name: string; position: number }): PolicyRule {
  return {
    uuid: `u-${partial.position}`,
    type: 'universal',
    tags: ['VPN'],
    groupTag: null,
    fromZones: ['sslvpn'],
    toZones: ['trust'],
    sources: ['any'],
    sourceUsers: [],
    sourceDevices: ['any'],
    negateSource: false,
    destinations: ['10.10.10.10'],
    destinationDevices: ['any'],
    negateDestination: false,
    applications: ['any'],
    services: ['application-default'],
    categories: ['any'],
    action: 'allow',
    profileGroup: null,
    profiles: {},
    logStart: false,
    logEnd: true,
    logSetting: null,
    schedule: null,
    disabled: false,
    description: null,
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
            runId: `r-${o.domain}`, domain: o.domain, computer: 'GSMC-DC1', dcDnsHostName: null, invocationId: null, kind: 'full',
            snapshotId: 's1', usnFrom: null, highestCommittedUsn: 100, segmentCount: 1, totalObjects: 0,
            upsertedCount: 0, deletedCount: 0, changeCount: 0, startedAt: '2026-12-11T03:00:00.000Z',
            finishedAt: '2026-12-11T03:00:05.000Z', status: 'ok', message: null,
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

function buildFixture() {
  const store = new FakeAdStore();
  const addObj = (o: AdObjectRow) => store.objects.set(o.objectGuid.toLowerCase(), o);

  addObj(makeObj({ objectGuid: U_ALICE, objectClass: 'user', sam: 'S100001', name: 'Alice', displayName: '王小美', department: '資訊部' }));
  addObj(makeObj({ objectGuid: U_BOB, objectClass: 'user', sam: 'S100002', name: 'Bob', displayName: '林小明', department: '財會部' }));
  addObj(makeObj({ objectGuid: U_CAROL, objectClass: 'user', sam: 'S100003', name: 'Carol', displayName: '陳停用', flags: AD_FLAG_DISABLED }));

  // G_ERP: 說明欄寫 10.10.99.99,但 PA 規則實際目的為 10.10.20.10(不符!)
  addObj(makeObj({
    objectGuid: G_ERP,
    objectClass: 'group',
    sam: 'VPN-ERP',
    name: 'VPN-ERP',
    dn: 'CN=VPN-ERP,OU=VPN,DC=gsmc,DC=com,DC=tw',
    description: 'ERP 系統 10.10.99.99',
  }));
  // G_CRM: 與 G_ERP 共用同一條多群組 PA 規則 Rule-Shared-Apps
  addObj(makeObj({
    objectGuid: G_CRM,
    objectClass: 'group',
    sam: 'VPN-CRM',
    name: 'VPN-CRM',
    dn: 'CN=VPN-CRM,OU=VPN,DC=gsmc,DC=com,DC=tw',
    description: 'CRM 10.10.20.10',
  }));
  // G_OLD: 只掛在一條已停用的 PA 規則 Rule-Disabled-Old 上,且仍有成員
  addObj(makeObj({
    objectGuid: G_OLD,
    objectClass: 'group',
    sam: 'VPN-OLD',
    name: 'VPN-OLD',
    dn: 'CN=VPN-OLD,OU=VPN,DC=gsmc,DC=com,DC=tw',
  }));
  // G_ORPHAN: 在 VPN OU 中、有成員,但沒有任何 PA 規則
  addObj(makeObj({
    objectGuid: G_ORPHAN,
    objectClass: 'group',
    sam: 'VPN-ORPHAN',
    name: 'VPN-ORPHAN',
    dn: 'CN=VPN-ORPHAN,OU=VPN,DC=gsmc,DC=com,DC=tw',
  }));

  store.members = [
    { groupGuid: G_ERP, memberGuid: U_ALICE, syncedAt: '2026-12-11T03:00:00.000Z' },
    { groupGuid: G_ERP, memberGuid: U_BOB, syncedAt: '2026-12-11T03:00:00.000Z' },
    { groupGuid: G_CRM, memberGuid: U_BOB, syncedAt: '2026-12-11T03:00:00.000Z' },
    { groupGuid: G_OLD, memberGuid: U_CAROL, syncedAt: '2026-12-11T03:00:00.000Z' },
    { groupGuid: G_ORPHAN, memberGuid: U_ALICE, syncedAt: '2026-12-11T03:00:00.000Z' },
  ];

  const policySnap: PolicySnapshot = {
    fetchedAt: '2026-12-11T07:30:00Z',
    hash: 'a'.repeat(64),
    objects: { addresses: [], addressGroups: [], services: [], serviceGroups: [], applicationGroups: [], tags: [] },
    rules: [
      makeRule({
        position: 1,
        name: 'Rule-Shared-Apps',
        sourceUsers: ['gsmctw\\VPN-ERP', 'gsmctw\\VPN-CRM'],
        destinations: ['10.10.20.10'],
      }),
      makeRule({
        position: 2,
        name: 'Rule-Never-Hit',
        sourceUsers: ['gsmctw\\VPN-ERP'],
        destinations: ['10.10.20.20'],
      }),
      makeRule({
        position: 3,
        name: 'Rule-Disabled-Old',
        sourceUsers: ['gsmctw\\VPN-OLD'],
        destinations: ['10.10.30.10'],
        disabled: true,
      }),
      makeRule({
        position: 4,
        name: 'Rule-VPN-Deny',
        sourceUsers: ['any'],
        destinations: ['10.10.99.0/24'],
        action: 'deny',
      }),
    ],
    groupMappings: [
      {
        name: 'AD-GSMC',
        disabled: false,
        userDomain: 'gsmctw',
        serverProfile: 'LDAP-GSMC',
        includeGroups: [
          'cn=vpn-erp,ou=vpn,dc=gsmc,dc=com,dc=tw',
          'cn=vpn-ghost,ou=vpn,dc=gsmc,dc=com,dc=tw', // AD 查無此群組
          'cn=vpn-ext,ou=vpn,dc=other,dc=local', // 未納管網域
        ],
      },
    ],
  };

  return { store, policySnap };
}

describe('AO-6 PA Snapshot Group Mapping 解析', () => {
  it('支援解析 groupMappings 並向下相容舊快照', () => {
    const rawWithGm = {
      fetchedAt: '2026-12-11T07:00:00Z',
      hash: 'b'.repeat(64),
      rules: [],
      objects: {},
      groupMappings: [
        { name: 'GM1', disabled: false, userDomain: 'gsmctw', serverProfile: 'LDAP1', includeGroups: ['cn=vpn-erp,dc=gsmc,dc=com,dc=tw'] },
      ],
    };
    const snap1 = parseSnapshot(rawWithGm);
    assert.ok(snap1);
    assert.equal(snap1.groupMappings?.length, 1);
    assert.equal(snap1.groupMappings?.[0]?.includeGroups[0], 'cn=vpn-erp,dc=gsmc,dc=com,dc=tw');

    const rawLegacy = { fetchedAt: '2026-12-11T07:00:00Z', hash: 'b'.repeat(64), rules: [], objects: {} };
    const snap2 = parseSnapshot(rawLegacy);
    assert.ok(snap2);
    assert.equal(snap2.groupMappings, undefined);
    assert.equal(snap2.groupMappingsError, undefined);

    // M1: groupMappings 單獨抓失敗時快照保留 groupMappingsError,不影響主體
    const rawErr = {
      fetchedAt: '2026-12-11T07:00:00Z',
      hash: 'b'.repeat(64),
      rules: [],
      objects: {},
      groupMappingsError: 'PaApiError',
    };
    const snap3 = parseSnapshot(rawErr);
    assert.ok(snap3);
    assert.equal(snap3.groupMappings, undefined);
    assert.equal(snap3.groupMappingsError, 'PaApiError');
  });
});

describe('AO-6 V6 實際使用 vs 授權純函式', () => {
  it('多群組規則精確歸屬到使用者所屬群組,並正確產出未使用、從未命中與遭 deny 阻擋清單', async () => {
    const { store, policySnap } = buildFixture();
    const adSvc = createAdDirectoryService({
      store,
      dirRedis: null,
      statusRedis: null,
      heartbeat: { staleSec: 300, offlineSec: 900 },
      policySnapshot: async () => policySnap,
      now: () => NOW_MS,
    });
    const adSnap = await adSvc.getVpnDirectorySnapshot();

    // Alice 只屬 G_ERP,命中 Rule-Shared-Apps → 歸屬給 G_ERP(Alice 在 G_ERP 已使用,Bob 未命中則在 G_ERP & G_CRM 皆未使用)
    const trafficRows: VpnTrafficUserRuleRow[] = [
      {
        srcUser: 'gsmctw\\s100001',
        rule: 'Rule-Shared-Apps',
        action: 'allow',
        logCount: 42,
        bytes: 120_000,
        lastSeenMs: NOW_MS - 3_600_000,
      },
      {
        srcUser: 'gsmctw\\s100002',
        rule: 'Rule-VPN-Deny',
        action: 'deny',
        logCount: 7,
        bytes: 500,
        lastSeenMs: NOW_MS - 1_800_000,
      },
    ];

    const res = computeVpnUsageAudit({
      ad: adSnap,
      policySnap,
      trafficRows,
      ruleHits: { 'Rule-Shared-Apps': 42 },
      truncated: false,
      days: 30,
      from: '2026-11-12',
      to: '2026-12-11',
      trafficTtlDays: 3, // 測試區保留 3 天 < 30 天
      nowMs: NOW_MS,
    });

    assert.equal(res.retentionShorterThanDays, true);
    assert.ok(res.retentionNotice?.includes('3 天'));
    assert.equal(res.unusedAuthorizedIncomplete, false);
    assert.equal(res.truncatedNotice, null);
    assert.equal(res.summary.totalTrafficLogCount, 49);
    assert.equal(res.summary.deniedLogCount, 7);

    // G_ERP 有 Alice(已用) + Bob(未用);G_CRM 有 Bob(未用)
    const erpSummary = res.groupUsageSummary.find((g) => g.name === 'VPN-ERP');
    assert.ok(erpSummary);
    assert.equal(erpSummary.memberCount, 2);
    assert.equal(erpSummary.usedMemberCount, 1);
    assert.equal(erpSummary.unusedMemberCount, 1);
    assert.equal(erpSummary.totalLogCount, 42);

    const unusedKeys = res.unusedAuthorizedGroups.map((u) => `${u.groupName}:${u.account}`);
    assert.deepEqual(unusedKeys.sort(), ['VPN-CRM:S100002', 'VPN-ERP:S100002']);

    // Rule-Never-Hit 從未命中(Rule-Disabled-Old 已停用、Rule-VPN-Deny 是 deny 皆不列)
    assert.deepEqual(res.neverHitRules.map((r) => r.ruleName), ['Rule-Never-Hit']);
    assert.equal(res.neverHitRules[0]?.linkedGroups[0]?.name, 'VPN-ERP');

    // Bob 遭 Rule-VPN-Deny 阻擋 7 次
    assert.equal(res.deniedVpnUsers.length, 1);
    assert.equal(res.deniedVpnUsers[0]?.account, 'S100002');
    assert.equal(res.deniedVpnUsers[0]?.logCount, 7);
    assert.equal(res.deniedVpnUsers[0]?.ruleName, 'Rule-VPN-Deny');
    assert.equal(res.deniedVpnUsers[0]?.vpnGroups.length, 2);

    // topAccountRuleUsage 確認多群組規則僅歸屬到 Alice 所屬的 VPN-ERP(不含 VPN-CRM)
    assert.equal(res.topAccountRuleUsage.length, 1);
    assert.equal(res.topAccountRuleUsage[0]?.logCount, 42);
    assert.deepEqual(res.topAccountRuleUsage[0]?.attributedGroups.map((g) => g.name), ['VPN-ERP']);
  });

  it('M2: truncated=true 時停用 unusedAuthorizedGroups 避免誤報,neverHitRules 仍以獨立 ruleHits 精準判斷', async () => {
    const { store, policySnap } = buildFixture();
    const adSvc = createAdDirectoryService({
      store,
      dirRedis: null,
      statusRedis: null,
      heartbeat: { staleSec: 300, offlineSec: 900 },
      policySnapshot: async () => policySnap,
      now: () => NOW_MS,
    });
    const adSnap = await adSvc.getVpnDirectorySnapshot();

    // 模擬 50,000 列截斷:trafficRows 裡只有 Rule-Shared-Apps,低流量的 Rule-Never-Hit 被截斷沒出現在 trafficRows,
    // 但獨立的 ruleHits(GROUP BY rule)有命中 Rule-Never-Hit → 不可誤報 Rule-Never-Hit 從未命中!
    const res = computeVpnUsageAudit({
      ad: adSnap,
      policySnap,
      trafficRows: [
        {
          srcUser: 'gsmctw\\s100001',
          rule: 'Rule-Shared-Apps',
          action: 'allow',
          logCount: 100,
          bytes: 500_000,
          lastSeenMs: NOW_MS - 1_000,
        },
      ],
      ruleHits: { 'Rule-Shared-Apps': 100, 'Rule-Never-Hit': 2 },
      truncated: true,
      days: 30,
      from: '2026-11-12',
      to: '2026-12-11',
      trafficTtlDays: 30,
      nowMs: NOW_MS,
    });

    assert.equal(res.truncated, true);
    assert.equal(res.unusedAuthorizedIncomplete, true);
    assert.ok(res.truncatedNotice?.includes('50,000'));
    assert.deepEqual(res.unusedAuthorizedGroups, []);
    assert.equal(res.summary.unusedAuthorizedCount, null);
    assert.equal(res.groupUsageSummary[0]?.unusedMemberCount, null);
    // 獨立 ruleHits 顯示兩條 allow 規則都有命中 → neverHitRules 應為空!
    assert.deepEqual(res.neverHitRules, []);
    assert.equal(res.summary.neverHitRulesCount, 0);
  });
});

describe('AO-6 V7 設定一致性純函式', () => {
  it('偵測說明與 PA 目的不符、停用規則仍有成員、有成員無規則與 PA Group Mapping 差異', async () => {
    const { store, policySnap } = buildFixture();
    const adSvc = createAdDirectoryService({
      store,
      dirRedis: null,
      statusRedis: null,
      heartbeat: { staleSec: 300, offlineSec: 900 },
      policySnapshot: async () => policySnap,
      now: () => NOW_MS,
    });
    const adSnap = await adSvc.getVpnDirectorySnapshot();

    const res = computeVpnConsistencyCheck({ ad: adSnap, policySnap, nowMs: NOW_MS });

    // 1. 說明不符:VPN-ERP 說明寫 10.10.99.99 但 PA 目的為 10.10.20.10 / 10.10.20.20
    assert.deepEqual(res.descPolicyMismatch.map((x) => x.name), ['VPN-ERP']);
    assert.deepEqual(res.descPolicyMismatch[0]?.descIpHints, ['10.10.99.99']);

    // 2. 停用規則仍有成員:Rule-Disabled-Old → VPN-OLD(1 人)
    assert.equal(res.disabledRuleWithMembers.length, 1);
    assert.equal(res.disabledRuleWithMembers[0]?.ruleName, 'Rule-Disabled-Old');
    assert.equal(res.disabledRuleWithMembers[0]?.groupName, 'VPN-OLD');
    assert.equal(res.disabledRuleWithMembers[0]?.activeRuleCount, 0);

    // 3. 有成員但無啟用 PA 規則:VPN-OLD(all-rules-disabled) + VPN-ORPHAN(no-pa-rule)
    const noRuleMap = new Map(res.membersWithoutRules.map((x) => [x.name, x.reason]));
    assert.equal(noRuleMap.get('VPN-OLD'), 'all-rules-disabled');
    assert.equal(noRuleMap.get('VPN-ORPHAN'), 'no-pa-rule');

    // 4. Group Mapping 差異:paOnly 區分 not-found vs unmanaged-domain;adOnly 找出 VPN-CRM / VPN-OLD / VPN-ORPHAN
    assert.equal(res.groupMappingDiff.available, true);
    const paOnlyByName = new Map(res.groupMappingDiff.paOnly.map((x) => [x.extractedName, x.classification]));
    assert.equal(paOnlyByName.get('vpn-ghost'), 'not-found');
    assert.equal(paOnlyByName.get('vpn-ext'), 'unmanaged-domain');
    assert.equal(res.summary.groupMappingPaOnlyNotFound, 1);
    assert.equal(res.summary.groupMappingPaOnlyUnmanaged, 1);
    assert.ok(res.groupMappingDiff.adOnly.some((x) => x.name === 'VPN-CRM'));
    assert.ok(!res.groupMappingDiff.adOnly.some((x) => x.name === 'VPN-ERP'));
  });

  it('空白 includeGroups(all-groups 模式)不誤報 adOnly,舊快照缺 groupMappings 標示 available=false', async () => {
    const { store, policySnap } = buildFixture();
    const adSvc = createAdDirectoryService({
      store,
      dirRedis: null,
      statusRedis: null,
      heartbeat: { staleSec: 300, offlineSec: 900 },
      policySnapshot: async () => policySnap,
      now: () => NOW_MS,
    });
    const adSnap = await adSvc.getVpnDirectorySnapshot();

    const allGroupsSnap: PolicySnapshot = {
      ...policySnap,
      groupMappings: [{ name: 'AD-All', disabled: false, userDomain: 'gsmctw', serverProfile: 'LDAP', includeGroups: [] }],
    };
    const rAll = computeVpnConsistencyCheck({ ad: adSnap, policySnap: allGroupsSnap, nowMs: NOW_MS });
    assert.equal(rAll.groupMappingDiff.available, true);
    assert.equal(rAll.groupMappingDiff.adOnly.length, 0);
    assert.equal(rAll.groupMappingDiff.mappings[0]?.mode, 'all-groups');

    const legacySnap: PolicySnapshot = { ...policySnap };
    delete legacySnap.groupMappings;
    const rLegacy = computeVpnConsistencyCheck({ ad: adSnap, policySnap: legacySnap, nowMs: NOW_MS });
    assert.equal(rLegacy.groupMappingDiff.available, false);
    assert.equal(rLegacy.groupMappingDiff.error, null);
    assert.ok(rLegacy.groupMappingDiff.notice?.includes('pa-collector'));

    // M1: groupMappings 單獨抓失敗(groupMappingsError)時顯示錯誤原因,其餘 3 項照常檢查
    const errSnap: PolicySnapshot = { ...legacySnap, groupMappingsError: 'PaApiError' };
    const rErr = computeVpnConsistencyCheck({ ad: adSnap, policySnap: errSnap, nowMs: NOW_MS });
    assert.equal(rErr.groupMappingDiff.available, false);
    assert.equal(rErr.groupMappingDiff.error, 'PaApiError');
    assert.ok(rErr.groupMappingDiff.notice?.includes('PaApiError'));
    assert.equal(rErr.summary.descPolicyMismatch, 1);

    // S2: 未在 NETOPS_AD_NETBIOS_MAP 設定的 NetBIOS 名稱不誤報差異,改列於 unmappedDomains 提醒補設定
    const unmappedSnap: PolicySnapshot = {
      ...policySnap,
      groupMappings: [
        {
          name: 'AD-GSC',
          disabled: false,
          userDomain: 'gsc',
          serverProfile: 'LDAP-GSC',
          includeGroups: ['gsc\\vpn-gsc-erp'],
        },
      ],
    };
    const rUnmapped = computeVpnConsistencyCheck({ ad: adSnap, policySnap: unmappedSnap, nowMs: NOW_MS });
    assert.equal(rUnmapped.groupMappingDiff.available, true);
    assert.deepEqual(rUnmapped.groupMappingDiff.unmappedDomains, ['gsc']);
    assert.ok(rUnmapped.groupMappingDiff.notice?.includes('NETOPS_AD_NETBIOS_MAP'));
    assert.equal(rUnmapped.groupMappingDiff.paOnly.length, 0);
  });
});

describe('AO-6 HTTP API 整合測試(權限、days 上限 422、ClickHouse 逾時 503)', () => {
  let tmpDir: string;
  let jwksServer: http.Server;
  let jwksUrl: string;
  let signToken: () => Promise<string>;

  before(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'netops-ao6-'));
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

  it('usage-audit 超過 30 天回 422,ClickHouse 逾時回 503,正常查詢與 consistency 回 200', async () => {
    const { store, policySnap } = buildFixture();
    let mode: 'ok' | 'timeout' = 'ok';
    const fakeChReader = {
      vpnTrafficByUserRule: async () => {
        if (mode === 'timeout') {
          throw new ClickHouseError('Query exceeded max_execution_time', 159, 500);
        }
        return {
          truncated: false,
          rows: [
            { srcUser: 'gsmctw\\s100001', rule: 'Rule-Shared-Apps', action: 'allow', logCount: 5, bytes: 1000, lastSeenMs: NOW_MS - 1000 },
          ],
          ruleHits: { 'Rule-Shared-Apps': 5 },
        };
      },
    } as unknown as ClickHouseReader;

    const fakePolicyRedis: PaPolicyRedis = {
      snapshot: async () => policySnap as unknown as Record<string, unknown>,
      hits: async () => null,
      status: async () => ({}),
      collectorEnabled: async () => true,
      coolSec: async () => 0,
      requestRefresh: async () => ({ ok: true, requestedAt: new Date(NOW_MS).toISOString() }),
      close: async () => undefined,
    };

    const config = loadConfig({
      GW_ENV: 'dev',
      SERVICE_CODE: 'netops-api',
      GW_JWKS_URL: jwksUrl,
      LOG_LEVEL: 'silent',
      NETOPS_DATA_DIR: tmpDir,
      NETOPS_CH_TRAFFIC_TTL_DAYS: '30',
    });

    const app = await buildApp(config, {
      chReader: fakeChReader,
      paPolicy: { redis: fakePolicyRedis, syncMs: 0 },
      adDirectory: { store, redis: null, worker: false, now: () => NOW_MS },
      vpn: { store: null, reader: null, schedule: false, now: () => NOW_MS },
      endpoints: { source: null, warm: false },
    });
    const token = await signToken();
    const headers = { 'x-internal-token': token };

    try {
      // 1. days > 30 → 422 NETOPS_VPN_RANGE_EXCEEDED
      const r422 = await app.inject({ method: 'GET', url: '/v1/vpn/usage-audit?days=31', headers });
      assert.equal(r422.statusCode, 422);
      assert.equal(r422.json().code, 'NETOPS_VPN_RANGE_EXCEEDED');

      // 2. 正常 200
      const rOk = await app.inject({ method: 'GET', url: '/v1/vpn/usage-audit?days=30', headers });
      assert.equal(rOk.statusCode, 200);
      assert.equal(rOk.json().summary.unusedAuthorizedCount, 2);

      // 3. ClickHouse 逾時 → 503 NETOPS_CLICKHOUSE_UNAVAILABLE
      mode = 'timeout';
      const r503 = await app.inject({ method: 'GET', url: '/v1/vpn/usage-audit?days=7', headers });
      assert.equal(r503.statusCode, 503);
      assert.equal(r503.json().code, 'NETOPS_CLICKHOUSE_UNAVAILABLE');

      // 4. consistency 200(不受 ClickHouse 影響)
      const rCons = await app.inject({ method: 'GET', url: '/v1/vpn/consistency', headers });
      assert.equal(rCons.statusCode, 200);
      assert.equal(rCons.json().summary.descPolicyMismatch, 1);
      assert.equal(rCons.json().summary.disabledRuleWithMembers, 1);

      // 5. OpenAPI 權限宣告檢查
      const oa = app.swagger() as { paths: Record<string, { get?: Record<string, unknown> }> };
      assert.equal(oa.paths['/v1/vpn/usage-audit']?.get?.['x-permission'], 'netops.ad-object.read');
      assert.equal(oa.paths['/v1/vpn/usage-audit']?.get?.['x-audit-level'], 'meta');
      assert.equal(oa.paths['/v1/vpn/consistency']?.get?.['x-permission'], 'netops.ad-object.read');
      assert.equal(oa.paths['/v1/vpn/consistency']?.get?.['x-audit-level'], 'meta');
    } finally {
      await app.close();
    }
  });
});

/**
 * P1(2026-12-11 驗收 docs/archive/test-reports/2026-12-11-ao-3-7-uat.md §4):
 * 測試區 PA 規則 sourceUsers 是完整 DN(例 "cn=vpn-gsmc-bpm,ou=vpn group,dc=gsmc,dc=com,dc=tw"),
 * 原本 parsePolicySourceUser 不認 DN → 26 個群組 paRules 全空、V6 檢查 0 個群組、V7 誤報 no-pa-rule。
 */
describe('P1 PA 規則以完整 DN 指定群組', () => {
  const NB = { gsmctw: 'gsmc.com.tw' };

  it('parsePolicySourceUser 解析 DN(含空白 OU、大小寫混合、逗號旁空白),原本三種格式不變', () => {
    assert.deepEqual(parsePolicySourceUser('cn=vpn-gsmc-bpm,ou=vpn group,dc=gsmc,dc=com,dc=tw', NB), {
      domain: 'gsmc.com.tw',
      netbios: null,
      sam: 'VPN-GSMC-BPM',
      dn: 'cn=vpn-gsmc-bpm,ou=vpn group,dc=gsmc,dc=com,dc=tw',
    });
    assert.deepEqual(parsePolicySourceUser('  CN=VPN-GSMC-BPM, OU=VPN Group , DC=GSMC,DC=com,DC=tw ', NB), {
      domain: 'gsmc.com.tw',
      netbios: null,
      sam: 'VPN-GSMC-BPM',
      dn: 'cn=vpn-gsmc-bpm,ou=vpn group,dc=gsmc,dc=com,dc=tw',
    });
    assert.deepEqual(parsePolicySourceUser('gsmctw\\vpn-gsmc-bpm', NB), { domain: 'gsmc.com.tw', netbios: 'gsmctw', sam: 'VPN-GSMC-BPM' });
    assert.deepEqual(parsePolicySourceUser('vpn-gsmc-bpm@gsmc.com.tw', NB), { domain: 'gsmc.com.tw', netbios: null, sam: 'VPN-GSMC-BPM' });
    assert.deepEqual(parsePolicySourceUser('vpn-gsmc-bpm', NB), { domain: null, netbios: null, sam: 'VPN-GSMC-BPM' });
    assert.equal(parsePolicySourceUser('any', NB), null);
  });

  it('DN 共用函式:網域、CN(含跳脫逗號)與正規化', () => {
    assert.equal(extractDomainFromDn('cn=vpn-erp,ou=vpn group,dc=gsmc,dc=com,dc=tw'), 'gsmc.com.tw');
    assert.equal(extractDomainFromDn('gsmctw\\vpn-erp'), null);
    assert.equal(extractCnFromDn('CN=Wang\\, Alice,OU=Users,DC=gsmc,DC=com,DC=tw'), 'Wang, Alice');
    assert.equal(extractCnFromDn('vpn-erp@gsmc.com.tw'), null);
    assert.equal(normalizeDn('CN=VPN-ERP ,  OU=VPN Group,DC=gsmc'), 'cn=vpn-erp,ou=vpn group,dc=gsmc');
  });

  it('resolveVpnGroups:DN 先對 ad_object.dn,對不到再用 (網域, CN);對不到的 DN 不配對', () => {
    const G_BPM = '36000000-0000-4000-8000-000000000001';
    const G_SAM_DIFF = '36000000-0000-4000-8000-000000000002';
    const G_OTHER = '36000000-0000-4000-8000-000000000003';
    const objects = [
      makeObj({ objectGuid: G_BPM, objectClass: 'group', name: 'VPN-GSMC-BPM', sam: 'VPN-GSMC-BPM', dn: 'CN=VPN-GSMC-BPM,OU=VPN Group,DC=gsmc,DC=com,DC=tw' }),
      // sam 與 CN 不同:DN 完整比對命中
      makeObj({ objectGuid: G_SAM_DIFF, objectClass: 'group', name: 'VPN-GSMC-MES', sam: 'VPNMES', dn: 'CN=VPN-GSMC-MES,OU=VPN Group,DC=gsmc,DC=com,DC=tw' }),
      // DN 的 OU 與 AD 不同(群組被搬 OU):退回 (網域, CN 名稱) 命中
      makeObj({ objectGuid: G_OTHER, objectClass: 'group', name: 'VPN-GSMC-ERP', sam: 'VPN-GSMC-ERP', dn: 'CN=VPN-GSMC-ERP,OU=Moved,DC=gsmc,DC=com,DC=tw' }),
    ];
    const policySnap: PolicySnapshot = {
      fetchedAt: '2026-12-11T07:30:00Z',
      hash: 'b'.repeat(64),
      objects: { addresses: [], addressGroups: [], services: [], serviceGroups: [], applicationGroups: [], tags: [] },
      rules: [
        makeRule({ position: 1, name: 'R-BPM', sourceUsers: ['cn=vpn-gsmc-bpm,ou=vpn group,dc=gsmc,dc=com,dc=tw'], destinations: ['10.10.130.147'] }),
        makeRule({ position: 2, name: 'R-MES', sourceUsers: ['CN=VPN-GSMC-MES, OU=VPN Group, DC=GSMC, DC=COM, DC=TW'], destinations: ['10.10.130.148'] }),
        makeRule({ position: 3, name: 'R-ERP', sourceUsers: ['cn=vpn-gsmc-erp,ou=vpn group,dc=gsmc,dc=com,dc=tw'], destinations: ['10.10.130.149'] }),
        makeRule({ position: 4, name: 'R-GHOST', sourceUsers: ['cn=vpn-ghost,ou=vpn group,dc=gsmc,dc=com,dc=tw', 'cn=vpn-gsmc-bpm,ou=vpn group,dc=other,dc=local'], destinations: ['10.10.130.150'] }),
      ],
    };
    const resolved = resolveVpnGroups({ objects, savedVpnGroups: [], policySnap, vpnOu: 'VPN Group', netbiosMap: NB });
    const byGuid = new Map(resolved.map((g) => [g.groupGuid, g.paRuleNames]));
    assert.deepEqual(byGuid.get(G_BPM), ['R-BPM']);
    assert.deepEqual(byGuid.get(G_SAM_DIFF), ['R-MES']);
    assert.deepEqual(byGuid.get(G_OTHER), ['R-ERP']);
    assert.ok(!resolved.some((g) => g.paRuleNames.includes('R-GHOST')), '對不到的 DN(含其他網域同名群組)不配對');
  });

  it('同網域 name / sam 不同:sam 優先;DN 沒有 dc= 時改以 DN 或 sam 比對(code-reviewer 建議 3、4)', () => {
    const G_A = '36000000-0000-4000-8000-000000000011';
    const G_B = '36000000-0000-4000-8000-000000000012';
    const objects = [
      // G_A 的 sam 是 VPN-X;G_B 的 name(CN)也是 VPN-X 但 sam 不同
      makeObj({ objectGuid: G_A, objectClass: 'group', name: 'VPN-A', sam: 'VPN-X', dn: 'CN=VPN-A,OU=VPN Group,DC=gsmc,DC=com,DC=tw' }),
      makeObj({ objectGuid: G_B, objectClass: 'group', name: 'VPN-X', sam: 'VPNXOLD', dn: 'CN=VPN-X,OU=VPN Group,DC=gsmc,DC=com,DC=tw' }),
    ];
    const policySnap: PolicySnapshot = {
      fetchedAt: '2026-12-11T07:30:00Z',
      hash: 'c'.repeat(64),
      objects: { addresses: [], addressGroups: [], services: [], serviceGroups: [], applicationGroups: [], tags: [] },
      rules: [
        makeRule({ position: 1, name: 'R-SAM', sourceUsers: ['gsmctw\\vpn-x'], destinations: ['10.10.1.1'] }),
        makeRule({ position: 2, name: 'R-DN', sourceUsers: ['cn=vpn-x,ou=vpn group,dc=gsmc,dc=com,dc=tw'], destinations: ['10.10.1.2'] }),
        makeRule({ position: 3, name: 'R-NODC', sourceUsers: ['CN=VPN-A, OU=VPN Group'], destinations: ['10.10.1.3'] }),
      ],
    };
    assert.deepEqual(parsePolicySourceUser('CN=VPN-A, OU=VPN Group', NB), { domain: null, netbios: null, sam: 'VPN-A', dn: 'cn=vpn-a,ou=vpn group' });
    const resolved = resolveVpnGroups({ objects, savedVpnGroups: [], policySnap, vpnOu: 'VPN Group', netbiosMap: NB });
    const byGuid = new Map(resolved.map((g) => [g.groupGuid, g.paRuleNames]));
    assert.deepEqual(byGuid.get(G_A), ['R-SAM'], 'NetBIOS\\名稱 先比 sam');
    assert.deepEqual(byGuid.get(G_B), ['R-DN'], '完整 DN 直接命中 G_B(不因 sam 不同而對不到)');
    // 沒有 dc= 的 DN:完整 DN 對不到,sam VPN-A 也不存在 → 不配對(不猜 name)
    assert.ok(!resolved.some((g) => g.paRuleNames.includes('R-NODC')));
  });

  /** 把 AO-6 fixture 改成測試區實際格式:AD dn 在 "OU=VPN Group",PA sourceUsers 用小寫完整 DN */
  function buildDnFixture() {
    const fx = buildFixture();
    for (const o of fx.store.objects.values()) {
      if (o.objectClass === 'group' && o.sam) o.dn = `CN=${o.sam},OU=VPN Group,DC=gsmc,DC=com,DC=tw`;
    }
    const toDn = (su: string) =>
      su.startsWith('gsmctw\\') ? `cn=${su.slice('gsmctw\\'.length).toLowerCase()},ou=vpn group,dc=gsmc,dc=com,dc=tw` : su;
    fx.policySnap.rules = fx.policySnap.rules.map((r) => ({ ...r, sourceUsers: r.sourceUsers.map(toDn) }));
    fx.policySnap.groupMappings = [
      {
        name: 'AD-GSMC',
        disabled: false,
        userDomain: 'gsmctw',
        serverProfile: 'LDAP-GSMC',
        includeGroups: ['cn=vpn-erp,ou=vpn group,dc=gsmc,dc=com,dc=tw', 'CN=VPN-CRM, OU=VPN Group, DC=gsmc, DC=com, DC=tw'],
      },
    ];
    return fx;
  }

  async function dnSnapshot() {
    const { store, policySnap } = buildDnFixture();
    const adSvc = createAdDirectoryService({
      store,
      dirRedis: null,
      statusRedis: null,
      heartbeat: { staleSec: 300, offlineSec: 900 },
      policySnapshot: async () => policySnap,
      now: () => NOW_MS,
    });
    return { adSnap: await adSvc.getVpnDirectorySnapshot(), policySnap };
  }

  it('V6:DN 規則對應後檢查的授權群組數不再是 0', async () => {
    const { adSnap, policySnap } = await dnSnapshot();
    assert.deepEqual(
      adSnap.vpnGroups.find((g) => g.name === 'VPN-ERP')?.paRuleNames.sort(),
      ['Rule-Never-Hit', 'Rule-Shared-Apps'],
    );
    const res = computeVpnUsageAudit({
      ad: adSnap,
      policySnap,
      trafficRows: [],
      ruleHits: {},
      truncated: false,
      days: 30,
      from: '2026-11-12',
      to: '2026-12-11',
      trafficTtlDays: 30,
      nowMs: NOW_MS,
    });
    assert.ok(res.summary.authorizedGroupsChecked >= 2, `authorizedGroupsChecked=${res.summary.authorizedGroupsChecked}`);
    assert.ok(res.unusedAuthorizedGroups.length > 0);
  });

  it('V7:DN 規則下「無 PA 規則」只剩真的沒有規則的群組,停用規則與 Group Mapping 也用同一套 DN 解析', async () => {
    const { adSnap, policySnap } = await dnSnapshot();
    const res = computeVpnConsistencyCheck({ ad: adSnap, policySnap, nowMs: NOW_MS });
    const noRuleMap = new Map(res.membersWithoutRules.map((x) => [x.name, x.reason]));
    assert.equal(noRuleMap.get('VPN-ORPHAN'), 'no-pa-rule');
    assert.equal(noRuleMap.get('VPN-OLD'), 'all-rules-disabled');
    assert.ok(!noRuleMap.has('VPN-ERP'));
    assert.ok(!noRuleMap.has('VPN-CRM'));
    assert.deepEqual(res.disabledRuleWithMembers.map((x) => `${x.ruleName}:${x.groupName}`), ['Rule-Disabled-Old:VPN-OLD']);
    assert.equal(res.groupMappingDiff.paOnly.length, 0, 'includeGroups 的 DN(含逗號旁空白)都對得到');
    assert.ok(!res.groupMappingDiff.adOnly.some((x) => x.name === 'VPN-CRM'));
  });
});

describe('AO 驗收:NaNa 補姓名部門帶到網域物件清單與 V6 名單', () => {
  it('AD 部門空白的工號帳號在清單與 V6 名單顯示 NaNa 部門並標示來源;NaNa 失敗不影響', async () => {
    const run = async (fail: boolean) => {
      const { store, policySnap } = buildFixture();
      const bob = store.objects.get(U_BOB)!;
      store.objects.set(U_BOB, { ...bob, displayName: 'S100002', department: null });
      const adSvc = createAdDirectoryService({
        store,
        dirRedis: null,
        statusRedis: null,
        heartbeat: { staleSec: 300, offlineSec: 900 },
        policySnapshot: async () => policySnap,
        now: () => NOW_MS,
        nanaPeople: {
          lookup: async (ids) => {
            if (fail) throw new Error('down');
            return new Map(ids.includes('S100002') ? [['S100002', { name: '林小明', deptName: '財會部' }]] : []);
          },
        },
      });
      const list = await adSvc.listObjects({ objectClass: 'user' });
      const adSnap = await adSvc.getVpnDirectorySnapshot();
      const usage = computeVpnUsageAudit({
        ad: adSnap,
        policySnap,
        trafficRows: [],
        ruleHits: {},
        truncated: false,
        days: 30,
        from: '2026-11-12',
        to: '2026-12-11',
        trafficTtlDays: 30,
        nowMs: NOW_MS,
      });
      return { item: list.items.find((i) => i.sam === 'S100002')!, unused: usage.unusedAuthorizedGroups.find((u) => u.account === 'S100002')! };
    };

    const ok = await run(false);
    assert.deepEqual([ok.item.displayName, ok.item.department, ok.item.personSource], ['林小明', '財會部', 'nana']);
    assert.deepEqual([ok.unused.displayName, ok.unused.department, ok.unused.personSource], ['林小明', '財會部', 'nana']);

    const down = await run(true);
    assert.deepEqual([down.item.displayName, down.item.department], ['S100002', null]);
    assert.equal(down.unused.department, null);
  });
});
