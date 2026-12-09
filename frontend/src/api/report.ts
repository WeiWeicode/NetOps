/**
 * 管理報告 API 呼叫與工具函式(RP-3;docs/API.md §16、docs/INCIDENT-REPORT-PLAN.md §4.3–§4.8)。
 */
import { http } from './gateway';
import type { TimelineItem } from './incident';

export type ReportType = 'weekly' | 'monthly' | 'quarterly' | 'yearly';
export type ReportStatus = 'draft' | 'published';

export interface ReportSummaryItem {
  type: ReportType;
  periodKey: string;
  status: ReportStatus;
  missingDays: string[];
  generatedAt: string;
  publishedAt: string | null;
  publishedBy: { emp: string; name: string } | null;
  version: string;
}

export interface ReportKpiItem {
  key: string;
  label: string;
  value: number | null;
  prev: number | null;
  deltaPct: number | null;
  yoy?: number | null;
  unit: string;
  higherIsWorse: boolean;
  insufficient: boolean;
}

export interface ReportContent {
  meta: {
    type: ReportType;
    periodKey: string;
    fromDay: string;
    toDay: string;
    prevPeriodKey: string;
    prevFromDay: string;
    prevToDay: string;
    yoyPeriodKey?: string;
    missingDays: string[];
    prevMissingDays: string[];
    /** 各來源缺漏的日子(B6 / VP-5;舊版已發布報告沒有 vpn 或此欄位) */
    missingBySource?: { pa: string[]; ad: string[]; vpn?: string[] };
    prevMissingBySource?: { pa: string[]; ad: string[]; vpn?: string[] };
    topApproximate: boolean;
  };
  /** R4 / R5 是否因 PA 缺資料而不足(B6;舊版報告沒有此欄位) */
  r45Insufficient?: boolean;
  r1Kpis: ReportKpiItem[];
  r2Trend: {
    granularity: 'day' | 'week' | 'month';
    labels: string[];
    current: (number | null)[];
    previous: (number | null)[];
  };
  r3Severity: {
    current: { critical: number; high: number; medium: number; low: number } | null;
    previous: { critical: number; high: number; medium: number; low: number } | null;
  };
  r4TopThreats: { name: string; count: number; prevCount: number | null; deltaPct: number | null; isNew: boolean; severity: string | null }[];
  r5TopCountries: { country: string; count: number; prevCount: number | null; deltaPct: number | null }[];
  r6AdSecurity: {
    trend: { day: string; authFail: number | null; lockout: number | null }[];
    repeatLockoutAccounts: number | null;
    prevRepeatLockoutAccounts: number | null;
    insufficient: boolean;
  };
  r7Incidents: {
    opened: number;
    resolved: number;
    unresolved: number;
    avgResolveMinutes: number | null;
    resolveRatePct: number | null;
    byCategory: Record<string, number>;
    gantt: Pick<TimelineItem, 'id' | 'title' | 'severity' | 'category' | 'status' | 'sources' | 'occurredFrom' | 'openedAt' | 'resolvedAt'>[];
  };
  /** VP-5:R9 VPN 使用(舊版已發布報告無此欄位) */
  r9VpnUsage?: {
    users: number | null;
    prevUsers: number | null;
    usersDeltaPct: number | null;
    /** V5-L2:退回以日最大使用人數近似時為 true */
    usersApproximate?: boolean;
    sessions: number | null;
    prevSessions: number | null;
    totalHours: number | null;
    prevTotalHours: number | null;
    hoursDeltaPct: number | null;
    avgHoursPerUser: number | null;
    prevAvgHoursPerUser: number | null;
    peakConcurrent: number | null;
    prevPeakConcurrent: number | null;
    peakDeltaPct: number | null;
    trend: {
      granularity: 'day' | 'week' | 'month';
      labels: string[];
      current: (number | null)[];
      previous: (number | null)[];
    };
    insufficient: boolean;
  };
  /** VP-5:R10 VPN 安全(舊版已發布報告無此欄位) */
  r10VpnSecurity?: {
    failCount: number | null;
    prevFailCount: number | null;
    failDeltaPct: number | null;
    failIps: number | null;
    prevFailIps: number | null;
    foreignSuccess: number | null;
    prevForeignSuccess: number | null;
    topFailCountries: { country: string; count: number; prevCount: number | null; deltaPct: number | null }[];
    insufficient: boolean;
  };
}

