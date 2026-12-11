/**
 * VPN 查詢與匯出服務(VP-3;docs/VPN-REPORT-PLAN.md §5、§5.5、§7):
 *   - 過去日子讀 SQL Server netops.vpn_session / vpn_session_day(經 infra/db/vpn-sessions.ts)
 *   - 今天與「目前在線」用 VP-2 配對純函式(pairing.ts)即時配對 ClickHouse pa_globalprotect 事件
 *   - 原始事件、失敗統計與撞密碼排行讀 ClickHouse(經 infra/clickhouse/gp-reader.ts,帶 event_time 範圍 + FINAL + query_params)
 *   - 查無資料或日結未完成時在 meta 明確標示(AGENT.md §5)
 */
import { PassThrough, type Readable } from 'node:stream';
import { AppError } from '../../errors.js';
import { ClickHouseError } from '../../infra/clickhouse/index.js';
import type { ClickHouseReader } from '../../infra/clickhouse/reader.js';
import type { GpFailureDailyRow, GpQueryReader } from '../../infra/clickhouse/gp-reader.js';
import type { AdDirectoryStore } from '../../infra/db/ad-directory.js';
import type { Snapshot as PolicySnapshot } from '../pa-policy/core.js';
import type {
  AccountLastLoginRow,
  EndReason,
  VpnDayRow,
  VpnSessionQueryStore,
  VpnSessionRow,
  VpnSessionSort,
} from '../../infra/db/vpn-sessions.js';
import type { AdDirectoryService, AdVpnDirectorySnapshot } from '../ad-directory/service.js';
import { normalizeComputerName, type SmartItCrossRefSnapshot } from '../endpoints/service.js';
import {
  buildHistoryInfo,
  buildLastLoginByUserGuid,
  computeVpnGroupMembers,
  computeVpnGroupsSummary,
  computeVpnPermissionReview,
  mergeLastLoginMaps,
  resolveAdUserForAccount,
  type VpnGroupMemberDetail,
  type VpnGroupStatsItem,
  type VpnHistoryInfo,
  type VpnPermissionReviewResult,
} from './core/ad-linkage.js';
import {
  computeVpnConsistencyCheck,
  computeVpnUsageAudit,
  type VpnConsistencyCheckResult,
  type VpnUsageAuditResult,
} from './core/usage-consistency.js';
import {
  buildDayStatuses,
  compute15MinConcurrency,
  computeKpiBlock,
  computeOverview,
  computePeople,
  computePeriodBreakdown,
  computePerUserStats,
  computeTimeline,
  shiftDay,
  type VpnDataMeta,
  type VpnDayStatusItem,
  type VpnOverviewResult,
  type VpnPeopleResult,
  type VpnTimelinePerson,
} from './core/analytics.js';
import { buildVpnExcelWorkbook, vpnExcelFilename, writeVpnExcelToStream, type VpnExcelInput } from './core/excel.js';
import { pairSessions, taipeiDay, taipeiDayStart } from './core/pairing.js';
import type { VpnExplainData } from '../ai/core/vpn-explain.js';
import {
  classifyFailureReason,
  cleanPaText,
  formatTaipeiIso,
  isCompanyAccount,
  sanitizeSession,
  type VpnFailureReason,
} from './core/sanitize.js';

const DAY_MS = 86_400_000;
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
/** 一般查詢 API 期間上限(V3-M4):92 天(一季),避免跨年 ClickHouse FINAL + SQL 查詢超過 BFF 10 秒逾時觸發斷路器 */
export const VPN_QUERY_MAX_DAYS = 92;
/** Excel 匯出與每日狀態查詢期間上限:1 年(含閏年 366 天) */
export const VPN_EXPORT_MAX_DAYS = 366;
/** 相容別名(等同匯出上限 366 天) */
export const VPN_MAX_DAYS = VPN_EXPORT_MAX_DAYS;
/** Excel 連線明細工作表筆數上限(V3-M3;超過回 422 NETOPS_VPN_EXPORT_TOO_LARGE) */
export const VPN_EXPORT_MAX_ROWS = 100_000;
/** 人員時間軸最多同時選幾人(企劃 §5.3) */
export const VPN_TIMELINE_MAX_ACCOUNTS = 20;
/** 分頁每頁上限(AGENT.md §8) */
export const VPN_PAGE_MAX = 100;
/** AO-6 V6: VPN 實際使用 vs 授權查詢上限(只讀 ClickHouse 原始 TRAFFIC 表,最多 30 天) */
export const VPN_USAGE_AUDIT_MAX_DAYS = 30;
/** 撞密碼「失敗很多又曾成功」標記門檻 */
export const VPN_SUSPICIOUS_FAIL_MIN = 5;

const VALID_END_REASONS = new Set<EndReason>(['logout', 'expired', 'relogin', 'unknown', 'open']);
const VALID_SORTS = new Set<VpnSessionSort>(['loginAt:desc', 'loginAt:asc', 'durationSec:desc', 'durationSec:asc', 'account:asc', 'account:desc']);

export interface VpnRange {
  from: string;
  to: string;
  days: number;
  fromMs: number;
  toEndMs: number;
}

/** 驗證 YYYY-MM-DD 期間(不合法回 400、超過 maxDays 回 422) */
export function parseVpnRange(from?: string, to?: string, maxDays = VPN_QUERY_MAX_DAYS): VpnRange {
  const f = (from ?? '').trim();
  const t = (to ?? f).trim();
  if (!DAY_RE.test(f) || !DAY_RE.test(t)) {
    throw new AppError(400, 'NETOPS_VPN_INVALID_RANGE', '日期格式必須為 YYYY-MM-DD');
  }
  const fromMs = taipeiDayStart(f);
  const toMs = taipeiDayStart(t);
  if (Number.isNaN(fromMs) || Number.isNaN(toMs) || taipeiDay(fromMs) !== f || taipeiDay(toMs) !== t) {
    throw new AppError(400, 'NETOPS_VPN_INVALID_RANGE', '無效的日期值');
  }
  if (fromMs > toMs) {
    throw new AppError(400, 'NETOPS_VPN_INVALID_RANGE', '開始日期不可晚於結束日期');
  }
  const days = Math.round((toMs - fromMs) / DAY_MS) + 1;
  if (days > maxDays) {
    const msg =
      maxDays >= VPN_EXPORT_MAX_DAYS
        ? `匯出期間上限為 1 年(${maxDays} 天),目前為 ${days} 天`
        : `查詢期間上限為 ${maxDays} 天,目前為 ${days} 天;年度統計請看管理報告年報或匯出 Excel`;
    throw new AppError(422, 'NETOPS_VPN_RANGE_EXCEEDED', msg, {
      maxDays,
      days,
    });
  }
  return { from: f, to: t, days, fromMs, toEndMs: toMs + DAY_MS };
}

function parsePage(page?: number, pageSize?: number): { page: number; pageSize: number } {
  const p = page === undefined ? 1 : Number(page);
  const ps = pageSize === undefined ? 20 : Number(pageSize);
  if (!Number.isInteger(p) || p < 1) throw new AppError(400, 'NETOPS_VPN_INVALID_PAGE', 'page 必須為大於 0 的整數');
  if (!Number.isInteger(ps) || ps < 1 || ps > VPN_PAGE_MAX) {
    throw new AppError(400, 'NETOPS_VPN_INVALID_PAGE', `pageSize 必須介於 1–${VPN_PAGE_MAX}`);
  }
  return { page: p, pageSize: ps };
}

function parseEndReason(v?: string): EndReason | undefined {
  if (!v || !v.trim()) return undefined;
  const r = v.trim() as EndReason;
  if (!VALID_END_REASONS.has(r)) throw new AppError(400, 'NETOPS_VPN_INVALID_FILTER', `不支援的結束原因:${v}`);
  return r;
}

function parseSort(v?: string): VpnSessionSort {
  if (!v || !v.trim()) return 'loginAt:desc';
  const s = v.trim() as VpnSessionSort;
  if (!VALID_SORTS.has(s)) throw new AppError(400, 'NETOPS_VPN_INVALID_SORT', `不支援的排序欄位:${v}`);
  return s;
}

