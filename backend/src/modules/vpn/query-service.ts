/**
 * VPN 查詢與匯出服務(VP-3;docs/VPN-REPORT-PLAN.md §5、§5.5、§7):
 *   - 過去日子讀 SQL Server netops.vpn_session / vpn_session_day(經 infra/db/vpn-sessions.ts)
 *   - 今天與「目前在線」用 VP-2 配對純函式(pairing.ts)即時配對 ClickHouse pa_globalprotect 事件
 *   - 原始事件、失敗統計與撞密碼排行讀 ClickHouse(經 infra/clickhouse/gp-reader.ts,帶 event_time 範圍 + FINAL + query_params)
 *   - 查無資料或日結未完成時在 meta 明確標示(AGENT.md §5)
 */
import { AppError } from '../../errors.js';
import { ClickHouseError } from '../../infra/clickhouse/index.js';
import type { GpFailureDailyRow, GpQueryReader } from '../../infra/clickhouse/gp-reader.js';
import type { EndReason, VpnDayRow, VpnSessionQueryStore, VpnSessionRow, VpnSessionSort } from '../../infra/db/vpn-sessions.js';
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
import { buildVpnExcelWorkbook, vpnExcelFilename } from './core/excel.js';
import { pairSessions, taipeiDay, taipeiDayStart } from './core/pairing.js';
import { cleanPaText, formatTaipeiIso, isCompanyAccount, sanitizeSession } from './core/sanitize.js';

const DAY_MS = 86_400_000;
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
/** 查詢與匯出期間上限:1 年(含閏年 366 天) */
export const VPN_MAX_DAYS = 366;
/** 人員時間軸最多同時選幾人(企劃 §5.3) */
export const VPN_TIMELINE_MAX_ACCOUNTS = 20;
/** 分頁每頁上限(AGENT.md §8) */
export const VPN_PAGE_MAX = 100;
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

