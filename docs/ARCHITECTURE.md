# NetOps 架構與決策

> 目標架構與設計決策。工作項目見 [IMPL-PLAN.md](IMPL-PLAN.md),目錄見 [PROJECT-MAP.md](PROJECT-MAP.md),現況、過渡期與未來目標的流程見 [FLOW-ARCHITECTURE.md](FLOW-ARCHITECTURE.md)。與 Gateway `docs/` 不一致時以 Gateway 為準,先指出差異。
> **狀態:D1 已上測試區;2026-11-04 重新規劃 PA 即時監控與 AI 搬移(D19–D24,細節見 [PA-LIVE-PLAN.md](archive/PA-LIVE-PLAN.md));2026-11-10 核准 ClickHouse 高吞吐架構(D27–D33,§3.1,見 [PA-LOG-CLICKHOUSE-GUIDE.md](PA-LOG-CLICKHOUSE-GUIDE.md));2026-11-11 規劃熱力圖、儀表板與偵測規則引擎(D34–D41,§3.2,見 [VIZ-RULES-DESIGN.md](archive/VIZ-RULES-DESIGN.md);待決事項已決定,網段清單待提供)**(API 介面見 [API.md](API.md),行為規格見 `docs/Gherkin/`);舊版程式未改動,現況見 [README.md](../README.md)。

---

## 1. 現況與目標

| 項目 | 舊版(IIS) | 目標 |
| --- | --- | --- |
| 部署 | IIS + iisnode,單一服務同時提供前端與 API | Nginx 託管 SPA;後端容器經 BFF 轉送 |
| 路徑 | `/NetOps/`、`/NetOps/api/*` | `/netops/`、`/api/netops/*` |
| 後端 | Express 5 + JavaScript,39 支 API | Fastify 5 + TypeScript 介面層;核心 JS 先沿用 |
| 登入 | AD + 自簽 JWT(localStorage)、入口網同步碼 | BFF 單一入口,`X-Internal-Token` |
| 權限 | `.env` 工號 / 部門清單 | Gateway RBAC,GigaItApp 設定 |
| 資料庫 | 只為登入與跳轉查 `LOS`、`GscSystem`、`PortalSolar` | **不寫入關聯式資料庫**(D20);PA TRAFFIC 與威脅類 log 寫 NetOps 自有的 ClickHouse(D27,2026-11-10 核准) |
| 資料 | `uploads/` 下 JSON、TSV.GZ、Markdown | 歷史:同格式,放 `/srv/giga-netops/{env}`,只經 `infra/store` 存取;即時:Redis(D19) |
| AI | 直連 vLLM、Qdrant | 搬進 `netops-api`,直接呼叫 AI 主機(D23) |

---

## 2. 目標架構

```mermaid
flowchart LR
    B["瀏覽器"] -->|"HTTPS :443"| N["Nginx"]
    N -->|"/netops/"| S["SPA<br/>/srv/www/netops/current"]
    N -->|"/api/*"| F["BFF<br/>登入 / RBAC / 路由"]
    F -->|"X-Internal-Token<br/>/api/netops/* → /v1/*"| A["netops-api :51292"]
    A --> FTP["FTP 10.10.130.66<br/>PA / AD log(唯讀)"]
    A --> D[("/srv/giga-netops/{env}<br/>摘要 / 統計 / 知識庫")]
    A -.->|"規劃(D19)"| R[("netops-redis<br/>即時快照 / 2 天 log")]
    P["netops-pa(Python)<br/>規劃(D19)"] -.->|"寫入"| R
    P -.->|"SDK 輪詢(唯讀)"| PA
    PA -.->|"HTTP Log Forwarding"| P
    A -.->|"規劃(D23)"| AI["AI 主機 10.10.130.46<br/>:8080 / :8081"]
    A --> O["giga-observe"]
    DC["GSMC-DC1 排程"] -->|"AD 事件 CSV"| FTP
    PA["PA-560"] -->|"log CSV"| FTP
```

- 使用者永遠不直接連 `netops-api`;防火牆只允許 Gateway 容器網路連入。
- `netops-api` 內的背景工作:PA / AD 同步與分析。
- 虛線是 2026-11-04 規劃、尚未實作的部分(PA-LIVE-PLAN)。實作前 AI 仍留在舊版 IIS。

---

## 3. 決策

