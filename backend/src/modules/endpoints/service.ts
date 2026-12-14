/**
 * 端點電腦與 Windows 更新合規服務(SI-1 ~ SI-3;docs/SMARTIT-PLAN.md §4–§6):
 *   - 讀 SmartIT(唯讀)整份快照放記憶體,快取 cacheMs(預設 15 分鐘);過期後第一個請求重讀,同時間只讀一次
 *   - 手動「重新整理」:上一次讀取結束 cooldownMs(預設 60 秒)內回 429 NETOPS_ENDPOINT_TOO_SOON
 *   - SmartIT 沒設定時回 503 NETOPS_SMARTIT_DISABLED;連不上回 424 NETOPS_SMARTIT_UNAVAILABLE(不回 5xx,不觸發 BFF 斷路器)
 *   - 標記(SI-3)存 infra/store(endpoints/marks.json),一台電腦一個標記;異動另記歷史(最近 MAX_HISTORY 筆)
 *     store 是同步讀寫:讀檔到寫檔之間沒有 await,單一容器內不會交錯(store 若改成非同步要加鎖)
 *   - 讀取失敗一律回 424;有舊快照時沿用並在回應帶 lastError;失敗後 15 秒內不重連
 * 姓名、部門、工號是個資:日誌只寫筆數與錯誤分類。
 */
import { AppError } from '../../errors.js';
import type { EndpointMarkStore } from '../../infra/store/index.js';
import { SmartItDbError } from '../../infra/mssql/smartit.js';
import type {
  SmartItAntivirusRow,
  SmartItComputerRow,
  SmartItEndpointSource,
  SmartItPhysicalDiskRow,
  SmartItSystemDiskRow,
  SmartItUpdateLog,
} from '../../infra/mssql/smartit-endpoints.js';
import { indexPeople } from '../ip-names/smartit.js';
import {
  compareAgentVersion,
  DEFAULT_HEALTH_RULES,
  DEFAULT_ZONE_CONFIG,
  evaluateAntivirus,
  evaluateHardwareHealth,
  evaluateLifecycle,
  evaluateOfflinePaTraffic,
  findLatestAgentVersion,
  isInZone,
  isPolicyUnassigned,
  isValidPaIp,
  isZoneConfigured,
  MAX_PA_TRAFFIC_IPS,
  parseAgentVersion,
  type AntivirusEval,
  type AntivirusStatus,
  type EndpointHealthRules,
  type EndpointZoneConfig,
  type HardwareHealthEval,
  type LifecycleEval,
  type PaSrcActivity,
  type PaTrafficCrossEval,
} from './health.js';
import type { KnownIssuesProvider } from '../../infra/ms-release-health.js';
import {
  compareKnownIssuePriority,
  extractKbs,
  matchKnownIssuesByKbs,
  type KnownIssueStatus,
  type MatchedKnownIssueRef,
} from './known-issues.js';
import type { OsInfo } from './lifecycle.js';
import {
  categorize,
  daysBetween,
  DEFAULT_RULES,
  evaluate,
  normalizeFailedTitle,
  stampToIso,
  taipeiDay,
  toDay,
  type UpdateCategory,
  type WinUpdateRules,
  type WinUpdateStatus,
} from './winupdate.js';

export const MARK_KINDS = ['exception', 'tracking', 'notified', 'replace', 'done'] as const;
export type MarkKind = (typeof MARK_KINDS)[number];

export interface EndpointMark {
  id: string;
  computerName: string;
  kind: MarkKind;
  note: string;
  /** 標記有效到哪天(YYYY-MM-DD);null = 不限 */
  until: string | null;
  /** 關聯事件單編號(選填,例 INC-2026-0001;方案 B 向下相容舊資料) */
  incidentId?: string | null;
  by: string;
  at: string;
}

export interface MarkHistoryItem {
  id: string;
  computerName: string;
  action: 'set' | 'clear';
  kind: MarkKind | null;
  note: string;
  until: string | null;
  /** 關聯事件單編號(選填,例 INC-2026-0001) */
  incidentId?: string | null;
  by: string;
  at: string;
}

export interface EndpointItem {
  id: string;
  computerName: string;
  ip: string | null;
  mac: string | null;
  domain: string | null;
  user: { account: string | null; employeeId: string | null; name: string | null; deptCode: string | null; department: string | null };
  /** P3: 是否屬於網通 / IT 專區 */
  inZone: boolean;
  os: Pick<OsInfo, 'family' | 'product' | 'version' | 'build' | 'revision' | 'supportEnd' | 'estimated' | 'esuEnd'> & { buildText: string | null };
  status: WinUpdateStatus;
  lastOsUpdate: string | null;
  daysSinceUpdate: number | null;
  daysToEnd: number | null;
  osFailed: number;
  failedTitles: string[];
  esuLikely: boolean;
  /** P4: 防毒軟體狀態(none / nonstandard / ok) */
  antivirus: AntivirusEval;
  /** P5: 硬碟 / 記憶體 / SSD 健康 */
  health: HardwareHealthEval;
  /** P10: 久未重開機與以 BIOS 日期推估的機齡 */
  lifecycle: LifecycleEval;
  /** P11: Agent 逾時但 PA 近 24h 流量交叉比對(含 DHCP 改配防誤判) */
  paTraffic: PaTrafficCrossEval;
  agent: {
    online: boolean | null;
    lastCheckAt: string | null;
    stale: boolean;
    version: string | null;
    /** P6: 比公司內最新 Agent 版本舊(null = 版本字串無法解析) */
    outdated: boolean | null;
    policy: string | null;
    policyApplySwitch: string | null;
    /** P6: 未套用政策(_policy_unassigned 或 policy_apply_switch = N) */
    noPolicy: boolean;
  };
  inventory: { auditAt: string | null; stale: boolean; firstSeenAt: string | null };
  hardware: { cpu: string | null; cores: number | null; memoryMb: number | null; diskMb: number | null; diskFreeMb: number | null; manufacturer: string | null; model: string | null; serialNumber: string | null };
  lastBootAt: string | null;
  /** P1: 命中的微軟已知問題(僅依 KB 精準比對) */
  knownIssues: MatchedKnownIssueRef[];
  mark: (EndpointMark & { expired: boolean }) | null;
}

export interface OsRow {
  product: string;
  version: string | null;
  family: OsInfo['family'];
  count: number;
  supportEnd: string | null;
  estimated: boolean;
  esuEnd: string | null;
  byStatus: Record<WinUpdateStatus, number>;
  /** 組建分布(多到少) */
  builds: { build: string; count: number }[];
  /** 公司內這個版本最新的組建 */
  latestBuild: string | null;
  /** 組建比公司內最新組建舊的台數 */
  olderBuild: number;
}

/** 最近一次讀取 SmartIT 失敗(仍用舊快照時畫面要標示資料不是最新);成功後清除 */
export interface SourceError {
  code: string;
  message: string;
  at: string;
}

export interface KnownIssueSummaryItem {
  id: string;
  title: string;
  summary: string;
  status: KnownIssueStatus;
  rawStatus: string;
  affectedVersions: string[];
  kbs: string[];
  resolvedByKbs: string[];
  lastUpdated: string | null;
  sourceUrl: string | null;
  affectedPcs: number;
  /** 僅列出受影響電腦名稱(不含個人資料) */
  affectedComputers: string[];
}

