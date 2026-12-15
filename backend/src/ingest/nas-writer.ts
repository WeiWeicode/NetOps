/**
 * 群暉 NAS Syslog 寫入管線(NS-7;docs/NAS-SYSLOG-PLAN.md §3.4、§4.2、NQ4、NQ19、R2、R3):
 *   - 即時消化兩條 Stream(netops:nas:log:events、netops:nas:log:files):預設 ≤ 1,000 筆或 1 秒即寫入 ClickHouse,成功才 XACK。
 *   - 去重 token:nas:{events|files}:{firstId}_{lastId}(非敏感 Read 暫存表為 nas:files:read:{firstId}_{lastId})。
 *   - NQ4 選項 A:Delete / Rename / Move / Write / Create / Other 與敏感共用資料夾的 Read 寫 nas_file_ops;
 *     非敏感共用資料夾的 Read 不進 nas_file_ops,改寫短 TTL 暫存表 nas_file_read_stage,由 MV 併入 nas_file_5m 與 nas_heat_*。
 *   - 解析失敗不丟棄:改寫 nas_events(category='other', action='other')並計入 parseErrors 心跳,絕不印出原始訊息與權杖。
 *   - 落後告警與遺漏區間(R2 / R3):心跳記錄待處理筆數、最舊未處理年齡、nasState(ok / lagging / gap / …)、nasLagAlert、遺漏次數與區間。
 */
import { isDataError, isSchemaError, isUnknownBadRequest, type ClickHouseWriter, type TableKey } from '../infra/clickhouse/index.js';
import {
  NAS_INGEST_STREAMS,
  type NasIngestRedis,
  type NasIngestStream,
  type NasRawEntry,
  type NasStreamGap,
  type NasStreamInspect,
} from '../infra/redis/nas-ingest.js';
import { EMPTY_NAS_INGEST_LISTS, type NasConfigReader } from '../infra/store/nas.js';
import { maskNasRaw } from '../nas-receiver/mask.js';
import { parseIsoTime } from './ad-rows.js';
import { parseNasSyslog, type NasEventRow, type NasFileOpRow, type NasFileReadStageRow } from './nas-rows.js';
import { idMs } from './rows.js';
import { MAX_BATCH_BYTES, MAX_ENTRY_BYTES, SCHEMA_SUSPECT_REJECTS, sleep, UNKNOWN_SPLIT_AFTER, type Sleep } from './writer.js';

export const NAS_COUNTERS = ['read', 'inserted', 'parseErrors', 'trimmed', 'rejected', 'badTime', 'batches', 'readStageInserted'] as const;
export type NasCounter = (typeof NAS_COUNTERS)[number];

/** 建議門檻(規劃書 §3.4.2;可由環境變數調整):年齡 > 10 分鐘 lagging,> 30 分鐘告警 */
export const DEFAULT_NAS_LAG_WARN_MS = 10 * 60_000;
export const DEFAULT_NAS_LAG_ALERT_MS = 30 * 60_000;
/** S1: nas_file_read_stage 以小時分區,單次 INSERT 最多涵蓋幾個不同小時(遠低於 ClickHouse 預設 max_partitions_per_insert_block = 100) */
export const MAX_READ_STAGE_HOURS_PER_INSERT = 50;

export interface NasWriterOptions {
  /** 一批最長等待毫秒(預設 1,000 ms,即時消化 files Stream) */
  batchMs: number;
  /** 每條 Stream 一批最多筆數(預設 1,000) */
  batchMax: number;
  /** 寫入失敗退避上限(毫秒,預設 60,000) */
  maxBackoffMs: number;
  /** 最舊未處理年齡超過此值 → nasState = 'lagging'(預設 10 分鐘) */
  lagWarnMs: number;
  /** 最舊未處理年齡超過此值 → nasLagAlert = true(預設 30 分鐘) */
  lagAlertMs: number;
}

export const DEFAULT_NAS_WRITER_OPTIONS: NasWriterOptions = {
  batchMs: 1_000,
  batchMax: 1_000,
  maxBackoffMs: 60_000,
  lagWarnMs: DEFAULT_NAS_LAG_WARN_MS,
  lagAlertMs: DEFAULT_NAS_LAG_ALERT_MS,
};

export type NasWriterState = 'starting' | 'clickhouse-schema-error' | 'clickhouse-failing' | 'gap' | 'lagging' | 'ok';

