/**
 * GlobalProtect FTP 補漏的狀態(VP-1;docs/VPN-REPORT-PLAN.md §4「FTP 補漏」、ingest/gp-backfill.ts)。鍵只在這裡組(AGENT.md §7.2):
 *   netops:gp-backfill:since   String,開始保存的時間(UTC 毫秒;第一次執行時設為當天台灣 00:00,之後不變)。
 *                              Q10:VPN 紀錄從 VP-1 上線那天起算,FTP 裡更早的歷史不補。
 *   netops:gp-backfill:files   Hash,field = FTP 檔路徑,value = 處理結果 JSON(大小、修改時間、筆數、狀態)。
 *                              大小或修改時間變了、或上次失敗才重做;FTP 已經沒有的檔(FTP 只留 10 天)每輪清掉。
 * 只寫上面兩個鍵,內容只有檔名、筆數與分類過的錯誤訊息,不寫 log 內容。
 */
import { Redis } from 'ioredis';

export const GP_BACKFILL_KEYS = {
  since: 'netops:gp-backfill:since',
  files: 'netops:gp-backfill:files',
};

export interface GpFileResult {
  size: number;
  /** FTP 修改時間(ISO;沒有時用原始字串) */
  modified: string;
  state: 'done' | 'failed';
  /** 讀到的列 */
  read: number;
  /** 補寫進 ClickHouse 的列 */
  inserted: number;
  /** ClickHouse 已有(去重鍵相同)而略過的列 */
  skipped: number;
  /** 不在範圍(早於開始保存、超過保留期限、時間在未來)而略過的列 */
  outOfRange: number;
  /** 時間欄位不合法而略過的列 */
  badTime: number;
  at: string;
  error: string | null;
}

export interface GpBackfillState {
  /** 開始保存的時間;沒有就設為 initial(SET NX,多次呼叫結果相同) */
  since(initial: number): Promise<number>;
  results(): Promise<Map<string, GpFileResult>>;
  save(file: string, r: GpFileResult): Promise<void>;
  /** 清掉不在 keep 裡的檔案紀錄 */
  prune(keep: ReadonlySet<string>): Promise<void>;
  close(): Promise<void>;
}

export type GpBackfillClient = Pick<Redis, 'set' | 'get' | 'hgetall' | 'hset' | 'hdel' | 'quit'>;

export function createGpBackfillState(client: GpBackfillClient): GpBackfillState {
  return {
    async since(initial) {
      await client.set(GP_BACKFILL_KEYS.since, String(initial), 'NX');
      const v = Number(await client.get(GP_BACKFILL_KEYS.since));
      return Number.isFinite(v) && v > 0 ? v : initial;
    },
    async results() {
      const h = await client.hgetall(GP_BACKFILL_KEYS.files);
      const out = new Map<string, GpFileResult>();
      for (const [k, v] of Object.entries(h ?? {})) {
        try {
          out.set(k, JSON.parse(v) as GpFileResult);
        } catch {
          // 損壞的紀錄:當作沒處理過(重做只補缺的列,不會重複)
        }
      }
      return out;
    },
    async save(file, r) {
      await client.hset(GP_BACKFILL_KEYS.files, file, JSON.stringify(r));
    },
    async prune(keep) {
      const h = await client.hgetall(GP_BACKFILL_KEYS.files);
      const gone = Object.keys(h ?? {}).filter((k) => !keep.has(k));
      if (gone.length) await client.hdel(GP_BACKFILL_KEYS.files, ...gone);
    },
    async close() {
      await client.quit().catch(() => undefined);
    },
  };
}

export function connectGpBackfillState(url: string): GpBackfillState {
  const client = new Redis(url, { enableOfflineQueue: false, maxRetriesPerRequest: 1, connectTimeout: 3000, commandTimeout: 3000, retryStrategy: (t) => Math.min(t * 500, 5000) });
  client.on('error', () => undefined); // 斷線由呼叫端的重試處理
  return createGpBackfillState(client);
}
