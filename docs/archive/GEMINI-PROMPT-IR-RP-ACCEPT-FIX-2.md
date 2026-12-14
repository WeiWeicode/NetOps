# Gemini 提示詞:IR / RP 驗收第 5 輪修正(B11、N6)

> 2026-12-07 由 Claude 主串整理。把下面「提示詞」那一節整段貼給 Gemini。

---

## 提示詞

你在 NetOps repo(`D:\檔案分享\程式碼\GigaNexusAI\NetOps`)工作。IR / RP 測試區驗收還剩 2 個前端小問題,請在同一個分支修完並開 MR。兩項都不擋正式區上線。

### 先讀

- `AGENT.md`(「AI 分工」「Git 分支與推送」、§7、§8)
- 驗收紀錄 `docs/archive/test-reports/2026-12-07-ir-rp-test-acceptance.md` §5、§6
- 規格 `docs/INCIDENT-REPORT-PLAN.md` §3.9(時間線)、§4.3 R7、§4.8

### 分支

1. `git status`:未追蹤的 `docs/GEMINI-PROMPT-*.md`、`.docx` 不要動。驗收報告如果顯示已修改,也不要 commit(由 Claude 主串收尾)。其他已追蹤檔有未提交變更,先停下回報。
2. `git fetch origin`,然後 `git switch -c fix/ir-rp-acceptance-4 origin/develop`(基底是 `55423d5` 或更新)。

### 要修的項目(需求方 2026-12-07 交給 Gemini,照做,不要重新討論)

**B11(中)管理報告 R7 甘特圖點了沒反應**

- 現象:R7 精簡甘特圖的提示寫著「點擊開啟事件單詳情」,實際點事件條沒有反應。
- 原因:
  - `frontend/src/pages/ops/Reports.vue` 約 342–347 行的 `GEChart`(`rp-r7-gantt`)沒有綁 `@pick`。
  - 事件處理頁 `components/incident/IncidentTimelineView.vue` 約 95–97 行有 `onPick` → `emit('select')`。
  - 提示文字由共用的 `components/incident/timelineOption.ts` 約 170 行產生。
- 改法:
  1. 事件處理頁 `/ops/incidents` 支援網址參數 `?id=<事件單號或 id>`:進頁面時自動開啟該單的詳情抽屜;關閉抽屜時把參數拿掉(`router.replace`)。單號不存在或沒有權限時顯示提示,不要讓頁面壞掉。
  2. 報告頁 R7 綁 `@pick`,從點到的資料取出事件單 id,用 `router.push` 導到 `/ops/incidents?id=…`。取 id 的方式和 `IncidentTimelineView.vue` 共用,不要另寫一套。
  3. 列印時不受影響(R7 只是圖,不用處理連結)。
  4. 只有 `netops.report-page.read`、沒有 `netops.incident-page.read` 的人:不要導過去,提示文字也不要顯示「點擊開啟」。
- 補測試:報告頁點 R7 會導到正確網址;事件處理頁帶 `?id=` 會開抽屜;沒有事件頁權限時不導頁。

**N6(低)季報 R2 x 軸第 14 週沒有標籤**

- 現象:季報 2026-Q3 的趨勢是週粒度,共 14 筆(7/1 是週二,92 天跨 14 個週一起算的週,屬正常)。x 軸只標奇數週,到第 13 週為止,第 14 週有資料點卻沒有標籤。
- 改法:在 `frontend/src/components/report/reportCharts.ts` 的 R2 選項,週粒度時讓 x 軸每一格都顯示(`axisLabel.interval: 0`,太擠就縮小字或旋轉);日粒度維持原本的自動間隔。
- 補測試:週粒度時 `axisLabel.interval === 0`。

### 需求方 2026-12-07 補充決定(以這段為準)

1. **季報要顯示 14 週**:2026-Q3 的 14 個週 bucket 都要有 x 軸標籤,第 14 週要看得到。R2 的選項可能在 `Reports.vue` 的 `r2Opt`,也可能在 `reportCharts.ts`,兩邊都檢查。
2. **B11 採方案 (a)**:
   - R7 的 `@pick` 從 `data.incidentId` 取值,`router.push({ path: '/ops/incidents', query: { id } })`。
   - `pages/ops/Incidents.vue` 支援 `?id=INC-…`。
   - viewer(只有 `netops.incident-page.read`)也要能用唯讀方式開抽屜。
   - id 不存在或沒有權限時,要給明確提示。
3. **驗收標準**:
   - 週報、月報、季報的 R7 圖,點事件條都會開到對應的抽屜。
   - 直接貼 `/netops/ops/incidents?id=INC-2026-0003` 能開到該單。
   - 不合法的 id 有提示。

### 規則

- 不推 `develop` / `main`,不 force push,不寫入測試區。
- 不改 `HANDOFF.md`、`API.md`、`PROJECT-MAP.md`、`INCIDENT-REPORT-PLAN.md`;要寫進文件的變更寫在 MR 描述。修正紀錄要寫:`docs/DevelopmentProcess/FrontendCorrection.md` 最上方加一筆。
- 測試失敗時修程式,不准刪除或放寬測試。

### 完成標準

- `frontend/`:`npm run typecheck`、`npm test`、`npm run build` 都通過;有動到後端的話,`backend/` 也要跑。
- 測試報告寫在 `docs/archive/test-reports/2026-12-07-ir-rp-acceptance-fix-4.md`。
- commit 訊息格式 `fix(report): …` / `fix(incident): …`。推到 `origin` 和 `github`,開 MR → `develop`,只開不合併。
- 回報內容:MR 編號、測試數字、兩項各怎麼修、合併後要重驗的項目。
