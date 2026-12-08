# 給 Gemini:SmartIT 規劃中功能 P1–P11(總提示詞)

> 需求方 2026-12-08:「寫提示詞,請 gemini 先開發 P1~P11 功能,之後 claude 驗收跟修正」。
> 分工:**Gemini 實作,Claude 驗收與修正**。每批 MR 開出後由 Claude 審查並在測試區驗收;驗收發現的問題由 Claude 修正(或另寫待修手冊)。
> 本檔是總入口:定執行順序、分支堆疊與需求方決定;P3–P6、P1 的細節沿用既有手冊,P2、P7–P11 的細節寫在本檔 §4–§6。

## 0. 共同規則

**一律照 `docs/archive/GEMINI-PROMPT-SMARTIT-SI5-FIX.md` §0**(Git、範圍與紀律、功能 MR 不改文件、測試不得刪減、完成標準、回報格式),本檔不重複。補充:

- SI-5 修正(!246)已合併進 `develop`,第 1 批從 `origin/develop` 開。
- 每批一個 MR,**分支堆疊**:下一批從上一批的分支開;MR 目標指向上一批分支(上一批已合併就指向 `develop`),描述第一行寫「堆疊於 !<編號>,合併順序 …」。**只開不合併**。
- 每批做完就開 MR 並回報,**不用等 Claude 驗收再做下一批**;Claude 驗收後若要修正,會在該批分支上補 commit,你接續下一批前先 `git fetch` 並把上一批分支合進來。
- 新增 API 前先查 Gateway 既有路由(`AGENT.md` §8),不重複。
- 個資(姓名、部門、帳號)只出現在畫面與 CSV,不寫進 log、不送 AI、不送外部。
- 所有新查詢都要經 `infra/mssql` 的具名函式與 SQL 常數;冷讀取耗時寫進 MR 描述;一般 API 不超過 10 秒,超過改「送出工作 → 查詢結果」(`AGENT.md` §7.3)。

## 1. 需求方決定(2026-12-08,照做,不要重新討論)

| # | 問題 | 決定 |
| --- | --- | --- |
| K1 | P7、P8 的畫面與權限 | **另開「端點稽核」頁 + 獨立權限**,放 SmartIT 端點資訊群組,只給 `netops-admin` |
| K2 | P8 外傳檔案細節 | **只出統計排行**:依人 / 電腦 / 日加總筆數與大小、趨勢;**不顯示、不查詢檔名、網址、檔案路徑、備份路徑** |
| K3 | P2 AI 建議怎麼產生 | **按按鈕產生並保留結果**(顯示產生時間,下次直接看);不做排程 |
| K4 | P1 連不到微軟時 | **先停下回報,再決定**:P1 不寫程式,繼續做其他批;P2 的輸入就不含已知問題 |
| — | P3 部門代碼、Defender 是否算標準、硬體門檻 | 照 `GEMINI-PROMPT-SMARTIT-HEALTH.md` 寫成可設定、用預設值;列在回報「待需求方提供」 |

## 2. 執行順序

| 批 | 分支 | 項目 | 細節 |
| --- | --- | --- | --- |
| 1 | `feature/smartit-health`(從 `origin/develop`) | P3、P4、P5、P6 | `docs/archive/GEMINI-PROMPT-SMARTIT-HEALTH.md` 全文(§2 的分支基準以本表為準) |
| 2 | `feature/smartit-known-issues`(從第 1 批) | P1 | `docs/archive/GEMINI-PROMPT-SMARTIT-KNOWN-ISSUES.md` 全文。**§3 連線測試不通就依 K4 停下回報**,改從第 1 批分支開第 3 批 |
| 3 | `feature/smartit-audit`(從第 2 批;第 2 批停下則從第 1 批) | P7、P8、P9、P10 | 本檔 §4、§5 |
| 4 | `feature/smartit-ai-cross`(從第 3 批) | P2、P11 | 本檔 §6 |

**5h 額度到 90% 先停**:推已完成的 commit、在 MR 描述寫進度與下一步,再決定是否繼續。

## 3. 先讀(第 3、4 批)

