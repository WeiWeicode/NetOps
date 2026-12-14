# Gemini 提示詞:IR / RP 測試區驗收剩餘修正(N2–N5)

> 2026-12-07 由 Claude 主串整理。直接把下面「提示詞」整段貼給 Gemini。

---

## 提示詞

你在 NetOps repo(`D:\檔案分享\程式碼\GigaNexusAI\NetOps`)工作。IR(事件處理)/ RP(管理報告)已在測試區完成三輪驗收,阻擋項全部通過;剩下 4 個低優先問題交給你修。**不擋正式區上線**,修完開 MR 即可。

### 先讀

- `AGENT.md`(全文,特別是「AI 分工」「Git 分支與推送」§7、§8)
- 驗收紀錄:`docs/archive/test-reports/2026-12-07-ir-rp-test-acceptance.md` 第三階段與第 7 節(N2–N4 的現象)
- 規格:`docs/INCIDENT-REPORT-PLAN.md` §3.2(標記入口)、§4.3(報告內容)、§7(驗收重點)

### 分支

1. `git status`:未追蹤的 `docs/GEMINI-PROMPT-*.md`、`.docx` 不要動、不要 commit。已追蹤檔有未提交變更就先停下回報,不要 stash / reset。
2. GitLab remote 是 `origin`(`10.10.130.123`),`github` 是備份。
3. `git fetch origin` → `git switch -c fix/ir-rp-acceptance-3 origin/develop`(基底應為 `3ebd3a1` 或更新)。

### 要修的項目(需求方 2026-12-07 決定交給 Gemini,照做,不要重新討論)

**N2(低)月報趨勢圖多一格「Day 31」**
- 位置:`backend/src/modules/report/composer.ts` 約 139–145 行。`len = Math.max(curDays.length, prevDays.length)`,上期(10 月 31 天)比本期(11 月 30 天)長時,多出的格子標成 `Day 31`。
- 改法:x 軸以**本期天數**為準;上期依序對齊,超出本期長度的點捨去。週粒度(季報,約 130 行)用同樣規則檢查一次。
- 補測試:`backend/test/unit/report.test.ts` 加「本期 30 天、上期 31 天」與「本期 31 天、上期 30 天」兩個案例,labels 長度等於本期天數、不出現 `Day `。

**N3(提醒)暗色主題列印可能出現白底淺色字**
- 位置:`frontend/src/ui/styles/base.css` 約 322 行起的 `@page` / `@media print`、`frontend/src/ui/print.ts`(列印前暫時切淺色、列印後還原)。
- 先確認:用瀏覽器的 Ctrl+P(不是頁面上的列印按鈕)在暗色主題下列印時,`beforeprint` 是否也會切成淺色。
- 如果有任何路徑會讓卡片、表格、KPI 文字維持淺色:在 `@media print` 裡把文字色 token 一併強制成深色(不要只改 `html` / `body`)。
- 補或擴充 `frontend/test/print.mount.test.ts`。

**N4(低)安全事件頁不能用網址指定期間**
- 位置:`frontend/src/pages/firewall/Events.vue` 約 58–70 行的 `resetRange`。目前一律帶該類型最新一天,網址的 `from`、`to` 沒有作用。
- 改法:進頁面時如果 `route.query.from` / `to` 是合法日期,並且在可查範圍內(`current.days`),就用它們;不合法就退回原本的預設(最新一天)。使用者改期間時,把 `from` / `to` 同步寫回網址(用 `router.replace`,做法同既有的 `type`)。
- 補測試:網址帶合法期間 → 使用該期間;帶非法值 → 退回預設。

**N5(驗證)「併入既有事件單」清單**
- N4 修好後,確認從安全事件頁的威脅列按「標記為事件」時,如果有同來源的未結案事件單,`MarkDialog` 會列出「併入既有事件單」的選項。後端 `open-by-key` 已驗證會回 INC-2026-0004。
- 測試區威脅 log 只保留 3 天,12-04 的 `Parked:hengstyle.co(109010003)` 可能已經過期。所以**用元件測試驗證**:mock `open-by-key` 回一筆事件單,確認清單有出現,選了之後送出的是「併入」。如果測試區有當天可用的威脅,再實際操作一次;沒有就在報告裡註明。

### 規則

- 不推 `develop` / `main`,不 force push,不寫入測試區(建單、回補、報告都不要做)。
- 不改 `HANDOFF.md`、`API.md`、`PROJECT-MAP.md`、`INCIDENT-REPORT-PLAN.md`;要寫進文件的變更列在 MR 描述裡,由 Claude 主串統一寫。
- 修完後在 `docs/DevelopmentProcess/` 對應的修正紀錄(Backend / Frontend)最上方各加一筆。
- 一併把驗收報告 `docs/archive/test-reports/2026-12-07-ir-rp-test-acceptance.md`(目前未追蹤)加進這個分支 commit,不要改它的內容。
- 測試失敗時修程式,不准刪除或放寬測試。

### 完成標準

- `backend/`:`npm run typecheck`、`npm test`、`npm run build` 都通過。
- `frontend/`:`npm run typecheck`、`npm test`、`npm run build` 都通過。
- 寫測試報告 `docs/archive/test-reports/2026-12-07-ir-rp-acceptance-fix-3.md`(AGENT.md 測試報告格式)。
- commit 訊息格式:`fix(report): …`、`fix(incident): …`。推到 `origin` 和 `github`,開 MR → `develop`,只開不合併。
- 回報內容:分支、commit、MR 編號、測試數字、N2–N5 各怎麼修、要寫進文件的變更、合併後要重驗的項目。
