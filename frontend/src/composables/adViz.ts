/**
 * AD 分析儀表板與熱力圖狀態與純函式(AV-4;docs/AD-VIZ-PLAN.md §3、§5、MR !204):
 *   - useAdInsight:儀表板期間(今天 / 7 天 / 30 天 / 自訂 ≤ 90 天)、含電腦帳號開關、60 秒自動刷新、429 依 Retry-After 自動重試一次
 *   - useAdHeatmap:年 / 月 / 日 / 星期 × 小時(1–13 週)熱力圖與指標切換(登入失敗 / 帳號鎖定 / 特權異動)、下鑽與時段條件組裝
 *   - useAdSlice:時段明細抽屜狀態(202 以 useJob 輪詢、關抽屜取消、429 自動重試一次、409 / 404 / 503 錯誤解析且一律附 requestId)
 *   - 安全原則:姓名、部門與電腦名稱不寫進網址、不存瀏覽器儲存空間
 */
import { computed, getCurrentScope, onScopeDispose, ref, shallowRef, watch, type Ref } from 'vue';
import { AD_SEARCH_MAX_DAYS } from '@/api/ad';
import {
  adHeatmap,
  adInsight,
  adSlice,
  adSliceJob,
  cancelAdSlice,
  type AdDepartmentStat,
  type AdHeatCell,
  type AdHeatGranularity,
  type AdHeatMetric,
  type AdHeatWeekCell,
  type AdHeatmapResponse,
  type AdInsightResponse,
  type AdSliceJob,
  type AdSliceMetric,
  type AdSliceQuery,
  type AdSliceResult,
  type AdSourceRelation,
} from '@/api/adViz';
import { ApiError, can, describeError } from '@/api/gateway';
import { API } from '@/api/perms';
import type { SliceSource } from '@/api/slice';
import { useJob } from './useJob';
import { HIDDEN_FACTOR } from './usePolling';
import { addDays, addMonths, clampSliceEnd, dayStartMs, spanDays, taipeiDay } from './vizTime';

/** 特權群組異動相關事件 ID(對應後端 backend/src/infra/clickhouse/ad-charts.ts PRIV / adlog.js) */
export const AD_PRIV_EVENT_IDS = '4727,4728,4729,4730,4731,4732,4733,4734,4735,4737,4754,4755,4756,4757,4758,1102,4794';
/** 帳號異動事件 ID(對應後端 backend/src/infra/clickhouse/ad-reader.ts ACCOUNT_CHANGE_IDS) */
export const AD_ACCOUNT_CHANGE_EVENT_IDS =
  '4720,4722,4725,4726,4724,4738,4781,4767,4741,4743,4727,4731,4754,4728,4729,4732,4733,4756,4757,4704,4794';

export type AdRangePreset = 'today' | '7d' | '30d' | 'custom';
export const AD_INSIGHT_MAX_DAYS = 90;
export const AD_INSIGHT_REFRESH_MS = 60_000;
export const AD_DAY_VIEW_DAYS = 365;
export const AD_WEEK_MIN = 1;
export const AD_WEEK_MAX = 13;
export const AD_SLICE_TIMEOUT_MS = 45_000;

export const AD_RANGE_PRESETS: readonly { value: AdRangePreset; label: string; days?: number }[] = [
  { value: 'today', label: '今天', days: 1 },
  { value: '7d', label: '7 天', days: 7 },
  { value: '30d', label: '30 天', days: 30 },
  { value: 'custom', label: '自訂' },
];

export const AD_HEAT_GRANULARITY_OPTIONS: readonly { value: AdHeatGranularity; label: string }[] = [
  { value: 'year', label: '年' },
  { value: 'month', label: '月' },
  { value: 'day', label: '日' },
  { value: 'week', label: '星期 × 小時' },
];

export const AD_HEAT_METRIC_OPTIONS: readonly { value: AdHeatMetric; label: string }[] = [
  { value: 'fail', label: '登入失敗' },
  { value: 'lockout', label: '帳號鎖定' },
  { value: 'priv', label: '特權異動' },
];

