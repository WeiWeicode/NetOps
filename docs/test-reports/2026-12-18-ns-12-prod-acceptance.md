# NS-12 群暉 NAS 監控 — 正式區上架隔天查核(驗收報告)

> 依 `docs/HANDOFF.md`「2026-12-17 收工」的 12-18 查核清單;上架計畫 `docs/NAS-PROD-PLAN.md` §6、§8。

## 1. 環境

- 部署區:正式區,主機 3(`10.10.130.122`,WSL Docker);專案 `giganexus-netops-prod`,版本 `main` `32cfabd`(release !348,容器 2026-12-17 10:04–10:05 建立)
- 查核時間:2026-12-18 08:45–09:40(台北時間;下文時間都是台北時間,除非標 `Z`)
- 方式:`ssh host3` → `wsl -u root -e bash -s`(指令從標準輸入送入),ClickHouse `clickhouse-client` 唯讀 `SELECT`、Redis `HGETALL` / `XLEN` / `INFO`、`docker logs` / `stats` / `inspect`、檔案系統 `ls` / `du` / `sha256sum`
- **寫入動作**:沒有改設定、沒有重跑歸檔、沒有重啟容器。對 ClickHouse 的額外負載有兩項:§4.1 的 5 次重跑 findings 查詢(預期內),以及 §3 第 1 點**意外造成的記憶體超限**
- 不能做的:`GET /api/netops/nas/findings` 要 Gateway 簽發的內部 Token,沒有用 API 計時,改量 ClickHouse 端(§4.1)

## 2. 結果

通過 8、部分通過 1、失敗 0、異常(要追)2、未驗 0。

| # | 項目 | 結果 | 重點 |
| --- | --- | --- | --- |
| 1 | PA 12-17 10:03–10:14 斷線補回 | 通過 | 10:03–10:14 每分鐘 syslog 0 筆,FTP 對帳補 8,307–10,901 筆 / 分鐘,和前後 syslog(約 8,300–9,700)同量級。補漏在 **12-18 08:26** 完成(`FTP 補漏完成` inserted 717,920) |
| 2 | 各表寫入連續性 | 通過 | 12-17 00:00 ~ 12-18 08:50:PA traffic / threat、AD 以分鐘計**沒有超過 5 分鐘的斷層**(已含 FTP 補回)。NAS 的斷層都在夜間低量時段,見 §4.2 |
| 3 | 02:30 歸檔(PA / AD / NAS) | 通過 | 12-17 的 10 種歸檔都在 02:33–02:35 完成,manifest 全部 `ok`、`error` 空白;全部 manifest 沒有 `failed` |
| 4 | **ClickHouse 歸檔到 NAS** | 通過 | NAS 掛載點上 PA、AD、NAS 都有 12-17 的檔案,大小合理、雜湊一致。02:35 的 traffic 歸檔少 FTP 補回的 717,920 筆,**09:16 每小時核對已自動重新歸檔**,manifest = ClickHouse = 12,943,368,見 §5.4 |
| 5 | `nasArchiveState` | 通過 | `ok`、`nasCopyState ok`、`late` 空白(上線時的 `late` 已補完)、`nasCopyPending 0`、沒有錯誤 |
| 6 | findings 24 小時查詢時間 | 通過 | 5 次重跑:NF-8 候選 0.82–1.08 秒、NF-9 彙總 0.75–0.94 秒(各約 42.8 萬筆,cache 關閉)。12-18 08:03–08:05 畫面實際載入 4 次,每支 1.41–1.62 秒。都遠低於 5 秒 / 逾時 8 秒 |
| 7 | 接收端丟棄 | 部分通過 | `droppedBackpressureTimeout` 不存在(= 0);`_mirror` `failed 0`、`dropped 0`。但 `_dropped.dropped` = **22**(全是 `tlsError`),上架當天是 0,見 §4.3 |
| 8 | ClickHouse 記憶體(上限 2 GiB) | 通過(附註) | 平時 cgroup 約 0.6 GiB、RSS 約 1.0 GiB;查詢最高 149 MiB。上架計畫記錄的 1.49 GiB 已降。附註:查核中被我自己的操作推到上限一次,見 §3 |
| 9 | 容器健康 / 磁碟 / 主機記憶體 | 通過 | 8 個 netops 容器都 `healthy`、`RestartCount` 0;WSL 14 GiB、可用 8.6 GiB、swap 幾乎沒用;WSL 磁碟剩 923 GB;NAS 掛載剩 63 GB(59%);ClickHouse 資料 5.85 GiB。主機 3 共 47 個容器都在執行,沒有停止的 |
| 10 | Redis CPU | 異常(既有,非 NS-12) | `docker stats` 顯示 `netops-redis` CPU 約 95%,原因是 RDB 快照約每 65 秒一次(`save 60 10000`),見 §4.4 |
| 11 | AD 4776 突增 | 觀察(非 NS-12) | 12-18 07:45–08:00 GSMC-DC1 約 9 萬筆 4776「帳號不存在」;ingest 沒有延遲,見 §4.5 |

