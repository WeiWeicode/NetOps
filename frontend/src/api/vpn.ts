/**
 * VPN 使用紀錄前端 API 封裝、期間預設與格式工具(VP-4;docs/VPN-REPORT-PLAN.md §5、§5.5、§7)。
 */
import { download, http } from './gateway';

export type VpnEndReason = 'logout' | 'expired' | 'relogin' | 'unknown' | 'open';
export type VpnDayStatus = 'final' | 'partial' | 'failed' | 'nodata' | 'live' | 'missing';
export type VpnFailureReason = 'bad-credential' | 'existing-session' | 'client-error' | 'cert-error' | 'auth-other' | 'other';
export type VpnPreset = 'today' | '7d' | '30d' | 'thisMonth' | 'lastMonth' | 'thisYear' | 'lastYear' | 'custom';
export type VpnTab = 'overview' | 'sessions' | 'groups' | 'review' | 'usage' | 'timeline' | 'failures';
export type VpnSessionSort = 'loginAt:desc' | 'loginAt:asc' | 'durationSec:desc' | 'durationSec:asc' | 'account:asc' | 'account:desc';

/** 一般查詢 API 期間上限(92 天,配合後端 V3-M4;年度請看管理報告年報或匯出 Excel) */
export const VPN_QUERY_MAX_DAYS = 92;
/** Excel 匯出期間上限(1 年 / 366 天) */
export const VPN_EXPORT_MAX_DAYS = 366;
export const VPN_MAX_DAYS = VPN_EXPORT_MAX_DAYS;
export const VPN_TIMELINE_MAX = 20;

export const FAILURE_REASON_LABELS: Record<VpnFailureReason, string> = {
  'bad-credential': '帳號或密碼錯誤',
  'existing-session': '已有使用中連線',
  'client-error': '用戶端連線錯誤',
  'cert-error': '憑證驗證失敗',
  'auth-other': '驗證失敗（其他）',
  other: '其他失敗',
};

export const VPN_PRESET_OPTIONS: { value: VpnPreset; label: string }[] = [
  { value: 'today', label: '今天' },
  { value: '7d', label: '7 天' },
  { value: '30d', label: '30 天' },
  { value: 'thisMonth', label: '本月' },
  { value: 'lastMonth', label: '上個月' },
  { value: 'thisYear', label: '今年' },
  { value: 'lastYear', label: '去年' },
  { value: 'custom', label: '自訂' },
];

export const END_REASON_META: Record<VpnEndReason, { label: string; tone: 'success' | 'warning' | 'info' | 'danger' | 'neutral' }> = {
  logout: { label: '正常登出', tone: 'success' },
  expired: { label: '逾時登出', tone: 'info' },
  relogin: { label: '重新登入', tone: 'warning' },
  unknown: { label: '未記錄登出', tone: 'danger' },
  open: { label: '目前在線', tone: 'info' },
};

export interface VpnDataMeta {
  from: string;
  to: string;
  days: number;
  hasData: boolean;
  todayLive: boolean;
  earliestDay: string | null;
  partialDays: string[];
  missingDays: string[];
  failedDays: string[];
  nodataDays: string[];
  failuresUnavailable?: boolean;
  openNotCountedNote?: string | null;
  incomplete: boolean;
}

export interface VpnKpiBlock {
  users: number;
  sessions: number;
  totalHours: number;
  avgDurationMin: number;
  peakConcurrent: number;
  failures: number | null;
}

export interface VpnOverviewData {
  metrics: VpnKpiBlock;
  prev: VpnKpiBlock | null;
  onlineCount: number | null;
  onlineSessions: number | null;
  dailyTrend: {
    day: string;
    users: number | null;
    sessions: number | null;
    hours: number | null;
    peakConcurrent: number | null;
    status: VpnDayStatus;
  }[];
  concurrentStepMin: 15 | 60 | 1440;
  concurrent: { t: string; count: number | null }[];
  prevConcurrent: { t: string; count: number | null }[] | null;
  heatmap: { weekday: number; hour: number; avgOnline: number; sampleDays: number }[];
  regions: { region: string; count: number; nonTw: boolean }[];
  successVsFail: {
    day: string;
    success: number | null;
    portalAuth: number | null;
    gatewayAuth: number | null;
    otherFail: number | null;
    totalFail: number | null;
  }[];
  clients: {
    os: { name: string; count: number }[];
    clientVer: { name: string; count: number }[];
  };
  meta: VpnDataMeta;
}

