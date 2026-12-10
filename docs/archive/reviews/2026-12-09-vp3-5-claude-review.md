# VP-3~VP-5 審查紀錄:MR !269(API + Excel)、!270(畫面 + PDF + 權限)、!271(管理報告 + 年報)

- **實作者**:Gemini;**審查者**:Claude(主討論串 + 2 個 code-reviewer 子代理)
- **審查日期**:2026-12-09
- **審查對象**:`origin/feature/vpn-vp3-api`(`9424735`,pipeline 1626 success)、`origin/feature/vpn-vp4-ui`(`83d26f7`,1627 success)、`origin/feature/vpn-vp5-report`(`bdbb7c2`,1628 success)
- **方式**:唯讀(`git diff` / `git show`);測試區 ClickHouse 唯讀查詢一次(驗證 H1);未切換本機分支、未執行測試
- **依據**:`docs/VPN-REPORT-PLAN.md`(§3、§5、§5.5、§6、§7、§10)、`docs/INCIDENT-REPORT-PLAN.md` §4、提示詞 `docs/archive/GEMINI-PROMPT-VP3-5.md`、`AGENT.md` §5、§7.1–§7.3、§8

## 結論

三個 MR 都是 **修正後合併**。沒有確認屬實的 High;Medium 10 項需在合併前修正,Low 項可一併處理。

| MR | 結論 | High | Medium | Low |
| --- | --- | --- | --- | --- |
| !269 VP-3 | 修正後合併 | 0(原 H1 經測試區驗證降為 Medium) | 4 | 5 |
| !270 VP-4 | 修正後合併 | 0 | 2 | 4 |
| !271 VP-5 | 修正後合併 | 0 | 4 | 4 |

**權限檔 `deploy/gateway-rbac.yaml`(!270,敏感變更)審查通過**:4 個節點與企劃 §7 一致(`netops.vpn-page.read` → `netops.vpn.read`;`.personal` → `netops.vpn-session.read`、`netops.vpn.read`;`.export` → `netops.vpn-session.read`;`.ai` → `netops.ai.use`、`netops.vpn.read`,VP-6 前畫面不顯示);`netops-admin` 全部、`netops-viewer` 只有 `.read`;不開人資角色;sort 60 不撞號。API 的 `x-permission` 與 `x-audit-level` 兩層分配正確。

## 問題清單

### !269 VP-3(行號以 `origin/feature/vpn-vp3-api` 為準)

| # | 嚴重度 | 位置 | 問題 | 修法 |
| --- | --- | --- | --- | --- |
| V3-M1 | Medium | `modules/vpn/query-service.ts:725-736`(`failures()`)、`infra/clickhouse/gp-reader.ts:347` | 只需 `netops.vpn.read` 的 `/v1/vpn/failures` 清單回傳 `description`、`error`、`auth` 原文。`description` 是用戶端可控文字(VP-2 註明)。測試區 7,746 筆失敗事件驗證:`description` 為空、`error` 為固定訊息,**目前沒有帳號出現**,所以由 High 降為 Medium;但不能保證之後的 PA 版本或其他失敗類型不含帳號。 | 匿名清單不回 `description`、`error`、`auth` 原文,改回分類碼(依 `eventId`、`stage`、`error` 白名單映射);原文只在 `/failure-details`。補測試:假資料 `description` 含帳號時,`/failures` 回應 JSON 不得出現該帳號。 |
| V3-M2 | Medium | `query-service.ts:374-382`、`:459-463`、`:550-554`、`:783` | `safeFailureDaily` 在 ClickHouse 失敗時回 `[]`,overview、Excel、上一期比較的登入失敗變 0,G9 的 success 退回用連線數,`meta` 無標示(AGENT §5)。 | `meta.failuresUnavailable = true`,畫面與 Excel 摘要標示「失敗統計暫時無法取得」;補測試。 |
| V3-M3 | Medium | `query-service.ts:620-627`、`:697`、`:775-784`;`infra/db/vpn-sessions.ts` `readSessions` | `sessions`(含今天)、`timeline`、`export`、`overview` 一次把整段期間連線讀進記憶體、無筆數上限;`sessions` 含今天時每翻一頁重讀重排;Excel 用 `addRow` 非串流。1 年資料能否在 30 秒內完成沒有證據(AD 匯出有上限與 429)。 | Excel 改 `ExcelJS.stream.xlsx.WorkbookWriter`;連線明細設筆數上限(超過回 422,`NETOPS_VPN_EXPORT_TOO_LARGE`);`sessions` 改 SQL 分頁 + 今天即時資料合併;補大量資料測試(例如 5 萬筆連線)並在 MR 寫實測耗時。 |
| V3-M4 | Medium | `modules/vpn/routes.ts`(export 以外各 API) | 只有 export 設 `x-timeout-ms`;其他 API 預設 10 秒,1 年範圍要跑多支 ClickHouse 查詢(單支最長 30 秒)加整段連線載入,逾時會累積 BFF 斷路器失敗(AGENT §7.3)。 | 實測 1 年範圍耗時;超過 10 秒就縮小一般 API 期間上限(例如 92 天,年度改看管理報告與 Excel)或改用工作機制,不要靠延長逾時。 |
| V3-L1 | Low | `core/analytics.ts:274-331` `compute15MinConcurrency` | 「15 分鐘桶內曾在線」而非桶邊界瞬間人數,尖峰略高估;企劃寫「每 15 分鐘取樣」。 | 改在桶邊界取樣(`loginAt ≤ t < logoutAt`)。 |
| V3-L2 | Low | `query-service.ts:454-463`、`:547-554`、`:785` | Excel / overview 的帳號、地區等篩選沒套到失敗數與上一期比較,口徑不一致。 | 匯出只接受 `from`、`to`(企劃 §5.5),移除其他篩選(見 V4-M1)。 |
| V3-L3 | Low | `core/analytics.ts:223-233`、`query-service.ts:547` | `/days`(只需 `netops.vpn.read`)回傳 `vpn_session_day.error` 內部錯誤文字。 | 對外只回分類碼或固定訊息,原文只寫日誌。 |
| V3-L4 | Low | `core/analytics.ts:399-406` | `open` 連線不計時數,partial 日子暫時少算。 | `meta` 或說明文字註明。 |
| V3-L5 | Low | `core/excel.ts` | 數字也存成文字,人資無法直接加總(規格「全為字串」的結果)。 | 本批不改;純數字欄(次數、時數)可考慮存數值,另議。 |