- `docs/SMARTIT-PLAN.md` §7(權限)、§9、§10。
- `docs/smartit/SCHEMA-POLICY.md` §1 關聯表、§3 日誌表(資料量、日期格式)、§5 點子 4、5、7、8、§7 注意事項;`docs/smartit/SCHEMA-ASSETS.md` §4(`systemlastboottime`、`bios_date` 格式)、§6 點子 8、9。
- 程式:`backend/src/infra/mssql/smartit-endpoints.ts`、`backend/src/modules/endpoints/*`、`backend/src/openapi.ts`(`x-permissions` 清單,`app.test.ts` 會檢查)、`deploy/gateway-rbac.yaml`(SmartIT 群組 `netops.group.smartit` 的寫法)、`frontend/src/router`、`frontend/src/pages/smartit/*`。
- P2:`backend/src/modules/ai/daily-summary.ts`(背景產生 + 狀態查詢 + 失敗紀錄的寫法)、`backend/src/infra/llm/index.ts`。
- P11:`backend/src/infra/clickhouse/reader.ts`(`READ_TABLES.hourlySrc`、`query_params` 寫法、IP 欄位轉字串 `ipText`)。

## 4. 第 3 批:端點稽核頁(P7、P8、P9)

### 4.1 頁面與權限(K1)

- 新頁「端點稽核」`/smartit/audit`,放在 SmartIT 端點資訊群組(排在「端點電腦」之後),分頁籤:**USB / 周邊**、**軟體異動**、**外傳檔案統計**、**軟體授權**。
- 權限(比照既有 SmartIT 寫法,命名照專案慣例):
  - 選單節點 `netops.endpoint-audit-page.read`(group `netops.group.smartit`),`includes` 綁 API 權限 `netops.endpoint-audit.read`;只指派 `netops-admin`。
  - 兩個代碼都加進 `backend/src/openapi.ts` 的 `x-permissions`。
  - 動到 `deploy/gateway-rbac.yaml` = 敏感變更:MR 描述寫明,合併前要有 Claude 的審查紀錄。
- 所有稽核 API:`x-permission: netops.endpoint-audit.read`、`x-audit-level: meta`;匯出 CSV 同權限。

### 4.2 共通查詢規則

- 期間參數 `from`、`to`(日期),**最長 90 天**,預設近 7 天;超過回 400(`NETOPS_` 錯誤代碼,先查既有代碼可否沿用)。
- 日誌表分 current(近 30 天)與 `_history`(更早):期間跨到 30 天前才查 `_history`,用 `UNION ALL` 且兩邊都有日期條件;日期欄位格式各表不同(`yyyyMMdd`、17 碼),轉換寫成純函式並測試。
- 明細一律分頁(`pageSize` ≤ 100);統計在 SQL 內 `GROUP BY`,不要把整段期間的原始列拉回 Node 再算。
- 人名、部門經既有 NaNa 對照(`userid → 員工`),`userid = SYSTEM` 用 `last_userid` 的規則照 HEALTH 手冊 §1。
- 這些查詢**不放進 15 分鐘的端點快照**(資料量不同),直接查詢並設逾時;SmartIT 連不上回 424 `NETOPS_SMARTIT_UNAVAILABLE`(沿用),不回 5xx。

### 4.3 P7 USB / 周邊、軟體異動

- **USB / 周邊**:`system_change` 的 `change_type` 為 `USB ADD`、`USB Remove`、`Portable ADD`、`Portable Remove`、`Portable Initial`(其他類型如 `User ID`、`IP` 不放這頁)。
  - 卡片:期間內插入次數、涉及電腦數、隨身碟 / 手機(Portable)次數。
  - 明細:時間、電腦、使用者(姓名 / 部門)、類型、裝置名稱(`devicename`)、`volserial`。
  - 統計:依電腦、依人排行(次數)。
  - 電腦的 USB 政策(`policy.deny_external`:R 唯讀 / Y 禁止 / N 允許)若能以政策對到,顯示在明細;對不到顯示「—」,不要猜。`violation_log` 已 1 年多無資料,**不要用**。
- **軟體異動**:`software_change`(`SOFTWARE_CHANGE_TYPE_ADD` / `REMOVE`)。
  - 卡片:安裝數、移除數、涉及電腦數。
  - 明細:時間、電腦、使用者、安裝 / 移除、軟體名稱(含版本字串原樣)、發行者;關鍵字篩選(軟體名稱,參數化 `LIKE`,跳脫 `%`、`_`)。
  - 統計:期間內最常被安裝的軟體 Top 20(名稱去掉尾端「(版本)」再彙總,規則寫成純函式並測試)。
