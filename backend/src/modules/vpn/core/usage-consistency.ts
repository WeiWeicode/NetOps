/**
 * VPN 實際使用 vs 授權(V6)與設定一致性檢查(V7)純函式(AO-6;docs/AD-OBJECT-VPN-PLAN.md §6):
 *   - V6: 以 ClickHouse 原始 TRAFFIC(from_zone = 'sslvpn',最長 30 天)比對 AD VPN 群組授權與 PA VPN 規則:
 *         1. 群組有授權但近 N 天沒用到(多群組規則歸屬到使用者所屬的 AD VPN 群組)
 *         2. 啟用中的 VPN 規則從未命中
 *         3. 依 deny / drop / reset 規則被擋的 VPN 使用者
 *   - V7: 比對 AD 物件、PA 安全規則與 PA Group Mapping 一致性:
 *         1. AD 群組說明欄 IP 與 PA 規則目的不符
 *         2. PA 規則已停用但對應 AD 群組仍有成員
 *         3. AD VPN 群組有成員但無對應 PA 規則(或所有規則皆已停用)
 *         4. PA Group Mapping 與 AD 群組差異(區分未納管網域與真的找不到,並辨識空白 include-list 代表全網域同步)
 */
import type { VpnTrafficUserRuleRow } from '../../../infra/clickhouse/reader.js';
import { decodeAdFlags, type AdObjectRow } from '../../../infra/db/ad-directory.js';
import { hasSuspectedPassword, isAccountExpired, isResignedOu } from '../../ad-directory/core/mask.js';
import {
  extractDescIpHints,
  isVpnPolicyRule,
  parsePolicySourceUser,
  type ResolvedVpnGroup,
} from '../../ad-directory/core/vpn-groups.js';
import type { AdVpnDirectorySnapshot } from '../../ad-directory/service.js';
import {
  expandAddresses,
  indexObjects,
  intIp,
  type GroupMappingEntry,
  type Snapshot as PolicySnapshot,
} from '../../pa-policy/core.js';
import { resolveAdUserForAccount } from './ad-linkage.js';
import { cleanPaText, formatTaipeiIso } from './sanitize.js';

export interface VpnUsageGroupSummary {
  groupGuid: string;
  domain: string;
  name: string;
  sam: string;
  kind: 'base' | 'access';
  paRuleNames: string[];
  targetSummary: string;
  memberCount: number;
  usedMemberCount: number;
  unusedMemberCount: number;
  totalSessions: number;
  totalBytes: number;
  lastUsedAt: string | null;
}

export interface VpnUnusedAuthorizedItem {
  objectGuid: string;
  domain: string;
  account: string;
  displayName: string | null;
  department: string | null;
  ouPath: string;
  disabled: boolean;
  resignedOu: boolean;
  groupGuid: string;
  groupName: string;
  groupKind: 'base' | 'access';
  paRuleNames: string[];
  targetSummary: string;
}

export interface VpnNeverHitRuleItem {
  ruleName: string;
  position: number;
  action: string;
  fromZones: string[];
  toZones: string[];
  destinations: string[];
  sourceUsers: string[];
  linkedGroups: { groupGuid: string; name: string; domain: string; memberCount: number }[];
  schedule: string | null;
  description: string | null;
}

export interface VpnDeniedUserItem {
  objectGuid: string | null;
  domain: string | null;
  account: string;
  accountRaw: string;
  displayName: string | null;
  department: string | null;
  ruleName: string;
  action: string;
  sessions: number;
  bytes: number;
  lastBlockedAt: string;
  vpnGroups: { groupGuid: string; name: string; kind: 'base' | 'access' }[];
}

export interface VpnAccountRuleUsageItem {
  objectGuid: string | null;
  domain: string | null;
  account: string;
  displayName: string | null;
  ruleName: string;
  attributedGroups: { groupGuid: string; name: string }[];
  sessions: number;
  bytes: number;
  lastUsedAt: string;
}

export interface VpnUsageAuditResult {
  days: number;
  from: string;
  to: string;
  policyAvailable: boolean;
  trafficTtlDays: number | null;
  retentionShorterThanDays: boolean;
  retentionNotice: string | null;
  truncated: boolean;
  summary: {
    authorizedGroupsChecked: number;
    unusedAuthorizedCount: number;
    neverHitRulesCount: number;
    deniedEventsCount: number;
    deniedUsersCount: number;
    totalTrafficSessions: number;
  };
  groupUsageSummary: VpnUsageGroupSummary[];
  unusedAuthorizedGroups: VpnUnusedAuthorizedItem[];
  neverHitRules: VpnNeverHitRuleItem[];
  deniedVpnUsers: VpnDeniedUserItem[];
  topAccountRuleUsage: VpnAccountRuleUsageItem[];
}

export interface ConsistencyDescMismatchItem {
  groupGuid: string;
  domain: string;
  name: string;
  sam: string;
  description: string | null;
  descIpHints: string[];
  paRuleNames: string[];
  policyDestinations: string[];
  memberCount: number;
}

