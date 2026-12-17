/**
 * netops-nas-receiver 用的 Redis 存取(NS-5;docs/NAS-SYSLOG-PLAN.md §4.1、ARCHITECTURE D53)。鍵只在這裡組(AGENT.md §7.2)。
 *
 *   netops:nas:log:events         Stream,檔案日誌以外的原始 Syslog(欄位 host、receivedAt、raw);MINID ~ 2 天 + MAXLEN ~ 上限保護記憶體
 *   netops:nas:log:files          Stream,檔案傳輸日誌原始 Syslog(欄位 host、receivedAt、raw);MINID ~ 2 小時(NQ4) + MAXLEN ~ 上限保護記憶體
 *   netops:nas:status:{host}      Hash,白名單主機狀態(lastReceivedAt、received、receivedEvents、receivedFiles、truncated、dropped、rateLimited、redisErrors、connections)
 *   netops:nas:hosts              Set,曾送過的白名單 NAS 主機名稱(下線由維運以 redis-cli 清除)
 *   netops:nas:status:_dropped    Hash,固定鍵:不在白名單的主機名稱不可用來組鍵(攻擊者可控),所有非白名單與全域層級的丟棄 / 連線數記在這裡
 *   netops:nas:status:_mirror     Hash,固定鍵:正式區背景轉送測試區的累計統計(sent、failed、dropped、retried、queuedItems、queuedBytes、updatedAt)
 */
import { Redis } from 'ioredis';

/** events Stream 保留 2 天(§4.1、§4.3) */
export const NAS_EVENTS_RETENTION_MS = 2 * 86_400_000;
/** files Stream 保留 2 小時(NQ4、§4.1、§4.3) */
export const NAS_FILES_RETENTION_MS = 2 * 3_600_000;

/**
 * 預設 MAXLEN(以最壞情況單筆 8 KB + 200 B 計算,兩條合計 30,000 筆 ≈ 251.8 MB ≤ 256 MB 預算,
 * 避免塞爆共用 2 GB noeviction 的 netops-redis;現況 events 2 天約 4,000 筆、files 2 小時約 1,300 筆)
 */
export const DEFAULT_NAS_EVENTS_MAXLEN = 15_000;
export const DEFAULT_NAS_FILES_MAXLEN = 15_000;
/** 預估單筆 Stream 條目開銷(host + receivedAt + Stream 結構開銷) */
export const NAS_STREAM_ENTRY_OVERHEAD_BYTES = 200;
/** NAS 兩條 Stream 最壞情況的 Redis 記憶體預算上限預設 256 MiB */
export const DEFAULT_NAS_REDIS_BUDGET_BYTES = 256 * 1024 * 1024;

export const NAS_KEYS = {
  events: 'netops:nas:log:events',
  files: 'netops:nas:log:files',
  /** 只允許傳入已通過白名單驗證的正規化主機名稱 */
  status: (allowedHost: string) => `netops:nas:status:${allowedHost}`,
  hosts: 'netops:nas:hosts',
  /** 固定鍵:非白名單主機與連線層級丟棄計數 */
  dropped: 'netops:nas:status:_dropped',
  /** 固定鍵:正式區背景轉送測試區統計 */
  mirror: 'netops:nas:status:_mirror',
} as const;

export type NasStreamKind = 'events' | 'files';

export interface NasStreamWriteInput {
  stream: NasStreamKind;
  /** 已通過白名單驗證的正規化主機名稱 */
  host: string;
  /** ISO 8601 含時區 */
  receivedAt: string;
  raw: string;
  truncated: boolean;
  /** 測試或呼叫端可傳入當前時間(毫秒) */
  nowMs?: number;
}

export type NasHostDropReason = 'rateLimited' | 'redisError' | 'backpressureTimeout';
export type NasGlobalDropReason = 'unallowedHost' | 'malformed' | 'connLimit' | 'tlsError' | 'rateLimited' | 'redisError';

export interface NasHostBackpressureDelta {
  /** 目前該主機是否有任一連線處於背壓暫停中 */
  paused: boolean;
  /** 本次批次累加的背壓暫停毫秒數 */
  pausedMsDelta: number;
}

export interface NasMirrorRedisStats {
  sent: number;
  failed: number;
  dropped: number;
  retried: number;
  queuedItems: number;
  queuedBytes: number;
  updatedAt: string;
}

