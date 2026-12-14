/**
 * Windows 更新 KB 目錄 SQL Server 2012 具名存取層(KB-1a;docs/WINUPDATE-KB-PLAN.md §5、docs/DATABASE.md §6)。
 *   - modules/ 不直接寫 SQL,一律經本檔具名函式存取 netops.kb_item / kb_status / kb_status_history
 *   - 僅使用 SQL Server 2012 RTM 語法與參數化查詢(無 JSON 函式、STRING_AGG、TRIM、DROP IF EXISTS)
 *   - kb_status_history 只做 INSERT 與 SELECT(netops_app_role 被 DENY UPDATE / DELETE)
 *   - 更新 kb_status 依 row_ver(ROWVERSION)樂觀鎖防覆蓋,不一致回 409 NETOPS_KB_STATUS_VERSION_CONFLICT
 *   - 所有清單查詢皆有筆數上限(MAX_KB_ITEMS / MAX_HISTORY_LIMIT)
 */
import sql from 'mssql';
import { AppError } from '../../errors.js';
import type { NetOpsDbClient } from './client.js';
import { rowVerFromHex, rowVerToHex } from './schema.js';

export const KB_CATEGORIES = [
  'os-quality',
  'os-feature',
  'security',
  'dotnet',
  'office',
  'defender',
  'hotpatch',
  'other',
] as const;
export type KbCategory = (typeof KB_CATEGORIES)[number];

export const KB_SEVERITIES = ['critical', 'important', 'moderate', 'low'] as const;
export type KbSeverity = (typeof KB_SEVERITIES)[number];

export const KB_SOURCES = ['msrc', 'smartit', 'msrc+smartit'] as const;
export type KbSource = (typeof KB_SOURCES)[number];

export const KB_STATUSES = [
  'new',
  'observing',
  'approved',
  'paused',
  'recalled',
  'not-applicable',
  'superseded',
] as const;
export type KbCompanyStatus = (typeof KB_STATUSES)[number];

export const MAX_KB_ITEMS = 20_000;
export const MAX_HISTORY_LIMIT = 500;
const UPSERT_BATCH_SIZE = 100;

export interface KbCveEntry {
  cve: string;
  severity: KbSeverity | null;
  title?: string;
}

export interface KbItemRecord {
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
}

export interface UpsertKbItemInput {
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
  updatedAt: Date;
}

export interface KbActor {
  emp: string;
  name: string;
}

export interface KbStatusRecord {
  kb: string;
  status: KbCompanyStatus;
  reason: string | null;
  until: string | null;
  incidentId: string | null;
  updatedAt: string;
  updatedBy: KbActor;
  version: string;
}

export interface KbStatusHistoryRecord {
  id: number;
  kb: string;
  fromStatus: KbCompanyStatus | null;
  toStatus: KbCompanyStatus;
  reason: string | null;
  until: string | null;
  incidentId: string | null;
  by: KbActor;
  at: string;
  meta: Record<string, unknown> | null;
}

export interface SetKbStatusInput {
  kb: string;
  expectedVersion: string | null;
  status: KbCompanyStatus;
  reason: string | null;
  until: string | null;
  incidentId: string | null;
  actor: KbActor;
  at: Date;
  meta?: Record<string, unknown> | null;
  /** B8: 預設 true;建單兩段式寫入時第一段設 false,待建單成功由第二段帶 incidentId 寫單筆歷程 */
  recordHistory?: boolean;
  /** B8: 搭配兩段式寫入覆寫歷程 fromStatus,保留狀態變更前的原始狀態 */
  fromStatusOverride?: KbCompanyStatus | null;
}

export interface AppendKbHistoryInput {
  kb: string;
  fromStatus: KbCompanyStatus | null;
  toStatus: KbCompanyStatus;
  reason: string | null;
  until: string | null;
  incidentId: string | null;
  actor: KbActor;
  at: Date;
  meta?: Record<string, unknown> | null;
}

export interface EnsureAutoStatusInput {
  kb: string;
  status: KbCompanyStatus;
  reason: string;
  at: Date;
  meta?: Record<string, unknown> | null;
}

