/**
 * AD 熱力圖與時段明細(AV-2;docs/AD-VIZ-PLAN.md §3.2、AD-AGENT-PLAN.md AD-4 第 1 項;做法同 pa-heat)。
 *   熱力圖:只讀 ad_heat_*;year / month / day 同 PA 熱力圖頁(heatRange),另加 week = 星期 × 小時(7 × 24,抓非上班時段)
 *     指標 fail 登入失敗、lockout 帳號鎖定、priv 特權異動;分級用非 0 值的四分位(同 PA traffic / deny)
 *     AD 事件量小,一格沒有事件是常態:彙總表最早的格子之後缺列 = 0(PA 是 null + no-data 缺口)
 *   時段明細:一律建 ad-slice 工作,30 秒內完成回 200,否則 202 工作狀態;同一人同條件重用同一個工作
 *     熱 / 冷分界 = 今天 00:00 −(ad_events 保留天數 − 1)天;冷資料讀 NAS ad-archive(冷歸檔關閉回 409、缺檔 404、忙碌 429)
 * ClickHouse 失敗回 503 NETOPS_CLICKHOUSE_UNAVAILABLE(原文只寫日誌)。
 */
import { createHash, randomUUID } from 'node:crypto';
import { AppError } from '../../errors.js';
import { runAdSlice, type AdChartReader, type AdHeatRow, type AdSliceData, type AdSliceFilter, type AdSliceMetric } from '../../infra/clickhouse/ad-charts.js';
import { adColdSource, daysCovering, type ColdFileClient } from '../../infra/clickhouse/archive.js';
import { ClickHouseError } from '../../infra/clickhouse/index.js';
import { JobRunner, type JobView } from '../../infra/jobs/index.js';
import type { DashboardCache } from '../../infra/redis/cache.js';
import type { ColdLock } from '../../infra/redis/cold-lock.js';
import { CHANNEL_EVENTS, SECURITY_EVENTS } from '../ad/core/adlog.js';
import { missingDays, notFound } from '../pa-heat/cold.js';
import { DAY_VIEW_RETENTION_DAYS, dayText, heatRange, isoTaipei, parseDay, quantileLevel, quantileThresholds, taipeiDayOf } from '../pa-heat/heat.js';
import { normalizeAdAccount, type SourceRelation } from '../ip-names/account.js';
import { adUnavailable, type AdLinker } from './link.js';

const DAY_MS = 86_400_000;
const OFFSET_MS = 8 * 3600_000;
export const AD_HEAT_GRANULARITIES = ['year', 'month', 'day', 'week'] as const;
export type AdGranularity = (typeof AD_HEAT_GRANULARITIES)[number];
export const AD_HEAT_METRICS = ['fail', 'lockout', 'priv'] as const;
export type AdHeatMetric = (typeof AD_HEAT_METRICS)[number];
/** week 視圖預設 / 最多幾週 */
export const WEEK_DEFAULT = 4;
export const WEEK_MAX = 13;

export const AD_SLICE_KIND = 'ad-slice';
export const AD_SLICE_SYNC_MS = 30_000;
export const AD_SLICE_MAX_MS = DAY_MS;
const SLICE_CH_SECONDS = 50;
const SLICE_JOB_TIMEOUT_MS = 120_000;
const COLD_JOB_TIMEOUT_MS = 110_000;
export const AD_COLD_RETRY_AFTER_SEC = 10;
const EVENT_NAMES = { ...(SECURITY_EVENTS as Record<number, string>) };
for (const m of Object.values(CHANNEL_EVENTS as Record<string, Record<number, string>>)) for (const [k, v] of Object.entries(m)) EVENT_NAMES[Number(k)] ??= v;

const metricOf = (m: AdHeatMetric, r: AdHeatRow) => (m === 'fail' ? r.fail : m === 'lockout' ? r.lockout : r.priv);
const tipOf = (r: AdHeatRow | null) => ({
  total: r?.total ?? 0,
  fail: r?.fail ?? 0,
  lockout: r?.lockout ?? 0,
  priv: r?.priv ?? 0,
  accountChanges: r?.accountChanges ?? 0,
  issue: r?.issue ?? 0,
  topFailSrc: r?.topFailSrc[0] ?? null,
  topFailAccount: r?.topFailAccount[0] ?? null,
});

