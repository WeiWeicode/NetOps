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

## 2. 帳號與權限設計

| 帳號 / 角色 | 用途 | 權限範圍 |
| --- | --- | --- |
| `netops_migrate` | DB-1 以後執行 Drizzle migration | 資料庫層 `CREATE TABLE` + `CONTROL ON SCHEMA::[netops]`(**不加入 `db_ddladmin`**,無法更動 `gw.*` / `file_svc.*`) |
| `netops_app_role` | 應用程式最小權限角色 | `SELECT, INSERT, UPDATE, DELETE ON SCHEMA::[netops]`,對 `netops.incident_entry` 與 `netops.incident_evidence` 另設 `DENY UPDATE, DELETE` |
| `netops_app` | `netops-api` 執行期連線帳號 | 加入 `netops_app_role`;不能改資料表結構、不能存取 `gw.*` 或 `file_svc.*` |

- **正式區帳號隔離(選用建議)**:企劃預設三個庫皆使用 `netops_app` / `netops_migrate`。若希望比照 `giga-file-service` 讓測試區帳號無法連進正式庫 `giganexus_gw`,在執行 `giganexus_gw` 時可將 `NETOPS_APP_LOGIN` / `NETOPS_MIGRATE_LOGIN` 改設為 `netops_prod_app` / `netops_prod_migrate` 並設定不同強密碼。
- **稽核防竄改(`incident_entry` / `incident_evidence`)**:因 SQL Server 不允許對尚未建立的資料表下 OBJECT 層級 `DENY`,DB-0 首次執行時這兩張表尚未存在,腳本會先印出提示;DB-1 初始 migration(以 `netops_migrate` 執行)於建表後會補下 `DENY UPDATE, DELETE`,之後若重跑 `01-netops-schema.sql` 亦會冪等確認 `DENY` 存在。

## 3. 執行方式

密碼**不寫進任何檔案**;請避免在密碼中使用單引號 `'` 或 `$(`(避免 T-SQL / sqlcmd 語法衝突)。

### 方式 A:在可連線至 `10.10.130.220` 的機器使用 PowerShell + `sqlcmd`(建議)

此方式以隱藏輸入讀入密碼並放入暫時環境變數(`sqlcmd` 會自動解析 `$(VAR)`),密碼不會出現在指令列參數或歷史紀錄中,結束後立即清除。

```powershell
# 1. 切換到 NetOps repo 根目錄
Set-Location "D:\檔案分享\程式碼\GigaNexusAI\NetOps"

# 2. 隱藏輸入密碼(只留於目前工作階段記憶體,執行完立即清除)
$saPw  = Read-Host "請輸入 sa 密碼" -AsSecureString
$appPw = Read-Host "請輸入 netops_app 強密碼(勿含單引號 ')" -AsSecureString
$migPw = Read-Host "請輸入 netops_migrate 強密碼(勿含單引號 ')" -AsSecureString

$toPlain = {
    param($s)
    $bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($s)
    try { [Runtime.InteropServices.Marshal]::PtrToStringAuto($bstr) }
    finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr) }
}

try {
    $env:SQLCMDPASSWORD         = & $toPlain $saPw
    $env:NETOPS_APP_LOGIN       = "netops_app"
    $env:NETOPS_MIGRATE_LOGIN   = "netops_migrate"
    $env:NETOPS_APP_PASSWORD    = & $toPlain $appPw
    $env:NETOPS_MIGRATE_PASSWORD = & $toPlain $migPw

    # 3. 依序對三個資料庫執行(可重複執行,不會覆蓋既有 LOGIN 密碼)
    foreach ($db in @("giganexus_gw_test", "giganexus_gw_poc_test", "giganexus_gw")) {
        $env:TARGET_DB = $db
        Write-Host "=== 執行資料庫: $db ==="
        sqlcmd -S 10.10.130.220,1433 -U sa -b -i "deploy\db\01-netops-schema.sql"
        if ($LASTEXITCODE -ne 0) { throw "執行 $db 失敗(exit $LASTEXITCODE)" }
    }
}
finally {
    Remove-Item Env:SQLCMDPASSWORD, Env:TARGET_DB, Env:NETOPS_APP_LOGIN, Env:NETOPS_MIGRATE_LOGIN, Env:NETOPS_APP_PASSWORD, Env:NETOPS_MIGRATE_PASSWORD -ErrorAction SilentlyContinue
}
```

> 若正式區 `giganexus_gw` 要改用獨立帳號(`netops_prod_app` / `netops_prod_migrate`),請把 `giganexus_gw` 拆開單獨跑一次並重新輸入正式區強密碼。

### 方式 B:使用 SSMS(SQL Server Management Studio)

1. 以 `sa` 連線至 `10.10.130.220`。
2. 開啟 `deploy/db/01-netops-schema.sql`,於上方選單啟用 **查詢(Query) → SQLCMD 模式(SQLCMD Mode)**。
3. 在查詢視窗**最上方暫時加入**以下 `:setvar`(執行完**不要存檔**):
   ```sql
   :setvar TARGET_DB "giganexus_gw_test"
   :setvar NETOPS_APP_LOGIN "netops_app"
   :setvar NETOPS_MIGRATE_LOGIN "netops_migrate"
   :setvar NETOPS_APP_PASSWORD "<強密碼>"
   :setvar NETOPS_MIGRATE_PASSWORD "<強密碼>"
   ```
4. 執行後,將 `TARGET_DB` 依序改為 `giganexus_gw_poc_test`、`giganexus_gw` 再各執行一次。
5. 關閉視窗並選擇**不儲存**變更。

## 4. 執行後驗證

請以剛建立的 `netops_app` 登入 `giganexus_gw_test`(及其他兩庫)執行以下確認:

1. **不可存取 Gateway schema**:
   ```sql
   SELECT TOP 1 * FROM gw.api_route;
   -- 預期結果:錯誤「The SELECT permission was denied on the object 'api_route', database '...', schema 'gw'.」
   ```
2. **不可建立資料表**:
   ```sql
   CREATE TABLE netops._perm_check (id INT);
   -- 預期結果:錯誤「CREATE TABLE permission denied in database '...'」
   ```
3. **重跑冪等性**:對同一個資料庫再執行一次 `01-netops-schema.sql`,應無錯誤並印出「已存在,略過建立」。
4. **DB-1 migration 後補驗(稽核不可變表)**:DB-1 建表完成後,以 `netops_app` 執行:
   ```sql
   UPDATE netops.incident_entry SET text = N'test' WHERE id = -1;
   DELETE FROM netops.incident_evidence WHERE id = -1;
   -- 預期結果:兩句皆回「UPDATE / DELETE permission was denied」
   ```

## 5. 密碼存放(不入版控)

- **本機開發 / 整合測試**:寫入本機 `.env`(已被 `.gitignore` 排除),不可提交。
- **主機 2(測試區)與主機 3(正式區)**:將於 DB-1 提供機密設定腳本,把密碼寫入 `/srv/giganexus/netops-secrets/`(uid `1000`,權限 `400`),由 `DB_PASSWORD_FILE` 讀取。
- 執行完成後請於討論串回報需求方已完成 DB-0(並告知是否確認每日備份、正式區是否另開帳號),即可開始 DB-1。
