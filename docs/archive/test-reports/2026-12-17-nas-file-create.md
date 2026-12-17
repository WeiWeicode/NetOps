# 群暉 NAS「建立」檔案 log 與危險檔案提示測試報告（MR-B）

- 日期：2026-12-17
- 分支：`feature/nas-file-create`（基於 `fix/nas-acceptance-2` `e50d708`，依賴 MR-A `!344`，目標 `develop`，合併順序 A → B）
- 規格來源：需求方 2026-12-16 新需求（NAS 2026-12-17 起新增「建立」檔案 log 與危險／程式檔案提示）
- 真實樣本狀態：**待真實樣本驗證**（詳見 §1 B0）

---

## 1. 變更摘要

### B0 真實樣本與 Schema 確認
- 確認解析端 `backend/src/ingest/nas-rows.ts`（第 581、680 行）已完整支援 `action = 'create'`，且 `deploy/clickhouse/migrations/008-ns7-nas-syslog.sql` 的 `nas_file_ops`、`nas_file_5m`（含 `uniq_dirs`、`ext`、`path`）已原生支援 `create` 動作；**本批未修改任何資料庫 schema 或 migration，亦未猜測修改 receiver / ingest 解析邏輯**。
- 本開發環境無法直接登入測試區 BFF 取得即時 session，且 NAS 端預定於 2026-12-17 啟用「建立」檔案 log；依規格已完成 B1–B4 程式與完整假資料測試，並於 MR 描述標記「**待真實樣本驗證**」。上線測試區收到真實 `create` 日誌後，請依 B0 補充量測一日筆數與尖峰 5 分鐘筆數，確認未超出 `NETOPS_NAS_FILE_STREAM_MAXLEN`（15,000）與 ClickHouse 保留天數。

### B1 恢復建立相關規則與畫面獨立計數
- 收集範圍調整為 Move / Delete / Rename / **Create**（Write、Read、權限異動仍不收集）。
- **NF-3（`短時間跨多資料夾大量建立檔案`）**：`sampleStatus` 由 `no-source` 改為 `ready`，只用 `action = 'create'` 計算（排除 `write`），沿用門檻 `NF-3`（預設 1,000 / 5m）與 `NF-3_DIRS`（預設 20 資料夾），沿用服務帳號白名單。
- **NF-4（`多資料夾建立疑似勒索信檔案`）**：`sampleStatus` 由 `no-source` 改為 `ready`，以不分大小寫線性萬用字元比對 `ransomNotePatterns`（預設 `*README*.txt`、`*DECRYPT*`、`*RECOVER*`、`*RESTORE*`、`HOW_TO_*`），15 分鐘內跨 `NF-4`（預設 3）個以上資料夾觸發 `critical`。
- **NF-6（`非上班時段大量檔案操作`）**：納入 `create` 動作。
- **總覽 KPI 與分析儀表板頁籤 A（檔案操作）**：`Overview.vue` 新增獨立「檔案建立」KPI 與趨勢長條；`NasInsightFilesTab.vue` 於 KPI、趨勢、Top 10 帳號（含「建立」篩選）、Top 10 部門、Top 10 共用資料夾將刪除／改名／搬移／建立四者分開計數、不混算。

