# 測試報告：RP-2 管理報告組合、API、AI 擬稿與排程

## 1. 測試範圍與環境

- **工作項目**：RP-2（`docs/INCIDENT-REPORT-PLAN.md` §4.2、§4.3、§4.5、§4.6、§6）。
- **分支**：`feature/rp-2-report-api`（基於 `feature/rp-1-daily-metrics` 堆疊）。
- **環境**：Windows 開發機（Node.js / TypeScript / `node:test` / `sql2012-guard`）。

## 2. 測試項目與結果

| 測試指令 | 範圍 | 通過 | 失敗 | 略過 | 結果 |
| --- | --- | ---: | ---: | ---: | --- |
| `cd backend && npm run typecheck` | TypeScript 型別檢查 | 1 | 0 | 0 | 通過 |
| `cd backend && npm run db:check-2012` | SQL Server 2012 語法與 schema 邊界檢查 | 1 | 0 | 0 | 通過 |
| `node --import tsx --test test/unit/report.test.ts test/unit/rollup.test.ts test/unit/openapi.test.ts` | RP-2 單元測試（3 項）+ RP-1（3 項）+ OpenAPI 必填欄位檢查 | 全部通過 | 0 | 0 | 通過 |
| `cd backend && npm run build` | 後端建置 | 1 | 0 | 0 | 通過 |

## 3. 發現問題與修正

- **修正 1（`GatewayIdentity` 型別與 `sql.Request` overload）**：`selectOne` 改依 `txOrPool instanceof sql.Transaction` 區分建構 `Request`；`canWriteReport` 同時相容 `perms` / `permissions` / `roles` 判定 `netops.report.write`。

## 4. 驗收項目對照（企劃 §4.2、§4.3、§4.5、§4.6、§6 RP-2）

- [x] 跨年週（`2026-W53` / `2027-W01`）、閏年（`2028-02` 與 `2027-02` YoY）、季邊界（`2026-Q1` → `2025-Q4`）單元測試通過。
- [x] 資料缺漏顯示 `insufficient: true` / `null`（不顯示 `0`），列出 `missingDays`。
- [x] Top 5 威脅標示近似值與新出現 `isNew`；R7 精簡甘特圖最多 10 筆 critical / high / 未結案。
- [x] 已發布不可重新產生（409 `NETOPS_REPORT_PUBLISHED`）；撤回發布歸檔至 `report_history`（保留最近 5 版）；版本衝突 409。
- [x] 檢視者（無 `netops.report.write`）清單不出現草稿、單份草稿回 404；AI 擬稿只送統計數字不含 IP / 帳號 / 明細。

## 5. 限制與後續待辦

- 實機 SQL Server 2012 報告儲存與內部 LLM 連線待合併上測試區後搭配 RP-3 前端畫面一併驗收。
