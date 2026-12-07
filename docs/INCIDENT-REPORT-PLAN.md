# NetOps 事件處理紀錄與管理報告企劃(IR / RP)

> 狀態:規劃定案(2026-12-04,Claude 撰寫;需求方 2026-12-04 決定見 §2),待 DB-0(需求方建 schema 與帳號)後開工。
> 分工(需求方 2026-12-04):**Gemini 實作**(後端、前端、測試、文件);**Claude 審查**(每個 MR 的審查紀錄寫在 `docs/reviews/YYYY-MM-DD-<主題>.md`)。
> 適用範圍:PA-560、AD 網域,以及之後新增的資料來源(§3.7、§4.7 的擴充介面)。
> 架構決策:ARCHITECTURE **D51**(事件單、每日統計與報告寫 SQL Server,修改 D20)。

## 1. 目標

1. **事件標記與處理紀錄(IR)**:網管在流量、威脅或 AD 畫面看到異常時,一鍵「標記」開成**事件單**,之後在同一張單上記錄處理過程,直到結案;事件可用**時間線(甘特圖)與日曆**檢視。
2. **管理報告(RP)**:給主管看的**週報、月報、季報**,以圖表為主,只放「和上一期比較的差異」「威脅數量」「事件處理狀況」,不放明細。

## 2. 需求方決定(2026-12-04,照做)

| # | 決定 |
| --- | --- |
| K1 | 標記功能加**時間線 / 日曆甘特圖**(§3.9) |
| K2 | 事件單(含處理紀錄、證據)與**每日統計**寫進**關聯式資料庫**:SQL Server `10.10.130.220`,連線與建庫方式比照 Gateway BFF(§3.6、§4.4)。量小。報告也一併存資料庫 |
| K3 | **主管不另開角色**:需要看報告的主管指派既有的 `netops-viewer`(§5) |
| K4 | 其他問題照 Claude 建議(原 Q1–Q12,結果列在 §9) |

## 3. 功能一:事件標記與處理紀錄(IR)

### 3.1 概念

- **事件單(incident)**:一件要處理的事。一張單可以掛**多個證據**(多筆 log、多個 IP、多個帳號),因為同一件事常常在 PA 與 AD 同時出現(例:某 IP 掃描 + 同 IP 對 AD 密碼噴灑)。
- **處理紀錄(entry)**:事件單上的時間軸,**只能新增、不能修改或刪除**(稽核需要);寫錯就再寫一筆更正。狀態變更、指派、加證據也自動寫進時間軸。
- 不是每看到一筆 log 就開單:同一個來源(IP / 帳號)已有**未結案**的單時,標記會先問「加到既有事件單」或「另開新單」。
- 每張單有兩組時間:**發生期間**(`occurredFrom` / `occurredTo`,預設取證據裡最早 / 最晚的事件時間,可手動改)與**處理期間**(`openedAt` → `resolvedAt`)。甘特圖兩段都畫(§3.9),主管看得出「發生多久才發現、發現後多久處理完」。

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
| `id` | `INC-2026-0001`(每年流水號;資料庫內部另有 `BIGINT` 主鍵,不對外) |
| `title` | 標題,必填,最長 100 字 |
| `severity` | `critical` / `high` / `medium` / `low`(和 PA 威脅嚴重度同一套) |
| `category` | `threat` 威脅、`scan` 掃描、`bruteforce` 暴力破解 / 密碼噴灑、`lockout` 帳號鎖定、`privilege` 特權異動、`policy` 規則 / 設定、`abnormal-traffic` 異常流量、`other`(清單放常數;上線一個月後依使用情形調整) |
| `status` | `open` 新建 → `investigating` 處理中 → `resolved` 已解決 / `false-positive` 誤報;結案後可重開 |
| `sources` | 涉及的來源種類,例 `["pa","ad"]`(由證據自動算) |
| `keys` | 關鍵對象:`[{ type: "ip" \| "account" \| "threat" \| "host", value }]`,用來找「同來源未結案的單」 |
| `occurredFrom` / `occurredTo` | 發生期間(§3.1) |
| `assignee` | 負責人 `{ emp, name }`,可空白 |
| `openedAt` / `openedBy` | 建立時間 / 人(`req.identity` 的 `emp` + `name`) |
| `resolvedAt` / `resolution` | 結案時間 / 結案說明(結案時必填) |
| `rootCause` | 原因分類(結案時選):外部攻擊、內部設備異常、使用者操作、設定錯誤、誤報、其他 |
| `version` | 樂觀鎖(資料庫 `ROWVERSION`,對外轉成字串) |

**證據(evidence)**:`{ id, source, kind, capturedAt, capturedBy, eventFrom, eventTo, summary, data, link }`

- `source`:`pa` / `ad` / 之後新增的來源代碼。
- `kind`:`log`、`threat`、`ip`、`account`、`slice`(時段)、`stat`(統計)。
- `eventFrom` / `eventTo`:證據本身的事件時間(甘特圖與發生期間用)。
- `data`:**標記當下的快照**(§3.4)。
- `link`:回原頁面的查詢條件(前端路由 + query),原始 log 還在保留期內時可以點回去。

**處理紀錄(entry)**:`{ id, at, by, type, text, meta }`;`type`:`note` 說明、`action` 處置動作、`status` 狀態變更、`assign` 指派、`evidence` 加證據、`reopen` 重開。`text` 最長 2,000 字,純文字(前端顯示時跳脫,不支援 HTML)。

### 3.4 證據快照規則

