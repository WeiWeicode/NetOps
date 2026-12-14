# Bug 修改紀錄

> Bug 修改;新紀錄加在最上方,格式見 `AGENT.md` §11。

## 2026-12-14 KB-1 Windows 更新 KB 目錄測試區驗收修正(B1–B4)
- 工作項目:KB-1 測試區驗收修正(`docs/archive/test-reports/2026-12-14-kb-1-uat.md` §4 B1–B4;分支 `fix/kb-1-uat-findings`)
- 內容:
  - **B1(高)舊月份 KB 顯示成較新月份**:`ms-update-catalog.ts` `mergeMsrcItems` 跨月合併改取最早出現月份的 `publishedAt`、`releaseId`、`title`(CVE 與產品清單仍合併);既有 `kb_item` 列於下次同步 upsert 時自動改正。
  - **B2(高)2026-10 月檔(32.9 MB)超限抓不到**:`DEFAULT_MSRC_MAX_BYTES` 30 MB → 64 MB、`DEFAULT_MSRC_TIMEOUT_MS` 15 秒 → 45 秒(仍在 `config.ts` 上限 64 MB / 60 秒內,不新增必填環境變數;抓取採單月串行解析,記憶體釋放無疊加)。
  - **B3(中)部分月份失敗沒有記原因**:部分失敗時以 `warn` 日誌記錄每個失敗月份的 `releaseId`、錯誤類型(`連線逾時` / `回應超過大小上限` / `HTTP 狀態碼` 等)與是否沿用快取,不記錄上游回應內容。
  - **B4(中)提示文字與事實不符**:區分有舊快取與無快取之失敗月份,無舊快取時不再顯示「失敗月份沿用舊快取」,改明確列出「以下月份沒有資料:…」,前端警告標題亦改為依實際情境動態顯示。
- 檔案:`backend/src/infra/ms-update-catalog.ts`、`frontend/src/components/endpoints/KbCatalogTab.vue`、`backend/test/unit/kb-catalog-infra.test.ts`、`frontend/test/kbCatalog.mount.test.ts`
- 驗證:見 `docs/archive/test-reports/2026-12-14-kb-1-uat-fix.md`(`backend` `typecheck`、`db:check-2012`、`build`、1031 測試通過;`frontend` `typecheck`、`build`、536 測試通過)

## 2026-12-14 網域物件頁 OU 樹超出卡片邊框
- 內容:需求方正式區回報。`.ou-pane` 讓卡片本身捲動,玻璃邊框(`.glass-edge::before`)跟著內容移動,邊框停在清單中段。改由卡片內層 `.body` 捲動。
- 檔案:`frontend/src/pages/ad/Objects.vue`
- 驗證:`npm run typecheck`、`npm test`、`npm run build` 通過(528 測試);正式區頁面暫時注入相同樣式確認邊框不再移動。

## 2026-12-08 端點稽核 USB / 軟體異動 / 外傳統計全部回 424(驗收 F1)
- 工作項目:P7、P8(MR !254)
- 內容:測試區驗收時三支稽核 API 都回 424 `NETOPS_SMARTIT_UNAVAILABLE`。根因:`system_change`、`software_change`、`im_trans_log`、`web_upload_backup_log` 及各 `_history` 的電腦名稱欄位叫 `computer_name`,只有主表 `smartit` 是 `computername`,SQL 寫錯造成 Invalid column name;唯讀帳號對這些表有 SELECT 權限,不是權限問題。單元測試用假資料,兩輪審查也沒抓到。同時查詢失敗的 log 補上 SQL 錯誤編號與訊息(單引號內的資料值遮成 `'…'`,避免個資進 log)。
- 檔案:`backend/src/infra/mssql/smartit-audit.ts`、`backend/src/modules/endpoints/audit-service.ts`、`backend/test/unit/endpoint-audit.test.ts`
- 驗證:`npm run typecheck`、`npm test` 804 通過;測試區容器內以唯讀連線實跑 USB、軟體異動、外傳統計與匯出(1 天、90 天)共 12 個查詢全部成功。

