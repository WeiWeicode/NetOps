/**
 * netops-ad-receiver 用的 Redis 存取(AD-1;docs/AD-AGENT-PLAN.md §4.1、§4.2、ARCHITECTURE D49)。鍵只在這裡組(AGENT.md §7.2)。
 *
 *   netops:ad:log:events          Stream,AD 事件(一筆一個條目,欄位 d = JSON);XADD MINID ~ 2 天前(AD7)+ XTRIM MAXLEN ~ 筆數上限(保護 Redis 記憶體)
 *   netops:ad:dir                 Stream,AD 目錄快照分段(一段一個條目,欄位 d = JSON);XADD MINID ~ 2 天前(AO-2b)
 *   netops:ad:dir:seg:{dc}:{run}:{seg} String(TTL 2 天),同一 runId + segment 重送冪等鍵(AO-2b)
 *   netops:ad:dir:resync:{domain} String,「立即同步」一次性旗標(心跳回應 directoryResync: true 時原子消耗,AO-2b)
 *   netops:ad:dir:resync:cooldown:{domain} String,「立即同步」5 分鐘冷卻鍵(AO-2c)
 *   netops:ad:heartbeat:{computer} Hash,該台 DC 最新心跳(data = JSON、updatedAt = 伺服器收到時間、received = 累計接受筆數)
 *   netops:ad:computers           Set,回報過的 DC(下線由維運以 redis-cli 清除,計畫 §4.2 L3)
 *   netops:ad:recv:hwm:{computer} Hash,每個「channel:logEpoch」已接受的最大 RecordID(重送去重,M2;AD-1 新增)
 *   netops:ad:agent-events        List,心跳附帶的 Watchdog 事件(最新在前,最多 AGENT_EVENTS_MAX 筆;規則 10 / AD-5 用;AD-1 新增)
 *
 * 重送去重(審查 M2、H4):Agent 依 RecordID 由小到大讀,未收到 200 就重送。接收端以 Lua 原子比對水位,
 * RecordID 不大於水位的事件視為重複、不寫 Stream;所以「重送同一批」或「重送時多了新事件」都只會寫入新的部分,
 * 兩個請求同時到也不會重複寫。ingest 重啟重讀(INSERT 後、XACK 前)另由 ClickHouse 去重 token 處理(writer.ts)。
 * 鍵是 (computer, channel, log_epoch, record_id):Event Log 清除重編號時 Agent 把 log_epoch 加 1,新世代從 0 開始比。
 */
import { Redis } from 'ioredis';

/** Stream 保留 2 天(AD7;AO-2b 目錄 Stream 同樣保留 2 天) */
export const AD_STREAM_RETENTION_MS = 2 * 86_400_000;
/**
 * 事件 Stream 筆數上限(AD_EVENTS_MAXLEN 可調)。只靠 2 天保留擋不住暴量:2026-12-21 一天約 350 萬筆 4776 把 netops-redis 2 GB 塞滿,
 * noeviction 讓 netops-pa 寫不進去、PA log 被丟。實測一筆約 535 bytes,50 萬筆約 270 MB;平常一天約 4~6 萬筆(2026-12-14 曾到 40 萬),仍保留滿 2 天。
 * XTRIM ~ 不帶 LIMIT 時一次最多刪 10,000 筆(Redis 預設),一批最多 1,000 筆,跟得上;也不會因一次刪太多卡住 Redis。
 * 只能預防:Redis 已經滿時整批寫入失敗,不會執行到 XTRIM(處置見 deploy/RUNBOOK-ad.md §5)。
 * 超過上限時最舊的先刪(多半已寫進 ClickHouse);還沒寫入就被刪的由 netops-ingest 缺口偵測記錄(infra/redis/ingest.ts gapFrom)。
 */
export const DEFAULT_AD_EVENTS_MAXLEN = 500_000;
export const AD_DIRECTORY_RETENTION_MS = 2 * 86_400_000;
/** 目錄分段去重鍵 TTL:與 Stream 保留期一致(2 天) */
export const AD_DIRECTORY_DEDUP_TTL_SECONDS = 2 * 86_400;
/** 水位 Hash 的 TTL:DC 停送超過 30 天就清掉(Agent 只送水位之後的事件,清掉後不會重複) */
export const AD_HWM_TTL_SECONDS = 30 * 86_400;
export const AGENT_EVENTS_MAX = 1000;

export const AD_KEYS = {
  log: 'netops:ad:log:events',
  directory: 'netops:ad:dir',
  directorySegment: (computer: string, runId: string, segment: number) => `netops:ad:dir:seg:${computer}:${runId}:${segment}`,
  directoryResync: (domain: string) => `netops:ad:dir:resync:${domain.toLowerCase()}`,
  directoryResyncCooldown: (domain: string) => `netops:ad:dir:resync:cooldown:${domain.toLowerCase()}`,
  heartbeat: (computer: string) => `netops:ad:heartbeat:${computer}`,
  computers: 'netops:ad:computers',
  hwm: (computer: string) => `netops:ad:recv:hwm:${computer}`,
  agentEvents: 'netops:ad:agent-events',
};

