# VP-2 審查紀錄：MR !267（連線紀錄配對與 SQL Server `vpn_session` 日結）

- **審查對象**：MR !267（`origin/feature/vpn-vp2-sessions`，commit `e200a81`，相對於 `origin/feature/vpn-vp1-gp-store` 共 14 個檔案）
- **實作者**：Claude
- **審查者**：Gemini
- **審查日期**：2026-12-09
- **審查方式**：唯讀檢視（`git diff origin/feature/vpn-vp1-gp-store...origin/feature/vpn-vp2-sessions`、`git show`、GitLab Pipeline API 唯讀查詢；未切換本機分支、未修改 !267 分支、未連資料庫或套用 migration）
- **依據**：`docs/VPN-REPORT-PLAN.md`（§3、§4 選項 A ②、§8 VP-2、§10 Q1–Q4）、VP-0 報告 `docs/archive/test-reports/2026-12-09-vpn-vp0.md` §3、`deploy/db/01-netops-schema.sql`、`AGENT.md` §5 / §7.2 / §7.5

---

## 結論

**建議合併**（待 !264 合併，且需求方先套用 SQL Server migration）

SQL Server 2012 migration、權限控制（`DENY UPDATE`）、ClickHouse 唯讀查詢、配對純函式、跨日切分、日結排程與 3 年保留清理設計皆嚴謹完整，無 High / Medium 問題。僅有 **3 項 Low** 輕微細節，可視情況一併修或後續整理。

- **High**：0 項
- **Medium**：0 項
- **Low**：3 項

---

## 問題清單

| # | 嚴重度 | 檔案與行號 | 問題 | 建議修法 |
| --- | --- | --- | --- | --- |
| 1 | **Low** | `backend/test/integration/db.int.test.ts:190, 205` | 字串常值 `'corp\S000001'` 的反斜線未跳脫，JS/TS 會解析為 `'corpS000001'`，實際上未驗證反斜線寫入與讀回。 | 改為 `'corp\\S000001'`。 |
| 2 | **Low** | `backend/src/modules/vpn/service.ts:103` | 失敗時的警告日誌寫 `'VPN 連線紀錄日結失敗,下一小時重試'`，但 `FAILED_RETRY_MS`（第 25 行）實際為 `3 * HOUR_MS`（3 小時後才重試），文案與行為略有落差。 | 改為 `'VPN 連線紀錄日結失敗,3 小時後重試'`。 |
| 3 | **Low** | `backend/src/app.ts:676-679` | `vpnSvc` 只在 `vpnStore && gpReader` 同時存在時建立；正常運作無問題，但若未來某環境只停用 `CLICKHOUSE_URL` 而保留 SQL Server 歷史資料，3 年保留清理排程會一併關閉（雖然 `service.ts` 執行期已把 `purge()` 與 ClickHouse 故障解耦）。 | 現況合理可維持；若未來有「停用 ClickHouse 但保留 SQL Server 清理」需求，再允許 `reader: null` 僅啟用 `purge()`。 |

---

## 重點檢查逐項結論

### A. SQL Server Migration 與部署（敏感變更）

1. **SQL Server 2012 相容性與可重複執行** — **通過**
   - `backend/db/migrations/20261209011235_vp2-vpn-session/migration.sql` 僅使用 SQL Server 2012 支援語法（`IF OBJECT_ID(...) IS NULL`、`sys.indexes`、`RAISERROR(..., 16, 1)`、`DENY UPDATE`），且 `npm run db:check-2012` 於 CI 通過。
   - 所有建表與建索引均有存在檢查，可重複執行。
   - 僅操作 `netops` schema，不動 `gw.*` 或 `file_svc.*`。
   - 索引鍵長度檢查：`ix_vpn_session_account(account, login_at)` 為 `nvarchar(256)`（512 B）+ `datetime2(3)`（7 B）= 519 B ≤ SQL Server 2012 索引鍵上限 900 B。
   - 欄名避開 T-SQL 保留字 `user`，改用 `account` / `account_raw`。

2. **權限與 `DENY UPDATE` 保護** — **通過**
   - 查 `deploy/db/01-netops-schema.sql`：`netops_migrate` / `netops_prod_migrate` 具備 `CONTROL ON SCHEMA::[netops]`，有權限執行 `DENY UPDATE ON OBJECT::[netops].[vpn_session] TO [netops_app_role]`。
   - `migration.sql:48-52` 先檢查 `DATABASE_PRINCIPAL_ID(N'netops_app_role') IS NULL` 並 `RAISERROR` 失敗（不靜默略過，符合 AGENT §5），再用 `--> statement-breakpoint` 切開執行 `DENY UPDATE`，可確保 `netops_app` 無法任意竄改已寫入的個人連線紀錄，同時保留 `DELETE` / `INSERT`（供日結整天重寫與 3 年清理）及 `vpn_session_day` 的 `UPDATE`。

3. **部署設定與保留年限防呆（`docker-compose.yml`、`.env.example`、`config.ts`）** — **通過**
   - `deploy/docker-compose.yml:95-96` 透傳 `NETOPS_TTL_GP_DAYS`、`NETOPS_VPN_SESSION_KEEP_DAYS` 給 `netops-api`，`test.env.example` 與 `netops-prod.env.example` 同步補註解，無任何機密外洩。
   - `backend/src/config.ts:445-450`：`keepDays` 預設與下限皆為 `1096`（≈ 3 年，避免誤設小值導致人資紀錄被當日清除），且啟動時強制檢查 `gpTtlDays < keepDays`（避免已被保留年限刪除的日子又從 ClickHouse 重算寫回）。

