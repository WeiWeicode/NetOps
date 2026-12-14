/**
 * VPN 使用紀錄與 AD 群組連動純函式(AO-4 V1–V5;docs/AD-OBJECT-VPN-PLAN.md §6、§10、§11 Q5/Q6/Q10/Q11):
 *   - V2: VPN 群組總覽統計與單一群組成員明細
 *   - V3: 權限盤點異常 ① 停用/到期/離職 OU 仍在 VPN 群組 ② 逾 90 天未登入 VPN ③ 登入但不在 VPN 群組 / 不在基本權限群組
 *         ④ VPN 登入帳號在 AD 找不到(區分「網域未納管」vs「AD 查無此帳號」) ⑤ 非台灣地區登入且屬高權限 VPN 群組
 */
import { decodeAdFlags, isAccountLockedOut, type AdObjectRow } from '../../../infra/db/ad-directory.js';
import type { AccountLastLoginRow, VpnSessionRow } from '../../../infra/db/vpn-sessions.js';
import { isAccountExpired, isHighPrivVpnGroup, isResignedOu } from '../../ad-directory/core/mask.js';
import type { ResolvedVpnGroup } from '../../ad-directory/core/vpn-groups.js';
import type { AdVpnDirectorySnapshot } from '../../ad-directory/service.js';
import { normalizeComputerName, type SmartItCrossRefSnapshot } from '../../endpoints/service.js';
import { computePerUserStats } from './analytics.js';
import { formatTaipeiIso } from './sanitize.js';

const DAY_MS = 86_400_000;

export interface VpnHistoryInfo {
  earliestVpnDay: string | null;
  availableDays: number;
  inactiveDays: number;
  historyShorterThanThreshold: boolean;
}

export interface VpnGroupStatsItem extends ResolvedVpnGroup {
  memberCount: number;
  activeMemberCount: number;
  totalSessions: number;
  totalHours: number;
  lastUsedAt: string | null;
  inactive90dCount: number;
  disabledMemberCount: number;
}

export interface VpnGroupMemberDetail {
  objectGuid: string;
  domain: string;
  sam: string;
  displayName: string | null;
  department: string | null;
  /** 姓名 / 部門來源:'nana' 由 NaNa 補、'ad' AD 原值、null 都沒有 */
  personSource: 'ad' | 'nana' | null;
  ouPath: string;
  disabled: boolean;
  expired: boolean;
  lockedOut: boolean | null;
  resignedOu: boolean;
  minDepth: number;
  lastAdLogonAt: string | null;
  lastVpnLoginAt: string | null;
  periodSessions: number;
  periodHours: number;
  inactive90d: boolean;
}

export interface ReviewDisabledInGroup {
  objectGuid: string;
  domain: string;
  account: string;
  displayName: string | null;
  department: string | null;
  /** 姓名 / 部門來源:'nana' 由 NaNa 補、'ad' AD 原值、null 都沒有 */
  personSource: 'ad' | 'nana' | null;
  ouPath: string;
  reasons: ('disabled' | 'expired' | 'resigned-ou')[];
  groups: { groupGuid: string; name: string; kind: 'base' | 'access' }[];
  lastVpnLoginAt: string | null;
  lastAdLogonAt: string | null;
}

export interface ReviewInactiveMember {
  objectGuid: string;
  domain: string;
  account: string;
  displayName: string | null;
  department: string | null;
  /** 姓名 / 部門來源:'nana' 由 NaNa 補、'ad' AD 原值、null 都沒有 */
  personSource: 'ad' | 'nana' | null;
  ouPath: string;
  groups: { groupGuid: string; name: string; kind: 'base' | 'access' }[];
  lastVpnLoginAt: string | null;
  inactiveDays: number | null;
  lastAdLogonAt: string | null;
}

export interface ReviewNoVpnGroup {
  objectGuid: string;
  domain: string;
  account: string;
  displayName: string | null;
  department: string | null;
  /** 姓名 / 部門來源:'nana' 由 NaNa 補、'ad' AD 原值、null 都沒有 */
  personSource: 'ad' | 'nana' | null;
  ouPath: string;
  subType: 'no-vpn-group' | 'missing-base-group';
  currentVpnGroups: { groupGuid: string; name: string; kind: 'base' | 'access' }[];
  sessionsCount: number;
  lastLoginAt: string;
  regions: string[];
}

