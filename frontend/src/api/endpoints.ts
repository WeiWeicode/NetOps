/**
 * 端點電腦與 Windows 更新合規(SI-1 ~ SI-3;docs/SMARTIT-PLAN.md、docs/API.md §17)。
 * 讀取 netops.endpoint.read,標記 netops.endpoint-mark.write(畫面節點只給網管;內容含姓名、部門)。
 */
import { download, http, type Query } from './gateway';
import type { MarkEvidenceDraft } from './incident';

export type WinUpdateStatus = 'eol' | 'expiring' | 'behind' | 'ok' | 'unknown';
export type OsFamily = 'win11' | 'win10' | 'win10-ltsc' | 'server' | 'legacy' | 'unknown';
export type MarkKind = 'exception' | 'tracking' | 'notified' | 'replace' | 'done';
export type UpdateCategory = 'os-feature' | 'os-quality' | 'dotnet' | 'office' | 'defender' | 'msrt' | 'store' | 'other';
export type AntivirusStatus = 'ok' | 'nonstandard' | 'none';
export type KnownIssueStatus = 'investigating' | 'confirmed' | 'mitigated' | 'resolved' | 'paused' | 'other';

export interface MatchedKnownIssueRef {
  id: string;
  title: string;
  status: KnownIssueStatus;
  kbs: string[];
  sourceUrl: string | null;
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
  byKb: Record<string, { id: string; title: string; status: KnownIssueStatus; sourceUrl: string | null }[]>;
}

export interface AntivirusProduct {
  name: string;
  version: string | null;
  sort: number | null;
  standard: boolean;
  defender: boolean;
}

export interface AntivirusEval {
  status: AntivirusStatus;
  hasDefender: boolean;
  items: AntivirusProduct[];
}

export interface HardwareHealthEval {
  diskLow: boolean;
  sysDiskFreePct: number | null;
  sysDiskDrive: string | null;
  memoryLow: boolean;
  ssdLow: boolean;
  minSsdHealth: number | null;
}

export interface EndpointHealthRules {
  diskLowPct: number;
  memoryLowMb: number;
  ssdLowHealth: number;
  antivirusStandardSorts: number[];
  rebootDays?: number;
  machineAgeYears?: number;
}

export interface LifecycleEval {
  uptimeDays: number | null;
  longUptime: boolean;
  biosDate: string | null;
  machineAgeYears: number | null;
  replaceAge: boolean;
}

export type PaTrafficFlagStatus = 'none' | 'hit' | 'ip-reassigned' | 'unknown';

export interface PaTrafficCrossEval {
  status: PaTrafficFlagStatus;
  sessions: number;
  bytes: number;
  lastSeenAt: string | null;
}

export interface EndpointAdviceRecord {
  id: string;
  at: string;
  by: string;
  summaryGeneratedAt: string;
  text: string;
}

export interface EndpointAdviceStatus {
  enabled: boolean;
  state: 'idle' | 'running' | 'error';
  runningBy: string | null;
  runningStartedAt: string | null;
  lastError: { code: string; message: string; at: string } | null;
  latest: EndpointAdviceRecord | null;
  history: EndpointAdviceRecord[];
}

export interface EndpointMark {
  id: string;
  computerName: string;
  kind: MarkKind;
  note: string;
  until: string | null;
  /** 關聯事件單編號(選填,例 INC-2026-0001;方案 B) */
  incidentId?: string | null;
  by: string;
  at: string;
  expired?: boolean;
}

