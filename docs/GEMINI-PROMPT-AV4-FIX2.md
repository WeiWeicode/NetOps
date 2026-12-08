# Gemini 提示詞:AV-4 驗收修正第 2 批(前端)

> 這份是給 Gemini 的工作提示詞(需求方 2026-12-03)。不要提交這份檔案。

---

你在 NetOps repo 修 AV-4 前端驗收的**第 2 批**。這批都要配合後端的改動。後端 MR !212(`fix/av-acceptance-backend`)已合併上測試區;第 1 批(你的 !211)也已合併。

## 工作目錄

原目錄 `D:\檔案分享\程式碼\GigaNexusAI\NetOps` 可能有 Claude 在工作,**不要在原目錄切分支或改檔**:

```bash
cd "D:/檔案分享/程式碼/GigaNexusAI/NetOps"
git fetch origin
git worktree add -b fix/av-4-acceptance-fe2 "../NetOps-av4-fix2" origin/develop
cd ../NetOps-av4-fix2/frontend && npm ci
```

之後只在 `D:\檔案分享\程式碼\GigaNexusAI\NetOps-av4-fix2` 工作。先跑 `git remote -v`:指向 `10.10.130.123` 的那個(`origin`)才是 GitLab。

## 先讀

1. 本 repo 的 `AGENT.md`(§7.1、§8、測試失敗規則)。
2. **後端交接規格**:GitLab MR !212 描述的「給 Gemini 的前端交接規格」整節(第 1–6 點)。欄位以這一節和 `docs/API.md` §6.2 為準。後端程式可對照:
   - `backend/src/modules/ad-viz/`(`insight`、`slice`、`dashboard.ts`)
   - SmartIT pending 的 route 與 service(`ip-name-smartit` 相關檔案)
3. 驗收紀錄 `D:\檔案分享\程式碼\GigaNexusAI\NetOps\docs\reviews\2026-12-02-av-acceptance.md`,看 AC-01 到 AC-04、AC-09、AC-11。這份檔案在原目錄、還沒提交,直接讀即可。
4. 審查紀錄 `D:\檔案分享\程式碼\GigaNexusAI\NetOps\docs\reviews\2026-12-02-av-4-code-review.md`,看 CR-07。

## 要修的項目

| 編號 | 內容 |
| --- | --- |
| AC-01 | **無帳號的驗證失敗**:讀 `/ad/insight` 的 `noAccountAuthFails`。<br>• 在 C1 / C5 附近另開一個區塊,標題「無帳號的驗證失敗」,說明文字「4776 NTLM 驗證、帳號空白,不算登入失敗」。<br>• 列出來源工作站、次數、主要原因、最後時間、DC。`truncated` 時註明只列前 N 個。`total = 0` 時隱藏。<br>• 每列可下鑽到 `/ad/search?eventId=4776&q=<工作站>`。<br>• 前端**不要**再從 C1 / C2 / C5 扣掉這類數字,後端已經排除了。<br>• 熱力圖時段明細摘要卡片顯示 `summary.noAccount` |
| AC-02 / AC-03 | **KPI 涵蓋起點**:<br>• `kpi.partial` 為 true 時,C1 卡片標示「自 {coverFrom} 起」;`coverFrom` 為 null 時顯示「彙總無資料」。<br>• **C1 卡片下鑽的 `from` 用 `kpi.coverFrom`**(不是期間開始),筆數才會和卡片一致。<br>• C3–C11 照舊用 `coverage.rawFrom` |
| AC-04 | C3 下鑽筆數(668)和卡片(670)不一致。做完 AC-01 / AC-02 後,用同樣的條件重新核對 C3 下鑽的參數(期間、事件 ID、帳號、是否含電腦帳號)。<br>• 參數不同:修正。<br>• 參數已一致:在 MR 寫明「前端參數已一致,差異留給後端查」,並附參數對照。 |
| AC-09 | **SmartIT 警告可勾選**:讀 pending 的 `optional` 與 `counts.optional`。<br>• 警告頁籤中 optional 的列加上勾選框,**預設不勾**,並說明「只寫入電腦名稱(工號、姓名、部門留白)」。<br>• `before` 有值時顯示「原本 → 新的」電腦名稱。<br>• 確認時:<br>  – 有勾選 optional:送 `ips` = 新增 + 覆蓋 + 勾選的 optional。<br>  – 沒有勾選:沿用原本「全部確認」(省略 `ips`,不含 optional)。<br>  – 原本逐筆勾選新增 / 覆蓋的行為要保留。<br>• 結果提示讀新回應 `{ added, changed, skipped, optional, optionalSkipped, total }`。<br>• 狀態區的「待確認」改用 `added + changed`,另外顯示「可選 N」。只剩 optional 時也要能開啟確認視窗 |
| CR-07 | 特權群組異動卡片和 C9 下鑽改帶 `privileged=true`,不再帶群組事件 ID 清單,並移除「下鑽含一般群組異動」的提示。**`/ad/search` 讀網址參數時要支援 `privileged`**,匯出也要帶上 |
| AC-11 | C4「鎖定工作站」欄顯示 `topLockouts[].workstations`;來源 IP 空白時顯示「事件未記錄來源 IP」 |
| C11 | 每台 DC 顯示 `dcVolume.lastEventAt`(最後一筆事件時間);欄位不存在或為 null 時不顯示 |

