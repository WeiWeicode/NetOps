# NetOps 群暉 NAS Syslog 接收(NS-6 / NS-12)主機設定與接通手冊

> 對象:需求方與 Claude 共同操作(主機 2 測試區 `10.10.130.124`、主機 3 正式區 `10.10.130.122`、群暉 NAS `RS4021xs+` `10.10.130.31` / `GSMC-NAS`)。**AI 不單獨操作 NAS 或執行含機密 / root / 防火牆的指令**(`AGENT.md` §6、§7.5)。
> 依據:`docs/NAS-SYSLOG-PLAN.md` §2、§3.3、§4.1、§8(NS-5、NS-6、NS-12)、§9、§11(R3、R5、R7);`docs/ARCHITECTURE.md` D53。
> 前提:Gateway 埠號 51296 已登記(Gateway !43)、NS-5 MR 已合併至 `develop`(主機 3 操作須已合併至 `main`)。

---

## 1. 元件與埠號

| 項目 | 內容 |
| --- | --- |
| 容器 | `netops-nas-receiver`(`netops-api` 同映像,`node dist/src/nas-receiver/main.js`);只寫 `netops-redis`,與 `netops-pa`、`netops-ad-receiver` 分開(改它不會重建它們) |
| 埠號 | **51296**(Gateway `BACKEND-GUIDE` §3.3 已登記,!43)。Compose 只發佈在 WSL 的 `127.0.0.1:51296`,Windows 以 `netsh portproxy` 轉入 |
| 傳輸 / 驗證 | **TCP + TLS**(強制,`GW_ENV=test` / `prod` 不允許明文;NQ2)。雙向 TLS 預設關閉(`NAS_TLS_REQUIRE_CLIENT_CERT=0`,DSM 7.3.2 不支援用戶端憑證,2026-12-15 確認)。接收端以 `NAS_ALLOWED_HOSTS` 白名單比對 Syslog `HOSTNAME` |
| 來源限制 | **只靠 Windows 防火牆規則列來源 IP**(portproxy 會遺失來源 IP,容器內不做來源 IP 白名單;§3.3) |
| 機密與憑證 | 主機 CA 目錄 `/srv/giganexus/netops-nas-ca/`(`root` 700、`ca.key` 400,絕不掛進容器);容器掛載目錄 `/srv/giganexus/netops-nas-tls/`(唯讀掛到 `/run/nas-tls`,含 `server.crt` 644、`server.key` uid 1000 400、`nas-ca.crt` 公開 CA 644) |
| Redis 鍵 | `netops:nas:log:events`(Stream,2 天)、`netops:nas:log:files`(Stream,2 小時)、`netops:nas:status:{host}`(Hash)、`netops:nas:hosts`(Set)、`netops:nas:status:_dropped`(固定鍵,非白名單主機不組鍵)、`netops:nas:status:_mirror`(固定鍵,正式區轉送統計) |

> **部署安全**:Compose 以目錄掛載 `/run/nas-tls` 且 `NETOPS_NAS_RECEIVER` 預設 `0`,在主機還沒建憑證之前,合併 MR 不會導致既有服務(`netops-api`、`netops-pa`、`netops-ad-receiver`)部署失敗。

---

## 2. 主機 2(測試區 `10.10.130.124`)準備與啟用(NS-6)

> **工作目錄**:主機 2 上找不到 runner 的 NetOps repo 目錄(2026-12-15),所以和主機 3 一樣,把 `host2-nas-pki.sh` 複製到 `/root/netops-deploy/`(`root` 700)執行;容器相關指令一律用容器名稱 `docker exec` / `docker logs` / `docker inspect`,不用 `docker compose`。

**複製腳本並核對雜湊**

1. 開發機 PowerShell,在 NetOps repo 根目錄(分支為最新 `origin/develop`)。主機 2 的 OpenSSH 預設 shell 是 PowerShell,所以 `ssh host2 "..."` 裡要寫 PowerShell 指令:
   ```powershell
   ssh host2 "New-Item -ItemType Directory -Force C:/Users/user/netops-deploy"
   ```
   ```powershell
   scp deploy/host2-nas-pki.sh host2:C:/Users/user/netops-deploy/
   ```
   ```powershell
   (Get-FileHash deploy/host2-nas-pki.sh -Algorithm SHA256).Hash.ToLower()
   ```
2. 主機 2 WSL(root):
   ```bash
   sudo install -d -m 700 -o root /root/netops-deploy
   sudo install -m 700 -o root /mnt/c/Users/user/netops-deploy/host2-nas-pki.sh /root/netops-deploy/
   sudo sha256sum /root/netops-deploy/host2-nas-pki.sh
   ```
   - **預期結果**:雜湊與開發機第 1 步相同。
   - **失敗時怎麼辦**:不同就不要執行,確認開發機分支與檔案(須為 LF 換行)後重新複製。

### 2.0 主機 2 記憶體吃緊時的 `wsl` 錯誤

主機 2 記憶體吃緊時,`wsl` 指令可能回 `Wsl/Service/0x8007274c`(連線逾時)。**重試即可,不要執行 `wsl --shutdown`**:那會停掉主機 2 上所有容器(Gateway、各服務與 NetOps)。

