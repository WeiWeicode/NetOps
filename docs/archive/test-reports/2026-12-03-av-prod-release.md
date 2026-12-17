# NetOps AD / AV 正式區上架紀錄(主機 3)

- 依據:`docs/archive/PROD-RELEASE-AV.md`(origin/develop `3366ffb`)
- 本檔不提交。機密一律遮罩。

## 進度

| 步驟 | 時間 | 結果 | 關鍵輸出 |
| --- | --- | --- | --- |
| 準備 | 2026-12-03 | 已讀清單與手冊 | 目前:第 1 步(查證指令已給需求方,等輸出);下一步:第 2 步 |
| 1 | 2026-12-03 11:20–11:30 | AI 唯讀 SSH 代查;8 項符合預期,**但發現 2 個部署前異常,停下** | 見下 |

## 第 1 步結果(部署前,AI 未做任何寫入)

- 6 個容器 healthy,映像 `8b4d9733`(`netops-pa` 為 `d1dfb692`);`GW_ENV=prod`、`NETOPS_PA_PIPELINE=1`;NAS 來源正確(31%);`/` 3%;沒有 `ad` 開頭的表;51295 未占用。
- `netops.env` 的 `PA_POLICY_ENABLED=1` 重複兩行(無害)。
- **異常 A:PA Syslog(TRAFFIC)停止**。ClickHouse / Redis 最後一筆 TRAFFIC 11:19(UTC 03:18:57),11:25 仍未恢復;threat(HTTP)仍有進。11:11–11:15 另有一段缺口。
- **異常 B:`netops-ingest` heap OOM**(`--max-old-space-size=160`、mem 256m)。`RestartCount` 11;12-01、12-02、12-03 都有,今天 08:24 / 08:34 / 08:44 各一次,伴隨「補漏工作在上次停止時中斷,已標成失敗」。11-14 項目:記憶體現值 38 MiB。根因未確認。新版在 ingest 增加 AD 寫入與歸檔。

## PA Commit 後(2026-12-03)

- 需求方回報已 Commit。11:29:09 查仍停,**11:29:35–45 恢復**;`dropped` / `rejected` / `malformed` 0;ClickHouse 11:30 有 TRAFFIC。11:19–11:29 缺口(可由 FTP 對帳補漏)。

## ingest OOM 調查(唯讀)

- 崩潰時間對應自動補漏工作(`system:recon`,08:10 對帳後,每天最多 3 次):11/27 起 `2026/11/24` 全部 failed(read 0、inserted 0,約 40–60 秒死亡),`2026/11/19` 11/27–28 同樣;其他日子多數 done(11/26、12/01 各先失敗一次)。
- 11/24 缺口小時:10、11、15、17(各 8–10 個 FTP 檔);每小時 ClickHouse 約 34–63 萬列。
- 推測根因(未用 heap profile 證實):`backend/src/ingest/backfill.ts` 把整小時 seqno 載成 Set(`infra/clickhouse` `trafficSeqnos`),再把一個 FTP 檔待補列(上限 70,000)的 JSON 字串全部暫存,超過 `--max-old-space-size=160`。
- `origin/develop` 的 `backfill.ts` 與 `main` 相同,上架不會修好;新版同一程序再加 AD 寫入 / 補漏。
- FTP 保留 10 天:11/24 約 12/04 到期,之後無法再補。
- 開關:`NETOPS_RECON_AUTO_BACKFILL=0`(netops.env + deploy-prod;develop 上同時關 PA 與 AD 自動補漏)。

- 2026-12-03 需求方決定:**先上架,ingest 記憶體不足之後修**(後續工作已提出)。第 2 步進行中;第 3 步由 AI 複製腳本。
- 第 3 步完成(2026-12-03):6 個檔案(origin/develop `3366ffb`)複製到主機 3 `C:/Users/user/netops-deploy/`,SHA-256 與開發機相同。

## 待處理

1. `netops-ingest` 記憶體不足(task_e24688cd,上架後修)。
2. 主機 3 記憶體(需求方 2026-12-03 問是否向系統工程師申請 24 GB;先列待處理):實查 VMware 虛擬機 16 GB、Windows 可用 2.6 GB;`.wslconfig` 沒設 `memory`,WSL 7.8 GB(已用 5.0、available 2.8、swap 已用 974 MB)。本次上架不以加記憶體為前提(AD 實際用量未量過)。加記憶體不會解掉 ingest OOM(程式 heap 上限 160 MB 寫在 compose)。若申請:加完要設 `.wslconfig` 的 `memory` 才能讓 WSL 多用,且需重啟,舊系統會中斷,要排維護時段。

## ingest OOM 修正(需求方要求在本討論串做)

