# 給 Gemini:NS-8 NAS API、偵測規則、設定與權限

> 需求方 2026-12-15 決定:NS-5b ~ NS-10 由 Gemini 實作、Claude 審查;NAS 與主機的實際操作由需求方與 Claude 做,**Gemini 不操作**。
> 依賴:NS-7 已合併,**且 NS-7 的 migration 已由需求方與 Claude 套到測試區**(沒套就停下回報)。

---

## 提示詞

你要在 NetOps repo(`D:\檔案分享\程式碼\GigaNexusAI\NetOps`,本機原目錄,不開 worktree)做 **NS-8**:`netops-api` 的 NAS API(規劃書 §6.2)、偵測規則(§5,查詢時計算)、`nas/config.json` 設定、事件單來源 `nas`、`gateway-rbac.yaml` 節點與角色。由你實作,Claude 審查(RBAC 必要)。

### 分支與開工條件
- **相依**:NS-7 已合併 `develop`,且 NS-7 migration 已套用到測試區。還沒合併就停下回報,不要自己從別的分支開工。
- 開工前 `git status` 要乾淨,不乾淨就停下回報。`git fetch origin`,再 `git switch develop && git pull --ff-only`,從**最新的 `develop`** 開 `feature/nas-api`。
- 建 MR 時**勾選 Squash commits**(用 GitLab API 建 MR 時帶 `squash: true`),避免中間 commit 進 `develop` 歷史。

### 開工前要先問需求方(§9 第 6 項,**問完才開始寫規則與設定**)
把下列清單一次問完,不要猜、不要自己編:
1. **敏感共用資料夾**清單(NF-5、NF-6、NC-3 用)
2. **管理員帳號**清單(NA-6、NC-1 用)
3. 會大量讀寫的**服務帳號**(備份、同步、防毒、索引;NF-1 ~ NF-6 白名單)
4. **IT 管理 IP / 網段**清單(NA-6、NA-7)
5. 允許安裝的套件、預期每天成功的 Hyper Backup 工作名稱(NB-4、NB-5)

**沒有清單也能做,但規則照 §5 降級**(NQ5),並在畫面與 API 標示「未設定」:NF-5 不執行(沒有敏感資料夾);NF-1 ~ NF-3 沒有服務帳號白名單,誤報較多;NA-6 沒有管理員清單不判斷;NA-6 / NA-7 沒有 IT 網段時不降級嚴重度;NB-4 沒有預期工作不執行;NB-5 沒有允許套件時只記 info、不當成「清單外」。清單**只存在設定(`nas/config.json`),不寫進程式碼、測試、文件**。

### 先讀
1. `AGENT.md`(全部;特別是「AI 分工」、§6、§7.1、§7.2、§8)
2. `docs/NAS-SYSLOG-PLAN.md`:**§5(全部規則)**、**§6(畫面、API、權限、事件單來源)**、§4.4、§7、§8(NS-8)、§10(含 NQ5、NQ6、NQ8、NQ12、NQ14 與「NQ16–NQ20」)、§11(R1、R8、R11、R12)
3. `docs/NAS-SYSLOG-PARSING.md`(**§6 規則覆蓋度:有 / 部分 / 沒有**,決定哪些規則現在寫得出來)
4. `docs/INCIDENT-REPORT-PLAN.md` §3.3、§3.4、§3.7;`docs/AD-VIZ-PLAN.md`(儀表板 API、熱力圖 `metric`、IP 對照連動)
5. 現有範本,**只讀不改範本以外的部分**(先用 `codegraph explore "<問題>"`):
   - API:`backend/src/modules/ad-viz/{routes,dashboard,heat,link}.ts`、`backend/src/modules/ad/`、`backend/src/modules/pa-heat/`、`backend/src/infra/clickhouse/{ad-reader,heat,index}.ts`(唯讀查詢、`query_params`、503 `NETOPS_CLICKHOUSE_UNAVAILABLE`)
   - 設定:`infra/store`、D37 的 `detect/config.json` 做法
   - 事件單:`backend/src/modules/incident/{sources,service}.ts`、`backend/src/infra/db/schema.ts`(`incident_evidence.source` 欄位)
   - 權限:`deploy/gateway-rbac.yaml`(AD 區段)、`frontend/src/ui/icons.ts`(圖示須是已登記的名稱)
   - OpenAPI 檢查:`backend/src/openapi.ts`、`backend/test/` 內檢查 `operationId` / `x-permission` / `x-gherkin` 的測試