### 2.1 先檢查主機 2 WSL 與 Redis 記憶體(風險 R7 / M4)

在主機 2 WSL 執行:

```bash
free -h
docker stats --no-stream --format "table {{.Name}}\t{{.MemUsage}}\t{{.MemPerc}}"
docker exec giganexus-netops-test-netops-redis-1 redis-cli info memory | grep -E 'used_memory_human|maxmemory_human|mem_fragmentation_ratio'
```

- **預期結果**:WSL 記憶體與 swap 有足夠餘裕(至少留出 512 MB 以上給 `netops-nas-receiver` 192 MB 與 Redis Stream 緩衝),且共用 `netops-redis`(上限 2 GB、`noeviction`)目前使用量遠低於上限(NAS 兩條 Stream 預設預算上限 256 MiB)。
- **失敗時怎麼辦**:若記憶體已近滿載或 swap 使用率高,**停下來**先安排維護時段調整主機 2 `.wslconfig` 記憶體上限再繼續,不要強行開啟。

### 2.2 記錄部署前既有接收容器的啟動時間(驗收基準)

在主機 2 WSL 執行:

```bash
docker inspect -f 'netops-pa={{.State.StartedAt}}' giganexus-netops-test-netops-pa-1
docker inspect -f 'netops-ad-receiver={{.State.StartedAt}}' giganexus-netops-test-netops-ad-receiver-1
```

- **預期結果**:印出兩個容器的 UTC 啟動時間。**只有 `netops-pa` 的啟動時間用來核對**(§4.3):每次 `deploy-api-test`(包括重跑)都會重建 `netops-ad-receiver`,它的時間改變是正常的。
- **失敗時怎麼辦**:若其中一個容器目前未執行,確認是否原本就未啟動,並記在驗收紀錄。

### 2.3 建立測試區專用 CA 與伺服器憑證

在主機 2 WSL(使用上面複製並核對過的腳本):

```bash
sudo sh /root/netops-deploy/host2-nas-pki.sh init
sudo sh /root/netops-deploy/host2-nas-pki.sh server
sudo sh /root/netops-deploy/host2-nas-pki.sh status
```

- **預期結果**:
  - 產生 `/srv/giganexus/netops-nas-ca/ca.key`(`root` 400)與 `ca.crt`。
  - 產生 `/srv/giganexus/netops-nas-tls/server.crt`(SAN `IP:10.10.130.124`)、`server.key`(`1000:1000` 400)與公開 CA 檔 `/srv/giganexus/netops-nas-tls/nas-ca.crt`(644)。
  - `status` 印出 CA 與 `server.crt` 的到期日及 SHA-256 指紋(不顯示私鑰)。
- **失敗時怎麼辦**:
  - 若報 `netops.env 不是 test 設定`:確認 `/srv/giganexus/deploy/netops.env` 內有 `GW_ENV=test`。
  - 若報缺少 `openssl`:在 WSL 安裝 `openssl` 後重跑。
  - 若需重簽 `server.crt`,執行 `sudo sh /root/netops-deploy/host2-nas-pki.sh server --renew`。

將公開 CA 憑證 `/srv/giganexus/netops-nas-tls/nas-ca.crt`(只含公開憑證,不含私鑰)複製到操作 DSM 瀏覽器的電腦,供 §3 匯入 DSM Log Center。

### 2.4 設定主機 2 Windows 防火牆與 portproxy

在主機 2 **系統管理員 PowerShell** 執行:

1. **先檢查沒有其他規則已放行 51296**(只讀):列出啟用中的 Inbound Allow 規則裡,**沒綁 Windows 應用程式、也沒綁 Windows 服務**,且連接埠是 `Any`、`51296` 或範圍包含 51296 的規則。
   ```powershell
   Get-NetFirewallRule -Enabled True -Direction Inbound -Action Allow | ForEach-Object {
     $p = $_ | Get-NetFirewallPortFilter
     $hit = $p.Protocol -in 'TCP','6','Any' -and @($p.LocalPort | Where-Object { $_ -eq 'Any' -or $_ -eq '51296' -or ($_ -match '^(\d+)-(\d+)$' -and [int]$Matches[1] -le 51296 -and [int]$Matches[2] -ge 51296) }).Count -gt 0
     if (-not $hit) { return }
     $app = $_ | Get-NetFirewallApplicationFilter
     $svc = $_ | Get-NetFirewallServiceFilter
     if ((-not $app.Program -or $app.Program -eq 'Any') -and -not $app.Package -and (-not $svc.Service -or $svc.Service -eq 'Any')) {
       [pscustomobject]@{ DisplayName = $_.DisplayName; Profile = $_.Profile; LocalPort = $p.LocalPort -join ','; Remote = ($_ | Get-NetFirewallAddressFilter).RemoteAddress -join ',' }
     }
   } | Format-Table -AutoSize
   ```
   - **預期結果**:沒有輸出,或只有來源限定的預期規則(`NetOps NAS Syslog 51296`)。
   - **2026-12-15 主機 2 結果**:符合連接埠條件的 19 條規則都綁定特定程式,沒有衝突。
   - **失敗時怎麼辦**:若列出來源不限或非預期的規則,**停下來回報**,切勿直接繼續。

