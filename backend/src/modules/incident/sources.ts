/**
 * 事件單來源擴充介面與白名單清理(docs/INCIDENT-REPORT-PLAN.md §3.3、§3.4、§3.7)。
 * 之後新增資料來源(交換器、RustIt、V-c 偵測告警)只需在此註冊一筆 IncidentSource,不改事件單主程式。
 */
import { AppError } from '../../errors.js';

export const INCIDENT_SEVERITIES = ['critical', 'high', 'medium', 'low'] as const;
export type IncidentSeverity = (typeof INCIDENT_SEVERITIES)[number];

export const INCIDENT_CATEGORIES = [
  'threat',
  'scan',
  'bruteforce',
  'lockout',
  'privilege',
  'policy',
  'abnormal-traffic',
  'other',
] as const;
export type IncidentCategory = (typeof INCIDENT_CATEGORIES)[number];

export const INCIDENT_STATUSES = ['open', 'investigating', 'resolved', 'false-positive'] as const;
export type IncidentStatus = (typeof INCIDENT_STATUSES)[number];

export const INCIDENT_ROOT_CAUSES = [
  'external-attack',
  'internal-device',
  'user-action',
  'misconfiguration',
  'false-positive',
  'other',
] as const;
export type IncidentRootCause = (typeof INCIDENT_ROOT_CAUSES)[number];

export const INCIDENT_ENTRY_TYPES = ['note', 'action', 'status', 'assign', 'evidence', 'reopen'] as const;
export type IncidentEntryType = (typeof INCIDENT_ENTRY_TYPES)[number];

export const INCIDENT_KEY_TYPES = ['ip', 'account', 'threat', 'host', 'serial', 'group', 'kb'] as const;
export type IncidentKeyType = (typeof INCIDENT_KEY_TYPES)[number];

export const MAX_LOG_SNAPSHOT_ROWS = 200;
export const MAX_EVIDENCE_BYTES = 256 * 1024;
const MAX_NESTED_DEPTH = 3;

export interface IncidentKeyItem {
  type: IncidentKeyType;
  value: string;
}

export interface IncidentSource {
  code: string;
  label: string;
  kinds: readonly string[];
  /** 白名單欄位、去掉不該存的欄位(例 AD message 全文,含巢狀物件)與超過 200 筆的 log */
  sanitize(kind: string, data: unknown): Record<string, unknown>;
  /** 抽出用於「同來源未結案事件單」比對的關鍵對象 */
  keysOf(kind: string, data: unknown): IncidentKeyItem[];
  /** 抽出證據的事件發生時間範圍(ISO 8601 UTC) */
  eventRange(kind: string, data: unknown): { from?: string; to?: string };
}

function asObj(v: unknown): Record<string, unknown> {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

function isPrimitive(v: unknown): v is string | number | boolean | null {
  return v === null || typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean';
}

/** 禁止出現在任何巢狀層級的欄位名稱(M2:防 AD message 全文繞過白名單) */
const FORBIDDEN_NESTED_KEY = /(?:^|_)message$|^raw(?:message)?$|^fullmessage$|^xml$/i;

/** 遞迴清理 query / stats 等巢狀物件:只保留基本型別、限制深度、一律刪除 message 類欄位 */
function sanitizeNested(val: unknown, depth = 0): unknown {
  if (isPrimitive(val)) return val;
  if (depth >= MAX_NESTED_DEPTH) return undefined;
  if (Array.isArray(val)) {
    const out: unknown[] = [];
    for (const item of val) {
      const cleaned = sanitizeNested(item, depth + 1);
      if (cleaned !== undefined) out.push(cleaned);
    }
    return out;
  }
  if (typeof val === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
      if (FORBIDDEN_NESTED_KEY.test(k) || v === undefined) continue;
      const cleaned = sanitizeNested(v, depth + 1);
      if (cleaned !== undefined) out[k] = cleaned;
    }
    return out;
  }
  return undefined;
}

