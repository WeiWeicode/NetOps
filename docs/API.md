# NetOps API

> `netops-api` 的對外介面:前端(F1)照本文件串接。決策見 [ARCHITECTURE.md](ARCHITECTURE.md),工作項目見 [IMPL-PLAN.md](IMPL-PLAN.md)。
> **狀態:B1 定稿;C3 `feature/clickhouse-c3-query` 加 §4.1、§4.2 的 `source`(ClickHouse),`feature/clickhouse-c3-detail` 加 §4.3 的 `source`,`feature/clickhouse-c3-reconcile` 加 §5.3 對帳與補漏;V-a `feature/viz-a-heatmap-data` 加 §4.4 熱力圖與時段明細;V-b1 `feature/viz-b1-insight-frontend` 加 §4.5 分析儀表板;C5 `feature/c5-pa-precise-query` 加 §3.3 PA 精準查詢;`feature/clickhouse-c3-ch-only`(D43)§4.1–§4.3 只查 ClickHouse、對帳 01:00;B2-pa 已實作 §4.1、§5.1;B2-ad 已實作 §4.2、§5.2、§6;B2-kb 已實作 §7;B2-logs 已實作 §4.3(B2 全部完成);A1(AI 搬移)第 2 批 `feature/a1-ai-api` 實作 §10**。各模組在 B2 分批實作,「批次」欄是預定交付的 MR;實作與本文件不同時,以 MR 描述的「API 變更」為準並同步更新本文件。
> 欄位的完整定義以服務的 `/openapi.json` 為準(上架時匯入 Gateway);本文件寫路徑、權限、請求與回應格式。

---

## 1. 通用規則

依 Gateway `BACKEND-GUIDE.md` §5:

| 項目 | 規則 |
| --- | --- |
| 路徑 | 後端 `/v1/{resource}`,對外 `/api/netops/{resource}`(BFF 去掉 `/v1`)。下文一律寫**對外路徑** |
| 身分 | 前端不帶 Token;BFF 依 Cookie 換成 `X-Internal-Token`。API 權限(`x-permission`)由 BFF 檢查,沒有權限回 403 `PERMISSION_DENIED` |
| 格式 | JSON、UTF-8、camelCase。成功直接回資料本身(不再包 `{ status, data, message }`),提示訊息由前端組 |
| 錯誤 | `{ code, message, requestId, details? }`;`message` 可直接顯示。代碼見 §8 |
| 日期參數 | `from`、`to` 為 `YYYY-MM-DD`(含當天);`to` 省略時等於 `from`。總覽與選項(§4.1、§4.2、§6.1)期間最長 92 天,超過回 400 |
| 時間參數 | ISO 8601 含時區,精確到分鐘,例 `2026-11-03T08:30:00+08:00`;秒忽略(`to` 含該分鐘的 59 秒) |
| 回應時間 | log 內的時間(PA、AD 都是設備當地時間)一律輸出 `+08:00`,例 `2026-11-03T08:30:15+08:00`;系統時間(分析時間、工作建立時間)輸出 UTC `Z` |
| 每小時統計 | `hour` 為該小時開始時間,例 `2026-11-03T08:00:00+08:00` |
| 分頁 | `page`(從 1 開始)、`pageSize`(預設 50、上限 100);回應 `{ items, total, page, pageSize }`。數量有上限的清單(日期、類型、單一 FTP 目錄)不分頁 |
| 長時間工作 | 超過路由逾時的操作改成「送出工作 → 查詢結果」(ARCHITECTURE D6、§7):建立回 **202** 與工作狀態,前端每 1–2 秒查詢一次 |
| 下載 | 回 `Content-Disposition: attachment; filename*=UTF-8''…`;前端以 `fetch` 取得 Blob 下載(帶 CSRF,不帶 Bearer) |
| 資料不完整 | 摘要與查詢回應會帶出檔案數、掃描範圍或匯入狀態;**沒有資料不等於沒有發生**(AGENT.md §5),畫面要顯示這些欄位 |
| 不回傳 | 本機資料目錄的路徑與檔案結構、堆疊、內部錯誤訊息(ARCHITECTURE §4.3 邊界)。FTP 上的路徑是業務資料,照常回傳 |

### 1.1 工作狀態(Job)

明細查詢、時段明細(§4.4,`pa-slice`)、AD 的 FTP 檔案清單使用工作模式。工作**只有建立者本人可查與取消**,別人的工作回 404;只存在記憶體,服務重新啟動後失效(回 404 `NETOPS_JOB_NOT_FOUND`,前端提示重新送出);完成後保留 30 分鐘。進行中的工作上限依**工作類型**分開計算(明細查詢一組、AD 的 FTP 檔案清單一組):每種每人同時最多 2 個、全系統最多 6 個,超過回 409 `NETOPS_JOB_LIMIT_EXCEEDED`(取消後,要等工作真正停止才釋放名額,通常幾秒內)。每人保留的已完成工作:明細查詢 5 筆(§4.3)、AD 檔案清單 10 筆,超過時先丟自己最舊的。

取消一律用 `DELETE …/{id}`,回 **204**;工作已結束、已逾期或不存在也回 204(冪等,BFF 重試時不會報錯)。取消後再查詢,`status` 為 `cancelled`。

```jsonc
{
  "id": "6f1c…",                    // UUID
  "kind": "pa-log-search",
  "status": "running",              // queued | running | done | failed | cancelled
  "createdAt": "2026-11-03T00:30:00.000Z",
  "startedAt": "2026-11-03T00:30:00.010Z",
  "finishedAt": null,
  "progress": { "filesScanned": 3, "files": 12, "rows": 845000, "found": 120 },   // 依工作類型,可能為 null
  "error": null,                    // failed 時 { code, message }
  "result": null                    // done 時才有,格式依工作類型
}
```

### 1.2 匯入狀態(ImportStatus)

PA 匯入在背景佇列執行;同步、分析只是送進佇列,畫面輪詢狀態。

```jsonc
{
  "busy": true,
  "total": 12, "done": 3, "failed": 0, "queued": 8,
  "startedAt": "2026-11-03T00:30:00.000Z", "finishedAt": null,
  "lastSyncAt": "2026-11-03T00:30:00.000Z", "lastSyncError": "",
  "syncing": false,                 // 正在列出 FTP 目錄(同步在背景執行)
  "autoSyncMinutes": 0,
  "running": [ { "path": "/PA-560_traffic_….csv", "name": "PA-560_traffic_….csv", "size": 123456, "read": 4567, "rows": 890, "seconds": 3 } ]
}
```

---

## 2. 權限

以 ARCHITECTURE §5 為準;畫面節點(`netops.*-page`、`*.manage`)在 `deploy/gateway-rbac.yaml`(D1)以 `includes` 綁定這些 API 權限。

| 權限代碼 | 名稱 | 用在 |
| --- | --- | --- |
| `netops.ping.read` | 連線驗證:查詢 | §3(含 §3.1 串流驗證) |
| `netops.pa-realtime.read` | PA 即時監控:查詢 | §3.2(畫面節點 `netops.pa-live.read`) |
| `netops.pa-realtime.write` | PA 即時監控:測試區暫停 / 繼續收集器 | §3.2 `collector-control`(按鈕 `netops.pa-live.manage`,只給 `netops-admin`;2026-11-09 需求方決定) |
| `netops.pa-query.read` | PA 精準查詢:查詢 | §3.3(**只給 `netops-admin`**,CQ7;按鈕 `netops.pa-live.query`) |
| `netops.pa.read` | PA 防火牆:查詢 | §4.1、§4.2、§4.4 熱力圖、§4.5 儀表板 |
| `netops.pa-log.read` | PA Log 明細:查詢 | §4.3、§4.4 時段明細 |
| `netops.ftp.read` | FTP Log 檔案:查詢 | §5 讀取 |
| `netops.ftp.write` | FTP Log 檔案:同步與管理 | §5 寫入 |
| `netops.ad.read` | AD 事件:查詢 | §6.1 |
| `netops.ad-log.read` | AD Log 明細:查詢 | §6.2 |
| `netops.segment.read` | 網段設定:查詢、預覽 | §12(畫面節點 `netops.segment-page.read`,**只給 `netops-admin`**) |
| `netops.segment.write` | 網段設定:儲存 | §12 `PUT`(按鈕 `netops.segment-page.write`,只給 `netops-admin`) |
| `netops.kb.read` | 知識庫:查詢 | §7 讀取、§10.2 讀取(語意搜尋、向量庫與外部 IP 學習狀態) |
| `netops.kb.write` | 知識庫:編輯 | §7 寫入、§10.2 立即同步 / 學習 |
| `netops.kb-catalog.read` | Windows 更新 KB 目錄:查詢與匯出 | §17.5(由 `netops.winupdate-page.read` includes,只給 `netops-admin`) |
| `netops.kb-catalog.write` | Windows 更新 KB 目錄:標記狀態與更新目錄 | §17.5(由按鈕 `netops.winupdate-kb.mark` includes,只給 `netops-admin`) |
| `netops.ai.use` | AI 分析與問答:使用 | §10.1(分析、問答、狀態)。不是 `.read`:選單不能綁定,由按鈕 `netops.pa-ask.use`、`netops.ad-ask.use`、`netops.pa-dashboard.ai` 綁定(`gateway-rbac.yaml`);給 `netops-admin`、`netops-viewer`(2026-11-05 決定) |

稽核:Log 明細查詢與匯出、時段明細(§4.4)、知識庫下載、即時 log(§3.2 `logs`、`stream`)、AI 分析與問答(§10.1)設 `x-audit-level: meta`;測試區收集器開關(§3.2 `collector-control`)設 `body`(記錄要求的狀態)。

取消工作(`DELETE …/{id}`)用該工作的**讀取**權限:只能取消自己送出的工作,不改變業務資料,因此不另設寫入權限(ARCHITECTURE §5)。

---

## 3. 連線驗證(B0,已上線)

| 方法 | 路徑 | 權限 | 說明 |
| --- | --- | --- | --- |
| GET | `/api/netops/ping` | `netops.ping.read` | 回 `{ service, emp, name, dept, roles, requestId, time }` |

### 3.1 串流驗證(S0)— 批次 `feature/s0-sse`

| 方法 | 路徑 | 權限 | 說明 |
| --- | --- | --- | --- |
| GET | `/api/netops/pa-live/stream-test` | `netops.ping.read` | Server-Sent Events;確認 SSE 經 Nginx 與 BFF 不被緩衝、不因閒置逾時中斷(IMPL-PLAN S0、PA-LIVE-PLAN §7) |

- 回應標頭:`Content-Type: text/event-stream; charset=utf-8`、`Cache-Control: no-cache, no-transform`、`X-Accel-Buffering: no`(Nginx 依此關閉這個回應的緩衝)。
- 事件:連線後立即送 `retry: 5000` 與 `open`,之後每 15 秒送 `heartbeat`。`id` 為序號;`data` 為 `{ seq, time, connectionId, elapsedSec }`,`open` 另帶 `heartbeatSec`、`maxSec`、`resumedFrom`。
- 重連:瀏覽器 `EventSource` 斷線 5 秒後自動重連並帶 `Last-Event-ID`;序號接續,`open.resumedFrom` 為該 id(不是正整數時為 `null`、從 0 開始)。
- 上限:單一連線最長 10 分鐘,到時伺服器結束連線(瀏覽器自動重連,BFF 重新檢查登入與權限,所以登出或撤權最晚 10 分鐘後生效);每人(工號)同時 2 條、全系統 20 條,超過回 **429** `NETOPS_STREAM_BUSY`。用戶端讀不動、待送資料超過 64 KB 時中斷;服務關閉時結束全部串流。
- **逾時(不受 AGENT.md §7.3 一般 API 10 秒限制的原因)**:BFF 對上游的 `bodyTimeout` 等於路由逾時,而 undici 的 `bodyTimeout` 是「兩個資料塊之間」的閒置時間,不是總時長;本路由設 `x-timeout-ms: 60000`,心跳 15 秒,所以連線可以一直開著。BFF 斷路器計入「收到標頭之前」的逾時與連線錯誤,以及上游回 5xx;串流已回 200 之後的中斷不累積,所以名額滿時回 **429**(回 5xx 會讓有權限的人藉此打開斷路器、整個 `netops-api` 停 30 秒)。**SSE 路由一定要設 `x-timeout-ms` 大於心跳間隔**(預設 10 秒會在第一次心跳前被切斷),心跳不可超過 60 秒。
- 權限用 `netops.ping.read`:同 §3 是連線驗證用,不綁畫面節點、不在 `gateway-rbac.yaml` 的角色內,在 GigaItApp 個別指派(B0 時指派給 `it-admin`,現況以 GigaItApp 為準);S0 驗證完成後可把這條路由在 GigaItApp 停用;不新增權限代碼,`gateway-rbac.yaml` 不變。R1 正式串流用 `netops.pa-realtime.read`(PA-LIVE-PLAN §8)。
- 驗證腳本 `backend/scripts/sse-probe.mjs`,步驟見 `docs/archive/test-reports/2026-11-05-s0-sse.md`。

### 3.3 PA 精準查詢(C5)— 批次 `feature/c5-pa-precise-query`

設計見 [PA-LOG-CLICKHOUSE-GUIDE.md](PA-LOG-CLICKHOUSE-GUIDE.md) §9;決策 D31、CQ6、CQ7;門檻依 IMPL-PLAN C0 **E4 結果**(2026-11-10:15 分鐘、500 筆、逾時 60 秒、全系統一次一個、管理平面 CPU > 50% 不送;較大範圍實測前不放寬)。`netops-api` 只驗證與送出,PA-560 由 `netops-pa` 的查詢執行者查(`PA_QUERY_ENABLED`,**測試區預設關閉**,需求方手動開)。

| 方法 | 路徑 | 權限 | 稽核 | 說明 |
| --- | --- | --- | --- | --- |
| GET | `/api/netops/pa-query/status` | `netops.pa-query.read` | — | 按鈕能不能按:`{ enabled, executor, heartbeatAgeSec, activeSec, globalCoolSec, userCoolSec, mgmtCpu }` |
| POST | `/api/netops/pa-query/jobs` | `netops.pa-query.read` | `meta` | 送出(202 + 工作) |
| GET | `/api/netops/pa-query/jobs/{id}` | `netops.pa-query.read` | `meta` | 工作狀態與結果(本人;10 分鐘內) |

**權限**:`netops.pa-query.read` **只給 `netops-admin`**(CQ7;按鈕 `netops.pa-live.query`);`netops-viewer` 沒有,BFF 回 403。查詢本身唯讀(D22),但會在 PA-560 管理平面執行,所以和寫入一樣只給管理員。

**送出內容**(`additionalProperties: false`):

| 欄位 | 說明 |
| --- | --- |
| `kind` | `log`:XML API `type=log`;`session`:Session Browser(`show session all filter source / destination <IP>`) |
| `ip` | **必填,單一 IPv4 / IPv6**(不接受 CIDR、萬用字元);查詢語法只由驗證過的值組成,不接受自訂 filter |
| `logType` | `log`:`traffic`(預設)/ `threat` |
| `from`、`to` | `log`:ISO 8601 含時區;`to − from` ≤ **15 分鐘**、`to` 在最近 **1 小時**內(更早的用 §4.3 Log 明細查詢) |
| `nlogs` | `log`:1–**500**(預設 500) |
| `direction` | `session`:`src`(該 IP 為來源,預設)/ `dst` |

**限流**(被擋一律 **429** `NETOPS_PA_QUERY_BUSY`,`Retry-After` 與 `details.retryAfter`,不回 5xx):

| 規則 | 值 |
| --- | --- |
| 全系統同時 | 1 個(Redis `netops:paq:active`,TTL 90 秒;`netops-pa` 結束時釋放) |
| 全域間隔 | 10 秒(每個工作結束後) |
| 每人冷卻 | 60 秒(送出時起算;被擋的請求不算) |
| 管理平面 CPU | 最新快照(輪詢寫入)> 50% 先擋;`netops-pa` 送出前**再取樣一次**,> 50% 或讀不到就不送,工作標 `rejected` |
| 工作逾時 | 60 秒;到時 `netops-pa` 送 `action=finish` 取消 PA 上的工作,工作標 `failed`(`NETOPS_PA_QUERY_TIMEOUT`) |

`netops-pa` 沒開查詢執行者、或心跳超過 60 秒:409 `NETOPS_PA_QUERY_DISABLED`。Redis 連不上:424 `NETOPS_REDIS_UNAVAILABLE`。

```jsonc
// POST 202、GET 200
{
  "id": "…uuid…", "kind": "log", "status": "done",      // queued | running | done | failed | rejected
  "params": { "logType": "traffic", "ip": "10.10.130.124", "from": "2026-11-12T01:45:00.000Z", "to": "2026-11-12T02:00:00.000Z", "nlogs": 500 },
  "createdAt": "…", "startedAt": "…", "finishedAt": "…",
  "mgmtCpu": 4.5,                                       // 送出前取樣到的管理平面 CPU(%)
  "error": null,                                        // failed / rejected:{ code, message }(NETOPS_PA_QUERY_TIMEOUT、_FAILED、_EXPIRED、_INVALID、_CPU_HIGH、_CPU_UNKNOWN)
  "result": {                                           // done 才有
    "rows": [ { "time": "2026/11/12 09:58:01", "action": "allow", "src": "10.10.130.124", "sport": 51000, "dst": "8.8.8.8", "dport": 443,
                "app": "ssl", "rule": "Allow-Web", "fromZone": "trust", "toZone": "untrust", "bytes": 1200, "sent": 200, "recv": 1000 } ],
    // log:欄位同 §4.3(time 為 PA 設備時間 yyyy/MM/dd HH:mm:ss);session:id、app、state、type、src、sport、dst、dport、proto、
    //      fromZone、toZone、startTime、bytes、rule、natSrc、natDst、natSport、natDport、srcUser
    "count": 1, "truncated": false                      // truncated:達 500 筆上限
  }
}
```

- API Key 只在 `netops-pa`,放 `X-PAN-KEY` 標頭(不進網址、POST 內容與錯誤訊息,日誌遮罩)。不跟隨轉址;PA 的錯誤原文只寫日誌,`error.message` 只有分類與 PA code。PA 端該 Key 的 Admin Role 應只開 XML API Log 與 Operational Requests(網通設定;程式另以白名單只送唯讀請求)。
- 測試區與正式區查同一台 PA-560,名額與冷卻各在自己的 Redis(兩區同時查可能各 1 個;正式區上線前再評估)。

### 3.2 PA 即時監控(R1)— 批次 `feature/r1-api`

資料來源是 `netops-redis`(`netops-pa` 收集器寫入,PA-LIVE-PLAN §3–§4),本服務只讀;唯一的寫入是測試區手動開關 `netops:pa:control`(`collector-control`)。保留:TRAFFIC 明細 1 小時、統計 1 天;其他類型 2 天(D21);更早的資料用 §4.3 Log 明細查詢(FTP)。查詢權限一律 `netops.pa-realtime.read`;開關用 `netops.pa-realtime.write`。

| 方法 | 路徑 | 說明 |
| --- | --- | --- |
| GET | `/api/netops/pa-live/snapshot` | 收集器狀態 `collector` 與設備快照 `metrics`(`session`、`cpu`、`throughput`、`interfaces`) |
| GET | `/api/netops/pa-live/series?metric=&minutes=` | 指標趨勢(`minutes` 1–120,預設 60;由舊到新,最多約 360 點) |
| GET | `/api/netops/pa-live/top?type=&minutes=&limit=&dims=` | 最近 5 / 15 / 60 分鐘的排行與統計 |
| GET | `/api/netops/pa-live/logs?type=&limit=&before=&ip=&port=&action=` | 最新 log(由新到舊;`x-audit-level: meta`) |
| GET | `/api/netops/pa-live/stream?types=&ip=&port=&action=` | SSE 串流(`x-audit-level: meta`、`x-timeout-ms: 60000`) |
| PUT | `/api/netops/pa-live/collector-control` | 測試區暫停 / 繼續收集器(`netops.pa-realtime.write`、`x-audit-level: body`;正式區 403) |

**收集器狀態** `collector`:`state` 與中文 `message`、`updatedAt`(心跳時間)、`poll`(`enabled`、`paused`、`lastOkAt`、`error`、`errorAt`)、`receive`(`enabled`、`paused`、`tls`、`httpLastAt`、`syslogLastAt`)、`redis`(`error`)、`counters`(`received`、`dropped`、`rejected`、`malformed`、`redisFailed`、`paused`,收集器啟動後累計)。`enabled` 是主機設定的總開關(`PA_POLL_ENABLED`、`PA_RECEIVE_ENABLED`);`paused` 是測試區手動開關的**實際**狀態(收集器回報;總開關關閉時一律 `false`);`counters.paused` 是接收暫停期間丟棄的筆數。

| `state` | 條件 | 畫面 |
| --- | --- | --- |
| `ok` | 心跳 30 秒內更新 | 正常顯示 |
| `degraded` | 輪詢有錯誤(連不到 PA-560、Key 失效、某指令失敗)或 Redis 寫入錯誤 | 顯示錯誤;快照過期的指標顯示「停止更新」 |
| `disabled` | `PA_POLL_ENABLED`、`PA_RECEIVE_ENABLED` 都關閉 | 「收集器未啟用」 |
| `paused` | 總開關有開的部分都被測試區手動開關暫停 | 「收集器已暫停」;快照 60 秒後過期為「停止更新」 |
| `stopped` | 心跳超過 30 秒沒更新 | 「資料停止更新」,`metrics` 全為 `null`(**不顯示舊快照**,AGENT §5) |
| `not-running` | Redis 沒有心跳 | 「收集器沒有啟動過」 |
| `unavailable` | Redis 連不上或未設定 | 「無法連線即時資料庫」,`metrics` 全為 `null` |

- `snapshot` 在 Redis 連不上時仍回 **200**(`state: unavailable`):頁面每 10 秒更新,回 5xx 會累積 BFF 斷路器失敗、讓整個 `netops-api` 被短路。其他查詢回 **424** `NETOPS_REDIS_UNAVAILABLE`(同樣不用 5xx;R1 審查時確認 BFF `upstream.ts` 把上游 5xx 計為斷路器失敗)。Redis 回指令錯誤(程式或資料問題)回 500 `INTERNAL_ERROR`。Redis 不可用與恢復時 `netops-api` 各記一筆 warn。
- 收集器心跳裡的錯誤(`poll.error`、`redis.error`)回給畫面前**只留分類**(例 `session:API Key 無效或權限不足`、`連不到主機`、`連線逾時`、`憑證驗證失敗`、`設備不支援此查詢`),不含主機、IP 與網址;原文看 `netops-pa` 容器日誌。
- **測試區手動開關**(2026-11-09 需求方決定「在測試區我想要有按鈕可以停用或開啟」):`snapshot` 另回 `control`(`available`:這個部署區能不能切換,正式區 `false`;`pollPaused`、`receivePaused`:**要求的**狀態;`updatedAt`、`updatedBy`:最後操作時間與「姓名(工號)」)。`PUT /collector-control` 內容 `{ "pollPaused"?: boolean, "receivePaused"?: boolean }`(至少一個,未知欄位忽略),只寫要求的狀態並回 `control`;收集器每次輪詢前讀(輪詢)、每 5 秒讀一次(接收),實際狀態看 `collector.poll.paused` / `receive.paused`。輪詢暫停時不查 PA-560、清掉介面計數(繼續後第一輪介面流量為 `null`);接收暫停時端點仍開著,收到的 log **丟棄並計數** `counters.paused`(HTTP 仍回 200,避免 PA-560 重送),不寫 Redis。總開關關閉時寫入照樣成功但不會生效(畫面停用該按鈕並說明原因)。套用最長延遲:輪詢為一個輪詢間隔(預設 15 秒),接收為 5 秒。正式區 `PUT` 回 **403** `NETOPS_PA_CONTROL_DISABLED`,`netops-pa` 也不讀這個鍵。Redis 連不上回 424。
- 查詢成本:`top` 60 分鐘的 TRAFFIC 全部維度約 540 個 Redis 指令(各維度同時送出);畫面每 30 秒查一次。
- 每個快照 60 秒沒更新就過期為 `null`;快照帶 `time`(收集器取得的時間)。`session`:`active`、`max`、`utilization`(%)、`tcp`、`udp`、`icmp`;`throughput`:`bps`、`pps`、`cps`;`cpu`:`mgmt`(管理平面 %)、`dataplane`(資料平面各核心平均 %)、`memUsed`、`memTotal`(bytes);`interfaces.items[]`:`name`、`rxBps`、`txBps`(第一次輪詢或計數歸零時為 `null`)。
- `top`:`totals`(`count`;TRAFFIC 另有 `bytes`、`packets`)、`kpis`(例 `action: { allow: 13, deny: 2 }`;每分鐘每項最多 50 種值,其餘併為 `(其他)`)、`tops[dim]: [{ key, value }]`(每分鐘只保留前 200 名,合併後為近似值;`*Bytes` 維度的 value 是位元組)、`perMinute: [{ minute, count }]`、`retentionSec`。次數已乘 Repeat Count(TRAFFIC 除外)。維度:TRAFFIC `src`、`dst`、`app`、`rule`、`port`、`srcBytes`、`dstBytes`、`appBytes`;其他類型見 `backend/src/infra/redis/index.ts` `TOP_DIMS`。
- `logs`(剛好湊滿 `limit` 時 `nextBefore` 不是 `null`,下一頁可能是空的):`items[]` 為 log 欄位(key 同舊版 `palog.js` / `paevents.js`,PA-LIVE-PLAN §4)加 `id`、`type`、`receivedAt`(收集器收到的時間);`nextBefore`(下一頁游標,沒有更早資料為 `null`)、`scanned`、`truncated`(篩選時一次最多掃描 5000 筆,沒湊滿 `limit` 時為 `true`:結果不完整)、`earliest`(Redis 內最早一筆的時間)、`retentionSec`。`ip` 比對 `src`、`dst`、`natSrc`、`natDst`、`ip`、`publicIp`、`privateIp`;`port` 比對 `dport` 或 `sport`(威脅類 log 自 2026-11-10 起也帶 `sport`、`natDport`,PA 的 HTTP Payload 有加變數才有值,沒有就沒有這兩個欄位;`natDport` 不參與 `port` 篩選);`action` 完全相同。
- `stream`(SSE,寫法同 §3.1):立即送 `retry: 5000` 與 `open`(`types`、`filter`、`heartbeatSec`、`maxSec`、`resumed`),接著 `snapshot`(同 `GET /snapshot`,之後每 10 秒);每 1 秒檢查一次新 log(2026-11-10 由 2 秒縮短)並送 `logs`(`items` 由舊到新;每個 tick 最多送 1500 筆,超過的筆數在 `dropped`,正常為 0;一個 `logs` 事件最多 200 筆,較多時分成數個事件,**只有最後一個事件帶 `id`**,中途斷線會從上一個 tick 重送、瀏覽器依 `id` 去重;某類型一個 tick 讀到 1500 筆以上跟不上時,跳到最新並列在 `skipped`。舊上限:2 秒 / 200 筆 / 500 筆,TRAFFIC 約 107–117 筆/秒時實測約 24% 被捨棄);每 15 秒 `heartbeat`。`types` 預設 `traffic,threat`。只有 `logs` 事件帶 `id`(游標 `traffic:<StreamID>,threat:<StreamID>`),斷線重連時以 `Last-Event-ID` 接續;沒有游標時只送連線之後的新 log;游標比現在早超過 **5 分鐘**的類型不接續(從最新開始,列在 `open.gap`),重連只補斷線期間,不能用來撈舊明細(舊明細用 `GET /logs`,有稽核)。某類型讀取失敗時該類型的游標不推進(恢復後補上),送 `degraded`(`types`、`message`;恢復時 `types` 為空)。單一連線最長 **5 分鐘**(需求方 2026-11-05 決定;撤權後最晚 5 分鐘停止),每人 **3** 條(2026-11-10 需求方決定由 2 提高到 3:同一人多個分頁或多台裝置)、全系統 20 條,超過回 **429** `NETOPS_STREAM_BUSY`。Redis 暫時失敗時串流不中斷,`snapshot` 帶 `state: unavailable`。
- 前端重連(2026-11-10 驗收 §4.4-3):伺服器 5 分鐘結束連線後,瀏覽器 `EventSource` 自動重連;重連時若 Access Token 已過期,BFF 回 401,`EventSource` 不經 web-kit,不會自己 Refresh。前端探測到 401 時先呼叫 web-kit 的 `refreshSession()`,成功立即重連,失敗導向入口網登入;換發後仍 401(連線成功前只換發一次)才照一般錯誤退避。

---

## 4. 防火牆 PA-560

### 4.1 流量總覽(TRAFFIC)— 批次 `feature/netops-b2-pa`

| 方法 | 路徑 | 權限 | 舊版 |
| --- | --- | --- | --- |
| GET | `/api/netops/pa/days` | `netops.pa.read` | `GET /palog/days` |
| GET | `/api/netops/pa/overview?from&to&top&source` | `netops.pa.read` | `GET /palog/summary` |
| GET | `/api/netops/pa/options?from&to&source` | `netops.pa.read` | `GET /palog/options` |

**資料來源(C3,ARCHITECTURE D29、D42、D43)**:**只查 ClickHouse**(2026-11-11 需求方決定捨棄 FTP 查詢路徑、不再並行 2 週)。`source` 參數保留只為相容,只接受 `clickhouse`(或省略);`ftp`、`auto` 已移除,帶了回 400。回應的 `source` 固定 `clickhouse`。
- ClickHouse 無法使用或未設定回 503 `NETOPS_CLICKHOUSE_UNAVAILABLE`(不再改用 FTP)。
- **保留期限**:回應 `coverage` = ClickHouse 實際有 TRAFFIC 的日期範圍 `{ from, to }`(正式區保留 30 天);期間有一部分在 `coverage.from` 之前時 `partial: true`;期間**整個**在之前回 404 `NETOPS_PA_OUT_OF_RETENTION`(訊息含有資料的範圍),不回 0。
- `rows`、`allow`、`block`、`bytes`、`hours`、`actions` 來自每小時彙總表(含進行中的小時);`top`、`topBytes`、`scan`、`sent`、`recv`、`subtypes`、`timeMin`、`timeMax` 來自 ClickHouse 每小時摘要(和舊版 FTP 摘要同一份核心邏輯),**只算到 `topsUntil`**(最後一個已結束、已建好摘要的小時的結束時間;背景每 5 分鐘建,小時結束 3 分鐘後才建)。`topsState`:`ok`、`not-ready`(服務剛啟動,摘要建立中)、`stale`(太久沒更新,ClickHouse 可能停止),不是 `ok` 時排行不完整。`files` 為有資料的小時數,`missing` 為已結束、有資料但摘要還沒建好(或筆數變了待重建)的小時數;`import` 為摘要建立狀態(`busy` 建立中、`failed` 1 = 上一輪失敗)。
- 同樣的參數 60 秒內重複查詢走 Redis 快取(CQ11),所以結果最多晚 60 秒;`topsState` 不是 `ok` 的結果不快取。有資料的日期另在程序內記 2 分鐘。
- `quality`(2026-12-23):期間內的 log 完整度,不走快取。`gaps`:FTP 對帳有缺口、還沒補齊的日子 `{ day, missing, ratio }`(只含 TRAFFIC,`ratio` 為 0~1);`drops`:`netops-pa` 丟棄 log 的期間 `{ from, to, count, ongoing, trafficBackfilled }`(`netops-api` 每分鐘比對心跳的 `dropped` + `redisFailed`,所有類型合計;存 `palogs/drops.json`,保留 92 天;`trafficBackfilled` = 那幾天 TRAFFIC 對帳都沒有缺口,威脅類不會補)。
- `partial`:TRAFFIC 以 ClickHouse 最早一小時判斷(最早那天可能只從中午才有資料),威脅類以天判斷。`/pa/options` 超過保留期限同樣回 404。
- 和舊版 FTP 摘要的差異:FTP 每個檔案只留前 300 名再合併,ClickHouse 每小時只留前 300 名再合併(排行尾端的數字可能不同)。

**`GET /pa/days`**:ClickHouse 有 TRAFFIC 的日期(新的在前);`files` 沿用舊欄位名稱,意思改為**有資料的小時數**;另有 `coverage`(有資料的範圍,沒有資料為 null)。畫面用它顯示可查的範圍(取代舊的「已分析 … 天」)。

```jsonc
{ "days": [ { "day": "2026-11-02", "files": 6, "rows": 1830000 } ], "import": { /* ImportStatus,不含 running */ } }
```

**`GET /pa/overview`**:合併期間內各檔案的摘要。`top` 為排行筆數(1–100,預設 20)。

