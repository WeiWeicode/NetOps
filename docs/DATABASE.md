# NetOps — 資料庫設計(SQL Server 2012,schema `netops`)

> 本文件為 NetOps 關聯式資料表的**唯一維護來源**(ARCHITECTURE **D51**,修改 D20);`docs/INCIDENT-REPORT-PLAN.md` §3.6、§4.4、§4.5 之後以本文件為準。
> **資料表數量**:NetOps 業務資料表共 **20 張**(事件單 5 張、每日統計 3 張、管理報告 2 張、VPN 連線紀錄 2 張、AD 網域目錄快照 5 張、Windows 更新 KB 目錄 3 張;不含 Drizzle 系統紀錄表 `netops.__netops_migrations`)。
> 初始建表:`deploy/db/01-netops-schema.sql`(DB-0,schema 與帳號)、`deploy/db/02-netops-tables.sql`(需求方 2026-12-04 手動於三個庫建立初始 10 張表與 DENY)。
> Drizzle migrations:`20261204023759_init`(baseline 10 張表)、`20261209011235_vp2-vpn-session`(VP-2 2 張表)、`20261210071320_ao2a-ad-directory`(AO-2a 5 張表與 `ad_object_change` DENY)、`20261214025856_kb1-winupdate-catalog`(KB-1a 3 張表與 `kb_status_history` DENY);紀錄表 `netops.__netops_migrations`。

---

## 0. 資料庫與限制

| 項目 | 內容 |
| --- | --- |
| 主機 | `10.10.130.220`(公司 Microsoft SQL Server **2012 RTM** `11.00.2100`,Standard 版,與 Gateway 同一台) |
| 資料庫 | **沿用 Gateway 既有資料庫**(量小,不另建資料庫,比照附件服務 `file_svc`):正式 `giganexus_gw`、開發 + 測試 `giganexus_gw_test`、整合測試專用 `giganexus_gw_poc_test` |
| Schema | **`netops`**;由 DBA 透過 DB-0 建立,本服務只讀寫 `netops.*`,**不讀寫 `gw.*` 或 `file_svc.*`**,亦不跨 schema 建 FK |
| 帳號(強制隔離) | 測試 / 整合測試庫:`netops_app` / `netops_migrate`;正式庫:`netops_prod_app` / `netops_prod_migrate`(跨庫 SID 檢查禁止共用)。App 帳號經 `netops_app_role` 擁有 `netops` 的 `SELECT / INSERT / UPDATE / DELETE`,對 `incident_entry` / `incident_evidence` / `ad_object_change` / `kb_status_history` 設 `DENY UPDATE, DELETE`,對 `vpn_session` 設 `DENY UPDATE`。Migrate 帳號僅具 `CREATE TABLE` + `CONTROL ON SCHEMA::[netops]`(不進 `db_ddladmin`),**不放任何主機** |
| 連線加密 | 內網**不加密**(`encrypt: false`,SQL Server 2012 RTM 不支援 TLS 1.2;比照 Gateway `DATABASE.md` §0) |
| 連線逾時與降級 | 連線逾時上限 **5 秒**(預設 `5000ms`);資料庫連不上時事件單與報告 API 回 **HTTP 424 `NETOPS_DB_UNAVAILABLE`**(不回 5xx,不觸發 BFF 斷路器),PA / AD 其他頁面不受影響 |
| 語法限制 | 僅使用 SQL Server 2012 RTM 支援語法(不可用 JSON 函式、`CREATE OR ALTER`、`DROP … IF EXISTS`、`STRING_AGG`、`TRIM`、`CONCAT_WS` 等),見 Gateway `docs/DATABASE.md` §0 |
| 時間與命名 | `DATETIME2(3)` 存 UTC,畫面轉台灣時間;資料表與欄位一律 `snake_case`;樂觀鎖用 `ROWVERSION`(對外轉 16 位 hex 字串) |
| 備份 | 跟著 `giganexus_gw` / `giganexus_gw_test` 每日備份 |
| 範圍 | 存事件單、證據快照、處理紀錄、每日統計、管理報告、VPN 連線紀錄與 AD 網域目錄快照;PA / AD 原始 log 仍存 ClickHouse(D27、D49) |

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

