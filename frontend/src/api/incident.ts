/**
 * 事件處理紀錄 API 呼叫與顯示常數(IR-2;docs/API.md §15、INCIDENT-REPORT-PLAN §3.3、§3.8)。
 * 一律經 @/api/gateway(web-kit),頁面不直接 fetch。
 */
import { http } from './gateway';

export type IncidentSeverity = 'critical' | 'high' | 'medium' | 'low';
export type IncidentCategory = 'threat' | 'scan' | 'bruteforce' | 'lockout' | 'privilege' | 'policy' | 'abnormal-traffic' | 'other';
export type IncidentStatus = 'open' | 'investigating' | 'resolved' | 'false-positive';
export type IncidentRootCause = 'external-attack' | 'internal-device' | 'user-action' | 'misconfiguration' | 'false-positive' | 'other';
export type IncidentEntryType = 'note' | 'action' | 'status' | 'assign' | 'evidence' | 'reopen';
export type IncidentKeyType = 'ip' | 'account' | 'threat' | 'host' | 'serial' | 'group' | 'kb';

export interface IncidentActor {
  emp: string;
  name: string;
}

export interface IncidentKeyItem {
  type: IncidentKeyType;
  value: string;
}

export interface IncidentRecord {
  id: string;
  title: string;
  severity: IncidentSeverity;
  category: IncidentCategory;
  status: IncidentStatus;
  sources: string[];
  keys: IncidentKeyItem[];
  occurredFrom: string | null;
  occurredTo: string | null;
  assignee: IncidentActor | null;
  openedAt: string;
  openedBy: IncidentActor;
  resolvedAt: string | null;
  resolution: string | null;
  rootCause: IncidentRootCause | null;
  updatedAt: string;
  updatedByEmp: string;
  version: string;
}

export interface IncidentEvidenceRecord {
  id: number;
  source: string;
  kind: string;
  eventFrom: string | null;
  eventTo: string | null;
  summary: string;
  data: Record<string, unknown>;
  link: string | null;
  capturedAt: string;
  capturedBy: IncidentActor;
}

export interface IncidentEntryRecord {
  id: number;
  at: string;
  by: IncidentActor;
  type: IncidentEntryType;
  text: string | null;
  meta: Record<string, unknown> | null;
}

export interface IncidentRetentionDays {
  paTraffic: number;
  paThreat: number;
  ad: number;
}

export interface IncidentDetail extends IncidentRecord {
  evidence: IncidentEvidenceRecord[];
  entries: IncidentEntryRecord[];
  retentionDays?: IncidentRetentionDays;
}

export type TimelineZoom = 'week' | 'month' | 'quarter';
export type TimelineGroupBy = 'source' | 'category';

export interface TimelineEntryItem {
  at: string;
  by: IncidentActor;
  type: IncidentEntryType;
  textPreview: string;
}

export interface TimelineItem {
  id: string;
  title: string;
  severity: IncidentSeverity;
  category: IncidentCategory;
  status: IncidentStatus;
  sources: string[];
  occurredFrom: string | null;
  occurredTo: string | null;
  openedAt: string;
  resolvedAt: string | null;
  entries: TimelineEntryItem[];
}

export interface TimelineResponse {
  items: TimelineItem[];
  truncated: boolean;
}

export interface CalendarDay {
  day: string;
  opened: number;
  resolved: number;
  active: number;
  maxSeverity: IncidentSeverity | null;
  threatCount: number | null;
}

export interface CalendarResponse {
  month: string;
  days: CalendarDay[];
}

export interface IncidentListResponse {
  items: IncidentRecord[];
  total: number;
  page: number;
  pageSize: number;
}

export interface IncidentStats {
  opened: number;
  resolved: number;
  open: number;
  investigating: number;
  falsePositive: number;
  avgResolveMinutes: number | null;
  byCategory: Record<string, number>;
  bySeverity: Record<string, number>;
  bySource: Record<string, number>;
}

export interface CreateIncidentPayload {
  title: string;
  severity: IncidentSeverity;
  category: IncidentCategory;
  occurredFrom?: string | null;
  occurredTo?: string | null;
  assignee?: IncidentActor | null;
  keys?: IncidentKeyItem[];
  evidence?: {
    source: string;
    kind: string;
    summary: string;
    data: unknown;
    eventFrom?: string | null;
    eventTo?: string | null;
    link?: string | null;
  }[];
  note?: string | null;
}

