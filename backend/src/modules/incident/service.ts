/**
 * 事件單商業邏輯與狀態機(IR-1;docs/INCIDENT-REPORT-PLAN.md §3.3–§3.8)。
 * 不直接寫 SQL,所有資料庫讀寫皆透過 IncidentStore(infra/db/incidents.ts)。
 */
import { AppError } from '../../errors.js';
import type {
  CalendarDay,
  IncidentActor,
  IncidentDetail,
  IncidentEntryRecord,
  IncidentEvidenceRecord,
  IncidentRecord,
  IncidentStatsResult,
  IncidentStore,
  ListIncidentsFilter,
  NewEntryInput,
  NewEvidenceInput,
  TimelineItem,
  UpdateIncidentDbPatch,
} from '../../infra/db/incidents.js';
import {
  INCIDENT_CATEGORIES,
  INCIDENT_KEY_TYPES,
  INCIDENT_ROOT_CAUSES,
  INCIDENT_SEVERITIES,
  INCIDENT_STATUSES,
  listIncidentSources,
  parseTaipeiTimeRange,
  prepareEvidencePayload,
  type IncidentCategory,
  type IncidentEntryType,
  type IncidentKeyItem,
  type IncidentKeyType,
  type IncidentRootCause,
  type IncidentSeverity,
  type IncidentStatus,
} from './sources.js';

const ALLOWED_TRANSITIONS: Record<IncidentStatus, readonly IncidentStatus[]> = {
  open: ['investigating', 'false-positive'],
  investigating: ['resolved', 'false-positive'],
  resolved: ['investigating'],
  'false-positive': ['investigating'],
};

const MAX_TIMELINE_DAYS = 366;
const MAX_TITLE_LEN = 100;
const MAX_TEXT_LEN = 2000;
const MAX_SUMMARY_LEN = 500;
const MAX_LINK_LEN = 1000;
const MAX_EMP_LEN = 20;
const MAX_NAME_LEN = 50;

export function isValidTransition(from: IncidentStatus, to: IncidentStatus): boolean {
  return ALLOWED_TRANSITIONS[from].includes(to);
}

/** M1:證據 link 只接受 NetOps 站內 SPA 路徑(單一 / 開頭,不可含 ://、\ 或控制字元,防 XSS / 外部轉址) */
export function validateEvidenceLink(raw: string | null | undefined): string | null {
  if (raw === undefined || raw === null || raw === '') return null;
  const link = String(raw).trim();
  if (!link) return null;
  if (link.length > MAX_LINK_LEN) {
    throw new AppError(400, 'VALIDATION_FAILED', `證據連結最長 ${MAX_LINK_LEN} 字`);
  }
  if (!link.startsWith('/') || link.startsWith('//') || link.includes('://') || link.includes('\\') || /[\x00-\x1f\x7f]/.test(link)) {
    throw new AppError(400, 'VALIDATION_FAILED', '證據連結只接受站內路徑(須以單一 / 開頭,不可含協定、反斜線或控制字元)');
  }
  return link;
}

function validateAssignee(raw: IncidentActor | null | undefined): IncidentActor | null {
  if (!raw || !raw.emp?.trim()) return null;
  const emp = raw.emp.trim();
  const name = (raw.name ?? '').trim();
  if (emp.length > MAX_EMP_LEN) throw new AppError(400, 'VALIDATION_FAILED', `assignee.emp 最長 ${MAX_EMP_LEN} 字`);
  if (name.length > MAX_NAME_LEN) throw new AppError(400, 'VALIDATION_FAILED', `assignee.name 最長 ${MAX_NAME_LEN} 字`);
  return { emp, name };
}

function validateSourceFilter(raw: string | undefined): string | undefined {
  const s = raw?.trim();
  if (!s) return undefined;
  const valid = listIncidentSources().map((x) => x.code);
  if (!valid.includes(s)) throw new AppError(400, 'NETOPS_INCIDENT_SOURCE_UNKNOWN', `不支援的事件來源:${s}`);
  return s;
}

