# NetOps SQL Server Schema 與帳號初始化(DB-0)

> 對應 `docs/INCIDENT-REPORT-PLAN.md` §3.6、§6(DB-0)與 `docs/ARCHITECTURE.md` D51。
> 本步驟屬於資料庫與帳號建立,**由需求方本人執行**;AI 不以 `sa` 連線、不經手任何密碼(`AGENT.md` §7.5)。

## 1. 目標環境與前置確認

| 項目 | 內容 |
| --- | --- |
| 資料庫主機 | `10.10.130.220`(port `1433`,公司內網不加密) |
| SQL Server 版本 | Microsoft SQL Server 2012 RTM (`11.00.2100`, Standard 版) |
| 執行帳號 | `sa`(或具 `sysadmin` 權限之 DBA 帳號) |
| 目標資料庫(三個都要執行) | `giganexus_gw_test`(開發 + 測試區)、`giganexus_gw_poc_test`(整合測試專用)、`giganexus_gw`(正式區) |
| 備份確認(必做) | 執行前請確認 `giganexus_gw` 與 `giganexus_gw_test` 已有每日備份排程(`INCIDENT-REPORT-PLAN.md` §3.6) |

**備份現況查詢**(以 `sa` 執行,確認最近一次完整備份時間):

```sql
SELECT
    database_name,
    MAX(backup_finish_date) AS last_full_backup
FROM msdb.dbo.backupset
WHERE type = 'D'
  AND database_name IN (N'giganexus_gw', N'giganexus_gw_test', N'giganexus_gw_poc_test')
GROUP BY database_name
ORDER BY database_name;
```

## 2. 帳號與權限設計(測試庫與正式庫強制隔離)

`10.10.130.220` 同一執行個體同時存放測試庫與正式庫,**正式庫必須使用獨立帳號與不同強密碼**,避免主機 2(測試區)機密檔可連入正式庫 `giganexus_gw`。`01-netops-schema.sql` 內建跨環境 SID 檢查,若誤用同一組 LOGIN 會立即中止。

| 環境 / 資料庫 | App 帳號 | Migrate 帳號 | 權限範圍 |
| --- | --- | --- | --- |
| 開發 + 測試(`giganexus_gw_test`)、整合測試(`giganexus_gw_poc_test`) | `netops_app` | `netops_migrate` | App 經 `netops_app_role` 讀寫 `netops.*`(不含 `incident_entry` / `incident_evidence` 的 `UPDATE` / `DELETE`);Migrate 僅具 `CREATE TABLE` + `SCHEMA::[netops] CONTROL`(不進 `db_ddladmin`) |
| 正式區(`giganexus_gw`) | `netops_prod_app` | `netops_prod_migrate` | 權限同上;帳號與密碼完全獨立於測試庫 |

- **`netops_prod_migrate` 保管規則**:比照附件服務 `file_prod_migrate`,只在開發機執行正式區 migration 時使用,**不放在任何主機**。
- **密碼到期原則**:腳本建立 LOGIN 時明確設定 `CHECK_POLICY = ON, CHECK_EXPIRATION = OFF`,避免服務帳號因密碼到期斷線。
- **稽核防竄改(`incident_entry` / `incident_evidence`)**:因 SQL Server 不允許對尚未建立的資料表下 OBJECT 層級 `DENY`,DB-0 首次執行時這兩張表尚未存在,腳本會先印出提示;DB-1 初始 migration(以 migrate 帳號執行)於建表後會補下 `DENY UPDATE, DELETE`,之後若重跑 `01-netops-schema.sql` 亦會冪等確認 `DENY` 存在。

## 3. 執行方式

- 密碼**不寫進任何檔案**;請避免在密碼中使用單引號 `'` 或 `$(`(避免 T-SQL / sqlcmd 語法衝突)。
- **重跑提醒**:若 LOGIN 已存在(例如第二次執行或建表後補跑),`sqlcmd` 仍要求定義 `NETOPS_APP_PASSWORD` 與 `NETOPS_MIGRATE_PASSWORD` 環境變數(可設為空字串 `""`),但腳本不會使用其值、也不會修改既有 LOGIN 密碼。

