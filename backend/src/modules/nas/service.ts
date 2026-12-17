/**
 * 群暉 NAS Syslog API 核心服務(NS-8;docs/NAS-SYSLOG-PLAN.md §5、§6.2、NQ5、NQ6、NQ8、NQ12、NQ17、D6、D20)。
 * 不依賴 Fastify。所有 ClickHouse 失敗統一轉為 503 NETOPS_CLICKHOUSE_UNAVAILABLE(不回傳原始 SQL / 堆疊)。
 */
import { createHash } from 'node:crypto';
import { AppError } from '../../errors.js';
import { ClickHouseError } from '../../infra/clickhouse/index.js';
import type {
  NasChReader,
  NasEventFilter,
  NasEventRecord,
  NasFileActivityFilter,
  NasFileOpFilter,
  NasFileOpRecord,
  NasHeatRow,
  NasRuleAdFailEvent,
} from '../../infra/clickhouse/nas-reader.js';
import { JobRunner, type JobView } from '../../infra/jobs/index.js';
import type { NasStatusRedis } from '../../infra/redis/nas-status.js';
import { toCsv } from '../../shared/csv.js';
import { DAY_VIEW_RETENTION_DAYS, dayText, heatRange, isoTaipei, parseDay, quantileLevel, quantileThresholds, taipeiDayOf } from '../pa-heat/heat.js';
import {
  buildRuleCatalog,
  evaluateNasRules,
  isMaintenanceActive,
  type NasFinding,
  type NasFindingSeverity,
  type NasRuleCatalogEntry,
  type NasRuleCategory,
} from './rules.js';
import { parseAccountDomain, type NasCorrelator, type NasCorrelation } from './correlation.js';
import type { NasFindingForAi, NasInsightForAi } from '../ai/core/nas-explain.js';
import type { NasListStatusMap, NasSettingsActor, NasSettingsService, NasSettingsView } from './settings.js';

const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;
const OFFSET_MS = 8 * HOUR_MS;

export const NAS_HEAT_GRANULARITIES = ['year', 'month', 'day', 'week'] as const;
export type NasHeatGranularity = (typeof NAS_HEAT_GRANULARITIES)[number];

export const NAS_HEAT_METRICS = ['all', 'auth', 'file', 'config', 'backup', 'delete', 'rename'] as const;
export type NasHeatMetric = (typeof NAS_HEAT_METRICS)[number];

export const NAS_FINDINGS_DEFAULT_HOURS = 24;
export const NAS_FINDINGS_MAX_HOURS = 168; // 最多 7 天(NQ6)
export const NAS_INSIGHT_MAX_DAYS = 31; // 分析儀表板自訂區間最長 31 天
export const NAS_INSIGHT_TABS = ['all', 'files', 'ransomware', 'access', 'quality'] as const;
export type NasInsightTab = (typeof NAS_INSIGHT_TABS)[number];
export const NAS_FINDINGS_TIMEOUT_MS = 8_000; // 低於 Gateway 10 秒預設逾時(D6)
const FINDINGS_FRESH_MS = 60_000;
const FINDINGS_STALE_MAX_MS = 5 * 60_000;

export const NAS_EXPORT_KIND = 'nas-export';
export const NAS_EXPORT_SYNC_MS = 6_000;
export const NAS_EXPORT_SYNC_MAX_ROWS = 5_000;
export const NAS_EXPORT_MAX_ROWS = 50_000;
export const NAS_WEEK_DEFAULT = 4;
export const NAS_WEEK_MAX = 13;

export interface NasServiceDeps {
  reader: NasChReader | null;
  status: NasStatusRedis | null;
  settings: NasSettingsService;
  correlator?: NasCorrelator | null;
  eventsTtlDays: number;
  fileOpsTtlDays: number;
  log: { warn(o: object, m: string): void };
  now?: () => number;
  findingsTimeoutMs?: number;
  exportSyncMs?: number;
  exportSyncMaxRows?: number;
}

export interface NasExportJobResult {
  csv: string;
  filename: string;
  rowCount: number;
  dataset: 'events' | 'file-ops';
}

export interface NasStatusResponse {
  generatedAt: string;
  redisAvailable: boolean;
  notice?: string;
  maintenance: { active: boolean; until: string | null };
  hosts: {
    host: string;
    lastReceivedAt: string | null;
    silentMinutes: number | null;
    silentAlert: boolean;
    received: number;
    receivedEvents: number;
    receivedFiles: number;
    truncated: number;
    dropped: number;
    rateLimited: number;
    droppedBackpressureTimeout: number;
    redisErrors: number;
    connections: number;
    lastDroppedAt: string | null;
    paused: boolean;
    pausedSeconds: number;
  }[];
  globalDropped: {
    unallowedHost: number;
    malformed: number;
    connLimit: number;
    tlsError: number;
    rateLimited: number;
    redisError: number;
    activeConnections: number;
    lastDroppedAt: string | null;
  };
  mirror: {
    configured: boolean;
    sent: number;
    failed: number;
    dropped: number;
    retried: number;
    queuedItems: number;
    queuedBytes: number;
    updatedAt: string | null;
  };
  ingest: {
    state: string;
    lagAlert: boolean;
    maxOldestAgeMs: number;
    failing: number;
    insertFailures: number;
    lastInsertAt: string | null;
    aliveAt: string | null;
    heartbeatUpdatedAt: string | null;
    streams: {
      events: { pending: number; oldestAgeMs: number; inserted: number; parseErrors: number; gapCount: number; lagMs: number | null };
      files: { pending: number; oldestAgeMs: number; inserted: number; readStageInserted: number; parseErrors: number; gapCount: number; lagMs: number | null };
    };
    recentGaps: { type: string; kind: string; from: string; to: string; missed: number | null; detectedAt: string }[];
    archive: {
      enabled: boolean;
      state: string | null;
      lastRunAt: string | null;
      lastOkDay: string | null;
      nasPending: number;
      lastError: string | null;
    };
  };
}

export interface NasFindingsCacheEntry {
  computedAt: number;
  fromMs: number;
  toMs: number;
  findings: NasFinding[];
  dataComplete: boolean;
  incompleteReasons: string[];
  notes: string[];
}

function chUnavailable(details?: Record<string, unknown>) {
  return new AppError(503, 'NETOPS_CLICKHOUSE_UNAVAILABLE', 'ClickHouse 查詢暫時無法使用，請稍後再試', details);
}

const badParam = (field: string, message: string) => new AppError(400, 'VALIDATION_FAILED', '參數驗證失敗', [{ field, message }]);

const num = (v: unknown) => {
  const n = Number(v ?? 0);
  return Number.isFinite(n) ? n : 0;
};

