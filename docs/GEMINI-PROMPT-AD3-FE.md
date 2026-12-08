# Gemini 任務:NetOps AD-3 前端畫面

> 需求方 2026-11-24 決定:AD-3 後端由 Claude 完成(MR !187),前端畫面交給 Gemini。下面「規格」是後端實際的回應格式,照做;規格和後端程式對不上時,以後端程式為準並回報差異。

## 1. 先讀

- `AGENT.md`(前端規範、錯誤顯示原則 §5、測試報告規則)。
- `docs/AD-AGENT-PLAN.md` AD-3 那一列(約第 453 行)。
- 後端:`backend/src/modules/ad*`(新增的 `/ad/agents`、`/ad/reconciliations`、`/ad/backfills`)與 OpenAPI 定義,確認欄位。
- 既有畫面:`frontend/src/pages/ad/Events.vue`、`Search.vue`、`Files.vue`,`frontend/src/api/`、`frontend/src/composables/`,共用元件 `frontend/src/ui/components/`。

## 2. 分支

- 本機目錄 `NetOps/`。開工前 `git status`:未追蹤的 `ad-agent/`、`docs/GEMINI-PROMPT-*.md`、`ts0-result.json`、`clickhouse-capacity-tool/*.docx` 不要動、不要提交;有其他未提交變更就停下回報,不 stash / reset。
- remote:`origin` 是 GitLab(10.10.130.123),`github` 是備份。
- `git fetch origin` → `git switch -c feature/ad-3-frontend origin/feature/ad-3-api-reconcile`(**基底寫死:AD-3 後端分支**,堆疊開發)。

## 3. 範圍(只改 `frontend/`)

照第 6 節規格做 4 個畫面:

1. AD 事件總覽頂部「DC Agent 即時狀態列」。
2. AD 總覽 IP 名稱(`GIpLabel`)。
3. AD 明細查詢:DC 篩選、名稱條件、新欄位、匯出。
4. AD › FTP Log 檔案:「ClickHouse 對帳與補漏」卡片。

- 沿用既有元件與配色(深 / 淺色主題都要正常),不新增 UI 套件。
- API 呼叫寫在 `frontend/src/api/ad.ts`,頁面不直接 fetch。
- DC 送來的文字(`lastError`、`events[].detail`)只能文字插值,**不可 `v-html`**。
- 錯誤不可顯示成空資料(AGENT.md §5);錯誤訊息用後端回的 `message`,附 `requestId`。
- 輪詢:頁面隱藏時停止、離開頁面時清除。

## 4. 規則

- **不改 `backend/`、`deploy/`、CI、Compose、`.env*`**。發現後端缺欄位或有錯,停下回報,不要自己改。
- 不改 `API.md`、`HANDOFF.md`、`PROJECT-MAP.md`、`IMPL-PLAN.md`、`ARCHITECTURE.md`、`AD-AGENT-PLAN.md`;要寫進文件的事列在回報裡。
- 權限代碼、路由、錯誤碼照規格,不自創。
- 不推 `develop` / `main`、不 force push、不寫入測試區或任何主機。
- 測試失敗不得刪除或放寬測試、不得跳過;修程式本身。

## 5. 完成標準

- `frontend` typecheck、`npm test`、`npm run build` 全過;新增各畫面的 mount 測試(比照 `frontend/test/*.mount.test.ts`),涵蓋:clickhouse / ftp 兩種來源、空資料、`424` / `503` / `409` 錯誤、輪詢停止。
- 在 `docs/DevelopmentProcess/FrontendCorrection.md` 最上方加一筆紀錄(AGENT.md §11 格式)。
- 測試報告 `docs/test-reports/YYYY-MM-DD-ad-3-frontend.md`(依 AGENT.md 格式:環境、結果、失敗項目、可能問題、建議)。
- commit 訊息 `feat(ad): …` / `test(ad): …`;推 `origin` 和 `github`。
- 開 MR → `develop`,只開不合併。描述第一行:「依賴 !184、!186、!187,必須在它們之後合併;前端由 Gemini 實作,待 Claude 審查」,套 `.gitlab/merge_request_templates/Default.md`,附 4 個畫面的截圖(本機 dev server 用假資料即可)。
- 完成後 `git switch develop && git pull --ff-only`。

## 回報

分支、commit、MR 編號、測試數字、截圖、和規格不一致的地方、要寫進文件的變更、需要需求方決定的事。完成時請通知需求方。

## 6. 規格(取自 MR !187「後續」段)