6. `../giga-api-gateway-bff/docs/BACKEND-GUIDE.md`(路由、權限代碼規則)、`../giga-api-gateway-bff/AGENT.md` §10.4(**新增 API 前先查 Gateway 既有路由**;現在規劃書寫「未查詢」,你要查並把結果寫進報告)
7. 格式範本:`docs/archive/GEMINI-PROMPT-NS5.md`、`docs/archive/GEMINI-PROMPT-NS2.md`

### 需求方決定(照做,不要重新討論)
- **NQ16**(需求方 2026-12-15):「NS-5b 到 NS-10 一次寫完」(提示詞)。意思是提示詞一次備齊、你依序做完;**每批各自一個 MR,上一批合併 `develop` 後才開下一批**,不合併成一個 MR。
- **NQ17**(需求方 2026-12-15):SMB 登入失敗的替代來源=「**AD 4625/4771 + DSM 自動封鎖**」。**AD 帳號**用 NetOps 已在收的 AD 4625 / 4771,以**來源 IP 對應到 NAS 存取**(同一 IP 在時間窗內有 NAS 的 `0x0004` 或 `WinFileService` 紀錄);**本機帳號**用 DSM 自動封鎖事件(NA-4)。DSM 不記錄 SMB 登入失敗(已實測)。
- **NQ6**:第一版規則在 `netops-api` **查詢時計算**「發現(Findings)」,不寫告警表、不新增寫入;時間窗固定(預設最近 24 小時、最多 7 天);同一主體連續時間窗合併成一筆。規則代碼、條件、門檻要能直接搬到 V-c 引擎。
- **NQ8**:viewer 只看總覽與熱力圖計數;**事件、檔案操作、發現、設定、匯出只給 `netops-admin`**。
- **NQ5**:清單由需求方提供初始值,之後網管在設定頁維護。**NQ7**:門檻照 §5 建議值,正式區觀察 2 週再調。**NQ12**:非上班時段平日 20:00–07:00 + 週末與國定假日(設定頁可改)。**NQ14**:NC-7、NB-7 列入。
- **NQ18**:`files` Stream 只有 `WinFileService`。**NQ9**:AI 只送彙總(NS-10 做)。
- **D6 / D20**:一般 API 不超過路由逾時(10 秒);規則計算超過時改快取最近一次結果或轉工作模式,**不延長逾時**。只用唯讀帳號,不寫關聯式資料庫(事件單走既有 D51)。

### 範圍(這次做)
1. **API**(§6.2 全部):`/v1/nas/{status,overview,heatmap,events,file-ops,file-activities,events/export,findings,findings/{key},settings}`(`PUT settings` 比對版本,不一致回 409)。每支都要 `operationId`(`netops.nas-…`)、`summary`、`description`、`x-permission`、`x-gherkin`;明細、匯出、發現設 `x-audit-level: meta`,設定修改設 `body`(不含機密)。權限代碼 `netops.nas.read`、`netops.nas-log.read`、`netops.nas-settings.write`(命名照 ARCHITECTURE §5 與 Gateway 規則,**不一致先指出**)。錯誤代碼 `NETOPS_` 開頭,ClickHouse 失敗回 503 `NETOPS_CLICKHOUSE_UNAVAILABLE`(沿用既有)。分頁 `page`、`pageSize`(≤ 100)。
   - **回應型別預留關聯欄位**:每筆發現與明細的回應都要有選填的 `correlation`(物件)與 `dataComplete`(布林)、`incompleteReasons`(字串陣列),**本批一律不填值(`dataComplete: true` 或省略,不得假裝有關聯結果)**,NS-10 才實作;NS-9 前端依這個型別開發。
   - **CSV 匯出**:對 `=`、`+`、`-`、`@` 開頭的欄位加前置字元(防公式注入);筆數上限,超過轉工作模式(D6、僅建立者可查);API 回應不暴露 Redis 鍵或歸檔實體路徑。
   - `status`:接收狀態(`netops:nas:status:{host}` 讀取經 `infra/redis` 具名函式)與 NS-7 的 ingest 心跳(落後 / 遺漏區間),**不含帳號**。
