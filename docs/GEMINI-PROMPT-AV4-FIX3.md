# Gemini 提示詞:AV 複驗修正第 3 批(後端 + 前端)

> 這份是給 Gemini 的工作提示詞(需求方 2026-12-03)。不要提交這份檔案。

---

你在 NetOps repo 修 AV 第 2 輪瀏覽器複驗找到的問題。需求方指定:這批**後端和前端都由你寫**,Claude 負責審查與驗收。這批沒有 migration,不能動資料表結構。

## 工作目錄

原目錄 `D:\檔案分享\程式碼\GigaNexusAI\NetOps` 不要切分支,也不要改檔:

```bash
cd "D:/檔案分享/程式碼/GigaNexusAI/NetOps"
git fetch origin
git worktree add -b fix/av-reaccept-ra "../NetOps-av-ra" origin/develop
cd ../NetOps-av-ra/backend && npm ci
cd ../frontend && npm ci
```

之後只在 `D:\檔案分享\程式碼\GigaNexusAI\NetOps-av-ra` 工作。先執行 `git remote -v`,指向 `10.10.130.123` 的 remote(`origin`)才是 GitLab。

## 先讀

1. 本 repo 的 `AGENT.md`:後端規範、§7.1 前端權限、§8 前端規範、測試失敗規則。
2. 複驗紀錄 `D:\檔案分享\程式碼\GigaNexusAI\NetOps\docs\reviews\2026-12-03-av-reacceptance.md` §4(RA-01~RA-03)。這份在原目錄,還沒提交,直接讀檔。
3. MR !212 描述:4776 空帳號的定義、`privileged` 條件的做法(ftp 與 clickhouse 兩種來源都要支援,匯出也要)。RA-01 照同樣做法處理。
4. MR !215 的 Claude 審查(note 1493)L1。

## 要修的項目

| 編號 | 嚴重度 | 內容 |
| --- | --- | --- |
| RA-01 | H | **「登入失敗」下鑽含無帳號的 4776**:卡片 209 筆,明細卻有 92,588 筆。<br>**後端**:`/ad/events` 與匯出(`/ad/events/export`)新增條件 `excludeNoAccount=true`,意思是排除「`event_id = 4776` 且 `account` 空白」的事件。<br>• 寫在 `backend/src/infra/clickhouse/ad-reader.ts` 的 `adWhere`,FTP 來源也要做同樣的過濾,寫法比照 `privileged`。<br>• 參數驗證(schema)與 OpenAPI 一併更新。<br>**前端**:凡是查詢條件含 4776、用來對應「登入失敗」統計的下鑽,都要帶 `excludeNoAccount=true`,包括:<br>• C1 登入失敗卡片<br>• C2<br>• C5 原因<br>• 熱力圖時段抽屜的「在 Log 明細查詢開啟」<br>• 其他把 4776 當登入失敗的下鑽<br>「無帳號的驗證失敗」區塊的下鑽**不要**帶這個條件。<br>`/ad/search` 要能從網址還原這個條件,並顯示一個可取消的勾選框「排除無帳號的 4776」。<br>**完成標準**:「今天」的 C1 登入失敗卡片數字 = 下鑽「符合 N 筆」(容許查詢期間自動更新造成的少量差) |
| RA-02 | M | **時段 AI 解讀把來源、帳號、原因配錯**。原因是送給模型的是彼此獨立的 Top 10(帳號、IP、原因),模型自己把它們配成對。<br>**後端**(`backend/src/modules/ai/core/ad-explain.ts` 的 ad-slice 資料組裝,以及 prompt):<br>• 改送**配對後的統計**:帳號 × 來源 IP × 原因的組合與次數,取前 N 筆。<br>• 附上 IP 的對照表類別:本人電腦、已登記、未登記。<br>• prompt 加上限制:只能使用資料中列出的配對;沒列出的關係不可推論;IP 沒有登記時不可稱為伺服器;列舉的數量要和實際筆數一致。<br>• ad-insight、ad-account 若有同樣的「獨立排行」結構,一起檢查並修正。<br>• 補上單元測試,確認送給模型的文字含配對資料與限制句 |
| RA-03 | L | **指標為「登入失敗」的時段抽屜,`noAccount` 永遠是 0**。<br>**後端**:`runAdSlice`(`backend/src/infra/clickhouse/ad-charts.ts` 約 335 行)的 `summary.noAccount` 改成用「時段全部事件」計算,不受 metric 篩選影響。<br>**前端**:不用改。補後端測試:`metric=fail` 時 `noAccount` 也要大於 0 |
| L1(!215) | L | 「無帳號的驗證失敗」區塊中,工作站空白的列不可點擊下鑽(現在點下去會下鑽全部 4776) |

## 規則

- 不新增 migration,不改 ClickHouse 表結構。
- API 只能新增選用參數或欄位,既有參數與欄位不改語意。
- 姓名、部門不放進網址、不存到瀏覽器儲存,也不用 `v-html`。
- 共用元件(熱力圖、下鑽工具、`adViz.ts`、AI 面板)改動後,要確認 PA 頁面不受影響。

## 禁止

- 不改 `deploy/`、`.gitlab-ci.yml`、`Dockerfile*`、`.env*`、`gateway-rbac.yaml`。需要改這些時停下來,寫在 MR 說明。
- 不新增套件。必須新增時先停下來詢問。
- 不改文件(`API.md`、`HANDOFF.md` 等)。要寫進文件的內容(新參數 `excludeNoAccount`、AI 資料格式變更)列在 MR 說明。
- 不推 `develop` / `main`、不 force push、不合併。
- 測試失敗時,不得刪除或放寬測試,也不得調高逾時門檻。

## 完成標準

1. `backend/` 與 `frontend/` 各自的 `npm run typecheck`、`npm test`、`npm run build` 全部通過。
2. 寫測試報告 `docs/test-reports/YYYY-MM-DD-av-reaccept-ra.md`。
3. 推送到 `origin` 與 `github`,開 MR → `develop`,只開不合併。MR 描述要有:
   - 用上表編號逐項說明處理方式。
   - 新的 API 參數。
   - AI 資料格式的變更前 / 後範例(遮罩個資)。
   - **審查者:Claude**。
4. 確認已推送後,在原 repo 執行 `git worktree remove ../NetOps-av-ra`。
