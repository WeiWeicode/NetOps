/**
 * 管理報告資料庫存取層(RP-2 / VP-5;docs/INCIDENT-REPORT-PLAN.md §4.5、docs/VPN-REPORT-PLAN.md §10、docs/DATABASE.md §3)。
 * 所有對 netops.report / netops.report_history 的 SQL 皆集中於此,僅用 SQL Server 2012 語法。
 * type 支援 weekly / monthly / quarterly / yearly(VARCHAR(10) 無 CHECK,不需 migration;V5-L4)。
 */
import sql from 'mssql';
import { AppError } from '../../errors.js';
import type { NetOpsDbClient } from './client.js';

export type ReportStatus = 'draft' | 'published';

/** 報告種類:weekly / monthly / quarterly / yearly */
export interface ReportSummaryItem {
  type: 'weekly' | 'monthly' | 'quarterly' | 'yearly';
  periodKey: string;
  status: ReportStatus;
  missingDays: string[];
  generatedAt: string;
  publishedAt: string | null;
  publishedBy: { emp: string; name: string } | null;
  version: string;
}

export interface ReportRecord extends ReportSummaryItem {
  summary: string | null;
  content: unknown;
}

export interface ReportStore {
  list(opts: { type?: string; includeDrafts: boolean }): Promise<ReportSummaryItem[]>;
  get(type: string, periodKey: string): Promise<ReportRecord | null>;
  upsertDraft(input: {
    type: string;
    periodKey: string;
    content: unknown;
    missingDays: string[];
    generatedAt: Date;
  }): Promise<ReportRecord>;
  updateSummary(type: string, periodKey: string, version: string, summary: string | null): Promise<ReportRecord | null>;
  publish(type: string, periodKey: string, actor: { emp: string; name: string }, at: Date): Promise<ReportRecord | null>;
  unpublish(type: string, periodKey: string, at: Date): Promise<ReportRecord | null>;
}

function bufToHex(v: unknown): string {
  if (Buffer.isBuffer(v)) return v.toString('hex');
  if (v instanceof Uint8Array) return Buffer.from(v).toString('hex');
  return String(v ?? '');
}

function toIso(v: Date | string): string {
  return v instanceof Date ? v.toISOString() : new Date(v).toISOString();
}

/**
 * 將缺漏日期清單序列化為符合 NVARCHAR(400) 長度限制的合法 JSON 陣列(V5-M1):
 * 超過 maxLen 時保留前段完整日期並在末尾加 "…",絕不切壞 JSON。
 */
export function serializeMissingDays(days: readonly string[], maxLen = 400): string | null {
  if (!days.length) return null;
  const full = JSON.stringify(days);
  if (full.length <= maxLen) return full;
  const out: string[] = [];
  for (const d of days) {
    const candidate = JSON.stringify([...out, d, '…']);
    if (candidate.length > maxLen) break;
    out.push(d);
  }
  out.push('…');
  return JSON.stringify(out);
}

export function parseMissingDays(raw: string | null): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.map(String) : [];
  } catch {
    return raw.split(',').map((s) => s.trim()).filter(Boolean);
  }
}

interface RawReportRow {
  id: number;
  type: string;
  period_key: string;
  status: string;
  summary: string | null;
  content: string;
  missing_days: string | null;
  generated_at: Date;
  published_at: Date | null;
  published_by_emp: string | null;
  published_by_name: string | null;
  row_ver: Buffer;
}

function mapSummary(r: RawReportRow): ReportSummaryItem {
  return {
    type: r.type as ReportSummaryItem['type'],
    periodKey: r.period_key,
    status: r.status === 'published' ? 'published' : 'draft',
    missingDays: parseMissingDays(r.missing_days),
    generatedAt: toIso(r.generated_at),
    publishedAt: r.published_at ? toIso(r.published_at) : null,
    publishedBy: r.published_by_emp ? { emp: r.published_by_emp, name: r.published_by_name ?? '' } : null,
    version: bufToHex(r.row_ver),
  };
}

function mapRecord(r: RawReportRow): ReportRecord {
  return {
    ...mapSummary(r),
    summary: r.summary ?? null,
    content: JSON.parse(r.content),
  };
}