/** 接收端已驗證的一筆事件(Stream 的 JSON 由呼叫端組好) */
export interface AdStreamEvent {
  channel: string;
  logEpoch: number;
  /** 正整數,≤ 2^53 − 1(Lua 數字精度) */
  recordId: number;
  json: string;
}

export interface AcceptResult {
  accepted: number;
  duplicates: number;
  /** N12: 實際通過水位去重、真正寫入 Stream 的事件子集(供正式區轉送端只轉送新事件) */
  acceptedEvents: AdStreamEvent[];
}

export interface DirectoryAcceptResult {
  accepted: boolean;
  duplicate: boolean;
}

export interface AdReceiverRedis {
  /** 依水位去重後寫 Stream;events 要先依 (channel, logEpoch, recordId) 排序 */
  acceptEvents(computer: string, events: readonly AdStreamEvent[], now?: number): Promise<AcceptResult>;
  /** 目錄快照分段冪等寫入 Stream netops:ad:dir(同一 computer + runId + segment 重送忽略;TTL 2 天) */
  acceptDirectorySegment(computer: string, runId: string, segment: number, json: string, now?: number): Promise<DirectoryAcceptResult>;
  /** 原子讀取並清除指定網域的「立即同步」旗標(只有 directory.enabled=true 的 DC 心跳才呼叫) */
  consumeDirectoryResync(domain: string): Promise<boolean>;
  /** 寫最新心跳(整個換新,保留 received 計數)、加進 computers,Watchdog 事件推進清單 */
  writeHeartbeat(computer: string, fields: Record<string, string>, agentEvents: readonly string[]): Promise<void>;
  /** 每個 channel 目前最大的 log_epoch 與該世代的水位(心跳回應帶回,AD-2 bookmarks 遺失時可參考) */
  watermarks(computer: string): Promise<Record<string, { logEpoch: number; lastRecordId: number }>>;
  ping(): Promise<void>;
  quit(): Promise<void>;
}

/**
 * KEYS: 1 Stream、2 水位 Hash、3 心跳 Hash、4 computers Set
 * ARGV: 1 MINID、2 水位 TTL 秒、3 computer、4 Stream 筆數上限,之後每 3 個一組:水位欄位(channel:epoch)、RecordID、JSON
 */
const ACCEPT_LUA = `
local accepted, dup = 0, 0
local acceptedIdx = {}
local idx = 0
for i = 5, #ARGV, 3 do
  idx = idx + 1
  local f = ARGV[i]
  local rid = tonumber(ARGV[i + 1])
  local cur = tonumber(redis.call('HGET', KEYS[2], f) or '0')
  if rid > cur then
    redis.call('XADD', KEYS[1], 'MINID', '~', ARGV[1], '*', 'd', ARGV[i + 2])
    redis.call('HSET', KEYS[2], f, ARGV[i + 1])
    accepted = accepted + 1
    acceptedIdx[accepted] = idx
  else
    dup = dup + 1
  end
end
if accepted > 0 then
  redis.call('XTRIM', KEYS[1], 'MAXLEN', '~', ARGV[4])
  redis.call('EXPIRE', KEYS[2], ARGV[2])
  redis.call('HINCRBY', KEYS[3], 'received', accepted)
  redis.call('SADD', KEYS[4], ARGV[3])
end
return {accepted, dup, acceptedIdx}
`;

/**
 * 目錄快照分段原子去重寫入(AO-2b;§5.1 規則 3):
 * 先檢 EXISTS、再 XADD、最後 SET EX — 若 Redis OOM 導致 XADD 失敗不會誤標已收,Agent 可退避重送。
 * KEYS: 1 Stream(netops:ad:dir)、2 去重鍵(netops:ad:dir:seg:{dc}:{run}:{seg})、3 computers Set
 * ARGV: 1 MINID(2 天前)、2 去重鍵 TTL 秒、3 computer、4 payload JSON
 */
const ACCEPT_DIR_LUA = `
if redis.call('EXISTS', KEYS[2]) == 1 then
  return 0
end
redis.call('XADD', KEYS[1], 'MINID', '~', ARGV[1], '*', 'd', ARGV[4])
redis.call('SET', KEYS[2], '1', 'EX', ARGV[2])
redis.call('SADD', KEYS[3], ARGV[3])
return 1
`;

/** 原子讀取並清除「立即同步」旗標(AO-2b;§4.2 第 5 點) */
const CONSUME_RESYNC_LUA = `
local v = redis.call('GET', KEYS[1])
if v then
  redis.call('DEL', KEYS[1])
  return 1
end
return 0
`;

