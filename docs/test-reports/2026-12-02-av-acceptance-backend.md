# AV 驗收後端修正測試報告(2026-12-02)

> 執行者:Claude。對應 `docs/reviews/2026-12-02-av-acceptance.md`(AC-01 / 02 / 03 / 06 / 08 / 09 / 11)與 `docs/reviews/2026-12-02-av-4-code-review.md`(CR-07)。

## 1. 環境

| 項目 | 內容 |
| --- | --- |
| 分支 | `fix/av-acceptance-backend`(從 `origin/develop` `1d32eb9` 之後的最新 develop 開) |
| 部署區 | 本機(Windows 10、Node 專案指定版本);**未部署**,migration 006 只寫不套 |
| 指令 | `cd backend && npm run typecheck && npm test && npm run build` |
| 測試區唯讀查詢 | `ssh host2` → `docker exec … clickhouse-client --readonly=1`:確認 4776 / 4740 訊息格式、`ad-fix-006.sql` 的正規表示式與重建 SELECT(只 SELECT,沒有寫入) |

## 2. 結果

| 項目 | 結果 |
| --- | --- |
| typecheck | 通過 |
| 單元測試 | 710 通過、0 失敗、0 略過(約 64 秒) |
| build | 通過 |
| 新增測試 | `test/unit/av-acceptance-backend.test.ts`:4776 / 4740 解析、`FAIL_WHERE` 與 migration 006 / ad-fix-006.sql 一致、狀態碼對照一致、`privileged` 篩選(ClickHouse 與 FTP 來源)、`adDayReady`、SmartIT 可勾選列與確認 |
| 調整的既有測試(規格變更,不是放寬) | `ad-viz.test.ts`(SQL 條件改成新的 FAIL;C1 新欄位 `coverFrom` / `partial`、`noAccountAuthFails`、`dcVolume.lastEventAt`;假資料的每小時彙總補 issue / accountChanges,和每天彙總一致)、`ai-explain-ad.test.ts`(C1 文字改為「登入失敗(不含…)」,另驗無帳號段落與 DC 最後一筆事件;假資料每小時彙總補前一天)、`ip-names-smartit.test.ts`(`counts.optional`、確認回應多 `optional` / `optionalSkipped`;只剩可勾選列時仍留待確認)、`ad-receiver.test.ts`(MV 事件清單改讀 migrations/006 與 ad-fix-006.sql) |

## 3. 失敗項目

無。

## 4. 可能問題 / 觀察到的風險

1. **migration 006 的套用時機**:CI 每次部署都會跑 `apply-schema.sh`;若在需求方手動套用前就合併,`DROP VIEW` 舊 MV 到 `CREATE` 新 MV 之間 `netops-ingest` 寫入的事件不會進彙總,要再跑 `ad-fix-006.sh` 重建。MR 第一行已註明「合併前必須先套」。
2. **ad-fix-006.sh 的重建範圍**:只在彙總表最早的格子不早於原始表時才執行(三個粒度各自檢查)。正式區 AD 原始事件 90 天、彙總 1 / 5 年,目前(11 月中上線)沒問題;**2027-02 以後再跑會被拒絕**,屆時要改成依原始表範圍刪除再重建。
3. **NAS 冷歸檔**(`ad-archive/*.parquet`)是修正前匯出的,4776 帳號仍空白;只影響超過原始事件保留期限的時段明細(冷資料),本次不重新歸檔。
4. **成功的 4776(錯誤碼 0x0)**:FAIL 條件沒有排除(既有行為);測試區 7 天內沒有出現,先不改,列為待決。
5. **「需要注意」(issue_events)仍含無帳號的 4776**(稽核失敗等級);需求方的決定只說不算登入失敗,先不改,列為待決。
6. 測試只用假資料;儀表板、AI 與 SmartIT 的畫面要等前端(Gemini)接上新欄位後在測試區驗收。

## 5. 建議的處理項目

1. 需求方在主機 2 依 `deploy/RUNBOOK-ad.md` §5.1 套用 migration 006 與 `ad-fix-006.sh`,確認 `apply` 結尾兩個數字相同後再合併。
2. Gemini 依 MR 描述的前端交接規格改畫面(無帳號的驗證失敗、KPI 涵蓋起點、SmartIT 可勾選、`privileged` 下鑽、C4 工作站)。
3. 12-03 08:10 後確認 AD 每日摘要有產生(AC-06)。
