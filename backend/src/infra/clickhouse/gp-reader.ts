/**
 * GlobalProtect 逐筆事件的唯讀查詢(VP-2;表 netops.pa_globalprotect,VP-1 migrations/007),帳號 netops_reader。
 *   - 表是 ReplacingMergeTree,查詢一律加 FINAL(即時與 FTP 補漏的同一事件只算一次)
 *   - 表名只用常數;條件一律 query_params(AGENT.md §7.2);時間參數 Unix 秒,回傳時間 UTC 毫秒
 *   - IP 去掉 IPv4-mapped 前綴(::ffff:),空 IP(::)回 ''
 *   - description 只回配對要用的兩種登出說明(其他一律空字串):原文最長 1 KB、可由用戶端控制,不整段讀回(資安審查 M1)
 */
import { queryRunner } from './heat.js';
import { ClickHouseError, type ClickHouseConfig } from './index.js';

/* 型別放在 infra(modules 依賴 infra,不反向;VP-2 審查) */
/** ClickHouse pa_globalprotect 的一筆(只需要成功事件) */
export interface GpEvent {
  /** event_time(UTC 毫秒) */
  time: number;
  /** 正規化帳號 */
  account: string;
  accountRaw: string;
  machine: string;
  eventId: string;
  stage: string;
  status: string;
  description: string;
  /** 已去掉 ::ffff:;空值為 '' */
  publicIp: string;
  privateIp: string;
  region: string;
  clientVer: string;
  os: string;
}

export const GP_READ_TABLE = 'netops.pa_globalprotect';
/** 一次讀取的上限(一天的成功事件平常數百筆;超過視為異常,這一天失敗,不撐爆記憶體) */
export const GP_EVENTS_MAX = 200_000;
/** 單一查詢的執行上限(秒;netops_reader constraints 最多 50) */
const MAX_SECONDS = 30;

const ipText = (expr: string) => `if(${expr} = toIPv6('::'), '', replaceRegexpOne(toString(${expr}), '^::ffff:', ''))`;

export interface GpReader {
  /** 期間 [fromMs, toMs) 內帳號不空白的成功事件(配對用;失敗事件另外統計) */
  sessionEvents(fromMs: number, toMs: number, signal?: AbortSignal): Promise<GpEvent[]>;
  /** 表內最早的事件時間(UTC 毫秒);沒有資料回 null */
  earliest(signal?: AbortSignal): Promise<number | null>;
}

export function createGpReader(cfg: ClickHouseConfig, fetchImpl: typeof fetch = fetch): GpReader {
  const rows = queryRunner(cfg, fetchImpl);
  return {
    async sessionEvents(fromMs, toMs, signal) {
      const res = await rows<Record<string, unknown>>(
        `SELECT toUnixTimestamp(event_time) AS t, user AS acc, user_raw AS acc_raw, machine AS mach, event_id AS eid, stage AS stg, status AS st,
                multiIf(lower(trimBoth(description)) = 'user session expired', 'user session expired', lower(trimBoth(description)) = 'remove previous login', 'remove previous login', '') AS descr, ${ipText('public_ip')} AS pub, ${ipText('private_ip')} AS priv, region AS reg, client_ver AS cver, os AS cos
           FROM ${GP_READ_TABLE} FINAL
          WHERE event_time >= toDateTime({from:UInt32}) AND event_time < toDateTime({to:UInt32}) AND status = 'success' AND user != ''
          ORDER BY event_time
          LIMIT {limit:UInt32}`,
        { from: Math.floor(fromMs / 1000), to: Math.ceil(toMs / 1000), limit: GP_EVENTS_MAX + 1 },
        MAX_SECONDS,
        signal,
      );
      if (res.length > GP_EVENTS_MAX) throw new ClickHouseError(`GlobalProtect 成功事件超過 ${GP_EVENTS_MAX} 筆,視為異常`, undefined, undefined);
      const s = (v: unknown) => (typeof v === 'string' ? v : v === null || v === undefined ? '' : String(v));
      return res.map((r) => ({
        time: Number(r.t) * 1000,
        account: s(r.acc),
        accountRaw: s(r.acc_raw),
        machine: s(r.mach),
        eventId: s(r.eid),
        stage: s(r.stg),
        status: s(r.st),
        description: s(r.descr),
        publicIp: s(r.pub),
        privateIp: s(r.priv),
        region: s(r.reg),
        clientVer: s(r.cver),
        os: s(r.cos),
      }));
    },
    async earliest(signal) {
      const res = await rows<{ t: number | string; n: number | string }>(`SELECT toUnixTimestamp(min(event_time)) AS t, count() AS n FROM ${GP_READ_TABLE}`, {}, MAX_SECONDS, signal);
      const r = res[0];
      return r && Number(r.n) > 0 ? Number(r.t) * 1000 : null;
    },
  };
}
