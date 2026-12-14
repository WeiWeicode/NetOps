# NetOps AD / AV 正式區上架:2026-12-04 待辦(接手用)

上架紀錄:`docs/archive/test-reports/2026-12-03-av-prod-release.md`;清單:`docs/archive/PROD-RELEASE-AV.md`。
現況(2026-12-03 14:05):第 1–15 步完成;`main` = `6138ba09`;主機 3 AD 接收開啟、GSMC-DC1 送正式區、`NETOPS_AD_SOURCE=clickhouse`、PA Syslog 正常。

## A. 明天早上驗(08:10 之後)

- [ ] `netops-ingest` 有沒有重啟 / OOM(`docker inspect` RestartCount、OOMKilled;日誌 `heap`),`docker stats` 記憶體(上限 512m;!219 的容器尖峰未量過)
- [ ] 自動補漏工作是否 `done`(`netops:backfill:job:*`、AD 補漏);2026/11/24 缺口的 FTP 檔約 12/04 到期,看有沒有補到
- [ ] 12/03 缺口:Syslog 11:19–11:29、約 13:14–13:19 是否由對帳補上
- [ ] 第 18 步:08:10 對帳卡片(AD 歷史日期是否補進 `ad_events`,AD 總覽有前幾天)
- [ ] 第 18 步:02:30 後 NAS `giga-netops/prod/ad-archive/<年>/` 有 `ad_events_<日期>.parquet` 與 `.sha256`;心跳 `adArchiveState`(12/03 是 `late`,59 天,lastOk 2026-09-10)
- [ ] 第 18 步:07:00 SmartIT 比對、AD 每日摘要「已產生」
- [ ] DC Agent 狀態「正常」、PA `syslogOkAt` 持續更新

## B. 尚未回報 / 未驗

- [ ] 第 16 步:SmartIT 比對 `lastError` 為空、抽查覆蓋內容(12/03 已手動比對並確認:新增 4、覆蓋 176、警告 284)
- [ ] 第 17 步:AD 分析儀表板、熱力圖、時段明細、下鑽筆數一致、AI 三個按鈕
- [ ] `netops-viewer` 看不到 AD 分析儀表板
- [ ] 通知網管:IP 對照表匯入預設改為「合併」
- [ ] 刪除主機 3 `C:\Users\user\netops-deploy\` 與 `/root/netops-deploy/`(第 18 步驗完再刪)

## C. 後續處理

- [ ] `docs/reviews/2026-12-03-mr219-ingest-backfill-oom.md`、本檔與上架紀錄未提交;!219 審查內容可貼到 MR 評論
- [ ] !219 審查提醒:`backfill.ts` 註解仍寫 160 MB;可提早釋放 `Buffer`
- [ ] 清單 §4 第 13 步的 `curl http://10.10.130.122:51295/healthz` 從主機 3 WSL 打不到(推測防火牆只放行 DC1),改用 `127.0.0.1`
- [ ] 清單 §4.4 / RUNBOOK-ad 補:DC 執行原則擋未簽署的安裝腳本
- [ ] GSMC-DC1 Security Log 3 GB 只涵蓋約 21.7 小時(覆寫風險),是否加大
- [ ] 主機 3 加 RAM 到 24 GB(待處理,見上架紀錄)
- [ ] `netops.env` 的 `PA_POLICY_ENABLED=1` 重複兩行
- [ ] 12/03 部署前 PA Syslog 曾自行停止(11:11–11:15、11:19 起),原因未查
- [ ] 4776 相關:需求方開會確認

## 回復基準

映像(上架前):netops-api / ingest / kb-backup `8b4d9733…`、netops-pa `d1dfb692…`;`netops.env.bak-av`;`super-admin-grants.yaml.bak-av`;IP 對照表匯出檔在需求方電腦。回復方式見清單 §5。
