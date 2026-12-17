# NetOps 群暉 NAS Syslog 解析對照表（NS-2）

> **依據**：`docs/NAS-SYSLOG-PLAN.md`（§1.2、§2.1、§2.4、§3.2、§3.4、§4、§5、§8、§11）、2026-12-15 主機 2 測試區實收 12 筆遮罩樣本（DSM 7.3.2-86009 Update 1，IETF RFC 5424，TCP + TLS）。
> **用途**：供 **NS-7**（`netops-ingest` 解析純函式 `parseNasSyslog()`、ClickHouse migration 與 Parquet 冷歸檔）實作對照。
> **樣本原則**：本文件內所有範例皆為**依實收格式用假值重寫**，不含任何真實員工帳號、真實用戶端 IP、真實業務檔案路徑或真實權杖；僅保留測試環境識別名稱 `GSMC-NAS`、`nas-test01`、`netops-test`。

---

## 1. 共通格式（RFC 5424 / IETF）

群暉 DSM 7.3.2 Log Center 設為 **IETF（RFC 5424）** 時，實收每筆 Syslog 結構如下：

```text
<PRI>1 TIMESTAMP HOSTNAME APP-NAME - - [synolog@6574 ...][meta sequenceId="N"] <BOM>MSG
```

| 區段 | 實測格式與規則 | 解析說明 |
| --- | --- | --- |
| `<PRI>` | 1–3 位整數（0–191）；實測一般事件 `<14>`（facility=1 user, severity=6 info）、登入失敗 `<12>`（facility=1, severity=4 warning） | `severity = pri & 0x07`、`facility = pri >> 3` |
| `VERSION` | 固定 `1` | RFC 5424 版本號 |
| `TIMESTAMP` | ISO 8601 含時區，例 `2026-12-15T10:00:00+08:00` | 轉為 `event_time`（`DateTime('Asia/Taipei')`）。**注意時間差（見 §7）** |
| `HOSTNAME` | `GSMC-NAS`（大寫、不含網域） | 存入 `host`（以接收端 `NAS_ALLOWED_HOSTS` 正規化名稱為準） |
| `APP-NAME` | 實測 3 種：`Connection`、`System`、`WinFileService` | 存入 `app`；亦作為接收端分流依據 |
| `PROCID` / `MSGID` | 皆為 `-` | 無資料 |
| `STRUCTURED-DATA` | 兩段連續（中間無空白）：`[synolog@6574 k="v" ...]` 與 `[meta sequenceId="123"]` | 參數值以雙引號包住，值內字元依 RFC 5424 §6.3.3 跳脫：`\"` → `"`、`\\` → `\`、`\]` → `]` |
| `MSG` | 緊接在 `STRUCTURED-DATA` 後的單一空白之後，**開頭帶有 UTF-8 BOM（`0xEF 0xBB 0xBF` / `\uFEFF`）** | 解析時必須先剝除開頭 `\uFEFF`；`System` 類別的 MSG 格式為 `<luser>:\t<event>`（含 Tab 字元） |

### 1.1 STRUCTURED-DATA 跳脫還原規則

實測 `[synolog@6574 ...]` 的參數值會將 `]`、`\`、`"` 跳脫為 `\]`、`\\`、`\"`：
- AD 帳號在 SD 中寫為 `luser="GSMCTW\\user01"`，還原後為 `GSMCTW\user01`（與 MSG 一致）。
- `event` 內的中括號結尾在 SD 中寫為 `User [user01\]`，還原後為 `User [user01]`。
- 解析 SD 參數時**必須使用狀態機線性掃描**（不可用回溯型正則或直接找 `]`），避免值內含 `\]` 或 `\"` 造成提前截斷或 ReDoS。

---

## 2. 機密與敏感欄位處理（NS-7 必守）

> **關鍵發現（2026-12-15 實測）**：DSM 網頁登入成功（`APP-NAME=Connection`、`event_id="0x0014"`）的 SD 參數 **`arg_5` 含有登入權杖（token）**。

1. **解析階段（`parseNasSyslog`）**：
   - 當 `event_id === "0x0014"` 時，**必須直接丟棄 `arg_5`**，絕不可存入 `nas_events` 任何欄位（含 `message`、`target`），也不可印在錯誤日誌或測試輸出。
   - **不可無條件遮罩所有事件的 `arg_5`**：在 `event_id === "0x0004"`（SMB 存取）中，`arg_5` 是協定名稱 `"CIFS"`，並非權杖；遮罩與丟棄必須以 `event_id === "0x0014"`（或未來發現其他含權杖的 `event_id`）為條件。
