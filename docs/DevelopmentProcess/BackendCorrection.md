# 後端修改紀錄

> `backend/`、`deploy/` 的修改;新紀錄加在最上方,格式見 `AGENT.md` §11。

## 2026-12-23 AD 事件 Stream 加筆數上限(Claude;Gemini 審查)
- 工作項目:!351 `fix/ad-stream-maxlen`;審查紀錄 `docs/reviews/2026-12-23-ad-stream-maxlen.md`
- 內容:2026-12-21 約 350 萬筆 4776 塞滿 `netops-redis`,PA log 被丟。`netops:ad:log:events` 除了保留 2 天,每批寫入後 `XTRIM MAXLEN ~`,預設 50 萬筆(`AD_EVENTS_MAXLEN`,10,000~600,000)。
- 檔案:`backend/src/infra/redis/ad-receiver.ts`、`backend/src/ad-receiver/{config,main}.ts`、`deploy/docker-compose.yml`、`.gitlab-ci.yml`、`deploy/RUNBOOK-ad.md`
- 驗證:`docs/test-reports/2026-12-23-ad-stream-maxlen.md`

## 2026-12-17 MR-B 審查修正:建立 log 規則改在 ClickHouse 預先篩選 / 彙總、NF-3/NF-8/NF-9 修正(Claude)
- 工作項目:NAS「建立」檔案 log MR-B(`feature/nas-file-create`,!345);審查紀錄 `docs/archive/reviews/2026-12-17-nas-file-create.md`
- 內容:
  - `infra/clickhouse/nas-reader.ts`:`ruleCreateFileOps` 改為只取 NF-4 / NF-8 候選(風險副檔名、方向控制字元、勒索信樣式;樣式、套件目錄標記、regex 都以獨立參數傳遞);新增 `ruleCreateCodeBuckets`(NF-9 在 SQL 依 15 分鐘 × 帳號 × 副檔名 × 共用資料夾彙總,不取路徑)。原本取全部建立明細、上限 5 萬筆,測試區 24 小時約 200 萬筆,只看得到最近約 30 分鐘。`ext` 欄截 16 字,比對清單同步截斷、儀表板還原完整名稱。
  - `modules/nas/rules.ts`:NF-3 同帳號觸發窗間隔 30 分鐘內合併(大量建立帳號整天 → 1 筆;門檻與白名單不變,需求方決定保留異常);NF-9 嚴重度改依單一 15 分鐘窗;檔名非副檔名格式的片段不進摘要;雙副檔名處理空白、隱藏檔,套件目錄內 `.js` 不算偽裝。
  - `modules/nas/service.ts`:傳入候選篩選條件與程式檔彙總;危險 / 程式檔分布依風險類別排序。`modules/ai/core/nas-explain.ts`:提示詞改為含 Create。
- 檔案:`backend/src/infra/clickhouse/nas-reader.ts`、`backend/src/modules/nas/{rules,service}.ts`、`backend/src/modules/ai/core/nas-explain.ts`、`backend/test/unit/{nas-rules,nas-api}.test.ts`、`backend/test/integration/nas-api.int.test.ts`
- 驗證:`backend` `npm run typecheck`、`npm run build`、`npm test`(1,160 / 1,160 通過);新 SQL 由 CI `check:ingest-int` 真 ClickHouse 整合測試驗證。

## 2026-12-17 群暉 NAS「建立」檔案 log、NF-3/NF-4 恢復、NF-8 危險檔案與 NF-9 程式套件檔（MR-B，待真實樣本驗證）
- 工作項目:NAS「建立」檔案 log 與危險檔案提示 MR-B（`feature/nas-file-create`，基於 `fix/nas-acceptance-2`，依賴 MR-A `!344`，目標 `develop`）
- 內容:
  - **B0 Schema 與解析確認**：確認 `ingest/nas-rows.ts` 與 `008-ns7-nas-syslog.sql` 已支援 `action = 'create'`，未修改資料庫 schema 或解析邏輯；MR 標記「待真實樣本驗證」。
  - **B1 恢復 NF-3 / NF-4 與獨立統計 create（`modules/nas/{rules,service}.ts`、`infra/clickhouse/nas-reader.ts`）**：恢復 `NF-3`（僅計 `create`、標題改「短時間跨多資料夾大量建立檔案」）、`NF-4`（多資料夾勒索信檔名特徵比對）為 `ready`，`NF-6` 納入 `create`；總覽 KPI 與分析儀表板頁籤 A 將刪除／改名／搬移／建立四者分開計算。
  - **B2 新規則 NF-8 建立危險類型檔案（`modules/nas/rules.ts`、`infra/clickhouse/nas-reader.ts`、`modules/nas/service.ts`）**：支援 `dangerousExtensions`（預設 42 種，`js` 僅計套件目錄外）、`hashLeakExtensions`（單筆即 `high` 且不豁免）、`countOnlyExtensions`（`lnk` ≥ 20 → `medium`）、`dangerousAllowShares` 豁免、雙副檔名（`報價單.pdf.exe`）與 Unicode 方向控制字元（`U+202E`/`U+202D`/`U+2066`–`U+2069`）單筆即 `high`；證據摘要與 AI 白名單均不帶路徑與檔名，完整路徑僅於 admin 證據抽屜呈現。
  - **B3 新規則 NF-9 大量建立程式 / 套件檔與分布查詢（`modules/nas/rules.ts`、`infra/clickhouse/nas-reader.ts`、`modules/nas/service.ts`）**：15m 建立 ≥ 500 → `info`（疑似安裝套件或複製專案到 NAS）、≥ 5,000 或跨 ≥ 3 共用資料夾 → `medium`，支援 `codeBurstEnabled` 停用；新增 `insightCreatedRiskFiles` 提供「建立的危險 / 程式檔」圖表資料。
  - **B4 設定驗證與 32 條規則目錄（`infra/store/nas.ts`、`modules/nas/{settings,routes,rules}.ts`）**：新增全部清單、開關與 `NF-8` / `NF-9` 門檻預設值與正規化驗證（小寫、去前導點、去重、單清單上限 200、409 樂觀鎖）；規則目錄共 32 條且零內部代號。
- 檔案:`backend/src/infra/store/nas.ts`、`backend/src/infra/clickhouse/nas-reader.ts`、`backend/src/modules/nas/{settings,rules,service,routes}.ts`、`backend/test/unit/{nas-rules,nas-insight}.test.ts`、`docs/archive/test-reports/2026-12-17-nas-file-create.md`
- 驗證:本機 `backend` `npm run typecheck`、`npm run db:check-2012`、`npm run build`、`npm test`（1,149 通過 / 0 失敗 / 0 略過，292 suites）全數通過；整合測試待 CI `check:ingest-int` 驗證。

## 2026-12-17 MR-A 審查修正:丟棄原因改白話、接收端啟動重設背壓 paused 旗標(Claude)
- 工作項目:NAS 第二次驗收修正 MR-A(`fix/nas-acceptance-2`,!344 主串審查 note 2181)
- 內容:
  - `modules/nas/service.ts` `receiverDropIncompleteReasons`:Redis 只有主機累計丟棄數與最後丟棄時間,舊文字「接收端於 HH:mm–HH:mm 丟棄 N 筆」看起來像精確時段;改為「接收端最後一次丟棄在 HH:mm(台北時間;主機 X 累計丟棄 N 筆,無法精確對應時段)」。
  - `infra/redis/nas-receiver.ts` 新增 `resetPausedFlags()`(Lua:狀態 Hash 存在才寫 `paused=0`);`nas-receiver/main.ts` 在 `waitReady → ping` 後、開始收 log 前呼叫,修正接收端於背壓暫停中被停止後 `paused=1` 殘留、狀態頁一直顯示暫停中;失敗只記警告不阻擋啟動。
- 檔案:`backend/src/modules/nas/service.ts`、`backend/src/infra/redis/nas-receiver.ts`、`backend/src/nas-receiver/main.ts`、`backend/test/unit/{nas-insight,nas-receiver,nas-receiver-mask}.test.ts`、`backend/test/integration/nas-receiver.int.test.ts`
- 驗證:`backend` `npm run typecheck`、`npm run build`、`npm test`(1,147 / 1,147 通過);`frontend` `npm run typecheck`、`npm test`(547 / 547)、`npm run build` 通過;真 Redis 整合測試由 CI `check:ingest-int` 執行。

## 2026-12-17 群暉 NAS 第二次驗收修正 MR-A（A1 接收端背壓【敏感變更】、A2 AI 台北時間、A3 NaNa 部門補值、A4 全域丟棄與規則白話化）
- 工作項目:NAS 第二次驗收修正 MR-A（`fix/nas-acceptance-2`，目標 `develop`；依據 `2026-12-16-nas-insight-acceptance.md` §4–§5 與 `2026-12-16-ns-11-acceptance.md` §3 P1）
- 內容:
  - **A1 接收端白名單主機背壓（敏感變更，`nas-receiver/{config,server}.ts`、`infra/redis/nas-receiver.ts`、`modules/nas/service.ts`）**：新增 `NAS_BACKPRESSURE_MAX_PAUSE_MS`（預設 30s）；白名單主機超過單連線／全域限速或 `inflightRedis` 硬上限時改以 `socket.pause()` 暫停讀取並排隊待恢復，不丟棄訊息（非白名單維持立即丟棄）；單次連續暫停超過上限才退回丟棄並記 `droppedBackpressureTimeout`；`/v1/nas/status` 主機新增 `paused`、`pausedSeconds`、`droppedBackpressureTimeout`、`lastDroppedAt`；查詢區間涵蓋主機 `lastDroppedAt` 時，`findings`、`insight`、`events`、`file-ops`、`file-activities` 標記 `dataComplete: false` 與台北時間丟棄原因。
  - **A2 AI 提示詞統一台北時間（`modules/ai/core/nas-explain.ts`）**：`buildNasInsightContext` 與 `buildNasFindingContext` 所有時間改轉台北時間 `YYYY-MM-DD HH:mm`，移除 UTC `Z` 字串並於提示開頭宣告台北時間。
  - **A3 Top 10 部門與人名徽章接上 NaNa（`modules/nas/correlation.ts`、`app.ts`、`modules/nas/service.ts`）**：`loadAdDirectory` 共用 `ad-directory/core/nana-enrich.ts` 的 `enrichWithNana` 即時補值（D50 ① 不快取姓名／部門），失敗降級為 AD 原值／工號並於 `incompleteReasons` 標 `nana-unavailable`，不回 5xx。
  - **A4 全域丟棄排除 TLS 與規則目錄去內部代號（`modules/nas/{service,rules}.ts`）**：新增 `calcGlobalLogDropped()` 排除 `tlsError` 並另回 `tlsErrorTotal`；移除規則目錄對外文字中的所有 `NQ*`、`D*`、`NS-*` 內部代號並加正則驗證測試。
- 檔案:`backend/src/nas-receiver/{config,server}.ts`、`backend/src/infra/redis/nas-receiver.ts`、`backend/src/modules/ai/core/nas-explain.ts`、`backend/src/modules/nas/{correlation,rules,service}.ts`、`backend/src/app.ts`、`backend/test/unit/{nas-receiver,nas-receiver-mask,nas-rules,nas-correlation-ai,nas-insight}.test.ts`、`backend/test/integration/nas-receiver.int.test.ts`、`docs/archive/test-reports/2026-12-17-nas-fix-2.md`
- 驗證:本機 `backend` `npm run typecheck`、`npm run db:check-2012`、`npm run build`、`npm test`（1,145 通過 / 0 失敗 / 0 略過，292 suites）全數通過；整合測試待 CI `check:ingest-int` 驗證。

## 2026-12-16 群暉 NAS 分析儀表板唯讀彙總 API 與選單調整（敏感變更：gateway-rbac.yaml）
- 工作項目:NAS 分析儀表板與選單調整（`feature/nas-insight`，目標 `develop`；`docs/archive/GEMINI-PROMPT-NS-INSIGHT.md`）
- 內容:
  - **選單改名與排序（敏感變更，`deploy/gateway-rbac.yaml`）**：將「群暉 NAS」群組下 5 個選單節點移除「NAS 」前綴並將「分析儀表板」（`/nas/findings`）調為第 2 順位（`總覽` 10 → `分析儀表板` 20 → `熱力圖` 30 → `事件查詢` 40 → `設定` 50），按鈕 `netops.nas-settings.edit` 改名「編輯設定」；路由、權限代碼、`includes` 與角色綁定（`netops-admin` / `netops-viewer`）均未更動。
  - **ClickHouse 唯讀彙總查詢（`infra/clickhouse/nas-reader.ts`）**：新增 14 支全數採常數表名 + `query_params` 之唯讀查詢（優先走 `nas_file_5m` / `nas_heat_*`，僅必要時查 `nas_file_ops` / `nas_events`），支援自動 5m/1h/1d 粒度、檔案操作趨勢與 Top 10 帳號／共用資料夾、勒索軟體改副檔名趨勢與 `.tmp` 暫存檔互換區分（`isTempFileSwap`）、共用資料夾存取／來源 IP／登入失敗與帳號彙總、保留期最早時間查詢；不新增資料庫 migration。
  - **分析儀表板 API 與即時關聯（`modules/nas/{correlation,service,routes}.ts`）**：新增 `GET /v1/nas/insight`（`x-permission: netops.nas-log.read`、`x-audit-level: meta`、`x-gherkin`，viewer 不可取得），含 `files` / `ransomware` / `access` / `quality` 四區塊、8 秒單支逾時（< 10 秒 D6）、部分區塊失敗隔離（僅失敗區塊標 `dataComplete: false`）、保留期超限提示不補 0、AD 部門於回應當下即時對應（D50 ① 不快取，失敗標 `departmentsAvailable: false` 絕不當 0）、外部網域判斷沿用 `correlation.ts`、主機層級累計丟棄警告（`hasHostDropWarning`，僅呈現累計值與最後丟棄時間，不畫假趨勢線）；未更動 `rules.ts` 研判與門檻，未更動 `nas-receiver/`。
  - **AI 摘要範圍擴充（`modules/ai/{routes,service}.ts`、`app.ts`）**：`POST /v1/ai/explanations` 的 `kind: 'nas-insight'` 支援自訂 `from` / `to` 區間，嚴格維持白名單（不送檔案路徑、檔名與 syslog 原文）。
- 檔案:`deploy/gateway-rbac.yaml`、`backend/src/infra/clickhouse/nas-reader.ts`、`backend/src/modules/nas/{correlation,service,routes}.ts`、`backend/src/modules/ai/{routes,service}.ts`、`backend/src/app.ts`、`backend/test/unit/nas-insight.test.ts`、`docs/API.md`、`docs/PROJECT-MAP.md`、`docs/archive/test-reports/2026-12-16-nas-insight.md`
- 驗證:本機 `backend` `npm run typecheck`、`npm run db:check-2012`、`npm run build`、`npm test`（1,139 通過 / 0 失敗 / 0 略過，292 suites）全數通過；整合測試交由 CI `check:ingest-int` 驗證。

## 2026-12-16 NS-10 群暉 NAS 跨資料源即時關聯、AI 摘要、NS-8 審查小修與 RP 每日統計 `nas` 指標
- 工作項目:NS-10 + RUN §3.1 + §3.2(`feature/nas-correlation`,基於 `feature/nas-ui`,依賴 NS-9 MR `!338`;`docs/archive/GEMINI-PROMPT-NS9-10-RUN.md`、`docs/archive/GEMINI-PROMPT-NS10.md`、`docs/NAS-SYSLOG-PLAN.md` §5.5 / §6.2–§6.4 / NQ9 / NQ15 / NQ26 / NQ27 / D50 ①)
- 內容:
  - **§3.1 NS-8 審查小修(`e55fa40`)**:將 `adCorrelationEnabled: false` 提示由 `incompleteReasons` 移至選填 `notes?: string[]`(`modules/nas/{rules,service}.ts`);`computeFindings` `Promise.all` 任一失敗時在 `catch` 主動呼叫 `ctrl.abort(err)` 中止其餘查詢;抽出 `backend/src/shared/nas-ttl.ts` 共用 NAS TTL 下限驗證(`config.ts`、`ingest/config.ts`)。
  - **§3.2 RP 每日統計新增 `nas` 指標(`eca5af4`)**:確認 `daily_*` 表 `source` 為 `varchar(20)` 無 CHECK 約束(無需 migration);新增 `NAS_METRICS` 與 `createNasReportSource`(`modules/report/sources.ts`、`infra/clickhouse/nas-reader.ts`、`app.ts`),僅存純計數(登入失敗、各嚴重度發現數、`delete`/`rename`/`move` 分開筆數,不含帳號 / IP / 路徑),支援 `sources: ['nas']` 回補;依規範未改動管理報告版面。
  - **NS-10 ClickHouse 唯讀查詢(`infra/clickhouse/nas-reader.ts`)**:AD 失敗查詢納入 NTLM `4776`(`4625, 4771, 4776`),新增 `adLockoutsByAccounts`(4740)、`adFailSummaryByIpOrAccount`、`paTrafficBySrcIps`、`paThreatsBySrcIps`(全數常數表名 + `query_params`)。
  - **NS-10 跨資料源即時關聯(`modules/nas/correlation.ts`、`modules/nas/service.ts`、`app.ts`)**:遵循 D50 ①(快取不存姓名,每次回應前即時關聯);整合 AD 目錄(外部網域 NQ15、已停用帳號仍登入升級 `critical`)、AD 4740 鎖定(一律執行)與 4625/4771/4776(受 `adCorrelationEnabled` 控制,關閉標「AD 對應未啟用」不標不完整)、IP 對照 + SmartIT(帳號與電腦使用者不符)、VPN(±`clockSkewSec`、帳號不符升級 NA-8→`high` / NA-3→`critical`、本人降級 NA-8→`info`)、PA 流量(僅 NF-6,0 bytes 標「PA 看不到（同網段或未經 PA）」)與 PA 威脅(NF-1 / NF-2);各來源獨立 2 秒逾時與錯誤隔離(`dataComplete: false` + 來源碼)。
  - **NS-10 AI 單一出口白名單與事件單 sanitize(`modules/ai/core/nas-explain.ts`、`modules/ai/{service,routes}.ts`、`modules/incident/sources.ts`)**:`POST /v1/ai/explanations` 新增 `nas-insight` 與 `nas-finding`,嚴格只送白名單統計、共用資料夾名、副檔名與時段分布、發現摘要與關聯結果(NQ9 含帳號 / 姓名),絕不送完整路徑 / 檔名 / `message` 原文;事件單 `nas` `sanitize` 支援 `correlation` 並剔除路徑、原文與 `mail`/`phone`/`dn`。
- 檔案:`backend/src/shared/nas-ttl.ts`、`backend/src/{config,app}.ts`、`backend/src/ingest/config.ts`、`backend/src/infra/clickhouse/nas-reader.ts`、`backend/src/modules/nas/{rules,service,correlation}.ts`、`backend/src/modules/report/{sources,routes}.ts`、`backend/src/modules/ai/{service,routes}.ts`、`backend/src/modules/ai/core/nas-explain.ts`、`backend/src/modules/incident/sources.ts`、`backend/test/unit/{nas-rules,nas-api,rollup,nas-correlation-ai}.test.ts`、`frontend/test/nas.mount.test.ts`、`docs/archive/test-reports/2026-12-16-ns-10.md`
- 驗證:本機 `backend` `npm run typecheck`、`npm run build`、`npm run db:check-2012`、`npm test`(1,136 通過 / 0 失敗 / 0 略過)全數通過;`frontend` `npm run typecheck`、`npm test`(68 檔 / 543 通過 / 0 失敗 / 0 略過)、`npm run build` 全數通過;`test:int` 待 CI `check:ingest-int` 執行

## 2026-12-16 NS-8 MR !335 第 1 輪審查修正
- 工作項目:NS-8 MR `!335`(`feature/nas-api`,審查者 Claude,審查意見 note 2154 / 需求方決定 note 2156)
- 內容:
  - **合併 `origin/develop`**:先合併 `develop`(`0b85e87`),依 note 2156 處理 `docs/DevelopmentProcess/BackendCorrection.md` 衝突(兩邊紀錄都保留、依日期排序、新紀錄放最上方),基準測試 1,120 通過。
  - **0(NQ26 規則狀態,`modules/nas/rules.ts`)**:新增 `no-source` 狀態(標籤「不收集（需求方決定不開）」),將 NF-3 / NF-4 / NF-5 改為 `no-source`(與 `pending-sample` 分開);NF-1 改 `ready` 移除待離峰說明;NF-6 改 `ready` 移除「`read` 待開啟」說明;NC-3 分開說明「檔案 ACL 變更不收集」與「共用資料夾權限設定待 DSM 系統事件樣本」。
  - **B1(NQ17 時間比對與 AD 關聯開關,`infra/store/nas.ts`、`modules/nas/{settings,rules,service,routes}.ts`)**:時間比對移除 `Math.max(HOUR_MS, skewMs)` 改用嚴格 `±skewMs`(`0x0004` 用 `[t - skew, t + skew]`、`file5m` 5 分鐘桶用 `[bucket - skew, bucket + 5m + skew]`);新增設定欄位 `adCorrelationEnabled`(布林,預設 `false`,經 `PUT /v1/nas/settings` 可改),關閉時不查 `ruleAdFailEvents`、不計入 AD、不將整體 `dataComplete` 設為 `false`,規則目錄 NA-1 ~ NA-3 標「部分啟用（AD 對應待實測）」,開啟但 AD 查詢失敗維持「SMB 失敗資料不完整」。
  - **B2(規則輸入截斷與固定排序,`infra/clickhouse/nas-reader.ts`、`modules/nas/service.ts`)**:5 支規則查詢(`ruleAuthEvents`、`ruleConfigEvents`、`ruleFile5m`、`ruleSensitiveFileHours`、`ruleAdFailEvents`)統一改查 `limit + 1` 筆並採固定時間由新到舊排序(`ruleSensitiveFileHours` 補 `ORDER BY h DESC, account ASC`),超限保留最新 `limit` 筆、截斷較早時段並回傳 `truncated: true`;`computeFindings` 收到任一 `truncated` 即設 `dataComplete = false` 並於 `incompleteReasons` 註明被截斷資料集。
  - **B3(NF-7 預設停用,`infra/store/nas.ts`、`modules/nas/{settings,rules,routes}.ts`)**:新增設定欄位 `fileLogSilentEnabled`(布林,預設 `false`),預設不執行 NF-7、規則目錄標「停用」並說明原因(NQ26 30 分鐘無檔案日誌為常態,防禦規避由 NB-7、NC-7 偵測);開啟後沿用 `thresholds['NF-7']`。
  - **M1(逾時回退同時間長度最近一次結果,`modules/nas/service.ts`)**:新增 `latestFindingsBySpan`(key 為時間長度分鐘數 + 設定版本,設定更新時清除),逾時且在 `FINDINGS_STALE_MAX_MS`(5 分鐘)內時即使跨分鐘亦回傳最近一次結果並標 `stale: true`、`dataComplete: false`。
  - **M2(規則輸入平行查詢,`modules/nas/service.ts`)**:`computeFindings` 將 `ruleAuthEvents`、`ruleConfigEvents`、`ruleFile5m`、`ruleSensitiveFileHours`、`heatRows`、`status()` 改用 `Promise.all` 平行執行,`ruleAdFailEvents` 維持在後。
  - **M3(TTL 下限改 2,`backend/src/ingest/config.ts`、`backend/src/config.ts`)**:`NETOPS_TTL_NAS_EVENTS_DAYS` 與 `NETOPS_TTL_NAS_FILE_OPS_DAYS` 下限由 1 改 2,設 1 時拋 `IngestConfigError` / `GatewayEnvError` 並寫明歸檔規則原因(不靜默改值),註解寫明須與 `deploy/clickhouse/apply-schema.sh` 的 `T_NAS_EV` / `T_NAS_FO` 一致(未改 `apply-schema.sh`)。
  - **N1–N4**:NA-8 規則目錄改 `partial` 註明 VPN 位址池與已知網段比對在 NS-10;`getFinding` 證據查詢改用選填 `accountExact` 完全比對(不改事件頁子字串查詢)且多 IP 發現不限單一 IP;NC-2 移除未由解析端產生的 `user_add`;`findings/{key}` OpenAPI 說明 key 會隨時間窗滑動改變且 404 訊息提示重新整理清單。
- 檔案:`backend/src/infra/store/nas.ts`、`backend/src/infra/clickhouse/nas-reader.ts`、`backend/src/modules/nas/{settings,rules,service,routes}.ts`、`backend/src/ingest/config.ts`、`backend/src/config.ts`、`backend/test/unit/{nas-rules,nas-api,nas-ingest,config}.test.ts`、`docs/archive/test-reports/2026-12-15-ns-8.md`
- 驗證:本機 `backend` `npm run typecheck`、`npm run build`、`npm test`(1,125 通過 / 0 失敗 / 0 略過)全數通過;`test:int` 本機未跑(Docker daemon 未啟動,待 CI `check:ingest-int` 執行)

## 2026-12-15 NS-8 群暉 NAS API、偵測規則、設定與權限(敏感變更:gateway-rbac.yaml)
- 工作項目:NS-8(`feature/nas-api`;`docs/NAS-SYSLOG-PLAN.md` §4.4、§5、§6、§8、NQ5–NQ8、NQ12、NQ14、NQ17、`docs/NAS-SYSLOG-PARSING.md` §6、`docs/archive/GEMINI-PROMPT-NS8.md`)
- 內容:
  - **設定與歷史(`infra/store/nas.ts`、`modules/nas/settings.ts`)**:沿用 NS-7 `nas/config.json` 並補 `readHistory()`、`clockSkewSec`(預設 120 秒);五類清單預設空陣列(不內建真實名單)並回報 `listStatus`(已設定 / 未設定);實作完整格式驗證(共用資料夾、帳號 `DOMAIN\user` 或本機帳號、IPv4 / CIDR、套件、Hyper Backup 工作、非上班時段、門檻、維護截止時間)與 `version` 樂觀鎖 409 `NETOPS_NAS_SETTINGS_VERSION_CONFLICT`。
  - **ClickHouse 唯讀查詢與 Redis 狀態(`infra/clickhouse/nas-reader.ts`、`infra/redis/nas-status.ts`)**:以 `netops_reader` + 常數表名 + `query_params` 實作熱力圖、總覽、事件/檔案明細、5 分鐘彙總排行、規則輸入查詢(含 S2 `nas_file_ops.sensitive=1` 與 NQ17 `ad_events` 4625/4771 來源 IP 對應);Redis 唯讀讀取主機狀態、丟棄數、轉送統計、ingest 心跳與 NAS 缺口(不暴露鍵名與實體路徑、不含帳號)。
  - **偵測規則引擎(`modules/nas/rules.ts`,純函式不依賴 Fastify)**:登記全部 30 條規則;實作有樣本之 NA-1~3(含 NQ17 AD 4625/4771 與查不到標示「SMB 失敗資料不完整」)、NA-6(NQ5 空管理員清單不判斷、空 IT 網段不降級)、NA-8、NF-1(含改副檔名升級 critical)、NF-2、NF-6(含 S2 敏感資料夾升級 critical)、NF-7、NC-2、NC-8、NB-7(維護中略過);18 條無樣本規則標 `pending-sample`(待樣本)不猜格式;連續時間窗合併為 1 筆(NQ6);預留選填 `correlation`(本批不填值)、`dataComplete`、`incompleteReasons`。
  - **API 路由與服務(`modules/nas/{service,routes}.ts`、`openapi.ts`、`config.ts`、`app.ts`)**:實作 §6.2 全部 11 支核心端點 + 匯出工作查詢/取消(共 13 支操作),含 OpenAPI 必填欄位、`x-audit-level`(`meta` / `body`)、CSV BOM 與公式注入防護(`shared/csv.ts`)、超過門檻轉工作模式(D6,僅建立者可查)、規則計算逾時保護與近期快取回退(不超過 10 秒)、ClickHouse 失敗統一 503 `NETOPS_CLICKHOUSE_UNAVAILABLE`。
  - **事件單來源 `nas`(`modules/incident/sources.ts`)**:新增 `code: 'nas'`(`finding` / `events` / `file-activity`),`sanitize` 嚴格白名單並遞迴剔除完整路徑(`path`/`pathTo`/`fname`)與 `message` 原文;`keysOf` 抽出 `account`、`ip`、`host`(不自行新增 `IncidentKeyType`);確認 SQL Server schema 無需 migration。
  - **權限設定(敏感變更,`deploy/gateway-rbac.yaml`)**:新增群組 `netops.group.nas`(圖示 `server`,已於 `icons.ts` 登記)與 9 個選單/按鈕節點;依 Gateway `BACKEND-GUIDE.md` §6.1(`menu` 只綁 `.read`)將 `netops.nas-settings.write` 掛於按鈕 `netops.nas-settings.edit`;`netops-admin` 全授、`netops-viewer` 只給 `netops.nas-overview.read` 與 `netops.nas-heatmap.read`(NQ8)。
- 檔案:`backend/src/infra/store/{nas,index}.ts`、`backend/src/infra/redis/nas-status.ts`、`backend/src/infra/clickhouse/nas-reader.ts`、`backend/src/modules/nas/{settings,rules,service,routes}.ts`、`backend/src/modules/incident/sources.ts`、`backend/src/{openapi,config,app}.ts`、`deploy/gateway-rbac.yaml`、`backend/test/unit/{nas-rules,nas-api}.test.ts`、`backend/test/integration/nas-api.int.test.ts`、`docs/archive/test-reports/2026-12-15-ns-8.md`
- 驗證:本機 `backend` `npm run typecheck`、`npm run db:check-2012`、`npm test`(1,120 通過 / 0 失敗 / 0 略過)、`npm run build` 全數通過;`test:int` 本機未跑(Docker daemon 未啟動,待 CI `check:ingest-int` 執行)

## 2026-12-15 NS-5b 遮罩效能測試偶發失敗(量測方式)
- 工作項目:NS-5b 後續(`fix/nas-mask-perf-test`)
- 內容:develop pipeline 1781 `check:backend` 偶發失敗:`nas-receiver-mask.test.ts`「惡意輸入耗時」以 10 次中的**最大值**比較 8 KB 與 64 KB,CI 主機單次 GC / 排程停頓(巢狀 `[` `]` 64 KB 一次 14 ms、8 KB 0.19 ms)被誤判為非線性。改為每組量 21 次:**單次 < 50 ms 仍檢查最大值**;**線性成長改比較中位數**。門檻(50 ms、`max(8 KB × 20, 10 ms)`)不變,`maskNasRaw` 程式不變。
- 檔案:`backend/test/unit/nas-receiver-mask.test.ts`
- 驗證:該測試連續執行 30 次全部通過;`npm test` 1095 通過 / 0 失敗;`tsc --noEmit` 通過;另以刻意 O(n²) 的函式套同一量測方式,中位數 64 KB 543 ms > 上限 227 ms,仍會被抓到。

## 2026-12-15 NS-7 MR !333 第 2 輪審查修正(B2、測試區 `nas_file_ops` TTL 改 2 天)
- 工作項目:NS-7 MR `!333`(`feature/nas-ingest`,審查意見 note 2139 / 需求方決定 note 2141,審查者 Claude)
- 內容:
  - **測試區 `nas_file_ops` TTL 改為 2 天**(取代 NQ1 測試區 1 天,正式區 30 天不變;避免 `ttl_only_drop_parts=1` 以 part 為單位提前刪除導致 02:30 歸檔昨日資料不完整):同步修改 `deploy/clickhouse/apply-schema.sh`(`T_NAS_FO='2 DAY'`)、`deploy/clickhouse/test-upgrade.sh`(`toIntervalDay(2)`)、`deploy/clickhouse/migrations/008-ns7-nas-syslog.sql` 註解、`backend/src/ingest/config.ts`(`NETOPS_TTL_NAS_FILE_OPS_DAYS` 測試區預設 2)、`deploy/test.env.example` 與 `docs/NAS-SYSLOG-PLAN.md` §4.3。
  - **B2 `nas-archive.ts` 註解與 `primaryOldest` 修正**:移除「`ttl_only_drop_parts=1` 仍保留昨日整天分區直到今天結束」之錯誤註解,恢復 `primaryOldest = addDays(today, -(ttl - 1))`(與 `archive.ts` 一致,註明須 `ttl >= 2` 才涵蓋完整昨日)。
  - **B2 整合測試與執行時段無關**:`nas.int.test.ts` 已改用今日最近 1 分鐘內時間(不受任何時段與 TTL 影響)並補 S2 移入敏感資料夾斷言。
- 檔案:`deploy/clickhouse/{apply-schema.sh,test-upgrade.sh,migrations/008-ns7-nas-syslog.sql}`、`deploy/test.env.example`、`backend/src/ingest/{config,nas-archive}.ts`、`backend/test/unit/{nas-archive,nas-ingest}.test.ts`、`backend/test/integration/nas.int.test.ts`、`docs/NAS-SYSLOG-PLAN.md`、`docs/archive/test-reports/2026-12-15-ns-7.md`
- 驗證:本機 `backend` `npm run typecheck`、`npm run build`、NS-7 單元測試(32/32);GitLab CI pipeline `#1787`(`16c0273`)全綠(`check:backend` `#6458` 1,095 通過 / 0 失敗、`check:frontend` `#6459`、`check:pa-collector` `#6460`、`check:ingest-int` `#6461`:`test-upgrade.sh` 含 `nas_file_ops` `toIntervalDay(2)` + `apply-schema.sh` 兩次冪等 + `test:int` 67 通過 / 0 失敗 + `dedupe-day.sh`)

## 2026-12-15 NS-7 MR !333 Claude 審查修正(B1、S1–S5)
- 工作項目:NS-7 MR `!333`(`feature/nas-ingest`,審查意見 note 2134 / 需求方決定 note 2135,審查者 Claude)
- 內容:
  - **B1(`008-ns7-nas-syslog.sql`)**:將 `nas_file_read_stage` 的 `PARTITION BY toYYYYMMDDHH(event_time)` 修正為 ClickHouse 26.3 支援的 `PARTITION BY toStartOfHour(event_time)`(修正 CI `check:ingest-int` `Code: 46 Unknown function toYYYYMMDDHH`)。
  - **S1(`nas-writer.ts`、`nas-ingest.test.ts`)**:新增 `chunkReadStageByHour()`,當單批 `nas_file_read_stage` 列跨越超過 50 個小時分區時依排序小時確定性拆批(附 `:p0`/`:p1` 去重子 token),避免觸發 ClickHouse `max_partitions_per_insert_block` 造成 `files` Stream 卡死;補單元測試。
  - **S2(需求方決定照建議,`nas-rows.ts`、`nas-rows.test.ts`、`NAS-SYSLOG-PARSING.md`)**:`WinFileService` `rename`/`move` 只要來源(`share`)或目的(`destShare`,跨共用資料夾時取 `path_to` 第一段)任一方命中敏感共用資料夾清單即標記 `sensitive = 1`;補齊 4 類單元測試(移入、移出、同資料夾內改名、跨兩非敏感資料夾)並同步解析文件。
  - **S3(`nas-archive.ts`、`nas-archive.test.ts`)**:`NasArchiver.tick()` 掃描 NAS 副本待重試清單的範圍由 ClickHouse 短 TTL 改依歸檔保留天數(`keepDays`,0=不刪時最多回溯 366 天),即使已超過測試區 `nas_file_ops` 1 天 TTL 仍可由本機主要檔補複製至 NAS;補單元測試。
  - **S4(需求方決定不搬移,`docs/archive/test-reports/2026-12-15-ns-7.md`)**:維持本機歸檔路徑 `/srv/giga-netops/{env}/nas-archive`,於測試報告 §5 列為已知風險。
  - **S5(`docs/archive/test-reports/2026-12-15-ns-7.md`、MR 描述)**:更新 migration 套用說明為「合併後由 CI 部署自動套用(`deploy-api-test` / `deploy-prod` 皆自動執行 `apply-schema.sh`);回滾步驟照檔頭」。