## 3. 失敗項目

沒有驗收項目失敗。查核過程有一件**我造成的事件**,照實記錄:

1. **ClickHouse 記憶體超限 3 秒(08:51:16–08:51:19)**
   - 經過:為了核對 Parquet 檔內筆數,我把 NAS 上的檔案用管線送進 ClickHouse 容器內的 `clickhouse local` 讀取。threat、AD、NAS 的小檔都正常;**traffic 檔 294 MiB 時,`clickhouse local` 與伺服器共用容器的 2 GiB 上限**,把伺服器 RSS 推到 1.63 GiB(伺服器自己的上限 1.50 GiB)。
   - 影響:這 3 秒內 11 筆 `<Error>`:背景合併(merge)`MEMORY_LIMIT_EXCEEDED` 6 次,之後重試成功(`system.merges` 歸零,`part_log` 近 15 分鐘 `error` 0);`system.part_log` 一次 flush 失敗(只是系統日誌少 94 筆紀錄)。**沒有任何查詢或寫入失敗**:`query_log` 沒有例外,ingest、各接收端沒有 warn / error,ingest 心跳與寫入時間正常往前走。被核心 OOM 殺掉的是 `clickhouse local` 這支行程,所以容器 `State.OOMKilled` 變成 `true`,但伺服器沒有重啟(`StartedAt` 仍是 12-17 10:04、`RestartCount` 0、`healthy`)。
   - 舊系統:只影響 ClickHouse 容器自己的 cgroup;其他 46 個容器都在執行。
   - 之後不再用容器內 `clickhouse local` 讀大檔;traffic 的筆數改以 manifest(歸檔時已讀回核對列數)與雜湊比對代替。`OOMKilled=true` 這個旗標會留到容器下次重建,之後看到不要誤判成伺服器被殺。

## 4. 可能問題

### 4.1 findings 查詢時間(G2 正式區版)

- 重跑方式:從 `system.query_log` 取 12-18 08:05:05 由 API 發出的兩支最重查詢(NF-8 危險檔候選明細、NF-9 程式 / 套件檔彙總),把時間區間換成 `now() − 24h ~ now()`、`use_query_cache = 0`、`FORMAT Null`,依序跑 5 輪。

| 輪 | 1 | 2 | 3 | 4 | 5 |
| --- | ---: | ---: | ---: | ---: | ---: |
| NF-8 候選(ms) | 1,080 | 821 | 862 | 837 | 1,038 |
| NF-9 彙總(ms) | 856 | 935 | 945 | 746 | 819 |

- 每次讀 42.8 萬筆、約 76 MiB,記憶體 11–15 MiB。
- 整天的建立 log 是 **42.7 萬筆**,不是審查紀錄假設的 200 萬筆,因為檔案操作只收 Move / Delete / Rename / Create,而 12-17 上班時段以外很少。
- 風險:12-17 13:18 有一次同時多個請求(兩支查詢各 3–4 次並行),當時單支 3.1–5.9 秒,最慢 5.9 秒,離 8 秒逾時只剩約 2 秒。資料再多一倍或同時開頁的人變多時要再量;後端已有快取與逾時回退。

