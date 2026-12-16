/**
 * netops-api 的群暉 NAS Syslog ClickHouse 唯讀查詢(NS-8;docs/NAS-SYSLOG-PLAN.md §4.2、§5、§6.2)。
 *   - 帳號 netops_reader;表名只用 NAS_READ_TABLES 常數;查詢條件一律 query_params(AGENT.md §7.2)
 *   - 時間參數一律 Unix 秒;回傳時間為 UTC 毫秒
 *   - NQ17:SMB 登入失敗(AD 帳號)透過 netops.ad_events 的 4625 / 4771 以來源 IP 對應 NAS 0x0004 / WinFileService 存取
 */
import { ACCOUNT_KEY, SRC_KEY } from './ad-charts.js';
import { AD_READ_TABLE, paramBag } from './ad-reader.js';
import { queryRunner, type HeatGrain, type RowsFn } from './heat.js';
import type { ClickHouseConfig } from './index.js';
import { ipText, READ_TABLES, type Param } from './reader.js';

export const NAS_READ_TABLES = {
  events: 'netops.nas_events',
  fileOps: 'netops.nas_file_ops',
  file5m: 'netops.nas_file_5m',
  heat5m: 'netops.nas_heat_5m',
  heat1h: 'netops.nas_heat_1h',
  heat1d: 'netops.nas_heat_1d',
  adEvents: AD_READ_TABLE,
  paTraffic: READ_TABLES.traffic,
  paThreat: READ_TABLES.threat,
} as const;

export const NAS_HEAT_TABLES: Record<HeatGrain, string> = {
  '5m': NAS_READ_TABLES.heat5m,
  '1h': NAS_READ_TABLES.heat1h,
  '1d': NAS_READ_TABLES.heat1d,
};

const MAX_SECONDS = 15;
const sec = (ms: number) => Math.floor(ms / 1000);
const secCeil = (ms: number) => Math.ceil(ms / 1000);
const num = (v: unknown) => Number(v ?? 0) || 0;
const stripMapped = (ip: string) => String(ip ?? '').replace(/^::ffff:/i, '');
const ipStr = (col: string) => `if(${col} = toIPv6('::'), '', ${ipText(col)})`;

export interface NasHeatRow {
  /** 格子開始(UTC 毫秒) */
  t: number;
  totalEvents: number;
  failLogins: number;
  autoblocks: number;
  adminLogins: number;
  configChanges: number;
  backupIssues: number;
  fileTotal: number;
  fileDelete: number;
  fileRename: number;
  fileWrite: number;
  fileRead: number;
}

export interface NasEventFilter {
  fromMs: number;
  toMs: number;
  host?: string;
  category?: string;
  action?: string;
  protocol?: string;
  account?: string;
  /** N2: 發現證據查詢用，true 時以帳號完全比對（不分大小寫），預設 false 維持事件頁子字串查詢 */
  accountExact?: boolean;
  ip?: string;
  /** N2: true 時以來源 IP 完全比對，預設 false 維持子字串查詢 */
  ipExact?: boolean;
  target?: string;
  result?: string;
  q?: string;
}

export interface NasEventRecord {
  eventTime: number;
  receivedAt: number;
  host: string;
  app: string;
  severity: number;
  category: string;
  action: string;
  protocol: string;
  eventId: string;
  seqId: number;
  account: string;
  accountType: string;
  isAdmin: boolean;
  srcIp: string;
  target: string;
  result: string;
  message: string;
}

export interface NasFileOpFilter {
  fromMs: number;
  toMs: number;
  host?: string;
  action?: string;
  account?: string;
  /** N2: 發現證據查詢用，true 時以帳號完全比對（不分大小寫） */
  accountExact?: boolean;
  ip?: string;
  /** N2: true 時以來源 IP 完全比對 */
  ipExact?: boolean;
  share?: string;
  sensitive?: 0 | 1;
  ext?: string;
  q?: string;
}

export interface NasFileOpRecord {
  eventTime: number;
  receivedAt: number;
  host: string;
  protocol: string;
  action: string;
  account: string;
  accountType: string;
  srcIp: string;
  share: string;
  path: string;
  pathTo: string;
  ext: string;
  extTo: string;
  isDir: boolean;
  fileSizeBytes: number;
  seqId: number;
  sensitive: boolean;
}

export interface NasFileActivityFilter {
  fromMs: number;
  toMs: number;
  host?: string;
  account?: string;
  /** N2: 發現證據查詢用，true 時以帳號完全比對（不分大小寫） */
  accountExact?: boolean;
  ip?: string;
  /** N2: true 時以來源 IP 完全比對 */
  ipExact?: boolean;
  share?: string;
  action?: string;
  sort?: 'count' | 'uniqPaths' | 'extChanged';
}

export interface NasFileActivityRow {
  host: string;
  account: string;
  srcIp: string;
  share: string;
  action: string;
  opCount: number;
  uniqPaths: number;
  uniqDirs: number;
  extChanged: number;
  topExts: string[];
  topExtTo: string[];
}

export interface NasRuleAuthEvent {
  eventTime: number;
  host: string;
  action: string;
  protocol: string;
  eventId: string;
  account: string;
  accountType: string;
  isAdmin: boolean;
  srcIp: string;
  target: string;
  result: string;
}