- 原始 log 只保留 30 天(TRAFFIC)/ 90 天(威脅、AD),所以標記當下要存快照,之後才查得到。
- 只存**判斷需要的欄位**,不存整筆原始 log:PA 存時間、類型、來源 / 目的 IP 與 port、App、規則、動作、威脅名稱與嚴重度、次數、`seqno` / `sessionid`;AD 存時間、事件 ID、帳號、來源 IP / 工作站、原因、DC。**AD `message` 全文不存**(沿用 AV 規則)。
- 一次標記最多 200 筆 log 進快照,超過只存前 200 筆 + 總筆數與查詢條件。
- 姓名、部門(IP 對照表)存在快照裡,因為事後對照表可能會變。
- 單一證據 `data` 上限 256 KB,超過回 413。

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

### 3.6 資料庫(K2,ARCHITECTURE D51)

**位置與存取方式**:比照附件服務(`giga-file-service/docs/DATABASE.md` §0)與 Gateway(`giga-api-gateway-bff/docs/DATABASE.md`):

| 項目 | 內容 |
| --- | --- |
| 主機 | `10.10.130.220`(公司 SQL Server **2012 RTM**,與 Gateway 同一台) |
| 資料庫 | **沿用 Gateway 的資料庫,開獨立 schema `netops`**(和附件服務的 `file_svc` 同做法;量小,不另建資料庫):正式 `giganexus_gw`、開發 + 測試 `giganexus_gw_test`、整合測試 `giganexus_gw_poc_test` |
| 帳號 | NetOps 自有 LOGIN,測試兩庫與正式庫**強制分開**(避免主機 2 測試機密連入正式庫,比照附件服務 `04-create-prod-schema.sql`):測試 / 整合測試庫(`giganexus_gw_test`、`giganexus_gw_poc_test`)用 `netops_app` / `netops_migrate`;正式庫(`giganexus_gw`)用 `netops_prod_app` / `netops_prod_migrate`(不同強密碼,`netops_prod_migrate` 只在開發機跑正式區 migration,**不放任何主機**)。App 帳號經 `netops_app_role` 擁有 `netops` 的 SELECT / INSERT / UPDATE / DELETE(對 `incident_entry` / `incident_evidence` 另設 DENY UPDATE / DELETE);Migrate 帳號僅具 `CREATE TABLE` + `SCHEMA::[netops] CONTROL`,**只授權 `netops`**,不讀寫 `gw.*`、`file_svc.*`。**建 schema、LOGIN 與密碼由需求方執行**(DB-0),AI 不經手 |
| 機密 | `NETOPS_DB_HOST`、`NETOPS_DB_PORT`、`NETOPS_DB_NAME`、`NETOPS_DB_USER`、`NETOPS_DB_PASSWORD_FILE`(加 `NETOPS_` 前綴,和既有 `SMARTIT_DB_*` 區分;測試區、正式區只接受 `*_FILE`,AGENT §6);範本見 `backend/.env.example`、`deploy/test.env.example`、`deploy/netops-prod.env.example` |
| 連線加密 | 不加密(SQL Server 2012 RTM 不支援 TLS 1.2,Gateway DATABASE.md 已決定內網不加密) |
| 存取層 | **Drizzle ORM + drizzle-kit,版本鎖定和 Gateway 相同**(新增套件理由:沿用 Gateway 已驗證可用於 2012 的組合);只經 `backend/src/infra/db/` 的具名函式存取,`modules/` 不寫 SQL |
| migration | **在開發機手動執行,不接 CI**(比照附件服務 `giga-file-service/docs/DEPLOYMENT.md`;migrate 帳號不放任何主機):測試區 `netops_migrate`、正式區 `netops_prod_migrate`,密碼只在當次 shell 輸入。**資料表已由需求方 2026-12-04 以 `deploy/db/02-netops-tables.sql` 在三個庫手動建立**(含 DENY),Drizzle schema 以該檔為準,初始 migration 是 baseline。紀錄表放 `netops.__netops_migrations`,**不用 `drizzle` schema**(Gateway `reset-test-db` 會清空它);產生的 SQL 人工審查,只能出現 `netops.`,遵守 2012 語法限制(不可用 JSON 函式、`CREATE OR ALTER`、`DROP … IF EXISTS`、`STRING_AGG`、`TRIM`) |
| 整合測試 | `test:int` 只清空 `netops` schema,使用 `giganexus_gw_poc_test`,**不可指向 `giganexus_gw_test`** |
| 時間 | `DATETIME2(3)` 存 UTC,畫面轉台灣時間 |
| 備份 | 跟著 `giganexus_gw` 一起備份;**DB-0 時確認 `giganexus_gw` / `giganexus_gw_test` 有每日備份** |
| Gateway 登記 | Gateway `docs/DATABASE.md` 開頭加註 schema `netops` 屬 NetOps(跨 repo,開 MR,只改這幾行) |

**資料表**(命名 `snake_case`;共通欄位 `created_at`、`created_by`、`updated_at`、`updated_by` 比照 Gateway):

