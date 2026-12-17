# 給 Gemini:NS-7 NAS Syslog ClickHouse 資料表、ingest 解析與每日 Parquet 冷歸檔

> 需求方 2026-12-15 決定:NS-5b ~ NS-10 由 Gemini 實作、Claude 審查;NAS 與主機的實際操作由需求方與 Claude 做,**Gemini 不操作**。
> 依賴:NS-5b 已合併(正式區轉送前權杖已遮罩)。**含 DDL / migration:你只寫、不套用**,合併前必須先由需求方與 Claude 套到測試區。

---

## 提示詞

你要在 NetOps repo(`D:\檔案分享\程式碼\GigaNexusAI\NetOps`,本機原目錄,不開 worktree)做 **NS-7**:ClickHouse migration、`netops-ingest` 對 NAS Syslog 的即時讀取與解析、批次寫入、落後告警,以及每日 Parquet 冷歸檔。由你實作,Claude 審查。

### 分支與開工條件
- **相依**:NS-5b 已合併 `develop`。還沒合併就停下回報,不要自己從別的分支開工。
- 開工前 `git status` 要乾淨,不乾淨就停下回報。`git fetch origin`,再 `git switch develop && git pull --ff-only`,從**最新的 `develop`** 開 `feature/nas-ingest`。
- 建 MR 時**勾選 Squash commits**(用 GitLab API 建 MR 時帶 `squash: true`),避免中間 commit 進 `develop` 歷史。

### 先讀
1. `AGENT.md`(全部;特別是「AI 分工」、§6、§7.2、§7.5)
2. `docs/NAS-SYSLOG-PLAN.md`:§3(**§3.4 容量**)、**§4(資料表、保留期、設定存放)**、§7、§8(NS-7)、§10(含「NQ16–NQ20」)、§11(R2、R3、R4)
3. **`docs/NAS-SYSLOG-PARSING.md` 全文**(解析規則、帳號正規化、`fname` 拆分、`fsize`、§2 機密處理、§5 對 DDL 的建議差異)
4. `docs/AD-AGENT-PLAN.md`(AD-1:Redis Stream → ingest → ClickHouse、去重 token、歸檔的做法)、`docs/PA-LOG-CLICKHOUSE-GUIDE.md` §8(Parquet 歸檔)
5. 現有範本,**只讀不改**(先用 `codegraph explore "<問題>"`):
   - ingest:`backend/src/ingest/{main,config,writer,ad-rows,ad-epoch,ad-backfill,archive}.ts`(AD 事件讀 Stream、寫 `ad_events`、歸檔 `ad-archive` 的流程、心跳欄位、冷查詢鎖)
   - ClickHouse:`backend/src/infra/clickhouse/{ad-reader,archive,heat,index}.ts`、`deploy/clickhouse/{schema.sql,apply-schema.sh,migrations/}`(表、TTL 佔位符、帳號 grant 怎麼放)
   - Redis:`backend/src/infra/redis/nas-receiver.ts`(NAS Stream 的鍵與欄位 `host`、`receivedAt`、`raw`)
   - 部署:`deploy/docker-compose.yml`(`netops-ingest`、`ad-archive` 掛載)、`deploy/{test.env.example,netops-prod.env.example}`、`deploy/host2-setup-pa-archive.sh`、`deploy/RUNBOOK-ad.md`、`deploy/RUNBOOK-nas.md`
6. 格式範本:`docs/archive/GEMINI-PROMPT-NS5.md`、`docs/archive/GEMINI-PROMPT-NS2.md`

