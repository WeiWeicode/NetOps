# NetOps 交接

> 接手時先讀 `AGENT.md`,再讀 `docs/ARCHITECTURE.md`、`docs/IMPL-PLAN.md`。

> 2026-11-23:WR-1 / PR / TS 累積的待寫文件已由 docs MR(`docs/pr-ts-docs`)補齊:API.md §10.3、§11、§12、§13、§14,PA-LIVE-PLAN §4,ARCHITECTURE D22,IMPL-PLAN、PROJECT-MAP、`deploy/RUNBOOK-prod.md` §7–§8,DevelopmentProcess 四份紀錄;下列各段「下一步」裡的「docs MR」項目以此為準(合併後視為完成)。

## 2026-12-24 收工:Redis 滿造成 12-21 ~ 12-23 缺 PA log,修正已上正式區、TRAFFIC 已補齊

- **起因**:12-21 GSMC-DC1 約 350 萬筆 4776(工作站 `DESKTOP-RODQCD9`、空帳號)塞滿 `netops-redis` 2 GB,12-21 12:54 ~ 12-23 10:23 兩區 `netops-pa` 寫不進去、丟棄 log。需求方 12-24 確認:`DESKTOP-RODQCD9` 是系統工程師建立的虛擬機,在備份資料,檔案太多導致。
- **修正(已上兩區)**:!351(AD Stream 上限 50 萬筆;Gemini 審查 `docs/reviews/2026-12-23-ad-stream-maxlen.md`)、!352(補漏卡住、丟 log 提示;`docs/test-reports/2026-12-23-backfill-stuck-log-loss.md`)。測試區 12-24 08:14 部署;正式區 release !353,08:31 部署 `f07eb44f`。
- **部署後檢查(12-24,唯讀)**:兩區容器 healthy、`eventsMaxLen` 500000、`netops-pa` 沒有重建(不用重新 Commit Syslog)、PA / AD 持續寫入、`drops.json` 沒有新的遺失期間。部署時 ClickHouse 重啟,出現短暫的 `ClickHouseError`(AD 對帳、每小時摘要),之後沒有再出現。
- **補資料(只含 TRAFFIC)**:12-21 ~ 12-23 兩區 FTP 對帳都是 `ok`。

  | 日期 | 測試區補回 | 正式區補回 |
  | --- | ---: | ---: |
  | 12-21 | 600,904 | 838,604 |
  | 12-22 | 3,065,313 | 3,747,638 |
  | 12-23 | 892,687 | 1,137,478 |

- **補不回來**:這段期間遺失的威脅、URL、資料過濾 log(FTP 補漏只補 TRAFFIC)。12-22 的 AI 每日摘要是用缺漏的筆數產生的(寫「連線數 -41%」,實際約 -1.7%),沒有重做。
- **還沒做**:
  - 流量總覽的遺失提示畫面沒有實際看過。
  - `netops:ad:dir` Stream 只有 2 天保留、沒有筆數上限(審查 P3-2),要另開 MR。
  - 丟 log 只在流量總覽與日誌提示,沒有寄 Email。
- **注意**:同樣的備份再跑時,AD Stream 超過 50 萬筆的部分會被修剪,來不及寫入 ClickHouse 的 AD 事件會遺失(記為 `undelivered-trimmed`)。Redis 滿了的處置見 `deploy/RUNBOOK-ad.md`。

## 2026-12-17 收工:NAS 監控(NS-12)已上正式區,剩隔天查核與上架驗收報告

> NAS 接手從這一段開始;上架步驟與回滾看 `docs/NAS-PROD-PLAN.md`,規則與決定看 `docs/NAS-SYSLOG-PLAN.md` §5.2、§8、§10(NQ30、NQ31)。

- **已完成**:
  - 12-16 Gemini 做的 NS-9 前端(!338)、NS-10 關聯與 AI(!339)、分析儀表板(!342)已合併;測試區驗收三次(!340、!343、!346)。
  - 第二次驗收修正 !344(接收端背壓不丟 log、AI 時間改台北、NaNa 部門、全域丟棄定義)與建立 log !345(NF-3 / NF-4 恢復、新增 NF-8 危險檔、NF-9 大量程式 / 套件檔,規則改在 ClickHouse 先篩選彙總),Claude 審查並修正,審查紀錄 `docs/archive/reviews/2026-12-17-nas-file-create.md`。
  - **NS-12 上正式區**:計畫 !347、release !348;10:07 DSM 傳送日誌改指 `10.10.130.122:51296`,測試區改吃正式區轉送;正式區五頁、證據抽屜、AI 摘要畫面驗收正常,丟棄 0,已有 NF-3、NF-8 發現。
  - 主機 2、3 加 RAM 後 WSL 上限改為 12 GB / 15 GB(`.wslconfig`,舊檔備份 `.bak-20261217`)。
  - 主機 3 `D:\wsl-startup.ps1` 補上 NetOps portproxy 51293–51296(開機會 reset;今天重開機後 PA / AD 斷約 1 小時,PA Syslog 經網通重新 Commit 恢復)。手冊見 `deploy/RUNBOOK-nas.md` §6.2 第 3 步。
- **需求方決定(照做,不要重新討論)**:
  - NQ31:大量建立的帳號「開會時會提出是否異常,保留異常」— 不加白名單、不改門檻。
- **下一步(12-18,依序;都是唯讀查核,結果寫進 `docs/test-reports/2026-12-18-ns-12-prod-acceptance.md`)**:
  1. PA 10:03–10:14(12-17)斷線那段,08:10 FTP 對帳有沒有補回。
  2. 02:30 後本機與 NAS 副本各有 12-17 的 Parquet;ingest `nasArchiveState` 沒有錯誤。
  3. **ClickHouse 歸檔到 NAS(需求方追加)**:主機 3 NAS 掛載點上 PA、AD、NAS 各自有 12-17 的歸檔檔案、大小合理,與 ClickHouse 當天筆數對得上;沒有或失敗就停下回報,不重跑、不改設定。
  4. 正式區整天資料下 findings 24 小時查詢時間(5 次,無快取 < 5 秒)。
  5. 正式區 `dropped`、`droppedBackpressureTimeout` 仍為 0;`netops-clickhouse` 記憶體(上限 2 GiB)。
- **要需求方決定**:
  - NAS 檔案操作明細(建立 / 刪除 / 改名 / 搬移)目前只歸檔「敏感共用資料夾」,正式區清單是空的,所以不會長期保留(ClickHouse 明細 30 天刪除)。要填敏感資料夾清單,還是改成全部歸檔?
  - NF-8 方向控制字元目前只偵測規格的 6 種,要不要擴大?
  - 「事件查詢」頁也顯示完整路徑(原規則寫只在證據抽屜),可以嗎?
  - 第三次驗收 P4:NF-8 兩筆看來是工具自動寫入的檔案,確認來源工具後決定要不要依目錄豁免。
- **上架後還沒做**:
  - viewer(非網管帳號)看證據抽屜應打不開,三次都沒有實測;找一位一般權限同事點一次。
  - DC 4625 / 4771 / 4776 取樣(正式區 `adCorrelationEnabled` 維持關閉)。
  - 網管 6 份清單(服務帳號、管理員、IT 管理 IP、敏感共用資料夾等)都未設定,影響 NA-6、NF-1–NF-6 誤報量。
  - `deploy/host2-setup-pa-archive.sh` 在主機 3 的「uid 1000 寫入測試」會失敗(`/srv/giga-netops` 是 root 700),腳本待修(部署腳本屬敏感變更,要另一方審查)。
  - `netops-prod.env.example` 補 NAS 歸檔與 Stream 上限鍵(`.env*` 範本,要另一方審查)。
  - 第三次驗收 P3(共用帳號徽章部門)、P5(`kpi.fileWrite` 等於建立筆數)小修。
  - 第 2 週依實際觸發量調門檻(NQ7)。
- **注意**:正式區 AI 摘要把那個大量建立帳號講得很重(建議「立即斷網隔離」),開會前若有他人看頁面,先說明是已知、待會議討論的帳號。
- **不要再拿測試區筆數和正式區對帳**:測試區現在吃轉送,尖峰可能少收。

## 2026-12-16(紀錄)NAS:NS-8 合併並驗收,NS-9/NS-10 交 Gemini

> NAS Syslog 監控(NS)接手從這一段開始;規格、各批狀態與卡點看 `docs/NAS-SYSLOG-PLAN.md` §8,需求方決定看 §10(NQ23–NQ29)。

- **已完成**:
  - NS-7 ClickHouse 與 ingest(!333)、NS-8 API / 偵測規則 / 設定 / 權限(!335,`develop` `92518eb`,pipeline 1794 部署測試區含 `rbac-test`)。
  - 測試區 13 支 `/api/netops/nas/*` 草稿路由已發佈。
  - 測試區驗收(!336,`docs/archive/test-reports/2026-12-16-ns-8-acceptance.md`):通過 4(admin API、設定寫入與 409、Move 解析、CSV 匯出)、失敗 0、未測 2(viewer 實際 403、DC 取樣;需求方決定先略過)。測試區 `nas/config.json` 現為 version 1,內容同預設、清單全空。
  - NQ26:SMB 傳輸日誌只收 Move / Delete / Rename;NF-7 與 AD 4625 / 4771 對應預設關閉。
- **下一步(依序)**:
  1. **NS-9** 前端(Gemini,分支 `feature/nas-ui`):`docs/archive/GEMINI-PROMPT-NS9-10-RUN.md`,搭配 `archive/GEMINI-PROMPT-NS9.md` 與 `archive/GEMINI-PROMPT-NS9-ADDENDUM.md`。
  2. **NS-10** 關聯與 AI(Gemini,分支 `feature/nas-correlation`,從 NS-9 分支開;NQ28):含 NS-8 審查小修與每日統計 `nas` 指標(NQ29)。合併順序 NS-9 → NS-10。
  3. **NS-11** 測試區一次驗收(需求方與 Claude)。
  4. **NS-12** 正式區上架(需求方與 Claude,`deploy/RUNBOOK-nas.md` §6)。
- **待補驗收項**:
  - viewer 實際 403(沒有測試帳號;線上權限設定查核已與規劃一致),最晚 NS-9 畫面驗收時補。
  - DC 取樣(4625 / 4771 / 4776,以名稱與 IP 各連一次);完成前 `adCorrelationEnabled` 維持 `false`。
  - 跨共用資料夾 Move(既有 138 筆都是同一共用資料夾內搬移)。
- **正式區前要記得**:**主機 3 校時**是 NS-12 前置條件(NQ27);`deploy-prod` 後要**發佈 Gateway 草稿路由**,否則 `/api/netops/nas/*` 全部 404。
- **工作方式**:Gemini 做 NS-9 / NS-10 期間與主討論串共用同一個 checkout,期間主討論串只做唯讀 git。

## 2026-12-15 紀錄:NAS Syslog NS-5b 權杖遮罩已合併,下一批 NS-7

> 以下為 12-15 當時的紀錄,目前狀態看上一段。KB / AO 段的待辦仍在下面。

- **已合併 `develop`**:NS-2 解析對照表(!329)、NS-3 決策登記(!326)、NS-5 `netops-nas-receiver`(!327)、**NS-5b 接收端權杖遮罩(!331,`f531c22`)**;NS-4 埠號 51296(Gateway !43)。NS-6 測試區接通:`GSMC-NAS` 約 11:10 起以 TCP + TLS、IETF 送到 `10.10.130.124:51296`。
- **NS-5b 內容**:`backend/src/nas-receiver/mask.ts` `maskNasRaw()` 在寫 Redis 與 `mirror.enqueue` 之前,把 `[synolog@6574]` 同段 `event_id="0x0014"`(DSM 登入成功)的 `arg_5` 值換成 `<redacted>`,其餘位元組不動;值未正常結尾時自 `arg_5="` 遮到結尾。Gemini 實作,Claude 審查(note 2124)發現 M1「fail-closed 依賴參數順序」,需求方指示由 Claude 直接修(`be2df5e`,note 2127)。`npm test` 1063 通過。測試報告 `docs/archive/test-reports/2026-12-15-ns-5b.md`(§6 為修正後重測與已知限制)。
- **部署**:合併後 develop pipeline 1779 會重建測試區 `netops-nas-receiver`(`NETOPS_NAS_RECEIVER=1` 時)。**部署後確認**:`netops:nas:status:GSMC-NAS` 計數持續增加、丟棄數為 0;之後新進的 `0x0014` 在 Redis 是 `arg_5="<redacted>"`(唯讀 `XREVRANGE`,不印 `arg_5` 原值)。
- **待需求方決定**:
  1. 測試區 Redis Stream `netops:nas:log:events` 內 NS-5b 部署前收進的 `0x0014` 權杖原文(2 天保留期,約 12-17 自然修剪):提前清除或等它過期。
  2. 遮罩要不要改成允許清單(`Connection` 只有 `0x0004` 保留 `arg_5`,其餘遮罩);目前只遮 `0x0014`,SSH 登入成功等沒有樣本。
- **下一步(依序,每批上一批合併後才開)**:
  1. **NS-7**(Gemini,`docs/archive/GEMINI-PROMPT-NS7.md`,分支 `feature/nas-ingest`):ClickHouse migration + ingest + 冷歸檔。**含 DDL,合併前需求方與 Claude 先套測試區 migration**;歸檔目錄腳本由需求方執行。
  2. **NS-8**(Gemini,`archive/GEMINI-PROMPT-NS8.md`):開工前需求方要提供 §9 第 6 項清單(管理員帳號、重要共用資料夾等);NQ17 的 DC 端欄位與 NA-4 自動封鎖樣本〔待實測〕由需求方與 Claude 補。
  3. **NS-9**(UI)與 **NS-10**(關聯與 AI)在 NS-8 合併後可並行;**NS-10 開工前主機 3 要先校時**(R12)。
  4. NS-11 測試區驗收、NS-12 正式區上架由需求方與 Claude 做。
- **仍缺**:類別 4(系統狀態)樣本;SMB 傳輸日誌 Write / Create / Move(離峰重啟 SMB 才能開,NF-3、NF-4 等它)。

## 2026-12-14 收尾:KB-1 Windows 更新 KB 目錄已上正式區

> 接手從這一段開始;下面「2026-12-14 收尾:AO」段的「下一步 KB-1」已完成。已完成工作的測試報告、審查紀錄、Gemini 提示詞與 AV / IR-RP 上架清單已搬到 `docs/archive/`(本次 docs MR)。

- **開發與審查**:Gemini 做 KB-1a / 1b / 1c(!315 / !316 / !317,migration `20261214025856_kb1-winupdate-catalog`、`gateway-rbac.yaml` 新增 `netops.kb-catalog.read/write` 與按鈕 `netops.winupdate-kb.mark`,只給 `netops-admin`);Claude 審查兩輪通過(!315 note 2029/2034/2045、!316 note 2030/2035/2046、!317 note 2033/2036/2047)。
- **需求方決定(照做)**:首次同步 4 個月內 Windows LCU 全進「觀察中」;保留 3 個新錯誤代碼(`NETOPS_KB_CATALOG_COOLDOWN` 429、`NETOPS_KB_STATUS_VERSION_CONFLICT` 409、`NETOPS_KB_CATALOG_AUTHOR_UNKNOWN` 403);**公司沒用 Hotpatch,Hotpatch KB 排除**(不算需要未裝、不自動進觀察中,清單仍顯示並標示)。
- **測試區**:驗收(!318)發現 B1–B8(舊月份 KB 被標成較新月份、10 月 MSRC 月檔 32.9 MB 超過上限等);Gemini 修 !319,Claude 審查兩輪(note 2055 / 2057,第 1 輪 M1:upsert 改為保留較早發布月份);複驗通過 7、未驗 4、失敗 0(!320,`docs/archive/test-reports/2026-12-14-kb-1-uat.md` §7)。
  - 教訓:**KB-1 曾在測試區 migration 套用前就合併**,部署後首次同步寫入失敗(`Invalid object name 'netops.kb_item'`),補套後正常。有 migration 的 MR 合併前要再提醒一次。
- **正式區**:需求方先以 `netops_prod_migrate` 對 `giganexus_gw` 套 migration(Claude 唯讀確認三張表、四個索引、`kb_status_history` DENY UPDATE / DELETE)→ 合併 !321(`main` `1acf010`,pipeline 1743:build / deploy / rbac-prod 成功)。首次同步 MSRC 4/4 月、212 KB,目錄 1,793 筆,自動觀察中 61。唯讀驗收通過 6、未驗 2(!322,`docs/archive/test-reports/2026-12-14-kb-1-prod-acceptance.md`)。
- **資源**:`netops-api` 平時約 410–460 MiB,MSRC 同步時峰值約 782–860 MiB(測試區量測);主機 3 WSL 7.9 GB、可用約 2.9 GB,目前容得下,新增服務前要再評估。
- **未驗 / 待辦**:
  - viewer 帳號看不到 KB 目錄(沒有測試帳號);正式區冷卻倒數(第一次按「更新 MSRC 目錄」時順便看)。
  - 測試區另 7 個 Hotpatch KB 仍是「觀察中」(修正前自動標的),需求方決定改「不適用」,尚未改(只影響測試區)。
  - 測試區測試資料:KB5143578 停在「暫緩」、KB5143580「觀察中」;INC-2026-0012、0013 已結案,INC-2026-0010、0011 仍未結案。
  - PA User-ID 的 FTP 已 3 天沒有新檔(正式區日誌 2026-12-14),GlobalProtect / User-ID 11/29 超過 FTP 保留期限無法補;**需求方 12-14 決定先不查**。
  - 「2026-12-14 收尾:AO」段的待辦(網通確認 Certone_FileServer、mail release、存取日誌遮罩 `q`)仍在。
  - KB-2 ~ KB-5(派送)與 KB-0(WSUS 納管)維持暫停。

## 2026-12-14 收尾:AO-2 ~ AO-7 已上正式區;下一步 KB-1

> 下面 2026-12-11 段的「下週依序」第 1–3 項已完成;第 4 項 KB-1 見上一段。

- **測試區複驗**:MR !307 修正 9 項全部通過(!308,`docs/archive/test-reports/2026-12-14-ao-uat-recheck.md`)。
- **正式區第一次上架**:!310(`main` `f2f92cc`,pipeline 1719:build / deploy / rbac-prod 成功);網通重新 Commit PA-560 Syslog、GigaItApp 發佈路由後唯讀驗收通過(!312,`docs/archive/test-reports/2026-12-14-ao-prod-acceptance.md`):VPN 群組 25/26 對到 PA 規則、V6 24 組、V7 無啟用規則 1 組。
- **正式區第二次上架**:!313(`main` `f2cab6f`,pipeline 1724:build / deploy 成功;rbac-prod 不需執行),OU 樹邊框修正(!311);需求方已在畫面確認通過。部署後 10:45 Syslog 仍在接收、dropped / rejected 為 0,沒有重新 Commit。
- **同批上架**:VPN 熱力圖(G5)星期列加月/日(!309)。
- **待辦**:
  - 網通確認 `VPN-GSMC-Certone_FileServer`(2 人)沒有 PA 規則、Group Mapping 的 `vpn-gsmc-mail release` 在 AD 找不到。
  - 測試事件單 `INC-2026-0010`、`INC-2026-0011`(測試區)結案。
  - 事件單會保存 NaNa 姓名部門,`netops-viewer` 可看(12-11 決定維持現狀)。
  - 存取日誌遮罩查詢參數 `q`(!307 審查 L1,另開項目)。
  - 2026-12-11 段的其他待確認項(`10.10.130.190`、Q6、Agent 簽章、AO §12 M1–M3)本次未處理。
- **下一步**:KB-1(`docs/archive/GEMINI-PROMPT-KB1.md`,照 2026-12-11 段第 4 項)。

## 2026-12-11 本週收工:AO-2 ~ AO-7 已在測試區,驗收發現 P1 待修;下週做 AO 修正與 KB-1

> 下週接手從這一段開始。順序:先把 `docs/archive/GEMINI-PROMPT-AO-UAT-FIX.md` 交 Gemini,做完再交 `docs/archive/GEMINI-PROMPT-KB1.md`(同一個 repo,不要同時改)。

- **本週已完成**:
  - **AO-2 已上正式區**(!299,main pipeline 1694;正式區 `giganexus_gw` 已套 ao2a);D52 正式區 → 測試區轉送已開;`GSMC-DC1` 升級 Agent 0.2.0(**未簽章** CI 產物,tag `netops-ad-v0.2.0`、pipeline 1695)並開 `[directory]`,第一次完整快照 1,595 物件兩區都 `ok`。
  - **AO-3 + AO-4**(!300)、**AO-6 + AO-7 + N6–N13**(!301)、AO-2 文件收尾(!302)都已合併 develop 並部署測試區(pipeline 1704 全部成功)。!301 重建了測試區 `netops-pa`,網通已重新 Commit PA-560 Syslog(中斷約 3 分鐘)。
  - Claude 審查紀錄:!300 note 1979、!301 note 1985 / 1994、!302 note 1995(敏感變更 `gateway-rbac.yaml`、compose、env 範本、`pa-collector` 都有審查紀錄)。
  - **測試區驗收**(報告 MR **!303**,`docs/archive/test-reports/2026-12-11-ao-3-7-uat.md`,只開未合併):通過 16、失敗 3、略過 5(netops-viewer 權限依需求方指示未實測)。
- **驗收發現的問題(修好前不上正式區)**:
  - **P1(高)**:PA 規則的 `sourceUsers` 是完整 DN(`cn=…,ou=vpn group,dc=gsmc,…`),`parsePolicySourceUser` 解析不了 → 26 個 VPN 群組都對不到規則;V6 檢查 0 個群組卻顯示「全部有使用」;V7 誤報 23 筆。
  - P2 內建群組說明含「Password」被誤遮罩;P3「立即同步」冷卻秒數不倒數;P4 事件單時間範圍偏 8 小時。
- **需求方 2026-12-11 決定(照做)**:
  - AO 驗收問題全部交 Gemini 修;**AD 部門 / 職稱空白(534 人全空)時用 NaNa 補**,畫面標來源;權限盤點 ④ 加開事件單按鈕;⑥ 的手機另列「行動裝置」。提示詞:`docs/archive/GEMINI-PROMPT-AO-UAT-FIX.md`。
  - **KB(Windows 更新)先做 KB-1 + 標記與事件,不含派送**;**WSUS 暫不納管(KB-0 不做)**,資料只用 SmartIT、MSRC、release health;KB-2 ~ KB-5 派送維持暫停;Gemini 做、Claude 審查。提示詞:`docs/archive/GEMINI-PROMPT-KB1.md`(企劃 §9 的 `netops.kb.read/write` 與知識庫撞名,改用 `netops.kb-catalog.read/write`)。
  - 新增讀取 PA Group Mapping(唯讀)已同意;事件單 `ad-object` 證據維持現狀(viewer 可見姓名部門,比照 SmartIT)。
- **下週依序**:
  1. 需求方合併 !303(驗收報告)與本文件 MR。
  2. Gemini 修 AO 驗收問題 → Claude 審查 → 子串帶需求方複驗(重點 P1:VPN 群組要對到 PA 規則、V6 / V7 數字合理)。
  3. AO 系列上正式區:develop → main;正式區 GigaItApp 發佈 AO-3 / AO-4 / AO-6 新路由並按 `rbac-prod`;**`netops-pa` 會重建,先約網通,部署後重新 Commit PA-560 Syslog**,確認 `syslogOkAt` 與流量恢復。
  4. Gemini 做 KB-1(三個堆疊 MR,1a 有 migration:合併前需求方先套 `giganexus_gw_test`,Claude 唯讀確認後才合併)→ Claude 審查 → 驗收。
- **待確認 / 待辦**:`10.10.130.190` 是否屬 VPN 基本權限目的(`NETOPS_AD_VPN_BASE_DESTINATIONS`);Q6 高權限 VPN 群組清單(網管);Agent 0.2.0 補 S1 簽章或確認 DC 可接受未簽章版本;AO §12 會議提案 M1–M3;graphify 文件部分 `/graphify --update`(本機,合併後做)。
- **需求方清理**:驗收建的事件單 `INC-2026-0010` 可結案;已完成的子串可封存。

## 2026-12-11(紀錄):AO-2 正式區上線與 GSMC-DC1 首次快照完成、!300 已合併、AO-6/AO-7/N6–N13 開發完成待審

- **已完成**:
  - **AO-2 正式區上架(!299,main pipeline 1694)**:正式區 SQL Server `giganexus_gw` 已套用 migration `20261210071320_ao2a-ad-directory`(5 張表 + `ad_object_change` DENY),`deploy-prod` 成功。
  - **D52 正式區 → 測試區轉送已開啟**:主機 2 / 主機 3 轉送設定與防火牆上線,兩區收到的 AD 事件筆數一致。
  - **`GSMC-DC1` 升級 Agent 0.2.0 並啟用目錄同步**:以受保護 tag `netops-ad-v0.2.0`(pipeline 1695)由 CI 產出的**未簽章版本**(`netops-ad-agent.exe` SHA-256 `FD458EC022E690A416BDDCF40667322166C14F6AEC3008A88C705093E907807C`,未走 S1 簽章)完成 `GSMC-DC1` 升級並開啟 `[directory] enabled = true` + `Restart-Service NetOpsAdAgent`,第一次完整快照 **1,595 物件**在正式區與測試區皆成功寫入(`status = 'ok'`)。
  - **!300(AO-3「網域物件」頁 + AO-4「VPN 群組連動」V1–V5)已合併進 `develop`(`8cd0c60`)**。
  - **AO-2 上線收尾文件(`docs/ao2-prod-runbook`)**:修正 `deploy/RUNBOOK-ad.md`(§7.0 `-ExecutionPolicy Bypass` 首次安裝與升級範例、§10.3/§10.4 改 `Restart-Service NetOpsAdAgent`、§10.5 註明增量 `failed` 由下次完整快照補齊、§11 主機 2/3 機密腳本實際位置與 `netops.env.bak-mirror` 警示),並封存 `GEMINI-PROMPT-AO2.md` 與 4 份 12-10 AO-2 / mirror 測試報告至 `docs/archive/`(保留 `2026-12-11-ao-3-4-objects-vpn.md` 待驗收後再封存)。
  - **AO-6(V6/V7 + PA Group Mapping)、AO-7(SmartIT S1–S3)、審查建議 N6–N13** 已由 Gemini 完成並開 MR **!301**(`feature/ao-6-7-n-fixes` → `develop`),待 Claude 審查。
- **下一步與待辦**:
  1. **Claude 審查 !301**(`feature/ao-6-7-n-fixes`:AO-6、AO-7、N6–N13,含敏感變更 `deploy/docker-compose.yml`、env 範本與 `pa-collector/netops_pa/policies.py`)與本文件 MR **!302**(`docs/ao2-prod-runbook`)。
  2. **部署注意事項(!301 重建 `netops-pa`)**:!301 改了 `pa-collector/`,**測試區與正式區部署後都要請網通重新 Commit PA-560 Syslog**;隨後進行 AO-3 / AO-4 / AO-6 / AO-7 測試區畫面與實機驗收(含 30 天 ClickHouse 原始流量查詢效能與 PA Group Mapping 實機 XML 驗證)。
  3. **Agent 0.2.0 補簽章**:Agent 0.2.0 補簽章(S1 流程)後於 `GSMC-DC1` 重新安裝,或確認 DC 是否接受未簽章版本。
  4. **待需求方 / 網管確認**:`10.10.130.190`(SmartIT)是否屬於 VPN 基本權限目的清單(`NETOPS_AD_VPN_BASE_DESTINATIONS`);以及高權限 VPN 群組清單(Q6)。
  5. **KB 派送暫停**:先專心完成 AO 系列驗收與上線,WSUS / KB 派送項目暫緩。
  6. **AO §12 下週會議提案**:M1(GlobalProtect Allow List 收緊)、M2(AD 說明欄規範)、M3(長期未使用規則清理)。