export interface KnownIssuesSummaryBlock {
  state: 'ready' | 'empty' | 'error' | 'disabled';
  fetchedAt: string | null;
  lastError: string | null;
  lastErrorAt: string | null;
  sourcesTotal: number;
  sourcesOk: number;
  matchedPcs: number;
  items: KnownIssueSummaryItem[];
  /** KB 編號 → 已知問題簡要清單(供失敗排行與抽屜標示) */
  byKb: Record<string, { id: string; title: string; status: KnownIssueStatus; sourceUrl: string | null }[]>;
}

export interface WinUpdateSummary {
  generatedAt: string;
  lastError: SourceError | null;
  today: string;
  rules: WinUpdateRules;
  total: number;
  byStatus: Record<WinUpdateStatus, number>;
  osFailedPcs: number;
  failedPcsByCategory: Partial<Record<UpdateCategory, number>>;
  agentStale: number;
  inventoryStale: number;
  esuLikely: number;
  marked: Record<MarkKind, number> & { expired: number };
  /** 需要處理且尚未標記的台數(停止支援 + 即將到期 + 落後) */
  unmarkedAttention: number;
  osRows: OsRow[];
  /** 近期失敗更新排行(不含 Store App) */
  topFailed: { title: string; category: UpdateCategory; pcs: number }[];
  /** P3: 網通 / IT 電腦專區統計 */
  zone: { configured: boolean; total: number; needsAttention: number; deptCodes: readonly string[]; namePatterns: readonly string[] };
  /** P4 / P5: 目前採用的健康門檻 */
  healthRules: EndpointHealthRules;
  /** P4: 防毒狀態統計 */
  antivirus: { ok: number; nonstandard: number; none: number; defender: number; /** 沒有公司標準防毒(none + nonstandard) */ noStandard: number };
  /** P5: 硬體健康統計 */
  hardwareHealth: { diskLow: number; memoryLow: number; ssdLow: number };
  /** P10: 久未重開機與機齡汰換評估統計 */
  lifecycle: { longUptime: number; replaceAge: number };
  /** P11: Agent 離線但 PA 近 24h 仍有流量統計(ClickHouse 不可用時為 error/disabled,不回 5xx) */
  paTraffic: {
    state: 'ready' | 'error' | 'disabled';
    error: string | null;
    hitCount: number;
    reassignedCount: number;
  };
  /** P6: Agent 版本與政策統計 */
  agentHealth: {
    latestVersion: string | null;
    outdated: number;
    unknownVersion: number;
    noPolicy: number;
    versions: { version: string; count: number; outdated: boolean | null }[];
  };
  /** P1: 微軟已知問題對照摘要 */
  knownIssues: KnownIssuesSummaryBlock;
}

export interface ListQuery {
  status?: WinUpdateStatus | '';
  family?: string;
  /** 作業系統產品名稱(OS 版本分布點選帶入,例 Windows 11 Pro;F3) */
  product?: string;
  /** 作業系統版本(OS 版本分布點選帶入,例 25H2;__none__ 表示沒有版本號;F3) */
  version?: string;
  /** P3: 專區篩選(it = 網通 / IT 專區) */
  zone?: '' | 'it';
  /** P4: 防毒狀態篩選 */
  /** P4:防毒狀態;no-standard = 沒有公司標準防毒(沒裝防毒 + 非標準,需求方 2026-12-08 新增「沒有趨勢科技」卡片) */
  av?: '' | AntivirusStatus | 'no-standard';
  /** P5: 硬體健康篩選 */
  hw?: '' | 'disk-low' | 'memory-low' | 'ssd-low';
  /** P10: 久未重開機 / 機齡汰換評估篩選 */
  lifecycle?: '' | 'long-uptime' | 'replace-age';
  /** P6: Agent 健康篩選 */
  agentHealth?: '' | 'outdated' | 'no-policy';
  /** P6: 依 Agent 版本分布點選篩選(完整版本字串,__none__ 表無版本) */
  agentVersion?: string;
  q?: string;
  /** marked = 有標記、unmarked = 沒有、或某個標記種類 */
  mark?: string;
  /** attention = 停止支援 / 即將到期 / 落後,且沒有有效標記(指標卡「需處理未標記」);offline-with-traffic = P11 */
  flag?: 'failed' | 'agent-stale' | 'inventory-stale' | 'esu' | 'attention' | 'offline-with-traffic' | '';
  /** 近期失敗過這個更新(完整標題或 Defender 合併後標題,失敗排行點進來;後來成功補裝的不算) */
  failed?: string;
  /** P1: 命中指定微軟已知問題識別碼 */
  knownIssue?: string;
  sort?: 'name' | 'status' | 'lastUpdate' | 'supportEnd' | 'agent';
  page?: number;
  pageSize?: number;
}

export interface EndpointDetail extends EndpointItem {
  disks: { drive: string; type: string | null; fileSystem: string | null; totalMb: number | null; freeMb: number | null; system: boolean }[];
  hotfixes: { product: string | null; hotfix: string | null; installOn: string | null }[];
  logs: { type: number | null; category: UpdateCategory; result: string | null; title: string | null; installDate: string | null }[];
  history: MarkHistoryItem[];
}

/** AO-7: 標準化電腦名稱(去除網域後綴與尾端 $、轉大寫,不分大小寫比對 AD / PA / SmartIT) */
export function normalizeComputerName(raw: string | null | undefined): string {
  if (!raw) return '';
  let s = raw.trim();
  if (!s) return '';
  const dot = s.indexOf('.');
  if (dot > 0) s = s.slice(0, dot);
  if (s.endsWith('$')) s = s.slice(0, -1);
  return s.trim().toUpperCase();
}

export interface SmartItCrossRefEndpoint {
  serial: string;
  computerName: string;
  normalizedName: string;
  domain: string | null;
  ip: string | null;
  userAccount: string | null;
  userName: string | null;
  department: string | null;
  agentOnline: boolean;
  agentLastCheckAt: string | null;
  auditAt: string | null;
}

export interface SmartItCrossRefSnapshot {
  available: boolean;
  reason: 'ok' | 'disabled' | 'unavailable';
  notice: string | null;
  generatedAt: string | null;
  byName: ReadonlyMap<string, SmartItCrossRefEndpoint>;
  endpoints: readonly SmartItCrossRefEndpoint[];
}

export interface SmartItKbEndpointEntry {
  id: string;
  computerName: string;
  ip: string | null;
  os: Pick<OsInfo, 'family' | 'product' | 'version' | 'build' | 'revision' | 'supportEnd' | 'estimated' | 'esuEnd'> & {
    buildText: string | null;
  };
  user: { account: string | null; employeeId: string | null; name: string | null; deptCode: string | null; department: string | null };
  agent: { online: boolean | null; lastCheckAt: string | null; stale: boolean };
  installedKbs: ReadonlySet<string>;
  failedKbs: ReadonlySet<string>;
}

export interface SmartItObservedKbMeta {
  kb: string;
  title: string;
  category: UpdateCategory;
  latestDay: string | null;
}

export interface SmartItKbInventorySnapshot {
  available: boolean;
  reason: 'ok' | 'disabled' | 'unavailable';
  notice: string | null;
  generatedAt: string | null;
  endpoints: readonly SmartItKbEndpointEntry[];
  observedKbs: readonly SmartItObservedKbMeta[];
}

