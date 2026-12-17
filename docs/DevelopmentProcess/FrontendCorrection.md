# 前端修改紀錄

> 新紀錄加在最上方;格式見 `AGENT.md` §11。範圍:`frontend/`。

## 2026-12-17 MR-B 審查修正:方向控制字元顯示跳脫範圍擴大(Claude)
- 工作項目:NAS「建立」檔案 log MR-B(!345);審查紀錄 `docs/archive/reviews/2026-12-17-nas-file-create.md` #6
- 內容:`escapeBidiChars` 改為跳脫全部 Bidi_Control(U+061C、U+200E、U+200F、U+202A–U+202E、U+2066–U+2069);套用到發現清單摘要、證據抽屜摘要、事件查詢共用資料夾欄。偵測端(NF-8 判 high)維持規格的 6 個字元。
- 檔案:`frontend/src/api/nas.ts`、`frontend/src/pages/nas/{Findings,Events}.vue`、`frontend/test/nas.mount.test.ts`
- 驗證:`frontend` `npm run typecheck`、`npm test`(548 / 548)、`npm run build` 通過。

## 2026-12-17 群暉 NAS「建立」檔案 log、危險 / 程式檔圖表、方向控制字元防反轉與分組設定頁（MR-B）
- 工作項目:NAS「建立」檔案 log 與危險檔案提示 MR-B（`feature/nas-file-create`，依賴 MR-A `!344`）
- 內容:
  - **B1 總覽與分析儀表板加入「建立」獨立統計（`api/nas.ts`、`pages/nas/{Overview,NasInsightFilesTab}.vue`）**：總覽頁新增獨立「檔案建立」KPI 與趨勢長條；分析儀表板頁籤 A 將刪除／改名／搬移／建立分開統計與下鑽。
  - **B2 Unicode 方向控制字元防反轉顯示（`api/nas.ts`、`pages/nas/{Findings,Events}.vue`）**：新增 `escapeBidiChars()` 並套用於 `formatNasMovePath()` 與事件 `target`，將 `U+202E`/`U+202D`/`U+2066`–`U+2069` 轉成可見 `[U+XXXX]` 標記避免檔名顯示方向遭反轉。
  - **B3「建立的危險 / 程式檔」圖表（`pages/nas/NasInsightFilesTab.vue`）**：於檔案操作頁籤新增依副檔名分組長條圖與 Top 10 帳號表，支援點擊帳號下鑽 `action=create`。
  - **B4 設定頁分組呈現與 32 條規則目錄（`pages/nas/{Settings,Findings}.vue`）**：設定頁新增 `NF-9` 開關、危險檔案／勒索信／程式套件檔分組清單編輯與白話用途說明、新增門檻中文標籤；分析儀表板頁籤 D 更新為 32 條規則狀態目錄。
- 檔案:`frontend/src/api/nas.ts`、`frontend/src/pages/nas/{Overview,NasInsightFilesTab,Findings,Events,Settings}.vue`、`frontend/test/nas.mount.test.ts`、`docs/archive/test-reports/2026-12-17-nas-file-create.md`
- 驗證:`frontend` `npm run typecheck`、`npm test`（68 檔 / 548 通過 / 0 失敗 / 0 略過）、`npm run build` 全數通過。

## 2026-12-17 群暉 NAS 第二次驗收修正 MR-A（A4 全域丟棄一致／TLS 連線錯誤另列、A1 背壓狀態與資料不完整提示）
- 工作項目:NAS 第二次驗收修正 MR-A（`fix/nas-acceptance-2`；依據 `2026-12-16-nas-insight-acceptance.md` §5 第 1、4 項）
- 內容:
  - **A4 全域丟棄計算一致（`api/nas.ts`、`pages/nas/{Overview,Findings}.vue`）**：抽出共用 `sumNasGlobalLogDropped()`，總覽頁與分析儀表板頁籤 D 的「全域丟棄」皆排除 `tlsError`，並將 TLS 握手失敗另列「`連線錯誤（TLS）`」徽章。
  - **A1 主機背壓狀態與丟棄不完整警示（`api/nas.ts`、`pages/nas/{Overview,Findings}.vue`）**：主機狀態表新增「`背壓狀態`」欄（顯示暫停中與累計背壓秒數）、警告橫幅補列背壓逾時丟棄數，並於分析儀表板頂部呈現 `insight.dataComplete === false` 的接收端丟棄提示。
- 檔案:`frontend/src/api/nas.ts`、`frontend/src/pages/nas/{Overview,Findings}.vue`、`frontend/test/nas.mount.test.ts`、`docs/archive/test-reports/2026-12-17-nas-fix-2.md`
- 驗證:`frontend` `npm run typecheck`、`npm test`（68 檔 / 547 通過 / 0 失敗 / 0 略過）、`npm run build` 全數通過。

## 2026-12-16 群暉 NAS 分析儀表板 4 頁籤、選單調整與 NS-11 P2/P3 修正
- 工作項目:NAS 分析儀表板與選單調整（`feature/nas-insight`；`docs/archive/GEMINI-PROMPT-NS-INSIGHT.md`）+ 獨立 commit 處理 NS-11 P2/P3
- 內容:
  - **選單改名、排序與脫離群組標題（`router.ts`、`pages/nas/Overview.vue`）**：依需求將 5 個 NAS 路由重排並去掉「NAS 」前綴（`總覽` → `分析儀表板` → `熱力圖` → `事件查詢` → `設定`）；確認本系統無全域搜尋 / 最近使用元件，麵包屑已帶群組名，另調整 `router.afterEach` 使 `document.title` 帶上群組名稱（如 `群暉 NAS › 分析儀表板 - 資訊網通管理系統`）避免與 PA／AD 頁籤混淆。
  - **API 型別與 4 頁籤分析儀表板（`api/{nas,ai}.ts`、`pages/nas/{Findings,NasInsightFilesTab,NasInsightRansomwareTab,NasInsightAccessTab}.vue`）**：
    - 頁籤 A（預設）「檔案操作」：刪除／改名／搬移時間趨勢、Top 10 帳號（可切全部／刪除／改名／搬移）、Top 10 部門（AD 查詢失敗顯示警告不當 0）、Top 10 共用資料夾，支援點擊下鑽事件查詢頁。
    - 頁籤 B「勒索軟體監看」：改副檔名趨勢疊加改名／搬移總數與比例、區分「其他改副檔名（預設）」與「暫存檔互換（`.tmp`）」、Top 10 目標副檔名／帳號、區間內 NF-1／NF-2 發現直開既有證據抽屜。
    - 頁籤 C「存取與登入」：`share_access` 趨勢與 Top 10 共用資料夾／帳號、Top 10 來源 IP（帶電腦名稱／部門／電腦使用者對照）、登入失敗趨勢與 Top 來源／帳號、外部網域帳號；不畫未收集之讀取／寫入圖表。
    - 頁籤 D「發現與接收品質」：100% 保留原發現頁全部功能（發現清單、30 條規則目錄、證據抽屜、AI 分析、開事件單、404 重整提示、`dataComplete`/`notes`/`stale`），並加入發現依嚴重度／規則分布、每小時接收量、主機層級累計丟棄警示（主機丟棄 > 0 即明確警告，僅呈現累計值與最後丟棄時間，不畫假趨勢線）。
    - 共通：時間範圍選擇（24h／3d／7d／自訂起訖）且目前區間隨時可見並可一鍵清除、超過保留期提示最早有資料時間、頁首 AI 摘要支援自訂區間、四種主題與 `prefers-reduced-motion`、前端畫面文字零內部代號。
  - **獨立 commit（`0deee3c`）NS-11 P2／P3 修正（`pages/nas/{Events,Overview,Settings}.vue`）**：事件查詢頁新增可見起訖時間輸入框、目前區間列與「清除區間」按鈕、監聽 `route.query` 自動重置殘留篩選並支援 `tab`/`share`/`ext` 下鑽參數；總覽頁補上主機丟棄警示並移除 `NQ26` 文案；設定頁補上 AD `4776` 並移除 `NQ5` 文案。
- 檔案:`frontend/src/{router.ts,api/{nas,ai}.ts,pages/nas/{Findings,NasInsightFilesTab,NasInsightRansomwareTab,NasInsightAccessTab,Events,Overview,Settings}.vue}`、`frontend/test/nas.mount.test.ts`、`docs/archive/test-reports/2026-12-16-nas-insight.md`
- 驗證:`frontend` `npm run typecheck`、`npm test`（68 檔 / 546 通過 / 0 失敗 / 0 略過）、`npm run build` 全數通過。

