/**
 * VPN 統計與圖表純函式(VP-3;docs/VPN-REPORT-PLAN.md §5、§5.5):
 *   - 規則:
 *       1. end_reason = 'unknown'(24h 未登出)不計入統計(Q4)
 *       2. end_reason = 'open'(尚未結束)只在「目前在線(G2)」與今天的即時資料出現
 *       3. 使用人數以帳號去重;同一人兩台電腦各算一筆連線
 *       4. 跨日連線以 splitByDay 依台灣日期切分在線秒數
 *       5. 沒有資料的日子(missing / failed / nodata)在趨勢圖為 null(斷點),不補 0
 *   - 不依賴 Fastify、SQL Server、ClickHouse
 */
import type { GpFailureDailyRow } from '../../../infra/clickhouse/gp-reader.js';
import type { EndReason, VpnDayRow, VpnDayStatus, VpnSessionRow } from '../../../infra/db/vpn-sessions.js';
import { splitByDay, taipeiDay, taipeiDayStart } from './pairing.js';
import { cleanPaText, formatTaipeiDateTime, formatTaipeiIso } from './sanitize.js';

const DAY_MS = 86_400_000;
const BUCKET_15M_MS = 15 * 60_000;
const TAIPEI_OFFSET_MS = 8 * 3_600_000;
const UNKNOWN_LABEL = '未知';

export type DayEffectiveStatus = VpnDayStatus | 'live' | 'missing';

export interface VpnDayStatusItem {
  day: string;
  status: DayEffectiveStatus;
  sessionCount: number | null;
  openCount: number | null;
  error: string | null;
  computedAt: string | null;
}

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
  incomplete: boolean;
  /** V3-M2:ClickHouse 失敗統計無法讀取時為 true(不靜默補 0) */
  failuresUnavailable: boolean;
  /** V3-L4:含尚未結束(open)連線的日子時註明 open 連線不計時數 */
  openNotCountedNote: string | null;
}

export interface VpnKpiBlock {
  users: number;
  sessions: number;
  totalHours: number;
  avgDurationMin: number;
  peakConcurrent: number;
  /** V3-M2:ClickHouse 失敗統計無法取得時為 null,不補 0 */
  failures: number | null;
}

export interface VpnOverviewResult {
  metrics: VpnKpiBlock;
  prev: VpnKpiBlock | null;
  /** G2 目前在線人數(範圍包含今天才提供,否則 null);不含帳號名單 */
  onlineCount: number | null;
  onlineSessions: number | null;
  /** G3 每日使用趨勢(缺漏日為 null,不補 0) */
  dailyTrend: {
    day: string;
    users: number | null;
    sessions: number | null;
    hours: number | null;
    peakConcurrent: number | null;
    status: DayEffectiveStatus;
  }[];
  /** G4 同時在線人數(<=31 天 15 分鐘、<=93 天 1 小時、其他 1 天) */
  concurrentStepMin: 15 | 60 | 1440;
  concurrent: { t: string; count: number | null }[];
  prevConcurrent: { t: string; count: number | null }[] | null;
  /** G5 星期(0=週日..6=週六) × 小時(0..23) 平均同時在線人數 */
  heatmap: { weekday: number; hour: number; avgOnline: number; sampleDays: number }[];
  /** G8 來源地區(成功登入) */
  regions: { region: string; count: number; nonTw: boolean }[];
  /** G9 登入成功 vs 失敗(依 eventId 分類,VP-0 §3 #4) */
  successVsFail: {
    day: string;
    success: number | null;
    portalAuth: number | null;
    gatewayAuth: number | null;
    otherFail: number | null;
    totalFail: number | null;
  }[];
  /** G11 用戶端分布 */
  clients: {
    os: { name: string; count: number }[];
    clientVer: { name: string; count: number }[];
  };
  meta: VpnDataMeta;
}

