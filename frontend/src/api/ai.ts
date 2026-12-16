/**
 * AI 分析、問答與知識庫的 AI 功能(docs/API.md §10;IMPL-PLAN A1;翻譯與整理筆記依 2026-11-09 決定不搬,D25)
 *   分析 / 問答回 SSE(POST,EventSource 只能 GET):以 fetch 讀串流,帶 Cookie 與 CSRF、不帶 Bearer(同 gateway.ts download)
 *   權限:netops.ai.use(按鈕 netops.pa-ask.use、netops.ad-ask.use、netops.pa-dashboard.ai;AC4 netops.pa-heatmap.ai、netops.pa-insight.ai)
 *   AC4 AI 解讀(POST /ai/explanations):kind slice(時段明細)/ insight(分析儀表板);後端依 params 自己取資料
 * 串流開始前的錯誤(400 / 404 / 409 / 429)丟 ApiError;開始後的錯誤是 error 事件(呼叫端丟出 AiStreamError)。
 */
import { ApiError, readCookie, redirectToLogin, refreshSession } from '@giganexus/web-kit';
import type { AdSliceQuery } from './adViz';
import { http, type ApiPath } from './gateway';
import type { KbNote } from './kb';
import type { SliceQuery } from './slice';

export interface AiStatus {
  enabled: boolean;
  ok: boolean;
  model: string;
  message: string;
}

export interface HistoryItem {
  role: 'user' | 'assistant';
  content: string;
}

export interface SseEvent {
  event: string;
  data: unknown;
}

/** 串流中的 error 事件 */
export class AiStreamError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

/**
 * SSE 解析:依空行切事件,支援 \r\n、一個資料塊切在事件中間;data 是 JSON
 * 限制:只取第一行 data(netops-api 每個事件只有一行 data,JSON.stringify 不含換行)
 * 回傳 push(文字) → 這次完整的事件
 */
export function createSseParser() {
  let buffer = '';
  return (chunk: string): SseEvent[] => {
    buffer += chunk.replace(/\r\n/g, '\n');
    const out: SseEvent[] = [];
    let idx;
    while ((idx = buffer.indexOf('\n\n')) >= 0) {
      const block = buffer.slice(0, idx);
      buffer = buffer.slice(idx + 2);
      const event = /^event: ?(.*)$/m.exec(block)?.[1];
      const data = /^data: ?(.*)$/m.exec(block)?.[1];
      if (!event || data === undefined) continue;
      try {
        out.push({ event, data: JSON.parse(data) });
      } catch {
        // 格式錯誤的事件略過
      }
    }
    return out;
  };
}

/** 串流開始前的錯誤 → ApiError(同 gateway.ts download;429 時補讀 Retry-After 標頭) */
async function apiError(res: Response): Promise<ApiError> {
  let e: { code?: string; message?: string; requestId?: string; details?: unknown } = {};
  try {
    e = await res.json();
  } catch {
    // 非 JSON 錯誤
  }
  let details = e.details;
  if (res.status === 429) {
    const retryHeader = Number(res.headers.get('Retry-After'));
    if (Number.isFinite(retryHeader) && retryHeader > 0) {
      const obj = details && typeof details === 'object' && !Array.isArray(details) ? (details as Record<string, unknown>) : null;
      if (!obj || !Number(obj.retryAfter)) details = { ...(obj ?? {}), retryAfter: retryHeader };
    }
  }
  return new ApiError(res.status, e.code ?? `HTTP_${res.status}`, e.message ?? res.statusText, e.requestId ?? res.headers.get('X-Request-Id'), details);
}

/**
 * POST 一支 SSE API,逐一把事件交給 onEvent;收到 error 事件丟 AiStreamError;signal 中斷時丟 AbortError
 * heartbeat、open 不交給 onEvent
 */
