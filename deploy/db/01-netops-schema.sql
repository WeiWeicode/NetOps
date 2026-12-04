/*
  NetOps schema 與帳號建立腳本(DB-0;docs/INCIDENT-REPORT-PLAN.md §3.6、§6;ARCHITECTURE D51)
  目標環境:SQL Server 2012 RTM (11.00.2100, Standard) — 主機 10.10.130.220
  執行方式:由需求方本人以 sa(或 sysadmin)透過 sqlcmd / SSMS SQLCMD 模式執行;
           AI 不以 sa 連線、不經手密碼(AGENT.md §7.5)。詳細步驟見 deploy/db/README.md。

  適用資料庫(沿用 Gateway 既有資料庫,不另建資料庫;每次執行傳入一個 TARGET_DB):
    - giganexus_gw_test      開發 + 測試區
    - giganexus_gw_poc_test  整合測試專用(test:int 只清 netops schema,不可指向 giganexus_gw_test)
    - giganexus_gw           正式區

  需注入的 sqlcmd 變數(勿寫死於本檔;建議透過暫時環境變數傳入,避免密碼留在指令歷史):
    - TARGET_DB                 giganexus_gw_test | giganexus_gw_poc_test | giganexus_gw
    - NETOPS_APP_LOGIN          應用程式登入名稱(預設建議 netops_app;正式區若要隔離可改 netops_prod_app)
    - NETOPS_MIGRATE_LOGIN      Migration 登入名稱(預設建議 netops_migrate;正式區若要隔離可改 netops_prod_migrate)
    - NETOPS_APP_PASSWORD       應用程式登入密碼(LOGIN 不存在時必填;不可含單引號 ')
    - NETOPS_MIGRATE_PASSWORD   Migration 登入密碼(LOGIN 不存在時必填;不可含單引號 ')

  權限設計(只授權 schema [netops],不讀寫 [gw].* 與 [file_svc].*):
    - migrate 帳號:資料庫層 CREATE TABLE + SCHEMA::[netops] CONTROL;不加入 db_ddladmin
    - app 帳號:經 [netops_app_role] 擁有 SCHEMA::[netops] 的 SELECT / INSERT / UPDATE / DELETE;
               不能改結構、不能存取其他 schema
    - 稽核防竄改([netops].[incident_entry]、[netops].[incident_evidence]):
      SQL Server 不允許對尚未建立的資料表下 OBJECT 層級 DENY。
      本腳本採「schema 層級授權 + 條件式 OBJECT DENY + DB-1 migration 補下 DENY」策略:
        1. DB-0(資料表尚未建立)時,先授與 [netops_app_role] 對 SCHEMA::[netops] 的 SELECT / INSERT / UPDATE / DELETE;
        2. 若 [netops].[incident_entry] 或 [netops].[incident_evidence] 已存在,本腳本立即下 DENY UPDATE, DELETE;
        3. DB-1 初始 migration(以 migrate 帳號執行,具 SCHEMA::[netops] CONTROL)於建表後會再執行同一組 DENY;
        4. 之後隨時重跑本腳本皆冪等安全,不會覆蓋既有 LOGIN 密碼,且會確保 DENY 存在。

  相容性:僅使用 SQL Server 2012 RTM 支援語法(無 CREATE OR ALTER、DROP IF EXISTS、STRING_AGG、TRIM、JSON 函式)。
*/

:on error exit
SET NOCOUNT ON;
GO

-- =============================================================================
-- 1. 驗證 sqlcmd 變數與建立 Server-level LOGIN(冪等)
-- =============================================================================
USE [master];
GO

DECLARE @targetDb        SYSNAME       = N'$(TARGET_DB)';
DECLARE @appLogin        SYSNAME       = N'$(NETOPS_APP_LOGIN)';
DECLARE @migrateLogin    SYSNAME       = N'$(NETOPS_MIGRATE_LOGIN)';
DECLARE @appPassword     NVARCHAR(256) = N'$(NETOPS_APP_PASSWORD)';
DECLARE @migratePassword NVARCHAR(256) = N'$(NETOPS_MIGRATE_PASSWORD)';
DECLARE @sql             NVARCHAR(MAX);

IF @targetDb NOT IN (N'giganexus_gw', N'giganexus_gw_test', N'giganexus_gw_poc_test')
BEGIN
    RAISERROR(N'TARGET_DB 必須為 giganexus_gw、giganexus_gw_test 或 giganexus_gw_poc_test,收到: %s', 16, 1, @targetDb);
    RETURN;
END

IF DB_ID(@targetDb) IS NULL
BEGIN
    RAISERROR(N'找不到目標資料庫 [%s],請確認連線主機與資料庫名稱。', 16, 1, @targetDb);
    RETURN;
END

IF @appLogin = N'' OR @appLogin LIKE N'$(%)' OR CHARINDEX(N' ', @appLogin) > 0 OR CHARINDEX(N']', @appLogin) > 0
BEGIN
    RAISERROR(N'NETOPS_APP_LOGIN 無效或未展開: %s', 16, 1, @appLogin);
    RETURN;
