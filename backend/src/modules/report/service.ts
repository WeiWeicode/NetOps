/**
 * 管理報告商業邏輯、AI 擬稿與 04:00 自動產出排程(RP-2;docs/INCIDENT-REPORT-PLAN.md §4.2、§4.5、§4.6)。
 */
import { AppError } from '../../errors.js';
import type { DailyMetricStore } from '../../infra/db/daily-metrics.js';
import type { IncidentStore } from '../../infra/db/incidents.js';
import type { ReportRecord, ReportStore, ReportSummaryItem } from '../../infra/db/reports.js';
import { buildAiDraftPrompt, composeReportContent, type ReportContent } from './composer.js';
import { isPeriodEnded, latestCompletedPeriodKey, parsePeriod, REPORT_TYPES, type ReportType } from './period.js';

const TAIPEI_OFFSET_MS = 8 * 3_600_000;
const MAX_SUMMARY_LEN = 2000;

export interface ReportService {
  list(opts: { type?: string; canWrite: boolean }): Promise<{ items: ReportSummaryItem[] }>;
  get(type: string, periodKey: string, opts: { canWrite: boolean }): Promise<ReportRecord>;
  regenerate(type: string, periodKey: string): Promise<ReportRecord>;
  updateSummary(type: string, periodKey: string, body: { version?: string; summary?: string | null }): Promise<ReportRecord>;
  publish(type: string, periodKey: string, actor: { emp: string; name: string }): Promise<ReportRecord>;
  unpublish(type: string, periodKey: string): Promise<ReportRecord>;
  aiDraft(type: string, periodKey: string): Promise<{ draft: string }>;
  start(): void;
  stop(): void;
}

function assertReportType(raw: string): ReportType {
  if (!REPORT_TYPES.includes(raw as ReportType)) {
    throw new AppError(400, 'NETOPS_REPORT_PERIOD_INVALID', `不支援的報告種類(允許:${REPORT_TYPES.join(', ')}):${raw}`);
  }
  return raw as ReportType;
}

