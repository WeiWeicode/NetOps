# 測試報告：IR-4 各頁標記入口（MarkButton / MarkDialog）

## 1. 測試範圍與環境

- **工作項目**：IR-4（`docs/INCIDENT-REPORT-PLAN.md` §3.2、§3.6、§5、§6）。
- **分支**：`feature/ir-4-mark-entry`（基於 `feature/ir-3-timeline-calendar` 堆疊，供 Claude 統一審查時獨立檢視差異）。
- **環境**：Windows 開發機（Node.js / TypeScript / Vitest 5.0.2 / happy-dom / Vite 8.3.1）。

## 2. 測試項目與結果

| 測試指令 | 範圍 | 通過 | 失敗 | 略過 | 結果 |
| --- | --- | ---: | ---: | ---: | --- |
| `cd frontend && npm run typecheck` | `vue-tsc --noEmit` 型別檢查 | 1 | 0 | 0 | 通過 |
| `cd frontend && npm test` | 前端 Vitest 全套（54 檔，含 `incidentMark.mount.test.ts` 3 項） | 431 | 0 | 0 | 通過 |
| `cd frontend && npm run build` | Vite 正式建置 | 1 | 0 | 0 | 通過 |

### 本次新增測試涵蓋重點（`frontend/test/incidentMark.mount.test.ts`）

1. 權限控管：無 `netops.incident-page.write`（`netops-viewer`）時完全不顯示 `MarkButton`；有權限（`netops-admin`）才顯示。
2. 同來源未結案單查詢：開啟對話框自動呼叫 `GET /incidents/open-by-key`，預設提供「併入既有事件單」並呼叫 `POST /incidents/:id/evidence`。
3. AD 證據防護與 424 容錯：另開新事件單時防禦性移除 AD `message` 全文；遇到 424 `NETOPS_DB_UNAVAILABLE` 顯示錯誤訊息且保留使用者已輸入的說明文字。

## 3. 發現問題與修正

- **修正 1（`GButton` variant 與各頁資料型別）**：將 `MarkButton` `variant` 對齊 `GButton` 的 `primary | secondary | ghost | danger`，並修正 `SliceDrawer`、`Live.vue` 與 `firewall/Search.vue` 的型別對應。
- **修正 2（MR !228 審查 M1）**：`SliceDrawer.vue`、`Events.vue`、`Live.vue` 的統計數字統一改放 `stats: { ... }`、`ad/Insight.vue` 的 `includeMachine` 改放 `query: { ... }`、`ad/Search.vue` 的 `target` 對齊白名單改為 `targetAccount` 並於後端 `AD_ROW_FIELDS` 補入 `domain`，且於 `backend/test/unit/incident.test.ts` 新增測試驗證 5 頁 draft 經 `prepareEvidencePayload` 後關鍵欄位皆完整保留。

## 4. 驗收項目對照（企劃 §3.2、§6 IR-4）

- [x] 共用元件 `MarkButton.vue` + `MarkDialog.vue`，無 `netops.incident-page.write` 不顯示按鈕。
- [x] 已掛載至 PA `Live.vue`、`Search.vue`、`Events.vue`、`SliceDrawer.vue`（涵蓋 `Heatmap.vue` 與 `Insight.vue`）及 AD `Search.vue`、`Insight.vue`。
- [x] 開啟時查同來源未結案單供併入，亦可另開新單；424 錯誤不丟失已輸入內容；AD 不送 `message` 全文。

## 5. 限制與後續待辦

- 實機各頁點擊標記並於「事件處理頁」確認證據快照與「回原頁查詢」連結，待 MR 審查合併上測試區後驗收。
