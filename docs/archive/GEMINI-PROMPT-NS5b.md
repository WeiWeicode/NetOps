# 給 Gemini:NS-5b 接收端 DSM 登入權杖遮罩

> 需求方 2026-12-15 決定:NS-5b ~ NS-10 的程式由 Gemini 實作、Claude 審查;NAS 與主機的實際操作由需求方與 Claude 做,**Gemini 不操作**。這是第一批,範圍很小,**只動 `backend/src/nas-receiver/` 與它的測試**。
> 依賴:NS-5(!327)、NS-2(!329)已合併。**必須在正式區打開轉送(NS-12)之前完成**。

---

## 提示詞

你要在 NetOps repo(`D:\檔案分享\程式碼\GigaNexusAI\NetOps`,本機原目錄,不開 worktree)做 **NS-5b**:讓接收容器 `netops-nas-receiver` 在**寫入 Redis 與轉送測試區之前**,把 DSM 登入成功訊息裡的權杖遮掉。由你實作,Claude 審查。

### 背景(為什麼)
DSM 網頁登入成功(`APP-NAME=Connection`、`event_id="0x0014"`)的 SD 參數 **`arg_5` 是登入權杖**(`docs/NAS-SYSLOG-PARSING.md` §2)。現況接收端把 `raw` 原樣寫進 Redis(保留 2 天),正式區又會把 `raw` 原文轉送測試區。權杖不遮,管理員的有效登入權杖會進正式區 Redis、測試區 Redis,並隨後續批次進 ClickHouse / Parquet。
**注意**:`event_id="0x0004"`(SMB 存取)的 `arg_5` 是 `CIFS`,不是權杖,**不可無條件遮掉所有 `arg_5`**。

### 分支與開工條件
- **相依**:NS-5(!327)與 NS-2(!329)已合併 `develop`。還沒合併就停下回報,不要自己從別的分支開工。
- 開工前 `git status` 要乾淨,不乾淨就停下回報。`git fetch origin`,再 `git switch develop && git pull --ff-only`,從**最新的 `develop`** 開 `feature/nas-mask-token`。
- 建 MR 時**勾選 Squash commits**(用 GitLab API 建 MR 時帶 `squash: true`),避免中間 commit 進 `develop` 歷史。

### 先讀
1. `AGENT.md`(全部;特別是「AI 分工」、§6、§7.2、§7.5)
2. `docs/NAS-SYSLOG-PARSING.md` §1(格式與跳脫規則)、**§2(機密與敏感欄位處理)**
3. `docs/NAS-SYSLOG-PLAN.md` §2.4、§3.2、§3.3、§7(第 3–5 項)、§10「NQ19」
4. `backend/src/nas-receiver/{server,syslog,framer,mirror,config}.ts`、`backend/test/unit/nas-receiver.test.ts`(先用 `codegraph explore "<問題>"`)
5. 格式範本:`docs/archive/GEMINI-PROMPT-NS5.md`、`docs/archive/GEMINI-PROMPT-NS2.md`

### 需求方決定(照做,不要重新討論)
- **NQ16**(需求方 2026-12-15):「NS-5b 到 NS-10 一次寫完」(提示詞)。意思是提示詞一次備齊、你依序做完;**每批各自一個 MR,上一批合併 `develop` 後才開下一批**,不合併成一個 MR。
- **NQ19**(需求方 2026-12-15):接收端在**寫 Redis 與轉送之前**,遮掉 DSM 登入成功(`event_id` 為 `0x0014`)的 `arg_5`。**必須在正式區打開轉送前完成。**
- **NQ18**(需求方同意,!329):分流只依 `APP-NAME`,`WinFileService` 進 `files`,其餘進 `events`。本批不動分流。
- **NQ2 / NQ3 ②**(既有):TCP + TLS;正式區接收端轉送測試區(比照 D52)。轉送出去的必須是**已遮罩**的內容。

### 範圍(這次做)
1. **遮罩函式**(獨立純函式,例如 `maskNasRaw(raw: string): string`,放 `backend/src/nas-receiver/` 內):
   - 只改 `[synolog@6574 …]` 這一段 SD 裡、`event_id="0x0014"` 同一段的 `arg_5` 的**值**,換成固定字串 `<redacted>`;**訊息其他部分(含 `arg_5=` 鍵本身、其他參數、`[meta sequenceId]`、MSG)一個位元組都不改**。
   - 其他 `event_id`(含 `0x0004`、`0x0015`)、`System`、`WinFileService`、沒有 `arg_5` 的訊息、BSD(RFC 3164)格式:**原樣不動**(回傳同一字串)。
   - 值內的跳脫(`\"`、`\\`、`\]`)要正確處理:`arg_5="…"` 的結尾是**未被跳脫的 `"`**;權杖內含 `\"` 或 `\]` 時不可提前結束而留下殘餘。只看 `[synolog@…]` 這一段,不要被 MSG 或 `[meta …]` 內的相同字樣影響(攻擊者可控 `event`、`username` 等欄位,可能偽造 `arg_5="` 字樣)。
   - **fail-closed**:`event_id="0x0014"` 且找得到 `arg_5="`,但值沒有正常結尾(被截斷、格式壞掉)時,從 `arg_5="` 後面起**整段改成 `<redacted>`**(寧可多遮,不可漏)。
   - 實作用**線性掃描**(狀態機或 `indexOf` 配合手動跳脫處理),不用會回溯的正則;時間複雜度 O(n),n ≤ 單筆上限 8 KB。
