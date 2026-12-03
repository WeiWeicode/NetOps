/**
 * AD 圖表(AV-2;docs/AD-VIZ-PLAN.md §3)的 ClickHouse 唯讀查詢,帳號 netops_reader(冷資料用 netops_cold)。
 *   - 儀表板 C1–C11:彙總表 ad_heat_5m / 1h / 1d(指標、趨勢)與原始表 ad_events(排行、分布、時間軸)
 *   - 熱力圖:ad_heat_*;時段明細:原始表(熱)或 NAS Parquet(冷,archive.ts adColdSource),條件與運算式相同(runAdSlice)
 *   - 表名只用常數;條件一律 query_params(AGENT.md §7.2);時間參數 Unix 秒,回傳時間 UTC 毫秒
 *   - 查詢依序執行(不並行),一個請求最多同時佔 ClickHouse 1 個查詢名額(同 pa-insight / pa-heat,資安審查 M1)
 * 事件分類和 migrations/006 的 MV 一致:登入失敗 4625 / 4771 / 4776(4776 帳號空白的不算,另列「無帳號的驗證失敗」,AC-01)、鎖定 4740、
 *   特權異動 privileged = 1 或 1102 / 4794。
 */
import { ACCOUNT_CHANGE_IDS, AD_READ_TABLE, adWhere, paramBag, type AdChFilter } from './ad-reader.js';
import { queryRunner, type HeatGrain, type RowsFn } from './heat.js';
import type { ClickHouseConfig } from './index.js';
import type { Param } from './reader.js';

export const AD_HEAT_TABLES: Record<HeatGrain, string> = { '5m': 'netops.ad_heat_5m', '1h': 'netops.ad_heat_1h', '1d': 'netops.ad_heat_1d' };
/** 登入失敗的事件(4776 只算帳號不空白的;同 ad_heat_* 的 fail_logons,migrations/006) */
export const FAIL_LOGON_IDS = [4625, 4771, 4776] as const;
/** 無帳號的驗證失敗:4776 且帳號空白(需求方 2026-12-02 AC-01「獨立一類,不算登入失敗」) */
export const NO_ACCOUNT_AUTH_ID = 4776;
export const LOCKOUT_ID = 4740;
/** 帳號生命週期(C10):建立、刪除、停用、啟用、重設密碼 */
export const LIFECYCLE_IDS = { created: 4720, deleted: 4726, disabled: 4725, enabled: 4722, passwordReset: 4724 } as const;

const T = AD_READ_TABLE;
/** 登入失敗(和 migrations/006 的 MV 相同;改一邊要同步) */
export const FAIL_WHERE = "(event_id IN (4625, 4771) OR (event_id = 4776 AND account != ''))";
/** 無帳號的驗證失敗 */
export const NO_ACCOUNT_WHERE = "(event_id = 4776 AND account = '')";
const FAIL = FAIL_WHERE;
const NOACC = NO_ACCOUNT_WHERE;
const LOCK = `event_id = ${LOCKOUT_ID}`;
const PRIV = '(privileged = 1 OR event_id IN (1102, 4794))';
const ACC_CHANGE = `event_id IN (${ACCOUNT_CHANGE_IDS.join(', ')})`;
/**
 * 帳號正規化(同 modules/ip-names/account.ts normalizeAdAccount):取最後一個 \ 之後、第一個 @ 之前,去空白、轉大寫。
 * 別名一律用 acc(不和欄位 account 同名:ClickHouse 的 WHERE 會先解析成 SELECT 的別名)
 */
export const ACCOUNT_KEY = `upperUTF8(trimBoth(splitByChar('@', arrayElement(splitByChar('\\\\', account), -1))[1]))`;
const NOT_MACHINE = `NOT endsWith(${ACCOUNT_KEY}, '$')`;
/** 來源 IP 去 IPv4-mapped 前綴後再分組 / 計數(同一個 IP 兩種寫法不重複;code review #3) */
export const SRC_KEY = `replaceRegexpOne(src_ip_raw, '^::ffff:', '')`;
const ipArr = (expr: string) => `arrayMap(x -> replaceRegexpOne(toString(x), '^::ffff:', ''), ${expr})`;
const sec = (ms: number) => Math.floor(ms / 1000);
const num = (v: unknown) => Number(v ?? 0) || 0;
/** 每個帳號最多取幾筆鎖定時間(反覆鎖定判斷) */
export const LOCK_TIMES_MAX = 1000;
const RANGE = 'event_time >= toDateTime({from:UInt32}) AND event_time < toDateTime({to:UInt32})';
/** 單一查詢的執行上限(秒;netops_reader constraints 最多 50) */
const MAX_SECONDS = 20;