/** 格子(純函式):since 之前 null;之後沒有列 = 0 */
export function buildAdCells(cellsMs: number[], metric: AdHeatMetric, rows: AdHeatRow[], since: number | null) {
  const byT = new Map(rows.map((r) => [r.t, r]));
  const raw = cellsMs.map((t) => {
    const r = byT.get(t) ?? null;
    return { t, r, v: r ? metricOf(metric, r) : since !== null && t >= since ? 0 : null };
  });
  const thresholds = quantileThresholds(raw.map((x) => x.v ?? 0));
  return {
    cells: raw.map(({ t, r, v }) => ({ t: isoTaipei(t), v, level: v === null ? 0 : quantileLevel(v, thresholds), tip: tipOf(r) })),
    levels: { method: 'quantile' as const, thresholds },
  };
}

/** 星期 × 小時(純函式;dow 0 = 星期一):同一格加總;彙總表沒有資料(since = null)或格子全在 since 之前為 null */
export function buildWeekMatrix(rows: AdHeatRow[], metric: AdHeatMetric, fromMs: number, toMs: number, since: number | null, now: number) {
  const m = new Map<string, { v: number | null; n: number }>();
  for (let t = fromMs; t < toMs && t <= now; t += 3600_000) {
    const k = keyOf(t);
    const cur = m.get(k) ?? { v: null, n: 0 };
    // hours:有資料的小時數(彙總表最早的格子之後;code review #12)
    if (since !== null && t >= since) {
      cur.v = cur.v ?? 0;
      cur.n++;
    }
    m.set(k, cur);
  }
  for (const r of rows) {
    const cur = m.get(keyOf(r.t));
    if (cur) cur.v = (cur.v ?? 0) + metricOf(metric, r);
  }
  const thresholds = quantileThresholds([...m.values()].map((x) => x.v ?? 0));
  const cells: { dow: number; hour: number; v: number | null; level: number; hours: number }[] = [];
  for (let dow = 0; dow < 7; dow++)
    for (let hour = 0; hour < 24; hour++) {
      const c = m.get(`${dow}:${hour}`);
      cells.push({ dow, hour, v: c?.v ?? null, level: c?.v ? quantileLevel(c.v, thresholds) : 0, hours: c?.n ?? 0 });
    }
  return { cells, levels: { method: 'quantile' as const, thresholds } };
}
function keyOf(t: number) {
  const d = new Date(t + OFFSET_MS);
  return `${(d.getUTCDay() + 6) % 7}:${d.getUTCHours()}`;
}

export interface AdSliceQuery {
  start: string;
  end: string;
  metric?: AdSliceMetric;
  account?: string;
  ip?: string;
  computer?: string;
  rows?: number;
}

/** 時段明細配對列的 IP 對照表類別(RA-02):self 本人電腦 / registered 已登記 / unregistered 未登記 / none 無來源 IP */
export type AdSliceIpCategory = 'self' | 'registered' | 'unregistered' | 'none';

export interface AdSliceLinkedPair {
  account: string;
  employeeId: string | null;
  name: string;
  deptCode: string;
  department: string;
  ip: string;
  ipCategory: AdSliceIpCategory;
  relation: SourceRelation | null;
  holderName: string;
  holderDept: string;
  holderDevice: string;
  reason: string;
  count: number;
}

export interface AdSliceResult {
  source: 'hot' | 'cold' | 'mixed';
  start: string;
  end: string;
  filters: Record<string, string>;
  summary: AdSliceData['summary'];
  top: Omit<AdSliceData['top'], 'eventIds' | 'accounts'> & {
    eventIds: { key: number; name: string; count: number }[];
    accounts: { key: string; count: number; employeeId: string | null; name: string; deptCode: string; department: string }[];
  };
  /** 帳號 × 來源 IP × 原因配對統計(已連動 IP 對照表類別;RA-02) */
  pairs?: AdSliceLinkedPair[];
  rows: (Omit<AdSliceData['rows'][number], 'time'> & { time: string })[];
  rowsLimit: number;
  rowsTruncated: boolean;
  seconds: number;
}

/** 冷查詢(netops_cold + manifest):AD 冷歸檔種類 'ad' */
export interface AdColdSlice {
  query(f: AdSliceFilter, rowsLimit: number, signal: AbortSignal): Promise<AdSliceData>;
}

