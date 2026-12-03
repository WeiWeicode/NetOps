# NetOps AD / AV 正式區上架清單(主機 3,10.10.130.122)

> 依據:需求方 2026-12-03「可以準備上到正式區」;測試區複驗 `docs/reviews/2026-12-03-av-reacceptance.md`(本清單撰寫時該檔還沒提交)。
> 比對範圍:`origin/main` .. `origin/develop`(`5a4cca9`)。
> **AI 不執行本清單的主機指令**(機密、root、防火牆;`AGENT.md` §6、§7.5)。合併 `main`、主機 3 寫機密、DC 裝 Agent、Gateway 發布路由由需求方或主串安排。
> **主機 3 現況沒有實機查證**(撰寫時唯讀 SSH 未獲授權):下表第 1 步要先做。
> 相關手冊:`deploy/RUNBOOK-prod.md`、`deploy/RUNBOOK-ad.md`。

## 0. 上架前先知道

1. **`netops-pa` 會重建,PA-560 的 Syslog 會斷。** `pa-collector/README.md` 在 `develop` 有改,`deploy/ci-netops-pa.sh` 只要 `pa-collector/` 有任何變更就判定重建。**要請網通在場**,部署後對 `netops-syslog` 再 Commit(PA-560 不會自動重連)。正式區明文接收,中斷期間的 Syslog 不會進即時監控與 ClickHouse(可由 FTP 對帳補漏)。
2. **`ad_agent_tokens` 要在合併 `main` 之前建好**:Compose 載入時就要有這個檔,`deploy-prod` 也會檢查。
3. **正式區預期不需要跑 `ad-fix-006`**:005 / 006 是第一次一起套用,`ad_events` 是空的,舊解析器沒有寫過資料(`apply` 遇到空表也會拒絕)。需求方原定「006 套用後、ingest 停止時跑 `ad-fix-006`」只適用於**表裡已有舊解析器寫入的資料**;第 10 步先用唯讀 `check` 確認;部署後新寫入的事件由新解析器處理(帳號本來就空白的 4776 仍會被 `check` 算進「要補」),不需要 `apply`。只有部署前表裡已有資料才照 `RUNBOOK-ad.md` §5.1 執行。
4. **GSMC-DC1 的 Agent 目前送測試區**(複驗畫面看得到它的事件)。改送正式區後,測試區不再收到這台 DC 的即時事件;一支 Agent 只能送一個接收端。
5. AD 分析儀表板與熱力圖**只讀 ClickHouse**,需要 `NETOPS_PA_PIPELINE=1`。裝 Agent 前,每天 08:10 的對帳補漏會把 FTP 的 AD log 寫進 `ad_events`(資料晚約 1 天)。
6. IP 對照表檔案匯入的**預設行為由「整份取代」改為「合併」**,上架後要告訴網管。

## 1. 這次帶上正式區的功能

| 系列 | 內容 |
| --- | --- |
| AD-1 ~ AD-3、AD-6 | DC Agent(`ad-agent/`)、`netops-ad-receiver`、`ad_events` 寫入與冷歸檔、DC Agent 狀態、AD 查詢可切 ClickHouse、FTP 對帳補漏、擴充事件範圍(高量開關預設關) |
| AV-0 | IP 對照表加工號、部門代號、來源、最後回報時間;匯入改合併;範本 8 欄 |
| AV-1 | SmartIT / NaNa 每天 07:00 唯讀比對,產生待確認清單,網管確認才寫入 |
| AV-2、AV-4 | AD 分析儀表板(C1–C11)、AD 熱力圖、時段明細(熱 / 冷)、下鑽到 Log 明細 |
| AV-3 | AD AI:本期摘要、帳號解析、時段解讀、每日摘要 |
| 驗收修正 | !212、!215–!217(無帳號 4776 另列、`privileged` / `excludeNoAccount` / `reason` 篩選、時段配對統計等) |

## 2. 資料庫、容器、設定

### 2.1 ClickHouse migration

| 檔案 | 內容 | 套用 |
| --- | --- | --- |
| `deploy/clickhouse/migrations/005-ad1-ad-events.sql` | `ad_events`(正式區 90 天)、`ad_heat_5m`(1 年)/ `1h` / `1d`(5 年) | `deploy-prod` 的 `apply-schema.sh prod` 依檔名順序執行 |
| `deploy/clickhouse/migrations/006-av-ad-noaccount-4776.sql` | 物化檢視 `ad_heat_*_mv2`(帳號空白的 4776 不算登入失敗) | 同上,排在 005 之後 |
| `deploy/clickhouse/ad-fix-006.sh` / `.sql` | 一次性資料修正 | 見 §0 第 3 點、§4 第 10 步 |

