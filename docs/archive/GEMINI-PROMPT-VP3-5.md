# Gemini 任務:VPN 使用紀錄 VP-3~VP-5(API + Excel、畫面 + PDF、管理報告 + 年報)

> 需求方 2026-12-09 決定:**VP-3~VP-5 由 Gemini 一次做完、Claude 審查**;VP-0~VP-2 已由 Claude 完成(MR !264、VP-2 MR)。
> 依序做 **VP-3 → VP-4 → VP-5**,三個分支堆疊、各開一個 MR(§0「分支」)。每批做完、MR pipeline 通過再開始下一批;中途遇到需要決定的事就停下回報,不要跳過。
> **開工條件**:需求方告訴你「Claude 的 VP-2 子任務已停、VP-2 MR 已開」之後才開始。兩邊共用本機 `NetOps/` 目錄,不能同時寫程式。

## 先讀(只讀需要的段落)

- `AGENT.md` 全文(特別是 Git、§5、§7.1、§7.2、§8 API 規則)。
- 企劃 `docs/VPN-REPORT-PLAN.md`:§3(配對規則定稿)、§5(畫面要的資料)、**§5.5 匯出**、**§7 權限**、§8 VP-3、§10 開頭的決定。develop 上還沒有最新版時用 `git show origin/docs/vpn-plan-fixes:docs/VPN-REPORT-PLAN.md`(MR !266)。
- VP-2 的程式(`origin/feature/vpn-vp2-sessions`):`backend/src/modules/vpn/core/pairing.ts`(配對純函式)、`backend/src/modules/vpn/service.ts`(每日日結)、`backend/src/infra/db/vpn-sessions.ts`(SQL Server 存取)、`backend/src/infra/db/schema.ts` 的 `vpnSession` / `vpnSessionDay`、`backend/src/infra/clickhouse/gp-reader.ts`(讀 `pa_globalprotect`)。
- 既有 API 寫法參考:`backend/src/modules/report/routes.ts`(`operationId`、`x-permission`、`x-audit-level`、`x-gherkin`)、既有匯出 API(Log 明細匯出)。
- 找程式先用 CodeGraph:`codegraph explore "<符號或問題>"`。

## 需求方決定(照做,不要重新討論)

- 人資**不登入系統**;由 `netops-admin` 匯出 **Excel 統計資料** 與 **PDF 圖表**(PDF 是 VP-4 的瀏覽器列印,不在後端產生)。
- 權限分兩層(企劃 §7):`netops.vpn.read` = 只有統計、不含帳號 / 姓名;`netops.vpn-session.read` = 個人明細(帳號、主機、時段)與匯出。
- 沒有登出的連線(`end_reason` = `unknown`)**不計入統計**;`open`(尚未結束)只在「目前在線」與今天的資料出現。
- 報告與總覽統計以帳號去重算「使用人數」;同一人兩台電腦各算一筆連線。
- 姓名 / 部門:Gateway 目前**沒有**給其他系統的使用者查詢 API(企劃 Q5)。**本批不要呼叫 Gateway、不要改其他 repo**;回應與 Excel 的「姓名」「部門」欄先留空字串,並在回報列出。

## 第 0 步:審查 !267(VP-2,只讀,先做)

!267(`origin/feature/vpn-vp2-sessions`,Claude 實作)含 **SQL Server migration**(`backend/db/migrations/20261209011235_vp2-vpn-session`),合併前要有你的審查紀錄。比照 !264 的審查方式(`docs/archive/GEMINI-PROMPT-VP1-REVIEW.md` 的規則與產出格式;不切分支,用 `git diff origin/feature/vpn-vp1-gp-store...origin/feature/vpn-vp2-sessions` 讀):