/** 列(logs / events)內欄位只接受基本型別(string / number / boolean / null),物件或陣列一律丟棄(M2) */
function pickAllowedPrimitives(src: Record<string, unknown>, allowed: ReadonlySet<string>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(src)) {
    if (!allowed.has(k) || !isPrimitive(v)) continue;
    out[k] = v;
  }
  return out;
}

/** 頂層欄位:query / stats 走遞迴清理(刪除 message、限深度),其餘只接受基本型別 */
function pickTopAllowed(src: Record<string, unknown>, allowed: ReadonlySet<string>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(src)) {
    if (!allowed.has(k) || v === undefined) continue;
    if (k === 'query' || k === 'stats') {
      const cleaned = sanitizeNested(v, 0);
      if (cleaned !== undefined) out[k] = cleaned;
    } else if (isPrimitive(v)) {
      out[k] = v;
    }
  }
  return out;
}

const DATE_ONLY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
/** 有日期與時間但沒有時區(例 "2026-12-05 10:00:00"、"2026-12-05T10:00") */
const NAIVE_DATETIME_RE = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?$/;

/**
 * P4(2026-12-11 驗收):查詢日期一律以台灣時間(+08:00)解讀
 *   - "YYYY-MM-DD":起點為當天 00:00:00.000 +08:00,終點為當天 23:59:59.999 +08:00(結束日含整天)
 *   - 沒有時區的日期時間視為 +08:00;有 Z / ±hh:mm 的照原樣
 * 原本 Date.parse('2026-12-05') 會當成 UTC 午夜,事件單顯示成 12/05 08:00 ~ 12/11 08:00。
 */
export function parseTaipeiTimeRange(v: unknown): { start: number; end: number } | null {
  if (typeof v !== 'string' || !v.trim()) return null;
  const t = v.trim();
  if (DATE_ONLY_RE.test(t)) {
    const start = Date.parse(`${t}T00:00:00.000+08:00`);
    if (!Number.isFinite(start)) return null;
    return { start, end: start + 86_400_000 - 1 };
  }
  const ms = NAIVE_DATETIME_RE.test(t) ? Date.parse(`${t.replace(' ', 'T')}+08:00`) : Date.parse(t);
  return Number.isFinite(ms) ? { start: ms, end: ms } : null;
}

function collectRangeFromObjects(objs: Record<string, unknown>[], timeKeys: readonly string[]): { from?: string; to?: string } {
  let min = Infinity;
  let max = -Infinity;
  for (const o of objs) {
    for (const k of timeKeys) {
      const r = parseTaipeiTimeRange(o[k]);
      if (r !== null) {
        if (r.start < min) min = r.start;
        if (r.end > max) max = r.end;
      }
    }
  }
  if (!Number.isFinite(min)) return {};
  return { from: new Date(min).toISOString(), to: new Date(max).toISOString() };
}

function dedupeKeys(items: IncidentKeyItem[]): IncidentKeyItem[] {
  const seen = new Set<string>();
  const out: IncidentKeyItem[] = [];
  for (const it of items) {
    const val = it.value.trim();
    if (!val) continue;
    const norm = val.length > 200 ? val.slice(0, 200) : val;
    const k = `${it.type}:${norm.toLowerCase()}`;
    if (seen.has(k)) continue;
    seen.add(k);
    out.push({ type: it.type, value: norm });
  }
  return out;
}

function strVal(v: unknown): string | null {
  return typeof v === 'string' && v.trim() ? v.trim() : null;
}

/** 判斷是否為內網 / 本機保留 IPv4(審查建議 1:dst 為內部伺服器時不列入 key,避免 open-by-key 誤聚) */
function isPrivateIpv4(ip: string): boolean {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ip);
  if (!m) return false;
  const a = Number(m[1]);
  const b = Number(m[2]);
  if (a === 10 || a === 127) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 169 && b === 254) return true;
  return false;
}

