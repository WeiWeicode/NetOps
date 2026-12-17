# 新增功能紀錄

> 新紀錄加在最上方;格式見 `AGENT.md` §11。

## 2026-12-17 群暉 NAS Syslog:NS-12 上正式區收工文件
- 工作項目:NS-9 ~ NS-12(`docs/NAS-SYSLOG-PLAN.md` §8)
- 內容:HANDOFF 新增「2026-12-17 收工」(12-18 查核清單,含 ClickHouse 歸檔到 NAS);規劃書 §5.2 規則狀態改為收 Create 後(NF-3 / NF-4 恢復、新增 NF-8 / NF-9)、§8 進度、§10 新增 NQ30(加收建立)、NQ31(大量建立帳號保留為異常);IMPL-PLAN NS 狀態;RUNBOOK-nas §6.2 補主機 3 開機腳本、§6.4 補歸檔與 Stream 上限、歸檔目錄與 `rbac-prod`;NS 系列 Gemini 提示詞、測試報告、審查紀錄封存到 `docs/archive/`,連結改新路徑;`GEMINI-PROMPT-NS-FIX2-CREATE.md` 收進封存。只改文件。
- 檔案:`docs/HANDOFF.md`、`docs/NAS-SYSLOG-PLAN.md`、`docs/IMPL-PLAN.md`、`deploy/RUNBOOK-nas.md`、`docs/archive/`
- 驗證:`grep` 確認非封存文件沒有指向舊路徑的連結

## 2026-12-15 群暉 NAS Syslog:NS-5b ~ NS-10 提示詞與需求方追加決定(NQ16–NQ20)
- 工作項目:NS-5b(新增)、NS-7、NS-8、NS-9、NS-10(`docs/NAS-SYSLOG-PLAN.md` §8)
- 內容:規劃書 §10 新增需求方 2026-12-15 決定(NQ16 一次寫完提示詞、NQ10 冷歸檔「主機本機 + NAS 各一份」、NQ17 SMB 登入失敗替代來源「AD 4625/4771 + DSM 自動封鎖」、NQ18 分流只依 `APP-NAME`、NQ19 接收端遮罩 `0x0014` 的 `arg_5`、NQ20 時間差「NS-10 前要確認」);§8 新增 NS-5b 並更新相依、進度與卡點;R11、R12 更新。新增 `docs/archive/GEMINI-PROMPT-NS5b.md`、`NS7`、`NS8`、`NS9`、`NS10`(各批獨立 MR、一批合併 `develop` 後才開下一批、MR 勾 Squash)。只改文件。
- 追加(同日):R12 時間差查明為主機 2、3 的 Windows 時間未同步(NAS 正確),主機 2 已校正(§2.5 記一筆)、主機 3 待處理;`deploy/RUNBOOK-nas.md` 新增 §6.0 主機 3 時間確認;NS-10 開工條件改為主機 3 時間已同步。
- 檔案:`docs/NAS-SYSLOG-PLAN.md`、`docs/archive/GEMINI-PROMPT-NS{5b,7,8,9,10}.md`、`deploy/RUNBOOK-nas.md`
- 驗證:文件變更,無測試;提示詞內引用的程式與文件路徑以 codegraph 與目錄查閱確認存在,未逐一執行

## 2026-12-15 群暉 NAS Syslog:NS-6 測試區實測結果與 NS-2 提示詞
- 工作項目:NS-1、NS-6(`docs/NAS-SYSLOG-PLAN.md` §8)
- 內容:規劃書寫入 DSM 傳送日誌實際選項、syslog 原文格式、安全性設定現況、操作紀錄、進度與新風險(SMB 登入失敗不記錄、時間差);`deploy/RUNBOOK-nas.md` 依實際接通過程修正;新增 `docs/archive/GEMINI-PROMPT-NS2.md`。只改文件。
- 檔案:`docs/NAS-SYSLOG-PLAN.md`、`deploy/RUNBOOK-nas.md`、`docs/archive/GEMINI-PROMPT-NS2.md`
- 驗證:文件變更,無測試;手冊內新的防火牆掃描指令未在主機上重跑

## 2026-12-15 群暉 NAS Syslog:決策登記(NS-3)、分工變更與 NS-5 提示詞
- 工作項目:NS-3(`docs/NAS-SYSLOG-PLAN.md` §8)
- 內容:ARCHITECTURE 新增 D53、`AGENT.md` §7.2 補 NAS 例外、`IMPL-PLAN.md` 新增 NS-0 ~ NS-13 段;需求方 2026-12-15 分工變更寫進規劃書(Gemini 實作、Claude 審查);新增 `docs/archive/GEMINI-PROMPT-NS5.md`(NS-5 接收容器與 NS-6 RUNBOOK)。只改文件。
- 檔案:`AGENT.md`、`docs/{ARCHITECTURE,IMPL-PLAN,NAS-SYSLOG-PLAN,GEMINI-PROMPT-NS5}.md`
- 驗證:文件變更,無測試

## 2026-12-14 KB-1a Windows 更新 KB 目錄資料庫層與 MSRC 抓取(不含 WSUS / 派送)
- 工作項目:KB-1a(`feature/kb-1a-schema-msrc`;`docs/WINUPDATE-KB-PLAN.md` §3、§5、§10;需求方 2026-12-11 決定改以 SmartIT + MSRC 規劃,Gemini 實作、Claude 審查)
- 內容:
  - 依需求方 2026-12-11 決定更新 `docs/WINUPDATE-KB-PLAN.md` 開頭狀態與 §10(KB-0 WSUS 納管暫停、KB-2~KB-5 派送維持暫停、KB-1 改以 SmartIT + MSRC 為資料來源、權限改為 `netops.kb-catalog.{read,write}`)。
  - 新增 SQL Server 2012 `netops` schema 三張表 `kb_item`、`kb_status`(含 `row_ver` 樂觀鎖)、`kb_status_history`(只 INSERT,`netops_app_role` 設 `DENY UPDATE, DELETE`,比照 `ad_object_change`)與離線產生之冪等 migration `20261214025856_kb1-winupdate-catalog`(只寫不套,合併前須由需求方手動套用)。本次不建 WSUS / 派送相關表。
  - 新增 `backend/src/infra/db/kb-catalog.ts` 具名存取函式與 `backend/src/infra/ms-update-catalog.ts`(MSRC CVRF v3.0 公開 API 抓取、解析 CVE / 嚴重度 / 適用產品 / 取代關係、逾時與大小上限、微軟 HTTPS 重導白名單、連不到保留舊快取不回 5xx)。
- 檔案:見 `BackendCorrection.md` 同日紀錄
- 驗證:`backend` `npm run db:check-2012`、`npm run typecheck`、`npm run build`、`npm test` 全數通過

## 2026-12-11 AO-6「VPN 實際使用與設定一致性」、AO-7「SmartIT 串接(S1–S3)」與審查建議修正(N6–N13)
- 工作項目:AO-6(V6 / V7 + PA Group Mapping)、AO-7(S1–S3)、審查建議 N6 / N7 / N9 / N11 / N12 / N13(`feature/ao-6-7-n-fixes`;`docs/AD-OBJECT-VPN-PLAN.md` §6 V6/V7、§7.1 S1–S3、§11 Q12–Q15;Gemini 開發、待 Claude 審查)
- 內容:
  - **AO-6(V6 / V7 + PA Group Mapping)**:擴充 `pa-collector/netops_pa/policies.py` 以唯讀白名單 op 指令收集 PA Group Mapping（需部署後請網通重新 Commit PA-560）；後端新增 `GET /v1/vpn/usage-audit`（只查 ClickHouse 原始 TRAFFIC `from_zone='sslvpn'`，最長 30 天，多群組規則歸屬到使用者所屬 AD VPN 群組，產出有授權未使用、從未命中規則、遭 Deny 阻擋使用者）與 `GET /v1/vpn/consistency`（AD 說明 vs PA 目的、停用規則仍有成員、有成員無規則、PA Group Mapping vs AD 差異）；前端 VPN 頁新增「使用與一致性」專屬分頁（每筆異常均支援 V4 `MarkButton`）。
  - **AO-7(SmartIT S1–S3)**:`EndpointService` 新增重用 15 分鐘快取且不拋錯的 `crossReference()`；S1 於 `/v1/vpn/sessions` 附 `smartItManaged` / `smartItSerial`、於 `/v1/vpn/permission-review` 新增 ⑥ 非 SmartIT 納管電腦；S2 於 `/v1/ad/health-checks` 新增 AD 工作站 / Server 未納管 SmartIT（分開呈現並排除 DC）；S3 新增 SmartIT 端點對應 AD 停用 / 到期 / 離職 OU 帳號（附最後回報時間與跳轉 SmartIT 端點頁連結）。SmartIT 無法連線時僅標示 `smartItAvailable: false`，完全不影響其餘項目與頁面。
  - **審查建議 N6 / N7 / N9 / N11 / N12 / N13**:`AdDirectoryWriter` 套用失敗達上限寫 `status='failed'` 並 XACK（N6）、日誌只記 `errName`/`errCode`/`sqlNumber` 絕不記 `err.message`（N7）；`POST /v1/ad/directory-resyncs` 拒絕未知網域回 400（N9）；`netops-ad-receiver` `/healthz` 附 mirror 數字統計（N11）、`acceptEvents` 回實際接受子集且正式區只轉送非重複事件（N12）、自身防迴圈黑名單改由 `NETOPS_AD_MIRROR_SELF_HOSTS` 設定（N13）。