export interface VpnSessionGroupRef {
  groupGuid: string;
  name: string;
  kind: 'base' | 'access';
}

export interface VpnSessionApiItem {
  account: string;
  accountRaw: string;
  name: string;
  department: string;
  machine: string;
  loginDay: string;
  loginAt: string;
  logoutAt: string | null;
  durationSec: number | null;
  endReason: EndReason;
  publicIp: string;
  privateIp: string;
  region: string;
  clientVer: string;
  os: string;
  vpnGroups: VpnSessionGroupRef[];
  /** AO-7 S1: 此連線電腦是否在 SmartIT 納管清單中(SmartIT 不可用或無主機名時為 null) */
  smartItManaged: boolean | null;
  smartItSerial: string | null;
}

/** 匿名失敗事件(V3-M1:不回傳 description / error / auth 原文,僅回傳白名單分類碼 reason) */
export interface VpnFailureItemAnon {
  time: string;
  publicIp: string;
  region: string;
  stage: string;
  eventId: string;
  reason: VpnFailureReason;
  portal: string;
  nonCompanyAccount: boolean;
}

/** 個人明細權限失敗事件(含嘗試帳號、主機與原始錯誤文字) */
export interface VpnFailureItemPersonal extends VpnFailureItemAnon {
  account: string;
  accountRaw: string;
  machine: string;
  auth: string;
  error: string;
  description: string;
}

export interface VpnFailureResponse<TItem> {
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
  topIps: {
    publicIp: string;
    region: string;
    failCount: number;
    distinctAccounts: number;
    everSucceeded: boolean;
    suspicious: boolean;
  }[];
  items: TItem[];
  total: number;
  page: number;
  pageSize: number;
  meta: VpnDataMeta;
}

export interface VpnQueryService {
  days(q: { from?: string; to?: string }): Promise<{ items: VpnDayStatusItem[]; meta: VpnDataMeta }>;
  overview(q: { from?: string; to?: string; region?: string }): Promise<VpnOverviewResult>;
  people(q: { from?: string; to?: string; region?: string }): Promise<VpnPeopleResult>;
  sessions(q: {
    from?: string;
    to?: string;
    account?: string;
    group?: string;
    machine?: string;
    region?: string;
    endReason?: string;
    page?: number;
    pageSize?: number;
    sort?: string;
  }): Promise<{
    items: VpnSessionApiItem[];
    total: number;
    page: number;
    pageSize: number;
    adSynced: boolean;
    smartItAvailable: boolean;
    meta: VpnDataMeta;
  }>;
  sessionEvents(q: { account?: string; machine?: string; loginAt?: string }): Promise<{
    account: string;
    machine: string;
    loginAt: string;
    events: {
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
    }[];
  }>;
  timeline(q: { accounts?: string; group?: string; from?: string; to?: string }): Promise<{
    from: string;
    to: string;
    accounts: string[];
    availableAccounts: string[];
    people: VpnTimelinePerson[];
    group?: { groupGuid: string; name: string; totalMembers: number; truncated: boolean } | null;
    meta: VpnDataMeta;
  }>;
  /** AO-4 V2:VPN 群組總覽清單與使用統計 */
  groups(q: { from?: string; to?: string; domain?: string; inactiveDays?: number }): Promise<{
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
  }>;
  /** AO-4 V2:單一 VPN 群組成員與期間使用狀況 + 期間成員異動 */
  groupMembers(
    groupGuid: string,
    q: { from?: string; to?: string; inactiveDays?: number },
  ): Promise<{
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
  }>;
  /** AO-4 V3:VPN 權限盤點異常清單(①–⑤) */
  permissionReview(q: { from?: string; to?: string; domain?: string; inactiveDays?: number }): Promise<
    VpnPermissionReviewResult & { meta: VpnDataMeta }
  >;
  /** AO-6 V6:VPN 實際使用 vs 授權(ClickHouse 原始 TRAFFIC,最多 30 天) */
  usageAudit(q: { days?: number; domain?: string }): Promise<VpnUsageAuditResult>;
  /** AO-6 V7:VPN 設定一致性檢查(AD 說明 / 停用規則 / 無規則群組 / PA Group Mapping) */
  consistency(q: { domain?: string }): Promise<VpnConsistencyCheckResult>;
  failures(q: {
    from?: string;
    to?: string;
    region?: string;
    ip?: string;
    nonCompanyOnly?: boolean;
    page?: number;
    pageSize?: number;
  }): Promise<VpnFailureResponse<VpnFailureItemAnon>>;
  failureDetails(q: {
    from?: string;
    to?: string;
    account?: string;
    region?: string;
    ip?: string;
    nonCompanyOnly?: boolean;
    page?: number;
    pageSize?: number;
  }): Promise<VpnFailureResponse<VpnFailureItemPersonal>>;
  /** VP-6:供 POST /ai/explanations(kind: 'vpn')使用,只查彙整統計,完全不讀原始事件列與帳號 */
  failuresForAi(q: { from?: string; to?: string; region?: string }): Promise<VpnExplainData>;
  exportExcel(q: {
    from?: string;
    to?: string;
  }): Promise<{ filename: string; buffer: Buffer }>;
  exportExcelStream(q: {
    from?: string;
    to?: string;
  }): Promise<{ filename: string; stream: Readable }>;
}

const toApiSession = (
  s: VpnSessionRow,
  ad?: AdVpnDirectorySnapshot | null,
  smartIt?: SmartItCrossRefSnapshot | null,
): VpnSessionApiItem => {
  const c = sanitizeSession(s);
  const resolved = ad?.synced ? resolveAdUserForAccount(ad, c.account, c.accountRaw) : null;
  const adUser = resolved?.user ?? undefined;
  const vpnGroups: VpnSessionGroupRef[] =
    ad?.synced && adUser
      ? (ad.vpnGroupsByUserGuid.get(adUser.objectGuid.toLowerCase()) ?? []).map((g) => ({
          groupGuid: g.groupGuid,
          name: g.name,
          kind: g.kind,
        }))
      : [];
  const normMachine = normalizeComputerName(c.machine);
  const smartItHit = smartIt?.available && normMachine ? smartIt.byName.get(normMachine) ?? null : null;
  const smartItManaged = smartIt?.available && normMachine ? Boolean(smartItHit) : null;
  return {
    account: c.account,
    accountRaw: c.accountRaw,
    name: adUser?.displayName ?? adUser?.name ?? '',
    department: adUser?.department ?? '',
    machine: c.machine,
    loginDay: c.loginDay,
    loginAt: formatTaipeiIso(c.loginAt),
    logoutAt: c.logoutAt !== null ? formatTaipeiIso(c.logoutAt) : null,
    durationSec: c.durationSec,
    endReason: c.endReason,
    publicIp: c.publicIp,
    privateIp: c.privateIp,
    region: c.region,
    clientVer: c.clientVer,
    os: c.os,
    vpnGroups,
    smartItManaged,
    smartItSerial: smartItHit?.serial ?? null,
  };
};

function matchesFilter(
  s: VpnSessionRow,
  f: { account?: string; accounts?: ReadonlySet<string>; machine?: string; region?: string; endReason?: EndReason },
): boolean {
  if (f.account) {
    const q = f.account.trim().toLowerCase();
    if (!s.account.toLowerCase().includes(q) && !s.accountRaw.toLowerCase().includes(q)) return false;
  }
  if (f.accounts !== undefined && !f.accounts.has(s.account.toUpperCase())) return false;
  if (f.machine && !s.machine.toLowerCase().includes(f.machine.trim().toLowerCase())) return false;
  if (f.region && s.region !== f.region.trim()) return false;
  if (f.endReason && s.endReason !== f.endReason) return false;
  return true;
}