/** 一個時間格的 AD 彙總(沒有列的格子不會出現) */
export interface AdHeatRow {
  t: number;
  total: number;
  issue: number;
  fail: number;
  lockout: number;
  priv: number;
  accountChanges: number;
  /** topK 近似;IPv4 去掉 ::ffff: */
  topFailSrc: string[];
  topFailAccount: string[];
}

/** 帳號排行的原始資料(C3、C4、C8) */
export interface AdAccountStat {
  /** 正規化後的帳號 */
  account: string;
  fails: number;
  lockouts: number;
  /** 登入失敗的不同來源 IP 數 */
  failSources: number;
  /** 最常見的失敗原因(沒有時空字串) */
  topReason: string;
  /** 最後一次登入失敗 / 鎖定(UTC 毫秒;沒有時 null) */
  lastFailAt: number | null;
  lastLockAt: number | null;
  /** 登入失敗最多的來源 IP(topK 近似,最多 5 個) */
  failSrcIps: string[];
  /** 鎖定來源工作站 / IP(最多 3 個) */
  lockWorkstations: string[];
  lockSrcIps: string[];
  /** 鎖定時間(UTC 毫秒,由舊到新);超過 LOCK_TIMES_MAX 次時只取其中 LOCK_TIMES_MAX 筆(不保證是哪幾筆),反覆鎖定由呼叫端另以次數判斷 */
  lockTimes: number[];
}

/** 無帳號的驗證失敗(4776 帳號空白),依來源工作站彙總 */
export interface AdNoAccountFails {
  /** 期間內總筆數 */
  total: number;
  /** 不同來源工作站數 */
  sources: number;
  items: { workstation: string; count: number; topReason: string; lastAt: number; dcs: string[] }[];
}

export interface AdPrivChange {
  t: number;
  eventId: number;
  actor: string;
  target: string;
  group: string;
  computer: string;
  privileged: boolean;
}

export interface AdChartReader {
  heatRows(grain: HeatGrain, fromMs: number, toMs: number, signal?: AbortSignal): Promise<AdHeatRow[]>;
  /** 彙總表最早的格子(UTC 毫秒);沒有資料 null */
  heatEarliest(grain: HeatGrain, signal?: AbortSignal): Promise<number | null>;
  /** 登入失敗或鎖定的帳號(依失敗 + 鎖定次數排序,最多 limit 個);includeMachine = false 時排除結尾 $ 的電腦帳號 */
  accountStats(fromMs: number, toMs: number, o: { includeMachine: boolean; limit: number }, signal?: AbortSignal): Promise<AdAccountStat[]>;
  /** 登入失敗原因分布(空字串 = 沒有原因) */
  failReasons(fromMs: number, toMs: number, limit: number, signal?: AbortSignal): Promise<{ reason: string; count: number }[]>;
  /** 登入失敗的來源 IP:失敗次數與失敗的不同帳號數(C6、C7);依失敗次數排序 */
  failSources(fromMs: number, toMs: number, limit: number, signal?: AbortSignal): Promise<{ ip: string; fails: number; accounts: number }[]>;
  /** 特權異動(新到舊,最多 limit 筆) */
  privChanges(fromMs: number, toMs: number, limit: number, signal?: AbortSignal): Promise<AdPrivChange[]>;
  /** 帳號生命週期每格筆數(grain 1h / 1d) */
  lifecycle(grain: '1h' | '1d', fromMs: number, toMs: number, signal?: AbortSignal): Promise<({ t: number } & Record<keyof typeof LIFECYCLE_IDS, number>)[]>;
  /** 各 DC 每格事件數(grain 1h / 1d);last = 該格最後一筆事件時間(UTC 毫秒,AC-08) */
  dcVolume(grain: '1h' | '1d', fromMs: number, toMs: number, signal?: AbortSignal): Promise<{ t: number; computer: string; count: number; last: number }[]>;
  /** 無帳號的驗證失敗(4776 帳號空白;依工作站,最多 limit 個) */
  noAccountFails(fromMs: number, toMs: number, limit: number, signal?: AbortSignal): Promise<AdNoAccountFails>;
  /** 時段明細(熱資料:原始表) */
  slice(f: AdSliceFilter, rowsLimit: number, maxSeconds: number, signal?: AbortSignal): Promise<AdSliceData>;
}

