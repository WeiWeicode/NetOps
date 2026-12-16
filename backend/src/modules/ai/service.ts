/**
 * AI 分析、問答(由舊版 server/routes/ai.js 搬移,IMPL-PLAN A1、ARCHITECTURE D23;整理筆記與翻譯依 2026-11-09 決定不搬,D25)
 *   流程與送給模型的內容同舊版:期間內 PA 摘要 → 精簡文字(只送統計與彙整,不送原始 log;AGENT.md §7.4)
 *   問答:問題有 IP / Port → 先查連線組合統計,沒有統計的檔案才從 FTP 串流掃描(原始 log 不落地),彙整後送給模型
 *   事件(SSE):meta、scan(掃描進度)、evidence(查到的資料)、events(PA 其他 log)、ad(AD 事件)、notes(帶入的知識庫筆記)、
 *              thinking、content、done(見 docs/API.md §10)
 * 與舊版不同:資料不完整要明確標示(AGENT.md §5):meta / evidence 帶 missing(摘要讀不到的檔案數),
 *   notes 帶 vectorError(向量庫失敗,改用關鍵字 / IP 比對);路由驗證與 SSE 由 routes.ts、sse.ts 負責。
 * AC2(ARCHITECTURE D44):資料來源依 NETOPS_AI_SOURCE 切換。clickhouse = 查 ClickHouse(ch-source.ts,不掃 FTP、不排隊);
 *   ftp = 舊路徑(FTP 摘要與原始 log 掃描,本檔原本的流程,正式區 C6 之前沿用;需求方 2026-11-13 AQ4「Keep old path」)。
 *   兩條路徑送給模型的文字格式相同;ClickHouse 路徑的 meta / scan / evidence 多 source: 'clickhouse' 與粒度、保留期限欄位(API.md §10.1)。
 */
import type { FtpConfig } from '../../config.js';
import { AppError } from '../../errors.js';
import type { Ftp, FtpStream } from '../../infra/ftp/index.js';
import { LlmError, type ChatMessage, type Llm } from '../../infra/llm/index.js';
import { accountsIn, eventIdsIn, isAdQuestion } from '../ad/core/ad-ai.js';
import type { AdImporter } from '../ad/importer.js';
import { createFtpAdSource, type AdQuerySource } from '../ad/source.js';
import { notesForAi } from '../kb/core/ai-notes.js';
import type { KbService } from '../kb/service.js';
import type { EventImporter } from '../pa-events/importer.js';
import { queryFlows } from '../pa/core/flows.js';
import { ipMatcher, mergeSummaries } from '../pa/core/palog.js';
import { scanFiles } from '../pa/core/scan.js';
import type { TrafficImporter } from '../pa/importer.js';
import { ASK_PROMPT, buildContext, EVENT_Q, kbSection, SYSTEM_PROMPT } from './core/context.js';
import { buildCondition, createCollector, parseQuestion } from './core/evidence.js';
import type { SseStream } from './sse.js';
import type { AiSource, ChAiSource } from './ch-source.js';
import type { DailySummaryResult } from './daily-summary.js';
import {
  DAILY_TASK,
  dailyContext,
  trafficSessions,
  EVENTS_TASK,
  eventsContext,
  EXPLAIN_PROMPT,
  PA_POLICY_PROMPT,
  PA_POLICY_TASK,
  PA_SIGNATURE_PROMPT,
  PA_SIGNATURE_TASK,
  HEATMAP_TASK,
  heatmapContext,
  INSIGHT_TASK,
  SLICE_TASK,
  sliceContext,
  THREAT_TASK,
  threatContext,
  threatInsightContext,
  trafficInsightContext,
  type EventsForAi,
  type SliceForAi,
  type ThreatForAi,
  type ThreatInsightForAi,
  type TrafficInsightForAi,
  type TrafficPrev,
} from './core/explain.js';
import { pickHeatAnomalies, type HeatmapForAi } from './core/anomaly.js';
import type { SliceQuery, ThreatProfileQuery } from '../pa-heat/service.js';
import { ipsInText } from '../ip-names/core.js';
import { dayOut, dayRange, logTimeOut } from '../../shared/time.js';
import type { AiRef } from '../pa-policy/check.js';
import { verifyAnswer } from '../pa-policy/verify.js';
import type { PaSignatureForAi } from '../pa-signature/ai.js';
import type { SigDays } from '../pa-signature/core.js';
import type { AdAccountActivity, AdAccountQuery, AdInsightQuery } from '../ad-viz/dashboard.js';
import type { AdSliceQuery, AdSliceResult } from '../ad-viz/heat.js';
import { adUnavailable } from '../ad-viz/link.js';
import {
  AD_ACCOUNT_TASK,
  AD_DAILY_TASK,
  AD_EXPLAIN_PROMPT,
  AD_INSIGHT_TASK,
  AD_SLICE_TASK,
  adAccountContext,
  adDailyContext,
  adInsightContext,
  adSliceContext,
  type AdInsightForAi,
} from './core/ad-explain.js';
import { VPN_EXPLAIN_PROMPT, VPN_EXPLAIN_TASK, vpnContext, type VpnExplainData } from './core/vpn-explain.js';
import {
  buildNasFindingContext,
  buildNasInsightContext,
  NAS_FINDING_PROMPT,
  NAS_FINDING_TASK,
  NAS_INSIGHT_PROMPT,
  NAS_INSIGHT_TASK,
  type NasFindingForAi,
  type NasInsightForAi,
} from './core/nas-explain.js';

/** 語意搜尋(kb/core/vector.js searchVectors) */
export interface VectorSearch {
  searchVectors(text: string, opts?: { limit?: number; minScore?: number }): Promise<{ id: string; title: string; score: number }[]>;
  vectorStatus(): { error: string };
}

export interface HistoryItem {
  role: 'user' | 'assistant';
  content: string;
}

type Send = SseStream['send'];
type Merged = ReturnType<typeof mergeSummaries> & { hours: { hour: string }[] };
type Cond = { ips: string[]; ports: number[] };

/** core/scan.js 的型別(同 pa/log-routes.ts) */
type ScanFiles = (
  files: { path: string; name: string; rows?: number }[],
  opts: {
    onRow(rec: Record<string, string | number>, raw: string): boolean | void;
    prefilter: ((line: string) => boolean) | null;
    parallel: number;
    seconds: number;
    isClosed(): boolean;
    onProgress(p: { filesScanned: number; files: number; rows: number }): void;
    openStream(path: string): Promise<FtpStream>;
  },
) => Promise<{ scanned: number; rows: number; filesScanned: number; files: number; seconds: number; stopReason: string }>;
const scan = scanFiles as unknown as ScanFiles;
const collector = createCollector as unknown as () => { add(r: unknown): void; addFlow(f: unknown): void; text(): string; stats(): { n: number; allow: number; block: number; flows: number } };
const condition = buildCondition as unknown as (cond: Cond, from: string, to: string) => { filter(r: unknown, raw: string): boolean; prefilter: ((line: string) => boolean) | null; flowTest(f: unknown): boolean; label: string };
const flowsQuery = queryFlows as unknown as (names: string[], opts: { from: string; to: string; prefilter: ((l: string) => boolean) | null; test(f: unknown): boolean; readFlows(n: string): Promise<string | null> }) => Promise<{ flows: unknown[]; failed: string[] }>;
const forAi = notesForAi as unknown as (notes: unknown[], whole: unknown, max: number, opts: { ips?: string[]; text?: string; vector?: { id: string; score: number }[] }) => { text: string; used: { id: string; title: string; related: boolean }[]; omitted: { id: string; title: string }[] };

export type AiService = ReturnType<typeof createAiService>;