export interface ReportRecord extends ReportSummaryItem {
  summary: string | null;
  content: ReportContent;
}

export interface RollupStatusSummary {
  sources: string[];
  coverage: { from: string | null; to: string | null };
  okCount: number;
  failedCount?: number;
  nodataCount?: number;
  failedDays: { day: string; source: string; error: string | null; computedAt: string }[];
  nodataDays?: { day: string; source: string; reason: string | null; computedAt: string }[];
  missingDays: string[];
  lastError: { day: string; source: string; error: string | null; computedAt: string } | null;
}

export const REPORT_TYPE_LABELS: Record<ReportType, string> = {
  weekly: '週報',
  monthly: '月報',
  quarterly: '季報',
  yearly: '年報',
};

/** 判斷草稿是否超過 3 個工作天尚未發布(企劃 §4.5) */
export function isDraftOverdue(generatedAt: string, nowMs = Date.now()): boolean {
  const startMs = Date.parse(generatedAt);
  if (!Number.isFinite(startMs) || nowMs <= startMs) return false;
  let workDays = 0;
  let cur = startMs + 86_400_000;
  while (cur <= nowMs && workDays < 10) {
    const dow = new Date(cur + 8 * 3_600_000).getUTCDay();
    if (dow !== 0 && dow !== 6) workDays++;
    cur += 86_400_000;
  }
  return workDays > 3;
}

/** 指標升降語意色(§4.8:威脅/失敗/未結上升為 danger,阻擋率/結案率上升為 success) */
export function kpiDeltaTone(deltaPct: number | null, higherIsWorse: boolean): 'danger' | 'success' | 'neutral' {
  if (deltaPct === null || deltaPct === 0) return 'neutral';
  if (higherIsWorse) return deltaPct > 0 ? 'danger' : 'success';
  return deltaPct > 0 ? 'success' : 'danger';
}

export interface ReportJobView<R = unknown> {
  id: string;
  status: 'queued' | 'running' | 'done' | 'failed' | 'cancelled';
  result?: R | null;
  error?: { code: string; message: string } | null;
}

export const reportApi = {
  list: (type?: ReportType) => http.get<{ items: ReportSummaryItem[] }>('/api/netops/reports', { query: type ? { type } : {} }),
  listDrafts: (type?: ReportType) => http.get<{ items: ReportSummaryItem[] }>('/api/netops/reports/drafts', { query: type ? { type } : {} }),
  get: (type: ReportType, periodKey: string) =>
    http.get<ReportRecord>(`/api/netops/reports/${encodeURIComponent(type)}/${encodeURIComponent(periodKey)}`),
  getDraft: (type: ReportType, periodKey: string) =>
    http.get<ReportRecord>(`/api/netops/reports/${encodeURIComponent(type)}/${encodeURIComponent(periodKey)}/draft`),
  regenerate: (type: ReportType, periodKey: string) =>
    http.post<ReportRecord>(`/api/netops/reports/${encodeURIComponent(type)}/${encodeURIComponent(periodKey)}/regenerate`, {}),
  updateSummary: (type: ReportType, periodKey: string, body: { version: string; summary: string | null }) =>
    http.patch<ReportRecord>(`/api/netops/reports/${encodeURIComponent(type)}/${encodeURIComponent(periodKey)}`, body),
  publish: (type: ReportType, periodKey: string) =>
    http.post<ReportRecord>(`/api/netops/reports/${encodeURIComponent(type)}/${encodeURIComponent(periodKey)}/publish`, {}),
  unpublish: (type: ReportType, periodKey: string) =>
    http.post<ReportRecord>(`/api/netops/reports/${encodeURIComponent(type)}/${encodeURIComponent(periodKey)}/unpublish`, {}),
  aiDraft: (type: ReportType, periodKey: string) =>
    http.post<{ jobId: string }>(`/api/netops/reports/${encodeURIComponent(type)}/${encodeURIComponent(periodKey)}/ai-draft`, {}),
  getJob: <R = unknown>(jobId: string) => http.get<ReportJobView<R>>(`/api/netops/reports/jobs/${encodeURIComponent(jobId)}`),
  rollupStatus: () => http.get<RollupStatusSummary>('/api/netops/reports/rollups/status'),
  rollupBackfill: (body: { from?: string; to?: string; days?: number; force?: boolean; sources?: string[] }) =>
    http.post<{ jobId: string; from: string; to: string; totalDays: number }>('/api/netops/reports/rollups/backfill', body),
};