2. **Redis、正式區轉送測試區與 Parquet 冷歸檔（NS-5b / NS-7）**：
   - **現況風險**：`netops-nas-receiver` 目前將原始 `raw` 寫入 Redis Stream `netops:nas:log:events`（保留 2 天），且正式區在寫入 Redis 成功後會透過背景 TLS 佇列將 `raw` **原文轉送至測試區**（`server.ts` `mirror.enqueue({ host, raw })`、`NETOPS_NAS_MIRROR_ENABLED=1`）。若接收端未先遮罩，正式區 NAS 管理員的有效 DSM 登入權杖會原樣進入正式區 Redis、測試區 Redis，並傳至測試區 NS-7 的 ClickHouse / Parquet 流程。
   - **已實作（NS-5b，!331 合併，2026-12-15）**：`backend/src/nas-receiver/mask.ts` `maskNasRaw()` 在 `server.ts` 寫 Redis 與 `mirror.enqueue` 之前把 `[synolog@6574]` 同段 `event_id="0x0014"` 的 `arg_5` 值換成 `<redacted>`，其餘位元組不動；值未正常結尾時自 `arg_5="` 起遮到結尾（不依賴參數順序）。允許清單做法尚未採用（待需求方決定）。
   - **需求方 2026-12-15 決定（NS-5b）**：由接收端（`netops-nas-receiver`）在**寫入 Redis 與轉送測試區之前**即遮罩 DSM 登入成功（`event_id="0x0014"`）的 `arg_5` 權杖（建議採允許清單處理：`Connection` 僅 `0x0004` 保留 `arg_5`，其餘遮罩）。**正式區開啟轉送前必須先完成 NS-5b**。
   - **NS-7 縱深防禦（正式區與測試區皆適用）**：
     - 寫入 ClickHouse `message` 欄位時只寫入剝除 BOM 後的 `MSG`（或還原後的 `event` 文字），不含 `arg_1`–`arg_8` 原始 SD 參數，天然不含 `arg_5`。
     - 每日 Parquet 冷歸檔若包含原始 Syslog 欄位，寫出前**仍必須防禦性將 `event_id="0x0014"` 的 `arg_5="..."` 替換為 `arg_5="<redacted>"`**，確保權杖絕不進入正式區或測試區冷歸檔。

---

## 3. 訊息類型與欄位對照（對應規劃書 §4.2）

### 3.1 `Connection`（進入 `netops:nas:log:events` → `netops.nas_events`）

實測取得 3 種 `event_id`（`0x0015`、`0x0014`、`0x0004`），共通 SD 參數為 `event_id`、`synotype="Connection"`、`username`、`luser`、`event`、`arg_1`–`arg_7`（`0x0014` 至 `arg_8`）。

| `event_id` | 語意 | `category` | `action` | `protocol` | `result` | 欄位來源對照 |
| --- | --- | --- | --- | --- | --- | --- |
| `0x0015` | DSM 登入失敗 | `'auth'` | `'login_fail'` | `arg_4` 轉小寫 → `'dsm'` | `'failure'` | `account` ← `luser`（或 `arg_1`）；`src_ip` ← `arg_3`；`target` ← `''`；`message` ← 剝除 BOM 後的 `MSG`（`arg_2` 為 UID、`arg_7` 為驗證方式如 `password`） |
| `0x0014` | DSM 登入成功 | `'auth'` | `'login_ok'` | `arg_4` 轉小寫 → `'dsm'` | `'success'` | `account` ← `luser`（或 `arg_1`）；`src_ip` ← `arg_3`；`target` ← `''`；`message` ← 剝除 BOM 後的 `MSG`。**`arg_5`（權杖）必須丟棄**；`arg_6` 為 User-Agent、`arg_7` 為 2FA 狀態（`NO`）、`arg_8` 為驗證方式（`password`） |
| `0x0004` | SMB 存取共用資料夾 | `'auth'` | `'share_access'` | `arg_5="CIFS"` → `'smb'`（註 1） | `'success'` | `account` ← `luser`（或 `arg_1`）；`src_ip` ← `arg_3`；`target` ← `arg_7`（共用資料夾名稱）；`message` ← 剝除 BOM 後的 `MSG`（`arg_4` 為用戶端主機名或 IP、`arg_6` 為 SMB 版本如 `SMB3`/`SMB2.1`） |
| 其他未知 `event_id` | 尚未取得樣本的連線事件 | `'auth'` | `'other'` | 若有 `arg_4`/`arg_5` 依已知對照，否則 `''` | `''` | `account` ← `luser`；`src_ip` ← 合法 IP 才取，否則 `'::'`；`message` ← 剝除 BOM 後的 `MSG`（不帶 `arg_5`） |

> **註 1**：`0x0004` 的 `arg_5` 實測值為 `"CIFS"`、`arg_6` 為 `"SMB3"` 或 `"SMB2.1"`，對應規劃書 §4.2 `protocol` 枚舉 `'smb'`。

