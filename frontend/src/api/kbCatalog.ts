/**
 * Windows 更新 KB 目錄與標記 API(KB-1c;docs/WINUPDATE-KB-PLAN.md §6.1、§6.2、§9、docs/API.md §17.5):
 *   - 讀取:netops.kb-catalog.read(由 netops.winupdate-page.read includes)
 *   - 寫入:netops.kb-catalog.write(由按鈕 netops.winupdate-kb.mark includes,只給 netops-admin)
 *   - 一律經 @/api/gateway 呼叫,頁面不直接 fetch
 */
import { download, http, type Query } from './gateway';
import type { KnownIssueStatus, OsFamily } from './endpoints';

export type KbCategory = 'os-quality' | 'os-feature' | 'security' | 'dotnet' | 'office' | 'defender' | 'other';
export type KbSeverity = 'critical' | 'important' | 'moderate' | 'low';
export type KbSource = 'msrc' | 'smartit' | 'msrc+smartit';
export type KbCompanyStatus =
  | 'new'
  | 'observing'
  | 'approved'
  | 'paused'
  | 'recalled'
  | 'not-applicable'
  | 'superseded';

export interface KbCveEntry {
  cve: string;
  severity: KbSeverity | null;
  title?: string;
}

export interface KbKnownIssueRef {
  id: string;
  title: string;
  status: KnownIssueStatus;
  sourceUrl: string | null;
}

export interface KbOsDistributionRow {
  product: string;
  version: string | null;
  family: OsFamily;
  installed: number;
  needed: number | null;
  failed: number;
  total: number;
}

export interface KbCatalogStatusView {
  status: KbCompanyStatus;
  reason: string | null;
  until: string | null;
  expired: boolean;
  incidentId: string | null;
  updatedAt: string | null;
  updatedBy: { emp: string; name: string } | null;
  version: string | null;
}

export interface KbCatalogItemView {
  kb: string;
  title: string;
  category: KbCategory;
  isLcu: boolean;
  publishedAt: string | null;
  products: string[];
  supersedes: string[];
  supersededBy: string[];
  cveCount: number;
  cves: KbCveEntry[];
  maxSeverity: KbSeverity | null;
  infoUrl: string | null;
  source: KbSource;
  releaseId: string | null;
  updatedAt: string;
  companyStatus: KbCatalogStatusView;
  installedCount: number;
  neededCount: number | null;
  failedCount: number;
  osBreakdown: KbOsDistributionRow[];
  knownIssues: KbKnownIssueRef[];
  knownIssueCount: number;
}

export interface KbCatalogSummary {
  totalKbs: number;
  newThisMonth: number;
  observing: number;
  approved: number;
  paused: number;
  recalled: number;
  withKnownIssues: number;
  win7UnsupportedCount: number;
}

export interface KbCatalogSourcesMeta {
  estimationNote: string;
  msrc: {
    state: 'ready' | 'empty' | 'error' | 'disabled';
    fetchedAt: string | null;
    lastError: string | null;
    lastErrorAt: string | null;
    releaseIds: string[];
    releasesOk: number;
    releasesTotal: number;
  };
  smartit: {
    available: boolean;
    reason: 'ok' | 'disabled' | 'unavailable';
    generatedAt: string | null;
    notice: string | null;
  };
  knownIssues: {
    state: 'ready' | 'empty' | 'error' | 'disabled';
    fetchedAt: string | null;
    lastError: string | null;
  };
}

export interface LegacyUnsupportedComputer {
  id: string;
  computerName: string;
  ip: string | null;
  osProduct: string;
  osBuild: string | null;
  department: string | null;
  agentLastCheckAt: string | null;
}

export interface LegacyUnsupportedBlock {
  count: number;
  recommendation: string;
  items: LegacyUnsupportedComputer[];
}

export interface KbCatalogListResponse {
  summary: KbCatalogSummary;
  items: KbCatalogItemView[];
  total: number;
  page: number;
  pageSize: number;
  legacyUnsupported: LegacyUnsupportedBlock;
  sources: KbCatalogSourcesMeta;
}

export interface KbStatusHistoryRecord {
  id: number;
  kb: string;
  fromStatus: KbCompanyStatus | null;
  toStatus: KbCompanyStatus;
  reason: string | null;
  until: string | null;
  incidentId: string | null;
  by: { emp: string; name: string };
  at: string;
  meta: Record<string, unknown> | null;
}

export interface KbCatalogDetailResponse extends KbCatalogItemView {
  history: KbStatusHistoryRecord[];
  sources: KbCatalogSourcesMeta;
}

export interface KbEndpointListItem {
  id: string;
  computerName: string;
  ip: string | null;
  osProduct: string;
  osVersion: string | null;
  osFamily: OsFamily;
  osBuild: string | null;
  userAccount: string | null;
  userName: string | null;
  department: string | null;
  agentOnline: boolean | null;
  agentLastCheckAt: string | null;
  state: 'installed' | 'needed' | 'failed';
}