export interface ReviewUnknownAdAccount {
  account: string;
  accountRaw: string;
  classification: 'unmanaged-domain' | 'not-found';
  detectedDomain: string | null;
  sessionsCount: number;
  lastLoginAt: string;
  regions: string[];
  machines: string[];
}

export interface ReviewNonTwHighPriv {
  objectGuid: string | null;
  domain: string | null;
  account: string;
  displayName: string | null;
  department: string | null;
  /** 姓名 / 部門來源:'nana' 由 NaNa 補、'ad' AD 原值、null 都沒有 */
  personSource: 'ad' | 'nana' | null;
  highPrivGroups: string[];
  sessionsCount: number;
  regions: string[];
  publicIps: string[];
  lastLoginAt: string;
}

/** AO-7 S1(V3-⑥): VPN 連線電腦未出現在 SmartIT 納管清單 */
export interface ReviewUnmanagedVpnMachine {
  machine: string;
  normalizedMachine: string;
  sessionsCount: number;
  lastLoginAt: string;
  accounts: string[];
  regions: string[];
  os: string | null;
}

/** ⑥ 行動裝置判斷(AO 驗收觀察;需求方 2026-12-11):iOS / iPadOS / Android 不會納管 SmartIT,另列「行動裝置」,不算疑似非公司電腦 */
export function isMobileVpnOs(os: string | null | undefined): boolean {
  if (!os) return false;
  return /\b(?:ios|ipados|iphone|ipad|android)\b/i.test(os);
}

export interface VpnPermissionReviewResult {
  from: string;
  to: string;
  inactiveDays: number;
  managedDomains: string[];
  highPrivPatterns: string[];
  historyInfo: VpnHistoryInfo;
  membershipNote: string;
  smartItAvailable: boolean;
  smartItNotice: string | null;
  summary: {
    disabledOrResignedInGroup: number;
    inactiveMembers: number;
    noVpnGroup: number;
    missingBaseGroup: number;
    unknownNotFound: number;
    unknownUnmanagedDomain: number;
    nonTwHighPrivLogins: number;
    unmanagedVpnMachines: number;
    /** ⑥ 行動裝置(iOS / Android)連線台數,不算異常 */
    mobileVpnMachines: number;
    totalAnomalies: number;
  };
  disabledOrResignedInGroup: ReviewDisabledInGroup[];
  inactiveMembers: ReviewInactiveMember[];
  loggedInWithoutVpnGroup: ReviewNoVpnGroup[];
  unknownAdAccounts: ReviewUnknownAdAccount[];
  nonTwHighPrivLogins: ReviewNonTwHighPriv[];
  unmanagedVpnMachines: ReviewUnmanagedVpnMachine[];
  /** ⑥ 行動裝置小節(iOS / Android;不在 SmartIT 為正常) */
  mobileVpnMachines: ReviewUnmanagedVpnMachine[];
}

const round1 = (n: number) => Math.round(n * 10) / 10;

/** 從 PA 原始帳號字串推斷網域(例 "WHOLESUN\\s001" → "wholesun.com.tw", "GSC\\a1" → "gsc", "u1@wholesun.com.tw" → "wholesun.com.tw") */
export function extractAccountDomain(
  accountRaw: string,
  netbiosMap: Readonly<Record<string, string>>,
): { domain: string | null; netbios: string | null } {
  const s = accountRaw.trim();
  const slash = s.indexOf('\\');
  if (slash > 0) {
    const prefix = s.slice(0, slash).trim().toLowerCase();
    if (!prefix) return { domain: null, netbios: null };
    return { domain: netbiosMap[prefix] ?? prefix, netbios: prefix };
  }
  const at = s.indexOf('@');
  if (at > 0 && at < s.length - 1) {
    const dom = s.slice(at + 1).trim().toLowerCase();
    return { domain: dom || null, netbios: null };
  }
  return { domain: null, netbios: null };
}

