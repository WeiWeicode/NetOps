-- VP-2 VPN 連線紀錄(2026-12-09;docs/VPN-REPORT-PLAN.md §3、§4 選項 A ②;需求方 2026-12-09 Q2:連線紀錄保留 3 年)
-- 由 npm run db:generate 產生(schema.ts),只寫不套:需求方在開發機以 netops_migrate / netops_prod_migrate 執行 npm run db:migrate(docs/DATABASE.md §0.3)。
-- vpn_session:一列一次連線(登入 → 登出 / 逾時 / 重連 / 未知 / 尚未結束);netops-api 每天 03:00 依 login_day 整批刪除再寫入(冪等)。
-- vpn_session_day:每一天的日結狀態(final / partial / failed / nodata)。
-- 清理:同一個排程每天刪除 login_day 早於「今天 − NETOPS_VPN_SESSION_KEEP_DAYS(預設 1096 天 ≈ 3 年)」的 vpn_session 與 vpn_session_day(netops_app_role 已有 DELETE)。
-- 可重複執行(IF OBJECT_ID / sys.indexes 保護,同 baseline;test:db-int 會清掉 __netops_migrations 後重跑)。
-- netops_app_role 對 vpn_session DENY UPDATE(只能整天刪除再寫入與保留年限刪除;人資依據,資安審查 L3)。
-- 欄位名不用 user(T-SQL 保留字),改 account / account_raw。只用 SQL Server 2012 語法、只操作 netops schema(npm run db:check-2012)。
IF OBJECT_ID(N'[netops].[vpn_session]', N'U') IS NULL
CREATE TABLE [netops].[vpn_session] (
	[id] bigint IDENTITY(1, 1),
	[login_day] date NOT NULL,
	[account] nvarchar(256) NOT NULL,
	[account_raw] nvarchar(256) NOT NULL,
	[machine] nvarchar(256) NOT NULL,
	[login_at] datetime2(3) NOT NULL,
	[logout_at] datetime2(3),
	[duration_sec] int,
	[end_reason] varchar(10) NOT NULL,
	[public_ip] varchar(45) NOT NULL,
	[private_ip] varchar(45) NOT NULL,
	[region] nvarchar(64) NOT NULL,
	[client_ver] nvarchar(64) NOT NULL,
	[os] nvarchar(64) NOT NULL,
	[computed_at] datetime2(3) NOT NULL,
	CONSTRAINT [vpn_session_pkey] PRIMARY KEY([id])
);
--> statement-breakpoint
IF OBJECT_ID(N'[netops].[vpn_session_day]', N'U') IS NULL
CREATE TABLE [netops].[vpn_session_day] (
	[day] date,
	[status] varchar(10) NOT NULL,
	[session_count] int NOT NULL,
	[open_count] int NOT NULL,
	[pair_version] smallint NOT NULL,
	[error] nvarchar(500),
	[computed_at] datetime2(3) NOT NULL,
	CONSTRAINT [pk_vpn_session_day] PRIMARY KEY([day])
);
--> statement-breakpoint
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'ix_vpn_session_day' AND object_id = OBJECT_ID(N'[netops].[vpn_session]'))
CREATE INDEX [ix_vpn_session_day] ON [netops].[vpn_session] ([login_day]);--> statement-breakpoint
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'ix_vpn_session_account' AND object_id = OBJECT_ID(N'[netops].[vpn_session]'))
CREATE INDEX [ix_vpn_session_account] ON [netops].[vpn_session] ([account],[login_at]);--> statement-breakpoint
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'ix_vpn_session_login' AND object_id = OBJECT_ID(N'[netops].[vpn_session]'))
CREATE INDEX [ix_vpn_session_login] ON [netops].[vpn_session] ([login_at]);--> statement-breakpoint
-- 確認 netops_app_role 存在(不可靜默略過,AGENT.md §5),再對 vpn_session 下 DENY UPDATE
IF DATABASE_PRINCIPAL_ID(N'netops_app_role') IS NULL
BEGIN
	RAISERROR(N'找不到角色 [netops_app_role],請先執行 DB-0 (deploy/db/01-netops-schema.sql)。', 16, 1);
	RETURN;
END;
--> statement-breakpoint
DENY UPDATE ON OBJECT::[netops].[vpn_session] TO [netops_app_role];