```sql
netops.incident (
  id             BIGINT IDENTITY PRIMARY KEY,
  code           VARCHAR(20)   NOT NULL UNIQUE,     -- INC-2026-0001
  title          NVARCHAR(100) NOT NULL,
  severity       VARCHAR(10)   NOT NULL,
  category       VARCHAR(30)   NOT NULL,
  status         VARCHAR(20)   NOT NULL,
  sources        VARCHAR(100)  NOT NULL,            -- 逗號分隔,例 pa,ad
  occurred_from  DATETIME2(3), occurred_to DATETIME2(3),
  assignee_emp   NVARCHAR(20), assignee_name NVARCHAR(50),
  opened_at      DATETIME2(3)  NOT NULL, opened_by_emp NVARCHAR(20) NOT NULL, opened_by_name NVARCHAR(50) NOT NULL,
  resolved_at    DATETIME2(3), resolution NVARCHAR(2000), root_cause VARCHAR(30),
  row_ver        ROWVERSION
)  -- 索引:(status, opened_at)、(opened_at)、(occurred_from, occurred_to)

netops.incident_key (
  incident_id BIGINT NOT NULL REFERENCES netops.incident(id),
  key_type    VARCHAR(20)   NOT NULL,               -- ip / account / threat / host
  key_value   NVARCHAR(200) NOT NULL,
  PRIMARY KEY (incident_id, key_type, key_value)
)  -- 索引:(key_type, key_value)(找同來源未結案的單)

netops.incident_evidence (
  id BIGINT IDENTITY PRIMARY KEY, incident_id BIGINT NOT NULL REFERENCES netops.incident(id),
  source VARCHAR(20) NOT NULL, kind VARCHAR(20) NOT NULL,
  event_from DATETIME2(3), event_to DATETIME2(3),
  summary NVARCHAR(500) NOT NULL,
  data NVARCHAR(MAX) NOT NULL,                      -- JSON 快照,應用層驗證與解析(2012 無 JSON 函式)
  link NVARCHAR(1000),
  captured_at DATETIME2(3) NOT NULL, captured_by_emp NVARCHAR(20) NOT NULL, captured_by_name NVARCHAR(50) NOT NULL
)

netops.incident_entry (                             -- 只 INSERT;netops_app 不給這張表 UPDATE / DELETE
  id BIGINT IDENTITY PRIMARY KEY, incident_id BIGINT NOT NULL REFERENCES netops.incident(id),
  at DATETIME2(3) NOT NULL, by_emp NVARCHAR(20) NOT NULL, by_name NVARCHAR(50) NOT NULL,
  type VARCHAR(20) NOT NULL, text NVARCHAR(2000), meta NVARCHAR(MAX)
)  -- 索引:(incident_id, at)

netops.incident_seq (year SMALLINT PRIMARY KEY, last_no INT NOT NULL)   -- 取號用 UPDLOCK + HOLDLOCK
```

- 建單、加證據、加紀錄、改狀態各自**一個交易**完成(主表 + key + entry 一起寫)。
- 更新主表比對 `row_ver`,不一致回 409。
- `netops_app` 對 `incident_entry`、`incident_evidence` **只給 SELECT / INSERT**,由資料庫權限保證時間軸不能被改(DB-0 的授權腳本照此寫)。

**資料庫連不上**:事件單與報告 API 回 424 `NETOPS_DB_UNAVAILABLE`(和 Redis 的 424 同一種處理);PA / AD 其他頁面不受影響,標記按鈕顯示錯誤、不丟失使用者已輸入的內容。BFF 斷路器只看 5xx 與逾時,所以這裡不回 5xx;連線逾時設 5 秒以內。

### 3.7 後端模組與來源擴充介面

新增 `backend/src/modules/incident/`(`routes.ts`、`service.ts`、`sources.ts`)與 `backend/src/infra/db/`(連線、Drizzle schema、具名查詢函式)。

**來源擴充介面**(`sources.ts`):每個來源登記一筆,之後新增來源(例:交換器、RustIt 端點、V-c 偵測告警)只加一筆,不改事件單本身:

```ts
interface IncidentSource {
  code: string;                 // 'pa' | 'ad' | ...
  label: string;                // '防火牆 PA-560'
  kinds: string[];              // 接受的證據種類
  sanitize(kind: string, data: unknown): unknown;  // 白名單欄位、去掉不該存的欄位(例 AD message)
  keysOf(kind: string, data: unknown): { type: string; value: string }[]; // 抽出 IP / 帳號等
  eventRange(kind: string, data: unknown): { from?: string; to?: string }; // 證據的事件時間
}
```

**V-c 偵測告警**(規劃中):之後不另做告警結案流程,告警直接開事件單或掛到既有單,以 `IncidentSource` 接入。

### 3.8 API

對外 `/api/netops/*`,後端 `/v1/*`;詳細格式寫進 `docs/API.md` 新章節,每支都要 `operationId`、`x-permission`、`x-gherkin`(AGENT §8)。

| 方法 | 路徑 | 權限 | 說明 |
| --- | --- | --- | --- |
| GET | `/v1/incidents` | `netops.incident.read` | 清單;篩選 `status`、`severity`、`category`、`source`、`assignee`、`q`(標題 / key)、期間;分頁 `page` / `pageSize`(≤ 100) |
| GET | `/v1/incidents/open-by-key` | `netops.incident.read` | `type` + `value`,回同對象未結案的單(標記對話框用) |
| GET | `/v1/incidents/timeline` | `netops.incident.read` | 甘特圖資料:`from`、`to`(最長 1 年)+ 清單篩選;回每張單的發生 / 處理期間與處理紀錄時間點(只回時間、類型、前 50 字),最多 500 張,超過回 `truncated: true` |
| GET | `/v1/incidents/calendar` | `netops.incident.read` | 日曆資料:`month=YYYY-MM`;回每天新增 / 結案 / 進行中件數、最高嚴重度,與當天威脅量(讀每日統計 §4.4) |
| GET | `/v1/incidents/{id}` | `netops.incident.read` | 單張(含證據、時間軸) |
| POST | `/v1/incidents` | `netops.incident.write` | 建立(可同時帶第一批證據與第一筆說明) |
| PATCH | `/v1/incidents/{id}` | `netops.incident.write` | 改標題、嚴重度、類別、發生期間、負責人、狀態(結案 / 重開規則見 §3.5);帶 `version` |
| POST | `/v1/incidents/{id}/entries` | `netops.incident.write` | 新增處理紀錄 |
| POST | `/v1/incidents/{id}/evidence` | `netops.incident.write` | 加證據 |
| GET | `/v1/incidents/stats` | `netops.incident.read` 或 `netops.report.read` | 期間內新增、結案、未結、平均處理時間,依類別 / 嚴重度 / 來源(報告也用) |

