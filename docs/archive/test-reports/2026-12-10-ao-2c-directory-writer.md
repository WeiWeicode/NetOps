# 測試報告:AO-2c AD 目錄背景寫入工作、狀態 / 立即同步 API 與 RBAC

## 1. 環境

- **分支 / Commit**:`feature/ao-2c-directory-writer`(自最新 `origin/develop` `f575750` 建立,落後 `0` 個 commit)
- **部署區**:本機開發機(`dev`,不執行 `db:migrate`,不連線測試 / 正式資料庫與 Redis)
- **執行指令**(目錄:`NetOps/backend/`):
  - `npm run typecheck`
  - `npm run db:check-2012`
  - `npm run build`
  - `npm test`

## 2. 結果

| 指令 | 通過 | 失敗 | 略過 | 說明 |
| --- | --- | --- | --- | --- |
| `npm run typecheck` | 1 | 0 | 0 | TypeScript 嚴格模式無錯誤 |
| `npm run db:check-2012` | 3 檔 | 0 | 0 | migration SQL 靜態檢查通過(本 MR 無新 migration) |
| `npm run build` | 1 | 0 | 0 | `tsconfig.build.json` 建置通過 |
| `npm test` | 952 | 0 | 0 | 含 `ad-directory-writer.test.ts` 9 項（含 MR !296 M1 連續異常防護案例）、`ad-directory-db.test.ts` M1 查詢檢查與 `app.test.ts` OpenAPI 檢查全數通過 |
| `npm run test:db-int` | — | — | 2 suites | 本機無 `.env` 與 `NETOPS_TEST_DB_NAME`,待需求方於專用測試庫 `giganexus_gw_poc_test` 執行(含 N3 1,600 物件基準測試) |

## 3. 失敗項目

無失敗項目。

## 4. 可能問題與潛在風險(含審查待辦 N1–N5 說明)

1. **N3(第一次完整快照約 1,600 物件 + 3,000 成員邊的交易時間實測)**:
   - **現況**:已在 `backend/test/integration/db.int.test.ts` 新增 `AO-2c N3 效能基準` 測試案例(533 user + 406 group + 439 computer + 222 OU = 1,600 物件、3,000 成員邊、1,600 筆異動紀錄),於 `applySyncBatch` 單一交易前後以 `performance.now()` 計時並印出耗時;因本機無 `.env` 無法直連 SQL Server,須由需求方於 `giganexus_gw_poc_test` 執行 `cd backend && npm run test:db-int` 取得實測毫秒數。
   - **超過 30 秒時的改批次寫入建議**:目前 `applySyncBatch` 採逐筆參數化請求(首次 1,600 物件 + 3,000 成員邊 + 1,600 異動 ≈ 6,200 次往返;區域網路若單次 RTT 達 5ms 以上可能接近或超過 30 秒)。若實測超過 30 秒,建議改為:(a)以 `mssql` 的 `sql.Table` bulk load 進交易內暫存表 `#ad_obj_stage` / `#ad_mem_stage` / `#ad_chg_stage`(SQL Server 2012 完全支援),再以 3 句集合式 `UPDATE` / `INSERT` 完成整批套用;或(b)將 `ad_object_change` 與 `ad_group_member` 改為每批 50–100 筆 multi-row `INSERT VALUES`(遵守參數上限 2,100),可將往返次數降為原本的 1/50。
   - **相關檔案**:`backend/src/infra/db/ad-directory.ts`(`applySyncBatch`)、`backend/test/integration/db.int.test.ts`
2. **N5(整段被 receiver 以 400 拒絕時的可觀測性邊界)**:
   - **多段同步其中一段被 400 拒絕**:其他已收到的分段在 30 分鐘逾時後,writer 會寫入 `ad_sync_run`(`status = 'discarded'`),`message` 明確列出缺少的段號(例 `逾時未收齊分段(已收 1/3 段,缺少第 2,3 段;可能因傳送中斷或接收端拒收)`),可從 `ad_sync_run` 與 `GET /ad/directory-status` 看出異常。
   - **單段(1/1)或全部段落都被 receiver 以 400 拒絕**:由於 400 拒收的請求不會寫入 Redis Stream `netops:ad:dir`,`netops-api` 背景寫入工作完全看不到該 `runId`,無法在 `ad_sync_run` 產生紀錄;此情況可透過 `GET /ad/directory-status` 回傳的 `domains[].agents[].directory.lastError`(Agent 心跳回報的 400 拒收錯誤)與 `netops-ad-receiver` 的 warn 日誌得知。
3. **敏感變更 `deploy/gateway-rbac.yaml` 權限預先宣告**:
   - 本次在 `deploy/gateway-rbac.yaml` 的 `permissions` 與 `roles[netops-admin]` 同時加入 `netops.ad-object.read` 與 `netops.ad-object.write`(不含選單 / 按鈕節點,留到 AO-3),確保即便 `apply-gateway-rbac.sh` 早於 `netops-api` OpenAPI 註冊執行也不會報「角色權限不存在」。
4. **真 Redis 整合測試待 CI `check:ingest-int` 驗證**:
   - `backend/test/integration/ad.int.test.ts` 新增 `AdDirectoryRedis`(`ensureGroup`、`readNew`、`readPending`、`ack`、`requestResync` 冷卻 Lua)測試,將於 GitLab CI `check:ingest-int` 對真 Redis 7.4 執行。

## 5. 建議的處理項目

1. 請 **Claude** 審查本 MR(含敏感變更 `deploy/gateway-rbac.yaml`、背景寫入工作、N1–N5 處理與全部文件)。
2. 請需求方於開發機對專用測試庫 `giganexus_gw_poc_test` 執行 `cd backend && npm run test:db-int`,確認全部測試通過並記錄 `[AO-2c N3]` 印出的 1,600 物件交易耗時(若 > 30 秒則排入批次寫入優化)。
3. 確認 `giganexus_gw_test` 已套用 AO-2a migration(`20261210071320_ao2a-ad-directory`),合併本 MR 後確認 CI `check:backend`、`check:ingest-int`、`deploy-api-test`、`rbac-test` 全數通過,並於 GigaItApp 測試區發佈兩支新 API 路由草稿。
4. 依 `deploy/RUNBOOK-ad.md` §10 建置簽章 Agent 0.2.0(`netops-ad-v0.2.0`),於 `GSMC-DC1` 升級並僅在 `GSMC-DC1` 開啟 `[directory] enabled = true` 驗證端到端完整快照與立即同步。