// ===== PA-560 白名單(§3.4)=====
const PA_ROW_FIELDS = new Set([
  'time',
  'receiveTime',
  'generatedTime',
  'type',
  'subtype',
  'src',
  'dst',
  'srcIp',
  'dstIp',
  'sport',
  'dport',
  'srcPort',
  'dstPort',
  'srcName',
  'dstName',
  'srcDept',
  'dstDept',
  'app',
  'rule',
  'action',
  'threat',
  'threatName',
  'threatId',
  'severity',
  'count',
  'seqno',
  'sessionid',
  'sessionId',
  'country',
  'srcCountry',
  'dstCountry',
  'direction',
  'bytes',
  'packets',
  'ip',
  'name',
  'dept',
  'device',
]);

const PA_TOP_FIELDS = new Set([
  ...PA_ROW_FIELDS,
  'from',
  'to',
  'query',
  'stats',
  'totalCount',
  'truncated',
]);

function sanitizeList(
  raw: Record<string, unknown>,
  listKey: 'logs' | 'events',
  rowAllowed: ReadonlySet<string>,
  topAllowed: ReadonlySet<string>,
): Record<string, unknown> {
  const out = pickTopAllowed(raw, topAllowed);
  const arr = raw[listKey];
  if (Array.isArray(arr)) {
    const totalCount = typeof raw.totalCount === 'number' && raw.totalCount >= arr.length ? raw.totalCount : arr.length;
    const truncated = arr.length > MAX_LOG_SNAPSHOT_ROWS || raw.truncated === true;
    out[listKey] = arr.slice(0, MAX_LOG_SNAPSHOT_ROWS).map((row) => pickAllowedPrimitives(asObj(row), rowAllowed));
    out.totalCount = totalCount;
    if (truncated) out.truncated = true;
  }
  return out;
}

const paSource: IncidentSource = {
  code: 'pa',
  label: '防火牆 PA-560',
  kinds: ['log', 'threat', 'ip', 'slice', 'stat'],
  sanitize(_kind, data) {
    return sanitizeList(asObj(data), 'logs', PA_ROW_FIELDS, PA_TOP_FIELDS);
  },
  keysOf(_kind, data) {
    const o = asObj(data);
    const rows = Array.isArray(o.logs) ? o.logs.map(asObj) : [];
    const all = [o, ...rows];
    const keys: IncidentKeyItem[] = [];
    for (const r of all) {
      for (const f of ['ip', 'src', 'srcIp'] as const) {
        const v = strVal(r[f]);
        if (v) keys.push({ type: 'ip', value: v });
      }
      // 審查建議 1:dst / dstIp 只在外部 IP 時納入 key,避免內部伺服器(DC / 檔案伺服器)造成 open-by-key 誤判
      for (const f of ['dst', 'dstIp'] as const) {
        const v = strVal(r[f]);
        if (v && !isPrivateIpv4(v)) keys.push({ type: 'ip', value: v });
      }
      for (const f of ['threat', 'threatName'] as const) {
        const v = strVal(r[f]);
        if (v) keys.push({ type: 'threat', value: v });
      }
    }
    return dedupeKeys(keys);
  },
  eventRange(_kind, data) {
    const o = asObj(data);
    const rows = Array.isArray(o.logs) ? o.logs.map(asObj) : [];
    return collectRangeFromObjects([o, ...rows], ['from', 'to', 'time', 'receiveTime', 'generatedTime']);
  },
};

// ===== AD 網域白名單(§3.4:絕不存 message 全文,含巢狀物件)=====
const AD_ROW_FIELDS = new Set([
  'time',
  'eventId',
  'channel',
  'account',
  'targetAccount',
  'actor',
  'name',
  'dept',
  'deptCode',
  'srcIp',
  'ip',
  'workstation',
  'host',
  'computer',
  'dc',
  'dcDomain',
  'domain',
  'reason',
  'status',
  'subStatus',
  'failureCount',
  'count',
  'group',
  'privileged',
]);

