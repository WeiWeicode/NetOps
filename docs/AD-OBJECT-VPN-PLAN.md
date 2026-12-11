# NetOps AD 網域物件與 VPN 群組連動企劃(AO)

> 狀態:**已定案(需求方 2026-12-10:§11 Q1–Q10 全部照建議;Q11 已確認;SmartIT 串接 Q12–Q15 照建議;Q16–Q18 已定)**,AO-1 完成(!292)、AO-2 待 Gemini 開工(2026-12-10 Claude 撰寫;同日補 GSMC-DC1 唯讀實測,§2)。目錄同步的 ad-agent 之後也是 Windows 更新派送的執行者(工作通道見 [WINUPDATE-KB-PLAN.md](WINUPDATE-KB-PLAN.md) §4)。時程以 NexusPlan 甘特圖為準,本文件不列日期。
> 需求來源:需求方 2026-12-10:「AD 上的 Agent 能撈取網域物件,目標是撈取 VPN Group 與 PA 的 VPN 做連動」(1-1 VPN 使用紀錄 Tab 與 AD 群組連動;1-2 AD 網域新增看物件的頁面,VPN 群組物件可連到 PA VPN 使用紀錄)。附 GSMC-DC1「Active Directory 使用者和電腦」截圖(`VPN Group` OU)。
> 相關文件:[AD-AGENT-PLAN.md](AD-AGENT-PLAN.md)(AD Agent、`netops-ad-receiver`,ARCHITECTURE D49)、[VPN-REPORT-PLAN.md](VPN-REPORT-PLAN.md)(VPN 使用紀錄,帳號正規化 §3-6)、[INCIDENT-REPORT-PLAN.md](INCIDENT-REPORT-PLAN.md)(事件單、SQL Server `netops` schema,D51)、[AD-VIZ-PLAN.md](AD-VIZ-PLAN.md)(IP 對照表、NaNa 對照)。

---

## 0. 建議摘要

1. **Agent 加「目錄同步」模式,只在每個網域指定一台 DC 開啟**:以 DC 本機 `SYSTEM`(電腦帳號)身分用 LDAP 讀網域物件,不需另建服務帳號與密碼;每 15 分鐘增量(`uSNChanged`)、每天一次完整快照。
2. **只撈判斷需要的屬性**(帳號、姓名、部門、OU、群組成員、啟用 / 停用、最後登入、密碼設定旗標、說明),**不撈任何密碼雜湊、不撈 `userCertificate` 等大型屬性**。
3. **快照寫 SQL Server `netops` schema**(沿用 IR / RP 的 D51 帳號與 Drizzle),保存「目前狀態 + 異動歷史」;群組成員要和 VPN 連線紀錄 join,用關聯式資料庫最直接。
4. **VPN 群組的辨識用設定**:預設「`VPN Group` OU 底下的群組」,說明欄 `VPN for X to Y(IP)` 自動解析出「目標系統 + IP」,網管可在畫面上修正。
5. **群組能連哪裡以 PA 安全原則為準**(NetOps 已有規則快照),AD 說明欄只當參考——實測兩者有多處不一致。**實際使用直接看 TRAFFIC 的 `src_user` 與命中規則**(VPN 規則都已轉送 NetOps),所以「名單盤點」與「實際使用 vs 授權」可以一起做。
6. **第一版群組成員以「目前」為準**,歷史時點靠異動紀錄(快照差異 + 已收集的 4728 / 4729 / 4732 / 4733 / 4756 / 4757 事件)補,不追溯 Agent 上線前。
7. **PA 還對應了 `wholesun.com.tw` 的 11 個 VPN 群組**,第一版只同步 gsmc,wholesun 要另裝 Agent(Q10)。
8. **和 SmartIT 串接三項**(AO-7,§7.1):VPN 主機名稱對 SmartIT(非公司電腦連 VPN)、AD 電腦沒被 SmartIT 納管、停用帳號仍是電腦使用者。

## 1. 目標與範圍

| 項目 | 內容 |
| --- | --- |
| 1-1 | 「防火牆 PA-560 › VPN 使用紀錄」與 AD 群組連動:連線紀錄顯示帳號所屬的 VPN 群組、可依群組篩選;新增「VPN 群組」分頁看每個群組的成員與使用狀況;列出權限盤點異常 |
| 1-2 | 「AD 網域」群組新增「網域物件」頁:OU 樹 + 物件清單(使用者、群組、電腦、OU),物件明細可跳到 VPN 使用紀錄、AD 事件、SmartIT 端點 |
| 不做 | **寫入 AD**(新增 / 移除群組成員、停用帳號一律在 ADUC 由網管手動做,NetOps 只給建議與清單);讀密碼相關屬性;GPO 內容解析 |
| 使用者 | 網管(`netops-admin`);內容含姓名、部門、群組成員,`netops-viewer` 不給 |

