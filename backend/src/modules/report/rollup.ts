/**
 * 每日統計排程、可中斷續跑回補工作與狀態查詢(RP-1;docs/INCIDENT-REPORT-PLAN.md §4.4、§4.6)。
 *   - 每天台灣時間 03:30 計算前一天的 PA / AD 每日統計寫入 SQL Server netops.daily_*
 *   - 失敗的日期每小時重試(只重試保留期內的日期)
 *   - 手動回補採工作模式(JobRunner,202 + jobId),一天一天算、預設跳過已 ok 的日子(可中斷續跑)
 */
import { AppError } from '../../errors.js';
import type { DailyMetricStore, DailyRollupStatusRow } from '../../infra/db/daily-metrics.js';
import type { JobRunner } from '../../infra/jobs/index.js';
import { ROLLUP_VERSION, RollupNoDataError, type ReportSource } from './sources.js';

const TAIPEI_OFFSET_MS = 8 * 3_600_000;
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

export function taipeiDateString(ms: number): string {
  return new Date(ms + TAIPEI_OFFSET_MS).toISOString().slice(0, 10);
}

export function enumerateDays(fromDay: string, toDay: string): string[] {
  const days: string[] = [];
  let cur = Date.parse(`${fromDay}T00:00:00Z`);
  const end = Date.parse(`${toDay}T00:00:00Z`);
  if (!Number.isFinite(cur) || !Number.isFinite(end) || end < cur) return [];
  while (cur <= end && days.length < 400) {
    days.push(new Date(cur).toISOString().slice(0, 10));
    cur += 86_400_000;
  }
  return days;
}

export interface RollupStatusSummary {
  sources: string[];
  coverage: { from: string | null; to: string | null };
  okCount: number;
  failedCount: number;
  nodataCount: number;
  failedDays: { day: string; source: string; error: string | null; computedAt: string }[];
  nodataDays: { day: string; source: string; reason: string | null; computedAt: string }[];
  missingDays: string[];
  lastError: { day: string; source: string; error: string | null; computedAt: string } | null;
}

export interface DailyRollupService {
  runDay(
    day: string,
    opts?: { sources?: string[]; force?: boolean; signal?: AbortSignal },
  ): Promise<{
    day: string;
    ok: string[];
    skipped: string[];
    nodata: { source: string; reason: string }[];
    failed: { source: string; error: string }[];
  }>;
  startBackfill(owner: string, body: { from?: string; to?: string; days?: number; force?: boolean; sources?: string[] }): { jobId: string; from: string; to: string; totalDays: number };
  getStatus(): Promise<RollupStatusSummary>;
  /** 立即執行一次失敗日期重試(僅重試 failed,略過 nodata;供排程與單元測試共用) */
  retryFailedOnce(): Promise<{ day: string; source: string }[]>;
  start(): void;
  stop(): void;
}

