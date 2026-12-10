/**
 * 管理報告商業邏輯、AI 擬稿與 04:00 自動產出排程(RP-2;docs/INCIDENT-REPORT-PLAN.md §4.2、§4.5、§4.6)。
 */
import { AppError } from '../../errors.js';
import type { DailyMetricStore } from '../../infra/db/daily-metrics.js';
import type { IncidentStore } from '../../infra/db/incidents.js';
import type { ReportRecord, ReportStore, ReportSummaryItem } from '../../infra/db/reports.js';
import type { VpnSessionQueryStore } from '../../infra/db/vpn-sessions.js';
import type { JobRunner } from '../../infra/jobs/index.js';
import type { Llm } from '../../infra/llm/index.js';
import { buildAiDraftPrompt, composeReportContent, type ReportContent } from './composer.js';
import { isPeriodEnded, latestCompletedPeriodKey, parsePeriod, REPORT_TYPES, type ReportType } from './period.js';

const TAIPEI_OFFSET_MS = 8 * 3_600_000;
const MAX_SUMMARY_LEN = 2000;

export interface RegenerateDraftsResult {
  updated: string[];
  failed: { report: string; error: string }[];
}

export interface ReportService {
  listPublished(type?: string): Promise<{ items: ReportSummaryItem[] }>;
  listDrafts(type?: string): Promise<{ items: ReportSummaryItem[] }>;
  getPublished(type: string, periodKey: string): Promise<ReportRecord>;
  getDraft(type: string, periodKey: string): Promise<ReportRecord>;
  regenerate(type: string, periodKey: string): Promise<ReportRecord>;
  /** V5-M3 / VP-6:重新產生包含指定日期的「未發布草稿」(週 / 月 / 季 / 年),單份失敗記 log 並繼續,回傳成功與失敗清單;已發布報告一律不動 */
  regenerateDraftsContainingDay(day: string): Promise<RegenerateDraftsResult>;
  updateSummary(type: string, periodKey: string, body: { version?: string; summary?: string | null }): Promise<ReportRecord>;
  publish(type: string, periodKey: string, actor: { emp: string; name: string }): Promise<ReportRecord>;
  unpublish(type: string, periodKey: string): Promise<ReportRecord>;
  startAiDraftJob(owner: string, type: string, periodKey: string): Promise<{ jobId: string }>;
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
  vpnStore?: VpnSessionQueryStore | null;
  llm?: Llm | null;
  jobs: JobRunner;
  log?: { warn(o: object, m: string): void };
  now?: () => Date;
  scheduleEnabled?: boolean;
}): ReportService {
  const nowFn = deps.now ?? (() => new Date());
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

    const [
      curMetricsAll,
      prevMetricsAll,
      yoyMetricsAll,
      curTopsAll,
      prevTopsAll,
      curIncStats,
      prevIncStats,
      tl,
      statusRows,
      vpnDistinctUsers,
      prevVpnDistinctUsers,
    ] = await Promise.all([
      dailyStore.readMetrics(bounds.fromDay, bounds.toDay),
      dailyStore.readMetrics(bounds.prevFromDay, bounds.prevToDay),
      bounds.yoyFromDay && bounds.yoyToDay ? dailyStore.readMetrics(bounds.yoyFromDay, bounds.yoyToDay) : Promise.resolve([]),
      dailyStore.readTops(bounds.fromDay, bounds.toDay),
      dailyStore.readTops(bounds.prevFromDay, bounds.prevToDay),
      incidentStore.stats(new Date(bounds.fromIso), new Date(bounds.toIso)),
      incidentStore.stats(new Date(bounds.prevFromIso), new Date(bounds.prevToIso)),
      incidentStore.timeline({ from: new Date(bounds.fromIso), to: new Date(bounds.toIso) }),
      dailyStore.readStatus(bounds.yoyFromDay ?? bounds.prevFromDay, bounds.toDay),
      deps.vpnStore?.countDistinctUsers
        ? deps.vpnStore.countDistinctUsers(bounds.fromDay, bounds.toDay).catch((err) => {
            deps.log?.warn(
              { err: (err as Error)?.message, fromDay: bounds.fromDay, toDay: bounds.toDay },
              '查詢 VPN 期間去重使用人數失敗,R9 改以日最大使用人數近似',
            );
            return null;
          })
        : Promise.resolve(null),
      deps.vpnStore?.countDistinctUsers
        ? deps.vpnStore.countDistinctUsers(bounds.prevFromDay, bounds.prevToDay).catch((err) => {
            deps.log?.warn(
              { err: (err as Error)?.message, fromDay: bounds.prevFromDay, toDay: bounds.prevToDay },
              '查詢上期 VPN 去重使用人數失敗,R9 前期人數改以日最大使用人數近似',
            );
            return null;
          })
        : Promise.resolve(null),
    ]);

    // B6:只採用狀態為 ok 的日子與來源。之前算成 ok、後來重算失敗(例如超過保留期)的日子,
    // 舊的每日統計列仍留在資料表,不可當成完整資料
    const okKeys = new Set(statusRows.filter((r) => r.status === 'ok').map((r) => `${r.day}|${r.source}`));
    const onlyOk = <T extends { day: string; source: string }>(rows: T[]) => rows.filter((r) => okKeys.has(`${r.day}|${r.source}`));
    const curMetrics = onlyOk(curMetricsAll);
    const prevMetrics = onlyOk(prevMetricsAll);
    const yoyMetrics = onlyOk(yoyMetricsAll);
    const curTops = onlyOk(curTopsAll);
    const prevTops = onlyOk(prevTopsAll);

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
      vpnDistinctUsers,
      prevVpnDistinctUsers,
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
    if (dom === 1 && mo === 1) dueTypes.push('yearly');

    for (const tp of dueTypes) {
      const pk = latestCompletedPeriodKey(tp, now);
      const existing = await deps.reportStore.get(tp, pk).catch(() => null);
      if (!existing) {
        await regenerate(tp, pk).catch(() => undefined);
      }
    }
  }

  return {
    async listPublished(type) {
      const { reportStore } = requireStores();
      const validType = type ? assertReportType(type) : undefined;
      const items = await reportStore.list({ type: validType, includeDrafts: false });
      return { items };
    },

    async listDrafts(type) {
      const { reportStore } = requireStores();
      const validType = type ? assertReportType(type) : undefined;
      const items = await reportStore.list({ type: validType, includeDrafts: true });
      return { items };
    },

    async getPublished(typeRaw, periodKey) {
      const { reportStore } = requireStores();
      const type = assertReportType(typeRaw);
      parsePeriod(type, periodKey);
      const rec = await reportStore.get(type, periodKey);
      if (!rec || rec.status !== 'published') {
        throw new AppError(404, 'NETOPS_REPORT_NOT_FOUND', `找不到已發布報告:${type}/${periodKey}`);
      }
      return rec;
    },

    async getDraft(typeRaw, periodKey) {
      const { reportStore } = requireStores();
      const type = assertReportType(typeRaw);
      parsePeriod(type, periodKey);
      const rec = await reportStore.get(type, periodKey);
      if (!rec) {
        throw new AppError(404, 'NETOPS_REPORT_NOT_FOUND', `找不到報告:${type}/${periodKey}`);
      }
      return rec;
    },

    regenerate,

    async regenerateDraftsContainingDay(day: string): Promise<RegenerateDraftsResult> {
      if (!deps.reportStore || !deps.dailyStore || !deps.incidentStore) return { updated: [], failed: [] };
      const all = await deps.reportStore.list({ includeDrafts: true });
      const drafts = all.filter((item) => item.status === 'draft');
      const updated: string[] = [];
      const failed: { report: string; error: string }[] = [];
      for (const item of drafts) {
        let bounds;
        try {
          bounds = parsePeriod(item.type, item.periodKey);
        } catch {
          continue;
        }
        if (bounds.fromDay <= day && day <= bounds.toDay) {
          const report = `${item.type}/${item.periodKey}`;
          try {
            await regenerate(item.type, item.periodKey);
            updated.push(report);
          } catch (err) {
            const error = err instanceof Error ? err.message : String(err);
            failed.push({ report, error });
            deps.log?.warn({ day, report, error }, '定案後重算管理報告草稿失敗,繼續處理其餘草稿');
          }
        }
      }
      return { updated, failed };
    },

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

    async startAiDraftJob(owner, typeRaw, periodKey) {
      const { reportStore } = requireStores();
      const type = assertReportType(typeRaw);
      parsePeriod(type, periodKey);
      const llm = deps.llm;
      if (!llm) {
        throw new AppError(409, 'NETOPS_AI_DISABLED', '未設定內部 AI 服務位址(LLM_URL)');
      }
      const rec = await reportStore.get(type, periodKey);
      if (!rec) throw new AppError(404, 'NETOPS_REPORT_NOT_FOUND', `找不到報告:${type}/${periodKey}`);
      const prompt = buildAiDraftPrompt(rec.content as ReportContent);
      const job = deps.jobs.submit(
        'report-ai-draft',
        owner,
        async (ctx) => {
          ctx.progress({ done: 0, total: 1, message: 'AI 擬稿中…' });
          const raw = await llm.chatOnce({
            messages: [{ role: 'user', content: prompt }],
            maxTokens: 600,
            temperature: 0.2,
            signal: ctx.signal,
          });
          ctx.progress({ done: 1, total: 1, message: '完成' });
          return { draft: raw.trim().slice(0, MAX_SUMMARY_LEN) };
        },
        { timeoutMs: 180_000 },
      );
      return { jobId: job.id };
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