## 2026-12-03 netops-ingest FTP 補漏 heap OOM
- 工作項目:C3
- 內容:正式區大缺口的自動補漏(2026/11/24 等)讓 `netops-ingest` 反覆 heap out of memory。原因(假資料重現):`seqno` 是整行 CSV 的子字串,放進 Set 後整行無法回收;一個 FTP 檔的待補列以字串暫存在 heap。改為複製 seqno、待補列存成 Buffer(heap 外);`--max-old-space-size` 160 → 256,容器上限預設 256m → 512m。
- 檔案:`backend/src/ingest/backfill.ts`、`deploy/docker-compose.yml`
- 驗證:typecheck 通過、`npm test` 714 通過;重現與量測見 `docs/archive/test-reports/2026-12-03-ingest-backfill-oom.md`。容器內與測試區未驗。

## 2026-11-18 戰情室右側網段連線延伸到畫面下方(SG-0)

- 工作項目:SG-0(`docs/archive/SEGMENT-SETTINGS-PLAN.md` §7 Q9)
- 內容:`WarroomCanvas.vue` 的 `ext()`(核心右側出口)算式多加了節點的絕對 y(`cy + dy + 0.25(dy-cy)`),右側連線與粒子往畫面下方延伸;改成和左側 `ent()` 對稱的 `cy + (dy-cy)*0.25`,聚集到中央核心右緣。
- 檔案:`frontend/src/components/warroom/WarroomCanvas.vue`
- 驗證:frontend `npm run typecheck`、`npm test`、`npm run build`(見 MR)

## 2026-11-13 V-b2 C7 重驗不通過:Top 10 來源 IP 帶成任一方 IP、Log 明細頁的未套用提示消失、時段明細逾時卡住

- 內容:
  - 抽屜點來源 / 目的 IP(Top 10 與明細表)原本帶 `ip=`(任一方),改為 `src=` / `dst=`(`SearchExtra.filterSrc` / `filterDst`)。
  - Log 明細查詢頁收到 `type=THREAT`、`threat`、`severity` 時的「未套用」提示原本跟著網址算,自動查詢 `router.replace` 改寫網址後提示馬上消失;改成進頁時算一次。Log 明細查詢(前端與後端 `POST /pa/log-searches`)只查 TRAFFIC,不支援威脅類與嚴重度,真正帶入要另開工作由需求方決定。
  - `useSlice` 第一個請求沒有用戶端逾時,網路逾時時抽屜停在「查詢時段明細中…」直到瀏覽器放棄;改成 45 秒中止 → `state = 'error'`(`SliceTimeoutError`),新增 `retryable`,換條件或關閉時中止舊請求。
- 檔案:`frontend/src/composables/useSlice.ts`、`frontend/src/api/slice.ts`、`frontend/src/components/SliceDrawer.vue`、`frontend/src/composables/searchQuery.ts`、`frontend/src/pages/firewall/Search.vue`
- 驗證:frontend `npm run typecheck`、`npm test`(見 MR)

## 2026-11-13 V-b2 第一輪驗收:熱力圖未彙總時段畫成 0、嚴重度篩選與跳 Log 條件(C1、C3–C5、C7–C9)
- 工作項目:V-a、V-b1(`docs/HANDOFF.md`「2026-11-13 V-b2 畫面驗收(第一輪)」;Gemini 畫面修正 U1–U10 commit `ba410a4` 一起進 MR)
- 內容:C1 熱力圖 11-13 00:00–08:30(彙總上線前)回 `v=0`、`gaps=[]`,違反「沒有資料不等於 0」:彙總表沒有該格一律 `v=null`,並把 `since` 之後的連續缺格列進 `coverage.gaps`(`reason: no-data`)。C3 威脅類時段明細總流量顯示 0 B:`useSlice.summary` 把威脅類的流量欄位轉成 `null`,抽屜顯示「不適用」。C4 嚴重度 chip 只做前端過濾:`useSlice.setSeverity()` 帶 `severity` 重查(後端早已支援)。C5 移除 AD 異常指標。C7 `openInSearch(extra?)` 帶點選的項目與威脅類條件。C8 mock 威脅明細補 `severity`、`name`。C9 `viz.mount.test.ts` 4 項舊規格改新規格。前後端細節見 `BackendCorrection.md`、`FrontendCorrection.md` 同日紀錄。
- 檔案:同上
- 驗證:見前後端紀錄