function assertIn<T extends string>(val: unknown, list: readonly T[], field: string): T {
  if (typeof val !== 'string' || !list.includes(val as T)) {
    throw new AppError(400, 'VALIDATION_FAILED', `${field} 無效(允許:${list.join(', ')})`);
  }
  return val as T;
}

/**
 * P4:日期一律以台灣時間解讀(parseTaipeiTimeRange);"YYYY-MM-DD" 起點取當天 00:00、終點(edge = 'end')取當天 23:59:59.999
 */
function parseDateOpt(v: string | null | undefined, field: string, edge: 'start' | 'end' = 'start'): Date | null {
  if (v === undefined || v === null || v === '') return null;
  const r = parseTaipeiTimeRange(v);
  if (!r) throw new AppError(400, 'VALIDATION_FAILED', `${field} 時間格式錯誤(需為 ISO 8601)`);
  return new Date(edge === 'end' ? r.end : r.start);
}

function taipeiYear(d: Date): number {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: 'Asia/Taipei', year: 'numeric' }).format(d);
  return Number(parts);
}

function minDate(a: Date | null, b: Date | null): Date | null {
  if (!a) return b;
  if (!b) return a;
  return a.getTime() <= b.getTime() ? a : b;
}

function maxDate(a: Date | null, b: Date | null): Date | null {
  if (!a) return b;
  if (!b) return a;
  return a.getTime() >= b.getTime() ? a : b;
}

function dedupeKeys(items: IncidentKeyItem[]): IncidentKeyItem[] {
  const seen = new Set<string>();
  const out: IncidentKeyItem[] = [];
  for (const it of items) {
    const val = it.value.trim();
    if (!val) continue;
    const k = `${it.type}:${val.toLowerCase()}`;
    if (seen.has(k)) continue;
    seen.add(k);
    out.push({ type: it.type, value: val.slice(0, 200) });
  }
  return out;
}

export interface CreateEvidenceRequest {
  source: string;
  kind: string;
  summary: string;
  data: unknown;
  eventFrom?: string | null;
  eventTo?: string | null;
  link?: string | null;
}

export interface CreateIncidentRequest {
  title: string;
  severity: IncidentSeverity;
  category: IncidentCategory;
  occurredFrom?: string | null;
  occurredTo?: string | null;
  assignee?: IncidentActor | null;
  keys?: IncidentKeyItem[];
  evidence?: CreateEvidenceRequest[];
  note?: string | null;
}

