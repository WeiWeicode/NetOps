# 2026-12-07 IR/RP 測試區驗收問題修正 測試報告

> 對應驗收報告:`docs/archive/test-reports/2026-12-07-ir-rp-test-acceptance.md` §3(B1–B5)。

## 1. 環境

- 分支:`fix/ir-rp-acceptance`(基準 `origin/develop` `88a53ba`),commit `970fd0e`..`2f34aaa`
- 部署區:本機(未部署;測試區驗收待合併後重做)
- 指令:
  - `backend`:`npm run typecheck`、`npm run db:check-2012`、`npm test`、`npm run build`
  - `frontend`:`npm run typecheck`、`npm test`、`npm run build`

## 2. 結果

| 項目 | 結果 |
| --- | --- |
| backend typecheck / db:check-2012 / build | 通過 |
| backend unit test | 739 通過 / 0 失敗 / 0 略過(含新增 `incident-calendar.test.ts` 3 項) |
| frontend typecheck / build | 通過 |
| frontend vitest | 56 檔、439 通過 / 0 失敗 / 0 略過(新增 B1 1 項、B4 2 項) |

## 3. 失敗項目

無。

## 4. 可能問題

- **前端 `test/viz.mount.test.ts` 偶發 Unhandled Rejection**:test-runner 第一次全量執行時,439 項全數通過,但 Vitest 回報 1 個 `TypeError: Cannot read properties of null (reading '0')`(echarts `Geo.resize` → zrender `matrix.js` `legacyCopyOverallTrans`),整體結束碼 1;之後單獨跑該檔 1 次、全量再跑 3 次都是結束碼 0。本次沒有修改 `Insight.vue` 與地圖相關程式,判斷是 happy-dom 下 echarts Geo 非同步 resize 的既有偶發問題;CI 若遇到會讓 `check:frontend` 失敗。
- B1 的單元測試以模擬的 `api` / `coordSys` 驗證不再呼叫 `api.size`;ECharts 6.1 calendar 提供 `coordSys.cellWidth/cellHeight` 是讀 `node_modules/echarts/lib/coord/calendar/prepareCustom.js` 確認,畫面需在測試區重驗。
- B2 只在本機確認型別與建置,沒有在瀏覽器看畫面(戰情室需要 Gateway 登入);合併後在測試區亮色 / 暗色主題各看一次。
- 前端 build 的 echarts 分包 969 kB(既有警告,與本次無關)。

## 5. 建議的處理項目

1. 合併後重驗:日曆格內文字(日期、新增 / 結案、威脅量、「無資料」)、點日期切回清單;今天以後的日子不顯示處理中;戰情室「標記事件」顏色與尺寸;抽屜證據快照摘要與展開 JSON。
2. B5 需在 GigaItApp「選單管理」為 `netops.report-page.manage` 補綁 `netops.report.write`(原因見 MR 描述)。
3. `viz.mount.test.ts` 的偶發 Unhandled Rejection 另案處理(mount 後在 resize 前確認圖表已初始化,或測試中 stub `Geo.resize`)。
