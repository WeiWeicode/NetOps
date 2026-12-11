/**
 * VPN 使用紀錄與 AD 群組連動純函式(AO-4 V1–V5;docs/AD-OBJECT-VPN-PLAN.md §6、§10、§11 Q5/Q6/Q10/Q11):
 *   - V2: VPN 群組總覽統計與單一群組成員明細
 *   - V3: 權限盤點異常 ① 停用/到期/離職 OU 仍在 VPN 群組 ② 逾 90 天未登入 VPN ③ 登入但不在 VPN 群組 / 不在基本權限群組
 *         ④ VPN 登入帳號在 AD 找不到(區分「網域未納管」vs「AD 查無此帳號」) ⑤ 非台灣地區登入且屬高權限 VPN 群組
 */
import { decodeAdFlags, isAccountLockedOut, type AdObjectRow } from '../../../infra/db/ad-directory.js';
import type { VpnSessionRow } from '../../../infra/db/vpn-sessions.js';
import { isAccountExpired, isHighPrivVpnGroup, isResignedOu } from '../../ad-directory/core/mask.js';
import type { ResolvedVpnGroup } from '../../ad-directory/core/vpn-groups.js';
import type { AdVpnDirectorySnapshot } from '../../ad-directory/service.js';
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
  highPrivGroups: string[];
  sessionsCount: number;
  regions: string[];
  publicIps: string[];
  lastLoginAt: string;
}

