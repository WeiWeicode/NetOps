/**
 * 每日統計資料庫存取層(RP-1;docs/INCIDENT-REPORT-PLAN.md §4.4、docs/DATABASE.md §2)。
 * 所有對 netops.daily_metric / daily_top / daily_rollup_status 的 SQL 皆集中於此,僅用 SQL Server 2012 語法。
 */
import sql from 'mssql';
import type { NetOpsDbClient } from './client.js';

export interface DailyMetricRow {
  day: string;
  source: string;
  metric: string;
  value: number;
}

export interface DailyTopRow {
  day: string;
  source: string;
  dimension: string;
  rankNo: number;
  name: string;
  value: number;
  extra: string | null;
}

export type DailyRollupStatus = 'ok' | 'failed' | 'nodata';

export interface DailyRollupStatusRow {
  day: string;
  source: string;
  rollupVersion: number;
  status: DailyRollupStatus;
  error: string | null;
  computedAt: string;
}

export interface DailyRollupPayload {
  metrics: Record<string, number>;
  tops: Record<string, { name: string; value: number; extra?: string | null }[]>;
}

export interface DailyMetricStore {
  /** 同一交易內先刪該天該來源再寫入(冪等)並更新 daily_rollup_status 為 ok */
  replaceDay(day: string, source: string, rollupVersion: number, payload: DailyRollupPayload, computedAt: Date): Promise<void>;
  /** 記錄某天某來源計算失敗(真正錯誤:查詢失敗、逾時、連線錯誤) */
  recordFailure(day: string, source: string, rollupVersion: number, error: string, computedAt: Date): Promise<void>;
  /** 記錄某天某來源無資料(P3:超過保留期或早於來源最早資料,不列 failed、不重試) */
  recordNoData(day: string, source: string, rollupVersion: number, reason: string, computedAt: Date): Promise<void>;
  /** 讀取期間內指標 */
  readMetrics(fromDay: string, toDay: string, source?: string): Promise<DailyMetricRow[]>;
  /** 讀取期間內排行 */
  readTops(fromDay: string, toDay: string, source?: string, dimension?: string): Promise<DailyTopRow[]>;
  /** 讀取每日統計狀態(可選期間) */
  readStatus(fromDay?: string, toDay?: string): Promise<DailyRollupStatusRow[]>;
}

function fmtDay(v: Date | string): string {
  if (typeof v === 'string') return v.slice(0, 10);
  return v.toISOString().slice(0, 10);
}

function toIso(v: Date | string): string {
  return v instanceof Date ? v.toISOString() : new Date(v).toISOString();
}

