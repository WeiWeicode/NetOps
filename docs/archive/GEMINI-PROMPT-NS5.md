# 給 Gemini:NS-5 NAS Syslog 接收容器 + NS-6 RUNBOOK

> 需求方 2026-12-15 決定:「3~9 程式碼給gemin做 你審」「如果要操作nas 你跟我一起做」→ NAS 監控的程式由 Gemini 實作、Claude 審查;NAS 與主機的實際操作由需求方與 Claude 做,**Gemini 不操作**。這是第一批,只做 NS-5 接收容器與 NS-6 的 `deploy/RUNBOOK-nas.md`;其他批次之後另給提示詞。
> **依賴 NS-4**:埠號 51296 要先在 Gateway `BACKEND-GUIDE` §3.3 登記(Gateway 另開 MR,不是你的工作)。可以先開發與開 MR,**合併順序:Gateway 登記 → 本 MR**,寫在 MR 描述。

---

## 提示詞

你要在 NetOps repo(`D:\檔案分享\程式碼\GigaNexusAI\NetOps`,本機原目錄,不開 worktree)實作群暉 NAS 的 Syslog 接收容器 **`netops-nas-receiver`**,並撰寫上架手冊。由你實作,Claude 審查。

### 先讀
1. `AGENT.md`(全部;特別是「AI 分工」、§6、§7.2、§7.5)
2. `docs/NAS-SYSLOG-PLAN.md`(本次依據):§2.0、§2.1、**§3**(架構、§3.3 埠號與來源限制、§3.4 容量)、**§4.1**(Redis 鍵)、§4.3、**§7**(第 3–6 項)、**§8**(NS-5、NS-6、NS-12)、§10、§11(R3、R5、R7)
3. `docs/ARCHITECTURE.md` D49、D52、**D53**
4. 現有範本(先用 `codegraph explore "<問題>"`):
   - 接收容器:`backend/src/ad-receiver/{main,app,config,mirror,tokens}.ts`、`backend/src/infra/redis/ad-receiver.ts`
   - 部署:`deploy/docker-compose.yml`(`netops-ad-receiver`、`ad-ingress`、`secrets`)、`.gitlab-ci.yml`(`netops-ad-receiver` 與 `NETOPS_AD_RECEIVER` 的寫法、`check:ingest-int` 的 `changes` 路徑)、`deploy/{test.env.example,netops-prod.env.example}`
   - 機密腳本與手冊:`deploy/host2-set-ad-secrets.sh`、`deploy/host3-pa-pki.sh`(TLS 憑證)、`deploy/ci-smartit-secret.sh`、`deploy/RUNBOOK-ad.md`(§2、§3、§11)

### 分支
- `git fetch origin`,從**最新的 `origin/develop`** 開 `feature/nas-receiver`。開工前 `git status` 要乾淨,不乾淨就停下回報。
- 開工時確認 D53 已在 `origin/develop`(NS-3 的 MR 已合併);還沒合併就停下回報。

### 需求方決定(照做,不要重新討論)

- **NQ2 傳輸協定**:「① TCP + TLS(DSM 支援雙向 TLS 就用)」。DSM 畫面沒看到用戶端憑證選項,視為不支援〔待實測〕;雙向 TLS 做成可設定、預設關。不做 UDP。
- **NQ3 ②**:DSM 7.3.2 只能送一個目的地 →「正式區接收端轉送測試區(比照 D52)」。
- **NQ11**:「① 51296」。
- **主機名稱白名單(§3.3)**:接收端以 Syslog `HOSTNAME` 欄位對照設定 `NAS_ALLOWED_HOSTS`,不在名單的整筆丟棄並計數。容器內**不做來源 IP 白名單**(portproxy 會遺失來源 IP),來源限制寫在主機 Windows 防火牆。
- **上限(§7.5)**:單筆訊息上限(8 KB,超過截斷並計數)、同時連線數上限、每秒筆數上限(超過丟棄並計數)、TLS 握手逾時;容器日誌**不印訊息內容**,只印計數。
- **NQ4 / §4.1 保留**:檔案傳輸日誌寫 `netops:nas:log:files`,保留 **2 小時**;其他寫 `netops:nas:log:events`,保留 **2 天**(`MINID ~`)。
- **§3.1 / §3.2**:接收端只做切訊息、驗主機名稱、量大小、分流、寫 Redis,**不做完整解析**;Stream 欄位 `host`、`receivedAt`、`raw`。
- **暫時不做**:SMB 傳輸日誌加開 Write / Create / Move / Permission change(要離峰重啟 SMB)。不影響本批。

