# AV-4 前端事後審查(MR !209、!210)

- 日期:2026-12-02
- 審查者:Claude(事後審查,兩個 MR 已由需求方合併到 `develop`、已上測試區)
- 實作者:Gemini
- 範圍:`d632879`(!209 合併)、`1d32eb9`(!210 合併,目前 `origin/develop` HEAD)
- 規格依據:`docs/GEMINI-PROMPT-AV4-IPNAMES.md`、`docs/GEMINI-PROMPT-AV4-AD-AI.md`、MR !202 / !203 / !208 描述的前端交接規格、!206 審查 note 1420(L1–L5)、`AGENT.md` §7.1、§8
- 本次只審查,沒有改程式、沒有推分支。
- MR 評論:!209 note 1437、!210 note 1439(精簡版)。

## 1. 結論

| MR | 結論 | H | M | L |
| --- | --- | --- | --- | --- |
| !209 IP 對照表畫面 | **可接受**。規格項目都有對上,沒有 H / M | 0 | 0 | 4 |
| !210 AD AI 功能 | **可接受,需追修 1 項 M**(測試不穩定) | 0 | 1 | 4 |

- 兩個 MR 都只改 `frontend/` 與測試報告;沒有改 `backend/`、`deploy/`、`.gitlab-ci.yml`、`Dockerfile*`、`.env*`、`package.json` / lock 檔,沒有新增權限代碼。
- 個資:姓名、部門、電腦名稱都是純文字插值;新檔與改動的檔案沒有 `v-html`、沒有 `localStorage` / `sessionStorage`;AI 回答經既有 `AiMarkdown`(DOMPurify);ECharts tooltip 改用共用 `escapeHtml`。
- 權限:!209 寫入按鈕依既有 `UI.ipNameWrite`(`netops.ip-name-page.write`);!210 所有 AI 按鈕、每日摘要卡片依 `UI.adInsightAi`(`netops.ad-insight.ai`)。
- !206 L1 / L3 / L4:L3、L4 已修好;L1 的「帳號異動」已與後端 `ACCOUNT_CHANGE_IDS` 完全一致,「特權群組異動」仍是後端計數的**超集合**(見 CR-07)。

## 2. 規格對接核對

### !209 IP 對照表

| 項目 | 結果 |
| --- | --- |
| 型別 `IpNameEntry` / `IpNameBody` / `ImportPreview`(`employeeId`、`deptCode`、`source`、`lastSeenAt`、`mode`、`fields`、`changed[].fields`) | 符合 !202 |
| 表格「工號」「部門代號」「來源」欄、`lastSeenAt` > 30 天「可能過期」 | 符合 |
| 表單工號 / 部門代號(格式提示、轉大寫、字元與長度檢查;至少填一項含工號) | 符合 |
| 匯入預設合併;`changed` 只標 `fields` 的「原本 → 新值」;`before.source === 'manual'` 標「覆蓋人工建立」;留白不變更說明;舊範本缺欄提示;整份取代進階勾選並列 `removed`;`NETOPS_IP_NAME_IMPORT_INVALID` 提示改用合併 | 符合(缺欄提示的小瑕疵見 CR-03) |
| SmartIT 5 支 API 路徑、body(`{ ips? }`)、回應型別 | 符合 !203 與 `smartit-routes.ts` |
| 狀態列(未啟用 / 最後成功 / 錯誤 / 下次排程)、「SmartIT 有 N 筆差異待確認」 | 符合 |
| 立即比對 202 → 輪詢到 `running=false`;429 `NETOPS_SMARTIT_TOO_SOON`;503 `NETOPS_SMARTIT_DISABLED` 隱藏按鈕 | 符合(輪詢遇錯停止的小瑕疵見 CR-02) |
| 待確認三類、全部確認 / 逐筆 `ips` / 略過;409 `NETOPS_SMARTIT_STALE`;`pending.stale` 時停用確認 | 符合 |
| 警告 7 種 `kind` 中文 | 符合 |

### !210 AD AI

