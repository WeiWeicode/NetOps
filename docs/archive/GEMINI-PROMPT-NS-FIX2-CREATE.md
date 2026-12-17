# Gemini 提示詞:NAS 第二次驗收修正 + 「建立」檔案 log 與危險檔案提示

> 專案:`D:\檔案分享\程式碼\GigaNexusAI\NetOps`。先讀 `AGENT.md`(AI 分工、測試報告格式、機密規則)。
> 依據:`docs/archive/test-reports/2026-12-16-nas-insight-acceptance.md`(以下稱「驗收報告」)§4、§5;`docs/archive/test-reports/2026-12-16-ns-11-acceptance.md` §3 P1。
> 需求方 2026-12-16 決定照做,不要重新討論;遇到本文沒寫到、要需求方決定的事,停下來寫進回報。

## 0. 開工與分支

1. `git status` 必須乾淨;有未提交變更就停下回報,不要 stash / reset。
2. `git remote -v` 確認 `origin` 指向 `10.10.130.123`(GitLab)。
3. 兩個 MR,分支堆疊:
   - **MR-A 修正**:`git fetch origin && git switch -c fix/nas-acceptance-2 origin/develop`
   - **MR-B 建立 log**:做完 MR-A 後,從 `fix/nas-acceptance-2` 開 `feature/nas-file-create`。MR-B 描述第一行寫「依賴 MR-A,合併順序 A → B」。
4. 只推工作分支到 `origin` 與 `github`;不推 develop / main、不 force push、不合併 MR。

## 1. MR-A:修正(驗收報告 §5 第 1–4 項)

### A1(高,最優先)接收端限速丟 log(NS-11 P1)

現況:`backend/src/nas-receiver/server.ts` 約 384 行,超過 `NAS_MAX_MESSAGES_PER_CONN_PER_SEC`(預設 800,`nas-receiver/config.ts:46`)或全域上限就**直接丟棄**。測試區已丟 3,986 筆,發生在大量刪除時——正是勒索軟體會發生的情境。

要求:
- **白名單主機(已設定的 NAS 來源)超過速率時改成背壓**:暫停讀該 socket(`socket.pause()`),等 token 回補或 Redis 進行中寫入降下來再 `resume()`,不丟棄。DSM 用 TCP,暫停讀取會讓 NAS 端緩衝等待,這是預期行為。
- 非白名單來源維持現行限速丟棄(防偽造灌爆)。
- 背壓時間過長(例如單次暫停超過 30 秒,做成設定值)才退回丟棄,並記 `droppedBackpressureTimeout` 類別的主機丟棄。
- 記憶體保護不能拿掉:`inflightRedis` 硬上限仍有效,但白名單主機碰到時也優先暫停讀取而不是丟。
- `/v1/nas/status` 主機層級多回傳「目前是否暫停中、累計暫停秒數」,總覽丟棄警示照舊。
- **有丟棄的時段**:涵蓋該時段的 `findings`、`insight`、事件查詢回 `dataComplete: false`,原因寫「接收端於 HH:mm–HH:mm 丟棄 N 筆」(台北時間)。只要用現有主機丟棄紀錄(最後丟棄時間)能判斷就好;做不到精確時段就以「最後丟棄時間落在查詢區間內」判斷,並在測試報告說明限制。
- 測試:單元測試模擬單連線 2,000 筆/秒持續 3 秒,白名單主機 0 丟棄、全數進 Redis;非白名單照舊丟棄;暫停逾時的退回行為。
- **這是敏感變更(接收端行為),合併前要 Claude 審查**;MR 描述寫明。

### A2(中)AI 摘要時間錯 8 小時(驗收報告 P3)

- `backend/src/modules/ai/core/nas-explain.ts:234`、`:278`(以及同檔其他放時間進提示詞的地方)把 UTC ISO 原樣送進提示詞。
- 改成一律轉台北時間 `YYYY-MM-DD HH:mm(台北時間)`;提示詞開頭說明「以下時間皆為台北時間」。單筆「AI 分析此發現」與總覽摘要都要改。
- 測試:攔截送往 LLM 的請求,`firstAt = 2026-12-16T03:40:00Z` 時內容出現 `11:40`、不出現 `03:40` 與 `Z` 結尾的 ISO 字串。

### A3(中)Top 10 部門全部「未對應」(驗收報告 P2)

- `backend/src/modules/nas/correlation.ts:219` `loadAdDirectory` 直接用 `listAllActiveObjects()` 原始列,沒有經過 `backend/src/modules/ad-directory/core/nana-enrich.ts:142` 的 NaNa 補值。
- 改成和 AD 網域物件 API 同一支補值函式(不要複製邏輯);補值結果一樣即時查、不快取姓名(D50 ①)。
- 測試:AD 無部門、NaNa 有部門的帳號,分析儀表板部門排行與人名徽章顯示 NaNa 的部門與姓名;NaNa 讀取失敗時降級為工號,`incompleteReasons` 標示,不回 5xx。

