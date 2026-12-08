# 審查紀錄:NetOps !219(netops-ingest 補漏 heap OOM)

- 審查者:另一個 AI(需求方 2026-12-03 貼回審查內容,由 Claude 摘錄存檔)。對象:commit `6947f1f`。
- 審查時間在合併(2026-12-03 11:48)之前或之後:未確認。
- 結論:**通過(建議合併)**。查核:根因與修正正確、Buffer 編碼與去重行為不變、容器安全設定未動、基底與文件完整。

## 提醒(不阻擋)

- M1:主機 2、3 的 `netops.env` 不可把 `NETOPS_INGEST_MEM_LIMIT` 鎖在 `256m`(heap 固定 256 MB)。
- M2:`Buffer[]` 仍計入容器 RSS;測試區送一次大缺口補漏看 `docker stats` 尖峰與 `RestartCount`;逼近 512m 時調 heap 192–224 或放寬 `mem_limit`。
- L1:`backfill.ts` 註解仍寫「heap 上限(160 MB)」,應為 256。
- L2:`flush` 迴圈可提早釋放已送出的 `Buffer`。