export interface ConsistencyDisabledRuleItem {
  ruleName: string;
  position: number;
  action: string;
  destinations: string[];
  groupGuid: string;
  groupName: string;
  groupSam: string;
  domain: string;
  memberCount: number;
  activeRuleCount: number;
}

export interface ConsistencyMembersWithoutRulesItem {
  groupGuid: string;
  domain: string;
  name: string;
  sam: string;
  kind: 'base' | 'access';
  ouPath: string;
  memberCount: number;
  reason: 'no-pa-rule' | 'all-rules-disabled';
  disabledRuleNames: string[];
}

export interface ConsistencyGroupMappingPaOnlyItem {
  mappingName: string;
  entryRaw: string;
  extractedName: string;
  detectedDomain: string | null;
  classification: 'not-found' | 'unmanaged-domain';
}

export interface ConsistencyGroupMappingAdOnlyItem {
  groupGuid: string;
  domain: string;
  name: string;
  sam: string;
  dn: string;
  memberCount: number;
  paRuleNames: string[];
}

export interface ConsistencyGroupMappingSection {
  available: boolean;
  notice: string | null;
  mappings: {
    name: string;
    disabled: boolean;
    userDomain: string | null;
    serverProfile: string | null;
    includeCount: number;
    mode: 'include-list' | 'all-groups';
  }[];
  paOnly: ConsistencyGroupMappingPaOnlyItem[];
  adOnly: ConsistencyGroupMappingAdOnlyItem[];
}

export interface VpnConsistencyCheckResult {
  checkedAt: string;
  policyAvailable: boolean;
  policyFetchedAt: string | null;
  managedDomains: string[];
  summary: {
    descPolicyMismatch: number;
    disabledRuleWithMembers: number;
    membersWithoutRules: number;
    groupMappingPaOnlyNotFound: number;
    groupMappingPaOnlyUnmanaged: number;
    groupMappingAdOnly: number;
    totalAnomalies: number;
  };
  descPolicyMismatch: ConsistencyDescMismatchItem[];
  disabledRuleWithMembers: ConsistencyDisabledRuleItem[];
  membersWithoutRules: ConsistencyMembersWithoutRulesItem[];
  groupMappingDiff: ConsistencyGroupMappingSection;
}

function normalizeTrafficAccount(srcUser: string): string {
  const s = srcUser.trim();
  const slash = s.indexOf('\\');
  if (slash >= 0) return s.slice(slash + 1).trim().toUpperCase();
  const at = s.indexOf('@');
  if (at > 0) return s.slice(0, at).trim().toUpperCase();
  return s.toUpperCase();
}

function isAllowAction(action: string): boolean {
  return action.trim().toLowerCase() === 'allow';
}

function isDenyAction(action: string): boolean {
  const a = action.trim().toLowerCase();
  return a === 'deny' || a === 'drop' || a.startsWith('reset') || a === 'block';
}

function expandRuleDestList(destinations: string[], snap: PolicySnapshot): string[] {
  const objIdx = indexObjects(snap.objects);
  const dstSide = expandAddresses(destinations, objIdx);
  if (dstSide.any) return ['any'];
  const out = [...new Set(dstSide.items.flatMap((it) => (it.values.length ? it.values : [it.name])))];
  if (!out.length && dstSide.ranges.length) {
    for (const [a, b] of dstSide.ranges) {
      out.push(a === b ? intIp(a) : `${intIp(a)}-${intIp(b)}`);
    }
  }
  return out;
}