### A4(低)全域丟棄定義不一致、設定頁內部代號(驗收報告 P4、P5)

- 總覽與分析儀表板的「全域丟棄」用同一個函式算;TLS 握手失敗(`tlsError`)另列「連線錯誤」,**不算進 log 丟棄**。
- `backend/src/modules/nas/rules.ts` 規則目錄的 `missingSampleNote` / `whenConfiguredNote` 等使用者看得到的文字移除 `NQ*`、`D*` 等內部代號,改成白話(例如「需求方決定不收集」)。加一個測試:規則目錄所有對外文字不含 `/\bNQ\d+|\bD\d+\b/`。

### MR-A 不做的

- 選單名稱不會由 `rbac-test` 套用(驗收報告 P1)是 Gateway 的設計,不改程式;寫進回報「要寫進文件的變更」即可,文件由 Claude 統一寫。

## 2. MR-B:「建立」檔案 log 與危險檔案提示(需求方 2026-12-16 新需求)

需求方原話:「NAS 將於 2026-12-17 起新增『建立』檔案的 log」;「建立的 log 中,若出現大量 js、python 等程式或套件檔,或建立危險類型的檔案,要有提示」。

B2、B3 的副檔名清單、套件路徑與門檻,需求方 2026-12-16 已確認照本文預設值(原話:「照預設值交出」),照做。

### B0 先確認真實樣本(2026-12-17 起)

- 解析端已支援 `create`(`backend/src/ingest/nas-rows.ts:581`、`:680`),所以不改 receiver / ingest 的格式解析,除非真實樣本對不上。
- 開工前用測試區唯讀 API 確認有 `create` 資料:`GET /api/netops/nas/file-ops?action=create`(或直接查測試報告)。**沒有樣本就先做到 B3 的程式與假資料測試,MR 描述標「待真實樣本驗證」**,不要猜格式改解析。
- 估一次量:測試區一天的 create 筆數、尖峰 5 分鐘筆數,寫進測試報告。量大到會撐爆 `NETOPS_NAS_FILE_STREAM_MAXLEN`(15,000)或 ClickHouse 保留天數時,停下回報,不要自己調。

### B1 恢復建立相關規則

- NQ26 改為「Move / Delete / Rename / **Create**」(需求方 2026-12-16)。Write、Read、Permission change 仍不收。
- **NF-4 多資料夾建立疑似勒索信檔案**:`sampleStatus` 由 `no-source` 改為 `ready`(或真實樣本未到時 `pending-sample`),實作偵測;勒索信檔名特徵清單做成設定值,預設放常見樣式(如 `*README*.txt`、`*DECRYPT*`、`*RECOVER*`、`*RESTORE*`、`HOW_TO_*`),大小寫不分。
- **NF-3 大量寫入 / 建立**:只用 create 計算(不收 write),標題改「短時間跨多資料夾大量建立檔案」,門檻沿用設定值 `NF-3`(預設 1,000 / 5 分鐘),服務帳號白名單照舊。
- 總覽 KPI、分析儀表板「檔案操作」頁籤加入「建立」;刪除 / 改名 / 搬移 / 建立四者分開算,不混算。

### B2 新規則 NF-8:建立危險類型檔案

以下清單與分級需求方 2026-12-16 已確認(原話:「寫進提示詞」),照做。所有清單都是 `nas/config.json` 設定值,副檔名比對大小寫不分、取最後一個副檔名。

| 設定值 | 預設 | 判定 |
| --- | --- | --- |
| `dangerousExtensions` | `exe, dll, scr, com, pif, bat, cmd, ps1, psm1, vbs, vbe, js, jse, wsf, wsh, hta, msi, msp, jar, reg, iso, img, cpl, msc, msix, appx, appxbundle, application, gadget, sys, drv, ocx, inf, chm, wsc, sct, ws, vb, vhd, vhdx, xll, xlam` | 同帳號 15 分鐘內建立 ≥ 1 → `medium`;≥ 20 或跨 ≥ 3 個共用資料夾 → `high` |
| `hashLeakExtensions` | `scf, library-ms, searchconnector-ms, url` | 單一個就 `high`(放進共用資料夾,別人開資料夾就會外洩 NTLM 雜湊) |
| `countOnlyExtensions` | `lnk` | 單獨出現不提示;同帳號 15 分鐘 ≥ 20 → `medium` |
| `dangerousAllowShares` | 空清單 | 列入的共用資料夾不套用 `dangerousExtensions` 與 `countOnlyExtensions`(例如 IT 放安裝檔的資料夾);`hashLeakExtensions` 與偽裝副檔名**不受白名單影響** |