export const AD_DOW_LABELS = ['週一', '週二', '週三', '週四', '週五', '週六', '週日'] as const;

/** C3 / C4 來源 IP 與帳號的關係標示(MR !204 relation 值) */
export const AD_RELATION_META: Record<AdSourceRelation, { label: string; tone: 'success' | 'danger' | 'warning' | 'neutral'; prominent: boolean }> = {
  self: { label: '本人電腦', tone: 'success', prominent: false },
  other: { label: '他人電腦', tone: 'danger', prominent: true },
  unlinked: { label: '對照表無工號', tone: 'warning', prominent: false },
  unregistered: { label: '未登記', tone: 'neutral', prominent: false },
  unknown: { label: '非工號帳號', tone: 'neutral', prominent: false },
};

/** C8 部門分組顯示名稱(純文字,不放網址) */
export function adDeptLabel(d: Pick<AdDepartmentStat, 'group' | 'deptCode' | 'department'>): string {
  if (d.group === 'unregistered') return '未登記';
  if (d.group === 'non-employee') return '非工號帳號';
  return [d.deptCode, d.department].filter(Boolean).join(' ') || '未分類部門';
}

/** 錯誤物件的 requestId 尾註(一律顯示,方便對照後端日誌) */
export function requestIdSuffix(err: unknown): string {
  if (err instanceof ApiError && err.requestId) return ` (requestId ${err.requestId.slice(0, 12)})`;
  return '';
}

export interface AdMissingDay {
  type?: string;
  day: string;
  status: 'missing' | 'failed' | 'expired' | 'unreadable' | string;
}

const MISSING_STATUS_LABEL: Record<string, string> = {
  missing: '尚未歸檔',
  failed: '歸檔失敗',
  expired: '已過保留期限',
  unreadable: '檔案讀不到',
};

export interface AdVizErrorInfo {
  kind: 'busy' | 'cold-disabled' | 'cold-not-found' | 'out-of-retention' | 'unavailable' | 'other';
  tone: 'info' | 'warning' | 'danger';
  title: string;
  message: string;
  requestId: string | null;
  retryAfter?: number;
  hotFrom?: string;
  earliest?: string;
  missing?: AdMissingDay[];
}

/** 依 !204 錯誤代碼表整理顯示文字,所有情境一律保留 requestId */
export function classifyAdVizError(err: unknown): AdVizErrorInfo {
  if (err instanceof ApiError) {
    const rid = err.requestId ?? null;
    const suffix = requestIdSuffix(err);
    const details = (err.details && typeof err.details === 'object' ? err.details : {}) as Record<string, unknown>;

    if (err.status === 429 || err.code === 'NETOPS_INSIGHT_BUSY' || err.code === 'NETOPS_COLD_QUERY_BUSY') {
      const fallback = err.code === 'NETOPS_COLD_QUERY_BUSY' ? 10 : 5;
      const retryAfter = Math.max(1, Number(details.retryAfter) || fallback);
      return {
        kind: 'busy',
        tone: 'info',
        title: err.code === 'NETOPS_COLD_QUERY_BUSY' ? '歷史冷歸檔查詢忙碌中' : '儀表板計算忙碌中',
        message: `${err.message}${suffix}`,
        requestId: rid,
        retryAfter,
      };
    }

    if (err.status === 409 || err.code === 'NETOPS_COLD_ARCHIVE_DISABLED') {
      const hotFrom = typeof details.hotFrom === 'string' ? details.hotFrom : undefined;
      const hotDay = hotFrom ? hotFrom.slice(0, 10) : '';
      const base = hotDay
        ? `冷歸檔尚未開放，目前最早可查起點為 ${hotDay}（此日期前僅可查看熱力圖格子彙總）。`
        : err.message;
      return {
        kind: 'cold-disabled',
        tone: 'info',
        title: '冷歸檔尚未開放',
        message: `${base}${suffix}`,
        requestId: rid,
        hotFrom,
      };
    }

    if (err.code === 'NETOPS_COLD_ARCHIVE_NOT_FOUND') {
      const missing = Array.isArray(details.missing) ? (details.missing as AdMissingDay[]) : [];
      const dayText = missing
        .map((m) => `${m.day}（${MISSING_STATUS_LABEL[m.status] ?? m.status}）`)
        .join('、');
      const base = dayText ? `冷歸檔缺少以下日期的檔案：${dayText}，無法查詢該時段明細。` : err.message;
      return {
        kind: 'cold-not-found',
        tone: 'info',
        title: '冷歸檔缺少該日資料',
        message: `${base}${suffix}`,
        requestId: rid,
        missing,
      };
    }

    if (err.status === 422 || err.code === 'NETOPS_HEATMAP_OUT_OF_RETENTION') {
      const earliest = typeof details.earliest === 'string' ? details.earliest : undefined;
      const base =
        earliest && !err.message.includes(earliest) ? `${err.message}，最早可查 ${earliest}` : err.message;
      return {
        kind: 'out-of-retention',
        tone: 'warning',
        title: '超過每 5 分鐘熱力圖保留範圍',
        message: `${base}${suffix}`,
        requestId: rid,
        earliest,
      };
    }

    if (err.status === 503 || err.code === 'NETOPS_CLICKHOUSE_UNAVAILABLE') {
      return {
        kind: 'unavailable',
        tone: 'danger',
        title: 'AD 事件資料庫暫時無法使用',
        message: `AD 事件資料庫暫時無法使用，請稍後再試${suffix}`,
        requestId: rid,
      };
    }

    return {
      kind: 'other',
      tone: 'danger',
      title: '資料讀取失敗',
      message: describeError(err),
      requestId: rid,
    };
  }

  return {
    kind: 'other',
    tone: 'danger',
    title: '資料讀取失敗',
    message: describeError(err),
    requestId: null,
  };
}