export interface UpdateIncidentRequest {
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

export interface AddEntryRequest {
  type: 'note' | 'action';
  text: string;
}

export interface IncidentService {
  list(q: {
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
  }): Promise<{ items: IncidentRecord[]; total: number; page: number; pageSize: number }>;
  openByKey(type: string, value: string): Promise<{ items: IncidentRecord[] }>;
  timeline(q: {
    from: string;
    to: string;
    status?: string;
    severity?: string;
    category?: string;
    source?: string;
    assignee?: string;
    q?: string;
  }): Promise<{ items: TimelineItem[]; truncated: boolean }>;
  calendar(month: string): Promise<{ month: string; days: CalendarDay[] }>;
  stats(from: string, to: string): Promise<IncidentStatsResult>;
  get(code: string): Promise<IncidentDetailWithRetention>;
  create(actor: IncidentActor, body: CreateIncidentRequest): Promise<IncidentDetailWithRetention>;
  update(actor: IncidentActor, code: string, body: UpdateIncidentRequest): Promise<IncidentDetailWithRetention>;
  addEntry(actor: IncidentActor, code: string, body: AddEntryRequest): Promise<{ entry: IncidentEntryRecord; incident: IncidentDetailWithRetention }>;
  addEvidence(
    actor: IncidentActor,
    code: string,
    body: CreateEvidenceRequest,
  ): Promise<{ evidence: IncidentEvidenceRecord; incident: IncidentDetailWithRetention }>;
}

export interface IncidentRetentionDays {
  paTraffic: number;
  paThreat: number;
  ad: number;
}

export type IncidentDetailWithRetention = IncidentDetail & {
  retentionDays: IncidentRetentionDays;
};

const DEFAULT_RETENTION_DAYS: IncidentRetentionDays = {
  paTraffic: 30,
  paThreat: 90,
  ad: 90,
};

function stripDbId<T extends IncidentRecord>(rec: T): Omit<T, 'dbId'> {
  const { dbId: _drop, ...rest } = rec;
  return rest;
}

export function createIncidentService(deps: {
  store: IncidentStore | null;
  now?: () => Date;
  retentionDays?: IncidentRetentionDays;
}): IncidentService {
  const nowFn = deps.now ?? (() => new Date());
  const retentionDays: IncidentRetentionDays = { ...(deps.retentionDays ?? DEFAULT_RETENTION_DAYS) };
  const toDetail = (rec: IncidentDetail): IncidentDetailWithRetention => ({
    ...(stripDbId(rec) as IncidentDetail),
    retentionDays,
  });
  const requireStore = (): IncidentStore => {
    if (!deps.store) throw new AppError(424, 'NETOPS_DB_UNAVAILABLE', 'NetOps 資料庫尚未啟用或無法連線');
    return deps.store;
  };

  function validateEvidence(actor: IncidentActor, raw: CreateEvidenceRequest, at: Date): {
    dbInput: NewEvidenceInput;
    keys: IncidentKeyItem[];
  } {
    const summary = typeof raw.summary === 'string' ? raw.summary.trim() : '';
    if (!summary || summary.length > MAX_SUMMARY_LEN) {
      throw new AppError(400, 'VALIDATION_FAILED', `證據摘要必填且最長 ${MAX_SUMMARY_LEN} 字`);
    }
    const link = validateEvidenceLink(raw.link);
    const parsedFrom = parseDateOpt(raw.eventFrom, 'evidence.eventFrom');
    const parsedTo = parseDateOpt(raw.eventTo, 'evidence.eventTo', 'end');
    if (parsedFrom && parsedTo && parsedTo.getTime() < parsedFrom.getTime()) {
      throw new AppError(400, 'VALIDATION_FAILED', 'evidence.eventTo 不可早於 evidence.eventFrom');
    }
    const prepared = prepareEvidencePayload({
      source: raw.source,
      kind: raw.kind,
      data: raw.data,
      eventFrom: parsedFrom ? parsedFrom.toISOString() : null,
      eventTo: parsedTo ? parsedTo.toISOString() : null,
    });
    return {
      dbInput: {
        source: raw.source,
        kind: raw.kind,
        eventFrom: prepared.eventFrom,
        eventTo: prepared.eventTo,
        summary,
        serializedData: prepared.serializedData,
        link,
        capturedAt: at,
        capturedBy: actor,
      },
      keys: prepared.keys,
    };
  }

  return {
    async list(q) {
      const store = requireStore();
      const page = Math.max(1, Math.trunc(q.page ?? 1));
      const pageSize = Math.min(100, Math.max(1, Math.trunc(q.pageSize ?? 20)));
      const filter: ListIncidentsFilter = {
        status: q.status ? assertIn(q.status, INCIDENT_STATUSES, 'status') : undefined,
        severity: q.severity ? assertIn(q.severity, INCIDENT_SEVERITIES, 'severity') : undefined,
        category: q.category ? assertIn(q.category, INCIDENT_CATEGORIES, 'category') : undefined,
        source: validateSourceFilter(q.source),
        assignee: q.assignee?.trim() || undefined,
        q: q.q?.trim() || undefined,
        from: parseDateOpt(q.from, 'from') ?? undefined,
        to: parseDateOpt(q.to, 'to', 'end') ?? undefined,
        page,
        pageSize,
      };
      const res = await store.list(filter);
      return { ...res, items: res.items.map((x) => stripDbId(x) as IncidentRecord) };
    },

    async openByKey(type, value) {
      const store = requireStore();
      const keyType = assertIn(type, INCIDENT_KEY_TYPES, 'type');
      const v = value?.trim();
      if (!v) throw new AppError(400, 'VALIDATION_FAILED', 'value 不可為空');
      const items = await store.findOpenByKey(keyType, v);
      return { items: items.map((x) => stripDbId(x) as IncidentRecord) };
    },

    async timeline(q) {
      const store = requireStore();
      const from = parseDateOpt(q.from, 'from');
      const to = parseDateOpt(q.to, 'to', 'end');
      if (!from || !to || to.getTime() < from.getTime()) {
        throw new AppError(400, 'VALIDATION_FAILED', 'from 與 to 為必填且 to 必須晚於或等於 from');
      }
      if ((to.getTime() - from.getTime()) / 86_400_000 > MAX_TIMELINE_DAYS) {
        throw new AppError(400, 'VALIDATION_FAILED', '時間線查詢區間最長 1 年(366 天)');
      }
      return store.timeline({
        from,
        to,
        status: q.status ? assertIn(q.status, INCIDENT_STATUSES, 'status') : undefined,
        severity: q.severity ? assertIn(q.severity, INCIDENT_SEVERITIES, 'severity') : undefined,
        category: q.category ? assertIn(q.category, INCIDENT_CATEGORIES, 'category') : undefined,
        source: validateSourceFilter(q.source),
        assignee: q.assignee?.trim() || undefined,
        q: q.q?.trim() || undefined,
      });
    },

    async calendar(month) {
      const store = requireStore();
      if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) {
        throw new AppError(400, 'VALIDATION_FAILED', 'month 格式必須為 YYYY-MM');
      }
      return store.calendar(month);
    },

    async stats(fromStr, toStr) {
      const store = requireStore();
      const from = parseDateOpt(fromStr, 'from');
      const to = parseDateOpt(toStr, 'to', 'end');
      if (!from || !to || to.getTime() < from.getTime()) {
        throw new AppError(400, 'VALIDATION_FAILED', 'from 與 to 為必填且 to 必須晚於或等於 from');
      }
      return store.stats(from, to);
    },

    async get(code) {
      const store = requireStore();
      const detail = await store.getByCode(code);
      if (!detail) throw new AppError(404, 'NETOPS_INCIDENT_NOT_FOUND', `找不到事件單:${code}`);
      return toDetail(detail);
    },

    async create(actor, body) {
      const store = requireStore();
      const title = typeof body.title === 'string' ? body.title.trim() : '';
      if (!title || title.length > MAX_TITLE_LEN) {
        throw new AppError(400, 'VALIDATION_FAILED', `標題必填且最長 ${MAX_TITLE_LEN} 字`);
      }
      const severity = assertIn(body.severity, INCIDENT_SEVERITIES, 'severity');
      const category = assertIn(body.category, INCIDENT_CATEGORIES, 'category');
      const now = nowFn();

      let occurredFrom = parseDateOpt(body.occurredFrom, 'occurredFrom');
      let occurredTo = parseDateOpt(body.occurredTo, 'occurredTo', 'end');

      const allKeys: IncidentKeyItem[] = [];
      for (const k of body.keys ?? []) {
        assertIn(k.type, INCIDENT_KEY_TYPES, 'keys[].type');
        allKeys.push({ type: k.type as IncidentKeyType, value: String(k.value ?? '').trim() });
      }

      const sources = new Set<string>();
      const evInputs: NewEvidenceInput[] = [];
      for (const rawEv of body.evidence ?? []) {
        const { dbInput, keys } = validateEvidence(actor, rawEv, now);
        evInputs.push(dbInput);
        sources.add(dbInput.source);
        allKeys.push(...keys);
        if (!body.occurredFrom && dbInput.eventFrom) occurredFrom = minDate(occurredFrom, new Date(dbInput.eventFrom));
        if (!body.occurredTo && dbInput.eventTo) occurredTo = maxDate(occurredTo, new Date(dbInput.eventTo));
      }

      if (occurredFrom && occurredTo && occurredTo.getTime() < occurredFrom.getTime()) {
        throw new AppError(400, 'VALIDATION_FAILED', 'occurredTo 不可早於 occurredFrom');
      }

      const note = body.note ? String(body.note).trim() : null;
      if (note && note.length > MAX_TEXT_LEN) {
        throw new AppError(400, 'VALIDATION_FAILED', `說明最長 ${MAX_TEXT_LEN} 字`);
      }

      const entries: NewEntryInput[] = [
        { at: now, by: actor, type: 'status', text: '建立事件單', meta: { to: 'open' } },
      ];
      if (note) entries.push({ at: now, by: actor, type: 'note', text: note, meta: null });
      if (evInputs.length) {
        entries.push({
          at: now,
          by: actor,
          type: 'evidence',
          text: `附加 ${evInputs.length} 筆初始證據`,
          meta: { count: evInputs.length, sources: [...sources] },
        });
      }

      const created = await store.create({
        year: taipeiYear(now),
        title,
        severity,
        category,
        sources: [...sources].sort(),
        keys: dedupeKeys(allKeys),
        occurredFrom,
        occurredTo,
        assignee: validateAssignee(body.assignee),
        openedAt: now,
        openedBy: actor,
        evidence: evInputs,
        entries,
      });
      return toDetail(created);
    },

    async update(actor, code, body) {
      const store = requireStore();
      if (!body.version || !/^[0-9a-f]{16}$/i.test(body.version)) {
        throw new AppError(400, 'VALIDATION_FAILED', 'version 必填且須為 16 位 hex 字串');
      }
      const current = await store.getByCode(code);
      if (!current) throw new AppError(404, 'NETOPS_INCIDENT_NOT_FOUND', `找不到事件單:${code}`);

      const now = nowFn();
      const patch: UpdateIncidentDbPatch = { updatedAt: now, updatedByEmp: actor.emp };
      const autoEntries: NewEntryInput[] = [];

      if (body.title !== undefined) {
        const t = body.title.trim();
        if (!t || t.length > MAX_TITLE_LEN) throw new AppError(400, 'VALIDATION_FAILED', `標題必填且最長 ${MAX_TITLE_LEN} 字`);
        patch.title = t;
      }
      if (body.severity !== undefined) patch.severity = assertIn(body.severity, INCIDENT_SEVERITIES, 'severity');
      if (body.category !== undefined) patch.category = assertIn(body.category, INCIDENT_CATEGORIES, 'category');
      if (body.occurredFrom !== undefined) patch.occurredFrom = parseDateOpt(body.occurredFrom, 'occurredFrom');
      if (body.occurredTo !== undefined) patch.occurredTo = parseDateOpt(body.occurredTo, 'occurredTo', 'end');

      const effFrom = patch.occurredFrom !== undefined ? patch.occurredFrom : current.occurredFrom ? new Date(current.occurredFrom) : null;
      const effTo = patch.occurredTo !== undefined ? patch.occurredTo : current.occurredTo ? new Date(current.occurredTo) : null;
      if (effFrom && effTo && effTo.getTime() < effFrom.getTime()) {
        throw new AppError(400, 'VALIDATION_FAILED', 'occurredTo 不可早於 occurredFrom');
      }

      if (body.assignee !== undefined) {
        const nextAssignee = validateAssignee(body.assignee);
        if ((current.assignee?.emp ?? null) !== (nextAssignee?.emp ?? null)) {
          patch.assignee = nextAssignee;
          autoEntries.push({
            at: now,
            by: actor,
            type: 'assign',
            text: nextAssignee ? `指派負責人:${nextAssignee.emp} ${nextAssignee.name}`.trim() : '取消指派負責人',
            meta: { from: current.assignee, to: nextAssignee },
          });
        }
      }

      if (body.status !== undefined && body.status !== current.status) {
        const nextStatus = assertIn(body.status, INCIDENT_STATUSES, 'status');
        if (!isValidTransition(current.status, nextStatus)) {
          throw new AppError(409, 'NETOPS_INCIDENT_INVALID_TRANSITION', `不允許的狀態轉換:${current.status} → ${nextStatus}`);
        }
        patch.status = nextStatus;

        if (nextStatus === 'resolved') {
          const resolution = typeof body.resolution === 'string' ? body.resolution.trim() : '';
          if (!resolution || resolution.length > MAX_TEXT_LEN) {
            throw new AppError(400, 'VALIDATION_FAILED', `結案說明必填且最長 ${MAX_TEXT_LEN} 字`);
          }
          const rootCause = assertIn(body.rootCause, INCIDENT_ROOT_CAUSES, 'rootCause');
          patch.resolvedAt = now;
          patch.resolution = resolution;
          patch.rootCause = rootCause;
          autoEntries.push({
            at: now,
            by: actor,
            type: 'status',
            text: resolution,
            meta: { from: current.status, to: nextStatus, rootCause },
          });
        } else if (nextStatus === 'false-positive') {
          const resolution = typeof body.resolution === 'string' ? body.resolution.trim() : '';
          if (!resolution || resolution.length > MAX_TEXT_LEN) {
            throw new AppError(400, 'VALIDATION_FAILED', `判定誤報說明必填且最長 ${MAX_TEXT_LEN} 字`);
          }
          patch.resolvedAt = now;
          patch.resolution = resolution;
          patch.rootCause = 'false-positive';
          autoEntries.push({
            at: now,
            by: actor,
            type: 'status',
            text: resolution,
            meta: { from: current.status, to: nextStatus, rootCause: 'false-positive' },
          });
        } else if (nextStatus === 'investigating' && (current.status === 'resolved' || current.status === 'false-positive')) {
          const reason = typeof body.reopenReason === 'string' ? body.reopenReason.trim() : '';
          if (!reason || reason.length > MAX_TEXT_LEN) {
            throw new AppError(400, 'VALIDATION_FAILED', `重開原因必填且最長 ${MAX_TEXT_LEN} 字`);
          }
          patch.resolvedAt = null;
          autoEntries.push({
            at: now,
            by: actor,
            type: 'reopen',
            text: reason,
            meta: { from: current.status, to: nextStatus },
          });
        } else {
          autoEntries.push({
            at: now,
            by: actor,
            type: 'status',
            text: `狀態變更:${current.status} → ${nextStatus}`,
            meta: { from: current.status, to: nextStatus },
          });
        }
      }

      const updated = await store.update(code, body.version, patch, autoEntries);
      if (!updated) throw new AppError(404, 'NETOPS_INCIDENT_NOT_FOUND', `找不到事件單:${code}`);
      return toDetail(updated);
    },

    async addEntry(actor, code, body) {
      const store = requireStore();
      const type: IncidentEntryType = body.type === 'action' ? 'action' : body.type === 'note' ? 'note' : (() => {
        throw new AppError(400, 'VALIDATION_FAILED', 'type 只能是 note 或 action');
      })();
      const text = typeof body.text === 'string' ? body.text.trim() : '';
      if (!text || text.length > MAX_TEXT_LEN) {
        throw new AppError(400, 'VALIDATION_FAILED', `紀錄內容必填且最長 ${MAX_TEXT_LEN} 字`);
      }
      const now = nowFn();
      const autoInvestigate =
        type === 'action'
          ? {
              at: now,
              by: actor,
              extraEntry: {
                at: now,
                by: actor,
                type: 'status' as const,
                text: '第一筆處置紀錄自動轉為處理中',
                meta: { from: 'open', to: 'investigating', auto: true },
              },
            }
          : undefined;
      const res = await store.addEntry(code, { at: now, by: actor, type, text, meta: null }, autoInvestigate);
      if (!res) throw new AppError(404, 'NETOPS_INCIDENT_NOT_FOUND', `找不到事件單:${code}`);
      return { entry: res.entry, incident: toDetail(res.incident) };
    },

    async addEvidence(actor, code, body) {
      const store = requireStore();
      const now = nowFn();
      const { dbInput, keys } = validateEvidence(actor, body, now);

      const entry: NewEntryInput = {
        at: now,
        by: actor,
        type: 'evidence',
        text: `新增 ${dbInput.source.toUpperCase()} 證據:${dbInput.summary}`,
        meta: { source: dbInput.source, kind: dbInput.kind },
      };
      const res = await store.addEvidence(code, dbInput, dedupeKeys(keys), entry, {
        updatedAt: now,
        updatedByEmp: actor.emp,
      });
      if (!res) throw new AppError(404, 'NETOPS_INCIDENT_NOT_FOUND', `找不到事件單:${code}`);
      return { evidence: res.evidence, incident: toDetail(res.incident) };
    },
  };
}