export interface EndpointService {
  enabled: boolean;
  summary(): Promise<WinUpdateSummary>;
  /** P1: 微軟已知問題清單與受影響電腦台數 */
  knownIssues(): Promise<KnownIssuesSummaryBlock>;
  list(q: ListQuery): Promise<{ items: EndpointItem[]; total: number; page: number; pageSize: number; generatedAt: string; lastError: SourceError | null }>;
  /** 匯出用:全部符合條件的列(不分頁) */
  all(q: ListQuery): Promise<{ items: EndpointItem[]; generatedAt: string }>;
  detail(id: string): Promise<EndpointDetail>;
  refresh(): Promise<{ generatedAt: string; total: number }>;
  /** 啟動後預熱快取(失敗只記錄,不丟錯) */
  warm(): Promise<void>;
  /** AO-7: 提供 AD / VPN 交叉比對用的 SmartIT 快照(重用 15 分鐘快取;未啟用或無法連線時降級回 available=false,絕不丟錯) */
  crossReference(): Promise<SmartItCrossRefSnapshot>;
  /** KB-1b: 提供 KB 目錄計算安裝分布用的 SmartIT 快照(重用 15 分鐘快取;未啟用或無法連線時降級回 available=false,絕不丟錯) */
  kbInventory(): Promise<SmartItKbInventorySnapshot>;
  setMark(id: string, body: { kind: MarkKind; note?: string; until?: string | null; incidentId?: string | null }, author: string): Promise<EndpointMark>;
  clearMark(id: string, author: string): Promise<void>;
  history(id?: string): MarkHistoryItem[];
}

export interface EndpointServiceDeps {
  source: SmartItEndpointSource | null;
  marks: EndpointMarkStore;
  rules?: WinUpdateRules;
  zone?: EndpointZoneConfig;
  healthRules?: EndpointHealthRules;
  knownIssues?: KnownIssuesProvider | null;
  /** P11: ClickHouse PA 流量查詢(可選;未設定或查詢失敗時降級為無法判斷,不回 5xx) */
  paTraffic?: {
    recentSrcActivity(ips: readonly string[], fromMs: number, toMs: number, signal?: AbortSignal): Promise<PaSrcActivity[]>;
  } | null;
  /** P11: ClickHouse PA 查詢逾時毫秒(預設 PA_TRAFFIC_TIMEOUT_MS = 8000) */
  paTrafficTimeoutMs?: number;
  cacheMs?: number;
  cooldownMs?: number;
  /** 安裝紀錄讀幾天(預設 400:找最後 OS 更新與近期失敗) */
  logDays?: number;
  now?: () => number;
  log?: { warn(obj: unknown, msg: string): void };
}

const MAX_HISTORY = 2000;
const NOTE_MAX = 200;
const INCIDENT_ID_RE = /^INC-\d{4}-\d{4,}$/i;
const STATUS_ORDER: Record<WinUpdateStatus, number> = { eol: 0, expiring: 1, behind: 2, unknown: 3, ok: 4 };
const emptyStatus = (): Record<WinUpdateStatus, number> => ({ eol: 0, expiring: 0, behind: 0, ok: 0, unknown: 0 });

interface RecentFail {
  title: string;
  category: UpdateCategory;
}

interface Snapshot {
  at: number;
  items: EndpointItem[];
  /** 每台近 failedDays 天失敗、之後沒有成功補裝的更新(全部分類) */
  fails: Map<string, RecentFail[]>;
  /** 每台電腦已安裝 hotfix + 近期安裝紀錄中出現的所有 KB 編號(大寫去重,供 P1 即時比對) */
  kbsBySerial: Map<string, Set<string>>;
  /** KB-1b: 每台電腦已安裝的 KB(hotfix + hotfixlog Succeeded) */
  installedKbsBySerial: Map<string, Set<string>>;
  /** KB-1b: 每台電腦近期失敗且尚未補裝的 KB */
  failedKbsBySerial: Map<string, Set<string>>;
  /** KB-1b: SmartIT 端點出現過的 KB 摘要資訊(標題、分類、最新安裝日) */
  observedKbMeta: Map<string, SmartItObservedKbMeta>;
  /** P11: PA 24 小時流量交叉檢查狀態 */
  paTrafficState: 'ready' | 'error' | 'disabled';
  paTrafficError: string | null;
}

/** P11 ClickHouse PA 24h 流量交叉查詢專用逾時(避免 ClickHouse 慢時拖累端點快照與重新整理) */
export const PA_TRAFFIC_TIMEOUT_MS = 8_000;

/** 讀取失敗後多久內不再重連(沒有舊快照時直接回 424,避免每個請求都打 SmartIT) */
const FAIL_RETRY_MS = 15_000;

const normAccount = (v: string | null) => String(v ?? '').trim().toUpperCase().replace(/^.*\\/, '').replace(/@.*$/, '');

