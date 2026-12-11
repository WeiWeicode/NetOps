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
  it('Q17: hasSuspectedPassword 與 maskDescription / maskAttributeDiff 正確偵測與遮罩', () => {
    assert.equal(hasSuspectedPassword('密碼:Abc12345'), true);
    assert.equal(hasSuspectedPassword('init pwd 9999'), true);
    assert.equal(hasSuspectedPassword('pw:secret!'), true);
    assert.equal(hasSuspectedPassword('VPN for GSMC to BPM(130.190)'), false);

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

  it('離職 OU 與高權限 VPN 群組萬用字元比對', () => {
    assert.equal(isResignedOu('離職員工/2026', ['離職員工', '離職']), true);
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
      assert.equal(doc.paths['/v1/ad/directory-warnings/ack'].post['x-permission'], 'netops.ad-object.write');

      // 2. directory-status 顯示 deleteWarningPending = true,ack 後清除
      const st1 = (await app.inject({ method: 'GET', url: '/v1/ad/directory-status', headers })).json();
      assert.equal(st1.domains[0].deleteWarningPending, true);

      const ackRes = await app.inject({ method: 'POST', url: '/v1/ad/directory-warnings/ack', headers, payload: {} });
      assert.equal(ackRes.statusCode, 200);
      assert.equal(ackRes.json().baselineTotalObjects, 11);

      const st2 = (await app.inject({ method: 'GET', url: '/v1/ad/directory-status', headers })).json();
      assert.equal(st2.domains[0].deleteWarningPending, false);
      const ackAgain = await app.inject({ method: 'POST', url: '/v1/ad/directory-warnings/ack', headers, payload: {} });
      assert.equal(ackAgain.statusCode, 409);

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
});
