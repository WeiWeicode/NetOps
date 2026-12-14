# Gemini 提示詞:IR / RP 正式區上線後改善(P1–P5)

> 2026-12-07 由 Claude 主串整理。直接把下面「提示詞」整段貼給 Gemini。

---

## 提示詞

你在 NetOps repo(`D:\檔案分享\程式碼\GigaNexusAI\NetOps`)工作。IR(事件處理)/ RP(管理報告)已在 2026-12-07 上正式區(main `4dcee22`),唯讀驗證沒有阻擋項。下面是驗證時發現的 5 個低優先改善,請在**同一個分支**修完並開 MR。

### 先讀

- `AGENT.md`:全文,特別是「AI 分工」「Git 分支與推送」、§2(D51 資料庫例外)、§7、§8。
- 正式區驗證報告 `docs/archive/test-reports/2026-12-07-ir-rp-prod-verify.md`:§3、§4、§6。這個檔案目前未追蹤,請一起 commit,內容不要改。
- 規格 `docs/INCIDENT-REPORT-PLAN.md`:§4.2(期間)、§4.3(R5)、§4.4(每日統計)、§4.8(前端)。

### 分支

1. `git status`:未追蹤的 `docs/GEMINI-PROMPT-*.md`、`.docx` 不要動。其他已追蹤的檔案如果有未提交的變更,先停下回報,不要 stash 或 reset。
2. GitLab remote 是 `origin`(`10.10.130.123`),`github` 是備份。
3. `git fetch origin`,然後 `git switch -c fix/ir-rp-prod-polish origin/develop`。基底應該是 `2066855` 或更新的 commit。

### 要修的項目(需求方 2026-12-07 決定交給 Gemini,照做,不要重新討論)

**P1(需求方回饋)管理報告的「週期」改成下拉選單,不要手打**

- 位置:`frontend/src/pages/ops/Reports.vue`。約 35 行的 `regenPeriodInput`,以及約 159–165 行的 `GInput` 和「重新產生」按鈕。
- 改法:改成下拉選單(用 `src/ui/` 既有的選單元件,不要新增套件)。選項包括:
  - 目前報告類型已有的報告和草稿(`items`);
  - 再往前推的已結束期間,週報 12 週、月報 12 個月、季報 4 季,**不列出尚未結束的期間**。
- 選項文字要帶日期範圍,例如 `2026-W46(11-09 ~ 11-15)`、`2026-11`、`2026-Q3(07-01 ~ 09-30)`。
- 週次採 ISO 週(週一起算,跨年例如 `2026-W53`),規則要和後端 `backend/src/modules/report/period.ts` 一致。前端如果已有對應的函式就共用,沒有就新增,並補單元測試(跨年週、閏年 2 月)。

**P2(需求方回饋)「對照前期」要寫出日期範圍**

- 位置:`Reports.vue` 約 195 行,目前顯示 `(對照前期:{{ meta.prevPeriodKey }})`。
- 改法:改成 `對照前期:2026-W45(2026-11-02 ~ 2026-11-08)`。後端 `content.meta` 已有 `prevFromDay` / `prevToDay`(`composer.ts` 約 301 行),直接使用。舊報告沒有這兩個欄位時,只顯示週期代碼,不能報錯。
- 本期的期間列也用同樣格式顯示。

**P3(低)每日統計把「沒有資料的日子」標成 failed,網管會誤以為系統異常**

- 現象:正式區 AD 從 2026-11-24 才開始有資料,所以 11-07 ~ 11-23 共 17 天都是 `failed`,`lastError` 也一直是這個原因。
- 位置:`backend/src/modules/report/rollup.ts`(約 176、244 行一帶會篩選 `failed`),`frontend` 的每日統計狀態對話框。
- 改法:
  - 新增狀態 `nodata`:某來源當天的原始資料或彙總已經超過保留期,或那一天比該來源最早的資料還早時,記為 `nodata`,不記 `failed`。
  - `nodata` 不列入 `failedCount`、不每小時重試、不寫進 `lastError`。
  - `nodata` 的日子仍算缺漏:報告的缺漏判定只採用 `ok` 的日子,這點不變,所以仍會顯示「資料不足」。
  - 只有真正的錯誤(查詢失敗、逾時、連線錯誤)才是 `failed`。
  - 狀態 API 的回應要分開算 `okCount`、`failedCount`、`nodataCount`。畫面上「無資料」用中性色,不用錯誤色。
