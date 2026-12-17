# 給 Gemini:NS-9 開工補充(2026-12-16,和 `docs/archive/GEMINI-PROMPT-NS9.md` 一起用)

`docs/archive/GEMINI-PROMPT-NS9.md` 寫於 NS-8 審查之前。**先讀那份提示詞,再讀本補充**;兩者不一致時以本補充為準,和實際 OpenAPI 不一致時以 OpenAPI 為準並寫進報告。

## 開工條件更新

- NS-8 已合併(MR !335,squash commit `92518eb`),測試區 develop pipeline 1794 已部署,Gateway 草稿路由已發佈。測試區驗收報告:MR !336(`docs/archive/test-reports/2026-12-16-ns-8-acceptance.md`)。
- **先確認 !336 已合併**,再從最新 `origin/develop` 開 `feature/nas-ui`;還沒合併就停下回報。
- 額外要讀:MR !335 的審查留言 note 2154、2156、2159(用 `GEMINI_GITLAB_TOKEN` 唯讀讀取),以及 `docs/archive/test-reports/2026-12-16-ns-8-acceptance.md` §4、§5。

## 需求方決定(照做,不要重新討論)

- **NQ26(2026-12-16)**:「系統討論後,只做這三個項目的紀錄」。DSM SMB 傳輸日誌**只收 Move、Delete、Rename**,不收 Create、Write、Read、Permission change。
  - 總覽 KPI **不要放「檔案 write / read」**(不會有資料),改成 delete / rename / move。API 若仍回 `fileWrite` / `fileRead`,畫面不顯示,並在報告列出。
  - NF-3、NF-4、NF-5 的狀態是 `no-source`,畫面顯示「不收集(需求方決定不開)」,**和「待樣本」用不同的樣式**。
- **NF-7 預設停用**(`fileLogSilentEnabled: false`);**AD 4625/4771 對應預設關閉**(`adCorrelationEnabled: false`,DC 端欄位待實測)。設定頁要能看到並切換這兩個開關,說明文字照 API 的 `missingSampleNote` / `statusLabel`,**不要自己寫結論**。

## 規則狀態與資料完整性(NS-8 審查與驗收得到的結論)

1. **規則狀態一律用 `statusLabel` 顯示**,不要只依 `effectiveStatus` 推斷。NA-1~NA-3 的 `effectiveStatus` 是 `active`,但 `statusLabel` 是「部分啟用(AD 對應待實測)」;只看 `effectiveStatus` 會顯示成完全啟用。`effectiveStatus` 可以用來決定顏色或圖示,共有 `active`、`degraded`、`disabled`、`disabled-unset`、`pending-sample`、`no-source` 六種,每種都要有樣式和測試。
2. **「資料不完整」以 `dataComplete === false` 判斷**,不要用 `incompleteReasons.length > 0`。AD 對應關閉時,NA-1~NA-3 的發現 `dataComplete: true`,但 `incompleteReasons` 會附一筆說明;這種情況顯示成**提示**(資訊樣式),不是「資料不完整」警示。補一個測試。
3. 發現清單的 `stale: true`(規則計算逾時,回傳最近一次結果)要顯示「顯示的是 HH:mm 計算的結果」,時間取 `generatedAt`。
4. **`findings/{key}` 回 404 `NETOPS_NAS_FINDING_NOT_FOUND`** 時,證據抽屜顯示「時間窗已變動,請重新整理清單」並提供重新整理按鈕。原因是 key 會隨時間窗滑動而改變。
5. **檔案大小為負數**(DSM 沒提供)時顯示「未知」,不要顯示負數或 0。
6. Move / Rename 顯示「原路徑 → 新路徑」,兩段都以純文字顯示(§7.4)。

## 權限(驗收已確認的線上設定)

- viewer 只有 `netops.nas-overview.read`、`netops.nas-heatmap.read`;設定頁的「編輯」是按鈕節點 `netops.nas-settings.edit`(綁 `netops.nas-settings.write`),**沒有這個按鈕權限時設定頁唯讀**。
- 測試區**目前沒有 viewer 測試帳號**,viewer 的實際 403 留到 NS-9 畫面驗收時由需求方與 Claude 補測。報告的 viewer / admin 對照表照常寫。

## 和 NS-10 的關係

- **以 `docs/archive/GEMINI-PROMPT-NS9-10-RUN.md` 為準**(NQ27、NQ28,2026-12-16):NS-10 不必等主機 3 校時,NS-9、NS-10 疊成兩個 MR 一次做完。本補充原先「NS-10 要等主機 3 校時」「不要預先寫關聯或 AI 畫面」的說法已取消。
- NS-9 照 RUN 文件 §1:依 NS-10 預定的 API 放好 AI 按鈕;`correlation` 要能顯示 NS-10 的關聯結果,沒有值時不顯示。
- 你和主討論串共用這個 checkout:**你工作期間主討論串只做唯讀 git**。做完記得切回 `develop` 並 `git pull --ff-only`。

## 回報補充

除了原提示詞的回報項目,另外列出:

- 第 1~6 點各自怎麼做、對應哪個測試。
- 總覽 KPI 最後放了哪些項目。
