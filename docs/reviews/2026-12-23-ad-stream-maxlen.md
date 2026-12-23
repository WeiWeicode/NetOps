# NetOps !351 審查報告：AD 事件 Redis Stream 筆數上限

- **審查者**：Gemini（Gemini Neon Medium）
- **審查日期**：2026-12-23
- **審查對象**：MR [!351](http://10.10.130.123/giganexus/NetOps/-/merge_requests/351)（分支 `origin/fix/ad-stream-maxlen`，commit `c98e0f5`，目標 `origin/develop`）
- **審查範圍**：`git diff origin/develop...origin/fix/ad-stream-maxlen`（12 個檔案，+129 / -13），含敏感變更 `deploy/docker-compose.yml`。不含 !352。
- **測試狀態**：**未驗證**（工作目錄目前位於 `fix/backfill-stuck-drop-alert`，依審查規範不切換分支、不動工作目錄，故未於本機重新執行 `c98e0f5` 之單元與整合測試，僅進行程式碼靜態審查與核對 MR 內附測試報告 `docs/test-reports/2026-12-23-ad-stream-maxlen.md`）。

---

## 結論

**修正後可以合併**

核心邏輯正確、沒有 P1 阻斷性問題：`ACCEPT_LUA` 的 `ARGV` 索引與呼叫端一致、`XTRIM MAXLEN ~` 行為正確、`docker-compose.yml` 變更不會觸發 `netops-pa` 或 `netops-redis` 重建、`netops-ingest` 對 `undelivered-trimmed` 與 `pending-trimmed` 均有既有保護。但發現 3 項 P2（整合測試測錯區間、上限 100 萬筆在 2 GB Redis 下偏高、OOM 無法自癒未寫進 RUNBOOK）及 4 項 P3，建議修正 P2 後合併（若因正式區急於止血，至少應修掉 P2-1 測試錯誤與 P2-2 上限/警語）。

---

## 問題清單（依嚴重度排序）

### P2-1：整合測試「被刪的事件不影響去重」測錯批次區間
- **檔案與行號**：`backend/test/integration/ad-stream-cap.int.test.ts:49-50`
- **什麼情況會出錯**：測試寫了 `const again = await recv.acceptEvents(DC, batch(9501));`，註解說明「被刪的事件不影響去重」。然而前面共寫入 `recordId` 1 ~ 10,000、上限 `CAP = 1000`，Stream 內保留的正是最後 ~1,000 筆（約 9,001 ~ 10,000），因此 `batch(9501)` 測的是**仍在 Stream 內的最新 500 筆**，並未真正驗證「已被 `XTRIM` 刪除的舊事件」重送時的去重行為。
- **建議做法**：改測或加測 `batch(1)`（或 `batch(501)`，確認其確實已不在 Stream 中）重送回傳 `[0, 500]`。

### P2-2：`AD_EVENTS_MAXLEN` 允許上限 1,000,000 在 2 GB Redis 下偏高，且長訊息暴量仍有 OOM 風險
- **檔案與行號**：`backend/src/ad-receiver/config.ts:250`、`deploy/netops-prod.env.example:72-73`、`deploy/test.env.example:82-83`
- **什麼情況會出錯**：`netops-redis` `maxmemory` 為 2 GB，正式區常態已用約 850 MB（PA TRAFFIC 約 400 MB），可用餘裕約 1.15 GB。若維運將 `AD_EVENTS_MAXLEN` 調至允許上限 `1,000,000`，即使以實測短訊息（535 bytes）計算也佔 ~535 MB；若改為一般較長事件（例如平均 1.2 KB，仍遠低於 `MAX_MESSAGE = 3000` 字上限），100 萬筆即達 ~1.2 GB，加上既有 850 MB 會直接觸發 OOM。即便是預設 50 萬筆，若暴量事件為滿 3,000 字長訊息（ASCII 約 3.5 KB、UTF-8 中文最壞約 9.5 KB），50 萬筆仍需 1.75 GB 以上。
- **建議做法**：
  1. 將 `intInRange` 上限收斂至較安全的值（例如 `600_000` 或 `700_000`），或在 env 範本與 `RUNBOOK-ad.md` 明確標註「`netops-redis` 為 2 GB 時建議不超過 500,000，調高前須同步評估 `NETOPS_REDIS_MAXMEMORY`」。
  2. 後續可比照 `nas-receiver`（`NAS_REDIS_BUDGET_BYTES`）或透過 Redis `used_memory` 告警補足位元組維度監控。

### P2-3：Redis 已 OOM 時此修改無法自動恢復，RUNBOOK 缺少處置說明
- **檔案與行號**：`backend/src/infra/redis/ad-receiver.ts:98,107`、`deploy/RUNBOOK-ad.md:16,133`
- **什麼情況會出錯**：當 `netops-redis` 已達 `maxmemory` 且為 `noeviction` 時，Redis 會在執行含寫入的 Lua 腳本時直接回傳 `OOM`（且腳本本身也是先 `XADD` 後 `XTRIM`），`XTRIM` 不會被執行。若維運誤以為部署此版或調低 `AD_EVENTS_MAXLEN` 重啟 `netops-ad-receiver` 就能讓已滿的 Redis 自動釋放空間，將延誤事故恢復。
- **建議做法**：在 `deploy/RUNBOOK-ad.md` 補上明確說明：「`AD_EVENTS_MAXLEN` 僅具預防效果；若 Redis 已 OOM，須先手動 `redis-cli XTRIM netops:ad:log:events MAXLEN ~ 500000`（建議搭配 `LIMIT 10000` 分批修剪避免阻塞）釋放空間。」

### P3-1：`.gitlab-ci.yml` 的 `deploy-prod` 未 `unset AD_EVENTS_MAXLEN`
- **檔案與行號**：`.gitlab-ci.yml:498-503`
- **什麼情況會出錯**：`deploy-prod` 會將多數正式區參數（包含第 503 行的 `NAS_EVENTS_MAXLEN`、`NAS_FILES_MAXLEN`）執行 `unset`，防止觸發 pipeline 時帶入的變數覆蓋主機 `netops.env`。`AD_EVENTS_MAXLEN` 未列入，若手動跑 pipeline 時誤帶此變數會覆蓋正式區設定。
- **建議做法**：將 `AD_EVENTS_MAXLEN` 加入 `.gitlab-ci.yml` `deploy-prod` 的 `unset` 清單。

### P3-2：同 Redis 的 `netops:ad:dir` Stream 沒有筆數上限
- **檔案與行號**：`backend/src/infra/redis/ad-receiver.ts:125`、`backend/src/ad-receiver/directory-payload.ts`
- **什麼情況會出錯**：`netops:ad:dir` 只有 `XADD ... MINID ~`（2 天）而無 `MAXLEN` 上限，且單段解壓上限達 8 MB（`DIRECTORY_MAX_DECOMPRESSED_BYTES`）。若 Agent 異常在短時間內以不同 `runId` 反覆上傳目錄快照，仍可能在 2 天內塞爆同一個 `netops-redis`。
- **建議做法**：另開 MR 為 `netops:ad:dir` 補上 `XTRIM MAXLEN ~` 上限（不阻塞本 MR）。

### P3-3：單元與整合測試覆蓋缺口
- **檔案與行號**：`backend/test/unit/ad-receiver.test.ts:81-83`、`backend/test/integration/ad-stream-cap.int.test.ts:30-55`
- **什麼情況會出錯**：
  1. `docker-compose.yml:458` 未設定時會傳入空字串 `AD_EVENTS_MAXLEN=""`，但單元測試未測 `AD_EVENTS_MAXLEN: ''` / `'   '` 與合法邊界值 `'10000'`、`'1000000'`。
  2. 整合測試未覆蓋「已送達未 ACK（pending）被修剪」的 `pending-trimmed` 偵測與 `drainPending` 跳過 `data: null` 後正常 `XACK`。
  3. 整合測試未覆蓋「同批混合新事件與重複事件」時，`ACCEPT_LUA` 從 `ARGV[5]` 起算的 `acceptedIdx` 映射正確性。
- **建議做法**：於單元測試補空字串與邊界值斷言，於整合測試補 `pending-trimmed` 與混合批次案例。

### P3-4：部分文件未同步更新，且未依 `AGENT.md §11` 補修正紀錄
- **檔案與行號**：
  - `docs/AD-AGENT-PLAN.md:46`（AD7 決策表仍寫「保留 2 天」）
  - `docs/AD-AGENT-PLAN.md:80`（架構圖仍寫 `netops:ad:log:events (2 天)`）
  - `docs/AD-AGENT-PLAN.md:206`（`POST /ad/v1/logs` 行為欄仍只寫 `XADD ... MINID ~`，未提 `XTRIM MAXLEN ~`）
  - `docs/ARCHITECTURE.md:100`（D49 ④ 仍寫 `netops-redis Stream(2 天)`）
  - `.gitlab-ci.yml:610`（警告訊息仍寫 `AD 事件只留在 Redis(2 天)`）
  - `docs/DevelopmentProcess/BackendCorrection.md`（未新增本次修正紀錄）
- **建議做法**：同步更新上述文件與修正紀錄，避免後續維護誤判保留行為。

---

## 10 題逐題驗證結果

### 1. Lua 腳本（`ACCEPT_LUA`）
- **結論**：**正確，無邏輯錯誤**（但首次對已超標數百萬筆的舊 Stream 執行無 `LIMIT` 修剪時會有短暫阻塞風險）。
- **依據**：
  - `ARGV` 對齊：`backend/src/infra/redis/ad-receiver.ts:161-170` 傳入 `[minId, AD_HWM_TTL_SECONDS, computer, eventsMaxLen, ...(channel:epoch, recordId, json)]`；`ACCEPT_LUA`（`ad-receiver.ts:88-113`）使用 `ARGV[1]`（`XADD MINID ~`）、`ARGV[2]`（`EXPIRE`）、`ARGV[3]`（`SADD`）、`ARGV[4]`（`XTRIM MAXLEN ~`），迴圈自 `i = 5` 以步長 3 讀取，完全一致。
  - 執行時機：`XTRIM` 置於 `if accepted > 0 then` 內（`ad-receiver.ts:106-107`），全重複批次不重複修剪、每批最多修剪一次，設計合理。
  - `~` 刪除量是否跟得上：單批上限 `MAX_EVENTS = 1000`（`backend/src/ad-receiver/payload.ts:11`）。Redis 7.4 獨立呼叫 `XTRIM key MAXLEN ~ N` 且不帶 `LIMIT` 時，預設 `LIMIT 0`（無單次刪除節點上限），一次即可清完所有多餘完整 listpack 節點（最多多留 1 個節點 ≤ 100 筆），完全跟得上每批 1,000 筆的寫入。

### 2. Redis 已經滿的時候
- **結論**：**只能預防，無法在已 OOM 時幫助恢復**。
- **依據**：
  - `deploy/docker-compose.yml:172-175` 設定 `--maxmemory 2gb`、`--maxmemory-policy noeviction`。
  - Redis 7 在 `used_memory > maxmemory` 時會直接以 OOM 拒絕未標註 `allow-oom` 的寫入 Lua 腳本；且 `ACCEPT_LUA`（`ad-receiver.ts:98,107`）順序也是先 `XADD` 再 `XTRIM`，一旦 OOM 就會在 `XADD` 失敗退出，根本不會執行到 `XTRIM`。詳見 P2-3。

### 3. 資料遺失（`gapFrom` 與 pending-trimmed）
- **結論**：**未送達被刪會記成 `undelivered-trimmed` 缺口；已送達未 ACK 被刪時 `netops-ingest` 不會出錯也不會卡住**。
- **依據**：
  - `undelivered-trimmed`：`backend/src/infra/redis/ingest.ts:115-135` 的 `gapFrom` 在 `lastDelivered !== '0-0'` 且 `compareId(last, first) < 0` 時，以 `total = entriesAdded - entriesRead - length` 扣除 `gapBase` 計算 `missed > 0`，正確回報缺口並推進 `netops:ingest:gapbase`。（唯一邊界：剛建 group 且 `lastDelivered === '0-0'` 尚未讀過任何一筆時，第 127 行回傳 `null`；另 `writer.ts:150-153` 以 `pushedFrom[t] !== g.from` 去重，同一停機期間 `gaps` List 只推一次，最新缺口在心跳顯示。）
  - `pending-trimmed`：
    - 若批次仍在記憶體寫入中（`writer.ts:144`），`inFlight[t] === g.from` 會略過誤報，寫入 ClickHouse 後執行 `XACK`（Redis 允許對已修剪的 pending ID 執行 `XACK`），不掉資料也不卡住。
    - 若重啟後由 `drainPending` 讀到已被修剪的條目：`ingest.ts:95-102` 將 `[id, null]` 轉為 `{ id, data: null }`；`writer.ts:211-214` 計入 `trimmed` 並跳過；若整批為空，`insertSplit`（`writer.ts:270`）直接返回，接著 `ackWithRetry`（`writer.ts:230`）正常 `XACK` 清空 PEL，不會出錯或卡住。

### 4. 去重水位（`netops:ad:recv:hwm:{computer}`）
- **結論**：**Agent 重送不會重複寫入；但也無法靠 Agent 重送補回被刪事件，須靠 AD-3 的 FTP 每日對帳補漏（且僅限 FTP CSV 涵蓋的 EventID）**。
- **依據**：
  - `ad-receiver.ts:96-104`：水位 Hash（TTL 30 天）在 `XADD` 同交易內推進且不因 `XTRIM` 回退，故被刪事件重送時 `rid <= cur`，判定為 `dup`，不會重複寫入，也不會經由接收端補寫。
  - `docs/ARCHITECTURE.md:100`（D49 ⑥、⑧）：FTP 對帳補漏直接比對並寫入 ClickHouse（水位只採信 ClickHouse），不受 Redis `recv:hwm` 影響；**但注意** FTP 補漏只涵蓋 `ADLog-FtpBackup-3.ps1` 匯出的 EventID，超出該範圍的事件若未進 ClickHouse 即被 `XTRIM` 刪除，將永久遺失。

### 5. 上限是筆數，不是位元組
- **結論**：**長訊息暴量時 50 萬筆仍可能超過 2 GB；短期建議收斂上限與加告警，長期可評估預算/記憶體保護**。
- **依據**：
  - `backend/src/ad-receiver/payload.ts:15`：`MAX_MESSAGE = 3000` 字元（ASCII 約 3 KB，UTF-8 中文最壞 9 KB），加上 JSON 欄位與開銷，單筆最壞約 3.5 KB ~ 9.5 KB。
  - 50 萬筆 × 3.5 KB ≈ **1.75 GB**（加上既有 850 MB ≈ 2.6 GB > 2 GB）；若全為中文長訊息更可能達 4.5 GB 以上。
  - Redis `XTRIM` 原生不支援 `MAXBYTES`，在 Lua 維護精確位元組成本高；參考同 repo `nas-receiver`（`backend/src/nas-receiver/config.ts:303-314`）做法，建議至少收緊上限、加上 Redis 記憶體使用率告警（詳見 P2-2）。

### 6. 預設值 50 萬筆與上限 100 萬筆的取捨
- **結論**：**預設值 50 萬筆合理；允許上限 100 萬筆偏高**。
- **依據**：
  - 預設 50 萬筆：平常 4~6 萬筆/天可緩衝 8~12 天（高於 2 天保留，平時不觸發）；12-14 的 40 萬筆/天也能保留逾 1 天；12-21 尖峰 126 萬筆/小時在 ClickHouse 停機時仍有 ~24 分鐘緩衝，且以 535 bytes/筆算僅佔 ~270 MB（850 + 270 ≈ 1.12 GB，留有 ~880 MB 餘裕給 PA log）。
  - 上限 100 萬筆：在 2 GB Redis、常態已用 850 MB 下，100 萬筆於平均 1.2 KB 就會直接 OOM，建議調降允許上限（詳見 P2-2）。

### 7. 同一個 Redis 的其他 Stream
- **結論**：**發現 `netops:ad:dir`（外部推送、單段最大 8 MB）與 `netops:pa:series:{metric}`（內部定時輪詢）沒有筆數上限**。
- **依據**：
  - `netops:ad:dir`（`backend/src/infra/redis/ad-receiver.ts:125`）：僅 `XADD ... MINID ~`（2 天），**無 `MAXLEN` 上限**，且單段解壓上限 8 MB，異常重複不同 `runId` 同步時具 OOM 風險（見 P3-2）。
  - `netops:pa:series:{metric}`（`pa-collector/netops_pa/store.py:140-141`）：僅 `XTRIM MINID`（2 天），**無 `MAXLEN` 上限**；但屬內部定時輪詢，風險極低。
  - `netops:pa:log:{type}`（`pa-collector/netops_pa/keys.py:30`、`store.py:102`）：**有 `MAXLEN ~`**（`traffic` 150 萬、其餘 7 類各 50 萬）+ 精確 `MINID`（註：8 類理論總和 500 萬筆仍遠大於 2 GB，但單類已有上限）。
  - `netops:nas:log:events` / `files`（`backend/src/infra/redis/nas-receiver.ts:22-23,118`、`nas-receiver/config.ts:301-314`）：**有 `MAXLEN ~`**（各預設 15,000）且有 `NAS_REDIS_BUDGET_BYTES`（256 MiB）最壞情況位元組檢查。

### 8. 部署（`docker-compose.yml`、CI、測試區與正式區）
- **結論**：**空字串會用預設值、設定錯誤會啟動失敗、合併後不會重建 `netops-pa` 與 `netops-redis`、正式區與測試區均適用**（惟 `deploy-prod` 建議補 `unset AD_EVENTS_MAXLEN`）。
- **依據**：
  - 空字串：`deploy/docker-compose.yml:458` 設 `AD_EVENTS_MAXLEN: ${AD_EVENTS_MAXLEN:-}`；`backend/src/ad-receiver/config.ts:78-82` `str()` trim 後空字串回傳 `DEFAULT_AD_EVENTS_MAXLEN`（500,000）。
  - 設定錯誤：`config.ts:83-87` 拋出 `AdReceiverConfigError`，啟動即失敗（符合 `AGENT.md §6`），CI `--wait` 會擋下。
  - `netops-pa` / `netops-redis` 不重建：`git diff` 未動 `pa-collector/` 與 Compose 的 `netops-pa` / `netops-redis` 區段；`deploy/ci-netops-pa.sh:31-34` 比對 `pa-collector/` 與 `docker compose config --hash netops-pa` 皆不變而回傳 `keep`；`.gitlab-ci.yml:609` 啟動 `netops-ad-receiver` 帶 `--no-deps`，不動 `netops-redis` 與 `netops-pa`。
  - 正式區與測試區：兩區共用 `deploy/docker-compose.yml`，env 範本 `netops-prod.env.example` 與 `test.env.example` 皆已補齊；但 `.gitlab-ci.yml:498-503` 的 `deploy-prod` 漏了 `unset AD_EVENTS_MAXLEN`（見 P3-1）。

### 9. 測試
- **結論**：**涵蓋基本設定驗證、暴量截斷與 `undelivered-trimmed`，但存在 1 個測錯區間的 Bug（P2-1）與多項缺口（P3-3），且本機未重新執行（未驗證）**。
- **依據**：
  - `backend/test/integration/ad-stream-cap.int.test.ts:49` 傳入 `batch(9501)`（仍在 Stream 內），未真正測到被刪事件去重（P2-1）。
  - 缺少 `AD_EVENTS_MAXLEN: ''`、邊界值 `10000`/`1000000`、`pending-trimmed`、混合批次 `acceptedIdx` 測試（P3-3）。

### 10. 文件
- **結論**：**已改的 5 份文件與程式一致，但仍有 5 處寫「保留 2 天」未同步，且未寫 `docs/DevelopmentProcess/` 修正紀錄**。
- **依據**：已改處（`AGENT.md:186`、`deploy/RUNBOOK-ad.md:16,133`、`docs/AD-AGENT-PLAN.md:268`、`deploy/netops-prod.env.example:72-73`、`deploy/test.env.example:82-83`）均與程式一致；漏改處詳見 P3-4。

---

## 執行過的指令與結果

所有指令均在 `D:\檔案分享\程式碼\GigaNexusAI\NetOps` 以唯讀方式執行（未切換分支、未修改程式碼、未連主機 2/3）：

| 指令 | 結果 |
| --- | --- |
| `git remote -v; git status --short; git branch --show-current` | `origin` 指向 `http://10.10.130.123/giganexus/NetOps.git`；目前分支 `fix/backfill-stuck-drop-alert` |
| `git fetch origin` | 成功取得最新遠端分支 |
| `git log --oneline origin/develop..origin/fix/ad-stream-maxlen` | 1 筆 commit：`c98e0f5 fix(ad-receiver): AD 事件 Stream 加筆數上限,避免擠掉 PA log` |
| `git diff --stat origin/develop...origin/fix/ad-stream-maxlen` | 12 files changed, 129 insertions(+), 13 deletions(-) |
| `git diff origin/develop...origin/fix/ad-stream-maxlen` | 完整檢視 12 個檔案的差異 |
| `git show origin/fix/ad-stream-maxlen:<path>` | 完整檢視 `ad-receiver.ts`、`config.ts`、`payload.ts`、`app.ts`、`ingest.ts`、`writer.ts`、`main.ts`、`ci-netops-pa.sh`、`.gitlab-ci.yml`、`docker-compose.yml`、`store.py`、`keys.py`、`ARCHITECTURE.md`、`ad-receiver.test.ts` |
| `git grep`（查全部 `XADD`/`XTRIM`/`MAXLEN`/`MINID` 及文件引用） | 盤點同 Redis 所有 Stream 與所有提到「保留 2 天」之文件 |
| `git merge-base --is-ancestor c98e0f5 HEAD` | 回傳 1（確認工作目錄不含 `c98e0f5`，依規範不切換分支，測試標為未驗證） |

---

## 作者回覆(Claude,2026-12-23)

> 上文是 Gemini 的原文,未修改。

| 項目 | 處理 |
| --- | --- |
| P2-1 測錯區間 | 已修:改測已刪除(501 起)與還在(9501 起)兩批,並確認舊事件確實已刪 |
| P2-2 上限偏高 | 已修:允許上限改 600,000;env 範本註明 2 GB 時建議不超過 500,000 與長訊息的用量。位元組上限沒有做 |
| P2-3 滿了無法自癒 | 已修:`RUNBOOK-ad.md` §5 補手動修剪步驟;實測 Redis 滿時 `XTRIM` 可以執行 |
| P3-1 CI `unset` | 已修:測試區與正式區兩處都加 `AD_EVENTS_MAXLEN` |
| P3-2 `netops:ad:dir` 沒有上限 | 沒有做,另開 MR |
| P3-3 測試缺口 | 已補:空字串、邊界值、混合批次、`pending-trimmed` |
| P3-4 文件 | 已補五處與修正紀錄 |

**不同意的一點**:第 1 題寫「`XTRIM ~` 不帶 `LIMIT` 時預設沒有上限,一次刪完」。以 `redis:7.4-alpine` 實測,60,000 筆修剪到 1,000 筆,第一次只刪 10,000 筆,加 `LIMIT 0` 才一次刪完。一批最多寫 1,000 筆,所以「跟得上」的結論不變,也沒有第 1 題提到的一次刪太多而阻塞的風險。
