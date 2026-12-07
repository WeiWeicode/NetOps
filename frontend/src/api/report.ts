/**
 * 管理報告 API 呼叫與工具函式(RP-3;docs/API.md §16、docs/INCIDENT-REPORT-PLAN.md §4.3–§4.8)。
 */
import { http } from './gateway';
import type { TimelineItem } from './incident';

export type ReportType = 'weekly' | 'monthly' | 'quarterly';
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
    /** 各來源缺漏的日子(B6;舊版已發布報告沒有此欄位) */
    missingBySource?: { pa: string[]; ad: string[] };
    prevMissingBySource?: { pa: string[]; ad: string[] };
    topApproximate: boolean;
  };
  /** R4 / R5 是否因 PA 缺資料而不足(B6;舊版報告沒有此欄位) */
  r45Insufficient?: boolean;
  r1Kpis: ReportKpiItem[];
  r2Trend: {
    granularity: 'day' | 'week';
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
}

export interface ReportRecord extends ReportSummaryItem {
  summary: string | null;
  content: ReportContent;
}

export interface RollupStatusSummary {
  sources: string[];
  coverage: { from: string | null; to: string | null };
  okCount: number;
  failedDays: { day: string; source: string; error: string | null; computedAt: string }[];
  missingDays: string[];
  lastError: { day: string; source: string; error: string | null; computedAt: string } | null;
}

export const REPORT_TYPE_LABELS: Record<ReportType, string> = {
  weekly: '週報',
  monthly: '月報',
  quarterly: '季報',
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
  rollupBackfill: (body: { from?: string; to?: string; days?: number; force?: boolean }) =>
    http.post<{ jobId: string; from: string; to: string; totalDays: number }>('/api/netops/reports/rollups/backfill', body),
};

const SOURCE_NOTICE_LABEL = { pa: '防火牆 PA', ad: 'AD' } as const;

/**
 * 報告頂端的缺資料提示(B6):依來源說明缺幾天、哪幾天、影響哪些區塊;
 * 舊版報告沒有 missingBySource 時只說總天數。沒有缺漏回 null。
 */
export function reportMissingNotice(meta: ReportContent['meta']): string | null {
  if (!meta.missingDays.length) return null;
  const by = meta.missingBySource;
  const fmt = (days: string[]) => days.slice(0, 5).join('、') + (days.length > 5 ? ` 等 ${days.length} 天` : '');
  if (!by) return `本期共有 ${meta.missingDays.length} 天缺少每日統計資料（${fmt(meta.missingDays)}），缺漏項目已標示「資料不足」且不計為 0。`;
  const parts: string[] = [];
  if (by.pa.length) parts.push(`${SOURCE_NOTICE_LABEL.pa}缺 ${by.pa.length} 天（${fmt(by.pa)}），PA 類指標、威脅趨勢、嚴重度與 Top 5 標示「資料不足」`);
  if (by.ad.length) parts.push(`${SOURCE_NOTICE_LABEL.ad} 缺 ${by.ad.length} 天（${fmt(by.ad)}），AD 類指標與 AD 安全區塊標示「資料不足」`);
  return `本期缺少每日統計資料：${parts.join('；')}。缺漏不計為 0。`;
}