### 需求方決定(照做,不要重新討論)
- **NQ16**(需求方 2026-12-15):「NS-5b 到 NS-10 一次寫完」(提示詞)。意思是提示詞一次備齊、你依序做完;**每批各自一個 MR,上一批合併 `develop` 後才開下一批**,不合併成一個 MR。
- **NQ1**:保留期照 §4.3(`nas_events` 正式 90 天 / 測試 3 天、`nas_file_ops` 30 天 / 1 天、`nas_file_5m` 1 年 / 3 天、`nas_heat_5m` / `1h` / `1d` 1 年 / 5 年 / 5 年 / 測試 3 天)。
- **NQ4 選項 A**:Delete / Rename / Write 存明細;**Read 只存「敏感共用資料夾清單」內的明細,其他資料夾的 Read 只進 5 分鐘彙總**;全部操作都進 `nas_file_5m`。Redis `netops:nas:log:files` 只留 2 小時。
- **NQ10(需求方 2026-12-15)**:冷歸檔「**主機本機 + NAS 各一份**」。**本機 WSL 資料目錄是主要的一份**(`/srv/giga-netops/{env}/nas-archive/`),再複製一份到 NAS `giga-netops/{env}/nas-archive/`。**NAS 那份失敗不影響本機那份**(被監控的 NAS 就是備份目的地,遭勒索時本機那份要還在)。
- **NQ18**(需求方同意,!329):`files` Stream 只有 `WinFileService`;其餘在 `events`。
- **NQ19**:接收端(NS-5b)已遮罩 `0x0014` 的 `arg_5`;本批**縱深防禦**:解析時仍**丟棄 `arg_5`**(只在 `0x0014`;`0x0004` 的 `arg_5` 是 `CIFS`,照 PARSING §3.1 使用),任何輸出(ClickHouse 欄位、Parquet、日誌、測試輸出)都不含權杖。
- **D27 / D29**:`netops-api` 唯讀帳號、寫入與歸檔只由 `netops-ingest`(`netops_writer`);查詢條件一律 `query_params`,表名只用程式內常數。

### 範圍(這次做)
1. **ClickHouse migration**(`deploy/clickhouse/` 下,檔名與放法比照 AD 的做法與 `apply-schema.sh`;**只寫不套**):
   - 表照規劃書 §4.2:`nas_events`、`nas_file_ops`、`nas_file_5m`(物化檢視聚合:筆數、`uniqState(path)`、rename 改副檔名筆數、`topK` 副檔名)、`nas_heat_5m` / `1h` / `1d`;TTL 用佔位符(`{{TTL_NAS_EVENTS}}` 等),由 `apply-schema.sh` 依環境代入,測試區 / 正式區數字照 §4.3。
   - 依 `NAS-SYSLOG-PARSING.md` §5 建議評估並採用:`nas_events` 加 `event_id`、`seq_id`(來自 `[meta sequenceId]`);`nas_file_ops` 加 `is_dir`、`file_size_bytes`(`NA` = -1)、`received_at`、`account_type`;`action` 加入 `share_access`、`user_modify`。**偏離 §4.2 的地方列在 MR 描述**,讓 Claude 審查。
   - **「Read 非敏感資料夾只進彙總」要能成立**:原始表不存那些 Read,但 `nas_file_5m` 仍要計入。實作方式(例如 ingest 另外寫彙總、或短 TTL 暫存表加 MV)由你選,在 MR 描述說明取捨。目前 SMB 傳輸日誌只開 Delete、Rename(Write / Create / Move / Read 還沒開),**但設計與測試要涵蓋 write / create / move / read**。
   - 帳號權限:`netops_writer` 寫入、`netops_reader` / `netops_cold` 唯讀,比照 AD 表的 grant 做法。
   - **migration 只寫不套**:不要連測試區或正式區 ClickHouse 執行。**MR 描述第一行寫:「合併前必須先套 migration」**,並寫套用步驟與回滾(DROP 指令,手動執行)。
2. **解析純函式 `parseNasSyslog()`**(放 `backend/src/ingest/`,不依賴 Fastify / Redis / ClickHouse):
   - 依 PARSING 全文:RFC 5424 前置欄位、兩段 SD(用**線性狀態機**解析、處理 `\]`、`\\`、`\"` 跳脫,不用回溯正則)、BOM、`Connection`(`0x0015`、`0x0014`、`0x0004`、其他 `event_id` 進 `other`)、`System`、`WinFileService`;帳號正規化(AD `DOMAIN\user` 大寫網域 / 小寫帳號、本機小寫)、`fname` 拆 `share` / `path` / `path_to` / `ext` / `ext_to`(含 ` -> /` 切分與檔名含 ` -> ` 的情況)、`fsize`、IPv4 轉 IPv6 映射、`parse_ver`。
   - 解析不出來的訊息不丟:進 `other`,`message` 保留(剝 BOM、截 2,000 字,**不含 SD 原文**);解析錯誤計數進心跳,不印內容。
   - **權杖欄位丟棄**:見上方 NQ19。測試要證明任何輸出都不含假權杖。
