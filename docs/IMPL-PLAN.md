# NetOps 接入 Gateway 實作計畫

> 工作項目與完成條件;決策見 [ARCHITECTURE.md](ARCHITECTURE.md)。**時程以 NexusPlan 甘特圖為準**,本文件只記狀態。

| 項目 | 內容 | 狀態 |
| --- | --- | --- |
| D0 | 文件與登記 | 完成 |
| B0 | 最小骨架部署 | 完成 |
| B1 | 後端骨架 | 完成 |
| B2 | 模組搬移 | 完成 |
| F1 | 前端框架與畫面改寫 | 完成 |
| D1 | 測試區部署 | 完成(有未驗項目) |
| D2 | 驗收與切換 | **第 2 步第一段完成(2026-11-16)**:正式區 `netops-api`、`/netops/`、redis、kb-backup 上線(`NETOPS_PA_PIPELINE=0`、AI 走 FTP);第 3–5 步未確認 |
| S0 | 串流驗證(SSE 經 Nginx / BFF) | 完成(2026-11-05,不改 Gateway;ARCHITECTURE D7) |
| A1 | AI 搬進 `netops-api`、停用舊版 IIS | 測試區完成(2026-11-09);正式區上線與停用 IIS 併入 D2(D23、D18、D25) |
| R0 | PA 即時監控前置:設備帳號、Log Forwarding、網路、容量量測 | 完成(2026-11-10) |
| R1 | PA 即時監控(唯讀):`netops-pa`、`netops-redis`、即時監控頁 | **測試區完成(2026-11-10)**;正式區上線併入 D2(D19、D21、D24、D26) |
| R2 | 封鎖 IP(DAG 動態標籤) | 未排程(D22) |
| C0–C6 | PA log 高吞吐架構(ClickHouse + Parquet 冷歸檔 + PA 精準查詢) | **C1–C5 測試區完成(2026-11-13)**,觀察與驗收項目見 HANDOFF「2026-11-13」;C0 剩 E1、E2、E5(IT);C6 第一段完成(2026-11-16,見 C6 段);PA log 管線(第二段)未開始(D27–D33、D43,[PA-LOG-CLICKHOUSE-GUIDE.md](PA-LOG-CLICKHOUSE-GUIDE.md)) |
| V-a | 熱力圖資料層:長期彙總(5 分鐘 / 每小時 / 每天)、熱力圖 API、時段明細熱 / 冷路由 | **測試區完成(2026-11-13)**:!75、冷路由 !80、部署修正 !81;11-11、11-12 已回填(D34、D35) |
| V-b | 儀表板與熱力圖畫面:V-b1 Claude 元件介面與 API,V-b2 Gemini 頁面與動畫 | **測試區上線(2026-11-13)**:V-b1 + V-b2 第一版 !78、部署建置修正 !82;**畫面驗收與調整待做**(新討論串,HANDOFF-GEMINI-VIZ §8)(D40、D41) |
| V-c | 偵測規則引擎:PA 規則 1–7、冷卻、白名單、網段設定頁、告警頁 | **規劃已合併(2026-11-11,!70)**;前置 C3;**需求方提供網段清單與初始白名單**(X11;網段改在網段設定頁維護,V-c 與 insight 的內網 / 伺服器共用同一份,見 SG、D46)(D37、D38、D39) |
| SG-0~SG-4 | 網段設定:戰情室右側連線聚集(SG-0)、後端 API + 版本號 + 備份(SG-1)、前端邏輯(SG-2)、畫面(SG-3)、搭配 A–D(SG-4) | **測試區完成並驗收通過(2026-11-18)**:!127 計畫、!128 SG-0、!129 SG-1、!130 SG-2、!131 SG-4 邏輯、!132 畫面(Gemini);驗收報告 `docs/archive/test-reports/2026-11-18-segment-settings-acceptance.md`(!133)。**SG-5 正式區待辦**(D46–D48) |
| WD(WR-1~3) | 戰情室進出方向:後端 `links` / `sources` / `segments` 加連出欄位、前端方向篩選、Canvas 反向粒子與顏色、節點入 / 出數字 | **測試區完成(2026-11-18,!139 計畫、!140)**;需求方決定不做驗收(「做好先推MR,不用測」);API.md §12 |
| PR-0~PR-5 | PA 安全規則檢視:唯讀實測(PR-0)、收集器(PR-1)、API 與版本歷史(PR-2)、前端邏輯與規則圖(PR-3)、頁面(PR-4,Gemini)、排序檢查與 AI 判讀(PR-5) | **測試區完成並驗收(2026-11-19)**:!141、!145、!146、!148(Gemini 畫面)、!149、!151、!154、!157;驗收 !150、!155;**正式區 `PA_POLICY_ENABLED` 維持 0,何時開未定**;API.md §13、ARCHITECTURE D22 |
| TS-0~TS-4 | PA 威脅特徵碼:唯讀實測(TS-0)、收集器(TS-1)、API / 版本差異 / 命中比對 / 規則覆蓋(TS-2)、AI 摘要(TS-3)、頁面與跨頁抽屜(TS-4);TS-5 Threat Vault 未排程 | **測試區完成並驗收(2026-11-20)**:!161–!163 計畫與實測、!164、!166、!168、!169、!172(F1 / F2);審查 !165、!170;驗收 !171、!173(通過 11、失敗 0);**正式區 `PA_SIGNATURE_ENABLED` 維持 0,TS-Q6、TS-Q10 未定**;API.md §14 |
| AD-1 | AD 事件即時接收:`netops-ad-receiver`(:51295)、ClickHouse `ad_events` / `ad_heat_*`、`netops-ingest` 寫入與冷歸檔(`AD-AGENT-PLAN.md` §8、ARCHITECTURE D49) | **測試區完成**(!184) |
| AD-2 | Rust AD Agent + Watchdog 雙服務與安裝腳本(`ad-agent/`) | **測試區:程式與 CI 完成(!186);DC 實測待做**(Hyper-V VM 清除記錄實測、GSMC-DC1 試裝,`deploy/RUNBOOK-ad.md` §7) |
| AD-3 | AD 查詢切 ClickHouse、DC Agent 狀態 API、FTP 對帳補漏、前端(後端 Claude、前端 Gemini) | **測試區完成**:後端 !187、前端 !189(`NETOPS_AD_SOURCE` 預設 `ftp`,測試區設 `clickhouse`);補漏流程與 DC 狀態列待 AD-2 實測時驗 |
| AD-6 | 擴充 Agent 收集的事件範圍(`AD-AGENT-PLAN.md` §9) | **測試區完成**(!190、!191);§9.3 三個開關預設關,等 GSMC-DC1 實測事件量後由需求方決定 |
| AD-4 | V-d 熱力圖 AD 指標、分析儀表板 AD 視角與 AI 解讀 | **未開工;分工待定**(需求方決定) |
| AD-5 | V-d 偵測規則 8 / 9 / 10 | **等 V-c 完成**(`AD-AGENT-PLAN.md` §6.3);正式區上架在 AD-2 實測後 |
| V-d | AD:AD 事件進 ClickHouse、AD 指標與圖表、規則 8–9 | **拆為 AD-1 ~ AD-6**(見上;原 V-d 的指標與圖表屬 AD-4,規則屬 AD-5) |
| AC1–AC7 | AI 改用 ClickHouse、PA 頁面新增 AI 功能、IP 對照表(IP 自動帶出名稱) | **規劃(2026-11-13,需求方已決定範圍)**;AC1 可先開工(D44、D45) |
| IR / RP(DB-0 ~ RP-4) | 事件處理紀錄(IR:事件單、處理時間軸、甘特圖 / 日曆、各頁標記)與管理報告(RP:每日統計、週 / 月 / 季報、AI 擬稿、列印),寫 SQL Server schema `netops`(`docs/INCIDENT-REPORT-PLAN.md`、`docs/DATABASE.md`、ARCHITECTURE D51) | **全系列 DB-0 ~ RP-4 實作完成(2026-12-04)**:DB-0(!222)、DB-1(!224)、IR-1(!225)、IR-2(!226)已合併;IR-3(!227)、IR-4(!228)、IR-5(!229)、RP-1(!230)、RP-2(!231)、RP-3(!232)、RP-4 待 Claude 下週統一審查 |
| NS-0 ~ NS-13 | 群暉 NAS Syslog 資安監控(`NAS-SYSLOG-PLAN.md`、ARCHITECTURE D53) | **NS-2 ~ NS-12 完成:2026-12-17 上正式區**(release !348);剩隔天歸檔查核與上架驗收報告;NS-13 未開工;各批狀態見下方「NS」段 |
| ~~後續~~ | ~~服務寫入資料庫~~ | 取消(D20;PA log 改寫 ClickHouse 見 C0–C6,D27) |
| ~~後續~~ | ~~接入 AI 中控台~~ | 取消(D17 → D23) |

---

## D0 文件與登記

- NetOps:`AGENT.md`、`CLAUDE.md`、`GEMINI.md`、`.gitattributes`、MR 範本、`docs/`。
- 工作區:`AGENT.md` §3、`PROJECT-MAP.md`、`architecture/workspace.json`、`deployment.json`、甘特圖。
- Gateway:`AGENT.md` §10.2、§10.3,`BACKEND-GUIDE.md` §3.3,`PRD.md` SPA 路徑表。
- 建立 `develop`。

**完成條件**:`npm run arch:check` 通過;架構圖看得到 NetOps;三個 repo 的文件 MR 已合併(NetOps !1、giganexusai !20、giga-api-gateway-bff !18)。

## B0 最小骨架部署

D13:骨架直接留用;AI 不在這次範圍,不做串流驗證(D7、D17)。

- `backend/` 由 `samples/node-backend` 複製,`gateway.project = NetOps`、`SERVICE_CODE = netops-api`。
- 內部 Token 驗證、統一錯誤格式、`/healthz`、`/readyz`、`/openapi.json`、`setupGateway`。
- `deploy/`、`.gitlab-ci.yml`(只有 `netops-api`)、測試區上游與路由、API Key(機密腳本由使用者執行)。
- 一支驗證用路由:`GET /api/netops/ping`(後端 `/v1/ping`,權限 `netops.ping.read`),回傳登入者身分。

**狀態:完成(2026-11-03)**。NetOps !4 合併(`develop` e53f8da)。上游與路由由服務啟動時自動註冊為草稿,不另寫登記腳本;監控 Key 先留空檔(giga-observe 拓樸屬 D1)。驗證結果:

| 完成條件 | 結果 |
| --- | --- |
| `develop` 合併後 CI 部署成功 | Pipeline #629 成功;容器 healthy,日誌「API 已註冊為草稿」,路由發佈後生效 |
| 已登入的瀏覽器經 Gateway 呼叫得到驗證路由 | `GET /api/netops/ping` 回 200,帶出 S112009 的工號、姓名、部門與角色 |
| 沒有權限回 403 | 指派 `netops.ping.read` 前同一帳號回 403 `PERMISSION_DENIED` |
| 直連服務沒有 Token 回 401 | 容器內 `GET /v1/ping` 回 401 `NETOPS_INTERNAL_TOKEN_INVALID` |

**完成條件**:`develop` 合併後 CI 部署成功;已登入的瀏覽器經 `Traefik → Nginx → BFF` 呼叫得到驗證路由;沒有權限回 403;直連服務沒有 Token 回 401。

## B1 後端骨架

- `infra/store`、`infra/jobs`、完整設定(`*_FILE`、缺少必要設定時啟動失敗)。
- `docs/API.md` 建立舊路徑 → 新路徑對照;移除 `auth`、`jump`、`ai` 與 `kb` 的 `learn-ips`、`vector-sync`,數量以實際盤點為準。

