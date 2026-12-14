# 測試報告：RP-3 管理報告前端頁面與列印樣式

## 1. 測試範圍與環境

- **工作項目**：RP-3（`docs/INCIDENT-REPORT-PLAN.md` §4.3、§4.5、§4.8、§6）。
- **分支**：`feature/rp-3-report-ui`（基於 `feature/rp-2-report-api` 堆疊）。
- **環境**：Windows 開發機（Node.js / TypeScript / Vitest 5.0.2 / happy-dom / Vite 8.3.1）。

## 2. 測試項目與結果

| 測試指令 | 範圍 | 通過 | 失敗 | 略過 | 結果 |
| --- | --- | ---: | ---: | ---: | --- |
| `cd frontend && npm run typecheck` | `vue-tsc --noEmit` 型別檢查 | 1 | 0 | 0 | 通過 |
| `cd frontend && npm test` | 前端 Vitest 全套（56 檔，含 `report.test.ts` 3 項、`report.mount.test.ts` 2 項） | 436 | 0 | 0 | 通過 |
| `cd frontend && npm run build` | Vite 正式建置 | 1 | 0 | 0 | 通過 |

## 3. 發現問題與修正

- **修正 1（配合 MR !231 M1 / M2 與 MR !232 審查）**：管理員（`canManage`）改呼叫 `/reports/drafts` 與 `/reports/:type/:periodKey/draft`，一般檢視者僅呼叫已發布路由 `/reports` 與 `/reports/:type/:periodKey`；AI 擬稿改為接收 202 `{ jobId }` 並輪詢 `/reports/jobs/:id` 取得草稿。`report.mount.test.ts` 已補上兩種角色的路由隔離與 202 輪詢驗證。

## 4. 驗收項目對照（企劃 §4.3、§4.5、§4.8、§6 RP-3）

- [x] 週 / 月 / 季切換、期間下拉、R8 重點摘要置頂（網管可編 / AI 擬稿 / 發布 / 撤回；檢視者唯讀）。
- [x] R1 指標卡依語意方向上色（威脅 / 失敗 / 未結上升為警示色，阻擋率 / 結案率上升為正向色），缺資料顯示「資料不足」不顯示 `0`。
- [x] R2–R7 ECharts 圖表（含 Top 5 近似值註明與新出現標記、R7 精簡甘特圖最多 10 筆）。
- [x] 草稿超過 3 個工作天未發布顯示提醒；網管可檢視每日統計狀態並啟動 30 / 89 天回補。
- [x] `@media print` A4 橫式淺色列印樣式。

## 5. 限制與後續待辦

- 瀏覽器實機列印 A4 橫式 PDF 排版確認待合併上測試區後驗收。