- 檔案:`deploy/clickhouse/migrations/008-ns7-nas-syslog.sql`、`backend/src/ingest/{nas-rows,nas-writer,nas-archive}.ts`、`backend/test/unit/{nas-rows,nas-ingest,nas-archive}.test.ts`、`backend/test/integration/nas.int.test.ts`、`docs/NAS-SYSLOG-PARSING.md`、`docs/archive/test-reports/2026-12-15-ns-7.md`
- 驗證:本機 `backend` `npm run typecheck`、`npm run build`、`npm test`(1,095 通過 / 0 失敗 / 0 略過);GitLab CI pipeline `#1785`(`4af0457`)全綠(`check:backend` `#6450`、`check:frontend` `#6451`、`check:pa-collector` `#6452`、`check:ingest-int` `#6453`:`test-upgrade.sh` + `apply-schema.sh` 兩次冪等 + `test:int` 67 通過 / 0 失敗 + `dedupe-day.sh`)

## 2026-12-15 NS-7 群暉 NAS Syslog ClickHouse 資料表、ingest 即時寫入與每日雙份 Parquet 冷歸檔
- 工作項目:NS-7(`feature/nas-ingest`;`docs/NAS-SYSLOG-PLAN.md` §3.4、§4.2–§4.3、§7、§8、NQ1、NQ4、NQ10、NQ19、NQ21、`docs/NAS-SYSLOG-PARSING.md`、`docs/archive/GEMINI-PROMPT-NS7.md`)
- 內容:
  - **ClickHouse migration(敏感變更,只寫不套)**:新增 `deploy/clickhouse/migrations/008-ns7-nas-syslog.sql`,建立 `nas_events`(依 PARSING §5 新增 `event_id`、`seq_id`,action 新增 `share_access`、`user_modify`)、`nas_file_ops`(新增 `received_at`、`account_type`、`is_dir`、`file_size_bytes`、`seq_id`)、非敏感 Read 短 TTL 暫存表 `nas_file_read_stage`(1 小時分區 TTL,確保 NQ4 非敏感 Read 不進 `nas_file_ops` 但由 MV 精確彙總且去重)、`nas_file_5m`(含 `uniq_dirs`、`top_ext_to`)、`nas_heat_{5m,1h,1d}` 與 11 個物化檢視;更新 `apply-schema.sh`(代入 `{{TTL_NAS_EVENTS}}`、`{{TTL_NAS_FILE_OPS}}`、`{{TTL_NAS_FILE_5M}}` 與 `modify`)與 `test-upgrade.sh`(MV 數 11 → 22 與 NAS 表 TTL 檢查)。
  - **設定讀取(`backend/src/infra/store/nas.ts`)**:定義 `NasConfigFile`、`createNasStore()` 與依 `mtime` 熱更新的 `createNasConfigReader()`,可供 `netops-ingest` 唯讀掛載 `/data:ro` 讀取 `nas/config.json`(缺檔或空清單 = 空集合,不編造預設值)並供 NS-8 沿用。
  - **解析純函式(`backend/src/ingest/nas-rows.ts`)**:實作線性狀態機 `parseNasSyslog()`(O(n) 無回溯正則),支援 RFC 5424 跳脫、UTF-8 BOM、`Connection`(`0x0015`/`0x0014`/`0x0004`/未知)、`System`、`WinFileService`(`delete`/`rename` 與假設格式 `write`/`create`/`move`/`read`)、帳號正規化、`fname` 切分、`fsize`、NQ4 `storeDetail` 過濾、NQ19/NQ21 縱深防禦丟棄 `0x0014` `arg_5` 權杖、解析失敗進 `other` 不丟棄且不含 SD 原文。
  - **即時寫入與落後告警(`backend/src/infra/redis/nas-ingest.ts`、`backend/src/ingest/nas-writer.ts`、`main.ts`、`config.ts`)**:`NasWriter` 以 consumer group `ch-writer` 即時消化兩條 Stream(預設 1 秒 / 1,000 筆),寫入 ClickHouse 成功才 `XACK`,去重 token `nas:{events|files}:{firstId}_{lastId}`;心跳記錄待處理筆數、最舊未處理年齡、`nasState`(`ok`/`lagging`/`gap`/…)、`nasLagAlert`(預設 10 分鐘 `lagging`、30 分鐘告警)與遺漏區間(寫入 `netops:ingest:gaps`)。
  - **每日雙份 Parquet 冷歸檔(NQ10,`backend/src/ingest/nas-archive.ts`、`backend/src/infra/clickhouse/archive.ts`)**:`NasArchiver` 先寫本機主要一份(`/archive-nas-local`,完成雜湊與 `netops_cold` 列數核對)再複製 NAS 副本(`/archive-nas`,核對雜湊);NAS 標記檔缺失回 `nas-missing`、NAS 失敗記 `nasCopy: failed` 並每小時重試,絕不影響或刪除本機那份;`nas_file_ops` 僅歸檔 `sensitive = 1`(0 筆時不建檔仍記 manifest `ok`);`nas_events` 匯出 SQL 防禦性替換 `0x0014` `arg_5`。
  - **部署與腳本(敏感變更)**:`deploy/host2-setup-pa-archive.sh` 新增 `nas` 參數建立本機主要 + NAS 副本目錄與標記檔;`deploy/docker-compose.yml` 掛載 `/data:ro` 與雙份 `nas-archive`(預設 `NETOPS_NAS_ARCHIVE_ENABLED=0`,缺目錄不擋部署);更新 `deploy/{test,netops-prod}.env.example` 與 `.gitlab-ci.yml`(`check:ingest-int` 掛載與 `unset` 清單)。
  - **測試**:新增 `nas-rows.test.ts`、`nas-ingest.test.ts`、`nas-archive.test.ts`(29 項單元測試)與 `nas.int.test.ts`(真 Redis + 真 ClickHouse 整合測試),並撰寫測試報告 `docs/archive/test-reports/2026-12-15-ns-7.md`。
- 檔案:`deploy/clickhouse/{migrations/008-ns7-nas-syslog.sql,apply-schema.sh,test-upgrade.sh}`、`deploy/{docker-compose.yml,host2-setup-pa-archive.sh,test.env.example,netops-prod.env.example}`、`.gitlab-ci.yml`、`backend/src/infra/store/{nas,index}.ts`、`backend/src/infra/clickhouse/{index,archive}.ts`、`backend/src/infra/redis/nas-ingest.ts`、`backend/src/ingest/{nas-rows,nas-writer,nas-archive,archive,config,main}.ts`、`backend/test/fixtures/fake-ingest.ts`、`backend/test/unit/{nas-rows,nas-ingest,nas-archive}.test.ts`、`backend/test/integration/nas.int.test.ts`、`docs/archive/test-reports/2026-12-15-ns-7.md`
- 驗證:`backend` `npm run typecheck`、`npm run db:check-2012`、`npm test`(1,092 通過 / 0 失敗 / 0 略過)、`npm run build` 全數通過;`test:int` 本機未跑(Docker daemon 未啟動,待 CI `check:ingest-int` 執行)

## 2026-12-15 NS-5b MR !331 Claude 審查修正(M1)
- 工作項目:NS-5b MR `!331`(`feature/nas-mask-token`,審查意見 note 2124,審查者 Claude;需求方指示由 Claude 直接修正)
- 內容:
  - M1:`maskNasRaw()` 的 fail-closed 原本只在同一段已讀到 `event_id="0x0014"` 時生效;`arg_5` 排在 `event_id` 之前且值未正常結尾(含未跳脫 `]` 或被截斷)時會整段放行。改為 `arg_5` 未閉合時,除非已先讀到 `event_id` 且不是 `0x0014`,一律自 `arg_5="` 起遮至結尾(新增 `eventIdSeen` 旗標)。
  - `nas-receiver-mask.test.ts` fail-closed 案例補 3 項斷言:`arg_5` 在前且含未跳脫 `]`、`arg_5` 在前且截斷、已讀到 `0x0004` 時未閉合 `arg_5` 不誤遮。
  - S1(MSGID 與 SD 間多空白)、S2(`event_id` 值含空白)為非 DSM 格式、僅偽造來源可觸發,列為已知限制,本次不改。
- 檔案:`backend/src/nas-receiver/mask.ts`、`backend/test/unit/nas-receiver-mask.test.ts`、`docs/archive/test-reports/2026-12-15-ns-5b.md`
- 驗證:`backend` `npm run typecheck`、`npm run build`、`npm test`(1063 通過 / 0 失敗)

## 2026-12-15 NS-5b 接收端 DSM 登入權杖遮罩
- 工作項目:NS-5b(`feature/nas-mask-token`;`docs/NAS-SYSLOG-PLAN.md` §8、§10 NQ19、`docs/NAS-SYSLOG-PARSING.md` §2、`docs/archive/GEMINI-PROMPT-NS5b.md`)
- 內容:
  - 新增 `backend/src/nas-receiver/mask.ts` 純函式 `maskNasRaw(raw)`:嚴格 O(n) 線性狀態機掃描 RFC 5424 STRUCTURED-DATA,僅替換 `[synolog@6574 ...]` 且同一段含 `event_id="0x0014"` 的 `arg_5` 值為 `<redacted>`,其餘位元組(含鍵名、其他參數、`[meta ...]`、BOM 與 MSG)原樣保留;非目標事件(含 `0x0004` `arg_5="CIFS"`、`0x0015`、`System`、`WinFileService`、BSD 格式、無 `arg_5`)原樣回傳;正確處理 `\"` / `\\` / `\]` 跳脫與偽造 `arg_5="` 字樣;值未閉合或格式損毀時採 fail-closed 自 `arg_5="` 起整段遮罩。
  - 更新 `backend/src/nas-receiver/server.ts`:在 `onFrame` 寫入 Redis 與放入 `mirror.enqueue` 之前呼叫 `maskNasRaw(raw)`,確保 Redis 與正式區轉送測試區共用同一份已遮罩內容,並於記憶體 `NasReceiverCounters` 新增 `masked` 計數(不新增 Redis 鍵、日誌絕不印訊息內容)。
  - 新增 `backend/test/unit/nas-receiver-mask.test.ts`(6 項單元與接收流程整合測試:遮罩前後逐字比對、非目標不動、跳脫與偽造、fail-closed 截斷/壞格式、8 KB / 64 KB 惡意輸入線性耗時 < 50 ms、整合 `createNasReceiverServer` + 假 Redis + 假 mirror 含超長截斷落於權杖中間驗證)。
- 檔案:`backend/src/nas-receiver/mask.ts`、`backend/src/nas-receiver/server.ts`、`backend/test/unit/nas-receiver-mask.test.ts`、`docs/archive/test-reports/2026-12-15-ns-5b.md`
- 驗證:`backend` `npm run typecheck`、`npm run build`、`npm test`(1063 通過 / 0 失敗);`test:int` 沒有跑(未改動 `infra/redis/nas-receiver.ts` 與啟動流程,詳見 `docs/archive/test-reports/2026-12-15-ns-5b.md`)

## 2026-12-15 NS-2 MR !329 Claude 審查修正(M1–M3、S1–S7)
- 工作項目:NS-2 MR `!329`(`feature/nas-parsing`,審查意見 note 2113,審查者 Claude)
- 內容:
  - **M1 + S7(`docs/NAS-SYSLOG-PLAN.md` §3.4)**:區分測試區初測 1,300 筆/2 小時(近全天平均)與上班尖峰 30 筆/分 ≈ 3,600 筆/2 小時,改以 3,600 筆/2 小時重算加開 Write / Create / Move 後的 3 倍 / 10 倍 / 30 倍情境(10,800 / 36,000 / 108,000 筆/2 小時),明寫中度(10 倍)起即超過 `NAS_FILES_MAXLEN=15,000`,現況表補上尖峰 Redis 2.9 MB 並放回主機 2 WSL 記憶體吃緊說明。
  - **M2(`docs/NAS-SYSLOG-PARSING.md` §2、§7、`docs/archive/test-reports/2026-12-15-ns-2.md`)**:補上正式區寫 Redis 後原文轉送測試區的權杖外流路徑,記錄需求方 2026-12-15 決定改由接收端寫 Redis 與轉送前遮罩 `0x0014` `arg_5`(另開 NS-5b 實作,不在本 MR),測試區與正式區 NS-7 亦維持防禦性丟棄與 Parquet 遮罩。
  - **M3 + S6(`docs/NAS-SYSLOG-PARSING.md`、`backend/test/unit/nas-receiver.test.ts`)**:樣本中的隨機副檔名與檔名已全數改為假值(`report01.abcxyz` 等)並全文複查無樣本原值;範例與測試假 IP 改用 RFC 5737 文件位址(`192.0.2.10`–`12`)。
  - **S1 / S2 / S3 / S4 / S5(`backend/src/nas-receiver/syslog.ts`、`backend/test/unit/nas-receiver.test.ts`)**:非空未知 `APP-NAME` 一律保守進 `events`(僅 `APP-NAME` 為 `-` 時才看 `synotype`);SD 參數格式不符直接回傳 `''`;修正 `SD_PARAM_SCAN_LIMIT` 與測試檔頭註解;補上 S1/S2/S5 邊界測試與 64 KB(`NAS_MAX_MESSAGE_BYTES` 上限)惡意 SD 輸入 ReDoS 測試(< 50 ms)。
- 檔案:`docs/NAS-SYSLOG-PLAN.md`、`docs/NAS-SYSLOG-PARSING.md`、`backend/src/nas-receiver/syslog.ts`、`backend/test/unit/nas-receiver.test.ts`、`docs/archive/test-reports/2026-12-15-ns-2.md`
- 驗證:`backend` `npm run typecheck`、`npm run build`、`npm test`(1057 通過 / 0 失敗,含 `nas-receiver.test.ts` 26/26 通過)

## 2026-12-15 NS-2 群暉 NAS Syslog 解析對照表、容量重算與接收端分流修正
- 工作項目:NS-2(`feature/nas-parsing`;`docs/NAS-SYSLOG-PLAN.md` §3.4、§8、`docs/archive/GEMINI-PROMPT-NS2.md`)
- 內容:
  - 新增 `docs/NAS-SYSLOG-PARSING.md`,依 2026-12-15 實收 12 筆遮罩樣本(全數以假值重寫,不進原始樣本)寫明 RFC 5424 共通格式、跳脫與 BOM 規則、`0x0014` `arg_5` 權杖丟棄與 Parquet 遮罩規定、`Connection` / `System` / `WinFileService` 欄位對照、AD / 本機帳號正規化、`fname` 改名拆分、`fsize` 解析、與 §4.2 DDL 差異建議、四大類 30 條規則覆蓋度對照(有 4 / 部分 8 / 未實測 18,其中 NA-1~3 SMB 登入失敗為 DSM 不記錄)及兩項待決事項。
  - 重算 `docs/NAS-SYSLOG-PLAN.md` §3.4 容量(現況實測與加開 Write / Create / Move 假設估算分開呈現),並移除已實測確認的〔待實測〕標記。
  - 修正 `backend/src/nas-receiver/syslog.ts`(依需求方 2026-12-15 決定方案 1):線性掃描前 2 KB 取出 `[synolog@6574 ...]` 的 `synotype` 並剝除 MSG 開頭 UTF-8 BOM;`Connection` / `System` 一律進 `events`,僅 `WinFileService`(APP-NAME 或 `synotype`)進 `files`,移除其餘推測 APP-NAME 與 `hasFileTransferFeature()` 內文比對,消除系統訊息誤分進短保留 `files` 的風險;補齊實測格式單元測試並移除對應 `TODO(NS-2)`。
- 檔案:`docs/NAS-SYSLOG-PARSING.md`、`docs/NAS-SYSLOG-PLAN.md`、`backend/src/nas-receiver/syslog.ts`、`backend/test/unit/nas-receiver.test.ts`、`docs/archive/test-reports/2026-12-15-ns-2.md`
- 驗證:`backend` `npm run typecheck`、`npm run build`、`npm test`(1055 通過 / 0 失敗);`test:int` 未執行(未改動 Redis 寫入與啟動流程),詳見 `docs/archive/test-reports/2026-12-15-ns-2.md`

## 2026-12-15 NS-5 MR !327 第 2 輪 Claude 審查修正(N1、B1–B3)
- 工作項目:NS-5 MR `!327`(`feature/nas-receiver`,審查意見 note 2102,審查者 Claude)
- 內容:
  - **N1(`nas-receiver/server.ts`)**:將 TLS 握手逾時雙保險由 `rawSocket.setTimeout` 改為 `WeakMap<net.Socket, Timeout>` + `setTimeout`,並於 `handleSocket`(`secureConnection`)透過 `_parent` 與 `rawSocket` `close` 清除計時器,修正已握手連線安靜超過 `tlsHandshakeTimeoutMs`(10 秒)被誤切並記 `tlsErrors` 的問題;補上 N1 單元測試(握手後安靜 260 ms > 120 ms 且 < 1000 ms 不斷線、`tlsErrors === 0`)。
  - **B3(`nas-receiver/server.ts`)**:於 `onFrame` 與 `onMalformed` 開頭加 `if (socket.destroyed) return;`,防止同一個 chunk 觸發斷線後仍將剩餘 frame 寫入 Redis。
  - **B2(`nas-receiver/framer.ts`)**:於 `detect` 數字開頭分支補上取捨註解(RFC 5424 / 3164 均以 `<PRI>` 開頭)。
  - **B1(`docs/archive/test-reports/2026-12-15-ns-5.md`)**:補上 `bad71cce` 與 CI `#1763` 全綠結果、新增 N1 原因與修法。
- 檔案:`backend/src/nas-receiver/{server,framer}.ts`、`backend/test/unit/nas-receiver.test.ts`、`docs/archive/test-reports/2026-12-15-ns-5.md`
- 驗證:`backend` `npm run typecheck`、`npm run build`、`npx tsx --test test/unit/nas-receiver.test.ts`(23 通過 / 0 失敗)

## 2026-12-15 NS-5 MR !327 Claude 審查修正(M1–M4、建議 1–11;敏感變更)
- 工作項目:NS-5 MR `!327`(`feature/nas-receiver`,審查意見 note 2099,審查者 Claude)
- 內容:
  - **M1(`infra/redis/nas-receiver.ts`、`nas-receiver/main.ts`)**:新增 `waitReady(timeoutMs)` 等待 ioredis `ready` 後才 `ping()`,修正 `enableOfflineQueue: false` 啟動立刻 reject 造成重啟迴圈;抽出可測試的 `startNasReceiver()`、加上 `stop()` 防重入與 `clientCaConfigured` 啟動日誌。
  - **M2(`infra/redis/nas-receiver.ts`、`nas-receiver/server.ts`)**:移除丟棄與連線數路徑的逐筆即時 Redis 寫入,改在記憶體累加並由計時器每 2 秒批次 `flushGlobalStatus` / `flushHostStatus`(含背壓硬上限丟棄),且單一連線異常比例過高時主動 `destroy` 斷線。
  - **M3 / 建議 4(`nas-receiver/syslog.ts`)**:移除 `FILE_TRANSFER_MSG_RE` 連續 `.*` 改為前 2 KB 線性 `indexOf` 消除 ReDoS(8 KB 惡意輸入實測 < 1 ms);移出 `smbd` / `smb` / `ftpd` / `afpd` / `webdav` 推測值,確保登入事件保守進 `events`。
  - **M4(`infra/redis/nas-receiver.ts`、`nas-receiver/config.ts`、`deploy/{docker-compose.yml,test.env.example,netops-prod.env.example,RUNBOOK-nas.md}`)**:預設 `MAXLEN` 調降為 `events 15,000 / files 15,000`,新增 `NAS_REDIS_BUDGET_BYTES`(預設 256 MiB)啟動時強制驗證最壞情況容量不超標,RUNBOOK 補上 `memory usage` 與 `info memory`。
  - **建議 1–3、5–11**:`framer.ts` octet 長度前綴錯誤回報 `fatal: true` 直接關閉連線;`server.ts` 改為單連線(`NAS_MAX_MESSAGES_PER_CONN_PER_SEC=800`) + 全域兩層速率限制、閒置計時改以「未產生完整訊息」防慢速 1-byte 佔位、TLS `tlsClientError` / `connection` 雙保險確保握手逾時關閉連線、定時寫入轉送統計至 `netops:nas:status:_mirror`;`.gitlab-ci.yml` 兩區補齊所有 NAS 變數 `unset`;`host2-nas-pki.sh` 補 `--force` 備份、`-checkip` SAN 檢查與無 pipefail 管線修正;`host3-nas-pki.sh` 補目錄 root 權限防 TOCTOU 與註解修正;`RUNBOOK-nas.md` 補工作目錄、主機 2 防火牆檢查、`XRANGE` 起點時間、只關閉轉送與憑證到期更新章節;補強單元與整合測試(22 項單元測試、4 項整合測試)並更新測試報告。
- 檔案:`backend/src/infra/redis/nas-receiver.ts`、`backend/src/nas-receiver/{config,framer,syslog,server,main}.ts`、`backend/test/unit/nas-receiver.test.ts`、`backend/test/integration/nas-receiver.int.test.ts`、`deploy/{docker-compose.yml,test.env.example,netops-prod.env.example,host2-nas-pki.sh,host3-nas-pki.sh,RUNBOOK-nas.md}`、`.gitlab-ci.yml`、`docs/archive/test-reports/2026-12-15-ns-5.md`
- 驗證:`backend` `npm run typecheck`、`npm run build`、`npm test`(1053 通過 / 0 失敗)、`bash -n deploy/host{2,3}-nas-pki.sh` 通過;本機未啟動 Docker daemon 故 `test:int` 待新 CI pipeline `check:ingest-int` 驗證

## 2026-12-15 NS-5 群暉 NAS Syslog 接收容器與 NS-6 上架手冊(敏感變更)
- 工作項目:NS-5(`netops-nas-receiver`)、NS-6(`deploy/RUNBOOK-nas.md`)
- 內容:
  - **Redis 存取層(`backend/src/infra/redis/nas-receiver.ts`)**:新增 `netops:nas:log:events`(MINID ~ 2 天 + MAXLEN ~ 上限)、`netops:nas:log:files`(MINID ~ 2 小時 + MAXLEN ~ 上限)、`netops:nas:status:{host}`、`netops:nas:hosts` 與固定鍵 `netops:nas:status:_dropped`(非白名單主機不組鍵)之 Lua 原子寫入與狀態更新函式。
  - **接收程式(`backend/src/nas-receiver/{config,framer,syslog,mirror,server,main}.ts`)**:實作 TCP / TLS(:51296,`test` / `prod` 強制 TLS、支援可選雙向 TLS)、RFC 6587 octet-counting 與換行分框(含跨封包分段、黏包、8 KB 超長截斷對齊、錯誤前綴復原)、RFC 5424 / 3164 `HOSTNAME` 解析與分流純函式(標明 NS-2 回來校對)、白名單 / 連線數 / 每秒筆數 / 閒置逾時 / Redis 並發上限防護、不印訊息內容日誌、存活檔健康檢查(不多開埠),以及正式區(`GW_ENV=prod` 限定)背景 TLS 轉送測試區模組(佇列筆數與位元組上限、5 秒逾時、最多重試 1 次、防轉送迴圈)。
  - **部署與機密腳本(敏感變更)**:`deploy/docker-compose.yml` 新增 `netops-nas-receiver` 與 `nas-ingress` 網路(目錄掛載 `/run/nas-tls:ro`,缺憑證不影響既有服務部署);`.gitlab-ci.yml` 的 `check:ingest-int` 加入 `backend/src/nas-receiver/**/*`,於 `deploy-api-test` 與 `deploy-prod` 加入 `NETOPS_NAS_RECEIVER=0|1` 開關(預設 `0`,開啟時以 `--no-deps --wait --force-recreate` 獨立啟動並防掛載 `ca.key`);補齊 `deploy/{test.env.example,netops-prod.env.example}`;新增 `deploy/{host2,host3}-nas-pki.sh` TLS CA / 伺服器憑證與轉送 CA 匯入腳本;撰寫 `deploy/RUNBOOK-nas.md`。
- 檔案:`backend/src/infra/redis/nas-receiver.ts`、`backend/src/nas-receiver/*.ts`、`backend/test/unit/nas-receiver.test.ts`、`backend/test/integration/nas-receiver.int.test.ts`、`deploy/{docker-compose.yml,test.env.example,netops-prod.env.example,host2-nas-pki.sh,host3-nas-pki.sh,RUNBOOK-nas.md}`、`.gitlab-ci.yml`、`docs/archive/test-reports/2026-12-15-ns-5.md`
- 驗證:`backend` `npm run typecheck`、`npm run build`、`npm test`(1044 通過 / 0 失敗)、`bash -n deploy/host{2,3}-nas-pki.sh` 通過;本機未啟動 Docker daemon,未於本機執行 `test:int`(待 GitLab CI `check:ingest-int` 驗證);詳見 `docs/archive/test-reports/2026-12-15-ns-5.md`

## 2026-12-14 KB-1 測試區驗收修正(B1–B6、B8;無 migration / 無部署變更)
- 工作項目:KB-1 測試區驗收修正(`docs/archive/test-reports/2026-12-14-kb-1-uat.md` §4 B1–B8;分支 `fix/kb-1-uat-findings`,待 Claude 審查)
- 內容:
  - **B1(`infra/ms-update-catalog.ts`)**:`mergeMsrcItems` 跨月合併改取最早出現月份的 `publishedAt`、`releaseId`、`title`,CVE 與產品清單照常合併;下次同步 `upsertItems` 自動覆寫改正舊 `kb_item`。
  - **B2(`infra/ms-update-catalog.ts`)**:`DEFAULT_MSRC_MAX_BYTES` 調高至 64 MB、`DEFAULT_MSRC_TIMEOUT_MS` 調高至 45 秒(程式預設值調整,不新增必填環境變數;逐月串行抓取與解析)。
  - **B3 / B4(`infra/ms-update-catalog.ts`)**:部分月份失敗時輸出 `warn` 日誌記錄各失敗月份 `releaseId` 與錯誤類型(不記回應內容);`lastError` 區分有舊快取與無快取月份,明確列出沒有資料的月份。
  - **B5(`infra/db/kb-catalog.ts`、`infra/ms-update-catalog.ts`、`modules/endpoints/{kb-catalog,kb-catalog-service}.ts`)**:依需求方 2026-12-14 決定排除 Hotpatch。`KB_CATEGORIES` 新增 `hotpatch`(免改 schema / migration);`classifyMsrcKb` 將 `Security Hotpatch Update` 歸類為 `hotpatch` 且 `isLcu = false`;`evaluateEndpointKbState` / `computeKbCatalogItem` 排除於推算需要未裝(`neededCount: null`);首次同步不自動進入 `observing`。
  - **B6(`modules/endpoints/kb-catalog-service.ts`)**:`GET /v1/kbs` 與 `GET /v1/kbs/:kb` 的 `sources.msrc` 補上即時計算的 `cooldownRemainingSec`,供前端頁面載入即同步倒數狀態。
  - **B8(`infra/db/kb-catalog.ts`、`modules/endpoints/kb-catalog-service.ts`)**:`SetKbStatusInput` 新增 `recordHistory` / `fromStatusOverride`,並新增只做 INSERT 的 `appendHistory`;「儲存 + 建立事件單」保留先鎖樂觀鎖不留孤兒單(!316 S5)且改為僅寫入單筆狀態歷程(含 `fromStatus` 與 `incidentId`)。
  - **MR !319 第 2 輪審查 M1(`infra/db/kb-catalog.ts`、`modules/endpoints/kb-catalog.ts`)**:`upsertItems` SQL UPDATE 與 `mergeCatalogSources` 改為已存 `published_at` 嚴格較早時保留原本的 `title`、`published_at`、`release_id`,避免 4 個月視窗滾動後 B1 復發;`category`、`is_lcu`、`products`、`cves` 等欄位照舊覆寫。
- 檔案:`backend/src/{infra/{ms-update-catalog.ts,db/kb-catalog.ts},modules/endpoints/{kb-catalog,kb-catalog-service}.ts}`、`backend/test/unit/{kb-catalog-infra,kb-catalog}.test.ts`、`docs/API.md`
- 驗證:`backend` `npm run typecheck`、`npm run db:check-2012`、`npm run build`、`npm test`(1031 通過 / 0 失敗);詳見 `docs/archive/test-reports/2026-12-14-kb-1-uat-fix.md`

## 2026-12-14 KB-1b MR !316 Claude 審查修正(M1、M2、S1、S3–S11;敏感變更)
- 工作項目:KB-1b MR !316(`feature/kb-1b-catalog-api`;Claude 2026-12-14 審查 note 2030 / 2035;含需求方 Q1/Q2 決定確認)
- 內容:
  - **M1(`modules/endpoints/kb-catalog.ts`、`kb-catalog-service.ts`)**:新增 `buildSupersededClosure()` 沿 `supersededBy` 計算傳遞閉包(深度上限 24、visited 防循環),於 `loadMergedDataset()` 算一次供清單、明細與電腦分布共用;電腦只要裝過閉包任一較新取代 KB 即回 `none`。
  - **M2 / S1(`modules/endpoints/kb-catalog-service.ts`、`kb-routes.ts`、`docs/API.md`)**:`POST /v1/kb-catalog-refreshes` 改為非同步背景執行並立即回 **202** `{ accepted: true, startedAt, retryAfter }`;冷卻於觸發前起算(失敗亦計時);移除 `refresh()` 重複呼叫 `syncCatalog()`,僅保留 provider `onSynced` 單一處同步。
  - **S3(`modules/endpoints/kb-routes.ts`)**:`PUT /v1/kbs/:kb/status` 補上 `'x-timeout-ms': 60000`。
  - **S4 / S5 / S11(`modules/endpoints/kb-catalog-service.ts`)**:使用者傳入 `incidentId` 前以 `IncidentService.get()` 驗證存在且 `keys` 含此 KB(不符回 400 `VALIDATION_FAILED`);`createIncident` 改為先 `setStatus` 樂觀鎖成功後才建立事件單並帶新 `version` 回寫 `incidentId`(409 不留孤兒單);`until < today` 僅於 `until` 有變動時檢查。
  - **S6 / S7(`deploy/gateway-rbac.yaml`,敏感變更)**:補登 `netops.kb-catalog.read`、`netops.kb-catalog.write` 兩筆權限節點;`netops.winupdate-kb.mark` 的 `includes` 補上 `netops.endpoint.read`。
  - **S8 / S9 / S10(`modules/endpoints/kb-catalog-service.ts`、`kb-catalog.ts`)**:僅於 Release Health `state === 'ready'` 建立已知問題基準;依 SmartIT `generatedAt`、MSRC `fetchedAt`、Release Health `fetchedAt` 與狀態版本快取 views,`detail` / `history` 不重建整個資料集;僅在 SmartIT 出現的 KB `publishedAt` 維持 `null`。
- 檔案:`backend/src/{app.ts,modules/endpoints/{kb-catalog,kb-catalog-service,kb-routes}.ts}`、`backend/test/unit/kb-catalog.test.ts`、`deploy/gateway-rbac.yaml`、`docs/API.md`
- 驗證:`backend` `npm run db:check-2012`、`npm run typecheck`、`npm run build`、`npm run openapi`、單元測試全數通過

## 2026-12-14 KB-1b Windows 更新 KB 目錄 API、每日排程、事件單連動與 RBAC(敏感變更)
- 工作項目:KB-1b(`feature/kb-1b-catalog-api`;`docs/WINUPDATE-KB-PLAN.md` §6.1、§6.2、§9、§11 Q9/Q11、`docs/API.md` §17.5;審查者:Claude)
- 內容:
  - `backend/src/modules/endpoints/{kb-catalog,kb-catalog-service,kb-routes}.ts`:新增 7 支 API(`GET /v1/kbs`、`/v1/kbs/export`、`/v1/kbs/:kb`、`/v1/kbs/:kb/endpoints`、`/v1/kbs/:kb/history`、`PUT /v1/kbs/:kb/status`、`POST /v1/kb-catalog-refreshes`),支援 SmartIT 推算分布(僅對 MSRC 適用產品推算需要未裝、已裝取代版不重複計入)、Windows 7 停止支援區(Q9)、新 LCU 自動進觀察中(Q11)、樂觀鎖 `version` 409、暫緩必填原因、手動更新 10 分鐘冷卻(429)、MSRC 連不到沿用舊資料不回 5xx、CSV 公式防護與 10,000 筆上限。日誌不印電腦使用者姓名。
  - `backend/src/modules/endpoints/service.ts`:新增 `kbInventory()` 重用既有 15 分鐘 SmartIT 快取,不額外查詢資料庫。
  - `backend/src/modules/incident/sources.ts`:事件單來源新增 `winupdate`(kinds `kb`/`known-issue`,白名單不含個資)、`INCIDENT_KEY_TYPES` 新增 `kb`;「開始觀察」可勾選自動開單,後續狀態變更與微軟已知問題新增自動寫入事件單時間軸。
  - `backend/src/openapi.ts`、`backend/src/app.ts`、`backend/src/print-openapi.ts`、`deploy/gateway-rbac.yaml`(敏感變更):新增 `netops.kb-catalog.{read,write}`、`netops.winupdate-page.read` includes 補上 `netops.kb-catalog.read`、新增按鈕 `netops.winupdate-kb.mark` 只授 `netops-admin`(`netops-viewer` 零權限)。
- 檔案:`backend/src/{app.ts,openapi.ts,print-openapi.ts,modules/endpoints/{service,kb-catalog,kb-catalog-service,kb-routes}.ts,modules/incident/sources.ts}`、`backend/test/{helpers.ts,unit/kb-catalog.test.ts}`、`deploy/gateway-rbac.yaml`、`docs/{API,PROJECT-MAP}.md`
- 驗證:`backend` `npm run typecheck`、`npm run build`、`npm run openapi`、`npm test` 全數通過