export function buildHistoryInfo(
  earliestVpnDay: string | null,
  today: string,
  inactiveDays: number,
): VpnHistoryInfo {
  if (!earliestVpnDay) {
    return {
      earliestVpnDay: null,
      availableDays: 0,
      inactiveDays,
      historyShorterThanThreshold: true,
    };
  }
  const eMs = Date.parse(`${earliestVpnDay}T00:00:00Z`);
  const tMs = Date.parse(`${today}T00:00:00Z`);
  const availableDays = Number.isFinite(eMs) && Number.isFinite(tMs) ? Math.max(1, Math.round((tMs - eMs) / DAY_MS) + 1) : 0;
  return {
    earliestVpnDay,
    availableDays,
    inactiveDays,
    historyShorterThanThreshold: availableDays < inactiveDays,
  };
}

/**
 * M3:將 VPN 帳號(account + accountRaw)精確解析為對應網域的 AD 使用者:
 *   1. accountRaw 有 NetBIOS 或 UPN 網域前綴時,只查該網域(絕不跨網域誤配到其他網域同名帳號)
 *   2. accountRaw 無網域前綴時,僅在該 sam 恰好只出現於單一納管網域時才採用(多網域同名衝突時回 null + ambiguous: true)
 */
export function resolveAdUserForAccount(
  ad: AdVpnDirectorySnapshot,
  account: string,
  accountRaw?: string | null,
): { user: AdObjectRow | null; detectedDomain: string | null; ambiguous: boolean } {
  const sam = account.trim().toUpperCase();
  if (!sam) return { user: null, detectedDomain: null, ambiguous: false };
  const ext = accountRaw ? extractAccountDomain(accountRaw, ad.settings.netbiosMap) : { domain: null, netbios: null };
  if (ext.domain !== null) {
    const hit = ad.usersByDomainSam.get(`${ext.domain.toLowerCase()}|${sam}`) ?? null;
    return { user: hit, detectedDomain: ext.domain, ambiguous: false };
  }
  const candidates = ad.usersBySamAll.get(sam) ?? [];
  if (candidates.length === 1) {
    return { user: candidates[0]!, detectedDomain: null, ambiguous: false };
  }
  return { user: null, detectedDomain: null, ambiguous: candidates.length > 1 };
}

/** M3:依 (account, accountRaw) 精確解析並合併 SQL 歷史與今天即時的各 AD 使用者(objectGuid)最後登入時間 */
export function buildLastLoginByUserGuid(
  ad: AdVpnDirectorySnapshot,
  dbRows: readonly AccountLastLoginRow[],
  liveSessions: readonly VpnSessionRow[],
): Map<string, number> {
  const out = new Map<string, number>();
  const record = (account: string, accountRaw: string, loginAt: number) => {
    const { user } = resolveAdUserForAccount(ad, account, accountRaw);
    if (!user) return;
    const guid = user.objectGuid.toLowerCase();
    const prev = out.get(guid);
    if (prev === undefined || loginAt > prev) {
      out.set(guid, loginAt);
    }
  };
  for (const r of dbRows) {
    record(r.account, r.accountRaw, r.lastLoginAt);
  }
  for (const s of liveSessions) {
    if (s.endReason === 'unknown') continue;
    record(s.account, s.accountRaw, s.loginAt);
  }
  return out;
}

/** 合併 SQL 歷史與今天即時的各帳號最後登入時間 */
export function mergeLastLoginMaps(
  dbLastLogin: ReadonlyMap<string, number>,
  liveSessions: readonly VpnSessionRow[],
): Map<string, number> {
  const out = new Map<string, number>(dbLastLogin);
  for (const s of liveSessions) {
    if (s.endReason === 'unknown') continue;
    const acc = s.account.toUpperCase();
    const prev = out.get(acc);
    if (prev === undefined || s.loginAt > prev) {
      out.set(acc, s.loginAt);
    }
  }
  return out;
}