只有 ClickHouse;`backend/` 沒有關聯式資料庫 migration。IP 對照表是 JSON 檔,不需要 migration。

### 2.2 容器

| 容器 | 變化 |
| --- | --- |
| `netops-ad-receiver` | **新增**(`netops-api` 同映像;`127.0.0.1:51295`;網路 `ad-ingress`)。只在 `NETOPS_AD_RECEIVER=1` 時啟動 |
| `netops-api` | 重建;新增 `NETOPS_AD_SOURCE`、`NETOPS_TTL_AD_DAYS`、`SMARTIT_*`、`NANA_DB_NAME`,掛 secret `smartit_db_password` |
| `netops-ingest` | 重建;寫 `ad_events`、AD 冷歸檔(`/archive-ad`)、`FTP_AD_DIR` 補漏 |
| `netops-clickhouse` | 重建;多掛唯讀 `ad-archive` |
| `netops-pa` | **重建**(§0 第 1 點) |

### 2.3 `netops.env`(對照 `deploy/netops-prod.env.example`)

| 變數 | 正式區值 | 誰寫 |
| --- | --- | --- |
| `NETOPS_AD_RECEIVER` | 先 `0`,第 13 步改 `1` | `host3-set-ad-secrets.sh add` 補 `0`;需求方改 `1` |
| `NETOPS_AD_SOURCE` | 先不設(= `ftp`),第 15 步改 `clickhouse` | 需求方 |
| `SMARTIT_DB_HOST`、`SMARTIT_DB_PORT`、`SMARTIT_DB_USER`、`SMARTIT_DB_NAME`、`NANA_DB_NAME` | `10.10.130.190`、`1433`、`netops_reader`、`SmartIT`、`NaNa` | `host2-set-smartit-secrets.sh` 自動補缺少的行 |
| 選填(預設即可) | `NETOPS_AD_ARCHIVE_HOST_DIR`、`NETOPS_TTL_AD_DAYS`(90)、`NETOPS_AD_RECEIVER_MEM_LIMIT`(192m)、`SMARTIT_SYNC_HOUR`(7)、`SMARTIT_DB_ENCRYPT`(1)、`SMARTIT_DB_TRUST_SERVER_CERT`(1)、`SMARTIT_DB_CONNECT_TIMEOUT_MS`、`SMARTIT_DB_REQUEST_TIMEOUT_MS` | — |

- 正式區**不可**設 `SMARTIT_DB_PASSWORD`(明文)或 `SMARTIT_DB_ENCRYPT=0`,`deploy-prod` 會失敗。
- AD 每日摘要沿用 `NETOPS_AI_DAILY_SUMMARY`(正式區 2026-11-20 起為 1),部署後自動產生,不需新設定。
- 只改上述變數不會重建 `netops-pa`(判斷只看 `netops-pa` 的 Compose 設定與 `PA_*`)。

### 2.4 機密檔(只列路徑)

| 檔案 | 產生方式 |
| --- | --- |
| `/srv/giganexus/netops-secrets/ad_agent_tokens` | `host3-set-ad-secrets.sh add`(uid 1000、400) |
| `/srv/giganexus/netops-ad-dc-tokens/<COMPUTER>.token` | 同上(root、400);DC 裝好後 `forget` |
| `/srv/giganexus/netops-secrets/smartit_db_password` | `host2-set-smartit-secrets.sh`(uid 1000、400;空檔 = 功能關閉) |

**SmartIT 腳本不需要另做 host3 版本**:`deploy/host2-set-smartit-secrets.sh` 檔頭、`netops-prod.env.example`、`docker-compose.yml` 都註明主機 2、3 共用(路徑相同:`/srv/giganexus/netops-secrets`、`/srv/giganexus/deploy/netops.env`)。在主機 3 的差異只有操作面:

- 腳本從 `develop` 複製到主機 3,放到只有 root 能改的目錄再 `sudo sh`(同 `RUNBOOK-prod.md` §2)。
- 前提改為已執行 `host3-set-secrets.sh`(已完成,第一段上架)。
- 腳本結尾印的手動 `docker compose` 指令只適用測試區,正式區一律走 `deploy-prod`。
- **主機 3 → `10.10.130.190:1433` 要先測**(第 6 步);通不過請網管開,並確認 SQL Server 是否限制 `netops_reader` 的來源主機。

