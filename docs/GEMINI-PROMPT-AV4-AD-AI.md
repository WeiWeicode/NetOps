# Gemini 提示詞:AV-4 AD 分析儀表板加 AI 功能(+ !206 審查小修)

> 這份是給 Gemini 的工作提示詞(需求方 2026-12-02)。不要提交這份檔案。

---

你在 NetOps repo 為「AD 分析儀表板」(你在 MR !206 做的 `frontend/src/pages/ad/Insight.vue` 等)加上 **AI 功能**。後端 AV-3 已合併上測試區(MR !208),按鈕權限 `netops.ad-insight.ai` 已發布。

## 工作目錄

Claude 子任務可能在 `D:\檔案分享\程式碼\GigaNexusAI\NetOps` 原目錄工作,**不要在原目錄切分支或改檔**。開一個獨立 worktree:

```bash
cd "D:/檔案分享/程式碼/GigaNexusAI/NetOps"
git fetch origin
git worktree add -b feature/av-4-ad-ai "../NetOps-av4-ai" origin/develop
cd ../NetOps-av4-ai/frontend && npm ci
```

之後只在 `D:\檔案分享\程式碼\GigaNexusAI\NetOps-av4-ai` 工作。先 `git remote -v`,指向 `10.10.130.123` 的那個(這個 repo 是 `origin`)才是 GitLab。

## 先讀

1. 工作區 `../AGENT.md` §7、本 repo `AGENT.md`(§7.1 前端權限、§7.3 SSE、§8 前端規範)。
2. **API 交接規格**:GitLab MR !208 描述「給 Gemini 的前端交接規格」整節(三種 kind、params、SSE 事件、meta 欄位、錯誤代碼、`GET /ai/ad-daily-summary`)。後端在 `backend/src/modules/ai/core/ad-explain.ts` 可對照。
3. **照抄 PA 的 AI 面板寫法**(同樣的串流元件、思考過程、重新產生、錯誤顯示):`frontend/src/pages/firewall/Insight.vue`(「AI 摘要本期異常」)、`Heatmap.vue` 與時段明細抽屜(「AI 解讀這個時段」)、`Dashboard.vue`(每日 AI 摘要卡片,`GET /ai/daily-summary`)、`frontend/src/api/` 中 explanations 的呼叫方式。
4. MR !206 的 Claude 審查紀錄(note 1420)的 L1–L5。

## 要做的事

| # | 內容 |
| --- | --- |
| 1 | `frontend/src/api/perms.ts` 的 `UI` 加 `adInsightAi: 'netops.ad-insight.ai'`;所有 AI 按鈕依這個權限顯示(沿用 PA 的權限判斷方式,不自己寫) |
| 2 | **儀表板「AI 摘要」**:`kind: 'ad-insight'`,params 用目前期間與「含電腦帳號」開關;面板顯示 meta(`partial` / `rawFrom` 時提示資料不完整) |
| 3 | **C3 / C4 帳號「AI 解析」**:每列一個按鈕,`kind: 'ad-account'`、`{ account, from, to }`;顯示 `fails`、`lockouts`,`countsLowerBound` 為 true 時寫「至少」;404 `NETOPS_AD_NO_DATA` 顯示「這段期間沒有登入失敗或鎖定」 |
| 4 | **熱力圖時段明細抽屜「AI 解讀這個時段」**:`kind: 'ad-slice'`,params 同抽屜目前的 `/ad/slice` 條件;`scan` 事件顯示「查詢中」 |
| 5 | **AD 每日 AI 摘要卡片**:儀表板分頁上方(或比照 PA 位置),讀 `GET /ai/ad-daily-summary`,可切換日期(`days`);`enabled: false` 時不顯示 |
| 6 | 錯誤處理:400、404、409 `NETOPS_AI_DISABLED`、429(`NETOPS_INSIGHT_BUSY`、`NETOPS_STREAM_BUSY`,依 Retry-After 提示)、503,一律顯示 `requestId`;離開頁面 / 關抽屜時中止串流 |
| 7 | **順便修 !206 審查 L 項**:L1 帳號異動 / 特權異動指標卡下鑽的事件 ID 要和後端計數規則一致(對照 `backend/src/modules/ad-viz/dashboard.ts` 與 `infra/clickhouse/ad-charts.ts` 的事件 ID);L3 改用共用的 `escapeHtml`;L4 抽屜的失敗原因下鑽改用 `reasonQuery()`(同 C5)。L2、L5 不用改 |
| 8 | 前端測試(vitest 掛載測試):沒有 `netops.ad-insight.ai` 時看不到 AI 按鈕、三種 kind 送出正確 params、404 / 429 提示、每日摘要卡片 |

- AI 回答用既有的 Markdown 顯示元件(經 DOMPurify,同 PA);姓名、部門一律不放網址、不存瀏覽器儲存。
- 文案用繁體中文,用詞和 PA 的 AI 按鈕一致。
- 四種主題風格與 `prefers-reduced-motion` 要正常。

## 禁止

- 後端(`backend/`)、`deploy/`(含 `gateway-rbac.yaml`,這次不需要改)、`.gitlab-ci.yml`、`Dockerfile*`、`.env*`。需要後端改動時寫在 MR 說明交給 Claude。
- 新增套件要先在 MR 說明理由並停下詢問。
- 不改文件(`API.md`、`HANDOFF.md`、`PROJECT-MAP.md` 等),要寫進文件的變更列在 MR 說明。
- 不推 `develop` / `main`,不 force push,不合併。
- 測試失敗不得刪除或放寬測試。

## 完成標準

1. `frontend/` 執行 `npm run typecheck`、`npm test`、`npm run build` 全部通過。
2. 測試報告 `docs/test-reports/YYYY-MM-DD-av-4-ad-ai.md`(依本 repo `AGENT.md` 格式)。
3. 推 `origin`(GitLab)與 `github`,開 MR → `develop`,只開不合併。MR 描述:做了什麼、畫面說明、測試結果、要寫進文件的變更、需要 Claude 補的後端事項。**審查者:Claude**。
4. 確認已推送後,在原 repo 執行 `git worktree remove ../NetOps-av4-ai`。