- MR !219(`fix/ingest-backfill-oom` → develop),未合併;需另一個 AI 審查(動到 compose)。合併後是否併入本次上架由需求方決定。
- 2026-12-03 需求方決定:!219 **併進本次上架**。順序:Gemini 審查 → 合併 develop → 測試區確認 → 再做 develop → main。
- 2026-12-03 需求方回報 !219 已經另一個 AI 審查;**repo 內未找到審查紀錄檔**(往 main 前需補位置)。develop pipeline 1457 執行中,測試區尚未更新。第 4 步指令已給需求方。
- 第 4 步完成(2026-12-03 11:51):GSMC-DC1 Token 已建、NETOPS_AD_RECEIVER=0;list 一行。審查紀錄存 docs/reviews/2026-12-03-mr219-ingest-backfill-oom.md(未提交)。測試區 deploy-api-test 執行中。
- 第 5 步完成:giga-netops/prod/ad-archive 建立,uid 1000 可寫、群組 1000 可讀。下一步第 6 步(SmartIT)。
- 第 6 步完成(11:56):1433 可通、smartit_db_password 已寫(400)、netops.env 加 5 項。第 7 步前舊系統 port 基準(自開發機):open [80, 443, 5121, 5122, 5123, 5124, 5125, 5131, 5132, 5133, 5147, 5148, 5149, 5153, 5155, 5173, 5180, 5191, 5210, 8000, 9000, 9443, 9444, 21115, 21116, 21117, 21118, 21119] closed [] 
- 第 7 步完成:portproxy 10.10.130.122:51295→127.0.0.1、規則只允許 10.10.130.3;舊系統 28 port 前後相同全通。回復基準映像:netops-api / ingest / kb-backup = 8b4d97332682716f6128d8d15f8a6b323cd68749;netops-pa = d1dfb692ac1ce2663e58a7149d9e338edff139c5;clickhouse 26.3.62.3;redis 7.4-alpine。
- 第 8 步:netops.env.bak-av 已備份(826 bytes);IP 對照表匯出:待需求方確認。測試區已部署 46620327:ingest 512m、restarts 0、約 30 MiB;大缺口補漏尖峰未量。下一步第 9 步(develop→main,145 commits)。
- 第 9 步:AI 依需求方要求開 MR !220(develop 46620327 → main),未合併;匯出 IP 對照表仍待需求方確認。
- 第 9 步:!220 13:06 合併(6138ba09),main pipeline 1459 成功;需求方 13:12 觸發 deploy-prod、13:14 rbac-prod(皆成功)。
- 第 10 步:容器全 healthy(6138ba09);ad_events TTL 90 天、0 筆(不需 ad-fix apply);heat 物化檢視只有 _mv2;NETOPS_AD_RECEIVER=0 無接收容器;ingest 512m、restarts 0。deploy 日誌與 ad-fix check 腳本輸出未看(API 403 / 未執行)。
- 第 11 步:需求方 Commit,Syslog 13:19:34 恢復,dropped/rejected 0;缺口約 13:14–13:19。13:20 左右一次 WSL 0x8007274c 逾時,複查正常、舊系統 28 port 全通。
- 觀察:adArchiveState=late(59 天,lastOk 2026-09-10,空表的舊日子正在補跑;推測),第 18 步複查。需求方已手動跑 SmartIT 比對並確認(新增 4、覆蓋 176、警告 284)。
- 第 12 步:超管權限套用成功(IMAGE_TAG 4f59c639,gw-super-admin 52→63,新增 11 個皆 netops;備份 super-admin-grants.yaml.bak-av)。路由發佈、第二次 rbac-prod、netops-admin 成員:待確認。
- 第 12 步(AI 以瀏覽器唯讀查看,需求方已登入):路由已發佈 v10「NetOps AD API」(+16、~1,S112009),無未發佈草稿;netops-admin 39 權限;NetOps 選單有 /netops/ad/insight。待做:發佈後再跑一次 rbac-prod(目前只有 13:14 一次);viewer 看不到未驗。
- 第 12 步完成:rbac-prod 發佈後重跑。下一步第 13 步(NETOPS_AD_RECEIVER=1)。
- 第 13 步完成:NETOPS_AD_RECEIVER=1、deploy-prod 5033 成功(13:33);netops-pa 未重建(startedAt 05:13:57Z)、Syslog 正常;ad-receiver healthy,healthz 200(127.0.0.1 與 Windows 本機;自 WSL 打 LAN IP 無回應,推測因防火牆只放行 DC1,清單指令需修)。
- 第 14 步:DC1(10.10.130.3)→ 10.10.130.122:51295 TCP True;執行檔雜湊與 CI 相符(需求方回報)。安裝指令已給。
- 第 14 步停下:安裝腳本中止,SHA-256 不符(預期 D496A84A…609F,DC 上 exe C17FD81E…69F0)。DC 未變更。
- 第 14 步完成(14:00):GSMC-DC1 Agent 0.1.1 改指向正式區(雜湊與 CI job 4600 相符;先前 D496A84A… 為錯值)。DC 執行原則擋未簽署腳本,以單次 -ExecutionPolicy Bypass 執行。主機 3 心跳正常、ad_events 有資料(4776、7036 等)、PA Syslog 正常。DC 心跳 Security wrapRisk=true、覆蓋約 21.7 小時(3 GB 上限)。待做:forget GSMC-DC1。
- 第 15 步完成:NETOPS_AD_SOURCE=clickhouse,deploy-prod 5034(14:03)成功;netops-pa 未重建、Syslog 正常;AD 總覽有 12-03 即時資料;DC token 暫存檔已清。DC 與主機時鐘似差約 30 秒(event_time 晚於 received_at,推測)。下一步第 16、17 步。