2. **接入點**:在 `server.ts` 切出單筆訊息之後、**寫 Redis 之前**呼叫一次;`mirror.enqueue` 與 Redis 寫入用的是**同一份已遮罩內容**。確認單筆上限(8 KB)截斷若發生在遮罩之前,截斷點落在 `arg_5` 值中間時仍遮得掉(見 fail-closed);順序以「先遮罩再截斷」為佳,實作時以現有流程為準並在測試證明。
3. **日誌與計數**:容器日誌**不印訊息內容**(含遮罩前後);若現有狀態 Hash 已有計數欄位的機制,可加「遮罩筆數」計數,沒有就不要為此新增 Redis 鍵。
4. 把 `docs/NAS-SYSLOG-PARSING.md` §2 提到「NS-5b 另開」的地方**不要改**(功能 MR 不改規劃文件;要更新的寫在回報)。

**不做**:解析、ClickHouse、ingest、API、前端、Compose / `.env*` / CI 設定、分流調整、遮罩其他 `event_id`(見下方「回報要問」)。

### 測試(`backend/test/unit/`,補在 `nas-receiver.test.ts` 或新檔;樣本一律用假值,權杖用明顯假的字串)
- **遮罩前後**:`0x0014` 訊息遮罩後只有 `arg_5` 的值變成 `<redacted>`,其餘位元組完全相同(逐字比對);輸出不含假權杖。
- **其他不動**:`0x0004`(`arg_5="CIFS"`)、`0x0015`、`System`、`WinFileService`、BSD 格式、沒有 `arg_5` 的 `0x0014` → 輸出與輸入**完全相同**。
- **跳脫字元**:假權杖內含 `\"`、`\\`、`\]`,遮罩後不殘留權杖任何片段;`event` 欄位內含偽造的 `arg_5="…"` 字樣(在 `arg_5` 之前或之後)時,真正的 `arg_5` 仍被遮、偽造字樣不被當成目標也不破壞訊息。
- **截斷 / 壞格式**:`arg_5` 值沒有結尾引號、訊息在權杖中間被截斷 → 從 `arg_5="` 起整段遮掉(fail-closed)。
- **惡意輸入耗時**:8 KB 的 `\\\\…`、大量重複 `arg_5="`、大量 `\"`、巢狀 `[`/`]`,單次遮罩耗時有上限(例如 < 50 ms,用多次取最大值、門檻不要太貼近),且 n 加倍時耗時大約加倍而非平方成長。
- **整合到接收流程**:送一筆含假權杖的 `0x0014` 訊息進接收端(用既有的假 Redis / 假 mirror 測試工具),確認**寫入 Redis 的內容**與**轉送佇列的內容**都不含假權杖,且 `0x0004` 訊息原樣進入。
- `npm run typecheck`、`npm run build`、`npm test`;`test:int`(真 Redis,一次性本機容器)有改到寫入流程才需要跑,沒跑就寫「沒有跑」與原因。
- 測試報告 `docs/test-reports/YYYY-MM-DD-ns-5b.md`(格式見 `AGENT.md`「AI 分工」)。

### 規則(違反就退回)
- 不推 `develop` / `main`、不 force push;**只開 MR(→ `develop`),不合併**;分支只推 `origin`。遇到衝突停下,依 `../AGENT.md` §9.3 列出影響。
- **建 MR 時勾選 Squash commits**(API 帶 `squash: true`)。
- **測試失敗不得刪除、放寬、跳過或調整門檻**;修正程式本身的錯誤可以。無法修正時寫進測試報告,說明原因與建議。
- **樣本與任何真實資料(帳號、IP、主機名稱、路徑、權杖)都不可進 repo**(程式、測試、文件、MR 描述、commit 訊息都一樣);測試資料用假值另外寫。
- **不寫入測試區 / 正式區**、不連 NAS、不登入主機、不改主機防火牆;不在對話或檔案放任何密碼、金鑰、Token,不開啟 `.env`。需要在主機或 DSM 上做的事,寫成步驟交給需求方與 Claude。
- 不改 `pa-collector/`;不重啟、不重建 `netops-pa`、`netops-ad-receiver`。
- 只改本次需要的檔案;新增套件前先問。
- **敏感變更**(本批只動接收端程式,預期沒有;若你動了 Compose、`.env*`、CI 設定就是違反範圍)合併前**需要 Claude 審查紀錄**;MR 描述列出這些檔案並寫「審查者:Claude」。
- **功能 MR 不改 `docs/HANDOFF.md`、`docs/API.md`、`docs/PROJECT-MAP.md`、`docs/IMPL-PLAN.md`**,需要更新的內容列在回報裡。修正紀錄照 `AGENT.md` §11 寫在 `docs/DevelopmentProcess/BackendCorrection.md`(新紀錄加在最上方)。
- **遇到要需求方決定的事就停下來問**;規劃書寫不清楚或和現有程式、樣本衝突時也一樣。

### 回報
1. MR 編號、分支、commit(MR 描述寫明已勾 Squash)
2. 做了什麼、對應規劃書哪一節
3. 遮罩的實作方式(線性掃描的說明)、單次耗時實測數字
4. **回報要問**:① 其他 `event_id`(例如 SSH 登入成功,目前沒有樣本)的參數可能也含權杖,要不要改成「允許清單」做法(只有 `0x0004` 保留 `arg_5`,其餘遮罩)?本批照決定只遮 `0x0014`,**由需求方決定**。② 測試區 Redis 裡在 NS-5b 之前收進的 `0x0014` 原文(2 天保留期內)含權杖,**不要自己清**,列出事實,是否提前清除由需求方決定
5. 測試指令與結果(通過 / 失敗 / 略過)、測試報告路徑;`test:int` 沒跑到要寫「沒有跑」與原因
6. 敏感變更清單(請 Claude 審查)
7. 要補進 `HANDOFF` / `API.md` / `PROJECT-MAP` / `IMPL-PLAN` 的內容(你沒改的)
8. 與規劃書不同的地方與理由、需要需求方決定的事