- **偽裝副檔名,單一個就 `high`**,不受門檻與白名單影響:
  - 雙副檔名:檔名的倒數第二個副檔名是常見文件格式(`pdf, doc, docx, xls, xlsx, ppt, pptx, txt, jpg, jpeg, png, zip, rar, 7z`),最後一個在 `dangerousExtensions` 或 `hashLeakExtensions` 內,例如 `報價單.pdf.exe`。
  - 檔名含 Unicode 方向控制字元(U+202E RLO、U+202D LRO、U+2066–U+2069)。
  - 證據標示原因(「雙副檔名」/「方向控制字元」);畫面顯示檔名時把控制字元轉成可見的 `[U+202E]`,不得讓它改變顯示方向。
- `js` 只在 B3 的套件路徑以外才算危險(見 B3)。
- 預設**不**列入:`docm, xlsm, pptm`(工廠與財會常用巨集)、`zip, 7z, rar`。
- 數量門檻做成設定值 `NF-8`(預設 `{ count: 20, shares: 3, lnkCount: 20 }`,欄位名稱可依既有門檻格式調整)。
- 證據只帶共用資料夾名稱、副檔名分布、筆數、判定原因;完整路徑與檔名只在證據抽屜(admin)顯示,**不送 AI**(沿用白名單出口)。
- 測試至少涵蓋:一般危險檔 1 個 → medium;20 個 → high;`.url` 1 個 → high;`lnk` 19 個不提示、20 個 medium;`報價單.pdf.exe` → high;含 U+202E 檔名 → high 且畫面不反轉;白名單資料夾內 exe 不提示、但 `.scf` 與雙副檔名仍提示;`xlsm` 不提示。

### B3 新規則 NF-9:大量程式 / 套件檔

- 判斷「程式或套件檔」:副檔名 `js, mjs, cjs, ts, py, pyc, pyd, whl, jar, class, so, node` 或路徑包含 `node_modules/`、`site-packages/`、`__pycache__/`、`.venv/`、`venv/`。清單做成設定值 `codeFileExtensions`、`packageDirMarkers`。
- 每個帳號 15 分鐘建立程式 / 套件檔 ≥ 500 → `info`(「疑似安裝套件或複製專案到 NAS」);≥ 5,000 或跨 ≥ 3 個共用資料夾 → `medium`。門檻做成設定值 `NF-9`。
- 這是提示不是告警:預設嚴重度低,設定頁可停用(`codeBurstEnabled`,預設 `true`)。
- 分析儀表板「勒索軟體監看」或「檔案操作」頁籤加一張「建立的危險 / 程式檔」圖(依副檔名分組,Top 10 帳號)。

### B4 設定頁與規則目錄

- 新增設定欄位(`dangerousExtensions`、`hashLeakExtensions`、`countOnlyExtensions`、`dangerousAllowShares`、`codeFileExtensions`、`packageDirMarkers`、`codeBurstEnabled`、勒索信檔名特徵、`NF-8` / `NF-9` 門檻)都有預設值與驗證:副檔名轉小寫、去掉前導點、去重,每個清單最多 200 個;版本衝突 409 照舊。設定頁分組顯示,每個清單旁寫一句白話用途。
- 規則目錄共 32 條(NF-8、NF-9 新增);目錄文字不含內部代號(A4 的測試一起涵蓋)。

## 3. 共同規則

- 不改資料庫 schema。**如果建立 log 需要新的 ClickHouse 表或欄位,停下回報**(新增資料類別要需求方核准)。
- 不改 `deploy/`、`Dockerfile*`、`.gitlab-ci.yml`;若 A1 需要新環境變數,只在 `config.ts` 加預設值,範本檔(`.env*`)的修改列在回報裡由 Claude 處理。
- 不改 `deploy/gateway-rbac.yaml`;若需要新權限,停下回報。
- 不改文件(`API.md`、`HANDOFF.md`、`PROJECT-MAP.md`、`IMPL-PLAN.md`、`NAS-SYSLOG-PLAN.md`、`RUNBOOK*`);測試報告與 `docs/DevelopmentProcess/*Correction.md` 可以寫。
- 機密、真實帳號、IP、主機名、檔案路徑不進程式、測試、報告(測試用假資料)。
- 測試失敗不得刪除或放寬測試。
- 完成標準(兩個 MR 各自):`backend` `npm run typecheck`、`npm run build`、`npm test`;`frontend` `npm run typecheck`、`npm test`、`npm run build`;本機沒有 Docker 時 `test:int` 由 CI `check:ingest-int` 跑,MR pipeline 全綠才算完成。
- 測試報告:`docs/archive/test-reports/2026-12-17-nas-fix-2.md`(MR-A)、`docs/archive/test-reports/2026-12-17-nas-file-create.md`(MR-B),依 AGENT.md 格式。

## 4. 回報

1. 兩個 MR 編號、分支、commit、pipeline 結果。
2. 每個項目(A1–A4、B0–B4):已改 / 未改(原因)、改了哪些檔案。
3. B0 的真實樣本狀況與量測數字。
4. 新增的設定欄位與預設值表。
5. 要寫進文件的變更(新設定、規則、API 回應欄位、RUNBOOK:選單手動改名、正式區 NAS 歸檔、背壓參數)。
6. 需要需求方決定的事。
