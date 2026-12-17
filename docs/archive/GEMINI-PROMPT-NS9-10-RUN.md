# 給 Gemini:NS-9 + NS-10 + 後續項目一次做完(2026-12-16)

> 需求方 2026-12-16 原話:「請gemini一次做完前端跟AI功能，以及後續項目」「之後一次驗收」。
> 本文件是**執行順序與決定的總表**。各批的範圍、測試與規則仍以 `docs/archive/GEMINI-PROMPT-NS9.md`、`docs/archive/GEMINI-PROMPT-NS10.md` 為準,**本文件和那兩份不一致時以本文件為準**。

---

## 0. 需求方 2026-12-16 決定(照做,不要重新討論)

| # | 決定 | 影響 |
| --- | --- | --- |
| **NQ26** | 「系統討論後,只做這三個項目的紀錄」:DSM SMB 傳輸日誌**只收 Move、Delete、Rename**;Create、Write、Read、Permission change 不開 | NF-3/4/5 為 `no-source`;NF-5、NF-6 的 read 部分、PA 佐證 NF-5 都不做 |
| **NQ27** | NS-10 **放寬開工條件**:現在就做(測試區主機 2 已校時);**主機 3 校時改成 NS-12 上正式區前的必要條件** | `GEMINI-PROMPT-NS10.md`「開工前確認主機 3 時間已同步」**不適用**,不用停下來問 |
| **NQ28** | **兩個疊在一起的 MR**:NS-9 一個、NS-10 一個(NS-10 的分支從 NS-9 的分支開),**最後一起驗收**(NS-11) | 不必等 NS-9 合併才開 NS-10(取代 NQ16「上一批合併後才開下一批」) |
| **NQ29** | 後續項目:**NS-8 審查小修**、**每日統計加 `nas` 指標(RP,原本選做,改為要做)**;保留天數的 CI 一致性檢查**不做** | 見 §3 |
| — | NF-7 預設停用(`fileLogSilentEnabled: false`);AD 4625/4771 對應預設關閉(`adCorrelationEnabled: false`,DC 端欄位待實測,可能只有 4776) | NS-10 的 AD 關聯要尊重這個開關,見 §2 |

## 1. 第一個 MR:NS-9 前端(分支 `feature/nas-ui`)

- 開工:`git status` 乾淨 → `git fetch origin` → `git switch develop && git pull --ff-only` → `git switch -c feature/nas-ui`。
- 範圍:照 `docs/archive/GEMINI-PROMPT-NS9.md`,**加上 `docs/archive/GEMINI-PROMPT-NS9-ADDENDUM.md`(規則狀態、`dataComplete`、404、檔案大小負數、KPI 不放 write/read 等 6 點)**。
- AI 按鈕:NS-10 會做 AI 後端,所以本 MR **先依 NS-10 預定的 API**(`POST /v1/ai/explanations`,`kind: nas-insight` / `nas-finding`)放好按鈕與呼叫;後端還沒有時(本 MR 單獨部署),按鈕依 API 回應顯示「AI 功能尚未提供」,不假裝可用。
- 關聯欄位 `correlation`:**畫面要能顯示 NS-10 的關聯結果**(姓名、部門、端點、VPN 帳號、「帳號與電腦使用者不符」、「外部網域帳號」、「PA 看不到」),型別先照 §2 的約定;沒有值時不顯示。
- 開 MR → `develop`,squash,只開不合併;MR 描述寫「NS-10 MR 疊在本 MR 之上,合併順序:本 MR → NS-10 MR」。

## 2. 第二個 MR:NS-10 關聯與 AI(分支 `feature/nas-correlation`,**從 `feature/nas-ui` 開**)