### B. ClickHouse 讀取與 SQL Server 存取層

4. **`backend/src/infra/clickhouse/gp-reader.ts`** — **通過**
   - 經 `queryRunner` 使用 `netops_reader`、表名常數 `GP_READ_TABLE`、`query_params`（`{from:UInt32}`、`{to:UInt32}`、`{limit:UInt32}`）、`FINAL` 去重、`MAX_SECONDS = 30`（低於 `netops_reader` 的 50s 限制）與 `GP_EVENTS_MAX = 200_000` 溢位檢查。
   - `description` 以 `multiIf` 只回傳 `'user session expired'` / `'remove previous login'` / `''`，不讀回未驗證用戶端可控制的 1 KB 原文。
   - IP 統一去掉 `::ffff:` 並將 `::` 轉 `''`。

5. **`backend/src/infra/db/vpn-sessions.ts`** — **通過**
   - 全部採參數化查詢與 SQL Server 2012 語法（`UPDATE ...; IF @@ROWCOUNT = 0 INSERT ...`），時間以 `useUTC: true`（`client.ts`）統一存 UTC `datetime2(3)`。
   - `replaceDay` 於同一交易內 `DELETE` + `INSERT` + `upsertDay`，確保重算冪等。
   - `recordDay` 記 `failed` / `nodata` 時以 `ISNULL(@sessions, session_count)` 保留既有筆數，不蓋掉既有紀錄。
   - `purgeBefore` 於同一交易同時清理 `vpn_session` 與 `vpn_session_day`。

### C. 配對邏輯與日結排程

6. **`backend/src/modules/vpn/core/pairing.ts`** — **通過**
   - 純函式、結果與輸入順序無關（完整 tie-breaker 排序），與 VP-0 §3 定稿規則一致：
     - 依 `(account, machine)` 分組，忽略失敗事件與空帳號。
     - 同一秒排序：`remove previous login` 登出 → 登入 → 其他事件（可補捉 `gateway-getconfig` 等後續事件的內網 `privateIp`）→ 一般 / 逾時登出。
     - 登出前再登入 → `relogin`；> 24 小時未登出 → `unknown`（`logoutAt = null`、`durationSec = null`，不計時數）；資料未滿 24 小時 → `open`。
     - `splitByDay` 依台灣日期（UTC+8）切分跨日連線秒數，`unknown` / `open` 回空陣列。

7. **`backend/src/modules/vpn/service.ts`** — **通過（附 Low #2）**
   - 每小時檢查，台灣 `03:00` 起算前一天（早於 RP `03:30`）；讀取 `[D 00:00, min(D+1 00:00 + 24h, now))` 並只寫 `loginAt ∈ [D, D+1)`，跨日連線歸屬登入日且不重複計算。
   - 定稿門檻 `FINAL_AFTER_MS = 32h`（等 D+1 的 FTP 檔於 D+2 ~06:00–07:00 補漏後才標 `final`），期間維持 `partial` 每小時重算。
   - `failed` 退避 3 小時重試、新日子優先（`todo.reverse()`）、單輪上限 `DAYS_PER_RUN = 14`、服務停止中斷不記 `failed`（下次續跑）、`purge()` 每日獨立執行不受 ClickHouse 故障影響。
   - 錯誤訊息經 `vpnErrText` 只留分類，不暴露資料或連線細節。

### D. 測試

8. **單元與整合測試** — **通過（附 Low #1）**
   - `backend/test/unit/vpn-sessions.test.ts`（30 項）完整覆蓋配對各種規則（含同秒 `remove previous login`、24h 邊界、跨日切分、順序無關性）、日結冪等 / `partial` / `final` / `nodata` / `failed` / 中斷續跑、3 年清理與 ClickHouse 故障解耦、以及 `config.ts` 設定防呆。
   - `backend/test/integration/db.int.test.ts` 新增 `vpn_session` 重寫冪等、狀態 upsert、`purgeBefore` 測試（反斜線跳脫小問題見 #1）。

---

## 讀過的 Pipeline 與結果

- **Pipeline**：`#1619`（commit `e200a81e0da06fa3aa3a0d2a851d7bb506fc923d`，ref `feature/vpn-vp2-sessions`）— 整體狀態：**`success`**
  - `check:backend`（job `#5686`）：`success`（148s；含 typecheck、build、`db:check-2012`、874 項單元測試）
  - `check:frontend`（job `#5687`）：`success`（100s）
  - `check:pa-collector`（job `#5688`）：`success`（5s）
  - `check:ingest-int`（job `#5689`）：`success`（73s）

## 待驗證項目

1. CI 無 SQL Server，合併或套用前需在開發機對 `giganexus_gw_poc_test` 執行 `npm run test:db-int`，實測 `20261209011235_vp2-vpn-session` migration（含 `DENY UPDATE` 與可重複執行）以及 `db.int.test.ts` 的 VP-2 測試段（建議順手驗證 `netops_app` 執行 `UPDATE netops.vpn_session` 會被拒絕）。
2. !264 合併並套用 ClickHouse `007-vp1-pa-globalprotect.sql`、以及需求方套用 SQL Server `20261209011235_vp2-vpn-session` 後，再合併 !267 並於測試區觀察日結寫入 `netops.vpn_session` / `vpn_session_day`。