- 檔案:見 `BackendCorrection.md` 與 `FrontendCorrection.md` 同日紀錄
- 驗證:`pa-collector` 132/132 通過、後端 985/985 通過、前端 66 檔 / 521 測試通過、OpenAPI 產生通過,報告 `docs/archive/test-reports/2026-12-11-ao-6-7-n-fixes.md`

## 2026-12-11 AO-3「AD 網域 › 網域物件」頁與 AO-4「VPN 使用紀錄與 AD 群組連動」V1–V5
- 工作項目:AO-3、AO-4 V1–V5(`feature/ao-3-4-objects-vpn`;`docs/AD-OBJECT-VPN-PLAN.md` §5.3、§6 V1–V5、§7、§8、§10、§11 Q1–Q18;Gemini 開發、待 Claude 審查)
- 內容:
  - **AO-3 AD 網域 › 網域物件**:完成後端 API（刪除警告人工確認、OU 樹、物件分頁與篩選、UTF-8 BOM CSV 匯出、單筆明細與異動歷史、9 項 AD 健康檢查、VPN 群組對應 PA 規則與手動修正）與前端完整頁面（KPI 卡、424 未同步引導、20% 刪除防護確認橫幅、立即同步、左側 OU 樹、物件清單與明細抽屜、9 項健康檢查）。說明欄疑似含密碼(Q17)全面遮罩且關鍵字搜尋不比對已遮罩明文。
  - **AO-4 VPN 使用紀錄與 AD 群組連動(V1–V5)**:V1 連線紀錄與在線/Top 10 補 AD 姓名/部門與 VPN 群組徽章並支援群組篩選；V2「VPN 群組」分頁（種類、PA 目標、活躍度、90 天未使用與歷史不足門檻提示、成員抽屜與異動歷史）；V3「權限盤點」分頁（五大異常，④ 區分未納管網域與 AD 查無此帳號）；V4 事件單新增 `ad-object` 來源與 `group` key 類型（不存 `description` / `message`）；V5 人員時間軸「依群組選人」（超過 20 人依期間時數截取並提示）。
  - **RBAC 敏感變更**(`deploy/gateway-rbac.yaml`,待 Claude 審查):新增 `netops.ad-object-page.read`、`netops.ad-object.resync`、`netops.ad-vpn-group.write`(皆僅授 `netops-admin`),僅於 `netops.vpn-page.personal` 納入 `netops.ad-object.read`,維持 `netops-viewer` 零 AD 物件權限。
- 檔案:見 `BackendCorrection.md` 與 `FrontendCorrection.md` 同日紀錄
- 驗證:後端 967/967 通過、前端 64 檔 / 514 測試通過、OpenAPI 產生通過,報告 `docs/archive/test-reports/2026-12-11-ao-3-4-objects-vpn.md`

## 2026-12-10 AD receiver 正式區非同步轉送一份到測試區(D52)
- 工作項目:AD receiver 正式區轉送測試區(`feature/ad-receiver-mirror`;需求方 2026-12-10 決定,`docs/ARCHITECTURE.md` D52)
- 內容:GSMC-DC1 的 Agent 僅送正式區,不改 DC 與 Agent;由正式區 `netops-ad-receiver` 在寫入 Redis 成功後於背景非同步轉送一份已驗證與白名單過濾的 `/ad/v1/logs`、`/ad/v1/heartbeat`、`/ad/v1/directory`(再 gzip)到測試區 `netops-ad-receiver`。僅 `GW_ENV=prod` 可開啟轉送並防循環,僅 `GW_ENV=test` 可憑專用轉送 Token(`*_FILE`,接收端存 SHA-256)與允許 DC 名單接受轉送(身分以測試區 Token 對應表為準);測試區回應(含 `directoryResync` 立即同步)不回傳給 Agent;去重沿用既有機制。
- 檔案:見 `BackendCorrection.md` 同日紀錄
- 驗證:見 `docs/archive/test-reports/2026-12-10-ad-receiver-mirror.md`

## 2026-12-10 AO-2 AD 目錄快照接收、SQL Server 5 張表與背景寫入工作(AO-2a / 2b / 2c)
- 工作項目:AO-2(`docs/AD-OBJECT-VPN-PLAN.md` §4.2、§4.3、§5.1、§5.2、§8、§11 Q16–Q18;MR !294、!295、AO-2c)
- 內容:完成 AO-2 完整後端管線(Gemini 實作、Claude 審查):(1)AO-2a(!294)於 SQL Server 2012 `netops` schema 新增 `ad_object`、`ad_group_member`、`ad_object_change`(`DENY UPDATE, DELETE`)、`ad_vpn_group`、`ad_sync_run` 與 `infra/db/ad-directory.ts` 具名函式(含 M1 成員存在檢查);(2)AO-2b(!295)於 `netops-ad-receiver` 新增 `POST /ad/v1/directory`(gzip 防壓縮炸彈 ≤ 8 MB、屬性白名單再過濾、網域核對、`runId+segment` 冪等寫入 Redis Stream `netops:ad:dir` TTL 2 天)與心跳 `directory` / `directoryResync`;(3)AO-2c 於 `netops-api` 新增單一容器背景寫入工作(`dir-writer` consumer group、分段收齊單一交易套用、30 分鐘逾時丟棄 `discarded`、重啟 pending 接續、20% 刪除門檻防護、N1 刪除補 `member_remove`、N4 略過未對應成員寫 `ad_sync_run.message`),開放 `GET /api/netops/ad/directory-status` 與 `POST /api/netops/ad/directory-resyncs`(5 分鐘冷卻 429 帶 `details.retryAfter`),於 `deploy/gateway-rbac.yaml` 登記 `netops.ad-object.{read,write}`(只給 `netops-admin`),並補齊 `deploy/RUNBOOK-ad.md` §10、`docs/API.md` §6.5 / §6.7、`docs/DATABASE.md` §5、`docs/HANDOFF.md`。
- 檔案:`backend/src/{infra/db/ad-directory.ts,infra/db/schema.ts,infra/redis/ad-receiver.ts,infra/redis/ad-directory.ts,ad-receiver/*,modules/ad-directory/*,app.ts,config.ts,openapi.ts}`、`backend/db/migrations/20261210071320_ao2a-ad-directory/*`、`backend/.env.example`、`deploy/{gateway-rbac.yaml,RUNBOOK-ad.md}`、`docs/{API.md,DATABASE.md,PROJECT-MAP.md,HANDOFF.md}`
- 驗證:詳見各批測試報告 `docs/archive/test-reports/2026-12-10-ao-2{a-directory-schema,b-directory-receiver,c-directory-writer}.md`。

## 2026-12-10 VP-6 VPN 登入失敗 AI 撞密碼研判(`kind: "vpn"`)
- 工作項目:VP-6(`feature/vpn-ai-kind`;`docs/VPN-REPORT-PLAN.md` §5.4、§7、`docs/GEMINI-PROMPT-VP6-SI-FIX.md` 第四批)
- 內容:`POST /api/netops/ai/explanations` 新增 `kind: "vpn"`，後端 `vpnQuerySvc.failuresForAi()` 僅向 ClickHouse 讀取彙整統計（期間、整體失敗 KPI、來源 IP 失敗次數、嘗試不同帳號數、是否曾成功、地區、每日趨勢），完全不呼叫 `failureEventsPage`，且不附 IP 對照表與知識庫筆記，嚴格確保不送帳號原文、個資與原始 log。前端 VPN 使用紀錄 › 登入失敗分頁掛上共用 `AiExplainPanel`（「AI 判斷撞密碼」），沿用既有權限節點 `netops.vpn-page.ai`（不動 `deploy/gateway-rbac.yaml`）。
- 檔案:`backend/src/modules/ai/{core/vpn-explain.ts,service.ts,routes.ts}`、`backend/src/modules/vpn/query-service.ts`、`backend/src/app.ts`、`backend/test/{helpers.ts,unit/vpn-ai.test.ts}`、`frontend/src/{api/ai.ts,composables/useAiExplain.ts,composables/useVpn.ts,pages/firewall/Vpn.vue,components/vpn/VpnFailuresTab.vue}`、`frontend/test/vpn.mount.test.ts`、`docs/API.md`
- 驗證:後端 `typecheck` / `build` / `npm test`（920/920 通過），前端 `typecheck` / `build` / `npm test`（62 檔 / 503 測試通過），報告 `docs/archive/test-reports/2026-12-10-vpn-ai-kind.md`

## 2026-12-10 企劃:AD 網域物件與 VPN 群組連動(AO)、Windows 更新 KB 目錄與 Agent 派送(KB)
- 工作項目:AO-0 ~ AO-6、KB-0 ~ KB-5(RustIt RU-1 ~ RU-4)(只寫企劃,不改程式碼)
- 內容:需求方 2026-12-10 要求。AO:AD Agent 新增目錄同步(DC 本機 LDAP、屬性白名單、增量 + 每日完整快照),快照存 SQL Server `netops`,VPN 使用紀錄加群組欄位、「VPN 群組」分頁與權限盤點,AD 網域新增「網域物件」頁。KB:以 WSUS(經 ad-agent)+ SmartIT + MSRC + release health 建 KB 目錄、公司狀態與事件單連動、分環派送;需求方同日決定不用 RustIt,安裝由 ad-agent 在 WSUS 依環核准(A)、移除由 GPO 排程工作 + 共用資料夾工作清單(B),ad-agent 新增拉工作通道。AD 實況(3 台 DC、VPN 86 人、WSUS GPO 指向 10.10.130.213)為 GSMC-DC1 唯讀查詢結果。待需求方決定各文件 §11
- 檔案:`docs/AD-OBJECT-VPN-PLAN.md`、`docs/WINUPDATE-KB-PLAN.md`
- 驗證:文件修改,無程式測試