export interface NasRuleConfigEvent {
  eventTime: number;
  host: string;
  action: string;
  account: string;
  srcIp: string;
  target: string;
  result: string;
}

export interface NasRuleFile5mRow {
  bucket: number;
  host: string;
  account: string;
  srcIp: string;
  share: string;
  action: string;
  opCount: number;
  uniqPaths: number;
  uniqDirs: number;
  extChanged: number;
  topExtTo: string[];
}

export interface NasRuleAdFailEvent {
  eventTime: number;
  eventId: number;
  account: string;
  srcIp: string;
  workstation: string;
  reason: string;
}

/** B2: 規則輸入查詢列數上限(實查 limit + 1 筆,超過時保留最新時段並標 truncated: true) */
export const NAS_RULE_QUERY_LIMITS = {
  authEvents: 50_000,
  configEvents: 10_000,
  file5m: 50_000,
  sensitiveFileHours: 20_000,
  adFailEvents: 50_000,
} as const;

export interface NasRuleQueryResult<T> {
  rows: T[];
  truncated: boolean;
}

export interface NasChReader {
  heatRows(grain: HeatGrain, fromMs: number, toMs: number, signal?: AbortSignal): Promise<NasHeatRow[]>;
  heatEarliest(grain: HeatGrain, signal?: AbortSignal): Promise<number | null>;
  overviewCategoryCounts(fromMs: number, toMs: number, signal?: AbortSignal): Promise<Record<string, number>>;
  searchEvents(f: NasEventFilter, offset: number, limit: number, signal?: AbortSignal): Promise<{ rows: NasEventRecord[]; total: number }>;
  exportEvents(f: NasEventFilter, limit: number, signal?: AbortSignal): Promise<{ rows: NasEventRecord[]; more: boolean }>;
  searchFileOps(f: NasFileOpFilter, offset: number, limit: number, signal?: AbortSignal): Promise<{ rows: NasFileOpRecord[]; total: number }>;
  exportFileOps(f: NasFileOpFilter, limit: number, signal?: AbortSignal): Promise<{ rows: NasFileOpRecord[]; more: boolean }>;
  fileActivities(f: NasFileActivityFilter, offset: number, limit: number, signal?: AbortSignal): Promise<{ rows: NasFileActivityRow[]; total: number }>;
  /** 規則引擎用:期間內驗證類事件(時間由新到舊取最多 50,000 筆,超限截斷較早時段並回傳 truncated=true) */
  ruleAuthEvents(fromMs: number, toMs: number, signal?: AbortSignal): Promise<NasRuleQueryResult<NasRuleAuthEvent>>;
  /** 規則引擎用:期間內組態異動事件(時間由新到舊取最多 10,000 筆,超限截斷較早時段並回傳 truncated=true) */
  ruleConfigEvents(fromMs: number, toMs: number, signal?: AbortSignal): Promise<NasRuleQueryResult<NasRuleConfigEvent>>;
  /** 規則引擎用:期間內 5 分鐘檔案操作彙總(時間由新到舊取最多 50,000 筆,超限截斷較早時段並回傳 truncated=true) */
  ruleFile5m(fromMs: number, toMs: number, signal?: AbortSignal): Promise<NasRuleQueryResult<NasRuleFile5mRow>>;
  /** 規則引擎用:期間內 nas_file_ops 中 sensitive = 1 的帳號與小時(時間由新到舊取最多 20,000 筆,超限截斷較早時段並回傳 truncated=true) */
  ruleSensitiveFileHours(fromMs: number, toMs: number, signal?: AbortSignal): Promise<NasRuleQueryResult<{ hour: number; account: string; shares: string[] }>>;
  /** 規則引擎用:NQ17 AD 4625/4771/4776 登入失敗(時間由新到舊取最多 50,000 筆,超限截斷較早時段並回傳 truncated=true) */
  ruleAdFailEvents(fromMs: number, toMs: number, srcIps: readonly string[], signal?: AbortSignal): Promise<NasRuleQueryResult<NasRuleAdFailEvent>>;
  /** RP 每日統計用:期間內 delete / rename / move 各自操作筆數(由 nas_file_5m 彙總,只回計數) */
  dailyFileActionCounts?(fromMs: number, toMs: number, signal?: AbortSignal): Promise<{ delete: number; rename: number; move: number }>;
  /** NS-10 關聯用:AD 4740 帳號鎖定次數(一律依帳號查詢,不受 adCorrelationEnabled 影響) */
  adLockoutsByAccounts?(fromMs: number, toMs: number, accounts: readonly string[], signal?: AbortSignal): Promise<{ account: string; count: number; lastAt: number }[]>;
  /** NS-10 關聯用:AD 4625/4771/4776 失敗次數彙總(僅 adCorrelationEnabled=true 時呼叫) */
  adFailSummaryByIpOrAccount?(
    fromMs: number,
    toMs: number,
    ips: readonly string[],
    accounts: readonly string[],
    signal?: AbortSignal,
  ): Promise<{ account: string; srcIp: string; eventId: number; count: number }[]>;
  /** NS-10 關聯用:PA 流量佐證(NF-6 delete/rename/move 用;0 bytes/sessions 表示 PA 看不到) */
  paTrafficBySrcIps?(fromMs: number, toMs: number, srcIps: readonly string[], signal?: AbortSignal): Promise<{ srcIp: string; bytes: number; sessions: number }[]>;
  /** NS-10 關聯用:PA 近期威脅紀錄(NF-1 / NF-2 來源 IP 佐證) */
  paThreatsBySrcIps?(fromMs: number, toMs: number, srcIps: readonly string[], signal?: AbortSignal): Promise<{ srcIp: string; count: number; threatNames: string[] }[]>;
}