const AD_TOP_FIELDS = new Set([
  ...AD_ROW_FIELDS,
  'from',
  'to',
  'query',
  'stats',
  'totalCount',
  'truncated',
]);

const adSource: IncidentSource = {
  code: 'ad',
  label: 'AD 網域',
  kinds: ['log', 'account', 'ip', 'slice', 'stat'],
  sanitize(_kind, data) {
    const raw = asObj(data);
    const listKey = Array.isArray(raw.events) ? 'events' : 'logs';
    return sanitizeList(raw, listKey, AD_ROW_FIELDS, AD_TOP_FIELDS);
  },
  keysOf(_kind, data) {
    const o = asObj(data);
    const rows = Array.isArray(o.events) ? o.events.map(asObj) : Array.isArray(o.logs) ? o.logs.map(asObj) : [];
    const all = [o, ...rows];
    const keys: IncidentKeyItem[] = [];
    for (const r of all) {
      for (const f of ['account', 'targetAccount'] as const) {
        const v = strVal(r[f]);
        if (v) keys.push({ type: 'account', value: v });
      }
      for (const f of ['srcIp', 'ip'] as const) {
        const v = strVal(r[f]);
        if (v) keys.push({ type: 'ip', value: v });
      }
      for (const f of ['workstation', 'host', 'computer'] as const) {
        const v = strVal(r[f]);
        if (v) keys.push({ type: 'host', value: v });
      }
    }
    return dedupeKeys(keys);
  },
  eventRange(_kind, data) {
    const o = asObj(data);
    const rows = Array.isArray(o.events) ? o.events.map(asObj) : Array.isArray(o.logs) ? o.logs.map(asObj) : [];
    return collectRangeFromObjects([o, ...rows], ['from', 'to', 'time']);
  },
};

// ===== SmartIT 端點電腦白名單(SI-5 方案 B:只存電腦與更新合規快照,不存原始 log、序號金鑰或密碼)=====
const ENDPOINT_FIELDS = new Set([
  'serial',
  'computerName',
  'ip',
  'account',
  'employeeId',
  'userName',
  'department',
  'osProduct',
  'osVersion',
  'osBuild',
  'supportEnd',
  'estimated',
  'lastOsUpdate',
  'daysSinceUpdate',
  'status',
  'statusLabel',
  'osFailed',
  'esuLikely',
  'agentLastCheckAt',
  'agentStale',
  'auditAt',
  'inventoryStale',
  'markKind',
  'markNote',
  'markUntil',
  'capturedAt',
  'from',
  'to',
  'query',
  'stats',
]);

const endpointSource: IncidentSource = {
  code: 'endpoint',
  label: 'SmartIT 端點電腦',
  kinds: ['endpoint', 'winupdate'],
  sanitize(_kind, data) {
    return pickTopAllowed(asObj(data), ENDPOINT_FIELDS);
  },
  keysOf(_kind, data) {
    const o = asObj(data);
    const keys: IncidentKeyItem[] = [];
    const serial = strVal(o.serial);
    if (serial) keys.push({ type: 'serial', value: serial });
    const host = strVal(o.computerName);
    if (host) keys.push({ type: 'host', value: host });
    return dedupeKeys(keys);
  },
  eventRange(_kind, data) {
    return collectRangeFromObjects([asObj(data)], ['from', 'to', 'capturedAt', 'agentLastCheckAt']);
  },
};

// ===== AD 網域物件 / VPN 權限盤點白名單(AO-4 V4;docs/AD-OBJECT-VPN-PLAN.md §6 V4、§11 Q17:絕不存 description 明文或 message)=====
const AD_OBJECT_FIELDS = new Set([
  'objectGuid',
  'domain',
  'objectClass',
  'sam',
  'account',
  'accountRaw',
  'displayName',
  'name',
  'department',
  'ouPath',
  'group',
  'groupGuid',
  'groupName',
  'groupKind',
  'rule',
  'action',
  'mappingName',
  'memberCount',
  'checkType',
  'reason',
  'classification',
  'detectedDomain',
  'status',
  'region',
  'publicIp',
  'machine',
  'computerName',
  'serial',
  'lastLogonAt',
  'lastVpnLoginAt',
  'lastBlockedAt',
  'agentLastCheckAt',
  'inactiveDays',
  'sessionsCount',
  'disabled',
  'expired',
  'resignedOu',
  'from',
  'to',
]);