```jsonc
{
  "from": "2026-11-01", "to": "2026-11-02",
  "files": 12,                                   // 期間內已分析的檔案數;0 表示沒有資料(不是沒有流量)
  "missing": 0,                                  // 已分析但摘要讀不到的檔案數;大於 0 表示總覽不完整
  "import": { "busy": false, "failed": 0 },      // 有檔案還在分析或分析失敗時,總覽可能不完整
  "rows": 3600000, "allow": 3500000, "block": 100000,
  "bytes": 123456789, "sent": 23456789, "recv": 100000000,
  "timeMin": "2026-11-01T00:00:01+08:00", "timeMax": "2026-11-02T23:59:58+08:00",
  "hours": [ { "hour": "2026-11-01T00:00:00+08:00", "n": 150000, "allow": 146000, "block": 4000, "bytes": 5000000 } ],
  "actions": { "allow": 3500000, "deny": 90000, "drop": 10000 },
  "subtypes": { "end": 3500000, "deny": 100000 },
  "top": { "src": [ { "key": "10.10.1.5", "n": 120000, "bytes": 3456789 } ] /* 其他排行見下 */ },
  "topBytes": { "src": [ { "key": "10.10.1.5", "n": 120000, "bytes": 3456789 } ] },
  "scan": [ { "src": "1.2.3.4", "n": 5000, "dsts": 300, "ports": 2, "zone": "untrust → trust" } ],
  "source": "clickhouse",                        // C3:實際來源 ftp | clickhouse
  "topsUntil": "2026-11-12T09:00:00+08:00"       // C3:只有 clickhouse 來源;排行只算到這個時間(不含)
}
```

排行名稱(`top` 的 key,與舊版相同):`src`、`dst`、`dport`、`app`、`rule`、`zone`、`srcCountry`、`dstCountry`、`user`、`category`、`blockSrc`、`blockDst`、`blockDport`、`blockRule`、`inboundBlockSrc`、`inboundAllow`、`riskApp`、`endReason`、`srcHost`、`upSrc`、`upDst`、`upRiskSrc`、`upRiskPair`、`upRiskApp`、`aiSrc`、`aiPair`、`aiApp`。`topBytes` 只有依位元組排序有意義的排行。

**`GET /pa/options`**:明細查詢的下拉選項(期間內出現過的值)。

```jsonc
{ "apps": ["ssl", "web-browsing"], "rules": ["Allow-Web"], "zones": ["trust", "untrust"], "actions": ["allow", "deny"] }
```

### 4.2 安全事件(其他類型 log)— 批次 `feature/netops-b2-ad`

| 方法 | 路徑 | 權限 | 舊版 |
| --- | --- | --- | --- |
| GET | `/api/netops/pa-events/types` | `netops.pa.read` | `GET /pa-events` |
| GET | `/api/netops/pa-events/overview?type&from&to&top` | `netops.pa.read` | `GET /pa-events/summary` |

`type`:`threat`、`url`、`data`、`wildfire`、`decryption`、`globalprotect`、`userid`(只列出有設定 FTP 目錄的類型)。

**資料來源(C3,D43)**:`threat`、`url`、`data`、`wildfire` **只查 ClickHouse**(全部來自 ClickHouse 每小時摘要,只到 `topsUntil`;`files` 為有摘要的小時數;`coverage`、`partial`、`topsState` 與 404 `NETOPS_PA_OUT_OF_RETENTION`、503 規則同 §4.1;正式區威脅類保留 90 天);`decryption`、`globalprotect`、`userid` 不進 ClickHouse(AGENT.md §7.2),仍是 FTP 已分析的摘要(`source: "ftp"`)。`types` 回應每個類型多 `source` 與 `coverage`(`dir` 照舊),ClickHouse 類型的 `days` 為 ClickHouse 有資料的日期、**`files` 意思改為有資料的小時數**;ClickHouse 無法使用時這幾個類型 `unavailable: true`,解密等 FTP 類型照常列出。

```jsonc
// GET /pa-events/types
{ "types": [ { "type": "threat", "label": "威脅", "dir": "/threat", "files": 30, "rows": 52000, "days": ["2026-11-02", "2026-11-01"] } ] }

// GET /pa-events/overview?type=threat&from=2026-11-01&to=2026-11-02
{
  "type": "threat", "label": "威脅", "from": "2026-11-01", "to": "2026-11-02",
  "files": 4, "missing": 0, "import": { "busy": false, "failed": 0 },
  "rows": 5200,
  "timeMin": "2026-11-01T00:03:11+08:00", "timeMax": "2026-11-02T23:50:02+08:00",
  "hours": [ { "hour": "2026-11-01T00:00:00+08:00", "n": 210 } ],
  "kpis": [ { "key": "action", "title": "動作", "items": [ { "key": "alert", "n": 4000 } ] } ],
  "tops": [ { "key": "name", "title": "威脅名稱", "items": [ { "key": "…", "n": 300 } ] } ]
}
```

`kpis`、`tops` 的項目依類型不同(與舊版 `server/lib/paevents.js` 定義相同)。

### 4.3 Log 明細查詢與匯出(工作模式,D6)— 批次 `feature/netops-b2-logs`

舊版 `POST /palog/search` 同步等待最長 180 秒,超過路由上限,改成工作模式。**C3 起只查 ClickHouse 的 TRAFFIC 原始 log**(D43,捨棄 FTP 掃描),依時間由舊到新取前 `limit` 筆。

**ClickHouse 明細(C3,D43)**:期間最長 30 天;只用關鍵字 `q`、沒有其他條件時最長 1 天(超過回 400,`details` 指出 `q`);執行上限 50 秒,全系統同時 2 個、每人 1 個。`source` 只接受 `clickhouse`(或省略)。期間整個超過保留期限回 404 `NETOPS_PA_OUT_OF_RETENTION`;期間內沒有 log 回 404 `NETOPS_PA_NO_DATA`;ClickHouse 連不上回 503 `NETOPS_CLICKHOUSE_UNAVAILABLE`;執行中失敗或超過 50 秒時工作 `failed`,`error.code` 為 `NETOPS_CLICKHOUSE_UNAVAILABLE`。
- 條件語意同舊版(IP 完全相同 / CIDR / 萬用字元並比對 NAT、Port、動作…);`q` 比對主要文字欄位(IP、Port、類型、協定、規則、使用者、App、區域、動作、URL 類別、國家、結束原因、主機名稱)串起來的字串,不是整列原始 CSV(數字欄位如位元組、Session ID 不在比對範圍)。IP 以位址值比較:IPv6 的 CIDR 用真正的範圍,`::1` 與 `0:0:0:1` 視為相同。
- **威脅 log(V-b2 C7 第二輪,需求方 2026-11-13 決定)**:`type` 為 `TRAFFIC`(預設)或 `THREAT`。`THREAT` 查威脅 log(`pa_threat_logs` 的 `log_type = threat`,不含 url / data / wildfire),另可用 `severity`(`critical`、`high`、`medium`、`low`、`info`;`informational` 視同 `info`)與 `threat`(威脅名稱包含,不分大小寫);其他條件同 TRAFFIC(威脅表沒有的欄位 `sport`、`endReason`… 不在 `q` 比對範圍,改比對威脅名稱、URL、嚴重度)。`TRAFFIC` 帶 `severity` 或 `threat` 回 400(不靜默忽略)。期間內沒有威脅 log(`log_type = threat`)回 404 `NETOPS_PA_NO_DATA`;`coverage` / `partial` 依威脅類(threat、url、data、wildfire)整體的資料範圍(同 §4.2),所以某天只有 url 類時 coverage 會含那天、查詢則回 404。結果 `result.type` 為查詢的類型;資料列欄位同 `ROW_FIELDS`,`threat` 為威脅名稱、`severity` 為嚴重度,流量欄位(`bytes`、`sent`…)為空白;匯出檔名開頭 `PA_threat_`。
- 名稱(AC3):`name` 比對 IP 對照表的姓名、部門、設備名稱,換成 IP 範圍後查(見 §11);和 IP 條件一樣算「有條件」(不受只用 `q` 的 1 天限制)。前端不把 `name` 寫進網址。
- 國家:`country` 比對來源或目的任一方(相容);`srcCountry`、`dstCountry` 只比對來源 / 目的國家(包含,不分大小寫)。PA 對私有 / 保留位址的國家欄位填網段範圍(例 `10.0.0.0-10.255.255.255`),不是國家;畫面點選這類項目時改帶 `src` / `dst` 的 CIDR(C7b)。
- 結果 `result.source` 固定 `clickhouse`;`files`、`filesScanned` 為 0(舊欄位),`scanned` 為 ClickHouse 讀過的列數,`stopReason` 為 `''` 或 `limit`,`coverage`、`partial` 同 §4.1(`partial` 時匯出檔名結尾加「_部分期間超過保留期限」);`progress` 只有 `{ found: 0 }`。

| 方法 | 路徑 | 權限 | 說明 |
| --- | --- | --- | --- |
| POST | `/api/netops/pa/log-searches` | `netops.pa-log.read` | 送出查詢,回 202 + 工作狀態 |
| GET | `/api/netops/pa/log-searches/{id}` | `netops.pa-log.read` | 工作狀態;完成時 `result` 為查詢摘要(不含資料列) |
| GET | `/api/netops/pa/log-searches/{id}/rows?page&pageSize` | `netops.pa-log.read` | 查詢結果分頁(工作完成後) |
| GET | `/api/netops/pa/log-searches/{id}/export` | `netops.pa-log.read` | 下載查詢結果 CSV(UTF-8 BOM,欄名中文) |
| DELETE | `/api/netops/pa/log-searches/{id}` | `netops.pa-log.read` | 取消(冪等),回 204;已完成的工作則丟棄結果、釋放記憶體 |

```jsonc
// POST /pa/log-searches(from / to 必填;其他條件選填,與舊版相同)
{
  "from": "2026-11-02T08:00:00+08:00", "to": "2026-11-02T09:00:00+08:00",
  "src": "10.10.1.5", "dst": "10.10.0.0/16", "ip": "10.10.124.*", "port": "443,8443", "proto": "tcp",
  "app": "ssl", "rule": "Allow", "action": "block", "fromZone": "trust", "toZone": "untrust",
  "user": "S112009", "country": "TW", "srcCountry": "China", "dstCountry": "Japan", "q": "keyword", "limit": 2000,
  "type": "THREAT", "threat": "Brute Force", "severity": "high"   // type 省略為 TRAFFIC;threat、severity 只有 THREAT
}
```

- IP 條件:完全相同、萬用字元(`10.10.*`)、CIDR(`10.10.0.0/16`);同時比對 NAT 位址。只能用 IP / CIDR 字元,`*` 最多 4 個(連續的視為一個),否則 400。
- 同時只執行 1 個明細查詢,其他排隊(`status: queued`);每人保留最近 5 筆已完成的結果。
- `action`:`allow`、`block`(非 allow)、或 PA 的動作原文。
- `limit` 預設與上限都是設定 `PA_SEARCH_LIMIT`(預設 2,000,可設 1–10,000;結果保留在記憶體 30 分鐘,調高前先估記憶體)。
- 期間最長 31 天(超過回 400);`port` 只能是數字、逗號與空白。
- 期間內沒有已分析的檔案時,建立工作直接回 404 `NETOPS_PA_NO_DATA`(請先到 FTP Log 檔案同步)。
- 工作執行上限為掃描秒數 + 60 秒;`progress` 為 `{ filesScanned, files, rows, found }`,每掃完一個檔案更新。
- 查詢與匯入共用 FTP 連線名額(測試區 1 條):匯入進行中時,查詢會排隊等候(工作狀態維持 `running`、`progress.filesScanned` 不動)。

```jsonc
// 完成時的 result
{
  "source": "ftp",          // C3:實際來源 ftp | clickhouse
  "type": "TRAFFIC",        // TRAFFIC | THREAT
  "from": "2026-11-02T08:00:00+08:00", "to": "2026-11-02T09:00:00+08:00",
  "total": 120, "limit": 2000,
  "files": 2, "filesScanned": 2, "scanned": 845000, "seconds": 12.3,
  "stopReason": ""          // "" 全部掃完 | "limit" 達筆數上限 | "timeout" 超過掃描秒數或等不到 FTP 連線(結果不完整,匯出檔名加「_不完整」)
                            // FTP 讀取失敗時工作為 failed,原因在 error
}

// GET /pa/log-searches/{id}/rows:依時間排序;欄位順序同舊版 ROW_FIELDS
{ "items": [ { "time": "2026-11-02T08:00:03+08:00", "subtype": "end", "action": "allow", "src": "10.10.1.5", "sport": 51234,
               "dst": "8.8.8.8", "dport": 443, "proto": "tcp", "app": "ssl", "rule": "Allow-Web", "fromZone": "trust", "toZone": "untrust",
               "srcUser": "", "natSrc": "", "natDst": "", "bytes": 1234, "sent": 600, "recv": 634, "packets": 10, "elapsed": 3,
               "endReason": "tcp-fin", "category": "any", "srcCountry": "10.0.0.0-10.255.255.255", "dstCountry": "United States",
               "appRisk": 4, "threat": "", "severity": "", "url": "" } ],
  "total": 120, "page": 1, "pageSize": 50 }
```

### 4.4 活動熱力圖與時段明細(V-a)— 批次 `feature/viz-a-heatmap-data`

設計見 [VIZ-RULES-DESIGN.md](archive/VIZ-RULES-DESIGN.md) §3、§4.2、§4.3(決策 D34、D35;V1、V3、X4、X8、X9)。熱力圖只讀 ClickHouse 彙總表 `pa_heat_5m` / `_1h` / `_1d`(物化檢視從原始表算;正式區每 5 分鐘保留 1 年、每小時與每天 5 年,測試區 3 天);時段明細讀原始表,一次最多 1 天。

| 方法 | 路徑 | 權限 | 稽核 | 說明 |
| --- | --- | --- | --- | --- |
| GET | `/api/netops/pa/heatmap?granularity&metric&date` | `netops.pa.read` | — | 熱力圖格子 |
| GET | `/api/netops/pa/slice?start&end&type…` | `netops.pa-log.read` | `meta` | 時段明細;30 秒內回 200,否則 202 工作(`x-timeout-ms: 40000`) |
| GET | `/api/netops/pa/slices/{id}` | `netops.pa-log.read` | `meta` | 時段明細工作狀態(完成時含 `result`) |
| DELETE | `/api/netops/pa/slices/{id}` | `netops.pa-log.read` | — | 取消 / 丟棄結果(冪等,204) |

**熱力圖**:

| 參數 | 值 | 說明 |
| --- | --- | --- |
| `granularity` | `year` \| `month` \| `day` | 必填。`year`:以 `date` 所在週(週一開始)為最後一欄往前共 53 週,一格一天;`month`:`date` 所在月,一格一小時;`day`:`date` 當天,一格 5 分鐘 |
| `metric` | `traffic` \| `deny` \| `threat` \| `ad` | 必填。`traffic` = 位元組;`deny` = 非 allow 筆數;`threat` = `10×critical + 5×high + 2×medium + 1×low`(只算 `log_type = threat` 的筆數,不乘 Repeat Count);`ad` 是 AD 階段(V-d)預留,回 409 `NETOPS_HEATMAP_METRIC_UNAVAILABLE` |
| `date` | `YYYY-MM-DD` | 預設今天;晚於今天回 400。`day` 超過 1 年(5 分鐘彙總保留)回 422 `NETOPS_HEATMAP_OUT_OF_RETENTION`,`details.earliest` 為最早可查日 |

```jsonc
{
  "granularity": "month", "metric": "traffic", "date": "2026-11-11",
  "from": "2026-11-01T00:00:00+08:00", "to": "2026-12-01T00:00:00+08:00", "bucketSeconds": 3600,
  "coverage": {
    "since": "2026-11-10T15:00:00+08:00",   // 彙總表最早的格子;更早的格子 v = null(沒有資料,不是 0)。表內沒有資料時 null
    "gaps": [ { "from": "2026-11-10T13:00:00+08:00", "to": "2026-11-10T14:00:00+08:00", "reason": "recon-gap" } ],  // recon-gap:§5.3 每日對帳的缺口小時;no-data:彙總表沒有的連續格子
    "gapsKnown": true                       // false:沒有對帳(ClickHouse 未設定),缺口未檢查
  },
  "levels": { "method": "quantile", "thresholds": [120000000, 480000000, 1500000000] },  // level 2–4 的下限;threat 為 { "method": "severity", "thresholds": [] }
  "cells": [                                // 開始時間在現在之後的格子不回
    { "t": "2026-11-11T08:00:00+08:00", "v": 2345678901, "level": 4, "partial": false,
      "tip": { "bytes": 2345678901, "sessions": 412345, "deny": 3120,
               "threats": { "critical": 0, "high": 2, "medium": 5, "low": 11, "info": 40 },
               "topIp": { "traffic": "10.10.112.20", "deny": "10.10.113.7", "threat": "10.10.112.31" } } }  // topIp 為近似值(topK),畫面標「約」;沒有時 null
  ],
  "generatedAt": "2026-11-11T02:12:00.000Z"
}
```

- `level`:`traffic`、`deny` 依本視圖非 0 格的 25 / 50 / 75 百分位分 1–4(0 = 0 或 null);`threat` 依最高嚴重度:critical 4、high 3、medium 2、low / info 1。只有 info 的格子 `v = 0`(權重 0)但 `level = 1`,畫面以 `level` 上色、以 `tip.threats` 說明。
- `coverage.since` 是整張彙總表最早的格子:上線當天(或 TTL 刪到一半的那天)的每天格只含部分時段,數字照實回、不標 `partial`(`partial` 只標已知的對帳缺口)。
- `v = null`:`coverage.since` 之前,或彙總表沒有該格(例:彙總上線前的時段、彙總中斷;彙總表是稀疏表,整格收不到任何 TRAFFIC 也沒有列,同樣視為沒有收到資料,不當成 0)。`since` 之後的這種格子會合併成 `reason: "no-data"` 的缺口列進 `coverage.gaps`(結束未滿 10 分鐘的格子可能還有遲到的寫入,不列);畫面顯示「沒有資料」,不畫成 0(2026-11-13 驗收 C1)。
- `partial`:格子和 `coverage.gaps` 重疊(含 `no-data`)。
- 快取(Redis `netops:cache:pa-heat:*`):含現在或結束未滿 1 小時的期間 60 秒,更早結束的期間 1 小時;三個指標共用同一份。FTP 補漏或 `rebuild-day.sh` 重建之後,最多 1 小時才看到新的數字。
- ClickHouse 未設定、連不上或查詢失敗回 503 `NETOPS_CLICKHOUSE_UNAVAILABLE`(同 §4.1)。

**時段明細**(點熱力圖格子、圖表聯動):

| 參數 | 說明 |
| --- | --- |
| `start`、`end` | ISO 8601 含時區,對齊到分鐘(秒忽略);`end` 必須晚於 `start`,最長 1 天,超過 400 |
| `type` | `traffic`(預設)\| `threat`(只查 `log_type = threat`) |
| 篩選(選填) | `ip`(比對來源 / 目的,含 NAT)、`src`、`dst`:**只接受單一 IP 或 CIDR**(不接受萬用字元);`app`、`country`(包含,不分大小寫)、`fromZone`、`toZone`(完全相同)、`dport`(0–65535)、`action`(`allow` \| `block`);`type=threat` 另有 `severity`(`critical`…`info`)、`threatName`(包含)。語意同 §4.3 ClickHouse 來源 |
| `rows` | 明細列數 0–200(預設 100);全部明細請用 §4.3 Log 明細查詢 |
| `sort` | `time`(預設,新到舊)\| `bytes`(只對 `traffic`) |

**熱 / 冷分界**:`hotFrom` = 今天 00:00 −(原始表保留天數 − 1)天(TRAFFIC 30 → 29 天、威脅 90 → 89 天;測試區 3 → 2 天;設定 `NETOPS_TTL_TRAFFIC_DAYS` / `NETOPS_TTL_THREAT_DAYS`,預設依部署區,要和 `apply-schema.sh` 一致)。`start ≥ hotFrom` 查原始表(`source: "hot"`);早於 `hotFrom` 的部分讀 **NAS 冷歸檔**(C4,每天一個 Parquet,帳號 `netops_cold` 以 `file()` 讀),`source` 為 `cold` / `mixed`(跨分界時兩段合併:總數相加、排行重排、明細列依排序合併),欄位格式和熱資料相同。冷歸檔關閉(`NETOPS_ARCHIVE_ENABLED=0`,例如正式區 NAS 空間還沒核准)回 409 `NETOPS_COLD_ARCHIVE_DISABLED`,`details.hotFrom` 為可查的起點。期間涵蓋的任何一天沒有歸檔成功回 404 `NETOPS_COLD_ARCHIVE_NOT_FOUND`,`details.missing` 為 `[{ type: "traffic" | "threat", day: "YYYY-MM-DD", status }]`,`status`:`missing`(尚未歸檔,例:前一天 02:30 之前)、`failed`(歸檔失敗,每小時重試中)、`expired`(超過歸檔保留期限:測試區 14 天;正式區至少 1 年)、`unreadable`(紀錄成功但檔案讀不到:NAS 未掛載或檔案遺失);TRAFFIC 明細另外要同一天的威脅歸檔(摘要列的威脅數)。不回傳檔案路徑。冷查詢全系統同時 1 個(Redis 鎖 `netops:cold:lock`,和每天 02:30 起的歸檔匯出共用),拿不到回 429 `NETOPS_COLD_QUERY_BUSY` 與 `Retry-After: 10`(`details.retryAfter` 同值,前端 web-kit 讀不到回應標頭時用)。冷查詢從 NAS 讀整天的檔,通常超過 30 秒轉成工作(202)。

**同步 30 秒,超過轉工作**:一律建 `pa-slice` 工作;30 秒內完成回 **200** 結果,否則回 **202** 工作狀態(§1.1),前端改輪詢 `GET /pa/slices/{id}`(完成時 `result` 為結果)。同一人、同一組參數在工作保留期間(30 分鐘)重送回同一個工作(進行中 202、完成 200),不重複查詢。工作每人同時 2 個、全系統 6 個(和 §4.3 分開計),同時執行 2 個(其餘排隊;一個工作內的 ClickHouse 查詢依序執行),每人保留 5 筆,執行上限 120 秒(ClickHouse 每個查詢 50 秒;冷工作 110 秒,全系統 1 個)。取消熱查詢工作時,已送出的 ClickHouse 查詢不會中止(結果是多人共用的快取),最多再跑 50 秒;30 秒內失敗直接回該錯誤(例 503 `NETOPS_CLICKHOUSE_UNAVAILABLE`)。熱查詢結果另有 60 秒共用快取(`netops:cache:pa-slice:*`)。

```jsonc
{
  "source": "hot",                        // hot | cold | mixed
  "type": "traffic", "start": "2026-11-11T08:00:00+08:00", "end": "2026-11-11T09:00:00+08:00",
  "filters": { "ip": "10.10.112.20" },    // 有帶的篩選條件
  "summary": { "sessions": 41234, "bytes": 2345678901, "sent": 1234567, "recv": 2344444334, "deny": 312,   // type=threat 時 sessions 為威脅筆數、bytes / sent / recv 為 0(不適用;前端 useSlice.summary 轉成 null 顯示「不適用」)
               "threats": { "critical": 0, "high": 2, "medium": 5, "low": 11, "info": 40 } },             // 同時段 log_type=threat 的筆數(type=traffic 時只套用 IP 條件)
  "top": {                                // 各 Top 10;traffic:依位元組 { key, sessions, bytes };threat:依筆數 { key, count }(name 另有 severity)
    "src": [ { "key": "10.10.112.20", "sessions": 1200, "bytes": 1300000000 } ], "dst": [], "app": [], "dport": [], "dstCountry": []
    // type=threat:{ "name": [ { "key": "…", "severity": "high", "count": 9 } ], "src": [], "dst": [], "srcCountry": [] }
  },
  "rows": [ /* traffic:欄位同 §4.3 ClickHouse 來源(time 為 +08:00);threat:time、subtype、src、dst、natSrc、natDst、rule、srcUser、app、fromZone、toZone、dport、proto、action、url、name、category、severity、direction、srcCountry、dstCountry、repeat、thrCategory、filedigest、filetype */ ],
  "rowsLimit": 100, "rowsTruncated": true,
  "coverage": { "partial": false, "gaps": [], "gapsKnown": true },
  "seconds": 0.8
}
```

### 4.5 分析儀表板(V-b1)— 批次 `feature/viz-b1-insight-frontend`

設計見 [VIZ-RULES-DESIGN.md](archive/VIZ-RULES-DESIGN.md) §4.4。一個視角一支 API,一次回該視角全部圖表的資料(畫面一個請求,快取一份 `netops:cache:pa-insight:*`:含今天或結束未滿 1 小時 60 秒,其他 10 分鐘)。權限 `netops.pa.read`。

| 方法 | 路徑 | 說明 |
| --- | --- | --- |
| GET | `/api/netops/pa/insight/traffic?from&to` | 流量視角 |
| GET | `/api/netops/pa/insight/threat?from&to` | 安全威脅視角 |

`from`、`to`:`YYYY-MM-DD`(含當天),最長 **90 天**(來源 IP 彙總與威脅原始表保留 90 天)、最早 5 年內;不存在的日期(例 `2026-02-31`)、`to` 晚於今天或早於 `from` 回 400。實際計算(沒命中快取)全系統同時 2 個,超過回 **429** `NETOPS_INSIGHT_BUSY`(`Retry-After` 與 `details.retryAfter` 為 5 秒;畫面倒數後重試)。時間序列的數值 `null` 表示沒有資料(彙總表最早的格子之前),和 0 不同;`coverage` 同 §4.4。ClickHouse 無法使用回 503 `NETOPS_CLICKHOUSE_UNAVAILABLE`。

```jsonc
// traffic
{
  "view": "traffic", "from": "2026-11-05", "to": "2026-11-11",
  "bucketSeconds": 3600,                 // trend:≤ 2 天 300、≤ 31 天 3600、其他 86400
  "allowDenyBucketSeconds": 86400,       // allowDeny:≤ 2 天 3600、其他 86400
  "coverage": { "since": "…", "gaps": [], "gapsKnown": true },
  "trend": [ { "t": "2026-11-05T00:00:00+08:00", "sent": 1200, "recv": 5400, "sessions": 310 } ],   // pa_heat_*
  "sankey": {                            // 來源區域 → App → 目的區域(位元組);App 取前 15,其他併「其他」
    "nodes": [ { "id": "z:LAN", "name": "LAN", "layer": 0 }, { "id": "a:ssl", "name": "ssl", "layer": 1 }, { "id": "d:WAN", "name": "WAN", "layer": 2 } ],
    "links": [ { "source": "z:LAN", "target": "a:ssl", "bytes": 3000 } ]
  },
  "topIp": [ { "ip": "10.10.112.20", "bytes": 3000, "sent": 1000, "recv": 2000, "sessions": 100 } ],  // pa_traffic_hourly_src;migration 003 之前的列上傳 / 下載為 0
  "topApp": [ { "app": "ssl", "bytes": 3000, "sessions": 100 } ],
  "allowDeny": [ { "t": "…", "allow": 90, "deny": 10 } ],
  "generatedAt": "…"
}
// threat(只算 log_type = threat 的筆數,不乘 Repeat Count)
{
  "view": "threat", "from": "…", "to": "…", "bucketSeconds": 3600, "coverage": { … },
  "score": { "critical": 1, "high": 2, "medium": 5, "low": 11, "info": 40,
             "prev": { "critical": 0, "high": 4, "medium": 3, "low": 9, "info": 30 },   // 前一個同長度期間;資料起點晚於前一期開始時為 null(畫面不顯示增減)
             "prevFrom": "2026-10-29", "prevTo": "2026-11-04" },
  "timeline": [ { "t": "…", "critical": 0, "high": 1, "medium": 0, "low": 2 } ],
  "countries": [ { "country": "China", "iso2": "CN", "count": 30, "critical": 1, "high": 5 } ],  // 全部國家(給地圖);內網範圍不列,對不到的併成 { "country": "未知", "iso2": null }
  "topInternalSrc": [ { "ip": "10.10.112.31", "count": 12, "high": 3 } ],   // RFC 1918 來源(V-c 網段設定後改用設定)
  "topServerDst": null,                  // 伺服器網段在偵測設定(V-c)之前沒有,見 notes
  "topNames": [ { "name": "…(12345)", "severity": "high", "count": 9 } ],   // 同名有多種嚴重度時取最高的
  "notes": [ "內網以 RFC 1918 判斷;伺服器網段尚未設定(偵測設定 V-c),「被攻擊最多的伺服器」暫不提供" ],
  "generatedAt": "…"
}
```

- 國家:PA 的國家欄位是英文全名,後端轉 ISO 3166-1 alpha-2(`backend/src/modules/pa-insight/countries.ts`);前端地圖以 ISO2 對應(`frontend/src/ui/charts/world/`)。
- 和流量總覽一致:`trend` 的 `sessions` 加總 = 流量總覽同期間的 `rows`(兩者都來自 ClickHouse 寫入的 TRAFFIC;彙總表上線前的日子要先用 `rebuild-day.sh` 回填)。

---

## 5. FTP Log 檔案 — 批次 `feature/netops-b2-pa`(PA)、`feature/netops-b2-ad`(AD)

FTP 唯讀(AGENT.md §7.4):「刪除分析結果」只刪本系統的摘要,不動 FTP。

### 5.1 PA(TRAFFIC 與其他類型共用)

| 方法 | 路徑 | 權限 | 舊版 |
| --- | --- | --- | --- |
| GET | `/api/netops/ftp/pa/files?path` | `netops.ftp.read` | `GET /ftp/browse` |
| GET | `/api/netops/ftp/pa/status` | `netops.ftp.read` | `GET /ftp/status` |
| POST | `/api/netops/ftp/pa/syncs` | `netops.ftp.write` | `POST /ftp/sync` |
| POST | `/api/netops/ftp/pa/analyses` | `netops.ftp.write` | `POST /ftp/analyze` |
| DELETE | `/api/netops/ftp/pa/analyses` | `netops.ftp.write` | `POST /ftp/cancel` |
| POST | `/api/netops/ftp/pa/result-deletions` | `netops.ftp.write` | `POST /ftp/forget` |

**`GET /ftp/pa/files?path=/threat`**:列出 FTP 目錄與每個檔案的分析狀態;`path` 省略時為 TRAFFIC 目錄,不可超出 FTP 根目錄(403 `NETOPS_FTP_PATH_FORBIDDEN`)。Windows 系統資料夾 `$RECYCLE.BIN`、`System Volume Information`(不分大小寫)不列出,AD 的清單同樣不列(2026-11-05)。

`isLog` 只看檔名;**能不能分析看目錄**:只有 `path === logDir`(TRAFFIC 目錄直屬)或 `type` 不是空字串(各類型目錄)時,檔案送 `POST /ftp/pa/analyses` 才會加入佇列。畫面在其他目錄(例如 `FTP_LOG_DIR` 之外的 `/my-data`)不顯示勾選框,只能瀏覽(2026-11-05)。

```jsonc
{
  "path": "/threat", "type": "threat",                // type:"" 表示 TRAFFIC 或一般目錄
  "root": "/", "logDir": "/", "pattern": "\\.(csv|log|txt|gz)$",
  "eventDirs": [ { "type": "threat", "label": "威脅", "dir": "/threat" } ],
  "items": [ {
    "name": "PA-560_threat_2026_11_02_last_calendar_day_0.csv", "path": "/threat/PA-560_threat_….csv",
    "dir": false, "size": 123456, "modified": "2026-11-03T00:05:00.000Z",
    "isLog": true,
    "state": "done",                                 // new | changed | done | error | queued | running
    "rows": 5200, "day": "2026-11-02",
    "timeMin": "2026-11-02T00:00:03+08:00", "timeMax": "2026-11-02T23:59:58+08:00",
    "analyzedAt": "2026-11-03T00:06:00.000Z", "ms": 3456, "error": ""
  } ]
}
```

**`GET /ftp/pa/status`**:`{ traffic: ImportStatus, events: ImportStatus, daily: DailySyncStatus }`(§1.2;`daily` 見 §5.4)。

**`POST /ftp/pa/syncs`**(無 body):在背景列出 TRAFFIC 與各類型目錄,把新的、已變更、上次失敗的檔案加入分析佇列;回 **202** `{ traffic: ImportStatus, events: ImportStatus }`。結果看 `GET /ftp/pa/status` 的 `lastSyncAt`、`lastSyncError` 與佇列。