- 不提供刪除 API(稽核);建錯的單用「誤報」結案並寫說明。
- 錯誤代碼(加在 `docs/API.md` 錯誤代碼章節):`NETOPS_INCIDENT_NOT_FOUND`(404)、`NETOPS_INCIDENT_VERSION_CONFLICT`(409)、`NETOPS_INCIDENT_INVALID_TRANSITION`(409)、`NETOPS_INCIDENT_TOO_LARGE`(413)、`NETOPS_INCIDENT_SOURCE_UNKNOWN`(400)、`NETOPS_DB_UNAVAILABLE`(424)。
- 所有寫入記錄 `emp` + `name`(`req.identity`),不信任前端傳入的身分。

### 3.9 時間線 / 日曆甘特圖(K1)

事件處理頁上方切換三種檢視:**清單 / 時間線 / 日曆**,三種共用同一組篩選條件。

**時間線(甘特圖)**

```text
            12/01      12/02      12/03      12/04      12/05   ┊今天
PA ─────────────────────────────────────────────────────────────┊──
 INC-0012 高  ░░░░░░██████████████●────●──────●▌                ┊
 INC-0015 中             ░░███●██████████████████████████████▶ ┊ (未結案,延伸到今天)
AD ─────────────────────────────────────────────────────────────┊──
 INC-0013 嚴重     ░░░░░░░░░░██●███●▌                          ┊
   ░ 發生到發現(occurredFrom → openedAt)  █ 處理中(openedAt → resolvedAt / 今天)
   ● 處理紀錄  ▌ 結案  ▶ 未結案
```

- 一列一張事件單;**依來源(PA / AD / …)或類別分組**(切換);顏色 = 嚴重度;未結案的條延伸到今天,用斜線紋樣標示。
- 縮放:週 / 月 / 季(和報告期間一致),可拖曳平移;今天畫一條垂直線。
- 滑過處理紀錄點顯示「時間、人、類型、前 50 字」;點條開單張頁。
- 只顯示期間內有交集的單;超過 500 張提示縮小範圍或加篩選。

**日曆**

- 月曆格(驗收 B7,2026-12-07):**星期一~日在上方一排、每週一列**(ECharts `calendar.orient: 'vertical'`,格寬自動、格高依該月週數決定,6 週的月份也完整顯示);每天顯示「新增 N / 結案 M」與最高嚴重度色點;格子底色深淺 = 當天 PA 威脅量(來自每日統計,沒有資料的日子不上色並標「無資料」,不當成 0)。
- 「處理中」只算到今天(台灣時間):未結案的事件單,今天以後的日子不算處理中(驗收 B3)。
- 本月沒有每日統計時,說明文字寫「本月尚無每日統計資料……」,不用內部工作項目代號。
- 點日期 → 切回清單,篩選「當天有新增或處理中」的事件單。
- 用意:一眼看出「威脅高峰那幾天,我們有沒有開單處理」。

**單張頁的迷你時間線**:單張頁上方一條橫向時間線,依時間標出證據的事件時間、建單、每筆處理紀錄、狀態變更、結案。

**報告**:R7(§4.3)放一張本期事件單的精簡甘特圖(只列 critical / high 與未結案,最多 10 列)。

**實作**:用既有 ECharts(D40)的 `custom` series 畫甘特、`calendar` 座標畫日曆,**不加新套件**;顏色從主題 token 讀,明暗主題都可看。

### 3.10 前端

新增群組「事件與報告」,選單「事件處理」:

1. **清單**:上方 4 張指標卡(未結案、處理中、本週新增、本週結案);表格欄位:編號、嚴重度、標題、類別、來源(PA / AD 圖示)、負責人、狀態、建立時間、經過時間。
2. **時間線 / 日曆**:§3.9。
3. **單張頁**(或右側抽屜):事件資訊(可編輯欄位、狀態按鈕)→ 迷你時間線 → 「證據」卡片(快照摘要 + 「回原頁查詢」連結,超過保留期限時灰掉並提示)→ 處理時間軸與新增紀錄輸入框(類型:說明 / 處置動作)。
4. **標記元件**:§3.2 各頁接上。
5. **網址參數**(驗收 B11、N4):
   - 事件處理頁支援 `/ops/incidents?id=INC-2026-0003`:載入時自動開該張單的詳情抽屜;關閉抽屜時以 `router.replace` 移除 `id`。單號格式錯誤或單不存在(404 / 403)時,抽屜內顯示明確提示,清單照常。有 `netops.incident-page.read` 即可開(viewer 唯讀,無寫入按鈕)。
   - 安全事件頁(`/firewall/events`)支援網址 `from` / `to`(`YYYY-MM-DD`):合法且在可選期間內就套用,不合法退回最新一天;使用者切換期間時網址同步更新;「標記為事件」的證據連結一併帶上 `from` / `to`。

## 4. 功能二:管理報告(RP)

### 4.1 原則

- 讀者是主管:**一頁看完**(A4 橫式 1–2 頁),圖表為主,每張圖都要有「和上一期比」的數字。
- 不放 IP 明細、log 明細、帳號 / 姓名;Top N 最多 5 項。
- 已發布的報告**內容固定**,不因之後資料過期或重算而改變。

### 4.2 期間

| 種類 | 期間(Asia/Taipei) | 比較對象 | 產生時間 |
| --- | --- | --- | --- |
| 週報 | 週一 00:00 – 週日 24:00 | 上一週 | 週一 04:00 |
| 月報 | 1 日 – 月底 | 上個月(另附去年同月,有資料才顯示) | 每月 1 日 04:00 |
| 季報 | Q1–Q4 | 上一季 | 每季第一天 04:00 |

