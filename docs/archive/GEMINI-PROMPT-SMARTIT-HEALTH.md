# 給 Gemini(2/3):SmartIT 網通專區、防毒、硬體與 Agent 健康(P3、P4、P5、P6)

> 三份手冊的第 2 份。第 1 份 `GEMINI-PROMPT-SMARTIT-SI5-FIX.md`(SI-5 待修 + 標記綁定事件單);第 3 份 `GEMINI-PROMPT-SMARTIT-KNOWN-ISSUES.md`。
> 分工:**Gemini 實作,Claude 審查**(需求方 2026-12-08 指定)。審查意見寫 MR 評論或 `docs/reviews/2026-12-DD-smartit-health.md`。
> **共同規則(Git、範圍與紀律、功能 MR 不改文件、測試不得刪減、完成標準、回報格式)一律照第 1 份手冊 §0,本份不重複**;本份只寫差異。

## 1. 先讀

- `docs/SMARTIT-PLAN.md` §4–§7、§9(P3–P6)、§10。
- `docs/smartit/SCHEMA-ASSETS.md`:§0、§4(smartit 主表欄位分組)、§5、§6(點子 1、2、3、5、16)、§7(資料品質注意事項)。
- `docs/smartit/SCHEMA-POLICY.md`:§0、§2、§4、§5(點子 1、11)。
- 程式:`backend/src/infra/mssql/smartit-endpoints.ts`(`createSmartItEndpointSource`、`COMPUTERS_SQL`、`DISK_SQL`、`HOTFIX_SQL` 等)、`backend/src/modules/endpoints/{service,routes,winupdate,lifecycle}.ts`、`backend/src/infra/store/endpoints.ts`、`frontend/src/pages/smartit/{Endpoints,WinUpdate}.vue`、`frontend/src/composables/useEndpoints.ts`、`frontend/src/api/endpoints.ts`、`deploy/gateway-rbac.yaml`。
- 資料品質(務必遵守):smartit 查詢加 `isdelete = 0`;同一 `computername` 可能多筆(取有效列);`hdd` / `memory` 單位 MB,邏輯磁碟網路磁碟 `total_space` 上限 4194303 不能當真實容量;`smartit.write_date` 不是心跳,在線用 `agent_status.last_check_time`;`userid = SYSTEM` 要改用 `last_userid`。

## 2. 分支

- 基準:**第 1 份的分支 `feature/smartit-si5-fix`**(堆疊;若第 1 份已合併進 `develop`,改從 `origin/develop`)。新分支:`feature/smartit-health`。
- MR 目標:第 1 份未合併時指向 `feature/smartit-si5-fix`(MR 描述註明「堆疊於 !<編號>」);已合併則指向 `develop`。**只開不合併**。
- 開工第一步 `git fetch origin`,確認第 1 份分支是否有新提交,必要時先合進來。

## 3. 範圍

**全部唯讀 SmartIT**:後端擴充 `infra/mssql/smartit-endpoints.ts` 的查詢(新增 SQL 常數、條件用參數、不組字串),經既有快取與 `lastError` 機制;**不新增資料庫寫入、不新增儲存檔**。在「端點電腦」與「Windows 更新合規」頁新增篩選與指標卡,清單與匯出 CSV 同步帶出新欄位 / 旗標。權限沿用 `netops.endpoint.read`(讀),新增 API 若無必要不新增權限節點;動到 `gateway-rbac.yaml` 視為敏感變更(見第 1 份 §0)。

### P3 網通 / IT 電腦專區

目的:篩出網通 / IT 人員的電腦,列出沒更新的(主管信「網通電腦常沒更新」)。

- 定義:部門(NaNa `OrganizationUnit.id`)在「專區部門代碼清單」內,**或**電腦名稱符合「專區名稱規則」。
- **「網通 / IT 部門」用哪些 NaNa 部門代碼、電腦名稱規則是什麼,不要猜**:寫成**可設定**(環境變數或 `infra/store` 設定檔二擇一,沿用專案既有設定慣例,例如 `NETOPS_ENDPOINT_ZONE_DEPT_CODES`、`NETOPS_ENDPOINT_ZONE_NAME_PATTERNS`;機密規則不適用,這只是部門代碼);**預設為空清單**,未設定時專區顯示「尚未設定部門代碼」提示、不報錯。
- **待需求方提供**:網通 / IT 的 NaNa 部門代碼(與名稱對照)與電腦名稱規則。回報時列為「待需求方提供」。
- 畫面:端點電腦頁與更新合規頁加「專區」篩選(全部 / 網通 IT 專區);更新合規頁加一張卡「專區未更新」(專區內狀態為停止支援 / 落後 / 即將停止的台數)並可點擊套用篩選。

### P4 防毒檢查

