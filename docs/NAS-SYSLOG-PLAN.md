# NetOps 群暉 NAS Syslog 資安監控規劃書(NS-0 ~ NS-13)

> **狀態**:規劃已定案(需求方 2026-12-14 決定 NQ1–NQ15「全部照建議」,見 §10)。2026-12-15:NS-3 決策登記(ARCHITECTURE D53、AGENT §7.2、IMPL-PLAN「NS」段,!326)、NS-5 接收容器(!327)已合併;NS-6 測試區已接通;NS-1 部分完成(類別 4 樣本未取得)。NS-2 解析對照表與分流修正已合併(!329)。下一步依序 **NS-5b → NS-7 → NS-8 → NS-9 / NS-10**,提示詞是 [GEMINI-PROMPT-NS5b](archive/GEMINI-PROMPT-NS5b.md)、[NS7](archive/GEMINI-PROMPT-NS7.md)、[NS8](archive/GEMINI-PROMPT-NS8.md)、[NS9](archive/GEMINI-PROMPT-NS9.md)、[NS10](archive/GEMINI-PROMPT-NS10.md);需求方 2026-12-15 追加決定見 §10「NQ16–NQ20」。**時程以 NexusPlan 甘特圖為準**,本文件只記架構、規格、工作分批與完成標準。
> **需求原話(2026-12-14)**:「NetOps規劃新功能,先做規劃書就好,並分配工作項目。我有一台群暉NAS 型號為RS4021xs+ 要做syslog,有跟AD做連線跟信任」。
> **分工**(需求方 2026-12-15 變更,原話「3~9 程式碼給gemin做 你審」「如果要操作nas 你跟我一起做」):NS-2、NS-5、NS-6(RUNBOOK 撰寫)、NS-7、NS-8、NS-9、NS-10 由 **Gemini** 實作、**Claude** 審查;NAS 與主機的實際操作由**需求方與 Claude 一起做**;核准由**需求方**。Compose、`.env*` 範本、ClickHouse DDL / migration、`gateway-rbac.yaml`、CI/CD 屬敏感變更,合併前必須有另一方的審查紀錄(`AGENT.md`「AI 分工」)。
> **相關文件**:[ARCHITECTURE.md](ARCHITECTURE.md)(D20、D27、D37–D39、D49–D52)、[AD-AGENT-PLAN.md](AD-AGENT-PLAN.md)(接收容器、Redis Stream、ClickHouse、去重的範本)、[AD-VIZ-PLAN.md](AD-VIZ-PLAN.md)(儀表板、熱力圖、IP 對照表連動)、[INCIDENT-REPORT-PLAN.md](INCIDENT-REPORT-PLAN.md)(事件單來源擴充)、[PA-LOG-CLICKHOUSE-GUIDE.md](PA-LOG-CLICKHOUSE-GUIDE.md)(保留期、Parquet 歸檔)、`deploy/RUNBOOK-ad.md`(portproxy 與防火牆)。

**DSM 版本(需求方 2026-12-14 提供)**:**DSM 7.3.2-86009 Update 1**。Log Center 傳送設定、日誌來源一律以此版本為準;NAS 升級 DSM 後要重新確認 §2 與解析對照表(NS-2)。

**標記說明**:本文件標 **〔待實測〕** 的項目是在 DSM 7.3.2-86009 Update 1 上的實際選項或訊息格式,規劃時無法查證,**一律以需求方提供的樣本(NS-1)為準**,不先假設欄位。

---

## 目錄

