-- AO-2a AD 網域目錄快照與異動歷史(2026-12-10;docs/AD-OBJECT-VPN-PLAN.md §4.3、§5.2、§5.3、§11 Q16;docs/DATABASE.md §5)
-- 由 npm run db:generate 產生(schema.ts)並人工檢查與補冪等保護及稽核 DENY;只寫不套:
-- 需求方在開發機以 netops_migrate / netops_prod_migrate 執行 npm run db:migrate(docs/DATABASE.md §0.3)。
-- 1. ad_object:目前狀態(只存 §4.3 白名單屬性,含 lockout_at + lockout_known 區分未鎖定與不明、account_expires_at,Q16)。
-- 2. ad_group_member:目前直接成員(巢狀保留原樣,查詢時以遞迴 CTE 展開,深度上限 10)。
-- 3. ad_object_change:異動歷史(只 INSERT,netops_app_role 設 DENY UPDATE, DELETE,比照 IR 稽核表)。
-- 4. ad_vpn_group:VPN 群組對應與網管備註(PA 規則對應由系統自動算,不存手填 IP)。
-- 5. ad_sync_run:每次目錄同步執行紀錄(run_id 為主鍵兼冪等鍵)。
-- 可重複執行(IF OBJECT_ID / sys.foreign_keys / sys.indexes 保護,同 baseline;test:db-int 會清掉 __netops_migrations 後重跑)。
-- 只用 SQL Server 2012 RTM 語法、所有索引鍵 ≤ 900 bytes、只操作 netops schema(npm run db:check-2012)。
IF OBJECT_ID(N'[netops].[ad_object]', N'U') IS NULL
CREATE TABLE [netops].[ad_object] (
	[object_guid] varchar(36) NOT NULL,
	[domain] varchar(253) NOT NULL,
	[object_class] varchar(24) NOT NULL,
	[dn] nvarchar(2048) NOT NULL,
	[ou_path] nvarchar(1000) NOT NULL,
	[name] nvarchar(256),
	[sam] nvarchar(256),
	[upn] nvarchar(256),
	[display_name] nvarchar(256),
	[department] nvarchar(256),
	[title] nvarchar(256),
	[mail] nvarchar(256),
	[description] nvarchar(1024),
	[flags] smallint NOT NULL CONSTRAINT [ad_object_flags_default] DEFAULT ((0)),
	[lockout_at] datetime2(3),
	[lockout_known] bit,
	[account_expires_at] datetime2(3),
	[last_logon_at] datetime2(3),
	[pwd_last_set_at] datetime2(3),
	[group_scope] varchar(20),
	[group_security] bit,
	[managed_by] nvarchar(2048),
	[dns_host_name] nvarchar(256),
	[os] nvarchar(256),
	[os_version] nvarchar(128),
	[has_gp_link] bit,
	[usn_changed] bigint,
	[created_at] datetime2(3),
	[changed_at] datetime2(3),
	[deleted_at] datetime2(3),
	[synced_at] datetime2(3) NOT NULL,
	CONSTRAINT [pk_ad_object] PRIMARY KEY([object_guid])
);
--> statement-breakpoint
IF OBJECT_ID(N'[netops].[ad_group_member]', N'U') IS NULL
CREATE TABLE [netops].[ad_group_member] (
	[group_guid] varchar(36) NOT NULL,
	[member_guid] varchar(36) NOT NULL,
	[synced_at] datetime2(3) NOT NULL,
	CONSTRAINT [pk_ad_group_member] PRIMARY KEY([group_guid],[member_guid])
);
--> statement-breakpoint
IF OBJECT_ID(N'[netops].[ad_object_change]', N'U') IS NULL
CREATE TABLE [netops].[ad_object_change] (
	[id] bigint IDENTITY(1, 1) NOT NULL,
	[occurred_at] datetime2(3) NOT NULL,
	[domain] varchar(253) NOT NULL,
	[object_guid] varchar(36) NOT NULL,
	[object_class] varchar(24) NOT NULL,
	[change_type] varchar(20) NOT NULL,
	[related_guid] varchar(36),
	[changes] nvarchar(max),
	[source] varchar(30) NOT NULL,
	[run_id] varchar(80),
	CONSTRAINT [pk_ad_object_change] PRIMARY KEY([id])
);
--> statement-breakpoint
IF OBJECT_ID(N'[netops].[ad_vpn_group]', N'U') IS NULL
CREATE TABLE [netops].[ad_vpn_group] (
	[group_guid] varchar(36) NOT NULL,
	[kind] varchar(16) NOT NULL,
	[pa_rules] nvarchar(max) NOT NULL,
	[desc_matches_policy] bit,
	[note] nvarchar(1000),
	[is_manual_kind] bit NOT NULL CONSTRAINT [ad_vpn_group_is_manual_kind_default] DEFAULT ((0)),
	[updated_at] datetime2(3) NOT NULL,
	[updated_by_emp] nvarchar(20),
	[updated_by_name] nvarchar(50),
	[row_ver] rowversion NOT NULL,
	CONSTRAINT [pk_ad_vpn_group] PRIMARY KEY([group_guid])
);
--> statement-breakpoint
IF OBJECT_ID(N'[netops].[ad_sync_run]', N'U') IS NULL
CREATE TABLE [netops].[ad_sync_run] (
	[run_id] varchar(80) NOT NULL,
	[domain] varchar(253) NOT NULL,
	[computer] nvarchar(64) NOT NULL,
	[dc_dns_host_name] nvarchar(256),
	[invocation_id] varchar(64),
	[kind] varchar(16) NOT NULL,
	[snapshot_id] varchar(80),
	[usn_from] bigint,
	[highest_committed_usn] bigint,
	[segment_count] int NOT NULL,
	[total_objects] int NOT NULL,
	[upserted_count] int NOT NULL CONSTRAINT [ad_sync_run_upserted_count_default] DEFAULT ((0)),
	[deleted_count] int NOT NULL CONSTRAINT [ad_sync_run_deleted_count_default] DEFAULT ((0)),
	[change_count] int NOT NULL CONSTRAINT [ad_sync_run_change_count_default] DEFAULT ((0)),
	[started_at] datetime2(3) NOT NULL,
	[finished_at] datetime2(3) NOT NULL,
	[status] varchar(20) NOT NULL,
	[message] nvarchar(500),
	CONSTRAINT [pk_ad_sync_run] PRIMARY KEY([run_id])
);
--> statement-breakpoint
IF NOT EXISTS (SELECT 1 FROM sys.foreign_keys WHERE name = N'fk_ad_group_member_group' AND parent_object_id = OBJECT_ID(N'[netops].[ad_group_member]'))
ALTER TABLE [netops].[ad_group_member] ADD CONSTRAINT [fk_ad_group_member_group] FOREIGN KEY ([group_guid]) REFERENCES [netops].[ad_object]([object_guid]);
--> statement-breakpoint
IF NOT EXISTS (SELECT 1 FROM sys.foreign_keys WHERE name = N'fk_ad_group_member_member' AND parent_object_id = OBJECT_ID(N'[netops].[ad_group_member]'))
ALTER TABLE [netops].[ad_group_member] ADD CONSTRAINT [fk_ad_group_member_member] FOREIGN KEY ([member_guid]) REFERENCES [netops].[ad_object]([object_guid]);
--> statement-breakpoint
IF NOT EXISTS (SELECT 1 FROM sys.foreign_keys WHERE name = N'fk_ad_vpn_group_object' AND parent_object_id = OBJECT_ID(N'[netops].[ad_vpn_group]'))
ALTER TABLE [netops].[ad_vpn_group] ADD CONSTRAINT [fk_ad_vpn_group_object] FOREIGN KEY ([group_guid]) REFERENCES [netops].[ad_object]([object_guid]);
--> statement-breakpoint
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'ix_ad_group_member_member' AND object_id = OBJECT_ID(N'[netops].[ad_group_member]'))
CREATE INDEX [ix_ad_group_member_member] ON [netops].[ad_group_member] ([member_guid]);
--> statement-breakpoint
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'ix_ad_object_domain_class' AND object_id = OBJECT_ID(N'[netops].[ad_object]'))
CREATE INDEX [ix_ad_object_domain_class] ON [netops].[ad_object] ([domain],[object_class]);
--> statement-breakpoint
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'ix_ad_object_domain_sam' AND object_id = OBJECT_ID(N'[netops].[ad_object]'))
CREATE INDEX [ix_ad_object_domain_sam] ON [netops].[ad_object] ([domain],[sam]);
--> statement-breakpoint
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'ix_ad_object_sam' AND object_id = OBJECT_ID(N'[netops].[ad_object]'))
CREATE INDEX [ix_ad_object_sam] ON [netops].[ad_object] ([sam]);
--> statement-breakpoint
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'ix_ad_object_change_obj_at' AND object_id = OBJECT_ID(N'[netops].[ad_object_change]'))
CREATE INDEX [ix_ad_object_change_obj_at] ON [netops].[ad_object_change] ([object_guid],[occurred_at]);
--> statement-breakpoint
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'ix_ad_object_change_related_at' AND object_id = OBJECT_ID(N'[netops].[ad_object_change]'))
CREATE INDEX [ix_ad_object_change_related_at] ON [netops].[ad_object_change] ([related_guid],[occurred_at]);
--> statement-breakpoint
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'ix_ad_object_change_domain_at' AND object_id = OBJECT_ID(N'[netops].[ad_object_change]'))
CREATE INDEX [ix_ad_object_change_domain_at] ON [netops].[ad_object_change] ([domain],[occurred_at]);
--> statement-breakpoint
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'ix_ad_sync_run_domain_started' AND object_id = OBJECT_ID(N'[netops].[ad_sync_run]'))
CREATE INDEX [ix_ad_sync_run_domain_started] ON [netops].[ad_sync_run] ([domain],[started_at]);
--> statement-breakpoint
-- 稽核防竄改:確認 netops_app_role 存在(不可靜默略過,AGENT.md §5),再對 ad_object_change 下 DENY UPDATE / DELETE(比照 IR)
IF DATABASE_PRINCIPAL_ID(N'netops_app_role') IS NULL
BEGIN
	RAISERROR(N'找不到角色 [netops_app_role],請先執行 DB-0 (deploy/db/01-netops-schema.sql)。', 16, 1);
	RETURN;
END;
--> statement-breakpoint
DENY UPDATE, DELETE ON OBJECT::[netops].[ad_object_change] TO [netops_app_role];
