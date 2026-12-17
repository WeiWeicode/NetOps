/**
 * 群暉 NAS Syslog API 呼叫與型別(NS-9;對應 NS-8 backend/src/modules/nas/routes.ts 與 docs/API.md §19)。
 * 一律經 @/api/gateway(web-kit),頁面不直接 fetch;前端不存 Token(AGENT.md §7.1)。
 * 檔名、路徑、帳號與關聯姓名一律由頁面以純文字顯示(不用 v-html,§7.4)。
 */
import { readCookie } from '@giganexus/web-kit';
import { ApiError, filenameOf, http, redirectToLogin, refreshSession, withQuery, type Query } from './gateway';
import { fmtSize } from './format';

/* ───────────── 共用關聯型別(與 NS-10 對齊;無值時畫面不顯示) ───────────── */

export interface NasCorrelation {
  account?: {
    domain?: string | null;
    externalDomain?: boolean;
    displayName?: string | null;
    department?: string | null;
    ouPath?: string | null;
    disabled?: boolean | null;
    disabledLogin?: boolean;
  };
  endpoint?: {
    ipName?: string | null;
    department?: string | null;
    computerName?: string | null;
    deviceUser?: string | null;
    deviceAccount?: string | null;
    userMismatch?: boolean;
    knownSource?: boolean;
  };
  vpn?: {
    isVpn: boolean;
    vpnAccount?: string | null;
    accountMismatch?: boolean;
    region?: string | null;
  };
  ad?: {
    correlationEnabled: boolean;
    note?: string;
    failCount?: number;
    eventIds?: number[];
    lockoutCount?: number;
    disabledAccountLogin?: boolean;
  };
  pa?: {
    trafficStatus?: 'observed' | 'not-visible';
    trafficNote?: string;
    bytes?: number;
    sessions?: number;
    threatCount?: number;
    threatNames?: string[];
  };
  flags?: string[];
  notes?: string[];
}

/* ───────────── 規則與設定型別 ───────────── */

export type NasRuleCategory = 'auth' | 'file' | 'config' | 'backup';
export type NasFindingSeverity = 'critical' | 'high' | 'medium' | 'low' | 'info';
export type NasRuleSampleStatus = 'ready' | 'partial' | 'pending-sample' | 'no-source';
export type NasRuleConfigStatus = 'configured' | 'unset' | 'not-required';
export type NasRuleEffectiveStatus = 'active' | 'degraded' | 'disabled' | 'disabled-unset' | 'pending-sample' | 'no-source';

export type NasListKey =
  | 'sensitiveShares'
  | 'adminAccounts'
  | 'serviceAccounts'
  | 'itAdminIps'
  | 'allowedPackages'
  | 'expectedBackupJobs';

export interface NasListStatusItem {
  key: NasListKey;
  configured: boolean;
  count: number;
  status: 'configured' | 'unset';
  label: '已設定' | '未設定';
  affectedRules: string[];
  degradedBehavior: string;
}

export type NasListStatusMap = Record<NasListKey, NasListStatusItem>;

export interface NasRuleCatalogEntry {
  code: string;
  id: string;
  category: NasRuleCategory;
  title: string;
  window: string;
  thresholdKey?: string;
  defaultThreshold?: number;
  defaultSeverity: NasFindingSeverity;
  subjectType: 'account' | 'src_ip' | 'host' | 'share' | 'job' | 'package';
  sampleStatus: NasRuleSampleStatus;
  requiredLists: NasListKey[];
  optionalLists: NasListKey[];
  missingSampleNote?: string;
  whenConfiguredNote?: string;
  currentThreshold: number | null;
  configStatus: NasRuleConfigStatus;
  effectiveStatus: NasRuleEffectiveStatus;
  statusLabel: string;
  missingLists: NasListKey[];
}

export interface NasOffHoursConfig {
  startHour: number;
  endHour: number;
  holidays: string[];
}