export interface VpnPermissionReviewResult {
  from: string;
  to: string;
  inactiveDays: number;
  managedDomains: string[];
  highPrivPatterns: string[];
  historyInfo: VpnHistoryInfo;
  membershipNote: string;
  summary: {
    disabledOrResignedInGroup: number;
    inactiveMembers: number;
    noVpnGroup: number;
    missingBaseGroup: number;
    unknownNotFound: number;
    unknownUnmanagedDomain: number;
    nonTwHighPrivLogins: number;
    totalAnomalies: number;
  };
  disabledOrResignedInGroup: ReviewDisabledInGroup[];
  inactiveMembers: ReviewInactiveMember[];
  loggedInWithoutVpnGroup: ReviewNoVpnGroup[];
  unknownAdAccounts: ReviewUnknownAdAccount[];
  nonTwHighPrivLogins: ReviewNonTwHighPriv[];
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

export function computeVpnGroupsSummary(input: {
  ad: AdVpnDirectorySnapshot;
  sessions: readonly VpnSessionRow[];
  from: string;
  to: string;
  validDays: ReadonlySet<string>;
  lastLoginByAccount: ReadonlyMap<string, number>;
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
  const perUser = computePerUserStats(input.sessions, input.from, input.to, input.validDays);
  const perUserMap = new Map(perUser.map((u) => [u.account.toUpperCase(), u]));
  const periodLastLogin = new Map<string, number>();
  for (const s of input.sessions) {
    if (s.endReason === 'unknown') continue;
    if (s.loginDay < input.from || s.loginDay > input.to) continue;
    const acc = s.account.toUpperCase();
    const prev = periodLastLogin.get(acc);
    if (prev === undefined || s.loginAt > prev) periodLastLogin.set(acc, s.loginAt);
  }

  const cutoffMs = input.nowMs - input.inactiveDays * DAY_MS;
  const distinctMembers = new Set<string>();
  const activeDistinct = new Set<string>();
  const inactiveDistinct = new Set<string>();

  const items: VpnGroupStatsItem[] = input.ad.vpnGroups.map((vg) => {
    const sams = input.ad.memberSamsByVpnGroup.get(vg.groupGuid) ?? new Set<string>();
    let activeMemberCount = 0;
    let totalSessions = 0;
    let totalHours = 0;
    let lastUsedMs: number | null = null;
    let inactive90dCount = 0;
    let disabledMemberCount = 0;

    for (const sam of sams) {
      distinctMembers.add(sam);
      const u = input.ad.usersBySam.get(sam);
      if (u) {
        const flags = decodeAdFlags(u.flags);
        if (
          flags.disabled ||
          isAccountExpired(u.accountExpiresAt, input.nowMs) ||
          isResignedOu(u.ouPath, input.ad.settings.resignedOus)
        ) {
          disabledMemberCount++;
        }
      }
      const stat = perUserMap.get(sam);
      if (stat && stat.sessions > 0) {
        activeMemberCount++;
        activeDistinct.add(sam);
        totalSessions += stat.sessions;
        totalHours += stat.totalHours;
      }
      const lastMs = input.lastLoginByAccount.get(sam) ?? periodLastLogin.get(sam) ?? null;
      if (lastMs !== null && (lastUsedMs === null || lastMs > lastUsedMs)) {
        lastUsedMs = lastMs;
      }
      if (lastMs === null || lastMs < cutoffMs) {
        inactive90dCount++;
        inactiveDistinct.add(sam);
      }
    }

    return {
      ...vg,
      memberCount: sams.size,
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
  lastLoginByAccount: ReadonlyMap<string, number>;
  inactiveDays: number;
  nowMs: number;
}): VpnGroupMemberDetail[] {
  const perUser = computePerUserStats(input.sessions, input.from, input.to, input.validDays);
  const perUserMap = new Map(perUser.map((u) => [u.account.toUpperCase(), u]));
  const byGuid = new Map(input.ad.objects.map((o) => [o.objectGuid.toLowerCase(), o]));
  const eff = input.ad.graph.effectiveMembers(input.groupGuid);
  const cutoffMs = input.nowMs - input.inactiveDays * DAY_MS;
  const nowDate = new Date(input.nowMs);

  const out: VpnGroupMemberDetail[] = [];
  for (const [mGuid, minDepth] of eff.entries()) {
    const obj = byGuid.get(mGuid);
    if (!obj || obj.objectClass !== 'user' || !obj.sam) continue;
    const sam = obj.sam.toUpperCase();
    const flags = decodeAdFlags(obj.flags);
    const stat = perUserMap.get(sam);
    const lastMs = input.lastLoginByAccount.get(sam) ?? null;

    out.push({
      objectGuid: obj.objectGuid,
      domain: obj.domain,
      sam,
      displayName: obj.displayName,
      department: obj.department,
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
  lastLoginByAccount: ReadonlyMap<string, number>;
  historyInfo: VpnHistoryInfo;
  inactiveDays: number;
  nowMs: number;
}): VpnPermissionReviewResult {
  const cutoffMs = input.nowMs - input.inactiveDays * DAY_MS;
  const managedSet = new Set(input.ad.managedDomains.map((d) => d.toLowerCase()));
  const { resignedOus, highPrivVpnGroups, netbiosMap } = input.ad.settings;

  const disabledOrResignedInGroup: ReviewDisabledInGroup[] = [];
  const inactiveMembers: ReviewInactiveMember[] = [];

  // ① & ② 掃描所有在 VPN 群組內的使用者
  for (const [sam, groups] of input.ad.vpnGroupsByUserSam.entries()) {
    const u: AdObjectRow | undefined = input.ad.usersBySam.get(sam);
    if (!u) continue;
    const flags = decodeAdFlags(u.flags);
    const expired = isAccountExpired(u.accountExpiresAt, input.nowMs);
    const resigned = isResignedOu(u.ouPath, resignedOus);
    const lastMs = input.lastLoginByAccount.get(sam) ?? null;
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
        ouPath: u.ouPath,
        groups: groupRefs,
        lastVpnLoginAt: lastMs !== null ? formatTaipeiIso(lastMs) : null,
        inactiveDays: lastMs !== null ? Math.max(0, Math.floor((input.nowMs - lastMs) / DAY_MS)) : null,
        lastAdLogonAt: u.lastLogonAt,
      });
    }
  }

  // 依期間內的成功連線彙整各帳號活動(③、④、⑤)
  interface PeriodAcctAgg {
    account: string;
    accountRaw: string;
    sessionsCount: number;
    lastLoginMs: number;
    regions: Set<string>;
    machines: Set<string>;
    nonTwSessions: number;
    nonTwRegions: Set<string>;
    nonTwIps: Set<string>;
    nonTwLastMs: number;
  }
  const periodByAcct = new Map<string, PeriodAcctAgg>();
  for (const s of input.sessions) {
    if (s.loginDay < input.from || s.loginDay > input.to) continue;
    const acc = s.account.toUpperCase();
    if (!acc) continue;
    let agg = periodByAcct.get(acc);
    if (!agg) {
      agg = {
        account: acc,
        accountRaw: s.accountRaw,
        sessionsCount: 0,
        lastLoginMs: s.loginAt,
        regions: new Set(),
        machines: new Set(),
        nonTwSessions: 0,
        nonTwRegions: new Set(),
        nonTwIps: new Set(),
        nonTwLastMs: 0,
      };
      periodByAcct.set(acc, agg);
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

  for (const agg of periodByAcct.values()) {
    const u = input.ad.usersBySam.get(agg.account);
    if (!u) {
      // ④ AD 找不到:區分「網域未納管」vs「真的找不到」(企劃 §10)
      const ext = extractAccountDomain(agg.accountRaw, netbiosMap);
      const isUnmanaged = ext.domain !== null && !managedSet.has(ext.domain);
      unknownAdAccounts.push({
        account: agg.account,
        accountRaw: agg.accountRaw,
        classification: isUnmanaged ? 'unmanaged-domain' : 'not-found',
        detectedDomain: ext.domain,
        sessionsCount: agg.sessionsCount,
        lastLoginAt: formatTaipeiIso(agg.lastLoginMs),
        regions: [...agg.regions].sort(),
        machines: [...agg.machines].slice(0, 10),
      });
      continue;
    }

    const groups = input.ad.vpnGroupsByUserSam.get(agg.account) ?? [];
    const hasBase = groups.some((g) => g.kind === 'base');
    // ③ 有 VPN 成功登入但不在任何 VPN 群組,或不在基本權限群組(VPNuse)
    if (groups.length === 0 || !hasBase) {
      loggedInWithoutVpnGroup.push({
        objectGuid: u.objectGuid,
        domain: u.domain,
        account: agg.account,
        displayName: u.displayName,
        department: u.department,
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
    summary: {
      disabledOrResignedInGroup: disabledOrResignedInGroup.length,
      inactiveMembers: inactiveMembers.length,
      noVpnGroup,
      missingBaseGroup,
      unknownNotFound,
      unknownUnmanagedDomain,
      nonTwHighPrivLogins: nonTwHighPrivLogins.length,
      totalAnomalies:
        disabledOrResignedInGroup.length +
        inactiveMembers.length +
        loggedInWithoutVpnGroup.length +
        unknownNotFound +
        nonTwHighPrivLogins.length,
    },
    disabledOrResignedInGroup,
    inactiveMembers,
    loggedInWithoutVpnGroup,
    unknownAdAccounts,
    nonTwHighPrivLogins,
  };
}
