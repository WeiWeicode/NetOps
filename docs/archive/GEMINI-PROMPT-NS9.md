# 給 Gemini:NS-9 群暉 NAS 前端 5 頁

> 需求方 2026-12-15 決定:NS-5b ~ NS-10 由 Gemini 實作、Claude 審查;NAS 與主機的實際操作由需求方與 Claude 做,**Gemini 不操作**。
> 依賴:NS-8 已合併(API、OpenAPI、`gateway-rbac.yaml` 已在 `develop`)。與 NS-10(後端關聯與 AI)可並行,但兩者不改同一批檔案。

---

## 提示詞

你要在 NetOps repo(`D:\檔案分享\程式碼\GigaNexusAI\NetOps`,本機原目錄,不開 worktree)做 **NS-9**:新群組「群暉 NAS」的前端 5 頁(規劃書 §6.1)、熱力圖 `metric=nas`、ECharts 圖表、發現證據抽屜與開事件單。由你實作,Claude 審查。

### 分支與開工條件
- **相依**:NS-8 已合併 `develop`。還沒合併就停下回報,不要自己從別的分支開工。
- 開工前 `git status` 要乾淨,不乾淨就停下回報。`git fetch origin`,再 `git switch develop && git pull --ff-only`,從**最新的 `develop`** 開 `feature/nas-ui`。
- 建 MR 時**勾選 Squash commits**(用 GitLab API 建 MR 時帶 `squash: true`),避免中間 commit 進 `develop` 歷史。

### 先讀
1. `AGENT.md`(全部;特別是「AI 分工」、§7.1、§7.4、§8「前端」、§9)
2. `docs/NAS-SYSLOG-PLAN.md`:**§6.1(頁面與權限)**、§6.3、§7(第 1、6 項)、§10(含 NQ8 與「NQ16–NQ20」)、§11(R3、R8、R11)
3. `docs/UI-GUIDE.md`、`../giga-Portal/docs/UI-GUIDE.md`、`../GigaItApp/docs/UI-GUIDE.md`、`../giga-api-gateway-bff/docs/FRONTEND-GUIDE.md`
4. **NS-8 合併後的 OpenAPI**(`backend` 的 `print-openapi` 輸出;`/v1/nas/*` 全部)與 `deploy/gateway-rbac.yaml` 的 NAS 節點——**以它們為準**,規劃書與實際不同時列在報告
5. 現有範本(先用 `codegraph explore "<問題>"`):
   - AD 儀表板:`frontend/src/pages/ad/{Insight,AdDashboardTab,AdHeatmapTab,AdHeatmapGrid,AdSliceDrawer,Events,Search}.vue`、`frontend/src/api/{ad,adViz,heatmap,incident,perms}.ts`
   - 熱力圖:`frontend/src/pages/firewall/Heatmap.vue`、`frontend/src/api/heatmap.ts`
   - 事件單:`frontend/src/api/incident.ts` 與 AD 頁的「開事件單」流程
   - 路由與權限:`frontend/src/router.ts`、`frontend/src/layouts/`、`frontend/src/ui/icons.ts`
   - 測試:`frontend/test/{adViz.mount.test.ts,ad3.mount.test.ts,adAi.mount.test.ts}` 的寫法
6. 格式範本:`docs/archive/GEMINI-PROMPT-NS5.md`、`docs/archive/GEMINI-PROMPT-NS2.md`