### B2 新規則 NF-8（建立危險類型檔案）
- `backend/src/modules/nas/rules.ts` 新增 `NF-8`（`NAS_DANGEROUS_FILE_CREATE`），15 分鐘窗依帳號聚合：
  - `dangerousExtensions`（預設 42 種，不含 `docm`/`xlsm`/`pptm`/`zip`/`7z`/`rar`）：同帳號 15m 建立 ≥ 1 → `medium`；≥ `NF-8`（預設 20）或跨 ≥ `NF-8_SHARES`（預設 3）個共用資料夾 → `high`；`js` 僅計算套件目錄（`packageDirMarkers`）以外。
  - `hashLeakExtensions`（預設 `scf, library-ms, searchconnector-ms, url`）：單一個即 `high`，**不受 `dangerousAllowShares` 白名單豁免**。
  - `countOnlyExtensions`（預設 `lnk`）：< `NF-8_LNK`（預設 20）不提示，≥ 20 → `medium`。
  - `dangerousAllowShares`（預設空陣列）：豁免 `dangerousExtensions` 與 `countOnlyExtensions`，絕不豁免 `hashLeakExtensions` 與偽裝副檔名。
  - **偽裝副檔名（單一個即 `high`，不受門檻與白名單影響）**：
    - 雙副檔名：倒數第二個副檔名為常見文件／壓縮／圖片格式（`pdf, doc, docx, xls, xlsx, ppt, pptx, txt, jpg, jpeg, png, zip, rar, 7z`）且最後副檔名落在 `dangerousExtensions` 或 `hashLeakExtensions`（例：`報價單.pdf.exe`），證據標示「`雙副檔名`」。
    - Unicode 方向控制字元（`U+202E`、`U+202D`、`U+2066`–`U+2069`）：證據標示「`方向控制字元`」；前端抽出 `escapeBidiChars()` 並接於 `formatNasMovePath()` 與事件 `target` 顯示，一律轉為可見的 `[U+202E]` 等標記，防止視覺反轉偽裝。
  - 證據摘要僅含共用資料夾名稱、副檔名分布、筆數與判定原因；完整路徑與檔名僅於 admin 證據抽屜（`GET /v1/nas/findings/:key`）顯示，**絕不送 AI**（維持白名單單一出口）。

### B3 新規則 NF-9（大量建立程式 / 套件檔）與分析圖表
- `backend/src/modules/nas/rules.ts` 新增 `NF-9`（`NAS_CODE_PACKAGE_BURST`），比對 `codeFileExtensions`（預設 12 種）或路徑含 `packageDirMarkers`（預設 5 種目錄標記）：
  - 同帳號 15 分鐘 ≥ `NF-9`（預設 500）→ `info`（摘要載明「`疑似安裝套件或複製專案到 NAS`」）；≥ `NF-9_HIGH`（預設 5,000）或跨 ≥ `NF-9_SHARES`（預設 3）個共用資料夾 → `medium`。
  - 可透過 `codeBurstEnabled`（預設 `true`）於設定頁停用。
- `backend/src/infra/clickhouse/nas-reader.ts`、`service.ts`、`frontend/src/pages/nas/NasInsightFilesTab.vue`：於分析儀表板「檔案操作」頁籤新增「**建立的危險 / 程式檔**」卡片（依副檔名分組長條圖 + Top 10 帳號表，支援點擊帳號下鑽 `action=create` 明細）。

### B4 設定頁與 32 條規則目錄
- `backend/src/infra/store/nas.ts`、`backend/src/modules/nas/settings.ts`、`backend/src/modules/nas/routes.ts`：
  - 新增全部欄位預設值與驗證（副檔名自動轉小寫、去掉前導點、去重，每個清單最多 200 個；維持 409 版本衝突樂觀鎖）。
- `frontend/src/pages/nas/Settings.vue`：新增 `NF-9` 開關、兩組分組清單編輯卡片（危險檔案與勒索信清單、程式／套件檔清單），每個清單旁皆附一句白話用途說明，並顯示中文門檻標籤。
- 規則目錄擴充為 **32 條**（新增 `NF-8`、`NF-9`），全部對外文字通過 A4 零內部代號正則檢查（不含 `NQ*`、`D*`、`NS-*`）。

---

## 2. 測試環境與執行結果

