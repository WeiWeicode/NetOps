# Gemini 任務:修正 Claude 審查 !269(VP-3)、!270(VP-4)、!271(VP-5)提出的項目

> 審查紀錄:`docs/archive/reviews/2026-12-09-vp3-5-claude-review.md`(MR 合併前用 `git show origin/docs/review-vp3-5-20261209:docs/archive/reviews/2026-12-09-vp3-5-claude-review.md` 讀)。項目編號(V3-M1 等)與行號以該紀錄為準,先讀完再動手。
> **Medium 全部要修**;Low 除 V3-L5、V4-L4 外一併修。

## 主討論串決定(照做,不要重新討論)

- **Excel 匯出只接受 `from`、`to`**(企劃 §5.5):後端 `export.xlsx` 移除 `account`、`machine`、`region`、`endReason` 參數;前端匯出鈕只帶期間,並在按鈕旁顯示匯出期間(V3-L2、V4-M1)。
- **匿名失敗清單不回原文**:`/v1/vpn/failures` 不回 `description`、`error`、`auth`,改回 `reason` 分類碼(依 `eventId`、`stage`、`error` 白名單映射,例如 `bad-credential`、`auth-other`;未知一律 `other`);原文只在 `/v1/vpn/failure-details`(V3-M1)。
- **一般 API 期間上限**:先實測 1 年範圍耗時;若任一支超過 8 秒,把 `overview`、`people`、`sessions`、`session-events`、`timeline`、`failures`、`failure-details` 的期間上限改為 **92 天**(錯誤碼沿用 `NETOPS_VPN_RANGE_EXCEEDED`),年度改看管理報告年報與 Excel;Excel 維持 366 天。實測數字寫進 MR 描述(V3-M4)。
- **VPN 缺漏不併入總缺漏清單**:`missingDays` / `prevMissingDays` 只含 PA、AD;VPN 只在 `missingBySource.vpn`。**不改資料表**(V5-M1)。
- **定案後自動重新產生未發布草稿**;已發布報告一律不動(V5-M3)。

## 0. 共通規則

- 本機目錄 `NetOps/`,先讀 `AGENT.md`。開工前 `git status`:未追蹤的 `ad-agent/`、`docs/GEMINI-PROMPT-*.md`、`docs/reviews/*`、`ts0-result.json`、`clickhouse-capacity-tool/*.docx` 不要動、不要提交;有其他未提交變更就停下回報。
- remote:`origin` = GitLab,`github` = 備份。下層修正用 **merge** 帶到上層,不 rebase、不 force push;merge 衝突就停下照 `../AGENT.md` §9.3 回報。
- 不推 `develop` / `main`、不寫入主機、不改其他 repo、**不寫 migration**;不改 `API.md`、`HANDOFF.md`、`PROJECT-MAP.md`、`IMPL-PLAN.md`、`ARCHITECTURE.md`、`DATABASE.md`、`VPN-REPORT-PLAN.md`、`deploy/db/*.sql`。修正紀錄寫 `docs/DevelopmentProcess/`。
- 測試失敗不得刪除、放寬或跳過;**每項修正補測試**。commit `fix(vpn): …` / `fix(report): …`,一件事一個 commit,推 `origin` 和 `github`,確認三個 MR 的 pipeline 都成功;各 MR 描述補「Claude 審查修正」一段,列出項目編號與 commit。

## 1. 修 !269(`feature/vpn-vp3-api`)

```
git fetch origin
git switch feature/vpn-vp3-api
git pull --ff-only
git merge origin/feature/vpn-vp2-sessions
```

(先把 VP-2 最新修正(`5fe13f2`、`00a4919`)帶進來,確認已包含;已包含就是 no-op。)

- **V3-M1**:照上面決定;補測試「`description` 含帳號的假資料,`/failures` 回應 JSON 不出現該帳號」。
- **V3-M2**:`meta.failuresUnavailable`,Excel 摘要工作表加註;補測試。
- **V3-M3**:Excel 改 `ExcelJS.stream.xlsx.WorkbookWriter`;連線明細上限(例如 100,000 筆,超過回 422 `NETOPS_VPN_EXPORT_TOO_LARGE`);`sessions` 改 SQL 分頁 + 今天即時資料合併,不整段載入;補大量資料測試(例如 5 萬筆連線)並在 MR 寫耗時與記憶體。
- **V3-M4**:照上面決定。
- **V3-L1**:同時在線改在 15 分鐘桶邊界取樣。
- **V3-L2**:照上面決定(移除匯出篩選)。
- **V3-L3**:`/days` 對外只回分類碼或固定訊息。
- **V3-L4**:`meta` 註明 `open` 連線不計時數。
- 驗證:backend `npm run typecheck`、`npm test`、`npm run build`。

## 2. 修 !270(`feature/vpn-vp4-ui`)

```
git switch feature/vpn-vp4-ui
git pull --ff-only
git merge feature/vpn-vp3-api
```

- **V4-M1**:匯出只帶期間,顯示匯出期間。
- **V4-M2**:補測試:G6、在線名單鈕、開事件單鈕容器帶 `no-print`;無 personal 權限進失敗分頁只呼叫 `failures`、不呼叫 `failureDetails`。
- **V4-L1**:G10 載入失敗顯示提示。
- **V4-L2**:各 `load*` 加請求序號,丟棄過期回應。
- **V4-L3**:連線紀錄、時間軸、登入失敗分頁根節點加 `no-print`。
- 配合 V3-M1:失敗清單匿名版顯示 `reason` 分類(中文標籤);配合 V3-M4:若一般 API 改 92 天上限,期間選項「今年 / 去年」與超過 92 天的自訂期間在非匯出分頁要先擋並提示「年度請看管理報告年報或匯出 Excel」。
- 驗證:frontend `npm run typecheck`、`npm test`、`npm run build`。

## 3. 修 !271(`feature/vpn-vp5-report`)

```
git switch feature/vpn-vp5-report
git pull --ff-only
git merge feature/vpn-vp4-ui
```

- **V5-M1**:`missingDays` 只含 PA / AD;`reports.ts` 的 `.slice(0,400)` 改成不切壞 JSON(超過時只存前段完整日期並在陣列最後加 `"…"`,讀回時能解析);補測試(年報 365 個缺漏日)。
- **V5-M2**:VPN 來源 `retentionDays = config.vpn.gpTtlDays`;補測試。
- **V5-M3**:`onDayFinalized` 重算後,重新產生含該日的**未發布**草稿(週 / 月 / 季 / 年),已發布不動;補測試。
- **V5-M4**:`onDayFinalized` 失敗可補算(記錄待重試日,或每小時檢查 final 但每日統計未以 final 資料計算的日子);補測試。
- **V5-L1**:R10 標籤改「失敗來源 IP 數(約)」。
- **V5-L2**:`countDistinctUsers` 失敗補 `warn`,內容標示近似值。
- **V5-L3**:年報 R6 標籤用「N月」。
- **V5-L4**:只改 `backend/src/infra/db/reports.ts` 註解加 yearly。
- 驗證:backend 與 frontend `npm run typecheck`、`npm test`、`npm run build`。

## 回報

每項對應的 commit;三個 MR 的 pipeline 編號與結果、測試數字;V3-M3 / V3-M4 的實測耗時與是否改成 92 天上限;新增的錯誤碼;待寫入文件的內容;無法照做或需要決定的事。全部完成後切回 `develop` 並 `git pull --ff-only origin develop`。完成後通知需求方,由 Claude 複審。