## 2026-12-09 VPN 使用紀錄企劃依審查修正
- 工作項目:VP-0 ~ VP-6(只改企劃,不改程式碼)
- 內容:依 Claude 審查修正 `docs/VPN-REPORT-PLAN.md` 11 項:狀態改為 SmartIT 已完成、待 Q1–Q9、Q11;GlobalProtect 轉送格式沒有 `seqno`,需求方決定不請網管加欄位,改以 `time + user + machine + eventId + stage + status + publicIp` 組合欄位去重;日結改 03:00(排在 RP 每日統計 03:30 前);帳號正規化改轉大寫對齊 Gateway 工號;權限拆 `netops.vpn.read`(統計)與 `netops.vpn-session.read`(個人明細),補 `netops.vpn-page.personal` / `.export` / `.ai` 按鈕;管理報告 `missingBySource` 加 `vpn`;選項 B 文字、G2 目前在線的資料來源;Q5 補查 Gateway 結果(沒有給其他系統的使用者查詢 API);新增 Q11 個資用途與告知
- 檔案:`docs/VPN-REPORT-PLAN.md`
- 驗證:文件修改,無程式測試

## 2026-12-08 SmartIT 端點資訊上正式區
- 工作項目:SI-0 ~ SI-6、P1 ~ P11;MR !258(標記 NAS 備份)、!259(文件)、!260(develop → main)、!261(正式區驗收報告)
- 內容:SmartIT 端點資訊整組第一次上正式區(Windows 更新合規、端點電腦、端點稽核、標記與事件單、P1–P11);端點標記與 AI 建議加入 NAS 每日備份。不需新的主機設定(主機 3 已有 SmartIT 連線設定與密碼檔)
- 檔案:`deploy/kb-backup/backup.sh`、`docs/SMARTIT-PLAN.md`、`docs/HANDOFF.md`
- 驗證:main pipeline 1606(deploy-prod、rbac-prod 成功);正式區只讀驗收 5 / 0,報告 `docs/archive/test-reports/2026-12-08-smartit-prod-acceptance.md`

## 2026-12-08 SmartIT P1–P11、「沒有趨勢科技」卡片、網通 / IT 專區 S18
- 工作項目:P1 ~ P11(`docs/SMARTIT-PLAN.md` §9);MR !248(P3–P6)、!249(P1)、!250(P7–P10)、!251(P2、P11)、!256(趨勢卡片、S18 專區);MR !258(標記加入 NAS 備份)
- 內容:Gemini 依提示詞開發、Claude 審查兩輪、測試區驗收。端點電腦頁新增專區、防毒、硬碟 / 記憶體 / SSD、Agent 版本與政策、久未重開機與機齡、離線但有 PA 流量等健康指標卡與篩選;Windows 更新合規頁新增微軟已知問題對照(P1,依 KB 比對)與 AI 更新建議(P2,按按鈕產生,不送個資);新增「端點稽核」頁(USB、軟體異動、外傳檔案統計、軟體授權;獨立權限 `netops.endpoint-audit.read`,只給 netops-admin;外傳只出統計)。需求方 12-08 決定:Agent 舊版維持非最新都算;防毒新增「沒有趨勢科技」卡片(`av=no-standard`);專區 = NaNa 部門代碼 S18 開頭,程式預設 `S18*`。
- 檔案:`backend/src/modules/endpoints/{health,known-issues,advice,audit-routes,audit-service,audit-utils}.ts`、`backend/src/infra/ms-release-health.ts`、`backend/src/infra/mssql/smartit-audit.ts`、`frontend/src/pages/smartit/{Audit,WinUpdate,Endpoints}.vue`、`deploy/gateway-rbac.yaml`、`docs/API.md` §17、`docs/SMARTIT-PLAN.md`、`docs/PROJECT-MAP.md`
- 驗證:測試區驗收:初驗通過 10、失敗 2(F1,見 BugFix.md)、略過 1;!254 修正後 P7、P8、冷讀取補驗通過,合計 13 / 0 / 1(略過 = 一般帳號 403,待需求方),報告 `docs/archive/test-reports/2026-12-08-smartit-p1-p11-acceptance.md`;MR !256 補驗 5 項通過。

## 2026-12-08 VPN(GlobalProtect)使用紀錄企劃
- 工作項目:VP-0 ~ VP-6(只寫企劃,不改程式碼;SmartIT 完成後開工)
- 內容:網管 12-08 來信要 VPN 報表(人員遠端登入活動時間,人資可能需要、內部統計人數與時間)。新增 `docs/VPN-REPORT-PLAN.md`:現況(GlobalProtect 有收但只留 Redis 2 天與 FTP 每日摘要,System log 沒收也不需要)、登入 / 登出配對規則、保存選項、VPN 使用紀錄頁與建議圖表、管理報告 R9 / R10、權限草案、待決 Q1–Q10。
- 檔案:`docs/VPN-REPORT-PLAN.md`
- 驗證:欄位對照 `PA-FORWARDING-SPEC.md` B.5、`pa-collector/netops_pa/records.py`、`modules/pa-events/core/paevents.js`;未執行測試(沒有程式變更)。

## 2026-12-08 SmartIT 端點資訊(SI-0 ~ SI-4):Windows 更新合規、端點電腦、標記
- 工作項目:SI-0 ~ SI-4(`docs/SMARTIT-PLAN.md`)
- 內容:需求方 2026-12-08 要求以 SmartIT(190)資料做基本資訊與主管要求的 Windows 更新合規,並可標記;新增側欄群組「SmartIT 端點資訊」(放在 AD 網域與事件與報告之間)。SmartIT 資料表關聯調查寫在 `docs/smartit/`;其他有用的功能寫在企劃 §9(規劃中,未做)。
- 檔案:`docs/SMARTIT-PLAN.md`、`docs/smartit/SCHEMA-ASSETS.md`、`docs/smartit/SCHEMA-POLICY.md`、`docs/API.md` §17、`docs/PROJECT-MAP.md`
- 驗證:見 `docs/archive/test-reports/2026-12-08-smartit-si.md`(後端單元測試、正式 SmartIT 資料離線試算、前端 mock 畫面檢查)

## 2026-12-04 事件處理企劃定案:時間線甘特圖、寫 SQL Server
- 工作項目:DB-0、DB-1、IR-1 ~ IR-5、RP-1 ~ RP-4(只改文件)
- 內容:需求方 K1–K4:加時間線 / 日曆甘特圖;事件單、每日統計、報告改寫 SQL Server `giganexus_gw` schema `netops`(ARCHITECTURE D51,修改 D20;AGENT §2、§7.2 加例外);主管不另開角色;其他 Q 照建議。
- 檔案:`docs/INCIDENT-REPORT-PLAN.md`、`docs/ARCHITECTURE.md`、`AGENT.md`
- 驗證:對照 Gateway / 附件服務 DATABASE.md 的 2012 限制與 schema 共用規則;未執行測試(沒有程式變更)。

## 2026-12-04 事件處理紀錄與管理報告企劃
- 工作項目:IR-1 ~ IR-4、RP-1 ~ RP-5(只寫企劃,不改程式碼)
- 內容:新增 `docs/INCIDENT-REPORT-PLAN.md`:事件單標記與處理時間軸(PA、AD 與之後的來源)、週 / 月 / 季管理報告(每日快照組合、與上一期比較、草稿發布)、權限草案、工作項目與待決事項 Q1–Q12。分工:Gemini 實作、Claude 審查。
- 檔案:`docs/INCIDENT-REPORT-PLAN.md`
- 驗證:對照 ARCHITECTURE D20 / D40 / §5、AGENT §7、`infra/store/`、ClickHouse 彙總表名稱;未執行測試(沒有程式變更)。

## 2026-12-03 AD / AV 正式區上架文件
- 工作項目:AV-6(只改文件,不改程式碼)
- 內容:新增 `docs/archive/PROD-RELEASE-AV.md`;`API.md` §6.2、§6.6、§10.5、§11 與錯誤代碼;`ARCHITECTURE.md` D50;`PROJECT-MAP.md`;`AD-VIZ-PLAN.md` 狀態;`RUNBOOK-prod.md` §10 SmartIT 與 NAS 分享名稱更正;`HANDOFF.md`;AV 測試報告封存到 `docs/archive/test-reports/`。AV-0 ~ AV-4 功能紀錄見各 MR(!202–!217)。
- 檔案:`docs/`、`deploy/RUNBOOK-prod.md`、`deploy/RUNBOOK-ad.md`
- 驗證:路由、參數、回應欄位對照 `backend/src/`;未執行測試(沒有程式變更);主機指令未實機執行。