### 範圍(這次做)

1. **接收程式** `backend/src/nas-receiver/`(與 `netops-api` 同映像、不同進入點 `node dist/src/nas-receiver/main.js`):
   - TCP / TLS 伺服器(Node `net` / `tls`),埠 51296;TLS 憑證與私鑰只從 `*_FILE` 讀。缺必要設定時啟動失敗,不加預設值繞過;`GW_ENV=prod` / `test` 不允許明文。
   - 切訊息:octet-counting 與換行分隔都要支援;RFC 5424 與 RFC 3164 都要能取出 `HOSTNAME`。要處理跨封包分段、一包多筆、超長訊息(截斷後要能繼續對齊下一筆,不可讓緩衝無限成長)、錯誤的長度前綴。
   - 上限做成環境變數:單筆 8 KB、同時連線 16、每秒 1,000 筆、握手逾時 10 秒。8 KB 是規劃書的值,其餘是建議值,由 Claude 審查時確認。另設閒置連線的處理,避免連線名額被占住。
   - 分流寫成獨立純函式。**NAS 的 syslog 原文格式還沒有樣本〔待實測〕**(NS-6 接通後才擷取得到),不要假設欄位已確定:依 RFC 與規劃書 §2.4 的畫面欄位判斷,認不出來的一律進 `events`;`events` 另加 `MAXLEN ~` 上限保護記憶體。程式註解標明 NS-2 要回來修。
   - 狀態 `netops:nas:status:{host}`(最後收到時間、累計筆數、丟棄數、連線數)、`netops:nas:hosts`。**不在白名單的主機名稱不可用來組鍵**(攻擊者可控),丟棄數記在固定的一個鍵。
   - Redis 只經 `backend/src/infra/redis/` 新增的具名函式,鍵只在那裡組。Redis 寫不進去時要有上限的行為(暫停讀取或丟棄並計數),不可無限堆在記憶體。
   - `healthz`:容器健康檢查用,不要對外多開埠。
2. **轉送測試區**(NQ3 ②,比照 `ad-receiver/mirror.ts` 與 D52):
   - 寫 Redis 成功後放進背景有上限佇列(筆數與總位元組上限,滿則丟棄並計數)、逾時 5 秒、最多重試 1 次;測試區停機或緩慢不影響正式區接收。
   - 走 TLS 並驗證測試區憑證;轉送原始訊息不改 `HOSTNAME`。
   - 開關預設關;**僅 `GW_ENV=prod` 可開**,禁止指向自己;測試區不可再轉送。
   - 測試區接收端同時收 NAS(上架前驗證)與主機 3(轉送);來源由主機 2 防火牆限制。
3. **部署**(敏感變更):
   - Compose 服務 `netops-nas-receiver`:只綁 `127.0.0.1:51296`、獨立 ingress 網路 + `netops-internal`、`read_only`、`cap_drop: [ALL]`、`no-new-privileges`、記憶體上限,比照 `netops-ad-receiver`。
   - 開關 `NETOPS_NAS_RECEIVER=0|1`,**測試區與正式區都預設 0**;CI 以 `up -d --no-deps --wait --force-recreate netops-nas-receiver` 只啟動它。
   - **合併後、機密還沒建立前,既有服務的部署不可失敗**:Compose 缺 secret 檔會讓整個指令失敗,請比照 `ci-smartit-secret.sh` 或 `ad-mirror` 目錄掛載處理。
   - `.env*` 範本補變數;`.gitlab-ci.yml` 的 `check:ingest-int` `changes` 加 `backend/src/nas-receiver/**/*`。
   - 機密腳本(主機 2 / 3):產生或匯入 TLS CA 與伺服器憑證(SAN 含主機 IP),私鑰不印在畫面、uid 1000 可讀、400;需要輸入的值一律隱藏輸入;CA 憑證(公開部分)給出匯出位置,讓 DSM 匯入。
