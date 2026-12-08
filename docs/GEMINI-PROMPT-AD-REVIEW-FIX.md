# Gemini 任務:修正 Claude 審查 !189(AD-3 前端)、!191(AD-6)提出的項目

> 審查紀錄:`docs/reviews/2026-11-24-ad-gemini-fix-fe-ad6.md`(MR !192,分支 `origin/docs/review-ad-20261124`;未合併時用 `git show origin/docs/review-ad-20261124:docs/reviews/2026-11-24-ad-gemini-fix-fe-ad6.md` 讀)。行號以該紀錄為準,先讀完再動手。
> !186、!187 的修正審查通過,**不用改**。

## 需求方 2026-11-24 決定(照做,不要重新討論)

- **AD-6 M3**:「需要注意」(`is_issue`)**只留高風險 ID**:4697、4698、4699、4700、4701、4702、4719、4765、4766、4780、4616、1100、1104、4662、5136、4706、4707、4716、4713、4739(加上原本就有的 1102、4625、4740、4771、`ACCOUNT_CHANGES`、System 104 / 7045 與弱加密 4768 / 4769 規則)。4723、4742、4730、4734、4758、4735、4737、4755 **只記錄、不算需要注意**;群組異動涉及特權群組時照既有 `privileged` 規則。
- **AD-6 M4**:**接受**既有事件解析的改變(4768 成功 `reason` 空白、帳號異動 `target` 優先「目標帳戶名稱」、4624 `reason`「登入類型 N」)。要補 4768 成功、4624 的新舊比對測試,並在 `docs/test-reports/2026-11-24-ad-6.md` 列為「已知行為變更(需求方 2026-11-24 接受)」。

## 0. 共通規則

- 本機目錄 `NetOps/`,先讀 `AGENT.md`。開工前 `git status`:未追蹤的 `ad-agent/`、`docs/GEMINI-PROMPT-*.md`、`ts0-result.json`、`clickhouse-capacity-tool/*.docx` 不要動、不要提交;有其他未提交變更就停下回報。
- remote:`origin` = GitLab,`github` = 備份。下層修正用 **merge** 帶到上層,不 rebase、不 force push;merge 衝突就停下照 `../AGENT.md` §9.3 回報。
- 不推 `develop` / `main`、不寫入主機、不改其他 repo;不改 `API.md`、`HANDOFF.md`、`PROJECT-MAP.md`、`IMPL-PLAN.md`、`ARCHITECTURE.md`、`AD-AGENT-PLAN.md`。修正紀錄寫 `docs/DevelopmentProcess/`。
- 測試失敗不得刪除、放寬或跳過;每項修正補測試。commit `fix(ad): …`,一件事一個 commit,推 `origin` 和 `github`,確認 MR pipeline 成功,MR 描述補「Claude 審查修正」一段列出項目與 commit。

## 1. 修 !189(`feature/ad-3-frontend`)

```
git fetch origin
git switch feature/ad-3-frontend
git pull --ff-only
```

- **M1**(`frontend/src/composables/adReconcile.ts`):載入時發現的已完成工作只顯示結果,**不自動重新對帳**;只有本頁觀察到 `queued` / `running` → `done` 的工作才自動 `runDay`。重新對帳失敗要顯示在該日(不得 `.catch(() => undefined)` 吞掉)。補測試:進頁面時已有 `done` 工作 → 不呼叫 `POST /ad/reconciliations`。
- **M2**(`frontend/test/ad3.mount.test.ts`):匯出 422 斷言錯誤碼 `NETOPS_EXPORT_TOO_LARGE` 與顯示文字;409 三種錯誤碼同樣斷言內容。
- **Low 1–6** 一併修(審查紀錄 !189 Low 節):`day` 為空不重新對帳、補漏輪詢加進行中保護;503 時 `GAlert` / `GEmpty` 二選一;`GSourceBadge` 在表格內不加 `role="status"`、同步 `viz-types.ts` 型別;Search 的 DC 下拉補進網址帶入的值;`isClickHouseUnavailable` 改看錯誤碼;刪除測試報告裡的暫時字句。
- 驗證:frontend `npm run typecheck`、`npm test`、`npm run build`。

## 2. 修 !191(`feature/ad-6-event-ids`)

```
git switch feature/ad-6-event-ids
git pull --ff-only
git merge origin/feature/ad-3-frontend
```

(先把修好的 !189 merge 進來,前端事件名稱才不會和 !189 衝突;MR 描述的依賴改成「!184、!186、!187、!189、!190」。)

- **M1**:前端明細查詢顯示 System / Directory_Service / DNS_Server 事件名稱:`frontend/src/api/ad.ts` 型別補 `channelEvents`,`frontend/src/pages/ad/Search.vue` 的 `evName` 改用 `channelEvents[channel]?.[eventId]`(Security 照舊);mock 一併補;補測試。
- **M2**:`backend/src/modules/ad/routes.ts` `GET /v1/ad/days` 的 OpenAPI 描述補 `channelEvents`,`x-gherkin` 加「而且 回應含 channelEvents」。
- **M3**:照上面需求方決定調整 `SECURITY_ISSUE_IDS`;補測試(4723、4742、群組屬性變更不是 issue;高風險 ID 是 issue)。
- **M4**:照上面需求方決定補測試與報告。
- **M5**:`deploy/RUNBOOK-ad.md` §9.3 Security Log 上限改為 GPO `4194240` KB、`wevtutil sl Security /ms:4293918720`,註明「請 IT 在 DC 確認實際可設的最大值」。
- **B2 測試**(`backend/test/unit/ad.test.ts`):加斷言「舊 `SECURITY_EVENTS`、`ACCOUNT_CHANGES` 的**值**逐一相等,只允許明列例外(4723 名稱,需求方規格)」。
- **Low 1–5**:RUNBOOK §9.1 子類別表補 4776(Credential Validation)、4704(Authorization Policy Change);`toEvent` 的 ID 條件加 `channel === 'Security'`;補真實英文與中文 5136 全文解析測試;`filter.rs` 補 `"0x00000017"`、4662 大寫 GUID 與 `%{...}` 測試;測試報告註明 4769 另排除 `krbtgt/<REALM>`。
- 驗證:`cargo test`、`cargo clippy --all-targets -- -D warnings`、`Test-AgentScripts.ps1`;backend `npm run typecheck`、`npm test`、`npm run build`;frontend `npm run typecheck`、`npm test`。

## 回報

每項對應的 commit、測試數字、兩個 MR 的 pipeline 編號與結果、無法照做或需要決定的事。完成後通知需求方,由 Claude 複審。