| # | 決策 | 理由 |
| --- | --- | --- |
| D1 | 系統代碼 `netops`、子路徑 `/netops/`、服務 `netops-api`、port 51292(Gateway BACKEND-GUIDE §3.3) | 子路徑規定小寫;51290 之後為未分配區段,51291 已使用 |
| D2 | 前後端分離,放同一 repo 的 `frontend/`、`backend/` | 比照 GigaItApp;一起發版,部署各自獨立 |
| D3 | 後端用 Fastify 5 + TypeScript | `setupGateway`(監控 + 自動註冊)只支援 Fastify;OpenAPI 可由程式產生;符合 Gateway §10.7.2 |
| D4 | 既有核心 JS(約 4,000 行)以 `allowJs` 沿用,先補測試再搬移 | 解析與研判已驗證,重寫風險高,且不是這次的目標 |
| D5 | 前端 UI 比照員工入口網與 GigaItApp:Vue 3 + TypeScript + `src/ui/` 全域元件,複製入口網框架,**視覺只換主題色**;移除 Element Plus 與 Tailwind(2026-11-02 改定,原為保留舊 UI) | 使用者在系統間切換時操作一致,也共用同一套規範;代價是 F1 要改寫約 3,400 行畫面(細節見 [UI-GUIDE.md](UI-GUIDE.md)) |
| D6 | Log 明細查詢等超過 60 秒的操作改成「送出工作 → 查詢結果」 | 舊版最長 180 秒,超過路由上限;逾時會累積斷路器失敗(BACKEND-GUIDE §5.2) |
| D7 | **改為 S0 串流驗證**(2026-11-04,原 2026-11-02 移到 AI 中控台):AI 問答 / 分析與即時監控都用 SSE + heartbeat,一起驗證;失敗改輪詢 | BFF 會串流轉送,但 undici 與 Nginx 都有 60 秒閒置逾時,Nginx 預設緩衝(PA-LIVE-PLAN §7) |
| D8 | 存檔案,只經 `infra/store` 邊界存取。~~未來改由服務直接寫入資料庫~~(2026-11-04 由 D20 取代) | 保留換儲存時不動 API 與核心的空間 |
| D9 | 單一容器;背景工作在程序內執行 | 目前有記憶體索引與排程狀態;多實例會重複同步 |
| D10 | 外部 IP 自動學習隨 AI 搬進新版(2026-11-04 改,D23;原 2026-11-02 移到 AI 中控台) | 開發時要驗證 HTTPS 與 DNS 對外。主機 3 WSL 已可連外(工作區 AGENT §5 於 2026-11-03 更新;2026-11-02 實測可解析 `dns.google`、`rdap.arin.net` 回 200);其他登記處、DNS 反查與容器內都未驗證 |
| D11 | Veeam 入口先改一般連結,使用者另行登入 | 同步登入要直接寫 `PortalSolar.SyncLoginInfo`,不符合 Gateway §10.4;Veeam 接入平台後再評估 |
| D12 | **`main` 為正式區新版;舊版 IIS 以標籤 `legacy-iis`(`d07847c`)保留**(2026-11-16 改;原為「`main` 在切換前維持舊 IIS 版本,接入程式只進 `develop`」。第一段上架時 `develop` 合併進 `main`,!105) | 舊系統照常運作,有回滾路徑(`git checkout legacy-iis` 重新發佈) |
| D13 | B0 直接做最小骨架並部署到測試區,不做串流驗證(D7) | 部署、上游、路由與 API Key 之後都用得到,先打通可以提早發現問題 |
| D14 | 切換時全部複製舊版資料(摘要、統計、其他 log、AD 事件、知識庫、狀態檔)再核對,不重新分析 | 速度快,也保留 FTP 上已不存在的歷史;知識庫本來就不可重建 |
| D15 | 初始成員上線時由負責人在 GigaItApp 重新指派,不沿用舊版 `.env` 名單 | 順便清理舊名單;舊版「清單空白就開放全部」的情況不會帶過來 |
| D16 | 檔案資料不自動清除;保留期限另外決定(原併入資料庫階段,已取消,D20)。Redis 的 2 天保留見 D21;ClickHouse 以 TTL 自動刪除(D27,不適用本條) | 只有手動刪除;PA TRAFFIC 摘要與統計估計約 26 MB / 天(150 檔),主機 2、3 WSL 磁碟各約 930 GB 可用 |
| D17 | ~~這次不改寫 AI 功能,未來由 AI 中控台提供~~(2026-11-02 決定,**2026-11-04 取消 AI 中控台**,由 D23 取代) | — |
| D18 | 切換後舊版 IIS 留著提供 AI,**直到 A1(AI 搬移)完成**(2026-11-04 改;原為直到 AI 中控台接入);選單放一般連結到舊版,使用者另行登入。知識庫以新版為準,舊版關閉寫入與自動學習;舊版繼續同步 FTP。切換時在 `main` 打標籤保留舊版程式 | 切換不必等 AI 搬完;代價是過渡期 FTP 同步兩份、舊版 AI 參考的知識庫會落後 |
| D19 | **PA 即時監控**(2026-11-04):新增 Python 服務 `netops-pa`(官方 SDK pan-os-python),每 10–15 秒輪詢設備狀態,並接收 PA-560 轉送的 log(HTTP :51293、Syslog :51294);資料寫入 NetOps 自己的 `netops-redis`;新選單「即時監控」 | 與系統、網通開會決定;SDK 只有 Python 版 |
| D20 | **不寫入資料庫**(2026-11-04):即時資料用 Redis,歷史用 FTP 事後查詢(沿用現有同步、摘要與明細查詢);會議圖上的 Mongo / Time-Series 不做。**2026-11-10 由 D27、D29、D33 修改**:PA TRAFFIC 與威脅類 log 寫 NetOps 自有的 ClickHouse;歷史查詢改查 ClickHouse,FTP 降為補漏與對帳;其他資料(摘要、知識庫等)仍不寫資料庫 | 不增加資料庫維運;歷史查詢已有 FTP |
| D21 | **原始 log 存進 Redis**(2026-11-04,使用者決定,取代 AGENT §7.2「原始 log 不存本機」):TRAFFIC 每分鐘統計 1 天、明細 1 小時;其他類型明細與統計 2 天;`maxmemory` 2 GB、開 RDB 不開 AOF。TRAFFIC 用 Syslog 轉送,其他類型用 HTTP。欄位沿用舊版功能已在用的欄位;上線後觀察用量再調整。**2026-11-10 由 D28 修改**:Stream 兼作 ClickHouse 寫入緩衝(保留時間不變,TRAFFIC 明細仍 1 小時);超過保留期間改查 ClickHouse。**由 D28 例外**:轉送欄位加 `seqno`、`sessionid` | 實測 TRAFFIC 每天約 1,000 萬筆(4.6–6.8 GB),2 天明細放不下主機 WSL 記憶體(PA-LIVE-PLAN §5);超過保留期間回 FTP |
| D22 | **第一版只讀**:不寫入防火牆。封鎖 IP(DAG 動態標籤,免 Commit)排在 R2。**2026-11-10 由 D31 修改**:API 角色加 XML API「Log」權限(查 log 仍是唯讀,不寫防火牆)。**2026-11-18 補充(PR-0 結論,規則收集 PR-1)**:需求方在測試區 `netops-pa` 容器執行唯讀腳本實測(PAN-OS 12.1.7-h3),現有 Key(Operational Requests + Log)用 op `show config running xpath …` 就能讀安全規則與物件(security 166 條、address 302、address-group 51、service 59、service-group 3、application-group 1、tag 20)與 `show rule-hit-count`(168 筆,含 2 條預設規則),**不需要 XML API Configuration 權限,D22 的權限結論不變**;收集器 `policies.py` 仍只送白名單 op、不送 `type=config`、不 Commit,不寫防火牆。**注意(資安審查 M1)**:PA 的 Operational Requests 權限無法限制指令,**op Key 實際能讀整份 running config 的任意 xpath(包含管理者密碼雜湊、PSK 等節點)**,Key 的實際能力比 D22 原文大;程式端只靠寫死的 xpath 與指令白名單(完全比對,`op()` 與 `call()` 都檢查)限制。需求方 2026-11-18 決定**規則收集不另開 PA 帳號 / Key**,沿用輪詢的 Key(`PA_POLICY_API_KEY_FILE` 未設時用 `PA_API_KEY_FILE`);正式區不強制專用 Key(M1,需求方 2026-11-23 決定沿用 `pa_api_key`)。需求方預計之後把這個 PA API 帳號降級成只套「傳 Log」角色,降級前逐項確認權限,見 HANDOFF「PA API 帳號降級前要做」。**2026-11-19 補充(威脅特徵碼 TS-0 / TS-1)**:威脅特徵碼收集(`signatures.py`)與抽屜按需單筆查詢(`show threat id <純數字 ID>`)同樣只是 Operational Requests 的唯讀 op(TS-0 實測 `show predefined`、`show threat id`、`show config running` 都可讀,不需 Configuration 權限);只在內容版本變動、手動或無快照時讀全清單,按需查詢經收集器、結果快取 1 天、全系統每 10 秒 1 次、管理平面 CPU > 50% 不送;`netops-api` 不碰 PA;不寫防火牆、不寫關聯式資料庫(D20),版本差異歷史存 `infra/store`(`pa-signature/`,90 份)並納入 NAS 每日備份。兩個收集器(規則、特徵碼)預設關閉(`PA_POLICY_ENABLED`、`PA_SIGNATURE_ENABLED`),API Key 只放在 `netops-pa` 一個容器。 | 寫入防火牆要另定權限、稽核、白名單與解除流程 |
| D23 | **AI 搬進 `netops-api`**(2026-11-04):舊版 AI 分析、問答、翻譯、整理筆記、語意搜尋、向量同步、外部 IP 自動學習都搬;直接呼叫 AI 主機 `10.10.130.46`(`:8080` 模型 `Qwen3.6-35B-A3B-FP8`、`:8081` embedding),`.45` 配置相同作為備用。**翻譯與整理筆記後來決定不搬**(2026-11-09,見 D25) | 取消 AI 中控台,沿用原本專案的 AI 功能;搬完後可停用舊版 IIS |
| D24 | `netops-pa` **不註冊為 Gateway 上游**:瀏覽器與 BFF 只連 `netops-api`,由它讀 Redis | 權限、稽核、監控都維持一個入口 |
| D25 | **A1 的權限、開關與送給模型的資料**(2026-11-06,需求方決定):① AI 只用一個權限 `netops.ai.use`(admin、viewer),不拆 PA / AD;它的實際範圍是 PA + AD + 知識庫的彙整,所以 AI 按鈕一併綁定三個讀取權限。② 向量同步(`VECTOR_SYNC`)與每天 03:00 的外部 IP 自動學習(`IPLEARN_HOUR`)**等舊版 IIS 停用後才開**:測試區一直關,正式區在 A1 上線、舊版停用時切換(步驟見 [AI-FEATURE-INVENTORY.md](archive/AI-FEATURE-INVENTORY.md) §4),預設值維持關閉。③ **AGENT.md §7.4 的例外**:問答送給模型的彙整含最多 15 筆範例紀錄(含來源使用者帳號)與 AD 事件訊息前 400 字,照舊版;模型在公司內部 AI 主機。**AC2(D44)起 ClickHouse 來源仍保留最多 15 筆範例**(每種連線組合一筆、最新的在前,取自原始 TRAFFIC),IP 與姓名不遮罩(AQ2);帳密、Token 不送。④ 哪些 AI 功能不搬由需求方依 [AI-FEATURE-INVENTORY.md](archive/AI-FEATURE-INVENTORY.md) 決定(「功能不用全部搬」)。⑤ **2026-11-09 決定**:翻譯與整理筆記(請 AI 記錄)**不搬**(D23 所列這兩項取消;管理者在知識庫頁自己寫筆記);外部 IP 自動學習照現在做法(直接寫入、標「自動學習」,不加「待確認」),時機依 ②;其餘(分析、問答 PA / AD、語意搜尋、向量同步、服務狀態)照搬 | ① 簡化授權;② 舊版仍同步同一個 Qdrant collection,兩邊同步會互刪;③ 範例紀錄是判斷「卡在哪一段」的依據,且資料不出公司內網;⑤ 整理筆記會讓外部可控文字直接進知識庫,翻譯不是網通判讀必要的功能 |
| D26 | **R1 的安全取捨與測試區收集器開關**(2026-11-09,需求方決定):① 接受 R1-1~R1-4:Syslog 接收端點在設定 mTLS 前只靠 Windows 防火牆限制來源(WSL portproxy 後容器看不到 PA-560 真實 IP);`netops-redis` 不設密碼 / ACL,只靠 Compose 內部網路隔離;容器與機密檔共用 uid 1000;正式區沒有接收端點憑證時接受明文接收(`PA_RECEIVE_PLAINTEXT=1`)。② **viewer 可以匯出 Log 明細**(HANDOFF 待決定 j),維持現狀(匯出設 `x-audit-level: meta`)。③ **測試區收集器手動開關**(需求方原話「在測試區我想要有按鈕可以停用或開啟」;輪詢「手動開關」,不是測完自動關):環境變數 `PA_POLL_ENABLED` / `PA_RECEIVE_ENABLED` 仍是總開關(決定能不能開);畫面按鈕只切換執行中的暫停 / 繼續,狀態存在 Redis `netops:pa:control`(PA-LIVE-PLAN §4),`netops-api` 經 `infra/redis` 的具名函式寫入(這是 `netops-api` 對 Redis 唯一的寫入)。權限 `netops.pa-realtime.write`,按鈕 `netops.pa-live.manage` 只給 `netops-admin`;正式區 API 回 403、`netops-pa` 不讀這個鍵。接收暫停時端點照開、log 丟棄並計數(不關 port)。**2026-11-10 由 D32 修改**:「`netops-api` 對 Redis 唯一的寫入」擴大為開關、儀表板快取、PA 查詢冷卻與工作三類。**2026-11-11 C2 再確認**(資安審查 M3):`netops-ingest` 加入後仍**不加 Redis ACL**,維持 ① | ① 都在公司內網、單一主機,風險已知;② 匯出內容與 viewer 能查詢的相同;③ 測試區輪詢會增加 PA-560 管理平面負擔,需求方要能自己隨時停,不用改主機設定重新部署;接收暫停不關 port,PA-560 端不會累積重送、繼續時立即恢復 |

