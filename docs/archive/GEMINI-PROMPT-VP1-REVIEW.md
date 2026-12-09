# Gemini 任務:審查 MR !264(VP-0 核對報告 + VP-1 GlobalProtect 逐筆保存進 ClickHouse)

> MR:http://10.10.130.123/giganexus/NetOps/-/merge_requests/264(分支 `origin/feature/vpn-vp1-gp-store`,Claude 實作)。
> 這是**敏感變更**(ClickHouse migration、`deploy/`):依 `AGENT.md`「AI 分工」,合併前必須有另一個 AI 的審查紀錄。你是審查者:**只提出問題與建議,不改 !264 的分支**。

## 背景(先讀,不要重新討論)

- 企劃 `docs/VPN-REPORT-PLAN.md`(MR !263;未合併時用 `git show origin/docs/vpn-plan-fixes:docs/VPN-REPORT-PLAN.md`):§2、§3、§4、§8 VP-0 / VP-1、§10 開頭的決定。
- 需求方 2026-12-09 已決定,**照這些決定審查,不要建議改決定**:
  - 保存選項 A:逐筆事件進 ClickHouse `netops.pa_globalprotect`,正式區保留 1 年、測試區 3 天。
  - GlobalProtect 轉送格式沒有 `seqno`,**不請網管加欄位**;即時轉送與 FTP 補漏以 `time + user + machine + eventId + stage + status + publicIp` 組合欄位去重,`user` 先正規化。
  - 從 VP-1 上線那天開始保存,不回補更早的歷史(Q10)。
  - 由 Claude 實作,敏感變更由 Gemini 審查。
- 其他規則:`AGENT.md` §7.2(ClickHouse 只經 `infra/clickhouse`、`query_params`、表名常數;`netops-ingest` 用寫入帳號)、§7.4(FTP 唯讀,不刪、不改名、不上傳;逐列串流)、§7.5(機密)。手冊 `docs/PA-LOG-CLICKHOUSE-GUIDE.md`(既有表、TTL、ingest、補漏的模式)。

## 0. 共通規則

- 本機目錄 `NetOps/`,先讀 `AGENT.md`。開工前 `git status`:未追蹤的 `ad-agent/`、`docs/GEMINI-PROMPT-*.md`、`ts0-result.json`、`clickhouse-capacity-tool/*.docx` 不要動、不要提交;有其他未提交變更就停下回報。
- **用 `git fetch origin` + `git diff origin/develop...origin/feature/vpn-vp1-gp-store` 與 `git show` 讀程式,不要切到 !264 的分支、不要在上面 commit**。
- 只讀:不寫入測試區 / 正式區、不套 migration、不連 FTP、不開 `.env`、不推 `develop` / `main`。
- **不要切換本機分支**(Claude 可能還在同一個目錄工作);測試結果看 MR pipeline(用 GitLab 網頁或唯讀 token 查 !264 的 pipeline 與 job)。疑點需要跑程式才能確認時,寫進審查紀錄的「待驗證」由 Claude 補測試。

## 1. 審查範圍(15 個檔,commit `8374bed`)

| 類別 | 檔案 |
| --- | --- |
| migration / 部署(敏感) | `deploy/clickhouse/migrations/007-vp1-pa-globalprotect.sql`、`deploy/clickhouse/apply-schema.sh` |
| ingest | `backend/src/ingest/main.ts`、`gp-rows.ts`、`gp-backfill.ts`、`config.ts`、`rows.ts`、`writer.ts` |
| infra | `backend/src/infra/clickhouse/index.ts`、`backend/src/infra/redis/ingest.ts`、`backend/src/infra/redis/gp-backfill.ts` |
| 測試 | `backend/test/unit/gp-store.test.ts`、`backend/test/integration/gp.int.test.ts`、`backend/test/fixtures/fake-ingest.ts` |
| 報告 | `docs/archive/test-reports/2026-12-09-vpn-vp0.md` |

## 2. 重點檢查(逐項給結論:通過 / 問題 / 建議)