- 兩者都可匯出 CSV(UTF-8 BOM,Excel 中文正常)。

### 4.4 P8 外傳檔案統計(K2:只出統計)

- 來源:`im_trans_log`(`trans_action = 'upload'`,`imname`、`filesize`)、`web_upload_backup_log`(`browser`、`filesize`)。
- **SQL 只能 SELECT 彙總需要的欄位**(電腦、使用者、日期、通道、筆數、大小);**不得 SELECT `trans_file`、`url_address`、`filepath`、`filebakpath`、視窗標題等內容欄位**,API 與 CSV 也不出現。審查會檢查 SQL 常數。
- 通道:IM 用 `imname`(例如 LINE、WeChat),網頁用 `browser`;通道名稱可以顯示。
- 畫面:
  - 卡片:期間內外傳筆數、總大小、涉及人數。
  - 每日趨勢(筆數 / 大小,分 IM、網頁)。
  - 排行 Top 50:依人、依電腦(筆數、總大小、最大單日大小);可切換依大小 / 依筆數排序。
  - 「單日大量」標示:某人單日總大小 ≥ 門檻(常數 `DEFAULT_BULK_UPLOAD_MB_PER_DAY = 100`,寫成可設定)。
- 匯出 CSV 只含統計欄位。

### 4.5 P9 軟體授權

- 對照:`software.software` →(字串完全相同)`virtual_software_mapping.software_name` → `virtual_software`(`authorize_type`:CopyrightSoftware / FreeSoftware / OtherSoftware、`softwareLicense_count`)→ `virtual_software_license`(已指派授權,`smartit_serial`)。
- 畫面:
  - 「授權軟體」表:虛擬軟體名稱、類型、安裝台數(有效電腦)、已指派授權數、授權數(`softwareLicense_count`);安裝台數 > 授權數時標示。**授權數為 0 或空值顯示「未維護」,不判定超用**(企劃 P9:授權數是否有維護待確認)。
  - 「未歸類軟體」表:對不到 mapping 的軟體名稱、發行者、安裝台數(依台數排序,分頁)。只寫「未歸類」,**不寫「非授權 / 違規」**。
  - 點軟體列出安裝的電腦(電腦、使用者、版本、安裝日期)。
- 資料是盤點快照(不吃期間參數);可放進端點快照一起快取,或獨立快取 15 分鐘,擇一並在 MR 說明。

## 5. 第 3 批:P10 久未重開機、機齡(放既有頁面)

- 放在「端點電腦」頁(不放稽核頁,權限沿用 `netops.endpoint.read`),擴充既有 `GET /endpoints` 篩選、回傳欄位與 `GET /endpoints/export`。
- **久未重開機**:`smartit.systemlastboottime`(17 碼 `yyyyMMddHHmmssfff`,本地時間)距今 ≥ 30 天(常數 `DEFAULT_REBOOT_DAYS = 30`)。Agent 已逾時沒回報(既有離線判斷)的電腦顯示「無法判斷」,不算久未重開機。
- **機齡**:`bios_date`(`MM/dd/yyyy`)到今天的年數;≥ 5 年標「汰換評估」(常數 `DEFAULT_MACHINE_AGE_YEARS = 5`)。日期解析失敗或明顯不合理(早於 2000 年、晚於今天)= 無法判斷。旁邊註明「以 BIOS 日期推估」。
- 畫面:篩選「重開機 / 機齡」(久未重開機 / 汰換評估);卡片兩張;清單欄位「上次開機」「機齡」;抽屜基本資訊同步顯示;CSV 加欄。
- 解析與判斷寫純函式並測試(邊界、格式錯誤、時區)。不影響既有 Windows 更新狀態與指標卡數字。

## 6. 第 4 批:P2 AI 更新建議、P11 與 PA 交叉

### 6.1 P2 AI 更新建議(K3)