/** 各頁共用「標記為事件單」按鈕與對話框的證據草稿(IR-4 / MR !246 L3 / NS-9) */
export interface MarkEvidenceDraft {
  source: 'pa' | 'ad' | 'endpoint' | 'ad-object' | 'winupdate' | 'nas';
  kind:
    | 'log'
    | 'threat'
    | 'ip'
    | 'account'
    | 'slice'
    | 'stat'
    | 'endpoint'
    | 'winupdate'
    | 'group'
    | 'vpn-review'
    | 'health-check'
    | 'finding'
    | 'events'
    | 'file-activity';
  summary: string;
  data: Record<string, unknown>;
  eventFrom?: string | null;
  eventTo?: string | null;
  link?: string | null;
  defaultTitle?: string;
  defaultSeverity?: IncidentSeverity;
  defaultCategory?: IncidentCategory;
  lookupKey?: { type: IncidentKeyType; value: string } | null;
}

export interface UpdateIncidentPayload {
  version: string;
  title?: string;
  severity?: IncidentSeverity;
  category?: IncidentCategory;
  status?: IncidentStatus;
  occurredFrom?: string | null;
  occurredTo?: string | null;
  assignee?: IncidentActor | null;
  resolution?: string | null;
  rootCause?: IncidentRootCause | null;
  reopenReason?: string | null;
}

export const SEVERITY_META: Record<IncidentSeverity, { label: string; tone: string }> = {
  critical: { label: '嚴重', tone: 'danger' },
  high: { label: '高', tone: 'warning' },
  medium: { label: '中', tone: 'info' },
  low: { label: '低', tone: 'neutral' },
};

export const STATUS_META: Record<IncidentStatus, { label: string; tone: string }> = {
  open: { label: '新建', tone: 'warning' },
  investigating: { label: '處理中', tone: 'primary' },
  resolved: { label: '已解決', tone: 'success' },
  'false-positive': { label: '誤報', tone: 'neutral' },
};

export const CATEGORY_LABELS: Record<IncidentCategory, string> = {
  threat: '威脅',
  scan: '掃描',
  bruteforce: '暴力破解 / 密碼噴灑',
  lockout: '帳號鎖定',
  privilege: '特權異動',
  policy: '規則 / 設定',
  'abnormal-traffic': '異常流量',
  other: '其他',
};

export const ROOT_CAUSE_LABELS: Record<IncidentRootCause, string> = {
  'external-attack': '外部攻擊',
  'internal-device': '內部設備異常',
  'user-action': '使用者操作',
  misconfiguration: '設定錯誤',
  'false-positive': '誤報',
  other: '其他',
};

export const ENTRY_TYPE_META: Record<IncidentEntryType, { label: string; tone: string }> = {
  note: { label: '說明', tone: 'neutral' },
  action: { label: '處置動作', tone: 'primary' },
  status: { label: '狀態變更', tone: 'info' },
  assign: { label: '指派', tone: 'info' },
  evidence: { label: '附加證據', tone: 'warning' },
  reopen: { label: '重開', tone: 'danger' },
};

export const SOURCE_LABELS: Record<string, string> = {
  pa: 'PA-560',
  ad: 'AD 網域',
  endpoint: 'SmartIT 端點電腦',
  'ad-object': 'AD 網域物件 / VPN 權限',
  winupdate: 'Windows 更新',
  nas: '群暉 NAS',
};

const TAIPEI_FMT = new Intl.DateTimeFormat('zh-TW', {
  timeZone: 'Asia/Taipei',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
});

export function formatTaipeiTime(iso: string | null | undefined): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  return TAIPEI_FMT.format(d);
}

/** 計算經過時間(未結案算到現在,已結案算 openedAt → resolvedAt) */
export function formatElapsed(openedAt: string, resolvedAt: string | null, nowMs = Date.now()): string {
  const start = Date.parse(openedAt);
  const end = resolvedAt ? Date.parse(resolvedAt) : nowMs;
  if (!Number.isFinite(start) || !Number.isFinite(end)) return '—';
  const mins = Math.max(0, Math.round((end - start) / 60_000));
  if (mins < 60) return `${mins} 分`;
  const hours = Math.floor(mins / 60);
  const remMins = mins % 60;
  if (hours < 24) return remMins ? `${hours} 小時 ${remMins} 分` : `${hours} 小時`;
  const days = Math.floor(hours / 24);
  const remHours = hours % 24;
  return remHours ? `${days} 天 ${remHours} 小時` : `${days} 天`;
}