const SOURCE_NOTICE_LABEL = { pa: '防火牆 PA', ad: 'AD', vpn: 'VPN' } as const;

/**
 * 報告頂端的缺資料提示(B6 / VP-5):依來源說明缺幾天、哪幾天、影響哪些區塊;
 * 舊版報告沒有 missingBySource 或沒有 vpn 時照常顯示。沒有缺漏回 null。
 */
export function reportMissingNotice(meta: ReportContent['meta']): string | null {
  const by = meta.missingBySource;
  const hasAnyMissing = meta.missingDays.length > 0 || (by?.vpn?.length ?? 0) > 0;
  if (!hasAnyMissing) return null;
  const fmt = (days: string[]) => days.slice(0, 5).join('、') + (days.length > 5 ? ` 等 ${days.length} 天` : '');
  if (!by) return `本期共有 ${meta.missingDays.length} 天缺少每日統計資料（${fmt(meta.missingDays)}），缺漏項目已標示「資料不足」且不計為 0。`;
  const parts: string[] = [];
  if (by.pa.length) parts.push(`${SOURCE_NOTICE_LABEL.pa}缺 ${by.pa.length} 天（${fmt(by.pa)}），PA 類指標、威脅趨勢、嚴重度與 Top 5 標示「資料不足」`);
  if (by.ad.length) parts.push(`${SOURCE_NOTICE_LABEL.ad} 缺 ${by.ad.length} 天（${fmt(by.ad)}），AD 類指標與 AD 安全區塊標示「資料不足」`);
  if (by.vpn && by.vpn.length) parts.push(`${SOURCE_NOTICE_LABEL.vpn} 缺 ${by.vpn.length} 天（${fmt(by.vpn)}），VPN 使用與安全區塊（R9、R10）標示「資料不足」`);
  if (!parts.length) return null;
  return `本期缺少每日統計資料：${parts.join('；')}。缺漏不計為 0。`;
}

// ---------- P1 / P2:管理報告期間工具(與 backend/src/modules/report/period.ts 規則一致) ----------
const TAIPEI_OFFSET_MS = 8 * 3_600_000;

function fmtUtcYmd(d: Date): string {
  return d.toISOString().slice(0, 10);
}

/** ISO 週序(週一起算):回傳該 ISO 週的週一 UTC 日期 */
export function isoWeekMonday(isoYear: number, isoWeek: number): Date {
  const jan4 = new Date(Date.UTC(isoYear, 0, 4));
  const jan4Dow = (jan4.getUTCDay() + 6) % 7; // 0 = 週一
  const week1MondayMs = jan4.getTime() - jan4Dow * 86_400_000;
  return new Date(week1MondayMs + (isoWeek - 1) * 7 * 86_400_000);
}