## 4. VPN 連線紀錄資料表(VP-2)

### 4.1 `netops.vpn_session` — VPN 連線紀錄(禁止 UPDATE)
- 主鍵:`id BIGINT IDENTITY(1,1)` (`vpn_session_pkey`)
- 欄位:`login_day DATE`、`account NVARCHAR(256)`、`account_raw NVARCHAR(256)`、`machine NVARCHAR(256)`、`login_at DATETIME2(3)`、`logout_at DATETIME2(3)`、`duration_sec INT`、`end_reason VARCHAR(10)`、`public_ip VARCHAR(45)`、`private_ip VARCHAR(45)`、`region NVARCHAR(64)`、`client_ver NVARCHAR(64)`、`os NVARCHAR(64)`、`computed_at DATETIME2(3)`
- 索引:`ix_vpn_session_day (login_day)`、`ix_vpn_session_account (account, login_at)`、`ix_vpn_session_login (login_at)`
- 權限:`netops_app_role` 被設 `DENY UPDATE`(只整天刪除再寫入與保留年限清理)。

### 4.2 `netops.vpn_session_day` — VPN 日結狀態
- 主鍵:`day DATE` (`pk_vpn_session_day`)
- 欄位:`status VARCHAR(10)` (`final` / `partial` / `failed` / `nodata`)、`session_count INT`、`open_count INT`、`pair_version SMALLINT`、`error NVARCHAR(500)`、`computed_at DATETIME2(3)`

---

## 5. AD 網域目錄快照資料表(AO-2a;`docs/AD-OBJECT-VPN-PLAN.md` §5.2、§5.3、§11 Q16)

> 只存 §4.3 白名單屬性,不存密碼雜湊、憑證或照片;所有索引鍵 ≤ 900 bytes(SQL Server 2012 上限)。

### 5.1 `netops.ad_object` — AD 網域物件目前狀態
- 主鍵:`object_guid VARCHAR(36)` (`pk_ad_object`,小寫 UUID)
- 欄位:`domain VARCHAR(253)`、`object_class VARCHAR(24)` (`user` / `group` / `computer` / `organizationalUnit`)、`dn NVARCHAR(2048)`、`ou_path NVARCHAR(1000)`、`name NVARCHAR(256)`、`sam NVARCHAR(256)`(大寫,供與 `vpn_session.account` 關聯)、`upn NVARCHAR(256)`、`display_name NVARCHAR(256)`、`department NVARCHAR(256)`、`title NVARCHAR(256)`、`mail NVARCHAR(256)`、`description NVARCHAR(1024)`、`flags SMALLINT DEFAULT 0`(位元:`1`=disabled、`2`=passwordNeverExpires、`4`=passwordNotRequired)、`lockout_at DATETIME2(3)`、`lockout_known BIT`(user 專用:`1`=payload 送出時間或 `null` 未鎖定、`0`=欄位省略不明,不當未鎖定;Q16)、`account_expires_at DATETIME2(3)`、`last_logon_at DATETIME2(3)`、`pwd_last_set_at DATETIME2(3)`、`group_scope VARCHAR(20)`、`group_security BIT`、`managed_by NVARCHAR(2048)`、`dns_host_name NVARCHAR(256)`、`os NVARCHAR(256)`、`os_version NVARCHAR(128)`、`has_gp_link BIT`、`usn_changed BIGINT`、`created_at DATETIME2(3)`、`changed_at DATETIME2(3)`、`deleted_at DATETIME2(3)`(完整快照未出現時軟刪除)、`synced_at DATETIME2(3)`
- 索引:`ix_ad_object_domain_class (domain, object_class)`、`ix_ad_object_domain_sam (domain, sam)`、`ix_ad_object_sam (sam)`

