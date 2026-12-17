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

/** Office / 編輯器原子存檔常見暫存副檔名與對應文件副檔名（勒索軟體監看「暫存檔互換」區分用） */
export const NAS_TEMP_SWAP_TEMP_EXTS = ['tmp', 'temp', 'wbk', 'asd'] as const;
export const NAS_TEMP_SWAP_DOC_EXTS = [
  'doc', 'docx', 'docm', 'dotx',
  'xls', 'xlsx', 'xlsm', 'xlsb',
  'ppt', 'pptx', 'pptm',
  'pdf', 'csv', 'rtf', 'txt',
  'odt', 'ods', 'odp',
  'dwg', 'dxf', 'psd', 'ai', 'vsd', 'vsdx',
] as const;

const TMP_EXT_SET = new Set<string>(NAS_TEMP_SWAP_TEMP_EXTS);
const DOC_EXT_SET = new Set<string>(['', ...NAS_TEMP_SWAP_DOC_EXTS]);

/** 判斷 (ext, extTo) 是否為 Office / 編輯器暫存檔互換（.tmp ↔ 文件副檔名或無副檔名） */
export function isTempFileSwap(ext: string, extTo: string): boolean {
  const a = ext.trim().replace(/^\./, '').toLowerCase();
  const b = extTo.trim().replace(/^\./, '').toLowerCase();
  if (a === b) return false;
  return (TMP_EXT_SET.has(a) && DOC_EXT_SET.has(b)) || (TMP_EXT_SET.has(b) && DOC_EXT_SET.has(a));
}

const TMP_EXT_SQL = `(${NAS_TEMP_SWAP_TEMP_EXTS.map((e) => `'${e}'`).join(',')})`;
const DOC_EXT_SQL = `('',${NAS_TEMP_SWAP_DOC_EXTS.map((e) => `'${e}'`).join(',')})`;
const IS_TMP_SWAP_SQL = `((lowerUTF8(ext) IN ${TMP_EXT_SQL} AND lowerUTF8(ext_to) IN ${DOC_EXT_SQL}) OR (lowerUTF8(ext_to) IN ${TMP_EXT_SQL} AND lowerUTF8(ext) IN ${DOC_EXT_SQL}))`;

function bucketExprFor(col: string, grain: HeatGrain): string {
  if (grain === '5m') return `toStartOfFiveMinutes(${col})`;
  if (grain === '1h') return `toStartOfHour(${col})`;
  return `toStartOfDay(${col})`;
}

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

export interface NasRuleCreateFileOp {
  eventTime: number;
  host: string;
  account: string;
  srcIp: string;
  share: string;
  path: string;
  ext: string;
}

/**
 * NF-4 / NF-8 候選列的 SQL 預先篩選條件(必須是規則判斷的超集合;精確判斷仍在 rules.ts)。
 * 建立 log 一天可達數百萬筆,不能把全部明細拉回 Node 再判斷(note 2182:每 5 分鐘 7–9 千筆)。
 */
export interface NasCreateCandidateFilter {
  /** 危險 / 雜湊外洩 / 計數型副檔名(小寫、無前導點) */
  riskExts: readonly string[];
  /** 套件目錄標記(小寫、斜線結尾,如 node_modules/);excludeJsInPackageDir 為 true 時排除套件目錄內的 .js */
  packageDirMarkers: readonly string[];
  excludeJsInPackageDir: boolean;
  /** 勒索信檔名樣式(* / ? 萬用字元,不分大小寫) */
  ransomNotePatterns: readonly string[];
}

/** NF-9 用:每 15 分鐘 × 帳號 × 副檔名 × 共用資料夾的程式 / 套件檔建立筆數(SQL 彙總,不帶路徑) */
export interface NasRuleCreateCodeBucket {
  /** 15 分鐘時段起點(毫秒) */
  bucket: number;
  account: string;
  host: string;
  /** 副檔名(小寫;無副檔名的套件目錄檔為 '') */
  ext: string;
  share: string;
  ips: string[];
  count: number;
  minT: number;
  maxT: number;
}

export interface NasCodeBucketFilter {
  codeExts: readonly string[];
  packageDirMarkers: readonly string[];
}