export interface KbCatalogStore {
  listItems(): Promise<KbItemRecord[]>;
  getItem(kb: string): Promise<KbItemRecord | null>;
  upsertItems(items: readonly UpsertKbItemInput[]): Promise<{ upserted: number }>;
  listStatuses(): Promise<KbStatusRecord[]>;
  getStatus(kb: string): Promise<KbStatusRecord | null>;
  setStatus(input: SetKbStatusInput): Promise<{ status: KbStatusRecord; previousStatus: KbCompanyStatus | null }>;
  appendHistory(input: AppendKbHistoryInput): Promise<void>;
  ensureAutoStatus(input: EnsureAutoStatusInput): Promise<{ created: boolean; status: KbStatusRecord }>;
  listHistory(kb: string, limit?: number): Promise<KbStatusHistoryRecord[]>;
}

interface RawKbItemRow {
  kb: string;
  title: string;
  category: string;
  is_lcu: boolean | number;
  published_at: Date | string | null;
  products: string | null;
  supersedes: string | null;
  superseded_by: string | null;
  cve_count: number;
  cves: string | null;
  max_severity: string | null;
  info_url: string | null;
  source: string;
  release_id: string | null;
  updated_at: Date | string;
}

interface RawKbStatusRow {
  kb: string;
  status: string;
  reason: string | null;
  until: Date | string | null;
  incident_id: string | null;
  updated_at: Date | string;
  updated_by_emp: string;
  updated_by_name: string;
  row_ver: Buffer;
}

interface RawKbHistoryRow {
  id: number | string;
  kb: string;
  from_status: string | null;
  to_status: string;
  reason: string | null;
  until: Date | string | null;
  incident_id: string | null;
  by_emp: string;
  by_name: string;
  at: Date | string;
  meta: string | null;
}

function toIsoDate(v: Date | string | null | undefined): string | null {
  if (v === null || v === undefined) return null;
  if (v instanceof Date) {
    return Number.isNaN(v.getTime()) ? null : v.toISOString().slice(0, 10);
  }
  const s = String(v).trim();
  const m = /^(\d{4}-\d{2}-\d{2})/.exec(s);
  return m ? m[1]! : null;
}

function toIsoTimestamp(v: Date | string): string {
  if (v instanceof Date) return v.toISOString();
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? String(v) : d.toISOString();
}

function parseStringArray(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((x): x is string => typeof x === 'string' && x.trim().length > 0);
  } catch {
    return [];
  }
}

function parseCveArray(raw: string | null | undefined): KbCveEntry[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const out: KbCveEntry[] = [];
    for (const item of parsed) {
      if (!item || typeof item !== 'object') continue;
      const r = item as Record<string, unknown>;
      if (typeof r.cve !== 'string' || !r.cve.trim()) continue;
      const sev =
        typeof r.severity === 'string' && (KB_SEVERITIES as readonly string[]).includes(r.severity)
          ? (r.severity as KbSeverity)
          : null;
      const entry: KbCveEntry = { cve: r.cve.trim(), severity: sev };
      if (typeof r.title === 'string' && r.title.trim()) entry.title = r.title.trim();
      out.push(entry);
    }
    return out;
  } catch {
    return [];
  }
}

function parseMetaObject(raw: string | null | undefined): Record<string, unknown> | null {
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return null;
  } catch {
    return null;
  }
}

function mapItemRow(r: RawKbItemRow): KbItemRecord {
  const category: KbCategory = (KB_CATEGORIES as readonly string[]).includes(r.category)
    ? (r.category as KbCategory)
    : 'other';
  const maxSeverity: KbSeverity | null =
    r.max_severity && (KB_SEVERITIES as readonly string[]).includes(r.max_severity)
      ? (r.max_severity as KbSeverity)
      : null;
  const source: KbSource = (KB_SOURCES as readonly string[]).includes(r.source) ? (r.source as KbSource) : 'msrc';
  return {
    kb: r.kb,
    title: r.title,
    category,
    isLcu: Boolean(r.is_lcu),
    publishedAt: toIsoDate(r.published_at),
    products: parseStringArray(r.products),
    supersedes: parseStringArray(r.supersedes),
    supersededBy: parseStringArray(r.superseded_by),
    cveCount: Number(r.cve_count ?? 0),
    cves: parseCveArray(r.cves),
    maxSeverity,
    infoUrl: r.info_url ?? null,
    source,
    releaseId: r.release_id ?? null,
    updatedAt: toIsoTimestamp(r.updated_at),
  };
}