2. **偵測規則**(§5.1–§5.4,模組核心不依賴 Fastify):依 PARSING §6 的覆蓋度,**目前有樣本才寫判斷式**:
   - 現在可寫:NA-1 ~ NA-3(DSM 登入失敗 `0x0015` 部分 + **NQ17 的 AD 4625 / 4771 部分**)、NA-6、NA-8、NF-1(rename)、NF-2、NF-6(delete / rename)、NF-7、NC-2 / NC-8(僅「修改使用者描述」這種已有樣本的訊息)、NB-7。
   - **沒有樣本的規則**(NA-4、NA-5、NA-7、NF-3 ~ NF-5、NC-1、NC-3 ~ NC-7、NB-1 ~ NB-6):**不要猜 DSM 訊息格式、不要寫判斷式**。在規則登記表留下代碼、條件、門檻、狀態 `pending-sample`,API 回應標「待樣本」,並在報告列出清單。樣本由需求方與 Claude 在測試區觸發取得後,另開小 MR 補。(**NA-4 自動封鎖樣本**要由需求方與 Claude 在測試用 IP 上觸發,會封鎖該 IP,Gemini 不要要求在正式環境操作。)
   - **NQ17 的 AD 關聯**:先讀 `ad_events` 與 `ad-reader` 看 4625 / 4771 實際有哪些欄位(帳號、來源 IP、工作站)。**DC 端對「NAS 代為驗證」記錄的欄位與 IP 是什麼〔待實測〕**:若現有資料看不出來,**停下來問需求方 / Claude**(需要用 AD 測試帳號對 NAS 做一次錯誤密碼的 SMB 登入來取樣),不要硬猜。AD 查不到時,該規則標「SMB 失敗資料不完整」,不要回看起來正常的空結果。
   - 每條規則測試:剛好超過 / 剛好未超過門檻、白名單、清單未設定的降級、時間窗邊界、非上班時段判定。**時間差(R12)**:NS-8 規則不跨資料源比對時間,只用 NAS 自己的時間窗;跨資料源(AD)比對用 ±容許秒數(設定值,預設 120 秒)。時間差已查明(主機 Windows 時間未同步,主機 2 已校正、主機 3 待處理,規劃書 R12);NS-10 開工條件是主機 3 時間已同步,這裡不處理。
3. **設定 `nas/config.json`**(`infra/store` 具名函式,有版本與修改歷史,只有 `netops-admin` 可改;不新增 SQL Server 資料表):敏感共用資料夾、管理員帳號、白名單(服務帳號、IT 管理 IP / 網段)、規則門檻、非上班時段、允許套件、預期備份工作、維護中開關(有截止時間)。**NS-7 已定義 `nas/config.json` 的讀取函式與型別**,沿用並擴充,不要另開第二份。
4. **事件單來源 `nas`**(`backend/src/modules/incident/sources.ts`):`code: 'nas'`、`label: '群暉 NAS'`、`kinds: ['finding', 'events', 'file-activity']`;`keysOf` 抽出帳號、IP(共用資料夾若現有 `IncidentKeyType` 沒有對應型別,**不要新增型別,先停下問**);`sanitize` 白名單欄位,**去掉完整路徑與原文 `message`**,只留共用資料夾、筆數、時間、帳號、IP(含巢狀物件,同 AD 去掉 `message` 的做法);`eventRange`。
   - **先查事件單的來源欄位有沒有限定值**:`incident_evidence.source` 是 `varchar(20)`、規劃書預期沒有 CHECK 約束與列舉,你要實際確認(含 `backend/db/migrations/` 與 `daily_*`、`sources` 欄位)。**若需要 SQL Server migration:只寫不套**(Drizzle migration),MR 描述第一行寫「**合併前必須先套 migration**」並列步驟,屬敏感變更需 Claude 審查。預期不需要。
5. **`deploy/gateway-rbac.yaml`**(敏感變更):照規劃書 §6.3 登記群組 `netops.group.nas`(圖示必須是 `icons.ts` 已登記的名稱,**不要新增圖示**,找不到適合的先停下問)、5 個畫面節點與按鈕、`includes` 綁定;角色 `netops-admin` 全部、**`netops-viewer` 只給 `netops.nas-overview.read`、`netops.nas-heatmap.read`**(NQ8)。節點 `sort`、命名比照 AD 區段;註解寫明個資範圍。
6. **只做 API 與設定**:不做前端(NS-9)、關聯與 AI(NS-10)。

