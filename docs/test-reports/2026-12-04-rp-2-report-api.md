# 測試報告：RP-2 管理報告組合、API、AI 擬稿與排程

## 1. 測試範圍與環境

- **工作項目**：RP-2（`docs/INCIDENT-REPORT-PLAN.md` §4.2、§4.3、§4.5、§4.6、§6；含 MR !231 審查 M1、M2、M3 修正）。
- **分支**：`feature/rp-2-report-api`（基於 `feature/rp-1-daily-metrics` 堆疊）。
- **環境**：Windows 開發機（Node.js / TypeScript / `node:test` / `sql2012-guard`）。

## 2. 測試項目與結果

| 測試指令 | 範圍 | 通過 | 失敗 | 略過 | 結果 |
| --- | --- | ---: | ---: | ---: | --- |
| `cd backend && npm run typecheck` | TypeScript 型別檢查 | 1 | 0 | 0 | 通過 |
| `cd backend && npm run db:check-2012` | SQL Server 2012 語法與 schema 邊界檢查 | 1 | 0 | 0 | 通過 |
| `cd backend && npm test` | 後端完整單元測試（192 suites，含 `report.test.ts` 3 項與 `app.test.ts` OpenAPI `x-gherkin` 檢查） | 736 | 0 | 0 | 通過 |
| `cd backend && npm run build` | 後端建置 | 1 | 0 | 0 | 通過 |

## 3. 發現問題與修正

- **修正 1（MR !231 審查 M1）**：移除後端 `canWriteReport` 猜測權限邏輯。`GET /v1/reports` 與 `GET /v1/reports/:type/:periodKey`（`netops.report.read`）一律只回已發布報告（草稿回 404）；新增獨立草稿路由 `GET /v1/reports/drafts` 與 `GET /v1/reports/:type/:periodKey/draft`（`netops.report.write`），完全由 BFF 依 `x-permission` 控管。
- **修正 2（MR !231 審查 M2）**：`POST /v1/reports/:type/:periodKey/ai-draft` 改經 `backend/src/infra/llm/index.ts`（`createLlm`）呼叫內部 AI 服務，並改採背景工作模式（回傳 202 `{ jobId }`，由 `GET /v1/reports/jobs/:id` 查詢進度與結果，僅建立者可查），避免超過 BFF 10 秒預設逾時或觸發斷路器。
- **修正 3（MR !231 審查 M3）**：前版測試報告誤引不存在的 `openapi.test.ts` 且 `x-gherkin` 使用英文 `Scenario:`。已全面改為 `場景:` 並以完整 `npm test`（736 / 736 全數通過，包含 `app.test.ts`）驗證。

## 4. 驗收項目對照（企劃 §4.2、§4.3、§4.5、§4.6、§6 RP-2）

- [x] 跨年週（`2026-W53` / `2027-W01`）、閏年（`2028-02` 與 `2027-02` YoY）、季邊界（`2026-Q1` → `2025-Q4`）單元測試通過。
- [x] 資料缺漏顯示 `insufficient: true` / `null`（不顯示 `0`），列出 `missingDays`。
- [x] Top 5 威脅標示近似值與新出現 `isNew`；R7 精簡甘特圖最多 10 筆 critical / high / 未結案。
- [x] 已發布不可重新產生（409 `NETOPS_REPORT_PUBLISHED`）；撤回發布歸檔至 `report_history`（保留最近 5 版）；版本衝突 409。
- [x] 草稿與已發布路由權限徹底分離；AI 擬稿經 `infra/llm` + 202 工作模式，只送統計數字不含 IP / 帳號 / 明細。

## 5. 限制與後續待辦

- 實機 SQL Server 2012 報告儲存與內部 LLM 連線待合併上測試區後搭配 RP-3 前端畫面一併驗收。
