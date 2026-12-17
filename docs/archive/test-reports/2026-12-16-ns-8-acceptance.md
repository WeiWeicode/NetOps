# NS-8 群暉 NAS API 測試區驗收報告

> 測試日期：2026-12-16
> 對應規格：`docs/NAS-SYSLOG-PLAN.md` §5、§6.2、§6.3；MR `!335` 審查結論（note 2154 / 2156 / 2159）。
> 狀態：第 1、3、6 項通過；第 4 項以既有資料通過；第 2、5 項與第 4 項的指定樣本依需求方 2026-12-16 決定略過，記為未測。
> 本報告不記錄真實帳號、IP、主機名稱、路徑與權杖。

## 1. 環境與執行方式

- **版本**：`develop` `92518ebe`（pipeline 1794，含 `rbac-test`）
- **部署區**：測試區（主機 2）
- **前置**：netops-api 啟動後新 API 為 Gateway 草稿，發佈前 `/api/netops/nas/*` 全部回 404 `ROUTE_NOT_FOUND`；需求方於 GigaItApp「發佈版本」發佈後才開始驗收。
- **執行方式**：
  1. 需求方以 admin 登入測試區，Claude 在內建瀏覽器以同一登入狀態 `fetch` `/api/netops/nas/*`，只輸出狀態碼、欄位名、筆數與統計。
  2. CSV 公式前置字元：在測試區 `netops-api` 容器內以唯讀方式呼叫已部署的 `dist/src/shared/csv.js`。
- **對測試區的寫入**：只有第 3 項一次原樣 `PUT /api/netops/nas/settings`（`nas/config.json` 由不存在變為 version 1，內容與預設值相同）。匯出檔只在頁面記憶體內檢查，未存檔。

## 2. 結果

通過 4 項、失敗 0 項、未測（略過）2 項。

| 項目 | 結果 |
| --- | --- |
| 1. admin 唯讀 API | 通過 |
| 2. viewer 403 | 未測（沒有 viewer 測試帳號，需求方決定略過；線上權限設定查核見 §2.2） |
| 3. 設定寫入與版本衝突 | 通過 |
| 4. Move 樣本 | 通過（以測試區既有 138 筆實際資料驗證；指定測試檔依需求方決定略過） |
| 5. DC 取樣（NQ17） | 未測（需求方決定略過） |
| 6. CSV 匯出 | 通過 |

### 2.1 admin 唯讀 API

| API | HTTP | 確認內容 |
| --- | ---: | --- |
| `status` | 200 | 1 台主機、`silentAlert=false`；ingest `state=ok`、`lagAlert=false`，含心跳欄位；維護中關閉 |
| `overview` | 200 | `kpi` 有值；`topFindings` 5 筆，欄位只有 `rule, ruleId, category, title, severity, count, firstAt, lastAt`，無帳號、IP、路徑 |
| `heatmap?granularity=day` | 200 | 118 格，每格 `t, v, level, tip` |
| `events` | 200 | `total` 2,029、分頁 50 筆、`dataComplete=true` |
| `file-ops` | 200 | `total` 12,171、分頁 50 筆、`dataComplete=true` |
| `file-activities` | 200 | `total` 229、分頁 50 筆、`dataComplete=true` |
| `findings` | 200 | 5 筆（high 3、medium 2），`stale=false`、`dataComplete=true`，規則目錄 30 條 |
| `findings/{key}` | 200 | 5 筆逐筆查詢皆 200，含 `finding, evidence`；不存在的 key 回 404 `NETOPS_NAS_FINDING_NOT_FOUND` |
| `settings` | 200 | 寫入前 `version=0`、`source=default`、六份清單皆未設定；`adCorrelationEnabled=false`、`fileLogSilentEnabled=false` |

回應時間皆在 250 ms 以內。

規則目錄狀態與 `2026-12-15-ns-8.md` §4、NQ26 一致：NF-3 / NF-4 / NF-5 為 `no-source`；NF-7 為 `disabled`；NA-1 ~ NA-3 標示「部分啟用（AD 對應待實測）」；NA-6 為 `disabled-unset`。

另以明細 API 取得的實際帳號、來源 IP、共用資料夾名稱比對 `status`、`overview`、`heatmap` 回應：來源 IP 0 筆出現；帳號與共用資料夾的字串命中經逐一檢查皆為誤判（命中欄位名稱或主機名稱的子字串），未發現外洩。

### 2.2 viewer 403

**實際呼叫未測**：目前沒有只有 `netops-viewer` 角色的測試帳號，需求方 2026-12-16 決定先略過。

補充證據（admin 登入唯讀查 Gateway 管理 API，屬設定查核，不等於實際呼叫結果）：