### 4.2 NAS 資料斷層(夜間)

- `nas_events` 12-17 20:13 之後有 10 段 6–10 分鐘沒有資料;`nas_file_ops` 19:22 之後有 31 段 6–60 分鐘(最長 12-18 04:25–05:25)。都在下班後或凌晨,`nas_events` 都沒有超過 NB-7 的 15 分鐘門檻。
- 白天(12-17 10:07–19:22、12-18 07:26 之後)沒有超過 5 分鐘的斷層。
- 推測是真的沒有活動,不是漏收:接收端 `received` 429,973 = 轉送 `sent` 429,973;ingest `inserted` = `read`,`parseErrors` / `rejected` / `trimmed` 都是 0。

### 4.3 `_dropped` = 22(tlsError)

- 現象:`netops:nas:status:_dropped` `tlsError 22`、`dropped 22`,最後一次 12-18 07:39:31。12-17 上架驗收時是 0。
- 接收端日誌:12-17 10:05 啟動以來有 10 次「連線逾時未產生任何完整訊息,主動關閉以釋放名額」(`idleTimeoutMs 300000`),以及 20 次「TLS 握手或加密連線失敗」(`ERR_TLS_HANDSHAKE_TIMEOUT` 為主,前兩次是 `ECONNRESET`)。
- 推測原因:夜間 NAS 超過 5 分鐘沒有 log 時,接收端主動關掉閒置連線;DSM 下一次要送時重新連線,TLS 握手有時逾時。佐證:§4.2 的夜間斷層結尾時間和 TLS 錯誤時間對得上(例如 `nas_events` 20:13–20:23 斷層,TLS 錯誤在 20:20:21;23:53–00:03 斷層,錯誤在 00:00:23、00:02:43)。
- 影響:連線層的計數,不是 log 筆數。DSM 握手失敗後會不會重送那一筆,**沒有驗證**;目前看不出少收(白天沒有斷層)。
- 另外,日誌沒有記錄對方 IP,無法排除是 NAS 以外的來源在連 51296。

### 4.4 Redis CPU 約 95%(既有)

- `INFO persistence`:`save 3600 1 300 100 60 10000`、`rdb_saves 1349`(上次啟動是 12-17 08:23,約每 65 秒一次)、每次 BGSAVE 約 6 秒、目前資料約 966 MiB。`used_cpu_user_children` 5,136 秒,是 fork 出的快照行程,`redis-server` 主行程本身只有約 1.6%。
- PA traffic 每秒大量寫入,一直都會觸發 `60 10000`;不是 NS-12 造成,但 NAS 也增加了寫入量。`rejected_connections 0`、`evicted_keys 0`,目前沒有功能影響。
- Redis 用量 966 MiB / 上限 2 GiB(`noeviction`),上架計畫記錄 858 MB,增加約 110 MB(NAS Stream 上限調高後在預期內)。

### 4.5 AD 4776 突增(與 NS-12 無關)

- 12-18 07:30–08:30 GSMC-DC1 有 133,041 筆 4776,其中 133,024 筆是「帳號不存在(0xC0000064)」,涉及 14 個帳號、7 台工作站。尖峰 07:52 一分鐘 14,342 筆。
- 4776 一天平常約 3.8 萬筆;12-14 也有一次 38.9 萬筆。
- ingest AD 寫入沒有落後(`lagMs:ad` 約 28 秒,`malformed` / `rejected` 0)。

## 5. ClickHouse 歸檔到 NAS

### 5.1 掛載與目錄

