/**
 * 事件單 SQL Server 2012 具名存取函式(IR-1;docs/DATABASE.md §1、企劃 §3.6)。
 *   - modules/incident/ 不直接寫 SQL,一律經本檔具名函式操作
 *   - 建單、改狀態、加紀錄、加證據各自在單一交易完成
 *   - 取號(INC-YYYY-NNNN)使用 netops.incident_seq + UPDLOCK, HOLDLOCK 確保並行唯一
 *   - 更新主表比對 row_ver(ROWVERSION),不一致回 409 NETOPS_INCIDENT_VERSION_CONFLICT
 *   - 僅使用 SQL Server 2012 語法(無 JSON 函式、STRING_AGG、TRIM、DROP IF EXISTS)
 */
import sql from 'mssql';
import { AppError } from '../../errors.js';
import type {
  IncidentCategory,
  IncidentEntryType,
  IncidentKeyItem,
  IncidentKeyType,
  IncidentRootCause,
  IncidentSeverity,
  IncidentStatus,
} from '../../modules/incident/sources.js';
import type { NetOpsDbClient } from './client.js';
import { rowVerFromHex, rowVerToHex } from './schema.js';

export interface IncidentActor {
  emp: string;
  name: string;
}

export interface IncidentRecord {
  id: string; // code (e.g. INC-2026-0001)
  dbId: number;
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

export interface NewEvidenceInput {
  source: string;
  kind: string;
  eventFrom: string | null;
  eventTo: string | null;
  summary: string;
  serializedData: string;
  link: string | null;
  capturedAt: Date;
  capturedBy: IncidentActor;
}

export interface NewEntryInput {
  at: Date;
  by: IncidentActor;
  type: IncidentEntryType;
  text: string | null;
  meta: Record<string, unknown> | null;
}

export interface CreateIncidentDbInput {
  year: number;
  title: string;
  severity: IncidentSeverity;
  category: IncidentCategory;
  sources: string[];
  keys: IncidentKeyItem[];
  occurredFrom: Date | null;
  occurredTo: Date | null;
  assignee: IncidentActor | null;
  openedAt: Date;
  openedBy: IncidentActor;
  evidence: NewEvidenceInput[];
  entries: NewEntryInput[];
}

export interface ListIncidentsFilter {
  status?: IncidentStatus;
  severity?: IncidentSeverity;
  category?: IncidentCategory;
  source?: string;
  assignee?: string;
  q?: string;
  from?: Date;
  to?: Date;
  page: number;
  pageSize: number;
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
  entries: { at: string; by: IncidentActor; type: IncidentEntryType; textPreview: string }[];
}

export interface CalendarDay {
  day: string;
  opened: number;
  resolved: number;
  active: number;
  maxSeverity: IncidentSeverity | null;
  /** 來自 netops.daily_metric (pa / threat_total);沒有資料時為 null(絕不當 0) */
  threatCount: number | null;
}

export interface IncidentStatsResult {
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

export interface UpdateIncidentDbPatch {
  title?: string;
  severity?: IncidentSeverity;
  category?: IncidentCategory;
  status?: IncidentStatus;
  occurredFrom?: Date | null;
  occurredTo?: Date | null;
  assignee?: IncidentActor | null;
  resolvedAt?: Date | null;
  resolution?: string | null;
  rootCause?: IncidentRootCause | null;
  updatedAt: Date;
  updatedByEmp: string;
}

export interface IncidentStore {
  create(input: CreateIncidentDbInput): Promise<IncidentDetail>;
  getByCode(code: string): Promise<IncidentDetail | null>;
  list(filter: ListIncidentsFilter): Promise<{ items: IncidentRecord[]; total: number; page: number; pageSize: number }>;
  findOpenByKey(keyType: IncidentKeyType, keyValue: string): Promise<IncidentRecord[]>;
  update(code: string, expectedVersion: string, patch: UpdateIncidentDbPatch, entries: NewEntryInput[]): Promise<IncidentDetail | null>;
  addEntry(
    code: string,
    entry: NewEntryInput,
    autoInvestigate?: { at: Date; by: IncidentActor; extraEntry: NewEntryInput },
  ): Promise<{ entry: IncidentEntryRecord; incident: IncidentDetail } | null>;
  addEvidence(
    code: string,
    evidence: NewEvidenceInput,
    keys: IncidentKeyItem[],
    entry: NewEntryInput,
    auditMeta: { updatedAt: Date; updatedByEmp: string },
  ): Promise<{ evidence: IncidentEvidenceRecord; incident: IncidentDetail } | null>;
  timeline(filter: Omit<ListIncidentsFilter, 'page' | 'pageSize'> & { from: Date; to: Date }): Promise<{ items: TimelineItem[]; truncated: boolean }>;
  calendar(month: string): Promise<{ month: string; days: CalendarDay[] }>;
  stats(from: Date, to: Date): Promise<IncidentStatsResult>;
}

interface RawIncidentRow {
  id: number | string;
  code: string;
  title: string;
  severity: IncidentSeverity;
  category: IncidentCategory;
  status: IncidentStatus;
  sources: string;
  occurred_from: Date | null;
  occurred_to: Date | null;
  assignee_emp: string | null;
  assignee_name: string | null;
  opened_at: Date;
  opened_by_emp: string;
  opened_by_name: string;
  resolved_at: Date | null;
  resolution: string | null;
  root_cause: IncidentRootCause | null;
  updated_at: Date;
  updated_by_emp: string;
  row_ver: Buffer;
}

const SEVERITY_RANK: Record<IncidentSeverity, number> = { critical: 4, high: 3, medium: 2, low: 1 };

const iso = (d: Date | null | undefined): string | null => (d ? new Date(d).toISOString() : null);

function parseJsonSafe(raw: string | null): Record<string, unknown> | null {
  if (!raw) return null;
  try {
    const v = JSON.parse(raw);
    return v && typeof v === 'object' ? (v as Record<string, unknown>) : { value: v };
  } catch {
    return null;
  }
}

function mapIncidentRow(row: RawIncidentRow, keys: IncidentKeyItem[]): IncidentRecord {
  return {
    id: row.code,
    dbId: Number(row.id),
    title: row.title,
    severity: row.severity,
    category: row.category,
    status: row.status,
    sources: row.sources ? row.sources.split(',').filter(Boolean) : [],
    keys,
    occurredFrom: iso(row.occurred_from),
    occurredTo: iso(row.occurred_to),
    assignee: row.assignee_emp ? { emp: row.assignee_emp, name: row.assignee_name ?? '' } : null,
    openedAt: new Date(row.opened_at).toISOString(),
    openedBy: { emp: row.opened_by_emp, name: row.opened_by_name },
    resolvedAt: iso(row.resolved_at),
    resolution: row.resolution,
    rootCause: row.root_cause,
    updatedAt: new Date(row.updated_at).toISOString(),
    updatedByEmp: row.updated_by_emp,
    version: rowVerToHex(row.row_ver),
  };
}

async function fetchKeysMap(reqFactory: () => sql.Request, dbIds: number[]): Promise<Map<number, IncidentKeyItem[]>> {
  const map = new Map<number, IncidentKeyItem[]>();
  if (!dbIds.length) return map;
  const req = reqFactory();
  const placeholders = dbIds.map((id, i) => {
    req.input(`id${i}`, sql.BigInt, id);
    return `@id${i}`;
  });
  const res = await req.query<{ incident_id: number | string; key_type: IncidentKeyType; key_value: string }>(
    `SELECT incident_id, key_type, key_value FROM [netops].[incident_key] WHERE incident_id IN (${placeholders.join(', ')}) ORDER BY key_type, key_value`,
  );
  for (const r of res.recordset) {
    const id = Number(r.incident_id);
    const list = map.get(id) ?? [];
    list.push({ type: r.key_type, value: r.key_value });
    map.set(id, list);
  }
  return map;
}

async function fetchDetailById(reqFactory: () => sql.Request, dbId: number): Promise<IncidentDetail | null> {
  const res = await reqFactory()
    .input('id', sql.BigInt, dbId)
    .query<RawIncidentRow>(`SELECT * FROM [netops].[incident] WHERE id = @id`);
  const row = res.recordset[0];
  if (!row) return null;

  const keysMap = await fetchKeysMap(reqFactory, [dbId]);
  const evRes = await reqFactory()
    .input('id', sql.BigInt, dbId)
    .query<{
      id: number | string;
      source: string;
      kind: string;
      event_from: Date | null;
      event_to: Date | null;
      summary: string;
      data: string;
      link: string | null;
      captured_at: Date;
      captured_by_emp: string;
      captured_by_name: string;
    }>(`SELECT * FROM [netops].[incident_evidence] WHERE incident_id = @id ORDER BY captured_at ASC, id ASC`);

  const enRes = await reqFactory()
    .input('id', sql.BigInt, dbId)
    .query<{
      id: number | string;
      at: Date;
      by_emp: string;
      by_name: string;
      type: IncidentEntryType;
      text: string | null;
      meta: string | null;
    }>(`SELECT * FROM [netops].[incident_entry] WHERE incident_id = @id ORDER BY [at] ASC, id ASC`);

  return {
    ...mapIncidentRow(row, keysMap.get(dbId) ?? []),
    evidence: evRes.recordset.map((e) => ({
      id: Number(e.id),
      source: e.source,
      kind: e.kind,
      eventFrom: iso(e.event_from),
      eventTo: iso(e.event_to),
      summary: e.summary,
      data: parseJsonSafe(e.data) ?? {},
      link: e.link,
      capturedAt: new Date(e.captured_at).toISOString(),
      capturedBy: { emp: e.captured_by_emp, name: e.captured_by_name },
    })),
    entries: enRes.recordset.map((e) => ({
      id: Number(e.id),
      at: new Date(e.at).toISOString(),
      by: { emp: e.by_emp, name: e.by_name },
      type: e.type,
      text: e.text,
      meta: parseJsonSafe(e.meta),
    })),
  };
}

function buildWhereClause(
  req: sql.Request,
  filter: { status?: string; severity?: string; category?: string; source?: string; assignee?: string; q?: string; from?: Date; to?: Date },
): string {
  const conds: string[] = [];
  if (filter.status) {
    req.input('status', sql.VarChar(20), filter.status);
    conds.push('i.status = @status');
  }
  if (filter.severity) {
    req.input('severity', sql.VarChar(10), filter.severity);
    conds.push('i.severity = @severity');
  }
  if (filter.category) {
    req.input('category', sql.VarChar(30), filter.category);
    conds.push('i.category = @category');
  }
  if (filter.source) {
    req.input('srcLike', sql.VarChar(110), `%,${filter.source},%`);
    conds.push(`(',' + i.sources + ',') LIKE @srcLike`);
  }
  if (filter.assignee) {
    req.input('assignee', sql.NVarChar(20), filter.assignee);
    conds.push('i.assignee_emp = @assignee');
  }
  if (filter.q) {
    // 跳脫 LIKE 萬用字元(審查建議 2)
    const escaped = filter.q.replace(/([%_[\]\\])/g, '\\$1');
    req.input('q', sql.NVarChar(250), `%${escaped}%`);
    conds.push(
      `(i.title LIKE @q ESCAPE '\\' OR i.code LIKE @q ESCAPE '\\' OR EXISTS (SELECT 1 FROM [netops].[incident_key] k WHERE k.incident_id = i.id AND k.key_value LIKE @q ESCAPE '\\'))`,
    );
  }
  if (filter.from) {
    req.input('fromAt', sql.DateTime2(3), filter.from);
    conds.push('(i.opened_at >= @fromAt OR i.occurred_to >= @fromAt OR i.resolved_at >= @fromAt OR i.resolved_at IS NULL)');
  }
  if (filter.to) {
    req.input('toAt', sql.DateTime2(3), filter.to);
    conds.push('(i.opened_at <= @toAt OR i.occurred_from <= @toAt)');
  }
  return conds.length ? `WHERE ${conds.join(' AND ')}` : '';
}

async function runInTransaction<T>(pool: sql.ConnectionPool, fn: (tx: sql.Transaction) => Promise<T>): Promise<T> {
  const tx = new sql.Transaction(pool);
  await tx.begin(sql.ISOLATION_LEVEL.READ_COMMITTED);
  try {
    const res = await fn(tx);
    await tx.commit();
    return res;
  } catch (err) {
    await tx.rollback().catch(() => undefined);
    throw err;
  }
}

/**
 * 依事件單開立 / 結案時間組出某月(台灣時間)每天的統計(純函式,便於測試)。
 * 未結案事件單的「處理中」只算到今天(台灣時間);今天以後的日子 active 為 0、不帶最高嚴重度(B3)。
 */
export function buildCalendarDays(
  month: string,
  incidents: readonly { severity: IncidentSeverity; opened_at: Date | string; resolved_at: Date | string | null }[],
  threatByDay: ReadonlyMap<string, number>,
  nowMs: number,
): CalendarDay[] {
  const [yStr, mStr] = month.split('-');
  const daysInMonth = new Date(Date.UTC(Number(yStr), Number(mStr), 0)).getUTCDate();
  // 今天(台灣時間)結束的時間點;起點在這之後的日子都是未來
  const todayEnd = taipeiDayStartMs(nowMs) + 86_400_000;
  const days: CalendarDay[] = [];
  for (let d = 1; d <= daysInMonth; d++) {
    const dayStr = `${month}-${String(d).padStart(2, '0')}`;
    const dStart = new Date(`${dayStr}T00:00:00+08:00`).getTime();
    const dEnd = dStart + 86_400_000;
    const isFuture = dStart >= todayEnd;
    let opened = 0;
    let resolved = 0;
    let active = 0;
    let maxSeverity: IncidentSeverity | null = null;
    for (const row of incidents) {
      const op = new Date(row.opened_at).getTime();
      const rs = row.resolved_at ? new Date(row.resolved_at).getTime() : null;
      const isOpened = op >= dStart && op < dEnd;
      const isResolved = rs !== null && rs >= dStart && rs < dEnd;
      const isActive = !isFuture && op < dEnd && (rs === null || rs >= dStart);
      if (isOpened) opened++;
      if (isResolved) resolved++;
      if (isActive) {
        active++;
        if (!maxSeverity || SEVERITY_RANK[row.severity] > SEVERITY_RANK[maxSeverity]) {
          maxSeverity = row.severity;
        }
      }
    }
    days.push({
      day: dayStr,
      opened,
      resolved,
      active,
      maxSeverity,
      threatCount: threatByDay.has(dayStr) ? threatByDay.get(dayStr)! : null,
    });
  }
  return days;
}

/** 某時間點所在的台灣時間(UTC+8)日期 00:00 對應的 epoch 毫秒 */
function taipeiDayStartMs(ms: number): number {
  const offset = 8 * 3_600_000;
  return Math.floor((ms + offset) / 86_400_000) * 86_400_000 - offset;
}

export function createIncidentDbStore(dbClient: NetOpsDbClient): IncidentStore {
  return {
    async create(input) {
      return dbClient.withDb(async (_db, pool) =>
        runInTransaction(pool, async (tx) => {
          // 1. 並行安全取號(UPDLOCK + HOLDLOCK)
          const seqRes = await new sql.Request(tx)
            .input('year', sql.SmallInt, input.year)
            .query<{ next_no: number }>(`
              DECLARE @next INT;
              SELECT @next = last_no + 1 FROM [netops].[incident_seq] WITH (UPDLOCK, HOLDLOCK) WHERE [year] = @year;
              IF @next IS NULL
              BEGIN
                INSERT INTO [netops].[incident_seq] ([year], last_no) VALUES (@year, 1);
                SET @next = 1;
              END
              ELSE
              BEGIN
                UPDATE [netops].[incident_seq] SET last_no = @next WHERE [year] = @year;
              END
              SELECT @next AS next_no;
            `);
          const nextNo = seqRes.recordset[0]!.next_no;
          const code = `INC-${input.year}-${String(nextNo).padStart(4, '0')}`;

          // 2. 寫入主表
          const ins = await new sql.Request(tx)
            .input('code', sql.VarChar(20), code)
            .input('title', sql.NVarChar(100), input.title)
            .input('severity', sql.VarChar(10), input.severity)
            .input('category', sql.VarChar(30), input.category)
            .input('status', sql.VarChar(20), 'open')
            .input('sources', sql.VarChar(100), input.sources.join(','))
            .input('occurredFrom', sql.DateTime2(3), input.occurredFrom)
            .input('occurredTo', sql.DateTime2(3), input.occurredTo)
            .input('assigneeEmp', sql.NVarChar(20), input.assignee?.emp ?? null)
            .input('assigneeName', sql.NVarChar(50), input.assignee?.name ?? null)
            .input('openedAt', sql.DateTime2(3), input.openedAt)
            .input('openedByEmp', sql.NVarChar(20), input.openedBy.emp)
            .input('openedByName', sql.NVarChar(50), input.openedBy.name)
            .input('updatedAt', sql.DateTime2(3), input.openedAt)
            .input('updatedByEmp', sql.NVarChar(20), input.openedBy.emp)
            .query<{ id: number | string }>(`
              INSERT INTO [netops].[incident] (
                code, title, severity, category, status, sources,
                occurred_from, occurred_to, assignee_emp, assignee_name,
                opened_at, opened_by_emp, opened_by_name,
                updated_at, updated_by_emp
              )
              OUTPUT INSERTED.id
              VALUES (
                @code, @title, @severity, @category, @status, @sources,
                @occurredFrom, @occurredTo, @assigneeEmp, @assigneeName,
                @openedAt, @openedByEmp, @openedByName,
                @updatedAt, @updatedByEmp
              );
            `);
          const dbId = Number(ins.recordset[0]!.id);

          // 3. 寫入關鍵對象
          for (const k of input.keys) {
            await new sql.Request(tx)
              .input('incidentId', sql.BigInt, dbId)
              .input('keyType', sql.VarChar(20), k.type)
              .input('keyValue', sql.NVarChar(200), k.value)
              .query(`
                IF NOT EXISTS (SELECT 1 FROM [netops].[incident_key] WHERE incident_id = @incidentId AND key_type = @keyType AND key_value = @keyValue)
                  INSERT INTO [netops].[incident_key] (incident_id, key_type, key_value) VALUES (@incidentId, @keyType, @keyValue);
              `);
          }

          // 4. 寫入初始證據
          for (const ev of input.evidence) {
            await new sql.Request(tx)
              .input('incidentId', sql.BigInt, dbId)
              .input('source', sql.VarChar(20), ev.source)
              .input('kind', sql.VarChar(20), ev.kind)
              .input('eventFrom', sql.DateTime2(3), ev.eventFrom ? new Date(ev.eventFrom) : null)
              .input('eventTo', sql.DateTime2(3), ev.eventTo ? new Date(ev.eventTo) : null)
              .input('summary', sql.NVarChar(500), ev.summary)
              .input('data', sql.NVarChar(sql.MAX), ev.serializedData)
              .input('link', sql.NVarChar(1000), ev.link)
              .input('capturedAt', sql.DateTime2(3), ev.capturedAt)
              .input('capturedByEmp', sql.NVarChar(20), ev.capturedBy.emp)
              .input('capturedByName', sql.NVarChar(50), ev.capturedBy.name)
              .query(`
                INSERT INTO [netops].[incident_evidence] (
                  incident_id, source, kind, event_from, event_to, summary, data, link,
                  captured_at, captured_by_emp, captured_by_name
                ) VALUES (
                  @incidentId, @source, @kind, @eventFrom, @eventTo, @summary, @data, @link,
                  @capturedAt, @capturedByEmp, @capturedByName
                );
              `);
          }

          // 5. 寫入初始時間軸紀錄
          for (const en of input.entries) {
            await new sql.Request(tx)
              .input('incidentId', sql.BigInt, dbId)
              .input('at', sql.DateTime2(3), en.at)
              .input('byEmp', sql.NVarChar(20), en.by.emp)
              .input('byName', sql.NVarChar(50), en.by.name)
              .input('type', sql.VarChar(20), en.type)
              .input('text', sql.NVarChar(2000), en.text)
              .input('meta', sql.NVarChar(sql.MAX), en.meta ? JSON.stringify(en.meta) : null)
              .query(`
                INSERT INTO [netops].[incident_entry] (incident_id, [at], by_emp, by_name, [type], [text], meta)
                VALUES (@incidentId, @at, @byEmp, @byName, @type, @text, @meta);
              `);
          }

          const detail = await fetchDetailById(() => new sql.Request(tx), dbId);
          return detail!;
        }),
      );
    },

    async getByCode(code) {
      return dbClient.withDb(async (_db, pool) => {
        const res = await pool.request().input('code', sql.VarChar(20), code).query<{ id: number | string }>(
          `SELECT id FROM [netops].[incident] WHERE code = @code`,
        );
        const row = res.recordset[0];
        if (!row) return null;
        return fetchDetailById(() => pool.request(), Number(row.id));
      });
    },

    async list(filter) {
      return dbClient.withDb(async (_db, pool) => {
        const countReq = pool.request();
        const where = buildWhereClause(countReq, filter);
        const countRes = await countReq.query<{ total: number }>(`SELECT COUNT(*) AS total FROM [netops].[incident] i ${where}`);
        const total = countRes.recordset[0]?.total ?? 0;
        if (!total) return { items: [], total: 0, page: filter.page, pageSize: filter.pageSize };

        const dataReq = pool.request();
        const where2 = buildWhereClause(dataReq, filter);
        dataReq.input('offset', sql.Int, (filter.page - 1) * filter.pageSize);
        dataReq.input('fetch', sql.Int, filter.pageSize);
        const rowsRes = await dataReq.query<RawIncidentRow>(
          `SELECT i.* FROM [netops].[incident] i ${where2} ORDER BY i.opened_at DESC, i.id DESC OFFSET @offset ROWS FETCH NEXT @fetch ROWS ONLY`,
        );
        const dbIds = rowsRes.recordset.map((r) => Number(r.id));
        const keysMap = await fetchKeysMap(() => pool.request(), dbIds);
        return {
          items: rowsRes.recordset.map((r) => mapIncidentRow(r, keysMap.get(Number(r.id)) ?? [])),
          total,
          page: filter.page,
          pageSize: filter.pageSize,
        };
      });
    },

    async findOpenByKey(keyType, keyValue) {
      return dbClient.withDb(async (_db, pool) => {
        const rowsRes = await pool
          .request()
          .input('keyType', sql.VarChar(20), keyType)
          .input('keyValue', sql.NVarChar(200), keyValue)
          .query<RawIncidentRow>(`
            SELECT i.* FROM [netops].[incident] i
            INNER JOIN [netops].[incident_key] k ON k.incident_id = i.id
            WHERE k.key_type = @keyType AND k.key_value = @keyValue AND i.status IN ('open', 'investigating')
            ORDER BY i.opened_at DESC, i.id DESC
          `);
        const dbIds = rowsRes.recordset.map((r) => Number(r.id));
        const keysMap = await fetchKeysMap(() => pool.request(), dbIds);
        return rowsRes.recordset.map((r) => mapIncidentRow(r, keysMap.get(Number(r.id)) ?? []));
      });
    },

    async update(code, expectedVersion, patch, entries) {
      const expectedBuf = rowVerFromHex(expectedVersion);
      return dbClient.withDb(async (_db, pool) =>
        runInTransaction(pool, async (tx) => {
          const cur = await new sql.Request(tx)
            .input('code', sql.VarChar(20), code)
            .query<{ id: number | string }>(`SELECT id FROM [netops].[incident] WHERE code = @code`);
          if (!cur.recordset[0]) return null;
          const dbId = Number(cur.recordset[0].id);

          const sets: string[] = ['updated_at = @updatedAt', 'updated_by_emp = @updatedByEmp'];
          const req = new sql.Request(tx)
            .input('id', sql.BigInt, dbId)
            .input('rowVer', sql.Binary, expectedBuf)
            .input('updatedAt', sql.DateTime2(3), patch.updatedAt)
            .input('updatedByEmp', sql.NVarChar(20), patch.updatedByEmp);

          if (patch.title !== undefined) {
            req.input('title', sql.NVarChar(100), patch.title);
            sets.push('title = @title');
          }
          if (patch.severity !== undefined) {
            req.input('severity', sql.VarChar(10), patch.severity);
            sets.push('severity = @severity');
          }
          if (patch.category !== undefined) {
            req.input('category', sql.VarChar(30), patch.category);
            sets.push('category = @category');
          }
          if (patch.status !== undefined) {
            req.input('status', sql.VarChar(20), patch.status);
            sets.push('status = @status');
          }
          if (patch.occurredFrom !== undefined) {
            req.input('occurredFrom', sql.DateTime2(3), patch.occurredFrom);
            sets.push('occurred_from = @occurredFrom');
          }
          if (patch.occurredTo !== undefined) {
            req.input('occurredTo', sql.DateTime2(3), patch.occurredTo);
            sets.push('occurred_to = @occurredTo');
          }
          if (patch.assignee !== undefined) {
            req.input('assigneeEmp', sql.NVarChar(20), patch.assignee?.emp ?? null);
            req.input('assigneeName', sql.NVarChar(50), patch.assignee?.name ?? null);
            sets.push('assignee_emp = @assigneeEmp', 'assignee_name = @assigneeName');
          }
          if (patch.resolvedAt !== undefined) {
            req.input('resolvedAt', sql.DateTime2(3), patch.resolvedAt);
            sets.push('resolved_at = @resolvedAt');
          }
          if (patch.resolution !== undefined) {
            req.input('resolution', sql.NVarChar(2000), patch.resolution);
            sets.push('resolution = @resolution');
          }
          if (patch.rootCause !== undefined) {
            req.input('rootCause', sql.VarChar(30), patch.rootCause);
            sets.push('root_cause = @rootCause');
          }

          const upd = await req.query(`UPDATE [netops].[incident] SET ${sets.join(', ')} WHERE id = @id AND row_ver = @rowVer`);
          if (!upd.rowsAffected[0]) {
            throw new AppError(409, 'NETOPS_INCIDENT_VERSION_CONFLICT', '事件單已被其他人修改,請重新載入後再試');
          }

          for (const en of entries) {
            await new sql.Request(tx)
              .input('incidentId', sql.BigInt, dbId)
              .input('at', sql.DateTime2(3), en.at)
              .input('byEmp', sql.NVarChar(20), en.by.emp)
              .input('byName', sql.NVarChar(50), en.by.name)
              .input('type', sql.VarChar(20), en.type)
              .input('text', sql.NVarChar(2000), en.text)
              .input('meta', sql.NVarChar(sql.MAX), en.meta ? JSON.stringify(en.meta) : null)
              .query(`
                INSERT INTO [netops].[incident_entry] (incident_id, [at], by_emp, by_name, [type], [text], meta)
                VALUES (@incidentId, @at, @byEmp, @byName, @type, @text, @meta);
              `);
          }

          return fetchDetailById(() => new sql.Request(tx), dbId);
        }),
      );
    },

    async addEntry(code, entry, autoInvestigate) {
      return dbClient.withDb(async (_db, pool) =>
        runInTransaction(pool, async (tx) => {
          const cur = await new sql.Request(tx)
            .input('code', sql.VarChar(20), code)
            .query<{ id: number | string; status: IncidentStatus }>(`SELECT id, status FROM [netops].[incident] WHERE code = @code`);
          if (!cur.recordset[0]) return null;
          const dbId = Number(cur.recordset[0].id);

          const ins = await new sql.Request(tx)
            .input('incidentId', sql.BigInt, dbId)
            .input('at', sql.DateTime2(3), entry.at)
            .input('byEmp', sql.NVarChar(20), entry.by.emp)
            .input('byName', sql.NVarChar(50), entry.by.name)
            .input('type', sql.VarChar(20), entry.type)
            .input('text', sql.NVarChar(2000), entry.text)
            .input('meta', sql.NVarChar(sql.MAX), entry.meta ? JSON.stringify(entry.meta) : null)
            .query<{ id: number | string }>(`
              INSERT INTO [netops].[incident_entry] (incident_id, [at], by_emp, by_name, [type], [text], meta)
              OUTPUT INSERTED.id
              VALUES (@incidentId, @at, @byEmp, @byName, @type, @text, @meta);
            `);
          const entryId = Number(ins.recordset[0]!.id);

          if (autoInvestigate && cur.recordset[0].status === 'open') {
            await new sql.Request(tx)
              .input('id', sql.BigInt, dbId)
              .input('updatedAt', sql.DateTime2(3), autoInvestigate.at)
              .input('updatedByEmp', sql.NVarChar(20), autoInvestigate.by.emp)
              .query(`UPDATE [netops].[incident] SET status = 'investigating', updated_at = @updatedAt, updated_by_emp = @updatedByEmp WHERE id = @id AND status = 'open'`);
            const ex = autoInvestigate.extraEntry;
            await new sql.Request(tx)
              .input('incidentId', sql.BigInt, dbId)
              .input('at', sql.DateTime2(3), ex.at)
              .input('byEmp', sql.NVarChar(20), ex.by.emp)
              .input('byName', sql.NVarChar(50), ex.by.name)
              .input('type', sql.VarChar(20), ex.type)
              .input('text', sql.NVarChar(2000), ex.text)
              .input('meta', sql.NVarChar(sql.MAX), ex.meta ? JSON.stringify(ex.meta) : null)
              .query(`
                INSERT INTO [netops].[incident_entry] (incident_id, [at], by_emp, by_name, [type], [text], meta)
                VALUES (@incidentId, @at, @byEmp, @byName, @type, @text, @meta);
              `);
          } else {
            await new sql.Request(tx)
              .input('id', sql.BigInt, dbId)
              .input('updatedAt', sql.DateTime2(3), entry.at)
              .input('updatedByEmp', sql.NVarChar(20), entry.by.emp)
              .query(`UPDATE [netops].[incident] SET updated_at = @updatedAt, updated_by_emp = @updatedByEmp WHERE id = @id`);
          }

          const detail = (await fetchDetailById(() => new sql.Request(tx), dbId))!;
          const createdEntry = detail.entries.find((e) => e.id === entryId)!;
          return { entry: createdEntry, incident: detail };
        }),
      );
    },

    async addEvidence(code, evidence, keys, entry, auditMeta) {
      return dbClient.withDb(async (_db, pool) =>
        runInTransaction(pool, async (tx) => {
          // S1:交易內鎖定主表列再合併 sources / occurred_from / occurred_to,避免並行附加證據互蓋
          const cur = await new sql.Request(tx)
            .input('code', sql.VarChar(20), code)
            .query<{ id: number | string; sources: string; occurred_from: Date | null; occurred_to: Date | null }>(
              `SELECT id, sources, occurred_from, occurred_to FROM [netops].[incident] WITH (UPDLOCK) WHERE code = @code`,
            );
          const row = cur.recordset[0];
          if (!row) return null;
          const dbId = Number(row.id);

          const existingSources = row.sources ? row.sources.split(',').filter(Boolean) : [];
          const mergedSources = [...new Set([...existingSources, evidence.source])].sort();
          const evFrom = evidence.eventFrom ? new Date(evidence.eventFrom) : null;
          const evTo = evidence.eventTo ? new Date(evidence.eventTo) : null;
          const curFrom = row.occurred_from ? new Date(row.occurred_from) : null;
          const curTo = row.occurred_to ? new Date(row.occurred_to) : null;
          const mergedFrom = !curFrom ? evFrom : !evFrom ? curFrom : curFrom.getTime() <= evFrom.getTime() ? curFrom : evFrom;
          const mergedTo = !curTo ? evTo : !evTo ? curTo : curTo.getTime() >= evTo.getTime() ? curTo : evTo;

          const ins = await new sql.Request(tx)
            .input('incidentId', sql.BigInt, dbId)
            .input('source', sql.VarChar(20), evidence.source)
            .input('kind', sql.VarChar(20), evidence.kind)
            .input('eventFrom', sql.DateTime2(3), evFrom)
            .input('eventTo', sql.DateTime2(3), evTo)
            .input('summary', sql.NVarChar(500), evidence.summary)
            .input('data', sql.NVarChar(sql.MAX), evidence.serializedData)
            .input('link', sql.NVarChar(1000), evidence.link)
            .input('capturedAt', sql.DateTime2(3), evidence.capturedAt)
            .input('capturedByEmp', sql.NVarChar(20), evidence.capturedBy.emp)
            .input('capturedByName', sql.NVarChar(50), evidence.capturedBy.name)
            .query<{ id: number | string }>(`
              INSERT INTO [netops].[incident_evidence] (
                incident_id, source, kind, event_from, event_to, summary, data, link,
                captured_at, captured_by_emp, captured_by_name
              )
              OUTPUT INSERTED.id
              VALUES (
                @incidentId, @source, @kind, @eventFrom, @eventTo, @summary, @data, @link,
                @capturedAt, @capturedByEmp, @capturedByName
              );
            `);
          const evId = Number(ins.recordset[0]!.id);

          for (const k of keys) {
            await new sql.Request(tx)
              .input('incidentId', sql.BigInt, dbId)
              .input('keyType', sql.VarChar(20), k.type)
              .input('keyValue', sql.NVarChar(200), k.value)
              .query(`
                IF NOT EXISTS (SELECT 1 FROM [netops].[incident_key] WHERE incident_id = @incidentId AND key_type = @keyType AND key_value = @keyValue)
                  INSERT INTO [netops].[incident_key] (incident_id, key_type, key_value) VALUES (@incidentId, @keyType, @keyValue);
              `);
          }

          await new sql.Request(tx)
            .input('id', sql.BigInt, dbId)
            .input('sources', sql.VarChar(100), mergedSources.join(','))
            .input('occurredFrom', sql.DateTime2(3), mergedFrom)
            .input('occurredTo', sql.DateTime2(3), mergedTo)
            .input('updatedAt', sql.DateTime2(3), auditMeta.updatedAt)
            .input('updatedByEmp', sql.NVarChar(20), auditMeta.updatedByEmp)
            .query(`
              UPDATE [netops].[incident]
              SET sources = @sources, occurred_from = @occurredFrom, occurred_to = @occurredTo,
                  updated_at = @updatedAt, updated_by_emp = @updatedByEmp
              WHERE id = @id;
            `);

          await new sql.Request(tx)
            .input('incidentId', sql.BigInt, dbId)
            .input('at', sql.DateTime2(3), entry.at)
            .input('byEmp', sql.NVarChar(20), entry.by.emp)
            .input('byName', sql.NVarChar(50), entry.by.name)
            .input('type', sql.VarChar(20), entry.type)
            .input('text', sql.NVarChar(2000), entry.text)
            .input('meta', sql.NVarChar(sql.MAX), entry.meta ? JSON.stringify(entry.meta) : null)
            .query(`
              INSERT INTO [netops].[incident_entry] (incident_id, [at], by_emp, by_name, [type], [text], meta)
              VALUES (@incidentId, @at, @byEmp, @byName, @type, @text, @meta);
            `);

          const detail = (await fetchDetailById(() => new sql.Request(tx), dbId))!;
          const createdEv = detail.evidence.find((e) => e.id === evId)!;
          return { evidence: createdEv, incident: detail };
        }),
      );
    },

    async timeline(filter) {
      return dbClient.withDb(async (_db, pool) => {
        const req = pool.request();
        const where = buildWhereClause(req, filter);
        const rowsRes = await req.query<RawIncidentRow>(
          `SELECT TOP (501) i.* FROM [netops].[incident] i ${where} ORDER BY COALESCE(i.occurred_from, i.opened_at) ASC, i.id ASC`,
        );
        const truncated = rowsRes.recordset.length > 500;
        const rows = rowsRes.recordset.slice(0, 500);
        if (!rows.length) return { items: [], truncated: false };

        const dbIds = rows.map((r) => Number(r.id));
        const enReq = pool.request();
        const ph = dbIds.map((id, i) => {
          enReq.input(`id${i}`, sql.BigInt, id);
          return `@id${i}`;
        });
        const enRes = await enReq.query<{
          incident_id: number | string;
          at: Date;
          by_emp: string;
          by_name: string;
          type: IncidentEntryType;
          text: string | null;
        }>(`SELECT incident_id, [at], by_emp, by_name, [type], [text] FROM [netops].[incident_entry] WHERE incident_id IN (${ph.join(', ')}) ORDER BY [at] ASC, id ASC`);

        const entriesById = new Map<number, TimelineItem['entries']>();
        for (const e of enRes.recordset) {
          const id = Number(e.incident_id);
          const list = entriesById.get(id) ?? [];
          list.push({
            at: new Date(e.at).toISOString(),
            by: { emp: e.by_emp, name: e.by_name },
            type: e.type,
            textPreview: (e.text ?? '').slice(0, 50),
          });
          entriesById.set(id, list);
        }

        return {
          items: rows.map((r) => ({
            id: r.code,
            title: r.title,
            severity: r.severity,
            category: r.category,
            status: r.status,
            sources: r.sources ? r.sources.split(',').filter(Boolean) : [],
            occurredFrom: iso(r.occurred_from),
            occurredTo: iso(r.occurred_to),
            openedAt: new Date(r.opened_at).toISOString(),
            resolvedAt: iso(r.resolved_at),
            entries: entriesById.get(Number(r.id)) ?? [],
          })),
          truncated,
        };
      });
    },

    async calendar(month) {
      const [yStr, mStr] = month.split('-');
      const year = Number(yStr);
      const mon = Number(mStr);
      const daysInMonth = new Date(Date.UTC(year, mon, 0)).getUTCDate();
      // 台灣時間(UTC+8)月初至月底對應的 UTC 區間
      const monthStartUtc = new Date(`${month}-01T00:00:00+08:00`);
      const nextMonYear = mon === 12 ? year + 1 : year;
      const nextMon = mon === 12 ? 1 : mon + 1;
      const monthEndUtc = new Date(`${nextMonYear}-${String(nextMon).padStart(2, '0')}-01T00:00:00+08:00`);
      const firstDay = `${month}-01`;
      const lastDay = `${month}-${String(daysInMonth).padStart(2, '0')}`;

      return dbClient.withDb(async (_db, pool) => {
        const incRes = await pool
          .request()
          .input('startUtc', sql.DateTime2(3), monthStartUtc)
          .input('endUtc', sql.DateTime2(3), monthEndUtc)
          .query<{ severity: IncidentSeverity; opened_at: Date; resolved_at: Date | null }>(`
            SELECT severity, opened_at, resolved_at
            FROM [netops].[incident]
            WHERE opened_at < @endUtc AND (resolved_at IS NULL OR resolved_at >= @startUtc)
          `);

        const threatRes = await pool
          .request()
          .input('firstDay', sql.Date, firstDay)
          .input('lastDay', sql.Date, lastDay)
          .query<{ day: Date | string; value: number | string }>(`
            SELECT [day], value
            FROM [netops].[daily_metric]
            WHERE source = 'pa' AND metric = 'threat_total' AND [day] >= @firstDay AND [day] <= @lastDay
          `);

        const threatByDay = new Map<string, number>();
        for (const r of threatRes.recordset) {
          const d = r.day instanceof Date ? r.day.toISOString().slice(0, 10) : String(r.day).slice(0, 10);
          threatByDay.set(d, Number(r.value));
        }

        return { month, days: buildCalendarDays(month, incRes.recordset, threatByDay, Date.now()) };
      });
    },

    async stats(from, to) {
      return dbClient.withDb(async (_db, pool) => {
        const res = await pool
          .request()
          .input('fromAt', sql.DateTime2(3), from)
          .input('toAt', sql.DateTime2(3), to)
          .query<{
            severity: IncidentSeverity;
            category: IncidentCategory;
            status: IncidentStatus;
            sources: string;
            opened_at: Date;
            resolved_at: Date | null;
          }>(`
            SELECT severity, category, status, sources, opened_at, resolved_at
            FROM [netops].[incident]
            WHERE (opened_at >= @fromAt AND opened_at <= @toAt)
               OR (resolved_at >= @fromAt AND resolved_at <= @toAt)
               OR (status IN ('open', 'investigating') AND opened_at <= @toAt)
          `);

        let opened = 0;
        let resolved = 0;
        let open = 0;
        let investigating = 0;
        let falsePositive = 0;
        let resolveMinutesSum = 0;
        let resolveMinutesCount = 0;
        const byCategory: Record<string, number> = {};
        const bySeverity: Record<string, number> = {};
        const bySource: Record<string, number> = {};
        const fMs = from.getTime();
        const tMs = to.getTime();

        for (const r of res.recordset) {
          const opMs = new Date(r.opened_at).getTime();
          const rsMs = r.resolved_at ? new Date(r.resolved_at).getTime() : null;
          if (opMs >= fMs && opMs <= tMs) {
            opened++;
            byCategory[r.category] = (byCategory[r.category] ?? 0) + 1;
            bySeverity[r.severity] = (bySeverity[r.severity] ?? 0) + 1;
            for (const s of r.sources ? r.sources.split(',').filter(Boolean) : []) {
              bySource[s] = (bySource[s] ?? 0) + 1;
            }
          }
          if (rsMs !== null && rsMs >= fMs && rsMs <= tMs) {
            if (r.status === 'resolved') {
              resolved++;
              resolveMinutesSum += Math.max(0, (rsMs - opMs) / 60_000);
              resolveMinutesCount++;
            } else if (r.status === 'false-positive') {
              falsePositive++;
            }
          }
          if (r.status === 'open') open++;
          else if (r.status === 'investigating') investigating++;
        }

        return {
          opened,
          resolved,
          open,
          investigating,
          falsePositive,
          avgResolveMinutes: resolveMinutesCount > 0 ? Math.round((resolveMinutesSum / resolveMinutesCount) * 10) / 10 : null,
          byCategory,
          bySeverity,
          bySource,
        };
      });
    },
  };
}