3. **ingest 讀取與寫入**:
   - `XREADGROUP`(group `ch-writer`)**即時**讀兩條 Stream(阻塞讀 + 小批次,例如 ≤ 1,000 筆或 1 秒就寫,不是每幾分鐘一輪),寫入 ClickHouse 後才 `XACK`。
   - **去重**:用 Stream entry ID 範圍當 `insert_deduplication_token`(`nas:{stream}:{firstId}_{lastId}`),表維持一般 MergeTree(同 AD-1)。
   - **`[meta sequenceId]` 評估**:能不能用來去重(同一台 NAS、重啟後是否歸零、TCP 重送是否同序號)。你**只能從樣本與文件推論,不能查測試區**;先存 `seq_id`、**第一版去重仍用 entry ID token**,把評估(可行性、需要哪些實測資料)寫進 MR 描述與測試報告,實測由需求方與 Claude 補。
   - **容量與落後告警**:SMB 傳輸日誌加開 Write 後若量增 10 倍(規劃書 §3.4.2),`files` Stream 以預設 `NAS_FILES_MAXLEN=15,000` **只保得住約 50 分鐘**。所以 ingest 對 `files` 必須**即時消化**;並要有**落後告警**:心跳欄位(比照 AD 的心跳寫法)至少含 Stream 待處理筆數、最舊未處理訊息的年齡、`nasState`(`ok` / `lagging` / `gap`)。建議門檻:年齡 > 10 分鐘 `lagging`、> 30 分鐘告警(以設定值呈現,Claude 審查時確認);**Redis 因 `MAXLEN` / `MINID` 修剪而讓 ingest 漏讀**(讀到的第一筆 ID 晚於上次已處理 ID)時要記錄「遺漏區間」並計數,讓畫面能標「該時段資料不完整」(R3)。
   - ClickHouse 寫入失敗:不 `XACK`、退避重試、不無限堆記憶體;Redis 斷線可恢復。
   - 敏感共用資料夾清單:從 `infra/store` 的 `nas/config.json` 讀(設定頁與寫入 API 是 NS-8);**檔案不存在或清單為空 = 沒有敏感資料夾**(Read 明細一律不存、`sensitive=0`),**不要自己編預設清單**。定義讀取函式與型別,NS-8 沿用。
4. **每日 Parquet 冷歸檔**(比照 `backend/src/ingest/archive.ts` 的 tick、manifest、SHA-256、冷查詢鎖):
   - 範圍:`nas_events` 全部;`nas_file_ops` **只歸檔敏感資料夾明細**(NQ4;清單為空時沒有檔案也要把「0 筆」正確記進 manifest,不當成失敗)。測試區保留 14 天、正式區 `nas_events` 至少 1 年(`INGEST_*_KEEP_DAYS` 比照 AD 命名)。
   - **兩份**(NQ10):先寫**本機主要一份**(容器內目錄由 Compose 掛 `/srv/giga-netops/{env}/nas-archive/`)並完成雜湊、列數讀回核對;再複製到 **NAS 一份**(掛載點比照 `ad-archive`,標記檔 `.giga-netops-archive` 不存在 = NAS 沒掛上就不寫、狀態 `nas-missing`)。**NAS 複製失敗只記錄(manifest `nasCopy: failed`)、每小時重試、心跳告警,絕不影響或刪除本機那份**;本機寫入失敗才算歸檔失敗。NAS 副本也要核對雜湊。
   - 目錄與標記檔的建立**寫成腳本交給需求方執行**(`deploy/host2-setup-pa-archive.sh` 加 `nas` 參數,比照 `ad`;腳本需要 root 的部分註明,**不要自己執行**)。
   - 歸檔檔不含 SD 原文與權杖(從 ClickHouse 表匯出,表裡本來就沒有)。
5. **部署與設定檔**(敏感變更):`deploy/docker-compose.yml`(`netops-ingest` 與 `netops-clickhouse` 的本機 / NAS 歸檔掛載)、`deploy/{test.env.example,netops-prod.env.example}`(新增變數、預設值;**NAS 歸檔開關預設關**)、`.gitlab-ci.yml` 必要處(`check:ingest-int` 的 `changes` 路徑等)。**不重啟既有服務的部署不可失敗**:缺掛載目錄時 Compose 不可讓整個指令失敗(比照 `ad-archive` 的處理)。

**不做**:API、規則、前端、`gateway-rbac.yaml`、事件單、AI(NS-8 以後);改接收端分流或遮罩(NS-5b 已做);自己套用 migration 或操作主機。

