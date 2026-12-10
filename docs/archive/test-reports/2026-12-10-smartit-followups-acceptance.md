# SmartIT §11 後續修正測試區驗收(!280、!281)

驗收人:Claude(Claude 內建瀏覽器,需求方自行登入)。只讀驗收:只用 GET,未寫入測試區資料或設定,未改程式。報告不列姓名、帳號、電腦名稱。

## 1. 環境

| 項目 | 內容 |
| --- | --- |
| 部署區 | 測試區(主機 2),`https://giganexus-test.gigasolar.com.tw/netops/smartit/{winupdate,endpoints,audit}` |
| 版本 | develop `91f37f1`(含 !280、!281);pipeline 1664 |
| 容器 | `giganexus-netops-test-netops-api-1`,映像 `giganexus/netops-api:91f37f1a`,2026-12-10 13:03 建立,healthy,重啟 0 次 |
| 查證方式 | GitLab API 查 pipeline / jobs;`ssh host2` 的 `docker ps`、`docker inspect`、`docker logs`、`findmnt`、`ls`、`tar -tzvf`;瀏覽器讀頁面、以登入身分 GET API、看網路請求 |
| 時間 | 2026-12-10 13:0x–13:2x |

## 2. 結果

**通過 12、失敗 0、略過 1(一般帳號 403)。**

| # | 項目 | 結果 | 證據 |
| --- | --- | --- | --- |
| 1 | pipeline 1664 部署 | 通過 | `deploy-api-test`(job 5902)13:05:07、`deploy-web-test`(5903)13:05:36、`rbac-test`(5904)13:05:46 皆 success;check 類 job 皆 success |
| 2 | !281 新映像 | 通過 | 映像標籤 `91f37f1a` |
| 3 | !281 容器有 8 個 `NETOPS_ENDPOINT_*` | 通過 | 8 / 8 存在,值皆為空:`ZONE_DEPT_CODES`、`ZONE_NAME_PATTERNS`、`AV_STANDARD_SORTS`、`DISK_LOW_PCT`、`MEMORY_LOW_MB`、`SSD_LOW_HEALTH`、`REBOOT_DAYS`、`MACHINE_AGE_YEARS`;啟動後 log 沒有任何 `NETOPS_ENDPOINT_*` 警告 |
| 4 | !281 行為不變(空值走程式預設) | 通過 | API `healthRules` = 防毒 `[19,20,22]`、硬碟 10%、記憶體 4096 MB、SSD 80、重開機 30 天、機齡 5 年;`zone` = `{ configured: true, deptCodes: ["S18*"], namePatterns: [], total: 11, needsAttention: 10 }`;「沒有趨勢科技」卡片 10,`av=no-standard` total 10,只含 `none`、`nonstandard`。專區台數 12-08 是 10,見 §4 第 1 點 |
| 5 | !280 O2 稽核 90 天含起訖 | 通過 | 欄位標籤「期間(含起訖共 90 天)」;09-11~12-10 查詢,畫面顯示「查詢期間最長含起訖共 90 天(目前 91 天),請縮小查詢範圍」,同期間直接打 API 回 400 `NETOPS_AUDIT_RANGE_TOO_LONG`「…含起訖共 90 天(目前 91 天)」;09-12~12-10(90 天)正常出資料、無錯誤 |
| 6 | !280 O3 已知問題篩選說明 | 通過 | 卡片顯示「比對說明:已知問題篩選是依電腦已裝或失敗紀錄中的 KB 編號比對,並非依問題的『影響版本』欄位篩選。」;點受影響 47 台的列後清單「共 47 台」,並顯示「說明:…因此清單可能包含不同 OS 版本的電腦。」 |
| 7 | !280 O5 授權抽屜多版本合併 | 通過 | 「網頁瀏覽器相關」API 原始 969 列、283 台(269 台有多列);抽屜 283 列、283 個不重複電腦,標題「共 283 台(同一台電腦多個版本已合併顯示)」,版本以「、」串接且依版本號排序 |
| 8 | !280 O6 軟體異動中文 | 通過 | 指標卡副標「安裝」「移除」,明細動作欄「安裝」「移除」,頁面沒有任何 `SOFTWARE_CHANGE_TYPE_*` 字串 |
| 9 | !280 稽核匯出超限 422 | 通過 | 90 天匯出:USB 422 `NETOPS_EXPORT_TOO_LARGE`(requestId `3c5c3daa6495…`)、軟體異動 422(`21fe6b0e5f5f…`);畫面按「匯出 CSV」跳「匯出失敗:符合條件的紀錄超過 10,000 筆匯出上限…」;7 天 USB 匯出仍 200 `text/csv` |
| 10 | !280 授權 429 `details.retryAfter` | 通過(API) | 讀一次授權清單後打一次 `licenses?refresh=true`:429 `NETOPS_ENDPOINT_TOO_SOON`,`details.retryAfter = 60`。只打一次;畫面上的倒數文案未另外觸發(單元測試有涵蓋) |
| 11 | 回歸:主要數字、稽核 4 分頁、API 200 | 通過 | 見下表;稽核 4 分頁都有資料、無錯誤,API 0.2–0.6 秒;登入後除刻意觸發的 400 / 422 / 429 外,`/api/netops/*` 全部 200 |
| 12 | NAS 測試區 KB 備份含 `endpoints/` | 通過 | `/mnt/nas-docker/giga-netops/test/netops-kb-test-20261210.tar.gz`(12-10 02:01,7,994 bytes)內有 `endpoints/marks.json`、`endpoints/mark-history.json`、`endpoints/advice.json` |
| 13 | 一般帳號 403 | 略過,待需求方 | 需非網管帳號 |

