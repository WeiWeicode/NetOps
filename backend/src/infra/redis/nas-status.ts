/**
 * netops-api 讀取群暉 NAS Syslog 接收狀態與 ingest 心跳的唯讀 Redis 存取(NS-8;docs/NAS-SYSLOG-PLAN.md §4.1、§6.2)。
 * 鍵沿用 nas-receiver.ts 的 NAS_KEYS 與 ingest.ts 的 INGEST_KEYS(AGENT.md §7.2):
 *   - 僅讀取主機狀態、全域丟棄數、正式區轉送統計、ingest 心跳的 NAS 欄位與 NAS 遺漏區間
 *   - 不暴露 Redis 鍵名與實體路徑;不回傳任何帳號或訊息原文
 */
import { Redis } from 'ioredis';
import { INGEST_KEYS } from './ingest.js';
import { NAS_KEYS } from './nas-receiver.js';

/** 最多列幾台 NAS 主機(防止 Set 異常過大) */
export const NAS_STATUS_MAX_HOSTS = 100;
const HOST_RE = /^[A-Za-z0-9._-]{1,64}$/;

export interface NasHostStatusRaw {
  host: string;
  fields: Record<string, string>;
}

export interface NasStatusSnapshotRaw {
  hosts: NasHostStatusRaw[];
  dropped: Record<string, string>;
  mirror: Record<string, string>;
  ingestHeartbeat: Record<string, string>;
  ingestGaps: string[];
}

export interface NasStatusRedis {
  /** 讀取 NAS 接收端與 ingest 寫入端狀態快照 */
  readStatus(): Promise<NasStatusSnapshotRaw>;
  close(): Promise<void>;
}

export type NasStatusClient = Pick<Redis, 'smembers' | 'hgetall' | 'lrange' | 'quit'>;

export function createNasStatusRedis(client: NasStatusClient): NasStatusRedis {
  return {
    async readStatus(): Promise<NasStatusSnapshotRaw> {
      const names = (await client.smembers(NAS_KEYS.hosts))
        .filter((h) => HOST_RE.test(h) && h !== '_dropped' && h !== '_mirror')
        .sort()
        .slice(0, NAS_STATUS_MAX_HOSTS);
      const hosts: NasHostStatusRaw[] = [];
      for (const host of names) {
        hosts.push({ host, fields: await client.hgetall(NAS_KEYS.status(host)) });
      }
      const dropped = await client.hgetall(NAS_KEYS.dropped);
      const mirror = await client.hgetall(NAS_KEYS.mirror);
      const ingestHeartbeat = await client.hgetall(INGEST_KEYS.heartbeat);
      const ingestGaps = await client.lrange(INGEST_KEYS.gaps, 0, 199);
      return { hosts, dropped, mirror, ingestHeartbeat, ingestGaps };
    },
    async close() {
      await client.quit().catch(() => undefined);
    },
  };
}

/** Redis 斷線時快速失敗,不在記憶體排隊(同 ad-status.ts) */
export function connectNasStatusRedis(url: string): NasStatusRedis {
  const client = new Redis(url, {
    enableOfflineQueue: false,
    maxRetriesPerRequest: 1,
    connectTimeout: 3000,
    commandTimeout: 3000,
    retryStrategy: (t) => Math.min(t * 500, 5000),
  });
  client.on('error', () => undefined);
  return createNasStatusRedis(client);
}
