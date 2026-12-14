# NetOps 事件處理紀錄與管理報告（IR / RP）正式區上架清單（主機 3，10.10.130.122）

> 依據：`docs/INCIDENT-REPORT-PLAN.md`（§6 RP-4）、`docs/DATABASE.md`、`docs/API.md` §15–§16、`deploy/db/README.md`。
> **AI 不執行本清單的主機與資料庫指令**（機密、root、正式庫 migration；`AGENT.md` §6、§7.5）。所有步驟由需求方 / Maintainer 確認並執行。
> 前置：IR-3 ~ RP-4 已審查，測試區四輪驗收（含需求方 2026-12-07 自行驗收）已完成，驗收中修正的 B1–B11、N2–N6 已合併（NetOps !234–!237）。由 Maintainer 開 `develop` → `main` MR 合併上架。
> 驗收紀錄：`docs/archive/test-reports/2026-12-07-ir-rp-test-acceptance.md`；修正報告：`docs/test-reports/2026-12-07-ir-rp-acceptance-fix*.md`。

## 0. 上架前先知道

0. **Gateway 要先上（必須在 NetOps 合併 `main` 之前完成）**：Gateway MR !42（`develop` → `main`，內含 !41「放寬 gw-super-admin 的防提權檢查」）先合併，並**手動觸發 Gateway 的 `deploy-prod`**，確認完成後才能合併 NetOps `develop` → `main`。原因：`netops.report-page.manage` 的權限綁定只能由 `gw-super-admin` 補綁（見 §3 步驟 6），舊版 Gateway 擋下這個操作，會卡死報告功能（測試區驗收 B5）。
1. **不會重建 `netops-pa`（PA-560 Syslog 不中斷）**：IR / RP 全系列未修改 `pa-collector/` 與 `netops-pa` 的 Compose 設定。
2. **正式區 SQL Server 帳號已隔離**：DB-0 實機修補已於 `10.10.130.220` `giganexus_gw` 建立獨立帳號 `netops_prod_app` / `netops_prod_migrate`（並移除測試帳號），10 張業務表與防竄改 `DENY UPDATE, DELETE` 已由 `deploy/db/02-netops-tables.sql` 建立。
3. **正式區 migration 必須在開發機手動執行（不接 CI）**：`netops_prod_migrate` 密碼只於當次 shell 輸入，**不放主機 2 或主機 3**。
4. **主管不另開角色（K3）**：需要看管理報告的主管由系統負責人在 GigaItApp 指派既有角色 `netops-viewer`（唯讀，看不到報告草稿、不能標記或寫處理紀錄）。
5. **每日統計回補**：上線後由網管於「管理報告 › 每日統計狀態」或呼叫 `POST /api/netops/reports/rollups/backfill`，回補到各來源原始資料保留期內的最早一天（正式區 PA 威脅與 AD 皆 90 天，最早可算至 `today - 89` 天）；超過保留期的更早日期系統不寫 `0`，報告顯示「資料不足」。
   - **回補上限是 90 天**(取 PA 威脅與 AD 保留期的最大值;正式區兩者皆 90)。畫面有「回補近 30 天」「回補近 89 天」兩個按鈕;API 不帶 `days`(也不帶 `from` / `to`)時**預設 30 天**。超過保留期的日子記 `nodata`(不寫 0、不重試,報告顯示「資料不足」)。
   - **一般回補會跳過已經是 `ok` 的日子**（可中斷續跑）。要重算已 `ok` 的日子（例如修正了計算邏輯，或來源當時沒資料卻記成 0），用 API 帶 `force`，可用 `sources` 限定來源：`POST /api/netops/reports/rollups/backfill`，body `{"days":N,"force":true,"sources":["pa","ad"]}`（`sources` 可只給 `["ad"]` 或 `["pa"]`；`days` 最多 90；也可改用 `from` / `to`，格式 `YYYY-MM-DD`，`to` 最晚為昨天）。呼叫要帶 `X-CSRF-Token` 標頭（值取 cookie `gn_csrf`），回 202 與 `jobId`，進度查 `GET /api/netops/reports/jobs/{jobId}`。畫面上的「回補近 89 天」不帶 `force`。
6. **報告草稿是產生當下固化的內容**：日後若修正報告計算，既有草稿要「重新產生」才會生效；已發布的報告不會被改動。
7. **上線前注意（AD 資料）**：測試區的 AD 近幾天都是 0 筆（可能沒在收資料，原因待查，見 `docs/HANDOFF.md`），測試區 AD 每日統計 11-23 ~ 12-06 因此是 `failed`。正式區上線後回補完成要確認 **AD 的每日統計是 `ok`，不能是 `failed`**；若正式區 AD 也是 `failed`，先查 AD 收集是否正常，不要用 `force` 硬寫。