**`POST /ftp/pa/analyses`**:分析選取的檔案(重新分析也用這個)。只接受 TRAFFIC 目錄(符合檔名規則)與各類型目錄下的 log 檔;大小與修改時間以 FTP 上的實際值為準(舊版由畫面傳入,`size`、`modified` 仍接受但不使用)。不在 FTP 上、不是 log 或不在這些目錄的檔案算在 `skipped`。佇列上限 5,000 個檔案,超過回 409 `NETOPS_IMPORT_QUEUE_FULL`。

```jsonc
// 請求(1–500 筆)
{ "items": [ { "path": "/PA-560_traffic_….csv" } ] }
// 回應
{ "added": 1, "skipped": 0 }
```

**`DELETE /ftp/pa/analyses`**:取消佇列並中斷分析中的檔案;回 `{ "cancelled": 3 }`(重複呼叫回 0)。

**`POST /ftp/pa/result-deletions`**:`{ "paths": ["/PA-560_traffic_….csv"] }`(1–500 筆)→ `{ "deleted": 1 }`。之後同步會重新分析。

### 5.3 FTP 與 ClickHouse 對帳、補漏(C3)— 批次 `feature/clickhouse-c3-reconcile`

ARCHITECTURE D33、D43、手冊 `PA-LOG-CLICKHOUSE-GUIDE.md` §11:FTP 只做對帳與補漏(查詢只用 ClickHouse,2026-11-11 起不再並行 2 週)。

| 方法 | 路徑 | 權限 | 說明 |
| --- | --- | --- | --- |
| GET | `/api/netops/pa/reconciliations?from&to` | `netops.ftp.read` | 已存的每日對帳結果(新的在前,期間最長 92 天) |
| POST | `/api/netops/pa/reconciliations` | `netops.ftp.write` | 立即對帳一天 `{ day: "YYYY-MM-DD" }`,回結果 |
| POST | `/api/netops/pa/backfills` | `netops.ftp.write` | 補漏 `{ day, hours? }`:先重新對帳,把缺口小時交給 `netops-ingest`,回 202 + 工作 |
| GET | `/api/netops/pa/backfills/{id}` | `netops.ftp.read` | 補漏工作狀態(保留 7 天) |

- **對帳**:每小時比 FTP 摘要的筆數(已分析的 FTP 檔的每小時統計,不另外讀 FTP)與 ClickHouse 每小時彙總的筆數。差異 = (FTP − ClickHouse) / FTP;> 0.5% 為 `gap`、< −0.5% 為 `excess`(可能重複)、FTP 沒有該小時為 `ftp-missing`、其他 `ok`。ClickHouse 開始收資料之前的小時、以及開始的那一小時(通常只收到一部分)不比。FTP 的筆數是各匯出檔摘要的加總;若 PA 匯出檔時間範圍互相重疊會把 FTP 算多(補漏時依 seqno 去重,補不出列、缺口仍在),此時請人工確認。
- 一天的 `status`:`ok`、`gap`(有缺口)、`pending`(FTP 這一天的匯出檔還沒同步分析完:隔天也要有已分析的檔案、沒有讀不到的摘要、沒有在分析中;不判斷缺口)、`not-covered`(ClickHouse 這天沒有資料)。
- 每天台灣時間 `NETOPS_RECON_TIME`(`HH:MM`,預設 **08:10**,需求方 2026-11-13 決定;`-1` = 不自動;舊的 `NETOPS_RECON_HOUR` 整點設定仍可用,`NETOPS_RECON_TIME` 優先)起自動對帳前 3 天並存檔;有缺口時服務日誌記 warn。**對帳要的 FTP 分析由對帳流程自己確保**:FTP 檔還沒分析完時先同步(只排 TRAFFIC 檔,30 分鐘最多一次),之後每 10 分鐘再試,直到不是 `pending`。PA 前一天的匯出檔實際約 **07:45** 才出現在 FTP,所以預設 08:10 開始;若 08:10 時檔還沒出現,先為 `pending` 再每 10 分鐘重試。
- **自動補漏**(需求方 2026-11-13 決定;`NETOPS_RECON_AUTO_BACKFILL=0` 關閉):自動對帳發現 `gap` 時,同手動 `POST /pa/backfills` 的流程送出補漏工作,`createdBy` 為 `system:recon`,工作 id 記在該天對帳結果的 `backfills`。缺口小時還找不到已分析的 FTP 檔、上一個補漏還在排隊或執行中、佇列已滿或 netops-redis 失敗時,照 `pending` 的規則每 10 分鐘再試;自動補漏全系統同時只有 1 個在排隊或執行(不佔滿佇列、不擋人工補漏)。補漏完成 20 分鐘後(等每小時彙總追上)重新判斷,沒缺口就結束,仍有缺口再送,同一天每天最多自動送 3 次(之後記 warn,改人工)。FTP 只保留 `NETOPS_FTP_RETENTION_DAYS`(預設 10,最多 30)天:4 天前到保留期限前一天、上次對帳仍有缺口或 `pending` 的日子每天自動再對帳、再補;到了保留期限仍有缺口或 `pending` 時記 warn(FTP 檔已刪或即將被刪,無法再補)。部署注意:Compose 一律給 `NETOPS_RECON_TIME`,原本在 `.env` 用 `NETOPS_RECON_HOUR=-1` 關閉自動對帳的,要改成 `NETOPS_RECON_TIME=-1`。
- **補漏**:`netops-ingest` 一次做一個工作,逐小時查 ClickHouse 已有的 seqno,從 FTP 逐列讀涵蓋該小時的 TRAFFIC CSV,**只補寫 seqno 不在 ClickHouse 的列**(`source = 'ftp'`;不刪除、不覆蓋既有資料;沒有 seqno 的列無法去重,略過並計數)。每小時彙總由物化檢視自動補上,總覽的每小時摘要偵測到筆數變了會重建。佇列最多 10 個工作。
- `hours`(選填):只補其中幾個缺口小時(ISO 8601 含時區);不是缺口的小時忽略。

```jsonc
// GET /pa/reconciliations?from=2026-11-12
{ "threshold": 0.005,
  "days": [ { "day": "2026-11-12", "checkedAt": "2026-11-13T06:00:02.120Z", "status": "gap", "ftpFiles": 158, "gaps": 1, "excess": 0,
              "hours": [ { "hour": "2026-11-12T01:00:00+08:00", "ftp": 351200, "ch": 348000, "diff": 0.009112, "status": "gap" } ],
              "backfills": ["…"] } ] }

// POST /pa/backfills → 202;GET /pa/backfills/{id}
{ "id": "…", "day": "2026-11-12", "hours": [ { "hour": "2026-11-12T01:00:00+08:00", "files": 7 } ], "state": "done",
  "createdBy": "S112009", "createdAt": "…", "startedAt": "…", "finishedAt": "…",
  "read": 351200, "skipped": 348000, "inserted": 3200, "noSeqno": 0, "error": null }
```

錯誤:ClickHouse 無法使用或未設定 503 `NETOPS_CLICKHOUSE_UNAVAILABLE`;FTP 還沒分析完、或缺口小時找不到已分析的 FTP 檔 409 `NETOPS_RECON_PENDING`;沒有缺口 409 `NETOPS_BACKFILL_NOTHING`;佇列已滿 409 `NETOPS_BACKFILL_BUSY`;工作不存在 404 `NETOPS_BACKFILL_NOT_FOUND`;Redis 讀寫失敗 424 `NETOPS_REDIS_UNAVAILABLE`。工作 `state` 為 `failed` 時 `error` 只有分類過的訊息:例如 FTP 檔沒有 Sequence Number 欄位(無法去重)、工作內容不合法(`netops-ingest` 執行前再驗:小時對齊且屬於該日期、31 天內、檔案在 `FTP_LOG_DIR` 之下且符合 `FTP_PATTERN`)、一個檔超過 70,000 列待補、`netops-ingest` 停止或重新啟動時中斷(重新送出即可,只補缺的列)。

### 5.2 AD

| 方法 | 路徑 | 權限 | 舊版 |
| --- | --- | --- | --- |
| POST | `/api/netops/ftp/ad/listings` | `netops.ftp.read` | `GET /ad/browse`(改工作模式) |
| GET | `/api/netops/ftp/ad/listings/{id}` | `netops.ftp.read` | 同上 |
| DELETE | `/api/netops/ftp/ad/listings/{id}` | `netops.ftp.read` | 取消(冪等,204) |
| GET | `/api/netops/ftp/ad/status` | `netops.ftp.read` | `GET /ad/days` 的 `job` |
| POST | `/api/netops/ftp/ad/syncs` | `netops.ftp.write` | `POST /ad/sync` |
| POST | `/api/netops/ftp/ad/imports` | `netops.ftp.write` | `POST /ad/import` |
| POST | `/api/netops/ftp/ad/result-deletions` | `netops.ftp.write` | `POST /ad/forget` |

**`POST /ftp/ad/listings`**:舊版要逐一列出每個日期資料夾(最長 120 秒),改成工作模式;回 202 + 工作狀態(§1.1)。畫面載入時**不送出**,有管理權限(`netops.ad-files.manage`)的人按「列出 FTP 資料夾」才送出;沒有管理權限的人看不到按鈕,只看得到 `GET /ftp/ad/status`(需求方 2026-11-05 決定)。API 權限仍是 `netops.ftp.read`:按鈕隱藏只是體驗,有 read 權限的人仍可直接呼叫(要在後端限制需另行決定)。完成時 `result`:

```jsonc
{
  "dir": "/AD_Log_Backup",
  "days": [ {
    "day": "2026-11-02", "path": "/AD_Log_Backup/20261102",
    "state": "done",                                // new | changed | done | orphan(已匯入但 FTP 上已沒有資料夾)
    "events": 5300, "importedAt": "2026-11-03T00:10:00.000Z",
    "files": [ { "name": "Security_GSMC-DC1.csv", "size": 1234567, "modified": "2026-11-03T00:01:00.000Z", "channel": "Security", "rows": 5000, "error": "" } ]
  } ]
}
```

**`GET /ftp/ad/status`**:

```jsonc
{ "running": false, "dir": "/AD_Log_Backup", "autoSyncMinutes": 0,
  "lastSyncAt": "2026-11-03T00:10:00.000Z", "lastSyncError": "",
  "lastResult": { "days": 30, "imported": [ { "day": "2026-11-02", "events": 5300 } ] } }
```

`dir`、`autoSyncMinutes` 與 `lastResult.imported[].day`(`YYYY-MM-DD`)同上。另有 `daily`(對帳後每日同步,同 §5.4;AD 是其中 `key: "ad"` 的類型)。

**`POST /ftp/ad/syncs`**(無 body):背景比對每個日期資料夾,有變更才重新匯入;回 **202** + `GET /ftp/ad/status` 的內容。正在同步時回 409 `NETOPS_AD_SYNC_BUSY`;沒有設定 FTP 時回 503 `NETOPS_FTP_NOT_CONFIGURED`。

多人同時送出清單工作時共用同一次 FTP 列表,不會多佔 FTP 連線;工作執行上限 3 分鐘;每人保留最近 10 筆已完成的清單。

**`POST /ftp/ad/imports`**:`{ "days": ["2026-11-02"] }`(1–60 天)不比對、一律重新匯入;回 **202**,同上。

**`POST /ftp/ad/result-deletions`**:`{ "days": ["2026-11-02"] }` → `{ "deleted": 1 }`。

---

### 5.4 對帳後每日同步(AC1)— 批次 `feature/ac1-recon-sync`

ARCHITECTURE D43、D44,IMPL-PLAN AC1(需求方 2026-11-13「每天對帳後一併同步」):解密、GlobalProtect、User-ID 與 AD 不進 ClickHouse,測試區 `FTP_SYNC_MINUTES=0`、FTP 只保留 10 天,不排程會遺失。沒有新 API;狀態放在 `GET /ftp/pa/status` 與 `GET /ftp/ad/status` 的 `daily`。

- **何時跑**:每天自動對帳(§5.3,`NETOPS_RECON_TIME`,預設 08:10)的每一輪結束後接著跑(對帳失敗也照跑)。`NETOPS_DAILY_SYNC=0` 關閉;`NETOPS_RECON_TIME=-1` 或沒有 ClickHouse(不自動對帳)時也不跑,只能在 FTP Log 檔案頁手動同步。
- **同步什麼**:只排 FTP 保留期限內(1 ~ `NETOPS_FTP_RETENTION_DAYS` − 1 天前)的檔:PA 解密、GlobalProtect、User-ID 目錄依**檔名日期**挑(`…_2026_11_13_last_calendar_day_0.csv` = 11/12 的資料;檔名沒有日期的不排),新的、已變更、失敗的排入分析;AD 只比對這些日期的資料夾,有變才匯入。**不同步 TRAFFIC 與威脅類**(查詢已改 ClickHouse;TRAFFIC 由對帳自己同步)。目錄設成 `-` 的類型不列入。
- **重試**(同對帳):前一天每個類型都匯入完成(`done`)今天就結束;還沒完成時對帳下一輪(10 分鐘後)再看,FTP 目錄 30 分鐘最多列一次;FTP 失敗只記 warn。一天最多試 90 次(約 15 小時)後停止並記 warn(`state: "gave-up"`)。較舊的日子同一輪一起排,沒補到的隔天再排。
- **中斷判定(!101,需求方 2026-11-16)**:某類型從前一天往前連續 **2 天以上**(`STALE_MIN_DAYS = 2`)FTP 都沒有檔(`none`),且**今天成功列過該類型的 FTP 目錄**(重新啟動後索引是空的,不能把「還沒列到」當成沒有檔)→ 該類型 `stale: true`:**不擋當天完成**(其他類型前一天都 `done` 就算 `state: done`,所以不擋 AC7 每日摘要),每日同步略過它;`noFileDays` 是連續沒有檔的天數。warn 同類型同一天只記一次(PA 與 AD 文字不同;從沒匯入過的類型標「可能未設定或中斷」)。保留期限內只有 1 天(`retentionDays` ≤ 2)時無法判斷,維持等待 / `gave-up`。FTP 又有檔時下一輪自動回到正常判斷。
- **超過保留期限**:保留期限到期(`retentionDays` ~ `retentionDays + 7` 天前)仍沒匯入的日子記 warn,每個類型每天一次;從沒匯入過的類型(PA 可能沒有匯出)不記。
- 狀態只在記憶體,重新啟動後當天重新判斷(已匯入的不會重複匯入)。

```jsonc
// GET /ftp/pa/status 的 daily(GET /ftp/ad/status 相同)
"daily": {
  "enabled": true, "at": "08:10", "retentionDays": 10,
  "state": "retrying",                 // disabled | waiting(今天還沒開始)| retrying(前一天還沒全部匯入)| done | gave-up
  "runDay": "2026-11-13", "lastRunAt": "…", "lastSyncAt": "…", "finishedAt": null, "tries": 2,
  "categories": [                       // decryption、globalprotect、userid(有設定目錄的)、ad(有設定 FTP)
    { "key": "globalprotect", "label": "GlobalProtect VPN",
      "noFileDays": 0, "stale": false,   // 從前一天往前連續幾天 FTP 都沒有檔(none);stale = 判定為中斷(見「中斷判定」)
      "days": [ { "day": "2026-11-12", "state": "pending" }, { "day": "2026-11-11", "state": "done" } ] }  // 新的在前,保留期限內
  ]
}
```

每一天的 `state`:`done` 已匯入;`pending` 在佇列、分析中或 AD 同步中;`error` 有檔案分析 / 讀取失敗;`none` 還沒有這天的檔(FTP 上還沒出現或還沒同步)。

## 6. AD 網域 — 批次 `feature/netops-b2-ad`

### 6.1 AD 事件總覽

| 方法 | 路徑 | 權限 | 舊版 |
| --- | --- | --- | --- |
| GET | `/api/netops/ad/days` | `netops.ad.read` | `GET /ad/days` |
| GET | `/api/netops/ad/overview?from&to` | `netops.ad.read` | `GET /ad/summary` |
| GET | `/api/netops/ad/agents` | `netops.ad.read` | 新(AD-3,§6.3) |

資料來源依 `NETOPS_AD_SOURCE`(AD-3,ARCHITECTURE D49):`ftp`(**未設定時的預設**,需求方 2026-11-24)讀本機 `adlogs/`;`clickhouse` 讀 `netops.ad_events`(含今天 Agent 即時送來的事件)。兩種來源回傳同樣的形狀,回應頂層多一個 `source`(`ftp` / `clickhouse`)。ClickHouse 無法使用回 503 `NETOPS_CLICKHOUSE_UNAVAILABLE`,不改查 FTP(D43)。

- `days`:`ftp` 時每天含匯入的 `files`、`importedAt`;`clickhouse` 時每天含 `agent` / `ftp` 筆數(Agent 寫入 / FTP 補寫)與 `computers`,頂層另有 `agents`(DC Agent 狀態摘要,即 §6.3 的 `summary`;netops-redis 無法使用時為 `null`)。兩種來源都有 `securityEvents` 與 `channelEvents`(各記錄類別的事件中文名稱對照:Security / System / Directory_Service / DNS_Server)。
- `overview`:`days` 為期間內有資料的天數。回應另附 `names`(IP 對照表,只含本回應出現的 IP;AC3)。

```jsonc
// GET /ad/days
{
  "source": "ftp",
  "days": [ { "day": "2026-11-02", "events": 5300, "importedAt": "2026-11-03T00:10:00.000Z", "files": [ { "name": "Security_GSMC-DC1.csv", "channel": "Security", "rows": 5000 } ] } ],
  "import": { "running": false, "lastSyncAt": "2026-11-03T00:10:00.000Z", "lastSyncError": "" },   // 失敗時只回「同步失敗,詳見 FTP Log 檔案頁」,細節在 GET /ftp/ad/status(ftp.read)
  "channels": { "Security": "安全性", "System": "系統", "Directory_Service": "目錄服務", "DNS_Server": "DNS 伺服器" },
  "securityEvents": { "4625": "登入失敗" }
}

// GET /ad/overview?from=2026-11-01&to=2026-11-02(與舊版 summarizeAd 相同,時間改 ISO)
{
  "from": "2026-11-01", "to": "2026-11-02",
  "days": 2,                                       // 期間內已匯入的天數;少於期間天數表示有日期沒有資料
  "total": 10600, "byChannel": { "Security": 10000 }, "byLevel": { "info": 9000, "audit_failure": 1000 },   // 等級:info、warning、error、critical、audit_success、audit_failure
  "timeMin": "2026-11-01T00:00:01+08:00", "timeMax": "2026-11-02T23:59:59+08:00",
  "hours": [ { "hour": "2026-11-01T00:00:00+08:00", "n": 400, "issue": 3 } ],
  "events": [ { "channel": "Security", "eventId": 4625, "level": "audit_failure", "provider": "…", "n": 30,
                "first": "2026-11-01T08:00:00+08:00", "last": "2026-11-02T09:00:00+08:00", "sample": "…", "computers": ["GSMC-DC1"], "name": "登入失敗" } ],
  "issues": [ /* 同 events */ ],
  "failAccounts": [ { "key": "S112009", "n": 3 } ], "failIps": [ { "key": "10.10.1.5", "n": 3 } ],
  "failReasons": [ { "key": "使用者名稱或密碼錯誤", "n": 3, "ips": [ { "key": "10.10.1.5", "n": 3 } ], "accounts": [ { "key": "S112009", "n": 3 } ] } ],
  "accountChanges": [ { "time": "2026-11-02T10:00:00+08:00", "eventId": 4728, "action": "…", "actor": "…", "target": "…", "group": "…", "privileged": true, "computer": "GSMC-DC1", "recordId": "123" } ],
  "privilegedChanges": 1, "accountsCreated": 0,
  "privLogons": [ { "key": "admin", "n": 10 } ]
}
```

### 6.2 AD Log 明細查詢與匯出

資料已在本機,查詢不掃 FTP,維持同步回應。

| 方法 | 路徑 | 權限 | 舊版 |
| --- | --- | --- | --- |
| GET | `/api/netops/ad/events?from&to&channel&level&eventId&q&account&ip&issueOnly&privileged&excludeNoAccount&reason&computer&dcDomain&name&page&pageSize` | `netops.ad-log.read` | `GET /ad/events` |
| GET | `/api/netops/ad/events/export?(同上條件,不含分頁)` | `netops.ad-log.read` | 舊版前端自行產生 CSV |

- `from`、`to`:時間參數(§1);`eventId` 可用逗號分隔多個;`issueOnly=true` 只看需要注意的事件;`privileged=true` 只看特權異動(特權群組的異動,或 1102、4794;同 AD 儀表板「特權群組異動」卡片的計數,2026-12-02 CR-07)。
- `excludeNoAccount=true`:排除「無帳號的驗證失敗」(事件 4776 且帳號空白),和 AD 儀表板登入失敗統計一致(RA-01);`reason`:登入失敗原因,**完全比對** `reason` 欄(最長 200;RA-04,原因下鑽用它,不要用 `q`)。匯出同樣支援,兩種資料來源都支援。
- AD-3 新增條件(`ftp` 與 `clickhouse` 兩種來源都支援):
  - `computer`:DC 主機名(例 `GSMC-DC1`;不分大小寫、忽略網域後段;只允許 `[\w.-]`、最長 64)。
  - `dcDomain`:DC 所屬網域(例 `gsmc.com.tw`;`ftp` 來源的事件沒有網域,查不到)。
  - `name`:IP 對照表的使用者姓名、部門或設備名稱(包含比對,最長 100)。後端先換成來源 IP 範圍再查;對照表沒有符合的回 400 `VALIDATION_FAILED`,符合的 IP 範圍超過 1,000 個也回 400(請縮小關鍵字)。
- 期間最長 31 天(超過回 400 `VALIDATION_FAILED`)。
- 匯出上限 20,000 筆,超過回 422 `NETOPS_EXPORT_TOO_LARGE`(請縮小條件)。欄位同舊版畫面匯出(時間、記錄、事件 ID、等級、來源、主機、帳號、執行者、對象、群組、來源 IP、工作站、原因、訊息),AD-3 起後面另加 `DC 網域`、`來源 IP 名稱 / 部門`(以匯出當下的 IP 對照表為準)、`資料來源`(Agent / FTP);以 `=`、`+`、`-`、`@` 開頭的文字前面加 `'`,避免 Excel 當成公式。

```jsonc
// GET /ad/events(新的在前)
{
  "items": [ { "time": "2026-11-02T08:00:00+08:00", "eventId": 4625, "level": "audit_failure", "levelText": "稽核失敗",
               "provider": "Microsoft-Windows-Security-Auditing", "computer": "GSMC-DC1", "recordId": "123", "channel": "Security",
               "message": "…", "account": "S112009", "domain": "GSMC", "ip": "10.10.1.5", "workstation": "PC01", "reason": "使用者名稱或密碼錯誤",
               "actor": "", "target": "", "group": "", "privileged": false,
               "dcDomain": "gsmc.com.tw",         // DC 所屬網域;ftp 來源為 ""
               "source": "agent",                 // agent(DC Agent 即時)/ ftp(FTP CSV 或 FTP 補寫)
               "logEpoch": 0 } ],                 // Event Log 世代(Agent 偵測到 RecordID 重置時 +1;ftp 來源為 null)
  "total": 30, "page": 1, "pageSize": 50,
  "scanned": 10600,                              // 期間內的事件總數(篩選前)
  "source": "clickhouse",                        // 資料來源(NETOPS_AD_SOURCE)
  "names": { "10.10.1.5": { "name": "…", "department": "…" } }   // IP 對照表(只含本回應出現的 IP;AC3)
}
```

### 6.3 DC Agent 狀態 `GET /ad/agents`(AD-3)

| 方法 | 路徑 | 權限 |
| --- | --- | --- |
| GET | `/api/netops/ad/agents` | `netops.ad.read` |

列出所有回報過心跳的 DC。**與 `NETOPS_AD_SOURCE` 無關**(只讀 `netops-redis`);netops-redis 無法使用回 424 `NETOPS_REDIS_UNAVAILABLE`。內容是 DC 回報的資料,後端只回白名單欄位、檢查型別並截斷字串(不整包轉出)。

- `state`:`ok`(心跳在 `staleSec` 內)、`stale`(超過 `staleSec`,畫面「停止更新」)、`offline`(超過 `offlineSec`,判定離線)、`unknown`(沒有心跳)。`staleSec` / `offlineSec` 即 `AD_HEARTBEAT_STALE_SEC`(90)/ `AD_HEARTBEAT_OFFLINE_SEC`(180)。
- `agent.skippedEvents`:Agent 啟動後累計因 XML 無法解析而略過的事件數;`agent.sendRejectStreak`:同一批連續被後端以 4xx(429 除外)拒收的次數(0 為正常)。兩者在舊版 Agent 沒回報時為 `null`。
- `channels.<記錄>`:`lastRecordId`、`logEpoch`、`fileSizeMb`、`maxSizeMb`、`oldestEventAt`、`coverageHours`、`wrapRisk`(Security Log 最舊事件覆蓋不足 24 小時為 `true`)。
- `events`:最近 24 小時的 Watchdog / Agent 事件(新的在前,每台最多 20 筆)。

```jsonc
{ "items": [ { "computer": "GSMC-DC1", "dcDomain": "gsmc.com.tw", "state": "ok", "updatedAt": "…", "ageSec": 12, "reportedAt": "…",
               "agentVersion": "0.1.0", "watchdogVersion": "0.1.0", "received": 123456,
               "agent": { "pid": 4120, "serviceState": "running", "startType": "auto", "statusOk": true, "lastCollectTickAt": "…", "lastSendOkAt": "…",
                          "lastError": "", "restarts24h": 0, "cpuPct": 0.4, "rssMb": 11.2, "pendingEvents": 0, "skippedEvents": 0, "sendRejectStreak": 0 },
               "channels": { "Security": { "lastRecordId": 98765432, "logEpoch": 0, "fileSizeMb": 1024, "maxSizeMb": 4096, "oldestEventAt": "…", "coverageHours": 200.9, "wrapRisk": false } },
               "events": [ { "type": "agent_restarted", "cause": "hung", "detail": "…", "at": "…", "receivedAt": "…" } ] } ],
  "summary": { "total": 1, "ok": 1, "stale": 0, "offline": 0, "unknown": 0, "wrapRisk": 0 },
  "staleSec": 90, "offlineSec": 180, "source": "clickhouse" }
```

**權限說明(刻意設計,需求方 2026-11-24 決定,不要改)**:`netops.ad.read` 也綁在 PA 的 AI 按鈕節點上,所以只有 PA 權限的人也看得到 DC 狀態。

### 6.4 AD 對帳與補漏(AD-3)

路徑與 PA 一致(§5.3);ARCHITECTURE D49、`AD-AGENT-PLAN.md` §5。FTP 只做對帳與補漏,查詢不讀 FTP。

| 方法 | 路徑 | 權限 | operationId | 說明 |
| --- | --- | --- | --- | --- |
| GET | `/api/netops/ad/reconciliations?from&to` | `netops.ftp.read` | `netops.ad-recon.list` | 期間內每天的對帳結果(**即時計算,不存檔**,新的在前) |
| POST | `/api/netops/ad/reconciliations` | `netops.ftp.write` | `netops.ad-recon.run` | 立即對帳一天 `{ day }`,回結果 |
| POST | `/api/netops/ad/backfills` | `netops.ftp.write` | `netops.ad-backfill.create` | 補漏 `{ day, scope? }`,回 202 + 工作(稽核 `body`) |
| GET | `/api/netops/ad/backfills/{id}` | `netops.ftp.read` | `netops.ad-backfill.get` | 補漏工作狀態(保留 7 天) |

- **對帳**:每個 (DC, 記錄) 比 FTP CSV 筆數(已匯入的 AD 資料,不另外讀 FTP)與 ClickHouse `ad_events` 筆數;**Security 只比 FTP 匯出的 23 種事件**(Agent 另收的事件不計,M1)。DC 名稱比對忽略大小寫與網域後段。項目 `status`:`ok`、`gap`(ClickHouse 少於 FTP)、`excess`(多出);`diff` = ftp − ch;`chAgent` / `chFtp` 為 ClickHouse 內 Agent 寫入 / FTP 補寫各幾筆。一天的 `status`:`ok`、`gap`、`excess`、`pending`(FTP 這天還沒匯入完)、`ftp-error`(匯入時有檔案讀取失敗)。只列 AD 事件與 FTP 保留期間內、昨天以前的日子(`window` 為可對帳範圍,沒有則 `null`);`POST` 的日子不在範圍內回 400。`backfills` 為本次程序啟動後從這一天建立的補漏工作 id(重新啟動後清空)。
- **自動補漏**:每日對帳發現 `gap` 時自動送補漏工作,每個日子每天最多送 1 次(`waitingAgent` 的列隔天再對);`NETOPS_RECON_AUTO_BACKFILL=0` 關閉。手動 `POST` 不受此限。
- **補漏**:`scope`(選填,最多 100 個 `{ computer, channel }`)只補其中幾個 (DC, 記錄)。先重新對帳,再把 `gap` 交給 `netops-ingest`:讀這一天的 CSV,**只補寫 `(computer, channel, log_epoch, record_id)` 不在 ClickHouse 的列**(`source = 'ftp'`,不刪除既有資料)。世代(`log_epoch`)依「CSV 分段錨定 + 水位保護」判定(`AD-AGENT-PLAN.md` §5):判斷不出世代的列不寫(`ambiguous`);RecordID 大於 ClickHouse 已寫入的 Agent 最大 RecordID(水位)的列,Agent 之後還會送,先不補(`waitingAgent`,隔天對帳再看)。
- 工作筆數:`read`(CSV 讀到屬於這一天與範圍的列)、`skipped`(已在 ClickHouse)、`inserted`(補寫)、`waitingAgent`、`ambiguous`(未寫入,需人工確認)、`invalid`(沒有 RecordID 或時間不正確);`state`:`queued`、`running`、`done`、`failed`;`files` 只回檔名。

```jsonc
// GET /ad/reconciliations?from=2026-11-20&to=2026-11-23
{ "items": [ { "day": "2026-11-23", "checkedAt": "…", "status": "gap", "ftpFiles": 4, "gaps": 1, "excess": 0,
               "items": [ { "computer": "GSMC-DC1", "channel": "Security", "ftp": 5000, "ch": 4990, "chAgent": 4990, "chFtp": 0, "diff": 10, "status": "gap" } ],
               "backfills": [] } ],
  "window": { "from": "2026-11-14", "to": "2026-11-24" } }

// POST /ad/backfills → 202;GET /ad/backfills/{id}
{ "id": "…", "day": "2026-11-23", "files": ["Security_GSMC-DC1.csv"], "scope": [ { "computer": "GSMC-DC1", "channel": "Security" } ], "state": "done",
  "createdBy": "S112009", "createdAt": "…", "startedAt": "…", "finishedAt": "…",
  "read": 5000, "skipped": 4990, "inserted": 10, "waitingAgent": 0, "ambiguous": 0, "invalid": 0, "error": null }
```

錯誤:ClickHouse 無法使用或未設定 503 `NETOPS_CLICKHOUSE_UNAVAILABLE`;FTP 這一天還沒匯入 409 `NETOPS_RECON_PENDING`;沒有缺口 409 `NETOPS_BACKFILL_NOTHING`;佇列已滿 409 `NETOPS_BACKFILL_BUSY`;工作不存在或已超過 7 天 404 `NETOPS_BACKFILL_NOT_FOUND`;Redis 讀寫失敗 424 `NETOPS_REDIS_UNAVAILABLE`;日子不在可對帳範圍 400 `VALIDATION_FAILED`。

### 6.5 DC Agent 上傳介面(`netops-ad-receiver`,AD-1、AO-2b)

**不是 `/api/netops/*`,也不是 Gateway 上游**(D24):`netops-ad-receiver` 只供 DC 上的 Agent 直連(明文 HTTP,`:51295`),不接內部 Token。對外開放方式見 `AD-AGENT-PLAN.md` §4.1。

| 方法 | 路徑 | 說明 |
| --- | --- | --- |
| POST | `/ad/v1/logs` | 批次事件(≤ 1,000 筆、≤ 4 MB);依水位去重後寫 Stream `netops:ad:log:events`。回 `{ accepted, duplicates, rejected, rejectedItems, requestId }` |
| POST | `/ad/v1/directory` | AD 目錄快照分段(≤ 500 筆、支援 `Content-Encoding: gzip`,壓縮前 ≤ 4 MB、解壓上限 8 MB;AO-2b);屬性白名單再過濾、保留 `lockoutTime` 三態、同一 `runId` + `segment` 冪等寫 Stream `netops:ad:dir`(TTL 2 天)。回 `{ ok, accepted, duplicate, runId, segment, segmentCount, objects, strippedFields, requestId }` |
| POST | `/ad/v1/heartbeat` | 每 15 秒心跳(≤ 64 KB,支援 AO-1 `directory` 狀態物件)。回 `{ ok, serverTime, channels, directoryResync?, requestId }`:`channels` 是接收端的各記錄水位;當網域有「立即同步」旗標且心跳帶 `directory.enabled: true` 時原子消耗並帶 `directoryResync: true` |
| GET | `/healthz` | 容器健康檢查(不需 Token、不碰 Redis);正式區啟用轉送時另附 `mirror: { sent, failed, dropped, queuedItems }` 數字統計(N11,不含 URL / Token / 內容) |

