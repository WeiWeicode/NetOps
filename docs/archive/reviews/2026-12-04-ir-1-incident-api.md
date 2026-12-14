# 審查紀錄:IR-1 事件單後端(MR !225)

> 來源:MR !225 留言(Claude)。


**結論:需修改後再合併**(2 項必改、2 項應改,另 1 項合併前實測)。

### 做得好的地方
- 分層清楚:routes 只做驗證與權限宣告,service 做狀態機,SQL 全在 `infra/db/incidents.ts`;全部參數化(`input()`),沒有字串拼接值。
- 取號 `UPDLOCK, HOLDLOCK` + 交易;`update` 以 `row_ver` 做樂觀鎖;建單 / 加紀錄 / 加證據各自一個交易。
- 狀態轉換、結案必填說明與原因、重開必填原因、第一筆 action 自動轉 investigating,和企劃 §3.5 一致;沒有刪除 API;操作者只取 `req.identity`。
- 單筆證據 256 KB(`Buffer.byteLength`)、log 200 筆上限;資料庫未設定 / 連不上回 424。

### 必改

**M1 證據 `link` 沒有限制格式(XSS / 外部轉址)**
`validateEvidence` 只檢查長度。企劃 §3.3 的 `link` 是「回原頁面的前端路由 + query」,IR-2 會把它做成可點的連結;若存進 `javascript:alert(1)` 或 `//evil.example`,點下去就出事。請在後端限制:必須以單一 `/` 開頭(NetOps SPA 內路徑,例 `/firewall/search?...`),不可含 `://`、不可以 `//` 或 `\` 開頭、不可含控制字元;不符回 400 `VALIDATION_FAILED`。加單元測試(`javascript:`、`//host`、`https://…` 都要被拒)。

**M2 AD `message` 可經巢狀物件繞過白名單(企劃 §3.4)**
`pickAllowed` 只看第一層 key,值原樣保留:`stats`、`query` 是頂層允許欄位,`{ stats: { message: '…' } }` 會整包存進去;列內允許欄位的值若是物件(例 `account: { message: '…' }`)也會保留。請改成:
1. 列(`logs` / `events`)內的值只接受字串、數字、布林、null,其他丟棄;
2. `query`、`stats` 遞迴清理,只留基本型別,並一律刪除名為 `message`(不分大小寫)的欄位,限制深度(例 3 層);
3. 單元測試:AD 證據在 `stats`、`query`、列欄位巢狀放 `message`,存下來的 `data` 都不含。

### 應改

**S1 `addEvidence` 合併 `sources` / 發生期間會互蓋**
service 先在交易外 `getByCode` 讀出 `sources`、`occurredFrom/To` 算好合併值,再交給 store 直接 `UPDATE`。兩個人同時加不同來源的證據,後寫的會把先寫的 `sources` 蓋掉。請在 store 的交易內先 `SELECT … WITH (UPDLOCK) WHERE id = @id` 讀目前值再合併(或用 `incident_evidence` 的 `DISTINCT source`、`MIN(event_from)`、`MAX(event_to)` 在 SQL 內算)。

**S2 輸入驗證補齊(避免 DB 截斷錯誤變 500)**
- `evidence[].eventFrom/eventTo` 目前沒驗格式,不合法字串會變成 `Invalid Date` 寫進 DB;請用 `parseDateOpt` 驗證。
- `assignee.emp` ≤ 20、`assignee.name` ≤ 50;`actor.name` 超過 50 字截斷(Gateway 給的姓名理論上很短,但不要讓 DB 報錯)。
- `entries` 的 `meta` 由前端任意傳入、沒有大小限制:建議前端傳入的 `meta` 拿掉(系統產生的 meta 照舊),或限制序列化後 ≤ 4 KB。
- `list` / `timeline` 的 `source` 篩選用 `listIncidentSources()` 驗證。

### 合併前實測(需求方開發機,我會帶操作)
`incident.int.test.ts`(10 筆並行取號、實機 `ROWVERSION` 409、`open-by-key`、自動轉 investigating、日曆 `threatCount: null`)還沒在 SQL Server 跑過。修正後請在 `feature/ir-1-incident-api` 上跑 `npm run test:db-int`(`giganexus_gw_poc_test`),結果寫進測試報告再合併。

### 建議(不擋合併)
1. PA `keysOf` 把 `dst` / `dstIp` 也當成關鍵對象;內部伺服器(例如 DC、檔案伺服器)會出現在大量不相關的事件裡,`open-by-key` 會一直跳出「同來源未結案」。可考慮 `dst` 只在外部 IP 時才加,或在 IR-4 標記對話框只用 `src` 查。
2. `q` 關鍵字的 `%`、`_`、`[` 會被當萬用字元(已參數化,不是注入),可用 `ESCAPE` 處理。
3. `stats` 權限暫用 `netops.incident.read` 可以接受(IR-5 時 admin / viewer 都有);RP-2 由 service 內部呼叫即可,不需要開第二個權限。
