# Gemini 提示詞:AV-4 驗收修正第 1 批(前端)

> 這份是給 Gemini 的工作提示詞(需求方 2026-12-02)。不要提交這份檔案。

---

你在 NetOps repo 修正 AV-4 前端(你做的 MR !206、!209、!210)在**測試區瀏覽器驗收**與 **Claude 事後審查**發現的問題。這是第 1 批:只做**不依賴後端改動**的項目。需要後端配合的項目(4776 無帳號驗證失敗分類、KPI 涵蓋起點、SmartIT 警告可勾選、特權下鑽、C4 鎖定來源、C3 下鑽筆數)由 Claude 同時修後端,完成後會給你第 2 批提示詞,**這次不要做**。

## 工作目錄

Claude 子任務正在 `D:\檔案分享\程式碼\GigaNexusAI\NetOps` 原目錄改後端,**不要在原目錄切分支或改檔**:

```bash
cd "D:/檔案分享/程式碼/GigaNexusAI/NetOps"
git fetch origin
git worktree add -b fix/av-4-acceptance-fe "../NetOps-av4-fix" origin/develop
cd ../NetOps-av4-fix/frontend && npm ci
```

之後只在 `D:\檔案分享\程式碼\GigaNexusAI\NetOps-av4-fix` 工作。先 `git remote -v`,指向 `10.10.130.123` 的那個(`origin`)才是 GitLab。

## 先讀

1. 本 repo `AGENT.md`(§7.1、§8、測試失敗規則)。
2. 驗收紀錄 `D:\檔案分享\程式碼\GigaNexusAI\NetOps\docs\reviews\2026-12-02-av-acceptance.md`(原目錄的本機檔,未提交,直接讀)。
3. 審查紀錄 `D:\檔案分享\程式碼\GigaNexusAI\NetOps\docs\reviews\2026-12-02-av-4-code-review.md`(同上);MR !209 note 1437、!210 note 1439。

## 要修的項目(本批)

| 編號 | 嚴重度 | 內容 |
| --- | --- | --- |
| CR-01 | M | `frontend/test/adAi.mount.test.ts:297` 會隨機逾時。**不可調高逾時門檻**;改成 `beforeAll` 預先 `await import(...)` 預熱,或在此檔 `vi.mock('@/components/AiMarkdown.vue')` 用簡單元件替代(AiMarkdown 自己的 DOMPurify 測試另有)。修完 `npx vitest run test/adAi.mount.test.ts` 連跑 5 次都要過,並在測試報告記錄 |
| AC-05 | M | 熱力圖日視圖點「目前進行中」的 5 分鐘格,`/ad/slice` 回 400「結束時間不可晚於現在」。`end` 截到現在(並註明「進行中,資料到 HH:MM」),或進行中的格子不可點;PA 熱力圖若有同樣問題一起修 |
| AC-08.3 | M | AI 回答中 `**「…」**`(粗體緊鄰中文引號)原樣顯示 `**`。修 `AiMarkdown` 的 markdown 解析(PA、AD 共用),補測試 |
| AC-07 | L | 直接開帶條件的 `/netops/ad/search?from=…&to=…&eventId=…&account=…` 只載入表單不查詢 → 有條件參數時自動查詢(和從儀表板點進去一樣) |
| AC-10 | L | SmartIT 狀態區「上次自動更新回報時間 11 筆」改成「僅更新最後回報時間 11 筆(不需確認)」,待確認視窗的「已更新時間」同步用詞 |
| AC-12 | L | C3 長條圖加圖例(藍 = 本人電腦、橘 = 未登記 / 他人電腦,依實際色彩與 `relation`) |
| 自訂期間 | L | 驗收時改日期欄後範圍標示沒變。請確認自訂期間的套用方式;若需要額外動作卻沒有「套用」按鈕,補上或改成變更即套用 |
| CR-02 | L | `IpNames.vue:104` SmartIT 輪詢遇一次錯誤就停,畫面卡在「比對中…」→ 連續失敗 3 次才停,停止時提示「無法取得比對狀態,請重新整理」 |
| CR-03 | L | `IpNames.vue:349`、`:620` 缺欄提示依實際缺少的欄位組字 |
| CR-04 | L | `IpNames.vue:313` 匯入確認或關閉預覽後 `importReplace` 設回 `false` |
| CR-05 | L | `ipNames.mount.test.ts` mock `@/composables/useSegmentPairing`,不再連 `localhost:3000` |
| CR-06 | L | `AD_PRIV_EVENT_IDS`、帳號異動 ID 清單集中到 `frontend/src/composables/adViz.ts` 一份,註明對應後端常數,兩處 import |
| CR-08 | L | `useAiExplain.ts:246` 改回 `p.waiting === true`;新文案改用與檔案一致的半形標點,PA 文案「查詢,查完後」恢復原樣 |

- 不改既有行為以外的東西;共用元件(`AiMarkdown`、`useAiExplain`、熱力圖)改動要確認 PA 頁面不受影響。
- 姓名、部門不放網址、不存瀏覽器儲存、不用 `v-html`。

## 禁止

- 後端(`backend/`)、`deploy/`、`.gitlab-ci.yml`、`Dockerfile*`、`.env*`;新增套件先停下詢問。
- 第 2 批的項目(AC-01、AC-02、AC-03、AC-04、AC-09、AC-11、CR-07)這次不做。
- 不改文件(`API.md`、`HANDOFF.md` 等);不推 `develop` / `main`,不 force push,不合併。
- 測試失敗不得刪除或放寬測試、不得調高逾時門檻。

## 完成標準

1. `frontend/` 的 `npm run typecheck`、`npm test`、`npm run build` 全部通過;`adAi.mount.test.ts` 連跑 5 次通過。
2. 測試報告 `docs/test-reports/YYYY-MM-DD-av-4-fix1.md`。
3. 推 `origin` 與 `github`,開 MR → `develop`,只開不合併;MR 描述逐項列出處理方式(用上表編號)。**審查者:Claude**。
4. 確認已推送後,在原 repo 執行 `git worktree remove ../NetOps-av4-fix`。
