# Gemini 任務:AD-6 擴充 AD Agent 收集的事件範圍

> 需求方 2026-11-24 決定:新增的 Event ID 依 Claude 建議寫進計畫書,由 Gemini 實作、Claude 審查。
> **順序**:先完成 `GEMINI-PROMPT-AD-FIX.md`(!186、!187 審查修正與 AD-3 前端),再做本任務。

## 1. 先讀

- `AGENT.md`。
- **規格**:`docs/AD-AGENT-PLAN.md` **§9**(全部照做,不要重新討論)、§3.3(過濾用記憶體 `HashSet`)、§8 分批表 AD-6 列。§9 在 MR !190(分支 `origin/docs/ad-event-ids`),還沒合併時用 `git show origin/docs/ad-event-ids:docs/AD-AGENT-PLAN.md` 讀。
- 程式:`ad-agent/src/filter.rs`(過濾)、`ad-agent/src/config*.rs` 或設定檔解析處(既有開關 `include_user_logon_4624`)、`ad-agent/src/parser.rs`;`backend/src/modules/ad/core/adlog.js`(事件名稱、欄位解析);`deploy/RUNBOOK-ad.md` §7.2。

## 2. 分支

- 本機目錄 `NetOps/`。開工前 `git status`:未追蹤的 `ad-agent/`(建置輸出)、`docs/GEMINI-PROMPT-*.md`、`ts0-result.json`、`clickhouse-capacity-tool/*.docx` 不要動、不要提交;有其他未提交變更就停下回報。
- remote:`origin` = GitLab(10.10.130.123),`github` = 備份。
- `git fetch origin` → `git switch -c feature/ad-6-event-ids origin/feature/ad-3-api-reconcile`(**基底:含你審查修正後的 AD-3 後端分支**,不從前端分支開)。

## 3. 要做(§9.5)

1. **Agent 過濾**:
   - §9.2 預設收的 ID 與條件(4616 排除 `LOCAL SERVICE` / `S-1-5-19`)。
   - 4624 登入類型 10 預設收(真人帳號);類型 3 維持 `include_user_logon_4624`(預設關)。
   - 4768 改為「失敗或 `TicketEncryptionType = 0x17`」。
   - §9.3 三個開關 `include_kerberos_weak_tgs`(4769)、`include_dcsync_4662`(4662)、`include_gpo_change_5136`(5136),**預設 `false`**,條件照表;設定檔範本與安裝腳本的設定產生處一併加上(註解說明量大、要先實測)。
   - 過濾維持純函式;System / Directory Service / DNS Server 照舊全收。
2. **後端 `adlog.js`**:§9.2、§9.3 新 ID 的中文名稱、說明與關鍵欄位解析;§9.1 列出的 System / Directory Service / DNS 事件補名稱。前端若有自己的事件名稱對照表一併補(只補對照表,不改畫面)。
   - 沿用 `ad_events` 既有欄位。**需要新欄位或改 MV 時停下回報**(migration 是敏感變更,需求方決定)。
   - 補測試證明 FTP 對帳只算 v3 的 23 種,新 ID 不進對帳 `count()`。
3. **`deploy/RUNBOOK-ad.md`**:
   - 新增一節「稽核原則前提」(§9.5 第 3 點:子類別清單、4662 / 5136 的 SACL、Security Log 上限、`auditpol /get /category:*` 的預期輸出)。只寫步驟,不執行。
   - §7.2 補「量 §9.2 與各開關每小時事件量」的步驟;開關要一個一個開、量完再關。
4. **不做**:告警規則(併入 AD-5)、§9.4 不收的 ID、畫面改版、修改 `ad_events` schema。

## 4. 規則

- 不推 `develop` / `main`、不 force push、不寫入測試區或任何主機、不改其他 repo。
- 不改 `API.md`、`HANDOFF.md`、`PROJECT-MAP.md`、`IMPL-PLAN.md`、`ARCHITECTURE.md`、`AD-AGENT-PLAN.md`;要寫進文件的事列在回報。修正紀錄寫 `docs/DevelopmentProcess/NewFeatures.md`(新紀錄在最上方)。
- 測試失敗不得刪除、放寬或跳過測試。
- 規格不清楚或和程式衝突就停下回報,不自己決定。

## 5. 完成標準

- `cargo test`、`cargo clippy -- -D warnings`、腳本測試(`Test-AgentScripts.ps1`)通過;**每個新 ID、每個開關的「收 / 不收」邊界都有測試**(含 4616 排除 `LOCAL SERVICE`、4662 排除 `$` 帳號與非複寫 GUID、4769 排除 `krbtgt` 與 `$` 服務、5136 非 GPO 物件不收、4768 成功但 AES 不收)。
- `backend` typecheck、`npm test`、`npm run build` 通過;推送後 CI(含 `check:ingest-int`、`check:ad-agent`)通過。
- 測試報告 `docs/test-reports/YYYY-MM-DD-ad-6.md`(AGENT.md 格式;列出各開關預估量級與待 GSMC-DC1 實測的項目)。
- commit `feat(ad): …` / `test(ad): …` / `docs(ad): …`;推 `origin` 和 `github`。
- 開 MR → `develop`,只開不合併。描述第一行:「依賴 !184、!186、!187、!190,必須在它們之後合併;Gemini 實作,待 Claude 審查(`deploy/RUNBOOK-ad.md` 屬敏感變更)」,套 `.gitlab/merge_request_templates/Default.md`。
- 完成後 `git switch develop && git pull --ff-only`。

## 回報

分支、commit、MR 編號、測試數字、CI pipeline 編號與結果、和規格不一致或需要決定的事、要寫進文件的變更(API.md 事件清單、ARCHITECTURE D49 AD5 範圍、容量估算)。完成時通知需求方。