## 2026-11-25 AD 系列文件補齊
- 工作項目:AD-1 ~ AD-3、AD-6(只改文件,不改程式碼)
- 內容:
  - `docs/API.md` §6:新增 `GET /ad/agents`(§6.3)、`GET/POST /ad/reconciliations`、`POST /ad/backfills`、`GET /ad/backfills/{id}`(§6.4)、接收容器介面(§6.5,含心跳 503 `NETOPS_AD_UNAVAILABLE`);明細新增 `computer`、`dcDomain`、`name` 條件與 `dcDomain`、`source`、`logEpoch`、頂層 `source`、`names`;心跳 `agent.skippedEvents`、`agent.sendRejectStreak`;註明 `netops.ad.read` 綁 PA AI 按鈕是刻意的;§8 補 `NETOPS_AD_*` 錯誤代碼。
  - `docs/AD-AGENT-PLAN.md`:§4.1(TypeScript、51295、127.0.0.1 + portproxy + 防火牆只放 DC IP)、§4.2(去重做法、水位只採信 ClickHouse)、§5(世代判定定案、`NETOPS_AD_SOURCE` 預設 `ftp`、路由名稱)、§3.2(`tickAgeMs`)、§3.3(水位決定起點)、§3.4(`installed.sha256`)、§6.1 路由名稱、§8 AD-3 列分工。
  - `docs/ARCHITECTURE.md` D49 補實作定案;`docs/PROJECT-MAP.md`、`docs/IMPL-PLAN.md` 同步 AD 現況(不列排程日期)。
- 檔案:`docs/API.md`、`docs/AD-AGENT-PLAN.md`、`docs/ARCHITECTURE.md`、`docs/PROJECT-MAP.md`、`docs/IMPL-PLAN.md`、`docs/DevelopmentProcess/NewFeatures.md`
- 驗證:以 `backend/src/modules/ad/`、`backend/src/ad-receiver/`、`backend/src/ingest/ad-*.ts`、`ad-agent/` 實際程式比對;文件與程式不一致處照程式寫(對帳路由名稱、`NETOPS_AD_SOURCE` 預設值、對帳結果不存檔)。

## 2026-11-24 AD-6 Claude 審查修正(!191)
- 工作項目:AD-6 審查修正(`docs/archive/reviews/2026-11-24-ad-gemini-fix-fe-ad6.md` !191 M1–M5、B2、Low 1–5;需求方 2026-11-24 決定 M3 / M4)
- 內容:
  - 合併修正後的 `origin/feature/ad-3-frontend`(!189),補齊前端 `api/ad.ts`、`Search.vue`、`Events.vue`、`mock/ad.ts` 的 `channelEvents` 顯示(M1)。
  - `backend/src/modules/ad/routes.ts` 補齊 `GET /v1/ad/days` OpenAPI 描述與 `x-gherkin` 的 `channelEvents`(M2)。
  - `adlog.js` 依需求方決定收斂 `SECURITY_ISSUE_IDS` 只留高風險 ID(4723 / 4742 / 一般群組變更與刪除只記錄不算 `isIssue`,特權群組維持 `privileged` 規則,M3);`toEvent` 的 Security 解析限定 `channel === 'Security'`(Low 2);5136 改以行首錨定 `lineField` 避免短標籤誤配並補真實中英文全文測試(Low 3);補 M4 新舊比對測試與報告紀錄;B2 `ad.test.ts` 改逐一比對舊鍵值並明列 4723 例外。
  - `deploy/RUNBOOK-ad.md` §9.3 Security Log 上限改為 `4194240` KB / `4293918720` bytes 並註明請 IT 在 DC 確認(M5),§9.1 補 4776(`Credential Validation`)與 4704(`Authorization Policy Change`)(Low 1)。
  - `ad-agent/src/filter.rs` 補 `0x00000017`、4662 大寫與 `%{...}` GUID 測試(Low 4);測試報告補記 4769 排除 `krbtgt/<REALM>`(Low 5)。
- 檔案:`ad-agent/src/filter.rs`、`backend/src/modules/ad/{core/adlog.js,routes.ts}`、`backend/test/unit/{ad.test.ts,ad6.test.ts}`、`frontend/src/{api/ad.ts,pages/ad/Search.vue,pages/ad/Events.vue}`、`frontend/mock/ad.ts`、`frontend/test/ad3.mount.test.ts`、`deploy/RUNBOOK-ad.md`、`docs/archive/test-reports/2026-11-24-ad-6.md`
- 驗證:見 `docs/archive/test-reports/2026-11-24-ad-6.md`

## 2026-11-24 AD-6 擴充 AD Agent 收集的事件範圍
- 工作項目:AD-6(`docs/AD-AGENT-PLAN.md` §9;依賴 !184、!186、!187、!190)
- 內容:
  - Rust Agent(`ad-agent/`):擴充 Security 記憶體 `HashSet` 預設白名單(+27 種 §9.2 量小事件 + 4616 排除 `LOCAL SERVICE` / `S-1-5-19` + 4624 登入類型 10 真人帳號預設收);4768 改為「失敗或 `TicketEncryptionType = 0x17`」;新增三個 §9.3 預設 `false` 高量開關(`include_kerberos_weak_tgs` 4769、`include_dcsync_4662` 4662、`include_gpo_change_5136` 5136)於 `config.rs`、`agent.toml.example`、`Install-NetOpsAdAgent.ps1` 與 `--check-config`。
  - 後端(`backend/src/modules/ad/core/adlog.js`、`ad-reader.ts`、`routes.ts`、`app.ts`):補齊 §9.2、§9.3 Security 事件中文名稱 / 說明與關鍵欄位解析(`TicketEncryptionType`、`ServiceName`、`TaskName`、`ServiceFileName`、`ObjectDN`、`AttributeLDAPDisplayName`、`SidHistory`、信任網域名稱、DCSync GUID、4624 登入類型等),並補 §9.1 System / Directory Service / DNS Server 事件名稱(`CHANNEL_EVENTS`,同步接進 ClickHouse `overview` 與 `GET /v1/ad/days`);沿用 `ad_events` 既有欄位,未改 schema / MV;FTP 對帳維持只算 v3 的 23 種。
  - 手冊(`deploy/RUNBOOK-ad.md`):新增 §9「稽核原則前提」(進階稽核子類別、4662 / 5136 SACL、Security Log 1–4 GB、`auditpol /get /category:*` 預期輸出)並於 §7.2 補 §9.2 與逐一開關實測事件量步驟(屬 `deploy/` 敏感變更,待 Claude 審查)。
- 檔案:`ad-agent/src/{filter.rs,config.rs,agent.rs,main.rs,agent/tests.rs}`、`ad-agent/agent.toml.example`、`ad-agent/scripts/{Install-NetOpsAdAgent.ps1,tests/Test-AgentScripts.ps1}`、`backend/src/modules/ad/{core/adlog.js,routes.ts}`、`backend/src/infra/clickhouse/ad-reader.ts`、`backend/src/app.ts`、`backend/test/{unit/ad.test.ts,unit/ad6.test.ts,integration/ad3.int.test.ts}`、`deploy/RUNBOOK-ad.md`、`docs/archive/test-reports/2026-11-24-ad-6.md`
- 驗證:見 `docs/archive/test-reports/2026-11-24-ad-6.md`

## 2026-11-23 AD 事件即時接收(AD-1)
- 工作項目:AD-1(`docs/AD-AGENT-PLAN.md`,ARCHITECTURE D49)
- 內容:DC Agent(AD-2)用的接收端 `netops-ad-receiver`(`POST /ad/v1/logs`、`/ad/v1/heartbeat`,port 51295)與 AD 事件進 ClickHouse / Parquet 的資料層。查詢切換、FTP 對帳補漏在 AD-3;第一台試裝 DC `GSMC-DC1`(`gsmc.com.tw`、`10.10.130.3`)。主機設定 `deploy/RUNBOOK-ad.md`。
- 檔案:見 BackendCorrection 同日紀錄
- 驗證:見 `docs/archive/test-reports/2026-11-23-ad-1.md`

## 2026-11-23 跨頁規則抽屜(Log 明細查詢、戰情室)
- 內容:Log 明細查詢、戰情室 Traffic Log 表與即時排行的規則名稱可點開安全規則內容抽屜(PR-4 原列「規則名稱可點開」的畫面接線)。沒有 `netops.pa-policy.read` 與預設規則顯示純文字;找不到規則或無快照時維持跳出提示、不開抽屜(需求方 2026-11-23 決定)。同批戰情室頂列整併(!179)。本筆補文件。
- 檔案:`docs/archive/WARROOM-PLAN.md`、`docs/WARROOM-DIRECTION-POLICY-PLAN.md` §3.3、`docs/PROJECT-MAP.md`、`docs/HANDOFF.md`;程式見 FrontendCorrection 同批 MR(!179、!180)
- 驗證:需求方測試區自測正常;正式區 !181 deploy-prod 成功(只更新前端,無權限 / 路由變更)