- `/mnt/nas-docker` = `//10.10.130.31/docker-folder`(CIFS 3.0,`uid=1000`、`file_mode=0640`),容量 150 GB、已用 88 GB、剩 63 GB。
- ingest 掛載:`/mnt/nas-docker/giga-netops/prod/{pa-archive,ad-archive,nas-archive}` → `/archive`、`/archive-ad`、`/archive-nas`;NAS 本機主要一份 `/srv/giga-netops/prod/nas-archive` → `/archive-nas-local`。三個 NAS 目錄都有標記檔 `.giga-netops-archive`。
- 設定(只列非機密鍵):`NETOPS_ARCHIVE_ENABLED=1`、`INGEST_ARCHIVE_KEEP_DAYS=0`、`NETOPS_NAS_ARCHIVE_ENABLED=1`、`INGEST_NAS_ARCHIVE_KEEP_DAYS=0`,和上架計畫 §5 一致(正式區不刪)。

### 5.2 12-17 的檔案(NAS 掛載點)

| 種類 | 檔案 | 大小 | 寫入時間 | manifest 筆數 | ClickHouse 12-17 筆數(查核時) | 一致 |
| --- | --- | ---: | --- | ---: | ---: | --- |
| PA traffic | `pa-archive/2026/pa_traffic_2026-12-17.parquet` | 308,387,998 → **325,462,849** | 02:34:56 → **09:16:26** | 12,225,448 → **12,943,368** | 12,943,368 | 02:35 版差 717,920;09:16 重新歸檔後**是**(§5.4) |
| PA threat | `pa_threat_2026-12-17.parquet` | 5,258,798 | 02:33:56 | 238,610 | 238,610 | 是(檔內讀回 238,610) |
| PA hourly_src | `pa_traffic_hourly_src_2026-12-17.parquet` | 429,087 → 440,463 | 02:35:26 → 09:26:49 | 28,704 → **29,527** | 29,527 | 重新歸檔後是(§5.4) |
| PA hourly_app | `pa_traffic_hourly_app_2026-12-17.parquet` | 81,882 → 83,056 | 02:35:21 → 09:26:44 | 5,331 → 5,412 | — | 跟著 traffic 重做 |
| PA heat_5m / 1h / 1d | `pa_heat_*_2026-12-17.parquet` | 126,054 / 31,352 / 23,224 | 02:35:06–16 | 280 / 24 / 1 | — | heat_5m 280(一天 288):10:03–10:14 斷線那幾格,跟著 traffic |
| AD | `ad-archive/2026/ad_events_2026-12-17.parquet` | 441,322 | 02:35:27 | 43,902 | 43,902 | 是(檔內讀回 43,902,時間 00:00:04–23:59:54) |
| NAS 事件 | `nas-archive/2026/nas_events_2026-12-17.parquet` | 36,162 | 02:35:27 | 1,362 | 1,362 | 是(檔內讀回 1,362,時間 10:08:00–23:53:54) |
| NAS 檔案操作 | (沒有檔案) | — | — | 0 | 411,560(全部) | 設計如此(§5.3) |

- 每個檔都有 `.sha256` 旁檔;NAS 上 9 個 12-17 檔案的實際 SHA-256 與旁檔、manifest 前 12 碼全部一致。NAS 事件的本機主要一份(`/srv/giga-netops/prod/nas-archive/2026/`)雜湊也相同。
- 大小和前幾天同量級:traffic 12-14 ~ 12-16 為 252 / 255 / 327 MB,12-17 308 MB;AD 12-15 / 12-16 約 0.44–0.46 MB;threat 4.3–4.8 MB → 5.3 MB。
- NAS 上各目錄:pa-archive 7.7 GB(764 個檔)、ad-archive 11 MB(208 個)、nas-archive 40 KB(2 個)。

### 5.3 NAS 歸檔的兩個「看起來少」但是預期內

