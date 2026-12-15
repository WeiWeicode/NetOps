/**
 * netops-ingest 讀取群暉 NAS Syslog Stream 的 Redis 存取(NS-7;docs/NAS-SYSLOG-PLAN.md §3.4、§4.1、R3)。
 * 鍵只在這裡與 nas-receiver.ts / ingest.ts 組(AGENT.md §7.2):
 *   netops:nas:log:events     Stream(欄位 host、receivedAt、raw),consumer group ch-writer
 *   netops:nas:log:files      Stream(欄位 host、receivedAt、raw),consumer group ch-writer
 *   netops:ingest:gaps        List,共用缺口清單(type = 'nas_events' | 'nas_files')
 *   netops:ingest:gapbase     Hash,已回報缺口基準(欄位 nas_events / nas_files)
 */
import { Redis } from 'ioredis';
import { compareId, CONSUMER, GAPS_MAX, GROUP, INGEST_KEYS } from './ingest.js';
import { NAS_KEYS } from './nas-receiver.js';

export const NAS_INGEST_STREAMS = ['nas_events', 'nas_files'] as const;
export type NasIngestStream = (typeof NAS_INGEST_STREAMS)[number];

export const NAS_STREAM_KEY: Record<NasIngestStream, string> = {
  nas_events: NAS_KEYS.events,
  nas_files: NAS_KEYS.files,
};

/** Stream 一筆 NAS Syslog。raw 為 null 代表待處理條目已被 XTRIM 修剪 */
export interface NasRawEntry {
  id: string;
  host: string;
  receivedAt: string;
  raw: string | null;
}

export interface NasStreamGap {
  type: NasIngestStream;
  kind: 'pending-trimmed' | 'undelivered-trimmed';
  from: string;
  to: string;
  missed: number | null;
}

export interface NasStreamInspect {
  stream: NasIngestStream;
  /** 目前 Stream 總筆數 */
  length: number;
  /** 已送達未 ACK 筆數 */
  pending: number;
  /** 尚未送達給 consumer group 的筆數 */
  lag: number;
  /** 待處理總筆數(pending + lag) */
  unprocessed: number;
  /** 最舊未處理訊息的年齡(毫秒;全部消化完成為 0) */
  oldestUnprocessedAgeMs: number;
  /** 偵測到的遺漏區間(無則 null) */
  gap: NasStreamGap | null;
}

export interface NasIngestRedis {
  ensureGroup(s: NasIngestStream): Promise<boolean>;
  readPending(s: NasIngestStream, after: string, count: number): Promise<NasRawEntry[]>;
  readNew(streams: readonly NasIngestStream[], count: number, blockMs: number): Promise<Partial<Record<NasIngestStream, NasRawEntry[]>>>;
  ack(s: NasIngestStream, ids: readonly string[]): Promise<void>;
  inspectStream(s: NasIngestStream, nowMs?: number): Promise<NasStreamInspect>;
  pushGap(g: NasStreamGap & { detectedAt: string }): Promise<void>;
  quit(): Promise<void>;
}

export type NasIngestRedisClient = Pick<
  Redis,
  'xgroup' | 'xreadgroup' | 'xack' | 'xinfo' | 'xpending' | 'xrange' | 'lpush' | 'ltrim' | 'hget' | 'hset' | 'quit'
>;

const toObject = (arr: unknown[]): Record<string, unknown> => {
  const o: Record<string, unknown> = {};
  for (let i = 0; i + 1 < arr.length; i += 2) o[String(arr[i])] = arr[i + 1];
  return o;
};

const message = (e: unknown) => String((e as Error)?.message ?? e);
const num = (v: unknown): number | null => (v === null || v === undefined || v === '' || !Number.isFinite(Number(v)) ? null : Number(v));
const streamIdMs = (id: string | null | undefined): number | null => {
  if (!id || id === '0-0') return null;
  const ms = Number(id.split('-', 1)[0]);
  return Number.isFinite(ms) && ms > 0 ? ms : null;
};

type XReadReply = [string, [string, string[] | null][]][] | null;

