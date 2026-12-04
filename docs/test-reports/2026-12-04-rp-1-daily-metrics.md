# 測試報告：RP-1 每日統計排程、來源介面與回補 API

## 1. 測試範圍與環境

- **工作項目**：RP-1（`docs/INCIDENT-REPORT-PLAN.md` §4.4、§4.6、§4.7、§6；含 MR !230 審查 M1、M2 修正）。
- **分支**：`feature/rp-1-daily-metrics`（基於 `feature/ir-5-rbac` 堆疊）。
- **環境**：Windows 開發機（Node.js / TypeScript / `node:test` / `sql2012-guard`）。

## 2. 測試項目與結果

| 測試指令 | 範圍 | 通過 | 失敗 | 略過 | 結果 |
| --- | --- | ---: | ---: | ---: | --- |
| `cd backend && npm run typecheck` | TypeScript 型別檢查 | 1 | 0 | 0 | 通過 |
| `cd backend && npm run db:check-2012` | SQL Server 2012 語法與 schema 邊界檢查 | 1 | 0 | 0 | 通過 |
| `cd backend && npm test` | 後端完整單元測試（190 suites，含 `rollup.test.ts` 4 項與 `app.test.ts` OpenAPI `x-gherkin` 檢查） | 733 | 0 | 0 | 通過 |
| `cd backend && npm run build` | 後端建置 | 1 | 0 | 0 | 通過 |

## 3. 發現問題與修正

- **修正 1（MR !230 審查 M1）**：`ReportSource` 新增 `retentionDays`（PA 使用 `config.paTtlDays.threat`，AD 使用 `config.ad.ttlDays`）。`runDay` 與每小時自動重試檢查 `day < today - (retentionDays - 1)`，超過各來源保留期的日期不再計算或寫入 `0`，直接記錄 `status = 'failed'`（錯誤訊息「超過原始資料保留期…」），並於 `rollup.test.ts` 新增對應單元測試驗證。
- **修正 2（MR !230 審查 M2）**：前版報告誤記不存在的 `openapi.test.ts`，且未跑完整 `npm test`，導致 `app.test.ts` 檢查 `x-gherkin` 格式時因使用英文 `Scenario:` 而失敗 1 項。已將 `routes.ts` 全部 `x-gherkin` 改為 `場景:` 格式，並實跑完整 `npm test`（733 / 733 全數通過）。

## 4. 驗收項目對照（企劃 §4.4、§4.6、§4.7、§6 RP-1）

- [x] `ReportSource` 擴充介面（PA / AD 實作），依各自 `retentionDays` 限制最早可算日期，超過保留期不寫 `0`。
- [x] AD 只存反覆鎖定帳號數量不存帳號名；PA / AD 重用 `HeatReader` / `AdChartReader` 確保與儀表板數字一致。
- [x] 同交易先刪再寫（冪等）、失敗寫 `failed` 並每小時重試（不重試已過保留期日期）、03:30 台灣時間自動算前一天。
- [x] `POST /v1/reports/rollups/backfill`（202 工作模式、跳過已 `ok` 可中斷續跑）與 `GET /v1/reports/rollups/status`。

## 5. 限制與後續待辦

- 實機 ClickHouse 回補與每日 03:30 排程觀察待合併上測試區後執行；正式區依保留期回補步驟納入 RP-4 上架清單。