## 2026-12-14 KB-1a Windows 更新 KB 目錄 Schema、Migration、DB 存取層與 MSRC 抓取(敏感變更)
- 工作項目:KB-1a(`feature/kb-1a-schema-msrc`;`docs/WINUPDATE-KB-PLAN.md` §3、§5、`docs/DATABASE.md` §6;審查者:Claude)
- 內容:
  - `backend/src/infra/db/schema.ts`:新增 `kb_item`、`kb_status`(`row_ver` 樂觀鎖)、`kb_status_history`(只 INSERT)。不建 WSUS / 派送表(`kb_endpoint_state`、`kb_rollout*`、`ad_agent_job`)。
  - `backend/db/migrations/20261214025856_kb1-winupdate-catalog/`:以 `npm run db:generate` 產生並人工補齊 `NOT NULL`、冪等保護(`IF OBJECT_ID` / `sys.foreign_keys` / `sys.indexes`)與 `DENY UPDATE, DELETE ON OBJECT::[netops].[kb_status_history] TO [netops_app_role]`(只寫不套,不對任何資料庫執行 `db:migrate`)。
  - `backend/src/infra/db/kb-catalog.ts`:具名函式 `listItems` / `getItem` / `upsertItems` / `listStatuses` / `getStatus` / `setStatus`(交易 + `row_ver` 樂觀鎖 + 寫歷程)/ `ensureAutoStatus`(Q11 冪等自動狀態)/ `listHistory`,全數參數化與筆數上限、SQL Server 2012 相容。
  - `backend/src/infra/ms-update-catalog.ts` 與 `infra/store/endpoints.ts`:MSRC CVRF v3.0 公開 API(只送 GET、不帶公司資料、微軟 HTTPS 重導防護、逾時與大小上限、分月快取降級與 `msrc-catalog.json` 持久化)。
  - `backend/src/config.ts`:新增非機密環境變數 `NETOPS_KB_CATALOG_{ENABLED,BASE_URL,MONTHS,INTERVAL_MS,TIMEOUT_MS,MAX_BYTES,COOLDOWN_SEC}`。
  - **MR !315 審查修正(M1、M2、S1–S3)**:新增 `parseSupercedence` 拆分多值 `Supercedence` 並去重排除自身;逐產品先判斷 `.NET`/`Office`/`Defender`(含 `... on Windows 11`),`isLcu` 僅限純 Windows OS;`classifyFetchError` 對外只回固定文字、原始 `cause.code`/`message` 只記日誌;非 2xx 與重導主動呼叫 `res.body?.cancel()`;`DEFAULT_MSRC_MAX_BYTES` 調至 30 MB(上限 64 MB)。不動 migration。
- 檔案:`backend/src/{config.ts,infra/db/{schema,kb-catalog,index}.ts,infra/ms-update-catalog.ts,infra/store/endpoints.ts}`、`backend/db/migrations/20261214025856_kb1-winupdate-catalog/*`、`backend/test/{fixtures/msrc-cvrf-sample.json,unit/kb-catalog-infra.test.ts}`、`docs/{WINUPDATE-KB-PLAN,DATABASE,PROJECT-MAP}.md`
- 驗證:`backend` `npm run db:check-2012`、`npm run typecheck`、`npm run build`、`npm test` 全數通過

## 2026-12-14 AO 測試區驗收修正(P1–P4 與需求方 12-11 決定三項)
- 工作項目:驗收報告 `docs/archive/test-reports/2026-12-11-ao-3-7-uat.md` §3–§4 的 P1(高)、P2–P4(低)與觀察項;規格 `docs/archive/GEMINI-PROMPT-AO-UAT-FIX.md`(需求方 2026-12-14 改交 Claude;分支 `fix/ao-uat-findings`)
- 內容:
  - **P1(`ad-directory/core/{dn,vpn-groups}.ts`、`vpn/core/usage-consistency.ts`)**:測試區 PA 規則 `sourceUsers` 與 Group Mapping `includeGroups` 都是完整 DN(`cn=vpn-gsmc-bpm,ou=vpn group,dc=gsmc,dc=com,dc=tw`)。DN 解析集中到 `core/dn.ts`(`splitDnRdns` 支援 `\,` 跳脫、`normalizeDn`、`looksLikeDn`、`extractDomainFromDn`、`extractCnFromDn`;原 `usage-consistency.ts` 私有函式移除),`vpn-groups.ts` 再匯出。`parsePolicySourceUser` 遇到 DN 回傳 `{ domain, netbios: null, sam: CN 大寫, dn }`;新增 `buildAdGroupIndex` + `matchParsedSourceUserGroups`(DN 先比 `ad_object.dn`,再比 (網域, sam),sam 找不到才比 (網域, name)),`resolveVpnGroups`、`computeVpnConsistencyCheck`(停用規則)、`matchGroupMappingEntry` 三處共用。V6 `authorizedGroupsChecked = 0` 時前端不再顯示「全部有使用」。
  - **P2(`ad-directory/core/mask.ts`、`config.ts`、`app.ts`、`ad-directory/{service,core/health,core/vpn-groups}.ts`)**:Windows 內建群組(Builtin 名單只在 `CN=Builtin`、Users 名單只在 `CN=Users`,name 與 sam 都等於預設名稱)的說明只放過微軟預設片語(`密碼編譯`、`密碼複寫`、`password replication` 等),其餘文字照常判斷;清單 `config.ad.dirBuiltinGroups`(選填 `NETOPS_AD_BUILTIN_GROUPS`,只能縮小)。物件清單 / 明細 / CSV / 異動(逐筆)/ VPN 群組 / 健康檢查改用 `maskObjectDescription`、`objectHasSuspectedPassword`、`maskObjectAttributeDiff`。依 security-auditor M1 收緊(不整欄豁免、防冒名)。
  - **P4(`incident/{sources,service}.ts`)**:新增 `parseTaipeiTimeRange`:`YYYY-MM-DD` 以 +08:00 解讀、終點取當天 23:59:59.999;沒有時區的日期時間視為 +08:00。證據推算範圍、`eventFrom/eventTo`、`occurredFrom/occurredTo`、清單 / timeline / stats 的 `to` 共用。
  - **NaNa 補姓名部門(`infra/mssql/smartit.ts`、`ad-directory/core/nana-enrich.ts`、`ad-directory/service.ts`、`app.ts`、`infra/db/ad-directory.ts`、`vpn/core/{ad-linkage,usage-consistency}.ts`)**:`createNanaPeopleSource` 重用 `fetchNanaPeople`;AD 部門空白或姓名空白 / 等於帳號、且帳號是工號時補 NaNa 姓名與主要部門(多部門取代號最小),快取 1 小時、失敗冷卻 5 分鐘、並行查詢共用一次連線;只在讀取路徑(`loadDirectoryDataset`、`getObject`)補值,同步與 diff 不經過;`AdObjectRow.personSource`(不寫資料庫)帶到清單、明細、成員、VPN 群組成員、權限盤點、V6 名單。日誌只記錯誤分類與筆數。
  - **權限盤點 ⑥(`vpn/core/ad-linkage.ts`)**:`isMobileVpnOs`(iOS / iPadOS / Android)另列 `mobileVpnMachines`、`summary.mobileVpnMachines`,不計入 `unmanagedVpnMachines`、`totalAnomalies`。
- 檔案:`backend/src/{app.ts,config.ts,infra/db/ad-directory.ts,infra/mssql/smartit.ts,modules/ad-directory/{service.ts,core/{dn,mask,health,nana-enrich,vpn-groups}.ts},modules/incident/{service,sources}.ts,modules/vpn/core/{ad-linkage,usage-consistency}.ts}`、`backend/test/unit/{ao6-vpn-usage-consistency,ao7-smartit-linkage,ao-uat-p2-builtin-mask,ao-uat-p4-taipei-range,ao-uat-nana-enrich}.test.ts`、`docs/API.md`
- 驗證:見 `docs/archive/test-reports/2026-12-14-ao-uat-fixes.md`。

## 2026-12-11 AO-6 / AO-7 / N6–N13 MR !301 Claude 審查修正(M1、M2、S1–S4、S6)
- 工作項目:MR !301(`feature/ao-6-7-n-fixes`)Claude 2026-12-11 審查意見 M1、M2、S1–S4、S6
- 內容:
  - **M1(`pa-collector/netops_pa/policies.py`、`backend/src/modules/pa-policy/core.ts`、`backend/src/modules/vpn/core/usage-consistency.ts`)**:`PolicyWorker.fetch_and_save` 將 `GROUP_MAPPING_CMD` 與 `parse_group_mappings` 移入獨立 `try/except`,單獨失敗時不寫入 `groupMappings`、僅記錯誤類別名稱於 `groupMappingsError`(不含原文),`rules` / `objects` / `hits` 與 `status="ok"` 照常寫入快照;`parseSnapshot` 解析 `groupMappingsError`,V7 顯示失敗原因且其餘 3 項照常檢查。
  - **M2(`backend/src/infra/clickhouse/reader.ts`、`backend/src/modules/vpn/{query-service,core/usage-consistency}.ts`)**:`vpnTrafficByUserRule` 新增獨立輕量 `GROUP BY rule` 查詢回傳 `ruleHits`(不受 50,000 列使用者維度上限影響),`neverHitRules` 改依 `ruleHits` 計算;當 `truncated = true` 時停用 `unusedAuthorizedGroups`(回 `[]`、`summary.unusedAuthorizedCount: null`、`unusedAuthorizedIncomplete: true`、`truncatedNotice`、`groupUsageSummary[].unusedMemberCount: null`)避免誤報未使用;欄位由 `sessions` / `totalSessions` / `totalTrafficSessions` / `deniedEventsCount` 統一正名為 `logCount` / `totalLogCount` / `totalTrafficLogCount` / `deniedLogCount`。
  - **S1(`backend/src/ad-receiver/config.ts`)**:`parseSelfHosts` 於 `GW_ENV=prod` 改將 `NETOPS_AD_MIRROR_SELF_HOSTS` 與 `DEFAULT_PROD_SELF_HOSTS`(`10.10.130.122`)合併追加而非覆蓋,移除多餘參數與 `void gwEnv;`。
  - **S2(`backend/src/modules/vpn/core/usage-consistency.ts`)**:PA Group Mapping 遇未在 `NETOPS_AD_NETBIOS_MAP` 設定對應之 NetBIOS 名稱不再與 DNS 網域直接比對誤報差異,改列於 `groupMappingDiff.unmappedDomains` 並於 `notice` 提示補設定 `NETOPS_AD_NETBIOS_MAP`。
  - **S3(`backend/src/modules/ad-directory/writer.ts`、`docs/API.md`)**:`failRun` 區分重試上限與逾時門檻訊息,且 `kind === 'incremental'` 時於 `ad_sync_run.message` 明註「增量異動將由下次每日完整快照補齊」;註解補記 `failCount` 僅存於記憶體(重啟歸零);補 `segmentTimeoutMs` 逾時失敗分支單元測試。
  - **S4(`backend/src/modules/ad-directory/routes.ts`、`docs/API.md`)**:於 OpenAPI 說明與 `docs/API.md` §6.7 明文紀錄 S2 刻意沿用呼叫端 `staleDays`(預設 90、下限 30),使 `staleComputers`(> `staleDays`)與 S2(≤ `staleDays`)互補不重疊不漏網。
  - **S6(`backend/test/integration/ad.int.test.ts`)**:新增真 Redis 整合測試驗證 `ACCEPT_LUA` 回傳精確 `acceptedEvents`(含單批次內重複、跨批次混合與全重複),並對齊 N12 更新鏡像整合測試斷言(`sent === 3` + 測試端直連重複去重)。
- 檔案:`pa-collector/{netops_pa/policies.py,tests/test_policies.py}`、`backend/src/{ad-receiver/config.ts,infra/clickhouse/reader.ts,modules/pa-policy/core.ts,modules/ad-directory/{writer,routes}.ts,modules/vpn/{query-service,core/usage-consistency}.ts}`、`backend/test/{unit/{ao6-vpn-usage-consistency,ad-directory-writer,ad-receiver-mirror}.test.ts,integration/ad.int.test.ts}`、`docs/{API.md,archive/test-reports/2026-12-11-ao-6-7-n-fixes.md}`
- 驗證:`pa-collector` `py -m pytest -q`(133 通過);`backend` `typecheck`、`db:check-2012`(3 檔)、`build`、`npm test`(987 通過 / 256 suites / 0 失敗 / 0 略過)、`npm run openapi` 全過。

## 2026-12-11 AO-6(V6/V7 + PA Group Mapping)、AO-7(SmartIT S1–S3)與審查建議 N6–N13(含敏感變更)
- 工作項目:AO-6、AO-7、N6 / N7 / N9 / N11 / N12 / N13(`feature/ao-6-7-n-fixes`;審查者:Claude)
- 內容:
  - **AO-6(PA Group Mapping + V6 / V7)**:`pa-collector/netops_pa/policies.py` 白名單新增 `GROUP_MAPPING_CMD = config_cmd("group-mapping")` 與 `parse_group_mappings`（唯讀，不改 `content_hash`）；`backend/src/modules/pa-policy/core.ts` `parseSnapshot` 向下相容解析 `groupMappings`；`backend/src/infra/clickhouse/reader.ts` 新增 `vpnTrafficByUserRule`（查 `pa_traffic_logs` `from_zone='sslvpn'`，帶 `query_params`、`max_execution_time ≤ 25s`、`LIMIT 50000`）；新增 `modules/vpn/core/usage-consistency.ts`、`GET /v1/vpn/usage-audit`（`netops.ad-object.read`、`meta`、`x-timeout-ms: 30000`、>30 天回 422、ClickHouse 錯誤/逾時回 503）與 `GET /v1/vpn/consistency`。
  - **AO-7(SmartIT S1–S3)**:`modules/endpoints/service.ts` 新增 `normalizeComputerName` 與非拋錯 `crossReference()`（重用 15 分鐘快取）；`modules/vpn/{core/ad-linkage,query-service,routes}.ts` 擴充 `/sessions`（`smartItManaged`/`smartItSerial`/`smartItAvailable`）與 `/permission-review`（⑥ `unmanagedVpnMachines`）；`modules/ad-directory/{core/health,service}.ts` 擴充 `/health-checks`（S2 `adComputersNotInSmartIt`/`adServersNotInSmartIt` 排除 DC，S3 `smartItDisabledUsers`）；`modules/incident/sources.ts` `ad-object` 白名單補安全欄位與 `computerName`/`serial` key。
  - **N6 / N7 / N9 / N11 / N12 / N13**:`modules/ad-directory/writer.ts` 新增 `extractSafeErrorInfo`（N7 絕不記 `err.message`）與 `failRun`（N6 達 `maxApplyRetries` 或 `segmentTimeoutMs` 寫 `status='failed'` 並 XACK）；`modules/ad-directory/service.ts` `requestResync` 拒絕未知網域回 400（N9）；`infra/redis/ad-receiver.ts` `ACCEPT_LUA` 回傳實際接受索引、`ad-receiver/app.ts` 僅轉送實際接受事件（N12）並於 `/healthz` 附 mirror 數字統計（N11）；`ad-receiver/config.ts`、`deploy/docker-compose.yml`、`deploy/{netops-prod,test}.env.example` 新增 `NETOPS_AD_MIRROR_SELF_HOSTS`（N13，預設 `10.10.130.122`）。
- 檔案:`pa-collector/{netops_pa/policies.py,tests/test_policies.py}`、`backend/src/{app.ts,infra/clickhouse/reader.ts,infra/redis/ad-receiver.ts,ad-receiver/{app,config}.ts,modules/pa-policy/core.ts,modules/endpoints/service.ts,modules/incident/sources.ts,modules/ad-directory/{writer,service,core/{health,vpn-groups}}.ts,modules/vpn/{query-service,routes,core/{ad-linkage,usage-consistency}}.ts}`、`backend/test/{fixtures/fake-ad-receiver.ts,unit/{ao6-vpn-usage-consistency,ao7-smartit-linkage,ad-directory-writer,ad-receiver-mirror}.test.ts}`、`deploy/{docker-compose.yml,netops-prod.env.example,test.env.example}`、`docs/{API.md,PROJECT-MAP.md,archive/test-reports/2026-12-11-ao-6-7-n-fixes.md}`
- 驗證:`pa-collector` `py -m pytest -q`(132 通過)；`backend` `typecheck`、`db:check-2012`(3 檔)、`build`、`npm test`(985 通過 / 0 失敗 / 0 略過)、`npm run openapi` 全過。

## 2026-12-11 AO-3 / AO-4 Claude 審查修正(M1–M5、S1–S3、S5–S7)
- 工作項目:AO-3、AO-4(`feature/ao-3-4-objects-vpn`;Claude 2026-12-11 審查意見 M1–M5、S1–S7)
- 內容:
  - **M1(`ad-directory/core/mask.ts`)**:Q17 說明欄比對前改先做 NFKC 正規化並轉小寫;`password|passwd|pwd` 移除後字界要求(覆蓋 `Password1234`、`pwd123`、`passwd2024`);`pw|pass` 改為 `\b(?:pw|pass)[\s:=：]`(覆蓋 `PW 1234`、`pass 1234`、全形 `ＰＷ:`,刻意不誤判 `passport` / `bypass`)。
  - **M2(`infra/db/ad-directory.ts`、`ad-directory/{service,routes}.ts`)**:刪除警告確認端點改為 `POST /v1/ad/directory-runs/:runId/deletion-confirmations`(`x-audit-level: body`),於單一交易(`UPDLOCK, HOLDLOCK`)鎖定驗證 `runId` 為該網域最新 `full` `warning` 批且 `confirm-{runId}` 尚未存在,寫入 `computer = 'manual'`、`status = 'ok'` 新基準(`message` 只記工號不記姓名);已被較新批次取代或重複確認一律回 409 `NETOPS_AD_NO_PENDING_WARNING`,並依 Gateway `BACKEND-GUIDE.md` §5.3 登記於 `docs/API.md` §8。
  - **M3(`ad-directory/service.ts`、`vpn/core/ad-linkage.ts`、`vpn/query-service.ts`、`infra/db/vpn-sessions.ts`)**:建立 `usersByDomainSam` / `usersBySamAll` / `vpnGroupsByUserGuid` 與 `readAccountLastLoginRows`(保留 `account_raw`),`resolveAdUserForAccount` 先依 `accountRaw` NetBIOS/UPN 前綴比對 `(domain, sam)` 不跨網域回退;無前綴時僅在該 `sam` 恰好出現於單一納管網域時採用。
  - **M4(`infra/db/vpn-sessions.ts`)**:移除 `accounts.slice(0, 500)` 靜默截斷,`readSessions` 與 `querySessionsSlice` / `querySessionsPage` 遇超過 500 人自動按 ≤500 分批查詢並精確加總 `total` 與合併排序。
  - **M5(`config.ts`、`ad-directory/core/vpn-groups.ts`、`app.ts`)**:移除規則名稱 `base` 比對與 `ms-ds-smb`,改依可設定目的清單 `NETOPS_AD_VPN_BASE_DESTINATIONS`(預設 GSMC DC 與 SmartIT)+ DNS/Kerberos/LDAP/KMS/SmartIT 協定判斷 base 規則;群組須為已知基本群組(`NETOPS_AD_VPN_BASE_GROUPS`)或其對應規則**全部**為 base 才判為 `base`(混合群組判 `access`)。
  - **S1 / S2 / S3 / S5 / S7 與健康檢查修正**:`loadLastLoginAndHistory` 的 `sinceDay` 改用 `-inactiveDays`(S1);`computeVpnPermissionReview` ③④⑤ 排除 `endReason === 'unknown'`(S2);`AdDirectoryService` 加 60 秒記憶體快取並以 `ad_sync_run.finished_at` + `runId` 當失效鍵(S3);`incident/sources.ts` `ad-object` 來源對 `query` / `stats` 補子鍵白名單(S5);`isResignedOu` 改為 OU 層級完全相等比對(S7);`health.ts` 同步納入 `expired` / `resignedOu` 帳號於 `disabledInGroups`。
  - **S6 評估**:Gateway `X-Internal-Token` 不含個別權限清單且每條路由只支援單一 `x-permission`(見 `BACKEND-GUIDE.md` §2.1 / §4.3 / §6.1),無法於 `/vpn/sessions` / `/vpn/timeline` 單一路由強制 `netops.vpn-session.read AND netops.ad-object.read`;目前因 `netops.vpn-session.read` 僅授 `netops-admin`(與 `netops.ad-object.read` 同步綁定)無越權風險,已記錄於註解、`docs/API.md` 與 MR 描述供需求方確認。
- 檔案:`backend/src/{config.ts,app.ts,infra/db/{ad-directory,vpn-sessions}.ts,modules/ad-directory/{core/{mask,vpn-groups,health},service,routes}.ts,modules/vpn/{core/ad-linkage,query-service,routes}.ts,modules/incident/sources.ts}`、`backend/test/unit/{ad-directory-writer,ao3-ad-objects,ao4-vpn-ad-linkage}.test.ts`、`docs/{API.md,HANDOFF.md,archive/test-reports/2026-12-11-ao-3-4-objects-vpn.md}`
- 驗證:`backend/` `typecheck`、`db:check-2012`(3 檔)、`build`、`npm test`(972 通過 / 0 失敗 / 0 略過)、`npm run openapi` 全過。

## 2026-12-11 AO-3 AD 網域物件 API 與 AO-4 VPN 群組連動 V1–V5(含敏感變更 `deploy/gateway-rbac.yaml`)
- 工作項目:AO-3、AO-4 V1–V5(`feature/ao-3-4-objects-vpn`;`docs/AD-OBJECT-VPN-PLAN.md` §5.3、§6 V1–V5、§7、§8、§11 Q1–Q18;HANDOFF 刪除警告人工確認待辦與 N8;審查者:Claude)
- 內容:
  - `backend/src/config.ts`:擴充 `ad` 可選環境變數(`NETOPS_AD_LOCKOUT_DURATION_MIN`、`NETOPS_AD_STALE_DAYS`、`NETOPS_AD_VPN_OU`、`NETOPS_AD_RESIGNED_OUS`、`NETOPS_AD_PRIVILEGED_GROUPS`、`NETOPS_AD_HIGH_PRIV_VPN_GROUPS`、`NETOPS_AD_NETBIOS_MAP`,皆有預設值)。
  - `backend/src/infra/db/ad-directory.ts` & `vpn-sessions.ts`:補齊 SQL Server 2012 查詢(`listAllActiveObjects`、`getObjectByGuid`、`listAllGroupMembers`、`listMemberOfGroups` 反向遞迴 CTE 防循環深度 10、`listRecentGroupChanges`、`getVpnGroup`、`readAccountLastLogin`、`readEarliestDay`),並將 `vpn_session` `accounts` IN 上限由 20 提高至 500 且正確處理 0 成員空集合(`1 = 0`)。
  - `backend/src/modules/ad-directory/core/{mask,ou-tree,vpn-groups,health}.ts`、`service.ts`、`routes.ts`:實作 Q17 密碼疑慮遮罩(搜尋排除遮罩明文)、OU 階層樹、PA 規則 `sourceUsers` 對應 VPN 群組與說明欄比對、9 項 AD 健康檢查、以及 9 支 AO-3 端點(`POST /v1/ad/directory-warnings/ack`、`GET /v1/ad/ou-tree`、`GET /v1/ad/objects`、`GET /v1/ad/objects/export`〔UTF-8 BOM CSV,上限 10,000 回 422〕、`GET /v1/ad/objects/:guid`、`GET /v1/ad/objects/:guid/changes`、`GET /v1/ad/health-checks`、`GET /v1/ad/vpn-groups`、`PUT /v1/ad/vpn-groups/:guid`〔樂觀鎖 409〕)。
  - `backend/src/modules/vpn/{core/ad-linkage,query-service,routes}.ts`:V1 `sessions` 支援 `group` 篩選並與 `people` 補 AD 姓名/部門/VPN 群組;V2 新增 `GET /v1/vpn/groups`、`GET /v1/vpn/groups/:guid/members`;V3 新增 `GET /v1/vpn/permission-review`(五大異常,④ 區分 `unmanaged-domain` 與 `not-found`);V5 `timeline` 支援 `group` 選人(超過 20 人依期間時數截取並標 `truncated`)。
  - `backend/src/modules/incident/sources.ts`(V4):新增 `'group'` key 類型與 `ad-object` 來源(`kinds: account | group | vpn-review | health-check`,白名單清理不存 `description`/`message`)。
  - `backend/src/app.ts` & `print-openapi.ts`:串接 `paPolicy` 快照與 `adDirectory` 服務;修 N8 使 `print-openapi.ts` 傳 `adDirectory: { worker: false }` 不啟動背景寫入。
  - `deploy/gateway-rbac.yaml`(**敏感變更,待 Claude 審查**):新增 `netops.ad-object-page.read`、`netops.ad-object.resync`、`netops.ad-vpn-group.write` 並只授予 `netops-admin`;僅於 `netops.vpn-page.personal` 納入 `netops.ad-object.read`,不改動 `netops.vpn-page.read`。
- 檔案:`backend/src/{config.ts,app.ts,print-openapi.ts,infra/db/{ad-directory,vpn-sessions}.ts,modules/ad-directory/{core/{mask,ou-tree,vpn-groups,health},service,routes}.ts,modules/vpn/{core/ad-linkage,query-service,routes}.ts,modules/incident/sources.ts}`、`backend/test/unit/{ad-directory-writer,ao3-ad-objects,ao4-vpn-ad-linkage}.test.ts`、`deploy/gateway-rbac.yaml`、`docs/{API.md,PROJECT-MAP.md,HANDOFF.md}`
- 驗證:`backend/` `npm run typecheck`、`npm run db:check-2012`(3 檔)、`npm run build`、`npm test`(967 通過 / 0 失敗 / 0 略過)、`npm run openapi`(12 支新路徑完整輸出)全數通過。

## 2026-12-11 AO-2c MR !296 審查 M1 修正:完整快照刪除防護基準只取 `status = 'ok'`
- 工作項目:AO-2c(`feature/ao-2c-directory-writer`;MR !296 Claude 審查 note 1947 M1 / N10、`docs/AD-OBJECT-VPN-PLAN.md` §5.1 規則 5)
- 內容:
  - **M1 / N10**:`backend/src/infra/db/ad-directory.ts` 的 `AdDirectoryStore` 新增 `getLastOkFullRunTotal(domain): Promise<number | null>`,以 SQL Server 2012 相容查詢(`SELECT TOP (1) total_objects ... WHERE domain = @domain AND kind = 'full' AND status = 'ok' ORDER BY started_at DESC, finished_at DESC`)只取該網域最近一次 `ok` 完整快照物件數;`listDomainStatuses()` 與狀態 API 的 `lastFullRun` 維持不變。
  - `backend/src/modules/ad-directory/writer.ts` 的 `applyRun` 改呼叫 `getLastOkFullRunTotal(run.domain)` 取得 `lastFullObjectCount`,不再呼叫 `listDomainStatuses()`,避免觸發刪除防護的 `warning` 批次覆蓋下次基準而只擋一次。
  - 測試:`ad-directory-writer.test.ts` 補 1,600 → 連續兩次 800(皆不標刪除且 `warning`)→ 回到 1,600(`ok`)單元測試並驗證未呼叫 `listDomainStatuses()`;`ad-directory-db.test.ts` 補 SQL 2012 與條件檢查;`db.int.test.ts` 補 `getLastOkFullRunTotal` 只回 `ok` 完整快照的整合測試案例(待需求方於 `giganexus_gw_poc_test` 執行 `test:db-int`)。
- 檔案:`backend/src/infra/db/ad-directory.ts`、`backend/src/modules/ad-directory/writer.ts`、`backend/test/unit/{ad-directory-db.test.ts,ad-directory-writer.test.ts}`、`backend/test/integration/db.int.test.ts`、`docs/HANDOFF.md`
- 驗證:`backend/` `npm run typecheck`、`npm run db:check-2012`、`npm test`(952 通過 / 0 失敗 / 0 略過)、`npm run build` 全部通過。

## 2026-12-10 AD receiver 正式區非同步轉送一份到測試區(D52,敏感變更)
- 工作項目:AD receiver 正式區轉送測試區(`feature/ad-receiver-mirror`;需求方 2026-12-10 決定,`docs/ARCHITECTURE.md` D52;敏感變更,審查者:Claude)
- 內容:
  - `backend/src/ad-receiver/tokens.ts` 與 `config.ts`:`TokenTable` 新增 `byComputer()`,新增 `parseMirrorAcceptTokenFile`（要求 `sha256:<64-hex>`）與 `verifyMirrorToken`（固定時間比對）；設定新增轉送端（`NETOPS_AD_MIRROR_ENABLED`、`NETOPS_AD_MIRROR_URL`、`NETOPS_AD_MIRROR_TOKEN_FILE` 與佇列/逾時上限，僅 `GW_ENV=prod` 可開、禁止指向本機或正式區自身、拒絕明文）與接收端（`NETOPS_AD_MIRROR_ACCEPT_TOKEN_FILE`、`NETOPS_AD_MIRROR_ALLOWED_COMPUTERS`，僅 `GW_ENV=test` 可設）。
  - 新增 `backend/src/ad-receiver/mirror.ts`:非同步背景有限佇列（同時限制筆數預設 200 與總位元組預設 16 MiB，滿則丟棄並累加 `dropped`），單次請求逾時 5 秒、最多重試 1 次（4xx 不重試），`/directory` 重新 gzip，錯誤日誌節流且只記類型/筆數/狀態碼（不含內容與 Token），測試區回應（含 `directoryResync`）不回傳給 Agent。
  - `backend/src/ad-receiver/app.ts` 與 `main.ts`:僅在正式區寫入 Redis 成功後以驗證與白名單過濾後的資料非同步轉送（`/logs`、`/heartbeat`、`/directory`），標頭帶 `X-NetOps-Ad-Mirror-Token` 與正式區對應表的 `X-NetOps-Ad-Mirror-Computer`；測試區於 `onRequest` 驗證轉送 Token 與允許名單且必須存在於測試區 `ad_agent_tokens`（否則 403 `NETOPS_AD_MIRROR_FORBIDDEN`），去重沿用既有機制。
  - 部署與機密:`deploy/docker-compose.yml` 傳入 `NETOPS_AD_MIRROR_*` 並唯讀掛載 `${NETOPS_SECRETS_DIR}/ad-mirror:/run/ad-mirror:ro`（預設關閉、不影響既有主機與 `netops-pa`）；`deploy/netops-prod.env.example` 與 `deploy/test.env.example` 補註解；`deploy/host2-set-ad-secrets.sh` / `host3-set-ad-secrets.sh` 新增 `mirror-init` / `mirror-rotate` / `mirror-show` / `mirror-forget` / `mirror-revoke` / `mirror-set` / `mirror-clear`；更新 `deploy/RUNBOOK-ad.md` §11、`docs/API.md` §6.5、`docs/ARCHITECTURE.md` D52、`docs/PROJECT-MAP.md` 與測試報告。
- 檔案:`backend/src/ad-receiver/{tokens.ts,config.ts,mirror.ts,app.ts,main.ts}`、`backend/test/{unit/ad-receiver-mirror.test.ts,integration/ad.int.test.ts}`、`deploy/{docker-compose.yml,netops-prod.env.example,test.env.example,host2-set-ad-secrets.sh,host3-set-ad-secrets.sh,RUNBOOK-ad.md}`、`docs/{API.md,ARCHITECTURE.md,PROJECT-MAP.md,archive/test-reports/2026-12-10-ad-receiver-mirror.md}`
- 驗證:見 `docs/archive/test-reports/2026-12-10-ad-receiver-mirror.md`（`typecheck`、`db:check-2012`、`build`、`npm test` 全過，`check:ingest-int` 於 GitLab CI 執行驗證）。

## 2026-12-10 AO-2c AD 目錄背景寫入工作、`GET /ad/directory-status`、`POST /ad/directory-resyncs` 與 RBAC
- 工作項目:AO-2c(`feature/ao-2c-directory-writer`;`docs/AD-OBJECT-VPN-PLAN.md` §4.2、§5.1 規則 4–6、§5.2、§8、§11 Q16–Q18;含 !294 / !295 審查待辦 N1–N5)
- 內容:
  - `backend/src/infra/redis/ad-directory.ts`:新增 `createAdDirectoryRedis`（consumer group `dir-writer` / `api-1`、獨立阻塞 reader 連線、自動重試 `NOGROUP`）與原子 `REQUEST_RESYNC_LUA`（5 分鐘冷卻 + 10 分鐘立即同步旗標）。
  - `backend/src/modules/ad-directory/core/diff.ts`:純函式差異計算（`toAdObjectInput`、`computeDirectoryDiff`），保留 `lockoutTime` 三態、白名單屬性舊值→新值比對、完整快照刪除與 20% 減少門檻防護（`status='warning'`）、**N1** 刪除物件時補齊相關 `member_remove` 異動、**N4** 略過 DN 無法對應納管物件（跨網域 FSP / contact）的成員邊不寫 `member_add` 異動並將略過筆數寫入 `ad_sync_run.message`。
  - `backend/src/infra/db/ad-directory.ts`:`applySyncBatch` 若於 DB 層仍有 `skippedMembers > 0` 亦併入 `ad_sync_run.message`（雙層防禦 N4）。
  - `backend/src/modules/ad-directory/writer.ts`:單一容器背景工作，依 `runId` 暫存分段，收齊 `segmentCount` 段後單一交易呼叫 `applySyncBatch`、成功後才 `XACK`；逾時未收齊（預設 30 分鐘，`NETOPS_AD_DIR_SEGMENT_TIMEOUT_MIN`）整批丟棄寫 `ad_sync_run status='discarded'`（列出缺少段號，供 N5 診斷）；重啟先 `drainPending` 並沿用原 `receivedAt` 計算逾時；日誌絕不印出物件內容。
  - `backend/src/modules/ad-directory/{service,routes}.ts`、`openapi.ts`、`config.ts`、`app.ts`:新增 `GET /v1/ad/directory-status`（`netops.ad-object.read`，尚無快照回 424 `NETOPS_AD_DIRECTORY_NOT_SYNCED`）與 `POST /v1/ad/directory-resyncs`（`netops.ad-object.write`，冷卻中回 429 `NETOPS_AD_RESYNC_COOLDOWN` 帶 `details.retryAfter`），兩支皆設 `x-audit-level: meta` 與完整 OpenAPI `x-gherkin`。
  - `deploy/gateway-rbac.yaml`（**敏感變更，審查者：Claude**）:登記 `netops.ad-object.read` / `netops.ad-object.write` 並僅授予 `netops-admin`（網域物件選單與按鈕節點留到 AO-3）。
  - `backend/.env.example`:修正 `NETOPS_DB_MIGRATE_USER` / `PASSWORD` 為程式實際讀取的 `NETOPS_MIGRATE_USER` / `NETOPS_MIGRATE_PASSWORD`，並補 AO-2c 可選環境變數說明。
  - 測試與文件:新增 `backend/test/unit/ad-directory-writer.test.ts`（8 項）、`db.int.test.ts` 補 N3（1,600 物件 + 3,000 成員邊交易耗時基準）與 N4 驗證、`ad.int.test.ts` 補 `AdDirectoryRedis` 真 Redis 測試；同步更新 `docs/{API.md,DATABASE.md,PROJECT-MAP.md,HANDOFF.md}`、`deploy/RUNBOOK-ad.md` §10、`NewFeatures.md` 與測試報告。
