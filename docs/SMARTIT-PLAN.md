# SmartIT 端點資訊企劃(SI)

> 狀態:**SI-0 ~ SI-4 開發完成**(工作分支 `feature/smartit-winupdate`,待合併上測試區);§9 為規劃中功能,未實作。
> 需求來源:需求方 2026-12-08;主管來信「監控 Windows 11 更新是否有異常問題」(用 SmartIT 資料對微軟更新給建議,解決微軟更新造成的系統狀況,並找出網通電腦常沒更新的)。
> 資料表關聯細節:[`docs/smartit/SCHEMA-ASSETS.md`](smartit/SCHEMA-ASSETS.md)(電腦、硬體、人員組織、Agent、資產)、[`docs/smartit/SCHEMA-POLICY.md`](smartit/SCHEMA-POLICY.md)(政策、日誌、軟體、資安、派送)。
> SmartIT 之後由 RustIt 取代(2026-10-30 決定,`RustIt/docs/SMARTIT-FEATURE-BACKLOG.md`):本功能的資料來源只放在 `infra/mssql/smartit-endpoints.ts`,判斷規則是純函式,換成 RustIt 時只換資料來源。

---

## 1. 目標與範圍

| 項目 | 內容 |
| --- | --- |
| 選單 | 新增側欄群組 **「SmartIT 端點資訊」**(`netops.group.smartit`,放在「AD 網域」與「事件與報告」之間):**Windows 更新合規**、**端點電腦** |
| 第一階段(本次) | 基本資訊(電腦、使用者、部門、OS、硬體、磁碟、Agent、盤點)、主管要求的 Windows 更新合規、**標記功能** |
| 不做 | 寫入 SmartIT(唯讀);派送更新、遠端重開機(SmartIT 派送表全空,見 §9) |
| 使用者 | 網管(`netops-admin`);內容含姓名、部門、使用者帳號,`netops-viewer` 不給 |

## 2. 資料來源

| 項目 | 內容 |
| --- | --- |
| 主機 | SQL Server 2019 `10.10.130.190`(BPM 190 正式區),資料庫 `SmartIT`(定序 `Chinese_Taiwan_Stroke_BIN`)、`NaNa`(人員與部門) |
| 帳號 | 沿用 AV-1 的唯讀帳號 `netops_reader`(`db_datareader` + `db_denydatawriter`)與同一組設定 `SMARTIT_DB_*`(`deploy/*.env.example`,密碼檔 `smartit_db_password`);**不新增帳號與設定** |
| 存取 | 只經 `backend/src/infra/mssql/smartit-endpoints.ts` 的具名函式;SQL 是程式內常數、條件用參數;每次查詢開一條連線、查完就關 |
| 快取 | netops-api 記憶體快取整份快照 15 分鐘(約 300 台、近 400 天安裝紀錄約 3.6 萬筆,讀一次約數秒);「重新整理」可立即重讀(60 秒冷卻) |
| 失敗 | 沒設定回 503 `NETOPS_SMARTIT_DISABLED`;連不上時有舊快照就沿用(回應帶 `lastError`,畫面顯示「顯示的是上一次的資料」),沒有才回 424 `NETOPS_SMARTIT_UNAVAILABLE`(不回 5xx,不觸發 BFF 斷路器);失敗後 15 秒內不重連;重新整理冷卻只算成功的讀取 |
| 逾時 | 讀取 API 設 `x-timeout-ms: 60000`;netops-api 啟動後在背景預熱快取 |

## 3. SmartIT 資料表關聯(摘要)

SmartIT 共 400 張表、宣告的 FK 77 個(多為政策、Helpdesk 內部)。2026-12-08 以唯讀帳號抽樣驗證,結論:

1. **主表 `dbo.smartit`**:一台電腦一列(388 列,`isdelete = 0` 的在用 283 台),主鍵 `serial`。各明細表以 **`smartit_serial` → `smartit.serial`** 關聯(約 60 張表,符合率 100%,其中 35 張有宣告 FK)。`computer_guid` 重灌會換,符合率 88.7% ~ 100%,**一律用 `smartit_serial`**。
2. **電腦 → 人**:`smartit.userid`(工號;也有 `SYSTEM`、共用帳號)。SmartIT 自己的 `users` 只對得上 57%,**改用 NaNa**(`Users` + `Functions.isMain` + `OrganizationUnit`,AV-1 已在用)取姓名與部門。`smartit.organization_key`、`department` 全空。
3. **Windows 更新**:
   - `dbo.hotfix`(2.4 萬列):已安裝更新清單(`product`、`hotfix` 含 KB、`installon` YYYYMMDD);`product = 'Microsoft Windows'` 是 OS 更新。
   - `dbo.hotfixlog`(6.7 萬列,每天更新):Windows Update 安裝紀錄(`type`、`result` Succeeded / Failed / Aborted / InProgress、`title`、`installdate` `YYYY/MM/DD HH:mm:ss`)。`type`:0 功能更新、1 一般更新(OS 累積 / 安全性、.NET、Office 混在一起,用標題分)、2 Store App、3 Defender 定義檔、4 惡意軟體移除工具。
   - `patch_*`、`kbid_mapping_computer`、`cve_*` **全空**(SmartIT 修補管理沒啟用)。
4. **Agent**:`dbo.agent_status`(`is_online` Y / L、`last_check_time` yyyyMMddHHmmss)是心跳;`smartit.audit_date` 是**完整盤點時間**(在用 283 台中 201 台超過 30 天,OS 組建可能比實際舊),`write_date` 不是心跳。
5. **空殼表**(不能用):`assets`(390 列但保固、價格、折舊、保管人全空)、Helpdesk(`hd_*`)、採購庫存、`antiviruses`、URL / 列印 / 應用程式使用 / 檔案稽核(政策的稽核開關全是 N)。
6. **敏感欄位不輸出**:IM 內容(`imlog.records`)、網頁上傳網址、`policy` 帳密、`users.login_password*`、`software.productkey`、`os_product_key`。

```mermaid
erDiagram
  smartit ||--o{ hotfix : "smartit_serial"
  smartit ||--o{ hotfixlog : "smartit_serial"
  smartit ||--o| agent_status : "smartit_serial"
  smartit ||--o{ logical_disk : "smartit_serial"
  smartit ||--o{ software : "smartit_serial"
  smartit ||--o{ system_change : "smartit_serial"
  smartit ||--o{ policy_apply : "serial = item_key"
  policy ||--o{ policy_apply : "policy_key"
  smartit }o--|| NaNa_Users : "userid = Users.id"
  NaNa_Users ||--o{ NaNa_Functions : "isMain = 1"
  NaNa_Functions }o--|| NaNa_OrganizationUnit : "organizationUnitOID"
```

## 4. 功能:端點電腦(基本資訊)

清單(分頁、篩選、匯出 CSV):電腦名稱、IP、使用者(工號 / 姓名 / 部門)、OS(產品、版本、組建)、CPU / 記憶體、系統碟剩餘、廠牌型號、Agent 最後回報、完整盤點時間、更新狀態、標記。
篩選:OS 系列、Agent 逾期、盤點逾期、標記;關鍵字(名稱 / IP / 帳號 / 姓名 / 部門 / OS / 標記備註)。
明細抽屜(兩頁共用):基本資訊、磁碟(`logical_disk`)、Windows Update 安裝紀錄(500 筆,可只看 OS)、已安裝更新(`hotfix` 500 筆)、標記紀錄。

## 5. 功能:Windows 更新合規

### 5.1 判斷規則(`backend/src/modules/endpoints/{lifecycle,winupdate}.ts`)

| 狀態(互斥,依序判斷) | 條件 |
| --- | --- |
| 無法判斷 `unknown` | 認不出 OS 或沒有支援期限 |
| 停止支援 `eol` | 今天已過支援期限 |
| 即將停止支援 `expiring` | 支援期限在 **180** 天內 |
| 更新落後 `behind` | 仍有支援,但超過 **45** 天沒裝 OS 更新(或完全沒有紀錄) |
| 正常 `ok` | 其他 |

