# IR / RP DB-0(SQL Server schema 與帳號初始化腳本):測試報告

## 1. 環境

- 分支:`feature/db-0-netops-schema`(自 `origin/develop` `f00e084` 開出;含 MR !222 審查修正 M1、S1、建議 1–5,見 `docs/archive/reviews/2026-12-04-db-0-netops-schema.md`)
- 部署區:本機開發機(Windows);**未連線至 `10.10.130.220` 執行 `sa` 腳本**(依 `AGENT.md` §7.5 與企劃 §6 DB-0,由需求方本人實機執行)
- 執行指令:
  1. SQL Server 2012 靜態語法檢查(以 `../giga-file-service/file-api/dist/src/db/sql2012-guard.js` 的 `findSql2012Violations` 檢查修正後的 `deploy/db/01-netops-schema.sql`)
  2. `cd backend && npm test`(確認現有後端單元測試未受影響;審查修正未更動 `backend/`)

## 2. 結果

| 項目 | 通過 | 失敗 | 略過 | 備註 |
| --- | --- | --- | --- | --- |
| SQL Server 2012 靜態語法檢查(`01-netops-schema.sql`,M1/S1 修正後重跑) | 1 | 0 | 0 | 0 項違規(無 `CREATE OR ALTER`、`DROP IF EXISTS`、JSON 函式、`STRING_AGG`、`TRIM` 等 2016+ 語法) |
| `backend` 單元測試(`npm test`) | 714 | 0 | 0 | 182 suites,耗時約 51.8 秒(審查修正只動 `deploy/db/` 與 `docs/`,未更動 `backend/`) |
| SQL Server 2012 實機執行與權限負向驗證 | 0 | 0 | 1 | DB-0 須由需求方以 `sa` 在 `10.10.130.220` 實機執行(見 `deploy/db/README.md` §4) |

## 3. 失敗項目

無。

## 4. 可能問題

1. **尚未於真實 SQL Server 2012 RTM (`11.00.2100`) 執行**:靜態語法檢查雖為 0 違規,但 `sqlcmd` 變數展開、`:on error exit`、跨庫 `sp_executesql` 查詢 `sys.database_principals`、`CREATE LOGIN ... CHECK_POLICY = ON, CHECK_EXPIRATION = OFF`、`ALTER ROLE ... ADD MEMBER` 仍須於需求方實機執行時驗證。
2. **密碼特殊字元限制**:`deploy/db/01-netops-schema.sql` 透過 T-SQL 字串常值讀入 `N'$(NETOPS_APP_PASSWORD)'` / `N'$(NETOPS_MIGRATE_PASSWORD)'`,若密碼含單引號 `'` 會造成 T-SQL 語法錯誤,若格式為 `$(...)` 會被視為未展開變數。已在 `deploy/db/README.md` §3 明示密碼勿含單引號與 `$(`。
3. **稽核防竄改 `DENY` 的生效時機**:DB-0 首次執行時 `netops.incident_entry` 與 `netops.incident_evidence` 尚未建立,SQL Server 不允許對不存在的資料表下 `DENY`,故 DB-0 只會對 `[netops_app_role]` 授與 schema 層級 DML 並印出提示。**必須在 DB-1 初始 migration 建表後立即補下兩張表的 `DENY UPDATE, DELETE`**,且在 `test:int` 納入「以 `netops_app` 嘗試 `UPDATE` / `DELETE` 被拒」的整合測試。
4. **(已解決 — MR !222 M1)** 正式區與測試區帳號共用風險:已改為強制隔離(測試兩庫 `netops_app` / `netops_migrate`,正式庫 `netops_prod_app` / `netops_prod_migrate`),腳本以 `SUSER_SID` 跨庫比對 `sys.database_principals.sid` 阻擋同一 LOGIN 跨環境使用,並於既有 USER 存在時比對 SID 防止孤立使用者(S1)。

## 5. 建議的處理項目

1. **請 Claude 複審 MR !222**:確認 M1、S1 與建議 1–5 皆已正確修正(審查紀錄 `docs/archive/reviews/2026-12-04-db-0-netops-schema.md`)。
2. **需求方實機執行與驗證**:MR 合併後,由需求方依 `deploy/db/README.md` 在 `10.10.130.220` 分別執行 A-1(測試兩庫)與 A-2(正式庫),完成 §4 全部負向權限驗證與重跑冪等驗證,並以 §1 SQL 確認 `giganexus_gw` / `giganexus_gw_test` 每日備份。
3. **DB-1 接續事項**(依審查紀錄提醒):於 DB-1 初始 migration 先確認 `DATABASE_PRINCIPAL_ID(N'netops_app_role')` 存在再補下兩張表的 `DENY UPDATE, DELETE`;`test:int` 驗證 `netops_app` `UPDATE` `incident_entry` 被拒;確認 Drizzle MSSQL migrator 不會執行 `CREATE SCHEMA`;補齊主機 2 / 主機 3 機密腳本(`netops_prod_migrate` 不放任何主機)。