- 檔案:`backend/src/{infra/redis/ad-directory.ts,infra/db/ad-directory.ts,modules/ad-directory/*,app.ts,config.ts,openapi.ts}`、`backend/.env.example`、`backend/test/{unit/ad-directory-writer.test.ts,integration/db.int.test.ts,integration/ad.int.test.ts}`、`deploy/{gateway-rbac.yaml,RUNBOOK-ad.md}`、`docs/{API.md,DATABASE.md,PROJECT-MAP.md,HANDOFF.md,DevelopmentProcess/NewFeatures.md,archive/test-reports/2026-12-10-ao-2c-directory-writer.md}`
- 驗證:`backend/` `npm run typecheck`、`npm run db:check-2012`、`npm run build`、`npm test`（950 通過 / 0 失敗 / 0 略過）。

## 2026-12-10 AO-2b AD 目錄快照接收端(`POST /ad/v1/directory`)、心跳 `directoryResync` 與 Redis Stream
- 工作項目:AO-2b(`feature/ao-2b-directory-receiver`;`docs/AD-OBJECT-VPN-PLAN.md` §4.2、§4.3、§5.1 規則 1–3、§11 Q16)
- 內容:
  - `backend/src/infra/redis/ad-receiver.ts`:`AD_KEYS` 新增 `directory`（`netops:ad:dir`）、`directorySegment`（`netops:ad:dir:seg:{dc}:{run}:{seg}`，TTL 2 天）、`directoryResync`（`netops:ad:dir:resync:{domain}`）與 `directoryResyncCooldown`（供 AO-2c 共用）；新增 `acceptDirectorySegment` Lua 腳本（先檢 `EXISTS` 再 `XADD MINID ~ 2 天` 最後 `SET EX`，兼顧並行冪等與 OOM 不誤標）與 `consumeDirectoryResync` 原子讀取刪除 Lua 腳本。
  - `backend/src/ad-receiver/directory-payload.ts`:實作 `gunzipLimited`（Node.js `zlib.gunzipSync` `maxOutputLength` 限制解壓後 ≤ 8 MB，防壓縮炸彈）與 `parseDirectoryPayload`（依物件類別重建白名單物件、丟棄白名單以外與禁止屬性、保留 `user.lockoutTime` 三態、單段上限 500 筆、錯誤訊息不含物件內容）。
  - `backend/src/ad-receiver/payload.ts` 與 `app.ts`:`POST /ad/v1/directory` 以獨立封裝 plugin 處理 gzip / identity（先驗 Token 再解壓，核對 `computer` / `domain` 與 Token 一致，日誌只記筆數與 `runId`）；`POST /ad/v1/heartbeat` 接受並白名單正規化 `directory` 狀態物件，且只在 `directory.enabled === true` 時原子消耗並帶回 `directoryResync: true`。
  - 新增單元測試 `backend/test/unit/ad-directory-receiver.test.ts`（9 項）與真 Redis Lua 整合測試 `backend/test/integration/ad.int.test.ts`；同步更新 `docs/API.md` §6.5、`docs/PROJECT-MAP.md` 與測試報告 `docs/archive/test-reports/2026-12-10-ao-2b-directory-receiver.md`。
- 檔案:`backend/src/infra/redis/ad-receiver.ts`、`backend/src/ad-receiver/{app.ts,payload.ts,directory-payload.ts}`、`backend/test/{fixtures/fake-ad-receiver.ts,unit/ad-directory-receiver.test.ts,integration/ad.int.test.ts}`、`docs/{API.md,PROJECT-MAP.md,archive/test-reports/2026-12-10-ao-2b-directory-receiver.md}`
- 驗證:`backend/` `npm run typecheck`、`npm run db:check-2012`、`npm run build`、`npm test`（942 通過 / 0 失敗 / 0 略過；含新增 `ad-directory-receiver.test.ts` 9 項）。

## 2026-12-10 AO-2a AD 網域目錄快照資料庫層(5 張表 migration + `infra/db/ad-directory.ts`)
- 工作項目:AO-2a(`feature/ao-2a-directory-schema`;`docs/AD-OBJECT-VPN-PLAN.md` §5.2、§5.3、§11 Q16;含 MR !294 Claude 審查 M1 修正)
- 內容:
  - `backend/src/infra/db/schema.ts` 新增 5 張 SQL Server 2012 `netops` schema 資料表:`ad_object`(含 `lockout_at` + `lockout_known` 三態欄位與 `account_expires_at`,Q16)、`ad_group_member`、`ad_object_change`、`ad_vpn_group`(含 `row_ver` 樂觀鎖)、`ad_sync_run`(`run_id` 主鍵兼冪等鍵)。
  - 產生並人工檢查 Drizzle migration `backend/db/migrations/20261210071320_ao2a-ad-directory/migration.sql`,補齊 SQL Server 2012 冪等保護(`IF OBJECT_ID` / `sys.foreign_keys` / `sys.indexes`)與 `netops_app_role` 對 `ad_object_change` 的 `DENY UPDATE, DELETE`(比照 IR 稽核表);所有索引鍵皆 ≤ 900 bytes,僅寫不套。
  - 新增 `backend/src/infra/db/ad-directory.ts` 具名存取函式(`createAdDirectoryDbStore`、`applySyncBatch` 單一交易原子套用與 `run_id` 冪等、`listEffectiveGroupMembers` 遞迴 CTE 防循環且深度上限 10、`listDomainStatuses`、`upsertVpnGroup` 樂觀鎖、`encodeAdFlags` / `decodeAdFlags` / `isAccountLockedOut` / `extractOuPath`)並自 `infra/db/index.ts` 匯出。
  - **MR !294 審查 M1 修正**:`applySyncBatch` 第 4 步加入成員前先檢查 `member_guid`(及 `group_guid`)是否存在於 `netops.ad_object`,不存在時略過該邊並在 `ApplyAdSyncBatchResult` 回傳 `skippedMembers`,避免跨網域 FSP 或 contact 觸發外鍵失敗導致整批回滾;`docs/DATABASE.md` §5.2 註明第一版不含跨網域(FSP)與 contact 成員。
  - 複製 AO-1 fixture 至 `backend/test/fixtures/directory-payload.json`,補齊單元測試 `backend/test/unit/ad-directory-db.test.ts` 與整合測試 `backend/test/integration/db.int.test.ts`(含 M1 不存在成員略過案例);同步更新 `docs/DATABASE.md` §5、`docs/PROJECT-MAP.md` 與測試報告 `docs/archive/test-reports/2026-12-10-ao-2a-directory-schema.md`。
- 檔案:`backend/src/infra/db/{schema.ts,ad-directory.ts,index.ts}`、`backend/db/migrations/20261210071320_ao2a-ad-directory/*`、`backend/test/{fixtures/directory-payload.json,unit/ad-directory-db.test.ts,integration/db.int.test.ts}`、`docs/{DATABASE.md,PROJECT-MAP.md,archive/test-reports/2026-12-10-ao-2a-directory-schema.md}`
- 驗證:`backend/` `npm run typecheck`、`npm run db:check-2012`、`npm run build`、`npm test`(933 通過 / 0 失敗 / 0 略過);`npm run test:db-int`(本機無 `.env`,依設計略過,待需求方於 `giganexus_gw_poc_test` 執行)。

## 2026-12-10 VP-6 `POST /v1/ai/explanations` 新增 `kind: "vpn"`（僅送統計、不含個資與原始 log）
- 工作項目:VP-6(`feature/vpn-ai-kind`;`docs/GEMINI-PROMPT-VP6-SI-FIX.md` 第四批)
- 內容:
  - 新增純函式模組 `backend/src/modules/ai/core/vpn-explain.ts`（`vpnContext`、`VPN_EXPLAIN_PROMPT`、`VPN_EXPLAIN_TASK`），只整理期間、整體失敗統計、前 15 名來源 IP（失敗次數、嘗試帳號數、是否曾成功、地區）與每日成功 vs 失敗趨勢，清理控制字元 / 零寬字元 / Markdown 分隔符並限制 8,000 字上限。
  - `modules/vpn/query-service.ts` 新增 `failuresForAi`，僅查 ClickHouse 統計（`failureSummary`、`failureDailyStats`、`failureTopIps`、`earliest`），完全不呼叫 `failureEventsPage`，從架構上杜絕帳號原文與原始 log 進入 AI 路徑。
  - `modules/ai/service.ts` 與 `routes.ts` 接入 `kind: 'vpn'`（`params: { from, to, region? }`）、不附 `deps.ipNames` 與知識庫筆記，補齊 OpenAPI `x-gherkin` 與 `docs/API.md` §10.3；`app.ts` 將 `vpnStore` / `gpReader` / `vpnQuerySvc` 初始化提前以注入 `explain.vpn`。
- 檔案:`backend/src/modules/ai/{core/vpn-explain.ts,service.ts,routes.ts}`、`backend/src/modules/vpn/query-service.ts`、`backend/src/app.ts`、`backend/test/{helpers.ts,unit/vpn-ai.test.ts}`、`docs/API.md`
- 驗證:`backend/` `npm run typecheck`、`npm run build`、`npm test`（920 通過 / 0 失敗 / 0 略過）；新增 9 項單元與 API 測試驗證 SSE 串流與無個資/無原始 log 檢查。

## 2026-12-10 VPN VP-6 審查保留項目修正(串流 Excel、92 天量測、`catchUp` 重試上限、草稿逐份 try/catch、!275 L1/L2)
- 工作項目:VPN VP-6 審查保留項目(`docs/GEMINI-PROMPT-VP6-SI-FIX.md` 第 3 批)
- 內容:
  - **#1 Excel 串流直出回應**:`modules/vpn/core/excel.ts` 抽出 `writeVpnExcelToStream(input, stream)` 使用 `ExcelJS.stream.xlsx.WorkbookWriter` 寫入 `Writable`;`modules/vpn/query-service.ts` 新增 `exportExcelStream`(前置驗證與 100,000 筆上限判定不變,通過後回傳 `PassThrough` 串流);`modules/vpn/routes.ts` 的 `GET /v1/vpn/export.xlsx` 改以 `reply.send(stream)` 串流輸出,不再把整份 `.xlsx` Buffer 放進記憶體。
  - **#2 92 天查詢端到端計時**:新增 `backend/scripts/bench-vpn-92d.ts` 量測一般與高載(近 10 萬筆)92 天查詢各 API 與串流匯出耗時,全數低於路由逾時(結果記於測試報告)。
  - **#3 `catchUp` 重試上限與指數退避**:`modules/vpn/service.ts` 新增 `MAX_DAY_RETRIES = 5` 與 `failedBackoffMs`(3h → 6h → 12h → 24h),同一天連續失敗達上限後當日停止自動重試並記 warn,手動 `runDay` 或隔天自動重置再試。
  - **#4 `regenerateDraftsContainingDay` 逐份 try/catch**:`modules/report/service.ts` 改為逐份 try/catch 記 log 並繼續處理其餘草稿,回傳 `{ updated, failed }`;`backend/src/app.ts` 呼叫端依回傳記錄 info / warn。
  - **#5 !275 L1**:`modules/vpn/core/analytics.ts` 與 `query-service.ts` 將 `todayHasData` 更名為語意明確的 `todayDataAvailable`,並同步套用於 `sessions` / `queryFailuresCore`。
  - **#6 !275 L2**:今日狀態為 `nodata` 時 `onlineCount` / `onlineSessions` 回 `null`(不誤回 0),確保不將 `nodata` 當成 0 或缺漏誤判。
- 檔案:`backend/src/modules/vpn/{core/excel.ts,core/analytics.ts,query-service.ts,routes.ts,service.ts}`、`backend/src/modules/report/service.ts`、`backend/src/app.ts`、`backend/scripts/bench-vpn-92d.ts`、`backend/test/unit/{vpn-sessions,vpn-report,vpn-api}.test.ts`
- 驗證:`backend/` `npm run typecheck`、`npm run build`、`npm test`(914 通過 / 0 失敗 / 0 略過);`npx tsx scripts/bench-vpn-92d.ts` 通過。

## 2026-12-10 SmartIT §11 後續修正(匯出超限狀態碼統一 422、授權 429 帶 `retryAfter`、90 天含起訖文案)
- 工作項目:SmartIT §11 #2、#6、#7
- 內容:
  - **匯出超限狀態碼統一(422)**:依 Gateway `BACKEND-GUIDE.md` §5.3(`400` 為參數驗證失敗、`422` 為業務規則不允許)與 `FRONTEND-GUIDE.md` §6.4,將端點稽核 USB / 軟體異動匯出超過 10,000 筆的 `NETOPS_EXPORT_TOO_LARGE` 由 400 統一改為 **422**(與 AD 匯出一致),並更新 OpenAPI `description`、`x-gherkin`、`docs/API.md` 與單元測試。
  - **授權 429 帶 `details.retryAfter`**:`modules/endpoints/audit-service.ts` 授權快照 `refresh=true` 60 秒冷卻內回 429 `NETOPS_ENDPOINT_TOO_SOON` 時,比照 `modules/endpoints/service.ts` 補上 `{ retryAfter: waitSec }`,並更新 OpenAPI、`docs/API.md` 與單元測試。
  - **90 天含起訖文案**:`modules/endpoints/audit-utils.ts` 維持 `daysBetween(from, to) + 1` 判斷不變,錯誤訊息明確寫出「含起訖共 90 天(目前 N 天)」。
- 檔案:`backend/src/modules/endpoints/{audit-utils,audit-service,audit-routes}.ts`、`backend/test/unit/endpoint-audit.test.ts`、`docs/API.md`
- 驗證:`backend/` `npm run typecheck`、`npm run build`、`npm test`(911 通過 / 0 失敗 / 0 略過)。

## 2026-12-10 Compose 補傳 `NETOPS_ENDPOINT_*` 環境變數(SmartIT §11 #1,敏感變更)
- 工作項目:SmartIT §11 #1(`deploy/docker-compose.yml` 與 `deploy/*.env.example`)
- 內容:
  - `deploy/docker-compose.yml` 的 `netops-api.environment` 依 `backend/src/config.ts`(`loadEndpointsConfig`)補上全部 8 個 `NETOPS_ENDPOINT_*` 變數,以 `${NETOPS_ENDPOINT_X:-}` 傳入(已確認 `config.ts` 的 `str()` / `int()` / `splitBy()` 對空字串視同未設定,沿用程式預設值,不改任何預設值與 CI)。
  - `deploy/test.env.example` 與 `deploy/netops-prod.env.example` 補上這 8 個變數的註解與預設值說明(不給實際值)。
  - `backend/test/unit/endpoints.test.ts` 補單元測試驗證 8 個變數皆為空字串時與 `{}` 結果完全一致且無啟動警告。
- 檔案:`deploy/docker-compose.yml`、`deploy/test.env.example`、`deploy/netops-prod.env.example`、`backend/test/unit/endpoints.test.ts`
- 驗證:`docker compose -f deploy/docker-compose.yml config`(未設皆為 `""`、設覆寫正確帶入);`backend/` `npm run typecheck`、`npm run build`、`npm test`(912 通過 / 0 失敗 / 0 略過)。

## 2026-12-09 VPN 測試區驗收後端資料與 Excel 匯出修正(MR !274 驗收報告 §4)
- 工作項目:VPN 使用紀錄測試區驗收修正(`docs/archive/test-reports/2026-12-09-vpn-test-acceptance.md` §4-3、§4-4、§4-6)
- 內容:
  - **§4-6 G4 同時在線缺漏與收集前不補 0**:`analytics.ts` 的 `buildDayStatuses` 新增可選參數 `todayHasData`（預設 `true`）、`compute15MinConcurrency` 新增可選參數 `minValidMs`；`query-service.ts` 在 ClickHouse 尚無任何 GlobalProtect 紀錄時將今日標記為 `nodata` 不入 `validDays`，且若系統最早資料落在今日且過去無有效日結，則今日資料起點以前的 15 分鐘桶維持 `null` 不補 0，避免缺漏邊界畫出 0 短線。
  - **§4-3 Excel 摘要說明欄截斷**:`core/excel.ts` 將工作表 ① 摘要欄寬調整為 `[34, 64, 22, 22]`，並於第 4、5 列（統計規則、在線連線提醒）與失敗/完整度提醒列啟用 `wrapText: true`。
  - **§4-4 平均每次時長標註**:`core/excel.ts` 工作表 ① 摘要規則/指標與工作表 ② 每人統計欄名改為「平均每次時長(小時，不含目前在線)」，並加寬每人統計欄寬至 `32`（計算規則與 API 介面皆不變）。
- 檔案:`backend/src/modules/vpn/{core/analytics.ts,core/excel.ts,query-service.ts}`、`backend/test/unit/vpn-api.test.ts`
- 驗證:`backend/` `npm run typecheck`、`npm run db:check-2012`、`npm run build`、`npm test`（911 通過 / 0 失敗 / 0 略過）。

## 2026-12-09 管理報告 VPN 來源與年報審查修正(VP-5;!271 Claude 審查)
- 工作項目:VP-5 Claude 審查修正(V5-M1–V5-M4、V5-L1–V5-L4)
- 內容:
  - **V5-M1**:`modules/report/composer.ts` 的 `missingDays` / `prevMissingDays` 維持僅含 PA 與 AD(VPN 僅保留於 `missingBySource.vpn`);`infra/db/reports.ts` 新增 `serializeMissingDays`,超過 `NVARCHAR(400)` 時截斷至最後完整日期並於末尾加 `"…"`,不再切壞 JSON。
  - **V5-M2**:`app.ts` 與 `sources.ts` 將 VPN 報告來源 `retentionDays` 改為對齊 `config.vpn.gpTtlDays`(避免回補超過 ClickHouse TTL 的日子寫入 0 失敗)。
  - **V5-M3**:`modules/report/service.ts` 新增 `regenerateDraftsContainingDay(day)`,於 `app.ts` 的 `onDayFinalized` 重算 VPN 每日統計後自動重新產生含該日的未發布草稿(週 / 月 / 季 / 年),已發布報告一律不動。
  - **V5-M4**:`modules/vpn/service.ts` 新增 `pendingFinalizeDays` 待重試清單與 `findUnfinalizedRollupDays` 重啟補算勾點,`onDayFinalized` 失敗或重啟後於每小時 `catchUp` 自動補算。
  - **V5-L1–L4**:AI 擬稿提示詞改稱「失敗來源 IP 數(約)」;`countDistinctUsers` 失敗改記 `warn` 並標示 `r9VpnUsage.usersApproximate = true`;年報 R6 趨勢 `day` 標籤改為 `1月`..`12月`;更新 `infra/db/reports.ts` 註解補上 `yearly`。
- 檔案:`backend/src/infra/db/reports.ts`、`backend/src/modules/report/{composer,service,sources}.ts`、`backend/src/modules/vpn/service.ts`、`backend/src/app.ts`、`backend/test/unit/vpn-report.test.ts`
- 驗證:`backend/` `npm run typecheck`、`npm run db:check-2012`、`npm run build`、`npm test`（908 通過 / 0 失敗 / 0 略過）。

## 2026-12-09 VPN 使用紀錄後端 API 審查修正(VP-3;!269 Claude 審查)
- 工作項目:VP-3 Claude 審查修正(V3-M1–V3-M4、V3-L1–V3-L4)
- 內容:
  - **V3-M1**:`core/sanitize.ts` 新增 `classifyFailureReason` 白名單分類碼;`query-service.ts` 匿名 `/v1/vpn/failures` 移除 `description`、`error`、`auth` 原文,改回 `reason`(原文僅保留於 `/v1/vpn/failure-details`)。
  - **V3-M2**:`safeFailureDaily` 回傳 `{ rows, unavailable }`;ClickHouse 失敗時 `meta.failuresUnavailable = true`、`metrics.failures = null`、`successVsFail` 失敗欄為 `null`,Excel 摘要工作表加註「失敗統計暫時無法取得」不補 0。
  - **V3-M3**:`core/excel.ts` 改為 `ExcelJS.stream.xlsx.WorkbookWriter` 串流逐列 commit;新增明細筆數上限 `VPN_EXPORT_MAX_ROWS = 100,000`(超過回 422 `NETOPS_VPN_EXPORT_TOO_LARGE`);`vpn-sessions.ts` 新增 `readSessions({ maxRows })` 與 `querySessionsSlice(offset, limit)`,`sessions` 含今天改為 SQL 分頁與今天即時合併(不整段載入歷史)。
  - **V3-M4**:一般查詢 API(`overview`、`people`、`sessions`、`timeline`、`failures`、`failure-details`)期間上限改為 92 天(`VPN_QUERY_MAX_DAYS = 92`,超過回 422 `NETOPS_VPN_RANGE_EXCEEDED`),避免 1 年跨 ClickHouse `FINAL` 超過 BFF 10 秒逾時觸發斷路器;Excel 與 `/days` 維持 366 天。
  - **V3-L1–L4**:15 分鐘同時在線改為桶邊界瞬間取樣(`loginAt <= t < logoutAt`);`export.xlsx` 移除 `account`/`machine`/`region`/`endReason` 篩選參數僅保留 `from`/`to`;`/days` 不回傳 `vpn_session_day.error` 原文改回固定訊息;`meta.openNotCountedNote` 註明仍在線連線不計入時數。
- 檔案:`backend/src/infra/db/vpn-sessions.ts`、`backend/src/modules/vpn/{core/sanitize.ts,core/analytics.ts,core/excel.ts,query-service.ts,routes.ts}`、`backend/test/unit/vpn-api.test.ts`
- 驗證:`backend/` `npm run typecheck`、`npm run db:check-2012`、`npm run build`、`npm test`(899 通過 / 0 失敗 / 0 略過)。

## 2026-12-09 管理報告新增 VPN 來源(R9 / R10)、定案重算與年報(VP-5)
- 工作項目:VP-5(`docs/VPN-REPORT-PLAN.md` §6、§10)
- 內容:
  - `modules/report/sources.ts` 新增 `ReportSource` `vpn`(`createVpnReportSource`),每日統計寫 `daily_metric`(`vpn/users`、`vpn/sessions`、`vpn/hours`[×100 以配合 `BIGINT`]、`vpn/peak_concurrent`、`vpn/fail`、`vpn/fail_ips`、`vpn/foreign_success`)與 `daily_top`(`fail_country`、`fail_ip`),VP-1 上線前或 `nodata` 拋 `RollupNoDataError`。
  - `modules/vpn/service.ts` 新增 `onDayFinalized` 回呼,於 `app.ts` 串接 `rollupSvc.runDay(day, { sources: ['vpn'], force: true })`,確保該日 32 小時後定案(`final`)時自動重算 VPN 每日統計。
  - `modules/report/period.ts` 與 `service.ts` 新增年報(`yearly`,1/1–12/31,`periodKey` `YYYY`,對照去年,每年 1/1 04:00 自動產出草稿,不需 migration);`infra/db/vpn-sessions.ts` 新增 `countDistinctUsers` 讓 R9 跨日使用人數與 VPN 頁一致。
  - `modules/report/composer.ts` 擴充 `missingBySource` / `prevMissingBySource` 為 `{ pa, ad, vpn }`,新增 `r9VpnUsage`、`r10VpnSecurity`(不含帳號 / 姓名 / IP 明細,Top N <= 5),年報 R2 / R6 / R9 趨勢按 12 個月輸出;R8 AI 擬稿提示詞加入 R9 / R10 數字與 VPN 缺漏日。
- 檔案:`backend/src/infra/db/{reports,vpn-sessions}.ts`、`backend/src/modules/vpn/service.ts`、`backend/src/modules/report/{sources,period,composer,service,routes}.ts`、`backend/src/app.ts`、`backend/test/unit/{report,vpn-report}.test.ts`
- 驗證:`backend/` `npm run typecheck`、`npm run build`、`npm test`(895 通過 / 0 失敗 / 0 略過)。

## 2026-12-09 VPN 使用紀錄後端 API 與 Excel 匯出(VP-3)
- 工作項目:VP-3(`docs/VPN-REPORT-PLAN.md` §5、§5.5、§7)
- 內容:
  - 新增 `exceljs@4.4.0`(含 `uuid@11.1.1` npm overrides,比照 Gateway `bff/package.json`)。
  - `infra/db/vpn-sessions.ts` 新增具名參數化查詢 `readSessions`、`querySessionsPage`(SQL Server 2012 `OFFSET ... FETCH NEXT`,排序白名單)。
  - `infra/clickhouse/gp-reader.ts` 新增具名唯讀查詢 `rawEventsForSession`、`failureDailyStats`、`failureTopIps`、`failureSummary`、`failureEventsPage`(一律帶 `event_time` 範圍、`FINAL`、`query_params`,使用 `netops_reader`)。
  - `modules/vpn/` 新增 `core/sanitize.ts`(去 `\p{Cf}`、Excel 公式注入防護含全形 `＝ ＋ － ＠`)、`core/analytics.ts`(G1–G11 統計、排除 `unknown`、同人去重同時在線、跨日切分、缺漏日 `null` 斷點)、`core/excel.ts`(4 張工作表、超過 62 天改為每月統計、全純文字無公式)、`query-service.ts`、`routes.ts`。
  - 權限分兩層(`openapi.ts` 登記 `netops.vpn.read`、`netops.vpn-session.read`);因 `@giganexus/backend-sdk` `GatewayIdentity` 不含權限清單,登入失敗依 BFF `x-permission` 拆為 `/v1/vpn/failures`(統計與去識別化清單)與 `/v1/vpn/failure-details`(含帳號欄位)。
- 檔案:`backend/package.json`、`backend/package-lock.json`、`backend/src/openapi.ts`、`backend/src/app.ts`、`backend/src/infra/db/vpn-sessions.ts`、`backend/src/infra/clickhouse/gp-reader.ts`、`backend/src/modules/vpn/{core/sanitize.ts,core/analytics.ts,core/excel.ts,query-service.ts,routes.ts}`、`backend/test/unit/vpn-api.test.ts`
- 驗證:`backend/` `npm run typecheck`、`npm run build`、`npm test`(890 通過 / 0 失敗 / 0 略過)。

## 2026-12-08 SmartIT 端點資訊後端(P1–P11、F1)與 CI 加速
- 工作項目:P1 ~ P11、F1、SI-6;MR !248–!251、!254、!255、!256;!258 待審
- 內容:
  - **端點資訊 P1–P11**:`modules/endpoints/` 新增 `health.ts`(專區、防毒、硬體、Agent、重開機與機齡、PA 流量交叉的純函式與門檻)、`known-issues.ts` + `infra/ms-release-health.ts`(微軟 release health 抓取與 KB 對照,結果存 `endpoints/known-issues.json`)、`advice.ts`(AI 更新建議,存 `endpoints/advice.json`,保留 10 次)、`audit-{routes,service,utils}.ts` + `infra/mssql/smartit-audit.ts`(端點稽核 8 支 API,權限 `netops.endpoint-audit.read`);`infra/clickhouse/reader.ts` 新增 `recentSrcActivity`(P11 批次查 PA 流量);新環境變數 `NETOPS_ENDPOINT_*`、`NETOPS_KNOWN_ISSUES_*`、`NETOPS_AUDIT_BULK_UPLOAD_MB`;`deploy/gateway-rbac.yaml` 新增選單節點 `netops.endpoint-audit-page.read`。API 見 `docs/API.md` §17。
  - **F1(!254)**:稽核日誌表電腦名稱欄位 `computer_name`,見 BugFix.md。
  - **趨勢 / S18(!256)**:`av=no-standard` 篩選與 `antivirus.noStandard`;專區部門代碼支援結尾 `*` 前綴比對,預設 `S18*`,設 `-` 關閉。
  - **CI 加速(!255,Gemini 審查)**:`.gitlab-ci.yml` 改為 check 依變更目錄執行(develop、main、tag 一律全跑);4 個 check 加 `interruptible: true`;`deploy-api-test`、`deploy-web-test`、`rbac-test` 加 `resource_group: netops-test`;`check:ingest-int` 縮小觸發範圍;Gemini 審查後新增 `workflow` 規則擋掉 MR pipeline。`netops-test` resource group 的 `process_mode = oldest_first` 已由需求方設定。
  - 已知限制:`deploy/docker-compose.yml` 沒把 `NETOPS_ENDPOINT_*` 傳進容器,門檻改不了(SMARTIT-PLAN §11)。
- 檔案:`backend/src/modules/endpoints/*`、`backend/src/infra/{ms-release-health.ts,mssql/smartit-audit.ts,mssql/smartit-endpoints.ts,clickhouse/reader.ts,store/endpoints.ts}`、`backend/src/{app,config,openapi}.ts`、`deploy/gateway-rbac.yaml`、`.gitlab-ci.yml`
- 驗證:`npm test` 805 通過(!256);測試區驗收報告 `docs/archive/test-reports/2026-12-08-smartit-p1-p11-acceptance.md`。pipeline 1585(!248–!251)、1599(!256)。

## 2026-12-08 SmartIT 端點資訊後端(SI-1 ~ SI-3)
- 工作項目:SI-1 ~ SI-3
- 內容:新增 `modules/endpoints/`(OS 生命週期、Windows 更新分類與合規狀態、15 分鐘快取、清單 / 摘要 / 明細 / 匯出 / 重新整理 / 標記 8 支 API,權限 `netops.endpoint.read`、`netops.endpoint-mark.write`)、`infra/mssql/smartit-endpoints.ts`(沿用 `netops_reader` 與 `SMARTIT_DB_*`,不新增設定)、`infra/store/endpoints.ts`(標記與異動紀錄);`infra/mssql/smartit.ts` 抽出 `createSmartItQuery`、`fetchNanaPeople` 共用(AV-1 行為不變);`deploy/gateway-rbac.yaml` 新增群組 `netops.group.smartit` 與 3 個節點(只給 netops-admin)。
- 檔案:`backend/src/modules/endpoints/*`、`backend/src/infra/mssql/{smartit,smartit-endpoints}.ts`、`backend/src/infra/store/{endpoints,index}.ts`、`backend/src/app.ts`、`backend/test/{helpers.ts,unit/endpoints.test.ts}`、`deploy/gateway-rbac.yaml`
- 驗證:見 `docs/archive/test-reports/2026-12-08-smartit-si.md`

## 2026-12-07 IR / RP 正式區上線後改善(P3 / P4):每日統計新增 nodata 狀態、R5 排除私有網段 IP 範圍
- 工作項目:IR / RP 正式區上線後改善(P3、P4,`docs/archive/test-reports/2026-12-07-ir-rp-prod-verify.md` §3–§4)
- 內容:
  - P3:`deploy/db/02-netops-tables.sql` 確認 `netops.daily_rollup_status.status` 為 `VARCHAR(10)` 且無 CHECK 約束,僅更新註解為 `ok / failed / nodata`(不新增 migration);`daily-metrics.ts` 新增 `recordNoData` 與 `nodata` 狀態讀取;`sources.ts` 新增 `RollupNoDataError` 供 AD 超過保留期或早於最早資料時拋出;`rollup.ts` 將保留期外與 `RollupNoDataError` 改記 `nodata`(不計入 `failedCount`、不寫進 `lastError`、每小時重試略過,但報告缺漏仍只認 `ok`),狀態 API 回應新增 `failedCount`、`nodataCount`、`nodataDays`;補齊 `rollup.test.ts` 與 `report.test.ts` 測試。
  - P4:`composer.ts` 新增 `isIpRangeCountry`,於組合 R5 Top 5 外部來源國家時先排除 RFC1918、loopback、link-local、CGNAT、CIDR、IPv6 等 IP 範圍字串後再取 Top 5(AI 擬稿輸入同步受惠),不需改動資料庫既有每日統計;補齊 `report.test.ts` 單元測試。
- 檔案:`deploy/db/02-netops-tables.sql`、`backend/src/infra/db/daily-metrics.ts`、`backend/src/modules/report/{sources.ts,rollup.ts,composer.ts}`、`backend/test/unit/{rollup.test.ts,report.test.ts}`、`docs/archive/test-reports/2026-12-07-ir-rp-prod-polish.md`
- 驗證:`backend/` `npm run typecheck`、`npm run db:check-2012`、`npm test`(754 通過 / 0 失敗 / 0 略過)、`npm run build` 通過,詳見 `docs/archive/test-reports/2026-12-07-ir-rp-prod-polish.md`


## 2026-12-07 IR / RP 測試區驗收第二輪修正(B6、B8 後端部分):報告缺漏依來源判定、AD 彙總超過保留期記 failed
- 工作項目:IR / RP 驗收修正(B6,NetOps !235,`docs/archive/test-reports/2026-12-07-ir-rp-test-acceptance.md`)
- 內容:`backend/src/modules/report/composer.ts` PA / AD 各自判定缺漏,缺漏只讓對應來源的 KPI 與區塊顯示資料不足;`meta.missingDays` 為兩來源聯集,新增 `meta.missingBySource` / `prevMissingBySource`;缺值不以 0 補;AI 擬稿提示詞依來源列出缺漏日期。`service.ts` 只採用每日統計狀態為 `ok` 的日子。`sources.ts` AD 來源在 `ad_heat_1d` 最早格子晚於當天開始時丟錯,由排程記 `failed`(不寫 0)。
- 檔案:`backend/src/modules/report/{composer,service,sources}.ts`、`backend/test/unit/{report,rollup}.test.ts`、`docs/archive/test-reports/2026-12-07-ir-rp-acceptance-fix-2.md`
- 驗證:`backend/` `npm run typecheck`、`npm run db:check-2012`、`npm test`(752 通過 / 0 失敗 / 0 略過)、`npm run build` 通過,詳見 `docs/archive/test-reports/2026-12-07-ir-rp-acceptance-fix-2.md`