## 2026-11-20 PA 威脅特徵碼(TS-0~TS-4)文件統一
- 工作項目:TS-0~TS-4、ts-fix-1(`docs/archive/THREAT-SIGNATURE-PLAN.md`;需求方 2026-11-19 §1.2、2026-11-20 決定)
- 內容:防火牆 › 威脅特徵碼:收集器讀 PA 內容版本與特徵清單(只在版本變動時讀全清單)、版本差異歷史(基準日、`rebuilt`)、新特徵碼清單、命中比對(含 IP 與不含 IP 雙路由分權)、規則覆蓋缺口、AI 摘要、抽屜按需單筆查詢(`show threat id`)、戰情室新特徵提示、跨頁特徵碼抽屜(戰情室、安全事件、Log 明細、時段明細);ts-fix-1:PA 回 `Unknown` 佔位當查無、查無也附近 30 天命中數、AI 摘要新增高危 0 筆措辭。測試區已驗收(通過 11、失敗 0)。正式區收集器預設關閉。本筆統一補文件(功能分支依規定未改文件)。
- 檔案:`docs/API.md` §10.3、§14、`docs/archive/PA-LIVE-PLAN.md` §4、`docs/ARCHITECTURE.md` D22、`docs/IMPL-PLAN.md`、`docs/PROJECT-MAP.md`、`docs/HANDOFF.md`、`deploy/RUNBOOK-prod.md` §7–§8;程式見 BackendCorrection、FrontendCorrection 同批 MR(!164、!166、!168、!169、!172)
- 驗證:測試區驗收 2026-11-20(`docs/archive/test-reports/2026-11-20-ts-acceptance.md`、`2026-11-20-ts-fix-1-acceptance.md`):通過 11、失敗 0;未覆蓋:只有 `netops.pa-signature.read` 的帳號看不到 IP、PA 下一次內容更新後的版本差異與「新特徵」篩選(待補驗)

## 2026-11-19 PA 安全規則檢視(PR-0~PR-5)文件統一
- 工作項目:PR-0~PR-5(`docs/WARROOM-DIRECTION-POLICY-PLAN.md` §3;需求方 2026-11-18 Q3、Q4、2026-11-19 Q5、Q6)
- 內容:防火牆 › 安全規則:收集器讀 PA 安全規則、物件與命中數(依 PA 順序、物件展開、版本差異歷史)、排序檢查(衝突、被遮蔽、冗餘、過寬、未命中、無法判定)、AI 判讀(含回答驗證標註 `verify`)、規則圖(Zone 矩陣、順序條、Sankey)與匯出給外部 AI、規則 × IP 對照表(`ip-name-range-lookups`)。PR-0 實測證實現有 Key 用 op 即可讀規則,D22 不變。測試區已驗收。正式區收集器預設關閉。本筆統一補文件。
- 檔案:`docs/API.md` §10.3、§11、§13、`docs/archive/PA-LIVE-PLAN.md` §4、`docs/ARCHITECTURE.md` D22、`docs/IMPL-PLAN.md`、`docs/PROJECT-MAP.md`、`deploy/RUNBOOK-prod.md` §7;程式見 BackendCorrection、FrontendCorrection 同批 MR(!141、!145、!146、!148、!149、!151、!154、!157)
- 驗證:測試區驗收 2026-11-19(`docs/archive/test-reports/2026-11-19-pa-policy-acceptance.md`、`2026-11-19-pa-policy-reverify.md`):通過 11、部分 2、無法驗 1、失敗 0;未覆蓋:跨頁規則抽屜畫面未接、物件展開對照 PA Objects、viewer 匯出、5 分鐘冷卻(待補驗)

## 2026-11-18 戰情室進出方向(WD)文件統一
- 工作項目:WD-1~WD-3(`docs/WARROOM-DIRECTION-POLICY-PLAN.md` §2;需求方 2026-11-18 Q1、Q2)
- 內容:戰情室依連入 / 連出分方向:連出粒子反向、顏色區分、節點「入 / 出」數字、全部 / 連入 / 連出篩選;後端 `links` 多 `outConn` / `outDeny` / `outThreat`、`sources` / `segments` 多 `outConn`。需求方決定不做驗收。本筆統一補文件。
- 檔案:`docs/API.md` §12、`docs/IMPL-PLAN.md`、`docs/PROJECT-MAP.md`;程式見 BackendCorrection、FrontendCorrection 同批 MR(!139、!140)
- 驗證:單元與前端掛載測試(見 MR);測試區真實流量、效能回歸未做(需求方不驗收)

## 2026-11-18 網段設定(SG-0~SG-4)文件統一
- 工作項目:SG-0~SG-4(ARCHITECTURE D46–D48;需求方 2026-11-17 Q1–Q6、2026-11-18 Q7–Q10)
- 內容:戰情室右側內部網段改在畫面維護(網通設定 › 網段設定):清單與驗證、版本號與 409 衝突、儲存前預覽近 5 分鐘、JSON 匯入 / 匯出;搭配 IP 對照表 A(未分類 IP 協助分類)、B(從對照表網段列匯入)、C(對照表顯示網段)、D(戰情室滑過節點帶設備名稱);`warroom.json` 寫入前存 `history/`(20 份),NAS 每日備份加 `warroom/`;戰情室右側連線聚集到核心;D45 範圍變更:`/pa-live/warroom`、`/pa-live/risk` 不再回 `names`,名稱只經 `POST /ip-name-lookups`。本筆統一補文件(功能分支依規定未改文件)。
- 檔案:`docs/API.md` §12、`docs/ARCHITECTURE.md` D45 / D46–D48、`docs/IMPL-PLAN.md`、`docs/PROJECT-MAP.md`、`docs/HANDOFF.md`、`deploy/RUNBOOK-prod.md` §7;程式見 BackendCorrection、FrontendCorrection 同批 MR(!128–!132)
- 驗證:測試區驗收 2026-11-18(`docs/archive/test-reports/2026-11-18-segment-settings-acceptance.md`):21 項通過;未覆蓋:滑鼠拖曳、history 20 份上限、#11 #12、#22 NAS 備份

## 2026-11-14 IP 對照表(AC3)
- 工作項目:AC3(ARCHITECTURE D45;需求方 AQ1–AQ3;前端頁面需求方 2026-11-13 改交 Claude)
- 內容:網通知識 › IP 對照表(只給網管):單筆新增 / 修改 / 刪除、Excel / CSV 範本下載、匯入先預覽差異(整份取代)再確認、匯出。PA 各畫面 IP 旁顯示名稱(看得到 PA 就看得到)、Log 明細匯出多來源 / 目的名稱欄、Log 明細可用使用者 / 部門查(API 端換成 IP 範圍)、AI 提示詞附名稱(不遮罩)。
- 檔案:見 BackendCorrection、FrontendCorrection 同日紀錄;`docs/API.md` §11、`deploy/gateway-rbac.yaml`
- 驗證:單元測試(核心、Excel / CSV、API、名稱搜尋 = IP 搜尋、日誌不含姓名部門、rbac viewer 沒有節點)、前端元件測試;mock 下 1440 / 375 px

## 2026-11-13 AI 分析、問答、外部 IP 學習改查 ClickHouse(AC2)
- 工作項目:AC2(ARCHITECTURE D44、D25 ③;需求方 AQ2、AQ4)
- 內容:AI 的資料來源依 `NETOPS_AI_SOURCE` 切換(測試區 clickhouse、正式區 C6 前 ftp,舊路徑保留)。ClickHouse 來源:分析最長 92 天,最近 30 天用原始 TRAFFIC 建的每小時摘要、更早用每天 / 每小時彙總並註明較粗;問答查原始 TRAFFIC 30 天與威脅類 90 天,15 筆範例,不再掃 FTP,超過保留期限的部分標示;外部 IP 學習上限 30 天。畫面:分析對話框「超過 30 天的資料較粗」、問答顯示 ClickHouse 的查詢結果與略過的期間。
- 檔案:見 BackendCorrection、FrontendCorrection 同日紀錄;`docs/API.md` §10
- 驗證:單元 / fixture 測試、整合測試(CI);測試區 3 天內筆數比對與回應時間待上架後確認

## 2026-11-13 對帳後每日同步解密 / GlobalProtect / User-ID / AD(AC1)
- 工作項目:AC1
- 內容:每天自動對帳後從 FTP 匯入這四類(不進 ClickHouse,FTP 只留 10 天);FTP Log 檔案頁顯示保留期限內每天是否已匯入。`NETOPS_DAILY_SYNC=0` 關閉。
- 檔案:見 BackendCorrection、FrontendCorrection 同日紀錄;`docs/API.md` §5.4
- 驗證:單元測試;測試區連續 3 天自動匯入待上架後確認

## 2026-11-13 AI 改用 ClickHouse、PA 頁面 AI 功能、IP 對照表(規劃)
- 工作項目:AC1–AC7(新階段)
- 內容:需求方決定 AI 分析 / 問答 / 外部 IP 學習改查 ClickHouse、解密等在對帳後自動同步、PA 頁面新增 6 項 AI 功能、新增 IP 對照表(IP 自動帶出名稱)。只寫計畫,未改程式。
- 檔案:`docs/IMPL-PLAN.md`(AC)、`docs/ARCHITECTURE.md`(D44、D45、Q8)、`docs/HANDOFF.md`
- 驗證:文件變更,無程式測試

## 2026-11-13 對帳 08:10、自動補漏(FTP 只保留 10 天)
- 工作項目:C3
- 內容:需求方決定 FTP 只保留 10 天、對帳改每天 08:10、對帳發現缺口自動補漏(可用環境變數關閉,超過 FTP 保留期限仍有缺口記 warn)。細節見 API.md §5.3、ARCHITECTURE D43。
- 檔案:見後端修改紀錄

## 2026-11-13 Log 明細查詢加威脅 log(V-b2 驗收 C7 第二輪)
- 工作項目:V-b2 驗收追加
- 內容:需求方決定 Log 明細查詢可查威脅 log(類型、威脅名稱、嚴重度)、國家分來源 / 目的、流量類抽屜不顯示嚴重度、私有網段不當國家(C7b)。細節見 API.md §4.3、IMPL-PLAN「V-b2 驗收追加」。
- 檔案:見後端與前端修改紀錄
- 驗證:見 MR