/** V6: 計算 VPN 實際流量 vs AD 群組授權與 PA 規則使用稽核 */
export function computeVpnUsageAudit(input: {
  ad: AdVpnDirectorySnapshot;
  policySnap: PolicySnapshot | null;
  trafficRows: readonly VpnTrafficUserRuleRow[];
  truncated: boolean;
  days: number;
  from: string;
  to: string;
  trafficTtlDays: number | null;
  nowMs: number;
}): VpnUsageAuditResult {
  const { ad, policySnap, trafficRows, truncated, days, from, to, trafficTtlDays, nowMs } = input;
  const retentionShorterThanDays = trafficTtlDays !== null && trafficTtlDays < days;
  const retentionNotice = retentionShorterThanDays
    ? `ClickHouse 原始流量表目前僅保留 ${trafficTtlDays} 天(少於查詢的 ${days} 天),未使用清單僅能反映近 ${trafficTtlDays} 天內狀況`
    : null;

  const vpnGroupByGuid = new Map<string, ResolvedVpnGroup>(ad.vpnGroups.map((g) => [g.groupGuid.toLowerCase(), g]));

  // 啟用中的 allow VPN PA 規則集合 + 每條規則對應到的 AD VPN 群組清單
  const enabledAllowVpnRulesByName = new Map<string, { name: string; position: number; action: string; fromZones: string[]; toZones: string[]; destinations: string[]; sourceUsers: string[]; schedule: string | null; description: string | null }>();
  if (policySnap) {
    for (const r of policySnap.rules) {
      if (!isVpnPolicyRule(r) || r.disabled || !isAllowAction(r.action)) continue;
      enabledAllowVpnRulesByName.set(r.name.toLowerCase(), {
        name: r.name,
        position: r.position,
        action: r.action,
        fromZones: r.fromZones,
        toZones: r.toZones,
        destinations: expandRuleDestList(r.destinations, policySnap),
        sourceUsers: r.sourceUsers,
        schedule: r.schedule,
        description: r.description,
      });
    }
  }

  // ruleLower -> 所關聯的 AD VPN 群組(且該規則在群組的啟用規則中)
  const groupsByRuleLower = new Map<string, ResolvedVpnGroup[]>();
  const activeAllowRulesByGroupGuid = new Map<string, string[]>();
  for (const vg of ad.vpnGroups) {
    const gGuid = vg.groupGuid.toLowerCase();
    const activeNames: string[] = [];
    for (const pr of vg.paRules) {
      if (pr.disabled) continue;
      const ruleLower = pr.name.toLowerCase();
      // 若有 policySnap,確認該規則為 allow 規則;無 policySnap 時保留原規則
      if (policySnap && !enabledAllowVpnRulesByName.has(ruleLower)) continue;
      activeNames.push(pr.name);
      const arr = groupsByRuleLower.get(ruleLower) ?? [];
      arr.push(vg);
      groupsByRuleLower.set(ruleLower, arr);
    }
    if (activeNames.length) activeAllowRulesByGroupGuid.set(gGuid, activeNames);
  }

  // 累計每條規則的總命中(不論有沒有 src_user),以及 (userGuid, groupGuid) 與 (user, rule) 的使用統計
  const ruleHitCount = new Map<string, number>();
  const groupUserUsage = new Map<string, { sessions: number; bytes: number; lastUsedMs: number }>();
  const groupTotals = new Map<string, { sessions: number; bytes: number; lastUsedMs: number; users: Set<string> }>();
  const accountRuleMap = new Map<
    string,
    {
      objectGuid: string | null;
      domain: string | null;
      account: string;
      displayName: string | null;
      ruleName: string;
      attributedGroups: Map<string, string>;
      sessions: number;
      bytes: number;
      lastUsedMs: number;
    }
  >();
  const deniedMap = new Map<
    string,
    {
      objectGuid: string | null;
      domain: string | null;
      account: string;
      accountRaw: string;
      displayName: string | null;
      department: string | null;
      ruleName: string;
      action: string;
      sessions: number;
      bytes: number;
      lastBlockedMs: number;
      vpnGroups: { groupGuid: string; name: string; kind: 'base' | 'access' }[];
    }
  >();

  let totalTrafficSessions = 0;

  for (const row of trafficRows) {
    const ruleName = cleanPaText(row.rule);
    if (!ruleName) continue;
    const ruleLower = ruleName.toLowerCase();
    const sessions = Math.max(0, row.sessions);
    const bytes = Math.max(0, row.bytes);
    totalTrafficSessions += sessions;

    if (isAllowAction(row.action)) {
      ruleHitCount.set(ruleLower, (ruleHitCount.get(ruleLower) ?? 0) + sessions);
    }

    const rawUser = row.srcUser.trim();
    if (!rawUser) continue;
    const account = normalizeTrafficAccount(rawUser);
    if (!account) continue;

    const { user: adUser } = resolveAdUserForAccount(ad, account, rawUser);
    const uGuid = adUser ? adUser.objectGuid.toLowerCase() : null;
    const userVpnGroups = uGuid ? (ad.vpnGroupsByUserGuid.get(uGuid) ?? []) : [];

    if (isDenyAction(row.action)) {
      const denyKey = `${uGuid ?? account}|${ruleLower}|${row.action.toLowerCase()}`;
      const existing = deniedMap.get(denyKey);
      if (existing) {
        existing.sessions += sessions;
        existing.bytes += bytes;
        if (row.lastSeenMs > existing.lastBlockedMs) existing.lastBlockedMs = row.lastSeenMs;
      } else {
        deniedMap.set(denyKey, {
          objectGuid: adUser?.objectGuid ?? null,
          domain: adUser?.domain ?? null,
          account: adUser?.sam ?? account,
          accountRaw: cleanPaText(rawUser),
          displayName: adUser?.displayName ?? adUser?.name ?? null,
          department: adUser?.department ?? null,
          ruleName,
          action: cleanPaText(row.action),
          sessions,
          bytes,
          lastBlockedMs: row.lastSeenMs,
          vpnGroups: userVpnGroups.map((g) => ({ groupGuid: g.groupGuid, name: g.name, kind: g.kind })),
        });
      }
      continue;
    }

    if (!isAllowAction(row.action)) continue;

    // 多群組規則歸屬到使用者所屬的 AD VPN 群組
    const ruleGroups = groupsByRuleLower.get(ruleLower) ?? [];
    const userGroupGuids = new Set(userVpnGroups.map((g) => g.groupGuid.toLowerCase()));
    const attributed = uGuid ? ruleGroups.filter((g) => userGroupGuids.has(g.groupGuid.toLowerCase())) : [];

    for (const g of attributed) {
      const gGuid = g.groupGuid.toLowerCase();
      const guKey = `${gGuid}|${uGuid}`;
      const curGu = groupUserUsage.get(guKey);
      if (curGu) {
        curGu.sessions += sessions;
        curGu.bytes += bytes;
        if (row.lastSeenMs > curGu.lastUsedMs) curGu.lastUsedMs = row.lastSeenMs;
      } else {
        groupUserUsage.set(guKey, { sessions, bytes, lastUsedMs: row.lastSeenMs });
      }
      const gt = groupTotals.get(gGuid) ?? { sessions: 0, bytes: 0, lastUsedMs: 0, users: new Set<string>() };
      gt.sessions += sessions;
      gt.bytes += bytes;
      if (row.lastSeenMs > gt.lastUsedMs) gt.lastUsedMs = row.lastSeenMs;
      gt.users.add(uGuid!);
      groupTotals.set(gGuid, gt);
    }

    const arKey = `${uGuid ?? account}|${ruleLower}`;
    const existingAr = accountRuleMap.get(arKey);
    if (existingAr) {
      existingAr.sessions += sessions;
      existingAr.bytes += bytes;
      if (row.lastSeenMs > existingAr.lastUsedMs) existingAr.lastUsedMs = row.lastSeenMs;
      for (const g of attributed) existingAr.attributedGroups.set(g.groupGuid, g.name);
    } else {
      const ag = new Map<string, string>();
      for (const g of attributed) ag.set(g.groupGuid, g.name);
      accountRuleMap.set(arKey, {
        objectGuid: adUser?.objectGuid ?? null,
        domain: adUser?.domain ?? null,
        account: adUser?.sam ?? account,
        displayName: adUser?.displayName ?? adUser?.name ?? null,
        ruleName,
        attributedGroups: ag,
        sessions,
        bytes,
        lastUsedMs: row.lastSeenMs,
      });
    }
  }

  // 1. 每個有啟用 allow PA 規則的 VPN 群組:統計已用 vs 未用成員
  const groupUsageSummary: VpnUsageGroupSummary[] = [];
  const unusedAuthorizedGroups: VpnUnusedAuthorizedItem[] = [];

  for (const vg of ad.vpnGroups) {
    const gGuid = vg.groupGuid.toLowerCase();
    const activeRuleNames = activeAllowRulesByGroupGuid.get(gGuid) ?? [];
    if (!activeRuleNames.length) continue;

    const memberGuids = ad.memberGuidsByVpnGroup.get(vg.groupGuid) ?? new Set<string>();
    const gt = groupTotals.get(gGuid);
    let memberCount = 0;
    let usedMemberCount = 0;

    for (const uGuid of memberGuids) {
      const u = ad.usersByGuid.get(uGuid);
      if (!u || !u.sam) continue;
      memberCount++;
      const usage = groupUserUsage.get(`${gGuid}|${uGuid}`);
      if (usage && usage.sessions > 0) {
        usedMemberCount++;
      } else {
        const flags = decodeAdFlags(u.flags);
        unusedAuthorizedGroups.push({
          objectGuid: u.objectGuid,
          domain: u.domain,
          account: u.sam,
          displayName: u.displayName ?? u.name ?? null,
          department: u.department ?? null,
          ouPath: u.ouPath,
          disabled: flags.disabled || isAccountExpired(u.accountExpiresAt, nowMs),
          resignedOu: isResignedOu(u.ouPath, ad.settings.resignedOus),
          groupGuid: vg.groupGuid,
          groupName: vg.name,
          groupKind: vg.kind,
          paRuleNames: activeRuleNames,
          targetSummary: vg.targetSummary,
        });
      }
    }

    groupUsageSummary.push({
      groupGuid: vg.groupGuid,
      domain: vg.domain,
      name: vg.name,
      sam: vg.sam,
      kind: vg.kind,
      paRuleNames: activeRuleNames,
      targetSummary: vg.targetSummary,
      memberCount,
      usedMemberCount,
      unusedMemberCount: memberCount - usedMemberCount,
      totalSessions: gt?.sessions ?? 0,
      totalBytes: gt?.bytes ?? 0,
      lastUsedAt: gt && gt.lastUsedMs > 0 ? formatTaipeiIso(gt.lastUsedMs) : null,
    });
  }

  groupUsageSummary.sort((a, b) => b.unusedMemberCount - a.unusedMemberCount || a.name.localeCompare(b.name));
  unusedAuthorizedGroups.sort(
    (a, b) =>
      Number(b.disabled || b.resignedOu) - Number(a.disabled || a.resignedOu) ||
      a.groupName.localeCompare(b.groupName) ||
      a.account.localeCompare(b.account),
  );

  // 2. 啟用中的 VPN allow 規則從未命中
  const neverHitRules: VpnNeverHitRuleItem[] = [];
  for (const [ruleLower, r] of enabledAllowVpnRulesByName) {
    if ((ruleHitCount.get(ruleLower) ?? 0) > 0) continue;
    const linked = (groupsByRuleLower.get(ruleLower) ?? []).map((vg) => ({
      groupGuid: vg.groupGuid,
      name: vg.name,
      domain: vg.domain,
      memberCount: (ad.memberGuidsByVpnGroup.get(vg.groupGuid) ?? new Set()).size,
    }));
    neverHitRules.push({
      ruleName: r.name,
      position: r.position,
      action: r.action,
      fromZones: r.fromZones,
      toZones: r.toZones,
      destinations: r.destinations,
      sourceUsers: r.sourceUsers,
      linkedGroups: linked,
      schedule: r.schedule,
      description: r.description,
    });
  }
  neverHitRules.sort((a, b) => a.position - b.position);

  // 3. 依 deny 規則被擋的 VPN 使用者
  const deniedVpnUsers: VpnDeniedUserItem[] = [...deniedMap.values()]
    .map((d) => ({
      objectGuid: d.objectGuid,
      domain: d.domain,
      account: d.account,
      accountRaw: d.accountRaw,
      displayName: d.displayName,
      department: d.department,
      ruleName: d.ruleName,
      action: d.action,
      sessions: d.sessions,
      bytes: d.bytes,
      lastBlockedAt: formatTaipeiIso(d.lastBlockedMs),
      vpnGroups: d.vpnGroups,
    }))
    .sort((a, b) => b.sessions - a.sessions || b.lastBlockedAt.localeCompare(a.lastBlockedAt));

  const deniedUsersSet = new Set(deniedVpnUsers.map((d) => (d.objectGuid ?? d.account).toLowerCase()));
  const deniedEventsCount = deniedVpnUsers.reduce((acc, d) => acc + d.sessions, 0);

  // 4. 活躍帳號 × 規則前 200 筆(提供對照檢視)
  const topAccountRuleUsage: VpnAccountRuleUsageItem[] = [...accountRuleMap.values()]
    .sort((a, b) => b.sessions - a.sessions || b.lastUsedMs - a.lastUsedMs)
    .slice(0, 200)
    .map((x) => ({
      objectGuid: x.objectGuid,
      domain: x.domain,
      account: x.account,
      displayName: x.displayName,
      ruleName: x.ruleName,
      attributedGroups: [...x.attributedGroups.entries()].map(([groupGuid, name]) => ({ groupGuid, name })),
      sessions: x.sessions,
      bytes: x.bytes,
      lastUsedAt: formatTaipeiIso(x.lastUsedMs),
    }));

  // 消除未使用變數警告(保留語意備查)
  void vpnGroupByGuid;

  return {
    days,
    from,
    to,
    policyAvailable: policySnap !== null,
    trafficTtlDays,
    retentionShorterThanDays,
    retentionNotice,
    truncated,
    summary: {
      authorizedGroupsChecked: groupUsageSummary.length,
      unusedAuthorizedCount: unusedAuthorizedGroups.length,
      neverHitRulesCount: neverHitRules.length,
      deniedEventsCount,
      deniedUsersCount: deniedUsersSet.size,
      totalTrafficSessions,
    },
    groupUsageSummary,
    unusedAuthorizedGroups,
    neverHitRules,
    deniedVpnUsers,
    topAccountRuleUsage,
  };
}