**完成條件**:`npm test` 通過;本機無 Token 回 401;OpenAPI 必填欄位檢查通過。

**狀態:完成(2026-11-03 合併 !7,測試區 #640 部署)**。盤點舊版 41 支 API:搬移 27、移除 14([API.md](API.md) §9)。`docs/API.md` 寫完全部模組的路徑與格式(B2 各批照此實作);設定新增資料目錄 `NETOPS_DATA_DIR` 與 FTP(`FTP_PASSWORD_FILE`),test / prod 缺少時啟動失敗;`/readyz` 檢查資料目錄;`infra/jobs` 工作只有本人可查、有上限與保留時間。測試區需先執行 `deploy/host2-set-secrets.sh` 補 FTP 密碼與資料目錄才能部署。

## B2 模組搬移

順序由低風險到高風險,每個模組先補測試再搬移:

1. `ftp`、`pa`(摘要、總覽、選項)
2. `pa-events`、`ad`
3. `kb`(筆記查詢、新增、修改、刪除、下載與匯整檔;關鍵字搜尋)
4. Log 明細查詢與匯出(改工作模式,D6)

**不搬移**(D17,留在舊版 IIS):`routes/ai.js`、`lib/evidence.js`、`lib/llm.js`、`lib/vector.js`、`lib/iplearn.js`。`lib/flows.js` 只搬匯入寫入的部分,連線組合統計照常產生。

**狀態**(分批 MR,堆疊):

| 批次 | 內容 | 狀態 |
| --- | --- | --- |
| `feature/netops-b2-pa` | `infra/ftp`(唯讀、連線上限)、PA TRAFFIC 與其他類型 log 的匯入、流量總覽、FTP Log 檔案(PA) | 已合併(!8) |
| `feature/netops-b2-ad` | 安全事件總覽、AD 匯入與總覽、AD 明細與匯出、FTP Log 檔案(AD) | 已合併(!9) |
| `feature/netops-b2-kb` | 知識庫 | 已合併(!10) |
| `feature/netops-b2-logs` | PA Log 明細查詢與匯出(工作模式) | 已合併(!11),測試區驗證通過 |

其他類型 log 的**匯入**放在 b2-pa(FTP Log 檔案頁同時列 TRAFFIC 與其他類型目錄),總覽 API 在 b2-ad。

**狀態:完成(2026-11-03,!8–!11 合併並部署測試區)**。四批都以同一批假 log 與舊版 `server/lib` 比對一致(`SUMMARY_VERSION` = 4);模組只經 `infra/store` 讀寫;每批都經 `security-auditor`、`code-reviewer` 審查並修正(含兩個 High:IP 萬用字元 ReDoS、知識庫標籤換行偽造記錄人);`backend/` 從未相依 `mssql`、`activedirectory2`、`jsonwebtoken`(只在舊版根目錄 `package.json`,D12 不動)。後續修正:!20(DELETE 在 OpenAPI 宣告 204)、FTP 錯誤訊息不外露主機(!22,待合併)。行為規格見 `docs/Gherkin/`(!18)。

**完成條件**:以同一批假 log 比對舊版與新版摘要完全一致(`SUMMARY_VERSION` 不變);模組內沒有直接讀寫資料檔;`security-auditor`、`code-reviewer` 審查完成;不再相依 `mssql`、`activedirectory2`、`jsonwebtoken`。

## F1 前端框架與畫面改寫

依 [UI-GUIDE.md](UI-GUIDE.md)(D5):

1. **框架**:`frontend/` 從入口網框架複製(TypeScript、`src/ui/`、外框、`base: '/netops/'`、`@giganexus/web-kit`),換上工程藍主題色,先跑通空頁與權限。
2. **畫面**:由低風險到高風險逐頁改寫,每頁對照舊版功能:FTP Log 檔案 → 明細查詢 → AD 事件總覽 → 安全事件 `feature/netops-f1-pa-events` → 流量總覽 → 知識庫。
3. **收尾**:移除 `Login.vue`、`SyncLogin.vue`、`stores/token.js`、舊配色系統與 Element Plus、Tailwind。

- **不改寫**(D17):`PaAsk.vue`、`AiAnalysis.vue`、`TranslateBox.vue`,以及知識庫頁的語意搜尋與自動學習區塊。(已由 D23 取代,於 A1 改寫;`TranslateBox` 與「請 AI 記錄」依 2026-11-09 決定不搬,D25)
- 頁面依權限顯示;寫入(`POST` / `PUT` / `DELETE`)經 web-kit 帶 CSRF,下載(`GET`)經 web-kit、不需 CSRF,都不帶 Bearer。
- 無權限導回 `/?denied=netops`。
- Veeam、舊版 AI 問答改一般連結(D11、D18)。

**狀態:完成**(2026-11-03 開 MR,2026-11-04 全部合併進 `develop`)。① 框架 `feature/netops-f1-frame`(!6,已合併);② 畫面逐頁,每頁一個堆疊 MR:FTP Log 檔案 !12 → AD 事件總覽 !13 → 安全事件 !14 → 流量總覽 !15 → Log 明細查詢 !16(PA 工作模式、AD)→ 知識庫 !17;③ 收尾 !19:只清 `frontend/` 的佔位頁;舊版 `src/`、`server/`、Element Plus / Tailwind 依 D12、D18 保留到舊版停用(UI-GUIDE §4)。全部頁面串接後端(B2 各批已合併),AI 功能改連結到舊版(D17)。

**完成條件**(以本機假 Gateway 驗證;測試區於 D1 驗證時用真實帳號再看一次):`netops-admin`、`netops-viewer` 與無權限帳號各自看到正確畫面;舊版功能逐頁對照無遺漏;四種風格組合 × 1440px / 375px 都用瀏覽器看過;`vue-tsc` 通過;`frontend/` 不相依 `element-plus`、`tailwindcss`;無寫死 `/` 開頭的資源路徑。

## D1 測試區部署

- Gateway:`/netops/` Nginx location、`gw.app` 登記(跨 repo)。
- giga-observe:拓樸與 ingest Key。
- NetOps:CI 加上 SPA、`gateway-rbac.yaml`、其餘機密腳本(使用者執行)。路由由服務啟動時自動註冊為草稿(B0),不另寫 `gateway-routes.yaml`(`apply` 會把已發佈路由打回草稿)。
- 容器內驗證 FTP;知識庫 NAS 備份(Q3)。

**狀態:完成(有未驗項目)(2026-11-04)**。Gateway !20、!21,giga-observe !3,NetOps !24–!26 合併並部署測試區;驗收報告見 `docs/archive/test-reports/2026-11-04-d1-uat.md`(!27)。未驗:Log 明細查詢的送出 / 結果 / 取消 / 匯出(測試區要先分析一個 TRAFFIC 檔,寫入操作需使用者同意)、安全事件頁無資料時的重驗(!26)、知識庫備份還原;移到 D2 開頭(HANDOFF「2026-11-04 收工」)。指派 `netops-*` 角色前,`gw-super-admin` 要先補 `netops.*`(Gateway !21,DEPLOYMENT §3.5.1)。原合併順序:Gateway !20(Nginx `/netops/`、`deploy/gateway-apps.yaml`)→ giga-observe !3(拓樸 `netops-web`、`netops-api`、FTP、資料目錄)→ NetOps !24(合併前在主機 2 執行 `host2-set-secrets.sh` 建 ingest Key、`host2-setup-kb-backup.sh` 建 NAS 目錄)→ 套用 `gateway-apps.yaml` → GigaItApp 指派測試帳號。各 MR 的前後步驟與驗證寫在 MR 描述。

| 項目 | 做法 |
| --- | --- |
| SPA | `deploy-web-test`:`spa-netops` 映像以一次性容器發佈到 `gw_www/netops`(同 GigaItApp、giga-Portal),冒煙測試確認 `/netops/` 回本系統 index.html |
| 畫面權限 | `deploy/gateway-rbac.yaml`(ARCHITECTURE §5),`rbac-test` 每次 develop 套用;套用前檢查只動 `netops.*` / `netops-*`;角色不指派成員(D15) |
| 應用切換 | `gw.app` 由 Gateway `deploy/gateway-apps.yaml` 登記,Gateway 負責人手動套用 |
| 監控 | giga-observe ingest Key(服務 `netops-api`),由 `host2-set-secrets.sh` 建立;前端 `installMonitor({ app: 'netops-web' })` |
| 知識庫備份(Q3) | `netops-kb-backup` 每天 2 點打包 `knowledge/` 到 NAS `docker-folder/giga-netops/<區>`,核對檔數、`.sha256`、保留 30 份;沒有標記檔不寫入 |

**完成條件**:`develop` 合併後 CI 部署成功;瀏覽器走完登入、總覽、明細、知識庫;架構觀測看得到心跳與紀錄。

## D2 驗收與切換

**狀態(2026-11-16)**:第 2 步**第一段完成**(正式區 `netops-api`、`/netops/`、redis、kb-backup 上線;`NETOPS_PA_PIPELINE=0`、`NETOPS_AI_SOURCE=ftp`、`FTP_SYNC_MINUTES=60`,FTP 目錄沿用 `server/.env.example` 預設值,需求方確認;預設 `netops-admin` 四人;`main` = 正式區新版,舊版 IIS 在標籤 `legacy-iis`)。主機 3 腳本是 `deploy/host3-set-secrets.sh`、`host3-set-clickhouse-secrets.sh`、`host3-set-pa-secrets.sh`(下列「`host2-set-pa-secrets.sh`(主機 3 對應腳本)」即 `host3-set-pa-secrets.sh`)。第 3–5 步與第二段(C6)未完成。

1. 使用者在測試區驗收。
2. 正式區部署,發佈路由;負責人在 GigaItApp 指派 `netops-admin`、`netops-viewer`(D15)。部署前**確認正式區 FTP 目錄**:測試區 `FTP_LOG_DIR=/my-data` 寫在 CI `deploy-api-test`(TRAFFIC 不在 FTP 根目錄);正式區的 `FTP_LOG_DIR`(與 `FTP_ROOT`、`FTP_AD_DIR`、各類型目錄)要對照舊版 IIS 實際使用的值,由負責人確認後寫進正式區的 `netops.env` 或部署設定,不要沿用預設值 `/`。
   - **正式區發佈 A1、R1 路由草稿**:`netops-api` 啟動時只註冊為草稿,沒發佈前畫面顯示「功能尚未啟用(路由未發佈)」(測試區 2026-11-09 驗收 §3.1、§4.4)。要發佈的:`netops.ai.*`、`kb/semantic-search`、`kb/vector-*`、`kb/ip-learning*`、`pa-live/*`(串流 `pa-live/stream` 逾時 60000 ms;`pa-live/collector-control` 在正式區回 403,可以不發佈)。
   - **API Key 改用專用帳號**:目前 API Key 由管理員帳號 `netops` 產生,這個帳號也能登入 Web UI 並 Commit(2026-11-10 確認;角色 `netops` 的 XML API 只開 Operational Requests、Log)。正式區前請網通另建只開 XML API(Operational Requests、Log)、不開 Web UI / CLI 的帳號,用它重新產生 API Key,再用 `deploy/host2-set-pa-secrets.sh`(主機 3 對應腳本)更新機密並以 `NETOPS_PA_RECREATE=1` 重建 `netops-pa`。
   - **正式區 PA-560 管理介面要換成公司 CA 簽發的憑證**:正式區不能用 `PA_TLS_INSECURE`(`netops-pa` 啟動會失敗);測試區目前用出廠自簽憑證 + `PA_TLS_INSECURE=1`。換好後以 `PA_CA_FILE` 指定公司 CA(PA-FORWARDING-SPEC 附錄 F)。
   - **正式區開好接收後,請網通對 Syslog Server Profile 再 Commit 一次**:PA-560 連 Syslog TCP 失敗後(System log `syslog connection failed … error: 110`)不會自動重試,接收若晚於 PA-560 的 Commit 開好,TRAFFIC 會一直進不來(2026-11-10 測試區實測;PA-FORWARDING-SPEC E 節、附錄 F.3 第 7 步)。核對:即時監控的 TRAFFIC 排行與即時 log 有資料。
   - 角色節點:`rbac-prod` 套用 `gateway-rbac.yaml` 後,`netops.pa-live.manage`(測試區收集器開關)也會出現在正式區的 `netops-admin`;正式區 API 回 403、畫面不顯示按鈕,不影響使用。
3. 關閉舊版知識庫寫入與外部 IP 自動學習,全部複製資料(D14),核對檔數;舊版繼續同步 FTP(D18)。關閉寫入的做法在這步之前確認。
4. 新舊期間總覽數字核對後,通知使用者改用新網址;AI 問答與分析繼續用舊版(D18)。
5. 在 `main` 打標籤保留舊版程式。舊版 IIS 運作到 A1 完成才停用,也作為回滾。

**完成條件**:正式區可用;舊版知識庫停止寫入、AI 功能仍可用;文件、架構資料與甘特圖更新。

---

> 以下 S0、A1、R0–R2 為 2026-11-04 新增,架構與細節見 [PA-LIVE-PLAN.md](archive/PA-LIVE-PLAN.md)。順序以甘特圖為準;S0 是 A1 與 R1 的共同前提。

## S0 串流驗證

1. `netops-api` 加一支 SSE 驗證路由(heartbeat 每 15 秒),經 Nginx 與 BFF 在測試區連線超過 5 分鐘。
2. 確認不被緩衝、不因 60 秒閒置逾時中斷、斷線可重連、不累積斷路器失敗。
3. 需要改 Gateway 設定時,先說明並取得同意(Gateway repo)。

**完成條件**:測試區 SSE 連線 5 分鐘以上穩定;或確認不可行、改用輪詢並記錄原因。

**狀態:完成(2026-11-05)**。測試區驗證全部通過:單一連線 375 秒不中斷、心跳間隔最大 15.0 秒、斷線後以 `Last-Event-ID` 重連序號接續、BFF 與 `netops-api` 沒有逾時或斷路器紀錄(報告 §3)。A1、R1 依報告 §3.6 實作,不需輪詢。原狀態說明:`GET /api/netops/pa-live/stream-test`(`netops.ping.read`,`x-timeout-ms: 60000`,心跳 15 秒,回 `X-Accel-Buffering: no`)與驗證腳本 `backend/scripts/sse-probe.mjs` 已完成(`feature/s0-sse`)。檢查 Gateway `develop` 後判定**不需改 Gateway**:Nginx 依回應標頭關閉緩衝、`proxy_read_timeout` 與 BFF undici `bodyTimeout` 都是閒置時間、BFF 串流轉送且斷路器只計標頭前的失敗(細節與測試區驗證步驟見 `docs/archive/test-reports/2026-11-05-s0-sse.md`)。合併部署、發佈路由後依報告 §3 驗證。驗證完成後由需求方在 GigaItApp 停用驗證路由 `netops.pa-live.stream-test`(程式留在 repo 當 A1、R1 的範本)。

## A1 AI 搬移

1. 替舊版 AI 核心(`evidence.js`、`llm.js`、`vector.js`、`iplearn.js`)補測試基準,再搬進 `backend/`(D4,`refactor-assistant`)。
2. 設定改連 `10.10.130.46`(`LLM_URL`、`LLM_MODEL`、`EMBED_URL`);Qdrant 依 PA-LIVE-PLAN P6 定案(沿用舊版 `NetOpsKb`)。
3. API 補 `x-permission`、`x-gherkin`;`gateway-rbac.yaml` 加 AI 權限;前端加回 AI 分析、問答、語意搜尋、外部 IP 自動學習。翻譯與整理筆記依 2026-11-09 決定不搬(ARCHITECTURE D25、[AI-FEATURE-INVENTORY.md](archive/AI-FEATURE-INVENTORY.md))。
4. 確認主機 2、3 容器可連 AI 主機與 RDAP;測試區驗收。
5. 正式區上線後停用舊版 IIS(`main` 已打標籤)。

**完成條件**:新版 AI 功能與舊版一致並通過驗收;舊版 IIS 停用;文件、架構資料與甘特圖更新。

**狀態:測試區完成(2026-11-09)**。!34–!36 合併,翻譯與整理筆記不搬(D25);測試區驗收見 `docs/archive/test-reports/2026-11-09-a1-r1-uat.md`(!44、!45、!47)。主機 3 容器到 AI 主機(`.46` / `.45` 的 8080、8081、6333)與 5 個 RDAP 登記處已實測可連(2026-11-09)。剩下:正式區發佈路由(D2 第 2 步)、舊版 IIS 停用(D2 第 5 步)。

## R0 即時監控前置

1. 網通提供 PA-560 管理 IP、PAN-OS 版本,建立唯讀管理角色與 API Key、HTTP 與 Syslog Server Profile(P1、P2)。
2. ~~量 log 量與主機記憶體(P3)~~:2026-11-04 完成,見 PA-LIVE-PLAN §5。
3. ~~接收 port 與 Python 在 Gateway 文件登記(P4)~~:Gateway MR 已開;網通放行 `netops-pa` → PA-560 `:443` 與 PA-560 → 51293 / 51294。
4. 機密(API Key、HTTP 接收 Token)寫成腳本交給使用者在主機執行。
5. 轉送設好後核對實際每秒筆數與管理平面 CPU,必要時調整 PA-LIVE-PLAN §5 的保留時間。

**完成條件**:P1–P7 定案(P3–P7 已於 2026-11-04 定案);網路放行;轉送量核對寫回 PA-LIVE-PLAN §5。

**狀態:完成(2026-11-10)**。PA-560 `10.10.115.35`(PAN-OS 12.1.7-h3)唯讀 API Key、HTTP Server Profile `netops-http`(51293)、Syslog `netops-syslog`(51294,TRAFFIC)、Log Forwarding Profile `netops-forward` 套用 155 條規則(`docs/archive/test-reports/2026-11-10-pa560-forwarding.md`,!49);主機 2 portproxy 51293 / 51294 與防火牆只放行 `10.10.115.35`。實測 TRAFFIC 約 107–117 筆/秒,已寫回 PA-LIVE-PLAN §5。

## R1 即時監控(唯讀)

1. `pa-collector/`:SDK 輪詢寫快照與心跳;HTTP(其他類型)與 Syslog(TRAFFIC)接收,寫 Stream 與每分鐘統計;依 D21 修剪(TRAFFIC 明細 1 小時、統計 1 天;其他 2 天)。
2. `netops-redis` 加入 Compose 與 CI(測試區先;`maxmemory` 2 GB、RDB)。
3. `netops-api`:`infra/redis`、`modules/pa-live`(快照、排行、log、SSE),補 API.md、OpenAPI、Gherkin。
4. 前端「即時監控」頁;`gateway-rbac.yaml` 登記節點與權限。
5. 測試區驗收後上正式區;上線一週觀察 Redis 用量並檢討保留時間。

**完成條件**:即時監控頁在兩區可用;收集器停止時畫面明確顯示;Redis 用量在上限內;文件、架構資料與甘特圖更新。

**狀態:測試區完成(2026-11-10)**。!37–!40、!46、!48、!51、!56、!57 合併並部署測試區;驗收報告 `docs/archive/test-reports/2026-11-09-a1-r1-uat.md`、`2026-11-10-pa-live-uat.md`(!50、!59)全部項目通過:輪詢、HTTP 與 Syslog 接收、測試區收集器開關(D26)、排行 5 / 15 / 60 分鐘、即時 log 與篩選、暫停、5 分鐘重連以 `Last-Event-ID` 接續、串流每人 3 條上限、Redis `MINID` 修剪(TRAFFIC 1 小時穩態約 291 MB,離 2 GB 上限遠)。已知限制:TRAFFIC 量大時即時 log 依設計捨棄一部分並標示 `dropped` / `skipped`(!57 已提高上限,PA-LIVE-PLAN §8);登出後換發回 403 屬 Gateway web-kit(`docs/archive/test-reports/2026-11-10-refresh-403.md`,未排程)。剩下:正式區上線(D2 第 2 步:發佈 `pa-live/*`、PA-560 換公司 CA 憑證、主機 3 portproxy 與防火牆、接收開好後請網通再 Commit Syslog Profile)與上線一週觀察 Redis 用量;長期保存與查詢改由 C0–C6 處理。

---

> 以下 C0–C6 為 2026-11-10 新增,**需求方 2026-11-10 核准**(「全部照建議」;ARCHITECTURE §3.1 D27–D33、手冊 §12 CQ1–CQ14)。架構、DDL 與範例程式見 [PA-LOG-CLICKHOUSE-GUIDE.md](PA-LOG-CLICKHOUSE-GUIDE.md)。順序以甘特圖為準;C4 與 C5 可平行。各階段的外部前置條件沒完成前,不開工該階段。

**負責人**:Claude 寫程式、測試、文件;**需求方**核准、執行含機密的主機腳本、合併 MR、對外聯絡;**網通**改 PA-560;**IT / NAS 管理者**處理 NAS 空間與主機資源。

## C0 外部前置事項(已核准,進行中)

決策已在 2026-11-10 核准並寫回文件(ARCHITECTURE D27–D33、AGENT §0 / §2 / §7.2、手冊 §12)。剩下要由需求方去找網通與 IT 處理的事:

| # | 誰 | 做什麼 | 卡住哪個階段 | 對應決策 |
| --- | --- | --- | --- | --- |
| E1 | 需求方 → **FTP 管理者 / IT** | 問 FTP `10.10.130.66` 上的 PA log(`/my-data` 等目錄)**保留多久**、會不會自動刪 **已回覆(2026-11-13):保留 10 天,需求方排程自動刪除**;長期原始 log 只靠 C4 Parquet 歸檔(E2 必申請) | C4(決定歸檔原始 log 還是只歸檔彙總) | CQ3 |
| E2 | 需求方 → **IT / NAS 管理者** | E1 的答案不夠長時,申請 NetOps 歸檔空間:**一年 150 GB**(需求方 2026-11-16 決定維持 150 GB / 年;原始 log Parquet 至少 1 年,2026-11-16 重估平常量 51–64 GB / 年,其餘保留給尖峰日與成長);現有 `docker-folder` 只剩 18 GB | C4 | CQ3、CQ12 |
| E3 | 需求方 → **網通** | PA-560 的 Syslog Custom Log Format(TRAFFIC)與 HTTP Payload(威脅類)**加 `$seqno`、`$sessionid`**,然後 Commit;改完回報實際變數名稱(PAN-OS 12.1.7-h3) | C2 | CQ9 |
|  |  | **E3 結果(2026-11-10 完成)**:需求方在 PA-560 把 `,"seqno":"$seqno","sessionId":"$sessionid"` 加到 Syslog `netops-syslog` 的 Traffic 格式與 HTTP `netops-http` 的 Threat、URL、Data、Wildfire Payload 並 Commit(變數名稱與文件相同)。主機 2 抓封包:51294 與 51293 都帶到值(例:seqno `7688588907462574142`、sessionId `288580`),TRAFFIC 持續接收。PA-FORWARDING-SPEC B.3、C.2 已更新;Decryption / GlobalProtect / User-ID 沒有加 |  |  |
| E4 | 需求方 → **網通** | NetOps API Key 的管理角色**加 XML API「Log」權限**;先在離峰手動試查 3–5 次(單一 IP、15 分鐘、500 筆),看 `show system resources` 的管理平面 CPU,給一個可接受的門檻 | C5 | CQ6 |
|  |  | **E4 結果(2026-11-10 完成)**:需求方在 PA-560 Admin Role `netops` 的 XML API 加開 Log(其他維持只有 Operational Requests)並 Commit。上班時段 15:40 從主機 2 `netops-pa` 容器試查 3 次(TRAFFIC、單一 IP `10.10.130.124`、15 分鐘、`nlogs` 500):每次 1.5 秒、109–117 筆,管理平面 CPU 查詢前後與查詢中都在 3.0–6.2%,沒有上升。**門檻**:維持 C5 的上限(15 分鐘、500 筆、逾時 60 秒、全域一次一個);送出前取樣管理平面 CPU,**超過 50% 不送、回 429**;較大範圍(1–24 小時)在 C5 開發時再實測,實測前不放寬 |  |  |
| E5 | 需求方 → **IT**(主機 3) | 正式區上線前確認主機 3 資源:WSL `ext4.vhdx` 在哪個磁碟、剩餘空間(要預留 20 GB;2026-11-16 重估穩態約 8–9 GB,見下方「容量重估」);記憶體不夠時能否把 WSL 加到約 10 GB(要重啟 WSL,舊系統一起中斷,要排時間)或改放其他主機 | C6(C1 實測後再確認數字) | CQ2 |
| E6 | 需求方 | 同意 C1 在主機 2 測試區新增 `netops-clickhouse` 容器(記憶體上限 1.5 GB、TTL 3 天)——**2026-11-10 同意,C1 已完成(!62)** | C1 | CQ2 |

**E6 已同意(2026-11-10)**。C1 實測後的建議數字(`docs/archive/test-reports/2026-11-10-clickhouse-c1.md` §8):**E2** 原始 log Parquet 一年約 80–122 GB,申請 **150 GB / 年**(只歸檔每小時彙總約 0.1 GB / 年);**E5** 主機 3 vhdx 所在磁碟預留 **20 GB**、ClickHouse 容器上限 **2 GB**,不必先加大 WSL。**【2026-11-16 重估:E2 維持 150 GB / 年(需求方決定)、E5 維持 20 GB,見下一段】**FTP `/my-data` 目前只看得到 25 天(2026-10-16 起,`2026_10_19` 缺檔),E1 仍要 FTP 管理者確認保留規則。

**容量重估(2026-11-16,以 PA `interzone-default` 轉送後的 TRAFFIC 量計)**:驗收發現 PA 預設規則 `interzone-default`(Deny)沒套 Log Forwarding,ClickHouse TRAFFIC 只有 FTP 的約一半;需求方 2026-11-16 11:30 改套 `netops-forward`(PA-FORWARDING-SPEC D.1、G11),11:31 起收得到。TRAFFIC 每天約由 **350 萬增為 730 萬筆(×2.1)**,與 FTP 11/14、11/15 的 729 萬、712 萬筆相符。

| 項目 | 計算式 | 結果 |
| --- | --- | --- |
| ClickHouse TRAFFIC 每天 | 730 萬筆 × 20.6 bytes(C1) | **約 143 MiB / 天**(C1 設計值 205 MiB、×0.70) |
| TRAFFIC 30 天(正式區 TTL) | 143 MiB × 30 | 4.2 GiB |
| 威脅類 90 天 | 未實測,沿用估算(威脅類不變) | 0.3–1 GB |
| App 彙總 13 個月 + 來源彙總 90 天 | App 70 KiB × 2.1 × 395 天 ≈ 58 MiB;來源 (180 + 60) KiB × 2.1 × 90 天 ≈ 44 MiB | 約 0.1 GB |
| 熱力圖 5m 1 年、1h / 1d 5 年、`detect_alerts` | VIZ-RULES-DESIGN §7.1:< 50 MB + < 30 MB + < 0.4 GB | 約 0.5 GB |
| 穩態資料合計 | 4.2 + (0.3–1) + 0.1 + 0.5 | 5.1–5.8 GB |
| **E5 磁碟** | 合計 × 1.5(合併暫存、系統 log) | **約 8–9 GB**;若 TRAFFIC 回到 C1 尖峰 1,743 萬筆 / 天持續(10.8 + 1 + 0.1 + 0.5 = 12.4 GB × 1.5)約 19 GB → **建議維持預留 20 GB**,容器上限 2 GB 不變 |
| Parquet 每天 | 730 萬筆 × 19.2 bytes | **約 140 MB / 天**(C1 實測 200 MB / 天) |
| Parquet 一年 | 140 MB × 365 = 51 GB,加威脅類約 2 GB(估)= 53 GB,× 1.2 緩衝 | **約 64 GB**(C1 尖峰持續情境 122 GB) |
| **E2 NAS** | 平常量 51–64 GB / 年;其餘保留給尖峰日(10 月 1,743 萬筆 / 天,約為平常 2.4 倍;持續尖峰 122 GB)與成長 | **維持申請 150 GB / 年**(需求方 2026-11-16 決定) |
| 現有 NAS 18 GB | 18,000 MB ÷ 140 MB | 約 128 天 |

- **這是依 11/14、11/15 對帳數字(FTP 729 萬、712 萬筆)推估**;`interzone-default` 轉送後 ClickHouse 的實際每天筆數與磁碟,待 **11/17 起**對帳與 `system.parts` 實測確認(測試區 TTL 3 天可直接量),實測後由需求方決定是否調整這兩個數字。
- 重估後的每天筆數(730 萬)**低於 C1 設計值**(平均 1,140 萬、尖峰 1,743 萬;那是 FTP 10/16–11/10 的平均,含 10/22–10/27 偏高的日子),所以平常量比原估低,E2 維持 150 GB 的差額留給尖峰日與成長、E5 維持 20 GB,不需要加大;「×2.1」是相對於轉送不完整時的 ClickHouse 實際寫入量(約一半)。
- 決策編號不變(CQ2、CQ3、CQ12);只改數字與說明。

**完成條件**:E1–E6 都有結果並寫回本節;E1 決定 CQ3 的分支後更新 ARCHITECTURE D30 狀態。

## C1 POC 與容量實測(已核准)

1. 測試區起 `netops-clickhouse`(記憶體上限 1.5 GB、TTL 3 天)。
2. 從 FTP 匯入**一整天** TRAFFIC,量壓縮後大小、匯入時間、Parquet 每天大小。
3. 跑總覽、Top N、明細、冷查詢的代表查詢,記錄回應時間與記憶體;確認 `IPv6` 的 skip index 與 Parquet 讀回條件、低記憶體設定名稱。

**前置**:E6。**負責人**:Claude;需求方同意與合併。**完成條件**:手冊 §4 的估算換成實測值;主機 2 測試區其他服務沒有受影響。

**狀態:完成(2026-11-10,!62 合併)**。報告 `docs/archive/test-reports/2026-11-10-clickhouse-c1.md`:一天 1,043 萬筆(FTP CSV 6.55 GB)匯入 228 秒,ClickHouse **205 MiB / 天(20.6 bytes / 筆)**、Parquet **200 MB / 天**;總覽與 Top N 查彙總表 7–119 ms,一天明細 30–284 ms,冷查詢(NAS)0.1–1.3 秒;記憶體最高 479 MiB(上限 1.15 GB),WSL available 最低 2.5 GB,其他服務沒有受影響。`dst` 用 `bloom_filter`、網段查詢用 `BETWEEN`。`netops-clickhouse`(26.3.62.3)、`deploy/clickhouse/`(設定、DDL、`apply-schema.sh`)、CI 啟動與建表進 develop;**合併前需求方在主機 2 執行 `sudo sh deploy/host2-set-clickhouse-secrets.sh`**。手冊 §4 已換成實測值。

## C2 寫入管線(已核准)

1. `netops-ingest`:consumer group 讀 `netops:pa:log:{type}`、每 3–5 秒批次寫入、成功才 ACK、啟動時偵測缺口、心跳。不過濾雜訊(CQ8)。
2. DDL 與 migration(依 `GW_ENV` 套 TTL:測試區 2–3 天;正式區 TRAFFIC 30 天、威脅類 90 天)、三個 ClickHouse 帳號、機密腳本(使用者執行)、Compose、CI。
3. `pa-collector/` 欄位加 `seqno`、`sessionid`(CQ9),PA-FORWARDING-SPEC 同步更新。

**前置**:C1;E3(網通改轉送格式)。**負責人**:Claude 寫;需求方執行機密腳本、合併;網通改 PA-560。**完成條件**:測試區連續 3 天每小時筆數和 Redis 接收計數差 < 0.5%;重啟不漏、重複有修正;Redis 記憶體在上限內。

**狀態:測試區運作中(2026-11-11 起);連續 3 天核對報告待補**(報告 §5)。!67(收集器 `seqno`、`sessionId`)、!68(`netops-ingest`、migration 001 / 002、`netops-ch` 網路、CI)已合併,pipeline 830;網通已對 `netops-syslog` 再 Commit。第一次核對(報告 `docs/archive/test-reports/2026-11-10-clickhouse-c2.md` §4):Stream 涵蓋範圍內 TRAFFIC 差 0.004%、威脅類 0%,無缺口、無重複,記憶體在上限內;連續 3 天每小時核對補在 §5。需求方決定(2026-11-11):Redis ACL、`netops_writer` 縮權限都不做。

## C3 查詢切換(已核准)

1. `netops-api` 新增 `infra/clickhouse`(唯讀帳號、`query_params`)。
2. 流量總覽、安全事件、Top N 改查每小時彙總 + Redis 快取(CQ11);Log 明細 ≤ 30 天改查 ClickHouse(工作模式,D6)。
3. FTP 每日對帳(每小時筆數)與補漏;**並行 2 週後**切換明細來源(CQ10);API.md、OpenAPI、Gherkin。

**前置**:C2。**負責人**:Claude;需求方驗收。**完成條件**:與 FTP 摘要數字誤差 < 0.5%;一天範圍明細 < 10 秒;並行對帳 2 週無未處理缺口。

**狀態:測試區完成(2026-11-12,!71–!73、!76;日期區間 !77)**。剩驗收:總覽數字與 FTP 對帳誤差 < 0.5%、一天範圍明細 < 10 秒、每日對帳持續運作(HANDOFF「2026-11-13」)。原第 1 批 `feature/clickhouse-c3-query`:`netops-api` 唯讀查詢(`infra/clickhouse/reader.ts`,帳號 `netops_reader`)、總覽 / 篩選選項 / 安全事件加 `source`(ftp / clickhouse / auto,設定 `NETOPS_PA_OVERVIEW_SOURCE` 預設 auto)、Redis 快取 60 秒;排行改由 ClickHouse 每小時摘要提供(ARCHITECTURE D42;彙總表只涵蓋 App、區域、來源 IP,不新增表)。第 2 批 `feature/clickhouse-c3-detail`:Log 明細加 `source`(ClickHouse ≤ 30 天,設定 `NETOPS_PA_DETAIL_SOURCE` 預設 ftp)。第 3 批 `feature/clickhouse-c3-reconcile`:每日對帳(`netops-api`,FTP 摘要 vs ClickHouse 每小時彙總,0.5% 門檻,每天 06:00 對帳前 3 天)與手動補漏(`netops-ingest` 只補缺的 seqno);API.md §5.3。驗收(誤差、明細秒數)等 C2 觀察完成後做。

**2026-11-11 晚上需求方改決定(ARCHITECTURE D43)**:不並行 2 週,查詢全部改用 ClickHouse(`feature/clickhouse-c3-ch-only`):總覽、安全事件、Top N、Log 明細只查 ClickHouse,超過保留期限回 `NETOPS_PA_OUT_OF_RETENTION`;FTP 只做每日對帳(01:00 起,自己同步分析 FTP)與補漏。完成條件「並行對帳 2 週無未處理缺口」改為「每日對帳持續運作、缺口可補」;誤差 < 0.5%、一天範圍明細 < 10 秒照舊。AI 分析 / 問答改用 ClickHouse 列為後續。前端日期改單一區間欄位(`feature/netops-date-range`)。

## C4 冷歸檔(已核准;X1 = A 歸檔原始 log)

1. 每天 02:30 匯出前一天 Parquet(本機暫存 → NAS `/mnt/nas-docker/giga-netops/{env}/pa-archive/YYYY/`)、SHA-256、manifest、重試到 D+25。歸檔原始 log 或只歸檔每小時彙總,依 E1 的結果(CQ3)。
2. ClickHouse 唯讀掛載歸檔目錄,冷查詢(工作模式,最多 7 天)。

**前置**:C2;**E1(FTP 保留期限)**,需要時 E2(NAS 空間);NAS 目錄與標記檔。**負責人**:Claude 寫;IT / NAS 管理者處理空間;需求方建目錄。**完成條件**:連續 7 天歸檔成功、雜湊核對通過;`file()` 查得到 7 天前資料;拔掉 NAS 時寫入不受影響、恢復後補歸檔。

**狀態:測試區完成(2026-11-13,!80;腳本誤報修正 !83)**,需求方已執行 `host2-setup-pa-archive.sh`;第一次歸檔 2026-11-14 02:30,完成條件(連續 7 天、7 天前可查、拔 NAS)觀察中。原說明:`netops-ingest` 每天 02:30 起匯出前一天的 TRAFFIC 與威脅類 Parquet(本機暫存 → NAS `pa-archive/YYYY/`、SHA-256、ClickHouse 讀回列數核對、`.sha256`、manifest 表 `netops.pa_archive_manifest`,migration 004);失敗每小時重試到資料被 TTL 刪除前,D+25(測試區 D+2)心跳 `archiveState=late`;歸檔後來源列數變了(補漏、去重)自動重新歸檔;保留期限 `NETOPS_ARCHIVE_KEEP_DAYS`(測試區 14 天;正式區 0 = 不刪或至少 366)。冷查詢:V-a 時段明細冷路由(`netops_cold`、`file()`、最多 1 天、30 秒同步否則工作、全系統 1 個、缺歸檔 404)。測試區用現有 `docker-folder`(剩約 18 GB);**需求方步驟**:執行 `deploy/host2-setup-pa-archive.sh` 建目錄與標記檔。正式區要等 E2(NAS 空間),之前 `NETOPS_ARCHIVE_ENABLED=0`。完成條件(連續 7 天、7 天前可查、拔 NAS)在測試區觀察後補報告。

## C5 PA 精準查詢(已核准)

**狀態:測試區部署完成(2026-11-13,!79)**;測試區預設關閉,**PA-560 實機小範圍實測待做**(單一 IP、15 分鐘、看管理平面 CPU,網通在旁觀察)。熱力圖 / 儀表板的「查詢即時連線」按鈕等 V-b1(!78)合併後再接(`useLivePaQuery` 改用 `usePaQuery`)。

1. `netops-pa` 查詢執行者(視窗 ≤ 15 分鐘、`nlogs` ≤ 500、逾時 60 秒、全域鎖;送出前管理平面 CPU > 50% 不送,E4 結果)。
2. `netops-api` 送出 / 結果 API(冷卻、429)、權限 `netops.pa-query.read`、按鈕節點 `netops.pa-live.query`,**只給 `netops-admin`**(CQ7);即時監控頁加按鈕;Session Browser。

**前置**:C3;**E4(網通開 Log 權限並離峰試查,給管理平面 CPU 門檻)**。**負責人**:Claude 寫;網通改角色並觀察;需求方驗收。**完成條件**:上限無法繞過;同時第 2 個請求回 429;viewer 呼叫回 403;執行時管理平面 CPU 在網通門檻內;結果與 PA Monitor 一致。

## C6 正式區上線(已核准)

**狀態(2026-11-16)**:**第一段完成**(`netops-api`、`/netops/`、`netops-redis`、`netops-kb-backup`;`NETOPS_PA_PIPELINE=0`,AI 走 FTP、`FTP_SYNC_MINUTES=60`;NetOps !104、!105,Gateway !26、!27;HANDOFF「2026-11-16 正式區第一段上架完成」)。**第二段**(ClickHouse、`netops-ingest`、`netops-pa`)照 `deploy/RUNBOOK-prod.md` §4,只改 `netops.env` 開關(`NETOPS_PA_PIPELINE=1`)與機密,不改程式;前提 E5、專用帳號 API Key、PA 憑證,未完成。CI `deploy-prod` 依 `NETOPS_PA_PIPELINE` 決定是否啟動第二段容器,並傳 `apply-schema.sh prod` 建正式區 TTL。主機 3 腳本:`deploy/host3-set-secrets.sh`、`host3-set-clickhouse-secrets.sh`、`host3-set-pa-secrets.sh`。

1. 主機 3 依 E5 的資源部署;確認舊系統 port 不受影響。
2. 上線一週觀察記憶體、磁碟、歸檔;一個月後看雜訊佔比(CQ8);依 CQ10 降級 FTP。
3. 其他 repo 文件與架構資料(手冊 §10.5,跨 repo 先取得同意)。

**前置**:C2–C5 測試區驗收;**E5(主機 3 資源)**。**負責人**:Claude;需求方部署與合併;IT 處理主機資源。**完成條件**:正式區可用;`npm run arch:check` 通過;文件與甘特圖更新。

---

> 以下 V-a–V-d 為 2026-11-11 新增(需求方 2026-11-11 提出,V1–V10 已決定;規劃 !70 已合併,待決 X1–X16 需求方 2026-11-11「全部照建議」,只剩 X11 網段清單待提供)。決策見 ARCHITECTURE §3.2 D34–D41,設計(DDL、API、規則、元件介面、資源估算、待決 X1–X16)見 [VIZ-RULES-DESIGN.md](archive/VIZ-RULES-DESIGN.md),Gemini 的工作範圍與驗收見 [HANDOFF-GEMINI-VIZ.md](archive/HANDOFF-GEMINI-VIZ.md)。順序以甘特圖為準;V-a 之後 V-b 與 V-c 可平行。

**負責人**:**Claude** 寫資料層、API、規則引擎、前端邏輯層(`api/`、`composables/`、路由、權限)、ECharts 基底與元件介面、測試、文件;**Gemini** 做頁面組裝、元件畫面、動畫、元件測試與測試報告(工作區 AGENT §7;禁止事項照 AGENT「AI 分工」);**需求方**審核、提供網段清單與白名單、合併 MR、驗收、調規則門檻;**網通**確認 App-ID 名稱(X12)。

## V-a 熱力圖資料層

1. DDL:`pa_heat_5m` / `_1h` / `_1d`(AggregatingMergeTree)與 6 個物化檢視;TTL 佔位符(正式區 1 年 / 5 年 / 5 年,測試區 3 天)加進 `apply-schema.sh`;`migrations/003`:`pa_traffic_hourly_src` 加 `bytes_sent`、`bytes_recv` 並改 MV(VIZ-RULES-DESIGN §3)。
2. 回填:上線時從原始表回填彙總表與 `_src` 新欄位;C3 的 FTP 補漏與 `dedupe-day.sh` 加入熱力圖表的重建(§3.6)。
3. `GET /api/netops/pa/heatmap`:三粒度、三指標(`ad` 回 409 預留)、分級、`coverage`(`null` 和 0 分開)、Redis 快取(§4.2)。
4. `GET /api/netops/pa/slice` 熱路由:1 天上限、Top 10、≤ 200 列、30 秒內同步、超過轉 `pa-slice` 工作、同人同條件重用(§4.3)。
5. 冷路由(**前置 C4**;X1 決定歸檔原始 log,需 E2 的 NAS 空間):`netops_cold` 帳號 `file()` 讀 `archive/YYYY/…`、全系統 1 個冷查詢(Redis 鎖,和 C4 冷明細、歸檔匯出共用)、429 + `Retry-After`、檔案不存在 404。**C4 實作(2026-11-12,`feature/clickhouse-c4-archive`)**:`modules/pa-heat/cold.ts`;缺歸檔回 404 `NETOPS_COLD_ARCHIVE_NOT_FOUND`。
6. API.md、OpenAPI(`x-permission`、`x-gherkin`、`x-timeout-ms: 40000`)、Gherkin、PA-LIVE-PLAN §4 鍵表、PROJECT-MAP。

**前置**:C3(`infra/clickhouse`、查詢切換);第 5 步另需 C4。**負責人**:Claude;需求方審核與合併。**完成條件**:CI 整合測試證明三張彙總表的總數與原始表一致、重送不重複;測試區日視圖今天的格子和流量總覽數字誤差 < 0.5%;熱路由一天範圍 < 10 秒;冷路由(C4 後)30 秒內同步、超過轉工作、第 2 個冷查詢回 429;`security-auditor`(Log 明細、對外 API)與 `code-reviewer` 審查完成。

## V-b 儀表板與熱力圖畫面

### V-b1 元件介面、ECharts 基底與儀表板 API(Claude)

1. `GET /api/netops/pa/insight/traffic`、`/insight/threat`(最長 90 天、國家轉 ISO2、內網 / 伺服器依網段設定、快取)(§4.4)。
2. 前端邏輯層:`api/heatmap.ts`、`slice.ts`、`insight.ts`;composables `useHeatmap`、`useSlice`、`useInsight`、`useChartPick`、`useLivePaQuery`(C5 前回 `canQuery = false`)、`useReducedMotion`;路由 `firewall/heatmap`、`firewall/insight`(空頁)、`api/perms.ts`、`gateway-rbac.yaml` 節點 `netops.pa-heatmap.read`、`netops.pa-insight.read`(§4.8)。
3. 套件 `echarts`(按需引入、動態載入)、`ui/charts/echarts.ts`(主題 token)、`GEChart.vue`、世界地圖 GeoJSON 與國家對照、`ui/charts/viz-types.ts`(全部元件的 props / 事件 / 資料型別)、tokens 名稱(§6)。
4. 本機假資料產生器(5 年每天、31 天每小時、1 天每 5 分鐘)給 Gemini 與元件測試用;HANDOFF-GEMINI-VIZ §2 的「開工前交付」全部到位後通知 Gemini 開工。

**前置**:V-a 第 3、4 步(API 可用或假資料可用)。**負責人**:Claude。**完成條件**:`vue-tsc`、`npm test` 通過;composables 單元測試涵蓋 202 轉輪詢、429 倒數、`null` 與 0、權限;`vite build` 實測 ECharts chunk 大小寫進 MR;儀表板 API 數字和既有流量總覽一致。

### V-b2 頁面組裝與動畫(Gemini)

1. 元件畫面:`GHeatmap`、`GDrawer`、`GSourceBadge`、各圖表元件(`GTrendDualAxis`、`GSankey`、`GTopBars`、`GAppShare`、`GAllowDeny`、`GSeverityCards`、`GThreatTimeline`、`GWorldMap`、`GTopCompare`),照 `viz-types.ts` 的介面。
2. 頁面:活動熱力圖、分析儀表板(流量 / 威脅兩個 Tab,AD Tab 預留停用)、時段明細抽屜(`components/SliceDrawer.vue`)。
3. 動畫:熱力圖 stagger 進場、hover 放大 1.25 + 毛玻璃 tooltip、桑基 / 趨勢流光、Critical / High 呼吸光暈、KPI count-up、冷資料過場;全部支援 `prefers-reduced-motion`(HANDOFF-GEMINI-VIZ §5)。
4. 元件測試與測試報告(`docs/test-reports/YYYY-MM-DD-viz-*.md`)。

**前置**:V-b1。**負責人**:Gemini;Claude 審查(只改邏輯層的需求寫進 MR 說明交給 Claude);需求方驗收。**完成條件**:HANDOFF-GEMINI-VIZ §8 驗收清單全部通過(四種風格組合 × 1440 / 375 px、reduced-motion、鍵盤操作、`null` / 冷資料 / 429 狀態);沒有修改禁止範圍的檔案;測試報告已提交。

#### V-b2 驗收追加:威脅 log 明細查詢(Claude;需求方 2026-11-13 決定)

驗收 C7 發現時段明細抽屜跳到 Log 明細查詢時,威脅類條件無法套用。需求方決定:

1. Log 明細查詢加威脅 log:`POST /pa/log-searches` 加 `type`(`TRAFFIC` / `THREAT`)、`severity`、`threat`(API.md §4.3),同一支 API 與權限 `netops.pa-log.read`,不新增路由與權限代碼。
2. 國家分來源 / 目的:`srcCountry`、`dstCountry`(`country` 仍為任一方)。
3. 流量類時段明細抽屜不顯示嚴重度 chip(`useSlice.supportsSeverity`)。
4. C7b:PA 對私有 / 保留位址的國家欄位填網段範圍;抽屜 Top 10 顯示「內部網路 10.0.0.0/8」,點選改帶 `src` / `dst` 的 CIDR。

**負責人**:Claude(邏輯層與最小可用畫面);Gemini(Log 明細查詢頁新欄位與威脅結果欄位的版面樣式)。**完成條件**:後端單元與整合測試涵蓋威脅查詢條件;前端測試涵蓋跳轉條件與網段轉 CIDR;測試區重驗 C7 / C7b 通過。

## V-c 偵測規則引擎

> **網段**:規則的「IT 網段排除」與內網 / 伺服器判斷讀網段設定(SG,`warroom/warroom.json`,D46),不另建清單。

1. DDL `detect_alerts`(TTL 正式區 1 年、測試區 3 天,X3);`netops_writer` 加 `INSERT ON netops.detect_alerts`;`netops-ingest` 掛 reader 密碼檔與資料目錄(唯讀)(機密腳本由需求方執行)。
2. `netops-ingest` `modules/detect`:排程(每分鐘一輪)、水位與回補、資料新鮮度、規則 1–7、冷卻與抑制計數、IP / App 白名單、IT 網段排除、規則狀態(VIZ-RULES-DESIGN §5)。
3. `netops-api`:`infra/store` 的偵測設定(版本、歷史、`If-Match`)與告警處理狀態;API `/alerts*`、`/detect/*`;權限 `netops.alert.read|write`、`netops.detect.read|write`;`gateway-rbac.yaml` 新目錄 `netops.group.detect` 與節點(§4.8)。
4. 前端邏輯層(Claude):`api/alerts.ts`、`api/detect.ts`、`useAlerts`、`useAlertBadge`(選單徽章)、`useDetectConfig`、路由 `detect/alerts`、`detect/settings`;頁面畫面(告警頁、偵測設定頁、側欄徽章樣式)由 **Gemini** 依 HANDOFF-GEMINI-VIZ 做。
5. 測試區開規則一週,需求方看告警量與誤報後調門檻;API.md、OpenAPI、Gherkin、AGENT §0 / §7.2(告警表,X2)、PA-LIVE-PLAN §4、PROJECT-MAP。

**前置**:C3;**需求方提供網段清單與初始白名單(X11;未提供前相關規則顯示「尚未設定」不執行,是否先用 RFC 1918 當內網預設待決)**;App-ID 名稱實作時查實際 `app` 值給需求方勾選(X12)。X2、X3、X7、X10 已決定(2026-11-11)。**負責人**:Claude(後端、邏輯層);Gemini(告警頁、設定頁畫面);需求方提供網段、驗收、調門檻。**完成條件**:規則 1–7 各有「剛好超過 / 剛好沒超過」的測試;冷卻 30 分鐘內同主體不重複告警;白名單與 IT 網段排除生效;ClickHouse 停機後恢復會回補(≤ 60 分鐘);viewer 改設定與處理告警回 403;測試區一週規則狀態都是 `ok`、`netops-ingest` 記憶體在上限內;`security-auditor` 審查完成。

## V-d AD(延後)

1. 另開規劃並取得需求方核准:AD 事件進 ClickHouse(AGENT §7.2 例外;表結構、保留期限、來源先 FTP 批次、即時轉送再議)、規則 9 的「管理員群組」來源與「上班時間」定義(X16)。
2. `ad_heat_*` 彙總與 `GET /api/netops/ad/heatmap`、`/ad/slice`、`/ad/insight`(`netops.ad.read` / `netops.ad-log.read`);熱力圖「AD 異常」指標開放。
3. 儀表板 AD 視角:4624 / 4625 / 4740 時序、失敗來源電腦 / 帳號 Top 10(Claude 介面 + Gemini 畫面)。
4. 規則 8 `AD_BRUTE_FORCE_SPRAY`、規則 9 `AD_ACCOUNT_LOCKOUT_OR_PRIV`。

**前置**:V-a–V-c 完成;需求方核准 AD 進 ClickHouse。**負責人**:Claude、Gemini;需求方核准與驗收。**完成條件**:另開規劃時定義。

## SG 網段設定(2026-11-17 規劃、2026-11-18 測試區完成)

規劃見 [SEGMENT-SETTINGS-PLAN.md](archive/SEGMENT-SETTINGS-PLAN.md),決策 ARCHITECTURE D46–D48,API.md §12。

| 批 | 內容 | 狀態 |
| --- | --- | --- |
| SG-0 | 戰情室右側網段節點的連線聚集到中央核心(與左側對稱) | 完成(!128) |
| SG-1 | 後端:`GET/PUT /warroom-segments`(版本號、409)、`POST /warroom-segment-previews`、權限 `netops.segment.read|write`、`warroom/history/` 保留 20 份、`netops-kb-backup` 加備份 `warroom/` | 完成(!129) |
| SG-2 | 前端邏輯:`api/segments.ts`、`useSegmentSettings`、`segmentRules`、mock | 完成(!130) |
| SG-3 | 網段設定頁畫面 `pages/settings/Segments.vue`(清單、編輯、預覽、匯入匯出) | 完成(!132,Gemini) |
| SG-4 | 搭配 A(未分類 IP 協助分類)、B(從 IP 對照表匯入)、C(IP 對照表顯示網段)、D(戰情室滑過節點帶設備名稱,含 D45 範圍變更:戰情室兩支 API 不再回 `names`)、`POST /ip-name-lookups` | 完成(!131 邏輯 + !132 畫面) |
| SG-5 | 正式區上線:網通提供正式網段清單 → 部署 → GigaItApp 發佈 4 條路由與選單 → 匯入網段 | **待辦**(見 HANDOFF「2026-11-18 收工」) |

**與其他工作項目的關係**:V-c 偵測規則的「IT 網段排除」與 `/pa/insight/*` 的「內網 / 伺服器」判斷,**改用同一份網段設定**(`warroom.json`),不另建網段清單;X11「網段清單」因此由網通在網段設定頁填入,不再另外提供檔案。

**測試區驗收(2026-11-18)**:21 項通過(#2 群組名稱 / 順序為 GigaItApp 選單設定,需求方決定維持現狀);未覆蓋:滑鼠拖曳排序(以上移 / 下移驗證)、`history/` 20 份上限、#11(A 的設備名稱內容,測試區對照表無資料)、#12(B 實際匯入)、#22(NAS 備份內容,隔天排程後複查)。

## WD / PR / TS 戰情室進出方向、PA 安全規則檢視、威脅特徵碼(2026-11-18 ~ 2026-11-20 測試區完成)

計畫見 [WARROOM-DIRECTION-POLICY-PLAN.md](WARROOM-DIRECTION-POLICY-PLAN.md)(WD、PR)、[THREAT-SIGNATURE-PLAN.md](archive/THREAT-SIGNATURE-PLAN.md)(TS);介面 API.md §12–§14;Redis 鍵 PA-LIVE-PLAN §4;決策 ARCHITECTURE D22(PR-0、TS-0 結論)。功能分支依規定不改文件,本段由 docs MR 統一補。

**WD 戰情室進出方向(2026-11-18,!139、!140)**

| 批 | 內容 | 狀態 |
| --- | --- | --- |
| WD-1 | 後端:`links[]` 加 `outConn` / `outDeny` / `outThreat`(每秒),`sources[]`、`segments[]` 加 `outConn`(筆數);連出 = 來源內部、目的外部,內部互連與轉送不算 | 完成 |
| WD-2 | 前端邏輯:`linkDirectionProbs`、`direction`(全部 / 連入 / 連出)篩選 | 完成 |
| WD-3 | Canvas:連出粒子反向、連入青綠 / 連出藍紫、節點「入 / 出」數字、圖例 | 完成 |

需求方決定 WD **不做驗收**,也沒有驗收報告;`test:int` 未在本機跑(沒有一次性 ClickHouse / Redis)。

**PR PA 安全規則檢視(2026-11-18 ~ 2026-11-19)**

| 批 | 內容 | 狀態 |
| --- | --- | --- |
| PR-0 | 唯讀實測(測試區 `netops-pa` 容器,PAN-OS 12.1.7-h3):op `show config running xpath` 讀得到規則與物件,不需 Configuration 權限,D22 不變 | 完成(2026-11-18) |
| PR-1 | 收集器 `policies.py`(每 30 分鐘 + 手動,白名單 op,CPU 保護,失敗保留快照) | 完成(!141) |
| PR-2 | API:清單 / 單條 / 手動重新整理 / 版本與差異、`POST /ip-name-range-lookups`、權限 `netops.pa-policy.read|refresh`、rbac、`papolicy/` 版本歷史 50 份、kb-backup | 完成(!145) |
| PR-3 | 前端邏輯:`api/paPolicy.ts`、`usePaPolicy`、`usePaPolicyViz`(規則圖資料) | 完成(!145) |
| PR-5 | 排序檢查 `GET /pa-policy-checks`、AI 判讀 `kind: 'pa-policy'`、`usePaPolicyCheck` | 完成(!146) |
| PR-4 | 頁面「防火牆 › 安全規則」四分頁(清單、變更紀錄、排序檢查、規則圖),Gemini | 完成(!147 提示詞、!148) |
| 後續 | 型別 / mock / `usePolicyRuleDrawer` / compose `PA_POLICY_*`(!149);驗收修正:AI 判讀驗證 `verify` 事件、規則圖點選篩選、匯出(!151、提示詞 !152、畫面 !154);`verify` 誤報修正(!157) | 完成 |
| 驗收 | 2026-11-19:!150(通過 6 / 部分 3 / 失敗 0)、!155 補驗(通過 11 / 部分 2 / 無法驗 1 / 失敗 0) | 完成 |
| 未做 | 跨頁規則抽屜畫面(Log 明細、戰情室點規則名稱;邏輯 `usePolicyRuleDrawer` 已有);正式區開規則收集 | 待辦 |

**TS PA 威脅特徵碼(2026-11-19 ~ 2026-11-20,TS-1 ~ TS-4 程式全部由 Gemini 撰寫、Claude 審查)**

| 批 | 內容 | 狀態 |
| --- | --- | --- |
| TS-0 | 唯讀實測:弱點 25,450 筆(11.6 MB、2.4 秒)、間諜軟體 9,566 筆;CPU 最高 13%;特徵清單沒有每筆發布日;shared 位置沒有 profile,只讀 vsys1 | 完成(2026-11-19) |
| TS-1 | 收集器 `signatures.py`(版本檢查、全清單、vsys1 profile、按需 `show threat id`、CPU 保護含大清單前重查) | 完成(!164) |
| TS-2 | 後端 API(14 條)、版本差異歷史(D1 / D2、`rebuilt`)、命中比對雙路由(TS-Q8)、規則覆蓋、戰情室 `newSignatureHits`、rbac、kb-backup `pa-signature`、前端 `api/paSignature.ts` 與 composables | 完成(!166) |
| TS-3 | AI 摘要 `kind: 'pa-signature'` | 完成(!168) |
| TS-4 | 頁面「防火牆 › 威脅特徵碼」五分頁、跨頁 `SignatureDrawer`(戰情室、安全事件、Log 明細、時段明細)、戰情室新特徵提示列 | 完成(!169,審查 !170) |
| ts-fix-1 | F1:PA 回 `Unknown` 佔位當查無、查無結果附 `hits30d`;F2:AI 摘要新增高危 0 筆措辭 | 完成(!172) |
| 驗收 | 2026-11-20:!171 + !173,通過 11、失敗 0;8 個 ID 與 PA GUI 對照 0 差異;規則覆蓋 152 / 151 / 1 與 PA GUI 一致 | 完成 |
| TS-5 | Threat Vault 接入 | 未排程(需求方申請到 Key、確認連外後再指派) |

**測試區 / 正式區**:測試區 `PA_POLICY_ENABLED=1`(11-19 起)、`PA_SIGNATURE_ENABLED=1`(11-20 起)。正式區兩個收集器預設關閉(`deploy/netops-prod.env.example`),改 `netops-pa` 會重建並使 PA Syslog 中斷(見 RUNBOOK-prod §8)。**待需求方決定**:TS-Q6(PA API 帳號降級成只傳 Log 後,規則收集與特徵碼怎麼辦,和 HANDOFF「PA API 帳號降級前要做」一起確認)、TS-Q10(正式區何時開特徵碼收集)、規則收集是否強制專用 Key(資安審查 M1)。

## AC AI 改用 ClickHouse、PA 頁面 AI 功能、IP 對照表(規劃 2026-11-13)

> 需求方 2026-11-13 決定(HANDOFF「2026-11-13 需求方決定」第 4 項與「2026-11-13 AI 改用 ClickHouse 範圍討論」)。決策見 ARCHITECTURE D44、D45。

**測試區與正式區**

- **測試區只能驗 3 天內**:測試區 ClickHouse 原始表與熱力圖彙總 TTL 3 天。AC2 的長期間路徑(30 天內原始表 / 超過 30 天改彙總 / 最長 92 天、問答威脅 90 天、外部 IP 學習 30 天)以**整合測試 fixture**(假資料涵蓋 30 天以上、跨 5 分鐘 / 每小時 / 每天粒度與熱 / 彙總分界)驗證;測試區只實測 3 天內;長期間實測等正式區(C6)。
- **正式區上線前提是 C6**(正式區 ClickHouse,等 E2 / E5)。C6 之前**正式區 AI 沿用舊路徑**(FTP 摘要;需求方 2026-11-13 AQ4「Keep old path」):AC2 起 AI 資料來源要能依環境切換(例如 `NETOPS_AI_SOURCE=clickhouse|ftp`,測試區 clickhouse、正式區 ftp),舊路徑程式碼保留到 C6;正式區 `FTP_SYNC_MINUTES` 照舊開著,AC7 收掉 `FTP_SYNC_MINUTES` 只在 C6 後套用到正式區。FTP 只留 10 天後,正式區問答掃不到 10 天前的原始 log(已知限制)。

**上架步驟(每批適用)**

- 新 API(`POST /ai/explanations`、`/ip-names`、`/ip-name-imports` 等)部署後,**需求方在 GigaItApp「服務與路由」發佈 netops-api 路由草稿**才呼叫得到。
- 新權限代碼(`netops.ip-name.read|write`)、新 AI 按鈕節點、「網通知識 › IP 對照表」選單節點登記在 `deploy/gateway-rbac.yaml`,由 CI `rbac-test` 套用到測試區;正式區選單節點可能要手動調整。
- **跨 repo 事項(需同意後才改)**:Gateway BACKEND-GUIDE「開發前…規劃權限代碼 → Gateway 負責人,登記於 §3.3」,新權限代碼 `netops.ip-name.read|write` 要先在 `giga-api-gateway-bff` 登記;本計畫不改該 repo,實作 AC3 前先取得同意。
- 每批完成條件都包含:**需求方發佈路由草稿、確認選單 / 按鈕節點出現且權限正確**。

**共通規則**

- 送給 AI 的是統計與彙整,不送整份原始 log(AGENT §7.4)。問答保留最多 15 筆範例紀錄(D25 ③ 的例外)。
- **IP 與姓名都不遮罩**(需求方 2026-11-13 AQ2:「不用遮 內部AI模型」,選「全部不遮,姓名也送」):
  - 內部 / 外部 IP 照送;AC3 之後附上對照表的使用者姓名、部門、設備。
  - 模型在公司內部 AI 主機(D23);帳密、Token 等機密仍不送。
  - **個資**:姓名、部門屬個資,只送公司內部 AI 主機(D23),不寫進服務日誌與稽核內容;對照表內容視同機密不外送。
- 新 AI 功能共用一支 SSE API:`POST /api/netops/ai/explanations`,`{ kind, params }`。
  - 後端依 `params` **自己取資料**(優先用快取),不接受前端送來的統計,避免畫面可控文字進到提示詞。
  - 和分析、問答共用同時回答上限(`AI_MAX_STREAMS`),寫法同 API.md §10.1(heartbeat、`x-timeout-ms: 60000`)。
- AI 回答輸出前端一律經 DOMPurify。資料不完整(`coverage.partial`、ClickHouse 無法使用)時,回應與提示詞都要寫明。
- 權限:每個新 AI 按鈕都是 `gateway-rbac.yaml` 的按鈕節點,`includes` 綁 `netops.ai.use` 和該頁的讀取權限;稽核 `x-audit-level: meta`。
- 分工:API 與邏輯層由 Claude 負責;AI 按鈕與回答面板的版面、IP 對照表頁的版面由 Gemini 負責。每批先由 Claude 交付邏輯層與最小可用畫面,再交 Gemini。

### AC1 對帳後同步解密 / GlobalProtect / User-ID / AD

1. 每天對帳(08:10,D43)完成後,接著從 FTP 同步解密、GlobalProtect、User-ID 摘要與 AD 匯入;不再產生 TRAFFIC 與威脅類的 FTP 摘要(查詢已改 ClickHouse)。
2. 前一天的檔案還沒出現或 FTP 失敗時,照對帳的重試規則;超過 FTP 保留期限(10 天)仍沒匯入時記 warn。可以用環境變數關閉。
3. 寫入 API.md §5、ARCHITECTURE D43 / D44、Compose。

**狀態**:程式完成(`feature/ac1-recon-sync`;`modules/ftp/daily-sync.ts`、FTP Log 檔案頁「每日自動同步」卡片、API.md §5.4、`NETOPS_DAILY_SYNC`),待上測試區驗「連續 3 天」。

**前置**:無(對帳 !91 已上線)。**負責人**:Claude。**完成條件**:
- 測試區連續 3 天不用手動就自動匯入這四類。
- FTP Log 檔案頁顯示已分析。
- 單元測試涵蓋重試與 warn。

### AC2 AI 分析、問答、外部 IP 學習改查 ClickHouse

1. **期間分析**(最長 92 天):
   - 30 天內用原始 TRAFFIC 表;超過 30 天改用每小時 / 每天彙總(`pa_heat_1h` / `_1d`、`pa_traffic_hourly*`、來源 IP 彙總 90 天)。
   - `meta` 標示資料粒度,畫面註明「超過 30 天的資料較粗」。
   - 其他 log 改查 ClickHouse 威脅類(90 天);解密 / GlobalProtect / User-ID 仍讀本機摘要。
2. **問答**:
   - 有 IP / Port 時查原始 TRAFFIC(30 天)與威脅類(90 天),取彙總加最多 15 筆範例紀錄。
   - 拿掉 FTP 原始 log 掃描、連線組合統計與 FTP 掃描排隊;`scan` / `evidence` 事件改成 ClickHouse 的欄位(API.md §10.1 一併改)。
   - 超過保留期限的部分明確標示。
3. **外部 IP 學習**:天數上限改 30(原 1–60),從原始 TRAFFIC 取外部目的 IP 排行,不新增彙總表。
4. ClickHouse 無法使用時:串流開始前回 503,開始後以 `error` 事件回傳;不改用 FTP(同 D43)。
5. 更新 API.md §10、OpenAPI `x-gherkin`、AI-FEATURE-INVENTORY、ARCHITECTURE D25 ③。

**狀態**:程式完成(`feature/ac2-ai-clickhouse`,疊在 AC1 `feature/ac1-recon-sync` 上):`modules/ai/ch-source.ts`(ClickHouse 來源)、`infra/clickhouse/reader.ts` 的 `aiTrafficFlows` / `aiTrafficSamples` / `aiThreatGroups` / `aiDays` / `aiTops`、`NETOPS_AI_SOURCE`(未設定時 test → clickhouse、prod / dev → ftp;舊路徑保留)、外部 IP 學習上限 30 天;畫面:分析對話框「超過 30 天的資料較粗」、問答的 ClickHouse evidence(範例數、略過的期間)。長期間路徑由 `test/unit/ai-ch.test.ts` 的 fixture 驗證(100 天假資料、原始表保留 30 / 90 天);SQL 由 `test/integration/ai.int.test.ts` 在真 ClickHouse 驗證。**上架後待驗**:測試區 3 天內「新來源相對 FTP 對帳誤差 < 0.5%」與「一天範圍 < 10 秒開始回答」(需求方實測;路由未新增或改路徑,不需發佈路由草稿)。

**前置**:AC1。**負責人**:Claude(`refactor-assistant` 先建立 `evidence.js` / `iplearn.js` 的測試基準)。**完成條件**:
- 同一組問題在測試區新舊來源的筆數一致:新來源相對 FTP 對帳誤差 < 0.5%(測試區只驗 3 天內)。
- 長期間路徑(30 天分界、92 天、威脅 90 天、IP 學習 30 天)由整合測試 fixture 驗證;長期間實測等正式區(C6)。
- 問答回應不再掃 FTP,一天範圍 < 10 秒開始回答。
- `security-auditor`(送 AI 的欄位不含機密)與 `code-reviewer` 審查完成。
- 需求方發佈改動的 AI 路由草稿(若有新增或改路由)。

### AC3 IP 對照表(IP 自動帶出名稱)

> **進度(2026-11-14)**:程式完成(`feature/ac3-ip-names`,疊在 AC2 上,MR → develop)。API.md §11;前端頁面與元件需求方 2026-11-13 改交 Claude 一併完成(不交 Gemini)。待:Gateway 登記 `netops.ip-name.read|write`(跨 repo)、發佈路由草稿、測試區驗收。

1. **資料**:
   - 一筆 = IP 或 CIDR → 使用者姓名、部門、設備名稱、設備類型、備註。
   - **範例檔由我們制定**(AQ1):頁面提供 Excel / CSV 範本下載,網管填好上傳。欄位依序為 `IP或網段`(必填)、`使用者姓名`、`部門`、`設備名稱`、`設備類型`(下拉:筆電、桌機、伺服器、印表機、網路設備、其他)、`備註`;第一列是欄名,附 2 列填寫範例,匯入時略過範例列。
   - 以最新為準,不記歷史。
   - 網段重疊時範圍最小的優先。
   - 經 `infra/store` 存取(`listIpNames`、`saveIpNames`)。
2. **API**:
   - `GET /api/netops/ip-names`(含匯出)權限 `netops.ip-name.read`。
   - 匯入:`POST /ip-name-imports`,先回預覽差異(新增 / 修改 / 刪除),確認後才寫入。
   - 單筆新增 / 修改 / 刪除:權限 `netops.ip-name.write`。
   - 這兩個權限只給 `netops-admin`(網管),viewer 不含,例外同 D31。
3. **帶出名稱**:
   - PA 各 API(Log 明細 / 威脅 Log、時段明細、熱力圖提示、儀表板 Top IP、流量總覽、即時監控)在回應附上 `names`,只含本回應出現的 IP,沿用各 API 原本的權限(看得到 PA 的人就看得到名稱)。
   - Log 明細匯出多一欄名稱。
   - Log 明細可以用名稱 / 部門搜尋,**以效能為準**(AQ3):先做 API 端換成 IP / CIDR 清單再查 ClickHouse(單一 IP 用 `IN`、網段用範圍條件)。實測一天範圍 > 10 秒,或清單超過 1,000 筆時,改用 ClickHouse `ip_trie` 字典(對照表異動時同步)。
4. **畫面**:
   - 「網通知識 › IP 對照表」頁(選單節點只給網管)。
   - 各 PA 畫面 IP 旁邊顯示名稱(Claude 先交元件與邏輯,版面交 Gemini)。
5. **AI**:IP 附上使用者姓名、部門、設備送給 AI(D45)。

**前置**:AC2 完成後再把名稱接進 AI;範本欄位需求方已同意(2026-11-13「欄位可以」)。**負責人**:Claude(API、邏輯層);Gemini(頁面版面);網管提供資料。**完成條件**:
- 匯入預覽與確認、單筆編輯、匯出都有測試。
- viewer 呼叫對照表 API 回 403,但在 PA 畫面看得到名稱。
- 名稱搜尋結果和用 IP 搜尋相同。
- 服務日誌與稽核內容不含姓名、部門(測試檢查)。
- `security-auditor` 審查完成。
- 權限代碼已在 Gateway 登記(跨 repo,取得同意後);需求方發佈路由草稿,「網通知識 › IP 對照表」選單只有網管看得到。

### AC4 時段明細「AI 解讀這個時段」、分析儀表板「AI 摘要本期異常」

> **進度(2026-11-14)**:程式完成,分支 `feature/ac4-ai-slice-insight`(疊在 AC3 上);API.md §10.3。前端按鈕與回答面板也由 Claude 完成(需求方:「這次前端UI也交給你做」)。待:需求方發佈路由草稿、確認按鈕節點、測試區驗收。

1. `kind: 'slice'`:參數同 `GET /pa/slice`,後端用同一份查詢結果(30 分鐘內重用),送 summary 與各 Top 10。
2. `kind: 'insight'`:參數同 `/pa/insight/{view}`,後端用儀表板快取,送趨勢摘要、Top 與前一期比較。
3. 時段明細抽屜、分析儀表板(流量 / 威脅)各一個 AI 按鈕與回答面板。

**前置**:AC2(共用 explanations API)。**負責人**:Claude;Gemini(按鈕與面板版面)。**完成條件**:
- 送 AI 的內容不含機密、有字數上限(測試檢查)。
- 快取命中時不重查 ClickHouse。
- 需求方發佈 `POST /ai/explanations` 路由草稿,新 AI 按鈕節點出現且權限正確。
- 測試區需求方驗收。

### AC5 威脅「AI 說明這個威脅與處理建議」、熱力圖「AI 指出異常格」

> **進度(2026-11-14)**:程式完成,分支 `feature/ac5-ai-threat-heatmap`(疊在 AC4 上);API.md §10.3。前端畫面也由 Claude 完成。按鈕:熱力圖與時段明細抽屜沿用 `netops.pa-heatmap.ai` / `netops.pa-insight.ai`(同 AC4 一頁一個 AI 節點),Log 明細查詢新增 `netops.pa-search.ai`。待:需求方發佈路由草稿、確認按鈕節點、測試區驗收。

1. `kind: 'threat'`:
   - 參數是威脅名稱 / ID 與期間。
   - 後端彙總嚴重度、類別、方向、App / Port、國家、本期同名筆數、影響主機(IP 與名稱)。
   - 入口:Log 明細查詢的威脅列、時段明細抽屜的威脅列。
2. `kind: 'heatmap'`:
   - 參數同 `GET /pa/heatmap`。
   - 後端從格子挑出異常時段(壓縮成前幾名與統計,月視圖最多 744 格不全送)。
   - 回答提到的時段可以點開時段明細抽屜,再用 AC4 的時段解讀。

**前置**:AC4。**負責人**:Claude;Gemini。**完成條件**:同 AC4;異常格挑選有單元測試。

### AC6 安全事件頁 AI 摘要

> **進度(2026-11-14)**:程式完成,分支 `feature/ac6-ai-events`(疊在 AC5 上);API.md §10.3。前端畫面也由 Claude 完成。按鈕新增 `netops.pa-events.ai`(admin、viewer)。待:需求方發佈路由草稿、確認按鈕節點、測試區驗收。

1. `kind: 'events'`:期間內威脅、URL、資料過濾、WildFire 的統計摘要。

**前置**:AC4。**負責人**:Claude;Gemini。**完成條件**:同 AC4。

### AC7 每日自動 AI 摘要、收掉 `FTP_SYNC_MINUTES`

> **進度(2026-11-14)**:程式完成,分支 `feature/ac7-daily-summary`(疊在 AC6 上);API.md §10.4。前端卡片也由 Claude 完成。`FTP_SYNC_MINUTES` 依 AQ4 先改成「`NETOPS_AI_SOURCE=clickhouse` 時不使用」(正式區 C6 前 AI 舊路徑仍需要),設定與 Compose 的那一行在 C6 後刪除。待:需求方發佈路由草稿、測試區連續 3 天驗收。

1. AC1 同步完成後,自動產生前一天的 AI 摘要,經 `infra/store` 存檔,流量總覽顯示。
2. 失敗重試一次,仍失敗時畫面標示「今天的摘要產生失敗」。
3. 確認沒有功能再依賴 FTP 定時同步後,移除 `FTP_SYNC_MINUTES`(config、Compose、文件)。

**前置**:AC1–AC4 上線、AI 主機負載確認。**負責人**:Claude;Gemini(總覽區塊版面)。**完成條件**:
- 測試區連續 3 天自動產生。
- AI 主機無法使用時不影響對帳與同步。
- `FTP_SYNC_MINUTES` 已從設定與文件移除。

### 待確認(實作前和需求方確認)

| # | 問題 | 預設 |
| --- | --- | --- |
| AQ1 | 對照表匯入檔的欄位格式 | 已決定:「我們制定好範例檔，給網管填就好」→ AC3 第 1 步的範本欄位 |
| AQ2 | 送 AI 是否遮罩 IP | 已決定:「不用遮 內部AI模型」→「全部不遮,姓名也送」 |
| AQ3 | 名稱搜尋在 API 端換 IP 清單,或 ClickHouse 字典 | 已決定:「都可以，以效能為主」→ 先 API 端,實測不夠快改字典(AC3 第 3 步) |
| AQ4 | C6(正式區 ClickHouse)上線前,正式區 AI 怎麼處理:A 沿用舊路徑(FTP 摘要,FTP 只留 10 天後問答掃不到 10 天前)、B AC 功能不開放到 C6 為止 | 已決定:「Keep old path」→ A 沿用舊路徑到 C6(見上方「測試區與正式區」) |

## NS 群暉 NAS Syslog 資安監控(NS-0 ~ NS-13)

> 規格、完成標準與相依見 [NAS-SYSLOG-PLAN.md](NAS-SYSLOG-PLAN.md) §8;決策 ARCHITECTURE D53。分工:需求方 2026-12-15「3~9 程式碼給gemin做 你審」「如果要操作nas 你跟我一起做」→ NS-2、NS-5、NS-6(RUNBOOK 撰寫)、NS-7 ~ NS-10 由 Gemini 實作、Claude 審查;NAS 與主機的實際操作由需求方與 Claude 一起做。

| 批 | 內容 | 負責 / 審查 | 狀態 |
| --- | --- | --- | --- |
| NS-0 | 需求方審閱規劃書、決定 NQ1–NQ15 | 需求方 | 完成(2026-12-14,全部照建議) |
| NS-1 | 樣本與環境資訊 | 需求方與 Claude | **部分完成**:類別 1–3 原文樣本 12 筆(repo 外);缺類別 4 樣本、清單(§9 第 6 項,需求方日後在設定頁填);Write / Create / Read 依 NQ26 不收集 |
| NS-2 | 解析對照表與容量報告 | Gemini / Claude | 已合併(!329) |
| NS-3 | 決策登記(D53、AGENT §7.2、本段) | Claude / Gemini | 已合併(!326) |
| NS-4 | Gateway `BACKEND-GUIDE` §3.3 登記 51296 | Claude | 已合併(Gateway !43) |
| NS-5 | `netops-nas-receiver` | Gemini / Claude | 已合併(!327) |
| NS-5b | 接收端權杖遮罩(`0x0014` `arg_5`,NQ19) | Gemini / Claude | 已合併(!331,2026-12-15;Claude 審查 M1 由 Claude 修正) |
| NS-6 | 測試區接通、`deploy/RUNBOOK-nas.md` | RUNBOOK:Gemini / Claude;操作:需求方與 Claude | 測試區接通(2026-12-15 約 11:10 起) |
| NS-7 | ClickHouse 與 ingest | Gemini / Claude | 已合併(!333) |
| NS-8 | API、規則、權限 | Gemini / Claude | 已合併(!335),測試區驗收(!336);待補 viewer 實際 403、DC 取樣、跨共用資料夾 Move |
| NS-9 | 前端頁面 | Gemini / Claude | 已合併(!338;分析儀表板 !342) |
| NS-10 | 關聯與 AI、NS-8 審查小修、每日統計 `nas` 指標 | Gemini / Claude | 已合併(!339);建立 log 與 NF-8 / NF-9(!345,NQ30) |
| NS-11 | 測試區驗收 | 操作:需求方與 Claude;報告:Claude | 三次驗收完成(!340、!343、!346) |
| NS-12 | 正式區上架 | 需求方與 Claude | **2026-12-17 上線**(!347 計畫、!348 release);待隔天查核與上架驗收報告 |
| NS-13 | 後續(規則搬到 V-c、p95 基準線) | 屆時決定 | 等 V-c |

**待辦 / 待決**:SMB 傳輸日誌加開 Write / Create / Move / Permission change 需離峰重啟 SMB,暫時不做(NF-3、NF-4 與對應樣本等它);冷歸檔位置(NQ10)待需求方確認。