export function createReportService(deps: {
  reportStore: ReportStore | null;
  dailyStore: DailyMetricStore | null;
  incidentStore: IncidentStore | null;
  llm?: { url: string; model: string; apiKey: string; timeoutMs: number };
  fetchImpl?: typeof fetch;
  now?: () => Date;
  scheduleEnabled?: boolean;
}): ReportService {
  const nowFn = deps.now ?? (() => new Date());
  const fetchFn = deps.fetchImpl ?? fetch;
  let timer: ReturnType<typeof setInterval> | null = null;
  let lastAutoRunKey = '';

  const requireStores = () => {
    if (!deps.reportStore || !deps.dailyStore || !deps.incidentStore) {
      throw new AppError(424, 'NETOPS_DB_UNAVAILABLE', 'NetOps 資料庫尚未啟用或無法連線');
    }
    return { reportStore: deps.reportStore, dailyStore: deps.dailyStore, incidentStore: deps.incidentStore };
  };

  async function regenerate(typeRaw: string, periodKey: string): Promise<ReportRecord> {
    const { reportStore, dailyStore, incidentStore } = requireStores();
    const type = assertReportType(typeRaw);
    const bounds = parsePeriod(type, periodKey);
    const now = nowFn();
    if (!isPeriodEnded(bounds, now)) {
      throw new AppError(400, 'NETOPS_REPORT_PERIOD_INVALID', `期間 ${periodKey}(至 ${bounds.toDay})尚未結束,不可產生報告`);
    }

    const [curMetrics, prevMetrics, yoyMetrics, curTops, prevTops, curIncStats, prevIncStats, tl] = await Promise.all([
      dailyStore.readMetrics(bounds.fromDay, bounds.toDay),
      dailyStore.readMetrics(bounds.prevFromDay, bounds.prevToDay),
      bounds.yoyFromDay && bounds.yoyToDay ? dailyStore.readMetrics(bounds.yoyFromDay, bounds.yoyToDay) : Promise.resolve([]),
      dailyStore.readTops(bounds.fromDay, bounds.toDay),
      dailyStore.readTops(bounds.prevFromDay, bounds.prevToDay),
      incidentStore.stats(new Date(bounds.fromIso), new Date(bounds.toIso)),
      incidentStore.stats(new Date(bounds.prevFromIso), new Date(bounds.prevToIso)),
      incidentStore.timeline({ from: new Date(bounds.fromIso), to: new Date(bounds.toIso) }),
    ]);

    const content = composeReportContent({
      bounds,
      curMetrics,
      prevMetrics,
      yoyMetrics,
      curTops,
      prevTops,
      curIncStats,
      prevIncStats,
      timelineItems: tl.items,
    });

    return reportStore.upsertDraft({
      type,
      periodKey,
      content,
      missingDays: content.meta.missingDays,
      generatedAt: now,
    });
  }

  async function tickAutoDraft() {
    if (!deps.reportStore || !deps.dailyStore || !deps.incidentStore) return;
    const now = nowFn();
    const t = new Date(now.getTime() + TAIPEI_OFFSET_MS);
    const today = t.toISOString().slice(0, 10);
    const hour = t.getUTCHours();
    if (hour < 4 || lastAutoRunKey === today) return;
    lastAutoRunKey = today;

    const dow = (t.getUTCDay() + 6) % 7; // 0 = 週一
    const dom = t.getUTCDate();
    const mo = t.getUTCMonth() + 1;
    const dueTypes: ReportType[] = [];
    if (dow === 0) dueTypes.push('weekly');
    if (dom === 1) dueTypes.push('monthly');
    if (dom === 1 && (mo === 1 || mo === 4 || mo === 7 || mo === 10)) dueTypes.push('quarterly');

    for (const tp of dueTypes) {
      const pk = latestCompletedPeriodKey(tp, now);
      const existing = await deps.reportStore.get(tp, pk).catch(() => null);
      if (!existing) {
        await regenerate(tp, pk).catch(() => undefined);
      }
    }
  }

  return {
    async list({ type, canWrite }) {
      const { reportStore } = requireStores();
      const validType = type ? assertReportType(type) : undefined;
      const items = await reportStore.list({ type: validType, includeDrafts: canWrite });
      return { items };
    },

    async get(typeRaw, periodKey, { canWrite }) {
      const { reportStore } = requireStores();
      const type = assertReportType(typeRaw);
      parsePeriod(type, periodKey);
      const rec = await reportStore.get(type, periodKey);
      if (!rec || (!canWrite && rec.status !== 'published')) {
        throw new AppError(404, 'NETOPS_REPORT_NOT_FOUND', `找不到報告:${type}/${periodKey}`);
      }
      return rec;
    },

    regenerate,

    async updateSummary(typeRaw, periodKey, body) {
      const { reportStore } = requireStores();
      const type = assertReportType(typeRaw);
      parsePeriod(type, periodKey);
      if (!body.version || !/^[0-9a-f]{16}$/i.test(body.version)) {
        throw new AppError(400, 'VALIDATION_FAILED', 'version 必填且須為 16 位 hex 字串');
      }
      const summary = body.summary === null || body.summary === undefined ? null : String(body.summary).trim();
      if (summary && summary.length > MAX_SUMMARY_LEN) {
        throw new AppError(400, 'VALIDATION_FAILED', `重點摘要最長 ${MAX_SUMMARY_LEN} 字`);
      }
      const updated = await reportStore.updateSummary(type, periodKey, body.version, summary);
      if (!updated) throw new AppError(404, 'NETOPS_REPORT_NOT_FOUND', `找不到報告:${type}/${periodKey}`);
      return updated;
    },

    async publish(typeRaw, periodKey, actor) {
      const { reportStore } = requireStores();
      const type = assertReportType(typeRaw);
      parsePeriod(type, periodKey);
      const updated = await reportStore.publish(type, periodKey, actor, nowFn());
      if (!updated) throw new AppError(404, 'NETOPS_REPORT_NOT_FOUND', `找不到報告:${type}/${periodKey}`);
      return updated;
    },

    async unpublish(typeRaw, periodKey) {
      const { reportStore } = requireStores();
      const type = assertReportType(typeRaw);
      parsePeriod(type, periodKey);
      const updated = await reportStore.unpublish(type, periodKey, nowFn());
      if (!updated) throw new AppError(404, 'NETOPS_REPORT_NOT_FOUND', `找不到報告:${type}/${periodKey}`);
      return updated;
    },

    async aiDraft(typeRaw, periodKey) {
      const { reportStore } = requireStores();
      const type = assertReportType(typeRaw);
      parsePeriod(type, periodKey);
      if (!deps.llm?.url) {
        throw new AppError(409, 'NETOPS_AI_DISABLED', '未設定內部 AI 服務位址(LLM_URL)');
      }
      const rec = await reportStore.get(type, periodKey);
      if (!rec) throw new AppError(404, 'NETOPS_REPORT_NOT_FOUND', `找不到報告:${type}/${periodKey}`);
      const prompt = buildAiDraftPrompt(rec.content as ReportContent);
      const base = deps.llm.url.replace(/\/+$/, '');
      const url = base.endsWith('/chat/completions') ? base : `${base}/chat/completions`;
      const headers: Record<string, string> = { 'content-type': 'application/json' };
      if (deps.llm.apiKey) headers.authorization = `Bearer ${deps.llm.apiKey}`;
      const res = await fetchFn(url, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          model: deps.llm.model,
          messages: [{ role: 'user', content: prompt }],
          temperature: 0.2,
          max_tokens: 600,
        }),
        signal: AbortSignal.timeout(deps.llm.timeoutMs || 30_000),
      });
      if (!res.ok) throw new AppError(502, 'NETOPS_AI_UPSTREAM_ERROR', `內部 AI 服務回應錯誤(${res.status})`);
      const data = (await res.json()) as { choices?: { message?: { content?: string } }[] };
      const draft = (data.choices?.[0]?.message?.content ?? '').trim().slice(0, MAX_SUMMARY_LEN);
      return { draft };
    },

    start() {
      if (deps.scheduleEnabled === false || timer) return;
      timer = setInterval(() => void tickAutoDraft(), 60_000);
      timer.unref();
    },
    stop() {
      if (timer) {
        clearInterval(timer);
        timer = null;
      }
    },
  };
}
