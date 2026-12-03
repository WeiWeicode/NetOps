/**
 * AD 圖表與熱力圖 API(AV-2 / AV-4;docs/AD-VIZ-PLAN.md §3、§5):
 *   - GET    /api/netops/ad/insight       (netops.ad.read)      AD 儀表板 C1–C11
 *   - GET    /api/netops/ad/heatmap       (netops.ad.read)      AD 活動熱力圖(年 / 月 / 日 / 星期 × 小時)
 *   - GET    /api/netops/ad/slice         (netops.ad-log.read)  AD 時段明細(30 秒內回 200,超過回 202 工作)
 *   - GET    /api/netops/ad/slices/{id}   (netops.ad-log.read)  查詢 AD 時段明細工作
 *   - DELETE /api/netops/ad/slices/{id}   (netops.ad-log.read)  取消 AD 時段明細工作(冪等 204)
 * 姓名、部門等個資僅供即時顯示,不寫入網址、不存瀏覽器儲存空間。
 */
import { http } from './gateway';
import type { Job } from './jobs';
import type { IpNameLabel } from '@/composables/ipNames';

/* ───────────── 帳號 ↔ IP 對照表連動型別 ───────────── */

/**
 * 來源 IP 與帳號的關係(backend/src/modules/ip-names/account.ts):
 *   - self:本人電腦
 *   - other:他人電腦(醒目標示)
 *   - unlinked:對照表有此 IP 但無工號
 *   - unregistered:未登記
 *   - unknown:非工號帳號 / 電腦帳號,不判斷
 */
export type AdSourceRelation = 'self' | 'other' | 'unlinked' | 'unregistered' | 'unknown';

export interface AdHolder {
  ip: string;
  employeeId: string;
  name: string;
  deptCode: string;
  department: string;
  device: string;
  deviceType: string;
}

export interface AdOwnerDevice {
  ip: string;
  device: string;
  deviceType: string;
  lastSeenAt: string | null;
}

export interface AdOwner {
  employeeId: string;
  name: string;
  deptCode: string;
  department: string;
  devices: AdOwnerDevice[];
}

export interface AdLinkedSource {
  ip: string;
  relation: AdSourceRelation;
  holder: AdHolder | null;
}

export interface AdAccountInfo {
  account: string;
  employeeId: string | null;
  machine: boolean;
  owner: AdOwner | null;
  sources: AdLinkedSource[];
  relation: AdSourceRelation | null;
}

/* ───────────── 儀表板 C1–C11 ───────────── */

export interface AdInsightQuery {
  /** YYYY-MM-DD(含當天),最長 90 天 */
  from: string;
  to: string;
  /** 列入電腦帳號(結尾 $),預設 false */
  includeMachine?: boolean;
}

export interface AdKpiCounts {
  total: number;
  issue: number;
  fail: number;
  lockout: number;
  priv: number;
  accountChanges: number;
}

export interface AdKpi extends AdKpiCounts {
  /** 彙總表實際涵蓋起點(ISO 8601 +08:00);彙總無資料時 null(AC-02) */
  coverFrom?: string | null;
  /** 彙總起點晚於期間開始或彙總無資料時為 true(AC-02) */
  partial?: boolean;
  /** 前一個同長度期間;資料不足一整期時 null(畫面不顯示增減) */
  prev: AdKpiCounts | null;
  prevFrom: string;
  prevTo: string;
}

/** C2 時間序列:數值 null = 無資料(彙總表起點之前),0 = 無事件 */
export interface AdTrendPoint {
  t: string;
  fail: number | null;
  lockout: number | null;
  priv: number | null;
  accountChanges: number | null;
  total: number | null;
}

export interface AdTopFailAccount extends AdAccountInfo {
  fails: number;
  failSources: number;
  topReason: string;
  lastFailAt: string | null;
}

export interface AdTopLockout extends AdAccountInfo {
  lockouts: number;
  lastLockAt: string | null;
  workstations: string[];
  max24h: number;
  /** 24 小時內 ≥ 3 次為反覆鎖定 */
  repeated: boolean;
}

export interface AdFailReason {
  reason: string;
  count: number;
}

export interface AdTopFailSource {
  ip: string;
  fails: number;
  accounts: number;
  holder: AdHolder | null;
}

export interface AdSprayPoint {
  ip: string;
  accounts: number;
  fails: number;
}

export type AdDeptGroup = 'dept' | 'unregistered' | 'non-employee';