## 3. Gateway 路由、權限、選單

### 3.1 `deploy/gateway-rbac.yaml` 差異(`rbac-prod` 套用)

| 節點 | 類型 | includes | 角色 |
| --- | --- | --- | --- |
| `netops.ad-insight.read`(AD 分析儀表板) | menu,`netops.group.ad`,sort 5 | `netops.ad.read`、`netops.ad-log.read` | 只加 `netops-admin` |
| `netops.ad-insight.ai`(AI 摘要 / 解析帳號 / 解讀時段) | button | `netops.ai.use`、`netops.ad.read`、`netops.ad-log.read`、`netops.kb.read` | 只加 `netops-admin` |

沒有新的 API 權限代碼。「只給網管」只在選單 / 按鈕層,`netops-viewer` 仍可直接呼叫 AD 圖表與 AD AI API(需求方 2026-12-02 接受)。

### 3.2 GigaItApp「服務與路由」要發佈的草稿(對外 `/api/netops/…`)

| 路由 | 權限 |
| --- | --- |
| `GET /ad/insight`、`GET /ad/heatmap` | `netops.ad.read` |
| `GET /ad/slice`、`GET` / `DELETE /ad/slices/{id}` | `netops.ad-log.read` |
| `GET /ad/agents` | `netops.ad.read` |
| `GET` / `POST /ad/reconciliations`、`POST /ad/backfills`、`GET /ad/backfills/{id}` | `netops.ftp.read` / `.write` |
| `GET /ip-name-smartit-status`、`GET /ip-name-smartit-pending` | `netops.ip-name.read` |
| `POST /ip-name-smartit-comparisons`、`POST /ip-name-smartit-pending/{id}/confirm`、`DELETE /ip-name-smartit-pending/{id}` | `netops.ip-name.write` |
| `GET /ai/ad-daily-summary` | `netops.ai.use` |

既有路由的草稿若顯示有變更(`/ad/events`、`/ad/events/export`、`/ai/explanations`、`/ip-names*`、`/ip-name-imports*`),一併發佈。`netops-ad-receiver`(:51295)**不是** Gateway 上游,不用登記路由。

## 4. 上架步驟

依序做;任一步結果和「預期」不同就停下回報,不要自行改主機。

