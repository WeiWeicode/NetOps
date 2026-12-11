/**
 * VPN 實際使用 vs 授權(V6)與設定一致性檢查(V7)純函式(AO-6;docs/AD-OBJECT-VPN-PLAN.md §6):
 *   - V6: 以 ClickHouse 原始 TRAFFIC(from_zone = 'sslvpn',最長 30 天)比對 AD VPN 群組授權與 PA VPN 規則:
 *         1. 群組有授權但近 N 天沒用到(多群組規則歸屬到使用者所屬的 AD VPN 群組;使用者維度截斷時不輸出以避免誤報)
 *         2. 啟用中的 VPN 規則從未命中(以獨立依 rule 分組的 ruleHits 為準,不受使用者維度截斷影響)
 *         3. 依 deny / drop / reset 規則被擋的 VPN 使用者
 *         (計數欄位 logCount 為 ClickHouse pa_traffic_logs 原始 log 筆數)
 *   - V7: 比對 AD 物件、PA 安全規則與 PA Group Mapping 一致性:
 *         1. AD 群組說明欄 IP 與 PA 規則目的不符
 *         2. PA 規則已停用但對應 AD 群組仍有成員
 *         3. AD VPN 群組有成員但無對應 PA 規則(或所有規則皆已停用)
 *         4. PA Group Mapping 與 AD 群組差異(區分未納管網域、NetBIOS 未對應與真的找不到,並辨識空白 include-list 代表全網域同步)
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
  /** M2: 使用者維度被截斷時為 null(無法判定是否未使用,避免誤報) */
  unusedMemberCount: number | null;
  /** ClickHouse pa_traffic_logs 原始 log 筆數 */
  totalLogCount: number;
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
  /** ClickHouse pa_traffic_logs 原始 log 筆數 */
  logCount: number;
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
  /** ClickHouse pa_traffic_logs 原始 log 筆數 */
  logCount: number;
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
  /** M2: 使用者維度被截斷時為 true,此時不輸出 unusedAuthorizedGroups 以避免誤報 */
  unusedAuthorizedIncomplete: boolean;
  truncatedNotice: string | null;
  summary: {
    authorizedGroupsChecked: number;
    /** M2: truncated=true 時為 null(清單不完整,不輸出誤導數字) */
    unusedAuthorizedCount: number | null;
    neverHitRulesCount: number;
    deniedLogCount: number;
    deniedUsersCount: number;
    totalTrafficLogCount: number;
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
  /** M1: pa-collector 讀取 group-mapping 失敗時的錯誤類別(不影響規則與物件快照) */
  error: string | null;
  notice: string | null;
  /** S2: PA Group Mapping 中未登記在 NETOPS_AD_NETBIOS_MAP 的 NetBIOS 網域名稱(不直接與 DNS 網域比對) */
  unmappedDomains: string[];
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
  /** M2: 獨立依 rule 分組查詢的各 allow 規則總命中 log 數(不受使用者維度上限截斷影響) */
  ruleHits?: Readonly<Record<string, number>>;
  truncated: boolean;
  days: number;
  from: string;
  to: string;
  trafficTtlDays: number | null;
  nowMs: number;
}): VpnUsageAuditResult {
  const { ad, policySnap, trafficRows, ruleHits, truncated, days, from, to, trafficTtlDays, nowMs } = input;
  const retentionShorterThanDays = trafficTtlDays !== null && trafficTtlDays < days;
  const retentionNotice = retentionShorterThanDays
    ? `ClickHouse 原始流量表目前僅保留 ${trafficTtlDays} 天(少於查詢的 ${days} 天),未使用清單僅能反映近 ${trafficTtlDays} 天內狀況`
    : null;
  const truncatedNotice = truncated
    ? '使用者流量組合資料量超過查詢上限（50,000 筆），「有授權但未使用」清單不完整且已略過輸出以避免誤報，請縮小查詢天數後重試；「規則從未命中」改以獨立規則統計不受影響。'
    : null;

  // 啟用中的 allow VPN PA 規則集合 + 每條規則對應到的 AD VPN 群組清單
  const enabledAllowVpnRulesByName = new Map<
    string,
    {
      name: string;
      position: number;
      action: string;
      fromZones: string[];
      toZones: string[];
      destinations: string[];
      sourceUsers: string[];
      schedule: string | null;
      description: string | null;
    }
  >();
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
      if (policySnap && !enabledAllowVpnRulesByName.has(ruleLower)) continue;
      activeNames.push(pr.name);
      const arr = groupsByRuleLower.get(ruleLower) ?? [];
      arr.push(vg);
      groupsByRuleLower.set(ruleLower, arr);
    }
    if (activeNames.length) activeAllowRulesByGroupGuid.set(gGuid, activeNames);
  }

  // M2: 規則命中數優先採獨立依 rule 分組查詢的 ruleHits(不受使用者維度 LIMIT 截斷影響)
  const ruleHitCount = new Map<string, number>();
  const useDedicatedRuleHits = ruleHits !== undefined;
  if (useDedicatedRuleHits) {
    for (const [rName, count] of Object.entries(ruleHits)) {
      const key = cleanPaText(rName).toLowerCase();
      if (key && count > 0) ruleHitCount.set(key, (ruleHitCount.get(key) ?? 0) + count);
    }
  }

  const groupUserUsage = new Map<string, { logCount: number; bytes: number; lastUsedMs: number }>();
  const groupTotals = new Map<string, { logCount: number; bytes: number; lastUsedMs: number; users: Set<string> }>();
  const accountRuleMap = new Map<
    string,
    {
      objectGuid: string | null;
      domain: string | null;
      account: string;
      displayName: string | null;
      ruleName: string;
      attributedGroups: Map<string, string>;
      logCount: number;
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
      logCount: number;
      bytes: number;
      lastBlockedMs: number;
      vpnGroups: { groupGuid: string; name: string; kind: 'base' | 'access' }[];
    }
  >();

  let totalTrafficLogCount = 0;

  for (const row of trafficRows) {
    const ruleName = cleanPaText(row.rule);
    if (!ruleName) continue;
    const ruleLower = ruleName.toLowerCase();
    const logCount = Math.max(0, row.logCount);
    const bytes = Math.max(0, row.bytes);
    totalTrafficLogCount += logCount;

    if (!useDedicatedRuleHits && isAllowAction(row.action)) {
      ruleHitCount.set(ruleLower, (ruleHitCount.get(ruleLower) ?? 0) + logCount);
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
        existing.logCount += logCount;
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
          logCount,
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
        curGu.logCount += logCount;
        curGu.bytes += bytes;
        if (row.lastSeenMs > curGu.lastUsedMs) curGu.lastUsedMs = row.lastSeenMs;
      } else {
        groupUserUsage.set(guKey, { logCount, bytes, lastUsedMs: row.lastSeenMs });
      }
      const gt = groupTotals.get(gGuid) ?? { logCount: 0, bytes: 0, lastUsedMs: 0, users: new Set<string>() };
      gt.logCount += logCount;
      gt.bytes += bytes;
      if (row.lastSeenMs > gt.lastUsedMs) gt.lastUsedMs = row.lastSeenMs;
      gt.users.add(uGuid!);
      groupTotals.set(gGuid, gt);
    }

    const arKey = `${uGuid ?? account}|${ruleLower}`;
    const existingAr = accountRuleMap.get(arKey);
    if (existingAr) {
      existingAr.logCount += logCount;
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
        logCount,
        bytes,
        lastUsedMs: row.lastSeenMs,
      });
    }
  }

  // 1. 每個有啟用 allow PA 規則的 VPN 群組:統計已用 vs 未用成員(M2: truncated 時不輸出未使用清單,避免誤報)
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
      if (usage && usage.logCount > 0) {
        usedMemberCount++;
      } else if (!truncated) {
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
      unusedMemberCount: truncated ? null : memberCount - usedMemberCount,
      totalLogCount: gt?.logCount ?? 0,
      totalBytes: gt?.bytes ?? 0,
      lastUsedAt: gt && gt.lastUsedMs > 0 ? formatTaipeiIso(gt.lastUsedMs) : null,
    });
  }

  groupUsageSummary.sort((a, b) => (b.unusedMemberCount ?? -1) - (a.unusedMemberCount ?? -1) || a.name.localeCompare(b.name));
  unusedAuthorizedGroups.sort(
    (a, b) =>
      Number(b.disabled || b.resignedOu) - Number(a.disabled || a.resignedOu) ||
      a.groupName.localeCompare(b.groupName) ||
      a.account.localeCompare(b.account),
  );

  // 2. 啟用中的 VPN allow 規則從未命中(以獨立 ruleHits 為準,不受使用者維度截斷影響)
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
      logCount: d.logCount,
      bytes: d.bytes,
      lastBlockedAt: formatTaipeiIso(d.lastBlockedMs),
      vpnGroups: d.vpnGroups,
    }))
    .sort((a, b) => b.logCount - a.logCount || b.lastBlockedAt.localeCompare(a.lastBlockedAt));

  const deniedUsersSet = new Set(deniedVpnUsers.map((d) => (d.objectGuid ?? d.account).toLowerCase()));
  const deniedLogCount = deniedVpnUsers.reduce((acc, d) => acc + d.logCount, 0);

  // 4. 活躍帳號 × 規則前 200 筆(提供對照檢視)
  const topAccountRuleUsage: VpnAccountRuleUsageItem[] = [...accountRuleMap.values()]
    .sort((a, b) => b.logCount - a.logCount || b.lastUsedMs - a.lastUsedMs)
    .slice(0, 200)
    .map((x) => ({
      objectGuid: x.objectGuid,
      domain: x.domain,
      account: x.account,
      displayName: x.displayName,
      ruleName: x.ruleName,
      attributedGroups: [...x.attributedGroups.entries()].map(([groupGuid, name]) => ({ groupGuid, name })),
      logCount: x.logCount,
      bytes: x.bytes,
      lastUsedAt: formatTaipeiIso(x.lastUsedMs),
    }));

  return {
    days,
    from,
    to,
    policyAvailable: policySnap !== null,
    trafficTtlDays,
    retentionShorterThanDays,
    retentionNotice,
    truncated,
    unusedAuthorizedIncomplete: truncated,
    truncatedNotice,
    summary: {
      authorizedGroupsChecked: groupUsageSummary.length,
      unusedAuthorizedCount: truncated ? null : unusedAuthorizedGroups.length,
      neverHitRulesCount: neverHitRules.length,
      deniedLogCount,
      deniedUsersCount: deniedUsersSet.size,
      totalTrafficLogCount,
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

/** S2: 將 PA Group Mapping 的 NetBIOS / DNS 網域轉為 DNS 網域;若為無點號且不在 netbiosMap 的 NetBIOS 名,標示 unmappedNetbios 不拿來跟 DNS 網域硬比 */
function resolveMappingDomain(
  rawDomain: string | null | undefined,
  netbiosMap: Readonly<Record<string, string>>,
  managedSet: ReadonlySet<string>,
): { dnsDomain: string | null; unmappedNetbios: string | null } {
  const trimmed = rawDomain?.trim();
  if (!trimmed) return { dnsDomain: null, unmappedNetbios: null };
  const lower = trimmed.toLowerCase();
  if (netbiosMap[lower]) return { dnsDomain: netbiosMap[lower]!.toLowerCase(), unmappedNetbios: null };
  if (managedSet.has(lower) || lower.includes('.')) return { dnsDomain: lower, unmappedNetbios: null };
  return { dnsDomain: null, unmappedNetbios: trimmed };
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
    managedSet: ReadonlySet<string>;
  },
): { group: AdObjectRow | null; extractedName: string; detectedDomain: string | null; unmappedNetbios: string | null } {
  const s = rawEntry.trim();
  const sLower = s.toLowerCase();

  // 1. 完整 DN 比對(PA group-include-list 最常見格式)
  const dnHit = ctx.byDn.get(sLower);
  if (dnHit) {
    return { group: dnHit, extractedName: dnHit.name ?? dnHit.sam ?? s, detectedDomain: dnHit.domain, unmappedNetbios: null };
  }

  const mappingDom = resolveMappingDomain(mapping.userDomain, ctx.netbiosMap, ctx.managedSet);

  const dnDomain = extractDomainFromDn(s);
  const cn = extractCnFromDn(s);
  if (cn) {
    const cnUpper = cn.toUpperCase();
    if (dnDomain) {
      const hit = ctx.byDomainSam.get(`${dnDomain}|${cnUpper}`) ?? ctx.byDomainName.get(`${dnDomain}|${cnUpper}`) ?? null;
      return { group: hit, extractedName: cn, detectedDomain: dnDomain, unmappedNetbios: null };
    }
    if (mappingDom.unmappedNetbios) {
      return { group: null, extractedName: cn, detectedDomain: null, unmappedNetbios: mappingDom.unmappedNetbios };
    }
    if (mappingDom.dnsDomain) {
      const hit =
        ctx.byDomainSam.get(`${mappingDom.dnsDomain}|${cnUpper}`) ?? ctx.byDomainName.get(`${mappingDom.dnsDomain}|${cnUpper}`) ?? null;
      return { group: hit, extractedName: cn, detectedDomain: mappingDom.dnsDomain, unmappedNetbios: null };
    }
    const candidates = ctx.bySamAll.get(cnUpper) ?? [];
    return { group: candidates.length === 1 ? candidates[0]! : null, extractedName: cn, detectedDomain: null, unmappedNetbios: null };
  }

  // 2. DOMAIN\group 或純群組名格式
  const parsed = parsePolicySourceUser(s, ctx.netbiosMap);
  const sam = parsed?.sam ?? s.toUpperCase();
  if (parsed?.domain) {
    const hit =
      ctx.byDomainSam.get(`${parsed.domain.toLowerCase()}|${sam}`) ??
      ctx.byDomainName.get(`${parsed.domain.toLowerCase()}|${sam}`) ??
      null;
    return { group: hit, extractedName: sam, detectedDomain: parsed.domain.toLowerCase(), unmappedNetbios: null };
  }
  if (parsed?.netbios) {
    // S2: NetBIOS 前綴未在 netbiosMap 對應 → 不拿 NetBIOS 硬比 DNS 網域
    const resolved = resolveMappingDomain(parsed.netbios, ctx.netbiosMap, ctx.managedSet);
    if (resolved.unmappedNetbios) {
      return { group: null, extractedName: sam, detectedDomain: null, unmappedNetbios: resolved.unmappedNetbios };
    }
    if (resolved.dnsDomain) {
      const hit =
        ctx.byDomainSam.get(`${resolved.dnsDomain}|${sam}`) ?? ctx.byDomainName.get(`${resolved.dnsDomain}|${sam}`) ?? null;
      return { group: hit, extractedName: sam, detectedDomain: resolved.dnsDomain, unmappedNetbios: null };
    }
  }
  if (mappingDom.unmappedNetbios) {
    return { group: null, extractedName: sam, detectedDomain: null, unmappedNetbios: mappingDom.unmappedNetbios };
  }
  if (mappingDom.dnsDomain) {
    const hit =
      ctx.byDomainSam.get(`${mappingDom.dnsDomain}|${sam}`) ?? ctx.byDomainName.get(`${mappingDom.dnsDomain}|${sam}`) ?? null;
    return { group: hit, extractedName: sam, detectedDomain: mappingDom.dnsDomain, unmappedNetbios: null };
  }
  const candidates = ctx.bySamAll.get(sam) ?? [];
  return { group: candidates.length === 1 ? candidates[0]! : null, extractedName: sam, detectedDomain: null, unmappedNetbios: null };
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

  // 4. PA Group Mapping 與 AD 差異(含 M1 讀取失敗降級與 S2 NetBIOS 未對應網域保護)
  let groupMappingDiff: ConsistencyGroupMappingSection;
  if (!policySnap) {
    groupMappingDiff = {
      available: false,
      error: null,
      notice: '尚未取得 PA 安全原則快照,無法比對 PA Group Mapping',
      unmappedDomains: [],
      mappings: [],
      paOnly: [],
      adOnly: [],
    };
  } else if (policySnap.groupMappings === undefined) {
    const gmErr = policySnap.groupMappingsError ?? null;
    groupMappingDiff = {
      available: false,
      error: gmErr,
      notice: gmErr
        ? `讀取 PA Group Mapping 失敗（${gmErr}），不影響安全規則與其他一致性檢查；請確認 PA-560 API Key 權限或 Group Mapping 設定`
        : '目前 PA 快照尚未包含 Group Mapping 資料(待 pa-collector 升級並完成下一輪收集後自動顯示)',
      unmappedDomains: [],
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
    const unmappedDomainSet = new Set<string>();
    // 記錄哪些網域存在「全網域同步(include-list 空白)」或「已對應的 include-list」的啟用 mapping
    const allGroupsDomains = new Set<string>();
    const mappedIncludeListDomains = new Set<string>();
    let hasGlobalAllGroupsMapping = false;
    let hasUnmappedAllGroupsMapping = false;

    for (const m of enabledMappings) {
      const mDom = resolveMappingDomain(m.userDomain, ad.settings.netbiosMap, managedSet);
      if (mDom.unmappedNetbios) {
        unmappedDomainSet.add(mDom.unmappedNetbios);
        if (m.includeGroups.length === 0) {
          hasUnmappedAllGroupsMapping = true;
          continue;
        }
      } else if (m.includeGroups.length === 0) {
        if (mDom.dnsDomain) allGroupsDomains.add(mDom.dnsDomain);
        else hasGlobalAllGroupsMapping = true;
        continue;
      } else if (mDom.dnsDomain) {
        mappedIncludeListDomains.add(mDom.dnsDomain);
      }

      for (const entryRaw of m.includeGroups) {
        const res = matchGroupMappingEntry(entryRaw, m, {
          byDn,
          byDomainSam,
          byDomainName,
          bySamAll,
          netbiosMap: ad.settings.netbiosMap,
          managedSet,
        });
        if (res.unmappedNetbios) {
          // S2: NetBIOS 名稱未在 NETOPS_AD_NETBIOS_MAP 對應 → 記錄至 unmappedDomains,不誤報 paOnly
          unmappedDomainSet.add(res.unmappedNetbios);
          continue;
        }
        if (res.group) {
          matchedAdGuids.add(res.group.objectGuid.toLowerCase());
          mappedIncludeListDomains.add(res.group.domain.toLowerCase());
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

    const unmappedDomains = [...unmappedDomainSet].sort((a, b) => a.localeCompare(b));

    const adOnly: ConsistencyGroupMappingAdOnlyItem[] = [];
    // 若有啟用中的 mapping 且該網域採用 include-list 模式(非 all-groups,且不存在未對應網域的 all-groups mapping),檢查 AD VPN 群組是否漏列
    if (enabledMappings.length > 0 && !hasGlobalAllGroupsMapping && !hasUnmappedAllGroupsMapping) {
      for (const vg of ad.vpnGroups) {
        const vgDomain = vg.domain.toLowerCase();
        if (allGroupsDomains.has(vgDomain)) continue;
        // S2: 若存在未對應 NetBIOS 網域且此 AD 網域沒有任何已對應的 mapping,避免把未對應網域的群組誤報成 adOnly
        if (unmappedDomains.length > 0 && !mappedIncludeListDomains.has(vgDomain)) continue;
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

    const noticeParts: string[] = [];
    if (enabledMappings.length === 0) {
      noticeParts.push('PA-560 目前沒有啟用中的 Group Mapping 設定');
    }
    if (unmappedDomains.length > 0) {
      noticeParts.push(
        `Group Mapping 網域未對應（${unmappedDomains.join('、')}）：請於 NETOPS_AD_NETBIOS_MAP 補上 NetBIOS → DNS 網域對應後再比對`,
      );
    }
    if (hasGlobalAllGroupsMapping || allGroupsDomains.size > 0) {
      noticeParts.push('部分 PA Group Mapping 未設 Include List(代表同步該網域全部群組),對應網域不列「AD 有但 PA 漏列」項目');
    }

    groupMappingDiff = {
      available: true,
      error: null,
      notice: noticeParts.length ? noticeParts.join('；') : null,
      unmappedDomains,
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