## 2026-11-13 C3–C5、V-a / V-b 測試區收尾
- 工作項目:C1–C5、V-a、V-b
- 內容:IMPL-PLAN 狀態更新(C1–C5、V-a 測試區完成,V-b 上線待畫面驗收);HANDOFF 新增「2026-11-13」:本批合併、部署與資料回填、待測與觀察清單、後續工作
- 檔案:`docs/IMPL-PLAN.md`、`docs/HANDOFF.md`

## 2026-11-12 C5 PA 精準查詢
- 工作項目:C5(D31、CQ6、CQ7;E4 結果)
- 內容:PA 精準查詢 API(`/pa-query/status`、`/pa-query/jobs`)、權限 `netops.pa-query.read`(只給 netops-admin)、按鈕 `netops.pa-live.query`;API.md §2、§3.3、§8;Gherkin `pa-query/query.feature`;PA-LIVE-PLAN §4 鍵表;HANDOFF-GEMINI-VIZ §10
- 檔案:`docs/{API,IMPL-PLAN,PA-LIVE-PLAN,PROJECT-MAP,HANDOFF-GEMINI-VIZ}.md`、`docs/Gherkin/`

## 2026-11-11 C3:PA 查詢只用 ClickHouse(推翻並行 2 週)
- 工作項目:C3
- 內容:需求方決定捨棄 FTP 查詢路徑、對帳改 01:00;ARCHITECTURE D43;API.md §4.1–§4.3、§5.3、§8;Gherkin `pa/overview.feature`、`pa-events/overview.feature`、`pa-log-searches/search.feature` 改寫;IMPL-PLAN、HANDOFF。
- 檔案:`docs/{API,ARCHITECTURE,IMPL-PLAN,HANDOFF,PROJECT-MAP}.md`、`docs/Gherkin/`

## 2026-11-11 V-a 熱力圖資料層
- 工作項目:V-a(第 1–4、6 步;第 5 步冷路由等 C4)
- 內容:活動熱力圖 API(年 / 月 / 日,traffic / deny / threat,`ad` 回 409 預留)與時段明細 API(30 秒同步、超過轉工作、熱 / 冷分界;冷歸檔未提供回 409 `NETOPS_COLD_ARCHIVE_DISABLED`,冷查詢鎖 429 介面已保留);API.md §4.4、§8;Gherkin `pa/heatmap.feature`;PA-LIVE-PLAN §4 加 `netops:cold:lock`、快取 `pa-heat` / `pa-slice`
- 檔案:`docs/{API,IMPL-PLAN,PA-LIVE-PLAN,PROJECT-MAP}.md`、`docs/Gherkin/{pa/heatmap.feature,README.md,check-scenarios.mjs}`

## 2026-11-11 C3 查詢切換(第 3 批:FTP 對帳與補漏)
- 工作項目:C3
- 內容:FTP 與 ClickHouse 每日對帳(每小時筆數,0.5% 門檻)與手動補漏 API;API.md §5.3、§8;ARCHITECTURE D33 補實作方式;PA-LIVE-PLAN §4 加 `netops:cache:*`、`netops:backfill:*`;Gherkin `ftp/pa-recon.feature`(畫面不在這次,補在 MR 給 Gemini 的待辦)。
- 檔案:`docs/{API,ARCHITECTURE,IMPL-PLAN,PA-LIVE-PLAN,PROJECT-MAP}.md`、`docs/Gherkin/ftp/pa-recon.feature`

## 2026-11-11 C3 查詢切換(第 2 批:Log 明細)
- 工作項目:C3
- 內容:Log 明細查詢可查 ClickHouse(`source`,預設仍 FTP;並行對帳 2 週無未處理缺口後由需求方把 `NETOPS_PA_DETAIL_SOURCE` 改 auto);API.md §4.3;Gherkin `pa-log-searches/search.feature` 加 C3 場景;前端 `api/pa.ts` 的 `PaSearchBody`、`PaSearchResult` 加 `source`(畫面不改)。
- 檔案:`docs/{API,IMPL-PLAN}.md`、`docs/Gherkin/pa-log-searches/search.feature`、`frontend/src/api/pa.ts`

## 2026-11-11 C3 查詢切換(第 1 批:總覽與安全事件)
- 工作項目:C3
- 內容:流量總覽、篩選選項、安全事件(威脅、URL、資料過濾、WildFire)可查 ClickHouse,API 多 `source`、`topsUntil`,其他欄位不變;ARCHITECTURE 新增 D42(ClickHouse 每小時摘要);API.md §4.1、§4.2、§8;Gherkin `pa/overview.feature`、`pa-events/overview.feature` 加 C3 場景;前端 `api/pa.ts`、`api/paEvents.ts` 加 `source` 參數與型別(畫面不改)。
- 檔案:`docs/{API,ARCHITECTURE,IMPL-PLAN,PROJECT-MAP}.md`、`docs/Gherkin/`、`frontend/src/api/{pa,paEvents}.ts`

## 2026-11-11 熱力圖、儀表板與偵測規則引擎規劃(V-a–V-d)
- 工作項目:V-a、V-b、V-c、V-d(規劃)
- 內容:需求方 2026-11-11 提出 GitHub 風格熱力圖、冷熱資料反查、ECharts 儀表板、動畫與偵測規則引擎,並決定 V1–V10。新增設計文件(DDL、API、規則 1–7、元件介面、資源估算、待決 X1–X16)與給 Gemini 的交接規格;ARCHITECTURE 新增 §3.2 D34–D41、§5 權限節點、Q7;IMPL-PLAN 新增 V-a–V-d。熱力圖每小時 / 每天彙總保留 5 年、每 5 分鐘 1 年,和 CQ12(分維度每小時彙總 13 個月)的差異是需求方 2026-11-11 改的。只改文件,API.md 在實作 MR 才改。
- 檔案:`docs/archive/VIZ-RULES-DESIGN.md`、`docs/archive/HANDOFF-GEMINI-VIZ.md`、`docs/{ARCHITECTURE,IMPL-PLAN}.md`

## 2026-11-10 C1 ClickHouse POC 與容量實測
- 工作項目:C1
- 內容:測試區 ClickHouse 容器與資料表(細節見 BackendCorrection 同日紀錄);匯入 FTP 一整天 TRAFFIC 實測容量與查詢,手冊 §4 換成實測值(每筆 20.6 bytes、30 天約 7–11 GB、Parquet 一年 80–122 GB),§7.1 `dst` 加 bloom_filter、§7.4 網段查詢改 `BETWEEN`、§10.2 補實作差異、§10.3 TTL 定案;IMPL-PLAN C0 補 E2 / E5 建議數字、C1 狀態。
- 檔案:`docs/archive/test-reports/2026-11-10-clickhouse-c1.md`、`docs/{IMPL-PLAN,PA-LOG-CLICKHOUSE-GUIDE,HANDOFF,PROJECT-MAP}.md`

## 2026-11-10 PA log 高吞吐架構決策核准(ClickHouse,CQ1–CQ14)
- 工作項目:C0–C6
- 內容:需求方 2026-11-10 核准 !52 手冊 §12 的 14 項決策(原話「全部照建議」)。ARCHITECTURE §3.1 D27–D33 改為已核准,寫明前置條件(CQ2 正式區資源、CQ3 待 FTP 保留期限、CQ6 網通開 Log 權限、CQ9 網通改轉送格式);D16、D20、D21、D22、D26 原文保留並加註「由 D2x 修改」;§5 加按鈕 `netops.pa-live.query`、viewer 排除 `netops.pa-query.read`;Q6 結案。AGENT §0、§2、§7.2 改寫「不寫資料庫」「原始 log 不存本機」「欄位不新增」並列出例外與依據。IMPL-PLAN C0 改為外部前置事項 E1–E6(誰、做什麼),C1–C6 改為已核准並列前置與負責人。手冊 §12 加「決定」欄,威脅類 TTL 改 90 天(CQ12),權限表註明只給 admin(CQ7)。只改文件。
- 檔案:`AGENT.md`、`docs/ARCHITECTURE.md`、`docs/IMPL-PLAN.md`、`docs/PA-LOG-CLICKHOUSE-GUIDE.md`

## 2026-11-10 R1:提高 TRAFFIC 即時 log 串流上限
- 工作項目:R1(需求方決定提高上限;細節見 BackendCorrection 同日紀錄)
- 內容:即時串流每秒檢查、每個 tick 最多讀 / 送 1500 筆(原每 2 秒 200 筆),TRAFFIC 約 120 筆/秒時畫面可看到全部。
- 檔案:`backend/src/modules/pa-live/live-routes.ts`

## 2026-11-10 R1:威脅類即時 log 帶出來源 Port
- 工作項目:R1(需求方 2026-11-10 決定補;細節見 BackendCorrection / FrontendCorrection 同日紀錄)
- 內容:威脅、URL、資料過濾、WildFire 的即時 log 新增來源 Port(`sport`)與目的 NAT Port(`natDport`)欄位,即時監控威脅表格顯示「來源 Port」。需求方須在 PA 的 HTTP Payload Format 加這兩個變數。
- 檔案:`pa-collector/netops_pa/records.py`、`frontend/src/pages/firewall/Live.vue`、`docs/PA-FORWARDING-SPEC.md`

