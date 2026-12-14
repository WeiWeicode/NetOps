/**
 * AD 目錄同步狀態、網域物件查詢、健康檢查與 VPN 群組設定服務層(AO-2c / AO-3 / AO-4;docs/AD-OBJECT-VPN-PLAN.md §4.2、§5.3、§7、§8):
 *   - status(): 整合 SQL Server 各網域物件數 / 最近同步紀錄 / 刪除警告待確認旗標與 Redis Agent 心跳
 *   - requestResync(): 設定立即同步旗標與 5 分鐘冷卻(429 NETOPS_AD_RESYNC_COOLDOWN 帶 details.retryAfter)
 *   - ackDeleteWarning(): 人工確認大量刪除警告,寫一筆 status='ok' 完整快照基準紀錄(解除卡在 warning)
 *   - ouTree() / listObjects() / exportObjectsCsv() / getObject() / getObjectChanges() / healthChecks()
 *   - listVpnGroups() / updateVpnGroup()
 *   - getVpnDirectorySnapshot(): 供 AO-4 VPN 連動共用的 AD 物件與 VPN 群組對應快照
 */
import { AppError } from '../../errors.js';
import {
  AD_FLAG_DISABLED,
  AD_FLAG_PWD_NEVER_EXPIRES,
  AD_FLAG_PWD_NOT_REQUIRED,
  decodeAdFlags,
  isAccountLockedOut,
  type AdAttributeDiff,
  type AdChangeType,
  type AdDirectoryDomainSummary,
  type AdDirectoryStore,
  type AdGroupMemberRow,
  type AdObjectClass,
  type AdObjectRow,
  type AdSyncRunRow,
  type AdVpnGroupKind,
} from '../../infra/db/ad-directory.js';
import { AD_DIR_RESYNC_COOLDOWN_SECONDS, type AdDirectoryRedis } from '../../infra/redis/ad-directory.js';
import type { AdHeartbeatRaw, AdStatusRedis } from '../../infra/redis/ad-status.js';
import { toCsv } from '../../shared/csv.js';
import { agentState, type AgentState } from '../ad/agents.js';
import { normalizeComputerName, type SmartItCrossRefSnapshot } from '../endpoints/service.js';
import type { Snapshot as PolicySnapshot } from '../pa-policy/core.js';
import { computeAdHealthChecks, type AdHealthChecksResult } from './core/health.js';
import { enrichWithNana, type NanaPeopleLookup } from './core/nana-enrich.js';
import {
  DEFAULT_WINDOWS_BUILTIN_GROUPS,
  hasSuspectedPassword,
  isAccountExpired,
  isResignedOu,
  isUnderOu,
  maskObjectAttributeDiff,
  maskObjectDescription,
} from './core/mask.js';
import { buildMembershipGraph, buildOuTree, type MembershipGraph, type OuTreeNode } from './core/ou-tree.js';
import {
  DEFAULT_VPN_BASE_DESTINATIONS,
  DEFAULT_VPN_BASE_GROUPS,
  resolveVpnGroups,
  type ResolvedVpnGroup,
} from './core/vpn-groups.js';

/** 超過 1 小時沒有成功同步標為 stale(企劃 §7) */
export const DIRECTORY_STALE_MS = 60 * 60_000;
/** S3:目錄資料集記憶體快取 TTL(60 秒,以最近一次 ad_sync_run.finished_at 當失效 key) */
export const DIRECTORY_CACHE_TTL_MS = 60_000;
/** CSV 匯出上限(企劃 §7) */
export const AD_OBJECT_EXPORT_MAX = 10_000;
/** 分頁每頁上限(AGENT.md §8) */
export const AD_OBJECT_PAGE_MAX = 100;
/** 久未登入天數下限(企劃 §10: lastLogonTimestamp 最多 14 天誤差,門檻不小於 30 天) */
export const AD_STALE_DAYS_MIN = 30;
export const AD_STALE_DAYS_MAX = 3650;

const DAY_MS = 86_400_000;
const DOMAIN_RE = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/i;
const GUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type AdObjectFlagFilter =
  | 'enabled'
  | 'disabled'
  | 'locked'
  | 'pwd-never-expires'
  | 'pwd-not-required'
  | 'expired'
  | 'stale'
  | 'vpn-group'
  | 'desc-pwd-suspect';

export type AdObjectSort = 'name:asc' | 'name:desc' | 'sam:asc' | 'sam:desc' | 'lastLogonAt:desc' | 'lastLogonAt:asc' | 'changedAt:desc';

const VALID_CLASSES = new Set<AdObjectClass>(['user', 'group', 'computer', 'organizationalUnit']);
const VALID_FLAGS = new Set<AdObjectFlagFilter>([
  'enabled',
  'disabled',
  'locked',
  'pwd-never-expires',
  'pwd-not-required',
  'expired',
  'stale',
  'vpn-group',
  'desc-pwd-suspect',
]);
const VALID_SORTS = new Set<AdObjectSort>([
  'name:asc',
  'name:desc',
  'sam:asc',
  'sam:desc',
  'lastLogonAt:desc',
  'lastLogonAt:asc',
  'changedAt:desc',
]);

export interface AgentDirectoryHeartbeat {
  enabled: boolean;
  lastSyncAt: string | null;
  lastSyncKind: 'full' | 'incremental' | null;
  lastFullSyncAt: string | null;
  lastError: string;
  objectCount: number | null;
  pendingSegments: number | null;
  skippedObjects: number | null;
}

export interface DirectoryAgentSummary {
  computer: string;
  domain: string;
  state: AgentState;
  updatedAt: string | null;
  agentVersion: string;
  directory: AgentDirectoryHeartbeat | null;
}