export function createEndpointService(deps: EndpointServiceDeps): EndpointService {
  const { source, marks } = deps;
  const rules = deps.rules ?? DEFAULT_RULES;
  const zone = deps.zone ?? DEFAULT_ZONE_CONFIG;
  const healthRules = deps.healthRules ?? DEFAULT_HEALTH_RULES;
  const cacheMs = deps.cacheMs ?? 15 * 60_000;
  const cooldownMs = deps.cooldownMs ?? 60_000;
  const logDays = deps.logDays ?? 400;
  const paTrafficTimeoutMs = deps.paTrafficTimeoutMs ?? PA_TRAFFIC_TIMEOUT_MS;
  const now = deps.now ?? Date.now;

  let snap: Snapshot | null = null;
  let loading: Promise<Snapshot> | null = null;
  /** 上一次成功讀取結束時間(重新整理冷卻只算成功的) */
  let lastEnd = 0;
  let lastFailMs = 0;
  let lastError: SourceError | null = null;

  const disabled = () => new AppError(503, 'NETOPS_SMARTIT_DISABLED', 'SmartIT 未啟用(主機尚未設定 SmartIT 資料庫連線)');

  function markMap(today: string) {
    const m = new Map<string, EndpointMark & { expired: boolean }>();
    for (const x of marks.readMarks<EndpointMark>().marks) {
      m.set(x.id, { ...x, incidentId: x.incidentId ?? null, expired: x.until !== null && x.until < today });
    }
    return m;
  }

  function build(
    rows: SmartItComputerRow[],
    lastHotfix: Map<string, string>,
    installedHotfixes: Map<string, string[]>,
    logs: SmartItUpdateLog[],
    people: ReturnType<typeof indexPeople>['byId'],
    avRows: SmartItAntivirusRow[],
    sysDiskRows: SmartItSystemDiskRow[],
    physDiskRows: SmartItPhysicalDiskRow[],
    paActivityByIp: ReadonlyMap<string, PaSrcActivity>,
    paTrafficState: 'ready' | 'error' | 'disabled',
    paTrafficError: string | null,
    paQueriedIps: ReadonlySet<string>,
    at: number,
  ): Snapshot {
    const today = taipeiDay(at);
    const logsBySerial = new Map<string, SmartItUpdateLog[]>();
    for (const l of logs) {
      const list = logsBySerial.get(l.serial);
      if (list) list.push(l);
      else logsBySerial.set(l.serial, [l]);
    }
    const avBySerial = new Map<string, SmartItAntivirusRow[]>();
    for (const a of avRows) {
      const list = avBySerial.get(a.serial);
      if (list) list.push(a);
      else avBySerial.set(a.serial, [a]);
    }
    const sysDiskBySerial = new Map<string, SmartItSystemDiskRow[]>();
    for (const d of sysDiskRows) {
      const list = sysDiskBySerial.get(d.serial);
      if (list) list.push(d);
      else sysDiskBySerial.set(d.serial, [d]);
    }
    const physDiskBySerial = new Map<string, SmartItPhysicalDiskRow[]>();
    for (const p of physDiskRows) {
      const list = physDiskBySerial.get(p.serial);
      if (list) list.push(p);
      else physDiskBySerial.set(p.serial, [p]);
    }
    const latestAgent = findLatestAgentVersion(rows.map((r) => r.agentVersion));
    const failFrom = taipeiDay(Date.parse(`${today}T00:00:00Z`) - rules.failedDays * 86_400_000);
    const fails = new Map<string, RecentFail[]>();
    for (const [serial, list] of logsBySerial) {
      const ok = new Set(list.filter((l) => String(l.result).toLowerCase() === 'succeeded').map((l) => String(l.title ?? '').trim()));
      const seen = new Map<string, RecentFail>();
      for (const l of list) {
        const day = toDay(l.installDate);
        const title = String(l.title ?? '').trim();
        if (String(l.result).toLowerCase() !== 'failed' || !day || day < failFrom || day > today || ok.has(title) || seen.has(title)) continue;
        seen.set(title, { title, category: categorize(l.type, l.title) });
      }
      if (seen.size) fails.set(serial, [...seen.values()]);
    }
    const kbsBySerial = new Map<string, Set<string>>();
    const installedKbsBySerial = new Map<string, Set<string>>();
    const failedKbsBySerial = new Map<string, Set<string>>();
    const observedKbMeta = new Map<string, SmartItObservedKbMeta>();
    const recordObserved = (kb: string, title: string, category: UpdateCategory, day: string | null) => {
      const prev = observedKbMeta.get(kb);
      if (!prev) {
        observedKbMeta.set(kb, { kb, title: title || kb, category, latestDay: day });
        return;
      }
      const nextDay = day && (!prev.latestDay || day > prev.latestDay) ? day : prev.latestDay;
      const betterTitle = prev.title === kb && title && title !== kb ? title : prev.title;
      const betterCat = prev.category === 'other' && category !== 'other' ? category : prev.category;
      observedKbMeta.set(kb, { kb, title: betterTitle, category: betterCat, latestDay: nextDay });
    };
    for (const r of rows) {
      const set = new Set<string>();
      const installed = new Set<string>();
      for (const h of installedHotfixes.get(r.serial) ?? []) {
        for (const kb of extractKbs(h)) {
          set.add(kb);
          installed.add(kb);
          recordObserved(kb, kb, 'os-quality', null);
        }
      }
      for (const l of logsBySerial.get(r.serial) ?? []) {
        const resLower = String(l.result ?? '').toLowerCase();
        const title = String(l.title ?? '').trim();
        const cat = categorize(l.type, l.title);
        const day = toDay(l.installDate);
        for (const kb of extractKbs(l.title)) {
          set.add(kb);
          if (resLower === 'succeeded') installed.add(kb);
          recordObserved(kb, title, cat, day);
        }
      }
      const failed = new Set<string>();
      for (const f of fails.get(r.serial) ?? []) {
        for (const kb of extractKbs(f.title)) {
          if (!installed.has(kb)) failed.add(kb);
        }
      }
      if (set.size) kbsBySerial.set(r.serial, set);
      if (installed.size) installedKbsBySerial.set(r.serial, installed);
      if (failed.size) failedKbsBySerial.set(r.serial, failed);
    }
    const items = rows.map((r): EndpointItem => {
      const ev = evaluate({ os: r.os, displayVersion: r.osDisplayVersion, build: r.osBuild }, { lastHotfixDay: lastHotfix.get(r.serial) ?? null, logs: logsBySerial.get(r.serial) ?? [] }, today, rules);
      // SCHEMA-ASSETS §7: userid = SYSTEM 時改用 last_userid;若 last_userid 也空或 SYSTEM 則回 null(不拿 SYSTEM 去查 NaNa)
      const rawU = r.userId?.trim();
      const rawLast = r.lastUserId?.trim();
      const account =
        rawU && rawU.toUpperCase() !== 'SYSTEM'
          ? rawU
          : rawLast && rawLast.toUpperCase() !== 'SYSTEM'
            ? rawLast
            : null;
      const person = people.get(normAccount(account));
      const lastCheckAt = stampToIso(r.agentLastCheck);
      const auditAt = stampToIso(r.auditDate);
      const stale = (iso: string | null) => !iso || daysBetween(iso.slice(0, 10), today) > rules.staleDays;
      const computerName = r.computerName ?? '(沒有名稱)';
      const parsedAgent = parseAgentVersion(r.agentVersion);
      const agentOutdated = parsedAgent && latestAgent ? compareAgentVersion(parsedAgent, latestAgent.parsed) < 0 : null;
      const agentStale = stale(lastCheckAt);
      return {
        id: r.serial,
        computerName,
        ip: r.ip,
        mac: r.mac,
        domain: r.domain,
        user: {
          account,
          employeeId: person?.employeeId ?? null,
          name: person?.name ?? null,
          deptCode: person?.deptCode ?? null,
          department: person?.deptName ?? null,
        },
        inZone: isInZone(person?.deptCode ?? null, computerName, zone),
        os: { family: ev.os.family, product: ev.os.product, version: ev.os.version, build: ev.os.build, revision: ev.os.revision, supportEnd: ev.os.supportEnd, estimated: ev.os.estimated, esuEnd: ev.os.esuEnd, buildText: r.osBuild },
        status: ev.status,
        lastOsUpdate: ev.lastOsUpdate,
        daysSinceUpdate: ev.daysSinceUpdate,
        daysToEnd: ev.daysToEnd,
        osFailed: ev.osFailed,
        failedTitles: ev.failedTitles,
        esuLikely: ev.esuLikely,
        antivirus: evaluateAntivirus(avBySerial.get(r.serial) ?? [], healthRules.antivirusStandardSorts),
        health: evaluateHardwareHealth(
          { memoryMb: r.memoryMb, diskMb: r.diskMb, diskFreeMb: r.diskFreeMb },
          sysDiskBySerial.get(r.serial) ?? [],
          physDiskBySerial.get(r.serial) ?? [],
          healthRules,
        ),
        lifecycle: evaluateLifecycle(
          { lastBoot: r.lastBoot, agentStale, biosDate: r.biosDate },
          today,
          healthRules,
        ),
        paTraffic: { status: 'none', sessions: 0, bytes: 0, lastSeenAt: null },
        agent: {
          online: r.agentOnline === null ? null : r.agentOnline.toUpperCase() === 'Y',
          lastCheckAt,
          stale: agentStale,
          version: r.agentVersion,
          outdated: agentOutdated,
          policy: r.policyName,
          policyApplySwitch: r.policyApplySwitch ?? null,
          noPolicy: isPolicyUnassigned(r.policyName, r.policyApplySwitch),
        },
        inventory: { auditAt, stale: stale(auditAt), firstSeenAt: stampToIso(r.firstSeen) },
        hardware: { cpu: r.cpu, cores: r.cpuCores, memoryMb: r.memoryMb, diskMb: r.diskMb, diskFreeMb: r.diskFreeMb, manufacturer: r.manufacturer, model: r.model, serialNumber: r.serialNumber },
        lastBootAt: stampToIso(r.lastBoot),
        knownIssues: [],
        mark: null,
      };
    });
    // P11: 依全部有效電腦判斷 DHCP IP 改配與離線但有流量狀態(被上限截斷或無效 IP 標 unknown)
    const paMap = evaluateOfflinePaTraffic(
      items.map((x) => ({ id: x.id, ip: x.ip, agentStale: x.agent.stale })),
      paActivityByIp,
      paTrafficState === 'ready',
      paQueriedIps,
    );
    for (const item of items) {
      item.paTraffic = paMap.get(item.id) ?? { status: 'none', sessions: 0, bytes: 0, lastSeenAt: null };
    }
    return { at, items, fails, kbsBySerial, installedKbsBySerial, failedKbsBySerial, observedKbMeta, paTrafficState, paTrafficError };
  }

  /** SmartIT 讀取 / 明細查詢失敗一律轉 424(不回 5xx,不觸發 BFF 斷路器;AGENT.md §7.3) */
  function unavailable(err: unknown): AppError {
    const reason = err instanceof SmartItDbError ? err.reason : 'unexpected';
    deps.log?.warn({ reason }, 'SmartIT 端點資料讀取失敗');
    return new AppError(424, 'NETOPS_SMARTIT_UNAVAILABLE', err instanceof SmartItDbError ? err.message : 'SmartIT 資料讀取失敗');
  }

  async function load(): Promise<Snapshot> {
    if (!source) throw disabled();
    if (loading) return loading;
    loading = (async () => {
      const at = now();
      try {
        const s = await source.snapshot(logDays, new Date(at));
        const { byId } = indexPeople(s.people);
        // P11: 一次批次查詢全部逾時 Agent 合法 IP 近 24h 的 PA 流量;超過上限截斷或無效 IP 皆標 unknown(不判沒流量)
        const today = taipeiDay(at);
        const allStaleIps = [
          ...new Set(
            s.computers
              .filter((c) => {
                const iso = stampToIso(c.agentLastCheck);
                return !iso || daysBetween(iso.slice(0, 10), today) > rules.staleDays;
              })
              .map((c) => String(c.ip ?? '').trim())
              .filter(Boolean),
          ),
        ];
        const validStaleIps = allStaleIps.filter(isValidPaIp);
        if (validStaleIps.length > MAX_PA_TRAFFIC_IPS) {
          deps.log?.warn(
            { total: validStaleIps.length, limit: MAX_PA_TRAFFIC_IPS, truncated: validStaleIps.length - MAX_PA_TRAFFIC_IPS },
            'P11 逾時端點 IP 數超過查詢上限，超出部分標為無法判斷',
          );
        }
        const ipsToQuery = validStaleIps.slice(0, MAX_PA_TRAFFIC_IPS);
        const queriedIps = new Set(ipsToQuery);
        let paTrafficState: 'ready' | 'error' | 'disabled' = deps.paTraffic ? 'ready' : 'disabled';
        let paTrafficError: string | null = null;
        const paActivityByIp = new Map<string, PaSrcActivity>();
        if (deps.paTraffic && ipsToQuery.length > 0) {
          try {
            const rows = await deps.paTraffic.recentSrcActivity(
              ipsToQuery,
              at - 24 * 3600_000,
              at,
              AbortSignal.timeout(paTrafficTimeoutMs),
            );
            for (const r of rows) if (r.ip) paActivityByIp.set(r.ip, r);
          } catch (paErr) {
            paTrafficState = 'error';
            paTrafficError = 'PA 流量資料（ClickHouse）暫時無法讀取，離線流量比對顯示無法判斷';
            deps.log?.warn({ err: String(paErr) }, 'P11 PA 24h 流量交叉查詢失敗，端點清單照常回傳');
          }
        }
        snap = build(
          s.computers,
          s.lastHotfix,
          s.installedHotfixes ?? new Map(),
          s.logs,
          byId,
          s.antivirus ?? [],
          s.systemDisks ?? [],
          s.physicalDisks ?? [],
          paActivityByIp,
          paTrafficState,
          paTrafficError,
          queriedIps,
          at,
        );
        lastEnd = now();
        lastError = null;
        return snap;
      } catch (err) {
        const e = unavailable(err);
        lastFailMs = now();
        lastError = { code: e.code, message: e.message, at: new Date(lastFailMs).toISOString() };
        throw e;
      } finally {
        loading = null;
      }
    })();
    return loading;
  }

  /** 快取有效直接用;過期重讀,失敗時有舊快照就沿用(回應帶 lastError),沒有才回 424 */
  async function current(): Promise<Snapshot> {
    if (!source) throw disabled();
    if (snap && now() - snap.at < cacheMs) return snap;
    if (lastFailMs && now() - lastFailMs < FAIL_RETRY_MS && !loading) {
      if (snap) return snap;
      throw new AppError(424, 'NETOPS_SMARTIT_UNAVAILABLE', lastError?.message ?? 'SmartIT 資料讀取失敗');
    }
    try {
      return await load();
    } catch (err) {
      if (snap) return snap;
      throw err;
    }
  }

  /** M2: 防禦讀取已知問題快照,任何異常退成空資料並標 error,絕不讓端點頁回 5xx */
  function safeKnownIssuesSnapshot() {
    if (!deps.knownIssues) return null;
    try {
      const snap = deps.knownIssues.getSnapshot();
      if (!snap || !Array.isArray(snap.issues)) throw new Error('invalid snapshot');
      return snap;
    } catch (err) {
      deps.log?.warn({ err: String(err) }, '讀取微軟已知問題快照失敗，降級為空資料');
      return {
        state: 'error' as const,
        fetchedAt: null,
        lastError: '微軟已知問題資料異常，已暫時停用比對',
        lastErrorAt: new Date(now()).toISOString(),
        sourcesTotal: 0,
        sourcesOk: 0,
        skippedRows: 0,
        issues: [],
      };
    }
  }

  /** 快照的項目加上目前的標記與最新微軟已知問題比對(兩者皆即時生效,不等快照過期) */
  function withMarks(s: Snapshot): EndpointItem[] {
    const mm = markMap(taipeiDay(now()));
    const kiSnap = safeKnownIssuesSnapshot();
    const kiList = kiSnap?.issues ?? [];
    return s.items.map((i) => {
      const kbSet = s.kbsBySerial.get(i.id);
      const knownIssues = kbSet && kiList.length ? matchKnownIssuesByKbs(kbSet, kiList) : [];
      return { ...i, knownIssues, mark: mm.get(i.id) ?? null };
    });
  }

  function buildKnownIssuesSummary(items: EndpointItem[]): KnownIssuesSummaryBlock {
    const kiSnap = safeKnownIssuesSnapshot();
    if (!kiSnap) {
      return {
        state: 'disabled',
        fetchedAt: null,
        lastError: null,
        lastErrorAt: null,
        sourcesTotal: 0,
        sourcesOk: 0,
        matchedPcs: 0,
        items: [],
        byKb: {},
      };
    }
    const byIdComputers = new Map<string, string[]>();
    const matchedPcIds = new Set<string>();
    for (const item of items) {
      for (const hit of item.knownIssues) {
        matchedPcIds.add(item.id);
        const list = byIdComputers.get(hit.id);
        if (list) list.push(item.computerName);
        else byIdComputers.set(hit.id, [item.computerName]);
      }
    }
    const summaryItems: KnownIssueSummaryItem[] = kiSnap.issues
      .map((issue) => {
        const affectedComputers = [...new Set(byIdComputers.get(issue.id) ?? [])].sort((a, b) => a.localeCompare(b));
        return {
          id: issue.id,
          title: issue.title,
          summary: issue.summary,
          status: issue.status,
          rawStatus: issue.rawStatus,
          affectedVersions: issue.affectedVersions,
          kbs: issue.kbs,
          resolvedByKbs: issue.resolvedByKbs,
          lastUpdated: issue.lastUpdated,
          sourceUrl: issue.sourceUrl,
          affectedPcs: affectedComputers.length,
          affectedComputers,
        };
      })
      .sort(compareKnownIssuePriority);

    const byKb: KnownIssuesSummaryBlock['byKb'] = {};
    for (const issue of summaryItems) {
      for (const kb of issue.kbs) {
        const entry = { id: issue.id, title: issue.title, status: issue.status, sourceUrl: issue.sourceUrl };
        if (byKb[kb]) byKb[kb]!.push(entry);
        else byKb[kb] = [entry];
      }
    }
    return {
      state: kiSnap.state,
      fetchedAt: kiSnap.fetchedAt,
      lastError: kiSnap.lastError,
      lastErrorAt: kiSnap.lastErrorAt,
      sourcesTotal: kiSnap.sourcesTotal,
      sourcesOk: kiSnap.sourcesOk,
      matchedPcs: matchedPcIds.size,
      items: summaryItems,
      byKb,
    };
  }

  function filter(items: EndpointItem[], q: ListQuery, fails: Snapshot['fails']): EndpointItem[] {
    const kw = String(q.q ?? '').trim().toLowerCase();
    let out = items.filter((i) => {
      if (q.status && i.status !== q.status) return false;
      if (q.family && i.os.family !== q.family) return false;
      if (q.product && i.os.product !== q.product) return false;
      if (q.version) {
        if (q.version === '__none__') {
          if (i.os.version !== null) return false;
        } else if (i.os.version !== q.version) {
          return false;
        }
      }
      if (q.zone === 'it' && !i.inZone) return false;
      if (q.av === 'no-standard') {
        if (i.antivirus.status === 'ok') return false;
      } else if (q.av && i.antivirus.status !== q.av) return false;
      if (q.hw === 'disk-low' && !i.health.diskLow) return false;
      if (q.hw === 'memory-low' && !i.health.memoryLow) return false;
      if (q.hw === 'ssd-low' && !i.health.ssdLow) return false;
      if (q.lifecycle === 'long-uptime' && !i.lifecycle.longUptime) return false;
      if (q.lifecycle === 'replace-age' && !i.lifecycle.replaceAge) return false;
      if (q.agentHealth === 'outdated' && i.agent.outdated !== true) return false;
      if (q.agentHealth === 'no-policy' && !i.agent.noPolicy) return false;
      if (q.agentVersion) {
        if (q.agentVersion === '__none__') {
          if (i.agent.version !== null) return false;
        } else if (i.agent.version !== q.agentVersion) {
          return false;
        }
      }
      const activeMark = i.mark && !i.mark.expired;
      if (q.mark === 'marked' && !i.mark) return false;
      // 過期標記視同未標記(與摘要的 unmarkedAttention 一致)
      if (q.mark === 'unmarked' && activeMark) return false;
      if (q.mark && q.mark !== 'marked' && q.mark !== 'unmarked' && i.mark?.kind !== q.mark) return false;
      if (q.flag === 'failed' && i.osFailed === 0) return false;
      if (q.flag === 'agent-stale' && !i.agent.stale) return false;
      if (q.flag === 'inventory-stale' && !i.inventory.stale) return false;
      if (q.flag === 'esu' && !i.esuLikely) return false;
      if (q.flag === 'attention' && (activeMark || !(i.status === 'eol' || i.status === 'expiring' || i.status === 'behind'))) return false;
      if (q.flag === 'offline-with-traffic' && i.paTraffic.status !== 'hit') return false;
      if (q.failed && !fails.get(i.id)?.some((f) => f.title === q.failed || normalizeFailedTitle(f.title, f.category) === q.failed)) return false;
      if (q.knownIssue && !i.knownIssues.some((k) => k.id === q.knownIssue)) return false;
      if (kw) {
        const hay = [i.computerName, i.ip, i.user.account, i.user.employeeId, i.user.name, i.user.department, i.os.product, i.os.version, i.os.buildText, i.mark?.note, i.mark?.incidentId]
          .filter(Boolean)
          .join(' ')
          .toLowerCase();
        if (!hay.includes(kw)) return false;
      }
      return true;
    });
    const byName = (a: EndpointItem, b: EndpointItem) => a.computerName.localeCompare(b.computerName);
    const cmp: Record<NonNullable<ListQuery['sort']>, (a: EndpointItem, b: EndpointItem) => number> = {
      name: byName,
      status: (a, b) => STATUS_ORDER[a.status] - STATUS_ORDER[b.status] || (b.daysSinceUpdate ?? 9e9) - (a.daysSinceUpdate ?? 9e9) || byName(a, b),
      lastUpdate: (a, b) => (a.lastOsUpdate ?? '').localeCompare(b.lastOsUpdate ?? '') || byName(a, b),
      supportEnd: (a, b) => (a.os.supportEnd ?? '9999').localeCompare(b.os.supportEnd ?? '9999') || byName(a, b),
      agent: (a, b) => (a.agent.lastCheckAt ?? '').localeCompare(b.agent.lastCheckAt ?? '') || byName(a, b),
    };
    out = out.sort(cmp[q.sort ?? 'status']);
    return out;
  }

  function summarize(s: Snapshot, items: EndpointItem[]): WinUpdateSummary {
    const today = taipeiDay(now());
    const byStatus = emptyStatus();
    const marked = { exception: 0, tracking: 0, notified: 0, replace: 0, done: 0, expired: 0 };
    let osFailedPcs = 0;
    let agentStale = 0;
    let inventoryStale = 0;
    let esuLikely = 0;
    let unmarkedAttention = 0;
    let zoneTotal = 0;
    let zoneNeedsAttention = 0;
    const antivirus = { ok: 0, nonstandard: 0, none: 0, defender: 0, noStandard: 0 };
    const hardwareHealth = { diskLow: 0, memoryLow: 0, ssdLow: 0 };
    const lifecycle = { longUptime: 0, replaceAge: 0 };
    let paHitCount = 0;
    let paReassignedCount = 0;
    let agentOutdated = 0;
    let agentUnknownVersion = 0;
    let agentNoPolicy = 0;
    const agentVerMap = new Map<string, { count: number; outdated: boolean | null }>();
    const latestAgent = findLatestAgentVersion(items.map((x) => x.agent.version));
    const osMap = new Map<string, OsRow & { buildMap: Map<string, number> }>();
    for (const i of items) {
      byStatus[i.status]++;
      if (i.osFailed > 0) osFailedPcs++;
      if (i.agent.stale) agentStale++;
      if (i.inventory.stale) inventoryStale++;
      if (i.esuLikely) esuLikely++;
      if (i.inZone) {
        zoneTotal++;
        if (i.status === 'eol' || i.status === 'expiring' || i.status === 'behind') zoneNeedsAttention++;
      }
      antivirus[i.antivirus.status]++;
      if (i.antivirus.status !== 'ok') antivirus.noStandard++;
      if (i.antivirus.status === 'nonstandard' && i.antivirus.hasDefender) antivirus.defender++;
      if (i.health.diskLow) hardwareHealth.diskLow++;
      if (i.health.memoryLow) hardwareHealth.memoryLow++;
      if (i.health.ssdLow) hardwareHealth.ssdLow++;
      if (i.lifecycle.longUptime) lifecycle.longUptime++;
      if (i.lifecycle.replaceAge) lifecycle.replaceAge++;
      if (i.paTraffic.status === 'hit') paHitCount++;
      else if (i.paTraffic.status === 'ip-reassigned') paReassignedCount++;
      if (i.agent.outdated === true) agentOutdated++;
      else if (i.agent.outdated === null) agentUnknownVersion++;
      if (i.agent.noPolicy) agentNoPolicy++;
      const avKey = i.agent.version ?? '(未知)';
      const avEntry = agentVerMap.get(avKey) ?? { count: 0, outdated: i.agent.outdated };
      avEntry.count++;
      agentVerMap.set(avKey, avEntry);
      if (i.mark) {
        if (i.mark.expired) marked.expired++;
        else marked[i.mark.kind]++;
      }
      if ((i.status === 'eol' || i.status === 'expiring' || i.status === 'behind') && (!i.mark || i.mark.expired)) unmarkedAttention++;
      const key = `${i.os.product}|${i.os.version ?? ''}`;
      let row = osMap.get(key);
      if (!row) {
        row = { product: i.os.product, version: i.os.version, family: i.os.family, count: 0, supportEnd: i.os.supportEnd, estimated: i.os.estimated, esuEnd: i.os.esuEnd, byStatus: emptyStatus(), builds: [], latestBuild: null, olderBuild: 0, buildMap: new Map() };
        osMap.set(key, row);
      }
      row.count++;
      row.byStatus[i.status]++;
      const b = i.os.buildText ?? '(未知)';
      row.buildMap.set(b, (row.buildMap.get(b) ?? 0) + 1);
    }
    const osRows: OsRow[] = [...osMap.values()]
      .map(({ buildMap, ...row }) => {
        const builds = [...buildMap.entries()].map(([build, count]) => ({ build, count })).sort((a, b) => b.count - a.count || b.build.localeCompare(a.build, undefined, { numeric: true }));
        const latest = [...buildMap.keys()].filter((x) => /^\d/.test(x)).sort((a, b) => b.localeCompare(a, undefined, { numeric: true }))[0] ?? null;
        const olderBuild = latest ? builds.filter((x) => x.build !== latest).reduce((n, x) => n + x.count, 0) : 0;
        return { ...row, builds, latestBuild: latest, olderBuild };
      })
      .sort((a, b) => b.count - a.count);

    // 近期失敗的更新排行(依台數;同一台同一標題算一次;Defender 定義檔去掉版本號合併;後來成功補裝的不算;F2)
    const live = new Set(items.map((i) => i.id));
    const fail = new Map<string, { title: string; category: UpdateCategory; pcs: Set<string> }>();
    const failedPcsByCat = new Map<UpdateCategory, Set<string>>();
    for (const [serial, list] of s.fails) {
      if (!live.has(serial)) continue;
      for (const { title, category } of list) {
        const groupTitle = normalizeFailedTitle(title, category);
        const f = fail.get(groupTitle) ?? { title: groupTitle, category, pcs: new Set<string>() };
        f.pcs.add(serial);
        fail.set(groupTitle, f);
        const set = failedPcsByCat.get(category) ?? new Set<string>();
        set.add(serial);
        failedPcsByCat.set(category, set);
      }
    }
    // Store App 的失敗量大且與 Windows 更新無關,排行不列(failedPcsByCategory 仍有 store 台數)
    const topFailed = [...fail.values()]
      .filter((f) => f.category !== 'store')
      .map((f) => ({ title: f.title, category: f.category, pcs: f.pcs.size }))
      .sort((a, b) => b.pcs - a.pcs || a.title.localeCompare(b.title))
      .slice(0, 20);
    const failedPcsByCategory: Partial<Record<UpdateCategory, number>> = {};
    for (const [c, set] of failedPcsByCat) failedPcsByCategory[c] = set.size;

    const agentVersions = [...agentVerMap.entries()]
      .map(([version, v]) => ({ version, count: v.count, outdated: v.outdated }))
      .sort((a, b) => b.count - a.count || a.version.localeCompare(b.version));

    return {
      generatedAt: new Date(s.at).toISOString(),
      lastError,
      today,
      rules,
      total: items.length,
      byStatus,
      osFailedPcs,
      failedPcsByCategory,
      agentStale,
      inventoryStale,
      esuLikely,
      marked,
      unmarkedAttention,
      osRows,
      topFailed,
      zone: {
        configured: isZoneConfigured(zone),
        total: zoneTotal,
        needsAttention: zoneNeedsAttention,
        deptCodes: zone.deptCodes,
        namePatterns: zone.namePatterns,
      },
      healthRules,
      antivirus,
      hardwareHealth,
      lifecycle,
      paTraffic: {
        state: s.paTrafficState,
        error: s.paTrafficError,
        hitCount: paHitCount,
        reassignedCount: paReassignedCount,
      },
      agentHealth: {
        latestVersion: latestAgent?.version ?? null,
        outdated: agentOutdated,
        unknownVersion: agentUnknownVersion,
        noPolicy: agentNoPolicy,
        versions: agentVersions,
      },
      knownIssues: buildKnownIssuesSummary(items),
    };
  }

  function findItem(s: Snapshot, id: string): EndpointItem {
    const hit = withMarks(s).find((i) => i.id === id);
    if (!hit) throw new AppError(404, 'NETOPS_ENDPOINT_NOT_FOUND', '找不到這台電腦(可能已在 SmartIT 刪除,或資料已重新整理)');
    return hit;
  }

  function appendHistory(item: MarkHistoryItem) {
    const list = marks.readHistory<MarkHistoryItem>();
    list.unshift(item);
    marks.saveHistory(list.slice(0, MAX_HISTORY));
  }

  return {
    enabled: Boolean(source),

    async summary() {
      const s = await current();
      return summarize(s, withMarks(s));
    },

    async knownIssues() {
      const s = await current();
      return buildKnownIssuesSummary(withMarks(s));
    },

    async list(q) {
      const s = await current();
      const all = filter(withMarks(s), q, s.fails);
      const pageSize = Math.min(Math.max(Number(q.pageSize) || 50, 1), 100);
      const page = Math.max(Number(q.page) || 1, 1);
      return { items: all.slice((page - 1) * pageSize, page * pageSize), total: all.length, page, pageSize, generatedAt: new Date(s.at).toISOString(), lastError };
    },

    async all(q) {
      const s = await current();
      return { items: filter(withMarks(s), q, s.fails), generatedAt: new Date(s.at).toISOString() };
    },

    async detail(id) {
      const s = await current();
      const item = findItem(s, id);
      if (!source) throw disabled();
      let d;
      try {
        d = await source.detail(id);
      } catch (err) {
        throw unavailable(err);
      }
      return {
        ...item,
        disks: d.disks,
        hotfixes: d.hotfixes,
        logs: d.logs.map((l) => ({ type: l.type, category: categorize(l.type, l.title), result: l.result, title: l.title, installDate: l.installDate })),
        history: marks
          .readHistory<MarkHistoryItem>()
          .filter((h) => h.id === id)
          .slice(0, 50)
          .map((h) => ({ ...h, incidentId: h.incidentId ?? null })),
      };
    },

    async refresh() {
      if (!source) throw disabled();
      if (loading) {
        const s = await loading;
        return { generatedAt: new Date(s.at).toISOString(), total: s.items.length };
      }
      const wait = cooldownMs - (now() - lastEnd);
      if (lastEnd && wait > 0) throw new AppError(429, 'NETOPS_ENDPOINT_TOO_SOON', `剛重新整理過,請 ${Math.ceil(wait / 1000)} 秒後再試`, { retryAfter: Math.ceil(wait / 1000) });
      const s = await load();
      return { generatedAt: new Date(s.at).toISOString(), total: s.items.length };
    },

    async warm() {
      if (!source) return;
      await load().catch(() => undefined);
    },

    async crossReference(): Promise<SmartItCrossRefSnapshot> {
      if (!source) {
        return {
          available: false,
          reason: 'disabled',
          notice: '尚未設定 SmartIT 資料庫連線，無法執行 SmartIT 交叉比對',
          generatedAt: null,
          byName: new Map(),
          endpoints: [],
        };
      }
      try {
        const s = await current();
        const byName = new Map<string, SmartItCrossRefEndpoint>();
        const endpoints: SmartItCrossRefEndpoint[] = [];
        for (const it of s.items) {
          const normalizedName = normalizeComputerName(it.computerName);
          const ep: SmartItCrossRefEndpoint = {
            serial: it.id,
            computerName: it.computerName,
            normalizedName,
            domain: it.domain,
            ip: it.ip,
            userAccount: it.user.account,
            userName: it.user.name,
            department: it.user.department,
            agentOnline: Boolean(it.agent.online),
            agentLastCheckAt: it.agent.lastCheckAt,
            auditAt: it.inventory.auditAt,
          };
          endpoints.push(ep);
          if (normalizedName && !byName.has(normalizedName)) {
            byName.set(normalizedName, ep);
          }
        }
        return {
          available: true,
          reason: 'ok',
          notice: null,
          generatedAt: new Date(s.at).toISOString(),
          byName,
          endpoints,
        };
      } catch {
        return {
          available: false,
          reason: 'unavailable',
          notice: 'SmartIT 無法連線，僅 SmartIT 交叉比對項目暫時無法顯示',
          generatedAt: null,
          byName: new Map(),
          endpoints: [],
        };
      }
    },

    async kbInventory(): Promise<SmartItKbInventorySnapshot> {
      if (!source) {
        return {
          available: false,
          reason: 'disabled',
          notice: '尚未設定 SmartIT 資料庫連線，無法推算安裝分布',
          generatedAt: null,
          endpoints: [],
          observedKbs: [],
        };
      }
      try {
        const s = await current();
        const emptySet: ReadonlySet<string> = new Set();
        const endpoints: SmartItKbEndpointEntry[] = s.items.map((it) => ({
          id: it.id,
          computerName: it.computerName,
          ip: it.ip,
          os: it.os,
          user: it.user,
          agent: { online: it.agent.online, lastCheckAt: it.agent.lastCheckAt, stale: it.agent.stale },
          installedKbs: s.installedKbsBySerial.get(it.id) ?? emptySet,
          failedKbs: s.failedKbsBySerial.get(it.id) ?? emptySet,
        }));
        return {
          available: true,
          reason: 'ok',
          notice: null,
          generatedAt: new Date(s.at).toISOString(),
          endpoints,
          observedKbs: [...s.observedKbMeta.values()],
        };
      } catch {
        return {
          available: false,
          reason: 'unavailable',
          notice: 'SmartIT 無法連線，暫時無法推算各 KB 安裝分布',
          generatedAt: null,
          endpoints: [],
          observedKbs: [],
        };
      }
    },

    async setMark(id, body, author) {
      const s = await current();
      const item = findItem(s, id);
      if (!MARK_KINDS.includes(body.kind)) throw new AppError(400, 'VALIDATION_FAILED', '標記種類不正確');
      const until = body.until ? String(body.until) : null;
      if (until !== null && toDay(until) !== until) throw new AppError(400, 'VALIDATION_FAILED', '有效日期格式要是 YYYY-MM-DD(且是存在的日期)');
      if (until !== null && until < taipeiDay(now())) throw new AppError(400, 'VALIDATION_FAILED', '有效日期不能早於今天');
      const rawInc = typeof body.incidentId === 'string' ? body.incidentId.trim() : '';
      let incidentId: string | null = null;
      if (rawInc) {
        if (!INCIDENT_ID_RE.test(rawInc)) throw new AppError(400, 'VALIDATION_FAILED', '事件單編號格式不正確(例 INC-2026-0001)');
        incidentId = rawInc.toUpperCase();
      }
      const note = String(body.note ?? '').replace(/[\r\n\t]+/g, ' ').trim().slice(0, NOTE_MAX);
      const mark: EndpointMark = { id, computerName: item.computerName, kind: body.kind, note, until, incidentId, by: author, at: new Date(now()).toISOString() };
      const file = marks.readMarks<EndpointMark>();
      marks.saveMarks({ version: file.version + 1, marks: [...file.marks.filter((m) => m.id !== id), mark] });
      appendHistory({ id, computerName: item.computerName, action: 'set', kind: mark.kind, note, until, incidentId, by: author, at: mark.at });
      return mark;
    },

    async clearMark(id, author) {
      const file = marks.readMarks<EndpointMark>();
      const old = file.marks.find((m) => m.id === id);
      if (!old) return; // DELETE 冪等
      marks.saveMarks({ version: file.version + 1, marks: file.marks.filter((m) => m.id !== id) });
      // F5:取消列保留被取消的標記種類、備註、有效日期與關聯事件單,方便稽核追蹤
      appendHistory({
        id,
        computerName: old.computerName,
        action: 'clear',
        kind: old.kind,
        note: old.note,
        until: old.until,
        incidentId: old.incidentId ?? null,
        by: author,
        at: new Date(now()).toISOString(),
      });
    },

    history(id) {
      const list = marks.readHistory<MarkHistoryItem>();
      return (id ? list.filter((h) => h.id === id) : list)
        .slice(0, 200)
        .map((h) => ({ ...h, incidentId: h.incidentId ?? null }));
    },
  };
}
