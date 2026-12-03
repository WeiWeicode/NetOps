# AV 複驗修正第 3 批（後端 + 前端）測試報告

## 1. 環境

| 項目 | 內容 |
| --- | --- |
| 日期 | 2026-12-03 |
| 分支 | `fix/av-reaccept-ra`（基於 `origin/develop` `fd90b6f`） |
| 工作目錄 | `../NetOps-av-ra`（獨立 worktree） |
| 執行環境 | Windows 10 本機，`backend/` 與 `frontend/` 皆經 `npm ci` 安裝相依 |
| 執行指令 | `backend/`：`npm run typecheck`、`npm test`、`npm run build`<br>`frontend/`：`npm run typecheck`、`npm test`、`npm run build` |

## 2. 結果

| 項目 | 指令 | 通過 | 失敗 | 略過 | 備註 |
| --- | --- | --- | --- | --- | --- |
| 後端型別檢查 | `backend/ npm run typecheck` | 通過 | 0 | 0 | `tsc -p tsconfig.json --noEmit` 無錯誤 |
| 後端單元測試 | `backend/ npm test` | 713（182 suites） | 0 | 0 | 耗時 113.96s；新增 3 項測試涵蓋 RA-01、RA-02、RA-03 |
| 後端正式建置 | `backend/ npm run build` | 通過 | 0 | 0 | `tsc -p tsconfig.build.json` 無錯誤 |
| 前端型別檢查 | `frontend/ npm run typecheck` | 通過 | 0 | 0 | `vue-tsc --noEmit -p tsconfig.json` 無錯誤 |
| 前端單元與掛載測試 | `frontend/ npm test` | 414（49 檔） | 0 | 0 | 耗時 27.08s；新增 2 項掛載測試涵蓋 RA-01 與 L1(!215)；PA 相關測試全過 |
| 前端正式建置 | `frontend/ npm run build` | 通過 | 0 | 0 | Vite 建置 5.80s 完成 |

### 本次新增之測試項目

- `backend/test/unit/ad-viz.test.ts`：
  - **RA-01**：驗證 ClickHouse `adWhere` 與 FTP `buildAdFilter` 皆支援 `excludeNoAccount=true`，排除 `event_id = 4776` 且帳號空白的事件，保留有帳號的 4776 與 4625 / 4771。
  - **RA-03 / RA-02**：驗證 `runAdSlice` 於 `metric=fail` 時，計算 `summary.noAccount` 的 SQL 不受 `FAIL_WHERE` 篩選影響（`noAccount > 0`），並回傳 `pairs`（`account × ip × reason`）及 `mergeAdSlices` 正確合併 `pairs`。
- `backend/test/unit/ai-explain-ad.test.ts`：
  - **RA-02**：驗證 `adSliceContext` 有 `pairs` 時改送「帳號 × 來源 IP × 原因配對統計」並附 IP 對照表類別（本人電腦 / 已登記 / 未登記），不再輸出獨立的 Top 10 帳號 / 來源 IP 排行；並驗證 `AD_EXPLAIN_PROMPT` 含禁止自行推論配對、未登記 IP 不可稱伺服器、列舉數量須與實際筆數一致等限制。
- `frontend/test/adViz.mount.test.ts`：
  - **RA-01**：驗證 C1 登入失敗卡片與熱力圖時段抽屜（`metric=fail`）下鑽帶 `excludeNoAccount=true`；「無帳號的驗證失敗」區塊下鑽不帶 `excludeNoAccount`。
  - **L1(!215)**：驗證「無帳號的驗證失敗」表格中工作站為空白的列點擊時不觸發下鑽。
- `frontend/test/ad3.mount.test.ts`：
  - **RA-01**：驗證 `/ad/search?from=…&to=…&eventId=4625,4771,4776&excludeNoAccount=true` 正確還原「排除無帳號的 4776」勾選、呼叫查詢與匯出 CSV 皆帶 `excludeNoAccount: true`，且可取消勾選重查。

## 3. 失敗項目

無失敗項目。

## 4. 可能問題與觀察到的潛在風險

1. **並行執行前後端全量測試的 CPU 競爭**：同時執行 `backend/ npm test` 與 `frontend/ npm test` 時，`frontend/test/viz.mount.test.ts`（既有 PA `Insight.vue` 整合測試）曾出現 15s 逾時；單獨執行 `frontend/ npm test` 時 49 檔 414 項全數通過（27.08s）。CI 中 `check:backend` 與 `check:frontend` 若分開執行則不受影響。
2. **既有測試環境訊息（未動到）**：`warroom.mount.test.ts` 仍有 1 次 `ECONNREFUSED :3000`、`policyRuleDrawerPages.mount.test.ts` 有 `RouterLink` Vue warn、Vite 建置 `echarts` chunk（911.77 kB）超過 500 kB 提示，皆屬既有項目。
3. **文件同步**：依規範本次未改動 `docs/API.md`、`docs/HANDOFF.md`，新參數 `excludeNoAccount` 與 AI 資料格式變更已列於 MR 描述供後續補入文件。

## 5. 建議的處理項目

1. 本批 4 項修正（RA-01、RA-02、RA-03、L1(!215)）已全數完成並通過前後端驗證，交由 **Claude** 審查 MR 與合併後進行測試區瀏覽器複驗（驗證「今天」C1 登入失敗卡片筆數 = 下鑽明細筆數、時段 AI 解讀不再配錯來源/帳號/原因、`metric=fail` 抽屜 `noAccount > 0`）。
