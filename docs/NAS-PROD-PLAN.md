# 群暉 NAS Syslog 監控 正式區上架計畫(NS-12)

> 本檔定義 NS-12 的**順序、關卡與分工**;逐字指令沿用 [`deploy/RUNBOOK-nas.md`](../deploy/RUNBOOK-nas.md) §6,手冊沒有的步驟寫在本檔。
> 依據:`docs/NAS-SYSLOG-PLAN.md` §8、§10;第三次測試區驗收 [`docs/archive/test-reports/2026-12-17-nas-acceptance-3.md`](archive/test-reports/2026-12-17-nas-acceptance-3.md) §6。

## 1. 正式區現況(2026-12-17 唯讀查核,主機 3)

| 項目 | 現況 | 對上架的意思 |
| --- | --- | --- |
| 程式版本 | `main` `1acf010`,沒有任何 NAS 程式 | 要先 `develop` → `main` MR。兩者之間是 NS 全部批次與文件;`netops-pa` 的程式沒有變 |
| `netops.env` | 沒有任何 `NAS_*` / `NETOPS_NAS_*` 鍵 | 合併並部署後接收端預設不啟動(`NETOPS_NAS_RECEIVER` 預設 0),所以可以分兩段上 |
| NAS 設定檔 | 不存在 | 會直接用程式新預設值,**測試區「勒索信樣式被舊設定蓋掉」的問題在正式區不會發生**,上架後看一眼即可 |
| TLS 憑證 | `/srv/giganexus/netops-nas-tls` 不存在 | RUNBOOK §6.1 要做 |
| 51296 防火牆 / portproxy | 都沒有;`Docker-WSL2-AllServices-TCP` 的 port 清單不含 51296 | RUNBOOK §6.2 要做,沒有衝突規則 |
| **開機腳本** | `D:\wsl-startup.ps1` 開機時執行 `portproxy reset`,只重建 51293、51294、51295 | **手冊沒寫。51296 不加進腳本的話,主機 3 下次重開機 NAS log 就全斷**(§4 B3) |
| **時間同步** | `w32time` 服務為 Stopped / Manual;量測當下與 DC 差 0.43 秒 | 現在剛好接近,但沒有在同步,會再飄。RUNBOOK §6.0 仍要做 |
| 歸檔目錄 | 本機與 NAS 副本的 `nas-archive` 都不存在 | **部署前要先建**:新版 Compose 會把這兩個路徑掛進容器,不存在時 Docker 會自己建成 root 擁有的空目錄 |
| 記憶體 | WSL 14 GiB,可用 9.5 GiB;`netops-redis` 858 MB / 2 GB;`netops-clickhouse` **1.49 / 2 GiB** | Redis 夠。ClickHouse 餘裕約 500 MiB,開接收後要盯(§6 觀察項) |
| 磁碟 | WSL 剩 924 GB;NAS 掛載剩 66 GB | 明細 30 天粗估 600 MiB,不是瓶頸 |

## 2. 關卡(全部成立才開始階段 B)

階段 A(部署程式、接收端關閉)不用等這些;**把 DSM 改指正式區(階段 B)之前**要成立:

| # | 條件 | 怎麼確認 | 誰 |
| --- | --- | --- | --- |
| G1 | 測試區一個完整上班日沒有新增丟棄 | 主機 2 Redis `dropped` 停在 7,041、`droppedBackpressureTimeout` 為 0 | Claude(唯讀) |
| G2 | 建立 log 滿 24 小時後,findings 查詢仍在逾時內 | 測試區重量 5 次,無快取 < 5 秒(逾時 8 秒);超過就先修查詢再上 | Claude(唯讀) |
| G3 | 主機 3 時間同步 | RUNBOOK §6.0;來源是 `gsmc-dc3`、`w32time` Running / Automatic | 需求方執行,Claude 核對 |

不列為關卡(上架後再做):DC 4625 / 4771 / 4776 取樣(正式區 `adCorrelationEnabled` 維持預設關閉)、NF-4 / NF-9 實際觸發、服務帳號等 6 份清單、第三次驗收 P3 / P5 兩個小修。

## 3. 階段 A:部署程式,接收端不開

目的:把 schema、API、畫面、權限先上去,和「開始收 log」分開,出問題時好判斷。這一段不動 NAS、不動防火牆。

