# VP-1 審查紀錄：MR !264（VP-0 核對報告 + GlobalProtect 逐筆保存進 ClickHouse）

- **審查對象**：MR !264（`origin/feature/vpn-vp1-gp-store`，commit `8374bed`，15 個檔案）
- **實作者**：Claude
- **審查者**：Gemini
- **審查日期**：2026-12-09
- **審查方式**：唯讀檢視（`git diff origin/develop...origin/feature/vpn-vp1-gp-store`、`git show`、GitLab Pipeline API 唯讀查詢；未切換本機分支、未修改 !264 分支、未連外部環境）
- **依據**：`docs/VPN-REPORT-PLAN.md`（MR !263 `origin/docs/vpn-plan-fixes`）§2–§4、§8、§10、需求方 2026-12-09 決定、`AGENT.md` §5 / §7.2 / §7.4 / §7.5

---

## 結論

**修正後合併**

整體實作紮實、架構邊界清晰（獨立 Writer 與 Redis 連線、`ReplacingMergeTree` 組合去重鍵、`query_params`、FTP 唯讀串流、完整 CI 整合測試），無 High 嚴重度問題。建議修正 **1 項 Medium**（`GP_BYTES_MAX` 相對容器記憶體上限偏高，有異常大檔 OOM 風險）後即可合併；另有 **3 項 Low** 建議可視情況一併處理或留待後續。

- **High**：0 項
- **Medium**：1 項
- **Low**：3 項

---

## 問題清單

