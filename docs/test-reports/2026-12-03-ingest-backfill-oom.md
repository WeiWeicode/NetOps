# netops-ingest 補漏記憶體不足修正:測試報告

## 1. 環境

- 分支 `fix/ingest-backfill-oom`(自 `origin/develop` `3366ffb`),開發機 Windows、Node v24.22.1。未連正式區做寫入;未在容器內測。
- 指令:`npm run typecheck`、`npm test`、`npm run build`;重現腳本(暫存,不入版控):假 ClickHouse(經真的 `createClickHouseWriter`)+ 假 FTP 串流,跑 `dist` 的 `runBackfill`,1 小時、10 個檔、655,360 列,`node --max-old-space-size=160`。

## 2. 結果

- typecheck 通過;單元測試 714 通過、0 失敗、0 略過。整合測試(`test:int`)未在本機跑,待 CI。

| 該小時已有列數 | 補寫列數 | 修正前(heap 160) | 修正後(heap 160)heap / RSS 尖峰 |
| --- | --- | --- | --- |
| 600,000 | 55,360 | 完成,205 / 363 MB | 完成,157 / 358 MB |
| 500,000 | 155,360 | **heap OOM** | 完成,175 / 453 MB |
| 0 | 655,360 | **heap OOM** | 完成,166 / 416 MB |

## 3. 失敗項目

無(修正前的 OOM 為重現結果,錯誤訊息與正式區相同)。

## 4. 可能問題

- RSS 是 Windows 上量的,含腳本產生假資料的開銷,與容器 cgroup 計法不同;上限 512 MB 的餘裕**未在容器驗證**。上測試區後看 `docker stats` 尖峰與 `RestartCount`。
- 假 CSV 的欄位值比正式資料簡短,實際每列可能更大。
- 一個工作有多個小時時,記憶體是否逐時回收只量了 1 小時。
- AD 寫入 / AD 補漏(`ad-backfill.ts`,整檔下載、每組最多 50 萬列)與 PA 補漏同一程序,**同時執行的用量沒有量**。

## 5. 建議處理

1. 合併前由另一個 AI 審查(`deploy/docker-compose.yml` 屬敏感變更)。
2. 上測試區後手動送一次大缺口補漏,記錄尖峰。