/** 驗證 / 組態 / 備份 / 系統事件 WHERE 條件(純函式,query_params) */
export function nasEventsWhere(f: NasEventFilter, bag = paramBag()): { where: string; params: Record<string, Param> } {
  const { p } = bag;
  const w = [
    `event_time >= toDateTime(${p(sec(f.fromMs), 'UInt32')})`,
    `event_time < toDateTime(${p(secCeil(f.toMs), 'UInt32')})`,
  ];
  if (f.host?.trim()) w.push(`host = ${p(f.host.trim(), 'String')}`);
  if (f.category?.trim()) w.push(`category = ${p(f.category.trim(), 'String')}`);
  if (f.action?.trim()) w.push(`action = ${p(f.action.trim(), 'String')}`);
  if (f.protocol?.trim()) w.push(`protocol = ${p(f.protocol.trim(), 'String')}`);
  if (f.result?.trim()) w.push(`result = ${p(f.result.trim(), 'String')}`);
  if (f.account?.trim()) {
    w.push(
      f.accountExact
        ? `lowerUTF8(account) = ${p(f.account.trim().toLowerCase(), 'String')}`
        : `positionCaseInsensitiveUTF8(account, ${p(f.account.trim(), 'String')}) > 0`,
    );
  }
  if (f.ip?.trim()) {
    w.push(
      f.ipExact
        ? `${ipStr('src_ip')} = ${p(f.ip.trim(), 'String')}`
        : `positionCaseInsensitiveUTF8(${ipStr('src_ip')}, ${p(f.ip.trim(), 'String')}) > 0`,
    );
  }
  if (f.target?.trim()) w.push(`positionCaseInsensitiveUTF8(target, ${p(f.target.trim(), 'String')}) > 0`);
  if (f.q?.trim()) {
    const x = p(f.q.trim(), 'String');
    w.push(`(positionCaseInsensitiveUTF8(message, ${x}) > 0 OR positionCaseInsensitiveUTF8(account, ${x}) > 0 OR positionCaseInsensitiveUTF8(target, ${x}) > 0)`);
  }
  return { where: w.join(' AND '), params: bag.params };
}

/** 檔案操作明細 WHERE 條件(純函式,query_params) */
export function nasFileOpsWhere(f: NasFileOpFilter, bag = paramBag()): { where: string; params: Record<string, Param> } {
  const { p } = bag;
  const w = [
    `event_time >= toDateTime(${p(sec(f.fromMs), 'UInt32')})`,
    `event_time < toDateTime(${p(secCeil(f.toMs), 'UInt32')})`,
  ];
  if (f.host?.trim()) w.push(`host = ${p(f.host.trim(), 'String')}`);
  if (f.action?.trim()) w.push(`action = ${p(f.action.trim(), 'String')}`);
  if (f.account?.trim()) {
    w.push(
      f.accountExact
        ? `lowerUTF8(account) = ${p(f.account.trim().toLowerCase(), 'String')}`
        : `positionCaseInsensitiveUTF8(account, ${p(f.account.trim(), 'String')}) > 0`,
    );
  }
  if (f.ip?.trim()) {
    w.push(
      f.ipExact
        ? `${ipStr('src_ip')} = ${p(f.ip.trim(), 'String')}`
        : `positionCaseInsensitiveUTF8(${ipStr('src_ip')}, ${p(f.ip.trim(), 'String')}) > 0`,
    );
  }
  if (f.share?.trim()) w.push(`lowerUTF8(share) = ${p(f.share.trim().toLowerCase(), 'String')}`);
  if (f.sensitive === 0 || f.sensitive === 1) w.push(`sensitive = ${p(f.sensitive, 'UInt8')}`);
  if (f.ext?.trim()) {
    const e = f.ext.trim().replace(/^\./, '').toLowerCase();
    const x = p(e, 'String');
    w.push(`(ext = ${x} OR ext_to = ${x})`);
  }
  if (f.q?.trim()) {
    const x = p(f.q.trim(), 'String');
    w.push(`(positionCaseInsensitiveUTF8(path, ${x}) > 0 OR positionCaseInsensitiveUTF8(path_to, ${x}) > 0 OR positionCaseInsensitiveUTF8(account, ${x}) > 0 OR positionCaseInsensitiveUTF8(share, ${x}) > 0)`);
  }
  return { where: w.join(' AND '), params: bag.params };
}