export interface NasCreatedRiskExtRow {
  ext: string;
  count: number;
  distinctAccounts: number;
  distinctShares: number;
}

export interface NasCreatedRiskAccountRow {
  account: string;
  count: number;
  topExts: string[];
  shares: string[];
}

/** B2: 規則輸入查詢列數上限(實查 limit + 1 筆,超過時保留最新時段並標 truncated: true) */
export const NAS_RULE_QUERY_LIMITS = {
  authEvents: 50_000,
  configEvents: 10_000,
  file5m: 50_000,
  sensitiveFileHours: 20_000,
  adFailEvents: 50_000,
  createFileOps: 50_000,
  createCodeBuckets: 50_000,
} as const;

/** 萬用字元樣式(* / ?)轉成 LIKE 片段(先跳脫 \ % _),小寫 */
export function wildcardToLike(pattern: string): string {
  return pattern
    .toLowerCase()
    .replace(/[\\%_]/g, (c) => `\\${c}`)
    .replace(/\*/g, '%')
    .replace(/\?/g, '_');
}

/** 方向控制字元(U+202D、U+202E、U+2066–U+2069;re2 語法) */
const BIDI_RE2 = '[\\x{202D}\\x{202E}\\x{2066}-\\x{2069}]';
const EXT_SAFE_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
/** nas_file_ops.ext 入庫時截到 16 字(ingest extractNasExt);比對時清單也要截到同長度,否則 searchconnector-ms 之類永遠比不到 */
export const NAS_EXT_COLUMN_MAX = 16;
const cleanExtList = (exts: readonly string[]) =>
  [
    ...new Set(
      exts
        .map((e) => e.trim().replace(/^\.+/, '').toLowerCase())
        .filter((e) => EXT_SAFE_RE.test(e))
        .map((e) => e.slice(0, NAS_EXT_COLUMN_MAX)),
    ),
  ].slice(0, 1000);
/** 把截斷後的副檔名還原成設定清單中的完整名稱(找不到就原樣) */
function restoreExt(stored: string, fullList: readonly string[]): string {
  if (stored.length < NAS_EXT_COLUMN_MAX) return stored;
  return fullList.find((e) => e.toLowerCase().slice(0, NAS_EXT_COLUMN_MAX) === stored) ?? stored;
}
const extArrayParam = (exts: readonly string[]) => `[${exts.map((x) => `'${x}'`).join(',')}]`;
/** 路徑正規化:小寫、反斜線轉斜線、前面補 / ;再找 '/<marker>' 即等同 rules.ts isPathInPackageDir */
const NORM_PATH_SQL = `concat('/', replaceAll(lowerUTF8(path), {bs:String}, '/'))`;

