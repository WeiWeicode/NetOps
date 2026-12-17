# IR / RP IR-1(事件單後端 API):測試報告

## 1. 環境

- 分支:`feature/ir-1-incident-api`(自 `origin/develop` `3133a20` 開出;含 MR !225 審查修正 M1、M2、S1、S2 與建議 1–2,見 `docs/archive/reviews/2026-12-04-ir-1-incident-api.md`)
- 部署區:本機開發機(Windows,Node v24);本機無 `backend/.env` 故未直連 `10.10.130.220` 執行 `test:db-int`
- 執行指令(皆於 `backend/` 目錄):
  1. `npm run typecheck`
  2. `npm run db:check-2012`
  3. `npm test`
  4. `npm run build`
  5. `npx tsx --test test/unit/app.test.ts test/unit/incident.test.ts`

## 2. 結果

| 項目 | 通過 | 失敗 | 略過 | 備註 |
| --- | --- | --- | --- | --- |
| `npm run typecheck` | 1 | 0 | 0 | `tsc -p tsconfig.json --noEmit` 通過 |
| `npm run db:check-2012` | 1 | 0 | 0 | 0 項 SQL Server 2012 或 schema 越界違規 |
| `npm test`(後端單元測試) | 728 | 0 | 0 | 188 suites(審查修正後重跑 `app.test.ts` + `incident.test.ts` 19/19 通過,含 M1 站內連結驗證、M2 AD 巢狀 `message` 遞迴清除、S2 日期與來源篩選驗證、建議 1 內網 `dstIp` 排除) |
| `npm run build` | 1 | 0 | 0 | `tsc -p tsconfig.build.json` 通過 |
| `test:db-int`(`db.int.test.ts` + `incident.int.test.ts` SQL Server 實機整合測試) | 4 | 0 | 0 | 2026-12-04 需求方開發機對 `giganexus_gw_poc_test` 實測 **4/4 通過**(10 筆並行建單取號、樂觀鎖 409、`open-by-key`、自動轉 `investigating`、日曆 `threatCount: null` 與 `netops_app` 防竄改拒絕);MR !225 已於複審 #1544 通過並合併 |

## 3. 失敗項目

無。

## 4. 可能問題

1. **SQL Server 2012 並行取號與實機 SQL 尚待開發機 `test:db-int` 驗證**:`backend/test/integration/incident.int.test.ts` 包含 10 筆並行建單(`UPDLOCK + HOLDLOCK`)、實機 `ROWVERSION` 衝突 409、`open-by-key`、`addEntry` 自動轉 `investigating`、日曆 `threatCount: null` 與 `stats`,須由需求方於開發機以 `NETOPS_TEST_DB_NAME=giganexus_gw_poc_test` 執行 `npm run test:db-int` 實測。
2. **`GET /v1/incidents/stats` 權限代碼**:企劃 §3.8 寫 `netops.incident.read 或 netops.report.read`,但 Gateway OpenAPI `x-permission` 為單一字串(且 `app.test.ts` 驗證 `x-permission` 須為單一已宣告代碼),故先宣告為 `netops.incident.read`(待 IR-5 `gateway-rbac.yaml` 讓 `netops-admin` 與 `netops-viewer` 同時擁有 `netops.incident.read` 即可滿足報告與事件頁兩處存取)。
3. **非連線 SQL 錯誤回應遮蔽**:`infra/db/incidents.ts` 遇非連線 SQL 錯誤時原樣拋出成 500,由 Fastify 統一錯誤處理回 `INTERNAL_ERROR` 不外露 SQL 細節(符合 DB-1 審查建議 2)。

## 5. 建議的處理項目

1. **請 Claude 審查 IR-1 MR**(及 Gateway MR !40 `docs/netops-schema-note`)。
2. **合併後開發機實跑**:於 `backend/` 執行 `npm run test:db-int`(對 `giganexus_gw_poc_test`)驗證 10 筆並行建單取號、樂觀鎖 409 與 `netops_app` 防竄改拒絕。
3. **合併後接續 IR-2**(事件處理頁)或與 **RP-1**(每日統計)平行開發。
