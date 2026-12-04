# NetOps 事件處理紀錄與管理報告（IR / RP）正式區上架清單（主機 3，10.10.130.122）

> 依據：`docs/INCIDENT-REPORT-PLAN.md`（§6 RP-4）、`docs/DATABASE.md`、`docs/API.md` §15–§16、`deploy/db/README.md`。
> **AI 不執行本清單的主機與資料庫指令**（機密、root、正式庫 migration；`AGENT.md` §6、§7.5）。所有步驟由需求方 / Maintainer 確認並執行。
> 前置：Claude 完成全部 IR-3 ~ RP-4 MR 統一審查、需求方完成測試區驗收後，再由 Maintainer 開 `develop` → `main` MR 合併上架。

## 0. 上架前先知道

1. **不會重建 `netops-pa`（PA-560 Syslog 不中斷）**：IR / RP 全系列未修改 `pa-collector/` 與 `netops-pa` 的 Compose 設定。
2. **正式區 SQL Server 帳號已隔離**：DB-0 實機修補已於 `10.10.130.220` `giganexus_gw` 建立獨立帳號 `netops_prod_app` / `netops_prod_migrate`（並移除測試帳號），10 張業務表與防竄改 `DENY UPDATE, DELETE` 已由 `deploy/db/02-netops-tables.sql` 建立。
3. **正式區 migration 必須在開發機手動執行（不接 CI）**：`netops_prod_migrate` 密碼只於當次 shell 輸入，**不放主機 2 或主機 3**。
4. **主管不另開角色（K3）**：需要看管理報告的主管由系統負責人在 GigaItApp 指派既有角色 `netops-viewer`（唯讀，看不到報告草稿、不能標記或寫處理紀錄）。
5. **每日統計回補**：上線後由網管於「管理報告 › 每日統計狀態」或呼叫 `POST /api/netops/reports/rollups/backfill`，回補到各來源原始資料保留期內的最早一天（正式區 PA 威脅與 AD 皆 90 天，最早可算至 `today - 89` 天）；超過保留期的更早日期系統不寫 `0`，報告顯示「資料不足」。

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

1. **測試區驗收完成**：確認 `develop` 測試區事件單建單 / 時間線 / 日曆 / 各頁標記 / 報告產生 / AI 擬稿 / 發布 / A4 列印與 `admin` / `viewer` 權限皆通過，且 SmartIT「立即比對」正常。
2. **開發機跑正式庫 baseline migration**（見 §2.2）。
3. **檢查主機 3 設定**：確認 `/srv/giganexus/deploy/netops.env` 設為 `giganexus_gw` / `netops_prod_app`，且 `/srv/giganexus/netops-secrets/netops_db_password` 存在（uid 1000、權限 400）。
4. **合併 `develop` → `main` 並執行 `build-prod` / `deploy-prod`**：確認 `netops-api` 容器 `healthy`，日誌顯示新路由註冊為草稿且 `netops-pa` 未重建。
5. **Gateway 發佈路由與套用權限**：
   - 於正式區 GigaItApp 發佈新註冊的 `/api/netops/incidents*` 與 `/api/netops/reports*` 路由草稿。
   - 執行 `rbac-prod` 套用 `deploy/gateway-rbac.yaml`（新增群組「事件與報告」與 4 個權限節點，並更新 `netops-admin` / `netops-viewer`）。若 `rbac-prod` 比 `netops-api` 新路由註冊早跑，`includes` 會略過未註冊的 API 權限，須於 `netops-api` 註冊完畢後再重跑一次 `rbac-prod`。
   - 於 GigaItApp「選單管理」確認群組「事件與報告」排序與圖示。
6. **啟動近 89 天每日統計回補**：以 `netops-admin` 登入正式區「事件與報告 › 管理報告」→ 點「每日統計狀態」→「回補近 89 天」，確認工作完成且無失敗日期。
7. **上線後驗證**：
   - `netops-admin` 測試建單 / 加紀錄 / 時間線 / 日曆 / 各頁標記，並嘗試產生上一期週報草稿、AI 擬稿、發布與 A4 橫式列印。
   - `netops-viewer` 確認只看得到已發布報告、看不到草稿、看不到各頁「標記」按鈕與事件處理編輯按鈕。
   - 確認隔日台灣時間 03:30 自動產出前一天每日統計；下週一 04:00 自動產出週報草稿。

## 4. 回滾

- **程式碼回滾**：以 GitLab CI 重新部署上一個 `main` 映像版本；`netops` schema 資料表皆為新增，不影響既有 PA / AD 功能。
- **臨時停用事件單 / 報告**：將主機 3 `netops.env` 的 `NETOPS_DB_HOST` 清空並重跑 `deploy-prod`，相關 API 改回 424 `NETOPS_DB_UNAVAILABLE`，PA / AD 所有功能維持正常運作。
