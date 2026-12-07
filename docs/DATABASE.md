# NetOps — 資料庫設計(SQL Server 2012,schema `netops`)

> 本文件為 NetOps 關聯式資料表的**唯一維護來源**(ARCHITECTURE **D51**,修改 D20);`docs/INCIDENT-REPORT-PLAN.md` §3.6、§4.4、§4.5 之後以本文件為準。
> **資料表數量**:NetOps 業務資料表共 **10 張**(事件單 5 張、每日統計 3 張、管理報告 2 張;不含 Drizzle 系統紀錄表 `netops.__netops_migrations`。MR !223 曾筆誤寫為 11 張,以 10 張為準)。
> 初始建表:`deploy/db/01-netops-schema.sql`(DB-0,schema 與帳號)、`deploy/db/02-netops-tables.sql`(需求方 2026-12-04 手動於三個庫建立 10 張表與 DENY)。
> Drizzle baseline migration:`backend/db/migrations/20261204023759_init/migration.sql`(紀錄表 `netops.__netops_migrations`)。

---

## 0. 資料庫與限制

| 項目 | 內容 |
| --- | --- |
| 主機 | `10.10.130.220`(公司 Microsoft SQL Server **2012 RTM** `11.00.2100`,Standard 版,與 Gateway 同一台) |
| 資料庫 | **沿用 Gateway 既有資料庫**(量小,不另建資料庫,比照附件服務 `file_svc`):正式 `giganexus_gw`、開發 + 測試 `giganexus_gw_test`、整合測試專用 `giganexus_gw_poc_test` |
| Schema | **`netops`**;由 DBA 透過 DB-0 建立,本服務只讀寫 `netops.*`,**不讀寫 `gw.*` 或 `file_svc.*`**,亦不跨 schema 建 FK |
| 帳號(強制隔離) | 測試 / 整合測試庫:`netops_app` / `netops_migrate`;正式庫:`netops_prod_app` / `netops_prod_migrate`(跨庫 SID 檢查禁止共用)。App 帳號經 `netops_app_role` 擁有 `netops` 的 `SELECT / INSERT / UPDATE / DELETE`,對 `incident_entry` / `incident_evidence` 設 `DENY UPDATE, DELETE`。Migrate 帳號僅具 `CREATE TABLE` + `CONTROL ON SCHEMA::[netops]`(不進 `db_ddladmin`),**不放任何主機** |
| 連線加密 | 內網**不加密**(`encrypt: false`,SQL Server 2012 RTM 不支援 TLS 1.2;比照 Gateway `DATABASE.md` §0) |
| 連線逾時與降級 | 連線逾時上限 **5 秒**(預設 `5000ms`);資料庫連不上時事件單與報告 API 回 **HTTP 424 `NETOPS_DB_UNAVAILABLE`**(不回 5xx,不觸發 BFF 斷路器),PA / AD 其他頁面不受影響 |
| 語法限制 | 僅使用 SQL Server 2012 RTM 支援語法(不可用 JSON 函式、`CREATE OR ALTER`、`DROP … IF EXISTS`、`STRING_AGG`、`TRIM`、`CONCAT_WS` 等),見 Gateway `docs/DATABASE.md` §0 |
| 時間與命名 | `DATETIME2(3)` 存 UTC,畫面轉台灣時間;資料表與欄位一律 `snake_case`;樂觀鎖用 `ROWVERSION`(對外轉 16 位 hex 字串) |
| 備份 | 跟著 `giganexus_gw` / `giganexus_gw_test` 每日備份 |
| 範圍 | 僅存事件單、證據快照、處理紀錄、每日統計與管理報告;PA / AD 原始 log 仍存 ClickHouse(D27、D49) |

### 0.1 存取方式

| 項目 | 做法 |
| --- | --- |
| ORM / Migration | **Drizzle ORM `1.0.0-rc.4`** + **`drizzle-kit` `1.0.0-rc.4`** + **`mssql` `11.0.2`**(版本鎖定與 Gateway / 附件服務相同,已於 SQL Server 2012 驗證) |
| 程式碼邊界 | 所有 SQL Server 存取一律經 `backend/src/infra/db/` 的具名函式(`schema.ts`、`client.ts`、`sql2012-guard.ts`);**`modules/` 不直接寫 SQL** |
| 機密設定 | `NETOPS_DB_HOST`、`NETOPS_DB_PORT`、`NETOPS_DB_NAME`、`NETOPS_DB_USER`、`NETOPS_DB_PASSWORD_FILE`(正式區只接受 `*_FILE`,主機 2 / 3 由 `deploy/host2-set-netops-db-secrets.sh` 寫入 `/srv/giganexus/netops-secrets/netops_db_password`) |

### 0.2 與 Gateway 共用資料庫的規則

