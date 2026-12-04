# NetOps 事件處理紀錄與管理報告企劃(IR / RP)

> 狀態:規劃(2026-12-04,Claude 撰寫),**待需求方回答 §9 待決事項**後開工。
> 分工(需求方 2026-12-04):**Gemini 實作**(後端、前端、測試、文件);**Claude 審查**(每個 MR 的審查紀錄寫在 `docs/reviews/YYYY-MM-DD-<主題>.md`)。
> 適用範圍:PA-560、AD 網域,以及之後新增的資料來源(§3.6、§4.7 的擴充介面)。

## 1. 目標

1. **事件標記與處理紀錄(IR)**:網管在流量、威脅或 AD 畫面看到異常時,一鍵「標記」開成**事件單**,之後在同一張單上記錄處理過程,直到結案。
2. **管理報告(RP)**:給主管看的**週報、月報、季報**,以圖表為主,只放「和上一期比較的差異」「威脅數量」「事件處理狀況」,不放明細。

## 2. 現況與限制(實作前必讀)

| 項目 | 現況 | 對本企劃的影響 |
| --- | --- | --- |
| 資料庫 | **不寫關聯式資料庫**(ARCHITECTURE D20);設定類資料存 JSON 檔、只經 `backend/src/infra/store/`(例:`warroom.ts`、`ip-names.ts`) | 事件單與報告快照**都存 JSON 檔**,不需要資料庫,也不需要需求方另外核准 |
| 原始 log 保留 | ClickHouse:TRAFFIC 30 天、威脅類 90 天、AD 事件 90 天(測試區 2–3 天);彙總表 `pa_heat_*`、`ad_heat_*` 保留較久 | ① 事件單要在標記當下存**證據快照**(§3.4),否則 30 天後點回去查不到;② 季報(最長 92 天)加上「上一季比較」超過 90 天,**不能在產報告時才查原始表**,改用每日快照累積(§4.4) |
| 偵測告警 V-c | 已規劃「告警 → 確認 / 結案」(`netops.alerts.*`,ARCHITECTURE §5),尚未實作 | 建議 V-c 之後**不另做結案流程**,告警直接開事件單或掛到既有事件單(§3.6、Q3) |
| 權限 | API 權限由 BFF 依 `x-permission` 檢查;畫面節點在 `deploy/gateway-rbac.yaml` | 新增權限代碼(§5);`gateway-rbac.yaml` 屬敏感變更,合併前要有 Claude 的審查紀錄 |
| 長時間工作 | 一般 API 不得超過 10 秒(D6) | 報告一律讀快照,不即時掃 ClickHouse;回補(backfill)走背景工作 |
| 圖表 | 前端已引入 ECharts(D40),顏色從主題 token 讀 | 報告頁沿用,不再加圖表套件 |

## 3. 功能一:事件標記與處理紀錄(IR)

### 3.1 概念

- **事件單(incident)**:一件要處理的事。一張單可以掛**多個證據**(多筆 log、多個 IP、多個帳號),因為同一件事常常在 PA 與 AD 同時出現(例:某 IP 掃描 + 同 IP 對 AD 密碼噴灑)。
- **處理紀錄(entry)**:事件單上的時間軸,**只能新增、不能修改或刪除**(稽核需要);寫錯就再寫一筆更正。狀態變更、指派、加證據也自動寫進時間軸。
- 不是每看到一筆 log 就開單:同一個來源(IP / 帳號)已有**未結案**的單時,標記會先問「加到既有事件單」或「另開新單」。

### 3.2 標記入口