function mapStatusRow(r: RawKbStatusRow): KbStatusRecord {
  const status: KbCompanyStatus = (KB_STATUSES as readonly string[]).includes(r.status)
    ? (r.status as KbCompanyStatus)
    : 'new';
  return {
    kb: r.kb,
    status,
    reason: r.reason ?? null,
    until: toIsoDate(r.until),
    incidentId: r.incident_id ?? null,
    updatedAt: toIsoTimestamp(r.updated_at),
    updatedBy: { emp: r.updated_by_emp, name: r.updated_by_name },
    version: rowVerToHex(r.row_ver),
  };
}

function mapHistoryRow(r: RawKbHistoryRow): KbStatusHistoryRecord {
  const fromStatus: KbCompanyStatus | null =
    r.from_status && (KB_STATUSES as readonly string[]).includes(r.from_status)
      ? (r.from_status as KbCompanyStatus)
      : null;
  const toStatus: KbCompanyStatus = (KB_STATUSES as readonly string[]).includes(r.to_status)
    ? (r.to_status as KbCompanyStatus)
    : 'new';
  return {
    id: Number(r.id),
    kb: r.kb,
    fromStatus,
    toStatus,
    reason: r.reason ?? null,
    until: toIsoDate(r.until),
    incidentId: r.incident_id ?? null,
    by: { emp: r.by_emp, name: r.by_name },
    at: toIsoTimestamp(r.at),
    meta: parseMetaObject(r.meta),
  };
}

function serializeOptionalArray(arr: readonly string[], maxChars: number): string | null {
  if (!arr.length) return null;
  const out: string[] = [];
  for (const item of arr) {
    const candidate = JSON.stringify([...out, item]);
    if (candidate.length > maxChars) break;
    out.push(item);
  }
  return out.length ? JSON.stringify(out) : null;
}

function parseExpectedRowVer(version: string): Buffer {
  try {
    return rowVerFromHex(version);
  } catch {
    throw new AppError(400, 'VALIDATION_FAILED', 'version 格式錯誤(須為 16 位十六進位字串)');
  }
}

async function runInTransaction<T>(pool: sql.ConnectionPool, fn: (tx: sql.Transaction) => Promise<T>): Promise<T> {
  const tx = pool.transaction();
  await tx.begin();
  try {
    const res = await fn(tx);
    await tx.commit();
    return res;
  } catch (err) {
    await tx.rollback().catch(() => undefined);
    throw err;
  }
}