- 資料庫:`netops.daily_rollup_status.status` 是 `VARCHAR(10)`(`deploy/db/02-netops-tables.sql` 約 115 行,註解寫 ok / failed)。**先確認這個欄位沒有 CHECK 約束**:
  - 沒有約束:直接寫 `nodata`,**不新增 migration**,只更新那行註解(屬於 deploy 檔,在 MR 描述標成敏感變更)。
  - 有約束:要改 schema 就**停下回報**,不要自己寫 migration。
- 既有資料:已經記成 `failed` 的舊紀錄不會自動變成 `nodata`,要等下次回補(force)或排程重算。在 MR 描述寫清楚。
- 補測試:有資料記 ok、早於最早資料記 nodata、查詢錯誤記 failed;nodata 不重試;報告仍把 nodata 的日子算缺漏。

**P4(低)R5 外部來源國家圖出現私有網段**

- 現象:正式區 W49 報告的 R5 出現 `172.16.0.0-172.31.25…`、`10.0.0.0-10.255.255…`,被當成「國家」。PA 的 srcloc 對私有位址會填網段字串。
- 位置:`backend/src/modules/report/composer.ts` 約 270 行的 `r5TopCountries`,以及資料來源 `sources.ts`(PA 國家統計)。
- 改法:R5 只統計真正的國家或地區。PA 的國家欄位如果是 IP 範圍(含 `-`,或符合 IPv4 範圍格式),例如 RFC1918、loopback、link-local、CGNAT,就排除掉;Top 5 在排除之後再取。AI 擬稿輸入(約 383 行)用的是同一份資料,會一起生效。
- 每日統計已經寫進資料庫的資料不用改,在組報告時過濾即可。
- 補測試:有私有網段時,Top 5 不包含它們,而且排除後仍取到 5 筆。

**P5(調查,只回報、不改程式)回補範圍只到 30 天**

- 現象:正式區回補後,`rollups/status` 的範圍只到 2026-11-07(30 天),但上架清單寫的是近 89 天。
- 請查清楚:回補上限是依哪個來源的保留期決定(PA TRAFFIC 30 天?威脅 90 天?AD 90 天?)、UI 按鈕實際送出多少天、狀態 API 的範圍怎麼算。寫在 MR 描述的「調查結果」,並提出建議(例如改文件或改上限)。**不要改程式**,由需求方決定。

### 規則

- 不推 `develop` / `main`,不 force push,不寫入測試區或正式區(不回補、不重新產生報告)。
- 這次會再上正式區:合併 develop 後,由需求方決定何時再走 develop → main。
- 不改 `HANDOFF.md`、`API.md`、`PROJECT-MAP.md`、`INCIDENT-REPORT-PLAN.md`;要寫進文件的變更(例如狀態 API 新欄位、nodata 規則)寫在 MR 描述,由 Claude 主串統一寫。
- 修正紀錄要寫:在 `docs/DevelopmentProcess/` 的 Backend / Frontend 修正紀錄最上方各加一筆。
- 測試失敗時修程式,不准刪除或放寬測試。

### 完成標準

- `backend/` 的 `npm run typecheck`、`npm run db:check-2012`、`npm test`、`npm run build` 都通過。
- `frontend/` 的 `npm run typecheck`、`npm test`、`npm run build` 都通過。
- 寫測試報告 `docs/archive/test-reports/2026-12-07-ir-rp-prod-polish.md`(AGENT.md 測試報告格式)。
- commit 訊息格式 `fix(report): …`。推到 `origin` 和 `github`,開 MR → `develop`,只開不合併。
- 回報內容:MR 編號、測試數字、P1–P4 各怎麼修、P5 調查結果、有沒有動到 deploy 檔、要寫進文件的變更、合併後在測試區要重驗的項目。
