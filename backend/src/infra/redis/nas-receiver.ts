/**
 * netops-nas-receiver 用的 Redis 存取(NS-5;docs/NAS-SYSLOG-PLAN.md §4.1、ARCHITECTURE D53)。鍵只在這裡組(AGENT.md §7.2)。
 *
 *   netops:nas:log:events         Stream,檔案日誌以外的原始 Syslog(欄位 host、receivedAt、raw);MINID ~ 2 天 + MAXLEN ~ 上限保護記憶體
 *   netops:nas:log:files          Stream,檔案傳輸日誌原始 Syslog(欄位 host、receivedAt、raw);MINID ~ 2 小時(NQ4) + MAXLEN ~ 上限保護記憶體
 *   netops:nas:status:{host}      Hash,白名單主機狀態(lastReceivedAt、received、receivedEvents、receivedFiles、truncated、dropped、rateLimited、redisErrors、connections)
 *   netops:nas:hosts              Set,曾送過的白名單 NAS 主機名稱(下線由維運以 redis-cli 清除)
 *   netops:nas:status:_dropped    Hash,固定鍵:不在白名單的主機名稱不可用來組鍵(攻擊者可控),所有非白名單與全域層級的丟棄 / 連線數記在這裡
 */
import { Redis } from 'ioredis';

/** events Stream 保留 2 天(§4.1、§4.3) */
export const NAS_EVENTS_RETENTION_MS = 2 * 86_400_000;
/** files Stream 保留 2 小時(NQ4、§4.1、§4.3) */
export const NAS_FILES_RETENTION_MS = 2 * 3_600_000;

export const DEFAULT_NAS_EVENTS_MAXLEN = 500_000;
export const DEFAULT_NAS_FILES_MAXLEN = 200_000;

export const NAS_KEYS = {
  events: 'netops:nas:log:events',
  files: 'netops:nas:log:files',
  /** 只允許傳入已通過白名單驗證的正規化主機名稱 */
  status: (allowedHost: string) => `netops:nas:status:${allowedHost}`,
  hosts: 'netops:nas:hosts',
  /** 固定鍵:非白名單主機與連線層級丟棄計數 */
  dropped: 'netops:nas:status:_dropped',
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

export type NasHostDropReason = 'rateLimited' | 'redisError';
export type NasGlobalDropReason = 'unallowedHost' | 'malformed' | 'connLimit' | 'tlsError' | 'rateLimited' | 'redisError';

export interface NasReceiverRedis {
  writeMessage(input: NasStreamWriteInput): Promise<void>;
  recordHostDrop(allowedHost: string, reason: NasHostDropReason, nowIso: string): Promise<void>;
  recordGlobalDrop(reason: NasGlobalDropReason, nowIso: string): Promise<void>;
  adjustHostConnections(allowedHost: string, delta: 1 | -1): Promise<void>;
  setGlobalConnections(count: number): Promise<void>;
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

/** 調整主機連線數,確保不小於 0。KEYS: 1=status Hash; ARGV: 1=delta */
const ADJUST_CONN_LUA = `
local cur = tonumber(redis.call('HGET', KEYS[1], 'connections') or '0')
local nextVal = cur + tonumber(ARGV[1])
if nextVal < 0 then nextVal = 0 end
redis.call('HSET', KEYS[1], 'connections', tostring(nextVal))
return nextVal
`;

type Client = Redis & {
  nasWriteMessage(numKeys: number, ...args: (string | number)[]): Promise<number>;
  nasAdjustConn(numKeys: number, key: string, delta: number): Promise<number>;
};

export function createNasReceiverRedis(redis: Redis, opts: NasReceiverRedisOptions = {}): NasReceiverRedis {
  const eventsMaxLen = opts.eventsMaxLen ?? DEFAULT_NAS_EVENTS_MAXLEN;
  const filesMaxLen = opts.filesMaxLen ?? DEFAULT_NAS_FILES_MAXLEN;
  const r = redis as Client;
  if (typeof r.nasWriteMessage !== 'function') r.defineCommand('nasWriteMessage', { lua: WRITE_MESSAGE_LUA });
  if (typeof r.nasAdjustConn !== 'function') r.defineCommand('nasAdjustConn', { lua: ADJUST_CONN_LUA });

  return {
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

    async recordHostDrop(allowedHost, reason, nowIso) {
      const key = NAS_KEYS.status(allowedHost);
      const field = reason === 'rateLimited' ? 'rateLimited' : 'redisErrors';
      const res = await r
        .multi()
        .hincrby(key, 'dropped', 1)
        .hincrby(key, field, 1)
        .hset(key, 'lastDroppedAt', nowIso)
        .exec();
      const err = res?.find(([e]) => e)?.[0];
      if (err) throw err;
    },

    async recordGlobalDrop(reason, nowIso) {
      const key = NAS_KEYS.dropped;
      const res = await r
        .multi()
        .hincrby(key, 'dropped', 1)
        .hincrby(key, reason, 1)
        .hset(key, 'lastDroppedAt', nowIso)
        .exec();
      const err = res?.find(([e]) => e)?.[0];
      if (err) throw err;
    },

    async adjustHostConnections(allowedHost, delta) {
      await r.nasAdjustConn(1, NAS_KEYS.status(allowedHost), delta);
    },

    async setGlobalConnections(count) {
      await r.hset(NAS_KEYS.dropped, 'activeConnections', String(Math.max(0, count)));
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