### 3.2 `System`（進入 `netops:nas:log:events` → `netops.nas_events`）

實測取得 1 種事件（修改使用者描述），SD 參數僅有 `synotype="System"`、`luser`、`event`（無 `event_id`、無 `src_ip`）；MSG 格式為 `<luser>:\t<event>`。

| 訊息樣式（`event` 還原後） | `category` | `action` | `protocol` | `result` | 欄位來源對照 |
| --- | --- | --- | --- | --- | --- |
| `The description of the user [<target>] was changed to [...].` | `'config'` | `'user_modify'` | `''` | `'success'` | `account` ← `luser`（執行異動的管理員）；`src_ip` ← `'::'`；`target` ← 從 `event` 中第一個 `[...]` 取出被修改的使用者名稱；`message` ← 剝除 BOM 後的 `MSG`（或 `event`） |
| 其他尚未對應的 `System` 訊息 | `'system'` | `'other'` | `''` | `''` | `account` ← `luser`（無則 `''`）；`src_ip` ← `'::'`；`target` ← `''`；`message` ← 剝除 BOM 後的 `MSG` |

### 3.3 `WinFileService`（進入 `netops:nas:log:files` → `netops.nas_file_ops`）

實測取得 `rename`（File 與 Folder）與 `delete`（File），SD 參數為具名欄位：`synotype="WinFileService"`、`ip`、`luser`、`event`、`isdir`、`fsize`、`fname`。

| SD 參數 | 實測值範例 | 對應 `nas_file_ops` 欄位 | 解析規則 |
| --- | --- | --- | --- |
| `synotype` / `APP-NAME` | `WinFileService` | `protocol` = `'smb'` | 固定對應 `'smb'` |
| `event` | `rename`、`delete` | `action` | 轉小寫；對應 `'delete' \| 'rename' \| 'move' \| 'write' \| 'create' \| 'read' \| 'other'` |
| `luser` | `nas-test01`、`GSMCTW\\user01` | `account` | 依 §4.1 帳號正規化規則處理 |
| `ip` | `192.0.2.10` | `src_ip` | 驗證為合法 IP 後存入 `IPv6`（IPv4 轉 `::ffff:...`），無效時 `'::'` |
| `fname` | `/SHARE01/a.txt -> /SHARE01/b.txt` 或 `/SHARE01/a.txt` | `share`、`path`、`path_to`、`ext`、`ext_to` | 依 §4.2 路徑拆分與副檔名規則處理 |
| `isdir` | `File`、`Folder` | （DDL 差異，見 §5） | 用於判斷是否萃取副檔名（`Folder` 不取 `ext` / `ext_to`） |
| `fsize` | `25 Bytes`、`1.49 KB`、`2.09 MB`、`NA` | （DDL 差異，見 §5） | 依 §4.3 檔案大小規則處理 |

---

## 4. 欄位正規化規則

### 4.1 AD 帳號與本機帳號正規化