1. **`nas_file_ops` 12-17 歸檔 0 筆、沒有檔案**:只歸檔 `sensitive = 1`(敏感共用資料夾)的明細(NQ4),正式區敏感資料夾清單是空的,所以 41 萬筆明細都不歸檔,ClickHouse 30 天後刪掉。這是 HANDOFF「要需求方決定」的第一項,不是故障。
2. **NAS 副本只有 12-17 一個檔**:本機主要一份有 90 個 `nas_events` 檔(09-19 ~ 12-16 是上線時補做的空檔,每個 556 bytes)。程式對 0 筆的日子不複製到 NAS(`skipped-empty`),所以 NAS 上只有 12-17。上線當天的 `late` 就是在補這些日子,12-17 13:23 補完。

### 5.4 PA traffic 歸檔少了 FTP 補回的筆數(要追)

- 時間順序:02:35 歸檔 traffic 12-17 → **08:26 FTP 補漏才寫入 717,920 筆**(07:08–08:30 重開機斷線、10:03–10:14 斷線)→ 02:35 的歸檔檔案比 ClickHouse 少這 717,920 筆(09:16 已重做,見下)。
- 程式設計:ingest 每小時核對一次最近 7 天的來源筆數,和 manifest 不一致就重新歸檔(衍生表 hourly / heat 跟著重做)。前兩天都是這樣:12-15 traffic 在 12-16 09:15、12-16 traffic 在 12-17 09:24 重新歸檔。
- 查核時(08:55)還沒重新歸檔;之後每 5 分鐘唯讀查 manifest(沒有手動觸發):
  - **09:16:28** traffic 重新歸檔:manifest `ok`、`error` 空白、rows **12,943,368**(= ClickHouse)、bytes 325,462,849。
  - **09:26** 衍生表跟著重做:hourly_src 29,527(= ClickHouse FINAL)、hourly_app 5,412。
  - NAS 上 `prod/pa-archive/2026/pa_traffic_2026-12-17.parquet` 已覆寫(09:16:26,325,462,849 bytes),實際 SHA-256 `87ddb6160356…` = `.sha256` 旁檔 = manifest;hourly_src / hourly_app 檔案的雜湊也和旁檔、manifest 一致。Redis `archiveState ok`。
- 結論:FTP 補漏(08:26)→ 每小時核對重新歸檔(09:16),中間約 50 分鐘 NAS 上的檔案少補回的筆數,和前兩天(09:15、09:24)同樣模式,**屬設計行為,不是故障**。這段期間若 ClickHouse 遺失,會缺補回的那部分,風險低;要縮短可考慮 FTP 補漏完成後直接觸發該日重新歸檔(§6 第 1 點)。

## 6. 建議處理項目

1. **§5.4**(可選,低優先):FTP 補漏完成後直接觸發該日 traffic 重新歸檔,縮短 NAS 冷歸檔落後 ClickHouse 的時間(目前靠每小時核對,約晚 1 小時)。
2. **§4.3 tlsError**:(a)接收端 TLS 失敗日誌加上對方 IP;(b)評估閒置逾時(5 分鐘)對 DSM 的影響,例如只對允許清單內的主機放寬,或確認 DSM 握手失敗會重送;(c)在 `dropped` 的定義裡區分「連線層錯誤」和「log 丟棄」,免得上架後的「丟棄 = 0」判讀混淆。
3. **§4.1**:第 2 週調門檻時,在多人同時開分析頁的情況下再量一次 findings(目前同時多個請求最慢 5.9 秒)。
4. **§4.4 Redis 快照頻率**:評估 PA 用的 Redis 是否需要 `save 60 10000`(資料主要在 ClickHouse,Stream 可由 FTP 補);改設定屬部署變更,要另一方審查。
5. **§4.5 AD 4776**:12-18 07:45 起 DC1 大量「帳號不存在」,和 12-14 那次可能是同一類,交網管看來源工作站。
6. **§5.3 第 1 點**:需求方決定 NAS 檔案操作明細要填敏感資料夾清單或改全部歸檔(HANDOFF 已列)。
7. **查核方法**:之後核對大型 Parquet 筆數不要在正式區 ClickHouse 容器內跑 `clickhouse local`;改看 manifest 與雜湊,或把檔案複製到開發機再讀。