- 資料:`software.is_antivirus = 'Y'` 與 `antivirus_sort`(19 / 20 / 22 = 趨勢科技 OfficeScan / Apex One,30 = Windows Defender);`antiviruses` 表是空的,**不要用**。`software` 是最新盤點快照,以 `smartit_serial` 對 smartit。
- 狀態(互斥):`none` 沒有防毒、`nonstandard` 有防毒但非公司標準、`ok` 公司標準。**公司標準預設 = 趨勢科技(19 / 20 / 22)**,寫成可設定常數(例如 `ANTIVIRUS_STANDARD_SORTS`);Defender(30)是否算標準**待需求方確認**,預設算「非標準」並在畫面標示「Windows Defender」。
- 同一台多個防毒:有任一標準者算 `ok`。
- 畫面:篩選「防毒狀態」(沒有防毒 / 非標準 / 標準),卡片「沒有防毒」「非標準防毒」;清單新增欄位「防毒」(產品名稱 + 版本);CSV 加欄。
- 參考實測(2026-12-08,可當驗收粗略基準):現行 283 台沒有任何防毒約 2 台、沒有趨勢科技約 10 台。

### P5 硬碟、記憶體、SSD 健康

門檻寫成常數 / 設定(`DEFAULT_HEALTH_RULES`),不寫死在畫面:

| 旗標 | 條件 | 資料 |
| --- | --- | --- |
| 硬碟快滿 | **系統磁碟**剩餘比例 < 10% | `logical_disk`(`issysdisk`)的 `free_space` / `total_space`;沒有 `logical_disk` 時退而用 `smartit.hdd` / `hdd_free`(MB) |
| 記憶體不足 | 實體記憶體 < 4 GB | `smartit.memory_physical_total`(MB;必要時對 `memorybank`) |
| SSD 健康度低 | `ssdhealth` < 80(最低約 15) | `physical_disk.ssdhealth`、`isssd`、`modelnumber`,以 `smartit_serial` 對 smartit;多顆磁碟取最低值 |

- 參考實測:剩餘 <10% 約 2 台、<4GB 約 25 台。
- 畫面:篩選「硬體健康」(硬碟快滿 / 記憶體不足 / SSD 健康度低);卡片三張;抽屜「基本資訊」標示旗標與數值;CSV 加欄(最低 SSD 健康度、系統碟剩餘 %、記憶體 GB)。

### P6 Agent 版本與政策

- **Agent 舊版**:`smartit.version` 與公司內最新版比較(同 OS 組建「比公司最新舊」的做法:取有效電腦中最大版本字串為基準,版本字串是 `x.y.z(…_YYYYMMDD)` 格式,**比較規則要寫成可測的純函式並補測試**,解析失敗視為「無法判斷」,不當舊版)。參考實測:舊 24.1016 版 38 台。
- **沒套政策**:`smartit.client_policy_name = '_policy_unassigned'`(實測 64 台)。也參考 `policy_apply_switch`;判斷規則寫在程式常數並加註解。
- 畫面:篩選「Agent 健康」(Agent 舊版 / 沒套政策);卡片「Agent 舊版」「沒套政策」;`Agent 版本分布`小表(版本、台數,點列套用篩選);CSV 加欄(Agent 版本、政策名稱)。

## 4. 共通要求

1. 新旗標**不影響**既有 Windows 更新狀態(`eol / expiring / behind / ok / unknown`)與「需處理未標記」定義。
2. 新查詢獨立常數、失敗時沿用既有 `lastError` / 舊快照機制;冷快取讀取耗時要在 MR 描述回報(開發機或測試區量測);單次重新整理仍須遠低於 `x-timeout-ms: 60000`,必要時分批或並行,不得拖慢既有端點。
3. API:優先**擴充既有** `GET /endpoints`(新增篩選參數與回傳欄位)、`GET /endpoint-winupdate-summary`(新增計數)、`GET /endpoints/export`(新增欄位);新增參數用 enum 白名單驗證。**先查 Gateway 既有路由,不重複**。
4. 單元測試:每條規則(門檻邊界、缺資料、多顆磁碟、多個防毒、版本字串解析失敗)、篩選與計數;前端掛載測試:新卡片、篩選、專區未設定的提示。
5. 畫面維持既有風格(卡片等高,第 1 份 F1 修好後的樣式)。

## 5. 驗收(由 Claude 在測試區重驗,需求方協助)

- P3:設定部門代碼後專區清單正確、未設定時提示;P4 / P5 / P6:卡片數字與 SmartIT 主控台抽樣核對各 3 台;CSV 新欄位 Excel 中文正常;既有卡片數字(283 / 199 / 39 / 5 / 40)不變;冷讀取耗時。

## 6. 回報時要列「待需求方提供 / 決定」

- 網通 / IT 的 NaNa 部門代碼與電腦名稱規則(P3)。
- Defender 是否算公司標準(P4)。
- 硬碟 / 記憶體 / SSD 門檻是否維持 10% / 4 GB / 80。