04:00 是在每天 02:30 冷歸檔、03:30 每日統計之後。

### 4.3 報告內容

| # | 區塊 | 圖表形式 | 內容 |
| --- | --- | --- | --- |
| R1 | 重點指標 | 6–8 張指標卡,附 ▲▼ 百分比與上一期數值 | PA 威脅總數、critical + high 數、阻擋率;AD 登入失敗、帳號鎖定、特權群組異動;事件單新增 / 結案 / 未結 |
| R2 | 威脅趨勢 | 折線圖:本期 vs 上一期(疊在同一張,週 / 月報按天,季報按週) | 威脅數量走勢 |
| R3 | 威脅嚴重度 | 堆疊柱狀(本期 vs 上一期兩根) | critical / high / medium / low 組成變化 |
| R4 | Top 5 威脅 | 水平長條 + 變化標記 | 威脅名稱、次數、和上一期比;**本期新出現**的標「新」 |
| R5 | 外部來源 Top 5 國家 | 水平長條 | 攻擊來源國家與變化(沿用 insight 的國家資料);**排除私有網段與 IP 範圍**(P4):PA 對私有 / 保留位址會把 srcloc 填成 IP 範圍(RFC1918、loopback、link-local、CGNAT、CIDR、IPv6),先排除這些再取 Top 5,不讓它們佔掉名次 |
| R6 | AD 帳號安全 | 小型組合圖 | 登入失敗、鎖定趨勢;反覆鎖定帳號數(只列數量,不列帳號) |
| R7 | **事件處理** | 甜甜圈(依類別)+ 指標(平均處理時間、結案率)+ **精簡甘特圖**(§3.9) | 本期事件單:只列 critical / high 與未結案的,最多 10 張 |
| R8 | 重點摘要 | 3–5 行文字 | 由網管撰寫,可按「AI 擬稿」(只送 R1–R7 的統計數字);放在報告最上方 |

- R1–R7 自動產生;R8 是唯一人工內容。
- **缺漏依來源(PA / AD)分開判定**(驗收 B6):PA 缺某天,只有 PA 的區塊(PA KPI、R2–R5)標「資料不足」;AD 缺某天,只有 AD 的區塊(AD KPI、R6)標「資料不足」。**只採用每日統計狀態為 `ok` 的日子**(失敗的舊列不算)。`meta.missingDays` 是兩個來源缺漏日的聯集;`meta.missingBySource` 為 `{ pa: string[], ad: string[] }`,各來源缺漏的日期(上一期同樣有 `prevMissingBySource`;舊版已發布的報告沒有這兩個欄位)。報告頂端提示依來源寫出缺幾天與日期,AI 擬稿的提示詞也依來源列出缺漏日期。缺漏日在趨勢圖是斷點,不補 0。
- **R2 的 x 軸以本期為準**(驗收 N2):長度 = 本期天數(季報為本期週數),上一期依序對齊、超出本期長度的點捨去(例:30 天的月份對上月 31 天,不出現 `Day 31`)。季報週粒度**每週都顯示 x 軸標籤**(`axisLabel.interval = 0`、旋轉 30°),14 週都看得到第 14 週;日粒度維持自動間隔(驗收 N6)。
- 之後新增的來源加自己的區塊(§4.7),不改既有區塊。

### 4.4 資料來源:每日統計(寫資料庫,K2)

為了季報(超過原始 log 90 天保留)與「報告內容固定」,**每天把前一天的統計寫進資料庫**,週 / 月 / 季報由每日統計組合:

```mermaid
flowchart LR
  CH[(ClickHouse<br/>pa_heat_1d · 威脅原始表<br/>ad_heat_1d · ad_events)] -->|每天 03:30 算前一天| D[(SQL Server<br/>netops.daily_metric<br/>netops.daily_top)]
  I[(netops.incident*)] --> R
  D -->|週 / 月 / 季組合| R[(netops.report<br/>草稿 / 已發布)]
  R --> P[報告頁 / 列印]
```

**資料表**:

```sql
netops.daily_metric (                  -- 每天每個指標一列
  day DATE NOT NULL, source VARCHAR(20) NOT NULL, metric VARCHAR(50) NOT NULL,  -- 例 pa / threat_total、ad / lockout
  value BIGINT NOT NULL,
  PRIMARY KEY (day, source, metric)
)
netops.daily_top (                     -- 每天的排行(前 50)
  day DATE NOT NULL, source VARCHAR(20) NOT NULL, dimension VARCHAR(30) NOT NULL, -- threat_name / src_country
  rank_no SMALLINT NOT NULL, name NVARCHAR(200) NOT NULL, value BIGINT NOT NULL, extra NVARCHAR(400),
  PRIMARY KEY (day, source, dimension, rank_no)
)
netops.daily_rollup_status (
  day DATE NOT NULL, source VARCHAR(20) NOT NULL,
  rollup_version INT NOT NULL, status VARCHAR(10) NOT NULL,   -- ok / failed
  error NVARCHAR(500), computed_at DATETIME2(3) NOT NULL,
  PRIMARY KEY (day, source)
)
```