/** AC4 / AC5:AI 解讀的資料來源(pa-heat 時段明細、熱力圖、威脅彙總,pa-insight 儀表板;未提供時回 503) */
export interface ExplainSources {
  /** 同 HeatService.slice:200 = 結果,202 = 工作狀態(還在查) */
  slice?: (owner: string, q: SliceQuery, waitMs: number) => Promise<{ status: 200 | 202; body: unknown }>;
  insight?: {
    traffic(q: { from: string; to: string }): Promise<unknown>;
    threat(q: { from: string; to: string }): Promise<unknown>;
    trafficPrev(q: { from: string; to: string }): Promise<TrafficPrev | null>;
  };
  /** AC5:同 HeatService.heatmap(Redis 快取) */
  heatmap?: (q: HeatmapParams) => Promise<unknown>;
  /** AC5:同 HeatService.threatProfile(Redis 快取) */
  threat?: (q: ThreatProfileQuery) => Promise<ThreatForAi>;
  /** AC6:四類安全事件的總覽(同 GET /pa-events/overview 的快取) */
  events?: (q: EventsParams) => Promise<EventsForAi>;
  /** PR-5:PA 安全規則排序檢查結果 + 相關規則(不含 IP 對照表名稱,§3.6) */
  paPolicy?: (q: PaPolicyParams) => Promise<PaPolicyForAi>;
  /** TS-3:PA 威脅特徵碼 AI 摘要(只送統計與前 50 筆新增高危特徵,不含 IP、姓名與原始 log) */
  paSignature?: (q: PaSignatureParams) => Promise<PaSignatureForAi>;
  /** AV-3:AD 儀表板(同 GET /ad/insight 的快取;姓名、部門在回應前連動) */
  adInsight?: (q: AdInsightQuery) => Promise<AdInsightForAi>;
  /** AV-3:單一帳號期間內的登入失敗 / 鎖定彙整(不含訊息原文) */
  adAccount?: (q: AdAccountQuery) => Promise<AdAccountActivity>;
  /** AV-3:同 AdHeatService.slice(200 = 結果,202 = 工作狀態) */
  adSlice?: (owner: string, q: AdSliceQuery, waitMs: number) => Promise<{ status: 200 | 202; body: unknown }>;
  /** VP-6:VPN(GlobalProtect)登入失敗統計(只送統計,不含帳號原文與原始 log) */
  vpn?: (q: VpnExplainParams) => Promise<VpnExplainData>;
  /** NS-10:群暉 NAS 整體活動 AI 摘要(單一出口白名單,絕不送完整路徑 / 檔名 / message 原文) */
  nasInsight?: (q: NasInsightExplainParams) => Promise<NasInsightForAi>;
  /** NS-10:群暉 NAS 單筆發現 AI 分析(單一出口白名單,絕不送完整路徑 / 檔名 / message 原文) */
  nasFinding?: (q: NasFindingExplainParams) => Promise<NasFindingForAi>;
}
export type PaPolicyParams = { unusedDays?: number };
export type PaSignatureParams = { days?: SigDays };
export type VpnExplainParams = { from: string; to: string; region?: string };
export type NasInsightExplainParams = { hours?: number; from?: string; to?: string };
export type NasFindingExplainParams = { key: string; hours?: number; from?: string; to?: string };
export interface PaPolicyForAi {
  text: string;
  clipped: boolean;
  sent: number;
  fetchedAt: string;
  hash: string;
  stale: boolean;
  ruleCount: number;
  summary: Record<string, number>;
  imprecise: number;
  /** 送出內容的索引(驗證回答用,不送 AI) */
  ref: AiRef;
}
export type EventsParams = { from: string; to: string };
export type InsightParams = { view: 'traffic' | 'threat'; from: string; to: string };
export type HeatmapParams = { granularity: 'year' | 'month' | 'day'; metric: 'traffic' | 'deny' | 'threat'; date?: string };
export type ExplainInput =
  | { kind: 'slice'; params: SliceQuery }
  | { kind: 'insight'; params: InsightParams }
  | { kind: 'threat'; params: ThreatProfileQuery }
  | { kind: 'heatmap'; params: HeatmapParams }
  | { kind: 'events'; params: EventsParams }
  | { kind: 'pa-policy'; params: PaPolicyParams }
  | { kind: 'pa-signature'; params: PaSignatureParams }
  | { kind: 'ad-insight'; params: AdInsightQuery }
  | { kind: 'ad-account'; params: AdAccountQuery }
  | { kind: 'ad-slice'; params: AdSliceQuery }
  | { kind: 'vpn'; params: VpnExplainParams }
  | { kind: 'nas-insight'; params: NasInsightExplainParams }
  | { kind: 'nas-finding'; params: NasFindingExplainParams };
/** 時段明細工作最多等多久(工作本身 120 秒逾時;再加排隊的餘裕) */
export const EXPLAIN_SLICE_WAIT_MS = 180_000;
/** 等時段明細工作時每次等多久 */
const SLICE_POLL_MS = 2_000;

/** 無 AD 事件時的提示文字(依 NETOPS_AD_SOURCE 調整;審查 L3) */
export function adEmptyHint(kind: 'ftp' | 'clickhouse'): { label: string; evidence: string } {
  return kind === 'clickhouse'
    ? { label: '這段時間沒有 AD 事件記錄', evidence: '## AD 事件記錄\n（這段時間沒有 AD 事件記錄，請確認 DC Agent 連線狀態或時間範圍）' }
    : { label: '這段時間沒有已匯入的 AD 事件記錄', evidence: '## AD 事件記錄\n（這段時間沒有已匯入的 AD 事件記錄，請到「AD 事件記錄」頁從 FTP 同步）' };
}