| 來源 | 頁面(`frontend/src/pages/`) | 可標記的對象 | 預先帶入的證據 |
| --- | --- | --- | --- |
| PA | `firewall/Live.vue` 即時監控 | 即時 log 列、戰情室節點(IP) | log 列欄位;IP + 時間範圍 |
| PA | `firewall/Search.vue` Log 明細查詢 | 單筆或勾選多筆 log | log 列欄位(含 `seqno`、`sessionid`) |
| PA | `firewall/Events.vue` 安全事件 | 威脅列 | 威脅名稱、嚴重度、來源 / 目的、次數 |
| PA | `firewall/Insight.vue` 分析儀表板、`firewall/Heatmap.vue` 時段明細 | 排行中的 IP / 威脅、熱力圖格子 | 查詢條件 + 當下統計數字 |
| AD | `ad/Insight.vue`(C3 / C4 / C6 / C7) | 帳號、來源 IP | 帳號、姓名部門(對照表)、失敗次數、原因、期間 |
| AD | `ad/Search.vue` Log 明細查詢 | 單筆或多筆事件 | 事件欄位(不含 `message` 全文) |
| 手動 | 事件處理頁「新增事件單」 | 外部通報、使用者回報 | 無,可之後再加證據 |

- 入口統一是一個共用元件(建議 `components/incident/MarkButton.vue` + `MarkDialog.vue`),頁面只傳「來源種類 + 證據物件」;**沒有 `netops.incident-page.write` 權限就不顯示按鈕**(只是體驗,API 仍由 BFF 擋)。
- 標記對話框:標題(預設自動產生,例「203.0.113.5 掃描內網」)、嚴重度、類別、第一筆說明;下方顯示「同來源未結案的事件單」供選擇加入。

### 3.3 欄位

**事件單**

| 欄位 | 說明 |
| --- | --- |
| `id` | `INC-2026-0001`(每年流水號) |
| `title` | 標題,必填,最長 100 字 |
| `severity` | `critical` / `high` / `medium` / `low`(和 PA 威脅嚴重度同一套) |
| `category` | `threat` 威脅、`scan` 掃描、`bruteforce` 暴力破解 / 密碼噴灑、`lockout` 帳號鎖定、`privilege` 特權異動、`policy` 規則 / 設定、`abnormal-traffic` 異常流量、`other`(清單放常數,Q5 可調整) |
| `status` | `open` 新建 → `investigating` 處理中 → `resolved` 已解決 / `false-positive` 誤報;結案後可重開 |
| `sources` | 涉及的來源種類,例 `["pa","ad"]`(由證據自動算) |
| `keys` | 關鍵對象:`[{ type: "ip" \| "account" \| "threat" \| "host", value }]`,用來找「同來源未結案的單」 |
| `assignee` | 負責人 `{ emp, name }`,可空白 |
| `openedAt` / `openedBy` | 建立時間 / 人(`req.identity` 的 `emp` + `name`) |
| `resolvedAt` / `resolution` | 結案時間 / 結案說明(結案時必填) |
| `rootCause` | 原因分類(結案時選):外部攻擊、內部設備異常、使用者操作、設定錯誤、誤報、其他 |
| `version` | 樂觀鎖版本號,每次寫入 +1 |

**證據(evidence)**:`{ id, source, kind, capturedAt, capturedBy, summary, data, link }`

- `source`:`pa` / `ad` / 之後新增的來源代碼。
- `kind`:`log`、`threat`、`ip`、`account`、`slice`(時段)、`stat`(統計)。
- `data`:**標記當下的快照**(§3.4)。
- `link`:回原頁面的查詢條件(前端路由 + query),原始 log 還在保留期內時可以點回去。

**處理紀錄(entry)**:`{ id, at, by, type, text, meta }`;`type`:`note` 說明、`action` 處置動作、`status` 狀態變更、`assign` 指派、`evidence` 加證據、`reopen` 重開。`text` 最長 2,000 字,純文字(前端顯示時跳脫,不支援 HTML)。

### 3.4 證據快照規則

- 只存**判斷需要的欄位**,不存整筆原始 log:PA 存時間、類型、來源 / 目的 IP 與 port、App、規則、動作、威脅名稱與嚴重度、次數、`seqno` / `sessionid`;AD 存時間、事件 ID、帳號、來源 IP / 工作站、原因、DC。**AD `message` 全文不存**(沿用 AV 規則)。
- 一次標記最多 200 筆 log 進快照,超過只存前 200 筆 + 總筆數與查詢條件。
- 姓名、部門(IP 對照表)存在快照裡,因為事後對照表可能會變;事件單屬於內部資料,權限見 §5。
- 單一事件單檔案上限 1 MB,超過回 413(錯誤代碼見 §3.6)。

