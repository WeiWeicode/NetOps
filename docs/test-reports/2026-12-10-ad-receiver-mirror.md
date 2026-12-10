# AD receiver 正式區轉送一份到測試區測試報告

- 日期：2026-12-10
- 分支：`feature/ad-receiver-mirror`（由最新 `origin/develop` `f575750` 分出）
- 範圍：AD receiver 正式區非同步轉送測試區（`docs/ARCHITECTURE.md` D52；需求方 2026-12-10 決定）
- 測試者：Gemini（實作與單元測試）；敏感變更待 Claude 審查

---

## 1. 測試範圍與結論

| 測試項目 | 測試類型 | 結果 | 備註 |
| --- | --- | --- | --- |
| TypeScript 型別檢查（`npm run typecheck`） | 靜態檢查 | 通過 | 0 錯誤 |
| SQL Server 2012 相容檢查（`npm run db:check-2012`） | 靜態檢查 | 通過 | 3 個檔案，0 不相容（本批無 migration） |
| 正式建置（`npm run build`） | 建置 | 通過 | `tsc -p tsconfig.build.json` 退出碼 0 |
| 後端全部單元測試（`npm test`） | 單元測試 | 通過（950 / 950） | 242 suites，0 失敗，0 略過；含新增 `ad-receiver-mirror.test.ts` 8 項 |
| 真 Redis + ClickHouse 整合測試（`check:ingest-int`） | CI 整合測試 | 待 CI 執行 | `backend/test/integration/ad.int.test.ts` 已新增「正式區轉送事件與目錄分段 → 測試區真 Redis Lua 去重」案例，推送至 GitLab 後由 `check:ingest-int` 自動驗證 |
| 主機 2 / 主機 3 實機設定與轉送驗證 | 維運驗收 | 待需求方執行 | AI 不執行 RUNBOOK 指令；步驟詳見 `deploy/RUNBOOK-ad.md` §10 |

**總結結論**：本機型別檢查、建置與全部 950 項單元測試全數通過。涵蓋轉送成功（`/logs`、`/heartbeat`、`/directory` gzip）、測試區掛掉與逾時不影響正式區回應時間、最多重試 1 次與 4xx 不重試、佇列筆數與位元組雙上限丟棄計數、`GW_ENV` 檢查與防循環、測試區接收端允許名單與對應表 403 驗證、測試區 `directoryResync` 不回傳 Agent、重送去重不重複，以及日誌不含 Token 與物件/事件內容。

---

## 2. 測試環境

- 作業系統：Windows（PowerShell 5.1）
- Node.js / TypeScript：Node.js v22、TypeScript 6.0.3、`tsx` 4.23.15
- 資料庫 / Redis：單元測試使用假 Redis（`FakeAdReceiverRedis`）與本機真實 HTTP / Fastify 5 伺服器（`127.0.0.1` 隨機埠）；真 Redis 7.4 與 ClickHouse 26.3 由 GitLab CI `check:ingest-int` 一次性容器執行。
- 未變更範圍：DC 端、`ad-agent/`、`.gitlab-ci.yml`、SQL Server / ClickHouse migration 均未更動。

---

## 3. 測試執行紀錄

### 3.1 指令與結果

```text
> npm run typecheck       → 退出碼 0
> npm run db:check-2012   → 已檢查 3 個檔案,未發現 SQL Server 2012 不相容語法或 schema 越界
> npm run build           → 退出碼 0
> npm test                → tests 950 / suites 242 / pass 950 / fail 0 / skipped 0 (90.3s)
```

### 3.2 新增測試項目明細（`backend/test/unit/ad-receiver-mirror.test.ts`）

1. **設定與安全防線（3 項）**
   - 預設關閉（`NETOPS_AD_MIRROR_ENABLED=0` 或未設）不要求 URL 或 Token 檔；`GW_ENV=prod` 合法設定與自訂佇列/逾時上限正常載入。
   - `GW_ENV=test` / `dev` 設 `NETOPS_AD_MIRROR_ENABLED=1` 啟動失敗；明文 `NETOPS_AD_MIRROR_TOKEN` / `NETOPS_AD_MIRROR_ACCEPT_TOKEN` 啟動失敗；`NETOPS_AD_MIRROR_URL` 指向 `localhost`、`127.0.0.1`、`[::1]`、`0.0.0.0`、`netops-ad-receiver`、`host.docker.internal`、`10.10.130.122`（正式區主機 3 自身 IP）或非法協定/含帳密/含路徑皆啟動失敗。
   - 測試區接收端僅 `GW_ENV=test` 可設定 `NETOPS_AD_MIRROR_ACCEPT_TOKEN_FILE`（須為 `sha256:<64-hex>`，誤放明文拒絕且不洩漏內容）與 `NETOPS_AD_MIRROR_ALLOWED_COMPUTERS`。
