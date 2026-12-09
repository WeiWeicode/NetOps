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

export interface GpRawEvent {
  time: number;
  account: string;
  accountRaw: string;
  machine: string;
  eventId: string;
  stage: string;
  status: string;
  publicIp: string;
  privateIp: string;
  region: string;
  clientVer: string;
  os: string;
  auth: string;
  error: string;
  description: string;
  portal: string;
}

export interface GpFailureDailyRow {
  day: string;
  portalAuth: number;
  gatewayAuth: number;
  otherFail: number;
  totalFail: number;
  uniqueFailIps: number;
  loginSuccess: number;
}

export interface GpFailureTopIp {
  publicIp: string;
  region: string;
  failCount: number;
  distinctAccounts: number;
  everSucceeded: boolean;
}

export interface GpFailureEvent {
  time: number;
  account: string;
  accountRaw: string;
  machine: string;
  publicIp: string;
  region: string;
  stage: string;
  eventId: string;
  auth: string;
  error: string;
  description: string;
  portal: string;
}

export interface GpFailureSummary {
  totalFailures: number;
  uniqueIps: number;
  companyFailures: number;
  nonCompanyFailures: number;
  topCountries: { region: string; count: number }[];
}

export interface GpReader {
  /** 期間 [fromMs, toMs) 內帳號不空白的成功事件(配對用;失敗事件另外統計) */
  sessionEvents(fromMs: number, toMs: number, signal?: AbortSignal): Promise<GpEvent[]>;
  /** 表內最早的事件時間(UTC 毫秒);沒有資料回 null */
  earliest(signal?: AbortSignal): Promise<number | null>;
}

/** VP-3 / VP-5 擴充查詢介面(createGpReader 一併實作;不影響 VP-2 既有測試假物件) */
export interface GpQueryReader extends GpReader {
  rawEventsForSession(
    opts: { account: string; machine: string; fromMs: number; toMs: number; limit?: number },
    signal?: AbortSignal,
  ): Promise<GpRawEvent[]>;
  failureDailyStats(fromMs: number, toMs: number, signal?: AbortSignal): Promise<GpFailureDailyRow[]>;
  failureTopIps(fromMs: number, toMs: number, opts?: { limit?: number; region?: string }, signal?: AbortSignal): Promise<GpFailureTopIp[]>;
  failureSummary(fromMs: number, toMs: number, opts?: { region?: string; ip?: string }, signal?: AbortSignal): Promise<GpFailureSummary>;
  failureEventsPage(
    opts: { fromMs: number; toMs: number; account?: string; region?: string; ip?: string; nonCompanyOnly?: boolean; page: number; pageSize: number },
    signal?: AbortSignal,
  ): Promise<{ items: GpFailureEvent[]; total: number }>;
}

/** 公司工號正規表示式(同 modules/ip-names/account.ts EMPLOYEE_ID) */
const COMPANY_ACCOUNT_RE = '^[A-Z]{1,2}[0-9]{6}$';

const str = (v: unknown) => (typeof v === 'string' ? v : v === null || v === undefined ? '' : String(v));
const toSec = (ms: number) => Math.max(0, Math.floor(ms / 1000));
const toSecCeil = (ms: number) => Math.max(0, Math.ceil(ms / 1000));