### 3.5 狀態流程

```mermaid
stateDiagram-v2
  [*] --> open: 標記 / 手動新增
  open --> investigating: 開始處理(或第一筆處置紀錄)
  investigating --> resolved: 結案(必填結案說明、原因分類)
  investigating --> false_positive: 判定誤報(必填說明)
  open --> false_positive
  resolved --> investigating: 重開(必填原因)
  false_positive --> investigating: 重開
```

### 3.6 後端

**儲存**(新增 `backend/src/infra/store/incidents.ts`,資料目錄下):

```text
incidents/
  items/INC-2026-0001.json   每張單一個檔(含證據與處理紀錄)
  index.json                 清單摘要(id、title、severity、category、status、keys、assignee、時間、version),可由 items/ 重建
  seq.json                   每年流水號
```

- 寫入用既有 `files.ts` 的 `writeJson`(原子寫入);單一容器,程序內用一個 mutex 序列化寫入(D6「只跑單一容器」)。
- 每次寫入比對 `version`,不一致回 409。
- `incidents/` **不可重建,要列入 NAS 每日備份**(比照知識庫,改 `deploy/` 備份腳本,敏感變更)。

**模組**:新增 `backend/src/modules/incident/`(`routes.ts`、`service.ts`、`sources.ts`)。

**來源擴充介面**(`sources.ts`):每個來源登記一筆,之後新增來源(例:交換器、RustIt 端點、V-c 告警)只加一筆,不改事件單本身:

```ts
interface IncidentSource {
  code: string;                 // 'pa' | 'ad' | ...
  label: string;                // '防火牆 PA-560'
  kinds: string[];              // 接受的證據種類
  sanitize(kind: string, data: unknown): unknown;  // 白名單欄位、去掉不該存的欄位(例 AD message)
  keysOf(kind: string, data: unknown): { type: string; value: string }[]; // 抽出 IP / 帳號等
}
```

**API**(對外 `/api/netops/*`,後端 `/v1/*`;詳細格式寫進 `docs/API.md` 新章節):

| 方法 | 路徑 | 權限 | 說明 |
| --- | --- | --- | --- |
| GET | `/v1/incidents` | `netops.incident.read` | 清單;篩選 `status`、`severity`、`category`、`source`、`assignee`、`q`(標題 / key)、期間;分頁 |
| GET | `/v1/incidents/open-by-key` | `netops.incident.read` | `type` + `value`,回同對象未結案的單(標記對話框用) |
| GET | `/v1/incidents/{id}` | `netops.incident.read` | 單張(含證據、時間軸) |
| POST | `/v1/incidents` | `netops.incident.write` | 建立(可同時帶第一批證據與第一筆說明) |
| PATCH | `/v1/incidents/{id}` | `netops.incident.write` | 改標題、嚴重度、類別、負責人、狀態(結案 / 重開規則見 §3.5);帶 `version` |
| POST | `/v1/incidents/{id}/entries` | `netops.incident.write` | 新增處理紀錄;帶 `version` |
| POST | `/v1/incidents/{id}/evidence` | `netops.incident.write` | 加證據;帶 `version` |
| GET | `/v1/incidents/stats` | `netops.incident.read` 或 `netops.report.read` | 期間內新增、結案、未結、平均處理時間,依類別 / 嚴重度 / 來源(報告也用) |

- 不提供刪除 API(稽核);建錯的單用「誤報」結案並寫說明。
- 錯誤代碼(加在 `docs/API.md` 錯誤代碼章節,前綴 `NETOPS_`):`NETOPS_INCIDENT_NOT_FOUND`(404)、`NETOPS_INCIDENT_VERSION_CONFLICT`(409)、`NETOPS_INCIDENT_INVALID_TRANSITION`(409)、`NETOPS_INCIDENT_TOO_LARGE`(413)、`NETOPS_INCIDENT_SOURCE_UNKNOWN`(400)。
- 不提供 OpenAPI 以外的寫入管道;所有寫入記錄 `emp` + `name`,不信任前端傳入的身分。