1. 先對 SD 參數（`luser` / `username`）做 RFC 5424 跳脫還原（`\\` → `\`），去除前後空白。
2. 判斷帳號類型（`account_type`）：
   - **含反斜線 `\`**（例 `GSMCTW\user01`、`GSC\user02`）：
     - `account_type = 'ad'`
     - `account` 正規化為 **`DOMAIN\user`**（網域前綴轉大寫、帳號名轉小寫，例 `GSMCTW\user01`），與 NetOps AD 模組慣例一致。
   - **不含 `\` 且非空**（例 `nas-test01`、`testadmin`、`admin`）：
     - `account_type = 'local'`
     - `account` 轉小寫（例 `nas-test01`）。
   - **空字串或 `-`**：`account = ''`、`account_type = ''`。
3. `Connection` 實測中，本機帳號的 `arg_2` 為小型 UID（如 `1036`），AD 帳號的 `arg_2` 為大型 UID（如 `3460000000`）；此為佐證，但判定 `account_type` 一律以是否含網域前綴 `\` 為準（因 `WinFileService` 與 `System` 沒有 `arg_2`）。

### 4.2 檔案日誌 `fname` 拆分（`share`、`path`、`path_to`、`ext`、`ext_to`）

1. **非改名/移動事件（如 `delete`）**：
   - `fname` 為單一路徑，以 `/` 開頭（例 `/SHARE01/dir1/report01.xlsx`）。
   - `share` = 第一段目錄名（不含前導 `/`，例 `SHARE01`）。
   - `path` = `share` 之後的相對路徑（不含 `share` 與前導 `/`，例 `dir1/report01.xlsx`；若操作對象為共用資料夾根目錄本身則為 `''`）。
   - `path_to = ''`、`ext_to = ''`。
2. **改名/移動事件（`rename` / `move`，`fname` 格式為 `<舊全路徑> -> <新全路徑>`）**：
   - 每個完整路徑皆以 `/<share>/` 開頭，且 POSIX / SMB 檔名不可含 `/`，因此**切分分隔符應優先找 ` -> /`**（而非僅找 ` -> `）：
     - **一般情況（剛好出現 1 次 ` -> /`）**：左側為 `oldFull`，右側補回前導 `/` 為 `newFull`。即使檔名本身含 ` -> `（例 `/SHARE01/a -> b.txt -> /SHARE01/c.txt`），因檔名中的 ` -> ` 後面不是 `/`，仍可精準切分。
     - **極端情況（出現多次 ` -> /`）**：例如某資料夾名稱結尾剛好是 ` ->` 且其下檔案被改名（`/SHARE01/dir ->/a.txt -> /SHARE01/dir ->/b.txt`）。先取第一個 `/` 到第二個 `/` 間的 `/<share>/` 前綴，尋找所有 ` -> /<share>/` 切分點；若唯一即採用；若仍不唯一（跨共用資料夾或同名重複），取最接近字串中點的 ` -> /` 切分，避免崩潰。
     - **找不到 ` -> /`**：退回將整段視為 `oldFull`、`path_to = ''`（不丟棄整筆事件）。
   - `share` 取自 `oldFull` 第一段；`path` 為 `oldFull` 去除 `/<share>/`；`path_to` 為 `newFull` 去除 `/<share>/`（若跨共用資料夾則保留完整 `newFull` 以免遺失目的資料夾）。
   - **敏感共用資料夾判定（2026-12-15 需求方決定，MR !333 S2）**：`rename` / `move` 事件只要**來源共用資料夾（`share`）或目的共用資料夾（跨共用資料夾時取 `path_to` 第一段）任一方**在敏感共用資料夾清單內，即標記 `sensitive = 1`（例 `/Pub/a.docx -> /HR/a.docx` 移入敏感資料夾亦納入敏感明細與歸檔）。
3. **副檔名（`ext` / `ext_to`）**：
   - **僅當 `isdir === 'File'`** 時萃取；`isdir === 'Folder'` 一律設為 `''`（避免將資料夾名稱中的 `.` 如 `v1.2` 誤判為副檔名）。
   - 取檔名（最後一個 `/` 之後的片段）中最後一個 `.` 之後的字串轉小寫（不含 `.`，上限 16 字元）；若無 `.`、`.` 在開頭（如 `.env`）或 `.` 在結尾，則為 `''`。
   - 例：`report01.xlsx` → `xlsx`、`report01.tmp` → `tmp`、`report01.abcxyz` → `abcxyz`（Office 存檔暫存檔常見隨機副檔名）。

### 4.3 `fsize` 解析規則

實測 `fsize` 為 `"NA"`（資料夾）或 `"<數值> <單位>"`（例 `"25 Bytes"`、`"1.49 KB"`、`"2.09 MB"`）。
- 解析正規表達式（無回溯）：`/^(\d+(?:\.\d+)?)\s*(Bytes?|KB|MB|GB|TB)$/i`。
- 換算為位元組整數（1024 進位，四捨五入）：`Byte/Bytes = 1`、`KB = 1024`、`MB = 1024²`、`GB = 1024³`、`TB = 1024⁴`。
- `"NA"` 或無法辨識者記為 `-1`（`Int64 DEFAULT -1`）或保留原始字串（視 NS-7 DDL 決定）。

---

## 5. 與規劃書 §4.2 ClickHouse DDL 草稿的差異與建議（供 NS-7）

| 資料表 | 項目 | 規劃書 §4.2 現況 | 實收樣本差異 | NS-7 建議 |
| --- | --- | --- | --- | --- |
| `nas_events` | `event_id` | 無此欄位 | `Connection` 帶有 `event_id`（`0x0015` / `0x0014` / `0x0004`） | 建議新增 `event_id LowCardinality(String) DEFAULT ''`，方便日後補對應新事件或除錯 |
| `nas_events` | `sequence_id` | 無此欄位 | 每筆皆有 `[meta sequenceId="..."]` | 建議保留於解析結果（或新增 `seq_id UInt64 DEFAULT 0`），供 R4 觀察 NAS 重啟後是否歸零 |
| `nas_events` | `action` 枚舉 | 舉例 `login_ok` / `login_fail` | SMB `0x0004` 實為「存取共用資料夾」，而非單純登入 | 建議新增 `'share_access'` 與 `'user_modify'` 作為標準 `action` 值 |
| `nas_events` | `message` 上限與安全 | `String CODEC(ZSTD(3))`（上限 2,000 字） | `0x0014` SD 的 `arg_5` 含權杖，但 MSG 不含 | 只存剝除 BOM 的 MSG（截斷至 2,000 字），**嚴禁**將原始 SD 串進 `message` |
| `nas_file_ops` | `isdir` / `fsize` | 無此兩欄 | `WinFileService` 明確提供 `isdir`（File/Folder）與 `fsize` | 建議新增 `is_dir UInt8 DEFAULT 0` 與 `file_size_bytes Int64 DEFAULT -1`（`-1` 代表 `NA`），對勒索軟體與外洩（NF-1 ~ NF-6）研判很有幫助 |
| `nas_file_ops` | `received_at` | 僅 `nas_events` 有，`nas_file_ops` 無 | NAS 與主機 2 有約 32 秒時間差（R12） | 建議補上 `received_at DateTime64(3, 'Asia/Taipei')` 方便排查時間差與 ingest 延遲（成本極低） |
| `nas_file_ops` | `account_type` | 僅 `nas_events` 有，`nas_file_ops` 無 | 檔案日誌同樣混有本機與 AD 帳號 | 可維持精簡（由 `account` 含 `\` 判斷），或比照 `nas_events` 補 `account_type LowCardinality(String)` |

---

## 6. 四大類需求事件與偵測規則對照（NA / NF / NC / NB）

> **圖例**：
> - **有**：本次已取得實收 syslog 原文樣本（或屬接收統計衍生規則，不依賴特定新事件），可直接實作解析與規則。
> - **部分**：部分子情境有實收樣本，其餘子情境 DSM 不記錄或未取得樣本。
> - **沒有（DSM 不記錄，已實測）**：經實際觸發驗證 DSM 不產生日誌。
> - **沒有（未實測）**：本次未觸發或環境尚未開啟對應選項，尚未取得 syslog 原文樣本。
> - **沒有（不收集）**：需求方決定不開對應的日誌選項（NQ26，2026-12-16），不是待補樣本；規則目錄狀態為 `no-source`。
>
> **2026-12-16 同步**：依 NQ26（SMB 傳輸日誌只收 Move / Delete / Rename）與 NS-8（!335）實作、測試區驗收（!336）更新 §6.2、§6.3、§6.5。

### 6.1 類別 1：身分驗證與連線（NA-1 ~ NA-8）

| 規則 | 狀態 | 涵蓋與缺口說明 |
| --- | --- | --- |
| **NA-1** `NAS_BRUTE_FORCE_ACCOUNT` | **部分** | **有**：DSM 網頁登入失敗（`Connection` `0x0015`）。**沒有（DSM 不記錄，已實測）**：SMB 密碼錯誤（本機帳號實測不記錄，AD 帳號未測）。**沒有（未實測）**：SSH / FTP / WebDAV 登入失敗。 |
| **NA-2** `NAS_PASSWORD_SPRAY` | **部分** | 同 NA-1：DSM 網頁登入失敗（`0x0015`）含來源 IP（`arg_3`）與帳號（`luser`）可算；SMB 登入失敗 DSM 不記錄（已實測）；SSH 未實測。 |
| **NA-3** `NAS_FAIL_THEN_SUCCESS` | **部分** | **有**：DSM 登入失敗（`0x0015`）後接 DSM 登入成功（`0x0014`）或 SMB 存取（`0x0004`）。**缺口**：SMB 登入失敗無資料來源（已實測）。 |
| **NA-4** `NAS_AUTOBLOCK` | **沒有（未實測）** | DSM 自動封鎖已開啟（5 分鐘 10 次），但本次未觸發封鎖，未取得 syslog 原文樣本（亦未實測 SMB 失敗是否計入自動封鎖）。 |
| **NA-5** `NAS_ACCOUNT_LOCKED` | **沒有（未實測）** | NAS 端「帳號保護」目前未開啟（§2.0），未取得樣本。 |
| **NA-6** `NAS_ADMIN_LOGIN` | **部分** | **有**：DSM 成功登入（`0x0014`，含帳號、來源 IP、時間，配合管理員清單判斷）。**沒有（未實測）**：SSH 成功登入未取得樣本。 |
| **NA-7** `NAS_SSH_LOGIN` | **沒有（未實測）** | 本次未觸發 SSH 登入，未取得 syslog 原文樣本。 |
| **NA-8** `NAS_LOGIN_FROM_UNUSUAL_SOURCE` | **有** | DSM 成功登入（`0x0014`）與 SMB 存取（`0x0004`）皆含來源 IP（`arg_3`）與帳號，可與 VPN 位址池 / IP 對照表關聯。 |

**類別 1 遮罩範例（假值重寫，對應實收格式）**：

```text
# 1. DSM 登入失敗 (event_id="0x0015", NA-1 / NA-2 / NA-3)
<12>1 2026-12-15T10:00:00+08:00 GSMC-NAS Connection - - [synolog@6574 event_id="0x0015" synotype="Connection" username="nas-test01" luser="nas-test01" event="User [nas-test01\] from [192.0.2.10\] failed to sign in to [DSM\] via [password\] due to authorization failure." arg_1="nas-test01" arg_2="1036" arg_3="192.0.2.10" arg_4="DSM" arg_5="" arg_6="" arg_7="password"][meta sequenceId="101"] <BOM>User [nas-test01] from [192.0.2.10] failed to sign in to [DSM] via [password] due to authorization failure.