export function createKbCatalogDbStore(client: NetOpsDbClient): KbCatalogStore {
  return {
    async listItems(): Promise<KbItemRecord[]> {
      return client.withDb(async (_db, pool) => {
        const res = await pool.request().query<RawKbItemRow>(`
          SELECT TOP (${MAX_KB_ITEMS})
            kb, title, category, is_lcu, published_at, products, supersedes, superseded_by,
            cve_count, cves, max_severity, info_url, source, release_id, updated_at
          FROM [netops].[kb_item]
          ORDER BY published_at DESC, kb DESC
        `);
        return res.recordset.map(mapItemRow);
      });
    },

    async getItem(kb: string): Promise<KbItemRecord | null> {
      return client.withDb(async (_db, pool) => {
        const req = pool.request();
        req.input('kb', sql.VarChar(16), kb);
        const res = await req.query<RawKbItemRow>(`
          SELECT
            kb, title, category, is_lcu, published_at, products, supersedes, superseded_by,
            cve_count, cves, max_severity, info_url, source, release_id, updated_at
          FROM [netops].[kb_item]
          WHERE kb = @kb
        `);
        const row = res.recordset[0];
        return row ? mapItemRow(row) : null;
      });
    },

    async upsertItems(items: readonly UpsertKbItemInput[]): Promise<{ upserted: number }> {
      if (!items.length) return { upserted: 0 };
      return client.withDb(async (_db, pool) => {
        let upserted = 0;
        for (let i = 0; i < items.length; i += UPSERT_BATCH_SIZE) {
          const batch = items.slice(i, i + UPSERT_BATCH_SIZE);
          await runInTransaction(pool, async (tx) => {
            for (const item of batch) {
              const title = item.title.slice(0, 300);
              const productsJson = JSON.stringify(item.products);
              const supersedesJson = serializeOptionalArray(item.supersedes, 1000);
              const supersededByJson = serializeOptionalArray(item.supersededBy, 1000);
              const cvesJson = item.cves.length ? JSON.stringify(item.cves) : null;
              const infoUrl = item.infoUrl ? item.infoUrl.slice(0, 500) : null;
              const releaseId = item.releaseId ? item.releaseId.slice(0, 20) : null;

              const chk = tx.request();
              chk.input('kb', sql.VarChar(16), item.kb);
              const existing = await chk.query<{ kb: string }>(
                `SELECT kb FROM [netops].[kb_item] WITH (UPDLOCK, HOLDLOCK) WHERE kb = @kb`,
              );

              const r = tx.request();
              r.input('kb', sql.VarChar(16), item.kb);
              r.input('title', sql.NVarChar(300), title);
              r.input('category', sql.VarChar(32), item.category);
              r.input('isLcu', sql.Bit, item.isLcu ? 1 : 0);
              r.input('publishedAt', sql.Date, item.publishedAt ? new Date(`${item.publishedAt}T00:00:00Z`) : null);
              r.input('products', sql.NVarChar(sql.MAX), productsJson);
              r.input('supersedes', sql.NVarChar(1000), supersedesJson);
              r.input('supersededBy', sql.NVarChar(1000), supersededByJson);
              r.input('cveCount', sql.Int, Math.max(0, Math.trunc(item.cveCount)));
              r.input('cves', sql.NVarChar(sql.MAX), cvesJson);
              r.input('maxSeverity', sql.VarChar(16), item.maxSeverity);
              r.input('infoUrl', sql.NVarChar(500), infoUrl);
              r.input('source', sql.VarChar(24), item.source);
              r.input('releaseId', sql.VarChar(20), releaseId);
              r.input('updatedAt', sql.DateTime2(3), item.updatedAt);

              if (existing.recordset.length > 0) {
                // M1(MR !319 審查):既有 published_at 較早時保留原月份的 title / release_id / published_at,避免 4 個月視窗滾動後 B1 復發;
                // 其他欄位(含 category / is_lcu / products / cves)照舊覆寫(B5 Hotpatch 可改正)。SQL Server SET 右側讀更新前欄位值。
                await r.query(`
                  UPDATE [netops].[kb_item]
                  SET title = CASE WHEN published_at IS NOT NULL AND (@publishedAt IS NULL OR published_at < @publishedAt) THEN title ELSE @title END,
                      category = @category,
                      is_lcu = @isLcu,
                      published_at = CASE WHEN published_at IS NOT NULL AND (@publishedAt IS NULL OR published_at < @publishedAt) THEN published_at ELSE @publishedAt END,
                      products = @products,
                      supersedes = @supersedes,
                      superseded_by = @supersededBy,
                      cve_count = @cveCount,
                      cves = @cves,
                      max_severity = @maxSeverity,
                      info_url = @infoUrl,
                      source = @source,
                      release_id = CASE WHEN published_at IS NOT NULL AND (@publishedAt IS NULL OR published_at < @publishedAt) THEN release_id ELSE @releaseId END,
                      updated_at = @updatedAt
                  WHERE kb = @kb
                `);
              } else {
                await r.query(`
                  INSERT INTO [netops].[kb_item]
                    (kb, title, category, is_lcu, published_at, products, supersedes, superseded_by,
                     cve_count, cves, max_severity, info_url, source, release_id, updated_at)
                  VALUES
                    (@kb, @title, @category, @isLcu, @publishedAt, @products, @supersedes, @supersededBy,
                     @cveCount, @cves, @maxSeverity, @infoUrl, @source, @releaseId, @updatedAt)
                `);
              }
              upserted++;
            }
          });
        }
        return { upserted };
      });
    },

    async listStatuses(): Promise<KbStatusRecord[]> {
      return client.withDb(async (_db, pool) => {
        const res = await pool.request().query<RawKbStatusRow>(`
          SELECT TOP (${MAX_KB_ITEMS})
            kb, status, reason, until, incident_id, updated_at, updated_by_emp, updated_by_name, row_ver
          FROM [netops].[kb_status]
          ORDER BY updated_at DESC, kb ASC
        `);
        return res.recordset.map(mapStatusRow);
      });
    },

    async getStatus(kb: string): Promise<KbStatusRecord | null> {
      return client.withDb(async (_db, pool) => {
        const req = pool.request();
        req.input('kb', sql.VarChar(16), kb);
        const res = await req.query<RawKbStatusRow>(`
          SELECT kb, status, reason, until, incident_id, updated_at, updated_by_emp, updated_by_name, row_ver
          FROM [netops].[kb_status]
          WHERE kb = @kb
        `);
        const row = res.recordset[0];
        return row ? mapStatusRow(row) : null;
      });
    },

    async setStatus(input: SetKbStatusInput): Promise<{ status: KbStatusRecord; previousStatus: KbCompanyStatus | null }> {
      return client.withDb(async (_db, pool) => {
        return runInTransaction(pool, async (tx) => {
          const itemReq = tx.request();
          itemReq.input('kb', sql.VarChar(16), input.kb);
          const itemRes = await itemReq.query<{ kb: string }>(`SELECT kb FROM [netops].[kb_item] WHERE kb = @kb`);
          if (itemRes.recordset.length === 0) {
            throw new AppError(404, 'NETOPS_KB_NOT_FOUND', `找不到指定的 KB：${input.kb}`);
          }

          const curReq = tx.request();
          curReq.input('kb', sql.VarChar(16), input.kb);
          const curRes = await curReq.query<RawKbStatusRow>(`
            SELECT kb, status, reason, until, incident_id, updated_at, updated_by_emp, updated_by_name, row_ver
            FROM [netops].[kb_status] WITH (UPDLOCK, HOLDLOCK)
            WHERE kb = @kb
          `);
          const cur = curRes.recordset[0] ?? null;
          const previousStatus: KbCompanyStatus | null = cur ? mapStatusRow(cur).status : null;

          const reason = input.reason !== null ? input.reason.slice(0, 500) : null;
          const untilDate = input.until ? new Date(`${input.until}T00:00:00Z`) : null;
          const incidentId = input.incidentId ? input.incidentId.slice(0, 20) : null;
          const emp = input.actor.emp.slice(0, 20);
          const name = input.actor.name.slice(0, 50);

          if (cur) {
            if (!input.expectedVersion) {
              throw new AppError(409, 'NETOPS_KB_STATUS_VERSION_CONFLICT', 'KB 狀態已被其他人更新，請重新整理後再試');
            }
            const expectedBuf = parseExpectedRowVer(input.expectedVersion);
            const updReq = tx.request();
            updReq.input('kb', sql.VarChar(16), input.kb);
            updReq.input('status', sql.VarChar(24), input.status);
            updReq.input('reason', sql.NVarChar(500), reason);
            updReq.input('until', sql.Date, untilDate);
            updReq.input('incidentId', sql.VarChar(20), incidentId);
            updReq.input('updatedAt', sql.DateTime2(3), input.at);
            updReq.input('emp', sql.NVarChar(20), emp);
            updReq.input('name', sql.NVarChar(50), name);
            updReq.input('expectedVer', sql.VarBinary(8), expectedBuf);
            const updRes = await updReq.query(`
              UPDATE [netops].[kb_status]
              SET status = @status,
                  reason = @reason,
                  until = @until,
                  incident_id = @incidentId,
                  updated_at = @updatedAt,
                  updated_by_emp = @emp,
                  updated_by_name = @name
              WHERE kb = @kb AND row_ver = @expectedVer
            `);
            if (!updRes.rowsAffected[0]) {
              throw new AppError(409, 'NETOPS_KB_STATUS_VERSION_CONFLICT', 'KB 狀態已被其他人更新，請重新整理後再試');
            }
          } else {
            if (input.expectedVersion) {
              throw new AppError(409, 'NETOPS_KB_STATUS_VERSION_CONFLICT', 'KB 狀態版本不符，請重新整理後再試');
            }
            const insReq = tx.request();
            insReq.input('kb', sql.VarChar(16), input.kb);
            insReq.input('status', sql.VarChar(24), input.status);
            insReq.input('reason', sql.NVarChar(500), reason);
            insReq.input('until', sql.Date, untilDate);
            insReq.input('incidentId', sql.VarChar(20), incidentId);
            insReq.input('updatedAt', sql.DateTime2(3), input.at);
            insReq.input('emp', sql.NVarChar(20), emp);
            insReq.input('name', sql.NVarChar(50), name);
            await insReq.query(`
              INSERT INTO [netops].[kb_status]
                (kb, status, reason, until, incident_id, updated_at, updated_by_emp, updated_by_name)
              VALUES
                (@kb, @status, @reason, @until, @incidentId, @updatedAt, @emp, @name)
            `);
          }

          if (input.recordHistory !== false) {
            const histFrom = input.fromStatusOverride !== undefined ? input.fromStatusOverride : previousStatus;
            const histReq = tx.request();
            histReq.input('kb', sql.VarChar(16), input.kb);
            histReq.input('fromStatus', sql.VarChar(24), histFrom);
            histReq.input('toStatus', sql.VarChar(24), input.status);
            histReq.input('reason', sql.NVarChar(500), reason);
            histReq.input('until', sql.Date, untilDate);
            histReq.input('incidentId', sql.VarChar(20), incidentId);
            histReq.input('emp', sql.NVarChar(20), emp);
            histReq.input('name', sql.NVarChar(50), name);
            histReq.input('at', sql.DateTime2(3), input.at);
            histReq.input('meta', sql.NVarChar(sql.MAX), input.meta ? JSON.stringify(input.meta) : null);
            await histReq.query(`
              INSERT INTO [netops].[kb_status_history]
                (kb, from_status, to_status, reason, until, incident_id, by_emp, by_name, at, meta)
              VALUES
                (@kb, @fromStatus, @toStatus, @reason, @until, @incidentId, @emp, @name, @at, @meta)
            `);
          }

          const readReq = tx.request();
          readReq.input('kb', sql.VarChar(16), input.kb);
          const readRes = await readReq.query<RawKbStatusRow>(`
            SELECT kb, status, reason, until, incident_id, updated_at, updated_by_emp, updated_by_name, row_ver
            FROM [netops].[kb_status]
            WHERE kb = @kb
          `);
          return { status: mapStatusRow(readRes.recordset[0]!), previousStatus };
        });
      });
    },

    async appendHistory(input: AppendKbHistoryInput): Promise<void> {
      return client.withDb(async (_db, pool) => {
        const reason = input.reason !== null ? input.reason.slice(0, 500) : null;
        const untilDate = input.until ? new Date(`${input.until}T00:00:00Z`) : null;
        const incidentId = input.incidentId ? input.incidentId.slice(0, 20) : null;
        const emp = input.actor.emp.slice(0, 20);
        const name = input.actor.name.slice(0, 50);

        const histReq = pool.request();
        histReq.input('kb', sql.VarChar(16), input.kb);
        histReq.input('fromStatus', sql.VarChar(24), input.fromStatus);
        histReq.input('toStatus', sql.VarChar(24), input.toStatus);
        histReq.input('reason', sql.NVarChar(500), reason);
        histReq.input('until', sql.Date, untilDate);
        histReq.input('incidentId', sql.VarChar(20), incidentId);
        histReq.input('emp', sql.NVarChar(20), emp);
        histReq.input('name', sql.NVarChar(50), name);
        histReq.input('at', sql.DateTime2(3), input.at);
        histReq.input('meta', sql.NVarChar(sql.MAX), input.meta ? JSON.stringify(input.meta) : null);
        await histReq.query(`
          INSERT INTO [netops].[kb_status_history]
            (kb, from_status, to_status, reason, until, incident_id, by_emp, by_name, at, meta)
          VALUES
            (@kb, @fromStatus, @toStatus, @reason, @until, @incidentId, @emp, @name, @at, @meta)
        `);
      });
    },

    async ensureAutoStatus(input: EnsureAutoStatusInput): Promise<{ created: boolean; status: KbStatusRecord }> {
      return client.withDb(async (_db, pool) => {
        return runInTransaction(pool, async (tx) => {
          const curReq = tx.request();
          curReq.input('kb', sql.VarChar(16), input.kb);
          const curRes = await curReq.query<RawKbStatusRow>(`
            SELECT kb, status, reason, until, incident_id, updated_at, updated_by_emp, updated_by_name, row_ver
            FROM [netops].[kb_status] WITH (UPDLOCK, HOLDLOCK)
            WHERE kb = @kb
          `);
          if (curRes.recordset.length > 0) {
            return { created: false, status: mapStatusRow(curRes.recordset[0]!) };
          }

          const reason = input.reason.slice(0, 500);
          const insReq = tx.request();
          insReq.input('kb', sql.VarChar(16), input.kb);
          insReq.input('status', sql.VarChar(24), input.status);
          insReq.input('reason', sql.NVarChar(500), reason);
          insReq.input('updatedAt', sql.DateTime2(3), input.at);
          insReq.input('emp', sql.NVarChar(20), 'system');
          insReq.input('name', sql.NVarChar(50), '系統自動');
          await insReq.query(`
            INSERT INTO [netops].[kb_status]
              (kb, status, reason, until, incident_id, updated_at, updated_by_emp, updated_by_name)
            VALUES
              (@kb, @status, @reason, NULL, NULL, @updatedAt, @emp, @name)
          `);

          const histReq = tx.request();
          histReq.input('kb', sql.VarChar(16), input.kb);
          histReq.input('toStatus', sql.VarChar(24), input.status);
          histReq.input('reason', sql.NVarChar(500), reason);
          histReq.input('emp', sql.NVarChar(20), 'system');
          histReq.input('name', sql.NVarChar(50), '系統自動');
          histReq.input('at', sql.DateTime2(3), input.at);
          histReq.input('meta', sql.NVarChar(sql.MAX), input.meta ? JSON.stringify(input.meta) : null);
          await histReq.query(`
            INSERT INTO [netops].[kb_status_history]
              (kb, from_status, to_status, reason, until, incident_id, by_emp, by_name, at, meta)
            VALUES
              (@kb, NULL, @toStatus, @reason, NULL, NULL, @emp, @name, @at, @meta)
          `);

          const readReq = tx.request();
          readReq.input('kb', sql.VarChar(16), input.kb);
          const readRes = await readReq.query<RawKbStatusRow>(`
            SELECT kb, status, reason, until, incident_id, updated_at, updated_by_emp, updated_by_name, row_ver
            FROM [netops].[kb_status]
            WHERE kb = @kb
          `);
          return { created: true, status: mapStatusRow(readRes.recordset[0]!) };
        });
      });
    },

    async listHistory(kb: string, limit = 200): Promise<KbStatusHistoryRecord[]> {
      const safeLimit = Math.min(Math.max(Math.trunc(limit) || 200, 1), MAX_HISTORY_LIMIT);
      return client.withDb(async (_db, pool) => {
        const req = pool.request();
        req.input('kb', sql.VarChar(16), kb);
        const res = await req.query<RawKbHistoryRow>(`
          SELECT TOP (${safeLimit})
            id, kb, from_status, to_status, reason, until, incident_id, by_emp, by_name, at, meta
          FROM [netops].[kb_status_history]
          WHERE kb = @kb
          ORDER BY at DESC, id DESC
        `);
        return res.recordset.map(mapHistoryRow);
      });
    },
  };
}
