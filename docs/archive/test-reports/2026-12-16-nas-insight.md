# 群暉 NAS 分析儀表板與選單調整測試報告

- 日期：2026-12-16
- 分支：`feature/nas-insight`（基於最新 `origin/develop` `90c1c48`，目標 `develop`，squash 合併）
- 規格來源：`docs/archive/GEMINI-PROMPT-NS-INSIGHT.md`、`docs/NAS-SYSLOG-PLAN.md` §5 / §6 / NQ8 / NQ26、`docs/UI-GUIDE.md`、`docs/archive/test-reports/2026-12-16-ns-11-acceptance.md`

---

## 1. 變更摘要

### 1.1 選單改名、排序與脫離群組辨識（Commit `9694fa6`）
- `deploy/gateway-rbac.yaml`（**敏感變更**）：更新「群暉 NAS」群組 5 個選單節點 `name` 與 `sort`：
  1. `總覽`（`/nas/overview`，`sort: 10`）
  2. `分析儀表板`（`/nas/findings`，`sort: 20`）
  3. `熱力圖`（`/nas/heatmap`，`sort: 30`）
  4. `事件查詢`（`/nas/events`，`sort: 40`）
  5. `設定`（`/nas/settings`，`sort: 50`）
  - 權限代碼、路由、`includes` 與角色綁定（`netops-admin` / `netops-viewer`）均未更動；`netops-viewer` 仍僅見「總覽」與「熱力圖」。
- `frontend/src/router.ts`：同步調整路由順序、標題、副標與圖示；核對本專案無全域搜尋／最近使用元件，麵包屑已帶群組名（`群暉 NAS / 總覽`），另將 `router.afterEach` 的 `document.title` 改為帶群組前綴（如 `群暉 NAS › 分析儀表板 - 資訊網通管理系統`）避免與 PA／AD 分頁混淆。

### 1.2 後端唯讀彙總 API `GET /v1/nas/insight`（Commit `a72efa3`）
- `backend/src/infra/clickhouse/nas-reader.ts`：新增 14 支唯讀查詢，全數使用常數表名與 `query_params`，優先查 `nas_file_5m` / `nas_heat_*`，僅必要時查 `nas_file_ops` / `nas_events`；不新增資料庫 migration。
- `backend/src/modules/nas/{correlation,service,routes}.ts`：
  - 新增 `GET /v1/nas/insight`（`x-permission: netops.nas-log.read`、`x-audit-level: meta`、含 `x-gherkin`；`netops-viewer` 無法存取）。
  - 支援 `hours`（1–168，預設 24）、自訂 `from` / `to`（最長 31 天）與 `tab`（`all` / `files` / `ransomware` / `access` / `quality`）；單支 8 秒逾時（< 10 秒 D6），部分區塊失敗隔離標示 `dataComplete: false`。
  - 頁籤 A 部門對應於回應當下即時查 AD 目錄（D50 ① 不快取），對不到歸「未對應」，AD 查詢失敗標示 `departmentsAvailable: false` 絕不當 0。
  - 頁籤 B 區分 Office `.tmp` ↔ 文件副檔名互換與其他改副檔名；僅做呈現，未改動 `rules.ts` 研判與門檻。
  - 頁籤 C 沿用 `correlation.ts` 判斷外部網域帳號，不查詢亦不回傳未收集之檔案讀取／寫入資料。
  - 頁籤 D 回報發現依嚴重度／規則分布、每小時接收量及 Redis 主機／全域累計丟棄狀態（`hasHostDropWarning`），未畫假趨勢線，未更動 `backend/src/nas-receiver/`。
- `backend/src/modules/ai/{routes,service}.ts`、`backend/src/app.ts`：`kind: 'nas-insight'` 支援自訂 `from` / `to`，維持零檔案路徑／檔名／日誌原文白名單。

### 1.3 前端 4 頁籤分析儀表板（Commit `32ad254`）
- `frontend/src/pages/nas/{Findings,NasInsightFilesTab,NasInsightRansomwareTab,NasInsightAccessTab}.vue`、`frontend/src/api/{nas,ai}.ts`：
  - 採 4 頁籤架構（預設頁籤 A「檔案操作」、頁籤 B「勒索軟體監看」、頁籤 C「存取與登入」、頁籤 D「發現與接收品質」合併原發現清單與接收品質狀態）。
  - 100% 保留原發現頁功能（發現清單、30 條規則目錄、證據抽屜、AI 分析此發現、開事件單、404 重新整理提示、`dataComplete` / `notes` / `stale`）。
  - 時間區間（24h／3d／7d／自訂起訖）隨時可見且可一鍵清除；超過保留期標示最早有資料時間；支援點圖表／排行下鑽事件查詢頁並帶入區間與篩選條件；頁首 AI 摘要支援自訂區間；支援 4 種主題與 `prefers-reduced-motion`；前端畫面文字零內部代號。

### 1.4 獨立 Commit：NS-11 P2／P3 順手修正（Commit `0deee3c`）
- **P2（`frontend/src/pages/nas/Events.vue`）**：新增可見起時／迄時輸入框、隨時可見之目前區間列與「清除區間」按鈕；監聽 `route.query` 變更自動同步與重置殘留條件，並支援 `tab`／`share`／`ext` 下鑽參數。
- **P3（`frontend/src/pages/nas/{Overview,Settings}.vue`）**：總覽頁新增主機層級丟棄警示徽章與警告提示並移除 `NQ26` 文案；設定頁補註 AD `4776` 並移除 `NQ5` 文案。

