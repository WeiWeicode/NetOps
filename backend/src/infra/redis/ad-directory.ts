/**
 * netops-api 讀寫 AD 目錄快照 Redis Stream 與「立即同步」旗標(AO-2c;docs/AD-OBJECT-VPN-PLAN.md §4.2、§5.1、§8)。
 * 鍵一律沿用 infra/redis/ad-receiver.ts 的 AD_KEYS(AGENT.md §7.2):
 *   - netops:ad:dir                         Stream(consumer group dir-writer,單一容器 api-1)
 *   - netops:ad:dir:resync:{domain}         一次性立即同步旗標(TTL 10 分鐘,由 receiver 心跳原子消耗)
 *   - netops:ad:dir:resync:cooldown:{domain} 立即同步冷卻鍵(預設 5 分鐘 = 300 秒)
 *
 * 連線分離(同 ingest.ts):readNew 使用阻塞式 XREADGROUP BLOCK,獨立一條連線避免卡住 API 的 requestResync / ack。
 */
import { Redis } from 'ioredis';
import { AD_KEYS } from './ad-receiver.js';

export const AD_DIR_GROUP = 'dir-writer';
/** 單一容器、單一 consumer(AGENT.md §7.3) */
export const AD_DIR_CONSUMER = 'api-1';
/** 立即同步旗標 TTL(秒):DC 離線時不永久殘留 */
export const AD_DIR_RESYNC_TTL_SECONDS = 600;
/** 立即同步預設冷卻時間(秒;§4.2 第 5 點、§8:5 分鐘) */
export const AD_DIR_RESYNC_COOLDOWN_SECONDS = 300;

export interface AdDirRawEntry {
  id: string;
  /** data 為 null 表示該 pending 條目已被 XTRIM 修剪 */
  data: string | null;
}

export interface DirectoryResyncRequestResult {
  accepted: boolean;
  /** 冷卻中回剩餘秒數(>= 1);接受時為 0 */
  retryAfterSec: number;
}

export interface DirectoryResyncState {
  pending: boolean;
  cooldownRemainingSec: number;
}

export interface AdDirectoryRedis {
  /** 建立 consumer group(從 0 開始,首次啟用可讀到既有 Stream 條目);已存在則回 false */
  ensureGroup(): Promise<boolean>;
  /** 讀取本 consumer 尚未 XACK 的 pending 條目(程序重啟後接續用);不阻塞 */
  readPending(after: string, count: number): Promise<AdDirRawEntry[]>;
  /** 讀取新條目(>),最多阻塞 blockMs */
  readNew(count: number, blockMs: number): Promise<AdDirRawEntry[]>;
  /** 套用或丟棄寫入 DB 後才 XACK */
  ack(ids: readonly string[]): Promise<void>;
  /** 原子檢查冷卻並設定立即同步旗標 */
  requestResync(domain: string, cooldownSec?: number, flagTtlSec?: number): Promise<DirectoryResyncRequestResult>;
  /** 查詢網域立即同步待執行與冷卻剩餘秒數 */
  getResyncState(domain: string): Promise<DirectoryResyncState>;
  close(): Promise<void>;
}

/**
 * 原子檢查冷卻並設定立即同步旗標:
 * KEYS: 1 cooldown 鍵、2 resync 旗標鍵
 * ARGV: 1 cooldownSec、2 flagTtlSec
 */
const REQUEST_RESYNC_LUA = `
local ttl = redis.call('TTL', KEYS[1])
if ttl and ttl > 0 then
  return {0, ttl}
end
redis.call('SET', KEYS[1], '1', 'EX', ARGV[1])
redis.call('SET', KEYS[2], '1', 'EX', ARGV[2])
return {1, 0}
`;

export type AdDirectoryRedisClient = Pick<Redis, 'xgroup' | 'xreadgroup' | 'xack' | 'exists' | 'ttl' | 'quit'> & {
  defineCommand?: Redis['defineCommand'];
  adDirRequestResync?(numKeys: number, cooldownKey: string, flagKey: string, cooldownSec: number, flagTtlSec: number): Promise<[number, number]>;
};

