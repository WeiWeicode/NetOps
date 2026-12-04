/**
 * NetOps SQL Server 2012 連線池與 Drizzle 封裝(docs/DATABASE.md §0.1、ARCHITECTURE D51)。
 *   - 內網 SQL Server 2012 RTM 不支援 TLS 1.2,encrypt: false(與 Gateway / 附件服務一致)
 *   - 連線逾時預設 5 秒以內(企劃 §3.6),連不上時轉成 HTTP 424 NETOPS_DB_UNAVAILABLE(不回 5xx 觸發 BFF 斷路器)
 *   - modules/ 不直接寫 SQL,一律經 infra/db 的具名函式存取
 */
import sql from 'mssql';
import { drizzle, type NodeMsSqlDatabase } from 'drizzle-orm/node-mssql';
import type { Logger as DrizzleLogger } from 'drizzle-orm/logger';
import { AppError } from '../../errors.js';
import * as schema from './schema.js';
import { findSql2012Violations, Sql2012CompatError } from './sql2012-guard.js';

export type NetOpsDatabase = NodeMsSqlDatabase<typeof schema>;

export interface NetOpsDbConfig {
  host: string;
  port: number;
  database: string;
  user: string;
  password: string;
  /** 連線逾時(毫秒,上限 5000ms;企劃 §3.6) */
  connectTimeoutMs: number;
  /** 查詢逾時(毫秒) */
  requestTimeoutMs: number;
}

export async function openNetOpsPool(
  cfg: NetOpsDbConfig,
  opts: { appName: string; poolMax?: number; requestTimeoutMs?: number },
): Promise<sql.ConnectionPool> {
  const pool = new sql.ConnectionPool({
    server: cfg.host,
    port: cfg.port,
    database: cfg.database,
    user: cfg.user,
    password: cfg.password,
    connectionTimeout: cfg.connectTimeoutMs,
    requestTimeout: opts.requestTimeoutMs ?? cfg.requestTimeoutMs,
    pool: { min: 0, max: opts.poolMax ?? 10, idleTimeoutMillis: 30_000 },
    options: { encrypt: false, trustServerCertificate: true, appName: opts.appName, useUTC: true, enableArithAbort: true },
  });
  await pool.connect();
  return pool;
}

/** 開發 / 測試:檢查 Drizzle 產生的每一句 SQL 是否含 SQL Server 2012 不支援的語法(比照 Gateway) */
class Sql2012GuardLogger implements DrizzleLogger {
  logQuery(query: string): void {
    const violations = findSql2012Violations(query);
    if (violations.length) throw new Sql2012CompatError(violations, query);
  }
}

export function createNetOpsDb(pool: sql.ConnectionPool, guard = false): NetOpsDatabase {
  return drizzle({ client: pool, schema, ...(guard ? { logger: new Sql2012GuardLogger() } : {}) });
}

const UNAVAILABLE_CODES = new Set([
  'ESOCKET',
  'ETIMEOUT',
  'ECONNCLOSED',
  'EINSTLOOKUP',
  'ELOGIN',
  'ENOTOPEN',
  'ECONNREFUSED',
  'EHOSTUNREACH',
  'ETIMEDOUT',
]);

export function isDbUnavailableError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as { code?: unknown; originalError?: unknown; cause?: unknown };
  if (typeof e.code === 'string' && UNAVAILABLE_CODES.has(e.code)) return true;
  if (e.originalError && isDbUnavailableError(e.originalError)) return true;
  if (e.cause && isDbUnavailableError(e.cause)) return true;
  return false;
}

export function toDbUnavailableError(err: unknown): AppError {
  return new AppError(424, 'NETOPS_DB_UNAVAILABLE', 'NetOps 資料庫暫時無法連線', undefined);
}

export interface NetOpsDbClient {
  /** 取得可用連線並執行查詢;資料庫連不上時拋出 424 NETOPS_DB_UNAVAILABLE */
  withDb<T>(fn: (db: NetOpsDatabase, pool: sql.ConnectionPool) => Promise<T>): Promise<T>;
  /** 健康檢查(不拋例外) */
  ping(): Promise<boolean>;
  /** 關閉連線池 */
  close(): Promise<void>;
}

/**
 * 具容錯的 NetOps DB 用戶端:延遲連線(資料庫暫時停止時不影響 netops-api 啟動與 PA / AD 頁面),
 * 連線斷開時下次請求自動重連,連線失敗一律拋 424 NETOPS_DB_UNAVAILABLE(企劃 §3.6)。
 */
export function createNetOpsDbClient(
  cfg: NetOpsDbConfig,
  opts: { appName?: string; poolMax?: number; guard?: boolean; openPool?: typeof openNetOpsPool } = {},
): NetOpsDbClient {
  const open = opts.openPool ?? openNetOpsPool;
  const appName = opts.appName ?? 'netops-api';
  const guard = opts.guard ?? false;
  let pool: sql.ConnectionPool | null = null;
  let db: NetOpsDatabase | null = null;
  let connecting: Promise<sql.ConnectionPool> | null = null;

  async function ensurePool(): Promise<{ db: NetOpsDatabase; pool: sql.ConnectionPool }> {
    if (pool && pool.connected && db) return { db, pool };
    if (!connecting) {
      connecting = open(cfg, { appName, poolMax: opts.poolMax })
        .then((p) => {
          pool = p;
          db = createNetOpsDb(p, guard);
          return p;
        })
        .catch((err) => {
          pool = null;
          db = null;
          throw err;
        })
        .finally(() => {
          connecting = null;
        });
    }
    const p = await connecting;
    return { db: db ?? createNetOpsDb(p, guard), pool: p };
  }

  return {
    async withDb<T>(fn: (d: NetOpsDatabase, p: sql.ConnectionPool) => Promise<T>): Promise<T> {
      try {
        const ctx = await ensurePool();
        return await fn(ctx.db, ctx.pool);
      } catch (err) {
        if (err instanceof AppError) throw err;
        if (isDbUnavailableError(err)) {
          const old = pool;
          pool = null;
          db = null;
          void old?.close().catch(() => undefined);
          throw toDbUnavailableError(err);
        }
        throw err;
      }
    },
    async ping(): Promise<boolean> {
      try {
        await this.withDb(async (_d, p) => {
          await p.request().query('SELECT 1 AS ok');
        });
        return true;
      } catch {
        return false;
      }
    },
    async close(): Promise<void> {
      const old = pool;
      pool = null;
      db = null;
      await old?.close().catch(() => undefined);
    },
  };
}