- 認證:標頭 `X-NetOps-Ad-Token`,每台 DC 一把;在讀 body / 解壓縮之前檢查。內容的 `computer` / `domain` 和 Token 對應的 DC 不一致回 403 `NETOPS_AD_IDENTITY_MISMATCH`。每台 DC 每分鐘最多 120 個請求,超過回 429 `NETOPS_AD_RATE_LIMITED`(`Retry-After: 60`),Agent 退避後重送同一批。
- **正式區轉送測試區(需求方 2026-12-10 決定,ARCHITECTURE D52)**:
  - 正式區(`GW_ENV=prod` 且 `NETOPS_AD_MIRROR_ENABLED=1`)在寫入正式區 Redis 成功後,於背景有限佇列非同步將已通過驗證與白名單過濾的 `/ad/v1/logs`(N12:僅轉送實際接受的非重複事件子集)、`/ad/v1/heartbeat`、`/ad/v1/directory`(重新 gzip)轉送一份到測試區(`NETOPS_AD_MIRROR_URL`),單次逾時 5 秒、最多重試 1 次;轉送失敗或逾時不影響正式區回應。自身主機防迴圈黑名單可由 `NETOPS_AD_MIRROR_SELF_HOSTS` 合併追加(N13 / S1,正式區一律保留預設 `10.10.130.122`,不會因設定環境變數而被覆蓋移除)。
  - **轉送標頭**:`X-NetOps-Ad-Mirror-Token`(轉送專用 Token,只接受 `*_FILE`)與 `X-NetOps-Ad-Mirror-Computer`(由正式區 Token 對應表核對後的 DC 主機名稱,不用 payload 自報值)。
  - **測試區接收驗證**:只有 `GW_ENV=test` 且設定 `NETOPS_AD_MIRROR_ACCEPT_TOKEN_FILE`(只存 `sha256:<64-hex>`)與 `NETOPS_AD_MIRROR_ALLOWED_COMPUTERS` 才接受轉送標頭。轉送 Token 錯誤回 `401 NETOPS_AD_TOKEN_INVALID`;未啟用轉送接收(含非測試區)、缺 `X-NetOps-Ad-Mirror-Computer`、DC 不在允許名單或不在測試區 `ad_agent_tokens` 對應表一律回 `403 NETOPS_AD_MIRROR_FORBIDDEN`。通過驗證後的 `computer` / `domain` 一律以測試區 Token 對應表為準;一般 `X-NetOps-Ad-Token` 行為不變;去重沿用既有 Redis 水位與 `runId+segment` 冪等機制。
  - **測試區心跳限制**:正式區不會把測試區的心跳回應(含 `directoryResync`)回傳給 Agent,因此**測試區的「立即同步」在轉送模式下無效**。
- **心跳讀 Redis 水位失敗回 `503 NETOPS_AD_UNAVAILABLE`**(需求方 2026-11-24 同意回報錯誤):不可回空的 `channels`,否則本機水位檔遺失的 Agent 會把 `{}` 當成「後端沒有紀錄」而從世代 0 重讀。Agent 收到 503 **不決定起點、不送事件,等下一次心跳**;接收端先讀水位再寫心跳,失敗時什麼都沒寫(Watchdog 事件不會重複)。`/ad/v1/logs` 與 `/ad/v1/directory` 寫 Redis 失敗同回 503,Agent 不移水位、退避後重送同一批。
- 其他錯誤:401 `NETOPS_AD_TOKEN_INVALID`、403 `NETOPS_AD_IDENTITY_MISMATCH` / `NETOPS_AD_MIRROR_FORBIDDEN`、400 `NETOPS_AD_BAD_REQUEST` / `NETOPS_AD_TOO_MANY_EVENTS` / `NETOPS_AD_TOO_MANY_OBJECTS`、404 `NETOPS_AD_NOT_FOUND`、413 `NETOPS_AD_PAYLOAD_TOO_LARGE`、415 `NETOPS_AD_UNSUPPORTED_MEDIA_TYPE`、500 `NETOPS_AD_INTERNAL`。格式 `{ code, message, requestId }`,不回堆疊。日誌只記筆數與 `runId`,不印出目錄物件內容、事件內容與 Token。

### 6.6 AD 圖表(AV-2、AV-4;`docs/AD-VIZ-PLAN.md` §3)

| 方法 | 路徑 | 權限 | 說明 |
| --- | --- | --- | --- |
| GET | `/api/netops/ad/insight?from&to&includeMachine` | `netops.ad.read` | 儀表板 C1–C11(`x-timeout-ms` 40000) |
| GET | `/api/netops/ad/heatmap?granularity&metric&date&weeks` | `netops.ad.read` | 熱力圖 |
| GET | `/api/netops/ad/slice?start&end&metric&account&ip&computer&rows` | `netops.ad-log.read`(稽核 `meta`,`x-timeout-ms` 40000) | 時段明細 |
| GET / DELETE | `/api/netops/ad/slices/{id}` | `netops.ad-log.read` | 時段明細工作;取消為冪等 204 |

只讀 ClickHouse(與 NAS `ad-archive`),**不受 `NETOPS_AD_SOURCE` 影響**。回應附 `names`;姓名、部門是個資,前端不放網址、不存瀏覽器。

**`/ad/insight`**:`from`、`to` 為 `YYYY-MM-DD`(含當天,最長 90 天);`includeMachine`(預設 false)才把電腦帳號列入 C3、C4、C8。回應:

- `from`、`to`、`includeMachine`、`bucketSeconds`(`trend`:≤ 31 天 3600,其他 86400)、`detailBucketSeconds`(`lifecycle` / `dcVolume`:≤ 2 天 3600,其他 86400)。
- `coverage { since, rawFrom, rawPartial }`:C3–C11 只含原始事件保留期限(正式區 90 天、測試區 14 天)內;`rawPartial` 時畫面標「自 rawFrom 起」。
- `kpi { total, issue, fail, lockout, priv, accountChanges, coverFrom, partial, prev, prevFrom, prevTo }`:C1;`partial` 時卡片只涵蓋 `coverFrom` 起,下鑽的 `from` 用 `coverFrom`。
- `trend`(C2)、`topFailAccounts`(C3)、`topLockouts`(C4,`workstations`、`max24h`、`repeated`)、`failReasons`(C5)、`topFailSources`(C6)、`spray` + `sprayTruncated`(C7)、`departments`(C8)、`privChanges` + `privChangesTruncated`(C9)、`lifecycle`(C10)、`dcVolume { computers, points, lastEventAt[{ computer, at }] }`(C11)。
- `noAccountAuthFails { total, sources, workstations[{ workstation, count, topReason, lastAt, dcs }], truncated }`:帳號空白的 4776,**不算登入失敗**(C1、C2、C5、熱力圖、AI 都不含)。
- C3 / C4 / C6 的帳號連動:`owner`(擁有者姓名、部門、電腦)、`sources[].relation` = `self` / `other` / `unlinked` / `unregistered` / `unknown`、`holder`。
- C1 的 DC Agent 狀態卡用 `GET /ad/agents`(§6.3)。
- 「登入失敗」在圖表為 4625 / 4771 / 4776(帳號不空白);AD 事件總覽(§6.1)的 `failAccounts` 定義不同,數字可能不一樣。

**`/ad/heatmap`**:`granularity` = `year | month | day | week`;`metric` = `fail`(預設)`| lockout | priv`;`weeks` 1–13(`week` 視圖,預設 4)。格子同 PA 熱力圖;`week` 為 168 格 `{ dow(0 = 星期一), hour, v, level, hours }`。`v = null` 沒有資料(和 0 不同)。`/pa/heatmap?metric=ad` 仍回 409,AD 改用本 API。

**`/ad/slice`**:最長 1 天;30 秒內回 200,否則 202 工作狀態(§1.1),輪詢 `GET /ad/slices/{id}`。200:`{ source: hot | cold | mixed, start, end, filters, summary, top, pairs, rows, rowsLimit, rowsTruncated, seconds, names }`。

- `summary { total, fail, noAccount, lockout, priv, accountChanges, issue }`:`noAccount` 以時段全部事件計算,不受 `metric` 篩選影響。
- `top`:`accounts`(附 `employeeId`、`name`、`deptCode`、`department`)、`sources`、`eventIds`(附 `name`)、`computers`、`reasons`,各 Top 10。
- `pairs`:帳號 × 來源 IP × 原因的配對統計(前 15 組),`{ account, employeeId, name, deptCode, department, ip, ipCategory: self | registered | unregistered | none, relation, holderName, … }`;AI 時段解讀用它,避免把各自獨立的排行拼成配對。
- `rows` 最多 200 筆,只回訊息第一行;完整訊息用 §6.2。
- 下鑽到前端 **`/ad/search`**(帶 `from`、`to`、`eventId`、`account`、`ip`、`excludeNoAccount`、`privileged`、`reason`),不是 `/ad/events` 頁。

錯誤:400 `VALIDATION_FAILED`;404 `NETOPS_COLD_ARCHIVE_NOT_FOUND`、`NETOPS_JOB_NOT_FOUND`;409 `NETOPS_COLD_ARCHIVE_DISABLED`;422 `NETOPS_HEATMAP_OUT_OF_RETENTION`;429 `NETOPS_INSIGHT_BUSY`、`NETOPS_COLD_QUERY_BUSY`(附 `Retry-After`);503 `NETOPS_CLICKHOUSE_UNAVAILABLE`。

### 6.7 AD 目錄同步狀態、網域物件與健康檢查(AO-2c / AO-3;`docs/AD-OBJECT-VPN-PLAN.md` §4.2、§5.1、§5.3、§7、§8)

| 方法 | 路徑 | 權限 | 稽核 | 說明 |
| --- | --- | --- | --- | --- |
| GET | `/api/netops/ad/directory-status` | `netops.ad-object.read` | `meta` | 各網域物件計數(使用者啟用 / 停用、群組、電腦、OU)、最近一次同步與最近一次完整快照、`deleteWarningPending`(是否待人工確認刪除防護警告)、近期同步紀錄與 DC Agent 心跳 `directory` 狀態;逾 1 小時未成功同步標 `stale: true`;尚無任何同步快照回 424 `NETOPS_AD_DIRECTORY_NOT_SYNCED` |
| POST | `/api/netops/ad/directory-resyncs` | `netops.ad-object.write` | `meta` | 設定 `netops:ad:dir:resync:{domain}` 一次性旗標(請求 body `{ domain? }`,單一網域時可省略;明確指定 `domain` 時必須是已同步或有 Agent 心跳回報的網域,否則回 400 `VALIDATION_FAILED`,N9),由該網域啟用目錄同步的 DC Agent 在下一次心跳帶回 `directoryResync: true` 後執行增量同步;回 `202 { ok, domain, queued, cooldownSec, requestedAt }`。同網域冷卻 5 分鐘(可由 `NETOPS_AD_DIR_RESYNC_COOLDOWN_SEC` 調整),冷卻中回 `429 NETOPS_AD_RESYNC_COOLDOWN` 並帶 `details.retryAfter`(秒) |
| POST | `/api/netops/ad/directory-runs/{runId}/deletion-confirmations` | `netops.ad-object.write` | `body` | 人工確認指定完整快照 warning 批次(`runId`)的 20% 刪除防護警告:單一交易內(`UPDLOCK, HOLDLOCK`)驗證該 `runId` 仍是該網域最新 `full` `warning` 批且尚未確認,才新增 `run_id = confirm-{runId}`、`computer = manual`、`kind = full`、`status = ok` 的新基準紀錄(`message` 只記操作者工號不記姓名);已被較新批次取代或重複確認皆回 409 `NETOPS_AD_NO_PENDING_WARNING` |
| GET | `/api/netops/ad/ou-tree` | `netops.ad-object.read` | `meta` | 依網域(`?domain`)與 `ou_path` 建構階層式 OU 樹,每個節點含直屬與含子樹之各類別物件數與 `hasGpLink` 標記 |
| GET | `/api/netops/ad/objects` | `netops.ad-object.read` | `meta` | 分頁查詢 AD 物件(`page`、`pageSize` ≤ 100),支援 `domain`、`objectClass`(`user`/`group`/`computer`/`organizationalUnit`)、`ouPath`、`q`(關鍵字;**不比對已遮罩的密碼疑慮說明欄**,防側通道猜測)、`flag`(`enabled`/`disabled`/`locked`/`pwd-never-expires`/`pwd-not-required`/`expired`/`stale`/`vpn-group`/`desc-pwd-suspect`)、`staleDays`(下限 30,預設 90)、`sort`。說明欄疑似含密碼(Q17)一律遮罩(`descriptionMasked: true`;2026-12-14 P2:Windows 內建群組〔Builtin 名單只在 `CN=Builtin`、Users 名單只在 `CN=Users`,name 與 sam 都等於預設名稱,且在 `NETOPS_AD_BUILTIN_GROUPS` 內〕的說明只放過微軟預設片語,例如「密碼編譯」「密碼複寫」「password replication」,其餘文字照常判斷,異動紀錄逐筆判斷),鎖定狀態依 `lockoutKnown` + `lockoutAt` 採三態顯示(Q16)。`displayName`、`department` 在 AD 空白(或姓名等於帳號)且帳號是工號時以 NaNa 姓名、主要部門補值,`personSource` 標示來源(`nana` / `ad` / `null`;NaNa 讀不到時維持 AD 原值,2026-12-14) |
| GET | `/api/netops/ad/objects/export` | `netops.ad-object.read` | `meta` | 依同上篩選條件匯出 UTF-8 BOM CSV(防公式注入、Q17 說明欄遮罩不輸出明文),上限 10,000 筆,超過回 422 `NETOPS_AD_EXPORT_TOO_LARGE` |
| GET | `/api/netops/ad/objects/{guid}` | `netops.ad-object.read` | `meta` | 單一物件完整白名單屬性(說明欄 Q17 遮罩)、隸屬群組 `memberOf`(含遞迴展開巢狀來源)、群組成員 `members`、VPN 群組設定與對應 PA 規則(群組物件)、近期異動紀錄 `recentChanges`;物件本身、`memberOf`、`members` 帶 `personSource`(NaNa 補值規則同清單);找不到回 404 `NETOPS_AD_OBJECT_NOT_FOUND` |
| GET | `/api/netops/ad/objects/{guid}/changes` | `netops.ad-object.read` | `meta` | 單一物件屬性異動與群組成員加入 / 移出歷史(`?limit` ≤ 500,依時間新到舊),異動 diff 中疑似含密碼的 `description` 亦一律遮罩 |
| GET | `/api/netops/ad/health-checks` | `netops.ad-object.read` | `meta` | 9 項 AD 盤點報表 + AO-7 SmartIT 交叉檢查(S2 / S3)(`?domain`、`?staleDays` ≥ 30,預設 90):停用帳號仍在群組、久未登入使用者 / 電腦(> `staleDays`)、密碼永不過期、不需密碼、空群組、特權群組成員(含巢狀深度)、近 30 天群組異動、說明欄疑似含密碼(Q17 不回傳明文);另附 S2 `adComputersNotInSmartIt` / `adServersNotInSmartIt`(排除 DC;刻意沿用呼叫端 `staleDays` 作為活躍門檻 ≤ `staleDays`,使 `staleComputers` 與 S2 互補不重疊不漏網)與 S3 `smartItDisabledUsers`,SmartIT 無法連線時僅標示 `smartItAvailable: false` 不影響其餘項目 |
| GET | `/api/netops/ad/vpn-groups` | `netops.ad-object.read` | `meta` | 列出 VPN 群組清單(`?domain`),結合 PA 安全規則快照(`sourceUsers`;支援 `網域\名稱`、`名稱@網域`、純名稱與完整 DN `cn=…,ou=…,dc=…`,DN 先比 `ad_object.dn`〔不分大小寫、去逗號旁空白〕,對不到再以 (網域, CN) 比對,2026-12-14 P1)解析種類(`base` / `access`)、可連目標系統、說明欄與規則一致性、有效成員數與網管備註 |
| PUT | `/api/netops/ad/vpn-groups/{guid}` | `netops.ad-object.write` | `meta` | 修正 VPN 群組種類(`kind: base \| access`)、`isManualKind` 與網管備註(`note` ≤ 1000 字);已存在紀錄時支援 `version` 樂觀鎖,衝突回 409 `NETOPS_AD_VPN_GROUP_VERSION_CONFLICT` |

- **RBAC 與權限隔離**(敏感變更,只授予 `netops-admin`,`netops-viewer` 完全不給):選單節點 `netops.ad-object-page.read`(掛在 `netops.group.ad`,涵蓋 `netops.ad-object.read`),按鈕節點 `netops.ad-object.resync` 與 `netops.ad-vpn-group.write`(皆涵蓋 `netops.ad-object.write`)。
- **可選環境變數**(全部有安全預設值):`NETOPS_AD_LOCKOUT_DURATION_MIN`(30)、`NETOPS_AD_STALE_DAYS`(90)、`NETOPS_AD_VPN_OU`(`VPN Group`)、`NETOPS_AD_RESIGNED_OUS`(`離職員工,離職`,精確比對 OU 名稱)、`NETOPS_AD_PRIVILEGED_GROUPS`、`NETOPS_AD_HIGH_PRIV_VPN_GROUPS`(`VPN-*-ALL,VPN-*-mgmt,VPN-*-RDP,VPN-*-Special`)、`NETOPS_AD_NETBIOS_MAP`(`gsmctw=gsmc.com.tw,wholesun=wholesun.com.tw`)、`NETOPS_AD_VPN_BASE_DESTINATIONS`(GSMC DC / SmartIT 目的清單)、`NETOPS_AD_VPN_BASE_GROUPS`(`VPNuse,VPNuse-Ameri,vpnuse-wholesun`)、`NETOPS_AD_BUILTIN_GROUPS`(Windows 內建 / 預設群組名稱,逗號分隔;未設定用程式內建清單 `DEFAULT_WINDOWS_BUILTIN_GROUPS`,只能從程式內建清單縮小,說明只放過微軟預設片語,2026-12-14)。
- **背景寫入失敗保護(N6 / N7 / S3)**:若單一 `runId` 連續套用失敗超過重試上限(預設 10 次,記憶體計數,程序重啟歸零)或超過分段逾時門檻(預設 30 分鐘,依最早收到時間計算,重啟不重置),`AdDirectoryWriter` 會將 `ad_sync_run.status` 記為 `failed`(僅記安全錯誤碼 / SQL 編號,不含 `err.message`)並 `XACK` 避免永久卡住 pending;若該批為 `incremental`,`message` 會明註「增量異動將由下次每日完整快照補齊」,網管亦可直接執行一次「立即同步」或依 `deploy/RUNBOOK-ad.md` §10.5 處理。
- **錯誤代碼**:400 `VALIDATION_FAILED`、403 `NETOPS_AD_ACTOR_UNKNOWN`、404 `NETOPS_AD_OBJECT_NOT_FOUND`、409 `NETOPS_AD_NO_PENDING_WARNING` / `NETOPS_AD_VPN_GROUP_VERSION_CONFLICT`、422 `NETOPS_AD_EXPORT_TOO_LARGE`、424 `NETOPS_AD_DIRECTORY_NOT_SYNCED` / `NETOPS_DB_UNAVAILABLE` / `NETOPS_REDIS_UNAVAILABLE`、429 `NETOPS_AD_RESYNC_COOLDOWN`(`details.retryAfter`)。

---

## 7. 知識庫 — 批次 `feature/netops-b2-kb`

AI 相關(語意搜尋、向量同步、外部 IP 自動學習)見 §10.2(A1)。內容輸出前端時一律經 DOMPurify(AGENT.md §7.4)。

| 方法 | 路徑 | 權限 | 舊版 |
| --- | --- | --- | --- |
| GET | `/api/netops/kb/notes?q&page&pageSize` | `netops.kb.read` | `GET /kb?q`(不含 `semantic`) |
| GET | `/api/netops/kb/notes/{id}` | `netops.kb.read` | `GET /kb/:id` |
| GET | `/api/netops/kb/notes/{id}/markdown` | `netops.kb.read` | `GET /kb/:id/md` |
| GET | `/api/netops/kb/compilation` | `netops.kb.read` | `GET /kb/all/md` |
| POST | `/api/netops/kb/notes` | `netops.kb.write` | `POST /kb` |
| PUT | `/api/netops/kb/notes/{id}` | `netops.kb.write` | `PUT /kb/:id` |
| DELETE | `/api/netops/kb/notes/{id}` | `netops.kb.write` | `DELETE /kb/:id` |

- `q`:關鍵字以空白分隔,全部符合(標題、內容、IP、標籤、記錄人)。依更新時間新的在前。
- 清單每筆含完整 `content`(與舊版相同,畫面直接顯示選取的筆記);單則最長 20,000 字,`pageSize` 預設 50。
- 舊版回應的 `admin` 拿掉:能否編輯由前端依權限 `netops.kb.write`(畫面節點 `netops.kb-page.write`)判斷。
- 記錄人改用 Gateway 身分的「工號 姓名」(AGENT.md §7.1)。
- `id` 格式 `^[\w-]{6,64}$`,不符合回 400。

```jsonc
// GET /kb/notes
{
  "items": [ { "id": "202611021030-a1b2c3", "title": "10.10.130.66 FTP 伺服器", "ips": ["10.10.130.66"], "tags": ["FTP"],
               "author": "S112009 佳緯", "created": "2026-11-02T10:30:00+08:00", "updated": "2026-11-02T10:30:00+08:00",
               "updatedBy": "S112009 佳緯", "source": "", "content": "# Markdown…" } ],
  "total": 1, "page": 1, "pageSize": 50,
  "compilation": { "count": 120, "updated": "2026-11-02T10:30:00+08:00", "chars": 18000 }    // 匯整檔資訊
}

// POST /kb/notes、PUT /kb/notes/{id} 請求(content 必填,上限 20,000 字;ips 最多 30 個、tags 最多 10 個;
// ips、tags 可以是陣列或逗號 / 頓號分隔的文字,同舊版;ips 只保留 IP / 網段格式;title、ips、tags 不可含換行(400);
// 總數上限 5,000 則(409 NETOPS_KB_LIMIT);PUT 省略 source 時保留原值)
{ "title": "…", "ips": ["10.10.130.0/24"], "tags": ["FTP"], "content": "…", "source": "" }
// 回應:筆記本身(POST 回 201)
```

- `DELETE /kb/notes/{id}`:回 204;已不存在也回 204(冪等)。
- `GET /kb/notes/{id}/markdown`、`GET /kb/compilation`:`text/markdown; charset=utf-8` 下載;檔名分別為筆記標題、`網通知識庫匯整.md`。

---

## 8. 錯誤代碼

| HTTP | 代碼 | 說明 |
| --- | --- | --- |
| 400 | `VALIDATION_FAILED` | 參數驗證失敗(附 `details`) |
| 401 | `NETOPS_INTERNAL_TOKEN_INVALID` | 沒有或無效的內部 Token(只會在直連服務時發生) |
| 403 | `NETOPS_FTP_PATH_FORBIDDEN` | FTP 路徑超出可瀏覽的根目錄 |
| 403 | `NETOPS_JOB_OWNER_UNKNOWN` | 身分沒有工號也沒有 sub,不能建立工作(正常經 Gateway 不會發生) |
| 404 | `NETOPS_NOT_FOUND` | 找不到此 API |
| 400 | `NETOPS_IP_NAME_IMPORT_INVALID` | IP 對照表匯入檔格式不符(欄名列、空檔、Excel 損壞;§11) |
| 409 | `NETOPS_SEGMENTS_VERSION_CONFLICT` | 網段設定版本不符(§12) |
| 403 | `NETOPS_SEGMENTS_AUTHOR_UNKNOWN` | 身分沒有工號與姓名,不能修改網段設定(§12) |
| 403 | `NETOPS_IP_NAME_AUTHOR_UNKNOWN` | 身分沒有工號與姓名,不能修改 IP 對照表 |
| 404 | `NETOPS_IP_NAME_NOT_FOUND` / `NETOPS_IP_NAME_IMPORT_NOT_FOUND` | 找不到這筆對照 / 匯入預覽不存在或逾期 |
| 409 | `NETOPS_IP_NAME_DUPLICATE` / `NETOPS_IP_NAME_LIMIT` / `NETOPS_IP_NAME_IMPORT_STALE` | IP 重複 / 超過 20,000 筆 / 預覽後對照表被改過 |
| 404 | `NETOPS_AD_NO_DATA` | AI 解析的帳號在期間內沒有登入失敗或鎖定(§10.5) |
| 503 / 429 | `NETOPS_SMARTIT_DISABLED` / `NETOPS_SMARTIT_TOO_SOON` | SmartIT 比對未設定 / 剛比對完(§11) |
| 404 / 409 | `NETOPS_SMARTIT_PENDING_NOT_FOUND` / `NETOPS_SMARTIT_STALE` | 沒有待確認結果 / 比對後對照表被改過(§11) |
| 424 / 404 / 429 / 403 | `NETOPS_SMARTIT_UNAVAILABLE` / `NETOPS_ENDPOINT_NOT_FOUND` / `NETOPS_ENDPOINT_TOO_SOON` / `NETOPS_ENDPOINT_AUTHOR_UNKNOWN` | SmartIT 連不上 / 找不到這台電腦 / 剛重新讀取過 / 無法識別標記人(§17) |
| 404 / 424 / 429 / 409 / 403 | `NETOPS_KB_NOT_FOUND` / `NETOPS_KB_CATALOG_UNAVAILABLE` / `NETOPS_KB_CATALOG_COOLDOWN` / `NETOPS_KB_STATUS_VERSION_CONFLICT` / `NETOPS_KB_CATALOG_AUTHOR_UNKNOWN` | Windows 更新 KB 目錄:找不到 KB / MSRC 目錄無法取得 / 手動重抓 10 分鐘冷卻中(`details.retryAfter`) / 狀態樂觀鎖版本衝突 / 無法識別操作者工號(§17.5) |
| 404 | `NETOPS_JOB_NOT_FOUND` | 工作不存在、不是本人的、已逾期或服務重新啟動後失效 |
| 404 | `NETOPS_PA_NO_DATA` | 期間內沒有已分析的 PA log 檔 |
| 404 | `NETOPS_KB_NOTE_NOT_FOUND` | 找不到筆記 |
| 403 | `NETOPS_KB_AUTHOR_UNKNOWN` | 身分沒有工號與姓名,不能編輯筆記(正常經 Gateway 不會發生) |
| 409 | `NETOPS_JOB_LIMIT_EXCEEDED` | 進行中的工作超過上限(每人或全系統) |
| 409 | `NETOPS_JOB_NOT_DONE` | 工作尚未完成(或失敗、已取消),沒有結果可分頁或匯出 |
| 409 | `NETOPS_AD_SYNC_BUSY` | AD 正在同步 |
| 503 | `NETOPS_AD_UNAVAILABLE` | `netops-ad-receiver` 暫時無法接收(讀寫 Redis 失敗;只在 DC Agent 直連時發生,§6.5) |
| 400 | `NETOPS_AD_TOO_MANY_OBJECTS` | `netops-ad-receiver` 單段目錄物件超過上限 500 筆(§6.5) |
| 424 | `NETOPS_AD_DIRECTORY_NOT_SYNCED` | 尚無任何 AD 目錄同步快照(§6.7) |
| 429 | `NETOPS_AD_RESYNC_COOLDOWN` | AD 目錄立即同步仍在 5 分鐘冷卻中,附 `details.retryAfter`(秒;§6.7) |
| 409 | `NETOPS_AD_NO_PENDING_WARNING` | 指定的 AD 完整快照 `runId` 不是該網域最新待確認的刪除防護 warning 批,或已重複確認(§6.7;依 Gateway `BACKEND-GUIDE.md` §5.3 命名) |
| 404 | `NETOPS_AD_OBJECT_NOT_FOUND` | 找不到指定的 AD 物件、群組或同步批次(§6.7、§18) |
| 403 | `NETOPS_AD_ACTOR_UNKNOWN` | 無法自 `X-Internal-Token` 識別操作者工號(§6.7) |
| 422 | `NETOPS_AD_EXPORT_TOO_LARGE` | AD 網域物件 CSV 匯出超過 10,000 筆上限(§6.7) |
| 409 | `NETOPS_AD_VPN_GROUP_VERSION_CONFLICT` | AD VPN 群組設定版本衝突(樂觀鎖;§6.7) |
| 401 / 403 / 429 | `NETOPS_AD_TOKEN_INVALID` / `NETOPS_AD_IDENTITY_MISMATCH` / `NETOPS_AD_RATE_LIMITED` | DC Token 無效 / computer 與 Token 不一致 / 請求過於頻繁(§6.5) |
| 409 | `NETOPS_IMPORT_QUEUE_FULL` | 分析佇列已滿 |
| 409 | `NETOPS_KB_LIMIT` | 知識庫筆記已達上限 |
| 409 | `NETOPS_AI_DISABLED` | 沒有設定 AI 服務(`LLM_URL`);設定狀態不是故障,不用 5xx(§10) |
| 409 | `NETOPS_VECTOR_SYNC_DISABLED` | 沒有啟用向量庫同步(`VECTOR_SYNC=0`,只做語意搜尋;§10.2) |
| 409 | `NETOPS_VECTOR_SYNC_BUSY` | 向量庫正在同步 |
| 409 | `NETOPS_IPLEARN_BUSY` | 外部 IP 自動學習正在執行 |
| 429 | `NETOPS_STREAM_BUSY` | 串流連線數已達上限:串流驗證(§3.1,每人 2 條、全系統 20 條)與即時監控(§3.2,每人 3 條、全系統 20 條)、AI 回答(§10.1,每人 2 個、全系統 6 個);不用 5xx,避免累積 BFF 斷路器失敗 |
| 422 | `NETOPS_EXPORT_TOO_LARGE` | 匯出筆數超過上限 |
| 502 | `NETOPS_FTP_UNAVAILABLE` | FTP 連線或讀取失敗。訊息為「動作 + FTP 路徑:原因」,原因只有分類(連線逾時、拒絕連線、找不到主機、連線中斷、TLS 憑證驗證失敗、帳號或密碼錯誤(FTP 530)、檔案或目錄不存在,或沒有權限(FTP 550)…),不含 FTP 主機、port 與原始錯誤;原始錯誤只寫服務日誌。匯入狀態的 `lastSyncError`、檔案的 `error`、工作的 `error.message` 同樣規則 |
| 503 | `NETOPS_FTP_NOT_CONFIGURED` | 未設定 FTP(只會在 dev) |
| 404 | `NETOPS_PA_OUT_OF_RETENTION` | 期間整個超過 ClickHouse 保留期限(訊息含目前有資料的範圍;§4.1–§4.3) |
| 409 | `NETOPS_RECON_PENDING` | 這一天的 FTP 檔還沒同步分析完,不能補漏(§5.3) |
| 409 | `NETOPS_BACKFILL_NOTHING` | 這一天沒有需要補漏的小時(§5.3) |
| 409 | `NETOPS_BACKFILL_BUSY` | 補漏佇列已滿(§5.3) |
| 404 | `NETOPS_BACKFILL_NOT_FOUND` | 補漏工作不存在或已超過 7 天(§5.3) |
| 503 | `NETOPS_CLICKHOUSE_UNAVAILABLE` | ClickHouse 連不上、查詢失敗或未設定(C3,§4.1–§4.3;不再改用 FTP);熱力圖與時段明細(§4.4)、分析儀表板(§4.5)同樣回這個代碼。只影響用到 ClickHouse 的 API。原始錯誤只寫服務日誌 |
| 409 | `NETOPS_HEATMAP_METRIC_UNAVAILABLE` | 熱力圖指標尚未開放(`ad`,AD 階段 V-d;§4.4) |
| 422 | `NETOPS_HEATMAP_OUT_OF_RETENTION` | 熱力圖日視圖超過 5 分鐘彙總保留(1 年);`details.earliest`(§4.4) |
| 409 | `NETOPS_COLD_ARCHIVE_DISABLED` | 時段明細早於原始表保留、要讀冷歸檔,冷歸檔關閉(`NETOPS_ARCHIVE_ENABLED=0`);`details.hotFrom`(§4.4)。設定狀態,不用 5xx |
| 404 | `NETOPS_COLD_ARCHIVE_NOT_FOUND` | 時段明細期間有一天沒有歸檔成功(尚未歸檔、失敗、超過保留期限、檔案讀不到);`details.missing`(§4.4,C4) |
| 429 | `NETOPS_INSIGHT_BUSY` | 分析儀表板同時計算的查詢已滿(全系統 2 個);帶 `Retry-After`(§4.5,V-b1) |
| 429 | `NETOPS_COLD_QUERY_BUSY` | 已有冷資料查詢在執行(全系統 1 個)或歸檔匯出中;帶 `Retry-After`(§4.4,C4 起) |
| 403 | `NETOPS_PA_CONTROL_DISABLED` | 正式區不能切換收集器的輪詢與接收(§3.2 `collector-control`,只有測試區可用) |
| 429 | `NETOPS_PA_QUERY_BUSY` | PA 精準查詢:已有查詢在執行(全系統 1 個)、間隔 / 冷卻中或管理平面 CPU 過高;帶 `Retry-After`(§3.3) |
| 409 | `NETOPS_PA_QUERY_DISABLED` | PA 精準查詢未啟用(`netops-pa` 沒開查詢執行者或停止回報;§3.3) |
| 404 | `NETOPS_PA_QUERY_NOT_FOUND` | PA 精準查詢工作不存在、不是本人的或超過 10 分鐘(§3.3) |
| 404 / 409 / 429 / 503 | `NETOPS_PA_POLICY_*` | PA 安全規則(§13.3):`NOT_FOUND`、`UNAVAILABLE`(無快照)、`VERSION_NOT_FOUND`、`DISABLED`、`REFRESH_COOLDOWN` |
| 400 / 404 / 409 / 424 / 429 | `NETOPS_PA_SIGNATURE_*` | PA 威脅特徵碼(§14.6):`QUERY_INVALID`、`VERSION_NOT_FOUND`、`LOOKUP_NOT_FOUND`、`DISABLED`、`COOLDOWN`、`UNAVAILABLE`、`CH_UNAVAILABLE` |
| 400 / 403 / 404 / 409 / 413 | `NETOPS_INCIDENT_*` | 事件處理紀錄(§15):`SOURCE_UNKNOWN`(400)、`AUTHOR_UNKNOWN`(403)、`NOT_FOUND`(404)、`VERSION_CONFLICT`(409)、`INVALID_TRANSITION`(409)、`TOO_LARGE`(413) |
| 424 | `NETOPS_DB_UNAVAILABLE` | NetOps SQL Server(`netops` schema)連不上、逾時或未設定(§15);不用 5xx,避免觸發 BFF 斷路器,PA / AD 其他頁面不受影響 |
| 424 | `NETOPS_REDIS_UNAVAILABLE` | 即時監控讀不到 `netops-redis`(§3.2;`snapshot` 例外,回 200 `state: unavailable`)。不用 5xx:避免累積 BFF 斷路器失敗。原始錯誤只寫服務日誌 |
| 424 | `NETOPS_PA_LIVE_DISABLED` | 未設定 `REDIS_URL`(只會在 dev) |
| 403 | `NETOPS_STREAM_OWNER_UNKNOWN` | 身分沒有工號也沒有 sub,不能建立即時串流(正常經 Gateway 不會發生) |
| 503 | `NETOPS_FTP_BUSY` | FTP 連線名額都在使用中(匯入或查詢進行中,測試區只有 1 條),等候 25 秒仍拿不到;請稍後再試 |
| 503 | `NETOPS_NOT_READY` | 資料目錄無法讀寫(`/readyz`) |
| 500 | `NETOPS_DATA_CORRUPT` | 本系統的資料檔損壞或無法讀取(不當成沒有資料;請通知系統負責人) |
| 503 | `NETOPS_JOB_ABORTED` | 服務正在關閉,不接受新工作 |
| 500 | `INTERNAL_ERROR` | 非預期錯誤 |