### 2.1 後端檢查與測試
| 項目 | 指令 | 結果 |
| --- | --- | --- |
| TypeScript 型別檢查 | `cd backend && npm run typecheck` | 通過（0 錯誤） |
| SQL Server 2012 靜態檢查 | `cd backend && npm run db:check-2012` | 通過（0 違規） |
| 後端建置 | `cd backend && npm run build` | 通過 |
| 後端單元測試 | `cd backend && npm test` | **1,149 通過 / 0 失敗 / 0 略過**（292 suites） |
| 整合測試（ClickHouse + Redis） | CI `check:ingest-int` | 本機無 Docker，交由 MR pipeline 驗證 |

### 2.2 前端檢查與測試
| 項目 | 指令 | 結果 |
| --- | --- | --- |
| Vue TypeScript 型別檢查 | `cd frontend && npm run typecheck` | 通過（0 錯誤） |
| 前端單元／元件測試 | `cd frontend && npm test` | **68 檔 / 548 通過 / 0 失敗 / 0 略過** |
| 前端建置 | `cd frontend && npm run build` | 通過（`vite build` 成功） |

---

## 3. 新增關鍵測試覆蓋

- **後端 `backend/test/unit/nas-rules.test.ts`**：
  - 32 條規則目錄狀態檢查（`NF-3`/`NF-4`/`NF-8`/`NF-9` 啟用、`NF-9` 隨 `codeBurstEnabled=false` 切為 `停用`、僅 `NF-5` 為 `no-source`）與全部 32 條零內部代號正則驗證。
  - **B1**：`NF-3` 忽略 `write`、達門檻 `create` 觸發 `medium`、服務帳號白名單排除；`NF-4` 2 資料夾不觸發、3 資料夾不分大小寫命中觸發 `critical` 且證據摘要不含路徑與檔名。
  - **B2（全部指定情境）**：一般危險檔 1 個 → `medium`；20 個或跨 3 共用資料夾 → `high`；`.url` 1 個 → `high`；`.lnk` 19 個不提示、20 個 → `medium`；`報價單.pdf.exe` → `high`（雙副檔名）；含 `U+202E` → `high`（方向控制字元）；白名單共用資料夾內 `.exe` 不提示，但 `.scf` 與雙副檔名仍 `high`；`.xlsm`/`.docm`/`.zip` 不提示；`.js` 於 `node_modules/` 內不提示 NF-8、目錄外 → `medium`。
  - **B3**：`NF-9` 499 不觸發、500 → `info`（含「疑似安裝套件或複製專案到 NAS」）、跨 3 共用資料夾 → `medium`、`codeBurstEnabled=false` 不觸發。
  - **B4**：副檔名大小寫／前導點／去重正規化、套件目錄標記正規化、超過 200 項驗證錯誤、`NF-8`／`NF-9` 門檻驗證。
- **後端 `backend/test/unit/nas-insight.test.ts`**：
  - `/v1/nas/overview` 回傳獨立 `kpi.fileCreate`；`/v1/nas/insight?tab=files` 分開統計 `create` 並回傳 `createdRiskFiles`（含副檔名分類與帳號姓名補值）。
  - `NF-8` 發現清單不含檔名、admin 證據抽屜顯示完整路徑與檔名、`POST /v1/ai/explanations`（`nas-finding`）攔截驗證絕不外洩完整路徑與檔名。
- **前端 `frontend/test/nas.mount.test.ts`**：
  - `escapeBidiChars` / `formatNasMovePath` 與 `Findings.vue` 證據抽屜掛載驗證：含 `U+202E` 檔名於畫面顯示為 `[U+202E]` 且 DOM 不含原始反轉字元。
  - `Overview.vue` 獨立顯示「檔案建立」KPI；`Findings.vue` 頁籤 A 顯示「建立的危險 / 程式檔」卡片，頁籤 D 顯示 32 條規則目錄。
  - `Settings.vue` 顯示所有分組新清單與 `NF-9` 開關，儲存時完整送出新欄位。

---

## 4. 風險與後續事項