export function createAdChartReader(cfg: ClickHouseConfig, fetchImpl: typeof fetch = fetch): AdChartReader {
  const rows = queryRunner(cfg, fetchImpl);
  const q = <T>(sql: string, params: Record<string, Param>, signal?: AbortSignal) => rows<T>(sql, params, MAX_SECONDS, signal);
  const range = (fromMs: number, toMs: number) => ({ from: sec(fromMs), to: sec(toMs) });
  const bucketOf = (grain: '1h' | '1d') => (grain === '1h' ? 'toStartOfHour(event_time)' : 'toStartOfDay(event_time)');
  const ts = (v: unknown) => (num(v) > 0 ? num(v) * 1000 : null);

  return {
    async heatRows(grain, fromMs, toMs, signal) {
      type R = { t: number; n: number; i: number; f: number; l: number; p: number; a: number; ts: string[]; ta: string[] };
      const r = await q<R>(
        `SELECT toUnixTimestamp(bucket) AS t, sum(total_events) AS n, sum(issue_events) AS i, sum(fail_logons) AS f, sum(lockouts) AS l,
                sum(priv_changes) AS p, sum(account_changes) AS a, ${ipArr('topKIfMerge(3)(top_fail_src)')} AS ts, topKIfMerge(3)(top_fail_account) AS ta
         FROM ${AD_HEAT_TABLES[grain]} WHERE bucket >= toDateTime({from:UInt32}) AND bucket < toDateTime({to:UInt32}) GROUP BY bucket ORDER BY bucket`,
        range(fromMs, toMs),
        signal,
      );
      return r.map((x) => ({
        t: x.t * 1000,
        total: num(x.n),
        issue: num(x.i),
        fail: num(x.f),
        lockout: num(x.l),
        priv: num(x.p),
        accountChanges: num(x.a),
        topFailSrc: x.ts ?? [],
        topFailAccount: x.ta ?? [],
      }));
    },

    async heatEarliest(grain, signal) {
      const r = await q<{ t: number; n: number }>(`SELECT toUnixTimestamp(min(bucket)) AS t, count() AS n FROM ${AD_HEAT_TABLES[grain]}`, {}, signal);
      return num(r[0]?.n) > 0 && num(r[0]?.t) > 0 ? num(r[0]?.t) * 1000 : null;
    },

    async accountStats(fromMs, toMs, o, signal) {
      type R = { acc: string; f: number; l: number; s: number; rs: string[]; lf: number; ll: number; fs: string[]; lw: string[]; ls: string[]; lt: number[] };
      const r = await q<R>(
        `WITH ${ACCOUNT_KEY} AS ak
         SELECT ak AS acc, countIf(${FAIL}) AS f, countIf(${LOCK}) AS l,
                uniqExactIf(${SRC_KEY}, ${FAIL} AND src_ip_raw != '') AS s,
                topKIf(1)(reason, ${FAIL} AND reason != '') AS rs,
                toUnixTimestamp(maxIf(event_time, ${FAIL})) AS lf, toUnixTimestamp(maxIf(event_time, ${LOCK})) AS ll,
                topKIf(5)(${SRC_KEY}, ${FAIL} AND src_ip_raw != '') AS fs,
                topKIf(3)(workstation, ${LOCK} AND workstation != '') AS lw,
                topKIf(3)(${SRC_KEY}, ${LOCK} AND src_ip_raw != '') AS ls,
                arraySort(groupArrayIf({lockMax:UInt32})(toUnixTimestamp(event_time), ${LOCK})) AS lt
         FROM ${T} WHERE ${RANGE} AND (${FAIL} OR ${LOCK}) AND ak != ''${o.includeMachine ? '' : ` AND ${NOT_MACHINE}`}
         GROUP BY acc ORDER BY f + l DESC, acc LIMIT {lim:UInt32}`,
        { ...range(fromMs, toMs), lim: Math.max(1, Math.min(Math.floor(o.limit), 10_000)), lockMax: LOCK_TIMES_MAX },
        signal,
      );
      return r.map((x) => ({
        account: x.acc,
        fails: num(x.f),
        lockouts: num(x.l),
        failSources: num(x.s),
        topReason: x.rs?.[0] ?? '',
        lastFailAt: num(x.f) ? ts(x.lf) : null,
        lastLockAt: num(x.l) ? ts(x.ll) : null,
        failSrcIps: (x.fs ?? []).map(stripMapped),
        lockWorkstations: x.lw ?? [],
        lockSrcIps: (x.ls ?? []).map(stripMapped),
        lockTimes: (x.lt ?? []).map((v) => num(v) * 1000),
      }));
    },

    async failReasons(fromMs, toMs, limit, signal) {
      const r = await q<{ r: string; n: number }>(
        `SELECT reason AS r, count() AS n FROM ${T} WHERE ${RANGE} AND ${FAIL} GROUP BY r ORDER BY n DESC, r LIMIT {lim:UInt32}`,
        { ...range(fromMs, toMs), lim: Math.max(1, Math.min(Math.floor(limit), 100)) },
        signal,
      );
      return r.map((x) => ({ reason: x.r ?? '', count: num(x.n) }));
    },

    async failSources(fromMs, toMs, limit, signal) {
      const r = await q<{ ip: string; n: number; a: number }>(
        `SELECT ${SRC_KEY} AS ip, count() AS n, uniqExact(${ACCOUNT_KEY}) AS a FROM ${T} WHERE ${RANGE} AND ${FAIL} AND src_ip_raw != '' GROUP BY ip ORDER BY n DESC, ip LIMIT {lim:UInt32}`,
        { ...range(fromMs, toMs), lim: Math.max(1, Math.min(Math.floor(limit), 1000)) },
        signal,
      );
      return r.map((x) => ({ ip: stripMapped(x.ip), fails: num(x.n), accounts: num(x.a) }));
    },

    async privChanges(fromMs, toMs, limit, signal) {
      const r = await q<{ t: number; e: number; ac: string; tg: string; g: string; c: string; p: number }>(
        `SELECT toUnixTimestamp(event_time) AS t, event_id AS e, actor AS ac, target AS tg, group_name AS g, computer AS c, privileged AS p
         FROM ${T} WHERE ${RANGE} AND ${PRIV} ORDER BY event_time DESC, record_id DESC LIMIT {lim:UInt32}`,
        { ...range(fromMs, toMs), lim: Math.max(1, Math.min(Math.floor(limit), 1000)) },
        signal,
      );
      return r.map((x) => ({ t: num(x.t) * 1000, eventId: num(x.e), actor: x.ac ?? '', target: x.tg ?? '', group: x.g ?? '', computer: x.c ?? '', privileged: num(x.p) === 1 }));
    },

    async lifecycle(grain, fromMs, toMs, signal) {
      const keys = Object.keys(LIFECYCLE_IDS) as (keyof typeof LIFECYCLE_IDS)[];
      const r = await q<Record<string, number>>(
        `SELECT toUnixTimestamp(${bucketOf(grain)}) AS t, ${keys.map((k) => `countIf(event_id = ${LIFECYCLE_IDS[k]}) AS ${k}`).join(', ')}
         FROM ${T} WHERE ${RANGE} AND event_id IN (${Object.values(LIFECYCLE_IDS).join(', ')}) GROUP BY t ORDER BY t`,
        range(fromMs, toMs),
        signal,
      );
      return r.map((x) => ({ t: num(x.t) * 1000, ...(Object.fromEntries(keys.map((k) => [k, num(x[k])])) as Record<keyof typeof LIFECYCLE_IDS, number>) }));
    },

    async dcVolume(grain, fromMs, toMs, signal) {
      const r = await q<{ t: number; c: string; n: number; l: number }>(
        `SELECT toUnixTimestamp(${bucketOf(grain)}) AS t, computer AS c, count() AS n, toUnixTimestamp(max(event_time)) AS l FROM ${T} WHERE ${RANGE} GROUP BY t, c ORDER BY t, c LIMIT 50000`,
        range(fromMs, toMs),
        signal,
      );
      return r.map((x) => ({ t: num(x.t) * 1000, computer: x.c ?? '', count: num(x.n), last: num(x.l) * 1000 }));
    },

    async noAccountFails(fromMs, toMs, limit, signal) {
      const p = range(fromMs, toMs);
      const tot = (await q<{ n: number; w: number }>(`SELECT count() AS n, uniqExact(workstation) AS w FROM ${T} WHERE ${RANGE} AND ${NOACC}`, p, signal))[0];
      if (!num(tot?.n)) return { total: 0, sources: 0, items: [] };
      const r = await q<{ w: string; n: number; rs: string[]; l: number; dc: string[] }>(
        `SELECT workstation AS w, count() AS n, topKIf(1)(reason, reason != '') AS rs, toUnixTimestamp(max(event_time)) AS l, arraySort(groupUniqArray(5)(computer)) AS dc
         FROM ${T} WHERE ${RANGE} AND ${NOACC} GROUP BY w ORDER BY n DESC, w LIMIT {lim:UInt32}`,
        { ...p, lim: Math.max(1, Math.min(Math.floor(limit), 1000)) },
        signal,
      );
      return {
        total: num(tot?.n),
        sources: num(tot?.w),
        // 4776 的來源工作站常寫成 \\NAME,去掉開頭的反斜線
        items: r.map((x) => ({ workstation: String(x.w ?? '').replace(/^\\+/, ''), count: num(x.n), topReason: x.rs?.[0] ?? '', lastAt: num(x.l) * 1000, dcs: x.dc ?? [] })),
      };
    },

    slice: (f, rowsLimit, maxSeconds, signal) => runAdSlice(rows, T, f, rowsLimit, maxSeconds, signal),
  };
}