- **支援期限**:依微軟產品生命週期,寫在 `lifecycle.ts`。Windows 10 / 11 的 Home / Pro 與 Enterprise / Education 期限不同(Enterprise 多 12 個月);LTSC、Server 依組建;版本優先用 `os_display_version`,沒有時用組建主號對照。**Windows 11 26H2 微軟尚未公告,依慣例推估(畫面標「推估」),上線前核對**(Q4)。
- **最後 OS 更新** = max(`hotfix` 中 Microsoft Windows 的 `installon`、`hotfixlog` 成功的 OS 累積 / 安全性 / 功能更新)。不含 .NET、Office、Defender、惡意軟體移除工具、Store。
- **其他旗標**(不影響狀態):近 30 天 OS 更新失敗(之後同一更新已成功的不算)、Agent 逾 30 天未回報、完整盤點逾 30 天、**可能已購 ESU**(已過期但 45 天內仍裝到 OS 更新,例如 Windows 10 22H2 商用 ESU)。
- **組建落後**:同一版本中,組建比公司內最新組建舊的台數(OS 版本分布表)。
- 2026-12-08 以正式資料試算:總數 283、停止支援 199、更新落後 39、即將停止支援 5、正常 40、近 30 天 OS 更新失敗 6、Agent 逾 30 天 52、可能已購 ESU 8(與主管截圖 199 / 38 / 2 / 43 / 54 接近;差異來自資料日期與「即將到期」把 Server 2016、LTSC 2021 算入)。

### 5.2 畫面

- 8 張指標卡(點了套用篩選):電腦總數、停止支援、更新落後、即將停止支援、正常、近 30 天 OS 更新失敗、Agent 逾 30 天未回報、**需處理未標記**。(`flag=attention`:停止支援 / 即將到期 / 落後且沒有有效標記;過期標記視同未標記)
- 說明列:資料來源與規則、盤點逾期台數。
- OS 版本分布:作業系統、版本、台數、支援期限(推估 / 可購 ESU)、各狀態台數、組建分布、較舊組建台數;點列套用 OS 篩選。
- 近 30 天失敗的更新排行(依台數,不含 Store App);點列篩出近期失敗過這個更新的電腦(`failed=<標題>`)。
- 電腦清單 + 篩選(狀態、OS、標記、其他條件、排序、關鍵字)+ 匯出 CSV + 明細抽屜 + 標記。

## 6. 功能:標記

| 項目 | 內容 |
| --- | --- |
| 單位 | 一台電腦一個標記(key = SmartIT `serial`) |
| 種類 | 例外(不需更新,例:產線機台)、追蹤處理中、已通知使用者、待汰換、已處理 |
| 欄位 | 備註(200 字)、有效到(選填,過期後標「已過期」並重新算入需處理)、標記人(登入者工號 + 姓名)、時間 |
| 效果 | 清單與摘要即時反映;「需處理未標記」= 停止支援 / 即將到期 / 落後且沒有有效標記 |
| 紀錄 | 每次標記 / 取消記一筆異動(保留最近 2000 筆),明細抽屜看得到 |
| 儲存 | `infra/store`(`endpoints/marks.json`、`mark-history.json`),**不寫 SQL Server、不寫 SmartIT**(Q1) |

## 7. 權限與 API

| 節點 | 種類 | includes | 角色 |
| --- | --- | --- | --- |
| `netops.group.smartit` SmartIT 端點資訊 | group(sort 22) | — | — |
| `netops.winupdate-page.read` Windows 更新合規 | menu(sort 10) | `netops.endpoint.read` | admin |
| `netops.winupdate-page.mark` 標記電腦 | button | `netops.endpoint-mark.write`、`netops.endpoint.read` | admin |
| `netops.endpoint-page.read` 端點電腦 | menu(sort 20) | `netops.endpoint.read` | admin |

API(`docs/API.md` §17;後端 `/v1/*`,對外 `/api/netops/*`,稽核一律 `x-audit-level: meta`):

