# Gemini 任務:修正 AD 測試區驗收發現的項目

> 來源:驗收報告 `docs/test-reports/2026-11-24-ad-acceptance.md`(MR !194;未合併時用 `git show origin/docs/ad-acceptance-20261124:docs/test-reports/2026-11-24-ad-acceptance.md` 讀)§3、§5。需求方 2026-11-24 指派 Gemini 修正,完成後由 Claude 審查。

## 0. 共通規則

- 本機目錄 `NetOps/`,先讀 `AGENT.md`。開工前 `git status`:未追蹤的 `ad-agent/`、`docs/GEMINI-PROMPT-*.md`、`ts0-result.json`、`clickhouse-capacity-tool/*.docx` 不要動、不要提交;有其他未提交變更就停下回報。
- remote:`origin` = GitLab(10.10.130.123),`github` = 備份。
- `git fetch origin` → `git switch -c fix/ad-acceptance-fixes origin/develop`。
- 不推 `develop` / `main`、不 force push、不寫入主機、不改其他 repo;不改 `API.md`、`HANDOFF.md`、`PROJECT-MAP.md`、`IMPL-PLAN.md`、`ARCHITECTURE.md`、`AD-AGENT-PLAN.md`。修正紀錄寫 `docs/DevelopmentProcess/`(新紀錄在最上方)。
- 測試失敗不得刪除、放寬或跳過;每項修正補測試。commit `fix(ad): …` / `docs(ad): …`,一件事一個 commit,推 `origin` 和 `github`。

## 1. `deploy/RUNBOOK-ad.md` §8.1 切換 `NETOPS_AD_SOURCE` 的步驟寫錯(Medium,敏感變更)

- 主機環境檔路徑改為 **`/srv/giganexus/deploy/netops.env`**(測試區,即 CI 的 `NETOPS_ENV_FILE`);原寫的 `/srv/giga-netops/test/.env` 不存在,照做會在主機多建一個沒人讀的檔。
- 套用方式改為:**在 `netops.env` 加(或改)`NETOPS_AD_SOURCE=clickhouse` 一行 → 在 GitLab 重跑最近一次 develop pipeline 的 `deploy-api-test`**;日誌要看到 `OK   netops-pa 沒有變更,沿用原容器`。刪掉現有的手動 `docker compose ... up -d --no-deps netops-api` 指令(手動執行少了 CI 設的 `IMAGE_TAG`,會落回 `netops-api:dev`)。
- 改回 ftp 的步驟同樣寫法(刪掉該行或改 `ftp` → 重跑 `deploy-api-test`)。
- 正式區一併寫:主機 3 的 `/srv/giganexus/deploy/netops.env`,套用要等下一次 `deploy-prod`(或由 Maintainer 重跑 main pipeline 的 `deploy-prod`);註明會不會重建 `netops-pa` 以 CI 日誌為準。
- 全文搜尋 RUNBOOK-ad 其他地方是否還有 `/srv/giga-netops/` 或不帶 `IMAGE_TAG` 的手動 `up` 指令,一併修。只寫步驟,不執行。

## 2. 防火牆「FTP Log 檔案」頁移除「AD 事件」列

- 需求方 2026-11-24 決定:防火牆 › FTP Log 檔案頁(`/netops/firewall/files`)「每日自動同步」表格**不顯示「AD 事件」那一列**;AD 的 FTP log 只在「AD 網域 › FTP Log 檔案」看。
- 先確認這張表的資料來源(後端 `backend/src/modules/ftp/daily-sync.ts` 的 `categories` 含 `key: 'ad'`)。**優先只改前端**(該頁過濾掉 `key === 'ad'`)。如果 AD 頁也依賴同一份資料,前端過濾不可影響 AD 頁。若判斷必須改後端,停下回報,不要自己改。
- 補前端測試:防火牆頁不出現「AD 事件」列;AD 頁不受影響。

## 3. ftp 來源下的資料來源徽章(Low)

- 現況:`NETOPS_AD_SOURCE=ftp` 時,AD 明細每列的徽章都顯示「FTP 補寫」,但這些列是直接讀 FTP 檔,不是補寫進 ClickHouse,語意誤導。
- 改為:**回應頂層 `source === 'ftp'` 時不顯示這個徽章**;`clickhouse` 來源時照舊(`agent` →「即時」、`ftp` →「FTP 補寫」)。
- 補 mount 測試(兩種來源各一)。

## 4. 不做

- 事件名稱表擴充(System 7036、1、37、DNS 3150、目錄服務 3041 等):需求方還沒決定,不在本次。
- 補漏流程實測、AD-2 實測。

## 5. 完成標準

- frontend `npm run typecheck`、`npm test`、`npm run build` 通過;動到後端時 backend `npm run typecheck`、`npm test`。
- 推送後分支與 MR pipeline 成功(`check:frontend` 若失敗,看是否為已知偶發,寫進回報)。
- 開 MR → `develop`,只開不合併。描述第一行:「`deploy/RUNBOOK-ad.md` 屬敏感變更,待 Claude 審查」,套 `.gitlab/merge_request_templates/Default.md`,列出三項與對應 commit。
- 完成後 `git switch develop && git pull --ff-only`。

## 回報

分支、每項 commit、測試數字、pipeline 編號與結果、和本提示不一致或需要決定的事。完成後通知需求方,由 Claude 審查。