4. **NS-6 手冊** `deploy/RUNBOOK-nas.md`(需求方與 Claude 照著做,每步寫指令、預期結果、失敗時怎麼辦):
   - 主機 2:先看 WSL 記憶體(R7)、建憑證、`netops.env` 開關、Windows 防火牆**只放行 NAS IP `10.10.130.31`**(先查沒有其他放行 51296 的規則)、`netsh portproxy` 51296 → WSL `127.0.0.1:51296`。
   - DSM(7.3.2)傳送日誌:指向測試區 `10.10.130.124:51296`、TCP、TLS、匯入 CA、IETF;畫面上沒有的選項照實記錄。
   - 驗證:狀態鍵有計數、丟棄數 0、非 NAS 電腦連不到;部署前後 `netops-pa`、`netops-ad-receiver` 的 `StartedAt` 不變。
   - 觸發四大類測試事件(只用測試帳號與測試共用資料夾);擷取遮罩後的原始樣本給 NS-2,**存在 repo 外、不進版控**(遮罩規則見規劃書 §9 第 4 項)。
   - 主機 3 與轉送的章節(NS-12 用):防火牆、portproxy、開轉送、主機 2 防火牆加放行主機 3 IP、DSM 改指正式區 `10.10.130.122`。
   - 回滾:停用容器、移除 portproxy 與防火牆規則、DSM 停止傳送。

**不做**:解析、ClickHouse、ingest、API、前端、`gateway-rbac.yaml`(NS-7 以後)。

### 測試
- 單元(`backend/test/unit/`):兩種格式、兩種分框、分段 / 黏包、超長、非白名單主機、速率與連線上限、TLS(含沒有用 TLS 的連線被拒)、分流、轉送(佇列滿、逾時、非 prod 拒絕啟用、指向自己)、設定缺漏啟動失敗、日誌不含訊息內容。
- `test:int`(`backend/test/integration/`,**真 Redis**,用一次性的本機容器):寫入兩條 Stream、保留期修剪、狀態鍵。沒有跑到就寫「沒有跑」與原因,不可寫成通過。
- `npm run typecheck`、`npm run build`、`npm test`。
- 測試失敗不得刪除、放寬、跳過或調整門檻。
- 測試報告 `docs/test-reports/YYYY-MM-DD-ns-5.md`(格式見 `AGENT.md`「AI 分工」:環境、結果數量、失敗項目、可能問題、建議)。

### 規則(違反就退回)
- 不推 `develop` / `main`、不 force push;**只開 MR(→ `develop`),不合併**;分支只推 `origin`。遇到衝突停下,依 `../AGENT.md` §9.3 列出影響。
- **不寫入測試區**、不連 NAS、不登入主機、不改主機防火牆;不在對話或檔案放任何密碼、金鑰、Token,不開啟 `.env`。
- **不重啟、不重建 `netops-pa`、`netops-ad-receiver`**;不改 `pa-collector/`。
- 只改本次需要的檔案;新增套件前先問(Node 內建 `net` / `tls` 應該就夠)。
- **敏感變更**(Compose、`.env*` 範本、機密腳本、`.gitlab-ci.yml`)合併前**需要 Claude 審查紀錄**;MR 描述列出這些檔案並寫「審查者:Claude」。
- **功能 MR 不改 `docs/HANDOFF.md`、`docs/API.md`、`docs/PROJECT-MAP.md`、`docs/IMPL-PLAN.md`**,需要更新的內容列在回報裡。修正紀錄照 `AGENT.md` §11 寫在 `docs/DevelopmentProcess/BackendCorrection.md`。
- 規劃書寫不清楚或和現有程式衝突時,先問需求方,不要自己決定。

### 回報
1. MR 編號、分支、commit、合併順序(依賴 NS-4)
2. 做了什麼、對應規劃書哪一節
3. 測試指令與結果(通過 / 失敗 / 略過)、測試報告路徑
4. 敏感變更清單(請 Claude 審查)
5. 新增的環境變數、secret、Redis 鍵、埠號,與上線前需求方要做的事
6. 要補進 HANDOFF / API.md / PROJECT-MAP / IMPL-PLAN 的內容(你沒改的)
7. 與規劃書不同的地方與理由、需要需求方決定的事