| 項目 | 結果 |
| --- | --- |
| `UI.adInsightAi = 'netops.ad-insight.ai'`,沿用 `can()` | 符合 |
| `ad-insight` `{ from, to, includeMachine }`;meta `partial` / `rawFrom` / `prev` 提示 | 符合 |
| `ad-account` `{ account, from, to }`;顯示 `fails`、`lockouts`,`countsLowerBound` 加「至少」;404 `NETOPS_AD_NO_DATA` 文案 | 符合 |
| `ad-slice` 送抽屜目前 `/ad/slice` 條件(`start, end, metric, account, ip, computer`);`scan` 顯示查詢中 | 符合 |
| 錯誤 400 / 404 / 409 / 429(Retry-After)/ 503 附 `requestId` | 符合(`describeExplainError`;Retry-After 從標頭補進 `details.retryAfter`) |
| 關對話框 / 關抽屜 / 離開頁面中止串流(面板 `v-if` 卸載 → `onScopeDispose` abort) | 符合 |
| AD 每日摘要卡片(`GET /ai/ad-daily-summary`、切換 `days`、`enabled:false` 隱藏) | 符合 |
| 共用元件改動對 PA 的影響(`useAiExplain`、`ai.ts` `apiError`、`useDailySummary` 泛型、`AiExplainPanel` 新 `meta` slot) | 已檢查,PA 行為不變(`scan` 判斷改動見 CR-08) |

## 3. 問題清單

### M

**CR-01(!210)`adAi.mount.test.ts` 的 ad-insight 掛載測試不穩定,會讓 CI 隨機失敗**
- 位置:`frontend/test/adAi.mount.test.ts:297`(「送出目前期間與 includeMachine…」)
- 現象:本機在 `origin/develop`(1d32eb9)跑 `npm test` 3 次失敗 2 次,都是 `Test timed out in 5000ms`(實際耗時 9.5–11.6 秒);用 `--testTimeout=60000` 單獨跑時這個測試約 3.2 秒,其餘測試都在 1.2 秒內。CI pipeline 1397、1398 這次剛好通過。
- 原因(推測):這是檔案裡第一次完整開啟 AI 對話框的測試,`AiExplainPanel` → `AiMarkdown`(markdown + DOMPurify)與整個 `Insight.vue` / `AdDashboardTab.vue` 的首次轉譯 / 載入都算在這個測試內;機器忙時(主機 2 的 Runner 曾有 WSL 記憶體不足)超過 5 秒。
- 建議修法:**不要調高逾時門檻**(AGENT.md 不允許)。改成在 `beforeAll` 先 `await import('@/components/AiMarkdown.vue')`、`await import('@/pages/ad/Insight.vue')` 預熱,或在這個檔案 `vi.mock('@/components/AiMarkdown.vue')` 用簡單元件替代(另有 AiMarkdown 自己的 DOMPurify 測試);修完連跑 5 次確認穩定。

### L

**CR-02(!209)SmartIT 輪詢遇到一次錯誤就停止,畫面會卡在「比對中…」**
- 位置:`frontend/src/pages/knowledge/IpNames.vue:104`
- 原因:`usePolling` 的 apply 在 `r instanceof Error` 時回 `false`;`smartItStatus.running` 仍是 `true`,徽章「比對中…」與「立即比對」按鈕的 loading 會一直保留到重新整理頁面。
- 建議:錯誤時保留輪詢(例如連續失敗 3 次才停),或停止時把 `smartItStatus` 標成未知並提示「無法取得比對狀態,請重新整理」。

**CR-03(!209)舊範本缺欄提示的文字不精確**
- 位置:`frontend/src/pages/knowledge/IpNames.vue:349`、`:620`
- 原因:只缺 `deptCode`(或只缺 `employeeId`)時也顯示「工號、部門代號不會變更」。
- 建議:依實際缺少的欄位組字,例如「此檔案沒有『部門代號』欄,部門代號不會變更」。

**CR-04(!209)「整份取代」勾選在匯入後仍保持勾選**
- 位置:`frontend/src/pages/knowledge/IpNames.vue:313`
- 原因:確認或取消預覽後 `importReplace` 不會恢復成 `false`,下一次匯入仍是取代模式。預覽有「刪除」數字與危險確認,風險不高,但與「進階選項、明確指定才用」的規格精神不一致。
- 建議:`confirmImport` 成功或預覽關閉時把 `importReplace` 設回 `false`。

**CR-05(!209,既有)`ipNames.mount.test.ts` 會連線 `localhost:3000`**
- 位置:`frontend/test/ipNames.mount.test.ts`(頁面的 `useSegmentLookup()` 沒有 mock)
- 現象:測試會通過,但輸出 35 次 `ECONNREFUSED 127.0.0.1:3000`;合併前的版本也有 25 次,屬於既有問題,本 MR 增加了掛載次數。
- 建議:在測試 mock `@/composables/useSegmentPairing`(或其 API),符合「API 以假資料替換,不連任何服務」的檔頭說明。