## 1. 這次帶上正式區的功能

| 項目 | 內容 |
| --- | --- |
| DB-0 / DB-1 | SQL Server 2012 schema `netops`（10 張表 + `netops.__netops_migrations`）、Drizzle 存取層、斷線轉 424 `NETOPS_DB_UNAVAILABLE` |
| IR-1 ~ IR-5 | 事件單後端（PA / AD 白名單、AD 不存 `message`、樂觀鎖、並行取號）、事件處理頁（清單 / 詳情抽屜 / 迷你時間線 / 時間線甘特圖 / 日曆）、PA / AD 六頁標記入口、`gateway-rbac.yaml` 群組 `netops.group.ops` 與權限節點 |
| RP-1 ~ RP-3 | 每日統計（03:30 排程 + 失敗重試 + 續跑回補）、週 / 月 / 季報告組合（R1–R7 固定內容 + R8 摘要與 AI 擬稿 + 發布 / 撤回歷史 + 04:00 排程）、管理報告頁與 A4 橫式列印樣式 |

## 2. 資料庫、設定與機密檢查

### 2.1 正式區 `netops.env`（主機 3 `/srv/giganexus/deploy/netops.env`）

| 變數 | 正式區值 | 備註 |
| --- | --- | --- |
| `NETOPS_DB_HOST` | `10.10.130.220` | SQL Server 2012 RTM |
| `NETOPS_DB_PORT` | `1433` | 預設 |
| `NETOPS_DB_NAME` | `giganexus_gw` | 沿用 Gateway 正式庫獨立 schema `netops` |
| `NETOPS_DB_USER` | `netops_prod_app` | **不可使用測試帳號 `netops_app`** |
| `NETOPS_DB_PASSWORD_FILE` | `/run/secrets/netops_db_password` | Compose 自動掛載 `/srv/giganexus/netops-secrets/netops_db_password`（主機 3 已寫入） |

- 正式區**不可**設定明文 `NETOPS_DB_PASSWORD`（啟動與 CI 皆會拒絕）。

### 2.2 開發機執行正式區 baseline migration（步驟 1）

於需求方開發機（具存取 `10.10.130.220` 權限），以 `netops_prod_migrate` 執行一次 baseline（表已存在，僅寫入 `netops.__netops_migrations` 紀錄並確認 `DENY`）：

```powershell
Set-Location 'd:\檔案分享\程式碼\GigaNexusAI\NetOps\backend'
$env:NETOPS_DB_HOST = '10.10.130.220'
$env:NETOPS_DB_PORT = '1433'
$env:NETOPS_DB_NAME = 'giganexus_gw'
$env:NETOPS_MIGRATE_USER = 'netops_prod_migrate'
$env:NETOPS_MIGRATE_PASSWORD = Read-Host -AsSecureString 'netops_prod_migrate password' | ForEach-Object { [Runtime.InteropServices.Marshal]::PtrToStringAuto([Runtime.InteropServices.Marshal]::SecureStringToBSTR($_)) }
try {
  npm run db:migrate
} finally {
  Remove-Item Env:NETOPS_DB_HOST, Env:NETOPS_DB_PORT, Env:NETOPS_DB_NAME, Env:NETOPS_MIGRATE_USER, Env:NETOPS_MIGRATE_PASSWORD -ErrorAction SilentlyContinue
}
```

## 3. 上架順序

1. **Gateway !42 部署**：Gateway `develop` → `main` MR（含 !41）合併，手動觸發 Gateway `deploy-prod`，確認完成。**這一步沒完成不要進行後面步驟**（§0 第 0 項）。
2. **開發機跑正式庫 baseline migration**（見 §2.2）。
3. **檢查主機 3 `netops.env`**：確認 `/srv/giganexus/deploy/netops.env` 設為 `giganexus_gw` / `netops_prod_app`，且 `/srv/giganexus/netops-secrets/netops_db_password` 存在（uid 1000、權限 400）。
4. **NetOps `develop` → `main` 並執行 `build-prod` / `deploy-prod`**：確認 `netops-api` 容器 `healthy`，日誌顯示新路由註冊為草稿且 `netops-pa` 未重建。
5. **發佈路由草稿與套用權限**：
   - 於正式區 GigaItApp 發佈新註冊的 `/api/netops/incidents*` 與 `/api/netops/reports*` 路由草稿。
   - 執行 `rbac-prod` 套用 `deploy/gateway-rbac.yaml`（新增群組「事件與報告」與 4 個權限節點，並更新 `netops-admin` / `netops-viewer`）。若 `rbac-prod` 比 `netops-api` 新路由註冊早跑，`includes` 會略過未註冊的 API 權限，須於 `netops-api` 註冊完畢後再重跑一次 `rbac-prod`。
   - 於 GigaItApp「選單管理」確認群組「事件與報告」排序與圖示。
