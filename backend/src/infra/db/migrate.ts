/**
 * 開發機手動套用 db/migrations(Drizzle migrator;docs/DATABASE.md §0.2、企劃 §6 DB-1):
 *   - 紀錄表 netops.__netops_migrations(不可用 Gateway 的 drizzle schema,Gateway reset-test-db 會清掉)
 *   - 以 migrate 帳號(NETOPS_MIGRATE_USER / NETOPS_MIGRATE_PASSWORD[_FILE])執行,只有 schema netops 權限
 *   - 不接 CI、migrate 帳號不放任何主機(正式區由需求方在開發機以 netops_prod_migrate 執行)
 *
 * 執行:cd backend && npm run db:migrate
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { migrate } from 'drizzle-orm/node-mssql/migrator';
import { createNetOpsDb, openNetOpsPool, type NetOpsDbConfig } from './client.js';

export const MIGRATIONS_FOLDER = path.resolve(process.cwd(), 'db/migrations');
export const MIGRATIONS_SCHEMA = 'netops';
export const MIGRATIONS_TABLE = '__netops_migrations';

function req(name: string, value: string | undefined): string {
  const v = value?.trim();
  if (!v) throw new Error(`缺少必要設定:${name}`);
  return v;
}

function readMigratePassword(env: NodeJS.ProcessEnv): string {
  const file = env.NETOPS_MIGRATE_PASSWORD_FILE?.trim();
  if (file) {
    const content = readFileSync(file, 'utf8').trim();
    if (!content) throw new Error('NETOPS_MIGRATE_PASSWORD_FILE 內容為空');
    return content;
  }
  return req('NETOPS_MIGRATE_PASSWORD(或 NETOPS_MIGRATE_PASSWORD_FILE)', env.NETOPS_MIGRATE_PASSWORD);
}

export function migrateSqlConfig(env: NodeJS.ProcessEnv = process.env, database?: string): NetOpsDbConfig {
  const port = Number(env.NETOPS_DB_PORT ?? 1433);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`NETOPS_DB_PORT 無效:${env.NETOPS_DB_PORT}`);
  return {
    host: req('NETOPS_DB_HOST', env.NETOPS_DB_HOST),
    port,
    database: database ?? req('NETOPS_DB_NAME', env.NETOPS_DB_NAME),
    user: req('NETOPS_MIGRATE_USER', env.NETOPS_MIGRATE_USER),
    password: readMigratePassword(env),
    connectTimeoutMs: 15_000,
    requestTimeoutMs: 300_000,
  };
}

export async function runMigrations(
  cfg: NetOpsDbConfig,
  migrationsFolder = process.env.MIGRATIONS_FOLDER ?? MIGRATIONS_FOLDER,
): Promise<void> {
  const pool = await openNetOpsPool(cfg, { appName: 'giganexus-netops-migrate', poolMax: 1, requestTimeoutMs: 300_000 });
  try {
    await migrate(createNetOpsDb(pool), {
      migrationsFolder,
      migrationsSchema: MIGRATIONS_SCHEMA,
      migrationsTable: MIGRATIONS_TABLE,
    });
  } finally {
    await pool.close();
  }
}

// 以 pathToFileURL 比對:Windows 的 argv[1] 為 D:\...,直接接 file:// 不相等(同 Gateway / 附件服務)
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const cfg = migrateSqlConfig();
  runMigrations(cfg)
    .then(() => console.log(`${cfg.database}:migration 完成(schema ${MIGRATIONS_SCHEMA},紀錄表 ${MIGRATIONS_SCHEMA}.${MIGRATIONS_TABLE})`))
    .catch((err: unknown) => {
      console.error('migration 失敗', err);
      process.exit(1);
    });
}