### 3.1 PA log 高吞吐架構(ClickHouse,**2026-11-10 已核准**)

> 需求方 2026-11-10「全部照建議」:D27–D33 與待決策 CQ1–CQ14 全部照 [PA-LOG-CLICKHOUSE-GUIDE.md](PA-LOG-CLICKHOUSE-GUIDE.md) §12 的建議核准(手冊 §12「決定」欄)。被修改的既有決策(D16、D20、D21、D22、D26)原文保留,加註「由 D2x 修改」。有外部前置條件的項目(CQ2 正式區資源、CQ3、CQ6、CQ9)要先完成才能開工對應階段(IMPL-PLAN C0–C6)。

| # | 決策 | 取代 / 修改 | 理由 | 狀態 |
| --- | --- | --- | --- | --- |
| D27 | **引入 NetOps 自有的 ClickHouse**(`netops-clickhouse`,只在 Compose 內部網路),**範圍限 TRAFFIC 與威脅類**(threat、url、data、wildfire)。保留(CQ12):原始 TRAFFIC 30 天、威脅類 90 天、每小時彙總 13 個月、來源 IP 彙總 90 天。部署(CQ2):**測試區 TTL 2–3 天只驗功能,正式區 30 天**;正式區上線前看實測,記憶體不夠就加大主機 3 WSL 或換主機(手冊 §4.6、§7) | **推翻 D20 的「不寫入資料庫」**(只限這個 ClickHouse;SQL Server、Gateway 資料庫照舊不用);修改 AGENT §7.2「原始 log 不進資料庫」;§4.3 原「資料庫階段」的方向不採用 | FTP 整天掃描太慢;TRAFFIC 實測約 1,000 萬筆 / 天,SQL Server 2012 Standard 不適合;已有 Syslog 即時串流可直接寫入 | 已核准(2026-11-10)(CQ1、CQ2、CQ12);**前置**:正式區資源(主機 3 記憶體 / 磁碟,C6 前確認) |
| D28 | **寫入走 Redis Stream**:新服務 `netops-ingest`(TS,與 `netops-api` 同映像不同進入點,CQ4)以 consumer group 讀現有 `netops:pa:log:{type}`,每 3–5 秒批次寫 ClickHouse,成功才 ACK;不另開 Stream;TRAFFIC Stream 維持 1 小時(CQ13)。**先不過濾雜訊**,查詢時排除,一個月後看雜訊佔比(CQ8)。**轉送格式加 `$seqno`、`$sessionid`**(CQ9,AGENT §7.2「欄位不新增」的例外),供補漏去重 | 修改 D21:Redis Stream 多一個「寫入緩衝」角色(保留時間不變)、轉送欄位加兩個;D9 的單一容器限制只套用 `netops-api` | 接收與寫入解耦,ClickHouse 停機有約 1 小時緩衝;不增加 Redis 記憶體 | 已核准(2026-11-10)(CQ4、CQ8、CQ9、CQ13);**前置**:網通改 Custom Log Format 加 `$seqno`、`$sessionid` 並 Commit(CQ9) |
| D29 | **查詢分工**:總覽、趨勢、Top N、威脅統計、30 天內明細查 ClickHouse(+ Redis 快取 30–60 秒);最近 1 小時與設備狀態仍查 Redis;PA-560 只做 Session Browser、HA / 介面狀態與單一 IP ≤ 15 分鐘、≤ 500 筆的精準 log 查詢 | 修改 D20「歷史用 FTP 事後查詢」 | PA 管理平面不能撈大量歷史;ClickHouse 秒級查詢 | 已核准(2026-11-10)(CQ10) |
| D30 | **冷資料 Parquet 歸檔**:每天凌晨匯出前一天到 NAS `/mnt/nas-docker/giga-netops/{env}/pa-archive/YYYY/`(CQ14),先寫本機暫存再搬、記 SHA-256 與 manifest;> 30 天以 ClickHouse `file()` 唯讀查詢(工作模式)。**歸檔範圍依 CQ3**:先問 FTP 10.10.130.66 本身保留多久,保留夠長就只歸檔每小時彙總,不夠就申請 NAS 空間後歸檔原始 log(Parquet 至少 1 年,CQ12) | 新增;D16「檔案資料不自動清除」不適用於 ClickHouse(TTL 自動刪) | 本機只放熱資料;NAS 瞬斷不影響寫入 | 已核准(2026-11-10)(CQ3、CQ12、CQ14);**待 FTP 保留期限**:CQ3 的分支要等 FTP 10.10.130.66 保留期限的答案,現有 NAS 分享只剩 18 GB。**2026-11-12 C4 實作**:X1 = A 歸檔原始 log;測試區用現有 `docker-folder`(保留 14 天),正式區等 E2;冷明細併入 V-a 時段明細(D35),缺歸檔回 404 |
| D31 | **PA log 精準查詢**:由 `netops-pa`(Python,pan-python `xapi.log`)執行,`netops-api` 只送出工作;全域同時 1 個、每人冷卻 60 秒、全域間隔 10 秒、逾時 60 秒,忙碌回 429;測試區預設關閉。**只給 `netops-admin`**(CQ7:`netops-viewer` 排除 `netops.pa-query.read`) | 修改 D22:API Key 角色要加 XML API「Log」權限(仍唯讀,不寫防火牆) | 保護 PA-560 管理平面;API Key 只放在一個容器 | 已核准(2026-11-10)(CQ5、CQ6、CQ7);**前置**:網通在 API 角色加 XML API「Log」權限並先在離峰試查(CQ6) |
| D32 | **`netops-api` 寫 Redis 的範圍**擴大為:測試區開關(既有)、儀表板快取 `netops:cache:*`、PA 查詢冷卻與工作 `netops:paq:*`;都只經 `infra/redis`、都有 TTL | 修改 D26「`netops-api` 對 Redis 唯一的寫入是開關」 | 快取與限流需要共用狀態 | 已核准(2026-11-10)(CQ11) |
| D33 | **FTP 降級為補漏與對帳**:每天以 FTP 逐列計數對帳每小時筆數,差異 > 0.5% 的時段從 FTP 匯入補齊;過渡期 FTP 摘要與明細並行 2 週後切換 | 修改 D20(FTP 不再是歷史查詢的主要來源);D18 舊版 IIS 同步 FTP 不受影響 | Syslog 不是無遺失管道(PA 連線失敗不重試、速率上限丟棄) | 已核准(2026-11-10)(CQ10:並行對帳 2 週後切換)。**C3 實作(2026-11-11)**:對帳在 `netops-api`(用已分析的 FTP 摘要每小時筆數,不另外讀 FTP,結果存資料目錄);補漏**手動觸發**(`netops.ftp.write`)、由 `netops-ingest` 只補寫 seqno 不在 ClickHouse 的列(不刪除既有資料、不用暫存表,不新增 ClickHouse 表);`netops-ingest` 為此加 FTP 唯讀帳號與只連外的 `ingest-egress` 網路,補漏時最多多 1 條 FTP 連線;自動補漏待並行期間觀察後由需求方決定 |
| D42 | **ClickHouse 每小時摘要(C3;編號接在 V-a–V-d 的 D34–D41 之後)**:總覽的 27 種排行、疑似掃描與安全事件的 KPI / 排行,每小時彙總表只涵蓋 App、區域、來源 IP,掃原始表一天約 9 秒(2026-11-11 主機 2 實測)會超過路由逾時;改由 `netops-api` 背景每 5 分鐘把**已結束的小時**從 ClickHouse 原始 log 逐列讀出,用和 FTP 相同的核心(`createSummary`、`createEventSummary`)算出每小時摘要,存在資料目錄 `palogs/ch/`(`infra/store`),總覽合併這些摘要。筆數、允許 / 阻擋、每小時統計、動作仍查每小時彙總表(含進行中的小時);排行只到最後一個建好的小時(`topsUntil`)。摘要跟著 ClickHouse 保留期限清除(`NETOPS_CH_SUMMARY_DAYS`,不適用 D16) | 補充 D29(總覽與 Top N 的實作方式);不新增 ClickHouse 表(C3 不動彙總表設計) | 結果格式、研判邏輯與 FTP 來源完全相同,不必在 SQL 重寫 27 種排行;一小時約 35–40 萬筆,背景每小時讀一次(實際秒數待測試區部署後記錄) | C3 實作(2026-11-11);下一階段彙總表設計(熱力圖、5 分鐘彙總)定案後可改由新表提供 |
| D43 | **PA 查詢只用 ClickHouse(推翻 CQ10 的「並行 2 週」)**:流量總覽、篩選選項、有資料的日期、安全事件(威脅、URL、資料過濾、WildFire)、Log 明細一律查 ClickHouse,**捨棄 FTP 查詢路徑**(`source` 只接受 clickhouse;`NETOPS_PA_OVERVIEW_SOURCE`、`NETOPS_PA_DETAIL_SOURCE` 移除);ClickHouse 停止時回 503,不改用 FTP。超過保留期限的期間回 404 `NETOPS_PA_OUT_OF_RETENTION`,回應帶 `coverage`(實際有資料的範圍)。FTP 只做**每日對帳與補漏**(D33),對帳改**每天 01:00** 起(**2026-11-13 改 08:10**,`NETOPS_RECON_TIME` 預設 `08:10`,舊的 `NETOPS_RECON_HOUR` 相容;對帳發現缺口時自動送補漏,`NETOPS_RECON_AUTO_BACKFILL` 可關;FTP 只保留 10 天,超過期限仍有缺口記 warn),對帳流程自己同步分析 FTP 的 TRAFFIC 檔,前一天的檔(約 07:45 才出現)沒到之前每 10 分鐘再試。**每日同步的中斷判定(!101,2026-11-16)**:某類型連續 2 天以上沒有 FTP 檔且今天成功列過目錄,視為 PA 匯出中斷,不擋當天完成(D44、API.md §5.4)。解密、GlobalProtect、User-ID 不進 ClickHouse,仍讀 FTP 摘要;AD 照舊讀 FTP(**這四類在每日對帳的每一輪之後自動同步**,AC1,`NETOPS_DAILY_SYNC=0` 關閉,見 D44、API.md §5.4);**AI 分析 / 問答 / 外部 IP 學習暫時仍用 FTP 摘要**(後續改,見 D44;**AC2 已實作 ClickHouse 來源,依 `NETOPS_AI_SOURCE` 切換:測試區 clickhouse、正式區 C6 前 ftp**) | 修改 D29、D33(CQ10 的「並行 2 週後切換」不做) | 需求方 2026-11-11 晚上看到測試區總覽與安全事件顯示 0:`auto` 只在期間開始晚於 ClickHouse 最早一小時才用 ClickHouse,其他時候走 FTP,而 FTP 還沒分析那幾天 | 已決定(需求方 2026-11-11) |
| D44 | **AI 改用 ClickHouse,PA 頁面新增 AI 功能**(2026-11-13):① AI 分析(最長 92 天:30 天內原始表,超過用每小時 / 每天彙總並註明較粗)、問答(原始 TRAFFIC 30 天、威脅 90 天,保留 15 筆範例)、外部 IP 學習(上限改 30 天)改查 ClickHouse,不再掃 FTP;解密 / GlobalProtect / User-ID / AD 在每日對帳後自動同步(AC1 已實作:只排 FTP 保留期限內、依檔名日期;不同步 TRAFFIC 與威脅類;前一天沒到照對帳規則重試,超過保留期限仍沒匯入記 warn;**2026-11-16 中斷判定(!101)**:某類型從前一天往前連續 2 天以上 FTP 沒檔、且今天成功列過該類型目錄 → 標 `stale`(`categories[].noFileDays` / `stale`),不擋當天完成,warn 同類型同天一次,見 API.md §5.4)。② 新增 AI:時段明細解讀、分析儀表板摘要、威脅說明與處理建議、熱力圖異常格、安全事件摘要、每日自動摘要;即時監控不加。③ 新 AI 共用 `POST /ai/explanations`,後端自己取資料。④ **送 AI 的 IP 與姓名都不遮罩**(AQ2「不用遮 內部AI模型」:模型在公司內部 AI 主機);仍不送整份原始 log 與機密。AD 不納入(V-d) **AC2 實作(`feature/ac2-ai-clickhouse`)**:資料來源依 `NETOPS_AI_SOURCE`(`clickhouse` / `ftp`,未設定時 test → clickhouse、prod / dev → ftp;AQ4「Keep old path」,舊路徑保留到 C6);分析最近 30 天用 ClickHouse 原始 TRAFFIC 建的每小時摘要,更早用 `pa_heat_1d` 與每小時彙總(`meta.grain` 標示較粗);問答查原始 TRAFFIC(30 天)與威脅類(90 天),依組合累計加 15 筆範例,超過保留期限的部分以 `evidence.skipped` 標示,不掃 FTP;外部 IP 學習取每小時摘要、上限 30 天;ClickHouse 無法使用時 503,不改用 FTP。**AC4 實作(`feature/ac4-ai-slice-insight`)**:`POST /ai/explanations` 的 `slice`(重用同人同條件的時段明細工作,不送明細列)、`insight`(儀表板快取 + 前一期);資料上限 8,000 字;按鈕 `netops.pa-heatmap.ai`、`netops.pa-insight.ai`(API.md §10.3)。**AC5 實作(`feature/ac5-ai-threat-heatmap`)**:同一支 API 加 `threat`(威脅名稱或 ID + 期間,原始威脅表彙總,不送原始列)與 `heatmap`(穩健統計挑異常格,月視圖依同一小時比較,只送統計與前 10 格);Log 明細查詢新增按鈕 `netops.pa-search.ai`,熱力圖 / 時段明細沿用該頁的 AI 按鈕。**AC6 實作(`feature/ac6-ai-events`)**:同一支 API 加 `events`(安全事件頁期間內威脅、URL 過濾、資料過濾、WildFire 四類總覽,沿用總覽快取;某類沒有資料只註明);新按鈕 `netops.pa-events.ai`。**AC7 實作(`feature/ac7-daily-summary`)**:對帳與每日同步之後在背景產生前一天的摘要(流量 + 四類安全事件統計,非串流),失敗重試一次,存 `palogs/ai-daily/`,`GET /ai/daily-summary`(`netops.ai.use`)給流量總覽卡片;`NETOPS_AI_DAILY_SUMMARY`(test 開、prod 關);`FTP_SYNC_MINUTES` 在 clickhouse 來源時不使用,C6 後刪除 | 修改 D25 ③、D43(「AI 暫時仍用 FTP 摘要」) | FTP 只保留 10 天;測試區 FTP 定時同步是關的,不排程會遺失解密等資料 | 已決定(需求方 2026-11-13);實作見 IMPL-PLAN AC1–AC7 |
| D45 | **IP 對照表(IP 自動帶出名稱)**(2026-11-13):網管以 Excel / CSV 匯入(預覽差異後確認)並可單筆編輯固定 IP / CIDR → 使用者、部門、設備,以最新為準不記歷史,經 `infra/store`;頁面放「網通知識」(2026-11-17 起群組顯示名稱改「網通設定」,見 D46)、只給網管(`netops.ip-name.read|write`);所有 PA 畫面與匯出帶出名稱(沿用 PA 讀取權限);IP 附姓名、部門、設備送 AI(D44 ④);名稱搜尋以效能為準,先 API 端換 IP 清單,不夠快改 ClickHouse `ip_trie` 字典 | 新增 | 網管要能直接從 IP 看出是誰的設備,AI 回答也能說明是哪類設備 | 已決定(需求方 2026-11-13);實作見 IMPL-PLAN AC3(2026-11-18 修正:戰情室 `/pa-live/warroom`、`/pa-live/risk` 不附名稱,見 D48) |
| D46 | **網段設定在畫面維護,`warroom.json` 不進資料庫**(SG,2026-11-17 / 18):戰情室右側內部網段(名稱、類型、icon、CIDR、儀表滿格值)由網管(`netops-admin`,`netops.segment.read|write`)在「網通設定 › 網段設定」維護,仍存 `infra/store` 的 `warroom/warroom.json`(格式不變,加 `version` 欄位),不進資料庫(D20);整份寫入帶版本號,版本不符回 409 `NETOPS_SEGMENTS_VERSION_CONFLICT`;儲存前可預覽近 5 分鐘各網段連線數與未分類內部 IP Top 20(讀 Redis 統計,不寫入);選單群組 `netops.group.knowledge` 顯示名稱改「網通設定」,**權限代碼不改**,順序 網段設定 → IP 對照表 → 知識庫;測試區與正式區的網段用匯出 / 匯入搬移,不自動同步。V-c 偵測規則、`/pa/insight/*` 的「內網 / 伺服器」改讀同一份網段設定(不另建第二份) | 新增 | 原本靠主機上人工放檔,改檔要登入主機;兩區各一份、不自動同步最單純 | 已決定(需求方 2026-11-17 Q1–Q6);實作見 IMPL-PLAN SG-0~SG-4 |
| D47 | **網段設定備份**(SG-1,2026-11-18 Q7、Q8):① `saveWarroomConfig` 寫入前把舊檔存到 `warroom/history/warroom-<時間>-v<版本>.json`,**保留最近 20 份**;② NAS 每日備份 `netops-kb-backup` 範圍從 `knowledge` 擴為 `knowledge` + `warroom`(含 `warroom.json`、`history/`),**排除可重建的 `ai-hourly.json` 與 `*.tmp`**,沿用保留份數、sha256、檔數核對與健康檢查;`warroom/` 不存在(還沒存過設定)時只打包 `knowledge`。備份位置仍是 NAS `\\10.10.130.31\docker-folder\giga-netops`(`/mnt/nas-docker/giga-netops/<區>`),不另開分享。還原方式見 `deploy/RUNBOOK-prod.md` §7 | 補充 D8、Q3(備份) | `warroom.json` 不可重建,誤改或誤刪要能回到舊版 | 已決定(需求方 2026-11-18) |
| D48 | **戰情室名稱只經 `ip-name-lookups`**(SG-4,2026-11-18,**修正 D45**):`GET /pa-live/warroom`、`/pa-live/risk` 不再回傳 IP 對照表 `names`;右側網段節點滑過時,前端對該節點 `topIps` 呼叫 `POST /ip-name-lookups`(`netops.ip-name.read`),沒有權限的人只看 IP(搭配 D)。即時監控 Log 表(`/pa-live/stream`)**維持附 `names`**。戰情室右側網段節點的連線線改為與左側一樣聚集到中央核心(SG-0,Q9) | 修改 D45(「所有 PA 畫面帶出名稱」排除戰情室兩支 API) | 姓名、部門屬個資,只給有對照表權限的人;戰情室畫面只需要滑過時的設備名稱 | 已決定(需求方 2026-11-18) |
| D49 | **AD 事件即時收集(DC Agent)與高吞吐架構**(AD1–AD10,需求方 2026-11-20「全部依建議」;**2026-11-23 依審查 H1–H4 修正**,見 [AD-AGENT-PLAN.md](AD-AGENT-PLAN.md)、[審查紀錄](archive/reviews/2026-11-23-ad-agent-plan.md)):① 每台 DC 跑 Rust Agent(`ad-agent/`)+ Watchdog 雙服務,增量讀 Windows Event Log,每 3–5 秒批次、每 15 秒心跳回傳(AD1–AD3、AD5、AD6、AD10);② **AD 接收獨立成小容器 `netops-ad-receiver`(暫名)**,只寫 Redis,**不放進 `netops-pa`、不改 `pa-collector/`**(避免改 AD 接收時重建 `netops-pa` 斷 PA Syslog);埠號新增,須先在 Gateway `BACKEND-GUIDE` §3.3 登記(H1);③ **傳輸維持明文 HTTP**,每台 DC 一把 Token、伺服器端核對 `computer` / `domain`,來源限制寫在主機 Windows 防火牆(列 DC IP),不用 `AD_ALLOWED_SOURCES`(H3、AD4);④ **AD 事件進 `netops-redis` Stream(2 天,最多約 50 萬筆)、`netops-clickhouse` `ad_events`(正式區 90 天、測試區 14 天,2026-12-01 起)與 `ad_heat_5m` / `1h` / `1d`(1 年 / 5 年 / 5 年)、NAS Parquet 冷歸檔 `ad-archive/`(正式區至少 1 年、測試區 14 天)**,是 D20、AGENT §7.2 的核准例外(AD7,取代 D36「AD 延後」的來源假設);⑤ 去重與補漏鍵為 `(computer, channel, log_epoch, record_id)`,偵測到 RecordID 重置時 `log_epoch` +1(H4);⑥ FTP 排程降級為每日 08:10 對帳補漏,對帳只比 CSV 涵蓋的同組 EventID(AD8、M1);⑦ AD-5(規則 8 / 9 / 10)**等 V-c 偵測規則引擎完成後才做**;`netops.alert.*`、`netops.detect.*`、`detect_alerts` 屬 V-c(D38、D39),目前尚未存在(H2);**⑧ 2026-11-24~25 實作定案(AD-1 ~ AD-3、AD-6,細節見計畫書 §4.1、§4.2、§5)**:接收容器用 TypeScript(`backend/src/ad-receiver/`,與 `netops-api` 同映像不同進入點),埠 51295 只發佈在 `127.0.0.1`、主機 portproxy 帶入、Windows 防火牆只放行 DC IP;接收端讀不到水位時心跳回 503 `NETOPS_AD_UNAVAILABLE`,Agent 不決定起點、等下次心跳;去重 = Agent 重送同一批 + 接收端 `recv:hwm` + ingest `insert_deduplication_token`;FTP 補漏世代用「CSV 分段錨定 + 水位保護」(對不出的 `ambiguous` 不寫、超過 ClickHouse Agent 水位的 `waiting-agent` 隔天再對),**水位只採信 ClickHouse**;`NETOPS_AD_SOURCE` 未設定一律 `ftp`;對帳補漏路由 `/ad/reconciliations`、`/ad/backfills`;`netops.ad.read` 綁在 PA 的 AI 按鈕是刻意的;AD-6 擴充事件範圍(§9) | 細化 D36(AD 即時進 ClickHouse,不再等 FTP 批次);擴大 D27 / D32 的 ClickHouse 與 Redis 範圍(AD 事件);呼應 D33(FTP 補漏)、D43 | T+1 天延遲、DC 本機 Log 覆蓋風險、排程失敗隔天才發現;獨立接收容器讓 AD 與 PA 部署互不影響 | 已決定(需求方 2026-11-20 AD1–AD10;2026-11-23 H1–H4「同意」,H3「明文就可以」);實作 AD-1 ~ AD-4,AD-5 待 V-c |
| D50 | **AD 分析與 IP 對照表自動比對**(AV,需求方 2026-12-01 Q1–Q7,見 [AD-VIZ-PLAN.md](AD-VIZ-PLAN.md)):① `modules/ad-viz/` 只讀 ClickHouse `ad_events` / `ad_heat_*` 與 NAS `ad-archive`,提供儀表板、熱力圖、時段明細;帳號 ↔ IP 對照表在回應前才連動,姓名不進快取;② AD AI 只送統計與配對彙整,不送事件原文,可含姓名(地端 AI 主機);③ IP 對照表加工號、部門代號、來源、最後回報時間,仍是 JSON 檔;④ **netops-api 以唯讀帳號直連 SmartIT / NaNa(SQL Server `10.10.130.190`)**,是「找別的系統的 API 先查 BFF」的例外(兩者沒有 API),只讀不寫(不違反 D20),只產生待確認結果、網管確認才寫入;RustIt 取代 SmartIT 後改走 BFF;⑤ 帳號空白的 4776 不算登入失敗(migration 006);⑥「只給網管」在選單 / 按鈕層,不新增 API 權限代碼 | 補充 D45、D49;擴充 ClickHouse 讀取與外部相依 | AD 要有和 PA 相同的圖表與 AI;對照表人工維護跟不上 DHCP | 已決定(需求方 2026-12-01、12-02);測試區 2026-12-03 驗收 |
| D51 | **事件單、每日統計與管理報告寫 SQL Server**(IR / RP,需求方 2026-12-04 K1–K4,見 [INCIDENT-REPORT-PLAN.md](INCIDENT-REPORT-PLAN.md),**修改 D20**):① 資料表放 `10.10.130.220` 的 `giganexus_gw`(測試 `giganexus_gw_test`、整合測試 `giganexus_gw_poc_test`)獨立 schema `netops`,比照附件服務 `file_svc`;② NetOps 自有帳號 `netops_app` / `netops_migrate` 只授權 `netops`,建 schema 與帳密由需求方執行;③ Drizzle ORM(版本同 Gateway),只經 `infra/db`,migration 紀錄表在 `netops`;④ 範圍只限事件單、處理紀錄、證據快照、每日統計、報告;PA / AD 原始 log 仍不進 SQL Server | 量小且需要交易、稽核(處理紀錄不可改)與跨期查詢;季報超過原始 log 90 天保留,需要每日統計長期保存 |
| D52 | **正式區 AD 資料轉送測試區**(需求方 2026-12-10 決定,補充 D49):`GSMC-DC1` 的 Agent 只送正式區(`10.10.130.122:51295`),不改 DC 與 Agent;由正式區 `netops-ad-receiver` 在寫入 Redis 成功後,經背景有上限佇列(筆數與總位元組上限、滿則丟棄並計數、5 秒逾時、最多重試 1 次)非同步轉送一份已通過驗證與白名單過濾的 `/logs`、`/heartbeat`、`/directory`(再 gzip)到測試區 `netops-ad-receiver`(`10.10.130.124:51295`),由主機 3 環境變數 `NETOPS_AD_MIRROR_ENABLED` 開關。僅 `GW_ENV=prod` 可開轉送並禁止指向自身;僅 `GW_ENV=test` 可憑專用轉送 Token(`*_FILE`,測試區存 SHA-256)與允許 DC 名單接受轉送,身分以測試區 Token 對應表為準;測試區心跳回應(含 `directoryResync`)不回傳給 Agent(測試區「立即同步」在轉送模式下無效);去重沿用既有機制 | 避免在 DC 裝兩套 Agent 或改動 DC 端程式;讓測試區持續收到真實 AD 事件、心跳與目錄快照供開發與驗收,且測試區停機或緩慢不影響正式區 |
| D53 | **群暉 NAS Syslog 資安監控**(NS,需求方 2026-12-14 決定 NQ1–NQ15「全部照建議」,見 [NAS-SYSLOG-PLAN.md](NAS-SYSLOG-PLAN.md)):① **NAS 事件進 `netops-redis`、`netops-clickhouse`、Parquet 冷歸檔是 D20、AGENT §7.2 的核准例外**(NQ1);② 新增獨立小容器 **`netops-nas-receiver`**(埠 **51296**,NQ11,須先在 Gateway `BACKEND-GUIDE` §3.3 登記;**TCP + TLS**,NQ2),只寫 Redis,不放進 `netops-pa` / `netops-ad-receiver`;`netops-ingest` 解析寫 ClickHouse 與歸檔,`netops-api` 唯讀;接收容器不是 Gateway 上游,來源限制寫在主機 Windows 防火牆(只放行 NAS IP),接收端只收主機名稱白名單;③ **保留期**(正式區 / 測試區):Redis `netops:nas:log:events` 2 天 / 2 天、`netops:nas:log:files` 2 小時 / 2 小時(NQ4);`nas_events` 90 天 / 3 天;`nas_file_ops` 30 天 / 1 天;`nas_file_5m` 1 年 / 3 天;`nas_heat_5m` / `1h` / `1d` 1 年 / 5 年 / 5 年(測試區 3 天);Parquet `nas_events` 至少 1 年、`nas_file_ops` 只歸檔敏感資料夾明細 / 測試區 14 天;④ 檔案明細存 Delete / Rename / Write,Read 只存敏感共用資料夾,全部存 5 分鐘彙總(NQ4);⑤ **冷歸檔不能只放在被監控的 NAS(`10.10.130.31`)上**(NQ10),實際位置(主機本機磁碟或另一台儲存)**待需求方確認**;⑥ DSM 7.3.2 只能送一個目的地,**由正式區接收端轉送測試區**(NQ3 ②,比照 D52:寫 Redis 成功後背景有上限佇列轉送、僅 `GW_ENV=prod` 可開、滿則丟棄並計數);正式區上架前 NAS 直接指向測試區;⑦ 第一版不從 NAS 撈群組,只有 GSMCTW 帳號可對 AD 身分資料,其他網域帳號標示「外部網域帳號」(NQ15) | 擴大 D27 / D32 的 ClickHouse 與 Redis 範圍(NAS 事件);沿用 D49 的接收 / ingest / 唯讀分層與 D52 的轉送 | NAS 是勒索軟體與資料外洩的主要目標,NetOps 目前看不到 NAS 上的登入、檔案操作與組態異動 | 已決定(需求方 2026-12-14);工作項目見 IMPL-PLAN NS-0 ~ NS-13;歸檔位置待確認 |