### 需求方決定(照做,不要重新討論)
- **NQ16**(需求方 2026-12-15):「NS-5b 到 NS-10 一次寫完」(提示詞)。意思是提示詞一次備齊、你依序做完;**每批各自一個 MR,上一批合併 `develop` 後才開下一批**,不合併成一個 MR。
- **NQ8**:**viewer 只看總覽與熱力圖計數**;事件查詢、發現、設定只給 `netops-admin`;熱力圖點一格的**時段明細只給 admin**,viewer 點格子不開明細(只看計數)。
- **NQ9**:AI 只送彙總(NS-10 做 AI 後端;本批只放按鈕的位置,**權限節點 `netops.nas-overview.ai` 已在 NS-8**,AI API 沒有時按鈕隱藏或停用並說明,不假裝可用)。
- **NQ18**:檔案日誌只有 `WinFileService`。**NQ19**:權杖已在接收端遮罩;前端不顯示、不處理任何權杖欄位。
- **§7.4(輸出防護)**:檔名、路徑、帳號是攻擊者可控字串,**一律以文字顯示**(不用 `v-html`、不用字串拼 HTML);CSV 公式注入由後端處理。
- **AGENT §7.1**:前端不存 Token(`localStorage`、`sessionStorage`、Pinia 持久化都不行)、不解析 JWT;按鈕依權限隱藏只是體驗不是安全機制;偏好設定(主題)可存 `localStorage`。

### 範圍(這次做)
1. **5 頁**(群組「群暉 NAS」,節點代碼與權限照 NS-8 的 `gateway-rbac.yaml`;`router` 的 `meta.permission` 與應用層守衛、側欄選單):
   - **NAS 總覽**:接收狀態(最後收到時間、各類別筆數、丟棄數、**靜默警示 NB-7、ingest 落後 / 遺漏區間 → 標「資料不完整」**)、KPI(登入失敗、自動封鎖、管理員登入、組態異動、備份失敗、檔案 delete / rename / write / read)、24 小時趨勢、最新發現 Top 10(**只顯示規則與嚴重度,帳號只有 admin 才顯示**)。
   - **NAS 熱力圖**:沿用 PA / AD 熱力圖元件,`metric=nas`(年 / 月 / 日三級);viewer 只看格子計數,admin 點格開時段明細抽屜。
   - **NAS 事件查詢**(admin):`nas_events`、`nas_file_ops` 分頁查詢、篩選(時間、類別、動作、協定、帳號、IP、共用資料夾)、匯出 CSV(走 NS-8 的匯出 / 工作模式)、每列的關聯欄位位置(`correlation`;**NS-10 才有值**,沒有值時不顯示,不假裝)。
   - **NAS 發現**(admin):§5 規則結果依嚴重度排序;**規則狀態 `pending-sample` / 設定未提供而降級的要明確標示**,不能顯示成「一切正常」;點開證據抽屜(彙總 + 明細連結 + 關聯)、按鈕「開事件單 / 掛到既有事件單」(來源 `nas`,沿用既有事件單流程與 `netops.incident.write`)。
   - **NAS 設定**(admin):NS-8 設定的所有欄位、版本與修改歷史、版本衝突(409)時的處理畫面;清單類欄位用文字輸入,**不在畫面或程式放任何真實清單**。
2. 資料不完整處理:API 回 `dataComplete: false` / `incompleteReasons`、503、逾時時,**畫面標「資料不完整」或錯誤並說明**,不顯示看起來正常的空結果(`AGENT.md` §5)。
3. **畫面規範**(`docs/UI-GUIDE.md`):用 `src/ui/` 全域元件,視覺比照入口網與 GigaItApp,只換主題色;**四種主題**都要正常(含深色、對比、圖表配色);`prefers-reduced-motion` 時關閉動畫與過場;圖表用 ECharts(D40);圖示只用 `icons.ts` 已登記的名稱;API 寫在 `frontend/src/api/nas.ts`,頁面不直接 `fetch`;不寫死 `/` 開頭資源路徑;`base: '/netops/'`。
4. 型別:`frontend/src/api/nas.ts` 的型別與 NS-8 OpenAPI 一致;不一致以 OpenAPI 為準並在報告列出。

**不做**:後端、規則、關聯與 AI 實作(NS-8、NS-10)、`gateway-rbac.yaml`、新增套件(先問)、新增圖示。