## 2026-12-07 IR / RP 測試區驗收修正(B3):日曆未結案事件單的處理中只算到今天(台灣時間)
- 工作項目:IR / RP 驗收修正(B3,NetOps !234,`docs/archive/test-reports/2026-12-07-ir-rp-test-acceptance.md`)
- 內容:`backend/src/infra/db/incidents.ts` 日曆彙總中,未結案事件單的「處理中」天數截止於今天(台灣時間),今天以後的日子不再算處理中;新增 `backend/test/unit/incident-calendar.test.ts`。B5(`netops.report-page.manage` 綁定 `netops.report.write`)沒有程式修改,屬 Gateway 權限綁定,處理方式見 `docs/archive/PROD-RELEASE-IR-RP.md` §3 步驟 6。
- 檔案:`backend/src/infra/db/incidents.ts`、`backend/test/unit/incident-calendar.test.ts`、`docs/archive/test-reports/2026-12-07-ir-rp-acceptance-fix.md`
- 驗證:`backend/` `npm run typecheck`、`npm run db:check-2012`、`npm test`(739 通過 / 0 失敗 / 0 略過)、`npm run build` 通過,詳見 `docs/archive/test-reports/2026-12-07-ir-rp-acceptance-fix.md`

## 2026-12-07 IR / RP 測試區驗收剩餘修正(N2):月報與季報趨勢圖 x 軸以本期長度為準
- 工作項目:IR / RP 驗收修正(N2,`docs/archive/test-reports/2026-12-07-ir-rp-test-acceptance.md`)
- 內容:`backend/src/modules/report/composer.ts` 的 `buildTrend` 改以本期天數(`curDays.length`)與本期週數(`c.length`)為 x 軸長度,上期依序對齊、超出本期長度的點捨去,修正 30 天月份(如 2026-11)對比 31 天上月時多出 `Day 31` 格的問題;於 `backend/test/unit/report.test.ts` 補上本期 30 天對上期 31 天、本期 31 天對上期 30 天與季報 13 週對 14 週的單元測試。
- 檔案:`backend/src/modules/report/composer.ts`、`backend/test/unit/report.test.ts`、`docs/archive/test-reports/2026-12-07-ir-rp-acceptance-fix-3.md`
- 驗證:`backend/` `npm run typecheck`、`npm test`(753 通過 / 0 失敗 / 0 略過)、`npm run build` 通過,詳見 `docs/archive/test-reports/2026-12-07-ir-rp-acceptance-fix-3.md`

## 2026-12-04 管理報告 RP-2:週 / 月 / 季報告組合、CRUD / 發布 / 撤回歷史、R8 AI 擬稿與 04:00 排程
- 工作項目:RP-2(`docs/INCIDENT-REPORT-PLAN.md` §4.2、§4.3、§4.5、§4.6、§6)
- 內容:新增 `backend/src/infra/db/reports.ts`(SQL Server 2012 `netops.report` / `report_history` 存取、`ROWVERSION` 樂觀鎖、撤回歸檔保留最近 5 版)、`backend/src/modules/report/{period,composer,service}.ts`(跨年週 / 閏年 / 季邊界、R1–R7 組合與缺資料 `insufficient` 標記、R7 精簡甘特圖最多 10 筆、R8 AI 擬稿只送統計數字、viewer 看不到草稿、04:00 自動產出草稿排程),並於 `routes.ts` 補齊 7 支 `/v1/reports*` API;新增 `test/unit/report.test.ts`。
- 檔案:`backend/src/infra/db/{reports,index}.ts`、`backend/src/modules/report/{period,composer,service,routes}.ts`、`backend/src/app.ts`、`backend/test/unit/report.test.ts`、`docs/{API,PROJECT-MAP,HANDOFF,IMPL-PLAN}.md`、`docs/archive/test-reports/2026-12-04-rp-2-report-api.md`
- 驗證:`backend/` `npm run typecheck`、`npm run db:check-2012`、`report.test.ts` + `rollup.test.ts` + `openapi.test.ts`、`npm run build`,詳見 `docs/archive/test-reports/2026-12-04-rp-2-report-api.md`

## 2026-12-04 管理報告 RP-1:每日統計排程、PA / AD 來源與回補工作 API
- 工作項目:RP-1(`docs/INCIDENT-REPORT-PLAN.md` §4.4、§4.6、§4.7、§6)
- 內容:新增 `backend/src/infra/db/daily-metrics.ts`(SQL Server 2012 同交易冪等取代 `daily_metric` / `daily_top` 與更新 `daily_rollup_status`)、`backend/src/modules/report/{sources,rollup,routes}.ts`(`ReportSource` 擴充介面,PA / AD 重用 `HeatReader` / `AdChartReader` 確保與儀表板一致、AD 只計 `repeat_lockout_accounts` 數量不存帳號、03:30 每日排程與每小時失敗重試、`POST /v1/reports/rollups/backfill` 202 續跑工作、`GET /v1/reports/rollups/status`);`openapi.ts` 新增 `netops.report.read/write`;新增 `test/unit/rollup.test.ts`。
- 檔案:`backend/src/infra/db/{daily-metrics,index}.ts`、`backend/src/modules/report/{sources,rollup,routes}.ts`、`backend/src/{openapi,app}.ts`、`backend/test/unit/rollup.test.ts`、`docs/{API,PROJECT-MAP,HANDOFF,IMPL-PLAN}.md`、`docs/archive/test-reports/2026-12-04-rp-1-daily-metrics.md`
- 驗證:`backend/` `npm run typecheck`、`npm run db:check-2012`、`rollup.test.ts` + `openapi.test.ts`、`npm run build`,詳見 `docs/archive/test-reports/2026-12-04-rp-1-daily-metrics.md`

## 2026-12-04 事件處理紀錄與管理報告 IR-5:權限節點與角色登記(`deploy/gateway-rbac.yaml`)
- 工作項目:IR-5(`docs/INCIDENT-REPORT-PLAN.md` §5、§6,K3;敏感變更:RBAC)
- 內容:`deploy/gateway-rbac.yaml` 新增 `netops.group.ops`(事件與報告,`icon: ticket`)、`netops.incident-page.read`、`netops.incident-page.write`、`netops.report-page.read`、`netops.report-page.manage`;`netops-admin` 納入全部 4 個節點,`netops-viewer` 僅納入兩個 `.read` 節點(主管直接指派 `netops-viewer`,不另開角色,且不指派成員)。
- 檔案:`deploy/gateway-rbac.yaml`、`docs/{HANDOFF,IMPL-PLAN}.md`、`docs/archive/test-reports/2026-12-04-ir-5-rbac.md`
- 驗證:靜態 YAML 與權限代碼一致性檢查,詳見 `docs/archive/test-reports/2026-12-04-ir-5-rbac.md`

## 2026-12-04 事件處理紀錄 IR-3(MR !226 建議 1):事件單詳情附帶後端實際保留天數 retentionDays
- 工作項目:IR-3(MR !226 建議 1)
- 內容:`backend/src/modules/incident/service.ts` 與 `backend/src/app.ts` 將 `config.paTtlDays` 與 `config.ad.ttlDays` 注入 `createIncidentService`,於事件單詳情回應(`GET / POST / PATCH / entries / evidence`)附加 `retentionDays: { paTraffic, paThreat, ad }`,讓前端依各環境實際保留天數(如測試區 3/3/14 天、正式區 30/90/90 天)判斷「回原頁查詢」連結是否過期,不再寫死 30/90 天;補 `backend/test/unit/incident.test.ts` 斷言並更新 `docs/API.md` §15。
- 檔案:`backend/src/modules/incident/service.ts`、`backend/src/app.ts`、`backend/test/unit/incident.test.ts`、`docs/API.md`
- 驗證:`backend/` `npm run typecheck`、`npm test`(728 通過 / 0 失敗 / 0 略過)、`npm run build`,詳見 `docs/archive/test-reports/2026-12-04-ir-3-timeline-calendar.md`

## 2026-12-04 事件處理紀錄與管理報告 IR-1:事件單後端 API、來源擴充介面與 SQL Server 儲存層(含 MR !225 審查修正)
- 工作項目:IR-1(`docs/INCIDENT-REPORT-PLAN.md` §3.3–§3.8、§6;`docs/API.md` §15;審查紀錄 `docs/archive/reviews/2026-12-04-ir-1-incident-api.md`)
- 內容:新增 `backend/src/infra/db/incidents.ts`(事件單全部 SQL / 交易封裝於 `infra/db/`,含 `UPDLOCK + HOLDLOCK` 年度取號、`ROWVERSION` 樂觀鎖、`addEvidence` 交易內 `WITH (UPDLOCK)` 鎖列合併 `sources` / 發生期間 S1、`q` 搜尋跳脫 LIKE 萬用字元、日曆 `daily_metric` 缺資料回 `null`)、`backend/src/modules/incident/{sources,service,routes}.ts`(PA / AD `IncidentSource` 擴充介面、M2 遞迴清理 `query`/`stats` 與列基本型別防 AD `message` 巢狀繞過、M1 證據 `link` 僅限站內單一 `/` 路徑、S2 `eventFrom/eventTo` / `assignee` / `actor` / `source` 篩選驗證與移除前端 `entries.meta`、PA `keysOf` 排除內網 `dstIp`、log 上限 200 筆、單筆上限 256 KB 回 413、狀態機轉換與 10 支 `/v1/incidents*` API);`openapi.ts` 宣告 `netops.incident.read` / `netops.incident.write`;新增單元測試 `test/unit/incident.test.ts` 與整合測試 `test/integration/incident.int.test.ts`(只允許 `giganexus_gw_poc_test`)。另配合開啟 Gateway MR !40(已審過)。
- 檔案:`backend/src/infra/db/{incidents,index}.ts`、`backend/src/modules/incident/{sources,service,routes}.ts`、`backend/src/{openapi,app}.ts`、`backend/package.json`、`backend/test/{unit/incident.test.ts,integration/incident.int.test.ts}`、`docs/{API,PROJECT-MAP,HANDOFF,IMPL-PLAN}.md`、`docs/archive/test-reports/2026-12-04-ir-1-incident-api.md`
- 驗證:`npm run typecheck`、`npm run db:check-2012`、`npm test`、`npm run build`,詳見 `docs/archive/test-reports/2026-12-04-ir-1-incident-api.md`

## 2026-12-04 事件處理紀錄與管理報告 DB-1:Drizzle 資料庫存取層、baseline migration 與 Compose 接線(含 MR !224 審查修正)
- 工作項目:DB-1(`docs/INCIDENT-REPORT-PLAN.md` §3.6、§6;ARCHITECTURE D51;`docs/DATABASE.md`;審查紀錄 `docs/archive/reviews/2026-12-04-db-1-drizzle-layer.md`)
- 內容:引入 `drizzle-orm@1.0.0-rc.4`、`drizzle-kit@1.0.0-rc.4` 並將 `mssql` / `@types/mssql` 對齊 Gateway(`11.0.2` / `9.1.11`,SmartIT 比對改跑 `tedious` 18.6.2,合併上測試區後須驗「立即比對」通過前不可合併至 `main`);新增 `backend/src/infra/db/`(`schema.ts` 對齊 `deploy/db/02-netops-tables.sql` 10 張表、`client.ts` 連線逾時 ≤ 5s 且斷線前 `log.warn` 記錯誤代碼後轉 424 `NETOPS_DB_UNAVAILABLE`、`sql2012-guard.ts` 含 2012 語法與 schema 越界檢查、`migrate.ts` 開發機手動執行且紀錄表在 `netops.__netops_migrations`,不接 CI);產生並強化冪等 baseline migration(`20261204023759_init`,含 `DATABASE_PRINCIPAL_ID(N'netops_app_role')` 檢查與 `DENY UPDATE, DELETE`);`config.ts`(`test` / `prod` 設主機缺密碼或必填欄啟動失敗)/ `app.ts` / `deploy/docker-compose.yml` 接上 `NETOPS_DB_*` 與 `netops_db_password`;`.gitlab-ci.yml` `check:backend` 加入 `npm run db:check-2012`,部署階段補 `unset NETOPS_DB_*` 與正式區密碼檔保護;新增單元與整合測試(`test/unit/db.test.ts`、`test/integration/db.int.test.ts` 白名單只允許 `giganexus_gw_poc_test`)與 `docs/DATABASE.md`(註明業務表 10 張)。
- 檔案:`backend/package.json`、`backend/package-lock.json`、`backend/drizzle.config.ts`、`backend/src/infra/db/*`、`backend/db/migrations/20261204023759_init/*`、`backend/scripts/check-sql2012.ts`、`backend/src/{config,app}.ts`、`backend/test/{unit/db.test.ts,integration/db.int.test.ts}`、`deploy/docker-compose.yml`、`.gitlab-ci.yml`、`docs/DATABASE.md`、`docs/PROJECT-MAP.md`、`docs/HANDOFF.md`、`docs/IMPL-PLAN.md`、`docs/archive/test-reports/2026-12-04-db-1-drizzle-layer.md`
- 驗證:`npm run typecheck`、`npm run db:check-2012`、`npm run db:generate`(無差異)、`npm test`、`npm run build`,詳見 `docs/archive/test-reports/2026-12-04-db-1-drizzle-layer.md`

## 2026-12-04 事件處理紀錄與管理報告 DB-0:SQL Server schema 與帳號初始化腳本(含 MR !222 審查修正)
- 工作項目:DB-0(`docs/INCIDENT-REPORT-PLAN.md` §3.6、§6;ARCHITECTURE D51;審查紀錄 `docs/archive/reviews/2026-12-04-db-0-netops-schema.md`)
- 內容:新增 `deploy/db/01-netops-schema.sql`(建立 schema `netops`、強制隔離測試庫 `netops_app` / `netops_migrate` 與正式庫 `netops_prod_app` / `netops_prod_migrate`、跨庫 SID 隔離檢查 M1、既有 USER SID 核對 S1、`CHECK_EXPIRATION = OFF`、`ALTER ROLE ... ADD MEMBER`、只授權 `netops` schema;對 `incident_entry` / `incident_evidence` 採 schema 層級授權 + 條件式 `DENY UPDATE, DELETE` + DB-1 migration 補下 `DENY`;支援 `giganexus_gw` / `giganexus_gw_test` / `giganexus_gw_poc_test`、`sqlcmd` 變數不寫密碼、可重複執行、僅用 SQL Server 2012 語法)與 `deploy/db/README.md`(需求方分區執行步驟、`msdb.dbo.backupset` 備份查詢、負向權限驗證清單與 `netops_prod_migrate` 保管規則),並同步更新企劃 §3.6 帳號欄。
- 檔案:`deploy/db/01-netops-schema.sql`、`deploy/db/README.md`、`docs/INCIDENT-REPORT-PLAN.md`、`docs/archive/reviews/2026-12-04-db-0-netops-schema.md`、`docs/PROJECT-MAP.md`、`docs/HANDOFF.md`、`docs/IMPL-PLAN.md`、`docs/archive/test-reports/2026-12-04-db-0-netops-schema.md`
- 驗證:SQL Server 2012 靜態語法檢查(`sql2012-guard` 0 違規,M1/S1 修正後重跑通過)與 `backend` `npm test`,詳見 `docs/archive/test-reports/2026-12-04-db-0-netops-schema.md`

## 2026-12-02 AV 驗收後端修正(AC-01 / 02 / 03 / 06 / 08 / 09 / 11、CR-07)
- 工作項目:AD-VIZ-PLAN AV 驗收(`docs/reviews/2026-12-02-av-acceptance.md`、`docs/reviews/2026-12-02-av-4-code-review.md` CR-07)
- 內容:
  - AC-01:4776 帳號改取「登入帳戶」、原因取「錯誤碼」(狀態碼對照補 0xC0000371 / 0xC000005E / 0xC0000413);帳號空白的 4776 不算登入失敗,`/ad/insight` 另回 `noAccountAuthFails`,時段明細 `summary.noAccount`。`migrations/006` 換 `ad_heat_*` 物化檢視(005 不再建立),`deploy/clickhouse/ad-fix-006.sh` / `.sql` 一次性補舊資料並重建彙總(只寫不套,RUNBOOK-ad §5.1)。
  - AC-11:4740 解析「呼叫者電腦名稱」(工作站)。
  - AC-02 / 03:C1 本期改用和 C2 同粒度的彙總;`kpi.coverFrom`、`kpi.partial`;快取鍵加版本。
  - AC-06:AD 每日摘要只等每日同步的 AD 類別(`adDayReady`),不等 PA User-ID 等晚到的檔。
  - AC-08:AI 資料的 DC 改寫最後一筆事件時間(`dcVolume.lastEventAt`)、無帳號的驗證失敗另段。
  - AC-09:SmartIT 非工號帳號列成可勾選的 `optional`(只寫電腦名稱;預設不寫入)。
  - CR-07:`GET /ad/events`(含匯出)加 `privileged`。
- 檔案:`backend/src/modules/ad/core/adlog.js`、`backend/src/infra/clickhouse/ad-charts.ts`、`ad-reader.ts`、`backend/src/modules/ad-viz/dashboard.ts`、`backend/src/modules/ai/core/ad-explain.ts`、`backend/src/modules/ip-names/smartit*.ts`、`backend/src/modules/ftp/daily-sync.ts`、`backend/src/app.ts`、`deploy/clickhouse/migrations/005`、`006`、`deploy/clickhouse/ad-fix-006.*`
- 驗證:`npm run typecheck`、`npm test`(見 `docs/archive/test-reports/2026-12-02-av-acceptance-backend.md`)、`npm run build`;測試區 ClickHouse 唯讀查詢驗證正規表示式

## 2026-11-24 AD 測試區驗收修正:`deploy/RUNBOOK-ad.md` 切換步驟與手動 `up` 指令
- 工作項目:AD 測試區驗收修正(`docs/archive/test-reports/2026-11-24-ad-acceptance.md` §3、§5;Gemini 修正,待 Claude 審查)
- 內容:
  - §8.1 環境檔路徑由不存在的 `/srv/giga-netops/test/.env` 改為 `/srv/giganexus/deploy/netops.env`,套用與回復 `ftp` 皆改為在 GitLab 重跑最近一次 `develop` pipeline 的 `deploy-api-test`(確認日誌 `OK   netops-pa 沒有變更,沿用原容器`),並補上正式區(主機 3 `/srv/giganexus/deploy/netops.env`、`deploy-prod`,會不會重建 `netops-pa` 以 CI 日誌為準)。
  - §4、§7.1 第 2 步一併移除不帶 `IMAGE_TAG` 的手動 `docker compose ... up` 指令(避免落回 `netops-api:dev`),改為透過 CI pipeline 重跑套用。
- 檔案:`deploy/RUNBOOK-ad.md`
- 驗證:全文搜尋確認已無 `/srv/giga-netops/` 路徑與不帶 `IMAGE_TAG` 的手動 `up -d` 指令

## 2026-11-24 AD-2 / AD-3 審查修正(!186、!187)
- 工作項目:AD-2(!186)、AD-3(!187)Gemini 審查修正
- 內容:!186(AD-2):`Install-NetOpsAdAgent.ps1` 升級既有服務改用 CIM `Win32_Service.Change`(驗證 `ReturnValue == 0`),避免 PowerShell 5.1 吞掉含空白路徑雙引號;`winlog.rs` `log_info` 改用反向 `EvtQueryReverseDirection` 讀最新 `EventRecordID` 且 `agent.rs` 換世代前二次確認;`agent.rs` 整批事件皆被過濾且尚未追上水位時立即接續掃描;`RUNBOOK-ad.md` §7.2 事件名稱修正為 `agent_service_stopped`、`2026-11-23-ad-2.md` 標註 `watermarks()` 已解決。!187(AD-3):`ad-epoch.ts` / `ad-backfill.ts` 改以迴圈算 min/max 防 20 萬列以上 `RangeError`;`source.ts` / `ad-reader.ts` 將 `computer` / `dcDomain` 正規化(與 FTP 一致)且全走 `query_params`;`routes.ts` `dcDomain` 上限 128 → 253;`createChAdSource.overview` 改由 `hours` 算天數不額外掃描 `reader.days()`;`ai/service.ts` 無 AD 事件提示依來源調整措辭。
- 檔案:`ad-agent/scripts/{Install-NetOpsAdAgent.ps1,tests/Test-AgentScripts.ps1}`、`ad-agent/src/{winlog,agent,agent/tests}.rs`、`deploy/RUNBOOK-ad.md`、`docs/archive/test-reports/2026-11-23-ad-2.md`、`backend/src/ingest/{ad-epoch,ad-backfill}.ts`、`backend/src/modules/ad/{source,routes}.ts`、`backend/src/infra/clickhouse/ad-reader.ts`、`backend/src/modules/ai/service.ts`、`backend/test/{unit/ad3.test.ts,integration/ad3.int.test.ts}`
- 驗證:AD-2 `build-release.ps1 -TestOnly`(clippy 0 警告、cargo 60 通過、腳本 76 通過);AD-3 backend `typecheck`、`build`、`npm test` 與 CI `check:ingest-int`

## 2026-11-24 AD 查詢切換 ClickHouse、DC Agent 狀態、FTP 對帳與補漏(AD-3 後端)
- 工作項目:AD-3(`docs/AD-AGENT-PLAN.md` §5、§6.1、§8;ARCHITECTURE D49;需求方 2026-11-24 D1–D5;前端交 Gemini)
- 內容:`NETOPS_AD_SOURCE=ftp|clickhouse`(未設定 ftp):AD 總覽、明細、匯出、AI 問答經 `modules/ad/source.ts` 切換,ClickHouse 端 SQL 重現 `summarizeAd`(`infra/clickhouse/ad-reader.ts`,唯讀、query_params);明細新增 `computer`、`dcDomain`、`name` 條件,總覽與明細附 `names`;匯出加 DC 網域、來源名稱、資料來源欄。新增 `GET /v1/ad/agents`(心跳白名單整理,ok / stale / offline)、`/v1/ad/reconciliations`、`/v1/ad/backfills(/:id)`(路徑同 PA,D4)。`netops-ingest` 新增 AD FTP 補漏(`ingest/ad-backfill.ts`),世代判定「CSV 分段錨定 + 水位保護」(`ingest/ad-epoch.ts`,D1),未裝 Agent 的 DC 世代 0 全量寫入(D2)。`adContext` 拆出 `adContextFromSummary`(輸出不變)。Compose:netops-api 加 `NETOPS_AD_SOURCE`、`NETOPS_TTL_AD_DAYS`,netops-ingest 加 `FTP_AD_DIR`;env 範本註解;`RUNBOOK-ad.md` §8。不需要新 migration、不需要新權限代碼。
- 檔案:`backend/src/modules/ad/{source,agents,reconcile,recon-routes,routes}.ts`、`backend/src/modules/ad/core/ad-ai.js`、`backend/src/infra/clickhouse/{ad-reader,ad-backfill}.ts`、`backend/src/infra/redis/{ad-status,ad-backfill}.ts`、`backend/src/ingest/{ad-epoch,ad-backfill,ad-rows,main,config}.ts`、`backend/src/{app,config}.ts`、`backend/src/modules/ai/{service,index}.ts`、`deploy/docker-compose.yml`、`deploy/*.env.example`、`deploy/RUNBOOK-ad.md`
- 驗證:見 `docs/archive/test-reports/2026-11-24-ad-3.md`

## 2026-11-23 AD 事件接收容器與 ClickHouse 寫入(AD-1)
- 工作項目:AD-1(`docs/AD-AGENT-PLAN.md` §8;ARCHITECTURE D49、審查 H1–H4、M2)
- 內容:新增 `netops-ad-receiver`(`backend/src/ad-receiver/`,netops-api 同映像另一個進入點,port 51295 只發佈 127.0.0.1):每台 DC 一把 Token(對應表只存 SHA-256)、核對 `computer` / `domain`、預設拒絕(只有 `/healthz` 免 Token)、每台 DC 每分鐘 120 個請求、單批 1,000 筆 / 4 MB;Redis Lua 依 `(computer, channel, log_epoch)` 水位去重後才寫 Stream `netops:ad:log:events`。`netops-ingest` 加第二個 Writer(只讀 AD Stream,失敗不卡住 PA)寫 `netops.ad_events`、第二個 Archiver 每天 02:30 匯出 `ad-archive/YYYY/ad_events_YYYY-MM-DD.parquet`。ClickHouse `migrations/005-ad1-ad-events.sql`(`ad_events`、`ad_heat_5m` / `1h` / `1d`、3 個 MV);`apply-schema.sh` 的 TTL 佔位符也代入 migrations(`{{TTL_AD_RAW}}`)。Compose、CI(測試區每次只重建 receiver、`--no-deps`;正式區 `NETOPS_AD_RECEIVER` 開關)、`host2/3-set-ad-secrets.sh`、`host2-setup-pa-archive.sh ad`、`deploy/RUNBOOK-ad.md`。**不改 `pa-collector/`,不重建 `netops-pa`**。
- 檔案:`backend/src/ad-receiver/`、`backend/src/infra/redis/{ad-receiver,ingest}.ts`、`backend/src/infra/clickhouse/{index,archive}.ts`、`backend/src/ingest/{ad-rows,rows,writer,main,config,archive}.ts`、`deploy/clickhouse/`、`deploy/docker-compose.yml`、`deploy/*.env.example`、`deploy/host2-set-ad-secrets.sh`、`deploy/host3-set-ad-secrets.sh`、`deploy/RUNBOOK-ad.md`、`.gitlab-ci.yml`
- 驗證:見 `docs/archive/test-reports/2026-11-23-ad-1.md`

## 2026-11-20 威脅特徵碼後端、收集器與驗收修正(TS-1~TS-3、ts-fix-1)
- 工作項目:TS-1、TS-2、TS-3、ts-fix-1(`docs/archive/THREAT-SIGNATURE-PLAN.md`)
- 內容:收集器 `pa-collector/netops_pa/signatures.py`(`PA_SIGNATURE_*` 預設關閉,CPU 保護含讀大清單前重查,失敗保留快照,心跳 `signature*` 欄位,按需 `show threat id`);後端 `modules/pa-signature/`(14 條 API、D1 / D2 版本差異歷史與 `rebuilt`、命中比對雙路由 TS-Q8、規則覆蓋、`forAi`、戰情室 `newSignatureHits`)、`infra/{redis,store}/pa-signature.ts`、`ClickHouseReader.signatureHitCounts` / `signatureHits` / `topApps`;`kind: 'pa-signature'` AI 摘要;`deploy/gateway-rbac.yaml` 新增 `netops.pa-signature-page.*`、`deploy/kb-backup/backup.sh` 加 `pa-signature`、`deploy/docker-compose.yml` 與 env 範本加 `PA_SIGNATURE_*`(預設 0);ts-fix-1:Unknown 佔位視為查無(收集器與後端讀取端)、`hits30d`、AI 摘要零新增措辭。合併 `develop` 會重建 `netops-pa`(PA Syslog 中斷,需網通重新 Commit)。
- 檔案:`pa-collector/netops_pa/signatures.py`、`backend/src/modules/pa-signature/`、`backend/src/infra/{redis,store}/pa-signature.ts`、`backend/src/modules/ai/`、`backend/src/modules/pa-live/warroom.ts`、`deploy/gateway-rbac.yaml`、`deploy/kb-backup/backup.sh`、`deploy/docker-compose.yml`(!164、!166、!168、!172)
- 驗證:pa-collector `ruff`、`pytest` 131 通過;backend `typecheck`、`build`、`npm test` 536 通過;`test:int` 本機未跑(沒有一次性 ClickHouse / Redis)

## 2026-11-19 PA 安全規則後端與收集器(PR-1、PR-2、PR-5)
- 工作項目:PR-1、PR-2、PR-5(`docs/WARROOM-DIRECTION-POLICY-PLAN.md` §3)
- 內容:收集器 `pa-collector/netops_pa/policies.py`(`PA_POLICY_*` 預設關閉,白名單 op,CPU > 50% 不讀,空規則 / 解析失敗不覆蓋快照);後端 `modules/pa-policy/`(清單、單條、手動重新整理冷卻 5 分鐘、版本與差異 50 份、排序檢查、AI 判讀回答驗證 `verify.ts` 與 SSE `verify` 事件)、`POST /v1/ip-name-range-lookups`、`infra/{redis,store}/pa-policy.ts`;`kind: 'pa-policy'` AI 判讀;`deploy/gateway-rbac.yaml` 新增 `netops.pa-policy-page.*`、`deploy/kb-backup/backup.sh` 加 `papolicy`、`deploy/docker-compose.yml` 與 env 範本加 `PA_POLICY_*`(預設 0)。`verify` 事件欄位 !157 由 `line` 改為 `reason` / `actual`。
- 檔案:`pa-collector/netops_pa/policies.py`、`backend/src/modules/pa-policy/`、`backend/src/modules/ip-names/routes.ts`、`backend/src/infra/{redis,store}/pa-policy.ts`、`backend/src/modules/ai/`、`deploy/`(!141、!145、!146、!149、!151、!157)
- 驗證:pa-collector `pytest` 115 通過(`test_pa_query.py::test_whitelist_and_no_redirect` 在 Windows 偶發失敗,重跑通過);backend `npm test` 510 通過;`test:int` 本機未跑

## 2026-11-18 戰情室進出方向後端(WD-1)
- 工作項目:WD-1(`docs/WARROOM-DIRECTION-POLICY-PLAN.md` §2.2)
- 內容:`modules/pa-live/warroom.ts`:`links[]` 加 `outConn` / `outDeny` / `outThreat`(每秒,連出 = 來源內部且目的外部),`sources[]`、`segments[]` 加 `outConn`(筆數);pair key 加方向、抽樣放大同樣套用;不加 API、權限、設定。
- 檔案:`backend/src/modules/pa-live/warroom.ts`、`warroom-routes.ts`(!140)
- 驗證:單元測試補連入 / 連出 / 內部互連 / 轉送、抽樣放大、Top 攻擊 IP 只算連入;`test:int` 本機未跑

## 2026-11-18 網段設定 × IP 對照表搭配後端(SG-4)
- 工作項目:SG-4(`docs/archive/SEGMENT-SETTINGS-PLAN.md` §3、§6 Q3、Q4)
- 內容:新增 `POST /v1/ip-name-lookups`(依 IP 查名稱,最多 200 個;x-permission `netops.ip-name.read`、稽核 meta),給搭配 A(未分類 IP 名稱)與 D(戰情室提示設備名稱);戰情室 WR-1 `segments[].topIps`(連線數前 5 的內部 IP,不含名稱)。
  - **D45 範圍變更(需求方 2026-11-18「依建議」)**:`/pa-live/warroom`、`/pa-live/risk` 不再附 IP 對照表 `names`(移除 `config.ipNames`);名稱只經 `/ip-name-lookups`(`netops.ip-name.read`)。其他 PA API 照 D45 不變。前端 `useWarroom` 不再 `absorbNames` 這兩支回應。
- 檔案:`backend/src/modules/ip-names/routes.ts`、`backend/src/modules/pa-live/warroom.ts`
- 驗證:`test/unit/ip-names.test.ts`、`test/unit/segments.test.ts`;全套見 MR

## 2026-11-18 網段設定 API、warroom.json 歷史與 NAS 備份(SG-1)
- 工作項目:SG-1(`docs/archive/SEGMENT-SETTINGS-PLAN.md` §4、§6、§7 Q7)
- 內容:
  - 新增 `GET/PUT /v1/warroom-segments`、`POST /v1/warroom-segment-previews`(`modules/pa-live/segments*.ts`);整份寫入帶 version,不符回 409 `NETOPS_SEGMENTS_VERSION_CONFLICT`;驗證失敗 400 附欄位清單(`checkWarroomConfig`,`parseWarroomConfig` 改呼叫它,行為不變);`findOverlaps` 列出不同網段重疊的 CIDR;預覽 `previewSegments` 近 5 分鐘各網段連線數與未分類 Top 20(只讀 Redis)。
  - 權限 `netops.segment.read/.write`(OpenAPI x-permissions);`deploy/gateway-rbac.yaml` 新增選單 `netops.segment-page.read/.write`(只給 netops-admin)、群組 `netops.group.knowledge` 名稱改「網通設定」(代碼不改)、排序 網段設定 10 → IP 對照表 20 → 知識庫 30。
  - `infra/store/warroom.ts` `saveConfig`:寫入前舊檔存 `warroom/history/warroom-<時間>-v<版本>.json`,保留 20 份。
  - `deploy/kb-backup/backup.sh`:打包 `knowledge` + `warroom`(排除 `ai-hourly.json` 與 `*.tmp`),沿用保留份數、sha256、檔數核對、健康檢查;NAS 掛載不變。
- 檔案:`backend/src/modules/pa-live/{segments,segments-routes,warroom}.ts`、`backend/src/infra/store/warroom.ts`、`backend/src/app.ts`、`backend/src/openapi.ts`、`deploy/gateway-rbac.yaml`、`deploy/kb-backup/backup.sh`、`frontend/src/router.ts`
- 驗證:`test/unit/segments.test.ts` 9 項;全套見 MR

## 2026-11-14 IP 對照表(AC3)
- 工作項目:AC3(ARCHITECTURE D45)
- 內容:
  - 新增 `modules/ip-names/`:`core.ts`(IPv4 / CIDR 正規化、範圍小的優先查名稱、匯入列解析與差異、名稱搜尋 → IP 範圍)、`service.ts`(快取索引、單筆編輯、匯入預覽 15 分鐘 / 每人 1 份、版本不同拒絕確認、`aiNamesSection`)、`routes.ts`(API.md §11;權限 `netops.ip-name.read|write`,稽核 meta)。
  - 新增 `shared/xlsx.ts`(不加套件:ZIP 不壓縮寫出 + 下拉清單;讀 stored / deflate,解壓縮總量 30 MB 上限)與 CSV 解析;`infra/store/ip-names.ts`(`ipnames/ip-names.json`)。
  - `app.ts`:`ipNames` 服務、`preSerialization` 對 `config.ipNames` 的路由附 `names`;12 支 PA API 標記;`live-routes.ts` 串流 snapshot / logs 附名稱。測試用 `deps.logStream`。
  - `pa/log-routes.ts`:`name` 條件(對照表換成 IP 範圍,上限 1,000 個)、匯出多兩欄名稱;`reader.ts` `TrafficFilter.ipRanges`(兩個陣列參數,比對來源 / 目的 / NAT)。
  - `ai/service.ts`:分析與問答提示詞附 IP 對照(`deps.ipNames`)。`openapi.ts` 新增兩個權限;`deploy/gateway-rbac.yaml` 新增選單 / 按鈕節點只給 netops-admin。
- 驗證:`npm run typecheck`、`npm test`、`npm run build`