/** 從 DN 字串抽取網域(例 "cn=vpn-erp,ou=vpn,dc=gsmc,dc=com,dc=tw" → "gsmc.com.tw") */
function extractDomainFromDn(dn: string): string | null {
  const parts: string[] = [];
  const re = /(?:^|,)\s*dc=([^,]+)/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(dn)) !== null) {
    const v = m[1]!.trim().toLowerCase();
    if (v) parts.push(v);
  }
  return parts.length ? parts.join('.') : null;
}

/** 從 DN 字串抽取 CN 名稱(例 "cn=vpn-erp,ou=vpn,dc=gsmc,dc=com,dc=tw" → "vpn-erp") */
function extractCnFromDn(dn: string): string | null {
  const m = /(?:^|,)\s*cn=([^,]+)/i.exec(dn);
  return m ? m[1]!.trim() : null;
}

/** 解析 PA Group Mapping 的 include-list 項目對應到 AD 群組 */
function matchGroupMappingEntry(
  rawEntry: string,
  mapping: GroupMappingEntry,
  ctx: {
    byDn: ReadonlyMap<string, AdObjectRow>;
    byDomainSam: ReadonlyMap<string, AdObjectRow>;
    byDomainName: ReadonlyMap<string, AdObjectRow>;
    bySamAll: ReadonlyMap<string, AdObjectRow[]>;
    netbiosMap: Readonly<Record<string, string>>;
  },
): { group: AdObjectRow | null; extractedName: string; detectedDomain: string | null } {
  const s = rawEntry.trim();
  const sLower = s.toLowerCase();

  // 1. 完整 DN 比對(PA group-include-list 最常見格式)
  const dnHit = ctx.byDn.get(sLower);
  if (dnHit) {
    return { group: dnHit, extractedName: dnHit.name ?? dnHit.sam ?? s, detectedDomain: dnHit.domain };
  }

  const dnDomain = extractDomainFromDn(s);
  const cn = extractCnFromDn(s);
  if (cn) {
    const cnUpper = cn.toUpperCase();
    if (dnDomain) {
      const hit = ctx.byDomainSam.get(`${dnDomain}|${cnUpper}`) ?? ctx.byDomainName.get(`${dnDomain}|${cnUpper}`) ?? null;
      return { group: hit, extractedName: cn, detectedDomain: dnDomain };
    }
    const mappingDomain = mapping.userDomain
      ? (ctx.netbiosMap[mapping.userDomain.trim().toLowerCase()] ?? mapping.userDomain.trim().toLowerCase())
      : null;
    if (mappingDomain) {
      const hit =
        ctx.byDomainSam.get(`${mappingDomain}|${cnUpper}`) ?? ctx.byDomainName.get(`${mappingDomain}|${cnUpper}`) ?? null;
      return { group: hit, extractedName: cn, detectedDomain: mappingDomain };
    }
    const candidates = ctx.bySamAll.get(cnUpper) ?? [];
    return { group: candidates.length === 1 ? candidates[0]! : null, extractedName: cn, detectedDomain: null };
  }

  // 2. DOMAIN\group 或純群組名格式
  const parsed = parsePolicySourceUser(s, ctx.netbiosMap);
  const mappingDomain = mapping.userDomain
    ? (ctx.netbiosMap[mapping.userDomain.trim().toLowerCase()] ?? mapping.userDomain.trim().toLowerCase())
    : null;
  const targetDomain = parsed?.domain ?? (parsed?.netbios ? parsed.netbios : mappingDomain);
  const sam = parsed?.sam ?? s.toUpperCase();
  if (targetDomain) {
    const hit =
      ctx.byDomainSam.get(`${targetDomain.toLowerCase()}|${sam}`) ??
      ctx.byDomainName.get(`${targetDomain.toLowerCase()}|${sam}`) ??
      null;
    return { group: hit, extractedName: sam, detectedDomain: targetDomain.toLowerCase() };
  }
  const candidates = ctx.bySamAll.get(sam) ?? [];
  return { group: candidates.length === 1 ? candidates[0]! : null, extractedName: sam, detectedDomain: null };
}