### 測試
- `vitest`(`frontend/test/`,比照既有 `*.mount.test.ts`,用假資料):
  - **檔名以文字顯示**:檔名 / 路徑 / 帳號含 `<script>`、`<img onerror>`、`javascript:` 等字樣時,畫面以純文字顯示、DOM 內沒有被解析成元素。
  - **權限**:viewer 看不到事件查詢 / 發現 / 設定入口與帳號欄位,熱力圖點格不開明細;admin 全部可見;無權限路由導向 Forbidden。
  - **資料不完整**:`dataComplete: false`、503、逾時、`pending-sample` 規則的顯示。
  - **`prefers-reduced-motion`** 時沒有動畫(例如用 `matchMedia` 模擬);四種主題至少各掛載一次沒有錯誤。
  - 版本衝突 409 的設定頁行為;不存 Token。
- `npm run typecheck`(或專案既有型別檢查)、`vitest`、`vite build` 通過。
- 測試報告 `docs/test-reports/YYYY-MM-DD-ns-9.md`(格式見 `AGENT.md`「AI 分工」);可附畫面截圖路徑(**用假資料,截圖不含真實帳號 / IP / 路徑,也不進 repo**)。

### 規則(違反就退回)
- 不推 `develop` / `main`、不 force push;**只開 MR(→ `develop`),不合併**;分支只推 `origin`。遇到衝突停下,依 `../AGENT.md` §9.3 列出影響。
- **建 MR 時勾選 Squash commits**(API 帶 `squash: true`)。
- **測試失敗不得刪除、放寬、跳過或調整門檻**;修正程式本身的錯誤可以。無法修正時寫進測試報告,說明原因與建議。
- **樣本與任何真實資料(帳號、IP、主機名稱、路徑、權杖)都不可進 repo**(程式、測試、文件、MR 描述、commit 訊息都一樣);測試資料用假值另外寫。
- **不寫入測試區 / 正式區**、不連 NAS、不登入主機、不改主機防火牆;不在對話或檔案放任何密碼、金鑰、Token,不開啟 `.env`。需要在主機或 DSM 上做的事,寫成步驟交給需求方與 Claude。
- 不改 `pa-collector/`;不重啟、不重建 `netops-pa`、`netops-ad-receiver`。
- 只改本次需要的檔案;新增套件前先問。
- **敏感變更**(本批預期沒有;若動了 `gateway-rbac.yaml`、Compose、CI 就是違反範圍)合併前**需要 Claude 審查紀錄**;MR 描述列出這些檔案並寫「審查者:Claude」。
- **功能 MR 不改 `docs/HANDOFF.md`、`docs/API.md`、`docs/PROJECT-MAP.md`、`docs/IMPL-PLAN.md`**,需要更新的內容列在回報裡。修正紀錄照 `AGENT.md` §11 寫在 `docs/DevelopmentProcess/FrontendCorrection.md`(新紀錄加在最上方)。
- **遇到要需求方決定的事就停下來問**;規劃書寫不清楚或和現有程式、樣本衝突時也一樣。

### 回報
1. MR 編號、分支、commit(MR 描述寫明已勾 Squash)
2. 做了什麼、對應規劃書哪一節
3. 四種主題與 `prefers-reduced-motion` 的檢查方式與結果
4. 與 NS-8 OpenAPI / 規劃書 §6.1 不同的地方(欄位、權限、頁面)
5. viewer / admin 各自看到什麼的對照表(供需求方與 Claude 在測試區驗證)
6. 測試指令與結果(通過 / 失敗 / 略過)、測試報告路徑;`test:int` 沒跑到要寫「沒有跑」與原因
7. 敏感變更清單(請 Claude 審查)
8. 要補進 `HANDOFF` / `API.md` / `PROJECT-MAP` / `IMPL-PLAN` 的內容(你沒改的)
9. 與規劃書不同的地方與理由、需要需求方決定的事
