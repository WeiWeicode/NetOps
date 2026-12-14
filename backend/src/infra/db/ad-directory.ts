/**
 * AD 網域目錄快照資料庫存取層(AO-2a;docs/AD-OBJECT-VPN-PLAN.md §5.2、§5.3、§11 Q16;docs/DATABASE.md §5)。
 * 所有對 netops.ad_object / ad_group_member / ad_object_change / ad_vpn_group / ad_sync_run 的 SQL 集中於此:
 *   - 僅使用 SQL Server 2012 RTM 語法與參數化查詢(不使用 JSON 函式、STRING_AGG、TRIM 等)
 *   - 一次增量或完整快照透過 applySyncBatch 在單一交易內原子套用,以 ad_sync_run.run_id 確保冪等
 *   - ad_object_change 只 INSERT(netops_app_role 被 DENY UPDATE / DELETE)
 *   - 查詢清單分批帶入參數(每批 ≤ 500),避免超過 SQL Server 2,100 參數上限
 */
import sql from 'mssql';
import { AppError } from '../../errors.js';
import type { NetOpsDbClient } from './client.js';
import { rowVerFromHex, rowVerToHex } from './schema.js';

/** ad_object.flags 位元定義(§4.3:只保留停用、密碼永不過期、不需密碼三個旗標) */
export const AD_FLAG_DISABLED = 1;
export const AD_FLAG_PWD_NEVER_EXPIRES = 2;
export const AD_FLAG_PWD_NOT_REQUIRED = 4;

/** 巢狀群組展開遞迴上限(§5.2) */
export const MAX_GROUP_NESTING_DEPTH = 10;

/** 單次 IN (...) 參數上限(SQL Server 總參數上限 2,100,分批保留餘裕) */
const IN_CHUNK_SIZE = 500;

export type AdObjectClass = 'user' | 'group' | 'computer' | 'organizationalUnit';
export type AdGroupScope = 'builtinLocal' | 'global' | 'domainLocal' | 'universal' | 'unknown';
export type AdChangeType = 'create' | 'update' | 'delete' | 'member_add' | 'member_remove';
export type AdSyncKind = 'full' | 'incremental';
export type AdSyncRunStatus = 'ok' | 'warning' | 'discarded' | 'failed';
export type AdVpnGroupKind = 'base' | 'access';

export interface AdAccountFlags {
  disabled: boolean;
  passwordNeverExpires?: boolean;
  passwordNotRequired?: boolean;
}

export function encodeAdFlags(flags?: AdAccountFlags | null): number {
  if (!flags) return 0;
  let mask = 0;
  if (flags.disabled) mask |= AD_FLAG_DISABLED;
  if (flags.passwordNeverExpires) mask |= AD_FLAG_PWD_NEVER_EXPIRES;
  if (flags.passwordNotRequired) mask |= AD_FLAG_PWD_NOT_REQUIRED;
  return mask;
}

export function decodeAdFlags(mask: number): {
  disabled: boolean;
  passwordNeverExpires: boolean;
  passwordNotRequired: boolean;
} {
  return {
    disabled: (mask & AD_FLAG_DISABLED) !== 0,
    passwordNeverExpires: (mask & AD_FLAG_PWD_NEVER_EXPIRES) !== 0,
    passwordNotRequired: (mask & AD_FLAG_PWD_NOT_REQUIRED) !== 0,
  };
}

/**
 * 依 lockoutTime + 網域鎖定期間判斷「目前是否鎖定」(§5.1 規則 6、§11 Q16):
 *   - lockoutKnown !== true(欄位省略 / 無法解析 / 非 user)→ null(不明,絕不當成未鎖定)
 *   - lockoutAt === null → false(明確未鎖定)
 *   - lockoutDurationMinutes <= 0 → 需管理員手動解鎖,有 lockoutAt 即 true
 *   - 否則比較 now - lockoutAt < lockoutDurationMinutes * 60_000
 */
export function isAccountLockedOut(
  lockoutKnown: boolean | null,
  lockoutAt: string | Date | null,
  lockoutDurationMinutes: number,
  now: Date = new Date(),
): boolean | null {
  if (lockoutKnown !== true) return null;
  if (lockoutAt === null) return false;
  const lockedMs = lockoutAt instanceof Date ? lockoutAt.getTime() : Date.parse(lockoutAt);
  if (!Number.isFinite(lockedMs)) return null;
  if (lockoutDurationMinutes <= 0) return true;
  return now.getTime() - lockedMs < lockoutDurationMinutes * 60_000;
}

/**
 * 從 LDAP distinguishedName 拆出由上到下的 OU 路徑(以 / 分隔),處理 RFC 4514 反斜線跳脫的逗號。
 * 例:CN=S112009,OU=Infra,OU=IT,DC=gsmc,DC=com,DC=tw → "IT/Infra"
 *     OU=VPN Group,DC=gsmc,DC=com,DC=tw → "VPN Group"
 *     CN=Administrator,CN=Users,DC=gsmc,DC=com,DC=tw → ""
 */
export function extractOuPath(dn: string): string {
  const rdns: string[] = [];
  let cur = '';
  let escaped = false;
  for (let i = 0; i < dn.length; i++) {
    const ch = dn[i]!;
    if (escaped) {
      cur += ch;
      escaped = false;
      continue;
    }
    if (ch === '\\') {
      escaped = true;
      continue;
    }
    if (ch === ',') {
      if (cur.trim()) rdns.push(cur.trim());
      cur = '';
      continue;
    }
    cur += ch;
  }
  if (cur.trim()) rdns.push(cur.trim());

  const ous: string[] = [];
  for (const rdn of rdns) {
    const eq = rdn.indexOf('=');
    if (eq <= 0) continue;
    const key = rdn.slice(0, eq).trim().toUpperCase();
    const val = rdn.slice(eq + 1).trim();
    if (key === 'OU' && val) ous.push(val);
  }
  return ous.reverse().join('/');
}

export interface AdObjectInput {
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
  title: string | null;
  mail: string | null;
  description: string | null;
  flags: number;
  lockoutAt: Date | null;
  lockoutKnown: boolean | null;
  accountExpiresAt: Date | null;
  lastLogonAt: Date | null;
  pwdLastSetAt: Date | null;
  groupScope: AdGroupScope | null;
  groupSecurity: boolean | null;
  managedBy: string | null;
  dnsHostName: string | null;
  os: string | null;
  osVersion: string | null;
  hasGpLink: boolean | null;
  usnChanged: number | null;
  createdAt: Date | null;
  changedAt: Date | null;
  deletedAt: Date | null;
  syncedAt: Date;
}

export interface AdObjectRow {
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
  title: string | null;
  mail: string | null;
  description: string | null;
  flags: number;
  lockoutAt: string | null;
  lockoutKnown: boolean | null;
  accountExpiresAt: string | null;
  lastLogonAt: string | null;
  pwdLastSetAt: string | null;
  groupScope: AdGroupScope | null;
  groupSecurity: boolean | null;
  managedBy: string | null;
  dnsHostName: string | null;
  os: string | null;
  osVersion: string | null;
  hasGpLink: boolean | null;
  usnChanged: number | null;
  createdAt: string | null;
  changedAt: string | null;
  deletedAt: string | null;
  syncedAt: string;
  /** 讀取時補值(AO 驗收 NaNa 補姓名部門;不寫資料庫):'nana' 姓名或部門由 NaNa 補、'ad' AD 原值 */
  personSource?: 'ad' | 'nana';
}

export interface AdGroupMemberRow {
  groupGuid: string;
  memberGuid: string;
  syncedAt: string;
}

export interface AdEffectiveMemberRow {
  memberGuid: string;
  minDepth: number;
}