# 2. DSM 登入成功 (event_id="0x0014", NA-3 / NA-6 / NA-8; arg_5 實為權杖，解析時必丟棄)
<14>1 2026-12-15T10:00:05+08:00 GSMC-NAS Connection - - [synolog@6574 event_id="0x0014" synotype="Connection" username="nas-test01" luser="nas-test01" event="User [nas-test01\] from [192.0.2.10\] signed in to [DSM\] successfully via [password\]." arg_1="nas-test01" arg_2="1036" arg_3="192.0.2.10" arg_4="DSM" arg_5="<redacted>" arg_6="Mozilla/5.0 (Windows NT 10.0; Win64; x64)" arg_7="NO" arg_8="password"][meta sequenceId="102"] <BOM>User [nas-test01] from [192.0.2.10] signed in to [DSM] successfully via [password].

# 3. SMB 存取共用資料夾 — 本機帳號 (event_id="0x0004", NA-8)
<14>1 2026-12-15T10:01:00+08:00 GSMC-NAS Connection - - [synolog@6574 event_id="0x0004" synotype="Connection" username="nas-test01" luser="nas-test01" event="User [nas-test01\] from [HOST01(192.0.2.10)\] via [CIFS(SMB3)\] accessed shared folder [netops-test\]." arg_1="nas-test01" arg_2="1036" arg_3="192.0.2.10" arg_4="HOST01" arg_5="CIFS" arg_6="SMB3" arg_7="netops-test"][meta sequenceId="103"] <BOM>User [nas-test01] from [HOST01(192.0.2.10)] via [CIFS(SMB3)] accessed shared folder [netops-test].