2. **建立 portproxy 與防火牆規則(只放行 NAS IP `10.10.130.31`)**:
   ```powershell
   netsh interface portproxy add v4tov4 listenaddress=10.10.130.124 listenport=51296 connectaddress=127.0.0.1 connectport=51296
   New-NetFirewallRule -DisplayName "NetOps NAS Syslog 51296" -Direction Inbound -Protocol TCP -LocalPort 51296 -RemoteAddress 10.10.130.31 -Action Allow
   netsh interface portproxy show v4tov4
   Get-NetFirewallRule -DisplayName "NetOps NAS Syslog 51296" | Get-NetFirewallAddressFilter | Select-Object RemoteAddress
   ```
   - **預期結果**:`portproxy` 清單顯示 `10.10.130.124:51296 -> 127.0.0.1:51296`;防火牆規則 `RemoteAddress` 只有 `10.10.130.31`。
   - **失敗時怎麼辦**:若 portproxy 失敗,確認 IP Helper (`iphlpsvc`) 服務為 Running 且以系統管理員權限執行。

### 2.5 更新 `/srv/giganexus/deploy/netops.env` 並部署啟動容器

在主機 2 WSL 編輯 `/srv/giganexus/deploy/netops.env`,確認無重複鍵並設定:

```env
NETOPS_NAS_RECEIVER=1
NAS_ALLOWED_HOSTS=GSMC-NAS
NETOPS_NAS_TLS_HOST_DIR=/srv/giganexus/netops-nas-tls
NAS_TLS_CERT_FILE=/run/nas-tls/server.crt
NAS_TLS_KEY_FILE=/run/nas-tls/server.key
```

然後在 GitLab 重跑最新 `develop` pipeline 的 **`deploy-api-test`**(不要在主機手動執行不帶 `IMAGE_TAG` 的 `docker compose up`,避免映像落回 `:dev`)。

- **預期結果**:CI 日誌顯示:
  - `OK   netops-pa 沒有變更,沿用原容器`
  - `OK   netops-ad-receiver`
  - `OK   netops-nas-receiver`
  - 每次 `deploy-api-test`(包括重跑)都會重建 `netops-ad-receiver`,不代表異常。
- **失敗時怎麼辦**:
  - 若 `netops-nas-receiver` 不健康:看 `docker logs --tail 30 giganexus-netops-test-netops-nas-receiver-1` 確認是憑證權限(`server.key` 須為 `1000:1000` 400)、缺少 `NAS_ALLOWED_HOSTS` 或 Redis 連線問題;修正後重跑 `deploy-api-test`。
  - 若報 `NETOPS_NAS_TLS_HOST_DIR 指到 NAS CA 目錄或含 ca.key`:檢查 `netops.env` 路徑,絕不可指向 `/srv/giganexus/netops-nas-ca`。

---

## 3. 群暉 DSM 7.3.2 設定「傳送日誌」(Log Sending)

> 由需求方與 Claude 一起操作。實際選項見規劃書 §2.1(2026-12-15 確認);**畫面與手冊不同時照實記錄並截圖**,不要猜測。

1. 以管理員登入 `RS4021xs+` DSM(`https://10.10.130.31:5001`),開啟 **日誌中心(Log Center) › 傳送日誌(Log Sending)**。
2. 勾選 **將日誌傳送至 Syslog 伺服器(Send logs to a syslog server)**,填入:
   - **伺服器(Server)**:`10.10.130.124`(測試區先行驗證;正式區上架後於 §6 改指 `10.10.130.122`)
   - **連接埠(Port)**:`51296`
   - **傳輸協定(Transfer protocol)**:選 **TCP**(要選 TCP 才能勾 TLS)
   - **日誌格式(Log format)**:選 **IETF(RFC 5424)**
   - **啟用安全連線(Enable secure connection (TLS/SSL))**:**勾選**
   - **匯入憑證(Import certificate)**:在「信任的憑證」欄位匯入 §2.3 匯出的 `nas-ca.crt`(沒有用戶端憑證欄位,不支援雙向 TLS)
3. 切換到 **日誌篩選器(Log Filters)** 分頁:11 類(System、Connection、File Station log、SMB、FTP、WebDAV、AFP、TFTP、Backup、Network Backup、Hyper Backup)全勾,嚴重度選 **Info 以上**。
4. **先按套用(Apply),再按傳送測試日誌(Send test log)**。
   - 注意:Apply 前按「Send test log」只會建立 TCP 連線、不送任何資料,接收端會記 TLS 錯誤(握手逾時)。
   - **預期結果**:DSM 顯示傳送成功或無錯誤提示,且 §4.1 立即看到計數增加。
   - **失敗時怎麼辦**:
     - 若 DSM 報連線逾時:檢查 §2.4 防火牆與 portproxy,以及 NAS 到 `10.10.130.124:51296` 網路是否暢通。
     - 若 DSM 報憑證錯誤:核對匯入的是測試區 `nas-ca.crt`(SAN 須含 `IP:10.10.130.124`),檢查 `docker logs --tail 20 giganexus-netops-test-netops-nas-receiver-1` 是否有 `tlsError` 計數增加。