/** 冷資料:每天都要歸檔成功,缺任何一天 404(同 pa-heat/cold.ts) */
export function createAdColdSlice(client: ColdFileClient, log: { warn(o: object, m: string): void }): AdColdSlice {
  const fail = (err: unknown, days: string[]): never => {
    if (!(err instanceof ClickHouseError)) throw err;
    if (err.code === 107 || err.code === 636) throw notFound(days.map((day) => ({ type: 'ad', day, status: 'unreadable' })));
    log.warn({ code: err.code, status: err.status }, 'ClickHouse AD 冷資料查詢失敗');
    throw adUnavailable({ code: err.code, status: err.status });
  };
  return {
    async query(f, rowsLimit, signal) {
      const days = daysCovering(f.fromMs, f.toMs);
      let entries;
      try {
        entries = await client.manifest(days);
      } catch (err) {
        return fail(err, []);
      }
      const missing = missingDays(entries, ['ad'], days);
      if (missing.length) throw notFound(missing);
      try {
        return await runAdSlice(client.rows, adColdSource(days), f, rowsLimit, SLICE_CH_SECONDS, signal);
      } catch (err) {
        return fail(err, days);
      }
    },
  };
}

/** 兩段明細合併(跨熱 / 冷分界) */
export function mergeAdSlices(a: AdSliceData, b: AdSliceData, rowsLimit: number): AdSliceData {
  const summary = Object.fromEntries(Object.keys(a.summary).map((k) => [k, a.summary[k as keyof AdSliceData['summary']] + b.summary[k as keyof AdSliceData['summary']]])) as unknown as AdSliceData['summary'];
  const merge = <K extends string | number>(x: { key: K; count: number }[], y: { key: K; count: number }[]) => {
    const m = new Map<K, number>();
    for (const it of [...x, ...y]) m.set(it.key, (m.get(it.key) ?? 0) + it.count);
    return [...m].map(([key, count]) => ({ key, count })).sort((p, q) => q.count - p.count || String(p.key).localeCompare(String(q.key))).slice(0, 10);
  };
  const top = {
    accounts: merge(a.top.accounts, b.top.accounts),
    sources: merge(a.top.sources, b.top.sources),
    eventIds: merge(a.top.eventIds, b.top.eventIds),
    computers: merge(a.top.computers, b.top.computers),
    reasons: merge(a.top.reasons, b.top.reasons),
  };
  const pairMap = new Map<string, { account: string; ip: string; reason: string; count: number }>();
  for (const p of [...(a.pairs ?? []), ...(b.pairs ?? [])]) {
    const k = `${p.account}\0${p.ip}\0${p.reason}`;
    const cur = pairMap.get(k);
    if (cur) cur.count += p.count;
    else pairMap.set(k, { ...p });
  }
  const pairs = [...pairMap.values()]
    .sort((p, q) => q.count - p.count || p.account.localeCompare(q.account) || p.ip.localeCompare(q.ip) || p.reason.localeCompare(q.reason))
    .slice(0, 15);
  const rows = [...a.rows, ...b.rows].sort((x, y) => y.time - x.time);
  return { summary, top, pairs, rows: rows.slice(0, rowsLimit), more: a.more || b.more || rows.length > rowsLimit };
}

export interface AdHeatDeps {
  reader: AdChartReader | null;
  cache: DashboardCache;
  linker: AdLinker;
  rawTtlDays: number;
  cold: AdColdSlice | null;
  coldLock: ColdLock | null;
  log: { warn(o: object, m: string): void };
  now?: () => number;
}

