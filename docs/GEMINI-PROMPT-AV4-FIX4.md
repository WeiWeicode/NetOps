# Gemini 提示詞:AV 複驗修正第 4 批(後端 + 前端)

> 這份是給 Gemini 的工作提示詞(需求方 2026-12-03)。不要提交這份檔案。

---

這次要在 NetOps repo 修第 3 輪瀏覽器複驗找到的問題,後端和前端都由你寫,Claude 負責審查與驗收。這批不做 migration,也不改資料表結構。

## 工作目錄

原目錄 `D:\檔案分享\程式碼\GigaNexusAI\NetOps` 不要切分支,也不要改檔。請另開 worktree:

```bash
cd "D:/檔案分享/程式碼/GigaNexusAI/NetOps"
git fetch origin
git worktree add -b fix/av-reaccept-ra2 "../NetOps-av-ra2" origin/develop
cd ../NetOps-av-ra2/backend && npm ci
cd ../frontend && npm ci
```

之後只在 `D:\檔案分享\程式碼\GigaNexusAI\NetOps-av-ra2` 工作。先跑 `git remote -v`,指向 `10.10.130.123` 的那個(`origin`)才是 GitLab。

## 先讀

1. 本 repo `AGENT.md`(後端規範、§8 前端規範、測試失敗規則)。
2. 複驗紀錄 `D:\檔案分享\程式碼\GigaNexusAI\NetOps\docs\reviews\2026-12-03-av-reacceptance.md` 的 **§7**(RA-04、RA-05、§7.4 觀察)。檔案在原目錄、還沒提交,直接讀。
3. 你上一批的 MR !216 與 Claude 審查 note 1498。`excludeNoAccount` 的做法(ClickHouse `adWhere` 與 FTP `buildAdFilter` 兩邊都加,schema / OpenAPI / 匯出一起改)就是這批 `reason` 參數的範本。

## 要修的項目

| 編號 | 嚴重度 | 內容 |
| --- | --- | --- |
| RA-04 | M | **失敗原因下鑽筆數多於圖上數字**(7 天「帳號不存在」1,326 → 明細 1,490)。原因:下鑽用 `reasonQuery()` 取出的錯誤碼當 `q` 關鍵字比對訊息全文,4625 訊息的子狀態碼含同一代碼,也被算進去。<br>**後端**:`/ad/events` 與 `/ad/events/export` 新增選用參數 `reason`(字串,`maxLength` 200),**完全比對** `reason` 欄。ClickHouse(`backend/src/infra/clickhouse/ad-reader.ts` `adWhere`,要用參數化,不可串字串)與 FTP(`backend/src/modules/ad/core/adlog.js` `buildAdFilter`,和 FTP 來源的 reason 寫法一致)兩邊都要改,並更新 schema、OpenAPI、`AdFilter` / `AdChFilter` 型別與 `source.ts` 轉接。<br>**前端**:原因下鑽改帶 `reason=<原因原文>`、不帶 `q`,範圍是:<br>• `AdDashboardTab.vue` C5 的表格與圖<br>• `AdSliceDrawer.vue` 的失敗原因排行<br>• `Events.vue` 的 `pickReason`<br>`/ad/search` 要能從網址還原 `reason`,並以一個可清除的條件標籤顯示「原因:…」。不需要新增輸入欄位;查詢與匯出都要帶上 `reason`。<br>**「未知」或原因空白的項目**:不提供下鑽,或維持原行為,處理方式寫在 MR。<br>`reasonQuery()` 若已沒有使用者就移除,連同它的測試。<br>**完成標準**:C5 與抽屜每個原因的數字 = 下鑽「符合 N 筆」 |
| RA-05 | L | **時段 AI 解讀敘述瑕疵**:把「配對統計中最高的一組」說成帳號「次數居冠」;還說 55 次事件含帳號空白的 4776,實際上沒有。<br>**後端**(`backend/src/modules/ai/core/ad-explain.ts` 的 `adSliceContext` 與 prompt):<br>• 有 `pairs` 時,另外附上**帳號合計 Top 10**,標明「每個帳號在此時段的總次數」,與配對統計分開。<br>• 摘要區明確寫出本時段帳號空白的 4776 次數(`summary.noAccount`,可能是 0),並刪掉「4776 含無帳號驗證失敗」這類固定說明,改成依實際數字描述。<br>• prompt 加一條:配對統計的次數是「該組合」的次數,不可當成帳號或 IP 的總次數;要比較帳號多寡時用帳號合計。<br>• 補單元測試 |
| C5 起點 | L | §7.4:7 天期間 C5 各原因合計(約 3,470)大於 C1(約 3,372),因為 C1 從彙總起點算、C5 從原始事件起點算,畫面卻沒標示。<br>`coverage.rawPartial` 為 true 時,C3–C11 卡片標題旁加上「自 {rawFrom} 起」標示,做法比照 C1 的 `kpiCoverageLabel`;為 false 時不顯示 |

## 規則

- API 只新增選用參數,既有參數語意不變。
- 姓名、部門不放網址、不存瀏覽器儲存、不用 `v-html`。原因文字可以放網址,不含個資。
- 共用元件(下鑽工具、`adViz.ts`、`adEvents.ts`、AI 面板)改動後,要確認 PA 頁面與 AD 事件總覽不受影響。

## 禁止

- 不改 `deploy/`、`.gitlab-ci.yml`、`Dockerfile*`、`.env*`、`gateway-rbac.yaml`。
- 不新增套件,需要的話先停下詢問。
- 不改文件(`API.md`、`HANDOFF.md` 等)。要寫進文件的內容(新參數 `reason`、AI 資料格式變更)列在 MR 說明。
- 不推 `develop` / `main`、不 force push、不合併。
- 測試失敗時不得刪除或放寬測試,也不得調高逾時門檻。

## 完成標準

1. `backend/` 與 `frontend/` 的 `npm run typecheck`、`npm test`、`npm run build` 全部通過。
2. 寫測試報告 `docs/test-reports/YYYY-MM-DD-av-reaccept-ra2.md`。
3. 推 `origin` 與 `github`,開 MR → `develop`,只開不合併。MR 描述要有:
   - 用上表編號逐項說明處理方式
   - 新 API 參數
   - AI 資料格式的變更前 / 後範例(個資遮罩)
   - **審查者:Claude**
4. 確認推送完成後,在原 repo 執行 `git worktree remove ../NetOps-av-ra2`。
