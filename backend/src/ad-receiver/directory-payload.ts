/**
 * AD 目錄快照上傳內容的解壓、驗證與屬性白名單再過濾(AO-2b;docs/AD-OBJECT-VPN-PLAN.md §4.3、§5.1 規則 1–3)。
 * 純函式,不依賴 Fastify / Redis:
 *   - 解 gzip 並以 zlib maxOutputLength 嚴格限制解壓後大小(防壓縮炸彈,§5.1 規則 1)
 *   - 依物件類別(user / group / computer / organizationalUnit)重建全新物件,白名單以外欄位一律丟棄
 *   - user.lockoutTime 保留三態:有效時間 / null(明確未鎖定) / 省略(不明,壞值亦省略,不轉 null;Q16)
 *   - 錯誤訊息絕不回傳或印出物件內容(姓名、部門、說明、DN)
 */
import { gunzipSync } from 'node:zlib';
import { parseIsoTime } from '../ingest/ad-rows.js';
import type { AdGroupScope, AdObjectClass, AdSyncKind } from '../infra/db/ad-directory.js';
import { PayloadError } from './payload.js';
import type { DcIdentity } from './tokens.js';

/** 壓縮前/壓縮後上限:Agent 單段 JSON ≤ 3 MB(MAX_SEGMENT_BYTES),receiver 壓縮 body 限 4 MB、解壓後限 8 MB */
export const DIRECTORY_COMPRESSED_LIMIT = 4 * 1024 * 1024;
export const DIRECTORY_MAX_DECOMPRESSED_BYTES = 8 * 1024 * 1024;
/** 單段物件上限(對齊 AO-1 MAX_SEGMENT_OBJECTS = 500) */
export const MAX_DIRECTORY_SEGMENT_OBJECTS = 500;
const MAX_SEGMENT_COUNT = 10_000;
const MAX_TOTAL_OBJECTS = 1_000_000;
const MAX_DN = 2048;
const MAX_TEXT = 1024;
const MAX_SHORT = 256;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const RUN_ID_RE = /^[A-Za-z0-9._:-]{1,80}$/;

const OBJECT_CLASSES = new Set<AdObjectClass>(['user', 'group', 'computer', 'organizationalUnit']);
const GROUP_SCOPES = new Set<AdGroupScope>(['builtinLocal', 'global', 'domainLocal', 'universal', 'unknown']);

/** 依物件類別的白名單欄位(對齊 ad-agent/src/directory/payload.rs 與企劃 §4.3) */
const COMMON_KEYS = ['objectGuid', 'objectClass', 'dn', 'name', 'description', 'whenCreated', 'whenChanged', 'usnChanged'] as const;
const ALLOWED_KEYS: Record<AdObjectClass, ReadonlySet<string>> = {
  user: new Set([
    ...COMMON_KEYS,
    'samAccountName',
    'userPrincipalName',
    'displayName',
    'department',
    'title',
    'mail',
    'flags',
    'lastLogonTimestamp',
    'pwdLastSet',
    'lockoutTime',
    'accountExpires',
    'memberOf',
  ]),
  group: new Set([...COMMON_KEYS, 'samAccountName', 'groupScope', 'groupSecurity', 'member', 'managedBy']),
  computer: new Set([
    ...COMMON_KEYS,
    'samAccountName',
    'flags',
    'lastLogonTimestamp',
    'dnsHostName',
    'operatingSystem',
    'operatingSystemVersion',
  ]),
  organizationalUnit: new Set([...COMMON_KEYS, 'ou', 'hasGpLink']),
};

export interface DirectorySyncEnvelope {
  kind: AdSyncKind;
  runId: string;
  snapshotId?: string;
  startedAt: string;
  namingContext: string;
  baseDn: string;
  dcDnsHostName: string;
  invocationId: string;
  usnFrom?: number;
  highestCommittedUsn: number;
  segment: number;
  segmentCount: number;
  totalObjects: number;
}

export interface DirectoryObjectFlags {
  disabled: boolean;
  passwordNeverExpires?: boolean;
  passwordNotRequired?: boolean;
}

export interface DirectoryStreamObject {
  objectGuid: string;
  objectClass: AdObjectClass;
  dn: string;
  name?: string;
  description?: string;
  whenCreated?: string;
  whenChanged?: string;
  usnChanged?: number;
  samAccountName?: string;
  userPrincipalName?: string;
  displayName?: string;
  department?: string;
  title?: string;
  mail?: string;
  flags?: DirectoryObjectFlags;
  lastLogonTimestamp?: string;
  pwdLastSet?: string;
  lockoutTime?: string | null;
  accountExpires?: string;
  memberOf?: string[];
  groupScope?: AdGroupScope;
  groupSecurity?: boolean;
  member?: string[];
  managedBy?: string;
  dnsHostName?: string;
  operatingSystem?: string;
  operatingSystemVersion?: string;
  ou?: string;
  hasGpLink?: boolean;
}