## 2026-11-13 AI 分析、問答、外部 IP 學習改查 ClickHouse(AC2)
- 工作項目:AC2(ARCHITECTURE D44)
- 內容:
  - 新增 `modules/ai/ch-source.ts`:分析(每小時摘要 + `pa_heat_1d` / 每小時彙總的粗摘要,`meta.grain`)、PA 其他 log(威脅類 30 天內每小時摘要、30–90 天原始表前 30 種組合;解密 / GlobalProtect / User-ID 仍讀 FTP 摘要)、問答證據(原始 TRAFFIC 依組合與小時累計最多 20,000 列 + 15 筆範例;威脅類依組合累計;超過保留期限標示 `skipped`)、外部 IP 學習的 `recentSummaries`(每小時摘要)。
  - `infra/clickhouse/reader.ts`:新增 `aiTrafficFlows`、`aiTrafficSamples`、`aiThreatGroups`、`aiDays`、`aiTops` 與 `aiWhere`;IP 條件抽成 `ipClause`(`trafficWhere` 共用,行為不變)。值一律放 query_params。
  - `modules/ai/service.ts`:依來源分流(`ftp` 舊流程原封保留);`prepareAnalysis` / `prepareQuestion` 改 async,ClickHouse 失敗在串流開始前回 503;AD 問題 ClickHouse 失敗時只略過防火牆資料。`meta` 加 `source` / `dataSource`、粒度;`scan` / `evidence` 加 ClickHouse 欄位。
  - `config.ts`:`NETOPS_AI_SOURCE`(未設定時 test → clickhouse、prod / dev → ftp)、`IPLEARN_DAYS` 上限 30;`POST /kb/ip-learnings` 的 `days` 上限 30。
  - `ai/core/context.js` `buildContext` 加選填 `opts.source`(來源說明;不給時同舊版)。`iplearn.js` 的 `recentSummaries` 可回 Promise(`await`,舊版測試基準仍相同)。`pa-events/importer.ts` `eventsForIps` 加 `types`。`evidence.js` 未改(與舊版逐字相同的測試仍通過)。
  - Compose:`NETOPS_AI_SOURCE`(空白依 GW_ENV);`deploy/test.env.example` 加說明。
  - `modules/ai/sse.ts`:「用戶端已斷線就不開始」改看 `req.raw.socket.destroyed`。路由在 `hub.open` 前 await 時,請求本文讀完的 IncomingMessage 已自動 destroy,原本的 `req.raw.destroyed` 會誤判為斷線而不送任何資料(CI「用戶端中途斷線」測試逾時)。
- 檔案:`backend/src/modules/ai/ch-source.ts`、`backend/src/modules/ai/service.ts`、`backend/src/modules/ai/index.ts`、`backend/src/modules/ai/routes.ts`、`backend/src/modules/ai/core/context.js`、`backend/src/infra/clickhouse/reader.ts`、`backend/src/config.ts`、`backend/src/app.ts`、`backend/src/modules/kb/ai-routes.ts`、`backend/src/modules/iplearn/core/iplearn.js`、`backend/src/modules/pa-events/importer.ts`、`deploy/docker-compose.yml`、`deploy/test.env.example`、`backend/test/unit/ai-ch.test.ts`、`backend/test/integration/ai.int.test.ts`、`backend/test/fixtures/fake-ch.ts`
- 驗證:見 MR(typecheck、`npm test`、`npm run build`;整合測試在 CI `check:ingest-int`)

## 2026-11-13 對帳後每日同步解密 / GlobalProtect / User-ID / AD(AC1)
- 工作項目:AC1(ARCHITECTURE D43、D44)
- 內容:新增 `modules/ftp/daily-sync.ts`:自動對帳每一輪結束後(`createReconciler` 新增 `after`)接著同步這四類;只排 FTP 保留期限內的日子(依檔名日期,`fileDataDay`),不同步 TRAFFIC 與威脅類。前一天沒全部匯入時照對帳規則每 10 分鐘再看、FTP 30 分鐘最多列一次、一天最多 90 次後停止並 warn;超過保留期限仍沒匯入記 warn(每類型每天一次,從沒匯入過的類型不記)。其他類型 log 的 `sync` 可只排指定類型與日期,新增 `dayState`、`hasAnyFile`;AD 新增 `dayState`、`hasAnyDay`。`GET /ftp/pa/status`、`GET /ftp/ad/status` 加 `daily`。新設定 `NETOPS_DAILY_SYNC`(預設 1)。
- 檔案:`backend/src/modules/ftp/daily-sync.ts`、`backend/src/modules/pa/reconcile.ts`、`backend/src/modules/pa/importer.ts`、`backend/src/modules/pa-events/importer.ts`、`backend/src/modules/ad/importer.ts`、`backend/src/modules/ftp/routes.ts`、`backend/src/modules/ftp/ad-routes.ts`、`backend/src/app.ts`、`backend/src/config.ts`、`deploy/docker-compose.yml`、`backend/test/unit/daily-sync.test.ts`
- 驗證:`npm run typecheck`、`npm test`、`npm run build`(見 MR)

## 2026-11-13 對帳改每天 08:10、缺口自動補漏
- 工作項目:C3(需求方 2026-11-13 決定)
- 內容:對帳時間支援分鐘(`NETOPS_RECON_TIME=HH:MM`,預設 08:10;舊 `NETOPS_RECON_HOUR` 相容,`-1` 不自動)。自動對帳發現 `gap` 時同手動補漏的流程送出工作(`createdBy` = `system:recon`;`planBackfill` 手動與自動共用),補漏排隊 / 執行中、FTP 還沒分析、佇列滿時照對帳重試規則每 10 分鐘再試,同一天每天最多自動送 3 次、補完 20 分鐘後才重新判斷、全系統同時只有 1 個自動補漏(資安審查:不擋人工補漏);FTP 保留期限(`NETOPS_FTP_RETENTION_DAYS`,預設 10,最多 30)內的缺口與 pending 每天再補,到期仍未完成記 warn。`NETOPS_RECON_AUTO_BACKFILL=0` 關閉。
- 檔案:`backend/src/config.ts`、`backend/src/app.ts`、`backend/src/modules/pa/reconcile.ts`、`backend/src/modules/pa/recon-routes.ts`、`deploy/docker-compose.yml`、`backend/test/unit/ch-recon.test.ts`、`backend/test/unit/ch-overview.test.ts`
- 驗證:`npm run typecheck`、`npm test`、`npm run build`(見 MR)

## 2026-11-13 Log 明細查詢加威脅 log 與來源 / 目的國家(V-b2 驗收 C7 第二輪)
- 工作項目:V-b2 驗收追加(需求方 2026-11-13 決定)
- 內容:`POST /pa/log-searches` 加 `type`(TRAFFIC / THREAT)、`severity`、`threat`、`srcCountry`、`dstCountry`。THREAT 查 `pa_threat_logs`(log_type = threat;`reader.searchThreat`、`threatSearchWhere`、`threatCount`),資料列 `threat` 為威脅名稱、嚴重度 informational 回 info,匯出檔名 `PA_threat_`;TRAFFIC 帶 severity / threat 回 400。`trafficWhere` 加 srcCountry / dstCountry,`searchTraffic` 與 `searchThreat` 共用 `search()`。路由與權限不變。
- 檔案:`backend/src/infra/clickhouse/reader.ts`、`backend/src/modules/pa/log-routes.ts`、`backend/test/fixtures/fake-ch.ts`、`backend/test/unit/ch-detail.test.ts`、`backend/test/integration/reader.int.test.ts`
- 驗證:`npm run typecheck`、`npm test`、`npm run build`(見 MR);`test:int` 看 CI

## 2026-11-13 熱力圖:彙總表沒有的格子回 null 並列進 gaps(C1)
- 工作項目:V-a(V-b2 第一輪驗收 C1)
- 內容:`buildCells` 原本把 `coverage.since` 之後、彙總表沒有列的格子補成 0,11-13 00:00–08:30(彙總部署前)因此顯示 `v=0`、`partial=false`、`gaps=[]`。改成沒有列一律 `v=null`、`level=0`;`since` 之後、已結束超過 10 分鐘(`MISSING_GRACE_MS`,避免最後幾格遲到的寫入一直閃「不完整」)的連續缺格合併成 `{ reason: 'no-data' }`,併進 `coverage.gaps`,重疊的格子 `partial=true`。`gapsKnown` 仍只代表每日對帳。`docs/API.md` §4.4、OpenAPI `description` / `x-gherkin` 同步。時段明細 `severity` 後端原本就支援,不改。
- 檔案:`backend/src/modules/pa-heat/heat.ts`、`service.ts`、`routes.ts`、`backend/test/unit/pa-heat.test.ts`、`docs/API.md`
- 驗證:`npm run typecheck`、`npm test`(330 / 330)、`npm run build` 通過;`npm run test:int` 本機沒有 Docker,交給 MR 的 CI(整合測試未改)

## 2026-11-13 冷歸檔 NAS 準備腳本:權限檢查誤報
- 工作項目:C4
- 內容:`deploy/host2-setup-pa-archive.sh` 的群組權限檢查 `case "$G" in "1000 d???r?x"*)` 把萬用字元 `?` 放在引號內,被當成字面字元,永遠比對不到,權限正確(群組 1000、`r-x`)也印 WARN(需求方 2026-11-13 在主機 2 執行時發現)。改成 `"1000 d"???r?x*`(引號外才是萬用字元)。只影響提示訊息:目錄、標記檔與寫入測試本來就正確,不需要重跑腳本。
- 檔案:`deploy/host2-setup-pa-archive.sh`
- 驗證:同一段比對在本機 sh 與主機 2 WSL(dash)執行:`1000 drwxr-x---`、`1000 drwxr-xr-x`、`1000 drwxrwx---` 通過;`0 drwxr-x---`、`1000 drwx------`、`1000 drwxr-----`、`10000 drwxr-x---` 警告;`sh -n` 語法檢查

## 2026-11-13 ClickHouse 建表:舊表也能升級(測試區部署失敗修正)
- 工作項目:V-a、C1(`BugFix.md` 同日紀錄)
- 內容:① `deploy/clickhouse/schema.sql`:`pa_traffic_hourly_src_mv` 之前先 `ALTER TABLE netops.pa_traffic_hourly_src ADD COLUMN IF NOT EXISTS bytes_sent / bytes_recv`;檔頭補規則「MV 用到 migration 才加的欄位,MV 之前要先補欄位」。其他 MV 檢查過:`pa_traffic_hourly_app_mv` 沒用到新欄位;熱力圖 6 個 MV 的目標表是 V-a 新表、來源欄位(`pa_traffic_logs.bytes_sent / bytes_recv`、`pa_threat_logs.severity / log_type / src`)C1 起就有;`migrations/001`(threat 欄位)沒有 MV 依賴;`002` 只改設定。② `deploy/clickhouse/test-upgrade.sh` 與 `upgrade-test/before-va.sql`(V-a 合併前 e0a8e79 的 schema + 001、002):套舊版 → 寫一列 → `apply-schema.sh` 兩次 → 檢查欄位、8 個 MV、003 的新查詢、升級後的寫入有進來源彙總與 3 個熱力圖表 → 刪資料庫;只能對 `netops-int-*` 容器執行。③ `.gitlab-ci.yml` `check:ingest-int` 在原本的空資料庫建表之前跑升級測試。
- 資料影響(主機 2 唯讀查詢,2026-11-13):測試區沒有 `pa_heat_5m / 1h / 1d` 與 6 個熱力圖 MV;`pa_traffic_hourly_src` 沒有上傳 / 下載欄位,MV 仍是舊查詢(sessions、bytes 有在寫);原始 TRAFFIC 從 2026-11-11 08:36 起。合併部署後用 `rebuild-day.sh` 回填(需求方同意後執行),步驟見 MR。
- 檔案:`deploy/clickhouse/{schema.sql,test-upgrade.sh,upgrade-test/before-va.sql}`、`.gitlab-ci.yml`
- 驗證:`sh -n`、CI `check:ingest-int`(本機沒有 ClickHouse)

## 2026-11-12 C4 冷歸檔與時段明細冷路由
- 工作項目:C4、V-a 第 5 步(ARCHITECTURE D30、D35;X1 = A 歸檔原始 log,CQ12、CQ14)
- 內容:① `netops-ingest` 每天 02:30 起把前一天的 TRAFFIC 與威脅類匯出成 Parquet(IP 轉文字、ZSTD、row group 10 萬列),本機暫存(volume `netops_ingest_staging`)→ NAS `pa-archive/YYYY/` 的 `.tmp` → 重讀比對 SHA-256 → ClickHouse(`netops_cold`)讀回列數 = 來源 → 改名、`.sha256`、manifest `netops.pa_archive_manifest`(migration 004)。② 失敗每小時重試到資料被 TTL 刪除前;D+25(測試區 D+2)心跳 `archiveState=late`、日誌 error;沒有標記檔 `.giga-netops-archive` 不寫(`nas-missing`)。③ 每小時比對來源列數,補漏 / 去重後重新歸檔。④ 保留期限 `NETOPS_ARCHIVE_KEEP_DAYS`(測試區 14、正式區 0 或 ≥ 366)。⑤ 冷查詢鎖加 `refresh`,歸檔與冷明細共用。⑥ `netops-api` 時段明細冷路由:先查 manifest(缺任何一天 404 `NETOPS_COLD_ARCHIVE_NOT_FOUND`),再以 Parquet 子查詢跑和熱路由相同的查詢(`heat.ts` 抽出 `runSlice`、`queryRunner`,熱路由行為不變)。⑦ Compose:`netops-clickhouse` 唯讀掛 NAS 歸檔到 `user_files/archive`、`group_add: ["1000"]`;`netops-ingest` 讀寫掛載與暫存 volume;兩個服務加 `ch_cold_password`;`NETOPS_ARCHIVE_ENABLED`(預設 1)。⑧ CI `check:ingest-int` 的一次性 ClickHouse 掛暫存歸檔目錄、整合測試 `archive.int.test.ts`;`deploy-api-test` 檢查 `ch_cold_password` 並顯示歸檔狀態。⑨ 需求方腳本 `deploy/host2-setup-pa-archive.sh`(建目錄與標記檔)。
- 檔案:`backend/src/{ingest/{archive,config,main}.ts,infra/clickhouse/{archive,heat}.ts,infra/redis/cold-lock.ts,modules/pa-heat/{cold,routes}.ts,app.ts,config.ts}`、`backend/Dockerfile`、`backend/test/{unit/archive.test.ts,integration/archive.int.test.ts}`、`deploy/{docker-compose.yml,host2-setup-pa-archive.sh,clickhouse/migrations/004-c4-archive-manifest.sql}`、`.gitlab-ci.yml`
- 審查修正(`code-reviewer`、`security-auditor` 2026-11-12):匯出不帶 `max_threads`(netops_writer const);鎖延長失敗 90 秒或遺失就中止、改名前檢查;manifest `updated_at` 遞增;冷讀明列欄位;一輪最多 6 個檔、檔間讓出 5 秒;歸檔預約鍵 `netops:cold:archive-wanted`(資安 M1);剩餘空間 < 2 GB 不歸檔、單檔上限 `INGEST_ARCHIVE_MAX_MB`(資安 M2);來源列數只比對最近 7 天;改名後寫入失敗下一輪重做;保留天數不能少於原始表保留;關機中止不記 failed;正常時清掉舊錯誤;保留期限只刪一般檔案、不跟隨 symlink、單檔失敗不中斷,`.tmp` 以 `wx` 建立(資安 L2);錯誤訊息去掉路徑(資安 L5);setup 腳本檢查 uid 1000 與 symlink(資安 L6);0 列的日子整合測試。`netops_cold` 權限收斂(資安 L3)與讀檔時重算雜湊(L1)列為待需求方決定(手冊 §8.6)
- 驗證:`npm run typecheck`、`npm test`、`check-scenarios.mjs`;CI `check:ingest-int`(真 ClickHouse 匯出 / 讀回、冷熱明細一致)
## 2026-11-12 C5 PA 精準查詢
- 工作項目:C5(PA-LOG-CLICKHOUSE-GUIDE §9;D31、CQ6、CQ7;E4:15 分鐘、500 筆、60 秒、一次一個、管理平面 CPU > 50% 不送)
- 內容:① `pa-collector/netops_pa/pa_query.py`:查詢執行者(`PA_QUERY_ENABLED`,預設關閉)。從 Redis 取工作、確認名額、參數再驗、送出前取樣管理平面 CPU、XML API `type=log`(每 2 秒起逐次加到 5 秒輪詢,60 秒逾時送 `action=finish`)或 Session Browser(`show session all filter`)、結果寫回 Redis、釋放名額、設全域間隔。自寫最小 XML API 用戶端:API Key 放 `X-PAN-KEY` 標頭(pan-python 的 `log()` 逾時不取消 PA 上的工作)。只送唯讀請求(D22)。② `config.py` 加 `QueryConfig`(`PA_QUERY_MAX_MGMT_CPU` 上限 50,實測前不放寬);`keys.py` 加 `netops:paq:*`;`__main__.py` 啟動執行者、心跳 `queryEnabled`。③ `backend/src/infra/redis/pa-query.ts`(名額 SET NX、冷卻、建立工作失敗時歸還)、`modules/pa-query/`(送出 / 狀態 / 結果 API,429 帶 `Retry-After`)、`openapi.ts` 權限 `netops.pa-query.read`。④ `deploy/gateway-rbac.yaml` 按鈕 `netops.pa-live.query`(只加進 netops-admin);`docker-compose.yml` 傳 `PA_QUERY_ENABLED`、`PA_QUERY_MAX_MGMT_CPU`;`host2-set-pa-secrets.sh` 補 `PA_QUERY_ENABLED=0`
- 檔案:`pa-collector/netops_pa/{pa_query,config,keys,__main__}.py`、`pa-collector/tests/{test_pa_query,test_config}.py`、`backend/src/{app,openapi}.ts`、`backend/src/infra/redis/pa-query.ts`、`backend/src/modules/pa-query/`、`backend/test/{unit/pa-query.test.ts,helpers.ts}`、`deploy/{gateway-rbac.yaml,docker-compose.yml,host2-set-pa-secrets.sh}`
- 審查修正(`code-reviewer`、`security-auditor` 2026-11-12,沒有 Critical / High):執行者端:非預期錯誤也把工作標 failed(不卡在 queued / running)、參數壞掉標 invalid;全域 10 秒間隔在執行者也強制,且只在真的送過 PA 請求才設;開工時把名額續到 90 秒;CPU 擋下(rejected)時歸還使用者冷卻;IPv4-mapped IPv6 轉成 IPv4。XML API 用戶端:不跟隨 3xx 轉址(urllib 會把 X-PAN-KEY 帶到新網址)、`call()` 只接受 log(查詢 / get / finish)與 op、Session 指令以完整正規式比對、PA 錯誤原文只寫日誌(畫面只顯示分類與 code)、結果寫進 Redis 上限 2 MB(超過截斷標 truncated)。netops-api:工號格式不符回 403(原本被包成 424)。需人工:PA API Key 的 Admin Role 只開 XML API Log + Operational Requests、管理介面 Permitted IP 限 netops 主機(MR 列為需求方 / 網通確認事項)
- 驗證:pa-collector `ruff check`、`pytest`(本機 Python 3.14);backend `npm run typecheck`、`npm test`;`check-scenarios.mjs`;CI 見 MR

## 2026-11-12 V-b1 測試:儀表板並行上限測試不再卡住 CI
- 工作項目:V-b1(CI pipeline 901 job 2776 卡在 `test/unit/pa-insight.test.ts` 超過 10 分鐘,最後 Force cancel)
- 根因(本機重現):兩件事加在一起。① 「全系統同時 2 個」測試固定等 30ms 就送第 3 個請求;機器慢時第 3 個比前兩個先進到計算,也卡在測試的 gate 上,`await` 永遠不回來,`finally` 的 `close()` 不會執行。② 測試沒有逾時,而測試 app 的 JWKS server(127.0.0.1)只有 `close()` 會關;它一直 listen,`node --test` 就一直等。實測:一個請求永遠卡住時,舊 helper 有沒有加測試逾時都卡住;新 helper 加逾時 6 秒內失敗結束
- 修正:① 等兩個實際計算都進到 `insightFlows` 再送第 3 個(最多等 5 秒,計時器 `unref`),`finally` 先 `release()` 再 `close()`;這個測試逾時 20 秒。② `test/helpers.ts`:JWKS server `unref()`,`close()` 先關 JWKS(含 `closeAllConnections`)再關 app。③ `npm test` 加 `--test-timeout=60000`:任何測試卡住都會失敗,不會佔住 runner。沒有改門檻或跳過測試
- 檔案:`backend/test/unit/pa-insight.test.ts`、`backend/test/helpers.ts`、`backend/package.json`(test script)
- 驗證:`npx tsx --test test/unit/pa-insight.test.ts` 4 個同時跑 × 18 輪(72 次)都自己結束、沒有卡住;故意改壞斷言時回失敗並結束;`npm test` 全過

## 2026-11-12 V-b1 分析儀表板 API、畫面節點
- 工作項目:V-b1 第 1、2 步(VIZ-RULES-DESIGN §4.4、§4.8)
- 內容:① `GET /v1/pa/insight/traffic`(趨勢、桑基、Top 10 頻寬 IP、Top 10 App、Allow vs Deny)、`/v1/pa/insight/threat`(計分卡含前一期、時序、國家 ISO2、內網來源 RFC 1918、Top 10 威脅名稱;伺服器網段 V-c 前回 null + notes),最長 90 天,快取含今天 60 秒、其他 10 分鐘。② `infra/clickhouse/heat.ts` 加 6 個查詢(`pa_traffic_hourly_app` / `_src`、`pa_threat_logs` 的 log_type 排序鍵);`reader.ts` 加表常數 `hourlySrc`。③ `modules/pa-insight/countries.ts`:PA 國家英文全名 → ISO2(i18n-iso-countries 名稱 + PAN-OS 寫法,測試區實際值已比對)。④ `deploy/gateway-rbac.yaml`:選單 `netops.pa-heatmap.read`(sort 12)、`netops.pa-insight.read`(sort 15),includes `netops.pa.read`、`netops.pa-log.read`,加進 netops-admin、netops-viewer。⑤ 時段明細 429 另帶 `details.retryAfter`(前端讀不到回應標頭)
- 檔案:`backend/src/{app.ts,infra/clickhouse/{heat,reader}.ts,modules/pa-insight/,modules/pa-heat/service.ts}`、`backend/test/{unit/pa-insight.test.ts,unit/pa-heat.test.ts,integration/heat.int.test.ts}`、`deploy/gateway-rbac.yaml`
- 審查修正(`code-reviewer`、`security-auditor` 2026-11-12):前一期是否完整改用每天表的資料起點(原本用 5 分鐘表,短期間時 prev 常被誤判 null);Allow / Deny 用自己粒度的資料起點、allow 不為負;威脅名稱的嚴重度改取最高(`any()` 每次可能不同);儀表板實際計算全系統同時 2 個,超過 429 `NETOPS_INSIGHT_BUSY`(換日期繞過快取時保護 ClickHouse);日期來回驗證(`2026-02-31`)與 5 年下限;`gateway-rbac.yaml` 註明選單 includes `pa-log.read` 的實際範圍。未改:查詢不隨使用者斷線中止(每支查詢有 20–30 秒上限)
- 驗證:`npm run typecheck`、`npm test`(302 通過)、`check-scenarios.mjs`(119 / 119);CI `check:ingest-int` 見 MR

## 2026-11-11 C3:PA 查詢只用 ClickHouse、對帳 01:00
- 工作項目:C3(ARCHITECTURE D43,需求方 2026-11-11 晚上決定)
- 內容:① 總覽、篩選選項、有資料的日期、安全事件(威脅類)、Log 明細只查 ClickHouse;`source` 只接受 clickhouse;`NETOPS_PA_OVERVIEW_SOURCE`、`NETOPS_PA_DETAIL_SOURCE` 移除;test / prod 必須設定 `CLICKHOUSE_URL`。② 期間整個超過保留期限回 404 `NETOPS_PA_OUT_OF_RETENTION`;回應加 `coverage`、`partial`、`topsState`(摘要還沒建好時排行標不完整,筆數照回)。③ `/pa/days`、`/pa-events/types` 改列 ClickHouse 有資料的日期(新增 `trafficDays`、`threatDays`)。④ 明細移除 FTP 掃描路徑。⑤ 每日對帳 `NETOPS_RECON_HOUR` 預設 1,FTP 檔沒分析完時自己同步(30 分鐘最多一次)並每 10 分鐘再試;FTP 完整的判斷改回「有檔涵蓋到 23:50 以後或隔天有檔」(PA 前一天的檔約 07:45 才出現,隔天的檔要再等一天)。⑥ 每小時摘要:每段 2 萬列、每段最多等 180 秒(測試區 15 時一直逾時);失敗日誌記本程式組的原因文字。
- 審查修正(`code-reviewer`、`security-auditor` 2026-11-11):有資料的日期在程序內記 2 分鐘、威脅類一次查全部類型、日期以 `Asia/Taipei` 切;`/pa-events/types` 在 ClickHouse 失敗時只標 ClickHouse 類型 `unavailable`,保留 `dir`;`/pa/options` 也檢查保留期限;`partial` 以最早一小時判斷;`topsState` 不是 ok 的結果不快取;摘要日誌的 `reason` 只記本程式組的訊息;自動對帳防重入、單日失敗不中斷其他日、pending 超過 120 次停止自動重試;新增自動對帳測試。
- 檔案:`backend/src/{config.ts,app.ts,infra/clickhouse/reader.ts,infra/redis/cache.ts,modules/pa/{ch-overview,ch-summary,routes,log-routes,reconcile}.ts,modules/pa-events/routes.ts}`、`backend/test/`、`deploy/docker-compose.yml`
- 驗證:`npm run typecheck`、`npm test`

## 2026-11-11 V-a 熱力圖資料層:彙總表、熱力圖與時段明細 API
- 工作項目:V-a(第 1–4、6 步;第 5 步冷路由等 C4)(ARCHITECTURE D34、D35;VIZ-RULES-DESIGN §3、§4.2、§4.3)
- 內容:① `deploy/clickhouse/schema.sql`:`pa_heat_5m` / `_1h` / `_1d`(AggregatingMergeTree,總數 + topK Top IP)與 6 個物化檢視(TRAFFIC、威脅 × 3 粒度;威脅只算 `log_type = threat` 筆數);`apply-schema.sh` 加 `{{TTL_HEAT_*}}`(正式區 1 年 / 5 年 / 5 年,測試區 3 天)與 `YEAR` 單位。② `migrations/003`:`pa_traffic_hourly_src` 加 `bytes_sent`、`bytes_recv` 並 `MODIFY QUERY`(新安裝的 `schema.sql` 直接含)。③ `rebuild-day.sh`:重建一天的全部彙總(上線回填、補漏後);`dedupe-day.sh` 改呼叫它並比對熱力圖。④ `infra/clickhouse/heat.ts`(熱力圖、時段明細查詢;`reader.ts` 只把欄位對照與 `paramText` 等改成 export)、`infra/redis/cold-lock.ts`(冷查詢鎖,C4 接上)、`infra/redis/cache.ts` 加 `longTtl`(上限 1 小時,預設仍 60 秒)、`config.ts` 加 `paTtlDays`(`NETOPS_TTL_TRAFFIC_DAYS` / `_THREAT_DAYS`,預設依部署區)。⑤ `modules/pa-heat/`:`GET /v1/pa/heatmap`、`GET /v1/pa/slice`、`GET|DELETE /v1/pa/slices/{id}`
- 檔案:`deploy/clickhouse/{schema.sql,apply-schema.sh,dedupe-day.sh,rebuild-day.sh,migrations/003-va-hourly-src-sent-recv.sql}`、`backend/src/{app,config}.ts`、`backend/src/infra/{clickhouse/heat.ts,clickhouse/reader.ts,redis/cold-lock.ts,redis/cache.ts}`、`backend/src/modules/pa-heat/`、`backend/test/{unit/pa-heat.test.ts,integration/heat.int.test.ts,helpers.ts}`
- 審查修正(`code-reviewer`、`security-auditor` 2026-11-11):TRAFFIC 物化檢視的輸出別名遮蔽來源欄位(`sum(bytes) AS bytes` + `topKWeightedState(src, bytes)`,26.3 ILLEGAL_AGGREGATION,CI 整合測試抓到)→ 來源欄位一律用表別名 `l.`;冷查詢改成獨立佇列(全系統 1 個、不排隊、執行上限 110 秒 < 鎖 TTL 120 秒),鎖值加亂數;同條件併發請求先登記再取鎖(重用同一個工作,不回 429);同步等待改為輪詢狀態(排隊中被取消也立即結束);時段明細的 8 支查詢改依序執行、熱查詢同時 2 個(避免佔滿 ClickHouse `max_concurrent_queries` 影響寫入);時間對齊到分鐘(快取鍵);長 TTL 只給結束超過 1 小時的期間;`rebuild-day.sh` 日期改整數比較並註明執行期間不要補漏、失敗要重跑;`dedupe-day.sh` 原始表沒資料時不比熱力圖。未改(列為已知限制,寫進 MR):取消熱查詢不中止已送出的 ClickHouse 查詢(結果是共用快取);全系統 6 個工作滿時回 409(沿用 `JobRunner`);`netops_reader` 的 `max_concurrent_queries_for_user` 建議另案調整(會影響 C3)
- 另修(既有測試,不是 V-a 造成):`test/integration/ingest.int.test.ts`(C2)的測試資料寫死 2026-11-09 / 11-10,測試區 TTL 3 天,2026-11-12 起寫入後立即被 TTL 刪掉(CI `0 !== 2`);改成台灣時間的昨天,斷言不變
- 驗證:`npm run typecheck`、`npm test`(294 通過)、`check-scenarios.mjs`(116 / 116);CI `check:ingest-int`(真 ClickHouse 26.3)見 MR

## 2026-11-11 C3 第 3 批:FTP 每日對帳與補漏
- 工作項目:C3(ARCHITECTURE D33;手冊 §11.2、§11.3、§12 CQ10)
- 內容:① `modules/pa/reconcile.ts`:每小時比 FTP 摘要筆數(已分析的 FTP 檔,不另外讀 FTP)與 ClickHouse 每小時彙總,> 0.5% 為缺口;FTP 還沒涵蓋到隔天或分析中為 pending;每天 `NETOPS_RECON_HOUR`(預設 6)對帳前 3 天,結果存 `palogs/ch/recon/`(不新增 ClickHouse 表)。② `recon-routes.ts`:`GET/POST /v1/pa/reconciliations`、`POST /v1/pa/backfills`、`GET /v1/pa/backfills/{id}`(`netops.ftp.read` / `netops.ftp.write`,沿用既有權限代碼)。③ `infra/redis/backfill.ts`:補漏佇列 `netops:backfill:*`(7 天 TTL)。④ `ingest/backfill.ts`:`netops-ingest` 逐小時查已有的 seqno(`trafficSeqnos`)、從 FTP 逐列讀 CSV,只補寫缺的列(`source = 'ftp'`,先序列化成 JSON 字串省記憶體,`insertJson`);不刪除既有資料。⑤ Compose:`netops-ingest` 加 FTP 設定、`ftp_password`、只連外的 `ingest-egress` 網路。
- 檔案:`backend/src/{config.ts,app.ts,infra/clickhouse/index.ts,infra/redis/backfill.ts,infra/store/pa.ts,ingest/{backfill,config,main}.ts,modules/pa/{reconcile,recon-routes}.ts}`、`backend/test/{unit/ch-recon.test.ts,fixtures/fake-ingest.ts,helpers.ts}`、`deploy/docker-compose.yml`、`docs/Gherkin/{check-scenarios.mjs,ftp/pa-recon.feature}`
- 審查修正(`code-reviewer`、`security-auditor` 2026-11-11):沒有涵蓋的 FTP 檔、FTP 檔沒有 Sequence Number 欄位、整小時都沒有 seqno 時工作標失敗(不標完成);建立工作時找不到 FTP 檔回 409;`netops:backfill:running` 記執行中工作,`netops-ingest` 重啟時標失敗;停止時讀檔中斷;進度更新失敗不影響寫入;佇列讀取失敗限頻記錄;小時以時間值判斷;ClickHouse 開始的那一小時不對帳;FTP 完整改成隔天也有已分析的檔;`netops-ingest` 執行前再驗工作內容(Redis 沒有 ACL:小時、日期、31 天內、檔案在 `FTP_LOG_DIR` 之下且符合 `FTP_PATTERN`、數量上限);一個檔最多 70,000 列待補;seqno 用和即時寫入相同的檢查。未處理(寫在 MR):`ingest-egress` 只放行 FTP 主機要在主機防火牆設定;工作內容 HMAC 簽章;`readLog` 單行長度上限(核心逐字沿用舊版)。
- 驗證:`npm run typecheck`、`npm test`(274 通過)

## 2026-11-11 C3 第 2 批:Log 明細改查 ClickHouse(可切換)
- 工作項目:C3(ARCHITECTURE D6、D29;手冊 §7.4、§12 CQ10)
- 內容:`infra/clickhouse/reader.ts` 加 `trafficWhere`(明細條件 → SQL,值一律放參數:IP 完全相同 `toIPv6OrNull`、CIDR 換成 `IPv6CIDRToRange` 的 BETWEEN、萬用字元換 LIKE 並跳脫,不用正規表示式)、`searchTraffic`(依時間由舊到新取 limit+1 筆判斷 `limit`,執行上限 50 秒,工作取消時 `cancel_http_readonly_queries_on_client_close` 讓 ClickHouse 停止查詢)、`trafficCount`。`modules/pa/log-routes.ts`:`source`(設定 `NETOPS_PA_DETAIL_SOURCE`,預設 ftp,並行對帳 2 週後改 auto);ClickHouse 明細另一個工作佇列(同時 2 個,不佔 FTP 連線),結果格式、分頁、匯出、取消與 FTP 相同,`result.source` 標實際來源;期間最長 30 天。
- 檔案:`backend/src/{infra/clickhouse/reader.ts,modules/pa/log-routes.ts,app.ts}`、`backend/test/{unit/ch-detail.test.ts,unit/logs.test.ts,integration/reader.int.test.ts,fixtures/fake-ch.ts}`
- 審查修正(`code-reviewer`、`security-auditor` 2026-11-11):auto 時 ClickHouse 沒有資料改走 FTP(不回 404);明細查詢的用戶端等待改為伺服器上限 + 10 秒(逾時由 ClickHouse 回 159,訊息提示縮小範圍);ClickHouse 明細每人同時 1 個、全部保留 30 份結果;只用 `q` 沒有其他條件時 ClickHouse 期間最長 1 天;IPv6 改用 `node:net` 驗證,不合法的不送進 `toIPv6`。未處理(寫在 MR):`netops_reader` 加 `max_rows_to_read`(要改 users.d)、取消時 `KILL QUERY`(唯讀帳號不能)。
- 驗證:`npm run typecheck`、`npm test`(263 通過);主機 2 測試區 ClickHouse 唯讀執行 7 種條件的明細 SQL(完全相同、CIDR、萬用字元、Port + block、文字條件、不合法 IP、IPv6 CIDR),一天範圍(約 177 萬筆)每次伺服器端不到 1 秒