| # | 誰做 | 指令 / 動作 | 預期輸出 | 失敗時停下 |
| --- | --- | --- | --- | --- |
| 1 | 需求方(主機 3 WSL,唯讀) | §4.1 的查證指令 | 見 §4.1 | 任一項不符 |
| 2 | 需求方 | 和網通約部署時段(Syslog 要再 Commit);決定 GSMC-DC1 是否改送正式區(§0 第 4 點);確認 Agent 實測紀錄(§6 未確認) | 時段、決定都有了 | 網通不能配合就改期 |
| 3 | 需求方(開發機 → 主機 3) | §4.2 複製腳本 | `sha256sum` 和開發機相同 | 雜湊不同 |
| 4 | 需求方(主機 3 WSL) | `cd /root/netops-deploy`;`sudo sh host3-set-ad-secrets.sh add GSMC-DC1 gsmc.com.tw`;`sudo sh host3-set-ad-secrets.sh list` | `netops.env 新增 NETOPS_AD_RECEIVER=0`、`已新增 GSMC-DC1`;list 一行 `GSMC-DC1 gsmc.com.tw` | 出現「不是正式區設定」「要屬於 root」 |
| 5 | 需求方(主機 3 WSL) | `sudo GW_ENV=prod sh /root/netops-deploy/host2-setup-pa-archive.sh ad`(**一定要帶 `GW_ENV=prod`**,且用 `develop` 版腳本;舊版不認 `ad`) | `uid 1000 可寫入 …/giga-netops/prod/ad-archive`、`群組 1000 可讀取目錄` | `WARN 目錄群組或權限…`、路徑出現 `test` 或 `pa-archive` |
| 6 | 需求方(主機 3 WSL) | `timeout 5 bash -c '</dev/tcp/10.10.130.190/1433' && echo OK`;通了再 `sudo sh /root/netops-deploy/host2-set-smartit-secrets.sh`(隱藏輸入密碼) | `OK`;`已寫入 smartit_db_password`、`netops.env 新增 SMARTIT_…` | 沒有 `OK`:請網管開。拿不到密碼可直接 Enter(功能關閉,其他照常上架) |
| 7 | 需求方(主機 3 系統管理員 PowerShell) | §4.3 防火牆與 portproxy;做完測舊系統 port | `portproxy show` 有 `10.10.130.122:51295`;舊系統 port 全通 | 已有規則放行 51295、舊系統任一 port 不通 |
| 8 | 需求方(主機 3 WSL) | 記下回復基準:`docker ps` 的映像標籤;`sudo cp -p /srv/giganexus/deploy/netops.env{,.bak-av}`;IP 對照表匯出一份(畫面下載 xlsx) | 有標籤、備份檔、匯出檔 | — |
| 9 | 需求方 | GitLab MR `develop` → `main` 並合併 | `main` pipeline 的 `check:*`、`build-prod` 成功 | 任一 job 失敗;合併衝突照工作區 `AGENT.md` §9.3 |
| 10 | Maintainer;需求方(主機 3) | 手動 `deploy-prod`;完成後 `sudo sh /root/netops-deploy/ad-fix-006.sh giganexus-netops-prod-netops-clickhouse-1 check` | 日誌:`WARN netops-pa 已重建`(預期)、`OK   netops-clickhouse`(表格有 `ad_events` TTL 90 天)、`OK   netops-ingest`、`INFO NETOPS_AD_RECEIVER=0`;check:`新(mv2)3 / 3,舊(mv)0`、原始表 0 筆(或只有部署後寫入的) | job 失敗;部署前就有的舊資料 → 照 `RUNBOOK-ad.md` §5.1 判斷是否 `apply`(`sh …apply-schema.sh` 的環境參數用 `prod`) |
| 11 | 網通;需求方 | 網通對 `netops-syslog` 再 Commit;主機 3 查 `sudo docker exec giganexus-netops-prod-netops-redis-1 redis-cli hgetall netops:pa:heartbeat`(隔 1 分鐘兩次) | `syslogOkAt`、`received` 持續更新,`dropped` / `rejected` / `malformed` 為 0;即時監控有 TRAFFIC | 5 分鐘內沒有恢復 |
| 12 | Maintainer;需求方 | 手動 `rbac-prod` → GigaItApp(正式區 `/it/`)發佈 §3.2 草稿 → **再跑一次 `rbac-prod`** → 確認 `netops-admin` 成員 | 選單出現「AD 分析儀表板」(網管);`netops-viewer` 看不到 | 403、`PERMISSION_DENIED`(超級管理員缺權限,見 §6) |
| 13 | 需求方 | `netops.env` 改 `NETOPS_AD_RECEIVER=1`(只留一行)→ Maintainer 重跑 `deploy-prod` | `OK   netops-pa 沒有變更,沿用原容器`、`OK   netops-ad-receiver`;`curl -s http://10.10.130.122:51295/healthz` 回 `status: ok` | `netops-pa` 又被重建(請網通再 Commit 並回報原因) |
| 14 | 需求方(GSMC-DC1,系統管理員 PowerShell) | §4.4 DC Agent | 日誌 `心跳成功`;畫面 DC Agent 狀態「正常」 | 401 / 403、SHA-256 不符、`Test-NetConnection` 為 False |
| 15 | 需求方;Maintainer | `ad_events` 有今天的資料後,`netops.env` 加 `NETOPS_AD_SOURCE=clickhouse` → 重跑 `deploy-prod` | `GET /api/netops/ad/days` 的 `source` 為 `clickhouse`;`netops-pa` 沿用 | AD 總覽空白或 503(刪掉該行重跑) |
| 16 | 需求方(畫面) | IP 對照表「立即比對」→ 看狀態與待確認清單 → 確認要寫入的列 | `lastError` 為空;待確認有新增 / 覆蓋 / 警告;確認後來源顯示 SmartIT | `NETOPS_SMARTIT_UNAVAILABLE` / `FAILED`;覆蓋清單和預期不符就先不確認 |
| 17 | 需求方(畫面) | AD 分析儀表板、熱力圖、時段明細、下鑽、AI 三種按鈕 | 卡片筆數和下鑽一致;AI 有回答 | 4xx / 5xx(記 `requestId`) |
| 18 | 需求方(隔天) | 08:10 對帳卡片、02:30 後 NAS `ad-archive/<年>/`、07:00 SmartIT 比對、AD 每日摘要 | 對帳無缺口或已自動補漏;有 `ad_events_<日期>.parquet` 與 `.sha256`(要 `NETOPS_ARCHIVE_ENABLED=1`);摘要「已產生」 | 心跳 `adArchiveState` 非 ok |

