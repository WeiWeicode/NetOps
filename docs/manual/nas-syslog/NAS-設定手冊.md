# 群暉 NAS(GSMC-NAS)日誌設定手冊 — 給系統工程師

> **對象**:系統工程師(在 NAS 上操作)。**目的**:讓 NetOps 能監控 NAS 的資安事件(規劃書 [`docs/NAS-SYSLOG-PLAN.md`](../../NAS-SYSLOG-PLAN.md))。
> **NAS**:`GSMC-NAS`(`10.10.130.31`,RS4021xs+,DSM 7.3.2-86009 Update 1)。截圖取自 2026-12-14 本機畫面。
> **分兩階段**:第 1 部分(檔案傳輸日誌加開操作類型)**現在就可以排時間做**;第 2 部分(傳送日誌到 NetOps)**等 NetOps 通知接收端準備好再做**。

---

## 0. 做之前一定要知道

| 項目 | 說明 |
| --- | --- |
| **會中斷服務** | 第 1 部分按「儲存」時 DSM 會提示 **「Network service will restart」**,**SMB / AFP / NFS 會重新啟動**:使用 `GSMC` 共用資料夾的同仁會短暫斷線,正在存檔或複製的檔案可能失敗;主機 2 / 主機 3 掛載的 `docker-folder` 也會斷一下 |
| **建議時段** | 下班後(例如 20:00 以後),**避開** NetOps AD 冷歸檔(每天 02:30)與各備份排程時間 |
| **事前通知** | 視需要公告同仁:「XX:XX 檔案伺服器會短暫中斷約 1 分鐘」(實際中斷秒數未實測) |
| **登入** | 建議用 HTTPS `https://10.10.130.31:5001/` 登入 DSM(`http://…:5000` 是明文) |
| **紀錄** | 做完請回報:操作時間、操作人、勾選結果截圖、是否有同仁反映斷線(填在第 3 節) |

---

## 1. 檔案傳輸日誌:加開操作類型(現在可排時間做)

### 1.1 現況(2026-12-14 確認)

- 「Enable Transfer Log」(傳輸日誌)**已經啟用**。
- 目前只記錄 **Delete、Rename**;以這兩種,一天約 15,000 筆。

![SMB 設定頁:Enable Transfer Log 已勾選](img/01-smb-transfer-log.jpg)

![Log Settings 現況:只勾 Delete、Rename](img/02-log-settings-current.jpg)

### 1.2 要勾選的項目

| 項目 | 勾選 | 用途(NetOps 偵測規則) |
| --- | --- | --- |
| Delete | ✅(維持) | 大量刪除(NF-2) |
| Rename | ✅(維持) | 大量改名、改副檔名 = 勒索軟體加密(NF-1) |
| **Write** | ✅ **新增** | 大量寫入(NF-3,勒索軟體典型行為:寫新檔 + 刪 / 改名舊檔) |
| **Create** | ✅ **新增** | 勒索信檔案出現在多個資料夾(NF-4) |
| **Move** | ✅ **新增** | 搬移也算大量操作的一部分(NF-1) |
| **Permission change** | ✅ **新增** | 共用資料夾 / 檔案權限被改(NC-3) |
| Read | ❌ **不勾** | 量非常大,且 DSM 不能只針對敏感資料夾開;日後需要再評估 |

> 加開後日誌量會增加(Write 量未知,可能是現在的數倍)。NetOps 會在開啟後觀察 1 個工作日的量;若 NAS 效能或 Log Center 空間有明顯影響,可只保留 Write、拿掉 Create / Move。

### 1.3 步驟

1. 登入 DSM → **控制台(Control Panel)› 檔案服務(File Services)› SMB** 分頁。
2. 確認「**Enable Transfer Log**」已勾選(見上圖 1),按旁邊的「**Log Settings**」。
3. 在 Log Settings 視窗勾選 **Create、Write、Move、Delete、Rename、Permission change**,**Read 不勾**。
4. 按「**Save**」。
5. 跳出「Network service will restart when these settings are applied. Are you sure you want to continue?」→ 確認在預定的維護時段,按「**Yes**」。

   ![儲存時的重啟提示](img/03-restart-warning.jpg)

