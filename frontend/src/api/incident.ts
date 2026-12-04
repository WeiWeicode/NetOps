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
export type IncidentKeyType = 'ip' | 'account' | 'threat' | 'host';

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

export interface IncidentDetail extends IncidentRecord {
  evidence: IncidentEvidenceRecord[];
  entries: IncidentEntryRecord[];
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
 * 判斷證據對應的原始 log 是否已超過保留期限(企劃 §3.4、§3.10、§7):
 *   - PA TRAFFIC(log / ip / slice / stat):30 天
 *   - PA 威脅(threat)與 AD:90 天
 */
export function isEvidenceLinkExpired(ev: Pick<IncidentEvidenceRecord, 'source' | 'kind' | 'eventTo' | 'eventFrom' | 'capturedAt'>, nowMs = Date.now()): boolean {
  const refIso = ev.eventTo ?? ev.eventFrom ?? ev.capturedAt;
  const refMs = Date.parse(refIso);
  if (!Number.isFinite(refMs)) return false;
  const retentionDays = ev.source === 'pa' && ev.kind !== 'threat' ? 30 : 90;
  return nowMs - refMs > retentionDays * 86_400_000;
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