export interface NasReceiverRedis {
  /** 等待 Redis 連線進入 ready 狀態(避免 enableOfflineQueue: false 時啟動立刻 ping 失敗;M1) */
  waitReady(timeoutMs?: number): Promise<void>;
  writeMessage(input: NasStreamWriteInput): Promise<void>;
  /** 批次寫入單一白名單主機的累計丟棄數、目前連線數與背壓暫停狀態(M2 / A1) */
  flushHostStatus(
    allowedHost: string,
    deltas: Partial<Record<NasHostDropReason, number>>,
    lastDroppedAt: string | null,
    connections: number | null,
    backpressure?: NasHostBackpressureDelta | null,
  ): Promise<void>;
  /** 批次寫入全域丟棄鍵(_dropped)與目前全域連線數(M2) */
  flushGlobalStatus(
    deltas: Partial<Record<NasGlobalDropReason, number>>,
    lastDroppedAt: string | null,
    activeConnections: number,
  ): Promise<void>;
  /**
   * 啟動時把各白名單主機狀態 Hash 的 paused 旗標寫回 0(上一個行程背壓暫停中被停止時,旗標會殘留成 1)。
   * 只更新已存在的狀態 Hash,不替從未送過 log 的主機建立空的狀態鍵。
   */
  resetPausedFlags(allowedHosts: readonly string[]): Promise<void>;
  /** 寫入正式區轉送統計到固定鍵 netops:nas:status:_mirror(建議 5) */
  writeMirrorStats(stats: NasMirrorRedisStats): Promise<void>;
  ping(): Promise<void>;
  quit(): Promise<void>;
}

export interface NasReceiverRedisOptions {
  eventsMaxLen?: number;
  filesMaxLen?: number;
}

/**
 * 原子寫入 Stream + 時間修剪(MINID ~) + 筆數上限修剪(MAXLEN ~) + 更新主機狀態 Hash + 加入 hosts Set。
 * KEYS: 1=Stream, 2=status Hash, 3=hosts Set
 * ARGV: 1=minId, 2=maxLen, 3=host, 4=receivedAt, 5=raw, 6=streamKind, 7=truncated('0'|'1')
 */
const WRITE_MESSAGE_LUA = `
redis.call('XADD', KEYS[1], 'MINID', '~', ARGV[1], '*', 'host', ARGV[3], 'receivedAt', ARGV[4], 'raw', ARGV[5])
local maxLen = tonumber(ARGV[2])
if maxLen and maxLen > 0 then
  redis.call('XTRIM', KEYS[1], 'MAXLEN', '~', maxLen)
end
redis.call('HSET', KEYS[2], 'lastReceivedAt', ARGV[4])
redis.call('HINCRBY', KEYS[2], 'received', 1)
if ARGV[6] == 'files' then
  redis.call('HINCRBY', KEYS[2], 'receivedFiles', 1)
else
  redis.call('HINCRBY', KEYS[2], 'receivedEvents', 1)
end
if ARGV[7] == '1' then
  redis.call('HINCRBY', KEYS[2], 'truncated', 1)
end
redis.call('SADD', KEYS[3], ARGV[3])
return 1
`;

/** KEYS[1]=status Hash;Hash 存在才把 paused 寫回 0 */
const RESET_PAUSED_LUA = `
if redis.call('EXISTS', KEYS[1]) == 1 then
  redis.call('HSET', KEYS[1], 'paused', '0')
  return 1
end
return 0
`;

type Client = Redis & {
  nasWriteMessage(numKeys: number, ...args: (string | number)[]): Promise<number>;
  nasResetPaused(numKeys: number, ...args: (string | number)[]): Promise<number>;
};

