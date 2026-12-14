# SmartIT 端點資訊企劃(SI)

> 狀態:**SI-0 ~ SI-6 與 P1 ~ P11 已上正式區並驗收(2026-12-08,main pipeline 1606、MR !260;正式區驗收 5 / 0,報告 `docs/archive/test-reports/2026-12-08-smartit-prod-acceptance.md`)**;後續待辦見 §11。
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
| `netops.endpoint-audit-page.read` 端點稽核(P7–P9) | menu(sort 30) | `netops.endpoint-audit.read` | admin(不給 viewer;K1 獨立權限) |

API(完整清單、查詢參數與回傳欄位見 `docs/API.md` §17;後端 `/v1/*`,對外 `/api/netops/*`,稽核一律 `x-audit-level: meta`)。SI 階段的 API:

| 方法 | 路徑 | 權限 |
| --- | --- | --- |
| GET | `/endpoint-winupdate-summary` | `netops.endpoint.read` |
| GET | `/endpoints`(分頁,pageSize ≤ 100) | `netops.endpoint.read` |
| GET | `/endpoints/export`(CSV) | `netops.endpoint.read` |
| GET | `/endpoints/{id}` | `netops.endpoint.read` |
| POST | `/endpoint-refreshes` | `netops.endpoint.read` |
| GET | `/endpoint-mark-history` | `netops.endpoint.read` |
| PUT / DELETE | `/endpoint-marks/{id}` | `netops.endpoint-mark.write` |

P1–P11 新增:`GET /endpoint-known-issues`、`GET` / `POST /endpoint-advice`(POST 沿用 `netops.ai.use`)、`/endpoint-audit/*` 8 支(`netops.endpoint-audit.read`),以及清單 / 摘要的新篩選與欄位(§17.1)。API 權限登記在 `backend/src/openapi.ts`、選單節點登記在 `deploy/gateway-rbac.yaml`(避免 Gateway 把選單節點誤建為 api)。

錯誤代碼:`NETOPS_SMARTIT_DISABLED`(503,沿用)、`NETOPS_SMARTIT_UNAVAILABLE`(424)、`NETOPS_ENDPOINT_NOT_FOUND`(404)、`NETOPS_ENDPOINT_TOO_SOON`(429)、`NETOPS_ENDPOINT_AUTHOR_UNKNOWN`(403);P1–P11 新增 `NETOPS_AUDIT_RANGE_TOO_LONG`(400)、`NETOPS_EXPORT_TOO_LARGE`(400)、`NETOPS_AI_DISABLED`(409)。

## 8. 工作項目