### 方式 A:在可連線至 `10.10.130.220` 的機器使用 PowerShell + `sqlcmd`(建議)

此方式以隱藏輸入讀入密碼並放入暫時環境變數(`sqlcmd` 會自動解析 `$(VAR)`),密碼不會出現在指令列參數或歷史紀錄中,結束後立即清除。

#### A-1. 測試與整合測試庫(`giganexus_gw_test`、`giganexus_gw_poc_test`)

```powershell
Set-Location "D:\檔案分享\程式碼\GigaNexusAI\NetOps"

$saPw  = Read-Host "請輸入 sa 密碼" -AsSecureString
$appPw = Read-Host "請輸入測試區 netops_app 強密碼(勿含單引號 ')" -AsSecureString
$migPw = Read-Host "請輸入測試區 netops_migrate 強密碼(勿含單引號 ')" -AsSecureString

$toPlain = {
    param($s)
    $bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($s)
    try { [Runtime.InteropServices.Marshal]::PtrToStringAuto($bstr) }
    finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr) }
}

try {
    $env:SQLCMDPASSWORD          = & $toPlain $saPw
    $env:NETOPS_APP_LOGIN        = "netops_app"
    $env:NETOPS_MIGRATE_LOGIN    = "netops_migrate"
    $env:NETOPS_APP_PASSWORD     = & $toPlain $appPw
    $env:NETOPS_MIGRATE_PASSWORD = & $toPlain $migPw

    foreach ($db in @("giganexus_gw_test", "giganexus_gw_poc_test")) {
        $env:TARGET_DB = $db
        Write-Host "=== 執行測試資料庫: $db ==="
        sqlcmd -S 10.10.130.220,1433 -U sa -b -i "deploy\db\01-netops-schema.sql"
        if ($LASTEXITCODE -ne 0) { throw "執行 $db 失敗(exit $LASTEXITCODE)" }
    }
}
finally {
    Remove-Item Env:SQLCMDPASSWORD, Env:TARGET_DB, Env:NETOPS_APP_LOGIN, Env:NETOPS_MIGRATE_LOGIN, Env:NETOPS_APP_PASSWORD, Env:NETOPS_MIGRATE_PASSWORD -ErrorAction SilentlyContinue
}
```

#### A-2. 正式庫(`giganexus_gw`,獨立帳號與不同密碼)

```powershell
Set-Location "D:\檔案分享\程式碼\GigaNexusAI\NetOps"

$saPw      = Read-Host "請輸入 sa 密碼" -AsSecureString
$prodAppPw = Read-Host "請輸入正式區 netops_prod_app 強密碼(與測試區不同,勿含單引號 ')" -AsSecureString
$prodMigPw = Read-Host "請輸入正式區 netops_prod_migrate 強密碼(與測試區不同,勿含單引號 ')" -AsSecureString

$toPlain = {
    param($s)
    $bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($s)
    try { [Runtime.InteropServices.Marshal]::PtrToStringAuto($bstr) }
    finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr) }
}

try {
    $env:SQLCMDPASSWORD          = & $toPlain $saPw
    $env:TARGET_DB               = "giganexus_gw"
    $env:NETOPS_APP_LOGIN        = "netops_prod_app"
    $env:NETOPS_MIGRATE_LOGIN    = "netops_prod_migrate"
    $env:NETOPS_APP_PASSWORD     = & $toPlain $prodAppPw
    $env:NETOPS_MIGRATE_PASSWORD = & $toPlain $prodMigPw

    Write-Host "=== 執行正式資料庫: giganexus_gw ==="
    sqlcmd -S 10.10.130.220,1433 -U sa -b -i "deploy\db\01-netops-schema.sql"
    if ($LASTEXITCODE -ne 0) { throw "執行 giganexus_gw 失敗(exit $LASTEXITCODE)" }
}
finally {
    Remove-Item Env:SQLCMDPASSWORD, Env:TARGET_DB, Env:NETOPS_APP_LOGIN, Env:NETOPS_MIGRATE_LOGIN, Env:NETOPS_APP_PASSWORD, Env:NETOPS_MIGRATE_PASSWORD -ErrorAction SilentlyContinue
}
```

### 方式 B:使用 SSMS(SQL Server Management Studio)