function parseNasEntries(rows: [string, string[] | null][]): NasRawEntry[] {
  return rows.map(([id, f]) => {
    if (!f) return { id, host: '', receivedAt: '', raw: null };
    let host = '';
    let receivedAt = '';
    let raw: string | null = null;
    for (let i = 0; i + 1 < f.length; i += 2) {
      const k = f[i];
      const v = f[i + 1] ?? '';
      if (k === 'host') host = v;
      else if (k === 'receivedAt') receivedAt = v;
      else if (k === 'raw') raw = v;
    }
    return { id, host, receivedAt, raw: raw ?? '' };
  });
}

/**
 * 純函式:計算單一 NAS Stream 的待處理筆數、最舊未處理年齡與遺漏區間(方便單元測試)。
 */
export function evaluateNasStreamState(
  stream: NasIngestStream,
  info: { firstId: string | null; length: number; entriesAdded: number | null },
  group: { lastDelivered: string; entriesRead: number | null; pending: number; lag: number | null },
  pendingInfo: { count: number; minId: string | null },
  firstUndeliveredId: string | null,
  base: number,
  nowMs: number,
): { inspect: NasStreamInspect; newBase: number | null } {
  const first = info.firstId;
  let gap: NasStreamGap | null = null;
  let newBase: number | null = null;

  if (pendingInfo.count > 0 && pendingInfo.minId && (!first || compareId(pendingInfo.minId, first) < 0)) {
    gap = { type: stream, kind: 'pending-trimmed', from: pendingInfo.minId, to: first ?? '+', missed: null };
  } else if (group.lastDelivered !== '0-0' && first && compareId(group.lastDelivered, first) < 0) {
    if (info.entriesAdded === null || group.entriesRead === null) {
      gap = { type: stream, kind: 'undelivered-trimmed', from: group.lastDelivered, to: first, missed: null };
    } else {
      const total = info.entriesAdded - group.entriesRead - info.length;
      const b = total < base ? 0 : base;
      const missed = total - b;
      if (missed > 0) {
        gap = { type: stream, kind: 'undelivered-trimmed', from: group.lastDelivered, to: first, missed };
        newBase = total;
      } else if (b !== base) {
        newBase = b;
      }
    }
  }

  const pending = Math.max(0, pendingInfo.count);
  const lag = group.lag !== null && group.lag >= 0 ? group.lag : firstUndeliveredId ? 1 : 0;
  const unprocessed = pending + lag;

  // 最舊未處理訊息年齡:比較待處理最小 ID 與第一筆未送達 ID
  let oldestMs: number | null = null;
  if (pending > 0) {
    const pm = streamIdMs(pendingInfo.minId);
    if (pm !== null) oldestMs = pm;
  }
  if (firstUndeliveredId) {
    const um = streamIdMs(firstUndeliveredId);
    if (um !== null && (oldestMs === null || um < oldestMs)) oldestMs = um;
  }
  const oldestUnprocessedAgeMs = oldestMs !== null ? Math.max(0, nowMs - oldestMs) : 0;

  return {
    inspect: {
      stream,
      length: Math.max(0, info.length),
      pending,
      lag,
      unprocessed,
      oldestUnprocessedAgeMs,
      gap,
    },
    newBase,
  };
}