需求方親自做或決定:1–8、9、11(與網通)、12(發佈路由)、13–18;Maintainer 的 job 觸發在第 10、12、13、15 步。

### 4.1 上架前唯讀查證(第 1 步)

```bash
sudo docker ps --format '{{.Names}} {{.Image}} {{.Status}}' | grep netops
grep -E '^(GW_ENV|NETOPS_|SMARTIT_|NANA_|PA_)' /srv/giganexus/deploy/netops.env     # 不含密碼;結果不要貼到外部
ls -l /srv/giganexus/netops-secrets                                                # 只看檔名與權限
findmnt -n -o SOURCE,TARGET /mnt/nas-docker && df -h /mnt/nas-docker
ls /mnt/nas-docker/giga-netops/prod
df -h /srv
sudo docker exec giganexus-netops-prod-netops-clickhouse-1 clickhouse-client --query "SHOW TABLES FROM netops LIKE 'ad%'"
sudo ss -ltn | grep ':51295' || echo "51295 沒有被占用"
```

預期:`netops-api`、`ingest`、`clickhouse`、`redis`、`pa`、`kb-backup` healthy;`NETOPS_PA_PIPELINE=1`;`/mnt/nas-docker` 的來源是 `//10.10.130.31/docker-folder`(掛載帳號 `docker-backup`);沒有 `ad` 開頭的表;51295 沒有被占用。

### 4.2 複製腳本(第 3 步,開發機在 `develop` 最新版)

```powershell
ssh host3 "New-Item -ItemType Directory -Force C:/Users/user/netops-deploy"
```

```powershell
scp deploy/host3-set-ad-secrets.sh deploy/host2-set-ad-secrets.sh deploy/host2-setup-pa-archive.sh deploy/host2-set-smartit-secrets.sh deploy/clickhouse/ad-fix-006.sh deploy/clickhouse/ad-fix-006.sql host3:C:/Users/user/netops-deploy/
```

主機 3 WSL(`host3-set-ad-secrets.sh` 要求兩支 AD 腳本屬於 root、群組與其他人不可寫):

```bash
sudo install -d -m 700 -o root /root/netops-deploy
sudo install -m 644 -o root -g root /mnt/c/Users/user/netops-deploy/*.sh /mnt/c/Users/user/netops-deploy/*.sql /root/netops-deploy/
sudo sh -c 'sha256sum /root/netops-deploy/*'
```

全部做完後刪除 `C:\Users\user\netops-deploy\` 與 `/root/netops-deploy/`。

### 4.3 防火牆與 portproxy(第 7 步;詳見 `RUNBOOK-ad.md` §3 第 4 步)

主機 3 的舊系統不能受影響(工作區 `AGENT.md` §5):只**新增**一條規則,不改 `Docker-WSL2-AllServices-TCP`、`:9443` 與其他既有規則。先確認沒有規則已放行 51295(含 `Docker-WSL2-AllServices-TCP` 的 port 清單與範圍型規則):

```powershell
Get-NetFirewallPortFilter -Protocol TCP | Where-Object { $_.LocalPort -contains '51295' -or $_.LocalPort -eq 'Any' } | Get-NetFirewallRule | Where-Object { $_.Enabled -eq 'True' -and $_.Direction -eq 'Inbound' -and $_.Action -eq 'Allow' } | Select-Object DisplayName, Profile
```

```powershell
netsh interface portproxy add v4tov4 listenaddress=10.10.130.122 listenport=51295 connectaddress=127.0.0.1 connectport=51295
```

```powershell
New-NetFirewallRule -DisplayName "NetOps AD Agent 51295" -Direction Inbound -Protocol TCP -LocalPort 51295 -RemoteAddress 10.10.130.3 -Action Allow
```

NAS:`/mnt/nas-docker` 掛的是分享 `//10.10.130.31/docker-folder`,`docker-backup` 是掛載帳號;不改掛載。`PA-LOG-CLICKHOUSE-GUIDE.md` 記錄該分享容量有限,上架前看 `df -h`。

### 4.4 DC 安裝 / 改指向正式區(第 14 步)

步驟與判讀見 `deploy/RUNBOOK-ad.md` §7.0、§7.2;稽核原則前提見 §9。**不要在 DC 清除任何 Event Log。**