export function createReportDbStore(client: NetOpsDbClient): ReportStore {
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

  async function selectOne(txOrPool: sql.Transaction | sql.ConnectionPool, type: string, periodKey: string): Promise<RawReportRow | null> {
    const req = txOrPool instanceof sql.Transaction ? new sql.Request(txOrPool) : txOrPool.request();
    req.input('type', sql.VarChar(10), type);
    req.input('pk', sql.VarChar(10), periodKey);
    const res = await req.query<RawReportRow>(
      `SELECT id, type, period_key, status, summary, content, missing_days, generated_at, published_at, published_by_emp, published_by_name, row_ver
         FROM netops.report WHERE type = @type AND period_key = @pk`,
    );
    return res.recordset[0] ?? null;
  }

  return {
    async list({ type, includeDrafts }) {
      return client.withDb(async (_db, pool) => {
        const req = pool.request();
        const conds: string[] = [];
        if (type) {
          req.input('type', sql.VarChar(10), type);
          conds.push('type = @type');
        }
        if (!includeDrafts) {
          conds.push("status = 'published'");
        }
        const where = conds.length ? `WHERE ${conds.join(' AND ')}` : '';
        const res = await req.query<RawReportRow>(
          `SELECT id, type, period_key, status, NULL AS summary, '{}' AS content, missing_days, generated_at, published_at, published_by_emp, published_by_name, row_ver
             FROM netops.report ${where} ORDER BY period_key DESC, type ASC`,
        );
        return res.recordset.map(mapSummary);
      });
    },

    async get(type, periodKey) {
      return client.withDb(async (_db, pool) => {
        const row = await selectOne(pool, type, periodKey);
        return row ? mapRecord(row) : null;
      });
    },

    async upsertDraft(input) {
      return runTx(async (tx) => {
        const cur = await selectOne(tx, input.type, input.periodKey);
        if (cur && cur.status === 'published') {
          throw new AppError(409, 'NETOPS_REPORT_PUBLISHED', '報告已發布,請先撤回發布後再重新產生');
        }
        const contentJson = JSON.stringify(input.content);
        const missingJson = serializeMissingDays(input.missingDays, 400);
        if (cur) {
          const upd = new sql.Request(tx);
          upd.input('id', sql.BigInt, cur.id);
          upd.input('content', sql.NVarChar(sql.MAX), contentJson);
          upd.input('missing', sql.NVarChar(400), missingJson);
          upd.input('at', sql.DateTime2(3), input.generatedAt);
          await upd.query(
            `UPDATE netops.report SET content = @content, missing_days = @missing, generated_at = @at WHERE id = @id`,
          );
        } else {
          const ins = new sql.Request(tx);
          ins.input('type', sql.VarChar(10), input.type);
          ins.input('pk', sql.VarChar(10), input.periodKey);
          ins.input('content', sql.NVarChar(sql.MAX), contentJson);
          ins.input('missing', sql.NVarChar(400), missingJson);
          ins.input('at', sql.DateTime2(3), input.generatedAt);
          await ins.query(
            `INSERT INTO netops.report (type, period_key, status, summary, content, missing_days, generated_at)
             VALUES (@type, @pk, 'draft', NULL, @content, @missing, @at)`,
          );
        }
        const next = await selectOne(tx, input.type, input.periodKey);
        return mapRecord(next!);
      });
    },

    async updateSummary(type, periodKey, version, summary) {
      return runTx(async (tx) => {
        const cur = await selectOne(tx, type, periodKey);
        if (!cur) return null;
        if (cur.status === 'published') {
          throw new AppError(409, 'NETOPS_REPORT_PUBLISHED', '報告已發布,請先撤回發布後再編輯摘要');
        }
        const verBuf = Buffer.from(version, 'hex');
        const upd = new sql.Request(tx);
        upd.input('id', sql.BigInt, cur.id);
        upd.input('ver', sql.Binary, verBuf);
        upd.input('summary', sql.NVarChar(2000), summary);
        const res = await upd.query(`UPDATE netops.report SET summary = @summary WHERE id = @id AND row_ver = @ver`);
        if (!res.rowsAffected[0]) {
          throw new AppError(409, 'NETOPS_REPORT_VERSION_CONFLICT', '報告已被其他人修改,請重新載入');
        }
        const next = await selectOne(tx, type, periodKey);
        return next ? mapRecord(next) : null;
      });
    },

    async publish(type, periodKey, actor, at) {
      return runTx(async (tx) => {
        const cur = await selectOne(tx, type, periodKey);
        if (!cur) return null;
        const upd = new sql.Request(tx);
        upd.input('id', sql.BigInt, cur.id);
        upd.input('at', sql.DateTime2(3), at);
        upd.input('emp', sql.NVarChar(20), actor.emp);
        upd.input('name', sql.NVarChar(50), actor.name);
        await upd.query(
          `UPDATE netops.report SET status = 'published', published_at = @at, published_by_emp = @emp, published_by_name = @name WHERE id = @id`,
        );
        const next = await selectOne(tx, type, periodKey);
        return next ? mapRecord(next) : null;
      });
    },

    async unpublish(type, periodKey, at) {
      return runTx(async (tx) => {
        const cur = await selectOne(tx, type, periodKey);
        if (!cur) return null;
        if (cur.status === 'published') {
          const arch = new sql.Request(tx);
          arch.input('rid', sql.BigInt, cur.id);
          arch.input('summary', sql.NVarChar(2000), cur.summary);
          arch.input('content', sql.NVarChar(sql.MAX), cur.content);
          arch.input('pubAt', sql.DateTime2(3), cur.published_at);
          arch.input('archAt', sql.DateTime2(3), at);
          await arch.query(
            `INSERT INTO netops.report_history (report_id, summary, content, published_at, archived_at)
             VALUES (@rid, @summary, @content, @pubAt, @archAt)`,
          );

          // 每份報告保留最近 5 版(§4.5,SQL Server 2012 語法)
          const trim = new sql.Request(tx);
          trim.input('rid', sql.BigInt, cur.id);
          await trim.query(
            `DELETE FROM netops.report_history
              WHERE report_id = @rid
                AND id NOT IN (SELECT TOP 5 id FROM netops.report_history WHERE report_id = @rid ORDER BY id DESC)`,
          );
        }

        const upd = new sql.Request(tx);
        upd.input('id', sql.BigInt, cur.id);
        await upd.query(
          `UPDATE netops.report SET status = 'draft', published_at = NULL, published_by_emp = NULL, published_by_name = NULL WHERE id = @id`,
        );
        const next = await selectOne(tx, type, periodKey);
        return next ? mapRecord(next) : null;
      });
    },
  };
}
