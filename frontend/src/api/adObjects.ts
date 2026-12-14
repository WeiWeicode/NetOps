/**
 * AD 網域物件與目錄同步前端 API 封裝(AO-3;docs/AD-OBJECT-VPN-PLAN.md §7、§8)。
 */
import { download, http } from './gateway';

export type AdObjectClass = 'user' | 'group' | 'computer' | 'organizationalUnit';
export type AdVpnGroupKind = 'base' | 'access';
export type AdObjectFlagFilter =
  | ''
  | 'enabled'
  | 'disabled'
  | 'locked'
  | 'pwd-never-expires'
  | 'pwd-not-required'
  | 'expired'
  | 'stale'
  | 'vpn-group'
  | 'desc-pwd-suspect';

export type AdObjectSort =
  | 'name:asc'
  | 'name:desc'
  | 'sam:asc'
  | 'sam:desc'
  | 'lastLogonAt:desc'
  | 'lastLogonAt:asc'
  | 'changedAt:desc';

export interface AdSyncRunRow {
  runId: string;
  domain: string;
  computer: string;
  dcDnsHostName: string | null;
  kind: 'full' | 'incremental';
  segmentCount: number;
  totalObjects: number;
  upsertedCount: number;
  deletedCount: number;
  changeCount: number;
  startedAt: string;
  finishedAt: string;
  status: 'ok' | 'warning' | 'discarded' | 'failed';
  message: string | null;
}

export interface DirectoryAgentSummary {
  computer: string;
  domain: string;
  state: 'ok' | 'stale' | 'offline' | 'unknown';
  updatedAt: string | null;
  agentVersion: string;
  directory: {
    enabled: boolean;
    lastSyncAt: string | null;
    lastSyncKind: 'full' | 'incremental' | null;
    lastFullSyncAt: string | null;
    lastError: string;
    objectCount: number | null;
    pendingSegments: number | null;
    skippedObjects: number | null;
  } | null;
}

export interface DirectoryDomainStatusItem {
  domain: string;
  counts: {
    total: number;
    users: number;
    enabledUsers: number;
    disabledUsers: number;
    groups: number;
    computers: number;
    ous: number;
  };
  lastRun: AdSyncRunRow | null;
  lastFullRun: AdSyncRunRow | null;
  stale: boolean;
  deleteWarningPending: boolean;
  resyncPending: boolean;
  resyncCooldownSec: number;
  agents: DirectoryAgentSummary[];
}

export interface DirectoryStatusResponse {
  domains: DirectoryDomainStatusItem[];
  recentRuns: AdSyncRunRow[];
  checkedAt: string;
}

export interface OuCounts {
  total: number;
  users: number;
  groups: number;
  computers: number;
  ous: number;
}

export interface OuTreeNode {
  domain: string;
  path: string;
  name: string;
  hasGpLink: boolean | null;
  counts: OuCounts;
  directCounts: OuCounts;
  children: OuTreeNode[];
}

export interface AdObjectListItem {
  objectGuid: string;
  domain: string;
  objectClass: AdObjectClass;
  dn: string;
  ouPath: string;
  name: string | null;
  sam: string | null;
  upn: string | null;
  displayName: string | null;
  department: string | null;
  /** 姓名 / 部門來源:'nana' 由 NaNa 補(AD 空白且帳號是工號)、'ad' AD 原值 */
  personSource?: 'ad' | 'nana' | null;
  title: string | null;
  mail: string | null;
  description: string | null;
  descriptionMasked: boolean;
  disabled: boolean;
  passwordNeverExpires: boolean;
  passwordNotRequired: boolean;
  lockedOut: boolean | null;
  lockoutAt: string | null;
  expired: boolean;
  resignedOu: boolean;
  accountExpiresAt: string | null;
  lastLogonAt: string | null;
  pwdLastSetAt: string | null;
  groupScope: string | null;
  groupSecurity: boolean | null;
  memberCount: number | null;
  isVpnGroup: boolean;
  vpnGroupKind: AdVpnGroupKind | null;
  dnsHostName: string | null;
  os: string | null;
  osVersion: string | null;
  hasGpLink: boolean | null;
  createdAt: string | null;
  changedAt: string | null;
  deletedAt: string | null;
  syncedAt: string;
}

export interface AdObjectMemberRef {
  objectGuid: string;
  domain: string;
  objectClass: AdObjectClass;
  sam: string | null;
  name: string | null;
  displayName: string | null;
  department: string | null;
  /** 姓名 / 部門來源:'nana' 由 NaNa 補(AD 空白且帳號是工號)、'ad' AD 原值 */
  personSource?: 'ad' | 'nana' | null;
  ouPath: string;
  disabled: boolean;
  minDepth: number;
  viaGroupGuid?: string | null;
  viaGroupName?: string | null;
  isVpnGroup?: boolean;
  vpnGroupKind?: AdVpnGroupKind | null;
}