| 方法 | 路徑 | 權限 |
| --- | --- | --- |
| GET | `/endpoint-winupdate-summary` | `netops.endpoint.read` |
| GET | `/endpoints`(分頁,pageSize ≤ 100) | `netops.endpoint.read` |
| GET | `/endpoints/export`(CSV) | `netops.endpoint.read` |
| GET | `/endpoints/{id}` | `netops.endpoint.read` |
| POST | `/endpoint-refreshes` | `netops.endpoint.read` |
| GET | `/endpoint-mark-history` | `netops.endpoint.read` |
| PUT / DELETE | `/endpoint-marks/{id}` | `netops.endpoint-mark.write` |

錯誤代碼:`NETOPS_SMARTIT_DISABLED`(503,沿用)、`NETOPS_SMARTIT_UNAVAILABLE`(424)、`NETOPS_ENDPOINT_NOT_FOUND`(404)、`NETOPS_ENDPOINT_TOO_SOON`(429)、`NETOPS_ENDPOINT_AUTHOR_UNKNOWN`(403)。

## 8. 工作項目

| 項目 | 內容 | 狀態 |
| --- | --- | --- |
| SI-0 | SmartIT 資料表關聯調查(`docs/smartit/`) | 完成 |
| SI-1 | 後端:SmartIT 唯讀查詢、快取、清單 / 明細 / 匯出 API | 完成(單元測試) |
| SI-2 | 後端:生命週期與 Windows 更新判斷規則 | 完成(單元測試 + 正式資料離線試算) |
| SI-3 | 後端:標記與異動紀錄 | 完成(單元測試) |
| SI-4 | 前端:SmartIT 端點資訊群組、兩頁、明細抽屜、標記對話框;權限登記(`deploy/gateway-rbac.yaml`) | 完成(mock 畫面檢查) |
| SI-5 | 測試區驗收(真實 SmartIT、admin / viewer 兩帳號實測,viewer 呼叫 `/api/netops/endpoints` 要 403;標記、匯出);新路由是 Gateway 草稿,要在 GigaItApp 發布;`rbac-test` 若早於新映像啟動,`includes` 會略過,要重跑一次。正式區上架(主機 3 已有 SmartIT 密碼檔則不需新設定) | 待辦 |
| SI-6 | 標記資料加入 NAS 每日備份(`endpoints/`) | 待決(Q2) |

## 9. 規劃中(未實作,依價值排序)

資料可用性以 2026-12-08 抽樣為準;「可用」= 有資料且持續更新。

> 2026-12-08 需求方:P1–P11 交 Gemini 開發、Claude 驗收與修正,總提示詞 `docs/GEMINI-PROMPT-SMARTIT-P1-P11.md`(分 4 批:P3–P6 → P1 → P7–P10 → P2、P11)。同日決定:P7、P8 另開「端點稽核」頁與獨立權限(只給網管);P8 只出統計排行,不顯示檔名與網址;P2 按按鈕產生並保留結果;P1 連不到微軟時先停下回報。