- **指標**:PA 威脅總數、依嚴重度、阻擋 / 放行;AD 登入失敗、鎖定、特權異動、反覆鎖定帳號數。指標名稱放常數,新增指標不改表。
- **排行**:威脅名稱、來源國家各存前 50;報告的 Top 5 由每日前 50 合併,**是近似值**,報告頁註明。
- 同一天重算:同一交易內先刪該天該來源再寫入(冪等)。
- **上線時回補**:對原始表還在保留期內的天數(正式區約 89 天)回補(背景工作,一天一天算,可中斷續跑);更早的期間沒有資料,報告該區塊顯示「資料不足」,**不顯示 0**(AGENT §5)。
- **AD 保留期以彙總表實際資料為準**(驗收 B6):AD 每日彙總 `ad_heat_1d` 的保留期可能比 `ad_events` 短,所以計算某一天的 AD 統計前,先看 `ad_heat_1d` 最早有資料的日期;晚於該天(已被 TTL 刪除或尚未收到資料)就**記 `failed` 並寫明原因,不寫 0**。這只擋得住保留期邊界,擋不住中間的收集中斷(中斷日 ClickHouse 的彙總為空時仍會算成 0)。ClickHouse 時區若為 UTC,最早那一天會偏保守地記為 failed。
- **`nodata` 狀態**(P3):`daily_rollup_status.status` 除 `ok` / `failed` 外多一個 `nodata`:某天某來源超過該來源原始資料保留期,或早於該來源最早的資料(AD 看 `ad_heat_1d` 最早一天),就記 `nodata`(原因寫 `error` 欄,不寫 0)。`nodata` **不重試、不算 `lastError`**,報告仍視為缺漏、顯示「資料不足」。狀態 API 回 `failedCount`、`nodataCount`、`nodataDays`(API.md §16)。舊的 `failed` 紀錄要用 `force` 回補才會轉成 `nodata`。注意:AD 收集若全面中斷,所有日子都會記成 `nodata` 而不是 `failed`,不會觸發失敗重試,需另外靠監控告警發現(尚未實作)。
- **一般回補跳過已 `ok` 的日子**;要重算用 `force`,可用 `sources` 限定來源(API.md §16)。已記成 `ok` 的錯誤值不會自動更正,要用 `force` 重新回補,再重新產生報告。
- 某天失敗:每小時重試;到產生報告時仍缺,報告標示缺哪幾天,仍可產生。
- 測試區 ClickHouse 只保留 2–3 天:驗收用回補 + 手動指定期間產生報告即可。
- ClickHouse 查詢寫在 `infra/clickhouse` 的具名函式(唯讀帳號);寫 SQL Server 只經 `infra/db`。新增模組 `backend/src/modules/report/`。

### 4.5 產生與發布

```sql
netops.report (
  id BIGINT IDENTITY PRIMARY KEY,
  type VARCHAR(10) NOT NULL, period_key VARCHAR(10) NOT NULL,  -- weekly / 2026-W49
  status VARCHAR(10) NOT NULL,                                  -- draft / published
  summary NVARCHAR(2000),                                       -- R8
  content NVARCHAR(MAX) NOT NULL,                               -- R1–R7 的結果(JSON,應用層解析)
  missing_days NVARCHAR(400),
  generated_at DATETIME2(3) NOT NULL, published_at DATETIME2(3), published_by_emp NVARCHAR(20), published_by_name NVARCHAR(50),
  row_ver ROWVERSION,
  UNIQUE (type, period_key)
)
netops.report_history (                -- 撤回發布前的舊版,每份報告保留最近 5 版
  id BIGINT IDENTITY PRIMARY KEY, report_id BIGINT NOT NULL REFERENCES netops.report(id),
  summary NVARCHAR(2000), content NVARCHAR(MAX) NOT NULL, published_at DATETIME2(3), archived_at DATETIME2(3) NOT NULL
)
```

- **週期選擇**(P1):報告頁的週期是**下拉選單**,只列已結束的期間(週報 12 週、月報 12 月、季報 4 季,不含未結束的期間),週報與季報的選項帶日期範圍(例:`2026-W45（11-02 ~ 11-08）`),已有報告的選項加註「草稿 / 已發布」;產生 / 重新產生草稿的期間也用同樣的下拉選單,不再手打期間代碼。
- 排程自動產生為**草稿**;網管(`netops.report.write`)補 R8 後按「發布」。
- **只有 `netops.report.write` 看得到草稿**;其他人(含主管)只看已發布的。
- 草稿可以「重新產生」(例:補了缺的每日統計);已發布要重新產生先「撤回發布」,舊版進 `report_history`。
- 草稿超過 3 個工作天未發布,報告清單頁標示提醒(第一版不寄信)。

### 4.6 API

| 方法 | 路徑 | 權限 | 說明 |
| --- | --- | --- | --- |
| GET | `/v1/reports?type=weekly\|monthly\|quarterly` | `netops.report.read` | 清單;無 `netops.report.write` 時只回已發布 |
| GET | `/v1/reports/{type}/{periodKey}` | `netops.report.read` | 單份(`periodKey`:`2026-W49`、`2026-12`、`2026-Q4`) |
| POST | `/v1/reports/{type}/{periodKey}/regenerate` | `netops.report.write` | 重新產生草稿(讀每日統計,秒級完成;期間未結束不可產生) |
| PATCH | `/v1/reports/{type}/{periodKey}` | `netops.report.write` | 改 R8 摘要;帶 `version` |
| POST | `/v1/reports/{type}/{periodKey}/publish`、`/unpublish` | `netops.report.write` | 發布 / 撤回 |
| POST | `/v1/reports/{type}/{periodKey}/ai-draft` | `netops.report.write` + `netops.ai.use` | AI 依 R1–R7 數字擬 R8 草稿,只送統計數字;沿用 `LLM_URL` / `LLM_MODEL` |
| POST | `/v1/reports/rollups/backfill` | `netops.report.write` | 回補每日統計(工作模式,回 202 + 工作 ID;只有建立者可查,D6) |
| GET | `/v1/reports/rollups/status` | `netops.report.write` | 每日統計涵蓋範圍、缺的日期、最後錯誤 |

錯誤代碼:`NETOPS_REPORT_NOT_FOUND`(404)、`NETOPS_REPORT_PUBLISHED`(409,已發布不可重新產生)、`NETOPS_REPORT_VERSION_CONFLICT`(409)、`NETOPS_REPORT_PERIOD_INVALID`(400)、`NETOPS_DB_UNAVAILABLE`(424)。