### !270 VP-4(行號以 `origin/feature/vpn-vp4-ui` 為準)

| # | 嚴重度 | 位置 | 問題 | 修法 |
| --- | --- | --- | --- | --- |
| V4-M1 | Medium | `frontend/src/composables/useVpn.ts:219-241`(`exportXlsx`)、`pages/firewall/Vpn.vue` 匯出鈕 | 匯出鈕在所有分頁都顯示,卻帶入連線紀錄分頁設的帳號 / 主機 / 地區 / 結束原因篩選;在總覽或失敗頁看不到這些篩選,人資拿到的檔案可能只含某個帳號。 | 匯出只帶 `from`、`to`(配合 V3-L2 移除後端篩選);按鈕旁顯示匯出期間。 |
| V4-M2 | Medium | `frontend/test/vpn.mount.test.ts` | 列印只驗 `window.print()` 被呼叫;G6、在線名單、開事件單鈕的 `no-print` 沒有測試;無 personal 權限時失敗頁不呼叫 `failure-details` 的分流(`useVpn.ts:150-153`)沒有測試。 | 補這 2 組測試。 |
| V4-L1 | Low | `useVpn.ts:109` | 總覽載入失敗清單 `.catch(() => null)` 靜默吞錯,G10 直接消失。 | 顯示「失敗統計載入失敗」。 |
| V4-L2 | Low | `useVpn.ts` `loadOverview` / `loadSessions` / `loadTimeline` / `loadFailures` | 沒有請求世代檢查,快速切換時舊回應可能蓋掉新結果。 | 遞增序號,丟棄過期回應。 |
| V4-L3 | Low | `components/vpn/VpnSessionsTab.vue`、`VpnFailuresTab.vue`、`VpnTimelineTab.vue` | 只有總覽有列印鈕,其他分頁用 Ctrl+P 仍會印出個人明細。 | 個人明細分頁根節點加 `no-print`(列印時只印總覽)。 |
| V4-L4 | Low | `components/vpn/vpnCharts.ts` | 前端軸標籤未去 `\p{Cf}`(canvas 文字,無 XSS;後端已處理)。 | 可不改。 |

### !271 VP-5(行號以 `origin/feature/vpn-vp5-report` 為準)