export interface DirectoryDomainStatusItem extends AdDirectoryDomainSummary {
  stale: boolean;
  /** 最近一次完整快照是否觸發 20% 刪除防護警告(需人工確認更新基準) */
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

export interface DirectoryResyncResponse {
  ok: true;
  domain: string;
  queued: true;
  cooldownSec: number;
  requestedAt: string;
}

export interface DirectoryWarningAckResponse {
  ok: true;
  domain: string;
  runId: string;
  targetRunId: string;
  baselineTotalObjects: number;
  acknowledgedAt: string;
  acknowledgedBy: { emp: string };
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
  /** 姓名 / 部門來源:'nana' 由 NaNa 補(AD 空白且帳號是工號)、'ad' AD 原值、null 都沒有 */
  personSource: 'ad' | 'nana' | null;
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
  groupScope: AdObjectRow['groupScope'];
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
  /** 姓名 / 部門來源(同 AdObjectListItem.personSource) */
  personSource: 'ad' | 'nana' | null;
  ouPath: string;
  disabled: boolean;
  minDepth: number;
  viaGroupGuid?: string | null;
  viaGroupName?: string | null;
  isVpnGroup?: boolean;
  vpnGroupKind?: AdVpnGroupKind | null;
}

export interface AdObjectChangeApiItem {
  id: number;
  occurredAt: string;
  domain: string;
  objectGuid: string;
  objectClass: AdObjectClass;
  objectName: string | null;
  changeType: AdChangeType;
  relatedGuid: string | null;
  relatedName: string | null;
  relatedSam: string | null;
  changes: AdAttributeDiff | null;
  source: string;
  runId: string | null;
}

export interface AdObjectDetailResponse {
  object: AdObjectListItem & { managedBy: string | null };
  memberOf: AdObjectMemberRef[];
  members: AdObjectMemberRef[];
  vpnGroup: ResolvedVpnGroup | null;
  recentChanges: AdObjectChangeApiItem[];
}

export interface AdObjectListQuery {
  domain?: string;
  objectClass?: string;
  ouPath?: string;
  q?: string;
  flag?: string;
  staleDays?: number;
  page?: number;
  pageSize?: number;
  sort?: string;
}

export interface AdVpnGroupApiItem extends ResolvedVpnGroup {
  memberCount: number;
  userMemberCount: number;
}

export interface AdVpnDirectorySnapshot {
  synced: boolean;
  managedDomains: string[];
  policyAvailable: boolean;
  objects: AdObjectRow[];
  /** objectGuid(小寫) -> AD 使用者 */
  usersByGuid: Map<string, AdObjectRow>;
  /** M3:`${domain.toLowerCase()}|${sam.toUpperCase()}` -> AD 使用者(跨網域同名帳號不互蓋) */
  usersByDomainSam: Map<string, AdObjectRow>;
  /** M3:大寫 sam -> 所有納管網域中同名之 AD 使用者清單(無前綴時只在長度 === 1 時採用) */
  usersBySamAll: Map<string, AdObjectRow[]>;
  /** 僅收錄於納管網域中唯一出現的 sam(跨網域衝突時不收錄,避免誤配) */
  usersBySam: Map<string, AdObjectRow>;
  groupsByGuid: Map<string, AdObjectRow>;
  vpnGroups: ResolvedVpnGroup[];
  vpnGroupsByGuid: Map<string, ResolvedVpnGroup>;
  /** M3:objectGuid(小寫) -> 該 AD 使用者所屬的所有有效 VPN 群組 */
  vpnGroupsByUserGuid: Map<string, ResolvedVpnGroup[]>;
  /** 大寫 sam -> 僅限唯一網域使用者的有效 VPN 群組(向後相容) */
  vpnGroupsByUserSam: Map<string, ResolvedVpnGroup[]>;
  /** groupGuid(小寫) -> 展開後的所有有效使用者 objectGuid(小寫)清單 */
  memberGuidsByVpnGroup: Map<string, Set<string>>;
  /** groupGuid(小寫) -> 展開後的所有有效使用者大寫 sam 清單 */
  memberSamsByVpnGroup: Map<string, Set<string>>;
  graph: MembershipGraph;
  settings: {
    lockoutDurationMin: number;
    staleDays: number;
    resignedOus: readonly string[];
    highPrivVpnGroups: readonly string[];
    netbiosMap: Readonly<Record<string, string>>;
  };
}

export interface AdDirectoryServiceDeps {
  store: AdDirectoryStore | null;
  dirRedis: AdDirectoryRedis | null;
  statusRedis: AdStatusRedis | null;
  heartbeat: { staleSec: number; offlineSec: number };
  resyncCooldownSec?: number;
  lockoutDurationMin?: number;
  staleDays?: number;
  vpnOu?: string;
  resignedOus?: readonly string[];
  privilegedGroups?: readonly string[];
  highPrivVpnGroups?: readonly string[];
  netbiosMap?: Readonly<Record<string, string>>;
  vpnBaseDestinations?: readonly string[];
  vpnBaseGroups?: readonly string[];
  /** AO 驗收:AD 姓名 / 部門空白時用 NaNa 補(未設定 SmartIT 資料庫時為 null,維持 AD 原值) */
  nanaPeople?: NanaPeopleLookup | null;
  /** P2:Windows 內建 / 預設群組名稱(說明不套密碼遮罩);未設定用 DEFAULT_WINDOWS_BUILTIN_GROUPS */
  builtinGroups?: readonly string[];
  policySnapshot?: () => Promise<PolicySnapshot | null>;
  smartItCrossRef?: () => Promise<SmartItCrossRefSnapshot>;
  now?: () => number;
}

export interface AdDirectoryService {
  status(): Promise<DirectoryStatusResponse>;
  requestResync(domain?: string): Promise<DirectoryResyncResponse>;
  confirmDeletionWarning(runId: string, actor: { emp: string; name: string }): Promise<DirectoryWarningAckResponse>;
  ouTree(domain?: string): Promise<{ domains: OuTreeNode[]; totalObjects: number; checkedAt: string }>;
  listObjects(q: AdObjectListQuery): Promise<{
    items: AdObjectListItem[];
    total: number;
    page: number;
    pageSize: number;
    domains: string[];
  }>;
  exportObjectsCsv(q: Omit<AdObjectListQuery, 'page' | 'pageSize'>): Promise<{ filename: string; csv: string; count: number }>;
  getObject(guid: string): Promise<AdObjectDetailResponse>;
  getObjectChanges(guid: string, limit?: number): Promise<{ objectGuid: string; items: AdObjectChangeApiItem[] }>;
  healthChecks(q: { domain?: string; staleDays?: number }): Promise<AdHealthChecksResult>;
  listVpnGroups(domain?: string): Promise<{ items: AdVpnGroupApiItem[]; policyAvailable: boolean; checkedAt: string }>;
  updateVpnGroup(
    guid: string,
    body: { kind?: AdVpnGroupKind; isManualKind?: boolean; note?: string | null; version?: string },
    actor: { emp: string; name: string },
  ): Promise<AdVpnGroupApiItem>;
  /** 供 AO-4 VPN 模組共用的 AD 目錄與 VPN 群組快照(未同步時回 synced: false,不丟 424) */
  getVpnDirectorySnapshot(domain?: string): Promise<AdVpnDirectorySnapshot>;
}

const isObj = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
// eslint-disable-next-line no-control-regex
const cleanText = (v: unknown, max: number): string => (typeof v === 'string' ? v.replace(/[\x00-\x1f\x7f]/g, ' ').slice(0, max) : '');
const numOrNull = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const isoOrNull = (v: unknown): string | null => {
  const s = cleanText(v, 40);
  return s && Number.isFinite(Date.parse(s)) ? s : null;
};

/** 由 DC 心跳 Hash 提取白名單 directory 狀態(純函式,不暴露原始 JSON 其他欄位) */
export function extractAgentDirectorySummary(
  hb: AdHeartbeatRaw,
  opts: { now: number; staleSec: number; offlineSec: number },
): DirectoryAgentSummary {
  const f = hb.fields;
  let data: Record<string, unknown> = {};
  if (f.data) {
    try {
      const parsed = JSON.parse(f.data);
      if (isObj(parsed)) data = parsed;
    } catch {
      // 忽略損壞的心跳 JSON
    }
  }
  const updatedAt = isoOrNull(f.updatedAt);
  const ageSec = updatedAt ? Math.max(0, Math.floor((opts.now - Date.parse(updatedAt)) / 1000)) : null;

  let directory: AgentDirectoryHeartbeat | null = null;
  if (isObj(data.directory) && typeof data.directory.enabled === 'boolean') {
    const d = data.directory;
    const enabled = data.directory.enabled;
    const kind = d.lastSyncKind === 'full' || d.lastSyncKind === 'incremental' ? d.lastSyncKind : null;
    directory = {
      enabled,
      lastSyncAt: isoOrNull(d.lastSyncAt),
      lastSyncKind: kind,
      lastFullSyncAt: isoOrNull(d.lastFullSyncAt),
      lastError: cleanText(d.lastError, 300),
      objectCount: numOrNull(d.objectCount),
      pendingSegments: numOrNull(d.pendingSegments),
      skippedObjects: numOrNull(d.skippedObjects),
    };
  }

  return {
    computer: hb.computer,
    domain: cleanText(f.domain, 253).toLowerCase(),
    state: agentState(ageSec, opts.staleSec, opts.offlineSec),
    updatedAt,
    agentVersion: cleanText(f.agentVersion, 32),
    directory,
  };
}

function normalizeGuid(raw: string): string {
  const g = raw.trim().toLowerCase();
  if (!GUID_RE.test(g)) {
    throw new AppError(400, 'VALIDATION_FAILED', 'guid 必須為有效的 UUID 格式');
  }
  return g;
}

function parseStaleDays(raw: number | undefined, fallback: number): number {
  if (raw === undefined) return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < AD_STALE_DAYS_MIN || n > AD_STALE_DAYS_MAX) {
    throw new AppError(400, 'VALIDATION_FAILED', `staleDays 必須為 ${AD_STALE_DAYS_MIN}–${AD_STALE_DAYS_MAX} 的整數`);
  }
  return n;
}