export function createNasReceiverRedis(redis: Redis, opts: NasReceiverRedisOptions = {}): NasReceiverRedis {
  const eventsMaxLen = opts.eventsMaxLen ?? DEFAULT_NAS_EVENTS_MAXLEN;
  const filesMaxLen = opts.filesMaxLen ?? DEFAULT_NAS_FILES_MAXLEN;
  const r = redis as Client;
  if (typeof r.nasWriteMessage !== 'function') r.defineCommand('nasWriteMessage', { lua: WRITE_MESSAGE_LUA });
  if (typeof r.nasResetPaused !== 'function') r.defineCommand('nasResetPaused', { lua: RESET_PAUSED_LUA });

  return {
    waitReady(timeoutMs = 10_000) {
      if (r.status === 'ready') return Promise.resolve();
      return new Promise<void>((resolve, reject) => {
        let settled = false;
        const cleanup = () => {
          clearTimeout(timer);
          r.off('ready', onReady);
          r.off('end', onEnd);
        };
        const onReady = () => {
          if (settled) return;
          settled = true;
          cleanup();
          resolve();
        };
        const onEnd = () => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(new Error('Redis 連線在就緒前已關閉'));
        };
        const timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(new Error(`等待 Redis 就緒逾時(${timeoutMs} ms)`));
        }, timeoutMs);

        r.once('ready', onReady);
        r.once('end', onEnd);
      });
    },

    async writeMessage(input) {
      const nowMs = input.nowMs ?? Date.now();
      const retentionMs = input.stream === 'files' ? NAS_FILES_RETENTION_MS : NAS_EVENTS_RETENTION_MS;
      const minId = String(Math.max(0, nowMs - retentionMs));
      const maxLen = input.stream === 'files' ? filesMaxLen : eventsMaxLen;
      const streamKey = input.stream === 'files' ? NAS_KEYS.files : NAS_KEYS.events;

      await r.nasWriteMessage(
        3,
        streamKey,
        NAS_KEYS.status(input.host),
        NAS_KEYS.hosts,
        minId,
        maxLen,
        input.host,
        input.receivedAt,
        input.raw,
        input.stream,
        input.truncated ? '1' : '0',
      );
    },

    async flushHostStatus(allowedHost, deltas, lastDroppedAt, connections, backpressure) {
      const key = NAS_KEYS.status(allowedHost);
      const m = r.multi();
      let hasOp = false;
      let totalDropped = 0;

      const rateLimited = deltas.rateLimited ?? 0;
      if (rateLimited > 0) {
        m.hincrby(key, 'rateLimited', rateLimited);
        totalDropped += rateLimited;
        hasOp = true;
      }
      const redisError = deltas.redisError ?? 0;
      if (redisError > 0) {
        m.hincrby(key, 'redisErrors', redisError);
        totalDropped += redisError;
        hasOp = true;
      }
      const bpTimeout = deltas.backpressureTimeout ?? 0;
      if (bpTimeout > 0) {
        m.hincrby(key, 'droppedBackpressureTimeout', bpTimeout);
        totalDropped += bpTimeout;
        hasOp = true;
      }
      if (totalDropped > 0) {
        m.hincrby(key, 'dropped', totalDropped);
        if (lastDroppedAt) m.hset(key, 'lastDroppedAt', lastDroppedAt);
      }
      if (connections !== null) {
        m.hset(key, 'connections', String(Math.max(0, connections)));
        hasOp = true;
      }
      if (backpressure) {
        m.hset(key, 'paused', backpressure.paused ? '1' : '0');
        hasOp = true;
        const ms = Math.max(0, Math.round(backpressure.pausedMsDelta));
        if (ms > 0) {
          m.hincrby(key, 'pausedMs', ms);
        }
      }
      if (!hasOp) return;
      const res = await m.exec();
      const err = res?.find(([e]) => e)?.[0];
      if (err) throw err;
    },

    async flushGlobalStatus(deltas, lastDroppedAt, activeConnections) {
      const key = NAS_KEYS.dropped;
      const m = r.multi();
      let totalDropped = 0;

      for (const reason of ['unallowedHost', 'malformed', 'connLimit', 'tlsError', 'rateLimited', 'redisError'] as const) {
        const n = deltas[reason] ?? 0;
        if (n > 0) {
          m.hincrby(key, reason, n);
          totalDropped += n;
        }
      }
      if (totalDropped > 0) {
        m.hincrby(key, 'dropped', totalDropped);
        if (lastDroppedAt) m.hset(key, 'lastDroppedAt', lastDroppedAt);
      }
      m.hset(key, 'activeConnections', String(Math.max(0, activeConnections)));
      const res = await m.exec();
      const err = res?.find(([e]) => e)?.[0];
      if (err) throw err;
    },

    async resetPausedFlags(allowedHosts) {
      for (const h of new Set(allowedHosts)) {
        await r.nasResetPaused(1, NAS_KEYS.status(h));
      }
    },

    async writeMirrorStats(stats) {
      await r.hset(NAS_KEYS.mirror, {
        sent: String(stats.sent),
        failed: String(stats.failed),
        dropped: String(stats.dropped),
        retried: String(stats.retried),
        queuedItems: String(stats.queuedItems),
        queuedBytes: String(stats.queuedBytes),
        updatedAt: stats.updatedAt,
      });
    },

    async ping() {
      await r.ping();
    },

    async quit() {
      await r.quit().catch(() => undefined);
    },
  };
}

/** Redis 斷線時快速失敗,不在 ioredis 內部無限排隊 */
export function connectNasReceiverRedis(
  url: string,
  onError: (e: Error) => void,
  opts: NasReceiverRedisOptions = {},
): NasReceiverRedis {
  const redis = new Redis(url, { maxRetriesPerRequest: 1, connectTimeout: 5_000, enableOfflineQueue: false });
  redis.on('error', onError);
  return createNasReceiverRedis(redis, opts);
}
