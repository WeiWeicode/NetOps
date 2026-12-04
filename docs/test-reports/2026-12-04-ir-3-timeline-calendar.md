# 測試報告：IR-3 事件時間線（甘特圖）/ 日曆檢視與後端保留天數

## 1. 測試範圍與環境

- **工作項目**：IR-3（`docs/INCIDENT-REPORT-PLAN.md` §3.9、§6），併處理 MR !226 審查建議 1（保留天數由後端設定提供）。
- **分支**：`feature/ir-3-timeline-calendar`（基於 `origin/develop` `17f3a80`）。
- **環境**：Windows 開發機（Node.js / TypeScript / Vitest 5.0.2 / happy-dom / Vite 8.3.1）。
- **套件變更**：無新增任何 npm 套件；僅於既有 `echarts` 中按需註冊 `CustomChart`、`HeatmapChart`、`CalendarComponent`、`MarkLineComponent`（仍由 `GEChart.vue` 動態載入，不進首頁 bundle）。

## 2. 測試項目與結果

| 測試指令 | 範圍 | 通過 | 失敗 | 略過 | 結果 |
| --- | --- | ---: | ---: | ---: | --- |
| `cd backend && npm run typecheck` | TypeScript 型別檢查（含 `retentionDays` 注入） | 1 | 0 | 0 | 通過 |
| `cd backend && npm test` | 後端單元測試全套（188 suites，含 `incident.test.ts` `retentionDays` 斷言） | 728 | 0 | 0 | 通過 |
| `cd backend && npm run build` | 後端建置 | 1 | 0 | 0 | 通過 |
| `cd frontend && npm run typecheck` | `vue-tsc --noEmit` 型別檢查 | 1 | 0 | 0 | 通過 |
| `cd frontend && npm test` | 前端 Vitest 全套（53 檔，含 `incidentTimeline.test.ts` 6 項、`incidentTimeline.mount.test.ts` 3 項、`slots.test.ts`） | 428 | 0 | 0 | 通過 |
| `cd frontend && npm run build` | Vite 正式建置（驗證 `echarts-*.js` 維持動態分包） | 1 | 0 | 0 | 通過 |

### 本次新增測試涵蓋重點

1. **`frontend/test/incidentTimeline.test.ts`（6 項）**：
   - `timelineRangeBounds` / `shiftTimelineAnchor`：台灣時間（UTC+8）週（週一–週日）、月、季邊界與平移計算。
   - `shiftYearMonth` / `taipeiDayUtcRange`：跨年切換與台灣日期轉 UTC 起迄區間。
   - `isEvidenceLinkExpired`（MR !226 建議 1）：驗證優先套用後端 `retentionDays`（例如測試區 `3 / 3 / 14` 天），缺少時退回預設 `30 / 90` 天。
   - `buildTimelineRows`：依來源（PA-560 / AD 網域 / 手動建單）與依類別分組。
   - `buildTimelineOption`：未結案事件延伸至今天且標記 `isUnresolved = 1`、發生到發現與處理中兩段座標、今天垂直 `markLine`、事件條與處理紀錄 tooltip 皆經 `escapeHtml` 跳脫防 XSS。
   - `buildCalendarOption`：`threatCount === null` 不進 `heatmap` 底色且 tooltip 顯示「無資料」（絕不顯示 `0`）；有數值時正常進 `heatmap` 上色並顯示數值。
2. **`frontend/test/incidentTimeline.mount.test.ts`（3 項）**：
   - `IncidentTimelineView`：500 張 `truncated` 警告橫幅顯示、點條觸發 `select` 事件。
   - `IncidentCalendarView`：整月無威脅量時顯示「無資料」提示、點日觸發 `pick-day` 事件。
   - `Incidents.vue`：清單 ↔ 時間線 ↔ 日曆切換正確呼叫對應 API，且點日曆日期切回清單並帶入該日 `from / to` 篩選條件與日期標籤。
3. **`backend/test/unit/incident.test.ts`**：
   - 驗證事件單詳情回傳 `retentionDays.paTraffic`、`paThreat`、`ad` 數值欄位。

## 3. 發現問題與修正

- **修正 1（`vue-tsc` 型別檢查）**：`IncidentTimelineView.vue` 與 `IncidentCalendarView.vue` 傳遞給 `<GEChart>` 的 `aria-label` 在 `vue-tsc` 下被視為原生 HTML 屬性而非必填 prop `ariaLabel`，修正為 `ariaLabel="..."` 後 `vue-tsc` 通過。
- **修正 2（向後相容）**：`isEvidenceLinkExpired` 新增選填 `retention` 參數置於第 3 參數（`ev, nowMs, retention?`），保持與既有 IR-2 呼叫與測試相容。

## 4. 驗收項目對照（企劃 §3.9、§6 IR-3）

- [x] 時間線甘特圖：週 / 月 / 季縮放、可拖曳平移（`dataZoom`）、今天垂直線、依來源 / 類別分組。
- [x] 兩段條（發生到發現 + 處理中）、嚴重度語意色（由 CSS token 讀取，明暗主題監聽重建）、未結案延伸到今天並附斜線紋樣與 `▶`。
- [x] 滑過處理紀錄點顯示「時間、人、類型、前 50 字」（全經 `escapeHtml` 跳脫）；點條開啟單張詳情抽屜。
- [x] 超過 500 張顯示 `truncated` 警告提示縮小範圍或加篩選。
- [x] 日曆：ECharts `calendar` 座標，每日顯示「新增 N / 結案 M」與最高嚴重度色點；底色深淺＝PA 威脅量，`threatCount === null` 不上色並標「無資料」（不當 0）；點日期切回清單並篩選該日事件單。
- [x] 不加新套件（沿用既有 ECharts 與主題 token）。

## 5. 限制與後續待辦

- `frontend` 測試以 `happy-dom` 搭配 `GEChart` stub 驗證元件互動，並以純函式測試驗證完整 ECharts option 與 formatter 輸出；實機瀏覽器明暗主題與真實資料呈現待合併至 `develop` 部署測試區後驗收。
- 目前 `netops.daily_metric` 尚未由 RP-1 每日統計寫入，實機日曆底色將先全部呈現「無資料」（不上色），待 RP-1 合併上線後自動開始著色。