---

## 4. 測試區驗證(NS-6 完成標準)

> **工作目錄**:本節 WSL 指令用容器名稱,任何目錄皆可執行。

### 4.1 驗證容器狀態、Redis 計數、記憶體與丟棄數

在主機 2 WSL 執行:

```bash
R="docker exec giganexus-netops-test-netops-redis-1 redis-cli"
docker ps --filter name=giganexus-netops-test-netops-nas-receiver-1
docker logs --tail 30 giganexus-netops-test-netops-nas-receiver-1
$R smembers netops:nas:hosts
$R hgetall netops:nas:status:GSMC-NAS
$R hgetall netops:nas:status:_dropped
$R xlen netops:nas:log:events
$R xlen netops:nas:log:files
$R memory usage netops:nas:log:events
$R memory usage netops:nas:log:files
$R info memory | grep -E 'used_memory_human|maxmemory_human'
```

- **預期結果**:
  - `netops-nas-receiver` 為 `healthy`,啟動日誌印出 `tlsEnabled: true`、`allowedHosts: ["GSMC-NAS"]`,且**日誌不含任何 Syslog 原文內容**,也沒有持續出現 `redis:overload`、`rate:limit` 或 `Redis 寫入失敗` 警告。
  - `netops:nas:hosts` 包含 `GSMC-NAS`。
  - `netops:nas:status:GSMC-NAS` 有 `lastReceivedAt`、`received > 0`,且 `dropped` 不存在或為 `0`。
  - `netops:nas:status:_dropped` 沒有 `unallowedHost`、`malformed`、`tlsError`(均為空或 `0`)。
  - `memory usage` 與 `used_memory_human` 在預期範圍內(遠低於 2 GB)。
- **失敗時怎麼辦**:
  - 若 `_dropped` 的 `unallowedHost > 0`:代表 DSM 送出的 Syslog `HOSTNAME` 與 `GSMC-NAS` 不完全相同(例如含網域 `GSMC-NAS.gsmc.com.tw` 或小寫);先確認 DSM 實際送出的主機名,再調整 `NAS_ALLOWED_HOSTS` 並重跑 `deploy-api-test`。
  - 若 `received` 為 `0` 且無任何錯誤:在主機 2 WSL 測 `openssl s_client -connect 127.0.0.1:51296 -CAfile /srv/giganexus/netops-nas-tls/nas-ca.crt` 確認本機 TLS 監聽正常,再排查主機防火牆與 DSM。

### 4.2 驗證非 NAS 電腦連不到 51296

從任一台**不是 NAS(`10.10.130.31`)**的內網電腦(例如開發機 PowerShell)執行:

```powershell
Test-NetConnection 10.10.130.124 -Port 51296
```

- **預期結果**:`TcpTestSucceeded : False`(被主機 2 Windows 防火牆擋掉)。
- **失敗時怎麼辦**:若為 `True`,代表有其他防火牆規則放行了 51296,立即回 §2.4 第 1 步查明並收緊規則。

### 4.3 驗證 `netops-pa` 未被重建或重啟

在主機 2 WSL 執行,並與 §2.2 記下的時間比對:

```bash
docker inspect -f 'netops-pa={{.State.StartedAt}}' giganexus-netops-test-netops-pa-1
```

- **預期結果**:`netops-pa` 的 `StartedAt` **與部署前完全相同**,PA Syslog 未中斷。`netops-ad-receiver` 不用啟動時間核對:每次 `deploy-api-test`(包括重跑)都會重建它。
- **失敗時怎麼辦**:若 `netops-pa` 被意外重啟,通知網通對 PA-560 `netops-syslog` 重新 Commit,並檢查 CI 日誌確認為何觸發重建。

---

## 5. 觸發四大類測試事件與擷取遮罩樣本(供 NS-2)

> **嚴格原則**:
> 1. **只使用測試帳號與測試共用資料夾**,不可動到正式共用資料夾、正式快照或上班時段重啟 SMB。
> 2. 原始 Syslog 含真實帳號、IP、路徑,**不可進 Git 版控**,擷取後一律存放在 repo 外部目錄(例如 `/srv/giganexus/tmp/nas-samples/`),並依遮罩規則處理完才交給 NS-2。

### 5.1 觸發四大類測試事件清單

| 類別 | 測試動作(只用測試帳號與測試共用資料夾) |
| --- | --- |
| 1. 身分驗證與連線 | 以測試帳號登入 DSM(成功與故意輸錯密碼失敗各 1 次);以測試帳號經 SMB 存取測試共用資料夾(成功與失敗各 1 次);若有開 SSH 則測 1 次失敗登入 |
| 2. 檔案傳輸與操作 | 在測試共用資料夾內對假檔案執行 `Rename` 與 `Delete`(目前 SMB 傳輸日誌已開啟這兩項;Write / Create / Move 等離峰加開後再補) |
| 3. 權限與組態異動 | 建立一個測試用本機帳號後修改其描述再刪除(或對測試共用資料夾調整一次設定後還原) |
| 4. 備份與系統狀態 | 檢視既有系統 / 套件更新事件,或對測試共用資料夾手動建立並刪除 1 筆測試快照(若已設定測試排程) |

