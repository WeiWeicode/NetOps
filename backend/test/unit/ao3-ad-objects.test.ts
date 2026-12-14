/**
 * AO-3 AD 網域物件與健康檢查單元與 API 測試(docs/AD-OBJECT-VPN-PLAN.md §5.3、§7、§8、§11 Q16/Q17):
 *   - 密碼疑似說明欄偵測與遮罩(清單、明細、異動、CSV、健康檢查絕不洩漏明文,且搜尋不以明文比對)
 *   - OU 階層樹與防循環巢狀群組展開
 *   - PA 安全原則 ↔ AD VPN 群組自動對應與說明欄一致性比對
 *   - 9 項健康檢查盤點、CSV 匯出防公式注入、刪除警告人工確認、VPN 群組設定與樂觀鎖
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { after, before, describe, it } from 'node:test';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { AppError } from '../../src/errors.js';
import { buildApp } from '../../src/app.js';
import { loadConfig } from '../../src/config.js';
import {
  AD_FLAG_DISABLED,
  AD_FLAG_PWD_NEVER_EXPIRES,
  AD_FLAG_PWD_NOT_REQUIRED,
  type AdDirectoryDomainSummary,
  type AdDirectoryStore,
  type AdGroupMemberRow,
  type AdMemberOfGroupRow,
  type AdObjectChangeRow,
  type AdObjectRow,
  type AdSyncRunInput,
  type AdSyncRunRow,
  type AdVpnGroupInput,
  type AdVpnGroupRow,
  type ApplyAdSyncBatchInput,
  type ApplyAdSyncBatchResult,
  type ConfirmDeletionWarningResult,
} from '../../src/infra/db/ad-directory.js';
import type { PaPolicyRedis } from '../../src/infra/redis/pa-policy.js';
import {
  hasSuspectedPassword,
  isHighPrivVpnGroup,
  isResignedOu,
  maskAttributeDiff,
  maskDescription,
  MASKED_DESCRIPTION_TEXT,
} from '../../src/modules/ad-directory/core/mask.js';
import { buildMembershipGraph, buildOuTree } from '../../src/modules/ad-directory/core/ou-tree.js';
import { resolveVpnGroups } from '../../src/modules/ad-directory/core/vpn-groups.js';
import type { Snapshot as PolicySnapshot } from '../../src/modules/pa-policy/core.js';

const U_ACTIVE = '10000000-0000-4000-8000-000000000001';
const U_DISABLED = '10000000-0000-4000-8000-000000000002';
const U_PWD_DESC = '10000000-0000-4000-8000-000000000003';
const G_VPN_BASE = '20000000-0000-4000-8000-000000000001';
const G_VPN_BPM = '20000000-0000-4000-8000-000000000002';
const G_NESTED = '20000000-0000-4000-8000-000000000003';
const G_PRIV = '20000000-0000-4000-8000-000000000004';
const G_EMPTY = '20000000-0000-4000-8000-000000000005';
const C_STALE = '30000000-0000-4000-8000-000000000001';
const OU_IT = '40000000-0000-4000-8000-000000000001';
const OU_VPN = '40000000-0000-4000-8000-000000000002';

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
    usnChanged: 100,
    createdAt: '2025-01-01T00:00:00.000Z',
    changedAt: '2026-12-01T00:00:00.000Z',
    deletedAt: null,
    syncedAt: '2026-12-10T03:00:00.000Z',
    ...partial,
  };
}

class MemoryAdDirectoryStore implements AdDirectoryStore {
  objects = new Map<string, AdObjectRow>();
  members: AdGroupMemberRow[] = [];
  changes: AdObjectChangeRow[] = [];
  runs = new Map<string, AdSyncRunRow>();
  vpnGroups = new Map<string, AdVpnGroupRow>();
  listAllActiveObjectsCalls = 0;
  private verSeq = 1;

  async getRunById(runId: string) {
    return this.runs.get(runId) ?? null;
  }
  async getLastOkFullRunTotal(domain: string) {
    const match = [...this.runs.values()]
      .filter((r) => r.domain === domain.toLowerCase() && r.kind === 'full' && r.status === 'ok')
      .sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt))[0];
    return match ? match.totalObjects : null;
  }
  async listActiveObjectsByDomain(domain: string) {
    return [...this.objects.values()].filter((o) => o.domain === domain.toLowerCase() && o.deletedAt === null);
  }
  async listAllActiveObjects(domain?: string) {
    this.listAllActiveObjectsCalls++;
    if (domain) return this.listActiveObjectsByDomain(domain);
    return [...this.objects.values()].filter((o) => o.deletedAt === null);
  }
  async getObjectByGuid(guid: string) {
    return this.objects.get(guid.toLowerCase()) ?? null;
  }
  async listObjectsByGuids(guids: readonly string[]) {
    return guids.map((g) => this.objects.get(g.toLowerCase())).filter((x): x is AdObjectRow => Boolean(x));
  }
  async listGroupMembersByGroups(groupGuids: readonly string[]) {
    const s = new Set(groupGuids.map((g) => g.toLowerCase()));
    return this.members.filter((m) => s.has(m.groupGuid.toLowerCase()));
  }
  async listAllGroupMembersByDomain(domain: string) {
    return this.members.filter((m) => this.objects.get(m.groupGuid.toLowerCase())?.domain === domain.toLowerCase());
  }
  async listAllGroupMembers(domain?: string) {
    if (domain) return this.listAllGroupMembersByDomain(domain);
    return [...this.members];
  }
  async listMemberOfGroups(memberGuid: string): Promise<AdMemberOfGroupRow[]> {
    const graph = buildMembershipGraph(this.members, new Set(this.objects.keys()));
    return graph.effectiveMemberOf(memberGuid);
  }
  async listEffectiveGroupMembers(groupGuid: string) {
    const graph = buildMembershipGraph(this.members, new Set(this.objects.keys()));
    return [...graph.effectiveMembers(groupGuid).entries()].map(([memberGuid, minDepth]) => ({ memberGuid, minDepth }));
  }
  async applySyncBatch(_batch: ApplyAdSyncBatchInput): Promise<ApplyAdSyncBatchResult> {
    return { applied: true, duplicateRun: false, skippedMembers: 0 };
  }
  async recordSyncRun(run: AdSyncRunInput) {
    if (this.runs.has(run.runId)) return false;
    this.runs.set(run.runId, {
      ...run,
      startedAt: run.startedAt.toISOString(),
      finishedAt: run.finishedAt.toISOString(),
    });
    return true;
  }
  async confirmDeletionWarning(input: {
    targetRunId: string;
    confirmRunId: string;
    actorEmp: string;
    now: Date;
  }): Promise<ConfirmDeletionWarningResult> {
    if (this.runs.has(input.confirmRunId)) {
      return { ok: false, reason: 'already-confirmed' };
    }
    const target = this.runs.get(input.targetRunId);
    if (!target) return { ok: false, reason: 'not-found' };
    if (target.kind !== 'full' || target.status !== 'warning') {
      return { ok: false, reason: 'not-latest-warning' };
    }
    const latestFull = [...this.runs.values()]
      .filter((r) => r.domain === target.domain && r.kind === 'full')
      .sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt) || Date.parse(b.finishedAt) - Date.parse(a.finishedAt))[0];
    if (!latestFull || latestFull.runId !== target.runId || latestFull.status !== 'warning') {
      return { ok: false, reason: 'not-latest-warning' };
    }
    const confirmMs = Math.max(input.now.getTime(), Date.parse(target.startedAt) + 1);
    const confirmIso = new Date(confirmMs).toISOString();
    this.runs.set(input.confirmRunId, {
      runId: input.confirmRunId,
      domain: target.domain,
      computer: 'manual',
      dcDnsHostName: target.dcDnsHostName,
      invocationId: target.invocationId,
      kind: 'full',
      snapshotId: target.snapshotId,
      usnFrom: null,
      highestCommittedUsn: target.highestCommittedUsn,
      segmentCount: 0,
      totalObjects: target.totalObjects,
      upsertedCount: 0,
      deletedCount: 0,
      changeCount: 0,
      startedAt: confirmIso,
      finishedAt: confirmIso,
      status: 'ok',
      message: `人工確認刪除警告，更新完整快照基準為 ${target.totalObjects} 筆（工號：${input.actorEmp}，原批次 ${target.runId}）`,
    });
    return {
      ok: true,
      domain: target.domain,
      runId: input.confirmRunId,
      targetRunId: target.runId,
      baselineTotalObjects: target.totalObjects,
      acknowledgedAt: confirmIso,
    };
  }
  async listDomainStatuses(): Promise<AdDirectoryDomainSummary[]> {
    const map = new Map<string, AdDirectoryDomainSummary>();
    const ensure = (d: string) => {
      let s = map.get(d);
      if (!s) {
        s = {
          domain: d,
          counts: { total: 0, users: 0, enabledUsers: 0, disabledUsers: 0, groups: 0, computers: 0, ous: 0 },
          lastRun: null,
          lastFullRun: null,
        };
        map.set(d, s);
      }
      return s;
    };
    for (const o of this.objects.values()) {
      if (o.deletedAt !== null) continue;
      const s = ensure(o.domain);
      s.counts.total++;
      if (o.objectClass === 'user') {
        s.counts.users++;
        if ((o.flags & AD_FLAG_DISABLED) !== 0) s.counts.disabledUsers++;
        s.counts.enabledUsers = s.counts.users - s.counts.disabledUsers;
      } else if (o.objectClass === 'group') s.counts.groups++;
      else if (o.objectClass === 'computer') s.counts.computers++;
      else if (o.objectClass === 'organizationalUnit') s.counts.ous++;
    }
    const sorted = [...this.runs.values()].sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt));
    for (const r of sorted) {
      const s = ensure(r.domain);
      if (!s.lastRun) s.lastRun = r;
      if (!s.lastFullRun && r.kind === 'full' && (r.status === 'ok' || r.status === 'warning')) s.lastFullRun = r;
    }
    return [...map.values()].sort((a, b) => a.domain.localeCompare(b.domain));
  }
  async listRecentSyncRuns(domain?: string, limit = 20) {
    return [...this.runs.values()]
      .filter((r) => !domain || r.domain === domain.toLowerCase())
      .sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt))
      .slice(0, limit);
  }
  async listObjectChanges(guid: string, limit = 100) {
    return this.changes
      .filter((c) => c.objectGuid === guid.toLowerCase() || c.relatedGuid === guid.toLowerCase())
      .slice(0, limit);
  }
  async listRecentGroupChanges(filter: { domain?: string; groupGuid?: string; since?: Date; limit?: number } = {}) {
    return this.changes
      .filter((c) => c.changeType === 'member_add' || c.changeType === 'member_remove')
      .filter((c) => !filter.domain || c.domain === filter.domain.toLowerCase())
      .filter((c) => !filter.groupGuid || c.objectGuid === filter.groupGuid.toLowerCase())
      .filter((c) => !filter.since || Date.parse(c.occurredAt) >= filter.since.getTime())
      .slice(0, filter.limit ?? 200);
  }
  async upsertVpnGroup(input: AdVpnGroupInput): Promise<AdVpnGroupRow> {
    const guid = input.groupGuid.toLowerCase();
    const prev = this.vpnGroups.get(guid);
    if (input.expectedVersion !== undefined && prev && prev.version !== input.expectedVersion) {
      throw new AppError(409, 'NETOPS_AD_VPN_GROUP_VERSION_CONFLICT', 'VPN 群組設定已被更新');
    }
    const row: AdVpnGroupRow = {
      groupGuid: guid,
      kind: input.kind,
      paRules: [...input.paRules],
      descMatchesPolicy: input.descMatchesPolicy,
      note: input.note,
      isManualKind: input.isManualKind,
      updatedAt: input.updatedAt.toISOString(),
      updatedByEmp: input.updatedByEmp,
      updatedByName: input.updatedByName,
      version: String(this.verSeq++).padStart(16, '0'),
    };
    this.vpnGroups.set(guid, row);
    return row;
  }
  async getVpnGroup(guid: string) {
    return this.vpnGroups.get(guid.toLowerCase()) ?? null;
  }
  async listVpnGroups() {
    return [...this.vpnGroups.values()];
  }
}

const SAMPLE_POLICY: PolicySnapshot = {
  fetchedAt: '2026-12-10T03:00:00.000Z',
  hash: 'abcdef0123456789',
  rules: [
    {
      position: 1,
      name: 'VPN-GSMC-default to GSMCAD',
      uuid: 'r1',
      type: 'universal',
      tags: ['VPN'],
      groupTag: null,
      fromZones: ['sslvpn'],
      toZones: ['trust'],
      sources: ['any'],
      sourceUsers: ['gsmctw\\vpnuse'],
      sourceDevices: [],
      negateSource: false,
      destinations: ['GSMC-DC1'],
      destinationDevices: [],
      negateDestination: false,
      applications: ['dns', 'kerberos'],
      services: ['application-default'],
      categories: ['any'],
      action: 'allow',
      profileGroup: null,
      profiles: {},
      logStart: false,
      logEnd: true,
      logSetting: 'netops-forward',
      schedule: null,
      disabled: false,
      description: null,
    },
    {
      position: 2,
      name: 'VPN-GSMC-BPM',
      uuid: 'r2',
      type: 'universal',
      tags: ['VPN'],
      groupTag: null,
      fromZones: ['sslvpn'],
      toZones: ['trust'],
      sources: ['any'],
      sourceUsers: ['gsmctw\\vpn-gsmc-bpm'],
      sourceDevices: [],
      negateSource: false,
      destinations: ['BPM-SRV'],
      destinationDevices: [],
      negateDestination: false,
      applications: ['web-browsing'],
      services: ['service-https'],
      categories: ['any'],
      action: 'allow',
      profileGroup: null,
      profiles: {},
      logStart: false,
      logEnd: true,
      logSetting: 'netops-forward',
      schedule: 'SSLVPN time',
      disabled: false,
      description: null,
    },
  ],
  objects: {
    addresses: [
      { name: 'GSMC-DC1', type: 'ip-netmask', value: '10.10.130.3' },
      { name: 'BPM-SRV', type: 'ip-netmask', value: '10.10.130.190' },
    ],
    addressGroups: [],
    services: [],
    serviceGroups: [],
    applicationGroups: [],
    tags: [],
  },
};

describe('AO-3 純函式(Q17 遮罩、OU 樹、防循環群組展開、PA 規則對應)', () => {
  it('Q17(M1): hasSuspectedPassword 與 maskDescription / maskAttributeDiff 涵蓋變形寫法、全形字且不誤判 passport / bypass', () => {
    // 應遮罩(含 M1 審查列舉所有變形)
    for (const s of [
      '密碼:Abc12345',
      '密码=1234',
      'Password1234',
      'pwd123',
      'passwd2024',
      'PW 1234',
      'pass 1234',
      'ＰＷ:1234',
      'ＰＷ：abc',
      'init pwd 9999',
      'pw:secret!',
      'pass=xyz',
    ]) {
      assert.equal(hasSuspectedPassword(s), true, `應判為疑似密碼: ${s}`);
    }
    // 刻意不誤判的正常說明(passport / bypass 不符合 \b(?:pw|pass)[\s:=：])
    for (const s of [
      'passport',
      'passport 1234',
      'bypass',
      'bypass 1234',
      'VPN for GSMC to BPM(130.190)',
      '資訊部系統工程師',
    ]) {
      assert.equal(hasSuspectedPassword(s), false, `不應誤判為密碼: ${s}`);
    }

    const masked = maskDescription('預設密碼：123456');
    assert.equal(masked.masked, true);
    assert.equal(masked.text, MASKED_DESCRIPTION_TEXT);
    assert.doesNotMatch(masked.text!, /123456/);

    const diff = maskAttributeDiff({
      description: { old: '舊說明', new: 'pass:TopSecret99' },
      department: { old: 'IT', new: 'Infra' },
    });
    assert.equal(diff?.description?.old, '舊說明');
    assert.equal(diff?.description?.new, MASKED_DESCRIPTION_TEXT);
    assert.equal(diff?.department?.new, 'Infra');
  });

  it('S7 離職 OU 精確比對與高權限 VPN 群組萬用字元比對', () => {
    assert.equal(isResignedOu('離職員工/2026', ['離職員工', '離職']), true);
    assert.equal(isResignedOu('HR/離職', ['離職員工', '離職']), true);
    // S7: OU 名稱僅子字串包含關鍵字不應誤判
    assert.equal(isResignedOu('離職交接中/IT', ['離職員工', '離職']), false);
    assert.equal(isResignedOu('非離職部門', ['離職員工', '離職']), false);
    assert.equal(isResignedOu('IT/Infra', ['離職員工', '離職']), false);
    assert.equal(isHighPrivVpnGroup('VPN-GSMC-mgmt', ['VPN-*-ALL', 'VPN-*-mgmt']), true);
    assert.equal(isHighPrivVpnGroup('VPN-GSMC-BPM', ['VPN-*-ALL', 'VPN-*-mgmt']), false);
  });

  it('OU 樹正確彙總子樹計數;buildMembershipGraph 處理循環群組不無窮迴圈', () => {
    const objs = [
      makeObj({ objectGuid: OU_IT, objectClass: 'organizationalUnit', name: 'IT', ouPath: 'IT', hasGpLink: true }),
      makeObj({ objectGuid: U_ACTIVE, objectClass: 'user', name: 'S112009', sam: 'S112009', ouPath: 'IT/Infra' }),
      makeObj({ objectGuid: G_VPN_BASE, objectClass: 'group', name: 'VPNuse', sam: 'VPNUSE', ouPath: 'VPN Group' }),
    ];
    const tree = buildOuTree(objs);
    assert.equal(tree.length, 1);
    assert.equal(tree[0]!.domain, 'gsmc.com.tw');
    assert.equal(tree[0]!.counts.users, 1);
    assert.equal(tree[0]!.counts.groups, 1);
    const itNode = tree[0]!.children.find((n) => n.name === 'IT')!;
    assert.equal(itNode.hasGpLink, true);
    assert.equal(itNode.counts.users, 1);

    // 循環 A <-> B
    const graph = buildMembershipGraph([
      { groupGuid: G_VPN_BASE, memberGuid: G_NESTED, syncedAt: '' },
      { groupGuid: G_NESTED, memberGuid: G_VPN_BASE, syncedAt: '' },
      { groupGuid: G_NESTED, memberGuid: U_ACTIVE, syncedAt: '' },
    ]);
    const eff = graph.effectiveMembers(G_VPN_BASE);
    assert.equal(eff.get(U_ACTIVE), 2);
    const mOf = graph.effectiveMemberOf(U_ACTIVE);
    assert.equal(mOf.find((x) => x.groupGuid === G_VPN_BASE)?.viaGroupGuid, G_NESTED);
  });

  it('resolveVpnGroups 依 PA 規則分類 base / access、展開目的並比對說明欄 IP 一致性', () => {
    const objs = [
      makeObj({
        objectGuid: G_VPN_BASE,
        objectClass: 'group',
        name: 'VPNuse',
        sam: 'VPNUSE',
        ouPath: 'VPN Group',
        description: '可以用 VPN 權限',
      }),
      makeObj({
        objectGuid: G_VPN_BPM,
        objectClass: 'group',
        name: 'VPN-GSMC-BPM',
        sam: 'VPN-GSMC-BPM',
        ouPath: 'VPN Group',
        description: 'VPN for GSMC to BPM(130.147)',
      }),
    ];
    const resolved = resolveVpnGroups({
      objects: objs,
      savedVpnGroups: [],
      policySnap: SAMPLE_POLICY,
      vpnOu: 'VPN Group',
      netbiosMap: { gsmctw: 'gsmc.com.tw' },
    });
    assert.equal(resolved.length, 2);
    const base = resolved.find((g) => g.groupGuid === G_VPN_BASE)!;
    const bpm = resolved.find((g) => g.groupGuid === G_VPN_BPM)!;
    assert.equal(base.kind, 'base');
    assert.deepEqual(base.paRuleNames, ['VPN-GSMC-default to GSMCAD']);
    assert.equal(bpm.kind, 'access');
    assert.equal(bpm.targetSummary, '10.10.130.190');
    assert.equal(bpm.descMatchesPolicy, false, '說明寫 130.147 但規則是 10.10.130.190 → 不一致');
  });

  it('M5: base / access 分類排除名稱 database 與 ms-ds-smb,且混合群組判為 access', () => {
    const G_DB = '20000000-0000-4000-8000-000000000011';
    const G_SMB = '20000000-0000-4000-8000-000000000012';
    const G_MIXED = '20000000-0000-4000-8000-000000000013';
    const G_PURE_BASE = '20000000-0000-4000-8000-000000000014';

    const objs = [
      makeObj({ objectGuid: G_DB, objectClass: 'group', name: 'VPN-GSMC-DB', sam: 'VPN-GSMC-DB', ouPath: 'VPN Group' }),
      makeObj({ objectGuid: G_SMB, objectClass: 'group', name: 'VPN-GSMC-FS', sam: 'VPN-GSMC-FS', ouPath: 'VPN Group' }),
      makeObj({ objectGuid: G_MIXED, objectClass: 'group', name: 'VPN-GSMC-Mixed', sam: 'VPN-GSMC-MIXED', ouPath: 'VPN Group' }),
      makeObj({ objectGuid: G_PURE_BASE, objectClass: 'group', name: 'VPN-GSMC-DCOnly', sam: 'VPN-GSMC-DCONLY', ouPath: 'VPN Group' }),
    ];
    const policy: PolicySnapshot = {
      fetchedAt: '2026-12-10T03:00:00.000Z',
      hash: 'm5test',
      rules: [
        {
          position: 1,
          name: 'VPN-GSMC-database-access',
          uuid: 'r-db',
          type: 'universal',
          tags: ['VPN'],
          groupTag: null,
          fromZones: ['sslvpn'],
          toZones: ['trust'],
          sources: ['any'],
          sourceUsers: ['gsmctw\\vpn-gsmc-db'],
          sourceDevices: [],
          negateSource: false,
          destinations: ['DB-SRV'],
          destinationDevices: [],
          negateDestination: false,
          applications: ['mssql-db'],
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
        },
        {
          position: 2,
          name: 'VPN-GSMC-FS-SMB',
          uuid: 'r-smb',
          type: 'universal',
          tags: ['VPN'],
          groupTag: null,
          fromZones: ['sslvpn'],
          toZones: ['trust'],
          sources: ['any'],
          sourceUsers: ['gsmctw\\vpn-gsmc-fs'],
          sourceDevices: [],
          negateSource: false,
          destinations: ['GSMC-DC1'],
          destinationDevices: [],
          negateDestination: false,
          applications: ['ms-ds-smb'],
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
        },
        {
          position: 3,
          name: 'VPN-DC-Base',
          uuid: 'r-dc',
          type: 'universal',
          tags: ['VPN'],
          groupTag: null,
          fromZones: ['sslvpn'],
          toZones: ['trust'],
          sources: ['any'],
          sourceUsers: ['gsmctw\\vpn-gsmc-mixed', 'gsmctw\\vpn-gsmc-dconly'],
          sourceDevices: [],
          negateSource: false,
          destinations: ['GSMC-DC1'],
          destinationDevices: [],
          negateDestination: false,
          applications: ['dns', 'kerberos', 'ldap'],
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
        },
        {
          position: 4,
          name: 'VPN-Mixed-App',
          uuid: 'r-app',
          type: 'universal',
          tags: ['VPN'],
          groupTag: null,
          fromZones: ['sslvpn'],
          toZones: ['trust'],
          sources: ['any'],
          sourceUsers: ['gsmctw\\vpn-gsmc-mixed'],
          sourceDevices: [],
          negateSource: false,
          destinations: ['DB-SRV'],
          destinationDevices: [],
          negateDestination: false,
          applications: ['ssl'],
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
        },
      ],
      objects: {
        addresses: [
          { name: 'GSMC-DC1', type: 'ip-netmask', value: '10.10.130.3' },
          { name: 'DB-SRV', type: 'ip-netmask', value: '10.10.20.50' },
        ],
        addressGroups: [],
        services: [],
        serviceGroups: [],
        applicationGroups: [],
        tags: [],
      },
    };
    const resolved = resolveVpnGroups({
      objects: objs,
      savedVpnGroups: [],
      policySnap: policy,
      vpnOu: 'VPN Group',
      netbiosMap: { gsmctw: 'gsmc.com.tw' },
    });
    assert.equal(resolved.find((g) => g.groupGuid === G_DB)?.kind, 'access', '規則名稱含 database 不應誤判為 base');
    assert.equal(resolved.find((g) => g.groupGuid === G_SMB)?.kind, 'access', 'ms-ds-smb 檔案分享不應誤判為 base');
    assert.equal(resolved.find((g) => g.groupGuid === G_MIXED)?.kind, 'access', '同時有 base 與 access 規則的混合群組應為 access');
    assert.equal(resolved.find((g) => g.groupGuid === G_PURE_BASE)?.kind, 'base', '全部規則皆為 DC 基本協定則為 base');
  });
});

describe('AO-3 HTTP API 整合測試(物件清單、CSV、明細、健康檢查、VPN 群組設定、刪除警告確認)', () => {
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
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'netops-ao3-'));
  });

  after(() => {
    jwks.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  function seedStore(): MemoryAdDirectoryStore {
    const store = new MemoryAdDirectoryStore();
    const objs: AdObjectRow[] = [
      makeObj({ objectGuid: OU_IT, objectClass: 'organizationalUnit', name: 'IT', ouPath: 'IT', hasGpLink: true }),
      makeObj({ objectGuid: OU_VPN, objectClass: 'organizationalUnit', name: 'VPN Group', ouPath: 'VPN Group' }),
      makeObj({
        objectGuid: U_ACTIVE,
        objectClass: 'user',
        name: 'S112009',
        sam: 'S112009',
        displayName: '王小明',
        department: '資訊部',
        ouPath: 'IT',
        flags: AD_FLAG_PWD_NEVER_EXPIRES,
        lastLogonAt: '2026-12-09T08:00:00.000Z',
        lockoutKnown: true,
        lockoutAt: null,
      }),
      makeObj({
        objectGuid: U_DISABLED,
        objectClass: 'user',
        name: 'S099999',
        sam: 'S099999',
        displayName: '已離職同仁',
        department: '研發部',
        ouPath: '離職員工',
        flags: AD_FLAG_DISABLED,
        lastLogonAt: '2026-01-01T00:00:00.000Z',
      }),
      makeObj({
        objectGuid: U_PWD_DESC,
        objectClass: 'user',
        name: '=HYPERLINK("x")',
        sam: 'S088888',
        displayName: '張大華',
        department: '業務部',
        ouPath: 'Sales',
        description: '初始密碼:SecretPass9988',
        flags: AD_FLAG_PWD_NOT_REQUIRED,
        lastLogonAt: '2026-05-01T00:00:00.000Z',
      }),
      makeObj({
        objectGuid: G_VPN_BASE,
        objectClass: 'group',
        name: 'VPNuse',
        sam: 'VPNUSE',
        ouPath: 'VPN Group',
        description: '可以用 VPN 權限',
      }),
      makeObj({
        objectGuid: G_VPN_BPM,
        objectClass: 'group',
        name: 'VPN-GSMC-BPM',
        sam: 'VPN-GSMC-BPM',
        ouPath: 'VPN Group',
        description: 'VPN for GSMC to BPM(130.147)',
      }),
      makeObj({
        objectGuid: G_NESTED,
        objectClass: 'group',
        name: 'IT-Core',
        sam: 'IT-CORE',
        ouPath: 'IT',
      }),
      makeObj({
        objectGuid: G_PRIV,
        objectClass: 'group',
        name: 'Domain Admins',
        sam: 'DOMAIN ADMINS',
        ouPath: '',
      }),
      makeObj({
        objectGuid: G_EMPTY,
        objectClass: 'group',
        name: 'VPN-GSMC-Empty',
        sam: 'VPN-GSMC-EMPTY',
        ouPath: 'VPN Group',
      }),
      makeObj({
        objectGuid: C_STALE,
        objectClass: 'computer',
        name: 'OLD-PC01',
        sam: 'OLD-PC01$',
        ouPath: 'IT',
        os: 'Windows 10 Pro',
        lastLogonAt: '2026-01-05T00:00:00.000Z',
      }),
    ];
    for (const o of objs) store.objects.set(o.objectGuid, o);
    store.members = [
      { groupGuid: G_VPN_BASE, memberGuid: U_ACTIVE, syncedAt: '2026-12-10T03:00:00.000Z' },
      { groupGuid: G_VPN_BPM, memberGuid: G_NESTED, syncedAt: '2026-12-10T03:00:00.000Z' },
      { groupGuid: G_NESTED, memberGuid: U_ACTIVE, syncedAt: '2026-12-10T03:00:00.000Z' },
      { groupGuid: G_VPN_BPM, memberGuid: U_DISABLED, syncedAt: '2026-12-10T03:00:00.000Z' },
      { groupGuid: G_PRIV, memberGuid: G_NESTED, syncedAt: '2026-12-10T03:00:00.000Z' },
    ];
    store.changes = [
      {
        id: 1,
        occurredAt: '2026-12-09T09:00:00.000Z',
        domain: 'gsmc.com.tw',
        objectGuid: G_VPN_BPM,
        objectClass: 'group',
        changeType: 'member_add',
        relatedGuid: U_ACTIVE,
        changes: null,
        source: 'snapshot',
        runId: 'run-1',
      },
      {
        id: 2,
        occurredAt: '2026-12-08T09:00:00.000Z',
        domain: 'gsmc.com.tw',
        objectGuid: U_PWD_DESC,
        objectClass: 'user',
        changeType: 'update',
        relatedGuid: null,
        changes: { description: { old: null, new: '初始密碼:SecretPass9988' } },
        source: 'snapshot',
        runId: 'run-1',
      },
    ];
    store.runs.set('run-warn-1', {
      runId: 'run-warn-1',
      domain: 'gsmc.com.tw',
      computer: 'GSMC-DC1',
      dcDnsHostName: 'gsmc-dc1.gsmc.com.tw',
      invocationId: 'inv-1',
      kind: 'full',
      snapshotId: 'snap-1',
      usnFrom: null,
      highestCommittedUsn: 99999,
      segmentCount: 1,
      totalObjects: objs.length,
      upsertedCount: objs.length,
      deletedCount: 0,
      changeCount: 0,
      startedAt: '2026-12-10T03:00:00.000Z',
      finishedAt: '2026-12-10T03:00:10.000Z',
      status: 'warning',
      message: '物件數減少 30% 超過門檻 20%，已略過刪除標記',
    });
    return store;
  }

  it('涵蓋 OU 樹、物件清單與 Q17 遮罩、CSV 防注入、明細與巢狀群組、健康檢查、VPN 群組編輯、刪除警告確認', async () => {
    const store = seedStore();
    const fakePolicyRedis: PaPolicyRedis = {
      async snapshot() {
        return SAMPLE_POLICY as unknown as Record<string, unknown>;
      },
      async hits() {
        return null;
      },
      async status() {
        return {};
      },
      async collectorEnabled() {
        return true;
      },
      async coolSec() {
        return 0;
      },
      async requestRefresh() {
        return { ok: true, requestedAt: '2026-12-10T03:00:00.000Z' };
      },
      async close() {},
    };
    const clock = Date.UTC(2026, 11, 10, 3, 20, 0);
    const app = await buildApp(
      loadConfig({ GW_ENV: 'dev', SERVICE_CODE: 'netops-api', GW_JWKS_URL: jwksUrl, LOG_LEVEL: 'silent', NETOPS_DATA_DIR: dataDir }),
      {
        adDirectory: { store, redis: null, worker: false, now: () => clock },
        paPolicy: { redis: fakePolicyRedis, syncMs: 0, now: () => clock },
      },
    );
    const token = await sign({ sub: '1', emp: 'S112009', name: '佳緯', dept: 'S1800', roles: ['netops-admin'] });
    const headers = { 'x-internal-token': token };

    try {
      // 1. OpenAPI 檢查所有 AO-3 新路由權限與稽核等級
      const doc = (await app.inject('/openapi.json')).json();
      for (const p of [
        '/v1/ad/ou-tree',
        '/v1/ad/objects',
        '/v1/ad/objects/export',
        '/v1/ad/objects/{guid}',
        '/v1/ad/objects/{guid}/changes',
        '/v1/ad/health-checks',
        '/v1/ad/vpn-groups',
      ]) {
        assert.equal(doc.paths[p].get['x-permission'], 'netops.ad-object.read', p);
        assert.equal(doc.paths[p].get['x-audit-level'], 'meta', p);
      }
      assert.equal(doc.paths['/v1/ad/vpn-groups/{guid}'].put['x-permission'], 'netops.ad-object.write');
      assert.equal(doc.paths['/v1/ad/directory-runs/{runId}/deletion-confirmations'].post['x-permission'], 'netops.ad-object.write');
      assert.equal(doc.paths['/v1/ad/directory-runs/{runId}/deletion-confirmations'].post['x-audit-level'], 'body');

      // 2. M2: 確認刪除綁定 runId: 若 A 之後又進來較新的 warning 批 B,確認 A 回 409;確認 B 成功且 message 只記工號不記姓名;重複確認 B 回 409
      store.runs.set('run-warn-2', {
        runId: 'run-warn-2',
        domain: 'gsmc.com.tw',
        computer: 'GSMC-DC1',
        dcDnsHostName: 'gsmc-dc1.gsmc.com.tw',
        invocationId: 'inv-1',
        kind: 'full',
        snapshotId: 'snap-2',
        usnFrom: null,
        highestCommittedUsn: 100001,
        segmentCount: 1,
        totalObjects: 8,
        upsertedCount: 8,
        deletedCount: 0,
        changeCount: 0,
        startedAt: '2026-12-10T03:05:00.000Z',
        finishedAt: '2026-12-10T03:05:10.000Z',
        status: 'warning',
        message: '物件數減少 40% 超過門檻 20%',
      });
      const st1 = (await app.inject({ method: 'GET', url: '/v1/ad/directory-status', headers })).json();
      assert.equal(st1.domains[0].deleteWarningPending, true);
      assert.equal(st1.domains[0].lastFullRun.runId, 'run-warn-2');

      const confirmOldA = await app.inject({
        method: 'POST',
        url: '/v1/ad/directory-runs/run-warn-1/deletion-confirmations',
        headers,
      });
      assert.equal(confirmOldA.statusCode, 409);
      assert.equal(confirmOldA.json().code, 'NETOPS_AD_NO_PENDING_WARNING');

      const ackRes = await app.inject({
        method: 'POST',
        url: '/v1/ad/directory-runs/run-warn-2/deletion-confirmations',
        headers,
      });
      assert.equal(ackRes.statusCode, 200);
      assert.equal(ackRes.json().runId, 'confirm-run-warn-2');
      assert.equal(ackRes.json().baselineTotalObjects, 8);
      const confirmRow = store.runs.get('confirm-run-warn-2')!;
      assert.equal(confirmRow.computer, 'manual');
      assert.equal(confirmRow.status, 'ok');
      assert.match(confirmRow.message ?? '', /S112009/);
      assert.doesNotMatch(confirmRow.message ?? '', /佳緯/, 'M2: message 只記工號不記姓名');

      const st2 = (await app.inject({ method: 'GET', url: '/v1/ad/directory-status', headers })).json();
      assert.equal(st2.domains[0].deleteWarningPending, false);
      const ackAgain = await app.inject({
        method: 'POST',
        url: '/v1/ad/directory-runs/run-warn-2/deletion-confirmations',
        headers,
      });
      assert.equal(ackAgain.statusCode, 409);
      assert.equal(ackAgain.json().code, 'NETOPS_AD_NO_PENDING_WARNING');

      // 3. OU 樹
      const treeRes = await app.inject({ method: 'GET', url: '/v1/ad/ou-tree', headers });
      assert.equal(treeRes.statusCode, 200);
      assert.equal(treeRes.json().domains[0].domain, 'gsmc.com.tw');

      // 4. 物件清單 + Q17 密碼遮罩(且不可用密碼原文搜尋到該帳號!)
      const listUsers = (await app.inject({ method: 'GET', url: '/v1/ad/objects?objectClass=user', headers })).json();
      assert.equal(listUsers.total, 3);
      const pwdUser = listUsers.items.find((x: { sam: string }) => x.sam === 'S088888');
      assert.equal(pwdUser.descriptionMasked, true);
      assert.equal(pwdUser.description, MASKED_DESCRIPTION_TEXT);
      assert.doesNotMatch(JSON.stringify(listUsers), /SecretPass9988/);

      const probe = (await app.inject({ method: 'GET', url: '/v1/ad/objects?objectClass=user&q=SecretPass9988', headers })).json();
      assert.equal(probe.total, 0, '不可用疑似密碼原文搜尋命中物件');

      // 5. CSV 匯出(含 BOM、防公式注入、Q17 遮罩)
      const csvRes = await app.inject({ method: 'GET', url: '/v1/ad/objects/export?objectClass=user', headers });
      assert.equal(csvRes.statusCode, 200);
      assert.match(String(csvRes.headers['content-type']), /text\/csv/);
      assert.doesNotMatch(csvRes.body, /SecretPass9988/);
      assert.match(csvRes.body, /'=HYPERLINK/);

      // 6. 單一物件明細(巢狀隸屬群組 viaGroupName)與異動遮罩
      const detRes = await app.inject({ method: 'GET', url: `/v1/ad/objects/${U_ACTIVE}`, headers });
      assert.equal(detRes.statusCode, 200);
      const det = detRes.json();
      const nestedBpm = det.memberOf.find((g: { objectGuid: string }) => g.objectGuid === G_VPN_BPM);
      assert.equal(nestedBpm.minDepth, 2);
      assert.equal(nestedBpm.viaGroupName, 'IT-Core');

      const chRes = await app.inject({ method: 'GET', url: `/v1/ad/objects/${U_PWD_DESC}/changes`, headers });
      assert.equal(chRes.statusCode, 200);
      assert.doesNotMatch(chRes.body, /SecretPass9988/);

      const notFound = await app.inject({ method: 'GET', url: '/v1/ad/objects/99999999-9999-4999-8999-999999999999', headers });
      assert.equal(notFound.statusCode, 404);
      assert.equal(notFound.json().code, 'NETOPS_AD_OBJECT_NOT_FOUND');

      // 7. 健康檢查 9 大項
      const hcRes = await app.inject({ method: 'GET', url: '/v1/ad/health-checks?staleDays=90', headers });
      assert.equal(hcRes.statusCode, 200);
      const hc = hcRes.json();
      assert.equal(hc.summary.disabledInGroups, 1);
      assert.equal(hc.summary.staleUsers, 1);
      assert.equal(hc.summary.staleComputers, 1);
      assert.equal(hc.summary.passwordNeverExpires, 1);
      assert.equal(hc.summary.passwordNotRequired, 1);
      assert.equal(hc.summary.emptyGroups, 1);
      assert.equal(hc.summary.privilegedMembers, 1);
      assert.equal(hc.summary.recentGroupChanges, 1);
      assert.equal(hc.summary.descriptionSuspectedPassword, 1);
      assert.doesNotMatch(JSON.stringify(hc), /SecretPass9988/);

      const badStale = await app.inject({ method: 'GET', url: '/v1/ad/health-checks?staleDays=10', headers });
      assert.equal(badStale.statusCode, 400);

      // 8. VPN 群組清單與更新(含樂觀鎖 409)
      const vgList = (await app.inject({ method: 'GET', url: '/v1/ad/vpn-groups', headers })).json();
      assert.equal(vgList.items.length, 3);
      const put1 = await app.inject({
        method: 'PUT',
        url: `/v1/ad/vpn-groups/${G_VPN_BPM}`,
        headers,
        payload: { kind: 'access', isManualKind: true, note: '已請網管更新說明欄' },
      });
      assert.equal(put1.statusCode, 200);
      assert.equal(put1.json().note, '已請網管更新說明欄');
      const v1 = put1.json().version;

      const putConflict = await app.inject({
        method: 'PUT',
        url: `/v1/ad/vpn-groups/${G_VPN_BPM}`,
        headers,
        payload: { note: '衝突更新', version: 'ffffffffffffffff' },
      });
      assert.equal(putConflict.statusCode, 409);

      const put2 = await app.inject({
        method: 'PUT',
        url: `/v1/ad/vpn-groups/${G_VPN_BPM}`,
        headers,
        payload: { note: '正常更新', version: v1 },
      });
      assert.equal(put2.statusCode, 200);
      assert.equal(put2.json().note, '正常更新');
    } finally {
      await app.close();
    }
  });

  it('S3 快取命中與 finished_at 變更 / 逾 60 秒失效;expired 到期帳號篩選與健康檢查', async () => {
    const store = seedStore();
    const U_EXPIRED = '10000000-0000-4000-8000-000000000099';
    store.objects.set(
      U_EXPIRED,
      makeObj({
        objectGuid: U_EXPIRED,
        objectClass: 'user',
        name: 'S055555',
        sam: 'S055555',
        displayName: '已到期約聘',
        ouPath: 'IT',
        accountExpiresAt: '2026-12-01T00:00:00.000Z',
      }),
    );
    store.members.push({ groupGuid: G_VPN_BASE, memberGuid: U_EXPIRED, syncedAt: '2026-12-10T03:00:00.000Z' });

    let clock = Date.UTC(2026, 11, 10, 3, 20, 0);
    const app = await buildApp(
      loadConfig({ GW_ENV: 'dev', SERVICE_CODE: 'netops-api', GW_JWKS_URL: jwksUrl, LOG_LEVEL: 'silent', NETOPS_DATA_DIR: dataDir }),
      { adDirectory: { store, redis: null, worker: false, now: () => clock } },
    );
    const token = await sign({ sub: '1', emp: 'S112009', name: '佳緯', dept: 'S1800', roles: ['netops-admin'] });
    const headers = { 'x-internal-token': token };

    try {
      // 第一次查詢觸發 DB 載入
      const expRes = (await app.inject({ method: 'GET', url: '/v1/ad/objects?objectClass=user&flag=expired', headers })).json();
      assert.equal(expRes.total, 1);
      assert.equal(expRes.items[0].sam, 'S055555');
      assert.equal(expRes.items[0].expired, true);
      assert.equal(store.listAllActiveObjectsCalls, 1);

      // 60 秒內同 finished_at 再次查詢應命中記憶體快取(不重讀 DB)
      clock += 30_000;
      const hcRes = (await app.inject({ method: 'GET', url: '/v1/ad/health-checks', headers })).json();
      assert.equal(store.listAllActiveObjectsCalls, 1, 'S3: 60 秒內相同 finished_at 應命中快取');
      assert.ok(hcRes.disabledInGroups.some((x: { sam: string; expired: boolean }) => x.sam === 'S055555' && x.expired));

      // 新同步批次進來(finished_at 改變)立即失效重載
      store.runs.set('run-inc-new', {
        runId: 'run-inc-new',
        domain: 'gsmc.com.tw',
        computer: 'GSMC-DC1',
        dcDnsHostName: null,
        invocationId: null,
        kind: 'incremental',
        snapshotId: null,
        usnFrom: 100,
        highestCommittedUsn: 120,
        segmentCount: 1,
        totalObjects: 1,
        upsertedCount: 1,
        deletedCount: 0,
        changeCount: 1,
        startedAt: '2026-12-10T03:20:35.000Z',
        finishedAt: '2026-12-10T03:20:36.000Z',
        status: 'ok',
        message: null,
      });
      await app.inject({ method: 'GET', url: '/v1/ad/objects?objectClass=user', headers });
      assert.equal(store.listAllActiveObjectsCalls, 2, 'S3: 新 ad_sync_run.finished_at 應立即使快取失效');

      // 超過 60 秒 TTL 後也應重新載入
      clock += 61_000;
      await app.inject({ method: 'GET', url: '/v1/ad/objects?objectClass=user', headers });
      assert.equal(store.listAllActiveObjectsCalls, 3, 'S3: 超過 60 秒 TTL 應失效重載');
    } finally {
      await app.close();
    }
  });
});