2. **正式區轉送 → 測試區端對端（1 項）**
   - `/ad/v1/logs`（含 1 筆合法 + 1 筆被拒、小寫 payload、超長訊息 4000 字）、`/ad/v1/heartbeat`（含未驗證額外欄位；測試區預置 `directoryResync` 旗標）、`/ad/v1/directory`（gzip + 白名單外 `unicodePwd`）於正式區寫入 Redis 後全部背景轉送至真實第二台 Fastify 測試區接收端。
   - 驗證：標頭 `X-NetOps-Ad-Mirror-Computer` 以正式區 Token 對應表 `GSMC-DC1` 為準；`/directory` 重新 gzip 且不含被過濾欄位；正式區心跳回應不含測試區 `directoryResync`；重送同批事件與同 `runId+segment` 目錄分段於測試區去重不重複；正式區 Redis 503 時不轉送；全部日誌不含 Token、事件敏感字串與目錄物件內容。
3. **逾時、掛掉、重試、佇列上限與日誌節流（3 項）**
   - 測試區卡住 2,000 ms（`timeoutMs=150`）時，正式區在 < 100 ms 內回 200，背景逾時後最多重試 1 次（共 2 次）即放棄。
   - 測試區回 503 時每筆最多重試 1 次且 60 秒內同類錯誤日誌節流為 1 筆並附 `skippedSimilar`；回 403 時不重試（`attempts=1`）。
   - 佇列達 `queueMaxItems`（筆數上限）或 `queueMaxBytes`（總位元組上限）時丟棄並累加 `dropped`，正式區照常回 200。
4. **測試區接收端權限驗證（1 項）**
   - 錯誤轉送 Token 回 `401 NETOPS_AD_TOKEN_INVALID`；缺 `X-NetOps-Ad-Mirror-Computer`、不在允許名單（`GSC-DC2`）、不在測試區對應表（`UNKNOWN-DC`）、或未啟用接收端（如正式區）一律回 `403 NETOPS_AD_MIRROR_FORBIDDEN`；合法轉送身分一律以測試區 Token 對應表為準；一般 DC Token（`X-NetOps-Ad-Token`）行為不變。

### 3.3 整合測試補充（`backend/test/integration/ad.int.test.ts`）

- 新增 `AD 正式區轉送測試區(真 Redis 去重)`：驗證正式區重複轉送 `/ad/v1/logs` 與 `/ad/v1/directory`（gzip）到接真 Redis 7.4 的測試區接收端時，透過現有 Lua 水位與 `runId+segment` 冪等機制不產生重複資料。

---

## 4. 已知限制與未測項目

- **測試區「立即同步」在轉送模式下無效**：正式區不回傳測試區心跳回應（含 `directoryResync`）給 Agent；此為設計行為，已寫明於 `docs/API.md` §6.5、`docs/ARCHITECTURE.md` D52 與 `deploy/RUNBOOK-ad.md` §10。
- **本機未執行 `test:int`（真 Redis / ClickHouse）**：開發機無一次性的 Redis / ClickHouse 容器環境；已交由 GitLab CI `check:ingest-int` 於推送後自動執行驗證。
- **主機 2 / 主機 3 實機操作未執行**：依 `AGENT.md` §6、§7.5，防火牆規則、Token 產生/寫入與 `.env` 修改由需求方依 `deploy/RUNBOOK-ad.md` §10 執行。
- **Shell 腳本僅做語法檢查**：`deploy/host2-set-ad-secrets.sh` 與 `host3-set-ad-secrets.sh` 之 `mirror-*` 子命令尚未於實機 WSL 執行，由 Claude 審查腳本安全性後交由需求方實機操作。

---

## 5. 建議後續動作

1. **Claude 審查**：本 MR 含敏感變更（`deploy/docker-compose.yml`、`deploy/netops-prod.env.example`、`deploy/test.env.example`、`deploy/host2-set-ad-secrets.sh`、`deploy/host3-set-ad-secrets.sh`、`deploy/RUNBOOK-ad.md`），請 Claude 審查並確認 GitLab CI（含 `check:backend`、`check:ingest-int`、`check:frontend`、`check:pa-collector`）全數綠燈後再合併。
2. **需求方實機設定（合併並發佈後）**：依 `deploy/RUNBOOK-ad.md` §10 先完成主機 2（產生轉送 Token、防火牆加 `10.10.130.122`、改 `netops.env` 並部署測試區），再於主機 3 執行 `mirror-set`、開啟 `NETOPS_AD_MIRROR_ENABLED=1` 並部署正式區，最後依 §10.2 驗證測試區 Redis 與 ClickHouse `ad_events`。
