-- Baseline migration(DB-1;對齊 deploy/db/02-netops-tables.sql;docs/DATABASE.md)
-- 1. 既有資料庫(giganexus_gw / giganexus_gw_test / giganexus_gw_poc_test)已由 02-netops-tables.sql 建表:
--    本檔以 IF OBJECT_ID / sys.foreign_keys / sys.indexes 保護,不重建、不報錯,並於 netops.__netops_migrations 寫入 baseline 紀錄。
-- 2. 空的 netops schema(例 test:int 清空後):從零建出與 02-netops-tables.sql 相同的 10 張表、FK、索引與 DENY。
-- 3. 僅使用 SQL Server 2012 RTM 語法,且只操作 netops schema。
IF OBJECT_ID(N'[netops].[daily_metric]', N'U') IS NULL
CREATE TABLE [netops].[daily_metric] (
	[day] date NOT NULL,
	[source] varchar(20) NOT NULL,
	[metric] varchar(50) NOT NULL,
	[value] bigint NOT NULL,
	CONSTRAINT [pk_daily_metric] PRIMARY KEY([day],[source],[metric])
);
--> statement-breakpoint
IF OBJECT_ID(N'[netops].[daily_rollup_status]', N'U') IS NULL
CREATE TABLE [netops].[daily_rollup_status] (
	[day] date NOT NULL,
	[source] varchar(20) NOT NULL,
	[rollup_version] int NOT NULL,
	[status] varchar(10) NOT NULL,
	[error] nvarchar(500),
	[computed_at] datetime2(3) NOT NULL,
	CONSTRAINT [pk_daily_rollup_status] PRIMARY KEY([day],[source])
);
--> statement-breakpoint
IF OBJECT_ID(N'[netops].[daily_top]', N'U') IS NULL
CREATE TABLE [netops].[daily_top] (
	[day] date NOT NULL,
	[source] varchar(20) NOT NULL,
	[dimension] varchar(30) NOT NULL,
	[rank_no] smallint NOT NULL,
	[name] nvarchar(200) NOT NULL,
	[value] bigint NOT NULL,
	[extra] nvarchar(400),
	CONSTRAINT [pk_daily_top] PRIMARY KEY([day],[source],[dimension],[rank_no])
);
--> statement-breakpoint
IF OBJECT_ID(N'[netops].[incident]', N'U') IS NULL
CREATE TABLE [netops].[incident] (
	[id] bigint IDENTITY(1, 1) NOT NULL,
	[code] varchar(20) NOT NULL,
	[title] nvarchar(100) NOT NULL,
	[severity] varchar(10) NOT NULL,
	[category] varchar(30) NOT NULL,
	[status] varchar(20) NOT NULL,
	[sources] varchar(100) NOT NULL,
	[occurred_from] datetime2(3),
	[occurred_to] datetime2(3),
	[assignee_emp] nvarchar(20),
	[assignee_name] nvarchar(50),
	[opened_at] datetime2(3) NOT NULL,
	[opened_by_emp] nvarchar(20) NOT NULL,
	[opened_by_name] nvarchar(50) NOT NULL,
	[resolved_at] datetime2(3),
	[resolution] nvarchar(2000),
	[root_cause] varchar(30),
	[updated_at] datetime2(3) NOT NULL,
	[updated_by_emp] nvarchar(20) NOT NULL,
	[row_ver] rowversion NOT NULL,
	CONSTRAINT [pk_incident] PRIMARY KEY([id]),
	CONSTRAINT [uq_incident_code] UNIQUE([code])
);
--> statement-breakpoint
IF OBJECT_ID(N'[netops].[incident_entry]', N'U') IS NULL
CREATE TABLE [netops].[incident_entry] (
	[id] bigint IDENTITY(1, 1) NOT NULL,
	[incident_id] bigint NOT NULL,
	[at] datetime2(3) NOT NULL,
	[by_emp] nvarchar(20) NOT NULL,
	[by_name] nvarchar(50) NOT NULL,
	[type] varchar(20) NOT NULL,
	[text] nvarchar(2000),
	[meta] nvarchar(max),
	CONSTRAINT [pk_incident_entry] PRIMARY KEY([id])
);
--> statement-breakpoint
IF OBJECT_ID(N'[netops].[incident_evidence]', N'U') IS NULL
CREATE TABLE [netops].[incident_evidence] (
	[id] bigint IDENTITY(1, 1) NOT NULL,
	[incident_id] bigint NOT NULL,
	[source] varchar(20) NOT NULL,
	[kind] varchar(20) NOT NULL,
	[event_from] datetime2(3),
	[event_to] datetime2(3),
	[summary] nvarchar(500) NOT NULL,
	[data] nvarchar(max) NOT NULL,
	[link] nvarchar(1000),
	[captured_at] datetime2(3) NOT NULL,
	[captured_by_emp] nvarchar(20) NOT NULL,
	[captured_by_name] nvarchar(50) NOT NULL,
	CONSTRAINT [pk_incident_evidence] PRIMARY KEY([id])
);
--> statement-breakpoint
IF OBJECT_ID(N'[netops].[incident_key]', N'U') IS NULL
CREATE TABLE [netops].[incident_key] (
	[incident_id] bigint NOT NULL,
	[key_type] varchar(20) NOT NULL,
	[key_value] nvarchar(200) NOT NULL,
	CONSTRAINT [pk_incident_key] PRIMARY KEY([incident_id],[key_type],[key_value])
);
--> statement-breakpoint
IF OBJECT_ID(N'[netops].[incident_seq]', N'U') IS NULL
CREATE TABLE [netops].[incident_seq] (
	[year] smallint NOT NULL,
	[last_no] int NOT NULL,
	CONSTRAINT [pk_incident_seq] PRIMARY KEY([year])
);
--> statement-breakpoint
IF OBJECT_ID(N'[netops].[report]', N'U') IS NULL
CREATE TABLE [netops].[report] (
	[id] bigint IDENTITY(1, 1) NOT NULL,
	[type] varchar(10) NOT NULL,
	[period_key] varchar(10) NOT NULL,
	[status] varchar(10) NOT NULL,
	[summary] nvarchar(2000),
	[content] nvarchar(max) NOT NULL,
	[missing_days] nvarchar(400),
	[generated_at] datetime2(3) NOT NULL,
	[published_at] datetime2(3),
	[published_by_emp] nvarchar(20),
	[published_by_name] nvarchar(50),
	[row_ver] rowversion NOT NULL,
	CONSTRAINT [pk_report] PRIMARY KEY([id]),
	CONSTRAINT [uq_report_type_period] UNIQUE([type],[period_key])
);
--> statement-breakpoint
IF OBJECT_ID(N'[netops].[report_history]', N'U') IS NULL
CREATE TABLE [netops].[report_history] (
	[id] bigint IDENTITY(1, 1) NOT NULL,
	[report_id] bigint NOT NULL,
	[summary] nvarchar(2000),
	[content] nvarchar(max) NOT NULL,
	[published_at] datetime2(3),
	[archived_at] datetime2(3) NOT NULL,
	CONSTRAINT [pk_report_history] PRIMARY KEY([id])
);
--> statement-breakpoint
IF NOT EXISTS (SELECT 1 FROM sys.foreign_keys WHERE name = N'fk_incident_entry_incident' AND parent_object_id = OBJECT_ID(N'[netops].[incident_entry]'))
ALTER TABLE [netops].[incident_entry] ADD CONSTRAINT [fk_incident_entry_incident] FOREIGN KEY ([incident_id]) REFERENCES [netops].[incident]([id]);
--> statement-breakpoint
IF NOT EXISTS (SELECT 1 FROM sys.foreign_keys WHERE name = N'fk_incident_evidence_incident' AND parent_object_id = OBJECT_ID(N'[netops].[incident_evidence]'))
ALTER TABLE [netops].[incident_evidence] ADD CONSTRAINT [fk_incident_evidence_incident] FOREIGN KEY ([incident_id]) REFERENCES [netops].[incident]([id]);
--> statement-breakpoint
IF NOT EXISTS (SELECT 1 FROM sys.foreign_keys WHERE name = N'fk_incident_key_incident' AND parent_object_id = OBJECT_ID(N'[netops].[incident_key]'))
ALTER TABLE [netops].[incident_key] ADD CONSTRAINT [fk_incident_key_incident] FOREIGN KEY ([incident_id]) REFERENCES [netops].[incident]([id]);
--> statement-breakpoint
IF NOT EXISTS (SELECT 1 FROM sys.foreign_keys WHERE name = N'fk_report_history_report' AND parent_object_id = OBJECT_ID(N'[netops].[report_history]'))
ALTER TABLE [netops].[report_history] ADD CONSTRAINT [fk_report_history_report] FOREIGN KEY ([report_id]) REFERENCES [netops].[report]([id]);
--> statement-breakpoint
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'ix_incident_status_opened' AND object_id = OBJECT_ID(N'[netops].[incident]'))
CREATE INDEX [ix_incident_status_opened] ON [netops].[incident] ([status],[opened_at]);
--> statement-breakpoint
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'ix_incident_opened' AND object_id = OBJECT_ID(N'[netops].[incident]'))
CREATE INDEX [ix_incident_opened] ON [netops].[incident] ([opened_at]);
--> statement-breakpoint
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'ix_incident_occurred' AND object_id = OBJECT_ID(N'[netops].[incident]'))
CREATE INDEX [ix_incident_occurred] ON [netops].[incident] ([occurred_from],[occurred_to]);
--> statement-breakpoint
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'ix_incident_entry_incident_at' AND object_id = OBJECT_ID(N'[netops].[incident_entry]'))
CREATE INDEX [ix_incident_entry_incident_at] ON [netops].[incident_entry] ([incident_id],[at]);
--> statement-breakpoint
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'ix_incident_evidence_incident' AND object_id = OBJECT_ID(N'[netops].[incident_evidence]'))
CREATE INDEX [ix_incident_evidence_incident] ON [netops].[incident_evidence] ([incident_id]);
--> statement-breakpoint
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'ix_incident_key_value' AND object_id = OBJECT_ID(N'[netops].[incident_key]'))
CREATE INDEX [ix_incident_key_value] ON [netops].[incident_key] ([key_type],[key_value]);
--> statement-breakpoint
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'ix_report_history_report' AND object_id = OBJECT_ID(N'[netops].[report_history]'))
CREATE INDEX [ix_report_history_report] ON [netops].[report_history] ([report_id]);
--> statement-breakpoint
-- 稽核防竄改:確認 netops_app_role 存在(不可靜默略過,AGENT.md §5),再對 incident_entry / incident_evidence 下 DENY
IF DATABASE_PRINCIPAL_ID(N'netops_app_role') IS NULL
BEGIN
	RAISERROR(N'找不到角色 [netops_app_role],請先執行 DB-0 (deploy/db/01-netops-schema.sql)。', 16, 1);
	RETURN;
END;
--> statement-breakpoint
DENY UPDATE, DELETE ON OBJECT::[netops].[incident_entry] TO [netops_app_role];
--> statement-breakpoint
DENY UPDATE, DELETE ON OBJECT::[netops].[incident_evidence] TO [netops_app_role];
