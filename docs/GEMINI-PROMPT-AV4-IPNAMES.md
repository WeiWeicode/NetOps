# Gemini 提示詞:AV-4 IP 對照表畫面(新欄位、合併匯入、SmartIT 待確認)

> 這份是給 Gemini 的工作提示詞(需求方 2026-12-01)。不要提交這份檔案。

---

你在 NetOps repo 做 **AV-4 的 IP 對照表前端**。後端 API 已在 develop(MR !202、!203 已合併上測試區)。AD 圖表畫面(AV-4 另一半)等 AV-2 API 完成後另外交代,這次不做。

## 工作目錄(重要)

Claude 的 AV-2 子任務正在 `D:\檔案分享\程式碼\GigaNexusAI\NetOps` 原目錄寫後端,**不要在原目錄切分支或改檔**。請開一個獨立的 worktree:

```bash
cd "D:/檔案分享/程式碼/GigaNexusAI/NetOps"
git fetch origin
git worktree add -b feature/av-4-ip-names-ui "../NetOps-av4" origin/develop
cd ../NetOps-av4/frontend && npm ci
```

之後只在 `D:\檔案分享\程式碼\GigaNexusAI\NetOps-av4` 工作。先 `git remote -v`,指向 `10.10.130.123` 的那個(這個 repo 是 `origin`)才是 GitLab。

## 先讀

1. 工作區 `../AGENT.md` §7、本 repo `AGENT.md`(§7.1 前端權限、§8 前端規範、§9 慣例)。
2. `docs/AD-VIZ-PLAN.md` §4(IP 對照表新欄位、SmartIT 自動匯入流程、合併匯入)。
3. **API 交接規格**:GitLab MR !202 與 !203 描述中「給 Gemini 的前端交接規格」「API(Gemini 前端交接規格)」兩節(欄位、匯入 `mode`、`changed[].fields`、SmartIT 5 支 API、錯誤代碼、警告種類)。後端程式在 `backend/src/modules/ip-names/`(`routes.ts`、`smartit-routes.ts`)可對照。
4. 現有畫面與 API:`frontend/src/pages/knowledge/IpNames.vue`、`frontend/src/api/ipNames.ts`;UI 元件在 `frontend/src/ui/`,規範 `docs/UI-GUIDE.md`。

## 要做的事

| # | 內容 |
| --- | --- |
| 1 | `frontend/src/api/ipNames.ts`:`IpNameEntry`、`IpNameBody`、`ImportPreview` 依 !202 規格更新(`employeeId`、`deptCode`、`source`、`lastSeenAt`;匯入 `mode`、`fields`、`changed[{before,after,fields}]`);新增 SmartIT 5 支 API 的函式與型別(依 !203) |
| 2 | 表格加「工號」「部門代號」「來源」欄;`lastSeenAt` 超過 30 天標示「可能過期」;新增 / 編輯表單加工號、部門代號(提示工號格式 1–2 個英文字母 + 6 位數字,例 S101027、GV112001);關鍵字搜尋已含這兩欄,不用另做 |
| 3 | 匯入預覽改**合併**為預設:列出新增、會覆蓋(只標出 `fields` 列的欄位「原本 → 新值」)、`before.source === 'manual'` 特別標示「覆蓋人工建立」;說明文字「留白的欄位不會變更;要清除請在表格中編輯」;舊範本沒有工號欄時提示「工號、部門代號不會變更」;「整份取代」做成進階選項(另外勾選,明示「檔案沒有的列會被刪除」並列出 `removed`);`NETOPS_IP_NAME_IMPORT_INVALID` 時提示改用合併 |
| 4 | **SmartIT 待確認**:頁面上方顯示狀態(未啟用 / 最後成功比對時間 / 錯誤 / 下次排程),有待確認時顯示「SmartIT 有 N 筆差異待確認」;點開看三類:新增、會覆蓋(原本 → 新值)、警告(依 `kind` 顯示中文說明);可全部確認或逐筆勾選(`ips`)、取消;「立即比對」按鈕(202 後輪詢 status 直到 `running=false`;429 `NETOPS_SMARTIT_TOO_SOON` 顯示稍後再試;503 `NETOPS_SMARTIT_DISABLED` 隱藏或停用);409 `NETOPS_SMARTIT_STALE` 提示「對照表已變更,請重新比對」 |
| 5 | 寫入按鈕依既有權限判斷方式顯示 / 停用(看 `IpNames.vue` 現在怎麼判斷 `netops.ip-name.write`、`netops.ip-name-page.write`),**不新增權限代碼** |
| 6 | 前端測試(`frontend/test/`,vitest 掛載測試)涵蓋:新欄位顯示、合併預覽、SmartIT 待確認的確認 / 取消 / 409 / 429 |

- 姓名、電腦名稱、部門一律純文字顯示,**不用 `v-html`**;個資不放網址、不存 `localStorage` / `sessionStorage`。
- 文案用繁體中文,用詞和現有 IP 對照表頁一致。
- 四種主題風格與 `prefers-reduced-motion` 要正常。

## 禁止

- 後端(`backend/`)、`deploy/`、`.gitlab-ci.yml`、`Dockerfile*`、`.env*`、`deploy/gateway-rbac.yaml`。需要後端改動、新 API 或新權限時,寫在 MR 說明交給 Claude。
- 新增套件(`package.json`、lock 檔)要先在 MR 說明理由並停下詢問。
- 不改文件(`API.md`、`HANDOFF.md`、`PROJECT-MAP.md` 等),要寫進文件的變更列在 MR 說明。
- 不推 `develop` / `main`,不 force push,不合併。
- 測試失敗不得刪除或放寬測試。

## 完成標準

1. 在 `frontend/` 執行 `npm run typecheck`、`npm test`、`npm run build` 全部通過。
2. 寫測試報告 `docs/test-reports/YYYY-MM-DD-av-4-ip-names.md`(依本 repo `AGENT.md` 格式)。
3. 推 `origin`(GitLab)與 `github`,開 MR → `develop`,只開不合併。MR 描述:做了什麼、畫面截圖或說明、測試結果、要寫進文件的變更、需要 Claude 補的後端事項。**審查者:Claude**。
4. 完成後刪除 worktree 前先確認已推送:`git worktree remove ../NetOps-av4`(在原 repo 執行)。