- migration:欄位型別與長度、索引、`DENY UPDATE`、可重複執行、SQL Server 2012 語法(`npm run db:check-2012`)。
- 配對(`modules/vpn/core/pairing.ts`)是否符合企劃 §3 定稿;日結(`modules/vpn/service.ts`)冪等、失敗重試、32 小時後才定案、保留 3 年的清理(`NETOPS_VPN_SESSION_KEEP_DAYS`)。
- `infra/db/vpn-sessions.ts` 參數化、交易;`infra/clickhouse/gp-reader.ts` 帶時間範圍、`FINAL`、`query_params`。
- 紀錄寫成 `docs/archive/reviews/2026-12-09-vp2-gemini-review.md`(本機未追蹤檔,由 Claude 提交),告訴需求方結論與 High / Medium 數量,**然後才開始 VP-3**(審查意見由 Claude 修 !267,你不要改 !267 的分支)。

## VP-2 交接重點(Claude 回報,VP-3~VP-5 要遵守)

- 可用的介面:`infra/db/vpn-sessions.ts`(`VpnSession`、`VpnDayRow`、`createVpnSessionDbStore`:`replaceDay`、`recordDay`、`readDays`、`purgeBefore`)、`modules/vpn/service.ts`(`createVpnSessionService`:`runDay`、`catchUp`、`purge`、`runOnce`)、`modules/vpn/core/pairing.ts`(`pairSessions`、`splitByDay`——VP-5 每日時數用)、`infra/clickhouse/gp-reader.ts`(`createGpReader`:`sessionEvents`、`earliest`)。
- 列表、分頁、失敗統計的查詢**要新增具名函式放在 `infra/db`、`infra/clickhouse`**,`modules/` 內不寫 SQL。
- `login_at` / `logout_at` 存 **UTC**,顯示與日期切分一律轉台灣時間。
- `partial` 的日子每小時重算一次,`vpn_session.id` 會變,**不能拿 `id` 當識別**(連線紀錄展開原始事件改用 帳號 + 主機 + 登入時間)。
- 日子在結束 32 小時後才定案(`final`)。**VP-5 的 VPN 每日統計要在該日變成 `final` 後重算一次**(主串建議;不想做就停下回報)。
- PA 來的字串(`account_raw`、`machine`、`os` 等)來自網際網路上未驗證的用戶端:只用純文字輸出,另外去掉 `\p{Cf}` 格式字元;Excel 公式注入也要擋全形的 `＝ ＋ － ＠`;儲存格一律字串,不寫公式或超連結;檔名由伺服器產生。

## VP-3 範圍(後端 API + Excel)

### 1. API(後端 `/v1/vpn/*`,對外 `/api/netops/vpn/*`)

| API | 權限 | 內容 |
| --- | --- | --- |
| `GET /v1/vpn/overview?from&to` | `netops.vpn.read` | G1 指標(使用人數、連線次數、總時數、平均每次時長、尖峰同時在線、登入失敗,附上一期)、G3 每日趨勢、G4 同時在線(每 15 分鐘)、G5 星期 × 小時、G8 來源地區、G9 成功 vs 失敗、G11 用戶端分布、G2 目前在線**人數**;**不含帳號** |
| `GET /v1/vpn/people?from&to` | `netops.vpn-session.read` | G6 使用時數 Top 10、G2 在線名單(帳號、主機) |
| `GET /v1/vpn/sessions?from&to&account&machine&region&endReason&page&pageSize&sort` | `netops.vpn-session.read` | 連線紀錄分頁(上限 100;回應 `{ items, total, page, pageSize }`) |
| `GET /v1/vpn/session-events?account&machine&loginAt` | `netops.vpn-session.read` | 該次連線前後的原始事件(登入、登出、失敗),讀 ClickHouse(不用 `vpn_session.id`,見「VP-2 交接重點」) |
| `GET /v1/vpn/timeline?accounts=&from&to` | `netops.vpn-session.read` | 人員時間軸(最多 20 人;每人每天的在線時段) |
| `GET /v1/vpn/failures?from&to&page&pageSize` | 統計 `netops.vpn.read`;帳號欄需 `netops.vpn-session.read` | G9、G10 撞密碼來源 Top 10(來源 IP、地區、失敗次數、嘗試帳號數、是否曾成功)、失敗清單;「非公司帳號」標記(不符合公司工號格式) |
| `GET /v1/vpn/export.xlsx?from&to` | `netops.vpn-session.read`,`x-audit-level: meta` | 企劃 §5.5:工作表 ① 摘要 ② 每人統計 ③ 每日統計(期間超過 62 天時改為每月一列)④ 連線明細;期間上限 1 年(超過回 422,錯誤碼 `NETOPS_` 開頭) |
| `GET /v1/vpn/days?from&to` | `netops.vpn.read` | 日結狀態(final / partial / failed / nodata),畫面標示資料不完整用 |