export interface VpnPeopleResult {
  /** G6 使用時數 Top 10 */
  topUsers: {
    account: string;
    name: string;
    department: string;
    sessions: number;
    hours: number;
    avgDurationMin: number;
  }[];
  /** G2 目前在線名單(範圍含今天才會有值) */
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

export interface VpnTimelineSegment {
  day: string;
  startAt: string;
  endAt: string;
  startMinute: number;
  endMinute: number;
  durationSec: number;
  endReason: EndReason;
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

export interface VpnPerUserStat {
  account: string;
  name: string;
  department: string;
  sessions: number;
  totalHours: number;
  avgDurationHours: number;
  earliestLogin: string;
  latestLogout: string;
  nonTwCount: number;
}

export interface VpnPeriodSummaryRow {
  /** YYYY-MM-DD(<=62 天) 或 YYYY-MM(>62 天) */
  period: string;
  users: number | null;
  sessions: number | null;
  totalHours: number | null;
  peakConcurrent: number | null;
  failures: number | null;
  statusNote: string;
}

export const round2 = (n: number) => Math.round(n * 100) / 100;
export const round1 = (n: number) => Math.round(n * 10) / 10;

/** 列出 [from, to] 之間的所有台灣日期 YYYY-MM-DD(含兩端) */
export function enumerateDays(from: string, to: string): string[] {
  const out: string[] = [];
  const start = taipeiDayStart(from);
  const end = taipeiDayStart(to);
  for (let ms = start; ms <= end; ms += DAY_MS) out.push(taipeiDay(ms));
  return out;
}

/** 日期加減天數 */
export function shiftDay(day: string, deltaDays: number): string {
  return taipeiDay(taipeiDayStart(day) + deltaDays * DAY_MS);
}

/** V3-L3:/days 對外只回固定分類訊息,不暴露資料庫或 ClickHouse 內部錯誤原文 */
function safeDayError(status: VpnDayStatus): string | null {
  if (status === 'failed') return '日結失敗，系統將自動重試';
  if (status === 'nodata') return '無原始資料';
  return null;
}

/** 整理每天的有效狀態與資料完整度 meta */
export function buildDayStatuses(
  from: string,
  to: string,
  dbDays: readonly VpnDayRow[],
  today: string,
  todayLiveOk: boolean,
  earliestDay: string | null,
  failuresUnavailable = false,
  todayDataAvailable = true,
): { items: VpnDayStatusItem[]; validDays: Set<string>; meta: VpnDataMeta } {
  const days = enumerateDays(from, to);
  const byDay = new Map(dbDays.map((r) => [r.day, r]));
  const items: VpnDayStatusItem[] = [];
  const validDays = new Set<string>();
  const partialDays: string[] = [];
  const missingDays: string[] = [];
  const failedDays: string[] = [];
  const nodataDays: string[] = [];
  let todayLive = false;

  for (const d of days) {
    if (d === today) {
      if (todayLiveOk) {
        if (todayDataAvailable) {
          todayLive = true;
          validDays.add(d);
          partialDays.push(d);
          items.push({ day: d, status: 'live', sessionCount: null, openCount: null, error: null, computedAt: null });
        } else {
          nodataDays.push(d);
          items.push({ day: d, status: 'nodata', sessionCount: null, openCount: null, error: '無原始資料', computedAt: null });
        }
      } else {
        missingDays.push(d);
        items.push({ day: d, status: 'missing', sessionCount: null, openCount: null, error: '今日即時資料暫時無法讀取', computedAt: null });
      }
      continue;
    }
    if (d > today) {
      missingDays.push(d);
      items.push({ day: d, status: 'missing', sessionCount: null, openCount: null, error: null, computedAt: null });
      continue;
    }
    const row = byDay.get(d);
    if (!row) {
      missingDays.push(d);
      items.push({ day: d, status: 'missing', sessionCount: null, openCount: null, error: null, computedAt: null });
      continue;
    }
    items.push({
      day: d,
      status: row.status,
      sessionCount: row.sessionCount,
      openCount: row.openCount,
      error: safeDayError(row.status),
      computedAt: row.computedAt,
    });
    if (row.status === 'final') {
      validDays.add(d);
    } else if (row.status === 'partial') {
      validDays.add(d);
      partialDays.push(d);
    } else if (row.status === 'failed') {
      failedDays.push(d);
    } else if (row.status === 'nodata') {
      nodataDays.push(d);
    }
  }

  const hasData = validDays.size > 0;
  const incomplete =
    partialDays.length > 0 || missingDays.length > 0 || failedDays.length > 0 || nodataDays.length > 0 || failuresUnavailable;
  const openNotCountedNote =
    partialDays.length > 0 || todayLive ? '尚未結束（open）的連線不計入使用時數，待登出或定案後自動補計' : null;
  return {
    items,
    validDays,
    meta: {
      from,
      to,
      days: days.length,
      hasData,
      todayLive,
      earliestDay,
      partialDays,
      missingDays,
      failedDays,
      nodataDays,
      incomplete,
      failuresUnavailable,
      openNotCountedNote,
    },
  };
}

/** 是否計入統計(排除 unknown) */
export const isCountedSession = (s: Pick<VpnSessionRow, 'endReason'>) => s.endReason !== 'unknown';

/**
 * 計算 [from, to] 期間的每 15 分鐘同時在線人數(以帳號去重):
 *   先將同一帳號的連線區間合併,再掃描每個 15 分鐘桶,O(S log S + 覆蓋桶數),1 年資料 < 5ms。
 */
export function compute15MinConcurrency(
  sessions: readonly VpnSessionRow[],
  from: string,
  to: string,
  nowMs: number,
  validDays: ReadonlySet<string>,
  minValidMs: number | null = null,
): { counts: (number | null)[]; bucketTimes: number[]; peak: number; peakByDay: Map<string, number> } {
  const fromMs = taipeiDayStart(from);
  const toEndMs = taipeiDayStart(to) + DAY_MS;
  const effectiveEnd = Math.min(toEndMs, Math.ceil(nowMs / BUCKET_15M_MS) * BUCKET_15M_MS);
  const effectiveStart = minValidMs !== null ? Math.floor(minValidMs / BUCKET_15M_MS) * BUCKET_15M_MS : null;
  const totalBuckets = Math.max(0, Math.floor((toEndMs - fromMs) / BUCKET_15M_MS));

  const bucketTimes = new Array<number>(totalBuckets);
  const counts = new Array<number | null>(totalBuckets);
  for (let i = 0; i < totalBuckets; i++) {
    const t = fromMs + i * BUCKET_15M_MS;
    bucketTimes[i] = t;
    const d = taipeiDay(t);
    counts[i] = validDays.has(d) && t < effectiveEnd && (effectiveStart === null || t >= effectiveStart) ? 0 : null;
  }

  // 依帳號收集有效時間區間 [start, end]
  const byAccount = new Map<string, [number, number][]>();
  for (const s of sessions) {
    if (!isCountedSession(s)) continue;
    const end = s.logoutAt !== null ? s.logoutAt : s.endReason === 'open' ? nowMs : null;
    if (end === null) continue;
    const clampedStart = Math.max(s.loginAt, fromMs);
    const clampedEnd = Math.min(Math.max(end, s.loginAt), effectiveEnd);
    if (clampedEnd < fromMs || clampedStart >= effectiveEnd) continue;
    let list = byAccount.get(s.account);
    if (!list) byAccount.set(s.account, (list = []));
    list.push([clampedStart, clampedEnd]);
  }

  // 每帳號合併重疊區間後,在每個 15 分鐘桶邊界取樣(V3-L1:loginAt <= t < logoutAt)
  for (const intervals of byAccount.values()) {
    intervals.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    const merged: [number, number][] = [];
    for (const iv of intervals) {
      const prev = merged[merged.length - 1];
      if (!prev || iv[0] > prev[1]) merged.push([iv[0], iv[1]]);
      else if (iv[1] > prev[1]) prev[1] = iv[1];
    }
    const touched = new Set<number>();
    for (const [a, b] of merged) {
      // 第一個 >= a 的 15 分鐘邊界
      const firstIdx = Math.max(0, Math.ceil((a - fromMs) / BUCKET_15M_MS));
      // 最後一個 < b 的 15 分鐘邊界(若 b === a 且剛好落在邊界上,取該邊界)
      const lastIdx =
        b > a
          ? Math.min(totalBuckets - 1, Math.floor((b - 1 - fromMs) / BUCKET_15M_MS))
          : (a - fromMs) % BUCKET_15M_MS === 0
            ? Math.min(totalBuckets - 1, Math.floor((a - fromMs) / BUCKET_15M_MS))
            : -1;
      for (let idx = firstIdx; idx <= lastIdx; idx++) {
        if (counts[idx] !== null && !touched.has(idx)) {
          touched.add(idx);
          counts[idx] = (counts[idx] ?? 0) + 1;
        }
      }
    }
  }

  let peak = 0;
  const peakByDay = new Map<string, number>();
  for (let i = 0; i < totalBuckets; i++) {
    const c = counts[i];
    if (c === null || c === undefined) continue;
    if (c > peak) peak = c;
    const d = taipeiDay(bucketTimes[i]!);
    const cur = peakByDay.get(d) ?? 0;
    if (c > cur) peakByDay.set(d, c);
  }
  return { counts, bucketTimes, peak, peakByDay };
}

/** 依天數降採樣同時在線序列:<=31 天 15m、<=93 天 1h、>93 天 1d */
function downsampleConcurrent(
  bucketTimes: readonly number[],
  counts: readonly (number | null)[],
  daysCount: number,
): { stepMin: 15 | 60 | 1440; series: { t: string; count: number | null }[] } {
  const stepMin: 15 | 60 | 1440 = daysCount <= 31 ? 15 : daysCount <= 93 ? 60 : 1440;
  if (stepMin === 15) {
    return {
      stepMin,
      series: bucketTimes.map((t, i) => ({ t: formatTaipeiIso(t), count: counts[i] ?? null })),
    };
  }
  const groupSize = stepMin / 15;
  const series: { t: string; count: number | null }[] = [];
  for (let i = 0; i < bucketTimes.length; i += groupSize) {
    let maxVal: number | null = null;
    for (let j = i; j < Math.min(i + groupSize, bucketTimes.length); j++) {
      const v = counts[j];
      if (v !== null && v !== undefined) maxVal = maxVal === null ? v : Math.max(maxVal, v);
    }
    series.push({ t: formatTaipeiIso(bucketTimes[i]!), count: maxVal });
  }
  return { stepMin, series };
}

/** 計算單一期間的 KPI 摘要 */
export function computeKpiBlock(
  sessions: readonly VpnSessionRow[],
  from: string,
  to: string,
  peakConcurrent: number,
  failures: number | null,
  validDays: ReadonlySet<string>,
): VpnKpiBlock {
  const users = new Set<string>();
  let sessionCount = 0;
  let totalSec = 0;
  let finishedSec = 0;
  let finishedCount = 0;
  const inRange = (d: string) => d >= from && d <= to && validDays.has(d);

  for (const s of sessions) {
    if (!isCountedSession(s)) continue;
    if (inRange(s.loginDay)) {
      sessionCount++;
      users.add(s.account);
      if (s.durationSec !== null) {
        finishedSec += s.durationSec;
        finishedCount++;
      }
    }
    // 跨日連線以 splitByDay 切分實際落在期間內的秒數
    if (s.logoutAt !== null) {
      for (const seg of splitByDay(s.loginAt, s.logoutAt)) {
        if (inRange(seg.day)) {
          totalSec += seg.seconds;
          users.add(s.account);
        }
      }
    }
  }

  return {
    users: users.size,
    sessions: sessionCount,
    totalHours: round2(totalSec / 3600),
    avgDurationMin: finishedCount > 0 ? round1(finishedSec / finishedCount / 60) : 0,
    peakConcurrent,
    failures,
  };
}

/** 計算 G5 星期 × 小時熱力圖(7 × 24,值 = 該星期該小時的平均同時在線人數) */
function computeWeekdayHourHeatmap(
  bucketTimes: readonly number[],
  counts: readonly (number | null)[],
): { weekday: number; hour: number; avgOnline: number; sampleDays: number }[] {
  // 每小時取該小時內有效 15 分鐘桶的最大值(代表該小時同時在線人數),再依 (weekday, hour) 跨日平均
  const sums = new Float64Array(7 * 24);
  const samples = new Uint32Array(7 * 24);
  for (let i = 0; i < bucketTimes.length; i += 4) {
    let hourMax: number | null = null;
    for (let j = i; j < Math.min(i + 4, bucketTimes.length); j++) {
      const c = counts[j];
      if (c !== null && c !== undefined) hourMax = hourMax === null ? c : Math.max(hourMax, c);
    }
    if (hourMax === null) continue;
    const d = new Date(bucketTimes[i]! + TAIPEI_OFFSET_MS);
    const weekday = d.getUTCDay(); // 0=週日 .. 6=週六
    const hour = d.getUTCHours();
    const idx = weekday * 24 + hour;
    sums[idx] = (sums[idx] ?? 0) + hourMax;
    samples[idx] = (samples[idx] ?? 0) + 1;
  }
  const out: { weekday: number; hour: number; avgOnline: number; sampleDays: number }[] = [];
  for (let weekday = 0; weekday < 7; weekday++) {
    for (let hour = 0; hour < 24; hour++) {
      const idx = weekday * 24 + hour;
      const n = samples[idx]!;
      out.push({ weekday, hour, avgOnline: n > 0 ? round2(sums[idx]! / n) : 0, sampleDays: n });
    }
  }
  return out;
}

/** 計算總覽頁 G1–G11(不含個人帳號 / 姓名) */
export function computeOverview(input: {
  from: string;
  to: string;
  today: string;
  nowMs: number;
  sessions: readonly VpnSessionRow[];
  dayStatuses: readonly VpnDayStatusItem[];
  validDays: ReadonlySet<string>;
  meta: VpnDataMeta;
  failureDaily: readonly GpFailureDailyRow[];
  failuresUnavailable?: boolean;
  todayOpenSessions: readonly VpnSessionRow[] | null;
  /** 若系統最早資料落在今日且過去無有效日結，早於此時點的 15 分鐘桶留 null 不補 0 */
  minValidMs?: number | null;
  prev?: {
    from: string;
    to: string;
    sessions: readonly VpnSessionRow[];
    validDays: ReadonlySet<string>;
    failures: number | null;
  } | null;
}): VpnOverviewResult {
  const { from, to, nowMs, sessions, dayStatuses, validDays, meta, failureDaily, todayOpenSessions, prev } = input;
  const failuresUnavailable = input.failuresUnavailable ?? meta.failuresUnavailable;
  const conc = compute15MinConcurrency(sessions, from, to, nowMs, validDays, input.minValidMs ?? null);
  const failByDay = new Map(failureDaily.map((r) => [r.day, r]));
  const totalFailures = failuresUnavailable ? null : failureDaily.reduce((acc, r) => acc + r.totalFail, 0);
  const metrics = computeKpiBlock(sessions, from, to, conc.peak, totalFailures, validDays);

  let prevKpi: VpnKpiBlock | null = null;
  let prevConcurrent: { t: string; count: number | null }[] | null = null;
  const ds = downsampleConcurrent(conc.bucketTimes, conc.counts, meta.days);
  if (prev && prev.validDays.size > 0) {
    const prevConc = compute15MinConcurrency(prev.sessions, prev.from, prev.to, nowMs, prev.validDays);
    prevKpi = computeKpiBlock(prev.sessions, prev.from, prev.to, prevConc.peak, prev.failures, prev.validDays);
    prevConcurrent = downsampleConcurrent(prevConc.bucketTimes, prevConc.counts, meta.days).series;
  }

  // G3 每日趨勢
  const dayUsers = new Map<string, Set<string>>();
  const daySessions = new Map<string, number>();
  const daySeconds = new Map<string, number>();
  const regionMap = new Map<string, number>();
  const osMap = new Map<string, number>();
  const verMap = new Map<string, number>();

  for (const s of sessions) {
    if (!isCountedSession(s)) continue;
    if (s.loginDay >= from && s.loginDay <= to && validDays.has(s.loginDay)) {
      daySessions.set(s.loginDay, (daySessions.get(s.loginDay) ?? 0) + 1);
      let u = dayUsers.get(s.loginDay);
      if (!u) dayUsers.set(s.loginDay, (u = new Set()));
      u.add(s.account);

      const reg = cleanPaText(s.region).trim() || UNKNOWN_LABEL;
      regionMap.set(reg, (regionMap.get(reg) ?? 0) + 1);
      const os = cleanPaText(s.os).trim() || UNKNOWN_LABEL;
      osMap.set(os, (osMap.get(os) ?? 0) + 1);
      const ver = cleanPaText(s.clientVer).trim() || UNKNOWN_LABEL;
      verMap.set(ver, (verMap.get(ver) ?? 0) + 1);
    }
    if (s.logoutAt !== null) {
      for (const seg of splitByDay(s.loginAt, s.logoutAt)) {
        if (seg.day >= from && seg.day <= to && validDays.has(seg.day)) {
          daySeconds.set(seg.day, (daySeconds.get(seg.day) ?? 0) + seg.seconds);
          let u = dayUsers.get(seg.day);
          if (!u) dayUsers.set(seg.day, (u = new Set()));
          u.add(s.account);
        }
      }
    }
  }

  const dailyTrend = dayStatuses.map((dsItem) => {
    if (!validDays.has(dsItem.day)) {
      return { day: dsItem.day, users: null, sessions: null, hours: null, peakConcurrent: null, status: dsItem.status };
    }
    return {
      day: dsItem.day,
      users: dayUsers.get(dsItem.day)?.size ?? 0,
      sessions: daySessions.get(dsItem.day) ?? 0,
      hours: round2((daySeconds.get(dsItem.day) ?? 0) / 3600),
      peakConcurrent: conc.peakByDay.get(dsItem.day) ?? 0,
      status: dsItem.status,
    };
  });

  // G9 登入成功 vs 失敗(V3-M2:ClickHouse 失敗統計無法讀取時失敗欄回 null,不偽裝成 0)
  const successVsFail = dayStatuses.map((dsItem) => {
    const f = failByDay.get(dsItem.day);
    const hasDay = validDays.has(dsItem.day) || f !== undefined;
    if (!hasDay) {
      return { day: dsItem.day, success: null, portalAuth: null, gatewayAuth: null, otherFail: null, totalFail: null };
    }
    if (failuresUnavailable) {
      return {
        day: dsItem.day,
        success: validDays.has(dsItem.day) ? (daySessions.get(dsItem.day) ?? 0) : null,
        portalAuth: null,
        gatewayAuth: null,
        otherFail: null,
        totalFail: null,
      };
    }
    return {
      day: dsItem.day,
      success: f ? f.loginSuccess : (daySessions.get(dsItem.day) ?? 0),
      portalAuth: f?.portalAuth ?? 0,
      gatewayAuth: f?.gatewayAuth ?? 0,
      otherFail: f?.otherFail ?? 0,
      totalFail: f?.totalFail ?? 0,
    };
  });

  // G2 目前在線人數(不含帳號;僅今日為有效 live 資料時顯示,若今日為 nodata 則回 null 不誤當 0)
  const onlineCount = meta.todayLive && todayOpenSessions !== null ? new Set(todayOpenSessions.map((s) => s.account)).size : null;
  const onlineSessions = meta.todayLive && todayOpenSessions !== null ? todayOpenSessions.length : null;

  const sortDesc = <T extends { count: number }>(arr: T[], key: (x: T) => string) =>
    arr.sort((a, b) => b.count - a.count || key(a).localeCompare(key(b)));

  return {
    metrics,
    prev: prevKpi,
    onlineCount,
    onlineSessions,
    dailyTrend,
    concurrentStepMin: ds.stepMin,
    concurrent: ds.series,
    prevConcurrent,
    heatmap: computeWeekdayHourHeatmap(conc.bucketTimes, conc.counts),
    regions: sortDesc(
      [...regionMap.entries()].map(([region, count]) => ({ region, count, nonTw: region !== UNKNOWN_LABEL && region.toUpperCase() !== 'TW' })),
      (x) => x.region,
    ),
    successVsFail,
    clients: {
      os: sortDesc([...osMap.entries()].map(([name, count]) => ({ name, count })), (x) => x.name),
      clientVer: sortDesc([...verMap.entries()].map(([name, count]) => ({ name, count })), (x) => x.name),
    },
    meta,
  };
}

/** 計算 G6 使用時數 Top 10 + G2 目前在線名單(需 netops.vpn-session.read) */
export function computePeople(input: {
  from: string;
  to: string;
  sessions: readonly VpnSessionRow[];
  validDays: ReadonlySet<string>;
  todayOpenSessions: readonly VpnSessionRow[] | null;
  meta: VpnDataMeta;
}): VpnPeopleResult {
  const { from, to, sessions, validDays, todayOpenSessions, meta } = input;
  const perUser = computePerUserStats(sessions, from, to, validDays);
  const topUsers = perUser
    .slice(0, 10)
    .map((u) => ({
      account: u.account,
      name: u.name,
      department: u.department,
      sessions: u.sessions,
      hours: u.totalHours,
      avgDurationMin: round1(u.avgDurationHours * 60),
    }));

  const onlineList = (todayOpenSessions ?? []).map((s) => ({
    account: cleanPaText(s.account),
    name: '',
    department: '',
    machine: cleanPaText(s.machine),
    loginAt: formatTaipeiIso(s.loginAt),
    publicIp: cleanPaText(s.publicIp),
    privateIp: cleanPaText(s.privateIp),
    region: cleanPaText(s.region),
    clientVer: cleanPaText(s.clientVer),
    os: cleanPaText(s.os),
  }));

  return { topUsers, onlineList, meta };
}

/** 計算每人統計(G6 與 Excel 工作表 ② 共用);依總時數降冪排序 */
export function computePerUserStats(
  sessions: readonly VpnSessionRow[],
  from: string,
  to: string,
  validDays: ReadonlySet<string>,
): VpnPerUserStat[] {
  const inRange = (d: string) => d >= from && d <= to && validDays.has(d);
  const accMap = new Map<
    string,
    {
      sessions: number;
      totalSec: number;
      finishedSec: number;
      finishedCount: number;
      earliestLogin: number | null;
      latestLogout: number | null;
      nonTwCount: number;
    }
  >();

  const ensure = (acc: string) => {
    let cur = accMap.get(acc);
    if (!cur) {
      cur = { sessions: 0, totalSec: 0, finishedSec: 0, finishedCount: 0, earliestLogin: null, latestLogout: null, nonTwCount: 0 };
      accMap.set(acc, cur);
    }
    return cur;
  };

  for (const s of sessions) {
    if (!isCountedSession(s)) continue;
    const acc = cleanPaText(s.account);
    if (inRange(s.loginDay)) {
      const cur = ensure(acc);
      cur.sessions++;
      if (cur.earliestLogin === null || s.loginAt < cur.earliestLogin) cur.earliestLogin = s.loginAt;
      if (s.logoutAt !== null && (cur.latestLogout === null || s.logoutAt > cur.latestLogout)) cur.latestLogout = s.logoutAt;
      if (s.durationSec !== null) {
        cur.finishedSec += s.durationSec;
        cur.finishedCount++;
      }
      const reg = cleanPaText(s.region).trim().toUpperCase();
      if (reg && reg !== 'TW') cur.nonTwCount++;
    }
    if (s.logoutAt !== null) {
      for (const seg of splitByDay(s.loginAt, s.logoutAt)) {
        if (inRange(seg.day)) {
          const cur = ensure(acc);
          cur.totalSec += seg.seconds;
        }
      }
    }
  }

  return [...accMap.entries()]
    .map(([account, v]) => ({
      account,
      name: '',
      department: '',
      sessions: v.sessions,
      totalHours: round2(v.totalSec / 3600),
      avgDurationHours: v.finishedCount > 0 ? round2(v.finishedSec / v.finishedCount / 3600) : 0,
      earliestLogin: v.earliestLogin !== null ? formatTaipeiDateTime(v.earliestLogin) : '',
      latestLogout: v.latestLogout !== null ? formatTaipeiDateTime(v.latestLogout) : '',
      nonTwCount: v.nonTwCount,
    }))
    .sort((a, b) => b.totalHours - a.totalHours || b.sessions - a.sessions || a.account.localeCompare(b.account));
}

/** 計算人員時間軸(甘特圖用;把每筆連線依台灣日期切段並標出分鐘位置 0..1440) */
export function computeTimeline(input: {
  accounts: readonly string[];
  from: string;
  to: string;
  nowMs: number;
  sessions: readonly VpnSessionRow[];
}): VpnTimelinePerson[] {
  const { accounts, from, to, nowMs, sessions } = input;
  const fromMs = taipeiDayStart(from);
  const toEndMs = taipeiDayStart(to) + DAY_MS;

  const byAcc = new Map<string, { totalSec: number; count: number; segments: VpnTimelineSegment[] }>();
  for (const acc of accounts) byAcc.set(acc, { totalSec: 0, count: 0, segments: [] });

  for (const s of sessions) {
    const acc = cleanPaText(s.account);
    let bucket = byAcc.get(acc);
    if (!bucket) continue;
    // 沒有結束時間的連線:open 畫到 nowMs,unknown 畫成 15 分鐘標記(標記為 unknown,不計入總時數)
    const visualEnd = s.logoutAt !== null ? s.logoutAt : s.endReason === 'open' ? nowMs : Math.min(s.loginAt + 15 * 60_000, toEndMs);
    if (visualEnd < fromMs || s.loginAt >= toEndMs) continue;
    bucket.count++;
    const segStart = Math.max(s.loginAt, fromMs);
    const segEnd = Math.min(Math.max(visualEnd, segStart), toEndMs);
    let t = segStart;
    while (t < segEnd || (t === segStart && segStart === segEnd)) {
      const day = taipeiDay(t);
      const dayStart = taipeiDayStart(day);
      const next = Math.min(dayStart + DAY_MS, segEnd);
      const durSec = Math.max(0, Math.round((next - t) / 1000));
      if (s.endReason !== 'unknown' && s.logoutAt !== null) bucket.totalSec += durSec;
      bucket.segments.push({
        day,
        startAt: formatTaipeiIso(t),
        endAt: formatTaipeiIso(next),
        startMinute: Math.max(0, Math.min(1440, Math.round((t - dayStart) / 60_000))),
        endMinute: Math.max(0, Math.min(1440, Math.round((next - dayStart) / 60_000))),
        durationSec: s.endReason === 'unknown' ? 0 : durSec,
        endReason: s.endReason,
        machine: cleanPaText(s.machine),
        region: cleanPaText(s.region),
        publicIp: cleanPaText(s.publicIp),
      });
      if (next <= t) break;
      t = next;
    }
  }

  return accounts.map((account) => {
    const v = byAcc.get(account)!;
    return {
      account,
      name: '',
      department: '',
      totalHours: round2(v.totalSec / 3600),
      sessionsCount: v.count,
      segments: v.segments.sort((a, b) => a.startAt.localeCompare(b.startAt)),
    };
  });
}

/** Excel 工作表 ③:期間 <= 62 天每日一列,超過 62 天改為每月一列(企劃 §5.5) */
export function computePeriodBreakdown(input: {
  from: string;
  to: string;
  sessions: readonly VpnSessionRow[];
  dayStatuses: readonly VpnDayStatusItem[];
  validDays: ReadonlySet<string>;
  peakByDay: ReadonlyMap<string, number>;
  failureDaily: readonly GpFailureDailyRow[];
  failuresUnavailable?: boolean;
}): { monthly: boolean; rows: VpnPeriodSummaryRow[] } {
  const { from, to, sessions, dayStatuses, validDays, peakByDay, failureDaily, failuresUnavailable = false } = input;
  const monthly = dayStatuses.length > 62;
  const failMap = new Map(failureDaily.map((r) => [r.day, r.totalFail]));

  const statusText = (st: DayEffectiveStatus): string => {
    if (st === 'final') return '完整';
    if (st === 'partial') return '部分(未定案)';
    if (st === 'live') return '今天(即時)';
    if (st === 'failed') return '日結失敗';
    if (st === 'nodata') return '無原始資料';
    return '缺漏';
  };

  if (!monthly) {
    const dayUsers = new Map<string, Set<string>>();
    const daySessions = new Map<string, number>();
    const daySec = new Map<string, number>();
    for (const s of sessions) {
      if (!isCountedSession(s)) continue;
      if (s.loginDay >= from && s.loginDay <= to && validDays.has(s.loginDay)) {
        daySessions.set(s.loginDay, (daySessions.get(s.loginDay) ?? 0) + 1);
        let u = dayUsers.get(s.loginDay);
        if (!u) dayUsers.set(s.loginDay, (u = new Set()));
        u.add(s.account);
      }
      if (s.logoutAt !== null) {
        for (const seg of splitByDay(s.loginAt, s.logoutAt)) {
          if (seg.day >= from && seg.day <= to && validDays.has(seg.day)) {
            daySec.set(seg.day, (daySec.get(seg.day) ?? 0) + seg.seconds);
            let u = dayUsers.get(seg.day);
            if (!u) dayUsers.set(seg.day, (u = new Set()));
            u.add(s.account);
          }
        }
      }
    }
    return {
      monthly: false,
      rows: dayStatuses.map((d) => {
        if (!validDays.has(d.day)) {
          return {
            period: d.day,
            users: null,
            sessions: null,
            totalHours: null,
            peakConcurrent: null,
            failures: failuresUnavailable ? null : (failMap.get(d.day) ?? null),
            statusNote: statusText(d.status),
          };
        }
        return {
          period: d.day,
          users: dayUsers.get(d.day)?.size ?? 0,
          sessions: daySessions.get(d.day) ?? 0,
          totalHours: round2((daySec.get(d.day) ?? 0) / 3600),
          peakConcurrent: peakByDay.get(d.day) ?? 0,
          failures: failuresUnavailable ? null : (failMap.get(d.day) ?? 0),
          statusNote: statusText(d.status),
        };
      }),
    };
  }

  // 每月一列(以帳號在該月去重算使用人數)
  const monthOrder: string[] = [];
  const monthBuckets = new Map<
    string,
    {
      users: Set<string>;
      sessions: number;
      sec: number;
      peak: number;
      failures: number;
      validCount: number;
      totalCount: number;
      partialCount: number;
    }
  >();

  for (const d of dayStatuses) {
    const ym = d.day.slice(0, 7);
    let m = monthBuckets.get(ym);
    if (!m) {
      monthOrder.push(ym);
      m = { users: new Set(), sessions: 0, sec: 0, peak: 0, failures: 0, validCount: 0, totalCount: 0, partialCount: 0 };
      monthBuckets.set(ym, m);
    }
    m.totalCount++;
    if (validDays.has(d.day)) {
      m.validCount++;
      if (d.status === 'partial' || d.status === 'live') m.partialCount++;
      const p = peakByDay.get(d.day) ?? 0;
      if (p > m.peak) m.peak = p;
    }
    m.failures += failMap.get(d.day) ?? 0;
  }

  for (const s of sessions) {
    if (!isCountedSession(s)) continue;
    if (s.loginDay >= from && s.loginDay <= to && validDays.has(s.loginDay)) {
      const m = monthBuckets.get(s.loginDay.slice(0, 7));
      if (m) {
        m.sessions++;
        m.users.add(s.account);
      }
    }
    if (s.logoutAt !== null) {
      for (const seg of splitByDay(s.loginAt, s.logoutAt)) {
        if (seg.day >= from && seg.day <= to && validDays.has(seg.day)) {
          const m = monthBuckets.get(seg.day.slice(0, 7));
          if (m) {
            m.sec += seg.seconds;
            m.users.add(s.account);
          }
        }
      }
    }
  }

  return {
    monthly: true,
    rows: monthOrder.map((ym) => {
      const m = monthBuckets.get(ym)!;
      if (m.validCount === 0) {
        return { period: ym, users: null, sessions: null, totalHours: null, peakConcurrent: null, failures: failuresUnavailable ? null : (m.failures || null), statusNote: '無資料' };
      }
      const missing = m.totalCount - m.validCount;
      const note =
        missing > 0
          ? `缺 ${missing} 天`
          : m.partialCount > 0
            ? `含 ${m.partialCount} 天未定案`
            : '完整';
      return {
        period: ym,
        users: m.users.size,
        sessions: m.sessions,
        totalHours: round2(m.sec / 3600),
        peakConcurrent: m.peak,
        failures: failuresUnavailable ? null : m.failures,
        statusNote: note,
      };
    }),
  };
}