/** 5 分鐘檔案彙總 WHERE 條件(純函式,query_params) */
export function nasFileActivitiesWhere(f: NasFileActivityFilter, bag = paramBag()): { where: string; params: Record<string, Param> } {
  const { p } = bag;
  const w = [
    `bucket >= toDateTime(${p(sec(f.fromMs), 'UInt32')})`,
    `bucket < toDateTime(${p(secCeil(f.toMs), 'UInt32')})`,
  ];
  if (f.host?.trim()) w.push(`host = ${p(f.host.trim(), 'String')}`);
  if (f.action?.trim()) w.push(`action = ${p(f.action.trim(), 'String')}`);
  if (f.account?.trim()) {
    w.push(
      f.accountExact
        ? `lowerUTF8(account) = ${p(f.account.trim().toLowerCase(), 'String')}`
        : `positionCaseInsensitiveUTF8(account, ${p(f.account.trim(), 'String')}) > 0`,
    );
  }
  if (f.ip?.trim()) {
    w.push(
      f.ipExact
        ? `${ipStr('src_ip')} = ${p(f.ip.trim(), 'String')}`
        : `positionCaseInsensitiveUTF8(${ipStr('src_ip')}, ${p(f.ip.trim(), 'String')}) > 0`,
    );
  }
  if (f.share?.trim()) w.push(`lowerUTF8(share) = ${p(f.share.trim().toLowerCase(), 'String')}`);
  return { where: w.join(' AND '), params: bag.params };
}

const EVENT_SELECT = [
  'toUnixTimestamp(event_time) AS et',
  'toUnixTimestamp64Milli(received_at) AS ra',
  'host',
  'app',
  'severity',
  'category',
  'action',
  'protocol',
  'event_id AS eid',
  'seq_id AS sid',
  'account',
  'account_type AS at',
  'is_admin AS ia',
  `${ipStr('src_ip')} AS ip`,
  'target',
  'result',
  'message',
].join(', ');

const FILE_OP_SELECT = [
  'toUnixTimestamp(event_time) AS et',
  'toUnixTimestamp64Milli(received_at) AS ra',
  'host',
  'protocol',
  'action',
  'account',
  'account_type AS at',
  `${ipStr('src_ip')} AS ip`,
  'share',
  'path',
  'path_to AS pt',
  'ext',
  'ext_to AS extt',
  'is_dir AS idir',
  'file_size_bytes AS fsz',
  'seq_id AS sid',
  'sensitive AS sens',
].join(', ');

function mapEventRow(r: Record<string, unknown>): NasEventRecord {
  return {
    eventTime: num(r.et) * 1000,
    receivedAt: num(r.ra),
    host: String(r.host ?? ''),
    app: String(r.app ?? ''),
    severity: num(r.severity),
    category: String(r.category ?? ''),
    action: String(r.action ?? ''),
    protocol: String(r.protocol ?? ''),
    eventId: String(r.eid ?? ''),
    seqId: num(r.sid),
    account: String(r.account ?? ''),
    accountType: String(r.at ?? ''),
    isAdmin: num(r.ia) === 1,
    srcIp: stripMapped(String(r.ip ?? '')),
    target: String(r.target ?? ''),
    result: String(r.result ?? ''),
    message: String(r.message ?? ''),
  };
}

function mapFileOpRow(r: Record<string, unknown>): NasFileOpRecord {
  return {
    eventTime: num(r.et) * 1000,
    receivedAt: num(r.ra),
    host: String(r.host ?? ''),
    protocol: String(r.protocol ?? ''),
    action: String(r.action ?? ''),
    account: String(r.account ?? ''),
    accountType: String(r.at ?? ''),
    srcIp: stripMapped(String(r.ip ?? '')),
    share: String(r.share ?? ''),
    path: String(r.path ?? ''),
    pathTo: String(r.pt ?? ''),
    ext: String(r.ext ?? ''),
    extTo: String(r.extt ?? ''),
    isDir: num(r.idir) === 1,
    fileSizeBytes: Number(r.fsz ?? -1),
    seqId: num(r.sid),
    sensitive: num(r.sens) === 1,
  };
}