export interface VpnPeopleData {
  topUsers: {
    account: string;
    name: string;
    department: string;
    sessions: number;
    hours: number;
    avgDurationMin: number;
  }[];
  onlineList: {
    account: string;
    name: string;
    department: string;
    machine: string;
    loginAt: string;
    publicIp: string;
    privateIp: string;
    region: string;
    clientVer: string;
    os: string;
  }[];
  meta: VpnDataMeta;
}

export interface VpnSessionGroupRef {
  groupGuid: string;
  name: string;
  kind: 'base' | 'access';
}

export interface VpnSessionItem {
  account: string;
  accountRaw: string;
  name: string;
  department: string;
  machine: string;
  loginDay: string;
  loginAt: string;
  logoutAt: string | null;
  durationSec: number | null;
  endReason: VpnEndReason;
  publicIp: string;
  privateIp: string;
  region: string;
  clientVer: string;
  os: string;
  vpnGroups?: VpnSessionGroupRef[];
  /** AO-7 S1: 此電腦是否在 SmartIT 納管清單(SmartIT 無法連線或無主機名時為 null) */
  smartItManaged?: boolean | null;
  smartItSerial?: string | null;
}

export interface VpnSessionsPage {
  items: VpnSessionItem[];
  total: number;
  page: number;
  pageSize: number;
  adSynced?: boolean;
  smartItAvailable?: boolean;
  meta: VpnDataMeta;
}

export interface VpnSessionEvent {
  time: string;
  account: string;
  accountRaw: string;
  machine: string;
  eventId: string;
  stage: string;
  status: string;
  publicIp: string;
  privateIp: string;
  region: string;
  clientVer: string;
  os: string;
  auth: string;
  error: string;
  description: string;
  portal: string;
}

export interface VpnTimelineSegment {
  day: string;
  startAt: string;
  endAt: string;
  startMinute: number;
  endMinute: number;
  durationSec: number;
  endReason: VpnEndReason;
  machine: string;
  region: string;
  publicIp: string;
}

export interface VpnTimelinePerson {
  account: string;
  name: string;
  department: string;
  totalHours: number;
  sessionsCount: number;
  segments: VpnTimelineSegment[];
}

export interface VpnTimelineData {
  from: string;
  to: string;
  accounts: string[];
  availableAccounts: string[];
  people: VpnTimelinePerson[];
  group?: { groupGuid: string; name: string; totalMembers: number; truncated: boolean } | null;
  meta: VpnDataMeta;
}

export interface VpnHistoryInfo {
  earliestVpnDay: string | null;
  availableDays: number;
  inactiveDays: number;
  historyShorterThanThreshold: boolean;
}

export interface VpnGroupStatsItem {
  groupGuid: string;
  domain: string;
  name: string;
  sam: string;
  dn: string;
  ouPath: string;
  description: string | null;
  descriptionMasked: boolean;
  kind: 'base' | 'access';
  isManualKind: boolean;
  paRules: { name: string; disabled: boolean; destinations: string[]; services: string[]; applications: string[]; schedule: string | null }[];
  paRuleNames: string[];
  targetSummary: string;
  descMatchesPolicy: boolean | null;
  note: string | null;
  version: string | null;
  memberCount: number;
  activeMemberCount: number;
  totalSessions: number;
  totalHours: number;
  lastUsedAt: string | null;
  inactive90dCount: number;
  disabledMemberCount: number;
}

export interface VpnGroupsResponse {
  items: VpnGroupStatsItem[];
  summary: {
    totalGroups: number;
    baseGroups: number;
    accessGroups: number;
    totalDistinctMembers: number;
    activeMembers: number;
    inactive90dMembers: number;
  };
  policyAvailable: boolean;
  historyInfo: VpnHistoryInfo;
  membershipNote: string;
  meta: VpnDataMeta;
}