export interface NasConfig {
  sensitiveShares: string[];
  adminAccounts: string[];
  serviceAccounts: string[];
  itAdminIps: string[];
  allowedPackages: string[];
  expectedBackupJobs: string[];
  offHours: NasOffHoursConfig;
  thresholds: Record<string, number>;
  ransomNotePatterns: string[];
  dangerousExtensions?: string[];
  hashLeakExtensions?: string[];
  countOnlyExtensions?: string[];
  dangerousAllowShares?: string[];
  codeFileExtensions?: string[];
  packageDirMarkers?: string[];
  codeBurstEnabled?: boolean;
  maintenanceUntil: string | null;
  clockSkewSec: number;
  adCorrelationEnabled: boolean;
  fileLogSilentEnabled: boolean;
}

export interface NasConfigHistoryItem {
  version: number;
  updatedAt: string | null;
  updatedBy: { emp: string; name: string } | null;
  archivedAt: string;
}

export interface NasSettingsResponse {
  version: number;
  source: 'file' | 'default' | 'invalid';
  updatedAt: string | null;
  updatedBy: { emp: string; name: string } | null;
  config: NasConfig;
  listStatus: NasListStatusMap;
  ruleCatalog: NasRuleCatalogEntry[];
  history: NasConfigHistoryItem[];
  errors?: { field: string; message: string }[];
}

/* ───────────── 狀態、總覽、熱力圖型別 ───────────── */

export interface NasHostStatus {
  host: string;
  lastReceivedAt: string | null;
  silentMinutes: number | null;
  silentAlert: boolean;
  received: number;
  receivedEvents: number;
  receivedFiles: number;
  truncated: number;
  dropped: number;
  rateLimited: number;
  droppedBackpressureTimeout?: number;
  redisErrors: number;
  connections: number;
  lastDroppedAt?: string | null;
  paused?: boolean;
  pausedSeconds?: number;
}

export interface NasStatusResponse {
  generatedAt: string;
  redisAvailable: boolean;
  notice?: string;
  maintenance: { active: boolean; until: string | null };
  hosts: NasHostStatus[];
  globalDropped: {
    unallowedHost: number;
    malformed: number;
    connLimit: number;
    tlsError: number;
    rateLimited: number;
    redisError: number;
    activeConnections: number;
    lastDroppedAt: string | null;
  };
  mirror: {
    configured: boolean;
    sent: number;
    failed: number;
    dropped: number;
    retried: number;
    queuedItems: number;
    queuedBytes: number;
    updatedAt: string | null;
  };
  ingest: {
    state: string;
    lagAlert: boolean;
    maxOldestAgeMs: number;
    failing: number;
    insertFailures: number;
    lastInsertAt: string | null;
    aliveAt: string | null;
    heartbeatUpdatedAt: string | null;
    streams: {
      events: { pending: number; oldestAgeMs: number; inserted: number; parseErrors: number; gapCount: number; lagMs: number | null };
      files: { pending: number; oldestAgeMs: number; inserted: number; readStageInserted: number; parseErrors: number; gapCount: number; lagMs: number | null };
    };
    recentGaps: { type: string; kind: string; from: string; to: string; missed: number | null; detectedAt: string }[];
    archive: {
      enabled: boolean;
      state: string | null;
      lastRunAt: string | null;
      lastOkDay: string | null;
      nasPending: number;
      lastError: string | null;
    };
  };
}

export interface NasOverviewKpi {
  totalEvents: number;
  failLogins: number;
  autoblocks: number;
  adminLogins: number;
  configChanges: number;
  backupIssues: number;
  fileTotal: number;
  fileDelete: number;
  fileRename: number;
  fileCreate?: number;
  /** API 仍回傳此兩欄，不收集 Write / Read，畫面不顯示 */
  fileWrite: number;
  fileRead: number;
}

export interface NasOverviewTrendPoint extends NasOverviewKpi {
  t: string;
}

export interface NasOverviewTopFinding {
  rule: string;
  ruleId: string;
  category: NasRuleCategory;
  title: string;
  severity: NasFindingSeverity;
  count: number;
  firstAt: string;
  lastAt: string;
}

export interface NasOverviewResponse {
  generatedAt: string;
  from: string;
  to: string;
  hours: number;
  kpi: NasOverviewKpi;
  byCategory: { auth: number; config: number; backup: number; system: number; other: number };
  trend: NasOverviewTrendPoint[];
  topFindings: NasOverviewTopFinding[];
  statusSummary: {
    redisAvailable: boolean;
    ingestState: string;
    lagAlert: boolean;
    hostCount: number;
    silentAlert: boolean;
    maintenanceActive: boolean;
  };
  listStatus: NasListStatusMap;
  coverage: { since: string | null; eventsRetentionDays: number; fileOpsRetentionDays: number };
  dataComplete: boolean;
  incompleteReasons: string[];
  notes?: string[];
}