### 5.2 從 Redis 擷取原始樣本到 repo 外部

在開始執行 §5.1 測試動作**之前**,先在主機 2 WSL 記下起點時間(毫秒)作為 `XRANGE` 起點,確保四類測試事件都能完整撈出(不漏掉):

```bash
START_MS="$(date +%s000)"
echo "START_MS=$START_MS"
```

執行完 §5.1 四大類測試事件後,於**主機 2 WSL** 執行(輸出到 `/srv/giganexus/tmp/nas-samples/`,**不在 repo 內**):

```bash
sudo install -d -m 700 /srv/giganexus/tmp/nas-samples
R="docker exec giganexus-netops-test-netops-redis-1 redis-cli"
$R xrange netops:nas:log:events "${START_MS}-0" + COUNT 500 | sudo tee /srv/giganexus/tmp/nas-samples/raw-events.txt >/dev/null
$R xrange netops:nas:log:files "${START_MS}-0" + COUNT 500 | sudo tee /srv/giganexus/tmp/nas-samples/raw-files.txt >/dev/null
```

### 5.3 遮罩規則(規劃書 §9 第 4 項)

交給 NS-2(撰寫 `docs/NAS-SYSLOG-PARSING.md` 與更新分流規則)前,每類保留 3–5 筆並人工完成遮罩:

- 真實帳號 → `user01`、`testadmin` 等代號(保留網域前綴格式如 `GSMCTW\user01`,確認格式不變)
- 真實 IP → 最後一段換成 `x`(例 `10.10.79.x`)
- 真實檔案路徑 → 只保留層級結構與假檔名(例 `/TEST_SHARE/dirA/file01.docx`),**不改動訊息前置欄位、分隔符號與欄位順序**
- 確認遮罩完成後,刪除未遮罩暫存檔:`sudo rm -f /srv/giganexus/tmp/nas-samples/raw-*.txt`。

---

## 6. 主機 3(正式區 `10.10.130.122`)上架與轉送測試區(NS-12)

> **工作目錄**:主機 3 PKI 腳本在 `/root/netops-deploy/`(或放 `host2-nas-pki.sh` / `host3-nas-pki.sh` 且為 `root:root` `755` 的目錄)執行;容器相關指令一律用容器名稱(`giganexus-netops-prod-…-1`),任何目錄皆可執行。
> 前提:NS-11 測試區驗收完成,且含 NS-5 的程式碼已合併至 `main`。
>
> **NS-12 兩個必做項目**:
> 1. **前置條件:主機 3 的 Windows 時間已校時**(NQ27,2026-12-16;做法與確認見 §6.0)。未完成不開始上架。
> 2. **`deploy-prod` 成功後,到 GigaItApp「Gateway 管理 › 發佈版本」發佈 netops 的草稿路由**。`netops-api` 新註冊的路由預設是草稿,**不發佈的話 `/api/netops/nas/*` 全部回 404 `ROUTE_NOT_FOUND`**(CI 成功也一樣)。發佈會一併發佈所有草稿,按之前先看清單;發佈後未登入打 `/api/netops/nas/status` 應回 401 而不是 404。
> 依據:D53(NQ3 ②,比照 D52) — DSM 7.3.2 只能送一個目的地,正式區上架後 DSM 改指主機 3(`10.10.130.122:51296`),由主機 3 `netops-nas-receiver` 寫入正式區 Redis 成功後,經背景 TLS 佇列轉送一份給主機 2 測試區(`10.10.130.124:51296`)。

### 6.0 確認主機 3 的 Windows 時間來源是 `gsmc-dc3`(上架前必做,風險 R12)

原因:2026-12-15 查明主機 2、主機 3 的 Windows 時間來源原本都是 `Free-running System Clock`(沒有同步任何來源),主機 2 慢約 32 秒、主機 3 慢約 35 秒;NAS 的 NTP 是 `gsmc-dc3`,時間是對的。主機 2 已校正(規劃書 §2.5)。時間不準會讓 NAS 事件與 AD / PA / VPN 的關聯錯位,也會讓 `receivedAt` 與 NAS 訊息時間對不起來。主機 3 上有舊系統,**要挑空檔,由需求方安排**。

1. 在主機 3 的 Windows(系統管理員 PowerShell 或 cmd)查目前來源與偏差:

   ```powershell
   w32tm /query /source
   w32tm /query /status
   w32tm /stripchart /computer:gsmc-dc3.gsmc.com.tw /samples:3 /dataonly
   ```

   預期:來源是 `gsmc-dc3.gsmc.com.tw`,與 DC 相差 < 1 秒。若來源是 `Free-running System Clock` 或偏差明顯,做第 2 步。
2. 校正(需求方同意後執行;主機 2 已用同樣步驟處理):

   ```powershell
   w32tm /config /manualpeerlist:"gsmc-dc3.gsmc.com.tw" /syncfromflags:manual /reliable:no /update
   Set-Service w32time -StartupType Automatic
   Restart-Service w32time
   w32tm /resync
   ```

