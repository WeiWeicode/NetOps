# 2026-12-07 IR/RP 驗收第二輪修正(B6、B7、B8、B10)測試報告

> 對應驗收報告 `docs/archive/test-reports/2026-12-07-ir-rp-test-acceptance.md` 第二階段與 §6。

## 1. 環境

- 分支 `fix/ir-rp-acceptance-2`(基準 `origin/develop` `9ea4c58`)
- 部署區:本機(未部署)
- 指令:backend `npm run typecheck`、`npm run db:check-2012`、`npm test`、`npm run build`;frontend `npm run typecheck`、`npm test`、`npm run build`

## 2. 結果

| 項目 | 結果 |
| --- | --- |
| backend typecheck / db:check-2012 / build | 通過 |
| backend unit | 752 通過 / 0 失敗 / 0 略過 |
| frontend typecheck / build | 通過 |
| frontend vitest | 57 檔、448 通過 / 0 失敗 / 0 略過 |

新增測試:B6 週 / 月 / 季 × 只有 PA 缺、只有 AD 缺、兩者都缺、部分指標缺值,service 只採用 ok 狀態,AD 彙總超過保留期;B6 前端提示;B7 日曆版面與週數高度;B8 回補縮短訊息;B10 列印模式切換與還原。
既有測試 `report.test.ts`「資料缺漏標示 insufficient」:依新規則(任一來源缺就算缺漏日)把 `missingDays` 期望由 6 改為 7,並把 PA 改成七天齊全以保留 Top 5 `isNew` 的檢查。

## 3. 失敗項目

無。

## 4. 可能問題

- **B10 列印沒有在瀏覽器實測**:內建瀏覽器無法開列印預覽;`@page`、外殼隱藏、淺色切換、圖表重新量尺寸都要用 Chrome 列印預覽 / 另存 PDF 驗收(週、月、季各一次)。列印規則是全域的,其他頁列印也會隱藏選單、去掉陰影與卡片圓角。
- **B7 日曆版面沒有在瀏覽器實測**(需要 Gateway 登入);11 月(6 週)與 12 月(5 週)都要看。
- **B6 AD 判定依賴 `ad_heat_1d` 最早格子**:只擋保留期邊界,擋不住中間的收集中斷(中斷日 AD 彙總為空,仍會算成 0)。ClickHouse 時區若為 UTC,最早那一天會偏保守地記為 failed。
- **測試區既有回補紀錄不會自動更正**:AD 11-24 ~ 12-06 狀態仍是 ok(值 0),要用 force 重新回補(見 MR 描述)。
- 前端 build 既有警告:`theme-init.js` 不打包、echarts 分包 969 kB。

## 5. 建議的處理項目

1. 合併後依 MR 描述的步驟以 force 重新回補,再重新產生 W49、2026-11、2026-Q3。
2. 依 MR「合併後重驗」逐項驗收。