## 2026-12-16 NS-9 群暉 NAS 前端 5 頁、熱力圖、證據抽屜與設定頁
- 工作項目:NS-9(`feature/nas-ui`;`docs/NAS-SYSLOG-PLAN.md` §6.1、§6.3、§7、NQ8、NQ9、NQ26–NQ28、`docs/archive/GEMINI-PROMPT-NS9.md`、`docs/archive/GEMINI-PROMPT-NS9-ADDENDUM.md`、`docs/archive/GEMINI-PROMPT-NS9-10-RUN.md`)
- 內容:
  - **權限、路由與 API 層(`api/{perms,nas,ai,incident}.ts`、`router.ts`、`composables/useAiExplain.ts`、`components/incident/MarkDialog.vue`)**:新增群組 `netops.group.nas`(圖示 `server`)與 5 個 NAS 路由(`/nas/{overview,heatmap,events,findings,settings}`),依 `gateway-rbac.yaml` 綁定選單 / 按鈕 / API 權限(viewer 只看總覽與熱力圖計數);建立 `api/nas.ts` 對齊 NS-8 OpenAPI 與 NS-10 共用 `NasCorrelation` 型別,並實作 Addendum #1–#6 輔助函式(六種規則狀態樣式、`dataComplete === false` 分流、`stale` `HH:mm`、負數大小「未知」、Move/Rename「原路徑 → 新路徑」、同步 200 / 非同步 202 CSV 匯出);預接 `POST /api/netops/ai/explanations`(`nas-insight` / `nas-finding`,後端未提供時顯示「AI 功能尚未提供」);擴充 `MarkDialog` / `incident.ts` 支援 `source: 'nas'` 並防禦性移除路徑與原文。
  - **5 個頁面與共用元件(`pages/nas/{Overview,Heatmap,Events,Findings,Settings,NasHeatmapGrid,NasCorrelationBadges}.vue`)**:
    - 總覽頁:接收狀態(含 NB-7 靜默、ingest 落後 / 遺漏區間標「資料不完整」)、8 項 KPI(依 NQ26 不放 write / read)、ECharts 趨勢圖、Top 10 發現(不含帳號/IP/路徑)、AI 摘要預留按鈕。
    - 熱力圖頁:年 / 月 / 日 / 星期 × 小時與 7 種指標;viewer 僅看計數不開明細,admin 點格開時段明細抽屜並可跳轉事件查詢頁。
    - 事件查詢頁(admin):驗證/系統事件、檔案操作明細、5 分鐘彙總排行三種檢視、分頁篩選、純文字防 XSS、關聯標籤與 CSV 匯出(含 202 背景工作與取消)。
    - 發現頁(admin):依嚴重度排序、30 條規則完整狀態目錄(一律以 `statusLabel` 顯示,`no-source` 與 `pending-sample` 不同樣式)、`stale` 時間提示、證據抽屜(404 顯示「時間窗已變動,請重新整理清單」+ 重整鈕)、開事件單 / 併入事件單與單筆發現 AI 分析。
    - 設定頁(admin):無 `netops.nas-settings.edit` 時全頁唯讀;六類空白清單搭配 `listStatus`、兩個開關(`adCorrelationEnabled` / `fileLogSilentEnabled`,說明取自 API `ruleCatalog`)、非上班時段、門檻、維護中開關、歷史版本與 409 版本衝突處理。
  - **測試**:新增 `frontend/test/nas.mount.test.ts`(7 項完整單元與掛載測試,涵蓋 XSS 純文字、viewer/admin 權限與 `/403`、Addendum #1–#6、四種主題、`prefers-reduced-motion`、AI 未提供提示、409 版本衝突與不存 Token)與測試報告 `docs/archive/test-reports/2026-12-16-ns-9.md`。
- 檔案:`frontend/src/{api/{nas,perms,ai,incident}.ts,composables/useAiExplain.ts,components/incident/MarkDialog.vue,router.ts,pages/nas/{Overview,Heatmap,Events,Findings,Settings,NasHeatmapGrid,NasCorrelationBadges}.vue}`、`frontend/test/nas.mount.test.ts`、`docs/archive/test-reports/2026-12-16-ns-9.md`
- 驗證:`frontend` `npm run typecheck`、`npm test`(68 檔 / 543 通過 / 0 失敗 / 0 略過)、`npm run build` 通過

## 2026-12-14 KB-1 測試區驗收修正(B4–B7)
- 工作項目:KB-1 測試區驗收修正(`docs/archive/test-reports/2026-12-14-kb-1-uat.md` §4 B4–B7;分支 `fix/kb-1-uat-findings`,待 Claude 審查)
- 內容:
  - **B4(`components/endpoints/KbCatalogTab.vue`)**:MSRC 警告標題改為動態判斷(部分月份失敗顯示「部分 MSRC 月份資料抓取失敗」、無任何快取顯示「目前沒有資料」),避免無舊快取時仍誤顯示「沿用上一次資料」。
  - **B5(`api/kbCatalog.ts`、`components/endpoints/{KbCatalogTab,KbDetailDrawer}.vue`)**:新增 `hotpatch` 分類與標籤,清單列與篩選下拉顯示「Hotpatch」、不顯示 LCU 且不計入需要未裝;明細抽屜標示「Hotpatch（已排除）」與排除說明。
  - **B6(`api/kbCatalog.ts`、`composables/useKbCatalog.ts`、`components/endpoints/KbCatalogTab.vue`)**:依 202 `retryAfter`、429 `details.retryAfter` 與清單 `sources.msrc.cooldownRemainingSec` 啟動每秒倒數,冷卻期間停用「更新 MSRC 目錄」按鈕並顯示剩餘秒數(scope 卸載自動清除計時器)。
  - **B7(`composables/useKbCatalog.ts`、`components/endpoints/{KbCatalogTab,KbDetailDrawer}.vue`)**:儲存狀態遇 409 `NETOPS_KB_STATUS_VERSION_CONFLICT` 時,自動重讀該 KB 最新明細與歷程、同步表單與清單,並以警告提示與抽屜橫幅通知使用者確認後再儲存。
  - **MR !319 第 2 輪審查 S1 / S2(`components/endpoints/KbCatalogTab.vue`、`composables/useKbCatalog.ts`)**:`msrcAlertTitle` 改依 `lastError` 開頭區分全部失敗與部分失敗;`refreshCatalog` 提示調整為「約 1–3 分鐘」。
- 檔案:`frontend/src/{api/kbCatalog.ts,composables/useKbCatalog.ts,components/endpoints/{KbCatalogTab,KbDetailDrawer}.vue}`、`frontend/test/kbCatalog.mount.test.ts`
- 驗證:`frontend` `npm run typecheck`、`npm test`(536 通過 / 0 失敗)、`npm run build` 通過;詳見 `docs/archive/test-reports/2026-12-14-kb-1-uat-fix.md`

## 2026-12-14 KB-1c MR !317 Claude 審查修正與 !316 M2 非同步更新提示
- 工作項目:KB-1c MR !317(`feature/kb-1c-catalog-page`;Claude 2026-12-14 審查 note 2033 / 2036、配合 !316 M2)
- 內容:
  - **配合 !316 M2(`api/kbCatalog.ts`、`composables/useKbCatalog.ts`)**:`RefreshKbCatalogResponse` 改為 `{ accepted, startedAt, retryAfter }`;按下「更新 MSRC 目錄」改顯示 `已送出，約 1–2 分鐘後重新整理查看資料日期`,不等待抓取完成。
  - **競態與表單細節(`composables/useKbCatalog.ts`、`components/endpoints/KbDetailDrawer.vue`)**:`saveStatus` 補上 `detailSeq` 防護避免切換抽屜時被舊回應覆寫;`openDetail` 開頭遞增 `endpointsSeq` 與 `historySeq` 作廢前一支 KB 的在途請求;`canMark` 僅檢查 `UI.winUpdateKbMark`;過期的 `until` 於表單預填時留空。
  - **響應式分頁切換(`pages/smartit/WinUpdate.vue`、`components/endpoints/KbCatalogTab.vue`)**:改用 `watch(() => route.query)` 與 `watch(() => props.initialKb)` 切換分頁並開啟指定 KB 抽屜。
  - **測試(`test/kbCatalog.mount.test.ts`)**:補齊清單 / 明細 / 電腦清單 / 歷程 / `saveStatus` 的 `seq` 競態測試、過期 `until` 預填留空、`canMark` 權限與 `route.query` 響應式切換測試。
- 檔案:`frontend/src/{api/kbCatalog.ts,composables/useKbCatalog.ts,components/endpoints/{KbCatalogTab,KbDetailDrawer}.vue,pages/smartit/WinUpdate.vue}`、`frontend/test/kbCatalog.mount.test.ts`、`docs/archive/test-reports/2026-12-14-kb-1.md`
- 驗證:見 `docs/archive/test-reports/2026-12-14-kb-1.md` §6

## 2026-12-14 KB-1c Windows 更新合規「KB 目錄」分頁與明細抽屜(不含 WSUS / 派送)
- 工作項目:KB-1c(`feature/kb-1c-catalog-page`;`docs/WINUPDATE-KB-PLAN.md` §6.1、§6.2、§11 Q9;Gemini 實作、Claude 審查)
- 內容:
  - `frontend/src/api/{kbCatalog,perms,incident}.ts`:新增 KB 目錄 7 支 API 呼叫與顯示常數、權限代碼 `UI.winUpdateKbMark` / `API.kbCatalogRead` / `API.kbCatalogWrite`、事件單 `winupdate` 來源標籤與 `kb` key 型別。
  - `frontend/src/composables/useKbCatalog.ts`:清單 / 明細 / 端點分布 / 歷程各自獨立 `seq` 序號防護,支援篩選、排序、分頁、手動更新 MSRC、CSV 匯出與樂觀鎖狀態儲存。
  - `frontend/src/pages/smartit/WinUpdate.vue`、`components/endpoints/{KbCatalogTab,KbDetailDrawer}.vue`:於「Windows 更新合規」頂部新增「合規總覽 / KB 目錄」分頁(支援 `?tab=catalog&kb=...`);不含任何 WSUS 指標與欄位,明確註明「依 SmartIT 安裝紀錄推算」與「核准 / 暫緩 / 撤回目前只記錄，派送功能上線後才會作用」;提供 Windows 7 停止支援專區(Q9)、抽屜 OS 分布點數字檢視電腦清單與跳轉 SmartIT 端點頁、暫緩必填原因、觀察中可勾選自動建立事件單、不可變狀態歷程;沿用全域 CSS 變數支援明暗主題。
- 檔案:`frontend/src/{api/{kbCatalog,perms,incident}.ts,composables/useKbCatalog.ts,components/endpoints/{KbCatalogTab,KbDetailDrawer}.vue},pages/smartit/WinUpdate.vue}`、`frontend/test/kbCatalog.mount.test.ts`、`docs/{PROJECT-MAP.md,archive/test-reports/2026-12-14-kb-1.md}`
- 驗證:見 `docs/archive/test-reports/2026-12-14-kb-1.md`

## 2026-12-14 VPN 熱力圖(G5)星期列加月/日
- 內容:需求方 2026-12-14 要求。查詢期間內某星期只有一天時,軸上標「週六 12/12」;同一星期有多天(期間超過 7 天)時維持「週六」,提示框列出平均的天數與最近 4 個日期。
- 檔案:`frontend/src/components/vpn/vpnCharts.ts`、`frontend/test/vpn.test.ts`
- 驗證:見 `docs/archive/test-reports/2026-12-14-vpn-heatmap-date.md`。

## 2026-12-14 AO 測試區驗收修正(P1 V6 顯示、P3、P4、NaNa 來源標示、權限盤點 ④⑥)
- 工作項目:驗收報告 `docs/archive/test-reports/2026-12-11-ao-3-7-uat.md` P1、P3、P4 與觀察項(分支 `fix/ao-uat-findings`)
- 內容:
  - **P1(`components/vpn/VpnUsageConsistencyTab.vue`)**:`summary.authorizedGroupsChecked = 0` 時 V6 ① 顯示「沒有可檢查的授權群組(群組未對應到 PA 規則)」,卡片標「未檢查」,不顯示綠色 0。
  - **P3(`pages/ad/Objects.vue`)**:「立即同步」冷卻秒數比照 `pages/firewall/Policies.vue` 每秒倒數、到 0 恢復按鈕;監聽 `domainSummary` 物件(伺服器回相同秒數也重新倒數);卸載清計時器。
  - **P4(`composables/dates.ts`、`components/incident/MarkDialog.vue`)**:`taipeiEventRange` 把草稿的日期 `eventFrom` / `eventTo` 轉為 `T00:00:00.000+08:00` / `T23:59:59.999+08:00`;沒有範圍時送 null 由後端從證據推算(後端同樣以台灣時間解讀)。
  - **NaNa 來源標示(`components/ad-objects/PersonSourceTag.vue`,用於 `pages/ad/Objects.vue`、`AdObjectDrawer.vue`、`VpnGroupsTab.vue`、`VpnPermissionReviewTab.vue`、`VpnUsageConsistencyTab.vue`)**:`personSource` 顯示「NaNa」/「AD」小標。
  - **權限盤點 ④⑥(`components/vpn/VpnPermissionReviewTab.vue`、`api/vpn.ts`)**:④ 網域未納管的列也有「開事件單」(嚴重度 medium);⑥ 下方另列「行動裝置」小節(`mobileVpnMachines`)。
- 檔案:`frontend/src/{api/{adObjects,vpn}.ts,composables/dates.ts,components/{ad-objects/{AdObjectDrawer,PersonSourceTag}.vue,incident/MarkDialog.vue,vpn/{VpnGroupsTab,VpnPermissionReviewTab,VpnUsageConsistencyTab}.vue},pages/ad/Objects.vue}`、`frontend/test/{adObjects.mount,ao7SmartItLinkage.mount,dates}.test.ts`
- 驗證:見 `docs/archive/test-reports/2026-12-14-ao-uat-fixes.md`。

## 2026-12-11 AO-6 MR !301 Claude 審查修正(M1、M2、S2、S5)
- 工作項目:MR !301(`feature/ao-6-7-n-fixes`)Claude 2026-12-11 審查意見 M1、M2、S2、S5
- 內容:
  - **M1 / S2(`api/vpn.ts`、`components/vpn/VpnUsageConsistencyTab.vue`)**:Group Mapping 差異型別補 `error` 與 `unmappedDomains`;`groupMappingsError` 時呈現失敗提示,未對應 NetBIOS 名稱以 `v7-gm-unmapped` 警告框提示補設定 `NETOPS_AD_NETBIOS_MAP`。
  - **M2(`api/vpn.ts`、`components/vpn/VpnUsageConsistencyTab.vue`)**:配合後端將計數欄位正名為 `logCount` / `totalLogCount` / `totalTrafficLogCount` / `deniedLogCount`(畫面標示「Log 筆數」);當 `unusedAuthorizedIncomplete: true`(50,000 列截斷)時卡片顯示「不完整」並以 `v6-unused-truncated` 顯示截斷提醒,不顯示易誤導的 0 或不完整未使用清單。
  - **S5(`composables/useVpn.ts`、`pages/firewall/Vpn.vue`)**:將單一共用 `adNotSynced` 拆分為 `groupsAdNotSynced`、`reviewAdNotSynced`、`usageAdNotSynced`、`consistencyAdNotSynced` 與 `usageTabAdNotSynced`,且 `ensureGroupOptions` 不再覆寫任何頁籤旗標,消除併發載入互相覆蓋風險。
- 檔案:`frontend/src/{api/vpn.ts,composables/useVpn.ts,pages/firewall/Vpn.vue,components/vpn/VpnUsageConsistencyTab.vue}`、`frontend/test/vpnUsageConsistency.mount.test.ts`
- 驗證:`frontend/` `typecheck`、`build`、`npm test`(66 檔 / 521 測試通過 / 0 失敗 / 0 略過)。

## 2026-12-11 AO-6「使用與一致性」分頁與 AO-7 SmartIT 串接(S1–S3)畫面
- 工作項目:AO-6(V6 / V7)、AO-7(S1–S3)(`feature/ao-6-7-n-fixes`)
- 內容:
  - **AO-6(`api/vpn.ts`、`composables/useVpn.ts`、`components/vpn/VpnUsageConsistencyTab.vue`、`pages/firewall/Vpn.vue`)**:於 VPN 使用紀錄頁新增「使用與一致性」分頁（僅 `canAdObjects` 可見，`usageAuditSeq` / `consistencySeq` 獨立防並發競態、V6 ClickHouse 失敗不影響 V7 顯示），涵蓋 V6（近 7/14/30 天切換、有授權未使用、從未命中規則、遭 Deny 阻擋、群組實際使用彙總、保留期限提醒）與 V7（AD 說明與 PA 目的不符、停用規則仍有成員、有成員無規則、PA Group Mapping 與 AD 差異），每筆異常皆支援 V4 `MarkButton`。
  - **AO-7(`api/{vpn,adObjects}.ts`、`components/vpn/{VpnSessionsTab,VpnPermissionReviewTab}.vue`、`components/ad-objects/AdHealthChecksTab.vue`)**:S1 於 VPN 連線紀錄加「SmartIT 納管」（是可點跳轉 `/smartit/endpoints?q=` / 否 / —），權限盤點新增第 6 卡「⑥ 非 SmartIT 納管電腦」；S2 / S3 於 AD 物件健康檢查新增「SmartIT 未納管電腦（工作站）」「SmartIT 未納管 Server（排除 DC）」「SmartIT 端點對應離職/停用帳號」（附最後回報時間、跳轉 SmartIT 端點按鈕與 `MarkButton`）。SmartIT 無法連線時僅於 SmartIT 卡片區顯示降級提醒，其餘功能完全不受影響。
- 檔案:`frontend/src/{api/{vpn,adObjects}.ts,composables/useVpn.ts,pages/firewall/Vpn.vue,components/vpn/{VpnSessionsTab,VpnPermissionReviewTab,VpnUsageConsistencyTab}.vue,components/ad-objects/AdHealthChecksTab.vue}`、`frontend/test/{vpnUsageConsistency,ao7SmartItLinkage}.mount.test.ts`
- 驗證:`frontend/` `typecheck`、`build`、`npm test`(66 檔 / 521 測試通過 / 0 失敗 / 0 略過)。

## 2026-12-11 AO-3 / AO-4 Claude 審查修正(M2 綁定 runId、S4 獨立 seq 防護)
- 工作項目:AO-3、AO-4(`feature/ao-3-4-objects-vpn`;Claude 2026-12-11 審查意見 M2、S4)
- 內容:
  - **M2(`api/adObjects.ts`、`composables/useAdObjects.ts`、`pages/ad/Objects.vue`)**:刪除警告確認按鈕改呼叫 `POST /api/netops/ad/directory-runs/{runId}/deletion-confirmations`,帶入畫面上顯示之 `wd.lastFullRun.runId`,確認對話框明列批次 `runId` 避免期間新進更差批次被誤確認。
  - **S4(`composables/useAdObjects.ts`、`composables/useVpn.ts`)**:`openDetail`、`loadHealth`、`loadOuTree` 與 `openGroupMembers`、`loadGroups`、`loadPermissionReview`、`ensureGroupOptions` 各自配置獨立 seq 計數器,慢速舊回應不再覆蓋新結果或錯清載入狀態。
- 檔案:`frontend/src/{api/adObjects.ts,composables/{useAdObjects,useVpn}.ts,pages/ad/Objects.vue}`、`frontend/test/{adObjects,vpnAdLinkage}.mount.test.ts`
- 驗證:`frontend/` `typecheck`、`build`、`npm test`(64 檔 / 516 測試通過 / 0 失敗 / 0 略過)。

## 2026-12-11 AO-3「AD 網域 › 網域物件」頁與 AO-4 VPN 群組連動前端畫面(V1–V5)
- 工作項目:AO-3、AO-4 V1–V5(`feature/ao-3-4-objects-vpn`;`docs/AD-OBJECT-VPN-PLAN.md` §6 V1–V5、§7、§8、§10)
- 內容:
  - **權限與路由**:`frontend/src/api/perms.ts` 新增 `NETOPS.adObjectPage`、`UI.adObjectResync`、`UI.adVpnGroupWrite`、`API.adObjectRead`、`API.adObjectWrite`;`frontend/src/router.ts` 新增 `/ad/objects`(需 `netops.ad-object-page.read` 與 `netops.ad-object.read`)。
  - **AO-3 網域物件頁**:新增 `api/adObjects.ts`、`composables/useAdObjects.ts`、`pages/ad/Objects.vue`、`components/ad-objects/{AdOuTree,AdObjectDrawer,AdHealthChecksTab}.vue`,支援 424 未同步引導、KPI 卡片點選篩選、20% 刪除防護警告人工確認橫幅與彈窗、立即同步與近期紀錄彈窗、左側可收合 OU 樹、分頁清單與 CSV 匯出、單筆明細抽屜(三態鎖定、Q17 遮罩提示、隸屬/成員/異動歷史、VPN 群組設定編輯、跨頁跳轉 VPN / AD 明細 / SmartIT 端點)、以及 9 大項健康檢查分頁。
  - **AO-4 VPN 群組連動(V1–V5)**:擴充 `api/vpn.ts`、`composables/useVpn.ts`(`canAdObjects = canPersonal && can(API.adObjectRead)`)、`pages/firewall/Vpn.vue`(相容無 router 掛載測試的 query 深層連結)、`VpnSessionsTab.vue`(V1 群組篩選、AD 姓名部門與可點 VPN 群組徽章)、新增 `VpnGroupsTab.vue`(V2 群組總覽、歷史天數提示、成員抽屜與異動歷史)與 `VpnPermissionReviewTab.vue`(V3 五大盤點異常與未納管網域區分 + V4 一鍵開事件單)、`VpnTimelineTab.vue`(V5「依群組選人」與 >20 截取提示)。
  - **V4 事件單標記**:擴充 `api/incident.ts` 與 `components/incident/MarkDialog.vue` 支援 `ad-object` 來源、`group` key 類型、不自動過期連結、預設分類 `privilege` 與防禦性移除 `description`/`message`。
- 檔案:`frontend/src/{api/{perms,adObjects,vpn,incident}.ts,router.ts,composables/{useAdObjects,useVpn}.ts,pages/{ad/Objects,firewall/Vpn}.vue,components/ad-objects/{AdOuTree,AdObjectDrawer,AdHealthChecksTab}.vue,components/vpn/{VpnSessionsTab,VpnGroupsTab,VpnPermissionReviewTab,VpnTimelineTab}.vue,components/incident/MarkDialog.vue}`、`frontend/test/{adObjects,vpnAdLinkage}.mount.test.ts`
- 驗證:`frontend/` `npm run typecheck`、`npm run build`、`npm test`(64 檔 / 514 測試通過 / 0 失敗 / 0 略過)全數通過。

## 2026-12-10 VP-6 VPN 登入失敗分頁新增「AI 判斷撞密碼」面板
- 工作項目:VP-6(`feature/vpn-ai-kind`;`docs/GEMINI-PROMPT-VP6-SI-FIX.md` 第四批)
- 內容:
  - `frontend/src/api/ai.ts` 擴充 `ExplainInput` 與 `ExplainMeta` 支援 `kind: 'vpn'`（`params: { from, to, region? }`、`meta` 含 `totalFailures`、`uniqueIps`、`suspiciousIps`、`region`）。
  - `frontend/src/composables/useAiExplain.ts` 於 `explainNotices` 補上 `kind === 'vpn'` 的資料不完整與無失敗紀錄提示。
  - `frontend/src/composables/useVpn.ts` 新增 `canAi = can(UI.vpnAi) && can(API.aiUse)`（沿用既有 `netops.vpn-page.ai`），`Vpn.vue` 傳入 `canAi` / `from` / `to`，`VpnFailuresTab.vue` 以共用 `AiExplainPanel` 顯示「AI 判斷撞密碼」按鈕與串流結果，無權限（檢視者）完全隱藏。
- 檔案:`frontend/src/api/ai.ts`、`frontend/src/composables/{useAiExplain.ts,useVpn.ts}`、`frontend/src/pages/firewall/Vpn.vue`、`frontend/src/components/vpn/VpnFailuresTab.vue`、`frontend/test/vpn.mount.test.ts`
- 驗證:`frontend/` `npm run typecheck`、`npm run build`、`npm test`（62 檔 / 503 測試通過 / 0 失敗）。

## 2026-12-10 VPN VP-6 審查保留項目(!275 L2 `nodata` 顯示防誤判)
- 工作項目:VPN VP-6 審查保留項目(`docs/GEMINI-PROMPT-VP6-SI-FIX.md` 第 3 批 #6)
- 內容:
  - `components/vpn/VpnOverviewTab.vue`:全期無資料(`!meta.hasData`)且失敗數為 0 時,「登入失敗次數」指標卡改顯示 `—` 而非 `0`,配合後端今日 `nodata` 回傳 `onlineCount: null` 隱藏目前在線橫幅。
  - `components/vpn/vpnCharts.ts`:G3 趨勢圖 tooltip 區分 `status === 'nodata'`(「無原始資料（不計為 0）」)與缺漏日(「資料缺漏（不計為 0）」);G9 成功 vs 失敗全為 `null` 時顯示空狀態「所選期間沒有資料」不畫空白座標軸。
- 檔案:`frontend/src/components/vpn/{VpnOverviewTab.vue,vpnCharts.ts}`、`frontend/test/{vpn.test.ts,vpn.mount.test.ts}`
- 驗證:`frontend/` `npm run typecheck`、`npm run build`、`npm test`(62 檔 / 503 通過 / 0 失敗 / 0 略過)。

## 2026-12-10 SmartIT §11 驗收觀察修正(O2 / O3 / O5 / O6 與 429 `retryAfter`)
- 工作項目:SmartIT §11 #2–#5、#7
- 內容:
  - **O2 稽核頁 90 天上限文案**:`pages/smartit/Audit.vue` 期間提示改為「期間(含起訖共 90 天)」,查詢 / 匯出超過 90 天(含起訖)及後端回 `NETOPS_AUDIT_RANGE_TOO_LONG` 時皆顯示「含起訖共 90 天」並帶出實際天數。
  - **O3 已知問題篩選說明**:`pages/smartit/WinUpdate.vue` 在微軟已知問題卡片底部與套用已知問題篩選後於篩選區下方加註說明「依電腦已裝(或失敗紀錄)的 KB 比對,並非依問題的影響版本篩選」。
  - **O5 軟體授權抽屜合併版本**:`api/endpointAudit.ts` 新增 `compareVersions` 與 `mergeSoftwareComputers`,`Audit.vue` 安裝電腦抽屜依電腦合併多版本成一列(依版本自然排序、以「、」分隔),顯示去重後的「共 N 台」。
  - **O6 軟體異動中文**:`api/endpointAudit.ts` 新增 `SOFTWARE_CHANGE_TYPE_LABEL` / `softwareChangeTypeLabel`,`Audit.vue` 軟體異動指標卡副標與表格改顯示「安裝」/「移除」(未對到的代碼原樣顯示,不改 API 回傳值)。
  - **429 `details.retryAfter`**:`Audit.vue` 與 `composables/useEndpoints.ts` 遇 `NETOPS_ENDPOINT_TOO_SOON` 時優先讀取 `details.retryAfter` 顯示剩餘冷卻秒數。
- 檔案:`frontend/src/api/endpointAudit.ts`、`frontend/src/composables/useEndpoints.ts`、`frontend/src/pages/smartit/{Audit,WinUpdate}.vue`、`frontend/test/{audit,endpoints}.mount.test.ts`
- 驗證:`frontend/` `npm run typecheck`、`npm run build`、`npm test`(62 檔 / 503 通過 / 0 失敗 / 0 略過)。

## 2026-12-09 VPN G5 熱力圖未取樣格子顯示棋盤格(驗收複查)
- 工作項目:VPN 使用紀錄測試區驗收複查(!275 上測試區後)
- 內容:!275 只處理「整期沒資料」的空狀態;有部分資料時,`buildG5HeatmapOption` 兩軸的 `splitArea`(ECharts 預設淺灰 / 白交錯底色)讓未取樣格子在深色主題下成為刺眼的棋盤格。改為關閉 `splitArea`、以主題色 `tokens.line` 的 `splitLine` 畫格線。
- 檔案:`frontend/src/components/vpn/vpnCharts.ts`、`frontend/test/vpn.test.ts`
- 驗證:`npx vitest run test/vpn`(23 通過)、`npm run typecheck` 通過

## 2026-12-09 VPN 測試區驗收畫面與列印修正(MR !274 驗收報告 §4)
- 工作項目:VPN 使用紀錄測試區驗收修正(`docs/archive/test-reports/2026-12-09-vpn-test-acceptance.md` §4-1~§4-4、§4-6)
- 內容:
  - **§4-1 資料不完整提醒與 G10 錯誤無說明文字**:`Vpn.vue`（`vpn-incomplete-alert`）與 `VpnOverviewTab.vue`（`vpn-g10-error`）原誤傳 `GAlert` 不存在的 `:description` prop，改用預設 slot `<GAlert ...>{{ ... }}</GAlert>`（不改共用元件 `GAlert.vue`；全專案掃描其他模組無此問題）。
  - **§4-2 PDF 列印縮為 A4 橫式 1~2 頁**:`Vpn.vue` 與 `VpnOverviewTab.vue` 於 `@media print` 改為 block 流（含 `.tabbed:has(.vpn-page)` 隱藏外框重複頁首與取消 flex column），緊縮卡片內距與圖表高度（`185px` / 甜甜圈 `160px`，沿用 `ui/print.ts` 列印前 `resize`），G10 表格改逐列避免切斷；Chrome 列印預覽實測 7 天含 G10 Top 10 資料為 **2 頁**。
  - **§4-3 / §4-6 圖表瑕疵**:`vpnCharts.ts` 調整 G5 熱力圖 `grid.bottom` 與 `visualMap` 位置避免蓋到 X 軸時刻，無資料或未取樣時改顯示 ECharts `graphic` 空狀態「所選期間沒有資料」不畫灰色棋盤；G4 同時在線依 `dailyTrend` 缺漏日強制遮罩為 `null` 且 `connectNulls: false`、無資料時顯示空狀態；G9 圖例加大 `itemGap`、允許換行並調整 `grid.top` 避免「失敗(Portal)」被相鄰圖示覆蓋截斷（同步微調 G3 圖例間距）。
  - **§4-4 平均每次時長標註**:總覽 KPI 卡片改為「平均每次時長（不含目前在線）」，G6 Top 10 tooltip 補註「不含目前在線」（計算規則不變）。
- 檔案:`frontend/src/pages/firewall/Vpn.vue`、`frontend/src/components/vpn/{VpnOverviewTab.vue,vpnCharts.ts}`、`frontend/test/{vpn.test.ts,vpn.mount.test.ts}`
- 驗證:`frontend/` `npm run typecheck`、`npm test`（62 檔 / 500 通過 / 0 失敗 / 0 略過）、`npm run build` 通過；Chrome `--print-to-pdf` 驗證 A4 橫式 2 頁與圖表視覺正常。

## 2026-12-09 管理報告 R9 / R10 與年報審查修正(VP-5;!271 Claude 審查)
- 工作項目:VP-5 Claude 審查修正(配合 V5-M1、V5-L1–V5-L3)
- 內容:
  - **V5-M1**:`api/report.ts` 的 `reportMissingNotice` 改為同時檢查 `meta.missingDays` 與 `meta.missingBySource?.vpn`,確保僅 VPN 缺漏時仍顯示 R9/R10 資料不足提示。
  - **V5-L1**:`Reports.vue` R10 卡片標籤改為「失敗來源 IP 數（約）」。
  - **V5-L2**:`api/report.ts` 與 `Reports.vue` 支援 `r9VpnUsage.usersApproximate`,退回近似值時顯示「使用人數（約）」。
  - **V5-L3**:`components/report/reportCharts.ts` 的 `buildR6AdOption` 年報 x 軸標籤統一格式化為 `N月`(與 R2、R9 一致)。
- 檔案:`frontend/src/api/report.ts`、`frontend/src/components/report/reportCharts.ts`、`frontend/src/pages/ops/Reports.vue`、`frontend/test/{report.test.ts,report.mount.test.ts}`
- 驗證:`frontend/` `npm run typecheck`、`npm test`（62 檔 / 494 通過 / 0 失敗 / 0 略過）、`npm run build` 通過。

## 2026-12-09 VPN 使用紀錄頁面審查修正(VP-4;!270 Claude 審查)
- 工作項目:VP-4 Claude 審查修正(V4-M1–V4-M2、V4-L1–V4-L3,並配合 V3-M1 / V3-M2 / V3-M4)
- 內容:
  - **V4-M1**:`api/vpn.ts` 與 `useVpn.ts` 移除 Excel 匯出篩選參數(只傳 `from` / `to`),`Vpn.vue` 工具列與 `VpnSessionsTab.vue` 於匯出按鈕旁明確顯示匯出期間。
  - **V4-M2**:`vpn.mount.test.ts` 補齊 G6 卡片、G2 在線名單按鈕、G10 開事件單容器之 `no-print` 測試,以及無 `personal` 權限切換至登入失敗分頁時僅呼叫 `failures`(不呼叫 `failureDetails`)之分流測試。
  - **V4-L1**:`useVpn.ts` 不再 `.catch(() => null)` 靜默吞錯,改設 `overviewFailuresError`,`VpnOverviewTab.vue` 於失敗時顯示「失敗統計載入失敗」警示;並配合 V3-M2 於 `metrics.failures === null` 顯示「暫時無法取得」。
  - **V4-L2**:`useVpn.ts` 各 `load*` 加入遞增請求序號 `loadSeq`,丟棄過期回應避免舊結果覆蓋。
  - **V4-L3**:`VpnSessionsTab.vue`、`VpnTimelineTab.vue`、`VpnFailuresTab.vue` 根節點加 `no-print`,列印僅保留總覽統計。
  - **配合 V3-M1 / V3-M4**:`VpnFailuresTab.vue` 匿名模式顯示 `FAILURE_REASON_LABELS[reason]` 中文分類;`api/vpn.ts` 區分一般查詢 92 天(`validateVpnQueryRange`)與 Excel 匯出 366 天(`validateVpnExportRange`),選「今年 / 去年」或超過 92 天時先擋並提示「年度請看管理報告年報或匯出 Excel」,同時仍允許匯出 Excel。
- 檔案:`frontend/src/api/vpn.ts`、`frontend/src/composables/useVpn.ts`、`frontend/src/pages/firewall/Vpn.vue`、`frontend/src/components/vpn/{VpnOverviewTab,VpnSessionsTab,VpnTimelineTab,VpnFailuresTab}.vue`、`frontend/test/{vpn.test.ts,vpn.mount.test.ts}`
- 驗證:`frontend/` `npm run typecheck`、`npm test`（62 檔 / 492 通過 / 0 失敗 / 0 略過）、`npm run build` 通過。

## 2026-12-09 管理報告新增 R9 / R10 VPN 區塊與年報切換(VP-5)
- 工作項目:VP-5(`docs/VPN-REPORT-PLAN.md` §6、§10)
- 內容:
  - `api/report.ts` 新增 `ReportType` `'yearly'`（`年報`）、年報期間計算與已結束年份清單、`missingBySource.vpn` 缺漏提示、`r9VpnUsage` / `r10VpnSecurity` 型別（皆為可選，相容無 `vpn` 欄位的舊已發布報告）。
  - `components/report/reportCharts.ts` 擴充 R2 支援年報 12 個月粒度，新增 `buildR9VpnTrendOption`、`buildR10VpnCountriesOption`（`escapeHtml` 防 XSS）。
  - `pages/ops/Reports.vue` 週/月/季切換新增「年報」，新增 R9 VPN 使用與 R10 VPN 安全卡片（舊報告無 `r9VpnUsage` / `r10VpnSecurity` 時自動隱藏、不重算）。
- 檔案:`frontend/src/api/report.ts`、`frontend/src/components/report/reportCharts.ts`、`frontend/src/pages/ops/Reports.vue`、`frontend/test/{report.test.ts,report.mount.test.ts}`
- 驗證:`frontend/` `npm run typecheck`、`npm test`（62 檔 / 488 通過 / 0 失敗 / 0 略過）、`npm run build` 通過。

## 2026-12-09 VPN 使用紀錄頁面、PDF 列印與權限節點(VP-4)
- 工作項目:VP-4(`docs/VPN-REPORT-PLAN.md` §5、§5.5、§7)
- 內容:
  - 新增路由 `/firewall/vpn`（「防火牆 PA-560」群組「VPN 使用紀錄」）與四個分頁：總覽（G1–G11、PDF 橫式 A4 1–2 頁列印、G10 紅標與 IR 開事件單）、連線紀錄（分頁上限 100、點列展開原始事件、Excel 匯出超過 1 年前端先擋）、人員時間軸（最多 20 人甘特圖）、登入失敗（非公司帳號標記、權限分層隱藏帳號欄）。
  - 權限節點登記於 `deploy/gateway-rbac.yaml`（敏感變更，合併前須 Claude 審查紀錄）：`netops.vpn-page.read`（sort 60）、`netops.vpn-page.personal`、`netops.vpn-page.export`、`netops.vpn-page.ai`（先登記，畫面留給 VP-6）；`netops-admin` 全部、`netops-viewer` 僅 `netops.vpn-page.read`，不開人資角色。
  - 所有 PA 來的字串皆純文字輸出（無 `v-html`），ECharts tooltip 全面以 `escapeHtml` 跳脫；列印僅含總覽統計（G2 名單與 G6 標 `.no-print`）。
- 檔案:`deploy/gateway-rbac.yaml`、`frontend/src/api/{perms,vpn}.ts`、`frontend/src/router.ts`、`frontend/src/composables/useVpn.ts`、`frontend/src/components/vpn/{vpnCharts.ts,VpnOverviewTab.vue,VpnSessionsTab.vue,VpnTimelineTab.vue,VpnFailuresTab.vue}`、`frontend/src/pages/firewall/Vpn.vue`、`frontend/test/{vpn.test.ts,vpn.mount.test.ts}`
- 驗證:`frontend/` `npm run typecheck`、`npm test`（62 檔 / 486 通過 / 0 失敗 / 0 略過）、`npm run build` 通過。

## 2026-12-08 SmartIT 端點資訊前端(P1–P11、趨勢卡片、S18)
- 工作項目:P1 ~ P11;MR !248–!251、!256
- 內容:新增「端點稽核」頁 `/smartit/audit`(USB、軟體異動、外傳統計、軟體授權四個分頁,選單節點 `netops.endpoint-audit-page.read`);端點電腦頁新增專區、防毒、硬碟 / 記憶體 / SSD、Agent 版本與政策、久未重開機、機齡、離線但有流量等指標卡與篩選、可點擊的 Agent 版本分布表,抽屜與 CSV 補齊欄位,離線有流量可連到 `/firewall/search?src=<IP>`;Windows 更新合規頁新增「專區未更新」卡片、微軟已知問題區塊(連結只開微軟官方網址,`rel=noopener noreferrer`)與 AI 更新建議區塊(輪詢、`AiMarkdown` 安全渲染);「沒有趨勢科技」卡片與防毒下拉新選項(!256)。
- 檔案:`frontend/src/pages/smartit/{Audit,WinUpdate,Endpoints}.vue`、`frontend/src/api/{endpointAudit,endpoints,perms}.ts`、`frontend/src/composables/useEndpoints.ts`、`frontend/src/components/endpoints/{EndpointDetailDrawer,EndpointMarkModal}.vue`、`frontend/src/router.ts`
- 驗證:`vue-tsc` 通過、vitest 476 通過、`npm run build` 成功(!256);測試區驗收見 `docs/archive/test-reports/2026-12-08-smartit-p1-p11-acceptance.md`。

## 2026-12-08 SmartIT 端點資訊前端(SI-4)
- 工作項目:SI-4
- 內容:新增側欄群組「SmartIT 端點資訊」(`smartit`)與兩頁:Windows 更新合規(8 張可點指標卡、OS 版本分布、近期失敗更新排行、電腦清單、匯出 CSV)、端點電腦(基本資訊清單);共用明細抽屜(基本資訊、磁碟、安裝紀錄、已安裝更新、標記紀錄)與標記對話框;權限 `netops.winupdate-page.read|mark`、`netops.endpoint-page.read`;mock `mock/endpoints.ts`。
- 檔案:`frontend/src/{api/endpoints.ts,api/perms.ts,router.ts,composables/useEndpoints.ts,pages/smartit/*,components/endpoints/*}`、`frontend/mock/{endpoints,gateway}.ts`
- 驗證:見 `docs/archive/test-reports/2026-12-08-smartit-si.md`

## 2026-12-07 IR / RP 正式區上線後改善(P1 / P2 / P3):管理報告週期下拉選單、對照前期日期範圍與每日統計無資料中性顯示
- 工作項目:IR / RP 正式區上線後改善(P1–P3,`docs/archive/test-reports/2026-12-07-ir-rp-prod-verify.md` §4、§6)
- 內容:
  - P1:`frontend/src/api/report.ts` 新增 ISO 週/月/季期間與已結束期間清單函式(`periodDateRange`、`recentCompletedPeriods`、`buildRegenPeriodOptions`、`formatPeriodOptionLabel`,與後端 `period.ts` 規則一致);`Reports.vue` 將產生草稿週期輸入框改為 `GSelect` 下拉選單(含既有報告/草稿與近 12 週/12 月/4 季已結束期間,不含未結束期間,週/季報附日期範圍)。
  - P2:`frontend/src/api/report.ts` 新增 `formatMetaPeriod`,`Reports.vue` 抬頭「統計期間」與「對照前期」統一顯示 `週期代碼（YYYY-MM-DD ~ YYYY-MM-DD）`,舊報告無日期時僅顯示週期代碼不報錯。
  - P3:`frontend/src/api/report.ts` 補上 `RollupStatusSummary` 的 `failedCount`、`nodataCount`、`nodataDays`;`Reports.vue` 每日統計狀態對話框分開顯示「已完成」「無資料(中性色)」「失敗」,無資料不以錯誤警示呈現。
- 檔案:`frontend/src/api/report.ts`、`frontend/src/pages/ops/Reports.vue`、`frontend/test/{report.test.ts,report.mount.test.ts}`、`docs/archive/test-reports/2026-12-07-ir-rp-prod-polish.md`
- 驗證:`frontend/` `npm run typecheck`、`npm test`(58 檔 / 464 通過 / 0 失敗 / 0 略過)、`npm run build` 通過,詳見 `docs/archive/test-reports/2026-12-07-ir-rp-prod-polish.md`


## 2026-12-07 IR / RP 測試區驗收第二輪修正(B6、B7、B8、B10 前端部分):依來源缺資料提示、日曆版面、回補訊息、全域列印樣式
- 工作項目:IR / RP 驗收修正(B6、B7、B8、B10,NetOps !235,`docs/archive/test-reports/2026-12-07-ir-rp-test-acceptance.md`)
- 內容:
  - B6:`api/report.ts` 新增依來源的缺漏提示(PA 缺幾天、AD 缺幾天),`Reports.vue` 頂端提示改用;`reportCharts.ts` 缺漏日為斷點。
  - B7:`components/incident/timelineOption.ts` 日曆改 `calendar.orient: 'vertical'`(星期在上方、每週一列、格高依週數決定),`IncidentCalendarView.vue` 依週數設定高度;無統計時的說明文字移除內部代號。
  - B8:`composables/useReports.ts` 回補範圍被資料保留期縮短時,訊息註明「已依資料保留期縮短(要求 N 天)」。
  - B10:新增 `ui/print.ts`(`beforeprint` 切淺色主題、`afterprint` 還原並讓 `GEChart` 重新量尺寸)、`ui/charts/GEChart.vue` 配合,`ui/styles/base.css` 新增全域 `@media print`(`@page` A4 橫式邊界 10mm、隱藏側邊欄與頂端列、外殼去 padding、卡片去陰影與圓角、`break-inside: avoid`);審查後修正「列印後還原未設定的主題」「圓角只去卡片」。
- 檔案:`frontend/src/{api/report.ts,composables/useReports.ts,pages/ops/Reports.vue,components/report/reportCharts.ts,components/incident/{timelineOption.ts,IncidentCalendarView.vue},ui/{print.ts,index.ts,charts/GEChart.vue},ui/styles/base.css}`、`frontend/test/{print.mount.test.ts,report.test.ts,report.mount.test.ts,incidentTimeline.test.ts}`、`docs/archive/test-reports/2026-12-07-ir-rp-acceptance-fix-2.md`
- 驗證:`frontend/` `npm run typecheck`、`npm test`(57 檔 / 448 通過 / 0 失敗 / 0 略過)、`npm run build` 通過;列印預覽與日曆畫面未在本機瀏覽器實測,由測試區驗收確認,詳見 `docs/archive/test-reports/2026-12-07-ir-rp-acceptance-fix-2.md`

## 2026-12-07 IR / RP 測試區驗收修正(B1、B2、B4):日曆格內文字、戰情室標記按鈕、證據快照摘要
- 工作項目:IR / RP 驗收修正(B1、B2、B4,NetOps !234,`docs/archive/test-reports/2026-12-07-ir-rp-test-acceptance.md`)
- 內容:B1 `timelineOption.ts` 日曆格內文字改用 calendar `coordSys` 的格寬 / 格高,不再呼叫不存在的 `api.size`;B2 `pages/firewall/Live.vue` 「標記事件」按鈕改用頂列深色樣式;B4 `api/incident.ts`、`IncidentDetailDrawer.vue` 證據快照先顯示來源、時間範圍、查詢條件摘要,原始 JSON 收合。
- 檔案:`frontend/src/{components/incident/{timelineOption.ts,IncidentDetailDrawer.vue},api/incident.ts,pages/firewall/Live.vue}`、`frontend/test/{incidentTimeline.test.ts,incident.test.ts}`、`docs/archive/test-reports/2026-12-07-ir-rp-acceptance-fix.md`
- 驗證:`frontend/` `npm run typecheck`、`npm test`(56 檔 / 439 通過 / 0 失敗 / 0 略過)、`npm run build` 通過;畫面需在測試區重驗,詳見 `docs/archive/test-reports/2026-12-07-ir-rp-acceptance-fix.md`

## 2026-12-07 IR / RP 測試區驗收第 5 輪修正(B11 / N6):R7 甘特圖點擊開單與季報 14 週 x 軸完整標籤
- 工作項目:IR / RP 驗收修正(B11、N6,`docs/archive/test-reports/2026-12-07-ir-rp-test-acceptance.md` §5–§7)
- 內容:
  - B11:`frontend/src/components/incident/timelineOption.ts` 抽出共用的 `pickTimelineIncidentId` 並新增 `clickable` 選項(無事件頁讀取權限時隱藏「點擊開啟事件單詳情」提示),`IncidentTimelineView.vue` 與 `Reports.vue` 共用同一取值函式;`Reports.vue` 的 R7 甘特圖綁定 `@pick`,具 `netops.incident-page.read` + `netops.incident.read` 時導向 `/ops/incidents?id=<單號>`,無權限不導頁;`Incidents.vue` 支援網址 `?id=` 自動開啟詳情抽屜(viewer 唯讀可看)、關閉抽屜時以 `router.replace` 移除 `id`、單號格式錯誤或 404/403 時於抽屜內顯示明確錯誤提示且不影響清單。
  - N6:`frontend/src/components/report/reportCharts.ts` 的 `buildR2TrendOption` 於 `granularity === 'week'`(季報)設定 `xAxis.axisLabel = { interval: 0, fontSize: 11, rotate: 30 }` 與 `grid.bottom: 38`,確保 14 週標籤完整顯示(含第 14 週);日粒度維持自動間隔。
- 檔案:`frontend/src/components/incident/{timelineOption.ts,IncidentTimelineView.vue}`、`frontend/src/components/report/reportCharts.ts`、`frontend/src/pages/ops/{Reports.vue,Incidents.vue}`、`frontend/test/{report.test.ts,report.mount.test.ts,incident.mount.test.ts,incidentTimeline.mount.test.ts}`、`docs/archive/test-reports/2026-12-07-ir-rp-acceptance-fix-4.md`
- 驗證:`frontend/` `npm run typecheck`、`npm test`(58 檔 / 460 通過 / 0 失敗 / 0 略過)、`npm run build` 通過,詳見 `docs/archive/test-reports/2026-12-07-ir-rp-acceptance-fix-4.md`

## 2026-12-07 IR / RP 測試區驗收剩餘修正(N3 / N4 / N5):暗色主題列印文字色保護、安全事件頁網址期間參數與併入既有事件單測試
- 工作項目:IR / RP 驗收修正(N3–N5,`docs/archive/test-reports/2026-12-07-ir-rp-test-acceptance.md`)
- 內容:
  - N3:`frontend/src/ui/styles/base.css` 於 `@media print` 針對 `:root` / `:root[data-theme='dark']` / `:root[data-theme='dark'][data-style='flat']` 強制覆寫 `--text`、`--text-2`、`--text-3`、語意色與面板邊框 token 為淺色主題深色字,避免任何未觸發 `beforeprint` 的列印路徑出現白底淺色字;`frontend/src/ui/print.ts` 在 `matchMedia('print')` 離開時亦呼叫 `leavePrint()` 還原主題;於 `frontend/test/print.mount.test.ts` 補上 `beforeprint` / `afterprint` 與 `@media print` token 斷言。
  - N4:`frontend/src/pages/firewall/Events.vue` 載入時讀取 `route.query.from` / `to`,驗證為合法日期且落在 `current.days` 範圍內即套用(不合法則退回預設最新一天),使用者切換期間時以 `router.replace` 同步寫回網址,並於「標記為事件」證據連結一併帶上 `from` / `to`。
  - N5:新增 `frontend/test/paEventsRangeAndMark.mount.test.ts`,涵蓋 N4 合法 / 非法網址期間與期間同步,以及從安全事件頁點「標記為事件」後 mock `open-by-key` 回傳 `INC-2026-0004`、`MarkDialog` 列出「併入既有事件單」清單並送出 `addEvidence` 的完整元件測試。
- 檔案:`frontend/src/ui/styles/base.css`、`frontend/src/ui/print.ts`、`frontend/src/pages/firewall/Events.vue`、`frontend/test/print.mount.test.ts`、`frontend/test/paEventsRangeAndMark.mount.test.ts`、`docs/archive/test-reports/2026-12-07-ir-rp-acceptance-fix-3.md`
- 驗證:`frontend/` `npm run typecheck`、`npm test`(58 檔 / 454 通過 / 0 失敗 / 0 略過)、`npm run build` 通過,詳見 `docs/archive/test-reports/2026-12-07-ir-rp-acceptance-fix-3.md`

## 2026-12-04 管理報告 RP-3:管理報告頁(R1–R8、精簡甘特圖、AI 擬稿、每日統計回補與 A4 橫式列印)
- 工作項目:RP-3(`docs/INCIDENT-REPORT-PLAN.md` §4.3、§4.5、§4.8、§6)
- 內容:`api/perms.ts`、`router.ts` 新增 `/ops/reports`(`netops.report-page.read` / `netops.report-page.manage`);新增 `api/report.ts`、`composables/useReports.ts`、`mock/report.ts`、`components/report/reportCharts.ts`、`pages/ops/Reports.vue`(週 / 月 / 季報切換、R8 重點摘要與 AI 擬稿、R1 語意色指標卡與「資料不足」、R2–R7 ECharts 圖表與 R7 精簡甘特圖、草稿逾 3 工作天提醒、每日統計狀態 / 回補對話框、`@media print` A4 橫式淺色列印樣式);新增 `test/{report.test.ts,report.mount.test.ts}`。
- 檔案:`frontend/src/{api/perms.ts,api/report.ts,router.ts,composables/useReports.ts,pages/ops/Reports.vue,components/report/reportCharts.ts}`、`frontend/mock/{gateway.ts,report.ts}`、`frontend/test/{report.test.ts,report.mount.test.ts}`、`docs/{PROJECT-MAP,HANDOFF,IMPL-PLAN}.md`、`docs/archive/test-reports/2026-12-04-rp-3-report-ui.md`
- 驗證:`frontend/` `npm run typecheck`、`npm test`、`npm run build`,詳見 `docs/archive/test-reports/2026-12-04-rp-3-report-ui.md`

## 2026-12-04 事件處理紀錄 IR-4:各頁標記入口(MarkButton / MarkDialog)
- 工作項目:IR-4(`docs/INCIDENT-REPORT-PLAN.md` §3.2、§3.6、§6)
- 內容:新增共用標記元件 `components/incident/{MarkButton,MarkDialog}.vue`(依 `netops.incident-page.write` 決定顯示、查 `open-by-key` 支援併入既有單或建新單、424 斷線保留使用者輸入、AD 防禦性移除 `message`),掛載至 `pages/firewall/{Live,Search,Events}.vue`、`components/SliceDrawer.vue`(Heatmap / Insight 共用)、`pages/ad/{Search,Insight}.vue`;新增 `test/incidentMark.mount.test.ts`。
- 檔案:`frontend/src/components/incident/{MarkButton,MarkDialog}.vue`、`frontend/src/components/SliceDrawer.vue`、`frontend/src/pages/firewall/{Live,Search,Events}.vue`、`frontend/src/pages/ad/{Search,Insight}.vue`、`frontend/test/incidentMark.mount.test.ts`、`docs/{PROJECT-MAP,HANDOFF,IMPL-PLAN}.md`、`docs/archive/test-reports/2026-12-04-ir-4-mark-entry.md`
- 驗證:`frontend/` `npm run typecheck`、`npm test`、`npm run build`,詳見 `docs/archive/test-reports/2026-12-04-ir-4-mark-entry.md`

## 2026-12-04 事件處理紀錄 IR-3:時間線(甘特圖)、日曆檢視與後端保留天數套用
- 工作項目:IR-3(`docs/INCIDENT-REPORT-PLAN.md` §3.9、§6;併處理 MR !226 建議 1)
- 內容:`ui/charts/echarts.ts` 按需註冊既有 ECharts 的 `CustomChart`、`HeatmapChart`、`CalendarComponent`、`MarkLineComponent`(不加新套件,維持 `GEChart` 動態載入);`api/incident.ts`、`composables/useIncidents.ts`、`mock/incident.ts` 補齊 `timeline` / `calendar` API、台灣時間週 / 月 / 季範圍與日期篩選工具,並讓 `isEvidenceLinkExpired` 與 `IncidentDetailDrawer.vue` 優先採用後端回傳的 `retentionDays`;新增 `components/incident/{timelineOption.ts,IncidentTimelineView.vue,IncidentCalendarView.vue}` 接進 `pages/ops/Incidents.vue`(時間線支援週 / 月 / 季、依來源 / 類別分組、`dataZoom`、今天垂直線、兩段條與未結案斜線延伸、處理紀錄節點 tooltip 全經 `escapeHtml` 跳脫、500 筆 truncated 警告、點條開抽屜;日曆以 ECharts `calendar` + `heatmap` 呈現每日新增 / 結案、最高嚴重度色點與 PA 威脅量底色,缺資料 `null` 不上色並標「無資料」,點日期切回清單並帶入當日篩選)。
- 檔案:`frontend/src/ui/charts/echarts.ts`、`frontend/src/{api/incident.ts,composables/useIncidents.ts,pages/ops/Incidents.vue}`、`frontend/src/components/incident/{IncidentDetailDrawer.vue,timelineOption.ts,IncidentTimelineView.vue,IncidentCalendarView.vue}`、`frontend/mock/incident.ts`、`frontend/test/{incidentTimeline.test.ts,incidentTimeline.mount.test.ts}`、`docs/{API,PROJECT-MAP,HANDOFF,IMPL-PLAN}.md`、`docs/archive/test-reports/2026-12-04-ir-3-timeline-calendar.md`
- 驗證:`frontend/` `npm run typecheck`、`npm test`(53 檔 / 428 通過 / 0 失敗 / 0 略過)、`npm run build`,詳見 `docs/archive/test-reports/2026-12-04-ir-3-timeline-calendar.md`

## 2026-12-04 事件處理紀錄 IR-2:事件處理頁(清單、單張詳情抽屜、迷你時間線)
- 工作項目:IR-2(`docs/INCIDENT-REPORT-PLAN.md` §3.5、§3.9、§3.10、§6)
- 內容:新增選單群組 `netops.group.ops`(事件與報告)與路由 `/ops/incidents`(`netops.incident-page.read` / `netops.incident-page.write`);新增 `api/incident.ts`、`composables/useIncidents.ts`、`mock/incident.ts`(支援 `MOCK=admin|viewer`)、`pages/ops/Incidents.vue`(4 張 KPI 指標卡、篩選列、分頁清單、檢視切換預留 IR-3)、`components/incident/{IncidentMiniTimeline,IncidentCreateModal,IncidentDetailDrawer}.vue`(建單、編輯、狀態轉換、結案 / 誤報 / 重開、409 版本衝突重載、過期證據連結灰掉、不可變處理時間軸);新增單元與掛載測試 `test/incident.test.ts`、`test/incident.mount.test.ts`。
- 檔案:`frontend/src/{api/perms.ts,api/incident.ts,router.ts,composables/useIncidents.ts,pages/ops/Incidents.vue,components/incident/*}`、`frontend/mock/{gateway.ts,incident.ts}`、`frontend/test/{incident.test.ts,incident.mount.test.ts}`、`docs/{PROJECT-MAP,HANDOFF,IMPL-PLAN}.md`、`docs/archive/test-reports/2026-12-04-ir-2-incident-page.md`
- 驗證:`frontend/` `npm run typecheck`、`npm test`、`npm run build`,詳見 `docs/archive/test-reports/2026-12-04-ir-2-incident-page.md`

## 2026-11-24 AD 測試區驗收修正(防火牆 FTP 頁移除 AD 列、ftp 來源隱藏 AD 徽章)
- 工作項目:AD 測試區驗收修正(`docs/archive/test-reports/2026-11-24-ad-acceptance.md` §3、§5;Gemini 修正,待 Claude 審查)
- 內容:
  - 防火牆 › FTP Log 檔案頁(`/netops/firewall/files`):`dailyCategories` 與 `DailySyncCard` 新增 `exclude` 屬性,防火牆頁傳入 `:exclude="['ad']"` 移除「每日自動同步」表格的「AD 事件」列與副標字樣;後端不動,AD 頁(`only: ['ad']`)不受影響。
  - AD › Log 明細查詢(`Search.vue`):回應頂層 `source === 'ftp'` 時不顯示「資料來源」欄與「即時 / FTP 補寫」徽章(表格與明細彈窗皆隱藏);`clickhouse` 來源照舊顯示。
- 檔案:`frontend/src/{composables/ftpFiles.ts,components/DailySyncCard.vue,pages/firewall/Files.vue,pages/ad/Search.vue}`、`frontend/test/{dailySync.mount.test.ts,ad3.mount.test.ts}`
- 驗證:`frontend/` `npm run typecheck`、`npm test`(47 檔 / 379 通過 / 0 失敗)、`npm run build` 通過

## 2026-11-24 AD-3 前端 Claude 審查修正(!189)
- 工作項目:AD-3 前端審查修正(`docs/archive/reviews/2026-11-24-ad-gemini-fix-fe-ad6.md` !189 M1–M2、Low 1–6)
- 內容:
  - M1 / Low 1(`adReconcile.ts`、`ReconCard.vue`):載入時已完成的補漏工作只顯示結果不打 `POST /ad/reconciliations`,僅本頁觀察到 `queued` / `running` → `done` 且 `day` 非空才自動重新對帳;自動重新對帳失敗寫入 `dayError` 顯示於該日(不再 `.catch(() => undefined)` 吞掉);輪詢加上進行中與序號保護防重疊請求。
  - M2(`ad3.mount.test.ts`):補齊匯出 422(`NETOPS_EXPORT_TOO_LARGE`)與補漏 409 三種錯誤碼(`NETOPS_RECON_PENDING` / `NETOPS_BACKFILL_NOTHING` / `NETOPS_BACKFILL_BUSY`)的錯誤碼與顯示文字斷言。
  - Low 2(`Events.vue`):503 錯誤卡片移除重複 `GAlert`,僅留 `GEmpty` 與重試按鈕。
  - Low 3(`GSourceBadge.vue`、`viz-types.ts`、`Search.vue`):新增 `live` 屬性(表格列傳 `false` 不建立 `role="status"` live region)、FTP 補寫改用獨立 `.is-ftp` 樣式並同步 `GSourceBadgeProps`。
  - Low 4(`Search.vue`、`adEvents.ts`):`collectDcOptions` 納入目前 `form.computer`,網址帶入未知 DC 不再顯示空白。
  - Low 5(`adEvents.ts`):`isClickHouseUnavailable` 改以 `code === 'NETOPS_CLICKHOUSE_UNAVAILABLE'` 判斷,避免誤判其他 503。
  - Low 6(`docs/archive/test-reports/2026-11-24-ad-3-frontend.md`):刪除暫時字句並更新測試數。
- 檔案:`frontend/src/{composables/adReconcile.ts,composables/adEvents.ts,pages/ad/ReconCard.vue,pages/ad/Events.vue,pages/ad/Search.vue,ui/components/GSourceBadge.vue,ui/charts/viz-types.ts}`、`frontend/test/{ad3.test.ts,ad3.mount.test.ts}`、`docs/archive/test-reports/2026-11-24-ad-3-frontend.md`
- 驗證:`frontend/` `npm run typecheck`、`npm test`(47 檔 / 374 通過 / 0 失敗)、`npm run build` 通過

## 2026-11-24 AD-3 前端畫面(DC Agent 即時狀態列、總覽 IP 名稱、明細 DC / 名稱篩選、ClickHouse 對帳與補漏)
- 工作項目:AD-3 前端(`docs/AD-AGENT-PLAN.md` §6.1、§8;依賴 !184、!186、!187;Gemini 實作,待 Claude 審查)
- 內容:
  - `api/ad.ts`:補齊 `source`、`agents`、`names`、`computer` / `dcDomain` / `name`、`ad.agents()` 與 `adRecon.{list,run,backfill,job}` 型別與呼叫。
  - `ui/components/GSourceBadge.vue`:擴充支援 AD 資料來源 `agent`(⚡ 即時)與 `ftp`(FTP 補寫),保留 PA 熱 / 冷標記相容。
  - `composables/adAgents.ts` + `pages/ad/AgentBar.vue` + `pages/ad/Events.vue`:`source === 'clickhouse'` 時於總覽頁頂部顯示 DC Agent 即時狀態列(30 秒輪詢、頁面隱藏停止、離開清除;ok / stale / offline / unknown、`wrapRisk`、`restarts24h`、展開 Watchdog 事件純文字插值不用 `v-html`;424 不擋總覽);總覽 `failIps` 與 `failReasons[].ips` 以 `GIpLabel` 顯示名稱;503 顯示錯誤不當空總覽。
  - `composables/adEvents.ts` + `pages/ad/Search.vue`:新增 DC(clickhouse 下拉、ftp 自填)、DC 網域(上限 253 字對齊後端)、姓名 / 部門 / 設備(`400 VALIDATION_FAILED` `name` 欄位錯誤顯示於輸入框下)篩選;表格新增 DC、來源 IP(`GIpLabel`)、資料來源(`GSourceBadge`),明細彈窗同步補上 `dcDomain`、`logEpoch` 與 `GIpLabel`;匯出帶新條件並處理 422。
  - `composables/adReconcile.ts` + `pages/ad/ReconCard.vue` + `pages/ad/Files.vue`:新增「ClickHouse 對帳與補漏」卡片(展開 DC × 記錄、`UI.adFilesManage` 控制立即對帳與補漏、2 秒工作輪詢隱藏停止並保留本頁工作結果、`waitingAgent` / `ambiguous` 說明、409 / 424 錯誤提示、503 不影響原 FTP 檔案清單)。
  - `mock/ad.ts`:補齊本機 `MOCK=admin` 的 AD-3 假資料。
- 檔案:`frontend/src/{api/ad.ts,composables/adAgents.ts,composables/adEvents.ts,composables/adReconcile.ts,pages/ad/AgentBar.vue,pages/ad/Events.vue,pages/ad/Search.vue,pages/ad/ReconCard.vue,pages/ad/Files.vue,ui/components/GSourceBadge.vue}`、`frontend/mock/ad.ts`、`frontend/test/{ad3.test.ts,ad3.mount.test.ts}`
- 驗證:見 `docs/archive/test-reports/2026-11-24-ad-3-frontend.md`(`vue-tsc`、`vitest` 47 檔 372 通過、`vite build` 通過、本機 dev server 四畫面實機截圖 0 console error)

## 2026-11-23 Log 明細查詢與戰情室點規則名稱開安全規則抽屜
- 內容:Log 明細查詢的規則欄與明細對話框「規則內容」按鈕、戰情室 Traffic Log 表規則欄、即時排行抽屜的規則排行,都可點開同一個 `PolicyRuleDrawer`;沿用 `usePolicyRuleDrawer`:沒有 `netops.pa-policy.read` 或 PA 兩條內建預設規則(intrazone / interzone-default)只顯示純文字;找不到規則或沒有快照時不開抽屜,以提示顯示原因(需求方 2026-11-23 決定,與威脅特徵碼頁一致);Log 明細的明細對話框在規則抽屜開啟後才關。安全事件、時段明細抽屜不顯示規則名稱,未接。流量總覽的阻擋規則 / 規則命中排行維持跳 Log 明細查詢。
- 檔案:`frontend/src/{components/warroom/RankingDrawer.vue,components/warroom/TrafficLogTable.vue,pages/firewall/Live.vue,pages/firewall/Search.vue}`、`frontend/test/{policyRuleDrawerPages.mount.test.ts,warroom.mount.test.ts}`(!180,依賴 !179)
- 驗證:新增 `policyRuleDrawerPages.mount.test.ts` 與 Live.vue 接線測試;需求方測試區自測正常

## 2026-11-23 戰情室頂列整併(方向切換配色、系統狀態、即時排行、Log 明細查詢)
- 內容:全部 / 連入 / 連出切換在亮色主題改用戰情室深色面板配色(覆寫 `GSegmented` 用到的 token);移除頁首重複的「系統狀態」,只留戰情室頂列那一個;「即時排行」「Log 明細查詢」由頁首移進戰情室頂列(樣式同系統狀態,`wr-sys-btn`),頁首只留「戰情室連線中」徽章;頂列按鈕加 `focus-visible` 外框。
- 檔案:`frontend/src/pages/firewall/Live.vue`、`frontend/test/warroom.mount.test.ts`(!179)
- 驗證:新增掛載測試;需求方測試區自測正常

## 2026-11-20 威脅特徵碼前端(TS-2 邏輯、TS-3、TS-4、ts-fix-1)
- 工作項目:TS-2 前端邏輯、TS-3、TS-4、ts-fix-1(`docs/archive/THREAT-SIGNATURE-PLAN.md`;全部由 Gemini 撰寫、Claude 審查)
- 內容:`api/paSignature.ts`、`composables/usePaSignature.ts`(清單、版本、命中、覆蓋、AI、`isDiffUnavailable` 等 `rebuilt` 判斷)、`usePaSignatureDrawer.ts`;頁面 `pages/firewall/Signatures.vue`(`/firewall/signatures`,五分頁:清單、版本差異、命中比對、規則覆蓋、AI 摘要)、`components/signatures/*`、`components/warroom/NewSignatureHitsBar.vue`;`SignatureDrawer` 由 `Live.vue`、`Events.vue`、`Search.vue`、`SliceDrawer.vue` 開啟;`useWarroom.ts` 的 `mergeNewSignatureHits`;`firstVersion` 為 `null` 顯示「未知」、`rebuilt` 顯示「這一版差異無法計算」、`since` 顯示「自 YYYY-MM-DD 起統計」;IP 名稱只依後端回傳與 `netops.ip-name.read`;ts-fix-1:查無抽屜顯示近 30 天命中。
- 檔案:`frontend/src/{api/paSignature.ts,composables/usePaSignature*.ts,pages/firewall/Signatures.vue,components/signatures/,components/warroom/NewSignatureHitsBar.vue}`(!166、!168、!169、!172)
- 驗證:frontend `typecheck`、`build`、`npm test` 44 檔 346 通過(含 `paSignature.mount.test.ts`、`paSignatureDrawer.test.ts`)

## 2026-11-19 PA 安全規則前端(PR-3、PR-4、驗收修正)
- 工作項目:PR-3、PR-4、PR-FIX(`docs/WARROOM-DIRECTION-POLICY-PLAN.md` §3.3、§3.5、§3.6)
- 內容:`api/paPolicy.ts`、`composables/usePaPolicy.ts`、`usePaPolicyCheck.ts`、`usePaPolicyViz.ts`(規則圖資料與點選篩選)、`usePaPolicyExport.ts`(規則圖匯出 Markdown / JSON,前端產生,不含 IP 對照姓名 / 部門、說明欄、使用者名稱)、`usePolicyRuleDrawer.ts`(跨頁規則抽屜邏輯,畫面未接);頁面 `pages/firewall/Policies.vue`(`/firewall/policies`,四分頁:清單、變更紀錄、排序檢查、規則圖;Gemini)、`components/policies/*`;AI 判讀顯示 `verify` 標註(`reason`);`mock/paPolicy.ts`(`MOCK_PA_POLICY=empty`)。
- 檔案:`frontend/src/{api/paPolicy.ts,composables/usePaPolicy*.ts,usePolicyRuleDrawer.ts,pages/firewall/Policies.vue,components/policies/}`(!145、!146、!148、!149、!151、!154、!157)
- 驗證:frontend `typecheck`、`build`、`npm test` 319 通過(!157 時)

## 2026-11-18 戰情室進出方向前端(WD-2、WD-3)
- 工作項目:WD-2、WD-3(`docs/WARROOM-DIRECTION-POLICY-PLAN.md` §2.3、§2.4)
- 內容:`api/warroom.ts` 型別加選填連出欄位;`useWarroom.ts` 的 `linkDirectionProbs`、`direction` 篩選(全部 / 連入 / 連出,偏好存 `localStorage` `wr-direction`);`WarroomCanvas.vue` 連出粒子反向、連入青綠 / 連出藍紫、節點「入 / 出」數字;`LegendPanel.vue` 圖例。
- 檔案:`frontend/src/{api/warroom.ts,composables/useWarroom.ts,components/warroom/WarroomCanvas.vue,LegendPanel.vue}`(!140)
- 驗證:`warroom.test.ts`、`warroom.mount.test.ts`;測試區真實流量與效能回歸未做(需求方不驗收)

## 2026-11-18 網段設定 × IP 對照表搭配前端邏輯(SG-4)
- 工作項目:SG-4(`docs/archive/SEGMENT-SETTINGS-PLAN.md` §3、§6 Q3、Q4)
- 內容:`composables/useSegmentPairing.ts`:名稱快取(只有 `netops.ip-name.read` 才查,只放記憶體)、A `useUnmatchedAssist`(未分類 IP 名稱、加入網段、建 /24)、B `useIpNameCidrImport`(對照表 CIDR 列匯入,同名稱併成一個網段、標出已涵蓋)、C `useSegmentLookup`(IP 對照表所屬網段,範例設定不顯示)、D `useSegmentDeviceNames`(戰情室 Top 內部 IP 設備名稱);`api/ipNames.ts` 加 `lookup`、`api/warroom.ts` 加 `topIps`。畫面交 Gemini。
- 檔案:上列與 `frontend/test/segmentPairing.test.ts`
- 驗證:`test/segmentPairing.test.ts` 7 項;全套見 MR

## 2026-11-18 網段設定前端邏輯層(SG-2)
- 工作項目:SG-2(`docs/archive/SEGMENT-SETTINGS-PLAN.md` §2、§4)
- 內容:`api/segments.ts`(GET/PUT/預覽);`composables/segmentRules.ts`(CIDR / id / 重疊驗證,欄位路徑同後端;匯入匯出 JSON;最長前綴對照);`composables/useSegmentSettings.ts`(載入、草稿、即時驗證、預覽、儲存、版本衝突、匯入匯出);`composables/segmentsMock.ts`(記憶體假後端,可模擬衝突);權限代碼 `NETOPS.segmentPage`、`UI.segmentWrite`、`API.segmentRead/Write`;路由 `/netops/settings/segments`(暫時頁,畫面 SG-3 交 Gemini)。
- 檔案:上列與 `frontend/src/router.ts`、`frontend/src/api/perms.ts`、`frontend/src/pages/settings/Segments.vue`、`frontend/test/segments.test.ts`
- 驗證:`test/segments.test.ts` 10 項;全套見 MR

## 2026-11-17 戰情室 Log 表 IP 名稱單行
- 工作項目:WR 複測(!123 上線後)
- 內容:測試區複測發現有 IP 對照名稱的列高 48px(GIpLabel 在 150px 欄寬時名稱換行),虛擬捲動以固定列高 25 計算位置會偏。`TrafficLogTable.vue` 在表內把 GIpLabel 改為不換行、名稱行高 18px、超出省略;共用元件不動。同時補 `docs/archive/WARROOM-PLAN.md` §7(流暢度改善總結、量測、回歸方法、未處理項目)與 HANDOFF。
- 檔案:`frontend/src/components/warroom/TrafficLogTable.vue`、`docs/archive/WARROOM-PLAN.md`、`docs/HANDOFF.md`
- 驗證:typecheck、`npm test`(251 通過);測試區頁面暫時注入同樣 CSS 量測,13 列有名稱全部 25px。!123 測試區複測:Canvas 2.4 / p95 3.9ms、71 fps、20 秒長任務 0、未降級

## 2026-11-17 戰情室 Log 表虛擬捲動、Log / 事件 / 高風險可收摺、核心避開上下框
- 工作項目:WR 複測後改善(需求方:「Log 表每秒重排仍會卡,改虛擬捲動,並且可以收摺(即時事件也是)」「連線數會被近一小時風險擋住」「近一小時也可以收摺」)
- 內容:測試區複測 Canvas 已降到每幀 1.7ms、文字清晰,但 Log 表每秒更新造成長任務(10 秒 27 次、50–197ms;暫停 Log 表 95 fps)。`TrafficLogTable.vue` 改虛擬捲動(固定列高 25、`table-layout: fixed` + colgroup、只渲染可見列 + 上下 pad 列、只有新進列閃);Log 表、即時事件、高風險統計都可收摺(localStorage `wr-log` / `wr-feed` / `wr-risk`,收摺時內容卸載不更新 DOM);Log 表收摺時 Canvas 往下放大(CSS 變數 `--wr-log-h`),事件欄收摺時右側節點右移。`Live.vue` 以 ResizeObserver 量 AI 框與高風險框高度傳給 Canvas(`topReserve` / `bottomReserve`),寬版面時核心在兩框之間置中、空間不足時縮小,核心區文字依 R 等比縮放,吞吐量 / 連線數儀表數字不再被蓋。
- 檔案:`frontend/src/components/warroom/{TrafficLogTable,EventFeed,RiskPanel,WarroomCanvas}.vue`、`frontend/src/pages/firewall/Live.vue`、`frontend/test/warroom.mount.test.ts`
- 驗證:typecheck、`npm test`(251 通過,新增虛擬捲動 / 收摺 / localStorage 失敗測試)、build;code-reviewer(收摺後 scrollTop、資料變少夾範圍、收摺高度、rAF 防護已修);本機高流量 mock 1080p:長任務 15 秒內 0 次、>50ms 間隔 6 → 0、59 fps、Log 表只渲染 14 列

## 2026-11-17 戰情室文字模糊與 Canvas 字型設定過慢
- 工作項目:WR 複測(需求方:「已知問題字太模糊」)
- 內容:測試區複測發現 Canvas 每幀 21ms,其中 `ctx.font` 每幀 54 次共 20ms:頁面上的 canvas 設定字型會強制整頁樣式重算,Log 表 / 事件欄持續改 DOM 時每次約 5ms;fps 因此降到 27,自動降級到第 2 級(畫布 0.75 倍)使字變糊。另外文字畫在有拖尾的畫布上每幀疊畫、邊緣暈開,且從未處理高 dpr。改法:`WarroomCanvas.vue` 改兩層畫布並 `transferControlToOffscreen`(字型設定不再觸發樣式重算);文字與線條圖示畫在文字層,每幀清空、解析度跟 dpr(上限 2);特效層維持省效能解析度。AI / 高風險框置中位置取整。窄版面門檻 1150 → 1400(測試區 1205px 寬時兩框仍蓋住核心)。
- 檔案:`frontend/src/components/warroom/{WarroomCanvas,AiPanel,RiskPanel,EventFeed}.vue`
- 驗證:typecheck、`npm test`(248 通過)、build;code-reviewer(建議的文字層只嘗試一次已修);本機高流量 mock Canvas 2.4 / p95 3.8ms、未降級,前後截圖文字明顯清晰

## 2026-11-17 戰情室流暢度(A+B+C、高解析省效能、自動降級、窄版面)
- 工作項目:WR 驗收後改善(需求方 2026-11-17 決定全做)
- 內容:量測發現測試區真實流量每幀約 1100 顆粒子、Canvas 繪製 25ms(p95 49ms),且每秒資料更新都重設 Canvas 造成頓一下。`WarroomCanvas.vue`:A 資料更新不再設 `cv.width`,節點依 id 補間移動、粒子依 id 改對應索引,`placed*` 改 `shallowRef`;B 粒子上限 1500 → 400,每秒產生總量上限 80(各連線依比例縮減),粒子光暈改預繪貼圖 + `globalAlpha`,整批只切一次 `lighter`;C 移除全部 `shadowBlur`(改發光貼圖 / 較粗半透明弧),網格改靜態層一次 `drawImage`;高解析:不跟 dpr,畫布超過約 210 萬像素時降解析繪製(4K 約 0.6 倍);自動降級 0–2 級(3 秒平均 < 45 fps 且每幀 > 8ms 或掉幀抖動才升級,避免省電模式誤判;> 57 fps 持續 30 秒降級),等級寫在 canvas `data-degrade`。五個疊在 Canvas 上的框移除 `backdrop-filter`(改較不透明底色)。窄版面(主視覺區 < 1150px,`@container wrmain`):AI 框與高風險框改排右欄、事件欄隱藏(同樣資訊在 Log 表)、右側節點往左讓出標籤寬度。Log 表 / 事件欄:`useWarroom` 畫面用 log 最多每秒更新一次(串流照收,進頁預載立即顯示),高流量下逐筆重繪 200 列表格是第二個瓶頸(暫停 Log 表時 95 fps、不暫停 42 fps)。mock 加 `?mock=1&load=high`(流量 8 倍、log 每 0.1 秒)供回歸量測。依 code review:滑過中的節點依 id 對到新索引;降級只改畫布解析度不重排節點。
- 檔案:`frontend/src/components/warroom/{WarroomCanvas,AiPanel,RiskPanel,EventFeed,LegendPanel,TrafficLogTable}.vue`、`frontend/src/pages/firewall/Live.vue`、`frontend/src/composables/{useWarroom,warroomMock}.ts`
- 驗證:typecheck、`npm test`(248 通過);本機 mock 量測每幀 JS 1080p 8.6 → 2.2ms、4K 8.5 → 3.5ms(畫布 2095×1002),每幀漸層 228 → 20、`shadowBlur` 28 → 0,畫面 88 fps 未降級;高流量 mock(粒子 ≈386):Canvas JS 4.1 / p95 6.3ms、66 fps、15 秒內 >50ms 間隔 49 → 6 次(剩 Log 表每秒重排);build 通過;窄版面截圖確認核心與網段標籤不被遮。測試區真實流量待合併後複測

## 2026-11-14 IP 對照表頁與 PA 畫面顯示名稱(AC3)
- 工作項目:AC3(需求方:這次前端 UI 也由 Claude 完成)
- 內容:`pages/knowledge/IpNames.vue`(搜尋用 POST、清單、單筆編輯對話框、匯入預覽:新增 / 修改 / 刪除 / 有問題分頁,有刪除時再確認;匯出 Excel / CSV、範本);`ui/components/GIpLabel.vue` + `ui/ipLabel.ts`(ui 不依賴應用,名稱由 `main.ts` provide);`GTable` 欄位 `ip: true`;`composables/ipNames.ts`(`api/gateway.ts` 與即時監控串流收 `names`,回應出現但沒有名稱的 IP 移除舊名稱,不存瀏覽器);`TopList` IP 項目附名稱;Log 明細「使用者 / 部門」條件(不寫進網址)與明細對話框名稱;各 PA 頁 IP 欄改 `ip: true`;選單「網通知識 › IP 對照表」。
- 檔案:`frontend/src/{pages/knowledge/IpNames.vue,ui/components/GIpLabel.vue,ui/ipLabel.ts,ui/components/GTable.vue,composables/ipNames.ts,composables/ipNameForm.ts,composables/paLive.ts,api/ipNames.ts,api/gateway.ts,api/pa.ts,api/perms.ts,router.ts,main.ts,components/TopList.vue,components/SliceDrawer.vue,pages/firewall/*.vue}`、`frontend/mock/{ipNames,gateway}.ts`、`frontend/test/ipNames.mount.test.ts`
- 驗證:typecheck、`npm test`、build;`MOCK=admin` 下 1440 / 375 px 無水平捲動、四種風格名稱標籤對比、鍵盤操作(原生按鈕、對話框);沒有新增動畫(reduced-motion 不受影響)

## 2026-11-13 AI 分析與問答顯示 ClickHouse 來源(AC2)
- 工作項目:AC2(需求方:這次前端 UI 也由 Claude 完成)
- 內容:`components/AiAnalysis.vue`:ClickHouse 來源顯示每小時摘要小時數、每天彙總天數、摘要未建好 / 未更新、期間早於最早資料;有較粗的期間時以警告框註明「超過 30 天的資料較粗」與期間。`pages/ai/Ask.vue`:問答的查詢結果改顯示 ClickHouse 欄位(符合筆數、允許 / 阻擋、組合數、範例數、查詢秒數、組合太多不完整、超過保留期限沒有查的期間);整體統計顯示小時 / 天數與較粗提示。`composables/aiChat.ts`:`Evidence` 加 ClickHouse 欄位、`Grain`、`coarseNote()`;`scan` 的 ClickHouse 狀態文字。外部 IP 學習天數上限 30(`components/IpLearning.vue`)。mock 改為 ClickHouse 事件。FTP 來源(正式區 C6 前)的畫面不變。
- 檔案:`frontend/src/components/AiAnalysis.vue`、`frontend/src/pages/ai/Ask.vue`、`frontend/src/composables/aiChat.ts`、`frontend/src/components/IpLearning.vue`、`frontend/mock/ai.ts`、`frontend/test/ai.test.ts`
- 驗證:typecheck、`npm test`、build;mock 下 1440 / 375 px 與鍵盤操作

## 2026-11-13 FTP Log 檔案頁「每日自動同步」卡片(AC1)
- 工作項目:AC1(需求方:這次前端 UI 也由 Claude 完成)
- 內容:新增 `components/DailySyncCard.vue`:今天這一輪的狀態、前一天完成幾類、上次檢查 / 列 FTP 時間、FTP 保留期限內每類型每天的格子(已匯入 / 處理中 / 失敗 / 尚無檔案,含無障礙文字與圖例)、失敗與停止重試提示、未啟用說明;第一欄固定、窄螢幕表格內水平捲動,頁面不溢出。防火牆 › FTP Log 檔案顯示全部類型,AD 網域 › FTP Log 檔案只顯示 AD。`api/ftp.ts` 加 `DailySyncStatus`;`composables/ftpFiles.ts` 加顯示對照與純函式;mock 加 `daily`。
- 檔案:`frontend/src/components/DailySyncCard.vue`、`frontend/src/api/ftp.ts`、`frontend/src/composables/ftpFiles.ts`、`frontend/src/pages/firewall/Files.vue`、`frontend/src/pages/ad/Files.vue`、`frontend/mock/ftp.ts`、`frontend/test/dailySync.mount.test.ts`
- 驗證:`npm run typecheck`、`npm test`、`npm run build`;`MOCK=admin` 桌機與 375 px 亮色檢視(見 MR)

## 2026-11-13 Log 明細查詢接威脅 log、抽屜嚴重度只在威脅類、國家分方向與內部網段(V-b2 驗收 C7 第二輪、C7b)
- 工作項目:V-b2 驗收追加(需求方 2026-11-13 決定)
- 內容:`PA_SEARCH_KEYS` 加 type、threat、severity、srcCountry、dstCountry;Log 明細查詢頁加類型 / 威脅名稱 / 嚴重度 / 來源國家 / 目的國家欄位與威脅結果欄位(最小可用版,樣式交 Gemini),「未套用」提示只留無法套用的條件;`useSlice` 加 `supportsSeverity`(流量類抽屜不顯示嚴重度 chip)、`setSeverity` 只對威脅類;`searchExtraOf` / `topLabelOf`:來源 / 目的國家分方向,PA 國家欄位是網段範圍時顯示「內部網路 10.0.0.0/8」並改帶 src / dst CIDR(`searchQuery.countryRange`)。mock 支援 type=THREAT。
- 檔案:`frontend/src/api/pa.ts`、`frontend/src/composables/searchQuery.ts`、`frontend/src/composables/useSlice.ts`、`frontend/src/components/SliceDrawer.vue`、`frontend/src/pages/firewall/Search.vue`、`frontend/mock/paLog.ts`、`frontend/test/*`
- 驗證:`npm run typecheck`、`npm test`、`npm run build`(見 MR)

## 2026-11-13 C7 第二輪:來源 / 目的 IP 帶入方向、未套用提示保留、時段明細逾時可重試

- 內容:`SearchExtra` 加 `filterSrc` / `filterDst`(抽屜來源 / 目的 IP 改用);`searchQuery.ignoredThreatCond()` 抽成純函式,Log 明細頁進頁時算一次;`slice.get` 可帶 `signal`,`useSlice` 加 45 秒逾時(`SLICE_TIMEOUT_MS`、`SliceTimeoutError`)與 `retryable`。抽屜的一般錯誤區塊目前沒有「重試」按鈕,交 Gemini 依 `retryable` 補(呼叫 `slice.retry()`)。
- 檔案:`composables/useSlice.ts`、`api/slice.ts`、`components/SliceDrawer.vue`、`composables/searchQuery.ts`、`pages/firewall/Search.vue`、`test/viz.test.ts`、`test/viz.mount.test.ts`、`test/searchQuery.test.ts`
- 驗證:`npm run typecheck`、`npm test`、`npm run build`(見 MR)

## 2026-11-13 時段明細抽屜邏輯層:不適用、嚴重度重查、跳 Log 條件、移除 AD 異常(C3–C5、C7–C9)
- 工作項目:V-b1(V-b2 第一輪驗收;Gemini U1–U10 `ba410a4` 的後續)
- 內容:
  - C3 `useSlice.summary`:威脅類的 `bytes` / `sent` / `recv` 為 `null`(API 回 0),抽屜總流量顯示「不適用」、不顯示上傳 / 下載。
  - C4 `useSlice.setSeverity(sev | null)`:威脅類只加 `severity`;流量類切成威脅類並只保留 IP 條件(和摘要 threats 的計算範圍一致);`null` 回到點嚴重度之前的條件,`open()` 新條件時清掉。抽屜的 chip 與「清除篩選」改呼叫它,拿掉前端過濾(Top 10 與明細由後端依嚴重度計算)。
  - C5 `useHeatmap.METRIC_OPTIONS` 移除 `ad`、`metric` 型別改 `PaHeatMetric`;`Heatmap.vue` 拿掉 `visibleMetricOptions` 過濾。`useInsight.InsightView` 已經沒有 `ad`。
  - C7 `openInSearch(extra?: { filterIp, filterApp, filterPort, filterCountry, filterThreat, severity })`(另有 `searchTarget(extra)` 回傳路由):目前條件 + 點選項目寫進 `/firewall/search` query,點 IP 時以點選的 IP 取代來源 / 目的條件;威脅類帶 `type=THREAT`、`threat`、`severity`,`searchLink` 不再只限 TRAFFIC。抽屜拿掉 `(props.slice.openInSearch as …)` 型別轉換,威脅名稱改帶 `filterThreat`(原本從名稱抓 IP 或丟進關鍵字)。Log 明細查詢頁只查 TRAFFIC,收到這三個條件時顯示「未套用」提示(AGENT §5,不靜默忽略)。
  - 抽屜威脅明細的名稱欄 key 由 `threatName` 改 `name`(API.md §4.4 threat 明細欄位是 `name`,原本真實資料這欄會是空的)。
  - 程式碼審查:`useSlice` 內部的 `run` 先同步換掉 `query` 再取消舊工作(連點同一個 chip 取消不會被吞掉);`Search.vue` 的未套用提示改 `computed`。
  - C8 mock `sliceResult`:`type=threat` 的明細列補 `severity`、`name`(依 API 欄位名,不用 `threatName`),並依 `severity` 篩選摘要、排行與明細;`mock/viz.ts` 轉送 `severity`。
  - C9 `viz.mount.test.ts`:`null` 格按 Enter 不發 `select`、年視圖直式座標、AD 異常按鈕 / Tab 不存在;新增抽屜 C3 / C4 / C7 掛載測試;`viz.test.ts` 新增 `summary`、`setSeverity`、`searchTarget` 測試,AD 停用測試改成選項不存在。
- 檔案:`frontend/src/composables/useSlice.ts`、`useHeatmap.ts`、`src/api/slice.ts`、`src/components/SliceDrawer.vue`、`src/pages/firewall/Heatmap.vue`、`Insight.vue`(註解)、`Search.vue`、`mock/fixtures/viz.ts`、`mock/viz.ts`、`test/viz.test.ts`、`test/viz.mount.test.ts`、`docs/archive/VIZ-RULES-DESIGN.md` §6
- 驗證:`npm run typecheck`、`npm test`、`npm run build` 通過(數字見 MR)

## 2026-11-13 前端部署建置失敗:假資料產生器移出 test/、CI 加建置內容檢查
- 工作項目:V-b1 / V-b2 後續(develop pipeline 920 `deploy-web-test` job 2846 失敗,11-11 起前端沒有部署上去)
- 原因:`vite.config.ts` 一定會載入 `mock/gateway.ts`(沒設 MOCK 也載入)→ `mock/viz.ts` → `../test/fixtures/viz/generate.ts`;`frontend/.dockerignore` 排除 `test`,Docker 建置找不到檔案(`UNRESOLVED_IMPORT`)。`check:frontend` 在完整 repo 裡 build,看得到 test/,所以 CI 沒抓到
- 內容:① `test/fixtures/viz/generate.ts` 移到 `mock/fixtures/viz.ts`(內容不變),`mock/viz.ts` 與 `test/viz.test.ts`、`test/viz.mount.test.ts` 改從這裡 import;`.dockerignore` 不變(test 不進映像)。② `deploy/ci-web-build-context.sh`:把 frontend/ 版控內的檔案扣掉 `.dockerignore` 的路徑複製到 `frontend/.build-context/` 再 `npm run build`(套件沿用 `frontend/node_modules`),`check:frontend` 最後執行
- 檔案:`frontend/mock/{viz.ts,fixtures/viz.ts}`、`frontend/test/{viz,viz.mount}.test.ts`、`deploy/ci-web-build-context.sh`、`.gitlab-ci.yml`、`.gitignore`、`docs/{HANDOFF-GEMINI-VIZ,PROJECT-MAP}.md`
- 驗證:`npm run typecheck`、`npm test`(164 通過)、`npm run build`;刪掉 test/ 的副本 `npm ci` + `npm run build` 成功;`ci-web-build-context.sh` 在修正後通過,把 import 改回 `../test/fixtures/...` 時重現同一個 `UNRESOLVED_IMPORT` 而失敗

## 2026-11-12 C5 PA 精準查詢(邏輯層與最小介面)
- 工作項目:C5
- 內容:`api/paQuery.ts`、`composables/usePaQuery.ts`(按鈕權限才呼叫 API、送出 → 每 2 秒輪詢最多 90 秒、429 倒數、rejected / failed)、`components/PaQueryPanel.vue`(即時監控頁的樸素版,正式畫面交 Gemini,HANDOFF-GEMINI-VIZ §10)、`perms.ts` 加 `UI.paLiveQuery`、`API.paQueryRead`;假 Gateway `mock/paQuery.ts` 與 admin 的按鈕權限
- 檔案:`frontend/src/{api/paQuery.ts,api/perms.ts,composables/usePaQuery.ts,components/PaQueryPanel.vue,pages/firewall/Live.vue}`、`frontend/mock/{paQuery,gateway}.ts`、`frontend/test/paQuery.test.ts`
- 審查修正(2026-11-12):冷卻剩餘秒數依時間遞減、歸零後重讀狀態(原本按鈕停用到重新整理);輪詢連續失敗 3 次才放棄;429 倒數結束清掉錯誤;狀態讀取失敗另存 `stateError`,不蓋掉已完成的結果
- 驗證:`vue-tsc`、`npm test`(124 通過);`MOCK=admin` 瀏覽器:即時監控頁送出 Session 查詢,約 3 秒後顯示 6 筆

## 2026-11-12 V-b2 審查修正(Claude)
- 工作項目:V-b2(審查 Gemini 41f7b53;`code-reviewer`)
- 內容:① `GHeatmap`:滑鼠單擊延遲 250ms 才 `select`,雙擊只 `drill`(原本第一下就打開抽屜,遮罩吃掉第二下,雙擊下鑽做不到);年視圖欄位從 `from` 所在週的週起點起算(原本同一欄會跨兩週、最後一欄可能兩格疊在一起);資料換了(刷新、同長度的上一期 / 下一期)就清 tooltip;每格的 label 與 style 在 `placed` 一次算好(hover 不再讓 371 格重算 label);加 Home / End。② `GDrawer`:Esc 也掛在 document(焦點掉回 body 時仍可關)、開著時鎖背景捲動、可聚焦判斷改用 `getClientRects`、點 SVG / 表格列開啟時不把 body 當成觸發元素。③ `useInsight` 加 `canSlice`(和 `useHeatmap` 同一個判斷),`Insight.vue` 改讀它,沒有 Log 明細權限時提示而不是不動;合併重複的 import;Top 10 威脅名稱在 ≤ 640px 縮小左側標籤區。④ `Heatmap.vue`:換粒度 / 期間時清掉選取格。⑤ `components.d.ts` 補 9 個圖表元件(報告 §5 第 2 點)。⑥ 測試:雙擊 / 單擊延遲、年視圖欄位、Home / End、tooltip 清除、抽屜捲動鎖與 document Esc;頁面級測試逾時 15 秒(全套件冷啟動時偶發超過 5 秒)。
- 未改(列為後續):每個圖表元件各自的 `MutationObserver` 與 `esc()` 抽成共用(主題切換時每張圖重畫 2 次);熱力圖格子小於 24px 觸控目標;無權限時熱力圖格子仍可選取但沒有提示;多個無限循環的呼吸光暈沒有暫停機制。
- 檔案:`frontend/src/ui/charts/GHeatmap.vue`、`frontend/src/ui/components/GDrawer.vue`、`frontend/src/composables/useInsight.ts`、`frontend/src/pages/firewall/{Heatmap,Insight}.vue`、`frontend/src/components.d.ts`、`frontend/test/viz.mount.test.ts`
- 驗證:`npm run typecheck`、`npm test`(146 通過)、`npm run build`;`MOCK=admin` 瀏覽器:雙擊下鑽到日視圖、單擊開抽屜、Esc 關閉後焦點回到格子、背景捲動鎖;年視圖 368 格沒有重疊;分析儀表板 375px `scrollWidth` = 375

## 2026-11-12 V-b2 熱力圖、時段明細抽屜、分析儀表板與 9 個圖表元件(Gemini)
- 工作項目:V-b2(`docs/archive/HANDOFF-GEMINI-VIZ.md` §1–§8;VIZ-RULES-DESIGN §3–§6)
- 內容:① `ui/styles/tokens.css`:補齊並調校明亮 / 黑暗 × 玻璃 / 扁平 4 組主題的 `--heat-empty`、`--heat-traffic-1..4`、`--heat-deny-1..4`、`--heat-threat-1..4`、`--heat-ad-1..4`、`--glow-critical`、`--glow-high`、`--badge-hot`、`--badge-cold`,色塊與相鄰背景對比 ≥ 3.4:1、徽章文字對比 ≥ 6.3:1。② `ui/components/GSourceBadge.vue`(⚡ 即時熱資料 / 🧊 歷史冷歸檔 / mixed)、`ui/components/GDrawer.vue`(右側 200ms 滑出、Esc 關閉、Tab 焦點鎖定、關閉後焦點回到觸發鈕)。③ `ui/charts/GHeatmap.vue`:GitHub 風格 CSS Grid 熱力圖(年 53×7 / 月 31×24 / 日 12×24)、`v === null` 斜線底紋區分 `0`、`partial` 缺口標記、鍵盤方向鍵移動焦點與 Enter 選取 / Shift+Enter 下鑽、毛玻璃 tooltip(Top 1 IP 標「約」)、觸控裝置兩段點擊、初次載入與換粒度 stagger ≤ 600ms(`prefers-reduced-motion` 自動停用)。④ `components/SliceDrawer.vue`:熱力圖與儀表板共用的時段明細抽屜,支援冷資料掃描線過場、202 背景工作輪詢與取消、429 忙碌倒數重試、409/404 冷歸檔未提供中性提示並保留熱力圖格彙總、503 danger 錯誤、Top 10 排行與 200 列明細表(C5 前隱藏即時連線查詢鈕)。⑤ 9 個圖表元件(`ui/charts/{GTrendDualAxis,GSankey,GTopBars,GAppShare,GAllowDeny,GSeverityCards,GThreatTimeline,GWorldMap,GTopCompare}.vue`):內部皆透過 `GEChart` 渲染(不頂層 import ECharts),自訂 tooltip HTML 一律跳脫,支援流光 / count-up / 嚴重度呼吸光暈動效與 `prefers-reduced-motion`。⑥ `pages/firewall/{Heatmap,Insight}.vue`:完整熱力圖與分析儀表板頁面(含 AD 指標與 AD Tab 停用標示「AD 階段開放」、日視圖 422 保留期限提示、每個圖表的「看表格」無障礙切換、429 忙碌倒數自動重試、點擊聯動開啟 `SliceDrawer`)。⑦ 元件掛載測試 `test/viz.mount.test.ts` 與測試報告 `docs/archive/test-reports/2026-11-12-viz-b2.md`。
- 檔案:`frontend/src/ui/styles/tokens.css`、`frontend/src/ui/components/{GDrawer,GSourceBadge}.vue`、`frontend/src/ui/charts/{GHeatmap,GTrendDualAxis,GSankey,GTopBars,GAppShare,GAllowDeny,GSeverityCards,GThreatTimeline,GWorldMap,GTopCompare}.vue`、`frontend/src/components/SliceDrawer.vue`、`frontend/src/pages/firewall/{Heatmap,Insight}.vue`、`frontend/test/viz.mount.test.ts`、`docs/PROJECT-MAP.md`、`docs/archive/test-reports/2026-11-12-viz-b2.md`
- 驗證:`npm run typecheck`、`npm test`(21 檔 144 項通過,新增 `viz.mount.test.ts` 9 項)、`npm run build` 通過(ECharts 維持獨立 lazy chunk `echarts-*.js`,未進入首頁 `index-*.js`)

## 2026-11-12 V-b1 熱力圖 / 儀表板前端邏輯層與元件介面
- 工作項目:V-b1(VIZ-RULES-DESIGN §6;決策 D40、D41、V9、V10)
- 內容:① `api/heatmap.ts`、`slice.ts`(200 結果 / 202 工作)、`insight.ts`。② composables:`useHeatmap`(粒度 / 指標 / 日期、下鑽、前後期、AD 停用)、`useSlice`(202 自動輪詢、429 倒數重試、409 學熱 / 冷分界、Log 明細查詢連結、離開時取消)、`useInsight`(今天 / 7 / 30 / 90 天 / 自訂 ≤ 90 天,含今天每 60 秒刷新)、`useChartPick`(圖表點擊 → 時段明細條件,最多 1 天)、`useReducedMotion`、`useLivePaQuery`(C5 前停用)、`vizTime`(台灣時間)。③ 新增相依 `echarts@6.1.0`(鎖版本):`ui/charts/echarts.ts` 按需引入(Line、Bar、Pie、Sankey、Treemap、Map + SVGRenderer)、CSS token 主題、世界地圖;`GEChart.vue` 動態載入(`ui/index.ts` 全域註冊 `charts/G*.vue`,所以不能在頂層 import ECharts),reduced-motion 關動畫、明暗切換重建、點擊正規化 `ChartPick`。④ `ui/charts/viz-types.ts`(全部圖表元件的 props / emits)、樸素版 `GHeatmap`、`GDrawer`、`GSourceBadge`、`tokens.css` 新 token 名稱。⑤ 路由 `firewall/heatmap`、`firewall/insight` 與樸素示範頁、`perms.ts`。⑥ 假資料 `test/fixtures/viz/generate.ts` 與假 Gateway `mock/viz.ts`(各種狀態)。⑦ 世界地圖 `ui/charts/world/`(Natural Earth 1:110m,`scripts/build-world-geo.mjs` 產生,不連 CDN)
- 檔案:`frontend/{package.json,package-lock.json}`、`frontend/src/{api,composables,ui/charts,ui/components,pages/firewall}/`、`frontend/src/{router.ts,components.d.ts,ui/styles/tokens.css}`、`frontend/mock/{viz,gateway}.ts`、`frontend/scripts/build-world-geo.mjs`、`frontend/test/{viz.test.ts,gechart.mount.test.ts,fixtures/viz/generate.ts}`
- 審查修正(`code-reviewer`、`security-auditor` 2026-11-12):`useInsight` 換期間 / 手動 / 自動刷新共用一條請求路徑(舊期間的回應丟棄、換期間先清資料、計時器在 dispose 後不再排程);`GEChart` 動態載入完成前卸載時不建立圖表與觀察器、桑基節點用 id;`useChartPick`:Allow / Deny 用自己的格寬、Top IP 只比對來源、桑基連線用結構化的 source / target、「其他」「未知」不帶條件;`useSlice.isCold` 預設分界改台灣今天 00:00 − 29 天、學到的分界只用當天;`GHeatmap` 格數變少時校正可聚焦格、改用 `data-i` 找按鈕、移除不完整的 grid ARIA;`echarts.ts` 提供 `escapeHtml`(formatter 回傳 HTML 時用)
- 驗證:`vue-tsc`、`npm test`(135 通過)、`vite build`:ECharts 獨立 chunk `echarts-*.js` 905 KB(gzip 303 KB,含世界地圖約 52 KB),只在儀表板頁載入,首頁 `index-*.js` 77 KB(gzip 27 KB);`MOCK=admin` 瀏覽器確認熱力圖、抽屜(409 冷資料提示)、儀表板趨勢圖(暗色主題)

## 2026-11-11 C3:日期區間欄位、顯示 ClickHouse 可查範圍
- 工作項目:C3(ARCHITECTURE D43;需求方 2026-11-11 要求日期改單一區間欄位)
- 內容:新增 `components/DateRangeField.vue`(點欄位開面板:快捷選項今天 / 昨天 / 最近 7、30 天,明細為最近 1 / 24 小時、今天、昨天;手動輸入按「套用」才更新;整個在資料範圍之前的快捷選項停用;面板 Teleport 到 body,避免被卡片的 backdrop-filter 堆疊蓋住;窄螢幕固定在底部;動畫依全域 prefers-reduced-motion 關閉)與 `composables/dateRange.ts`。流量總覽、安全事件、Log 明細改用區間欄位;「已分析 … 天」改成 ClickHouse 可查範圍;期間有一部分超過保留期限、排行還在建立時提示;移除 FTP 文案(FTP 類型的安全事件與 FTP Log 檔案頁照舊)。`api/pa.ts`、`api/paEvents.ts` 型別對齊後端(coverage、partial、topsState;明細上限 30 天)。本機假 Gateway(`mock/`)對齊新回應。
- 審查修正(`code-reviewer` 2026-11-12):面板打開後焦點移到面板內、Tab 在面板內循環、Esc / 套用 / 取消後焦點回到欄位(`aria-haspopup`、只在打開時綁 `aria-controls`);明細頁網址帶條件進來時也載入可查範圍;時間模式的天數上限改用實際經過時間(和明細頁、後端一致);快捷選項的「現在」在打開時更新;只設最早可選日期;面板加最大高度可捲動;面板內捲動不重新定位;明細「已達上限」與「部分超過保留期限」同時顯示。
- 檔案:`frontend/src/{components/DateRangeField.vue,composables/dateRange.ts,api/pa.ts,api/paEvents.ts,pages/firewall/{Dashboard,Events,Search}.vue,router.ts}`、`frontend/mock/{pa,paEvents,paLog}.ts`、`frontend/test/{dateRange,dateRange.mount}.test.ts`
- 驗證:`npm run typecheck`、`npm test`(125 通過);`MOCK=admin npm run dev` 以瀏覽器確認:桌面深色、375px 淺色(面板固定在底部、沒有橫向捲動)、快捷選項套用後重新查詢

## 2026-11-10 R1:即時 log 串流上限提高,前端不修改
- 工作項目:R1(對應 BackendCorrection 同日紀錄)
- 內容:評估 `composables/paLive.ts` 的 `mergeLogs`(最多 500 筆、依 `type:id` 去重)與 `Live.vue`:每個 `logs` 事件(最多 200 筆)只更新一次 `shallowRef`,每秒 100+ 筆不需改動;未修改任何前端檔案。
- 檔案:無
- 驗證:合併部署後在測試區頁面實測是否卡頓(見 MR 重驗步驟)

## 2026-11-10 R1:威脅類即時 log 新增「來源 Port」欄
- 工作項目:R1(驗收報告 `docs/archive/test-reports/2026-11-10-pa-live-uat.md` §3.6、§7-3)
- 內容:`Live.vue` 威脅、URL 過濾、資料過濾、WildFire 的即時 log 表格在「目的」後新增「來源 Port」欄(手機寬度隱藏,同「規則」欄做法);缺值或 0 顯示「—」(PA 的 HTTP Payload 還沒加 `sport` 變數時)。TRAFFIC 欄位不變。
- 檔案:`frontend/src/pages/firewall/Live.vue`、`frontend/test/live.mount.test.ts`
- 驗證:`npm run typecheck`、`npm test`(116 通過,新增來源 Port 欄測試)、`npm run build`

## 2026-11-10 R1:即時監控驗收修正(排行切換、log 暫停、介面流量、URL 類別、串流 401)
- 工作項目:R1(驗收報告 `docs/archive/test-reports/2026-11-10-pa-live-uat.md` §4.1、§4.4-1、§4.4-3、§4.4-4、§7-5)
- 內容:① `Live.vue` 兩處 `<template #extra>` 改 `#actions`(`GCard` 沒有 `extra` 插槽),即時排行的「類型」下拉、「5 / 15 / 60 分鐘」切換與即時 log 的「暫停 / 繼續」才會顯示。② 介面流量:新增 `interfaceView()`,輪詢暫停時顯示「停止更新(輪詢暫停,介面計數已清除)」,快照過期時顯示「停止更新(沒有 60 秒內的資料)」,不再顯示最後一輪的值、也不會整張卡片消失;輪詢沒開又沒資料才不顯示。③ URL 過濾的即時 log 不顯示「名稱」欄(URL Filtering 的 threatid 固定 9999,只會顯示 `9999(9999)`),改顯示「URL 類別」(`category`,收集器已寫入;只改前端欄位,API 不變)。④ 串流重連 401:`EventSource` 不經 web-kit,登入逾時不會自己換發;探測到 401 時先呼叫 web-kit `refreshSession()`(`api/gateway.ts` 轉出,web-kit 不用改),成功立即重連,失敗 `redirectToLogin()`;連線成功前只換發一次,之後仍 401 照一般錯誤 10 秒起退避;非 401 才呼叫 `snapshot` 更新設備狀態(原本與探測同時送)。⑤ 測試:新增 devDependencies `@vue/test-utils` 2.5.1、`happy-dom` 21.0.4(掛載元件需要 DOM;只用在測試,不進建置);`test/live.mount.test.ts` 掛載即時監控頁(API、EventSource 用假資料)檢查排行切換與暫停鈕真的有渲染、接收未啟用時排行與 log 的說明文字、輪詢暫停的介面流量、URL 類別欄;`test/slots.test.ts` 解析全部 `.vue`,檢查對共用元件用的 `<template #名稱>` 都是該元件宣告的插槽;`test/paLiveStream.test.ts` 測 401 換發、換發失敗導向登入、換發後仍 401 不無限重連、換發等待中換類型不殘留重連、429 不換發,與 `interfaceView`;使用者換類型或篩選時也重設換發旗標。
- 檔案:`frontend/src/{pages/firewall/Live.vue,composables/paLive.ts,api/gateway.ts}`、`frontend/test/{live.mount,slots,paLiveStream}.test.ts`、`frontend/package.json`、`frontend/package-lock.json`
- 驗證:`npm run typecheck`、`npm test`(18 檔 115 個通過,原 98)、`npm run build` 通過;把 `#actions` 暫時改回 `#extra` 時掛載測試 2 個、插槽檢查 1 個失敗(列出 `Live.vue:381`、`:414`)

## 2026-11-09 R1:即時監控驗收修正與測試區收集器開關
- 工作項目:R1(驗收報告 `docs/archive/test-reports/2026-11-09-a1-r1-uat.md` §4.4、§6-5、§7.4;需求方 2026-11-09 決定)
- 內容:① 頁首「收集器」區分開顯示輪詢(輪詢中 / 輪詢失敗 / 輪詢暫停 / 輪詢未啟用 / 停止更新)與接收(接收中 / 接收暫停 / 接收未啟用 / 停止更新),並說明設備狀態來自輪詢、排行與即時 log 來自接收端點。② 接收未啟用或暫停時,排行與即時 log 寫「接收端點未啟用,沒有 log 來源」/「接收已暫停…」,不再寫「收集器有在運作,這段期間沒有收到這種 log」。③ 設備狀態上方顯示「設備狀態最後更新」(快照 `time` 最新者)。④ 串流非 200 時用 `fetch` 查狀態碼(立即中斷):429 顯示「串流連線數已達上限,請關閉其他即時監控分頁」並以 30 秒起倍增到 5 分鐘重試,404 `ROUTE_NOT_FOUND` 顯示「功能尚未啟用(路由未發佈)」,其他 10 秒起倍增到 2 分鐘;收到 `open` 歸零。⑤ `describeError` 遇 `ROUTE_NOT_FOUND` 一律顯示「功能尚未啟用(路由未發佈)」(AI、知識庫等全站)。⑥ 測試區開關:有 `UI.paLiveManage` 且 `control.available` 時顯示「輪詢:開啟 / 停用」「接收:開啟 / 停用」;總開關關閉的那一個停用並說明原因;顯示最後操作人與時間。⑦ 假 Gateway:`MOCK_PA_LIVE=poll-only`(測試區現況)、開關 API、`MOCK_PA_LIVE_STREAM=busy|no-route`。
- 檔案:`frontend/src/{api/{paLive,gateway,perms}.ts,composables/paLive.ts,pages/firewall/Live.vue}`、`frontend/mock/{paLive,gateway}.ts`、`frontend/test/{paLive,gateway}.test.ts`
- 驗證:見 MR 描述;`MOCK=admin MOCK_PA_LIVE=poll-only` 瀏覽器確認頁首狀態、暫停輪詢後 KPI 停止更新與文案;`MOCK=viewer MOCK_PA_LIVE_STREAM=busy` 確認 429 訊息、沒有按鈕、14 秒內只有 1 次串流 + 1 次探測

## 2026-11-09 A1-frontend:移除翻譯與「請 AI 記錄」(決定不搬)
- 工作項目:A1(`feature/a1-ai-frontend`;需求方 2026-11-09 依 `docs/archive/AI-FEATURE-INVENTORY.md` 決定翻譯(#5)與整理筆記(#6)不搬,ARCHITECTURE D25)
- 內容:合併 `feature/a1-ai-api`(後端已拿掉 `/ai/translations`、`/ai/notes`)後,前端拿掉 `components/TranslateBox.vue`(問答與 AI 分析下方的翻譯)、問答頁的「記錄到知識庫」按鈕與「請記錄:…」判斷(`NOTE_RE`、`record()`、筆記結果的顯示)、由連結帶入時的「請確認」提示(原本只為防止連結誘導寫入知識庫)、`api/ai.ts` 的 `translate`、`note`、`TRANSLATE_LANGS`;假 Gateway 拿掉兩支 API。問答頁改提示「要補充環境資訊,請到知識庫新增筆記」。權限代碼不變(問答頁原本用的 `UI.kbWrite` 是知識庫頁既有的按鈕代碼)。
- 檔案:`frontend/src/{api/ai.ts,composables/aiChat.ts,components/{AiAnalysis,TranslateBox(刪除)}.vue,pages/ai/Ask.vue}`、`frontend/mock/ai.ts`、`frontend/test/ai.test.ts`、`docs/Gherkin/{ui/ai.feature,README.md}`、`docs/UI-GUIDE.md`
- 驗證:`npm run typecheck`、`npm test`(78 項通過;移除前 79 項,拿掉「請記錄」判斷 1 項)、`npm run build`

## 2026-11-05 A1-frontend 審查修正
- 工作項目:A1(第 3 批;`code-reviewer`、`security-auditor` 審查後)
- 內容:① AI 回答(`AiMarkdown` → `renderMarkdown(text, { ai: true })`):不同網域的連結改成「文字(網址)」純文字、不顯示圖片(模型可能被 log / RDAP 內容誘導出釣魚連結;圖片會自動帶 Cookie 發 GET);知識庫筆記不變。② 由連結(`?q=`)帶入的問題,第一次送出一律當成問題,不因「請記錄」字樣改寫入知識庫,並提示「問題由連結帶入」。③ 串流沒收到 `done` 就結束時丟 `NETOPS_STREAM_INCOMPLETE`(保留已收到的內容並標示不完整;舊版當成完成);結束或丟錯時 `reader.cancel()`;最後一段沒有結尾空行也處理。④ 停止時標示「已停止,回答不完整」,不放進之後的對話紀錄;「看原始紀錄」用送出那一題的期間。⑤ `IpLearning` 輪詢:卸載後不再排程,只有最新一次查詢可以排下一輪(不會重複輪詢);天數與筆數送出前限制範圍。⑥ 知識庫:語意搜尋等全部回應取回後才更新畫面(連續查詢不互相覆蓋),新增 / 修改 / 刪除後也更新匯整檔資訊;勾選語意搜尋改用 `watch`;向量庫同步中每 3 秒查狀態直到結束,離開頁面時清除。⑦ 權限:記錄到知識庫用按鈕代碼 `UI.kbWrite`(同知識庫頁);安全事件頁點 IP 改檢查 `UI.paAskUse`。⑧ 無障礙:對話列表 `aria-live`、狀態 `role="status"`、輸入框加標籤。
- 檔案:`frontend/src/{api/ai.ts,composables/{markdown,aiChat}.ts,components/{AiMarkdown,AiAnalysis,IpLearning}.vue,pages/ai/Ask.vue,pages/knowledge/Knowledge.vue,pages/firewall/Events.vue}`、`frontend/mock/ai.ts`、`frontend/test/ai.test.ts`、`docs/Gherkin/ui/ai.feature`
- 驗證:`npm run typecheck`、`npm test`(79 項通過,新增 2 項)、`npm run build`;`MOCK=admin` 瀏覽器確認:連結帶入「請記錄:…」送出後走問答、沒有寫入;外部連結變純文字、同網域連結可點、圖片拿掉
- 未改:SPA 內登出再換人登入時,模組層級的對話會保留(web-kit 登出是整頁導向入口網,目前不會發生;之後若改成不重新載入要清掉)

## 2026-11-05 A1-frontend:AI 問答、AI 分析、翻譯、知識庫 AI 功能
- 工作項目:A1(第 3 批 `feature/a1-ai-frontend`,從第 2 批開出)
- 內容:舊版 AI 畫面搬進新版(ARCHITECTURE D23):① `pages/ai/Ask.vue`(PA `/firewall/ask`、AD `/ad/ask` 共用;由舊版 `src/views/PaAsk.vue` 搬移):SSE 串流顯示查詢進度、查到的資料、PA 其他 log、AD 事件、參考的知識庫筆記與回答;追問、停止、清除、複製、翻譯、看原始紀錄(帶條件到明細查詢)、範例問題;有 `netops.kb.write` 可「記錄到知識庫」(或輸入「請記錄:…」);對話放在模組層級的 reactive(`composables/aiChat.ts`,切頁回來還在,重新整理清空,不存 localStorage)。② `components/AiAnalysis.vue`:流量總覽的「AI 分析」對話框(按鈕權限 `netops.pa-dashboard.ai`)。③ `components/TranslateBox.vue`、`AiMarkdown.vue`(一律經 DOMPurify)。④ 知識庫頁:語意搜尋(勾選後依相近度排序、顯示相近度)、向量庫狀態(只搜尋不同步時註明;開啟同步時有「立即同步」)、外部 IP 自動學習對話框(`components/IpLearning.vue`,執行中每 2 秒查狀態,完成後重新整理清單)。⑤ `api/ai.ts`:POST SSE 以 `fetch` 讀串流,帶 Cookie 與 CSRF、不帶 Bearer,401 先 Refresh;串流開始前的錯誤是 `ApiError`,`error` 事件是 `AiStreamError`。⑥ 移除連到舊版 NetOps 的連結(`config/links.ts` 只剩 Veeam):選單的「AI 問答(舊版)」改成新版頁面;安全事件頁點 IP 改到新版 AI 問答(沒有 AI 問答權限時不可點)。⑦ `api/perms.ts`:`NETOPS.paAsk` / `adAsk`、`UI.paAskUse` / `adAskUse` / `paDashboardAi`、`API.aiUse`。⑧ 假 Gateway `mock/ai.ts`(`MOCK=admin`):固定的 SSE 事件、翻譯、整理筆記、向量庫狀態、外部 IP 學習。
- 與舊版不同:對話紀錄只送最近 20 則(後端只用最近 6 則);AI 回答與知識庫一樣用 `composables/markdown.ts` 清理(連結另開分頁、外部圖片拿掉);深入思考改成 GCheckbox;日期改兩個 `datetime-local`;服務資訊不再寫死主機位址(舊版畫面寫 10.10.130.45)。
- 檔案:`frontend/src/{api/ai.ts,api/perms.ts,composables/aiChat.ts,components/{AiMarkdown,AiAnalysis,TranslateBox,IpLearning}.vue,pages/ai/{Ask,PaAsk,AdAsk}.vue,pages/firewall/{Dashboard,Events}.vue,pages/knowledge/Knowledge.vue,router.ts,config/links.ts}`、`frontend/mock/{ai,gateway,types}.ts`、`frontend/test/{ai,links}.test.ts`、`docs/Gherkin/ui/{ai,navigation}.feature`、`docs/UI-GUIDE.md`
- 驗證:`npm run typecheck`、`npm test`(13 檔 77 項通過,新增 10 項)、`npm run build`;以 `MOCK=admin` 本機假 Gateway 在瀏覽器確認:AI 問答串流顯示(查到的資料、掃描逾時資料不完整、其他 log、知識庫、Markdown 表格、惡意 `onerror` 已清掉)、翻譯、流量總覽 AI 分析(摘要讀不到的提示)、外部 IP 學習輪詢完成。經 Gateway 的實際串流待測試區驗收
## 2026-11-05 R1 即時監控頁(防火牆群組最上方)
- 工作項目:R1
- 內容:新增 `/firewall/live`「即時監控」(選單 `netops.pa-live.read`,API `netops.pa-realtime.read`;`deploy/gateway-rbac.yaml` 登記節點 sort 5 並加入 `netops-admin`、`netops-viewer`)。設備狀態(Session、管理 / 資料平面 CPU、整體流量、介面流量;快照過期顯示「停止更新」)、最近 1 小時趨勢、即時排行(類型 × 5 / 15 / 60 分鐘)、即時 log(EventSource 串流、類型切換、IP / Port / Action 篩選、暫停、最多 500 筆、標示 Redis 最早時間並連到 Log 明細查詢)。收集器停止、未啟用、Redis 連不上時頁首明確提示,排行與 log 標示「不是即時的」(AGENT §5)。串流非 200 時改用一般 API 檢查登入並 10 秒後重連,串流斷線期間每 10 秒輪詢快照。假 Gateway `mock/paLive.ts`(`MOCK_PA_LIVE=stopped|disabled|unavailable`)。
- 檔案:`frontend/src/pages/firewall/Live.vue`、`frontend/src/api/paLive.ts`、`frontend/src/composables/paLive.ts`、`frontend/src/router.ts`、`frontend/src/api/perms.ts`、`frontend/src/ui/icons.ts`、`frontend/mock/{paLive,gateway}.ts`、`frontend/test/paLive.test.ts`、`deploy/gateway-rbac.yaml`
- 依 `code-reviewer` 審查修正:預載 log 接在串流之後(不打亂順序)、切換類型時丟棄舊請求、處理 SSE `degraded`、串流卡住或快照 API 失敗時不顯示舊數字。`security-auditor` 因額度中斷未完成(見 MR)。
- 驗證:`npm run typecheck`、`npm test`(72 passed)、`npm run build`;內建瀏覽器以假 Gateway 檢查正常與 `stopped` 狀態(API 皆 200、停止時不顯示舊數字)

## 2026-11-05 D1 驗收修正:FTP 勾選、AD 清單改手動、導回時不回報錯誤
- 工作項目:D1(驗收報告 `docs/archive/test-reports/2026-11-05-d1-uat-pending.md` §3.1、§4.2、§4.4)
- 內容:① PA「FTP Log 檔案」:後端只分析 TRAFFIC 目錄直屬(`path === logDir`)與各類型目錄的檔案,其他目錄(例如 `FTP_LOG_DIR` 之外的 `/my-data`)勾了一定被略過。選改動最小的做法:**這些目錄不顯示勾選框與全選 / 分析 / 刪除列**,改顯示「這個目錄的檔案只能瀏覽,不能分析」與 TRAFFIC 目錄(`ftpFiles.ts` `analyzableDir`;API 不變)。略過時的 toast 也寫明 TRAFFIC 目錄。② AD「FTP Log 檔案」:依需求方決定,載入時只查 `GET /ftp/ad/status`,不送 `POST /ftp/ad/listings`;有 `netops.ad-files.manage` 的人按「列出 FTP 資料夾」才送出,沒有的人看不到按鈕(改顯示「重新整理」只更新同步狀態);同步 / 匯入結束時只在已列過清單時才重新列出。③ 未登入或沒有應用權限時,守衛 `return false` 中止第一次導覽,`router.isReady()` 以不帶訊息的 NavigationFailure 拒絕,`App.vue` 的 `.finally()` 讓它變成未處理的 Promise 拒絕,被 web-kit 監控回報成 `netops-web` 錯誤(正式建置堆疊對到 vue-router 的 `createRouterError`)。改成導覽中止時吞掉並維持載入畫面(`guard.ts` `isLeavingNavigation`),其他錯誤照常回報。
- 檔案:`frontend/src/pages/firewall/Files.vue`、`frontend/src/pages/ad/Files.vue`、`frontend/src/composables/{ftpFiles,guard}.ts`、`frontend/src/App.vue`、`frontend/test/{ftpFiles,guard}.test.ts`、`docs/Gherkin/{ftp/*,ui/navigation}.feature`
- 驗證:`npm run typecheck`、`npm test`(12 檔 67 項通過,新增 4 項)、`npm run build`;畫面未在瀏覽器實測(合併後於測試區重驗,見 HANDOFF「2026-11-05」)

## 2026-11-04 D1:前端 SPA 映像與發佈腳本
- 工作項目:D1
- 內容:新增 `frontend/Dockerfile`、`frontend/publish.sh`、`.dockerignore`(同 GigaItApp、giga-Portal):建置 `dist` 後以一次性容器發佈到 Gateway 的 `gw_www`,`/srv/www/netops/current` symlink 原子切換、保留 5 版、可回滾;`publish.sh` 只接受 `netops`,不會動到其他系統的目錄。版本名稱(commit SHA)同時作為 web-kit 監控回報的 `VITE_RELEASE`。畫面程式沒有修改。
- 檔案:`frontend/Dockerfile`、`frontend/publish.sh`、`frontend/.dockerignore`
- 驗證:見 MR 描述

## 2026-11-03 F1 第 3 批:收尾
- 工作項目:F1
- 內容:所有頁面改寫完成,移除 `frontend/` 內的過渡程式:佔位頁 `pages/WipPage.vue`、`components/PingCard.vue`、`api/netops.ts`(`/api/netops/ping` 只在佔位頁用)、路由的 `wip()` 與假 Gateway 的 ping。舊版 `src/`、`server/`、根目錄的 Element Plus / Tailwind 依 D12、D18 暫不刪(見 UI-GUIDE §4)。
- 檔案:`frontend/src/router.ts`、`frontend/mock/gateway.ts`、`docs/UI-GUIDE.md`
- 驗證:見 MR 描述

## 2026-11-03 F1 第 2 批:知識庫
- 工作項目:F1
- 內容:改寫知識庫,串接 docs/API.md §7(後端 B2-kb !10)。筆記查詢(後端分頁)、閱讀、下載 .md、匯整檔預覽與下載;有 `netops.kb-page.write` 可新增、修改、刪除(對話框,標題 300 字、內容 20,000 字、IP 30 個、標籤 10 個)。Markdown 以 `marked` 轉換後一律經 `DOMPurify`(`composables/markdown.ts`;連結另開分頁並加 rel,禁 style / form / iframe;AGENT.md §7.4)。新增相依 `marked`、`dompurify`(版本同舊版,AGENT.md §7.4 要求 DOMPurify)。不改寫(D17):語意搜尋、向量同步、外部 IP 自動學習、在 AI 問答請 AI 記錄 → 連到舊版。假 API `mock/kb.ts`(含惡意 HTML 範例)。
- 檔案:`frontend/src/pages/knowledge/Knowledge.vue`、`frontend/src/api/kb.ts`、`frontend/src/composables/markdown.ts`、`frontend/src/config/links.ts`、`frontend/mock/kb.ts`、`frontend/package.json`
- 驗證:見 MR 描述

## 2026-11-03 F1 第 2 批:Log 明細查詢(PA、AD)
- 工作項目:F1
- 內容:改寫防火牆與 AD 的 Log 明細查詢。AD 串接 docs/API.md §6.2(後端分頁、匯出由後端產生,期間最長 31 天);PA 照 §4.3 改工作模式(送出 → 進度 → 分頁讀結果、停止 = 取消工作、匯出;期間最長 31 天、Port 格式檢查、stopReason 含 closed / error),串接後端 B2-logs(!11);本機 `MOCK` 模式用 `mock/paLog.ts`。網址條件只收白名單與格式正確的值(`composables/searchQuery.ts`),時間接受 `YYYY-MM-DD`(整天)、`YYYY-MM-DDTHH:mm` 與舊版 `YYYY/MM/DD HH:mm`,送 API 時轉 ISO 8601 含時區。展開列改對話框。下載改共用 `api/gateway.ts` 的 `download()`(fetch Blob、帶 CSRF、不帶 Bearer)。
- 檔案:`frontend/src/pages/{firewall,ad}/Search.vue`、`frontend/src/api/{ad,pa,gateway}.ts`、`frontend/src/composables/searchQuery.ts`、`frontend/mock/{ad,paLog,types,gateway}.ts`、`frontend/src/router.ts`
- 驗證:見 MR 描述

## 2026-11-03 F1 第 2 批:流量總覽
- 工作項目:F1
- 內容:改寫防火牆流量總覽,串接 docs/API.md §4.1。KPI(允許 / 阻擋可點)、每小時連線數 / 流量改新元件 `ui/charts/GStackedBars.vue`(允許 / 阻擋堆疊、點長條帶該小時到明細查詢、鍵盤可操作)、流量排行(次數 / 流量切換)、資料外流與 AI 應用、阻擋與風險、動作分布、連線結束原因、疑似掃描。排行點選條件抽成 `composables/paDashboard.ts`(同舊版)。明細查詢的時間條件改為 `YYYY-MM-DDTHH:mm`。AI 分析不改寫(D17),按鈕另開舊版流量總覽。新增沒有資料 / 結果不完整提示。假 API `mock/pa.ts`。
- 檔案:`frontend/src/pages/firewall/Dashboard.vue`、`frontend/src/api/pa.ts`、`frontend/src/composables/paDashboard.ts`、`frontend/src/ui/charts/GStackedBars.vue`、`frontend/src/config/links.ts`、`frontend/mock/pa.ts`、`frontend/src/router.ts`
- 驗證:見 MR 描述

## 2026-11-03 F1 第 2 批:安全事件
- 工作項目:F1
- 內容:改寫防火牆安全事件,串接 docs/API.md §4.2。log 類型改 `GSegmented`(`?type=` 記住目前類型)、期間兩個日期欄位(預設該類型最新一天、最長 92 天)、KPI(壞值標紅)、每小時事件數改 `GAreaChart`、排行改共用元件 `components/TopList.vue`。點含 IP 的排行另開舊版 AI 問答並帶入問題(`config/links.ts` 的 `legacyAskUrl`;D17、D18)。新增結果不完整提示(分析中、摘要讀不到、分析失敗)。假 API `mock/paEvents.ts`。
- 檔案:`frontend/src/pages/firewall/Events.vue`、`frontend/src/api/paEvents.ts`、`frontend/src/components/TopList.vue`、`frontend/src/config/links.ts`、`frontend/mock/paEvents.ts`、`frontend/src/router.ts`
- 驗證:見 MR 描述

## 2026-11-03 F1 第 2 批:AD 事件總覽
- 工作項目:F1
- 內容:改寫 AD 事件總覽,串接 docs/API.md §6.1。期間改兩個日期欄位(預設最新一天、最長 92 天);KPI 改 `GStatCard`(點選帶條件到明細查詢,需 `netops.ad-search.read`);帳號與特權異動(新帳號隨即加入特權群組的提醒)、特權登入、需要注意的事件、事件排行、登入失敗的帳號 / IP / 原因。新增資料不完整提示:期間天數多於已匯入天數、上次同步失敗。「從 FTP 同步」依 `netops.ad-files.manage` 顯示,完成後自動更新。假 API `mock/ad.ts`。
- 檔案:`frontend/src/pages/ad/Events.vue`、`frontend/src/api/ad.ts`、`frontend/src/composables/{dates,adEvents}.ts`、`frontend/mock/ad.ts`、`frontend/src/router.ts`
- 驗證:見 MR 描述

## 2026-11-03 F1 第 2 批:FTP Log 檔案(PA、AD)
- 工作項目:F1
- 內容:改寫防火牆與 AD 的「FTP Log 檔案」頁,串接 docs/API.md §5.1、§5.2(後端 B2-pa、B2-ad 已上線)。PA:log 類型目錄切換、FTP 路徑、日期分組(前一天 / 後一天)、檔名與狀態篩選、分析進度(TRAFFIC 與其他類型)、同步、分析 / 重新分析選取、取消、刪除分析結果;同步失敗時顯示 `lastSyncError`。AD:清單改工作模式(`composables/useJob.ts`,離開頁面取消工作)、同步、重新匯入選取(一次最多 60 天)、刪除匯入結果、Security 空檔提醒、每日檔案明細改對話框。寫入按鈕依 `netops.pa-files.manage` / `netops.ad-files.manage` 顯示。假 API 在 `mock/ftp.ts`。`base.css` 新增 `.c-success`、`.c-warning`、`.c-danger` 文字色。
- 檔案:`frontend/src/pages/firewall/Files.vue`、`frontend/src/pages/ad/Files.vue`、`frontend/src/api/{ftp,jobs,format}.ts`、`frontend/src/composables/{useJob,ftpFiles}.ts`、`frontend/mock/`、`frontend/src/router.ts`、`frontend/src/ui/styles/base.css`
- 驗證:見 MR 描述

## 2026-11-03 F1 第 1 批:前端框架
- 工作項目:F1
- 內容:新增 `frontend/`(netops-web)。`src/ui/`(不含 `GHero`)、外框、選單、風格切換由入口網 giga-Portal 複製,路由守衛與 API 包裝比照 GigaItApp;`tokens.css` 換成工程藍(UI-GUIDE §2),元件不動。選單依 ARCHITECTURE §5 權限顯示,頁面先佔位;舊版 AI 問答與 Veeam 改一般連結(D11、D18)。沒有 `netops.app.access` 導回 `/?denied=netops`;`netops.ping.read` 時佔位頁顯示 `/api/netops/ping` 結果。gw.app 在 D1 才登記 netops,登記前以 `netops.app.access` 推導本系統。本機假 Gateway `mock/gateway.ts`(`MOCK=admin|viewer|noapp|anon`)只在 dev 啟用。CI 加 `check:frontend`(只檢查不部署)。
- 檔案:`frontend/`、`.gitlab-ci.yml`、`docs/UI-GUIDE.md`、`docs/IMPL-PLAN.md`、`docs/HANDOFF.md`、`docs/PROJECT-MAP.md`
- 驗證:`cd frontend && npm run typecheck && npm test && npm run build` 通過(4 檔 25 項);瀏覽器以 `MOCK=admin` 檢查玻璃 / 扁平 × 明亮 / 黑暗 × 1440px / 375px,文字對比最低 5.05:1、無水平捲動;`MOCK=viewer` 看到全部唯讀頁;`MOCK=noapp` 導回 `/?denied=netops`
- 審查:`code-reviewer`(連結排序與顯示條件、守衛抽成 `composables/guard.ts` 並補測試、移除未用的 `usePaged`)、`security-auditor`(無 Critical / High;Registry 走 HTTP、`GAppSwitcher` 未檢查 `basePath` 屬跨專案,另行回報)已修正或列入回報