export interface DirectoryStreamMessage {
  schemaVersion: 1;
  computer: string;
  domain: string;
  agentVersion: string;
  receivedAt: string;
  sync: DirectorySyncEnvelope;
  objects: DirectoryStreamObject[];
}

export interface ParsedDirectorySegment {
  runId: string;
  kind: AdSyncKind;
  segment: number;
  segmentCount: number;
  objectCount: number;
  strippedFields: number;
  message: DirectoryStreamMessage;
  json: string;
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isNonNegInt = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;

function optStr(v: unknown, max: number): string | undefined {
  if (typeof v !== 'string') return undefined;
  const s = v.trim();
  if (!s) return undefined;
  return s.length > max ? s.slice(0, max) : s;
}

function optIso(v: unknown): string | undefined {
  if (typeof v !== 'string' || v.length > 40) return undefined;
  return parseIsoTime(v) !== null ? v : undefined;
}

function optDnList(v: unknown): string[] | undefined {
  if (!Array.isArray(v)) return undefined;
  const out: string[] = [];
  for (const item of v) {
    if (typeof item === 'string') {
      const s = item.trim();
      if (s) out.push(s.length > MAX_DN ? s.slice(0, MAX_DN) : s);
    }
  }
  return out;
}

/** 安全解壓 gzip(限制解壓後位元組上限,防壓縮炸彈;§5.1 規則 1) */
export function gunzipLimited(buf: Buffer, maxOutputBytes = DIRECTORY_MAX_DECOMPRESSED_BYTES): Buffer {
  try {
    return gunzipSync(buf, { maxOutputLength: maxOutputBytes });
  } catch (e) {
    const code = (e as NodeJS.ErrnoException)?.code;
    if (code === 'ERR_BUFFER_TOO_LARGE') {
      throw new PayloadError(413, 'NETOPS_AD_PAYLOAD_TOO_LARGE', '解壓縮後內容超過大小上限');
    }
    throw new PayloadError(400, 'NETOPS_AD_BAD_REQUEST', 'gzip 內容無法解壓縮');
  }
}

function parseSync(raw: unknown): DirectorySyncEnvelope {
  if (!isObj(raw)) throw new PayloadError(400, 'NETOPS_AD_BAD_REQUEST', '缺少 sync 物件');
  if (raw.kind !== 'full' && raw.kind !== 'incremental') {
    throw new PayloadError(400, 'NETOPS_AD_BAD_REQUEST', 'sync.kind 只能是 full 或 incremental');
  }
  const kind: AdSyncKind = raw.kind;
  if (typeof raw.runId !== 'string' || !RUN_ID_RE.test(raw.runId)) {
    throw new PayloadError(400, 'NETOPS_AD_BAD_REQUEST', 'sync.runId 格式錯誤');
  }
  let snapshotId: string | undefined;
  if (kind === 'full') {
    if (typeof raw.snapshotId !== 'string' || !RUN_ID_RE.test(raw.snapshotId)) {
      throw new PayloadError(400, 'NETOPS_AD_BAD_REQUEST', '完整快照缺少有效的 sync.snapshotId');
    }
    snapshotId = raw.snapshotId;
  }
  if (typeof raw.startedAt !== 'string' || raw.startedAt.length > 40 || parseIsoTime(raw.startedAt) === null) {
    throw new PayloadError(400, 'NETOPS_AD_BAD_REQUEST', 'sync.startedAt 必須是含時區的 ISO 8601');
  }
  const namingContext = optStr(raw.namingContext, 512);
  const baseDn = optStr(raw.baseDn, 512);
  const dcDnsHostName = optStr(raw.dcDnsHostName, 256);
  const invocationId = optStr(raw.invocationId, 64);
  if (!namingContext || !baseDn || !dcDnsHostName || !invocationId) {
    throw new PayloadError(400, 'NETOPS_AD_BAD_REQUEST', 'sync 缺少必要的網域或 DC 欄位');
  }
  let usnFrom: number | undefined;
  if (raw.usnFrom !== undefined) {
    if (!isNonNegInt(raw.usnFrom)) throw new PayloadError(400, 'NETOPS_AD_BAD_REQUEST', 'sync.usnFrom 格式錯誤');
    if (kind === 'incremental') usnFrom = raw.usnFrom;
  }
  if (!isNonNegInt(raw.highestCommittedUsn)) {
    throw new PayloadError(400, 'NETOPS_AD_BAD_REQUEST', 'sync.highestCommittedUsn 格式錯誤');
  }
  if (!isNonNegInt(raw.segmentCount) || raw.segmentCount < 1 || raw.segmentCount > MAX_SEGMENT_COUNT) {
    throw new PayloadError(400, 'NETOPS_AD_BAD_REQUEST', 'sync.segmentCount 範圍無效');
  }
  if (!isNonNegInt(raw.segment) || raw.segment < 1 || raw.segment > raw.segmentCount) {
    throw new PayloadError(400, 'NETOPS_AD_BAD_REQUEST', 'sync.segment 範圍無效');
  }
  if (!isNonNegInt(raw.totalObjects) || raw.totalObjects > MAX_TOTAL_OBJECTS) {
    throw new PayloadError(400, 'NETOPS_AD_BAD_REQUEST', 'sync.totalObjects 範圍無效');
  }

  return {
    kind,
    runId: raw.runId,
    ...(snapshotId !== undefined ? { snapshotId } : {}),
    startedAt: raw.startedAt,
    namingContext,
    baseDn,
    dcDnsHostName,
    invocationId,
    ...(usnFrom !== undefined ? { usnFrom } : {}),
    highestCommittedUsn: raw.highestCommittedUsn,
    segment: raw.segment,
    segmentCount: raw.segmentCount,
    totalObjects: raw.totalObjects,
  };
}

function sanitizeObject(raw: unknown, index: number): { obj: DirectoryStreamObject; stripped: number } {
  if (!isObj(raw)) throw new PayloadError(400, 'NETOPS_AD_BAD_REQUEST', `objects[${index}] 必須是物件`);
  if (typeof raw.objectGuid !== 'string' || !UUID_RE.test(raw.objectGuid)) {
    throw new PayloadError(400, 'NETOPS_AD_BAD_REQUEST', `objects[${index}].objectGuid 格式錯誤`);
  }
  if (typeof raw.objectClass !== 'string' || !OBJECT_CLASSES.has(raw.objectClass as AdObjectClass)) {
    throw new PayloadError(400, 'NETOPS_AD_BAD_REQUEST', `objects[${index}].objectClass 不支援`);
  }
  const objectClass = raw.objectClass as AdObjectClass;
  const dn = optStr(raw.dn, MAX_DN);
  if (!dn) throw new PayloadError(400, 'NETOPS_AD_BAD_REQUEST', `objects[${index}].dn 不可為空`);

  const allowed = ALLOWED_KEYS[objectClass];
  let stripped = 0;
  for (const key of Object.keys(raw)) {
    if (!allowed.has(key)) stripped++;
  }

  // 只從白名單建立全新物件,絕不展開 raw
  const obj: DirectoryStreamObject = {
    objectGuid: raw.objectGuid.toLowerCase(),
    objectClass,
    dn,
  };

  const name = optStr(raw.name, MAX_SHORT);
  if (name !== undefined) obj.name = name;
  const description = optStr(raw.description, MAX_TEXT);
  if (description !== undefined) obj.description = description;
  const whenCreated = optIso(raw.whenCreated);
  if (whenCreated !== undefined) obj.whenCreated = whenCreated;
  const whenChanged = optIso(raw.whenChanged);
  if (whenChanged !== undefined) obj.whenChanged = whenChanged;
  if (isNonNegInt(raw.usnChanged)) obj.usnChanged = raw.usnChanged;

  if (objectClass === 'user' || objectClass === 'group' || objectClass === 'computer') {
    const sam = optStr(raw.samAccountName, MAX_SHORT);
    if (sam !== undefined) obj.samAccountName = sam;
  }

  if (objectClass === 'user') {
    const upn = optStr(raw.userPrincipalName, MAX_SHORT);
    if (upn !== undefined) obj.userPrincipalName = upn;
    const displayName = optStr(raw.displayName, MAX_SHORT);
    if (displayName !== undefined) obj.displayName = displayName;
    const department = optStr(raw.department, MAX_SHORT);
    if (department !== undefined) obj.department = department;
    const title = optStr(raw.title, MAX_SHORT);
    if (title !== undefined) obj.title = title;
    const mail = optStr(raw.mail, MAX_SHORT);
    if (mail !== undefined) obj.mail = mail;

    if (isObj(raw.flags)) {
      for (const fk of Object.keys(raw.flags)) {
        if (fk !== 'disabled' && fk !== 'passwordNeverExpires' && fk !== 'passwordNotRequired') stripped++;
      }
      if (typeof raw.flags.disabled === 'boolean') {
        const flags: DirectoryObjectFlags = { disabled: raw.flags.disabled };
        if (typeof raw.flags.passwordNeverExpires === 'boolean') flags.passwordNeverExpires = raw.flags.passwordNeverExpires;
        if (typeof raw.flags.passwordNotRequired === 'boolean') flags.passwordNotRequired = raw.flags.passwordNotRequired;
        obj.flags = flags;
      }
    }

    const lastLogon = optIso(raw.lastLogonTimestamp);
    if (lastLogon !== undefined) obj.lastLogonTimestamp = lastLogon;
    const pwdLastSet = optIso(raw.pwdLastSet);
    if (pwdLastSet !== undefined) obj.pwdLastSet = pwdLastSet;

    // Q16 三態保留:null 明確保留(未鎖定);有效 ISO 時間保留;缺省或壞值省略(不明,不當未鎖定)
    if (Object.prototype.hasOwnProperty.call(raw, 'lockoutTime')) {
      if (raw.lockoutTime === null) {
        obj.lockoutTime = null;
      } else {
        const lt = optIso(raw.lockoutTime);
        if (lt !== undefined) obj.lockoutTime = lt;
      }
    }

    const expires = optIso(raw.accountExpires);
    if (expires !== undefined) obj.accountExpires = expires;
    const memberOf = optDnList(raw.memberOf);
    if (memberOf !== undefined) obj.memberOf = memberOf;
  } else if (objectClass === 'group') {
    if (typeof raw.groupScope === 'string' && GROUP_SCOPES.has(raw.groupScope as AdGroupScope)) {
      obj.groupScope = raw.groupScope as AdGroupScope;
    }
    if (typeof raw.groupSecurity === 'boolean') obj.groupSecurity = raw.groupSecurity;
    const member = optDnList(raw.member);
    if (member !== undefined) obj.member = member;
    const managedBy = optStr(raw.managedBy, MAX_DN);
    if (managedBy !== undefined) obj.managedBy = managedBy;
  } else if (objectClass === 'computer') {
    if (isObj(raw.flags)) {
      for (const fk of Object.keys(raw.flags)) {
        if (fk !== 'disabled') stripped++;
      }
      if (typeof raw.flags.disabled === 'boolean') obj.flags = { disabled: raw.flags.disabled };
    }
    const lastLogon = optIso(raw.lastLogonTimestamp);
    if (lastLogon !== undefined) obj.lastLogonTimestamp = lastLogon;
    const dnsHostName = optStr(raw.dnsHostName, MAX_SHORT);
    if (dnsHostName !== undefined) obj.dnsHostName = dnsHostName;
    const os = optStr(raw.operatingSystem, MAX_SHORT);
    if (os !== undefined) obj.operatingSystem = os;
    const osVer = optStr(raw.operatingSystemVersion, 128);
    if (osVer !== undefined) obj.operatingSystemVersion = osVer;
  } else if (objectClass === 'organizationalUnit') {
    const ou = optStr(raw.ou, MAX_SHORT);
    if (ou !== undefined) obj.ou = ou;
    if (typeof raw.hasGpLink === 'boolean') obj.hasGpLink = raw.hasGpLink;
  }

  return { obj, stripped };
}

/** POST /ad/v1/directory(已通過 checkIdentity)→ 白名單過濾後的 Stream 訊息 */
export function parseDirectoryPayload(
  body: Record<string, unknown>,
  dc: DcIdentity,
  now = Date.now(),
): ParsedDirectorySegment {
  if (body.schemaVersion !== 1) {
    throw new PayloadError(400, 'NETOPS_AD_BAD_REQUEST', '不支援的 schemaVersion(僅支援 1)');
  }
  if (body.agentVersion !== undefined && (typeof body.agentVersion !== 'string' || body.agentVersion.length > 32)) {
    throw new PayloadError(400, 'NETOPS_AD_BAD_REQUEST', 'agentVersion 格式錯誤');
  }
  const agentVersion = (body.agentVersion as string | undefined) ?? '';
  const sync = parseSync(body.sync);
  if (!Array.isArray(body.objects)) {
    throw new PayloadError(400, 'NETOPS_AD_BAD_REQUEST', '缺少 objects 陣列');
  }
  if (body.objects.length > MAX_DIRECTORY_SEGMENT_OBJECTS) {
    throw new PayloadError(400, 'NETOPS_AD_TOO_MANY_OBJECTS', `單段最多 ${MAX_DIRECTORY_SEGMENT_OBJECTS} 筆物件`);
  }

  const objects: DirectoryStreamObject[] = [];
  let strippedFields = 0;
  for (let i = 0; i < body.objects.length; i++) {
    const { obj, stripped } = sanitizeObject(body.objects[i], i);
    objects.push(obj);
    strippedFields += stripped;
  }

  const message: DirectoryStreamMessage = {
    schemaVersion: 1,
    computer: dc.computer,
    domain: dc.domain,
    agentVersion,
    receivedAt: new Date(now).toISOString(),
    sync,
    objects,
  };

  return {
    runId: sync.runId,
    kind: sync.kind,
    segment: sync.segment,
    segmentCount: sync.segmentCount,
    objectCount: objects.length,
    strippedFields,
    message,
    json: JSON.stringify(message),
  };
}