END

IF @migrateLogin = N'' OR @migrateLogin LIKE N'$(%)' OR CHARINDEX(N' ', @migrateLogin) > 0 OR CHARINDEX(N']', @migrateLogin) > 0
BEGIN
    RAISERROR(N'NETOPS_MIGRATE_LOGIN 無效或未展開: %s', 16, 1, @migrateLogin);
    RETURN;
END

IF LOWER(@appLogin) = LOWER(@migrateLogin)
BEGIN
    RAISERROR(N'NETOPS_APP_LOGIN 與 NETOPS_MIGRATE_LOGIN 不可使用相同名稱。', 16, 1);
    RETURN;
END

IF LOWER(@appLogin) IN (N'sa', N'dbo', N'gw_app', N'gw_migrate', N'file_app', N'file_migrate', N'file_prod_app', N'file_prod_migrate')
   OR LOWER(@migrateLogin) IN (N'sa', N'dbo', N'gw_app', N'gw_migrate', N'file_app', N'file_migrate', N'file_prod_app', N'file_prod_migrate')
BEGIN
    RAISERROR(N'禁止使用系統帳號或其他服務既有帳號名稱。', 16, 1);
    RETURN;
END

-- 建立應用程式 LOGIN(已存在則略過,不變更既有密碼)
IF NOT EXISTS (SELECT 1 FROM sys.server_principals WHERE name = @appLogin)
BEGIN
    IF @appPassword = N'' OR @appPassword LIKE N'$(%)'
    BEGIN
        RAISERROR(N'建立 LOGIN [%s] 需要設定 NETOPS_APP_PASSWORD(不可為空或未展開)。', 16, 1, @appLogin);
        RETURN;
    END

    SET @sql = N'CREATE LOGIN ' + QUOTENAME(@appLogin)
             + N' WITH PASSWORD = N''' + REPLACE(@appPassword, N'''', N'''''')
             + N''', DEFAULT_DATABASE = [master], CHECK_POLICY = ON;';
    EXEC (@sql);
    PRINT N'已建立 LOGIN ' + QUOTENAME(@appLogin);
END
ELSE
BEGIN
    PRINT N'LOGIN ' + QUOTENAME(@appLogin) + N' 已存在,略過建立(密碼不變)';
END

-- 建立 Migration LOGIN(已存在則略過,不變更既有密碼)
IF NOT EXISTS (SELECT 1 FROM sys.server_principals WHERE name = @migrateLogin)
BEGIN
    IF @migratePassword = N'' OR @migratePassword LIKE N'$(%)'
    BEGIN
        RAISERROR(N'建立 LOGIN [%s] 需要設定 NETOPS_MIGRATE_PASSWORD(不可為空或未展開)。', 16, 1, @migrateLogin);
        RETURN;
    END

    SET @sql = N'CREATE LOGIN ' + QUOTENAME(@migrateLogin)
             + N' WITH PASSWORD = N''' + REPLACE(@migratePassword, N'''', N'''''')
             + N''', DEFAULT_DATABASE = [master], CHECK_POLICY = ON;';
    EXEC (@sql);
    PRINT N'已建立 LOGIN ' + QUOTENAME(@migrateLogin);
END
ELSE
BEGIN
    PRINT N'LOGIN ' + QUOTENAME(@migrateLogin) + N' 已存在,略過建立(密碼不變)';
END
GO

-- =============================================================================
-- 2. 在目標資料庫建立 schema [netops]、USER、ROLE 與最小權限授權(冪等)
-- =============================================================================
USE [$(TARGET_DB)];
GO

DECLARE @targetDb     SYSNAME = N'$(TARGET_DB)';
DECLARE @appLogin     SYSNAME = N'$(NETOPS_APP_LOGIN)';
DECLARE @migrateLogin SYSNAME = N'$(NETOPS_MIGRATE_LOGIN)';
DECLARE @sql          NVARCHAR(MAX);

IF DB_NAME() <> @targetDb
BEGIN
    RAISERROR(N'目前資料庫與 TARGET_DB 不符,中止執行。', 16, 1);
    RETURN;
END

-- 2.1 建立 schema [netops](SQL Server 規定 CREATE SCHEMA 須為批次唯一語句,故以動態 SQL 執行)
IF NOT EXISTS (SELECT 1 FROM sys.schemas WHERE name = N'netops')
BEGIN
    EXEC (N'CREATE SCHEMA [netops] AUTHORIZATION [dbo];');
    PRINT N'[' + @targetDb + N'] 已建立 SCHEMA [netops]';
END
ELSE
BEGIN
    PRINT N'[' + @targetDb + N'] SCHEMA [netops] 已存在,略過建立';
END

-- 2.2 建立 / 確認 migrate 使用者並授權(只給 CREATE TABLE + netops CONTROL,不給 db_ddladmin)
IF NOT EXISTS (SELECT 1 FROM sys.database_principals WHERE name = @migrateLogin AND type = 'S')
BEGIN
    SET @sql = N'CREATE USER ' + QUOTENAME(@migrateLogin)
             + N' FOR LOGIN ' + QUOTENAME(@migrateLogin)
             + N' WITH DEFAULT_SCHEMA = [netops];';
    EXEC (@sql);
    PRINT N'[' + @targetDb + N'] 已建立 USER ' + QUOTENAME(@migrateLogin);
END
ELSE
BEGIN
    SET @sql = N'ALTER USER ' + QUOTENAME(@migrateLogin) + N' WITH DEFAULT_SCHEMA = [netops];';
    EXEC (@sql);
    PRINT N'[' + @targetDb + N'] USER ' + QUOTENAME(@migrateLogin) + N' 已存在,已確認 DEFAULT_SCHEMA = [netops]';
END

SET @sql = N'GRANT CREATE TABLE TO ' + QUOTENAME(@migrateLogin) + N';';
EXEC (@sql);
SET @sql = N'GRANT CONTROL ON SCHEMA::[netops] TO ' + QUOTENAME(@migrateLogin) + N';';
EXEC (@sql);
PRINT N'[' + @targetDb + N'] 已確認 ' + QUOTENAME(@migrateLogin) + N' 具備 CREATE TABLE 與 SCHEMA::[netops] CONTROL';

-- 2.3 建立 / 確認 [netops_app_role] 並授權(僅限 schema [netops] DML)
IF NOT EXISTS (SELECT 1 FROM sys.database_principals WHERE name = N'netops_app_role' AND type = 'R')
BEGIN
    CREATE ROLE [netops_app_role];
    PRINT N'[' + @targetDb + N'] 已建立 ROLE [netops_app_role]';
END
ELSE
BEGIN
    PRINT N'[' + @targetDb + N'] ROLE [netops_app_role] 已存在,略過建立';
END

GRANT SELECT, INSERT, UPDATE, DELETE ON SCHEMA::[netops] TO [netops_app_role];
PRINT N'[' + @targetDb + N'] 已確認 [netops_app_role] 具備 SCHEMA::[netops] SELECT/INSERT/UPDATE/DELETE';

-- 2.4 建立 / 確認 app 使用者並加入 [netops_app_role]
IF NOT EXISTS (SELECT 1 FROM sys.database_principals WHERE name = @appLogin AND type = 'S')
BEGIN
    SET @sql = N'CREATE USER ' + QUOTENAME(@appLogin)
             + N' FOR LOGIN ' + QUOTENAME(@appLogin)
             + N' WITH DEFAULT_SCHEMA = [netops];';
    EXEC (@sql);
    PRINT N'[' + @targetDb + N'] 已建立 USER ' + QUOTENAME(@appLogin);
END
ELSE
BEGIN
    SET @sql = N'ALTER USER ' + QUOTENAME(@appLogin) + N' WITH DEFAULT_SCHEMA = [netops];';
    EXEC (@sql);
    PRINT N'[' + @targetDb + N'] USER ' + QUOTENAME(@appLogin) + N' 已存在,已確認 DEFAULT_SCHEMA = [netops]';
END

EXEC sp_addrolemember N'netops_app_role', @appLogin;
PRINT N'[' + @targetDb + N'] 已確認 ' + QUOTENAME(@appLogin) + N' 為 [netops_app_role] 成員';

-- 2.5 稽核不可變表防竄改:禁止 app 角色 UPDATE / DELETE(若表已建立則立即套用;未建立則由 DB-1 migration 建表後補下)
IF OBJECT_ID(N'[netops].[incident_entry]', N'U') IS NOT NULL
BEGIN
    DENY UPDATE, DELETE ON OBJECT::[netops].[incident_entry] TO [netops_app_role];
    PRINT N'[' + @targetDb + N'] 已設定 DENY UPDATE, DELETE ON [netops].[incident_entry] TO [netops_app_role]';
END
ELSE
BEGIN
    PRINT N'[' + @targetDb + N'] [netops].[incident_entry] 尚未建立,將於 DB-1 migration 建表後補下 DENY UPDATE, DELETE';
END

IF OBJECT_ID(N'[netops].[incident_evidence]', N'U') IS NOT NULL
BEGIN
    DENY UPDATE, DELETE ON OBJECT::[netops].[incident_evidence] TO [netops_app_role];
    PRINT N'[' + @targetDb + N'] 已設定 DENY UPDATE, DELETE ON [netops].[incident_evidence] TO [netops_app_role]';
END
ELSE
BEGIN
    PRINT N'[' + @targetDb + N'] [netops].[incident_evidence] 尚未建立,將於 DB-1 migration 建表後補下 DENY UPDATE, DELETE';
END

PRINT N'[' + @targetDb + N'] DB-0 腳本執行完成。';
GO