/**
 * 判斷證據對應的原始 log 是否已超過保留期限(企劃 §3.4、§3.10、§7;MR !226 建議 1 由後端提供 retentionDays):
 *   - PA TRAFFIC(非 threat):預設 30 天(或後端 paTraffic)
 *   - PA 威脅(threat):預設 90 天(或後端 paThreat)
 *   - AD:預設 90 天(或後端 ad)
 */
export function isEvidenceLinkExpired(
  ev: Pick<IncidentEvidenceRecord, 'source' | 'kind' | 'eventTo' | 'eventFrom' | 'capturedAt'>,
  nowMs = Date.now(),
  retention?: IncidentRetentionDays,
): boolean {
  // SmartIT 端點電腦、AD 網域物件與 Windows 更新非 ClickHouse 原始 log,沒有 30/90 天保留期限
  if (ev.source === 'endpoint' || ev.source === 'ad-object' || ev.source === 'winupdate') return false;
  const refIso = ev.eventTo ?? ev.eventFrom ?? ev.capturedAt;
  const refMs = Date.parse(refIso);
  if (!Number.isFinite(refMs)) return false;
  const days =
    ev.source === 'ad'
      ? (retention?.ad ?? 90)
      : ev.source === 'nas'
        ? (ev.kind === 'events' ? 90 : 30)
        : ev.source === 'pa' && ev.kind !== 'threat'
          ? (retention?.paTraffic ?? 30)
          : (retention?.paThreat ?? 90);
  return nowMs - refMs > days * 86_400_000;
}

/** 證據快照摘要(B4:抽屜先顯示來源、時間範圍、查詢條件,原始 JSON 收起來) */
export interface EvidenceDigest {
  source: string;
  timeRange: string;
  conditions: { key: string; value: string }[];
}

function digestValue(v: unknown): string {
  if (v === null || v === undefined || v === '') return '—';
  if (Array.isArray(v)) return v.map((x) => digestValue(x)).join(', ');
  if (typeof v === 'object') return JSON.stringify(v);
  return String(v);
}