### 3.2 熱力圖、儀表板與偵測規則引擎(**2026-11-11 規劃,!70 已合併;待決 X1–X16 全部照建議**)

> 需求方 2026-11-11 提出「GitHub 風格熱力圖 + 冷熱資料反查 + 圖表儀表板 + 動畫 + 偵測規則引擎」,並做完 V1–V10 決策;下列決策照 V1–V10 寫成架構,設計細節、DDL、API 與待決事項(X1–X16,需求方 2026-11-11「全部照建議」,只剩 X11 網段清單待提供)見 [VIZ-RULES-DESIGN.md](archive/VIZ-RULES-DESIGN.md),工作項目見 IMPL-PLAN V-a–V-d,給 Gemini 的交接見 [HANDOFF-GEMINI-VIZ.md](archive/HANDOFF-GEMINI-VIZ.md)。前置:C3(查詢切換);冷資料路由另需 C4。

| # | 決策 | 取代 / 修改 | 理由 | 狀態 |
| --- | --- | --- | --- | --- |
| D34 | **熱力圖長期彙總**(V1):新增不分維度的 `pa_heat_5m`(保留 **1 年**)、`pa_heat_1h`、`pa_heat_1d`(保留 **5 年**),每個時間格一列,存總流量、上傳 / 下載、Session、阻擋數、各嚴重度威脅數;tooltip 的 Top 1 IP 以 `topK` 聚合狀態存在同一列(近似值,保留期限內都查得到)。測試區照慣例 TTL 3 天 | **和 CQ12 的差異是需求方 2026-11-11 改的**:CQ12「每小時彙總 13 個月、來源 IP 彙總 90 天」只適用分維度的 `pa_traffic_hourly_app` / `_src`(TTL 不變);熱力圖的不分維度彙總改為 5 年 / 1 年。`_src` 加上傳 / 下載欄位(儀表板用) | 年 / 月 / 日三級熱力圖要跨年查;只存總數,5 年合計 < 100 MB | 規劃(V1) |
| D35 | **時段明細的熱 / 冷自動路由**(V2、V3):在 ClickHouse 原始表保留期間內(TRAFFIC 29 天、威脅 89 天)查熱表,更早查 NAS Parquet(歸檔目錄維持 CQ14 `/mnt/nas-docker/giga-netops/{env}/pa-archive/YYYY/`,`file()` 只用相對 `user_files` 的路徑);一次最多 **1 天**;**30 秒內同步回應,超過自動轉工作模式**(D6);**全系統同時 1 個冷查詢**,第 2 個回 429(不回 5xx),和 C4 的冷明細查詢、歸檔匯出共用同一把鎖 | 細化 D30 的「> 30 天以 `file()` 查詢(工作模式)」:冷明細限 1 天、先同步等 30 秒 | 熱力圖點一格最多 1 天;保護 NAS 與 ClickHouse 記憶體 | 規劃(V2、V3);**X1 決定(2026-11-11):申請 NAS 空間歸檔原始 log(E2)**,冷明細可查 |
| D36 | **AD 延後**(V4):先完成 PA;熱力圖「AD 異常」指標、AD 視角圖表、規則 8 / 9 列在 V-d,介面先預留(指標列舉、規則清單、告警表的 `subject`)。AD 事件未來也進 ClickHouse(AGENT §7.2 的例外,V-d 另外核准;來源先 FTP 批次,即時轉送再議) | — | 先把 PA 做完;AD 目前沒有可以秒級查詢的儲存 | 規劃(V4);V-d 開工前另開規劃 |
| D37 | **網段與白名單設定**(V5、V7):內網、伺服器群、IT 管理網段、員工網段、IP 白名單、App 白名單做成設定頁,存 `infra/store`(`detect/config.json`,有版本與歷史),**只有 `netops-admin` 可改**;規則門檻也在同一份設定。規則 2 加 App 白名單 + IP 白名單,**IT 網段預設排除**(公司正式使用 RustDesk 等遠端工具)。初始值由需求方提供,沒提供前相關規則不執行 | — | 網段與門檻會隨網路調整,不寫死在程式 | 規劃(V5、V7);**待需求方提供網段清單與初始白名單**(X11;是否先用 RFC 1918 當內網預設尚未決定) |
| D38 | **偵測規則引擎與告警**(V6):引擎放 `netops-ingest`(單一實例),每分鐘一輪查 ClickHouse 原始表(規則 1–7,窗 1–15 分鐘),Redis 冷卻 30 分鐘(`netops:detect:*`,都有 TTL)。告警存 ClickHouse **`detect_alerts`**(只新增,正式區保留 **1 年**,X3;測試區 3 天);處理狀態(確認 / 結案)由 `netops-api` 存 `infra/store`,`netops-api` 仍只用唯讀 ClickHouse 帳號。第一版只存紀錄 + 畫面(告警頁、選單徽章),Email 第二版 | 擴大 D27 的 ClickHouse 範圍(多一張告警表;AGENT §7.2,實作 MR 同步改 AGENT);擴大 D32 的 Redis 範圍(`netops-ingest` 的冷卻鍵) | 告警是時間序列,要依時間 / 規則 / IP 篩選並對照原始 log;不佔 `netops-api` 事件迴圈 | 規劃(V6);**X2 同意**告警存 ClickHouse(2026-11-11),AGENT §0 / §7.2 在 V-c 實作 MR 改;X7 有確認 / 結案狀態 |
| D39 | **權限**(V8):看熱力圖 / 儀表板 / 告警給 `netops-admin`、`netops-viewer`;改規則門檻 / 網段 / 白名單、處理告警只給 `netops-admin`;「查詢該 IP 當下 PA 即時連線」照 CQ7 只給 `netops-admin`(依賴 C5)。新增 API 權限 `netops.alert.read`、`netops.alert.write`、`netops.detect.read`、`netops.detect.write`,畫面節點見 §5;`gateway-rbac.yaml` 在實作 MR 登記,不改 Gateway | — | 和既有「viewer 全部 `.read`、寫入只給 admin」一致 | 規劃(V8) |
| D40 | **前端引入 ECharts,世界地圖打包**(V9):`echarts` 按需引入、只在儀表板路由載入,顏色從主題 token 讀;世界地圖用 Natural Earth 1:110m 國家層級簡化 GeoJSON 打包進前端,**不連外部 CDN**。熱力圖本身用 CSS Grid 元件(逐格動畫) | 補充 D5(`ui/charts` 原本只有自刻 SVG 圖表) | 桑基圖、地圖、Treemap 自刻成本太高;地端環境不依賴外網 | 規劃(V9) |
| D41 | **分工**(V10,工作區 AGENT §7):Claude 負責 DDL / MV、API、規則引擎、`api/`、`composables/`、ECharts 基底、熱力圖與圖表元件的**介面**(props、事件、資料型別);**Gemini 負責頁面組裝、元件畫面與動畫**(全部支援 `prefers-reduced-motion`),依 [HANDOFF-GEMINI-VIZ.md](archive/HANDOFF-GEMINI-VIZ.md) | — | 2026-11-11 新分工 | 規劃(V10) |