export function createAiService(deps: {
  llm: Llm | null;
  traffic: TrafficImporter;
  events: EventImporter;
  ad: AdImporter;
  /** AD 事件的查詢來源(AD-3,NETOPS_AD_SOURCE);未給時用 ad(FTP 匯入) */
  adSource?: Pick<AdQuerySource, 'kind' | 'aiContext' | 'hasIp'>;
  kb: KbService;
  vector: VectorSearch;
  ftp: Ftp;
  ftpConfig: FtpConfig | null;
  readFlows(name: string): Promise<string | null>;
  searchSeconds: number;
  kbMaxChars: number;
  /** AI 資料來源(NETOPS_AI_SOURCE);clickhouse 時 ch 必須有值 */
  source?: AiSource;
  ch?: ChAiSource | null;
  /** IP 對照表(AC3,D45):提示詞中出現的 IP 附上使用者 / 部門 / 設備;未提供時不附 */
  ipNames?: (text: string) => string;
  /** AC4 AI 解讀的資料來源:時段明細(同一人同條件重用 pa-slice 工作,30 分鐘內)與分析儀表板(儀表板快取) */
  explain?: ExplainSources;
}) {
  const { traffic, events, ad, kb, vector, ftp } = deps;
  const adSrc = deps.adSource ?? createFtpAdSource(ad);
  const source: AiSource = deps.source ?? 'ftp';
  /** ClickHouse 來源(未建立時 ch-source 的 need() 回 503) */
  const chOf = (): ChAiSource => {
    if (!deps.ch) throw new AppError(503, 'NETOPS_CLICKHOUSE_UNAVAILABLE', 'PA log 資料庫(ClickHouse)暫時無法使用,請稍後再試');
    return deps.ch;
  };

  /** AI 未設定(LLM_URL 空白)時回 409:是設定狀態不是故障,回 5xx 會累積 BFF 斷路器失敗 */
  function llmOf(): Llm {
    if (!deps.llm) throw new AppError(409, 'NETOPS_AI_DISABLED', '尚未設定 AI 服務(LLM_URL),無法使用 AI 功能');
    return deps.llm;
  }

  /* ───────── 期間摘要(舊版 summarize) ───────── */

  function summarize(from: string, to: string, topN: number) {
    const files = traffic.filesInRange(from, to);
    const m = mergeSummaries(files.map((f) => traffic.readSummary(f.summary!)).filter(Boolean), topN) as Merged;
    m.hours = m.hours.filter((h) => h.hour.slice(0, 10) >= from && h.hour.slice(0, 10) <= to);
    return m;
  }
  /** 期間內 index 有、摘要檔讀不到的檔案數(分析資料不完整) */
  const missingIn = (from: string, to: string) => traffic.filesInRange(from, to).filter((f) => !traffic.readSummary(f.summary!)).length;
  const context = (from: string, to: string) => buildContext(summarize, from, to) as { text: string; files: number; rows: number } | null;

  /** 知識庫筆記 + 語意搜尋(失敗時 vectorError,改用關鍵字 / IP 比對) */
  async function notes(opts: { ips?: string[]; text: string; query: string }) {
    const before = vector.vectorStatus().error;
    const hits = opts.query ? await vector.searchVectors(opts.query) : [];
    const after = vector.vectorStatus().error;
    const vectorError = Boolean(opts.query) && after !== '' && after !== before;
    return { ...forAi(kb.listNotes(), kb.compilation(), deps.kbMaxChars, { ips: opts.ips ?? [], text: opts.text, vector: hits }), vectorError };
  }

  /* ───────── 期間整體分析 ───────── */

  /** 分析的資料(串流開始前讀好):ftp = FTP 摘要;clickhouse = ClickHouse(ch 帶粒度與完整度,meta 用) */
  type AnalysisCtx = { text: string; files: number; rows: number; missing?: number; ch?: Awaited<ReturnType<ChAiSource['analysisContext']>> };

  /**
   * 驗證(串流開始前,錯誤回 4xx / 503):沒有已分析的 log 回 404;
   * clickhouse 來源:ClickHouse 未設定或連不上回 503、整段超過保留期限回 404 NETOPS_PA_OUT_OF_RETENTION(不改用 FTP,同 D43)
   */
  async function prepareAnalysis(from: string, to: string): Promise<AnalysisCtx> {
    llmOf();
    if (source === 'clickhouse') {
      const c = await chOf().analysisContext(from, to);
      return { text: c.text, files: c.hours + c.days, rows: c.rows, missing: c.missing, ch: c };
    }
    const ctx = context(from, to);
    if (!ctx) throw new AppError(404, 'NETOPS_PA_NO_DATA', '這段期間沒有已分析的 log,請先到「FTP Log 檔案」同步');
    return ctx;
  }

  async function analyze(s: SseStream, input: { from: string; to: string; think: boolean; question: string }, ctx: AnalysisCtx) {
    const llm = llmOf();
    const { from, to, think, question } = input;
    let text = ctx.text;
    // PA 其他類型 log(威脅、URL、GlobalProtect…)的期間摘要一起分析
    const ev = ctx.ch ? await chOf().eventsContext(from, to, 8) : events.eventsContext(from, to, { topN: 8 });
    if (ev) text += `\n\n${ev}`;
    const model = await llm.model();
    // 向量庫語意搜尋(有輸入問題時):跟問題意思相近的筆記一起排到前面
    const kbNotes = await notes({ text: `${question}\n${text}`, query: question });
    const c = ctx.ch;
    const chMeta = c ? { source: 'clickhouse', hours: c.hours, days: c.days, grain: c.grain, coverage: c.coverage, partial: c.partial, summaryState: c.state } : { source: 'ftp' };
    s.send('meta', { model, from: dayOut(from), to: dayOut(to), files: ctx.files, missing: c ? c.missing : missingIn(from, to), rows: ctx.rows, contextChars: text.length, notes: kbNotes.used, vectorError: kbNotes.vectorError, ...chMeta });
    const ask = question ? `\n\n使用者另外想了解：${question}\n請在「整體結論」之後先用「## 針對提問」章節回答這個問題，再依規則完成其餘章節。` : '';
    await streamAnswer(s, llm, think, [
      { role: 'system', content: SYSTEM_PROMPT },
      { role: 'user', content: `以下是 PA 防火牆 log 的統計摘要，請依規則分析。${ask}\n\n${text}${deps.ipNames?.(text) ?? ''}${kbSection(kbNotes)}` },
    ]);
  }

  /* ───────── 問答:依問題中的 IP / Port 查 log ───────── */

  /** 同樣的條件 10 分鐘內不重複掃描(追問時直接沿用;同舊版,所有人共用) */
  const evidenceCache = new Map<string, { at: number; info: Record<string, unknown>; text: string }>();

  /** AI 掃描的排隊:一次一個;等候時送 scan 狀態,使用者中斷時離開隊伍 */
  let scanning: Promise<void> = Promise.resolve();
  async function scanSlot(s: SseStream, label: string): Promise<() => void> {
    let release!: () => void;
    const prev = scanning;
    scanning = new Promise<void>((r) => (release = r));
    // 200 毫秒內輪不到就告訴使用者在排隊
    const timer = setTimeout(() => s.send('scan', { label, waiting: true, filesScanned: 0, files: 0, matched: 0 }), 200);
    await Promise.race([prev, new Promise<void>((r) => s.signal.addEventListener('abort', () => r(), { once: true }))]);
    clearTimeout(timer);
    // 中斷時仍要等前一個結束才放行下一個,隊伍不會亂
    if (s.signal.aborted) {
      void prev.then(release);
      return () => {};
    }
    return release;
  }

  /** 對話紀錄:最近 6 則,每則最多 4000 字(同舊版) */
  const historyOf = (h: HistoryItem[] = []) => h.filter((m) => ['user', 'assistant'].includes(m?.role) && m.content).slice(-6).map((m) => ({ role: m.role, content: String(m.content).slice(0, 4000) }));

  /**
   * 驗證(串流開始前):沒有已分析的 log、也不是 AD 問題時回 404;
   * clickhouse 來源:ClickHouse 未設定或連不上回 503、沒有任何 PA 資料回 404(AD 問題不因 ClickHouse 失敗而中斷,改在資料中註明)
   */
  async function prepareQuestion(input: { from: string; to: string; question: string; history?: HistoryItem[]; source?: 'pa' | 'ad' }) {
    llmOf();
    const { from, to, question } = input;
    const history = historyOf(input.history);
    // 這次問題沒有 IP / Port 時,沿用前面問題的條件(追問)
    let cond = parseQuestion(question) as Cond;
    if (!cond.ips.length && !cond.ports.length) {
      for (const m of [...history].reverse()) {
        if (m.role !== 'user') continue;
        const c = parseQuestion(m.content) as Cond;
        if (c.ips.length || c.ports.length) {
          cond = c;
          break;
        }
      }
    }
    // source = 'ad':AD 網域的 AI 問答,只看 AD 事件記錄,不掃描防火牆 log
    const adOnly = input.source === 'ad';
    // AD 相關問題(帳號、登入、DNS、Kerberos、事件 ID…);追問沒寫關鍵字時看上一題
    const lastUser = [...history].reverse().find((m) => m.role === 'user')?.content ?? '';
    const eventIds = [...new Set([...eventIdsIn(question), ...(adOnly ? eventIdsIn(lastUser) : [])])];
    const adQ = adOnly || isAdQuestion(question) || eventIds.length > 0 || (!cond.ips.length && !cond.ports.length && isAdQuestion(lastUser));
    if (source === 'clickhouse') {
      // paError:AD 問題時 ClickHouse 失敗只略過防火牆資料(回答仍可用 AD 事件);不是 AD 問題時照常回 404 / 503
      let paError = '';
      if (!adOnly) {
        try {
          await chOf().prepareQuestion();
        } catch (err) {
          if (!adQ || !(err instanceof AppError)) throw err;
          paError = err.message;
        }
      }
      return { history, cond, adOnly, lastUser, eventIds, adQ, files: [] as ReturnType<TrafficImporter['filesInRange']>, ch: !adOnly && !paError, paError };
    }
    const files = adOnly ? [] : traffic.filesInRange(from, to);
    if (!files.length && !adQ) throw new AppError(404, 'NETOPS_PA_NO_DATA', '這段時間沒有已分析的 log 檔,請先到「FTP Log 檔案」同步');
    return { history, cond, adOnly, lastUser, eventIds, adQ, files, ch: false, paError: '' };
  }

  async function ask(s: SseStream, input: { from: string; to: string; question: string; think: boolean }, p: Awaited<ReturnType<typeof prepareQuestion>>) {
    const llm = llmOf();
    const { from, to, question, think } = input;
    const { history, cond, adOnly, lastUser, eventIds, adQ, files } = p;
    const closed = () => s.signal.aborted;
    const model = await llm.model();
    // dataSource:資料來源(ftp / clickhouse);source 沿用原本的 pa / ad(問答範圍)
    s.send('meta', { model, from: logTimeOut(from), to: logTimeOut(to), files: files.length, ips: cond.ips, ports: cond.ports, source: adOnly ? 'ad' : 'pa', dataSource: p.ch ? 'clickhouse' : 'ftp' });

    let evidence = '';
    if (p.paError) {
      evidence = `## 防火牆 log\n（${p.paError}；這次只能依 AD 事件記錄回答，沒有防火牆資料）`;
    } else if (p.ch && (cond.ips.length || cond.ports.length)) {
      const got = await chEvidence(s, cond, from, to);
      if (got === null) return;
      evidence = got;
    } else if (p.ch && !adQ) {
      // 沒有 IP / Port:改用期間的統計摘要(ClickHouse)
      const dF = from.slice(0, 10);
      const dT = to.slice(0, 10);
      let ctx: Awaited<ReturnType<ChAiSource['analysisContext']>> | null = null;
      try {
        ctx = await chOf().analysisContext(dF, dT);
      } catch (err) {
        // 沒有資料 / 超過保留期限:照實寫給模型(查無紀錄不等於沒有發生);ClickHouse 失敗照常以 error 事件結束
        if (!(err instanceof AppError) || err.status !== 404) throw err;
      }
      if (closed()) return;
      s.send('evidence', { label: '問題中沒有 IP / Port，改用期間的整體統計', summary: true, source: 'clickhouse', hours: ctx?.hours ?? 0, days: ctx?.days ?? 0, missing: ctx?.missing ?? 0, grain: ctx?.grain ?? null });
      evidence = `## 問題中沒有 IP 或 Port，以下是 ${dF} ~ ${dT} 的整體統計摘要\n\n${ctx?.text ?? '（這段期間 ClickHouse 沒有資料）'}`;
    } else if ((cond.ips.length || cond.ports.length) && files.length) {
      const key = JSON.stringify([cond, from, to]);
      let hit = evidenceCache.get(key);
      if (!hit || Date.now() - hit.at > 600000) {
        const { filter, prefilter, flowTest, label } = condition(cond, from, to);
        const col = collector();
        const t0 = Date.now();
        // 有連線組合統計的檔案直接查統計(快),沒有的(還沒重新分析 / 組合太多)才從 FTP 掃原始 log
        const withFlows = files.filter((f) => f.flows);
        let fq: { flows: unknown[]; failed: string[]; truncated?: boolean } = { flows: [], failed: [] };
        if (withFlows.length) {
          s.send('scan', { label, filesScanned: 0, files: files.length, matched: 0, mode: 'flows' });
          fq = await flowsQuery(withFlows.map((f) => f.flows!), { from, to, prefilter, test: flowTest, readFlows: deps.readFlows });
          for (const f of fq.flows) col.addFlow(f);
        }
        const failed = new Set(fq.failed);
        const toScan = files.filter((f) => !f.flows || failed.has(f.flows));
        const flowFiles = withFlows.length - failed.size;
        if (closed()) return;
        s.send('scan', { label, filesScanned: flowFiles, files: files.length, matched: col.stats().n });
        let r = { filesScanned: 0, files: 0, rows: 0, seconds: 0 };
        // 與舊版不同(審查修正):AI 問答的 FTP 掃描全系統同時只跑 1 個(FTP 連線與匯入、明細查詢共用,測試區只有 1 條),其餘排隊
        const release = toScan.length ? await scanSlot(s, label) : () => {};
        if (closed()) return release();
        try {
          if (toScan.length)
            r = await scan(toScan, {
              prefilter,
              parallel: deps.ftpConfig?.maxConnections ?? 1,
              seconds: deps.searchSeconds,
              isClosed: closed,
              onRow: (rec, raw) => {
                if (filter(rec, raw)) col.add(rec);
              },
              onProgress: (pr) => s.send('scan', { label, ...pr, filesScanned: flowFiles + pr.filesScanned, files: files.length, matched: col.stats().n }),
              openStream: (path) => ftp.openStream(path, { signal: s.signal }),
            });
        } catch (err) {
          if (closed()) return;
          // FTP 錯誤訊息已分類(不含主機與原始錯誤,API.md §8)
          throw err instanceof AppError ? new AppError(err.status, err.code, `掃描 log 失敗:${err.message}`) : err;
        } finally {
          release();
        }
        if (closed()) return;
        const st = col.stats();
        const partial =
          (r.filesScanned < r.files ? `（掃描逾時，FTP 只掃了 ${r.filesScanned} / ${r.files} 個 log 檔，資料不完整）` : '') +
          // 與舊版不同(審查修正):符合的連線組合太多時只取前 20 萬列(pa/core/flows.js queryFlows)
          (fq.truncated ? '（符合的連線組合太多，只取前 20 萬列，資料不完整）' : '');
        const seconds = Math.round((Date.now() - t0) / 100) / 10;
        const how = [
          flowFiles ? `${flowFiles} 個檔案查連線組合統計（同一小時、同一組合已累計，時間以小時為單位，沒有逐筆範例）` : '',
          r.files ? `${r.filesScanned} / ${r.files} 個檔案從 FTP 掃原始 log（${r.rows.toLocaleString('en-US')} 列）` : '',
        ]
          .filter(Boolean)
          .join('；');
        hit = {
          at: Date.now(),
          info: { label, matched: st.n, allow: st.allow, block: st.block, flows: st.flows, filesScanned: flowFiles + r.filesScanned, files: files.length, flowFiles, rows: r.rows, seconds, partial: Boolean(partial) },
          text: `## 系統查詢條件：${label}\n時間 ${from} ~ ${to}；${how}${partial}\n\n${col.text()}`,
        };
        // 資料不完整的結果不快取(審查修正;舊版會快取),追問時重新查
        if (!partial) {
          if (evidenceCache.size > 20) evidenceCache.delete(evidenceCache.keys().next().value!);
          evidenceCache.set(key, hit);
        }
      }
      s.send('evidence', { ...hit.info, cached: hit.at < Date.now() - 1000 });
      evidence = hit.text;
    } else if (!adQ) {
      // 沒有 IP / Port:改用期間的統計摘要
      const ctx = context(from.slice(0, 10), to.slice(0, 10));
      s.send('evidence', { label: '問題中沒有 IP / Port，改用期間的整體統計', summary: true, files: ctx?.files ?? 0, missing: missingIn(from.slice(0, 10), to.slice(0, 10)) });
      evidence = `## 問題中沒有 IP 或 Port，以下是 ${from.slice(0, 10)} ~ ${to.slice(0, 10)} 的整體統計摘要\n\n${ctx?.text ?? '（沒有資料）'}`;
    }

    const dFrom = from.slice(0, 10);
    const dTo = to.slice(0, 10);

    // PA 其他類型 log:問題有 IP → 這些 IP 的紀錄;沒有 IP 但問到威脅 / VPN / 網站等 → 期間摘要
    if (!adOnly && !p.paError) {
      let ev = '';
      if (cond.ips.length) {
        const ms = cond.ips.map(ipMatcher).filter(Boolean) as ((ip: string) => boolean)[];
        const test = (ip: string) => ms.some((m) => m(ip));
        if (p.ch) s.send('scan', { label: '查詢威脅類 log', source: 'clickhouse', step: 'threat' });
        const r = p.ch ? await chOf().eventsForIps(cond.ips, from, to, test, s.signal) : events.eventsForIps(from, to, test);
        if (closed()) return;
        if (r.text) s.send('events', { hits: r.hits });
        ev = r.text;
      } else if (EVENT_Q.test(question) || (!cond.ports.length && EVENT_Q.test(lastUser))) {
        ev = p.ch ? await chOf().eventsContext(dFrom, dTo) : events.eventsContext(dFrom, dTo);
        if (ev) s.send('events', { summary: true });
      }
      if (ev) evidence = [evidence, ev].filter(Boolean).join('\n\n');
    }

    // AD 事件記錄:AD 相關問題整段帶入;問題有 IP 時,AD 事件中出現該 IP 才帶入
    // AD-3:來源依 NETOPS_AD_SOURCE(adSource);ClickHouse 無法使用時以 error 事件結束(不改查 FTP)
    const adHit = !adQ && (await Promise.all(cond.ips.filter((ip) => !ip.includes('/')).map((ip) => adSrc.hasIp(dFrom, dTo, ip)))).some(Boolean);
    if (closed()) return;
    if (adQ || adHit) {
      const accounts = [...new Set([...accountsIn(question), ...(adOnly && !accountsIn(question).length ? accountsIn(lastUser) : [])])];
      const { text: adText, total: adTotal } = await adSrc.aiContext(dFrom, dTo, { ips: cond.ips.filter((ip) => !ip.includes('/')), eventIds, accounts, full: adQ });
      if (closed()) return;
      const empty = adEmptyHint(adSrc.kind);
      s.send('ad', { label: adText ? `AD 事件記錄 ${dFrom}${dTo !== dFrom ? ` ~ ${dTo}` : ''}` : empty.label, total: adText ? adTotal : 0 });
      evidence = [evidence, adText || empty.evidence].filter(Boolean).join('\n\n');
    }

    const kbNotes = await notes({ ips: cond.ips, text: `${question}\n${evidence}`, query: question });
    s.send('notes', { used: kbNotes.used, omitted: kbNotes.omitted, vectorError: kbNotes.vectorError });
    if (closed()) return;

    await streamAnswer(s, llm, think, [
      { role: 'system', content: ASK_PROMPT },
      ...history,
      { role: 'user', content: `${question}\n\n---\n以下是系統從防火牆 log / AD 事件記錄查到的資料：\n\n${evidence}${deps.ipNames?.(`${question}\n${evidence}`) ?? ''}${kbSection(kbNotes)}` },
    ]);
  }

  /**
   * 問答有 IP / Port(ClickHouse):原始 TRAFFIC 的連線組合統計與範例;scan 事件告知正在查,evidence 回傳 ClickHouse 的欄位(API.md §10.1)。
   * 同樣的條件 10 分鐘內不重查(同 FTP 路徑;資料不完整的結果不快取)。使用者中斷時回 null
   */
  async function chEvidence(s: SseStream, cond: Cond, from: string, to: string): Promise<string | null> {
    const key = JSON.stringify(['clickhouse', cond, from, to]);
    let hit = evidenceCache.get(key);
    if (!hit || Date.now() - hit.at > 600000) {
      const { label } = condition(cond, from, to);
      s.send('scan', { label, source: 'clickhouse', step: 'traffic' });
      const r = await chOf().trafficEvidence(cond, from, to, s.signal);
      if (s.signal.aborted) return null;
      hit = { at: Date.now(), info: r.info, text: r.text };
      if (r.cacheable) {
        if (evidenceCache.size > 20) evidenceCache.delete(evidenceCache.keys().next().value!);
        evidenceCache.set(key, hit);
      }
    }
    s.send('evidence', { ...hit.info, cached: hit.at < Date.now() - 1000 });
    return hit.text;
  }

  /* ───────── AC4 AI 解讀(時段明細、分析儀表板) ───────── */

  type ExplainCtx =
    | { kind: 'slice'; owner: string; params: SliceQuery; first: { status: 200 | 202; body: unknown } }
    | { kind: 'insight'; params: InsightParams; data: TrafficInsightForAi | ThreatInsightForAi; prev: TrafficPrev | null; prevError: boolean }
    | { kind: 'threat'; data: ThreatForAi }
    | { kind: 'heatmap'; data: HeatmapForAi }
    | { kind: 'events'; data: EventsForAi }
    | { kind: 'pa-policy'; unusedDays: number; data: PaPolicyForAi }
    | { kind: 'pa-signature'; days: SigDays; data: PaSignatureForAi }
    | { kind: 'ad-insight'; data: AdInsightForAi }
    | { kind: 'ad-account'; data: AdAccountActivity }
    | { kind: 'ad-slice'; owner: string; params: AdSliceQuery; first: { status: 200 | 202; body: unknown } }
    | { kind: 'vpn'; data: VpnExplainData }
    | { kind: 'nas-insight'; data: NasInsightForAi }
    | { kind: 'nas-finding'; data: NasFindingForAi };

  const noSource = () => new AppError(503, 'NETOPS_CLICKHOUSE_UNAVAILABLE', 'PA log 資料庫(ClickHouse)暫時無法使用,請稍後再試');

  /**
   * 驗證並取資料(串流開始前,錯誤回 4xx / 503):
   *   slice:送出(或重用)同一人同條件的時段明細工作,不等(還在查時串流裡再等);參數錯誤、冷資料未提供等錯誤照 GET /pa/slice
   *   insight:儀表板資料(快取命中不重查 ClickHouse);流量另取前一期合計,前一期取不到(忙碌、期間太早)只在資料中註明
   *   threat(AC5):同一個威脅的彙總(快取;整段超過保留期限 404)
   *   heatmap(AC5):熱力圖格子(同 GET /pa/heatmap 的快取)
   *   events(AC6):四類安全事件總覽(同 GET /pa-events/overview 的快取;某類沒有資料只在資料中註明)
   */
  async function prepareExplanation(input: ExplainInput, owner: string): Promise<ExplainCtx> {
    llmOf();
    const src = deps.explain;
    if (input.kind === 'slice') {
      if (!src?.slice) throw noSource();
      return { kind: 'slice', owner, params: input.params, first: await src.slice(owner, input.params, 0) };
    }
    if (input.kind === 'threat') {
      if (!src?.threat) throw noSource();
      return { kind: 'threat', data: await src.threat(input.params) };
    }
    if (input.kind === 'heatmap') {
      if (!src?.heatmap) throw noSource();
      return { kind: 'heatmap', data: (await src.heatmap(input.params)) as HeatmapForAi };
    }
    if (input.kind === 'pa-policy') {
      if (!src?.paPolicy) throw new AppError(503, 'NETOPS_PA_POLICY_UNAVAILABLE', 'PA 安全規則尚未提供');
      const unusedDays = input.params.unusedDays ?? 90;
      return { kind: 'pa-policy', unusedDays, data: await src.paPolicy({ unusedDays }) };
    }
    if (input.kind === 'pa-signature') {
      if (!src?.paSignature) throw new AppError(424, 'NETOPS_PA_SIGNATURE_UNAVAILABLE', 'PA 威脅特徵碼尚未提供');
      const days = input.params.days ?? 30;
      return { kind: 'pa-signature', days, data: await src.paSignature({ days }) };
    }
    // AV-3 AD:AD 圖表的 ClickHouse 未設定時 503(訊息同 AD 圖表)
    if (input.kind === 'ad-insight') {
      if (!src?.adInsight) throw adUnavailable();
      return { kind: 'ad-insight', data: await src.adInsight(input.params) };
    }
    if (input.kind === 'ad-account') {
      if (!src?.adAccount) throw adUnavailable();
      return { kind: 'ad-account', data: await src.adAccount(input.params) };
    }
    if (input.kind === 'ad-slice') {
      if (!src?.adSlice) throw adUnavailable();
      return { kind: 'ad-slice', owner, params: input.params, first: await src.adSlice(owner, input.params, 0) };
    }
    if (input.kind === 'vpn') {
      if (!src?.vpn) throw noSource();
      return { kind: 'vpn', data: await src.vpn(input.params) };
    }
    if (input.kind === 'nas-insight') {
      if (!src?.nasInsight) throw noSource();
      return { kind: 'nas-insight', data: await src.nasInsight(input.params) };
    }
    if (input.kind === 'nas-finding') {
      if (!src?.nasFinding) throw noSource();
      return { kind: 'nas-finding', data: await src.nasFinding(input.params) };
    }
    if (input.kind === 'events') {
      const q = dayRange(input.params);
      if (!src?.events) throw noSource();
      return { kind: 'events', data: await src.events(q) };
    }
    if (!src?.insight) throw noSource();
    const p = input.params;
    const q = { from: p.from, to: p.to };
    if (p.view === 'threat') return { kind: 'insight', params: p, data: (await src.insight.threat(q)) as ThreatInsightForAi, prev: null, prevError: false };
    const data = (await src.insight.traffic(q)) as TrafficInsightForAi;
    let prev: TrafficPrev | null = null;
    let prevError = false;
    try {
      prev = await src.insight.trafficPrev(q);
    } catch (err) {
      if (!(err instanceof AppError)) throw err;
      prevError = true;
    }
    return { kind: 'insight', params: p, data, prev, prevError };
  }

  /** 時段明細結果:工作還在查時每 2 秒再取一次(同一個工作),最多 EXPLAIN_SLICE_WAIT_MS;使用者中斷時回 null */
  async function sliceResult<T = SliceForAi>(
    s: SseStream,
    ctx: { first: { status: 200 | 202; body: unknown } },
    /** 再取一次同一個工作(PA / AD 時段明細各自傳入) */
    poll: (waitMs: number) => Promise<{ status: 200 | 202; body: unknown }>,
  ): Promise<{ result: T; waited: boolean } | null> {
    let r = ctx.first;
    let waited = false;
    const t0 = Date.now();
    while (r.status === 202) {
      const job = r.body as { status?: string; error?: { code?: string; message?: string } | null };
      if (job.status === 'failed' || job.status === 'cancelled')
        throw new AppError(409, job.error?.code ?? 'NETOPS_JOB_NOT_DONE', job.error?.message ?? '時段明細查詢已取消或失敗,請重新查詢');
      if (s.signal.aborted) return null;
      if (Date.now() - t0 > EXPLAIN_SLICE_WAIT_MS) throw new AppError(504, 'NETOPS_JOB_TIMEOUT', '時段明細查詢超過時間上限,請縮短時段後再試');
      if (!waited) s.send('scan', { label: '查詢時段明細', source: 'clickhouse', step: 'slice', waiting: true });
      waited = true;
      r = await poll(SLICE_POLL_MS);
    }
    return s.signal.aborted ? null : { result: r.body as T, waited };
  }

  async function explain(s: SseStream, input: { think: boolean }, ctx: ExplainCtx) {
    const llm = llmOf();
    let text: string;
    let task: string;
    let info: Record<string, unknown>;
    let clipped: boolean;
    if (ctx.kind === 'pa-policy') {
      // PR-5:只送檢查結果與相關規則;不附 IP 對照表名稱(§3.6)與知識庫筆記
      const d = ctx.data;
      const model = await llm.model();
      s.send('meta', {
        kind: 'pa-policy',
        model,
        source: 'pa-policy',
        fetchedAt: d.fetchedAt,
        stale: d.stale,
        ruleCount: d.ruleCount,
        unusedDays: ctx.unusedDays,
        summary: d.summary,
        imprecise: d.imprecise,
        sent: d.sent,
        contextChars: d.text.length,
        clipped: d.clipped,
        // 同其他 kind 的欄位(畫面共用):partial = 快照過期;不查知識庫
        partial: d.stale,
        gapsKnown: true,
        notes: [],
        vectorError: false,
      });
      if (s.signal.aborted) return;
      // 回答結束(done 之前)驗證引用的規則編號與檢查類別,回傳標註(驗收 §3 AI 幻覺)
      await streamAnswer(s, llm, input.think, [
        { role: 'system', content: PA_POLICY_PROMPT },
        { role: 'user', content: `${PA_POLICY_TASK}

---
以下是系統檢查的結果與相關規則：

${d.text}` },
      ], (answer) => s.send('verify', { flags: verifyAnswer(answer, d.ref) }));
      return;
    }
    if (ctx.kind === 'pa-signature') {
      // TS-3:只送純統計與前 50 筆新增高危特徵;不附 IP 對照表與知識庫筆記(避免帶入 IP 或姓名)
      const d = ctx.data;
      const model = await llm.model();
      s.send('meta', {
        kind: 'pa-signature',
        model,
        source: 'pa-signature',
        threatVersion: d.threatVersion,
        threatReleaseDate: d.threatReleaseDate,
        fetchedAt: d.fetchedAt,
        stale: d.stale,
        days: ctx.days,
        baselineAt: d.baselineAt,
        since: d.since,
        rebuilt: d.rebuilt,
        totalNew: d.totalNew,
        totalHighRiskNew: d.totalHighRiskNew,
        sentSignatures: d.sentSignatures,
        truncatedSignatures: d.truncatedSignatures,
        hitsAvailable: d.hitsAvailable,
        appsAvailable: d.appsAvailable,
        coverageAvailable: d.coverageAvailable,
        contextChars: d.text.length,
        clipped: d.clipped,
        partial: d.stale || d.rebuilt || !d.hitsAvailable || !d.appsAvailable || !d.coverageAvailable,
        gapsKnown: true,
        notes: [],
        vectorError: false,
      });
      if (s.signal.aborted) return;
      await streamAnswer(s, llm, input.think, [
        { role: 'system', content: PA_SIGNATURE_PROMPT },
        {
          role: 'user',
          content: `${PA_SIGNATURE_TASK}

---
以下是系統彙整的威脅特徵碼統計資料（不含 IP、姓名或原始 log）：

${d.text}`,
        },
      ]);
      return;
    }
    if (ctx.kind === 'vpn') {
      // VP-6:只送 VPN 登入失敗統計(期間、來源 IP 失敗次數、嘗試帳號數、是否曾成功、地區、每日趨勢);不送帳號原文、不送原始 log、不附 IP 對照表與知識庫
      const d = ctx.data;
      const { text: vpnText, clipped: vpnClipped } = vpnContext(d);
      const model = await llm.model();
      s.send('meta', {
        kind: 'vpn',
        model,
        source: 'clickhouse',
        from: d.from,
        to: d.to,
        region: d.region ?? '',
        totalFailures: d.summary.totalFailures,
        uniqueIps: d.summary.uniqueIps,
        suspiciousIps: d.topIps.filter((ip) => ip.suspicious).length,
        partial: d.meta.incomplete,
        gapsKnown: true,
        contextChars: vpnText.length,
        clipped: vpnClipped,
        notes: [],
        vectorError: false,
      });
      if (s.signal.aborted) return;
      await streamAnswer(s, llm, input.think, [
        { role: 'system', content: VPN_EXPLAIN_PROMPT },
        {
          role: 'user',
          content: `${VPN_EXPLAIN_TASK}

---
以下是系統彙整的 VPN（GlobalProtect）登入失敗統計資料（不含帳號原文、個人姓名或原始 log）：

${vpnText}`,
        },
      ]);
      return;
    }
    if (ctx.kind === 'nas-insight') {
      // NS-10:單一出口白名單,只送彙總指標、共用資料夾名稱、副檔名分布、時段分布與發現摘要,絕不送完整路徑 / 檔名 / message 原文
      const d = ctx.data;
      const { text: nasText, clipped: nasClipped } = buildNasInsightContext(d);
      const model = await llm.model();
      s.send('meta', {
        kind: 'nas-insight',
        model,
        source: 'clickhouse',
        from: d.from,
        to: d.to,
        hours: d.hours,
        findingsCount: d.findings.length,
        dataComplete: d.dataComplete,
        partial: !d.dataComplete,
        gapsKnown: true,
        contextChars: nasText.length,
        clipped: nasClipped,
        notes: [],
        vectorError: false,
      });
      if (s.signal.aborted) return;
      await streamAnswer(s, llm, input.think, [
        { role: 'system', content: NAS_INSIGHT_PROMPT },
        {
          role: 'user',
          content: `${NAS_INSIGHT_TASK}

---
以下是系統彙整的群暉 NAS 活動與安全發現摘要（不含檔案完整路徑、檔名或日誌原文）：

${nasText}`,
        },
      ]);
      return;
    }
    if (ctx.kind === 'nas-finding') {
      // NS-10:單一出口白名單,只送發現摘要、跨資料源關聯結果、動作統計與共用資料夾 / 副檔名分布,絕不送完整路徑 / 檔名 / message 原文
      const d = ctx.data;
      const { text: nasText, clipped: nasClipped } = buildNasFindingContext(d);
      const model = await llm.model();
      s.send('meta', {
        kind: 'nas-finding',
        model,
        source: 'clickhouse',
        from: d.from,
        to: d.to,
        key: d.finding.key,
        rule: d.finding.rule,
        ruleId: d.finding.ruleId,
        severity: d.finding.severity,
        dataComplete: d.dataComplete,
        partial: !d.dataComplete,
        gapsKnown: true,
        contextChars: nasText.length,
        clipped: nasClipped,
        notes: [],
        vectorError: false,
      });
      if (s.signal.aborted) return;
      await streamAnswer(s, llm, input.think, [
        { role: 'system', content: NAS_FINDING_PROMPT },
        {
          role: 'user',
          content: `${NAS_FINDING_TASK}

---
以下是系統彙整的群暉 NAS 單筆安全發現與關聯摘要（不含檔案完整路徑、檔名或日誌原文）：

${nasText}`,
        },
      ]);
      return;
    }
    if (ctx.kind === 'ad-insight' || ctx.kind === 'ad-account' || ctx.kind === 'ad-slice') return explainAd(s, input, ctx);
    if (ctx.kind === 'slice') {
      const got = await sliceResult(s, ctx, (w) => deps.explain!.slice!(ctx.owner, ctx.params, w));
      if (!got) return;
      const r = got.result;
      ({ text, clipped } = sliceContext(r));
      task = SLICE_TASK;
      info = { kind: 'slice', type: r.type, start: r.start, end: r.end, sliceSource: r.source, partial: r.coverage.partial, gapsKnown: r.coverage.gapsKnown, waited: got.waited };
    } else if (ctx.kind === 'threat') {
      const r = ctx.data;
      ({ text, clipped } = threatContext(r));
      task = THREAT_TASK;
      info = { kind: 'threat', name: r.name, match: r.match, from: r.from, to: r.to, count: r.profile.count, skipped: r.skipped, partial: r.coverage.partial, gapsKnown: r.coverage.gapsKnown };
    } else if (ctx.kind === 'heatmap') {
      const d = ctx.data;
      const picked = pickHeatAnomalies(d);
      ({ text, clipped } = heatmapContext(d, picked));
      task = HEATMAP_TASK;
      // 畫面依 cells 列出異常時段按鈕(點了開時段明細);只回時間與數值,不回 IP
      const cell = (a: (typeof picked.anomalies)[number]) => ({ t: a.t, end: a.end, v: a.v, kind: a.kind, ratio: a.ratio, offHours: a.offHours, partial: a.partial });
      info = {
        kind: 'heatmap',
        granularity: d.granularity,
        metric: d.metric,
        date: d.date,
        from: d.from,
        to: d.to,
        partial: picked.stats.partial > 0,
        gapsKnown: d.coverage.gapsKnown,
        nulls: picked.stats.nulls,
        cells: [...picked.anomalies.map(cell), ...picked.lows.map(cell)],
      };
    } else if (ctx.kind === 'events') {
      const d = ctx.data;
      ({ text, clipped } = eventsContext(d));
      task = EVENTS_TASK;
      const types = d.types.map((t) => ({ type: t.type, rows: t.overview?.rows ?? 0, empty: t.overview === null, partial: Boolean(t.overview && (t.overview.partial || t.overview.missing > 0 || t.overview.topsState !== 'ok')) }));
      info = { kind: 'events', from: d.from, to: d.to, partial: types.some((t) => t.partial), types };
    } else {
      const d = ctx.data;
      ({ text, clipped } = d.view === 'traffic' ? trafficInsightContext(d, ctx.prev) : threatInsightContext(d));
      if (ctx.prevError) text += '\n\n（前一期的資料這次取不到，本期不和前一期比較）';
      task = INSIGHT_TASK;
      const prev = d.view === 'traffic' ? ctx.prev !== null : d.score.prev !== null;
      info = { kind: 'insight', view: d.view, from: d.from, to: d.to, partial: d.coverage.gaps.length > 0, gapsKnown: d.coverage.gapsKnown, prev };
    }
    const model = await llm.model();
    const kbNotes = await notes({ ips: ipsInText(text, 50), text, query: '' });
    s.send('meta', { ...info, model, source: 'clickhouse', contextChars: text.length, clipped, notes: kbNotes.used, vectorError: kbNotes.vectorError });
    if (s.signal.aborted) return;
    await streamAnswer(s, llm, input.think, [
      { role: 'system', content: EXPLAIN_PROMPT },
      { role: 'user', content: `${task}\n\n---\n以下是系統查到的資料：\n\n${text}${deps.ipNames?.(text) ?? ''}${kbSection(kbNotes)}` },
    ]);
  }

  /**
   * AV-3 AD 解析:只送統計與彙整、帳號、IP、姓名、部門(Q6),不送訊息原文;
   * 系統提示用 AD 版,另附 IP 對照(來源 IP 的持有者)與知識庫筆記(同 PA 解讀)
   */
  async function explainAd(s: SseStream, input: { think: boolean }, ctx: Extract<ExplainCtx, { kind: 'ad-insight' | 'ad-account' | 'ad-slice' }>) {
    const llm = llmOf();
    let text: string;
    let clipped: boolean;
    let task: string;
    let info: Record<string, unknown>;
    if (ctx.kind === 'ad-slice') {
      const got = await sliceResult<AdSliceResult>(s, ctx, (w) => deps.explain!.adSlice!(ctx.owner, ctx.params, w));
      if (!got) return;
      const r = got.result;
      ({ text, clipped } = adSliceContext(r));
      task = AD_SLICE_TASK;
      info = { kind: 'ad-slice', start: r.start, end: r.end, sliceSource: r.source, total: r.summary.total, partial: false, waited: got.waited };
    } else if (ctx.kind === 'ad-account') {
      const a = ctx.data;
      ({ text, clipped } = adAccountContext(a));
      task = AD_ACCOUNT_TASK;
      // meta 不回姓名(畫面已有);只回帳號與次數
      info = { kind: 'ad-account', account: a.account, from: a.from, to: a.to, fails: a.fails, lockouts: a.lockouts, countsLowerBound: a.countsLowerBound, rawFrom: a.rawFrom, partial: a.rawPartial || a.truncated, truncated: a.truncated };
    } else {
      const d = ctx.data;
      ({ text, clipped } = adInsightContext(d));
      task = AD_INSIGHT_TASK;
      info = { kind: 'ad-insight', from: d.from, to: d.to, includeMachine: d.includeMachine, rawFrom: d.coverage.rawFrom, partial: d.coverage.rawPartial, prev: d.kpi.prev !== null };
    }
    const model = await llm.model();
    const kbNotes = await notes({ ips: ipsInText(text, 50), text, query: '' });
    s.send('meta', { ...info, model, source: 'clickhouse', contextChars: text.length, clipped, notes: kbNotes.used, vectorError: kbNotes.vectorError });
    if (s.signal.aborted) return;
    await streamAnswer(s, llm, input.think, [
      { role: 'system', content: AD_EXPLAIN_PROMPT },
      { role: 'user', content: `${task}\n\n---\n以下是系統查到的資料：\n\n${text}${deps.ipNames?.(text) ?? ''}${kbSection(kbNotes)}` },
    ]);
  }

  /** 每日摘要的模型回答上限(字元;超過截斷) */
  const DAILY_TEXT_MAX = 20000;
  const capDaily = (answer: string) => (answer.length > DAILY_TEXT_MAX ? `${answer.slice(0, DAILY_TEXT_MAX)}\n\n（回答過長，已截斷）` : answer);

  /** AV-3 AD 每日摘要:前一天的 AD 儀表板(同 ad-insight)→ 模型(不經 SSE,排程呼叫);取不到資料時丟出(排程記失敗並重試) */
  async function adDailySummary(day: string, signal?: AbortSignal): Promise<DailySummaryResult> {
    const llm = llmOf();
    const src = deps.explain;
    if (!src?.adInsight) throw adUnavailable();
    const d = await src.adInsight({ from: day, to: day });
    const { text, clipped } = adDailyContext(day, d);
    const kbNotes = await notes({ ips: ipsInText(text, 50), text, query: '' });
    const model = await llm.model();
    const answer = await llm.chatOnce({
      messages: [
        { role: 'system', content: AD_EXPLAIN_PROMPT },
        { role: 'user', content: `${AD_DAILY_TASK}\n\n---\n以下是系統查到的資料：\n\n${text}${deps.ipNames?.(text) ?? ''}${kbSection(kbNotes)}` },
      ],
      maxTokens: 3000,
      signal,
    });
    if (!answer.trim()) throw new AppError(502, 'NETOPS_AI_EMPTY', 'AI 沒有回答內容');
    return {
      text: capDaily(answer),
      model,
      partial: d.coverage.rawPartial || d.kpi.prev === null,
      clipped,
      contextChars: text.length,
      counts: { fail: d.kpi.fail, lockout: d.kpi.lockout, priv: d.kpi.priv, accountChanges: d.kpi.accountChanges, issue: d.kpi.issue },
    };
  }

  /* ───────── AC7 每日摘要(排程呼叫,不經 SSE) ───────── */


  /**
   * 產生某一天(YYYY-MM-DD)的每日摘要:前一天的流量(儀表板快取 + 前一天比較)與四類安全事件(總覽快取)。
   * 其中一段取不到時只在資料中註明;兩段都取不到時丟出(排程記失敗並重試)。不送原始 log。
   */
  async function dailySummary(day: string, signal?: AbortSignal): Promise<DailySummaryResult> {
    const llm = llmOf();
    const src = deps.explain;
    if (!src?.insight || !src.events) throw noSource();
    const q = { from: day, to: day };
    let traffic: Parameters<typeof dailyContext>[1];
    let lastErr: unknown = null;
    try {
      const data = (await src.insight.traffic(q)) as TrafficInsightForAi;
      let prev: TrafficPrev | null = null;
      let prevError = false;
      try {
        prev = await src.insight.trafficPrev(q);
      } catch (err) {
        if (!(err instanceof AppError)) throw err;
        prevError = true;
      }
      traffic = { data, prev, prevError };
    } catch (err) {
      lastErr = err;
      traffic = { error: err instanceof AppError ? err.message : '查詢失敗' };
    }
    let events: Parameters<typeof dailyContext>[2];
    try {
      events = await src.events(dayRange({ from: day }));
    } catch (err) {
      lastErr = err;
      events = { error: err instanceof AppError ? err.message : '查詢失敗' };
    }
    if ('error' in traffic && 'error' in events) throw lastErr;
    const { text, clipped } = dailyContext(day, traffic, events);
    const kbNotes = await notes({ ips: ipsInText(text, 50), text, query: '' });
    const model = await llm.model();
    const answer = await llm.chatOnce({
      messages: [
        { role: 'system', content: EXPLAIN_PROMPT },
        { role: 'user', content: `${DAILY_TASK}\n\n---\n以下是系統查到的資料：\n\n${text}${deps.ipNames?.(text) ?? ''}${kbSection(kbNotes)}` },
      ],
      maxTokens: 3000,
      signal,
    });
    if (!answer.trim()) throw new AppError(502, 'NETOPS_AI_EMPTY', 'AI 沒有回答內容');
    const ev = 'error' in events ? null : events;
    const rows = (t: string) => {
      const x = ev?.types.find((y) => y.type === t);
      return x ? (x.overview?.rows ?? 0) : null;
    };
    const partial =
      'error' in traffic ||
      'error' in events ||
      traffic.prevError ||
      traffic.data.coverage.gaps.length > 0 ||
      !traffic.data.coverage.gapsKnown ||
      events.types.some((t) => t.overview && (t.overview.partial || t.overview.missing > 0 || t.overview.topsState !== 'ok'));
    return {
      text: capDaily(answer),
      model,
      partial,
      clipped,
      contextChars: text.length,
      counts: { sessions: 'error' in traffic ? null : trafficSessions(traffic.data), threat: rows('threat'), url: rows('url'), data: rows('data'), wildfire: rows('wildfire') },
    };
  }

  /** 模型串流 → SSE:thinking、content、done(同舊版 streamChat) */
  /** beforeDone:收到 done 時先以完整回答呼叫(PA 規則判讀的回答驗證);失敗略過、done 照送;中止(沒有 done)時不呼叫 */
  async function streamAnswer(s: SseStream, llm: Llm, think: boolean, messages: ChatMessage[], beforeDone?: (answer: string) => void) {
    let answer = '';
    for await (const e of llm.stream({ messages, think, signal: s.signal })) {
      if (e.type === 'thinking') s.send('thinking', { chars: e.chars });
      else if (e.type === 'content') {
        if (beforeDone) answer += e.text;
        s.send('content', { text: e.text });
      } else {
        try {
          beforeDone?.(answer);
        } catch {
          // 驗證是輔助:失敗略過,done 照送
        }
        s.send('done', { finish: e.finish, truncated: e.finish === 'length' });
      }
    }
  }

  async function status() {
    if (!deps.llm) return { enabled: false, ok: false, model: '', message: '尚未設定 AI 服務(LLM_URL)' };
    try {
      return { enabled: true, ok: true, model: await deps.llm.model(), message: '' };
    } catch (err) {
      // 不回主機位址(舊版回 config.llm.url)
      // 不回主機位址與上游原文:LlmError 的訊息是分類過的,其他錯誤只回固定文字
      return { enabled: true, ok: false, model: '', message: `無法連線 AI 服務:${err instanceof LlmError ? err.message : '回應格式錯誤'}` };
    }
  }

  return { source, enabled: () => Boolean(deps.llm), requireEnabled: () => void llmOf(), prepareAnalysis, analyze, prepareQuestion, ask, prepareExplanation, explain, dailySummary, adDailySummary, status, summarize };
}