# 4. SMB 存取共用資料夾 — AD 帳號 (event_id="0x0004", NA-8; SMB2.1 無主機名時 arg_4 等於 IP)
<14>1 2026-12-15T10:01:10+08:00 GSMC-NAS Connection - - [synolog@6574 event_id="0x0004" synotype="Connection" username="GSMCTW\\user01" luser="GSMCTW\\user01" event="User [GSMCTW\\user01\] from [192.0.2.11(192.0.2.11)\] via [CIFS(SMB2.1)\] accessed shared folder [SHARE01\]." arg_1="GSMCTW\\user01" arg_2="3460000000" arg_3="192.0.2.11" arg_4="192.0.2.11" arg_5="CIFS" arg_6="SMB2.1" arg_7="SHARE01"][meta sequenceId="104"] <BOM>User [GSMCTW\user01] from [192.0.2.11(192.0.2.11)] via [CIFS(SMB2.1)] accessed shared folder [SHARE01].
```

### 6.2 類別 2：檔案傳輸與操作（NF-1 ~ NF-7）

| 規則 | 狀態 | 涵蓋與缺口說明 |
| --- | --- | --- |
| **NF-1** `NAS_MASS_RENAME` | **有** | `WinFileService` `event="rename"`（含 File 與 Folder、可比對 `ext != ext_to`）與 `event="move"`（NQ26；測試區驗收以實際 138 筆同共用資料夾跨資料夾搬移確認解析，跨共用資料夾尚無樣本）。 |
| **NF-2** `NAS_MASS_DELETE` | **有** | `WinFileService` `event="delete"` 已取得本機與 AD 帳號實收樣本。 |
| **NF-3** `NAS_MASS_WRITE` | **沒有（不收集）** | NQ26：Write / Create 不開。 |
| **NF-4** `NAS_RANSOM_NOTE` | **沒有（不收集）** | NQ26：Create 不開，沒有建立檔名紀錄。 |
| **NF-5** `NAS_SENSITIVE_BULK_READ` | **沒有（不收集）** | NQ26：Read 不開。 |
| **NF-6** `NAS_OFF_HOURS_BULK` | **有** | 計 delete / rename / move；NQ26 後不含 read。 |
| **NF-7** `NAS_FILE_LOG_SILENT` | **有（預設停用）** | 統計衍生規則，不需額外事件格式。NQ26 後 30 分鐘沒有檔案日誌是常態，預設不執行（`fileLogSilentEnabled: false`）。 |

**類別 2 遮罩範例（假值重寫，對應實收格式）**：

```text
# 1. SMB 檔案改名 (event="rename", isdir="File", NF-1 / NF-6)
<14>1 2026-12-15T10:02:00+08:00 GSMC-NAS WinFileService - - [synolog@6574 synotype="WinFileService" ip="192.0.2.10" luser="nas-test01" event="rename" isdir="File" fsize="25 Bytes" fname="/netops-test/fake-a.txt -> /netops-test/fake-b.txt"][meta sequenceId="201"] <BOM>Event: rename, Path: /netops-test/fake-a.txt -> /netops-test/fake-b.txt, File/Folder: File, Size: 25 Bytes, User: nas-test01, IP: 192.0.2.10