/** 錯誤訊息消毒:先遮罩可能殘留的 0x0014 arg_5,再去除控制字元並截斷 */
function sanitizeNasError(e: unknown): string {
  const raw = String((e as Error)?.message ?? e).split('\n', 1)[0] ?? '';
  return maskNasRaw(raw).replace(/\p{Cc}/gu, ' ').slice(0, 200);
}

class NasSchemaSuspectError extends Error {
  constructor(source: unknown) {
    super(`拆批後每一列都被拒絕,視為欄位或表對不上:${sanitizeNasError(source)}`);
  }
}

export class NasWriterStatus {
  readonly counts: Record<NasIngestStream, Record<NasCounter, number>>;
  readonly lastAcked: Partial<Record<NasIngestStream, string>> = {};
  readonly gaps: Partial<Record<NasIngestStream, NasStreamGap>> = {};
  readonly gapCounts: Record<NasIngestStream, number> = { nas_events: 0, nas_files: 0 };
  readonly pending: Record<NasIngestStream, number> = { nas_events: 0, nas_files: 0 };
  readonly oldestAgeMs: Record<NasIngestStream, number> = { nas_events: 0, nas_files: 0 };
  lastInsertAt: string | null = null;
  ready = false;
  failing = 0;
  schemaError = false;
  insertFailures = 0;
  lastError: { at: string; where: string; message: string } | null = null;
  aliveAt = Date.now();

  constructor() {
    this.counts = {
      nas_events: Object.fromEntries(NAS_COUNTERS.map((c) => [c, 0])) as Record<NasCounter, number>,
      nas_files: Object.fromEntries(NAS_COUNTERS.map((c) => [c, 0])) as Record<NasCounter, number>,
    };
  }

  add(s: NasIngestStream, c: NasCounter, n = 1) {
    this.counts[s][c] += n;
  }

  fail(where: string, e: unknown) {
    this.lastError = { at: new Date().toISOString(), where, message: sanitizeNasError(e) };
  }
}

/** 純函式:依狀態與落後門檻計算 nasState 與 nasLagAlert */
export function evaluateNasWriterHealth(
  status: Pick<NasWriterStatus, 'ready' | 'schemaError' | 'failing' | 'gaps' | 'oldestAgeMs'>,
  opts: Pick<NasWriterOptions, 'lagWarnMs' | 'lagAlertMs'>,
): { state: NasWriterState; lagAlert: boolean; maxOldestAgeMs: number } {
  const maxOldestAgeMs = Math.max(status.oldestAgeMs.nas_events, status.oldestAgeMs.nas_files);
  const lagAlert = maxOldestAgeMs > opts.lagAlertMs;
  if (!status.ready) return { state: 'starting', lagAlert, maxOldestAgeMs };
  if (status.schemaError) return { state: 'clickhouse-schema-error', lagAlert, maxOldestAgeMs };
  if (status.failing > 0) return { state: 'clickhouse-failing', lagAlert, maxOldestAgeMs };
  if (status.gaps.nas_events || status.gaps.nas_files) return { state: 'gap', lagAlert, maxOldestAgeMs };
  if (maxOldestAgeMs > opts.lagWarnMs) return { state: 'lagging', lagAlert, maxOldestAgeMs };
  return { state: 'ok', lagAlert, maxOldestAgeMs };
}

const entryBytes = (e: NasRawEntry) => (e.raw === null ? 0 : e.raw.length * 2 + 128);
const streamShort = (s: NasIngestStream) => (s === 'nas_files' ? 'files' : 'events');

/**
 * S1: 將 nas_file_read_stage 的列依小時分區鍵(YYYY-MM-DD HH)確定性拆批,
 * 讓單次 INSERT 涵蓋的不同小時分區數不超過 maxHours(預設 50,低於 ClickHouse 100 上限),
 * 避免跨多日歷史事件觸發 max_partitions_per_insert_block 卡死整條 files Stream。
 * 一般情境(<= maxHours 個不同小時)回傳單一原陣列、沿用原 token;超限時依排序後的小時分批並附 :p0/:p1 確定性子 token。
 */
