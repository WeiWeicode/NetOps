# Gemini 任務:修正 VPN 測試區驗收發現的畫面問題

> 來源:驗收報告 `docs/archive/test-reports/2026-12-09-vpn-test-acceptance.md`(MR !274;未合併時用 `git show origin/docs/vpn-test-acceptance:docs/archive/test-reports/2026-12-09-vpn-test-acceptance.md` 讀)§4、§6。需求方 2026-12-09 指派 Gemini 修正,完成後由 Claude 審查。
> 全部是前端 / 匯出顯示問題,**不改 API 介面、不改資料表、不寫 migration**。

## 0. 共通規則

- 本機目錄 `NetOps/`,先讀 `AGENT.md`。開工前 `git status`:未追蹤的 `ad-agent/`、`docs/GEMINI-PROMPT-*.md`、`docs/reviews/*`、`ts0-result.json`、`clickhouse-capacity-tool/*.docx` 不要動、不要提交;有其他未提交變更就停下回報。
- remote:`origin` = GitLab(10.10.130.123),`github` = 備份。
- `git fetch origin` → `git switch -c fix/vpn-acceptance-fixes origin/develop`。
- 不推 `develop` / `main`、不 force push、不寫入主機、不改其他 repo;不改 `API.md`、`HANDOFF.md`、`PROJECT-MAP.md`、`IMPL-PLAN.md`、`ARCHITECTURE.md`、`DATABASE.md`、`VPN-REPORT-PLAN.md`。修正紀錄寫 `docs/DevelopmentProcess/FrontendCorrection.md`(動到後端再加 `BackendCorrection.md`;新紀錄在最上方)。
- 測試失敗不得刪除、放寬或跳過;**每項修正補測試**(`frontend/test/vpn*.test.ts`、`backend/test/unit/vpn*.test.ts`)。commit `fix(vpn): …`,一件事一個 commit,推 `origin` 和 `github`,開 MR 到 `develop`,確認 pipeline 成功。MR 描述列出下面各項編號與 commit,並附修正前後截圖或說明(PDF 頁數)。

## 1. 「資料不完整提醒」沒有說明文字(驗收 §4-1,Medium)

- 原因(主討論串已查):`frontend/src/ui/components/GAlert.vue` **沒有 `description` prop**,內容要放在預設 slot。`frontend/src/pages/firewall/Vpn.vue` 約 180 行的 `vpn-incomplete-alert` 用 `:description="incompleteNotice"`,所以文字被丟掉(網頁和 PDF 都一樣)。
- 改成 slot:`<GAlert ...>{{ incompleteNotice }}</GAlert>`。
- 同樣錯誤:`frontend/src/components/vpn/VpnOverviewTab.vue` 約 284 行 `vpn-g10-error` 一併改。搜尋 `frontend/src/components/vpn/`、`pages/firewall/Vpn.vue` 其他 `GAlert` 有沒有 `description`,都改。**不要改 `GAlert.vue` 本身**(共用元件)。其他模組(signatures、policies 等)若也有 `GAlert` + `description`,只列在 MR 描述,不修。
- 測試:mount 測試確認提醒文字出現(例如含「未定案」「缺漏」)。

## 2. PDF 列印 4 頁,規格 A4 橫式 1~2 頁(§4-2,Medium)

- 總覽按「列印 / 存 PDF」目前第 1 頁只有指標卡、第 3 頁幾乎空白。調整 `Vpn.vue` / `VpnOverviewTab.vue` 的 `@media print`:圖表區改成列印時 2 欄格線、固定圖高(ECharts 列印前 `resize`,沿用 `ui/print.ts` 既有做法)、只在必要處 `break-inside: avoid`,不要每張卡都強制換頁。
- 目標:測試區 7 天資料下 **1~2 頁**,不含個人明細(G2 名單、G6 照舊 `.no-print`)。
- 用 Chrome 列印預覽確認頁數,MR 描述寫頁數。

## 3. 圖表與 Excel 小瑕疵(§4-3、§4-6,Low)

圖表選項在 `frontend/src/components/vpn/vpnCharts.ts`:
1. **G5 熱力圖**(`buildG5HeatmapOption`):色階圖例(visualMap)蓋到 X 軸時刻 → 調整 grid bottom 或 visualMap 位置;**沒有資料時顯示灰色棋盤** → 無資料改顯示空狀態(`GEmpty` 或 ECharts `graphic` 文字「所選期間沒有資料」),不畫格子。
2. **G4 同時在線**(`buildG4ConcurrentOption`):12-08 23:30 附近出現一段值 0 的短線(連到 12-09 前有斷點的地方)。查明是資料點補 0 還是缺漏日斷點處理(企劃:缺漏日以斷點顯示、不補 0),修正後缺漏處不畫線、不畫 0。
3. **G9 成功 vs 失敗**(`buildG9SuccessFailOption`):圖例「失敗(Portal)」被截斷 → 圖例改可換行或縮短 / 調整 grid。
4. **Excel 摘要工作表**第 4、5 列說明被欄寬截斷 → 說明欄設寬度或 `wrapText`。Excel 產生程式用 CodeGraph 查 `export.xlsx` / `WorkbookWriter`。

## 4. 「平均每次時長」標註不含目前在線(§4-4,Low)

- Excel「每人統計」與畫面相關欄位(人員排行等,用 CodeGraph 查「平均」欄位)欄名或表頭說明加註「不含目前在線」。**計算規則不改**。

## 5. 不做

- 驗收 §4-5 姓名 / 部門空白(等 Gateway 查詢 API,Q5)、§4-7 即時數字變動(預期行為)、§5 未驗項目:不處理。
- VP-6(AI kind `vpn`、審查保留的 4 個 Low、文件整合)不在這次範圍。

## 6. 完成回報

回報:MR 編號、各項 commit、測試結果(`npm test` 前後端)、PDF 頁數、截圖位置;有做不到或判斷不同的地方寫明理由,交需求方決定。
