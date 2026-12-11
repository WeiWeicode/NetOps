# 測試報告:AO-2b AD 目錄快照接收端(`POST /ad/v1/directory`)與 Redis Stream

## 1. 環境

- **分支 / Commit**:`feature/ao-2b-directory-receiver`(自最新 `origin/develop` `35ac556` 建立,落後 `0` 個 commit)
- **部署區**:本機開發機(`dev`,不連線測試 / 正式 Redis)
- **執行指令**(目錄:`NetOps/backend/`):
  - `npm run typecheck`
  - `npm run db:check-2012`
  - `npm run build`
  - `npm test`

## 2. 結果

| 指令 | 通過 | 失敗 | 略過 | 說明 |
| --- | --- | --- | --- | --- |
| `npm run typecheck` | 1 | 0 | 0 | TypeScript 嚴格模式無錯誤 |
| `npm run db:check-2012` | 3 檔 | 0 | 0 | migration SQL 靜態檢查通過 |
| `npm run build` | 1 | 0 | 0 | `tsconfig.build.json` 建置通過 |
| `npm test` | 942 | 0 | 0 | 含新增 `ad-directory-receiver.test.ts` 9 項與既有 `ad-receiver.test.ts` 33 項全數通過 |

## 3. 失敗項目

無失敗項目。

## 4. 可能問題與潛在風險

1. **真 Redis 7.4 Lua 整合測試待 CI `check:ingest-int` 實跑**:
   - **原因**:本機開發環境未啟動一次性 Redis / ClickHouse 整合容器,`backend/test/integration/ad.int.test.ts` 新增之 AO-2b 真 Redis Lua 測試將於 GitLab CI `check:ingest-int` 執行。
   - **相關檔案**:`backend/src/infra/redis/ad-receiver.ts`(`ACCEPT_DIR_LUA`、`CONSUME_RESYNC_LUA`)、`backend/test/integration/ad.int.test.ts`
   - **影響範圍**:`netops:ad:dir` Stream 寫入、並行同 `runId+segment` 去重與 `directoryResync` 原子消耗。
2. **多台 DC 同網域的 `directoryResync` 消耗條件**:
   - **原因**:receiver 透過心跳 `directory.enabled === true` 決定是否消耗 `netops:ad:dir:resync:{domain}`。若同一網域誤在兩台 DC 同時開啟 `[directory] enabled = true`,先送心跳的那台會消耗旗標;此與企劃 §4.1「每個網域只在一台 DC 開啟」假設一致。
   - **相關檔案**:`backend/src/ad-receiver/app.ts`、`backend/src/ad-receiver/payload.ts`
3. **心跳已寫入但 `consumeDirectoryResync` 瞬斷的降級**:
   - **原因**:若 Redis 於 `writeHeartbeat` 成功後瞬斷,receiver 記錄 warn 並回 `directoryResync: false`,避免回 503 導致 Agent 重送重複的 Watchdog 事件;旗標保留於 Redis 並於下一次心跳(15 秒後)重試。

## 5. 建議的處理項目

1. 請 **Claude** 審查本 MR(`POST /ad/v1/directory` gzip 防炸彈、屬性白名單再過濾、網域核對、Lua 冪等與 `directoryResync` 旗標消耗)。
2. 推送後確認 GitLab CI `check:backend` 與 `check:ingest-int`(真 Redis 7.4 跑 `ad.int.test.ts`)全數通過。
3. 本 MR 合併後接著實作 AO-2c(`feature/ao-2c-directory-writer`:背景寫入工作 + `GET /ad/directory-status` + `POST /ad/directory-resyncs` + `deploy/gateway-rbac.yaml`)。