export function chunkReadStageByHour(
  rows: NasFileReadStageRow[],
  baseToken: string,
  maxHours = MAX_READ_STAGE_HOURS_PER_INSERT,
): { rows: NasFileReadStageRow[]; token: string }[] {
  if (!rows.length) return [];
  const byHour = new Map<string, NasFileReadStageRow[]>();
  for (const r of rows) {
    const h = r.event_time.slice(0, 13);
    let list = byHour.get(h);
    if (!list) {
      list = [];
      byHour.set(h, list);
    }
    list.push(r);
  }
  if (byHour.size <= maxHours) {
    return [{ rows, token: baseToken }];
  }
  const sortedHours = [...byHour.keys()].sort();
  const chunks: { rows: NasFileReadStageRow[]; token: string }[] = [];
  for (let i = 0; i < sortedHours.length; i += maxHours) {
    const part: NasFileReadStageRow[] = [];
    for (const h of sortedHours.slice(i, i + maxHours)) {
      part.push(...byHour.get(h)!);
    }
    chunks.push({ rows: part, token: `${baseToken}:p${chunks.length}` });
  }
  return chunks;
}

function resolveReceivedMs(e: NasRawEntry): number {
  const parsed = parseIsoTime(e.receivedAt);
  if (parsed !== null) return parsed;
  const fromId = idMs(e.id);
  return Number.isFinite(fromId) && fromId > 0 ? fromId : Date.now();
}

export class NasWriter {
  readonly status = new NasWriterStatus();
  readonly opts: NasWriterOptions;
  readonly streams: readonly NasIngestStream[] = NAS_INGEST_STREAMS;
  private readonly inFlight: Partial<Record<NasIngestStream, string>> = {};
  private readonly pushedFrom: Partial<Record<NasIngestStream, string>> = {};

  constructor(
    private readonly redis: NasIngestRedis,
    private readonly ch: ClickHouseWriter,
    private readonly configReader: NasConfigReader = { getLists: () => EMPTY_NAS_INGEST_LISTS },
    opts: Partial<NasWriterOptions> = {},
    private readonly wait: Sleep = sleep,
    private readonly now: () => number = Date.now,
  ) {
    this.opts = { ...DEFAULT_NAS_WRITER_OPTIONS, ...opts };
  }

  async init(): Promise<void> {
    for (const s of this.streams) await this.redis.ensureGroup(s);
    await this.checkHealth();
    this.status.ready = true;
  }

  /** 心跳檢查:取得兩條 Stream 的待處理數、最舊未處理年齡與遺漏區間(新遺漏寫入 netops:ingest:gaps 並累計次數) */
  async checkHealth(): Promise<{ gaps: NasStreamGap[]; inspects: NasStreamInspect[] }> {
    const found: NasStreamGap[] = [];
    const inspects: NasStreamInspect[] = [];
    const t = this.now();
    for (const s of this.streams) {
      const ins = await this.redis.inspectStream(s, t);
      inspects.push(ins);
      this.status.pending[s] = ins.unprocessed;
      this.status.oldestAgeMs[s] = ins.oldestUnprocessedAgeMs;
      let g = ins.gap;
      if (g?.kind === 'pending-trimmed' && this.inFlight[s] !== undefined && g.from === this.inFlight[s]) {
        g = null;
      }
      if (!g) {
        delete this.status.gaps[s];
        continue;
      }
      found.push(g);
      if (this.pushedFrom[s] !== g.from) {
        await this.redis.pushGap({ ...g, detectedAt: new Date(t).toISOString() });
        this.pushedFrom[s] = g.from;
        this.status.gapCounts[s]++;
      }
      this.status.gaps[s] = g;
    }
    return { gaps: found, inspects };
  }

  /** 重啟先補待處理清單(每一批獨立寫入、不混新資料,去重 token 與當機前相同) */
  async drainPending(signal: AbortSignal): Promise<void> {
    for (const s of this.streams) {
      let after = '0';
      while (!signal.aborted) {
        const entries = await this.redis.readPending(s, after, this.opts.batchMax);
        if (!entries.length) break;
        await this.flush(s, entries, signal);
        after = entries.at(-1)!.id;
      }
    }
  }

  /** 即時讀一輪(≤ batchMs 或 ≤ batchMax 或 ≤ MAX_BATCH_BYTES)並批次寫入 */
  async cycle(signal: AbortSignal): Promise<number> {
    const buf: Record<NasIngestStream, NasRawEntry[]> = { nas_events: [], nas_files: [] };
    const deadline = this.now() + this.opts.batchMs;
    let total = 0;
    let bytes = 0;
    while (!signal.aborted && bytes < MAX_BATCH_BYTES) {
      const remain = deadline - this.now();
      if (remain <= 0) break;
      const room = Math.min(this.opts.batchMax - buf.nas_events.length, this.opts.batchMax - buf.nas_files.length);
      if (room <= 0) break;
      const got = await this.redis.readNew(this.streams, Math.min(1000, room), Math.max(1, Math.min(1000, remain)));
      this.status.aliveAt = this.now();
      for (const s of this.streams) {
        const rows = got[s];
        if (rows?.length) {
          buf[s].push(...rows);
          total += rows.length;
          for (const e of rows) bytes += entryBytes(e);
        }
      }
    }
    for (const s of this.streams) {
      if (buf[s].length) await this.flush(s, buf[s], signal);
    }
    return total;
  }