/** M3:將期間連線依 (account, accountRaw) 精確歸屬到 AD 使用者 objectGuid 後計算每人時數與次數 */
function computePerGuidStats(
  ad: AdVpnDirectorySnapshot,
  sessions: readonly VpnSessionRow[],
  from: string,
  to: string,
  validDays: ReadonlySet<string>,
) {
  const mapped: VpnSessionRow[] = [];
  const periodLastLoginByGuid = new Map<string, number>();
  for (const s of sessions) {
    if (s.endReason === 'unknown') continue;
    const { user } = resolveAdUserForAccount(ad, s.account, s.accountRaw);
    if (!user) continue;
    const guid = user.objectGuid.toLowerCase();
    mapped.push({ ...s, account: guid });
    if (s.loginDay >= from && s.loginDay <= to) {
      const prev = periodLastLoginByGuid.get(guid);
      if (prev === undefined || s.loginAt > prev) periodLastLoginByGuid.set(guid, s.loginAt);
    }
  }
  const stats = computePerUserStats(mapped, from, to, validDays);
  const perGuidMap = new Map(stats.map((u) => [u.account.toLowerCase(), u]));
  return { perGuidMap, periodLastLoginByGuid };
}

export function computeVpnGroupsSummary(input: {
  ad: AdVpnDirectorySnapshot;
  sessions: readonly VpnSessionRow[];
  from: string;
  to: string;
  validDays: ReadonlySet<string>;
  lastLoginByUserGuid?: ReadonlyMap<string, number>;
  lastLoginByAccount?: ReadonlyMap<string, number>;
  inactiveDays: number;
  nowMs: number;
}): {
  items: VpnGroupStatsItem[];
  summary: {
    totalGroups: number;
    baseGroups: number;
    accessGroups: number;
    totalDistinctMembers: number;
    activeMembers: number;
    inactive90dMembers: number;
  };
} {
  const { perGuidMap, periodLastLoginByGuid } = computePerGuidStats(
    input.ad,
    input.sessions,
    input.from,
    input.to,
    input.validDays,
  );

  const cutoffMs = input.nowMs - input.inactiveDays * DAY_MS;
  const distinctMembers = new Set<string>();
  const activeDistinct = new Set<string>();
  const inactiveDistinct = new Set<string>();

  const items: VpnGroupStatsItem[] = input.ad.vpnGroups.map((vg) => {
    const memberGuids = input.ad.memberGuidsByVpnGroup.get(vg.groupGuid) ?? new Set<string>();
    let activeMemberCount = 0;
    let totalSessions = 0;
    let totalHours = 0;
    let lastUsedMs: number | null = null;
    let inactive90dCount = 0;
    let disabledMemberCount = 0;

    for (const uGuid of memberGuids) {
      const u = input.ad.usersByGuid.get(uGuid);
      if (!u || !u.sam) continue;
      const sam = u.sam.toUpperCase();
      distinctMembers.add(uGuid);
      const flags = decodeAdFlags(u.flags);
      if (
        flags.disabled ||
        isAccountExpired(u.accountExpiresAt, input.nowMs) ||
        isResignedOu(u.ouPath, input.ad.settings.resignedOus)
      ) {
        disabledMemberCount++;
      }
      const stat = perGuidMap.get(uGuid);
      if (stat && stat.sessions > 0) {
        activeMemberCount++;
        activeDistinct.add(uGuid);
        totalSessions += stat.sessions;
        totalHours += stat.totalHours;
      }
      const lastMs =
        input.lastLoginByUserGuid !== undefined
          ? (input.lastLoginByUserGuid.get(uGuid) ?? periodLastLoginByGuid.get(uGuid) ?? null)
          : (input.lastLoginByAccount?.get(sam) ?? periodLastLoginByGuid.get(uGuid) ?? null);
      if (lastMs !== null && (lastUsedMs === null || lastMs > lastUsedMs)) {
        lastUsedMs = lastMs;
      }
      if (lastMs === null || lastMs < cutoffMs) {
        inactive90dCount++;
        inactiveDistinct.add(uGuid);
      }
    }

    return {
      ...vg,
      memberCount: memberGuids.size,
      activeMemberCount,
      totalSessions,
      totalHours: round1(totalHours),
      lastUsedAt: lastUsedMs !== null ? formatTaipeiIso(lastUsedMs) : null,
      inactive90dCount,
      disabledMemberCount,
    };
  });

  const baseGroups = items.filter((g) => g.kind === 'base').length;
  return {
    items,
    summary: {
      totalGroups: items.length,
      baseGroups,
      accessGroups: items.length - baseGroups,
      totalDistinctMembers: distinctMembers.size,
      activeMembers: activeDistinct.size,
      inactive90dMembers: inactiveDistinct.size,
    },
  };
}

