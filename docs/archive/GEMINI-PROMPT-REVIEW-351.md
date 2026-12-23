# 給 Gemini:審查 NetOps !351(AD 事件 Redis Stream 筆數上限)

你是這個 MR 的審查者。先讀 `AGENT.md`,再依下面進行。這個 MR 改到 `deploy/docker-compose.yml`,屬敏感變更,合併前必須有你的審查紀錄。

## 範圍

- MR:http://10.10.130.123/giganexus/NetOps/-/merge_requests/351
- 分支 `fix/ad-stream-maxlen`,commit `c98e0f5`,目標 `develop`
- 看差異(不要切換分支,工作目錄可能有別人的工作):

  ```bash
  git fetch origin
  git diff origin/develop...origin/fix/ad-stream-maxlen
  git show origin/fix/ad-stream-maxlen:<檔案路徑>
  ```

- !352(補漏卡住、丟 log 提示)是另一個 MR,不在這次範圍。

## 背景

- 2026-12-21 DC `GSMC-DC1` 約 350 萬筆 4776 寫進 `netops:ad:log:events`。這個 Stream 原本只按時間保留 2 天,沒有筆數上限。
- `netops-redis` 上限 2 GB、`noeviction`。塞滿後 `netops-pa` 寫入失敗,12-21 12:54 ~ 12-23 10:23 兩區的 PA log 被丟棄。
- 修正:接收端每批寫入後執行 `XTRIM MAXLEN ~`,預設 50 萬筆,可用 `AD_EVENTS_MAXLEN`(10,000 ~ 1,000,000)調整。
- 實測數字(12-23,正式區):AD 一筆約 535 bytes;12-21 最高每小時約 126 萬筆;平常一天約 4~6 萬筆,12-14 曾到 40 萬筆;Redis 目前用約 850 MB,其中 PA TRAFFIC Stream 約 400 MB。

## 請自己驗證的問題

以下是作者的判斷,不要直接採信,請看程式碼確認:

1. **Lua 腳本**(`backend/src/infra/redis/ad-receiver.ts` 的 `ACCEPT_LUA`):多一個參數後,`ARGV` 的位置和呼叫端是否一致?`XTRIM` 放在 `XADD` 之後、只在有寫入時執行,是否正確?`~` 的刪除量在一批最多 1,000 筆時跟得上嗎?
2. **Redis 已經滿的時候**:這段腳本會怎麼執行?上限能不能幫助恢復,還是只能預防?
3. **資料遺失**:還沒寫進 ClickHouse 就被刪的事件,`gapFrom`(`backend/src/infra/redis/ingest.ts`)是否真的會記成缺口?已送達但還沒 ACK 的事件被刪時,`netops-ingest` 會不會出錯或卡住?
4. **去重水位**:事件被刪後,Agent 重送會不會重複寫入,或反過來永遠補不回來?
5. **上限是筆數,不是位元組**:`message` 最長 3,000 字。長訊息暴量時 50 萬筆可能用多少記憶體?需要另外加位元組上限嗎?
6. **預設值 50 萬筆**:ClickHouse 停機時的緩衝時間和 PA log 的空間,這個取捨合理嗎?上限可設到 100 萬筆,會不會太高?
7. **同一個 Redis 的其他 Stream**:還有沒有哪一個沒有上限、會造成同樣的問題?
8. **部署**:`docker-compose.yml` 傳入空字串時會用預設值嗎?設定錯誤時會怎樣?合併後 `netops-pa`、`netops-redis` 會不會被重建(重建 `netops-pa` 會中斷 PA Syslog,要網通重新 Commit)?正式區與測試區都適用嗎?
9. **測試**:`backend/test/integration/ad-stream-cap.int.test.ts` 與單元測試有沒有測到上面的風險?少了哪些?
10. **文件**:`AGENT.md`、`deploy/RUNBOOK-ad.md`、`docs/AD-AGENT-PLAN.md` 和環境變數範本的說明與程式一致嗎?還有沒有寫「保留 2 天、不會遺失」但沒改到的地方?

也請指出清單以外的問題。

## 規則

- 只提問題與建議,**不改程式、不 commit、不推送、不合併**。
- 不連主機 2、主機 3,不改任何環境設定。
- 可以執行既有測試。測試失敗時照實記錄,不要改測試。
- 沒有驗證的項目寫「未驗證」,不要寫成通過。
- 不寫入密碼、Token 或金鑰。

## 產出

寫到 `docs/reviews/2026-12-23-ad-stream-maxlen.md`(只新增這個檔案,不要 commit),內容:

1. 審查者(模型名稱)、日期、審查的 commit。
2. **結論**:可以合併 / 修正後可以合併 / 不建議合併。
3. 問題清單,依嚴重度排序。每項寫:嚴重度(P1 必須修才能合併、P2 應該修、P3 建議)、檔案與行號、什麼情況會出錯、建議做法。沒有問題就寫「沒有發現問題」。
4. 上面 10 題逐題回答:結論、依據(檔案與行號或測試結果)。
5. 執行過的指令與結果。