| 項目 | 內容 | 狀態 |
| --- | --- | --- |
| SI-0 | SmartIT 資料表關聯調查(`docs/smartit/`) | 完成 |
| SI-1 | 後端:SmartIT 唯讀查詢、快取、清單 / 明細 / 匯出 API | 完成(單元測試) |
| SI-2 | 後端:生命週期與 Windows 更新判斷規則 | 完成(單元測試 + 正式資料離線試算) |
| SI-3 | 後端:標記與異動紀錄 | 完成(單元測試) |
| SI-4 | 前端:SmartIT 端點資訊群組、兩頁、明細抽屜、標記對話框;權限登記(`deploy/gateway-rbac.yaml`) | 完成(mock 畫面檢查) |
| SI-5 | 測試區驗收(真實 SmartIT、admin / viewer 兩帳號實測;標記、匯出),驗收後的待修 F1–F6 與標記綁定事件單(方案 B:有效標記才回寫 INC,否則開標記對話框預填)已修(驗收報告 !245、修正 !246);新路由是 Gateway 草稿,要在 GigaItApp 發布;`rbac-test` 若早於新映像啟動,`includes` 會略過,要重跑一次。報告 `docs/archive/test-reports/2026-12-08-smartit-si5-acceptance.md` | 測試區完成;**正式區上線(2026-12-08,!260)** |
| SI-6 | 標記資料(`endpoints/`)加入 NAS 每日備份 | 完成(需求方 2026-12-08 決定;!258,Gemini 審查 #1726;已上正式區) |
| P3–P6 | 網通 / IT 專區、防毒、硬碟 / 記憶體 / SSD、Agent 版本與沒套政策(`modules/endpoints/health.ts`) | 完成,MR !248 |
| P1 | 微軟已知問題對照(`infra/ms-release-health.ts`、`modules/endpoints/known-issues.ts`) | 完成,MR !249 |
| P7–P10 | 端點稽核頁(USB、軟體異動、外傳統計、軟體授權;獨立權限)、久未重開機與機齡 | 完成,MR !250 |
| P2、P11 | AI 更新建議(`modules/endpoints/advice.ts`)、Agent 離線但 PA 仍有流量 | 完成,MR !251 |
| F1 | 驗收發現:稽核日誌表電腦名稱欄位是 `computer_name`,三支稽核 API 回 424 | 修正完成,MR !254 |
| CI | `.gitlab-ci.yml` 加速(檢查依變更目錄執行、可中斷、部署排隊) | 完成,MR !255(Gemini 審查) |
| 趨勢 / S18 | 「沒有趨勢科技」卡片、網通 / IT 專區預設 S18 開頭部門 | 完成,MR !256 |

## 9. P1–P11 功能(已完成,測試區驗收 2026-12-08)

資料可用性以 2026-12-08 抽樣為準。總提示詞與審查過程已封存在 `docs/archive/`(`GEMINI-PROMPT-SMARTIT-*.md`、`archive/test-reports/2026-12-08-smartit-p1-p11-acceptance.md`、`archive/reviews/2026-12-08-smartit-rbac.md`)。

| # | 功能 | 資料 | 狀態 |
| --- | --- | --- | --- |
| P1 | **微軟已知問題對照**:抓微軟 Windows release health(已知問題),依 KB 精準對照公司內已裝或失敗的更新,提示「這個 KB 有已知問題,建議先暫緩」(PatchLight 類工具的做法) | 外部:Microsoft release health(7 個頁面);內部:`hotfixlog`、`hotfix` | 完成(測試區驗收 2026-12-08);主機 2、3 容器內都連得到(Q5) |
| P2 | **AI 更新建議**:把合規摘要、失敗排行、已知問題彙總交給 AI 主機,按按鈕產生「本週建議處理清單」並保留結果(K3);不送個資 | 本功能摘要 + AI 主機 | 完成(測試區驗收 2026-12-08) |
| P3 | **網通 / IT 電腦專區**:以 NaNa 部門代碼(預設 `S18*`)或電腦名稱規則篩出專區,列沒更新的 | `smartit` + NaNa 部門 | 完成(測試區驗收 2026-12-08;專區 10 台) |
| P4 | 未裝防毒 / 防毒非公司標準(趨勢科技 / Defender);「沒有趨勢科技」卡片 | `software.is_antivirus`、`antivirus_sort` | 完成(測試區驗收 2026-12-08) |
| P5 | 硬碟快滿、記憶體不足、SSD 健康度 | `logical_disk`、`smartit.memory_*`、`physical_disk.ssdhealth` | 完成(測試區驗收 2026-12-08) |
| P6 | Agent 版本分布與待升級、沒套政策的電腦 | `smartit.version`、`client_policy_name`、`policy_apply` | 完成(測試區驗收 2026-12-08) |
| P7 | USB / 隨身碟插拔稽核、軟體安裝 / 移除稽核(端點稽核頁) | `system_change`、`software_change` | 完成(F1 修正後驗收 2026-12-08) |
| P8 | 大量外傳檔案(IM 傳檔、網頁上傳)統計排行;只出統計,不顯示檔名與網址(K2) | `im_trans_log`、`web_upload_backup_log` | 完成(F1 修正後驗收 2026-12-08) |
| P9 | 軟體授權數與未歸類軟體(授權數 0 / 空值顯示「未維護」,不判超用) | `software`、`virtual_software*` | 完成(測試區驗收 2026-12-08) |
| P10 | 久未重開機(預設 30 天)、機齡(BIOS 日期,預設 5 年)汰換評估 | `systemlastboottime`、`bios_date` | 完成(測試區驗收 2026-12-08) |
| P11 | 與 PA 交叉:「Agent 離線但 PA 近 24 小時仍有流量的 IP」(已排除 DHCP 改配) | `smartit.ip` + ClickHouse | 完成(測試區驗收 2026-12-08) |
| — | URL / 列印 / 應用程式使用 / 檔案稽核、CVE、派送、保固折舊 | 對應表全空 | **SmartIT 主控台要先開稽核**,或等 RustIt |

可調門檻(環境變數,預設值見 `docs/PROJECT-MAP.md`):`NETOPS_ENDPOINT_*`(專區、防毒標準、硬碟 / 記憶體 / SSD、重開機天數、機齡)、`NETOPS_KNOWN_ISSUES_*`、`NETOPS_AUDIT_BULK_UPLOAD_MB`。**目前 `deploy/docker-compose.yml` 沒把 `NETOPS_ENDPOINT_*` 傳進容器,門檻實際上用程式預設值**(見 §11)。

## 10. 待決事項

| # | 問題 | 建議(目前實作) |
| --- | --- | --- |
| Q1 | 標記存哪裡 | `infra/store` 檔案(量小、不需 migration、不動資料庫);若要報表或跨系統查詢再搬 SQL Server `netops` schema |
| Q2 | 標記要不要加進 NAS 每日備份 | **需要(需求方 2026-12-08),MR !258 已合併並上正式區**:`endpoints/` 目錄(`marks.json`、`mark-history.json`、`advice.json`)加入每日備份,排除可重抓的 `known-issues.json` |
| Q3 | 落後 45 天、即將到期 180 天、逾期 30 天的門檻 | 照主管截圖;要調整時改 `DEFAULT_RULES` 或做成設定 |
| Q4 | Windows 11 26H2 支援期限 | 先推估 2028-10-10(Pro)/ 2029-10-09(Enterprise),微軟公告後更新 `lifecycle.ts` |
| Q5 | 微軟 release health 能否從主機 2、3 連線 | **主機 2、3 容器內都連得到(!249 實測)**:7 個 release health 頁面與 MSRC API 皆 200,不需 Proxy |
| Q6 | 只給網管還是也給主管檢視 | 目前只給 `netops-admin`;主管要看可另建角色或指派兩個選單節點。注意:`netops.endpoint.read` 也包含「重新整理」與匯出含個資的 CSV,開唯讀主管角色時視需要拆權限(Gemini 審查 2026-12-08 提醒 3) |
| Q7 | 標記要不要綁定事件處理 | **需求方 2026-12-08 選 B**:保留現有 5 種標記,另加「建立 / 加到事件單」並互相連結(標記存 INC 編號、事件單證據存電腦資訊;`lookupKey` 用 SmartIT `serial`、事件來源 `endpoint`;「需處理未標記」照舊;不動資料庫 schema)。手冊 `GEMINI-PROMPT-SMARTIT-SI5-FIX.md` |

### 需求方 2026-12-08 決定(P1–P11 開發與驗收)

| # | 決定 |
| --- | --- |
| K1 | 端點稽核頁(P7、P8、P9)獨立權限 `netops.endpoint-audit.read`,只給 `netops-admin` |
| K2 | P8 外傳檔案只出統計排行,不顯示檔名、網址、路徑 |
| K3 | P2 AI 更新建議按按鈕產生並保留結果,不做排程 |
| K4 | P1 連不到微軟時先停下回報(實測兩區都通,已實作) |
| — | Agent 舊版維持「非最新版本都算」(測試區 129 台),不改判斷基準 |
| — | 防毒新增「沒有趨勢科技」卡片(= 沒裝防毒 + 非標準防毒,篩選 `av=no-standard`) |
| — | 網通 / IT 專區 = NaNa 部門代碼 **S18 開頭**(S1800 資訊服務部、S1810 網路通訊課、S1820 資訊應用課);程式預設 `S18*`,`NETOPS_ENDPOINT_ZONE_DEPT_CODES` 有設定時以設定為準,設 `-` 關閉 |

## 11. 後續待辦(未排)

| # | 項目 | 說明 |
| --- | --- | --- |
| 1 | compose 傳入 `NETOPS_ENDPOINT_*` | `deploy/docker-compose.yml` 沒把任何 `NETOPS_ENDPOINT_*` 設定傳進容器,P3–P6、P10 的門檻在測試區、正式區都改不了(目前靠程式預設值,專區預設 `S18*` 也是為此寫在程式裡)。改 compose 屬敏感變更,需另一個 AI 審查紀錄 |
| 2 | 驗收觀察 O2 | 稽核頁 90 天上限以「含起訖」計(相差 90 天會被擋成 91 天);文案寫明「含起訖共 90 天」 |
| 3 | 驗收觀察 O3 | 已知問題篩選依電腦已裝 KB 比對,不是依問題的影響版本欄位;清單可能出現與「影響版本」不同版本的電腦,畫面可加說明 |
| 4 | 驗收觀察 O5 | 軟體授權抽屜「安裝電腦」同一台電腦每個版本一列,可合併顯示版本 |
| 5 | 驗收觀察 O6 | 端點稽核「軟體異動」分頁指標卡副標直接顯示 `SOFTWARE_CHANGE_TYPE_ADD` / `SOFTWARE_CHANGE_TYPE_REMOVE`,改成中文 |
| 6 | 匯出超限狀態碼不一致 | 稽核匯出超過 10,000 筆回 400 `NETOPS_EXPORT_TOO_LARGE`,AD 同類匯出回 422;統一 |
| 7 | 授權 429 沒帶 `details.retryAfter` | 端點稽核軟體授權 `refresh=true` 在 60 秒冷卻內回 429 `NETOPS_ENDPOINT_TOO_SOON`,只把剩餘秒數寫在訊息,沒有像端點頁重新整理一樣帶 `details.retryAfter` |
| 8 | 一般帳號 403 驗證 | 用非網管帳號打 `/api/netops/endpoint-audit/usb` 與 `/api/netops/endpoints`,應為 403;待需求方驗 |
| 9 | 軟體授權數未維護 | 正式區驗收:軟體授權表「未維護」187 處,SmartIT 的授權數幾乎沒填;要判斷超用需先請 SmartIT 管理者維護授權數 |
| 10 | NAS 備份確認 | !258 上線後隔天確認 `giga-netops/{test,prod}/netops-kb-*-YYYYMMDD.tar.gz` 內有 `endpoints/`(有存過標記才會有) |
