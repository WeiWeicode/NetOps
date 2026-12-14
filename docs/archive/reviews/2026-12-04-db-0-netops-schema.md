# 審查紀錄:DB-0 NetOps schema 與帳號腳本(MR !222)

- 審查者:Claude(Opus 5.5),2026-12-04
- 範圍:`feature/db-0-netops-schema`(`aa85392`)對 `origin/develop`:`deploy/db/01-netops-schema.sql`、`deploy/db/README.md`、文件與測試報告
- 對照:`docs/INCIDENT-REPORT-PLAN.md` §3.6 / §6、ARCHITECTURE D51、`giga-file-service/file-api/db/dba/01`、`04-create-prod-schema.sql`
- 結論:**需修改後再合併**(1 項必改、1 項應改,其餘為建議)

## 做得好的地方

- 只授權 schema `netops`、migrate 不進 `db_ddladmin`,和附件服務做法一致。
- 冪等:LOGIN 已存在不改密碼、USER / ROLE / 授權重跑不出錯;`TARGET_DB` 白名單、登入名稱禁用清單、`QUOTENAME` 與單引號跳脫都有。
- 密碼不入檔:環境變數 + `SQLCMDPASSWORD`,`finally` 清除;腳本不 PRINT 密碼。
- `incident_entry` / `incident_evidence` 的 DENY 策略說明清楚(物件不存在不能 DENY → DB-1 migration 補下)。

## 必改

**M1 正式庫必須用獨立帳號(不是選用)**

`10.10.130.220` 同一個執行個體同時有 `giganexus_gw_test` 與 `giganexus_gw`。若三個庫都用 `netops_app`,放在**主機 2(測試區)機密檔裡的密碼可以直接讀寫正式庫的 `netops.*`**。附件服務的前例是強制分開(`04-create-prod-schema.sql`:「測試區帳號不能進正式庫」)。這是企劃 §3.6 寫得不夠清楚(我的疏漏),請在本 MR 一併修正:

1. 腳本加檢查:`TARGET_DB = giganexus_gw` 時,若該 LOGIN 在 `giganexus_gw_test` 或 `giganexus_gw_poc_test` 已有對應 USER(比對 `sid`,不只比名稱)就 `RAISERROR` 中止;反之,對測試庫執行時,若該 LOGIN 在 `giganexus_gw` 已有 USER 也中止。這樣不管名稱怎麼取都擋得住。
2. README 預設:測試兩庫用 `netops_app` / `netops_migrate`,正式庫用 `netops_prod_app` / `netops_prod_migrate`,密碼不同;方式 A 的迴圈**只跑兩個測試庫**,正式庫拆成獨立一段、另外輸入密碼。
3. 企劃 `docs/INCIDENT-REPORT-PLAN.md` §3.6「帳號」列改成上述命名,並註明正式庫帳號分開。
4. 補一句:`netops_prod_migrate` 比照 `file_prod_migrate`,只在開發機跑正式區 migration 時使用,**不放在任何主機**。

## 應改

**S1 USER 已存在時確認它對應的 LOGIN 正確**

`CREATE USER … FOR LOGIN` 只在 USER 不存在時執行;USER 已存在(例如曾把正式庫還原到測試庫,帶進別的 SID)時只改 `DEFAULT_SCHEMA`,不會發現 USER 對應到別的 LOGIN。請比對 `sys.database_principals.sid` 與 `SUSER_SID(@login)`,不一致就中止並提示,不要自動 `ALTER USER … WITH LOGIN`(由需求方判斷)。

## 建議(不擋合併)

1. **重跑時仍要給密碼變數**:sqlcmd 遇到未定義的 `$(NETOPS_APP_PASSWORD)` 會直接報錯,`LIKE N'$(%)'` 的檢查其實不會走到。README 註明「LOGIN 已存在時密碼變數仍需設定,值不會被使用」即可。
2. **備份確認給查詢**:README §1 要求確認每日備份,補一段查 `msdb.dbo.backupset` 各庫最後一次完整備份時間的 SQL。
3. **驗證補兩項**:以 migrate 帳號 `CREATE TABLE dbo._perm_check (id INT)` 應被拒;以 app 帳號 `SELECT TOP 1 * FROM file_svc.file_object` 應被拒。
4. 明寫 `CHECK_EXPIRATION = OFF`(目前是預設值),避免之後有人以為漏寫而打開,導致服務帳號密碼到期斷線。
5. `sp_addrolemember` 在 2012 可用;要換成 `ALTER ROLE … ADD MEMBER` 也可以(2012 已支援),不強制。

## 給 DB-1 的提醒(本 MR 不用改)

- migration 補 DENY 前先檢查 `DATABASE_PRINCIPAL_ID(N'netops_app_role')`;不存在要**失敗並說明先跑 DB-0**,不可靜默略過(AGENT §5)。
- `test:int` 清空 `netops` 後重建表,DENY 會跟著消失;確認 migration 每次建表都重下,並有一個整合測試用 app 帳號 UPDATE `incident_entry` 必須被拒。
- 確認 Drizzle MSSQL migrator 不會嘗試 `CREATE SCHEMA`(migrate 帳號沒有建 schema 權限,也不該有)。

## 測試報告

`docs/archive/test-reports/2026-12-04-db-0-netops-schema.md` 格式符合;實機執行標為略過是正確的。M1 修正後請補一次 sql2012-guard 結果。
