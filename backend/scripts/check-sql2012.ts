/**
 * 靜態檢查 db/migrations/**\/migration.sql:
 *   1. SQL Server 2012 相容性(docs/DATABASE.md §0;同 Gateway / 附件服務)
 *   2. Schema 邊界:只能操作 netops.,不可出現 CREATE SCHEMA 或 gw / file_svc / dbo / drizzle
 * CI check:backend 階段執行;有違規即以非 0 結束。
 *
 *   npm run db:check-2012
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { findMigrationBoundaryViolations, findSql2012Violations } from '../src/infra/db/sql2012-guard.js';

function collect(target: string): string[] {
  if (!existsSync(target)) return [];
  const st = statSync(target);
  if (st.isFile()) return target.endsWith('.sql') ? [target] : [];
  return readdirSync(target).flatMap((name) => collect(path.join(target, name)));
}

const targets = process.argv.slice(2);
const files = (targets.length ? targets : ['db/migrations']).flatMap(collect).sort();

if (!files.length) {
  console.error('找不到任何 migration .sql 檔案。');
  process.exit(1);
}

let failed = 0;
for (const file of files) {
  const sql = readFileSync(file, 'utf8');
  for (const v of [...findSql2012Violations(sql), ...findMigrationBoundaryViolations(sql)]) {
    failed++;
    console.error(`${file}:${v.line}  [${v.rule}] ${v.match}  — ${v.since};${v.hint}`);
  }
}

if (failed) {
  console.error(`\n共 ${failed} 處違規。`);
  process.exit(1);
}
console.log(`已檢查 ${files.length} 個檔案,未發現 SQL Server 2012 不相容語法或 schema 越界。`);