/** IPv4-mapped 去前綴(src_ip_raw 偶有 ::ffff:) */
const stripMapped = (ip: string) => String(ip ?? '').replace(/^::ffff:/i, '');

/* ───────────── 時段明細(熱 / 冷共用) ───────────── */

export const SLICE_METRICS = ['all', 'fail', 'lockout', 'priv'] as const;
export type AdSliceMetric = (typeof SLICE_METRICS)[number];

/** 條件:沿用 AD 明細查詢的 account / ip / computer(adWhere;包含比對、不分大小寫),另加事件類別 */
export interface AdSliceFilter extends Pick<AdChFilter, 'fromMs' | 'toMs' | 'account' | 'ip' | 'computer'> {
  metric?: AdSliceMetric;
}

export interface AdSliceSummary {
  total: number;
  /** 登入失敗(不含無帳號的驗證失敗) */
  fail: number;
  /** 無帳號的驗證失敗(4776 帳號空白;AC-01) */
  noAccount: number;
  lockout: number;
  priv: number;
  accountChanges: number;
  issue: number;
}

export interface AdSliceRow {
  time: number;
  eventId: number;
  channel: string;
  level: string;
  computer: string;
  account: string;
  actor: string;
  target: string;
  group: string;
  privileged: boolean;
  ip: string;
  workstation: string;
  reason: string;
  /** 訊息第一行(最多 200 字;不回完整訊息) */
  summary: string;
  source: string;
}

