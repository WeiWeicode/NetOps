# IR / RP 測試區驗收第 5 輪修正（B11、N6）測試報告

## 1. 環境

- 分支：`fix/ir-rp-acceptance-4`（基底：`origin/develop` `55423d5`；程式碼 commit：`8d69b2c`、`e73b381`）
- 部署區：本機開發環境（未寫入測試區；本次僅修改前端，未動後端）
- 執行指令：
  - 前端（`frontend/`）：`npm run typecheck`、`npm test`、`npm run build`

## 2. 結果

| 範圍 | 項目 | 通過 | 失敗 | 略過 | 備註 |
| --- | --- | ---: | ---: | ---: | --- |
| `frontend/` | `npm run typecheck` | 通過 | 0 | 0 | `vue-tsc --noEmit -p tsconfig.json` |
| `frontend/` | `npm test` | 460 | 0 | 0 | 58 檔，含新增 B11（報告 R7 點擊導向、無權限不導頁與隱藏提示、事件頁 `?id=` 開抽屜 / 關閉清參數 / 非法與 404 錯誤提示）與 N6（季報 R2 週粒度 `axisLabel.interval === 0`、日粒度維持自動間隔）測試 |
| `frontend/` | `npm run build` | 通過 | 0 | 0 | `vite build` 4.26s |

## 3. 失敗項目

無。

## 4. 可能問題與觀察到的潛在風險

1. **N6 窄螢幕下 14 週標籤密度**：季報 R2 週粒度已設 `axisLabel: { interval: 0, fontSize: 11, rotate: 30 }` 與 `grid.bottom: 38` 以確保 14 個週標籤（含第 14 週）皆完整顯示且不重疊；極窄視窗下旋轉 30° 仍建議合併上測試區後以實際瀏覽器目視確認版面與列印預覽效果。
2. **既有測試環境觀察（非本次引入）**：
   - `frontend/test/policyRuleDrawerPages.mount.test.ts` 有既有 `[Vue warn]: Failed to resolve component: RouterLink` 警告，不影響通過。
   - `frontend/test/warroom.mount.test.ts` 有既有 `localhost:3000` `ECONNREFUSED` 輸出（元件已攔截處理），測試全數通過。
   - `frontend/` `vite build` 有既有 `echarts` chunk 大於 500 kB 提示（969 kB / gzip 323 kB）。

## 5. 建議的處理項目

合併本 MR（`fix/ir-rp-acceptance-4` → `develop`）上測試區後建議重驗：
1. **B11（週 / 月 / 季報 R7 甘特圖）**：分別於週報 W49、月報、季報點選 R7 事件條，確認導向 `/netops/ops/incidents?id=<單號>` 並自動開啟該張事件單詳情抽屜；關閉抽屜後網址 `id` 參數移除。
2. **B11（直接網址與錯誤情境）**：直接貼 `/netops/ops/incidents?id=INC-2026-0003` 確認開抽屜（viewer 唯讀可看、無寫入鈕）；貼入非法格式（如 `?id=bad!!`）或不存在的單號（如 `?id=INC-2026-9999`）確認抽屜顯示明確提示且清單正常。
3. **N6（季報 R2 x 軸 14 週）**：開啟季報 2026-Q3，確認 R2 趨勢圖 x 軸完整顯示第 1 週至第 14 週標籤（第 14 週清楚可見，無重疊或截斷），並順手確認週報 / 月報日粒度維持原本自動間隔。
