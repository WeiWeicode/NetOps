# 給 Gemini:AO-2 AD 目錄快照接收與寫入開工提示詞

> 使用時機:本 MR 合併進 `develop` 之後。**MR !292(AO-1 Agent)不必先合併**:資料格式從它的分支讀,receiver 用 fixture 測。把下面「提示詞」整段貼給 Gemini。
> 需求方 2026-12-10 決定:AO-2 由 Gemini 做、Claude 審查(企劃 §11 Q18)。

---

## 提示詞

你要在 NetOps repo(`D:\檔案分享\程式碼\GigaNexusAI\NetOps`)實作 AO-2「AD 目錄快照接收與寫入」。由你實作,Claude 審查。

### 開工前先讀

1. `AGENT.md`(全部;特別是 AI 分工、Git 分支、§2 D51 例外、§7.2、§8)
2. `docs/AD-OBJECT-VPN-PLAN.md`(本次唯一依據):§4.2–4.3(Agent 送什麼)、**§5.1–5.2**(接收規則 1–6、資料表)、§8(API、錯誤代碼)、§10、§11 Q16–Q18
3. AO-1 的資料格式(在 `origin/feature/ao-1-agent-directory`,用 `git show` 讀,不要切過去改):
   - `ad-agent/src/directory/payload.rs`(型別)
   - `ad-agent/tests/fixtures/directory-payload.json`(範例;複製一份到 backend 測試目錄使用)
   - `ad-agent/src/directory.rs` 的心跳 `directory` 欄位與 `directoryResync` 回應
4. 現有程式:`backend/src/ad-receiver/`(`app.ts`、`payload.ts`、`tokens.ts`)、`backend/src/infra/redis/ad-receiver.ts`、`backend/src/infra/db/`(`schema.ts`、`migrate.ts`、`sql2012-guard.ts`、`vpn-sessions.ts` 當寫法範本)、`backend/drizzle.config.ts`、`deploy/db/README.md`
5. `docs/DATABASE.md`、`../giga-api-gateway-bff/docs/DATABASE.md` §0(SQL Server 2012 語法限制)
6. 找程式碼先用 `codegraph explore "<問題>"`

### 範圍(企劃 §9 AO-2)

1. **receiver**:`POST /ad/v1/directory`,照 §5.1 規則 1–6 做(解 gzip 並限制解壓後大小、白名單再過濾、Token 網域必須等於 payload `domain`、同一 `runId` + `segment` 重送冪等、寫 Redis Stream `netops:ad:dir` TTL 2 天)。心跳接受新的 `directory` 欄位;有「立即同步」旗標時,心跳回應帶 `directoryResync: true`。
2. **migration**(`backend/db/migrations`,Drizzle):§5.2 五張表 `ad_object`、`ad_group_member`、`ad_object_change`、`ad_vpn_group`、`ad_sync_run`,只在 schema `netops`。`ad_object` 含 `lockout_at`、`account_expires_at`(Q16)。`ad_object_change` 只新增(`netops_app` 不給 UPDATE / DELETE,比照 IR 的做法)。只用 SQL Server 2012 語法,產生的 SQL 人工檢查。
3. **`netops-api` 背景寫入工作**:讀 Stream;同一個 `runId` **收齊所有分段才在一個交易內套用**,逾時沒收齊整批丟棄;增量 upsert、群組成員差異寫 `ad_object_change`;完整快照比對刪除,**物件數比上次少超過門檻(預設 20%,可設定)時不標刪除、只記警告**;寫 `ad_sync_run`。
4. **API**:`GET /ad/directory-status`(各網域同步狀態)、`POST /ad/directory-resyncs`(冷卻 5 分鐘,429 帶 `details.retryAfter`)。其他 §8 API 屬 AO-3 / AO-4,這次不做。

### 建議拆 MR(一個 MR 一件事,依序)

1. `feature/ao-2a-directory-schema`:migration + `infra/db` 具名函式 + 單元 / 整合測試。**敏感變更**,MR 描述第一行寫「合併前必須先套 migration」,審查者:Claude。
2. `feature/ao-2b-directory-receiver`:receiver + Redis。
3. `feature/ao-2c-directory-writer`:寫入工作 + 兩支 API + 權限節點(`deploy/gateway-rbac.yaml` 屬敏感,審查者:Claude)。

每個 MR:`git fetch origin` → 回報落後 `origin/develop` 幾個 commit → 從最新 `origin/develop`(或上一批分支,堆疊時在 MR 寫明合併順序)開分支 → 實作 → 測試 → 推 `origin` 和 `github` → 開 MR 到 `develop` → **停下來**告訴需求方「請 Claude 審查 MR !xxx」。

### 規則(違反就退回)

- 不推 `develop` / `main`、不 force push、不自己合併。遇到衝突立即停下,依 `../AGENT.md` §9.3 列出影響。
- **migration 只寫不套**:不在任何資料庫執行 `db:migrate`;`test:int` 只用 `giganexus_gw_poc_test`、只清 `netops` schema。
- 資料庫只經 `backend/src/infra/db/` 具名函式;Redis 只經 `infra/redis`;`modules/` 不寫 SQL、不組 Redis 鍵。
- 不讀 / 不存白名單以外的屬性;**不在日誌印出物件內容**(姓名、部門、說明),只記筆數與 `runId`。
- 權限代碼、錯誤代碼照企劃 §8(`NETOPS_AD_DIRECTORY_NOT_SYNCED` 424 等),新增前對 Gateway `docs/`;每支 API 要 `operationId`、`summary`、`description`、`x-permission`、`x-gherkin`。
- 不開 `.env`、不讀機密檔;機密用 `*_FILE`。
- 測試失敗不得刪除、放寬或跳過測試。
- 每個 MR 同步更新 `docs/API.md`、`docs/DATABASE.md`、`docs/PROJECT-MAP.md`、`docs/DevelopmentProcess/` 修正紀錄;寫測試報告 `docs/test-reports/YYYY-MM-DD-<主題>.md`(AGENT 規定 5 段格式)。
- 企劃寫不清楚或和現有程式衝突時,**先問需求方,不要自己決定**。

### 每個 MR 完成時回報

1. MR 編號與分支、依賴與合併順序
2. 做了什麼、對應企劃哪一節
3. 測試指令與結果(通過 / 失敗 / 略過數量)、測試報告路徑
4. migration 摘要(表、欄位、索引、授權),要需求方做的事
5. 與企劃不同的地方與理由