6. 等 1–2 分鐘,再按一次「Log Settings」確認勾選結果已保存,**截圖留存**。

### 1.4 做完後檢查

| 檢查 | 方式 | 預期 |
| --- | --- | --- |
| 共用資料夾可用 | 自己的電腦開 `\\GSMC-NAS\GSMC` | 可正常開啟 |
| 新日誌有出現 | **Log Center › 日誌(Logs)› 類型選 File Transfer** | 幾分鐘內出現 `Write` / `Create` 等事件(畫面要等載入完成) |
| 主機掛載正常 | 通知 NetOps(或佳緯)檢查主機 2、主機 3 的 `/mnt/nas-docker` | 可讀寫;若有備份在中斷時失敗,補跑一次 |

### 1.5 復原(有問題時)

回到 1.3 的 Log Settings,取消新增的勾選(只留 Delete、Rename)後儲存(同樣會重啟服務)。

---

## 2. 傳送日誌到 NetOps(**等 NetOps 通知再做**)

> NetOps 的接收端(`netops-nas-receiver`)與主機防火牆尚未準備好。**這一節先不要做**,收到 NetOps 通知(會附上正確的 IP、埠號與憑證)再做。

### 2.1 位置

**Log Center › 傳送日誌(Log Sending)› Location** 分頁。目前「Send logs to a syslog server」**未勾選**。

![Log Sending 畫面(目前未啟用)](img/04-log-sending.jpg)

### 2.2 預定設定值(以 NetOps 通知為準)

| 欄位 | 預定值 | 說明 |
| --- | --- | --- |
| Send logs to a syslog server | ✅ 勾選 | |
| Server | 先填**測試區** `10.10.130.124`;上正式區時改 `10.10.130.122` | DSM 只能填一個伺服器;正式區上線後由 NetOps 轉送一份到測試區 |
| Port | `51296`(暫定) | 待 Gateway 登記 |
| Transfer protocol | **TCP**(不要用 UDP) | 主機的轉入方式只支援 TCP |
| Log format | **IETF (RFC 5424)**;沒有此選項時用 BSD (RFC 3164) | 請截圖下拉選單的所有選項給 NetOps |
| Enable secure connection (TLS/SSL) | ✅ 勾選,按「Import certificate」匯入 NetOps 提供的 CA 憑證 | |
| Log Filters 分頁 | 依 NetOps 通知 | 請截圖此分頁的選項給 NetOps |

### 2.3 步驟

1. 依 2.2 填好,按「**Send test log**」,通知 NetOps 確認有收到。
2. 確認收到後再按「**Apply**」。
3. 截圖設定畫面與 Log Filters 分頁回報。

---

## 3. 操作回報

| 項目 | 填寫 |
| --- | --- |
| 第 1 部分操作時間 / 操作人 | |
| 勾選結果截圖 | |
| 服務中斷時間(約幾秒)/ 是否有同仁反映 | |
| 主機 `docker-folder` 掛載檢查結果 | |
| 第 2 部分操作時間 / 操作人(之後) | |
| 傳送日誌下拉選單與 Log Filters 截圖(之後) | |

---

## 附錄:同時發現、建議另外排時間處理的 NAS 設定(非本次必做)

2026-12-14 查閱時看到的項目(詳見規劃書 §11 R10),由系統工程師評估:

1. DSM 以內建 `admin` 帳號、只用密碼登入,未開 2FA → 建議改用個人管理員帳號 + 2FA,停用 `admin`。
2. DSM 用 HTTP 5000 → 建議只用 HTTPS 5001。
3. SSH、FTP(明文)、SNMP、NFS、Python2 啟用中 → 不需要的關閉。
4. 有本機使用者的「描述」欄疑似寫了密碼提示 → 建議清除。
5. 有用戶端仍使用 SMB2.1;Volume 1 多次空間不足警告。