export interface VpnGroupMemberDetail {
  objectGuid: string;
  domain: string;
  sam: string;
  displayName: string | null;
  department: string | null;
  /** 姓名 / 部門來源:'nana' 由 NaNa 補(AD 空白且帳號是工號)、'ad' AD 原值 */
  personSource?: 'ad' | 'nana' | null;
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

export interface VpnGroupMembersResponse {
  group: VpnGroupStatsItem;
  members: VpnGroupMemberDetail[];
  recentChanges: {
    id: number;
    occurredAt: string;
    changeType: 'member_add' | 'member_remove';
    memberGuid: string | null;
    memberSam: string | null;
    memberName: string | null;
    source: string;
  }[];
  historyInfo: VpnHistoryInfo;
  membershipNote: string;
  meta: VpnDataMeta;
}

/** ⑥ VPN 連線電腦(非 SmartIT 納管 / 行動裝置) */
export interface VpnReviewMachine {
  machine: string;
  normalizedMachine: string;
  sessionsCount: number;
  lastLoginAt: string;
  accounts: string[];
  regions: string[];
  os: string | null;
}

export interface VpnPermissionReviewResponse {
  from: string;
  to: string;
  inactiveDays: number;
  managedDomains: string[];
  highPrivPatterns: string[];
  historyInfo: VpnHistoryInfo;
  membershipNote: string;
  smartItAvailable?: boolean;
  smartItNotice?: string | null;
  summary: {
    disabledOrResignedInGroup: number;
    inactiveMembers: number;
    noVpnGroup: number;
    missingBaseGroup: number;
    unknownNotFound: number;
    unknownUnmanagedDomain: number;
    nonTwHighPrivLogins: number;
    unmanagedVpnMachines?: number;
    /** ⑥ 行動裝置(iOS / Android)台數,不算異常 */
    mobileVpnMachines?: number;
    totalAnomalies: number;
  };
  disabledOrResignedInGroup: {
    objectGuid: string;
    domain: string;
    account: string;
    displayName: string | null;
    department: string | null;
    /** 姓名 / 部門來源:'nana' 由 NaNa 補(AD 空白且帳號是工號)、'ad' AD 原值 */
    personSource?: 'ad' | 'nana' | null;
    ouPath: string;
    reasons: ('disabled' | 'expired' | 'resigned-ou')[];
    groups: VpnSessionGroupRef[];
    lastVpnLoginAt: string | null;
    lastAdLogonAt: string | null;
  }[];
  inactiveMembers: {
    objectGuid: string;
    domain: string;
    account: string;
    displayName: string | null;
    department: string | null;
    /** 姓名 / 部門來源:'nana' 由 NaNa 補(AD 空白且帳號是工號)、'ad' AD 原值 */
    personSource?: 'ad' | 'nana' | null;
    ouPath: string;
    groups: VpnSessionGroupRef[];
    lastVpnLoginAt: string | null;
    inactiveDays: number | null;
    lastAdLogonAt: string | null;
  }[];
  loggedInWithoutVpnGroup: {
    objectGuid: string;
    domain: string;
    account: string;
    displayName: string | null;
    department: string | null;
    /** 姓名 / 部門來源:'nana' 由 NaNa 補(AD 空白且帳號是工號)、'ad' AD 原值 */
    personSource?: 'ad' | 'nana' | null;
    ouPath: string;
    subType: 'no-vpn-group' | 'missing-base-group';
    currentVpnGroups: VpnSessionGroupRef[];
    sessionsCount: number;
    lastLoginAt: string;
    regions: string[];
  }[];
  unknownAdAccounts: {
    account: string;
    accountRaw: string;
    classification: 'unmanaged-domain' | 'not-found';
    detectedDomain: string | null;
    sessionsCount: number;
    lastLoginAt: string;
    regions: string[];
    machines: string[];
  }[];
  nonTwHighPrivLogins: {
    objectGuid: string | null;
    domain: string | null;
    account: string;
    displayName: string | null;
    department: string | null;
    /** 姓名 / 部門來源:'nana' 由 NaNa 補(AD 空白且帳號是工號)、'ad' AD 原值 */
    personSource?: 'ad' | 'nana' | null;
    highPrivGroups: string[];
    sessionsCount: number;
    regions: string[];
    publicIps: string[];
    lastLoginAt: string;
  }[];
  unmanagedVpnMachines?: VpnReviewMachine[];
  /** ⑥ 行動裝置小節(iOS / Android;不在 SmartIT 為正常) */
  mobileVpnMachines?: VpnReviewMachine[];
  meta: VpnDataMeta;
}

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
  unusedMemberCount: number | null;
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
  /** 姓名 / 部門來源:'nana' 由 NaNa 補(AD 空白且帳號是工號)、'ad' AD 原值 */
  personSource?: 'ad' | 'nana' | null;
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
  /** 姓名 / 部門來源:'nana' 由 NaNa 補(AD 空白且帳號是工號)、'ad' AD 原值 */
  personSource?: 'ad' | 'nana' | null;
  ruleName: string;
  action: string;
  logCount: number;
  bytes: number;
  lastBlockedAt: string;
  vpnGroups: VpnSessionGroupRef[];
}