/**
 * 下鑽至「AD Log 明細查詢」(/ad/search)的安全網址條件建構器:
 *   - 嚴格白名單:只放 from / to / account / ip / eventId / computer / q / issueOnly / channel / level
 *   - 絕對不放姓名(name)與部門等個資
 *   - Log 明細查詢最長 31 天:超過時自動從結束日往前夾到 31 天並標示 clamped
 */
export interface AdSearchDrillInput {
  from: string;
  to: string;
  account?: string;
  ip?: string;
  eventId?: string;
  computer?: string;
  q?: string;
  reason?: string;
  issueOnly?: boolean;
  privileged?: boolean;
  excludeNoAccount?: boolean;
  channel?: string;
  level?: string;
}

export function buildAdSearchQuery(input: AdSearchDrillInput): { query: Record<string, string>; clamped: boolean } {
  let from = input.from;
  const to = input.to;
  let clamped = false;

  // 若為 YYYY-MM-DD(或含時間 YYYY-MM-DDTHH:mm)且超過 31 天,從 to 往前取 31 天(含當天)
  const fromDay = /^\d{4}-\d{2}-\d{2}/.test(from) ? from.slice(0, 10) : '';
  const toDay = /^\d{4}-\d{2}-\d{2}/.test(to) ? to.slice(0, 10) : '';
  if (fromDay && toDay && spanDays(fromDay, toDay) > AD_SEARCH_MAX_DAYS) {
    from = addDays(toDay, 1 - AD_SEARCH_MAX_DAYS);
    clamped = true;
  }

  const query: Record<string, string> = { from, to };
  const allowed: [keyof AdSearchDrillInput, string][] = [
    ['account', 'account'],
    ['ip', 'ip'],
    ['eventId', 'eventId'],
    ['computer', 'computer'],
    ['q', 'q'],
    ['reason', 'reason'],
    ['channel', 'channel'],
    ['level', 'level'],
  ];
  for (const [k, qk] of allowed) {
    const v = input[k];
    if (typeof v === 'string' && v.trim()) query[qk] = v.trim();
  }
  if (input.issueOnly) query.issueOnly = '1';
  if (input.privileged) query.privileged = 'true';
  if (input.excludeNoAccount) query.excludeNoAccount = 'true';
  return { query, clamped };
}