## 2026-11-11 C3 第 1 批:總覽、安全事件、篩選選項改查 ClickHouse
- 工作項目:C3(ARCHITECTURE D29、D32、D42;手冊 §7.4、§10.2、§12 CQ10、CQ11)
- 內容:① `infra/clickhouse/reader.ts`:`netops-api` 用唯讀帳號 `netops_reader`,表名只用常數、條件一律 `param_*`、`max_execution_time` ≤ 50;原始 log 依每分鐘筆數切段(每段 ≤ 80,000 筆,不超過帳號的 `max_result_rows` 100,000),逐行串流,HTTP 200 後中途的錯誤也會丟出。② `modules/pa/ch-summary.ts`:彙總表只涵蓋 App、區域、來源 IP,掃原始表算 27 種排行一天約 9 秒(主機 2 實測),改由背景每 5 分鐘把已結束的小時讀出、用和 FTP 相同的核心算每小時摘要,存 `palogs/ch/`;筆數變了重建、超過 `NETOPS_CH_SUMMARY_DAYS` 清除(ARCHITECTURE D42,不新增 ClickHouse 表)。③ `modules/pa/ch-overview.ts`:`source`(ftp / clickhouse / auto,設定 `NETOPS_PA_OVERVIEW_SOURCE` 預設 auto);筆數、每小時統計、動作查每小時彙總,排行查每小時摘要(只到 `topsUntil`);auto 時 ClickHouse 失敗改用 FTP,指定 clickhouse 回 503 `NETOPS_CLICKHOUSE_UNAVAILABLE`。④ `infra/redis/cache.ts`:`netops:cache:*` 60 秒(CQ11)。⑤ Compose:netops-api 加 `netops-ch` 網路、`ch_reader_password`、`CLICKHOUSE_*`、`NETOPS_PA_*_SOURCE`、`NETOPS_CH_SUMMARY_*`;CI 部署檢查 `ch_reader_password`、整合測試加 `INT_CLICKHOUSE_READER_PASSWORD_FILE`。
- 檔案:`backend/src/{config.ts,app.ts,shared/time.ts,infra/clickhouse/{index,reader}.ts,infra/redis/cache.ts,infra/store/pa.ts,modules/pa/{ch-summary,ch-overview,routes}.ts,modules/pa-events/routes.ts}`、`backend/test/{unit/ch-overview.test.ts,integration/reader.int.test.ts,fixtures/fake-ch.ts,helpers.ts}`、`deploy/docker-compose.yml`、`.gitlab-ci.yml`
- 審查修正(`code-reviewer`、`security-auditor` 2026-11-11):摘要還沒建好或太久沒成功(ClickHouse 停止)時不回空結果,auto 改用 FTP、指定 clickhouse 回 503;單一小時建失敗不中斷整輪(30 分鐘後重試),單一分鐘超過 80,000 筆改看每秒切段;讀到的筆數比分段時少就丟錯(截斷不當成完整);沒有回應內容丟錯;每小時最多算一次 missing;摘要讀檔每 24 份讓出事件迴圈、串流每塊讓出;快取鍵不含 top(一律算前 100 名再截)且同鍵同時只算一次;停機時小查詢也帶中止訊號;日誌與狀態只留 ClickHouse 錯誤代碼,不留原文;類型整個查不到資料時不清光摘要。未處理(寫在 MR):Redis 快取可被同網路的 netops-pa 改寫(Redis ACL 需求方 2026-11-11 決定不做)、`netops_reader` 授權縮到三張表(要改帳號腳本並由需求方重跑)。
- 驗證:`npm run typecheck`、`npm test`;主機 2 測試區 ClickHouse 以 `clickhouse-client` 唯讀執行產生的 SQL;一小時真實資料(399,461 筆)的摘要筆數與每小時彙總相同;整合測試見 CI `check:ingest-int`