export async function streamPost(path: ApiPath, body: unknown, onEvent: (e: SseEvent) => void, signal?: AbortSignal, retried = false): Promise<void> {
  const token = readCookie('gn_csrf');
  const res = await fetch(path, {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream', ...(token ? { 'X-CSRF-Token': token } : {}) },
    body: JSON.stringify(body),
    signal,
  });
  if (res.status === 401 && !retried) {
    if (await refreshSession()) return streamPost(path, body, onEvent, signal, true);
    redirectToLogin();
    throw new ApiError(401, 'UNAUTHENTICATED', '登入已逾時', null);
  }
  if (!res.ok) throw await apiError(res);
  if (!res.body) throw new AiStreamError('NETOPS_AI_FAILED', '伺服器沒有回應內容');
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  const parse = createSseParser();
  let finished = false;
  const handle = (events: SseEvent[]) => {
    for (const e of events) {
      if (e.event === 'heartbeat' || e.event === 'open') continue;
      if (e.event === 'error') {
        const d = e.data as { code?: string; message?: string };
        throw new AiStreamError(d.code ?? 'NETOPS_AI_FAILED', d.message ?? 'AI 回答失敗');
      }
      if (e.event === 'done') finished = true;
      onEvent(e);
    }
  };
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      handle(parse(decoder.decode(value, { stream: true })));
    }
    // 最後一段沒有結尾空行時也要處理
    handle(parse(`${decoder.decode()}\n\n`));
  } finally {
    // 丟錯或中斷時關閉連線,後端停止產生內容
    void reader.cancel().catch(() => {});
  }
  // 沒收到 done 就結束:連線中途斷掉(代理逾時、服務重啟),已收到的內容不完整(AGENT.md §5)
  if (!finished) throw new AiStreamError('NETOPS_STREAM_INCOMPLETE', '連線中斷,回答可能不完整,請再試一次');
}

export interface VectorStatus {
  enabled: boolean;
  sync: boolean;
  collection: string;
  ok: boolean | null;
  points: number;
  lastSync: string | null;
  error: string;
  syncing: boolean;
  upserted: number;
  deleted: number;
}

export interface IpLearnStatus {
  enabled: boolean;
  busy: boolean;
  hour: number;
  phase?: string;
  done?: number;
  total?: number;
  log?: string[];
  startedAt?: string | null;
  finishedAt?: string | null;
  error?: string;
  learnedIps?: number;
  groups?: number;
  notes?: number;
  lastRun?: { at: string; by: string; range: string; candidates: number; looked: number; cached: number; manualSkip: number; failed: number; groups: number; notes: number } | null;
}

/**
 * AI 解讀的參數(docs/API.md §10.3):時段明細同 GET /pa/slice;分析儀表板同 GET /pa/insight/{view};
 * AC5 威脅 { name(威脅名稱或只有數字的威脅 ID), from, to(ISO 含時區,最長 31 天) };熱力圖同 GET /pa/heatmap;
 * AC6 安全事件 { from, to }(YYYY-MM-DD,同 GET /pa-events/overview,最長 92 天;四類一起)
 */
export type ExplainInput =
  | { kind: 'slice'; params: SliceQuery }
  | { kind: 'insight'; params: { view: 'traffic' | 'threat'; from: string; to: string } }
  | { kind: 'threat'; params: { name: string; from: string; to: string } }
  | { kind: 'heatmap'; params: { granularity: 'year' | 'month' | 'day'; metric: 'traffic' | 'deny' | 'threat'; date?: string } }
  | { kind: 'events'; params: { from: string; to: string } }
  /** PR-5:PA 安全規則排序 AI 判讀(後端依目前快照自己算檢查結果;只送檢查項目與相關規則,不送 IP 對照名稱) */
  | { kind: 'pa-policy'; params: { unusedDays?: number } }
  /** TS-3:PA 威脅特徵碼 AI 摘要(只送統計與前 50 筆新增高危特徵,不含 IP、姓名與原始 log) */
  | { kind: 'pa-signature'; params: { days?: 7 | 30 | 90 } }
  /** AV-3:AD 儀表板 AI 摘要(同 GET /ad/insight 條件) */
  | { kind: 'ad-insight'; params: { from: string; to: string; includeMachine?: boolean } }
  /** AV-3:AD 單一帳號 AI 解析(期間內登入失敗 / 鎖定彙整,不送事件原文) */
  | { kind: 'ad-account'; params: { account: string; from: string; to: string } }
  /** AV-3:AD 熱力圖 / 儀表板時段明細 AI 解讀(同 GET /ad/slice 條件,不送事件列) */
  | { kind: 'ad-slice'; params: AdSliceQuery }
  /** VP-6:VPN 登入失敗撞密碼研判(只送統計、來源 IP 失敗次數、嘗試帳號數、是否曾成功與地區,不含帳號與原始 log) */
  | { kind: 'vpn'; params: { from: string; to: string; region?: string } }
  /** NS-10 / NS-INSIGHT:群暉 NAS 活動 AI 摘要(只送彙總 KPI、發現統計、資料夾與副檔名分布與帳號/姓名,不含完整路徑與原文) */
  | { kind: 'nas-insight'; params: { hours?: number; from?: string; to?: string } }
  /** NS-10:群暉 NAS 單筆發現 AI 分析(只送規則結果、彙總與關聯資訊,不含完整路徑、檔名與原文) */
  | { kind: 'nas-finding'; params: { key: string; hours?: number; from?: string; to?: string } };