export interface AdObjectChangeItem {
  id: number;
  occurredAt: string;
  domain: string;
  objectGuid: string;
  objectClass: AdObjectClass;
  objectName: string | null;
  changeType: 'create' | 'update' | 'delete' | 'member_add' | 'member_remove';
  relatedGuid: string | null;
  relatedName: string | null;
  relatedSam: string | null;
  changes: Record<string, { old: unknown; new: unknown }> | null;
  source: string;
  runId: string | null;
}

export interface MatchedPaRuleInfo {
  name: string;
  disabled: boolean;
  destinations: string[];
  services: string[];
  applications: string[];
  schedule: string | null;
}

export interface AdVpnGroupItem {
  groupGuid: string;
  domain: string;
  name: string;
  sam: string;
  dn: string;
  ouPath: string;
  description: string | null;
  descriptionMasked: boolean;
  kind: AdVpnGroupKind;
  isManualKind: boolean;
  paRules: MatchedPaRuleInfo[];
  paRuleNames: string[];
  targetSummary: string;
  descMatchesPolicy: boolean | null;
  note: string | null;
  updatedAt: string | null;
  updatedByEmp: string | null;
  updatedByName: string | null;
  version: string | null;
  memberCount?: number;
  userMemberCount?: number;
}

export interface AdObjectDetailResponse {
  object: AdObjectListItem & { managedBy: string | null };
  memberOf: AdObjectMemberRef[];
  members: AdObjectMemberRef[];
  vpnGroup: AdVpnGroupItem | null;
  recentChanges: AdObjectChangeItem[];
}

export interface HealthObjectRef {
  objectGuid: string;
  domain: string;
  objectClass: AdObjectClass;
  sam: string | null;
  name: string | null;
  displayName: string | null;
  department: string | null;
  ouPath: string;
}

export interface AdComputerNotInSmartItItem extends HealthObjectRef {
  dnsHostName: string | null;
  os: string | null;
  osVersion: string | null;
  lastLogonAt: string | null;
  isServer: boolean;
}

export interface SmartItDisabledUserItem {
  serial: string;
  computerName: string;
  ip: string | null;
  domain: string | null;
  smartItUserAccount: string;
  smartItUserName: string | null;
  smartItDepartment: string | null;
  agentOnline: boolean;
  agentLastCheckAt: string | null;
  auditAt: string | null;
  adObjectGuid: string;
  adDomain: string;
  adSam: string;
  adDisplayName: string | null;
  adOuPath: string;
  reasons: ('disabled' | 'expired' | 'resigned-ou')[];
}

export interface AdHealthChecksResponse {
  staleDays: number;
  checkedAt: string;
  privilegedGroupNames: string[];
  smartItAvailable?: boolean;
  smartItNotice?: string | null;
  summary: {
    disabledInGroups: number;
    staleUsers: number;
    staleComputers: number;
    passwordNeverExpires: number;
    passwordNotRequired: number;
    emptyGroups: number;
    privilegedMembers: number;
    recentGroupChanges: number;
    descriptionSuspectedPassword: number;
    adComputersNotInSmartIt?: number;
    adServersNotInSmartIt?: number;
    smartItDisabledUsers?: number;
  };
  disabledInGroups: (HealthObjectRef & {
    disabled: boolean;
    expired: boolean;
    resignedOu: boolean;
    groups: { groupGuid: string; name: string; isVpnGroup: boolean }[];
  })[];
  staleUsers: (HealthObjectRef & { lastLogonAt: string | null; createdAt: string | null; inactiveDays: number | null; os: string | null })[];
  staleComputers: (HealthObjectRef & { lastLogonAt: string | null; createdAt: string | null; inactiveDays: number | null; os: string | null })[];
  passwordNeverExpires: (HealthObjectRef & { pwdLastSetAt: string | null; lastLogonAt: string | null; lockedOut: boolean | null })[];
  passwordNotRequired: (HealthObjectRef & { pwdLastSetAt: string | null; lastLogonAt: string | null; lockedOut: boolean | null })[];
  emptyGroups: (HealthObjectRef & { groupScope: string | null; groupSecurity: boolean | null; isVpnGroup: boolean })[];
  privilegedMembers: {
    groupGuid: string;
    groupName: string;
    domain: string;
    member: HealthObjectRef;
    disabled: boolean;
    minDepth: number;
    lastLogonAt: string | null;
  }[];
  recentGroupChanges: {
    id: number;
    occurredAt: string;
    domain: string;
    changeType: 'member_add' | 'member_remove';
    groupGuid: string;
    groupName: string;
    memberGuid: string | null;
    memberName: string | null;
    memberSam: string | null;
    source: string;
  }[];
  descriptionSuspectedPassword: (HealthObjectRef & { maskedNotice: string })[];
  adComputersNotInSmartIt?: AdComputerNotInSmartItItem[];
  adServersNotInSmartIt?: AdComputerNotInSmartItItem[];
  smartItDisabledUsers?: SmartItDisabledUserItem[];
}