/** 找出 [fromIso, toIso) 範圍內最近一次符合 (dow 0=週一..6=週日, hour 0..23) 的 1 小時起點(ISO +08:00) */
export function latestSlotForWeekCell(
  fromIso: string,
  toIso: string,
  dow: number,
  hour: number,
  nowMs = Date.now(),
): { start: string; end: string } | null {
  const fromMs = Date.parse(fromIso);
  const toMs = Math.min(Date.parse(toIso), nowMs);
  if (Number.isNaN(fromMs) || Number.isNaN(toMs) || toMs <= fromMs) return null;
  const OFFSET_MS = 8 * 3600_000;
  const HOUR_MS = 3600_000;
  const endHour = Math.floor((toMs - 1) / HOUR_MS) * HOUR_MS;
  for (let t = endHour; t >= fromMs; t -= HOUR_MS) {
    const d = new Date(t + OFFSET_MS);
    const cellDow = (d.getUTCDay() + 6) % 7;
    if (cellDow === dow && d.getUTCHours() === hour) {
      const pad = (n: number) => String(n).padStart(2, '0');
      const start = `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}T${pad(hour)}:00:00+08:00`;
      const { end } = clampSliceEnd(start, 3600, nowMs);
      return { start, end };
    }
  }
  return null;
}

/* ───────────── useAdInsight ───────────── */

export interface UseAdInsightOptions {
  preset?: Exclude<AdRangePreset, 'custom'>;
  immediate?: boolean;
  now?: () => number;
}

export function useAdInsight(opts: UseAdInsightOptions = {}) {
  const now = opts.now ?? Date.now;
  const today = () => taipeiDay(now());
  const presetOf = (p: Exclude<AdRangePreset, 'custom'>) => {
    const days = AD_RANGE_PRESETS.find((x) => x.value === p)!.days!;
    return { from: addDays(today(), 1 - days), to: today() };
  };

  const activePreset = ref<AdRangePreset>(opts.preset ?? '7d');
  const range = ref<{ from: string; to: string }>(presetOf(opts.preset ?? '7d')) as Ref<{ from: string; to: string }>;
  const includeMachine = ref(false);
  const rangeError = ref('');
  const data = shallowRef<AdInsightResponse | null>(null);
  const loading = ref(false);
  const error = ref<Error | null>(null);
  const includesToday = computed(() => range.value.to >= today());

  // 429 Retry-After 自動重試一次狀態
  const busyRetrySec = ref(0);
  const busyAutoRetrying = ref(false);
  const busyAutoRetried = ref(false);

  let seq = 0;
  let refreshTimer: ReturnType<typeof setTimeout> | undefined;
  let retryInterval: ReturnType<typeof setInterval> | undefined;
  let disposed = false;

  function clearRetryTimer() {
    clearInterval(retryInterval);
    retryInterval = undefined;
    busyRetrySec.value = 0;
    busyAutoRetrying.value = false;
  }

  function scheduleRefresh() {
    clearTimeout(refreshTimer);
    refreshTimer = undefined;
    if (disposed || !includesToday.value) return;
    const hidden = typeof document !== 'undefined' && document.hidden;
    refreshTimer = setTimeout(() => void load({ background: true }), hidden ? AD_INSIGHT_REFRESH_MS * HIDDEN_FACTOR : AD_INSIGHT_REFRESH_MS);
  }

  async function load(o: { background?: boolean; isAutoRetry?: boolean } = {}): Promise<void> {
    clearTimeout(refreshTimer);
    clearRetryTimer();
    const my = ++seq;
    const r = { ...range.value };
    const inc = includeMachine.value;
    if (!o.isAutoRetry) busyAutoRetried.value = false;
    if (!o.background) loading.value = true;
    try {
      const res = await adInsight({ from: r.from, to: r.to, includeMachine: inc });
      if (my !== seq || disposed) return;
      data.value = res;
      error.value = null;
      busyAutoRetried.value = false;
    } catch (e) {
      if (my !== seq || disposed) return;
      error.value = e as Error;
      const info = classifyAdVizError(e);
      if (info.kind === 'busy' && !o.background) {
        const sec = info.retryAfter ?? 5;
        if (!o.isAutoRetry && !busyAutoRetried.value) {
          busyAutoRetrying.value = true;
          busyRetrySec.value = sec;
          retryInterval = setInterval(() => {
            if (my !== seq || disposed) {
              clearRetryTimer();
              return;
            }
            busyRetrySec.value = Math.max(0, busyRetrySec.value - 1);
            if (busyRetrySec.value === 0) {
              clearRetryTimer();
              busyAutoRetried.value = true;
              void load({ isAutoRetry: true });
            }
          }, 1000);
        } else {
          busyAutoRetried.value = true;
        }
      }
    } finally {
      if (my === seq && !disposed) {
        loading.value = false;
        if (!busyAutoRetrying.value) scheduleRefresh();
      }
    }
  }

  function preset(p: Exclude<AdRangePreset, 'custom'>) {
    activePreset.value = p;
    rangeError.value = '';
    range.value = presetOf(p);
  }

  function setCustom(from: string, to: string): boolean {
    const re = /^\d{4}-\d{2}-\d{2}$/;
    const msg =
      !re.test(from) || !re.test(to)
        ? '日期格式不正確'
        : to < from
          ? '結束日期不可早於開始日期'
          : to > today()
            ? '結束日期不可晚於今天'
            : spanDays(from, to) > AD_INSIGHT_MAX_DAYS
              ? `期間最長 ${AD_INSIGHT_MAX_DAYS} 天`
              : '';
    rangeError.value = msg;
    if (msg) return false;
    activePreset.value = 'custom';
    range.value = { from, to };
    return true;
  }

  watch(
    [range, includeMachine],
    () => {
      data.value = null;
      error.value = null;
      void load();
    },
    { immediate: opts.immediate !== false, flush: 'sync' },
  );

  if (getCurrentScope()) {
    onScopeDispose(() => {
      disposed = true;
      seq++;
      clearTimeout(refreshTimer);
      clearRetryTimer();
    });
  }

  const canSlice = computed(() => can(API.adLogRead));

  return {
    range,
    activePreset,
    presets: AD_RANGE_PRESETS,
    includeMachine,
    rangeError,
    data,
    loading,
    error,
    includesToday,
    busyRetrySec,
    busyAutoRetrying,
    busyAutoRetried,
    canSlice,
    preset,
    setCustom,
    refresh: () => load(),
  };
}