export interface VpnUsageAuditResponse {
  days: number;
  from: string;
  to: string;
  policyAvailable: boolean;
  trafficTtlDays: number | null;
  retentionShorterThanDays: boolean;
  retentionNotice: string | null;
  truncated: boolean;
  unusedAuthorizedIncomplete: boolean;
  truncatedNotice: string | null;
  summary: {
    authorizedGroupsChecked: number;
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
  topAccountRuleUsage: {
    objectGuid: string | null;
    domain: string | null;
    account: string;
    displayName: string | null;
    ruleName: string;
    attributedGroups: { groupGuid: string; name: string }[];
    logCount: number;
    bytes: number;
    lastUsedAt: string;
  }[];
}

export interface VpnConsistencyCheckResponse {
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
  descPolicyMismatch: {
    groupGuid: string;
    domain: string;
    name: string;
    sam: string;
    description: string | null;
    descIpHints: string[];
    paRuleNames: string[];
    policyDestinations: string[];
    memberCount: number;
  }[];
  disabledRuleWithMembers: {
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
  }[];
  membersWithoutRules: {
    groupGuid: string;
    domain: string;
    name: string;
    sam: string;
    kind: 'base' | 'access';
    ouPath: string;
    memberCount: number;
    reason: 'no-pa-rule' | 'all-rules-disabled';
    disabledRuleNames: string[];
  }[];
  groupMappingDiff: {
    available: boolean;
    error: string | null;
    notice: string | null;
    unmappedDomains: string[];
    mappings: {
      name: string;
      disabled: boolean;
      userDomain: string | null;
      serverProfile: string | null;
      includeCount: number;
      mode: 'include-list' | 'all-groups';
    }[];
    paOnly: {
      mappingName: string;
      entryRaw: string;
      extractedName: string;
      detectedDomain: string | null;
      classification: 'not-found' | 'unmanaged-domain';
    }[];
    adOnly: {
      groupGuid: string;
      domain: string;
      name: string;
      sam: string;
      dn: string;
      memberCount: number;
      paRuleNames: string[];
    }[];
  };
}

export interface VpnFailureTopIp {
  publicIp: string;
  region: string;
  failCount: number;
  distinctAccounts: number;
  everSucceeded: boolean;
  suspicious: boolean;
}

export interface VpnFailureItem {
  time: string;
  account?: string;
  accountRaw?: string;
  machine?: string;
  publicIp: string;
  region: string;
  stage: string;
  eventId: string;
  reason?: VpnFailureReason;
  auth?: string;
  error?: string;
  description?: string;
  portal: string;
  nonCompanyAccount: boolean;
}

export interface VpnFailuresData {
  summary: {
    totalFailures: number;
    uniqueIps: number;
    companyFailures: number;
    nonCompanyFailures: number;
    topCountries: { region: string; count: number }[];
  };
  daily: {
    day: string;
    success: number;
    portalAuth: number;
    gatewayAuth: number;
    otherFail: number;
    totalFail: number;
  }[];
  topIps: VpnFailureTopIp[];
  items: VpnFailureItem[];
  total: number;
  page: number;
  pageSize: number;
  meta: VpnDataMeta;
}

export interface VpnDaysData {
  items: {
    day: string;
    status: VpnDayStatus;
    sessionCount: number | null;
    openCount: number | null;
    error: string | null;
    computedAt: string | null;
  }[];
  meta: VpnDataMeta;
}

const TAIPEI_OFFSET_MS = 8 * 3_600_000;
const DAY_MS = 86_400_000;
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

function ymdOfUtc(d: Date): string {
  return d.toISOString().slice(0, 10);
}

/** 取得目前台灣日期 YYYY-MM-DD */
export function taipeiToday(nowMs = Date.now()): string {
  return new Date(nowMs + TAIPEI_OFFSET_MS).toISOString().slice(0, 10);
}

/** 依預設鍵計算 [from, to](台灣日期,含首尾) */
export function computePresetRange(preset: Exclude<VpnPreset, 'custom'>, nowMs = Date.now()): { from: string; to: string } {
  const t = new Date(nowMs + TAIPEI_OFFSET_MS);
  const y = t.getUTCFullYear();
  const m = t.getUTCMonth();
  const d = t.getUTCDate();
  const todayUtc = new Date(Date.UTC(y, m, d));
  const todayStr = ymdOfUtc(todayUtc);

  switch (preset) {
    case 'today':
      return { from: todayStr, to: todayStr };
    case '7d':
      return { from: ymdOfUtc(new Date(todayUtc.getTime() - 6 * DAY_MS)), to: todayStr };
    case '30d':
      return { from: ymdOfUtc(new Date(todayUtc.getTime() - 29 * DAY_MS)), to: todayStr };
    case 'thisMonth':
      return { from: ymdOfUtc(new Date(Date.UTC(y, m, 1))), to: todayStr };
    case 'lastMonth':
      return {
        from: ymdOfUtc(new Date(Date.UTC(y, m - 1, 1))),
        to: ymdOfUtc(new Date(Date.UTC(y, m, 0))),
      };
    case 'thisYear':
      return { from: `${y}-01-01`, to: todayStr };
    case 'lastYear':
      return { from: `${y - 1}-01-01`, to: `${y - 1}-12-31` };
  }
}

/** 計算 [from, to] 天數(格式不合法回 null) */
export function vpnRangeDays(from: string, to: string): number | null {
  if (!DAY_RE.test(from) || !DAY_RE.test(to)) return null;
  const f = Date.parse(`${from}T00:00:00Z`);
  const t = Date.parse(`${to}T00:00:00Z`);
  if (Number.isNaN(f) || Number.isNaN(t)) return null;
  if (new Date(f).toISOString().slice(0, 10) !== from || new Date(t).toISOString().slice(0, 10) !== to) return null;
  return Math.round((t - f) / DAY_MS) + 1;
}

/** 驗證一般查詢期間(格式、順序與上限 92 天;V3-M4) */
export function validateVpnQueryRange(from: string, to: string): string | null {
  const days = vpnRangeDays(from, to);
  if (days === null) return '請輸入正確的日期格式（YYYY-MM-DD）';
  if (days <= 0) return '開始日期不可晚於結束日期';
  if (days > VPN_QUERY_MAX_DAYS) {
    return `一般查詢上限為 ${VPN_QUERY_MAX_DAYS} 天（目前已選擇 ${days} 天）；年度請看管理報告年報或匯出 Excel`;
  }
  return null;
}

/** 驗證 Excel 匯出期間(格式、順序與上限 1 年 / 366 天) */
export function validateVpnExportRange(from: string, to: string): string | null {
  const days = vpnRangeDays(from, to);
  if (days === null) return '請輸入正確的日期格式（YYYY-MM-DD）';
  if (days <= 0) return '開始日期不可晚於結束日期';
  if (days > VPN_EXPORT_MAX_DAYS) return `期間上限為 1 年（${VPN_EXPORT_MAX_DAYS} 天），目前已選擇 ${days} 天，請縮小查詢範圍`;
  return null;
}

/** 相容別名(等同匯出上限 366 天檢查) */
export function validateVpnRange(from: string, to: string): string | null {
  return validateVpnExportRange(from, to);
}

/** 格式化連線時長(秒 → 例 2 小時 15 分 / 45 秒) */
export function formatVpnDuration(sec: number | null): string {
  if (sec === null || sec === undefined) return '—';
  if (sec < 60) return `${sec} 秒`;
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  if (h === 0) return `${m} 分`;
  return m > 0 ? `${h} 小時 ${m} 分` : `${h} 小時`;
}

/** 格式化 ISO 時間為台灣顯示文字 YYYY-MM-DD HH:mm:ss */
export function formatVpnTime(iso: string | null | undefined): string {
  if (!iso) return '—';
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return iso;
  return new Date(ms + TAIPEI_OFFSET_MS).toISOString().slice(0, 19).replace('T', ' ');
}

/** 組合資料不完整提示文字 */
export function vpnIncompleteNotice(meta: VpnDataMeta | null | undefined): string | null {
  if (!meta) return null;
  if (!meta.hasData) {
    const earliest = meta.earliestDay ? `（系統最早紀錄自 ${meta.earliestDay} 起）` : '';
    return `所選期間尚無 VPN 統計資料${earliest}，圖表與指標不以 0 補齊。`;
  }
  if (!meta.incomplete) return null;
  const parts: string[] = [];
  if (meta.partialDays.length) parts.push(`未定案 / 今日即時 ${meta.partialDays.length} 天`);
  if (meta.missingDays.length) parts.push(`缺漏 ${meta.missingDays.length} 天`);
  if (meta.failedDays.length) parts.push(`日結失敗 ${meta.failedDays.length} 天`);
  if (meta.nodataDays.length) parts.push(`無原始資料 ${meta.nodataDays.length} 天`);
  if (meta.failuresUnavailable) parts.push('失敗統計暫時無法取得');
  const openSuffix = meta.openNotCountedNote ? `；${meta.openNotCountedNote}` : '';
  return `本期資料不完整（${parts.join('、')}）：未定案日子將於次日補漏後自動重算，缺漏日在趨勢圖以斷點顯示、不補 0${openSuffix}。`;
}

export const vpnApi = {
  overview: (q: { from: string; to: string; region?: string }) =>
    http.get<VpnOverviewData>('/api/netops/vpn/overview', { query: q }),
  people: (q: { from: string; to: string; region?: string }) =>
    http.get<VpnPeopleData>('/api/netops/vpn/people', { query: q }),
  sessions: (q: {
    from: string;
    to: string;
    account?: string;
    group?: string;
    machine?: string;
    region?: string;
    endReason?: string;
    page?: number;
    pageSize?: number;
    sort?: VpnSessionSort;
  }) => http.get<VpnSessionsPage>('/api/netops/vpn/sessions', { query: q }),
  sessionEvents: (q: { account: string; machine?: string; loginAt: string }) =>
    http.get<{ account: string; machine: string; loginAt: string; events: VpnSessionEvent[] }>('/api/netops/vpn/session-events', { query: q }),
  timeline: (q: { from: string; to: string; accounts?: string; group?: string }) =>
    http.get<VpnTimelineData>('/api/netops/vpn/timeline', { query: q }),
  groups: (q: { from: string; to: string; domain?: string; inactiveDays?: number }) =>
    http.get<VpnGroupsResponse>('/api/netops/vpn/groups', { query: q }),
  groupMembers: (guid: string, q: { from: string; to: string; inactiveDays?: number }) =>
    http.get<VpnGroupMembersResponse>(`/api/netops/vpn/groups/${encodeURIComponent(guid)}/members`, { query: q }),
  permissionReview: (q: { from: string; to: string; domain?: string; inactiveDays?: number }) =>
    http.get<VpnPermissionReviewResponse>('/api/netops/vpn/permission-review', { query: q }),
  usageAudit: (q: { days?: number; domain?: string }) =>
    http.get<VpnUsageAuditResponse>('/api/netops/vpn/usage-audit', { query: q }),
  consistency: (q?: { domain?: string }) =>
    http.get<VpnConsistencyCheckResponse>('/api/netops/vpn/consistency', { query: q }),
  failures: (q: { from: string; to: string; region?: string; ip?: string; nonCompanyOnly?: boolean; page?: number; pageSize?: number }) =>
    http.get<VpnFailuresData>('/api/netops/vpn/failures', { query: q }),
  failureDetails: (q: {
    from: string;
    to: string;
    account?: string;
    region?: string;
    ip?: string;
    nonCompanyOnly?: boolean;
    page?: number;
    pageSize?: number;
  }) => http.get<VpnFailuresData>('/api/netops/vpn/failure-details', { query: q }),
  days: (q: { from: string; to: string }) => http.get<VpnDaysData>('/api/netops/vpn/days', { query: q }),
  exportExcel: (q: { from: string; to: string }) =>
    download('/api/netops/vpn/export.xlsx', q, `vpn-${q.from.replace(/-/g, '')}-${q.to.replace(/-/g, '')}.xlsx`),
};