export type NasHeatGranularity = 'year' | 'month' | 'day' | 'week';
export type NasHeatMetric = 'all' | 'auth' | 'file' | 'config' | 'backup' | 'delete' | 'rename';

export interface NasHeatTip {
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

export interface NasHeatCell {
  t: string;
  v: number | null;
  level: 0 | 1 | 2 | 3 | 4;
  tip: NasHeatTip;
}

export interface NasHeatWeekCell {
  dow: number;
  hour: number;
  v: number | null;
  level: 0 | 1 | 2 | 3 | 4;
  hours: number;
}

export interface NasTimeHeatmapResponse {
  granularity: 'year' | 'month' | 'day';
  metric: NasHeatMetric;
  date: string;
  from: string;
  to: string;
  bucketSeconds: number;
  coverage: { since: string | null };
  levels: { method: 'quantile'; thresholds: number[] };
  cells: NasHeatCell[];
  generatedAt: string;
}

export interface NasWeekHeatmapResponse {
  granularity: 'week';
  metric: NasHeatMetric;
  date: string;
  weeks: number;
  from: string;
  to: string;
  coverage: { since: string | null };
  levels: { method: 'quantile'; thresholds: number[] };
  cells: NasHeatWeekCell[];
  generatedAt: string;
}

export type NasHeatmapResponse = NasTimeHeatmapResponse | NasWeekHeatmapResponse;
export const isNasWeekHeatmap = (r: NasHeatmapResponse): r is NasWeekHeatmapResponse => r.granularity === 'week';

/* ───────────── 明細、彙總與發現型別 ───────────── */

export interface NasEventItem {
  time: string;
  receivedAt: string;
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
  correlation?: NasCorrelation;
  dataComplete: boolean;
  incompleteReasons: string[];
  notes?: string[];
}

export interface NasEventsResponse {
  items: NasEventItem[];
  total: number;
  page: number;
  pageSize: number;
  from: string;
  to: string;
  retentionDays: number;
  dataComplete: boolean;
  incompleteReasons: string[];
  notes?: string[];
}

export interface NasFileOpItem {
  time: string;
  receivedAt: string;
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
  correlation?: NasCorrelation;
  dataComplete: boolean;
  incompleteReasons: string[];
  notes?: string[];
}

export interface NasFileOpsResponse {
  items: NasFileOpItem[];
  total: number;
  page: number;
  pageSize: number;
  from: string;
  to: string;
  retentionDays: number;
  dataComplete: boolean;
  incompleteReasons: string[];
  notes?: string[];
}

export interface NasFileActivityItem {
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
  correlation?: NasCorrelation;
  dataComplete: boolean;
  incompleteReasons: string[];
  notes?: string[];
}

export interface NasFileActivitiesResponse {
  items: NasFileActivityItem[];
  total: number;
  page: number;
  pageSize: number;
  from: string;
  to: string;
  dataComplete: boolean;
  incompleteReasons: string[];
  notes?: string[];
}

export interface NasFindingItem {
  key: string;
  rule: string;
  ruleId: string;
  category: NasRuleCategory;
  title: string;
  severity: NasFindingSeverity;
  subjectType: 'account' | 'src_ip' | 'host' | 'share' | 'job' | 'package';
  subject: string;
  host: string;
  account?: string;
  srcIp?: string;
  share?: string;
  count: number;
  threshold: number | null;
  window: string;
  firstAt: string;
  lastAt: string;
  summary: string;
  evidenceSummary: Record<string, unknown>;
  correlation?: NasCorrelation;
  dataComplete: boolean;
  incompleteReasons: string[];
  notes?: string[];
}

export interface NasFindingsResponse {
  generatedAt: string;
  from: string;
  to: string;
  stale: boolean;
  dataComplete: boolean;
  incompleteReasons: string[];
  notes?: string[];
  summary: { total: number; bySeverity: Record<NasFindingSeverity, number> };
  listStatus: NasListStatusMap;
  rules: NasRuleCatalogEntry[];
  items: NasFindingItem[];
}

export interface NasFindingDetailResponse {
  finding: NasFindingItem;
  evidence: {
    events: NasEventItem[];
    fileOps: NasFileOpItem[];
    activities: NasFileActivityItem[];
  };
  dataComplete: boolean;
  incompleteReasons: string[];
  notes?: string[];
}

export interface NasExportJobView {
  id: string;
  kind: string;
  status: 'queued' | 'running' | 'done' | 'failed' | 'cancelled';
  error?: { code?: string; message?: string };
  result?: { filename: string; rowCount: number; dataset: 'events' | 'file-ops' };
}

/* ───────────── 分析儀表板(GET /v1/nas/insight)型別 ───────────── */

export type NasInsightTab = 'all' | 'files' | 'ransomware' | 'access' | 'quality';
export type NasInsightGrain = '5m' | '1h' | '1d';

export interface NasInsightFileAccountRow {
  account: string;
  displayName?: string;
  department?: string;
  externalDomain: boolean;
  delete: number;
  rename: number;
  move: number;
  create?: number;
  total: number;
}

export interface NasInsightDepartmentRow {
  department: string;
  delete: number;
  rename: number;
  move: number;
  create?: number;
  total: number;
  accountCount: number;
}

export interface NasInsightShareOpRow {
  share: string;
  delete: number;
  rename: number;
  move: number;
  create?: number;
  total: number;
}

export interface NasInsightCreatedRiskExtRow {
  ext: string;
  count: number;
  distinctAccounts: number;
  distinctShares: number;
  kind: 'hashLeak' | 'dangerous' | 'countOnly' | 'code';
}

export interface NasInsightCreatedRiskAccountRow {
  account: string;
  displayName?: string;
  department?: string;
  count: number;
  topExts: string[];
  shares: string[];
}

export interface NasInsightFilesBlock {
  granularity: NasInsightGrain;
  totals: { delete: number; rename: number; move: number; create?: number; total: number };
  trend: { t: string; delete: number; rename: number; move: number; create?: number; total: number }[];
  topAccounts: {
    all: NasInsightFileAccountRow[];
    delete: NasInsightFileAccountRow[];
    rename: NasInsightFileAccountRow[];
    move: NasInsightFileAccountRow[];
    create?: NasInsightFileAccountRow[];
  };
  departmentsAvailable: boolean;
  departmentsNotice: string | null;
  topDepartments: NasInsightDepartmentRow[];
  topShares: NasInsightShareOpRow[];
  createdRiskFiles?: {
    byExt: NasInsightCreatedRiskExtRow[];
    topAccounts: NasInsightCreatedRiskAccountRow[];
  };
  coverage: { earliest: string | null; outOfRetention: boolean };
  dataComplete: boolean;
  incompleteReasons: string[];
}

export interface NasInsightExtToRow {
  extTo: string;
  count: number;
  distinctAccounts: number;
  distinctShares: number;
}

export interface NasInsightRansomAccountRow {
  account: string;
  displayName?: string;
  department?: string;
  extChanged: number;
  totalRenameMove: number;
  ratioPct: number;
  firstAt: string | null;
  lastAt: string | null;
}

export interface NasInsightRansomwareBlock {
  granularity: NasInsightGrain;
  totals: {
    totalRenameMove: number;
    extChangedOther: number;
    extChangedTmpSwap: number;
    otherRatioPct: number;
    allRatioPct: number;
  };
  trend: {
    t: string;
    totalRenameMove: number;
    extChangedOther: number;
    extChangedTmpSwap: number;
    otherRatioPct: number;
    allRatioPct: number;
  }[];
  topExtTo: {
    other: NasInsightExtToRow[];
    tmpSwap: NasInsightExtToRow[];
  };
  topAccounts: {
    other: NasInsightRansomAccountRow[];
    tmpSwap: NasInsightRansomAccountRow[];
  };
  coverage: { earliest: string | null; outOfRetention: boolean; retentionDays: number };
  dataComplete: boolean;
  incompleteReasons: string[];
}

export interface NasInsightAccessIpRow {
  srcIp: string;
  total: number;
  shareAccess: number;
  loginOk: number;
  loginFail: number;
  ipName?: string;
  computerName?: string;
  department?: string;
  deviceUser?: string;
}

export interface NasInsightAccessAccountRow {
  account: string;
  count: number;
  distinctIps: number;
  displayName?: string;
  department?: string;
  externalDomain: boolean;
}

export interface NasInsightExternalAccountRow {
  account: string;
  domain: string;
  total: number;
  shareAccess: number;
  loginOk: number;
  loginFail: number;
  lastAt: string | null;
}

export interface NasInsightAccessBlock {
  granularity: NasInsightGrain;
  totals: { shareAccess: number; loginOk: number; loginFail: number };
  trend: { t: string; shareAccess: number; loginOk: number; loginFail: number }[];
  topShares: { share: string; count: number; distinctAccounts: number }[];
  topShareAccounts: NasInsightAccessAccountRow[];
  topSourceIps: NasInsightAccessIpRow[];
  loginFail: {
    total: number;
    topIps: NasInsightAccessIpRow[];
    topAccounts: NasInsightAccessAccountRow[];
  };
  externalDomainAccounts: NasInsightExternalAccountRow[];
  coverage: { earliest: string | null; outOfRetention: boolean; retentionDays: number };
  dataComplete: boolean;
  incompleteReasons: string[];
}

export interface NasInsightQualityBlock {
  hourlyVolume: { t: string; totalEvents: number; fileTotal: number }[];
  findingsSummary: {
    total: number;
    bySeverity: Record<NasFindingSeverity, number>;
    byRule: { rule: string; ruleId: string; title: string; severity: NasFindingSeverity; count: number }[];
    windowClamped: boolean;
  };
  receiveStatus: NasStatusResponse & {
    hostDroppedTotal: number;
    hostRateLimitedTotal: number;
    hostBackpressureTimeoutTotal?: number;
    hostTruncatedTotal: number;
    globalDroppedTotal: number;
    tlsErrorTotal?: number;
    hasHostDropWarning: boolean;
  };
  dataComplete: boolean;
  incompleteReasons: string[];
  notes?: string[];
}

export interface NasInsightResponse {
  generatedAt: string;
  from: string;
  to: string;
  granularity: NasInsightGrain;
  tab: NasInsightTab;
  retention: { eventsDays: number; fileOpsDays: number };
  dataComplete: boolean;
  incompleteReasons: string[];
  files?: NasInsightFilesBlock;
  ransomware?: NasInsightRansomwareBlock;
  access?: NasInsightAccessBlock;
  quality?: NasInsightQualityBlock;
}

/* ───────────── 顯示輔助純函式(Addendum #1–#6) ───────────── */

export const NAS_SEVERITY_META: Record<NasFindingSeverity, { label: string; tone: string }> = {
  critical: { label: '嚴重', tone: 'danger' },
  high: { label: '高', tone: 'warning' },
  medium: { label: '中', tone: 'info' },
  low: { label: '低', tone: 'neutral' },
  info: { label: '資訊', tone: 'neutral' },
};

export const NAS_CATEGORY_LABELS: Record<NasRuleCategory, string> = {
  auth: '驗證與連線',
  file: '檔案操作',
  config: '組態異動',
  backup: '備份與系統',
};

/**
 * Addendum #1: effectiveStatus 六種狀態皆有區分色調與圖示（顯示文字一律用後端 statusLabel）。
 */
export const NAS_RULE_STATUS_STYLE: Record<NasRuleEffectiveStatus, { tone: string; variant: 'soft' | 'outline'; icon: string }> = {
  active: { tone: 'success', variant: 'soft', icon: 'check-circle' },
  degraded: { tone: 'warning', variant: 'soft', icon: 'alert' },
  disabled: { tone: 'neutral', variant: 'soft', icon: 'pause' },
  'disabled-unset': { tone: 'danger', variant: 'outline', icon: 'x-circle' },
  'pending-sample': { tone: 'info', variant: 'outline', icon: 'clock' },
  'no-source': { tone: 'neutral', variant: 'outline', icon: 'minus' },
};

/** Addendum #5: 檔案大小為負數（DSM 未提供）顯示「未知」，不顯示負數或 0 */
export function formatNasFileSize(bytes: number | null | undefined): string {
  if (bytes === null || bytes === undefined || !Number.isFinite(bytes) || bytes < 0) return '未知';
  return fmtSize(bytes);
}

/** 顯示用:全部 Unicode Bidi_Control(U+061C、U+200E、U+200F、U+202A–U+202E、U+2066–U+2069) */
const BIDI_CONTROL_RE = /[\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/g;

/** B2: 將 Unicode 方向控制字元（U+202E RLO、U+202D LRO、U+2066–U+2069）轉成可見標記 [U+XXXX]，防止檔名視覺偽裝反轉 */
export function escapeBidiChars(text: string | null | undefined): string {
  if (!text) return '';
  return text.replace(BIDI_CONTROL_RE, (ch) => `[U+${ch.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0')}]`);
}

/** Addendum #6 + B2: Move / Rename 顯示「原路徑 → 新路徑」（純文字且跳脫方向控制字元） */
export function formatNasMovePath(path: string, pathTo?: string | null): string {
  const from = escapeBidiChars(path) || '—';
  const to = escapeBidiChars((pathTo ?? '').trim());
  return to ? `${from} → ${to}` : from;
}

/** Addendum #3: stale: true 顯示「顯示的是 HH:mm 計算的結果」（台北時間） */
export function formatStaleClock(iso: string | null | undefined): string {
  if (!iso) return '--:--';
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return '--:--';
  const d = new Date(ms + 8 * 3_600_000);
  return `${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')}`;
}

/**
 * A4 / P4: 統一「全域 log 丟棄」計算函式（總覽與分析儀表板共用，不含 tlsError；TLS 握手失敗另列連線錯誤）。
 */
export function sumNasGlobalLogDropped(g: NasStatusResponse['globalDropped'] | null | undefined): number {
  if (!g) return 0;
  return (g.unallowedHost || 0) + (g.malformed || 0) + (g.connLimit || 0) + (g.rateLimited || 0) + (g.redisError || 0);
}

/**
 * Addendum #2 + NS-10 §3.1:
 *   - 真正資料不完整只以 dataComplete === false 判斷
 *   - dataComplete === true 但帶有 notes 或非故障 incompleteReasons 時歸為 info 提示，不顯示不完整警示
 */
export function splitNasNotices(x: { dataComplete: boolean; incompleteReasons?: string[]; notes?: string[] }): {
  incomplete: boolean;
  warnings: string[];
  hints: string[];
} {
  const reasons = (x.incompleteReasons ?? []).filter(Boolean);
  const notes = (x.notes ?? []).filter(Boolean);
  if (x.dataComplete === false) {
    return { incomplete: true, warnings: reasons.length ? reasons : ['部分資料無法完整取得'], hints: notes };
  }
  return { incomplete: false, warnings: [], hints: [...new Set([...notes, ...reasons])] };
}

/* ───────────── 匯出（支援同步 200 CSV 與非同步 202 背景工作 D6） ───────────── */

function saveBlob(blob: Blob, filename: string) {
  const href = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = href;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(href), 30_000);
}

export type NasExportStartResult = { kind: 'downloaded'; filename: string } | { kind: 'job'; job: NasExportJobView };

export async function startNasExport(query: Query, fallbackName: string, retried = false): Promise<NasExportStartResult> {
  const url = withQuery('/api/netops/nas/events/export', query);
  const token = readCookie('gn_csrf');
  const res = await fetch(url, { credentials: 'same-origin', headers: { Accept: 'text/csv, application/json', ...(token ? { 'X-CSRF-Token': token } : {}) } });
  if (res.status === 401 && !retried) {
    if (await refreshSession()) return startNasExport(query, fallbackName, true);
    redirectToLogin();
    throw new ApiError(401, 'UNAUTHENTICATED', '登入已逾時', null);
  }
  if (res.status === 202) {
    const job = (await res.json()) as NasExportJobView;
    return { kind: 'job', job };
  }
  if (!res.ok) {
    const requestId = res.headers.get('X-Request-Id');
    let e: { code?: string; message?: string; requestId?: string; details?: unknown } = {};
    try {
      e = await res.json();
    } catch {
      // 非 JSON 錯誤
    }
    throw new ApiError(res.status, e.code ?? `HTTP_${res.status}`, e.message ?? res.statusText, e.requestId ?? requestId, e.details);
  }
  const blob = await res.blob();
  const filename = filenameOf(res.headers.get('Content-Disposition'), fallbackName);
  saveBlob(blob, filename);
  return { kind: 'downloaded', filename };
}

export async function downloadNasExportJob(id: string, fallbackName: string, retried = false): Promise<string> {
  const url = `/api/netops/nas/events/exports/${encodeURIComponent(id)}?download=true`;
  const token = readCookie('gn_csrf');
  const res = await fetch(url, { credentials: 'same-origin', headers: { Accept: 'text/csv', ...(token ? { 'X-CSRF-Token': token } : {}) } });
  if (res.status === 401 && !retried) {
    if (await refreshSession()) return downloadNasExportJob(id, fallbackName, true);
    redirectToLogin();
    throw new ApiError(401, 'UNAUTHENTICATED', '登入已逾時', null);
  }
  if (!res.ok) {
    const requestId = res.headers.get('X-Request-Id');
    let e: { code?: string; message?: string; requestId?: string; details?: unknown } = {};
    try {
      e = await res.json();
    } catch {
      // 非 JSON 錯誤
    }
    throw new ApiError(res.status, e.code ?? `HTTP_${res.status}`, e.message ?? res.statusText, e.requestId ?? requestId, e.details);
  }
  const blob = await res.blob();
  const filename = filenameOf(res.headers.get('Content-Disposition'), fallbackName);
  saveBlob(blob, filename);
  return filename;
}

/* ───────────── API 物件 ───────────── */

export const nasApi = {
  status: (signal?: AbortSignal) => http.get<NasStatusResponse>('/api/netops/nas/status', { signal }),
  overview: (hours = 24, signal?: AbortSignal) => http.get<NasOverviewResponse>('/api/netops/nas/overview', { query: { hours }, signal }),
  heatmap: (q: { granularity: NasHeatGranularity; metric?: NasHeatMetric; date?: string; weeks?: number }, signal?: AbortSignal) =>
    http.get<NasHeatmapResponse>('/api/netops/nas/heatmap', {
      query: {
        granularity: q.granularity,
        metric: q.metric ?? 'all',
        date: q.date,
        weeks: q.granularity === 'week' ? q.weeks : undefined,
      },
      signal,
    }),
  events: (q: Query, signal?: AbortSignal) => http.get<NasEventsResponse>('/api/netops/nas/events', { query: q, signal }),
  fileOps: (q: Query, signal?: AbortSignal) => http.get<NasFileOpsResponse>('/api/netops/nas/file-ops', { query: q, signal }),
  fileActivities: (q: Query, signal?: AbortSignal) => http.get<NasFileActivitiesResponse>('/api/netops/nas/file-activities', { query: q, signal }),
  exportStart: startNasExport,
  exportJob: (id: string) => http.get<NasExportJobView>(`/api/netops/nas/events/exports/${encodeURIComponent(id)}`),
  downloadExportJob: downloadNasExportJob,
  cancelExportJob: (id: string) => http.delete<void>(`/api/netops/nas/events/exports/${encodeURIComponent(id)}`),
  findings: (q: { hours?: number; from?: string; to?: string; severity?: string; category?: string; rule?: string; includeInfo?: boolean }, signal?: AbortSignal) =>
    http.get<NasFindingsResponse>('/api/netops/nas/findings', { query: q, signal }),
  findingDetail: (key: string, q: { hours?: number; from?: string; to?: string } = {}, signal?: AbortSignal) =>
    http.get<NasFindingDetailResponse>(`/api/netops/nas/findings/${encodeURIComponent(key)}`, { query: q, signal }),
  insight: (q: { hours?: number; from?: string; to?: string; tab?: NasInsightTab }, signal?: AbortSignal) =>
    http.get<NasInsightResponse>('/api/netops/nas/insight', { query: q, signal }),
  settings: (signal?: AbortSignal) => http.get<NasSettingsResponse>('/api/netops/nas/settings', { signal }),
  updateSettings: (body: { version: number } & Partial<NasConfig>) => http.put<NasSettingsResponse>('/api/netops/nas/settings', body),
};
