# 測試報告：RP-1 每日統計排程、來源介面與回補 API

## 1. 測試範圍與環境

- **工作項目**：RP-1（`docs/INCIDENT-REPORT-PLAN.md` §4.4、§4.6、§4.7、§6）。
- **分支**：`feature/rp-1-daily-metrics`（基於 `feature/ir-5-rbac` 堆疊）。
- **環境**：Windows 開發機（Node.js / TypeScript / `node:test` / `sql2012-guard`）。

## 2. 測試項目與結果

| 測試指令 | 範圍 | 通過 | 失敗 | 略過 | 結果 |
| --- | --- | ---: | ---: | ---: | --- |
| `cd backend && npm run typecheck` | TypeScript 型別檢查 | 1 | 0 | 0 | 通過 |
| `cd backend && npm run db:check-2012` | SQL Server 2012 語法與 schema 邊界檢查 | 1 | 0 | 0 | 通過 |
| `node --import tsx --test test/unit/rollup.test.ts test/unit/openapi.test.ts` | RP-1 單元測試（3 項）+ OpenAPI 必填欄位（`operationId`/`x-permission`/`x-gherkin`）檢查 | 全部通過 | 0 | 0 | 通過 |
| `cd backend && npm run build` | 後端建置 | 1 | 0 | 0 | 通過 |

## 3. 發現問題與修正

- 無。PA 與 AD 每日統計直接重用既有 `HeatReader`（`pa_heat_1d`、`threatTopNames`、`threatCountries`）與 `AdChartReader`（`ad_heat_1d`、`accountStats`），確保與既有 PA / AD 分析儀表板同期間數字 100% 一致（僅 Top 50 跨天合併為近似值，於 RP-2/RP-3 報告頁註明）。

## 4. 驗收項目對照（企劃 §4.4、§4.6、§4.7、§6 RP-1）

- [x] `ReportSource` 擴充介面（PA / AD 實作），AD 只存反覆鎖定帳號數量不存帳號名。
- [x] 同交易先刪再寫（冪等）、失敗寫 `failed` 並每小時重試、03:30 台灣時間自動算前一天。
- [x] `POST /v1/reports/rollups/backfill`（202 工作模式、跳過已 `ok` 可中斷續跑）與 `GET /v1/reports/rollups/status`（涵蓋範圍、缺日、失敗與最後錯誤）。
- [x] 無 DB 回 424 `NETOPS_DB_UNAVAILABLE`，尚未結束日期回 400 `NETOPS_REPORT_PERIOD_INVALID`。

## 5. 限制與後續待辦

- 實機 ClickHouse 回補與每日 03:30 排程觀察待合併上測試區後執行；正式區 89 天回補步驟納入 RP-4 上架手冊。