function sortSessionsInMem(list: VpnSessionRow[], sort: VpnSessionSort): VpnSessionRow[] {
  const cmpStr = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
  return [...list].sort((a, b) => {
    switch (sort) {
      case 'loginAt:asc':
        return a.loginAt - b.loginAt || cmpStr(a.account, b.account) || cmpStr(a.machine, b.machine);
      case 'durationSec:desc': {
        if (a.durationSec === null && b.durationSec === null) return b.loginAt - a.loginAt;
        if (a.durationSec === null) return 1;
        if (b.durationSec === null) return -1;
        return b.durationSec - a.durationSec || b.loginAt - a.loginAt;
      }
      case 'durationSec:asc': {
        if (a.durationSec === null && b.durationSec === null) return b.loginAt - a.loginAt;
        if (a.durationSec === null) return 1;
        if (b.durationSec === null) return -1;
        return a.durationSec - b.durationSec || b.loginAt - a.loginAt;
      }
      case 'account:asc':
        return cmpStr(a.account, b.account) || b.loginAt - a.loginAt;
      case 'account:desc':
        return cmpStr(b.account, a.account) || b.loginAt - a.loginAt;
      case 'loginAt:desc':
      default:
        return b.loginAt - a.loginAt || cmpStr(a.account, b.account) || cmpStr(a.machine, b.machine);
    }
  });
}