/** 時段明細配對統計(帳號 × 來源 IP × 原因;RA-02) */
export interface AdSlicePair {
  account: string;
  ip: string;
  reason: string;
  count: number;
}

export interface AdSliceData {
  summary: AdSliceSummary;
  top: { accounts: { key: string; count: number }[]; sources: { key: string; count: number }[]; eventIds: { key: number; count: number }[]; computers: { key: string; count: number }[]; reasons: { key: string; count: number }[] };
  /** 帳號 × 來源 IP × 原因配對統計(前 N 組;供 AI 解讀使用,RA-02) */
  pairs?: AdSlicePair[];
  rows: AdSliceRow[];
  more: boolean;
}

const METRIC_WHERE: Record<AdSliceMetric, string> = { all: '', fail: FAIL, lockout: LOCK, priv: PRIV };
const SLICE_TOP = 10;
const SLICE_PAIRS_TOP = 15;

/** 條件 → WHERE(純函式;時間 [fromMs, toMs)) */
export function adSliceWhere(f: AdSliceFilter): { where: string; params: Record<string, Param> } {
  const { where, params } = adWhere({ fromMs: f.fromMs, toMs: f.toMs, account: f.account, ip: f.ip, computer: f.computer }, paramBag());
  const m = METRIC_WHERE[f.metric ?? 'all'];
  return { where: m ? `${where} AND ${m}` : where, params };
}

/**
 * 時段明細:table 是原始表名(熱)或 Parquet 子查詢(冷,archive.ts adColdSource)。
 * 查詢依序執行(不並行)
 */