/** V7: VPN 設定一致性檢查(AD 說明 vs PA 目的、停用規則仍有成員、有成員無規則、PA Group Mapping 差異) */
export function computeVpnConsistencyCheck(input: {
  ad: AdVpnDirectorySnapshot;
  policySnap: PolicySnapshot | null;
  nowMs: number;
}): VpnConsistencyCheckResult {
  const { ad, policySnap, nowMs } = input;
  const managedDomains = ad.managedDomains.map((d) => d.toLowerCase());
  const managedSet = new Set(managedDomains);
  const adObjByGuid = new Map(ad.objects.map((o) => [o.objectGuid.toLowerCase(), o]));

  // 1. AD 說明欄 IP 與 PA 規則目的不符
  const descPolicyMismatch: ConsistencyDescMismatchItem[] = [];
  for (const vg of ad.vpnGroups) {
    if (vg.descMatchesPolicy !== false) continue;
    const rawObj = adObjByGuid.get(vg.groupGuid.toLowerCase());
    const rawDesc = rawObj?.description ?? null;
    const descIpHints = rawDesc && !hasSuspectedPassword(rawDesc) ? extractDescIpHints(rawDesc) : [];
    const activeRules = vg.paRules.filter((r) => !r.disabled);
    const policyDestinations = [...new Set(activeRules.flatMap((r) => r.destinations))];
    descPolicyMismatch.push({
      groupGuid: vg.groupGuid,
      domain: vg.domain,
      name: vg.name,
      sam: vg.sam,
      description: vg.description,
      descIpHints,
      paRuleNames: activeRules.map((r) => r.name),
      policyDestinations,
      memberCount: (ad.memberGuidsByVpnGroup.get(vg.groupGuid) ?? new Set()).size,
    });
  }
  descPolicyMismatch.sort((a, b) => b.memberCount - a.memberCount || a.name.localeCompare(b.name));

  // 2. PA 規則已停用但對應 AD 群組仍有成員
  const disabledRuleWithMembers: ConsistencyDisabledRuleItem[] = [];
  if (policySnap) {
    const groups = ad.objects.filter((o) => o.objectClass === 'group' && o.deletedAt === null);
    const byDomainSam = new Map<string, AdObjectRow>();
    const bySam = new Map<string, AdObjectRow[]>();
    for (const g of groups) {
      const sam = (g.sam ?? g.name ?? '').toUpperCase();
      if (!sam) continue;
      byDomainSam.set(`${g.domain.toLowerCase()}|${sam}`, g);
      const arr = bySam.get(sam) ?? [];
      arr.push(g);
      bySam.set(sam, arr);
    }
    const vpnGroupByGuid = new Map(ad.vpnGroups.map((vg) => [vg.groupGuid.toLowerCase(), vg]));

    for (const r of policySnap.rules) {
      if (!r.disabled || !isVpnPolicyRule(r)) continue;
      const matchedGuids = new Set<string>();
      for (const su of r.sourceUsers) {
        const parsed = parsePolicySourceUser(su, ad.settings.netbiosMap);
        if (!parsed) continue;
        if (parsed.domain) {
          const hit = byDomainSam.get(`${parsed.domain}|${parsed.sam}`);
          if (hit) matchedGuids.add(hit.objectGuid.toLowerCase());
        } else if (!parsed.netbios) {
          for (const hit of bySam.get(parsed.sam) ?? []) matchedGuids.add(hit.objectGuid.toLowerCase());
        }
      }
      if (!matchedGuids.size) continue;
      const destinations = expandRuleDestList(r.destinations, policySnap);
      for (const gGuid of matchedGuids) {
        const vg = vpnGroupByGuid.get(gGuid);
        const obj = adObjByGuid.get(gGuid);
        if (!obj) continue;
        const memberCount = vg
          ? (ad.memberGuidsByVpnGroup.get(vg.groupGuid) ?? new Set()).size
          : ad.graph.effectiveMembers(gGuid).size;
        if (memberCount <= 0) continue;
        const activeRuleCount = vg ? vg.paRules.filter((pr) => !pr.disabled).length : 0;
        disabledRuleWithMembers.push({
          ruleName: r.name,
          position: r.position,
          action: r.action,
          destinations,
          groupGuid: obj.objectGuid,
          groupName: obj.name ?? obj.sam ?? obj.objectGuid,
          groupSam: obj.sam ?? obj.name ?? '',
          domain: obj.domain,
          memberCount,
          activeRuleCount,
        });
      }
    }
  }
  disabledRuleWithMembers.sort((a, b) => a.activeRuleCount - b.activeRuleCount || b.memberCount - a.memberCount || a.position - b.position);

  // 3. AD VPN 群組有成員但無對應 PA 規則(或全部規則已停用)
  const membersWithoutRules: ConsistencyMembersWithoutRulesItem[] = [];
  if (policySnap) {
    for (const vg of ad.vpnGroups) {
      const memberCount = (ad.memberGuidsByVpnGroup.get(vg.groupGuid) ?? new Set()).size;
      if (memberCount <= 0) continue;
      const activeRules = vg.paRules.filter((r) => !r.disabled);
      if (activeRules.length > 0) continue;
      const disabledRuleNames = vg.paRules.filter((r) => r.disabled).map((r) => r.name);
      membersWithoutRules.push({
        groupGuid: vg.groupGuid,
        domain: vg.domain,
        name: vg.name,
        sam: vg.sam,
        kind: vg.kind,
        ouPath: vg.ouPath,
        memberCount,
        reason: vg.paRules.length === 0 ? 'no-pa-rule' : 'all-rules-disabled',
        disabledRuleNames,
      });
    }
  }
  membersWithoutRules.sort((a, b) => b.memberCount - a.memberCount || a.name.localeCompare(b.name));

  // 4. PA Group Mapping 與 AD 差異
  let groupMappingDiff: ConsistencyGroupMappingSection;
  if (!policySnap) {
    groupMappingDiff = {
      available: false,
      notice: '尚未取得 PA 安全原則快照,無法比對 PA Group Mapping',
      mappings: [],
      paOnly: [],
      adOnly: [],
    };
  } else if (policySnap.groupMappings === undefined) {
    groupMappingDiff = {
      available: false,
      notice: '目前 PA 快照尚未包含 Group Mapping 資料(待 pa-collector 升級並完成下一輪收集後自動顯示)',
      mappings: [],
      paOnly: [],
      adOnly: [],
    };
  } else {
    const allGroups = ad.objects.filter((o) => o.objectClass === 'group' && o.deletedAt === null);
    const byDn = new Map<string, AdObjectRow>();
    const byDomainSam = new Map<string, AdObjectRow>();
    const byDomainName = new Map<string, AdObjectRow>();
    const bySamAll = new Map<string, AdObjectRow[]>();
    for (const g of allGroups) {
      if (g.dn) byDn.set(g.dn.trim().toLowerCase(), g);
      const sam = (g.sam ?? '').toUpperCase();
      const name = (g.name ?? '').toUpperCase();
      if (sam) {
        byDomainSam.set(`${g.domain.toLowerCase()}|${sam}`, g);
        const arr = bySamAll.get(sam) ?? [];
        arr.push(g);
        bySamAll.set(sam, arr);
      }
      if (name) byDomainName.set(`${g.domain.toLowerCase()}|${name}`, g);
    }

    const enabledMappings = policySnap.groupMappings.filter((m) => !m.disabled);
    const mappingsSummary = policySnap.groupMappings.map((m) => ({
      name: m.name,
      disabled: m.disabled,
      userDomain: m.userDomain,
      serverProfile: m.serverProfile,
      includeCount: m.includeGroups.length,
      mode: (m.includeGroups.length > 0 ? 'include-list' : 'all-groups') as 'include-list' | 'all-groups',
    }));

    const matchedAdGuids = new Set<string>();
    const paOnly: ConsistencyGroupMappingPaOnlyItem[] = [];
    // 記錄哪些網域存在「全網域同步(include-list 空白)」的啟用 mapping,避免誤報 adOnly
    const allGroupsDomains = new Set<string>();
    let hasGlobalAllGroupsMapping = false;

    for (const m of enabledMappings) {
      const mDomain = m.userDomain
        ? (ad.settings.netbiosMap[m.userDomain.trim().toLowerCase()] ?? m.userDomain.trim().toLowerCase())
        : null;
      if (m.includeGroups.length === 0) {
        if (mDomain) allGroupsDomains.add(mDomain);
        else hasGlobalAllGroupsMapping = true;
        continue;
      }
      for (const entryRaw of m.includeGroups) {
        const res = matchGroupMappingEntry(entryRaw, m, {
          byDn,
          byDomainSam,
          byDomainName,
          bySamAll,
          netbiosMap: ad.settings.netbiosMap,
        });
        if (res.group) {
          matchedAdGuids.add(res.group.objectGuid.toLowerCase());
        } else {
          const isUnmanaged = res.detectedDomain !== null && !managedSet.has(res.detectedDomain.toLowerCase());
          paOnly.push({
            mappingName: m.name,
            entryRaw,
            extractedName: res.extractedName,
            detectedDomain: res.detectedDomain,
            classification: isUnmanaged ? 'unmanaged-domain' : 'not-found',
          });
        }
      }
    }

    const adOnly: ConsistencyGroupMappingAdOnlyItem[] = [];
    // 若有啟用中的 mapping 且該網域採用 include-list 模式,檢查 AD VPN 群組是否漏列
    if (enabledMappings.length > 0 && !hasGlobalAllGroupsMapping) {
      for (const vg of ad.vpnGroups) {
        if (allGroupsDomains.has(vg.domain.toLowerCase())) continue;
        if (matchedAdGuids.has(vg.groupGuid.toLowerCase())) continue;
        const memberCount = (ad.memberGuidsByVpnGroup.get(vg.groupGuid) ?? new Set()).size;
        if (memberCount <= 0 && vg.paRuleNames.length === 0) continue;
        adOnly.push({
          groupGuid: vg.groupGuid,
          domain: vg.domain,
          name: vg.name,
          sam: vg.sam,
          dn: vg.dn,
          memberCount,
          paRuleNames: vg.paRuleNames,
        });
      }
    }

    paOnly.sort((a, b) => a.classification.localeCompare(b.classification) || a.extractedName.localeCompare(b.extractedName));
    adOnly.sort((a, b) => b.memberCount - a.memberCount || a.name.localeCompare(b.name));

    const notice =
      enabledMappings.length === 0
        ? 'PA-560 目前沒有啟用中的 Group Mapping 設定'
        : hasGlobalAllGroupsMapping || allGroupsDomains.size > 0
          ? '部分 PA Group Mapping 未設 Include List(代表同步該網域全部群組),對應網域不列「AD 有但 PA 漏列」項目'
          : null;

    groupMappingDiff = {
      available: true,
      notice,
      mappings: mappingsSummary,
      paOnly,
      adOnly,
    };
  }

  const gmNotFound = groupMappingDiff.paOnly.filter((x) => x.classification === 'not-found').length;
  const gmUnmanaged = groupMappingDiff.paOnly.filter((x) => x.classification === 'unmanaged-domain').length;
  const totalAnomalies =
    descPolicyMismatch.length +
    disabledRuleWithMembers.length +
    membersWithoutRules.length +
    gmNotFound +
    groupMappingDiff.adOnly.length;

  return {
    checkedAt: formatTaipeiIso(nowMs),
    policyAvailable: policySnap !== null,
    policyFetchedAt: policySnap?.fetchedAt ?? null,
    managedDomains: ad.managedDomains,
    summary: {
      descPolicyMismatch: descPolicyMismatch.length,
      disabledRuleWithMembers: disabledRuleWithMembers.length,
      membersWithoutRules: membersWithoutRules.length,
      groupMappingPaOnlyNotFound: gmNotFound,
      groupMappingPaOnlyUnmanaged: gmUnmanaged,
      groupMappingAdOnly: groupMappingDiff.adOnly.length,
      totalAnomalies,
    },
    descPolicyMismatch,
    disabledRuleWithMembers,
    membersWithoutRules,
    groupMappingDiff,
  };
}