export function createGpReader(cfg: ClickHouseConfig, fetchImpl: typeof fetch = fetch): GpQueryReader {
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
        { from: toSec(fromMs), to: toSecCeil(toMs), limit: GP_EVENTS_MAX + 1 },
        MAX_SECONDS,
        signal,
      );
      if (res.length > GP_EVENTS_MAX) throw new ClickHouseError(`GlobalProtect 成功事件超過 ${GP_EVENTS_MAX} 筆,視為異常`, undefined, undefined);
      return res.map((r) => ({
        time: Number(r.t) * 1000,
        account: str(r.acc),
        accountRaw: str(r.acc_raw),
        machine: str(r.mach),
        eventId: str(r.eid),
        stage: str(r.stg),
        status: str(r.st),
        description: str(r.descr),
        publicIp: str(r.pub),
        privateIp: str(r.priv),
        region: str(r.reg),
        clientVer: str(r.cver),
        os: str(r.cos),
      }));
    },
    async earliest(signal) {
      const res = await rows<{ t: number | string; n: number | string }>(`SELECT toUnixTimestamp(min(event_time)) AS t, count() AS n FROM ${GP_READ_TABLE}`, {}, MAX_SECONDS, signal);
      const r = res[0];
      return r && Number(r.n) > 0 ? Number(r.t) * 1000 : null;
    },

    async rawEventsForSession(opts, signal) {
      const limit = Math.min(500, Math.max(1, Math.trunc(opts.limit ?? 200)));
      const res = await rows<Record<string, unknown>>(
        `SELECT toUnixTimestamp(event_time) AS t, user AS acc, user_raw AS acc_raw, machine AS mach, event_id AS eid, stage AS stg, status AS st,
                ${ipText('public_ip')} AS pub, ${ipText('private_ip')} AS priv, region AS reg, client_ver AS cver, os AS cos,
                auth, error, description AS descr, portal
           FROM ${GP_READ_TABLE} FINAL
          WHERE event_time >= toDateTime({from:UInt32}) AND event_time < toDateTime({to:UInt32})
            AND user = {account:String}
            AND (machine = {machine:String} OR (status = 'failure' AND machine = ''))
          ORDER BY event_time ASC
          LIMIT {limit:UInt32}`,
        { from: toSec(opts.fromMs), to: toSecCeil(opts.toMs), account: opts.account, machine: opts.machine, limit },
        MAX_SECONDS,
        signal,
      );
      return res.map((r) => ({
        time: Number(r.t) * 1000,
        account: str(r.acc),
        accountRaw: str(r.acc_raw),
        machine: str(r.mach),
        eventId: str(r.eid),
        stage: str(r.stg),
        status: str(r.st),
        publicIp: str(r.pub),
        privateIp: str(r.priv),
        region: str(r.reg),
        clientVer: str(r.cver),
        os: str(r.cos),
        auth: str(r.auth),
        error: str(r.error),
        description: str(r.descr),
        portal: str(r.portal),
      }));
    },

    async failureDailyStats(fromMs, toMs, signal) {
      const res = await rows<Record<string, unknown>>(
        `SELECT toString(toDate(event_time, 'Asia/Taipei')) AS day,
                countIf(status = 'failure' AND event_id = 'portal-auth') AS portal_auth,
                countIf(status = 'failure' AND event_id = 'gateway-auth') AS gateway_auth,
                countIf(status = 'failure' AND event_id NOT IN ('portal-auth', 'gateway-auth')) AS other_fail,
                countIf(status = 'failure') AS total_fail,
                uniqExactIf(public_ip, status = 'failure' AND public_ip != toIPv6('::')) AS unique_ips,
                countIf(status = 'success' AND stage = 'login' AND event_id = 'gateway-register') AS login_ok
           FROM ${GP_READ_TABLE} FINAL
          WHERE event_time >= toDateTime({from:UInt32}) AND event_time < toDateTime({to:UInt32})
          GROUP BY day
          ORDER BY day ASC`,
        { from: toSec(fromMs), to: toSecCeil(toMs) },
        MAX_SECONDS,
        signal,
      );
      return res.map((r) => ({
        day: str(r.day),
        portalAuth: Number(r.portal_auth ?? 0),
        gatewayAuth: Number(r.gateway_auth ?? 0),
        otherFail: Number(r.other_fail ?? 0),
        totalFail: Number(r.total_fail ?? 0),
        uniqueFailIps: Number(r.unique_ips ?? 0),
        loginSuccess: Number(r.login_ok ?? 0),
      }));
    },

    async failureTopIps(fromMs, toMs, opts, signal) {
      const limit = Math.min(50, Math.max(1, Math.trunc(opts?.limit ?? 10)));
      const regionClause = opts?.region ? 'AND region = {region:String}' : '';
      const params: Record<string, string | number> = { from: toSec(fromMs), to: toSecCeil(toMs), limit };
      if (opts?.region) params.region = opts.region;
      const res = await rows<Record<string, unknown>>(
        `SELECT ${ipText('public_ip')} AS pub,
                anyIf(region, region != '') AS reg,
                countIf(status = 'failure') AS fail_cnt,
                uniqExactIf(user, status = 'failure' AND user != '') AS distinct_acc,
                countIf(status = 'success' AND stage = 'login' AND event_id = 'gateway-register') AS ok_cnt
           FROM ${GP_READ_TABLE} FINAL
          WHERE event_time >= toDateTime({from:UInt32}) AND event_time < toDateTime({to:UInt32})
            AND public_ip != toIPv6('::')
            ${regionClause}
          GROUP BY public_ip
         HAVING fail_cnt > 0
          ORDER BY fail_cnt DESC, distinct_acc DESC
          LIMIT {limit:UInt32}`,
        params,
        MAX_SECONDS,
        signal,
      );
      return res.map((r) => ({
        publicIp: str(r.pub),
        region: str(r.reg),
        failCount: Number(r.fail_cnt ?? 0),
        distinctAccounts: Number(r.distinct_acc ?? 0),
        everSucceeded: Number(r.ok_cnt ?? 0) > 0,
      }));
    },

    async failureSummary(fromMs, toMs, opts, signal) {
      const conds = [
        'event_time >= toDateTime({from:UInt32})',
        'event_time < toDateTime({to:UInt32})',
        "status = 'failure'",
      ];
      const params: Record<string, string | number> = { from: toSec(fromMs), to: toSecCeil(toMs) };
      if (opts?.region) {
        conds.push('region = {region:String}');
        params.region = opts.region;
      }
      if (opts?.ip) {
        conds.push(`${ipText('public_ip')} = {ip:String}`);
        params.ip = opts.ip;
      }
      const where = conds.join(' AND ');
      const [sumRes, countryRes] = await Promise.all([
        rows<Record<string, unknown>>(
          `SELECT count() AS total,
                  uniqExactIf(public_ip, public_ip != toIPv6('::')) AS unique_ips,
                  countIf(match(user, '${COMPANY_ACCOUNT_RE}')) AS company_cnt
             FROM ${GP_READ_TABLE} FINAL
            WHERE ${where}`,
          params,
          MAX_SECONDS,
          signal,
        ),
        rows<Record<string, unknown>>(
          `SELECT if(region = '', '未知', region) AS reg, count() AS cnt
             FROM ${GP_READ_TABLE} FINAL
            WHERE ${where}
            GROUP BY reg
            ORDER BY cnt DESC, reg ASC
            LIMIT 10`,
          params,
          MAX_SECONDS,
          signal,
        ),
      ]);
      const total = Number(sumRes[0]?.total ?? 0);
      const company = Number(sumRes[0]?.company_cnt ?? 0);
      return {
        totalFailures: total,
        uniqueIps: Number(sumRes[0]?.unique_ips ?? 0),
        companyFailures: company,
        nonCompanyFailures: Math.max(0, total - company),
        topCountries: countryRes.map((r) => ({ region: str(r.reg), count: Number(r.cnt ?? 0) })),
      };
    },

    async failureEventsPage(opts, signal) {
      const page = Math.max(1, Math.trunc(opts.page));
      const pageSize = Math.min(100, Math.max(1, Math.trunc(opts.pageSize)));
      const conds = [
        'event_time >= toDateTime({from:UInt32})',
        'event_time < toDateTime({to:UInt32})',
        "status = 'failure'",
      ];
      const params: Record<string, string | number> = {
        from: toSec(opts.fromMs),
        to: toSecCeil(opts.toMs),
        limit: pageSize,
        offset: (page - 1) * pageSize,
      };
      if (opts.account) {
        conds.push('(positionCaseInsensitiveUTF8(user, {account:String}) > 0 OR positionCaseInsensitiveUTF8(user_raw, {account:String}) > 0)');
        params.account = opts.account.trim();
      }
      if (opts.region) {
        conds.push('region = {region:String}');
        params.region = opts.region.trim();
      }
      if (opts.ip) {
        conds.push(`${ipText('public_ip')} = {ip:String}`);
        params.ip = opts.ip.trim();
      }
      if (opts.nonCompanyOnly) {
        conds.push(`NOT match(user, '${COMPANY_ACCOUNT_RE}')`);
      }
      const where = conds.join(' AND ');
      const [countRes, listRes] = await Promise.all([
        rows<{ total: number | string }>(`SELECT count() AS total FROM ${GP_READ_TABLE} FINAL WHERE ${where}`, params, MAX_SECONDS, signal),
        rows<Record<string, unknown>>(
          `SELECT toUnixTimestamp(event_time) AS t, user AS acc, user_raw AS acc_raw, machine AS mach,
                  ${ipText('public_ip')} AS pub, region AS reg, stage AS stg, event_id AS eid, auth, error, description AS descr, portal
             FROM ${GP_READ_TABLE} FINAL
            WHERE ${where}
            ORDER BY event_time DESC
            LIMIT {limit:UInt32} OFFSET {offset:UInt32}`,
          params,
          MAX_SECONDS,
          signal,
        ),
      ]);
      return {
        total: Number(countRes[0]?.total ?? 0),
        items: listRes.map((r) => ({
          time: Number(r.t) * 1000,
          account: str(r.acc),
          accountRaw: str(r.acc_raw),
          machine: str(r.mach),
          publicIp: str(r.pub),
          region: str(r.reg),
          stage: str(r.stg),
          eventId: str(r.eid),
          auth: str(r.auth),
          error: str(r.error),
          description: str(r.descr),
          portal: str(r.portal),
        })),
      };
    },
  };
}