/** AC6 安全事件 meta.types:四類各自的筆數與狀態 */
export interface ExplainEventType {
  type: 'threat' | 'url' | 'data' | 'wildfire';
  rows: number;
  /** 沒有這類 log 或整段超過保留期限 */
  empty: boolean;
  /** 期間早於資料、每小時摘要沒建好或太久沒更新 */
  partial: boolean;
}

/** AC5 熱力圖 meta.cells:系統挑出送給 AI 的異常時段(畫面列成按鈕,點了開時段明細) */
export interface ExplainCell {
  t: string;
  end: string;
  v: number;
  /** high 異常高;low 異常低;severity 有嚴重 / 高風險威脅 */
  kind: 'high' | 'low' | 'severity';
  ratio: number | null;
  offHours: boolean;
  partial: boolean;
}

/** AI 解讀的 meta 事件(docs/API.md §10.3) */
export interface ExplainMeta {
  kind:
    | 'slice'
    | 'insight'
    | 'threat'
    | 'heatmap'
    | 'events'
    | 'pa-policy'
    | 'pa-signature'
    | 'ad-insight'
    | 'ad-account'
    | 'ad-slice'
    | 'vpn'
    | 'nas-insight'
    | 'nas-finding';
  model: string;
  source: 'clickhouse' | 'pa-policy' | 'pa-signature';
  /** 資料落在已知缺口(對帳發現少資料)或 AD 原始事件保留期限 / 截斷限制 */
  partial: boolean;
  /** false = 尚未完成每日 FTP 對帳(PA 用;AD 不帶此欄) */
  gapsKnown?: boolean;
  contextChars: number;
  /** 資料太多,後面的排行沒有送 */
  clipped: boolean;
  notes: { id: string; title: string; related: boolean }[];
  vectorError: boolean;
  /** slice */
  type?: 'traffic' | 'threat';
  start?: string;
  end?: string;
  sliceSource?: 'hot' | 'cold' | 'mixed';
  waited?: boolean;
  /** insight */
  view?: 'traffic' | 'threat';
  from?: string;
  to?: string;
  /** 有沒有前一期可比較 */
  prev?: boolean;
  /** threat(AC5) */
  name?: string;
  match?: 'name' | 'id';
  count?: number;
  /** 超過保留期限、沒有查的部分 */
  skipped?: { from: string; to: string } | null;
  /** heatmap(AC5) */
  granularity?: 'year' | 'month' | 'day';
  metric?: 'traffic' | 'deny' | 'threat';
  date?: string;
  /** 沒有資料的格數 */
  nulls?: number;
  cells?: ExplainCell[];
  /** events(AC6) */
  types?: ExplainEventType[];
  /** pa-policy(PR-5):快照時間、規則數、門檻、各檢查項目數量、含無法精準比對條件的規則數、送出的項目數 */
  fetchedAt?: string;
  stale?: boolean;
  ruleCount?: number;
  unusedDays?: number;
  summary?: Record<string, number>;
  imprecise?: number;
  sent?: number;
  /** pa-signature(TS-3):內容版本、天數、基準日、歷史不足 since、重建標記、高危筆數與截斷狀態、外部依賴可用狀態 */
  threatVersion?: string;
  threatReleaseDate?: string | null;
  days?: 7 | 30 | 90;
  baselineAt?: string | null;
  since?: string | null;
  rebuilt?: boolean;
  totalNew?: number;
  totalHighRiskNew?: number;
  sentSignatures?: number;
  truncatedSignatures?: boolean;
  hitsAvailable?: boolean;
  appsAvailable?: boolean;
  coverageAvailable?: boolean;
  /** AV-3 ad-insight / ad-account / ad-slice */
  includeMachine?: boolean;
  rawFrom?: string;
  account?: string;
  fails?: number;
  lockouts?: number;
  countsLowerBound?: boolean;
  truncated?: boolean;
  total?: number;
  /** VP-6 vpn */
  region?: string;
  totalFailures?: number;
  uniqueIps?: number;
  suspiciousIps?: number;
  /** NS-10 nas-insight / nas-finding */
  hours?: number;
  findingsCount?: number;
  rule?: string;
  ruleId?: string;
  severity?: string;
  dataComplete?: boolean;
}