AI 串流(§10.1)開始後的錯誤以 `error` 事件回傳 `{ code, message }`:上表的代碼(例如 FTP 掃描失敗的 `NETOPS_FTP_UNAVAILABLE`),或 `NETOPS_AI_UNAVAILABLE`(連不到 AI 主機或回應錯誤)、`NETOPS_AI_TIMEOUT`(超過 `LLM_TIMEOUT_MS`)、`NETOPS_AI_FAILED`(非預期錯誤)、`NETOPS_STREAM_CLOSED`(服務重新啟動、超過 15 分鐘);訊息不含 AI 主機位址與上游原文。

工作失敗時,`error.code` 可能是上表的代碼,或 `NETOPS_JOB_TIMEOUT`(超過執行時間上限)、`NETOPS_JOB_ABORTED`(服務關閉時中止)、`NETOPS_JOB_FAILED`(非預期錯誤)。

---

## 9. 舊版 API 對照與移除清單

舊版共 **41** 支(`server/index.js`、`server/routes/*.js`,2026-11-03 盤點;IMPL-PLAN 原估 39)。搬移 27 支(含 `/health`),移除 14 支(`GET /kb?semantic=1` 是參數,不另計)。2026-11-04 取消 AI 中控台(D23)後,AI 的 8 支於 A1 搬移(§10),`GET /ai/context`(開發用)仍移除:合計搬移 35 支、移除 6 支。

### 9.1 搬移

| 舊版(`/NetOps/api`) | 新版(`/api/netops`) |
| --- | --- |
| `GET /health` | 服務 `GET /healthz`、`GET /readyz`(不經 BFF) |
| `GET /palog/days` | `GET /pa/days` |
| `GET /palog/summary` | `GET /pa/overview` |
| `GET /palog/options` | `GET /pa/options` |
| `POST /palog/search` | `POST /pa/log-searches` + `GET /pa/log-searches/{id}`、`/rows`、`/export`、`DELETE`(D6) |
| `GET /pa-events` | `GET /pa-events/types` |
| `GET /pa-events/summary` | `GET /pa-events/overview` |
| `GET /ftp/browse` | `GET /ftp/pa/files` |
| `GET /ftp/status` | `GET /ftp/pa/status` |
| `POST /ftp/sync` | `POST /ftp/pa/syncs`(202,背景執行) |
| `POST /ftp/analyze` | `POST /ftp/pa/analyses` |
| `POST /ftp/cancel` | `DELETE /ftp/pa/analyses` |
| `POST /ftp/forget` | `POST /ftp/pa/result-deletions` |
| `GET /ad/days` | `GET /ad/days`;同步狀態另見 `GET /ftp/ad/status` |
| `GET /ad/browse` | `POST /ftp/ad/listings` + `GET /ftp/ad/listings/{id}`(D6) |
| `POST /ad/sync` | `POST /ftp/ad/syncs`(202,背景執行) |
| `POST /ad/import` | `POST /ftp/ad/imports`(202,背景執行) |
| `POST /ad/forget` | `POST /ftp/ad/result-deletions` |
| `GET /ad/summary` | `GET /ad/overview` |
| `GET /ad/events` | `GET /ad/events`(分頁)、`GET /ad/events/export` |
| `GET /kb` | `GET /kb/notes`(不含語意搜尋) |
| `GET /kb/:id` | `GET /kb/notes/{id}` |
| `GET /kb/:id/md` | `GET /kb/notes/{id}/markdown` |
| `GET /kb/all/md` | `GET /kb/compilation` |
| `POST /kb`、`PUT /kb/:id`、`DELETE /kb/:id` | `POST /kb/notes`、`PUT /kb/notes/{id}`、`DELETE /kb/notes/{id}` |
| `GET /ai/status` | `GET /ai/status`(A1;不回 AI 主機位址) |
| `POST /ai/analyze` | `POST /ai/analyses`(SSE) |
| `POST /ai/ask` | `POST /ai/questions`(SSE) |
| `GET /kb?semantic=1` | `GET /kb/semantic-search` |
| `POST /kb/vector-sync` | `POST /kb/vector-syncs`(202,背景執行);狀態 `GET /kb/vector-status` |
| `GET /kb/learn-ips`、`POST /kb/learn-ips` | `GET /kb/ip-learning`、`POST /kb/ip-learnings`(202) |

### 9.2 移除

| 舊版 | 原因 |
| --- | --- |
| `POST /auth/login`、`GET /auth/sync`、`GET /auth/me` | 登入由 Gateway 處理(AGENT.md §7.1);身分改用 web-kit |
| `POST /jump/:system` | Veeam 改一般連結(D11),不寫 `PortalSolar.SyncLoginInfo` |
| `GET /theme.css` | 新版前端主題由 `src/ui/` 提供(D5) |
| `GET /ai/context` | 開發用(看送給 AI 的資料),不搬移;其他 AI API 於 A1 搬移,見 §9.1(D17 已由 D23 取代) |
| `POST /ai/note`、`POST /ai/translate` | 整理筆記(請 AI 記錄)與翻譯:需求方 2026-11-09 依 `docs/archive/AI-FEATURE-INVENTORY.md` 決定不搬(ARCHITECTURE D25);管理者在知識庫頁自己寫筆記 |

舊版的 `.env` 名單(`VIEW_USERS`、`VIEW_DEPTS`、`KB_ADMINS`)與 `JWT_*` 不再使用,權限改由 Gateway RBAC(D15)。

---

## 10. AI — 批次 `feature/a1-ai-api`(IMPL-PLAN A1)

由舊版 `server/routes/ai.js` 搬移,直接呼叫 AI 主機(ARCHITECTURE D23;`LLM_URL`、`LLM_MODEL`、`EMBED_URL`、`QDRANT_URL` 只從設定讀)。送給模型的內容與舊版相同,**只送統計與彙整,不送原始 log 檔**(AGENT.md §7.4;問答的彙整含最多 15 筆範例紀錄、AD 事件訊息前 400 字,同舊版,為 §7.4 的例外,ARCHITECTURE D25)。哪些功能保留見 [AI-FEATURE-INVENTORY.md](archive/AI-FEATURE-INVENTORY.md)。沒有設定 `LLM_URL` 時回 409 `NETOPS_AI_DISABLED`。

### 10.1 分析、問答(SSE)

| 方法 | 路徑 | 權限 | 說明 |
| --- | --- | --- | --- |
| GET | `/api/netops/ai/status` | `netops.ai.use` | `{ enabled, ok, model, message }`;不回主機位址 |
| POST | `/api/netops/ai/analyses` | `netops.ai.use` | 期間分析;`{ from, to?, think?, question? }`(`YYYY-MM-DD`,最長 92 天;ClickHouse 來源超過 30 天的部分改用彙總,見下方「資料來源」) |
| POST | `/api/netops/ai/questions` | `netops.ai.use` | 問答;`{ from, to, question, history?, think?, source? }`(ISO 8601,最長 31 天;`source: 'ad'` 只看 AD) |

- **全部回 SSE**(`text/event-stream`):掃描 FTP 與模型回答可能超過路由逾時(AGENT.md §7.3),寫法依 S0(本文件 §3.1、`docs/archive/test-reports/2026-11-05-s0-sse.md` §3.6):`x-timeout-ms: 60000`、立即送 `open`、每 15 秒 `heartbeat`、`X-Accel-Buffering: no`。POST,前端以 `fetch` 讀串流(`EventSource` 只能 GET);一次性回答,不重連。
- **資料來源(AC2,ARCHITECTURE D44;批次 `feature/ac2-ai-clickhouse`)**:依 `NETOPS_AI_SOURCE` 切換,未設定時 **測試區 `clickhouse`、正式區與本機 `ftp`**(需求方 2026-11-13 AQ4「Keep old path」:正式區 C6 之前沿用 FTP 摘要;FTP 只留 10 天後,正式區問答掃不到 10 天前的原始 log,已知限制)。兩種來源送給模型的文字格式相同。
  - `clickhouse`:
    - **分析**:最近 30 天(`min(NETOPS_CH_SUMMARY_DAYS, ClickHouse TRAFFIC 保留天數)`;測試區 3 天)用 ClickHouse 原始 TRAFFIC 建的每小時摘要(排行同 FTP 摘要);**更早的部分改用彙總**:每天彙總 `pa_heat_1d`(連線數、阻擋、位元組、威脅嚴重度)與每小時彙總(動作、App、區域 13 個月;來源 IP 90 天),併入排行並另附每天一列,提示詞註明「資料較粗」。`meta.grain` 標示粒度,畫面註明「超過 30 天的資料較粗」。威脅類最近 30 天用每小時摘要,30–90 天列原始威脅表前 30 種組合;解密 / GlobalProtect / User-ID 仍讀本機 FTP 摘要(AC1 每天同步)。
    - **問答**:有 IP / Port 時查原始 TRAFFIC(保留 30 天)依連線組合與小時累計(最多 20,000 列,超過標示 `partial`),加**最多 15 筆範例紀錄**(每種組合一筆,最新的在前);威脅類(保留 90 天)依組合累計。超過保留期限的部分不查,`evidence.skipped` 與提示詞明確標示「不代表沒有連線」。**不掃 FTP、不排隊**(拿掉 FTP 原始 log 掃描、連線組合統計與 FTP 掃描排隊)。沒有 IP / Port 時用期間的整體統計(同分析)。
    - **ClickHouse 未設定或連不上**:串流開始前回 503 `NETOPS_CLICKHOUSE_UNAVAILABLE`,開始後以 `error` 事件回傳;**不改用 FTP**(同 D43)。分析整段超過保留期限回 404 `NETOPS_PA_OUT_OF_RETENTION`;ClickHouse 沒有任何資料回 404 `NETOPS_PA_NO_DATA`。AD 問題(含 PA 部分)ClickHouse 失敗時只略過防火牆資料,仍依 AD 事件回答。
  - `ftp`:舊路徑(下面 FTP 掃描、排隊、`files` 等說明),程式保留到 C6。
- 參數錯誤、沒有資料(404 `NETOPS_PA_NO_DATA`)、AI 未設定在串流開始前回 4xx;開始後的錯誤以 `error` 事件回傳(§8)。
- 同時進行的 AI 回答(分析與問答共用名額)每人 2 個、全系統 6 個(`AI_MAX_STREAMS`、`AI_MAX_STREAMS_PER_USER`,程式預設值,compose 未列出),超過回 429 `NETOPS_STREAM_BUSY`;單一回答最長 15 分鐘;使用者關頁時中斷掃描與模型呼叫。`ftp` 來源的問答需要從 FTP 掃原始 log 時,全系統同時只掃 1 個(FTP 連線與匯入、明細查詢共用),其餘排隊並送 `scan` 事件 `{ waiting: true }`;掃描並行數為 `FTP_MAX_CONNECTIONS`(舊版另開一條)。
- `history`:最多 100 則、每則 20,000 字;只送最近 6 則、每則前 4,000 字(同舊版)。問答的問題沒有 IP / Port 時沿用前面的條件(追問);同樣的條件 10 分鐘內不重複掃描(所有人共用,同舊版;資料不完整的結果不快取)。
- **`netops.ai.use` 的資料範圍是 PA + AD + 知識庫**:問答依問題帶入 PA log 彙整、AD 事件與筆記標題,分析帶入 PA 摘要;所以 `gateway-rbac.yaml` 的三個 AI 按鈕都一併綁定 `netops.pa.read`、`netops.ad.read`、`netops.kb.read`。
- 稽核:分析、問答、立即同步、外部 IP 學習都設 `x-audit-level: meta`。
- 翻譯(舊版 `POST /ai/translate`)與整理筆記(舊版 `POST /ai/note`)依 2026-11-09 決定不搬(D25、`docs/archive/AI-FEATURE-INVENTORY.md`)。

| 事件 | 資料 | 出現在 |
| --- | --- | --- |
| `open` | `{ requestId, heartbeatSec }` | 全部 |
| `meta` | 分析:`{ model, from, to, files, missing, rows, contextChars, notes, vectorError, source }`;`source: 'clickhouse'` 時另有 `hours`(每小時摘要小時數)、`days`(每天彙總天數)、`grain: { detail: { from, to } \| null, coarse: { from, to } \| null, rawDays }`(日期 `YYYY-MM-DD`;`coarse` 有值 = 有較粗的期間)、`coverage`、`partial`(期間開始早於最早的資料)、`summaryState`(`ok` / `not-ready` / `stale`),`files` = `hours + days`、`missing` = 摘要還沒建好的小時數。問答:`{ model, from, to, files, ips, ports, source, dataSource }`(`source` 是 `pa` / `ad`;`dataSource` 是 `clickhouse` / `ftp`) | 分析、問答 |
| `scan` | `ftp`:`{ label, filesScanned, files, matched, rows?, mode? }`(`mode: 'flows'` = 查連線組合統計);`clickhouse`:`{ label, source: 'clickhouse', step: 'traffic' \| 'threat' }`(開始查原始 TRAFFIC / 威脅類;沿用快取時不送 `traffic`) | 問答(有 IP / Port) |
| `evidence` | `ftp`:`{ label, matched, allow, block, flows, filesScanned, files, flowFiles, rows, seconds, partial, cached }`,沒有 IP 時 `{ label, summary: true, files, missing }`;`clickhouse`:`{ label, source: 'clickhouse', matched, allow, block, flows, samples, from, to, skipped: { from, to } \| null, seconds, partial, cached }`(`from` / `to` 是實際查詢的期間 `yyyy/MM/dd HH:mm`,整段超過保留期限時 `from` 為空字串;`partial` = 連線組合超過 20,000 列只取前面),沒有 IP 時 `{ label, summary: true, source: 'clickhouse', hours, days, missing, grain }` | 問答 |
| `events` | `{ hits: [{ type, label, total, kinds }] }` 或 `{ summary: true }` | 問答(PA 其他 log) |
| `ad` | `{ label, total }`(`total` 0 = 沒有已匯入的 AD 事件) | 問答 |
| `notes` | `{ used: [{ id, title, related }], omitted, vectorError }` | 問答 |
| `thinking` | `{ chars }`(思考內容不顯示,只回字數) | 分析、問答(`think: true`) |
| `content` | `{ text }`(Markdown 片段) | 分析、問答 |
| `done` | `{ finish, truncated }` | 全部 |
| `error` | `{ code, message }` | 全部 |
| `heartbeat` | `{ time }` | 全部 |

**資料不完整要明確標示**(AGENT.md §5):`missing` 是摘要檔讀不到的檔案數(`clickhouse`:摘要還沒建好的小時數);`evidence.partial` 為 true 表示 FTP 掃描逾時(`clickhouse`:連線組合太多只取前面);`evidence.skipped` 是超過原始 log 保留期限沒有查的期間;`meta.grain.coarse` 是只有彙總(較粗)的期間;`vectorError` 為 true 表示向量庫失敗、筆記改用關鍵字 / IP 比對。模型收到的資料也會註明(舊版既有的文字,例如「掃描逾時…資料不完整」)。

與舊版不同:問答期間最長 31 天;參數超過長度上限回 400(舊版截斷);模型連不到時以 `error` 事件回傳(舊版串流前回 5xx);`meta` 的 `from` / `to` 改 ISO 8601;`status` 不回主機位址;錯誤訊息不含上游原文;`meta` / `evidence` / `notes` 多 `missing`、`vectorError`;沒有翻譯與整理筆記(D25)。

### 10.2 知識庫的 AI 功能

| 方法 | 路徑 | 權限 | 說明 |
| --- | --- | --- | --- |
| GET | `/api/netops/kb/semantic-search?q&limit` | `netops.kb.read` | 語意搜尋:`{ items: [筆記 + score], vector }`;相近度 0.6 以上、依相近度排序;`x-timeout-ms: 60000` |
| GET | `/api/netops/kb/vector-status` | `netops.kb.read` | `{ enabled, sync, collection, ok, points, lastSync, error, syncing, upserted, deleted }` |
| POST | `/api/netops/kb/vector-syncs` | `netops.kb.write` | 立即同步(202,背景);`VECTOR_SYNC=0` 回 409 `NETOPS_VECTOR_SYNC_DISABLED` |
| GET | `/api/netops/kb/ip-learning` | `netops.kb.read` | 外部 IP 自動學習狀態(含 `hour`:每天自動執行的時間,-1 = 不自動) |
| POST | `/api/netops/kb/ip-learnings` | `netops.kb.write` | `{ days?: 1–30, max?: 1–500, rewrite? }`(AC2 起天數上限 30,原 1–60);202,背景執行,畫面輪詢 `ip-learning` |

- 向量庫沿用舊版 Qdrant `10.10.130.46:6333` 的 `NetOpsKb`(embedding 同為 Qwen3-Embedding-8B 4096 維,2026-11-05 查證)。**`VECTOR_SYNC` 預設 0**:舊版 IIS 仍在同步同一個 collection,兩邊都同步會互刪對方的筆記;關閉時只做語意搜尋,搜尋結果只回新版知識庫存在的筆記。D18 切換、舊版停止寫入後再開(D25;測試區一直關,正式區切換步驟見 AI-FEATURE-INVENTORY §4)。開啟時:筆記異動 3 秒後、啟動 5 秒後、每 30 分鐘同步(同舊版);一次要刪除超過現有 20%(至少 5 筆)或知識庫是空的時整次不同步。
- 外部 IP 自動學習(D10):候選 IP 來自最近 N 天的 TRAFFIC 排行(目的 IP、被擋、上傳、外部連入);`clickhouse` 來源取 ClickHouse 原始 TRAFFIC 建的每小時摘要(不新增彙總表),`ftp` 來源取 FTP 摘要。`IPLEARN_DAYS` 上限 30。`IPLEARN_HOUR` 預設 -1(不自動,舊版 3 點;D25:舊版 IIS 停用後正式區改 3);管理者改過的自動學習筆記不覆寫;自動學習筆記上限 1,000 則。
- 時間欄位(`lastSync`、`startedAt`、`finishedAt`)輸出 `+08:00`。

### 10.3 AI 解讀(AC4–AC6,ARCHITECTURE D44 ③)— 批次 `feature/ac4-ai-slice-insight`、`feature/ac5-ai-threat-heatmap`、`feature/ac6-ai-events`

| 方法 | 路徑 | 權限 | 說明 |
| --- | --- | --- | --- |
| POST | `/api/netops/ai/explanations` | `netops.ai.use` | PA 頁面的 AI 按鈕共用;`{ kind, params, think? }`,回 SSE(寫法同 §10.1:`x-timeout-ms: 60000`、heartbeat、`X-Accel-Buffering: no`);稽核 `x-audit-level: meta` |