export function createDailyMetricDbStore(client: NetOpsDbClient): DailyMetricStore {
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
    async replaceDay(day, source, rollupVersion, payload, computedAt) {
      await runTx(async (tx) => {
        const delM = new sql.Request(tx);
        delM.input('day', sql.Date, day);
        delM.input('source', sql.VarChar(20), source);
        await delM.query(`DELETE FROM netops.daily_metric WHERE day = @day AND source = @source`);

        const delT = new sql.Request(tx);
        delT.input('day', sql.Date, day);
        delT.input('source', sql.VarChar(20), source);
        await delT.query(`DELETE FROM netops.daily_top WHERE day = @day AND source = @source`);

        for (const [metric, value] of Object.entries(payload.metrics)) {
          const insM = new sql.Request(tx);
          insM.input('day', sql.Date, day);
          insM.input('source', sql.VarChar(20), source);
          insM.input('metric', sql.VarChar(50), metric);
          insM.input('value', sql.BigInt, Math.round(value));
          await insM.query(
            `INSERT INTO netops.daily_metric (day, source, metric, value) VALUES (@day, @source, @metric, @value)`,
          );
        }

        for (const [dimension, rows] of Object.entries(payload.tops)) {
          const capped = rows.slice(0, 50);
          for (let i = 0; i < capped.length; i++) {
            const item = capped[i]!;
            const insT = new sql.Request(tx);
            insT.input('day', sql.Date, day);
            insT.input('source', sql.VarChar(20), source);
            insT.input('dimension', sql.VarChar(30), dimension);
            insT.input('rankNo', sql.SmallInt, i + 1);
            insT.input('name', sql.NVarChar(200), item.name.slice(0, 200));
            insT.input('value', sql.BigInt, Math.round(item.value));
            insT.input('extra', sql.NVarChar(400), item.extra ? item.extra.slice(0, 400) : null);
            await insT.query(
              `INSERT INTO netops.daily_top (day, source, dimension, rank_no, name, value, extra)
               VALUES (@day, @source, @dimension, @rankNo, @name, @value, @extra)`,
            );
          }
        }

        const up = new sql.Request(tx);
        up.input('day', sql.Date, day);
        up.input('source', sql.VarChar(20), source);
        up.input('ver', sql.Int, rollupVersion);
        up.input('at', sql.DateTime2(3), computedAt);
        await up.query(`
          UPDATE netops.daily_rollup_status
             SET rollup_version = @ver, status = 'ok', error = NULL, computed_at = @at
           WHERE day = @day AND source = @source;
          IF @@ROWCOUNT = 0
            INSERT INTO netops.daily_rollup_status (day, source, rollup_version, status, error, computed_at)
            VALUES (@day, @source, @ver, 'ok', NULL, @at);
        `);
      });
    },

    async recordFailure(day, source, rollupVersion, error, computedAt) {
      await runTx(async (tx) => {
        const up = new sql.Request(tx);
        up.input('day', sql.Date, day);
        up.input('source', sql.VarChar(20), source);
        up.input('ver', sql.Int, rollupVersion);
        up.input('err', sql.NVarChar(500), error.slice(0, 500));
        up.input('at', sql.DateTime2(3), computedAt);
        await up.query(`
          UPDATE netops.daily_rollup_status
             SET rollup_version = @ver, status = 'failed', error = @err, computed_at = @at
           WHERE day = @day AND source = @source;
          IF @@ROWCOUNT = 0
            INSERT INTO netops.daily_rollup_status (day, source, rollup_version, status, error, computed_at)
            VALUES (@day, @source, @ver, 'failed', @err, @at);
        `);
      });
    },

    async recordNoData(day, source, rollupVersion, reason, computedAt) {
      await runTx(async (tx) => {
        const up = new sql.Request(tx);
        up.input('day', sql.Date, day);
        up.input('source', sql.VarChar(20), source);
        up.input('ver', sql.Int, rollupVersion);
        up.input('err', sql.NVarChar(500), reason.slice(0, 500));
        up.input('at', sql.DateTime2(3), computedAt);
        await up.query(`
          UPDATE netops.daily_rollup_status
             SET rollup_version = @ver, status = 'nodata', error = @err, computed_at = @at
           WHERE day = @day AND source = @source;
          IF @@ROWCOUNT = 0
            INSERT INTO netops.daily_rollup_status (day, source, rollup_version, status, error, computed_at)
            VALUES (@day, @source, @ver, 'nodata', @err, @at);
        `);
      });
    },

    async readMetrics(fromDay, toDay, source) {
      return client.withDb(async (_db, pool) => {
        const req = pool.request();
        req.input('from', sql.Date, fromDay);
        req.input('to', sql.Date, toDay);
        let where = 'day >= @from AND day <= @to';
        if (source) {
          req.input('source', sql.VarChar(20), source);
          where += ' AND source = @source';
        }
        const res = await req.query<{ day: Date; source: string; metric: string; value: number }>(
          `SELECT day, source, metric, value FROM netops.daily_metric WHERE ${where} ORDER BY day ASC, source ASC, metric ASC`,
        );
        return res.recordset.map((r) => ({
          day: fmtDay(r.day),
          source: r.source,
          metric: r.metric,
          value: Number(r.value),
        }));
      });
    },

    async readTops(fromDay, toDay, source, dimension) {
      return client.withDb(async (_db, pool) => {
        const req = pool.request();
        req.input('from', sql.Date, fromDay);
        req.input('to', sql.Date, toDay);
        let where = 'day >= @from AND day <= @to';
        if (source) {
          req.input('source', sql.VarChar(20), source);
          where += ' AND source = @source';
        }
        if (dimension) {
          req.input('dim', sql.VarChar(30), dimension);
          where += ' AND dimension = @dim';
        }
        const res = await req.query<{ day: Date; source: string; dimension: string; rank_no: number; name: string; value: number; extra: string | null }>(
          `SELECT day, source, dimension, rank_no, name, value, extra FROM netops.daily_top WHERE ${where} ORDER BY day ASC, source ASC, dimension ASC, rank_no ASC`,
        );
        return res.recordset.map((r) => ({
          day: fmtDay(r.day),
          source: r.source,
          dimension: r.dimension,
          rankNo: Number(r.rank_no),
          name: r.name,
          value: Number(r.value),
          extra: r.extra ?? null,
        }));
      });
    },

    async readStatus(fromDay, toDay) {
      return client.withDb(async (_db, pool) => {
        const req = pool.request();
        const conds: string[] = [];
        if (fromDay) {
          req.input('from', sql.Date, fromDay);
          conds.push('day >= @from');
        }
        if (toDay) {
          req.input('to', sql.Date, toDay);
          conds.push('day <= @to');
        }
        const where = conds.length ? `WHERE ${conds.join(' AND ')}` : '';
        const res = await req.query<{
          day: Date;
          source: string;
          rollup_version: number;
          status: string;
          error: string | null;
          computed_at: Date;
        }>(`SELECT day, source, rollup_version, status, error, computed_at FROM netops.daily_rollup_status ${where} ORDER BY day DESC, source ASC`);
        return res.recordset.map((r) => ({
          day: fmtDay(r.day),
          source: r.source,
          rollupVersion: Number(r.rollup_version),
          status: r.status === 'ok' ? 'ok' : r.status === 'nodata' ? 'nodata' : 'failed',
          error: r.error ?? null,
          computedAt: toIso(r.computed_at),
        }));
      });
    },
  };
}
