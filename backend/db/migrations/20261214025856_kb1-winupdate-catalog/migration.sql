-- KB-1a Windows 更新 KB 目錄、公司狀態與異動歷程(2026-12-14;docs/WINUPDATE-KB-PLAN.md §5;docs/DATABASE.md §6)
-- 由 npm run db:generate 產生(schema.ts)並人工檢查、補 NOT NULL / 冪等保護與稽核 DENY;只寫不套:
-- 需求方在開發機以 netops_migrate / netops_prod_migrate 執行 npm run db:migrate(docs/DATABASE.md §0.3)。
-- 2026-12-11 需求方決定:WSUS 與派送暫停,本次不建 kb_endpoint_state、kb_rollout*、ad_agent_job。
-- 1. kb_item:KB 主檔(MSRC + SmartIT 出現過的 KB)。
-- 2. kb_status:KB 公司狀態(每支 KB 一筆,以 row_ver 樂觀鎖防覆蓋)。
-- 3. kb_status_history:狀態異動歷程(只 INSERT,netops_app_role 設 DENY UPDATE, DELETE,比照 ad_object_change)。
-- 可重複執行(IF OBJECT_ID / sys.foreign_keys / sys.indexes 保護,同 baseline;test:db-int 會清掉 __netops_migrations 後重跑)。
-- 只用 SQL Server 2012 RTM 語法、所有索引鍵 ≤ 900 bytes、只操作 netops schema(npm run db:check-2012)。
IF OBJECT_ID(N'[netops].[kb_item]', N'U') IS NULL
CREATE TABLE [netops].[kb_item] (
	[kb] varchar(16) NOT NULL,
	[title] nvarchar(300) NOT NULL,
	[category] varchar(32) NOT NULL,
	[is_lcu] bit NOT NULL CONSTRAINT [kb_item_is_lcu_default] DEFAULT ((0)),
	[published_at] date,
	[products] nvarchar(max) NOT NULL,
	[supersedes] nvarchar(1000),
	[superseded_by] nvarchar(1000),
	[cve_count] int NOT NULL CONSTRAINT [kb_item_cve_count_default] DEFAULT ((0)),
	[cves] nvarchar(max),
	[max_severity] varchar(16),
	[info_url] nvarchar(500),
	[source] varchar(24) NOT NULL,
	[release_id] varchar(20),
	[updated_at] datetime2(3) NOT NULL,
	CONSTRAINT [pk_kb_item] PRIMARY KEY([kb])
);
--> statement-breakpoint
IF OBJECT_ID(N'[netops].[kb_status]', N'U') IS NULL
CREATE TABLE [netops].[kb_status] (
	[kb] varchar(16) NOT NULL,
	[status] varchar(24) NOT NULL,
	[reason] nvarchar(500),
	[until] date,
	[incident_id] varchar(20),
	[updated_at] datetime2(3) NOT NULL,
	[updated_by_emp] nvarchar(20) NOT NULL,
	[updated_by_name] nvarchar(50) NOT NULL,
	[row_ver] rowversion NOT NULL,
	CONSTRAINT [pk_kb_status] PRIMARY KEY([kb])
);
--> statement-breakpoint
IF OBJECT_ID(N'[netops].[kb_status_history]', N'U') IS NULL
CREATE TABLE [netops].[kb_status_history] (
	[id] bigint IDENTITY(1, 1) NOT NULL,
	[kb] varchar(16) NOT NULL,
	[from_status] varchar(24),
	[to_status] varchar(24) NOT NULL,
	[reason] nvarchar(500),
	[until] date,
	[incident_id] varchar(20),
	[by_emp] nvarchar(20) NOT NULL,
	[by_name] nvarchar(50) NOT NULL,
	[at] datetime2(3) NOT NULL,
	[meta] nvarchar(max),
	CONSTRAINT [pk_kb_status_history] PRIMARY KEY([id])
);
--> statement-breakpoint
IF NOT EXISTS (SELECT 1 FROM sys.foreign_keys WHERE name = N'fk_kb_status_item' AND parent_object_id = OBJECT_ID(N'[netops].[kb_status]'))
ALTER TABLE [netops].[kb_status] ADD CONSTRAINT [fk_kb_status_item] FOREIGN KEY ([kb]) REFERENCES [netops].[kb_item]([kb]);
--> statement-breakpoint
IF NOT EXISTS (SELECT 1 FROM sys.foreign_keys WHERE name = N'fk_kb_status_history_item' AND parent_object_id = OBJECT_ID(N'[netops].[kb_status_history]'))
ALTER TABLE [netops].[kb_status_history] ADD CONSTRAINT [fk_kb_status_history_item] FOREIGN KEY ([kb]) REFERENCES [netops].[kb_item]([kb]);
--> statement-breakpoint
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'ix_kb_item_published' AND object_id = OBJECT_ID(N'[netops].[kb_item]'))
CREATE INDEX [ix_kb_item_published] ON [netops].[kb_item] ([published_at],[kb]);
--> statement-breakpoint
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'ix_kb_item_category_severity' AND object_id = OBJECT_ID(N'[netops].[kb_item]'))
CREATE INDEX [ix_kb_item_category_severity] ON [netops].[kb_item] ([category],[max_severity]);
--> statement-breakpoint
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'ix_kb_status_status' AND object_id = OBJECT_ID(N'[netops].[kb_status]'))
CREATE INDEX [ix_kb_status_status] ON [netops].[kb_status] ([status],[updated_at]);
--> statement-breakpoint
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'ix_kb_status_history_kb_at' AND object_id = OBJECT_ID(N'[netops].[kb_status_history]'))
CREATE INDEX [ix_kb_status_history_kb_at] ON [netops].[kb_status_history] ([kb],[at]);
--> statement-breakpoint
-- 稽核防竄改:確認 netops_app_role 存在(不可靜默略過,AGENT.md §5),再對 kb_status_history 下 DENY UPDATE / DELETE(比照 ad_object_change)
IF DATABASE_PRINCIPAL_ID(N'netops_app_role') IS NULL
BEGIN
	RAISERROR(N'找不到角色 [netops_app_role],請先執行 DB-0 (deploy/db/01-netops-schema.sql)。', 16, 1);
	RETURN;
END;
--> statement-breakpoint
DENY UPDATE, DELETE ON OBJECT::[netops].[kb_status_history] TO [netops_app_role];