1. **Migration 紀錄分開**:使用 `netops.__netops_migrations`,**不使用 `drizzle` schema**(Gateway 的 `reset-test-db` 會清空 `gw` 與 `drizzle`)。
2. **Migration 只動 `netops.`**:`backend/scripts/check-sql2012.ts`(`npm run db:check-2012`,已接進 CI `check:backend`)靜態檢查所有 `backend/db/migrations/**/*.sql`,禁止任何 SQL 2012 不支援語法、`CREATE SCHEMA` 或觸碰 `gw` / `file_svc` / `dbo` / `drizzle`。
3. **Migration 不接 CI**:比照附件服務,migration **只在開發機手動執行**(`npm run db:migrate`),主機 2、主機 3 與 CI Runner 皆不存放 `netops_migrate` / `netops_prod_migrate` 密碼。
4. **整合測試隔離**:`npm run test:db-int` 只允許指向 `giganexus_gw_poc_test`(`NETOPS_TEST_DB_NAME`),嚴禁指向 `giganexus_gw_test` 或 `giganexus_gw`,且只清空 `netops` schema 的資料表。
5. **Gateway 登記**:於 `giga-api-gateway-bff/docs/DATABASE.md` 開頭加註 schema `netops` 屬 NetOps(另開 Gateway MR)。

### 0.3 開發機手動執行 Migration 與整合測試

#### Baseline 說明
三個資料庫(`giganexus_gw_test`、`giganexus_gw_poc_test`、`giganexus_gw`)已於 DB-0 由需求方手動執行 `deploy/db/02-netops-tables.sql` 建立 10 張表與 DENY。初始 migration `20261204023759_init` 設計為**冪等 baseline**:
- 在已有資料表的庫執行:跳過建表、確認 `netops_app_role` 存在並重申兩張稽核表的 `DENY UPDATE, DELETE`,於 `netops.__netops_migrations` 寫入 baseline 紀錄,不重建、不報錯。
- 在空的 `netops` schema 執行(如 `test:db-int` 清空後):從零建立與 `02-netops-tables.sql` 完全相同的 10 張表、FK、索引與 DENY。

#### 開發機執行指令(不入版控,密碼放本機 `backend/.env` 或暫時環境變數)

```bash
# 1. 產生新 migration(改動 backend/src/infra/db/schema.ts 後;離線執行,不連 DB)
cd backend
npm run db:generate -- --name=<變更說明>
npm run db:check-2012

# 2. 套用 migration(測試庫:讀 backend/.env 的 NETOPS_DB_* 與 NETOPS_MIGRATE_*)
npm run db:migrate

# 3. 正式庫套用 migration(僅於需求方開發機以暫時環境變數指定 giganexus_gw 與 netops_prod_migrate)
#    PowerShell 範例:設定 NETOPS_DB_HOST=10.10.130.220、NETOPS_DB_NAME=giganexus_gw、
#    NETOPS_MIGRATE_USER=netops_prod_migrate、NETOPS_MIGRATE_PASSWORD(隱藏輸入後清除)再執行 npm run db:migrate

# 4. 執行 SQL Server 2012 整合測試(只清空 giganexus_gw_poc_test 的 netops schema)
#    需設定 NETOPS_TEST_DB_NAME=giganexus_gw_poc_test 與 NETOPS_DB_USER/PASSWORD、NETOPS_MIGRATE_USER/PASSWORD
npm run test:db-int
```

---

## 1. 事件單資料表(IR)

### 1.1 `netops.incident` — 事件單主表
- 主鍵:`id BIGINT IDENTITY(1,1)` (`pk_incident`)
- 唯一鍵:`code VARCHAR(20)` (`uq_incident_code`,例 `INC-2026-0001`)
- 欄位:`title NVARCHAR(100)`、`severity VARCHAR(10)`、`category VARCHAR(30)`、`status VARCHAR(20)`、`sources VARCHAR(100)`、`occurred_from / occurred_to DATETIME2(3)`、`assignee_emp NVARCHAR(20)`、`assignee_name NVARCHAR(50)`、`opened_at DATETIME2(3)`、`opened_by_emp NVARCHAR(20)`、`opened_by_name NVARCHAR(50)`、`resolved_at DATETIME2(3)`、`resolution NVARCHAR(2000)`、`root_cause VARCHAR(30)`、`updated_at DATETIME2(3)`、`updated_by_emp NVARCHAR(20)`、`row_ver ROWVERSION`
- 索引:`ix_incident_status_opened (status, opened_at)`、`ix_incident_opened (opened_at)`、`ix_incident_occurred (occurred_from, occurred_to)`

### 1.2 `netops.incident_key` — 關鍵對象索引表
- 複合主鍵:`(incident_id, key_type, key_value)` (`pk_incident_key`)
- 外鍵:`incident_id → netops.incident(id)` (`fk_incident_key_incident`)
- 欄位:`key_type VARCHAR(20)` (`ip` / `account` / `threat` / `host`)、`key_value NVARCHAR(200)`
- 索引:`ix_incident_key_value (key_type, key_value)`(查找同來源未結案事件單)