1. 以 `sa` 連線至 `10.10.130.220`。
2. 開啟 `deploy/db/01-netops-schema.sql`,於上方選單啟用 **查詢(Query) → SQLCMD 模式(SQLCMD Mode)**。
3. **測試兩庫**:在查詢視窗最上方暫時加入以下 `:setvar`,先對 `giganexus_gw_test` 執行,再改 `TARGET_DB` 為 `giganexus_gw_poc_test` 執行:
   ```sql
   :setvar TARGET_DB "giganexus_gw_test"
   :setvar NETOPS_APP_LOGIN "netops_app"
   :setvar NETOPS_MIGRATE_LOGIN "netops_migrate"
   :setvar NETOPS_APP_PASSWORD "<測試區強密碼>"
   :setvar NETOPS_MIGRATE_PASSWORD "<測試區強密碼>"
   ```
4. **正式庫**:改為正式區獨立帳號與不同強密碼,對 `giganexus_gw` 執行:
   ```sql
   :setvar TARGET_DB "giganexus_gw"
   :setvar NETOPS_APP_LOGIN "netops_prod_app"
   :setvar NETOPS_MIGRATE_LOGIN "netops_prod_migrate"
   :setvar NETOPS_APP_PASSWORD "<正式區強密碼>"
   :setvar NETOPS_MIGRATE_PASSWORD "<正式區強密碼>"
   ```
5. 關閉視窗並選擇**不儲存**變更。

## 4. 執行後驗證

請以剛建立的測試帳號(`netops_app` / `netops_migrate`)登入 `giganexus_gw_test`,並以正式帳號(`netops_prod_app` / `netops_prod_migrate`)登入 `giganexus_gw` 執行以下負向驗證:

1. **App 帳號不可存取 Gateway schema**:
   ```sql
   SELECT TOP 1 * FROM gw.api_route;
   -- 預期結果:錯誤「The SELECT permission was denied on the object 'api_route', database '...', schema 'gw'.」
   ```
2. **App 帳號不可存取附件服務 schema**:
   ```sql
   SELECT TOP 1 * FROM file_svc.file_object;
   -- 預期結果:錯誤「The SELECT permission was denied on the object 'file_object', database '...', schema 'file_svc'.」
   ```
3. **App 帳號不可建立資料表**:
   ```sql
   CREATE TABLE netops._perm_check (id INT);
   -- 預期結果:錯誤「CREATE TABLE permission denied in database '...'」
   ```
4. **Migrate 帳號不可在其他 schema 建表**:
   ```sql
   -- 以 netops_migrate(或 netops_prod_migrate)執行
   CREATE TABLE dbo._perm_check (id INT);
   -- 預期結果:錯誤「The specified schema name "dbo" either does not exist or you do not have permission to use it.」
   ```
5. **跨庫隔離**:以測試區 `netops_app` 嘗試連線至 `giganexus_gw`,應被拒絕登入該資料庫。
6. **重跑冪等性**:對同一個資料庫再執行一次 `01-netops-schema.sql`,應無錯誤並印出「已存在,略過建立」。
7. **DB-1 migration 後補驗(稽核不可變表)**:DB-1 建表完成後,以 app 帳號執行:
   ```sql
   UPDATE netops.incident_entry SET text = N'test' WHERE id = -1;
   DELETE FROM netops.incident_evidence WHERE id = -1;
   -- 預期結果:兩句皆回「UPDATE / DELETE permission was denied」
   ```

## 5. 密碼存放(不入版控)

- **本機開發 / 整合測試**:`netops_app` / `netops_migrate` 寫入本機 `.env`(已被 `.gitignore` 排除),不可提交。
- **主機 2(測試區)**:DB-1 提供機密設定腳本,把 `netops_app` 密碼寫入 `/srv/giganexus/netops-secrets/`(uid `1000`,權限 `400`),由 `DB_PASSWORD_FILE` 讀取。
- **主機 3(正式區)**:DB-1 提供機密設定腳本,只放 `netops_prod_app` 密碼;**`netops_prod_migrate` 不放在任何主機**,僅於開發機執行正式區 migration 時使用。
- 執行完成後請於討論串回報已完成 DB-0(並附上備份查詢結果),即可開始 DB-1。