export interface KbEndpointsResponse {
  kb: string;
  estimationNote: string;
  smartitAvailable: boolean;
  smartitNotice: string | null;
  items: KbEndpointListItem[];
  total: number;
  page: number;
  pageSize: number;
}

export interface KbCatalogQuery {
  status?: KbCompanyStatus | '';
  category?: KbCategory | '';
  severity?: KbSeverity | '';
  hasKnownIssue?: '' | 'yes' | 'no';
  source?: KbSource | '';
  q?: string;
  sort?: 'publishedAt' | 'severity' | 'installed' | 'needed' | 'kb';
  page?: number;
  pageSize?: number;
}

export interface KbEndpointsQuery {
  state?: '' | 'installed' | 'needed' | 'failed';
  product?: string;
  version?: string;
  q?: string;
  page?: number;
  pageSize?: number;
}

export interface UpdateKbStatusPayload {
  status: KbCompanyStatus;
  version?: string | null;
  reason?: string | null;
  until?: string | null;
  incidentId?: string | null;
  createIncident?: boolean;
}

export interface UpdateKbStatusResponse {
  kb: string;
  companyStatus: KbCatalogStatusView;
  createdIncidentId: string | null;
}

export interface RefreshKbCatalogResponse {
  fetchedAt: string | null;
  releasesOk: number;
  releasesTotal: number;
  releaseIds: string[];
  kbCount: number;
  upserted: number;
  autoObservingCount: number;
  lastError: string | null;
}

export const KB_STATUS_META: Record<KbCompanyStatus, { label: string; tone: string }> = {
  new: { label: '新發布', tone: 'neutral' },
  observing: { label: '觀察中', tone: 'info' },
  approved: { label: '核准', tone: 'success' },
  paused: { label: '暫緩', tone: 'warning' },
  recalled: { label: '撤回', tone: 'danger' },
  'not-applicable': { label: '不適用', tone: 'neutral' },
  superseded: { label: '已取代', tone: 'neutral' },
};

/** 派送功能尚未上線前,這三種狀態只做紀錄,畫面必須明確註明 */
export const KB_RECORD_ONLY_STATUSES: readonly KbCompanyStatus[] = ['approved', 'paused', 'recalled'];
export const KB_RECORD_ONLY_NOTICE = '目前只記錄，派送功能上線後才會作用';

export const KB_SEVERITY_META: Record<KbSeverity, { label: string; tone: string }> = {
  critical: { label: '重大', tone: 'danger' },
  important: { label: '重要', tone: 'warning' },
  moderate: { label: '中等', tone: 'info' },
  low: { label: '低', tone: 'neutral' },
};

export const KB_CATEGORY_LABEL: Record<KbCategory, string> = {
  'os-quality': 'OS 品質 / 累積',
  'os-feature': 'OS 功能更新',
  security: '安全性更新',
  dotnet: '.NET 更新',
  office: 'Office 更新',
  defender: 'Defender 更新',
  other: '其他',
};

export const KB_SOURCE_LABEL: Record<KbSource, string> = {
  msrc: 'MSRC',
  smartit: 'SmartIT',
  'msrc+smartit': 'MSRC + SmartIT',
};

export const KB_ENDPOINT_STATE_META: Record<KbEndpointListItem['state'], { label: string; tone: string }> = {
  installed: { label: '已安裝', tone: 'success' },
  needed: { label: '推算需要未裝', tone: 'warning' },
  failed: { label: '近期失敗', tone: 'danger' },
};

export const kbCatalogApi = {
  list: (query: KbCatalogQuery) => http.get<KbCatalogListResponse>('/api/netops/kbs', { query: query as Query }),
  get: (kb: string) => http.get<KbCatalogDetailResponse>(`/api/netops/kbs/${encodeURIComponent(kb)}`),
  endpoints: (kb: string, query: KbEndpointsQuery) =>
    http.get<KbEndpointsResponse>(`/api/netops/kbs/${encodeURIComponent(kb)}/endpoints`, { query: query as Query }),
  history: (kb: string, limit = 200) =>
    http.get<{ kb: string; items: KbStatusHistoryRecord[] }>(`/api/netops/kbs/${encodeURIComponent(kb)}/history`, {
      query: { limit },
    }),
  setStatus: (kb: string, body: UpdateKbStatusPayload) =>
    http.put<UpdateKbStatusResponse>(`/api/netops/kbs/${encodeURIComponent(kb)}/status`, body),
  refresh: () => http.post<RefreshKbCatalogResponse>('/api/netops/kb-catalog-refreshes'),
  exportCsv: (query: Omit<KbCatalogQuery, 'page' | 'pageSize'>) =>
    download('/api/netops/kbs/export', query as Query, `kb-catalog-${new Date().toISOString().slice(0, 10)}.csv`),
};
