# 給 Gemini:NS-2 NAS Syslog 解析對照表、容量重算與接收端分流修正

> 需求方 2026-12-15 決定:NS-2、NS-5 ~ NS-10 由 Gemini 實作、Claude 審查;NAS 與主機的實際操作由需求方與 Claude 做,**Gemini 不操作**。
> 依賴:NS-5(!327)已合併;NS-6 測試區已接通,取得 12 筆遮罩樣本(類別 4 沒有)。

---

## 提示詞

你要在 NetOps repo(`D:\檔案分享\程式碼\GigaNexusAI\NetOps`,本機原目錄,不開 worktree)做 **NS-2**:依實收的群暉 NAS Syslog 樣本寫解析對照表、重算容量,並修正接收端的分流。由你實作,Claude 審查。

### 先讀
1. `AGENT.md`(全部;特別是「AI 分工」、§6、§7.2、§7.5)
2. `docs/NAS-SYSLOG-PLAN.md`:§1.2、§2.1、§2.4、§3.2、**§3.4**、§4、**§5**、§8(NS-2、NS-7)、§9、§11(R1、R4、R11、R12)
3. 樣本 `D:\檔案分享\程式碼\nas-samples\masked-samples.txt`(**在 repo 外,唯讀;不可複製進 repo**)
4. `backend/src/nas-receiver/syslog.ts`、`backend/test/unit/nas-receiver.test.ts`(先用 `codegraph explore "<問題>"`)

### 分支
- `git fetch origin`,從**最新的 `origin/develop`** 開 `feature/nas-parsing`。開工前 `git status` 要乾淨,不乾淨就停下回報。
- 確認 `docs/NAS-SYSLOG-PLAN.md` 已含 2026-12-15 的實測結果(§2.4「syslog 原文格式」);沒有就停下回報。

### 範圍(這次做)