/** S5:ad-object 來源的 query / stats 子鍵白名單(嚴格排除 description、q、message 等任意自由文字) */
const AD_OBJECT_QUERY_KEYS = new Set([
  'domain',
  'objectClass',
  'ouPath',
  'flag',
  'staleDays',
  'inactiveDays',
  'from',
  'to',
  'group',
  'groupGuid',
]);

const AD_OBJECT_STATS_KEYS = new Set([
  'total',
  'count',
  'memberCount',
  'activeMemberCount',
  'inactive90dCount',
  'sessionsCount',
  'totalHours',
  'inactiveDays',
  'staleDays',
]);

const adObjectSource: IncidentSource = {
  code: 'ad-object',
  label: 'AD 網域物件 / VPN 權限',
  kinds: ['account', 'group', 'vpn-review', 'health-check'],
  sanitize(_kind, data) {
    const raw = asObj(data);
    const out = pickAllowedPrimitives(raw, AD_OBJECT_FIELDS);
    if (Array.isArray(raw.groups)) {
      out.groups = raw.groups
        .filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
        .slice(0, 50);
    }
    if (raw.query && typeof raw.query === 'object' && !Array.isArray(raw.query)) {
      const cleanedQuery = pickAllowedPrimitives(asObj(raw.query), AD_OBJECT_QUERY_KEYS);
      if (Object.keys(cleanedQuery).length > 0) out.query = cleanedQuery;
    }
    if (raw.stats && typeof raw.stats === 'object' && !Array.isArray(raw.stats)) {
      const cleanedStats = pickAllowedPrimitives(asObj(raw.stats), AD_OBJECT_STATS_KEYS);
      if (Object.keys(cleanedStats).length > 0) out.stats = cleanedStats;
    }
    return out;
  },
  keysOf(_kind, data) {
    const o = asObj(data);
    const keys: IncidentKeyItem[] = [];
    for (const f of ['account', 'sam'] as const) {
      const v = strVal(o[f]);
      if (v) keys.push({ type: 'account', value: v.toUpperCase() });
    }
    for (const f of ['group', 'groupName'] as const) {
      const v = strVal(o[f]);
      if (v) keys.push({ type: 'group', value: v });
    }
    if (Array.isArray(o.groups)) {
      for (const g of o.groups.slice(0, 20)) {
        const v = strVal(g);
        if (v) keys.push({ type: 'group', value: v });
      }
    }
    for (const f of ['machine', 'computerName'] as const) {
      const host = strVal(o[f]);
      if (host) keys.push({ type: 'host', value: host });
    }
    const serial = strVal(o.serial);
    if (serial) keys.push({ type: 'serial', value: serial });
    const ip = strVal(o.publicIp);
    if (ip && !isPrivateIpv4(ip)) keys.push({ type: 'ip', value: ip });
    return dedupeKeys(keys);
  },
  eventRange(_kind, data) {
    return collectRangeFromObjects([asObj(data)], ['from', 'to', 'lastVpnLoginAt', 'lastLogonAt']);
  },
};

// ===== Windows 更新 KB 目錄白名單(KB-1b;docs/WINUPDATE-KB-PLAN.md §6.2:不含使用者姓名與個資)=====
const WINUPDATE_FIELDS = new Set([
  'kb',
  'title',
  'category',
  'isLcu',
  'publishedAt',
  'maxSeverity',
  'cveCount',
  'status',
  'previousStatus',
  'reason',
  'until',
  'installedCount',
  'neededCount',
  'failedCount',
  'knownIssueCount',
  'issueId',
  'issueTitle',
  'issueStatus',
  'sourceUrl',
  'from',
  'to',
  'query',
  'stats',
]);