---

## 4. 資料儲存

### 4.1 第一版:檔案

| 資料 | 位置(相對資料目錄) | 規模(舊版文件) | 可否重建 |
| --- | --- | --- | --- |
| PA 分析狀態 | `palogs/index.json` | 小 | 可,重新分析 |
| PA 摘要 | `palogs/summaries/*.json` | 每檔約 45 KB;427 檔約 18 MB | 可,FTP 還有原檔時 |
| 連線組合統計 | `palogs/flows/*.tsv.gz` | 每檔約 0.13 MB、6,600 組合 | 可,FTP 還有原檔時 |
| 其他 log 摘要 | `palogs/events/` | 未量測 | 可,FTP 還有原檔時 |
| AD 事件 | `adlogs/yyyyMMdd.json` | 未量測 | 可,FTP 還有原檔時 |
| 知識庫 | `knowledge/*.md`、`_knowledge-all.md` | 未量測 | **不可,要備份** |
| 自動學習狀態 | `palogs/iplearn.json` | 小 | 可,會重查 RDAP |

### 4.2 即時資料:Redis(D19、D21)

設備快照、2 天內的 log 與每分鐘統計放 `netops-redis`,鍵設計與容量估算見 [PA-LIVE-PLAN.md](archive/PA-LIVE-PLAN.md) §4、§5。`netops-api` 只經 `infra/redis` 的具名函式讀取。