/** 將 UTC 日期轉成 ISO 週鍵 YYYY-Www */
export function dateToIsoWeekKey(d: Date): string {
  const dt = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
  const dow = (dt.getUTCDay() + 6) % 7;
  dt.setUTCDate(dt.getUTCDate() - dow + 3); // 該週週四決定 ISO 年份
  const isoYear = dt.getUTCFullYear();
  const jan4 = new Date(Date.UTC(isoYear, 0, 4));
  const jan4Dow = (jan4.getUTCDay() + 6) % 7;
  const week1Thu = jan4.getTime() - jan4Dow * 86_400_000 + 3 * 86_400_000;
  const weekNo = 1 + Math.round((dt.getTime() - week1Thu) / (7 * 86_400_000));
  return `${isoYear}-W${String(weekNo).padStart(2, '0')}`;
}

export function isoWeeksInYear(isoYear: number): number {
  const dec28 = new Date(Date.UTC(isoYear, 11, 28));
  return Number(dateToIsoWeekKey(dec28).slice(6));
}

/** 計算 periodKey 的起迄日期 YYYY-MM-DD(格式不合法回 null) */
export function periodDateRange(type: ReportType, periodKey: string): { fromDay: string; toDay: string } | null {
  if (type === 'weekly') {
    const m = /^(\d{4})-W(0[1-9]|[1-4]\d|5[0-3])$/.exec(periodKey);
    if (!m) return null;
    const year = Number(m[1]);
    const week = Number(m[2]);
    if (week > isoWeeksInYear(year)) return null;
    const mon = isoWeekMonday(year, week);
    const sun = new Date(mon.getTime() + 6 * 86_400_000);
    return { fromDay: fmtUtcYmd(mon), toDay: fmtUtcYmd(sun) };
  }
  if (type === 'monthly') {
    const m = /^(\d{4})-(0[1-9]|1[0-2])$/.exec(periodKey);
    if (!m) return null;
    const y = Number(m[1]);
    const mo = Number(m[2]);
    return { fromDay: fmtUtcYmd(new Date(Date.UTC(y, mo - 1, 1))), toDay: fmtUtcYmd(new Date(Date.UTC(y, mo, 0))) };
  }
  if (type === 'yearly') {
    const m = /^(\d{4})$/.exec(periodKey);
    if (!m) return null;
    const y = Number(m[1]);
    return { fromDay: `${y}-01-01`, toDay: `${y}-12-31` };
  }
  const m = /^(\d{4})-Q([1-4])$/.exec(periodKey);
  if (!m) return null;
  const y = Number(m[1]);
  const q = Number(m[2]);
  const startMo = (q - 1) * 3;
  return { fromDay: fmtUtcYmd(new Date(Date.UTC(y, startMo, 1))), toDay: fmtUtcYmd(new Date(Date.UTC(y, startMo + 3, 0))) };
}

/** P2:報告抬頭期間文字(例 2026-W45（2026-11-02 ~ 2026-11-08）;舊報告無日期時僅顯示代碼) */
export function formatMetaPeriod(periodKey: string, fromDay?: string | null, toDay?: string | null): string {
  return fromDay && toDay ? `${periodKey}（${fromDay} ~ ${toDay}）` : periodKey;
}

/** P1:下拉選項文字(週報與季報附 MM-DD ~ MM-DD,月報與年報顯示代碼;已有報告時加註狀態) */
export function formatPeriodOptionLabel(type: ReportType, periodKey: string, status?: ReportStatus): string {
  const bounds = periodDateRange(type, periodKey);
  const base =
    bounds && type !== 'monthly' && type !== 'yearly'
      ? `${periodKey}（${bounds.fromDay.slice(5)} ~ ${bounds.toDay.slice(5)}）`
      : periodKey;
  if (!status) return base;
  return `${base} · ${status === 'draft' ? '草稿' : '已發布'}`;
}