/* ───────────── useAdHeatmap ───────────── */

export interface UseAdHeatmapOptions {
  granularity?: AdHeatGranularity;
  metric?: AdHeatMetric;
  date?: string;
  weeks?: number;
  immediate?: boolean;
  now?: () => number;
}

export function useAdHeatmap(opts: UseAdHeatmapOptions = {}) {
  const now = opts.now ?? Date.now;
  const today = () => taipeiDay(now());

  const granularity = ref<AdHeatGranularity>(opts.granularity ?? 'month');
  const metric = ref<AdHeatMetric>(opts.metric ?? 'fail');
  const date = ref<string>(opts.date ?? today());
  const weeks = ref<number>(Math.min(AD_WEEK_MAX, Math.max(AD_WEEK_MIN, opts.weeks ?? 4)));
  const data = shallowRef<AdHeatmapResponse | null>(null);
  const loading = ref(false);
  const error = ref<Error | null>(null);

  let seq = 0;

  const retention = computed(() => ({ dayEarliest: addDays(today(), -AD_DAY_VIEW_DAYS) }));
  const canSlice = computed(() => can(API.adLogRead));
  const canNext = computed(() => date.value < today());

  async function refresh(): Promise<void> {
    const my = ++seq;
    loading.value = true;
    error.value = null;
    try {
      const r = await adHeatmap({
        granularity: granularity.value,
        metric: metric.value,
        date: date.value,
        weeks: granularity.value === 'week' ? weeks.value : undefined,
      });
      if (my === seq) data.value = r;
    } catch (e) {
      if (my === seq) {
        data.value = null;
        error.value = e as Error;
      }
    } finally {
      if (my === seq) loading.value = false;
    }
  }

  function shift(n: number) {
    const d =
      granularity.value === 'year'
        ? addMonths(date.value, 12 * n)
        : granularity.value === 'month'
          ? addMonths(date.value, n)
          : granularity.value === 'week'
            ? addDays(date.value, weeks.value * 7 * n)
            : addDays(date.value, n);
    date.value = d > today() ? today() : d;
  }

  function drill(cell: AdHeatCell): boolean {
    if (granularity.value === 'day' || granularity.value === 'week') return false;
    const d = taipeiDay(Date.parse(cell.t));
    if (d < retention.value.dayEarliest) return false;
    date.value = d;
    granularity.value = 'day';
    return true;
  }

  function sliceQuery(cell: AdHeatCell): AdSliceQuery {
    const d = data.value;
    const sec =
      d && d.granularity !== 'week'
        ? d.bucketSeconds
        : granularity.value === 'year'
          ? 86400
          : granularity.value === 'month'
            ? 3600
            : 300;
    const { end } = clampSliceEnd(cell.t, sec, now());
    return {
      start: cell.t,
      end,
      metric: metric.value as AdSliceMetric,
    };
  }

  function sliceQueryForWeek(cell: AdHeatWeekCell): AdSliceQuery | null {
    const d = data.value;
    if (!d) return null;
    const slot = latestSlotForWeekCell(d.from, d.to, cell.dow, cell.hour, now());
    if (!slot) return null;
    return {
      start: slot.start,
      end: slot.end,
      metric: metric.value as AdSliceMetric,
    };
  }

  watch([granularity, metric, date, weeks], () => void refresh(), { immediate: opts.immediate !== false });

  return {
    granularity,
    metric,
    date,
    weeks,
    data,
    loading,
    error,
    retention,
    canSlice,
    canNext,
    granularityOptions: AD_HEAT_GRANULARITY_OPTIONS,
    metricOptions: AD_HEAT_METRIC_OPTIONS,
    prev: () => shift(-1),
    next: () => shift(1),
    drill,
    sliceQuery,
    sliceQueryForWeek,
    refresh,
  };
}

