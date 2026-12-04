# IR / RP DB-1(Drizzle 資料庫存取層、baseline migration 與 Compose 接線):測試報告

## 1. 環境

- 分支:`feature/db-1-netops-db`(自 `origin/develop` `a947a15` 開出)
- 部署區:本機開發機(Windows,Node v24);本機無 `backend/.env` 故未直連 `10.10.130.220` 執行 `test:db-int` 與 `db:migrate`
- 執行指令(皆於 `backend/` 目錄):
  1. `npm run typecheck`
  2. `npm run db:check-2012`
  3. `npm run db:generate`(驗證 Drizzle schema 與快照無差異)
  4. `npm test`
  5. `npm run test:db-int`
  6. `npm run build`

## 2. 結果

| 項目 | 通過 | 失敗 | 略過 | 備註 |
| --- | --- | --- | --- | --- |
| `npm run typecheck` | 1 | 0 | 0 | `tsc -p tsconfig.json --noEmit` 通過 |
| `npm run db:check-2012` | 1 | 0 | 0 | 檢查 `db/migrations/20261204023759_init/migration.sql`,0 項 SQL 2012 或 schema 越界違規 |
| `npm run db:generate` | 1 | 0 | 0 | `No schema changes, nothing to migrate` |
| `npm test`(單元測試) | 721 | 0 | 0 | 186 suites(含新增 `test/unit/db.test.ts` 7 項測試),耗時約 61.6 秒 |
| `npm run test:db-int`(SQL Server 整合測試) | 0 | 0 | 1 | 未設定 `NETOPS_TEST_DB_NAME`,依設計略過(不影響 CI `check:ingest-int`) |
| `npm run build` | 1 | 0 | 0 | `tsc -p tsconfig.build.json` 通過 |

## 3. 失敗項目

無。

## 4. 可能問題

1. **`test:db-int` 與 `db:migrate` 尚未於真實 SQL Server 2012 RTM (`10.10.130.220`) 實跑**:因本機未配置 `.env`(AI 不讀寫機密),baseline migration 在「已有 10 張表」與「清空 `netops` schema 後從零建表」兩種情境,以及 `netops_app` 被拒 `UPDATE / DELETE` `incident_entry` / `incident_evidence` 的實機驗證,需由需求方在開發機設定 `.env` 後執行 `npm run test:db-int` 與 `npm run db:migrate` 確認。
2. **`mssql` 與 `@types/mssql` 版本調整**:為對齊 Gateway 與 `giga-file-service` 鎖定的 `drizzle-orm@1.0.0-rc.4`(其 `peerOptional` 要求 `mssql@^11.0.1` 與 `@types/mssql@^9.1.4`),本變更將 `backend/package.json` 的 `mssql` 由 `12.7.14`(原 `overrides.tedious: 20.3.9`)降回與 Gateway 相同的 `11.0.2`、`@types/mssql` 改為 `9.1.11`。既有 SmartIT 查詢(`infra/mssql/smartit.ts`)已通過型別檢查、建置與全數單元測試,但主機 2 / 3 實際連 SmartIT SQL Server 2019(TLS)的行為建議於測試區部署後觀察一次。
3. **跨 repo 登記**:Gateway `docs/DATABASE.md` 加註 schema `netops` 屬 NetOps 屬跨 repo 變更,尚未在本 MR 修改(將另開 Gateway MR)。

## 5. 建議的處理項目

1. **請 Claude 審查本 MR**:包含敏感變更(`backend/db/migrations/`、`deploy/docker-compose.yml`、`.gitlab-ci.yml`)與 `mssql` 版本對齊 Gateway。
2. **需求方開發機實跑**:MR 合併後,依 `docs/DATABASE.md` §0.3 於開發機執行:
   - `npm run test:db-int`(對 `giganexus_gw_poc_test` 驗證清空重建、baseline 冪等、SQL 2012 守門與 `DENY UPDATE, DELETE`)
   - `npm run db:migrate`(依序對 `giganexus_gw_test`、`giganexus_gw_poc_test`、`giganexus_gw` 寫入 baseline 紀錄至 `netops.__netops_migrations`)
3. **另開 Gateway MR**:於 `giga-api-gateway-bff/docs/DATABASE.md` 開頭加註 schema `netops` 屬 NetOps。