| # | 功能 | 資料 | 可用性 |
| --- | --- | --- | --- |
| P1 | **微軟已知問題對照**:抓微軟 Windows release health(已知問題 / 暫停推送的 KB),對照公司內已裝或失敗的 KB,提示「這個 KB 有已知問題,建議先暫緩」(主管信中「針對微軟更新給建議」;PatchLight 類工具的做法) | 外部:Microsoft release health;內部:`hotfixlog`、`hotfix` | 外部來源待確認可連線(Q5)。**已排入(Gemini,需求方 2026-12-08;見 `GEMINI-PROMPT-SMARTIT-KNOWN-ISSUES.md`)** |
| P2 | **AI 更新建議**:把合規摘要、失敗排行、已知問題交給 AI 主機,產出「本週建議處理清單」(不送個資) | 本功能摘要 + AI 主機 | 可做 |
| P3 | **網通 / IT 電腦專區**:以部門(NaNa)或電腦名稱篩出網通人員電腦,列沒更新的(主管信「網通電腦常沒更新」) | `smartit` + NaNa 部門 | 可用。**已排入(Gemini,需求方 2026-12-08;見 `GEMINI-PROMPT-SMARTIT-HEALTH.md`)** |
| P4 | 未裝防毒 / 防毒非公司標準(趨勢科技 / Defender) | `software.is_antivirus`、`antivirus_sort` | 可用(實測沒有防毒 2 台、沒有趨勢 10 台)。**已排入(Gemini,需求方 2026-12-08;見 `GEMINI-PROMPT-SMARTIT-HEALTH.md`)** |
| P5 | 硬碟快滿、記憶體不足、SSD 健康度 | `logical_disk`、`smartit.memory_*`、`physical_disk.ssdhealth` | 可用(剩餘 <10% 2 台、<4GB 25 台)。**已排入(Gemini,需求方 2026-12-08;見 `GEMINI-PROMPT-SMARTIT-HEALTH.md`)** |
| P6 | Agent 版本分布與待升級、沒套政策的電腦(`_policy_unassigned` 64 台) | `smartit.version`、`client_policy_name`、`policy_apply` | 可用。**已排入(Gemini,需求方 2026-12-08;見 `GEMINI-PROMPT-SMARTIT-HEALTH.md`)** |
| P7 | USB / 隨身碟插拔稽核、軟體安裝 / 移除稽核 | `system_change`、`software_change` | 可用(每天約 180 / 95 筆) |
| P8 | 大量外傳檔案(IM 傳檔、網頁上傳)排行 | `im_trans_log`、`web_upload_backup_log` | 可用;內容敏感,只出統計 |
| P9 | 非授權軟體、軟體授權數 | `software`、`virtual_software*` | 部分(授權數是否有維護待確認) |
| P10 | 久未重開機、機齡(BIOS 日期)汰換評估 | `systemlastboottime`、`bios_date` | 可用 |
| P11 | 與 AD / PA 交叉:IP 對照表已用 SmartIT;可加「Agent 離線但 PA 仍看到流量的 IP」 | `smartit.ip` + ClickHouse | 可做 |
| — | URL / 列印 / 應用程式使用 / 檔案稽核、CVE、派送、保固折舊 | 對應表全空 | **SmartIT 主控台要先開稽核**,或等 RustIt |

## 10. 待決事項

| # | 問題 | 建議(目前實作) |
| --- | --- | --- |
| Q1 | 標記存哪裡 | `infra/store` 檔案(量小、不需 migration、不動資料庫);若要報表或跨系統查詢再搬 SQL Server `netops` schema |
| Q2 | 標記要不要加進 NAS 每日備份 | 建議加(`endpoints/` 兩個檔),要改部署腳本,另開 MR |
| Q3 | 落後 45 天、即將到期 180 天、逾期 30 天的門檻 | 照主管截圖;要調整時改 `DEFAULT_RULES` 或做成設定 |
| Q4 | Windows 11 26H2 支援期限 | 先推估 2028-10-10(Pro)/ 2029-10-09(Enterprise),微軟公告後更新 `lifecycle.ts` |
| Q5 | 微軟 release health 能否從主機 2、3 連線 | 未確認;P1 開工前測 |
| Q6 | 只給網管還是也給主管檢視 | 目前只給 `netops-admin`;主管要看可另建角色或指派兩個選單節點。注意:`netops.endpoint.read` 也包含「重新整理」與匯出含個資的 CSV,開唯讀主管角色時視需要拆權限(Gemini 審查 2026-12-08 提醒 3) |
| Q7 | 標記要不要綁定事件處理 | **需求方 2026-12-08 選 B**:保留現有 5 種標記,另加「建立 / 加到事件單」並互相連結(標記存 INC 編號、事件單證據存電腦資訊;`lookupKey` 用 SmartIT `serial`、事件來源 `endpoint`;「需處理未標記」照舊;不動資料庫 schema)。手冊 `GEMINI-PROMPT-SMARTIT-SI5-FIX.md` |