### 1.3 `netops.incident_evidence` — 證據快照表(**只 INSERT,禁止 UPDATE / DELETE**)
- 主鍵:`id BIGINT IDENTITY(1,1)` (`pk_incident_evidence`)
- 外鍵:`incident_id → netops.incident(id)` (`fk_incident_evidence_incident`)
- 欄位:`source VARCHAR(20)`、`kind VARCHAR(20)`、`event_from / event_to DATETIME2(3)`、`summary NVARCHAR(500)`、`data NVARCHAR(MAX)`(JSON 快照,應用層驗證與解析,AD 不存 `message` 全文)、`link NVARCHAR(1000)`、`captured_at DATETIME2(3)`、`captured_by_emp NVARCHAR(20)`、`captured_by_name NVARCHAR(50)`
- 索引:`ix_incident_evidence_incident (incident_id)`
- 權限:`netops_app_role` 被設 `DENY UPDATE, DELETE`。

### 1.4 `netops.incident_entry` — 處理時間軸表(**只 INSERT,禁止 UPDATE / DELETE**)
- 主鍵:`id BIGINT IDENTITY(1,1)` (`pk_incident_entry`)
- 外鍵:`incident_id → netops.incident(id)` (`fk_incident_entry_incident`)
- 欄位:`at DATETIME2(3)`、`by_emp NVARCHAR(20)`、`by_name NVARCHAR(50)`、`type VARCHAR(20)` (`note` / `action` / `status` / `assign` / `evidence` / `reopen`)、`text NVARCHAR(2000)`、`meta NVARCHAR(MAX)`
- 索引:`ix_incident_entry_incident_at (incident_id, at)`
- 權限:`netops_app_role` 被設 `DENY UPDATE, DELETE`。

### 1.5 `netops.incident_seq` — 年度取號表
- 主鍵:`year SMALLINT` (`pk_incident_seq`)
- 欄位:`last_no INT NOT NULL`(交易內以 `UPDLOCK + HOLDLOCK` 遞增取號)

---

## 2. 每日統計資料表(RP)

### 2.1 `netops.daily_metric` — 每日指標
- 複合主鍵:`(day, source, metric)` (`pk_daily_metric`)
- 欄位:`day DATE`、`source VARCHAR(20)`、`metric VARCHAR(50)`、`value BIGINT`

### 2.2 `netops.daily_top` — 每日排行(前 50)
- 複合主鍵:`(day, source, dimension, rank_no)` (`pk_daily_top`)
- 欄位:`day DATE`、`source VARCHAR(20)`、`dimension VARCHAR(30)`、`rank_no SMALLINT`、`name NVARCHAR(200)`、`value BIGINT`、`extra NVARCHAR(400)`

### 2.3 `netops.daily_rollup_status` — 每日統計執行狀態
- 複合主鍵:`(day, source)` (`pk_daily_rollup_status`)
- 欄位:`day DATE`、`source VARCHAR(20)`、`rollup_version INT`、`status VARCHAR(10)` (`ok` / `failed`)、`error NVARCHAR(500)`、`computed_at DATETIME2(3)`

---

## 3. 管理報告資料表(RP)

### 3.1 `netops.report` — 週 / 月 / 季報告
- 主鍵:`id BIGINT IDENTITY(1,1)` (`pk_report`)
- 唯一鍵:`(type, period_key)` (`uq_report_type_period`)
- 欄位:`type VARCHAR(10)` (`weekly` / `monthly` / `quarterly`)、`period_key VARCHAR(10)` (`2026-W49` / `2026-12` / `2026-Q4`)、`status VARCHAR(10)` (`draft` / `published`)、`summary NVARCHAR(2000)`、`content NVARCHAR(MAX)`、`missing_days NVARCHAR(400)`、`generated_at DATETIME2(3)`、`published_at DATETIME2(3)`、`published_by_emp NVARCHAR(20)`、`published_by_name NVARCHAR(50)`、`row_ver ROWVERSION`

### 3.2 `netops.report_history` — 撤回發布歷史版本(每份保留最近 5 版)
- 主鍵:`id BIGINT IDENTITY(1,1)` (`pk_report_history`)
- 外鍵:`report_id → netops.report(id)` (`fk_report_history_report`)
- 欄位:`summary NVARCHAR(2000)`、`content NVARCHAR(MAX)`、`published_at DATETIME2(3)`、`archived_at DATETIME2(3)`
- 索引:`ix_report_history_report (report_id)`

---

## 4. 系統管理表

- `netops.__netops_migrations`:Drizzle migrator 自動建立與維護的 migration 執行紀錄表。