## 2026-12-11(紀錄,Gemini 寫):AO-3「AD 網域 › 網域物件」頁與 AO-4「VPN 使用紀錄與 AD 群組連動」V1–V5 開發完成(已合併 !300)

- **已完成**(分支 `feature/ao-3-4-objects-vpn`,基於 `origin/develop` `d6c6147`,不含 DB migration;已依 Claude 2026-12-11 審查修正 M1–M5、S1–S5、S7 並推送開 MR):
  - **AO-3 後端 + 前端**:
    - 新增 `POST /v1/ad/directory-runs/:runId/deletion-confirmations`(20% 刪除防護人工確認入口,單一交易 `UPDLOCK, HOLDLOCK` 綁定 `runId`,寫入 `confirm-{runId}`、`computer='manual'`、`status='ok'` 新基準,`message` 只記工號、`x-audit-level: body`)、`GET /v1/ad/ou-tree`、`GET /v1/ad/objects`(分頁與篩選,Q17 NFKC 遮罩且關鍵字搜尋排除已遮罩密碼說明防側通道)、`GET /v1/ad/objects/export`(UTF-8 BOM CSV,上限 10,000 筆回 422,Q17 遮罩)、`GET /v1/ad/objects/:guid`、`GET /v1/ad/objects/:guid/changes`、`GET /v1/ad/health-checks`(9 大盤點,Q17 不回明文)、`GET /v1/ad/vpn-groups`(依 DC/SmartIT 目的與協定判 `base`/`access`,排除 `database` 與 `ms-ds-smb`)、`PUT /v1/ad/vpn-groups/:guid`(樂觀鎖 409),並加 60 秒以 `finished_at` 失效的記憶體快取(S3)。
    - 順修 HANDOFF **N8**:`backend/src/print-openapi.ts` 傳入 `adDirectory: { worker: false }`,避免產生 OpenAPI 時啟動背景寫入工作。
    - 前端新增 `pages/ad/Objects.vue`(KPI 卡點選篩選、424 未同步引導、刪除警告確認橫幅與彈窗、立即同步與同步紀錄彈窗、左側 OU 樹 + 右側清單 + 匯出 + 明細抽屜 + 健康檢查分頁)與 `components/ad-objects/*`、`api/adObjects.ts`、`composables/useAdObjects.ts`。
  - **AO-4 V1–V5 後端 + 前端**:
    - V1:`GET /v1/vpn/sessions` 支援 `?group=` 篩選並補齊 AD 姓名 / 部門 / `vpnGroups`;`GET /v1/vpn/people` 補齊 AD 姓名 / 部門;`infra/db/vpn-sessions.ts` 提高 `accounts` IN 條件上限至 500 並正確處理 0 成員空陣列(`1 = 0`)。
    - V2:`GET /v1/vpn/groups`、`GET /v1/vpn/groups/:guid/members`(含群組成員異動紀錄與 VPN 歷史天數不足門檻提示)與前端 `VpnGroupsTab.vue`。
    - V3:`GET /v1/vpn/permission-review`(五大權限盤點異常,④ 明確區分 `unmanaged-domain` 與 `not-found`)與前端 `VpnPermissionReviewTab.vue`。
    - V4:事件單新增 `ad-object` 來源(`account`/`group`/`vpn-review`/`health-check`,白名單清理不存 `description` / `message`)與 `group` key 類型,物件明細抽屜、健康檢查與 VPN 權限盤點皆可一鍵開事件單。
    - V5:`GET /v1/vpn/timeline` 支援 `?group=` 依群組選人(超過 20 人依期間時數截取並標示 `truncated`),前端 `VpnTimelineTab.vue` 新增群組選單與截取提示。
  - **敏感變更(需 Claude 重點審查)**:`deploy/gateway-rbac.yaml` 新增選單 `netops.ad-object-page.read` 與按鈕 `netops.ad-object.resync`、`netops.ad-vpn-group.write`(皆只給 `netops-admin`);`netops.vpn-page.personal` 納入 `netops.ad-object.read`,**不改動 `netops.vpn-page.read`**,確保 `netops-viewer` 零 AD 物件權限。
  - **文件與報告**:同步更新 `docs/API.md`(§6.7、§15、§18)、`docs/PROJECT-MAP.md`、`docs/DevelopmentProcess/{NewFeatures,BackendCorrection,FrontendCorrection}.md` 與測試報告 `docs/archive/test-reports/2026-12-11-ao-3-4-objects-vpn.md`。
- **下一步**:
  1. 請 **Claude** 審查 `feature/ao-3-4-objects-vpn`(重點:敏感變更 `deploy/gateway-rbac.yaml`、Q17 密碼遮罩與搜尋防側通道、VPN 群組 / 權限盤點邏輯與前後端測試)。
  2. 合併後確認測試區 `rbac-test` 與 GigaItApp 新路由草稿發佈(12 支 AO-3 / AO-4 端點),再進行測試區畫面驗收。
  3. 依企劃後續推進 AO-6(V6–V7 PA 流量交叉)與 AO-7(SmartIT S1–S3,含 V3-⑥)。

## 2026-12-11(紀錄):AO-2c 已合併上測試區,receiver 轉送(!298)解完衝突待審查

- **已完成**:
  - **AO-2c !296 已合併**(`55606e9`),develop pipeline 1690 全部成功(含 `deploy-api-test`、`rbac-test`)。Claude 審查 M1:刪除防護的基準原本會取到觸發防護的 `warning` 批次,導致防護只擋一次;Gemini 改成只取 `status = 'ok'` 的完整快照(`getLastOkFullRunTotal`,`4d5861b`),複審通過(MR 留言 note 1947、1953)。
  - `test:db-int`(`giganexus_gw_poc_test`,需求方執行):8 / 8 通過;**N3 第一次完整快照(1,600 物件 + 3,000 成員邊 + 1,600 異動)單一交易 5,905 ms**,低於 30 秒,不用改批次寫入(note 1954)。
  - **!298 receiver 轉送**:Claude 合入 develop 並解文件衝突(`c22d74f`,需求方 12-11 指示)。`deploy/RUNBOOK-ad.md` 的 AO 目錄同步維持 **§10**,**正式區轉送改為 §11**;程式自動合併,`npm test` 960 通過。
  - graphify 程式碼部分 12-11 完整重建(13,121 節點);文件部分(`/graphify --update`)等 !297、!298 合併後再補。
- **下一步**(依序):
  1. **Claude 審查 !298**(compose、env 範本、`host2/host3-set-ad-secrets.sh` 屬敏感變更)→ 需求方合併。
  2. 需求方照 `deploy/RUNBOOK-ad.md` §11 設定轉送(主機 2 產生 Token、防火牆 51295 加 `10.10.130.122`、主機 3 env),要 develop → main 上正式區。
  3. 正式區上架 AO-2:`giganexus_gw` 套 migration `20261210071320_ao2a-ad-directory`(需求方,`netops_prod_migrate`)→ develop → main。
  4. 需求方打 `netops-ad-v0.2.0` tag → S1 簽章 → 升級 GSMC-DC1 → 只在 GSMC-DC1 開 `[directory] enabled = true`(`RUNBOOK-ad.md` §10.3)→ Claude 唯讀確認第一次完整快照。
  5. AO-3 / AO-4(畫面),再 AO-6 / AO-7,最後 AO-5 驗收與文件。
- **待辦**:
  - **AO-3 要提供刪除警告的人工確認入口**(確認後寫一筆 `ok` 基準);沒有這個入口,真的大量刪除時每次完整快照都會停在 `warning`。
  - !296 審查建議 **N6–N9** 另外排:套用一直失敗時沒有上限、也不寫 `failed`;日誌只記 `err.name`;`print-openapi.ts` 會啟動背景寫入工作(應傳 `adDirectory: { worker: false }`);立即同步接受任何合法網域名。
- **注意**:
  - 本機沒有 `backend/.env`;`test:db-int` 用隱藏輸入的 pwsh 腳本設暫時環境變數(主機 `10.10.130.220`、`netops_app` / `netops_migrate`、`NETOPS_TEST_DB_NAME=giganexus_gw_poc_test`)。
  - NetOps 目錄 Claude 與 Gemini 共用:動手前先 `git status` 和 `git branch --show-current`。

## 2026-12-10 收工(紀錄):AO-1 / AO-2a / AO-2b 合併,AO-2c 待審,receiver 轉送開發中

- **已完成**:
  - **AO-1** Rust Agent 目錄同步(Agent 0.2.0,Claude)!292 已合併:LDAP 讀 user / group / computer / OU,屬性白名單(企劃 §4.3),鎖定改送 `lockoutTime`(Q16);目錄同步預設關閉。**還沒打 tag、沒簽章、GSMC-DC1 沒升級**。
  - **AO-2a** 5 張表 migration `20261210071320_ao2a-ad-directory` + `infra/db/ad-directory.ts`(Gemini)!294 已合併;Claude 審查 M1(群組成員外鍵會讓整次同步失敗 → 寫入前檢查並回傳 `skippedMembers`)已修。`test:db-int` 6 / 6(`giganexus_gw_poc_test`),**migration 已套 `giganexus_gw_test`**(Claude 唯讀確認表 / 索引 / 外鍵 / `ad_object_change` DENY),develop pipeline 1683 部署成功。**正式區 `giganexus_gw` 尚未套**。
  - **AO-2b** receiver `POST /ad/v1/directory`、心跳 `directory` 欄位與 `directoryResync`(Gemini)!295 已合併;Claude 逐欄核對 Agent `payload.rs` 與白名單一致。
  - 企劃決策 Q12–Q18 記在 `docs/AD-OBJECT-VPN-PLAN.md` §11(!291、!293);AO-2 提示詞 `docs/archive/GEMINI-PROMPT-AO2.md`。分工:Claude 只做 Rust Agent,AO-2 起由 Gemini 做、Claude 審查;AO-3 / AO-4 Claude 額度不夠就交 Gemini。
  - **需求方決定(2026-12-10)**:GSMC-DC1 Agent 只送正式區;改由**正式區 `netops-ad-receiver` 在背景轉送一份到測試區**(事件、心跳、目錄全部),主機 3 環境變數 `NETOPS_AD_MIRROR_ENABLED` 開關,測試區用轉送專用 Token + 允許 DC 名單,主機 2 防火牆 51295 要加放行 `10.10.130.122`。轉送模式下測試區的「立即同步」無效。Gemini 開發中(本機分支 `feature/ad-receiver-mirror`)。
- **下一步**(依序):
  1. **Claude 審查 AO-2c !296**(`feature/ao-2c-directory-writer`):寫入工作(consumer group、收齊分段才套用、逾時丟棄、刪除門檻 20%)、`GET /ad/directory-status`、`POST /ad/directory-resyncs`、`gateway-rbac.yaml`(敏感)、文件,並核對 !294 / !295 審查留下的 N1–N5。
  2. Claude 審查 Gemini 的 receiver 轉送 MR(compose、env 範本、機密腳本屬敏感)。
  3. 兩個 MR 合併後:需求方照 `RUNBOOK-ad.md` 新章節設定轉送(主機 2 產生 Token 放主機 3、防火牆、主機 3 env;要 develop → main 上正式區)。
  4. 正式區上架 AO-2:`giganexus_gw` 套 migration `ao2a`(需求方,`netops_prod_migrate`)→ develop → main。
  5. 需求方打 `netops-ad-v0.2.0` tag → S1 簽章 → 升級 GSMC-DC1 → 只在 GSMC-DC1 開 `[directory] enabled = true` → Claude 唯讀確認第一次完整快照寫入(正式區與測試區)。
  6. 之後 AO-3 / AO-4(畫面),再 AO-6 / AO-7,最後 AO-5 驗收與文件。
- **注意**:
  - 本機沒有 `backend/.env`;`test:db-int` 與 `db:migrate` 用隱藏輸入的 pwsh 腳本設暫時環境變數。`backend/.env.example` 的 `NETOPS_DB_MIGRATE_*` 與程式讀的 `NETOPS_MIGRATE_*` 不符(AO-2c 會修)。
  - 主機 2 WSL swap 快滿(3.4 / 4 GB)時 CI 的 `docker exec` 會卡住:12-10 job 5975 卡在 `test-upgrade.sh` 的 INSERT,取消後佔住 `concurrent = 1` 的 runner,後面的 job 一直 pending。處理方式是結束卡住的 `docker exec`;根本解決要排維護時段調 `.wslconfig`。
  - 需求方要清理:已停下的 Claude 子任務(已封存);下週會議提 AO §12 M1–M3;網管確認高權限 VPN 群組清單(Q6)。

## 2026-12-10(紀錄,Gemini 寫):AO-1(Agent 0.2.0)與 AO-2(AD 目錄快照接收、資料庫與寫入工作)

- **已完成**:
  - **AO-1**(`!292`,Claude,已合併 `develop`):`ad-agent` 升級至 **0.2.0**,新增本機 LDAP 目錄同步(`ad-agent/src/{directory.rs,directory/{attrs,payload,ldap,tests}.rs}`),支援 `agent.toml` `[directory]`(預設關閉)、屬性白名單(含 `lockoutTime` 三態與 `accountExpires`,Q16)、分段 gzip 上傳 `/ad/v1/directory`、心跳 `directory` 狀態與 `directoryResync`。
  - **AO-2a**(`!294`,Gemini 開發 / Claude 審查 M1 複審通過,已合併 `develop`):SQL Server 2012 schema `netops` 新增 5 張表(`ad_object`、`ad_group_member`、`ad_object_change`〔`DENY UPDATE, DELETE`〕、`ad_vpn_group`、`ad_sync_run`)、migration `20261210071320_ao2a-ad-directory`(只寫不套)、`infra/db/ad-directory.ts` 具名函式(單一交易原子套用、成員存在性檢查與 `skippedMembers`、遞迴 CTE 展開巢狀群組防循環上限 10)。
  - **AO-2b**(`!295`,Gemini 開發 / Claude 審查通過,已合併 `develop`):`netops-ad-receiver` 新增 `POST /ad/v1/directory`(gzip 防壓縮炸彈 ≤ 8 MB、屬性白名單再過濾、Token 網域核對、`runId+segment` 原子 Lua 冪等寫入 Redis Stream `netops:ad:dir` TTL 2 天)與心跳 `directory` / 原子消耗 `directoryResync`。
  - **AO-2c**(`feature/ao-2c-directory-writer`,Gemini 開發 / 待 Claude 審查):`netops-api` 背景寫入工作(`infra/redis/ad-directory.ts` consumer group `dir-writer`、`modules/ad-directory/{core/diff,writer,service,routes}.ts`),含收齊分段單一交易套用、30 分鐘逾時整批丟棄寫 `discarded`、重啟 pending 接續、20% 完整快照刪除防護、審查 N1–N5 處理;`GET /v1/ad/directory-status`(424 `NETOPS_AD_DIRECTORY_NOT_SYNCED`)與 `POST /v1/ad/directory-resyncs`(5 分鐘冷卻 429 帶 `details.retryAfter`);`deploy/gateway-rbac.yaml` 登記 `netops.ad-object.{read,write}`(只給 `netops-admin`);文件與 `deploy/RUNBOOK-ad.md` §10、`backend/.env.example` 同步更新。
- **下一步(需求方)**:
  1. 請 Claude 審查 AO-2c MR(含敏感變更 `deploy/gateway-rbac.yaml`)。
  2. 於開發機對專用整合測試庫 `giganexus_gw_poc_test` 執行 `cd backend && npm run test:db-int`,驗證 5 張表、M1 / N4、`DENY` 與 N3(1,600 物件 + 3,000 成員邊交易耗時)。
  3. 合併 AO-2c 前(或上測試區前),於開發機以 `netops_migrate` 對 `giganexus_gw_test` 執行 `npm run db:migrate`;合併後確認 CI `check:ingest-int`、`deploy-api-test`、`rbac-test` 通過,並於 GigaItApp 測試區發佈 `GET /api/netops/ad/directory-status` 與 `POST /api/netops/ad/directory-resyncs` 路由草稿。
  4. 依 `deploy/RUNBOOK-ad.md` §10 建立受保護 tag `netops-ad-v0.2.0` 建置簽章,於 `GSMC-DC1` 升級 Agent 0.2.0 並僅在 `GSMC-DC1` 開啟 `[directory] enabled = true` 驗證首次完整快照與立即同步。
  5. 繼續 **AO-3**(網域物件頁 API + 前端 + 選單/按鈕 RBAC + 健康檢查;**待辦:AO-3 要提供刪除警告的人工確認入口(確認後寫一筆 ok 基準)**)與 **AO-4**(VPN 使用紀錄與 AD 群組連動 V1–V5)。

## 2026-12-10 SmartIT §11 後續修正與 VPN VP-6 上正式區(收尾)