/** AC7 / AV-3 每日摘要(GET /ai/daily-summary、GET /ai/ad-daily-summary;docs/API.md §10.4) */
export type DailySummaryState = 'disabled' | 'waiting' | 'running' | 'retrying' | 'done' | 'failed';
export interface PaDailySummaryCounts {
  sessions: number | null;
  threat: number | null;
  url: number | null;
  data: number | null;
  wildfire: number | null;
}
export interface AdDailySummaryCounts {
  fail: number | null;
  lockout: number | null;
  priv: number | null;
  accountChanges: number | null;
  issue: number | null;
}
export interface DailySummaryRecord<C = PaDailySummaryCounts> {
  day: string;
  state: 'done' | 'failed';
  tries: number;
  at: string;
  result: {
    text: string;
    model: string;
    partial: boolean;
    clipped: boolean;
    contextChars: number;
    counts: C;
  } | null;
  error: { code: string; message: string } | null;
}
export interface DailySummaryStatus<C = PaDailySummaryCounts> {
  enabled: boolean;
  at: string | null;
  /** 今天要產生的日子(前一天) */
  target: string;
  state: DailySummaryState;
  error: { code: string; message: string } | null;
  summary: DailySummaryRecord<C> | null;
  days: { day: string; state: 'done' | 'failed' }[];
}
export type AdDailySummaryRecord = DailySummaryRecord<AdDailySummaryCounts>;
export type AdDailySummaryStatus = DailySummaryStatus<AdDailySummaryCounts>;

export const ai = {
  status: () => http.get<AiStatus>('/api/netops/ai/status'),
  /** AC7 每日摘要:不帶 day = 最近一份完成的摘要 */
  dailySummary: (day?: string) => http.get<DailySummaryStatus>('/api/netops/ai/daily-summary', day ? { query: { day } } : undefined),
  /** AV-3 AD 每日摘要:不帶 day = 最近一份完成的摘要 */
  adDailySummary: (day?: string) => http.get<AdDailySummaryStatus>('/api/netops/ai/ad-daily-summary', day ? { query: { day } } : undefined),
  /** 期間分析:from / to 為 YYYY-MM-DD */
  analyze: (body: { from: string; to: string; think: boolean; question: string }, onEvent: (e: SseEvent) => void, signal?: AbortSignal) =>
    streamPost('/api/netops/ai/analyses', body, onEvent, signal),
  /** 問答:from / to 為 ISO 8601 含時區 */
  ask: (body: { from: string; to: string; question: string; history: HistoryItem[]; think: boolean; source: 'pa' | 'ad' }, onEvent: (e: SseEvent) => void, signal?: AbortSignal) =>
    streamPost('/api/netops/ai/questions', body, onEvent, signal),
  /** AI 解讀(AC4 時段明細、分析儀表板;AC5 威脅、熱力圖;AC6 安全事件) */
  explain: (body: ExplainInput & { think: boolean }, onEvent: (e: SseEvent) => void, signal?: AbortSignal) => streamPost('/api/netops/ai/explanations', body, onEvent, signal),
  semanticSearch: (q: string) => http.get<{ items: (KbNote & { score: number })[]; vector: VectorStatus }>('/api/netops/kb/semantic-search', { query: { q } }),
  vectorStatus: () => http.get<VectorStatus>('/api/netops/kb/vector-status'),
  vectorSync: () => http.post<VectorStatus>('/api/netops/kb/vector-syncs'),
  ipLearning: () => http.get<IpLearnStatus>('/api/netops/kb/ip-learning'),
  learnIps: (body: { days?: number; max?: number; rewrite?: boolean }) => http.post<IpLearnStatus>('/api/netops/kb/ip-learnings', body),
};
