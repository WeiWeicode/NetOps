# 測試報告:AO-2a AD 網域目錄快照資料庫層(Schema / Migration / `infra/db`)

## 1. 環境

- **分支 / Commit**:`feature/ao-2a-directory-schema`(自 `origin/develop` `34c8a70` 建立,落後 `0` 個 commit;待提交後補 commit)
- **部署區**:本機開發機(`dev`,不執行 `db:migrate`,不連線正式 / 測試庫)
- **執行指令**(目錄:`NetOps/backend/`):
  - `npm run typecheck`
  - `npm run db:check-2012`
  - `npm run build`
  - `npm test`
  - `npm run test:db-int`(本機未設定 `NETOPS_TEST_DB_NAME` 與 `.env`,依設計略過)

## 2. 結果

| 指令 | 通過 | 失敗 | 略過 | 說明 |
| --- | --- | --- | --- | --- |
| `npm run typecheck` | 1 | 0 | 0 | TypeScript 嚴格模式無錯誤 |
| `npm run db:check-2012` | 3 檔 | 0 | 0 | 檢查全部 3 支 migration SQL,無 SQL Server 2012 違規或 schema 越界 |
| `npm run build` | 1 | 0 | 0 | `tsconfig.build.json` 建置通過 |
| `npm test` | 933 | 0 | 0 | 含新增 `ad-directory-db.test.ts` 9 項測試(含 M1 成員存在性檢查)全數通過 |
| `npm run test:db-int` | 0 | 0 | 2 suites | 本機無 `NETOPS_TEST_DB_NAME`(避免存取實庫與機密檔),待需求方以 `giganexus_gw_poc_test` 實測 |

## 3. 失敗項目

無失敗項目。

## 4. 可能問題與潛在風險

1. **SQL Server 2012 實庫整合測試尚未於本機執行**:
   - **原因**:本機開發環境無 `backend/.env` 且規則禁止 AI 讀取機密或執行 `db:migrate`。
   - **相關檔案**:`backend/db/migrations/20261210071320_ao2a-ad-directory/migration.sql`、`backend/src/infra/db/ad-directory.ts`、`backend/test/integration/db.int.test.ts`
   - **影響範圍**:`ad_object` / `ad_group_member` / `ad_object_change` / `ad_vpn_group` / `ad_sync_run` 實際於 SQL Server 2012 RTM (`11.00.2100`) 的建表、重複套用冪等性、`DENY UPDATE, DELETE` 生效狀態與遞迴 CTE `listEffectiveGroupMembers` 執行結果尚未經真庫驗證。
   - **重現 / 驗證步驟**:在具 `giganexus_gw_poc_test` 連線設定的開發機執行 `cd backend && npm run test:db-int`。
2. **大型完整快照的交易時間**:
   - **原因**:`applySyncBatch` 在單一交易內逐筆執行參數化 `UPDATE / IF @@ROWCOUNT = 0 INSERT`。目前 GSMC 網域約 1,600 物件(內網延遲 < 1ms/筆,約 1–2 秒),若未來納入數萬物件的大型網域,單筆往返延遲會累加。
   - **相關檔案**:`backend/src/infra/db/ad-directory.ts` (`applySyncBatch`)
   - **影響範圍**:AO-2c 背景寫入工作(不經 BFF,無 10 秒 HTTP 逾時問題,但長交易會佔鎖)。
3. **跨環境套用順序**:
   - **原因**:本 MR 屬敏感變更(新增資料表與 `DENY`),合併進 `develop` 並在測試區啟用 AO-2c 前,須先在開發機對 `giganexus_gw_test` 套用 migration;正式區上架前須對 `giganexus_gw` 套用。

## 5. 建議的處理項目

1. 請 **Claude** 審查本 MR(敏感變更:SQL Server 2012 migration、5 張表設計、`ad_object_change` `DENY UPDATE, DELETE` 與 `infra/db/ad-directory.ts` 具名函式)。
2. 需求方於開發機執行 `cd backend && npm run test:db-int`(對專用整合測試庫 `giganexus_gw_poc_test`),驗證從零建表、重跑冪等、遞迴 CTE 防循環與 `netops_app` `DENY UPDATE, DELETE`。
3. 審查通過且準備合併進 `develop` 前,由需求方以 `netops_migrate` 對 `giganexus_gw_test` 手動執行 `npm run db:migrate`(正式區上架前另以 `netops_prod_migrate` 對 `giganexus_gw` 執行)。