### 共通要求

- TypeScript 型別(`frontend/src/api/` 的 AD / IP 對照表型別)一併補上新欄位。新欄位都要**容許缺值**,舊後端沒有這些欄位時畫面不能壞掉。
- 共用元件(熱力圖、下鑽工具、`adViz.ts`)改動後,要確認 PA 頁面不受影響。
- 姓名、部門不放網址、不存瀏覽器儲存,也不用 `v-html`。工作站名稱可以放網址(`q`)。
- 測試區舊資料可能還沒重跑 `ad-fix-006`,所以 `noAccountAuthFails`、鎖定工作站在測試區可能還是空的。**以掛載測試(mock API)驗證為準**,不要因為測試區沒資料就改邏輯。

## 測試(vitest 掛載測試)

至少涵蓋:

- AC-01:有資料時顯示區塊、`total = 0` 時隱藏、下鑽網址正確。
- AC-02:`partial` 與 `coverFrom` 為 null 時的兩種標示,以及 C1 下鑽 `from = coverFrom`。
- AC-09 送出的 `ips`:
  - 沒勾 optional:省略 `ips`。
  - 勾了 optional:`ips` = 新增 + 覆蓋 + 勾選的 optional。
  - 原本逐筆勾選的情況。
- CR-07:送出 `privileged=true`,且 `/ad/search` 能從網址還原 `privileged`。
- AC-11:兩種顯示(有工作站、來源 IP 空白)。

## 禁止

- 不改後端(`backend/`)、`deploy/`、`.gitlab-ci.yml`、`Dockerfile*`、`.env*`。後端回應和規格不符時,寫在 MR 說明交給 Claude,不要在前端繞過。
- 要新增套件時先停下來詢問。
- 不改文件(`API.md`、`HANDOFF.md` 等),要寫進文件的內容列在 MR 說明。
- 不推 `develop` / `main`、不 force push、不合併。
- 測試失敗時,不得刪除或放寬測試,也不得調高逾時門檻。

## 完成標準

1. `frontend/` 的 `npm run typecheck`、`npm test`、`npm run build` 全部通過。
2. 寫測試報告 `docs/test-reports/YYYY-MM-DD-av-4-fix2.md`。
3. 推到 `origin` 與 `github`,開 MR → `develop`,只開不合併。MR 描述用上表的編號逐項列出處理方式(AC-04 附參數對照)。**審查者:Claude**。
4. 確認已推送後,在原 repo 執行 `git worktree remove ../NetOps-av4-fix2`。