## 2026-11-10 PA log 高吞吐架構提案(ClickHouse,待核准)
- 工作項目:C0–C6(規劃中)
- 內容:依需求方 2026-11-10 需求撰寫企劃與開發手冊 `docs/PA-LOG-CLICKHOUSE-GUIDE.md`:Syslog 即時串流 → Redis Stream(沿用)→ ClickHouse 30 天 → NAS Parquet 冷歸檔;PA SDK 只做精準查詢。容量以實測(約 1,000 萬筆 / 天)重算,主機與 NAS 資源以唯讀指令查詢;和 D20、D21、D22、D26 衝突處列為待決策 CQ1–CQ14。ARCHITECTURE 新增 §3.1 D27–D33(提案)、Q6;IMPL-PLAN 新增 C0–C6(規劃中)。只改文件,不改程式。
- 檔案:`docs/PA-LOG-CLICKHOUSE-GUIDE.md`、`docs/ARCHITECTURE.md`、`docs/IMPL-PLAN.md`

## 2026-11-09 R1 測試區收集器開關與 R1 安全取捨定案
- 工作項目:R1
- 內容:需求方 2026-11-09 決定:測試區要有按鈕停用 / 開啟收集器(輪詢「手動開關」);R1-1~R1-4 接受;viewer 可以匯出 Log 明細(HANDOFF j)。記為 ARCHITECTURE D26。做法:環境變數仍是總開關,按鈕只切換暫停 / 繼續(Redis `netops:pa:control`,PA-LIVE-PLAN §4);接收暫停時丟棄並計數,不關 port。IMPL-PLAN D2 加「正式區發佈 A1、R1 路由草稿」「正式區 PA 管理介面換公司 CA 憑證」。
- 檔案:`docs/ARCHITECTURE.md` D26、`docs/archive/PA-LIVE-PLAN.md` §4、§8、`docs/PA-FORWARDING-SPEC.md` F.4.0、`docs/IMPL-PLAN.md` D2、`docs/API.md` §2、§3.2、§8、`docs/HANDOFF.md`