type Client = Redis & {
  adAccept(numKeys: number, ...args: (string | number)[]): Promise<[number, number, number[]?]>;
  adDirAccept(numKeys: number, ...args: (string | number)[]): Promise<number>;
  adDirConsumeResync(numKeys: number, key: string): Promise<number>;
};

export interface AdReceiverRedisOptions {
  /** 事件 Stream 筆數上限(預設 DEFAULT_AD_EVENTS_MAXLEN) */
  eventsMaxLen?: number;
}

export function createAdReceiverRedis(redis: Redis, opts: AdReceiverRedisOptions = {}): AdReceiverRedis {
  const eventsMaxLen = opts.eventsMaxLen ?? DEFAULT_AD_EVENTS_MAXLEN;
  const r = redis as Client;
  if (typeof r.adAccept !== 'function') r.defineCommand('adAccept', { lua: ACCEPT_LUA });
  if (typeof r.adDirAccept !== 'function') r.defineCommand('adDirAccept', { lua: ACCEPT_DIR_LUA });
  if (typeof r.adDirConsumeResync !== 'function') r.defineCommand('adDirConsumeResync', { lua: CONSUME_RESYNC_LUA });
  return {
    async acceptEvents(computer, events, now = Date.now()) {
      if (!events.length) return { accepted: 0, duplicates: 0, acceptedEvents: [] };
      const args: (string | number)[] = [String(now - AD_STREAM_RETENTION_MS), AD_HWM_TTL_SECONDS, computer, eventsMaxLen];
      for (const e of events) args.push(`${e.channel}:${e.logEpoch}`, String(e.recordId), e.json);
      const [accepted, duplicates, acceptedIdx] = await r.adAccept(
        4,
        AD_KEYS.log,
        AD_KEYS.hwm(computer),
        AD_KEYS.heartbeat(computer),
        AD_KEYS.computers,
        ...args,
      );
      const acceptedEvents: AdStreamEvent[] = [];
      if (Array.isArray(acceptedIdx)) {
        for (const rawIdx of acceptedIdx) {
          const ev = events[Number(rawIdx) - 1];
          if (ev) acceptedEvents.push(ev);
        }
      }
      return { accepted: Number(accepted), duplicates: Number(duplicates), acceptedEvents };
    },

    async acceptDirectorySegment(computer, runId, segment, json, now = Date.now()) {
      const added = await r.adDirAccept(
        3,
        AD_KEYS.directory,
        AD_KEYS.directorySegment(computer, runId, segment),
        AD_KEYS.computers,
        String(now - AD_DIRECTORY_RETENTION_MS),
        AD_DIRECTORY_DEDUP_TTL_SECONDS,
        computer,
        json,
      );
      return Number(added) === 1 ? { accepted: true, duplicate: false } : { accepted: false, duplicate: true };
    },

    async consumeDirectoryResync(domain) {
      const hit = await r.adDirConsumeResync(1, AD_KEYS.directoryResync(domain));
      return Number(hit) === 1;
    },

    async writeHeartbeat(computer, fields, agentEvents) {
      const key = AD_KEYS.heartbeat(computer);
      // 心跳欄位每次都完整寫入,直接 HSET(不 DEL):事件的 HINCRBY received 不會被蓋掉(code review M2)
      const m = r.multi().hset(key, fields).sadd(AD_KEYS.computers, computer);
      if (agentEvents.length) m.lpush(AD_KEYS.agentEvents, ...agentEvents).ltrim(AD_KEYS.agentEvents, 0, AGENT_EVENTS_MAX - 1);
      const res = await m.exec();
      const err = res?.find(([e]) => e)?.[0];
      if (err) throw err;
    },

    async watermarks(computer) {
      const all = await r.hgetall(AD_KEYS.hwm(computer));
      const out: Record<string, { logEpoch: number; lastRecordId: number }> = {};
      for (const [f, v] of Object.entries(all)) {
        const i = f.lastIndexOf(':');
        const channel = f.slice(0, i);
        const logEpoch = Number(f.slice(i + 1));
        const lastRecordId = Number(v);
        if (!channel || !Number.isSafeInteger(logEpoch) || !Number.isSafeInteger(lastRecordId)) continue;
        const cur = out[channel];
        if (!cur || logEpoch > cur.logEpoch) out[channel] = { logEpoch, lastRecordId };
      }
      return out;
    },

    async ping() {
      await r.ping();
    },

    async quit() {
      await r.quit().catch(() => undefined);
    },
  };
}

/** Redis 斷線時請求要快速失敗(回 503 讓 Agent 退避重送),不在記憶體排隊 */
export function connectAdReceiverRedis(url: string, onError: (e: Error) => void, opts: AdReceiverRedisOptions = {}): AdReceiverRedis {
  const redis = new Redis(url, { maxRetriesPerRequest: 1, connectTimeout: 5_000, enableOfflineQueue: false });
  redis.on('error', onError);
  return createAdReceiverRedis(redis, opts);
}