export function createVpnQueryService(deps: {
  store: VpnSessionQueryStore | null;
  reader: GpQueryReader | null;
  chReader?: Partial<Pick<ClickHouseReader, 'vpnTrafficByUserRule'>> | null;
  adDirectory?: AdDirectoryService | null;
  adDirStore?: AdDirectoryStore | null;
  policySnapshot?: (() => Promise<PolicySnapshot | null>) | null;
  smartItCrossRef?: (() => Promise<SmartItCrossRefSnapshot>) | null;
  trafficTtlDays?: number | null;
  now?: () => number;
  log?: { warn(o: object, m: string): void };
  exportMaxRows?: number;
}): VpnQueryService {
  const now = deps.now ?? Date.now;
  const exportMaxRows = deps.exportMaxRows ?? VPN_EXPORT_MAX_ROWS;

  async function safeAdSnapshot(domain?: string): Promise<AdVpnDirectorySnapshot | null> {
    if (!deps.adDirectory) return null;
    try {
      return await deps.adDirectory.getVpnDirectorySnapshot(domain);
    } catch {
      return null;
    }
  }

  async function requireSyncedAdSnapshot(domain?: string): Promise<AdVpnDirectorySnapshot> {
    if (!deps.adDirectory) {
      throw new AppError(424, 'NETOPS_AD_DIRECTORY_NOT_SYNCED', 'AD 目錄同步服務尚未啟用');
    }
    const snap = await deps.adDirectory.getVpnDirectorySnapshot(domain);
    if (!snap.synced) {
      throw new AppError(424, 'NETOPS_AD_DIRECTORY_NOT_SYNCED', '尚無任何 AD 目錄同步快照');
    }
    return snap;
  }

  /** 依 GUID 或名稱 / sam 查找 VPN 群組(找不到回 null) */
  function findVpnGroupInSnap(ad: AdVpnDirectorySnapshot, ref: string) {
    const key = ref.trim().toLowerCase();
    if (!key) return null;
    const byGuid = ad.vpnGroupsByGuid.get(key);
    if (byGuid) return byGuid;
    return (
      ad.vpnGroups.find((g) => g.sam.toLowerCase() === key || g.name.toLowerCase() === key) ?? null
    );
  }

  function parseInactiveDays(raw: number | undefined, fallback: number): number {
    if (raw === undefined) return fallback;
    const n = Number(raw);
    if (!Number.isInteger(n) || n < 30 || n > 3650) {
      throw new AppError(400, 'VALIDATION_FAILED', 'inactiveDays 必須為 30–3650 的整數');
    }
    return n;
  }

  /** 查詢近 inactiveDays 天(含今天即時)各帳號最後成功登入時間 + 最早 VPN 紀錄日(S1:用 -inactiveDays 與 cutoff 一致;M3:保留 accountRaw) */
  async function loadLastLoginAndHistory(
    today: string,
    nowMs: number,
    inactiveDays: number,
    ad: AdVpnDirectorySnapshot,
  ) {
    const sinceDay = shiftDay(today, -inactiveDays);
    let dbLastLoginRows: AccountLastLoginRow[] = [];
    let dbLastLoginMap = new Map<string, number>();
    let earliestDbDay: string | null = null;
    if (deps.store) {
      if (deps.store.readAccountLastLoginRows) {
        dbLastLoginRows = await deps.store.readAccountLastLoginRows(sinceDay);
      } else if (deps.store.readAccountLastLogin) {
        dbLastLoginMap = await deps.store.readAccountLastLogin(sinceDay);
        dbLastLoginRows = [...dbLastLoginMap.entries()].map(([account, lastLoginAt]) => ({
          account,
          accountRaw: '',
          lastLoginAt,
        }));
      } else {
        // 相容只實作 readSessions 的測試假物件(同時保留 accountRaw 以利 M3 跨網域判斷)
        const pastTo = shiftDay(today, -1);
        if (sinceDay <= pastTo) {
          const rows = await deps.store.readSessions({ fromDay: sinceDay, toDay: pastTo });
          const byKey = new Map<string, AccountLastLoginRow>();
          for (const row of rows) {
            if (row.endReason === 'unknown') continue;
            const acc = row.account.toUpperCase();
            const key = `${acc}|${row.accountRaw}`;
            const prev = byKey.get(key);
            if (!prev || row.loginAt > prev.lastLoginAt) {
              byKey.set(key, { account: acc, accountRaw: row.accountRaw, lastLoginAt: row.loginAt });
            }
            const prevAcc = dbLastLoginMap.get(acc);
            if (prevAcc === undefined || row.loginAt > prevAcc) dbLastLoginMap.set(acc, row.loginAt);
          }
          dbLastLoginRows = [...byKey.values()];
        }
      }
      if (deps.store.readEarliestDay) {
        earliestDbDay = await deps.store.readEarliestDay();
      }
    }
    const live = await loadTodayLive(today, nowMs);
    const liveSessions = live.ok ? live.todaySessions : [];
    const lastLoginByUserGuid = buildLastLoginByUserGuid(ad, dbLastLoginRows, liveSessions);
    const merged = mergeLastLoginMaps(dbLastLoginMap, liveSessions);
    const earliestClickhouseDay = await safeEarliestDay();
    const earliestVpnDay =
      earliestDbDay && earliestClickhouseDay
        ? earliestDbDay < earliestClickhouseDay
          ? earliestDbDay
          : earliestClickhouseDay
        : (earliestDbDay ?? earliestClickhouseDay);
    const historyInfo = buildHistoryInfo(earliestVpnDay, today, inactiveDays);
    return { lastLoginByUserGuid, lastLoginByAccount: merged, historyInfo };
  }

  function needStore(): VpnSessionQueryStore {
    if (!deps.store) throw new AppError(424, 'NETOPS_DB_UNAVAILABLE', '尚未設定 NetOps 資料庫(SQL Server),無法查詢 VPN 歷史連線紀錄');
    return deps.store;
  }

  function needReader(): GpQueryReader {
    if (!deps.reader) throw new AppError(503, 'NETOPS_CLICKHOUSE_UNAVAILABLE', '尚未設定 ClickHouse,無法查詢 GlobalProtect 事件');
    return deps.reader;
  }

  async function withClickHouse<T>(run: () => Promise<T>): Promise<T> {
    try {
      return await run();
    } catch (err) {
      if (err instanceof AppError) throw err;
      if (err instanceof ClickHouseError || (err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError'))) {
        throw Object.assign(new AppError(503, 'NETOPS_CLICKHOUSE_UNAVAILABLE', 'ClickHouse 查詢失敗或逾時,請稍後再試'), { cause: err });
      }
      throw err;
    }
  }

  async function safePolicySnapshot(): Promise<PolicySnapshot | null> {
    if (!deps.policySnapshot) return null;
    try {
      return await deps.policySnapshot();
    } catch {
      return null;
    }
  }

  async function safeSmartItCrossRef(): Promise<SmartItCrossRefSnapshot> {
    if (!deps.smartItCrossRef) {
      return {
        available: false,
        reason: 'disabled',
        notice: '尚未設定 SmartIT 資料庫連線，無法執行 SmartIT 交叉比對',
        generatedAt: null,
        byName: new Map(),
        endpoints: [],
      };
    }
    try {
      return await deps.smartItCrossRef();
    } catch {
      return {
        available: false,
        reason: 'unavailable',
        notice: 'SmartIT 無法連線，僅 SmartIT 交叉比對項目暫時無法顯示',
        generatedAt: null,
        byName: new Map(),
        endpoints: [],
      };
    }
  }

  /** 即時配對今天的連線(從昨天 00:00 讀起以補上跨夜仍在線的連線) */
  async function loadTodayLive(today: string, nowMs: number): Promise<{
    ok: boolean;
    todaySessions: VpnSessionRow[];
    openNow: VpnSessionRow[];
  }> {
    if (!deps.reader) return { ok: false, todaySessions: [], openNow: [] };
    try {
      const todayStart = taipeiDayStart(today);
      const yestStart = todayStart - DAY_MS;
      const events = await deps.reader.sessionEvents(yestStart, nowMs);
      const paired = pairSessions(events, { until: nowMs }).map((s) =>
        sanitizeSession({ ...s, loginDay: taipeiDay(s.loginAt) }),
      );
      const todaySessions = paired.filter((s) => s.loginAt >= todayStart && s.loginAt < todayStart + DAY_MS);
      const openNow = paired.filter((s) => s.endReason === 'open');
      return { ok: true, todaySessions, openNow };
    } catch (err) {
      deps.log?.warn({ err: (err as Error)?.message }, '即時讀取今天 GlobalProtect 事件失敗');
      return { ok: false, todaySessions: [], openNow: [] };
    }
  }

  async function safeEarliestMs(): Promise<number | null> {
    if (!deps.reader) return null;
    try {
      return await deps.reader.earliest();
    } catch {
      return null;
    }
  }

  async function safeEarliestDay(): Promise<string | null> {
    const ms = await safeEarliestMs();
    return ms !== null ? taipeiDay(ms) : null;
  }

  async function safeFailureDaily(fromMs: number, toEndMs: number): Promise<{ rows: GpFailureDailyRow[]; unavailable: boolean }> {
    if (!deps.reader) return { rows: [], unavailable: true };
    try {
      const rows = await deps.reader.failureDailyStats(fromMs, toEndMs);
      return { rows, unavailable: false };
    } catch (err) {
      deps.log?.warn({ err: (err as Error)?.message }, '讀取 GlobalProtect 每日失敗統計失敗');
      return { rows: [], unavailable: true };
    }
  }

  /** 載入一個期間所需的日結狀態、連線紀錄(含必要時的今天即時配對)與目前在線清單 */
  async function loadPeriodData(
    r: VpnRange,
    opts: {
      includePrevDay?: boolean;
      account?: string;
      accounts?: readonly string[];
      machine?: string;
      region?: string;
      endReason?: EndReason;
      maxRows?: number;
    } = {},
  ) {
    const nowMs = now();
    const today = taipeiDay(nowMs);
    const includesToday = r.from <= today && r.to >= today;
    const needsPastDb = r.from < today;

    let dbDays: VpnDayRow[] = [];
    let dbSessions: VpnSessionRow[] = [];
    let dbHitMaxRows = false;
    if (needsPastDb) {
      const store = needStore();
      const pastTo = r.to < today ? r.to : shiftDay(today, -1);
      [dbDays, dbSessions] = await Promise.all([
        store.readDays(r.from, pastTo),
        store.readSessions({
          fromDay: r.from,
          toDay: pastTo,
          includePrevDay: opts.includePrevDay,
          account: opts.account,
          accounts: opts.accounts,
          machine: opts.machine,
          region: opts.region,
          endReason: opts.endReason,
          maxRows: opts.maxRows,
        }),
      ]);
      if (opts.maxRows !== undefined && dbSessions.length >= opts.maxRows) {
        dbHitMaxRows = true;
      }
      dbSessions = dbSessions.map(sanitizeSession);
    }

    let todayLiveOk = false;
    let todayOpenSessions: VpnSessionRow[] | null = null;
    let liveTodaySessions: VpnSessionRow[] = [];
    if (includesToday) {
      if (!needsPastDb && !deps.reader) {
        needReader(); // 只查今天但沒 ClickHouse → 明確回 503
      }
      const live = await loadTodayLive(today, nowMs);
      todayLiveOk = live.ok;
      if (!needsPastDb && !live.ok) {
        throw new AppError(503, 'NETOPS_CLICKHOUSE_UNAVAILABLE', 'ClickHouse 暫時無法連線,無法讀取今天的 VPN 即時資料');
      }
      if (live.ok) {
        const filterObj = {
          account: opts.account,
          accounts: opts.accounts ? new Set(opts.accounts.map((a) => a.toUpperCase())) : undefined,
          machine: opts.machine,
          region: opts.region,
          endReason: opts.endReason,
        };
        liveTodaySessions = live.todaySessions.filter((s) => matchesFilter(s, filterObj));
        todayOpenSessions = live.openNow.filter((s) => matchesFilter(s, filterObj));
      }
    }

    const earliestMs = await safeEarliestMs();
    const earliestDay = earliestMs !== null ? taipeiDay(earliestMs) : null;
    const todayDataAvailable = earliestMs !== null || liveTodaySessions.length > 0 || (todayOpenSessions?.length ?? 0) > 0;
    const { items: dayStatuses, validDays, meta } = buildDayStatuses(
      r.from,
      r.to,
      dbDays,
      today,
      todayLiveOk,
      earliestDay,
      false,
      todayDataAvailable,
    );
    if (!meta.todayLive) {
      todayOpenSessions = null;
    }
    const hasPriorValidDay = dayStatuses.some((d) => d.day < today && (d.status === 'final' || d.status === 'partial'));
    const minValidMs = !hasPriorValidDay && earliestMs !== null && earliestDay === today ? earliestMs : null;
    const sessions = [...dbSessions, ...liveTodaySessions];
    return { nowMs, today, dayStatuses, validDays, meta, sessions, todayOpenSessions, dbHitMaxRows, minValidMs };
  }

  /** 載入上一期資料(用於 G1 與 Excel 摘要比較) */
  async function loadPrevPeriod(r: VpnRange, today: string, region?: string) {
    if (!deps.store) return null;
    const prevFrom = shiftDay(r.from, -r.days);
    const prevTo = shiftDay(r.from, -1);
    if (prevTo >= today) return null;
    const [prevDays, prevSessions, prevFails] = await Promise.all([
      deps.store.readDays(prevFrom, prevTo),
      deps.store.readSessions({ fromDay: prevFrom, toDay: prevTo, includePrevDay: true, region }),
      safeFailureDaily(taipeiDayStart(prevFrom), taipeiDayStart(prevTo) + DAY_MS),
    ]);
    const { validDays } = buildDayStatuses(prevFrom, prevTo, prevDays, today, false, null, prevFails.unavailable);
    return {
      from: prevFrom,
      to: prevTo,
      sessions: prevSessions.map(sanitizeSession),
      validDays,
      failures: prevFails.unavailable ? null : prevFails.rows.reduce((acc, row) => acc + row.totalFail, 0),
    };
  }

  function applyFailuresUnavailable(meta: VpnDataMeta, unavailable: boolean): VpnDataMeta {
    if (!unavailable) return meta;
    return { ...meta, failuresUnavailable: true, incomplete: true };
  }

  async function queryFailuresCore(q: {
    from?: string;
    to?: string;
    account?: string;
    region?: string;
    ip?: string;
    nonCompanyOnly?: boolean;
    page?: number;
    pageSize?: number;
  }) {
    const r = parseVpnRange(q.from, q.to);
    const { page, pageSize } = parsePage(q.page, q.pageSize);
    const reader = needReader();
    const nowMs = now();
    const today = taipeiDay(nowMs);

    const [summary, dailyRaw, topIpsRaw, pageRes, earliestMs, dbDays] = await withClickHouse(() =>
      Promise.all([
        reader.failureSummary(r.fromMs, r.toEndMs, { region: q.region, ip: q.ip }),
        reader.failureDailyStats(r.fromMs, r.toEndMs),
        reader.failureTopIps(r.fromMs, r.toEndMs, { limit: 10, region: q.region }),
        reader.failureEventsPage({
          fromMs: r.fromMs,
          toMs: r.toEndMs,
          account: q.account,
          region: q.region,
          ip: q.ip,
          nonCompanyOnly: q.nonCompanyOnly,
          page,
          pageSize,
        }),
        reader.earliest().catch(() => null),
        deps.store && r.from < today ? deps.store.readDays(r.from, r.to < today ? r.to : shiftDay(today, -1)).catch(() => []) : Promise.resolve([]),
      ]),
    );

    const earliestDay = earliestMs !== null ? taipeiDay(earliestMs) : null;
    const todayDataAvailable = earliestMs !== null || summary.totalFailures > 0 || dailyRaw.length > 0;
    const { meta } = buildDayStatuses(r.from, r.to, dbDays, today, true, earliestDay, false, todayDataAvailable);
    if (summary.totalFailures > 0 || dailyRaw.length > 0) meta.hasData = true;

    const topIps = topIpsRaw.map((ip) => ({
      publicIp: cleanPaText(ip.publicIp),
      region: cleanPaText(ip.region),
      failCount: ip.failCount,
      distinctAccounts: ip.distinctAccounts,
      everSucceeded: ip.everSucceeded,
      suspicious: ip.everSucceeded && ip.failCount >= VPN_SUSPICIOUS_FAIL_MIN,
    }));

    const daily = dailyRaw.map((d) => ({
      day: d.day,
      success: d.loginSuccess,
      portalAuth: d.portalAuth,
      gatewayAuth: d.gatewayAuth,
      otherFail: d.otherFail,
      totalFail: d.totalFail,
    }));

    return { summary, daily, topIps, pageRes, page, pageSize, meta };
  }

  return {
    async days(q) {
      const r = parseVpnRange(q.from, q.to, VPN_EXPORT_MAX_DAYS);
      const nowMs = now();
      const today = taipeiDay(nowMs);
      const needsPastDb = r.from < today;
      const dbDays = needsPastDb ? await needStore().readDays(r.from, r.to < today ? r.to : shiftDay(today, -1)) : [];
      const earliestMs = await safeEarliestMs();
      const earliestDay = earliestMs !== null ? taipeiDay(earliestMs) : null;
      const { items, meta } = buildDayStatuses(r.from, r.to, dbDays, today, Boolean(deps.reader), earliestDay, false, earliestMs !== null);
      return { items, meta };
    },

    async overview(q) {
      const r = parseVpnRange(q.from, q.to, VPN_QUERY_MAX_DAYS);
      const region = q.region?.trim() || undefined;
      const [cur, failRes] = await Promise.all([
        loadPeriodData(r, { includePrevDay: true, region }),
        safeFailureDaily(r.fromMs, r.toEndMs),
      ]);
      const prev = await loadPrevPeriod(r, cur.today, region);
      const meta = applyFailuresUnavailable(cur.meta, failRes.unavailable);
      return computeOverview({
        from: r.from,
        to: r.to,
        today: cur.today,
        nowMs: cur.nowMs,
        sessions: cur.sessions,
        dayStatuses: cur.dayStatuses,
        validDays: cur.validDays,
        meta,
        failureDaily: failRes.rows,
        failuresUnavailable: failRes.unavailable,
        todayOpenSessions: cur.todayOpenSessions,
        minValidMs: cur.minValidMs,
        prev,
      });
    },

    async people(q) {
      const r = parseVpnRange(q.from, q.to, VPN_QUERY_MAX_DAYS);
      const region = q.region?.trim() || undefined;
      const [cur, ad] = await Promise.all([
        loadPeriodData(r, { includePrevDay: true, region }),
        safeAdSnapshot(),
      ]);
      const base = computePeople({
        from: r.from,
        to: r.to,
        sessions: cur.sessions,
        validDays: cur.validDays,
        todayOpenSessions: cur.todayOpenSessions,
        meta: cur.meta,
      });
      if (!ad?.synced) return base;
      const latestRawByAcc = new Map<string, string>();
      for (const s of [...cur.sessions, ...(cur.todayOpenSessions ?? [])]) {
        const key = s.account.toUpperCase();
        if (s.accountRaw) latestRawByAcc.set(key, s.accountRaw);
      }
      const fillName = (acc: string) => {
        const { user: u } = resolveAdUserForAccount(ad, acc, latestRawByAcc.get(acc.toUpperCase()));
        return { name: u?.displayName ?? u?.name ?? '', department: u?.department ?? '' };
      };
      return {
        ...base,
        topUsers: base.topUsers.map((u) => ({ ...u, ...fillName(u.account) })),
        onlineList: base.onlineList.map((u) => ({ ...u, ...fillName(u.account) })),
      };
    },

    async sessions(q) {
      const r = parseVpnRange(q.from, q.to, VPN_QUERY_MAX_DAYS);
      const { page, pageSize } = parsePage(q.page, q.pageSize);
      const endReason = parseEndReason(q.endReason);
      const sort = parseSort(q.sort);
      const nowMs = now();
      const today = taipeiDay(nowMs);
      const includesToday = r.from <= today && r.to >= today;
      const needsPastDb = r.from < today;

      const groupRef = q.group?.trim() || '';
      const [ad, smartIt] = await Promise.all([
        groupRef ? requireSyncedAdSnapshot() : safeAdSnapshot(),
        safeSmartItCrossRef(),
      ]);
      let groupAccounts: string[] | undefined;
      let groupAccountsSet: Set<string> | undefined;
      if (groupRef) {
        const matched = findVpnGroupInSnap(ad!, groupRef);
        if (!matched) {
          throw new AppError(404, 'NETOPS_AD_OBJECT_NOT_FOUND', `找不到指定的 VPN 群組:${groupRef}`);
        }
        groupAccountsSet = ad!.memberSamsByVpnGroup.get(matched.groupGuid) ?? new Set<string>();
        groupAccounts = [...groupAccountsSet];
      }

      if (!includesToday) {
        const store = needStore();
        const [pageRes, dbDays, earliestDay] = await Promise.all([
          groupAccounts !== undefined && groupAccounts.length === 0
            ? Promise.resolve({ items: [] as VpnSessionRow[], total: 0 })
            : store.querySessionsPage({
                fromDay: r.from,
                toDay: r.to,
                account: q.account,
                accounts: groupAccounts,
                machine: q.machine,
                region: q.region,
                endReason,
                page,
                pageSize,
                sort,
              }),
          store.readDays(r.from, r.to),
          safeEarliestDay(),
        ]);
        const { meta } = buildDayStatuses(r.from, r.to, dbDays, today, false, earliestDay);
        return {
          items: pageRes.items.map((s) => toApiSession(s, ad, smartIt)),
          total: pageRes.total,
          page,
          pageSize,
          adSynced: Boolean(ad?.synced),
          smartItAvailable: smartIt.available,
          meta,
        };
      }

      // 含今天:即時配對今天資料 + SQL 端只抓本頁所需區段(V3-M3,不整段載入歷史)
      if (!needsPastDb && !deps.reader) {
        needReader();
      }
      const live = await loadTodayLive(today, nowMs);
      if (!needsPastDb && !live.ok) {
        throw new AppError(503, 'NETOPS_CLICKHOUSE_UNAVAILABLE', 'ClickHouse 暫時無法連線,無法讀取今天的 VPN 即時資料');
      }
      const filterObj = {
        account: q.account,
        accounts: groupAccountsSet,
        machine: q.machine,
        region: q.region,
        endReason,
      };
      const liveFiltered = live.ok ? live.todaySessions.filter((s) => matchesFilter(s, filterObj)) : [];
      const start = (page - 1) * pageSize;

      if (!needsPastDb) {
        const earliestDay = await safeEarliestDay();
        const todayDataAvailable = earliestDay !== null || live.todaySessions.length > 0 || live.openNow.length > 0;
        const { meta } = buildDayStatuses(r.from, r.to, [], today, live.ok, earliestDay, false, todayDataAvailable);
        const sorted = sortSessionsInMem(liveFiltered, sort);
        return {
          items: sorted.slice(start, start + pageSize).map((s) => toApiSession(s, ad, smartIt)),
          total: sorted.length,
          page,
          pageSize,
          adSynced: Boolean(ad?.synced),
          smartItAvailable: smartIt.available,
          meta,
        };
      }

      const store = needStore();
      const pastTo = shiftDay(today, -1);
      const pastFilter = {
        fromDay: r.from,
        toDay: pastTo,
        account: q.account,
        accounts: groupAccounts,
        machine: q.machine,
        region: q.region,
        endReason,
        sort,
      };
      const fetchPastSlice = async (offset: number, limit: number): Promise<{ items: VpnSessionRow[]; total: number }> => {
        if (groupAccounts !== undefined && groupAccounts.length === 0) return { items: [], total: 0 };
        const safeLimit = Math.max(1, limit);
        if (store.querySessionsSlice) {
          return store.querySessionsSlice(pastFilter, offset, safeLimit);
        }
        // 相容只實作 querySessionsPage 的測試替身
        const res = await store.querySessionsPage({ ...pastFilter, page: 1, pageSize: offset + safeLimit });
        return { items: res.items.slice(offset, offset + safeLimit), total: res.total };
      };

      const [dbDays, earliestDay] = await Promise.all([store.readDays(r.from, pastTo), safeEarliestDay()]);
      const todayDataAvailable = earliestDay !== null || live.todaySessions.length > 0 || live.openNow.length > 0;
      const { meta } = buildDayStatuses(r.from, r.to, dbDays, today, live.ok, earliestDay, false, todayDataAvailable);

      if (sort === 'loginAt:desc') {
        const liveSorted = sortSessionsInMem(liveFiltered, 'loginAt:desc');
        const liveSlice = liveSorted.slice(start, start + pageSize);
        const remaining = pageSize - liveSlice.length;
        const pastOffset = Math.max(0, start - liveSorted.length);
        const pastRes = await fetchPastSlice(pastOffset, Math.max(remaining, 1));
        const pastItems = remaining > 0 ? pastRes.items.slice(0, remaining) : [];
        return {
          items: [...liveSlice, ...pastItems].map((s) => toApiSession(s, ad, smartIt)),
          total: liveSorted.length + pastRes.total,
          page,
          pageSize,
          adSynced: Boolean(ad?.synced),
          smartItAvailable: smartIt.available,
          meta,
        };
      }

      if (sort === 'loginAt:asc') {
        const liveSorted = sortSessionsInMem(liveFiltered, 'loginAt:asc');
        const pastRes = await fetchPastSlice(start, pageSize);
        const remaining = pageSize - pastRes.items.length;
        const liveStart = Math.max(0, start - pastRes.total);
        const liveSlice = remaining > 0 ? liveSorted.slice(liveStart, liveStart + remaining) : [];
        return {
          items: [...pastRes.items, ...liveSlice].map((s) => toApiSession(s, ad, smartIt)),
          total: pastRes.total + liveSorted.length,
          page,
          pageSize,
          adSynced: Boolean(ad?.synced),
          smartItAvailable: smartIt.available,
          meta,
        };
      }

      // durationSec:* / account:* 只需從 SQL 取前 start + pageSize 筆即可與今天合併出精確該頁
      const pastRes = await fetchPastSlice(0, start + pageSize);
      const merged = sortSessionsInMem([...pastRes.items.map(sanitizeSession), ...liveFiltered], sort);
      return {
        items: merged.slice(start, start + pageSize).map((s) => toApiSession(s, ad, smartIt)),
        total: pastRes.total + liveFiltered.length,
        page,
        pageSize,
        adSynced: Boolean(ad?.synced),
        smartItAvailable: smartIt.available,
        meta,
      };
    },

    async sessionEvents(q) {
      const account = (q.account ?? '').trim().toUpperCase();
      if (!account || account.length > 256) {
        throw new AppError(400, 'NETOPS_VPN_INVALID_FILTER', '必須提供有效帳號 account');
      }
      const machine = (q.machine ?? '').trim();
      const loginAtStr = (q.loginAt ?? '').trim();
      const loginMs = /^\d{10,13}$/.test(loginAtStr)
        ? loginAtStr.length === 10
          ? Number(loginAtStr) * 1000
          : Number(loginAtStr)
        : Date.parse(loginAtStr);
      if (!loginAtStr || Number.isNaN(loginMs)) {
        throw new AppError(400, 'NETOPS_VPN_INVALID_FILTER', 'loginAt 必須為有效 ISO 時間');
      }
      const reader = needReader();
      const fromMs = loginMs - 15 * 60_000;
      const toMs = Math.min(loginMs + 25 * 3_600_000, now() + 60_000);
      const raw = await withClickHouse(() => reader.rawEventsForSession({ account, machine, fromMs, toMs, limit: 200 }));
      return {
        account: cleanPaText(account),
        machine: cleanPaText(machine),
        loginAt: formatTaipeiIso(loginMs),
        events: raw.map((e) => ({
          time: formatTaipeiIso(e.time),
          account: cleanPaText(e.account),
          accountRaw: cleanPaText(e.accountRaw),
          machine: cleanPaText(e.machine),
          eventId: cleanPaText(e.eventId),
          stage: cleanPaText(e.stage),
          status: cleanPaText(e.status),
          publicIp: cleanPaText(e.publicIp),
          privateIp: cleanPaText(e.privateIp),
          region: cleanPaText(e.region),
          clientVer: cleanPaText(e.clientVer),
          os: cleanPaText(e.os),
          auth: cleanPaText(e.auth),
          error: cleanPaText(e.error),
          description: cleanPaText(e.description),
          portal: cleanPaText(e.portal),
        })),
      };
    },

    async timeline(q) {
      const r = parseVpnRange(q.from, q.to);
      const requested = (q.accounts ?? '')
        .split(',')
        .map((s) => s.trim().toUpperCase())
        .filter(Boolean);
      const uniqueRequested = [...new Set(requested)];
      if (uniqueRequested.length > VPN_TIMELINE_MAX_ACCOUNTS) {
        throw new AppError(400, 'NETOPS_VPN_TOO_MANY_ACCOUNTS', `人員時間軸最多同時查詢 ${VPN_TIMELINE_MAX_ACCOUNTS} 人`, {
          max: VPN_TIMELINE_MAX_ACCOUNTS,
          count: uniqueRequested.length,
        });
      }

      const groupRef = q.group?.trim() || '';
      const [cur, ad] = await Promise.all([
        loadPeriodData(r, { includePrevDay: true }),
        groupRef ? requireSyncedAdSnapshot() : safeAdSnapshot(),
      ]);
      const perUser = computePerUserStats(cur.sessions, r.from, r.to, cur.validDays);
      const perUserHours = new Map(perUser.map((u) => [u.account.toUpperCase(), u.totalHours]));
      const availableAccounts = perUser.map((u) => u.account).slice(0, 200);

      let targetAccounts = uniqueRequested;
      let groupInfo: { groupGuid: string; name: string; totalMembers: number; truncated: boolean } | null = null;
      if (groupRef && ad) {
        const matched = findVpnGroupInSnap(ad, groupRef);
        if (!matched) {
          throw new AppError(404, 'NETOPS_AD_OBJECT_NOT_FOUND', `找不到指定的 VPN 群組:${groupRef}`);
        }
        const memberSams = [...(ad.memberSamsByVpnGroup.get(matched.groupGuid) ?? new Set<string>())];
        // 依本期時數高到低排序,確保前 20 人優先顯示有活動的成員
        memberSams.sort((a, b) => (perUserHours.get(b) ?? 0) - (perUserHours.get(a) ?? 0) || a.localeCompare(b));
        groupInfo = {
          groupGuid: matched.groupGuid,
          name: matched.name,
          totalMembers: memberSams.length,
          truncated: memberSams.length > VPN_TIMELINE_MAX_ACCOUNTS,
        };
        if (targetAccounts.length === 0) {
          targetAccounts = memberSams.slice(0, VPN_TIMELINE_MAX_ACCOUNTS);
        }
      } else if (targetAccounts.length === 0) {
        targetAccounts = availableAccounts.slice(0, 10);
      }

      const rawPeople = computeTimeline({
        accounts: targetAccounts,
        from: r.from,
        to: r.to,
        nowMs: cur.nowMs,
        sessions: cur.sessions,
      });
      const latestRawByAcc = new Map<string, string>();
      for (const s of cur.sessions) {
        if (s.accountRaw) latestRawByAcc.set(s.account.toUpperCase(), s.accountRaw);
      }
      const people = ad?.synced
        ? rawPeople.map((p) => {
            const { user: u } = resolveAdUserForAccount(ad, p.account, latestRawByAcc.get(p.account.toUpperCase()));
            return u ? { ...p, name: u.displayName ?? u.name ?? '', department: u.department ?? '' } : p;
          })
        : rawPeople;
      return { from: r.from, to: r.to, accounts: targetAccounts, availableAccounts, people, group: groupInfo, meta: cur.meta };
    },

    async groups(q) {
      const r = parseVpnRange(q.from, q.to, VPN_QUERY_MAX_DAYS);
      const ad = await requireSyncedAdSnapshot(q.domain);
      const inactiveDays = parseInactiveDays(q.inactiveDays, ad.settings.staleDays);
      const nowMs = now();
      const today = taipeiDay(nowMs);

      const [cur, hist] = await Promise.all([
        loadPeriodData(r, { includePrevDay: true }),
        loadLastLoginAndHistory(today, nowMs, inactiveDays, ad),
      ]);

      const { items, summary } = computeVpnGroupsSummary({
        ad,
        sessions: cur.sessions,
        from: r.from,
        to: r.to,
        validDays: cur.validDays,
        lastLoginByUserGuid: hist.lastLoginByUserGuid,
        inactiveDays,
        nowMs,
      });

      return {
        items,
        summary,
        policyAvailable: ad.policyAvailable,
        historyInfo: hist.historyInfo,
        membershipNote: '群組成員以目前最新 AD 目錄快照為準',
        meta: cur.meta,
      };
    },

    async groupMembers(groupGuid, q) {
      const r = parseVpnRange(q.from, q.to, VPN_QUERY_MAX_DAYS);
      const ad = await requireSyncedAdSnapshot();
      const matched = findVpnGroupInSnap(ad, groupGuid);
      if (!matched) {
        throw new AppError(404, 'NETOPS_AD_OBJECT_NOT_FOUND', '找不到此 VPN 群組');
      }
      const inactiveDays = parseInactiveDays(q.inactiveDays, ad.settings.staleDays);
      const nowMs = now();
      const today = taipeiDay(nowMs);
      const sinceMs = Math.min(r.fromMs, nowMs - 30 * DAY_MS);

      const [cur, hist, rawChanges] = await Promise.all([
        loadPeriodData(r, { includePrevDay: true }),
        loadLastLoginAndHistory(today, nowMs, inactiveDays, ad),
        deps.adDirStore
          ? deps.adDirStore.listRecentGroupChanges({
              groupGuid: matched.groupGuid,
              since: new Date(sinceMs),
              limit: 100,
            })
          : Promise.resolve([]),
      ]);

      const { items } = computeVpnGroupsSummary({
        ad,
        sessions: cur.sessions,
        from: r.from,
        to: r.to,
        validDays: cur.validDays,
        lastLoginByUserGuid: hist.lastLoginByUserGuid,
        inactiveDays,
        nowMs,
      });
      const groupStats = items.find((g) => g.groupGuid === matched.groupGuid)!;
      const members = computeVpnGroupMembers({
        ad,
        groupGuid: matched.groupGuid,
        sessions: cur.sessions,
        from: r.from,
        to: r.to,
        validDays: cur.validDays,
        lastLoginByUserGuid: hist.lastLoginByUserGuid,
        inactiveDays,
        nowMs,
      });

      const byGuid = new Map(ad.objects.map((o) => [o.objectGuid.toLowerCase(), o]));
      const recentChanges = rawChanges
        .filter((c) => c.changeType === 'member_add' || c.changeType === 'member_remove')
        .map((c) => {
          const mObj = c.relatedGuid ? byGuid.get(c.relatedGuid.toLowerCase()) : undefined;
          return {
            id: c.id,
            occurredAt: c.occurredAt,
            changeType: c.changeType as 'member_add' | 'member_remove',
            memberGuid: c.relatedGuid,
            memberSam: mObj?.sam ?? null,
            memberName: mObj?.displayName ?? mObj?.name ?? mObj?.sam ?? c.relatedGuid,
            source: c.source,
          };
        });

      return {
        group: groupStats,
        members,
        recentChanges,
        historyInfo: hist.historyInfo,
        membershipNote: '群組成員以目前最新 AD 目錄快照為準',
        meta: cur.meta,
      };
    },

    async permissionReview(q) {
      const r = parseVpnRange(q.from, q.to, VPN_QUERY_MAX_DAYS);
      const ad = await requireSyncedAdSnapshot(q.domain);
      const inactiveDays = parseInactiveDays(q.inactiveDays, ad.settings.staleDays);
      const nowMs = now();
      const today = taipeiDay(nowMs);

      const [cur, hist, smartIt] = await Promise.all([
        loadPeriodData(r, { includePrevDay: false }),
        loadLastLoginAndHistory(today, nowMs, inactiveDays, ad),
        safeSmartItCrossRef(),
      ]);

      const review = computeVpnPermissionReview({
        ad,
        sessions: cur.sessions,
        from: r.from,
        to: r.to,
        lastLoginByUserGuid: hist.lastLoginByUserGuid,
        historyInfo: hist.historyInfo,
        inactiveDays,
        nowMs,
        smartIt,
      });

      return { ...review, meta: cur.meta };
    },

    async usageAudit(q) {
      const days = q.days === undefined ? VPN_USAGE_AUDIT_MAX_DAYS : Number(q.days);
      if (!Number.isInteger(days) || days < 1) {
        throw new AppError(400, 'VALIDATION_FAILED', 'days 必須為大於 0 的整數');
      }
      if (days > VPN_USAGE_AUDIT_MAX_DAYS) {
        throw new AppError(
          422,
          'NETOPS_VPN_RANGE_EXCEEDED',
          `VPN 實際使用稽核只查原始流量表,查詢上限為 ${VPN_USAGE_AUDIT_MAX_DAYS} 天(目前為 ${days} 天)`,
          { maxDays: VPN_USAGE_AUDIT_MAX_DAYS, days },
        );
      }
      const ad = await requireSyncedAdSnapshot(q.domain);
      if (!deps.chReader?.vpnTrafficByUserRule) {
        throw new AppError(503, 'NETOPS_CLICKHOUSE_UNAVAILABLE', '尚未設定 ClickHouse,無法查詢 VPN 實際流量');
      }
      const nowMs = now();
      const to = taipeiDay(nowMs);
      const from = shiftDay(to, -(days - 1));
      const fromMs = taipeiDayStart(from);
      const [trafficRes, policySnap] = await Promise.all([
        withClickHouse(() => deps.chReader!.vpnTrafficByUserRule!(fromMs, nowMs, { maxSeconds: 25 })),
        safePolicySnapshot(),
      ]);
      return computeVpnUsageAudit({
        ad,
        policySnap,
        trafficRows: trafficRes.rows,
        ruleHits: trafficRes.ruleHits,
        truncated: trafficRes.truncated,
        days,
        from,
        to,
        trafficTtlDays: deps.trafficTtlDays ?? null,
        nowMs,
      });
    },

    async consistency(q) {
      const ad = await requireSyncedAdSnapshot(q.domain);
      const policySnap = await safePolicySnapshot();
      return computeVpnConsistencyCheck({
        ad,
        policySnap,
        nowMs: now(),
      });
    },

    async failures(q) {
      const res = await queryFailuresCore({
        from: q.from,
        to: q.to,
        region: q.region,
        ip: q.ip,
        nonCompanyOnly: q.nonCompanyOnly,
        page: q.page,
        pageSize: q.pageSize,
      });
      return {
        summary: res.summary,
        daily: res.daily,
        topIps: res.topIps,
        items: res.pageRes.items.map((e) => ({
          time: formatTaipeiIso(e.time),
          publicIp: cleanPaText(e.publicIp),
          region: cleanPaText(e.region),
          stage: cleanPaText(e.stage),
          eventId: cleanPaText(e.eventId),
          reason: classifyFailureReason({ eventId: e.eventId, stage: e.stage, error: e.error }),
          portal: cleanPaText(e.portal),
          nonCompanyAccount: !isCompanyAccount(e.account),
        })),
        total: res.pageRes.total,
        page: res.page,
        pageSize: res.pageSize,
        meta: res.meta,
      };
    },

    async failureDetails(q) {
      const res = await queryFailuresCore(q);
      return {
        summary: res.summary,
        daily: res.daily,
        topIps: res.topIps,
        items: res.pageRes.items.map((e) => ({
          time: formatTaipeiIso(e.time),
          account: cleanPaText(e.account),
          accountRaw: cleanPaText(e.accountRaw),
          machine: cleanPaText(e.machine),
          publicIp: cleanPaText(e.publicIp),
          region: cleanPaText(e.region),
          stage: cleanPaText(e.stage),
          eventId: cleanPaText(e.eventId),
          reason: classifyFailureReason({ eventId: e.eventId, stage: e.stage, error: e.error }),
          auth: cleanPaText(e.auth),
          error: cleanPaText(e.error),
          description: cleanPaText(e.description),
          portal: cleanPaText(e.portal),
          nonCompanyAccount: !isCompanyAccount(e.account),
        })),
        total: res.pageRes.total,
        page: res.page,
        pageSize: res.pageSize,
        meta: res.meta,
      };
    },

    async failuresForAi(q) {
      const r = parseVpnRange(q.from, q.to, VPN_QUERY_MAX_DAYS);
      const region = q.region?.trim() || undefined;
      const reader = needReader();
      const nowMs = now();
      const today = taipeiDay(nowMs);

      const [summary, dailyRaw, topIpsRaw, earliestMs, dbDays] = await withClickHouse(() =>
        Promise.all([
          reader.failureSummary(r.fromMs, r.toEndMs, { region }),
          reader.failureDailyStats(r.fromMs, r.toEndMs),
          reader.failureTopIps(r.fromMs, r.toEndMs, { limit: 15, region }),
          reader.earliest().catch(() => null),
          deps.store && r.from < today ? deps.store.readDays(r.from, r.to < today ? r.to : shiftDay(today, -1)).catch(() => []) : Promise.resolve([]),
        ]),
      );

      const earliestDay = earliestMs !== null ? taipeiDay(earliestMs) : null;
      const todayDataAvailable = earliestMs !== null || summary.totalFailures > 0 || dailyRaw.length > 0;
      const { meta } = buildDayStatuses(r.from, r.to, dbDays, today, true, earliestDay, false, todayDataAvailable);
      if (summary.totalFailures > 0 || dailyRaw.length > 0) meta.hasData = true;

      return {
        from: r.from,
        to: r.to,
        region,
        summary: {
          totalFailures: summary.totalFailures,
          uniqueIps: summary.uniqueIps,
          companyFailures: summary.companyFailures,
          nonCompanyFailures: summary.nonCompanyFailures,
          topCountries: summary.topCountries.map((c) => ({ region: cleanPaText(c.region), count: c.count })),
        },
        daily: dailyRaw.map((d) => ({
          day: d.day,
          success: d.loginSuccess,
          portalAuth: d.portalAuth,
          gatewayAuth: d.gatewayAuth,
          otherFail: d.otherFail,
          totalFail: d.totalFail,
        })),
        topIps: topIpsRaw.map((ip) => ({
          publicIp: cleanPaText(ip.publicIp),
          region: cleanPaText(ip.region),
          failCount: ip.failCount,
          distinctAccounts: ip.distinctAccounts,
          everSucceeded: ip.everSucceeded,
          suspicious: ip.everSucceeded && ip.failCount >= VPN_SUSPICIOUS_FAIL_MIN,
        })),
        meta: {
          from: meta.from,
          to: meta.to,
          days: meta.days,
          hasData: meta.hasData,
          incomplete: meta.incomplete,
          earliestDay: meta.earliestDay,
          partialDays: meta.partialDays,
          missingDays: meta.missingDays,
          failedDays: meta.failedDays,
          nodataDays: meta.nodataDays,
        },
      };
    },

    async exportExcel(q) {
      const { filename, input } = await prepareExcelInput(q);
      const buffer = await buildVpnExcelWorkbook(input);
      return { filename, buffer };
    },

    async exportExcelStream(q) {
      const { filename, input } = await prepareExcelInput(q);
      const stream = new PassThrough();
      void writeVpnExcelToStream(input, stream).catch((err) => {
        deps.log?.warn({ err: (err as Error)?.message }, 'VPN Excel 串流寫入失敗');
        stream.destroy(err instanceof Error ? err : new Error(String(err)));
      });
      return { filename, stream };
    },
  };

  async function prepareExcelInput(q: { from?: string; to?: string }): Promise<{ filename: string; input: VpnExcelInput }> {
    // V3-L2: 匯出只接受 from / to,不帶個人或地區篩選,確保摘要與明細口徑一致
    const r = parseVpnRange(q.from, q.to, VPN_EXPORT_MAX_DAYS);
    const dbMaxRows = exportMaxRows + 10_000;
    const [cur, failRes] = await Promise.all([
      loadPeriodData(r, {
        includePrevDay: true,
        maxRows: dbMaxRows,
      }),
      safeFailureDaily(r.fromMs, r.toEndMs),
    ]);
    // 明細工作表只列登入日期落在期間內的紀錄(排除只為跨日計算載入的前一天紀錄)
    const detailSessions = sortSessionsInMem(
      cur.sessions.filter((s) => s.loginDay >= r.from && s.loginDay <= r.to),
      'loginAt:desc',
    );
    if (detailSessions.length > exportMaxRows || cur.dbHitMaxRows) {
      throw new AppError(
        422,
        'NETOPS_VPN_EXPORT_TOO_LARGE',
        `匯出連線明細筆數超過上限(${exportMaxRows.toLocaleString()} 筆),請縮小匯出期間後再試`,
        { maxRows: exportMaxRows, count: detailSessions.length },
      );
    }
    const prev = await loadPrevPeriod(r, cur.today);
    const meta = applyFailuresUnavailable(cur.meta, failRes.unavailable);
    const conc = compute15MinConcurrency(cur.sessions, r.from, r.to, cur.nowMs, cur.validDays, cur.minValidMs);
    const totalFailures = failRes.unavailable ? null : failRes.rows.reduce((acc, row) => acc + row.totalFail, 0);
    const metrics = computeKpiBlock(cur.sessions, r.from, r.to, conc.peak, totalFailures, cur.validDays);
    let prevKpi = null;
    if (prev && prev.validDays.size > 0) {
      const prevConc = compute15MinConcurrency(prev.sessions, prev.from, prev.to, cur.nowMs, prev.validDays);
      prevKpi = computeKpiBlock(prev.sessions, prev.from, prev.to, prevConc.peak, prev.failures, prev.validDays);
    }
    const perUser = computePerUserStats(cur.sessions, r.from, r.to, cur.validDays);
    const breakdown = computePeriodBreakdown({
      from: r.from,
      to: r.to,
      sessions: cur.sessions,
      dayStatuses: cur.dayStatuses,
      validDays: cur.validDays,
      peakByDay: conc.peakByDay,
      failureDaily: failRes.rows,
      failuresUnavailable: failRes.unavailable,
    });
    return {
      filename: vpnExcelFilename(r.from, r.to),
      input: {
        from: r.from,
        to: r.to,
        generatedAtMs: cur.nowMs,
        metrics,
        prev: prevKpi,
        meta,
        perUser,
        monthly: breakdown.monthly,
        periodRows: breakdown.rows,
        sessions: detailSessions,
      },
    };
  }
}