### 前端交接(給 Gemini)

分支從 `feature/ad-3-api-reconcile` 堆疊。API 寫在 `frontend/src/api/ad.ts`(頁面不直接 fetch)。沿用 `frontend/src/ui/components/`(`GCard`、`GBadge`、`GTable`、`GSelect`、`GInput`、`GButton`、`GProgress`、`GEmpty`、`GAlert`、`GIpLabel`、`GSourceBadge`)。時間欄位都是 ISO 8601 含 +08:00。錯誤格式 `{ code, message, requestId, details? }`。心跳裡的文字(`lastError`、`events[].detail`)是 DC 送來的資料,**只用文字插值,不可 `v-html`**。

**共通:資料來源**。`GET /api/netops/ad/days` 回 `source: 'ftp' | 'clickhouse'`。overview、events、agents 也帶 `source`。
- `ftp`(預設,正式區目前):畫面維持現狀,**不顯示 DC 狀態列**;DC 篩選仍可用(比對 CSV 的 Computer 欄,忽略大小寫與網域後段)。`dcDomain` 都是空字串,`logEpoch` 是 `null`,`source` 一律 `'ftp'`。
- `clickhouse`:顯示 DC 狀態列,總覽含今天的即時資料。

#### 1. AD 事件總覽頂部「DC Agent 即時狀態列」(`frontend/src/pages/ad/Events.vue`,建議新元件 `pages/ad/AgentBar.vue` + composable `composables/adAgents.ts`)

- API:`GET /api/netops/ad/agents`。權限 `netops.ad.read`(選單 `netops.ad-events.read` 已帶)。建議 30 秒輪詢,頁面隱藏時停止。只在 `days.source === 'clickhouse'` 時顯示。
- 回應:`{ items: AgentStatus[], summary: { total, ok, stale, offline, unknown, wrapRisk }, staleSec: number, offlineSec: number, source }`
- `AgentStatus` 欄位:
  - 識別與狀態:`computer: string`、`dcDomain: string`、`state: 'ok'|'stale'|'offline'|'unknown'`、`updatedAt: string|null`、`ageSec: number|null`、`reportedAt`。
  - 版本與計數:`agentVersion`、`watchdogVersion`、`received: number`。
  - `agent`:`pid`、`serviceState`、`startType`、`statusOk: boolean|null`、`lastCollectTickAt`、`lastSendOkAt`、`lastError: string`、`restarts24h`、`cpuPct`、`rssMb`、`pendingEvents`、`skippedEvents`、`sendRejectStreak`(數字欄位都可能是 `null`)。
  - `channels`:key 為 `Security` / `System` / `Directory_Service` / `DNS_Server`,值為 `{ lastRecordId, logEpoch, fileSizeMb, maxSizeMb, oldestEventAt, coverageHours, wrapRisk: boolean|null }`。
  - `events`:最近 24 小時的 Watchdog 事件,最多 20 筆,`{ type, cause, detail, at, receivedAt }`。`type` 例 `agent_restarted`(`cause: 'hung'`)、`agent_service_stopped`、`agent_start_failed`、`log_record_id_reset`。
- 顯示:
  - 每台 DC 一個徽章:`ok` 綠「正常」、`stale` 黃「停止更新」(超過 `staleSec`)、`offline` 紅「離線(最後連線於 updatedAt)」、`unknown` 灰。
  - 另顯示 Security 的 `coverageHours`,`wrapRisk === true` 時加警告,以及 `restarts24h`。展開可看 `events`。
- 空資料:`items` 為空 → 「尚未有 DC Agent 回報」(`GEmpty`)。
- 錯誤:`424 NETOPS_REDIS_UNAVAILABLE` → 狀態列顯示「DC 狀態暫時無法取得」,不擋總覽。
- `days` 回應另有 `agents`(上面的 `summary`;Redis 讀不到時為 `null`),可用來在頁首顯示摘要。

#### 2. AD 總覽 IP 名稱(同一頁)

- `GET /api/netops/ad/overview` 回應新增 `names: Record<ip, { name, department, device, deviceType }>`(只含本回應出現的 IP)與 `source`。`failIps[].key`、`failReasons[].ips[].key` 用 `GIpLabel` 顯示名稱。
- 錯誤:`503 NETOPS_CLICKHOUSE_UNAVAILABLE`(clickhouse 時)→ `GAlert`「AD 事件資料庫暫時無法使用」。不要顯示成空總覽(AGENT.md §5)。