## 2026-11-13 冷歸檔 NAS 準備腳本:權限檢查誤報
- 工作項目:C4
- 內容:`deploy/host2-setup-pa-archive.sh` 的群組權限檢查 `case "$G" in "1000 d???r?x"*)` 把萬用字元 `?` 放在引號內,被當成字面字元,永遠比對不到,權限正確(群組 1000、`r-x`)也印 WARN(需求方 2026-11-13 在主機 2 執行時發現)。改成 `"1000 d"???r?x*`(引號外才是萬用字元)。只影響提示訊息:目錄、標記檔與寫入測試本來就正確,不需要重跑腳本。
- 檔案:`deploy/host2-setup-pa-archive.sh`
- 驗證:同一段比對在本機 sh 與主機 2 WSL(dash)執行:`1000 drwxr-x---`、`1000 drwxr-xr-x`、`1000 drwxrwx---` 通過;`0 drwxr-x---`、`1000 drwx------`、`1000 drwxr-----`、`10000 drwxr-x---` 警告;`sh -n` 語法檢查

## 2026-11-13 測試區部署從 V-a 起卡在 ClickHouse 建表(熱力圖表沒建立)
- 工作項目:V-a、C1(develop pipeline 884、889、890、910 失敗)
- 內容:`deploy/clickhouse/apply-schema.sh` 先跑 `schema.sql` 再跑 `migrations/`。V-a 在 `schema.sql` 的 `pa_traffic_hourly_src_mv` 加了 `bytes_sent`、`bytes_recv`,這兩欄要等 `migrations/003` 才會加到既有的 `pa_traffic_hourly_src`;ClickHouse 26.3 即使 MV 已存在,`CREATE MATERIALIZED VIEW IF NOT EXISTS` 也會先檢查輸出欄位,所以失敗(`THERE_IS_NO_COLUMN`),003 與後面的熱力圖表 / MV 都沒有建立。CI 的整合測試只從空資料庫建表,所以沒抓到。修正:`schema.sql` 在這個 MV 之前先 `ADD COLUMN IF NOT EXISTS`(和 003 相同,可重複執行),檔頭寫明規則;CI 加升級測試(V-a 前的 schema → `apply-schema.sh`)。修正內容見 `BackendCorrection.md` 同日紀錄。
- 檔案:同上

## 2026-11-10 即時監控排行切換與 log 暫停鈕沒有渲染等驗收問題
- 工作項目:R1(驗收報告 `docs/archive/test-reports/2026-11-10-pa-live-uat.md` §4.1、§4.4、§7)
- 內容:`Live.vue` 對 `GCard` 用了不存在的 `#extra` 插槽(只有 `header` / `actions` / `footer`),排行的類型與 5 / 15 / 60 分鐘切換、即時 log 的暫停鈕都沒有渲染,Vue 不會報錯,原有單元測試只測純函式也沒抓到;改 `#actions`,並補掛載測試與全前端插槽名稱檢查(沒有找到其他用錯的地方)。另修:輪詢暫停時介面流量仍顯示最後一輪的值;URL 過濾 log 的「名稱」欄顯示 `9999(9999)`;串流重連遇 401 不會換發 Token。修正內容見 `FrontendCorrection.md` 同日紀錄。
- 檔案:同上

## 2026-11-09 即時監控驗收發現的顯示問題與每次部署的 `/v1/ping` 401
- 工作項目:R1(驗收報告 `docs/archive/test-reports/2026-11-09-a1-r1-uat.md` §4.4、§4.5、§6-5、§7.4)
- 內容:頁首沒有輪詢 / 接收狀態;接收未啟用時排行與 log 說明誤導;沒有設備狀態最後更新時間;串流 429 只寫「中斷」且每 10 秒重試;路由未發佈只顯示 `ROUTE_NOT_FOUND` 的訊息;CI 冒煙測試每次部署留一筆 `/v1/ping` 401。修正內容見 `FrontendCorrection.md`、`BackendCorrection.md` 同日紀錄。
- 檔案:同上