/** P1:產生最近已結束的期間清單(週報 12 週、月報 12 月、季報 4 季,不含尚未結束期間) */
export function recentCompletedPeriods(
  type: ReportType,
  now = new Date(),
): { periodKey: string; fromDay: string; toDay: string }[] {
  const taipei = new Date(now.getTime() + TAIPEI_OFFSET_MS);
  const taipeiToday = fmtUtcYmd(taipei);
  const y = taipei.getUTCFullYear();
  const m = taipei.getUTCMonth();
  const d = taipei.getUTCDate();
  const out: { periodKey: string; fromDay: string; toDay: string }[] = [];

  if (type === 'weekly') {
    const todayUtc = new Date(Date.UTC(y, m, d));
    const dow = (todayUtc.getUTCDay() + 6) % 7;
    // 上一週週一(必已結束:上週週日 < taipeiToday)
    const lastCompletedMonMs = todayUtc.getTime() - (dow + 7) * 86_400_000;
    for (let i = 0; i < 12; i++) {
      const mon = new Date(lastCompletedMonMs - i * 7 * 86_400_000);
      const sun = new Date(mon.getTime() + 6 * 86_400_000);
      const fromDay = fmtUtcYmd(mon);
      const toDay = fmtUtcYmd(sun);
      if (toDay < taipeiToday) {
        out.push({ periodKey: dateToIsoWeekKey(mon), fromDay, toDay });
      }
    }
    return out;
  }

  if (type === 'monthly') {
    for (let i = 1; i <= 12; i++) {
      const first = new Date(Date.UTC(y, m - i, 1));
      const last = new Date(Date.UTC(y, m - i + 1, 0));
      const periodKey = `${first.getUTCFullYear()}-${String(first.getUTCMonth() + 1).padStart(2, '0')}`;
      const fromDay = fmtUtcYmd(first);
      const toDay = fmtUtcYmd(last);
      if (toDay < taipeiToday) out.push({ periodKey, fromDay, toDay });
    }
    return out;
  }

  if (type === 'yearly') {
    for (let i = 1; i <= 5; i++) {
      const yr = y - i;
      const fromDay = `${yr}-01-01`;
      const toDay = `${yr}-12-31`;
      if (toDay < taipeiToday) out.push({ periodKey: String(yr), fromDay, toDay });
    }
    return out;
  }

  const curQ = Math.floor(m / 3) + 1;
  let qY = y;
  let qN = curQ;
  for (let i = 0; i < 4; i++) {
    qN -= 1;
    if (qN < 1) {
      qN = 4;
      qY -= 1;
    }
    const startMo = (qN - 1) * 3;
    const first = new Date(Date.UTC(qY, startMo, 1));
    const last = new Date(Date.UTC(qY, startMo + 3, 0));
    const fromDay = fmtUtcYmd(first);
    const toDay = fmtUtcYmd(last);
    if (toDay < taipeiToday) out.push({ periodKey: `${qY}-Q${qN}`, fromDay, toDay });
  }
  return out;
}

/** P1:合併既有報告/草稿與最近已結束期間(去重、依最新在前排序,排除尚未結束期間) */
export function buildRegenPeriodOptions(
  type: ReportType,
  existing: ReportSummaryItem[],
  now = new Date(),
): { value: string; label: string }[] {
  const taipeiToday = fmtUtcYmd(new Date(now.getTime() + TAIPEI_OFFSET_MS));
  const statusByKey = new Map<string, ReportStatus>();
  for (const item of existing) {
    if (item.type === type) statusByKey.set(item.periodKey, item.status);
  }
  const seen = new Map<string, string>(); // periodKey -> fromDay(排序用)
  for (const p of recentCompletedPeriods(type, now)) {
    seen.set(p.periodKey, p.fromDay);
  }
  for (const item of existing) {
    if (item.type !== type || seen.has(item.periodKey)) continue;
    const bounds = periodDateRange(type, item.periodKey);
    if (bounds && bounds.toDay < taipeiToday) {
      seen.set(item.periodKey, bounds.fromDay);
    }
  }
  return [...seen.entries()]
    .sort((a, b) => b[1].localeCompare(a[1]))
    .map(([periodKey]) => ({
      value: periodKey,
      label: formatPeriodOptionLabel(type, periodKey, statusByKey.get(periodKey)),
    }));
}
