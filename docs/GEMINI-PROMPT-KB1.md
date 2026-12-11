# 給 Gemini:KB-1 KB 目錄 + 標記與事件(不含派送)

> 需求方 2026-12-11 決定:KB(Windows 更新)先做 KB-1 + 標記與事件,派送相關(KB-2 Agent 工作通道、KB-4 安裝、KB-5 移除)維持暫停;Gemini 做、Claude 審查。**等 AO 驗收修正那份做完再貼這份**(同一個 repo,避免同時改)。

---

## 提示詞

你要在 NetOps repo(`D:\檔案分享\程式碼\GigaNexusAI\NetOps`,本機原目錄,不開 worktree)實作 Windows 更新 **KB 目錄**(需求 2-1-1 ~ 2-1-4,不含派送)。由你實作,Claude 審查。

### 先讀
1. `AGENT.md`(全部;特別是 §2 D51、§7.2 分層、§8)
2. `docs/WINUPDATE-KB-PLAN.md`(本次依據):§0、§1、**§3**(微軟資料來源)、**§5**(資料表)、**§6.1**(KB 目錄)、**§6.2**(標記與事件)、§9(權限與 API)、§11(Q9、Q10、Q11 已定案)
3. 現有程式(先用 `codegraph explore "<問題>"`):
   - SmartIT 端點與 Windows 更新合規:`backend/src/modules/endpoints/{winupdate,service,routes}.ts`、`backend/src/infra/mssql/smartit-endpoints.ts`、前端 `frontend/src/pages/smartit/WinUpdate.vue`
   - 微軟 release health(已在用):`backend/src/infra/ms-release-health.ts`、`modules/endpoints/known-issues.ts`
   - SQL Server 存取與 migration 寫法:`backend/src/infra/db/{schema,ad-directory,vpn-sessions}.ts`、`backend/db/migrations/`、`docs/DATABASE.md`、`../giga-api-gateway-bff/docs/DATABASE.md` §0(SQL Server 2012 限制)
   - 事件單來源:`backend/src/modules/incident/sources.ts`

### 需求方決定(照做,不要重新討論)

- 2026-12-11:**WSUS 暫不納管(KB-0 不做),先用現有資料規劃**:資料來源只有 SmartIT(唯讀)、MSRC、Windows release health。企劃 §0、§1、§3、§5、§6.1 寫「以 WSUS 為主」的部分,這次一律改以 SmartIT 為主;派送(KB-2 ~ KB-5)維持暫停。
- 請在 `docs/WINUPDATE-KB-PLAN.md` 開頭狀態與 §10 記錄這個決定(KB-0 暫停、KB-1 改以 SmartIT + MSRC 為資料來源),放在 1a 的 MR。

### 範圍(這次做)

1. **微軟資料**:新增 `backend/src/infra/ms-update-catalog.ts` 讀 MSRC Security Update Guide API(`https://api.msrc.microsoft.com/cvrf/v3.0`,公開,不需金鑰):每月 CVE、嚴重度、修補 KB、受影響產品。連不到時沿用上一次資料並標「資料日期」,不回 5xx(同 release health 的做法);有逾時與回應大小上限。每天排程更新一次 + 手動 `POST /kb-catalog-refreshes`(冷卻 10 分鐘)。
2. **資料表(migration,只寫不套)**:`kb_item`(KB 主檔:KB、標題、分類、發布日、適用產品、取代關係(有資料才填)、CVE 數、最高嚴重度、說明連結、來源、最後更新)、`kb_status`、`kb_status_history`(只能新增,`netops_app` 不給 UPDATE / DELETE,比照 `ad_object_change`)。**這次不建** `kb_endpoint_state`、`kb_rollout*`、`ad_agent_job`(屬 WSUS / 派送)。只用 SQL Server 2012 語法。
3. **KB 目錄分頁**(「SmartIT 端點資訊 › Windows 更新合規」新增分頁「KB 目錄」,§6.1):
   - KB 來源:SmartIT 端點上出現過的 KB + MSRC 當月與前 3 個月的 KB。
   - 安裝分布以 **SmartIT** 推算(這次沒有 WSUS 資料):每個 KB 已裝台數、依 OS 版本的分布、點數字看電腦清單(跳 SmartIT 端點明細)。「需要未裝」只對 MSRC 標示適用的產品 / OS 版本計算,畫面註明「依 SmartIT 安裝紀錄推算」。**不做任何 WSUS 相關功能**(需求方 2026-12-11:WSUS 暫不納管,只用現有資料),WSUS 指標卡與欄位都不放。
   - 清單:KB、標題、分類、發布日、CVE / 嚴重度、已裝 / 推算需要台數、已知問題、公司狀態;篩選、排序、CSV 匯出(上限 10,000、公式防護沿用 `shared/csv.ts`)。
   - KB 明細抽屜:微軟資訊、OS 分布、已知問題(release health)、狀態歷程。
   - Windows 7 電腦列在「停止支援」區(Q9)。