### 5.2 `netops.ad_group_member` — AD 群組目前直接成員
- 複合主鍵:`(group_guid, member_guid)` (`pk_ad_group_member`)
- 外鍵:`group_guid → netops.ad_object(object_guid)` (`fk_ad_group_member_group`)、`member_guid → netops.ad_object(object_guid)` (`fk_ad_group_member_member`)
- 欄位:`synced_at DATETIME2(3)`
- 索引:`ix_ad_group_member_member (member_guid)`(反查成員所屬群組;巢狀群組保留原樣,查詢時以遞迴 CTE 展開,深度上限 10)
- 範圍限制:**第一版不含跨網域(ForeignSecurityPrincipal,FSP)與 `contact` 成員**(`ad_object` 僅同步本網域 `user` / `group` / `computer` / `organizationalUnit`;`applySyncBatch` 寫入成員前會確認 `member_guid` 存在於 `ad_object`,不存在時略過並累計於 `skippedMembers`)。

### 5.3 `netops.ad_object_change` — AD 物件異動歷史(**只 INSERT,禁止 UPDATE / DELETE**)
- 主鍵:`id BIGINT IDENTITY(1,1)` (`pk_ad_object_change`)
- 欄位:`occurred_at DATETIME2(3)`、`domain VARCHAR(253)`、`object_guid VARCHAR(36)`、`object_class VARCHAR(24)`、`change_type VARCHAR(20)` (`create` / `update` / `delete` / `member_add` / `member_remove`)、`related_guid VARCHAR(36)`(群組成員異動時記成員 `object_guid`)、`changes NVARCHAR(MAX)`(JSON:白名單欄位舊值 → 新值,應用層驗證與解析)、`source VARCHAR(30)` (`snapshot` / `event:4728` 等)、`run_id VARCHAR(80)`
- 索引:`ix_ad_object_change_obj_at (object_guid, occurred_at)`、`ix_ad_object_change_related_at (related_guid, occurred_at)`、`ix_ad_object_change_domain_at (domain, occurred_at)`
- 權限與保留期限:`netops_app_role` 被設 `DENY UPDATE, DELETE`(比照 IR 稽核表)。本表規劃**保留 3 年**(企劃 §5.2);因 app 帳號無刪除權限,第一版不自動清理,日後逾期資料清理須由 DBA 或 `netops_migrate`(正式區 `netops_prod_migrate`)帳號手動或透過排程執行。

### 5.4 `netops.ad_vpn_group` — VPN 群組對應與網管備註
- 主鍵:`group_guid VARCHAR(36)` (`pk_ad_vpn_group`)
- 外鍵:`group_guid → netops.ad_object(object_guid)` (`fk_ad_vpn_group_object`)
- 欄位:`kind VARCHAR(16)` (`base` / `access`)、`pa_rules NVARCHAR(MAX)`(JSON 陣列:對應 PA 安全規則名稱,系統自動算)、`desc_matches_policy BIT`、`note NVARCHAR(1000)`、`is_manual_kind BIT DEFAULT 0`、`updated_at DATETIME2(3)`、`updated_by_emp NVARCHAR(20)`、`updated_by_name NVARCHAR(50)`、`row_ver ROWVERSION`

### 5.5 `netops.ad_sync_run` — AD 目錄同步執行紀錄
- 主鍵:`run_id VARCHAR(80)` (`pk_ad_sync_run`,Agent `sync.runId` 兼冪等鍵)
- 欄位:`domain VARCHAR(253)`、`computer NVARCHAR(64)`、`dc_dns_host_name NVARCHAR(256)`、`invocation_id VARCHAR(64)`、`kind VARCHAR(16)` (`full` / `incremental`)、`snapshot_id VARCHAR(80)`、`usn_from BIGINT`、`highest_committed_usn BIGINT`、`segment_count INT`、`total_objects INT`、`upserted_count INT DEFAULT 0`、`deleted_count INT DEFAULT 0`、`change_count INT DEFAULT 0`、`started_at DATETIME2(3)`、`finished_at DATETIME2(3)`、`status VARCHAR(20)` (`ok` / `warning` / `discarded` / `failed`)、`message NVARCHAR(500)`
- 索引:`ix_ad_sync_run_domain_started (domain, started_at)`