- 「帳號欄需另一個權限」的做法:同一支 API 依 `req.identity` 是否有 `netops.vpn-session.read` 決定是否回帳號欄;如果 BFF 只依 `x-permission` 擋、後端拿不到權限清單,就**拆成兩支 API**(不要猜,先查 `@giganexus/backend-sdk` 與既有模組怎麼做,寫進回報)。
- **資料來源**:過去日子讀 SQL Server `vpn_session`(只經 `infra/db`,參數化);**今天**與「目前在線」用 VP-2 的配對純函式即時配對 ClickHouse 今天的事件。ClickHouse 查詢一律經 `infra/clickhouse`、`query_params`、**帶 `event_time` 範圍並加 `FINAL`**,只用 `netops_reader`。
- 日結狀態不是 `final` 的日子,回應 `meta` 標示(`partialDays`、`missingDays`);**查無資料不能回看起來正常的空結果**(AGENT §5)。
- 期間參數驗證(ISO 日期、`from <= to`、上限 1 年);一般 API 10 秒內完成,超過要改成「送出工作 → 查詢結果」(AGENT §7.3)。Excel 若 1 年資料會超時,改用既有的工作機制。

### 2. Excel

- 用 **`exceljs`**(Gateway `docs/TECH-STACK.md` 已列;版本與 `uuid` 的 npm overrides 比照 `../giga-api-gateway-bff/package.json`)。新增套件寫進回報。
- **公式注入防護**:所有來自 PA 的字串(帳號、主機名稱、地區、用戶端、description)開頭是 `=`、`+`、`-`、`@`、Tab、CR 時加前置單引號或改為純文字儲存格;補測試。
- 時數以小時、小數 2 位;時間用台灣時間;檔名 `vpn-YYYYMMDD-YYYYMMDD.xlsx`(`Content-Disposition`,檔名只含數字與 `-`)。

### 3. 權限與 OpenAPI

- 每支 API 都要 `operationId`(`netops.vpn.<action>`)、`summary`、`description`、`x-permission`、`x-gherkin`;`npm test` 會檢查。API 權限由 OpenAPI 自動註冊,**`deploy/gateway-rbac.yaml` 的畫面節點留給 VP-4**,本批不改。
- 錯誤格式 `{ code, message, requestId, details? }`,自訂代碼 `NETOPS_` 開頭。
- 驗證:backend `npm run typecheck`、`npm test`、`npm run build`。

## VP-4 範圍(畫面 + PDF + 權限節點)

先讀:企劃 §5(5.1–5.5)、§7;`docs/UI-GUIDE.md`;參考頁 `frontend/src/pages/firewall/Insight.vue`、`Heatmap.vue`(圖表與期間選擇)、`frontend/src/pages/ops/Reports.vue` + `frontend/src/ui/print.ts`(列印)、`frontend/src/api/perms.ts`、`frontend/src/router.ts`;IR 時間線的甘特圖元件(人員時間軸沿用)。