| 步驟 | 內容 | 誰 | 完成標準 |
| --- | --- | --- | --- |
| A1 | 主機 3 建歸檔目錄:把 `deploy/host2-setup-pa-archive.sh`(develop 版)複製到主機 3,核對雜湊後執行 `sudo GW_ENV=prod sh host2-setup-pa-archive.sh nas` | 需求方(root) | 本機與 NAS 副本目錄都在、各有 `.giga-netops-archive` 標記檔 |
| A2 | 開 `develop` → `main` MR | Claude 開,**需求方合併** | MR 描述列出 migration 008、Compose 變更、`gateway-rbac.yaml` 變更與對應審查紀錄 |
| A3 | 手動觸發 `main` pipeline 的 `deploy-prod`。**挑離峰**:這一步會重建 `netops-clickhouse`,PA / AD 寫入會暫停一兩分鐘(Redis 緩衝) | 需求方按,Claude 看 log | job 成功;migration 008 套用;`INFO NETOPS_NAS_RECEIVER=0` |
| A3b | `deploy-prod` 成功後,同一條 pipeline 手動觸發 **`rbac-prod`**(登記 NAS 選單與權限;不跑的話正式區看不到 NAS 選單) | 需求方按,Claude 看 log | job 成功 |
| A4 | GigaItApp「Gateway 管理 › 發佈版本」發佈 netops 草稿路由(先看清單有沒有別的草稿) | 需求方 | 未登入打 `/api/netops/nas/status` 回 401,不是 404 |
| A5 | 驗證沒壞到既有功能 | Claude(唯讀 + 畫面) | `netops-pa` `StartedAt` 不變;PA 與 AD 的 `received` 繼續增加、ingest 無落後;NAS 五個選單出現、頁面是空資料而不是錯誤 |

正式區還沒有 NAS 選單節點,`rbac-prod` 會用現在的名稱與排序首次登記,**預期不用手動改名**(第二次驗收 P1 只發生在節點已存在時);A5 一併核對,不對再手動改。

**階段 A 回滾**:`main` 重跑前一版 `deploy-prod`。migration 008 只新增 `nas_*` 表與 view,留著不影響舊版。

## 4. 階段 B:開接收端,NAS 改指正式區

前提:G1–G3 成立、階段 A 完成。建議排一個上班日上午,改完還有整天可以看。

| 步驟 | 內容 | 依據 | 誰 | 完成標準 |
| --- | --- | --- | --- | --- |
| B1 | 主機 3 建 CA 與伺服器憑證、匯入測試區 CA | RUNBOOK §6.1 | 需求方(root) | `host3-nas-pki.sh status` 四個檔案都在,SAN `IP:10.10.130.122` |
| B2 | 主機 3 防火牆(只放行 NAS)+ portproxy | RUNBOOK §6.2 | 需求方(系統管理員) | 規則來源只有 NAS IP;開發機 `Test-NetConnection` 51296 為 False |
| B3 | **把 51296 加進 `D:\wsl-startup.ps1`**:先備份,把 `@(51293, 51294, 51295)` 改成 `@(51293, 51294, 51295, 51296)` | 本檔(手冊沒有) | 需求方(系統管理員) | 檔案內看得到 51296。**不用為了測它重開機**,其他行不動 |
| B4 | 主機 2 防火牆加放行主機 3 | RUNBOOK §6.3 | 需求方 | 主機 3 `openssl s_client` 回 `Verify return code: 0` |
| B5 | 主機 3 `netops.env` 加接收、轉送、歸檔與 Stream 上限(§5),重跑 `deploy-prod` | RUNBOOK §6.4 + 本檔 §5 | 需求方改檔並按 job | `OK netops-nas-receiver`、日誌 `mirrorEnabled: true` |
| B6 | **記下時間**,DSM 傳送日誌改指 `10.10.130.122`、換匯入主機 3 的 CA,先 Apply 再 Send test log | RUNBOOK §6.5 | 需求方登入 DSM,Claude 帶 | 1 分鐘內主機 3 `received` 增加 |
| B7 | 雙邊驗證 15 分鐘 | RUNBOOK §6.5 | Claude(唯讀) | 正式區 `dropped` 0、ingest `pending` 回到低檔、ClickHouse 有 `create`;測試區經轉送繼續增加;`_mirror` `failed` 0 |
| B8 | 正式區畫面驗收:總覽、分析儀表板四頁籤、設定頁勒索信樣式為 5 條、AI 摘要 1 次;用一個非網管帳號看證據抽屜打不開 | 第三次驗收 §6 | 需求方登入,Claude 操作 | 驗收報告 |

