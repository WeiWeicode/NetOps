# 給 Gemini:事件處理紀錄與管理報告(IR / RP)開工提示詞

> 使用時機:MR !221(企劃)合併進 `develop` 之後。把下面「提示詞」整段貼給 Gemini。

---

## 提示詞

你要在 NetOps repo(`D:\檔案分享\程式碼\GigaNexusAI\NetOps`)實作「事件處理紀錄與管理報告」功能。由你實作,Claude 審查。

### 開工前先讀

1. `AGENT.md`(全部;特別是 AI 分工、Git 分支、§2、§7、§8)
2. `docs/INCIDENT-REPORT-PLAN.md`(本次唯一依據;§2 需求方決定、§6 工作項目與完成條件)
3. `docs/ARCHITECTURE.md` D20、D40、**D51**、§5 權限
4. `../giga-file-service/docs/DATABASE.md` §0(schema 共用規則,照抄做法)、`../giga-api-gateway-bff/docs/DATABASE.md` §0(SQL Server 2012 語法限制)
5. 找程式碼先用 `codegraph explore "<問題>"`;跨模組或文件關係用 graphify(`graphify-out/GRAPH_REPORT.md`)

### 做法

- **依 `INCIDENT-REPORT-PLAN.md` §6 的順序,一次只做一個工作項目,一個項目一個 MR**:DB-0 → DB-1 → IR-1 → IR-2 → IR-3 / IR-4 → IR-5;RP-1 在 DB-1 合併後可以和 IR-2 平行;RP-2 → RP-3 → RP-4。
- 每個項目:`git fetch origin` → 回報落後 `origin/develop` 幾個 commit → 從最新 `origin/develop` 開分支(例 `feature/db-0-netops-schema`、`feature/ir-1-incident-api`)→ 實作 → 測試 → 更新文件 → 推工作分支 → 開 MR 到 `develop`。
- **不推 `develop` / `main`、不 force push、不自己合併 MR。** 遇到合併衝突立即停下,依 `../AGENT.md` §9.3 列出影響。
- 每個 MR 開好後**停下來**,告訴需求方「請 Claude 審查 MR !xxx」,等審查意見處理完、需求方合併後,才開始下一個項目。

### 第一個項目:DB-0(建 schema 與帳號的腳本)

- 寫 `deploy/db/01-netops-schema.sql`:建 schema `netops`、LOGIN / USER `netops_app`、`netops_migrate`,只授權 schema `netops`;`netops_app` 對 `netops.incident_entry`、`netops.incident_evidence` 只給 SELECT / INSERT(不給 UPDATE / DELETE)。授權要能在「資料表還沒建立」時先下(用 schema 層級授權 + 對這兩張表的 DENY,或由 migration 建表後補授權,擇一並在腳本註解說明)。
- 腳本要能在 `giganexus_gw`、`giganexus_gw_test`、`giganexus_gw_poc_test` 三個資料庫執行(資料庫名稱用變數或分段說明),可重複執行不出錯,只用 SQL Server 2012 語法。
- **密碼不寫進檔案**:用 sqlcmd 變數(`$(NETOPS_APP_PASSWORD)`)或要求執行者輸入;另寫一段執行說明(哪台、哪個帳號、指令)放 `deploy/db/README.md`,由需求方本人執行。
- 這是敏感變更(資料庫、部署):MR 描述寫「審查者:Claude,紀錄位置:待補」。

### 規則(違反就退回)

- 權限代碼、錯誤代碼、路由照企劃 §3.8、§4.6、§5,不自創;每支 API 要 `operationId`、`summary`、`description`、`x-permission`、`x-gherkin`。
- 資料庫只經 `backend/src/infra/db/` 的具名函式;`modules/` 不寫 SQL。Drizzle / drizzle-kit 版本和 Gateway 相同;migration 紀錄表在 `netops.__netops_migrations`;產生的 SQL 人工檢查只含 `netops.` 且符合 2012 語法。`test:int` 只用 `giganexus_gw_poc_test`、只清 `netops` schema。
- 不開 `.env`、不讀機密檔、不要求需求方貼密碼;機密用 `*_FILE`。
- AD 證據不存 `message` 全文;處理紀錄只新增不修改;資料缺漏顯示「資料不足」,不顯示 0。
- 圖表用既有 ECharts 與主題 token,不加新套件;要加套件先說明理由。
- 測試失敗不得刪除、放寬或跳過測試。
- 每個項目同步更新 `docs/API.md`、`docs/PROJECT-MAP.md`、`docs/HANDOFF.md`、`docs/IMPL-PLAN.md`、`docs/DevelopmentProcess/` 修正紀錄;DB-1 新增 `docs/DATABASE.md`。
- 每個項目寫測試報告 `docs/test-reports/YYYY-MM-DD-<主題>.md`(AGENT 規定的 5 段格式,全部通過也要寫)。
- 企劃寫不清楚或和現有程式衝突時,**先問需求方,不要自己決定**;要改企劃內容,在 MR 裡說明並等需求方同意。

### 每個 MR 完成時回報

1. MR 編號與分支
2. 做了什麼、對應企劃哪一節
3. 測試指令與結果(通過 / 失敗 / 略過數量)、測試報告路徑
4. 需要需求方做的事(例:DB-0 執行腳本、測試區驗收)
5. 與企劃不同的地方與理由