### 回歸數字

| 指標 | 12-08 | 12-10 |
| --- | ---: | ---: |
| 電腦總數 / 停止支援 / 更新落後 / 即將停止支援 / 正常 | 283 / 199 / 38 / 5 / 41 | 283 / 199 / 37 / 5 / 42 |
| 近 30 天 OS 更新失敗 / Agent 逾 30 天未回報 / 需處理未標記 | 6 / 52 / 241 | 7 / 52 / 240 |
| 沒有防毒 / 非標準防毒 / 沒有趨勢科技 | 2 / 8 / 10 | 2 / 8 / 10 |
| 硬碟快滿 / 記憶體不足 / SSD 健康度低 | 6 / 25 / 10 | 6 / 25 / 10 |
| Agent 舊版 / 沒套政策 | 129 / 64 | 129 / 64 |
| 久未重開機 / 機齡汰換 / 離線但有流量 | 28 / 92 / 15 | 30 / 92 / 13 |
| 微軟已知問題命中台數 | 48 | 48 |
| 授權軟體 / 未歸類軟體(首頁列數) | 96 / 50 | 96 / 50 |

## 3. 失敗項目

無。

## 4. 可能問題

1. **專區台數 10 → 11(判斷為資料變動)**。目前部門分布:資訊服務部 8、資訊應用課 2、網路通訊課 1(12-08 為 7、2、1);需處理仍是 10。部門代碼仍是 `S18*`、名稱規則仍是空,電腦總數仍 283,所以推測是有一台電腦的使用者 / 部門歸屬改到資訊服務部。未比對 12-08 的逐台清單,無法指出是哪一台。
2. **O5 合併後版本欄看不出是哪個產品**(低):虛擬軟體「網頁瀏覽器相關」包含多種軟體,合併後同一格是多個產品的版本號串在一起。位置 `frontend/src/api/endpointAudit.ts` 的 `mergeSoftwareComputers`。符合 SMARTIT-PLAN §11 #4 的要求,是否要附軟體名稱由需求方決定。
3. **仍有設定沒傳進容器**(低,本次範圍外):!281 測試報告 §4 指出 `NETOPS_KNOWN_ISSUES_*`、`NETOPS_AUDIT_BULK_UPLOAD_MB`(`backend/src/config.ts` 約 L590–L626)未列在 `deploy/docker-compose.yml`,目前只能用程式預設值。
4. **容器 log 的既有警告**(與本次無關,未追查):13:03 啟動後有 ClickHouse 每小時摘要建立失敗 4 次、「[AD 對帳] 失敗」2 次(HANDOFF「2026-12-09」下一步 5 已列)、`netops-redis` 連線錯誤 1 次、PA 威脅特徵碼啟動同步失敗 1 次、每日同步數筆超過 FTP 保留期限無法補匯入。容器仍 healthy。

## 5. 建議的處理項目

1. 需求方用非網管帳號打 `/api/netops/endpoint-audit/usb`、`/api/netops/endpoints`,應為 403。
2. 上正式區(develop → main)後確認主機 3 的 `netops-api` 同樣有 8 個 `NETOPS_ENDPOINT_*`、專區與「沒有趨勢科技」數字正常。注意 develop 同時含 !282、!284 等其他變更,本報告未驗。
3. 追查啟動時的 ClickHouse 摘要與 AD 對帳警告。