3. 再查一次第 1 步的指令,確認來源是 `gsmc-dc3.gsmc.com.tw`、與 DC 相差 < 1 秒;`w32time` 服務狀態為 Running、啟動類型為自動。
4. 校正會讓主機時間一次往前跳數十秒,影響該主機上其他服務的時間序列(舊系統、日誌時間戳)。校正前確認上面沒有對時間敏感的工作,失敗或有疑慮時停下回報,不要硬改。

> 未完成本步驟前**不要**進 §6.1。

### 6.1 主機 3 建立正式區 CA、伺服器憑證與匯入測試區 CA

在主機 3 WSL 放 `host2-nas-pki.sh` 與 `host3-nas-pki.sh` 的目錄(例 `/root/netops-deploy/`,確認兩支腳本皆為 `root:root`、`644`):

```bash
sudo chown root:root host2-nas-pki.sh host3-nas-pki.sh
sudo chmod 644 host2-nas-pki.sh host3-nas-pki.sh
sudo sh host3-nas-pki.sh init
sudo sh host3-nas-pki.sh server
```

- 將主機 3 匯出的 `/srv/giganexus/netops-nas-tls/nas-ca.crt` 複製出來供 DSM 匯入。
- 將主機 2 測試區的公開 CA(`/srv/giganexus/netops-nas-tls/nas-ca.crt`)複製到主機 3 暫存路徑(例 `/tmp/host2-nas-ca.crt`),執行匯入供轉送驗證:
  ```bash
  sudo sh host3-nas-pki.sh import-mirror-ca /tmp/host2-nas-ca.crt
  rm -f /tmp/host2-nas-ca.crt
  sudo sh host3-nas-pki.sh status
  ```
- **預期結果**:`/srv/giganexus/netops-nas-tls/` 內有正式區 `server.crt`(SAN `IP:10.10.130.122`)、`server.key`(`1000:1000` 400)、`nas-ca.crt`、`mirror-test-ca.crt`(主機 2 CA)。

### 6.2 主機 3 Windows 防火牆與 portproxy

在主機 3 **系統管理員 PowerShell** 執行:

1. **先檢查沒有規則已放行 51296**(只讀;掃描指令同 §2.4),特別確認 `Docker-WSL2-AllServices-TCP`(來源不限)的 port 範圍**不含 51296**:
   ```powershell
   Get-NetFirewallRule -DisplayName "Docker-WSL2-AllServices-TCP" -ErrorAction SilentlyContinue | Get-NetFirewallPortFilter | Select-Object Protocol, LocalPort
   Get-NetFirewallRule -Enabled True -Direction Inbound -Action Allow | ForEach-Object {
     $p = $_ | Get-NetFirewallPortFilter
     $hit = $p.Protocol -in 'TCP','6','Any' -and @($p.LocalPort | Where-Object { $_ -eq 'Any' -or $_ -eq '51296' -or ($_ -match '^(\d+)-(\d+)$' -and [int]$Matches[1] -le 51296 -and [int]$Matches[2] -ge 51296) }).Count -gt 0
     if (-not $hit) { return }
     $app = $_ | Get-NetFirewallApplicationFilter
     $svc = $_ | Get-NetFirewallServiceFilter
     if ((-not $app.Program -or $app.Program -eq 'Any') -and -not $app.Package -and (-not $svc.Service -or $svc.Service -eq 'Any')) {
       [pscustomobject]@{ DisplayName = $_.DisplayName; Profile = $_.Profile; LocalPort = $p.LocalPort -join ','; Remote = ($_ | Get-NetFirewallAddressFilter).RemoteAddress -join ',' }
     }
   } | Format-Table -AutoSize
   ```
   - **預期結果**:掃描沒有輸出,或只有來源限定的預期規則(`NetOps NAS Syslog 51296`)。
   - **失敗時怎麼辦**:若列出來源不限或非預期的規則,**停下來回報**,勿繼續。
2. **建立 portproxy 與防火牆(只放行 NAS IP `10.10.130.31`)**:
   ```powershell
   netsh interface portproxy add v4tov4 listenaddress=10.10.130.122 listenport=51296 connectaddress=127.0.0.1 connectport=51296
   New-NetFirewallRule -DisplayName "NetOps NAS Syslog 51296" -Direction Inbound -Protocol TCP -LocalPort 51296 -RemoteAddress 10.10.130.31 -Action Allow
   netsh interface portproxy show v4tov4
   ```
3. **把 51296 寫進主機 3 開機腳本(必做)**:主機 3 開機時 `D:\wsl-startup.ps1` 會執行 `netsh interface portproxy reset` 再重建清單,**沒寫進腳本的 port 重開機後就斷**(2026-12-17 主機 3 重開機,PA / AD 的 51293–51295 因此斷了約 1 小時)。先備份腳本,再把 NetOps 那一行的 port 清單改成 `@(51293, 51294, 51295, 51296)`,其他行不動;不用為了測試重開機。
   - **預期結果**:`Select-String -Path D:\wsl-startup.ps1 -Pattern 51296` 看得到這一行。
   - **重開機後**:`netsh interface portproxy show v4tov4` 要有 51293–51296 四筆;PA Syslog(51294)斷過要請網通重新 Commit,PA 不會自己重連。