export function createNasChReader(cfg: ClickHouseConfig, fetchImpl: typeof fetch = fetch): NasChReader {
  const rows: RowsFn = queryRunner(cfg, fetchImpl);
  const q = <T>(sql: string, params: Record<string, Param>, signal?: AbortSignal) => rows<T>(sql, params, MAX_SECONDS, signal);

  return {
    async heatRows(grain, fromMs, toMs, signal) {
      type R = {
        t: number;
        te: number;
        fl: number;
        ab: number;
        al: number;
        cc: number;
        bi: number;
        ft: number;
        fd: number;
        frn: number;
        fw: number;
        frd: number;
      };
      const res = await q<R>(
        `SELECT toUnixTimestamp(bucket) AS t,
                sum(total_events) AS te,
                sum(fail_logins) AS fl,
                sum(autoblocks) AS ab,
                sum(admin_logins) AS al,
                sum(config_changes) AS cc,
                sum(backup_issues) AS bi,
                sum(file_total) AS ft,
                sum(file_delete) AS fd,
                sum(file_rename) AS frn,
                sum(file_write) AS fw,
                sum(file_read) AS frd
         FROM ${NAS_HEAT_TABLES[grain]}
         WHERE bucket >= toDateTime({from:UInt32}) AND bucket < toDateTime({to:UInt32})
         GROUP BY bucket ORDER BY bucket`,
        { from: sec(fromMs), to: secCeil(toMs) },
        signal,
      );
      return res.map((x) => ({
        t: num(x.t) * 1000,
        totalEvents: num(x.te),
        failLogins: num(x.fl),
        autoblocks: num(x.ab),
        adminLogins: num(x.al),
        configChanges: num(x.cc),
        backupIssues: num(x.bi),
        fileTotal: num(x.ft),
        fileDelete: num(x.fd),
        fileRename: num(x.frn),
        fileWrite: num(x.fw),
        fileRead: num(x.frd),
      }));
    },

    async heatEarliest(grain, signal) {
      const res = await q<{ t: number; n: number }>(
        `SELECT toUnixTimestamp(min(bucket)) AS t, count() AS n FROM ${NAS_HEAT_TABLES[grain]}`,
        {},
        signal,
      );
      return num(res[0]?.n) > 0 && num(res[0]?.t) > 0 ? num(res[0]?.t) * 1000 : null;
    },

    async overviewCategoryCounts(fromMs, toMs, signal) {
      const res = await q<{ c: string; n: number }>(
        `SELECT category AS c, count() AS n
         FROM ${NAS_READ_TABLES.events}
         WHERE event_time >= toDateTime({from:UInt32}) AND event_time < toDateTime({to:UInt32})
         GROUP BY c`,
        { from: sec(fromMs), to: secCeil(toMs) },
        signal,
      );
      const out: Record<string, number> = {};
      for (const r of res) out[String(r.c ?? '')] = num(r.n);
      return out;
    },

    async searchEvents(f, offset, limit, signal) {
      const { where, params } = nasEventsWhere(f);
      const cnt = (await q<{ n: number }>(`SELECT count() AS n FROM ${NAS_READ_TABLES.events} WHERE ${where}`, params, signal))[0];
      const total = num(cnt?.n);
      if (!total || limit <= 0) return { rows: [], total };
      const list = await q<Record<string, unknown>>(
        `SELECT ${EVENT_SELECT}
         FROM ${NAS_READ_TABLES.events}
         WHERE ${where}
         ORDER BY event_time DESC, received_at DESC
         LIMIT {lim:UInt32} OFFSET {off:UInt32}`,
        { ...params, lim: Math.min(Math.max(1, Math.floor(limit)), 100), off: Math.max(0, Math.floor(offset)) },
        signal,
      );
      return { rows: list.map(mapEventRow), total };
    },

    async exportEvents(f, limit, signal) {
      const { where, params } = nasEventsWhere(f);
      const cap = Math.min(Math.max(1, Math.floor(limit)), 50_000);
      const list = await q<Record<string, unknown>>(
        `SELECT ${EVENT_SELECT}
         FROM ${NAS_READ_TABLES.events}
         WHERE ${where}
         ORDER BY event_time DESC, received_at DESC
         LIMIT {lim:UInt32}`,
        { ...params, lim: cap + 1 },
        signal,
      );
      const more = list.length > cap;
      return { rows: list.slice(0, cap).map(mapEventRow), more };
    },

    async searchFileOps(f, offset, limit, signal) {
      const { where, params } = nasFileOpsWhere(f);
      const cnt = (await q<{ n: number }>(`SELECT count() AS n FROM ${NAS_READ_TABLES.fileOps} WHERE ${where}`, params, signal))[0];
      const total = num(cnt?.n);
      if (!total || limit <= 0) return { rows: [], total };
      const list = await q<Record<string, unknown>>(
        `SELECT ${FILE_OP_SELECT}
         FROM ${NAS_READ_TABLES.fileOps}
         WHERE ${where}
         ORDER BY event_time DESC, received_at DESC
         LIMIT {lim:UInt32} OFFSET {off:UInt32}`,
        { ...params, lim: Math.min(Math.max(1, Math.floor(limit)), 100), off: Math.max(0, Math.floor(offset)) },
        signal,
      );
      return { rows: list.map(mapFileOpRow), total };
    },

    async exportFileOps(f, limit, signal) {
      const { where, params } = nasFileOpsWhere(f);
      const cap = Math.min(Math.max(1, Math.floor(limit)), 50_000);
      const list = await q<Record<string, unknown>>(
        `SELECT ${FILE_OP_SELECT}
         FROM ${NAS_READ_TABLES.fileOps}
         WHERE ${where}
         ORDER BY event_time DESC, received_at DESC
         LIMIT {lim:UInt32}`,
        { ...params, lim: cap + 1 },
        signal,
      );
      const more = list.length > cap;
      return { rows: list.slice(0, cap).map(mapFileOpRow), more };
    },

    async fileActivities(f, offset, limit, signal) {
      const { where, params } = nasFileActivitiesWhere(f);
      const cnt = (
        await q<{ n: number }>(
          `SELECT count() AS n FROM (
             SELECT 1 FROM ${NAS_READ_TABLES.file5m}
             WHERE ${where}
             GROUP BY host, account, src_ip, share, action
           )`,
          params,
          signal,
        )
      )[0];
      const total = num(cnt?.n);
      if (!total || limit <= 0) return { rows: [], total };
      const orderExpr =
        f.sort === 'uniqPaths'
          ? 'up DESC, oc DESC, account ASC'
          : f.sort === 'extChanged'
            ? 'ec DESC, oc DESC, account ASC'
            : 'oc DESC, up DESC, account ASC';
      type R = {
        host: string;
        account: string;
        ip: string;
        share: string;
        action: string;
        oc: number;
        up: number;
        ud: number;
        ec: number;
        te: string[];
        tet: string[];
      };
      const list = await q<R>(
        `SELECT host,
                account,
                ${ipStr('src_ip')} AS ip,
                share,
                action,
                sum(op_count) AS oc,
                uniqMerge(uniq_paths) AS up,
                uniqMerge(uniq_dirs) AS ud,
                sum(ext_changed) AS ec,
                topKIfMerge(5)(top_exts) AS te,
                topKIfMerge(5)(top_ext_to) AS tet
         FROM ${NAS_READ_TABLES.file5m}
         WHERE ${where}
         GROUP BY host, account, src_ip, share, action
         ORDER BY ${orderExpr}
         LIMIT {lim:UInt32} OFFSET {off:UInt32}`,
        { ...params, lim: Math.min(Math.max(1, Math.floor(limit)), 100), off: Math.max(0, Math.floor(offset)) },
        signal,
      );
      return {
        total,
        rows: list.map((x) => ({
          host: String(x.host ?? ''),
          account: String(x.account ?? ''),
          srcIp: stripMapped(String(x.ip ?? '')),
          share: String(x.share ?? ''),
          action: String(x.action ?? ''),
          opCount: num(x.oc),
          uniqPaths: num(x.up),
          uniqDirs: num(x.ud),
          extChanged: num(x.ec),
          topExts: x.te ?? [],
          topExtTo: x.tet ?? [],
        })),
      };
    },

    async ruleAuthEvents(fromMs, toMs, signal) {
      const cap = NAS_RULE_QUERY_LIMITS.authEvents;
      type R = { et: number; host: string; action: string; protocol: string; eid: string; account: string; at: string; ia: number; ip: string; target: string; result: string };
      // B2: 由新到舊查 limit + 1 筆，超限時截斷較早時段並回傳 truncated=true，回傳前反轉為由舊到新
      const list = await q<R>(
        `SELECT toUnixTimestamp(event_time) AS et,
                host,
                action,
                protocol,
                event_id AS eid,
                account,
                account_type AS at,
                is_admin AS ia,
                ${ipStr('src_ip')} AS ip,
                target,
                result
         FROM ${NAS_READ_TABLES.events}
         WHERE event_time >= toDateTime({from:UInt32}) AND event_time < toDateTime({to:UInt32})
           AND category = 'auth'
         ORDER BY event_time DESC
         LIMIT {lim:UInt32}`,
        { from: sec(fromMs), to: secCeil(toMs), lim: cap + 1 },
        signal,
      );
      const truncated = list.length > cap;
      const sliced = list.slice(0, cap).reverse();
      return {
        truncated,
        rows: sliced.map((r) => ({
          eventTime: num(r.et) * 1000,
          host: String(r.host ?? ''),
          action: String(r.action ?? ''),
          protocol: String(r.protocol ?? ''),
          eventId: String(r.eid ?? ''),
          account: String(r.account ?? ''),
          accountType: String(r.at ?? ''),
          isAdmin: num(r.ia) === 1,
          srcIp: stripMapped(String(r.ip ?? '')),
          target: String(r.target ?? ''),
          result: String(r.result ?? ''),
        })),
      };
    },

    async ruleConfigEvents(fromMs, toMs, signal) {
      const cap = NAS_RULE_QUERY_LIMITS.configEvents;
      type R = { et: number; host: string; action: string; account: string; ip: string; target: string; result: string };
      // B2: 由新到舊查 limit + 1 筆，超限時截斷較早時段
      const list = await q<R>(
        `SELECT toUnixTimestamp(event_time) AS et,
                host,
                action,
                account,
                ${ipStr('src_ip')} AS ip,
                target,
                result
         FROM ${NAS_READ_TABLES.events}
         WHERE event_time >= toDateTime({from:UInt32}) AND event_time < toDateTime({to:UInt32})
           AND category = 'config'
         ORDER BY event_time DESC
         LIMIT {lim:UInt32}`,
        { from: sec(fromMs), to: secCeil(toMs), lim: cap + 1 },
        signal,
      );
      const truncated = list.length > cap;
      const sliced = list.slice(0, cap).reverse();
      return {
        truncated,
        rows: sliced.map((r) => ({
          eventTime: num(r.et) * 1000,
          host: String(r.host ?? ''),
          action: String(r.action ?? ''),
          account: String(r.account ?? ''),
          srcIp: stripMapped(String(r.ip ?? '')),
          target: String(r.target ?? ''),
          result: String(r.result ?? ''),
        })),
      };
    },

    async ruleFile5m(fromMs, toMs, signal) {
      const cap = NAS_RULE_QUERY_LIMITS.file5m;
      type R = {
        b: number;
        host: string;
        account: string;
        ip: string;
        share: string;
        action: string;
        oc: number;
        up: number;
        ud: number;
        ec: number;
        tet: string[];
      };
      // B2: 由新到舊查 limit + 1 筆，超限時截斷較早時段
      const list = await q<R>(
        `SELECT toUnixTimestamp(bucket) AS b,
                host,
                account,
                ${ipStr('src_ip')} AS ip,
                share,
                action,
                sum(op_count) AS oc,
                uniqMerge(uniq_paths) AS up,
                uniqMerge(uniq_dirs) AS ud,
                sum(ext_changed) AS ec,
                topKIfMerge(5)(top_ext_to) AS tet
         FROM ${NAS_READ_TABLES.file5m}
         WHERE bucket >= toDateTime({from:UInt32}) AND bucket < toDateTime({to:UInt32})
         GROUP BY bucket, host, account, src_ip, share, action
         ORDER BY bucket DESC, host ASC, account ASC
         LIMIT {lim:UInt32}`,
        { from: sec(fromMs), to: secCeil(toMs), lim: cap + 1 },
        signal,
      );
      const truncated = list.length > cap;
      const sliced = list.slice(0, cap).reverse();
      return {
        truncated,
        rows: sliced.map((r) => ({
          bucket: num(r.b) * 1000,
          host: String(r.host ?? ''),
          account: String(r.account ?? ''),
          srcIp: stripMapped(String(r.ip ?? '')),
          share: String(r.share ?? ''),
          action: String(r.action ?? ''),
          opCount: num(r.oc),
          uniqPaths: num(r.up),
          uniqDirs: num(r.ud),
          extChanged: num(r.ec),
          topExtTo: r.tet ?? [],
        })),
      };
    },

    async ruleSensitiveFileHours(fromMs, toMs, signal) {
      const cap = NAS_RULE_QUERY_LIMITS.sensitiveFileHours;
      type R = { h: number; account: string; shares: string[] };
      // B2: 固定 ORDER BY h DESC, account ASC（與其他規則查詢一致：保留最新時段、截斷較早時段）
      const list = await q<R>(
        `SELECT toUnixTimestamp(toStartOfHour(event_time)) AS h,
                account,
                groupUniqArray(10)(share) AS shares
         FROM ${NAS_READ_TABLES.fileOps}
         WHERE event_time >= toDateTime({from:UInt32}) AND event_time < toDateTime({to:UInt32})
           AND sensitive = 1
         GROUP BY h, account
         ORDER BY h DESC, account ASC
         LIMIT {lim:UInt32}`,
        { from: sec(fromMs), to: secCeil(toMs), lim: cap + 1 },
        signal,
      );
      const truncated = list.length > cap;
      const sliced = list.slice(0, cap).reverse();
      return {
        truncated,
        rows: sliced.map((r) => ({ hour: num(r.h) * 1000, account: String(r.account ?? ''), shares: r.shares ?? [] })),
      };
    },

    async ruleAdFailEvents(fromMs, toMs, srcIps, signal) {
      const cap = NAS_RULE_QUERY_LIMITS.adFailEvents;
      const cleanIps = [...new Set(srcIps.map((x) => stripMapped(x).trim()).filter((x) => /^[0-9a-fA-F:.]{3,45}$/.test(x)))].slice(0, 2000);
      if (!cleanIps.length) return { rows: [], truncated: false };
      const ipArrParam = `[${cleanIps.map((x) => `'${x}'`).join(',')}]`;
      type R = { et: number; eid: number; acc: string; ip: string; ws: string; rs: string };
      // B2: 由新到舊查 limit + 1 筆，超限時截斷較早時段
      const list = await q<R>(
        `SELECT toUnixTimestamp(event_time) AS et,
                event_id AS eid,
                ${ACCOUNT_KEY} AS acc,
                ${SRC_KEY} AS ip,
                workstation AS ws,
                reason AS rs
         FROM ${NAS_READ_TABLES.adEvents}
         WHERE event_time >= toDateTime({from:UInt32}) AND event_time < toDateTime({to:UInt32})
           AND event_id IN (4625, 4771, 4776)
           AND ${SRC_KEY} IN {ips:Array(String)}
         ORDER BY event_time DESC
         LIMIT {lim:UInt32}`,
        { from: sec(fromMs), to: secCeil(toMs), ips: ipArrParam, lim: cap + 1 },
        signal,
      );
      const truncated = list.length > cap;
      const sliced = list.slice(0, cap).reverse();
      return {
        truncated,
        rows: sliced.map((r) => ({
          eventTime: num(r.et) * 1000,
          eventId: num(r.eid),
          account: String(r.acc ?? ''),
          srcIp: stripMapped(String(r.ip ?? '')),
          workstation: String(r.ws ?? ''),
          reason: String(r.rs ?? ''),
        })),
      };
    },

    async dailyFileActionCounts(fromMs, toMs, signal) {
      const list = await q<{ action: string; n: number }>(
        `SELECT action, sum(op_count) AS n
         FROM ${NAS_READ_TABLES.file5m}
         WHERE bucket >= toDateTime({from:UInt32}) AND bucket < toDateTime({to:UInt32})
           AND action IN ('delete', 'rename', 'move')
         GROUP BY action`,
        { from: sec(fromMs), to: secCeil(toMs) },
        signal,
      );
      const out = { delete: 0, rename: 0, move: 0 };
      for (const r of list) {
        if (r.action === 'delete') out.delete = num(r.n);
        else if (r.action === 'rename') out.rename = num(r.n);
        else if (r.action === 'move') out.move = num(r.n);
      }
      return out;
    },

    async adLockoutsByAccounts(fromMs, toMs, accounts, signal) {
      const cleanAccs = [...new Set(accounts.map((x) => x.trim().toUpperCase()).filter((x) => /^[A-Z0-9._$@-]{1,128}$/.test(x)))].slice(0, 500);
      if (!cleanAccs.length) return [];
      const accArrParam = `[${cleanAccs.map((x) => `'${x}'`).join(',')}]`;
      const list = await q<{ acc: string; n: number; last: number }>(
        `SELECT upperUTF8(${ACCOUNT_KEY}) AS acc,
                count() AS n,
                toUnixTimestamp(max(event_time)) AS last
         FROM ${NAS_READ_TABLES.adEvents}
         WHERE event_time >= toDateTime({from:UInt32}) AND event_time < toDateTime({to:UInt32})
           AND event_id = 4740
           AND upperUTF8(${ACCOUNT_KEY}) IN {accs:Array(String)}
         GROUP BY acc`,
        { from: sec(fromMs), to: secCeil(toMs), accs: accArrParam },
        signal,
      );
      return list.map((r) => ({ account: String(r.acc ?? ''), count: num(r.n), lastAt: num(r.last) * 1000 }));
    },

    async adFailSummaryByIpOrAccount(fromMs, toMs, ips, accounts, signal) {
      const cleanIps = [...new Set(ips.map((x) => stripMapped(x).trim()).filter((x) => /^[0-9a-fA-F:.]{3,45}$/.test(x)))].slice(0, 500);
      const cleanAccs = [...new Set(accounts.map((x) => x.trim().toUpperCase()).filter((x) => /^[A-Z0-9._$@-]{1,128}$/.test(x)))].slice(0, 500);
      if (!cleanIps.length && !cleanAccs.length) return [];
      const conds: string[] = [];
      const params: Record<string, Param> = { from: sec(fromMs), to: secCeil(toMs) };
      if (cleanIps.length) {
        conds.push(`${SRC_KEY} IN {ips:Array(String)}`);
        params.ips = `[${cleanIps.map((x) => `'${x}'`).join(',')}]`;
      }
      if (cleanAccs.length) {
        conds.push(`upperUTF8(${ACCOUNT_KEY}) IN {accs:Array(String)}`);
        params.accs = `[${cleanAccs.map((x) => `'${x}'`).join(',')}]`;
      }
      const list = await q<{ acc: string; ip: string; eid: number; n: number }>(
        `SELECT upperUTF8(${ACCOUNT_KEY}) AS acc,
                ${SRC_KEY} AS ip,
                event_id AS eid,
                count() AS n
         FROM ${NAS_READ_TABLES.adEvents}
         WHERE event_time >= toDateTime({from:UInt32}) AND event_time < toDateTime({to:UInt32})
           AND event_id IN (4625, 4771, 4776)
           AND (${conds.join(' OR ')})
         GROUP BY acc, ip, eid
         LIMIT 5000`,
        params,
        signal,
      );
      return list.map((r) => ({
        account: String(r.acc ?? ''),
        srcIp: stripMapped(String(r.ip ?? '')),
        eventId: num(r.eid),
        count: num(r.n),
      }));
    },

    async paTrafficBySrcIps(fromMs, toMs, srcIps, signal) {
      const cleanIps = [...new Set(srcIps.map((x) => stripMapped(x).trim()).filter((x) => /^[0-9a-fA-F:.]{3,45}$/.test(x)))].slice(0, 500);
      if (!cleanIps.length) return [];
      const ipArrParam = `[${cleanIps.map((x) => `'${x}'`).join(',')}]`;
      const list = await q<{ ip: string; b: number; s: number }>(
        `SELECT ${ipStr('src')} AS ip,
                sum(bytes) AS b,
                count() AS s
         FROM ${NAS_READ_TABLES.paTraffic}
         WHERE event_time >= toDateTime({from:UInt32}) AND event_time < toDateTime({to:UInt32})
           AND ${ipStr('src')} IN {ips:Array(String)}
         GROUP BY ip`,
        { from: sec(fromMs), to: secCeil(toMs), ips: ipArrParam },
        signal,
      );
      return list.map((r) => ({ srcIp: stripMapped(String(r.ip ?? '')), bytes: num(r.b), sessions: num(r.s) }));
    },

    async paThreatsBySrcIps(fromMs, toMs, srcIps, signal) {
      const cleanIps = [...new Set(srcIps.map((x) => stripMapped(x).trim()).filter((x) => /^[0-9a-fA-F:.]{3,45}$/.test(x)))].slice(0, 500);
      if (!cleanIps.length) return [];
      const ipArrParam = `[${cleanIps.map((x) => `'${x}'`).join(',')}]`;
      const list = await q<{ ip: string; n: number; names: string[] }>(
        `SELECT ${ipStr('src')} AS ip,
                count() AS n,
                topK(5)(name) AS names
         FROM ${NAS_READ_TABLES.paThreat}
         WHERE log_type = 'threat'
           AND event_time >= toDateTime({from:UInt32}) AND event_time < toDateTime({to:UInt32})
           AND ${ipStr('src')} IN {ips:Array(String)}
         GROUP BY ip`,
        { from: sec(fromMs), to: secCeil(toMs), ips: ipArrParam },
        signal,
      );
      return list.map((r) => ({
        srcIp: stripMapped(String(r.ip ?? '')),
        count: num(r.n),
        threatNames: (r.names ?? []).filter(Boolean),
      }));
    },
  };
}