#### 3. AD 明細查詢:DC 篩選與名稱(`frontend/src/pages/ad/Search.vue`、`composables/adEvents.ts`)

- API:`GET /api/netops/ad/events` 與 `/events/export`,權限 `netops.ad-log.read`。新增參數:
  - `computer`:`^[\w.-]*$`,≤ 64 字。
  - `dcDomain`:同上,≤ 128 字。
  - `name`:≤ 100 字,IP 對照表姓名、部門或設備名稱。
- DC 下拉:選項來自 `GET /ad/agents` 的 `items[].computer`(clickhouse),或 `days[].computers`(clickhouse)。ftp 時可讓使用者自填。
- 回應每筆新增 `dcDomain: string`、`source: 'agent'|'ftp'`、`logEpoch: number|null`,另有頂層 `source`、`names`。
- 表格加欄:
  - DC(`computer`)。
  - 來源 IP 用 `GIpLabel`(查 `names`)。
  - 資料來源用 `GSourceBadge`(agent →「即時」、ftp →「FTP 補寫」)。
- 錯誤:
  - `400 VALIDATION_FAILED` 且 `details[].field === 'name'`:對照表沒有符合,或範圍超過 1000 個。顯示在名稱欄位下。
  - `503 NETOPS_CLICKHOUSE_UNAVAILABLE`。
  - 匯出 `422 NETOPS_EXPORT_TOO_LARGE`。
- 匯出 CSV 新增三欄:DC 網域、來源 IP 名稱 / 部門、資料來源。

#### 4. AD › FTP Log 檔案:「ClickHouse 對帳與補漏」卡片(`frontend/src/pages/ad/Files.vue`,建議新元件 `pages/ad/ReconCard.vue` + `composables/adReconcile.ts`)

- `GET /api/netops/ad/reconciliations?from=YYYY-MM-DD&to=YYYY-MM-DD`(`netops.ftp.read`):
  - 回應:`{ items: AdReconDay[], window: { from, to } | null }`。
  - `AdReconDay`:`{ day, checkedAt, status: 'ok'|'gap'|'excess'|'pending'|'ftp-error', ftpFiles, gaps, excess, items: [{ computer, channel, ftp, ch, chAgent, chFtp, diff, status: 'ok'|'gap'|'excess' }], backfills: string[] }`。
  - 只回保留期內、昨天以前的日子。測試區 TTL 3 天,所以只有 2 天。
  - `window` 為 `null`:顯示「沒有可對帳的日子」。
- `POST /api/netops/ad/reconciliations` body `{ day }`(`netops.ftp.write`):立即對帳一天。
- `POST /api/netops/ad/backfills` body `{ day, scope?: [{ computer, channel }] }`(`netops.ftp.write`):
  - 成功回 202 與工作。
  - `409 NETOPS_RECON_PENDING`:FTP 還沒匯入,提示先同步。
  - `409 NETOPS_BACKFILL_NOTHING`:沒有缺口。
  - `409 NETOPS_BACKFILL_BUSY`:佇列滿。
  - `400`:日子不在保留期內。
  - `424 NETOPS_REDIS_UNAVAILABLE`。
- `GET /api/netops/ad/backfills/{id}`(`netops.ftp.read`):
  - 回應:`{ id, day, files: string[](只有檔名), scope, state: 'queued'|'running'|'done'|'failed', createdBy, createdAt, startedAt, finishedAt, read, skipped, inserted, waitingAgent, ambiguous, invalid, error }`。
  - 建議 2 秒輪詢,直到 `done` 或 `failed`。
  - 不存在回 `404 NETOPS_BACKFILL_NOT_FOUND`(保留 7 天)。
- 顯示:
  - 每天一列,展開 DC × 記錄表格(FTP / ClickHouse(Agent / FTP 補寫)/ 差異 / 狀態)。
  - 「補漏」與「立即對帳」按鈕綁 `netops.ad-files.manage`(已含 `netops.ftp.write`)。
  - 工作結果說明:
    - `waitingAgent`:「Agent 之後會送,隔天對帳再看」。
    - `ambiguous`:「判斷不出 Event Log 世代,未寫入,需人工確認」。
- 狀態:
  - `ftp` 來源時卡片照常顯示(ClickHouse 有資料就能對帳)。
  - `503 NETOPS_CLICKHOUSE_UNAVAILABLE`(含沒有 ClickHouse 設定的正式區)→ 卡片顯示「ClickHouse 尚未啟用或暫時無法使用」,不影響原本的 FTP 檔案清單。