## 2. 現況

| 項目 | 現況 |
| --- | --- |
| AD Agent(`ad-agent/`,Rust) | 只讀 Windows 事件紀錄(Security / System / Directory Service / DNS Server),經 `netops-ad-receiver`(:51295,明文 HTTP + 每台 DC 一把 Token)→ Redis → ClickHouse `ad_events`。**不讀目錄物件** |
| 已裝 Agent 的 DC | GSMC-DC1(`gsmc.com.tw`);`gsc`、`ygdmc` 尚未安裝(AD-AGENT-PLAN AD1) |
| VPN 使用紀錄 | `pa_globalprotect`(ClickHouse 1 年)、`vpn_session`(SQL Server);帳號已正規化為大寫 `sAMAccountName`(`GSMCTW\s112009` → `S112009`) |
| 群組異動事件 | 4728 / 4729 / 4732 / 4733 / 4756 / 4757 已在 Agent 的 23 種稽核事件內,存在 `ad_events`(只留 90 天) |
| 網域實測(2026-12-10 GSMC-DC1 唯讀 PowerShell) | `gsmc.com.tw`(子網域 `yc.gsmc.com.tw`;與 gsmc.gsc.com.tw、wholesun.com.tw、gsc.com.tw、ct.com.tw、gigasolar.com.cn 雙向信任);DC 3 台:GSMC-DC1 `10.10.130.3`、DC2 `.4`、DC3 `.5`;使用者 533(啟用 369)、群組 406、電腦 439、OU 216 → 完整快照很小 |
| VPN 群組實測 | OU `OU=VPN Group,DC=gsmc,DC=com,DC=tw`,27 個全域群組、**沒有巢狀**;VPN 使用者共 86 人(= `VPNuse` 成員數),其中 18 人 AD 超過 90 天沒登入;停用帳號與離職 OU 帳號目前不在 VPN 群組;`VPN-GSMC-ALL`、`VPN-GSMC-HRM`、`VPN-GSMC-Internet` 成員 0;成員最多的是 `VPN-GSMC-Notes` 47、`VPN-GSMC-BPM` 43、`VPN-GSMC-FS(dfs1)` 37 |
| PA GlobalProtect(2026-12-10 網管截圖與規則匯出) | 入口網站 `global_portal` 驗證用 `auth_AD`;閘道 `global_gateways` 驗證用 `google_OTP`(第二道驗證);用戶端設定 `client_pool` 不分使用者,**VPN 內網 IP `172.16.3.0/24`**、全通道(`0.0.0.0/0`);Zone `sslvpn`(`tunnel.1`)開 User-ID。Group Mapping 兩組:`gsmctw_AD`(gsmc.com.tw 的 VPN 群組)與 **`wholesun_AD`(`DC=wholesun,DC=com,DC=tw`,11 個 `vpn-wholesun-*` 群組)**,每 300 秒更新 |
| PA 驗證設定(2026-12-10 截圖) | Authentication Profile 5 個:`gsmctw_AD`、`wholesun_AD`(LDAP)、`gsmctw_OTP`、`wholesun_OTP`、`Full_OTP`(RADIUS);**Allow List 全部是 `all`**(`gsmctw_OTP` 另列一個個人帳號)。入口網站 / 閘道用的 `auth_AD`、`google_OTP` 不在 Profile 清單,應是 Authentication Sequence(串上述 Profile)。→ **能不能登入 VPN 不看 AD 群組**,看 AD 帳密 + OTP;`VPNuse` 只決定登入後能連 DC(DNS / Kerberos / LDAP / KMS)與 SmartIT,沒有它連進來也幾乎什麼都連不到 |
| PA 安全原則 | 33 條 Tag `VPN` 規則(#140–#173),Source Zone `sslvpn`、Source User 為上述 AD 群組;全部掛 Log Forwarding `netops-forward`(TRAFFIC 經 syslog 送 NetOps,**ClickHouse 的 `src_user`、`rule` 欄位已有 VPN 使用者與命中規則**);多數加 Schedule `SSLVPN time`;`VPN-GSMC-All` 規則已停用;10 條規則從未命中(例 `VPN-GSMC-HRM`、`VPN-GSMC-LeaveSystem`、`VPN-GSMC-GSC-FS2`、`VPN-GSMC-YGSMC_*`、`VPN-Wholesun-ERPGP`、`VPN-Ameri-GSMC-BPM`) |
| 截圖觀察(GSMC-DC1) | OU `VPN Group` 下約 27 個「安全性群組 - 全域」:`VPN-<公司>-<目標>`(公司:GSMC、Certone、Ameri),說明欄多為 `VPN for <公司> to <系統>(<IP>)`;`VPNuse` / `VPNuse-Ameri` 說明為「可以用 VPN 權限」(推測是 GlobalProtect 登入資格);成員跨 OU,有工號帳號(`S086004`)也有非工號帳號(`Ameri1`~`Ameri6`、`C113005`);網域另有「離職員工」「離職電腦」等 OU |

## 3. 架構選擇:誰去讀 AD

| 方案 | 做法 | 優點 | 缺點 |
| --- | --- | --- | --- |
| **A(建議,照需求)** | AD Agent 新增目錄同步:以 Wldap32 `ldap_bind_s`(Negotiate、目前身分 = DC 電腦帳號)連本機 `localhost:389`,分頁查詢後送 `netops-ad-receiver` | 不用另開服務帳號與密碼;DC 本機查詢不走網路;沿用 Agent 的 Token、心跳、Outbox 重送 | 要改 DC 上的 Agent 並重新簽章發版(DC 是最高權限主機);資料經**明文 HTTP**(AD4)傳到 receiver |
| B | `netops-api` 用唯讀服務帳號以 LDAPS(636)直連各網域 DC | 不動 DC;加密傳輸;要多網域時只加設定 | 要建服務帳號、密碼放機密檔;容器要能連各 DC 的 636(主機 2、3 防火牆);偏離「AD 資料由 Agent 收」的現有架構 |

**建議 A**,並以 §4.3 限制屬性降低明文傳輸的風險。若需求方介意目錄資料走明文(§11 Q2),改 B 或替 receiver 加 TLS。

## 4. Agent 目錄同步(AO-1)

### 4.1 設定(`agent.toml` 新增)

```toml
[directory]
enabled = false            # 每個網域只在一台 DC 開啟,避免重複
incremental_minutes = 15   # 增量:uSNChanged > 上次水位
full_hour = 3              # 每天 03:xx 完整快照(也用來偵測刪除)
base_dn = ""               # 空白 = 網域根(defaultNamingContext)
page_size = 500
```

### 4.2 流程

1. 讀 `rootDSE` 取 `defaultNamingContext`、`highestCommittedUSN`、`dnsHostName`。
2. **增量**:`(uSNChanged>=<水位>)`,物件類別限 `user`、`group`、`computer`、`organizationalUnit`;水位存 `state/directory.json`(和事件 bookmark 分開)。**USN 每台 DC 各自獨立**,換 DC 必須重新完整快照(`invocationId` 改變時自動觸發)。
3. **完整快照**:同樣條件不加 USN,送出時帶 `snapshotId` 與總筆數;receiver 收齊所有分段才標為完成,後端以完整快照比對出「被刪除的物件」。
4. 分段送 `POST /ad/v1/directory`(每段 ≤ 500 筆,gzip),失敗進 Outbox 重送;心跳加 `directory.lastSyncAt`、`directory.lastError`、`directory.objectCount`。
5. 「立即同步」:畫面按鈕 → 後端設旗標 → Agent 下一次心跳的回應帶 `directoryResync: true` → Agent 做一次增量(冷卻 5 分鐘)。receiver 不主動連 Agent。
6. 量估:截圖網域約數千物件,完整快照壓縮後約 1–3 MB,每天一次;增量通常 0–數十筆。

### 4.3 屬性白名單(其餘一律不讀)

| 類別 | 屬性 |
| --- | --- |
| 共通 | `objectGUID`(主鍵)、`distinguishedName`、`objectClass`、`name`、`description`、`whenCreated`、`whenChanged`、`uSNChanged` |
| user | `sAMAccountName`、`userPrincipalName`、`displayName`、`department`、`title`、`mail`、`userAccountControl`(只取停用、密碼永不過期、不需密碼三個旗標;**AD 不會維護 UAC 的鎖定位元**,鎖定改看 `lockoutTime`,Q16)、`lockoutTime`、`lastLogonTimestamp`、`pwdLastSet`、`accountExpires`、`memberOf` |
| group | `sAMAccountName`、`groupType`(安全性 / 發布、網域本機 / 全域 / 萬用)、`member`(大群組用範圍取值 `member;range=`)、`managedBy` |
| computer | `sAMAccountName`、`dNSHostName`、`operatingSystem`、`operatingSystemVersion`、`lastLogonTimestamp`、`userAccountControl`(停用) |
| OU | `ou`、`gPLink` 只取「有無」 |

**不讀**:`unicodePwd`、`ms-Mcs-AdmPwd` / LAPS、`userCertificate`、`thumbnailPhoto`、`msDS-KeyCredentialLink`、BitLocker 復原資訊(`msFVE-*`)等。`lastLogonTimestamp` 只有 9–14 天精度,畫面標「約」。

## 5. 後端與資料(AO-2)

### 5.1 接收

`netops-ad-receiver` 新增 `POST /ad/v1/directory`:驗 Token(同一把,Token 對應的 `domain` 必須等於 payload 的網域)、檢查屬性白名單(多的欄位直接丟掉)、寫 Redis Stream `netops:ad:dir`(TTL 2 天)。`netops-api` 背景工作讀 Stream,把一次增量 / 一個完整快照在**一個交易**內寫進 SQL Server。

**資料格式以 AO-1 為準**(MR !292):型別 `ad-agent/src/directory/payload.rs`、範例 `ad-agent/tests/fixtures/directory-payload.json`(`schemaVersion: 1`;`sync.kind` full / incremental、`runId`、`snapshotId`、`segment` / `segmentCount` / `totalObjects`、`invocationId`、`highestCommittedUsn`)。AO-1 審查提出、receiver 與寫入工作必須做到:

1. 解 gzip 並**限制解壓後大小**(防壓縮炸彈);白名單在 receiver 再過濾一次。
2. Token 的網域 ≠ payload `domain` 一律拒絕。
3. 同一 `runId` + `segment` 重送(Agent 重啟後會重送)要冪等忽略。
4. 一次執行(`runId`)**收齊所有分段才套用**;逾時沒收齊的整批丟棄,不部分套用。
5. 完整快照的物件數**比上次少很多**(門檻可設定,預設 20%)時不標記刪除,記錄警告等人工確認,避免讀取異常誤刪。
6. 「目前是否鎖定」由後端依 `lockoutTime` + 網域鎖定時間判斷(`lockoutTime` 缺省 = 不明,不當成未鎖定)。

### 5.2 資料表(SQL Server `netops` schema,沿用 D51 的 `netops_app` / `netops_migrate`)

| 表 | 內容 |
| --- | --- |
| `ad_object` | 目前狀態:`object_guid`(PK)、`domain`、`object_class`、`dn`、`ou_path`、`sam`(大寫)、`display_name`、`department`、`description`、`flags`(停用 / 密碼永不過期 / 不需密碼)、`lockout_at`、`account_expires_at`、`last_logon_at`、`pwd_last_set_at`、`created_at`、`changed_at`、`deleted_at`(完整快照沒看到才填)、`synced_at` |
| `ad_group_member` | 目前成員:`group_guid`、`member_guid`(PK 兩欄);巢狀群組保留原樣,展開成「有效成員」在查詢時做(遞迴 CTE,深度上限 10) |
| `ad_object_change` | 異動歷史:時間、物件、種類(新增 / 修改 / 刪除 / 加入群組 / 移出群組)、改了哪些屬性(舊值 → 新值,只記白名單欄位)、來源(`snapshot` 或事件 4728 等);**只能新增**,保留 3 年 |
| `ad_vpn_group` | VPN 群組:`group_guid`、種類(`base` 基本權限 / `access` 存取目標)、對應的 PA 規則名稱(由規則快照自動算)、AD 說明欄與規則是否一致、網管備註 |
| `ad_sync_run` | 每次同步:DC、種類、筆數、開始 / 結束、結果 |

> migration 屬敏感變更,需另一個 AI 的審查紀錄;正式區由需求方套用(同 IR / VP)。

### 5.3 VPN 群組與授權目標(2026-12-10 依 PA 設定改寫)

**群組 → 可連的目標以 PA 安全原則為準,不解析 AD 說明欄。** PA 實測(§2.1)發現說明欄與規則不一致(例:`VPN-GSMC-Notes` 說明寫 `10.162`,規則是 `10.10.10.161`、`10.10.128.5`、`10.10.128.162`;`VPN-GSMC-Leave System` 說明 `130.147`,規則是 `10.10.20.231` tcp/23;`VPN-GSMC-D-Security` 說明 `130.215`,規則是 `10.10.130.190` tcp/8080),說明欄只當參考,不一致時在畫面標示。

- **來源**:NetOps 既有的 PA 安全規則快照(`pa-collector/netops_pa/policies.py` → `modules/pa-policy`,已有 `sourceUsers`、目的位址、App、Service、Schedule、停用旗標、物件展開)。不用再請網管維護對照表。
- **對應**:規則 `sourceUsers` 的 `gsmctwpn-gsmc-bpm` → 去掉 NetBIOS 網域前綴、不分大小寫 → AD 群組 `sAMAccountName`(`gsmctw` = `gsmc.com.tw`、`wholesun` = `wholesun.com.tw`,對照表放設定)。一個群組可對應多條規則(例 `vpn-gsmc-mgmt` 4 條、`vpn-gsmc-special` 3 條),一條規則也可有多個群組(例 `VPN-GSMC-BPM` 規則含 Certone、GSMC、Wholesun 4 個群組)。
- **群組種類**:出現在「VPN 基本權限」規則(目的是 DC 的 DNS / Kerberos / LDAP / KMS、SmartIT Agent port,例 `VPN-GSMC-default to GSMCAD`)的群組 → `base`(`VPNuse`、`VPNuse-Ameri`、`vpnuse-wholesun`);其他 → `access`。
- `ad_vpn_group` 改存「NetOps 自動算出的對應」+ 網管備註,不存手填 IP。

## 6. 功能 1-1:VPN 使用紀錄與 AD 群組連動(AO-4)

| # | 功能 | 說明 |
| --- | --- | --- |
| V1 | 連線紀錄加「VPN 群組」欄與篩選 | 依 `vpn_session.user`(大寫)對 `ad_object.sam` → 該帳號的有效 VPN 群組;篩選「群組 = X」時列出 X 的成員的連線 |
| V2 | 新增分頁「VPN 群組」 | 一列一個群組:種類、目標系統 / IP、成員數、期間內有登入的成員數、總時數、最後使用時間、**90 天未使用成員數**;點開看成員清單(工號、姓名、部門、帳號狀態、最後 VPN 登入、期間時數) |
| V3 | 權限盤點(異常清單) | ① 帳號已停用、到期或在「離職」OU 卻仍在 VPN 群組;② VPN 群組成員超過 90 天沒有 VPN 登入(建議移除);③ 有 VPN 成功登入,但不在任何 VPN 群組(PA 不以群組限制登入,這類帳號登入後只會被預設規則擋下,多半是誤用或帳號外洩;另列「登入了但不在 `VPNuse`」);④ VPN 登入帳號在 AD 找不到;⑤ 非台灣地區登入且屬於高權限群組(`VPN-*-ALL`、`*-mgmt`、`*-RDP`,清單可設定);⑥ VPN 連線的主機名稱(`pa_globalprotect.machine`)在 SmartIT 找不到,疑似非公司電腦(AO-7,§7.1 S1) |
| V4 | 一鍵開事件單 | 異常列可「建立 / 加到事件單」(IR 來源擴充介面新增 `ad-object`,key 類型 `account` / `group`) |
| V5 | 人員時間軸加群組 | VP 人員時間軸(§5.3)多選時可「依群組選人」 |
| V6 | 實際使用 vs 授權 | **直接用 ClickHouse TRAFFIC 的 `src_user` + `rule`**(`from_zone = sslvpn`,不用再以 IP 對應人):每個帳號 × 每條 VPN 規則的連線數、最後使用時間 → 「群組有授權但 30 天沒用到」(TRAFFIC 原始只留 30 天,長期改看每日彙總)、「規則從未命中」、「依 deny 規則被擋的 VPN 使用者」;一條規則多個群組時,以帳號所屬群組歸屬 |
| V7 | 設定一致性 | AD 說明欄 IP 與 PA 規則目的不一致;PA Group Mapping 有、但 AD 沒有的群組(或反過來);規則已停用但群組仍有成員;群組有成員但沒有任何規則 |

- 群組成員以**目前**為準;查過去期間時,畫面提示「群組成員是今天的狀態」,並可在成員抽屜看到期間內的加入 / 移出異動。
- 非工號帳號(`Ameri1`、`C113005`)沒有 NaNa 姓名部門,改用 AD 的 `displayName` / `department`。

## 7. 功能 1-2:AD 網域 › 網域物件(AO-3)

路由 `/ad/objects`,放在「AD 網域」群組。

| 區塊 | 內容 |
| --- | --- |
| 上方指標卡 | 使用者(啟用 / 停用)、群組、電腦、最後同步時間與狀態(逾 1 小時沒同步標黃);點了套用篩選 |
| 左側 OU 樹 | 依 `ou_path` 組成(網域 → OU),顯示物件數;可收合 |
| 右側清單 | 分頁籤:使用者 / 群組 / 電腦 / OU;欄位依類別(使用者:帳號、姓名、部門、OU、狀態、最後登入約、密碼最後設定;群組:名稱、種類、說明、成員數、是否 VPN 群組);關鍵字搜尋(帳號 / 姓名 / 說明 / DN);匯出 CSV(上限 10,000) |
| 物件明細抽屜 | 屬性、隸屬群組(含巢狀來源)、群組成員(群組)、異動歷史;**跳轉**:使用者 → VPN 連線紀錄(帶帳號篩選)、AD 事件查詢(帶帳號)、SmartIT 端點(`smartit.userid` = 帳號);電腦 → SmartIT 端點明細(電腦名稱);VPN 群組 → VPN 使用紀錄「VPN 群組」分頁(帶群組) |
| 盤點報表(分頁籤「健康檢查」) | 停用帳號仍在群組、久未登入(使用者 / 電腦 90 天,可調)、密碼永不過期、不需密碼、空群組、特權群組成員(Domain Admins、Enterprise Admins、Administrators、Account Operators 等,清單可設定)、近 30 天群組異動、**說明欄疑似含密碼**(Q17:比對「密碼」`pwd` `password` `pw:` `pass:` 等關鍵字,命中的說明在清單、明細與 CSV 一律遮罩,只列帳號,請網管到 ADUC 清掉) |

## 7.1 和 SmartIT 串接(AO-7,需求方 2026-12-10 決定)

只用查詢比對 `ad_object` 快照與 SmartIT(190 庫,沿用 SmartIT 端點資訊的唯讀連線),**不新增資料表、不需 migration**。結果併入既有畫面,異常列都可「建立 / 加到事件單」(V4)。

| # | 項目 | 規則(Q12–Q15 定案) | 畫面 |
| --- | --- | --- | --- |
| S1 | VPN 主機名稱 ↔ SmartIT | `pa_globalprotect.machine`(不分大小寫、去網域尾碼)在 SmartIT 端點找不到 → **列為 V3-⑥ 盤點異常**(只標示,不擋連線) | V3 異常清單;VPN 連線紀錄加「SmartIT 納管:是 / 否」欄 |
| S2 | AD 電腦沒被 SmartIT 納管 | AD 電腦帳號**啟用且 `lastLogonTimestamp` 在 90 天內**(門檻可設定)、SmartIT 找不到同名電腦;作業系統為 Server 的另列一區;**DC 排除** | 網域物件「健康檢查」分頁 |
| S3 | 停用帳號仍是電腦使用者 | SmartIT 端點的使用者帳號(`smartit.userid`)在 AD 為**停用、帳號到期,或位於「離職員工」OU** 都算;附 SmartIT 最後回報時間,可跳端點明細 | 網域物件「健康檢查」分頁 |

## 8. 權限與 API

| 節點 | 種類 | includes | 角色 |
| --- | --- | --- | --- |
| `netops.ad-object-page.read` 網域物件 | menu(AD 網域群組內) | `netops.ad-object.read` | admin |
| `netops.ad-object.resync` 立即同步 | button | `netops.ad-object.write` | admin |
| `netops.ad-vpn-group.write` 修正 VPN 群組設定 | button | `netops.ad-object.write` | admin |
| VPN 頁「VPN 群組」分頁 | 沿用 VPN 頁節點 | 加 `netops.ad-object.read` | admin |

API(後端 `/v1/*`,對外 `/api/netops/*`,`x-audit-level: meta`):

| 方法 | 路徑 | 說明 |
| --- | --- | --- |
| GET | `/ad/objects`、`/ad/objects/{guid}`、`/ad/objects/export` | 清單(類別、OU、關鍵字、旗標篩選,分頁 ≤ 100)/ 明細 / CSV |
| GET | `/ad/ou-tree` | OU 樹與物件數 |
| GET | `/ad/objects/{guid}/changes` | 異動歷史 |
| GET | `/ad/health-checks` | 盤點報表 |
| GET | `/ad/directory-status` | 各網域同步狀態 |
| POST | `/ad/directory-resyncs` | 立即同步(冷卻 5 分鐘,429 帶 `details.retryAfter`) |
| GET / PUT | `/ad/vpn-groups`、`/ad/vpn-groups/{guid}` | VPN 群組清單與修正 |
| GET | `/vpn/groups`、`/vpn/groups/{guid}/members`、`/vpn/permission-review` | V2、V3 |

錯誤代碼(新增前先對 Gateway `docs/`):`NETOPS_AD_DIRECTORY_NOT_SYNCED`(424,還沒有任何快照)、`NETOPS_AD_OBJECT_NOT_FOUND`(404)。路由登記在 `deploy/gateway-rbac.yaml`(敏感,需另一個 AI 審查)。

## 9. 工作分批

| 批 | 內容 | 依賴 |
| --- | --- | --- |
| AO-0 | 物件數、VPN 群組、PA 規則、Group Mapping、Allow List(Q11)、wholesun(Q10)**已於 2026-12-10 確認**(§2、§11);剩 `SYSTEM` 可讀屬性抽樣,併入 AO-1 在 GSMC-DC1 升級前做 | 需求方 |
| AO-1 | Agent 目錄同步(`ad-agent/src/directory.rs`、設定、心跳欄位、單元測試)— **程式完成,MR !292(Agent 0.2.0,Claude)**;tag、S1 簽章、GSMC-DC1 升級由需求方在 AO-2 上線後執行 | AO-0 |
| AO-2 | receiver `/ad/v1/directory`、SQL migration、`netops-api` 寫入工作與差異比對、同步狀態 API — **Gemini 做、Claude 審查**(Q18;提示詞 `docs/archive/GEMINI-PROMPT-AO2.md`) | AO-1(可用 fixture 先做) |
| AO-3 | 網域物件頁(API + 前端)、健康檢查 | AO-2 |
| AO-4 | VPN 連動 V1–V5 | AO-2 |
| AO-5 | 驗收(測試區)、文件(API.md、DATABASE.md、ARCHITECTURE 新決策、RUNBOOK-ad、手冊)、正式區上架 | AO-3、AO-4 |
| AO-6 | V6、V7(TRAFFIC `src_user` 已有,不需再確認轉送) | AO-4 |
| AO-7 | SmartIT 串接 S1–S3(§7.1),無 migration | AO-3、AO-4 |

分工(需求方 2026-12-10 調整 Q7):**Claude 只做 Rust Agent(AO-1)**;AO-2 交 Gemini、Claude 審查;AO-3、AO-4 之後 Claude 額度不夠就交 Gemini。敏感變更(migration、compose、RBAC、CI)互相審查。

## 10. 風險與限制

- **DC 是最高權限主機**:Agent 改版要走簽章與 SHA-256 驗證(AD10);目錄同步預設關閉,出問題可只關這個開關,不影響事件收集。
- **明文傳輸**:目錄資料(姓名、部門、群組成員)在內網明文傳到 receiver;以屬性白名單 + 防火牆來源限制控制,要更嚴則加 TLS(Q2)。
- **USN 與多 DC**:增量水位綁定單一 DC;同步 DC 掛掉時改另一台要重新完整快照(自動)。
- **`lastLogonTimestamp` 不精確**(最多 14 天誤差),「久未登入」門檻不要小於 30 天。
- **其他網域**:`gsc`、`ygdmc` 沒裝 Agent 前,那兩個網域的 VPN 帳號會落在 V3-④「AD 找不到」;畫面要區分「網域未納管」和「真的找不到」。
- **群組歷史**:Agent 上線前的群組異動查不到;`ad_events` 只留 90 天,長期歷史以 `ad_object_change` 為準。

## 11. 待決事項

**需求方 2026-12-10 決定:Q1–Q10 全部照建議**(表中「建議」欄即定案內容)。

| # | 問題 | 建議 |
| --- | --- | --- |
| Q1 | 誰讀 AD:Agent(A)或 `netops-api` LDAPS(B) | **A**(照需求,不用服務帳號) |
| Q2 | 目錄資料走明文 HTTP 可否接受 | 接受,屬性白名單 + 防火牆;日後 receiver 統一加 TLS 時一起改 |
| Q3 | 納管網域 | 先 `gsmc.com.tw`(GSMC-DC1 開目錄同步;DC2、DC3 不開,避免重複);子網域 `yc.gsmc.com.tw` 與信任網域等該網域 DC 裝 Agent 後開啟 |
| Q4 | 快照存哪裡 | SQL Server `netops` schema(需求方建表權限沿用 D51,要套 migration) |
| Q5 | 「久未使用 VPN」「久未登入」門檻 | 90 天(可設定) |
| Q6 | 高權限 VPN 群組清單(V3-⑤) | 預設 `VPN-*-ALL`、`VPN-*-mgmt`、`VPN-*-RDP`、`VPN-*-Special`,請網管確認 |
| Q7 | 分工 | Agent / 後端 / migration:Claude;前端:Gemini;互相審查 |
| Q8 | V6、V7 是否和 V1–V5 一起做 | 一起做(資料已在 ClickHouse 與 PA 規則快照,成本低) |
| Q9 | 異常要不要每週自動寄給網管 | 第一版不寄,畫面 + 事件單;要寄再沿用 SMTP(逐人寄) |
| Q10 | **wholesun.com.tw 的 VPN 群組**(PA 有 11 個 `vpn-wholesun-*`,DC `10.10.152.100`) | 第一版只同步 gsmc;wholesun 帳號在畫面標「網域未納管」;要納入就在 wholesun DC 裝 ad-agent(目錄同步模式) |
| Q11 | VPN 登入資格由誰決定 | **已確認(2026-12-10)**:Allow List 全為 `all`,登入只看 AD 帳密 + OTP,不看群組;V3-③ 已改寫。是否要請網管把 Allow List 改成 `VPNuse`(收緊登入)屬 PA 設定變更,另議 |
| Q12 | SmartIT 串接排在哪一批 | **已定案(2026-12-10)**:新增 AO-7,排在 AO-4 之後 |
| Q13 | VPN 主機名稱不在 SmartIT | **已定案**:列為 V3-⑥ 盤點異常,可開事件單;連線紀錄加「SmartIT 納管」欄 |
| Q14 | 「AD 有、SmartIT 沒納管」的範圍 | **已定案**:啟用且 90 天內有登入;Server 另列、DC 排除 |
| Q15 | 「停用帳號仍是電腦使用者」的範圍 | **已定案**:AD 停用、帳號到期、離職 OU 都算 |
| Q16 | 帳號鎖定怎麼判斷(AD 不維護 UAC 鎖定位元) | **已定案(2026-12-10)**:白名單加 `lockoutTime`,拿掉 UAC 鎖定旗標;後端依網域鎖定時間判斷(已做進 !292) |
| Q17 | `description` 可能被寫入密碼 | **已定案**:AO-3 健康檢查標示「說明欄疑似含密碼」並遮罩;Agent 不改 |
| Q18 | AO-2 分工 | **已定案**:Gemini 做、Claude 審查(migration 審查紀錄由 Claude 留) |

> Q6 高權限群組清單照預設開工(可設定),網管確認後只改設定,不擋開發。

## 12. 會議提案(不在本企劃範圍,需求方下週會議提出)

| # | 議題 | 現況 | 建議討論 |
| --- | --- | --- | --- |
| M1 | GlobalProtect 登入資格收緊 | 5 個 Authentication Profile 的 Allow List 都是 `all`:任何 AD 帳號 + OTP 通過就能連上 VPN,`VPNuse` 只管登入後能連什麼 | 把入口網站 / 閘道用的 Profile(或 Sequence 內各 Profile)Allow List 改為 `gsmctwpnuse`、`gsmctwpnuse-ameri`、`wholesunpnuse-wholesun`;屬 PA 設定變更,由網管排時段 Commit,先在測試帳號確認不在群組的人會被拒絕 |
| M2 | AD 說明欄與 PA 規則不一致 | 例:`VPN-GSMC-Notes`、`VPN-GSMC-Leave System`、`VPN-GSMC-D-Security` 的說明欄 IP 與規則目的不同 | 以 PA 規則為準更新 AD 說明欄,或說明欄改寫「見 PA 規則 <名稱>」 |
| M3 | 未命中與停用的 VPN 規則 | 10 條規則從未命中、`VPN-GSMC-All` 已停用、`VPN-GSMC-ALL` / `HRM` / `Internet` 群組 0 人 | 確認是否保留;不用的規則與群組一併清掉 |