export function computeVpnGroupMembers(input: {
  ad: AdVpnDirectorySnapshot;
  groupGuid: string;
  sessions: readonly VpnSessionRow[];
  from: string;
  to: string;
  validDays: ReadonlySet<string>;
  lastLoginByUserGuid?: ReadonlyMap<string, number>;
  lastLoginByAccount?: ReadonlyMap<string, number>;
  inactiveDays: number;
  nowMs: number;
}): VpnGroupMemberDetail[] {
  const { perGuidMap, periodLastLoginByGuid } = computePerGuidStats(
    input.ad,
    input.sessions,
    input.from,
    input.to,
    input.validDays,
  );
  const byGuid = new Map(input.ad.objects.map((o) => [o.objectGuid.toLowerCase(), o]));
  const eff = input.ad.graph.effectiveMembers(input.groupGuid);
  const cutoffMs = input.nowMs - input.inactiveDays * DAY_MS;
  const nowDate = new Date(input.nowMs);

  const out: VpnGroupMemberDetail[] = [];
  for (const [mGuid, minDepth] of eff.entries()) {
    const obj = byGuid.get(mGuid);
    if (!obj || obj.objectClass !== 'user' || !obj.sam) continue;
    const uGuid = obj.objectGuid.toLowerCase();
    const sam = obj.sam.toUpperCase();
    const flags = decodeAdFlags(obj.flags);
    const stat = perGuidMap.get(uGuid);
    const lastMs =
      input.lastLoginByUserGuid !== undefined
        ? (input.lastLoginByUserGuid.get(uGuid) ?? periodLastLoginByGuid.get(uGuid) ?? null)
        : (input.lastLoginByAccount?.get(sam) ?? periodLastLoginByGuid.get(uGuid) ?? null);

    out.push({
      objectGuid: obj.objectGuid,
      domain: obj.domain,
      sam,
      displayName: obj.displayName,
      department: obj.department,
      personSource: obj.personSource ?? null,
      ouPath: obj.ouPath,
      disabled: flags.disabled,
      expired: isAccountExpired(obj.accountExpiresAt, input.nowMs),
      lockedOut: isAccountLockedOut(obj.lockoutKnown, obj.lockoutAt, input.ad.settings.lockoutDurationMin, nowDate),
      resignedOu: isResignedOu(obj.ouPath, input.ad.settings.resignedOus),
      minDepth,
      lastAdLogonAt: obj.lastLogonAt,
      lastVpnLoginAt: lastMs !== null ? formatTaipeiIso(lastMs) : null,
      periodSessions: stat?.sessions ?? 0,
      periodHours: stat?.totalHours ?? 0,
      inactive90d: lastMs === null || lastMs < cutoffMs,
    });
  }

  return out.sort((a, b) => {
    const aBad = Number(a.disabled || a.expired || a.resignedOu);
    const bBad = Number(b.disabled || b.expired || b.resignedOu);
    if (aBad !== bBad) return bBad - aBad;
    if (b.periodHours !== a.periodHours) return b.periodHours - a.periodHours;
    return a.sam.localeCompare(b.sam);
  });
}