function parsePage(page?: number, pageSize?: number): { page: number; pageSize: number } {
  const p = page === undefined ? 1 : Number(page);
  const ps = pageSize === undefined ? 50 : Number(pageSize);
  if (!Number.isInteger(p) || p < 1) throw new AppError(400, 'VALIDATION_FAILED', 'page 必須為大於 0 的整數');
  if (!Number.isInteger(ps) || ps < 1 || ps > AD_OBJECT_PAGE_MAX) {
    throw new AppError(400, 'VALIDATION_FAILED', `pageSize 必須介於 1–${AD_OBJECT_PAGE_MAX}`);
  }
  return { page: p, pageSize: ps };
}

export function createAdDirectoryService(deps: AdDirectoryServiceDeps): AdDirectoryService {
  const now = deps.now ?? Date.now;
  const cooldownSec = deps.resyncCooldownSec ?? AD_DIR_RESYNC_COOLDOWN_SECONDS;
  const lockoutDurationMin = deps.lockoutDurationMin ?? 30;
  const defaultStaleDays = deps.staleDays ?? 90;
  const vpnOu = deps.vpnOu ?? 'VPN Group';
  const resignedOus = deps.resignedOus ?? ['離職員工', '離職'];
  const privilegedGroups = deps.privilegedGroups ?? [
    'Domain Admins',
    'Enterprise Admins',
    'Schema Admins',
    'Administrators',
    'Account Operators',
    'Backup Operators',
    'Server Operators',
  ];
  const highPrivVpnGroups = deps.highPrivVpnGroups ?? ['VPN-*-ALL', 'VPN-*-mgmt', 'VPN-*-RDP', 'VPN-*-Special'];
  const netbiosMap = deps.netbiosMap ?? { gsmctw: 'gsmc.com.tw', wholesun: 'wholesun.com.tw' };
  const vpnBaseDestinations = deps.vpnBaseDestinations ?? DEFAULT_VPN_BASE_DESTINATIONS;
  const vpnBaseGroups = deps.vpnBaseGroups ?? DEFAULT_VPN_BASE_GROUPS;
  const builtinGroups = deps.builtinGroups ?? DEFAULT_WINDOWS_BUILTIN_GROUPS;

  // S3:60 秒記憶體快取,以最近一次 ad_sync_run.finished_at + runId 當失效 key
  interface CachedDataset {
    syncMarker: string;
    expiresAt: number;
    objects: AdObjectRow[];
    members: AdGroupMemberRow[];
    savedVpn: Awaited<ReturnType<AdDirectoryStore['listVpnGroups']>>;
  }
  const datasetCache = new Map<string, CachedDataset>();
  const invalidateDatasetCache = () => {
    datasetCache.clear();
  };

  function computeSyncMarker(dbDomains: readonly AdDirectoryDomainSummary[], domain?: string): string {
    const target = domain ? dbDomains.filter((d) => d.domain.toLowerCase() === domain) : dbDomains;
    return target
      .map(
        (d) =>
          `${d.domain.toLowerCase()}:${d.lastRun?.finishedAt ?? ''}:${d.lastRun?.runId ?? ''}:${d.lastFullRun?.finishedAt ?? ''}:${d.lastFullRun?.runId ?? ''}:${d.counts.total}`,
      )
      .sort()
      .join('|');
  }

  async function loadDirectoryDataset(
    store: AdDirectoryStore,
    domain: string | undefined,
    dbDomains: readonly AdDirectoryDomainSummary[],
    nowMs: number,
  ): Promise<{
    objects: AdObjectRow[];
    members: AdGroupMemberRow[];
    savedVpn: Awaited<ReturnType<AdDirectoryStore['listVpnGroups']>>;
  }> {
    const key = domain ?? '__all__';
    const syncMarker = computeSyncMarker(dbDomains, domain);
    const hit = datasetCache.get(key);
    if (hit && hit.syncMarker === syncMarker && nowMs < hit.expiresAt) {
      return { objects: hit.objects, members: hit.members, savedVpn: hit.savedVpn };
    }
    const [rawObjects, members, savedVpn] = await Promise.all([
      store.listAllActiveObjects(domain),
      store.listAllGroupMembers(domain),
      store.listVpnGroups(domain),
    ]);
    // AO 驗收:AD 姓名部門空白且帳號是工號時用 NaNa 補(讀不到不影響)
    const objects = await enrichWithNana(rawObjects, deps.nanaPeople);
    datasetCache.set(key, {
      syncMarker,
      expiresAt: nowMs + DIRECTORY_CACHE_TTL_MS,
      objects,
      members,
      savedVpn,
    });
    return { objects, members, savedVpn };
  }

  function needStore(): AdDirectoryStore {
    if (!deps.store) {
      throw new AppError(424, 'NETOPS_DB_UNAVAILABLE', 'NetOps 資料庫尚未啟用或無法連線');
    }
    return deps.store;
  }

  async function readPolicySafe(): Promise<PolicySnapshot | null> {
    if (!deps.policySnapshot) return null;
    try {
      return await deps.policySnapshot();
    } catch {
      return null;
    }
  }

  async function readHeartbeatsSafe(nowMs: number): Promise<DirectoryAgentSummary[]> {
    if (!deps.statusRedis) return [];
    try {
      const raw = await deps.statusRedis.heartbeats();
      return raw.map((hb) =>
        extractAgentDirectorySummary(hb, {
          now: nowMs,
          staleSec: deps.heartbeat.staleSec,
          offlineSec: deps.heartbeat.offlineSec,
        }),
      );
    } catch {
      return [];
    }
  }

  async function ensureSyncedDomains(store: AdDirectoryStore): Promise<AdDirectoryDomainSummary[]> {
    const dbDomains = await store.listDomainStatuses();
    const hasSynced = dbDomains.some(
      (d) =>
        d.counts.total > 0 ||
        d.lastFullRun !== null ||
        d.lastRun?.status === 'ok' ||
        d.lastRun?.status === 'warning',
    );
    if (!hasSynced) {
      throw new AppError(424, 'NETOPS_AD_DIRECTORY_NOT_SYNCED', '尚無任何 AD 目錄同步快照');
    }
    return dbDomains;
  }

  function toListItem(
    o: AdObjectRow,
    nowMs: number,
    memberCountByGroup: ReadonlyMap<string, number>,
    vpnMap: ReadonlyMap<string, ResolvedVpnGroup>,
  ): AdObjectListItem {
    const flags = decodeAdFlags(o.flags);
    const guid = o.objectGuid.toLowerCase();
    const masked = maskObjectDescription(o, builtinGroups);
    const vpn = vpnMap.get(guid) ?? null;
    return {
      objectGuid: o.objectGuid,
      domain: o.domain,
      objectClass: o.objectClass,
      dn: o.dn,
      ouPath: o.ouPath,
      name: o.name,
      sam: o.sam,
      upn: o.upn,
      displayName: o.displayName,
      department: o.department,
      personSource: o.personSource ?? null,
      title: o.title,
      mail: o.mail,
      description: masked.text,
      descriptionMasked: masked.masked,
      disabled: flags.disabled,
      passwordNeverExpires: flags.passwordNeverExpires,
      passwordNotRequired: flags.passwordNotRequired,
      lockedOut: o.objectClass === 'user' ? isAccountLockedOut(o.lockoutKnown, o.lockoutAt, lockoutDurationMin, new Date(nowMs)) : null,
      lockoutAt: o.lockoutAt,
      expired: o.objectClass === 'user' ? isAccountExpired(o.accountExpiresAt, nowMs) : false,
      resignedOu: o.objectClass === 'user' ? isResignedOu(o.ouPath, resignedOus) : false,
      accountExpiresAt: o.accountExpiresAt,
      lastLogonAt: o.lastLogonAt,
      pwdLastSetAt: o.pwdLastSetAt,
      groupScope: o.groupScope,
      groupSecurity: o.groupSecurity,
      memberCount: o.objectClass === 'group' ? (memberCountByGroup.get(guid) ?? 0) : null,
      isVpnGroup: vpn !== null,
      vpnGroupKind: vpn?.kind ?? null,
      dnsHostName: o.dnsHostName,
      os: o.os,
      osVersion: o.osVersion,
      hasGpLink: o.hasGpLink,
      createdAt: o.createdAt,
      changedAt: o.changedAt,
      deletedAt: o.deletedAt,
      syncedAt: o.syncedAt,
    };
  }

  async function loadFilteredObjects(q: Omit<AdObjectListQuery, 'page' | 'pageSize'>): Promise<{
    items: AdObjectListItem[];
    domains: string[];
  }> {
    const store = needStore();
    const dbDomains = await ensureSyncedDomains(store);
    const domains = dbDomains.map((d) => d.domain);

    const domain = q.domain?.trim().toLowerCase() || undefined;
    if (domain && !DOMAIN_RE.test(domain)) {
      throw new AppError(400, 'VALIDATION_FAILED', 'domain 格式錯誤');
    }
    const objClass = q.objectClass?.trim() || undefined;
    if (objClass && !VALID_CLASSES.has(objClass as AdObjectClass)) {
      throw new AppError(400, 'VALIDATION_FAILED', `不支援的 objectClass:${objClass}`);
    }
    const flag = q.flag?.trim() || undefined;
    if (flag && !VALID_FLAGS.has(flag as AdObjectFlagFilter)) {
      throw new AppError(400, 'VALIDATION_FAILED', `不支援的 flag:${flag}`);
    }
    const sort = (q.sort?.trim() || 'name:asc') as AdObjectSort;
    if (!VALID_SORTS.has(sort)) {
      throw new AppError(400, 'VALIDATION_FAILED', `不支援的 sort:${sort}`);
    }
    const staleDays = parseStaleDays(q.staleDays, defaultStaleDays);

    const nowMs = now();
    const [{ objects, members, savedVpn }, policySnap] = await Promise.all([
      loadDirectoryDataset(store, domain, dbDomains, nowMs),
      readPolicySafe(),
    ]);

    const activeGuids = new Set(objects.map((o) => o.objectGuid.toLowerCase()));
    const memberCountByGroup = new Map<string, number>();
    for (const m of members) {
      const gg = m.groupGuid.toLowerCase();
      const mg = m.memberGuid.toLowerCase();
      if (!activeGuids.has(gg) || !activeGuids.has(mg)) continue;
      memberCountByGroup.set(gg, (memberCountByGroup.get(gg) ?? 0) + 1);
    }

    const vpnResolved = resolveVpnGroups({
      objects,
      savedVpnGroups: savedVpn,
      policySnap,
      vpnOu,
      netbiosMap,
      baseDestinations: vpnBaseDestinations,
      baseGroups: vpnBaseGroups,
      builtinGroups,
    });
    const vpnMap = new Map(vpnResolved.map((v) => [v.groupGuid, v]));

    const ouFilter = q.ouPath?.trim() ?? '';
    const kw = q.q?.trim().toLowerCase() ?? '';
    const staleCutoffMs = nowMs - staleDays * DAY_MS;

    const filtered: AdObjectListItem[] = [];
    for (const o of objects) {
      if (objClass && o.objectClass !== objClass) continue;
      if (ouFilter && !isUnderOu(o.ouPath, ouFilter)) continue;

      const item = toListItem(o, nowMs, memberCountByGroup, vpnMap);

      if (flag) {
        if (flag === 'enabled' && item.disabled) continue;
        if (flag === 'disabled' && !item.disabled) continue;
        if (flag === 'locked' && item.lockedOut !== true) continue;
        if (flag === 'pwd-never-expires' && !item.passwordNeverExpires) continue;
        if (flag === 'pwd-not-required' && !item.passwordNotRequired) continue;
        if (flag === 'expired' && !item.expired) continue;
        if (flag === 'vpn-group' && !item.isVpnGroup) continue;
        if (flag === 'desc-pwd-suspect' && !item.descriptionMasked) continue;
        if (flag === 'stale') {
          if (item.disabled) continue;
          const logonMs = o.lastLogonAt ? Date.parse(o.lastLogonAt) : NaN;
          const createdMs = o.createdAt ? Date.parse(o.createdAt) : NaN;
          const isStale = Number.isFinite(logonMs)
            ? logonMs < staleCutoffMs
            : !Number.isFinite(createdMs) || createdMs < staleCutoffMs;
          if (!isStale) continue;
        }
      }

      if (kw) {
        // 說明欄已遮罩時不用原始密碼明文比對關鍵字(防止以搜尋暴力探測密碼!)
        const searchableDesc = item.descriptionMasked ? '' : (item.description ?? '');
        const fields = [
          item.sam ?? '',
          item.name ?? '',
          item.displayName ?? '',
          item.department ?? '',
          item.title ?? '',
          item.mail ?? '',
          item.dnsHostName ?? '',
          item.dn,
          searchableDesc,
        ];
        if (!fields.some((f) => f.toLowerCase().includes(kw))) continue;
      }

      filtered.push(item);
    }

    const cmpStr = (a: string | null, b: string | null) => (a ?? '').localeCompare(b ?? '', 'zh-Hant', { sensitivity: 'base' });
    const cmpTime = (a: string | null, b: string | null, dir: 1 | -1) => {
      const ma = a ? Date.parse(a) : NaN;
      const mb = b ? Date.parse(b) : NaN;
      const va = Number.isFinite(ma);
      const vb = Number.isFinite(mb);
      if (!va && !vb) return 0;
      if (!va) return 1;
      if (!vb) return -1;
      return (ma - mb) * dir;
    };

    filtered.sort((a, b) => {
      switch (sort) {
        case 'name:desc':
          return cmpStr(b.name ?? b.sam, a.name ?? a.sam);
        case 'sam:asc':
          return cmpStr(a.sam ?? a.name, b.sam ?? b.name);
        case 'sam:desc':
          return cmpStr(b.sam ?? b.name, a.sam ?? a.name);
        case 'lastLogonAt:desc':
          return cmpTime(a.lastLogonAt, b.lastLogonAt, -1) || cmpStr(a.sam ?? a.name, b.sam ?? b.name);
        case 'lastLogonAt:asc':
          return cmpTime(a.lastLogonAt, b.lastLogonAt, 1) || cmpStr(a.sam ?? a.name, b.sam ?? b.name);
        case 'changedAt:desc':
          return cmpTime(a.changedAt, b.changedAt, -1) || cmpStr(a.name ?? a.sam, b.name ?? b.sam);
        case 'name:asc':
        default:
          return cmpStr(a.name ?? a.sam, b.name ?? b.sam);
      }
    });

    return { items: filtered, domains };
  }

  return {
    async status() {
      const store = needStore();
      const nowMs = now();
      const [dbDomains, recentRuns, agents] = await Promise.all([
        store.listDomainStatuses(),
        store.listRecentSyncRuns(undefined, 20),
        readHeartbeatsSafe(nowMs),
      ]);

      const hasSyncedSnapshot = dbDomains.some(
        (d) =>
          d.counts.total > 0 ||
          d.lastFullRun !== null ||
          d.lastRun?.status === 'ok' ||
          d.lastRun?.status === 'warning',
      );
      if (!hasSyncedSnapshot) {
        throw new AppError(
          424,
          'NETOPS_AD_DIRECTORY_NOT_SYNCED',
          '尚無任何 AD 目錄同步快照',
          recentRuns.length > 0 ? { recentRuns } : undefined,
        );
      }

      const agentsByDomain = new Map<string, DirectoryAgentSummary[]>();
      for (const a of agents) {
        if (!a.domain) continue;
        const list = agentsByDomain.get(a.domain) ?? [];
        list.push(a);
        agentsByDomain.set(a.domain, list);
      }

      const domains: DirectoryDomainStatusItem[] = await Promise.all(
        dbDomains.map(async (d) => {
          let resyncPending = false;
          let resyncCooldownSec = 0;
          if (deps.dirRedis) {
            try {
              const st = await deps.dirRedis.getResyncState(d.domain);
              resyncPending = st.pending;
              resyncCooldownSec = st.cooldownRemainingSec;
            } catch {
              // Redis 暫時異常不影響資料庫狀態查詢
            }
          }
          const lastMs = d.lastRun ? Date.parse(d.lastRun.finishedAt) : NaN;
          const stale =
            !d.lastRun ||
            !Number.isFinite(lastMs) ||
            nowMs - lastMs > DIRECTORY_STALE_MS ||
            d.lastRun.status === 'failed' ||
            d.lastRun.status === 'discarded';
          const deleteWarningPending = d.lastFullRun?.status === 'warning';
          return {
            ...d,
            stale,
            deleteWarningPending,
            resyncPending,
            resyncCooldownSec,
            agents: agentsByDomain.get(d.domain) ?? [],
          };
        }),
      );

      return {
        domains,
        recentRuns,
        checkedAt: new Date(nowMs).toISOString(),
      };
    },

    async requestResync(rawDomain) {
      if (!deps.dirRedis) {
        throw new AppError(424, 'NETOPS_REDIS_UNAVAILABLE', 'netops-redis 暫時無法使用');
      }
      const nowMs = now();
      // 收集已知已納管網域(DB 已同步網域 ∪ Agent 心跳回報網域)
      const knownDomains = new Set<string>();
      const autoCandidates = new Set<string>();
      if (deps.store) {
        try {
          const list = await deps.store.listDomainStatuses();
          for (const d of list) {
            const dom = d.domain.toLowerCase();
            knownDomains.add(dom);
            autoCandidates.add(dom);
          }
        } catch {
          // DB 不可用時改由心跳推導
        }
      }
      const agents = await readHeartbeatsSafe(nowMs);
      for (const a of agents) {
        if (!a.domain) continue;
        const dom = a.domain.toLowerCase();
        knownDomains.add(dom);
        if (autoCandidates.size === 0 && a.directory?.enabled) {
          autoCandidates.add(dom);
        }
      }

      let domain = rawDomain?.trim().toLowerCase() ?? '';
      if (domain) {
        if (!DOMAIN_RE.test(domain)) {
          throw new AppError(400, 'VALIDATION_FAILED', 'domain 格式錯誤', [{ field: 'domain', message: '請輸入合法的 AD 網域 DNS 名稱' }]);
        }
        // N9: 明確指定 domain 時必須是已同步或有 Agent 心跳的網域,避免寫出不會被消費的孤兒 Redis key
        if (!knownDomains.has(domain)) {
          throw new AppError(400, 'VALIDATION_FAILED', `未知或未納管的 AD 網域:${domain}`, [
            { field: 'domain', message: '請指定已同步或已有 Agent 回報的 AD 網域' },
          ]);
        }
      } else {
        const candidates = autoCandidates;
        if (candidates.size === 0) {
          throw new AppError(424, 'NETOPS_AD_DIRECTORY_NOT_SYNCED', '尚無已納管的 AD 目錄網域,請指定 domain 或確認 Agent 已啟用目錄同步');
        }
        if (candidates.size > 1) {
          throw new AppError(400, 'VALIDATION_FAILED', '有多個已納管的 AD 網域,請明確指定 domain', [
            { field: 'domain', message: `請選擇其一:${[...candidates].sort().join(', ')}` },
          ]);
        }
        domain = [...candidates][0]!;
      }

      let res;
      try {
        res = await deps.dirRedis.requestResync(domain, cooldownSec);
      } catch (err) {
        throw Object.assign(new AppError(424, 'NETOPS_REDIS_UNAVAILABLE', 'netops-redis 暫時無法使用'), { cause: err });
      }
      if (!res.accepted) {
        throw new AppError(
          429,
          'NETOPS_AD_RESYNC_COOLDOWN',
          `網域 ${domain} 立即同步冷卻中,請於 ${res.retryAfterSec} 秒後再試`,
          { retryAfter: res.retryAfterSec },
        );
      }

      return {
        ok: true,
        domain,
        queued: true,
        cooldownSec,
        requestedAt: new Date(nowMs).toISOString(),
      };
    },

    async confirmDeletionWarning(rawRunId, actor) {
      const store = needStore();
      const targetRunId = rawRunId.trim();
      if (!targetRunId || targetRunId.length > 80) {
        throw new AppError(400, 'VALIDATION_FAILED', 'runId 格式錯誤');
      }
      const confirmRunId = `confirm-${targetRunId}`.slice(0, 80);
      const res = await store.confirmDeletionWarning({
        targetRunId,
        confirmRunId,
        actorEmp: actor.emp,
        now: new Date(now()),
      });
      if (!res.ok) {
        if (res.reason === 'not-found') {
          throw new AppError(404, 'NETOPS_AD_OBJECT_NOT_FOUND', `找不到同步批次:${targetRunId}`);
        }
        if (res.reason === 'already-confirmed') {
          throw new AppError(409, 'NETOPS_AD_NO_PENDING_WARNING', `同步批次 ${targetRunId} 已確認過刪除警告`);
        }
        throw new AppError(
          409,
          'NETOPS_AD_NO_PENDING_WARNING',
          `同步批次 ${targetRunId} 不是該網域最新待確認的完整快照刪除警告`,
        );
      }
      invalidateDatasetCache();
      return {
        ok: true,
        domain: res.domain,
        runId: res.runId,
        targetRunId: res.targetRunId,
        baselineTotalObjects: res.baselineTotalObjects,
        acknowledgedAt: res.acknowledgedAt,
        acknowledgedBy: { emp: actor.emp },
      };
    },

    async ouTree(rawDomain) {
      const store = needStore();
      const dbDomains = await ensureSyncedDomains(store);
      const domain = rawDomain?.trim().toLowerCase() || undefined;
      if (domain && !DOMAIN_RE.test(domain)) {
        throw new AppError(400, 'VALIDATION_FAILED', 'domain 格式錯誤');
      }
      const nowMs = now();
      const { objects } = await loadDirectoryDataset(store, domain, dbDomains, nowMs);
      const tree = buildOuTree(objects);
      return {
        domains: tree,
        totalObjects: objects.length,
        checkedAt: new Date(nowMs).toISOString(),
      };
    },

    async listObjects(q) {
      const { page, pageSize } = parsePage(q.page, q.pageSize);
      const { items, domains } = await loadFilteredObjects(q);
      const start = (page - 1) * pageSize;
      return {
        items: items.slice(start, start + pageSize),
        total: items.length,
        page,
        pageSize,
        domains,
      };
    },

    async exportObjectsCsv(q) {
      const { items } = await loadFilteredObjects(q);
      if (items.length > AD_OBJECT_EXPORT_MAX) {
        throw new AppError(
          422,
          'NETOPS_AD_EXPORT_TOO_LARGE',
          `匯出筆數(${items.length})超過上限 ${AD_OBJECT_EXPORT_MAX.toLocaleString()} 筆,請縮小篩選範圍`,
          { maxRows: AD_OBJECT_EXPORT_MAX, count: items.length },
        );
      }
      const header = [
        '網域',
        '類別',
        '帳號(sAM)',
        '名稱',
        '姓名(displayName)',
        '部門',
        '職稱',
        'OU 路徑',
        '狀態',
        '鎖定',
        '密碼永不過期',
        '不需密碼',
        '最後登入(約)',
        '密碼最後設定',
        '作業系統',
        '成員數',
        'VPN 群組',
        '說明',
        'DN',
      ];
      const rows = items.map((it) => [
        it.domain,
        it.objectClass,
        it.sam ?? '',
        it.name ?? '',
        it.displayName ?? '',
        it.department ?? '',
        it.title ?? '',
        it.ouPath,
        it.disabled ? '停用' : it.expired ? '已到期' : '啟用',
        it.lockedOut === true ? '已鎖定' : it.lockedOut === false ? '正常' : it.objectClass === 'user' ? '不明' : '',
        it.passwordNeverExpires ? '是' : '',
        it.passwordNotRequired ? '是' : '',
        it.lastLogonAt ?? '',
        it.pwdLastSetAt ?? '',
        it.os ?? '',
        it.memberCount ?? '',
        it.isVpnGroup ? (it.vpnGroupKind === 'base' ? '基本權限' : '存取目標') : '',
        // Q17: item.description 已過 maskDescription,絕不匯出疑似密碼明文
        it.description ?? '',
        it.dn,
      ]);
      const dayTag = new Date(now() + 8 * 3_600_000).toISOString().slice(0, 10).replace(/-/g, '');
      return {
        filename: `ad-objects-${dayTag}.csv`,
        csv: toCsv(header, rows),
        count: items.length,
      };
    },

    async getObject(rawGuid) {
      const store = needStore();
      const guid = normalizeGuid(rawGuid);
      const obj = await store.getObjectByGuid(guid);
      if (!obj) {
        throw new AppError(404, 'NETOPS_AD_OBJECT_NOT_FOUND', '找不到此 AD 網域物件');
      }

      const nowMs = now();
      const [memberOfEdges, effectiveMemberEdges, rawChanges, savedVpn, rawDomainObjs, policySnap] = await Promise.all([
        store.listMemberOfGroups(guid),
        obj.objectClass === 'group' ? store.listEffectiveGroupMembers(guid) : Promise.resolve([]),
        store.listObjectChanges(guid, 50),
        store.listVpnGroups(obj.domain),
        store.listActiveObjectsByDomain(obj.domain),
        readPolicySafe(),
      ]);
      // AO 驗收:姓名部門以 NaNa 補(明細本身與成員清單)
      const allDomainObjs = await enrichWithNana(rawDomainObjs, deps.nanaPeople);

      const vpnResolved = resolveVpnGroups({
        objects: allDomainObjs,
        savedVpnGroups: savedVpn,
        policySnap,
        vpnOu,
        netbiosMap,
        baseDestinations: vpnBaseDestinations,
        baseGroups: vpnBaseGroups,
        builtinGroups,
      });
      const vpnMap = new Map(vpnResolved.map((v) => [v.groupGuid, v]));

      // 補查關聯物件(memberOf、members、changes)
      const neededGuids = new Set<string>();
      for (const e of memberOfEdges) {
        neededGuids.add(e.groupGuid);
        if (e.viaGroupGuid) neededGuids.add(e.viaGroupGuid);
      }
      for (const e of effectiveMemberEdges) neededGuids.add(e.memberGuid);
      for (const c of rawChanges) {
        neededGuids.add(c.objectGuid);
        if (c.relatedGuid) neededGuids.add(c.relatedGuid);
      }

      const refMap = new Map(allDomainObjs.map((o) => [o.objectGuid.toLowerCase(), o]));
      const missingGuids = [...neededGuids].filter((g) => !refMap.has(g.toLowerCase()));
      if (missingGuids.length) {
        const extra = await enrichWithNana(await store.listObjectsByGuids(missingGuids), deps.nanaPeople);
        for (const o of extra) refMap.set(o.objectGuid.toLowerCase(), o);
      }

      const memberCountMap = new Map<string, number>();
      if (obj.objectClass === 'group') {
        memberCountMap.set(guid, effectiveMemberEdges.length);
      }
      const baseItem = toListItem(refMap.get(guid) ?? obj, nowMs, memberCountMap, vpnMap);

      const memberOf: AdObjectMemberRef[] = memberOfEdges.map((e) => {
        const gObj = refMap.get(e.groupGuid.toLowerCase());
        const viaObj = e.viaGroupGuid ? refMap.get(e.viaGroupGuid.toLowerCase()) : undefined;
        const vpn = vpnMap.get(e.groupGuid.toLowerCase());
        return {
          objectGuid: e.groupGuid,
          domain: gObj?.domain ?? obj.domain,
          objectClass: gObj?.objectClass ?? 'group',
          sam: gObj?.sam ?? null,
          name: gObj?.name ?? gObj?.sam ?? e.groupGuid,
          displayName: gObj?.displayName ?? null,
          department: gObj?.department ?? null,
          personSource: gObj?.personSource ?? null,
          ouPath: gObj?.ouPath ?? '',
          disabled: gObj ? (gObj.flags & AD_FLAG_DISABLED) !== 0 : false,
          minDepth: e.minDepth,
          viaGroupGuid: e.viaGroupGuid,
          viaGroupName: viaObj ? (viaObj.name ?? viaObj.sam ?? viaObj.objectGuid) : null,
          isVpnGroup: Boolean(vpn),
          vpnGroupKind: vpn?.kind ?? null,
        };
      });

      const members: AdObjectMemberRef[] = effectiveMemberEdges.map((e) => {
        const mObj = refMap.get(e.memberGuid.toLowerCase());
        return {
          objectGuid: e.memberGuid,
          domain: mObj?.domain ?? obj.domain,
          objectClass: mObj?.objectClass ?? 'user',
          sam: mObj?.sam ?? null,
          name: mObj?.name ?? mObj?.sam ?? e.memberGuid,
          displayName: mObj?.displayName ?? null,
          department: mObj?.department ?? null,
          personSource: mObj?.personSource ?? null,
          ouPath: mObj?.ouPath ?? '',
          disabled: mObj ? (mObj.flags & AD_FLAG_DISABLED) !== 0 : false,
          minDepth: e.minDepth,
        };
      });

      const recentChanges: AdObjectChangeApiItem[] = rawChanges.map((c) => {
        const oRef = refMap.get(c.objectGuid.toLowerCase());
        const rRef = c.relatedGuid ? refMap.get(c.relatedGuid.toLowerCase()) : undefined;
        return {
          id: c.id,
          occurredAt: c.occurredAt,
          domain: c.domain,
          objectGuid: c.objectGuid,
          objectClass: c.objectClass,
          objectName: oRef?.displayName ?? oRef?.name ?? oRef?.sam ?? null,
          changeType: c.changeType,
          relatedGuid: c.relatedGuid,
          relatedName: rRef?.displayName ?? rRef?.name ?? rRef?.sam ?? null,
          relatedSam: rRef?.sam ?? null,
          changes: maskObjectAttributeDiff(c.changes, oRef, builtinGroups),
          source: c.source,
          runId: c.runId,
        };
      });

      return {
        object: { ...baseItem, managedBy: obj.managedBy },
        memberOf,
        members,
        vpnGroup: vpnMap.get(guid) ?? null,
        recentChanges,
      };
    },

    async getObjectChanges(rawGuid, limit = 100) {
      const store = needStore();
      const guid = normalizeGuid(rawGuid);
      const obj = await store.getObjectByGuid(guid);
      if (!obj) {
        throw new AppError(404, 'NETOPS_AD_OBJECT_NOT_FOUND', '找不到此 AD 網域物件');
      }
      const safeLimit = Math.min(500, Math.max(1, Math.trunc(limit)));
      const rows = await store.listObjectChanges(guid, safeLimit);
      const refGuids = new Set<string>();
      for (const r of rows) {
        refGuids.add(r.objectGuid);
        if (r.relatedGuid) refGuids.add(r.relatedGuid);
      }
      const refs = refGuids.size ? await store.listObjectsByGuids([...refGuids]) : [];
      const refMap = new Map(refs.map((o) => [o.objectGuid.toLowerCase(), o]));
      return {
        objectGuid: guid,
        items: rows.map((c) => {
          const oRef = refMap.get(c.objectGuid.toLowerCase());
          const rRef = c.relatedGuid ? refMap.get(c.relatedGuid.toLowerCase()) : undefined;
          return {
            id: c.id,
            occurredAt: c.occurredAt,
            domain: c.domain,
            objectGuid: c.objectGuid,
            objectClass: c.objectClass,
            objectName: oRef?.displayName ?? oRef?.name ?? oRef?.sam ?? null,
            changeType: c.changeType,
            relatedGuid: c.relatedGuid,
            relatedName: rRef?.displayName ?? rRef?.name ?? rRef?.sam ?? null,
            relatedSam: rRef?.sam ?? null,
            changes: maskObjectAttributeDiff(c.changes, oRef, builtinGroups),
            source: c.source,
            runId: c.runId,
          };
        }),
      };
    },

    async healthChecks(q) {
      const store = needStore();
      const dbDomains = await ensureSyncedDomains(store);
      const domain = q.domain?.trim().toLowerCase() || undefined;
      if (domain && !DOMAIN_RE.test(domain)) {
        throw new AppError(400, 'VALIDATION_FAILED', 'domain 格式錯誤');
      }
      const staleDays = parseStaleDays(q.staleDays, defaultStaleDays);
      const nowMs = now();
      const since30d = new Date(nowMs - 30 * DAY_MS);

      const [{ objects, members, savedVpn }, recentGroupChanges, policySnap, smartIt, heartbeats] = await Promise.all([
        loadDirectoryDataset(store, domain, dbDomains, nowMs),
        store.listRecentGroupChanges({ domain, since: since30d, limit: 200 }),
        readPolicySafe(),
        deps.smartItCrossRef
          ? deps.smartItCrossRef().catch(
              (): SmartItCrossRefSnapshot => ({
                available: false,
                reason: 'unavailable',
                notice: 'SmartIT 無法連線，僅 SmartIT 相關健康檢查項目暫時無法顯示',
                generatedAt: null,
                byName: new Map(),
                endpoints: [],
              }),
            )
          : Promise.resolve<SmartItCrossRefSnapshot>({
              available: false,
              reason: 'disabled',
              notice: '尚未設定 SmartIT 資料庫連線，無法執行 SmartIT 交叉比對',
              generatedAt: null,
              byName: new Map(),
              endpoints: [],
            }),
        deps.statusRedis ? deps.statusRedis.heartbeats().catch(() => ({} as Record<string, AdHeartbeatRaw>)) : Promise.resolve({} as Record<string, AdHeartbeatRaw>),
      ]);

      // 彙整已知 DC 主機名稱(同步紀錄與 Agent 心跳),確保 S2 排除 DC
      const knownDcHosts = new Set<string>();
      for (const d of dbDomains) {
        const c1 = normalizeComputerName(d.lastRun?.computer);
        if (c1) knownDcHosts.add(c1);
        const c2 = normalizeComputerName(d.lastFullRun?.computer);
        if (c2) knownDcHosts.add(c2);
      }
      for (const [comp, hb] of Object.entries(heartbeats)) {
        const c1 = normalizeComputerName(comp);
        if (c1) knownDcHosts.add(c1);
        const c2 = normalizeComputerName(hb?.computer);
        if (c2) knownDcHosts.add(c2);
      }

      const vpnGroups = resolveVpnGroups({
        objects,
        savedVpnGroups: savedVpn,
        policySnap,
        vpnOu,
        netbiosMap,
        baseDestinations: vpnBaseDestinations,
        baseGroups: vpnBaseGroups,
        builtinGroups,
      });
      const vpnGroupGuids = new Set(vpnGroups.map((v) => v.groupGuid));

      return computeAdHealthChecks({
        objects,
        members,
        recentGroupChanges,
        vpnGroupGuids,
        privilegedGroups,
        resignedOus,
        staleDays,
        lockoutDurationMin,
        nowMs,
        smartIt,
        knownDcHosts,
        netbiosMap,
        builtinGroups,
      });
    },

    async listVpnGroups(rawDomain) {
      const store = needStore();
      const dbDomains = await ensureSyncedDomains(store);
      const domain = rawDomain?.trim().toLowerCase() || undefined;
      if (domain && !DOMAIN_RE.test(domain)) {
        throw new AppError(400, 'VALIDATION_FAILED', 'domain 格式錯誤');
      }
      const nowMs = now();
      const [{ objects, members, savedVpn }, policySnap] = await Promise.all([
        loadDirectoryDataset(store, domain, dbDomains, nowMs),
        readPolicySafe(),
      ]);
      const byGuid = new Map(objects.map((o) => [o.objectGuid.toLowerCase(), o]));
      const graph = buildMembershipGraph(members, new Set(byGuid.keys()));
      const resolved = resolveVpnGroups({
        objects,
        savedVpnGroups: savedVpn,
        policySnap,
        vpnOu,
        netbiosMap,
        baseDestinations: vpnBaseDestinations,
        baseGroups: vpnBaseGroups,
        builtinGroups,
      });

      const items: AdVpnGroupApiItem[] = resolved.map((g) => {
        const eff = graph.effectiveMembers(g.groupGuid);
        let userCount = 0;
        for (const mGuid of eff.keys()) {
          if (byGuid.get(mGuid)?.objectClass === 'user') userCount++;
        }
        return {
          ...g,
          memberCount: eff.size,
          userMemberCount: userCount,
        };
      });

      return {
        items,
        policyAvailable: policySnap !== null,
        checkedAt: new Date(now()).toISOString(),
      };
    },

    async updateVpnGroup(rawGuid, body, actor) {
      const store = needStore();
      const guid = normalizeGuid(rawGuid);
      const obj = await store.getObjectByGuid(guid);
      if (!obj || obj.deletedAt !== null || obj.objectClass !== 'group') {
        throw new AppError(404, 'NETOPS_AD_OBJECT_NOT_FOUND', '找不到此 AD 群組物件');
      }

      if (body.kind !== undefined && body.kind !== 'base' && body.kind !== 'access') {
        throw new AppError(400, 'VALIDATION_FAILED', 'kind 必須為 base 或 access');
      }
      if (body.note !== undefined && body.note !== null && body.note.length > 1000) {
        throw new AppError(400, 'VALIDATION_FAILED', 'note 最長 1000 字');
      }

      const [existing, allDomainObjs, members, savedVpn, policySnap] = await Promise.all([
        store.getVpnGroup(guid),
        store.listActiveObjectsByDomain(obj.domain),
        store.listAllGroupMembersByDomain(obj.domain),
        store.listVpnGroups(obj.domain),
        readPolicySafe(),
      ]);

      const resolvedAll = resolveVpnGroups({
        objects: allDomainObjs,
        savedVpnGroups: savedVpn,
        policySnap,
        vpnOu,
        netbiosMap,
        baseDestinations: vpnBaseDestinations,
        baseGroups: vpnBaseGroups,
        builtinGroups,
      });
      const current = resolvedAll.find((v) => v.groupGuid === guid);

      const nextIsManual = body.isManualKind !== undefined ? body.isManualKind : body.kind !== undefined ? true : Boolean(existing?.isManualKind);
      const nextKind: AdVpnGroupKind = nextIsManual
        ? (body.kind ?? existing?.kind ?? current?.kind ?? 'access')
        : (current?.kind ?? body.kind ?? 'access');
      const nextNote = body.note !== undefined ? (body.note?.trim() || null) : (existing?.note ?? null);
      const paRuleNames = current?.paRuleNames ?? existing?.paRules ?? [];
      const descMatchesPolicy = current?.descMatchesPolicy ?? existing?.descMatchesPolicy ?? null;

      // 既有紀錄時若前端帶入 version 則啟用樂觀鎖
      const saved = await store.upsertVpnGroup({
        groupGuid: guid,
        kind: nextKind,
        paRules: paRuleNames,
        descMatchesPolicy,
        note: nextNote,
        isManualKind: nextIsManual,
        updatedAt: new Date(now()),
        updatedByEmp: actor.emp,
        updatedByName: actor.name,
        expectedVersion: existing ? body.version : undefined,
      });
      invalidateDatasetCache();

      const byGuid = new Map(allDomainObjs.map((o) => [o.objectGuid.toLowerCase(), o]));
      const graph = buildMembershipGraph(members, new Set(byGuid.keys()));
      const eff = graph.effectiveMembers(guid);
      let userCount = 0;
      for (const mGuid of eff.keys()) {
        if (byGuid.get(mGuid)?.objectClass === 'user') userCount++;
      }
      const masked = maskObjectDescription(obj, builtinGroups);

      return {
        groupGuid: guid,
        domain: obj.domain,
        name: obj.name ?? obj.sam ?? guid,
        sam: (obj.sam ?? obj.name ?? '').toUpperCase(),
        dn: obj.dn,
        ouPath: obj.ouPath,
        description: masked.text,
        descriptionMasked: masked.masked,
        kind: saved.kind,
        isManualKind: saved.isManualKind,
        paRules: current?.paRules ?? [],
        paRuleNames: saved.paRules,
        targetSummary: current?.targetSummary ?? '',
        descMatchesPolicy: saved.descMatchesPolicy,
        note: saved.note,
        updatedAt: saved.updatedAt,
        updatedByEmp: saved.updatedByEmp,
        updatedByName: saved.updatedByName,
        version: saved.version,
        memberCount: eff.size,
        userMemberCount: userCount,
      };
    },

    async getVpnDirectorySnapshot(rawDomain) {
      const empty: AdVpnDirectorySnapshot = {
        synced: false,
        managedDomains: [],
        policyAvailable: false,
        objects: [],
        usersByGuid: new Map(),
        usersByDomainSam: new Map(),
        usersBySamAll: new Map(),
        usersBySam: new Map(),
        groupsByGuid: new Map(),
        vpnGroups: [],
        vpnGroupsByGuid: new Map(),
        vpnGroupsByUserGuid: new Map(),
        vpnGroupsByUserSam: new Map(),
        memberGuidsByVpnGroup: new Map(),
        memberSamsByVpnGroup: new Map(),
        graph: buildMembershipGraph([]),
        settings: { lockoutDurationMin, staleDays: defaultStaleDays, resignedOus, highPrivVpnGroups, netbiosMap },
      };
      if (!deps.store) return empty;
      const domain = rawDomain?.trim().toLowerCase() || undefined;
      const dbDomains = await deps.store.listDomainStatuses();
      const managedDomains = dbDomains
        .filter(
          (d) =>
            d.counts.total > 0 ||
            d.lastFullRun !== null ||
            d.lastRun?.status === 'ok' ||
            d.lastRun?.status === 'warning',
        )
        .map((d) => d.domain.toLowerCase());
      if (managedDomains.length === 0) return empty;

      const nowMs = now();
      const [{ objects, members, savedVpn }, policySnap] = await Promise.all([
        loadDirectoryDataset(deps.store, domain, dbDomains, nowMs),
        readPolicySafe(),
      ]);

      const byGuid = new Map(objects.map((o) => [o.objectGuid.toLowerCase(), o]));
      const usersByGuid = new Map<string, AdObjectRow>();
      const usersByDomainSam = new Map<string, AdObjectRow>();
      const usersBySamAll = new Map<string, AdObjectRow[]>();
      const groupsByGuid = new Map<string, AdObjectRow>();
      for (const o of objects) {
        const gKey = o.objectGuid.toLowerCase();
        if (o.objectClass === 'user' && o.sam) {
          const sam = o.sam.toUpperCase();
          usersByGuid.set(gKey, o);
          usersByDomainSam.set(`${o.domain.toLowerCase()}|${sam}`, o);
          const list = usersBySamAll.get(sam) ?? [];
          list.push(o);
          usersBySamAll.set(sam, list);
        } else if (o.objectClass === 'group') {
          groupsByGuid.set(gKey, o);
        }
      }
      // M3:usersBySam 僅收錄於納管網域中唯一出現的帳號,不同網域同名帳號不互蓋
      const usersBySam = new Map<string, AdObjectRow>();
      for (const [sam, list] of usersBySamAll.entries()) {
        if (list.length === 1) usersBySam.set(sam, list[0]!);
      }

      const graph = buildMembershipGraph(members, new Set(byGuid.keys()));
      const vpnGroups = resolveVpnGroups({
        objects,
        savedVpnGroups: savedVpn,
        policySnap,
        vpnOu,
        netbiosMap,
        baseDestinations: vpnBaseDestinations,
        baseGroups: vpnBaseGroups,
        builtinGroups,
      });
      const vpnGroupsByGuid = new Map(vpnGroups.map((v) => [v.groupGuid, v]));
      const vpnGroupsByUserGuid = new Map<string, ResolvedVpnGroup[]>();
      const vpnGroupsByUserSam = new Map<string, ResolvedVpnGroup[]>();
      const memberGuidsByVpnGroup = new Map<string, Set<string>>();
      const memberSamsByVpnGroup = new Map<string, Set<string>>();

      for (const vg of vpnGroups) {
        const eff = graph.effectiveMembers(vg.groupGuid);
        const guids = new Set<string>();
        const sams = new Set<string>();
        for (const mGuid of eff.keys()) {
          const u = byGuid.get(mGuid);
          if (!u || u.objectClass !== 'user' || !u.sam) continue;
          const uGuid = u.objectGuid.toLowerCase();
          const sam = u.sam.toUpperCase();
          guids.add(uGuid);
          sams.add(sam);
          const byG = vpnGroupsByUserGuid.get(uGuid) ?? [];
          byG.push(vg);
          vpnGroupsByUserGuid.set(uGuid, byG);
          if (usersBySam.get(sam)?.objectGuid.toLowerCase() === uGuid) {
            const byS = vpnGroupsByUserSam.get(sam) ?? [];
            byS.push(vg);
            vpnGroupsByUserSam.set(sam, byS);
          }
        }
        memberGuidsByVpnGroup.set(vg.groupGuid, guids);
        memberSamsByVpnGroup.set(vg.groupGuid, sams);
      }

      return {
        synced: true,
        managedDomains,
        policyAvailable: policySnap !== null,
        objects,
        usersByGuid,
        usersByDomainSam,
        usersBySamAll,
        usersBySam,
        groupsByGuid,
        vpnGroups,
        vpnGroupsByGuid,
        vpnGroupsByUserGuid,
        vpnGroupsByUserSam,
        memberGuidsByVpnGroup,
        memberSamsByVpnGroup,
        graph,
        settings: { lockoutDurationMin, staleDays: defaultStaleDays, resignedOus, highPrivVpnGroups, netbiosMap },
      };
    },
  };
}

export { AD_FLAG_DISABLED, AD_FLAG_PWD_NEVER_EXPIRES, AD_FLAG_PWD_NOT_REQUIRED, hasSuspectedPassword };