  async run(signal: AbortSignal): Promise<void> {
    await this.drainPending(signal);
    while (!signal.aborted) await this.cycle(signal);
  }

  private async flush(s: NasIngestStream, entries: NasRawEntry[], signal: AbortSignal): Promise<void> {
    const lists = this.configReader.getLists();
    const eventRows: NasEventRow[] = [];
    const fileOpsRows: NasFileOpRow[] = [];
    const readStageRows: NasFileReadStageRow[] = [];

    for (const e of entries) {
      this.status.add(s, 'read');
      if (e.raw === null) {
        this.status.add(s, 'trimmed');
        continue;
      }
      // 單筆超過上限:防禦截斷(接收端預設已截 8 KB,這裡仍保護記憶體)
      const safeRaw = e.raw.length > MAX_ENTRY_BYTES ? e.raw.slice(0, MAX_ENTRY_BYTES) : e.raw;
      const receivedMs = resolveReceivedMs(e);
      const parsed = parseNasSyslog({
        raw: safeRaw,
        host: e.host,
        receivedMs,
        stream: streamShort(s),
        lists,
      });
      if (parsed.badTime) this.status.add(s, 'badTime');
      if (parsed.parseError) this.status.add(s, 'parseErrors');

      if (parsed.kind === 'file') {
        if (parsed.storeDetail) {
          fileOpsRows.push(parsed.row);
        } else if (parsed.readStageRow) {
          readStageRows.push(parsed.readStageRow);
        }
      } else {
        eventRows.push(parsed.row);
      }
    }

    const firstId = entries[0]!.id;
    const lastId = entries.at(-1)!.id;
    const baseToken = `nas:${streamShort(s)}:${firstId}_${lastId}`;

    // 依目標表分別寫入(各有獨立且確定的去重 token),全部成功後才 XACK;S1 暫存表依小時分區數拆批防超限
    const writes: { table: TableKey; rows: Record<string, string | number>[]; token: string; isReadStage: boolean }[] = [];
    const pushReadStage = (tok: string) => {
      for (const c of chunkReadStageByHour(readStageRows, tok)) {
        writes.push({ table: 'nas_file_read_stage', rows: c.rows, token: c.token, isReadStage: true });
      }
    };
    if (s === 'nas_events') {
      if (eventRows.length) writes.push({ table: 'nas_events', rows: eventRows, token: baseToken, isReadStage: false });
      if (fileOpsRows.length) writes.push({ table: 'nas_file_ops', rows: fileOpsRows, token: `${baseToken}:ops`, isReadStage: false });
      pushReadStage(`${baseToken}:read`);
    } else {
      if (fileOpsRows.length) writes.push({ table: 'nas_file_ops', rows: fileOpsRows, token: baseToken, isReadStage: false });
      pushReadStage(`${baseToken}:read`);
      if (eventRows.length) writes.push({ table: 'nas_events', rows: eventRows, token: `${baseToken}:other`, isReadStage: false });
    }

    this.inFlight[s] = firstId;
    try {
      for (const w of writes) {
        const ok = await this.insertWithRetry(s, w.table, w.rows, w.token, w.isReadStage, signal);
        if (!ok) return;
      }
      if (writes.length) this.status.add(s, 'batches');
      await this.ackWithRetry(s, entries.map((e) => e.id), signal);
    } finally {
      delete this.inFlight[s];
    }
  }