## 2026-11-09 A1 盤點定案:翻譯與整理筆記不搬
- 工作項目:A1
- 內容:需求方 2026-11-09 依 `docs/archive/AI-FEATURE-INVENTORY.md` 決定:翻譯(#5)與整理筆記(#6,選項 C)不搬;外部 IP 自動學習(#9)照現在做法(直接寫入、標「自動學習」,不加「待確認」);其餘照建議。盤點文件 §1 與表格標為定案,ARCHITECTURE D25 補 ⑤,IMPL-PLAN A1 第 2、3 步拿掉翻譯與整理筆記。程式在 `fix/a1-core-trim`(核心)、`feature/a1-ai-api`(!35)、`feature/a1-ai-frontend`(!36)拿掉。
- 檔案:`docs/archive/AI-FEATURE-INVENTORY.md`、`docs/ARCHITECTURE.md` D25、`docs/IMPL-PLAN.md` A1

## 2026-11-06 A1 決定與 AI 功能盤點
- 工作項目:A1
- 內容:記錄需求方 2026-11-06 的決定為 ARCHITECTURE D25:AI 只用一個權限 `netops.ai.use`;向量同步與每天 03:00 的外部 IP 自動學習等舊版 IIS 停用後才開(測試區一直關,預設值維持關閉,正式區切換步驟寫在盤點文件 §4);問答送給模型的 15 筆範例紀錄與 AD 訊息前 400 字照舊版,為 AGENT.md §7.4 的例外。依「功能不用全部搬」新增 `docs/archive/AI-FEATURE-INVENTORY.md`:舊版 14 項 AI 相關功能 × 舊版位置、新版狀態、成本、風險、建議;整理筆記的三個選項(照舊直接寫入 / 先回草稿 / 不搬)。舊版主機與路徑沒有文件記載,舊版使用量未查到,文件列出要在舊版主機唯讀查的項目。本次不改程式,需求方決定後再從 !35 / !36 拿掉不搬的功能。
- 檔案:`docs/archive/AI-FEATURE-INVENTORY.md`、`docs/ARCHITECTURE.md` D25、`docs/API.md` §10

## 2026-11-05 S0 完成:測試區驗證通過、R1 連線最長 5 分鐘
- 工作項目:S0、R1
- 內容:NetOps !32 合併部署後在測試區驗證 SSE,全部通過(不被緩衝、單一連線 375 秒不中斷、斷線重連序號接續、BFF 沒有斷路器紀錄),S0 改為完成,不改 Gateway、不改輪詢。依需求方決定:R1 單一連線最長 5 分鐘、SSE 寫法規則寫進 PA-LIVE-PLAN §7、§8;驗證路由由需求方在 GigaItApp 停用。
- 檔案:`docs/archive/test-reports/2026-11-05-s0-sse.md`、`docs/archive/PA-LIVE-PLAN.md`、`docs/IMPL-PLAN.md`、`docs/HANDOFF.md`
- 驗證:Claude 內建瀏覽器(需求方登入)同源 `EventSource` 與 `fetch` 串流各一條共 6 分鐘;主機 2 唯讀 `docker logs`(BFF、`netops-api`)

## 2026-11-05 S0 串流驗證:SSE 驗證路由與腳本
- 工作項目:S0
- 內容:新增 SSE 驗證路由 `GET /api/netops/pa-live/stream-test` 與驗證腳本,作為 A1(AI 問答串流)與 R1(即時監控)的共同前提。檢查 Gateway `develop` 的 Nginx 與 BFF 後判定不需改 Gateway:Nginx 依 `X-Accel-Buffering: no` 關閉緩衝、BFF 串流轉送且 undici `bodyTimeout` 是閒置時間、斷路器只計標頭前的失敗。AGENT §7.3 加 SSE 例外說明。測試區驗證待合併部署後進行。
- 檔案:`backend/src/modules/pa-live/routes.ts`、`backend/scripts/sse-probe.mjs`、`docs/API.md` §3.1、`docs/archive/test-reports/2026-11-05-s0-sse.md`(草稿)、`AGENT.md` §7.3、`docs/IMPL-PLAN.md`、`docs/PROJECT-MAP.md`、`docs/HANDOFF.md`
- 驗證:見 `BackendCorrection.md` 同日紀錄

## 2026-11-04 重新規劃:取消 AI 中控台、PA 即時監控、不寫資料庫
- 工作項目:S0、A1、R0–R2(新增)
- 內容:使用者與系統、網通開會後決定:取消 AI 中控台,舊版 AI 功能搬進 `netops-api`,直接呼叫 AI 主機 `10.10.130.46`(`.45` 配置相同);防火牆群組新增「即時監控」選單,用官方 pan-os-python SDK 輪詢設備狀態並接收 HTTP Log Forwarding,資料放 NetOps 自己的 Redis(log 保留 2 天);不寫入資料庫,歷史用 FTP 事後查詢;第一版只讀,封鎖 IP 排 R2。ARCHITECTURE 新增 D19–D24,改寫 D7、D8、D10、D16、D17、D18;AGENT §7.2 原始 log 規則加 Redis 例外。程式尚未改動。
- 檔案:`docs/archive/PA-LIVE-PLAN.md`(新)、`docs/ARCHITECTURE.md`、`docs/IMPL-PLAN.md`、`docs/FLOW-ARCHITECTURE.md`、`AGENT.md`、`docs/PROJECT-MAP.md`、`docs/UI-GUIDE.md`、`docs/HANDOFF.md`
- 驗證:文件交叉引用核對;未實作。同日定案 P3–P7:主機 2 測試區容器內唯讀量測 FTP(TRAFFIC 每天約 1,000 萬筆、4.6–6.8 GB),TRAFFIC 改 Syslog、統計 1 天 / 明細 1 小時,其他類型 2 天;Redis 2 GB + RDB;沿用 Qdrant、翻譯沿用 LLM;Gateway 登記 51293 / 51294 與 Python

## 2026-11-03 收工:B2 完成、交接與待決定事項
- 工作項目:B2、D1
- 內容:B2 四批(!8–!11)合併並部署測試區,IMPL-PLAN、PROJECT-MAP、ARCHITECTURE 狀態更新為完成。HANDOFF 新增「2026-11-03 收工」:明天的合併順序、D1 下一步(跨 repo,要使用者同意)、待使用者決定的 6 件事、舊版知識庫複製前先備份。依 Gherkin 規格(!18)發現的不一致修正文件:工作上限依類型分開計算、AD 檔案清單每人保留 10 筆(API.md §1.1、§5.2);下載為 GET 不需 CSRF(IMPL-PLAN F1)。
- 檔案:`docs/HANDOFF.md`、`docs/IMPL-PLAN.md`、`docs/PROJECT-MAP.md`、`docs/ARCHITECTURE.md`、`docs/API.md`
- 驗證:對照 `develop`、各 MR 狀態與程式(`backend/src/infra/jobs/index.ts`、`backend/src/modules/pa/log-routes.ts`)

## 2026-11-03 F1 完成:文件整理
- 工作項目:F1
- 內容:依主串規則,功能 MR(!16 起)不改 PROJECT-MAP、HANDOFF、IMPL-PLAN,F1 完成後在本 MR 一次整理:專案地圖的 `frontend/` 目錄與「要改 X」、測試地圖、已知差異;IMPL-PLAN 與 HANDOFF 的 F1 狀態與 MR 合併順序。只改 F1 段落。
- 檔案:`docs/PROJECT-MAP.md`、`docs/HANDOFF.md`、`docs/IMPL-PLAN.md`
- 驗證:對照 `frontend/` 實際目錄;code-reviewer 審查

## 2026-11-03 F1 第 3 批:收尾
- 工作項目:F1
- 內容:移除 `frontend/` 的佔位頁與連線驗證卡片;舊版程式依 D12、D18 保留到舊版停用;細節見 `FrontendCorrection.md`。
- 檔案:`frontend/`、`docs/`
- 驗證:見 `FrontendCorrection.md` 同日紀錄

## 2026-11-03 F1 第 2 批:知識庫
- 工作項目:F1
- 內容:知識庫改用新版畫面並串接後端;AI 相關功能連到舊版(D17);細節見 `FrontendCorrection.md`。
- 檔案:`frontend/`、`docs/`
- 驗證:見 `FrontendCorrection.md` 同日紀錄

## 2026-11-03 F1 第 2 批:Log 明細查詢
- 工作項目:F1
- 內容:防火牆與 AD 的 Log 明細查詢改用新版畫面;PA、AD 都串接後端;細節見 `FrontendCorrection.md`。
- 檔案:`frontend/`、`docs/`
- 驗證:見 `FrontendCorrection.md` 同日紀錄

## 2026-11-03 F1 第 2 批:流量總覽
- 工作項目:F1
- 內容:流量總覽改用新版畫面並串接後端;細節見 `FrontendCorrection.md`。
- 檔案:`frontend/`、`docs/`
- 驗證:見 `FrontendCorrection.md` 同日紀錄

## 2026-11-03 F1 第 2 批:安全事件
- 工作項目:F1
- 內容:安全事件改用新版畫面並串接後端;細節見 `FrontendCorrection.md`。
- 檔案:`frontend/`、`docs/`
- 驗證:見 `FrontendCorrection.md` 同日紀錄

## 2026-11-03 F1 第 2 批:AD 事件總覽
- 工作項目:F1
- 內容:AD 事件總覽改用新版畫面並串接後端;細節見 `FrontendCorrection.md`。
- 檔案:`frontend/`、`docs/`
- 驗證:見 `FrontendCorrection.md` 同日紀錄

## 2026-11-03 F1 第 2 批:FTP Log 檔案
- 工作項目:F1
- 內容:防火牆與 AD 的「FTP Log 檔案」改用新版畫面並串接後端;細節見 `FrontendCorrection.md`。
- 檔案:`frontend/`、`docs/`
- 驗證:見 `FrontendCorrection.md` 同日紀錄

## 2026-11-03 F1 第 1 批:前端框架
- 工作項目:F1
- 內容:新增 `frontend/` 框架(入口網 `src/ui/` + 工程藍主題、權限選單、應用層守衛、一般連結),頁面先佔位;細節見 `FrontendCorrection.md`。
- 檔案:`frontend/`、`.gitlab-ci.yml`、`docs/`
- 驗證:見 `FrontendCorrection.md` 同日紀錄

## 2026-11-03 B1 API 介面定稿
- 工作項目:B1
- 內容:新增 `docs/API.md`,寫完全部模組(PA、安全事件、FTP、AD、知識庫)的新路徑、權限、請求與回應格式,給 F1 前端串接。盤點舊版 41 支 API:搬移 27、移除 14(登入、跳轉、配色、AI、外部 IP 學習、向量同步)。Log 明細查詢與 AD 的 FTP 檔案清單改工作模式(D6);FTP 同步與 AD 匯入改為背景執行、回 202;時間一律 ISO 8601 含時區;清單改 `page` / `pageSize` 分頁。權限沿用 ARCHITECTURE §5,沒有新增代碼。
- 檔案:`docs/API.md`、`docs/ARCHITECTURE.md`、`docs/IMPL-PLAN.md`、`docs/HANDOFF.md`、`docs/PROJECT-MAP.md`
- 驗證:對照 `server/index.js`、`server/routes/*.js` 逐支盤點

## 2026-11-03 B0 測試區驗證完成
- 工作項目:B0
- 內容:NetOps !4 合併後在測試區驗證 B0 四項完成條件全部通過,B0 改為完成。`netops.ping.read` 指派給 `it-admin`(先誤派到沒有成員的 `gw-it-admin`)。
- 檔案:`docs/IMPL-PLAN.md`、`docs/HANDOFF.md`、`docs/ARCHITECTURE.md`
- 驗證:CI Pipeline #629 成功;瀏覽器經 Gateway 呼叫 `/api/netops/ping`:無權限 403、指派後 200;主機 2 容器內直連 `/v1/ping` 無 Token 401

## 2026-11-03 B0 最小骨架部署
- 工作項目:B0
- 內容:新增 `backend/`(netops-api,由 Gateway `samples/node-backend` 複製)、驗證路由 `GET /api/netops/ping`(權限 `netops.ping.read`)、`deploy/` 與 `.gitlab-ci.yml`(只部署 `netops-api` 到主機 2)。上游與路由由啟動時自動註冊為草稿。ARCHITECTURE D10 改為主機 3 WSL 已可連外。舊版程式未改動。
- 檔案:`backend/`、`deploy/`、`.gitlab-ci.yml`、`docs/ARCHITECTURE.md`、`docs/IMPL-PLAN.md`、`docs/HANDOFF.md`、`docs/PROJECT-MAP.md`
- 驗證:`cd backend && npm run typecheck && npm test && npm run build` 通過(11 項);本機啟動確認 `/healthz` 200、`/v1/ping` 無 Token 401

## 2026-11-02 新增流程架構文件
- 內容:以 Mermaid 記錄現況、過渡期與未來目標的資料與 AI 流程。程式尚未改動。
- 檔案:`docs/FLOW-ARCHITECTURE.md`(新增)、`docs/ARCHITECTURE.md`、`docs/PROJECT-MAP.md`、`AGENT.md`
- 驗證:文件異動;Mermaid 以工作區安裝的版本在瀏覽器渲染;現況比對 `server/` 程式與 `README.md`

## 2026-11-02 AI 移出這次範圍,未來由 AI 中控台提供(D17、D18)
- 工作項目:B0、B2、F1、D1、D2
- 內容:不改寫 AI 功能;B0 不再驗證串流;知識庫只保留筆記管理與關鍵字搜尋;切換後舊版 IIS 留著提供 AI。AI 中控台 PRD 放在工作區 `GigaNexusAIPlan/docs/AI-CONSOLE-PRD.md`。程式尚未改動。
- 檔案:`AGENT.md`、`docs/ARCHITECTURE.md`、`docs/IMPL-PLAN.md`、`docs/UI-GUIDE.md`、`docs/HANDOFF.md`、`docs/PROJECT-MAP.md`
- 驗證:文件異動;盤點 `server/` 中 AI 相關路由與相依

## 2026-11-02 UI 規劃改為比照入口網與 GigaItApp(D5)
- 工作項目:F1
- 內容:D5 由保留 Element Plus 改為複製入口網 `src/ui/` 框架、改寫畫面,視覺只換主題色(工程藍);移除 Element Plus、Tailwind、舊配色系統與字體大小控制。程式尚未改動。
- 檔案:`docs/UI-GUIDE.md`(新增)、`docs/ARCHITECTURE.md`、`docs/IMPL-PLAN.md`、`docs/PROJECT-MAP.md`、`AGENT.md`
- 驗證:文件異動;比對 GigaItApp 與入口網 `src/ui/` 差異、NetOps 舊畫面使用的 Element Plus 元件

## 2026-11-02 B0 前決策(D13–D16)
- 工作項目:B0、B1、D1、D2
- 內容:B0 改為最小骨架部署與串流驗證,API Key 與基本 CI 從 D1 提前;切換時全部複製資料再核對;初始成員上線時重新指派;外部 IP 自動學習不擋切換;第一版不自動清除資料。D10 記錄主機 3 WSL 實測與工作區 AGENT §5 不一致。
- 檔案:`AGENT.md`、`docs/ARCHITECTURE.md`、`docs/IMPL-PLAN.md`、`docs/HANDOFF.md`、`docs/PROJECT-MAP.md`
- 驗證:文件異動;比對 Gateway `router/plugin.ts`、`router/upstream.ts`、`nginx/nginx.conf`;主機 2、3 WSL 磁碟,主機 3 WSL 的 DNS 與 `rdap.arin.net`

## 2026-10-30 D0 收尾:確認負責人與 develop
- 工作項目:D0
- 內容:負責人確認為佳緯;`develop` 已建立;三個 repo 的文件 MR 已合併,D0 標示完成。
- 檔案:`AGENT.md`、`docs/ARCHITECTURE.md`、`docs/IMPL-PLAN.md`、`docs/HANDOFF.md`
- 驗證:文件異動;GitLab API 確認 !1、!20、!18 皆為 merged

## 2026-10-30 建立接入 Gateway 的規劃與 AI 守則
- 工作項目:D0
- 內容:新增 AI 協作準則與規劃文件。決定系統代碼 `netops`、`/netops/`、`netops-api` :51292;後端改 Fastify 5 + TypeScript;登入與權限交給 Gateway;第一版資料存檔案並只經 `infra/store`,未來改由服務直接寫入資料庫。程式尚未改動。
- 檔案:`AGENT.md`、`CLAUDE.md`、`GEMINI.md`、`.gitattributes`、`.gitlab/merge_request_templates/Default.md`、`README.md`、`docs/ARCHITECTURE.md`、`docs/IMPL-PLAN.md`、`docs/PROJECT-MAP.md`、`docs/HANDOFF.md`
- 驗證:文件異動;工作區 `npm run arch:check`。主機 2、3 以 TCP 連線確認 FTP、LLM、Embedding、Qdrant 可達