### 4.7 來源擴充介面

```ts
interface ReportSource {
  code: string;                                              // 'pa' | 'ad' | ...
  rollupDay(day: string): Promise<{ metrics: Record<string, number>; tops: Record<string, { name: string; value: number; extra?: string }[]> }>;
  compose(cur: DailyData[], prev: DailyData[]): ReportSection[];  // 由多天統計組出區塊與差異
}
```

新來源只要實作這兩個函式並登記;舊日期沒有新來源的資料時,該區塊顯示「資料不足」。

### 4.8 前端

- 選單「管理報告」:上方切換 週 / 月 / 季 + 期間下拉(只列已結束的期間,選項帶日期範圍,見 §4.5);報告抬頭顯示**本期與對照前期的起迄日期**(例 `2026-W45（2026-11-02 ~ 2026-11-08）`;舊報告沒有日期時只顯示期間代碼);內容依 §4.3 排列;右上「列印 / 存 PDF」用瀏覽器列印(`@media print`,A4 橫式,隱藏選單與按鈕,強制淺色),**不在後端產生 PDF**。
- 有 `netops.report-page.manage` 的人另外看到:草稿標記、R8 編輯框、AI 擬稿、重新產生、發布 / 撤回、每日統計狀態與回補。
- **R7 精簡甘特圖可點擊**(驗收 B11):點事件條導到 `/ops/incidents?id=<單號>`(§3.10),在事件處理頁開該張單的抽屜;與事件處理頁的時間線共用同一個取單號函式。沒有 `netops.incident-page.read`(或 `netops.incident.read`)的使用者**不能點**,圖上也不顯示「點擊開啟事件單詳情」提示。
- **列印**(驗收 B10、N3):全域 `@media print`(`ui/styles/base.css`)設定 `@page { size: A4 landscape; margin: 10mm }`、隱藏側邊欄與頂端列、白底、去陰影與卡片圓角、`break-inside: avoid`;暗色主題列印時由 `ui/print.ts` 在 `beforeprint` 切成淺色並在 `afterprint` 還原,CSS 另以淺色 token 覆寫作為第二層保護;列印前後 `GEChart` 會重新量尺寸。規則是全域的,其他頁列印也會隱藏選單。
- 指標卡的升降顏色:威脅、失敗、未結案「上升」為警示色;結案率「上升」為正向色(不要一律紅漲綠跌)。
- 圖表用既有 ECharts 基底與主題 token。

## 5. 權限(登記在 `deploy/gateway-rbac.yaml`;代碼依 Gateway 命名規則)

```text
netops.app.access
└─ netops.group.ops                          事件與報告(新群組)
   ├─ netops.incident-page.read              事件處理(清單 / 時間線 / 日曆) → netops.incident.read
   │  └─ netops.incident-page.write (button) 標記 / 新增 / 處理 / 結案         → netops.incident.write
   └─ netops.report-page.read                管理報告                         → netops.report.read
      └─ netops.report-page.manage (button)  編輯摘要 / AI 擬稿 / 發布 / 重新產生 / 回補 → netops.report.write、netops.ai.use
```

| 角色 | 內容 |
| --- | --- |
| `netops-admin` | 全部 |
| `netops-viewer` | `netops.incident-page.read`、`netops.report-page.read`(只看,不能標記、不能寫處理紀錄、看不到報告草稿) |

- **主管不另開角色**(K3):需要看報告的主管由需求方指派 `netops-viewer`(會一併看到 PA / AD 各頁與事件單,唯讀)。
- 各 PA / AD 頁的「標記」按鈕不另外登記按鈕節點,一律看 `netops.incident-page.write`。

## 6. 工作項目(Gemini 實作,依序)

| # | 項目 | 內容 | 完成條件 |
| --- | --- | --- | --- |
| DB-0 | 建 schema 與帳號(**需求方執行**) | Gemini 寫授權腳本 `deploy/db/01-netops-schema.sql`(建 schema `netops`、LOGIN `netops_app` / `netops_migrate`、授權;`incident_entry` / `incident_evidence` 只給 SELECT / INSERT;密碼用變數,不寫進檔案);需求方在三個資料庫執行並把密碼放主機機密檔 | **Claude 審查紀錄**;需求方回報執行完成 |
| DB-1 | 資料庫存取層 | `infra/db/`、Drizzle schema(**對齊 `deploy/db/02-netops-tables.sql`**)、baseline migration(`netops.__netops_migrations`)、開發機執行 migration 的指令與說明(**不接 CI**,比照附件服務)、`test:int`、compose 讀 `NETOPS_DB_*` 與密碼檔 `netops_db_password`(主機 2、3 已由 `deploy/host2-set-netops-db-secrets.sh` 寫入) | 三個庫已有的表:baseline 只寫 migration 紀錄、不重建、不報錯;空的 `netops` schema(`test:int` 清空後):可從零建出和 `02-netops-tables.sql` 相同的表與 DENY;用 `drizzle-kit` 比對 schema 無差異;SQL 只含 `netops.` 且符合 2012 語法;**Claude 審查紀錄**(DB、部署) |
| IR-1 | 事件單後端 | `modules/incident/`、來源介面(PA、AD)、§3.8 API(含 timeline / calendar)、錯誤代碼、`docs/API.md` | 單元 + 整合測試:狀態轉換(含不合法)、版本衝突、證據白名單(AD 不存 `message`)、大小上限、`open-by-key`、取號並行、資料庫斷線回 424、無權限 403 |
| IR-2 | 事件處理頁 | 清單、單張頁、迷你時間線 | 測試區可建單、處理、結案、重開;時間軸不能改 |
| IR-3 | 時間線 / 日曆 | §3.9 甘特圖與日曆 | 週 / 月 / 季縮放、分組切換、未結案延伸、日曆缺資料標「無資料」;明暗主題 |
| IR-4 | 標記入口 | §3.2 各頁接 `MarkButton`;同來源未結案提示 | 每個入口都能開單 / 加到既有單;無權限不顯示按鈕 |
| IR-5 | 權限 | `gateway-rbac.yaml` §5 | **Claude 審查紀錄**;admin / viewer 兩種帳號驗證 |
| RP-1 | 每日統計 | `modules/report/` 每日排程、PA / AD `rollupDay`、回補工作、狀態 API | 回補可中斷續跑、重算冪等;缺日標示;數字和既有儀表板同期間一致(差異寫進測試報告) |
| RP-2 | 報告組合 | 週 / 月 / 季組合、與上一期差異、R7、草稿 / 發布 / 撤回 / 歷史、AI 擬稿 | 單元測試:跨年週(`2026-W53` / `2027-W01`)、閏年、季邊界、資料不足顯示;已發布不可重新產生;viewer 看不到草稿 |
| RP-3 | 報告頁 | §4.8 畫面、列印樣式 | 三種報告在測試區可看、可列印成 A4 橫式 1–2 頁 |
| RP-4 | 正式區 | 依 `docs/PROD-RELEASE-*` 慣例寫上架步驟(含正式區 migration:開發機以 `netops_prod_migrate` 執行;回補 89 天) | 需求方驗收後由 Maintainer 合併 `main` |