- 「Windows 更新合規」頁新增區塊「本週建議」:按鈕「產生建議」→ 背景產生 → 完成後顯示內容與產生時間、產生者;頁面載入時顯示最近一次結果。
- 寫法照 `modules/ai/daily-summary.ts`:送出工作立即回應、前端輪詢狀態;同時只允許一個產生中的工作;失敗保留上一次結果並顯示錯誤分類;程序重啟後產生中的工作回明確錯誤。
- **送給 AI 的內容只有彙總**:各狀態台數、OS 版本分布、更新失敗 Top N(KB 與失敗台數)、Agent 逾時台數、第 1 批健康旗標的台數、P1 已知問題(第 2 批有做才帶)。**不送電腦名稱、姓名、部門、IP、帳號**;組 prompt 的函式寫成純函式並加測試斷言輸出不含這些欄位。
- 模型只經 `infra/llm`(`LLM_URL`、`LLM_MODEL` 從設定讀);輸出以純文字 / Markdown 經 DOMPurify 顯示,不用 `v-html` 直出未消毒內容。
- 結果存 `infra/store`(新檔,例如 `endpoints/advice.json`,只留最近 10 次)。
- API(先查 Gateway 既有路由):
  - `GET` 最近結果與狀態:`x-permission: netops.endpoint.read`。
  - `POST` 產生:`x-permission: netops.ai.use`(沿用既有 AI 權限,不新增節點);畫面按鈕依此權限顯示。
- 說明文字標示「AI 產生,僅供參考」。

### 6.2 P11 Agent 離線但 PA 仍有流量

- 目的:找出 SmartIT Agent 已逾時沒回報,但 PA 近 24 小時仍看到流量的 IP(可能 Agent 被停用、移除或壞掉)。
- 判斷:Agent 逾時(沿用既有判斷)的電腦,以 `smartit.ip` 查 ClickHouse `READ_TABLES.hourlySrc` 近 24 小時是否有 sessions / bytes。查詢經 `infra/clickhouse` 新增的具名函式,IP 清單用 `query_params` 陣列參數(先確認欄位型別是 IPv6 還是字串),不拼字串;一次查完,不逐台查。
- **DHCP 會換 IP**:同一個 IP 近 24 小時若已出現在另一台 Agent 正常的電腦,標「IP 可能已改配」,不算命中。畫面文字用「需確認」,不寫成定論。
- 畫面:「端點電腦」頁篩選「離線但有流量」與卡片一張;清單 / 抽屜顯示近 24 小時流量(sessions、bytes)與最後出現時間,附連到既有 PA 查詢頁(帶 IP)的連結。
- ClickHouse 查不到或失敗:端點清單照常顯示,這個旗標顯示「無法判斷」並標示 PA 資料錯誤,不回 5xx;測試區 ClickHouse TTL 只有 2–3 天,24 小時視窗足夠。
- 權限沿用 `netops.endpoint.read`。

## 7. 測試(每批)

- 單元測試:每條規則的邊界與缺資料、日期解析、名稱正規化、P8 SQL 常數不含內容欄位(用字串斷言)、P2 prompt 不含個資、P11 IP 改配判斷、ClickHouse 失敗退回。
- 前端掛載測試:新頁籤、卡片、篩選、空資料 / 失敗提示、權限不足時不顯示按鈕。
- 既有指標卡數字(283 / 199 / 39 / 5 / 40)與既有測試不受影響。

## 8. Claude 驗收(每批 MR 開出後)

1. 審查 MR(rbac、SQL 常數、個資欄位、逾時),意見寫 MR 評論;敏感變更(rbac)留審查紀錄。
2. 合併後在測試區驗收:數字與 SmartIT 主控台抽樣核對、admin 與一般帳號權限(稽核 API 一般帳號要 403)、CSV 中文、冷讀取耗時。
3. 驗收報告寫 `docs/test-reports/YYYY-MM-DD-smartit-<批>.md`;問題由 Claude 修正或寫待修手冊。

## 9. 回報時列出「待需求方提供 / 決定」

- P3 網通 / IT 的 NaNa 部門代碼與電腦名稱規則;P4 Defender 是否算公司標準;P5 門檻。
- P1 連線測試結果(若不通,附替代方案)。
- P8 單日大量門檻(預設 100 MB);P10 門檻(30 天、5 年)。
- P9 授權數是否有在 SmartIT 維護。
- 端點稽核頁之後是否要開給主管 / 資安角色。