export function createAdHeatService(d: AdHeatDeps) {
  const now = d.now ?? Date.now;
  const onError = (kind: string, err: unknown) => d.log.warn({ err, kind }, 'AD 時段明細工作發生非預期錯誤');
  const hotJobs = new JobRunner({ maxActivePerOwner: 2, maxActive: 6, concurrency: 2, retainMs: 30 * 60_000, maxRetained: 60, maxRetainedPerOwner: 5, now }, onError);
  const coldJobs = new JobRunner({ maxActivePerOwner: 1, maxActive: 1, concurrency: 1, retainMs: 30 * 60_000, maxRetained: 20, maxRetainedPerOwner: 5, now }, onError);
  interface Entry {
    /** 工作 id;送出前(等冷查詢鎖)為空字串 */
    id: string;
    runner: JobRunner;
    /** 送出完成(或失敗)時 resolve;同條件的併發請求先等這個(同 pa-heat;code review #1、資安審查 L3) */
    ready: Promise<void>;
    done: Promise<void>;
    error: { err: unknown } | null;
  }
  /** 同一人同條件 → 工作(GET 冪等:重送回同一個工作) */
  const reuse = new Map<string, Entry>();
  const jobsOf = (id: string, owner: string): JobRunner => {
    try {
      coldJobs.get(id, owner, AD_SLICE_KIND);
      return coldJobs;
    } catch {
      return hotJobs;
    }
  };
  const reader = () => {
    if (!d.reader) throw adUnavailable();
    return d.reader;
  };
  const viaCh = async <T>(run: () => Promise<T>): Promise<T> => {
    try {
      return await run();
    } catch (err) {
      if (!(err instanceof ClickHouseError)) throw err;
      d.log.warn({ code: err.code, status: err.status }, 'ClickHouse AD 熱力圖 / 時段明細查詢失敗');
      throw adUnavailable({ code: err.code, status: err.status });
    }
  };
  const bad = (field: string, message: string) => new AppError(400, 'VALIDATION_FAILED', '參數驗證失敗', [{ field, message }]);

  async function heatmap(q: { granularity: AdGranularity; metric?: AdHeatMetric; date?: string; weeks?: number }) {
    const metric = q.metric ?? 'fail';
    const t = now();
    const today = taipeiDayOf(t);
    const dayMs = q.date ? parseDay(q.date) : today;
    if (Number.isNaN(dayMs) || (q.date && dayText(dayMs) !== q.date)) throw bad('date', '日期不正確');
    if (dayMs > today) throw bad('date', '日期不可晚於今天');
    if (q.granularity === 'day' && dayMs < today - DAY_VIEW_RETENTION_DAYS * DAY_MS) {
      const earliest = dayText(today - DAY_VIEW_RETENTION_DAYS * DAY_MS);
      throw new AppError(422, 'NETOPS_HEATMAP_OUT_OF_RETENTION', `日視圖(每 5 分鐘)只保留 1 年,最早可查 ${earliest}`, { earliest });
    }
    if (dayMs < today - 5 * 365 * DAY_MS) throw bad('date', '最早只能查 5 年內');
    const h = reader();
    const common = { granularity: q.granularity, metric, date: dayText(dayMs) };
    if (q.granularity === 'week') {
      const weeks = q.weeks ?? WEEK_DEFAULT;
      const fromMs = dayMs - (weeks * 7 - 1) * DAY_MS;
      const toMs = dayMs + DAY_MS;
      const live = toMs > t - 3600_000;
      const data = await viaCh(() =>
        d.cache.cached('ad-heat', { grain: '1h', from: fromMs, to: toMs }, live ? 60 : 3600, async () => ({ rows: await h.heatRows('1h', fromMs, toMs), since: await h.heatEarliest('1h') }), { longTtl: !live }),
      );
      const { cells, levels } = buildWeekMatrix(data.rows, metric, fromMs, toMs, data.since, t);
      return { ...common, weeks, from: isoTaipei(fromMs), to: isoTaipei(toMs), coverage: { since: data.since === null ? null : isoTaipei(data.since) }, levels, cells, generatedAt: new Date(t).toISOString() };
    }
    const range = heatRange(q.granularity, dayMs, t);
    const live = range.toMs > t - 3600_000;
    const data = await viaCh(() =>
      d.cache.cached('ad-heat', { grain: range.grain, from: range.fromMs, to: range.toMs }, live ? 60 : 3600, async () => ({ rows: await h.heatRows(range.grain, range.fromMs, range.toMs), since: await h.heatEarliest(range.grain) }), {
        longTtl: !live,
      }),
    );
    const { cells, levels } = buildAdCells(range.cells, metric, data.rows, data.since);
    return {
      ...common,
      from: isoTaipei(range.fromMs),
      to: isoTaipei(range.toMs),
      bucketSeconds: range.bucketMs / 1000,
      coverage: { since: data.since === null ? null : isoTaipei(data.since) },
      levels,
      cells,
      generatedAt: new Date(t).toISOString(),
    };
  }

  /** 熱 / 冷分界(UTC 毫秒) */
  const hotFloor = () => taipeiDayOf(now()) - (Math.max(1, d.rawTtlDays) - 1) * DAY_MS;

  function toResult(q: AdSliceQuery, source: AdSliceResult['source'], data: AdSliceData, rowsLimit: number, startMs: number, endMs: number, t0: number): AdSliceResult {
    const filters = Object.fromEntries((['metric', 'account', 'ip', 'computer'] as const).filter((k) => q[k]).map((k) => [k, String(q[k])]));
    return {
      source,
      start: isoTaipei(startMs),
      end: isoTaipei(endMs),
      filters,
      summary: data.summary,
      top: {
        ...data.top,
        eventIds: data.top.eventIds.map((x) => ({ ...x, name: EVENT_NAMES[x.key] ?? '' })),
        accounts: data.top.accounts.map((x) => {
          // 姓名、部門回應前才連動(個資不進快取);工號查不到只回帳號
          const l = d.linker.linkAccount(x.key);
          const o = l.owner[0];
          return { ...x, employeeId: normalizeAdAccount(x.key).employeeId, name: o?.name ?? '', deptCode: o?.deptCode ?? '', department: o?.department ?? '' };
        }),
      },
      pairs: (data.pairs ?? []).map((p) => {
        const l = d.linker.linkAccount(p.account, p.ip || undefined);
        const o = l.owner[0];
        const src = p.ip ? l.source : null;
        const ipCategory: AdSliceIpCategory = !p.ip ? 'none' : l.relation === 'self' ? 'self' : src ? 'registered' : 'unregistered';
        return {
          account: p.account,
          employeeId: normalizeAdAccount(p.account).employeeId,
          name: o?.name ?? '',
          deptCode: o?.deptCode ?? '',
          department: o?.department ?? '',
          ip: p.ip,
          ipCategory,
          relation: p.ip ? l.relation : null,
          holderName: src?.name ?? '',
          holderDept: [src?.deptCode, src?.department].filter(Boolean).join(' '),
          holderDevice: src?.device ?? '',
          reason: p.reason,
          count: p.count,
        };
      }),
      rows: data.rows.map((r) => ({ ...r, time: isoTaipei(r.time) })),
      rowsLimit,
      rowsTruncated: data.more,
      seconds: Math.round((Date.now() - t0) / 100) / 10,
    };
  }

  async function slice(owner: string, q: AdSliceQuery, waitMs = AD_SLICE_SYNC_MS): Promise<{ status: 200 | 202; body: unknown }> {
    const startMs = Math.floor(Date.parse(q.start) / 60_000) * 60_000;
    const endMs = Math.floor(Date.parse(q.end) / 60_000) * 60_000;
    if (Number.isNaN(startMs)) throw bad('start', '時間不正確');
    if (Number.isNaN(endMs)) throw bad('end', '時間不正確');
    if (endMs <= startMs) throw bad('end', '結束時間必須晚於開始時間');
    if (endMs - startMs > AD_SLICE_MAX_MS) throw bad('end', '時段明細最長 1 天');
    if (endMs > now() + 60_000) throw bad('end', '結束時間不可晚於現在');
    const rowsLimit = q.rows ?? 100;
    const floor = hotFloor();
    const source: AdSliceResult['source'] = startMs >= floor ? 'hot' : endMs <= floor ? 'cold' : 'mixed';
    if (source !== 'hot' && !d.cold)
      throw new AppError(409, 'NETOPS_COLD_ARCHIVE_DISABLED', `${dayText(floor)} 之前的 AD 明細要從冷歸檔(NAS)讀取,冷歸檔尚未提供;可查 ${dayText(floor)} 起的時段,或看熱力圖格子的彙總`, { hotFrom: isoTaipei(floor) });
    if (source === 'hot') reader();
    const filter: AdSliceFilter = { fromMs: startMs, toMs: endMs, metric: q.metric ?? 'all', account: q.account?.trim() || undefined, ip: q.ip?.trim() || undefined, computer: q.computer?.trim() || undefined };
    // 鍵只含條件的雜湊(帳號不留在記憶體鍵裡的明文)
    const key = createHash('sha256').update(JSON.stringify([owner, startMs, endMs, rowsLimit, filter.metric, filter.account ?? null, filter.ip ?? null, filter.computer ?? null])).digest('hex');
    let entry = reuse.get(key);
    if (entry && !entry.id) {
      // 同條件的請求正在等冷查詢鎖 / 送出:等它結束後重新判斷(拿到工作就重用,失敗就自己再試)
      await entry.ready;
      return slice(owner, q, waitMs);
    }
    if (entry) {
      let ok = false;
      try {
        const st = entry.runner.get(entry.id, owner, AD_SLICE_KIND).status;
        ok = st !== 'failed' && st !== 'cancelled';
      } catch {
        /* 已逾期 */
      }
      if (!ok) {
        reuse.delete(key);
        entry = undefined;
      }
    }
    if (!entry) entry = await submit(key, owner, q, filter, rowsLimit, floor, source);

    const deadline = Date.now() + waitMs;
    for (;;) {
      const st = entry.runner.get(entry.id, owner, AD_SLICE_KIND).status;
      const left = deadline - Date.now();
      if (st === 'done' || st === 'failed' || st === 'cancelled' || left <= 0) break;
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([entry.done, new Promise<void>((r) => (timer = setTimeout(r, Math.min(left, 500))))]);
      clearTimeout(timer);
    }
    const view = entry.runner.get<AdSliceResult>(entry.id, owner, AD_SLICE_KIND);
    if (view.status === 'done') return { status: 200, body: view.result };
    if (view.status === 'failed' && entry.error) {
      reuse.delete(key);
      throw entry.error.err;
    }
    return { status: 202, body: view };
  }

  async function submit(key: string, owner: string, q: AdSliceQuery, filter: AdSliceFilter, rowsLimit: number, floor: number, source: AdSliceResult['source']): Promise<Entry> {
    let markReady!: () => void;
    let finish!: () => void;
    const entry: Entry = { id: '', runner: source === 'hot' ? hotJobs : coldJobs, ready: new Promise<void>((r) => (markReady = r)), done: new Promise<void>((r) => (finish = r)), error: null };
    // 送出前先放進 reuse:同條件的併發請求會等這次送出,不會再搶冷查詢鎖;只留最近 200 組條件
    if (reuse.size >= 200) reuse.delete(reuse.keys().next().value!);
    reuse.set(key, entry);
    const lockId = source === 'hot' ? '' : `ad:${key.slice(0, 16)}:${randomUUID()}`;
    try {
      if (lockId) {
        // 冷查詢全系統 1 個(和 PA 冷查詢、每天的歸檔匯出共用同一把鎖);Redis 異常也當成忙碌(不回 5xx)
        let ok = false;
        try {
          ok = Boolean(d.coldLock) && (await d.coldLock!.acquire(lockId));
        } catch {
          ok = false;
        }
        if (!ok) throw Object.assign(new AppError(429, 'NETOPS_COLD_QUERY_BUSY', `已有冷資料查詢在執行,請 ${AD_COLD_RETRY_AFTER_SEC} 秒後再試`, { retryAfter: AD_COLD_RETRY_AFTER_SEC }), { retryAfter: AD_COLD_RETRY_AFTER_SEC });
      }
      let job: JobView<AdSliceResult>;
      try {
        job = entry.runner.submit<AdSliceResult>(
          AD_SLICE_KIND,
          owner,
          async ({ signal }) => {
            const t0 = Date.now();
            try {
              // 熱查詢經 60 秒共用快取(inflight 多人共用,所以不帶工作的 signal:取消不會中止已送出的 ClickHouse 查詢,每個最多 50 秒;同 pa-heat)
              const hot = (f: AdSliceFilter) => viaCh(() => d.cache.cached('ad-slice', { f, rowsLimit }, 60, () => reader().slice(f, rowsLimit, SLICE_CH_SECONDS)));
              let data: AdSliceData;
              if (source === 'hot') data = await hot(filter);
              else if (source === 'cold') data = await d.cold!.query(filter, rowsLimit, signal);
              else data = mergeAdSlices(await d.cold!.query({ ...filter, toMs: floor }, rowsLimit, signal), await hot({ ...filter, fromMs: floor }), rowsLimit);
              return toResult(q, source, data, rowsLimit, filter.fromMs, filter.toMs, t0);
            } catch (err) {
              entry.error = { err };
              throw err;
            } finally {
              if (lockId) await d.coldLock!.release(lockId);
              finish();
            }
          },
          { timeoutMs: source === 'hot' ? SLICE_JOB_TIMEOUT_MS : COLD_JOB_TIMEOUT_MS },
        );
      } catch (err) {
        if (lockId) await d.coldLock!.release(lockId);
        throw err;
      }
      entry.id = job.id;
      return entry;
    } catch (err) {
      reuse.delete(key);
      throw err;
    } finally {
      markReady();
    }
  }

  return {
    heatmap,
    slice,
    hotFloor,
    sliceJob: (id: string, owner: string) => jobsOf(id, owner).get<AdSliceResult>(id, owner, AD_SLICE_KIND),
    cancelSlice(id: string, owner: string) {
      try {
        jobsOf(id, owner).cancel(id, owner, AD_SLICE_KIND, { discard: true });
      } catch (err) {
        if (!(err instanceof AppError) || err.code !== 'NETOPS_JOB_NOT_FOUND') throw err;
      }
    },
    close: () => {
      hotJobs.close();
      coldJobs.close();
    },
  };
}

export type AdHeatService = ReturnType<typeof createAdHeatService>;