export interface AdMemberOfGroupRow {
  groupGuid: string;
  minDepth: number;
  /** 巢狀隸屬時的中介直接/上層群組 GUID(直接隸屬為 null) */
  viaGroupGuid: string | null;
}

export interface AdRecentGroupChangeFilter {
  domain?: string;
  groupGuid?: string;
  since?: Date;
  limit?: number;
}

export type AdAttributeDiff = Record<string, { old: unknown; new: unknown }>;

export interface AdObjectChangeInput {
  occurredAt: Date;
  domain: string;
  objectGuid: string;
  objectClass: AdObjectClass;
  changeType: AdChangeType;
  relatedGuid?: string | null;
  changes?: AdAttributeDiff | null;
  source: string;
  runId?: string | null;
}

export interface AdObjectChangeRow {
  id: number;
  occurredAt: string;
  domain: string;
  objectGuid: string;
  objectClass: AdObjectClass;
  changeType: AdChangeType;
  relatedGuid: string | null;
  changes: AdAttributeDiff | null;
  source: string;
  runId: string | null;
}

export interface AdSyncRunInput {
  runId: string;
  domain: string;
  computer: string;
  dcDnsHostName: string | null;
  invocationId: string | null;
  kind: AdSyncKind;
  snapshotId: string | null;
  usnFrom: number | null;
  highestCommittedUsn: number | null;
  segmentCount: number;
  totalObjects: number;
  upsertedCount: number;
  deletedCount: number;
  changeCount: number;
  startedAt: Date;
  finishedAt: Date;
  status: AdSyncRunStatus;
  message: string | null;
}

export interface AdSyncRunRow {
  runId: string;
  domain: string;
  computer: string;
  dcDnsHostName: string | null;
  invocationId: string | null;
  kind: AdSyncKind;
  snapshotId: string | null;
  usnFrom: number | null;
  highestCommittedUsn: number | null;
  segmentCount: number;
  totalObjects: number;
  upsertedCount: number;
  deletedCount: number;
  changeCount: number;
  startedAt: string;
  finishedAt: string;
  status: AdSyncRunStatus;
  message: string | null;
}

export interface AdVpnGroupInput {
  groupGuid: string;
  kind: AdVpnGroupKind;
  paRules: readonly string[];
  descMatchesPolicy: boolean | null;
  note: string | null;
  isManualKind: boolean;
  updatedAt: Date;
  updatedByEmp: string | null;
  updatedByName: string | null;
  /** 網管編輯時帶入舊版號(樂觀鎖);系統自動重算時可略過 */
  expectedVersion?: string;
}

export interface AdVpnGroupRow {
  groupGuid: string;
  kind: AdVpnGroupKind;
  paRules: string[];
  descMatchesPolicy: boolean | null;
  note: string | null;
  isManualKind: boolean;
  updatedAt: string;
  updatedByEmp: string | null;
  updatedByName: string | null;
  version: string;
}

export interface ApplyAdSyncBatchInput {
  run: AdSyncRunInput;
  upserts: readonly AdObjectInput[];
  deleteGuids: readonly string[];
  syncedAt: Date;
  memberAdds: readonly { groupGuid: string; memberGuid: string }[];
  memberRemoves: readonly { groupGuid: string; memberGuid: string }[];
  changes: readonly AdObjectChangeInput[];
}

export interface ApplyAdSyncBatchResult {
  applied: boolean;
  duplicateRun: boolean;
  /** memberAdds 中因 group_guid 或 member_guid 不存在於 netops.ad_object(例跨網域 FSP、contact)而略過的筆數 */
  skippedMembers: number;
}

export interface AdDirectoryDomainSummary {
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
}

export type ConfirmDeletionWarningResult =
  | {
      ok: true;
      domain: string;
      runId: string;
      targetRunId: string;
      baselineTotalObjects: number;
      acknowledgedAt: string;
    }
  | {
      ok: false;
      reason: 'not-found' | 'not-latest-warning' | 'already-confirmed';
    };

export interface AdDirectoryStore {
  /** 依 runId 查同步紀錄(冪等檢查用) */
  getRunById(runId: string): Promise<AdSyncRunRow | null>;
  /** 讀取指定網域最近一次 status = 'ok' 的完整快照物件數(刪除防護基準用,MR !296 審查 M1) */
  getLastOkFullRunTotal(domain: string): Promise<number | null>;
  /** 讀取指定網域目前未刪除的物件 */
  listActiveObjectsByDomain(domain: string): Promise<AdObjectRow[]>;
  /** 讀取所有已納管網域(或指定網域)目前未刪除的物件(AO-3 / AO-4 查詢與盤點用) */
  listAllActiveObjects(domain?: string): Promise<AdObjectRow[]>;
  /** 依 object_guid 讀取單一物件(含已軟刪除,明細頁查無回 null) */
  getObjectByGuid(guid: string): Promise<AdObjectRow | null>;
  /** 依 object_guid 清單讀取物件(含已軟刪除,增量比對與還原用) */
  listObjectsByGuids(guids: readonly string[]): Promise<AdObjectRow[]>;
  /** 讀取指定群組目前的直接成員 */
  listGroupMembersByGroups(groupGuids: readonly string[]): Promise<AdGroupMemberRow[]>;
  /** 讀取指定網域全部群組的直接成員 */
  listAllGroupMembersByDomain(domain: string): Promise<AdGroupMemberRow[]>;
  /** 讀取全部網域(或指定網域)的群組直接成員邊(AO-3 / AO-4 用) */
  listAllGroupMembers(domain?: string): Promise<AdGroupMemberRow[]>;
  /** 展開物件隸屬的所有群組(含巢狀群組來源,遞迴 CTE 防循環深度上限 10) */
  listMemberOfGroups(memberGuid: string, maxDepth?: number): Promise<AdMemberOfGroupRow[]>;
  /** 單一交易內原子套用一次同步(upsert、軟刪除、成員異動、寫入異動歷史與同步紀錄;同 runId 冪等略過) */
  applySyncBatch(batch: ApplyAdSyncBatchInput): Promise<ApplyAdSyncBatchResult>;
  /** 只寫一筆同步紀錄(逾時丟棄 / 失敗 / 人工確認刪除基準用;同 runId 已存在時回 false) */
  recordSyncRun(run: AdSyncRunInput): Promise<boolean>;
  /** M2:單一交易內(UPDLOCK, HOLDLOCK)驗證 targetRunId 為該網域最新 full warning 批後寫入 confirm-{runId} ok 基準 */
  confirmDeletionWarning(input: {
    targetRunId: string;
    confirmRunId: string;
    actorEmp: string;
    now: Date;
  }): Promise<ConfirmDeletionWarningResult>;
  /** 各網域物件數與最近同步 / 最近完整快照狀態(供 GET /ad/directory-status) */
  listDomainStatuses(): Promise<AdDirectoryDomainSummary[]>;
  /** 近期同步執行紀錄(依 started_at DESC) */
  listRecentSyncRuns(domain?: string, limit?: number): Promise<AdSyncRunRow[]>;
  /** 展開群組有效成員(遞迴 CTE,含防循環與深度上限 10) */
  listEffectiveGroupMembers(groupGuid: string, maxDepth?: number): Promise<AdEffectiveMemberRow[]>;
  /** 查詢物件異動歷史(含作為群組或成員的異動,依 occurred_at DESC) */
  listObjectChanges(objectGuid: string, limit?: number): Promise<AdObjectChangeRow[]>;
  /** 查詢近期群組成員異動(member_add / member_remove,依 occurred_at DESC) */
  listRecentGroupChanges(filter?: AdRecentGroupChangeFilter): Promise<AdObjectChangeRow[]>;
  /** 寫入或更新 VPN 群組設定(支援樂觀鎖) */
  upsertVpnGroup(input: AdVpnGroupInput): Promise<AdVpnGroupRow>;
  /** 讀取單一 VPN 群組設定 */
  getVpnGroup(groupGuid: string): Promise<AdVpnGroupRow | null>;
  /** 列出 VPN 群組設定(可依網域篩選) */
  listVpnGroups(domain?: string): Promise<AdVpnGroupRow[]>;
}