- `kind: 'slice'`(時段明細「AI 解讀這個時段」):`params` 同 `GET /pa/slice`(§4.4)。後端以**同一人同條件**重用時段明細工作(30 分鐘內不重查 ClickHouse);工作還在查時送 `scan` `{ label, source: 'clickhouse', step: 'slice', waiting: true }` 後等候(最多 180 秒,逾時 `error` 事件 `NETOPS_JOB_TIMEOUT`)。送模型的是條件、摘要、各 Top 10 與資料完整度;**明細列(`rows`)不送**。
- **AI 回答顯示與送模型的資料規則(!102,2026-11-16)**:前端 AI 回答(`renderMarkdown(…, { ai: true })`)內的**原始 HTML 一律轉成文字顯示**(例如模型寫的 `<名稱>` 佔位符會原樣顯示,不再被 DOMPurify 整段清掉);**知識庫筆記的 Markdown 不受影響**(照原本 marked + DOMPurify)。TRAFFIC 時段明細送 AI 的資料只有威脅筆數、**沒有威脅名稱與類別**,資料段落會註明;提示詞規則 7 禁止寫出資料沒有的名稱,也不可用 `<名稱>`、`[類別]`、`XXX` 之類的佔位符,要改說「資料沒有列出」並指出要看哪個明細(驗收報告 §3.3-1)。
- `kind: 'insight'`(分析儀表板「AI 摘要本期異常」):`params` 為 `{ view: 'traffic' | 'threat', from, to }`,同 `GET /pa/insight/{view}`(§4.5),用儀表板快取。送合計、高峰(前 5 格與平均的倍數)、Top 10 與前一期比較:威脅用 `score.prev`;流量另查前一個同長度期間的每天彙總合計(快取鍵 `traffic-prev`;資料起點晚於前一期時不比較;忙碌取不到時只在資料中註明,不中斷)。
- `kind: 'threat'`(AC5,Log 明細查詢 / 時段明細抽屜威脅列「AI 說明這個威脅與處理建議」):`params` 為 `{ name, from, to }`。`name` 是威脅名稱(完全相同;1–300 字、不可有控制字元),只有數字時當**威脅 ID**,比對名稱結尾「(ID)」(名稱格式 `xxx(52316871)`);`from` / `to` 為 ISO 含時區(對齊到分鐘),最長 31 天。後端查原始威脅表(`log_type = threat`)彙總:筆數(另附含 Repeat Count 的次數)、第一 / 最後一次、不同來源 / 目的 IP 數,以及嚴重度、威脅類別、子類型、方向、動作、來源 / 目的 IP(影響主機)、App、協定 / Port、來源 / 目的國家各前 10 名,與每小時(期間 ≤ 2 天)或每天的筆數;不送原始 log 列。Redis 快取(鍵 `ai-threat`,含現在或剛結束 1 小時內 60 秒,更早 1 小時)。整段超過威脅原始表保留期限回 404 `NETOPS_PA_OUT_OF_RETENTION`;一部分超過時只查保留期限內,`meta.skipped` 與送模型的資料都註明「沒有查,不代表沒有發生」。
- `kind: 'heatmap'`(AC5,活動熱力圖「AI 指出異常格」):`params` 同 `GET /pa/heatmap`(§4.4;`metric` 為 `traffic | deny | threat`,不含 `ad`),沿用熱力圖快取。後端從格子挑出異常時段(`modules/ai/core/anomaly.ts`),**不全送**(月視圖最多 744 格):送整體統計(合計、平均、中位數、P90、最大值、各等級格數、沒有資料 / 不完整的格數)與最多 10 格異常高、最多 3 格異常低。挑選:中位數與 MAD 的穩健偏離程度 ≥ 3.5;月視圖以「一天中的同一個小時」為基準、年視圖分平日 / 假日、日視圖整天一組(同組有資料少於 8 格時改整段);威脅指標先列有嚴重 / 高風險的格子;異常低只看流量、最後一格不列;`v = null` 不參與計算。`meta.cells` 列出這些格子(`t, end, v, kind: high | low | severity, ratio, offHours, partial`,不含 IP),畫面列成按鈕開時段明細,再用 `slice` 解讀。
- `kind: 'events'`(AC6,安全事件頁「AI 摘要安全事件」):`params` 為 `{ from, to? }`(`YYYY-MM-DD`,同 `GET /pa-events/overview` 的期間,最長 92 天)。後端取**威脅、URL 過濾、資料過濾、WildFire 四類**的總覽(同 §4.2 ClickHouse 路徑與快取;解密、GlobalProtect、User-ID 不在範圍),送各類筆數、時間範圍、KPI 前 6 個值、最多的 3 個小時,再送各排行前 8 名;超過字數上限時從排行後面省略(四類的筆數與 KPI 一定在)。某類沒有資料(`NETOPS_PA_NO_DATA`)或整段超過保留期限只在資料中註明;**四類都是這樣**時回該錯誤(404);期間早於最早資料(`partial`)、每小時摘要沒建好(`missing`)、`topsState` 不是 `ok` 都寫明不完整。`meta.types` 為 `[{ type, rows, empty, partial }]`,畫面列出四類筆數,點了切換到該類型。
- `kind: 'pa-policy'`(PR-5,安全規則頁「AI 判讀規則順序」):`params` 為 `{ unusedDays?: 1–3650 }`(預設 90)。後端用 §13 排序檢查(`GET /pa-policy-checks`)的結果,只送檢查項目與相關規則的正規化內容;**不送**整份規則、IP 對照表的姓名 / 部門、知識庫、說明欄,使用者 / 群組名稱只送數量。「無法判定」項目也送給 AI(避免 AI 自己編「需要人工確認」)。提示詞規則 8–11:只引用檢查項目、只用資料中的 `#編號`、使用者條件只依資料;「AI 建議,需網通確認,不自動改 PA」只放開頭。沒有快照回 503 `NETOPS_PA_POLICY_UNAVAILABLE`。權限只檢查 `netops.ai.use`(§13.2)。
- `kind: 'pa-signature'`(TS-3,威脅特徵碼頁「AI 摘要」):`params` 為 `{ days?: 7 | 30 | 90 }`(預設 30)。後端 `service.forAi()` 組**純統計**:內容版本、近 N 天新增高危(critical / high)特徵(ID、名稱、severity、CVE、預設動作)、近 30 天前 30 個 App 與連線數(`ClickHouseReader.topApps`,`pa_traffic_hourly_app`)、命中數與動作分布、規則覆蓋缺口條數;**不送** IP、姓名、規則名稱、知識庫或原始 log。新增高危特徵超過 50 筆時依「有命中優先、嚴重度高者優先」只送前 50 筆並明確告知總數。Redis / ClickHouse / 安全規則快照失敗不回 5xx,降級並標示資料不完整。新增高危為 0 筆(且 ClickHouse 正常)時,命中段落寫「近 N 天沒有新增高危特徵,因此沒有新特徵命中可統計(本段僅統計近 N 天新增特徵,不代表整體環境沒有既有威脅特徵命中)」,提示詞禁止寫成整體環境「沒有任何命中」(F2,ts-fix-1)。「AI 建議,需網通確認」只放開頭,不重複免責警語、不輸出 PA 指令。快照 404 / 424 `NETOPS_PA_SIGNATURE_UNAVAILABLE`、`days` 不合法 400 `NETOPS_PA_SIGNATURE_QUERY_INVALID`。權限只檢查 `netops.ai.use`(§14.6)。
- `kind: 'vpn'`(VP-6,VPN 使用紀錄 › 登入失敗分頁「AI 判斷撞密碼」):`params` 為 `{ from, to, region? }`(`YYYY-MM-DD`,上限 92 天,選填地區篩選)。後端 `vpnQuerySvc.failuresForAi()` 只查 ClickHouse GlobalProtect 彙整統計(整體失敗次數、非公司帳號 / 公司工號失敗數、不同來源 IP 數、主要地區分布、前 15 名來源 IP 的失敗次數 / 嘗試不同帳號數 / 是否曾成功登入 / 高風險標記、每日登入成功 vs 失敗趨勢),完全不讀原始失敗事件列;**不送**帳號原文、員工姓名、部門、主機名稱、IP 對照表、知識庫或原始 log。請 AI 研判是否為撞密碼攻擊並提供處理建議(防火牆封鎖 IP 前確認、針對曾成功登入 IP 核對帳號與重設密碼、事件單追蹤;不輸出 PA 指令)。權限沿用既有按鈕節點 `netops.vpn-page.ai`(`includes: [netops.ai.use, netops.vpn.read]`,不新增權限碼),API 檢查 `netops.ai.use`。ClickHouse 不可用回 503 `NETOPS_CLICKHOUSE_UNAVAILABLE`,日期不合法回 400 `NETOPS_VPN_INVALID_RANGE`,期間超過 92 天回 422 `NETOPS_VPN_RANGE_EXCEEDED`。
- **`pa-policy` 回答驗證與 SSE `verify` 事件**(PR-FIX,2026-11-19 驗收 AI 判讀幻覺):串流**結束後、`done` 之前**多送一個 `verify` 事件 `{ flags: [...] }`(其他 kind 不送)。串流已顯示給使用者,所以**只標註、不剔除**;驗證本身失敗不影響 `done`。`flags[]` 每筆 `{ kind, position, reason, code?, actual? }`:`kind: 'unknown'` = 回答提到的 `#編號` 不在送出的資料內;`'mismatch'` = 同一行只講一類檢查,但這條規則不在程式檢查的該類項目(`code` 為回答講的類別、`actual` 為程式檢查列出的類別,可能為空);`'user'` = 稱規則「有使用者條件」,但資料沒有標示。`reason` 是**簡短原因**(例「#135:AI 歸為遮蔽,程式檢查為過寬規則位置過前」),不含原句,畫面須以純文字顯示;`flags` 為空陣列表示「引用的規則編號都在檢查資料內」。判斷為保守提示:歸類只看同一行關鍵字、一行講多類時不判;「把 #X 移到 #Y 之前」只檢查第一個編號;`shadowed` 只在出現「永遠不會命中 / 不會被命中 / shadow」才算,同行有過寬字樣(過寬 / 寬泛 / 位置過前)時以過寬為準(!157,修正 #135 誤報);最多 100 筆。**欄位演變**:!151 初版的 `flags[].line`(原句)在 !157 改為 `reason` / `actual`,前後端同一個 MR 改。
- **後端自己取資料**,不接受前端送來的統計;PA 欄位文字(App、威脅名稱、國家、區域、條件)去掉控制字元與換行、每欄 120 字,整段資料上限 8,000 字(超過時省略後面的排行並註明,`meta.clipped`)。附 IP 對照表(AC3,姓名不遮罩,AQ2)與知識庫筆記(只用 IP / 關鍵字比對,不做語意搜尋);提示詞、姓名不寫服務日誌。
- 錯誤(串流開始前):參數錯誤 400;時段明細的錯誤照 §4.4(409 `NETOPS_COLD_ARCHIVE_DISABLED`、429 `NETOPS_COLD_QUERY_BUSY`、409 `NETOPS_JOB_LIMIT_EXCEEDED`);儀表板 429 `NETOPS_INSIGHT_BUSY`;503 `NETOPS_CLICKHOUSE_UNAVAILABLE`;409 `NETOPS_AI_DISABLED`;429 `NETOPS_STREAM_BUSY`(和分析、問答共用名額)。
- 資料來源不受 `NETOPS_AI_SOURCE` 影響(一律 ClickHouse,同 §4.4 / §4.5;正式區 C6 之前這兩頁本來就回 503)。

| 事件 | 資料 |
| --- | --- |
| `meta` | `{ kind, model, source: 'clickhouse', partial, gapsKnown, contextChars, clipped, notes, vectorError }`;slice 另有 `type, start, end, sliceSource, waited`;insight 另有 `view, from, to, prev`(有沒有前一期可比較);threat 另有 `name, match: name | id, from, to, count, skipped`;pa-signature 另有 `threatVersion, days, since, rebuilt, totalNew, totalHighRiskNew, sentSignatures, truncatedSignatures, hitsAvailable, appsAvailable, coverageAvailable`;heatmap 另有 `granularity, metric, date, from, to, nulls, cells`;events 另有 `from, to, types`(沒有 `gapsKnown`:安全事件不做 FTP 對帳缺口);vpn 另有 `from, to, region, totalFailures, uniqueIps, suspiciousIps` |
| `scan` | slice 等工作時 `{ label, source, step: 'slice', waiting: true }` |
| `open`、`thinking`、`content`、`done`、`error`、`heartbeat` | 同 §10.1 |
| `verify` | 只有 `kind: 'pa-policy'`:`{ flags }`,在 `done` 之前、串流結束後送(見上) |

- 畫面:時段明細抽屜(熱力圖按鈕 `netops.pa-heatmap.ai`、儀表板 `netops.pa-insight.ai`)與分析儀表板標題列「AI 摘要本期異常」(`netops.pa-insight.ai`,對話框,摘要目前頁籤與期間)。兩個按鈕節點 `includes` `netops.ai.use`、`netops.pa.read`、`netops.pa-log.read`、`netops.kb.read`。
- AC5 畫面:熱力圖頁首「AI 指出異常格」(`netops.pa-heatmap.ai`,對話框,送目前顯示的粒度 / 指標 / 日期);時段明細抽屜威脅類明細列「說明」(同抽屜的按鈕權限,面板開在抽屜內,期間 = 該時段);Log 明細查詢威脅結果列與明細對話框「AI 說明」(新按鈕 `netops.pa-search.ai`,`includes` `netops.ai.use`、`netops.pa-log.read`、`netops.kb.read`;期間 = 這次查詢的期間)。
- AC6 畫面:安全事件頁頁首「AI 摘要安全事件」(新按鈕 `netops.pa-events.ai`,`includes` `netops.ai.use`、`netops.pa.read`、`netops.kb.read`;對話框,期間 = 頁面目前的期間,和選的類型無關)。
- VP-6 畫面:VPN 使用紀錄 › 登入失敗分頁「AI 判斷撞密碼」(`netops.vpn-page.ai`,`includes` `netops.ai.use`、`netops.vpn.read`;使用共用 `AiExplainPanel`,送目前期間與地區篩選)。

### 10.4 AI 每日摘要(AC7,ARCHITECTURE D44 ②)— 批次 `feature/ac7-daily-summary`

`GET /v1/ai/daily-summary?day=YYYY-MM-DD`(`netops.ai.use`,稽核 `meta`;`day` 省略 = 最近一份完成的摘要)。

- **何時產生**:每天自動對帳(§5.3,`NETOPS_RECON_TIME`,預設 08:10)的每一輪之後、每日同步(§5.4)這一輪結束(完成、停止重試或未啟用)時,在背景產生**前一天**的摘要;不等 AI 回答,AI 主機無法使用不影響對帳與同步。同一時間只跑一個。
- **送給模型的資料**:前一天的流量(同 `GET /pa/insight/traffic` 的快取,含和再前一天比較)+ 威脅、URL 過濾、資料過濾、WildFire 四類總覽(同 `kind: 'events'`),只有統計與排行(各段 4,000 字、合計 8,000 字上限),附 IP 對照(AQ2)與知識庫筆記;不送原始 log。某一段取不到時只在資料中註明、`partial: true`;兩段都取不到算失敗。模型用非串流呼叫(回答上限 20,000 字)。
- **失敗**:重試一次(隔 10 分鐘以上,對帳的下一輪);仍失敗存成 `failed`,畫面標示「今天的摘要產生失敗」。完成與失敗都存檔(`infra/store` `palogs/ai-daily/YYYYMMDD.json`),重新啟動後不重做;重試次數只在記憶體(重新啟動後當天最多再試 2 次)。
- **設定**:`NETOPS_AI_DAILY_SUMMARY`,未設定時 test 開、prod / dev 關(正式區 C6 之前沒有 ClickHouse,C6 後再開);另外要有 `LLM_URL` 與自動對帳。
- **日誌**:只寫日期、次數、錯誤代碼與字數;摘要內容(含 IP 與姓名)不寫日誌與稽核。

回應:

| 欄位 | 說明 |
| --- | ### 10.5 AD AI 解析(AV-3)

`POST /api/netops/ai/explanations` 另有三種 `kind`(SSE 事件與限制同 §10.3;**不送 AD 事件原文**):

| kind | params | 畫面 |
| --- | --- | --- |
| `ad-insight` | `{ from, to, includeMachine? }`(同 `GET /ad/insight`) | 儀表板「AI 摘要」 |
| `ad-account` | `{ account, from, to }`(帳號 2–100 字) | C3 / C4「AI 解析」 |
| `ad-slice` | 同 `GET /ad/slice` | 時段明細「AI 解讀」 |

`meta` 不含姓名:`ad-insight` `{ from, to, includeMachine, rawFrom, partial, prev }`;`ad-account` `{ account, from, to, fails, lockouts, countsLowerBound, rawFrom, partial, truncated }`;`ad-slice` `{ start, end, sliceSource, total, partial, waited }`。錯誤:400 `VALIDATION_FAILED`;404 `NETOPS_AD_NO_DATA`(帳號在期間內沒有登入失敗或鎖定);409 `NETOPS_AI_DISABLED`;429 `NETOPS_INSIGHT_BUSY`、`NETOPS_STREAM_BUSY`;503 `NETOPS_CLICKHOUSE_UNAVAILABLE`;`ad-slice` 另照 §6.6。

**`GET /api/netops/ai/ad-daily-summary?day=YYYY-MM-DD`**(`netops.ai.use`,稽核 `meta`):格式同 §10.4 `{ enabled, at, target, state, error, summary, days }`,`summary.result.counts` 為 `{ fail, lockout, priv, accountChanges, issue }`。排程與開關沿用 PA 每日摘要(`NETOPS_AI_DAILY_SUMMARY`、對帳時間),在 PA 摘要之後產生;只看 AD 資料是否就緒。存 `palogs/ad-ai-daily/YYYYMMDD.json`(含帳號、姓名、部門,列入 NAS 備份)。

權限按鈕 `netops.ad-insight.ai` 只給 `netops-admin`,但 API 只檢查 `netops.ai.use`(需求方 2026-12-02 接受)。

---

## 11. IP 對照表 — 批次 `feature/ac3-ip-names`(IMPL-PLAN AC3,ARCHITECTURE D45)

IP / 網段 → 使用者姓名、部門、設備名稱、設備類型、備註。姓名、部門屬個資:只給網管(`netops-admin`),稽核一律 `x-audit-level: meta`(不記內容),服務日誌不記內容;關鍵字搜尋用 POST(姓名不出現在網址與存取日誌)。存檔 `ipnames/ip-names.json`(經 `infra/store` 的 `listIpNames` / `saveIpNames`),以最新為準、不記歷史,上限 20,000 筆。第一版只支援 IPv4。

| 方法 | 路徑 | 權限 | 說明 |
| --- | --- | --- | --- |
| GET | `/api/netops/ip-names` | `netops.ip-name.read` | 分頁 `{ items, total, page, pageSize, version }`,依 IP 排序;`format=xlsx` / `csv` 下載全部(欄位同範本,可改完再匯入) |
| POST | `/api/netops/ip-name-searches` | `netops.ip-name.read` | `{ q, page?, pageSize? }`:比對全部欄位(包含、不分大小寫),回應同上;不改變資料 |
| GET | `/api/netops/ip-name-template` | `netops.ip-name.read` | 匯入範本(`format=xlsx` 預設 / `csv`):欄名列 `IP或網段、工號、使用者姓名、部門代號、部門、設備名稱、設備類型、備註`(依欄名對應,舊範本仍可匯入) + 2 列範例(文件用位址 192.0.2.10、198.51.100.0/24,匯入時整列相同就略過);Excel 的設備類型是下拉清單 |
| POST | `/api/netops/ip-names` | `netops.ip-name.write` | 新增一筆,201;IP 為 IPv4 或網段(主機位元改成網路位址、`/32` 寫成單一 IP、不接受前導 0);工號 / 姓名 / 部門 / 設備名稱至少一項;設備類型 `筆電、桌機、伺服器、印表機、網路設備、其他` 或空白;重複 409 `NETOPS_IP_NAME_DUPLICATE` |
| PUT | `/api/netops/ip-names/{id}` | `netops.ip-name.write` | 以請求內容取代(含 IP);沒帶 `employeeId`、`deptCode` 時沿用原值,帶 `''` 清除;不存在 404 `NETOPS_IP_NAME_NOT_FOUND` |
| DELETE | `/api/netops/ip-names/{id}` | `netops.ip-name.write` | 204(冪等) |
| POST | `/api/netops/ip-name-imports` | `netops.ip-name.write` | `{ fileName, format: xlsx\|csv, data: base64, mode?: merge\|replace }`(檔案上限 2 MB)→ 預覽 `{ id, mode, fields, total, skipped, errors[{row, ip, message}], counts, diff{added, changed[{before, after, fields}], removed, unchanged}, expiresAt }`,清單各最多 500 筆;不寫入。**預設 `merge`**:檔案沒有的 IP 不刪除;`replace` 才刪除,且檔案有錯誤列時不接受。已有 IP 的空白儲存格 = 不變更(兩種模式都是)。欄名列不符、沒有可匯入的資料列、Excel 損壞、`replace` 遇錯誤列回 400 `NETOPS_IP_NAME_IMPORT_INVALID`;同一 IP 多列以最後一列為準 |
| POST | `/api/netops/ip-name-imports/{id}/confirm` | `netops.ip-name.write` | 寫入預覽內容 `{ added, changed, removed, unchanged, total }`;只有上傳者本人、15 分鐘內;不存在 / 逾期 404 `NETOPS_IP_NAME_IMPORT_NOT_FOUND`;預覽後對照表被改過 409 `NETOPS_IP_NAME_IMPORT_STALE` |
| DELETE | `/api/netops/ip-name-imports/{id}` | `netops.ip-name.write` | 丟棄自己的預覽,204(冪等) |
| POST | `/api/netops/ip-name-range-lookups` | `netops.ip-name.read` | 依網段 / 範圍反查(PA 安全規則的位址物件用,§13.1):`{ ranges: string[](最多 200 個 IPv4 / CIDR / a-b) }` → `{ results: { "<range>": { items[{ ip, name, department, device, deviceType }], total, truncated } } }`,只回整個落在範圍內的項目(依 IP 排序,最多 50 筆);格式不符回 `{ invalid: true }`。不改變資料;`x-audit-level: meta` |

**欄位(AV-0)**:每筆另有 `employeeId`(工號,存大寫;AD 帳號連動用的格式為 1–2 個英文字母 + 6 位數字)、`deptCode`、`source`(`manual` / `import` / `smartit`)、`lastSeenAt`(SmartIT 最後回報,可能為 null)。

**SmartIT / NaNa 比對(AV-1)**:netops-api 以唯讀帳號讀 SmartIT 與 NaNa,每天 `SMARTIT_SYNC_HOUR`(預設 7)比對,只產生待確認結果;稽核 `meta`。

| 方法 | 路徑 | 權限 | 說明 |
| --- | --- | --- | --- |
| GET | `/api/netops/ip-name-smartit-status` | `netops.ip-name.read` | `{ enabled, scheduleAt, nextRunAt, running, lastRunAt, lastSuccessAt, lastError, lastResult, pending }`;未設定時 `enabled: false` |
| POST | `/api/netops/ip-name-smartit-comparisons` | `netops.ip-name.write` | 立即比對,202;只有回報時間較新的列直接更新 `lastSeenAt`(`counts.touched`) |
| GET | `/api/netops/ip-name-smartit-pending` | `netops.ip-name.read` | `{ id, createdAt, trigger, baseVersion, stale, counts{added, changed, unchanged, touched, warnings, optional}, stats, added[], changed[{before, after, fields}], optional[{ ip, account, kind: 'not-employee', before, after, fields }], warnings[{ kind, ip, account, message }] }` |
| POST | `/api/netops/ip-name-smartit-pending/{id}/confirm` | `netops.ip-name.write` | `{ ips? }`:省略 = 全部「新增 + 覆蓋」,**不含 `optional`**;要寫可勾選列就放進 `ips`。回 `{ added, changed, skipped, optional, optionalSkipped, total }`(`skipped` 只算新增 + 覆蓋沒寫入的) |
| DELETE | `/api/netops/ip-name-smartit-pending/{id}` | `netops.ip-name.write` | 略過,204(冪等) |

`optional` 是 UserID 不是工號格式的列:新 IP 只寫電腦名稱,已有的 IP 只改電腦名稱、保留原工號 / 姓名(需求方 2026-12-03 維持)。`warnings.kind`:`not-employee`、`not-in-nana`、`multi-dept`、`ip-conflict`、`overwrite-manual`、`invalid-ip`、`invalid-time`。錯誤:503 `NETOPS_SMARTIT_DISABLED`;429 `NETOPS_SMARTIT_TOO_SOON`(上次結束 60 秒內);404 `NETOPS_SMARTIT_PENDING_NOT_FOUND`;409 `NETOPS_SMARTIT_STALE`;比對失敗記在 `lastError.code`(`NETOPS_SMARTIT_UNAVAILABLE` / `NETOPS_SMARTIT_FAILED`)。

**PA 各 API 附名稱**(沿用各 API 原本的權限,看得到 PA 的人就看得到名稱,不需要對照表權限):

- 回應(物件)附 `names: { "<IPv4>": { name, department, device, deviceType } }`,只含本回應中「整個值就是 IPv4」的字串查得到的 IP;網段重疊時範圍最小的優先;不含備註與修改人。對照表讀取失敗時不附(原本的回應照常)。
- **例外**:`/pa-live/warroom`、`/pa-live/risk` **不附** `names`(SG,2026-11-18,§12);`/pa-live/stream` 照舊。
- 套用:`GET /pa/overview`、`/pa-events/overview`、`/pa/log-searches/{id}/rows`、`/pa/heatmap`、`/pa/slice`、`/pa/slices/{id}`、`/pa/insight/traffic`、`/pa/insight/threat`、`/pa-live/snapshot`、`/pa-live/top`、`/pa-live/logs`、`/pa-query/jobs/{id}`;即時監控串流的 `snapshot`、`logs` 事件有名稱時附 `names`。
- Log 明細匯出(`/pa/log-searches/{id}/export`)最後多兩欄「來源名稱」「目的名稱」(姓名或設備名稱 / 部門,以匯出當下的對照表為準)。
- Log 明細查詢 `name`(§4.3):比對對照表的姓名、部門、設備名稱(包含),API 端換成 IPv4 範圍(符合的對照扣掉包在裡面、更小且不符合的對照;相鄰合併)後查 ClickHouse,比對來源、目的與 NAT(同 `ip` 條件),結果和用 IP 查相同。對照表沒有符合的回 400(`details` 指出 `name`);範圍超過 1,000 個回 400(AQ3:實測一天 > 10 秒或常超過再改 ClickHouse `ip_trie` 字典)。
- AI 分析 / 問答(§10.1):提示詞中出現、查得到名稱的 IP(最多 200 個)附「IP 對照表」段落,含姓名、部門、設備(AQ2 不遮罩;只送公司內部 AI 主機,不寫日誌)。

---

## 12. 網段設定與戰情室名稱 — SG-0~SG-4(SEGMENT-SETTINGS-PLAN,ARCHITECTURE D46–D48)

戰情室右側「內部網段」(名稱、類型 vlan / service、icon、CIDR、儀表滿格值)改在畫面維護,存 `warroom/warroom.json`(`infra/store`,不進資料庫,D46)。內容只有網段名稱與 CIDR,不含個資。

| 方法 | 路徑 | 權限 | 說明 |
| --- | --- | --- | --- |
| GET | `/api/netops/warroom-segments` | `netops.segment.read` | `{ version, source, updatedAt, updatedBy, gauge, segments, overlaps, errors? }`。`source`:`file`(已設定)、`example`(尚未設定,回內建範例,`version` 0)、`invalid`(設定檔被人工改壞,回範例並附 `errors`;仍可整份覆寫)。`overlaps`:不同網段之間重疊的 CIDR(允許重疊,對照時最精確的網段優先) |
| PUT | `/api/netops/warroom-segments` | `netops.segment.write` | 整份取代;body `{ version, gauge?, segments }`(匯入檔的 `source`、`updatedAt` 等其他欄位略過)。`version` 必須等於目前版本,成功後 +1 並回新內容。`x-audit-level: meta`。寫入前舊檔存進 `warroom/history/`(保留 20 份,D47);戰情室下一次更新(約 5 秒)套用 |
| POST | `/api/netops/warroom-segment-previews` | `netops.segment.read` | 用**尚未儲存**的設定(格式同 PUT,`version` 可省略)試算近 5 分鐘 TRAFFIC 明細的內部 IP 分到各網段:`{ generatedAt, minutes, partial, segments[{ id, label, conn }], unmatched{ conn, top[{ ip, count }](前 20) }, overlaps, sample, message? }`。一次最多讀 20,000 筆;讀不到 5 分鐘開頭時依涵蓋秒數換算(`sample.complete` false,數字為推估)。不寫入;`x-audit-level: meta`。Redis 不可用時回 200、`partial` true、`conn` null 並附 `message`,不回假資料 |
| POST | `/api/netops/ip-name-lookups` | `netops.ip-name.read` | `{ ips: string[](最多 200 個 IPv4) }` → `{ names: { "<ip>": { name, department, device, deviceType } } }`,只含查得到的(單一 IP 或所在網段,範圍小的優先)。給網段設定頁(未分類 IP 協助分類)與戰情室提示設備名稱使用;沒有 `netops.ip-name.read` 的人 BFF 回 403,畫面只顯示 IP。不改變資料;`x-audit-level: meta` |

**錯誤**:

| 狀態 | 代碼 | 說明 |
| --- | --- | --- |
| 400 | `VALIDATION_FAILED` | PUT / 預覽驗證失敗,`details` 為欄位錯誤清單 `[{ field, message }]`,例如 `segments[0].cidrs[0]`。規則:CIDR 為 IPv4/0–32、id 小寫英數與 `-` 且不可重複也不可為保留字 `unmatched`、label 1–40 字、kind 為 `vlan` / `service`、最多 100 個網段、每網段最多 50 個 CIDR、`gauge` 為正數 |
| 409 | `NETOPS_SEGMENTS_VERSION_CONFLICT` | `version` 與目前不符(別人剛改過);`details.currentVersion` 為目前版本,請重新載入 |
| 403 | `NETOPS_SEGMENTS_AUTHOR_UNKNOWN` | 身分沒有工號與姓名,不能修改網段設定 |

**戰情室 API 的變更**(`/pa-live/warroom`、`/pa-live/risk`,權限 `netops.pa-realtime.read`):

- 每個網段節點(含 `unmatched`「未分類」)有 `topIps`:該網段近期連線數最多的內部 IP(最多 5 筆,`{ key, count }`),畫面滑過節點時顯示。
- **不再回傳 `names`**(Q10,需求方 2026-11-18;D45 範圍變更):設備名稱一律由前端對 `topIps` 的 IP 呼叫 `POST /ip-name-lookups`,只有 `netops.ip-name.read` 的人拿得到。
- `/pa-live/stream`(即時 Log 表)**照舊附 `names`**,沿用 `netops.pa-realtime.read`(已知行為:沒有 ip-name.read 的帳號在 Log 表也看得到名稱,見驗收報告 §5 #3)。
- **進出方向(WD-1,2026-11-18,WARROOM-DIRECTION-POLICY-PLAN §2.2;`/pa-live/warroom` 的 `links`、`sources`、`segments`;不加新 API、權限或設定)**:
  - **連出**定義:來源是內部、目的是外部(`!inbound && externalIp != null`,沿用 `createClassifier`);連入 = 總數 − 連出;內部互連、外部對外部的轉送**不算**連出。
  - `links[]` 每筆(來源 → 網段)除 `conn`、`allow`、`deny`、`threat`(每秒速率,3 位小數)外,多 `outConn`、`outDeny`、`outThreat`:其中連出的每秒速率(`outThreat` 只含威脅 log 的連出部分;抽樣放大倍數與原欄位相同)。
  - `sources[]`、`segments[]`(含 `unmatched`)多 `outConn`:期間內連出的**筆數**(連入 = `conn` − `outConn`),畫面節點顯示「入 x / 出 y」。左側 Top 攻擊 IP 仍只計連入。
  - 舊前端不認得新欄位時忽略即可;前端用 `linkDirectionProbs`(`useWarroom.ts`)換算,欄位缺少時視為全部連入。畫面篩選(全部 / 連入 / 連出)只在前端,不重新呼叫 API。
- **新特徵碼命中(TS-2,§14.5)**:`/pa-live/warroom`、`/pa-live/risk` 命中近 30 天新增特徵碼時多選填欄位 `newSignatureHits`;沒有命中(或沒有威脅特徵碼快照)時**省略**欄位。

---

## 13. PA 安全規則檢視 — PR-1~PR-5(WARROOM-DIRECTION-POLICY-PLAN §3,ARCHITECTURE D22)

資料來源:收集器 `netops-pa`(`policies.py`,`PA_POLICY_ENABLED=1` 才運作,預設 0)每 30 分鐘 + 手動,用唯讀 op 讀 PA-560 vsys1 的安全規則、物件與命中數,寫入 `netops-redis`(鍵見 PA-LIVE-PLAN §4 `netops:pa:policy:*`);`netops-api` **不連 PA**,只讀 Redis。規則一律依 PA 比對順序列出,`position` 從 1 起算,等同 PA GUI 的規則編號;命中數另存,不影響版本雜湊。

**共通行為**:

- 沒有快照(收集器未啟用、尚未讀到)或 `netops-redis` 不可用:清單、檢查回 **200** 且 `available: false`(附 `reason`、`message`),不回假資料、不回 5xx(避免累積 BFF 斷路器失敗)。單條規則與版本差異回 404 `NETOPS_PA_POLICY_UNAVAILABLE`。
- `stale: true`:`fetchedAt` 超過 2 小時沒更新(畫面顯示過期警告)。`status` 為收集狀態(`state`:ok / failed / rejected / paused、管理平面 CPU、手動重新整理冷卻秒數)。收集失敗、被拒絕(管理平面 CPU > 50%)或測試區暫停時**保留上一份快照**,不以空資料覆蓋。
- 規則說明欄(description)會進版本歷史與 NAS 備份,viewer 也看得到差異(需求方 2026-11-19 同意)。

| 方法 | 路徑 | 權限 | 說明 |
| --- | --- | --- | --- |
| GET | `/api/netops/pa-policies` | `netops.pa-policy.read` | 規則清單(依 `position`)。篩選:`q`(名稱 / 說明 / 標籤)、`zone`、`ip`(逗號分隔 IPv4 / CIDR / a-b,最多 50 個,比對**展開後**的位址;`includeAny=true` 才含 any)、`application`、`action`、`unusedDays`(1–3650)、`disabled`;`page`、`pageSize`(≤100,預設 100)。篩選後仍回原編號 |
| GET | `/api/netops/pa-policies/{name}` | `netops.pa-policy.read` | 單條規則(名稱完全比對,要 URL 編碼);找不到 404 `NETOPS_PA_POLICY_NOT_FOUND` |
| POST | `/api/netops/pa-policy-refreshes` | `netops.pa-policy.refresh` | 手動重新整理:放請求給收集器,**202** `{ requestedAt, cooldownSec }`;全系統冷卻 5 分鐘(收集器端另有 60 秒最短間隔;管理平面 CPU 超過門檻時收集器不讀,結果看清單 `status`);`x-audit-level: meta` |
| GET | `/api/netops/pa-policy-checks` | `netops.pa-policy.read` | 排序檢查(程式確定性檢查,不用 AI);`unusedDays`(1–3650,預設 90) |
| GET | `/api/netops/pa-policy-versions` | `netops.pa-policy.read` | 版本清單(新到舊,保留最近 50 份)`{ items: [{ id, hash, fetchedAt, savedAt, ruleCount }], total }` |
| GET | `/api/netops/pa-policy-versions/{id}/diffs` | `netops.pa-policy.read` | 版本 `id` 相對於 `base`(查詢參數,省略為前一版)的差異 |

**清單 `GET /pa-policies`**:`{ available, items, total, page, pageSize, defaults, fetchedAt, hash, versionId, stale, hitsFetchedAt, ruleCount, status }`。

- `items[]`:快照欄位 + `hits`(命中數、最後命中;沒有資料為 `null`)+ `expanded`(來源 / 目的位址、服務、應用的**物件展開**:位址群組 → 位址 / 網段、服務群組 → port;FQDN、動態群組、地區、wildcard、IPv6 等無法對應 IP 的成員標 `unresolved`)。物件展開只支援 IPv4。
- `ip` 篩選:含無法展開物件或 negate 的規則也列出並帶 `ipMatch: "maybe"`(不當成「沒有」)。
- `defaults`:`intrazone-default` / `interzone-default` 兩條預設規則的命中數(不在 `items`;PA 的 rule-hit-count 比 GUI 規則多這 2 筆)。
- 物件展開與版本歷史在 `netops-api` 做,收集器只送快照。

**檢查 `GET /pa-policy-checks`**:`{ available, items: [{ code, severity, position, name, related: [{ position, name }], message, reasons? }], summary, imprecise, unusedDays, fetchedAt, hash, stale, status }`;結果有快取。`code`:

| code | 意義 |
| --- | --- |
| `conflict` | 被前面的規則涵蓋,且 allow / block 不同 |
| `shadowed` | 被前面的規則涵蓋,永遠不會命中(同樣是擋但擋法不同時另外註明) |
| `redundant` | 條件完全相同,或相鄰兩條只差來源 / 目的、其他選項都相同(可合併) |
| `broad-early` | 過寬的 allow 排在重疊、且動作或 Profile 不同的規則之前 |
| `unused` | 命中數 0 或最後命中超過 `unusedDays` 天(預設 90) |
| `disabled`、`no-profile`、`no-log-end` | 停用;allow 沒有 Security Profile;沒有 Log at Session End |
| `undeterminable` | 涉及應用群組 / 動態群組 / FQDN / 使用者 / negate / 規則 type / 排程 / 裝置,程式無法精準比對,需人工確認(`reasons` 列原因);`imprecise` 為這類項目數 |

**版本差異**:規則或物件**內容雜湊**變了才存一版(命中數不算),經 `infra/store` 的 `papolicy/` 保留最近 50 份,納入 NAS 每日備份(`deploy/kb-backup/backup.sh` 的 `DATA_DIRS`)。`fetchedAt` 是收集器讀到這版的時間,**不是 PA 的 Commit 時間**;`savedAt` 是 `netops-api` 寫入時間,比 `fetchedAt` 晚 0–5 分鐘屬正常(版本在 `netops-api` 下次讀到新快照時才存:有人開頁面,或每 5 分鐘同步)。`diffs` 回 `{ id, baseId, version, base, rules, objects }`:`rules` 逐條列 `added` / `removed` / `moved`(以最長遞增子序列 LIS 判斷,單純因插入造成的位移不算)/ `changed`(含 `position`、`basePosition`、`fields[{ field, before, after }]`);`objects` 依種類列新增 / 刪除 / 修改的物件名稱。第一版沒有前一版時 `baseId` 為 `null`、清單為空;版本不存在 404 `NETOPS_PA_POLICY_VERSION_NOT_FOUND`。

**AI 判讀**:`POST /ai/explanations` `kind: 'pa-policy'`,見 §10.3。

**前端**(PR-3、PR-4):路由 `/firewall/policies`,選單「防火牆 › 安全規則」;`api/paPolicy.ts`、`composables/usePaPolicy.ts`(清單、詳細、重新整理、IP 對照、用名稱找規則、版本差異)、`usePaPolicyCheck.ts`、`usePaPolicyViz.ts`(規則圖資料:Zone 矩陣、規則順序條、Sankey,點選篩選 `shownOrder` / `shownSankey` / `focused` / `clearSelection()`)、`usePaPolicyExport.ts`(規則圖匯出 Markdown / JSON,**前端產生,不需新 API**;不含 IP 對照姓名 / 部門、說明欄、使用者名稱(只給數量)、uuid、Tag、Log Forwarding、動態群組 Tag 運算式;規則名稱照 PA 原名)、`usePolicyRuleDrawer.ts`(跨頁點規則名稱開抽屜的邏輯;**畫面尚未接**到 Log 明細與戰情室)。

### 13.1 規則 × IP 對照表(§3.6)

`POST /api/netops/ip-name-range-lookups`(`netops.ip-name.read`,`x-audit-level: meta`):PA 規則的位址物件是網段或範圍時,反查 IP 對照表(§11)。

- 請求 `{ ranges: string[] }`,最多 200 個 IPv4 / CIDR / `a-b` 範圍(每個 7–31 字元,只接受數字、`.`、`/`、`-`、空白)。用 POST,不把查詢放進網址;不改變資料。
- 回應 `{ results: { "<range>": { items: [{ ip, name, department, device, deviceType }], total, truncated } } }`:`items` 是對照表中**整個落在範圍內**的項目(依 IP 排序,最多 50 筆),`truncated` 表示是否截斷;格式不符的範圍回 `{ invalid: true }`。**只回範圍內的項目**(需求方 2026-11-19)。
- 姓名、部門屬個資,只給 `netops.ip-name.read`(沒有的人 BFF 回 403,畫面只顯示 IP / 物件名稱);單一 IP 沿用 `POST /ip-name-lookups`(§12)。

### 13.2 權限與 RBAC 節點

API 權限:`netops.pa-policy.read`(清單、單條、檢查、版本)、`netops.pa-policy.refresh`(手動重新整理;**不是** `.read` / `.write` 結尾,Gateway 允許,專案測試已加例外)。`deploy/gateway-rbac.yaml`:

| 節點 | 種類 | `includes` | 角色 |
| --- | --- | --- | --- |
| `netops.pa-policy-page.read` | 選單「安全規則」(`netops.group.firewall`) | `netops.pa-policy.read` | admin、viewer |
| `netops.pa-policy-page.refresh` | 按鈕 | `netops.pa-policy.refresh` | admin |
| `netops.pa-policy-page.ai` | 按鈕 | `netops.ai.use`、`netops.pa-policy.read` | admin、viewer |

`POST /ai/explanations` 只檢查 `netops.ai.use`(Gateway 每條路由只綁一個 `x-permission`,後端身分資料沒有權限清單):只有 `ai.use`、沒有 `netops.pa-policy.read` 的帳號理論上可用 `kind: 'pa-policy'` 拿到規則內容;目前角色綁定下沒有人符合,需求方 2026-11-19 決定**維持現狀**。

### 13.3 錯誤代碼

| HTTP | 代碼 | 說明 |
| --- | --- | --- |
| 404 | `NETOPS_PA_POLICY_NOT_FOUND` | 找不到這條規則(可能已刪除或改名) |
| 404 | `NETOPS_PA_POLICY_UNAVAILABLE` | 單條規則 / 版本差異:還沒有快照 |
| 503 | `NETOPS_PA_POLICY_UNAVAILABLE` | `POST /ai/explanations` `kind: 'pa-policy'`:規則快照尚未提供(`modules/ai/service.ts`) |
| 404 | `NETOPS_PA_POLICY_VERSION_NOT_FOUND` | 版本不存在(只保留最近 50 份),或比較的 `base` 不存在 |
| 409 | `NETOPS_PA_POLICY_DISABLED` | 手動重新整理:沒有 `netops-redis` 或收集器未啟用安全規則收集(`PA_POLICY_ENABLED`) |
| 429 | `NETOPS_PA_POLICY_REFRESH_COOLDOWN` | 手動重新整理冷卻中;`details.retryAfter`、`Retry-After` |
| 403 | `NETOPS_JOB_OWNER_UNKNOWN` | 身分沒有工號也沒有 sub,不能重新整理 |

### 13.4 收集器設定(`netops-pa`,預設關閉)

| 設定 | 預設 | 說明 |
| --- | --- | --- |
| `PA_POLICY_ENABLED` | `0` | 安全規則收集總開關;`1` 時要有 `PA_HOST` 與 API Key,缺少則 `netops-pa` 啟動失敗 |
| `PA_POLICY_API_KEY_FILE` | 未設定 | 專用帳號的 Key(Docker secret 路徑);**未設定時沿用 `PA_API_KEY_FILE`**(需求方 2026-11-18 決定不另開帳號)。compose 不接專用 Key(M1:需求方 2026-11-23 決定沿用 `pa_api_key`) |
| `PA_POLICY_MINUTES` | `30` | 讀取間隔,範圍 10–1440 分鐘 |
| `PA_POLICY_MAX_MGMT_CPU` | `50` | 送出前管理平面 CPU 門檻(%),只能調低(範圍 10–50);超過或讀不到就不讀(`rejected`),5 分鐘後重試 |
| `PA_POLICY_HTTP_TIMEOUT_SECONDS` | `15` | 單次 HTTP 逾時,範圍 2–30 秒 |

收集器只送白名單 op(完全比對):`show system resources`、`show config running xpath`(vsys1 的 `rulebase/security` 與 address、address-group、service、service-group、application-group、tag 六種物件)、`show rule-hit-count`;不送 `type=config`、不 Commit。空規則、解析失敗、超過上限(規則 5000、物件 2000)一律標 `failed` 且不覆蓋上一份快照。部署與還原見 `deploy/RUNBOOK-prod.md`(§7 還原清單含 `papolicy/`)。

---

## 14. PA 威脅特徵碼 — TS-1~TS-4(THREAT-SIGNATURE-PLAN,ARCHITECTURE D22)

資料來源:收集器 `netops-pa`(`signatures.py`,`PA_SIGNATURE_ENABLED=1` 才運作,預設 0)用唯讀 op 檢查 PA-560 內容版本(`show system info`),**只在 `threat-version` 變動、手動更新或 Redis 無快照時**讀弱點(vulnerability)與間諜軟體(spyware)特徵清單與 vsys1 Profile Group / Vulnerability / Anti-Spyware profile(版本沒變時只更新 AV / WildFire 版本與發布時間並續期快照 7 天);寫入 `netops-redis`(`netops:pa:sig:*`,PA-LIVE-PLAN §4)。AV / WildFire 第一版只顯示版本與發布時間,不讀清單(TS-Q4)。`netops-api` 每 10 分鐘(啟動時一次)比對 Redis 內容版本與 `infra/store` 的上一版,產生版本差異歷史。命中比對查 ClickHouse `pa_threat_logs`(唯讀、`query_params`);特徵碼 ID 取自 `name` 欄「名稱(ID)」的括號數字。

**共通行為**:

- Redis 不可用、尚無快照:`list`、`status`、`coverage` 回 **200** 且 `available: false`(附 `reason` / `message`);其他依賴失敗回 424 `NETOPS_PA_SIGNATURE_*`。**不回 5xx**。
- 近 N 天「新特徵碼」的 `days` **只接受 7 / 30 / 90**(預設 30),其他值 400;基準日晚於「今天 − days」時回 `since = YYYY-MM-DD`(畫面顯示「自 YYYY-MM-DD 起統計」)。
- **基準(D2)**:`infra/store` 無歷史時,第一次讀到的清單存成基準版本(`isBaseline: true`、`added: 0`,不算新增);`baselineAt`、`baselineVersion` 固定在 `pa-signature/index.json`,不依賴 Redis 7 天 TTL。寫入順序 `history/<threatVersion>.json` → `index.json`(保留 90 份)→ `latest-index.json.gz` → 清理舊檔,中途失敗重跑可冪等復原。
- **`rebuilt`**:有歷史但精簡索引(`latest-index.json.gz`)遺失或損壞時重建,該版標 `rebuilt: true`:不計入新特徵碼與戰情室,`firstVersion` 為 `null`(畫面顯示「未知」,不偽標),「這一版差異無法計算」;下一版恢復正常比對。出現在 `list`、`get`(含 `changes[]` 的 `kind: 'rebuilt'`)、`versions`、`versionDiffs`。

| 方法 | 路徑 | 權限 | 說明 |
| --- | --- | --- | --- |
| GET | `/api/netops/pa-signatures` | `netops.pa-signature.read` | 特徵碼清單:`kind`(vulnerability / spyware)、`severity`、`q`(名稱 / ID / CVE / Vendor)、`isNew`、`hasHits`、`days`(7 / 30 / 90)、`page`、`pageSize`(≤100,預設 50) |
| GET | `/api/netops/pa-signatures/{id}` | `netops.pa-signature.read` | 單筆(`id` 純數字,最多 10 位;抽屜用),見 §14.1 |
| GET | `/api/netops/pa-signature-lookups/{lookupId}` | `netops.pa-signature.read` | 輪詢按需單筆查詢結果,見 §14.1 |
| GET | `/api/netops/pa-signature-versions` | `netops.pa-signature.read` | 內容版本清單(新到舊,保留最近 90 份,只存差異與摘要);`{ baselineAt, baselineVersion, items, total }` |
| GET | `/api/netops/pa-signature-versions/{version}/diffs` | `netops.pa-signature.read` | 單版相對前一版的差異:`kind`(added / changed / removed)、`sigKind`、`severity`、`q`、分頁;changed 列出欄位前後值;版本不存在 404 `NETOPS_PA_SIGNATURE_VERSION_NOT_FOUND` |
| POST | `/api/netops/pa-signature-hit-queries` | `netops.pa-signature.read` | 命中比對,**不含 IP**(§14.2);`x-timeout-ms: 15000` |
| GET / DELETE | `/api/netops/pa-signature-hit-queries/{id}` | `netops.pa-signature.read` | 輪詢 / 取消(自己的工作;DELETE 冪等,一律 204) |
| POST | `/api/netops/pa-signature-hit-ip-queries` | `netops.pa-log.read` | 命中比對,**含前 10 來源 / 目的 IP**(§14.2);`x-audit-level: meta`、`x-timeout-ms: 15000` |
| GET / DELETE | `/api/netops/pa-signature-hit-ip-queries/{id}` | `netops.pa-log.read` | 輪詢 / 取消;`x-audit-level: meta` |
| GET | `/api/netops/pa-signature-coverage` | `netops.pa-policy.read` | 規則覆蓋缺口(§14.3);綁安全規則權限以保護規則資料 |
| POST | `/api/netops/pa-signature-refreshes` | `netops.pa-signature.refresh` | 手動重新整理:**202** `{ requestedAt, cooldownSec }`;全系統冷卻 5 分鐘(收集器端另有 60 秒最短間隔與 CPU 50% 保護);`x-audit-level: meta` |
| GET | `/api/netops/pa-signature-status` | `netops.pa-signature.read` | 收集狀態:`collectorEnabled`、`state`、`lastRunAt`、`lastOkAt`、`mgmtCpu`、`threatVersion`、`refreshCooldownSec`、`lookupCooldownSec`,加 `baselineAt`、`versionCount` |

**清單回應**:`{ available, items, total, page, pageSize, threatVersion, threatReleaseDate, fetchedAt, checkedAt, stale, baselineAt, since, rebuilt, days, counts, versions, hitsAvailable, status, reason?, message? }`。`items[]` 含 `id`、`kind`、`name`、`severity`、`cves`、`defaultAction` 等正規化欄位,加 `firstVersion`(`null` = 未知)、`isNew`、`hits30d`(ClickHouse 可用時才有;`hitsAvailable` 表示是否可用)。`versions` 為 AV / WildFire / App / URL Filtering 的版本與發布時間。`stale`:`checkedAt` 超過 2 小時沒更新。

### 14.1 單筆與按需查詢(抽屜)

`GET /pa-signatures/{id}`:

- **200** `{ found: true, source, item, hits30d, … }`:快照內有這筆(`source: "snapshot"`)或 1 天按需快取命中;含 `firstVersion`、版本異動紀錄 `changes[]`、`hits30d`(近 30 天命中數,**整個特徵 ID 合計**:同一 ID 有多個名稱時(例 `Proxy:xxx(109010004)`)為各名稱加總,與排行頁單一名稱數字不同)、`vault: null`(TS-5 預留)。
- **202** `{ lookupId, id, status }`:快照沒有且收集器已啟用,放工作給 `netops-pa` 執行 `show threat id <純數字 ID>`(`netops-api` 不碰 PA)。用 `GET /pa-signature-lookups/{lookupId}` 輪詢,只有建立者本人可查(別人或逾期 404 `NETOPS_PA_SIGNATURE_LOOKUP_NOT_FOUND`)。收集器端:結果快取 1 天(含負快取)、全系統每 10 秒 1 次限流(限流中回 **429** `NETOPS_PA_SIGNATURE_COOLDOWN` + `Retry-After`)、管理平面 CPU 超過 50% 或測試區輪詢暫停時不送。
- **200** `{ found: false, hits30d, message }`:負快取命中、舊 Unknown 快取、或收集器未啟用。**查無的處理(F1,ts-fix-1)**:PA 對不存在的 ID 會回名稱與 subtype 皆為 `Unknown`(不分大小寫)、severity 與 description 皆空的佔位結果,一律視為查無(`not_found`,寫入負快取;讀到舊的 Unknown 佔位快取也在讀取端當作查無,**不改寫、不刪除** Redis 快取)。訊息為「本機特徵庫查無(可能是病毒 / WildFire / 自訂特徵)」。
- `GET /pa-signature-lookups/{lookupId}` 回 `{ lookupId, threatId, status, createdAt, startedAt, finishedAt, cached, mgmtCpu, result, hits30d, error, message }`;`status`:`queued`、`running`、`done`、`not_found`、`rejected`、`failed`。**完成狀態(`done`、`not_found`)一律附 `hits30d: number | null`**(ClickHouse 失敗為 `null`,不回 5xx)。

### 14.2 命中比對與權限分權(TS-Q8)

Gateway 的 `X-Internal-Token` 不帶個別權限清單、每條路由只綁一個 `x-permission`,因此命中比對拆成**雙路由**,由 BFF 強制分權,不只靠前端隱藏:

- `/pa-signature-hit-queries`(`netops.pa-signature.read`):**絕不查詢或回傳** `topSrc` / `topDst`。
- `/pa-signature-hit-ip-queries`(`netops.pa-log.read`、`x-audit-level: meta`):多回前 10 來源 / 目的 IP(`topSrc`、`topDst`)。IP 的姓名**不附在回應**,前端另依 `netops.ip-name.read` 呼叫 `POST /ip-name-lookups`。

請求 body(兩條相同):`{ days?: 7 | 30 | 90, scope?: 'new' | 'ids', ids?: string[](1–500 個純數字 ID) }`;`scope: 'new'` = 近 N 天新特徵碼,`'ids'` = 指定 ID。`ids` 格式錯誤、`days` 不在 7 / 30 / 90 回 400(`VALIDATION_FAILED` 或 `NETOPS_PA_SIGNATURE_QUERY_INVALID`)。

- 30 天內且 8 秒內完成:**200** `{ days, since, from, to, scope, includeIps, queriedIds, truncatedIds, items }`(`includeIps` 分別為 `false` / `true`);超過 8 秒或 `days` 為 90:**202** `{ id, jobId, kind, status, createdAt }`,改走工作模式(D6):`GET` 輪詢、`DELETE` 取消(冪等 204);工作只有建立者本人可查。
- ClickHouse 未設定或查詢失敗:424 `NETOPS_PA_SIGNATURE_CH_UNAVAILABLE`(不回 5xx)。ID 比對用 `extract(name, '\\((\\d+)\\)$')`;`items[]` 含命中數、時間範圍、動作分布與規則覆蓋標註。
- 90 天威脅 log 上用正規式取 ID,上正式區後需留意查詢時間(審查 I1,未實測)。

### 14.3 規則覆蓋 `GET /pa-signature-coverage`

比對 PA 安全規則快照(§13)與 vsys1 Profile Group,找出 `action = allow`、啟用中,且缺少弱點防護(VP)或間諜軟體(AS)profile 的規則。第一版**只看有沒有掛**,不判斷 profile 內容(TS-Q5)。回 `{ available, policyFetchedAt?, profilesFetchedAt?, profilesAvailable?, summary, items, reason?, message? }`;群組不存在或讀不到 profile 時該規則 `status: "unknown"`(無法判定,**不可當成已有防護**)。

### 14.4 AI 摘要

`POST /ai/explanations` `kind: 'pa-signature'`,見 §10.3。

### 14.5 戰情室新特徵碼提示

`GET /pa-live/warroom`、`GET /pa-live/risk` 命中近 30 天新增特徵碼時附 `newSignatureHits: [{ id, name, severity, firstVersion, count }]`(依 `count` 由大到小、最多 20 筆;`warroom` 的 `count` 依抽樣放大;`risk` 為排行計數),沒有命中時省略欄位;新特徵清單最多 5 分鐘快取。前端 `mergeNewSignatureHits` 合併兩支 API(同 ID 去重取較大 count),在戰情室頂部顯示提示列。

### 14.6 權限、RBAC 節點與錯誤代碼

API 權限:`netops.pa-signature.read`、`netops.pa-signature.refresh`(同樣不是 `.read` / `.write` 結尾);命中含 IP 另需 `netops.pa-log.read`、IP 名稱另需 `netops.ip-name.read`、規則覆蓋另需 `netops.pa-policy.read`。`deploy/gateway-rbac.yaml`:

| 節點 | 種類 | `includes` | 角色(TS-Q9) |
| --- | --- | --- | --- |
| `netops.pa-signature-page.read` | 選單「威脅特徵碼」(`netops.group.firewall`) | `netops.pa-signature.read` | admin、viewer |
| `netops.pa-signature-page.refresh` | 按鈕 | `netops.pa-signature.refresh` | admin |
| `netops.pa-signature-page.ai` | 按鈕 | `netops.ai.use`、`netops.pa-signature.read` | admin、viewer |

`kind: 'pa-signature'` 與 pa-policy 相同,後端只檢查 `netops.ai.use`(需求方 2026-11-20 決定**比照 PR-5 接受現狀**)。

| HTTP | 代碼 | 說明 |
| --- | --- | --- |
| 400 | `NETOPS_PA_SIGNATURE_QUERY_INVALID` | 命中比對(或 AI 摘要)的 `days` 不在 7 / 30 / 90,或 `ids` 不是 1–500 個純數字 |
| 404 | `NETOPS_PA_SIGNATURE_VERSION_NOT_FOUND` | 內容版本不存在(只保留最近 90 份) |
| 404 | `NETOPS_PA_SIGNATURE_LOOKUP_NOT_FOUND` | 按需查詢工作不存在、不是本人的或已逾期(10 分鐘) |
| 409 | `NETOPS_PA_SIGNATURE_DISABLED` | 手動重新整理:沒有 `netops-redis` 或收集器未啟用(`PA_SIGNATURE_ENABLED`) |
| 429 | `NETOPS_PA_SIGNATURE_COOLDOWN` | 手動重新整理冷卻(5 分鐘)或單筆按需查詢限流(10 秒);`Retry-After` |
| 424 | `NETOPS_PA_SIGNATURE_UNAVAILABLE` | `netops-redis` 不可用或沒有設定;`POST /ai/explanations` `kind: 'pa-signature'` 在服務未接上威脅特徵碼來源,或快照讀取失敗時也回此代碼 |
| 404 | `NETOPS_PA_SIGNATURE_UNAVAILABLE` | `kind: 'pa-signature'`(`forAi`)還沒有快照(`reason: no-snapshot`) |
| 424 | `NETOPS_PA_SIGNATURE_CH_UNAVAILABLE` | 命中比對:ClickHouse 未設定或查詢失敗 |
| 403 | `NETOPS_JOB_OWNER_UNKNOWN` | 身分沒有工號也沒有 sub(重新整理、按需查詢、工作) |

### 14.7 收集器設定(`netops-pa`,預設關閉)

| 設定 | 預設 | 說明 |
| --- | --- | --- |
| `PA_SIGNATURE_ENABLED` | `0` | 威脅特徵碼收集總開關;`1` 時缺 `PA_HOST` 或 API Key 則 `netops-pa` 啟動失敗 |
| `PA_SIGNATURE_API_KEY_FILE` | 未設定 | 選填;未設定時依序沿用 `PA_POLICY_API_KEY_FILE`、`PA_API_KEY_FILE`(M1:需求方 2026-11-23 決定沿用 `pa_api_key`,不接專用 Key) |
| `PA_SIGNATURE_MINUTES` | `30` | 檢查內容版本間隔,範圍 10–1440 分鐘 |
| `PA_SIGNATURE_MAX_MGMT_CPU` | `50` | 管理平面 CPU 門檻(%),只能調低(範圍 10–50);通過開頭檢查後,讀弱點清單與間諜軟體清單**之前各再檢查一次**,超過或讀不到即 `rejected` 並保留上一份快照 |
| `PA_SIGNATURE_HTTP_TIMEOUT_SECONDS` | `30` | 單次 HTTP 逾時,範圍 5–120 秒;回應上限 64 MB |

收集器心跳(`netops:pa:heartbeat`)多 `signatureEnabled`、`signatureState`(`ok` / `rejected` / `paused` / `failed`)、`signatureStateAt`、`signatureNote`:`rejected`(CPU 保護退讓)與 `paused`(測試區輪詢暫停)是正常運作,**不算故障**。空清單、解析失敗、超上限一律 `failed` 且保留上一份快照。

---

## 15. 事件處理紀錄 — IR-1(INCIDENT-REPORT-PLAN §3.8,ARCHITECTURE D51)

資料存於 SQL Server 2012 `netops` schema(`docs/DATABASE.md` §1);只經 `backend/src/infra/db/incidents.ts` 存取。所有寫入由 `X-Internal-Token` 取 `emp` + `name`,不信任前端傳入的身分;稽核要求不提供刪除 API,且 `netops_app` 對 `incident_entry` / `incident_evidence` 被資料庫 `DENY UPDATE, DELETE`。

| 方法 | 路徑(對外 `/api/netops/*`) | `operationId` | 權限 | 說明 |
| --- | --- | --- | --- | --- |
| GET | `/api/netops/incidents` | `netops.incident.list` | `netops.incident.read` | 清單分頁(`page` / `pageSize` ≤ 100);篩選 `status`、`severity`、`category`、`source`、`assignee`、`q`(標題 / 單號 / key)、`from` / `to` |
| GET | `/api/netops/incidents/open-by-key` | `netops.incident.open-by-key` | `netops.incident.read` | 依 `type`(`ip`/`account`/`threat`/`host`/`group`〔AO-4 V4 新增〕)+ `value` 查 `open` / `investigating` 事件單 |
| GET | `/api/netops/incidents/timeline` | `netops.incident.timeline` | `netops.incident.read` | 甘特圖時間線:`from`、`to`(最長 366 天)+ 清單篩選;最多 500 張(`truncated`),紀錄節點只回前 50 字 |
| GET | `/api/netops/incidents/calendar` | `netops.incident.calendar` | `netops.incident.read` | 日曆月資料:`month=YYYY-MM`(台灣時間);每天新增 / 結案 / 進行中、最高嚴重度、`threatCount`(無 `daily_metric` 資料時為 `null`,不當 0) |
| GET | `/api/netops/incidents/stats` | `netops.incident.stats` | `netops.incident.read` | 期間統計(`from`、`to`):新增、結案、未結、平均處理時間、依類別 / 嚴重度 / 來源 |
| GET | `/api/netops/incidents/{id}` | `netops.incident.get` | `netops.incident.read` | 單張事件單詳情(含 `keys`、`evidence`、`entries` 與後端實際保留天數 `retentionDays: { paTraffic, paThreat, ad }` 供前端判斷證據連結是否過期) |
| POST | `/api/netops/incidents` | `netops.incident.create` | `netops.incident.write` | 建立事件單(201,`UPDLOCK + HOLDLOCK` 並行取號 `INC-YYYY-NNNN`,可帶初始證據與說明;`x-audit-level: meta`) |
| PATCH | `/api/netops/incidents/{id}` | `netops.incident.update` | `netops.incident.write` | 更新欄位與狀態(`version` 樂觀鎖比對 `ROWVERSION`;不合法狀態轉換回 409;`x-audit-level: meta`) |
| POST | `/api/netops/incidents/{id}/entries` | `netops.incident.add-entry` | `netops.incident.write` | 新增處理紀錄(201,`type: note | action`,`text` ≤ 2000 字;`open` 新增 `action` 自動轉 `investigating`;`x-audit-level: meta`) |
| POST | `/api/netops/incidents/{id}/evidence` | `netops.incident.add-evidence` | `netops.incident.write` | 附加證據快照(201,來源白名單清理、AD 不存 `message` 全文、log 上限 200 筆、單筆上限 256 KB 超過回 413;`x-audit-level: meta`) |

- **時間解讀(2026-12-14 P4)**:`eventFrom` / `eventTo`、`occurredFrom` / `occurredTo`、清單 / timeline / stats 的 `from` / `to` 與證據 `data` 內的時間,只有日期(`YYYY-MM-DD`)時以台灣時間解讀,起點取當天 00:00、終點(`to` / `eventTo` / `occurredTo`)取當天 23:59:59.999;沒有時區的日期時間視為 `+08:00`;帶 `Z` / `±hh:mm` 的照原樣。
- **來源白名單**:支援 `pa`、`ad`、`smartit`、`ad-object`(AO-4 V4 新增,`kinds: account | group | vpn-review | health-check`,白名單清理不存 `description` / `message`,且 `query` / `stats` 亦套用子鍵白名單不存自由文字,自動抽取 `account`、`group`、`host`、`ip` key。**需求方 2026-12-11 決定**:`ad-object` 證據維持現狀,可存姓名、部門、OU、群組,`netops-viewer` 可自事件單檢視,比照 SmartIT `endpoint` 來源先例)。
- **狀態轉換**(§3.5):`open` → `investigating` / `false-positive`;`investigating` → `resolved`(必填 `resolution` 與 `rootCause`)/ `false-positive`(必填 `resolution`);`resolved` / `false-positive` → `investigating`(重開,必填 `reopenReason`)。
- **錯誤代碼**:400 `NETOPS_INCIDENT_SOURCE_UNKNOWN`、`VALIDATION_FAILED`;403 `NETOPS_INCIDENT_AUTHOR_UNKNOWN`;404 `NETOPS_INCIDENT_NOT_FOUND`;409 `NETOPS_INCIDENT_VERSION_CONFLICT`、`NETOPS_INCIDENT_INVALID_TRANSITION`;413 `NETOPS_INCIDENT_TOO_LARGE`;424 `NETOPS_DB_UNAVAILABLE`。

---

## 16. 每日統計與管理報告 — RP-1 / RP-2(INCIDENT-REPORT-PLAN §4.4–§4.6,ARCHITECTURE D51)

每日統計由 `netops-api` 每天台灣時間 03:30 彙整前一天 ClickHouse PA / AD 指標寫入 SQL Server `netops.daily_metric`、`netops.daily_top`、`netops.daily_rollup_status`(只經 `backend/src/infra/db/daily-metrics.ts`);失敗日期每小時自動重試。

| 方法 | 路徑(對外 `/api/netops/*`) | `operationId` | 權限 | 說明 |
| --- | --- | --- | --- | --- |
| POST | `/api/netops/reports/rollups/backfill` | `netops.report.rollups-backfill` | `netops.report.write` | 啟動每日統計回補工作(202 `{ jobId, from, to, totalDays }`,預設跳過已 `ok` 日期可中斷續跑;`x-audit-level: meta`) |
| GET | `/api/netops/reports/rollups/status` | `netops.report.rollups-status` | `netops.report.write` | 每日統計涵蓋範圍、缺漏日期、失敗清單與最後錯誤 |
| GET | `/api/netops/reports` | `netops.report.list` | `netops.report.read` | 已發布報告清單(`?type=weekly\|monthly\|quarterly`,僅回 `published`) |
| GET | `/api/netops/reports/drafts` | `netops.report.list-drafts` | `netops.report.write` | 全部報告清單含草稿(`?type=weekly\|monthly\|quarterly`,網管專用) |
| GET | `/api/netops/reports/{type}/{periodKey}` | `netops.report.get` | `netops.report.read` | 單份已發布報告(`2026-W49`、`2026-12`、`2026-Q4`),草稿一律回 404 |
| GET | `/api/netops/reports/{type}/{periodKey}/draft` | `netops.report.get-draft` | `netops.report.write` | 單份報告含草稿(網管編輯與預覽用) |
| POST | `/api/netops/reports/{type}/{periodKey}/regenerate` | `netops.report.regenerate` | `netops.report.write` | 產生或重新產生草稿(期間未結束回 400、已發布回 409;`x-audit-level: meta`) |
| PATCH | `/api/netops/reports/{type}/{periodKey}` | `netops.report.update` | `netops.report.write` | 更新 R8 重點摘要(需帶 `version`,不一致回 409;`x-audit-level: meta`) |
| POST | `/api/netops/reports/{type}/{periodKey}/publish` | `netops.report.publish` | `netops.report.write` | 發布報告(`x-audit-level: meta`) |
| POST | `/api/netops/reports/{type}/{periodKey}/unpublish` | `netops.report.unpublish` | `netops.report.write` | 撤回發布(舊版歸檔至 `netops.report_history` 保留最近 5 版;`x-audit-level: meta`) |
| POST | `/api/netops/reports/{type}/{periodKey}/ai-draft` | `netops.report.ai-draft` | `netops.report.write` | 啟動 AI 擬定 R8 摘要背景工作(202 `{ jobId }`,經 `infra/llm` 僅送統計數字,完成後於 `/reports/jobs/{id}` 取 `{ draft }`;`x-audit-level: meta`) |
| GET | `/api/netops/reports/jobs/{id}` | `netops.report.job-get` | `netops.report.write` | 查詢每日統計回補或 AI 擬稿工作狀態與結果(僅建立者本人可查,D6) |

- **每日統計狀態 `nodata`**(P3):`daily_rollup_status.status` 為 `ok` / `failed` / `nodata`。某天某來源**超過該來源原始資料保留期**(`today − (保留天數 − 1)` 以前),或**早於該來源最早的資料**(例:AD 彙總最早一天之前)時記 `nodata`,原因寫在 `error` 欄(不寫 0)。`nodata` **不重試**(每小時失敗重試只處理 `failed`)、**不算 `lastError`**,但報告仍把該日算缺漏(顯示「資料不足」)。P3 之前記成 `failed` 的舊紀錄不會自動轉換,要用 `force` 回補才會變成 `nodata`。
- **`GET .../rollups/status` 回應**:`{ sources, coverage: { from, to }, okCount, failedCount, nodataCount, failedDays[{ day, source, error, computedAt }], nodataDays[{ day, source, reason, computedAt }], missingDays, lastError }`。`failedCount`、`nodataCount` 為全部筆數;`failedDays`、`nodataDays` 各最多回 50 筆;`lastError` 只取自 `failed`;`missingDays` 為 `ok` 涵蓋範圍內任一來源不是 `ok` 的日子(最多 90 筆)。
- **回補工作結果**:`GET /reports/jobs/{id}` 的回補結果含 `okCount`、`skippedCount`、`nodataCount`、`failedCount`。回補上限天數 = `max(PA 威脅保留天數, AD 保留天數)`(正式區 90)。
- **回補參數**:`POST .../rollups/backfill` body 為 `{ from?, to?, days?, force?, sources? }`。`from` / `to` 為 `YYYY-MM-DD`(`to` 最晚為昨天);沒給時用 `days`(預設 30,最多 90)。`force: true` 連已 `ok` 的日子一併重算(預設跳過);`sources` 為 `["pa"]`、`["ad"]` 或兩者(預設全部)。範圍會依各來源資料保留期縮短,不寫 0。要帶 `X-CSRF-Token`。
- **報告缺漏欄位**:報告 `content.meta` 的 `missingDays` / `prevMissingDays` 為 PA 或 AD 任一缺每日統計(狀態非 `ok`)的日子;`missingBySource` / `prevMissingBySource` 為 `{ pa: string[], ad: string[] }`,各來源缺漏的日子(舊版已發布報告沒有這兩個欄位)。缺漏日不計為 0。
- **錯誤代碼**:400 `NETOPS_REPORT_PERIOD_INVALID`、`VALIDATION_FAILED`;403 `NETOPS_JOB_OWNER_UNKNOWN`、`NETOPS_INCIDENT_AUTHOR_UNKNOWN`;404 `NETOPS_REPORT_NOT_FOUND`;409 `NETOPS_REPORT_PUBLISHED`、`NETOPS_REPORT_VERSION_CONFLICT`、`NETOPS_AI_DISABLED`;424 `NETOPS_DB_UNAVAILABLE`。

## 17. SmartIT 端點資訊 — SI-1 ~ SI-5、P1 ~ P11(SMARTIT-PLAN)

資料來源 SmartIT(唯讀,`SMARTIT_DB_*` 同 §11);netops-api 記憶體快取 15 分鐘(端點稽核的 `licenses` 另有獨立 15 分鐘快取,不進端點快照)。全部 `x-audit-level: meta`(含使用者帳號、姓名、部門)。SmartIT 未設定回 503 `NETOPS_SMARTIT_DISABLED`,連不上回 424 `NETOPS_SMARTIT_UNAVAILABLE`(不回 5xx)。判斷規則見 `docs/SMARTIT-PLAN.md` §5.1。

### 17.1 端點電腦與 Windows 更新合規(`netops.endpoint.read`)

| 方法 | 路徑(對外 `/api/netops`) | 權限 | 說明 |
| --- | --- | --- | --- |
| GET | `/endpoint-winupdate-summary` | `netops.endpoint.read` | 摘要,欄位見下表 |
| GET | `/endpoints` | `netops.endpoint.read` | 分頁 `{ items, total, page, pageSize, generatedAt }`;查詢參數見下表;`pageSize` ≤ 100 |
| GET | `/endpoints/export` | `netops.endpoint.read` | 同清單條件(不分頁)匯出 CSV(UTF-8 BOM);P4–P6、P10、P11 新增健康欄位(防毒、系統碟剩餘 %、記憶體、SSD、Agent 版本、政策、上次開機天數、BIOS 日期、汰換評估、離線但有 PA 流量等) |
| GET | `/endpoints/{id}` | `netops.endpoint.read` | 清單欄位 + `disks`、`hotfixes`(500)、`logs`(500,含 `category`)、`history`(50);404 `NETOPS_ENDPOINT_NOT_FOUND` |
| POST | `/endpoint-refreshes` | `netops.endpoint.read` | 立即重讀 SmartIT,回 `{ generatedAt, total }`;上一次成功讀取 60 秒內回 429 `NETOPS_ENDPOINT_TOO_SOON`(帶 `details.retryAfter` 秒) |
| GET | `/endpoint-mark-history` | `netops.endpoint.read` | 最近 200 筆標記異動 `{ items[{ id, computerName, action, kind, note, until, by, at }] }` |
| PUT | `/endpoint-marks/{id}` | `netops.endpoint-mark.write` | body `{ kind, note?, until? }`;`kind`:exception / tracking / notified / replace / done;冪等(以最後一次為準) |
| DELETE | `/endpoint-marks/{id}` | `netops.endpoint-mark.write` | 取消標記,沒有標記也回 204 |

**`GET /endpoints`、`/endpoints/export` 查詢參數**(空字串 = 不篩選):

| 參數 | 值 | 來源 |
| --- | --- | --- |
| `status` | `eol` / `expiring` / `behind` / `ok` / `unknown` | SI |
| `family` | `win11` / `win10` / `win10-ltsc` / `server` / `legacy` / `unknown` | SI |
| `product`、`version` | OS 版本分布點選帶入(`version=__none__` = 沒有版本號) | SI |
| `q` | 名稱 / IP / 帳號 / 姓名 / 部門 / OS / 標記備註 | SI |
| `mark` | `marked` / `unmarked` / `exception` / `tracking` / `notified` / `replace` / `done` | SI |
| `flag` | `failed` / `agent-stale` / `inventory-stale` / `esu` / `attention` / **`offline-with-traffic`**(P11:Agent 逾時但 PA 近 24 小時仍有流量,已排除 IP 改配) | SI、P11 |
| `failed` | 近 30 天失敗過的更新標題(失敗排行點進來) | SI |
| `sort` | `name` / `status` / `lastUpdate` / `supportEnd` / `agent`(預設 `status`) | SI |
| `zone` | `it` = 網通 / IT 專區(P3) | P3 |
| `av` | `none` / `nonstandard` / `ok` / **`no-standard`**(= `none` + `nonstandard`,「沒有趨勢科技」卡片) | P4 |
| `hw` | `disk-low` / `memory-low` / `ssd-low` | P5 |
| `agentHealth` | `outdated`(比公司內最新版本舊,**非最新版本都算**)/ `no-policy`(`_policy_unassigned`、空值或 `policy_apply_switch = N`) | P6 |
| `agentVersion` | 完整 Agent 版本字串(版本分布點選;`__none__` = 無版本) | P6 |
| `lifecycle` | `long-uptime`(久未重開機)/ `replace-age`(機齡汰換評估) | P10 |
| `knownIssue` | 微軟已知問題識別碼(命中該問題的電腦) | P1 |

**摘要 `GET /endpoint-winupdate-summary`**:

| 欄位 | 內容 |
| --- | --- |
| 既有(SI) | `{ generatedAt, lastError, today, rules, total, byStatus{eol,expiring,behind,ok,unknown}, osFailedPcs, failedPcsByCategory, agentStale, inventoryStale, esuLikely, marked, unmarkedAttention, osRows[], topFailed[] }` |
| `zone` | `{ configured, total, needsAttention, deptCodes[], namePatterns[] }`(P3;`needsAttention` = 專區內停止支援 / 即將到期 / 落後) |
| `healthRules` | 目前採用的門檻 `{ diskLowPct, memoryLowMb, ssdLowHealth, antivirusStandardSorts[], rebootDays, machineAgeYears }` |
| `antivirus` | `{ ok, nonstandard, none, defender, noStandard }`(P4;`noStandard` = `none` + `nonstandard`) |
| `hardwareHealth` | `{ diskLow, memoryLow, ssdLow }`(P5) |
| `agentHealth` | `{ latestVersion, outdated, unknownVersion, noPolicy, versions[{ version, count, outdated }] }`(P6) |
| `lifecycle` | `{ longUptime, replaceAge }`(P10) |
| `paTraffic` | `{ state: ready \| error \| disabled, error, hitCount, reassignedCount }`(P11;ClickHouse 不可用時 `state` 為 `error` / `disabled`,摘要與清單照常 200) |
| `knownIssues` | `{ state: ready \| empty \| error \| disabled, fetchedAt, lastError, lastErrorAt, sourcesTotal, sourcesOk, matchedPcs, items[], byKb }`(P1) |

**清單每台**:`{ id, computerName, ip, mac, domain, user{ account, employeeId, name, deptCode, department }, inZone, os{ family, product, version, build, revision, supportEnd, estimated, esuEnd, buildText }, status, lastOsUpdate, daysSinceUpdate, daysToEnd, osFailed, failedTitles, esuLikely, antivirus{ status, hasDefender, items[{ name, version, sort, standard, defender }] }, health{ diskLow, sysDiskFreePct, sysDiskDrive, memoryLow, ssdLow, minSsdHealth }, lifecycle{ uptimeDays, longUptime, biosDate, machineAgeYears, replaceAge }, paTraffic{ status: none \| hit \| ip-reassigned \| unknown, sessions, bytes, lastSeenAt }, agent{ online, lastCheckAt, stale, version, outdated, policy, policyApplySwitch, noPolicy }, inventory{ auditAt, stale, firstSeenAt }, hardware{ cpu, cores, memoryMb, diskMb, diskFreeMb, manufacturer, model, serialNumber }, lastBootAt, knownIssues[{ id, title, status, kbs[], sourceUrl }], mark{ kind, note, until, by, at, expired } | null }`。

- 新增欄位(`inZone`、`user.deptCode`、`antivirus`、`health`、`lifecycle`、`paTraffic`、`agent.outdated` / `policyApplySwitch` / `noPolicy`、`knownIssues`)不影響既有 `status` 判斷與「需處理未標記」定義。
- `agent.outdated` 為 `null` = 版本字串無法解析,不當舊版。
- `paTraffic.status = ip-reassigned`:同 IP 已出現在另一台 Agent 正常的電腦(DHCP 改配),不計入命中。
- 專區(P3):`NETOPS_ENDPOINT_ZONE_DEPT_CODES` 支援結尾 `*` 前綴比對,**程式預設 `S18*`**(S1800 / S1810 / S1820);設 `-` 關閉。

### 17.2 微軟已知問題(P1,`netops.endpoint.read`)

| 方法 | 路徑 | 權限 | 說明 |
| --- | --- | --- | --- |
| GET | `/endpoint-known-issues` | `netops.endpoint.read` | 微軟 Windows Release Health 已知問題與公司受影響電腦統計。後端定期(預設 6 小時)抓取微軟公開頁面,結果存 `endpoints/known-issues.json`;抓取失敗保留舊快取並標 `lastError`,不回 5xx。比對只依 KB 精準比對,不送任何公司資料。`sourceUrl` 只接受 `https://*.microsoft.com` |

### 17.3 AI 更新建議(P2)

| 方法 | 路徑 | 權限 | 說明 |
| --- | --- | --- | --- |
| GET | `/endpoint-advice` | `netops.endpoint.read` | `{ enabled, state: idle \| running \| error, runningBy, runningStartedAt, lastError{ code, message, at }, latest, history[] }`;`history` 保留最近 10 次 |
| POST | `/endpoint-advice` | `netops.ai.use`(沿用,不新增節點) | 按按鈕觸發背景產生,立即回 **202**(前端輪詢 GET);同時只允許一個產生中工作;送 AI 的內容只有彙總統計,不含電腦名稱、姓名、部門、IP、帳號。未設定 `LLM_URL` 回 409 `NETOPS_AI_DISABLED`;失敗保留上次結果並記 `NETOPS_ENDPOINT_ADVICE_FAILED` / `NETOPS_AI_UNAVAILABLE`;重啟時偵測到上次仍為 running 標 `NETOPS_AI_INTERRUPTED` |

### 17.4 端點稽核(P7 ~ P9,`netops.endpoint-audit.read`)

選單節點 `netops.endpoint-audit-page.read`(只給 `netops-admin`),API 權限 `netops.endpoint-audit.read`(K1 獨立權限,登記於 `backend/src/openapi.ts`)。不進端點快照;`from` / `to` 為 `YYYY-MM-DD`,預設近 7 天,**最長 90 天(含起訖)**,超過回 400 `NETOPS_AUDIT_RANGE_TOO_LONG`;跨 30 天才併入 `*_history` 表。內容含個資,匯出為 UTF-8 BOM CSV。

| 方法 | 路徑 | 說明 |
| --- | --- | --- |
| GET | `/endpoint-audit/usb` | USB / 周邊異動(`system_change`)。參數 `from`、`to`、`changeType`(`USB ADD` / `USB Remove` / `Portable ADD` / `Portable Remove` / `Portable Initial`)、`q`、`page`、`pageSize`(≤ 100)。回 `{ from, to, includeHistory, cards{ insertCount, computerCount, portableCount }, items[{ time, serial, computerName, user, changeType, deviceName, volSerial, usbPolicy }], total, page, pageSize, topComputers[], topUsers[] }`;`usbPolicy`:readonly / deny / allow / unknown |
| GET | `/endpoint-audit/usb/export` | 同條件匯出 CSV,最多 10,000 筆,超過回 422 `NETOPS_EXPORT_TOO_LARGE` |
| GET | `/endpoint-audit/software-changes` | 軟體安裝 / 移除(`software_change`)。參數 `from`、`to`、`changeType`(`SOFTWARE_CHANGE_TYPE_ADD` / `SOFTWARE_CHANGE_TYPE_REMOVE`)、`q`、`page`、`pageSize`。回 `{ cards{ addCount, removeCount, computerCount }, items[{ time, serial, computerName, user, action, changeType, softwareName, publisher }], total, page, pageSize, topInstalled[] }` |
| GET | `/endpoint-audit/software-changes/export` | 同條件匯出 CSV,最多 10,000 筆,超過回 422 `NETOPS_EXPORT_TOO_LARGE` |
| GET | `/endpoint-audit/uploads` | 外傳檔案**統計**(IM + 網頁上傳;K2:只出統計,SQL 不 SELECT 檔名、網址、檔案路徑、視窗標題)。參數 `from`、`to`、`sort`(`bytes` / `count`)。回 `{ bulkThresholdMb, cards{ totalCount, totalBytes, userCount, bulkUserCount }, dailyTrend[], channels[], topUsers[], topComputers[] }`(Top 50;單日大量 ≥ `NETOPS_AUDIT_BULK_UPLOAD_MB`,預設 100 MB 標 `isBulk`) |
| GET | `/endpoint-audit/uploads/export` | 純統計 CSV;`scope`:`users` / `computers` / `daily` |
| GET | `/endpoint-audit/licenses` | 軟體授權(P9)。參數 `q`、`page`、`pageSize`、`refresh`(60 秒冷卻內回 429 `NETOPS_ENDPOINT_TOO_SOON`,帶 `details.retryAfter` 秒)。回 `{ generatedAt, authorized[{ key, name, authorizeType, installedPcs, assignedLicenses, licenseCount, licenseUnmaintained, overused }], uncategorized{ items[], total, page, pageSize } }`;授權數 0 或空值 = 未維護,不判超用 |
| GET | `/endpoint-audit/licenses/computers` | 安裝指定軟體的電腦;參數 `kind`(`authorized` / `uncategorized`)、`key` |

### 17.5 Windows 更新 KB 目錄與狀態標記(KB-1b,`docs/WINUPDATE-KB-PLAN.md` §6.1、§6.2、§9;不含派送)

> 2026-12-11 需求方決定:WSUS(KB-0)與派送(KB-2 ~ KB-5)暫停,本次資料來源為 SmartIT(唯讀)+ MSRC CVRF v3.0(當月與前 3 個月,跨月合併取最早發布月份、同步時已存的較早發布日不會被較新月份覆寫、單月上限 64 MB / 逾時 45 秒)+ Windows Release Health;安裝分布與「推算需要未裝」皆依 SmartIT 推算(僅對 MSRC 標示適用產品計算),2026-12-14 需求方決定公司未使用 Hotpatch,故 `hotpatch` 分類排除於 LCU 觀察清單與推算需要未裝之外(`neededCount: null`);Windows 7 列於 `legacyUnsupported` 停止支援區(Q9)。權限改用 `netops.kb-catalog.read` / `netops.kb-catalog.write`(避開既有知識庫 `netops.kb.*`),只給 `netops-admin`。

| 方法 | 路徑(對外 `/api/netops/*`) | 權限 | 稽核 | 說明 |
| --- | --- | --- | --- | --- |
| GET | `/api/netops/kbs` | `netops.kb-catalog.read` | `meta` | KB 目錄指標摘要、清單(篩選 `status` / `category` 含 `hotpatch` / `severity` / `hasKnownIssue` / `source` / `q`、排序 `publishedAt` / `severity` / `installed` / `needed` / `kb`、分頁上限 100)、`legacyUnsupported`(Win7 Q9)與 `sources`(MSRC / SmartIT / Release Health 資料日期、降級提示與 `sources.msrc.cooldownRemainingSec` 剩餘冷卻秒數)。MSRC 連不到時有舊快取者沿用舊快取、無快取月份明確列出無資料,不回 5xx |
| GET | `/api/netops/kbs/export` | `netops.kb-catalog.read` | `meta` | 同清單條件匯出 UTF-8 含 BOM CSV(公式防護,上限 10,000 筆,超限回 422 `NETOPS_EXPORT_TOO_LARGE`) |
| GET | `/api/netops/kbs/{kb}` | `netops.kb-catalog.read` | `meta` | 單一 KB 明細(微軟資訊、適用產品、取代關係、CVE、OS 分布、Release Health 已知問題、公司狀態與 `version`、最近 50 筆歷程、`sources` 含 `msrc.cooldownRemainingSec`)。找不到回 404 `NETOPS_KB_NOT_FOUND` |
| GET | `/api/netops/kbs/{kb}/endpoints` | `netops.kb-catalog.read` | `meta` | 單一 KB 的電腦清單(依 SmartIT 推算:`state`=`installed`/`needed`/`failed`、`product`、`version`、`q`、分頁上限 100;`hotpatch` 分類不計算 `needed`;日誌不印電腦使用者姓名) |
| GET | `/api/netops/kbs/{kb}/history` | `netops.kb-catalog.read` | `meta` | 不可變狀態異動歷程(新到舊,預設 200 筆、上限 500 筆) |
| PUT | `/api/netops/kbs/{kb}/status` | `netops.kb-catalog.write` | `meta` | 更新公司狀態(`new`/`observing`/`approved`/`paused`/`recalled`/`not-applicable`/`superseded`),帶 `version` 樂觀鎖(不符回 409 `NETOPS_KB_STATUS_VERSION_CONFLICT`);`paused` 必填 `reason`、選填 `until`;切為 `observing` 可勾選 `createIncident: true` 自動建立 `winupdate` 事件單(key `kb`)並將事件單號合併記錄於單筆狀態歷程;後續狀態變更與微軟已知問題新增自動寫入關聯事件單時間軸 |
| POST | `/api/netops/kb-catalog-refreshes` | `netops.kb-catalog.write` | `meta` | 非同步觸發背景重抓 MSRC 目錄並透過 `onSynced` 同步 DB(含 Q11 新 LCU 自動進 `observing`),立即回 **202** `{ accepted: true, startedAt, retryAfter }`,抓取結果改看 `GET /api/netops/kbs` 的 `sources.msrc`;冷卻 10 分鐘自觸發前起算(429 `NETOPS_KB_CATALOG_COOLDOWN`,附 `details.retryAfter`);MSRC 停用時回 424 `NETOPS_KB_CATALOG_UNAVAILABLE` |

### 17.6 錯誤代碼與權限

| 代碼 | HTTP | 說明 |
| --- | --- | --- |
| `NETOPS_SMARTIT_DISABLED` | 503 | SmartIT 未設定 |
| `NETOPS_SMARTIT_UNAVAILABLE` | 424 | SmartIT 連不上或查詢失敗(沿用,不觸發 BFF 斷路器) |
| `NETOPS_ENDPOINT_NOT_FOUND` | 404 | 找不到這台電腦 |
| `NETOPS_ENDPOINT_TOO_SOON` | 429 | 重新整理(端點 / 授權快照)冷卻中,帶 `details.retryAfter` 秒 |
| `NETOPS_ENDPOINT_AUTHOR_UNKNOWN` | 403 | 登入者沒有工號,無法標記 |
| `NETOPS_KB_NOT_FOUND` | 404 | 找不到指定的 KB |
| `NETOPS_KB_CATALOG_UNAVAILABLE` | 424 | MSRC 安全更新目錄同步未啟用或停用(不回 5xx) |
| `NETOPS_KB_CATALOG_COOLDOWN` | 429 | 手動更新 MSRC 目錄仍在 10 分鐘冷卻中,帶 `details.retryAfter` 秒 |
| `NETOPS_KB_STATUS_VERSION_CONFLICT` | 409 | KB 公司狀態版本衝突(樂觀鎖) |
| `NETOPS_KB_CATALOG_AUTHOR_UNKNOWN` | 403 | 登入者沒有工號,無法變更 KB 狀態 |
| `NETOPS_AUDIT_RANGE_TOO_LONG` | 400 | 稽核查詢期間超過 90 天(含起訖) |
| `NETOPS_EXPORT_TOO_LARGE` | 422 | 稽核 / KB 目錄匯出超過 10,000 筆,請縮小期間或條件(不靜默截斷;與 AD 匯出統一依 Gateway `BACKEND-GUIDE.md` §5.3 業務規則上限使用 422) |
| `NETOPS_AI_DISABLED` | 409 | `POST /endpoint-advice` 時未設定 LLM |
| `NETOPS_AI_UNAVAILABLE` / `NETOPS_AI_INTERRUPTED` / `NETOPS_ENDPOINT_ADVICE_FAILED` | — | 出現在 `GET /endpoint-advice` 的 `lastError.code`(不是 HTTP 錯誤) |

| 權限 | 用途 |
| --- | --- |
| `netops.endpoint.read` | 端點電腦、Windows 更新合規、已知問題、AI 建議讀取 |
| `netops.endpoint-mark.write` | 標記 / 取消標記電腦 |
| `netops.kb-catalog.read` | Windows 更新 KB 目錄查詢、明細、端點分布、歷程、CSV 匯出(由 `netops.winupdate-page.read` includes,只給 `netops-admin`) |
| `netops.kb-catalog.write` | KB 公司狀態變更、手動更新 MSRC 目錄(由按鈕 `netops.winupdate-kb.mark` includes,只給 `netops-admin`) |
| `netops.endpoint-audit.read` | 端點稽核全部 API(P7–P9,獨立權限,只給 `netops-admin`) |
| `netops.ai.use` | 觸發 AI 更新建議(既有) |

---

## 18. VPN 使用紀錄與 AD 群組連動 — VP-3 / AO-4 / AO-6 / AO-7(`docs/VPN-REPORT-PLAN.md`、`docs/AD-OBJECT-VPN-PLAN.md` §6–§8)

VPN 統計與個人明細分兩層權限(`netops.vpn.read` 與 `netops.vpn-session.read`);AO-4 / AO-6 新增的 AD 群組連動、權限盤點、實際使用稽核與設定一致性端點一律要求 `netops.ad-object.read`(僅納入網管專用按鈕 `netops.vpn-page.personal`,**不加入 `netops.vpn-page.read`**,確保 `netops-viewer` 零 AD 物件權限)。另因 Gateway `X-Internal-Token` 不帶個別權限清單且每條路由只支援單一 `x-permission`(見 `giga-api-gateway-bff/docs/BACKEND-GUIDE.md` §2.1 / §4.3 / §6.1),`/vpn/sessions`、`/vpn/people`、`/vpn/timeline` 維持以 `netops.vpn-session.read` 控管(目前僅 `netops-admin` 與 `netops.ad-object.read` 同步持有)。

| 方法 | 路徑(對外 `/api/netops/*`) | 權限 | 稽核 | 說明 |
| --- | --- | --- | --- | --- |
| GET | `/api/netops/vpn/overview` | `netops.vpn.read` | — | VPN 總覽統計圖表(G1–G11,不含個人帳號);期間上限 92 天 |
| GET | `/api/netops/vpn/people` | `netops.vpn-session.read` | `meta` | 使用時數 Top 10 與目前在線名單;AD 已同步時自動補齊 AD `name` / `department`(AO-4 V1) |
| GET | `/api/netops/vpn/sessions` | `netops.vpn-session.read` | `meta` | 連線紀錄分頁(`pageSize` ≤ 100);AO-4 V1 新增 `?group=`(AD VPN 群組 GUID 或名稱篩選)並回傳 `vpnGroups` 與 AD `name`/`department`、`adSynced`;AO-7 S1 新增每列 `smartItManaged` / `smartItSerial` 與頂層 `smartItAvailable` |
| GET | `/api/netops/vpn/session-events` | `netops.vpn-session.read` | `meta` | 單次連線前後的 GlobalProtect 原始事件 |
| GET | `/api/netops/vpn/timeline` | `netops.vpn-session.read` | `meta` | 人員在線時間軸(甘特圖,最多 20 人);AO-4 V5 新增 `?group=` 依 AD VPN 群組選人,超過 20 人依期間時數排序截取前 20 並於 `group: { groupGuid, name, totalMembers, truncated }` 標示 |
| GET | `/api/netops/vpn/failures` | `netops.vpn.read` | — | 登入失敗統計與去識別化清單(不含帳號與原文) |
| GET | `/api/netops/vpn/failure-details` | `netops.vpn-session.read` | `meta` | 登入失敗統計與含嘗試帳號明細 |
| GET | `/api/netops/vpn/export.xlsx` | `netops.vpn-session.read` | `meta` | 串流匯出 4 工作表 Excel(只接受 `from` / `to`,上限 366 天與 100,000 列) |
| GET | `/api/netops/vpn/days` | `netops.vpn.read` | — | 每日日結狀態(`final`/`partial`/`failed`/`nodata`/`live`/`missing`) |
| GET | `/api/netops/vpn/groups` | `netops.ad-object.read` | `meta` | **AO-4 V2**:結合 AD 目錄快照與 PA 安全規則快照,列出各 VPN 群組種類(`base`/`access`)、PA 目標與規則、成員數、期間活躍人數、總時數、最後使用時間與逾門檻(`inactiveDays` 預設 90,下限 30)未使用人數;附 `historyInfo` 提示歷史天數是否滿門檻 |
| GET | `/api/netops/vpn/groups/{guid}/members` | `netops.ad-object.read` | `meta` | **AO-4 V2**:單一 VPN 群組有效成員明細(工號、姓名、部門、帳號狀態、最後 VPN 登入、期間時數與未使用標記)與群組近期成員異動紀錄 `recentChanges` |
| GET | `/api/netops/vpn/permission-review` | `netops.ad-object.read` | `meta` | **AO-4 V3 / AO-7 S1**:比對 AD VPN 群組、VPN 連線紀錄與 SmartIT 端點清單,列出 6 項異常:① 停用 / 到期 / 離職 OU 仍在 VPN 群組 ② 群組成員逾門檻天數未使用 ③ 成功登入但不在 VPN 群組 / 不在基本權限群組 ④ AD 找不到帳號(明確區分 `unmanaged-domain` 與 `not-found`) ⑤ 非台灣地區登入且屬高權限 VPN 群組 ⑥ 非 SmartIT 納管電腦連線(`unmanagedVpnMachines`;SmartIT 無法連線時標 `smartItAvailable: false`,不影響 ①–⑤)。作業系統為 iOS / iPadOS / Android 的連線另列 `mobileVpnMachines`(`summary.mobileVpnMachines`),不計入 `unmanagedVpnMachines` 與 `totalAnomalies`(2026-12-14)。①②③⑤ 列與 V6 名單帶 `personSource`(NaNa 補值;`/vpn/sessions`、`/vpn/people`、`/vpn/timeline` 的姓名部門也來自同一份補值後快照,但不帶 `personSource`) |
| GET | `/api/netops/vpn/usage-audit` | `netops.ad-object.read` | `meta` | **AO-6 V6**(`x-timeout-ms: 30000`,參數 `days` 1–30 預設 30、`domain?`):查詢 ClickHouse 原始 `pa_traffic_logs`(`from_zone = 'sslvpn'`),計數以 `logCount`(原始 TRAFFIC log 筆數,非去重連線數)呈現,比對 AD VPN 群組授權與 PA 規則(多群組規則歸屬到使用者所屬群組),產出「有授權但近 N 天未使用」(`summary.authorizedGroupsChecked = 0` 表示沒有群組對應到 PA 規則,畫面顯示「沒有可檢查的授權群組」,不可解讀為全部有使用)「規則從未命中」「依 deny 規則被擋使用者」與群組實際使用彙總。`neverHitRules` 另以獨立輕量 `GROUP BY rule` 查詢計算,不受使用者維度 50,000 列上限影響;若使用者維度觸及截斷(`truncated: true`),為免將低流量群組成員誤報為「未使用」,`unusedAuthorizedGroups` 會回傳 `[]`、`summary.unusedAuthorizedCount` 為 `null`、`unusedAuthorizedIncomplete: true` 並附 `truncatedNotice` 提示縮小天數。超過 30 天回 422 `NETOPS_VPN_RANGE_EXCEEDED`,ClickHouse 不可用或逾時回 503 `NETOPS_CLICKHOUSE_UNAVAILABLE` |
| GET | `/api/netops/vpn/consistency` | `netops.ad-object.read` | `meta` | **AO-6 V7**(參數 `domain?`):比對 AD VPN 群組、PA 安全規則與 PA Group Mapping 快照(規則 `sourceUsers` 與 Group Mapping `includeGroups` 的 DN 共用同一套解析,2026-12-14 P1),產出「AD 說明欄 IP 與 PA 目的不符」「停用規則仍有群組成員」「有成員但無啟用 PA 規則」「PA Group Mapping 與 AD 差異」(區分未納管網域與 AD 查無;支援空白 include-list 全網域模式、舊快照未收集或 `groupMappingsError` 單獨抓取失敗降級提示,以及未在 `NETOPS_AD_NETBIOS_MAP` 設定對應之 NetBIOS 名稱列於 `unmappedDomains` 不誤報差異) |

- **錯誤代碼**:400 `NETOPS_VPN_INVALID_RANGE` / `NETOPS_VPN_INVALID_PAGE` / `NETOPS_VPN_INVALID_FILTER` / `NETOPS_VPN_INVALID_SORT` / `NETOPS_VPN_TOO_MANY_ACCOUNTS`、404 `NETOPS_AD_OBJECT_NOT_FOUND`、422 `NETOPS_VPN_RANGE_EXCEEDED` / `NETOPS_VPN_EXPORT_TOO_LARGE`、424 `NETOPS_AD_DIRECTORY_NOT_SYNCED` / `NETOPS_DB_UNAVAILABLE`、503 `NETOPS_CLICKHOUSE_UNAVAILABLE`。

---

## 19. 群暉 NAS Syslog — NS-8(`docs/NAS-SYSLOG-PLAN.md` §5、§6,ARCHITECTURE D53)

計數與明細分兩層權限:`netops.nas.read` 只有狀態、總覽與熱力圖(不含帳號、IP、路徑,viewer 可看);帳號、來源 IP、檔案路徑屬個資 / 營業秘密,明細、匯出、發現、讀設定要 `netops.nas-log.read`,改設定要 `netops.nas-settings.write`(兩者只給 `netops-admin`)。路由以 `backend/src/modules/nas/routes.ts` 為準;部署後路由是 Gateway 草稿,發佈前回 404 `ROUTE_NOT_FOUND`。

| 方法 | 路徑(對外 `/api/netops/*`) | 權限 | 稽核 | 說明 |
| --- | --- | --- | --- | --- |
| GET | `/api/netops/nas/status` | `netops.nas.read` | — | 各白名單主機接收狀態、全域丟棄、轉送統計、`netops-ingest` 心跳與維護中開關 |
| GET | `/api/netops/nas/overview` | `netops.nas.read` | — | `hours` 1–168(預設 24):KPI、每小時趨勢、Top 10 發現(只有規則、嚴重度、筆數、時間) |
| GET | `/api/netops/nas/heatmap` | `netops.nas.read` | — | `granularity` 必填(格式同 PA / AD 熱力圖)、`metric` = `all` / `auth` / `file` / `config` / `backup` / `delete` / `rename`、`date`、`weeks` 1–13(預設 4);日視圖超過 1 年回 422 `NETOPS_HEATMAP_OUT_OF_RETENTION` |
| GET | `/api/netops/nas/events` | `netops.nas-log.read` | `meta` | 驗證 / 組態 / 備份 / 系統事件分頁(`pageSize` ≤ 100);篩選 `from`、`to`、`host`、`category`、`action`、`protocol`、`account`、`ip`、`target`、`result`、`q` |
| GET | `/api/netops/nas/file-ops` | `netops.nas-log.read` | `meta` | 檔案操作明細分頁;篩選 `from`、`to`、`host`、`action`、`account`、`ip`、`share`、`sensitive`(0 / 1)、`ext`、`q`。`fileSizeBytes` 為 -1 表示 DSM 未提供大小 |
| GET | `/api/netops/nas/file-activities` | `netops.nas-log.read` | `meta` | 由 5 分鐘彙總排行:帳號 × 來源 IP × 共用資料夾 × 動作;`sort` = `count` / `uniqPaths` / `extChanged` |
| GET | `/api/netops/nas/events/export` | `netops.nas-log.read` | `meta` | CSV(UTF-8 BOM,`= + - @` 等開頭的文字欄位加前置 `'`);`dataset` = `events`(預設)/ `file-ops`。超過 5,000 筆或 6 秒回 202 轉工作模式(§1.1、D6);超過 50,000 筆回 422 `NETOPS_EXPORT_TOO_LARGE` |
| GET | `/api/netops/nas/events/exports/{id}` | `netops.nas-log.read` | `meta` | 匯出工作狀態;完成後 `?download=true` 回 CSV。只有建立者可查,別人的或已逾期回 404 `NETOPS_JOB_NOT_FOUND` |
| DELETE | `/api/netops/nas/events/exports/{id}` | `netops.nas-log.read` | — | 取消匯出工作;不存在或已逾期亦回 204(冪等) |
| GET | `/api/netops/nas/findings` | `netops.nas-log.read` | `meta` | 查詢時計算的發現與 30 條規則目錄(`rules`,含 `effectiveStatus`、`statusLabel`);`hours` 1–168(預設 24)或 `from` / `to`,可篩 `severity`、`category`、`rule`、`includeInfo` |
| GET | `/api/netops/nas/findings/{key}` | `netops.nas-log.read` | `meta` | 單筆發現與最多 100 筆證據。**`key` 會隨時間窗滑動而改變**,找不到回 404 `NETOPS_NAS_FINDING_NOT_FOUND`,前端應提示重新整理清單 |
| GET | `/api/netops/nas/insight` | `netops.nas-log.read` | `meta` | NAS 分析儀表板唯讀彙總:`hours` 1–168(預設 24)或自訂 `from` / `to`(最長 31 天),選填 `tab` = `all`(預設)/ `files` / `ransomware` / `access` / `quality`。含檔案操作趨勢與 Top 10 帳號 / 即時 AD 部門(D50 ① 不快取)/ 共用資料夾、勒索軟體改副檔名趨勢與 `.tmp` 互換區分、共用資料夾存取 / 來源 IP 對照 / 登入失敗 / 外部網域帳號、發現分布 / 每小時接收量 / 主機與全域累計丟棄狀態(無時間序列)。單區塊失敗僅該區塊標 `dataComplete: false`;超過保留期標示 `coverage.earliestAt` 與 `exceededRetention` 不補 0;單支 < 10 秒(D6)。**新路由部署後須至 GigaItApp 發佈 Gateway 草稿,否則測試區回 404** |
| GET | `/api/netops/nas/settings` | `netops.nas-log.read` | — | `nas/config.json`、`version`、清單設定狀態、`ruleCatalog`、最近 20 份歷史;尚未建立時 `version: 0`、`source: "default"` |
| PUT | `/api/netops/nas/settings` | `netops.nas-settings.write` | `body` | 整份更新,須帶目前 `version`;不符回 409 `NETOPS_NAS_SETTINGS_VERSION_CONFLICT`(`details.currentVersion`)。`clockSkewSec` 0–600(預設 120)、`adCorrelationEnabled` 與 `fileLogSilentEnabled` 預設 `false` |

- **資料完整性**:以 `dataComplete === false` 判斷。規則輸入超過查詢上限時只計算較新的部分並設 `dataComplete: false`。AD 對應關閉時,NA-1 ~ NA-3 的發現仍是 `dataComplete: true`,但 `incompleteReasons` 會附一筆說明。
- **`stale`**:規則計算逾時(8 秒)時,回同時間長度、同設定版本且 5 分鐘內的最近一次結果並標 `stale: true`、`dataComplete: false`;沒有可用結果回 503。
- **規則狀態**:`effectiveStatus` 為 `active` / `degraded` / `disabled` / `disabled-unset` / `pending-sample` / `no-source`;顯示文字用 `statusLabel`(例如 NA-1 ~ NA-3 是 `active` 但標示「部分啟用(AD 對應待實測)」)。
- **AI 摘要（`POST /api/netops/ai/explanations`）**：`kind: 'nas-insight'` 支援 `hours` 或自訂 `from` / `to` 範圍；`kind: 'nas-finding'` 針對單筆發現分析。兩者嚴格維持白名單（僅送彙總、共用資料夾名、副檔名與規則摘要，不送檔案路徑、檔名與日誌原文）。
- **錯誤代碼**:403 `NETOPS_NAS_SETTINGS_AUTHOR_UNKNOWN`、404 `NETOPS_NAS_FINDING_NOT_FOUND` / `NETOPS_JOB_NOT_FOUND`、409 `NETOPS_NAS_SETTINGS_VERSION_CONFLICT`、422 `NETOPS_EXPORT_TOO_LARGE` / `NETOPS_HEATMAP_OUT_OF_RETENTION`、503 `NETOPS_CLICKHOUSE_UNAVAILABLE`。