export interface AdDepartmentStat {
  group: AdDeptGroup;
  deptCode: string;
  department: string;
  fails: number;
  lockouts: number;
  accounts: number;
}

export interface AdPrivChange {
  time: string;
  eventId: number;
  action: string;
  actor: string;
  target: string;
  group: string;
  computer: string;
  privileged: boolean;
}

export interface AdLifecyclePoint {
  t: string;
  created: number;
  deleted: number;
  disabled: number;
  enabled: number;
  passwordReset: number;
}

export interface AdDcLastEvent {
  computer: string;
  at: string | null;
}

export interface AdDcVolume {
  computers: string[];
  points: { t: string; computer: string; count: number }[];
  /** 每台 DC 期間內最後一筆事件時間(C11 / AC-08) */
  lastEventAt?: AdDcLastEvent[] | null;
}

export interface AdNoAccountWorkstation {
  workstation: string;
  count: number;
  topReason: string;
  lastAt: string;
  dcs: string[];
}

/** 無帳號的驗證失敗(4776 NTLM 帳號空白,AC-01) */
export interface AdNoAccountAuthFails {
  total: number;
  sources: number;
  workstations: AdNoAccountWorkstation[];
  truncated?: boolean;
}

export interface AdInsightResponse {
  from: string;
  to: string;
  includeMachine: boolean;
  bucketSeconds: number;
  detailBucketSeconds: number;
  coverage: {
    since: string | null;
    rawFrom: string;
    rawPartial: boolean;
  };
  kpi: AdKpi;
  trend: AdTrendPoint[];
  topFailAccounts: AdTopFailAccount[];
  topLockouts: AdTopLockout[];
  failReasons: AdFailReason[];
  topFailSources: AdTopFailSource[];
  spray: AdSprayPoint[];
  sprayTruncated: boolean;
  departments: AdDepartmentStat[];
  accountsTruncated: boolean;
  privChanges: AdPrivChange[];
  privChangesTruncated: boolean;
  lifecycle: AdLifecyclePoint[];
  dcVolume: AdDcVolume;
  /** 無帳號的驗證失敗(AC-01;舊後端可能缺此欄) */
  noAccountAuthFails?: AdNoAccountAuthFails | null;
  notes: string[];
  generatedAt: string;
  names?: Record<string, IpNameLabel>;
}

/* ───────────── 熱力圖 ───────────── */

export type AdHeatGranularity = 'year' | 'month' | 'day' | 'week';
export type AdHeatMetric = 'fail' | 'lockout' | 'priv';

export interface AdHeatmapQuery {
  granularity: AdHeatGranularity;
  metric?: AdHeatMetric;
  /** YYYY-MM-DD(省略為今天) */
  date?: string;
  /** week 視圖加總幾週(1–13,預設 4) */
  weeks?: number;
}

export interface AdHeatTip {
  total: number;
  fail: number;
  lockout: number;
  priv: number;
  accountChanges: number;
  issue: number;
  /** 近似值(topK) */
  topFailSrc: string | null;
  topFailAccount: string | null;
}

export interface AdHeatCell {
  /** ISO 8601 +08:00 */
  t: string;
  /** null = 無資料(彙總表最早格子之前),與 0 區分 */
  v: number | null;
  level: 0 | 1 | 2 | 3 | 4;
  tip: AdHeatTip;
}

export interface AdWeekCell {
  /** 0 = 星期一 .. 6 = 星期日 */
  dow: number;
  /** 0–23 */
  hour: number;
  /** null = 無資料 */
  v: number | null;
  level: 0 | 1 | 2 | 3 | 4;
  /** 涵蓋的有資料小時數 */
  hours: number;
}
export type AdHeatWeekCell = AdWeekCell;

export interface AdTimeHeatmapResponse {
  granularity: 'year' | 'month' | 'day';
  metric: AdHeatMetric;
  date: string;
  from: string;
  to: string;
  bucketSeconds: number;
  coverage: { since: string | null };
  levels: { method: 'quantile'; thresholds: number[] };
  cells: AdHeatCell[];
  generatedAt: string;
  names?: Record<string, IpNameLabel>;
}

export interface AdWeekHeatmapResponse {
  granularity: 'week';
  metric: AdHeatMetric;
  date: string;
  weeks: number;
  from: string;
  to: string;
  coverage: { since: string | null };
  levels: { method: 'quantile'; thresholds: number[] };
  cells: AdWeekCell[];
  generatedAt: string;
  names?: Record<string, IpNameLabel>;
}

