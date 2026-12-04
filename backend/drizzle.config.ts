// drizzle-kit 設定(docs/DATABASE.md §0.1;版本鎖定與 Gateway 相同)。
// 只用於 `npm run db:generate`(離線比對 schema 快照,不連資料庫);
// 套用 migration 一律在開發機執行 `npm run db:migrate`(紀錄表在 netops.__netops_migrations),禁止 drizzle-kit push。
export default {
  dialect: 'mssql',
  schema: './src/infra/db/schema.ts',
  out: './db/migrations',
  schemaFilter: ['netops'],
  breakpoints: true,
};