1. [背景、目標與範圍](#1-背景目標與範圍)
2. [NAS 端設定(需求方 / 網管)](#2-nas-端設定需求方--網管)
3. [架構與資料流](#3-架構與資料流)
4. [資料層](#4-資料層)
5. [偵測規則](#5-偵測規則)
6. [畫面、API 與權限](#6-畫面api-與權限)
7. [安全與個資](#7-安全與個資)
8. [工作分批與分配(NS-0 ~ NS-13)](#8-工作分批與分配ns-0--ns-13)
9. [需求方要先提供的東西](#9-需求方要先提供的東西)
10. [需求方決定(NQ1 ~ NQ15)](#10-需求方決定nq1--nq15)
11. [風險與未確認事項](#11-風險與未確認事項)

---

## 1. 背景、目標與範圍

### 1.1 背景

- 公司群暉 NAS **RS4021xs+** 已加入 AD 網域並建立信任,員工以 AD 帳號經 SMB 等協定存取共用資料夾。NAS 是勒索軟體與資料外洩最常見的目標,目前 NetOps 看不到 NAS 上的登入、檔案操作與組態異動。
- NetOps 已有 PA-560 防火牆 log(ClickHouse)、AD 事件(DC Agent → `netops-ad-receiver` → Redis Stream → `netops-ingest` → ClickHouse,D49)、AD 網域物件 / VPN 群組、IP 對照表、SmartIT、事件單(IR,SQL Server schema `netops`,D51)。NAS 事件可以和這些資料關聯(§5.5)。

### 1.2 目標

| # | 監測類別(需求方原文) | 關鍵事件 | 對應威脅 | 本計畫對應 |
| --- | --- | --- | --- | --- |
| 1 | 身分驗證與連線 | DSM / SSH / SMB 登入失敗、帳號鎖定、自動封鎖(Auto Block)觸發、管理員帳號成功登入 | 暴力破解、密碼噴灑、憑證外洩 | §5.1 規則 NA-1 ~ NA-8 |
| 2 | 檔案傳輸與操作 | 短時間大量 Delete、Rename、Write;敏感共用資料夾的大量 Read / 下載 | 勒索軟體加密、資料外洩 | §5.2 規則 NF-1 ~ NF-7 |
| 3 | 權限與組態異動 | 新增 / 修改使用者與 administrators 群組、共用資料夾權限變更、開啟 SSH / Telnet / SMBv1、防火牆規則變更、工作排程器異動 | 權限提升、後門帳號、排程持久化 | §5.3 規則 NC-1 ~ NC-8 |
| 4 | 備份與系統狀態 | Snapshot 被刪除或停用、Hyper Backup 失敗、未經授權的套件安裝、系統異常重啟 | 勒索軟體前兆(破壞備份與快照) | §5.4 規則 NB-1 ~ NB-7 |

### 1.3 範圍

| 範圍內(第一版) | 範圍外(第一版不做) |
| --- | --- |
| NAS 以 Syslog 送事件到 NetOps(測試區、正式區各收一份,NQ3) | **不自動封鎖**:不呼叫 DSM API、不改 PA 規則、不停用帳號 |
| 接收、解析、存 ClickHouse(需求方 2026-12-14 核准,NQ1)、Parquet 冷歸檔 | **不改 NAS 設定**:NetOps 不連 NAS 管理介面;NAS 上的設定全由需求方 / 網管手動做(§2) |
| 四大類偵測規則、總覽 / 熱力圖 / 事件查詢 / 發現(告警)頁 | 不即時通知(Email、Teams):等 V-c 第二版的通知機制 |
| 與 AD、VPN、IP 對照表、SmartIT、PA 的關聯查詢 | 不做 NAS 硬體健康(硬碟 SMART、RAID 降級、溫度):需求沒列,可另立項目(§11) |
| 事件單來源 `nas`(從發現開事件單或掛既有單) | 不收 NAS 上其他套件的應用 log(Synology Drive、Active Backup 等)除非列在 §2.2 |
| AI 摘要(只送彙總,NQ9) | 不做檔案內容掃描、不做 UEBA 機器學習;個人基準線只做簡單 p95(第二階段) |

---

## 2. NAS 端設定(需求方 / 網管)

> AI 不單獨操作 NAS;需要操作 NAS 或主機時由需求方與 Claude 一起做(需求方 2026-12-15),系統本身(NetOps)不連 NAS 管理介面。以下是 NAS 設定清單,**以 DSM 7.3.2-86009 Update 1 為準**;§2.1、§2.4 已依 2026-12-15 實際設定與收到的 syslog 原文修正。

### 2.0 環境

| 項目 | 內容 | 狀態 |
| --- | --- | --- |
| 型號 | Synology RS4021xs+ | 需求方 2026-12-14 提供 |
| DSM 版本 | **DSM 7.3.2-86009 Update 1** | 需求方 2026-12-14 提供;升級後重新確認 §2、NS-2 |
| AD | NAS 加入網域 **GSMCTW**(DNS `10.10.130.3`)。DSM「網域群組」頁可選 **GSMCTW、WHOLESUN、GSC、GIGAS…(名稱截斷)** 四個網域;系統工程師說明 GSMC 與 WHOLESUN 有建立信任。連線日誌出現 `GSMCTW\`、`GSC\` 帳號。**信任方向與 GSC、GIGAS… 的完整名稱待系統工程師確認** | 2026-12-14 NS-1 畫面查閱、需求方轉述 |
| NAS IP / 主機名稱 | **`10.10.130.31`**(Bond 1,/24,閘道 `10.10.130.254`,20 Gbps)/ **`GSMC-NAS`**;LAN1–4 未連線。和主機 2 / 3、DC 同一個 `10.10.130.0/24`;用戶端在其他網段(例 `10.10.79`、`10.10.88`、`10.10.119`),**跨網段流量 PA 看得到〔待網管確認路由經 PA〕** | 2026-12-14 NS-1 畫面查閱 |
| 是否為 `10.10.130.31` | **是**:就是 NetOps / 附件服務的 `docker-folder` 備份目的地(連線日誌可見 `docker-backup` 從主機 3 存取)→ NQ10 情況成立 | 2026-12-14 確認 |
| 時間同步 | NTP `gsmc-dc3.gsmc.com.tw`,時區 GMT+8;運作時間 274 天(2026-12-14) | 2026-12-14 NS-1 畫面查閱 |
| 已啟用服務(Info Center) | DSM 5000-5001(**HTTP 5000 明文登入**)、SMB、**SSH 22**、**FTP 21(明文)**、NFS、SNMP、iSCSI、rsync、WS-Discovery;套件 Hyper Backup、Snapshot Replication、Active Backup for Business、GoodSync、Hybrid Share、Replication Service、SAN Manager、**Python2**、Log Center(**本機 514 接收**)等 | 2026-12-14 NS-1 畫面查閱 |
| Log Center 日誌類型 | General(系統)、Connection(連線)、**File Transfer(SMB 傳輸日誌已開啟,目前只記 Delete、Rename)**、Drives | 2026-12-14 NS-1 畫面查閱 |
| 自動封鎖 | **已開**:5 分鐘內失敗 10 次封鎖 IP,**不會自動解除** | 2026-12-15 唯讀查閱 |
| 帳號保護 | **未開** | 2026-12-15 唯讀查閱 |
| 內建 `admin` / 2FA | 內建 `admin` **未停用、沒有 2FA**;administrators 群組有開 Adaptive MFA | 2026-12-15 唯讀查閱 |
| 測試用物件 | 共用資料夾 `netops-test`(Volume 1,配額 1 GB)、帳號 `nas-test01`(只能讀寫 `netops-test`) | 2026-12-15 建立(§2.5) |

### 2.1 Log Center「傳送日誌」(Log Sending)

| 項目 | 建議 | 說明 |
| --- | --- | --- |
| 目的地 | 正式區 `10.10.130.122`,埠 **51296**(NQ11;已登記,Gateway !43);**測試區由正式區轉送**(見右欄) | **DSM 7.3.2 的「傳送日誌」只有一組伺服器欄位(2026-12-14 畫面查閱)**,不能同時送兩個目的地 → 採 NQ3 備案 ②:正式區接收端轉送測試區(比照 D52)。測試區先行驗證期間(NS-6)NAS 暫時指向測試區,正式區上架(NS-12)時改指正式區 |
| 傳輸協定 | **TCP + TLS**(NQ2 決定) | 可選 **TCP、UDP**(預設 UDP / 埠 514)。主機 2 / 3 的對外入口是 Windows `netsh portproxy`,只支援 TCP,不能用 UDP。**要選 TCP 才能勾 TLS** |
| TLS | 匯入 NetOps 接收端的 CA 憑證 | 「Enable secure connection (TLS/SSL)」+「Import certificate」;匯入畫面只有一個「信任的憑證」欄位,**沒有用戶端憑證 → 不支援雙向 TLS**,來源辨識靠防火牆 + 主機名稱白名單(§3.3) |
| 格式 | **IETF(RFC 5424)** | 可選 **BSD(RFC 3164)**(預設)、**IETF(RFC 5424)** |
| 測試 | **先按 Apply,再按「Send test log」** | Apply 前按「Send test log」只建立 TCP 連線、**不送任何資料**,接收端會記 TLS 握手逾時 |
| Log Filters | 11 類全勾、Info 以上 | 類別:System、Connection、File Station log、SMB、FTP、WebDAV、AFP、TFTP、Backup、Network Backup、Hyper Backup;**沒有 Snapshot Replication 類別**。嚴重度三選一:Error 以上 / Warning 以上 / Info 以上 |
| 時區 / 時間 | NAS 啟用 NTP(建議指向 AD DC) | 時間不準會讓關聯(AD、PA、VPN)對不起來;NAS 的 NTP 是 `gsmc-dc3`、時間正確;**主機 2 的 Windows 時鐘曾慢約 32 秒,已於 2026-12-15 校正,主機 3 待處理**(§11 R12) |

**目前設定(2026-12-15 測試區)**:11 類全勾、Info 以上、`10.10.130.124:51296`、TCP、TLS、IETF。正式區上架(NS-12)時改指 `10.10.130.122`。

### 2.2 要開啟的日誌來源

| 需求類別 | DSM 日誌來源(預期) | 要開的選項 | 備註 |
| --- | --- | --- | --- |
| 1 身分驗證 | 系統日誌 / 連線日誌(Connection) | DSM 網頁登入、SSH 登入、SMB / AFP / FTP / WebDAV 連線、登入失敗、自動封鎖、帳號保護(Account Protection)鎖定 | Log Filters 有 Connection 類別(已勾)。**DSM 不記錄 SMB 登入失敗**(本機帳號實測,§5.1);**AD 帳號登入失敗時 NAS 是否記錄、有無失敗原因**〔待實測〕 |
| 2 檔案操作 | 檔案傳輸日誌(File Transfer;**2026-12-14 確認 SMB 已開啟,只記 Delete、Rename**;可選操作 Create、Write、Move、Delete、Read、Rename、Permission change,**不能依共用資料夾設定**;**變更操作類型會重啟 SMB / AFP / NFS 服務**,要排離峰時段,見 §2.5):SMB(必要)、AFP / FTP / WebDAV / File Station(有用到才開) | 操作類型:**Delete、Rename / Move、Write / Create 必開;Read 只對敏感共用資料夾有意義(NQ4)** | **SMB 傳輸日誌量最大**,先依 §3.4 估算;DSM 不能依共用資料夾分開設定(2026-12-14 確認),由 NetOps 端過濾(§3.4) |
| 3 組態異動 | 系統日誌(System) | 使用者 / 群組、共用資料夾權限、終端機(SSH / Telnet)、SMB 設定(最小 / 最大協定)、防火牆、自動封鎖設定、工作排程器、Log Center 本身設定 | 設定異動是否寫進系統日誌、寫到多細 **〔待實測〕** |
| 4 備份與系統 | 系統日誌;Snapshot Replication;Hyper Backup;套件中心 | 快照建立 / 刪除 / 排程停用、Hyper Backup 成功 / 失敗、套件安裝 / 移除 / 更新、開關機 / 重新開機 / 異常斷電 | Log Filters 有 Backup、Network Backup、Hyper Backup,**沒有 Snapshot Replication**;快照事件是否出現在 System、各套件事件實際內容 **〔待實測,類別 4 樣本未取得〕** |

### 2.3 NAS 端一併檢查(建議,非 NetOps 範圍)

- 確認「自動封鎖」「帳號保護」已啟用,且門檻與 NetOps 規則不衝突(NetOps 只記錄、不封鎖)。**2026-12-15**:自動封鎖已開(5 分鐘 10 次、不自動解除),帳號保護未開。
- administrators 群組只放必要帳號;內建 `admin` 停用(和 NC-2 規則搭配)。**2026-12-15**:內建 `admin` 未停用、沒有 2FA;administrators 群組有開 Adaptive MFA(§11 R10)。
- 快照設定「不可變快照(Immutable Snapshot)」是否可用 **〔待實測,在 DSM 7.3.2 上確認〕**;可用時強烈建議開啟,讓 NB-1 就算觸發也刪不掉。

### 2.4 日誌格式(syslog 原文與 DSM 畫面,遮罩)

#### syslog 原文格式(2026-12-15 測試區實收,IETF)

> 以下範例是**依實收格式用假值重寫**;遮罩樣本在 repo 外,不進版控。`<BOM>` 代表 UTF-8 BOM 位元組。

```text
<12>1 2026-12-15T10:00:00+08:00 GSMC-NAS Connection - - [synolog@6574 event_id="0x0015" synotype="Connection" username="user01" luser="user01" event="User [user01\] from [10.10.0.10\] failed to sign in to [DSM\] via [password\] due to authorization failure." arg_1="user01" arg_2="1000" arg_3="10.10.0.10" arg_4="DSM" arg_5="" arg_6="" arg_7="password"][meta sequenceId="1"] <BOM>User [user01] from [10.10.0.10] failed to sign in to [DSM] via [password] due to authorization failure.
<14>1 2026-12-15T10:00:01+08:00 GSMC-NAS System - - [synolog@6574 synotype="System" luser="admin01" event="The description of the user [user01\] was changed to [demo\]."][meta sequenceId="2"] <BOM>admin01:	The description of the user [user01] was changed to [demo].
<14>1 2026-12-15T10:00:02+08:00 GSMC-NAS WinFileService - - [synolog@6574 synotype="WinFileService" ip="10.10.0.10" luser="GSMCTW\\user01" event="rename" isdir="File" fsize="10 Bytes" fname="/SHARE01/a.txt -> /SHARE01/b.txt"][meta sequenceId="3"] <BOM>Event: rename, Path: /SHARE01/a.txt -> /SHARE01/b.txt, File/Folder: File, Size: 10 Bytes, User: GSMCTW\user01, IP: 10.10.0.10
```

| 項目 | 實際格式 |
| --- | --- |
| 前置欄位 | `HOSTNAME`=`GSMC-NAS`(大寫、不含網域);`PROCID`、`MSGID` 是 `-` |
| `APP-NAME` | `Connection`、`System`、`WinFileService`(檔案日誌) |
| PRI | 一般 `<14>`;登入失敗 `<12>` |
| STRUCTURED-DATA | 兩段:`[synolog@6574 …]`、`[meta sequenceId="…"]`;值裡的 `]`、`\` 會跳脫 |
| MSG | 開頭有 BOM |
| `Connection` 欄位 | `event_id`、`arg_1` ~ `arg_7`。**DSM 登入成功的 `arg_5` 是權杖,解析時必須丟棄**;AD 帳號的 `arg_2` 是數字帳號 ID |
| `System` 欄位 | 只有 `luser`、`event` |
| 檔案日誌欄位 | 具名欄位 `ip`、`luser`、`event`、`isdir`、`fsize`、`fname`;改名的 `fname` 寫成 `舊 -> 新` |

#### DSM 畫面欄位(2026-12-14 查閱)

| 類別 | 畫面欄位 | 訊息樣式(遮罩) | 有無紀錄 |
| --- | --- | --- | --- |
| Connection(SMB) | Level、Log、Time、User、Event | `User [DOMAIN\user01] from [HOST01(10.10.x.x)] via [CIFS(SMB3)] accessed shared folder [SHARE01].`(也有 `SMB2.1`;無主機名稱時 `[10.10.x.x(10.10.x.x)]`) | 有 |
| Connection(DSM 登入成功) | 同上 | `User [user01] from [10.10.x.x] signed in to [DSM] successfully via [password].` | 有 |
| 登入失敗、自動封鎖、帳號鎖定、SSH 登入 | — | 近期畫面未找到 | **待觸發 / 查更早紀錄** |
| General(組態) | 同上 | `User [user01] was created.`、`Password of the user [user01] was changed.`、`Normal shared folder [SHARE01] was created / deleted.`、`Recycle bin of shared folder [SHARE01] was enabled.`、`Start to empty all recycle bins.`、`Primary e-mail address was changed to [...]` | 有(部分);群組、權限、SSH / SMB 設定、防火牆、排程異動**未見** |
| General(系統 / 套件) | 同上 | `Package [NAME] has been successfully updated.`、`System successfully started / stopped [NAME].`、`Domain [DOMAIN] is online / offline.`、`Detected low storage space on Volume [1].` | 有 |
| 快照、Hyper Backup | — | 近期畫面未找到(可能在各套件自己的日誌) | **待實測** |
| File Transfer(SMB) | Log、Time、IP address、User、Event、File/Folder、File size、File name | Event `Delete` / `Rename`;File name 為 `/SHARE01/dir/file`,Rename 顯示 `舊路徑 -> 新路徑`;User `DOMAIN\user01` | **有**(只有 Delete、Rename;Write、Create、Move、Read、Permission change 未開) |

### 2.5 NAS 操作紀錄

| 時間 | 操作者 | 內容 | 結果 |
| --- | --- | --- | --- |
| 2026-12-14 約 16:00–16:12 | Claude(內建瀏覽器;需求方自行以 `admin` 登入 DSM) | 唯讀查閱資訊中心、Log Center(總覽、日誌、傳送日誌) | 無變更;結果見 §2.0、§2.4 |
| 2026-12-14 約 16:14–16:17 | Claude(需求方指示「你操作即可」) | 控制台 › 檔案服務 › SMB › 傳輸日誌 › Log Settings 勾選 Write 後按 Save;DSM 提示「套用會重啟 SMB / AFP / NFS 網路服務」 | **取消,未套用**:上班時段重啟會中斷 `GSMC` 共用與主機 `docker-folder` 掛載,超出核准範圍;按 No → Cancel → Don't Save,重新打開確認仍只有 Delete、Rename。**NAS 設定未變更** |
| 2026-12-15 09:40–09:42 | Claude(需求方以 `admin` 登入) | 查看傳送日誌選項 | 未套用;結果見 §2.1 |
| 2026-12-15 09:43 | Claude(需求方同意) | 建立共用資料夾 `netops-test`(Volume 1,配額 1 GB) | 已建立 |
| 2026-12-15 09:45 | Claude(需求方輸入密碼) | 建立帳號 `nas-test01`,只能讀寫 `netops-test` | 已建立 |
| 2026-12-15 09:45–09:46 | Claude | 唯讀查看安全性設定 | 無變更;結果見 §2.0 |
| 2026-12-15 11:05–11:10 | Claude(需求方同意) | 設定傳送日誌到測試區並按 Apply | 已套用;Apply 前兩次「Send test log」都沒送出資料 |
| 2026-12-15 11:18–11:33 | 樣本擷取(時間以主機 2 為準) | `nas-test01` DSM 登入失敗、成功各 1 次;SMB 密碼錯誤 1 次;SMB 成功 1 次;建立假檔、改名、刪除;`nas-test01` 描述改了再改回;中斷 SMB 連線 | **SMB 密碼錯誤 DSM 沒有記錄**;建立 / 改名 / 刪除中只有改名、刪除有紀錄 |
| 2026-12-15 約 14:06–14:07 | Claude(需求方同意) | 主機 2 Windows 時間改同步 DC:`w32tm /config /manualpeerlist:"gsmc-dc3.gsmc.com.tw" /syncfromflags:manual /reliable:no /update`,重啟 `w32time` 並設成自動啟動(原時間來源是 `Free-running System Clock`,慢約 32 秒) | 已套用(約 14:06:40 執行);14:07:06 確認與 DC 相差 0.0003 秒,NAS 訊息時間與主機 2 收到時間一致。**主機 3 尚未校正(慢約 35 秒),NS-12 前完成** |

**後續(2026-12-14 需求方決定)**:由系統工程師依 [NAS 設定手冊](manual/nas-syslog/NAS-設定手冊.md) 排離峰時段加開 Write、Create、Move、Permission change(Read 不開);原待決說明:是否在離峰時段(例如下班後)加開 Write(勒索軟體大量寫入偵測 NF-3 需要);Create(勒索信偵測 NF-4)、Move、Permission change 是否一起開。套用會短暫中斷 SMB / AFP / NFS 連線。

---

## 3. 架構與資料流

### 3.1 重用 AD 的模式(採用)

**建議比照 D49**:新增獨立小容器 **`netops-nas-receiver`**(暫名),只收 Syslog、只寫 `netops-redis` Stream;`netops-ingest` 解析寫 ClickHouse 與歸檔;`netops-api` 唯讀。

| 選項 | 做法 | 優點 | 缺點 | 結論 |
| --- | --- | --- | --- | --- |
| **A. 獨立 `netops-nas-receiver`(採用)** | TS,與 `netops-api` 同映像、不同進入點(同 `netops-ad-receiver`),以 Node `net` / `tls` 收 TCP Syslog | 改 NAS 接收時不重建 `netops-pa` / `netops-ad-receiver`,PA Syslog 與 DC Agent 不斷線;沿用 AD 的 Redis Stream、去重、歸檔與部署流程 | 多一個容器(記憶體約數十 MB) | **採用** |
| B. 放進 `netops-pa`(Python,已有 Syslog 接收) | PA 收集器多開一個埠 | 不用新容器 | 每次改 NAS 解析都重建 `netops-pa`,PA Syslog 連線會斷、要網通重新 Commit(`RUNBOOK-prod.md` §8;D49 / H1 就是為此拆開) | 不採用 |
| C. 放進 `netops-ad-receiver` | AD 接收多開一個 TCP 埠 | 不用新容器 | NAS 量大(檔案日誌)時拖累 DC Agent 的接收;兩邊部署綁在一起 | 不採用 |
| D. NAS → 既有 log 平台(如 rsyslog / Graylog)→ NetOps | 多一層 | 現成 | 公司目前沒有這類平台;多一套要維運 | 不採用 |

### 3.2 資料流向圖

```mermaid
flowchart LR
    subgraph NAS["群暉 NAS RS4021xs+ (DSM)"]
        LC["Log Center 傳送日誌<br/>連線 · 檔案傳輸 · 系統<br/>Hyper Backup · Snapshot · 套件"]
    end

    subgraph H["主機 2(測試區)/ 主機 3(正式區)"]
        FW["Windows 防火牆<br/>只放行 NAS IP<br/>portproxy :51296 → WSL 127.0.0.1:51296(TCP)"]
        subgraph NETOPS["NetOps 容器"]
            RCV["netops-nas-receiver(新增)<br/>TCP / TLS Syslog<br/>主機名稱白名單 · 大小與速率上限<br/>只寫 Redis"]
            R[("netops-redis<br/>Stream netops:nas:log:events(2 天)<br/>Stream netops:nas:log:files(短保留,NQ4)<br/>Hash netops:nas:status:{host}")]
            I["netops-ingest<br/>解析(純函式)· 批次寫入<br/>每日 Parquet 冷歸檔"]
            C[("netops-clickhouse<br/>nas_events · nas_file_ops<br/>nas_file_5m · nas_heat_5m/1h/1d")]
            A["netops-api(:51292,唯讀)<br/>總覽 · 熱力圖 · 事件 · 發現 · 設定<br/>關聯 AD / VPN / IP 對照表 / PA"]
        end
    end

    ARC[("Parquet 冷歸檔<br/>本機 /srv/giga-netops/{env}/nas-archive/ 為主<br/>+ NAS giga-netops/{env}/nas-archive/ 一份(NQ10)")]
    BFF["Gateway BFF"]
    UI["/netops/ 群暉 NAS 頁面"]
    IR[("SQL Server schema netops<br/>事件單(來源 nas)")]

    LC ==>|"Syslog TCP/TLS :51296"| FW --> RCV
    RCV -->|"XADD"| R
    R -->|"XREADGROUP ch-writer"| I
    I -->|"INSERT"| C
    I -->|"每日匯出"| ARC
    UI --> BFF -->|"X-Internal-Token"| A
    A -->|"唯讀"| C & R
    A -->|"infra/db"| IR
```

- **單一對外入口(D24)**:`netops-nas-receiver` 不註冊為 Gateway 上游,只供 NAS 連入。
- **讀寫分離(D27)**:`netops-api` 只用 `netops_reader` / `netops_cold`;寫入與歸檔只由 `netops-ingest`(`netops_writer`)做。
- **解析放哪裡**:接收端只做「切訊息、驗主機名稱、量測大小、分流(檔案日誌 / 其他)」,不做完整解析;完整解析在 `netops-ingest`(純函式 `parseNasSyslog()`,有樣本測試)。解析規則改了只重建 `netops-ingest`,不必重建接收端;Redis 保留原文,解析錯誤可以重跑。

### 3.3 埠號、防火牆、測試區 / 正式區

| 項目 | 規劃 |
| --- | --- |
| 埠號 | **51296(NQ11 決定)**:51290–51300 是 NetOps 區段,51292–51295 已用;已登記於 Gateway `BACKEND-GUIDE` §3.3(Gateway !43;NQ11、NS-4) |
| Compose | 只發佈在 WSL `127.0.0.1:51296`;主機 Windows `netsh interface portproxy` 轉入(同 `RUNBOOK-ad.md` §3) |
| 來源限制 | **主機 Windows 防火牆只放行 NAS 的 IP**。portproxy 會遺失來源 IP,容器看到的是本機位址,所以容器內不做來源 IP 白名單(同 AD4、PA 51294) |
| 身分辨識 | Syslog 本身沒有 Token。接收端以 Syslog `HOSTNAME` 欄位對照設定 `NAS_ALLOWED_HOSTS`,不在名單的整筆丟棄並計數;DSM 7.3.2 不支援雙向 TLS(§2.1),不能以用戶端憑證辨識 |
| 測試區 / 正式區 | **DSM 7.3.2 只能送一個目的地(2026-12-14 查閱),採 NQ3 備案 ②**:由正式區接收端轉送測試區(比照 D52:寫 Redis 成功後背景有上限佇列轉送、`GW_ENV=prod` 才可開、滿則丟棄並計數)。測試區只驗功能,TTL 短 |
| 部署 | `netops-nas-receiver` 以 `--no-deps --force-recreate` 啟動,**不重建 `netops-pa`、`netops-ad-receiver`** |

### 3.4 容量估算(實測重算、假設與取捨)

> **NS-2 重算(2026-12-15)**:依測試區接通後現況筆數與 12 筆遮罩樣本實際長度重算;實測數字與加開 Write / Create / Move 後的假設估算分開呈現。

#### 3.4.1 現況實測數字與限制(只開 SMB Delete + Rename)

- **測試區現況量(2026-12-15 測試區初接通後、目前分流下)**:
  - `netops:nas:log:events`:約 **4,000 筆 / 2 天**(≈ **2,000 筆 / 天**,與 2026-12-14 DSM 畫面查閱 Connection 上班時段約 100 筆 / 小時、推估 1,000–2,000 筆 / 天吻合;Log Center 累積 Connection 9,302 筆、General 7,002 筆)。
  - `netops:nas:log:files`:
    - **全天平均量**:2026-12-14 Log Center 5 天累積 83,621 筆 → **約 15,000 筆 / 天**(全天平均約 1,250 筆 / 2 小時);2026-12-15 測試區初接通後量測約 **1,300 筆 / 2 小時**,接近全天平均,而非上班尖峰(Office 暫存檔 `*.tmp` 存檔會產生大量 Rename + Delete)。
    - **上班尖峰速率**:2026-12-14 DSM 畫面查閱上班時段約 **30 筆 / 分鐘 ≈ 3,600 筆 / 2 小時**(下方 §3.4.2 尖峰容量與 `MAXLEN` 檢核以此值為基準)。
- **原始訊息長度(2026-12-15 實收 12 筆遮罩樣本 UTF-8 位元組量測)**:
  - `Connection`(5 筆):502–548 bytes(平均 **521 B**;註:`0x0014` 樣本 `arg_5` 權杖已遮罩,未遮罩原長約多 50–150 B)。
  - `System`(2 筆):313–321 bytes(平均 **317 B**)。
  - `WinFileService`(5 筆):362–499 bytes(平均 **436 B**;真實業務路徑含中文 UTF-8 每字 3 bytes 且層級較深,估算 Redis 時保守抓 **600 B / 筆**)。
- **Redis 記憶體限制與取樣限制**:
  1. **主機 2 WSL 記憶體已吃緊(曾 swap 用滿),Redis Stream 佔用主記憶體,因此檔案日誌不能照 AD 留 2 天在 Redis**(NQ4 決定 `netops:nas:log:files` 只留 2 小時的主因)。
  2. 現況筆數採自一般工作日與 5 天累積平均,**未涵蓋月底、大型搬檔或整機備份等尖峰日**。
  3. SMB 傳輸日誌目前**只開啟 Delete 與 Rename**(Write / Create / Move / Read 皆未開)。
  4. 測試區初接通時 `netops-nas-receiver` 仍使用 NS-5 初版分流規則;NS-2(需求方 2026-12-15 決定方案 1)修正為僅 `WinFileService` 進 `files` 後,非檔案事件不會誤進 `files`。

**現況估算結果**(Redis 每筆含 Stream 開銷 +200 B:`events` 以 700 B/筆、`files` 以 800 B/筆計;ClickHouse 依 AD 經驗壓縮後 30–80 B/筆,取中位 **60 B / 筆**):

| 資料流 | 現況量 | Redis 記憶體(保留期內) | ClickHouse 30 天 | ClickHouse 90 天 |
| --- | --- | --- | --- | --- |
| `events`(`nas_events`) | 約 4,000 筆 / 2 天(約 2,000 筆 / 天) | 約 **2.8 MB**(保留 2 天,< 5 MB) | 約 **3.6 MB**(1.8–4.8 MB) | 約 **10.8 MB**(5.4–14.4 MB,正式區保留期) |
| `files`(`nas_file_ops`) | 全天約 15,000 筆 / 天(測試區初測 1,300 筆 / 2 小時;**上班尖峰約 3,600 筆 / 2 小時**) | 一般約 **1.0 MB** / **上班尖峰約 2.9 MB**(保留 2 小時) | 約 **27 MB**(13.5–36 MB,正式區保留期) | 約 **81 MB**(40.5–108 MB) |
| **現況合計** | — | **一般約 4 MB / 尖峰約 6 MB**(預算上限 256 MiB) | **約 31 MB** | **約 92 MB** |

> 現況下兩條 Stream 合計僅佔 Redis 約 4–6 MB,遠低於共用 `netops-redis`(2 GB、`noeviction`)與 `netops-nas-receiver` 預設預算上限(256 MiB,`MAXLEN` 各 15,000 筆)。驗證 / 組態 / 系統類量很小,容量瓶頸只在檔案日誌。

#### 3.4.2 【假設估算】SMB 傳輸日誌加開 Write / Create / Move 後

> **不適用(NQ26,2026-12-16)**:需求方決定 SMB 傳輸日誌只收 Move、Delete、Rename,Create、Write、Read、Permission change 不開。本小節的估算與「加開後觀察」的待辦不再執行,內容保留作為紀錄。
>
> **注意:以下皆為假設值,與上表實測數字無關**,待離峰加開 Write / Create / Move 並觀察 1 個工作日後再以實測取代(Read 依需求方 2026-12-14 決定暫不開)。

以現況 Delete + Rename(全天約 **15,000 筆 / 天**、上班尖峰約 **30 筆 / 分鐘 ≈ 3,600 筆 / 2 小時**)為基準,考量一般辦公環境 SMB Write 頻率明顯高於 Delete / Rename,分三種倍數情境估算(Redis 以 800 B / 筆、ClickHouse 壓縮以 60 B / 筆計):

| 假設情境(相對於 Delete+Rename) | 推估檔案日誌量 / 天 | 上班尖峰 2 小時筆數 | Redis `files`(完整留 2 小時) | ClickHouse 30 天 | ClickHouse 90 天 | `NAS_FILES_MAXLEN=15,000` 檢核 |
| --- | --- | --- | --- | --- | --- | --- |
| 保守(3 倍) | 約 4.5 萬 | 約 **10,800** | 約 **8.6 MB** | 約 **81 MB** | 約 **243 MB** | **接近上限**(尚可保住 2 小時,尖峰波動需觀察) |
| 中度(10 倍) | 約 15 萬 | 約 **36,000** | 約 **28.8 MB**(註) | 約 **270 MB** | 約 **810 MB** | **超過上限**:以預設 15,000 筆尖峰只能保住約 **50 分鐘**,須調高 `NAS_FILES_MAXLEN` |
| 重度 / 尖峰(30 倍) | 約 45 萬 | 約 **108,000** | 約 **86.4 MB**(註) | 約 **810 MB** | 約 **2.4 GB** | **大幅超過上限**:以預設 15,000 筆尖峰僅保住約 **17 分鐘**,須調高 `NAS_FILES_MAXLEN` 並確認 `netops-ingest` 消化速率 |

> **註**:上表 Redis 欄為「調高 `MAXLEN` 以完整保留 2 小時」的記憶體需求;若維持預設 `NAS_FILES_MAXLEN=15,000`,實際 Redis 佔用會被截在約 12 MB,但超過的部分會在 2 小時內被修剪。

- ClickHouse 磁碟用量即便在 30 倍重度假設下,30 天仍低於 1 GB,完全可承受。
- **明確結論**:以目前上班尖峰 3,600 筆 / 2 小時計,**中度(10 倍)與重度(30 倍)情境都會超過預設 `NAS_FILES_MAXLEN=15,000`**,保守(3 倍)亦已接近上限。加開 Write / Create / Move 後應立即觀察 1 個工作日尖峰 2 小時筆數,必要時同步調整 `NAS_FILES_MAXLEN` 與 `NAS_REDIS_BUDGET_BYTES`。

**極端量級情境表(規劃階段取捨參考,假設值)**:

| 檔案日誌量 / 天 | ClickHouse(壓縮,60 B/筆) | 保留 30 天 | 保留 90 天 | Redis 留 2 天(500 B/筆) | Redis 留 2 小時 |
| --- | --- | --- | --- | --- | --- |
| 10 萬 | 約 6 MB | 約 180 MB | 約 540 MB | 約 100 MB | 約 4 MB |
| 100 萬 | 約 60 MB | 約 1.8 GB | 約 5.4 GB | 約 1 GB | 約 42 MB |
| 1,000 萬 | 約 600 MB | 約 18 GB | 約 54 GB | 約 10 GB(不可行) | 約 420 MB |

**取捨(NQ4 決定:選項 A)**:

| 選項 | 做法 | 適用 |
| --- | --- | --- |
| **A. 敏感資料夾存明細 + 全部存彙總(採用)** | Delete / Rename / Write 全部存明細(勒索軟體鑑識需要路徑);**Read 只存「敏感共用資料夾清單」內的明細**,其他資料夾的 Read 只進 5 分鐘彙總(每帳號 × 資料夾 × 動作的筆數、不同檔案數) | 量在 100 萬 / 天以內 |
| B. 全部存明細 | 所有操作都存,保留 30 天 | 量小(< 30 萬 / 天) |
| C. 只存彙總 | 不存路徑,只存 5 分鐘彙總;勒索軟體事後只能知道「誰、哪個資料夾、幾筆」 | 量極大(> 500 萬 / 天) |

- 不論哪個選項,**偵測規則都以 5 分鐘彙總為主**,明細只在畫面點進去時查。
- 檔案日誌的 Redis Stream 獨立一條(`netops:nas:log:files`),**以 `MAXLEN` / `MINID` 限制在 2 小時內**(NQ4 決定),`netops-ingest` 落後超過時告警;其他類別事件量小,沿用 AD 的 2 天。
- DSM 若無法只送特定共用資料夾,過濾在 `netops-ingest` 做(仍要經過網路與 Redis);量太大時再考慮在接收端先過濾(會讓接收端要懂資料夾設定,不建議第一版做)。

---

## 4. 資料層

> **以下全部是 `AGENT.md` §7.2 / ARCHITECTURE D20 的新例外**,需求方 2026-12-14 已核准(NQ1);實作前先登記成 ARCHITECTURE 新決策(暫編 D53)與 `AGENT.md` §7.2(NS-3)。DDL 是草稿,欄位以 NS-2 解析對照表為準。

### 4.1 Redis 鍵

| 鍵 | 型別 | 內容 | 保留 |
| --- | --- | --- | --- |
| `netops:nas:log:events` | Stream | 檔案日誌以外的原始 Syslog(驗證、組態、備份、系統),欄位 `host`、`receivedAt`、`raw` | **2 天**(`MINID ~`) |
| `netops:nas:log:files` | Stream | 檔案傳輸日誌原始 Syslog | **2 小時**(NQ4) |
| 兩條 Stream 的 group `ch-writer` | Stream group | `netops-ingest` 讀取、寫 ClickHouse 後 `XACK` | 跟 Stream |
| `netops:nas:status:{host}` | Hash | 最後收到時間、累計筆數、丟棄筆數(主機名稱不符、超長、速率限制)、TLS 連線數 | 無 |
| `netops:nas:hosts` | Set | 曾送過的 NAS 主機名稱 | 無(第一版不提供管理 API,同 AD L3) |

### 4.2 ClickHouse 表(草稿)

```sql
-- 驗證、組態、備份、系統事件(量小)
CREATE TABLE IF NOT EXISTS netops.nas_events
(
    event_time   DateTime('Asia/Taipei'),
    received_at  DateTime64(3, 'Asia/Taipei'),
    host         LowCardinality(String),   -- NAS 主機名稱(Syslog HOSTNAME)
    app          LowCardinality(String),   -- Syslog APP-NAME(實測:Connection / System / WinFileService,見 docs/NAS-SYSLOG-PARSING.md)
    severity     UInt8,                    -- Syslog severity 0–7
    category     LowCardinality(String),   -- 'auth' | 'config' | 'backup' | 'system' | 'other'
    action       LowCardinality(String),   -- 正規化動作,例 login_fail / login_ok / autoblock / user_add / snapshot_delete(對照表見 NS-2)
    protocol     LowCardinality(String),   -- 'dsm' | 'ssh' | 'smb' | 'afp' | 'ftp' | 'webdav' | ''(非登入事件)
    account      String CODEC(ZSTD(1)),    -- 帳號(AD 帳號正規化為 DOMAIN\user 或 user@domain,規則見 NS-2)
    account_type LowCardinality(String),   -- 'ad' | 'local' | ''
    is_admin     UInt8 DEFAULT 0,          -- 帳號屬 administrators(依設定清單判斷,§4.4)
    src_ip       IPv6,                     -- 無 IP 時 '::'
    target       String CODEC(ZSTD(1)),    -- 被異動對象(使用者、群組、共用資料夾、套件、快照、排程名稱)
    result       LowCardinality(String),   -- 'success' | 'failure' | ''
    message      String CODEC(ZSTD(3)),    -- 原文(上限 2,000 字)
    parse_ver    UInt16,                   -- 解析器版本(解析規則改版後可重跑)
    INDEX idx_account account TYPE tokenbf_v1(4096, 2, 0) GRANULARITY 2,
    INDEX idx_src_ip  src_ip  TYPE bloom_filter(0.01)     GRANULARITY 1
)
ENGINE = MergeTree
PARTITION BY toYYYYMM(event_time)
ORDER BY (toStartOfHour(event_time), category, action, host)
TTL event_time + INTERVAL {{TTL_NAS_EVENTS}} DELETE
SETTINGS ttl_only_drop_parts = 1, non_replicated_deduplication_window = 1000;

-- 檔案操作明細(量大;存哪些見 NQ4)
CREATE TABLE IF NOT EXISTS netops.nas_file_ops
(
    event_time   DateTime('Asia/Taipei'),
    host         LowCardinality(String),
    protocol     LowCardinality(String),
    action       LowCardinality(String),   -- 'delete' | 'rename'(已實測小寫) | 'move' | 'write' | 'create' | 'read' | 'other'〔move/write/create/read 待加開後確認〕
    account      String CODEC(ZSTD(1)),
    src_ip       IPv6,
    share        LowCardinality(String),   -- 共用資料夾
    path         String CODEC(ZSTD(3)),    -- 共用資料夾內路徑
    path_to      String CODEC(ZSTD(3)),    -- rename / move 目的路徑
    ext          LowCardinality(String),   -- 副檔名(小寫)
    ext_to       LowCardinality(String),   -- rename 後副檔名
    sensitive    UInt8 DEFAULT 0,          -- 屬敏感共用資料夾(§4.4)
    parse_ver    UInt16
)
ENGINE = MergeTree
PARTITION BY toYYYYMMDD(event_time)
ORDER BY (toStartOfFiveMinutes(event_time), account, share, action)
TTL event_time + INTERVAL {{TTL_NAS_FILE_OPS}} DELETE
SETTINGS ttl_only_drop_parts = 1, non_replicated_deduplication_window = 1000;
```

**彙總表(物化檢視,在 `netops-ingest` INSERT 時自動聚合)**:

| 表 | 粒度 / 維度 | 內容 | 用途 |
| --- | --- | --- | --- |
| `nas_file_5m` | 5 分鐘 × `host` × `account` × `src_ip` × `share` × `action` | 筆數、不同檔案數(`uniqState(path)`)、rename 改副檔名筆數(`ext != ext_to`)、Top 副檔名(`topK`) | 規則 NF-*、「誰在大量操作」排行。**不論 NQ4 選哪個都存全部操作**(明細被過濾掉的 Read 也從接收資料直接聚合,實作方式 NS-7 定) |
| `nas_heat_5m` / `1h` / `1d` | 時間格(不分維度) | 總事件、登入失敗、自動封鎖、管理員登入、組態異動、備份失敗 / 快照刪除、檔案 delete / rename / write / read 筆數、Top 失敗來源 IP / 帳號(`topK`) | 熱力圖 `metric=nas`、總覽趨勢 |

**寫入去重**:Syslog 沒有 RecordID。`netops-ingest` 以 Redis Stream 的 entry ID 範圍當 `insert_deduplication_token`(`nas:{stream}:{firstId}_{lastId}`),擋「INSERT 後、XACK 前重啟重讀同一批」;表維持一般 MergeTree,MV 才不會重複計數(同 AD-1 定案)。NAS 端 TCP 斷線重送造成的重複無法辨識(沒有序號),接受此風險並在 §11 列出。

### 4.3 保留期限(NQ1 決定,2026-12-14)

| 資料 | 正式區 | 測試區 | 理由 |
| --- | --- | --- | --- |
| Redis `netops:nas:log:events` | 2 天 | 2 天 | 同 AD |
| Redis `netops:nas:log:files` | 2 小時 | 2 小時 | 記憶體(§3.4) |
| `nas_events` | **90 天** | 3 天 | 同 `ad_events` |
| `nas_file_ops` | **30 天** | **2 天**(NQ24,需求方 2026-12-15,!333;取代 NQ1 的測試區 1 天) | 量大;勒索軟體通常數天內就會發現 |
| `nas_file_5m` | 1 年 | 3 天 | 個人基準線、季報 |
| `nas_heat_5m` / `1h` / `1d` | 1 年 / 5 年 / 5 年 | 3 天 | 同 `ad_heat_*` |
| Parquet 冷歸檔 | `nas_events` 至少 1 年;`nas_file_ops` 只歸檔敏感資料夾明細(NQ4);**主機本機一份(主要)+ NAS 一份**(NQ10,2026-12-15) | 14 天 | 同 AD7 |

**保留天數的環境變數**(!335):`NETOPS_TTL_NAS_EVENTS_DAYS`、`NETOPS_TTL_NAS_FILE_OPS_DAYS` 下限是 **2**;設成 1 時 `netops-api` 與 `netops-ingest` **啟動失敗**(歸檔只處理原始表還完整的日子,1 天會永遠不歸檔)。ClickHouse 實際的 TTL 由 `deploy/clickhouse/apply-schema.sh` 決定(`T_NAS_EV`、`T_NAS_FO`),環境變數只影響歸檔與 API 的判斷,**兩邊必須一致**;目前沒有自動檢查(NQ29 決定不做 CI 一致性檢查)。

### 4.4 設定存哪裡:不需要 SQL Server(採用)

- `nas/config.json` 除下列清單與門檻外,NS-8(!335)另有三個欄位:

  | 欄位 | 型別 / 預設 | 作用 |
  | --- | --- | --- |
  | `clockSkewSec` | 整數 0–600,預設 120 | 跨資料源時間比對的容許秒數(NQ17 AD 4625 / 4771 對應) |
  | `adCorrelationEnabled` | 布林,預設 `false` | AD 4625 / 4771 是否計入 NA-1 ~ NA-3;關閉時不查 AD。待 DC 取樣(4625 / 4771 / 4776)後再決定是否開啟 |
  | `fileLogSilentEnabled` | 布林,預設 `false` | NF-7 是否執行(NQ26 後預設停用) |

- 敏感共用資料夾清單、管理員帳號清單、白名單(備份 / 同步 / 防毒服務帳號、IT 管理 IP)、規則門檻、非上班時段,存 **`infra/store` 的 `nas/config.json`**(有版本與修改歷史),比照 D37 的 `detect/config.json`;只有 `netops-admin` 可改。量小、不需要交易,**不新增 SQL Server 資料表**。
- 事件單沿用 D51 既有表,來源 `nas` 只在 `backend/src/modules/incident/sources.ts` 加一筆;**預期不需要 migration**(`source` 是一般字串欄位),NS-8 實作時確認,需要時停下回報。
- V-c 完成後,若規則門檻統一搬到 V-c 的設定,`nas/config.json` 的門檻一併搬移(NS-13)。

---

## 5. 偵測規則

### 5.0 規則怎麼跑(NQ6 決定:查詢時計算)

V-c 偵測規則引擎(D38:`netops-ingest` 每分鐘一輪、`detect_alerts`、冷卻、告警頁)**目前尚未實作**(等網段清單 X11)。第一版(NQ6 決定 ①):

- **查詢時計算的「發現(Findings)」(採用)**:`netops-api` 在使用者開頁面時,以唯讀帳號對 `nas_file_5m`、`nas_events` 跑規則 SQL(固定時間窗,例如最近 24 小時、最多 7 天),結果回傳畫面,**不寫任何告警表**;同一主體連續時間窗合併成一筆。網管看到後可一鍵開事件單(來源 `nas`)。優點:不新增寫入、不等 V-c;缺點:沒有背景即時告警,要有人開頁面(第一版本來就沒有 Email)。
- V-c 完成後(NS-13)把規則搬到 V-c 引擎,得到背景執行、冷卻、徽章與通知。規則代碼、條件、門檻設計成可直接搬過去。

**共通欄位**:每條規則都有「代碼、條件、時間窗、門檻建議值(可在設定頁調整)、嚴重度、主體(合併 / 冷卻用)、誤報來源、白名單」。門檻是**初始建議值**,NS-2 依樣本分布修正,正式區觀察 2 週調整(NQ7 決定)。

### 5.1 身分驗證與連線(類別 1)

| 代碼 | 條件 | 時間窗 | 門檻建議 | 嚴重度 | 主體 | 誤報來源 / 白名單 |
| --- | --- | --- | --- | --- | --- | --- |
| **NA-1** `NAS_BRUTE_FORCE_ACCOUNT` | 同一帳號登入失敗(任一協定) | 5 分鐘 | ≥ 10 次 | high | account | 密碼過期後電腦或手機持續用舊密碼掛載 SMB(會一直失敗):看來源 IP 是否只有 1 個、是否 7×24 平均分布 |
| **NA-2** `NAS_PASSWORD_SPRAY` | 同一來源 IP 登入失敗的不同帳號數 | 5 分鐘 | ≥ 5 個帳號 | critical | src_ip | 共用電腦(會議室、產線)多人輪流登錯:白名單 IP |
| **NA-3** `NAS_FAIL_THEN_SUCCESS` | 同一帳號(或同一 IP)失敗 ≥ N 次後,同帳號成功登入 | 10 分鐘 | 失敗 ≥ 5 次後成功 | high | account | 使用者自己打錯幾次後打對:以 N ≥ 5 降低誤報;來源 IP 不在 IP 對照表 / 為 VPN 時嚴重度升 critical |
| **NA-4** `NAS_AUTOBLOCK` | DSM 自動封鎖觸發 | 即時 | ≥ 1 | high | src_ip | 同 NA-1 的舊密碼裝置;內網 IP 被封鎖時同時列出該 IP 的 IP 對照表姓名 |
| **NA-5** `NAS_ACCOUNT_LOCKED` | 帳號保護鎖定 / 帳號被停用〔事件名稱待實測〕 | 即時 | ≥ 1 | medium | account | 同上;同時查 AD 4740(§5.5) |
| **NA-6** `NAS_ADMIN_LOGIN` | 管理員帳號(§4.4 清單或 administrators 群組)DSM / SSH 成功登入 | 即時 | ≥ 1 | 上班時間 + IT 管理 IP:info(只記錄);**非上班時間或非 IT 管理 IP:high** | account | 網管日常維護:IT 管理 IP 白名單 |
| **NA-7** `NAS_SSH_LOGIN` | 任何帳號 SSH 成功登入 | 即時 | ≥ 1 | high(白名單帳號 + IP:info) | account | 網管維護;SSH 平時應關閉(NC-4) |
| **NA-8** `NAS_LOGIN_FROM_UNUSUAL_SOURCE` | 成功登入的來源 IP 是 VPN 位址池、或不在任何已知網段 / IP 對照表 | 即時 | ≥ 1 | medium | account | 出差同仁經 VPN 存取:VPN 帳號與 NAS 帳號是同一人時降為 info(§5.5) |

**NS-8 實作狀態(2026-12-16,!335;以 `GET /v1/nas/settings` 的 `ruleCatalog` 為準)**:

| 規則 | 狀態 |
| --- | --- |
| NA-1、NA-2、NA-3 | 部分啟用(AD 對應待實測):DSM 登入事件已計算;AD 4625 / 4771 由 `adCorrelationEnabled` 控制,預設關閉 |
| NA-4、NA-5、NA-7 | 待樣本 |
| NA-6 | 已實作;`adminAccounts` 未設定時不執行 |
| NA-8 | 部分啟用:只判斷非內網 / 非 IT 管理 IP;VPN 位址池與已知網段比對在 NS-10 |

**實測發現(2026-12-15)**:**DSM 不記錄 SMB 登入失敗**(本機帳號 `nas-test01` 實測;AD 帳號未測)。NA-1、NA-2、NA-3 的 **SMB 暴力破解 / 噴灑部分目前沒有資料來源**(DSM 網頁登入失敗有紀錄)。

| 候選替代來源 | 說明 | 狀態 |
| --- | --- | --- |
| AD 事件 4625 / 4771 | NetOps 已在收;只涵蓋 AD 帳號,以來源 IP 對應到 NAS 存取(同一 IP 在時間窗內有 `0x0004` / `WinFileService`);DC 端欄位與 NAS 驗證的對應〔待實測〕 | **需求方 2026-12-15 決定採用**(NQ17):AD 帳號 |
| DSM 自動封鎖事件(NA-4) | 5 分鐘失敗 10 次才觸發;SMB 失敗是否計入、syslog 樣本都〔待實測〕 | **需求方 2026-12-15 決定採用**(NQ17):本機帳號 |

### 5.2 檔案傳輸與操作(類別 2)

規則都以 `nas_file_5m` 計算(主體 = 帳號,亦列出來源 IP)。

> **資料來源(NQ26 → NQ30,2026-12-17 起)**:SMB 傳輸日誌收 **Move、Delete、Rename、Create**(Write、Read、Permission change 仍不收)。下表是原始規則設計;實作狀態(2026-12-17,!345 後):
>
> | 規則 | 狀態 |
> | --- | --- |
> | NF-1 | 啟用,`rename` 與 `move` 都有來源(服務帳號清單未設定時降級) |
> | NF-2 | 啟用(服務帳號清單未設定時降級) |
> | NF-3 | **恢復**:只用 `create` 計算,標題「短時間跨多資料夾大量建立檔案」;同帳號間隔不到 30 分鐘的觸發合併成一筆 |
> | NF-4 | **恢復**:勒索信檔名樣式為設定值(預設 5 條),≥ 3 個資料夾 / 15 分鐘 |
> | NF-5 | `no-source`(Read 不開) |
> | NF-6 | 啟用,計 `delete` / `rename` / `move`,不含 read |
> | NF-7 | 預設停用(`fileLogSilentEnabled: false`) |
> | **NF-8** | **新增**:建立危險類型檔案(`dangerousExtensions` 42 種、雙副檔名、Unicode 方向控制字元偽裝);同帳號 15 分鐘 ≥ 1 → medium,≥ 20 或跨 ≥ 3 個共用資料夾 → high;清單與白名單是 `nas/config.json` 設定值 |
> | **NF-9** | **新增**:大量建立程式 / 套件檔;同帳號 15 分鐘 ≥ 500 → info,≥ 5,000 或跨 ≥ 3 個共用資料夾 → medium(門檻設定值 `NF-9`) |
>
> 規則查詢在 ClickHouse 端先篩選、先計數(!345),不受讀取筆數上限影響。以下為 NQ26 時期(只收三種操作)的舊狀態,留作紀錄:
>
> | 規則 | 狀態 |
> | --- | --- |
> | NF-1 | 啟用,`rename` 與 `move` 都有來源(服務帳號清單未設定時降級) |
> | NF-2 | 啟用(服務帳號清單未設定時降級) |
> | NF-3、NF-4、NF-5 | `no-source`:不收集(Write / Create / Read 不開) |
> | NF-6 | 啟用,計 `delete` / `rename` / `move`,**不含 read**(清單未設定時降級) |
> | NF-7 | **預設停用**(`fileLogSilentEnabled: false`,!335 note 2156):只收三種操作時,30 分鐘沒有檔案日誌是常態;防禦規避改由 NB-7、NC-7 偵測 |

| 代碼 | 條件 | 時間窗 | 門檻建議 | 嚴重度 | 誤報來源 / 白名單 |
| --- | --- | --- | --- | --- | --- |
| **NF-1** `NAS_MASS_RENAME` | 同一帳號 rename / move 筆數 | 5 分鐘 | ≥ 200 | high;**其中改副檔名比例 ≥ 50% 或新副檔名一致且不在常見清單 → critical** | 整理資料夾、大量改名工具:改副檔名比例低時只到 high |
| **NF-2** `NAS_MASS_DELETE` | 同一帳號 delete 筆數 | 5 分鐘 | ≥ 500 | high | 清理暫存、專案結案刪檔;同步工具(Drive、Cloud Sync、Robocopy /MIR):服務帳號白名單 |
| **NF-3** `NAS_MASS_WRITE` | 同一帳號 write / create 筆數,且不同資料夾數 ≥ 20 | 5 分鐘 | ≥ 1,000 | medium;**和 NF-1 / NF-2 同時成立 → critical**(勒索軟體典型:寫新檔 + 刪舊檔或改名) | 備份還原、大量複製專案:白名單帳號、維護時段 |
| **NF-4** `NAS_RANSOM_NOTE` | 建立的檔名符合勒索信樣式(例 `README*.txt`、`*DECRYPT*`、`*RECOVER*`、`HOW_TO_*`;清單可設定)出現在 ≥ 3 個資料夾 | 15 分鐘 | ≥ 3 個資料夾 | critical | 正常 README:要求「多個資料夾 + 短時間」 |
| **NF-5** `NAS_SENSITIVE_BULK_READ` | 敏感共用資料夾的 read 不同檔案數 | 15 分鐘 | ≥ 500 個檔案或 ≥ 個人 14 天 p95 的 5 倍(第二階段) | high | 防毒掃描、索引服務、備份軟體(全部讀一遍):服務帳號白名單;**DSM 的 read 紀錄是否等於「下載」〔待實測〕** |
| **NF-6** `NAS_OFF_HOURS_BULK` | 非上班時段(NQ12:平日 20:00–07:00 + 週末與國定假日)任一帳號 read / delete / rename 總筆數 | 1 小時 | ≥ 300 | high;敏感資料夾 → critical | 排程備份:白名單帳號 |
| **NF-7** `NAS_FILE_LOG_SILENT` | 上班時段檔案日誌 30 分鐘完全沒有(但其他類別有) | 30 分鐘 | 0 筆 | medium | 檔案日誌被關閉(防禦規避)或 DSM 轉送異常;假日不判斷 |

> NF-1 / NF-2 / NF-3 的門檻**依 NAS 實際使用量差很多**,NS-2 由一天樣本算出各帳號 5 分鐘量的分布(p99、最大值)後再定初始值。

### 5.3 權限與組態異動(類別 3)

> **NS-8 實作狀態(2026-12-16)**:NC-2 部分啟用,**只處理 `user_modify`**(解析端目前只產生這個動作,新增使用者等待樣本);NC-8 部分啟用(目前隨 NC-2);NC-3 待樣本(檔案 ACL 變更依 NQ26 不收集,共用資料夾權限設定與建刪仍待 DSM 系統事件樣本);NC-1、NC-4 ~ NC-7 待樣本。

| 代碼 | 條件 | 嚴重度 | 誤報來源 / 白名單 |
| --- | --- | --- | --- |
| **NC-1** `NAS_ADMIN_GROUP_CHANGE` | administrators 群組新增 / 移除成員 | critical | 網管異動:需要人確認(無白名單) |
| **NC-2** `NAS_USER_CHANGE` | 新增本機使用者 / 修改使用者(密碼、群組、啟用停用);**內建 `admin` 被啟用 → critical** | 新增本機帳號 high;修改 medium | AD 帳號同步不算(只算本機帳號)〔AD 帳號是否產生使用者異動事件待實測〕 |
| **NC-3** `NAS_SHARE_PERMISSION_CHANGE` | 共用資料夾權限 / ACL 變更、新增或刪除共用資料夾 | 敏感資料夾 high;其他 medium | 網管日常調整 |
| **NC-4** `NAS_INSECURE_SERVICE_ENABLED` | 開啟 SSH、Telnet、SMBv1(最小 SMB 協定降到 SMB1)、FTP(明文) | Telnet / SMBv1:critical;SSH / FTP:high | 網管臨時維護開 SSH:配合 NA-7 一起看 |
| **NC-5** `NAS_FIREWALL_CHANGE` | 防火牆規則變更、防火牆關閉、自動封鎖設定變更或關閉 | 關閉:critical;變更:high | — |
| **NC-6** `NAS_TASK_SCHEDULER_CHANGE` | 工作排程器新增 / 修改 / 刪除,尤其「使用者定義的指令碼」 | 指令碼:critical;其他 high | 網管排程:需要人確認 |
| **NC-7** `NAS_LOG_SETTING_CHANGE` | Log Center 設定變更(傳送日誌關閉、目的地變更)、日誌被清除 | critical | 防禦規避;**和 NB-6 互相佐證**(本項不在需求原文,建議加) |
| **NC-8** `NAS_OFF_HOURS_CONFIG_CHANGE` | NC-1 ~ NC-7 任一發生在非上班時段 | 原嚴重度升一級 | — |

### 5.4 備份與系統狀態(類別 4)

| 代碼 | 條件 | 嚴重度 | 誤報來源 / 白名單 |
| --- | --- | --- | --- |
| **NB-1** `NAS_SNAPSHOT_DELETED` | 手動刪除快照(排程保留策略自動刪除除外,**兩者能否區分〔待實測〕**) | critical;1 小時內刪除 ≥ 5 個 → critical 且標「勒索軟體前兆」 | 保留策略自動輪替:若無法區分,改以「數量異常」判斷 |
| **NB-2** `NAS_SNAPSHOT_DISABLED` | 快照排程停用 / 刪除、保留策略縮短 | critical | — |
| **NB-3** `NAS_HYPERBACKUP_FAILED` | Hyper Backup 工作失敗 / 部分失敗 | high | 目的地暫時離線:連續 2 次失敗才升 critical |
| **NB-4** `NAS_BACKUP_MISSING` | 預期每天成功的 Hyper Backup 工作,26 小時內沒有成功紀錄 | high | 工作名稱與週期在設定頁登記 |
| **NB-5** `NAS_PACKAGE_INSTALLED` | 套件安裝 / 移除;不在「允許套件清單」內的安裝 | 清單外 high;清單內 info | 套件自動更新:更新(非新安裝)只記 info |
| **NB-6** `NAS_UNEXPECTED_REBOOT` | 非正常關機後開機(異常斷電、核心錯誤)或沒有「關機 / 重新開機」操作紀錄的開機 | high | DSM 更新後重開機:有更新紀錄則降為 info |
| **NB-7** `NAS_SYSLOG_SILENT` | 任何類別 15 分鐘完全沒收到(Syslog 沒有心跳,以靜默判斷) | high | NAS 維護:設定頁「維護中」開關(有截止時間) |

### 5.5 與 AD、PA、VPN、IP 對照表、SmartIT 的關聯

| 關聯 | 做法 | 用在 |
| --- | --- | --- |
| **NAS 帳號 ↔ AD** | NAS 以 AD 帳號驗證時,DC 會留下以 NAS 電腦帳號為工作站的 4776 / 4624 / 4625〔DC 端實際欄位待 AD-6 資料實測〕。同時段同帳號查 `ad_events`:AD 也失敗 → 密碼錯誤 / 暴力破解;AD 4740 鎖定 → 標在 NA-5;帳號在 AD 已停用(AD 網域物件)仍登入成功 → critical | NA-1 ~ NA-5、NA-3 |
| **來源 IP ↔ IP 對照表 / SmartIT** | `src_ip` 查 IP 對照表(姓名、部門)與 SmartIT 端點(電腦名稱、使用者);**IP 的使用者 ≠ 登入帳號**時加註「帳號與電腦使用者不符」 | 所有發現的明細、NA-8、NF-* |
| **來源 IP ↔ VPN 紀錄** | `src_ip` 落在 VPN 位址池時,查同時段 VPN 連線的帳號;VPN 帳號 ≠ NAS 帳號 → 升級 | NA-8、NA-3 |
| **來源 IP ↔ PA 流量** | NF-5 / NF-6 發生時,查同時段 `src_ip` → NAS IP 的 PA 流量(位元組數),佐證是否真的有大量傳輸;**NAS 與用戶端在同一網段時 PA 看不到流量〔待確認網段架構〕** | NF-5、NF-6 |
| **來源 IP ↔ PA 威脅** | 同一 IP 近期是否有 PA 威脅 log(惡意程式、C2) | NF-1 ~ NF-4 加註 |

- **帳號對應範圍(NQ15)**:NAS 事件的帳號前綴就是網域。NetOps 的 AD 目錄同步(`GSMC-DC1` Agent,AO)**只讀 GSMCTW 網域的樹**(`ad-agent` 的 `base_dn` 只能在網域根之下,不跨信任),所以:
  - `GSMCTW\…`(包含 GSMCTW 網域內 `Wholesun` OU 的帳號):可對到姓名、部門、OU、群組成員。
  - `WHOLESUN\…`、`GSC\…`、`GIGAS…\…` 等其他網域帳號:**對不到**,畫面標示「外部網域帳號」並顯示網域;規則照常計算(以帳號字串與來源 IP 為主體),但 NA-6「管理員帳號」只能依設定頁的帳號清單判斷。
  - 群組資料**不從 NAS 撈**(NAS syslog 不含群組清單與成員;NAS 的網域群組頁只是從各網域 DC 同步的副本)。網域群組成員異動看 AD 事件(4728 / 4732 / 4756),目前也只有 GSMCTW。
- 關聯在 `netops-api` 回應前才連動,**姓名不進快取**(同 D50 ①)。
- 關聯查詢失敗(例如 SmartIT 連不上)時,明細標「關聯資料不完整」,不回看起來正常的空結果(`AGENT.md` §5)。

---

## 6. 畫面、API 與權限

### 6.1 頁面(新群組「群暉 NAS」)

| 頁面 | 內容 | 權限 |
| --- | --- | --- |
| **NAS 總覽** | 接收狀態(最後收到時間、各類別筆數、丟棄數、靜默警示 NB-7);KPI(登入失敗、自動封鎖、管理員登入、組態異動、備份失敗、檔案 delete / rename / write / read);24 小時趨勢;最新發現 Top 10(只顯示規則與嚴重度,帳號由 admin 才顯示) | 統計:viewer 可看 |
| **NAS 熱力圖** | 沿用 PA 熱力圖頁 `metric=nas`(年 / 月 / 日三級),點一格開時段明細 | viewer 可看格子;明細只給 admin |
| **NAS 事件查詢** | `nas_events`、`nas_file_ops` 分頁查詢;篩選時間、類別、動作、協定、帳號、IP、共用資料夾;匯出 CSV;每列附 IP 對照表 / SmartIT 關聯 | **只給 `netops-admin`**(帳號、路徑是個資 / 營業秘密) |
| **NAS 發現(告警)** | §5 規則結果,依嚴重度排序;點開看證據(彙總 + 明細連結 + 關聯);按鈕「開事件單 / 掛到既有事件單」 | **只給 `netops-admin`** |
| **NAS 設定** | 敏感共用資料夾、管理員帳號、白名單、門檻、非上班時段、允許套件、預期備份工作、維護中開關;顯示版本與修改歷史 | 看:admin;改:admin |

畫面依 `docs/UI-GUIDE.md`;圖表用 ECharts(D40);檔名、路徑、帳號一律以文字顯示(§7.4)。

### 6.2 API 清單(`netops-api`)

NS-8(!335)實作共 13 支,以 `backend/src/modules/nas/routes.ts` 為準;參數與回應細節見 `API.md` §19。對外 `/api/netops/*`、後端 `/v1/*`。**新路由由 netops-api 註冊為 Gateway 草稿,各區部署後要在 GigaItApp 發佈才會生效**,發佈前回 404。

| 方法 | 路徑 | operationId | 權限 | 稽核 | 說明 |
| --- | --- | --- | --- | --- | --- |
| GET | `/v1/nas/status` | `netops.nas-status.get` | `netops.nas.read` | — | 接收與 ingest 狀態(不含帳號) |
| GET | `/v1/nas/overview` | `netops.nas-overview.get` | `netops.nas.read` | — | KPI、趨勢、Top 10 發現(不含帳號、IP、路徑) |
| GET | `/v1/nas/heatmap` | `netops.nas-heatmap.get` | `netops.nas.read` | — | 格式同 `/pa/heatmap`,只有計數 |
| GET | `/v1/nas/events` | `netops.nas-events.list` | `netops.nas-log.read` | `meta` | 驗證 / 組態 / 備份 / 系統事件,分頁 ≤ 100 |
| GET | `/v1/nas/file-ops` | `netops.nas-file-ops.list` | `netops.nas-log.read` | `meta` | 檔案操作明細(保留期內),分頁 ≤ 100 |
| GET | `/v1/nas/file-activities` | `netops.nas-file-activities.list` | `netops.nas-log.read` | `meta` | 帳號 × IP × 共用資料夾 × 動作的彙總排行 |
| GET | `/v1/nas/events/export` | `netops.nas-events.export` | `netops.nas-log.read` | `meta` | CSV 匯出(`dataset=events` / `file-ops`);超過同步門檻或逾時回 202 轉工作模式(D6) |
| GET | `/v1/nas/events/exports/{id}` | `netops.nas-events.export-job-get` | `netops.nas-log.read` | `meta` | 查詢匯出工作、`download=true` 下載;只有建立者可查 |
| DELETE | `/v1/nas/events/exports/{id}` | `netops.nas-events.export-cancel` | `netops.nas-log.read` | — | 取消匯出工作(冪等 204) |
| GET | `/v1/nas/findings` | `netops.nas-findings.list` | `netops.nas-log.read` | `meta` | §5 規則結果(查詢時計算,NQ6)與 30 條規則目錄 |
| GET | `/v1/nas/findings/{key}` | `netops.nas-findings.get` | `netops.nas-log.read` | `meta` | 單筆證據 |
| GET | `/v1/nas/settings` | `netops.nas-settings.get` | `netops.nas-log.read` | — | 設定、版本、清單狀態、規則目錄、歷史 |
| PUT | `/v1/nas/settings` | `netops.nas-settings.update` | `netops.nas-settings.write` | `body` | 整份更新(比對版本,不一致回 409 `NETOPS_NAS_SETTINGS_VERSION_CONFLICT`) |

- **發現的 `key` 會隨查詢時間窗滑動而改變**(由規則、主體與首筆時間組成);找不到時回 404 `NETOPS_NAS_FINDING_NOT_FOUND`,前端提示重新整理清單。
- **規則計算逾時**(8 秒)時回同時間長度、同設定版本且 5 分鐘內的最近一次結果,標 `stale: true`、`dataComplete: false`;沒有可用結果才回 503 `NETOPS_CLICKHOUSE_UNAVAILABLE`。
- **規則輸入超過查詢上限**時只計算較新的部分,標 `dataComplete: false` 並在 `incompleteReasons` 列出被截斷的資料集。
- AI(`POST /v1/ai/explanations` 的 `nas-insight` / `nas-finding`)屬 NS-10,NS-8 沒有實作;事件單來源 `nas` 見 §6.4。

### 6.3 權限代碼與畫面節點(`deploy/gateway-rbac.yaml`)

API 權限代碼 `netops.nas.read`、`netops.nas-log.read`、`netops.nas-settings.write` 由 `netops-api` 啟動時自動註冊(OpenAPI `x-permission`),本檔只登記畫面節點與角色。**Gateway 規則:`kind: menu` 節點的 `includes` 只能綁 `.read`**,所以設定頁的寫入權限掛在按鈕節點 `netops.nas-settings.edit`。

```yaml
- { code: netops.group.nas, name: 群暉 NAS, kind: group, parent: netops.app.access, sort: 23, icon: server }
- { code: netops.nas-overview.read, name: NAS 總覽, kind: menu, parent: netops.group.nas, sort: 10, includes: [netops.nas.read] }
- { code: netops.nas-overview.ai, name: AI 摘要, kind: button, parent: netops.nas-overview.read, sort: 10, includes: [netops.ai.use, netops.nas.read] }
- { code: netops.nas-heatmap.read, name: NAS 熱力圖, kind: menu, parent: netops.group.nas, sort: 20, includes: [netops.nas.read] }
- { code: netops.nas-events.read, name: NAS 事件查詢, kind: menu, parent: netops.group.nas, sort: 30, includes: [netops.nas.read, netops.nas-log.read] }
- { code: netops.nas-events.export, name: 匯出, kind: button, parent: netops.nas-events.read, sort: 10, includes: [netops.nas-log.read] }
- { code: netops.nas-findings.read, name: NAS 發現, kind: menu, parent: netops.group.nas, sort: 40, includes: [netops.nas.read, netops.nas-log.read] }
- { code: netops.nas-findings.incident, name: 開事件單, kind: button, parent: netops.nas-findings.read, sort: 10, includes: [netops.incident.write] }
- { code: netops.nas-settings.read, name: NAS 設定, kind: menu, parent: netops.group.nas, sort: 50, includes: [netops.nas-log.read] }
- { code: netops.nas-settings.edit, name: 編輯 NAS 設定, kind: button, parent: netops.nas-settings.read, sort: 10, includes: [netops.nas-settings.write] }
```

| 角色 | 給的節點 |
| --- | --- |
| `netops-admin` | 全部 |
| `netops-viewer` | `netops.nas-overview.read`、`netops.nas-heatmap.read`(只有統計;NQ8) |

- `gateway-rbac.yaml` 屬敏感變更,另一方審查後才合併;測試區由 CI `rbac-test` 套用,正式區由 `rbac-prod`。

### 6.4 事件單來源 `nas`

在 `sources.ts` 加一筆 `IncidentSource`:`code: 'nas'`、`label: '群暉 NAS'`、`kinds: ['finding', 'events', 'file-activity']`;`keysOf` 抽出帳號、IP、共用資料夾;`sanitize` 只留白名單欄位(不存完整路徑與 `message` 原文,同 AD 去掉 `message` 的做法)。每日統計(RP)是否加 `nas` 指標(登入失敗、發現數)列為 NS-10 選做。

---

## 7. 安全與個資

1. **資料分級**:帳號、來源 IP(可對到人)、檔案路徑與檔名屬**個資 / 營業秘密**。明細、發現、設定、匯出只給 `netops-admin`;viewer 只看計數。
2. **存取稽核**:明細、匯出、發現 API 設 `x-audit-level: meta`;設定修改設 `body`(不含機密)。
3. **傳輸**:TLS(NQ2 決定),路徑與帳號才不會在內網明文傳送。TLS 伺服器憑證與私鑰以 Docker secret(`*_FILE`)掛載,由需求方執行主機腳本產生 / 匯入(AI 不讀機密檔,`AGENT.md` §7.5);DSM 7.3.2 不支援雙向 TLS(§2.1),沒有 NAS 用戶端憑證。
4. **來源限制與偽造**:Syslog 沒有認證,任何能連到 51296 的主機都能偽造 NAS 事件。對策:Windows 防火牆只放行 NAS IP;接收端只收 `NAS_ALLOWED_HOSTS`;DSM 7.3.2 不支援雙向 TLS(§2.1)。**剩餘風險**:NAS IP 被冒用時仍可能被偽造,列入 §11。
5. **接收端防護**:單筆訊息上限(例如 8 KB,超過截斷並計數)、同時連線數上限、每秒筆數上限(超過丟棄並計數,不讓 Redis 被灌爆)、TLS 握手逾時;容器日誌**不印訊息內容**,只印計數。
6. **輸出防護**:檔名與路徑是攻擊者可控字串:前端一律以文字顯示(不用 `v-html`);CSV 匯出對 `=`、`+`、`-`、`@` 開頭的欄位加前置字元,防公式注入;API 回應不暴露 Redis 鍵與歸檔實體路徑(`AGENT.md` §7.2)。
7. **ClickHouse 查詢**:只經 `infra/clickhouse` 具名函式,條件一律 `query_params`,表名只用常數。
8. **AI**:只送彙總(筆數、資料夾名稱、副檔名分布、時間分布、規則結果);**不送完整路徑、檔名與原始訊息**;可送帳號與姓名(NQ9 決定,同 D50 ② 只送地端 AI 主機)。

---

## 8. 工作分批與分配(NS-0 ~ NS-13)

每批從最新的 `origin/develop` 開工作分支、提 MR,另一方審查、需求方合併。

| 代號 | 內容 | 負責 / 審查 | 相依 | 敏感變更 | 完成標準 |
| --- | --- | --- | --- | --- | --- |
| **NS-0** | 需求方審閱本規劃書,決定 NQ1–NQ14 | **需求方** | — | — | **已完成(2026-12-14,全部照建議)** |
| **NS-1** | **提供樣本與環境資訊**(§9):DSM 版本、NAS IP / 主機名稱、Log Center 傳送日誌設定畫面截圖、四大類各數筆原始 Syslog(遮罩後)、一天的檔案日誌筆數 | **需求方與 Claude** | — | — | §9 清單交齊;樣本放在 NetOps 外部的指定位置(不進版控,含個資) |
| **NS-2** | **解析對照表與容量報告**:依樣本寫 `docs/NAS-SYSLOG-PARSING.md`(每種訊息 → `category` / `action` / 欄位對照,標出哪些需求事件 DSM 沒有記錄);依筆數重算 §3.4;回頭修正本文件標〔待實測〕處 | **Gemini** / Claude 審查 | NS-1 | 無 | 四大類每個需求事件都標明「有 / 沒有 / 部分」;有的都附遮罩後樣本;容量估算有實際數字 |
| **NS-3** | **決策登記**:ARCHITECTURE 新增 D53(NAS 資料進 Redis / ClickHouse / Parquet 例外、接收容器、保留期)、`AGENT.md` §7.2 補例外、`IMPL-PLAN.md` 列 NS 項目 | **Claude** / Gemini 審查 | NS-0(NQ1) | 無(文件) | 文件合併;決策與 NQ 答案一致 |
| **NS-4** | **埠號登記**:Gateway `BACKEND-GUIDE` §3.3 登記 51296 `netops-nas-receiver`(跨 repo MR,先取得同意) | **Claude** 開 MR / Gateway 負責人合併 | NS-0(NQ11) | 無 | Gateway MR 合併 |
| **NS-5** | **`netops-nas-receiver`**:`backend/src/nas-receiver/`(TCP / TLS Syslog、RFC 5424 / 3164 切訊息與 octet-counting / 換行分隔、主機名稱白名單、大小 / 連線 / 速率上限、分流寫兩條 Stream、狀態 Hash);Compose 服務、`.env*` 範本、主機 TLS 憑證腳本(隱藏輸入) | **Gemini** / **Claude 審查(必要)** | NS-3、NS-4、NS-2(格式) | **Compose、env 範本、機密腳本** | 單元測試(兩種格式、超長、非白名單主機、速率限制、TLS);`test:int` 真 Redis;**部署只重建 `netops-nas-receiver` 時 `netops-pa`、`netops-ad-receiver` 不重啟** |
| **NS-5b** | **接收端權杖遮罩**:`netops-nas-receiver` 在寫 Redis 與轉送測試區**之前**,遮掉 DSM 登入成功(`event_id="0x0014"`)的 `arg_5`(NQ19);只改遮罩的值,訊息其他部分原樣保留;補單元測試 | **Gemini** / Claude 審查 | NS-5、NS-2 | 無(接收端程式) | 遮罩前後、跳脫字元、沒有 `arg_5`、惡意輸入耗時不暴增的單元測試通過;**必須在正式區打開轉送(NS-12)前完成** |
| **NS-6** | **測試區接通**:主機 2 防火牆只放行 NAS IP + portproxy 51296;機密腳本產生 TLS 憑證;DSM 傳送日誌指向測試區;觸發各類測試事件 | RUNBOOK(`deploy/RUNBOOK-nas.md`):**Gemini** / Claude 審查;操作:**需求方與 Claude** | NS-5 | 主機設定 | 測試區 `netops:nas:status:{host}` 有計數、丟棄數為 0 |
| **NS-7** | **ClickHouse 與 ingest**:migration(`nas_events`、`nas_file_ops`、`nas_file_5m`、`nas_heat_*` + MV、TTL 佔位符);`netops-ingest` 即時讀取與解析(純函式 + 樣本測試)、落後告警、依 NQ4 過濾、批次寫入、去重 token、每日 Parquet 冷歸檔(本機 + NAS 各一份,NQ10) | **Gemini** / **Claude 審查(必要)** | NS-2、NS-3、NS-5、**NS-5b** | **DDL / migration** | 解析測試涵蓋 NS-2 全部樣本;`test:int`(寫入、MV 聚合、重讀無重複、歸檔核對)通過 |
| **NS-8** | **API、規則、權限**:§6.2 全部 API(含 OpenAPI 必填欄位)、§5 規則(查詢時計算,NQ6)、`nas/config.json` 設定與版本、事件單來源 `nas`、`gateway-rbac.yaml` 節點與角色 | **Gemini** / **Claude 審查(RBAC 必要)** | NS-7 | **`gateway-rbac.yaml`** | `npm test`、typecheck、OpenAPI 檢查通過;每條規則「剛好超過 / 剛好未超過門檻」與白名單測試;viewer 呼叫明細 API 回 403(BFF) |
| **NS-9** | **前端頁面**:群暉 NAS 群組 5 頁(§6.1)、熱力圖 `metric=nas`、ECharts 圖表、發現證據抽屜與開事件單 | **Gemini** / Claude 審查 | NS-8(API 介面可先以型別定義交接) | 無 | `vitest`、`vite build` 通過;四種主題與 `prefers-reduced-motion` 正常;檔名以文字顯示的測試 |
| **NS-10** | **關聯與 AI**:§5.5 AD / VPN / IP 對照表 / SmartIT / PA 關聯;AI `nas-insight`、`nas-finding`(只送彙總);(選做)RP 每日統計加 `nas` 指標 | **Gemini** / Claude 審查 | NS-8 | 無(RP 若需 migration 則有) | 關聯失敗時標「資料不完整」的測試;AI 送出內容不含路徑的測試 |
| **NS-11** | **測試區驗收**:需求方在**測試用共用資料夾與測試帳號**模擬:連續登入失敗、密碼噴灑、大量改名 / 刪除(假檔案)、開關 SSH、刪除測試快照、安裝測試套件;Claude 寫測試報告並調整門檻建議 | 操作:**需求方與 Claude**;報告:**Claude** | NS-6、NS-9、NS-10 | — | 四大類各規則至少觸發 1 次;測試報告 `docs/test-reports/YYYY-MM-DD-nas-syslog.md` |
| **NS-12** | **正式區上架**:主機 3 防火牆 + portproxy、TLS 憑證、`netops.env` 開關;DSM 新增正式區目的地(或開轉送,NQ3);`develop` → `main` MR | 操作:**需求方與 Claude**(步驟寫在 `deploy/RUNBOOK-nas.md`) | NS-11 | 主機設定 | 正式區收得到;觀察 2 週後依實際分布調整門檻(NQ7) |
| **NS-13** | **後續**:V-c 完成後規則搬到 V-c 引擎(背景執行、冷卻、徽章、通知);個人基準線(p95)規則;(選做)NAS 硬體健康 | Claude / Gemini(屆時決定) | V-c、NS-12 | 視內容 | 另立計畫 |

**建議順序**:NS-0、NS-1(並行)→ NS-2 → NS-3、NS-4 → NS-5 → NS-5b → NS-6 / NS-7 → NS-8 → NS-9 / NS-10(並行)→ NS-11 → NS-12。第一批(NS-1、NS-2)只動文件與樣本,風險最低,不需要任何核准即可開始。

**進度(2026-12-17)**:

| 代號 | 狀態 |
| --- | --- |
| NS-1 | **部分完成**:類別 1–3 有 syslog 原文樣本(共 12 筆,repo 外),**類別 4 未取得**(待補) |
| NS-2 | 已合併(!329):`NAS-SYSLOG-PARSING.md`、§3.4 容量重算、分流只依 `APP-NAME`(NQ18) |
| NS-3 | 已完成(!326) |
| NS-4 | 已完成(Gateway !43) |
| NS-5 | 已合併(!327) |
| NS-5b | 已合併(!331):接收端寫 Redis 與轉送前遮罩 `0x0014` 的 `arg_5` |
| NS-6 | 測試區接通完成(2026-12-15,TCP + TLS、IETF) |
| NS-7 | 已合併(!333):ClickHouse 與 ingest、冷歸檔;NQ23–NQ25 |
| NS-8 | **已合併(!335)、測試區驗收(!336)**:報告 `archive/test-reports/2026-12-16-ns-8-acceptance.md`;待補 viewer 實際 403、DC 取樣、跨共用資料夾 Move |
| NS-9 | 已合併(!338,前端 5 頁);分析儀表板與選單改名(!342) |
| NS-10 | 已合併(!339,關聯與 AI、每日統計 `nas` 指標) |
| NS-11 | 測試區驗收三次:!340、!343(第二次,修正 !344)、!346(第三次,含建立 log !345) |
| NS-12 | **2026-12-17 上正式區**:計畫 `NAS-PROD-PLAN.md`(!347)、release !348;10:07 DSM 改指 `10.10.130.122:51296`,測試區改吃正式區轉送;正式區畫面驗收通過。剩隔天查核與上架驗收報告(`HANDOFF.md`「2026-12-17 收工」) |
| NS-13 | 未開工 |

**NS-9 / NS-10 開工文件**:執行順序與決定以 [archive/GEMINI-PROMPT-NS9-10-RUN.md](archive/GEMINI-PROMPT-NS9-10-RUN.md) 為準;各批範圍見 [archive/GEMINI-PROMPT-NS9.md](archive/GEMINI-PROMPT-NS9.md)、[archive/GEMINI-PROMPT-NS9-ADDENDUM.md](archive/GEMINI-PROMPT-NS9-ADDENDUM.md)、[archive/GEMINI-PROMPT-NS10.md](archive/GEMINI-PROMPT-NS10.md)。NS-5b ~ NS-8 的提示詞:[NS5b](archive/GEMINI-PROMPT-NS5b.md)、[NS7](archive/GEMINI-PROMPT-NS7.md)、[NS8](archive/GEMINI-PROMPT-NS8.md)。

**目前卡點**:

- ~~主機 3 校時~~:2026-12-17 已完成(時間來源 `gsmc-dc3`、`w32time` Running / Automatic)。
- `adCorrelationEnabled` 要開啟前,需先做 DC 端取樣(4625 / 4771 / 4776,R11)。
- 類別 4(系統狀態)樣本與 NA-4 自動封鎖樣本待補。
- 測試區沒有只含 `netops-viewer` 的測試帳號,viewer 實際 403 待 NS-9 畫面驗收時補測。
- 遮罩只認 `0x0014`,維持不改成允許清單(NQ22)。已知限制見 `docs/archive/test-reports/2026-12-15-ns-5b.md` §6。
- 正式區開轉送前要確認正式區映像含 NS-5b(NQ19)。

---

## 9. 需求方要先提供的東西

1. **NAS 基本資料**:**已取得**(DSM 7.3.2-86009 Update 1、`10.10.130.31`、`GSMC-NAS`、網域 GSMCTW,§2.0);仍缺:是否有第二台 NAS 也要納管。
2. **這台 NAS 是不是 `10.10.130.31`**:**已確認是**(就是 `docker-folder` 備份目的地),歸檔位置見 NQ10。
3. **Log Center 設定**(**已取得**,2026-12-15,§2.1):「傳送日誌」設定畫面(協定、格式、能否多個目的地、TLS 選項);檔案傳輸日誌設定畫面(可選的操作類型、能否依資料夾設定)。
4. **原始 Syslog 樣本(遮罩後,每類各 3–5 筆)**(**已取得,類別 4 除外**:2026-12-15 共 12 筆,格式見 §2.4;下列事件中類別 1–3 也只取得一部分,缺哪些由 NS-2 逐項標明):可先在 DSM 送到一台測試用 Syslog 接收器(或 DSM 自己的 Log Center 接收)擷取。**遮罩規則**:帳號換成 `user01` 這類代號、IP 最後一段換成 `x`、路徑只保留結構(`/share/dirA/file01.docx`),**不改訊息的格式與欄位順序**。需要的事件:
   - 類別 1:DSM 登入失敗 / 成功(管理員)、SSH 登入失敗 / 成功、SMB 登入失敗(AD 帳號與本機帳號各一)、自動封鎖觸發、帳號鎖定。
   - 類別 2:SMB 的 create、write、rename(改副檔名)、move、delete、read 各一;File Station 下載一筆(若有用)。
   - 類別 3:新增本機使用者、加入 administrators、修改共用資料夾權限、開 / 關 SSH、改 SMB 最小協定、防火牆規則變更、工作排程新增(使用者定義指令碼)、Log Center 設定變更。
   - 類別 4:建立 / 刪除快照、停用快照排程、Hyper Backup 成功 / 失敗、套件安裝 / 更新、正常重新開機、(若有紀錄)異常斷電後開機。
5. **量**(**部分已取得**:Connection 約 100 筆 / 小時;File Transfer Delete + Rename 約 15,000 筆 / 天;Write 未開):一個一般工作日與一個尖峰日的檔案傳輸日誌筆數(Log Center 可篩選日期查總數);使用者數與共用資料夾數。
6. **清單**:敏感共用資料夾、管理員帳號、會大量讀寫的服務帳號(備份、同步、防毒、索引)、IT 管理用 IP / 網段、允許安裝的套件、預期每天成功的 Hyper Backup 工作名稱。
7. **信任網域**(**待系統工程師確認**):GSC、GIGAS… 的完整名稱、各信任的方向、哪些網域的帳號實際使用 NAS(NQ15)。
8. **網段**:NAS 與一般用戶端是否在同一網段(決定 PA 能不能看到 NAS 流量,§5.5)。

---

## 10. 需求方決定(NQ1 ~ NQ15)

**需求方 2026-12-14 決定:全部照建議(各列選項 ①;NQ15 同日追加,也照建議)。** 「決定」欄是採用的選項;NQ3 的 ② 保留為 DSM 不支援多目的地時的備案,NQ10 依 §9 第 2 項確認結果執行。

| # | 決策 | 選項(建議在前) | 影響 | 決定(2026-12-14) |
| --- | --- | --- | --- | --- |
| **NQ1** | 核准 NAS 事件進 Redis / ClickHouse / Parquet(`AGENT.md` §7.2 新例外)與保留期 | **① 照 §4.3**(`nas_events` 正式 90 天 / 測試 3 天、`nas_file_ops` 30 天 / 1 天、彙總 1–5 年、歸檔 1 年);② 縮短 `nas_file_ops` 到 14 天;③ 不核准(只能做即時、無歷史) | ③ 則規則與鑑識都做不了,計畫不成立;核准後登記 D53(NS-3) | ① |
| **NQ2** | 傳輸協定 | **① TCP + TLS(DSM 支援雙向 TLS 就用)**;② TCP 明文(同 AD 接受內網明文);③ UDP(需另做 UDP 轉送,portproxy 不支援) | ① 要多一份憑證與機密腳本;② 路徑與帳號在內網明文 | ① |
| **NQ3** | 測試區 / 正式區怎麼各收一份 | **① NAS 直接送兩個目的地(DSM 支援時)**;② 正式區接收端轉送測試區(比照 D52);③ 先只送測試區,驗收後改送正式區 | ② 多一段轉送程式;③ 正式區上線前沒有真實資料比對 | ①(DSM 不支援多目的地時用 ②) |
| **NQ4** | 檔案日誌存多少 | **① 選項 A:Delete / Rename / Write 存明細、Read 只存敏感資料夾明細,全部存 5 分鐘彙總**;② 全部存明細;③ 只存彙總。另:Redis 檔案 Stream 保留 **2 小時(建議)** | NS-2 算出實際量後可再調;③ 勒索軟體鑑識看不到路徑 | ① |
| **NQ5** | 敏感資料夾與白名單由誰維護 | **① 需求方先提供初始清單,之後網管在「NAS 設定」頁維護**;② 寫死在設定檔由 AI 改 | 沒有清單時 NF-5 不執行、NF-1 ~ NF-3 誤報較多 | ① |
| **NQ6** | 第一版規則怎麼跑 | **① `netops-api` 查詢時計算「發現」,V-c 完成後搬過去**;② 等 V-c 完成再做規則;③ 先在 `netops-ingest` 做 NAS 專用引擎與告警表 | ② 規則上線時間綁在 V-c(仍等 X11);③ 和 V-c 重複,之後要整併 | ① |
| **NQ7** | 門檻初始值 | **① 照 §5 建議,NS-2 依樣本分布修正,正式區觀察 2 週再調**;② 需求方直接指定 | — | ① |
| **NQ8** | 誰能看什麼 | **① viewer 只看總覽與熱力圖計數;明細、發現、設定只給 netops-admin**;② viewer 也可看發現(不含路徑) | 同 AD 儀表板(AV-4)與 VPN 的個資慣例 | ① |
| **NQ9** | AI 可以送什麼 | **① 彙總 + 帳號 / 姓名(地端 AI 主機,同 D50 ②),不送路徑、檔名、原文**;② 只送匿名彙總(帳號換代號) | ② AI 無法指出「誰」 | ① |
| **NQ10** | 冷歸檔放哪裡 | **①(已確認適用)被監控的 NAS 就是 `10.10.130.31`(備份目的地),冷歸檔不能只放在它身上:改放主機本機(WSL 資料目錄)或另一台儲存**;② 照 AD 放 `giga-netops/{env}/nas-archive/` | 被監控的 NAS 遭勒索時,同時失去它自己的歸檔紀錄 | ①;**需求方 2026-12-15 決定:「主機本機 + NAS 各一份」**(見下方 NQ16–NQ20 說明) |
| **NQ11** | 埠號 | **① 51296(在 Gateway `BACKEND-GUIDE` §3.3 登記,跨 repo MR)**;② 其他埠號 | 動 Gateway repo,需同意(工作區 AGENT §4.2) | ① |
| **NQ12** | 非上班時段 | **① 平日 20:00–07:00 + 週末與國定假日(設定頁可改)**;② 沿用 AD 規則 9c 的 01:00–05:00 | ② 對下班後下載的偵測太窄;國定假日清單來源要另定 | ① |
| **NQ13** | 分工 | **① 後端 Claude、前端 Gemini、互相審查(本文件 §8)**;② 全部由一方實作、另一方審查 | — | ①;**2026-12-15 變更**:NS-2、NS-5 ~ NS-10(NS-6 為 RUNBOOK 撰寫)改 Gemini 實作、Claude 審查,NAS 與主機操作改需求方與 Claude 一起做(§8) |
| **NQ14** | 是否把 NC-7(Log Center 設定變更)與 NB-7(Syslog 靜默)列入第一版 | **① 列入(需求原文沒有,但能偵測「先關 log 再動手」)**;② 不列入 | — | ① |
| **NQ15** | NAS 帳號的群組與身分資料從哪裡來、是否涵蓋其他信任網域(2026-12-14 追加) | **① 第一版不從 NAS 撈群組;GSMCTW 帳號沿用 AD Agent 目錄同步(AO),其他網域帳號標示「外部網域帳號」;連線日誌累積後統計各網域帳號用量,再決定是否在 WHOLESUN / GSC 等網域的 DC 安裝 AD Agent(另立項目)**;② 現在就規劃其他網域的 AD Agent;③ 經 NAS 讀取群組(需連 NAS,違反「不連 NAS」範圍) | ② 要各網域 DC 的權限與防火牆,範圍超出 NAS;③ 不採用 | ①(需求方 2026-12-14「依建議」) |

### 2026-12-15 追加決定(NQ16 ~ NQ20)

需求方 2026-12-15 對下列事項的決定,**各批提示詞逐條照抄並註明「照做,不要重新討論」**。

| # | 決策 | 需求方決定(2026-12-15) | 影響 |
| --- | --- | --- | --- |
| **NQ16** | NS-5b ~ NS-10 怎麼做 | 「NS-5b 到 NS-10 一次寫完」(提示詞) | 五份提示詞一次備齊(`GEMINI-PROMPT-NS5b / NS7 / NS8 / NS9 / NS10.md`);仍是各批獨立 MR、依 §8 順序、一批合併 `develop` 後才開下一批,**不合併成一個 MR** |
| **NQ10(確認)** | 冷歸檔位置 | 「主機本機 + NAS 各一份」:**本機 WSL 資料目錄是主要的一份**(`/srv/giga-netops/{env}/nas-archive/`),再複製一份到 NAS `giga-netops/{env}/nas-archive/`;**NAS 那份失敗不影響本機那份** | NS-7 歸檔先寫本機、驗證後再複製;NAS 複製失敗只記錄與重試,不刪本機;因被監控的 NAS 遭勒索時仍保有本機那份 |
| **NQ17** | SMB 登入失敗的替代來源(R11) | 「AD 4625/4771 + DSM 自動封鎖」:AD 帳號用 NetOps 已在收的 AD 4625 / 4771,以來源 IP 對應到 NAS 存取;本機帳號用 DSM 自動封鎖事件 | NS-8 的 NA-1 ~ NA-3 SMB 部分用這兩個來源;各自涵蓋範圍與限制見 R11 |
| **NQ18** | 接收端分流 | 方案 1:**只依 `APP-NAME`**,`WinFileService` 進 `files`,其餘進 `events`(!329 已合併) | NS-7 以此為前提:`files` 只有檔案日誌 |
| **NQ19** | DSM 登入權杖遮罩 | 接收端在**寫 Redis 與轉送之前**,遮掉 DSM 登入成功(`event_id="0x0014"`)的 `arg_5`;**必須在正式區打開轉送前完成** | 新增 NS-5b(§8);NS-7 解析端仍丟棄 `arg_5`、歸檔不含原文(縱深防禦) |
| **NQ20** | NAS 與主機 2 的 32 秒時間差(R12) | 已查明(2026-12-15):不是 NAS 的問題,是主機 2、3 的 Windows 時間沒有同步;主機 2 已校正(需求方同意),主機 3 待處理 | NS-10 開工條件:主機 3 時間已同步;NS-12 上線前也要完成 |
| **NQ21** | NS-5b 上線前已進測試區 Redis Stream `netops:nas:log:events` 的 `0x0014` 權杖原文 | **不提前清除,等 2 天保留期自然修剪(約 12-17)**。來源:需求方 2026-12-15 決定(NS-5b / NS-7 期間) | 12-17 前測試區 Redis 仍可能有舊權杖原文;ClickHouse 與歸檔不含(NS-7 解析端丟棄 `arg_5`) |
| **NQ22** | 遮罩範圍 | **維持只遮 `0x0014` 的 `arg_5`**,不改成允許清單。來源:需求方 2026-12-15 決定(NS-5b / NS-7 期間) | 其他登入事件(如 SSH)如果日後出現權杖,要取樣後另開 MR |

### 2026-12-15 ~ 12-16 追加決定(NQ23 ~ NQ29)

需求方決定,**照做,不要重新討論**。

| # | 決策 | 需求方決定 | 影響 |
| --- | --- | --- | --- |
| **NQ23** | rename / move 的敏感判斷(2026-12-15,!333) | 「S2 rename/move 來源或目的任一方在敏感共用資料夾就 sensitive=1」 | 移入敏感共用資料夾也算敏感;NF-6 可升 `critical` |
| **NQ24** | 測試區 `nas_file_ops` TTL(2026-12-15,!333) | 2 天 | 取代 NQ1 的測試區 1 天;環境變數下限 2(§4.3) |
| **NQ25** | 本機歸檔位置(2026-12-15,!333) | 維持 `/srv/giga-netops/{env}/nas-archive` | **已知風險**:位於 `netops-api` 可寫的資料目錄下 |
| **NQ26** | SMB 傳輸日誌收哪些操作(2026-12-16) | 「系統討論後,只做這三個項目的紀錄」:只收 **Move、Delete、Rename**;Create、Write、Read、Permission change 不開 | NF-3 / NF-4 / NF-5 改 `no-source`;NF-1 rename + move 都有來源;NF-6 不含 read;NC-3 檔案 ACL 不收集,共用資料夾權限設定仍待樣本;NF-7 預設停用(`fileLogSilentEnabled`,!335 note 2156:需求方「兩項都可以」);§3.4.2 估算不適用 |
| **NQ27** | NS-10 開工條件(2026-12-16) | 現在就開工(主機 2 已校時);**主機 3 校時改為 NS-12 上正式區前的必要條件** | 取代 NQ20 的「NS-10 開工條件:主機 3 時間已同步」 |
| **NQ28** | NS-9 / NS-10 怎麼做(2026-12-16) | 「請gemini一次做完前端跟AI功能，以及後續項目」「之後一次驗收」:兩個疊在一起的 MR(NS-10 分支從 NS-9 分支開),最後一起做 NS-11 驗收 | 取代 NQ16「上一批合併後才開下一批」 |
| **NQ29** | 後續項目(2026-12-16) | 做「NS-8 審查小修」與「每日統計加 `nas` 指標(RP)」(原選做改為要做);**保留天數 CI 一致性檢查不做** | 放在 NS-10 MR,見 `archive/GEMINI-PROMPT-NS9-10-RUN.md` §3 |
| **NQ30** | 加收「建立」(2026-12-16) | 需求方原話:「NAS 將於 2026-12-17 起新增『建立』檔案的 log」「建立的 log 中,若出現大量 js、python 等程式或套件檔,或建立危險類型的檔案,要有提示」;清單與門檻「照預設值交出」 | 取代 NQ26:收 Move / Delete / Rename / Create;NF-3、NF-4 恢復,新增 NF-8、NF-9(!345,提示詞 `archive/GEMINI-PROMPT-NS-FIX2-CREATE.md`) |
| **NQ31** | 大量建立的帳號(2026-12-17) | 需求方:「s105002開會時會提出是否異常,保留異常」 | 不加白名單、不改門檻;NF-3 照常觸發(30 分鐘內合併一筆) |

---

## 11. 風險與未確認事項

| # | 項目 | 說明 / 對策 |
| --- | --- | --- |
| R1 | DSM 不一定記錄需求列的每一種事件 | 例如「下載」可能只記 read、快照自動 / 手動刪除可能無法區分、AD 帳號登入失敗原因可能沒有;NS-2 逐項標「有 / 沒有 / 部分」,沒有的規則改用替代訊號或明確標示做不到,**不假裝有** |
| R2 | 檔案日誌量超出預期 | §3.4 取捨;Redis 檔案 Stream 只留 2 小時;ingest 落後告警 |
| R3 | Syslog 遺失 | TCP 斷線、接收端重建期間的訊息可能遺失;**沒有 FTP 對帳可補**(和 PA / AD 不同)。對策:接收端重建時間最短化;NB-7 靜默告警;畫面標示接收中斷的時段為「資料不完整」 |
| R4 | 重複 | NAS 端重送可能有少量重複;規則門檻不受少量重複影響。實收原文帶 `[meta sequenceId]`,能否用於去重(重啟後是否歸零)〔待實測,NS-7 時確認〕 |
| R5 | 偽造 | §7.4;DSM 7.3.2 不支援雙向 TLS(§2.1) |
| R6 | 監控的 NAS 也是備份目的地 | NQ10;建議 NAS 備份另有離線 / 異地副本(非 NetOps 範圍) |
| R7 | 主機 2 記憶體 | 新容器 + Redis 使用量上升;NS-6 前先看主機 2 WSL 記憶體,必要時排維護調整 |
| R8 | 規則門檻與實際使用差異大 | 查詢時計算的「發現」沒有冷卻,誤報多時頁面會很吵;以白名單與觀察期調整,V-c 後再加冷卻 |
| R9 | NAS 硬體健康 | 需求沒列;RAID 降級、硬碟壞軌也會影響可用性,可在 NS-13 或另立項目;2026-12-14 畫面已有多次「Volume 1 空間不足」警告 |
| R10 | NAS 現況資安(2026-12-14 查閱,非 NetOps 範圍,交需求方處理) | ① 以內建 `admin` 帳號、只用密碼登入 DSM,未開 2FA(DSM 也在提示);② DSM 用 HTTP 5000 明文登入,建議改 HTTPS 5001;③ SSH、FTP(明文)、SNMP、NFS、Python2 啟用中,不需要的建議關閉;④ 多個共用 AD 帳號(部門 / 印表機 / 通用帳號)從不同電腦存取,NAS 規則對「人」的歸屬會失準(§5.5 改以來源 IP 對照補足);⑤ 有本機使用者的「描述」欄疑似寫了密碼提示,建議清除;⑥ 有用戶端仍用 SMB2.1。**2026-12-15 查閱**:⑦ 自動封鎖有開(5 分鐘內失敗 10 次封鎖 IP,不自動解除);⑧ 帳號保護沒開;⑨ 內建 `admin` 沒停用、沒有 2FA(administrators 群組有開 Adaptive MFA) |
| R11 | DSM 不記錄 SMB 登入失敗 | 本機帳號實測,AD 帳號未測。替代來源已決定(NQ17,2026-12-15):AD 帳號用 AD 4625 / 4771(以來源 IP 對應 NAS 存取),本機帳號用 DSM 自動封鎖事件。**現況(2026-12-16)**:AD 對應已實作但 `adCorrelationEnabled` 預設關閉,DC 端取樣尚未做;取樣時除 4625 / 4771 也要看 4776(以 IP 連線走 NTLM,DC 上可能只有 4776),確認來源欄位記的是用戶端還是 NAS 後才決定是否開啟。開啟前 NA-1 ~ NA-3 不涵蓋 AD 帳號的 SMB 登入失敗。自動封鎖樣本仍〔待實測〕,且要 5 分鐘 10 次才觸發,低速噴灑看不到 |
| R12 | 主機 Windows 時間未同步(原「NAS 與主機 2 差 32 秒」) | **原因(2026-12-15 查明)**:主機 2、主機 3 的 Windows 時間來源都是 `Free-running System Clock`,沒有同步任何來源;主機 2 慢約 32 秒、主機 3 慢約 35 秒。NAS 的 NTP 是 `gsmc-dc3`,**NAS 時間是對的**。**主機 2 已處理**(需求方同意,Claude 執行,§2.5):`w32time` 改同步 `gsmc-dc3`,14:07 起與 DC 相差 0.0003 秒,NAS 訊息時間與主機 2 收到時間已一致。**主機 3 待處理**:上面有舊系統,需求方挑空檔另外安排,**NS-12 上線前必須完成**(`RUNBOOK-nas.md` §6.0)。NS-10 不再等主機 3(NQ27,2026-12-16);主機 3 校時是 NS-12 上正式區前的必要條件。2026-12-15 14:07 前收到的測試區資料,`receivedAt` 比真實時間慢約 32 秒,關聯分析時留意 |