### 4.3 ~~未來:服務直接寫入資料庫~~(2026-11-04 取消,D20)

> 2026-11-10:PA log 改寫 ClickHouse(D27),下面的 `giganexus_gw` / SQL Server 方向仍不採用。資料表與保留見 [PA-LOG-CLICKHOUSE-GUIDE.md](PA-LOG-CLICKHOUSE-GUIDE.md) §7。

以下是原規劃,保留供參考。**不再排程**;「檔案只經 `infra/store` 存取」的邊界照常遵守:

1. 核心不直接讀寫資料檔,只呼叫 `infra/store` 的具名函式。
2. 匯入拆成解析、彙總(純函式)與寫入,寫入可以單獨替換。
3. API 回應不含路徑與檔案結構,改儲存時前端不動。

**開始這個階段前要定案**:

| 問題 | 說明 |
| --- | --- |
| 資料庫位置 | 比照附件服務放 `giganexus_gw` 的自有 schema `netops`,或獨立資料庫;SQL Server 2012 語法受限 |
| 資料量 | 連線組合統計估計上限約 100 萬列 / 天(6,600 × 150 檔,跨檔未合併),要先決定彙總粒度與保留期限;量大時才評估其他引擎 |
| 查詢方式 | 現在是合併檔案在記憶體計算,改資料庫要重新設計索引與總覽查詢 |
| 寫入單位 | 留在 `netops-api` 或拆獨立匯入服務(屆時才有多實例的空間) |
| 歷史資料 | 從檔案匯入,或從 FTP 重新分析 |
| 知識庫 | 內容進資料庫或維持 `.md`;向量仍在 Qdrant |
| 原始 log | 維持不存(AGENT §7.2),要改由使用者決定 |