export function createNasIngestRedis(client: NasIngestRedisClient, reader: NasIngestRedisClient = client): NasIngestRedis {
  async function ensureGroup(s: NasIngestStream): Promise<boolean> {
    try {
      await client.xgroup('CREATE', NAS_STREAM_KEY[s], GROUP, '0', 'MKSTREAM');
      return true;
    } catch (e) {
      if (/BUSYGROUP/.test(message(e))) return false;
      throw e;
    }
  }

  async function withGroup<T>(streams: readonly NasIngestStream[], fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (e) {
      if (!/NOGROUP/.test(message(e))) throw e;
      for (const s of streams) await ensureGroup(s);
      return fn();
    }
  }

  return {
    ensureGroup,

    async readPending(s, after, count) {
      const res = (await withGroup([s], () =>
        reader.xreadgroup('GROUP', GROUP, CONSUMER, 'COUNT', count, 'STREAMS', NAS_STREAM_KEY[s], after),
      )) as XReadReply;
      return parseNasEntries(res?.[0]?.[1] ?? []);
    },

    async readNew(streams, count, blockMs) {
      if (!streams.length) return {};
      const res = (await withGroup(streams, () =>
        reader.xreadgroup(
          'GROUP',
          GROUP,
          CONSUMER,
          'COUNT',
          count,
          'BLOCK',
          blockMs,
          'STREAMS',
          ...streams.map((s) => NAS_STREAM_KEY[s]),
          ...streams.map(() => '>'),
        ),
      )) as XReadReply;
      const out: Partial<Record<NasIngestStream, NasRawEntry[]>> = {};
      for (const [key, rows] of res ?? []) {
        const s = streams.find((x) => NAS_STREAM_KEY[x] === key);
        if (s) out[s] = parseNasEntries(rows);
      }
      return out;
    },

    async ack(s, ids) {
      if (ids.length) await client.xack(NAS_STREAM_KEY[s], GROUP, ...ids);
    },

    async inspectStream(s, nowMs = Date.now()) {
      const key = NAS_STREAM_KEY[s];
      let info: Record<string, unknown>;
      try {
        info = toObject((await client.xinfo('STREAM', key)) as unknown[]);
      } catch (e) {
        if (/no such key/i.test(message(e))) {
          return { stream: s, length: 0, pending: 0, lag: 0, unprocessed: 0, oldestUnprocessedAgeMs: 0, gap: null };
        }
        throw e;
      }
      const groups = ((await client.xinfo('GROUPS', key)) as unknown[][]).map(toObject);
      const g = groups.find((x) => x.name === GROUP);
      if (!g) {
        return { stream: s, length: Number(info.length ?? 0), pending: 0, lag: 0, unprocessed: 0, oldestUnprocessedAgeMs: 0, gap: null };
      }
      const p = (await client.xpending(key, GROUP)) as [number, string | null, string | null, unknown];
      const base = Number((await client.hget(INGEST_KEYS.gapBase, s)) ?? 0) || 0;
      const lastDelivered = String(g['last-delivered-id'] ?? '0-0');
      const lagVal = num(g.lag);
      const lastId = (info['last-entry'] as [string, unknown] | null | undefined)?.[0] ?? null;

      // 只要有尚未送達的條目,抓第一筆未送達 ID 計算最舊未處理年齡
      let firstUndeliveredId: string | null = null;
      if ((lagVal !== null && lagVal > 0) || (lastId && compareId(lastDelivered, lastId) < 0)) {
        const start = lastDelivered === '0-0' ? '-' : `(${lastDelivered}`;
        const nextRows = (await client.xrange(key, start, '+', 'COUNT', 1)) as [string, string[]][];
        firstUndeliveredId = nextRows?.[0]?.[0] ?? null;
      }

      const r = evaluateNasStreamState(
        s,
        {
          firstId: (info['first-entry'] as [string, unknown] | null | undefined)?.[0] ?? null,
          length: Number(info.length ?? 0),
          entriesAdded: num(info['entries-added']),
        },
        {
          lastDelivered,
          entriesRead: num(g['entries-read']),
          pending: Number(g.pending ?? 0),
          lag: lagVal,
        },
        { count: Number(p[0] ?? 0), minId: p[1] ?? null },
        firstUndeliveredId,
        base,
        nowMs,
      );
      if (r.newBase !== null) await client.hset(INGEST_KEYS.gapBase, s, String(r.newBase));
      return r.inspect;
    },

    async pushGap(g) {
      await client.lpush(INGEST_KEYS.gaps, JSON.stringify(g));
      await client.ltrim(INGEST_KEYS.gaps, 0, GAPS_MAX - 1);
    },

    async quit() {
      await client.quit().catch(() => undefined);
      if (reader !== client) await reader.quit().catch(() => undefined);
    },
  };
}

/** 兩條連線:XREADGROUP BLOCK 佔住 reader,ACK / inspect / gap 走 client */
export function connectNasIngestRedis(url: string, onError: (e: Error) => void): NasIngestRedis {
  const opts = { maxRetriesPerRequest: 2, connectTimeout: 5_000 };
  const client = new Redis(url, opts);
  const reader = new Redis(url, opts);
  client.on('error', onError);
  reader.on('error', onError);
  return createNasIngestRedis(client, reader);
}
