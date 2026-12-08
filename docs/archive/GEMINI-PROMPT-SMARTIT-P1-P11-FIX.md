# 給 Gemini:SmartIT P1–P11 審查待修(!248–!251)

> 需求方 2026-12-08:審查意見「交給 Gemini 修」。Claude 已審查 4 個 MR,都沒有阻擋項;M 項合併前必修。
> 審查意見原文在各 MR 評論:!248 #1664、!249 #1665、!250 #1666、!251 #1667(含檔案行號與失敗情境,**先讀評論**)。
> 共同規則照 `docs/archive/GEMINI-PROMPT-SMARTIT-SI5-FIX.md` §0(Git、範圍、功能 MR 不改文件、測試不得刪減、完成標準、回報格式)。

## 0. 分支與順序(堆疊,不能亂)

1. `git fetch origin`,依序在原分支上補 commit:`feature/smartit-health` → `feature/smartit-known-issues` → `feature/smartit-audit` → `feature/smartit-ai-cross`。
2. 每修完一批:該分支測試全過、推上去,**再把它 `git merge` 進下一批分支**(不 rebase、不 force push),下一批也重跑測試後才開始修下一批的項目。
3. 合併遇到衝突立即停下回報,不自行整檔採用某一方。
4. 修正提交訊息:`fix(smartit): 依 MR !<編號> 審查修正 M1–M<n>`;每個 MR 留一則評論:逐項列出修法與對應 commit、測試數字。
5. 不改 `deploy/gateway-rbac.yaml`(第 3 批的權限變更已審查通過,改了要重審)。

## 1. 必修(M)

### !248 第 1 批 P3–P6
- **M1** `routes.ts` 摘要與清單的 OpenAPI description / response 補上新篩選(`zone`、`av`、`hw`、`agentHealth`、`agentVersion`)與新欄位(清單:`inZone`、`antivirus`、`health`、`user.deptCode`、`agent.outdated`、`agent.noPolicy`;摘要:`zone`、`healthRules`、`antivirus`、`hardwareHealth`、`agentHealth`)。
- **M2** `health.ts` 電腦名稱規則:沒有 `*` 時改成**完整比對**(不分大小寫),要子字串就寫 `*IT*`;無效 `/regex/` 在載入設定時驗證,啟動警告(`startupWarnings` 或 log.warn)列出被忽略的規則,不讓服務啟動失敗。補測試。
- **M3** `NETOPS_ENDPOINT_ZONE_NAME_PATTERNS` 改用**分號**分隔(部門代碼維持逗號),註解寫明;補測試(含 `{1,3}` 的 regex)。

### !249 第 2 批 P1
- **M1** 部分來源失敗時,失敗的來源**沿用舊快取中屬於該 URL 的記錄**,只有成功的來源被取代;補測試(7 頁中 1 頁失敗,該頁問題仍在、受影響台數不變)。
- **M2** 讀快取檔時驗證結構(`issues` 必須是陣列,欄位型別基本檢查),不合格當作沒有快取;`withMarks` / 摘要呼叫 `getSnapshot` 的地方 try/catch 退成空資料並標錯誤,端點頁不得因此 5xx。補「快取檔壞掉」測試。
- **M3** 新增 `safeMsUrl()`(後端解析時與前端顯示時都用):只接受 `https:` 且主機為 `microsoft.com` 或 `*.microsoft.com`,其他不顯示連結(後端存 null)。`WinUpdate.vue`、`EndpointDetailDrawer.vue` 的 3 處 `:href` 都改走它。補測試(`http:`、其他網域、`javascript:`)。
- **M4** 抓取改 `redirect: 'manual'`,或跟隨後檢查最終 `res.url` 仍是 https 的微軟網域,否則視為該來源失敗;補測試。

### !250 第 3 批 P7–P10
- **M1** 軟體 Top 20:在 **SQL 內**先去掉尾端「(版本)」再 `GROUP BY` 與排序(或移除 `TOP 200` 讓完整聚合在 SQL 完成),Node 端不再二次合併造成低估;補測試(多版本同軟體的排名)。
- **M2** 機齡判斷用**未進位**的值比較門檻,只在顯示時進位到小數一位;補 4.95 / 4.99 / 5.0 年邊界測試。
- **M3** USB 與軟體異動明細的 `ORDER BY` 補唯一的最後排序鍵(`smartit_serial`,再加 `devicename` / `software_name` 等),分頁不重複不遺漏。
- **M4** CSV 匯出超過上限(10,000)時**不得靜默截斷**:查 `TOP (MAX+1)`,超過就回 400(`NETOPS_` 代碼,先查既有可否沿用)並提示縮小期間;補測試。
- **M5** `Audit.vue` 的 `loadUsb`、`loadSoftware`、`loadUploads`、`loadLicenses`、`openSoftwareComputers` 都加遞增序號防競態(比照 `useEndpoints`),舊請求晚回直接丟棄;補掛載測試。

### !251 第 4 批 P2、P11
- **M1** `advice.ts` 背景工作:catch 內的 `loadFile()` / `saveFile()` 與 log 各自 try/catch,IIFE 外再加 `.catch` 記 log,**任何情況都不能產生 unhandledRejection**;補「`saveAdvice` 丟錯」測試(程序不崩、狀態可再觸發)。
- **M2** POST `/v1/endpoint-advice` 在 LLM 未設定時改回 **409** `NETOPS_AI_DISABLED`(比照 `modules/ai/service.ts`),description 補上 409;補測試。
- **M3** P11 呼叫 `recentSrcActivity` 時傳 `AbortSignal.timeout(8000)`(寫成具名常數),逾時視為 ClickHouse 失敗 → 旗標 `unknown`;補測試。
- **M4** 被上限(2000)截斷或因 IP 無效沒送查的電腦標 **`unknown`**,不判「沒流量」;超過上限 `log.warn`(只記數量,不記 IP)。補測試。
- **M5** `Endpoints.vue`、`EndpointDetailDrawer.vue` 的 PA 連結補 `from`、`to`(24 小時前到現在,格式照 `pages/firewall/Search.vue` 的 `toLocalInput`),點進去會自動查詢且範圍一致;補掛載測試。

## 2. 可一併修(L,不強制;做了哪些在回報列出)

建議優先:!249 實體解碼順序(`&amp;` 最後解)、!251 P2 個資測試加 IPv4 與工號 regex 斷言、!251 整合測試改用 `waitForIdle`、!250 排行套用篩選或註明「期間全部」、!250 授權快照 `refresh` 加冷卻時間。其他 L 見各 MR 評論。

## 3. 完成標準與回報

- 4 個分支各自:backend `npm run typecheck`、`npm test`;frontend `npx vue-tsc --noEmit`、`npx vitest run`、`npm run build` 全過,貼數字。
- 回報(最後訊息 + 各 MR 評論):每批的 commit、M 項逐項修法、做了哪些 L、測試數字、需要寫進文件的變更(新錯誤代碼、設定分隔符號改變等)。
- 回報後由 Claude 再審查;通過後需求方依 !248 → !249 → !250 → !251 順序合併,Claude 在測試區驗收。