const cut = (v: string, n: number) => (v.length > n ? v.slice(0, n) : v);
const cutOpt = (v: string | null | undefined, n: number) => (v === null || v === undefined ? null : cut(v, n));
const toIso = (v: Date | string) => (v instanceof Date ? v.toISOString() : new Date(v).toISOString());
const toIsoOpt = (v: Date | string | null | undefined) => (v === null || v === undefined ? null : toIso(v));
const toBoolOpt = (v: boolean | number | null | undefined) => (v === null || v === undefined ? null : Boolean(v));
const toNumOpt = (v: number | string | null | undefined) => (v === null || v === undefined ? null : Number(v));

function parseJsonOrNull<T>(raw: string | null | undefined): T | null {
  if (!raw) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

interface DbAdObject {
  object_guid: string;
  domain: string;
  object_class: string;
  dn: string;
  ou_path: string;
  name: string | null;
  sam: string | null;
  upn: string | null;
  display_name: string | null;
  department: string | null;
  title: string | null;
  mail: string | null;
  description: string | null;
  flags: number;
  lockout_at: Date | string | null;
  lockout_known: boolean | number | null;
  account_expires_at: Date | string | null;
  last_logon_at: Date | string | null;
  pwd_last_set_at: Date | string | null;
  group_scope: string | null;
  group_security: boolean | number | null;
  managed_by: string | null;
  dns_host_name: string | null;
  os: string | null;
  os_version: string | null;
  has_gp_link: boolean | number | null;
  usn_changed: number | string | null;
  created_at: Date | string | null;
  changed_at: Date | string | null;
  deleted_at: Date | string | null;
  synced_at: Date | string;
}

interface DbAdSyncRun {
  run_id: string;
  domain: string;
  computer: string;
  dc_dns_host_name: string | null;
  invocation_id: string | null;
  kind: string;
  snapshot_id: string | null;
  usn_from: number | string | null;
  highest_committed_usn: number | string | null;
  segment_count: number;
  total_objects: number;
  upserted_count: number;
  deleted_count: number;
  change_count: number;
  started_at: Date | string;
  finished_at: Date | string;
  status: string;
  message: string | null;
}

interface DbAdObjectChange {
  id: number | string;
  occurred_at: Date | string;
  domain: string;
  object_guid: string;
  object_class: string;
  change_type: string;
  related_guid: string | null;
  changes: string | null;
  source: string;
  run_id: string | null;
}

interface DbAdVpnGroup {
  group_guid: string;
  kind: string;
  pa_rules: string;
  desc_matches_policy: boolean | number | null;
  note: string | null;
  is_manual_kind: boolean | number;
  updated_at: Date | string;
  updated_by_emp: string | null;
  updated_by_name: string | null;
  row_ver: Buffer;
}

const AD_OBJECT_COLS = `
  object_guid, domain, object_class, dn, ou_path, name, sam, upn,
  display_name, department, title, mail, description, flags,
  lockout_at, lockout_known, account_expires_at, last_logon_at, pwd_last_set_at,
  group_scope, group_security, managed_by, dns_host_name, os, os_version,
  has_gp_link, usn_changed, created_at, changed_at, deleted_at, synced_at
`;

const AD_SYNC_RUN_COLS = `
  run_id, domain, computer, dc_dns_host_name, invocation_id, kind, snapshot_id,
  usn_from, highest_committed_usn, segment_count, total_objects,
  upserted_count, deleted_count, change_count, started_at, finished_at, status, message
`;

const mapAdObject = (r: DbAdObject): AdObjectRow => ({
  objectGuid: r.object_guid,
  domain: r.domain,
  objectClass: r.object_class as AdObjectClass,
  dn: r.dn,
  ouPath: r.ou_path,
  name: r.name,
  sam: r.sam,
  upn: r.upn,
  displayName: r.display_name,
  department: r.department,
  title: r.title,
  mail: r.mail,
  description: r.description,
  flags: Number(r.flags),
  lockoutAt: toIsoOpt(r.lockout_at),
  lockoutKnown: toBoolOpt(r.lockout_known),
  accountExpiresAt: toIsoOpt(r.account_expires_at),
  lastLogonAt: toIsoOpt(r.last_logon_at),
  pwdLastSetAt: toIsoOpt(r.pwd_last_set_at),
  groupScope: (r.group_scope as AdGroupScope | null) ?? null,
  groupSecurity: toBoolOpt(r.group_security),
  managedBy: r.managed_by,
  dnsHostName: r.dns_host_name,
  os: r.os,
  osVersion: r.os_version,
  hasGpLink: toBoolOpt(r.has_gp_link),
  usnChanged: toNumOpt(r.usn_changed),
  createdAt: toIsoOpt(r.created_at),
  changedAt: toIsoOpt(r.changed_at),
  deletedAt: toIsoOpt(r.deleted_at),
  syncedAt: toIso(r.synced_at),
});

const mapSyncRun = (r: DbAdSyncRun): AdSyncRunRow => ({
  runId: r.run_id,
  domain: r.domain,
  computer: r.computer,
  dcDnsHostName: r.dc_dns_host_name,
  invocationId: r.invocation_id,
  kind: r.kind as AdSyncKind,
  snapshotId: r.snapshot_id,
  usnFrom: toNumOpt(r.usn_from),
  highestCommittedUsn: toNumOpt(r.highest_committed_usn),
  segmentCount: Number(r.segment_count),
  totalObjects: Number(r.total_objects),
  upsertedCount: Number(r.upserted_count),
  deletedCount: Number(r.deleted_count),
  changeCount: Number(r.change_count),
  startedAt: toIso(r.started_at),
  finishedAt: toIso(r.finished_at),
  status: r.status as AdSyncRunStatus,
  message: r.message,
});

const mapChange = (r: DbAdObjectChange): AdObjectChangeRow => ({
  id: Number(r.id),
  occurredAt: toIso(r.occurred_at),
  domain: r.domain,
  objectGuid: r.object_guid,
  objectClass: r.object_class as AdObjectClass,
  changeType: r.change_type as AdChangeType,
  relatedGuid: r.related_guid,
  changes: parseJsonOrNull<AdAttributeDiff>(r.changes),
  source: r.source,
  runId: r.run_id,
});

const mapVpnGroup = (r: DbAdVpnGroup): AdVpnGroupRow => ({
  groupGuid: r.group_guid,
  kind: r.kind as AdVpnGroupKind,
  paRules: parseJsonOrNull<string[]>(r.pa_rules) ?? [],
  descMatchesPolicy: toBoolOpt(r.desc_matches_policy),
  note: r.note,
  isManualKind: Boolean(r.is_manual_kind),
  updatedAt: toIso(r.updated_at),
  updatedByEmp: r.updated_by_emp,
  updatedByName: r.updated_by_name,
  version: rowVerToHex(r.row_ver),
});

function bindSyncRun(req: sql.Request, run: AdSyncRunInput): void {
  req.input('runId', sql.VarChar(80), cut(run.runId, 80));
  req.input('domain', sql.VarChar(253), cut(run.domain.toLowerCase(), 253));
  req.input('computer', sql.NVarChar(64), cut(run.computer, 64));
  req.input('dcDnsHostName', sql.NVarChar(256), cutOpt(run.dcDnsHostName, 256));
  req.input('invocationId', sql.VarChar(64), cutOpt(run.invocationId, 64));
  req.input('kind', sql.VarChar(16), run.kind);
  req.input('snapshotId', sql.VarChar(80), cutOpt(run.snapshotId, 80));
  req.input('usnFrom', sql.BigInt, run.usnFrom);
  req.input('highestUsn', sql.BigInt, run.highestCommittedUsn);
  req.input('segmentCount', sql.Int, run.segmentCount);
  req.input('totalObjects', sql.Int, run.totalObjects);
  req.input('upsertedCount', sql.Int, run.upsertedCount);
  req.input('deletedCount', sql.Int, run.deletedCount);
  req.input('changeCount', sql.Int, run.changeCount);
  req.input('startedAt', sql.DateTime2(3), run.startedAt);
  req.input('finishedAt', sql.DateTime2(3), run.finishedAt);
  req.input('status', sql.VarChar(20), run.status);
  req.input('message', sql.NVarChar(500), cutOpt(run.message, 500));
}

const INSERT_SYNC_RUN_SQL = `
  INSERT INTO netops.ad_sync_run (
    run_id, domain, computer, dc_dns_host_name, invocation_id, kind, snapshot_id,
    usn_from, highest_committed_usn, segment_count, total_objects,
    upserted_count, deleted_count, change_count, started_at, finished_at, status, message
  ) VALUES (
    @runId, @domain, @computer, @dcDnsHostName, @invocationId, @kind, @snapshotId,
    @usnFrom, @highestUsn, @segmentCount, @totalObjects,
    @upsertedCount, @deletedCount, @changeCount, @startedAt, @finishedAt, @status, @message
  )
`;

function bindAdObject(req: sql.Request, obj: AdObjectInput): void {
  req.input('objectGuid', sql.VarChar(36), cut(obj.objectGuid.toLowerCase(), 36));
  req.input('domain', sql.VarChar(253), cut(obj.domain.toLowerCase(), 253));
  req.input('objectClass', sql.VarChar(24), obj.objectClass);
  req.input('dn', sql.NVarChar(2048), cut(obj.dn, 2048));
  req.input('ouPath', sql.NVarChar(1000), cut(obj.ouPath, 1000));
  req.input('name', sql.NVarChar(256), cutOpt(obj.name, 256));
  req.input('sam', sql.NVarChar(256), obj.sam === null ? null : cut(obj.sam.toUpperCase(), 256));
  req.input('upn', sql.NVarChar(256), cutOpt(obj.upn, 256));
  req.input('displayName', sql.NVarChar(256), cutOpt(obj.displayName, 256));
  req.input('department', sql.NVarChar(256), cutOpt(obj.department, 256));
  req.input('title', sql.NVarChar(256), cutOpt(obj.title, 256));
  req.input('mail', sql.NVarChar(256), cutOpt(obj.mail, 256));
  req.input('description', sql.NVarChar(1024), cutOpt(obj.description, 1024));
  req.input('flags', sql.SmallInt, obj.flags);
  req.input('lockoutAt', sql.DateTime2(3), obj.lockoutAt);
  req.input('lockoutKnown', sql.Bit, obj.lockoutKnown);
  req.input('accountExpiresAt', sql.DateTime2(3), obj.accountExpiresAt);
  req.input('lastLogonAt', sql.DateTime2(3), obj.lastLogonAt);
  req.input('pwdLastSetAt', sql.DateTime2(3), obj.pwdLastSetAt);
  req.input('groupScope', sql.VarChar(20), obj.groupScope);
  req.input('groupSecurity', sql.Bit, obj.groupSecurity);
  req.input('managedBy', sql.NVarChar(2048), cutOpt(obj.managedBy, 2048));
  req.input('dnsHostName', sql.NVarChar(256), cutOpt(obj.dnsHostName, 256));
  req.input('os', sql.NVarChar(256), cutOpt(obj.os, 256));
  req.input('osVersion', sql.NVarChar(128), cutOpt(obj.osVersion, 128));
  req.input('hasGpLink', sql.Bit, obj.hasGpLink);
  req.input('usnChanged', sql.BigInt, obj.usnChanged);
  req.input('createdAt', sql.DateTime2(3), obj.createdAt);
  req.input('changedAt', sql.DateTime2(3), obj.changedAt);
  req.input('deletedAt', sql.DateTime2(3), obj.deletedAt);
  req.input('syncedAt', sql.DateTime2(3), obj.syncedAt);
}

const UPSERT_AD_OBJECT_SQL = `
  UPDATE netops.ad_object
     SET domain = @domain,
         object_class = @objectClass,
         dn = @dn,
         ou_path = @ouPath,
         name = @name,
         sam = @sam,
         upn = @upn,
         display_name = @displayName,
         department = @department,
         title = @title,
         mail = @mail,
         description = @description,
         flags = @flags,
         lockout_at = @lockoutAt,
         lockout_known = @lockoutKnown,
         account_expires_at = @accountExpiresAt,
         last_logon_at = @lastLogonAt,
         pwd_last_set_at = @pwdLastSetAt,
         group_scope = @groupScope,
         group_security = @groupSecurity,
         managed_by = @managedBy,
         dns_host_name = @dnsHostName,
         os = @os,
         os_version = @osVersion,
         has_gp_link = @hasGpLink,
         usn_changed = @usnChanged,
         created_at = @createdAt,
         changed_at = @changedAt,
         deleted_at = @deletedAt,
         synced_at = @syncedAt
   WHERE object_guid = @objectGuid;
  IF @@ROWCOUNT = 0
    INSERT INTO netops.ad_object (
      object_guid, domain, object_class, dn, ou_path, name, sam, upn,
      display_name, department, title, mail, description, flags,
      lockout_at, lockout_known, account_expires_at, last_logon_at, pwd_last_set_at,
      group_scope, group_security, managed_by, dns_host_name, os, os_version,
      has_gp_link, usn_changed, created_at, changed_at, deleted_at, synced_at
    ) VALUES (
      @objectGuid, @domain, @objectClass, @dn, @ouPath, @name, @sam, @upn,
      @displayName, @department, @title, @mail, @description, @flags,
      @lockoutAt, @lockoutKnown, @accountExpiresAt, @lastLogonAt, @pwdLastSetAt,
      @groupScope, @groupSecurity, @managedBy, @dnsHostName, @os, @osVersion,
      @hasGpLink, @usnChanged, @createdAt, @changedAt, @deletedAt, @syncedAt
    );
`;

export function createAdDirectoryDbStore(client: NetOpsDbClient): AdDirectoryStore {
  async function runTx<T>(fn: (tx: sql.Transaction) => Promise<T>): Promise<T> {
    return client.withDb(async (_db, pool) => {
      const tx = new sql.Transaction(pool);
      await tx.begin();
      try {
        const res = await fn(tx);
        await tx.commit();
        return res;
      } catch (err) {
        try {
          await tx.rollback();
        } catch {
          // 忽略已關閉交易的 rollback 錯誤
        }
        throw err;
      }
    });
  }

  return {
    async getRunById(runId) {
      return client.withDb(async (_db, pool) => {
        const req = pool.request();
        req.input('runId', sql.VarChar(80), cut(runId, 80));
        const res = await req.query<DbAdSyncRun>(
          `SELECT ${AD_SYNC_RUN_COLS} FROM netops.ad_sync_run WHERE run_id = @runId`,
        );
        const row = res.recordset[0];
        return row ? mapSyncRun(row) : null;
      });
    },

    async getLastOkFullRunTotal(domain) {
      return client.withDb(async (_db, pool) => {
        const req = pool.request();
        req.input('domain', sql.VarChar(253), cut(domain.toLowerCase(), 253));
        const res = await req.query<{ total_objects: number }>(
          `SELECT TOP (1) total_objects
             FROM netops.ad_sync_run
            WHERE domain = @domain
              AND kind = 'full'
              AND status = 'ok'
            ORDER BY started_at DESC, finished_at DESC`,
        );
        const row = res.recordset[0];
        return row ? Number(row.total_objects) : null;
      });
    },

    async listActiveObjectsByDomain(domain) {
      return client.withDb(async (_db, pool) => {
        const req = pool.request();
        req.input('domain', sql.VarChar(253), cut(domain.toLowerCase(), 253));
        const res = await req.query<DbAdObject>(
          `SELECT ${AD_OBJECT_COLS}
             FROM netops.ad_object
            WHERE domain = @domain AND deleted_at IS NULL`,
        );
        return res.recordset.map(mapAdObject);
      });
    },

    async listAllActiveObjects(domain) {
      if (domain) return this.listActiveObjectsByDomain(domain);
      return client.withDb(async (_db, pool) => {
        const res = await pool.request().query<DbAdObject>(
          `SELECT ${AD_OBJECT_COLS}
             FROM netops.ad_object
            WHERE deleted_at IS NULL`,
        );
        return res.recordset.map(mapAdObject);
      });
    },

    async getObjectByGuid(guid) {
      return client.withDb(async (_db, pool) => {
        const req = pool.request();
        req.input('guid', sql.VarChar(36), cut(guid.toLowerCase(), 36));
        const res = await req.query<DbAdObject>(
          `SELECT ${AD_OBJECT_COLS}
             FROM netops.ad_object
            WHERE object_guid = @guid`,
        );
        const row = res.recordset[0];
        return row ? mapAdObject(row) : null;
      });
    },

    async listObjectsByGuids(guids) {
      const unique = [...new Set(guids.map((g) => g.toLowerCase()))];
      if (unique.length === 0) return [];
      return client.withDb(async (_db, pool) => {
        const out: AdObjectRow[] = [];
        for (let i = 0; i < unique.length; i += IN_CHUNK_SIZE) {
          const chunk = unique.slice(i, i + IN_CHUNK_SIZE);
          const req = pool.request();
          const params = chunk.map((g, idx) => {
            const k = `g_${idx}`;
            req.input(k, sql.VarChar(36), cut(g, 36));
            return `@${k}`;
          });
          const res = await req.query<DbAdObject>(
            `SELECT ${AD_OBJECT_COLS} FROM netops.ad_object WHERE object_guid IN (${params.join(', ')})`,
          );
          for (const r of res.recordset) out.push(mapAdObject(r));
        }
        return out;
      });
    },

    async listGroupMembersByGroups(groupGuids) {
      const unique = [...new Set(groupGuids.map((g) => g.toLowerCase()))];
      if (unique.length === 0) return [];
      return client.withDb(async (_db, pool) => {
        const out: AdGroupMemberRow[] = [];
        for (let i = 0; i < unique.length; i += IN_CHUNK_SIZE) {
          const chunk = unique.slice(i, i + IN_CHUNK_SIZE);
          const req = pool.request();
          const params = chunk.map((g, idx) => {
            const k = `g_${idx}`;
            req.input(k, sql.VarChar(36), cut(g, 36));
            return `@${k}`;
          });
          const res = await req.query<{ group_guid: string; member_guid: string; synced_at: Date | string }>(
            `SELECT group_guid, member_guid, synced_at
               FROM netops.ad_group_member
              WHERE group_guid IN (${params.join(', ')})`,
          );
          for (const r of res.recordset) {
            out.push({ groupGuid: r.group_guid, memberGuid: r.member_guid, syncedAt: toIso(r.synced_at) });
          }
        }
        return out;
      });
    },

    async listAllGroupMembersByDomain(domain) {
      return client.withDb(async (_db, pool) => {
        const req = pool.request();
        req.input('domain', sql.VarChar(253), cut(domain.toLowerCase(), 253));
        const res = await req.query<{ group_guid: string; member_guid: string; synced_at: Date | string }>(
          `SELECT m.group_guid, m.member_guid, m.synced_at
             FROM netops.ad_group_member m
             JOIN netops.ad_object g ON g.object_guid = m.group_guid AND g.deleted_at IS NULL
             JOIN netops.ad_object mo ON mo.object_guid = m.member_guid AND mo.deleted_at IS NULL
            WHERE g.domain = @domain`,
        );
        return res.recordset.map((r) => ({
          groupGuid: r.group_guid,
          memberGuid: r.member_guid,
          syncedAt: toIso(r.synced_at),
        }));
      });
    },

    async listAllGroupMembers(domain) {
      if (domain) return this.listAllGroupMembersByDomain(domain);
      return client.withDb(async (_db, pool) => {
        const res = await pool.request().query<{ group_guid: string; member_guid: string; synced_at: Date | string }>(
          `SELECT m.group_guid, m.member_guid, m.synced_at
             FROM netops.ad_group_member m
             JOIN netops.ad_object g ON g.object_guid = m.group_guid AND g.deleted_at IS NULL
             JOIN netops.ad_object mo ON mo.object_guid = m.member_guid AND mo.deleted_at IS NULL`,
        );
        return res.recordset.map((r) => ({
          groupGuid: r.group_guid,
          memberGuid: r.member_guid,
          syncedAt: toIso(r.synced_at),
        }));
      });
    },

    async listMemberOfGroups(memberGuid, maxDepth = MAX_GROUP_NESTING_DEPTH) {
      const depth = Math.min(MAX_GROUP_NESTING_DEPTH, Math.max(1, Math.trunc(maxDepth)));
      return client.withDb(async (_db, pool) => {
        const req = pool.request();
        req.input('memberGuid', sql.VarChar(36), cut(memberGuid.toLowerCase(), 36));
        req.input('maxDepth', sql.Int, depth);
        const res = await req.query<{ group_guid: string; min_depth: number; via_group_guid: string | null }>(`
          WITH group_cte AS (
            SELECT
              m.group_guid,
              1 AS depth,
              CAST(NULL AS VARCHAR(36)) AS via_group_guid,
              CAST('/' + @memberGuid + '/' + m.group_guid + '/' AS VARCHAR(MAX)) AS path
            FROM netops.ad_group_member m
            JOIN netops.ad_object g ON g.object_guid = m.group_guid AND g.deleted_at IS NULL
            WHERE m.member_guid = @memberGuid
              AND m.group_guid <> @memberGuid
            UNION ALL
            SELECT
              m.group_guid,
              c.depth + 1 AS depth,
              c.group_guid AS via_group_guid,
              CAST(c.path + m.group_guid + '/' AS VARCHAR(MAX)) AS path
            FROM group_cte c
            JOIN netops.ad_group_member m ON m.member_guid = c.group_guid
            JOIN netops.ad_object g ON g.object_guid = m.group_guid AND g.deleted_at IS NULL
            WHERE c.depth < @maxDepth
              AND CHARINDEX('/' + m.group_guid + '/', c.path) = 0
          ),
          ranked AS (
            SELECT
              group_guid,
              depth AS min_depth,
              via_group_guid,
              ROW_NUMBER() OVER (PARTITION BY group_guid ORDER BY depth ASC, via_group_guid ASC) AS rn
            FROM group_cte
          )
          SELECT group_guid, min_depth, via_group_guid
            FROM ranked
           WHERE rn = 1
           ORDER BY min_depth ASC, group_guid ASC
          OPTION (MAXRECURSION 100)
        `);
        return res.recordset.map((r) => ({
          groupGuid: r.group_guid,
          minDepth: Number(r.min_depth),
          viaGroupGuid: r.via_group_guid ?? null,
        }));
      });
    },

    async applySyncBatch(batch) {
      return runTx(async (tx) => {
        // 交易內鎖定檢查 run_id:重送或並行消費同一批時冪等略過
        const chk = new sql.Request(tx);
        chk.input('runId', sql.VarChar(80), cut(batch.run.runId, 80));
        const existing = await chk.query<{ ok: number }>(
          `SELECT 1 AS ok FROM netops.ad_sync_run WITH (UPDLOCK, HOLDLOCK) WHERE run_id = @runId`,
        );
        if (existing.recordset.length > 0) {
          return { applied: false, duplicateRun: true, skippedMembers: 0 };
        }

        // 1. 先寫入所有物件(滿足 ad_group_member 外鍵)
        for (const obj of batch.upserts) {
          const req = new sql.Request(tx);
          bindAdObject(req, obj);
          await req.query(UPSERT_AD_OBJECT_SQL);
        }

        // 2. 完整快照軟刪除與清除相關群組成員邊
        for (const rawGuid of batch.deleteGuids) {
          const guid = cut(rawGuid.toLowerCase(), 36);
          const delObj = new sql.Request(tx);
          delObj.input('guid', sql.VarChar(36), guid);
          delObj.input('syncedAt', sql.DateTime2(3), batch.syncedAt);
          await delObj.query(
            `UPDATE netops.ad_object
                SET deleted_at = @syncedAt, synced_at = @syncedAt
              WHERE object_guid = @guid AND deleted_at IS NULL`,
          );

          const delMem = new sql.Request(tx);
          delMem.input('guid', sql.VarChar(36), guid);
          await delMem.query(
            `DELETE FROM netops.ad_group_member WHERE group_guid = @guid OR member_guid = @guid`,
          );
        }

        // 3. 移出群組成員
        for (const edge of batch.memberRemoves) {
          const rm = new sql.Request(tx);
          rm.input('groupGuid', sql.VarChar(36), cut(edge.groupGuid.toLowerCase(), 36));
          rm.input('memberGuid', sql.VarChar(36), cut(edge.memberGuid.toLowerCase(), 36));
          await rm.query(
            `DELETE FROM netops.ad_group_member WHERE group_guid = @groupGuid AND member_guid = @memberGuid`,
          );
        }

        // 4. 加入群組成員(先確認 group_guid 與 member_guid 皆存在於 ad_object,避免跨網域 FSP / contact 觸發外鍵失敗;審查 M1)
        let skippedMembers = 0;
        for (const edge of batch.memberAdds) {
          const add = new sql.Request(tx);
          add.input('groupGuid', sql.VarChar(36), cut(edge.groupGuid.toLowerCase(), 36));
          add.input('memberGuid', sql.VarChar(36), cut(edge.memberGuid.toLowerCase(), 36));
          add.input('syncedAt', sql.DateTime2(3), batch.syncedAt);
          const addRes = await add.query<{ skipped: number }>(
            `IF EXISTS (SELECT 1 FROM netops.ad_object WHERE object_guid = @memberGuid)
                AND EXISTS (SELECT 1 FROM netops.ad_object WHERE object_guid = @groupGuid)
             BEGIN
               IF NOT EXISTS (
                 SELECT 1 FROM netops.ad_group_member WHERE group_guid = @groupGuid AND member_guid = @memberGuid
               )
                 INSERT INTO netops.ad_group_member (group_guid, member_guid, synced_at)
                 VALUES (@groupGuid, @memberGuid, @syncedAt);
               SELECT 0 AS skipped;
             END
             ELSE
             BEGIN
               SELECT 1 AS skipped;
             END`,
          );
          if (Number(addRes.recordset[0]?.skipped ?? 0) === 1) skippedMembers++;
        }

        // 5. 寫入異動歷史(只 INSERT)
        for (const ch of batch.changes) {
          const ins = new sql.Request(tx);
          ins.input('occurredAt', sql.DateTime2(3), ch.occurredAt);
          ins.input('domain', sql.VarChar(253), cut(ch.domain.toLowerCase(), 253));
          ins.input('objectGuid', sql.VarChar(36), cut(ch.objectGuid.toLowerCase(), 36));
          ins.input('objectClass', sql.VarChar(24), ch.objectClass);
          ins.input('changeType', sql.VarChar(20), ch.changeType);
          ins.input('relatedGuid', sql.VarChar(36), ch.relatedGuid ? cut(ch.relatedGuid.toLowerCase(), 36) : null);
          ins.input('changes', sql.NVarChar(sql.MAX), ch.changes ? JSON.stringify(ch.changes) : null);
          ins.input('source', sql.VarChar(30), cut(ch.source, 30));
          ins.input('runId', sql.VarChar(80), cutOpt(ch.runId ?? batch.run.runId, 80));
          await ins.query(
            `INSERT INTO netops.ad_object_change (
               occurred_at, domain, object_guid, object_class, change_type, related_guid, changes, source, run_id
             ) VALUES (
               @occurredAt, @domain, @objectGuid, @objectClass, @changeType, @relatedGuid, @changes, @source, @runId
             )`,
          );
        }

        // 6. 寫入同步執行紀錄(審查 N4:若有被略過的成員邊,併入 message)
        const skipNote = skippedMembers > 0 ? `略過 ${skippedMembers} 筆不存在物件的群組成員` : null;
        const runMessage = skipNote ? (batch.run.message ? `${batch.run.message}；${skipNote}` : skipNote) : batch.run.message;
        const insRun = new sql.Request(tx);
        bindSyncRun(insRun, { ...batch.run, message: runMessage });
        await insRun.query(INSERT_SYNC_RUN_SQL);

        return { applied: true, duplicateRun: false, skippedMembers };
      });
    },

    async recordSyncRun(run) {
      return runTx(async (tx) => {
        const chk = new sql.Request(tx);
        chk.input('runId', sql.VarChar(80), cut(run.runId, 80));
        const existing = await chk.query<{ ok: number }>(
          `SELECT 1 AS ok FROM netops.ad_sync_run WITH (UPDLOCK, HOLDLOCK) WHERE run_id = @runId`,
        );
        if (existing.recordset.length > 0) return false;
        const ins = new sql.Request(tx);
        bindSyncRun(ins, run);
        await ins.query(INSERT_SYNC_RUN_SQL);
        return true;
      });
    },

    async confirmDeletionWarning(input) {
      return runTx(async (tx) => {
        const targetRunId = cut(input.targetRunId.trim(), 80);
        const confirmRunId = cut(input.confirmRunId.trim(), 80);
        const actorEmp = cut(input.actorEmp.trim(), 20);

        // 1. 鎖定檢查 confirm-{runId} 是否已存在(防同時重複確認)
        const dupReq = new sql.Request(tx);
        dupReq.input('confirmRunId', sql.VarChar(80), confirmRunId);
        const dupRes = await dupReq.query<{ ok: number }>(
          `SELECT 1 AS ok FROM netops.ad_sync_run WITH (UPDLOCK, HOLDLOCK) WHERE run_id = @confirmRunId`,
        );
        if (dupRes.recordset.length > 0) {
          return { ok: false, reason: 'already-confirmed' };
        }

        // 2. 鎖定讀取目標批次
        const targetReq = new sql.Request(tx);
        targetReq.input('targetRunId', sql.VarChar(80), targetRunId);
        const targetRes = await targetReq.query<DbAdSyncRun>(
          `SELECT ${AD_SYNC_RUN_COLS}
             FROM netops.ad_sync_run WITH (UPDLOCK, HOLDLOCK)
            WHERE run_id = @targetRunId`,
        );
        const targetRow = targetRes.recordset[0];
        if (!targetRow) {
          return { ok: false, reason: 'not-found' };
        }
        const target = mapSyncRun(targetRow);
        if (target.kind !== 'full' || target.status !== 'warning') {
          return { ok: false, reason: 'not-latest-warning' };
        }

        // 3. 鎖定確認該 runId 仍是該網域最新一筆 full 批次且處於 warning
        const latestReq = new sql.Request(tx);
        latestReq.input('domain', sql.VarChar(253), cut(target.domain.toLowerCase(), 253));
        const latestRes = await latestReq.query<{ run_id: string; status: string }>(
          `SELECT TOP (1) run_id, status
             FROM netops.ad_sync_run WITH (UPDLOCK, HOLDLOCK)
            WHERE domain = @domain AND kind = 'full'
            ORDER BY started_at DESC, finished_at DESC`,
        );
        const latest = latestRes.recordset[0];
        if (!latest || latest.run_id !== target.runId || latest.status !== 'warning') {
          return { ok: false, reason: 'not-latest-warning' };
        }

        // 4. 寫入新基準(時間至少比目標批晚 1ms,確保排在最新;message 只記工號不記姓名)
        const targetMs = Date.parse(target.startedAt);
        const confirmMs = Math.max(input.now.getTime(), Number.isFinite(targetMs) ? targetMs + 1 : input.now.getTime());
        const confirmDate = new Date(confirmMs);
        const ins = new sql.Request(tx);
        bindSyncRun(ins, {
          runId: confirmRunId,
          domain: target.domain,
          computer: 'manual',
          dcDnsHostName: target.dcDnsHostName,
          invocationId: target.invocationId,
          kind: 'full',
          snapshotId: target.snapshotId,
          usnFrom: null,
          highestCommittedUsn: target.highestCommittedUsn,
          segmentCount: 0,
          totalObjects: target.totalObjects,
          upsertedCount: 0,
          deletedCount: 0,
          changeCount: 0,
          startedAt: confirmDate,
          finishedAt: confirmDate,
          status: 'ok',
          message: `人工確認刪除警告，更新完整快照基準為 ${target.totalObjects} 筆（工號：${actorEmp}，原批次 ${target.runId}）`,
        });
        await ins.query(INSERT_SYNC_RUN_SQL);

        return {
          ok: true,
          domain: target.domain,
          runId: confirmRunId,
          targetRunId: target.runId,
          baselineTotalObjects: target.totalObjects,
          acknowledgedAt: confirmDate.toISOString(),
        };
      });
    },

    async listDomainStatuses() {
      return client.withDb(async (_db, pool) => {
        const countRes = await pool.request().query<{
          domain: string;
          object_class: string;
          cnt: number;
          disabled_users: number;
        }>(`
          SELECT domain,
                 object_class,
                 COUNT(*) AS cnt,
                 SUM(CASE WHEN object_class = 'user' AND (flags & 1) <> 0 THEN 1 ELSE 0 END) AS disabled_users
            FROM netops.ad_object
           WHERE deleted_at IS NULL
           GROUP BY domain, object_class
        `);

        const latestRes = await pool.request().query<DbAdSyncRun>(`
          WITH ranked AS (
            SELECT ${AD_SYNC_RUN_COLS},
                   ROW_NUMBER() OVER (PARTITION BY domain ORDER BY started_at DESC, finished_at DESC) AS rn
              FROM netops.ad_sync_run
          )
          SELECT ${AD_SYNC_RUN_COLS} FROM ranked WHERE rn = 1
        `);

        const fullRes = await pool.request().query<DbAdSyncRun>(`
          WITH ranked AS (
            SELECT ${AD_SYNC_RUN_COLS},
                   ROW_NUMBER() OVER (PARTITION BY domain ORDER BY started_at DESC, finished_at DESC) AS rn
              FROM netops.ad_sync_run
             WHERE kind = 'full' AND status IN ('ok', 'warning')
          )
          SELECT ${AD_SYNC_RUN_COLS} FROM ranked WHERE rn = 1
        `);

        const byDomain = new Map<string, AdDirectoryDomainSummary>();
        const ensure = (domain: string): AdDirectoryDomainSummary => {
          let item = byDomain.get(domain);
          if (!item) {
            item = {
              domain,
              counts: { total: 0, users: 0, enabledUsers: 0, disabledUsers: 0, groups: 0, computers: 0, ous: 0 },
              lastRun: null,
              lastFullRun: null,
            };
            byDomain.set(domain, item);
          }
          return item;
        };

        for (const r of countRes.recordset) {
          const s = ensure(r.domain);
          const n = Number(r.cnt);
          s.counts.total += n;
          if (r.object_class === 'user') {
            s.counts.users += n;
            s.counts.disabledUsers += Number(r.disabled_users ?? 0);
            s.counts.enabledUsers = s.counts.users - s.counts.disabledUsers;
          } else if (r.object_class === 'group') {
            s.counts.groups += n;
          } else if (r.object_class === 'computer') {
            s.counts.computers += n;
          } else if (r.object_class === 'organizationalUnit') {
            s.counts.ous += n;
          }
        }

        for (const r of latestRes.recordset) {
          ensure(r.domain).lastRun = mapSyncRun(r);
        }
        for (const r of fullRes.recordset) {
          ensure(r.domain).lastFullRun = mapSyncRun(r);
        }

        return [...byDomain.values()].sort((a, b) => a.domain.localeCompare(b.domain));
      });
    },

    async listRecentSyncRuns(domain, limit = 20) {
      const safeLimit = Math.min(200, Math.max(1, Math.trunc(limit)));
      return client.withDb(async (_db, pool) => {
        const req = pool.request();
        req.input('limit', sql.Int, safeLimit);
        const where = domain
          ? (req.input('domain', sql.VarChar(253), cut(domain.toLowerCase(), 253)), 'WHERE domain = @domain')
          : '';
        const res = await req.query<DbAdSyncRun>(
          `SELECT TOP (@limit) ${AD_SYNC_RUN_COLS}
             FROM netops.ad_sync_run
            ${where}
            ORDER BY started_at DESC, finished_at DESC`,
        );
        return res.recordset.map(mapSyncRun);
      });
    },

    async listEffectiveGroupMembers(groupGuid, maxDepth = MAX_GROUP_NESTING_DEPTH) {
      const depth = Math.min(MAX_GROUP_NESTING_DEPTH, Math.max(1, Math.trunc(maxDepth)));
      return client.withDb(async (_db, pool) => {
        const req = pool.request();
        req.input('rootGuid', sql.VarChar(36), cut(groupGuid.toLowerCase(), 36));
        req.input('maxDepth', sql.Int, depth);
        // SQL Server 2012 遞迴 CTE:以 path + CHARINDEX 防止巢狀循環,深度上限 10(§5.2)
        const res = await req.query<{ member_guid: string; min_depth: number }>(`
          WITH member_cte AS (
            SELECT
              m.member_guid,
              1 AS depth,
              CAST('/' + @rootGuid + '/' + m.member_guid + '/' AS VARCHAR(MAX)) AS path
            FROM netops.ad_group_member m
            JOIN netops.ad_object o ON o.object_guid = m.member_guid AND o.deleted_at IS NULL
            WHERE m.group_guid = @rootGuid
              AND m.member_guid <> @rootGuid
            UNION ALL
            SELECT
              m.member_guid,
              c.depth + 1 AS depth,
              CAST(c.path + m.member_guid + '/' AS VARCHAR(MAX)) AS path
            FROM member_cte c
            JOIN netops.ad_group_member m ON m.group_guid = c.member_guid
            JOIN netops.ad_object o ON o.object_guid = m.member_guid AND o.deleted_at IS NULL
            WHERE c.depth < @maxDepth
              AND CHARINDEX('/' + m.member_guid + '/', c.path) = 0
          )
          SELECT member_guid, MIN(depth) AS min_depth
            FROM member_cte
           GROUP BY member_guid
           ORDER BY min_depth ASC, member_guid ASC
          OPTION (MAXRECURSION 100)
        `);
        return res.recordset.map((r) => ({ memberGuid: r.member_guid, minDepth: Number(r.min_depth) }));
      });
    },

    async listObjectChanges(objectGuid, limit = 100) {
      const safeLimit = Math.min(500, Math.max(1, Math.trunc(limit)));
      return client.withDb(async (_db, pool) => {
        const req = pool.request();
        req.input('guid', sql.VarChar(36), cut(objectGuid.toLowerCase(), 36));
        req.input('limit', sql.Int, safeLimit);
        const res = await req.query<DbAdObjectChange>(
          `SELECT TOP (@limit) id, occurred_at, domain, object_guid, object_class, change_type,
                  related_guid, changes, source, run_id
             FROM netops.ad_object_change
            WHERE object_guid = @guid OR related_guid = @guid
            ORDER BY occurred_at DESC, id DESC`,
        );
        return res.recordset.map(mapChange);
      });
    },

    async listRecentGroupChanges(filter = {}) {
      const safeLimit = Math.min(500, Math.max(1, Math.trunc(filter.limit ?? 200)));
      return client.withDb(async (_db, pool) => {
        const req = pool.request();
        req.input('limit', sql.Int, safeLimit);
        const conds = [`change_type IN ('member_add', 'member_remove')`];
        if (filter.domain) {
          req.input('domain', sql.VarChar(253), cut(filter.domain.toLowerCase(), 253));
          conds.push('domain = @domain');
        }
        if (filter.groupGuid) {
          req.input('groupGuid', sql.VarChar(36), cut(filter.groupGuid.toLowerCase(), 36));
          conds.push('object_guid = @groupGuid');
        }
        if (filter.since) {
          req.input('since', sql.DateTime2(3), filter.since);
          conds.push('occurred_at >= @since');
        }
        const res = await req.query<DbAdObjectChange>(
          `SELECT TOP (@limit) id, occurred_at, domain, object_guid, object_class, change_type,
                  related_guid, changes, source, run_id
             FROM netops.ad_object_change
            WHERE ${conds.join(' AND ')}
            ORDER BY occurred_at DESC, id DESC`,
        );
        return res.recordset.map(mapChange);
      });
    },

    async upsertVpnGroup(input) {
      return runTx(async (tx) => {
        const guid = cut(input.groupGuid.toLowerCase(), 36);
        const rulesJson = JSON.stringify(input.paRules);

        if (input.expectedVersion !== undefined) {
          let verBuf: Buffer;
          try {
            verBuf = rowVerFromHex(input.expectedVersion);
          } catch {
            throw new AppError(409, 'NETOPS_AD_VPN_GROUP_VERSION_CONFLICT', 'VPN 群組設定版本格式無效或已被更新');
          }
          const upd = new sql.Request(tx);
          upd.input('groupGuid', sql.VarChar(36), guid);
          upd.input('kind', sql.VarChar(16), input.kind);
          upd.input('paRules', sql.NVarChar(sql.MAX), rulesJson);
          upd.input('descMatches', sql.Bit, input.descMatchesPolicy);
          upd.input('note', sql.NVarChar(1000), cutOpt(input.note, 1000));
          upd.input('isManualKind', sql.Bit, input.isManualKind);
          upd.input('updatedAt', sql.DateTime2(3), input.updatedAt);
          upd.input('emp', sql.NVarChar(20), cutOpt(input.updatedByEmp, 20));
          upd.input('name', sql.NVarChar(50), cutOpt(input.updatedByName, 50));
          upd.input('rowVer', sql.VarBinary(8), verBuf);
          const res = await upd.query(`
            UPDATE netops.ad_vpn_group
               SET kind = @kind,
                   pa_rules = @paRules,
                   desc_matches_policy = @descMatches,
                   note = @note,
                   is_manual_kind = @isManualKind,
                   updated_at = @updatedAt,
                   updated_by_emp = @emp,
                   updated_by_name = @name
             WHERE group_guid = @groupGuid AND row_ver = @rowVer
          `);
          if ((res.rowsAffected[0] ?? 0) === 0) {
            throw new AppError(409, 'NETOPS_AD_VPN_GROUP_VERSION_CONFLICT', 'VPN 群組設定已被其他人更新,請重新載入');
          }
        } else {
          const req = new sql.Request(tx);
          req.input('groupGuid', sql.VarChar(36), guid);
          req.input('kind', sql.VarChar(16), input.kind);
          req.input('paRules', sql.NVarChar(sql.MAX), rulesJson);
          req.input('descMatches', sql.Bit, input.descMatchesPolicy);
          req.input('note', sql.NVarChar(1000), cutOpt(input.note, 1000));
          req.input('isManualKind', sql.Bit, input.isManualKind);
          req.input('updatedAt', sql.DateTime2(3), input.updatedAt);
          req.input('emp', sql.NVarChar(20), cutOpt(input.updatedByEmp, 20));
          req.input('name', sql.NVarChar(50), cutOpt(input.updatedByName, 50));
          await req.query(`
            UPDATE netops.ad_vpn_group
               SET kind = @kind,
                   pa_rules = @paRules,
                   desc_matches_policy = @descMatches,
                   note = @note,
                   is_manual_kind = @isManualKind,
                   updated_at = @updatedAt,
                   updated_by_emp = @emp,
                   updated_by_name = @name
             WHERE group_guid = @groupGuid;
            IF @@ROWCOUNT = 0
              INSERT INTO netops.ad_vpn_group (
                group_guid, kind, pa_rules, desc_matches_policy, note, is_manual_kind,
                updated_at, updated_by_emp, updated_by_name
              ) VALUES (
                @groupGuid, @kind, @paRules, @descMatches, @note, @isManualKind,
                @updatedAt, @emp, @name
              );
          `);
        }

        const sel = new sql.Request(tx);
        sel.input('groupGuid', sql.VarChar(36), guid);
        const rows = await sel.query<DbAdVpnGroup>(
          `SELECT group_guid, kind, pa_rules, desc_matches_policy, note, is_manual_kind,
                  updated_at, updated_by_emp, updated_by_name, row_ver
             FROM netops.ad_vpn_group
            WHERE group_guid = @groupGuid`,
        );
        return mapVpnGroup(rows.recordset[0]!);
      });
    },

    async getVpnGroup(groupGuid) {
      return client.withDb(async (_db, pool) => {
        const req = pool.request();
        req.input('groupGuid', sql.VarChar(36), cut(groupGuid.toLowerCase(), 36));
        const res = await req.query<DbAdVpnGroup>(
          `SELECT group_guid, kind, pa_rules, desc_matches_policy, note, is_manual_kind,
                  updated_at, updated_by_emp, updated_by_name, row_ver
             FROM netops.ad_vpn_group
            WHERE group_guid = @groupGuid`,
        );
        const row = res.recordset[0];
        return row ? mapVpnGroup(row) : null;
      });
    },

    async listVpnGroups(domain) {
      return client.withDb(async (_db, pool) => {
        const req = pool.request();
        const where = domain
          ? (req.input('domain', sql.VarChar(253), cut(domain.toLowerCase(), 253)), 'WHERE o.domain = @domain')
          : '';
        const res = await req.query<DbAdVpnGroup>(
          `SELECT v.group_guid, v.kind, v.pa_rules, v.desc_matches_policy, v.note, v.is_manual_kind,
                  v.updated_at, v.updated_by_emp, v.updated_by_name, v.row_ver
             FROM netops.ad_vpn_group v
             JOIN netops.ad_object o ON o.object_guid = v.group_guid
            ${where}
            ORDER BY o.sam ASC`,
        );
        return res.recordset.map(mapVpnGroup);
      });
    },
  };
}