- 順序:DB-0 → DB-1 → IR-1 → IR-2 → IR-3 / IR-4;RP-1 在 DB-1 之後可和 IR-2 平行;RP-2 需要 IR-1 的 `/incidents/stats`;IR-3 日曆的威脅量需要 RP-1(RP-1 還沒好時日曆先不上底色)。
- 一個項目一個 MR,分支 `feature/ir-1-incident-api` 這類命名,從最新 `origin/develop` 開;不推 `develop` / `main`。
- 每個項目同步更新:`docs/API.md`、`docs/PROJECT-MAP.md`、`docs/HANDOFF.md`、`docs/IMPL-PLAN.md` 狀態列、`docs/DevelopmentProcess/` 修正紀錄;DB-1 新增 `docs/DATABASE.md`(本專案資料表的唯一維護來源,本企劃 §3.6、§4.4、§4.5 之後以它為準)。
- 每個項目寫測試報告 `docs/test-reports/YYYY-MM-DD-<主題>.md`(AGENT 規定格式)。
- 跨 repo:Gateway `docs/DATABASE.md` 加註 schema `netops`(另開 Gateway 的 MR)。

## 7. 測試與驗收重點

- 標記 → 處理 → 結案 → 重開的完整流程,時間軸內容與操作者正確;用 `netops_app` 帳號直接 UPDATE `incident_entry` 會被資料庫拒絕。
- 兩人同時編輯同一張單:後送出的人收到版本衝突並可重新載入。
- 原始 log 過了保留期後,事件單證據仍可看(快照),「回原頁查詢」正確灰掉。
- 甘特圖:發生期間 / 處理期間兩段正確、未結案延伸到今天、500 張上限提示。
- 報告數字和同期間儀表板一致(Top N 近似的部分除外並註明);缺資料顯示「資料不足 / 缺 N 天」,不顯示 0。
- 資料庫停掉時:事件單 / 報告頁顯示明確錯誤,PA / AD 其他頁正常,BFF 斷路器沒有被觸發。
- 列印:A4 橫式、淺色(亮色與暗色主題都要看)、無選單、圖表不被切半。
- 缺資料依來源:只有 PA 缺、只有 AD 缺、兩者都缺、部分指標缺值,各自只讓對應來源的區塊顯示「資料不足」;AD 彙總超過保留期記 failed、不寫 0。
- R7 點事件條開對應事件單抽屜;`/ops/incidents?id=` 合法 / 不合法 / 不存在;無事件頁權限不能點。

## 8. 不在第一版

- 事件單附件(截圖、檔案):第二版接附件服務 `giga-file-service`。
- 報告自動寄信:第二版,沿用公司 SMTP、逐人寄(不寄群組信箱)。
- V-c 偵測告警自動開單:等 V-c 實作時接 `IncidentSource`。
- 事件單 SLA / 逾期提醒、與工單系統串接。

## 9. 已決定事項(原待決 Q1–Q12,需求方 2026-12-04「照建議」,Q1、Q9 依 K2、K3 修改)

| # | 問題 | 決定 |
| --- | --- | --- |
| Q1 | 事件單存哪裡 | **SQL Server `giganexus_gw` 的 schema `netops`**(K2,§3.6) |
| Q2 | 標記時存證據快照 | 存,最多 200 筆、只存判斷欄位、AD 不存訊息全文 |
| Q3 | V-c 告警與事件單 | 告警直接開單或掛到既有單,不另做告警結案流程 |
| Q4 | `netops-viewer` 能否標記 | 不行,只給 `netops-admin`;viewer 唯讀 |
| Q5 | 類別與原因分類 | 先用 §3.3 草案,上線一個月後依實際使用調整 |
| Q6 | 選單位置 | 新群組「事件與報告」 |
| Q7 | 報告列出帳號 / 姓名 | 不列,只列數量 |
| Q8 | R8 AI 擬稿 | 要,只送統計數字,網管修改後發布 |
| Q9 | 主管角色 | **不另開角色**,主管指派 `netops-viewer`(K3) |
| Q10 | 報告寄信 | 第一版不寄,第二版 |
| Q11 | 事件單附件 | 第一版不做,第二版接 `giga-file-service` |
| Q12 | 週的起始 | 週一 |