### 測試
- **單元**(`backend/test/unit/`):`parseNasSyslog()` 涵蓋 PARSING 全部樣本種類(用假值另外寫):三種 `Connection`、未知 `event_id`、`System`(已知與未知訊息)、`WinFileService` 的 delete / rename(File / Folder)、`write` / `create` / `move` / `read`(假設格式,與 rename 同結構,標明是假設);AD / 本機帳號;`fname` 切分(含檔名含 ` -> `、跨共用資料夾改名、找不到 ` -> /`);`fsize` 各單位與 `NA`;跳脫字元;BOM;超長;惡意輸入耗時有上限;**任何輸出不含假權杖**。歸檔:兩份寫入、NAS 失敗不影響本機、NAS 標記檔不存在、雜湊不符、敏感清單為空。落後告警門檻與遺漏區間偵測。
- **`test:int`**(`backend/test/integration/`,**真 Redis + 真 ClickHouse**,一次性本機容器;套用你寫的 migration):寫入、MV 聚合(含「非敏感 Read 只進彙總」)、重讀同一批無重複(token)、歸檔列數與雜湊核對、ClickHouse 暫時失敗後可重送。沒有跑到就寫「沒有跑」與原因,**不可寫成通過**。
- `npm run typecheck`、`npm run build`、`npm test`。
- 測試報告 `docs/test-reports/YYYY-MM-DD-ns-7.md`(格式見 `AGENT.md`「AI 分工」)。

### 規則(違反就退回)
- 不推 `develop` / `main`、不 force push;**只開 MR(→ `develop`),不合併**;分支只推 `origin`。遇到衝突停下,依 `../AGENT.md` §9.3 列出影響。
- **建 MR 時勾選 Squash commits**(API 帶 `squash: true`)。
- **測試失敗不得刪除、放寬、跳過或調整門檻**;修正程式本身的錯誤可以。無法修正時寫進測試報告,說明原因與建議。
- **樣本與任何真實資料(帳號、IP、主機名稱、路徑、權杖)都不可進 repo**(程式、測試、文件、MR 描述、commit 訊息都一樣);測試資料用假值另外寫。
- **不寫入測試區 / 正式區**、不連 NAS、不登入主機、不改主機防火牆;不在對話或檔案放任何密碼、金鑰、Token,不開啟 `.env`。需要在主機或 DSM 上做的事,寫成步驟交給需求方與 Claude。
- 不改 `pa-collector/`;不重啟、不重建 `netops-pa`、`netops-ad-receiver`。
- 只改本次需要的檔案;新增套件前先問。
- **敏感變更**(ClickHouse DDL / migration、`deploy/docker-compose.yml`、`.env*` 範本、`.gitlab-ci.yml`、`deploy/host2-setup-pa-archive.sh`、`deploy/clickhouse/`)合併前**需要 Claude 審查紀錄**;MR 描述列出這些檔案並寫「審查者:Claude」。
- **功能 MR 不改 `docs/HANDOFF.md`、`docs/API.md`、`docs/PROJECT-MAP.md`、`docs/IMPL-PLAN.md`**,需要更新的內容列在回報裡。修正紀錄照 `AGENT.md` §11 寫在 `docs/DevelopmentProcess/BackendCorrection.md`(新紀錄加在最上方)。
- **遇到要需求方決定的事就停下來問**;規劃書寫不清楚或和現有程式、樣本衝突時也一樣。
- **migration 只寫不套**;MR 描述第一行寫「**合併前必須先套 migration**」。

### 回報
1. MR 編號、分支、commit(MR 描述寫明已勾 Squash)
2. 做了什麼、對應規劃書哪一節
3. migration 檔清單、與規劃書 §4.2 不同的欄位與理由、套用與回滾步驟
4. `[meta sequenceId]` 去重評估與需要的實測資料
5. 落後告警的心跳欄位名稱與門檻、歸檔本機 / NAS 兩份的設定變數與上線前需求方要做的事(建目錄腳本、掛載)
6. 容量建議:加開 Write 後 `NAS_FILES_MAXLEN` 與 `NAS_REDIS_BUDGET_BYTES` 是否要調(這是接收端設定,**你不要改**,只提建議)
7. 測試指令與結果(通過 / 失敗 / 略過)、測試報告路徑;`test:int` 沒跑到要寫「沒有跑」與原因
8. 敏感變更清單(請 Claude 審查)
9. 要補進 `HANDOFF` / `API.md` / `PROJECT-MAP` / `IMPL-PLAN` 的內容(你沒改的)
10. 與規劃書不同的地方與理由、需要需求方決定的事