**CR-06(!210)`AD_PRIV_EVENT_IDS` 在兩個檔案各寫一份**
- 位置:`frontend/src/pages/ad/AdDashboardTab.vue:177`、`frontend/src/pages/ad/AdSliceDrawer.vue:24`(帳號異動清單只在 `AdDashboardTab.vue:178`)
- 建議:移到 `frontend/src/composables/adViz.ts`(或 `api/adViz.ts`)一份常數,註明對應後端 `ad-reader.ts ACCOUNT_CHANGE_IDS` 與 `ad-charts.ts PRIV`,兩處 import。

**CR-07(!210,!206 L1 延續)特權群組異動下鑽仍比指標卡數字多**
- 位置:`frontend/src/pages/ad/AdDashboardTab.vue:177`、`:184`
- 原因:後端計數是 `privileged = 1 OR event_id IN (1102, 4794)`(`backend/src/infra/clickhouse/ad-charts.ts:24`),`privileged` 只在群組名稱屬於特權群組時為 1(`adlog.js isPrivGroup`);前端下鑽用的是全部群組異動事件 ID,所以會列出一般群組的異動。`/ad/search` 目前沒有 `privileged` 條件,前端單獨無法完全對齊。帳號異動(`ACCOUNT_CHANGE_IDS`)已完全一致。
- 建議:後端(Claude)在 `/ad/search` 加 `privileged` 篩選後前端改用;在那之前,指標卡下鑽提示「下鑽清單含一般群組異動,特權異動以『特權』標記為準」。

**CR-08(!210)共用 `useAiExplain` 的 `scan` 判斷改為 `p.waiting !== false`,標點也改成全形**
- 位置:`frontend/src/composables/useAiExplain.ts:246`、`:200`、`:51`–`:63`
- 原因:原本只有 `waiting: true` 才顯示「時段明細還在查詢」;現在任何沒有 `waiting` 欄的 `scan` 事件都會顯示這句。目前 `/ai/explanations` 只在 `service.ts:627` 送 `waiting: true`,所以實際行為不變,但以後新增其他 `scan` 事件(例如進度)時會顯示錯誤文案;AD 原本就有送 `waiting: true`,這個改動不是必要的。另外 PA 共用文案「查詢,查完後」被改成全形「查詢中，查完後」,新加的 AD 提示也用全形「：」「（）」,與檔案內其他半形標點不一致。
- 建議:改回 `p.waiting === true`;新文案改用與檔案一致的半形標點。

## 4. 測試結果

環境:`git worktree add --detach ../NetOps-review-av4 origin/develop`(`1d32eb9`),本機 Windows 10、Node(專案指定版本);`npm ci` 後執行。

| 項目 | 指令 | 結果 |
| --- | --- | --- |
| 前端型別檢查 | `npm run typecheck` | 通過 |
| 前端測試 | `npm test` | 403 項:402 通過、1 失敗(CR-01 逾時);49 個檔案 |
| 前端測試(單檔重跑) | `npx vitest run test/adAi.mount.test.ts` ×3 | 失敗 2 次、通過 1 次;`--testTimeout=60000` 時 10 / 10 通過(該測試 3.2 秒) |
| 前端測試(IP 對照表) | `npx vitest run test/ipNames.mount.test.ts test/segments.mount.test.ts` | 19 / 19 通過(有 `ECONNREFUSED` 輸出,見 CR-05) |
| 前端建置 | `npm run build` | 通過 |
| 後端測試 | `npm test`(`backend/`) | 696 / 696 通過(177 suites);!206 審查時的 4 個 `ad-viz.test.ts` TTL 失敗已不再出現 |
| CI | pipeline 1396(!209 合併)、1398(!210 合併) | 全部成功(`check:frontend`、`check:backend`、`deploy-*`、`rbac-test`) |

MR 描述的數字:!209 393 / 393、!210 401 / 401;合併後 develop 是 403 項(另有其他 MR 的測試)。

## 5. 建議交給 Gemini 修正的項目

1. CR-01(M):測試預熱或 mock `AiMarkdown`,連跑 5 次確認。
2. CR-02、CR-03、CR-04、CR-05、CR-06、CR-08(L):可一併在同一個修正 MR 處理。
3. CR-07:前端先加提示;`/ad/search` 加 `privileged` 篩選屬後端,由 Claude 另開 MR,完成後前端再改下鑽條件。

測試報告:`docs/test-reports/2026-12-02-av-4-ip-names.md`、`docs/test-reports/2026-12-02-av-4-ad-ai.md`(Gemini)都在;本次審查沒有另寫測試報告,測試數字見 §4。