export async function runAdSlice(rows: RowsFn, table: string, f: AdSliceFilter, rowsLimit: number, maxSeconds: number, signal?: AbortSignal): Promise<AdSliceData> {
  const { where, params } = adSliceWhere(f);
  const q = <R>(sql: string, extra: Record<string, Param> = {}) => rows<R>(sql, { ...params, ...extra }, maxSeconds, signal);
  const top = async (expr: string, extra = '') =>
    (await q<{ k: string; n: number }>(`SELECT ${expr} AS k, count() AS n FROM ${table} WHERE ${where}${extra} GROUP BY k ORDER BY n DESC, k LIMIT ${SLICE_TOP}`)).map((x) => ({ key: x.k ?? '', count: num(x.n) }));
  const s = (
    await q<Record<string, number>>(
      `SELECT count() AS n, countIf(${FAIL}) AS f, countIf(${NOACC}) AS na, countIf(${LOCK}) AS l, countIf(${PRIV}) AS p, countIf(${ACC_CHANGE}) AS a, countIf(is_issue = 1) AS i FROM ${table} WHERE ${where}`,
    )
  )[0];
  // RA-03:summary.noAccount 以「時段全部事件」計算,不受 metric 篩選影響(否則 metric=fail 時恆為 0)
  let noAccount = num(s?.na);
  if (f.metric && f.metric !== 'all') {
    const base = adWhere({ fromMs: f.fromMs, toMs: f.toMs, account: f.account, ip: f.ip, computer: f.computer }, paramBag());
    const naRow = (await rows<{ na: number }>(`SELECT countIf(${NOACC}) AS na FROM ${table} WHERE ${base.where}`, base.params, maxSeconds, signal))[0];
    noAccount = num(naRow?.na);
  }
  const accounts = await top(ACCOUNT_KEY, ` AND ${ACCOUNT_KEY} != ''`);
  const sources = await top(SRC_KEY, ` AND src_ip_raw != ''`);
  const eventIds = (await top('event_id')).map((x) => ({ key: num(x.key), count: x.count }));
  const computers = await top('computer');
  const reasons = await top('reason', ` AND ${FAIL} AND reason != ''`);
  // RA-02:帳號 × 來源 IP × 原因配對統計(同事件實際組合,避免 AI 自行將獨立排行拼錯)
  const pairs = (
    await q<{ a: string; ip: string; r: string; n: number }>(
      `SELECT ${ACCOUNT_KEY} AS a, ${SRC_KEY} AS ip, reason AS r, count() AS n FROM ${table} WHERE ${where} AND (${ACCOUNT_KEY} != '' OR src_ip_raw != '' OR reason != '') GROUP BY a, ip, r ORDER BY n DESC, a, ip, r LIMIT ${SLICE_PAIRS_TOP}`,
    )
  ).map((x) => ({ account: x.a ?? '', ip: stripMapped(x.ip ?? ''), reason: x.r ?? '', count: num(x.n) }));
  type R = { t: number; e: number; ch: string; lv: string; c: string; ac: string; at: string; tg: string; g: string; p: number; ip: string; ws: string; rs: string; sm: string; so: string };
  const list = rowsLimit
    ? await q<R>(
        `SELECT toUnixTimestamp(event_time) AS t, event_id AS e, channel AS ch, level AS lv, computer AS c, account AS ac, actor AS at, target AS tg, group_name AS g,
                privileged AS p, src_ip_raw AS ip, workstation AS ws, reason AS rs, substringUTF8(splitByChar('\\n', message)[1], 1, 200) AS sm, source AS so
         FROM ${table} WHERE ${where} ORDER BY event_time DESC, record_id DESC LIMIT {lim:UInt16}`,
        { lim: rowsLimit + 1 },
      )
    : [];
  const more = list.length > rowsLimit;
  return {
    summary: { total: num(s?.n), fail: num(s?.f), noAccount, lockout: num(s?.l), priv: num(s?.p), accountChanges: num(s?.a), issue: num(s?.i) },
    top: { accounts, sources, eventIds, computers, reasons },
    pairs,
    rows: list.slice(0, rowsLimit).map((x) => ({
      time: num(x.t) * 1000,
      eventId: num(x.e),
      channel: x.ch ?? '',
      level: x.lv ?? '',
      computer: x.c ?? '',
      account: x.ac ?? '',
      actor: x.at ?? '',
      target: x.tg ?? '',
      group: x.g ?? '',
      privileged: num(x.p) === 1,
      ip: stripMapped(x.ip),
      workstation: x.ws ?? '',
      reason: x.rs ?? '',
      summary: x.sm ?? '',
      source: x.so ?? '',
    })),
    more,
  };
}