export function createDailyRollupService(deps: {
  store: DailyMetricStore | null;
  sources: ReportSource[];
  jobs: JobRunner;
  log?: { warn: (obj: unknown, msg: string) => void; info: (obj: unknown, msg: string) => void };
  now?: () => Date;
  maxBackfillDays?: number;
  scheduleEnabled?: boolean;
}): DailyRollupService {
  const nowFn = deps.now ?? (() => new Date());
  const maxDays = deps.maxBackfillDays ?? 90;
  let timer: ReturnType<typeof setInterval> | null = null;
  let lastAutoDay = '';
  let lastRetryHour = '';

  const requireStore = (): DailyMetricStore => {
    if (!deps.store) throw new AppError(424, 'NETOPS_DB_UNAVAILABLE', 'NetOps 資料庫尚未啟用或無法連線');
    return deps.store;
  };

  async function runDay(day: string, opts?: { sources?: string[]; force?: boolean; signal?: AbortSignal }) {
    if (!DAY_RE.test(day)) throw new AppError(400, 'VALIDATION_FAILED', `日期格式必須為 YYYY-MM-DD:${day}`);
    const store = requireStore();
    const targets = opts?.sources?.length ? deps.sources.filter((s) => opts.sources!.includes(s.code)) : deps.sources;
    const existing = opts?.force ? [] : await store.readStatus(day, day);
    const okSet = new Set(existing.filter((r) => r.status === 'ok' && r.rollupVersion >= ROLLUP_VERSION).map((r) => r.source));

    const ok: string[] = [];
    const skipped: string[] = [];
    const nodata: { source: string; reason: string }[] = [];
    const failed: { source: string; error: string }[] = [];

    const now = nowFn();
    for (const src of targets) {
      if (opts?.signal?.aborted) break;
      if (!opts?.force && okSet.has(src.code)) {
        skipped.push(src.code);
        continue;
      }
      // !230 M1 / P3:依各來源原始資料保留期限制可計算最早日期(TTL - 1 天),超過保留期不寫 0、記為 nodata(不列 failed)
      if (src.retentionDays !== undefined && src.retentionDays > 0) {
        const earliest = taipeiDateString(now.getTime() - Math.max(0, src.retentionDays - 1) * 86_400_000);
        if (day < earliest) {
          const msg = `超過原始資料保留期(僅保留近 ${src.retentionDays} 天,最早可計算 ${earliest})`;
          nodata.push({ source: src.code, reason: msg });
          try {
            await store.recordNoData(day, src.code, ROLLUP_VERSION, msg, now);
          } catch {
            // 資料庫本身失敗時不覆蓋原訊息
          }
          continue;
        }
      }
      try {
        const payload = await src.rollupDay(day, opts?.signal);
        await store.replaceDay(day, src.code, ROLLUP_VERSION, payload, nowFn());
        ok.push(src.code);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (err instanceof RollupNoDataError) {
          nodata.push({ source: src.code, reason: msg });
          try {
            await store.recordNoData(day, src.code, ROLLUP_VERSION, msg, nowFn());
          } catch {
            // 資料庫本身失敗時不覆蓋原訊息
          }
          continue;
        }
        failed.push({ source: src.code, error: msg });
        try {
          await store.recordFailure(day, src.code, ROLLUP_VERSION, msg, nowFn());
        } catch {
          // 資料庫本身失敗時不覆蓋原錯誤
        }
        deps.log?.warn({ day, source: src.code, err: msg }, '每日統計計算失敗');
      }
    }
    return { day, ok, skipped, nodata, failed };
  }

  function startBackfill(owner: string, body: { from?: string; to?: string; days?: number; force?: boolean; sources?: string[] }) {
    requireStore();
    const now = nowFn();
    const yesterday = taipeiDateString(now.getTime() - 86_400_000);
    let fromDay: string;
    let toDay: string;

    if (body.from || body.to) {
      fromDay = body.from ?? yesterday;
      toDay = body.to ?? yesterday;
      if (!DAY_RE.test(fromDay) || !DAY_RE.test(toDay)) {
        throw new AppError(400, 'VALIDATION_FAILED', 'from 與 to 格式必須為 YYYY-MM-DD');
      }
      if (toDay > yesterday) {
        throw new AppError(400, 'NETOPS_REPORT_PERIOD_INVALID', `不可回補尚未結束的日期(最晚至 ${yesterday})`);
      }
    } else {
      const n = Math.min(maxDays, Math.max(1, Math.trunc(body.days ?? 30)));
      toDay = yesterday;
      fromDay = taipeiDateString(now.getTime() - n * 86_400_000);
    }

    const days = enumerateDays(fromDay, toDay);
    if (!days.length || days.length > 366) {
      throw new AppError(400, 'VALIDATION_FAILED', '回補區間須介於 1–366 天且 to 不可早於 from');
    }

    const job = deps.jobs.submit(
      'report-rollup-backfill',
      owner,
      async (ctx) => {
        let doneDays = 0;
        let okCount = 0;
        let skippedCount = 0;
        let nodataCount = 0;
        let failedCount = 0;
        ctx.progress({ done: 0, total: days.length, message: `準備回補 ${fromDay} ~ ${toDay}` });
        for (const day of days) {
          if (ctx.signal.aborted) break;
          const r = await runDay(day, { sources: body.sources, force: body.force, signal: ctx.signal });
          doneDays++;
          okCount += r.ok.length;
          skippedCount += r.skipped.length;
          nodataCount += r.nodata.length;
          failedCount += r.failed.length;
          ctx.progress({ done: doneDays, total: days.length, message: `完成 ${day}` });
        }
        return { from: fromDay, to: toDay, totalDays: days.length, doneDays, okCount, skippedCount, nodataCount, failedCount };
      },
      { timeoutMs: 30 * 60_000 },
    );

    return { jobId: job.id, from: fromDay, to: toDay, totalDays: days.length };
  }

  async function getStatus(): Promise<RollupStatusSummary> {
    const store = requireStore();
    const rows = await store.readStatus();
    const sourceCodes = deps.sources.map((s) => s.code);
    const okRows = rows.filter((r) => r.status === 'ok');
    const failedRows = rows.filter((r) => r.status === 'failed');
    const nodataRows = rows.filter((r) => r.status === 'nodata');

    let minDay: string | null = null;
    let maxDay: string | null = null;
    const okByDay = new Map<string, Set<string>>();
    for (const r of okRows) {
      if (!minDay || r.day < minDay) minDay = r.day;
      if (!maxDay || r.day > maxDay) maxDay = r.day;
      let set = okByDay.get(r.day);
      if (!set) {
        set = new Set();
        okByDay.set(r.day, set);
      }
      set.add(r.source);
    }

    const missingDays: string[] = [];
    if (minDay && maxDay && sourceCodes.length > 0) {
      for (const d of enumerateDays(minDay, maxDay)) {
        const present = okByDay.get(d);
        if (!present || sourceCodes.some((c) => !present.has(c))) {
          missingDays.push(d);
        }
      }
    }

    const lastFailed: DailyRollupStatusRow | undefined = failedRows[0];
    return {
      sources: sourceCodes,
      coverage: { from: minDay, to: maxDay },
      okCount: okRows.length,
      failedCount: failedRows.length,
      nodataCount: nodataRows.length,
      failedDays: failedRows.slice(0, 50).map((r) => ({
        day: r.day,
        source: r.source,
        error: r.error,
        computedAt: r.computedAt,
      })),
      nodataDays: nodataRows.slice(0, 50).map((r) => ({
        day: r.day,
        source: r.source,
        reason: r.error,
        computedAt: r.computedAt,
      })),
      missingDays: missingDays.slice(-90),
      lastError: lastFailed
        ? { day: lastFailed.day, source: lastFailed.source, error: lastFailed.error, computedAt: lastFailed.computedAt }
        : null,
    };
  }

  async function retryFailedOnce(): Promise<{ day: string; source: string }[]> {
    if (!deps.store || !deps.sources.length) return [];
    const now = nowFn();
    const cutoff = taipeiDateString(now.getTime() - maxDays * 86_400_000);
    const rows = await deps.store.readStatus(cutoff);
    const srcMap = new Map(deps.sources.map((s) => [s.code, s]));
    const failed = rows.filter((r) => {
      if (r.status !== 'failed') return false;
      const s = srcMap.get(r.source);
      if (!s) return false;
      if (s.retentionDays !== undefined && s.retentionDays > 0) {
        const earliest = taipeiDateString(now.getTime() - Math.max(0, s.retentionDays - 1) * 86_400_000);
        if (r.day < earliest) return false;
      }
      return true;
    });
    const retried: { day: string; source: string }[] = [];
    for (const f of failed.slice(0, 5)) {
      retried.push({ day: f.day, source: f.source });
      await runDay(f.day, { sources: [f.source], force: true }).catch(() => undefined);
    }
    return retried;
  }

  async function tick() {
    if (!deps.store || !deps.sources.length) return;
    const now = nowFn();
    const taipei = new Date(now.getTime() + TAIPEI_OFFSET_MS);
    const today = taipei.toISOString().slice(0, 10);
    const hour = taipei.getUTCHours();
    const min = taipei.getUTCMinutes();

    // 每天 03:30 算前一天(企劃 §4.2、§4.4)
    if ((hour > 3 || (hour === 3 && min >= 30)) && lastAutoDay !== today) {
      lastAutoDay = today;
      const yesterday = taipeiDateString(now.getTime() - 86_400_000);
      await runDay(yesterday).catch(() => undefined);
    }

    // 失敗的日期每小時重試(P3:nodata 不重試)
    const hourKey = `${today}T${String(hour).padStart(2, '0')}`;
    if (lastRetryHour !== hourKey) {
      lastRetryHour = hourKey;
      try {
        await retryFailedOnce();
      } catch {
        // 資料庫暫時斷線時略過,下一小時再試
      }
    }
  }

  return {
    runDay,
    startBackfill,
    getStatus,
    retryFailedOnce,
    start() {
      if (deps.scheduleEnabled === false || timer) return;
      timer = setInterval(() => void tick(), 60_000);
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
