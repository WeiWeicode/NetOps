# 審查紀錄:DB-1 Drizzle 資料庫存取層(MR !224)

- 審查者:Claude,2026-12-04(GitLab MR !224 留言 #1527)
- 範圍:`feature/db-1-netops-db`(`d28f729`)對 `origin/develop`
- 結論:**需修改後再合併**(1 項必改、2 項應改,其餘為建議)

## 做得好的地方

- baseline migration 用 `IF OBJECT_ID` / `sys.indexes` / `sys.foreign_keys` 保護,已有表時只寫紀錄;`netops_app_role` 不存在時 `RAISERROR` 失敗,不靜默略過(AGENT §5)。
- 紀錄表在 `netops.__netops_migrations`、不接 CI、migrate 帳號不放主機,和企劃 §6 一致;`drizzle-kit push` 明文禁止。
- `withDb` 延遲連線、斷線自動重連、連線失敗轉 424 `NETOPS_DB_UNAVAILABLE`,不回 5xx;連線逾時上限 5 秒。
- 正式區明文 `NETOPS_DB_PASSWORD` 在 `config.ts` 和 `deploy-prod` 都擋;CI `unset NETOPS_DB_*`,連線目標只認 `netops.env`。
- 整合測試涵蓋從零建表、baseline 冪等、`gw.*` 被拒、`incident_entry` / `incident_evidence` UPDATE / DELETE 被拒。
- 主機前提已確認:主機 2、3 都有 `netops_db_password`(uid 1000、400),`netops.env` 的 `NETOPS_DB_*` 正確(主機 2 `giganexus_gw_test` / `netops_app`,主機 3 `giganexus_gw` / `netops_prod_app`),CI 新增的 `test -f` 檢查會通過。

## 必改

**M1 `mssql` 12.7.14 → 11.0.2、移除 `tedious` 20.3.9 override:影響既有 SmartIT 比對,MR 沒寫**

降版理由成立(`drizzle-orm@1.0.0-rc.4` 的 peer 是 `mssql ^11.0.1`,和 Gateway 相同),但這會讓 **AV-1 SmartIT / NaNa 比對**(`infra/mssql/smartit.ts`,TLS 加密連 SQL Server 2019)改跑在 `tedious` 18.6.2。這是既有功能、會跟著 develop → main 上正式區。請:
1. MR 描述「影響範圍」寫明:降版原因(Drizzle peer)、受影響的 SmartIT 比對、`tedious` 20 → 18。
2. 測試報告加一項「合併上測試區後,IP 對照表頁按『立即比對』,`GET /api/netops/ip-name-smartit-status` 的 `lastError` 為 null」,並註明**這項通過前不可把 develop 合併到 main**。
3. `@types/mssql` 9.1.11 底下還帶一份 `tedious` 20.3.9(只是型別相依,不會執行),可以不管;說明一下即可。

## 應改

**S1 整合測試的資料庫限制改成白名單**:`db.int.test.ts` 目前只擋 `giganexus_gw_test`、`giganexus_gw` 與 `NETOPS_DB_NAME`。這支測試會清空 `netops` schema,請改成 `NETOPS_TEST_DB_NAME` **必須等於** `giganexus_gw_poc_test`,其他值一律拋錯(企劃 §3.6「`test:int` 只用 `giganexus_gw_poc_test`」)。

**S2 424 要留下原因**:`toDbUnavailableError` 把原始錯誤丟掉了。`ELOGIN`(密碼錯、帳號被鎖)和網路斷線都回同一個 424,日後很難判斷。請在 `withDb` 轉 424 前用 `app.log.warn` 記 `err.code` 與 `err.message`(mssql 的錯誤訊息不含密碼;不要記 config 物件),或把 logger 傳進 `createNetOpsDbClient`。

## 建議(不擋合併)

1. `loadNetOpsDb`:測試區設了 `NETOPS_DB_HOST` 但密碼檔讀不到時只發 warning 回 null。CI 已經擋缺檔,影響小;若要一致可比照正式區直接啟動失敗(AGENT §6「缺必要設定啟動失敗」)。
2. `withDb` 遇到非連線錯誤(例如權限被拒 `EREQUEST`)會原樣拋出成 500;IR-1 實作時,寫入被 DENY 屬於程式錯誤,500 合理,但記得不要把 SQL 錯誤訊息回給前端。
3. `docs/DATABASE.md` 註明表數是 **10 張**(我之前在 MR !223 描述與對話裡寫成 11 張,是我的筆誤,以 10 張為準)。

## 合併後(需求方 / Gemini)

- 開發機以 `netops_migrate` 對 `giganexus_gw_poc_test` 跑 `npm run test:db-int`,再對 `giganexus_gw_test` 跑 `npm run db:migrate`(baseline,應只寫紀錄);正式庫的 baseline 等 develop → main 前再以 `netops_prod_migrate` 執行。
- 補跑 DB-0 README §4 驗證 7(app 帳號 UPDATE / DELETE 被拒),整合測試已涵蓋,可記錄結果即可。