### 6.3 主機 2 防火牆加放行主機 3 IP(供轉送進入測試區)

在主機 2 **系統管理員 PowerShell** 執行:

```powershell
Set-NetFirewallRule -DisplayName "NetOps NAS Syslog 51296" -RemoteAddress 10.10.130.31,10.10.130.122
Get-NetFirewallRule -DisplayName "NetOps NAS Syslog 51296" | Get-NetFirewallAddressFilter | Select-Object RemoteAddress
```

- **預期結果**:主機 2 防火牆同時放行 `10.10.130.31`(NAS)與 `10.10.130.122`(正式區轉送)。
- **驗證連通**(在主機 3 WSL 測試連到主機 2 的 TLS 埠):
  ```bash
  openssl s_client -connect 10.10.130.124:51296 -CAfile /srv/giganexus/netops-nas-tls/mirror-test-ca.crt </dev/null 2>&1 | grep -E 'Verify return code|subject='
  ```
  - **預期結果**:`Verify return code: 0 (ok)`。若失敗,檢查主機 2 防火牆、portproxy 與 `mirror-test-ca.crt` 是否為主機 2 的 CA。

### 6.4 主機 3 設定 `netops.env` 並部署

在主機 3 WSL 編輯 `/srv/giganexus/deploy/netops.env`,加入(確認無重複鍵):

```env
NETOPS_NAS_RECEIVER=1
NAS_ALLOWED_HOSTS=GSMC-NAS
NETOPS_NAS_TLS_HOST_DIR=/srv/giganexus/netops-nas-tls
NAS_TLS_CERT_FILE=/run/nas-tls/server.crt
NAS_TLS_KEY_FILE=/run/nas-tls/server.key
NETOPS_NAS_MIRROR_ENABLED=1
NETOPS_NAS_MIRROR_HOST=10.10.130.124
NETOPS_NAS_MIRROR_PORT=51296
NETOPS_NAS_MIRROR_CA_FILE=/run/nas-tls/mirror-test-ca.crt
```

另加歸檔與 Stream 上限(2026-12-17 上架時加入,理由見 `docs/NAS-PROD-PLAN.md` §5):

```env
# 歸檔:同 PA / AD,本機一份 + NAS 副本,正式區不刪
NETOPS_NAS_ARCHIVE_ENABLED=1
NETOPS_NAS_ARCHIVE_KEEP_DAYS=0
# Stream 上限:預設 15,000 在建立 log 的流量下只夠約 9 分鐘
NAS_FILES_MAXLEN=60000
NAS_EVENTS_MAXLEN=10000
NAS_REDIS_BUDGET_BYTES=603979776
```

**部署前先建歸檔目錄**(本機與 NAS 副本):新版 Compose 會掛載這兩個路徑,不存在時 Docker 會建成 root 擁有的空目錄,ingest 寫不進去。以 root 執行 `GW_ENV=prod sh host2-setup-pa-archive.sh nas`(develop 版,執行前核對雜湊)。已知問題:主機 3 的 `/srv/giga-netops` 是 root 700,腳本最後的「uid 1000 寫入測試」會失敗,目錄本身已建好;腳本待修。

在 GitLab 執行最新 `main` pipeline 的 **`deploy-prod`**(手動觸發),成功後同一條 pipeline 手動觸發 **`rbac-prod`**(登記 NAS 選單與權限;不跑正式區看不到 NAS 選單),再到 GigaItApp 發佈 netops 草稿路由。選單節點已存在時,名稱與排序不會被 `rbac-prod` 改,要在「選單管理」手動調。

- **預期結果**:
  - CI 日誌顯示 `OK   netops-nas-receiver`,且 `netops-pa` 的 `StartedAt` 不變。
  - 主機 3 `docker logs --tail 20 giganexus-netops-prod-netops-nas-receiver-1` 顯示 `mirrorEnabled: true`、`mirrorTarget: "10.10.130.124:51296"`。

### 6.5 DSM 改指正式區並雙邊驗證

1. 在 DSM **日誌中心 › 傳送日誌**:
   - 將 **伺服器** 從 `10.10.130.124` 改為 `10.10.130.122`(埠號維持 `51296`、TCP + TLS)。
   - 重新 **匯入憑證** 為主機 3 正式區的 `nas-ca.crt`,**先按套用(Apply),再按傳送測試日誌(Send test log)**(Apply 前測試不會送出資料,同 §3 第 4 步)。