const optNum = (v: unknown): number | null => {
  if (v === undefined || v === null || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

const strOrNull = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim() : null);

/**
 * A4 / P4: 統一「全域 log 丟棄」計算函式（不含 tlsError；TLS 握手失敗屬連線錯誤，另列顯示）。
 */
export function calcGlobalLogDropped(g: NasStatusResponse['globalDropped']): number {
  return g.unallowedHost + g.malformed + g.connLimit + g.rateLimited + g.redisError;
}

function taipeiHHmm(ms: number): string {
  const d = new Date(ms + OFFSET_MS);
  const p = (v: number) => String(v).padStart(2, '0');
  return `${p(d.getUTCHours())}:${p(d.getUTCMinutes())}`;
}

/**
 * A1: 檢查白名單主機是否有「最後丟棄時間落在查詢區間 [fromMs, toMs] 內」的丟棄紀錄。
 * 因 Redis 僅存主機累計丟棄數與最後丟棄時間，以 lastDroppedAt 判斷涵蓋時段。
 */
export function receiverDropIncompleteReasons(st: NasStatusResponse, fromMs: number, toMs: number): string[] {
  const out: string[] = [];
  if (!st.redisAvailable) return out;
  for (const h of st.hosts) {
    if (h.dropped <= 0 || !h.lastDroppedAt) continue;
    const dropMs = Date.parse(h.lastDroppedAt);
    if (!Number.isFinite(dropMs)) continue;
    if (dropMs >= fromMs && dropMs <= toMs) {
      const hhmm = taipeiHHmm(dropMs);
      // 只有累計數與最後丟棄時間,無法還原丟棄發生的時段;寫白話,不寫看似精確的 HH:mm–HH:mm
      out.push(`接收端最後一次丟棄在 ${hhmm}（台北時間；主機 ${h.host} 累計丟棄 ${h.dropped} 筆，無法精確對應時段）`);
    }
  }
  return out;
}

function parseTimeRange(fromStr: string | undefined, toStr: string | undefined, nowMs: number, defaultHours: number, maxDays: number): { fromMs: number; toMs: number } {
  const toMs = toStr ? Date.parse(toStr) : nowMs;
  if (Number.isNaN(toMs)) throw badParam('to', '結束時間格式不正確');
  const fromMs = fromStr ? Date.parse(fromStr) : toMs - defaultHours * HOUR_MS;
  if (Number.isNaN(fromMs)) throw badParam('from', '開始時間格式不正確');
  if (toMs <= fromMs) throw badParam('to', '結束時間必須晚於開始時間');
  if (toMs - fromMs > maxDays * DAY_MS) throw badParam('from', `查詢期間最長 ${maxDays} 天`);
  return { fromMs, toMs };
}

function nasMetricOf(m: NasHeatMetric, r: NasHeatRow): number {
  switch (m) {
    case 'auth':
      return r.failLogins + r.autoblocks + r.adminLogins;
    case 'file':
      return r.fileTotal;
    case 'config':
      return r.configChanges;
    case 'backup':
      return r.backupIssues;
    case 'delete':
      return r.fileDelete;
    case 'rename':
      return r.fileRename;
    case 'all':
    default:
      return r.totalEvents + r.fileTotal;
  }
}

/** 熱力圖格子提示(只含計數,不含帳號與 IP,符合 NQ8 viewer 權限邊界) */
function nasTipOf(r: NasHeatRow | null) {
  return {
    totalEvents: r?.totalEvents ?? 0,
    failLogins: r?.failLogins ?? 0,
    autoblocks: r?.autoblocks ?? 0,
    adminLogins: r?.adminLogins ?? 0,
    configChanges: r?.configChanges ?? 0,
    backupIssues: r?.backupIssues ?? 0,
    fileTotal: r?.fileTotal ?? 0,
    fileDelete: r?.fileDelete ?? 0,
    fileRename: r?.fileRename ?? 0,
    fileWrite: r?.fileWrite ?? 0,
    fileRead: r?.fileRead ?? 0,
  };
}

function buildNasHeatCells(cellsMs: number[], metric: NasHeatMetric, rows: NasHeatRow[], since: number | null) {
  const byT = new Map(rows.map((r) => [r.t, r]));
  const raw = cellsMs.map((t) => {
    const r = byT.get(t) ?? null;
    return { t, r, v: r ? nasMetricOf(metric, r) : since !== null && t >= since ? 0 : null };
  });
  const thresholds = quantileThresholds(raw.map((x) => x.v ?? 0));
  return {
    cells: raw.map(({ t, r, v }) => ({
      t: isoTaipei(t),
      v,
      level: v === null ? 0 : quantileLevel(v, thresholds),
      tip: nasTipOf(r),
    })),
    levels: { method: 'quantile' as const, thresholds },
  };
}

function weekKeyOf(t: number): string {
  const d = new Date(t + OFFSET_MS);
  return `${(d.getUTCDay() + 6) % 7}:${d.getUTCHours()}`;
}

function buildNasWeekMatrix(rows: NasHeatRow[], metric: NasHeatMetric, fromMs: number, toMs: number, since: number | null, nowMs: number) {
  const m = new Map<string, { v: number | null; n: number }>();
  for (let t = fromMs; t < toMs && t <= nowMs; t += HOUR_MS) {
    const k = weekKeyOf(t);
    const cur = m.get(k) ?? { v: null, n: 0 };
    if (since !== null && t >= since) {
      cur.v = cur.v ?? 0;
      cur.n++;
    }
    m.set(k, cur);
  }
  for (const r of rows) {
    const cur = m.get(weekKeyOf(r.t));
    if (cur) cur.v = (cur.v ?? 0) + nasMetricOf(metric, r);
  }
  const thresholds = quantileThresholds([...m.values()].map((x) => x.v ?? 0));
  const cells: { dow: number; hour: number; v: number | null; level: number; hours: number }[] = [];
  for (let dow = 0; dow < 7; dow++) {
    for (let hour = 0; hour < 24; hour++) {
      const c = m.get(`${dow}:${hour}`);
      cells.push({ dow, hour, v: c?.v ?? null, level: c?.v ? quantileLevel(c.v, thresholds) : 0, hours: c?.n ?? 0 });
    }
  }
  return { cells, levels: { method: 'quantile' as const, thresholds } };
}

function formatEventItem(r: NasEventRecord) {
  return {
    time: isoTaipei(r.eventTime),
    receivedAt: new Date(r.receivedAt).toISOString(),
    host: r.host,
    app: r.app,
    severity: r.severity,
    category: r.category,
    action: r.action,
    protocol: r.protocol,
    eventId: r.eventId,
    seqId: r.seqId,
    account: r.account,
    accountType: r.accountType,
    isAdmin: r.isAdmin,
    srcIp: r.srcIp,
    target: r.target,
    result: r.result,
    message: r.message,
    // NS-10 關聯欄位預留(NS-8 不填值)
    dataComplete: true,
    incompleteReasons: [] as string[],
  };
}

function formatFileOpItem(r: NasFileOpRecord) {
  return {
    time: isoTaipei(r.eventTime),
    receivedAt: new Date(r.receivedAt).toISOString(),
    host: r.host,
    protocol: r.protocol,
    action: r.action,
    account: r.account,
    accountType: r.accountType,
    srcIp: r.srcIp,
    share: r.share,
    path: r.path,
    pathTo: r.pathTo,
    ext: r.ext,
    extTo: r.extTo,
    isDir: r.isDir,
    fileSizeBytes: r.fileSizeBytes,
    seqId: r.seqId,
    sensitive: r.sensitive,
    // NS-10 關聯欄位預留(NS-8 不填值)
    dataComplete: true,
    incompleteReasons: [] as string[],
  };
}

function eventsToCsv(rows: readonly NasEventRecord[]): string {
  const header = ['時間', '主機', '分類', '動作', '協定', '事件ID', '帳號', '帳號類型', '管理員', '來源IP', '對象', '結果', '訊息'];
  const body = rows.map((r) => [
    isoTaipei(r.eventTime),
    r.host,
    r.category,
    r.action,
    r.protocol,
    r.eventId,
    r.account,
    r.accountType,
    r.isAdmin ? '1' : '0',
    r.srcIp,
    r.target,
    r.result,
    r.message,
  ]);
  return toCsv(header, body);
}

function fileOpsToCsv(rows: readonly NasFileOpRecord[]): string {
  const header = ['時間', '主機', '協定', '動作', '帳號', '帳號類型', '來源IP', '共用資料夾', '路徑', '目的路徑', '副檔名', '新副檔名', '資料夾', '大小(Bytes)', '敏感'];
  const body = rows.map((r) => [
    isoTaipei(r.eventTime),
    r.host,
    r.protocol,
    r.action,
    r.account,
    r.accountType,
    r.srcIp,
    r.share,
    r.path,
    r.pathTo,
    r.ext,
    r.extTo,
    r.isDir ? '1' : '0',
    r.fileSizeBytes,
    r.sensitive ? '1' : '0',
  ]);
  return toCsv(header, body);
}

export function createNasService(deps: NasServiceDeps) {
  const now = deps.now ?? Date.now;
  const findingsTimeoutMs = deps.findingsTimeoutMs ?? NAS_FINDINGS_TIMEOUT_MS;
  const exportSyncMs = deps.exportSyncMs ?? NAS_EXPORT_SYNC_MS;
  const exportSyncMaxRows = deps.exportSyncMaxRows ?? NAS_EXPORT_SYNC_MAX_ROWS;

  const findingsCache = new Map<string, NasFindingsCacheEntry>();
  /** M1: 同時間長度(分鐘) + 同設定版本的最近一次成功結果，供不同分鐘逾時時回退 stale */
  const latestFindingsBySpan = new Map<string, NasFindingsCacheEntry>();
  const exportJobs = new JobRunner(
    { maxActivePerOwner: 2, maxActive: 6, concurrency: 2, retainMs: 30 * 60_000, maxRetained: 40, maxRetainedPerOwner: 5, now },
    (kind, err) => deps.log.warn({ err, kind }, 'NAS 匯出工作發生非預期錯誤'),
  );

  const requireReader = () => {
    if (!deps.reader) throw chUnavailable();
    return deps.reader;
  };

  const viaCh = async <T>(run: () => Promise<T>, label: string): Promise<T> => {
    try {
      return await run();
    } catch (err) {
      if (err instanceof AppError) throw err;
      if (err instanceof ClickHouseError) {
        deps.log.warn({ code: err.code, status: err.status }, `ClickHouse NAS ${label}查詢失敗`);
        throw chUnavailable({ code: err.code, status: err.status });
      }
      if ((err as Error)?.name === 'AbortError' || (err as Error)?.name === 'TimeoutError') {
        deps.log.warn({ err: (err as Error).message }, `ClickHouse NAS ${label}查詢逾時`);
        throw chUnavailable();
      }
      throw err;
    }
  };

  function invalidateFindingsCache() {
    findingsCache.clear();
    latestFindingsBySpan.clear();
  }

  async function status(): Promise<NasStatusResponse> {
    const t = now();
    const settingsView = deps.settings.get();
    const cfg = settingsView.config;
    const maintenanceActive = isMaintenanceActive(cfg.maintenanceUntil, t);
    const silentThresholdMin = cfg.thresholds['NB-7'] ?? 15;

    const emptyIngest: NasStatusResponse['ingest'] = {
      state: 'unknown',
      lagAlert: false,
      maxOldestAgeMs: 0,
      failing: 0,
      insertFailures: 0,
      lastInsertAt: null,
      aliveAt: null,
      heartbeatUpdatedAt: null,
      streams: {
        events: { pending: 0, oldestAgeMs: 0, inserted: 0, parseErrors: 0, gapCount: 0, lagMs: null },
        files: { pending: 0, oldestAgeMs: 0, inserted: 0, readStageInserted: 0, parseErrors: 0, gapCount: 0, lagMs: null },
      },
      recentGaps: [],
      archive: { enabled: false, state: null, lastRunAt: null, lastOkDay: null, nasPending: 0, lastError: null },
    };

    if (!deps.status) {
      return {
        generatedAt: new Date(t).toISOString(),
        redisAvailable: false,
        notice: 'Redis 未設定，無法讀取即時接收狀態',
        maintenance: { active: maintenanceActive, until: cfg.maintenanceUntil },
        hosts: [],
        globalDropped: { unallowedHost: 0, malformed: 0, connLimit: 0, tlsError: 0, rateLimited: 0, redisError: 0, activeConnections: 0, lastDroppedAt: null },
        mirror: { configured: false, sent: 0, failed: 0, dropped: 0, retried: 0, queuedItems: 0, queuedBytes: 0, updatedAt: null },
        ingest: emptyIngest,
      };
    }

    try {
      const snap = await deps.status.readStatus();
      const hosts = snap.hosts.map(({ host, fields }) => {
        const lastAt = strOrNull(fields.lastReceivedAt);
        const lastMs = lastAt ? Date.parse(lastAt) : NaN;
        const silentMinutes = Number.isFinite(lastMs) ? Math.max(0, Math.floor((t - lastMs) / 60_000)) : null;
        const pausedMs = num(fields.pausedMs);
        const pausedSeconds = pausedMs > 0 ? Math.round((pausedMs / 1000) * 10) / 10 : num(fields.pausedSeconds);
        return {
          host,
          lastReceivedAt: lastAt,
          silentMinutes,
          silentAlert: !maintenanceActive && silentMinutes !== null && silentMinutes >= silentThresholdMin,
          received: num(fields.received),
          receivedEvents: num(fields.receivedEvents),
          receivedFiles: num(fields.receivedFiles),
          truncated: num(fields.truncated),
          dropped: num(fields.dropped),
          rateLimited: num(fields.rateLimited),
          droppedBackpressureTimeout: num(fields.droppedBackpressureTimeout),
          redisErrors: num(fields.redisErrors),
          connections: num(fields.connections),
          lastDroppedAt: strOrNull(fields.lastDroppedAt),
          paused: fields.paused === '1',
          pausedSeconds,
        };
      });

      const d = snap.dropped;
      const m = snap.mirror;
      const hb = snap.ingestHeartbeat;
      const recentGaps: NasStatusResponse['ingest']['recentGaps'] = [];
      for (const raw of snap.ingestGaps) {
        try {
          const g = JSON.parse(raw) as Record<string, unknown>;
          if (g.type !== 'nas_events' && g.type !== 'nas_files') continue;
          recentGaps.push({
            type: String(g.type),
            kind: String(g.kind ?? ''),
            from: String(g.from ?? ''),
            to: String(g.to ?? ''),
            missed: optNum(g.missed),
            detectedAt: String(g.detectedAt ?? ''),
          });
          if (recentGaps.length >= 20) break;
        } catch {
          // 忽略壞 JSON
        }
      }

      return {
        generatedAt: new Date(t).toISOString(),
        redisAvailable: true,
        maintenance: { active: maintenanceActive, until: cfg.maintenanceUntil },
        hosts,
        globalDropped: {
          unallowedHost: num(d.unallowedHost),
          malformed: num(d.malformed),
          connLimit: num(d.connLimit),
          tlsError: num(d.tlsError),
          rateLimited: num(d.rateLimited),
          redisError: num(d.redisError),
          activeConnections: num(d.activeConnections),
          lastDroppedAt: strOrNull(d.lastDroppedAt),
        },
        mirror: {
          configured: Object.keys(m).length > 0,
          sent: num(m.sent),
          failed: num(m.failed),
          dropped: num(m.dropped),
          retried: num(m.retried),
          queuedItems: num(m.queuedItems),
          queuedBytes: num(m.queuedBytes),
          updatedAt: strOrNull(m.updatedAt),
        },
        ingest: {
          state: strOrNull(hb.nasState) ?? 'unknown',
          lagAlert: hb.nasLagAlert === '1',
          maxOldestAgeMs: num(hb.nasMaxOldestAgeMs),
          failing: num(hb.nasFailing),
          insertFailures: num(hb.nasInsertFailures),
          lastInsertAt: strOrNull(hb.nasLastInsertAt),
          aliveAt: strOrNull(hb.nasAliveAt),
          heartbeatUpdatedAt: strOrNull(hb.updatedAt),
          streams: {
            events: {
              pending: num(hb['pending:nas_events']),
              oldestAgeMs: num(hb['oldestAgeMs:nas_events']),
              inserted: num(hb['inserted:nas_events']),
              parseErrors: num(hb['parseErrors:nas_events']),
              gapCount: num(hb['gapCount:nas_events']),
              lagMs: optNum(hb['lagMs:nas_events']),
            },
            files: {
              pending: num(hb['pending:nas_files']),
              oldestAgeMs: num(hb['oldestAgeMs:nas_files']),
              inserted: num(hb['inserted:nas_files']),
              readStageInserted: num(hb['readStageInserted:nas_files']),
              parseErrors: num(hb['parseErrors:nas_files']),
              gapCount: num(hb['gapCount:nas_files']),
              lagMs: optNum(hb['lagMs:nas_files']),
            },
          },
          recentGaps,
          archive: {
            enabled: hb.nasArchiveEnabled === '1',
            state: strOrNull(hb.nasArchiveState),
            lastRunAt: strOrNull(hb.nasArchiveLastRunAt),
            lastOkDay: strOrNull(hb.nasArchiveLastOkDay),
            nasPending: num(hb.nasArchiveNasPending),
            lastError: strOrNull(hb.nasArchiveLastError),
          },
        },
      };
    } catch (err) {
      deps.log.warn({ err: (err as Error)?.message ?? err }, 'Redis NAS 接收狀態讀取失敗');
      return {
        generatedAt: new Date(t).toISOString(),
        redisAvailable: false,
        notice: 'Redis 連線失敗，無法讀取即時接收狀態',
        maintenance: { active: maintenanceActive, until: cfg.maintenanceUntil },
        hosts: [],
        globalDropped: { unallowedHost: 0, malformed: 0, connLimit: 0, tlsError: 0, rateLimited: 0, redisError: 0, activeConnections: 0, lastDroppedAt: null },
        mirror: { configured: false, sent: 0, failed: 0, dropped: 0, retried: 0, queuedItems: 0, queuedBytes: 0, updatedAt: null },
        ingest: emptyIngest,
      };
    }
  }

  /** 核心規則計算(具逾時保護與近期快取回退,D6) */
  async function computeFindings(fromMs: number, toMs: number): Promise<{
    findings: NasFinding[];
    stale: boolean;
    dataComplete: boolean;
    incompleteReasons: string[];
    notes: string[];
    computedAt: number;
  }> {
    const t = now();
    const r = requireReader();
    const settingsView = deps.settings.get();
    const cfg = settingsView.config;
    const cacheKey = `${Math.floor(fromMs / 60_000)}:${Math.floor(toMs / 60_000)}:v${settingsView.version}`;
    const spanKey = `${Math.max(1, Math.round((toMs - fromMs) / 60_000))}:v${settingsView.version}`;
    const cached = findingsCache.get(cacheKey);
    if (cached && t - cached.computedAt < FINDINGS_FRESH_MS) {
      return {
        findings: cached.findings,
        stale: false,
        dataComplete: cached.dataComplete,
        incompleteReasons: cached.incompleteReasons,
        notes: cached.notes,
        computedAt: cached.computedAt,
      };
    }

    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(new Error('NAS_FINDINGS_TIMEOUT')), findingsTimeoutMs);

    try {
      // M2: 互相獨立的規則輸入與 Redis 主機狀態改以 Promise.all 平行查詢
      // 建立 log 量大(一天可達數百萬筆):NF-4 / NF-8 只取 SQL 預先篩選的候選明細,NF-9 只取 SQL 彙總計數
      const createFilter = {
        riskExts: [...cfg.dangerousExtensions, ...cfg.hashLeakExtensions, ...cfg.countOnlyExtensions],
        packageDirMarkers: cfg.packageDirMarkers,
        excludeJsInPackageDir:
          cfg.dangerousExtensions.includes('js') && !cfg.hashLeakExtensions.includes('js') && !cfg.countOnlyExtensions.includes('js'),
        ransomNotePatterns: cfg.ransomNotePatterns,
      };
      const [authRes, configRes, file5mRes, sensRes, createRes, codeRes, heat5m, st] = await Promise.all([
        r.ruleAuthEvents(fromMs, toMs, ctrl.signal),
        r.ruleConfigEvents(fromMs, toMs, ctrl.signal),
        r.ruleFile5m(fromMs, toMs, ctrl.signal),
        cfg.sensitiveShares.length > 0
          ? r.ruleSensitiveFileHours(fromMs, toMs, ctrl.signal)
          : Promise.resolve({ rows: [] as { hour: number; account: string; shares: string[] }[], truncated: false }),
        r.ruleCreateFileOps
          ? r.ruleCreateFileOps(fromMs, toMs, createFilter, ctrl.signal)
          : Promise.resolve({ rows: [], truncated: false }),
        cfg.codeBurstEnabled && r.ruleCreateCodeBuckets
          ? r.ruleCreateCodeBuckets(fromMs, toMs, { codeExts: cfg.codeFileExtensions, packageDirMarkers: cfg.packageDirMarkers }, ctrl.signal)
          : Promise.resolve(null),
        r.heatRows('5m', fromMs, toMs, ctrl.signal),
        status(),
      ]);

      const authEvents = authRes.rows;
      const configEvents = configRes.rows;
      const file5m = file5mRes.rows;
      const sensitiveFileHours = sensRes.rows;
      const createFileOps = createRes.rows;
      const createCodeBuckets = codeRes?.rows;

      // B1 / NQ17: 僅在 adCorrelationEnabled=true 時查詢 AD 4625/4771；關閉時不查 AD 且不將整體 dataComplete 設為 false
      let adFailEvents: NasRuleAdFailEvent[] | null = [];
      let adIncompleteReason: string | undefined;
      let adTruncated = false;
      if (cfg.adCorrelationEnabled) {
        const nasActiveIps = new Set<string>();
        for (const ev of authEvents) {
          if ((ev.action === 'share_access' || ev.eventId === '0x0004') && ev.srcIp) nasActiveIps.add(ev.srcIp);
        }
        for (const f of file5m) {
          if (f.srcIp) nasActiveIps.add(f.srcIp);
        }
        if (nasActiveIps.size > 0) {
          const skewMs = cfg.clockSkewSec * 1000;
          try {
            const adRes = await r.ruleAdFailEvents(fromMs - skewMs, toMs + skewMs, [...nasActiveIps], ctrl.signal);
            adFailEvents = adRes.rows;
            adTruncated = adRes.truncated;
          } catch (adErr) {
            // 若整體逾時中斷則往外拋;否則降級標示「SMB 失敗資料不完整」
            if (ctrl.signal.aborted) throw adErr;
            deps.log.warn({ err: (adErr as Error)?.message ?? adErr }, 'NQ17 AD 4625/4771 查詢失敗，降級標示 SMB 失敗資料不完整');
            adFailEvents = null;
            adIncompleteReason = 'SMB 失敗資料不完整(AD 4625/4771 查詢失敗)';
          }
        }
      }

      // NB-7: 主機最後收到時間(來自 Redis status)
      const hostLastReceived: { host: string; lastReceivedAtMs: number | null }[] = st.hosts.map((h) => ({
        host: h.host,
        lastReceivedAtMs: h.lastReceivedAt ? Date.parse(h.lastReceivedAt) : null,
      }));

      const evalOut = evaluateNasRules({
        fromMs,
        toMs,
        nowMs: t,
        config: cfg,
        authEvents,
        configEvents,
        file5m,
        sensitiveFileHours,
        createFileOps,
        createCodeBuckets,
        heat5m,
        adFailEvents,
        adIncompleteReason,
        hostLastReceived,
      });

      // B2: 任一規則輸入查詢超過上限即標 dataComplete = false 並列出被截斷的資料集（較早時段截斷）
      const truncatedReasons: string[] = [];
      if (authRes.truncated) truncatedReasons.push('規則輸入超過上限，只計算部分資料（驗證事件，較早時段已截斷）');
      if (configRes.truncated) truncatedReasons.push('規則輸入超過上限，只計算部分資料（組態異動事件，較早時段已截斷）');
      if (file5mRes.truncated) truncatedReasons.push('規則輸入超過上限，只計算部分資料（5 分鐘檔案彙總，較早時段已截斷）');
      if (sensRes.truncated) truncatedReasons.push('規則輸入超過上限，只計算部分資料（敏感檔案操作小時索引，較早時段已截斷）');
      if (createRes.truncated) truncatedReasons.push('規則輸入超過上限，只計算部分資料（建立危險 / 勒索信候選檔案明細，較早時段已截斷）');
      if (codeRes?.truncated) truncatedReasons.push('規則輸入超過上限，只計算部分資料（建立程式 / 套件檔彙總，較早時段已截斷）');
      if (adTruncated) truncatedReasons.push('規則輸入超過上限，只計算部分資料（AD 4625/4771 登入失敗，較早時段已截斷）');

      const dropReasons = receiverDropIncompleteReasons(st, fromMs, toMs);
      const dataComplete = evalOut.dataComplete && truncatedReasons.length === 0 && dropReasons.length === 0;
      const incompleteReasons = [...new Set([...evalOut.incompleteReasons, ...truncatedReasons, ...dropReasons])];
      const notes = [...evalOut.notes];

      const entry: NasFindingsCacheEntry = {
        computedAt: t,
        fromMs,
        toMs,
        findings: evalOut.findings,
        dataComplete,
        incompleteReasons,
        notes,
      };
      if (findingsCache.size >= 30) findingsCache.delete(findingsCache.keys().next().value!);
      findingsCache.set(cacheKey, entry);
      if (latestFindingsBySpan.size >= 20) latestFindingsBySpan.delete(latestFindingsBySpan.keys().next().value!);
      latestFindingsBySpan.set(spanKey, entry);

      return {
        findings: evalOut.findings,
        stale: false,
        dataComplete,
        incompleteReasons,
        notes,
        computedAt: t,
      };
    } catch (err) {
      const timedOut = ctrl.signal.aborted || (err as Error)?.name === 'AbortError' || (err as Error)?.name === 'TimeoutError';
      // NS-10 §3.1: 任一平行查詢失敗時主動 abort 其餘進行中的查詢，避免多餘 ClickHouse 查詢繼續執行
      if (!ctrl.signal.aborted) ctrl.abort(err);
      // M1: 先查完全命中，再回退至「同時間長度 + 同設定版本」的最近一次結果
      const fallback = cached ?? latestFindingsBySpan.get(spanKey);
      if (timedOut && fallback && t - fallback.computedAt <= FINDINGS_STALE_MAX_MS) {
        deps.log.warn({ cacheKey, spanKey, ageMs: t - fallback.computedAt }, 'NAS 規則計算逾時，改回傳最近一次快取結果');
        return {
          findings: fallback.findings,
          stale: true,
          dataComplete: false,
          incompleteReasons: [...new Set([...fallback.incompleteReasons, '規則計算逾時，顯示最近一次快取結果'])],
          notes: fallback.notes,
          computedAt: fallback.computedAt,
        };
      }
      if (timedOut) {
        deps.log.warn({ findingsTimeoutMs }, 'NAS 規則計算逾時且無快取可用');
        throw chUnavailable({ reason: 'timeout' });
      }
      if (err instanceof ClickHouseError) {
        deps.log.warn({ code: err.code, status: err.status }, 'ClickHouse NAS 規則查詢失敗');
        throw chUnavailable({ code: err.code, status: err.status });
      }
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }

  async function overview(q: { hours?: number } = {}) {
    const t = now();
    const hours = Math.min(Math.max(1, q.hours ?? 24), NAS_FINDINGS_MAX_HOURS);
    const fromMs = t - hours * HOUR_MS;
    const r = requireReader();

    const [heatRows, earliest, categoryCounts, fileTrend1h, st] = await Promise.all([
      viaCh(() => r.heatRows('1h', fromMs, t), '總覽趨勢'),
      viaCh(() => r.heatEarliest('1h'), '總覽起點'),
      viaCh(() => r.overviewCategoryCounts(fromMs, t), '總覽分類統計'),
      r.insightFileTrend ? viaCh(() => r.insightFileTrend!('1h', fromMs, t), '總覽建立檔案趨勢') : Promise.resolve([]),
      status(),
    ]);

    const createByHour = new Map<number, number>();
    let totalFileCreate = 0;
    for (const row of fileTrend1h) {
      const c = row.create ?? 0;
      createByHour.set(row.t, c);
      totalFileCreate += c;
    }

    const kpi = {
      totalEvents: 0,
      failLogins: 0,
      autoblocks: 0,
      adminLogins: 0,
      configChanges: 0,
      backupIssues: 0,
      fileTotal: 0,
      fileDelete: 0,
      fileRename: 0,
      fileCreate: totalFileCreate,
      fileWrite: 0,
      fileRead: 0,
    };
    for (const row of heatRows) {
      kpi.totalEvents += row.totalEvents;
      kpi.failLogins += row.failLogins;
      kpi.autoblocks += row.autoblocks;
      kpi.adminLogins += row.adminLogins;
      kpi.configChanges += row.configChanges;
      kpi.backupIssues += row.backupIssues;
      kpi.fileTotal += row.fileTotal;
      kpi.fileDelete += row.fileDelete;
      kpi.fileRename += row.fileRename;
      kpi.fileWrite += row.fileWrite;
      kpi.fileRead += row.fileRead;
    }

    // 總覽 Top 10 發現:僅回傳規則與嚴重度計數,絕不含帳號 / IP / 路徑(NQ8 viewer 可讀)
    let topFindings: {
      rule: string;
      ruleId: string;
      category: NasRuleCategory;
      title: string;
      severity: NasFindingSeverity;
      count: number;
      firstAt: string;
      lastAt: string;
    }[] = [];
    let findingsComplete = true;
    let incompleteReasons: string[] = [];
    let notes: string[] = [];
    try {
      const fRes = await computeFindings(fromMs, t);
      findingsComplete = fRes.dataComplete && !fRes.stale;
      incompleteReasons = fRes.incompleteReasons;
      notes = fRes.notes;
      topFindings = fRes.findings.slice(0, 10).map((f) => ({
        rule: f.rule,
        ruleId: f.ruleId,
        category: f.category,
        title: f.title,
        severity: f.severity,
        count: f.count,
        firstAt: f.firstAt,
        lastAt: f.lastAt,
      }));
    } catch {
      findingsComplete = false;
      incompleteReasons = ['規則發現摘要暫時無法計算'];
    }

    const settingsView = deps.settings.get();
    return {
      generatedAt: new Date(t).toISOString(),
      from: isoTaipei(fromMs),
      to: isoTaipei(t),
      hours,
      kpi,
      byCategory: {
        auth: categoryCounts.auth ?? 0,
        config: categoryCounts.config ?? 0,
        backup: categoryCounts.backup ?? 0,
        system: categoryCounts.system ?? 0,
        other: categoryCounts.other ?? 0,
      },
      trend: heatRows.map((x) => ({
        t: isoTaipei(x.t),
        totalEvents: x.totalEvents,
        failLogins: x.failLogins,
        autoblocks: x.autoblocks,
        adminLogins: x.adminLogins,
        configChanges: x.configChanges,
        backupIssues: x.backupIssues,
        fileTotal: x.fileTotal,
        fileDelete: x.fileDelete,
        fileRename: x.fileRename,
        fileCreate: createByHour.get(x.t) ?? 0,
        fileWrite: x.fileWrite,
        fileRead: x.fileRead,
      })),
      topFindings,
      statusSummary: {
        redisAvailable: st.redisAvailable,
        ingestState: st.ingest.state,
        lagAlert: st.ingest.lagAlert,
        hostCount: st.hosts.length,
        silentAlert: st.hosts.some((h) => h.silentAlert),
        maintenanceActive: st.maintenance.active,
      },
      listStatus: settingsView.listStatus,
      coverage: {
        since: earliest === null ? null : isoTaipei(earliest),
        eventsRetentionDays: deps.eventsTtlDays,
        fileOpsRetentionDays: deps.fileOpsTtlDays,
      },
      dataComplete: findingsComplete,
      incompleteReasons,
      ...(notes.length ? { notes } : {}),
    };
  }

  async function heatmap(q: { granularity: NasHeatGranularity; metric?: NasHeatMetric; date?: string; weeks?: number }) {
    const metric: NasHeatMetric = q.metric ?? 'all';
    const t = now();
    const today = taipeiDayOf(t);
    const dayMs = q.date ? parseDay(q.date) : today;
    if (Number.isNaN(dayMs) || (q.date && dayText(dayMs) !== q.date)) throw badParam('date', '日期不正確');
    if (dayMs > today) throw badParam('date', '日期不可晚於今天');
    if (q.granularity === 'day' && dayMs < today - DAY_VIEW_RETENTION_DAYS * DAY_MS) {
      const earliest = dayText(today - DAY_VIEW_RETENTION_DAYS * DAY_MS);
      throw new AppError(422, 'NETOPS_HEATMAP_OUT_OF_RETENTION', `日視圖(每 5 分鐘)只保留 1 年，最早可查 ${earliest}`, { earliest });
    }
    if (dayMs < today - 5 * 365 * DAY_MS) throw badParam('date', '最早只能查 5 年內');

    const r = requireReader();
    const common = { granularity: q.granularity, metric, date: dayText(dayMs) };

    if (q.granularity === 'week') {
      const weeks = Math.min(Math.max(1, q.weeks ?? NAS_WEEK_DEFAULT), NAS_WEEK_MAX);
      const fromMs = dayMs - (weeks * 7 - 1) * DAY_MS;
      const toMs = dayMs + DAY_MS;
      const rows = await viaCh(() => r.heatRows('1h', fromMs, toMs), '週熱力圖');
      const since = await viaCh(() => r.heatEarliest('1h'), '週熱力圖起點');
      const { cells, levels } = buildNasWeekMatrix(rows, metric, fromMs, toMs, since, t);
      return {
        ...common,
        weeks,
        from: isoTaipei(fromMs),
        to: isoTaipei(toMs),
        coverage: { since: since === null ? null : isoTaipei(since) },
        levels,
        cells,
        generatedAt: new Date(t).toISOString(),
      };
    }

    const range = heatRange(q.granularity, dayMs, t);
    const rows = await viaCh(() => r.heatRows(range.grain, range.fromMs, range.toMs), '熱力圖');
    const since = await viaCh(() => r.heatEarliest(range.grain), '熱力圖起點');
    const { cells, levels } = buildNasHeatCells(range.cells, metric, rows, since);
    return {
      ...common,
      from: isoTaipei(range.fromMs),
      to: isoTaipei(range.toMs),
      bucketSeconds: range.bucketMs / 1000,
      coverage: { since: since === null ? null : isoTaipei(since) },
      levels,
      cells,
      generatedAt: new Date(t).toISOString(),
    };
  }

  async function listEvents(q: {
    from?: string;
    to?: string;
    host?: string;
    category?: string;
    action?: string;
    protocol?: string;
    account?: string;
    ip?: string;
    target?: string;
    result?: string;
    q?: string;
    page?: number;
    pageSize?: number;
  }) {
    const t = now();
    const { fromMs, toMs } = parseTimeRange(q.from, q.to, t, 24, Math.max(deps.eventsTtlDays, 90));
    const page = Math.max(1, q.page ?? 1);
    const pageSize = Math.min(Math.max(1, q.pageSize ?? 50), 100);
    const offset = (page - 1) * pageSize;
    const filter: NasEventFilter = {
      fromMs,
      toMs,
      host: q.host,
      category: q.category,
      action: q.action,
      protocol: q.protocol,
      account: q.account,
      ip: q.ip,
      target: q.target,
      result: q.result,
      q: q.q,
    };
    const r = requireReader();
    const [res, st] = await Promise.all([
      viaCh(() => r.searchEvents(filter, offset, pageSize), '事件明細'),
      status(),
    ]);
    const formatted = res.rows.map(formatEventItem);
    const enriched = deps.correlator
      ? await deps.correlator.enrichRows(formatted, deps.settings.get().config, fromMs, toMs)
      : { items: formatted, dataComplete: true, incompleteReasons: [] as string[] };
    const dropReasons = receiverDropIncompleteReasons(st, fromMs, toMs);
    return {
      items: enriched.items,
      total: res.total,
      page,
      pageSize,
      from: isoTaipei(fromMs),
      to: isoTaipei(toMs),
      retentionDays: deps.eventsTtlDays,
      dataComplete: enriched.dataComplete && dropReasons.length === 0,
      incompleteReasons: [...new Set([...enriched.incompleteReasons, ...dropReasons])],
    };
  }

  async function listFileOps(q: {
    from?: string;
    to?: string;
    host?: string;
    action?: string;
    account?: string;
    ip?: string;
    share?: string;
    sensitive?: number;
    ext?: string;
    q?: string;
    page?: number;
    pageSize?: number;
  }) {
    const t = now();
    const { fromMs, toMs } = parseTimeRange(q.from, q.to, t, 24, Math.max(deps.fileOpsTtlDays, 30));
    const page = Math.max(1, q.page ?? 1);
    const pageSize = Math.min(Math.max(1, q.pageSize ?? 50), 100);
    const offset = (page - 1) * pageSize;
    const filter: NasFileOpFilter = {
      fromMs,
      toMs,
      host: q.host,
      action: q.action,
      account: q.account,
      ip: q.ip,
      share: q.share,
      sensitive: q.sensitive === 0 || q.sensitive === 1 ? q.sensitive : undefined,
      ext: q.ext,
      q: q.q,
    };
    const r = requireReader();
    const [res, st] = await Promise.all([
      viaCh(() => r.searchFileOps(filter, offset, pageSize), '檔案操作明細'),
      status(),
    ]);
    const formatted = res.rows.map(formatFileOpItem);
    const enriched = deps.correlator
      ? await deps.correlator.enrichRows(formatted, deps.settings.get().config, fromMs, toMs)
      : { items: formatted, dataComplete: true, incompleteReasons: [] as string[] };
    const dropReasons = receiverDropIncompleteReasons(st, fromMs, toMs);
    return {
      items: enriched.items,
      total: res.total,
      page,
      pageSize,
      from: isoTaipei(fromMs),
      to: isoTaipei(toMs),
      retentionDays: deps.fileOpsTtlDays,
      dataComplete: enriched.dataComplete && dropReasons.length === 0,
      incompleteReasons: [...new Set([...enriched.incompleteReasons, ...dropReasons])],
    };
  }

  async function listFileActivities(q: {
    from?: string;
    to?: string;
    host?: string;
    account?: string;
    ip?: string;
    share?: string;
    action?: string;
    sort?: 'count' | 'uniqPaths' | 'extChanged';
    page?: number;
    pageSize?: number;
  }) {
    const t = now();
    const { fromMs, toMs } = parseTimeRange(q.from, q.to, t, 24, 90);
    const page = Math.max(1, q.page ?? 1);
    const pageSize = Math.min(Math.max(1, q.pageSize ?? 50), 100);
    const offset = (page - 1) * pageSize;
    const filter: NasFileActivityFilter = {
      fromMs,
      toMs,
      host: q.host,
      account: q.account,
      ip: q.ip,
      share: q.share,
      action: q.action,
      sort: q.sort ?? 'count',
    };
    const r = requireReader();
    const [res, st] = await Promise.all([
      viaCh(() => r.fileActivities(filter, offset, pageSize), '檔案彙總排行'),
      status(),
    ]);
    const baseItems = res.rows.map((row) => ({
      ...row,
      dataComplete: true,
      incompleteReasons: [] as string[],
    }));
    const enriched = deps.correlator
      ? await deps.correlator.enrichRows(baseItems, deps.settings.get().config, fromMs, toMs)
      : { items: baseItems, dataComplete: true, incompleteReasons: [] as string[] };
    const dropReasons = receiverDropIncompleteReasons(st, fromMs, toMs);
    return {
      items: enriched.items,
      total: res.total,
      page,
      pageSize,
      from: isoTaipei(fromMs),
      to: isoTaipei(toMs),
      dataComplete: enriched.dataComplete && dropReasons.length === 0,
      incompleteReasons: [...new Set([...enriched.incompleteReasons, ...dropReasons])],
    };
  }

  /**
   * CSV 匯出(D6):小量且在 syncMs 內完成直接回 200 CSV;超過筆數門檻或逾時自動轉背景工作(回 202,僅建立者可查)。
   */
  async function exportEvents(
    owner: string,
    q: {
      dataset?: 'events' | 'file-ops';
      from?: string;
      to?: string;
      host?: string;
      category?: string;
      action?: string;
      protocol?: string;
      account?: string;
      ip?: string;
      target?: string;
      result?: string;
      share?: string;
      sensitive?: number;
      ext?: string;
      q?: string;
    },
    waitMs = exportSyncMs,
  ): Promise<{ status: 200; result: NasExportJobResult } | { status: 202; job: JobView<NasExportJobResult> }> {
    const t = now();
    const dataset = q.dataset ?? 'events';
    const maxDays = dataset === 'file-ops' ? Math.max(deps.fileOpsTtlDays, 30) : Math.max(deps.eventsTtlDays, 90);
    const { fromMs, toMs } = parseTimeRange(q.from, q.to, t, 24, maxDays);
    const r = requireReader();
    const dayTag = dayText(t);

    // 先快速查總筆數:超過硬上限回 422,超過同步門檻直接轉背景工作(D6)
    let totalCount = 0;
    if (dataset === 'events') {
      totalCount = (
        await viaCh(
          () =>
            r.searchEvents(
              {
                fromMs,
                toMs,
                host: q.host,
                category: q.category,
                action: q.action,
                protocol: q.protocol,
                account: q.account,
                ip: q.ip,
                target: q.target,
                result: q.result,
                q: q.q,
              },
              0,
              0,
            ),
          '匯出筆數檢查',
        )
      ).total;
    } else {
      totalCount = (
        await viaCh(
          () =>
            r.searchFileOps(
              {
                fromMs,
                toMs,
                host: q.host,
                action: q.action,
                account: q.account,
                ip: q.ip,
                share: q.share,
                sensitive: q.sensitive === 0 || q.sensitive === 1 ? q.sensitive : undefined,
                ext: q.ext,
                q: q.q,
              },
              0,
              0,
            ),
          '匯出筆數檢查',
        )
      ).total;
    }

    if (totalCount > NAS_EXPORT_MAX_ROWS) {
      throw new AppError(422, 'NETOPS_EXPORT_TOO_LARGE', `符合條件共 ${totalCount} 筆，超過匯出上限 ${NAS_EXPORT_MAX_ROWS} 筆，請縮小查詢條件`, {
        total: totalCount,
        maxRows: NAS_EXPORT_MAX_ROWS,
      });
    }

    const jobState: { hasErr: boolean; err: unknown } = { hasErr: false, err: null };
    let finish!: () => void;
    const done = new Promise<void>((resolve) => {
      finish = resolve;
    });

    const job = exportJobs.submit<NasExportJobResult>(
      NAS_EXPORT_KIND,
      owner,
      async ({ signal }) => {
        try {
          if (dataset === 'events') {
            const res = await viaCh(
              () =>
                r.exportEvents(
                  {
                    fromMs,
                    toMs,
                    host: q.host,
                    category: q.category,
                    action: q.action,
                    protocol: q.protocol,
                    account: q.account,
                    ip: q.ip,
                    target: q.target,
                    result: q.result,
                    q: q.q,
                  },
                  NAS_EXPORT_MAX_ROWS,
                  signal,
                ),
              '事件匯出',
            );
            if (res.more) {
              throw new AppError(422, 'NETOPS_EXPORT_TOO_LARGE', `超過匯出上限 ${NAS_EXPORT_MAX_ROWS} 筆，請縮小查詢條件`, {
                maxRows: NAS_EXPORT_MAX_ROWS,
              });
            }
            return {
              csv: eventsToCsv(res.rows),
              filename: `nas-events-${dayTag}.csv`,
              rowCount: res.rows.length,
              dataset,
            };
          } else {
            const res = await viaCh(
              () =>
                r.exportFileOps(
                  {
                    fromMs,
                    toMs,
                    host: q.host,
                    action: q.action,
                    account: q.account,
                    ip: q.ip,
                    share: q.share,
                    sensitive: q.sensitive === 0 || q.sensitive === 1 ? q.sensitive : undefined,
                    ext: q.ext,
                    q: q.q,
                  },
                  NAS_EXPORT_MAX_ROWS,
                  signal,
                ),
              '檔案操作匯出',
            );
            if (res.more) {
              throw new AppError(422, 'NETOPS_EXPORT_TOO_LARGE', `超過匯出上限 ${NAS_EXPORT_MAX_ROWS} 筆，請縮小查詢條件`, {
                maxRows: NAS_EXPORT_MAX_ROWS,
              });
            }
            return {
              csv: fileOpsToCsv(res.rows),
              filename: `nas-file-ops-${dayTag}.csv`,
              rowCount: res.rows.length,
              dataset,
            };
          }
        } catch (err) {
          jobState.hasErr = true;
          jobState.err = err;
          throw err;
        } finally {
          finish();
        }
      },
      { timeoutMs: 60_000 },
    );

    // 超過同步筆數門檻直接回 202 工作模式(D6)
    if (totalCount > exportSyncMaxRows) {
      return { status: 202, job: exportJobs.get<NasExportJobResult>(job.id, owner, NAS_EXPORT_KIND) };
    }

    const deadline = Date.now() + waitMs;
    for (;;) {
      const view = exportJobs.get<NasExportJobResult>(job.id, owner, NAS_EXPORT_KIND);
      const left = deadline - Date.now();
      if (view.status === 'done' || view.status === 'failed' || view.status === 'cancelled' || left <= 0) break;
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([done, new Promise<void>((res) => (timer = setTimeout(res, Math.min(left, 200))))]);
      clearTimeout(timer);
    }

    const view = exportJobs.get<NasExportJobResult>(job.id, owner, NAS_EXPORT_KIND);
    if (view.status === 'done' && view.result) return { status: 200, result: view.result };
    if (view.status === 'failed' && jobState.hasErr) throw jobState.err;
    return { status: 202, job: view };
  }

  function exportJob(id: string, owner: string) {
    return exportJobs.get<NasExportJobResult>(id, owner, NAS_EXPORT_KIND);
  }

  function cancelExportJob(id: string, owner: string) {
    try {
      exportJobs.cancel(id, owner, NAS_EXPORT_KIND, { discard: true });
    } catch (err) {
      if (!(err instanceof AppError) || err.code !== 'NETOPS_JOB_NOT_FOUND') throw err;
    }
  }

  async function listFindings(q: {
    hours?: number;
    from?: string;
    to?: string;
    severity?: NasFindingSeverity;
    category?: NasRuleCategory;
    rule?: string;
    includeInfo?: boolean;
  }) {
    const t = now();
    const { fromMs, toMs } =
      q.from || q.to
        ? parseTimeRange(q.from, q.to, t, NAS_FINDINGS_DEFAULT_HOURS, 7)
        : { fromMs: t - Math.min(Math.max(1, q.hours ?? NAS_FINDINGS_DEFAULT_HOURS), NAS_FINDINGS_MAX_HOURS) * HOUR_MS, toMs: t };

    const settingsView = deps.settings.get();
    const ruleCatalog = buildRuleCatalog(settingsView.config);
    const res = await computeFindings(fromMs, toMs);

    // D50 ①: 快取中不含姓名與關聯；每次回應前即時關聯並重算嚴重度統計
    const corrOut = deps.correlator
      ? await deps.correlator.enrichFindings(res.findings, settingsView.config, fromMs, toMs)
      : { items: res.findings, dataComplete: true, incompleteReasons: [] as string[], notes: [] as string[] };

    let items = corrOut.items;
    if (q.includeInfo === false) items = items.filter((x) => x.severity !== 'info');
    if (q.severity) items = items.filter((x) => x.severity === q.severity);
    if (q.category) items = items.filter((x) => x.category === q.category);
    if (q.rule?.trim()) {
      const target = q.rule.trim().toUpperCase();
      items = items.filter((x) => x.rule.toUpperCase() === target || x.ruleId.toUpperCase() === target);
    }

    const bySeverity: Record<NasFindingSeverity, number> = { critical: 0, high: 0, medium: 0, low: 0, info: 0 };
    for (const f of items) bySeverity[f.severity]++;

    const mergedIncomplete = [...new Set([...res.incompleteReasons, ...corrOut.incompleteReasons])];
    const mergedNotes = [...new Set([...res.notes, ...corrOut.notes])];
    const mergedComplete = res.dataComplete && corrOut.dataComplete;

    return {
      generatedAt: new Date(res.computedAt).toISOString(),
      from: isoTaipei(fromMs),
      to: isoTaipei(toMs),
      stale: res.stale,
      dataComplete: mergedComplete,
      incompleteReasons: mergedIncomplete,
      ...(mergedNotes.length ? { notes: mergedNotes } : {}),
      summary: { total: items.length, bySeverity },
      listStatus: settingsView.listStatus,
      rules: ruleCatalog,
      items,
    };
  }

  async function getFinding(key: string, q: { hours?: number; from?: string; to?: string } = {}) {
    const t = now();
    const { fromMs, toMs } =
      q.from || q.to
        ? parseTimeRange(q.from, q.to, t, NAS_FINDINGS_DEFAULT_HOURS, 7)
        : { fromMs: t - Math.min(Math.max(1, q.hours ?? NAS_FINDINGS_DEFAULT_HOURS), NAS_FINDINGS_MAX_HOURS) * HOUR_MS, toMs: t };

    const res = await computeFindings(fromMs, toMs);
    const rawFinding = res.findings.find((f) => f.key === key);
    if (!rawFinding) {
      throw new AppError(404, 'NETOPS_NAS_FINDING_NOT_FOUND', `找不到發現（時間窗可能已變動，請重新整理清單）：${key}`);
    }
    const cfg = deps.settings.get().config;
    const corrOut = deps.correlator
      ? await deps.correlator.enrichFindings([rawFinding], cfg, fromMs, toMs)
      : { items: [rawFinding], dataComplete: true, incompleteReasons: [] as string[], notes: [] as string[] };
    const finding = corrOut.items[0] ?? rawFinding;

    const r = requireReader();
    const evFrom = Math.max(fromMs, Date.parse(finding.firstAt) - 5 * 60_000);
    const evTo = Math.min(toMs, Date.parse(finding.lastAt) + 5 * 60_000);

    // N2: 證據查詢改帳號完全比對（不動既有事件查詢頁的子字串行為）；多 IP 時不以單一 srcIp 過濾以免遺漏證據
    const summaryIps = Array.isArray(finding.evidenceSummary.ips) ? finding.evidenceSummary.ips : [];
    const distinctIps = typeof finding.evidenceSummary.distinctIps === 'number' ? finding.evidenceSummary.distinctIps : summaryIps.length;
    const hasMultipleIps = distinctIps > 1 || summaryIps.length > 1;
    const ipFilter = hasMultipleIps ? undefined : finding.srcIp || undefined;

    let events: ReturnType<typeof formatEventItem>[] = [];
    let fileOps: ReturnType<typeof formatFileOpItem>[] = [];
    let activities: Awaited<ReturnType<NasChReader['fileActivities']>>['rows'] = [];

    if (finding.category === 'file') {
      const createOnlyAction =
        finding.rule === 'NF-3' || finding.rule === 'NF-4' || finding.rule === 'NF-8' || finding.rule === 'NF-9'
          ? 'create'
          : undefined;
      const [actRes, opsRes] = await Promise.all([
        viaCh(
          () =>
            r.fileActivities(
              {
                fromMs: evFrom,
                toMs: evTo,
                action: createOnlyAction,
                account: finding.account,
                accountExact: Boolean(finding.account),
                ip: ipFilter,
                ipExact: Boolean(ipFilter),
                host: finding.host || undefined,
              },
              0,
              50,
            ),
          '發現彙總證據',
        ),
        viaCh(
          () =>
            r.searchFileOps(
              {
                fromMs: evFrom,
                toMs: evTo,
                action: createOnlyAction,
                account: finding.account,
                accountExact: Boolean(finding.account),
                ip: ipFilter,
                ipExact: Boolean(ipFilter),
                host: finding.host || undefined,
              },
              0,
              100,
            ),
          '發現檔案證據',
        ),
      ]);
      activities = actRes.rows;
      fileOps = opsRes.rows.map(formatFileOpItem);
    } else {
      const evRes = await viaCh(
        () =>
          r.searchEvents(
            {
              fromMs: evFrom,
              toMs: evTo,
              category: finding.category === 'backup' ? undefined : finding.category,
              account: finding.account,
              accountExact: Boolean(finding.account),
              ip: ipFilter,
              ipExact: Boolean(ipFilter),
              host: finding.host && finding.host !== 'AD' && finding.host !== 'AD(NQ17)' ? finding.host : undefined,
            },
            0,
            100,
          ),
        '發現事件證據',
      );
      events = evRes.rows.map(formatEventItem);
    }

    const mergedIncomplete = [...new Set([...finding.incompleteReasons, ...res.incompleteReasons, ...corrOut.incompleteReasons])];
    const mergedNotes = [...new Set([...(finding.notes ?? []), ...res.notes, ...corrOut.notes])];
    return {
      finding,
      evidence: { events, fileOps, activities },
      dataComplete: finding.dataComplete && res.dataComplete && corrOut.dataComplete,
      incompleteReasons: mergedIncomplete,
      ...(mergedNotes.length ? { notes: mergedNotes } : {}),
    };
  }

  /**
   * NS-INSIGHT 群暉 NAS 分析儀表板唯讀彙總 API(GET /v1/nas/insight):
   *   - 四個頁籤區塊(files / ransomware / access / quality),支援 tab 指定單塊或 all
   *   - 單支查詢受 findingsTimeoutMs(8s < 10s D6)保護;任一區塊或外部對照失敗時僅該區塊標示 dataComplete=false
   *   - 部門、姓名與端點對照皆於回應當下即時解析(D50 ① 不快取);AD 目錄失敗時標示 unavailable 絕不補 0
   *   - 超過資料保留起點時標示 coverage.outOfRetention=true 與 earliest,絕不補 0
   */
  async function insight(q: { hours?: number; from?: string; to?: string; tab?: NasInsightTab } = {}) {
    const t = now();
    const { fromMs, toMs } =
      q.from || q.to
        ? parseTimeRange(q.from, q.to, t, NAS_FINDINGS_DEFAULT_HOURS, NAS_INSIGHT_MAX_DAYS)
        : { fromMs: t - Math.min(Math.max(1, q.hours ?? NAS_FINDINGS_DEFAULT_HOURS), NAS_FINDINGS_MAX_HOURS) * HOUR_MS, toMs: t };

    const tab: NasInsightTab = q.tab && NAS_INSIGHT_TABS.includes(q.tab) ? q.tab : 'all';
    const r = requireReader();
    const spanMs = toMs - fromMs;
    const grain: '5m' | '1h' | '1d' = spanMs <= 24 * HOUR_MS ? '5m' : spanMs <= 7 * DAY_MS ? '1h' : '1d';

    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(new Error('NAS_INSIGHT_TIMEOUT')), findingsTimeoutMs);

    const runSub = async <T>(fn: (() => Promise<T>) | undefined, label: string, reasons: string[]): Promise<T | null> => {
      if (!fn) return null;
      try {
        return await fn();
      } catch (err) {
        deps.log.warn({ err: (err as Error)?.message ?? err }, `NAS 分析儀表板「${label}」查詢失敗`);
        reasons.push(`${label}查詢失敗或逾時`);
        return null;
      }
    };

    const pct = (part: number, whole: number) => (whole > 0 ? Math.round((part / whole) * 1000) / 10 : 0);

    try {
      const wantFiles = tab === 'all' || tab === 'files';
      const wantRansom = tab === 'all' || tab === 'ransomware';
      const wantAccess = tab === 'all' || tab === 'access';
      const wantQuality = tab === 'all' || tab === 'quality';

      const buildFiles = async () => {
        const reasons: string[] = [];
        const curCfg = deps.settings.get().config;
        const hashLeakSet = new Set(curCfg.hashLeakExtensions.map((e) => e.toLowerCase()));
        const dangerousSet = new Set(curCfg.dangerousExtensions.map((e) => e.toLowerCase()));
        const countOnlySet = new Set(curCfg.countOnlyExtensions.map((e) => e.toLowerCase()));
        const allRiskExts = [
          ...new Set([
            ...curCfg.hashLeakExtensions,
            ...curCfg.dangerousExtensions,
            ...curCfg.countOnlyExtensions,
            ...curCfg.codeFileExtensions,
          ]),
        ];

        const [trendRaw, accountsRaw, sharesRaw, riskRaw, earliestRaw] = await Promise.all([
          runSub(r.insightFileTrend ? () => r.insightFileTrend!(grain, fromMs, toMs, ctrl.signal) : undefined, '檔案操作趨勢', reasons),
          runSub(r.insightFileAccounts ? () => r.insightFileAccounts!(fromMs, toMs, 500, ctrl.signal) : undefined, '檔案操作帳號排行', reasons),
          runSub(r.insightFileTopShares ? () => r.insightFileTopShares!(fromMs, toMs, 10, ctrl.signal) : undefined, '檔案操作共用資料夾排行', reasons),
          runSub(
            r.insightCreatedRiskFiles && allRiskExts.length
              ? () => r.insightCreatedRiskFiles!(fromMs, toMs, allRiskExts, ctrl.signal)
              : undefined,
            '建立的危險 / 程式檔分布',
            reasons,
          ),
          runSub(r.file5mEarliest ? () => r.file5mEarliest!(ctrl.signal) : () => r.heatEarliest('1d', ctrl.signal), '檔案彙總保留起點', reasons),
        ]);

        const accounts = accountsRaw ?? [];
        const riskAccNames = (riskRaw?.topAccounts ?? []).map((a) => a.account);
        const allAccToResolve = [...new Set([...accounts.map((a) => a.account), ...riskAccNames])];
        const accLookup = deps.correlator
          ? await deps.correlator.resolveAccounts(allAccToResolve)
          : { available: false, reason: 'AD 目錄未啟用，無法對應部門', incompleteReasons: ['AD 目錄未啟用，無法對應部門'], byAccount: new Map() };

        if (!accLookup.available && accLookup.reason) {
          reasons.push(accLookup.reason);
        }
        for (const ir of accLookup.incompleteReasons ?? []) {
          if (!reasons.includes(ir)) reasons.push(ir);
        }

        const enrichAcc = (a: (typeof accounts)[number]) => {
          const hit = accLookup.byAccount.get(a.account);
          const create = a.create ?? 0;
          return {
            account: a.account,
            displayName: hit?.displayName,
            department: hit?.department,
            externalDomain: hit?.externalDomain ?? parseAccountDomain(a.account).externalDomain,
            delete: a.delete,
            rename: a.rename,
            move: a.move,
            create,
            total: a.total,
          };
        };

        const topAccounts = {
          all: [...accounts].sort((a, b) => b.total - a.total || a.account.localeCompare(b.account)).slice(0, 10).map(enrichAcc),
          delete: [...accounts].filter((a) => a.delete > 0).sort((a, b) => b.delete - a.delete || a.account.localeCompare(b.account)).slice(0, 10).map(enrichAcc),
          rename: [...accounts].filter((a) => a.rename > 0).sort((a, b) => b.rename - a.rename || a.account.localeCompare(b.account)).slice(0, 10).map(enrichAcc),
          move: [...accounts].filter((a) => a.move > 0).sort((a, b) => b.move - a.move || a.account.localeCompare(b.account)).slice(0, 10).map(enrichAcc),
          create: [...accounts].filter((a) => (a.create ?? 0) > 0).sort((a, b) => (b.create ?? 0) - (a.create ?? 0) || a.account.localeCompare(b.account)).slice(0, 10).map(enrichAcc),
        };

        // Top 10 部門(D50 ① 即時對應;AD 查詢失敗時標 departmentsAvailable=false,絕不當 0)
        const topDepartments: { department: string; delete: number; rename: number; move: number; create: number; total: number; accountCount: number }[] = [];
        if (accLookup.available) {
          const deptMap = new Map<string, { department: string; delete: number; rename: number; move: number; create: number; total: number; accountCount: number }>();
          for (const a of accounts) {
            const hit = accLookup.byAccount.get(a.account);
            const dept = hit?.department?.trim() || '未對應';
            const cur = deptMap.get(dept) ?? { department: dept, delete: 0, rename: 0, move: 0, create: 0, total: 0, accountCount: 0 };
            cur.delete += a.delete;
            cur.rename += a.rename;
            cur.move += a.move;
            cur.create += a.create ?? 0;
            cur.total += a.total;
            cur.accountCount += 1;
            deptMap.set(dept, cur);
          }
          topDepartments.push(
            ...[...deptMap.values()]
              .sort((a, b) => b.total - a.total || a.department.localeCompare(b.department))
              .slice(0, 10),
          );
        }

        const trend = (trendRaw ?? []).map((x) => {
          const create = x.create ?? 0;
          return {
            t: isoTaipei(x.t),
            delete: x.delete,
            rename: x.rename,
            move: x.move,
            create,
            total: x.delete + x.rename + x.move + create,
          };
        });
        const totals = trend.reduce(
          (acc, x) => ({
            delete: acc.delete + x.delete,
            rename: acc.rename + x.rename,
            move: acc.move + x.move,
            create: acc.create + x.create,
            total: acc.total + x.total,
          }),
          { delete: 0, rename: 0, move: 0, create: 0, total: 0 },
        );

        const RISK_KIND_ORDER = { hashLeak: 0, dangerous: 1, countOnly: 2, code: 3 } as const;
        const classifyRiskExt = (ext: string): 'hashLeak' | 'dangerous' | 'countOnly' | 'code' => {
          const k = ext.toLowerCase();
          if (hashLeakSet.has(k)) return 'hashLeak';
          if (dangerousSet.has(k)) return 'dangerous';
          if (countOnlySet.has(k)) return 'countOnly';
          return 'code';
        };

        const createdRiskFiles = {
          // 先依風險類別(雜湊外洩 > 危險 > 計數型 > 程式)再依筆數排序取前 20,
          // 避免數量大的程式檔把 .scf / .exe 擠出圖表
          byExt: (riskRaw?.byExt ?? [])
            .map((x) => ({ ...x, kind: classifyRiskExt(x.ext) }))
            .sort((a, b) => RISK_KIND_ORDER[a.kind] - RISK_KIND_ORDER[b.kind] || b.count - a.count || a.ext.localeCompare(b.ext))
            .slice(0, 20),
          topAccounts: (riskRaw?.topAccounts ?? []).map((x) => {
            const hit = accLookup.byAccount.get(x.account);
            return {
              ...x,
              displayName: hit?.displayName,
              department: hit?.department,
            };
          }),
        };

        return {
          granularity: grain,
          totals,
          trend,
          topAccounts,
          departmentsAvailable: accLookup.available,
          departmentsNotice: accLookup.available ? null : accLookup.reason ?? 'AD 目錄無法連線，暫無法對應部門',
          topDepartments,
          topShares: (sharesRaw ?? []).map((s) => ({ ...s, create: s.create ?? 0 })),
          createdRiskFiles,
          coverage: {
            earliest: earliestRaw === null ? null : isoTaipei(earliestRaw),
            outOfRetention: earliestRaw !== null && fromMs < earliestRaw,
          },
          dataComplete: reasons.length === 0,
          incompleteReasons: [...new Set(reasons)],
        };
      };

      const buildRansomware = async () => {
        const reasons: string[] = [];
        const [trendRaw, extOther, extTmp, accOther, accTmp, earliestRaw] = await Promise.all([
          runSub(r.insightRansomwareTrend ? () => r.insightRansomwareTrend!(grain, fromMs, toMs, ctrl.signal) : undefined, '改副檔名趨勢', reasons),
          runSub(r.insightRansomwareTopExtTo ? () => r.insightRansomwareTopExtTo!(fromMs, toMs, 'other', 10, ctrl.signal) : undefined, '改名後副檔名排行', reasons),
          runSub(r.insightRansomwareTopExtTo ? () => r.insightRansomwareTopExtTo!(fromMs, toMs, 'tmpSwap', 10, ctrl.signal) : undefined, '暫存檔互換副檔名排行', reasons),
          runSub(r.insightRansomwareTopAccounts ? () => r.insightRansomwareTopAccounts!(fromMs, toMs, 'other', 10, ctrl.signal) : undefined, '改副檔名帳號排行', reasons),
          runSub(r.insightRansomwareTopAccounts ? () => r.insightRansomwareTopAccounts!(fromMs, toMs, 'tmpSwap', 10, ctrl.signal) : undefined, '暫存檔互換帳號排行', reasons),
          runSub(r.fileOpsEarliest ? () => r.fileOpsEarliest!(ctrl.signal) : undefined, '檔案操作明細保留起點', reasons),
        ]);

        const allAccNames = [...new Set([...(accOther ?? []), ...(accTmp ?? [])].map((x) => x.account))];
        const accLookup =
          deps.correlator && allAccNames.length
            ? await deps.correlator.resolveAccounts(allAccNames)
            : { available: true, reason: undefined as string | undefined, byAccount: new Map() };
        if (deps.correlator && allAccNames.length && !accLookup.available && accLookup.reason) {
          reasons.push(accLookup.reason);
        }

        const mapAcc = (x: { account: string; extChanged: number; totalRenameMove: number; firstAt: number; lastAt: number }) => {
          const hit = accLookup.byAccount.get(x.account);
          return {
            account: x.account,
            displayName: hit?.displayName,
            department: hit?.department,
            extChanged: x.extChanged,
            totalRenameMove: x.totalRenameMove,
            ratioPct: pct(x.extChanged, x.totalRenameMove),
            firstAt: x.firstAt > 0 ? new Date(x.firstAt).toISOString() : null,
            lastAt: x.lastAt > 0 ? new Date(x.lastAt).toISOString() : null,
          };
        };

        const trend = (trendRaw ?? []).map((x) => {
          const allChanged = x.extChangedOther + x.extChangedTmpSwap;
          return {
            t: isoTaipei(x.t),
            totalRenameMove: x.totalRenameMove,
            extChangedOther: x.extChangedOther,
            extChangedTmpSwap: x.extChangedTmpSwap,
            otherRatioPct: pct(x.extChangedOther, x.totalRenameMove),
            allRatioPct: pct(allChanged, x.totalRenameMove),
          };
        });
        const totalRenameMove = trend.reduce((s, x) => s + x.totalRenameMove, 0);
        const extChangedOther = trend.reduce((s, x) => s + x.extChangedOther, 0);
        const extChangedTmpSwap = trend.reduce((s, x) => s + x.extChangedTmpSwap, 0);

        return {
          granularity: grain,
          totals: {
            totalRenameMove,
            extChangedOther,
            extChangedTmpSwap,
            otherRatioPct: pct(extChangedOther, totalRenameMove),
            allRatioPct: pct(extChangedOther + extChangedTmpSwap, totalRenameMove),
          },
          trend,
          topExtTo: {
            other: extOther ?? [],
            tmpSwap: extTmp ?? [],
          },
          topAccounts: {
            other: (accOther ?? []).map(mapAcc),
            tmpSwap: (accTmp ?? []).map(mapAcc),
          },
          coverage: {
            earliest: earliestRaw === null ? null : isoTaipei(earliestRaw),
            outOfRetention: earliestRaw !== null && fromMs < earliestRaw,
            retentionDays: deps.fileOpsTtlDays,
          },
          dataComplete: reasons.length === 0,
          incompleteReasons: [...new Set(reasons)],
        };
      };

      const buildAccess = async () => {
        const reasons: string[] = [];
        const [trendRaw, topSharesRaw, topShareAccRaw, topIpsRaw, failIpsRaw, failAccRaw, allAccRaw, earliestRaw] = await Promise.all([
          runSub(r.insightAccessTrend ? () => r.insightAccessTrend!(grain, fromMs, toMs, ctrl.signal) : undefined, '存取與登入趨勢', reasons),
          runSub(r.insightAccessTopShares ? () => r.insightAccessTopShares!(fromMs, toMs, 10, ctrl.signal) : undefined, '共用資料夾存取排行', reasons),
          runSub(r.insightAccessTopAccounts ? () => r.insightAccessTopAccounts!(fromMs, toMs, 'share_access', 10, ctrl.signal) : undefined, '存取帳號排行', reasons),
          runSub(r.insightAccessTopIps ? () => r.insightAccessTopIps!(fromMs, toMs, 'all', 10, ctrl.signal) : undefined, '來源 IP 排行', reasons),
          runSub(r.insightAccessTopIps ? () => r.insightAccessTopIps!(fromMs, toMs, 'login_fail', 10, ctrl.signal) : undefined, '登入失敗來源 IP 排行', reasons),
          runSub(r.insightAccessTopAccounts ? () => r.insightAccessTopAccounts!(fromMs, toMs, 'login_fail', 10, ctrl.signal) : undefined, '登入失敗帳號排行', reasons),
          runSub(r.insightAccessAccountsSummary ? () => r.insightAccessAccountsSummary!(fromMs, toMs, 200, ctrl.signal) : undefined, '外部網域帳號彙總', reasons),
          runSub(r.eventsEarliest ? () => r.eventsEarliest!(ctrl.signal) : undefined, '事件明細保留起點', reasons),
        ]);

        const ips = [...new Set([...(topIpsRaw ?? []), ...(failIpsRaw ?? [])].map((x) => x.srcIp))];
        const accs = [...new Set([...(topShareAccRaw ?? []), ...(failAccRaw ?? [])].map((x) => x.account))];
        const [epLookup, accLookup] = await Promise.all([
          deps.correlator && ips.length ? deps.correlator.resolveEndpoints(ips) : Promise.resolve({ incompleteReasons: [] as string[], byIp: new Map() }),
          deps.correlator && accs.length ? deps.correlator.resolveAccounts(accs) : Promise.resolve({ available: true, reason: undefined as string | undefined, byAccount: new Map() }),
        ]);
        for (const msg of epLookup.incompleteReasons) reasons.push(msg);
        if (deps.correlator && accs.length && !accLookup.available && accLookup.reason) {
          reasons.push(accLookup.reason);
        }

        const parseAcc = deps.correlator?.parseAccount ?? ((raw: string) => parseAccountDomain(raw));
        const enrichIp = (x: { srcIp: string; total: number; shareAccess: number; loginOk: number; loginFail: number }) => {
          const hit = epLookup.byIp.get(x.srcIp);
          return {
            ...x,
            ipName: hit?.ipName,
            computerName: hit?.computerName,
            department: hit?.department,
            deviceUser: hit?.deviceUser,
          };
        };
        const enrichAcc = (x: { account: string; count: number; distinctIps: number }) => {
          const hit = accLookup.byAccount.get(x.account);
          return {
            ...x,
            displayName: hit?.displayName,
            department: hit?.department,
            externalDomain: hit?.externalDomain ?? parseAcc(x.account).externalDomain,
          };
        };

        // NQ15 外部網域帳號：沿用 correlation.ts 的 parseAccountDomain 判定，不另寫一份規則
        const externalDomainAccounts = (allAccRaw ?? [])
          .map((a) => ({ row: a, parsed: parseAcc(a.account) }))
          .filter((x) => x.parsed.externalDomain)
          .slice(0, 50)
          .map(({ row, parsed }) => ({
            account: row.account,
            domain: parsed.domain ?? '',
            total: row.total,
            shareAccess: row.shareAccess,
            loginOk: row.loginOk,
            loginFail: row.loginFail,
            lastAt: row.lastAt > 0 ? new Date(row.lastAt).toISOString() : null,
          }));

        const trend = (trendRaw ?? []).map((x) => ({
          t: isoTaipei(x.t),
          shareAccess: x.shareAccess,
          loginOk: x.loginOk,
          loginFail: x.loginFail,
        }));
        const totals = trend.reduce(
          (acc, x) => ({
            shareAccess: acc.shareAccess + x.shareAccess,
            loginOk: acc.loginOk + x.loginOk,
            loginFail: acc.loginFail + x.loginFail,
          }),
          { shareAccess: 0, loginOk: 0, loginFail: 0 },
        );

        return {
          granularity: grain,
          totals,
          trend,
          topShares: topSharesRaw ?? [],
          topShareAccounts: (topShareAccRaw ?? []).map(enrichAcc),
          topSourceIps: (topIpsRaw ?? []).map(enrichIp),
          loginFail: {
            total: totals.loginFail,
            topIps: (failIpsRaw ?? []).map(enrichIp),
            topAccounts: (failAccRaw ?? []).map(enrichAcc),
          },
          externalDomainAccounts,
          coverage: {
            earliest: earliestRaw === null ? null : isoTaipei(earliestRaw),
            outOfRetention: earliestRaw !== null && fromMs < earliestRaw,
            retentionDays: deps.eventsTtlDays,
          },
          dataComplete: reasons.length === 0,
          incompleteReasons: [...new Set(reasons)],
        };
      };

      const buildQuality = async () => {
        const reasons: string[] = [];
        const notes: string[] = [];
        const findingsWindowClamped = spanMs > 7 * DAY_MS;
        const findingsFromMs = findingsWindowClamped ? toMs - 7 * DAY_MS : fromMs;
        if (findingsWindowClamped) {
          notes.push('偵測發現計算範圍最長 7 天，已顯示區間內最近 7 天之發現分布');
        }

        const [heat1hRaw, st, fRes] = await Promise.all([
          runSub(() => r.heatRows('1h', fromMs, toMs, ctrl.signal), '每小時接收量趨勢', reasons),
          status(),
          runSub(
            () => listFindings({ from: new Date(findingsFromMs).toISOString(), to: new Date(toMs).toISOString(), includeInfo: true }),
            '偵測發現分布',
            reasons,
          ),
        ]);

        const byRuleMap = new Map<string, { rule: string; ruleId: string; title: string; severity: NasFindingSeverity; count: number }>();
        const bySeverity: Record<NasFindingSeverity, number> = { critical: 0, high: 0, medium: 0, low: 0, info: 0 };
        if (fRes) {
          for (const f of fRes.items) {
            bySeverity[f.severity]++;
            const cur = byRuleMap.get(f.rule) ?? { rule: f.rule, ruleId: f.ruleId, title: f.title, severity: f.severity, count: 0 };
            cur.count += 1;
            byRuleMap.set(f.rule, cur);
          }
          if (!fRes.dataComplete) {
            for (const msg of fRes.incompleteReasons) reasons.push(msg);
          }
          for (const n of fRes.notes ?? []) notes.push(n);
        }

        const hostDroppedTotal = st.hosts.reduce((s, h) => s + h.dropped, 0);
        const hostRateLimitedTotal = st.hosts.reduce((s, h) => s + h.rateLimited, 0);
        const hostBackpressureTimeoutTotal = st.hosts.reduce((s, h) => s + h.droppedBackpressureTimeout, 0);
        const hostTruncatedTotal = st.hosts.reduce((s, h) => s + h.truncated, 0);
        // A4 / P4: 全域 log 丟棄不含 tlsError（TLS 握手失敗另列連線錯誤）
        const globalDroppedTotal = calcGlobalLogDropped(st.globalDropped);
        const tlsErrorTotal = st.globalDropped.tlsError;
        const dropReasons = receiverDropIncompleteReasons(st, fromMs, toMs);

        return {
          hourlyVolume: (heat1hRaw ?? []).map((x) => ({
            t: isoTaipei(x.t),
            totalEvents: x.totalEvents,
            fileTotal: x.fileTotal,
          })),
          findingsSummary: {
            total: fRes?.items.length ?? 0,
            bySeverity,
            byRule: [...byRuleMap.values()].sort((a, b) => b.count - a.count || a.rule.localeCompare(b.rule)),
            windowClamped: findingsWindowClamped,
          },
          receiveStatus: {
            ...st,
            hostDroppedTotal,
            hostRateLimitedTotal,
            hostBackpressureTimeoutTotal,
            hostTruncatedTotal,
            globalDroppedTotal,
            tlsErrorTotal,
            hasHostDropWarning: hostDroppedTotal > 0 || hostRateLimitedTotal > 0 || hostBackpressureTimeoutTotal > 0,
          },
          dataComplete: reasons.length === 0 && dropReasons.length === 0 && st.redisAvailable,
          incompleteReasons: [...new Set([...reasons, ...dropReasons, ...(!st.redisAvailable && st.notice ? [st.notice] : [])])],
          ...(notes.length ? { notes: [...new Set(notes)] } : {}),
        };
      };

      const [files, ransomware, access, quality, stForDrops] = await Promise.all([
        wantFiles ? buildFiles() : Promise.resolve(undefined),
        wantRansom ? buildRansomware() : Promise.resolve(undefined),
        wantAccess ? buildAccess() : Promise.resolve(undefined),
        wantQuality ? buildQuality() : Promise.resolve(undefined),
        wantQuality ? Promise.resolve(null) : status(),
      ]);

      const topDropReasons = stForDrops ? receiverDropIncompleteReasons(stForDrops, fromMs, toMs) : [];
      const blocks = [files, ransomware, access, quality].filter((b): b is NonNullable<typeof b> => Boolean(b));
      const allIncomplete = [...new Set([...blocks.flatMap((b) => b.incompleteReasons), ...topDropReasons])];
      const allComplete = blocks.every((b) => b.dataComplete) && topDropReasons.length === 0;

      return {
        generatedAt: new Date(t).toISOString(),
        from: isoTaipei(fromMs),
        to: isoTaipei(toMs),
        granularity: grain,
        tab,
        retention: {
          eventsDays: deps.eventsTtlDays,
          fileOpsDays: deps.fileOpsTtlDays,
        },
        dataComplete: allComplete,
        incompleteReasons: allIncomplete,
        ...(files ? { files } : {}),
        ...(ransomware ? { ransomware } : {}),
        ...(access ? { access } : {}),
        ...(quality ? { quality } : {}),
      };
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * NS-10 AI 單一出口資料準備(kind: 'nas-insight'):
   * 僅回傳白名單摘要(KPI、時段趨勢、共用資料夾與副檔名統計、發現摘要與關聯標記),絕不讀 nas_file_ops 或送任何路徑 / message 原文。
   */
  async function forAiInsight(q: { hours?: number; from?: string; to?: string } = {}): Promise<NasInsightForAi> {
    const t = now();
    const { fromMs, toMs } =
      q.from || q.to
        ? parseTimeRange(q.from, q.to, t, NAS_FINDINGS_DEFAULT_HOURS, 7)
        : { fromMs: t - Math.min(Math.max(1, q.hours ?? NAS_FINDINGS_DEFAULT_HOURS), NAS_FINDINGS_MAX_HOURS) * HOUR_MS, toMs: t };
    const hours = Math.max(1, Math.min(NAS_FINDINGS_MAX_HOURS, Math.round((toMs - fromMs) / HOUR_MS)));
    const r = requireReader();

    const [heatRows, fRes, actRes, st] = await Promise.all([
      viaCh(() => r.heatRows('1h', fromMs, toMs), 'AI 趨勢彙總'),
      listFindings(q.from || q.to ? { from: new Date(fromMs).toISOString(), to: new Date(toMs).toISOString(), includeInfo: true } : { hours, includeInfo: true }),
      viaCh(() => r.fileActivities({ fromMs, toMs, sort: 'count' }, 0, 20), 'AI 共用資料夾摘要'),
      status(),
    ]);

    const kpi = {
      totalEvents: 0,
      failLogins: 0,
      autoblocks: 0,
      adminLogins: 0,
      configChanges: 0,
      backupIssues: 0,
      fileTotal: 0,
      fileDelete: 0,
      fileRename: 0,
    };
    for (const row of heatRows) {
      kpi.totalEvents += row.totalEvents;
      kpi.failLogins += row.failLogins;
      kpi.autoblocks += row.autoblocks;
      kpi.adminLogins += row.adminLogins;
      kpi.configChanges += row.configChanges;
      kpi.backupIssues += row.backupIssues;
      kpi.fileTotal += row.fileTotal;
      kpi.fileDelete += row.fileDelete;
      kpi.fileRename += row.fileRename;
    }

    return {
      from: isoTaipei(fromMs),
      to: isoTaipei(toMs),
      hours,
      dataComplete: fRes.dataComplete && !fRes.stale,
      incompleteReasons: fRes.incompleteReasons,
      notes: fRes.notes ?? [],
      kpi,
      statusSummary: {
        redisAvailable: st.redisAvailable,
        ingestState: st.ingest.state,
        lagAlert: st.ingest.lagAlert,
        hostCount: st.hosts.length,
        silentAlert: st.hosts.some((h) => h.silentAlert),
        maintenanceActive: st.maintenance.active,
      },
      hourlyTrend: heatRows.map((pt) => ({
        t: isoTaipei(pt.t),
        failLogins: pt.failLogins,
        configChanges: pt.configChanges,
        fileDelete: pt.fileDelete,
        fileRename: pt.fileRename,
      })),
      topShares: actRes.rows.map((a) => ({
        share: a.share,
        action: a.action,
        opCount: a.opCount,
        uniqPaths: a.uniqPaths,
        extChanged: a.extChanged,
        topExts: a.topExts,
        topExtTo: a.topExtTo,
      })),
      findings: fRes.items.slice(0, 20).map((f) => {
        const c = f.correlation as NasCorrelation | undefined;
        return {
          rule: f.rule,
          ruleId: f.ruleId,
          category: f.category,
          title: f.title,
          severity: f.severity,
          subject: f.subject,
          account: f.account,
          displayName: c?.account?.displayName,
          department: c?.account?.department ?? c?.endpoint?.department,
          srcIp: f.srcIp,
          share: f.share,
          count: f.count,
          threshold: f.threshold,
          window: f.window,
          firstAt: f.firstAt,
          lastAt: f.lastAt,
          flags: c?.flags,
          adNote: c?.ad?.note,
          paTrafficNote: c?.pa?.trafficNote,
        };
      }),
    };
  }

  /**
   * NS-10 AI 單一出口資料準備(kind: 'nas-finding'):
   * 僅回傳發現摘要、關聯結果、5 分鐘彙總(不含路徑)與事件動作計數(不含 message 原文);絕不傳遞 fileOps 路徑列。
   */
  async function forAiFinding(q: { key: string; hours?: number; from?: string; to?: string }): Promise<NasFindingForAi> {
    const t = now();
    const { fromMs, toMs } =
      q.from || q.to
        ? parseTimeRange(q.from, q.to, t, NAS_FINDINGS_DEFAULT_HOURS, 7)
        : { fromMs: t - Math.min(Math.max(1, q.hours ?? NAS_FINDINGS_DEFAULT_HOURS), NAS_FINDINGS_MAX_HOURS) * HOUR_MS, toMs: t };

    const detail = await getFinding(q.key, q);
    const f = detail.finding;

    // 將事件列僅彙總為 (action, protocol, result) 計數，完全丟棄 message / raw
    const evMap = new Map<string, { action: string; protocol: string; result: string; count: number }>();
    for (const ev of detail.evidence.events) {
      const k = `${ev.action}\0${ev.protocol}\0${ev.result}`;
      const cur = evMap.get(k);
      if (cur) cur.count++;
      else evMap.set(k, { action: ev.action, protocol: ev.protocol, result: ev.result, count: 1 });
    }

    return {
      from: isoTaipei(fromMs),
      to: isoTaipei(toMs),
      dataComplete: detail.dataComplete,
      incompleteReasons: detail.incompleteReasons,
      notes: detail.notes ?? [],
      finding: {
        key: f.key,
        rule: f.rule,
        ruleId: f.ruleId,
        category: f.category,
        title: f.title,
        severity: f.severity,
        subjectType: f.subjectType,
        subject: f.subject,
        host: f.host,
        account: f.account,
        srcIp: f.srcIp,
        share: f.share,
        count: f.count,
        threshold: f.threshold,
        window: f.window,
        firstAt: f.firstAt,
        lastAt: f.lastAt,
        correlation: f.correlation as NasCorrelation | undefined,
      },
      activitySummary: detail.evidence.activities.slice(0, 15).map((a) => ({
        share: a.share,
        action: a.action,
        opCount: a.opCount,
        uniqPaths: a.uniqPaths,
        uniqDirs: a.uniqDirs,
        extChanged: a.extChanged,
        topExts: a.topExts,
        topExtTo: a.topExtTo,
      })),
      eventActionCounts: [...evMap.values()].sort((a, b) => b.count - a.count).slice(0, 15),
    };
  }

  function getSettings(): NasSettingsView & { ruleCatalog: NasRuleCatalogEntry[] } {
    const view = deps.settings.get();
    return {
      ...view,
      ruleCatalog: buildRuleCatalog(view.config),
    };
  }

  function updateSettings(body: { version: number } & Record<string, unknown>, actor: NasSettingsActor): NasSettingsView & { ruleCatalog: NasRuleCatalogEntry[] } {
    const view = deps.settings.save(body, actor);
    invalidateFindingsCache();
    return {
      ...view,
      ruleCatalog: buildRuleCatalog(view.config),
    };
  }

  function close() {
    exportJobs.close();
  }

  return {
    status,
    overview,
    heatmap,
    listEvents,
    listFileOps,
    listFileActivities,
    exportEvents,
    exportJob,
    cancelExportJob,
    listFindings,
    getFinding,
    insight,
    forAiInsight,
    forAiFinding,
    getSettings,
    updateSettings,
    invalidateFindingsCache,
    close,
  };
}

export type NasService = ReturnType<typeof createNasService>;
export type { NasListStatusMap };
export { createHash };