1. **待真實樣本驗證（B0）**：待測試區 NAS 於 2026-12-17 開啟「建立」日誌後，請查驗 `GET /api/netops/nas/file-ops?action=create` 樣本格式，並量測每日與尖峰 5 分鐘 `create` 筆數確認容量。
2. **合併順序**：本 MR 依賴 MR-A（`!344`），請先合併 MR-A 再合併 MR-B。
3. **文件更新（交由 Claude 統一維護）**：詳見回報清單（`API.md`、`NAS-SYSLOG-PLAN.md`、`PROJECT-MAP.md` 等）。

---

## 2026-12-17 Claude 修正

需求方指定由 Claude 修正;審查(`code-reviewer`、`security-auditor` 子代理)與處理見 `docs/archive/reviews/2026-12-17-nas-file-create.md`。

### 1. 環境

- 分支:`feature/nas-file-create`,修正 commit `49e8787`,並合併 `fix/nas-acceptance-2`(`df04266`)
- 部署區:本機(未寫入測試區);指令由 test-runner 子代理依序執行:`backend` `npm run typecheck`、`npm run build`、`npm test`;`frontend` `npm run typecheck`、`npm test`、`npm run build`

### 2. 結果

| 目錄 | 指令 | 結果 |
| --- | --- | --- |
| backend | typecheck、build | 通過 |
| backend | `npm test` | 1160 / 1160 通過(0 失敗、0 略過,約 128 秒) |
| frontend | typecheck、build | 通過 |
| frontend | `npm test` | 548 / 548 通過 |

本機沒有 Docker,`test:int`(含新增的真 ClickHouse 候選 / 彙總查詢案例)由 MR pipeline `check:ingest-int` 執行。

### 3. 失敗項目

無。

### 4. 修正與新增測試

- **大量資料(note 2182,測試區每 5 分鐘 7–9 千筆 create、幾乎同一帳號)**:規則原本取全部建立明細,上限 5 萬筆,24 小時只看得到最近約 30 分鐘。改為 ClickHouse 只回 NF-4 / NF-8 候選、NF-9 在 SQL 彙總。測試:`nas-api.test.ts`(SQL 與參數)、`nas-api.int.test.ts`(真 ClickHouse:7 種建立樣本只回 5 筆候選、程式檔彙總 21 筆)。
- **NF-3 重複發現**:照需求方決定不加白名單、不調門檻。同帳號 24 小時每 5 分鐘 8,000 筆 → 1 筆;每小時 20 分鐘低於門檻 → 1 筆;中午停 1 小時 → 2 筆。
- **NF-9**:連續 11 窗各 500 筆(合計 5,500)→ info;單窗 5,000 或單窗跨 3 個共用資料夾 → medium;SQL 彙總輸入與明細自行彙總結果一致。
- **檔名邊界**:`invoice.pdf .exe`、`.hidden.pdf.exe` 判雙副檔名;方向控制字元檔名的非副檔名文字不進摘要;套件目錄內 `logo.png.js` 不提示、目錄外 high。
- **前端**:全部 Bidi_Control 顯示為 `[U+XXXX]`。

### 5. 可能問題與建議

1. **查詢耗時未實測**:24 小時 findings 仍要掃約 200 萬筆的 `path` 欄,預期秒級以內(另有 8 秒逾時與快取回退)。第三次驗收時在測試區量測。
2. **`ruleFile5m` 上限**:加入 create 後 5 分鐘彙總列數增加,上限 5 萬列;超限會標 `dataComplete: false`。驗收時確認 24 小時列數。
3. **預設勒索信樣式誤判**:`*README*.txt`、`*RESTORE*` 會命中一般文件,3 個資料夾即 critical;驗收時觀察。
4. **偶發**:frontend 測試 stderr 有約 20 筆 `ECONNREFUSED localhost:3000`(既有現象,不影響結果);echarts chunk 969 kB 警告。
5. **待需求方決定**:NF-8 偵測的方向控制字元範圍是否擴大;事件查詢頁顯示完整路徑是否在允許範圍(見審查紀錄)。