# 2. SMB 檔案刪除 (event="delete", isdir="File", NF-2 / NF-6)
<14>1 2026-12-15T10:02:05+08:00 GSMC-NAS WinFileService - - [synolog@6574 synotype="WinFileService" ip="192.0.2.10" luser="GSMCTW\\user01" event="delete" isdir="File" fsize="1.49 KB" fname="/SHARE01/dir1/report01.tmp"][meta sequenceId="202"] <BOM>Event: delete, Path: /SHARE01/dir1/report01.tmp, File/Folder: File, Size: 1.49 KB, User: GSMCTW\user01, IP: 192.0.2.10

# 3. SMB 資料夾改名 (event="rename", isdir="Folder", fsize="NA", NF-1)
<14>1 2026-12-15T10:02:10+08:00 GSMC-NAS WinFileService - - [synolog@6574 synotype="WinFileService" ip="192.0.2.12" luser="GSMCTW\\user02" event="rename" isdir="Folder" fsize="NA" fname="/SHARE01/dir1/old-folder -> /SHARE01/dir1/new-folder"][meta sequenceId="203"] <BOM>Event: rename, Path: /SHARE01/dir1/old-folder -> /SHARE01/dir1/new-folder, File/Folder: Folder, Size: NA, User: GSMCTW\user02, IP: 192.0.2.12