- 執行檔只用受保護 tag `netops-ad-v*` pipeline 的產物(目前版本 0.1.1;artifact 保留 30 天,過期要重跑)。
- Token 在主機 3 用 `sudo sh /root/netops-deploy/host3-set-ad-secrets.sh show GSMC-DC1` 顯示(和測試區是不同的 Token),裝完 `forget GSMC-DC1`、`clear`。
- 先在 DC 測 `Test-NetConnection 10.10.130.122 -Port 51295`(預期 `True`)。
- GSMC-DC1 已裝(送測試區)時,改指向要同時換設定與 Token:

```powershell
C:\Temp\netops-ad-agent\Install-NetOpsAdAgent.ps1 -SourceDir C:\Temp\netops-ad-agent -ExpectedSha256 <CI 顯示的雜湊> -ServerUrl http://10.10.130.122:51295 -Domain gsmc.com.tw -RewriteConfig -ReplaceToken
```

- 其他 DC:`host3-set-ad-secrets.sh add <COMPUTER> <DOMAIN>`、防火牆 `-RemoteAddress` 列出全部 DC IP、重跑 `deploy-prod`(`RUNBOOK-ad.md` §4)。

## 5. 回復方式

| 範圍 | 做法 | 注意 |
| --- | --- | --- |
| 只停 AD 接收 | `netops.env` `NETOPS_AD_RECEIVER=0` → 重跑 `deploy-prod`(會停止並移除容器) | DC 上 `Install-NetOpsAdAgent.ps1 -Pause`,或改回指向測試區 |
| AD 查詢改回 FTP | 刪掉 `NETOPS_AD_SOURCE` → 重跑 `deploy-prod` | 分析儀表板仍讀 ClickHouse |
| 關閉 SmartIT 比對 | 刪 `netops.env` 的 `SMARTIT_DB_HOST` → 重跑 `deploy-prod` | 已寫入對照表的資料不會還原,用第 8 步匯出檔「整份取代」匯回(新欄位處理要先在畫面預覽確認) |
| 選單 | GigaItApp 收回 `netops-admin` 的 AD 分析儀表板或停用路由 | — |
| 整個版本退回 | **先做第一列停掉接收容器**(舊版 compose 沒有這個服務,不會自動移除)→ 在上一版 `main` pipeline 重試 `deploy-prod`(`RUNBOOK-prod.md` §6)→ 前端 `rollback netops` | `netops-pa` 會再重建一次,網通要再 Commit;`ad_*` 表留著(TTL 自動刪除,不 `DROP`);舊版讀含新欄位的對照表**未驗證** |
| 防火牆 | `netsh interface portproxy delete v4tov4 listenaddress=10.10.130.122 listenport=51295`、`Remove-NetFirewallRule -DisplayName "NetOps AD Agent 51295"` | 做完測舊系統 port |

## 6. 未確認、待辦

**上架前要確認**

- 主機 3 現況(§4.1);主機 3 → `10.10.130.190:1433`;GSMC-DC1 → `10.10.130.122:51295`。
- AD Agent 實測(`RUNBOOK-ad.md` §7:清除記錄、記憶體、事件量):repo 內沒有看到 DC 實測紀錄。
- 超級管理員是否持有 `netops.ad-insight.read` / `.ai`:不持有時,指派 `netops-admin` 可能被防提權檢查擋下(2026-11-16 發生過)。
- 主機 3 磁碟:原本預留的 20 GB 是給 PA 的 ClickHouse,AD 事件 90 天的用量沒有估算實測。

**待辦(需另開 MR;本次 docs MR 不改)**

1. `giga-api-gateway-bff` 的超級管理員權限清單(`deploy/super-admin-grants.yaml`)補兩個新節點(敏感變更;是否需要先確認)。
2. `deploy/ci-netops-pa.sh`:只改 `pa-collector/` 的 `.md` 不應重建 `netops-pa`(敏感變更)。
3. `deploy/host2-set-ad-secrets.sh` 檔頭仍是手動 `docker compose` 指令(既有 Low)。
4. `backend/src/modules/ad-viz/routes.ts` 的 OpenAPI 說明寫測試區原始事件 3 天,實際 14 天。
5. 時段抽屜「事件 ID」4776 下鑽沒有排除無帳號(已知 L1)。
6. 工作區 `AGENT.md` §5 的 NAS 描述寫清楚「分享 `docker-folder`、帳號 `docker-backup`」(另一個 repo)。

**上正式區後有資料再驗**(需求方 2026-12-03):特權時間軸下鑽、冷資料抽屜、原因「未知」不下鑽、AI 429 / 409 / 503。
