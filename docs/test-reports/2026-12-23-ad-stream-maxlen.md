# AD 事件 Redis Stream 筆數上限 — 測試報告

## 1. 環境

- 分支 `fix/ad-stream-maxlen`(基準 `develop` f5304ba);本機開發機,尚未部署。
- 指令:`npm run build -- --noEmit`、`tsx --test test/unit/*.test.ts`(分 3 組並行)、`tsx --test test/integration/ad-stream-cap.int.test.ts`(一次性 `redis:7.4-alpine` 容器)。

## 2. 結果

| 項目 | 通過 | 失敗 | 略過 |
| --- | ---: | ---: | ---: |
| 單元測試 | 1,160 | 0 | 0 |
| 整合測試(新增,真 Redis) | 1 | 0 | 0 |
| 型別檢查 | 通過 | — | — |

其他整合測試(要 ClickHouse)本機沒有跑,由 CI `check:ingest-int` 執行。

**審查修正後**(Gemini 審查,`docs/reviews/2026-12-23-ad-stream-maxlen.md`):AD 接收與 ingest 相關單元測試 84 個、整合測試 3 個、型別檢查都通過;完整測試由 CI 執行。另以一次性 Redis 實測:`XTRIM ~` 不帶 `LIMIT` 一次最多刪 10,000 筆;Redis 滿時 `XADD` 失敗、手動 `XTRIM` 可執行。

## 3. 失敗項目

無。

## 4. 可能問題

- **起因**:2026-12-21 GSMC-DC1 約 350 萬筆 4776 進 `netops:ad:log:events`(只有 2 天保留),`netops-redis` 2 GB 滿,12-21 12:54 ~ 12-23 10:23 `netops-pa` 寫入失敗、丟棄 PA log。
- 上限是筆數,不是位元組。實測一筆約 535 bytes(50 萬筆約 270 MB);若暴量的是長訊息事件(`message` 上限 3,000 字),用量會高很多。
- ClickHouse 停止時,AD 事件在 Redis 的緩衝由「2 天」變成「2 天或約 50 萬筆」。以 12-21 最高每小時約 126 萬筆計算,約 24 分鐘就會開始刪掉還沒寫入的事件;`netops-ingest` 會記成 `undelivered-trimmed` 缺口。
- 沒有處理:補漏工作取出時遇到 Redis 錯誤會卡在 `queued`(`infra/redis/backfill.ts` `take()`)、`redisFailed` 沒有告警。

## 5. 建議

- 測試區部署後確認 `netops-ad-receiver` 啟動日誌有 `eventsMaxLen: 500000`、`netops-pa` 沒有重建。
- 上面沒處理的兩項另開 MR。