- **已完成**:
  - 合併(develop):!280(SmartIT O2 / O3 / O5 / O6、稽核匯出超限改 422、授權 429 帶 `details.retryAfter`)、!281(compose 傳入 8 個 `NETOPS_ENDPOINT_*`,未設定 = 程式預設,行為不變;Claude 審查紀錄在 MR)、!282(VP-6 審查保留項)、!284(AI kind `vpn`,只送統計)。Gemini 開發、Claude 審查。
  - 測試區驗收:SmartIT !286(12 / 0 / 1,略過 = 一般帳號 403)、VP-6 !287(9 / 0 / 3,略過 = 10 萬筆上限、今日 nodata、重試與草稿容錯,測試區重現不了或要寫入,單元測試涵蓋)。
  - **正式區上架** !288(develop → main),main pipeline 1669、映像 c9d8c54,`deploy-prod` 成功;無 migration、無 RBAC 變更(`rbac-prod` 未跑、不需要)。
  - **正式區驗收** !289:15 / 0 / 0。容器 8 個 `NETOPS_ENDPOINT_*` 都在且為空;NAS `netops-kb-prod-20261210.tar.gz` 與測試區備份都有 `endpoints/`(SMARTIT-PLAN §11 #10 完成)。
  - 三份驗收報告已封存到 `docs/archive/test-reports/2026-12-10-{smartit-followups-acceptance,vp6-acceptance,smartit-vp6-prod-acceptance}.md`。
- **觀察**(不阻擋):測試區網通 / IT 專區現為 11 台(12-08 為 10,資料變動);VPN AI 研判曾建議封鎖整個 /16 網段,依據不足,使用時人工判斷;正式區 VPN 資料從 12-09 起(符合預期)。
- **下一步**:
  1. **Gemini 第 5 批 docs**(`docs/vpn-smartit-docs`,提示詞 `docs/GEMINI-PROMPT-VP6-SI-FIX.md` 第 5 批,本機未追蹤):API.md、ARCHITECTURE、AGENT、PROJECT-MAP、DATABASE、`SMARTIT-PLAN.md` §11 標完成(#1–#7、#10)、VPN-REPORT-PLAN,並封存 Gemini 自己的 4 份 12-10 測試報告與兩份提示詞(`GEMINI-PROMPT-VP6-SI-FIX.md`、`GEMINI-PROMPT-MERGE-VP6-SI.md`)。Claude 審查後合併。
  2. **一般帳號 403**(需求方):非網管帳號打 `/api/netops/endpoint-audit/usb`、`/api/netops/endpoints`,應為 403。
  3. SMARTIT-PLAN §11 #9 軟體授權數:請 SmartIT 管理者維護授權數後才能判斷超用。
  4. 之後 SmartIT 功能改由 RustIt 取代(RustIt `docs/SMARTIT-FEATURE-BACKLOG.md`),NetOps SmartIT 端點資訊只做維護。

## 2026-12-10 AD 物件 / VPN 群組(AO)與 Windows 更新(KB)企劃、WSUS 排查

- **已完成**:
  - 企劃 `docs/AD-OBJECT-VPN-PLAN.md`(AO)、`docs/WINUPDATE-KB-PLAN.md`(KB)定案(!279 已合併;需求方 2026-12-10 §11 全部照建議)。**派送不用 RustIt**:ad-agent 經 WSUS 依環核准安裝(A)、GPO 排程工作 + 共用資料夾移除(B)。VPN 群組可連的目標以 PA 規則快照為準(AD 說明欄多處不準),實際使用看 TRAFFIC `src_user` / `rule`。
  - 唯讀實測(RDP + PowerShell,未變更設定):GSMC-DC1(網域、物件數、VPN 群組、WSUS GPO 與 OU 涵蓋)、PA(需求方截圖與規則匯出)、GSMC-Wsus(同步、核准、電腦、事件、磁碟)。結果寫在兩份企劃 §2;KB Q1/Q2/Q4 與 KB-0 步驟在 !283。
  - **WSUS 報告**(給主管與系統工程師):`docs/reports/2026-12-10-wsus-status.html`。重點:內容磁碟 E: 已滿(861 個已核准更新缺檔)、全自動核准不分產品、約 149 台活躍電腦所在 OU 沒套 WSUS GPO、近 7 天只有 18 台回報。
  - 給 Gemini 的修正提示詞 `docs/GEMINI-PROMPT-VP6-SI-FIX.md`(本機,未追蹤);Gemini 已開 !280(SmartIT 後續)、!281(compose 傳 `NETOPS_ENDPOINT_*`,敏感)、!282(VP-6 審查保留項)、!284(AI kind `vpn`),待 Claude 審查。
- **下一步**:
  1. Claude 審查 !280、!281、!282、!284(!281 敏感變更,審查紀錄寫在 MR);合併後再請 Gemini 做第 5 批 docs。
  2. KB-0 WSUS 納管(需求方 / 網管):清理磁碟、限縮自動核准、擴大 GPO 涵蓋;完成後 KB-1(KB 目錄,唯讀)可先開工。
  3. AO 開工順序:AO-1(ad-agent 目錄同步)→ AO-2(receiver、SQL migration)→ AO-3 / AO-4。
  4. 需求方下週會議提出 AO §12 M1–M3(GlobalProtect Allow List 收緊、AD 說明欄、未使用規則)。
  5. VPN 未驗項目與 SmartIT 人工驗證照「2026-12-09」「2026-12-08」段。

## 2026-12-09 VPN 使用紀錄(VP-0~VP-5)收尾

- **已完成**:
  - 企劃 `docs/VPN-REPORT-PLAN.md`(!252、!263、!266);VP-0 核對報告、VP-1 GlobalProtect 收集(!264)、VP-2 連線配對與日結(!267,含 SQL Server migration `20261209011235_vp2-vpn-session`,測試區與正式區皆已套)由 Claude 做;VP-3 API、VP-4 畫面、VP-5 Excel / PDF / 報告 R9 R10 / 年報(!269、!270、!271)由 Gemini 做,Claude 審查(!272)。
  - 正式區上架 !273;PA 原本只把 GlobalProtect 轉給測試區,12-09 15:2x 網管在 Device > Log Settings 的 GlobalProtect 轉送加上 `netops-http-prod` 並 Commit,之後正式區才收到即時事件(12-09 00:00 起的資料靠 FTP 每日匯出補)。
  - 測試區驗收(!274,無功能失敗)→ Gemini 修正(!275,Claude 審查留在 MR 評論)→ G5 棋盤格(!276)→ release !277(develop → main,需求方合併後看 `deploy-prod`)。
  - 一次性文件已封存:`docs/archive/reviews/2026-12-09-vp*`、`docs/archive/test-reports/2026-12-09-vpn-*`、`docs/archive/GEMINI-PROMPT-VP*`。
- **下一步**:
  1. !277 合併後看正式區 VPN 頁:提醒文字、G5;12-10 03:00 後看正式區 12-09 暫定資料,FTP 補完後數字會變。
  2. 驗收未驗項目(`docs/archive/test-reports/2026-12-09-vpn-test-acceptance.md` §5):**只有 `netops.vpn.read` 的帳號權限(正式區上線前建議補驗)**、PDF 列印預覽 2 頁、12-10 後 12-08 轉定案、12-14 後用 W50 週報核對 R9 / R10。
  3. VP-1 驗收:約 12-12 核對測試區連續 3 天每類事件筆數與 PA 畫面一致;向網管確認測試區 FTP GlobalProtect 缺哪幾天。
  4. **VP-6**(Claude):AI kind `vpn`;審查保留的 Low(Excel 仍整份放記憶體、92 天查詢端到端計時、catchUp 無重試上限、`regenerateDraftsContainingDay` 一份草稿失敗會中斷其他)、!275 的 L1(`todayHasData` 改名)與 L2(今天日狀態可為 `nodata`);文件統一更新一個 docs MR(API.md、ARCHITECTURE D27 / D51、AGENT §0 / §7.2、PROJECT-MAP、DATABASE.md、PA-LOG-CLICKHOUSE-GUIDE、INCIDENT-REPORT-PLAN、DevelopmentProcess)。
  5. 測試區啟動時偶發 9 筆「[AD 對帳] 失敗 ClickHouseError」警告,待查。

## 2026-12-08 SmartIT 端點資訊上正式區(收尾)

- **已完成**:
  - !258(端點標記與 AI 建議加入 NAS 每日備份,Gemini #1726)、!259(文件統一更新與封存)已合併。
  - **正式區上架**:!260(develop → main),main pipeline 1606,deploy-prod、rbac-prod 16:31 成功,映像 9d838aa;需求方已在 GigaItApp 正式區發布路由;`netops-test` resource group 已設 `oldest_first`。
  - **正式區驗收**(!261,Claude 瀏覽器只讀):5 項通過、0 失敗。數字與測試區一致(283 / 199 / 38 / 5 / 41、專區 10、沒有趨勢科技 10);稽核 4 分頁有資料、皆 < 0.4 秒;微軟已知問題 7/7 來源、5 個問題;所有 API 200。報告 `docs/archive/test-reports/2026-12-08-smartit-prod-acceptance.md`。
- **下一步**:
  1. 隔天確認 NAS 測試區、正式區的 `netops-kb-*-YYYYMMDD.tar.gz` 內有 `endpoints/`(有存過標記才會有)。
  2. 一般帳號 403(需求方用非網管帳號驗)。
  3. 後續待辦見 `docs/SMARTIT-PLAN.md` §11(compose 傳 `NETOPS_ENDPOINT_*`、O2 / O3 / O5 / O6、匯出狀態碼統一、授權 429 `retryAfter`、授權數未維護)。

## 2026-12-08 SmartIT P1–P11 收工(測試區)

- **已完成**(全部在測試區,develop):
  - SmartIT P1–P11:!248(P3–P6)、!249(P1)、!250(P7–P10)、!251(P2、P11);Gemini 開發、Claude 審查兩輪。
  - 驗收 F1(稽核日誌表電腦名稱欄位 `computer_name`,三支稽核 API 回 424)!254 已修;CI 加速 !255;「沒有趨勢科技」卡片與網通 / IT 專區預設 `S18*` !256。
  - 文件:API.md §17、`docs/SMARTIT-PLAN.md` §7–§11、PROJECT-MAP、DevelopmentProcess 四份;一次性文件(提示詞、RBAC 審查、三份驗收報告)已封存到 `docs/archive/`。
- **測試區驗收結果**(2026-12-08,Claude 瀏覽器只讀驗收;報告 `docs/archive/test-reports/2026-12-08-smartit-p1-p11-acceptance.md`):初驗通過 10、失敗 2(F1)、略過 1;!254 修正後 P7、P8、冷讀取補驗通過,合計 13 / 0 / 1(略過 = 一般帳號 403,待需求方);!256 補驗 5 項通過(專區 10 台、「沒有趨勢科技」10 台)。
- **下一步(依序)**:
  1. **!258**(標記與 AI 建議加入 NAS 每日備份,`deploy/kb-backup/backup.sh`)待 Gemini 審查後合併;合併後確認隔天 NAS `giga-netops/test/` 的 `netops-kb-test-*.tar.gz` 內有 `endpoints/`。
  2. **正式區上架**(develop → main):`deploy/gateway-rbac.yaml` 新增選單節點 `netops.endpoint-audit-page.read`,待新映像啟動後跑 `rbac-prod`,並在 GigaItApp 發布新路由;主機 3 容器已確認連得到微軟 release health(!249 實測);SmartIT 密碼檔主機 3 已有。
  3. **一般帳號 403**:需求方用非網管帳號打 `/api/netops/endpoint-audit/usb`、`/api/netops/endpoints`,應為 403。
  4. **後續待辦**:`docs/SMARTIT-PLAN.md` §11(compose 沒傳 `NETOPS_ENDPOINT_*`、驗收觀察 O2 / O3 / O5 / O6、匯出超限 400 與 AD 的 422 不一致、授權 429 缺 `details.retryAfter`)。
- **注意**:
  - `NETOPS_ENDPOINT_*` 目前改不了(compose 沒傳入),專區預設 `S18*` 寫在程式裡。
  - P2 AI 建議在主機未設定 `LLM_URL` 時 POST 回 409 `NETOPS_AI_DISABLED`;兩區 AI 主機設定上架前再確認。

## 2026-12-07 收工:IR/RP 已上正式區

- **已完成**:
  - NetOps !234–!241:驗收修正 B1–B11、N2–N6(!234–!237)、驗收收尾文件(!238)、IR/RP 上正式區(!239)、上線後改善 P1–P5(!240)、改善上正式區(!241)。
  - Gateway !41(放寬 `gw-super-admin` 防提權檢查)與 !42(`develop` → `main`),已部署正式區。
  - 上線紀錄在 `docs/archive/PROD-RELEASE-IR-RP.md` §3.1(main #1533、#1538);唯讀驗證結果 `docs/archive/test-reports/2026-12-07-ir-rp-prod-verify.md`。
- **正式區待需求方操作**:
  1. 強制回補近 89 天:`POST /api/netops/reports/rollups/backfill` body `{"days":89,"force":true}`(帶 `X-CSRF-Token`);做完確認 AD 11-07 ~ 11-23 變成 `nodata`。
  2. 重新產生 W49 草稿,確認 R5 沒有私有網段(IP 範圍)。
  3. 建一張測試事件單,驗證 R7 點擊開抽屜。
  4. 產生 11 月月報、Q3 季報草稿。
  5. 用 Chrome 另存 PDF 檢查列印(亮色與暗色)。
  6. 用 viewer 帳號驗證權限(只看已發布、無標記 / 編輯按鈕)。
  7. 確認隔日 03:30 每日統計與週一 04:00 週報草稿排程有跑。
- **未決事項**:
  - 測試區 AD 沒有資料,原因待查。
  - Gateway 有 3 個既有的防提權缺口(指派規則可授予 `gw-super-admin`、公司預設角色可授予 `gw-super-admin`、整批替換角色權限時沒有檢查),待需求方決定。
  - AD 收集若全面中斷,所有日子都會記成 `nodata`(不重試、不進 `lastError`),不會有失敗訊號;建議另加監控告警。
- **測試區留下的資料**:事件單 INC-2026-0007;報告草稿 W47 / W48 / W49、2026-11、2026-Q3。

## 2026-12-07(紀錄):IR/RP 測試區驗收完成,當時準備上正式區(已上線,留作紀錄)

- **已完成**:
  - 測試區四輪瀏覽器驗收(含需求方 2026-12-07 自行驗收),紀錄 `docs/archive/test-reports/2026-12-07-ir-rp-test-acceptance.md`;修正報告 `docs/test-reports/2026-12-07-ir-rp-acceptance-fix{,-2,-3,-4}.md`。
  - NetOps !234(B1–B5)、!235(B6、B7、B8、B10)、!236(N2–N5)、!237(B11、N6)已合併 `develop`。
  - Gateway !41(放寬 `gw-super-admin` 的防提權檢查)已合併 Gateway `develop`;解決 `netops.report-page.manage` 無法補綁 `netops.report.write` 的死結(B5)。
  - 正式區上架清單 `docs/archive/PROD-RELEASE-IR-RP.md` 已改成 Gateway 先上的順序;`INCIDENT-REPORT-PLAN.md`、`API.md` §16、`PROJECT-MAP.md`、DevelopmentProcess 紀錄已補。
- **下一步**:照 `docs/archive/PROD-RELEASE-IR-RP.md` §3(由需求方 / Maintainer 執行):Gateway !42(`develop` → `main`)合併並手動 `deploy-prod` → 開發機 baseline migration → 檢查主機 3 `netops.env` → NetOps `develop` → `main` + `build-prod` / `deploy-prod` → 發佈路由草稿 + `rbac-prod` → `gw-super-admin` 補綁 `netops.report.write` → 回補近 89 天 → 上線後驗證。
- **測試區留下的資料**:事件單 INC-2026-0007;週報 W49、月報 2026-11、季報 2026-Q3 草稿(W49 的 R8 為 AI 擬稿文字,尚未儲存);每日統計 AD 11-23 ~ 12-06 的 `failed` 紀錄。
- **未決事項**:
  - 測試區 AD 沒有資料(`ad/insight` 12-03、12-06 皆 0 筆),原因待查;正式區上線後要確認 AD 每日統計是 `ok`(`PROD-RELEASE-IR-RP.md` §0 第 7 項)。
  - Gateway 原本就有 3 個防提權缺口(非 !41 引入):指派規則可以授予 `gw-super-admin`、公司預設角色可以授予 `gw-super-admin`、整批替換角色權限時沒有檢查。待需求方決定要不要補。
  - 列印的暗色主題實際 PDF 需求方只確認了亮色版「看起來沒問題」;暗色版上線後順手看一次。

## 2026-12-04(紀錄):IR / RP 全系列(DB-0 ~ RP-4)實作完成,當時待 Claude 統一審查(已審查完成,留作紀錄)

- **已完成(RP-4)**：撰寫正式區上架清單 `docs/archive/PROD-RELEASE-IR-RP.md`（依 `PROD-RELEASE-AV.md` 慣例，含開發機 `netops_prod_migrate` baseline migration、主機 3 `netops_prod_app` 核對、Gateway 路由發佈與 `rbac-prod`、近 89 天每日統計回補、驗證與回滾步驟）。
- **待審查堆疊 MR 清單（依序審查合併至 `develop`）**：
  1. `!227` `feature/ir-3-timeline-calendar` → `develop`（IR-3 時間線 / 日曆 + 後端 `retentionDays`）
  2. `!228` `feature/ir-4-mark-entry` → `feature/ir-3-timeline-calendar`（IR-4 各頁標記入口）
  3. `!229` `feature/ir-5-rbac` → `feature/ir-4-mark-entry`（IR-5 權限 `gateway-rbac.yaml`，**敏感變更：RBAC**）
  4. `!230` `feature/rp-1-daily-metrics` → `feature/ir-5-rbac`（RP-1 每日統計排程與回補 API）
  5. `!231` `feature/rp-2-report-api` → `feature/rp-1-daily-metrics`（RP-2 週/月/季報告組合、API、AI 擬稿與 04:00 排程）
  6. `!232` `feature/rp-3-report-ui` → `feature/rp-2-report-api`（RP-3 管理報告前端與 A4 橫式列印）
  7. RP-4 `feature/rp-4-prod-release` → `feature/rp-3-report-ui`（RP-4 正式區上架清單與收尾文件）

## 2026-12-04:IR / RP RP-3(管理報告前端與 A4 橫式列印)完成待統一審查

- **已完成(RP-3)**:
  - 權限與路由:`frontend/src/api/perms.ts`、`router.ts` 新增 `/ops/reports`(`netops.report-page.read` / `netops.report-page.manage`)。
  - API、狀態與假資料:`api/report.ts`(含草稿逾期 3 工作天判斷與語意升降色)、`composables/useReports.ts`、`mock/report.ts`(支援 `MOCK=admin|viewer`)。
  - 頁面與圖表:`pages/ops/Reports.vue` + `components/report/reportCharts.ts`(R8 摘要編輯與 AI 擬稿、R1 語意色 KPI 卡與「資料不足」顯示、R2–R7 ECharts 圖表含 R7 精簡甘特圖、每日統計狀態與回補對話框、`@media print` A4 橫式列印樣式)。
  - 測試:`frontend/test/{report.test.ts,report.mount.test.ts}`。

## 2026-12-04:IR / RP RP-2(管理報告組合、API、AI 擬稿與 04:00 排程)完成待統一審查

- **已完成(RP-2)**:
  - `backend/src/modules/report/period.ts`:支援週報(週一起算、跨年 `2026-W53` / `2027-W01`)、月報(閏年 `2028-02` 與去年同月 YoY)、季報(`Q1–Q4`)與期間未結束檢查。
  - `backend/src/infra/db/reports.ts`:`netops.report` / `netops.report_history` SQL Server 2012 存取層(樂觀鎖 `ROWVERSION`、撤回歸檔保留最近 5 版)。
  - `backend/src/modules/report/{composer,service,routes}.ts`:R1–R7 組合(缺資料標 `insufficient: true` / `null` 絕不顯示 0、Top 5 近似與新出現標記 `isNew`、R7 精簡甘特圖最多 10 筆)、R8 AI 擬稿(只送統計數字)、viewer 草稿隔離、7 支 `/v1/reports*` API 與 04:00 自動產出草稿排程。
  - 測試:`backend/test/unit/report.test.ts` + `openapi.test.ts`。

## 2026-12-04:IR / RP RP-1(每日統計排程與回補 API)完成待統一審查

- **已完成(RP-1)**:
  - `backend/src/infra/db/daily-metrics.ts`:SQL Server 2012 同交易刪除再寫入(冪等)與狀態讀寫。
  - `backend/src/modules/report/{sources,rollup,routes}.ts`:`ReportSource` 擴充介面(PA 重用 `HeatReader`、AD 重用 `AdChartReader`,確保與儀表板數字一致且 AD 不存帳號名)、台灣時間 03:30 每日排程與每小時失敗重試、可中斷續跑回補工作(`POST /v1/reports/rollups/backfill` 202、`GET /v1/reports/rollups/status`);`openapi.ts` 登記 `netops.report.read` / `netops.report.write`。
  - 測試:`backend/test/unit/rollup.test.ts` + `openapi.test.ts`。

## 2026-12-04:IR / RP IR-5(權限 `deploy/gateway-rbac.yaml`)完成待統一審查

- **已完成(IR-5,敏感變更:RBAC)**:`deploy/gateway-rbac.yaml` 依企劃 §5 與 K3 新增群組 `netops.group.ops`(事件與報告)與四個權限節點(`netops.incident-page.read/write`、`netops.report-page.read/manage`),`netops-admin` 賦予全部,`netops-viewer` 僅賦予 `netops.incident-page.read` 與 `netops.report-page.read`(唯讀,主管不另開角色)。

## 2026-12-04:IR / RP IR-4(各頁標記入口)完成待統一審查

- **已完成(IR-4)**:
  - 共用元件:`frontend/src/components/incident/{MarkButton,MarkDialog}.vue`,依 `netops.incident-page.write` / `netops.incident.write` 控管顯示(無權限不顯示);開啟時依 `lookupKey` 查 `open-by-key` 提示併入既有未結案事件單或另開新單;424 斷線或驗證失敗保留使用者輸入內容;AD 證據防禦性移除 `message`。
  - 掛載至 PA / AD 各頁(§3.2):`pages/firewall/{Live,Search,Events}.vue`、`components/SliceDrawer.vue`(涵蓋 `firewall/Heatmap.vue` 與 `firewall/Insight.vue`)、`pages/ad/{Search,Insight}.vue`。
  - 測試:`frontend/test/incidentMark.mount.test.ts`。

## 2026-12-04:IR / RP IR-3(時間線甘特圖 / 日曆 + 後端 retentionDays)待審查;IR-2(!226)已合併

- **IR-2 合併(2026-12-04)**:MR !226 經 Claude 審查通過(#1549)並合併至 `develop`(`17f3a80`)。
- **已完成(IR-3)**:
  - **後端(MR !226 建議 1)**:`backend/src/modules/incident/service.ts` 與 `app.ts` 將 `config.paTtlDays` / `config.ad.ttlDays` 注入事件單詳情回應 `retentionDays: { paTraffic, paThreat, ad }`;前端 `IncidentDetailDrawer.vue` 與 `isEvidenceLinkExpired` 改優先使用後端設定(測試區 3/3/14 天與正式區 30/90/90 天一致)。
  - **ECharts 擴充**:`frontend/src/ui/charts/echarts.ts` 按需註冊既有套件的 `CustomChart`、`HeatmapChart`、`CalendarComponent`、`MarkLineComponent`(不加新套件,維持 `<GEChart>` 動態載入)。
  - **時間線(甘特圖)與日曆檢視**:`components/incident/{timelineOption.ts,IncidentTimelineView.vue,IncidentCalendarView.vue}` 接進 `pages/ops/Incidents.vue` 與 `composables/useIncidents.ts`,共用同一組篩選條件。
    - 時間線:週 / 月 / 季縮放、上一期 / 下一期 / 回到今天、依來源 / 類別分組、`dataZoom` 拖曳平移、今天垂直 `markLine`、發生到發現(淺色)+ 處理中(嚴重度色,未結案斜線紋樣延伸到今天)、處理紀錄節點滑過顯示時間 / 人 / 類型 / 前 50 字(全經 `escapeHtml` 跳脫)、超過 500 張顯示警告、點條開詳情抽屜。
    - 日曆:ECharts `calendar` 座標 + `heatmap` 底色(PA 威脅量,缺資料 `threatCount === null` 不上色且標「無資料」,不當 0)+ 每天顯示「新增 N / 結案 M」與最高嚴重度色點;點日期切回清單並帶入當日篩選條件。
  - **測試**:前端 `test/{incidentTimeline.test.ts,incidentTimeline.mount.test.ts}`(53 檔 / 428 通過);後端 `test/unit/incident.test.ts` 補 `retentionDays` 斷言(728/728 通過)。
- **下一步**:
  1. 請 Claude 審查 IR-3 MR。
  2. IR-3 合併後,繼續 **IR-4**(各頁標記入口),並可平行進行 **RP-1**(每日統計後端)。

## 2026-12-04:IR / RP IR-2(事件處理頁)待審查;IR-1 實機驗收 4/4 通過並合併

- **IR-1 驗收與合併(2026-12-04)**:MR !225 複審(#1544)通過;需求方開發機執行 `npm run test:db-int` 對 `giganexus_gw_poc_test` **4/4 通過**,已合併至 `develop`(`0f95361`),結果已補記於 `docs/archive/test-reports/2026-12-04-ir-1-incident-api.md`。
- **已完成(IR-2)**:
  - 權限與路由:`frontend/src/api/perms.ts`、`router.ts` 新增群組 `netops.group.ops`(事件與報告)與頁面 `/ops/incidents`(`netops.incident-page.read` / `netops.incident-page.write`)。
  - API 與狀態:`frontend/src/api/incident.ts`、`composables/useIncidents.ts`、`mock/incident.ts`(支援 `MOCK=admin|viewer`)。
  - 畫面與元件:`pages/ops/Incidents.vue`(4 張 KPI 卡、篩選列、分頁清單、檢視切換預留 IR-3)、`components/incident/{IncidentMiniTimeline,IncidentCreateModal,IncidentDetailDrawer}.vue`(建單、編輯、狀態轉換、結案 / 誤報 / 重開、409 版本衝突重載、過期證據連結灰掉、不可變處理時間軸)。
  - 測試:`frontend/test/{incident.test.ts,incident.mount.test.ts}`。
- **下一步**:
  1. 請 Claude 審查 IR-2 MR。
  2. IR-2 合併後,依序進行 **IR-3**(時間線甘特圖 / 日曆)或 **IR-4**(各頁標記入口),並可平行進行 **RP-1**(每日統計後端)。

## 2026-12-04:IR / RP IR-1(事件單後端 API)待審查;DB-1 驗收通過

- **企劃與規格**:`docs/INCIDENT-REPORT-PLAN.md`(§3.3–§3.8、§6 IR-1)、`docs/DATABASE.md`、`docs/API.md` §15。Gemini 實作、Claude 審查。
- **DB-0 / DB-1 驗收紀錄(2026-12-04,需求方開發機)**:
  - `npm run test:db-int` 對 `giganexus_gw_poc_test` **2/2 通過**(從零建表、baseline 冪等、`gw.*` 被拒、`incident_entry` / `incident_evidence` UPDATE / DELETE 被拒)。
  - `npm run db:migrate` 對 `giganexus_gw_test` baseline 完成(只寫 `netops.__netops_migrations` 紀錄);正式庫 `giganexus_gw` 的 baseline 等 `develop` → `main` 前再以 `netops_prod_migrate` 執行。
  - **M1 驗收通過**:測試區 IP 對照表頁「立即比對」正常(`mssql` 11.0.2 / `tedious` 18.6.2 連 SmartIT SQL Server 2019 TLS 正常)。
  - **DB-0 實機修補紀錄**:DB-0 執行時正式庫 `giganexus_gw` 曾誤用測試帳號,已由需求方改為 `netops_prod_app` / `netops_prod_migrate` 並移除測試帳號;`giganexus_gw_poc_test` 當時漏建 schema 與使用者,已補上。
  - **跨 repo 登記**:Gateway MR **!40**(`giga-api-gateway-bff` `docs/netops-schema-note` → `develop`)已開啟,於 `giga-api-gateway-bff/docs/DATABASE.md` 註明 schema `netops` 屬 NetOps。
- **已完成(IR-1)**:
  - `backend/src/infra/db/incidents.ts`(SQL Server 2012 具名查詢與交易、`UPDLOCK + HOLDLOCK` 並行取號、樂觀鎖 `ROWVERSION`、日曆無統計回 `null`)。
  - `backend/src/modules/incident/{sources,service,routes}.ts`(PA / AD `IncidentSource` 白名單、AD 絕不存 `message` 全文、256 KB 上限 413、狀態機與 10 支 `/v1/incidents*` API,完整 `operationId`/`x-permission`/`x-gherkin`)。
  - `backend/src/openapi.ts` 新增 `netops.incident.read` / `netops.incident.write`;`docs/API.md` §8、§15 更新;單元與整合測試(`incident.test.ts`、`incident.int.test.ts`)。
- **下一步**:
  1. 請 Claude 審查 IR-1 MR(與 Gateway MR !40)。
  2. IR-1 合併後,可於開發機跑 `npm run test:db-int` 驗證 10 筆並行取號與實機 API 儲存層,並開始 **IR-2(事件處理頁)**(或與 **RP-1 每日統計** 平行)。

## 2026-12-04:IR / RP DB-1(Drizzle 資料庫存取層與 baseline migration)待審查

- **企劃與架構**:`docs/INCIDENT-REPORT-PLAN.md`(§3.6、§6 DB-1)、`docs/DATABASE.md`、`docs/ARCHITECTURE.md` D51。Gemini 實作、Claude 審查。
- **已完成**:
  - DB-0 已合併(!222),需求方已於三個資料庫執行 `01-netops-schema.sql`、`02-netops-tables.sql`,並於主機 2、3 寫入 `netops_db_password`。
  - DB-1:新增 `backend/src/infra/db/`(Drizzle ORM `1.0.0-rc.4`、`schema.ts` 對齊 `02-netops-tables.sql`、`client.ts` 連線逾時 ≤ 5s / 斷線轉 424 `NETOPS_DB_UNAVAILABLE`、`sql2012-guard.ts`、`migrate.ts` 開發機手動執行不接 CI)、冪等 baseline migration(`20261204023759_init`,含 `netops_app_role` 存在檢查與 `DENY UPDATE, DELETE`)、`db:check-2012` 接進 CI `check:backend`、`docker-compose.yml` 接 `NETOPS_DB_*` 與 `netops_db_password`、單元與整合測試(`db.test.ts`、`db.int.test.ts`)與 `docs/DATABASE.md`。
- **下一步**:
  1. 請 Claude 審查 DB-1 MR(敏感變更:DB、部署、CI)。
  2. MR 合併後,由需求方在開發機依 `docs/DATABASE.md` §0.3 對三個庫執行一次 `npm run db:migrate` 寫入 baseline 紀錄,並可對 `giganexus_gw_poc_test` 跑一次 `npm run test:db-int`。
  3. 開始 IR-1(事件單後端 API)。

## 2026-12-04:IR / RP DB-0(SQL Server schema 與帳號腳本)待審查與執行

- **企劃與架構**:`docs/INCIDENT-REPORT-PLAN.md`(§3.6、§6 DB-0)、`docs/ARCHITECTURE.md` D51。Gemini 實作、Claude 審查。
- **已完成(DB-0)**:新增 `deploy/db/01-netops-schema.sql`(SQL Server 2012 RTM 語法、冪等、sqlcmd 變數不寫密碼、測試庫 `netops_app` / `netops_migrate` 與正式庫 `netops_prod_app` / `netops_prod_migrate` 強制以 SID 隔離、既有 USER SID 核對、最小權限與對 `incident_entry` / `incident_evidence` 的條件式 `DENY UPDATE, DELETE`)與 `deploy/db/README.md`(需求方分區執行、備份查詢與負向驗證說明);已依 Claude 審查(`docs/archive/reviews/2026-12-04-db-0-netops-schema.md`)完成 M1、S1 與建議 1–5 修正。
- **下一步**:
  1. 請 Claude 審查 DB-0 MR(敏感變更:資料庫與部署)。
  2. MR 合併後,由需求方本人依 `deploy/db/README.md` 以 `sa` 在 `10.10.130.220` 對 `giganexus_gw_test`、`giganexus_gw_poc_test`、`giganexus_gw` 執行腳本,確認每日備份並回報完成。
  3. 需求方回報完成後,開始 DB-1(Drizzle ORM、`infra/db/`、初始 migration 補下 `DENY UPDATE, DELETE`、CI 與 `test:int`)。

## 2026-12-03:AV 測試區驗收完成、準備上正式區

**接手方式**:新討論串說「從 `NetOps/docs/HANDOFF.md`「2026-12-03」接手」。上架清單 `docs/archive/PROD-RELEASE-AV.md`;複驗紀錄 `docs/reviews/2026-12-03-av-reacceptance.md`。下面的舊段落是歷史紀錄,其中「下一步」已被本段取代。

### 已完成

- AD-1 ~ AD-3、AD-6:DC Agent、`netops-ad-receiver`、`ad_events`(migration 005)、對帳補漏,已上測試區。
- AV-0 ~ AV-4:IP 對照表工號 / 部門代號與合併匯入、SmartIT / NaNa 比對、AD 分析儀表板與熱力圖、AD AI(!202–!210)。
- 驗收修正 !212、!215–!217(migration 006、`ad-fix-006` 測試區已執行);第 4 輪複驗 7 項通過 6、部分 1。
- 正式區上架清單與 API / 架構 / 手冊文件(本段同一個 MR)。

### 需求方決定(照做,不要重新討論)

- 2026-12-03:「SmartIT寫入正常」
- 2026-12-03:「4776 相關的先不動,等上到正式區,我開會時請系統工程師確認」——指 !212 待決定 1、2、4:需要注意的事件是否排除無帳號 4776、4776 錯誤碼 0x0 是否算失敗、`DESKTOP-26TER17` 等來源主機查證。
- 2026-12-03:非工號帳號寫到已有資料的 IP 時保留原工號 / 姓名:「先保持這樣就好,有問題在修正」
- 7 天期間 C3–C11 不標起點(rawPartial=false),維持現狀。
- 未驗(沒有資料):特權時間軸下鑽、冷資料抽屜、原因「未知」不下鑽、AI 429/409/503,上正式區後有資料再看。

### 下一步(依序,細節看上架清單 §4)

1. 主機 3 唯讀查證;和網通約時段(**`netops-pa` 會重建,要重新 Commit Syslog**);決定 GSMC-DC1 改送正式區的時間。
2. 主機 3:AD Token、`ad-archive` 目錄、SmartIT 連線與機密、51295 防火牆。
3. MR `develop` → `main` → `deploy-prod` → 網通 Commit → `rbac-prod`、GigaItApp 發佈路由、再跑 `rbac-prod`。
4. 開接收容器 → DC Agent 改指正式區 → `NETOPS_AD_SOURCE=clickhouse` → SmartIT 比對與確認。
5. 隔天看對帳、冷歸檔、AD 每日摘要;開會請系統工程師確認 4776。

### 上線前待辦 / 未確認

- 主機 3 現況、主機 3 → `10.10.130.190:1433`、GSMC-DC1 → 主機 3 `:51295` 未查證。
- repo 內沒有 AD Agent 的 DC 實測紀錄(`deploy/RUNBOOK-ad.md` §7)。
- 超級管理員是否持有 `netops.ad-insight.*`(指派 `netops-admin` 的防提權檢查)。
- 其他需另開 MR 的項目:上架清單 §6。

## 〔前一輪〕2026-11-25:AD-1 ~ AD-3、AD-6 都已合併並上測試區,下一步 AD-2 實測

**接手方式**:新討論串說「從 `NetOps/docs/HANDOFF.md`「2026-11-25」接手」。計畫書 `docs/AD-AGENT-PLAN.md`(§9 為 AD-6),決策 ARCHITECTURE D49。下方「2026-11-24 收工」段的需求方決定仍有效;該段「已完成」「下一步」已被本段取代。

### 已合併 develop 並部署測試區(2026-11-24)

| MR | 內容 |
| --- | --- |
| !184、!186、!187 | AD-1 接收容器與 ClickHouse 寫入、AD-2 Rust Agent、AD-3 後端(查詢切 ClickHouse、DC 狀態、對帳補漏);Gemini 審查的 M / L 項目都已修(Claude 複審,紀錄 !192) |
| !189 | AD-3 前端(Gemini):DC Agent 狀態列、總覽 IP 名稱、明細 DC / 名稱篩選、對帳補漏卡片 |
| !190、!191 | AD-6 擴充事件範圍(計畫書 §9;4769 / 4662 / 5136 開關預設關,等 GSMC-DC1 實測);需求方決定 `is_issue` 只留高風險 ID、接受既有事件解析改變 |
| !193 | CI `deploy-api-test` 只檢查 `ad_agent_tokens` 存在,不讀內容 |
| !194 | 測試區驗收報告 `docs/archive/test-reports/2026-11-24-ad-acceptance.md`:項目 0、1、3 通過,2 部分通過(補漏按鈕沒有缺口可測),4 需求方決定不做 |
| !195 | 驗收修正(Gemini,Claude 審查通過):`RUNBOOK-ad.md` §4、§7.1、§8.1 改為「改 `/srv/giganexus/deploy/netops.env` → 重跑 `deploy-api-test`」;防火牆 FTP 頁移除 AD 列;ftp 來源不顯示資料來源徽章 |

- 部署 pipeline 1325 / 1326、1335;`netops-ad-receiver` healthz 正常,`netops-pa` 沿用原容器。
- 測試區 `NETOPS_AD_SOURCE=clickhouse`(需求方決定維持)。
- develop 比 main 多 76 個 commit,AD 尚未上正式區。

### 2026-11-25 檢查

- 再看一次 !195:通過。CI 的 `netops-ad-receiver` 每次都 `--force-recreate`(`.gitlab-ci.yml` 約 261 行),所以改 Token 對應表後重跑 `deploy-api-test` 會生效。
- 小問題(Low,待排):
  - `deploy/host2-set-ad-secrets.sh` 第 16 行註解仍是手動 `docker compose ... up` 指令,和 RUNBOOK 不一致。
  - 防火牆 FTP 頁「每日自動同步」的整體狀態(完成 / 失敗)仍算入 AD,只是 AD 列隱藏。
- 11/25 08:10 的對帳與自動補漏:`netops-api` 容器日誌不記每日工作,主機唯讀查不到;要在測試區「AD › FTP Log 檔案」對帳卡片看 11/24 那一列。

### 下一步(依序)

1. **AD 系列 docs MR**(`docs/ad-series`,本段同一個 MR):API.md §6、AD-AGENT-PLAN、ARCHITECTURE D49、PROJECT-MAP、IMPL-PLAN、DevelopmentProcess(清單見下方「2026-11-24 收工」第 7 項)。
2. **AD-2 實測**(需求方在 GitLab 操作):`host2-windows` Runner 指派給 `giganexus/NetOps`;`netops-ad-v*` 設為 Protected tag;打 tag 建 exe → `RUNBOOK-ad.md` §7.1 Hyper-V VM 清除記錄實測 → §7.2 GSMC-DC1 試裝(量 4624 事件量、Agent 記憶體)。同時驗補漏流程與 DC 狀態列(有回報、停止更新、離線)。
3. **正式區上架**(AD-2 實測後):主機 3 `ad_agent_tokens`、正式區 ClickHouse AD schema、portproxy 與防火牆;develop → main 由 Maintainer 合併,看 `deploy-prod` 日誌 `netops-pa` 是否重建(重建要網通重 Commit Syslog)。
4. **待需求方決定**:名稱表是否加 7036、3150、37、3041(驗收觀察 2);AD-4 分工;是否接 RustIt S1 簽章;`netops-redis` ACL 排程。AD-5 等 V-c。

## 2026-11-24 收工:AD-1 ~ AD-3 後端都已開 MR,前端交 Gemini

**接手方式**:新討論串說「從 `NetOps/docs/HANDOFF.md`「2026-11-24 收工」接手」,用主討論串協調模式(skill `coordinator`)。計畫書 `docs/AD-AGENT-PLAN.md`,決策 ARCHITECTURE D49。本段之後的「2026-11-23 收工」是前一天的紀錄。

### 需求方 2026-11-24 決定(照做)

- AD-1 接收容器讀 Redis 水位失敗時要回錯誤(原話「同意回報錯誤」):心跳回 `503 NETOPS_AD_UNAVAILABLE`,Agent 收到後不決定起點、等下一次心跳。
- Gemini 審查 !184 的 M1、M2、L1、L2 在 AD-1 分支修正,不留給 AD-3。
- **AD-3 只做後端,前端畫面交給 Gemini**(原話「開發到前端暫停，交給Gemini」)。
- AD-3 設計:
  - D1:FTP 補寫的世代判定用「CSV 分段錨定 + 水位保護」。CSV 在 RecordID 大幅下降處切段,每段用 RecordID + 時間 + EventID 對齊 Agent 列找出世代;對不出的段標 `ambiguous` 不寫入;只補 ClickHouse 已寫入的 Agent 最大 RecordID 以前的列,其餘標 `waiting-agent`,隔天再對。
  - D2:還沒裝 Agent 的 DC,FTP 資料全量寫進 ClickHouse(世代 0)。
  - D3:`NETOPS_AD_SOURCE` 沒設定時一律 `ftp`;測試區要切換由需求方改主機 `.env`。
  - D4:路由和 PA 一致:`/v1/ad/reconciliations`、`/v1/ad/backfills(/:id)`。
  - D5:Agent 長期離線時,`waiting-agent` 的列先不補,列為剩餘風險。
- `netops.ad.read` 也綁在 PA 的 AI 按鈕上(只有 PA 權限的人也看得到 DC 狀態):**刻意的,不改**。

### 已完成(三個 MR 都未合併,CI 都通過)

| MR | 分支 | 最新 commit | 內容 |
| --- | --- | --- | --- |
| !184 | `feature/ad-1-collector-ingest` | `10c9c1d`(pipeline 1296 成功) | AD-1 接收容器、migration 005、ingest、歸檔;11-24 加 `9ed7a9c`(Redis 錯誤回 503)、`10c9c1d`(Gemini M1/M2/L1/L2)。Gemini 審查「有條件通過」,條件已修 |
| !186 | `feature/ad-2-rust-agent` | `ad71a82`(pipeline 1298 成功) | AD-2 Rust Agent、Watchdog、安裝腳本、CI(`check:ad-agent` 分支手動、`build:ad-agent` 只在 `netops-ad-v*` tag);`deploy/RUNBOOK-ad.md` §7(測試 VM、GSMC-DC1 實測步驟);報告 `docs/archive/test-reports/2026-11-23-ad-2.md`。已 merge 進 AD-1 的修正 |
| !187 | `feature/ad-3-api-reconcile` | `f1b0626`(pipeline 1303 成功) | AD-3 後端:`/ad/agents`、AD 查詢切 ClickHouse 並附 `names`、AI 問答來源、FTP 對帳補漏;`RUNBOOK-ad.md` §8;報告 `docs/archive/test-reports/2026-11-24-ad-3.md`。不需要新 migration、權限代碼或 Gateway 路由。**前端交接規格在 MR 描述「後續」段** |

- 合併順序:!184 → !186 → !187 → Gemini 的前端 MR(三個依序堆疊)。
- 測試(子任務回報):後端單元 597、整合測試由 CI 跑真 ClickHouse 通過;cargo 58、clippy 0 警告、腳本 68;前端 358(未改)。
- CSV 補寫列和 Agent 列只有 `level_text` 不同(CSV 中文「稽核失敗」、Agent 英文 `Audit Failure`)。

### Gemini 審查 !186、!187(11-24 收工後):有條件通過,合併前要修

收工後 5h 額度已達 92%,修正未派工。額度重置後**先修 AD-2、merge 進 AD-3,再修 AD-3**(同一個目錄一次只能有一個子任務寫程式;Gemini 前端也在 `NetOps/` 目錄時要錯開)。

**!186(AD-2,`feature/ad-2-rust-agent`)**:
- M1:`ad-agent/scripts/Install-NetOpsAdAgent.ps1` 約 244–246 行 `Register-AdAgentService` 升級分支用 `sc.exe config binPath=`,PowerShell 5.1 不會跳脫內嵌雙引號,路徑有空白時升級失敗或寫成未加引號的服務路徑。改用 CIM `Win32_Service.Change`(驗證 `ReturnValue -eq 0`)或跳脫為 `\"`;`Test-AgentScripts.ps1` 補測試。
- M2:`ad-agent/src/winlog.rs` 約 252–255 行用 `oldest + count - 1` 估 `newest_record_id`(兩次非原子 `EvtGetLogInfo`),Security Log 覆寫時可能小於水位,`agent.rs` 約 378 行 `detect_reset` 會誤把 `log_epoch` + 1、全量重灌。改用反向 `EvtQuery` 讀最新 1 筆的 `EventRecordID`,或至少觸發前用它二次確認;補測試。
- M3:`ad-agent/src/agent.rs` 約 390、437–445 行 `collect`:讀滿 500 筆全被過濾時沒有把 `next_collect_ms` 設成 `now_ms`,要等 4 秒週期,吞吐上限約 125 筆 / 秒。改為還沒追上 `newest_record_id`(或讀滿)時立即接續;補測試。
- L1:`RUNBOOK-ad.md` §7.2 第 5 步事件名稱改成 `agent_service_stopped`(`agent_restarted` 只用於 `cause = hung`)。
- L3:`docs/archive/test-reports/2026-11-23-ad-2.md` §4、§5 的「`watermarks()` 回 `{}`」改標已由 `9ed7a9c`、`ad71a82` 解決。
- L2(過濾前就 `EvtFormatMessage`):先不改,GSMC-DC1 實測 CPU 偏高再改。

**!187(AD-3,`feature/ad-3-api-reconcile`)**:
- M1:`backend/src/ingest/ad-backfill.ts` 約 207–208 行、`backend/src/ingest/ad-epoch.ts` 約 97–98 行 `Math.min(...arr)` / `Math.max(...arr)`,超過約 10 萬筆會 `RangeError`(`AD_ROWS_MAX` 是 50 萬)。改 `for` 迴圈;補大筆數測試。
- M2:`backend/src/modules/ad/source.ts` 約 155–168 行 `createChAdSource`、`backend/src/infra/clickhouse/ad-reader.ts` 約 134–135 行 `adWhere`:`computer` / `dcDomain` 沒有正規化(ftp 來源有 `dcKey()`、小寫),clickhouse 來源傳 `gsmc-dc1` 或完整網域會查 0 筆。兩種來源行為一致;補測試。
- L1:`backend/src/modules/ad/routes.ts` 約 50 行 `dcDomain` `maxLength` 128 → 253。
- L2:`createChAdSource.overview` 另呼叫全表 `reader.days()` 算天數,改用 `hours` 的不重複日期。
- L3:`backend/src/modules/ai/service.ts` 約 460 行無 AD 事件提示固定寫「從 FTP 同步」,依來源調整。
- AD-3 修正會進 `feature/ad-3-api-reconcile`;Gemini 的前端分支若已開,之後要 merge 這些修正。

### 下一步(依序)

1. **Gemini 審查**:!186、!187 已審(上一節,待修);!184 複審。
2. **Gemini 做前端**:從 `feature/ad-3-api-reconcile` 開 `feature/ad-3-frontend`,照 !187「後續」段做 4 個畫面(DC 狀態列、總覽 IP 名稱、明細查詢 DC 篩選、對帳補漏卡片)。完成後由 Claude 審查。
3. **!184 合併前**(需求方):照 `RUNBOOK-ad.md` §2 在主機 2 產 GSMC-DC1 的 Token、建 NAS 歸檔目錄、套 ClickHouse schema、設定 portproxy 與防火牆 → 主串唯讀確認資料表 → 合併 → 看 develop 部署 pipeline,確認 `netops-pa` 沒有重啟。之後依序合併 !186、!187。
4. **AD-2 實測**(!186 合併後):
   - GitLab:`host2-windows` Runner 指派給 `giganexus/NetOps`;`netops-ad-v*` 設為 Protected tag(DC 只裝受保護 tag 產出的 exe)。
   - 照 `RUNBOOK-ad.md` §7.1 在主機 2 Hyper-V 測試 VM 做清除記錄實測(期間防火牆暫時放行 `10.10.130.124`,步驟 14 改回);§7.2 在 GSMC-DC1 試裝、量 4624 事件量與 Agent 記憶體(9.5 MB 是修正前量的,要重量)。
5. **測試區切到 ClickHouse**(!187 合併後,`RUNBOOK-ad.md` §8):主機 `.env` 加 `NETOPS_AD_SOURCE=clickhouse`,只重建 netops-api;不會重建 netops-pa。**不要用不帶服務名稱的 `docker compose up -d`**。
6. **AD-4**(熱力圖 `metric=ad`、儀表板「AD 網域」Tab):分工待需求方決定(頁面先前的慣例是交 Gemini)。AD-5 等 V-c。
7. **AD 系列 docs MR**(Sonnet 子任務統一寫):
   - `API.md` §6:新增 `/ad/agents`、`/ad/reconciliations`、`/ad/backfills(/:id)`;明細新增 `computer`、`dcDomain`、`name` 條件,每筆新增 `dcDomain`、`source`、`logEpoch`,回應附 `names`;心跳 503 `NETOPS_AD_UNAVAILABLE`;註明 `netops.ad.read` 綁 PA AI 按鈕是刻意的。
   - `AD-AGENT-PLAN.md` §4.2、§5 與 AD-3 列的分工欄(改成 Claude 後端、Gemini 前端)、ARCHITECTURE D49:實作語言、對外開放方式、去重做法、世代判定定案、水位只採信 ClickHouse、`NETOPS_AD_SOURCE` 預設 ftp、路由名稱。
   - 心跳新增 `agent.skippedEvents`、`agent.sendRejectStreak`;管道 `get_status` 新增 `tickAgeMs`;DC 資料目錄 `installed.sha256`。
   - `PROJECT-MAP`(`backend/src/ad-receiver/`、`netops-ad-receiver`、`ad-agent/`、migration 005、`RUNBOOK-ad.md`)、`IMPL-PLAN`、`DevelopmentProcess/NewFeatures.md`。
   - 各批內容也列在 !184、!186、!187 的描述。

### 待決 / 注意

- 要不要接 RustIt 的 S1 簽章流程:需求方決定(目前安裝腳本只驗 SHA-256)。
- 建議 `netops-redis` 加 ACL(AD-3 審查提出;補漏已改成不採信 Redis 水位),待排。
- D5 剩餘風險:Agent 長期離線時,ClickHouse 會缺 `waiting-agent` 的事件。
- `NETOPS_AD_SOURCE=ftp` 時,只要有 ClickHouse 設定仍會對帳並寫入 ClickHouse(刻意,切換前先補齊)。
- Token 對應表的 DC 名稱要寫大寫主機短名(`RUNBOOK-ad.md` 已註明)。
- 其餘(LocalSystem 執行、Redis 無 AOF、RecordID 跳號上限)同下方 11-23 段。
- `GITLAB_TOKEN` 沒有 Job Read 權限,讀不到 job log,CI 個別筆數要從 GitLab 介面看。

## 2026-11-23 收工:AD 即時收集 AD-1 已開 MR,AD-2 做到一半

**接手方式**:新討論串說「從 `NetOps/docs/HANDOFF.md`「2026-11-23 收工」接手」,用主討論串協調模式(skill `coordinator`)。計畫書 `docs/AD-AGENT-PLAN.md`,決策 ARCHITECTURE D49,審查 `docs/archive/reviews/2026-11-23-ad-agent-plan.md`。

### 需求方 2026-11-23 決定(照做)

- AD-1 ~ AD-4 **改由 Claude 寫**,開子任務依序一批一批做(原話「先給 claude 做,開子任務一個一個做」);由需求方指派 Gemini 審查。CI、Compose、`.env` 範本、ClickHouse migration 都是敏感變更,合併前要有 Gemini 的審查紀錄。
- 接收容器 `netops-ad-receiver` 用埠號 **51295**。Gateway `BACKEND-GUIDE` §3.3 已登記(giga-api-gateway-bff !34,已合併 develop)。
- 第一台試裝 DC:`GSMC-DC1.gsmc.com.tw`(10.10.130.3),由需求方自己遠端安裝。
- 「清除 Security Log 後 RecordID 是否從 1 重新編號」**在主機 2 的 Hyper-V 測試 VM 上測**,不在 GSMC-DC1 上清除記錄。
- 對外開放方式和 51293 相同:Compose 只發佈 `127.0.0.1:51295`,主機用 portproxy 轉入,Windows 防火牆只放行 DC IP。

### 已完成

- **AD-1(!184,`feature/ad-1-collector-ingest`,`6457f0c`,未合併)**:
  - 接收容器用 TypeScript(`backend/src/ad-receiver/`,沿用 netops-api 映像,另起 entrypoint),`pa-collector/` 沒有改動。
  - migration `005-ad1-ad-events.sql`:`ad_events`(含 `log_epoch`)、`ad_heat_*` 與 3 個 MV。
  - ingest 寫入與 Parquet 歸檔。
  - `deploy/RUNBOOK-ad.md`、`host2/3-set-ad-secrets.sh`。
  - 測試:單元 567 / 整合 45 全部通過。security-auditor 找到的 High(編碼路徑可跳過 Token 檢查)已修正。
  - 測試報告 `docs/archive/test-reports/2026-11-23-ad-1.md`。
- **AD-2(`feature/ad-2-rust-agent`,`cd6831f`,從 AD-1 分支堆疊,尚未開 MR)**:
  - 已完成:Rust Agent、Watchdog、安裝與移除腳本(驗證 SHA-256)、CI job `build:ad-agent`。
  - 測試:`cargo test` 52、clippy 無警告、腳本測試 55,全部通過。
  - exe 約 880 KB,本機量到 working set 9.5 MB。
  - `log_epoch` 接續做法:bookmark 遺失時,用心跳回應裡後端記錄的 `logEpoch` / `lastRecordId` 接續,沒有修改接收容器。
  - 11-23 因 5h 額度用到 87% 暫停,子任務的進度筆記是 `ad-2-progress.md`。

### 下一步(依序)

1. **AD-2 收尾**(Opus 子任務,接續 `feature/ad-2-rust-agent`):
   - `deploy/RUNBOOK-ad.md` 新增一節,分「測試 VM:清除記錄實測」和「GSMC-DC1:試裝、Watchdog、4624 事件量」兩部分;
   - 測試報告 `docs/archive/test-reports/2026-11-23-ad-2.md`;
   - 跑 test-runner、code-reviewer、security-auditor 並修正;
   - 開 MR → develop,描述寫「依賴 !184、必須在它之後合併」。
2. **!184 合併前**(需求方):
   - 指派 Gemini 審查;
   - 審查通過後照 `RUNBOOK-ad.md` §2 在主機 2 產生 GSMC-DC1 的 Token、建立 NAS 歸檔目錄、套用 ClickHouse schema、設定 portproxy 和防火牆;
   - 主串唯讀確認資料表已建立後,需求方再合併;
   - 合併後看 develop 部署 pipeline,並確認 `netops-pa` 沒有重啟(`RUNBOOK-ad.md` §2 第 6 步)。
3. **AD-2 合併後**:需求方在測試 VM 做清除記錄實測,在 GSMC-DC1 試裝並量 4624 事件量。
4. AD-3(查詢切 ClickHouse、FTP 對帳補漏)→ AD-4(熱力圖、儀表板)。AD-5 等 V-c 完成。
5. 階段結束時派 Sonnet 子任務統一寫 docs MR:API.md、PROJECT-MAP、PA-LIVE-PLAN §4 / AD-AGENT-PLAN §4.2(新增的 Redis 鍵)、IMPL-PLAN、ARCHITECTURE D49(實作語言、對外開放方式、去重做法)。各批要寫的內容列在 !184 描述和 AD-2 的回報裡。

### 待決 / 注意

- **`host2-windows` Runner 目前只指派給 RustIt**:要在 GitLab 指派給 `giganexus/NetOps`,`build:ad-agent` 才會跑。
- 要不要接 RustIt 的 S1 簽章流程:需求方決定。目前安裝腳本只驗證 SHA-256。
- 兩個服務都以 LocalSystem 執行(讀 Security Log 和控制服務需要),列為剩餘風險。
- Redis 沒有 AOF:Agent 已收到 200 的事件,在 Redis 當掉時會遺失,由 AD-3 的 FTP 對帳補回。
- RecordID 跳號上限:Token 外洩時可能把高水位推高。上限等 AD-2 實測真實跳號幅度後再定。
- 本機 `NetOps/` 在 develop 上會看到未追蹤的 `ad-agent/`:那是建置輸出,忽略它的 `.gitignore` 在 AD-2 分支上。
- `GITLAB_TOKEN` 沒有 giga-api-gateway-bff 專案的讀取權限,Gateway 的 pipeline 要從 GitLab 介面看。

## 2026-11-23:正式區收集器現況與決定

- docs MR !177(WR-1 / PR / TS 文件)已合併 develop(11-23 08:33)。
- **11-23 戰情室頂列整併與跨頁規則抽屜(已上線)**:
  - !179(戰情室頂列整併:方向切換套戰情室配色、系統狀態只留頂列一個、即時排行與 Log 明細查詢移入戰情室頂列、頁首只留「戰情室連線中」)、!180(Log 明細查詢、戰情室 Traffic Log 表與即時排行的規則名稱可點開安全規則抽屜)都已合併 develop;需求方在測試區自測正常。
  - !181(develop → main)09:47 合併,main pipeline 1280 的 `deploy-prod` 09:54 成功,**只更新前端**,netops-pa 未重建(Syslog 未斷);`rbac-prod` 未跑(無權限 / 路由變更)。
  - 需求方 2026-11-23 決定:規則抽屜找不到規則或無快照時維持跳出提示、不開抽屜(沿用 `usePolicyRuleDrawer`,與威脅特徵碼頁一致)。「跨頁規則抽屜」已從待辦移除。細節見 `WARROOM-DIRECTION-POLICY-PLAN.md` §3.3、`archive/WARROOM-PLAN.md` §4。
  - 觀察:develop pipeline 1275(docs commit d8f1a83)`check:frontend` 失敗,之後 1278 / 1279 通過,推測偶發;job log 未讀(token 無 Job Read 權限)。若再發生請需求方從 GitLab 介面看 job log。
- 正式區推版已完成:main pipeline 1269 的 `build-prod`、`rbac-prod`、`deploy-prod` 在 11-20 成功(deploy-prod 11:58)。網通已重新 Commit Syslog,`syslogOkAt` 與流量有恢復(需求方確認)。
- 正式區 GigaItApp「服務與路由」新路由草稿已發佈(PR 與 TS 的路由),「威脅特徵碼」選單權限照 TS-Q9 分配(需求方確認)。
- 正式區「AI 每日摘要」11-21 起有內容(需求方確認)。
- TS 補驗、PR 補驗:需求方測試全部正常(11-20 段下一步 3、11-19 段下一步 3)。
- **TS-Q10 決定:兩個收集器一起開**。實際上主機 3 `/srv/giganexus/deploy/netops.env` 在 11-20 11:56 已設 `PA_POLICY_ENABLED=1`、`PA_SIGNATURE_ENABLED=1`,netops-pa 11-20 11:57 隨 deploy-prod 重建後一直運作:安全規則每 30 分鐘讀到 165 條;特徵碼基準版本 9174-10361(弱點 25,460、間諜軟體 9,566),11-22 18:27 讀到新版本 9177-10371(弱點 25,469),netops-api 11-23 02:37 寫入 `pa-signature/` 差異。11-20 段「`PA_SIGNATURE_ENABLED` 維持 0」與 11-19 段「`PA_POLICY_ENABLED` 維持 0」已不符現況,已在原文後加註(11-23 更正),原文不刪。
- **M1 決定:不改用專用 Key**,經需求方與網通討論,兩個收集器維持沿用輪詢的 `pa_api_key`。
- 注意:`netops.env` 第 25、27 行 `PA_POLICY_ENABLED=1` 重複,目前無影響;改 `netops.env` 會讓下次部署重建 netops-pa、斷 Syslog,等下次本來就要重建時再清。輪詢偶有 `interfaces` / `dataplane` `Session timed out` 部分失敗,不影響收集器。
- 剩下待辦:
  1. TS-Q6(PA API 帳號降級後怎麼辦):降級前 Claude 帶需求方確認權限,見「PA API 帳號降級前要做」。
  2. PA 弱點例外清單 22,766 vs NetOps 25,460:請網通確認計算範圍。

## 2026-11-20 收工:威脅特徵碼(TS)TS-1 ~ TS-4 測試區完成並驗收,推正式區

**接手方式**:新討論串說「從 `NetOps/docs/HANDOFF.md`「2026-11-20 收工」接手」。計畫書 `docs/archive/THREAT-SIGNATURE-PLAN.md`(§9 待決 Q6、Q10);審查 `docs/archive/reviews/2026-11-20-ts-3-ts-4.md`;驗收 `docs/archive/test-reports/2026-11-20-ts-acceptance.md`(!171)、`2026-11-20-ts-fix-1-acceptance.md`(!173)。

### 分工(需求方 2026-11-20,照做)

- Claude 只當規劃員與審查員,程式全部交 Gemini(原話「今天你當規劃員與審查員就好 程式碼都給gemini」)。審查紀錄用 git 底層指令另建分支(本機 `NetOps/` 工作目錄是 Gemini 在用,不切分支)。
- 驗收由 Sonnet 子任務帶需求方做。

### 已完成

- !168 TS-3 AI 摘要、!169 TS-4 頁面(Claude 審查通過,!170)、!172 驗收修正 ts-fix-1(F1 按需查詢把 PA 回的 `Unknown` 當查到、查詢結果缺近 30 天命中數;F2 AI 摘要「沒有任何命中」措辭)。develop 部署 pipeline 1251 / 1252 / 1260 成功。
- **測試區 `PA_SIGNATURE_ENABLED=1`**(11-20 08:16 起,主機 2 `netops.env`;重跑 deploy-api-test 重建 netops-pa、網通重新 Commit Syslog)。基準版本 9174-10361(35,026 筆:弱點 25,460、間諜軟體 9,566),netops-api 08:35 寫入 `pa-signature/index.json`。
- 驗收(!171 + !173):通過 11、失敗 0;8 個 ID 與 PA GUI 對照 0 差異;規則覆蓋 152 / 151 / 1(#100 無 profile)與 PA GUI 一致;AI 摘要 30 / 90 天約 10 秒。
- **正式區每日 AI 摘要開啟**:主機 3 `netops.env` 改 `NETOPS_AI_SOURCE=clickhouse`、`NETOPS_AI_DAILY_SUMMARY=1`、刪 `FTP_SYNC_MINUTES`,重跑 `deploy-prod`(job 4151,08:57 成功)。11-21 08:10 對帳後應出現第一份摘要。

### 需求方 2026-11-20 決定(照做)

1. TS-3 AI 摘要權限**比照 PR-5 接受現狀**:只由 `netops.ai.use` 控管(Gateway 每路由只綁一個 `x-permission`,無法同時檢查 `netops.pa-signature.read`)。
2. 文件(PR + TS)等 TS 全部完成後合成一個 docs MR,由 Sonnet 子任務寫(週額度重置後)。
3. 推正式區(下一步 1)。

### 下一步(依序)

1. **推正式區**:需求方合併 develop → main MR → 手動 `deploy-prod`、`rbac-prod`。
   - develop 比 main 多了 `pa-collector/`(TS-1、ts-fix-1)→ **`deploy-prod` 會重建正式區 netops-pa,Syslog 會斷,要網通在場、部署後對 Syslog Server Profile 重新 Commit**;部署後確認 `syslogOkAt` 與流量恢復。
   - 主機 3 `netops.env` **不加 `PA_SIGNATURE_ENABLED`(維持 0)**:正式區何時開是 TS-Q10(未定,建議與 PR 收集器一起開)。沒開時頁面顯示「沒有快照」是預期。(11-23 更正:11-20 已開,見最上段)
   - 正式區 GigaItApp「服務與路由」發佈新路由草稿(`pa-signatures`、`pa-signature-*`),選單「威脅特徵碼」權限分配照 TS-Q9。
2. 確認正式區每日 AI 摘要:11-21 08:10 後流量總覽「AI 每日摘要」卡片有內容。
3. 補驗(需求方):只有 `netops.pa-signature.read`、沒有 Log 明細權限的帳號看不到 IP;時段明細 / 戰情室開特徵碼抽屜;PA 下一次內容更新後的版本差異、戰情室新特徵提示列、「新特徵」篩選。
4. docs MR(Sonnet):API.md(TS API、`kind: pa-signature`、lookup `hits30d`)、PA-LIVE-PLAN §4 `netops:pa:sig:*`、ARCHITECTURE D22 補充、PROJECT-MAP、RUNBOOK-prod;加上 11-19 PR 待寫文件(見「2026-11-19 收工」下一步 5)。依 !166、!168、!169、!172 描述的「要寫進文件的變更」。
5. 正式區開特徵碼收集前決定 TS-Q6(PA API 帳號降級後怎麼辦)與 TS-Q10。

### 待決 / 注意

- PA Vulnerability profile 例外清單 22,766 筆 vs NetOps 弱點 25,460 筆,ID 抽樣無差異,請網通確認 PA 畫面計算範圍。
- 抽屜「近 30 天命中」是整個特徵 ID 合計(例如 109010004 由多個 `Proxy:xxx` 名稱共用,45,887 筆),和排行頁單一名稱數字不同;可補註解(非必須)。
- !172 分支 pipeline 1258 `check:pa-collector` 失敗、同 commit develop 1260 通過,推測偶發,未查 log。
- !172 在 Claude 審查前就合併(事後審查無問題);**改到 `pa-collector/` 的 MR 合併會重建 netops-pa、斷 Syslog**,合併前先審、挑網通在的時段。
- 主機 2 WSL 讀 Redis 常回 `Wsl/Service/0x8007274c` 逾時,重試即可。
- 本機 `NetOps/ts0-result.json`、`docs/GEMINI-PROMPT-SG.md` 是未追蹤檔,不要 commit。
- Claude 週額度 11-20 已達 96%(週日 11-22 18:00 重置)。

## 〔前一輪〕2026-11-19 收工(晚):威脅特徵碼(TS)TS-1 已上測試區、TS-2 審查通過待合併

**接手方式**:新討論串說「從 `NetOps/docs/HANDOFF.md`「2026-11-19 收工(晚)」接手,繼續 TS」。計畫書 `docs/archive/THREAT-SIGNATURE-PLAN.md`(§1.2 需求方決定、§2.4 TS-0 結果、§9 待決);Gemini 提示詞 `docs/archive/GEMINI-PROMPT-TS.md`;審查紀錄 `docs/archive/reviews/2026-11-19-ts-1.md`、`2026-11-19-ts-2.md`(MR !165)。

### 分工(需求方 2026-11-19 決定,照做)

- TS-1 ~ TS-4 **程式全部交 Gemini 撰寫**(原話「我這次全給gemini做看看」、「明天程式碼一樣交給gemini撰寫」);Claude 寫提示詞、**審查每個 MR**(紀錄寫 `docs/reviews/`,只提問題不改 Gemini 分支)、核對合併後的部署 pipeline。
- 本機 `NetOps/` 目錄由 Gemini 開發使用;Claude 不切換分支,審查紀錄用 git 底層指令(`commit-tree`)另建分支推送,不動工作目錄。GitLab Token 沒有 MR 留言與建立 commit 權限(403),審查紀錄只能走分支 + MR。

### 已完成

- !161 / !162 / !163:計畫書、TS-0 實測結果、Gemini 提示詞、TS-0 執行方式(容器唯讀,用 stdin 送腳本)。
- TS-0(測試區 PA-560):弱點 25,450 筆(11.6 MB、2.4 秒)、間諜軟體 9,566 筆;CPU 最高 13%;特徵清單沒有每筆發布日;shared 位置沒有 profile,只讀 vsys1。
- **!164 TS-1 收集器**(`pa-collector/netops_pa/signatures.py`)已合併並部署(develop pipeline 1238 成功)。`PA_SIGNATURE_ENABLED` 仍是 0,尚未讀 PA。合併後 `netops-pa` 重建,08:49 UTC 心跳 `syslogOkAt` 仍持續更新(Syslog 看起來有恢復,明天再確認一次)。
- **!166 TS-2**(後端 API、版本差異 D1/D2、命中比對、規則覆蓋、戰情室提示、前端 api / composable、`gateway-rbac.yaml`、kb-backup 加 `pa-signature`):Claude 審查 + P1/P2 複審通過,**開啟中、未合併**。

### 下一步(依序)

1. 需求方合併 !166(TS-2)→ Claude 看 develop 部署 pipeline(含 `rbac-test`)。合併後測試區會出現「威脅特徵碼」選單,頁面到 TS-4 才有(之前點進去是 NotFound,已知)。
2. 需求方合併 !165(審查紀錄)。
3. **測試區打開 `PA_SIGNATURE_ENABLED=1`**(需求方同意後;主機 2 `deploy/.env`,重建 `netops-pa` 又會斷 Syslog,要挑網通在的時段)→ 確認 Redis `netops:pa:sig:*` 有快照、netops-api 產生基準版本(`pa-signature/index.json`)。也可以等 TS-4 完成再一起開。
4. **TS-3 AI 摘要**(Gemini):計畫書 §5.3;權限 `netops.ai.use` + `netops.pa-signature.read`(rbac 已登記 `netops.pa-signature-page.ai`);只送統計,不送 IP、姓名、原始 log。Claude 寫提示詞 → Gemini 開 MR → Claude 審查。
5. **TS-4 頁面**(Gemini):「防火牆 › 威脅特徵碼」清單、版本差異、命中、規則覆蓋、AI;安全事件 / Log 明細 / 戰情室的威脅名稱開特徵碼抽屜;戰情室新特徵碼提示。注意:`firstVersion` 為 null 時顯示「未知」;`rebuilt` 版本顯示「這一版差異無法計算」;`since` 顯示「自 YYYY-MM-DD 起統計」。
6. TS 全部完成後:Sonnet 子任務統一寫 docs MR(API.md、PA-LIVE-PLAN §4 `netops:pa:sig:*` 鍵、ARCHITECTURE D22 補充、PROJECT-MAP、HANDOFF「PA API 帳號降級前要做」補 `signatures.py`),依各 MR 描述的「要寫進文件的變更」。

### 待決 / 注意

- 計畫書 §9 未決:Q6(PA API 帳號降級成只傳 Log 後特徵碼功能怎麼辦,和 PR 的降級確認一起決定)、Q10(正式區何時開)。
- 觀察:命中比對在 90 天威脅 log 上用正規式取 ID,上正式區後留意查詢時間(審查 I1)。
- pa-collector 的 `test_pa_query.py::test_whitelist_and_no_redirect` 在 Windows 偶發 `ConnectionAbortedError`(CI Linux 正常),既有測試不穩定。
- 本機 `NetOps/ts0-result.json` 是未追蹤檔(TS-0 數字),不要 commit,可刪。
- 每週額度 11-19 已達 90%(週日 18:00 重置),審查以重點為主。

## 〔前一輪〕2026-11-19 收工:PA 安全規則檢視(PR)測試區完成,準備上正式區

**接手方式**:新討論串說「從 `NetOps/docs/HANDOFF.md`「2026-11-19 收工」接手」。計畫書 `docs/WARROOM-DIRECTION-POLICY-PLAN.md`(§3.5 規則圖、§3.6 IP 對照表、§4 Q1–Q6)。

### 已完成

- PR-2/3/5、規則圖、IP 對照、跨頁規則抽屜邏輯、匯出、AI 判讀 verify 標記:!145–!149、!151、!152、!157;Gemini 畫面 !148、!154。測試區 `PA_POLICY_ENABLED=1`(11-19 10:11 起,讀到 165→166 條)。
- 驗收:`docs/archive/test-reports/2026-11-19-pa-policy-acceptance.md`(!150,通過 6 / 部分 3 / 失敗 0)、`2026-11-19-pa-policy-reverify.md`(!155,通過 11 / 部分 2 / 無法驗 1 / 失敗 0)。
- 需求方 11-19 決定(照做):AI 判讀權限維持現狀(只有 `netops.ai.use` 也能用);規則說明欄給 viewer 與進備份可以;網段反查只回範圍內項目;匯出含規則內容、不含 IP 對照姓名 / 部門,名稱照 PA 原名並加警告;「AI 建議,需網通確認」只在開頭。
- `savedAt` 比 `fetchedAt` 晚 0–5 分鐘是正常(版本在後端下次讀快照時才存)。
- AI 分工改為不限制、由需求方指定互相審查(AGENT.md,!153、!156);README 去識別化(!158),公司環境對照在工作區根目錄本機檔 `COMPANY-CONTEXT.local.md`(不進 git)。

### 下一步(依序)

1. 需求方合併 !158 → !159(develop → main),手動 `deploy-prod`、`rbac-prod`;主機 3 `netops.env` 不加 `PA_POLICY_ENABLED`(維持 0)。(11-23 更正:11-20 已開,見最上段)
2. 正式區 GigaItApp「服務與路由」發佈新路由草稿(pa-policies、pa-policy-versions、pa-policy-refreshes、ip-name-range-lookups、AI 判讀)。
3. 補驗(需求方操作):物件展開(位址 / 服務群組)對照 PA Objects、viewer 匯出無姓名、PA GUI 條數(166 + 2)、手動重新整理 5 分鐘冷卻;!157 合併後重跑 AI 判讀確認 #135 不再誤報。
4. 跨頁規則抽屜(Log 明細、戰情室點規則名稱開規則內容):(11-23 已完成,!180,見最上段)
5. 文件 docs MR:API.md(PR API、`verify` 事件、`ip-name-range-lookups`)、PA-LIVE-PLAN §4 新 Redis 鍵、ARCHITECTURE D22 補 PR-0 結論、`PA_POLICY_*` 設定、RUNBOOK-prod 還原清單補 `papolicy`、PROJECT-MAP(`usePaPolicyExport.ts`、`verify.ts`)。
6. 正式區是否開規則收集、PA API 帳號降級前的權限確認(見下段「PA API 帳號降級前要做」)。

### 待決 / 注意

- 開發方式改為不開 worktree,在本機原 repo 目錄開發(要 worktree 先問需求方)。
- 未合併分支保留:`docs/segment-settings-backup`(1 commit)。
- 工作區根目錄 `BackToNas/README.md` 舊版曾含 NAS 帳號明文密碼(仍在 git 歷史與 GitHub),建議更換密碼。

## 〔前一輪〕2026-11-18 收工(晚):戰情室進出方向(WD)完成、PA 安全規則(PR)做到 PR-1

**接手方式**:新討論串說「從 `NetOps/docs/HANDOFF.md`「2026-11-18 收工(晚)」接手,繼續 PR-2」。計畫書:`docs/WARROOM-DIRECTION-POLICY-PLAN.md`(§4 是需求方決定,照做)。

### 已完成

- !139 計畫書、!140 WD(戰情室依連入 / 連出分方向:反向粒子、顏色、節點入 / 出數字、全部 / 連入 / 連出篩選)已合併 `develop`,部署 pipeline 1139 成功,已在測試區。需求方決定 WD **不做驗收**(原話「做好先推MR,不用測」)。
- **PR-0 唯讀實測通過**(需求方 2026-11-18 在測試區 netops-pa 容器執行 `pr0_probe.py`):PAN-OS 12.1.7-h3;op `show config running xpath` 讀到安全規則 166 條(242 KB、0.12 秒)、位址 302、位址群組 51、服務 59、服務群組 3、應用群組 1、標籤 20;`show rule-hit-count` 168 筆(多 2 筆推測是預設規則);設定稽核、Config log 可讀;管理平面 CPU 3–7%。**結論:不需要 Configuration 權限,D22 不改**。
- **PR-1 收集器** MR !141(`feature/pa-policy-collector`,commit `07cf933`,開啟中未合併):`pa-collector/netops_pa/policies.py`,每 30 分鐘 + 手動;保留 PA 順序寫 Redis;指令白名單;CPU > 50% 或輪詢暫停時不讀;空規則 / 解析失敗標失敗並保留上一份。pytest 115 過、ruff 過;code-reviewer、security-auditor 無 Critical / High。

### 需求方 2026-11-18 決定(照做)

1. **規則收集不另開 PA 帳號 / Key**,沿用輪詢的 Key(`PA_POLICY_API_KEY_FILE` 未設時用 `PA_API_KEY_FILE`)。原話:「不用,這個帳號到時候會降級,只會套入角色只能傳Log,再轉換之前,請你帶我確定角色需要開哪些權限」。
2. **`PA_POLICY_ENABLED` 開發完再打開**(PR-2 ~ PR-5 與頁面完成後),compose / `.env` 目前不動。

### 下一步(依序)

1. 子任務 [netops-wd-pr] 繼續 **PR-2 + PR-3**(API、版本歷史 `infra/store`、物件展開、權限 `netops.pa-policy.read` / `.refresh`、`deploy/gateway-rbac.yaml`、`api/paPolicy.ts`、`composables/usePaPolicy.ts`),分支疊在 `feature/pa-policy-collector` 之後。子任務 context 已長(600+ 則),建議封存後開新子任務,brief 帶本段與計畫書 §3.3。
2. **PR-5** 排序檢查(程式)+ AI 判讀 API。
3. Gemini 交接文件 `docs/archive/GEMINI-PROMPT-PR.md`(仿 `GEMINI-PROMPT-SG.md`),頁面「防火牆 › 安全規則」交 Gemini。
4. 文件 docs MR(Sonnet 子任務統一寫):API.md WR-1 新欄位(links `outConn` / `outDeny` / `outThreat`、sources / segments `outConn`)與 PR API;PA-LIVE-PLAN §4 新 Redis 鍵;ARCHITECTURE D22 補 PR-0 結論與「op Key 可讀整份 running config」;`PA_POLICY_*` 設定說明;PROJECT-MAP、IMPL-PLAN、DevelopmentProcess 三份紀錄。
5. 開發完:測試區打開 `PA_POLICY_ENABLED` 並驗收。

### PA API 帳號降級前要做(需求方要求 Claude 帶著確認)

需求方之後要把 NetOps 用的 PA API 帳號改套「只能傳 Log」的角色。**改之前**由 Claude 帶需求方逐項確認角色權限,否則下列功能會停:

| 功能 | 送的請求 | 需要的 XML API 權限 |
| --- | --- | --- |
| 即時監控輪詢(`poller.py`) | op `show session info`、`show system resources`、`show running resource-monitor`、`show counter interface` | Operational Requests |
| PA 精準查詢(`pa_query.py`,C5) | `type=log` 查詢 / get / finish;op `show session all filter`、`show system resources` | Log、Operational Requests |
| 規則收集(`policies.py`,PR-1) | op `show config running xpath …`、`show rule-hit-count`、`show system resources`(之後版本差異可能用 `show config audit`、Config log) | Operational Requests(Config log 需 Log) |
| 威脅特徵碼(`signatures.py`,TS-1) | op `show system info`、`show predefined xpath /predefined/threats/vulnerability`、`show predefined xpath /predefined/threats/phone-home`、`show config running xpath <vsys1>/profile-group`、`<vsys1>/profiles/vulnerability`、`<vsys1>/profiles/spyware`、`show system resources`;抽屜按需單筆 `show threat id <純數字 ID>`(限流:全系統每 10 秒 1 次、管理平面 CPU > 50% 不送)。只在內容版本變動、手動或無快照時讀全清單(回應上限 64 MB) | Operational Requests(TS-0 實測現有 Key 可讀,不需要 Configuration 權限) |
| Log 轉送(Syslog / HTTP) | PA 主動送出,不經 API Key | 不需要 |

注意:PA 的 Operational Requests 權限無法限制指令,op Key 能讀整份 running config(含密碼雜湊、PSK);程式端靠白名單限制。若角色只留 Log,上表除「Log 轉送」外各項(輪詢、精準查詢的 op 部分、規則收集、威脅特徵碼)要改設計或停用(威脅特徵碼的降級做法是 TS-Q6,未定)。

### 已知 / 未處理

- WD 的 backend `test:int` 子任務本機未跑(沒有一次性 ClickHouse / Redis);frontend vitest 有 `ECONNREFUSED :3000` 雜訊(測試全過,來源未查)。
- 子任務 worktree `fervent-panini-1402b9/scripts/` 有未提交的 `pr0_probe.py`、`wd-pr-subtask-progress.md`(後者內容已過時,以本段為準)。

## 〔前一輪〕2026-11-18 收工:網段設定(SG)測試區完成並驗收

**接手方式**:新討論串說「從 `NetOps/docs/HANDOFF.md`「2026-11-18 收工」接手,做 SG-5 正式區」。

### 已完成

- SG-0 ~ SG-4 全部合併 `develop` 並在測試區驗收通過(需求方 2026-11-18):!127 計畫、!128 SG-0(戰情室右側連線聚集到核心)、!129 SG-1(後端 API、版本號、`warroom/history/`、NAS 備份加 `warroom/`)、!130 SG-2(前端邏輯)、!131 SG-4 邏輯(搭配 A–D、D45 範圍變更)、!132 畫面(Gemini)。文件:API.md §12、ARCHITECTURE D46–D48、IMPL-PLAN「SG」、`deploy/RUNBOOK-prod.md` §7。
- 驗收報告:`docs/archive/test-reports/2026-11-18-segment-settings-acceptance.md`(!133)。21 項通過;群組名稱 / 選單順序是 GigaItApp 選單設定(需求方決定維持現狀)。
- 需求方 2026-11-18 決定:戰情室兩支 API 不回 `names`,設備名稱只經 `POST /ip-name-lookups`;Log 表(stream)維持顯示名稱(已知行為:只有 `netops.pa-realtime.read` 也看得到,若要限制需另案)。

### 下一步(依序)

1. 2026-11-19 02:02 之後查測試區 NAS 備份(驗收 #22):`ssh host2` 唯讀看 `netops-kb-test-20261119.tar.gz` 含 `warroom/warroom.json`、`warroom/history/*`、不含 `warroom/ai-hourly.json`,`LAST_RESULT` 為 `OK`。(部署當天已有 02:02 備份,`done_today` 不會補備份,不是 bug。)
2. SG-5 正式區:網通提供正式網段清單 → 正式區部署(`develop` → `main` 經 MR 由 Maintainer 合併)→ GigaItApp 發佈路由 → 網段設定頁匯入網段並儲存。

### 上線前待辦(需求方 / 維運)

- 正式區 GigaItApp「服務與路由」發佈 4 條路由草稿:`GET/PUT /api/netops/warroom-segments`、`POST /api/netops/warroom-segment-previews`、`POST /api/netops/ip-name-lookups`(未發佈時 API 回 404,是路由問題)。
- 正式區 GigaItApp「選單管理」:群組顯示名稱「網通設定」、順序 網段設定 10 → IP 對照表 20 → 知識庫 30(測試區目前仍是「資訊網通管理設定」且順序不同,需求方決定維持,正式區是否調整由需求方決定);`deploy/gateway-rbac.yaml` 已含節點。
- netops-admin 帳號重新登入;正式區 `warroom/` 一開始不存在,首次儲存才產生(此時備份只打包 `knowledge`,有 `warroom/` 後才含)。

### 驗收未覆蓋項

- 滑鼠拖曳排序(只驗上移 / 下移按鈕)。
- `warroom/history/` 上限 20 份(測試區只存到 v5,未存滿)。
- 驗收 #11(搭配 A 的設備名稱內容)、#12(搭配 B 實際匯入):測試區 IP 對照表無對應資料,只驗到欄位與按鈕 / 已涵蓋判定。
- #22 NAS 備份內容(見下一步 1)。

## 〔前一輪〕2026-11-17 收工:正式區 PA 轉送完成,明天對帳

**接手方式**:新討論串說「從 `NetOps/docs/HANDOFF.md`「2026-11-17 收工」接手,做正式區對帳」。

### 已完成(2026-11-17 08:30–08:49)

- PA-560:`netops-forward` 的 threat / url / data / wildfire / decryption 加 `netops-http-prod`;traffic 只走 Syslog `netops-syslog`(內含 `netops-test` 10.10.130.124、`netops-prod` 10.10.130.122,TCP 51294,Custom Log Format 不變);刪除誤建的 **Syslog 類** profile `netops-http-prod`(HTTP 類同名 profile 保留);`interzone-default`、`intrazone-default` 確認已設 Log at Session End + `netops-forward`。
- 主機 3 心跳(00:48 → 00:49 UTC):`received` 27,112 → 39,255(約 1.2 萬筆 / 分),`syslogOkAt`、`httpOkAt` 持續更新,`dropped` / `rejected` / `malformed` 0;測試區 Syslog 同時正常。
- **正式區輪詢已開(09:47)**:需求方原話「是,正式區也不驗證」→ !109(`pa-collector` 正式區允許 `PA_TLS_INSECURE=1`,啟動記 WARNING;`deploy-prod` 不再擋,`FTP_TLS_INSECURE` 仍擋)、!110(develop → main,pipeline 1039)。主機 3 `netops.env`:`PA_POLL_ENABLED=1`、`PA_TLS_INSECURE=1`(備份 `netops.env.bak-poll`;`PA_CA_FILE` 留著未用)。日誌「SDK 輪詢已啟用:每 15 秒」,心跳 `pollEnabled=1`,即時監控設備狀態有資料。RUNBOOK-prod §4、PF G4 / 附錄已改。上段「正式區輪詢先不開」作廢。
- **教訓**:PA Syslog TCP 送一批後斷線,PA 沒有 `error 110` 也不重連;只 Commit 沒改到該 profile 不會重連 → 刪除 server 項目 Commit、再加回 Commit 才恢復。Preview Changes 的差異對齊會錯位,Custom Log Format 要在 GUI 確認。

### 下一步(依序)

1. 11-18:正式區對帳(一整天資料進 ClickHouse、`interzone-default` deny 有進、誤差 < 0.5%);測試區 AC1 / AC7 跨日驗收照下段。
2. **(已完成 2026-11-17)測試區歷史已匯入正式區 ClickHouse**:需求方決定先匯入、對帳明天做。主機 2 匯出 → 主機 3 雜湊一致 → 需求方執行 INSERT。核對:正式區 08:30 前 traffic 20,022,979 筆、threat 405,008 筆(405,005 + 3 筆 11-16 Send Test Log),範圍 11-14 00:00 ~ 11-17 08:29:59;每小時彙總與熱力圖已由 MV 補上;主機 2、3 匯出檔已刪。11-16 11:30 前沒有 `interzone-default` deny(被阻擋數字偏低)。**對帳時注意**:11-17 當天正式區 = 08:30 前匯入 + 08:30 後自收,比對 FTP 時以 11-18 整天為準。**教訓**:Windows 對 WSL 下大檔複製(`/mnt/c`)或大檔串流 / 大量匯入期間,`wsl` 指令會逾時(0x8007274c),等幾分鐘自行恢復,容器不受影響,不要急著重啟 WSL。
3. 查 PA 雲端 `tls-X509-validation` 是否改設定前就有(指令見下段第 2 步)。
4. C6 驗收後:`NETOPS_AI_SOURCE=clickhouse`、移除 `FTP_SYNC_MINUTES`、`NETOPS_AI_DAILY_SUMMARY=1`(RUNBOOK-prod §4 第 4 步)。
5. 文件:下段第 5 項,另補本段教訓到 PF F.4.1。

## 2026-11-17 戰情室驗收與流暢度改善(完成)

- !121 / !122 / !123 已合併並上測試區;!124(Log 表 IP 名稱單行)與本次文件待合併。
- 測試區真實流量:Canvas 每幀 2.4ms、71 fps、長任務 0、不再降級、文字清晰。細節、量測表與回歸方法見 `docs/archive/WARROOM-PLAN.md` §7。
- 未處理(待需求方 / 後端確認):系統狀態抽屜「輪詢中」與「停用」矛盾、Log 篩選「威脅」常為空、DP CPU 0%。見 WARROOM-PLAN §7 最後一段。
- 正式區尚未上(`develop` → `main` 由需求方決定時機)。

## 2026-11-16 收工:正式區第二段進行中(紀錄)

**接手方式**:(已被上段取代)。

### 現況(主機 3)

- **E5 核准、PA 專用 API 帳號已建立**(需求方 2026-11-16);專用帳號的 Key 已寫入 `/srv/giganexus/netops-secrets/pa_api_key`。
- `netops.env`(備份 `netops.env.bak-stage1`):`NETOPS_PA_PIPELINE=1`、`PA_RECEIVE_ENABLED=1`、`PA_RECEIVE_PLAINTEXT=1`、`PA_ALLOWED_SOURCES=192.168.64.1/32`(`giganexus-netops-prod_pa-ingress` 閘道,網段 `192.168.64.0/20`)、`PA_POLL_ENABLED=0`、`PA_QUERY_ENABLED=0`、`PA_HOST=10.10.115.35`、`PA_CA_FILE=/run/pa-tls/pa-mgmt-ca.pem`(輪詢未開,目前不使用)。
- `deploy-prod`(main pipeline 1018 Retry)成功:`netops-clickhouse`(`apply-schema.sh prod`)、`netops-ingest`、`netops-pa` 都 healthy;`netops-pa` 日誌「接收端點已啟用:HTTP :51293、Syslog :51294;允許來源 192.168.64.1/32」。
- Windows(系統管理員):portproxy `10.10.130.122:51293/51294 → 127.0.0.1`;防火牆規則 `NetOps PA log 51293-51294`(只允許 `10.10.115.35`);`Docker-WSL2-AllServices-TCP` 的 port 清單不含 51293 / 51294;舊系統 5121、443 測試正常。

### 需求方 2026-11-16 決定(照做,不要重新討論)

- **正式區照測試區方式明文接收**(需求方原話:「改用連測試機的方式 post給正式區好了 不要那麼複雜」):HTTP 51293、Syslog TCP 51294,`PA_RECEIVE_PLAINTEXT=1`。來源只靠 Windows 防火牆與 HTTP Token(同測試區,PF F.4.1)。
- **正式區輪詢先不開**(`PA_POLL_ENABLED=0`):即時監控「設備狀態」在正式區不顯示;log 轉送、ClickHouse、總覽、安全事件、明細、熱力圖不受影響。
- NetOps PA CA(!107,`deploy/host3-pa-pki.sh`):CA 不加名稱限制、私鑰不加密不備份、`netops-pa-tls` 權限維持、`deploy-prod` 擋 CA 目錄掛進容器。

### PA-560 已做 / 未做

- **已做**:Permitted IP 原本就有 `10.10.130.122`;`netops-http-prod`(由 `netops-http` Clone,Server `10.10.130.122` HTTP 51293、正式區 Token)Send Test Log 成功(`Successfully sent`)。`netops-syslog` 的 `netops-prod`(`10.10.130.122` TCP 51294)是否已加:**未確認**。
- **未做**:Objects › Log Forwarding › `netops-forward` 每一列 HTTP 欄位加 `netops-http-prod`;**Commit**(PA 上可能留有未 Commit 的候選設定,接手時先在 Commit 視窗 Preview Changes 看差異)。
- **Commit 後驗證**:`docker exec giganexus-netops-prod-netops-redis-1 redis-cli --no-auth-warning hgetall netops:pa:heartbeat` 隔 1 分鐘兩次,`received` 增加、`dropped` / `rejected` / `malformed` 為 0;正式區即時監控有 TRAFFIC;PA System log 有 `syslog connection failed … error 110` 時對 `netops-syslog` 再 Commit。

### 管理介面憑證(已還原,不要再套)

- 主機 3 已建 CA「GigaNexus NetOps PA CA (prod)」(指紋 `9E:4F:31:D4…43:79:B4`,到期 2036-11-13)與接收端 `server.crt`(SAN `IP:10.10.130.122`,到期 2029-02-18);改明文後 `PA_TLS_CERT_FILE` / `PA_TLS_KEY_FILE` 已從 `netops.env` 移除,檔案留著未用。
- PA 上已匯入 `netops-pa-ca-prod`(Trusted Root)、`pa-mgmt-prod`(CSR 簽發,指紋 `B7:99:02:16…41:0E:F5`,到期 2029-02-18)、SSL/TLS Service Profile `netops-mgmt-prod`。
- **把 `netops-mgmt-prod` 套到管理介面並 Commit(job 22801)後,管理網頁 443 拒絕連線**(SSH 22 正常、`websrvr` 有重啟);已在 SSH `delete deviceconfig system ssl-tls-service-profile` + commit 還原,管理網頁恢復。原因未查(可能是憑證欄位不符 PAN-OS 管理網頁要求,例如缺 Key Usage)。管理介面原本沒有設定 SSL/TLS Service Profile(出廠憑證)。
- PA System log 16:35 有大量 `tls-X509-validation`(PAN-DB / MLAV / DNS Security 雲端 `self-signed certificate in certificate chain`);**是否在 16:24 改設定前就有:未確認**。待需求方查 `show log system subtype equal tls start-time equal 2026/11/16@15:00:00 end-time equal 2026/11/16@16:20:00`;改設定前就有 → PA 既有問題,交網管。

### 下一步(依序)

1. PA:確認 `netops-syslog` 有 `netops-prod`;`netops-forward` 加 `netops-http-prod`;Preview Changes 後 Commit;主機 3 驗證心跳。
2. 查雲端憑證錯誤是否改設定前就存在(上面指令),結果寫進本段。
3. 11-17 08:10 後:正式區對帳(`interzone-default` deny 進 ClickHouse、誤差 < 0.5%);測試區 AC1 / AC7 跨日驗收照下段。
4. C6 驗收後:`NETOPS_AI_SOURCE=clickhouse`、移除 `FTP_SYNC_MINUTES`、`NETOPS_AI_DAILY_SUMMARY=1`(RUNBOOK-prod §4 第 4 步);E2 核准後歸檔。
5. 文件:RUNBOOK-prod §4 / PF F.4.1、G4、G7 補「正式區明文、輪詢不開」與管理介面憑證失敗紀錄;IMPL-PLAN C6 狀態;PROJECT-MAP 補 `host3-pa-pki.sh`。

### 清理(需求方)

- 開發機 `D:\檔案分享\程式碼\GigaNexusAI\NetOps\pa-pki\`、`pa-pki-tmp\`(根目錄)不要 commit,用完刪除(只含公開憑證、CSR 與腳本)。
- 主機 3 `C:\Users\user\pa-pki\`、`/root/netops-deploy/` 用完刪除。

## 2026-11-16 正式區第一段上架完成

**接手方式**:第二段(C6,PA log 管線)見上段「2026-11-16 收工」。

- **已上線範圍(主機 3,`https://giganexus.gigasolar.com.tw/netops/`)**:`netops-api`、`/netops/` 前端、`netops-redis`、`netops-kb-backup`。
- **開關**:`NETOPS_PA_PIPELINE=0`(`netops-clickhouse`、`netops-ingest`、`netops-pa` 不啟動,PA 接收留第二段);AI 走 FTP(`NETOPS_AI_SOURCE=ftp`);`FTP_SYNC_MINUTES=60`;FTP 目錄沿用 `server/.env.example` 預設值(需求方 2026-11-16 確認,表格見 RUNBOOK-prod §1)。因沒有 ClickHouse,流量總覽、安全事件、明細查詢、熱力圖在第二段前無法使用(D43)。
- **MR**:NetOps !104(正式區 CI:`build-prod` / `deploy-prod` / `rbac-prod`)、!105(`develop` → `main`);Gateway !26(`develop` → `main`,正式區 Nginx 加 `/netops/`)、!27(`super-admin-grants` 補齊 `netops-admin` 28 項)。
- **舊版 IIS**:保留在標籤 `legacy-iis`(`d07847c`),照常運作;`main` 改為正式區新版(ARCHITECTURE D12)。
- **預設 `netops-admin`**:S112009、S094009、S114010、S111003。
- **上架時遇到的問題與處理**:
  1. 正式區 Gateway `main` 沒有 `/netops/` location → Gateway !26。
  2. 主機 3 的 Gateway 共用目錄(`/srv/giganexus/shared/giga-api-gateway-bff/deploy/`)沒有 `gateway-apps.yaml`、`super-admin-grants*` 檔案:正式區 deploy 不會複製 `deploy/`,要從 Gateway `main` 手動複製(步驟寫在 RUNBOOK-prod §3 第 8 步、Gateway DEPLOYMENT §3.5.1)。
  3. 超級管理員缺 NetOps 權限,指派 `netops-admin` 被防提權檢查擋下 → Gateway !27 補齊 28 項後重新套用。
- **第二段待辦**:照 `deploy/RUNBOOK-prod.md` §4 與 IMPL-PLAN C6;`pa_api_key` 第二段前要換成專用帳號的 Key;**E2(NAS 150 GB / 年)、E5(主機 3 磁碟預留 20 GB)核准**;PA-560 憑證與接收端點憑證(RUNBOOK-prod §4 前提)。D2 第 3、4 步(知識庫複製、新舊數字核對與通知使用者)狀態:未確認。
- **測試區待續照舊**:11-17 起 AC1 / AC7 跨日驗收、6b 對帳與 6c evidence 比對(見下段)。

## 2026-11-16 AC 驗收與修正

**接手方式**:(已被上段取代)原寫「從「2026-11-16 AC 驗收與修正」接手,做正式區上架」;正式區第一段已完成,測試區待續與第二段看上段與下列。報告 `docs/archive/test-reports/2026-11-16-ac-uat.md`。

- **已完成**:!93–!99(AC1–AC7)合併上線測試區;驗收 !100(**通過 16 / 不通過 1**,另 1 項未測、2 項跨日待續);修正 **!101**(每日同步中斷判定:FTP 連續 2 天以上沒檔的類型不擋當天完成,API.md §5.4、ARCHITECTURE D43 / D44)與 **!102**(AI 回答原始 HTML 轉文字、時段資料註明沒有威脅名稱並禁止佔位符,API.md §10.3)已在測試區驗證。
- **不通過項目 6b(對帳誤差 < 0.5%)的原因與處理**:驗收報告 §3.1。**是 PA 設定問題,不是程式**:預設規則 `interzone-default`(Deny)沒套 Log Forwarding `netops-forward`;需求方 2026-11-16 11:30 在 PA 改套並 Commit,**11:31 起 ClickHouse 收得到**(PA-FORWARDING-SPEC D.1、G11)。TRAFFIC 每天約由 350 萬增為 730 萬筆(×2.1)。
- **容量已重估**(IMPL-PLAN「容量重估」、PA-LOG-CLICKHOUSE-GUIDE §4):ClickHouse 每天約 143 MiB(730 萬 × 20.6 bytes)、穩態約 8–9 GB(E5 仍預留 20 GB);Parquet 每天約 140 MB、一年約 51–64 GB(**E2 維持 150 GB / 年**,需求方 2026-11-16 決定,其餘留給尖峰日與成長)。**依 11/14、11/15 對帳數字推估,轉送後的實測待 11/17 起確認。**
- **待辦**:
  1. 11-17 起 AC1 / AC7 跨日驗收(每天 08:10 後看每日同步卡片與流量總覽前一天摘要);6b 對帳(誤差 < 0.5%)與 6c evidence 筆數比對重測;順便量 `interzone-default` 轉送後的每天筆數與 `system.parts`,和上面的估算比對(實測後由需求方決定是否調整 E2 / E5)。
  2. **網管**修 PA 匯出到 FTP 失敗:解密(`benson`)、User-ID(`benson4`)帳號 / 目錄權限 / 啟用狀態(FileZilla 日誌 11/04 13:45 前後);GlobalProtect(`benson3`、14:00)與 data-filtering(`benson3`、13:30)沒有任何執行紀錄,原因不明(驗收報告 §3.2)。修好前這三類在 FTP 是 `stale`(!101 不擋當天完成)。
  3. 正式區(主機 3):PA 設定一併套用預設規則轉送(PA-FORWARDING-SPEC D.1);**E2 / E5 申請**(E2 150 GB / 年、E5 預留 20 GB,數字不變)。
  4. 測試區 TTL **維持 3 天**(需求方決定,不改)。
  5. 其他觀察(驗收報告 §3.3):Session 逾時約 20 分鐘是否預期,待確認。

**測試區待續**:11-17 起 AC1 / AC7 跨日驗收(每日同步卡片、流量總覽前一天摘要)與 6b 對帳(誤差 < 0.5%)、6c evidence 比對,上架正式區不等這些(上架與測試區驗收並行,結果補在本段)。

### 正式區上架清單(紀錄;第一段已於 2026-11-16 完成,見最上段;第二段仍照此清單)

只整理既有文件已寫的前提,沒有新決策;「文件未記載,上架時確認」= 查不到,不要自己補數值。出處縮寫:IP = IMPL-PLAN.md、API = API.md、PF = PA-FORWARDING-SPEC.md、CG = PA-LOG-CLICKHOUSE-GUIDE.md。

1. **資源與空間前提(C6 前置)**
   - 主機 3 磁碟 E5:vhdx 所在實體碟預留 20 GB、ClickHouse 容器上限 2 GB、不必先加大 WSL;vhdx 在哪個碟、剩餘空間要 IT 確認(IP「E5」與「容量重估」、CG §4.4–§4.6)。**核准狀態:文件未記載,上架時確認。**
   - NAS E2:150 GB / 年(需求方 2026-11-16 決定);IT 核准狀態(IP E2)**文件未記載,上架時確認**。核准前 `NETOPS_ARCHIVE_ENABLED=0`(IP C4 狀態段)。
   - 主機 3 的舊系統不受影響:上架前確認舊系統 port 可連、規則 `Docker-WSL2-AllServices-TCP` 的 port 範圍不含 51293 / 51294(IP C6 第 1 步;PF 附錄 F.4.1 末項「主機 3 已有規則」)。
2. **正式區 `.env` / 部署設定**(`netops.env`、CI 部署設定;值依下列出處,沒列的值**文件未記載,上架時確認**)
   - `NETOPS_AI_SOURCE`:正式區未設定時預設 `ftp`;C6 後改 `clickhouse`(API §10.1 資料來源、IP AC 段 AQ4)。
   - `NETOPS_ARCHIVE_ENABLED`:預設 0;E2 核准、NAS 目錄 `giga-netops/prod/pa-archive` 建好後才開;`NETOPS_ARCHIVE_KEEP_DAYS` 正式區 0(不刪)或至少 366(IP C4 狀態段、CG §10.3 與歸檔保留期限列)。
   - TTL:`NETOPS_TTL_TRAFFIC_DAYS`、`NETOPS_TTL_THREAT_DAYS` 預設依部署區,要和 `apply-schema.sh` 一致(API §4.4 熱冷分界);正式區 TRAFFIC 30 天、威脅 90 天(CG §10.3、CQ12)。
   - `NETOPS_AI_DAILY_SUMMARY`:未設定時 prod 關,C6 後再開(API §10.4);`FTP_SYNC_MINUTES`:`NETOPS_AI_SOURCE=clickhouse` 時當 0,C6 後正式區改 clickhouse 時從 `.env` 與 Compose 移除(API §5.4 / §10 末段、HANDOFF「2026-11-14 AC7」)。
   - `NETOPS_RECON_TIME`(預設 08:10)、`NETOPS_DAILY_SYNC`(1)(API §5.3、§5.4)。
   - FTP:正式區 `FTP_LOG_DIR`、`FTP_ROOT`、`FTP_AD_DIR`、各類型目錄要對照舊版 IIS 實際值,由負責人確認,不沿用預設 `/`(IP D2 第 2 項)。
   - PA:API Key 改專用帳號(只開 XML API Operational Requests、Log)後以 `host2-set-pa-secrets.sh` 的主機 3 對應腳本更新機密、`NETOPS_PA_RECREATE=1` 重建 `netops-pa`;PA-560 管理介面換公司 CA 憑證、`PA_CA_FILE`,正式區不可用 `PA_TLS_INSECURE`(IP D2;PF G4、附錄 F.4)。接收端點憑證 `server.crt` / `server.key` 由需求方放入,否則接收不啟動(PF F.6;明文需需求方決定 `PA_RECEIVE_PLAINTEXT=1`)。
   - ClickHouse 帳號機密:主機 3 對應 `host2-set-clickhouse-secrets.sh` 的腳本由需求方執行,**主機 3 腳本名稱文件未記載,上架時確認**(C1 報告 §7)。
3. **ClickHouse 建立與 schema(正式區 TTL)**:`netops-clickhouse`(`clickhouse/clickhouse-server:26.3.62.3`,容器 2 GB)隨 CI 啟動;`deploy/clickhouse/apply-schema.sh prod` 以正式區 TTL 建表:TRAFFIC 30 天、威脅 90 天、App 彙總 13 個月、來源彙總 90 天、熱力圖 5m 1 年、1h / 1d 5 年(CG §10.3;C1 報告 §5「TTL 依部署區」;IP V-a 第 1 項)。CI 每次部署會執行 `apply-schema.sh`,**正式區 CI 傳 `prod` 的設定位置文件未記載,上架時確認**。
4. **PA 轉送設定(網通)**
   - 正式區 Syslog Server Profile(`netops-syslog`,:51294)與 HTTP Server Profile(`netops-http`,:51293)加主機 3 `10.10.130.122`(PF §0 總覽、B.1、C.1)。
   - **預設規則 `interzone-default`、`intrazone-default` 也要 Override → Log at Session End、Log Forwarding `netops-forward`**(PF D.1、G11);其他規則同樣檢查。
   - 開好接收後請網通對 Syslog Server Profile **再 Commit 一次**(PA 不會自動重連 error 110)(IP D2 第 2 項、PF E 節、F.3 第 7 步)。
   - PA Permitted IP Addresses 加 `10.10.130.122`(PF A 節第 0 步)。
5. **主機 3 portproxy 與防火牆(PF 附錄 F.2)**:`netsh interface portproxy` 轉 51293 / 51294 到 WSL localhost、Windows 防火牆只放行 PA-560 來源 IP `10.10.115.35`;IP 換成 `10.10.130.122`、Compose 專案名 `giganexus-netops-prod`(PF 附錄 F 開頭說明)。portproxy 會遺失來源 IP,Syslog 51294 在沒有用戶端憑證前只靠防火牆(PF F.2、F.4.1);**:9443 與其他既有規則不動**(工作區 AGENT §5)。
6. **路由草稿發佈**:`netops-api` 啟動時只註冊草稿,需求方在 GigaItApp「服務與路由」發佈:`netops.ai.*`、`kb/semantic-search`、`kb/vector-*`、`kb/ip-learning*`、`pa-live/*`(串流 `pa-live/stream` 逾時 60000 ms;`pa-live/collector-control` 正式區回 403,可不發佈);AC 批次新增的 `POST /ai/explanations`、`GET /ai/daily-summary`、`/ip-names`、`/ip-name-imports` 等路徑也要發佈(IP D2、AC1–AC7 各段「上架後」)。
7. **權限代碼與選單(正式區 Gateway rbac)**:`rbac-prod` 套用 `deploy/gateway-rbac.yaml`(新權限 `netops.ip-name.read|write`、`netops.pa-heatmap.ai`、`pa-insight.ai`、`pa-search.ai`、`pa-events.ai` 等按鈕節點);**正式區選單節點(IP 對照表等)可能要手動調整**(IP AC3 段);權限代碼在 `giga-api-gateway-bff` 登記屬跨 repo,需取得同意(IP AC 段「跨 repo 事項」)。負責人在 GigaItApp 指派 `netops-admin`、`netops-viewer`(IP D2)。`netops.pa-live.manage` 也會出現在正式區 admin,API 回 403、不影響使用。
8. **上架後驗證**
   - 即時監控 TRAFFIC 排行與即時 log 有資料;收集器心跳 `dropped`、`rejected`、`malformed` 為 0(IP D2、PF E1–E3)。
   - ClickHouse healthy;正式區 TTL 正確(`system.tables`);每日 08:10 對帳 `status` 與誤差 < 0.5%(API §5.3);`interzone-default` 的 deny 紀錄進 ClickHouse。
   - 歸檔(E2 核准後):連續 7 天成功、`file()` 查得到 7 天前資料、拔 NAS 不影響寫入(IP C4 完成條件)。
   - 上線一週看主機 3 記憶體(available 長期 < 1.5 GB 才排加大)、磁碟、歸檔;一個月後看雜訊佔比(CQ8);依 CQ10 降級 FTP(IP C6 第 2 項、CG §4.6)。
   - 完成後:`npm run arch:check`(GigaNexusAIPlan)、更新甘特圖、HANDOFF 與 PROJECT-MAP(IP C6 完成條件)。

## 2026-11-14 AC7 AI 每日摘要(程式完成,待合併)

**接手方式**:新討論串說「從 `NetOps/docs/HANDOFF.md`「2026-11-14 AC7」接手」。分支 `feature/ac7-daily-summary` 疊在 AC6 上,**合併順序 !93 → !94 → !95 → !96 → !97 → !98 → AC7 的 MR**。AC 全部批次到此完成。

- **後端**:`modules/ai/daily-summary.ts`(排程:對帳每一輪 → 每日同步 → 背景 `kick()`;等每日同步結束才產生前一天;失敗隔 10 分鐘重試一次,仍失敗存 `failed`);`service.ts` 的 `dailySummary`(流量儀表板快取 + 前一天比較、四類安全事件總覽 → `core/explain.ts` 的 `dailyContext` / `DAILY_TASK`,非串流 `chatOnce`);存檔 `infra/store/pa.ts` 的 `saveAiDaily` / `readAiDaily` / `listAiDaily`(`palogs/ai-daily/`);`GET /ai/daily-summary`。設定 `NETOPS_AI_DAILY_SUMMARY`(test 開、prod / dev 關)。API.md §10.4。
- **`FTP_SYNC_MINUTES`**:AQ4(正式區 C6 前沿用 FTP 舊路徑)下不能整個刪除;改成 `NETOPS_AI_SOURCE=clickhouse` 時一律當 0、啟動記 warn。C6 後正式區改 clickhouse 時,刪除 `config.ts` 的 `syncMinutes`、匯入器的定時同步、Compose 那一行與文件。
- **前端**:流量總覽篩選列下方 `components/DailySummaryCard.vue`(`composables/useDailySummary.ts`):狀態標籤、日期選單、筆數、不完整提示、「今天的摘要產生失敗」、收合 / 展開;前一天還沒產生時每 5 分鐘再查。沿用 `netops.pa-dashboard.ai` 顯示,不新增權限代碼。`mock/ai.ts` 有假資料(11/12 失敗、11/11 不完整)。
- **上架後(需求方)**:發佈 netops-api 路由草稿(新路徑 `GET /ai/daily-summary`);測試區連續 3 天 08:10 後確認流量總覽有前一天的摘要;AI 主機停機那天確認對帳與每日同步照常、畫面標示失敗。

## 2026-11-14 AC6 安全事件頁 AI 摘要(程式完成,待合併)

**接手方式**:新討論串說「從 `NetOps/docs/HANDOFF.md`「2026-11-14 AC6」接手」。分支 `feature/ac6-ai-events` 疊在 AC5 上,**合併順序 !93 → !94 → !95 → !96 → !97 → AC6 的 MR**。下一步:AC7(已完成,見上)。

- **後端**:`POST /ai/explanations` 加 `kind: 'events'`(`params { from, to? }` 同 `GET /pa-events/overview`);`modules/pa/ch-overview.ts` 的 `eventsForAi` 取威脅、URL 過濾、資料過濾、WildFire 四類總覽(沿用總覽快取,某類沒有資料只註明,四類都沒有回 404);資料整理 `core/explain.ts` 的 `eventsContext`(筆數 / KPI / 高峰在前,排行在後)。API.md §10.3。
- **前端**:安全事件頁頁首「AI 摘要安全事件」對話框(期間 = 頁面目前期間,四類一起),回答下方四類筆數按鈕(點了切換類型);`explainNotices` 對 events 列出不完整 / 沒有資料的類型(不提示 FTP 對帳);`mock/ai.ts` 有假回答(WildFire 沒有資料;期間超過一天時 URL 過濾不完整)。
- **權限**:新增 `netops.pa-events.ai`(admin、viewer)。
- **上架後(需求方)**:發佈 netops-api 路由草稿(路徑沒變、request schema 有改)、確認 `netops.pa-events.ai` 出現且 viewer / admin 都看得到;測試區驗收 3 天內的安全事件摘要。

## 2026-11-14 AC5 AI 說明威脅 / 熱力圖指出異常格(程式完成,待合併)

**接手方式**:新討論串說「從 `NetOps/docs/HANDOFF.md`「2026-11-14 AC5」接手」。分支 `feature/ac5-ai-threat-heatmap` 疊在 AC4 上,**合併順序 !93 → !94 → !95 → !96 → AC5 的 MR**。下一步:AC6。

- **後端**:`POST /ai/explanations` 加 `kind: 'threat'`(`HeatService.threatProfile` → `infra/clickhouse/heat.ts` 的 `threatProfile`:一次掃描、ARRAY JOIN 各維度、LIMIT BY;Redis 快取 `ai-threat`)與 `kind: 'heatmap'`(沿用 `heatmap()` 快取,`modules/ai/core/anomaly.ts` 挑異常格);資料整理 `core/explain.ts` 的 `threatContext`、`heatmapContext`。API.md §10.3。
- **前端**:熱力圖頁首「AI 指出異常格」對話框 + 異常時段按鈕(`anomalyChips`,回答提到的排前面,點了開時段明細);`SliceDrawer` 威脅列「說明」(面板開在抽屜內,不疊對話框);Log 明細查詢威脅列 / 明細對話框「AI 說明」(`components/ThreatAiDialog.vue`);`mock/ai.ts` 有假回答(威脅名稱含 `old` 看「超過保留期限」提示)。
- **權限**:新增 `netops.pa-search.ai`(admin、viewer);`netops.pa-heatmap.ai`、`netops.pa-insight.ai` 改名稱涵蓋新功能。
- **上架後(需求方)**:發佈 netops-api 路由草稿(路徑沒變、request schema 有改)、確認 `netops.pa-search.ai` 出現且 viewer / admin 都看得到;測試區驗收 3 天內的威脅與熱力圖(月 / 日視圖)。

## 2026-11-14 AC4 AI 解讀時段 / 摘要本期異常(程式完成,待合併)

**接手方式**:新討論串說「從 `NetOps/docs/HANDOFF.md`「2026-11-14 AC4」接手」。分支 `feature/ac4-ai-slice-insight` 疊在 AC3 上,**合併順序 !93 → !94 → !95 → AC4 的 MR**。下一步:AC5。

- **後端**:`POST /ai/explanations`(`modules/ai/routes.ts`、`service.ts` 的 `prepareExplanation` / `explain`、純函式 `modules/ai/core/explain.ts`);時段明細重用 `HeatService.slice` 的同人同條件工作,儀表板用 `InsightService`(新增 `trafficPrev`)。API.md §10.3。AC5 的 `threat`、`heatmap` 照同一支 API 加 kind。
- **前端**:`components/AiExplainPanel.vue` + `composables/useAiExplain.ts`;時段明細抽屜 `aiPerm`(熱力圖 / 儀表板各自的按鈕權限)、分析儀表板標題列「AI 摘要本期異常」對話框;`mock/ai.ts` 有假回答(`MOCK=admin`;時段 IP 含 `.66` 看「還在查」、威脅頁籤看資料不完整提示)。
- **權限**:`gateway-rbac.yaml` 新增按鈕 `netops.pa-heatmap.ai`、`netops.pa-insight.ai`(admin、viewer)。
- **上架後(需求方)**:發佈 netops-api 路由草稿(新路徑 `POST /ai/explanations`)、確認兩個按鈕節點出現且 viewer / admin 都看得到;測試區驗收(3 天內的時段與儀表板)。

## 2026-11-14 AC3 IP 對照表(程式完成,待合併)

**接手方式**:新討論串說「從 `NetOps/docs/HANDOFF.md`「2026-11-14 AC3」接手」。分支 `feature/ac3-ip-names` 疊在 AC2(`feature/ac2-ai-clickhouse`)上,**合併順序 !93(AC1)→ !94(AC2)→ AC3 的 MR**。下一步:AC4。

- **後端**:`modules/ip-names/`(core 純函式、service、routes)、`shared/xlsx.ts`(不加套件的最小 .xlsx 讀寫、CSV 解析)、`infra/store/ip-names.ts`;`app.ts` 的 `preSerialization` 對標了 `config.ipNames` 的 PA API 回應附 `names`;即時監控串流在 `live-routes.ts` 的 `send` 附名稱;Log 明細 `name` 條件換成 IP 範圍(`reader.ts` 的 `ipRanges`);AI 提示詞附對照(`aiNamesSection`)。API.md §11。
- **前端**:`pages/knowledge/IpNames.vue`(清單、單筆編輯、匯入預覽 / 確認、匯出、範本)、`ui/components/GIpLabel.vue` + `ui/ipLabel.ts`(GTable 欄位 `ip: true`)、`composables/ipNames.ts`(名稱快取,`api/gateway.ts` 收 `names`)、`TopList` 與 Log 明細「使用者 / 部門」欄位;`mock/ipNames.ts`(`MOCK=admin` 看畫面)。
- **權限**:`deploy/gateway-rbac.yaml` 新增 `netops.ip-name-page.read`(選單)/ `.write`(按鈕),只給 `netops-admin`。
- **上架後(需求方)**:Gateway 登記權限代碼(跨 repo)、發佈 netops-api 路由草稿(新路徑 `/ip-names*`、`/ip-name-*`)、確認「網通知識 › IP 對照表」只有網管看得到;viewer 打對照表 API 回 403、PA 畫面看得到名稱;名稱搜尋一天範圍 < 10 秒(AQ3,不夠快改 `ip_trie` 字典)。

## 2026-11-13 AC2 AI 改查 ClickHouse(程式完成,待合併)

**接手方式**:新討論串說「從 `NetOps/docs/HANDOFF.md`「2026-11-13 AC2」接手」。分支 `feature/ac2-ai-clickhouse` 疊在 AC1(`feature/ac1-recon-sync`,!93)上,**合併順序 !93 → AC2 的 MR**。下一步:AC3(IP 對照表;權限代碼要先在 Gateway 登記,跨 repo 需同意)。

- **資料來源切換**:`NETOPS_AI_SOURCE`(clickhouse / ftp),未設定時 test → clickhouse、prod / dev → ftp(AQ4「Keep old path」)。Compose 傳空白 = 依 `GW_ENV`。**C6 上線時**正式區 `.env` 設 `NETOPS_AI_SOURCE=clickhouse`,之後才可移除 ftp 路徑(`service.ts` 的 FTP 掃描、`scanSlot`)。
- **ClickHouse 來源**:`modules/ai/ch-source.ts`;分析最近 30 天用每小時摘要、更早用 `pa_heat_1d` 與每小時彙總(`meta.grain`,畫面「超過 30 天的資料較粗」);問答原始 TRAFFIC 30 天 / 威脅 90 天、15 筆範例、`evidence.skipped`;外部 IP 學習上限 30 天。API.md §10.1。
- **上架後待驗(需求方)**:測試區 3 天內 AI 問答 evidence 的筆數相對 FTP 對帳(FTP Log 檔案頁「對帳」)誤差 < 0.5%;一天範圍 < 10 秒開始回答。長期間路徑只由 fixture 驗證,實測等 C6。
- 路由沒有新增或改路徑,**不需要**發佈路由草稿。

## 2026-11-13 AI 改用 ClickHouse 範圍討論(AC1–AC7 計畫)

**接手方式**:新討論串說「從 `NetOps/docs/HANDOFF.md`「2026-11-13 AI 改用 ClickHouse 範圍討論」接手」。計畫在 IMPL-PLAN「AC」,決策 ARCHITECTURE D44、D45。下一步:派 AC1(對帳後同步)給 Claude 子任務;AC3 範本欄位需求方已同意(「欄位可以」)。

**進度**:AC1 程式完成(`feature/ac1-recon-sync`,MR → develop,11-16 合併):對帳每一輪後同步解密 / GlobalProtect / User-ID / AD(`modules/ftp/daily-sync.ts`,`NETOPS_DAILY_SYNC=0` 關閉),FTP Log 檔案頁「每日自動同步」卡片;API.md §5.4。**上架後待驗**:測試區連續 3 天不用手動自動匯入四類(看卡片與服務日誌「每日同步完成」)。AC2–AC7 疊在這個分支上。

**需求方決定(2026-11-13,照做,不要重新討論;引號內是原話或選項原文)**

- 新增 AI(「照建議都加入計劃」):
  - 時段明細「AI 解讀這個時段」、分析儀表板「AI 摘要本期異常」(AC4)。
  - 威脅「AI 說明這個威脅與處理建議」、熱力圖「AI 指出異常格」(和時段解讀「分開,兩個都做」)(AC5)。
  - 安全事件頁 AI 摘要(AC6)。
  - 每日自動 AI 摘要(「加入,放最後一批」,AC7)。
  - 即時監控不加 AI;AD 不納入(V-d)。
- 解密 / GlobalProtect / User-ID / AD:「每天對帳後一併同步」(AC1)。原因:測試區 `FTP_SYNC_MINUTES=0`,這些目前只靠手動匯入,FTP 只留 10 天會遺失。
- AI 分析期間:「維持 92 天,超過改用彙總」;問答:「保留 15 筆」;外部 IP 學習:「上限改 30 天」(AC2)。
- IP 對照表,需求方原話:「另外規劃IP自動帶出名稱，網管之後會匯入IP跟使用者名稱，可能要新增一個頁面給網管用」(AC3):
  - 「固定 IP + 使用者 / 設備」。
  - 「Excel / CSV 匯入 + 頁面內單筆編輯」。
  - 「全部 PA 畫面」與「匯出檔也帶名稱」。
  - 送 AI「只送部門 / 設備類型」。
  - 頁面「網通知識群組;看 PA 的人都看得到名稱,只有網管能改」。

- **送 AI 不遮罩(取代上面的「遮罩 IP」「內部 IP 換代號」「只送部門 / 設備類型」)**:AQ2「不用遮 內部AI模型」,選「全部不遮,姓名也送」。
- AQ1 對照表範例檔:「我們制定好範例檔，給網管填就好」(範本欄位見 IMPL-PLAN AC3)。AQ3 名稱搜尋:「都可以，以效能為主」(先 API 端換 IP 清單,實測不夠快改 ClickHouse 字典)。

## 2026-11-13 需求方決定:FTP 保留 10 天、對帳 08:10、自動補漏、AI 改用 ClickHouse

**決定(需求方 2026-11-13,照做,不要重新討論)**

1. **FTP 只保留 10 天**:需求方之後會寫排程自動刪 FTP 上的 PA log(回答 IMPL-PLAN E1)。長期原始 log 只剩 C4 的 NAS Parquet 歸檔,正式區 E2(NAS 150 GB / 年)必須申請。AD log(`/AD_Log_Backup`)在同一台 FTP:刪除排程若包含它,刪之前要先匯入。
2. **對帳改每天 08:10**(PA 前一天匯出檔約 07:45 才出現):目前設定只有小時(`NETOPS_RECON_HOUR`,`backend/src/config.ts:292`),要支援分鐘(例如 `NETOPS_RECON_TIME=08:10`,保留舊變數相容),Compose、API.md §5.3、ARCHITECTURE D43 一併改。**已做(!91):`NETOPS_RECON_TIME` 預設 08:10,`-1` 不自動。**
3. **加自動補漏**(已做:!91,`NETOPS_RECON_AUTO_BACKFILL=0` 關閉):對帳發現 `gap` 時自動送補漏工作(同 `POST /api/netops/pa/backfills`,`createdBy` 標示系統),失敗或 FTP 還沒分析完時照對帳的重試規則;要能用環境變數關閉。FTP 只留 10 天,缺口要在期限內補完,超過時記 warn。
4. **AI 分析 / 問答 / 外部 IP 學習改用 ClickHouse 查**(**計畫已寫:IMPL-PLAN AC1–AC7**,見下一段)(取代 FTP 摘要、連線組合統計與事件彙總;D43 的「後續改」)。改完才能把 `FTP_SYNC_MINUTES` 收掉;解密、GlobalProtect、User-ID 仍讀 FTP 摘要,FTP 只留 10 天後的影響要一併評估。改動大,先寫計畫(IMPL-PLAN 新階段)再實作。

**現況說明**(回覆需求方時用):11/11 以前的資料目前匯不進來。補漏只補 ClickHouse 已有資料的日子(其他日子對帳是 `not-covered`),而且測試區 TTL 3 天,匯了也會被刪;歷史匯入留到正式區 C6 再評估。

**排程**:2、3 在目前 Opus 子任務做完威脅 Log 查詢(`feature/vb2-threat-search`)後接著做;4 另一批,先計畫。

## 2026-11-13 V-b2 畫面驗收(第一輪)

**接手方式**:新討論串說「從 `NetOps/docs/HANDOFF.md`「2026-11-13 V-b2 畫面驗收(第一輪)」接手」。下一步是派下面「Claude 邏輯層待修」給 Opus 子任務(需求方指示後才派)。

**Gemini 畫面修正已完成**(U1–U10,`fix/viz-b2-ui-fixes` commit `ba410a4`,已推 GitLab、**尚未開 MR**;報告 `docs/archive/test-reports/2026-11-13-viz-fixes.md`):亮色日曆 icon、年視圖直式、`null` 格不開抽屜(= C6)、嚴重度 chip 可點選並前端過濾、Top10 / IP 可點擊呼叫 `openInSearch`、畫面隱藏 AD 異常、世界地圖換日線、抽屜時間欄不折行、桑基圖標籤防重疊、`null` 橫幅只在有空值格時顯示。typecheck 過;`npm test` 160 / 164,失敗 4 項是 `test/viz.mount.test.ts` 仍驗舊規格,依分工交 Claude 改。**因為測試未全過,這個分支單獨開 MR CI 會紅**:Opus 從這個分支往上疊,MR 一起進 develop。

**結果**(admin、測試區):通過 12 / 不通過 9 / 未測 5。netops-api 路由草稿已發佈,全部回 200;熱力圖 / 儀表板 API 0.1–0.7 秒(< 10 秒);鍵盤操作、375 px 無溢出、看表格切換通過。

### Claude 邏輯層待修(需求方決定,照做,不要重新討論)

| 項目 | 問題 | 決定 |
| --- | --- | --- |
| C1 | 熱力圖未彙總時段(11-13 00:00–08:30)API 回 `v=0`、`partial=false`、`gaps=[]`、`gapsKnown=true`,違反 HANDOFF-GEMINI-VIZ §7。重現:`GET /api/netops/pa/heatmap?granularity=day&metric=threat&date=2026-11-13` | 該格回 `null`,畫面顯示「沒有資料」;`gaps` 正確列出 |
| C3 | 威脅類時段明細「總流量」顯示 0 B,但 Session 46,450,容易誤導 | 顯示「不適用」;邏輯層要能區分「不適用」和 0 |
| C4 | 抽屜嚴重度 chip 只做前端過濾,Top10 仍是全嚴重度彙總 | `useSlice` 支援嚴重度條件:點嚴重 / 高 / 中 / 低 / 資訊,Top10 與明細直接切到該等級,全部類型都套用。需求方原話:「點嚴重、高跟其他,top10 直接顯示,點IP可以直接跳轉到Log(全部類型都套用)」。做法:`/api/netops/pa/slice` 支援 `severity`、`PaSliceQuery` / `SliceParams` 加 `severity`、`useSlice` 加 `setSeverity()` 重查(`useSlice.ts:27-37、227-269`,`api/pa.ts:116-148`)。畫面已由 Gemini 完成 |
| C7 | 點 Top10 / IP 跳 Log:`openInSearch()` 不收參數;威脅類跳過去是 `TRAFFIC`(`useSlice.ts:212-225`) | 簽名改 `openInSearch(extra?: { filterIp, filterApp, filterPort, filterCountry, filterThreat, severity })`,與 `params` 合併寫進 `/firewall/search` query(含國家、威脅、嚴重度);`type === 'threat'` 時帶 `THREAT`。改完拿掉 `SliceDrawer.vue` 裡 Gemini 暫時寫的型別轉換 `(props.slice.openInSearch as …)` |
| C5 | 指標選項有「AD 異常」 | 從 `useHeatmap.ts` `METRIC_OPTIONS` 與 `useInsight.ts` `InsightView` 移除 `'ad'`(畫面端 Gemini 已隱藏 / 移除 Tab,改完把 `Heatmap.vue` 的 `visibleMetricOptions` 過濾一併收掉)。需求方原話:「不要AD異常,到時候獨立做進AD網域裡面跟PA分開」 |
| C6 | 點「沒有資料」格子會送時段明細請求並回 404 | Gemini 已在畫面擋(U3);API 維持 404,不改 |
| C8 | mock 威脅明細列沒有 `severity`、`threatName`(`mock/fixtures/viz.ts:147-159`) | `q.type === 'threat'` 時補上,讓 `MOCK=admin` 可測嚴重度篩選 |
| C9 | `test/viz.mount.test.ts` 4 項仍驗舊規格(第 170、243、471、515 行) | 依 Gemini 報告 §2.2 改成新規格:`null` 格按 Enter 不發 `select`、年視圖直式座標、AD 異常按鈕 / Tab 不存在;補 C1、C4、C7 的測試 |

### 需求方 / 之後再驗

- **C2 V-a 誤差不通過**:日視圖今天 109 GB / 533,784 連線 / 294 阻擋,流量總覽 460 GB / 2,179,893 / 3,433;原因同 C1(11-13 前段未彙總)。11-14 起(11-16 前)主機 2 執行 `rebuild-day.sh 2026-11-13` 後重驗 < 0.5%。
- **未測**:viewer 權限(要 viewer 帳號)、冷資料 `source: cold` / 202 / 429(11-14 02:30 第一次歸檔後)、4× CPU 降速、實機 reduced-motion、自訂日期區間。

## 2026-11-13 C3–C5、V-a / V-b 測試區收尾

**接手方式**:新討論串說「從 `NetOps/docs/HANDOFF.md`「2026-11-13 C3–C5、V-a / V-b 測試區收尾」接手」。這批的子任務都已結束,工作分支與 worktree 已清理;develop 已同步到 GitHub。下一個討論串先做下面「待測與觀察」表的「畫面驗收與調整」。

### 本批合併(2026-11-11 至 11-13)

| MR | 內容 |
| --- | --- |
| !67、!68 | C2 寫入管線(收集器 `seqno` / `sessionId`、`netops-ingest`) |
| !71–!73、!76 | C3 查詢切換;D43 改成只查 ClickHouse,FTP 只做 01:00 每日對帳與補漏 |
| !77 | 前端日期改單一區間欄位、顯示 ClickHouse 可查範圍 |
| !75 | V-a 熱力圖彙總表(`pa_heat_5m/1h/1d`)、熱力圖與時段明細 API |
| !78 | V-b1 分析儀表板 API 與前端邏輯層 + V-b2(Gemini)頁面第一版 |
| !79 | C5 PA 精準查詢(XML API log、Session Browser;測試區預設關閉) |
| !80 | C4 冷歸檔(每天 02:30 Parquet 到 NAS)與時段明細冷路由 |
| !81 | 修正:舊表套用 schema 時物化檢視先建失敗(從 V-a 起 develop 部署都停在 `apply-schema.sh`);CI 加升級測試 |
| !82 | 修正:前端 Docker 建置找不到 `test/` 假資料(從 11-11 起前端與 RBAC 都沒部署);CI 加排除 `test/` 的建置檢查 |
| !83 | 修正:`host2-setup-pa-archive.sh` 權限檢查誤報(只有提示訊息錯,目錄本來就正確) |

**部署**:develop pipeline 926(!82)起 `deploy-api-test`、`deploy-web-test`、`rbac-test` 全部成功。11-11 08:26 到 11-13 08:50 之間 develop 部署都失敗在上面兩個問題,那段時間測試區前端停在 11-11 的版本。

**資料**:熱力圖彙總從 11-13 08:35 左右部署成功後開始寫入;11-11、11-12 已用 `rebuild-day.sh` 回填(需求方同意),5 個彙總表與原始表的筆數、bytes、威脅嚴重度全部一致。11-10 只有威脅、沒有 TRAFFIC,不補(測試區 3 天後到期)。

**需求方已做**:主機 2 `host2-setup-pa-archive.sh`(NAS 剩約 18 GB);!79 重建 `netops-pa` 後網通已再 Commit `netops-syslog`(11-13 08:40 TRAFFIC 持續寫入)。

### 待測與觀察(依時間)

| 項目 | 什麼時候 | 怎麼看 / 完成條件 |
| --- | --- | --- |
| 發佈 netops-api 路由草稿 | 現在 | GigaItApp「服務與路由」;熱力圖、儀表板、冷明細、PA 精準查詢、對帳 API 都要發佈,前端才呼叫得到 |
| **畫面驗收與調整**(V-b2) | 下一個討論串 | 活動熱力圖、分析儀表板(流量 / 威脅)、時段明細抽屜、日期區間;HANDOFF-GEMINI-VIZ §8:四種風格 × 1440 / 375 px、reduced-motion、鍵盤、`null` / 冷資料 / 429 狀態。頁面與動畫交 Gemini,邏輯層需求交 Claude |
| 回填 11-13 | 11-14 起(11-16 前) | 主機 2:`rebuild-day.sh 2026-11-13`,事後比對原始表與 5 個彙總表 |
| C4 第一次歸檔 | 11-14 02:30 後 | `ls /mnt/nas-docker/giga-netops/test/pa-archive/2026/` 有 `pa_traffic_2026-11-13.parquet`、`pa_threat_…` 與 `.sha256`;`redis-cli hgetall netops:ingest:heartbeat` 的 `archive*`;`SELECT * FROM netops.pa_archive_manifest FINAL` |
| C4 完成條件 | 連續 7 天(約 11-20) | 每天都歸檔成功、雜湊核對通過;熱力圖點 3 天前的格子看得到明細(`source: cold`);拔 NAS 不影響寫入、恢復後補歸檔;補報告 |
| V-a 驗收 | 畫面驗收時一起 | 日視圖今天的格子和流量總覽誤差 < 0.5%;熱路由一天 < 10 秒;冷路由 30 秒內同步、超過轉工作、第 2 個冷查詢回 429 |
| C3 驗收 | 每天 | `GET /api/netops/pa/reconciliations` 沒有未處理 `gap`(有就 `POST /api/netops/pa/backfills`);總覽與 FTP 摘要誤差 < 0.5%;一天範圍明細 < 10 秒 |
| C2 報告 | 補寫 | `deploy/clickhouse/verify-ingest.sh` 連續 3 天每小時差 < 0.5%,補 `docs/archive/test-reports/2026-11-10-clickhouse-c2.md` §5,IMPL-PLAN C2 改完成 |
| C5 實機實測 | 和網通約時間 | 主機 2 `netops.env` 設 `PA_QUERY_ENABLED=1` 只重建 `netops-api`;單一 IP、15 分鐘、`nlogs` 500;看管理平面 CPU(> 50% 回 429)、第 2 個請求 429、viewer 403、結果與 PA Monitor 一致;測完改回 0 |
| D1 未驗項目 | D2 開頭 | 見「2026-11-04 收工」 |

### 後續工作(未排)

- **C5 接到時段明細抽屜**:`SliceDrawer.vue` 仍用 `useLivePaQuery`(C5 前的佔位),改用 `usePaQuery`(Claude);`PaQueryPanel.vue` 正式畫面由 Gemini 改寫(HANDOFF-GEMINI-VIZ §10)。
- **V-c 偵測規則引擎**:等需求方提供網段清單與初始白名單(X11)。
- **V-d AD**:延後(V4)。
- **AI 分析 / 問答 / 外部 IP 學習改用 ClickHouse**:在那之前 `FTP_SYNC_MINUTES` 要保留。
- **C6 正式區**:等 E2(NAS 150 GB / 年)、E5(主機 3 資源);E1(FTP 保留期限)也還沒回覆。正式區 E2 核准前 `NETOPS_ARCHIVE_ENABLED=0`。
- **D2 驗收與切換**。

### 這批學到的(避免再犯)

- develop 合併後**一定要看部署 pipeline**:CI 的 `check:*` 綠不代表部署成功(整合測試用全新資料庫、`check:frontend` 用完整 repo)。兩個破口已補 CI 檢查(升級測試、排除 `test/` 的建置)。
- Runner 只有一個:測試結束時要關掉 server / timer / client,否則 `node --test` 不會結束而佔住 Runner(C4、V-b1 都發生過);取消後停在 canceling 時要到 GitLab 按 Force cancel。
- 堆疊的 MR 合併後,其他 MR 常因修正紀錄、`PROJECT-MAP.md` 的「最後更新」行衝突;依 §9.3 每次回報需求方。

## 2026-11-12 C4 冷歸檔(`feature/clickhouse-c4-archive`)

- `netops-ingest` 每天 02:30 起歸檔前一天的 TRAFFIC 與威脅類 Parquet 到 NAS(`/mnt/nas-docker/giga-netops/<env>/pa-archive/YYYY/`),SHA-256、ClickHouse 讀回核對、manifest 表;V-a 時段明細冷路由接上(缺歸檔 404)。細節:IMPL-PLAN C4、手冊 §8.6、API.md §4.4。
- **需求方**:合併前(或後)在主機 2 執行 `sudo sh deploy/host2-setup-pa-archive.sh`(建目錄與標記檔;不經手 NAS 帳密)。沒有標記檔時不寫入,心跳 `archiveState=nas-missing`。測試區保留 14 天(約 3–6 GB)。
- 狀態:`redis-cli hgetall netops:ingest:heartbeat` 的 `archive*` 欄位;檔案 `ls /mnt/nas-docker/giga-netops/test/pa-archive/<年>/`;紀錄 `SELECT * FROM netops.pa_archive_manifest FINAL`。
- 正式區:E2(NAS 空間)核准前設 `NETOPS_ARCHIVE_ENABLED=0`(冷路由回 409);核准後保留期限至少 366 或 0(不刪)。
- 完成條件(連續 7 天歸檔成功、7 天前可查、拔 NAS 不影響寫入)在測試區觀察後補報告。



## 2026-11-11 C3 查詢只用 ClickHouse(`feature/clickhouse-c3-ch-only`)

- 需求方 2026-11-11 晚上決定(ARCHITECTURE D43):推翻 CQ10「並行 2 週」,PA 總覽、安全事件(威脅類)、Top N、Log 明細**只查 ClickHouse**;FTP 只做每日對帳與補漏、AD、AI。
- 原因:!71–!73 上線後總覽 11/10–11/11、安全事件 11/11 顯示 0。`auto` 只在期間開始晚於 ClickHouse 最早一小時(測試區 2026-11-11 08:00)才用 ClickHouse,其他時候走 FTP,而 FTP 還沒分析那幾天。另外測試區 15 時的每小時摘要一直建不起來(一段 8 萬列串流超過 30 秒逾時),已改成每段 2 萬列、最多等 180 秒。
- 對帳(2026-11-13 起改為 `NETOPS_RECON_TIME` 預設 08:10,見上):原本 `NETOPS_RECON_HOUR` 預設 1(01:00 起),對帳流程自己同步分析 FTP 的 TRAFFIC 檔;PA 前一天的匯出檔約 07:45 才出現,之前為 pending、每 10 分鐘再試。
- 後續:AI 分析 / 問答 / 外部 IP 學習改用 ClickHouse(目前用 FTP 摘要、連線組合統計與事件彙總,改動大);在那之前 `FTP_SYNC_MINUTES` 要保留(AI 與解密 / GlobalProtect / User-ID 仍要 FTP 分析)。
- 前端:日期改單一區間欄位(`feature/netops-date-range`,堆疊在後端 MR 之後)。

## 2026-11-10 C2 寫入管線(`feature/clickhouse-c2-collector` → `feature/clickhouse-c2-ingest`)

- **2026-11-11**:!67、!68 已合併(pipeline 830),測試區 `netops-ingest` 運作中。第一次核對通過(報告 §4);**接下來每天跑一次** `ssh host2 "wsl -u root -e sh -s 24" < deploy/clickhouse/verify-ingest.sh`,連續 3 天每小時差 < 0.5% 後補報告 §5、IMPL-PLAN C2 改完成。需求方決定 Redis ACL 與 `netops_writer` 縮權限都不做。

- **內容**:收集器 TRAFFIC 與威脅類保留 `seqno`(字串)、`sessionId`;`netops-ingest`(`backend/src/ingest/`,netops-api 同映像)讀 `netops:pa:log:{traffic,threat,url,data,wildfire}`(group `ch-writer`)每 5 秒批次寫 ClickHouse,成功才 ACK,重啟先補待處理(token 相同不重複),心跳 `netops:ingest:heartbeat`、缺口 `netops:ingest:gaps`;migration 001(`pa_threat_logs` 加 `session_id`、`sport`、`nat_dport`);ClickHouse 改放 `netops-ch` 網路;CI `check:ingest-int`(一次性 Redis + ClickHouse 整合測試與 `dedupe-day.sh` 測試)、`deploy-api-test` 起 `netops-ingest` 並確認心跳。
- **合併順序**:collector 先、ingest 後。**collector 合併後 CI 會重建 `netops-pa`,TRAFFIC Syslog 斷線,請網通對 `netops-syslog` 再 Commit**。ingest 不動 `pa-collector/`,不會再重建 `netops-pa`。不需要新機密。
- **驗收**:主機 2 `sh deploy/clickhouse/verify-ingest.sh`(只讀);報告草稿 `docs/archive/test-reports/2026-11-10-clickhouse-c2.md`,連續 3 天的結果待補。
- **下一步**:C3(`netops-api` 加入 `netops-ch`、`infra/clickhouse` 唯讀查詢、FTP 對帳讀 `netops:ingest:gaps`)。

## 2026-11-10 C1 ClickHouse POC 與容量實測(`feature/clickhouse-c1-poc`)

- **結果**:報告 `docs/archive/test-reports/2026-11-10-clickhouse-c1.md`。一天 TRAFFIC(2026-11-09,FTP 6.55 GB、1,043 萬筆)匯入 228 秒;ClickHouse 205 MiB / 天(20.6 bytes / 筆)、Parquet 200 MB / 天;彙總查詢 7–119 ms、一天明細 30–284 ms、NAS 冷查詢 0.1–1.3 秒;記憶體最高 479 MiB。手冊 §4 已換成實測值,IMPL-PLAN C0 寫入 E2(申請 150 GB / 年)、E5(磁碟 20 GB、容器 2 GB)建議。
- **進 develop 的內容**:`netops-clickhouse`(`clickhouse/clickhouse-server:26.3.62.3`,1536m、uid 101、只在 `netops-internal`)、`deploy/clickhouse/`(低記憶體設定、`default` 只限容器本機、查詢設定檔、DDL、`apply-schema.sh` 依部署區套 TTL)、`deploy/host2-set-clickhouse-secrets.sh`(三個帳號)、CI `deploy-api-test` 起容器與建表、POC 工具 `deploy/clickhouse/poc/`。
- **合併前**:需求方在主機 2 WSL 執行 `sudo sh deploy/host2-set-clickhouse-secrets.sh`(沒跑時 CI 在 ClickHouse 步驟停下:前面的服務已更新,但冒煙測試、前端發佈與 RBAC 不會執行,補跑腳本後重跑 pipeline)。
- **TRAFFIC Syslog 從 2026-11-10 13:45 起沒有進來**(`netops-pa` 重啟後 PA-560 沒重連,error 110):請網通對 `netops-syslog` 再 Commit。
- **下一步**:C2 等 E3(`$seqno`、`$sessionid`);C2 建議見報告 §9。POC 容器與資料已刪除,合併後的測試區 ClickHouse 是空的。

## 2026-11-10 R1 PA 即時監控收尾(測試區完成)

**接手方式**:新討論串說「從 `NetOps/docs/HANDOFF.md`「2026-11-10 R1 收尾」接手」,用主討論串協調模式。子任務已全部結束;工作分支與 worktree 已清理,只留 `develop`、`main` 與未合併 MR 的分支。

### 現況

| 工作 | 狀態 |
| --- | --- |
| A1 AI 搬移 | 測試區完成(2026-11-09);正式區併入 D2 |
| R0 前置 | 完成:PA-560 轉送設定 !49、主機 2 portproxy 與防火牆 |
| R1 即時監控 | **測試區完成**:驗收 !50、!59 全部通過;修正 !51、!56、!57 已合併(IMPL-PLAN R1 狀態) |
| C0–C6 ClickHouse | 已核准(CQ1–CQ14「全部照建議」);決策寫回文件 !60(待合併);C0 外部事項 E1–E6 進行中 |
| D2 正式區 | 未開始;PA 相關步驟已寫在 IMPL-PLAN D2 第 2 步 |

### 測試區目前設定(主機 2)

- `/srv/giganexus/deploy/netops.env`:`PA_POLL_ENABLED=1`、`PA_RECEIVE_ENABLED=1`、`PA_HOST=10.10.115.35`、`PA_ALLOWED_SOURCES=172.26.0.1`、`PA_TLS_INSECURE=1`(備份 `.bak-20261109`、`.bak-20261110`)。收集器保持開啟(需求方 2026-11-10 決定);要暫停用即時監控頁的「輪詢 / 接收」按鈕(`netops-admin`)。
- 接收路徑:PA-560 → `10.10.130.124:51293/51294`(Windows portproxy → WSL)→ `netops-pa`;容器看到的來源是 Docker 閘道 `172.26.0.1`。
- PA-560 Syslog TCP 斷線(error 110)後**不會自動重連**:主機 2 重開機、`netops-pa` 長時間停機後 TRAFFIC 沒進來,請網通對 `netops-syslog` 再 Commit 一次。**只有 `netops-pa` 重建(或重啟)時才需要**:CI 在 `pa-collector/`、Compose 的 `netops-pa` 段與 `netops.env` 都沒變時不重建 `netops-pa`(`deploy/ci-netops-pa.sh`;`netops-redis` 被重建時 `netops-pa` 也會一起重建);有重建時 `deploy-api-test` 日誌會印 `WARN netops-pa 已重建…`,看到才請網通 Commit。機密或憑證檔換了要重建時,手動執行 pipeline 並帶變數 `NETOPS_PA_RECREATE=1`。

### 下一步(依序)

1. 需求方合併 !60(ClickHouse 決策寫回文件),再合併本 MR。
2. C0:需求方向 FTP 管理者 / IT 問 E1、E2、E5,向網通提 E3、E4;E6 同意後派 C1(主機 2 測試區 `netops-clickhouse`,1.5 GB、TTL 3 天)。
3. D2 正式區:發佈 A1 / R1 路由、PA-560 換公司 CA 憑證、主機 3 portproxy 與防火牆、接收開好後網通再 Commit Syslog Profile;上線一週觀察 Redis 用量。
4. 待決定:登出後換發 403(Gateway web-kit,`docs/archive/test-reports/2026-11-10-refresh-403.md`),建議延後。
5. 階段結束更新工作區架構資料與甘特圖 W12。

## 2026-11-09 驗收修正與測試區收集器開關(`feature/pa-live-uat-1109`)

依驗收報告 `docs/archive/test-reports/2026-11-09-a1-r1-uat.md`(§3.1、§3.7、§4、§6、§7.4、§7.5)與需求方 2026-11-09 的決定(MR 描述有細節):
- **測試區收集器開關**:即時監控頁「收集器」區加「輪詢:開啟 / 停用」「接收:開啟 / 停用」(`netops.pa-live.manage` → `netops.pa-realtime.write`,只給 `netops-admin`)。環境變數仍是總開關;按鈕只切換暫停 / 繼續,存在 Redis `netops:pa:control`(PA-LIVE-PLAN §4)。正式區 API 回 403、不顯示按鈕。決定記為 ARCHITECTURE D26。
- 頁首分開顯示輪詢 / 接收狀態;接收未啟用時排行與即時 log 寫「接收端點未啟用,沒有 log 來源」;設備狀態顯示最後更新時間。
- 串流 429:畫面寫「串流連線數已達上限,請關閉其他即時監控分頁」,重試間隔 30 秒起倍增到 5 分鐘。
- 404 `ROUTE_NOT_FOUND` 顯示「功能尚未啟用(路由未發佈)」(全站)。
- `GET /v1/ping` 401 的來源是 CI `deploy-api-test` 的冒煙測試(故意不帶 Token),改打 `/healthz`;401 改由單元測試涵蓋。
- R1-1~R1-4 接受、viewer 可以匯出 Log 明細(j):記在 ARCHITECTURE D26,下方待決定表已移除。

**合併後要做**:1. CI 通過;2. GigaItApp「服務與路由」發佈草稿 `netops.pa-live.collector-control`;3. `rbac-test` 套用後確認 `netops-admin` 有 `netops.pa-live.manage`(重新登入);4. 依 MR 描述重驗。

## 2026-11-06 收工(週額度用完,下週接續)

**接手方式**:新討論串說「從 `NetOps/docs/HANDOFF.md`「2026-11-06 收工」接手」,用主討論串協調模式(只派工、核對、收尾)。

### 現況

| 工作 | 狀態 | MR(都是 → `develop`,**都還沒合併**) |
| --- | --- | --- |
| D1 驗收修正 | 已合併(!30 報告、!31 修正);重驗延後到 A1、R1 完成後一起做 | — |
| S0 串流驗證 | **完成**(!32、!33;Gateway !23 文件已合併) | — |
| A1 AI 搬移 | 三批程式完成,本機測試通過(backend 165、frontend 79、Gherkin 74/74);**功能盤點完成(!42),等需求方決定**(需求方要求「重新盤點新舊功能差異,功能不用全部搬」) | !34 核心 → !35 API → !36 前端 |
| R1 PA 即時監控 | 四批程式完成(用假 PA 開發);**!40 的 `security-auditor` 還沒補跑**(額度中斷) | !37 收集器 → !38 部署 → !39 API → !40 前端 |
| R0 前置 | 等網通:PA-560 管理 IP、PAN-OS 版本、唯讀 API Key、轉送設定、網路放行;給網通的規格在 !38 的 `docs/PA-FORWARDING-SPEC.md` | — |

子任務(Claude Desktop):`netops-a1-ai`(A1,盤點完成)、`netops-r1-pa-live`(R1)。下週可以接續同一個子任務,脈絡太長就新開,brief 指向本段與各 MR 描述。

### 需求方的決定(2026-11-05 / 11-06,不要重新討論)

- `netops.ai.use` 給 `netops-admin`、`netops-viewer`;維持一個權限,不拆成 PA / AD。
- 向量同步(`VECTOR_SYNC`)與每天 IP 自動學習(`IPLEARN_HOUR`):**舊版 IIS 停用後才開**(正式區);測試區一直關。
- 問答送給模型的範例列(最多 15 筆)與 AD 訊息前 400 字:**接受,照舊版**(AGENT §7.4 例外,寫進 ARCHITECTURE)。
- 整理筆記等功能:先盤點新舊 AI 功能差異,再決定哪些不搬(盤點文件由 A1 子任務產出,等需求方決定)。
- 測試區 PA 收集器預設關閉,測試時才開(`PA_POLL_ENABLED`、`PA_RECEIVE_ENABLED` 預設 0)。
- R1:Redis 連不上時 API 回 **424**(2026-11-06)。
- PA SDK 用唯讀角色的 **API Key**(XML API 只開 Operational Requests),不存帳號密碼;需求方向網管申請中。

### 下一步(依序)

1. **A1 盤點**:盤點已完成,見 !42 `docs/archive/AI-FEATURE-INVENTORY.md`(決定記為 ARCHITECTURE D25)。建議:分析、PA / AD 問答、語意搜尋、向量同步、IP 學習都搬;**整理筆記改成先回草稿**(§2.1 選項 B);翻譯可以搬,或確認沒人用就不搬;`/ai/context`、獨立翻譯模型、`vec-probe` 不搬。請需求方決定 #5 翻譯和 #6 整理筆記,再由子任務改 !35 / !36。舊版使用量沒查到,查法見盤點 §3。
2. **R1 補資安審查**:`netops-r1-pa-live` 對 !40 補跑 `security-auditor` 並修正。
3. **合併**:A1 與 R1 兩組 MR 互相衝突(主討論串 2026-11-06 模擬合併:`backend/src/app.ts`、`config.ts`、`test/helpers.ts`、`test/unit/config.test.ts`、`deploy/docker-compose.yml`、`docs/API.md`、`DevelopmentProcess/*Correction.md`、`docs/Gherkin/README.md`、`frontend/mock/gateway.ts`)。建議先合併 R1(!37 → !40),A1 盤點修改後 `git merge origin/develop`,依工作區 AGENT §9.3 先回報衝突、需求方同意後再解(多半是雙方新增的段落都保留)。
4. 合併後在測試區:發佈路由草稿、確認角色節點,再把 D1 修正、純 viewer 帳號、知識庫筆記備份、A1、R1 一起驗收(D1 修正的重驗清單見下方「2026-11-05 D1 驗收修正」)。
5. R0:網通回覆後放入 API Key、填 `PA_HOST`,依 `PA-FORWARDING-SPEC.md` 附錄 F 開啟輪詢與接收。
6. 階段結束整理一次 `PROJECT-MAP.md`、`IMPL-PLAN.md`、本檔,更新架構資料(工作區 repo)與甘特圖。

### 合併前需求方要在主機 2 執行

- **合併 !38 前**:用 `feature/r1-deploy` 分支的 `deploy/host2-set-pa-secrets.sh`,在主機 2 WSL 以 root 執行。會產生 HTTP Token,API Key 還沒拿到可以直接按 Enter。
- **合併 !35 前**:用 `feature/a1-ai-api` 分支的 `deploy/host2-set-secrets.sh`,在主機 2 WSL 以 root 執行,隱藏輸入 Qdrant API Key(和舊版 IIS `server/.env` 的 `QDRANT_API_KEY` 相同)。已存在的機密不會重建。

### 待需求方決定

| # | 事項 | 來源 |
| --- | --- | --- |
| A1-1 | 哪些 AI 功能不搬(盤點後決定) | A1 盤點 |
| A1-2 | 主機 3 容器內到 AI 主機與 RDAP 的連線還沒驗證(D2 前要補);RDAP 的 LACNIC、AFRINIC 從主機 2 逾時 | !34–!36 描述 |
| — | 2026-11-04 收工段的 a–l 仍有效(k:Gateway 防提權缺口 High,屬 Gateway repo) | 本檔下方 |

## 2026-11-05 S0 完成(測試區驗證通過)

- NetOps !32 合併(`develop` cce67e0,pipeline #702),路由已發佈。測試區驗證全部通過(報告 `docs/archive/test-reports/2026-11-05-s0-sse.md` §3):SSE 經 Nginx 與 BFF 穩定長連線,**不改 Gateway、不改輪詢**。
- 需求方決定(2026-11-05):① 驗證完成後在 GigaItApp **停用**驗證路由 `netops.pa-live.stream-test`(需求方操作;程式留在 repo 當範本);② R1 單一連線最長 **5 分鐘**(PA-LIVE-PLAN §8);③ Gateway `docs/MONITORING-PLAN.md` 中「SSE 經 BFF 會被切斷」的說法另開 Gateway 文件 MR 更正。
- `netops.ping.read` 已由需求方指派給 S112009(驗證用)。
- **下一步**:A1、R1 依報告 §3.6 的規則實作串流。

## 2026-11-05 S0 串流驗證(`feature/s0-sse`)

- **狀態:程式與文件完成,待合併部署後在測試區驗證**。結論先寫在這:**不需改 Gateway**,只靠 NetOps 回應標頭與路由逾時(理由見 `docs/archive/test-reports/2026-11-05-s0-sse.md` §4)。
- 驗證路由 `GET /api/netops/pa-live/stream-test`(`netops.ping.read`;`x-timeout-ms: 60000`;立即送 `open`,每 15 秒 `heartbeat`;`X-Accel-Buffering: no`;`Last-Event-ID` 接續;單一連線 10 分鐘;每人 2 條、全系統 20 條,滿了回 429)。介面見 `docs/API.md` §3.1。
- 驗證腳本 `backend/scripts/sse-probe.mjs`:Cookie 由需求方在提示時貼上(不回顯、不留歷史),腳本不印 Cookie、只送到 GigaNexus 網域;或在 `/netops/` 頁 Console 用 `EventSource`(報告 §3.3)。
- **合併後要做**:1. CI `deploy-api-test` 通過;2. 需求方在 GigaItApp「服務與路由」確認草稿 `netops.pa-live.stream-test` 逾時 60000 ms 後發佈;3. 驗證帳號有 `netops.ping.read`;4. 依報告 §3 跑 6 分鐘(含一次斷線重連)並查 giga-observe 斷路器;5. 結果填回報告,IMPL-PLAN S0 改為完成或改輪詢。
- **給 A1、R1**:SSE 路由一定要設 `x-timeout-ms` 大於心跳間隔(預設 10 秒會在第一次心跳前被切斷)、立即送第一個事件、回 `X-Accel-Buffering: no`;名額滿時回 4xx 不回 5xx(上游 5xx 會累積 BFF 斷路器失敗);服務關閉用 `preClose` 結束串流;寫法照 `modules/pa-live/routes.ts`。R1 的連線最長時間要再縮短(撤權後多久停止,見報告 §6)。

## 2026-11-05 D1 驗收修正(`fix/d1-uat-findings`)

依驗收報告 `docs/archive/test-reports/2026-11-05-d1-uat-pending.md` 與需求方 2026-11-05 的決定修正(MR 描述有細節):
- **測試區 `FTP_LOG_DIR=/my-data`**:寫在 `.gitlab-ci.yml` 的 `deploy-api-test`(蓋過主機 `netops.env`),合併後 CI 重新部署即生效。只有 CI 部署會帶這個值:在主機手動 `docker compose up` 時要另外 `export FTP_LOG_DIR=/my-data`(或寫進 `netops.env`),否則會回到預設 `/`。**正式區的值未定**,D2 部署前由負責人確認(IMPL-PLAN D2 第 2 步),不要沿用預設 `/`。
- FTP 清單(PA、AD)不列 `$RECYCLE.BIN`、`System Volume Information`。
- PA「FTP Log 檔案」:不能分析的目錄(TRAFFIC 目錄直屬與各類型目錄以外)不顯示勾選框,改顯示說明。
- AD「FTP Log 檔案」:載入時不再送 `POST /ftp/ad/listings`;有 `netops.ad-files.manage` 的人按「列出 FTP 資料夾」才列出,其他人只看得到同步狀態。
- 未登入 / 無權限導回時,前端不再回報空白訊息的錯誤(`router.isReady()` 的導覽中止)。
- `netops-kb-backup` 加 healthcheck(`LAST_RESULT` 26 小時內且 OK);CI `up --wait` 會等它 healthy,備份失敗時 `deploy-api-test` 失敗。
- `it-admin` 的 NetOps 權限:需求方已在 GigaItApp 移除,本次未處理。

**合併後要重驗**:
1. CI `deploy-api-test` 通過(`netops-kb-backup` healthy),`docker exec netops-api env` 的 `FTP_LOG_DIR` 為 `/my-data`。
2. D1 未驗項目 1「Log 明細查詢」:先只分析 1 個 TRAFFIC 檔(約 38 MB;寫入,先取得同意),再做送出、結果表、取消、匯出(admin、viewer)。
3. PA FTP 頁:根目錄不列系統資料夾;`/my-data` 可勾選,根目錄與其他目錄沒有勾選框。
4. AD FTP 頁:開頁只送 `GET /ftp/ad/status`;admin 按「列出 FTP 資料夾」才送出清單工作;viewer 看不到按鈕。
5. 未登入開 `/netops/` 後,giga-observe `netops-web` 不再新增 `VIEW /netops/` 空白錯誤。

**仍待驗**(需求方決定等 A1、R1 完成後一起驗):純 `netops-viewer` 帳號的讀取與寫入被拒、知識庫筆記的備份還原(報告 §3.2、§4.3)。

## 2026-11-04 重新規劃(會議後)

- **取消 AI 中控台**:AI 搬進新版(A1,D23),連 `10.10.130.46`(`:8080` `Qwen3.6-35B-A3B-FP8`、`:8081` embedding;`.45` 相同作備用)。舊版 IIS 留到 A1 完成(D18)。
- **PA 即時監控**(R0–R2):`netops-pa`(Python,pan-os-python)+ `netops-redis`(log 保留 2 天);第一版只讀;**不寫入資料庫**(D20)。
- 規劃全文:[PA-LIVE-PLAN.md](archive/PA-LIVE-PLAN.md)。開工前事項(§11)已定案 P3–P7:
  - 實測 TRAFFIC 每天約 1,000 萬筆(FTP `/my-data`,4.6–6.8 GB),主機 2 WSL 5.8 GiB、主機 3 7.8 GiB。定案 TRAFFIC 統計 1 天、明細 1 小時,其他類型 2 天;`maxmemory` 2 GB;開 RDB 不開 AOF。
  - TRAFFIC 用 Syslog(:51294),其他類型 HTTP(:51293);Python 與兩個 port 登記在 Gateway(Gateway MR)。
  - AI:沿用 Qdrant(A1 先比對 `.46:8081` embedding 維度)、翻譯沿用 LLM。
  - **待網通**:P1 PA-560 管理 IP 與 PAN-OS 版本、P2 唯讀 API Key 與轉送設定。
- 量測時發現:測試區 `FTP_LOG_DIR` 是空的,TRAFFIC 實際在 `/my-data`。D1 未驗項目 1 要先切到該目錄分析,或把 `FTP_LOG_DIR` 設為 `/my-data`。
- 下面「待使用者決定」的 d(舊版正式網址)在 A1 完成後就不再需要。

## 2026-11-04 收工

**已完成**
- **D1 測試區部署**:Gateway !20(Nginx `/netops/`、`gw.app`)、!21(`gw-super-admin` 只新增權限的套用流程,已在主機 2 補上 `netops.*`)、giga-observe !3(拓樸)、NetOps !24(CI 發佈 SPA、`gateway-rbac.yaml`、監控 Key、知識庫 NAS 備份)、!25(D1 文件)、!26(安全事件頁無資料時不送出查詢)全部合併並部署。
- **驗收**(報告見 !27 `docs/archive/test-reports/2026-11-04-d1-uat.md`):`netops-admin`、`netops-viewer`、無權限三種帳號的畫面與導回、應用切換、1440px / 375px、架構觀測(`netops-api` 心跳與請求、`netops-web` 事件)、NAS 備份產生都通過。指派角色曾被防提權擋下(403),以 Gateway !21 替 `gw-super-admin` 補 `netops.*` 後指派成功。

**D1 未驗項目(下一階段先做)**
1. **Log 明細查詢**的送出、結果表、取消、匯出(admin 與 viewer 各一次):~~測試區還沒有已分析的 TRAFFIC log~~ 2026-11-09 驗收時 `/my-data` 已有 3,466 個已分析檔(2026-10-15 ~ 11-08),不需要再分析;已驗證通過(`docs/archive/test-reports/2026-11-09-a1-r1-uat.md` §3.2、§4.1)。之後別再全選分析(一天約 110~170 檔、約 6 GB)。
2. **安全事件頁無資料時**不再呼叫 API(!26):驗收時測試區已有資料,要找沒有資料的類型再看一次,並確認架構觀測不再新增 `pa-events/overview` 的 400。
3. **知識庫備份可還原**:目前測試區 0 則筆記,備份是空的(`files=0`)。有筆記後解開一份備份核對內容與檔數。

**驗收發現的待改項目**

| 項目 | 說明 |
| --- | --- |
| FTP 根目錄列出系統資料夾 | FTP Log 檔案清單出現 `$RECYCLE.BIN`、`System Volume Information`;前端或後端過濾 |
| viewer 開 AD FTP 頁就觸發 FTP 掃描 | 頁面載入自動送 `POST /api/netops/ftp/ad/listings`(最長 3 分鐘),唯讀角色也會觸發,多人同時開會疊加(FTP 同時連線 1);改為手動或加快取 |
| 備份容器沒有 healthcheck | `netops-kb-backup` 只能看 `LAST_RESULT` 與日誌判斷 |
| `/netops/` 一度被導回入口網 | 指派後可進,之後又被導回,補權限並重新登入後沒再發生;推測與權限版本時差或指派被收回有關,原因未明,指派後再觀察 |

**下一步:D2 驗收與切換**(IMPL-PLAN D2)。切換前要先確認:
- 舊版關閉知識庫寫入與外部 IP 自動學習的做法(D14、D18)。
- 舊版知識庫 `uploads/knowledge` 不可重建,複製前**先備份**;新版 NAS 備份確認可還原(上面未驗項目 3)。
- 正式區的 Gateway 步驟同測試區:`gateway-rbac.yaml`(`rbac-prod`)、`gateway-apps.yaml`、`apply-super-admin-grants.sh prod`(正式區要明確指定 `IMAGE_TAG`,Gateway DEPLOYMENT §3.5.1)。

**待使用者決定**

| # | 事項 | 說明 |
| --- | --- | --- |
| a | CI Runner 只跑受保護分支 | `check:*` 在所有分支用主機 2 的 shell executor 執行,讀得到主機上的 npm Token;D1 後 develop 的 job 還會寫 `gw_www` 與 Gateway RBAC,影響變大。要不要設為 Protected runner 或改 docker executor |
| b | FTPS | FTP 帳密與 log 目前明文傳輸(沿用舊版)。確認 FTP 伺服器支援 FTPS 後才能設 `FTP_SECURE=1` |
| c | `.gz` 提早結束 | 舊版 `readLog` 讀 `.gz` 時,來源比解壓先關閉會提早結束(測試可重現;FTP 分段串流正常)。依 D4 沒改核心;FTP 上是否有 `.gz` 未確認 |
| d | 舊版 NetOps 正式網址 | **仍未確認**。F1 先用 `https://gsmc-web.gigasolar.com.tw/NetOps`(`frontend/src/config/links.ts`),AI 問答連結依賴它 |
| e | F1 新增的 UI 元件 | `GStackedBars` 等要不要回饋到入口網與 GigaItApp(跨 repo) |
| f | 知識庫匯整檔可被偽造成另一則筆記(Low) | 修了會改匯整檔格式(與舊版不同) |
| g | `spa-netops` 以 root 掛整個 `gw_www` | 同 GigaItApp、giga-Portal;只掛子目錄要 Compose `volume.subpath`(Docker 26+) |
| h | 知識庫備份是明文 | 放在附件服務共用的 NAS 分享;要不要獨立帳號 / ACL 或加密 |
| i | PA、AD 的 FTP 管理按鈕共用 `netops.ftp.write` | 預設兩個角色不受影響,單獨指派按鈕時權限比預期大 |
| j | ~~viewer 可以查詢並匯出 Log 明細~~ | **2026-11-09 決定:可以,維持現狀**(ARCHITECTURE D26) |
| k | **Gateway 防提權缺口(High,兩個)** | `bff/src/modules/admin/rbac.ts`:① `PUT /api/admin/roles/:id/permissions` 不檢查操作人是否擁有要加入的權限,持有 `gw.admin.rbac.write` 者可把任意權限加進自己所屬的角色(例如 `employee`);② `POST` / `PATCH /api/admin/roles/:id/rules` 沒有保護 `gw-super-admin` 也沒有權限檢查,可建「自己的部門 → gw-super-admin」規則升為超級管理員。修法見 Gateway !21 描述;屬 Gateway repo |
| l | 超級管理員可以寫入 NetOps | `gw-super-admin` 補了 `netops.*`(!21),所有超級管理員都能 FTP 同步 / 分析 / 刪除分析結果、編輯知識庫;成員有 AD 群組對應時群組內每個人都有 |

**之後**:工作區 `GigaNexusAIPlan/architecture/` 的 NetOps 狀態(`deployment.json` 的 CI、`workspace.json` 4 條 `planned` 關係)要更新為已上測試區,屬於工作區 repo。

## 2026-11-04 D1 測試區部署(紀錄:MR 審查與合併順序)

**已完成**
- F1 與 Gherkin(!12–!23)已合併進 `develop`。
- D1 三個 MR 已開,待合併:NetOps !24(CI 發佈 SPA、`gateway-rbac.yaml`、監控 Key、知識庫 NAS 備份)、Gateway !20(Nginx `/netops/`、`deploy/gateway-apps.yaml`)、giga-observe !3(拓樸)。都經 `code-reviewer`、`security-auditor` 審查並修正。

**合併順序**(各 MR 描述有合併前後要做的事與預期輸出)
1. Gateway !20 → develop。
2. giga-observe !3 → main,在主機 2 `git pull` 並重啟 `gno-backend`。
3. 在主機 2 以 root 執行本分支的 `deploy/host2-set-secrets.sh`(建 ingest Key)與 `deploy/host2-setup-kb-backup.sh`(NAS 目錄與標記檔),再合併 NetOps !24 → develop。
4. `rbac-test` 成功後,套用 Gateway 的 `deploy/gateway-apps.yaml`;到 GigaItApp 把 `netops-admin`、`netops-viewer` 指派給測試帳號。
5. 驗證:三種帳號看 `/netops/`(無權限導回 `/?denied=netops`);走登入 → 總覽 → 明細 → 知識庫;架構觀測看得到 `netops-api` 心跳與紀錄;NAS 上有當天的知識庫備份。
6. 本文件 MR 在 !24 之後合併。

**新的待決定事項**(審查提出,這次沒有處理)

| # | 事項 | 說明 |
| --- | --- | --- |
| g | `spa-netops` 以 root 掛整個 `gw_www` | 同 GigaItApp、giga-Portal。只掛 `netops` 子目錄要用 Compose `volume.subpath`(Docker 26+),要先確認主機版本 |
| h | 知識庫備份是明文 | 放在附件服務共用的 NAS 分享 `docker-folder`;要不要獨立帳號 / ACL 或加密 |
| i | PA、AD 的 FTP 管理按鈕共用 `netops.ftp.write` | B1 的 API 設計;預設兩個角色不受影響,單獨指派按鈕時權限比預期大 |
| j | ~~viewer 可以查詢並匯出 Log 明細~~ | **2026-11-09 決定:可以,維持現狀**(ARCHITECTURE D26) |

待決定 a(CI Runner 只跑受保護分支)的影響變大:D1 後 develop 的 job 會寫 `gw_www` 與 Gateway RBAC。

**之後**:工作區 `GigaNexusAIPlan/architecture/` 的 NetOps 狀態(`deployment.json` 的 CI、`workspace.json` 4 條 `planned` 關係)要在 D1 驗證後更新,屬於工作區 repo。

## 2026-11-03 收工(紀錄)

**已完成**
- B0、B1、B2 全部合併(!4、!7–!11)並部署測試區:`netops-api` 經 Gateway 可用,新版機密腳本已執行、路由已發佈、權限已指派;容器內 FTP 可用;!11 的測試區驗證(明細筆數、匯出、取消後匯入繼續)通過。
- F1 前端與 Gherkin 行為規格的 MR 已開、待合併。

**明天的合併順序**
1. F1 堆疊:!12 → !13 → !14 → !15 → !16 → !17 → !19 → !21(F1 文件)→ 本 MR(收工文件,依賴 !21)。
2. 不依賴上面的順序:!18(Gherkin 行為規格)可以獨立合併;!20(DELETE 在 OpenAPI 宣告 204)→ !22(FTP 錯誤訊息修正)要依序合併(兩者都改 `BackendCorrection.md`,!22 已合併 !20 的分支)。
3. 每批合併後在 GigaItApp「服務與路由」發佈有變動的路由草稿。

**下一步:D1 測試區部署**(IMPL-PLAN D1)
- Gateway 的 Nginx `/netops/` location、`gw.app` 登記、`.gitlab-ci.yml` 加 SPA 部署 job、`gateway-rbac.yaml` 登記畫面代碼、giga-observe 拓樸與 ingest Key。
- Gateway 與 giga-observe 是其他 repo,**動手前要使用者同意**(AGENT.md §3)。

**待使用者決定**

| # | 事項 | 說明 |
| --- | --- | --- |
| a | CI Runner 只跑受保護分支 | `check:*` 在所有分支用主機 2 的 shell executor 執行,讀得到主機上的 npm Token;機密檔為 uid 1000 所有。要不要限定受保護分支或改 docker executor(B0 既有) |
| b | FTPS | FTP 帳密與 log 目前明文傳輸(沿用舊版)。確認 FTP 伺服器支援 FTPS 後才能設 `FTP_SECURE=1` |
| c | `.gz` 提早結束 | 舊版 `readLog` 讀 `.gz` 時,來源比解壓先關閉會提早結束(測試可重現;FTP 分段串流正常)。依 D4 沒改核心;FTP 上是否有 `.gz` 未確認。要不要另開修正(新舊兩邊一起改) |
| d | 舊版 NetOps 正式網址 | F1 先用 `https://gsmc-web.gigasolar.com.tw/NetOps`(`frontend/src/config/links.ts`),AI 問答連結依賴它 |
| e | F1 新增的 UI 元件 | `GStackedBars` 等要不要回饋到入口網與 GigaItApp(跨 repo) |
| f | 知識庫匯整檔可被偽造成另一則筆記(Low) | 筆記內容可用 setext 標題或手寫「- 記錄:」做出像另一則筆記的段落;各筆記欄位不受影響。修了會改匯整檔格式(與舊版不同) |

**提醒**:舊版知識庫(`uploads/knowledge`)不可重建,D14 複製前**先備份**(NAS 備份規劃見 ARCHITECTURE Q3)。

## 目前進度

**B0 最小骨架部署完成**(2026-11-03,NetOps !4 合併,`develop` e53f8da;測試區四項完成條件驗證通過)。`backend/` 有內部 Token 驗證、統一錯誤格式、`/healthz`、`/readyz`、`/openapi.json`、`setupGateway` 與驗證路由 `GET /api/netops/ping`(`netops.ping.read`);CI 只部署 `netops-api` 到主機 2。舊版繼續在 IIS 運作。**這次不改寫 AI 功能**,未來由 AI 中控台提供,切換後舊版留著給 AI 用(D17、D18)。負責人:佳緯。

**D1 測試區部署完成(有未驗項目)**(2026-11-04):前端 `/netops/` 經 Gateway 可用,畫面權限、應用切換、監控、知識庫 NAS 備份上線;見最前面「2026-11-04 收工」。

**F1 前端完成**(2026-11-04 全部合併):`frontend/` 由入口網複製 `src/ui/`、外框與守衛,換工程藍;全部頁面改寫並串接後端:FTP Log 檔案(PA、AD,!12)、AD 事件總覽(!13)、安全事件(!14)、流量總覽(!15)、Log 明細查詢(!16,PA 工作模式)、知識庫(!17,Markdown 經 DOMPurify)、收尾(!19)。MR 堆疊,依 !12 → !13 → !14 → !15 → !16 → !17 → !19 → 本文件 MR 的順序合併。AI 功能(問答、分析、知識庫語意搜尋與自動學習)改連結到舊版(D17、D18),舊版網址在 `frontend/src/config/links.ts` 待確認。舊版 `src/`、`server/` 依 D12、D18 保留。`netops.*` 畫面代碼要到 D1 才登記,測試區看畫面用 `DEV_EXTRA_PERMS` 或本機假 Gateway(`MOCK`);前端 SPA 部署屬 D1。

## 下一步

1. 確認 GitLab 已保護 `develop`(只有 Maintainer 能合併、不能直接推送);現有 Token 沒有 Protected Branch 讀取權限,要在 GitLab 畫面確認。
2. B1、B2 前兩批已合併(!7、!8、!9)並部署測試區(#640,`netops-api:e51b24f7`;新版機密腳本已執行、路由已發佈、權限已指派);瀏覽器經 Gateway 呼叫 `/api/netops/ftp/pa/files` 列得出檔案,容器內 FTP 可用。
3. B2 後兩批已合併(!10、!11)並在測試區驗證;後續修正 !20、!22 待合併。

## 已知狀況

- 主機 2、3 的 Windows 端 TCP 連得到 FTP;主機 2 測試區容器內已確認可用(2026-11-03),主機 3 未驗證。
- 測試區:`netops-api` 容器 `giganexus-netops-test-netops-api-1` 在主機 2 運作(Gateway 網路,未發佈 port);機密在 `/srv/giganexus/netops-secrets/`、變數在 `/srv/giganexus/deploy/netops.env`(`deploy/host2-set-secrets.sh` 產生)。
- `netops.ping.read` 目前指派給 `it-admin` 角色(2026-11-03);D2 上線時依 D15 重新指派。GigaItApp 中 `gw-it-admin` 與 `it-admin` 名稱相近,指派時注意。
- B0 監控 Key 為空檔,監控停用;D1 登記 giga-observe 拓樸後補上。
- 舊版關閉知識庫寫入的做法還沒確認(IMPL-PLAN D2)。
- `scripts/dc/ADLog-FtpBackup-3.ps1` 寫死 FTP 帳號名稱,密碼走憑證檔,版控內沒有密碼。
- 資料庫是後續階段,不在這次範圍(ARCHITECTURE §4.2)。
- 舊版 `palog.js` 的 `readLog` 讀 `.gz` 時,若來源串流比解壓先關閉會提早結束(測試以 `Readable.from` 一次送完整個檔案時重現,讀到 0 筆);FTP 串流分段送時正常。核心照 D4 原封不動搬移,沒有修改;FTP 上目前是否有 `.gz` 檔、實際是否受影響未確認。