6. **補綁 `netops.report.write`（手動，必做）**：以 `gw-super-admin` 登入正式區 GigaItApp「選單管理」，為權限節點 `netops.report-page.manage` 補綁 API 權限 `netops.report.write`。
   - 原因：`rbac-prod` 的 apply 只在節點**還沒有任何綁定**時才登記綁定；而 IR-5 已先讓這個節點綁了 `netops.ai.use`，所以 `netops.report.write` 不會被自動補上。沒補綁，管理報告的每日統計狀態、回補、草稿、重新產生、發布都會回 403。
   - 補綁後該使用者**重新登入**，呼叫 `GET /api/netops/reports/rollups/status` 要回 **200**（回 403 表示沒補到或沒重新登入）。
   - 這一步需要 Gateway !41 已上正式區（步驟 1）。
7. **啟動近 89 天每日統計回補**：以 `netops-admin` 登入正式區「事件與報告 › 管理報告」→ 點「每日統計狀態」→「回補近 89 天」，確認工作完成且無失敗日期（回補說明見 §0 第 5 項；要重算用 `force`）。
8. **上線後驗證**（先完成步驟 7 再驗）：
   - `netops-admin` 測試建單 / 加紀錄 / 時間線 / 日曆 / 各頁標記，並嘗試產生上一期週報草稿、AI 擬稿、發布。
   - **每日統計狀態**：開「每日統計狀態」看有沒有 `failed`；PA 與 AD 兩個來源都應為 `ok`（AD 的注意事項見 §0 第 7 項）。
   - **缺資料顯示**：報告若有缺漏日，頂端提示依來源分開寫（例如「PA 缺 3 天、AD 缺 7 天」），缺資料的區塊依來源顯示「資料不足」，不顯示 0。
   - **R7 事件處理甘特圖**：點事件條會導到事件處理頁並開啟該張單的詳情抽屜（網址 `/netops/ops/incidents?id=INC-…`）；關閉抽屜後網址的 `id` 消失。
   - **直接開 `/netops/ops/incidents?id=<單號>`**：合法單號開抽屜；格式錯誤或不存在的單號在抽屜內顯示明確提示，清單正常。
   - **A4 橫式列印 / 另存 PDF（亮色與暗色主題各一次）**：週報、月報、季報各看一次。版面為 A4 橫式、無側邊選單與頂端列、白底深色字（暗色主題也要清楚）、卡片無陰影圓角、圖表不被分頁切半、沒有網頁按鈕；關閉預覽後主題還原。
   - **季報 R2**：x 軸每週都有標籤，第 14 週看得到；月報 R2 x 軸天數與該月天數一致（30 天的月份沒有「Day 31」）。
   - `netops-viewer` 確認只看得到已發布報告、看不到草稿、看不到各頁「標記」按鈕與事件處理編輯按鈕；viewer 開 R7 事件條仍可開抽屜（唯讀）。沒有事件處理頁讀取權限的使用者，R7 事件條不能點。
   - 確認隔日台灣時間 03:30 自動產出前一天每日統計；下週一 04:00 自動產出週報草稿。

## 3.1 上線紀錄

| 日期 | 內容 | 版本 |
| --- | --- | --- |
| 2026-12-07 | 第一次上線：Gateway !42（含 !41）、NetOps !239（IR / RP 全系列與驗收修正） | main pipeline #1533 |
| 2026-12-07 | 第二次上線：NetOps !241（!240 上線後改善 P1–P5：週期下拉、對照前期日期、`nodata` 狀態、R5 排除私有網段） | main pipeline #1538 |

- 上線後唯讀驗證結果：`docs/archive/test-reports/2026-12-07-ir-rp-prod-verify.md`。
- 上線後仍待需求方操作的項目見 `docs/HANDOFF.md` 最上方。

## 4. 回滾

- **程式碼回滾**：以 GitLab CI 重新部署上一個 `main` 映像版本；`netops` schema 資料表皆為新增，不影響既有 PA / AD 功能。
- **臨時停用事件單 / 報告**：將主機 3 `netops.env` 的 `NETOPS_DB_HOST` 清空並重跑 `deploy-prod`，相關 API 改回 424 `NETOPS_DB_UNAVAILABLE`，PA / AD 所有功能維持正常運作。