- 13 條 `/api/netops/nas/*` 路由皆為 `published`、`authMode=permission`，權限代碼如下。
- 線上 `netops-viewer` 的 NAS 權限只有 `netops.nas-overview.read`、`netops.nas-heatmap.read`，兩個節點只被列在 `netops.nas.read` 的 `includedBy`。
- `netops.nas-log.read` 只由 `nas-events.read`、`nas-events.export`、`nas-findings.read`、`nas-settings.read` 四個節點帶入；`netops.nas-settings.write` 只由 `nas-settings.edit` 帶入。三個 API 權限皆無部門或個人直接授權。

| 路由 | 權限代碼 | 依設定推得 viewer |
| --- | --- | --- |
| `GET status`、`overview`、`heatmap` | `netops.nas.read` | 可呼叫 |
| `GET events`、`file-ops`、`file-activities`、`events/export`、`events/exports/{id}`、`DELETE events/exports/{id}` | `netops.nas-log.read` | 403 |
| `GET findings`、`findings/{key}`、`settings` | `netops.nas-log.read` | 403 |
| `PUT settings` | `netops.nas-settings.write` | 403 |

### 2.3 設定寫入

| 步驟 | 結果 |
| --- | --- |
| `GET settings` | `version=0` |
| `PUT` 原樣整份，`version: 0` | 200，回傳 `version=1`、`source=file`、`updatedBy` 有值 |
| `PUT` 同內容，舊 `version: 0` | 409 `NETOPS_NAS_SETTINGS_VERSION_CONFLICT`，`details.currentVersion=1` |
| `GET settings` | `version=1`；`config` 與寫入前完全相同；30 條規則生效狀態不變；清單仍全部空白 |

`history` 為 0 筆：寫入前沒有設定檔，沒有舊檔可備份。第二次以後寫入的歷史備份未在本次驗證。

### 2.4 Move 解析

`file-ops?action=move` 全部 138 筆（DSM 實際送入）：

- `path`、`pathTo` 皆非空，沒有 ` -> /` 分隔字元殘留。
- 138 筆皆為同一共用資料夾內跨資料夾搬移、檔名不變（含 13 筆資料夾搬移）。
- 檔案的 `ext` / `extTo` 與 `path` / `pathTo` 的副檔名全部相符。
- **未涵蓋**：跨共用資料夾搬移（0 筆）。

### 2.5 DC 取樣（NQ17）

未測，需求方 2026-12-16 決定略過。**沒有結論**：DC 端 4625 / 4771 的 `src_ip_raw` 記錄的是用戶端 IP 還是 NAS IP 仍未知，`adCorrelationEnabled` 維持 `false`，本次未變更。

日後補做時的建議：以名稱與 IP 各做一次錯誤密碼 SMB 連線。以名稱連線通常走 Kerberos（4771），以 IP 連線走 NTLM，DC 上可能只有 4776，因此除 4625 / 4771 外也要查 4776。

### 2.6 CSV 匯出

| 匯出 | 路徑 | BOM | 列數 |
| --- | --- | --- | ---: |
| `dataset=events` | 同步 200 | 有 | 2,032 |
| `dataset=file-ops&action=move` | 同步 200 | 有 | 138 |
| `dataset=file-ops` | 202 → 背景工作 done → 下載 200 | 有 | 12,195 |

三份匯出中以 `= + - @` 開頭而未加前置字元的儲存格，全部是「大小(Bytes)」欄的負數純數字，沒有文字儲存格。實際資料中沒有以公式字元開頭的文字，因此正向案例改以測試區已部署的 `toCsv` 驗證：`=1+1`、`+cmd`、`-cmd`、`@sum`、Tab 開頭、CR 開頭皆加上前置 `'`；一般文字與數值 `-1` 不變。

## 3. 失敗項目

已執行的項目無失敗。

## 4. 可能問題

1. **部署後需人工發佈**：新路由由 netops-api 註冊為草稿，CI 成功不代表 API 可用。正式區上架時同樣需要發佈，否則 NS-9 前端會全部 404。
2. **「大小」欄有負數**：匯出的 `大小(Bytes)` 有大量兩字元負數（move 138 筆中 13 筆）。API 行為未出錯，但 NS-9 畫面與人工看 CSV 時可能誤讀，相關：`backend/src/modules/nas/service.ts:350`。
3. **`effectiveStatus` 與顯示文字不同層級**：NA-1 ~ NA-3 的 `effectiveStatus` 是 `active`，`statusLabel` 是「部分啟用（AD 對應待實測）」。NS-9 若只用 `effectiveStatus` 畫狀態，會顯示成完全啟用。

## 5. 建議的處理項目

1. 正式區上架步驟加上「發佈 netops 草稿路由」。
2. NS-9：「大小」為負數時顯示「未知」；規則狀態以 `statusLabel` 顯示。
3. 有只含 `netops-viewer` 角色的帳號時（最晚在 NS-9 畫面驗收），補做 §2.2 的實際 403 測試。
4. 開啟 `adCorrelationEnabled` 之前必須先補做 §2.5 的 DC 取樣；在那之前 NA-1 ~ NA-3 不涵蓋 AD 帳號的 SMB 登入失敗。