/* ───────────── useAdSlice(202 useJob 輪詢 + 429 自動重試一次 + 關閉取消) ───────────── */

export type AdSliceState = 'idle' | 'loading' | 'waiting-job' | 'done' | 'error' | 'busy';

/** AD 原始表預設保留 90 天(89 天內查熱表);收到 409 details.hotFrom 後以後端為準 */
const DEFAULT_AD_HOT_DAYS = 89;
const learnedAdHotFrom = ref<{ hotFrom: string; day: string } | null>(null);

export class AdSliceTimeoutError extends Error {
  constructor() {
    super('查詢 AD 時段明細逾時，請重試');
    this.name = 'AdSliceTimeoutError';
  }
}

export function useAdSlice(opts: { now?: () => number; pollMs?: number; timeoutMs?: number } = {}) {
  const now = opts.now ?? Date.now;
  const timeoutMs = opts.timeoutMs ?? AD_SLICE_TIMEOUT_MS;

  const query = shallowRef<AdSliceQuery | null>(null);
  const loading = ref(false);
  const direct = shallowRef<AdSliceResult | null>(null);
  const failure = ref<Error | null>(null);
  const retryAfter = ref(0);
  const autoRetrying = ref(false);
  const autoRetried = ref(false);

  let timer: ReturnType<typeof setInterval> | undefined;
  let inflight: AbortController | null = null;
  let runSeq = 0;

  let pending: AdSliceJob | null = null;
  const job = useJob<null, AdSliceResult, Record<string, unknown>>(
    { create: async () => pending!, get: (id) => adSliceJob(id), cancel: (id) => cancelAdSlice(id) },
    { pollMs: opts.pollMs },
  );

  const result = computed<AdSliceResult | null>(() => direct.value ?? job.result.value);
  const error = computed<Error | null>(() => failure.value ?? job.error.value);
  const busy = computed(() => failure.value instanceof ApiError && failure.value.status === 429);
  const state = computed<AdSliceState>(() => {
    if (loading.value) return 'loading';
    if (busy.value) return 'busy';
    if (result.value) return 'done';
    if (error.value) return 'error';
    if (job.running.value) return 'waiting-job';
    return 'idle';
  });
  const source = computed<SliceSource | null>(() => result.value?.source ?? null);
  const isCold = computed(() => {
    const q = query.value;
    if (!q) return false;
    const learned = learnedAdHotFrom.value && learnedAdHotFrom.value.day === taipeiDay(now()) ? Date.parse(learnedAdHotFrom.value.hotFrom) : null;
    const hotFrom = learned ?? dayStartMs(taipeiDay(now())) - DEFAULT_AD_HOT_DAYS * 86_400_000;
    return Date.parse(q.start) < hotFrom;
  });

  function stopCountdown() {
    clearInterval(timer);
    timer = undefined;
    autoRetrying.value = false;
  }

  function startBusyCountdown(sec: number, my: number, q: AdSliceQuery, allowAutoRetry: boolean) {
    stopCountdown();
    retryAfter.value = sec;
    autoRetrying.value = allowAutoRetry;
    timer = setInterval(() => {
      if (runSeq !== my || query.value !== q) {
        stopCountdown();
        return;
      }
      retryAfter.value = Math.max(0, retryAfter.value - 1);
      if (retryAfter.value === 0) {
        const shouldAuto = autoRetrying.value;
        stopCountdown();
        if (shouldAuto) {
          autoRetried.value = true;
          void run(q, true);
        }
      }
    }, 1000);
  }

  async function run(q: AdSliceQuery, isAutoRetry = false): Promise<void> {
    stopCountdown();
    retryAfter.value = 0;
    if (!isAutoRetry) autoRetried.value = false;
    query.value = q;
    direct.value = null;
    failure.value = null;
    loading.value = true;

    const my = ++runSeq;
    const stale = () => runSeq !== my || query.value !== q;
    await job.cancel();
    if (stale()) return;

    inflight?.abort();
    const ctrl = new AbortController();
    inflight = ctrl;
    let timedOut = false;
    const t = setTimeout(() => {
      timedOut = true;
      ctrl.abort();
    }, timeoutMs);

    try {
      const r = await adSlice(q, { signal: ctrl.signal });
      if (stale()) {
        if (r.kind === 'job') void cancelAdSlice(r.job.id).catch(() => undefined);
        return;
      }
      if (r.kind === 'result') {
        direct.value = r.result;
      } else {
        pending = r.job;
        await job.start(null);
      }
    } catch (e) {
      if (stale()) return;
      failure.value = timedOut ? new AdSliceTimeoutError() : (e as Error);
      if (e instanceof ApiError) {
        const info = classifyAdVizError(e);
        if (info.kind === 'busy') {
          startBusyCountdown(info.retryAfter ?? 10, my, q, !isAutoRetry && !autoRetried.value);
        }
        if (info.kind === 'cold-disabled' && info.hotFrom) {
          learnedAdHotFrom.value = { hotFrom: info.hotFrom, day: taipeiDay(now()) };
        }
      }
    } finally {
      clearTimeout(t);
      if (inflight === ctrl) inflight = null;
      if (!stale()) loading.value = false;
    }
  }

  const open = (q: AdSliceQuery) => run(q, false);
  const retry = () => (query.value ? run(query.value, false) : Promise.resolve());

  const retryable = computed(() => {
    const e = error.value;
    if (!e || busy.value) return false;
    if (e instanceof AdSliceTimeoutError || e instanceof TypeError) return true;
    return e instanceof ApiError && e.status >= 500;
  });

  async function close(): Promise<void> {
    runSeq++;
    inflight?.abort();
    inflight = null;
    stopCountdown();
    retryAfter.value = 0;
    autoRetried.value = false;
    query.value = null;
    direct.value = null;
    failure.value = null;
    loading.value = false;
    await job.cancel();
  }

  if (getCurrentScope()) {
    onScopeDispose(() => {
      inflight?.abort();
      stopCountdown();
    });
  }

  return {
    query,
    state,
    source,
    isCold,
    result,
    error,
    retryable,
    retryAfter,
    autoRetrying,
    autoRetried,
    job: job.job,
    open,
    retry,
    cancel: () => job.cancel(),
    close,
  };
}