/** 驗證 YYYY-MM-DD 期間(不合法回 400、超過 1 年回 422) */
export function parseVpnRange(from?: string, to?: string): VpnRange {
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
  if (days > VPN_MAX_DAYS) {
    throw new AppError(422, 'NETOPS_VPN_RANGE_EXCEEDED', `查詢期間上限為 1 年(${VPN_MAX_DAYS} 天),目前為 ${days} 天`, {
      maxDays: VPN_MAX_DAYS,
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
}

export interface VpnFailureItemAnon {
  time: string;
  publicIp: string;
  region: string;
  stage: string;
  eventId: string;
  auth: string;
  error: string;
  description: string;
  portal: string;
  nonCompanyAccount: boolean;
}

export interface VpnFailureItemPersonal extends VpnFailureItemAnon {
  account: string;
  accountRaw: string;
  machine: string;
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
    machine?: string;
    region?: string;
    endReason?: string;
    page?: number;
    pageSize?: number;
    sort?: string;
  }): Promise<{ items: VpnSessionApiItem[]; total: number; page: number; pageSize: number; meta: VpnDataMeta }>;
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
  timeline(q: { accounts?: string; from?: string; to?: string }): Promise<{
    from: string;
    to: string;
    accounts: string[];
    availableAccounts: string[];
    people: VpnTimelinePerson[];
    meta: VpnDataMeta;
  }>;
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
  exportExcel(q: {
    from?: string;
    to?: string;
    account?: string;
    machine?: string;
    region?: string;
    endReason?: string;
  }): Promise<{ filename: string; buffer: Buffer }>;
}

const toApiSession = (s: VpnSessionRow): VpnSessionApiItem => {
  const c = sanitizeSession(s);
  return {
    account: c.account,
    accountRaw: c.accountRaw,
    name: '',
    department: '',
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
  if (f.accounts && f.accounts.size > 0 && !f.accounts.has(s.account.toUpperCase())) return false;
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
  now?: () => number;
  log?: { warn(o: object, m: string): void };
}): VpnQueryService {
  const now = deps.now ?? Date.now;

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
      if (err instanceof ClickHouseError) {
        throw Object.assign(new AppError(503, 'NETOPS_CLICKHOUSE_UNAVAILABLE', 'ClickHouse 查詢失敗,請稍後再試'), { cause: err });
      }
      throw err;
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

  async function safeEarliestDay(): Promise<string | null> {
    if (!deps.reader) return null;
    try {
      const ms = await deps.reader.earliest();
      return ms !== null ? taipeiDay(ms) : null;
    } catch {
      return null;
    }
  }

  async function safeFailureDaily(fromMs: number, toEndMs: number): Promise<GpFailureDailyRow[]> {
    if (!deps.reader) return [];
    try {
      return await deps.reader.failureDailyStats(fromMs, toEndMs);
    } catch (err) {
      deps.log?.warn({ err: (err as Error)?.message }, '讀取 GlobalProtect 每日失敗統計失敗');
      return [];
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
    } = {},
  ) {
    const nowMs = now();
    const today = taipeiDay(nowMs);
    const includesToday = r.from <= today && r.to >= today;
    const needsPastDb = r.from < today;

    let dbDays: VpnDayRow[] = [];
    let dbSessions: VpnSessionRow[] = [];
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
        }),
      ]);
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

    const earliestDay = await safeEarliestDay();
    const { items: dayStatuses, validDays, meta } = buildDayStatuses(r.from, r.to, dbDays, today, todayLiveOk, earliestDay);
    const sessions = [...dbSessions, ...liveTodaySessions];
    return { nowMs, today, dayStatuses, validDays, meta, sessions, todayOpenSessions };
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
    const { validDays } = buildDayStatuses(prevFrom, prevTo, prevDays, today, false, null);
    return {
      from: prevFrom,
      to: prevTo,
      sessions: prevSessions.map(sanitizeSession),
      validDays,
      failures: prevFails.reduce((acc, row) => acc + row.totalFail, 0),
    };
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
    const { meta } = buildDayStatuses(r.from, r.to, dbDays, today, true, earliestDay);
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
      const r = parseVpnRange(q.from, q.to);
      const nowMs = now();
      const today = taipeiDay(nowMs);
      const needsPastDb = r.from < today;
      const dbDays = needsPastDb ? await needStore().readDays(r.from, r.to < today ? r.to : shiftDay(today, -1)) : [];
      const earliestDay = await safeEarliestDay();
      const { items, meta } = buildDayStatuses(r.from, r.to, dbDays, today, Boolean(deps.reader), earliestDay);
      return { items, meta };
    },

    async overview(q) {
      const r = parseVpnRange(q.from, q.to);
      const region = q.region?.trim() || undefined;
      const [cur, failureDaily] = await Promise.all([
        loadPeriodData(r, { includePrevDay: true, region }),
        safeFailureDaily(r.fromMs, r.toEndMs),
      ]);
      const prev = await loadPrevPeriod(r, cur.today, region);
      return computeOverview({
        from: r.from,
        to: r.to,
        today: cur.today,
        nowMs: cur.nowMs,
        sessions: cur.sessions,
        dayStatuses: cur.dayStatuses,
        validDays: cur.validDays,
        meta: cur.meta,
        failureDaily,
        todayOpenSessions: cur.todayOpenSessions,
        prev,
      });
    },

    async people(q) {
      const r = parseVpnRange(q.from, q.to);
      const region = q.region?.trim() || undefined;
      const cur = await loadPeriodData(r, { includePrevDay: true, region });
      return computePeople({
        from: r.from,
        to: r.to,
        sessions: cur.sessions,
        validDays: cur.validDays,
        todayOpenSessions: cur.todayOpenSessions,
        meta: cur.meta,
      });
    },

    async sessions(q) {
      const r = parseVpnRange(q.from, q.to);
      const { page, pageSize } = parsePage(q.page, q.pageSize);
      const endReason = parseEndReason(q.endReason);
      const sort = parseSort(q.sort);
      const nowMs = now();
      const today = taipeiDay(nowMs);
      const includesToday = r.from <= today && r.to >= today;

      if (!includesToday) {
        const store = needStore();
        const [pageRes, dbDays, earliestDay] = await Promise.all([
          store.querySessionsPage({
            fromDay: r.from,
            toDay: r.to,
            account: q.account,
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
          items: pageRes.items.map(toApiSession),
          total: pageRes.total,
          page,
          pageSize,
          meta,
        };
      }

      const cur = await loadPeriodData(r, {
        includePrevDay: false,
        account: q.account,
        machine: q.machine,
        region: q.region,
        endReason,
      });
      const sorted = sortSessionsInMem(cur.sessions, sort);
      const start = (page - 1) * pageSize;
      return {
        items: sorted.slice(start, start + pageSize).map(toApiSession),
        total: sorted.length,
        page,
        pageSize,
        meta: cur.meta,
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

      // 同時取得期間內活躍人員清單(供畫面下拉選取)與目標人員連線
      const cur = await loadPeriodData(r, { includePrevDay: true });
      const perUser = computePerUserStats(cur.sessions, r.from, r.to, cur.validDays);
      const availableAccounts = perUser.map((u) => u.account).slice(0, 200);
      const targetAccounts = uniqueRequested.length > 0 ? uniqueRequested : availableAccounts.slice(0, 10);
      const people = computeTimeline({
        accounts: targetAccounts,
        from: r.from,
        to: r.to,
        nowMs: cur.nowMs,
        sessions: cur.sessions,
      });
      return { from: r.from, to: r.to, accounts: targetAccounts, availableAccounts, people, meta: cur.meta };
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

    async exportExcel(q) {
      const r = parseVpnRange(q.from, q.to);
      const endReason = parseEndReason(q.endReason);
      const [cur, failureDaily] = await Promise.all([
        loadPeriodData(r, {
          includePrevDay: true,
          account: q.account,
          machine: q.machine,
          region: q.region,
          endReason,
        }),
        safeFailureDaily(r.fromMs, r.toEndMs),
      ]);
      const prev = await loadPrevPeriod(r, cur.today, q.region?.trim() || undefined);
      const conc = compute15MinConcurrency(cur.sessions, r.from, r.to, cur.nowMs, cur.validDays);
      const totalFailures = failureDaily.reduce((acc, row) => acc + row.totalFail, 0);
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
        failureDaily,
      });
      // 明細工作表只列登入日期落在期間內的紀錄(排除只為跨日計算載入的前一天紀錄)
      const detailSessions = sortSessionsInMem(
        cur.sessions.filter((s) => s.loginDay >= r.from && s.loginDay <= r.to),
        'loginAt:desc',
      );
      const buffer = await buildVpnExcelWorkbook({
        from: r.from,
        to: r.to,
        generatedAtMs: cur.nowMs,
        metrics,
        prev: prevKpi,
        meta: cur.meta,
        perUser,
        monthly: breakdown.monthly,
        periodRows: breakdown.rows,
        sessions: detailSessions,
      });
      return { filename: vpnExcelFilename(r.from, r.to), buffer };
    },
  };
}