export function computeVpnPermissionReview(input: {
  ad: AdVpnDirectorySnapshot;
  sessions: readonly VpnSessionRow[];
  from: string;
  to: string;
  lastLoginByUserGuid?: ReadonlyMap<string, number>;
  lastLoginByAccount?: ReadonlyMap<string, number>;
  historyInfo: VpnHistoryInfo;
  inactiveDays: number;
  nowMs: number;
  smartIt?: SmartItCrossRefSnapshot | null;
}): VpnPermissionReviewResult {
  const cutoffMs = input.nowMs - input.inactiveDays * DAY_MS;
  const managedSet = new Set(input.ad.managedDomains.map((d) => d.toLowerCase()));
  const { resignedOus, highPrivVpnGroups, netbiosMap } = input.ad.settings;

  const disabledOrResignedInGroup: ReviewDisabledInGroup[] = [];
  const inactiveMembers: ReviewInactiveMember[] = [];

  // ① & ② 掃描所有在 VPN 群組內的使用者(M3:依 objectGuid 逐一盤點,不同網域同名帳號各自獨立)
  for (const [uGuid, groups] of input.ad.vpnGroupsByUserGuid.entries()) {
    const u: AdObjectRow | undefined = input.ad.usersByGuid.get(uGuid);
    if (!u || !u.sam) continue;
    const sam = u.sam.toUpperCase();
    const flags = decodeAdFlags(u.flags);
    const expired = isAccountExpired(u.accountExpiresAt, input.nowMs);
    const resigned = isResignedOu(u.ouPath, resignedOus);
    const lastMs =
      input.lastLoginByUserGuid !== undefined
        ? (input.lastLoginByUserGuid.get(uGuid) ?? null)
        : (input.lastLoginByAccount?.get(sam) ?? null);
    const groupRefs = groups.map((g) => ({ groupGuid: g.groupGuid, name: g.name, kind: g.kind }));

    const reasons: ('disabled' | 'expired' | 'resigned-ou')[] = [];
    if (flags.disabled) reasons.push('disabled');
    if (expired) reasons.push('expired');
    if (resigned) reasons.push('resigned-ou');

    if (reasons.length > 0) {
      disabledOrResignedInGroup.push({
        objectGuid: u.objectGuid,
        domain: u.domain,
        account: sam,
        displayName: u.displayName,
        department: u.department,
        personSource: u.personSource ?? null,
        ouPath: u.ouPath,
        reasons,
        groups: groupRefs,
        lastVpnLoginAt: lastMs !== null ? formatTaipeiIso(lastMs) : null,
        lastAdLogonAt: u.lastLogonAt,
      });
    } else if (lastMs === null || lastMs < cutoffMs) {
      // 只對正常啟用帳號建議「久未使用移除」,避免與 ① 重複干擾
      inactiveMembers.push({
        objectGuid: u.objectGuid,
        domain: u.domain,
        account: sam,
        displayName: u.displayName,
        department: u.department,
        personSource: u.personSource ?? null,
        ouPath: u.ouPath,
        groups: groupRefs,
        lastVpnLoginAt: lastMs !== null ? formatTaipeiIso(lastMs) : null,
        inactiveDays: lastMs !== null ? Math.max(0, Math.floor((input.nowMs - lastMs) / DAY_MS)) : null,
        lastAdLogonAt: u.lastLogonAt,
      });
    }
  }

  // 依期間內的成功連線彙整各 (domain, account) 活動(S2:排除 unknown;M3:區分不同網域同名帳號)
  interface PeriodAcctAgg {
    account: string;
    accountRaw: string;
    detectedDomain: string | null;
    sessionsCount: number;
    lastLoginMs: number;
    regions: Set<string>;
    machines: Set<string>;
    nonTwSessions: number;
    nonTwRegions: Set<string>;
    nonTwIps: Set<string>;
    nonTwLastMs: number;
  }
  const periodByKey = new Map<string, PeriodAcctAgg>();
  for (const s of input.sessions) {
    if (s.endReason === 'unknown') continue;
    if (s.loginDay < input.from || s.loginDay > input.to) continue;
    const acc = s.account.toUpperCase();
    if (!acc) continue;
    const ext = extractAccountDomain(s.accountRaw, netbiosMap);
    const key = `${ext.domain ?? ''}|${acc}`;
    let agg = periodByKey.get(key);
    if (!agg) {
      agg = {
        account: acc,
        accountRaw: s.accountRaw,
        detectedDomain: ext.domain,
        sessionsCount: 0,
        lastLoginMs: s.loginAt,
        regions: new Set(),
        machines: new Set(),
        nonTwSessions: 0,
        nonTwRegions: new Set(),
        nonTwIps: new Set(),
        nonTwLastMs: 0,
      };
      periodByKey.set(key, agg);
    }
    agg.sessionsCount++;
    if (s.loginAt > agg.lastLoginMs) {
      agg.lastLoginMs = s.loginAt;
      if (s.accountRaw) agg.accountRaw = s.accountRaw;
    }
    if (s.region) agg.regions.add(s.region);
    if (s.machine) agg.machines.add(s.machine);
    const regUpper = s.region.trim().toUpperCase();
    if (regUpper && regUpper !== 'TW') {
      agg.nonTwSessions++;
      agg.nonTwRegions.add(s.region);
      if (s.publicIp) agg.nonTwIps.add(s.publicIp);
      if (s.loginAt > agg.nonTwLastMs) agg.nonTwLastMs = s.loginAt;
    }
  }

  const loggedInWithoutVpnGroup: ReviewNoVpnGroup[] = [];
  const unknownAdAccounts: ReviewUnknownAdAccount[] = [];
  const nonTwHighPrivLogins: ReviewNonTwHighPriv[] = [];

  for (const agg of periodByKey.values()) {
    const resolved = resolveAdUserForAccount(input.ad, agg.account, agg.accountRaw);
    const u = resolved.user;
    if (!u) {
      // ④ AD 找不到:區分「網域未納管」vs「真的找不到」(企劃 §10;M3 跨網域不誤配)
      const isUnmanaged = resolved.detectedDomain !== null && !managedSet.has(resolved.detectedDomain);
      unknownAdAccounts.push({
        account: agg.account,
        accountRaw: agg.accountRaw,
        classification: isUnmanaged ? 'unmanaged-domain' : 'not-found',
        detectedDomain: resolved.detectedDomain,
        sessionsCount: agg.sessionsCount,
        lastLoginAt: formatTaipeiIso(agg.lastLoginMs),
        regions: [...agg.regions].sort(),
        machines: [...agg.machines].slice(0, 10),
      });
      continue;
    }

    const groups = input.ad.vpnGroupsByUserGuid.get(u.objectGuid.toLowerCase()) ?? [];
    const hasBase = groups.some((g) => g.kind === 'base');
    // ③ 有 VPN 成功登入但不在任何 VPN 群組,或不在基本權限群組(VPNuse)
    if (groups.length === 0 || !hasBase) {
      loggedInWithoutVpnGroup.push({
        objectGuid: u.objectGuid,
        domain: u.domain,
        account: agg.account,
        displayName: u.displayName,
        department: u.department,
        personSource: u.personSource ?? null,
        ouPath: u.ouPath,
        subType: groups.length === 0 ? 'no-vpn-group' : 'missing-base-group',
        currentVpnGroups: groups.map((g) => ({ groupGuid: g.groupGuid, name: g.name, kind: g.kind })),
        sessionsCount: agg.sessionsCount,
        lastLoginAt: formatTaipeiIso(agg.lastLoginMs),
        regions: [...agg.regions].sort(),
      });
    }

    // ⑤ 非台灣地區登入且屬高權限 VPN 群組
    if (agg.nonTwSessions > 0) {
      const highPriv = groups
        .filter((g) => isHighPrivVpnGroup(g.name, highPrivVpnGroups) || isHighPrivVpnGroup(g.sam, highPrivVpnGroups))
        .map((g) => g.name);
      if (highPriv.length > 0) {
        nonTwHighPrivLogins.push({
          objectGuid: u.objectGuid,
          domain: u.domain,
          account: agg.account,
          displayName: u.displayName,
          department: u.department,
          personSource: u.personSource ?? null,
          highPrivGroups: [...new Set(highPriv)].sort(),
          sessionsCount: agg.nonTwSessions,
          regions: [...agg.nonTwRegions].sort(),
          publicIps: [...agg.nonTwIps].slice(0, 10),
          lastLoginAt: formatTaipeiIso(agg.nonTwLastMs),
        });
      }
    }
  }

  disabledOrResignedInGroup.sort((a, b) => a.account.localeCompare(b.account));
  inactiveMembers.sort((a, b) => (b.inactiveDays ?? 99999) - (a.inactiveDays ?? 99999) || a.account.localeCompare(b.account));
  loggedInWithoutVpnGroup.sort((a, b) => (a.subType === b.subType ? b.sessionsCount - a.sessionsCount : a.subType === 'no-vpn-group' ? -1 : 1));
  unknownAdAccounts.sort((a, b) => (a.classification === b.classification ? b.sessionsCount - a.sessionsCount : a.classification === 'not-found' ? -1 : 1));
  nonTwHighPrivLogins.sort((a, b) => b.sessionsCount - a.sessionsCount || a.account.localeCompare(b.account));

  // ⑥ AO-7 S1: VPN 連線電腦不在 SmartIT 納管清單(SmartIT 無法連線時僅標示 smartItAvailable=false,不影響 ①–⑤)
  const smartItAvailable = Boolean(input.smartIt?.available);
  const smartItNotice = smartItAvailable ? null : (input.smartIt?.notice ?? 'SmartIT 無法連線，非 SmartIT 納管電腦檢查暫時無法顯示');
  const unmanagedVpnMachines: ReviewUnmanagedVpnMachine[] = [];
  const mobileVpnMachines: ReviewUnmanagedVpnMachine[] = [];
  if (smartItAvailable && input.smartIt) {
    const byMachine = new Map<
      string,
      {
        machine: string;
        sessionsCount: number;
        lastLoginMs: number;
        accounts: Set<string>;
        regions: Set<string>;
        os: string | null;
      }
    >();
    for (const s of input.sessions) {
      if (s.endReason === 'unknown') continue;
      if (s.loginDay < input.from || s.loginDay > input.to) continue;
      const norm = normalizeComputerName(s.machine);
      if (!norm) continue;
      if (input.smartIt.byName.has(norm)) continue;
      let agg = byMachine.get(norm);
      if (!agg) {
        agg = {
          machine: s.machine.trim(),
          sessionsCount: 0,
          lastLoginMs: s.loginAt,
          accounts: new Set(),
          regions: new Set(),
          os: s.os?.trim() || null,
        };
        byMachine.set(norm, agg);
      }
      agg.sessionsCount++;
      if (s.loginAt > agg.lastLoginMs) {
        agg.lastLoginMs = s.loginAt;
        if (s.machine.trim()) agg.machine = s.machine.trim();
        if (s.os?.trim()) agg.os = s.os.trim();
      }
      if (s.account.trim()) agg.accounts.add(s.account.trim().toUpperCase());
      if (s.region.trim()) agg.regions.add(s.region.trim());
    }
    for (const [norm, agg] of byMachine.entries()) {
      (isMobileVpnOs(agg.os) ? mobileVpnMachines : unmanagedVpnMachines).push({
        machine: agg.machine,
        normalizedMachine: norm,
        sessionsCount: agg.sessionsCount,
        lastLoginAt: formatTaipeiIso(agg.lastLoginMs),
        accounts: [...agg.accounts].sort(),
        regions: [...agg.regions].sort(),
        os: agg.os,
      });
    }
    const byUse = (a: ReviewUnmanagedVpnMachine, b: ReviewUnmanagedVpnMachine) =>
      b.sessionsCount - a.sessionsCount || a.normalizedMachine.localeCompare(b.normalizedMachine);
    unmanagedVpnMachines.sort(byUse);
    mobileVpnMachines.sort(byUse);
  }

  const noVpnGroup = loggedInWithoutVpnGroup.filter((x) => x.subType === 'no-vpn-group').length;
  const missingBaseGroup = loggedInWithoutVpnGroup.length - noVpnGroup;
  const unknownNotFound = unknownAdAccounts.filter((x) => x.classification === 'not-found').length;
  const unknownUnmanagedDomain = unknownAdAccounts.length - unknownNotFound;

  return {
    from: input.from,
    to: input.to,
    inactiveDays: input.inactiveDays,
    managedDomains: input.ad.managedDomains,
    highPrivPatterns: [...highPrivVpnGroups],
    historyInfo: input.historyInfo,
    membershipNote: '群組成員以目前最新 AD 目錄快照為準',
    smartItAvailable,
    smartItNotice,
    summary: {
      disabledOrResignedInGroup: disabledOrResignedInGroup.length,
      inactiveMembers: inactiveMembers.length,
      noVpnGroup,
      missingBaseGroup,
      unknownNotFound,
      unknownUnmanagedDomain,
      nonTwHighPrivLogins: nonTwHighPrivLogins.length,
      unmanagedVpnMachines: unmanagedVpnMachines.length,
      mobileVpnMachines: mobileVpnMachines.length,
      totalAnomalies:
        disabledOrResignedInGroup.length +
        inactiveMembers.length +
        loggedInWithoutVpnGroup.length +
        unknownNotFound +
        nonTwHighPrivLogins.length +
        unmanagedVpnMachines.length,
    },
    disabledOrResignedInGroup,
    inactiveMembers,
    loggedInWithoutVpnGroup,
    unknownAdAccounts,
    nonTwHighPrivLogins,
    unmanagedVpnMachines,
    mobileVpnMachines,
  };
}