### 3.7 前端

新增選單「事件處理」(建議放新群組「事件與報告」,Q6):

1. **清單頁**:上方 4 張指標卡(未結案、處理中、本週新增、本週結案);表格欄位:編號、嚴重度、標題、類別、來源(PA / AD 圖示)、負責人、狀態、建立時間、經過時間;篩選同 API。
2. **單張頁**(或右側抽屜):上半是事件資訊(可編輯欄位、狀態按鈕);中間「證據」卡片清單(快照摘要 + 「回原頁查詢」連結,超過保留期限時灰掉並提示);下半是**處理時間軸**與新增紀錄輸入框(類型:說明 / 處置動作)。
3. **標記元件**:§3.2 各頁接上。

## 4. 功能二:管理報告(RP)

### 4.1 原則

- 讀者是主管:**一頁看完**(A4 橫式 1–2 頁),圖表為主,每張圖都要有「和上一期比」的數字。
- 不放 IP 明細、log 明細;Top N 最多 5 項。
- 已發布的報告**內容固定**,不因之後資料過期或重算而改變。

### 4.2 期間

| 種類 | 期間(Asia/Taipei) | 比較對象 | 產生時間 |
| --- | --- | --- | --- |
| 週報 | 週一 00:00 – 週日 24:00 | 上一週 | 週一 04:00 |
| 月報 | 1 日 – 月底 | 上個月(另附去年同月,有資料才顯示) | 每月 1 日 04:00 |
| 季報 | Q1–Q4 | 上一季 | 每季第一天 04:00 |

04:00 是在每天 02:30 冷歸檔之後,避開歸檔的鎖。

### 4.3 報告內容

| # | 區塊 | 圖表形式 | 內容 |
| --- | --- | --- | --- |
| R1 | 重點指標 | 6–8 張指標卡,附 ▲▼ 百分比與上一期數值 | PA 威脅總數、critical + high 數、阻擋率;AD 登入失敗、帳號鎖定、特權群組異動;事件單新增 / 結案 / 未結 |
| R2 | 威脅趨勢 | 折線圖:本期 vs 上一期(疊在同一張,週 / 月報按天,季報按週) | 威脅數量走勢 |
| R3 | 威脅嚴重度 | 堆疊柱狀(本期 vs 上一期兩根) | critical / high / medium / low 組成變化 |
| R4 | Top 5 威脅 | 水平長條 + 變化標記 | 威脅名稱、次數、和上一期比;**本期新出現**的標「新」 |
| R5 | 外部來源 Top 5 國家 | 水平長條 | 攻擊來源國家與變化(沿用 insight 的國家資料) |
| R6 | AD 帳號安全 | 小型組合圖 | 登入失敗、鎖定趨勢;反覆鎖定帳號數(不列帳號名,Q7) |
| R7 | **事件處理** | 甜甜圈(依類別)+ 指標(平均處理時間、結案率)+ 清單 | 本期事件單:編號、標題、嚴重度、狀態、處理時間;未結案的列在最上面。只列 critical / high 與未結案的,最多 10 張 |
| R8 | 重點摘要 | 3–5 行文字 | 由網管撰寫(可用 AI 擬草稿,Q8);放在報告最上方 |

- R1–R7 自動產生;R8 是唯一人工內容。
- 之後新增的來源加自己的區塊(§4.7),不改既有區塊。

### 4.4 資料來源:每日快照

為了季報(超過原始 log 90 天保留)與「報告內容固定」,改成**每天產生一份當日統計快照**,週 / 月 / 季報由每日快照組合:

```mermaid
flowchart LR
  CH[(ClickHouse<br/>pa_heat_1d · 威脅原始表<br/>ad_heat_1d · ad_events)] -->|每天 03:30 算前一天| D[每日快照<br/>reports/daily/YYYY-MM-DD.json]
  I[(事件單 incidents/)] --> R
  D -->|週 / 月 / 季組合| R[報告<br/>reports/weekly|monthly|quarterly/...json]
  R --> P[報告頁 / 列印]
```

- **每日快照內容**:PA 威脅總數、依嚴重度、依動作(阻擋 / 放行)、威脅名稱 Top 50、來源國家 Top 50;AD 登入失敗、鎖定、特權異動、反覆鎖定帳號數;快照版本號 `rollupVersion`。
- Top N 由每日 Top 50 合併,**是近似值**,報告頁註明「排行依每日前 50 名合併」。
- **上線時回補**:對原始表還在保留期內的天數(正式區約 89 天)回補每日快照(背景工作,一天一天算,可中斷續跑);更早的期間沒有快照,報告該區塊顯示「資料不足」,**不顯示 0**(AGENT §5「查無紀錄不等於沒有發生」)。
- 某天快照失敗:每小時重試;到產生報告時仍缺,報告標示缺哪幾天,仍可產生。
- 測試區 TTL 只有 2–3 天:驗收時用回補 + 手動指定期間產生報告即可,不必等滿一週。
- 新增模組 `backend/src/modules/report/`;ClickHouse 查詢寫在 `infra/clickhouse` 的具名函式(唯讀帳號),快照讀寫在 `infra/store/reports.ts`。
- `reports/` 也**列入 NAS 備份**(過了保留期就無法重建)。

### 4.5 產生與發布

- 排程自動產生為**草稿**;網管(`netops.report.write`)補 R8 重點摘要後按「發布」。
- **主管只看得到已發布的報告**(Q9);草稿可以「重新產生」(例:補了缺的每日快照),發布後要重新產生需先「撤回發布」,並保留舊版(`history/`,保留最近 5 份)。
- 草稿超過 3 個工作天未發布,報告清單頁標示提醒(第一版不寄信,Q10)。

### 4.6 API

| 方法 | 路徑 | 權限 | 說明 |
| --- | --- | --- | --- |
| GET | `/v1/reports?type=weekly\|monthly\|quarterly` | `netops.report.read` | 清單;無 `netops.report.write` 時只回已發布 |
| GET | `/v1/reports/{type}/{periodKey}` | `netops.report.read` | 單份(`periodKey`:`2026-W49`、`2026-12`、`2026-Q4`) |
| POST | `/v1/reports/{type}/{periodKey}/regenerate` | `netops.report.write` | 重新產生草稿(讀每日快照,秒級完成) |
| PATCH | `/v1/reports/{type}/{periodKey}` | `netops.report.write` | 改 R8 摘要;帶 `version` |
| POST | `/v1/reports/{type}/{periodKey}/publish`、`/unpublish` | `netops.report.write` | 發布 / 撤回 |
| POST | `/v1/reports/rollups/backfill` | `netops.report.write` | 回補每日快照(工作模式,回 202 + 工作 ID;只有建立者可查) |
| GET | `/v1/reports/rollups/status` | `netops.report.write` | 每日快照涵蓋範圍、缺的日期、最後錯誤 |
| POST | `/v1/reports/{type}/{periodKey}/ai-draft` | `netops.report.write` + `netops.ai.use` | (Q8 同意時)AI 依 R1–R7 數字擬 R8 草稿,只送統計數字 |

錯誤代碼:`NETOPS_REPORT_NOT_FOUND`(404)、`NETOPS_REPORT_PUBLISHED`(409,已發布不可重新產生)、`NETOPS_REPORT_VERSION_CONFLICT`(409)、`NETOPS_REPORT_PERIOD_INVALID`(400)。

### 4.7 來源擴充介面

```ts
interface ReportSource {
  code: string;                                       // 'pa' | 'ad' | ...
  rollupDay(day: string): Promise<unknown>;           // 算一天的統計(存進每日快照的 sources[code])
  compose(cur: unknown[], prev: unknown[]): ReportSection[]; // 由多天快照組出區塊與差異
}
```