## 2026-11-09 PA-560 介面計數查詢在 PAN-OS 12.1.7-h3 失敗
- 工作項目:R1(需求方在開發機 10.10.112.13 對實機跑 `python -m netops_pa check`,5 項中 1 項失敗)
- 內容:輪詢指令 `show counter interface all` 經 pan-os-python `cmd_xml` 轉成 `<show><counter><interface><all></all></interface></counter></show>`(沒加引號的字會變成元素),PAN-OS 要的是值,回「`show -> counter -> interface -> all needs to have non NULL value`」。改成 `show counter interface "all"`(轉成 `<interface>all</interface>`,與既有的 `second last "1"` 同寫法)。假 PA 原本只比對 `<counter><interface` 前綴所以沒抓到,改成照實機對錯誤寫法回同樣的錯誤,並補回歸測試;`check` 對這類 PAN-OS 指令錯誤(`non NULL value`)給「版本差異」提示。假 PA 的計數回應依 PAN-OS 文件格式補上 hw 區段的位元組計數(解析仍以 ifnet 為準),12.1 的實際回應格式待實機確認。規格 `docs/PA-FORWARDING-SPEC.md`:G2 填 10.10.115.35、G3 填 12.1.7-h3、G4 記錄出廠自簽憑證(SAN 只有序號);B.4 加註 12.1 Decryption 欄位分成 client / server 兩側、名稱待對照設備。
- 檔案:`pa-collector/netops_pa/poller.py`、`pa-collector/netops_pa/check.py`、`pa-collector/tests/fake_pa.py`、`pa-collector/tests/test_poller.py`、`pa-collector/tests/test_check.py`、`docs/PA-FORWARDING-SPEC.md`
- 驗證:`ruff check`、`pytest`(75 passed,新增 3 項);白名單暫時改回沒加引號的寫法時 5 項失敗(含 `check`),確認假 PA 能重現實機錯誤。code-reviewer:無必須修正,建議已採用

## 2026-11-05 D1 驗收發現的問題(FTP 目錄、系統資料夾、AD 自動掃描、空白錯誤)
- 工作項目:D1(驗收報告 `docs/archive/test-reports/2026-11-05-d1-uat-pending.md`)
- 內容:測試區 `FTP_LOG_DIR` 未設定導致 TRAFFIC 無法分析(§3.1);FTP 清單列出系統資料夾(§4.1);AD FTP 頁一開就掃 FTP(§4.2);未登入導回時前端回報空白錯誤(§4.4);知識庫備份容器沒有 healthcheck(§5.4)。修正內容見 `BackendCorrection.md`、`FrontendCorrection.md` 同日紀錄。
- 檔案:同上
- 驗證:同上

## 2026-11-04 安全事件頁沒有分析資料時回 400
- 工作項目:D1(測試區驗收發現;netops-api 記了 5 筆 400)
- 內容:某類型 log 還沒有分析資料時,期間是空的。`rangeError` 在這個情況回空字串(畫面另有「尚無分析資料」的空狀態),`load()` 只看 `rangeError`,所以仍送出 `GET /api/netops/pa-events/overview?type=…&from=&to=`,後端 `from` 必填而回 400 `VALIDATION_FAILED`。後端行為正確(API.md §4.2、OpenAPI `from` 必填),改前端:期間檢查抽成 `composables/dates.ts` 的 `checkDayRange()`,訊息與「是否送出」用同一個結果,期間空白時不送出(同流量總覽、AD 事件總覽已有的判斷)。
- 檔案:`frontend/src/composables/dates.ts`、`frontend/src/pages/firewall/Events.vue`、`frontend/test/dates.test.ts`
- 驗證:`npm run typecheck`、`npm test`(12 檔 63 項通過,新增 4 項)、`npm run build`
