# Gemini 任務:修正你審查 !186、!187 提出的項目,接著做 AD-3 前端

> 需求方 2026-11-24 決定:你(Gemini)審查 !186、!187 提出的修正由你自己修,修完接著做 AD-3 前端;下午由 Claude 審查。
> 完整待修清單(檔案、行號、建議)在 `docs/HANDOFF.md`「Gemini 審查 !186、!187」一節(分支 `origin/docs/handoff-20261124-ad`,用 `git show origin/docs/handoff-20261124-ad:docs/HANDOFF.md` 讀)。

## 0. 共通規則

- 先讀 `AGENT.md`。本機目錄 `NetOps/`;remote `origin` = GitLab(10.10.130.123),`github` = 備份。
- 開工前 `git status`:未追蹤的 `ad-agent/`(建置輸出)、`docs/GEMINI-PROMPT-*.md`、`ts0-result.json`、`clickhouse-capacity-tool/*.docx` 不要動、不要提交;有其他未提交變更就停下回報,不 stash / reset。
- **三個分支是堆疊的**:`feature/ad-1-collector-ingest`(!184)← `feature/ad-2-rust-agent`(!186)← `feature/ad-3-api-reconcile`(!187)。下層的修正用 **merge** 帶到上層,**不 rebase、不 force push**。merge 有衝突就停下,照 `../AGENT.md` §9.3 回報,不自行解。
- 不推 `develop` / `main`;不寫入測試區或任何主機;不改其他 repo。
- 不改 `API.md`、`HANDOFF.md`、`PROJECT-MAP.md`、`IMPL-PLAN.md`、`ARCHITECTURE.md`、`AD-AGENT-PLAN.md`;要寫進文件的事列在回報。修正紀錄寫在 `docs/DevelopmentProcess/`(後端 `BackendCorrection.md`、前端 `FrontendCorrection.md`,新紀錄加在最上方)。
- 測試失敗不得刪除、放寬或跳過測試;修程式本身。每個修正都要補測試。
- commit 訊息 `fix(ad): …`(一件事一個 commit),推 `origin` 和 `github`;MR 描述補一段「Gemini 審查修正」列出項目與 commit。

## 1. 修 !186(AD-2)

```
git fetch origin
git switch feature/ad-2-rust-agent
git pull --ff-only
```

- M1:`ad-agent/scripts/Install-NetOpsAdAgent.ps1` `Register-AdAgentService` 升級分支改用 CIM `Win32_Service.Change`(驗證 `ReturnValue -eq 0`),或把 `$bin` 的 `"` 跳脫為 `\"`;`Test-AgentScripts.ps1` 補測試(路徑含空白)。
- M2:`ad-agent/src/winlog.rs` `log_info` 的 `newest_record_id` 改用反向 `EvtQuery` 讀最新 1 筆的 `EventRecordID`(或至少在 `detect_reset` 觸發前用它二次確認);補單元測試(覆寫中途的假資料不得觸發世代 +1)。
- M3:`ad-agent/src/agent.rs` `collect`:整批被過濾、且還沒追到 `newest_record_id`(或讀滿)時把 `next_collect_ms` 設成 `now_ms` 立即接續;補測試。
- L1:`deploy/RUNBOOK-ad.md` §7.2 第 5 步事件名稱改為 `agent_service_stopped`。
- L3:`docs/test-reports/2026-11-23-ad-2.md` §4、§5「`watermarks()` 回 `{}`」改標已由 `9ed7a9c`、`ad71a82` 解決。
- L2 不改(等 GSMC-DC1 實測)。
- 驗證:`cargo test`、`cargo clippy -- -D warnings`、腳本測試(`Test-AgentScripts.ps1`)全過。
- 推送後確認 !186 的 CI 通過。

## 2. 修 !187(AD-3)

```
git switch feature/ad-3-api-reconcile
git pull --ff-only
git merge origin/feature/ad-2-rust-agent
```

- M1:`backend/src/ingest/ad-backfill.ts`、`backend/src/ingest/ad-epoch.ts` 的 `Math.min(...)` / `Math.max(...)` 改 `for` 迴圈;補 20 萬筆以上的測試。
- M2:`backend/src/modules/ad/source.ts` `createChAdSource` / `backend/src/infra/clickhouse/ad-reader.ts` `adWhere`:`computer` 用 `dcKey()` 正規化(SQL 端可 `upper(computer)`)、`dcDomain` 轉小寫,和 ftp 來源行為一致;補測試(`gsmc-dc1`、`GSMC-DC1.gsmc.com.tw`、大寫網域)。查詢條件一律用 `query_params`,不拼 SQL。
- L1:`backend/src/modules/ad/routes.ts` `dcDomain` `maxLength` 128 → 253。
- L2:`createChAdSource.overview` 改用 `hours` 的不重複日期算天數,不再呼叫 `reader.days()`。
- L3:`backend/src/modules/ai/service.ts` 無 AD 事件提示依 `NETOPS_AD_SOURCE` 調整措辭。
- 驗證:backend `npm run typecheck`、`npm test`、`npm run build`;推送後確認 !187 的 CI(含 `check:ingest-int` 真 ClickHouse 整合測試)通過。

## 3. 接著做 AD-3 前端

修完 §2、CI 通過後,照 `docs/GEMINI-PROMPT-AD3-FE.md` 做前端:分支從**修正後的** `origin/feature/ad-3-api-reconcile` 開 `feature/ad-3-frontend`。規格以後端程式為準(M2 修正後,DC 篩選大小寫與網域後段都可以)。

## 回報(給需求方,下午轉給 Claude 審查)

1. 修正:每項對應的 commit、測試數字(cargo / clippy / 腳本 / backend unit)、!186 與 !187 的 CI pipeline 編號與結果。
2. 前端:分支、commit、MR 編號、測試數字、截圖、和規格不一致的地方。
3. 要寫進文件的變更、需要需求方決定的事。
