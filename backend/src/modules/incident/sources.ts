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

export const INCIDENT_KEY_TYPES = ['ip', 'account', 'threat', 'host'] as const;
export type IncidentKeyType = (typeof INCIDENT_KEY_TYPES)[number];

export const MAX_LOG_SNAPSHOT_ROWS = 200;
export const MAX_EVIDENCE_BYTES = 256 * 1024;

export interface IncidentKeyItem {
  type: IncidentKeyType;
  value: string;
}

export interface IncidentSource {
  code: string;
  label: string;
  kinds: readonly string[];
  /** 白名單欄位、去掉不該存的欄位(例 AD message 全文)與超過 200 筆的 log */
  sanitize(kind: string, data: unknown): Record<string, unknown>;
  /** 抽出用於「同來源未結案事件單」比對的關鍵對象 */
  keysOf(kind: string, data: unknown): IncidentKeyItem[];
  /** 抽出證據的事件發生時間範圍(ISO 8601 UTC) */
  eventRange(kind: string, data: unknown): { from?: string; to?: string };
}

function asObj(v: unknown): Record<string, unknown> {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

function pickAllowed(src: Record<string, unknown>, allowed: ReadonlySet<string>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(src)) {
    if (!allowed.has(k) || v === undefined) continue;
    out[k] = v;
  }
  return out;
}

function parseIso(v: unknown): number | null {
  if (typeof v !== 'string' || !v.trim()) return null;
  const ms = Date.parse(v);
  return Number.isFinite(ms) ? ms : null;
}

function collectRangeFromObjects(objs: Record<string, unknown>[], timeKeys: readonly string[]): { from?: string; to?: string } {
  let min = Infinity;
  let max = -Infinity;
  for (const o of objs) {
    for (const k of timeKeys) {
      const ms = parseIso(o[k]);
      if (ms !== null) {
        if (ms < min) min = ms;
        if (ms > max) max = ms;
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
  const out = pickAllowed(raw, topAllowed);
  const arr = raw[listKey];
  if (Array.isArray(arr)) {
    const totalCount = typeof raw.totalCount === 'number' && raw.totalCount >= arr.length ? raw.totalCount : arr.length;
    const truncated = arr.length > MAX_LOG_SNAPSHOT_ROWS || raw.truncated === true;
    out[listKey] = arr.slice(0, MAX_LOG_SNAPSHOT_ROWS).map((row) => pickAllowed(asObj(row), rowAllowed));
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
      for (const f of ['ip', 'src', 'srcIp', 'dst', 'dstIp'] as const) {
        const v = strVal(r[f]);
        if (v) keys.push({ type: 'ip', value: v });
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

// ===== AD 網域白名單(§3.4:絕不存 message 全文)=====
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

const SOURCES = new Map<string, IncidentSource>([
  [paSource.code, paSource],
  [adSource.code, adSource],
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
