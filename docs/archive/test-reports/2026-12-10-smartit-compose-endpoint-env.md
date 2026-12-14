# 測試報告:Compose 傳入 `NETOPS_ENDPOINT_*` 環境變數(SmartIT §11 #1,敏感變更)

## 1. 環境

- **分支**:`fix/smartit-compose-endpoint-env`(從最新 `origin/develop` `fe29c7a` 建立)
- **部署區**:本機開發環境(Windows,Docker CLI 29.7.2,Node.js >= 22)
- **執行指令**:
  - `docker compose -f deploy/docker-compose.yml config`(以非機密佔位參數驗證未設與覆寫兩種情況)
  - `backend/`:`npm run typecheck`、`npm run build`、`npm test`

## 2. 結果

| 項目 | 通過 | 失敗 | 略過 | 耗時 |
| --- | ---: | ---: | ---: | --- |
| `docker compose -f deploy/docker-compose.yml config`(未設) | 1 | 0 | 0 | <1s |
| `docker compose -f deploy/docker-compose.yml config`(覆寫) | 1 | 0 | 0 | <1s |
| `backend` `npm run typecheck` | 1 | 0 | 0 | ~5s |
| `backend` `npm run build` | 1 | 0 | 0 | ~5s |
| `backend` `npm test` | 912 | 0 | 0 | 87.3s |

### 傳入變數清單與「未設定時行為不變」驗證

全部 8 個由 `backend/src/config.ts`(`loadEndpointsConfig`)讀取的 `NETOPS_ENDPOINT_*` 變數皆以 `${VAR:-}` 傳入 `netops-api`:

| 變數 | 程式預設值 | 空字串處理(`config.ts`) |
| --- | --- | --- |
| `NETOPS_ENDPOINT_ZONE_DEPT_CODES` | `S18*`(設 `-` 關閉) | `splitBy` 回 `[]` → `zoneDeptCodes([])` 用預設 `['S18*']` |
| `NETOPS_ENDPOINT_ZONE_NAME_PATTERNS` | 空陣列 | `splitBy` 回 `[]` → `validateNamePatterns([])` 回 `{ valid: [], invalid: [] }` |
| `NETOPS_ENDPOINT_AV_STANDARD_SORTS` | `19,20,22` | `splitBy` 回 `[]` → 用預設 `[19, 20, 22]` |
| `NETOPS_ENDPOINT_DISK_LOW_PCT` | `10`(1–90) | `int()` 遇空字串回 fallback `10` |
| `NETOPS_ENDPOINT_MEMORY_LOW_MB` | `4096`(256–131072) | `int()` 遇空字串回 fallback `4096` |
| `NETOPS_ENDPOINT_SSD_LOW_HEALTH` | `80`(1–100) | `int()` 遇空字串回 fallback `80` |
| `NETOPS_ENDPOINT_REBOOT_DAYS` | `30`(1–3650) | `int()` 遇空字串回 fallback `30` |
| `NETOPS_ENDPOINT_MACHINE_AGE_YEARS` | `5`(1–30) | `int()` 遇空字串回 fallback `5` |

- `docker compose config` 在未設定上述變數時,8 個欄位全部渲染為 `""`;設定 `NETOPS_ENDPOINT_DISK_LOW_PCT=15`、`NETOPS_ENDPOINT_ZONE_DEPT_CODES=S18*,S19*` 時正確傳入覆寫值。
- 單元測試 `backend/test/unit/endpoints.test.ts` 新增斷言:`loadEndpointsConfig` 傳入 8 個空字串與傳入 `{}` 的輸出完全 `deepEqual`,且 `startupWarnings` 為空陣列。

## 3. 失敗項目

無。

## 4. 可能問題與觀察到的潛在風險

1. **敏感變更(部署設定)**:修改 `deploy/docker-compose.yml` 與 `deploy/*.env.example` 屬 `AGENT.md` 定義之敏感變更,合併前須經 Claude 審查並留審查紀錄。
2. **另外發現(`loadEndpointsConfig` 其餘非 `NETOPS_ENDPOINT_*` 變數)**:`backend/src/config.ts` 第 590–626 行另有 `NETOPS_KNOWN_ISSUES_ENABLED`、`NETOPS_KNOWN_ISSUES_URLS`、`NETOPS_KNOWN_ISSUES_INTERVAL_MS`、`NETOPS_KNOWN_ISSUES_TIMEOUT_MS`、`NETOPS_KNOWN_ISSUES_MAX_BYTES` 與 `NETOPS_AUDIT_BULK_UPLOAD_MB` 未傳進 `docker-compose.yml`;本次不在 `NETOPS_ENDPOINT_*` 範圍內,未順手修改,留待後續評估。

## 5. 建議的處理項目

- 由 Claude 審查本 MR 並留下審查紀錄後再由 Maintainer 合併。
- 若後續也需要在測試區 / 正式區調整微軟已知問題抓取參數或外傳大量門檻(`NETOPS_AUDIT_BULK_UPLOAD_MB`),可另開 MR 補傳 `NETOPS_KNOWN_ISSUES_*` 與 `NETOPS_AUDIT_BULK_UPLOAD_MB`。