### 測試
- **單元**(`backend/test/unit/`):規則(每條「剛好超過 / 剛好未超過」、白名單、降級)、設定版本衝突 409、CSV 公式注入、`sanitize` 不含路徑與 `message`、`keysOf`、規則計算超時的行為、清單未設定時的降級標示。
- **整合**(`backend/test/integration/`,真 ClickHouse + 真 Redis,一次性本機容器;套用 NS-7 的 migration):API 回應與分頁、唯讀帳號無法寫入、ClickHouse 失敗回 503。沒跑到就寫「沒有跑」與原因,**不可寫成通過**。
- **OpenAPI 檢查**:`operationId`、`summary`、`description`、`x-permission`、`x-gherkin`、`x-audit-level` 齊全(`npm test` 內既有檢查);viewer 能呼叫的只有 `netops.nas.read` 的 API(BFF 依 `x-permission` 擋,repo 內只能驗證權限宣告正確;「viewer 呼叫明細 API 回 403」由需求方與 Claude 在測試區實測,寫進報告待辦)。
- `npm run typecheck`、`npm run build`、`npm test`。
- 測試報告 `docs/test-reports/YYYY-MM-DD-ns-8.md`(格式見 `AGENT.md`「AI 分工」)。

### 規則(違反就退回)
- 不推 `develop` / `main`、不 force push;**只開 MR(→ `develop`),不合併**;分支只推 `origin`。遇到衝突停下,依 `../AGENT.md` §9.3 列出影響。
- **建 MR 時勾選 Squash commits**(API 帶 `squash: true`)。
- **測試失敗不得刪除、放寬、跳過或調整門檻**;修正程式本身的錯誤可以。無法修正時寫進測試報告,說明原因與建議。
- **樣本與任何真實資料(帳號、IP、主機名稱、路徑、權杖)都不可進 repo**(程式、測試、文件、MR 描述、commit 訊息都一樣);測試資料用假值另外寫。
- **不寫入測試區 / 正式區**、不連 NAS、不登入主機、不改主機防火牆;不在對話或檔案放任何密碼、金鑰、Token,不開啟 `.env`。需要在主機或 DSM 上做的事,寫成步驟交給需求方與 Claude。
- 不改 `pa-collector/`;不重啟、不重建 `netops-pa`、`netops-ad-receiver`。
- 只改本次需要的檔案;新增套件前先問。
- **敏感變更**(`deploy/gateway-rbac.yaml`;若需要 SQL Server migration 也算)合併前**需要 Claude 審查紀錄**;MR 描述列出這些檔案並寫「審查者:Claude」。
- **功能 MR 不改 `docs/HANDOFF.md`、`docs/API.md`、`docs/PROJECT-MAP.md`、`docs/IMPL-PLAN.md`**,需要更新的內容列在回報裡。修正紀錄照 `AGENT.md` §11 寫在 `docs/DevelopmentProcess/BackendCorrection.md`(新紀錄加在最上方)。
- **遇到要需求方決定的事就停下來問**;規劃書寫不清楚或和現有程式、樣本衝突時也一樣。
- 設定與規則的清單值(資料夾、帳號、IP)**不進 repo**,只存在 `nas/config.json` 執行時資料。

### 回報
1. MR 編號、分支、commit(MR 描述寫明已勾 Squash)
2. 做了什麼、對應規劃書哪一節
3. Gateway 路由表查詢結果(有無重複路由、權限代碼規則是否一致)
4. 每條規則的狀態表(已實作 / `pending-sample` / 因清單未設定而降級)與缺的樣本清單
5. 事件單來源欄位檢查結果(是否需要 migration)
6. 開工前問需求方的清單答覆(只寫「已提供 / 未提供」,**不寫內容**)
7. AD 4625 / 4771 與 NAS 對應的欄位實況,以及還缺的取樣
8. 測試指令與結果(通過 / 失敗 / 略過)、測試報告路徑;`test:int` 沒跑到要寫「沒有跑」與原因
9. 敏感變更清單(請 Claude 審查)
10. 要補進 `HANDOFF` / `API.md` / `PROJECT-MAP` / `IMPL-PLAN` 的內容(你沒改的)
11. 與規劃書不同的地方與理由、需要需求方決定的事