const winupdateSource: IncidentSource = {
  code: 'winupdate',
  label: 'Windows 更新',
  kinds: ['kb', 'known-issue'],
  sanitize(_kind, data) {
    return pickTopAllowed(asObj(data), WINUPDATE_FIELDS);
  },
  keysOf(_kind, data) {
    const o = asObj(data);
    const keys: IncidentKeyItem[] = [];
    const kb = strVal(o.kb);
    if (kb) keys.push({ type: 'kb', value: kb.toUpperCase() });
    return dedupeKeys(keys);
  },
  eventRange(_kind, data) {
    return collectRangeFromObjects([asObj(data)], ['from', 'to', 'publishedAt']);
  },
};

// ===== 群暉 NAS Syslog 白名單(NS-8 / NS-10;docs/NAS-SYSLOG-PLAN.md §6.4:絕不存完整路徑 path / pathTo / fname、message 原文與非姓名個資 mail / phone / dn,含巢狀物件)=====
const NAS_FORBIDDEN_NESTED_KEY = /(?:^|_)message$|^raw(?:message)?$|^fullmessage$|^xml$|^path(?:_?to)?$|^fname$|^fullpath$|^filepath$|^mail$|^email$|^phone$|^mobile$|^telephone$|^dn$|^distinguishedname$/i;

function sanitizeNasNested(val: unknown, depth = 0): unknown {
  if (isPrimitive(val)) return val;
  if (depth >= MAX_NESTED_DEPTH) return undefined;
  if (Array.isArray(val)) {
    const out: unknown[] = [];
    for (const item of val.slice(0, 50)) {
      const cleaned = sanitizeNasNested(item, depth + 1);
      if (cleaned !== undefined) out.push(cleaned);
    }
    return out;
  }
  if (typeof val === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
      if (NAS_FORBIDDEN_NESTED_KEY.test(k) || v === undefined) continue;
      const cleaned = sanitizeNasNested(v, depth + 1);
      if (cleaned !== undefined) out[k] = cleaned;
    }
    return out;
  }
  return undefined;
}

const NAS_ROW_FIELDS = new Set([
  'time',
  'host',
  'category',
  'action',
  'protocol',
  'eventId',
  'account',
  'accountType',
  'isAdmin',
  'srcIp',
  'ip',
  'share',
  'target',
  'result',
  'ext',
  'extTo',
  'isDir',
  'sensitive',
  'count',
  'opCount',
  'uniqPaths',
  'uniqDirs',
  'extChanged',
]);

const NAS_TOP_FIELDS = new Set([
  ...NAS_ROW_FIELDS,
  'key',
  'rule',
  'ruleId',
  'title',
  'severity',
  'subjectType',
  'subject',
  'threshold',
  'window',
  'summary',
  'firstAt',
  'lastAt',
  'from',
  'to',
  'totalCount',
  'truncated',
  'dataComplete',
]);