---

## 5. 權限草案

BFF 以 API 權限檢查;畫面節點由 `deploy/gateway-rbac.yaml` 登記並以 `includes` 綁定。上線前以實際路由為準;每支 API 用哪個權限見 [API.md](API.md) §2(B1 盤點後沿用下列代碼,沒有新增)。

```text
netops.ping.read                         連線驗證 API(B0,GET /api/netops/ping;不綁畫面節點)
netops.app.access                        應用
├─ netops.group.firewall                 防火牆 PA-560
│  ├─ netops.pa-live.read                即時監控     → netops.pa-realtime.read(草案,D19,未實作)
│  │  └─ netops.pa-live.query (button)   向 PA-560 查詢 → netops.pa-query.read(D31,C5;只給 netops-admin)
│  ├─ netops.pa-dashboard.read           流量總覽     → netops.pa.read
│  │  └─ netops.pa-dashboard.ai (button)  AI 分析      → netops.ai.use(A1)
│  ├─ netops.pa-heatmap.read             活動熱力圖   → netops.pa.read、netops.pa-log.read(規劃 V-a / V-b,D39)
│  │  └─ netops.pa-heatmap.query (button) 查詢即時連線 → netops.pa-query.read(只給 netops-admin,C5 後)
│  ├─ netops.pa-insight.read             分析儀表板   → netops.pa.read、netops.pa-log.read(規劃 V-b)
│  │  └─ netops.pa-insight.query (button) 查詢即時連線 → netops.pa-query.read(只給 netops-admin,C5 後)
│  ├─ netops.pa-events.read              安全事件     → netops.pa.read
│  ├─ netops.pa-search.read              Log 明細查詢 → netops.pa-log.read
│  ├─ netops.pa-ask.read                 AI 問答      → netops.pa.read(A1)
│  │  └─ netops.pa-ask.use (button)                   → netops.ai.use
│  └─ netops.pa-files.read               FTP Log 檔案 → netops.ftp.read
│     └─ netops.pa-files.manage (button)              → netops.ftp.write
├─ netops.group.ad                       AD 網域
│  ├─ netops.ad-events.read              AD 事件總覽  → netops.ad.read
│  ├─ netops.ad-search.read              Log 明細查詢 → netops.ad-log.read
│  ├─ netops.ad-ask.read                 AI 問答      → netops.ad.read(A1)
│  │  └─ netops.ad-ask.use (button)                   → netops.ai.use
│  └─ netops.ad-files.read               FTP Log 檔案 → netops.ftp.read
│     └─ netops.ad-files.manage (button)              → netops.ftp.write
├─ netops.group.knowledge                網通知識
│  └─ netops.kb-page.read                知識庫       → netops.kb.read
│     └─ netops.kb-page.write (button)                → netops.kb.write
└─ netops.group.detect                   偵測告警(規劃 V-c,D38、D39)
   ├─ netops.alerts.read                 告警         → netops.alert.read
   │  └─ netops.alerts.manage (button)   確認 / 結案  → netops.alert.write(只給 netops-admin)
   └─ netops.detect-settings.read        偵測設定     → netops.detect.read
      └─ netops.detect-settings.manage (button) 修改  → netops.detect.write(只給 netops-admin)
```