export function evidenceDigest(
  ev: Pick<IncidentEvidenceRecord, 'source' | 'kind' | 'eventFrom' | 'eventTo' | 'data'>,
): EvidenceDigest {
  const sourceLabel = SOURCE_LABELS[ev.source] ?? ev.source.toUpperCase();
  const source = ev.kind ? `${sourceLabel} · ${ev.kind}` : sourceLabel;

  const data = (ev.data ?? {}) as Record<string, unknown>;
  const fmtEnd = (iso: string | null, raw: unknown) =>
    iso ? formatTaipeiTime(iso) : typeof raw === 'string' && raw ? raw : null;
  const from = fmtEnd(ev.eventFrom, data.from);
  const to = fmtEnd(ev.eventTo, data.to);
  const timeRange = from && to ? (from === to ? from : `${from} ~ ${to}`) : (from ?? to ?? '—');

  const query = data.query;
  let conditions =
    query && typeof query === 'object' && !Array.isArray(query)
      ? Object.entries(query as Record<string, unknown>)
          .filter(([, v]) => v !== null && v !== undefined && v !== '')
          .map(([key, v]) => ({ key, value: digestValue(v) }))
      : [];
  if (!conditions.length && ev.source === 'endpoint') {
    const endpointFields: [string, string][] = [
      ['computerName', '電腦'],
      ['ip', 'IP'],
      ['userName', '使用者'],
      ['account', '帳號'],
      ['department', '部門'],
      ['osProduct', '作業系統'],
      ['osVersion', '版本'],
      ['osBuild', '組建'],
      ['supportEnd', '支援期限'],
      ['lastOsUpdate', '最後 OS 更新'],
      ['statusLabel', '更新狀態'],
    ];
    conditions = endpointFields
      .filter(([k]) => data[k] !== null && data[k] !== undefined && data[k] !== '')
      .map(([k, label]) => ({ key: label, value: digestValue(data[k]) }));
  } else if (!conditions.length && ev.source === 'ad-object') {
    const adObjFields: [string, string][] = [
      ['account', '帳號'],
      ['sam', '帳號'],
      ['displayName', '姓名'],
      ['department', '部門'],
      ['domain', '網域'],
      ['ouPath', 'OU'],
      ['groupName', '群組'],
      ['groups', '所屬群組'],
      ['checkType', '異常類型'],
      ['reason', '原因'],
      ['region', '地區'],
      ['lastVpnLoginAt', '最後 VPN 登入'],
      ['lastLogonAt', '最後 AD 登入'],
    ];
    conditions = adObjFields
      .filter(([k]) => data[k] !== null && data[k] !== undefined && data[k] !== '')
      .map(([k, label]) => ({ key: label, value: digestValue(data[k]) }));
  } else if (!conditions.length && ev.source === 'winupdate') {
    const wuFields: [string, string][] = [
      ['kb', 'KB'],
      ['title', '標題'],
      ['category', '分類'],
      ['publishedAt', '發布日'],
      ['maxSeverity', '最高嚴重度'],
      ['cveCount', 'CVE 數'],
      ['status', '公司狀態'],
      ['reason', '原因'],
      ['installedCount', '已裝台數'],
      ['neededCount', '推算需要台數'],
      ['knownIssueCount', '已知問題數'],
    ];
    conditions = wuFields
      .filter(([k]) => data[k] !== null && data[k] !== undefined && data[k] !== '')
      .map(([k, label]) => ({ key: label, value: digestValue(data[k]) }));
  } else if (!conditions.length && ev.source === 'nas') {
    const nasFields: [string, string][] = [
      ['rule', '規則'],
      ['title', '標題'],
      ['severity', '嚴重度'],
      ['host', '主機'],
      ['account', '帳號'],
      ['srcIp', '來源 IP'],
      ['share', '共用資料夾'],
      ['action', '動作'],
      ['count', '筆數'],
    ];
    conditions = nasFields
      .filter(([k]) => data[k] !== null && data[k] !== undefined && data[k] !== '')
      .map(([k, label]) => ({ key: label, value: digestValue(data[k]) }));
  }
  return { source, timeRange, conditions };
}

const TAIPEI_OFFSET_MS = 8 * 3_600_000;

/** 依 Asia/Taipei 計算時間線縮放區間(週 = 週一~週日、月 = 1日~月底、季 = Q1~Q4) */
export function timelineRangeBounds(zoom: TimelineZoom, anchorMs: number): { from: string; to: string; fromMs: number; toMs: number; label: string } {
  const t = new Date(anchorMs + TAIPEI_OFFSET_MS);
  const y = t.getUTCFullYear();
  const m = t.getUTCMonth();
  const d = t.getUTCDate();
  let startTaipeiMs: number;
  let endTaipeiMs: number;
  let label: string;

  if (zoom === 'week') {
    const dow = (t.getUTCDay() + 6) % 7; // 0 = 週一
    startTaipeiMs = Date.UTC(y, m, d - dow, 0, 0, 0, 0);
    endTaipeiMs = Date.UTC(y, m, d - dow + 7, 0, 0, 0, 0) - 1;
    const s = new Date(startTaipeiMs);
    const e = new Date(endTaipeiMs);
    const fmt = (dt: Date) => `${dt.getUTCFullYear()}/${String(dt.getUTCMonth() + 1).padStart(2, '0')}/${String(dt.getUTCDate()).padStart(2, '0')}`;
    label = `${fmt(s)} – ${fmt(e)}`;
  } else if (zoom === 'month') {
    startTaipeiMs = Date.UTC(y, m, 1, 0, 0, 0, 0);
    endTaipeiMs = Date.UTC(y, m + 1, 1, 0, 0, 0, 0) - 1;
    label = `${y}-${String(m + 1).padStart(2, '0')}`;
  } else {
    const qIdx = Math.floor(m / 3);
    startTaipeiMs = Date.UTC(y, qIdx * 3, 1, 0, 0, 0, 0);
    endTaipeiMs = Date.UTC(y, qIdx * 3 + 3, 1, 0, 0, 0, 0) - 1;
    label = `${y} Q${qIdx + 1}`;
  }

  const fromMs = startTaipeiMs - TAIPEI_OFFSET_MS;
  const toMs = endTaipeiMs - TAIPEI_OFFSET_MS;
  return { from: new Date(fromMs).toISOString(), to: new Date(toMs).toISOString(), fromMs, toMs, label };
}