/** 產生套件目錄條件與參數(每個標記一個 String 參數,不自己拼字串常值) */
function packageDirCond(markers: readonly string[], params: Record<string, Param>): string {
  const list = [...new Set(markers.map((m) => m.trim().replace(/\\/g, '/').replace(/^\/+/, '').toLowerCase()).filter(Boolean))].slice(0, 200);
  if (!list.length) return '0';
  params.bs = '\\';
  return `(${list
    .map((m, i) => {
      params[`pm${i}`] = `/${m.endsWith('/') ? m : `${m}/`}`;
      return `position(${NORM_PATH_SQL}, {pm${i}:String}) > 0`;
    })
    .join(' OR ')})`;
}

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
  /**
   * 規則引擎用:期間內 NF-4 / NF-8 候選建立檔案明細(action='create' AND is_dir=0,且副檔名在風險清單、
   * 檔名含方向控制字元或符合勒索信樣式;時間由新到舊取最多 50,000 筆,超限截斷較早時段並回傳 truncated=true)
   */
  ruleCreateFileOps?(fromMs: number, toMs: number, filter: NasCreateCandidateFilter, signal?: AbortSignal): Promise<NasRuleQueryResult<NasRuleCreateFileOp>>;
  /** 規則引擎用:NF-9 程式 / 套件檔建立筆數,依 15 分鐘 × 帳號 × 副檔名 × 共用資料夾彙總(最多 50,000 列) */
  ruleCreateCodeBuckets?(fromMs: number, toMs: number, filter: NasCodeBucketFilter, signal?: AbortSignal): Promise<NasRuleQueryResult<NasRuleCreateCodeBucket>>;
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
  /* ───── NS-INSIGHT 分析儀表板唯讀彙總查詢(優先走 nas_file_5m / nas_heat_*,條件一律 query_params) ───── */
  file5mEarliest?(signal?: AbortSignal): Promise<number | null>;
  fileOpsEarliest?(signal?: AbortSignal): Promise<number | null>;
  eventsEarliest?(signal?: AbortSignal): Promise<number | null>;
  insightFileTrend?(grain: HeatGrain, fromMs: number, toMs: number, signal?: AbortSignal): Promise<{ t: number; delete: number; rename: number; move: number; create?: number }[]>;
  insightFileAccounts?(fromMs: number, toMs: number, limit: number, signal?: AbortSignal): Promise<{ account: string; delete: number; rename: number; move: number; create?: number; total: number }[]>;
  insightFileTopShares?(fromMs: number, toMs: number, limit: number, signal?: AbortSignal): Promise<{ share: string; delete: number; rename: number; move: number; create?: number; total: number }[]>;
  insightCreatedRiskFiles?(
    fromMs: number,
    toMs: number,
    exts: readonly string[],
    signal?: AbortSignal,
  ): Promise<{ byExt: NasCreatedRiskExtRow[]; topAccounts: NasCreatedRiskAccountRow[] }>;
  insightRansomwareTrend?(grain: HeatGrain, fromMs: number, toMs: number, signal?: AbortSignal): Promise<{ t: number; totalRenameMove: number; extChangedOther: number; extChangedTmpSwap: number }[]>;
  insightRansomwareTopExtTo?(
    fromMs: number,
    toMs: number,
    mode: 'other' | 'tmpSwap',
    limit: number,
    signal?: AbortSignal,
  ): Promise<{ extTo: string; count: number; distinctAccounts: number; distinctShares: number }[]>;
  insightRansomwareTopAccounts?(
    fromMs: number,
    toMs: number,
    mode: 'other' | 'tmpSwap',
    limit: number,
    signal?: AbortSignal,
  ): Promise<{ account: string; extChanged: number; totalRenameMove: number; firstAt: number; lastAt: number }[]>;
  insightAccessTrend?(grain: HeatGrain, fromMs: number, toMs: number, signal?: AbortSignal): Promise<{ t: number; shareAccess: number; loginOk: number; loginFail: number }[]>;
  insightAccessTopShares?(fromMs: number, toMs: number, limit: number, signal?: AbortSignal): Promise<{ share: string; count: number; distinctAccounts: number }[]>;
  insightAccessTopAccounts?(fromMs: number, toMs: number, action: 'share_access' | 'login_fail', limit: number, signal?: AbortSignal): Promise<{ account: string; count: number; distinctIps: number }[]>;
  insightAccessTopIps?(
    fromMs: number,
    toMs: number,
    action: 'all' | 'login_fail',
    limit: number,
    signal?: AbortSignal,
  ): Promise<{ srcIp: string; total: number; shareAccess: number; loginOk: number; loginFail: number }[]>;
  insightAccessAccountsSummary?(
    fromMs: number,
    toMs: number,
    limit: number,
    signal?: AbortSignal,
  ): Promise<{ account: string; total: number; shareAccess: number; loginOk: number; loginFail: number; lastAt: number }[]>;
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

    async ruleCreateFileOps(fromMs, toMs, filter, signal) {
      const cap = NAS_RULE_QUERY_LIMITS.createFileOps;
      const params: Record<string, Param> = { from: sec(fromMs), to: secCeil(toMs), lim: cap + 1, bidi: BIDI_RE2 };
      const ors: string[] = [`match(path, {bidi:String})`];
      const exts = cleanExtList(filter.riskExts);
      if (exts.length) {
        params.exts = extArrayParam(exts);
        const extCond = `ext IN {exts:Array(String)}`;
        if (filter.excludeJsInPackageDir && exts.includes('js')) {
          ors.push(`(${extCond} AND NOT (ext = 'js' AND ${packageDirCond(filter.packageDirMarkers, params)}))`);
        } else {
          ors.push(extCond);
        }
      }
      // 勒索信樣式比對完整路徑結尾('%' + 樣式):檔名符合 ⇒ 路徑必定符合,是超集合;精確比對檔名在 rules.ts
      filter.ransomNotePatterns.slice(0, 200).forEach((pat, i) => {
        params[`rp${i}`] = `%${wildcardToLike(pat)}`;
        ors.push(`lowerUTF8(path) LIKE {rp${i}:String}`);
      });
      type R = { et: number; host: string; account: string; ip: string; share: string; path: string; ext: string };
      const list = await q<R>(
        `SELECT toUnixTimestamp(event_time) AS et,
                host,
                account,
                ${ipStr('src_ip')} AS ip,
                share,
                path,
                ext
         FROM ${NAS_READ_TABLES.fileOps}
         WHERE event_time >= toDateTime({from:UInt32}) AND event_time < toDateTime({to:UInt32})
           AND action = 'create'
           AND is_dir = 0
           AND account != ''
           AND (${ors.join(' OR ')})
         ORDER BY event_time DESC
         LIMIT {lim:UInt32}`,
        params,
        signal,
      );
      const truncated = list.length > cap;
      const sliced = list.slice(0, cap).reverse();
      return {
        truncated,
        rows: sliced.map((r) => ({
          eventTime: num(r.et) * 1000,
          host: String(r.host ?? ''),
          account: String(r.account ?? ''),
          srcIp: stripMapped(String(r.ip ?? '')),
          share: String(r.share ?? ''),
          path: String(r.path ?? ''),
          ext: String(r.ext ?? ''),
        })),
      };
    },

    async ruleCreateCodeBuckets(fromMs, toMs, filter, signal) {
      const cap = NAS_RULE_QUERY_LIMITS.createCodeBuckets;
      const params: Record<string, Param> = { from: sec(fromMs), to: secCeil(toMs), lim: cap + 1 };
      const ors: string[] = [];
      const exts = cleanExtList(filter.codeExts);
      if (exts.length) {
        params.exts = extArrayParam(exts);
        ors.push(`ext IN {exts:Array(String)}`);
      }
      const pkg = packageDirCond(filter.packageDirMarkers, params);
      if (pkg !== '0') ors.push(pkg);
      if (!ors.length) return { rows: [], truncated: false };
      type R = { b: number; account: string; ex: string; share: string; host: string; ips: string[]; n: number; mn: number; mx: number };
      // 只回彙總計數,不帶路徑;同帳號每 15 分鐘的列數上限為「副檔名 × 共用資料夾」組合數
      const list = await q<R>(
        `SELECT toUnixTimestamp(toStartOfInterval(event_time, INTERVAL 15 MINUTE)) AS b,
                account,
                ext AS ex,
                share,
                any(host) AS host,
                groupUniqArray(5)(${ipStr('src_ip')}) AS ips,
                count() AS n,
                toUnixTimestamp(min(event_time)) AS mn,
                toUnixTimestamp(max(event_time)) AS mx
         FROM ${NAS_READ_TABLES.fileOps}
         WHERE event_time >= toDateTime({from:UInt32}) AND event_time < toDateTime({to:UInt32})
           AND action = 'create'
           AND is_dir = 0
           AND account != ''
           AND (${ors.join(' OR ')})
         GROUP BY b, account, ex, share
         ORDER BY b DESC
         LIMIT {lim:UInt32}`,
        params,
        signal,
      );
      const truncated = list.length > cap;
      return {
        truncated,
        rows: list.slice(0, cap).reverse().map((r) => ({
          bucket: num(r.b) * 1000,
          account: String(r.account ?? ''),
          host: String(r.host ?? ''),
          ext: String(r.ex ?? ''),
          share: String(r.share ?? ''),
          ips: (r.ips ?? []).map((x) => stripMapped(String(x))).filter(Boolean),
          count: num(r.n),
          minT: num(r.mn) * 1000,
          maxT: num(r.mx) * 1000,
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

    async file5mEarliest(signal) {
      const res = await q<{ t: number; n: number }>(
        `SELECT toUnixTimestamp(min(bucket)) AS t, count() AS n FROM ${NAS_READ_TABLES.file5m}`,
        {},
        signal,
      );
      return num(res[0]?.n) > 0 && num(res[0]?.t) > 0 ? num(res[0]?.t) * 1000 : null;
    },

    async fileOpsEarliest(signal) {
      const res = await q<{ t: number; n: number }>(
        `SELECT toUnixTimestamp(min(event_time)) AS t, count() AS n FROM ${NAS_READ_TABLES.fileOps}`,
        {},
        signal,
      );
      return num(res[0]?.n) > 0 && num(res[0]?.t) > 0 ? num(res[0]?.t) * 1000 : null;
    },

    async eventsEarliest(signal) {
      const res = await q<{ t: number; n: number }>(
        `SELECT toUnixTimestamp(min(event_time)) AS t, count() AS n FROM ${NAS_READ_TABLES.events}`,
        {},
        signal,
      );
      return num(res[0]?.n) > 0 && num(res[0]?.t) > 0 ? num(res[0]?.t) * 1000 : null;
    },

    async insightFileTrend(grain, fromMs, toMs, signal) {
      const expr = bucketExprFor('bucket', grain);
      const list = await q<{ t: number; del: number; ren: number; mov: number; crt: number }>(
        `SELECT toUnixTimestamp(${expr}) AS t,
                sumIf(op_count, action = 'delete') AS del,
                sumIf(op_count, action = 'rename') AS ren,
                sumIf(op_count, action = 'move') AS mov,
                sumIf(op_count, action = 'create') AS crt
         FROM ${NAS_READ_TABLES.file5m}
         WHERE bucket >= toDateTime({from:UInt32}) AND bucket < toDateTime({to:UInt32})
           AND action IN ('delete', 'rename', 'move', 'create')
         GROUP BY t
         ORDER BY t`,
        { from: sec(fromMs), to: secCeil(toMs) },
        signal,
      );
      return list.map((r) => ({
        t: num(r.t) * 1000,
        delete: num(r.del),
        rename: num(r.ren),
        move: num(r.mov),
        create: num(r.crt),
      }));
    },

    async insightFileAccounts(fromMs, toMs, limit, signal) {
      const lim = Math.min(Math.max(1, Math.floor(limit)), 1000);
      const list = await q<{ account: string; del: number; ren: number; mov: number; crt: number; tot: number }>(
        `SELECT account,
                sumIf(op_count, action = 'delete') AS del,
                sumIf(op_count, action = 'rename') AS ren,
                sumIf(op_count, action = 'move') AS mov,
                sumIf(op_count, action = 'create') AS crt,
                sum(op_count) AS tot
         FROM ${NAS_READ_TABLES.file5m}
         WHERE bucket >= toDateTime({from:UInt32}) AND bucket < toDateTime({to:UInt32})
           AND action IN ('delete', 'rename', 'move', 'create')
           AND account != ''
         GROUP BY account
         ORDER BY tot DESC, account ASC
         LIMIT {lim:UInt32}`,
        { from: sec(fromMs), to: secCeil(toMs), lim },
        signal,
      );
      return list.map((r) => ({
        account: String(r.account ?? ''),
        delete: num(r.del),
        rename: num(r.ren),
        move: num(r.mov),
        create: num(r.crt),
        total: num(r.tot),
      }));
    },

    async insightFileTopShares(fromMs, toMs, limit, signal) {
      const lim = Math.min(Math.max(1, Math.floor(limit)), 100);
      const list = await q<{ share: string; del: number; ren: number; mov: number; crt: number; tot: number }>(
        `SELECT share,
                sumIf(op_count, action = 'delete') AS del,
                sumIf(op_count, action = 'rename') AS ren,
                sumIf(op_count, action = 'move') AS mov,
                sumIf(op_count, action = 'create') AS crt,
                sum(op_count) AS tot
         FROM ${NAS_READ_TABLES.file5m}
         WHERE bucket >= toDateTime({from:UInt32}) AND bucket < toDateTime({to:UInt32})
           AND action IN ('delete', 'rename', 'move', 'create')
           AND share != ''
         GROUP BY share
         ORDER BY tot DESC, share ASC
         LIMIT {lim:UInt32}`,
        { from: sec(fromMs), to: secCeil(toMs), lim },
        signal,
      );
      return list.map((r) => ({
        share: String(r.share ?? ''),
        delete: num(r.del),
        rename: num(r.ren),
        move: num(r.mov),
        create: num(r.crt),
        total: num(r.tot),
      }));
    },

    async insightCreatedRiskFiles(fromMs, toMs, exts, signal) {
      const cleanExts = cleanExtList(exts).slice(0, 500);
      if (!cleanExts.length) return { byExt: [], topAccounts: [] };
      const extArrParam = extArrayParam(cleanExts);
      const [extRows, accRows] = await Promise.all([
        q<{ ex: string; n: number; accs: number; shs: number }>(
          `SELECT lowerUTF8(ext) AS ex,
                  count() AS n,
                  uniqExactIf(account, account != '') AS accs,
                  uniqExactIf(share, share != '') AS shs
           FROM ${NAS_READ_TABLES.fileOps}
           WHERE event_time >= toDateTime({from:UInt32}) AND event_time < toDateTime({to:UInt32})
             AND action = 'create'
             AND is_dir = 0
             AND lowerUTF8(ext) IN {exts:Array(String)}
           GROUP BY ex
           ORDER BY n DESC, ex ASC
           LIMIT 200`,
          { from: sec(fromMs), to: secCeil(toMs), exts: extArrParam },
          signal,
        ),
        q<{ account: string; n: number; te: string[]; shs: string[] }>(
          `SELECT account,
                  count() AS n,
                  topK(5)(lowerUTF8(ext)) AS te,
                  groupUniqArray(5)(share) AS shs
           FROM ${NAS_READ_TABLES.fileOps}
           WHERE event_time >= toDateTime({from:UInt32}) AND event_time < toDateTime({to:UInt32})
             AND action = 'create'
             AND is_dir = 0
             AND account != ''
             AND lowerUTF8(ext) IN {exts:Array(String)}
           GROUP BY account
           ORDER BY n DESC, account ASC
           LIMIT 10`,
          { from: sec(fromMs), to: secCeil(toMs), exts: extArrParam },
          signal,
        ),
      ]);
      return {
        byExt: extRows.map((r) => ({
          ext: restoreExt(String(r.ex ?? ''), exts),
          count: num(r.n),
          distinctAccounts: num(r.accs),
          distinctShares: num(r.shs),
        })),
        topAccounts: accRows.map((r) => ({
          account: String(r.account ?? ''),
          count: num(r.n),
          topExts: (r.te ?? []).filter(Boolean).map((x) => restoreExt(String(x), exts)),
          shares: (r.shs ?? []).filter(Boolean),
        })),
      };
    },

    async insightRansomwareTrend(grain, fromMs, toMs, signal) {
      const expr = bucketExprFor('event_time', grain);
      const list = await q<{ t: number; tot: number; other: number; tmp: number }>(
        `SELECT toUnixTimestamp(${expr}) AS t,
                count() AS tot,
                countIf(lowerUTF8(ext) != lowerUTF8(ext_to) AND NOT (${IS_TMP_SWAP_SQL})) AS other,
                countIf(lowerUTF8(ext) != lowerUTF8(ext_to) AND (${IS_TMP_SWAP_SQL})) AS tmp
         FROM ${NAS_READ_TABLES.fileOps}
         WHERE event_time >= toDateTime({from:UInt32}) AND event_time < toDateTime({to:UInt32})
           AND action IN ('rename', 'move')
         GROUP BY t
         ORDER BY t`,
        { from: sec(fromMs), to: secCeil(toMs) },
        signal,
      );
      return list.map((r) => ({
        t: num(r.t) * 1000,
        totalRenameMove: num(r.tot),
        extChangedOther: num(r.other),
        extChangedTmpSwap: num(r.tmp),
      }));
    },

    async insightRansomwareTopExtTo(fromMs, toMs, mode, limit, signal) {
      const lim = Math.min(Math.max(1, Math.floor(limit)), 50);
      const modePred = mode === 'tmpSwap' ? `(${IS_TMP_SWAP_SQL})` : `NOT (${IS_TMP_SWAP_SQL})`;
      const list = await q<{ extt: string; n: number; accs: number; shs: number }>(
        `SELECT lowerUTF8(ext_to) AS extt,
                count() AS n,
                uniqExactIf(account, account != '') AS accs,
                uniqExactIf(share, share != '') AS shs
         FROM ${NAS_READ_TABLES.fileOps}
         WHERE event_time >= toDateTime({from:UInt32}) AND event_time < toDateTime({to:UInt32})
           AND action IN ('rename', 'move')
           AND lowerUTF8(ext) != lowerUTF8(ext_to)
           AND ext_to != ''
           AND ${modePred}
         GROUP BY extt
         ORDER BY n DESC, extt ASC
         LIMIT {lim:UInt32}`,
        { from: sec(fromMs), to: secCeil(toMs), lim },
        signal,
      );
      return list.map((r) => ({
        extTo: String(r.extt ?? ''),
        count: num(r.n),
        distinctAccounts: num(r.accs),
        distinctShares: num(r.shs),
      }));
    },

    async insightRansomwareTopAccounts(fromMs, toMs, mode, limit, signal) {
      const lim = Math.min(Math.max(1, Math.floor(limit)), 50);
      const cond =
        mode === 'tmpSwap'
          ? `lowerUTF8(ext) != lowerUTF8(ext_to) AND (${IS_TMP_SWAP_SQL})`
          : `lowerUTF8(ext) != lowerUTF8(ext_to) AND NOT (${IS_TMP_SWAP_SQL})`;
      const list = await q<{ account: string; ec: number; tot: number; firstAt: number; lastAt: number }>(
        `SELECT account,
                countIf(${cond}) AS ec,
                count() AS tot,
                toUnixTimestamp(minIf(event_time, ${cond})) AS firstAt,
                toUnixTimestamp(maxIf(event_time, ${cond})) AS lastAt
         FROM ${NAS_READ_TABLES.fileOps}
         WHERE event_time >= toDateTime({from:UInt32}) AND event_time < toDateTime({to:UInt32})
           AND action IN ('rename', 'move')
           AND account != ''
         GROUP BY account
         HAVING ec > 0
         ORDER BY ec DESC, account ASC
         LIMIT {lim:UInt32}`,
        { from: sec(fromMs), to: secCeil(toMs), lim },
        signal,
      );
      return list.map((r) => ({
        account: String(r.account ?? ''),
        extChanged: num(r.ec),
        totalRenameMove: num(r.tot),
        firstAt: num(r.firstAt) * 1000,
        lastAt: num(r.lastAt) * 1000,
      }));
    },

    async insightAccessTrend(grain, fromMs, toMs, signal) {
      const expr = bucketExprFor('event_time', grain);
      const list = await q<{ t: number; sa: number; ok: number; fail: number }>(
        `SELECT toUnixTimestamp(${expr}) AS t,
                countIf(action = 'share_access') AS sa,
                countIf(action = 'login_ok') AS ok,
                countIf(action = 'login_fail') AS fail
         FROM ${NAS_READ_TABLES.events}
         WHERE event_time >= toDateTime({from:UInt32}) AND event_time < toDateTime({to:UInt32})
           AND action IN ('share_access', 'login_ok', 'login_fail')
         GROUP BY t
         ORDER BY t`,
        { from: sec(fromMs), to: secCeil(toMs) },
        signal,
      );
      return list.map((r) => ({
        t: num(r.t) * 1000,
        shareAccess: num(r.sa),
        loginOk: num(r.ok),
        loginFail: num(r.fail),
      }));
    },

    async insightAccessTopShares(fromMs, toMs, limit, signal) {
      const lim = Math.min(Math.max(1, Math.floor(limit)), 50);
      const list = await q<{ share: string; n: number; accs: number }>(
        `SELECT target AS share,
                count() AS n,
                uniqExactIf(account, account != '') AS accs
         FROM ${NAS_READ_TABLES.events}
         WHERE event_time >= toDateTime({from:UInt32}) AND event_time < toDateTime({to:UInt32})
           AND action = 'share_access'
           AND target != ''
         GROUP BY share
         ORDER BY n DESC, share ASC
         LIMIT {lim:UInt32}`,
        { from: sec(fromMs), to: secCeil(toMs), lim },
        signal,
      );
      return list.map((r) => ({
        share: String(r.share ?? ''),
        count: num(r.n),
        distinctAccounts: num(r.accs),
      }));
    },

    async insightAccessTopAccounts(fromMs, toMs, action, limit, signal) {
      const lim = Math.min(Math.max(1, Math.floor(limit)), 50);
      const list = await q<{ account: string; n: number; ips: number }>(
        `SELECT account,
                count() AS n,
                uniqExactIf(${ipStr('src_ip')}, src_ip != toIPv6('::')) AS ips
         FROM ${NAS_READ_TABLES.events}
         WHERE event_time >= toDateTime({from:UInt32}) AND event_time < toDateTime({to:UInt32})
           AND action = {act:String}
           AND account != ''
         GROUP BY account
         ORDER BY n DESC, account ASC
         LIMIT {lim:UInt32}`,
        { from: sec(fromMs), to: secCeil(toMs), act: action, lim },
        signal,
      );
      return list.map((r) => ({
        account: String(r.account ?? ''),
        count: num(r.n),
        distinctIps: num(r.ips),
      }));
    },

    async insightAccessTopIps(fromMs, toMs, action, limit, signal) {
      const lim = Math.min(Math.max(1, Math.floor(limit)), 50);
      const actFilter = action === 'login_fail' ? `action = 'login_fail'` : `action IN ('share_access', 'login_ok', 'login_fail')`;
      const list = await q<{ ip: string; tot: number; sa: number; ok: number; fail: number }>(
        `SELECT ${ipStr('src_ip')} AS ip,
                count() AS tot,
                countIf(action = 'share_access') AS sa,
                countIf(action = 'login_ok') AS ok,
                countIf(action = 'login_fail') AS fail
         FROM ${NAS_READ_TABLES.events}
         WHERE event_time >= toDateTime({from:UInt32}) AND event_time < toDateTime({to:UInt32})
           AND src_ip != toIPv6('::')
           AND ${actFilter}
         GROUP BY ip
         ORDER BY tot DESC, ip ASC
         LIMIT {lim:UInt32}`,
        { from: sec(fromMs), to: secCeil(toMs), lim },
        signal,
      );
      return list.map((r) => ({
        srcIp: stripMapped(String(r.ip ?? '')),
        total: num(r.tot),
        shareAccess: num(r.sa),
        loginOk: num(r.ok),
        loginFail: num(r.fail),
      }));
    },

    async insightAccessAccountsSummary(fromMs, toMs, limit, signal) {
      const lim = Math.min(Math.max(1, Math.floor(limit)), 500);
      const list = await q<{ account: string; tot: number; sa: number; ok: number; fail: number; last: number }>(
        `SELECT account,
                count() AS tot,
                countIf(action = 'share_access') AS sa,
                countIf(action = 'login_ok') AS ok,
                countIf(action = 'login_fail') AS fail,
                toUnixTimestamp(max(event_time)) AS last
         FROM ${NAS_READ_TABLES.events}
         WHERE event_time >= toDateTime({from:UInt32}) AND event_time < toDateTime({to:UInt32})
           AND account != ''
           AND action IN ('share_access', 'login_ok', 'login_fail')
         GROUP BY account
         ORDER BY tot DESC, account ASC
         LIMIT {lim:UInt32}`,
        { from: sec(fromMs), to: secCeil(toMs), lim },
        signal,
      );
      return list.map((r) => ({
        account: String(r.account ?? ''),
        total: num(r.tot),
        shareAccess: num(r.sa),
        loginOk: num(r.ok),
        loginFail: num(r.fail),
        lastAt: num(r.last) * 1000,
      }));
    },
  };
}