**階段 B 回滾**(任何一步 15 分鐘內修不好就做):DSM 改回 `10.10.130.124` 並換回測試區 CA → 測試區立刻恢復原狀;再把主機 3 `NETOPS_NAS_RECEIVER=0` 重跑 `deploy-prod`。細節見 RUNBOOK §7。

## 5. B5 要寫進 `netops.env` 的值

RUNBOOK §6.4 的九行,另加:

```env
# 歸檔(需求方 2026-12-16 D1:同 PA / AD;本機主要一份 + NAS 副本,正式區不刪)
NETOPS_NAS_ARCHIVE_ENABLED=1
NETOPS_NAS_ARCHIVE_KEEP_DAYS=0
# Stream 上限:預設 15,000 在目前流量只夠約 9 分鐘(見下)
NAS_FILES_MAXLEN=60000
NAS_EVENTS_MAXLEN=10000
NAS_REDIS_BUDGET_BYTES=603979776
```

Stream 上限的依據:測試區實測檔案 log 平均每 5 分鐘 8,291 筆、最高 16,924 筆,`netops:nas:log:files` 已頂在 15,002 筆。預設值下 ingest 或 ClickHouse 停超過約 9 分鐘(尖峰約 4 分鐘)最舊的 log 就被修掉,而每次 `deploy-prod` 都會重建 ClickHouse。60,000 筆約可撐 36 分鐘(尖峰約 18 分鐘);實測每筆約 920 bytes,實際約佔 55 MB,`NAS_REDIS_BUDGET_BYTES` 要一起調是因為接收端啟動時用最壞情況(每筆 8 KB)檢查預算,不調會拒絕啟動。

## 6. 上線後觀察

| 時間 | 看什麼 | 異常時 |
| --- | --- | --- |
| 當天下班前 | `dropped`、`droppedBackpressureTimeout`、`netops:nas:log:files` 長度、`netops-clickhouse` 記憶體 | 丟棄持續增加 → 看背壓;ClickHouse > 1.8 GiB → 評估調高上限 |
| 隔天早上 | 02:30 後本機與 NAS 副本各有前一天的 Parquet;findings 查詢時間 | 沒有檔案 → 看 ingest `nasArchiveState` |
| 第 2–3 天 | PA、AD 寫入沒有變慢;NF-8 是否每天重複(第三次驗收 P4) | 依結果決定要不要做「依目錄豁免」 |
| 第 2 週 | 各規則實際觸發量,調門檻與填服務帳號等清單(NQ7) | — |

## 7. 風險

| 風險 | 影響 | 處理 |
| --- | --- | --- |
| DSM 改指後正式區是唯一入口,測試區改吃轉送 | 主機 3 接收端停掉時,兩區都收不到 | 回滾就是 DSM 改回測試區;NB-7(15 分鐘沒 log)會產生發現,但沒有主動通知 |
| 轉送佇列上限 1,000 筆 / 8 MB | 尖峰時測試區可能少收,正式區不受影響 | 上線後不要再拿測試區筆數和正式區對帳 |
| ClickHouse 記憶體 1.49 / 2 GiB | NAS 查詢與寫入加入後可能 OOM,會連 PA、AD 查詢一起影響 | B7 與當天觀察;必要時先調高容器上限(主機可用 9.5 GiB) |
| 整天建立 log 下的 findings 查詢時間未知 | 分析儀表板逾時 | 關卡 G2 |

## 8. 完成定義

1. 階段 A、B 的完成標準全部成立,且隔天兩份歸檔都有檔案。
2. 驗收報告 `docs/test-reports/<日期>-ns-12-prod-acceptance.md`。
3. docs MR:RUNBOOK §6 補開機腳本、歸檔與 Stream 上限三段;`netops-prod.env.example` 同步(屬 `.env*` 範本,要另一個 AI 的審查紀錄);HANDOFF 與 `IMPL-PLAN.md` NS-12 狀態;NexusPlan 甘特圖。