| # | 嚴重度 | 檔案與行號 | 問題 | 建議修法 |
| --- | --- | --- | --- | --- |
| 1 | **Medium** | `backend/src/ingest/gp-backfill.ts:30`（對照 `deploy/docker-compose.yml` `netops-ingest` `mem_limit: 512m`） | `GP_BYTES_MAX` 設為 `200 * 1024 * 1024`（200 MB），但 `netops-ingest` 容器上限為 `512m` 且無 swap（`memswap_limit: 512m`）。補漏時 `pending` 暫存最多 200 MB 的 `Buffer`，加上 `ch.gpKeys()` 回傳的 `Set`（20 萬筆鍵約 30–50 MB）、`JSON.parse` 暫存物件，以及並行的 PA / AD / GP 三個 Writer（各最多 `MAX_BATCH_BYTES = 16 MB`）與 Node.js 基礎記憶體，若遇異常大檔可能逼近或觸發 512 MB OOM Kill。 | 將 `GP_BYTES_MAX` 調降至 `64 * 1024 * 1024`（64 MB）或 `100 * 1024 * 1024`（100 MB）。平常每天 1–2 萬列（每列約 400–600 B）僅約 5–12 MB，64–100 MB 足以容納正常與撞密碼尖峰量，同時為 512 MB 容器留出安全餘裕。 |
| 2 | **Low** | `deploy/docker-compose.yml`（`netops-ingest.environment`）；`deploy/test.env.example`、`deploy/netops-prod.env.example` | `netops-ingest` 的 `environment:` 尚未透傳 `FTP_GLOBALPROTECT_DIR` 與 `NETOPS_TTL_GP_DAYS`（對照 `NETOPS_TTL_AD_DAYS` 在 `docker-compose.yml:298` 有透傳、`FTP_GLOBALPROTECT_DIR` 只在 `netops-api:65` 有透傳）。雖然 `config.ts` 有預設值（`/globalprotect`、正式區 365 天 / 非正式區 3 天），預設情境不受影響，但若維運在 `.env` 覆寫這兩個值，`netops-ingest` 不會生效。 | 在 `deploy/docker-compose.yml` 的 `netops-ingest.environment` 補上 `FTP_GLOBALPROTECT_DIR: ${FTP_GLOBALPROTECT_DIR:-}` 與 `NETOPS_TTL_GP_DAYS: ${NETOPS_TTL_GP_DAYS:-}`，並在 `.env.example` 補註解。 |
| 3 | **Low** | `backend/test/unit/gp-store.test.ts` | 單元測試涵蓋度整體良好，但缺少幾個邊界情境：① FTP `list` 失敗時 `runGpBackfill` 拋錯且不呼叫 `state.prune`（不會清空既有紀錄）、`gpBackfillLoop` 將錯誤記入 `status.lastError`；② `normalizeGpUser` 異常輸入（僅網域 `corp\`、僅 `@corp.example.com`、同時含 `\` 與 `@` 的 `corp\s000001@corp.example.com`）；③ 單檔超過 `GP_ROWS_MAX` 或 `GP_BYTES_MAX` 時拒絕寫入並標 `failed`。 | 補齊上述邊界單元測試（特別是 FTP `list` 失敗不 prune 與 `normalizeGpUser` 邊界）。 |
| 4 | **Low** | `backend/src/ingest/gp-backfill.ts:230` | 當 `runGpBackfill` 中有單檔失敗（`r.failed > 0`）但整輪未拋例外時，`gpBackfillLoop` 會將 `deps.status.lastError` 重設為 `null`（雖然心跳有 `gpBackfillFailed > 0` 且 log 有 `warn`）。若下游監控只看 `gpBackfillError` 是否非空，可能會漏看單檔持續失敗。 | 可在 `runGpBackfill` 回傳最後一筆檔案失敗分類（`lastFileError`）或在心跳說明 / 監控明確註明需同時檢查 `gpBackfillFailed > 0` 與 `gpBackfillError`。 |

---

## §2 重點檢查逐項結論

### A. migration 與部署

1. **`ReplacingMergeTree`、`ORDER BY`、`PARTITION BY toYYYYMM(event_time)` 與 `FINAL` 成本** — **通過（含建議）**
   - `ORDER BY` 以 `event_time` 開頭，同一個去重鍵必然有相同的 `event_time`，因此一定落在同一個月分區（`toYYYYMM(event_time)`），不會出現跨分區無法合併的問題。
   - 1 年約 300–600 萬列、每月約 25–50 萬列：VP-2 日結只查最近 1–2 天，`FINAL` 成本極低（毫秒級）。
   - **給 VP-2 / VP-3 的建議**：查詢 ClickHouse 一律帶 `event_time` 範圍以觸發分區裁剪與主鍵前綴過濾；跨月/整年報表與圖表優先讀取 VP-2 落地到 SQL Server 的連線紀錄與每日統計，避免對 ClickHouse 整年直接掃 `FINAL`。

2. **排序鍵以 `event_time` 開頭與 `idx_user` bloom filter** — **通過（含建議）**
   - `ORDER BY (event_time, ...)` 非常適合 VP-2 每日批次配對與 `gpKeys` 區間查詢。
   - 每天 7,000–18,000 筆約僅 1–3 個 granule（`index_granularity = 8192`），`idx_user`（`bloom_filter(0.01) GRANULARITY 1`）與 `idx_public_ip` 已足以跳過無關 granule；以 300–600 萬列規模不建議為了單一帳號查詢去改動 `ORDER BY`。

3. **`event_time DateTime('Asia/Taipei')` 與兩條路徑時區一致性** — **通過**
   - 即時（HTTP Stream）與補漏（FTP CSV）皆經 `toGpRecordRow` → `parsePaTime`（`backend/src/ingest/rows.ts:34-45`），將無時區的 PA 台北當地時間統一轉成 `YYYY-MM-DD HH:MM:SS` 與 UTC 毫秒（`- 8h`）。
   - ClickHouse 寫入帶 `date_time_input_format: 'best_effort'`，`event_time` 依欄位時區 `Asia/Taipei` 解析，`received_at` 以 ISO UTC（`Z`）送出；`gpKeys` 以 `toUnixTimestamp(event_time)` 對應 `Math.floor(t.ms / 1000)`，兩邊完全一致（已由 `gp.int.test.ts` 真容器驗證）。

4. **`public_ip IPv6` 轉換一致性與 `user = ''` 失敗事件合併風險** — **通過（已知取捨已紀錄）**
   - 兩條路徑共用 `rows.ts` 的 `ip()`（IPv4 → `::ffff:a.b.c.d`、空白或不合法 → `::`），轉換完全一致。非壓縮 IPv6 在 `gpKeys` 比對時可能多補寫一列但 `ReplacingMergeTree` + `FINAL` 仍會去重（`007-vp1-pa-globalprotect.sql:18` 已註明）。
   - `user = ''` 的事件（如 `portal-prelogin` 或空帳號失敗事件）：不同 `public_ip` 不會合併；但同一 `public_ip` 在**同一秒內**的多筆相同 `event_id`/`stage`/`status` 空帳號事件（或不同原始字串如 `corp\` 與 `@a.com` 均正規化為 `''`）會被合併為 1 列。此為無 `seqno` 組合鍵的固有取捨（需求方已決定不加欄位），且 VP-0 兩天 13,740 筆樣本中無任何碰撞。

5. **`apply-schema.sh`：`{{TTL_GP}}`、`modify` 單位 `YEAR`、可重複執行與 TTL** — **通過（附 Low #2）**
   - `test` 為 `3 DAY`、`prod` 為 `1 YEAR`，符合 Q2 決定；`subst()` 已加入 `{{TTL_GP}}` 且有未代入佔位符防呆。
   - `modify()` 已支援 `YEAR` → `toIntervalYear`，對 `pa_globalprotect` 正確套用；`CREATE TABLE IF NOT EXISTS` 可重複執行（CI `check:ingest-int` 連續跑兩次 `apply-schema.sh test` 通過）。
   - 另見問題清單 #2（`docker-compose.yml` 補透傳 `NETOPS_TTL_GP_DAYS`）。

6. **ClickHouse 權限（`netops_writer` / `netops_reader`）** — **通過**
   - 查 `deploy/host2-set-clickhouse-secrets.sh:47-62`：`netops_writer` 為 `GRANT SELECT, INSERT, ALTER DELETE ON netops.*`，`netops_reader` 為 `GRANT SELECT ON netops.*`。屬資料庫層級授權，新建 `netops.pa_globalprotect` 無需額外調整授權檔。

7. **`non_replicated_deduplication_window = 1000` 與 insert 去重 token** — **通過**
   - `007-vp1-pa-globalprotect.sql:51` 已設 `non_replicated_deduplication_window = 1000`；`insertJson` 固定 `async_insert: '0'`、`wait_end_of_query: '1'` 與 `insert_deduplication_token`。
   - `Writer` 重啟時 `drainPending` 單獨重送未 ACK 批次（不混新資料），token（`${t}:${firstId}:${lastId}:${len}`）與當機前相同，不會重複寫入或漏寫（已由 `gp.int.test.ts:100-111` 驗證）。FTP 補漏以批次內容 SHA-256 當 token，部分失敗重做時不會被誤判成重送略過。

### B. ingest 與補漏

8. **GlobalProtect 獨立 Writer（migration 未套時的隔離）** — **通過**
   - `main.ts` 為 `gpWriter` 建立獨立的 `gpRedis` 連線與 `runLoop(gpWriter, 'gp')`，與 PA / AD 完全隔離。
   - 表不存在（ClickHouse code 60）歸類為 `isSchemaError`：不 ACK、不拆批、標記 `gpState = 'clickhouse-schema-error'`（不動 PA 的 `state`），以 1s → 2s → … → 上限 60s 退避重試同一批，期間不再 `readNew`，因此 Redis Stream PEL 不會無限增長（鎖定於單批 ≤ 5,000 筆）。

9. **帳號正規化（`normalizeGpUser`）與 `user_raw`** — **通過（附 Low #3）**
   - `gp-rows.ts:33-40` 依序去除最後一個 `\` 之前與第一個 `@` 之後、濾除控制字元與空白、轉大寫；`user_raw` 保存原始字串（去控制字元、截斷 256 字元）。
   - `corp\S000001`、`S000001@corp.example.com`、空白、僅網域、非公司帳號之行為皆正確；建議在單元測試補上僅網域與同時含 `\` / `@` 的邊界案例（問題清單 #3）。

10. **`gp-backfill.ts`（FTP 唯讀、串流、上限、防穿越、範圍、參數化、失敗處理）** — **問題（1 項 Medium：#1；1 項 Low：#4）**
    - **FTP 唯讀**：僅使用 `list` 與 `openStream`，無刪除、改名、上傳（符合 AGENT §7.4）。
    - **串流與上限**：CSV 經 `readLog` 逐列串流不落地，僅將範圍內序列化後的列暫存 `pending` 以驗證傳輸完整性；`GP_ROWS_MAX = 200_000`、`GP_SPAN_MAX_MS = 2 天`、`GP_FILES_PER_RUN = 20` 合理，但 **`GP_BYTES_MAX = 200 MB` 相對 512 MB 容器偏高**（見問題清單 #1）。
    - **防路徑穿越**：`GP_FILE_RE`（`/^[\w.-]{1,200}\.csv(\.gz)?$/i`）禁路徑分隔符，且 `ftp.openStream` 內部經 `safePath()` 限制於 `FTP_ROOT` 下。
    - **範圍過濾**：`since` 以 Redis `SET NX` 固定於首次執行當天台灣 00:00（且防未來時間竄改），並與 `now - ttlDays` 取大值，只補範圍內的列。
    - **查詢參數化**：`ch.gpKeys` 使用 `{from:UInt32}` / `{to:UInt32}` + `param_from` / `param_to` 與 `TABLES.gp` 常數（符合 AGENT §7.2）。
    - **失敗處理**：FTP 連線失敗不會 `prune` 狀態並記錄 `warn` + 心跳錯誤；單檔中斷或 ClickHouse 失敗標記 `state: 'failed'` 下輪重做，不靜默略過（符合 AGENT §5）。

11. **日誌與錯誤訊息（機密保護）** — **通過**
    - `gpErrText` 只留錯誤分類，不輸出 FTP 帳密、主機、連線字串、路徑或 log 原始內容；Redis 補漏狀態與 console log 亦無任何機密或 log 明細。

### C. 測試與報告

12. **單元 / 整合測試涵蓋度** — **通過（附 Low #3）**
    - 已涵蓋：http + ftp 去重（單元 + 真 ClickHouse 整合）、帳號正規化主要寫法、TTL 外與 `since` 前不補、FTP 讀檔斷線與 ClickHouse 失敗、表不存在（code 60）重試與恢復、INSERT 後 XACK 前重啟去重、`gpKeys` 與 `gpRowKey` 一致性。
    - 建議補充的 3 項邊界測試見問題清單 #3。

13. **`docs/archive/test-reports/2026-12-09-vpn-vp0.md` 審查** — **通過**
    - **遮罩**：全文無完整工號（皆為 `S1120**` 等）與完整來源 IP（僅寫網段 `172.16.3.0/24`）。
    - **資料支持度**：登出原因在 `description`（33 筆分布）、`time` 精度到秒（13,740 筆 + 28/28 跨來源比對）、即時與 FTP 差 0.1% 僅在失敗/prelogin（15 小時對照表，登入/登出 14/14 零差異；註：對照表精簡列出主要類型差額 1+2+4=7 筆，總差額 9 筆，其餘 2 筆為其他未展開類型，不影響結論）皆有明確數據支持。
    - **企劃 §3 修正建議**：補 UPN 正規化、同秒 `remove previous login` 先登出後登入、新增 `endReason = expired` 區分 `unknown`、失敗圖表改依 `eventId` 分色，均直接對應實測發現且合理。

---

## 讀過的 Pipeline 與結果

- **Pipeline**：`#1614`（commit `8374bed884eb5953bded21557c5a42d798ab744f`，ref `feature/vpn-vp1-gp-store`）— 整體狀態：**`success`**
  - `check:backend`（job `#5664`）：`success`（150s）
  - `check:frontend`（job `#5665`）：`success`（104s）
  - `check:pa-collector`（job `#5666`）：`success`（5s）
  - `check:ingest-int`（job `#5667`）：`success`（84s；依 `.gitlab-ci.yml` 包含 `test-upgrade.sh`、連續兩次 `apply-schema.sh test` 與 `npm run test:int`）
  - `check:ad-agent`（job `#5668`）：`manual`

## 待驗證項目

1. 本機唯讀 Token 無 `Job: Read` 權限，無法讀取 job `#5667` 的文字 log，僅確認 pipeline `#1614` 與 `check:ingest-int` 狀態為 `success`；修正 Medium #1（並視需要補齊 Low #2–#4）後，請由 Claude 於新 pipeline 確認 `gp.int.test.ts` 與 `gp-store.test.ts` 全數通過。
2. 測試區部署套用 `apply-schema.sh test` 後，確認 `netops:ingest:heartbeat` 出現 `gpState: ok` 與 `gpBackfillAt`（且 `gpBackfillFailed: 0`）。