export interface EndpointItem {
  id: string;
  computerName: string;
  ip: string | null;
  mac: string | null;
  domain: string | null;
  user: { account: string | null; employeeId: string | null; name: string | null; deptCode?: string | null; department: string | null };
  inZone?: boolean;
  os: { family: OsFamily; product: string; version: string | null; build: number | null; revision: number | null; supportEnd: string | null; estimated: boolean; esuEnd: string | null; buildText: string | null };
  status: WinUpdateStatus;
  lastOsUpdate: string | null;
  daysSinceUpdate: number | null;
  daysToEnd: number | null;
  osFailed: number;
  failedTitles: string[];
  esuLikely: boolean;
  antivirus?: AntivirusEval;
  health?: HardwareHealthEval;
  lifecycle?: LifecycleEval;
  paTraffic?: PaTrafficCrossEval;
  agent: {
    online: boolean | null;
    lastCheckAt: string | null;
    stale: boolean;
    version: string | null;
    outdated?: boolean | null;
    policy: string | null;
    policyApplySwitch?: string | null;
    noPolicy?: boolean;
  };
  inventory: { auditAt: string | null; stale: boolean; firstSeenAt: string | null };
  hardware: { cpu: string | null; cores: number | null; memoryMb: number | null; diskMb: number | null; diskFreeMb: number | null; manufacturer: string | null; model: string | null; serialNumber: string | null };
  lastBootAt: string | null;
  knownIssues?: MatchedKnownIssueRef[];
  mark: EndpointMark | null;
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

export interface EndpointDetail extends EndpointItem {
  disks: { drive: string; type: string | null; fileSystem: string | null; totalMb: number | null; freeMb: number | null; system: boolean }[];
  hotfixes: { product: string | null; hotfix: string | null; installOn: string | null }[];
  logs: { type: number | null; category: UpdateCategory; result: string | null; title: string | null; installDate: string | null }[];
  history: MarkHistoryItem[];
}

export type StatusCounts = Record<WinUpdateStatus, number>;

export interface OsRow {
  product: string;
  version: string | null;
  family: OsFamily;
  count: number;
  supportEnd: string | null;
  estimated: boolean;
  esuEnd: string | null;
  byStatus: StatusCounts;
  builds: { build: string; count: number }[];
  latestBuild: string | null;
  olderBuild: number;
}

/** SmartIT 重讀失敗、沿用舊資料時後端帶回 */
export interface SourceError {
  code: string;
  message: string;
  at: string;
}

export interface WinUpdateSummary {
  generatedAt: string;
  lastError: SourceError | null;
  today: string;
  rules: { behindDays: number; expiringDays: number; staleDays: number; failedDays: number };
  total: number;
  byStatus: StatusCounts;
  osFailedPcs: number;
  failedPcsByCategory: Partial<Record<UpdateCategory, number>>;
  agentStale: number;
  inventoryStale: number;
  esuLikely: number;
  marked: Record<MarkKind, number> & { expired: number };
  unmarkedAttention: number;
  osRows: OsRow[];
  topFailed: { title: string; category: UpdateCategory; pcs: number }[];
  zone?: { configured: boolean; total: number; needsAttention: number; deptCodes: string[]; namePatterns: string[] };
  healthRules?: EndpointHealthRules;
  antivirus?: { ok: number; nonstandard: number; none: number; defender: number; /** 沒有公司標準防毒(沒裝 + 非標準) */ noStandard?: number };
  hardwareHealth?: { diskLow: number; memoryLow: number; ssdLow: number };
  lifecycle?: { longUptime: number; replaceAge: number };
  paTraffic?: { state: 'ready' | 'error' | 'disabled'; error: string | null; hitCount: number; reassignedCount: number };
  agentHealth?: {
    latestVersion: string | null;
    outdated: number;
    unknownVersion: number;
    noPolicy: number;
    versions: { version: string; count: number; outdated: boolean | null }[];
  };
  knownIssues?: KnownIssuesSummaryBlock;
}

export interface EndpointQuery {
  status?: WinUpdateStatus | '';
  family?: OsFamily | '';
  /** 作業系統產品名稱(OS 版本分布點選帶入;F3) */
  product?: string;
  /** 作業系統版本(OS 版本分布點選帶入,__none__ 表示無版本號;F3) */
  version?: string;
  /** P3: 專區篩選(it = 網通 / IT 專區) */
  zone?: '' | 'it';
  /** P4: 防毒狀態;no-standard = 沒有公司標準防毒(趨勢科技) */
  av?: '' | AntivirusStatus | 'no-standard';
  /** P5: 硬體健康 */
  hw?: '' | 'disk-low' | 'memory-low' | 'ssd-low';
  /** P10: 久未重開機 / 機齡汰換評估 */
  lifecycle?: '' | 'long-uptime' | 'replace-age';
  /** P6: Agent 健康 */
  agentHealth?: '' | 'outdated' | 'no-policy';
  /** P6: Agent 版本分布點選篩選 */
  agentVersion?: string;
  q?: string;
  mark?: string;
  flag?: '' | 'failed' | 'agent-stale' | 'inventory-stale' | 'esu' | 'attention' | 'offline-with-traffic';
  /** 近期失敗過這個更新(完整標題或 Defender 合併標題) */
  failed?: string;
  /** P1: 命中指定微軟已知問題識別碼 */
  knownIssue?: string;
  sort?: 'name' | 'status' | 'lastUpdate' | 'supportEnd' | 'agent';
  page?: number;
  pageSize?: number;
}

export interface EndpointList {
  items: EndpointItem[];
  total: number;
  page: number;
  pageSize: number;
  generatedAt: string;
  lastError: SourceError | null;
}

export const STATUS_META: Record<WinUpdateStatus, { label: string; tone: string; hint: string }> = {
  eol: { label: '停止支援', tone: 'danger', hint: 'OS 已過微軟支援期限,不再有安全性更新' },
  expiring: { label: '即將停止支援', tone: 'warning', hint: '支援期限在 180 天內' },
  behind: { label: '更新落後', tone: 'warning', hint: '仍有支援,但超過 45 天沒裝 Windows 更新' },
  ok: { label: '正常', tone: 'success', hint: '仍有支援,45 天內裝過 Windows 更新' },
  unknown: { label: '無法判斷', tone: 'neutral', hint: '認不出作業系統版本' },
};

export const MARK_META: Record<MarkKind, { label: string; tone: string }> = {
  exception: { label: '例外(不需更新)', tone: 'neutral' },
  tracking: { label: '追蹤處理中', tone: 'info' },
  notified: { label: '已通知使用者', tone: 'primary' },
  replace: { label: '待汰換', tone: 'warning' },
  done: { label: '已處理', tone: 'success' },
};

export const AV_META: Record<AntivirusStatus, { label: string; tone: string }> = {
  ok: { label: '標準防毒', tone: 'success' },
  nonstandard: { label: '非標準防毒', tone: 'warning' },
  none: { label: '沒有防毒', tone: 'danger' },
};

export const KNOWN_ISSUE_STATUS_META: Record<KnownIssueStatus, { label: string; tone: string }> = {
  paused: { label: '暫停推送', tone: 'danger' },
  confirmed: { label: '已確認', tone: 'danger' },
  investigating: { label: '調查中', tone: 'warning' },
  mitigated: { label: '已緩解', tone: 'info' },
  resolved: { label: '已解決', tone: 'success' },
  other: { label: '其他', tone: 'neutral' },
};

export function extractKbs(text: string | null | undefined): string[] {
  const s = String(text ?? '');
  if (!s) return [];
  return [...new Set([...s.matchAll(/\bKB\d{6,8}\b/gi)].map((m) => m[0].toUpperCase()))];
}

/** M3 外部連結白名單:只接受 https: 且主機為 microsoft.com 或 *.microsoft.com */
export function safeMsUrl(raw: string | null | undefined): string | null {
  const s = String(raw ?? '').trim();
  if (!s) return null;
  let u: URL;
  try {
    u = new URL(s);
  } catch {
    return null;
  }
  if (u.protocol !== 'https:') return null;
  const host = u.hostname.toLowerCase();
  if (host !== 'microsoft.com' && !host.endsWith('.microsoft.com')) return null;
  return u.toString();
}

export const FAMILY_LABEL: Record<OsFamily, string> = {
  win11: 'Windows 11',
  win10: 'Windows 10',
  'win10-ltsc': 'Windows 10 LTSC',
  server: 'Windows Server',
  legacy: '舊版 Windows',
  unknown: '未知',
};

export const CATEGORY_LABEL: Record<UpdateCategory, string> = {
  'os-feature': 'OS 功能更新',
  'os-quality': 'OS 累積 / 安全性更新',
  dotnet: '.NET',
  office: 'Office',
  defender: 'Defender 定義檔',
  msrt: '惡意軟體移除工具',
  store: 'Store App',
  other: '其他',
};

const toQuery = (q: EndpointQuery): Query => Object.fromEntries(Object.entries(q).filter(([, v]) => v !== '' && v !== undefined && v !== null)) as Query;

export const endpointApi = {
  summary: () => http.get<WinUpdateSummary>('/api/netops/endpoint-winupdate-summary'),
  knownIssues: () => http.get<KnownIssuesSummaryBlock>('/api/netops/endpoint-known-issues'),
  advice: () => http.get<EndpointAdviceStatus>('/api/netops/endpoint-advice'),
  generateAdvice: () => http.post<{ accepted: boolean; alreadyRunning: boolean; status: EndpointAdviceStatus }>('/api/netops/endpoint-advice', {}),
  list: (q: EndpointQuery) => http.get<EndpointList>('/api/netops/endpoints', { query: toQuery(q) }),
  get: (id: string) => http.get<EndpointDetail>(`/api/netops/endpoints/${encodeURIComponent(id)}`),
  refresh: () => http.post<{ generatedAt: string; total: number }>('/api/netops/endpoint-refreshes', {}),
  setMark: (id: string, body: { kind: MarkKind; note?: string; until?: string | null; incidentId?: string | null }) =>
    http.put<EndpointMark>(`/api/netops/endpoint-marks/${encodeURIComponent(id)}`, body),
  clearMark: (id: string) => http.delete<void>(`/api/netops/endpoint-marks/${encodeURIComponent(id)}`),
  exportCsv: (q: EndpointQuery) => {
    const { page: _p, pageSize: _ps, ...rest } = q;
    return download('/api/netops/endpoints/export', toQuery(rest), 'windows-update.csv');
  },
};

/** MB → 「15.6 GB」 */
export function fmtMb(mb: number | null | undefined): string {
  if (mb === null || mb === undefined || !Number.isFinite(mb)) return '—';
  if (mb >= 1024 * 1024) return `${(mb / 1024 / 1024).toFixed(1)} TB`;
  if (mb >= 1024) return `${(mb / 1024).toFixed(1)} GB`;
  return `${Math.round(mb)} MB`;
}

/** ISO → 台灣時間「2026-12-08 08:15」 */
export function fmtTime(iso: string | null | undefined): string {
  if (!iso) return '—';
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return '—';
  return new Date(t + 8 * 3600_000).toISOString().slice(0, 16).replace('T', ' ');
}

function fmtLocalInput(ms: number): string {
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** M5: 組出 /firewall/search 網址條件(src + 近 24 小時 from/to，格式同 pages/firewall/Search.vue 的 toLocalInput) */
export function paLast24hQuery(ip: string, nowMs = Date.now()): { src: string; from: string; to: string } {
  return {
    src: ip,
    from: fmtLocalInput(nowMs - 24 * 3600_000),
    to: fmtLocalInput(nowMs),
  };
}

/** 端點電腦「建立 / 加到事件單」的證據草稿(SI-5 方案 B:lookupKey 用 SmartIT serial) */
export function buildEndpointIncidentDraft(
  item: EndpointItem,
  pagePath: '/smartit/winupdate' | '/smartit/endpoints' = '/smartit/winupdate',
): MarkEvidenceDraft {
  const osText = [item.os.product, item.os.version].filter(Boolean).join(' ');
  const statusLabel = STATUS_META[item.status].label;
  const userText = item.user.name
    ? `${item.user.name}${item.user.department ? `(${item.user.department})` : ''}`
    : (item.user.account ?? '');
  const summaryParts = [item.computerName, item.ip, userText, osText, statusLabel].filter(Boolean);
  return {
    source: 'endpoint',
    kind: pagePath === '/smartit/winupdate' ? 'winupdate' : 'endpoint',
    summary: summaryParts.join(' · ').slice(0, 500),
    defaultTitle: `${item.computerName} ${statusLabel}${osText ? ` (${osText})` : ''}`.slice(0, 100),
    defaultSeverity: item.status === 'eol' ? 'high' : item.status === 'behind' || item.status === 'expiring' ? 'medium' : 'low',
    defaultCategory: 'other',
    lookupKey: { type: 'serial', value: item.id },
    link: `${pagePath}?q=${encodeURIComponent(item.computerName)}`,
    data: {
      serial: item.id,
      computerName: item.computerName,
      ip: item.ip,
      account: item.user.account,
      employeeId: item.user.employeeId,
      userName: item.user.name,
      department: item.user.department,
      osProduct: item.os.product,
      osVersion: item.os.version,
      osBuild: item.os.buildText,
      supportEnd: item.os.supportEnd,
      estimated: item.os.estimated,
      lastOsUpdate: item.lastOsUpdate,
      daysSinceUpdate: item.daysSinceUpdate,
      status: item.status,
      statusLabel,
      osFailed: item.osFailed,
      esuLikely: item.esuLikely,
      agentLastCheckAt: item.agent.lastCheckAt,
      agentStale: item.agent.stale,
      auditAt: item.inventory.auditAt,
      inventoryStale: item.inventory.stale,
      markKind: item.mark?.kind ?? null,
      markNote: item.mark?.note ?? null,
      markUntil: item.mark?.until ?? null,
    },
  };
}
