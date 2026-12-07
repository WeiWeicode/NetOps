# IR / RP 測試區驗收剩餘修正（N2–N5）測試報告

## 1. 環境

- 分支：`fix/ir-rp-acceptance-3`（基底：`origin/develop` `3ebd3a1`；程式碼 commit：`b848c99`、`6b0da0d`、`7550a3a`）
- 部署區：本機開發環境（未寫入測試區）
- 執行指令：
  - 後端（`backend/`）：`npm run typecheck`、`npm test`、`npm run build`
  - 前端（`frontend/`）：`npm run typecheck`、`npm test`、`npm run build`

## 2. 結果

| 範圍 | 項目 | 通過 | 失敗 | 略過 | 備註 |
| --- | --- | ---: | ---: | ---: | --- |
| `backend/` | `npm run typecheck` | 通過 | 0 | 0 | `tsc -p tsconfig.json --noEmit` |
| `backend/` | `npm test` | 753 | 0 | 0 | 195 suites，含新增 N2 月報（30 vs 31、31 vs 30）與季報（13 週 vs 14 週）趨勢對齊測試 |
| `backend/` | `npm run build` | 通過 | 0 | 0 | `tsc -p tsconfig.build.json` |
| `frontend/` | `npm run typecheck` | 通過 | 0 | 0 | `vue-tsc --noEmit -p tsconfig.json` |
| `frontend/` | `npm test` | 454 | 0 | 0 | 58 檔，含新增 N3 列印模式/CSS token 測試、N4 安全事件頁網址期間測試、N5 併入既有事件單元件測試 |
| `frontend/` | `npm run build` | 通過 | 0 | 0 | `vite build` 4.48s |

## 3. 失敗項目

無。

## 4. 可能問題與觀察到的潛在風險

1. **N5 測試區實機驗證狀態**：依驗收紀錄，測試區威脅 log 僅保留 3 天，12-04 的 `Parked:hengstyle.co(109010003)` 恐已過期，且本任務依規則不對測試區做任何寫入動作；本次以 `frontend/test/paEventsRangeAndMark.mount.test.ts` 完成端對端元件測試（從 `Events.vue` 載入網址期間 → 點「標記為事件」→ mock `open-by-key` 回 `INC-2026-0004` → 顯示「併入既有事件單」清單 → 送出 `addEvidence`）。合併上測試區後，若當天仍有與未結案事件單相同威脅的資料，可於測試區實際點選確認一次（取消送出即可，無須建單）。
2. **N3 暗色主題列印實機預覽**：程式面已確保兩層防護——`print.ts` 監聽 `beforeprint` / `afterprint` 與 `matchMedia('print')` 切換及還原主題；`base.css` 的 `@media print` 另針對 `:root[data-theme='dark']` 強制覆寫文字與面板 token（`--text`、`--text-2`、`--text-3`、`--glass` 等）。實際 Chrome 暗色主題下按 `Ctrl+P` 與頁面「列印 / 存 PDF」仍建議人工目視確認一次。
3. **既有測試環境觀察（非本次引入）**：
   - `frontend/test/policyRuleDrawerPages.mount.test.ts` 測試輸出有既有 `[Vue warn]: Failed to resolve component: RouterLink` 警告，不影響通過。
   - `frontend/test/warroom.mount.test.ts` 測試過程有既有連向 `localhost:3000` `ECONNREFUSED` 訊息輸出（被元件攔截處理），測試全數通過。
   - `frontend/` `vite build` 仍有既有的 `echarts` chunk 大於 500 kB 提示（969 kB / gzip 323 kB）。

## 5. 建議的處理項目

- 合併本 MR（`fix/ir-rp-acceptance-3` → `develop`）上測試區後建議重驗：
  1. **N2**：重新產生 2026-11 月報草稿，確認 R2 威脅趨勢圖 x 軸僅 30 天（`11-01` ~ `11-30`），不再出現 `Day 31`。
  2. **N3**：切換至**暗色主題**，分別按瀏覽器 `Ctrl+P` 與頁面「列印 / 存 PDF」，確認卡片、KPI、表格文字皆為深色清晰字，且關閉預覽後還原回暗色主題。
  3. **N4**：直接開啟 `/netops/firewall/events?type=threat&from=YYYY-MM-DD&to=YYYY-MM-DD`（合法與非法日期各試一次），以及於畫面調整期間，確認網址 `from` / `to` 同步更新。
  4. **N5**：若測試區尚有與未結案事件單同威脅名稱的 log，於安全事件頁點「標記為事件」確認出現「併入既有事件單」清單（不須送出寫入）。