新來源只要實作這兩個函式並登記;每日快照用 `sources: { pa: {...}, ad: {...} }` 分開存,舊快照沒有新來源的資料時,該區塊顯示「資料不足」。

### 4.8 前端

- 新選單「管理報告」:上方切換 週 / 月 / 季 + 期間下拉;內容依 §4.3 排列;右上「列印 / 存 PDF」用瀏覽器列印(`@media print` 樣式,A4 橫式,隱藏選單與按鈕),**不在後端產生 PDF**。
- 網管另外看到:草稿標記、R8 編輯框、AI 擬稿、重新產生、發布 / 撤回、每日快照狀態。
- 指標卡的升降顏色:威脅、失敗、未結案「上升」為警示色;結案率「上升」為正向色(不要一律紅漲綠跌)。
- 圖表用既有 ECharts 基底與主題 token,明暗主題都要能看、列印時強制淺色。

## 5. 權限(草案,實際代碼依 Gateway 命名規則,登記在 `deploy/gateway-rbac.yaml`)

```text
netops.app.access
└─ netops.group.ops                        事件與報告(新群組,Q6)
   ├─ netops.incident-page.read            事件處理     → netops.incident.read
   │  └─ netops.incident-page.write (button) 標記 / 新增 / 處理 / 結案 → netops.incident.write
   └─ netops.report-page.read              管理報告     → netops.report.read
      └─ netops.report-page.manage (button) 編輯摘要 / 發布 / 重新產生 / 回補 → netops.report.write
```

| 角色 | 內容 |
| --- | --- |
| `netops-admin` | 全部 |
| `netops-viewer` | `netops.incident.read`、`netops.report.read`(Q4:是否也給 `incident.write`) |
| **`netops-report-viewer`(新,Q9)** | 只有 `netops.app.access` + `netops.report-page.read`:給主管,登入後只看到「管理報告」,看不到 PA / AD 明細頁 |

- 各 PA / AD 頁的「標記」按鈕不另外登記按鈕節點,一律看 `netops.incident-page.write`。
- 報告的 R7 只列事件單標題與狀態;主管點進事件單需要 `netops.incident.read`(`netops-report-viewer` 預設沒有,Q9)。

## 6. 工作項目(Gemini 實作,依序)

| # | 項目 | 內容 | 完成條件 |
| --- | --- | --- | --- |
| IR-1 | 事件單後端 | `infra/store/incidents.ts`、`modules/incident/`、來源介面(PA、AD)、API、錯誤代碼、`docs/API.md` | 單元測試:狀態轉換(含不合法轉換)、版本衝突、證據白名單(AD 不存 `message`)、大小上限、`open-by-key`;API 測試含無權限 403 |
| IR-2 | 事件處理頁 | 清單、單張頁、時間軸 | 測試區可建單、處理、結案、重開;時間軸紀錄不能改 |
| IR-3 | 標記入口 | §3.2 各頁接 `MarkButton`;同來源未結案提示 | 每個入口都能開單 / 加到既有單;無權限不顯示按鈕 |
| IR-4 | 權限與備份 | `gateway-rbac.yaml`、NAS 備份加 `incidents/` | **Claude 審查紀錄**;測試區還原演練一次 |
| RP-1 | 每日快照 | `modules/report/` 每日排程、PA / AD `rollupDay`、回補工作、狀態 API | 回補可中斷續跑;缺日標示;快照數字和既有儀表板同期間一致(誤差說明寫進測試報告) |
| RP-2 | 報告組合 | 週 / 月 / 季組合、與上一期差異、R7 事件段、草稿 / 發布 / 撤回 / 歷史 | 單元測試:跨年週(`2026-W53` / `2027-W01`)、閏年、季邊界、資料不足顯示;已發布不可重新產生 |
| RP-3 | 報告頁 | §4.8 畫面、列印樣式 | 三種報告在測試區可看、可列印成 A4 橫式 1–2 頁;明暗主題 |
| RP-4 | 主管角色與 AI 擬稿 | `netops-report-viewer`;(Q8)AI 擬 R8 | 用只有該角色的帳號驗證看不到其他頁;**Claude 審查紀錄** |
| RP-5 | 正式區 | 依 `docs/PROD-RELEASE-*` 慣例寫上架步驟;回補 89 天 | 需求方驗收後由 Maintainer 合併 `main` |