- 路由 `/firewall/vpn`,選單「VPN 使用紀錄」放在「防火牆 PA-560」群組;四個分頁:總覽、連線紀錄、人員時間軸、登入失敗。期間:今天 / 7 天 / 30 天 / 本月 / 上個月 / 今年 / 去年 / 自訂;篩選:帳號、地區、主機名稱(部門先不做,Q5)。
- **總覽**:G1–G11(企劃 §5.1)。沒有個人權限時:G2 只顯示人數、G6 不顯示。G8 非 TW 用警示色;G10「失敗很多又曾成功」的 IP 紅色,「開事件單」沿用既有 IR 標記按鈕(權限看 `netops.incident-page.write`)。日結狀態不是 final 的日子標「資料不完整」;缺漏在趨勢圖是斷點,不補 0。
- **連線紀錄**:表格(企劃 §5.2 欄位,姓名 / 部門欄先隱藏)、分頁上限 100、排序、篩選;點一列展開原始事件;「匯出 Excel」按鈕(`netops.vpn-page.export`)呼叫 VP-3 的 `export.xlsx`,期間超過 1 年先擋。
- **人員時間軸**:選人(最多 20 人)與期間,甘特圖顯示每天在線時段。
- **登入失敗**:清單 + G9、G10;「非公司帳號」標記。
- **PDF 圖表**:總覽加「列印 / 存 PDF」按鈕,沿用 RP 的全域 `@media print` 與 `ui/print.ts`(A4 橫式 1–2 頁、抬頭寫期間與產生時間、暗色主題列印切淺色);**不在後端產生 PDF**;列印內容只有統計,不含個人明細。
- **XSS**:PA 來的字串一律以文字輸出(不用 `v-html`);ECharts tooltip / label 用 formatter 時要跳脫。
- **權限節點**(`deploy/gateway-rbac.yaml`,敏感變更,MR 描述註明需 Claude 審查紀錄)照企劃 §7:`netops.vpn-page.read`(menu,includes `netops.vpn.read`)、`netops.vpn-page.personal`(button,includes `netops.vpn-session.read`、`netops.vpn.read`)、`netops.vpn-page.export`(button,includes `netops.vpn-session.read`)、`netops.vpn-page.ai`(button,includes `netops.ai.use`、`netops.vpn.read`;**按鈕先登記,AI 功能是 VP-6**,畫面不顯示 AI 按鈕)。角色:`netops-admin` 全部;`netops-viewer` 只有 `netops.vpn-page.read`。**不開人資角色**。sort 值接在既有防火牆選單之後,不和既有撞號。
- 前端權限只是體驗,後端依 API 權限擋(AGENT §7.1)。
- 驗證:frontend `npm run typecheck`、`npm test`、`npm run build`;補元件測試(權限分層顯示、資料不完整標示、匯出期間檢查、列印按鈕)。

## VP-5 範圍(管理報告 R9 / R10 + 年報)

先讀:`docs/INCIDENT-REPORT-PLAN.md` §4(4.1–4.8);企劃 §6、§10「新增年報」;程式 `backend/src/modules/report/`(`sources.ts`、`rollup.ts`、`composer.ts`、`period.ts`、`service.ts`、`routes.ts`)、`backend/src/infra/db/daily-metrics.ts`、`frontend/src/pages/ops/Reports.vue`、`frontend/src/composables/useReports.ts`、`frontend/src/components/report/reportCharts.ts`。