| # | 嚴重度 | 位置 | 問題 | 修法 |
| --- | --- | --- | --- | --- |
| V5-M1 | Medium | `modules/report/composer.ts:359-360`、`infra/db/reports.ts:164`(`missing_days NVARCHAR(400)`) | `missingDays` 併入 VPN 缺漏;VP-1 上線前每天都算 VPN 缺漏,季報 / 年報的清單超過 400 字元被 `.slice(0,400)` 切壞 JSON,讀回成錯誤字串(已確認程式)。 | `missingDays` 維持只含 PA / AD,VPN 只放 `missingBySource.vpn`(符合企劃 §6「VPN 缺漏只影響 R9、R10」)。另把 `.slice(0,400)` 改成「超過就存區間摘要或截斷到最後一個完整日期並加 `…`」,不要切壞 JSON。**不改資料表**。 |
| V5-M2 | Medium | `modules/report/sources.ts` `createVpnReportSource` 的 `retentionDays`、`app.ts:659` | 來源保留期傳 `config.vpn.keepDays`(1096),但失敗指標讀 ClickHouse(`gpTtlDays`,正式 365);回補超過 `gpTtlDays` 的日子會把失敗次數寫成 0 並標 ok(已確認程式)。 | VPN 來源 `retentionDays = config.vpn.gpTtlDays`;補測試。 |
| V5-M3 | Medium | `modules/report/service.ts:127-155`(`tickAutoDraft`)、`modules/vpn/service.ts:98-103` | 04:00 產生的週 / 月 / 年報草稿,最後一天 VPN 還是 partial;定案後只重算 `daily_metric`,草稿不更新,直到手動重新產生。 | `onDayFinalized` 重算後,對「含該日、狀態為草稿(未發布)」的報告自動重新產生;已發布的不動。補測試。 |
| V5-M4 | Medium | `modules/vpn/service.ts:100-103` | `onDayFinalized` 丟錯只 `warn` 不重試;若 `runDay` 連 `failed` 都沒寫成(例如 DB 斷線),該日每日統計永遠停在 partial 的值。 | 失敗時記錄待重試日期(或每小時檢查「VPN 日結已 final 但每日統計不是 final 後計算」的日子並補算)。補測試。 |
| V5-L1 | Low | `composer.ts:299-309` `computeFailIpCount` | 「撞密碼來源 IP 數」取 daily_top(每日前 50)去重與單日最大值的較大者,是下限,和 VPN 頁不一致;`fail_ips` 是所有失敗來源 IP。 | 標籤改「失敗來源 IP 數(約)」,或期間查詢直接以 ClickHouse 去重。 |
| V5-L2 | Low | `service.ts:90-91` | `countDistinctUsers(...).catch(() => null)` 靜默吞錯,R9 悄悄退回日最大使用人數。 | 補 `warn` 並在內容標示近似值。 |
| V5-L3 | Low | `composer.ts:521`、`frontend/src/components/report/reportCharts.ts:101` | 年報 R6 標籤 `slice(5)` 成 `01`、`02`,和 R2、R9 的「1月」不一致。 | 年報用 `${n}月`。 |
| V5-L4 | Low | `infra/db/reports.ts:12`、`deploy/db/02-netops-tables.sql:125` 註解 | 註解沒寫 yearly(`varchar(10)` 夠用、無 CHECK,不需 migration)。 | 只更新 `reports.ts` 註解;`deploy/db/*.sql` 不動(由 Claude 在文件 MR 處理)。 |

## 逐項結論(摘要)

- **XSS**(VP-4):全部 Vue 檔沒有 `v-html`;各圖 tooltip 以 `escapeHtml` 跳脫 PA 字串 — 通過。
- **權限分層**:後端兩層 `x-permission` 正確;overview、days 回應不含帳號 / 主機;前端依 `canPersonal` 隱藏分頁、G6、名單,失敗頁分流 — 通過(V3-M1 為預防性)。
- **SQL**:SQL Server 全參數化、排序白名單、LIKE 跳脫、`OFFSET FETCH`(2012)、分頁上限 100;ClickHouse 全部 `query_params`、`event_time` 範圍、`FINAL`、表名常數 — 通過。
- **Excel**:公式注入(半形 / 全形 / Tab / CR / 前導空白)、`\p{Cf}`、全字串、無公式 / 超連結、伺服器產生檔名、366 天上限、>62 天改每月 — 通過;效能見 V3-M3。
- **套件**:`exceljs 4.4.0` + `overrides.exceljs.uuid 11.1.1`,與 Gateway 相同 — 通過。
- **列印**:沿用全域 `@media print` 與 `ui/print.ts`,A4 橫式,G6 / 名單 / 開單鈕 `no-print` — 通過(測試缺口 V4-M2、其他分頁 V4-L3)。
- **時間與完整度**:台灣時間切日、unknown 不計、帳號去重、今天即時配對、partial / live / missing 標示、趨勢斷點不補 0、期間選項計算 — 通過。
- **管理報告**:7 項指標與 2 項排行代碼符合企劃 §6;hours ×100 存回除回正確;nodata 不寫 0;R9 / R10 不含帳號、姓名、IP 明細,Top 5;已發布報告固定(`upsertDraft` 遇 published 回 409);舊報告相容 — 通過。
- **年報**:`parsePeriod('yearly')`、去年對照、`latestCompletedPeriodKey`、1/1 04:00 排程、按月趨勢、既有週 / 月 / 季程式未改壞 — 通過(V5-L3)。
- **回補**:VPN 來源納入、可中斷續跑、冪等 — 通過(保留期見 V5-M2)。

## 待補測試(合併前)

- `/failures` 匿名回應不含帳號(V3-M1)、`failuresUnavailable` meta(V3-M2)、大量資料效能(V3-M3)。
- 列印 `no-print` 與失敗頁分流(V4-M2)。
- `missing_days` 超長不切壞 JSON(V5-M1)、超過 `gpTtlDays` 不寫 0(V5-M2)、定案後草稿重新產生且已發布不動(V5-M3)、`onDayFinalized` 失敗補算(V5-M4)。

## 讀過的 Pipeline

- 1626(VP-3)、1627(VP-4)、1628(VP-5):全部 success(MR 描述:backend 890 / 895、frontend 486 / 488 通過;未由審查者重跑)。