- 範圍:照 `docs/archive/GEMINI-PROMPT-NS10.md`,並依下列調整:
  1. **AD 關聯尊重 `adCorrelationEnabled`**:關閉時(預設)不做「NAS 帳號 ↔ AD 失敗」關聯,`correlation` 註明「AD 對應未啟用」,**不設成 `dataComplete: false`**。AD 4740 鎖定與「AD 已停用帳號卻成功登入」是以帳號查 AD,和 DC 端 IP 欄位無關,**照做**。查 DC 事件時,把 4776 列入可查的事件代碼(NTLM;用 IP 連 NAS 時 DC 上可能只有這個),但規則計入仍受開關控制。
  2. **PA 佐證**:只做 NF-6(delete / rename / move)與 NF-1 ~ NF-2 的 PA 威脅加註;NF-5 因 NQ26 不做。
  3. **`correlation` 型別**要和 NS-9 畫面一致;如果 NS-10 實作時必須改型別,就在 NS-10 MR 一併修改前端型別與測試,並在報告列出。
- 測試、AI 不含路徑的攔截測試:照原提示詞。
- 開 MR → `develop`,squash,只開不合併;MR 描述第一行寫「**依賴 NS-9 MR !<編號>,必須在它之後合併**」;有 migration 時再加一行「合併前必須先套 migration」。

## 3. 後續項目(放在 NS-10 MR 內,各自獨立 commit)

### 3.1 NS-8 審查小修(MR !335 note 2159「不影響合併的小建議」)

1. AD 對應關閉時的說明不要放 `incompleteReasons`:新增選填欄位(例如 `notes: string[]`)放這類「不是故障」的說明,`incompleteReasons` 只放真的不完整的原因。NS-9 畫面同步改用新欄位(放在 NS-10 MR)。
2. `computeFindings` 用 `Promise.all` 平行查詢時,任一支失敗就 `ctrl.abort()`,讓其他查詢一起停止;補一個測試。
3. `backend/src/config.ts` 的 `nasTtlDays` 和 `backend/src/ingest/config.ts` 的 `nasTtlInt` 合併成一個共用函式(放 `shared/` 或既有共用設定模組),行為和錯誤訊息不變,測試照舊通過。

### 3.2 每日統計加 `nas` 指標(RP)

- 依 `docs/INCIDENT-REPORT-PLAN.md`(每日統計 RP-1、管理報告 RP-2)與 `backend/src/modules/report/{rollup,sources,composer}.ts`,新增 `nas` 來源的每日指標:**登入失敗數、發現數(依嚴重度)、檔案 delete / rename / move 數**。只存計數,**不存帳號、IP、路徑**。
- 先確認 `daily_*` 的 `source` 欄位沒有 CHECK 約束、不需要 schema 變更(NS-8 已查 `incident_evidence.source` 是 `varchar(20)` 無約束;`daily_*` 你要自己再確認)。
  - **不需要 migration**:直接做。
  - **需要 migration**:Drizzle migration **只寫不套**,MR 描述第一行加「合併前必須先套 migration <名稱>」並列步驟,屬敏感變更由 Claude 審查。
- 管理報告是否顯示 `nas` 指標:先只做每日統計與回補 API 能算出來;要放進管理報告版面時停下來問需求方。

## 4. 共通規則

- `docs/archive/GEMINI-PROMPT-NS9.md` / `NS10.md` 的「規則(違反就退回)」全部適用。
- 你和主討論串共用這個 checkout:**你工作期間主討論串只做唯讀 git**。全部做完切回 `develop` 並 `git pull --ff-only`。
- 測試報告各一份:`docs/test-reports/YYYY-MM-DD-ns-9.md`、`docs/test-reports/YYYY-MM-DD-ns-10.md`(後續項目寫在 NS-10 報告)。
- 功能 MR 不改 `docs/HANDOFF.md`、`API.md`、`PROJECT-MAP.md`、`IMPL-PLAN.md`、`NAS-SYSLOG-PLAN.md`;要補的內容列在回報。

## 5. 回報(兩個 MR 都開好後一次回報)

1. 兩個 MR 編號、分支、最後 commit、pipeline 結果,以及合併順序
2. 原提示詞 NS-9 回報第 2~9 項、NS-10 回報第 2、4~10 項(NS-10 第 3 項「主機 3 校時」改寫「依 NQ27 未確認」)
3. §3.1 三項、§3.2 RP 指標(是否需要 migration、指標清單)的處理結果
4. `correlation` 型別最後的定義
5. 給驗收(NS-11)用的清單:需求方要在測試區操作什麼、預期看到什麼
