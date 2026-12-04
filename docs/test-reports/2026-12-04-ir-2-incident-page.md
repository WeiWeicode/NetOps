# IR / RP IR-2(事件處理頁:清單、單張頁、迷你時間線):測試報告

## 1. 環境

- 分支:`feature/ir-2-incident-page`(自 `origin/develop` `0f95361` 開出)
- 部署區:本機開發機(Windows,Node v24,happy-dom + Vitest)
- 執行指令(皆於 `frontend/` 目錄):
  1. `npm run typecheck` (`vue-tsc --noEmit -p tsconfig.json`)
  2. `npm test` (`vitest run`)
  3. `npm run build` (`vite build`)

## 2. 結果

| 項目 | 通過 | 失敗 | 略過 | 備註 |
| --- | --- | --- | --- | --- |
| `npm run typecheck` | 1 | 0 | 0 | `vue-tsc` 0 錯誤 |
| `npm test`(前端單元 + 掛載測試) | 419 | 0 | 0 | 51 個測試檔全部通過(含新增 `incident.test.ts`、`incident.mount.test.ts` 與 `slots.test.ts` 插槽檢查) |
| `npm run build` | 1 | 0 | 0 | Vite 建置通過(`Incidents-*.js` 獨立分包) |

## 3. 失敗項目

無(初次執行時 `test/slots.test.ts` 抓到 `IncidentDetailDrawer.vue` 對 `<GAlert>` 使用了不存在的 `#actions` 插槽,已改回 default slot 並重跑全數通過)。

## 4. 可能問題

1. **測試區選單權限尚未登記(`IR-5`)**:本項目新增選單群組 `netops.group.ops` 與頁面權限 `netops.incident-page.read` / `netops.incident-page.write`,但 `deploy/gateway-rbac.yaml` 依企劃 §6 排在 **IR-5** 統一登記並由 Claude 審查;測試區在 IR-5 合併套用前可透過本機 `MOCK=admin` / `MOCK=viewer` 預覽畫面。
2. **時間線與日曆檢視**:頁面上方已提供 `GSegmented`(清單 / 時間線 / 日曆)切換列,目前時間線與日曆為 IR-3 佔位提示,將於 **IR-3** 補齊 ECharts 甘特圖與日曆。
3. **無新套件**:全部使用既有 `src/ui/` 元件與主題 token,未新增任何 npm 相依。

## 5. 建議的處理項目

1. **請 Claude 審查 IR-2 MR**。
2. MR 合併後,可繼續進行 **IR-3**(時間線 / 日曆)、**IR-4**(各頁標記入口)或平行進行 **RP-1**(每日統計後端)。
