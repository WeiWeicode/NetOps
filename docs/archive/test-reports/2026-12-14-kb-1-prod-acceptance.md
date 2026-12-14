# KB-1 Windows 更新 KB 目錄 — 正式區驗收報告

## 1. 環境

- 部署區:正式區 `https://giganexus.gigasolar.com.tw/netops/`(SmartIT 端點資訊 › Windows 更新合規 › KB 目錄),主機 3
- 版本:`main` `1acf010`(!321,pipeline 1743);migration `20261214025856_kb1-winupdate-catalog` 已由需求方套用;API 容器 2026-12-14 15:09 建立,驗收時間約 15:10–15:20
- 方式:Claude 內建瀏覽器(需求方帳號,`netops-admin`)、唯讀 `GET` API、主機 3 `docker logs` / `docker stats` / `docker inspect` / `docker ps`
- **寫入動作:無**(未更新目錄、未改狀態、未建事件單;未按匯出)
- 對照基準:[測試區驗收與複驗](2026-12-14-kb-1-uat.md)

## 2. 結果

通過 6、部分通過 0、失敗 0、未驗 2(冷卻倒數、viewer 權限)。

| # | 項目 | 結果 | 重點 |
| --- | --- | --- | --- |
| 1 | 分頁與 API | 通過 | 分頁開啟正常;`GET /api/netops/kbs`、明細、電腦清單、歷程都是 200;API 容器日誌沒有 4xx / 5xx |
| 2 | 資料 | 通過 | 總數 1,793;MSRC 212 筆(2026-Sep 63、Oct 87、Nov 22、Dec 40),與測試區複驗相同;抓取 4/4。KB5122876、KB5122871 顯示 2026-09-08 / 2026-Sep。Hotpatch 9 個:分類 Hotpatch、不是 LCU、需要未裝「—」、狀態「新發布」 |
| 3 | 觀察中 | 通過 | 61 個,全部是「OS 品質 / 累積」且為 LCU(Sep 11、Oct 27、Nov 6、Dec 17);沒有 Hotpatch、Office、Defender,分類為 .NET 的 0 個(見 §4 第 1 點) |
| 4 | 篩選、搜尋、分頁、抽屜 | 通過 | 畫面:搜尋 KB5122876(1 筆)、重設、公司狀態=觀察中(61 筆,2 頁,第 2 頁 11 列)、明細抽屜(CVE 前 20 / 616、取代關係、已知問題、需要未裝 3 台、歷程)。分類、嚴重度、已知問題、來源、排序、CVE 搜尋只以 API 查驗 |
| 5 | 權限 | admin 通過 / viewer 未驗 | admin 看得到分頁、「更新 MSRC 目錄」與抽屜內「儲存狀態」;沒有 viewer 帳號 |
| 6 | 冷卻倒數 | 未驗 | 目前 `cooldownRemainingSec` 0、按鈕可按;啟動同步不觸發冷卻,要按更新(寫入)才看得到。測試區已驗 |
| 7 | 寫入動作 | 不做(依規定) | — |
| 8 | 日誌與資源 | 通過 | 啟動後沒有 `level ≥ 50`;`MSRC KB 目錄更新完成 releasesOk 4/4 kbCount 212`、`KB 目錄同步完成 upserted 1793 autoObservingCount 61`;記憶體 432.8 MiB;`RestartCount` 0 |

回應時間(瀏覽器端):清單每頁 100 筆約 19–87 ms;明細 70–245 ms(245 ms 為 KB5134786,580 CVE);需要未裝清單 17–63 ms。抽屜開啟 1 秒後的截圖已完整顯示。

## 3. 失敗項目

無。

## 4. 可能問題

1. **標題帶「.NET」的累積更新**(觀察,推測不是錯誤):KB5134786、KB5126868、KB5123099 標題為「累積安全性更新(.NET / Windows 10 1607 / Windows Server 2016)」,列在觀察中。MSRC 的適用產品同時有 OS(1607 / Server 2016)與該版本的 .NET Framework;推測是 1607 的 OS 累積更新內含 .NET 修補。另外 12 月有兩個 1607 累積更新(KB5143581 取代 KB5134786),兩個都是觀察中。
2. **日誌中與 KB-1 無關的 warn**:啟動時 `netops-redis` 連線 `ETIMEDOUT`、AD 目錄 Stream 讀取失敗、PA 特徵碼版本同步失敗(測試區也有);另有每日同步「User-ID FTP 已 3 天沒有新檔,PA 匯出可能中斷」,以及解密 / GlobalProtect / User-ID 多天超過 FTP 保留期限無法補匯。後兩項不在本次範圍,建議另行確認。

## 5. 建議處理項目

1. KB-1 正式區可視為驗收通過;冷卻倒數在需求方第一次按「更新 MSRC 目錄」時順便看。
2. 補驗:viewer 帳號看不到分頁、畫面匯出按鈕。
3. 另案確認正式區 PA 的 User-ID FTP 匯出是否中斷。