4. **標記與事件(§6.2)**:公司狀態「新發布 / 觀察中 / 核准 / 暫緩 / 撤回 / 不適用 / 已取代」;改狀態 `PUT /kbs/{kb}/status`(帶 `version` 樂觀鎖,暫緩必填原因、可設有效到),寫 `kb_status_history`。**這次沒有派送,狀態不會影響 WSUS**,畫面在「核准 / 暫緩 / 撤回」旁註明「目前只記錄,派送功能上線後才會作用」。新 LCU 自動進「觀察中」(Q11);事件單:IR 來源新增 `winupdate`、key 類型 `kb`,「開始觀察」可勾選建立事件單;之後狀態變更與微軟已知問題新增自動寫入事件單時間軸。
5. **API(§9,只做這次範圍)**:`GET /kbs`、`/kbs/{kb}`、`/kbs/export`、`/kbs/{kb}/endpoints`、`/kbs/{kb}/history`、`PUT /kbs/{kb}/status`、`POST /kb-catalog-refreshes`。派送相關 API(`/kb-rollouts*`、`/ad-agent-jobs`)不做。

### 權限(注意,企劃代碼要改)
- 企劃 §9 寫的 `netops.kb.read` / `netops.kb.write` **已被知識庫使用**(`docs/API.md` 權限表),不能重用。改用 `netops.kb-catalog.read`、`netops.kb-catalog.write`(新增前對 Gateway `docs/` 命名規則)。
- 節點:KB 目錄分頁沿用 `netops.winupdate-page.read` 並 includes `netops.kb-catalog.read`;按鈕 `netops.winupdate-kb.mark`(改狀態 / 標記)includes `netops.kb-catalog.write`;只給 `netops-admin`。`deploy/gateway-rbac.yaml` 屬敏感變更。
- 錯誤代碼草案:`NETOPS_KB_NOT_FOUND`(404)、`NETOPS_KB_CATALOG_UNAVAILABLE`(424),登記在 `docs/API.md`。

### 分支與 MR(堆疊)
1. `feature/kb-1a-schema-msrc`(從最新 `origin/develop`):migration + `infra/db` 具名函式 + `infra/ms-update-catalog.ts` + 測試。**敏感變更**,MR 描述第一行寫「合併前必須先套 migration」,審查者:Claude。
2. `feature/kb-1b-catalog-api`(從 1a 開):目錄 / 狀態 API、排程、事件單來源、RBAC。
3. `feature/kb-1c-catalog-page`(從 1b 開):前端「KB 目錄」分頁與抽屜。
- 三個 MR 都只推 `origin`(GitLab;GitHub 只同步 develop / main)、開到 `develop`、只開不合併,描述寫依賴與合併順序;三個都開好後停下,告訴需求方「請 Claude 審查 !a、!b、!c」。

### 規則(違反就退回)
- **migration 只寫不套**:不在任何資料庫執行 `db:migrate`;`test:db-int` 只用 `giganexus_gw_poc_test`(需求方執行)。
- 不推 `develop` / `main`、不 force push、不自己合併;遇到衝突停下,依 `../AGENT.md` §9.3 列出影響。
- 資料只經 `infra/*` 具名函式;SmartIT 唯讀;MSRC 只送 GET、不帶任何公司資料;查詢都要有上限。
- 個資:日誌不印電腦使用者姓名;新 API 要 `operationId`、`summary`、`description`、`x-permission`、`x-audit-level`、`x-gherkin`。
- 前端沿用既有元件,非同步載入各自有 seq 防護,明暗主題正常,加掛載測試。
- 測試失敗不得刪除、放寬或跳過;MSRC 用 fixture 測(含連不到、逾時、格式錯誤)。
- 每個 MR 更新 `docs/API.md`、`docs/DATABASE.md`、`docs/PROJECT-MAP.md`、`docs/DevelopmentProcess/` 修正紀錄;寫測試報告 `docs/test-reports/YYYY-MM-DD-kb-1.md`。
- 企劃寫不清楚或和現有程式衝突時,先問需求方,不要自己決定。

### 回報
1. 三個 MR 編號、分支、合併順序
2. 做了什麼、對應企劃哪一節
3. 測試指令與結果(通過 / 失敗 / 略過)、測試報告路徑
4. migration 摘要(表、欄位、索引、授權)與需求方要做的事
5. 新增 API、權限代碼、錯誤代碼、環境變數
6. 與企劃不同的地方與理由、需要需求方決定的事