**1. 解析對照表 `docs/NAS-SYSLOG-PARSING.md`**(新檔,NS-7 照它實作)
- 共通格式:PRI、時間、`HOSTNAME`、`APP-NAME`、兩段 STRUCTURED-DATA(`[synolog@6574 …]`、`[meta sequenceId]`)、跳脫規則(值裡的 `]`、`\`)、MSG 開頭的 BOM。
- 樣本裡的每一種訊息(`Connection` 各 `event_id`、`System`、`WinFileService` 各 `event`)對應 `category` / `action` / `protocol` / `result` 與 §4.2 各欄位;每個欄位寫明取自哪個 SD 參數或 MSG 哪一段。§4.2 的 DDL 草稿與實際格式對不上時列出差異與建議。
- AD 帳號與本機帳號的正規化規則;檔案日誌改名的 `fname`(`舊 -> 新`)怎麼拆 `path` / `path_to` / `ext` / `ext_to`(檔名本身含 ` -> ` 的情況要寫怎麼處理);`fsize` 是帶單位的字串或 `NA`。
- **機密**:DSM 登入成功的 `arg_5` 是權杖,**解析時必須丟棄**,也不可留在 `message` 欄或任何輸出。`raw` 會原樣進 Redis(2 天),NS-7 寫 ClickHouse / Parquet 前要遮掉;把這一點寫進對照表給 NS-7。
- **四大類需求事件對照**:§1.2 與 §5.1–§5.4 的每一條規則(NA-1 ~ NA-8、NF-1 ~ NF-7、NC-1 ~ NC-8、NB-1 ~ NB-7)逐項標「**有 / 沒有 / 部分**」。「有」與「部分」附遮罩樣本;「沒有」要分清楚「DSM 不記錄(已實測)」和「這次沒取得樣本(未實測)」。
- 文件裡的樣本**用假值照實收格式重寫**,不貼樣本檔原行,不放任何真實帳號、IP、主機名稱、路徑。`GSMC-NAS` 與測試帳號 `nas-test01`、共用資料夾 `netops-test` 可保留。
- 兩件只在對照表標出、**不要自己決定**:
  - DSM 不記錄 SMB 登入失敗(本機帳號實測,AD 帳號未測),NA-1 ~ NA-3 的 SMB 部分目前沒有資料來源;候選替代是 AD 4625 / 4771 或 DSM 自動封鎖事件,待需求方決定。
  - NAS 訊息時間比主機 2 收到時間快約 32 秒(NAS 的 NTP 是 `gsmc-dc3`,哪台不準未查);關聯分析前要先查清楚。

**2. 重算 `docs/NAS-SYSLOG-PLAN.md` §3.4**
- 依測試區現況實際量:`netops:nas:log:events` 約 **4,000 筆 / 2 天**、`netops:nas:log:files` 約 **1,300 筆 / 2 小時**。這兩個數字是目前分流下的量,時段與取樣限制要寫明。
- 原始訊息長度由樣本量;估 Redis 記憶體、ClickHouse 30 / 90 天用量。
- SMB 傳輸日誌**加開 Write / Create / Move 後的量另外估**,明確標示是假設,不和實測數字混在一起。
- 同步修正本文件中因樣本而可以移除的〔待實測〕標記;其他保留。

**3. 修正接收端分流** `backend/src/nas-receiver/syslog.ts`
- 依 `APP-NAME` 與 SD 的 `synotype` 分流:`WinFileService` 進 `files`;`Connection`、`System` 與認不出來的進 `events`。
- 現況:`winfileservice` 已在 `FILE_TRANSFER_APPS`,但同時還有 NS-5 在沒有樣本時寫的猜測(其他 APP-NAME、`hasFileTransferFeature()` 的訊息內容比對)。後者可能把內容提到檔案傳輸的 `System` / `Connection` 訊息分到只留 2 小時的 `files`。有 `APP-NAME` 且為 `Connection` / `System` 時一律進 `events`;要保留哪些猜測(例如尚未取得樣本的 FTP / WebDAV / File Station、BSD 格式)**先列出建議問需求方**。
- 只改分流,**不做完整解析**;維持只掃有限長度、無回溯,不可引入 ReDoS。
- 補單元測試:三種 `APP-NAME`、`synotype`、SD 值含跳脫的 `]` 與 `\`、BOM、內文含 "file transfer" 的 `System` 訊息仍進 `events`。**測試樣本用假值另外寫**。
- 因分流規則改變而需要改動的既有測試,在 MR 描述逐條列出原本斷言、新斷言與理由;不可默默刪除或放寬。
- 移除或更新對應的 `TODO(NS-2)` 註解。

**不做**:完整解析器、ClickHouse、ingest、API、前端、部署檔、`gateway-rbac.yaml`。

### 測試
- `npm run typecheck`、`npm run build`、`npm test`。
- `test:int` 有改到相關行為才需要跑(真 Redis,一次性本機容器);沒有跑就寫「沒有跑」與原因,不可寫成通過。
- 測試失敗不得刪除、放寬、跳過或調整門檻。
- 測試報告 `docs/test-reports/YYYY-MM-DD-ns-2.md`(格式見 `AGENT.md`「AI 分工」)。

### 規則(違反就退回)
- 不推 `develop` / `main`、不 force push;**只開 MR(→ `develop`),不合併**;分支只推 `origin`。遇到衝突停下,依 `../AGENT.md` §9.3 列出影響。
- **樣本與任何真實資料都不可進 repo**(文件、測試、MR 描述、commit 訊息都一樣)。
- **不寫入測試區**、不連 NAS、不登入主機、不改主機防火牆;不在對話或檔案放任何密碼、金鑰、Token,不開啟 `.env`。
- 不改 `pa-collector/`;不重啟、不重建 `netops-pa`、`netops-ad-receiver`。
- 只改本次需要的檔案;新增套件前先問。
- **功能 MR 不改 `docs/HANDOFF.md`、`docs/API.md`、`docs/PROJECT-MAP.md`、`docs/IMPL-PLAN.md`**,需要更新的內容列在回報裡。修正紀錄照 `AGENT.md` §11 寫在 `docs/DevelopmentProcess/BackendCorrection.md`。
- **遇到要需求方決定的事就停下來問**;規劃書寫不清楚或和現有程式、樣本衝突時也一樣。

### 回報
1. MR 編號、分支、commit
2. 做了什麼、對應規劃書哪一節
3. 四大類對照結果摘要(有 / 沒有 / 部分各幾項)與容量重算結果
4. 測試指令與結果(通過 / 失敗 / 略過)、測試報告路徑
5. 改動的既有測試(若有)
6. 要補進 HANDOFF / API.md / PROJECT-MAP / IMPL-PLAN 的內容(你沒改的)
7. 與規劃書不同的地方與理由、需要需求方決定的事
