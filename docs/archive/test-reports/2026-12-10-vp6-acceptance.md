# VPN VP-6 測試區驗收(!282、!284)

驗收人:Claude(Claude 內建瀏覽器,沿用需求方登入)。唯讀驗收:除 AI 研判按一次(`POST /api/netops/ai/explanations`,只做分析)外全部是 GET;未寫入測試區資料或設定,未改程式。報告不列姓名、帳號、主機名稱。

## 1. 環境

| 項目 | 內容 |
| --- | --- |
| 部署區 | 測試區 `https://giganexus-test.gigasolar.com.tw/netops/firewall/vpn` |
| 版本 | 映像 `giganexus/netops-api:91f37f1a`(pipeline 1664,含 `eeb4608` !282、`be718a0` !284) |
| 查證方式 | GitLab API;`ssh host2` 的 `docker ps`、`docker logs`;瀏覽器內以登入身分呼叫 API、讀畫面與截圖;xlsx 在瀏覽器記憶體解析,未存檔 |
| 時間 | 2026-12-10 13:2x |

## 2. 結果

**通過 9、失敗 0、略過 3(測試區資料無法重現或會寫入,只有單元測試涵蓋)。**

| # | 項目 | 結果 | 證據 |
| --- | --- | --- | --- |
| 1 | 部署 | 通過 | pipeline 1664 三個部署 job success;容器映像 `91f37f1a`,healthy(上列功能都在此映像上驗)。之後 pipeline 1666(`3b460dc`,只有文件)的 `deploy-api-test`、`deploy-web-test`、`rbac-test` 也 success(13:28),容器換成 `3b460dcb`、healthy,重開頁面後 VPN 六支查詢 API 皆 200 |
| 2 | !284 AI 撞密碼研判面板 | 通過 | 「登入失敗」分頁按一次「AI 判斷撞密碼」:200,SSE `open` / `meta` / `content` / `done`,約 19 秒;模型 `Qwen3.6-35B-A3B-FP8`、`source: clickhouse`;畫面顯示研判結果,無錯誤 |
| 3 | !284 送出內容只有統計 | 通過 | request body 只有 `{"kind":"vpn","params":{"from":"2026-12-04","to":"2026-12-10"},"think":false}`;`meta.contextChars = 1652`、`clipped: false`;回應全文比對同期間 64 個帳號 / 姓名與 14 個主機名稱皆無命中,沒有工號格式字串、沒有原始 log 字串。送進模型的提示詞在瀏覽器端看不到,由 `backend/test/unit/vpn-ai.test.ts` 涵蓋 |
| 4 | !282 Excel 串流匯出 | 通過 | 7 天:200、329 ms、`vpn-20261204-20261210.xlsx`、無 `content-length`(串流)、zip 完整、工作表「摘要、每人統計、每日統計、連線明細」;92 天:200、230 ms,第三張改為「每月統計」;連線明細 51 列(含標題)= API `total` 50 |
| 5 | !282 匯出筆數上限 100,000(422 `NETOPS_VPN_EXPORT_TOO_LARGE`) | 略過 | 測試區只有 50 筆連線,觸發不了;單元測試涵蓋 |
| 6 | 缺資料的日子不顯示成 0 | 通過 | 12-04~12-06(`status: missing`)的 `dailyTrend`、`successVsFail` 各欄都是 `null`,不是 0;畫面註明「缺漏日在趨勢圖以斷點顯示、不補 0」 |
| 7 | !282 今天日狀態為 `nodata` | 略過 | 今天是 `live`(有資料、目前在線 1),`meta.nodataDays = []`,測試區無法重現;單元與元件測試涵蓋 |
| 8 | !282 92 天查詢回應時間 | 通過 | 2026-09-10~12-10:`days` 444 ms、`overview` 298 ms、`people` 152 ms、`sessions` 118 ms、`timeline` 117 ms、`failures` 120 ms、`export.xlsx` 230 ms,全部 200。注意測試區實際資料只從 12-07 起,不代表滿量效能 |
| 9 | !282 catchUp 重試上限、草稿容錯 | 略過(依指示不觸發寫入) | 近 40 分鐘 `netops-api` log 沒有 error 等級訊息,沒有 VPN 日結重試或草稿重算失敗的警告;行為由單元測試涵蓋(`docs/archive/test-reports/2026-12-10-vpn-vp6-lows.md`) |
| 10 | 回歸:VPN 四個分頁 | 通過 | 總覽(G3–G6、G8–G11)、連線紀錄、人員時間軸(甘特圖有畫出)、登入失敗都正常,沒有錯誤訊息 |
| 11 | 回歸:G5 熱力圖 | 通過 | 星期 × 小時棋盤格正常顯示(截圖確認) |
| 12 | 回歸:API 狀態碼 | 通過 | VPN API 全部 200;唯一的 422 是刻意查超過一年(`NETOPS_VPN_RANGE_EXCEEDED`) |

## 3. 失敗項目

無。

## 4. 可能問題

1. **AI 建議封鎖範圍過大**(低,模型輸出品質):本次回應建議封鎖前 5 名 IP「及其所屬子網(如 94.26.0.0/16、192.109.200.0/24 等)」,但送出的統計只有單一 IP,沒有依據推到 /16。回應有提醒執行前確認。可在 `backend/src/modules/ai/core/vpn-explain.ts` 的 `VPN_EXPLAIN_PROMPT` 加上「只建議封鎖統計中列出的單一 IP,不推測網段」。
2. **AI 描述的比例是四捨五入**(低):回應寫非公司帳號失敗「100%」,畫面為 26,746 / 26,755,另有公司工號失敗 9 次。看研判時仍要看「公司工號失敗」卡片。
3. **92 天與匯出上限未在真實量級驗過**:測試區只有數天資料;`bench-vpn-92d.ts` 的量測不含 SQL Server 與 ClickHouse I/O。正式區資料累積後再看一次耗時。
4. **容器 log**:有 GlobalProtect 11/25、11/26、11/29 超過 FTP 保留期限無法補匯入的警告(既有,HANDOFF「2026-12-09」下一步 3 已列要向網管確認)。

## 5. 建議的處理項目

1. 上正式區後看一次 VPN 頁與 AI 研判(確認主機 3 有設 `LLM_URL`,沒有的話會回 409 `NETOPS_AI_DISABLED`)。
2. 評估 §4 第 1 點的提示詞調整(另案)。
3. 略過的三項若要實測,需有 `nodata` 日或大量資料的環境。
