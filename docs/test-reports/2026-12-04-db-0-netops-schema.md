# IR / RP DB-0(SQL Server schema 與帳號初始化腳本):測試報告

## 1. 環境

- 分支:`feature/db-0-netops-schema`(自 `origin/develop` `f00e084` 開出)
- 部署區:本機開發機(Windows);**未連線至 `10.10.130.220` 執行 `sa` 腳本**(依 `AGENT.md` §7.5 與企劃 §6 DB-0,由需求方本人實機執行)
- 執行指令:
  1. SQL Server 2012 靜態語法檢查(以 `../giga-file-service/file-api/dist/src/db/sql2012-guard.js` 的 `findSql2012Violations` 檢查 `deploy/db/01-netops-schema.sql`)
  2. `cd backend && npm test`(確認現有後端單元測試未受影響)

## 2. 結果

| 項目 | 通過 | 失敗 | 略過 | 備註 |
| --- | --- | --- | --- | --- |
| SQL Server 2012 靜態語法檢查(`01-netops-schema.sql`) | 1 | 0 | 0 | 0 項違規(無 `CREATE OR ALTER`、`DROP IF EXISTS`、JSON 函式、`STRING_AGG`、`TRIM` 等 2016+ 語法) |
| `backend` 單元測試(`npm test`) | 714 | 0 | 0 | 182 suites,耗時約 51.8 秒 |
| SQL Server 2012 實機執行與權限負向驗證 | 0 | 0 | 1 | DB-0 須由需求方以 `sa` 在 `10.10.130.220` 實機執行(見 `deploy/db/README.md` §4) |

## 3. 失敗項目

無。

## 4. 可能問題

1. **尚未於真實 SQL Server 2012 RTM (`11.00.2100`) 執行**:靜態語法檢查雖為 0 違規,但 `sqlcmd` 變數展開、`:on error exit`、`CREATE LOGIN ... CHECK_POLICY = ON` 受限於目標主機的 Windows 密碼原則與 `sqlcmd` 版本,仍須於需求方實機執行時驗證。
2. **密碼特殊字元限制**:`deploy/db/01-netops-schema.sql` 第 103、123 行透過 T-SQL 字串常值讀入 `N'$(NETOPS_APP_PASSWORD)'` / `N'$(NETOPS_MIGRATE_PASSWORD)'`,若密碼含單引號 `'` 會造成 T-SQL 語法錯誤,若格式為 `$(...)` 會被視為未展開變數。已在 `deploy/db/README.md` §3 明示密碼勿含單引號與 `$(`。
3. **稽核防竄改 `DENY` 的生效時機**:DB-0 首次執行時 `netops.incident_entry` 與 `netops.incident_evidence` 尚未建立,SQL Server 不允許對不存在的資料表下 `DENY`,故 DB-0 只會對 `[netops_app_role]` 授與 schema 層級 DML 並印出提示。**必須在 DB-1 初始 migration 建表後立即補下兩張表的 `DENY UPDATE, DELETE`**,且在 `test:int` 納入「以 `netops_app` 嘗試 `UPDATE` / `DELETE` 被拒」的整合測試。
4. **正式區與測試區帳號共用風險**:企劃 §3.6 預設三個資料庫皆使用 `netops_app` / `netops_migrate`;若三個庫共用同一個 Server LOGIN,測試區帳密將同時能登入正式庫 `giganexus_gw`。腳本已支援透過 `NETOPS_APP_LOGIN` / `NETOPS_MIGRATE_LOGIN` 變數於正式區改用 `netops_prod_app` / `netops_prod_migrate`,並在 `deploy/db/README.md` §2 提醒需求方決定。

## 5. 建議的處理項目

1. **合併前審查**:本 MR 屬於敏感變更(資料庫、部署),請 Claude 審查 `deploy/db/01-netops-schema.sql` 與 `deploy/db/README.md`,並將審查紀錄寫入 `docs/reviews/`。
2. **需求方實機執行與驗證**:MR 合併後,由需求方依 `deploy/db/README.md` 在 `10.10.130.220` 對 `giganexus_gw_test`、`giganexus_gw_poc_test`、`giganexus_gw` 執行腳本,完成 §4 負向權限驗證與重跑冪等驗證,並確認 `giganexus_gw` / `giganexus_gw_test` 每日備份排程。
3. **DB-1 接續事項**:於 DB-1 初始 migration 補上 `DENY UPDATE, DELETE ON OBJECT::[netops].[incident_entry]` / `[netops].[incident_evidence] TO [netops_app_role]`,並補齊主機 2 / 主機 3 的 `DB_PASSWORD_FILE` 機密腳本。