export type AdHeatmapResponse = AdTimeHeatmapResponse | AdWeekHeatmapResponse;
export const isWeekHeatmap = (r: AdHeatmapResponse): r is AdWeekHeatmapResponse => r.granularity === 'week';

/* ───────────── 時段明細(熱 / 冷路由 + 202 工作) ───────────── */

export type AdSliceMetric = 'all' | 'fail' | 'lockout' | 'priv';
export type AdSliceSource = 'hot' | 'cold' | 'mixed';

export interface AdSliceQuery {
  /** ISO 8601 含時區;end − start ≤ 1 天 */
  start: string;
  end: string;
  metric?: AdSliceMetric;
  account?: string;
  ip?: string;
  computer?: string;
  /** 0–200,預設 100 */
  rows?: number;
}

export interface AdSliceSummary {
  total: number;
  fail: number;
  /** 無帳號的驗證失敗(4776 帳號空白;AC-01,舊後端可能缺此欄) */
  noAccount?: number;
  lockout: number;
  priv: number;
  accountChanges: number;
  issue: number;
}

export interface AdSliceAccountTop {
  key: string;
  count: number;
  employeeId: string | null;
  name: string;
  deptCode: string;
  department: string;
}

export interface AdSliceEventIdTop {
  key: number;
  name: string;
  count: number;
}

export interface AdSliceKeyCount {
  key: string;
  count: number;
}

export interface AdSliceRow {
  time: string;
  eventId: number;
  channel: string;
  level: string;
  computer: string;
  account: string;
  actor: string;
  target: string;
  group: string;
  privileged: boolean;
  ip: string;
  workstation: string;
  reason: string;
  /** 訊息第一行(最多 200 字) */
  summary: string;
  source: string;
}

export interface AdSliceResult {
  source: AdSliceSource;
  start: string;
  end: string;
  filters: Record<string, string>;
  summary: AdSliceSummary;
  top: {
    accounts: AdSliceAccountTop[];
    sources: AdSliceKeyCount[];
    eventIds: AdSliceEventIdTop[];
    computers: AdSliceKeyCount[];
    reasons: AdSliceKeyCount[];
  };
  rows: AdSliceRow[];
  rowsLimit: number;
  rowsTruncated: boolean;
  seconds: number;
  names?: Record<string, IpNameLabel>;
}

export type AdSliceJob = Job<AdSliceResult, Record<string, unknown>>;

/** 200 結果有 source;202 工作有 kind = 'ad-slice' */
export const isAdSliceJob = (x: AdSliceResult | AdSliceJob): x is AdSliceJob => (x as AdSliceJob).kind === 'ad-slice';

export type AdSliceResponse = { kind: 'result'; result: AdSliceResult } | { kind: 'job'; job: AdSliceJob };

/* ───────────── API 函式 ───────────── */

export const adInsight = (q: AdInsightQuery, opts: { signal?: AbortSignal } = {}) =>
  http.get<AdInsightResponse>('/api/netops/ad/insight', {
    query: { from: q.from, to: q.to, includeMachine: q.includeMachine ? true : undefined },
    signal: opts.signal,
  });

export const adHeatmap = (q: AdHeatmapQuery, opts: { signal?: AbortSignal } = {}) =>
  http.get<AdHeatmapResponse>('/api/netops/ad/heatmap', {
    query: {
      granularity: q.granularity,
      metric: q.metric ?? 'fail',
      date: q.date,
      weeks: q.granularity === 'week' ? q.weeks : undefined,
    },
    signal: opts.signal,
  });

export const adSlice = async (q: AdSliceQuery, opts: { signal?: AbortSignal } = {}): Promise<AdSliceResponse> => {
  const r = await http.get<AdSliceResult | AdSliceJob>('/api/netops/ad/slice', {
    query: { ...q },
    signal: opts.signal,
  });
  return isAdSliceJob(r) ? { kind: 'job', job: r } : { kind: 'result', result: r };
};

export const adSliceJob = (id: string) => http.get<AdSliceJob>(`/api/netops/ad/slices/${encodeURIComponent(id)}`);

/** 冪等取消(204) */
export const cancelAdSlice = (id: string) => http.delete<void>(`/api/netops/ad/slices/${encodeURIComponent(id)}`);

export const adViz = {
  insight: adInsight,
  heatmap: adHeatmap,
  slice: adSlice,
  sliceJob: adSliceJob,
  cancelSlice: cancelAdSlice,
};