type XReadReply = [string, [string, string[] | null][]][] | null;

const message = (e: unknown) => String((e as Error)?.message ?? e);

function parseEntries(rows: [string, string[] | null][]): AdDirRawEntry[] {
  return rows.map(([id, fields]) => {
    if (!fields) return { id, data: null };
    const idx = fields.indexOf('d');
    return { id, data: idx >= 0 ? (fields[idx + 1] ?? '') : '' };
  });
}

export function createAdDirectoryRedis(client: AdDirectoryRedisClient, reader: AdDirectoryRedisClient = client): AdDirectoryRedis {
  if (typeof client.adDirRequestResync !== 'function' && typeof client.defineCommand === 'function') {
    client.defineCommand('adDirRequestResync', { lua: REQUEST_RESYNC_LUA });
  }

  async function ensureGroup(): Promise<boolean> {
    try {
      await client.xgroup('CREATE', AD_KEYS.directory, AD_DIR_GROUP, '0', 'MKSTREAM');
      return true;
    } catch (e) {
      if (/BUSYGROUP/.test(message(e))) return false;
      throw e;
    }
  }

  async function withGroup<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (e) {
      if (!/NOGROUP/.test(message(e))) throw e;
      await ensureGroup();
      return fn();
    }
  }

  return {
    ensureGroup,

    async readPending(after, count) {
      const reply = await withGroup(
        () =>
          client.xreadgroup('GROUP', AD_DIR_GROUP, AD_DIR_CONSUMER, 'COUNT', count, 'STREAMS', AD_KEYS.directory, after) as Promise<XReadReply>,
      );
      if (!reply || !reply.length) return [];
      return parseEntries(reply[0]![1]);
    },

    async readNew(count, blockMs) {
      const reply = await withGroup(
        () =>
          reader.xreadgroup(
            'GROUP',
            AD_DIR_GROUP,
            AD_DIR_CONSUMER,
            'COUNT',
            count,
            'BLOCK',
            blockMs,
            'STREAMS',
            AD_KEYS.directory,
            '>',
          ) as Promise<XReadReply>,
      );
      if (!reply || !reply.length) return [];
      return parseEntries(reply[0]![1]);
    },

    async ack(ids) {
      if (!ids.length) return;
      await client.xack(AD_KEYS.directory, AD_DIR_GROUP, ...ids);
    },

    async requestResync(domain, cooldownSec = AD_DIR_RESYNC_COOLDOWN_SECONDS, flagTtlSec = AD_DIR_RESYNC_TTL_SECONDS) {
      const [accepted, retryAfter] = await client.adDirRequestResync!(
        2,
        AD_KEYS.directoryResyncCooldown(domain),
        AD_KEYS.directoryResync(domain),
        cooldownSec,
        flagTtlSec,
      );
      return Number(accepted) === 1
        ? { accepted: true, retryAfterSec: 0 }
        : { accepted: false, retryAfterSec: Math.max(1, Number(retryAfter) || 1) };
    },

    async getResyncState(domain) {
      const [pending, ttl] = await Promise.all([
        client.exists(AD_KEYS.directoryResync(domain)),
        client.ttl(AD_KEYS.directoryResyncCooldown(domain)),
      ]);
      return {
        pending: Number(pending) === 1,
        cooldownRemainingSec: ttl > 0 ? ttl : 0,
      };
    },

    async close() {
      await client.quit().catch(() => undefined);
      if (reader !== client) await reader.quit().catch(() => undefined);
    },
  };
}

export function connectAdDirectoryRedis(url: string): AdDirectoryRedis {
  const opts = {
    enableOfflineQueue: false,
    maxRetriesPerRequest: 1,
    connectTimeout: 3000,
    retryStrategy: (t: number) => Math.min(t * 500, 5000),
  };
  const client = new Redis(url, { ...opts, commandTimeout: 5000 });
  // reader 專做 XREADGROUP BLOCK,不設短 commandTimeout 以免阻塞等待誤觸逾時
  const reader = new Redis(url, opts);
  client.on('error', () => undefined);
  reader.on('error', () => undefined);
  return createAdDirectoryRedis(client, reader);
}