  private async insertWithRetry(
    s: NasIngestStream,
    table: TableKey,
    rows: Record<string, string | number>[],
    token: string,
    isReadStage: boolean,
    signal: AbortSignal,
  ): Promise<boolean> {
    for (let attempt = 0; ; attempt++) {
      try {
        const res = { rejected: 0, inserted: 0 };
        await this.insertSplit(table, rows, token, attempt >= UNKNOWN_SPLIT_AFTER, res);
        if (res.rejected) this.status.add(s, 'rejected', res.rejected);
        const written = rows.length - res.rejected;
        if (written > 0) {
          if (isReadStage) this.status.add(s, 'readStageInserted', written);
          else this.status.add(s, 'inserted', written);
          this.status.lastInsertAt = new Date(this.now()).toISOString();
        }
        this.status.failing = 0;
        this.status.schemaError = false;
        return true;
      } catch (e) {
        this.status.failing++;
        this.status.insertFailures++;
        this.status.schemaError = e instanceof NasSchemaSuspectError || isSchemaError(e);
        this.status.fail(this.status.schemaError ? 'clickhouse-schema' : 'clickhouse', e);
        if (signal.aborted) return false;
        await this.wait(Math.min(this.opts.maxBackoffMs, 1_000 * 2 ** Math.min(attempt, 10)), signal);
        this.status.aliveAt = this.now();
        if (signal.aborted) return false;
      }
    }
  }

  private async insertSplit(
    table: TableKey,
    rows: Record<string, string | number>[],
    token: string,
    splitUnknown: boolean,
    res: { rejected: number; inserted: number },
  ): Promise<void> {
    if (!rows.length) return;
    try {
      await this.ch.insert(table, rows, token);
      res.inserted += rows.length;
    } catch (e) {
      const splittable = isDataError(e) || (splitUnknown && isUnknownBadRequest(e));
      if (!splittable) throw e;
      if (rows.length === 1) {
        res.rejected++;
        this.status.fail('clickhouse-row', e);
        if (res.inserted === 0 && res.rejected >= SCHEMA_SUSPECT_REJECTS) throw new NasSchemaSuspectError(e);
        return;
      }
      const mid = Math.ceil(rows.length / 2);
      await this.insertSplit(table, rows.slice(0, mid), `${token}:a${mid}`, splitUnknown, res);
      await this.insertSplit(table, rows.slice(mid), `${token}:b${rows.length - mid}`, splitUnknown, res);
    }
  }

  private async ackWithRetry(s: NasIngestStream, ids: string[], signal: AbortSignal): Promise<void> {
    for (let attempt = 0; ; attempt++) {
      try {
        await this.redis.ack(s, ids);
        this.status.lastAcked[s] = ids.at(-1);
        return;
      } catch (e) {
        this.status.fail('redis', e);
        if (signal.aborted) return;
        await this.wait(Math.min(this.opts.maxBackoffMs, 1_000 * 2 ** Math.min(attempt, 10)), signal);
        if (signal.aborted) return;
      }
    }
  }
}

/** 產生 netops:ingest:heartbeat 的 NAS 寫入與落後告警欄位(與 PA 的 state 分開,不擋 PA 部署檢查) */
export function nasWriterHeartbeatFields(w: NasWriter | null, now = Date.now()): Record<string, string> {
  if (!w) return {};
  const s = w.status;
  const h = evaluateNasWriterHealth(s, w.opts);
  const f: Record<string, string> = {
    nasState: h.state,
    nasLagAlert: h.lagAlert ? '1' : '0',
    nasMaxOldestAgeMs: String(h.maxOldestAgeMs),
    nasFailing: String(s.failing),
    nasInsertFailures: String(s.insertFailures),
    nasLastInsertAt: s.lastInsertAt ?? '',
    nasAliveAt: new Date(s.aliveAt).toISOString(),
  };
  for (const t of w.streams) {
    for (const c of NAS_COUNTERS) f[`${c}:${t}`] = String(s.counts[t][c]);
    f[`pending:${t}`] = String(s.pending[t]);
    f[`oldestAgeMs:${t}`] = String(s.oldestAgeMs[t]);
    f[`gapCount:${t}`] = String(s.gapCounts[t]);
    const acked = s.lastAcked[t];
    if (acked) {
      f[`lastAcked:${t}`] = acked;
      f[`lagMs:${t}`] = String(Math.max(0, now - idMs(acked)));
    }
    const g = s.gaps[t];
    if (g) {
      f[`gapFrom:${t}`] = g.from;
      f[`gapTo:${t}`] = g.to;
      f[`gapKind:${t}`] = g.kind;
      if (g.missed !== null) f[`gapMissed:${t}`] = String(g.missed);
    }
  }
  if (s.lastError) {
    f.nasLastError = s.lastError.message;
    f.nasLastErrorAt = s.lastError.at;
    f.nasLastErrorWhere = s.lastError.where;
  }
  return f;
}