2. 同時在主機 3 與主機 2 WSL 檢查 Redis 狀態鍵(主機 3 另檢查轉送統計鍵 `netops:nas:status:_mirror`):
   - **主機 3(正式區)WSL**:
     ```bash
     R="docker exec giganexus-netops-prod-netops-redis-1 redis-cli"
     $R hgetall netops:nas:status:GSMC-NAS
     $R hgetall netops:nas:status:_dropped
     $R hgetall netops:nas:status:_mirror
     ```
   - **主機 2(測試區)WSL**:
     ```bash
     R="docker exec giganexus-netops-test-netops-redis-1 redis-cli"
     $R hgetall netops:nas:status:GSMC-NAS
     $R hgetall netops:nas:status:_dropped
     ```
   - **預期結果**:正式區與測試區的 `lastReceivedAt` 與 `received` 皆持續增加,且 `_dropped` 無新增錯誤;主機 3 的 `_mirror` 顯示 `sent > 0`、`failed = 0`、`dropped = 0`,且日誌無持續 `NAS 轉送到測試區失敗` 警告。
   - **失敗時怎麼辦**:若正式區有收到但測試區沒收到,先檢查主機 3 日誌中的錯誤碼(`TIMEOUT` / `UNABLE_TO_VERIFY_LEAF_SIGNATURE` / `ECONNREFUSED`),必要時先於主機 3 `netops.env` 將 `NETOPS_NAS_MIRROR_ENABLED=0` 並重跑 `deploy-prod`(不影響正式區接收)。

---

## 7. 停用與回滾

> 停用 `netops-nas-receiver` 不會影響 `netops-api`、`netops-pa`、`netops-ad-receiver`。
> 本節指令用容器名稱:主機 2 是 `giganexus-netops-test-…-1`,主機 3 是 `giganexus-netops-prod-…-1`。

### 7.1 只關閉正式區轉送測試區(不影響正式區接收)

1. 編輯主機 3 `/srv/giganexus/deploy/netops.env`,將 `NETOPS_NAS_MIRROR_ENABLED=1` 改為 `NETOPS_NAS_MIRROR_ENABLED=0`。
2. 在 GitLab 重跑最新 `main` pipeline 的 `deploy-prod`(只重建 `netops-nas-receiver`,日誌確認 `mirrorEnabled: false`)。
3. 在主機 2 系統管理員 PowerShell 將防火牆規則改回只放行 NAS(移除主機 3 `10.10.130.122`):
   ```powershell
   Set-NetFirewallRule -DisplayName "NetOps NAS Syslog 51296" -RemoteAddress 10.10.130.31
   Get-NetFirewallRule -DisplayName "NetOps NAS Syslog 51296" | Get-NetFirewallAddressFilter | Select-Object RemoteAddress
   ```

### 7.2 完整停用與回滾

1. **DSM 停止傳送**:在 DSM **日誌中心 › 傳送日誌** 取消勾選「將日誌傳送至 Syslog 伺服器」並按 **套用**。
2. **停用容器**:
   - 編輯目標主機 `/srv/giganexus/deploy/netops.env`,將 `NETOPS_NAS_RECEIVER=1` 改為 `NETOPS_NAS_RECEIVER=0`。
   - 重跑對應分支的 CI 部署(`develop` `deploy-api-test` 或 `main` `deploy-prod`),CI 會自動停止並移除 `netops-nas-receiver`;若需立即停止,可在該主機 WSL 執行(主機 3 把 `test` 換成 `prod`):
     ```bash
     docker rm -f giganexus-netops-test-netops-nas-receiver-1
     ```
3. **移除 Windows portproxy 與防火牆規則**(對應主機系統管理員 PowerShell,主機 2 用 `10.10.130.124`、主機 3 用 `10.10.130.122`):
   ```powershell
   netsh interface portproxy delete v4tov4 listenaddress=<主機 IP> listenport=51296
   Remove-NetFirewallRule -DisplayName "NetOps NAS Syslog 51296"
   netsh interface portproxy show v4tov4
   ```
   - **預期結果**:portproxy 與防火牆清單不再出現 `51296`。若主機 2 仍保留給測試用、只移除轉送,改執行 §7.1 第 3 步將主機 2 防火牆還原為僅放行 `10.10.130.31`。
4. **Redis 既有資料**(選做):Stream 會依保留期自動修剪;若要立即清除狀態鍵,在該主機 WSL 執行(主機 3 把 `test` 換成 `prod`):
   ```bash
   docker exec giganexus-netops-test-netops-redis-1 redis-cli del netops:nas:log:events netops:nas:log:files netops:nas:hosts netops:nas:status:GSMC-NAS netops:nas:status:_dropped netops:nas:status:_mirror
   ```

---

## 8. 憑證到期更新(`server.crt` 效期 825 天)

1. 定期以 `sudo sh /root/netops-deploy/host2-nas-pki.sh status`(主機 3 用 `sudo sh /root/netops-deploy/host3-nas-pki.sh status`)檢視到期日。
2. 到期前執行重簽(會自動備份舊檔至 `/srv/giganexus/netops-nas-ca/*.bak-*`,CA 不變故 DSM 不需重匯入 CA):
   - **主機 2(測試區)**:`sudo sh /root/netops-deploy/host2-nas-pki.sh server --renew`
   - **主機 3(正式區)**:`sudo sh /root/netops-deploy/host3-nas-pki.sh server --renew`
3. 重建 `netops-nas-receiver` 載入新憑證(不影響 `netops-pa`):
   - **測試區**:在 GitLab 重跑最新 `develop` pipeline 的 `deploy-api-test`。
   - **正式區**:在 GitLab 重跑最新 `main` pipeline 的 `deploy-prod`。
4. 以 §4.1 確認容器健康、TLS 連線恢復且無新增 `tlsError`。