const nasSource: IncidentSource = {
  code: 'nas',
  label: '群暉 NAS',
  kinds: ['finding', 'events', 'file-activity'],
  sanitize(_kind, data) {
    const raw = asObj(data);
    const out = pickAllowedPrimitives(raw, NAS_TOP_FIELDS);
    for (const nk of ['query', 'stats', 'evidenceSummary', 'correlation'] as const) {
      if (raw[nk] !== undefined && raw[nk] !== null && typeof raw[nk] === 'object') {
        const cleaned = sanitizeNasNested(raw[nk], 0);
        if (cleaned !== undefined) out[nk] = cleaned;
      }
    }
    const listKey = Array.isArray(raw.events) ? 'events' : Array.isArray(raw.activities) ? 'activities' : null;
    if (listKey) {
      const arr = raw[listKey] as unknown[];
      const totalCount = typeof raw.totalCount === 'number' && raw.totalCount >= arr.length ? raw.totalCount : arr.length;
      const truncated = arr.length > MAX_LOG_SNAPSHOT_ROWS || raw.truncated === true;
      out[listKey] = arr.slice(0, MAX_LOG_SNAPSHOT_ROWS).map((row) => pickAllowedPrimitives(asObj(row), NAS_ROW_FIELDS));
      out.totalCount = totalCount;
      if (truncated) out.truncated = true;
    }
    return out;
  },
  keysOf(_kind, data) {
    const o = asObj(data);
    const rows = Array.isArray(o.events)
      ? o.events.map(asObj)
      : Array.isArray(o.activities)
        ? o.activities.map(asObj)
        : [];
    const all = [o, ...rows];
    const keys: IncidentKeyItem[] = [];
    for (const r of all) {
      const acc = strVal(r.account);
      if (acc) keys.push({ type: 'account', value: acc });
      for (const f of ['srcIp', 'ip'] as const) {
        const v = strVal(r[f]);
        if (v) keys.push({ type: 'ip', value: v });
      }
      const host = strVal(r.host);
      if (host && host !== 'AD(NQ17)') keys.push({ type: 'host', value: host });
    }
    // 備註:共用資料夾(share)保留在 sanitizedData 中;因現有 INCIDENT_KEY_TYPES 無 'share' 型別,依 NS-8 指示不自行新增型別
    return dedupeKeys(keys);
  },
  eventRange(_kind, data) {
    const o = asObj(data);
    const rows = Array.isArray(o.events)
      ? o.events.map(asObj)
      : Array.isArray(o.activities)
        ? o.activities.map(asObj)
        : [];
    return collectRangeFromObjects([o, ...rows], ['from', 'to', 'firstAt', 'lastAt', 'time']);
  },
};

const SOURCES = new Map<string, IncidentSource>([
  [paSource.code, paSource],
  [adSource.code, adSource],
  [endpointSource.code, endpointSource],
  [adObjectSource.code, adObjectSource],
  [winupdateSource.code, winupdateSource],
  [nasSource.code, nasSource],
]);

export function getIncidentSource(code: string): IncidentSource {
  const s = SOURCES.get(code);
  if (!s) throw new AppError(400, 'NETOPS_INCIDENT_SOURCE_UNKNOWN', `不支援的事件來源:${code}`);
  return s;
}

export function listIncidentSources(): { code: string; label: string; kinds: readonly string[] }[] {
  return [...SOURCES.values()].map((s) => ({ code: s.code, label: s.label, kinds: s.kinds }));
}

export function prepareEvidencePayload(input: {
  source: string;
  kind: string;
  data: unknown;
  eventFrom?: string | null;
  eventTo?: string | null;
}): {
  sanitizedData: Record<string, unknown>;
  serializedData: string;
  keys: IncidentKeyItem[];
  eventFrom: string | null;
  eventTo: string | null;
} {
  const src = getIncidentSource(input.source);
  if (!src.kinds.includes(input.kind)) {
    throw new AppError(400, 'VALIDATION_FAILED', `來源 ${src.code} 不支援證據種類 ${input.kind}`);
  }
  const sanitizedData = src.sanitize(input.kind, input.data);
  const serializedData = JSON.stringify(sanitizedData);
  if (Buffer.byteLength(serializedData, 'utf8') > MAX_EVIDENCE_BYTES) {
    throw new AppError(413, 'NETOPS_INCIDENT_TOO_LARGE', `單一證據快照超過上限(${MAX_EVIDENCE_BYTES / 1024} KB)`);
  }
  const derivedRange = src.eventRange(input.kind, sanitizedData);
  return {
    sanitizedData,
    serializedData,
    keys: src.keysOf(input.kind, sanitizedData),
    eventFrom: input.eventFrom ?? derivedRange.from ?? null,
    eventTo: input.eventTo ?? derivedRange.to ?? null,
  };
}