export const OBJECT_CLASS_LABELS: Record<AdObjectClass, string> = {
  user: '使用者',
  group: '群組',
  computer: '電腦',
  organizationalUnit: 'OU',
};

export const GROUP_SCOPE_LABELS: Record<string, string> = {
  global: '全域',
  domainLocal: '網域本機',
  universal: '萬用',
  builtinLocal: '內建本機',
  unknown: '其他',
};

export const CHANGE_TYPE_LABELS: Record<AdObjectChangeItem['changeType'], { label: string; tone: string }> = {
  create: { label: '新增', tone: 'success' },
  update: { label: '修改', tone: 'info' },
  delete: { label: '刪除', tone: 'danger' },
  member_add: { label: '加入群組', tone: 'primary' },
  member_remove: { label: '移出群組', tone: 'warning' },
};

const TAIPEI_OFFSET_MS = 8 * 3_600_000;

export function formatAdTime(iso: string | null | undefined, approx = false): string {
  if (!iso) return '—';
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return iso;
  const s = new Date(ms + TAIPEI_OFFSET_MS).toISOString().slice(0, 16).replace('T', ' ');
  return approx ? `約 ${s}` : s;
}

export function isNotSyncedError(err: unknown): boolean {
  const e = err as { code?: string; status?: number; body?: { code?: string } } | null;
  return e?.code === 'NETOPS_AD_DIRECTORY_NOT_SYNCED' || e?.body?.code === 'NETOPS_AD_DIRECTORY_NOT_SYNCED';
}

export interface AdObjectListQuery {
  domain?: string;
  objectClass?: AdObjectClass;
  ouPath?: string;
  q?: string;
  flag?: Exclude<AdObjectFlagFilter, ''>;
  staleDays?: number;
  page?: number;
  pageSize?: number;
  sort?: AdObjectSort;
}

export const adObjectsApi = {
  status: () => http.get<DirectoryStatusResponse>('/api/netops/ad/directory-status'),
  resync: (domain?: string) =>
    http.post<{ ok: true; domain: string; queued: true; cooldownSec: number; requestedAt: string }>(
      '/api/netops/ad/directory-resyncs',
      domain ? { domain } : {},
    ),
  confirmDeletion: (runId: string) =>
    http.post<{
      ok: true;
      domain: string;
      runId: string;
      targetRunId: string;
      baselineTotalObjects: number;
      acknowledgedAt: string;
    }>(`/api/netops/ad/directory-runs/${encodeURIComponent(runId)}/deletion-confirmations`, {}),
  ouTree: (domain?: string) =>
    http.get<{ domains: OuTreeNode[]; totalObjects: number; checkedAt: string }>('/api/netops/ad/ou-tree', {
      query: domain ? { domain } : undefined,
    }),
  list: (query: AdObjectListQuery) =>
    http.get<{ items: AdObjectListItem[]; total: number; page: number; pageSize: number; domains: string[] }>(
      '/api/netops/ad/objects',
      { query: { ...query } },
    ),
  exportCsv: (query: Omit<AdObjectListQuery, 'page' | 'pageSize'>) =>
    download('/api/netops/ad/objects/export', { ...query }, 'ad-objects.csv'),
  get: (guid: string) => http.get<AdObjectDetailResponse>(`/api/netops/ad/objects/${encodeURIComponent(guid)}`),
  changes: (guid: string, limit = 100) =>
    http.get<{ objectGuid: string; items: AdObjectChangeItem[] }>(
      `/api/netops/ad/objects/${encodeURIComponent(guid)}/changes`,
      { query: { limit } },
    ),
  healthChecks: (q: { domain?: string; staleDays?: number } = {}) =>
    http.get<AdHealthChecksResponse>('/api/netops/ad/health-checks', { query: q }),
  listVpnGroups: (domain?: string) =>
    http.get<{ items: AdVpnGroupItem[]; policyAvailable: boolean; checkedAt: string }>('/api/netops/ad/vpn-groups', {
      query: domain ? { domain } : undefined,
    }),
  updateVpnGroup: (
    guid: string,
    body: { kind?: AdVpnGroupKind; isManualKind?: boolean; note?: string | null; version?: string },
  ) => http.put<AdVpnGroupItem>(`/api/netops/ad/vpn-groups/${encodeURIComponent(guid)}`, body),
};