## 2026-11-11 C2:netops-ingest 審查修正
- 工作項目:C2(`code-reviewer`、`security-auditor` 2026-11-10 審查;需求方 2026-11-11 同意繼續)
- 內容:① 結構性錯誤(欄位或表不存在、JSONEachRow「Unknown field」的 117、帳密權限)改當暫時性:不拆批、不 ACK、退避重試;資料錯誤拆批時前 3 個單列都被拒、沒有任何子批成功就熔斷成結構性錯誤(不會把整批拆光丟掉,也不會打出上萬次請求);心跳 `state` 新增 `clickhouse-schema-error`。② 無法分類的 HTTP 400 整批連續失敗 5 次後才拆批(資安 M2)。③ 單筆超過 64 KB 計 malformed、一輪讀取超過 16 MB 提早寫入、`INGEST_BATCH_MAX` 上限 5000、`NODE_OPTIONS=--max-old-space-size=160`(資安 M1)。④ 缺口判斷扣掉已回報的基準(`netops:ingest:gapbase`;Redis 不會把被修剪跳過的筆數補進 `entries-read`,發生過缺口後差值一直存在、之後誤報;`max-deleted-entry-id` 只記 XDEL、XTRIM 不更新,CI 實測不能用),缺口分 `pending-trimmed` / `undelivered-trimmed`;正在寫入的那批被修剪不算缺口;心跳上的缺口在恢復後清掉。⑤ 主迴圈退避在有進度後歸零。⑥ 子批 token 帶筆數。⑦ 錯誤訊息去掉控制字元(含 C1)再寫心跳;`verify-ingest.sh` 輸出前過濾控制字元(資安 L2)。⑧ fetch `redirect: 'error'`(資安 L4)。⑨ `dedupe-day.sh`:日期與容器名稱以 `case` 檢查整個字串(資安 L1);彙總和原始表筆數不同就重建(中途失敗重跑也會補)。⑩ ClickHouse 26.x 的 HTTP 寫入預設走 async insert,去重 token 不生效(CI 整合測試:同一 token 重送寫了兩次),寫入改帶 `async_insert=0`;26.3 來源表略過重送的區塊時仍會推給物化檢視(彙總重複),寫入另帶 `deduplicate_blocks_in_dependent_materialized_views=1`,`migrations/002-c2-hourly-dedup.sql` 給兩張彙總表開去重視窗,`dedupe-day.sh` 重建彙總改帶 `insert_deduplicate = 0`。⑪ CI:`check:ingest-int` 的 npm Token 只給 `npm ci`、一次性容器放專用網路、暫存檔移到 checkout 外、輸出另存主機 2 `/tmp/netops-int-<job>.log`(保留 3 天,AI 沒有 Job 讀取權限時以 ssh 唯讀查看);`deploy-api-test` 的心跳檢查要求 `startedAt` 晚於這次部署(同一 commit 重跑不會放行舊心跳),`redis-cli` 失敗時重試(資安 L5、審查 #7、#8)。Redis ACL(資安 M3)與 `netops_writer` 縮成只有 INSERT(L3)待需求方決定。
- 檔案:`backend/src/{infra/clickhouse/index.ts,infra/redis/ingest.ts,ingest/*.ts}`、`backend/test/{unit/ingest.test.ts,integration/ingest.int.test.ts,fixtures/fake-ingest.ts}`、`deploy/{docker-compose.yml,clickhouse/dedupe-day.sh,clickhouse/verify-ingest.sh}`、`.gitlab-ci.yml`
- 驗證:`npm run typecheck`、`npm test`(234 通過,其中 ingest 40);整合測試見 CI `check:ingest-int`

## 2026-11-10 C2:寫入管線 netops-ingest
- 工作項目:C2(ARCHITECTURE D28;手冊 §6、§10;C1 報告 §9 的建議)
- 內容:新服務 `netops-ingest`(netops-api 同映像,進入點 `dist/src/ingest/main.js`):consumer group `ch-writer` 讀 traffic、threat、url、data、wildfire 五個 Stream,每 5 秒(`INGEST_BATCH_SECONDS` 3–5)或任一類型滿 5,000 筆批次寫 ClickHouse(`netops_writer`),成功才 `XACK`;重啟先把待處理清單單獨成批補寫,去重 token(類型 + 第一、最後 ID + 筆數)與當機前相同,ClickHouse 略過已寫過的批次(物化檢視也不重算);ClickHouse 暫時性錯誤不 ACK、退避 1–60 秒重試,資料錯誤對半拆批只丟壞列;壞 JSON、已修剪的待處理條目計數後 ACK;不過濾雜訊(CQ8)。缺口偵測(啟動與每 10 秒):待處理已被修剪、或還沒讀就被修剪(`entries-added − entries-read − length` > 0)時寫 `netops:ingest:gaps`。心跳 `netops:ingest:heartbeat`。`infra/clickhouse/`(HTTP 介面 + fetch,不加套件)、`infra/redis/ingest.ts`。DDL:`migrations/001-c2-threat-columns.sql`(`pa_threat_logs` 加 `session_id`、`sport`、`nat_dport`),`apply-schema.sh` 每次依序執行 migrations(可重複執行)。Compose:`netops-ingest`(256m、唯讀根目錄、`cap_drop: ALL`、healthcheck 看 `/tmp/netops-ingest.alive`、secret `ch_writer_password`);ClickHouse 改放獨立 internal 網路 `netops-ch`(C1 資安審查 L3)。CI:`check:ingest-int`(一次性 Redis + ClickHouse 整合測試、`dedupe-day.sh` 測試)、`deploy-api-test` 起 `netops-ingest` 並確認心跳是這一版且 `ok`。驗收工具 `deploy/clickhouse/verify-ingest.sh`(只讀)、重複修正 `deploy/clickhouse/dedupe-day.sh`。
- 檔案:`backend/src/ingest/**`、`backend/src/infra/{clickhouse/index.ts,redis/ingest.ts}`、`backend/test/{unit/ingest.test.ts,integration/ingest.int.test.ts,fixtures/fake-ingest.ts}`、`backend/package.json`(`test:int`)、`deploy/docker-compose.yml`、`deploy/clickhouse/{apply-schema.sh,schema.sql,migrations/,verify-ingest.sh,dedupe-day.sh}`、`.gitlab-ci.yml`、`docs/{IMPL-PLAN,PA-LIVE-PLAN,PA-LOG-CLICKHOUSE-GUIDE,PROJECT-MAP,HANDOFF}.md`
- 驗證:見 MR(typecheck、單元測試、CI 整合測試)

## 2026-11-10 C2:收集器保留 seqno、sessionId
- 工作項目:C2(CQ9 核准;E3 網通已在 PA-560 的 Syslog 與 HTTP Payload 加 `"seqno":"$seqno","sessionId":"$sessionid"`)
- 內容:`records.py` 的 `TRAFFIC_FIELDS`、`THREAT_FIELDS`(threat、url、data、wildfire 共用)加 `seqno`、`sessionId`(AGENT §7.2「不新增欄位」的例外,註解寫明)。`seqno` 是 64 位元(實測 19 位數)超過 JavaScript 安全整數,存成去掉前導 0 的數字字串(≤ 2^64-1,不合法就不寫這個 key);`sessionId` 加進 `NUMERIC`。decryption、globalprotect、userid 不收。**改了 `pa-collector/`,合併後 CI 會重建 `netops-pa`,TRAFFIC Syslog 會斷線,要請網通對 `netops-syslog` 再 Commit**。
- 檔案:`pa-collector/netops_pa/records.py`、`pa-collector/tests/test_store.py`、`docs/archive/PA-LIVE-PLAN.md`
- 驗證:`ruff check`、`pytest`(84 通過)

## 2026-11-10 CI:netops-pa 沒有變更時部署不重建
- 工作項目:R1(需求方 2026-11-10 同意;pipeline 783 只改文件也在 13:45 重建 `netops-pa`,PA-560 Syslog TRAFFIC 斷線且不會自動重連)
- 內容:`deploy-api-test` 原本每次 `build` + `up --force-recreate netops-pa`,映像標籤是 commit 短 SHA,每次都重建。新增 `deploy/ci-netops-pa.sh` 判斷:正在執行的 `netops-pa` healthy、映像標籤的 commit 到 HEAD 之間 `pa-collector/` 沒變、用原標籤算的 `docker compose config --hash netops-pa` 等於容器的 `com.docker.compose.config-hash`(Compose 的 `netops-pa` 段與 `netops.env` 沒變),容器用的映像就是標籤現在指的映像,而且沒設 `NETOPS_PA_RECREATE=1` 時就 keep;判斷出錯一律重建;`netops-redis` 被重建時 `netops-pa` 也重建:不 build、不 up,沿用原容器;否則照舊先建置、再 `--force-recreate`,日誌印 `WARN netops-pa 已重建,TRAFFIC Syslog 可能需要網通重新 Commit netops-syslog`。`deploy-api-test` 改完整 clone(`GIT_DEPTH: "0"`),淺層 clone 找不到原 commit 時一律重建。其他服務與冒煙測試不變。HANDOFF、PA-FORWARDING-SPEC F.3、`host2-set-pa-secrets.sh` 的提示補「只有 netops-pa 重建時才需要重新 Commit」與 `NETOPS_PA_RECREATE=1`。
- 檔案:`deploy/ci-netops-pa.sh`、`.gitlab-ci.yml`、`deploy/host2-set-pa-secrets.sh`、`docs/{HANDOFF,PA-FORWARDING-SPEC}.md`
- 驗證:主機 2 dry run(只跑 ps / inspect / config / git,沒有 build、up):`config --hash` 與執行中容器的標籤一致;只改文件 → keep、只改 backend → keep、改 pa-collector → rebuild、`PA_POLL_SECONDS` 改 → rebuild、compose 的 netops-pa 段改 → rebuild、`NETOPS_PA_RECREATE=1` → rebuild、淺層 clone → rebuild;測試區 `netops-pa` 沒有被重啟(StartedAt 不變)

## 2026-11-10 C1:測試區新增 netops-clickhouse 與 POC 實測工具
- 工作項目:C1(需求方 2026-11-10 同意 E6)
- 內容:Compose 新增 `netops-clickhouse`(`clickhouse/clickhouse-server:26.3.62.3`;`mem_limit` / `memswap_limit` 1536m、`cpus` 2、uid 101、`cap_drop: ALL`、唯讀根目錄、只在 `netops-internal`、不開 port、healthcheck `/ping`;帳號檔以 `create_host_path: false` 掛載,不存在就啟動失敗)。`deploy/clickhouse/`:`config.d/low-memory.xml`(伺服器記憶體 = 容器 × 0.75、快取調小、背景池 4 與對應的 `merge_tree` 門檻、只留 `query_log` / `part_log` 3 天、log 只輸出 stdout)、`users.d/default.xml`(default 只限 127.0.0.1 / ::1)、`users.d/profiles.xml`(default / writer / reader / cold 設定檔,reader、cold 以 constraints 固定上限)、`schema.sql`(手冊 §7 DDL,`dst` 加 bloom_filter)、`apply-schema.sh`(依部署區代入 TTL,已存在的表 `MODIFY TTL`)。`deploy/host2-set-clickhouse-secrets.sh`:三個帳號的隨機密碼與帳號檔(只含 SHA-256 雜湊),使用者執行。CI `deploy-api-test`:檢查帳號檔、`up -d --wait netops-clickhouse`、`apply-schema.sh test`、確認伺服器記憶體上限。POC 工具 `deploy/clickhouse/poc/`(FTP 唯讀串流匯入一天、容量與查詢實測)。
- 檔案:`deploy/docker-compose.yml`、`deploy/clickhouse/**`、`deploy/host2-set-clickhouse-secrets.sh`、`.gitlab-ci.yml`
- 驗證:主機 2 臨時 POC 容器實測(報告 `docs/archive/test-reports/2026-11-10-clickhouse-c1.md`);以臨時 project `GW_ENV=c1dry` 照 CI 指令跑 `up --wait`、`apply-schema.sh`、記憶體檢查、reader 登入,缺帳號檔時 `up` 失敗;`apply-schema.sh prod` / `test` 來回切 TTL。完成後刪除 POC 容器、volume 與一次性密碼

## 2026-11-10 R1:提高 TRAFFIC 即時 log 串流上限
- 工作項目:R1(需求方 2026-11-10 驗收後決定「可以提高上限」;實測 5 分鐘 SSE:Redis 42,005 筆、頁面收 31,960 筆,`dropped` 9,300、`skipped` 2 次)
- 內容:`live-routes.ts`:檢查間隔 2 秒 → 1 秒;`READ_PER_TICK` 500 → 1500;`SEND_PER_TICK` 200 → 1500(與讀取上限相同,正常不再捨棄);新增 `SEND_CHUNK` 200(大批分成多個 `logs` 事件,只有最後一個帶游標,斷線重連不漏、由瀏覽器依 id 去重);`MAX_PENDING_BYTES` 256 KB → 2 MB(單 tick 最壞約 1.5 MB,舊值會在尖峰誤殺連線)。每人 3 條、全系統 20 條、最長 5 分鐘、心跳 15 秒不變。新增單元測試(1200 筆批次全收、無重複、分段只有最後一段帶 id、Last-Event-ID 重連不重複;超過讀取上限標 `skipped`)。Gherkin 來源行號、`docs/API.md` §3.2、`PA-LIVE-PLAN.md` §8 同步。
- 檔案:`backend/src/modules/pa-live/live-routes.ts`、`backend/test/unit/pa-live-r1.test.ts`、`docs/Gherkin/pa-live/realtime.feature`、`docs/{API,PA-LIVE-PLAN}.md`
- 驗證:`npm run typecheck`、`npm test`(194 通過)、`npm run build`;`check-scenarios.mjs` 90 / 90

## 2026-11-10 R1:威脅類 log 帶出來源 Port
- 工作項目:R1(需求方 2026-11-10 驗收後決定補;驗收報告 `docs/archive/test-reports/2026-11-10-pa-live-uat.md` §3.6、§7-3)
- 內容:PA Monitor 威脅詳細檢視有 Source Port、NAT Port,NetOps 沒有:規格 B.3 的 payload 漏了 `sport`、`natDport`,收集器 `THREAT_FIELDS` 也沒有,PA 就算送了也會被丟掉。`THREAT_FIELDS`(threat、url、data、wildfire 共用)加入 `sport`、`natDport`(`NUMERIC` 已含,非數字變 0)。`netops-api` 的 `toLogItem` 直接帶出所有欄位,不需修改;`matchLog` 的 Port 篩選本來就比對 `dport` 與 `sport`,補單元測試。規格 B.3、PA-LIVE-PLAN、API.md 同步。**需求方要在 PA 的 HTTP Payload Format 手動加 `"sport":"$sport","natDport":"$natdport"`(只加變數)並 Commit,部署後才有值**。不改 TRAFFIC 欄位與 `SEND_PER_TICK`。
- 檔案:`pa-collector/netops_pa/records.py`、`pa-collector/tests/test_store.py`、`backend/test/unit/pa-live-r1.test.ts`、`docs/{PA-FORWARDING-SPEC,PA-LIVE-PLAN,API}.md`
- 驗證:`ruff check`、`pytest`(82 通過);backend `typecheck`、`npm test`(192 通過)、`build`

## 2026-11-10 R1:即時監控串流每人上限 2 → 3
- 工作項目:R1(需求方 2026-11-10 決定「提高到每人 3 條」;驗收報告 `docs/archive/test-reports/2026-11-10-pa-live-uat.md` §3.1 項目 4、§4.4-2)
- 內容:`GET /v1/pa-live/stream` 每人(工號)同時串流上限由 2 改為 3(`LIVE_MAX_PER_USER`),同一人多個分頁或多台裝置不再互相擠掉;全系統上限 20 不變。串流驗證(`stream-test`,§3.1)每人 2 條、AI 串流每人 2 個 / 全系統 6 個都不變。OpenAPI 說明與 `x-gherkin`、`docs/API.md` §3.2 與錯誤代碼表、Gherkin 同步;`x-gherkin` 來源行號依新位置更新。
- 檔案:`backend/src/modules/pa-live/live-routes.ts`、`backend/test/unit/pa-live-r1.test.ts`、`docs/API.md`、`docs/Gherkin/pa-live/realtime.feature`
- 驗證:`npm run typecheck`、`npm test`(192 通過;測試改用預設值,3 條成功、第 4 條 429)、`npm run build`;`check-scenarios.mjs` 90 / 90

## 2026-11-09 R1:測試區收集器開關、CI 冒煙測試不再產生 401
- 工作項目:R1(需求方 2026-11-09 決定「在測試區我想要有按鈕可以停用或開啟」;驗收報告 `docs/archive/test-reports/2026-11-09-a1-r1-uat.md` §4.5;ARCHITECTURE D26)
- 內容:① `infra/redis` 新增 `collectorControl()`、`setCollectorControl()`(鍵 `netops:pa:control`,PA-LIVE-PLAN §4;`netops-api` 對 Redis 唯一的寫入)。② `PUT /v1/pa-live/collector-control`(`netops.pa-realtime.write`、`x-audit-level: body`;內容 `pollPaused` / `receivePaused` 至少一個;記錄「姓名(工號)」與時間,日誌記工號與要求);正式區(`GW_ENV=prod`)回 403 `NETOPS_PA_CONTROL_DISABLED`、`snapshot` 不讀控制鍵。③ `snapshot` 回 `control`;收集器狀態加 `poll.paused`、`receive.paused`、`counters.paused` 與 `state: paused`(有開的部分都暫停),暫停中的舊輪詢錯誤不算 `degraded`。④ `netops-pa`:`control.py` 每次輪詢前讀(暫停時不查 PA-560、清掉介面計數與舊錯誤)、每 5 秒(心跳)讀一次接收狀態(暫停時丟棄並計數 `paused`,HTTP 仍回 200);讀取失敗沿用上一次;正式區不讀;心跳加 `pollPaused`、`receivePaused`。⑤ `gateway-rbac.yaml` 新增按鈕 `netops.pa-live.manage`(→ `netops.pa-realtime.write`),只放進 `netops-admin`。⑥ CI `deploy-api-test` 的冒煙測試原本不帶 Token 打 `/v1/ping` 確認 401,每次部署都在 giga-observe 留一筆 401(驗收 §4.5 的來源);改打 `/healthz`(監控忽略),401 由單元測試涵蓋。
- 檔案:`backend/src/{infra/redis/index.ts,modules/pa-live/{live-routes,service}.ts,openapi.ts,app.ts}`、`backend/test/{unit/pa-live-r1.test.ts,fixtures/fake-redis.ts,helpers.ts}`、`pa-collector/netops_pa/{control,keys,store,status,pipeline,poller,__main__}.py`、`pa-collector/tests/test_control.py`、`deploy/gateway-rbac.yaml`、`.gitlab-ci.yml`
- 驗證:見 MR 描述(backend typecheck / test / build、pytest、check-scenarios)

## 2026-11-09 A1-api:名額測試在 CI 不穩
- 工作項目:A1(`feature/a1-ai-api`)
- 內容:!35 的 pipeline 723(38c1937)`check:backend` 失敗,同一份後端程式在 !36 的 pipeline 724 通過(兩條 pipeline 同時在主機 2 跑)。三支名額測試(每人上限、全系統上限、分析的每人 2 個)固定等 100 毫秒就送第三個請求,假設前兩個已經佔住名額;主機忙時 Token 驗證較慢,前兩個還沒佔到名額,第三個就回 200 而不是 429。改成等前兩個請求真的到了假模型(名額已佔用)才送第三個:生命週期測試的假模型改成閘門(確認 429 後才放行),分析的測試改看假 AI 主機收到的請求數、模型延遲拉長到 2 秒。程式不變。
- 檔案:`backend/test/unit/ai.test.ts`
- 驗證:`npm test`(163 項通過;`ai.test.ts` 連跑 3 次、兩份完整測試同時跑都通過)

## 2026-11-09 A1-api:移除翻譯與整理筆記 API(決定不搬)
- 工作項目:A1(`feature/a1-ai-api`;需求方 2026-11-09 依 `docs/archive/AI-FEATURE-INVENTORY.md` 決定翻譯(#5)與整理筆記(#6)不搬,ARCHITECTURE D25)
- 內容:拿掉 `POST /v1/ai/notes`(整理筆記,原本直接寫知識庫)與 `POST /v1/ai/translations`(翻譯)兩支路由與服務(`note`、`translate`、`checkTranslate`、記錄人檢查、分段上限常數);先合併 `fix/a1-core-trim`(核心拿掉 `translate.js`、`NOTE_PROMPT`、`parseJsonReply`)。權限不變:`netops.ai.use` 仍給分析與問答;`netops.kb.write` 仍給知識庫編輯、立即同步與外部 IP 學習;`gateway-rbac.yaml` 沒有只為這兩支 API 存在的節點,不需修改。測試:名額、全系統上限、用戶端斷線改用 AD 問答測(不需要 PA 資料),斷線測試改成確認同一人可以再問並完成(原本只驗 400,沒有真的證明名額歸還);新增「沒有這兩支 API(404)」。
- 合併衝突:`feature/a1-ai-api` 合併 `fix/a1-core-trim` 時,本檔(修正紀錄)檔頭兩邊都新增紀錄而衝突;依工作區 AGENT §9.4 三筆都保留、依日期排序,由主討論串核准(2026-11-09)。程式檔沒有衝突。
- 檔案:`backend/src/modules/ai/{service,routes,sse}.ts`、`backend/src/{app,openapi}.ts`、`backend/test/{unit/ai.test.ts,fixtures/fake-ai.ts}`、`docs/API.md` §2、§9、§10、`docs/Gherkin/{ai/ai.feature,README.md}`
- 驗證:`npm run typecheck`、`npm test`(163 項通過;移除前 165 項:拿掉整理筆記、翻譯、翻譯驗證 3 項與核心的翻譯比對 1 項,新增「沒有這兩支 API」與核心的 `chatOnce` 比對各 1 項)、`npm run build`、`check-scenarios.mjs`(x-gherkin 70 個場景全部對應,0 個問題)

## 2026-11-09 A1-core:移除翻譯與整理筆記的核心(決定不搬)
- 工作項目:A1(`fix/a1-core-trim`;需求方 2026-11-09 依 `docs/archive/AI-FEATURE-INVENTORY.md` 決定翻譯(#5)與整理筆記(#6)不搬,ARCHITECTURE D25)
- 內容:刪除 `modules/ai/core/translate.js`(語言清單、分段、翻譯提示);`ai/core/context.js` 拿掉整理筆記用的 `NOTE_PROMPT` 與 `parseJsonReply`;測試基準拿掉翻譯分段與 `NOTE_PROMPT` / `parseJsonReply` 的比對(其餘提示仍與舊版逐字比對),改加一項 `chatOnce` 請求內容與舊版相同(外部 IP 自動學習仍使用;審查建議)。`infra/llm` 的 `chatOnce` 保留(外部 IP 自動學習使用),只改註解。設定與 `.env.example` 的說明改為「AI 未設定回 409」(與 API 一致)。
- 檔案:`backend/src/modules/ai/core/{context.js,translate.js(刪除)}`、`backend/src/infra/llm/index.ts`、`backend/src/config.ts`、`backend/.env.example`、`backend/test/unit/ai-core.test.ts`
- 驗證:`npm run typecheck`、`npm test`(148 項通過;與移除前同為 148 項:拿掉翻譯分段的比對、新增 `chatOnce` 的比對)、`npm run build`;`code-reviewer`、`security-auditor` 審查(無必修)

## 2026-11-05 A1-api 審查修正
- 工作項目:A1(第 2 批;`code-reviewer`、`security-auditor` 審查後)
- 內容:① SSE:用戶端在處理請求前就斷線時不開始(否則掃描與模型照跑、名額佔到最長時間);串流結束時一併中斷還在進行的工作(翻譯其中一段失敗,其餘段落不再等);用戶端讀不動被中斷時寫 warn 日誌。② 翻譯最多 12 段、同時 3 段(舊版全部同時送,AI 主機與其他系統共用),空白內容與分段超過上限在串流開始前回 400。③ 問答的 FTP 掃描全系統同時只跑 1 個(排隊時送 `scan` `{ waiting: true }`;唯讀使用者不能藉 AI 問答佔滿 FTP 連線);掃描逾時或連線組合超過 20 萬列(`queryFlows` 的 `truncated`)時標資料不完整且不快取。④ `gateway-rbac.yaml`:三個 AI 按鈕一併綁定 `netops.pa.read`、`netops.ad.read`、`netops.kb.read`(`netops.ai.use` 實際可取得 PA、AD 與知識庫的彙整,授權畫面要看得到)。⑤ 稽核:整理筆記、翻譯、立即同步、外部 IP 學習加 `x-audit-level: meta`。⑥ `/ai/status` 與外部 IP 學習紀錄不帶上游原文(模型回應不是 JSON 時改分類錯誤;寫入知識庫與 RDAP 連線錯誤只留固定文字,原文寫日誌)。⑦ 排程:筆記異動的同步計時器在關閉時清除,`setInterval` 用 `clearInterval`。⑧ `history` 上限放寬到 100 則(只送最近 6 則)。⑨ `host2-set-secrets.sh` 的 Qdrant Key 輸入先設 trap 再關回顯。
- 另記與舊版不同(審查指出原本漏記):`analyze` 的 `question`、`ask` 與 `note` 的文字超過上限回 400(舊版截斷);模型連不到時舊版在串流前回 5xx,新版以 `error` 事件回傳;掃描並行數改為 `FTP_MAX_CONNECTIONS`(舊版 `parallel + 1`,另開連線);整理筆記的 `source` 截 1,000 字;`ask` 的 `meta` 時間改 ISO 8601。
- 未改(交需求方決定):`netops.ai.use` 是否拆成 PA / AD 各自的權限;整理筆記是否改成「先回草稿、管理者確認後才存」(AI 回答可能夾帶外部可控的文字,例如 URL、RDAP、PTR,記錄後會影響之後所有人的分析);AI 主機以 http 傳 API Key(內網,同舊版)。
- 檔案:`backend/src/modules/ai/{sse,service,routes,index}.ts`、`backend/src/modules/kb/ai-routes.ts`、`backend/src/infra/llm/index.ts`、`backend/test/unit/ai.test.ts`、`deploy/{gateway-rbac.yaml,host2-set-secrets.sh}`、`docs/API.md` §8、§10
- 驗證:`npm run typecheck`、`npm test`(165 項通過,新增 4 項:名額共用與歸還、全系統上限、用戶端中途斷線中斷模型並歸還名額、翻譯驗證)、`npm run build`、`check-scenarios.mjs`

## 2026-11-05 A1-api:AI API(SSE)、知識庫 AI 功能、權限與部署設定
- 工作項目:A1(第 2 批 `feature/a1-ai-api`,從第 1 批開出)
- 內容:`modules/ai/service.ts` 搬舊版 `routes/ai.js` 的分析、問答、整理筆記、翻譯流程(送給模型的內容不變);`modules/ai/sse.ts` 是 AI 共用的 SSE(依 S0 §3.6:`x-timeout-ms: 60000`、立即送 `open`、心跳 15 秒、`X-Accel-Buffering: no`、名額滿 429、`preClose` 結束;每人 2 個、全系統 6 個,單一回答最長 15 分鐘,使用者關頁時中斷掃描與模型);`modules/ai/routes.ts`:`GET /v1/ai/status`、`POST /v1/ai/{analyses,questions,translations,notes}`;`modules/kb/ai-routes.ts`:`GET /v1/kb/{semantic-search,vector-status,ip-learning}`、`POST /v1/kb/{vector-syncs,ip-learnings}`;`modules/ai/index.ts` 組裝(模型、向量庫、RDAP 用戶端,向量同步與外部 IP 學習的排程);知識庫服務新增 `onChange`(向量同步用)。權限 `netops.ai.use`(OpenAPI `x-permissions`;不是 `.read`,`gateway-rbac.yaml` 以按鈕 `netops.pa-ask.use`、`netops.ad-ask.use`、`netops.pa-dashboard.ai` 綁定,另加選單 `netops.pa-ask.read`、`netops.ad-ask.read`;admin 與 viewer 都有);整理筆記用 `netops.kb.write`。部署:compose 加 AI 設定(預設 `.46`、`VECTOR_SYNC=0`、`IPLEARN_HOUR=-1`)與機密 `qdrant_api_key`(`host2-set-secrets.sh` 隱藏輸入;CI 檢查)。
- 與舊版不同:翻譯、整理筆記改 SSE(舊版同步回應最長 180 秒,超過路由上限);問答期間最長 31 天;AI 未設定回 409(不回 5xx);串流開始前的錯誤回 4xx、開始後以 `error` 事件回分類訊息(不含主機位址與上游原文);`status` 不回主機位址;`meta` / `evidence` / `notes` 多 `missing`、`vectorError`(AGENT.md §5);整理筆記與外部 IP 學習寫入的標題、標籤壓成一行;外部 IP 學習狀態補回 `hour`;`GET /ai/context`(開發用)不搬。
- 檔案:`backend/src/modules/ai/{index,routes,service,sse}.ts`、`backend/src/modules/kb/{ai-routes,service}.ts`、`backend/src/{app,openapi}.ts`、`backend/test/{helpers.ts,fixtures/fake-ai.ts,unit/ai.test.ts,unit/app.test.ts}`、`deploy/{docker-compose.yml,gateway-rbac.yaml,host2-set-secrets.sh,test.env.example}`、`.gitlab-ci.yml`、`docs/API.md` §2、§7、§8、§9、§10、`docs/ARCHITECTURE.md` §5、`docs/Gherkin/{ai/ai.feature,kb/ai.feature,README.md,check-scenarios.mjs}`
- 驗證:`npm run typecheck`、`npm test`(161 項通過,新增 13 項:SSE 標頭與事件順序、只送摘要不送原始 log、問答查連線組合 / 掃 FTP / 追問沿用條件、驗證錯誤 4xx、名額 429、整理筆記寫入知識庫、翻譯、語意搜尋、向量同步關閉、模型連不到、外部 IP 學習 API)、`npm run build`、`check-scenarios.mjs`(74 個 x-gherkin 場景全部對應,0 個問題)

## 2026-11-05 A1-core 審查修正(與舊版不同)
- 工作項目:A1(第 1 批;`security-auditor`、`code-reviewer` 審查後,與搬移分開提交)
- 內容:① 向量同步(共用 collection):payload 沒有 `noteId` 的 point 不列入、不刪除;知識庫是空的,或一次要刪除超過現有 20%(至少 5 筆)時整次不同步並回錯誤(寫入前就檢查);scroll 最多 200 頁、`next_page_offset` 重複時停止。② `queryFlows` 符合的組合最多 20 萬列,超過標 `truncated`(寬網段一次可能數百萬列);舊版 `out.push(...found)` 在組合很多時會超過函式參數上限,改逐一加入。③ 外部 IP 學習:RDAP 的名稱、說明、國家壓成一行、去掉控制字元並限制長度(登記人可填入要模型照做的文字,之後會寫進知識庫);DNS 反查名稱只接受主機名稱格式;模型回的 `key` 只接受這一批的分組;內容先截 8,000 字再去掉註記;管理者改過的筆記(`noteState` 為 manual)不覆寫,已刪除的重新建立,寫入失敗記錄並略過(舊版任何錯誤都改成新建,可能重複);自動學習筆記上限 1,000 則(預留管理者額度)。④ RDAP 轉址只跟到五個登記處的 https 網址(最多 3 次);`createRdap` 的解析函式改必填。⑤ `infra/llm`:使用者中斷與逾時分開判斷;串流一行超過 1 MB 視為格式錯誤。
- 另記:`IPLEARN_DAYS` / `IPLEARN_MAX` / `IPLEARN_TTL_DAYS` 改嚴格驗證(舊版 `0` 或寫錯會退回預設,新版啟動失敗);舊版 `learnStatus` 的 `hour` 由第 2 批 API 補上。
- 未改(交需求方決定):問答送給模型的逐筆範例(最多 15 筆 log,含使用者帳號)與 AD 事件訊息前 400 字(同舊版,是否符合 AGENT.md §7.4「只送統計與彙整」);AI 主機以 http 傳 API Key(內網);專用 collection(目前與舊版共用 `NetOpsKb`)。
- 檔案:`backend/src/modules/{kb/core/vector.js,pa/core/flows.js,iplearn/core/iplearn.js}`、`backend/src/infra/{rdap,llm}/index.ts`、`backend/test/unit/ai-core.test.ts`
- 驗證:`npm run typecheck`、`npm test`(新增 5 項:向量同步安全閥、關閉同步仍可搜尋、`queryFlows` 上限、RDAP 清理與轉址、管理者改過的筆記不覆寫與 TTL 不重查)、`npm run build`

## 2026-11-05 A1-core:AI 核心搬移與測試基準(不含 API)
- 工作項目:A1(第 1 批 `feature/a1-ai-core`;API 在第 2 批 `feature/a1-ai-api`)
- 內容:舊版 AI 核心依 D4 先補測試基準再搬,研判、提示與送給模型的內容不變:`evidence.js` 逐字複製(只改 import 路徑)到 `modules/ai/core/`;`routes/ai.js` 的資料整理 `buildContext` 與全部提示搬到 `modules/ai/core/context.js`(摘要讀取改由呼叫端注入);翻譯分段與提示搬到 `ai/core/translate.js`;`kb.js` 的 `notesForAi` 搬到 `kb/core/ai-notes.js`;`flows.js` 的 `queryFlows` 搬回 `pa/core/flows.js`(讀檔改注入,store 新增 `readFlows`);`paevimport.js` 的 `eventsForIps` / `eventsContext` 加進 `pa-events/importer.ts`;`adimport.js` 的問題判斷與 `adContext` 搬到 `ad/core/ad-ai.js`(事件由 `ad/importer.ts` 傳入);`vector.js` 搬到 `kb/core/vector.js`、`iplearn.js` 搬到 `iplearn/core/iplearn.js`,都改成注入相依的工廠函式(舊版 import 時就啟動計時器、直接讀設定)。外部連線放 `infra/`:`infra/llm`(vLLM;串流改 async generator,請求內容同舊版)、`infra/vector`(Qdrant、embedding)、`infra/rdap`(RDAP、DNS 反查);主機位址只從設定讀。`config.ts` 新增 AI 設定(`LLM_URL`、`LLM_MODEL`、`LLM_API_KEY_FILE`、`LLM_TIMEOUT_MS`、`EMBED_URL`、`QDRANT_URL`、`QDRANT_COLLECTION`、`QDRANT_API_KEY_FILE`、`VECTOR_SYNC`、`IPLEARN_*`、`KB_MAX_CHARS`、`AI_MAX_STREAMS*`):網址格式錯誤、網址帶帳密、有 Qdrant 沒 embedding、正式區明文 Key 都啟動失敗;外部 IP 狀態檔沿用舊版位置 `palogs/iplearn.json`。
- 與舊版不同:`VECTOR_SYNC` 預設關閉(舊版 IIS 仍同步同一個 `NetOpsKb`,兩邊都同步會互刪對方的 point;關閉時只做語意搜尋);`IPLEARN_HOUR` 預設 -1(不自動,舊版預設 3 點);模型 / 向量庫的錯誤原文(可能含主機位址)只寫日誌,對外只有分類訊息;翻譯分段同時取模型名稱時只查一次 `/models`;舊版在 `paevimport` / `adimport` / `kb` / `flows` 讀設定與檔案的地方改經 store 與匯入器。
- 開工查證(唯讀,2026-11-05):`.46:8081`、`.45:8081` 都是 `Qwen3-Embedding-8B-Q8_0`(n_embd 4096),主機 2 容器內實算 4096 維,與舊版相同,不需重建 collection;Qdrant 需要 API Key(未查 `NetOpsKb` 維度與筆數);主機 2 容器可連 `.46` / `.45` 的 8080、8081、6333,RDAP ARIN / APNIC / RIPE 可連、LACNIC / AFRINIC 逾時,DNS 反查可用;主機 3 主機層可連 `.46` 三個 port 與 RDAP ARIN,容器內未驗。
- 檔案:`backend/src/{config.ts,infra/llm,infra/vector,infra/rdap,infra/store/pa.ts}`、`backend/src/modules/{ai/core,iplearn/core,kb/core/ai-notes.js,kb/core/vector.js,ad/core/ad-ai.js,ad/importer.ts,pa-events/importer.ts,pa/core/flows.js}`、`backend/test/{legacy.ts,unit/ai-core.test.ts,unit/config.test.ts}`、`backend/.env.example`
- 驗證:`npm run typecheck`、`npm test`(143 項通過,新增 18 項:同一批假資料以舊版 `server/` 原封不動執行(只換設定與 import),比對 `buildContext`、提示、`notesForAi`、`queryFlows`、`eventsForIps` / `eventsContext`、`adContext`、送給模型的請求與串流事件、翻譯分段、向量同步對 Qdrant 的請求、外部 IP 學習的筆記與狀態檔都一致;模型、Qdrant、RDAP 都是本機假服務)、`npm run build`

## 2026-11-05 R1 API:`netops-api` 讀 netops-redis(`infra/redis`、`modules/pa-live`)
- 工作項目:R1
- 內容:`infra/redis/index.ts`(ioredis 5.11.1,Gateway TECH-STACK 已列;鍵格式同 `pa-collector/netops_pa/keys.py`,只在這裡組鍵;不排隊、3 秒逾時;連線錯誤限頻 warn)。`modules/pa-live/service.ts`:收集器狀態(心跳超過 30 秒 = stopped、兩個開關都關 = disabled、輪詢或 Redis 錯誤 = degraded、Redis 連不上 = unavailable;停止時不回舊快照)、快照、趨勢、排行合併、最新 log 掃描與篩選;心跳的錯誤原文只回分類。`live-routes.ts`:`GET /v1/pa-live/{snapshot,series,top,logs,stream}`,權限 `netops.pa-realtime.read`;`logs`、`stream` 設 `x-audit-level: meta`;SSE 照 S0 規則(`x-timeout-ms` 60000、立即送 open、心跳 15 秒、429、`preClose`),單一連線最長 5 分鐘,`Last-Event-ID` 游標接續(超過 5 分鐘不接續)。Redis 連不上時 `snapshot` 回 200 `unavailable`、其他回 **424**(不用 5xx:BFF 斷路器把上游 5xx 計為失敗)。`config.ts` 新增 `REDIS_URL`(test / prod 必填)。依 `code-reviewer`、`security-auditor` 審查修正(SSE 各類型分開處理失敗並送 `degraded`、ReplyError 與連線錯誤分開、`before` 拒絕 `0-0`、未知維度回 400、慢用戶端中斷底層連線、日誌)。
- 檔案:`backend/src/infra/redis/index.ts`、`backend/src/modules/pa-live/{service,live-routes}.ts`、`backend/src/{app,config,openapi}.ts`、`backend/test/fixtures/fake-redis.ts`、`backend/test/unit/pa-live-r1.test.ts`、`docs/API.md` §3.2、`docs/Gherkin/pa-live/realtime.feature`
- 驗證:`npm run typecheck`、`npm test`(148 passed)、`npm run build`;`check-scenarios.mjs` 69 / 69

## 2026-11-05 R1 部署:netops-redis、netops-pa 加入 Compose 與 CI(測試區)
- 工作項目:R1、R0
- 內容:`deploy/docker-compose.yml` 新增 `netops-redis`(redis:7.4-alpine,`maxmemory` 2 GB、`noeviction`、RDB 開 / AOF 關、named volume,只在 `internal: true` 的 `netops-internal` 網路,不對主機開 port)與 `netops-pa`(唯讀根目錄、tmpfs /tmp、cap_drop ALL、日誌輪替;port 51293 / 51294 只綁 WSL `127.0.0.1`;`PA_POLL_ENABLED` / `PA_RECEIVE_ENABLED` 預設 0);`netops-api` 加 `REDIS_URL` 與 `netops-internal` 網路。CI `deploy-api-test` 檢查機密、建置(`--pull`)並啟動兩個容器、確認 `noeviction`。新增 `deploy/host2-set-pa-secrets.sh`(Token 自動產生、API Key 隱藏輸入,可先留空)。新增 `docs/PA-FORWARDING-SPEC.md`(給網通:唯讀角色與 API Key、HTTP / Syslog Server Profile、各類型 payload 欄位對應、Log Forwarding Profile;附錄 F 主機端 portproxy、防火牆、開啟步驟)。
- 檔案:`deploy/docker-compose.yml`、`.gitlab-ci.yml`、`deploy/host2-set-pa-secrets.sh`、`deploy/test.env.example`、`docs/PA-FORWARDING-SPEC.md`、`docs/archive/PA-LIVE-PLAN.md` §9
- 依 `security-auditor` 審查修正:Compose 帶入憑證設定(`/srv/giganexus/netops-pa-tls` 唯讀掛載,`PA_CA_FILE`、`PA_TLS_*`、`PA_RECEIVE_PLAINTEXT`)、Redis `cap_drop` 與 `stop_grace_period`、CI 先建置 netops-pa 並檢查 AOF / RDB / maxmemory、腳本 trap 順序、規格的 API Key 產生指令(密碼從標準輸入、驗證憑證)、Syslog 安全限制與主機 3 防火牆注意事項(附錄 F.4.1)、手動重建改用 CI 映像。
- 驗證:`docker compose -f deploy/docker-compose.yml config` 通過(本機無 Docker daemon,未實際啟動;CI 部署時驗證);`.gitlab-ci.yml` 以 YAML 解析器確認
- 2026-11-09 補充(準備接真的 PA-560):`docs/PA-FORWARDING-SPEC.md` 加入管理介面 Permitted IP Addresses(A.0)、憑證 SAN 規則(用 IP 連線時 SAN 要有該 IP)、附錄 F.4 改為先查憑證 SAN 再用 `python -m netops_pa check` 檢查後才打開輪詢、新增 G 節「請網通回覆的資訊」清單

## 2026-11-05 R1 收集器 `pa-collector/`(netops-pa)
- 工作項目:R1
- 內容:新增 Python 3.12 服務 `netops-pa`(PA-LIVE-PLAN §3.1):① SDK 輪詢(`PA_POLL_ENABLED`):pan-os-python 只執行白名單內 4 個 `show` op 指令(D22),寫快照 `netops:pa:snap:*`(60 秒 TTL)與趨勢 `series`(2 天);pan-os-python 預設不驗證 HTTPS 憑證,改為自帶 `ssl_context` 預設驗證(`PA_CA_FILE`;`PA_TLS_INSECURE` 只限 dev / test)。② HTTP 接收 :51293(`POST /v1/logs/{type}`,TRAFFIC 以外,`X-NetOps-Token` 固定時間比對)與 Syslog 接收 :51294(TCP / 選用 TLS 與用戶端憑證,只收 TRAFFIC,換行與長度分框),由 `PA_RECEIVE_ENABLED` 控制;只接受 `PA_ALLOWED_SOURCES`;單則與本文長度、同時連線數、閒置逾時、HTTP 與 Syslog 各自的速率上限、Syslog 最多用佇列 80%;畸形輸入只計數。③ 批次寫 Redis:Stream(MINID 精確修剪 + MAXLEN 上限 + EXPIRE)、每分鐘 Hash 與排行(TTL;排行每分鐘留前 200)、心跳 `netops:pa:heartbeat`(輪詢、接收、Redis 的最後成功時間與錯誤、計數)。保留時間依 D21。欄位 key 沿用舊版 `palog.js` / `paevents.js`。錯誤訊息遮罩 API Key / Token。CI 新增 `check:pa-collector`(Docker test 階段跑 ruff + pytest)。依 `code-reviewer`、`security-auditor` 審查修正(JSON 深層巢狀與超長整數、Redis 錯誤清除、Stream 過期、Hash 計數值上限、日誌限頻、工作執行緒結束時程序結束重啟、正式區接收端點預設要求 TLS)。
- 檔案:`pa-collector/`、`.gitlab-ci.yml`
- 驗證:`ruff check .` 通過;`pytest` 68 passed(假 PA XML API + 真正的 pan-os-python、fakeredis;本機 Python 3.14,CI 為 3.12)
- 2026-11-09 補充(需求方取得 PA-560 唯讀 API Key,準備接真的 PA):新增 `python -m netops_pa check`(`check.py`):容器內跑一次唯讀查詢(`show system info` 印型號、PAN-OS 版本、序號後 4 碼,加 4 個輪詢指令),不寫 Redis、不需打開 `PA_POLL_ENABLED`;失敗時提示可能原因(憑證 SAN、API Key / 角色權限、網路或 Permitted IP、版本);Key 不印出。HTTP 接收端點回錯誤前讀掉未讀的本文(不讀就關閉時,Windows 與 PA-560 可能收到 RST 而看不到錯誤碼;本機測試偶發失敗即此原因)。`pytest` 72 passed(連跑 3 次)。依 `security-auditor` 審查修正:`check` 也把 SDK 日誌壓到 WARNING、檢查 `GW_ENV` 只能是三個部署區、`show system info` 改經唯讀白名單(`CHECK_COMMANDS`)、設備字串去掉控制字元、建立連線失敗時遮罩後回結束碼 2;拒收時最多讀掉 64 KB 本文(超過直接關閉),keep-alive 每個請求重設狀態

## 2026-11-05 S0 串流驗證路由 `GET /v1/pa-live/stream-test`
- 工作項目:S0
- 內容:`modules/pa-live/routes.ts`:SSE(`PassThrough` 串流交給 Fastify,保留 hook 與監控);立即送 `retry` 與 `open`,每 15 秒 `heartbeat`(`id` 為序號,`data` 含 seq、伺服器時間、connectionId);`Last-Event-ID` 只接受正整數,接續序號;單一連線 10 分鐘;每人 2 條、全系統 20 條(超過 429 `NETOPS_STREAM_BUSY`;不用 5xx,因為 BFF 斷路器會把上游 5xx 計為失敗);用戶端在驗證 Token 期間已斷線時不建立串流;待送資料超過 64 KB 中斷;用戶端斷線、最長時間到與服務關閉(`preClose`,`onClose` 時 server 已在等候長連線)時清除計時器。OpenAPI 設 `x-timeout-ms: 60000`(BFF undici `bodyTimeout` 是閒置時間,大於心跳即可長連線)、`x-permission: netops.ping.read`(驗證用、不綁畫面,不新增權限、不改 `gateway-rbac.yaml`)。`buildApp` 的 `deps.streamTest` 只給測試縮短間隔。`scripts/sse-probe.mjs`:經 Gateway 連線,記錄事件到達時間、間隔、伺服器時間差、斷線與重連,結束時判定(不被緩衝、事件間隔含最後空窗、事件數、單一連線 65 秒、5 分鐘、重連序號接續);Cookie 由提示輸入(不回顯)或環境變數,不印出;只送到 https 的 GigaNexus 網域、不跟隨轉址;401 / 403 / 404 / 429 直接結束,連續 3 次錯誤停止重連。依 `code-reviewer`、`security-auditor` 審查修正。
- 檔案:`backend/src/modules/pa-live/routes.ts`、`backend/src/app.ts`、`backend/test/helpers.ts`、`backend/test/unit/pa-live.test.ts`、`backend/scripts/sse-probe.mjs`
- 驗證:`npm run typecheck`、`npm test`(125 項通過,新增 7 項)、`npm run build`;以本機假 Gateway 跑 `sse-probe.mjs`(心跳縮短)確認主動斷線後以 Last-Event-ID 重連;另以 BFF 使用的 undici 8.11.2 確認 `bodyTimeout` 是資料塊之間的閒置時間

## 2026-11-05 D1 驗收修正:測試區 FTP_LOG_DIR、FTP 清單不列系統資料夾、知識庫備份 healthcheck
- 工作項目:D1(驗收報告 `docs/archive/test-reports/2026-11-05-d1-uat-pending.md` §3.1、§4.1、§5.4)
- 內容:① 測試區 TRAFFIC 在 FTP `/my-data`,`FTP_LOG_DIR` 沒設定(預設 `/`)時永遠無法分析;依需求方決定寫進部署設定:`.gitlab-ci.yml` `deploy-api-test` 加 `FTP_LOG_DIR: /my-data`(Compose 以 shell 環境變數優先,蓋過主機 `netops.env`)。compose 本身不寫值(正式區共用);正式區的值寫進 IMPL-PLAN D2 待確認。② `infra/ftp` 的列目錄不回 `$RECYCLE.BIN`、`System Volume Information`(不分大小寫;`isSystemEntry`),PA 瀏覽、同步與 AD 清單共用。只過濾清單,不擋路徑。③ `netops-kb-backup` 加 healthcheck:`/backup/LAST_RESULT` 26 小時內更新過且為 OK(FAIL、NAS 未掛載不寫結果、超過一天沒備份都會 unhealthy);interval 30 秒、start_period 5 分。CI 的 `up -d --wait` 會等 healthy,備份失敗時 `deploy-api-test` 失敗。
- 檔案:`.gitlab-ci.yml`、`deploy/docker-compose.yml`、`deploy/test.env.example`、`backend/src/infra/ftp/index.ts`(`toEntries`)、`backend/src/modules/ftp/routes.ts`(x-gherkin)、`backend/test/unit/ftp.test.ts`、`docs/API.md` §5、`docs/Gherkin/ftp/*.feature`
- 驗證:`npm run typecheck`、`npm test`(118 項通過,新增 2 項)、`npm run build`;`check-scenarios.mjs` 無問題(順帶修正既有的來源行號);healthcheck 指令以本機 shell 驗證 6 種情況(alpine busybox 的 `find -mmin` 未在容器內實測,合併後看 CI)

## 2026-11-04 D1:測試區部署前端、畫面權限、監控 Key、知識庫 NAS 備份
- 工作項目:D1
- 內容:① `.gitlab-ci.yml` 新增 `deploy-web-test`(建置 `spa-netops` 並發佈到 Gateway 的 `gw_www/netops`,冒煙測試確認 `/netops/` 與深層路由回本系統的 index.html)與 `rbac-test`(以測試區 Gateway 映像套用 `deploy/gateway-rbac.yaml`),做法同 GigaItApp、giga-Portal。② `deploy/gateway-rbac.yaml`:ARCHITECTURE §5 的應用、3 個選單目錄、8 個選單、3 個按鈕(`includes` 綁 API 權限,與前端 `requires` 一致)與角色 `netops-admin`、`netops-viewer`(不指派成員,D15);路由由服務自動註冊,不另寫 `gateway-routes.yaml`(B0 決定;`apply` 會把已發佈的路由打回草稿)。③ `deploy/host2-set-secrets.sh`:`monitor_api_key` 是空檔時改以 giga-observe `createApiKey.js` 建立 ingest Key(服務 `netops-api`)。④ 知識庫 NAS 備份(Q3):compose 新增 `netops-kb-backup`(`deploy/kb-backup/`,alpine,唯讀掛資料目錄、不連網路),每天 2 點把 `knowledge/` 打包到 NAS `docker-folder/giga-netops/<區>`,核對檔數、寫 `.sha256`、保留 30 份;沒有標記檔 `.giga-netops-backup` 時不寫入;目錄與標記檔由新的 `deploy/host2-setup-kb-backup.sh` 建立(沿用附件服務的 NAS 掛載,不經手 NAS 帳密)。
- 檔案:`.gitlab-ci.yml`、`deploy/docker-compose.yml`、`deploy/gateway-rbac.yaml`、`deploy/apply-gateway-rbac.sh`、`deploy/host2-set-secrets.sh`、`deploy/host2-setup-kb-backup.sh`、`deploy/kb-backup/{Dockerfile,backup.sh}`、`deploy/test.env.example`
- 配合:Gateway `feature/netops-spa`(Nginx `/netops/`、`gw.app`)、giga-observe `feature/topology-netops`(拓樸)
- 審查後:`apply-gateway-rbac.sh` 套用前檢查範圍(頂層只能有 permissions / roles,代碼、includes、角色權限都要是 `netops.*` / `netops-*`,不得有 adGroups / companies;CLI apply 本身不限系統);監控 Key 寫入後立即 chown / chmod,取不到 Key 時不印 createApiKey 的輸出;`publish.sh` 驗證版本名稱、回滾排除 `.tmp`;`netops-kb-backup` 加 `init`、`read_only`、`cap_drop: [ALL]`、`no-new-privileges`,啟動時清掉中止留下的 `.part`,整點比較改數值(`KB_BACKUP_HOUR=0` 原本永不觸發);CI 冒煙測試不再用 `A | B && echo`(左側失敗不會讓 job 失敗,含既有的 `/v1/ping`);`deploy-web-test` 加 `needs: [deploy-api-test]`(同一個 compose project 不同時執行);`netops-kb-backup` 以 `--wait` 啟動
- 驗證:見 MR 描述

## 2026-11-03 FTP 錯誤訊息不外露主機與原始錯誤
- 工作項目:B2(F1 的 security-auditor 指出;!11 已記錄同類問題)
- 內容:`infra/ftp` 的 502 `NETOPS_FTP_UNAVAILABLE` 原本把 basic-ftp 的原始錯誤(可能含 FTP 主機 IP 與 port,例如 `connect ECONNREFUSED 10.10.130.66:21`)接在訊息後面,經 API 回應、匯入狀態 `lastSyncError`、FTP 檔案清單的 `error` 與工作的 `error.message` 傳給有 `netops.ftp.read`、`netops.pa-log.read` 的人。改成只回分類過的原因(`ftpReason`:逾時、拒絕連線、找不到主機、連線中斷、TLS、FTP 回應碼),原始錯誤放在 `cause`,由錯誤處理、匯入與工作的日誌寫出。FTP 路徑照舊(畫面上本來就看得到)。
- 已知:修正前已寫進分析狀態的錯誤訊息(測試區,以及 D14 從舊版複製的資料)維持原文,重新分析或同步後覆寫。
- 檔案:`backend/src/infra/ftp/index.ts`、`backend/src/app.ts`、`backend/src/infra/jobs/index.ts`、`backend/src/modules/{pa,pa-events,ad}/importer.ts`、`backend/test/unit/{ftp,jobs}.test.ts`、`docs/API.md` §8
- 審查後:分析狀態的 `errorText` 改白名單(已分類的 AppError、核心格式錯誤、「FTP 傳輸不完整」照實,其他回固定訊息);檔案大小上限改固定文字;外部錯誤(帶 cause)才在錯誤處理寫 error 日誌,預期內的 503 不記;自動同步失敗不重複記錄;TLS 只比對 Node 的錯誤碼。
- 驗證:`npm run typecheck`、`npm test`(116 項通過,含連到本機未開的 port,確認訊息不含主機與 port)、`npm run build`;`security-auditor`(無 High / Medium)、`code-reviewer`(無必修)審查後修正

## 2026-11-03 冪等 DELETE 在 OpenAPI 宣告 204
- 工作項目:B2(Gherkin 規格比對時發現,docs/Gherkin/README.md §7 #6)
- 內容:`DELETE /v1/pa/log-searches/:id`、`/v1/ftp/ad/listings/:id`、`/v1/kb/notes/:id` 實際回 204,但路由沒有宣告,OpenAPI 只有預設的 200;補上 `response: { 204 }`(`shared/schemas.ts` 的 `NO_CONTENT`)。行為不變。
- 檔案:`backend/src/shared/schemas.ts`、`backend/src/modules/{pa/log-routes.ts,ftp/ad-routes.ts,kb/routes.ts}`、`backend/test/unit/app.test.ts`
- 驗證:`npm run typecheck`、`npm test`、`npm run build`

## 2026-11-03 B2-logs:PA Log 明細查詢與匯出(工作模式)
- 工作項目:B2
- 內容:`scan.js` 搬到 `pa/core/scan.js`,只把 `openStream` 改成由呼叫端注入(其餘逐字相同);篩選沿用 `palog.js` 的 `buildFilter`、`buildPrefilter`。舊版 `POST /palog/search` 同步等待最長 180 秒,改成工作模式(D6):`POST /v1/pa/log-searches`(202)、`GET /v1/pa/log-searches/:id`(狀態只回摘要)、`/rows`(分頁)、`/export`(伺服器端 CSV,舊版在前端產生)、`DELETE`(取消並中斷 FTP 掃描,冪等 204)。工作只有本人可查;期間最長 31 天;與匯入共用 FTP 連線上限。審查後:IP 條件只允許 IP 字元、`*` 最多 4 個且連續合併(舊版大量 `*` 會讓正規表示式比對卡死整個服務,核心不改、在路由擋);明細查詢同時只執行 1 個、每人保留 5 筆結果,已完成的工作取消即丟棄結果;掃描結束一律中止還在排隊或佔 FTP 連線的 worker,等不到連線超過掃描秒數時回部分結果(`timeout`),匯出檔名標「_不完整」。
- 檔案:`backend/src/modules/pa/{core/scan.js,log-routes.ts}`、`backend/test/unit/logs.test.ts`、`backend/test/fixtures/fake-ftp.ts`
- 驗證:`npm run typecheck`、`npm test`(110 項通過,含同一批假 log 以舊版 `scan.js` 原封不動執行,5 組條件的結果列與新版完全一致)、`npm run build`;`code-reviewer`、`security-auditor` 審查後修正

## 2026-11-03 B2-kb:知識庫
- 工作項目:B2
- 內容:舊版 `kb.js` 的解析、序列化、欄位整理、匯整檔與關鍵字查詢搬到 `modules/kb/core/notes.js`(內容不變,不含檔案讀寫);讀寫改由 `store.kb`(位置與格式同舊版 `uploads/knowledge`,D14)。新增 API:`/v1/kb/notes`(GET 分頁、POST)、`/v1/kb/notes/:id`(GET、PUT、DELETE)、`/v1/kb/notes/:id/markdown`、`/v1/kb/compilation`。與舊版不同:編輯權限改由 BFF 依 `netops.kb.write` 檢查(不再用 `KB_ADMINS`)、記錄人為 Gateway 身分「工號 姓名」、回應不含 `admin`、刪除冪等(204)、內容超過 20,000 字回 400(舊版截斷)。審查後(資安修正,與舊版不同):標籤與寫出的每個欄位都壓成一行、標題與標籤含換行回 400(舊版標籤內含換行可偽造記錄人與建立時間);新增時代號重複會重新產生、不覆蓋;筆記上限 5,000 則;下載加 `X-Content-Type-Options: nosniff`;匯整檔重產失敗不讓已寫入的筆記回 500。語意搜尋、向量同步、外部 IP 自動學習、`notesForAi` 不搬移(D17)。
- 檔案:`backend/src/infra/store/kb.ts`、`backend/src/modules/kb/`、`backend/test/unit/kb.test.ts`
- 驗證:`npm run typecheck`、`npm test`(100 項通過,含同一批筆記以舊版 `kb.js` 原封不動執行比對解析、查詢、匯整檔、新增結果一致)、`npm run build`;`code-reviewer`、`security-auditor` 審查後修正

## 2026-11-03 B2-ad:安全事件、AD 事件與 FTP Log 檔案(AD)
- 工作項目:B2
- 內容:`adlog.js` 逐字複製;`adimport.js` 改寫成 TypeScript(讀寫只經 `store.ad`;一天的資料檔格式與簽章同舊版,複製舊資料後不會被誤判為已變更)。新增 API:`/v1/pa-events/{types,overview}`、`/v1/ad/{days,overview,events,events/export}`、`/v1/ftp/ad/{listings,listings/:id,status,syncs,imports,result-deletions}`。與舊版不同:AD 清單改工作模式(本人才能查、可取消);同步與重新匯入背景執行回 202,同步中回 409;列目錄與下載共用同一條 FTP 連線(舊版同時開兩條);明細查詢改分頁、期間最長 31 天;新增伺服器端 CSV 匯出(上限 20,000 筆,公式字元加 `'`);AD 下載單檔上限 64 MB;安全事件總覽多 `missing`。審查後:總覽與選項期間最長 92 天(PA、安全事件、AD);多人同時的 AD 清單共用同一次 FTP 列表;背景同步失敗寫日誌;沒有設定 FTP 時同步回 503;`/ad/days` 不回同步錯誤細節(細節在 `ftp.read` 的 `/ftp/ad/status`);CSV 公式字元也處理全形與前置空白。AI 用的 `adContext`、`eventsForIps` 等不搬移(D17)。
- 檔案:`backend/src/infra/store/ad.ts`、`backend/src/modules/{ad,pa-events/routes.ts,ftp/ad-routes.ts}`、`backend/src/shared/csv.ts`、`backend/test/unit/ad.test.ts`、`backend/test/fixtures/fake-ad.ts`
- 驗證:`npm run typecheck`、`npm test`(86 項通過,含同一批假匯出檔與舊版的匯入事件、總覽、明細篩選、安全事件總覽完全一致,舊版簽章的資料不會重新匯入)、`npm run build`;`code-reviewer`、`security-auditor` 審查後修正

## 2026-11-03 B2-pa:FTP、PA 匯入與流量總覽
- 工作項目:B2
- 內容:`infra/ftp` 由舊版 `lib/ftp.js` 搬移(唯讀;匯入與明細查詢共用 `FTP_MAX_CONNECTIONS` 連線上限,舊版兩者各自開連線)。`palog.js`、`paevents.js` 逐字複製(`allowJs`);`flows.js` 只搬累計與輸出格式,寫檔改由 `infra/store`。`importer.js`、`paevimport.js` 改寫成 TypeScript(流程不變,讀寫只經 `store.pa` 的具名函式;分析中途被取消時不再誤標成功)。新增 API:`/v1/pa/{days,overview,options}`、`/v1/ftp/pa/{files,status,syncs,analyses,result-deletions}`;同步改背景執行回 202。總覽多 `missing`(摘要讀不到的檔案數)。
- 與舊版不同(審查後修正):讀取失敗(例如標頭不對)時立即中斷 FTP 傳輸並釋放連線(舊版留著連線);分析 API 只接受 TRAFFIC 與各類型目錄下的 log 檔,大小與修改時間改取 FTP 實際值(舊版信任畫面傳入,`modified` 格式錯誤會讓程序結束);分析佇列上限 5,000;畫面瀏覽優先拿 FTP 連線、最多等 25 秒(503 `NETOPS_FTP_BUSY`);取消可中斷等候中的連線;寫檔失敗的訊息不帶本機路徑;只有瀏覽 TRAFFIC 目錄時才比對搬移;路徑含控制字元回 400;FTP 連線逾時 30 → 20 秒;列目錄失敗 404 → 502;關閉服務時等分析中的檔案停止再寫入狀態。
- 檔案:`backend/src/infra/{ftp,store/pa.ts}`、`backend/src/modules/{pa,pa-events,ftp}/`、`backend/src/shared/`、`backend/test/unit/pa.test.ts`、`backend/test/fixtures/`
- 驗證:`npm run typecheck`、`npm test`(70 項通過,含同一批假 log 與舊版 `server/lib` 摘要、連線組合統計、總覽完全一致)、`npm run build`;`code-reviewer`、`security-auditor` 審查後修正

## 2026-11-03 B1 後端骨架:資料存取、長時間工作與完整設定
- 工作項目:B1
- 內容:`config.ts` 新增資料目錄 `NETOPS_DATA_DIR`、FTP(密碼 `FTP_PASSWORD_FILE`,正式區只接受 `_FILE`)、同時連線上限與明細查詢上限;test / prod 缺少時啟動失敗,數字或規則寫錯也啟動失敗(舊版會靜默改用預設)。`infra/store` 建立資料存取邊界(目錄與舊版 `uploads/` 相同,D14),`/readyz` 改為檢查資料目錄可寫入。`infra/jobs` 工作只有建立者本人可查(比對工號)、每人 2 個 / 全部 6 個進行中(取消後等工作真正停止才釋放名額)、完成後保留 30 分鐘、有執行時間上限,重啟後回 `NETOPS_JOB_NOT_FOUND`。資料檔損壞時丟出錯誤(回 500 `NETOPS_DATA_CORRUPT`),不當成沒有資料。FTPS 預設驗證憑證(舊版一律不驗證,改成 `FTP_TLS_INSECURE=1` 才放寬,正式區不允許);正式區連同時設定明文機密也拒絕;匯入目錄必須在 `FTP_ROOT` 之下。映像檔設 `TZ=Asia/Taipei`(log 與知識庫時間沿用台灣時間)。`deploy/`:資料目錄掛載、FTP 變數與 `ftp_password` 機密;`host2-set-secrets.sh` 隱藏輸入 FTP 密碼並建立 `/srv/giga-netops/test`;CI 檢查 `ftp_password`。
- 檔案:`backend/src/config.ts`、`backend/src/app.ts`、`backend/src/infra/{store,jobs}/`、`backend/test/unit/{app,config,jobs}.test.ts`、`backend/Dockerfile`、`backend/.env.example`、`deploy/`、`.gitlab-ci.yml`、`docs/API.md`
- 驗證:`npm run typecheck`、`npm test`(43 項通過)、`npm run build`;`code-reviewer`、`security-auditor` 審查後修正

## 2026-11-03 建立 netops-api 骨架與測試區部署
- 工作項目:B0
- 內容:由 Gateway `samples/node-backend` 複製,`gateway.project = NetOps`、`SERVICE_CODE = netops-api`(設錯時啟動失敗)、port 51292;錯誤代碼改為 `NETOPS_*`;移除樣本的 `public` 免 Token 路徑。`@giganexus/backend-sdk` 改由 GitLab npm Registry 安裝。`deploy/docker-compose.yml` 加入 Gateway 網路、不發佈 port;`host2-set-secrets.sh` 比照 giga-Portal 建立 API Key,監控 Key 先留空檔(D1 補)。
- 檔案:`backend/src/`、`backend/test/unit/app.test.ts`、`backend/Dockerfile`、`deploy/`、`.gitlab-ci.yml`
- 驗證:`npm run typecheck`、`npm test`(11 項通過)、`npm run build`;本機啟動冒煙測試