---

## 6. Windows 更新 KB 目錄資料表(KB-1a;`docs/WINUPDATE-KB-PLAN.md` §5)

> 2026-12-11 需求方決定:WSUS 與派送維持暫停,本次僅建立 KB 主檔、公司狀態與異動歷程 3 張表(不建 `kb_endpoint_state`、`kb_rollout*`、`ad_agent_job`)。所有索引鍵 ≤ 900 bytes,JSON 欄位一律於應用層解析。

### 6.1 `netops.kb_item` — KB 主檔
- 主鍵:`kb VARCHAR(16)` (`pk_kb_item`,大寫 `KB\d{6,8}`)
- 欄位:`title NVARCHAR(300)`、`category VARCHAR(32)` (`os-quality` / `os-feature` / `security` / `dotnet` / `office` / `defender` / `other`)、`is_lcu BIT DEFAULT 0`(Windows 累積更新,供 Q11 自動進觀察中)、`published_at DATE`、`products NVARCHAR(MAX)`(JSON 陣列:適用微軟產品清單)、`supersedes NVARCHAR(1000)`(JSON 陣列:取代的舊 KB,有資料才填)、`superseded_by NVARCHAR(1000)`(JSON 陣列:被取代的新 KB,有資料才填)、`cve_count INT DEFAULT 0`、`cves NVARCHAR(MAX)`(JSON 陣列:CVE 摘要)、`max_severity VARCHAR(16)` (`critical` / `important` / `moderate` / `low`)、`info_url NVARCHAR(500)`(經 `safeMsUrl` 驗證之微軟說明連結)、`source VARCHAR(24)` (`msrc` / `smartit` / `msrc+smartit`)、`release_id VARCHAR(20)`(MSRC 月份 ID,例 `2026-Dec`)、`updated_at DATETIME2(3)`
- 索引:`ix_kb_item_published (published_at, kb)`、`ix_kb_item_category_severity (category, max_severity)`

### 6.2 `netops.kb_status` — KB 公司狀態
- 主鍵:`kb VARCHAR(16)` (`pk_kb_status`)
- 外鍵:`kb → netops.kb_item(kb)` (`fk_kb_status_item`)
- 欄位:`status VARCHAR(24)` (`new` / `observing` / `approved` / `paused` / `recalled` / `not-applicable` / `superseded`)、`reason NVARCHAR(500)`(`paused` 時必填)、`until DATE`(有效到,選填)、`incident_id VARCHAR(20)`(關聯事件單單號,選填)、`updated_at DATETIME2(3)`、`updated_by_emp NVARCHAR(20)`(系統自動寫 `system`)、`updated_by_name NVARCHAR(50)`(系統自動寫 `系統自動`)、`row_ver ROWVERSION`(樂觀鎖)
- 索引:`ix_kb_status_status (status, updated_at)`

### 6.3 `netops.kb_status_history` — KB 狀態異動歷程(**只 INSERT,禁止 UPDATE / DELETE**)
- 主鍵:`id BIGINT IDENTITY(1,1)` (`pk_kb_status_history`)
- 外鍵:`kb → netops.kb_item(kb)` (`fk_kb_status_history_item`)
- 欄位:`kb VARCHAR(16)`、`from_status VARCHAR(24)`(初始自動建立時為 NULL)、`to_status VARCHAR(24)`、`reason NVARCHAR(500)`、`until DATE`、`incident_id VARCHAR(20)`、`by_emp NVARCHAR(20)`、`by_name NVARCHAR(50)`、`at DATETIME2(3)`、`meta NVARCHAR(MAX)`(JSON 選填補充)
- 索引:`ix_kb_status_history_kb_at (kb, at)`
- 權限:`netops_app_role` 被設 `DENY UPDATE, DELETE`(比照 `ad_object_change` / IR 稽核表)。

---

## 7. 系統管理表

- `netops.__netops_migrations`:Drizzle migrator 自動建立與維護的 migration 執行紀錄表。