| 角色 | 內容 |
| --- | --- |
| `netops-admin` | 全部 |
| `netops-viewer` | 全部 `.read` 與 `netops.ai.use`(A1,2026-11-05 決定);不含 `netops.ftp.write`、`netops.kb.write`、`netops.alert.write`、`netops.detect.write`(D39);**例外:不含 `netops.pa-query.read`**(D31,CQ7,2026-11-10)。含 `netops.detect.read`(唯讀看偵測設定,X10,2026-11-11 決定) |

新權限預設沒有人擁有,成員由系統負責人上線時指派(D15);不比照舊版「清單空白就開放全部在職員工」。

---

## 6. 風險

| 風險 | 影響 | 對策 |
| --- | --- | --- |
| 舊版與新版並行(D18) | FTP 負載加倍;舊版 AI 的知識庫落後;舊版要繼續維護 | 新舊都控制 FTP 連線數;只保留 AI 功能的使用;A1 完成後停用舊版 |
| PA 即時監控的量與負載(D19、D21) | PA-560 負載、Redis 記憶體不足 | 見 PA-LIVE-PLAN §10 |
| 長時間掃描阻塞事件迴圈 | `/healthz` 延遲,誤判上游異常 | B2 量測;必要時移到 worker thread |
| 容器連不到 FTP | 功能不可用 | 主機 2、3 Windows 端 TCP 已通;D1 在容器內再驗證 |
| FTP 預設明文傳輸(帳密與 log 內容) | 同網段可竊聽 | 沿用舊版;帳號只給唯讀。確認 FTP 伺服器支援 FTPS 後設 `FTP_SECURE=1`(正式區不允許略過憑證驗證) |
| 測試區與舊系統同時同步 | FTP 負載加倍 | 測試區連線數設 1 |
| 畫面改寫時漏掉舊功能 | 切換後使用者少了操作 | F1 逐頁對照舊版功能;只換畫面,不同時改功能 |
| 資料目錄持續成長 | 第一版不自動清除(D16),其他 log 與 AD 事件的量未量測 | D1 後量測實際用量 |
| 知識庫遺失 | 不可重建 | D1 規劃 NAS 備份;切換前複製並核對 |
| 新舊系統知識庫雙寫 | 內容不一致 | 切換時關閉舊版寫入與自動學習(D18) |

---

## 7. 待確認事項

| # | 問題 | 預設 |
| --- | --- | --- |
| Q1 | 專案負責人 | 已定案:佳緯 |
| Q2 | `develop` 分支 | 已完成:從 `main` 建立 |
| Q3 | 知識庫備份到 NAS 的位置與帳號 | D1 比照附件服務 `docker-backup` |
| Q4 | 資料庫階段的各項決定(§4.3) | 已取消(D20,2026-11-04) |
| Q5 | PA 即時監控與 AI 搬移的開工前事項 | 見 PA-LIVE-PLAN §11(P1–P6) |
| Q6 | PA log 高吞吐架構(ClickHouse)D27–D33 是否核准 | **已核准(2026-11-10,全部照建議)**;外部前置事項見 IMPL-PLAN C0 |
| Q7 | 熱力圖、儀表板與偵測規則引擎(D34–D41)的設計與待決事項 | 2026-11-11 規劃合併(!70);X1–X16 需求方「全部照建議」,結果見 [VIZ-RULES-DESIGN.md](archive/VIZ-RULES-DESIGN.md) §9;**只剩 X11 網段清單與初始白名單待提供** |
| Q8 | AI 改用 ClickHouse 與 IP 對照表(D44、D45)的細節 | 範圍已定案(2026-11-13);AQ1–AQ3 已決定(2026-11-13);對照表範本由本系統制定、網管填寫 |