- IR-1 → IR-2 → IR-3 依序;RP-1 可和 IR-2 平行;RP-2 需要 IR-1 的 `/incidents/stats`。
- 一個項目一個 MR,分支 `feature/ir-1-incident-api` 這類命名,從最新 `origin/develop` 開;不推 `develop` / `main`。
- 每個項目同步更新:`docs/API.md`、`docs/PROJECT-MAP.md`、`docs/HANDOFF.md`、`docs/IMPL-PLAN.md` 狀態列;ARCHITECTURE 加決策 D51(事件單)、D52(報告與每日快照)。
- 每個項目寫測試報告 `docs/test-reports/YYYY-MM-DD-<主題>.md`(AGENT 規定格式)。

## 7. 測試與驗收重點

- 標記 → 處理 → 結案 → 重開的完整流程,時間軸內容與操作者正確。
- 兩人同時編輯同一張單:後送出的人收到版本衝突並可重新載入。
- 原始 log 過了保留期後,事件單證據仍可看(快照),「回原頁查詢」正確灰掉。
- 報告數字和同期間儀表板一致(Top N 近似的部分除外並註明)。
- 缺資料時顯示「資料不足 / 缺 N 天」,不顯示 0。
- 主管角色只看得到已發布報告、看不到其他選單。
- 列印:A4 橫式、淺色、無選單、圖表不被切半。

## 8. 不在第一版

- 事件單附件(截圖、檔案):第二版接附件服務 `giga-file-service`(Q11)。
- 報告自動寄信:第二版,沿用公司 SMTP、逐人寄(不寄群組信箱)(Q10)。
- V-c 偵測告警自動開單:等 V-c 實作時接 `IncidentSource`(Q3)。
- 事件單 SLA / 逾期提醒、與工單系統串接。

## 9. 待決事項(需求方回答後開工;建議欄是 Claude 的建議)

| # | 問題 | 建議 |
| --- | --- | --- |
| Q1 | 事件單存 JSON 檔(不進資料庫),同意? | 同意。量小(預估每年數百張),符合 D20,不需另外核准資料庫 |
| Q2 | 標記時存證據快照(最多 200 筆、只存判斷欄位、AD 不存訊息全文)? | 同意,否則 30 / 90 天後證據消失 |
| Q3 | 規劃中的 V-c 告警,之後改成「自動開事件單 / 掛到既有單」,不另做告警結案流程? | 同意,避免兩套處理流程 |
| Q4 | `netops-viewer` 可以標記與寫處理紀錄嗎? | 不行,只給 `netops-admin`;viewer 只看 |
| Q5 | 類別清單(§3.3)與結案原因分類是否要調整? | 先用草案,上線一個月後依實際使用調整 |
| Q6 | 新群組「事件與報告」,還是把兩個選單放進既有群組? | 新群組,因為跨 PA / AD |
| Q7 | 報告是否列出帳號 / 姓名(例:反覆鎖定的帳號)? | 不列,只列數量;要細節點進 AD 儀表板 |
| Q8 | R8 重點摘要要不要 AI 擬草稿? | 要,只送統計數字,網管修改後發布 |
| Q9 | 新增主管角色 `netops-report-viewer`,只看已發布報告、看不到事件單內容? | 同意;成員由需求方上線時指派 |
| Q10 | 報告第一版只在網頁看 / 列印,不寄信? | 同意,寄信放第二版 |
| Q11 | 事件單附件第一版不做? | 同意,第二版接 `giga-file-service` |
| Q12 | 週報的週從週一開始? | 是 |