- **VPN 來源**:依 §4.7 `ReportSource` 新增 `vpn`,只加一筆、不改既有區塊。`rollupDay` 寫 `daily_metric`(`vpn/users`、`vpn/sessions`、`vpn/hours`、`vpn/peak_concurrent`、`vpn/fail`、`vpn/fail_ips`、`vpn/foreign_success`)與 `daily_top`(`fail_country`、`fail_ip`);資料讀 `vpn_session`(日結 03:00 之後,每日統計 03:30)與 ClickHouse 失敗事件。
- **R9 VPN 使用**、**R10 VPN 安全**(企劃 §6);**報告不列帳號與姓名**、不列 IP 明細,Top N 最多 5(RP §4.1)。R8 AI 擬稿的提示詞加入 R9、R10 數字。
- **缺漏判定**:`meta.missingBySource` / `prevMissingBySource` 擴充為 `{ pa, ad, vpn }`;VPN 缺某天只有 R9、R10 標「資料不足」;VP-1 上線前的日期一律算 VPN 缺漏;已發布的舊報告沒有 `vpn` 欄位,前端要能顯示、不重算。
- **年報**:`REPORT_TYPES` 加 `yearly`(1/1–12/31,periodKey `YYYY`,對照去年,**每年 1/1 04:00 產生**),PA / AD / VPN 所有區塊都適用;R2 趨勢按月(12 點)。`netops.report.type` 欄位是 `varchar(10)`、`period_key` 是 `varchar(10)`,**不需要 migration**;若發現需要改資料表就停下回報,不要寫 migration。前端「週 / 月 / 季」切換加「年」,期間下拉只列已結束的年。
- 回補:每日統計回補要能補 VPN 來源(可中斷續跑、冪等)。
- 驗證:backend 與 frontend `npm run typecheck`、`npm test`、`npm run build`;補測試(vpn rollupDay、缺漏依來源、年報期間計算與跨年、舊報告沒有 vpn 欄位)。

## 0. 共通規則

- 本機目錄 `NetOps/`。開工前 `git status`:未追蹤的 `ad-agent/`、`docs/GEMINI-PROMPT-*.md`、`docs/reviews/*`、`ts0-result.json`、`clickhouse-capacity-tool/*.docx` 不要動、不要提交;有其他未提交變更就停下回報。
- remote:`origin` = GitLab(10.10.130.123),`github` = 備份。
- **分支(堆疊)**:
  - VP-3:`git fetch origin` 後 `git switch -c feature/vpn-vp3-api origin/feature/vpn-vp2-sessions`
  - VP-4:`git switch -c feature/vpn-vp4-ui feature/vpn-vp3-api`
  - VP-5:`git switch -c feature/vpn-vp5-report feature/vpn-vp4-ui`
  - 各開一個 MR → `develop`,描述寫依賴與合併順序(!264 → VP-2 MR → VP-3 → VP-4 → VP-5)。下層有修正時用 **merge** 帶到上層,不 rebase;衝突就停下照 `../AGENT.md` §9.3 回報。
- 不推 `develop` / `main`、不 force push、不寫入測試區 / 正式區、不改其他 repo。
- **功能分支只改程式與測試**:不改 `API.md`、`HANDOFF.md`、`PROJECT-MAP.md`、`IMPL-PLAN.md`、`ARCHITECTURE.md`、`AGENT.md`、`VPN-REPORT-PLAN.md`;要寫進文件的內容(API 清單、權限、錯誤碼、新套件)列在 MR 描述「待寫入文件」一段,由 Claude 統一寫。修正紀錄寫 `docs/DevelopmentProcess/BackendCorrection.md`、`FrontendCorrection.md`。
- 測試失敗不得刪除、放寬或跳過。VP-3 每支 API 補單元測試(權限分層、期間驗證、空資料與資料不完整的 meta、Excel 欄位與公式注入、分頁上限)。
- 每批推 `origin` 和 `github`,確認 MR pipeline 成功(`check:backend`、`check:frontend`)才做下一批。
- commit `feat(vpn): …` / `feat(report): …`,一件事一個 commit。
- 全部完成後切回 `develop` 並 `git pull --ff-only origin develop`,工作目錄保持乾淨。

## 回報(三批做完一次回報;中途停下時回報做到哪裡)

每批:分支、commit、MR 編號、pipeline 編號與結果、測試數字。另外:
- VP-3:API 清單(路徑、權限、operationId);新增套件與版本;「帳號欄權限」採用哪種做法與理由。
- VP-4:路由、選單與按鈕權限節點、角色指派;列印頁數。
- VP-5:新增的每日指標與排行代碼;年報期間規則;回補方式。
- 待寫入文件的內容(全部三批);無法照做或需要決定的事。
完成後通知需求方,由 Claude 審查三個 MR(`gateway-rbac.yaml` 屬敏感變更,需 Claude 審查紀錄才能合併)。