### A. migration 與部署
1. `ReplacingMergeTree` + `ORDER BY` = 去重鍵,`PARTITION BY toYYYYMM(event_time)`:同鍵一定落在同一分區嗎?`FINAL` 的成本在 1 年(約 300–600 萬列)下是否可接受?有沒有比 `FINAL` 更合適的查法要在 VP-2 注意。
2. 排序鍵以 `event_time` 開頭,VP-2 / VP-3 常用「依帳號查期間」:`idx_user` bloom filter 夠不夠?需不需要建議調整(只建議,不要求改決定)。
3. `event_time DateTime('Asia/Taipei')`:PA `$receive_time` 沒有時區,解析時是否以台北時間處理;即時與 FTP 兩條路徑的時區處理是否一致(不一致會讓去重失效)。
4. `public_ip IPv6`(IPv4 存 `::ffff:a.b.c.d`、空白存 `::`):兩條路徑轉換是否完全一致;`user` 為空字串的失敗事件會不會被錯誤合併。
5. `apply-schema.sh`:`{{TTL_GP}}` 代入、`modify pa_globalprotect` 單位 `YEAR` 是否正確;migration 可重複執行;測試區 / 正式區 TTL 對不對。
6. 權限:`netops_writer` 能寫新表、`netops_reader` 能讀(`deploy/clickhouse/users.d/` 的授權是表層級還是 `netops.*`),有沒有因新表要改授權卻沒改。
7. `non_replicated_deduplication_window = 1000` 與 insert 去重 token:ingest 重啟(INSERT 後、XACK 前)重讀時,會不會重複寫入或漏寫。

### B. ingest 與補漏
8. GlobalProtect 用獨立 Writer:migration 還沒套時,PA 與 AD 的寫入是否真的不受影響(錯誤隔離、Stream pending 會不會無限增長、重試間隔)。
9. 帳號正規化(去網域前綴、去 `@` 之後、去空白、轉大寫):兩種寫法(`網域\工號`、`工號@網域`)與異常字串(空白、只有網域、非公司帳號)的行為;`user_raw` 保存原始值。
10. `gp-backfill.ts`:FTP 是否只讀(list / 讀檔串流,無刪除、改名、上傳);是否逐列串流不整檔讀進記憶體;上限(`GP_ROWS_MAX`、`GP_BYTES_MAX`、`GP_FILES_PER_RUN`)合理;檔名白名單 `GP_FILE_RE` 防路徑穿越;只補 `since`(Redis `netops:gp-backfill:since`)與保留期內的列;寫入前比對已有鍵的查詢有沒有用 `query_params`;FTP 連不上或 ClickHouse 失敗時會明確記錄,不會被當作「沒有缺漏」(AGENT §5)。
11. 日誌與錯誤訊息:不輸出完整帳號以外的機密、不輸出 FTP 帳密或連線字串。

### C. 測試與報告
12. 單元 / 整合測試是否涵蓋:去重(http + ftp 同鍵)、正規化各種寫法、TTL 外與 `since` 前的列不補、FTP 失敗、ClickHouse 未建表時的隔離。缺的列出來。
13. `docs/archive/test-reports/2026-12-09-vpn-vp0.md`:帳號已遮罩(不得出現完整工號)、IP 只寫網段;結論(登出原因在 `description`、`time` 精度到秒、即時與 FTP 差 0.1% 只在失敗 / prelogin)是否有資料支持;對企劃 §3 配對規則的修正建議是否合理。

## 3. 產出

1. 審查紀錄 `docs/archive/reviews/2026-12-09-vp1-gemini-review.md`,格式:
   - 結論(建議合併 / 修正後合併 / 不建議合併)
   - 問題清單,每項:嚴重度(High / Medium / Low)、檔案與行號、問題、建議修法
   - §2 第 1–13 點逐項結論
   - 讀過的 pipeline 編號與結果、待驗證項目
2. 不切換本機分支,把審查紀錄存成本機檔案(未追蹤)即可,告訴需求方檔案路徑;由 Claude 開 `docs/review-vp1-20261209` 分支提交並開 MR。
3. 完成後告訴需求方:分支名稱、結論、High / Medium 的數量。由 Claude 依審查紀錄修正 !264。