/** 時間線切換上一段 / 下一段(dir = -1 | 1) */
export function shiftTimelineAnchor(zoom: TimelineZoom, anchorMs: number, dir: -1 | 1): number {
  const t = new Date(anchorMs + TAIPEI_OFFSET_MS);
  const y = t.getUTCFullYear();
  const m = t.getUTCMonth();
  const d = t.getUTCDate();
  if (zoom === 'week') return anchorMs + dir * 7 * 86_400_000;
  if (zoom === 'month') return Date.UTC(y, m + dir, 15, 0, 0, 0, 0) - TAIPEI_OFFSET_MS;
  return Date.UTC(y, m + dir * 3, 15, 0, 0, 0, 0) - TAIPEI_OFFSET_MS;
}

/** 取得台灣時間目前年月 YYYY-MM */
export function currentTaipeiMonth(nowMs = Date.now()): string {
  const t = new Date(nowMs + TAIPEI_OFFSET_MS);
  return `${t.getUTCFullYear()}-${String(t.getUTCMonth() + 1).padStart(2, '0')}`;
}

/** YYYY-MM 加減月份 */
export function shiftYearMonth(ym: string, delta: number): string {
  const m = /^(\d{4})-(\d{2})$/.exec(ym);
  if (!m) return currentTaipeiMonth();
  const dt = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1 + delta, 1));
  return `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, '0')}`;
}

/** 將台灣日期 YYYY-MM-DD 轉為該日 UTC 起迄 ISO */
export function taipeiDayUtcRange(day: string): { from: string; to: string } {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day);
  if (!m) return { from: day, to: day };
  const startTaipeiMs = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 0, 0, 0, 0);
  const endTaipeiMs = startTaipeiMs + 86_400_000 - 1;
  return {
    from: new Date(startTaipeiMs - TAIPEI_OFFSET_MS).toISOString(),
    to: new Date(endTaipeiMs - TAIPEI_OFFSET_MS).toISOString(),
  };
}

export const incidentApi = {
  list: (query: {
    status?: string;
    severity?: string;
    category?: string;
    source?: string;
    assignee?: string;
    q?: string;
    from?: string;
    to?: string;
    page?: number;
    pageSize?: number;
  }) => http.get<IncidentListResponse>('/api/netops/incidents', { query }),
  openByKey: (type: IncidentKeyType, value: string) =>
    http.get<{ items: IncidentRecord[] }>('/api/netops/incidents/open-by-key', { query: { type, value } }),
  timeline: (query: {
    from: string;
    to: string;
    status?: string;
    severity?: string;
    category?: string;
    source?: string;
    assignee?: string;
    q?: string;
  }) => http.get<TimelineResponse>('/api/netops/incidents/timeline', { query }),
  calendar: (month: string) => http.get<CalendarResponse>('/api/netops/incidents/calendar', { query: { month } }),
  stats: (from: string, to: string) => http.get<IncidentStats>('/api/netops/incidents/stats', { query: { from, to } }),
  get: (id: string) => http.get<IncidentDetail>(`/api/netops/incidents/${encodeURIComponent(id)}`),
  create: (body: CreateIncidentPayload) => http.post<IncidentDetail>('/api/netops/incidents', body),
  update: (id: string, body: UpdateIncidentPayload) => http.patch<IncidentDetail>(`/api/netops/incidents/${encodeURIComponent(id)}`, body),
  addEntry: (id: string, body: { type: 'note' | 'action'; text: string }) =>
    http.post<{ entry: IncidentEntryRecord; incident: IncidentDetail }>(`/api/netops/incidents/${encodeURIComponent(id)}/entries`, body),
  addEvidence: (
    id: string,
    body: { source: string; kind: string; summary: string; data: unknown; eventFrom?: string | null; eventTo?: string | null; link?: string | null },
  ) => http.post<{ evidence: IncidentEvidenceRecord; incident: IncidentDetail }>(`/api/netops/incidents/${encodeURIComponent(id)}/evidence`, body),
};