---

## 2. 測試項目與結果

### 2.1 後端檢查與單元測試
| 項目 | 指令 | 結果 |
| --- | --- | --- |
| TypeScript 型別檢查 | `cd backend && npm run typecheck` | 通過（0 錯誤） |
| SQL Server 2012 靜態檢查 | `cd backend && npm run db:check-2012` | 通過（0 違規） |
| 後端正式建置 | `cd backend && npm run build` | 通過 |
| 全部後端單元測試 | `cd backend && npm test` | **1,139 通過 / 0 失敗 / 0 略過**（292 suites） |
| 整合測試（ClickHouse + Redis） | `npm run test:int`（CI `check:ingest-int`） | 通過（GitLab CI Pipeline `#1808` `check:ingest-int` 100 秒通過） |

### 2.2 前端檢查與元件測試
| 項目 | 指令 | 結果 |
| --- | --- | --- |
| Vue TypeScript 型別檢查 | `cd frontend && npm run typecheck` | 通過（0 錯誤） |
| 全部前端單元／元件測試 | `cd frontend && npm test` | **68 檔 / 546 通過 / 0 失敗 / 0 略過** |
| 前端正式建置 | `cd frontend && npm run build` | 通過（`vite build` 成功） |

### 2.3 本批新增關鍵測試覆蓋清單
- **後端 `backend/test/unit/nas-insight.test.ts`（7 項）**：
  1. 路由 OpenAPI 權限與稽核：`GET /v1/nas/insight` 綁定 `netops.nas-log.read`、`x-audit-level: meta`、具 `x-gherkin`，未授權角色存取被拒。
  2. 參數驗證：`hours` 越界、起訖顛倒、超過 31 天跨度均回 400。
  3. 部門對應失敗隔離：AD 目錄失敗時僅 `files.departmentsAvailable = false`、`files.dataComplete = false` 且帶失敗原因，其餘排行照常回傳且絕不填 0。
  4. 部分區塊查詢失敗隔離：單一區塊 ClickHouse 失敗時僅該區塊標 `dataComplete: false`，其餘正常區塊照常回傳。
  5. 超過保留期標示：查詢範圍早於 `earliestAt` 時標示 `exceededRetention: true` 與最早時間，不補 0。
  6. Office `.tmp` 暫存檔互換區分：`isTempFileSwap` 正確區分 `.tmp ↔ .docx/.xlsx` 與 `.docx → .locked` 等其他改副檔名，且 `ransomware` 區塊分開計數。
  7. 主機層級丟棄警示與 `nas-insight` 自訂範圍 AI 白名單：主機丟棄 3,986 筆（全域丟棄 0）時 `hasHostDropWarning: true`；AI `nas-insight` 接受自訂 `from` / `to` 且不外洩檔案路徑、檔名與日誌原文。
- **前端 `frontend/test/nas.mount.test.ts`（10 項，全數通過）**：
  1. 選單新名稱與排序：`admin` 依序見 `總覽` → `分析儀表板` → `熱力圖` → `事件查詢` → `設定`；`viewer` 仍僅見 `總覽` 與 `熱力圖`，進 `/nas/events` 等導向 `/403`。
  2. 原發現頁完整回歸（頁籤 D）：6 種規則狀態、`dataComplete` 與 `notes` 分流、`stale` `HH:mm`、關聯標籤、點列開證據抽屜遇 404 顯示「時間窗已變動，請重新整理清單」與重整鈕。
  3. 4 頁籤分析儀表板掛載切換：預設頁籤 A 顯示目前區間與部門失敗警告、頁籤 B 預設顯示 `.locked` 並可切「暫存檔互換」看 `.tmp`、頁籤 C 顯示外部網域帳號與電腦名稱且不含讀取／寫入圖表、頁籤 D 顯示主機丟棄 3,986 警示、全頁零 `NQ26`／`D50` 內部代號。
  4. NS-11 P2 事件查詢頁：顯示目前區間、支援下鑽 `tab=file-ops` 與 `share`、點「清除區間」清空 `from`／`to`、`route.query` 變空時自動重置殘留篩選。
  5. NS-11 P3 總覽與設定頁：總覽頁顯示主機丟棄 3,986 警示且零 `NQ26`；設定頁註明 AD `4776` 且零 `NQ5`。

---

## 3. 部署與後續待辦提醒
1. **發佈 Gateway 草稿**：本批新增 `GET /v1/nas/insight`，合併部署後須至 GigaItApp 發佈 Gateway 草稿，否則測試區會回 404。
2. **套用 RBAC 選單變更**：`deploy/gateway-rbac.yaml` 變更屬敏感檔案，須經審查確認後由 `rbac-test` / `rbac-prod` 套用，使測試區／正式區側邊選單更新為新名稱與排序。
3. **不在本批範圍**：NS-11 P1（接收端限速丟 log 修正）與新勒索副檔名偵測規則皆屬獨立批次，本批未改動 `backend/src/nas-receiver/` 與 `backend/src/modules/nas/rules.ts`。