# 4. SMB Office 存檔改副檔名 (event="rename", fsize 帶 MB 單位, NF-1)
<14>1 2026-12-15T10:02:15+08:00 GSMC-NAS WinFileService - - [synolog@6574 synotype="WinFileService" ip="192.0.2.10" luser="GSMCTW\\user01" event="rename" isdir="File" fsize="2.09 MB" fname="/SHARE01/dir1/report01.xlsx -> /SHARE01/dir1/report01.tmp"][meta sequenceId="204"] <BOM>Event: rename, Path: /SHARE01/dir1/report01.xlsx -> /SHARE01/dir1/report01.tmp, File/Folder: File, Size: 2.09 MB, User: GSMCTW\user01, IP: 192.0.2.10
```

### 6.3 類別 3：權限與組態異動（NC-1 ~ NC-8）

| 規則 | 狀態 | 涵蓋與缺口說明 |
| --- | --- | --- |
| **NC-1** `NAS_ADMIN_GROUP_CHANGE` | **沒有（未實測）** | 本次未觸發 administrators 群組異動，未取得樣本。 |
| **NC-2** `NAS_USER_CHANGE` | **部分** | **有**：修改使用者描述（`System` 實收樣本）。解析端目前只產生 `user_modify`（其餘為 `other`），規則也只判斷 `user_modify`。**沒有（未實測）**：新增本機使用者、改密碼、啟用/停用帳號（含內建 `admin`）未取得 syslog 原文（DSM 畫面曾見建立/改密碼格式）。 |
| **NC-3** `NAS_SHARE_PERMISSION_CHANGE` | **沒有（未實測）** | 檔案 ACL 變更（Permission change）依 NQ26 不收集；共用資料夾權限設定與建刪共用資料夾仍待 DSM 系統事件 syslog 樣本。 |
| **NC-4** `NAS_INSECURE_SERVICE_ENABLED` | **沒有（未實測）** | 未取得開關 SSH / Telnet / SMBv1 / FTP 的 syslog 原文樣本。 |
| **NC-5** `NAS_FIREWALL_CHANGE` | **沒有（未實測）** | 未取得防火牆與自動封鎖設定異動的 syslog 原文樣本。 |
| **NC-6** `NAS_TASK_SCHEDULER_CHANGE` | **沒有（未實測）** | 未取得工作排程器異動的 syslog 原文樣本。 |
| **NC-7** `NAS_LOG_SETTING_CHANGE` | **沒有（未實測）** | 未取得 Log Center 設定變更或清除日誌的 syslog 原文樣本。 |
| **NC-8** `NAS_OFF_HOURS_CONFIG_CHANGE` | **部分** | 衍生自 NC-1 ~ NC-7，目前僅 NC-2 修改使用者描述有樣本。 |

**類別 3 遮罩範例（假值重寫，對應實收格式）**：

```text
# 修改本機使用者描述 (APP-NAME="System", NC-2 / NC-8; MSG 含 Tab 分隔)
<14>1 2026-12-15T10:03:00+08:00 GSMC-NAS System - - [synolog@6574 synotype="System" luser="testadmin" event="The description of the user [nas-test01\] was changed to [demo note\]."][meta sequenceId="301"] <BOM>testadmin:	The description of the user [nas-test01] was changed to [demo note].
```

### 6.4 類別 4：備份與系統狀態（NB-1 ~ NB-7）

| 規則 | 狀態 | 涵蓋與缺口說明 |
| --- | --- | --- |
| **NB-1** `NAS_SNAPSHOT_DELETED` | **沒有（未實測）** | 類別 4 樣本皆未取得；且 DSM Log Filters 無 Snapshot Replication 類別，快照刪除是否進 System 及能否區分手動/排程刪除〔待實測〕。 |
| **NB-2** `NAS_SNAPSHOT_DISABLED` | **沒有（未實測）** | 類別 4 樣本未取得。 |
| **NB-3** `NAS_HYPERBACKUP_FAILED` | **沒有（未實測）** | Log Filters 有 Hyper Backup 類別（已勾），但本次未取得失敗/成功樣本。 |
| **NB-4** `NAS_BACKUP_MISSING` | **沒有（未實測）** | 依賴 Hyper Backup 成功樣本格式，尚未取得。 |
| **NB-5** `NAS_PACKAGE_INSTALLED` | **沒有（未實測）** | 未取得套件安裝/移除/更新的 syslog 原文（DSM 畫面曾見更新格式）。 |
| **NB-6** `NAS_UNEXPECTED_REBOOT` | **沒有（未實測）** | 未取得開關機/異常重啟的 syslog 原文樣本。 |
| **NB-7** `NAS_SYSLOG_SILENT` | **有** | 接收狀態衍生規則：檢查 `netops:nas:status:{host}` 的 `lastReceivedAt` 或近 15 分鐘是否有任何事件即可判斷，不依賴特定類別 4 樣本。 |

### 6.5 覆蓋度總結（30 條規則）

| 類別 | 規則數 | 有 | 部分 | 沒有（DSM 不記錄） | 沒有（未實測） | 沒有（不收集） |
| --- | --- | --- | --- | --- | --- | --- |
| 1 身分驗證（NA-1 ~ NA-8） | 8 | 1（NA-8） | 4（NA-1, 2, 3, 6） | 0（註） | 3（NA-4, 5, 7） | 0 |
| 2 檔案操作（NF-1 ~ NF-7） | 7 | 4（NF-1, 2, 6, 7） | 0 | 0 | 0 | 3（NF-3, 4, 5） |
| 3 組態異動（NC-1 ~ NC-8） | 8 | 0 | 2（NC-2, 8） | 0 | 6（NC-1, 3, 4, 5, 6, 7） | 0 |
| 4 備份系統（NB-1 ~ NB-7） | 7 | 1（NB-7） | 0 | 0 | 6（NB-1 ~ NB-6） | 0 |
| **合計** | **30** | **6** | **6** | **0（註）** | **15** | **3** |

> **註**：NA-1 ~ NA-3 在「DSM 網頁登入失敗」部分為**有**，但在「SMB 登入失敗」部分為**DSM 不記錄（已實測本機帳號，AD 帳號未測）**，因此歸類為「部分」。

---

## 7. 待需求方決定與查明事項（本文件只標出、不自行決定）

1. **SMB 登入失敗的替代資料來源（規劃書 §5.1、§11 R11）**：
   - 2026-12-15 實測確認 **DSM 不記錄 SMB 登入失敗**（本機帳號 `nas-test01` 實測，AD 帳號未測），導致 NA-1 ~ NA-3 的 SMB 暴力破解 / 密碼噴灑目前沒有 NAS 端資料來源。
   - 候選替代方案：① 改以 NetOps 已收集的 **AD 事件 4625 / 4771**（只涵蓋 AD 帳號，需確認如何辨識來自 NAS 的驗證）；② 依賴 **DSM 自動封鎖事件（NA-4）**（5 分鐘失敗 10 次才觸發，且 SMB 失敗是否計入仍待實測）。**待需求方決定。**
2. **NAS 與主機 2 時間差約 32 秒（規劃書 §11 R12）**：
   - 實測 NAS 訊息內 `TIMESTAMP` 比主機 2 `receivedAt` **快約 32 秒**；NAS 的 NTP 指向 `gsmc-dc3.gsmc.com.tw`，目前尚未查明是哪一台時鐘偏移。
   - **做跨資料源關聯分析（§5.5：AD / VPN / PA）前必須先查清楚並校正**，否則時間窗比對會錯位。**待需求方查明。**
