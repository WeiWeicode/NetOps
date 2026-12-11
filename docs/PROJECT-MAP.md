# 專案地圖 — NetOps

> **最後更新:2026-12-10**(AO-2c AD 目錄背景寫入工作與狀態 / 立即同步 API:`backend/src/infra/redis/ad-directory.ts`〔consumer group `dir-writer` 與 `directoryResync` 原子冷卻〕、`backend/src/modules/ad-directory/{core/diff.ts,writer.ts,service.ts,routes.ts}`〔差異計算、分段收齊 / 逾時丟棄、20% 刪除防護、N1 / N4、`GET /v1/ad/directory-status`、`POST /v1/ad/directory-resyncs`〕、`backend/src/openapi.ts` 與 `deploy/gateway-rbac.yaml` 登記 `netops.ad-object.{read,write}`〔只給 admin〕、修正 `backend/.env.example` `NETOPS_MIGRATE_*`、補 `deploy/RUNBOOK-ad.md` §10、`docs/API.md` §6.7、`docs/DATABASE.md` §5.3 N2、`docs/HANDOFF.md`;AO-2b AD 目錄快照接收端與 Redis:`backend/src/ad-receiver/{app,payload,directory-payload}.ts` 新增 `POST /ad/v1/directory`〔gzip 防壓縮炸彈上限 8 MB、屬性白名單再過濾、網域核對、runId+segment 冪等〕與心跳 `directory` / `directoryResync`、`backend/src/infra/redis/ad-receiver.ts` 新增 Stream `netops:ad:dir`〔TTL 2 天〕與 Lua 去重 / 立即同步旗標、測試 `backend/test/{unit/ad-directory-receiver.test.ts,integration/ad.int.test.ts}`、文件 `docs/API.md` §6.5;AO-2a AD 網域目錄快照資料庫層:`backend/src/infra/db/schema.ts` 新增 5 張表 `ad_object` / `ad_group_member` / `ad_object_change` / `ad_vpn_group` / `ad_sync_run`、migration `20261210071320_ao2a-ad-directory`〔含冪等保護與 `ad_object_change` `DENY UPDATE, DELETE`〕、`backend/src/infra/db/ad-directory.ts` 具名存取函式、fixture `backend/test/fixtures/directory-payload.json`、測試 `backend/test/{unit/ad-directory-db.test.ts,integration/db.int.test.ts}`、文件 `docs/DATABASE.md` §5);2026-12-08(SmartIT P1–P11:後端 `backend/src/modules/endpoints/{health,known-issues,advice,audit-routes,audit-service,audit-utils}.ts`、`infra/ms-release-health.ts`、`infra/mssql/smartit-audit.ts`、`infra/clickhouse/reader.ts` 新增 `recentSrcActivity`、`infra/store/endpoints.ts` 新增 `advice.json` / `known-issues.json`;前端 `pages/smartit/Audit.vue`、`api/endpointAudit.ts`;新環境變數 `NETOPS_ENDPOINT_*`、`NETOPS_KNOWN_ISSUES_*`、`NETOPS_AUDIT_BULK_UPLOAD_MB`;測試 `backend/test/unit/{endpoint-audit,known-issues}.test.ts` 等;文件 API.md §17、SMARTIT-PLAN §8–§11;一次性文件已封存到 `docs/archive/`);2026-12-08 較早(SmartIT 端點資訊 SI-0 ~ SI-4:新增側欄群組 `netops.group.smartit`、後端 `backend/src/modules/endpoints/{lifecycle,winupdate,service,routes}.ts`、`infra/mssql/smartit-endpoints.ts`、`infra/store/endpoints.ts`(標記)、`infra/mssql/smartit.ts` 抽出 `createSmartItQuery` / `fetchNanaPeople`;前端 `api/endpoints.ts`、`composables/useEndpoints.ts`、`pages/smartit/{WinUpdate,Endpoints}.vue`、`components/endpoints/{EndpointDetailDrawer,EndpointMarkModal}.vue`、`mock/endpoints.ts`;測試 `backend/test/unit/endpoints.test.ts`;文件 `docs/SMARTIT-PLAN.md`、`docs/smartit/SCHEMA-*.md`、API.md §17);2026-12-07(IR / RP 測試區驗收修正 B1–B11、N2–N6:新增 `frontend/src/ui/print.ts`〔列印前切淺色主題、列印後還原、`GEChart` 重新量尺寸〕與 `frontend/src/ui/styles/base.css` 全域 `@media print`〔A4 橫式、隱藏外殼、暗色主題 token 覆寫〕;新增測試 `backend/test/unit/incident-calendar.test.ts`、`frontend/test/{print.mount.test.ts,paEventsRangeAndMark.mount.test.ts}`;`docs/PROD-RELEASE-IR-RP.md` 改為 Gateway 先上的順序)；2026-12-04 以前:(IR / RP IR-2:新增前端事件處理頁 `frontend/src/{api/incident.ts,composables/useIncidents.ts,pages/ops/Incidents.vue,components/incident/{IncidentMiniTimeline,IncidentCreateModal,IncidentDetailDrawer}.vue}`、`frontend/mock/incident.ts`、群組 `netops.group.ops` 與路由 `/ops/incidents`、`frontend/test/incident*.test.ts`;IR-1:新增事件單後端 `backend/src/infra/db/incidents.ts`、`backend/src/modules/incident/{sources,service,routes}.ts`〔10 支 API、`netops.incident.read|write`〕、`backend/test/{unit/incident.test.ts,integration/incident.int.test.ts}`、`docs/API.md` §15;DB-1:新增 `backend/src/infra/db/`〔Drizzle ORM `1.0.0-rc.4`、`schema.ts`、`client.ts`、`sql2012-guard.ts`、`migrate.ts`〕、`backend/drizzle.config.ts`、`backend/db/migrations/20261204023759_init/` baseline、`backend/scripts/check-sql2012.ts`、`backend/test/{unit/db.test.ts,integration/db.int.test.ts}`、`docs/DATABASE.md`,compose 接 `NETOPS_DB_*` 與 `netops_db_password`,CI `check:backend` 加 `db:check-2012`;IR / RP DB-0:`deploy/db/01-netops-schema.sql`、`02-netops-tables.sql`、`README.md`,ARCHITECTURE D51);2026-12-03(AD 分析與 IP 對照表 AV-0 ~ AV-4:`modules/ad-viz/`、`infra/clickhouse/ad-charts.ts`、`modules/ai/core/ad-explain.ts`、`modules/ip-names/{account,smartit,smartit-sync,smartit-routes}.ts`、`infra/mssql/`、migration 006、前端 `pages/ad/Insight.vue`、`SmartItPendingModal.vue`;上架清單 `docs/PROD-RELEASE-AV.md`);2026-11-25(AD 系列 AD-1 ~ AD-3、AD-6:接收容器 `backend/src/ad-receiver/`、`netops-ad-receiver`(:51295)、`ingest/ad-{rows,epoch,backfill}.ts`、`modules/ad/{agents,source,reconcile,recon-routes}.ts`、`infra/{clickhouse/ad-reader,redis/ad-receiver,redis/ad-status,redis/ad-backfill}.ts`、`ad-agent/`(Rust)、migration `005-ad1-ad-events.sql`、`deploy/RUNBOOK-ad.md`、前端 `pages/ad/{AgentBar,ReconCard}.vue`、`composables/{adAgents,adReconcile}.ts`);2026-11-23(戰情室頂列整併與跨頁規則抽屜:`pages/firewall/Live.vue`、`Search.vue`、`components/warroom/{RankingDrawer,TrafficLogTable}.vue` 接 `PolicyRuleDrawer`,新測試 `frontend/test/policyRuleDrawerPages.mount.test.ts`;補 WR-1 / PR / TS 文件:戰情室進出方向 `outConn` / `outDeny` / `outThreat`(`modules/pa-live/warroom.ts`);PA 安全規則 PR-1~PR-5:`pa-collector/netops_pa/policies.py`、`backend/src/modules/pa-policy/`、`infra/{redis,store}/pa-policy.ts`、`ip-names` 的 `range-lookup`、前端 `api/paPolicy.ts`、`composables/usePaPolicy*.ts`、`usePolicyRuleDrawer.ts`、`pages/firewall/Policies.vue`、`components/policies/*`;威脅特徵碼 TS-1~TS-4:`pa-collector/netops_pa/signatures.py`、`backend/src/modules/pa-signature/`、`infra/{redis,store}/pa-signature.ts`、前端 `api/paSignature.ts`、`composables/usePaSignature*.ts`、`pages/firewall/Signatures.vue`、`components/signatures/*`、`components/warroom/NewSignatureHitsBar.vue`);2026-11-18(網段設定 SG:`modules/pa-live/segments*.ts`、`modules/ip-names` 的 lookup、`useSegmentSettings` / `useSegmentPairing`、`pages/settings/Segments.vue`、`kb-backup` 加備份 `warroom/`);2026-11-16(正式區第一段上架:`deploy/host3-*.sh`、`deploy/netops-prod.env.example`、`deploy/RUNBOOK-prod.md`、`.gitlab-ci.yml` 的 `build-prod` / `deploy-prod` / `rbac-prod`;2026-11-14:AC7 AI 每日摘要:`backend/src/modules/ai/daily-summary.ts`(排程)、`service.ts` 的 `dailySummary`、`core/explain.ts` 的 `dailyContext`、`infra/store/pa.ts` 的 `palogs/ai-daily/`;`frontend/src/components/DailySummaryCard.vue`、`composables/useDailySummary.ts`;AC6 安全事件 AI 摘要:`backend/src/modules/ai/core/explain.ts` 的 `eventsContext`、`modules/pa/ch-overview.ts` 的 `eventsForAi`;`frontend/src/pages/firewall/Events.vue` 的「AI 摘要安全事件」;AC5 AI 說明威脅 / 熱力圖異常格:`backend/src/modules/ai/core/anomaly.ts`(異常格挑選)、`core/explain.ts` 的 `threatContext` / `heatmapContext`、`infra/clickhouse/heat.ts` 與 `modules/pa-heat/service.ts` 的 `threatProfile`;`frontend/src/components/ThreatAiDialog.vue`、`SliceDrawer.vue` 威脅列「說明」、`pages/firewall/{Heatmap,Search}.vue` 的 AI 按鈕、`composables/useAiExplain.ts` 的 `anomalyChips`;AC4 AI 解讀:`backend/src/modules/ai/core/explain.ts`(時段明細 / 儀表板資料整理與提示詞)、`POST /ai/explanations`(`modules/ai/{routes,service}.ts`)、`pa-insight` 的 `trafficPrev`;`frontend/src/components/AiExplainPanel.vue`、`composables/useAiExplain.ts`;AC3 IP 對照表:`backend/src/modules/ip-names/`(對照表 API、PA 回應附 `names`、名稱搜尋範圍、AI 附對照)、`shared/xlsx.ts`、`infra/store/ip-names.ts`;`frontend/src/pages/knowledge/IpNames.vue`、`ui/components/GIpLabel.vue`、`ui/ipLabel.ts`、`composables/{ipNames,ipNameForm}.ts`、`api/ipNames.ts`、`mock/ipNames.ts`;AC2 AI 改查 ClickHouse:`backend/src/modules/ai/ch-source.ts`(分析、問答、外部 IP 學習的 ClickHouse 來源,`NETOPS_AI_SOURCE` 切換,ftp 舊路徑保留)、`infra/clickhouse/reader.ts` 的 `ai*` 查詢、`frontend/src/components/AiAnalysis.vue` 與 `pages/ai/Ask.vue` 的 ClickHouse 欄位;AC1 對帳後每日同步:`backend/src/modules/ftp/daily-sync.ts`(對帳每一輪後同步解密 / GlobalProtect / User-ID / AD)、`frontend/src/components/DailySyncCard.vue`(FTP Log 檔案頁「每日自動同步」卡片);C4 冷歸檔:`ingest/archive.ts`(netops-ingest 每天匯出 Parquet 到 NAS、manifest、重試、保留期限)、`infra/clickhouse/archive.ts`(匯出、manifest、`file()` 讀回)、`modules/pa-heat/cold.ts`(時段明細冷路由)、`migrations/004`、`deploy/host2-setup-pa-archive.sh`;前端部署建置修正:熱力圖 / 儀表板假資料移到 `frontend/mock/fixtures/viz.ts`、CI `check:frontend` 加 `deploy/ci-web-build-context.sh`(扣掉 `.dockerignore` 後再 build);C5 PA 精準查詢:`pa-collector/netops_pa/pa_query.py`(查詢執行者)、`backend/src/{infra/redis/pa-query.ts,modules/pa-query/}`、`frontend/src/{api/paQuery.ts,composables/usePaQuery.ts,components/PaQueryPanel.vue}`;V-b2 熱力圖 / 時段明細抽屜 / 分析儀表板畫面與 9 個圖表元件:`frontend/src/ui/styles/tokens.css`(4 組明暗×玻璃/扁平熱力圖與徽章色階)、`ui/components/{GDrawer,GSourceBadge}.vue`、`ui/charts/{GHeatmap,GTrendDualAxis,GSankey,GTopBars,GAppShare,GAllowDeny,GSeverityCards,GThreatTimeline,GWorldMap,GTopCompare}.vue`、`components/SliceDrawer.vue`、`pages/firewall/{Heatmap,Insight}.vue`、`test/viz.mount.test.ts`、測試報告 `docs/archive/test-reports/2026-11-12-viz-b2.md`;V-b1 熱力圖 / 儀表板前端邏輯層:`frontend/src/api/{heatmap,slice,insight}.ts`、`composables/{useHeatmap,useSlice,useInsight,useChartPick,useReducedMotion,useLivePaQuery,vizTime}.ts`、`ui/charts/{echarts.ts,GEChart.vue,GHeatmap.vue,viz-types.ts,world/}`、`ui/components/{GDrawer,GSourceBadge}.vue`、`pages/firewall/{Heatmap,Insight}.vue`、`mock/viz.ts`、`test/fixtures/viz/`;新增相依 `echarts`;後端儀表板 API `modules/pa-insight/`;2026-11-11 C3 D43:PA 總覽、安全事件、明細只查 ClickHouse(`modules/pa/{routes,log-routes,ch-overview}.ts`、`pa-events/routes.ts`),FTP 只做對帳與補漏;V-a 熱力圖資料層:`deploy/clickhouse/schema.sql` 的 `pa_heat_5m` / `_1h` / `_1d` 與 6 個物化檢視、`migrations/003`、`rebuild-day.sh`;`infra/clickhouse/heat.ts`(熱力圖與時段明細查詢)、`infra/redis/cold-lock.ts`(冷查詢鎖,C4 接上)、`modules/pa-heat/`(熱力圖、時段明細 API);C3 第 3 批:`modules/pa/{reconcile,recon-routes}.ts`(FTP 每日對帳、補漏 API)、`ingest/backfill.ts`(netops-ingest 從 FTP 補寫缺的 seqno)、`infra/redis/backfill.ts`(補漏佇列)、netops-ingest 加 FTP 與 `ingest-egress` 網路;第 2 批:Log 明細可查 ClickHouse(`log-routes.ts` 的 `source`);C3 查詢切換第 1 批:`infra/clickhouse/reader.ts`(netops_reader 唯讀查詢)、`infra/redis/cache.ts`(儀表板快取)、`modules/pa/ch-summary.ts`(ClickHouse 每小時摘要,`palogs/ch/`)、`modules/pa/ch-overview.ts`(來源切換 ftp / clickhouse / auto);netops-api 加入 `netops-ch` 網路與 `ch_reader_password`;2026-11-10 C2 寫入管線:`backend/src/ingest/`(netops-ingest,netops-api 同映像不同進入點)、`backend/src/infra/clickhouse/`、`backend/src/infra/redis/ingest.ts`、`deploy/clickhouse/migrations/`、`verify-ingest.sh`、`dedupe-day.sh`、CI `check:ingest-int`;收集器 `seqno`、`sessionId`;CI:`deploy/ci-netops-pa.sh`,netops-pa 沒變更時不重建;C1 ClickHouse POC:`deploy/clickhouse/`、`netops-clickhouse`、`deploy/host2-set-clickhouse-secrets.sh`、POC 工具 `deploy/clickhouse/poc/`;R1 驗收修正:即時監控排行切換與 log 暫停鈕改用 `GCard` 的 `#actions` 插槽,前端新增掛載測試(`@vue/test-utils`、`happy-dom`)與插槽名稱檢查;串流 401 先經 web-kit 換發;串流每人上限 3。2026-11-09:R1 測試區收集器開關:`netops:pa:control` 由 `netops-api` `infra/redis` 寫、`pa-collector/netops_pa/control.py` 讀,API `PUT /v1/pa-live/collector-control`、按鈕 `netops.pa-live.manage`;即時監控頁首輪詢 / 接收狀態、429 與路由未發佈的提示;CI 冒煙測試不再打 `/v1/ping`。2026-11-05:S0 串流驗證:`modules/pa-live/` SSE 驗證路由、`backend/scripts/sse-probe.mjs`,不改 Gateway;D1 驗收修正:測試區 `FTP_LOG_DIR=/my-data` 寫進 CI、`netops-kb-backup` healthcheck、FTP 清單不列系統資料夾、AD FTP 清單改手動;2026-11-04:D1 完成並上測試區,有未驗項目:CI 發佈前端 SPA 與套用畫面權限、`deploy/gateway-rbac.yaml`、知識庫 NAS 備份 `deploy/kb-backup/`、監控 Key;驗收報告 `docs/archive/test-reports/2026-11-04-d1-uat.md`。2026-11-03:F1、B2 完成;舊版程式未改動)。
> 開發新功能後,在同一個變更內更新本文件(`AGENT.md` §9)。只寫結構與職責,細節連到 `docs/`。

資訊網通管理系統:PA-560 防火牆 log、AD 事件與網通知識庫;AI 問答只留在舊版(ARCHITECTURE D17)。目標是接入 GigaNexus Gateway(`/netops/`、`netops-api` :51292),目前部署於 IIS `/NetOps`。

---

## 1. 目前目錄(舊架構)

```
NetOps/
├─ AGENT.md / CLAUDE.md / GEMINI.md / README.md
├─ docs/               ARCHITECTURE、IMPL-PLAN、HANDOFF、本文件、DevelopmentProcess/、Gherkin/(行為規格)、test-reports/(測試與驗收報告)
├─ server/             Express API
│  ├─ index.js         進入點、路由掛載、靜態檔
│  ├─ config.js、db.js 設定;SQL Server(只供登入與跳轉)
│  ├─ routes/          ad、ai、auth、ftp、jump、kb、paevents、palog、theme
│  └─ lib/             palog / importer(PA 分析)、paevents / paevimport(其他 log)、adlog / adimport(AD)、
│                      evidence / flows / scan(問答查證)、llm、kb / vector / iplearn(知識庫)、ftp、auth / perms / users(登入)
├─ src/                Vue 3 前端(views、components、layouts、router、stores、api)
├─ themes/             配色定義與預覽
├─ scripts/            FTP / 向量探測、發佈、配色;dc/ADLog-FtpBackup-3.ps1(DC 排程匯出,在 DC 上執行)
└─ public/             favicon、圖片
```

## 2. 新版目錄(B0 已建立骨架)

```
NetOps/
├─ .gitlab-ci.yml           check:backend、check:frontend(所有分支);develop → 主機 2:deploy-api-test(netops-api、netops-kb-backup)、
│                           deploy-web-test(SPA 發佈到 Gateway gw_www/netops)、rbac-test(套用 deploy/gateway-rbac.yaml);
│                           main → 正式區(2026-11-16 第一段):build-prod(主機 2 建置推 Registry)、deploy-prod(主機 3 手動,依 NETOPS_PA_PIPELINE 決定是否啟動第二段容器並傳 apply-schema.sh prod)、rbac-prod(主機 3 手動)
├─ backend/                 netops-api :51292(Fastify 5 + TypeScript,由 Gateway samples/node-backend 複製)
│  ├─ src/
│  │  ├─ server.ts、app.ts  啟動;內部 Token 驗證、錯誤格式、/healthz、/readyz、/openapi.json、setupGateway
│  │  ├─ config.ts          服務設定:資料目錄、FTP(*_FILE 機密)、明細查詢上限;test / prod 缺少時啟動失敗
│  │  ├─ errors.ts、openapi.ts、print-openapi.ts
│  │  ├─ infra/store/       資料存取邊界(D8):模組只呼叫具名函式;/readyz 檢查資料目錄
│  │  ├─ infra/db/          NetOps SQL Server 2012 存取邊界(DB-1,D51;docs/DATABASE.md):Drizzle ORM(`1.0.0-rc.4`)`schema.ts`(17 張表:IR 5、RP 5、VP-2 2、AO-2a 5)、`client.ts`(逾時 ≤ 5s、斷線轉 424 `NETOPS_DB_UNAVAILABLE`)、`sql2012-guard.ts`、`migrate.ts`(開發機手動執行,紀錄表 `netops.__netops_migrations`,不接 CI)、`incidents.ts`、`daily-metrics.ts`、`reports.ts`、`vpn-sessions.ts`、`ad-directory.ts`(AO-2a 單一交易套用、遞迴 CTE 展開巢狀群組、網域狀態查詢)
│  │  ├─ infra/clickhouse/  netops-clickhouse 存取(HTTP 介面 + fetch,表名只用常數):index.ts netops-ingest 寫入(C2);reader.ts netops-api 唯讀查詢(C3,query_params、依每分鐘筆數切段);heat.ts 熱力圖彙總與時段明細(V-a)
│  │  ├─ infra/redis/       netops-redis:index.ts(即時監控讀取、收集器開關)、ingest.ts(consumer group ch-writer、心跳、缺口清單)、ad-receiver.ts(AD 事件與目錄 Stream `netops:ad:dir` / Lua 去重 / `directoryResync`)、ad-directory.ts(AO-2c consumer group `dir-writer` 與立即同步 5 分鐘冷卻 Lua)、ad-status.ts(心跳讀取)、cache.ts(儀表板快取 netops:cache:*,C3)、backfill.ts(補漏佇列 netops:backfill:*,C3)、cold-lock.ts(冷查詢鎖 netops:cold:lock,V-a;C4 接上)
│  │  ├─ ingest/            netops-ingest 進入點 main.ts(dist/src/ingest/main.js)、writer.ts(批次寫入、成功才 ACK、重啟補待處理)、rows.ts(JSON → 列)、config.ts、backfill.ts(C3 FTP 補漏)、archive.ts(C4 冷歸檔)、ad-rows.ts(AD 事件 JSON → 列)、ad-epoch.ts(FTP 補寫的世代判定,純函式)、ad-backfill.ts(AD FTP 補漏,AD-3)
│  │  ├─ ad-receiver/       `netops-ad-receiver` 進入點 main.js(AD-1、AO-2b;與 netops-api 同映像、不同進入點;DC Agent 直連,不是 Gateway 上游):app.ts(`POST /ad/v1/logs`、`/ad/v1/directory`、`/ad/v1/heartbeat`、`/healthz`,Token 先驗後讀 body / 解壓)、payload.ts(驗證、computer / domain 核對與心跳 `directory`)、directory-payload.ts(AO-2b gzip 防炸彈與白名單再過濾)、tokens.ts(Docker secret 的 Token 雜湊對應表)、config.ts(埠 51295)
│  │  ├─ infra/jobs/        長時間工作(D6):本人才能查、數量與時間上限、程序重啟後失效
│  │  ├─ infra/ftp/         FTP 唯讀(列目錄、串流下載);連線上限 FTP_MAX_CONNECTIONS
│  │  ├─ shared/            時間轉換(核心本地時間 ↔ ISO 8601)、共用 schema、匯出 CSV
│  │  └─ modules/
│  │     ├─ ping/routes.ts  GET /v1/ping(對外 /api/netops/ping,netops.ping.read)
│  │     ├─ pa-live/routes.ts  S0 串流驗證 GET /v1/pa-live/stream-test(SSE,heartbeat 15 秒,x-timeout-ms 60000,netops.ping.read);R1 即時監控也放這裡
│  │     ├─ pa/             core/palog.js(舊版逐字)、core/flows.js、core/scan.js、importer.ts(TRAFFIC 匯入)、routes.ts(總覽)、
│  │     │                  log-routes.ts(明細查詢與匯出,工作模式)、ch-summary.ts(ClickHouse 每小時摘要,背景)、
│  │     │                  ch-overview.ts(總覽 / 安全事件 / 篩選選項的 ClickHouse 來源與切換,C3)、
│  │     │                  reconcile.ts、recon-routes.ts(FTP 與 ClickHouse 每日對帳、補漏 API,C3)
│  │     ├─ pa-heat/        heat.ts(熱力圖期間、格子、分級,純函式)、service.ts(熱力圖快取、時段明細工作:30 秒同步、熱 / 冷分界)、routes.ts(V-a)、cold.ts(C4 冷路由:歸檔檢查 + Parquet 子查詢)
│  │     ├─ pa-events/      core/paevents.js(舊版逐字)、importer.ts(其他類型 log 匯入)、routes.ts(安全事件總覽)
│  │     ├─ pa-policy/      PA 安全規則(PR-2、PR-5):core.ts(正規化、物件展開、IP 比對,純函式)、check.ts(排序檢查,純函式)、verify.ts(AI 判讀回答驗證,輸出 SSE `verify` 事件的標註)、service.ts(清單、單條、版本歷史、差異、手動重新整理)、routes.ts(`/v1/pa-policies*`、`/v1/pa-policy-*`);Redis 鍵 `infra/redis/pa-policy.ts`、版本歷史 `infra/store/pa-policy.ts`(`papolicy/`)
│  │     ├─ pa-signature/   PA 威脅特徵碼(TS-2、TS-3):core.ts(版本差異、基準、`isUnknownLookupResult` 等純函式)、service.ts(清單、單筆與按需查詢、版本同步 D1 / D2、命中比對、規則覆蓋、`forAi`)、ai.ts(AI 摘要的純統計組裝)、routes.ts(`/v1/pa-signature*`);Redis 鍵 `infra/redis/pa-signature.ts`、版本歷史 `infra/store/pa-signature.ts`(`pa-signature/`:`index.json`、`history/<threatVersion>.json`、`latest-index.json.gz`)
│  │     ├─ ad/             core/adlog.js(舊版逐字;AD-6 補事件名稱與欄位解析)、importer.ts(AD 匯入)、routes.ts(總覽、明細、匯出、`GET /ad/agents`)、source.ts(查詢來源 `NETOPS_AD_SOURCE` ftp / clickhouse)、agents.ts(DC Agent 心跳白名單與狀態)、reconcile.ts + recon-routes.ts(AD 對帳與補漏 API,AD-3)
│  │     ├─ ad-directory/   AD 目錄快照寫入與狀態(AO-2c):core/diff.ts(純函式差異計算、20% 刪除防護、N1 / N4)、writer.ts(單一容器背景工作:讀 `netops:ad:dir` consumer group、分段收齊套用、30 分鐘逾時丟棄、重啟 pending 接續)、service.ts + routes.ts(`GET /v1/ad/directory-status`、`POST /v1/ad/directory-resyncs`)
│  │     ├─ ad-viz/         AD 圖表(AV-2):dashboard.ts(C1–C11、單一帳號彙整)、heat.ts(熱力圖、時段明細熱 / 冷)、link.ts(帳號 ↔ IP 對照表)、routes.ts(`/v1/ad/{insight,heatmap,slice,slices}`);查詢 `infra/clickhouse/ad-charts.ts`
│  │     ├─ endpoints/      SmartIT 端點資訊(SI、P1–P11):lifecycle.ts(OS 支援期限)、winupdate.ts(更新分類與合規狀態,純函式)、health.ts(P3–P6、P10、P11:專區、防毒、硬體、Agent、重開機與機齡、PA 流量交叉的純函式與門檻)、known-issues.ts(P1:微軟已知問題解析與 KB 對照)、advice.ts(P2:AI 更新建議,背景產生)、service.ts(快取、篩選、摘要、標記)、routes.ts、audit-{routes,service,utils}.ts(P7–P9 端點稽核:USB、軟體異動、外傳統計、軟體授權);SmartIT 查詢 `infra/mssql/smartit-endpoints.ts`、稽核查詢 `infra/mssql/smartit-audit.ts`、微軟 release health 抓取 `infra/ms-release-health.ts`、儲存 `infra/store/endpoints.ts`(`marks.json`、`mark-history.json`、`advice.json`、`known-issues.json`)
│  │     ├─ ip-names/       IP 對照表:core / service / routes;account.ts(工號正規化與連動,AV-0)、smartit.ts(比對,純函式)、smartit-sync.ts(排程與待確認)、smartit-routes.ts(AV-1);SQL Server 唯讀存取 `infra/mssql/smartit.ts`
│  │     ├─ kb/             core/notes.js(舊版 kb.js 的格式與匯整)、service.ts、routes.ts
│  │     ├─ incident/       事件處理紀錄(IR-1,docs/API.md §15):sources.ts(PA / AD 來源白名單,AD 不存 message,256 KB 上限)、service.ts(狀態機、樂觀鎖)、routes.ts(10 支 `/v1/incidents*` API);SQL 只在 `infra/db/incidents.ts`
│  │     └─ ftp/            routes.ts(PA)、ad-routes.ts(AD;清單為工作模式)、daily-sync.ts(對帳後每日同步四類,AC1)
│  ├─ scripts/sse-probe.mjs S0 驗證腳本:經 Gateway 連 SSE,記錄事件到達時間、斷線與重連(Cookie 由執行者放環境變數)
│  ├─ test/unit/            app、config、jobs、store、ftp、pa / ad(與舊版結果比對)、pa-live(SSE,真實 HTTP 連線)、ingest;test/fixtures 假 log、假 AD 匯出檔、假 FTP、假 Stream / ClickHouse
│  ├─ test/integration/     ingest.int.test.ts、reader.int.test.ts(C3,netops_reader)、heat.int.test.ts(V-a 熱力圖彙總與時段明細):真 Redis + ClickHouse(CI check:ingest-int 起一次性容器;npm run test:int)
│  └─ Dockerfile、.npmrc(@giganexus/* 取自 GitLab npm Registry)
├─ ad-agent/                AD Agent + Watchdog(AD-2、AO-1,Rust,Windows 服務;獨立 Cargo package):src/(agent、watchdog、winlog、filter(AD-6 事件過濾)、bookmark、outbox、pipe、scm、status、directory.rs 與 directory/{attrs,payload,ldap,tests}.rs〔AO-1 本機 LDAP 目錄同步、Wldap32、屬性白名單、分段 gzip 送 `/ad/v1/directory`〕…)、scripts/(Install / Uninstall-NetOpsAdAgent.ps1、build-release.ps1、tests)、agent.toml.example;CI `check:ad-agent` 跑在主機 2 Windows Runner
├─ frontend/                netops-web(Vue 3 + TypeScript,base /netops/;F1 完成,框架由入口網複製,docs/UI-GUIDE.md)
│  ├─ src/
│  │  ├─ ui/                全域元件與設計 token(入口網 src/ui/,只換 tokens.css 顏色;NetOps 新增 charts/GStackedBars、base.css 的 .c-* 文字色與全域 `@media print`、`print.ts` 列印前後切換淺色主題)
│  │  ├─ layouts/           AppLayout(兩層側欄、頂列)、TabbedPage
│  │  ├─ router.ts          選單群組、功能頁、一般連結、路由守衛(應用 / 頁面權限)
│  │  ├─ api/               gateway.ts(web-kit 包裝、download())、perms.ts(權限代碼)、ftp / pa / paEvents / ad / kb.ts(/api/netops/*,docs/API.md)、jobs.ts(工作狀態)、format.ts(顯示格式)、heatmap / slice / insight.ts(V-b1 熱力圖、時段明細、儀表板)
│  │  ├─ composables/       apps、guard(守衛判斷)、menu、session、theme;useJob(工作模式)、usePolling(背景狀態輪詢)、searchQuery(明細查詢網址條件)、markdown(marked + DOMPurify)、ftpFiles、adEvents、paDashboard、dates、dateRange(日期區間欄位的快捷選項與檢查,C3);V-b1:useHeatmap、useSlice(時段明細,202 輪詢、429 倒數)、useInsight、useChartPick(圖表點擊 → 明細條件)、useReducedMotion、useLivePaQuery(C5 前停用)、vizTime(台灣時間)
│  │  ├─ components/        TopList(排行清單,安全事件與流量總覽共用)、DateRangeField(單一欄位選起訖,總覽 / 安全事件 / 明細共用)、DailySyncCard(AC1 每日自動同步狀態,PA / AD 的 FTP Log 檔案頁共用)、DailySummaryCard(AC7 流量總覽「AI 每日摘要」卡片)、SliceDrawer(V-b2 時段明細抽屜,熱力圖與分析儀表板共用:冷資料掃描線過場、202 背景工作、429 倒數、409/404 保留格子彙總、明細表;AC4「AI 解讀這個時段」)、AiExplainPanel(AC4 AI 解讀面板,時段明細抽屜與分析儀表板「AI 摘要本期異常」共用;AC5 熱力圖異常格、威脅說明也用,回答下方有 slot)、ThreatAiDialog(AC5「AI 說明這個威脅」對話框,Log 明細查詢用;AC6 安全事件頁「AI 摘要安全事件」也用 AiExplainPanel)、warroom/(WR-5 戰情室元件:WarroomCanvas、AiPanel、RiskPanel、EventFeed、TrafficLogTable、LegendPanel、SystemStatusDrawer、Notices)、policies/(PR-4 安全規則四分頁元件:PolicyListTab、PolicyVersionsTab、PolicyChecksTab、PolicyVizTab、PolicyRuleDrawer、PolicyObjectExpand)
│  │  ├─ ui/charts/         既有自刻 SVG 圖表;V-b1:echarts.ts(ECharts 按需引入、主題、世界地圖,只由 GEChart 動態載入)、GEChart.vue(基底)、viz-types.ts(圖表元件介面)、world/(Natural Earth 1:110m,scripts/build-world-geo.mjs 產生);V-b2:GHeatmap.vue(GitHub 風格 CSS Grid 熱力圖)、GTrendDualAxis.vue、GSankey.vue、GTopBars.vue、GAppShare.vue、GAllowDeny.vue、GSeverityCards.vue、GThreatTimeline.vue、GWorldMap.vue、GTopCompare.vue
│  │  ├─ (PR / TS 前端)      api/paPolicy.ts、paSignature.ts;composables/usePaPolicy / usePaPolicyCheck / usePaPolicyViz / usePaPolicyExport(規則圖匯出 Markdown / JSON,前端產生)/ usePolicyRuleDrawer(跨頁規則抽屜邏輯,畫面未接)、usePaSignature / usePaSignatureDrawer;components/policies/、components/signatures/(SignatureListTab、VersionsTab、HitsTab、CoverageTab、AiTab、SignatureDrawer)、components/warroom/NewSignatureHitsBar.vue;pages/firewall/Policies.vue(`/firewall/policies`)、Signatures.vue(`/firewall/signatures`);SignatureDrawer 由 Live.vue、Events.vue、Search.vue、SliceDrawer.vue 開啟
│  │  ├─ config/links.ts    舊版 NetOps(AI 問答、AI 分析、知識庫 AI 功能)與 Veeam 連結(D11、D17、D18)
│  │  └─ pages/             firewall/(流量總覽、活動熱力圖、分析儀表板、安全事件、明細查詢、安全規則 Policies.vue、FTP Log 檔案)、ad/(事件總覽〔頂部 `AgentBar.vue` DC Agent 狀態列、IP 名稱〕、明細查詢〔DC / 名稱篩選、資料來源徽章〕、FTP Log 檔案〔`ReconCard.vue` 對帳補漏卡片〕;邏輯 `composables/{adAgents,adReconcile,adEvents}.ts`、`api/ad.ts`)、knowledge/(知識庫、IP 對照表)、settings/(網段設定 Segments.vue);Forbidden、NotFound、Unavailable
│  ├─ mock/                 本機假 Gateway(gateway.ts;MOCK=admin|viewer|noapp|anon,只在 dev,不進建置)與各模組假 API(ftp、pa、paEvents、paLog、ad、kb、viz:熱力圖 / 明細 / 儀表板,資料來自 mock/fixtures/viz.ts,元件測試共用;vite.config.ts 一定會載入 mock/,所以 mock/ 不可 import test/ 或其他 .dockerignore 排除的檔案)
│  ├─ test/                 vitest:選單、守衛、應用層守衛、風格、工作輪詢、狀態輪詢、各頁純函式、網址條件、連結;即時監控頁掛載測試(happy-dom)、插槽名稱檢查
│  └─ Dockerfile、publish.sh SPA 映像:一次性容器發佈到 gw_www/netops(symlink 原子切換、保留 5 版、可回滾;D1)
└─ deploy/
   ├─ db/                   SQL Server 2012 schema `netops` 與帳號初始化(DB-0,ARCHITECTURE D51):`01-netops-schema.sql`(冪等、sqlcmd 變數、`netops_app_role` 與 `incident_entry` / `incident_evidence` 防竄改 DENY)、`README.md`(需求方執行說明)
   ├─ docker-compose.yml    netops-api 加入 Gateway 網路,不對主機發佈 port;netops-clickhouse(C1;C2 起只在 netops-ch 網路);netops-ingest(C2,寫入管線);netops-kb-backup(知識庫 NAS 備份,healthcheck 看 LAST_RESULT);spa-netops(profile publish)
   ├─ gateway-rbac.yaml     netops.* 應用 / 選單 / 按鈕、netops-admin、netops-viewer(不指派成員,D15);apply-gateway-rbac.sh 套用(檢查只動 netops 範圍)
   ├─ kb-backup/            每天把 knowledge/ 與 warroom/(網段設定 warroom.json 與 history/,排除 ai-hourly.json;SG,D47)打包到 NAS docker-folder/giga-netops/<區>,保留 30 份(ARCHITECTURE Q3)
   ├─ clickhouse/           netops-clickhouse(C1):config.d/low-memory.xml、users.d/(default 只限本機、查詢設定檔)、schema.sql、migrations/(C2 起,可重複執行)、apply-schema.sh(依部署區套 TTL 與 migrations,CI 執行)、verify-ingest.sh(C2 驗收核對,只讀)、dedupe-day.sh(重複修正)
   │                        poc/:C1 實測工具(主機 2 執行):ftp-cat.mjs(在 netops-api 容器內唯讀串流 FTP)、import-day.sh / .sql(匯入一天)、bench.sh(容量與查詢)
   ├─ (pa-collector/)       `netops-pa` 收集器(Python,repo 根目錄 `pa-collector/`):`netops_pa/policies.py`(PR-1 安全規則,`PA_POLICY_*`)、`signatures.py`(TS-1 威脅特徵碼與按需 `show threat id`,`PA_SIGNATURE_*`)、`keys.py`(Redis 鍵,與 backend `infra/redis/pa-*.ts` 一起改);`tests/test_policies.py`、`test_signatures.py`、`fake_pa.py`(假 PA)。**改到 `pa-collector/` 或 compose 的 netops-pa 段,部署時會重建 netops-pa,PA Syslog 會斷,要請網通重新 Commit**
   ├─ ci-netops-pa.sh       CI 判斷 netops-pa 要不要重建(pa-collector/、compose 段、netops.env 都沒變就不重建,避免 PA-560 Syslog 斷線)
   ├─ host2-set-clickhouse-secrets.sh  ClickHouse 帳號 netops_writer / reader / cold 的隨機密碼與帳號檔(只含雜湊;使用者執行)
   ├─ host2-set-secrets.sh  主機 2 機密(含 giga-observe ingest Key)與 netops.env(使用者執行)
   ├─ host2-setup-kb-backup.sh  NAS 備份目錄與標記檔(使用者執行;沿用附件服務的 NAS 掛載)
   ├─ host3-set-secrets.sh、host3-set-clickhouse-secrets.sh、host3-set-pa-secrets.sh  主機 3(正式區)機密與 netops.env(使用者執行;host3-set-secrets 發 Gateway / 監控 Key,另兩支呼叫 host2 同名腳本)
   ├─ netops-prod.env.example  正式區 netops.env 欄位範本
   ├─ RUNBOOK-prod.md       正式區部署手冊(查證、FTP 目錄、主機 3 準備、上架順序、第二段 C6、回滾)
   ├─ RUNBOOK-ad.md         AD 手冊(AD-1 上架、AD-2 Agent 試裝與實測、AD-3 `NETOPS_AD_SOURCE` 切換與對帳判讀、AD-6 稽核原則前提、§10 AO 目錄同步、§11 正式區轉送測試區);host2/host3-set-ad-secrets.sh 產生 DC Token 對應表與轉送專用 Token(使用者執行)
   ├─ clickhouse/migrations/005-ad1-ad-events.sql  AD 原始表 `ad_events` 與 `ad_heat_5m` / `1h` / `1d` 及 MV(AD-1)
   └─ test.env.example
```

## 2.1 目標目錄(B1 起補齊)

```
NetOps/
├─ backend/                 netops-api
│  ├─ src/
│  │  ├─ server.ts、app.ts、config.ts、errors.ts、openapi.ts
│  │  ├─ modules/{pa,pa-events,ad,kb,ftp}/   routes.ts(介面)+ 核心邏輯
│  │  └─ infra/{ftp,store,jobs}/             外部系統、資料存取、長時間工作
│  └─ test/{unit,integration}/
├─ frontend/                Vue 3 SPA(base /netops/)
├─ deploy/                  compose、gateway-rbac.yaml、env 範本(路由由服務自動註冊,不另寫 gateway-routes.yaml)
└─ docs/
```

## 3. 分層

| 層 | 目前 | 目標 |
| --- | --- | --- |
| 介面 | `server/routes/` | `backend/src/modules/*/routes.ts` |
| 核心 | `server/lib/` 的解析、彙總、研判 | `backend/src/modules/*/`,不依賴 Fastify |
| 基礎設施 | `server/lib/{ftp,llm,vector}.js`、各模組自行讀寫 `uploads/` | `backend/src/infra/`;資料一律經 `infra/store`;`llm`、`vector` 留在舊版(D17) |

## 4. 主要流程

- **Log 匯入**:FTP 串流讀取 → 解析彙總 → 存摘要(原始 log 不落地)。
- **總覽**:依期間合併摘要回傳。
- **AI 問答**(只在舊版,D17):問題抽出 IP / Port → 查統計或掃 FTP → 連同知識庫送 vLLM → 串流回傳。
- **知識庫**:筆記存檔 → 重建匯整檔;同步 Qdrant 只在舊版。

## 5. 要改 X → 看哪裡

| 要改 | 看哪裡 |
| --- | --- |
| PA 研判或摘要欄位 | 舊版 `server/lib/palog.js`、新版 `backend/src/modules/pa/core/palog.js`(切換前兩邊一起改;`SUMMARY_VERSION` 要加 1) |
| 其他 log 欄位與排行 | `server/lib/paevents.js` |
| AD 事件解析 | 舊版 `server/lib/adlog.js`、新版 `backend/src/modules/ad/core/adlog.js`(切換前兩邊一起改)、`scripts/dc/` |
| AI 提示與流程 | `server/routes/ai.js`、`server/lib/evidence.js`、`server/lib/llm.js` |
| IP 對照表(AC3) | `backend/src/modules/ip-names/`(PA 回應附名稱在 `app.ts` 的 `preSerialization`,路由標 `config.ipNames`);前端 `pages/knowledge/IpNames.vue`、名稱顯示 `ui/components/GIpLabel.vue`(GTable `ip: true`)、快取 `composables/ipNames.ts` |
| 網段設定(SG) | 後端 `backend/src/modules/pa-live/{segments,segments-routes}.ts`(驗證、版本比對、預覽)、`warroom.ts`(`checkWarroomConfig`、戰情室聚合與 `topIps`)、`infra/store/warroom.ts`(`saveWarroomConfig`、`warroom/history/` 保留 20 份);`ip-names/routes.ts` 的 `POST /v1/ip-name-lookups`;前端 `api/segments.ts`、`composables/{useSegmentSettings,segmentRules,segmentsMock,useSegmentPairing}.ts`(搭配 A–D)、頁面 `pages/settings/Segments.vue`(選單「網通設定 › 網段設定」)、IP 對照表頁的「網段」欄;備份 `deploy/kb-backup/backup.sh`(還原見 `deploy/RUNBOOK-prod.md` §7);API.md §12、ARCHITECTURE D46–D48 |
| 知識庫 | 新版 `backend/src/modules/kb/`;向量與自動學習只在舊版 `server/lib/vector.js`、`iplearn.js`(D17) |
| 選單與頁面 | 舊版 `src/router/menu.js`、`src/views/`;新版 `frontend/src/router.ts`、`frontend/src/pages/` |
| 新版畫面呼叫的 API | `frontend/src/api/*.ts`(頁面不直接 fetch;下載用 `api/gateway.ts` 的 `download()`) |
| 舊版連結(AI、Veeam) | `frontend/src/config/links.ts`(舊版網址待使用者確認) |
| 新版權限代碼(前端) | `frontend/src/api/perms.ts`(ARCHITECTURE §5) |
| 新版 API、權限代碼 | `docs/API.md`(介面定稿)、`backend/src/modules/*/routes.ts`、`backend/src/openapi.ts` |
| AD 即時收集與查詢(AD-1 ~ AD-3、AD-6、D52 轉送) | 接收 `backend/src/ad-receiver/`(含正式區背景轉送 `mirror.ts` 與測試區接收驗證 `app.ts` / `config.ts` / `tokens.ts`,測試 `test/unit/ad-receiver-mirror.test.ts`);寫入 `backend/src/ingest/ad-{rows,epoch,backfill}.ts`;查詢來源 `backend/src/modules/ad/source.ts`、DC 狀態 `agents.ts`、對帳補漏 `reconcile.ts` / `recon-routes.ts`、ClickHouse `infra/clickhouse/ad-reader.ts`;DC 端 `ad-agent/`;表 `deploy/clickhouse/migrations/005-ad1-ad-events.sql`;部署與實測 `deploy/RUNBOOK-ad.md`(§11 轉送);API.md §6;`docs/AD-AGENT-PLAN.md`、ARCHITECTURE D49 / D52 |
| AD 網域目錄快照(AO-1、AO-2a–2c) | Agent 目錄同步 `ad-agent/src/{directory.rs,directory/{attrs,payload,ldap,tests}.rs}`;接收端與 Redis `backend/src/ad-receiver/{app,payload,directory-payload}.ts`、`backend/src/infra/redis/{ad-receiver,ad-directory}.ts`(Stream `netops:ad:dir`、consumer group `dir-writer`、`directoryResync` 旗標與 5 分鐘冷卻);背景寫入與 API `backend/src/modules/ad-directory/{core/diff,writer,service,routes}.ts`;SQL Server 5 張表與具名函式 `backend/src/infra/db/{schema,ad-directory}.ts`、migration `backend/db/migrations/20261210071320_ao2a-ad-directory/`、fixture `backend/test/fixtures/directory-payload.json`;RBAC `deploy/gateway-rbac.yaml`;部署與啟用 `deploy/RUNBOOK-ad.md` §10;規格 `docs/AD-OBJECT-VPN-PLAN.md`、`docs/API.md` §6.5 / §6.7、`docs/DATABASE.md` §5 |
| AD 分析儀表板、熱力圖、AD AI(AV-2 ~ AV-4) | `backend/src/modules/ad-viz/`、`infra/clickhouse/ad-charts.ts`、`modules/ai/core/ad-explain.ts`、AD 每日摘要存 `palogs/ad-ai-daily/`;前端 `pages/ad/Insight.vue`、`AdDailySummaryCard.vue`、`AdAccountAiDialog.vue`;表 `migrations/006`、`deploy/clickhouse/ad-fix-006.*`;API.md §6.6、§10.5 |
| SmartIT 端點資訊(SI、P1–P11) | 後端 `backend/src/modules/endpoints/`(判斷規則 `lifecycle.ts`、`winupdate.ts`、`health.ts`;已知問題 `known-issues.ts`;AI 建議 `advice.ts`;端點稽核 `audit-*.ts`)、`infra/mssql/{smartit-endpoints,smartit-audit}.ts`、`infra/ms-release-health.ts`、`infra/store/endpoints.ts`;前端 `pages/smartit/{WinUpdate,Endpoints,Audit}.vue`、`api/endpointAudit.ts`、`components/endpoints/*`、`composables/useEndpoints.ts`;企劃 `docs/SMARTIT-PLAN.md`、資料表關聯 `docs/smartit/`;API.md §17。環境變數(預設值):`NETOPS_ENDPOINT_ZONE_DEPT_CODES`(`S18*`,`-` 關閉)、`NETOPS_ENDPOINT_ZONE_NAME_PATTERNS`(空)、`NETOPS_ENDPOINT_AV_STANDARD_SORTS`(`19,20,22`)、`NETOPS_ENDPOINT_DISK_LOW_PCT`(10)、`NETOPS_ENDPOINT_MEMORY_LOW_MB`(4096)、`NETOPS_ENDPOINT_SSD_LOW_HEALTH`(80)、`NETOPS_ENDPOINT_REBOOT_DAYS`(30)、`NETOPS_ENDPOINT_MACHINE_AGE_YEARS`(5)、`NETOPS_KNOWN_ISSUES_{ENABLED,URLS,INTERVAL_MS,TIMEOUT_MS,MAX_BYTES}`(預設 6 小時、10 秒、1 MB、7 個微軟頁面)、`NETOPS_AUDIT_BULK_UPLOAD_MB`(100);**compose 目前沒有傳入 `NETOPS_ENDPOINT_*`**(SMARTIT-PLAN §11) |
| SmartIT 比對(AV-1) | `backend/src/modules/ip-names/smartit*.ts`、`infra/mssql/smartit.ts`;前端 `components/SmartItPendingModal.vue`;主機 `deploy/host2-set-smartit-secrets.sh`(兩區共用)、`ci-smartit-secret.sh`;API.md §11 |
| PA 即時監控(R1、WR-5 戰情室)與測試區收集器開關 | 收集器 `pa-collector/netops_pa/`(開關 `control.py`、鍵 `keys.py`);API `backend/src/modules/pa-live/{live-routes,service}.ts`、Redis `backend/src/infra/redis/`;畫面 `frontend/src/pages/firewall/Live.vue`、`frontend/src/components/warroom/`、`frontend/src/composables/{paLive,useWarroom,useWarroomAi}.ts`;鍵格式 `docs/archive/PA-LIVE-PLAN.md` §4 |
| SSE 串流(S0 驗證、R1、A1 問答) | `backend/src/modules/pa-live/routes.ts`、`docs/API.md` §3.1(逾時與標頭條件)、`docs/archive/test-reports/2026-11-05-s0-sse.md` |
| FTP 對帳與補漏(C3) | `backend/src/modules/pa/{reconcile,recon-routes}.ts`、`backend/src/ingest/backfill.ts`、`backend/src/infra/redis/backfill.ts`;API.md §5.3、ARCHITECTURE D33 |
| 活動熱力圖、時段明細(V-a) | `backend/src/modules/pa-heat/`、`backend/src/infra/clickhouse/heat.ts`、`deploy/clickhouse/{schema.sql,rebuild-day.sh}`;API.md §4.4、VIZ-RULES-DESIGN §3、§4 |
| 冷歸檔(C4) | `backend/src/ingest/archive.ts`、`backend/src/infra/clickhouse/archive.ts`、`backend/src/modules/pa-heat/cold.ts`、`deploy/clickhouse/migrations/004-c4-archive-manifest.sql`、`deploy/host2-setup-pa-archive.sh`;手冊 §8、API.md §4.4、ARCHITECTURE D30 / D35 |
| 對帳後每日同步(AC1) | 後端 `backend/src/modules/ftp/daily-sync.ts`(由 `modules/pa/reconcile.ts` 的 `after` 呼叫)、`pa-events/importer.ts` 的 `sync({ types, days })` / `dayState`、`ad/importer.ts` 的 `dayState`;畫面 `frontend/src/components/DailySyncCard.vue`;API.md §5.4 |
| PA 精準查詢(C5) | 執行者 `pa-collector/netops_pa/pa_query.py`(XML API log、Session Browser、CPU 取樣、逾時取消);API `backend/src/modules/pa-query/`、Redis `backend/src/infra/redis/pa-query.ts`;畫面 `frontend/src/components/PaQueryPanel.vue`(即時監控頁)、`composables/usePaQuery.ts`;API.md §3.3 |
| 分析儀表板(V-b1、V-b2) | 後端 `backend/src/modules/pa-insight/`(國家對照 `countries.ts`);前端邏輯 `frontend/src/composables/useInsight.ts`、`useChartPick.ts`、`ui/charts/{GEChart.vue,echarts.ts,viz-types.ts}`;畫面與圖表 `pages/firewall/Insight.vue`、`ui/charts/{GTrendDualAxis,GSankey,GTopBars,GAppShare,GAllowDeny,GSeverityCards,GThreatTimeline,GWorldMap,GTopCompare}.vue`;API.md §4.5;規格 `docs/archive/HANDOFF-GEMINI-VIZ.md` |
| 活動熱力圖、時段明細(V-a、V-b2) | 前端 `frontend/src/composables/{useHeatmap,useSlice}.ts`、`ui/charts/GHeatmap.vue`、`ui/components/{GDrawer,GSourceBadge}.vue`、`components/SliceDrawer.vue`、`pages/firewall/Heatmap.vue`;後端 `backend/src/modules/pa-heat/`、`backend/src/infra/clickhouse/heat.ts`、`deploy/clickhouse/{schema.sql,rebuild-day.sh}`;API.md §4.4、VIZ-RULES-DESIGN §3、§4 |
| PA 總覽 / 安全事件改查 ClickHouse(C3) | `backend/src/modules/pa/{ch-overview,ch-summary}.ts`、`backend/src/infra/clickhouse/reader.ts`、`backend/src/infra/redis/cache.ts`;ARCHITECTURE D29、D42 |
| 戰情室進出方向(WD / WR-1) | 後端 `backend/src/modules/pa-live/warroom.ts`(`WarroomLink` 的 `outConn` / `outDeny` / `outThreat`、`WarroomSource` / `WarroomSegment` 的 `outConn`、`createClassifier` 的 `inbound`);前端 `frontend/src/composables/useWarroom.ts`(`linkDirectionProbs`、`direction` 篩選)、`components/warroom/{WarroomCanvas,LegendPanel}.vue`;API.md §12、`docs/WARROOM-DIRECTION-POLICY-PLAN.md` §2 |
| PA 安全規則檢視(PR) | 收集器 `pa-collector/netops_pa/policies.py`;後端 `backend/src/modules/pa-policy/`、`backend/src/infra/redis/pa-policy.ts`、`backend/src/infra/store/pa-policy.ts`、`modules/ip-names/routes.ts` 的 `POST /v1/ip-name-range-lookups`、AI 判讀 `modules/ai/service.ts`(`kind: 'pa-policy'`)與 `pa-policy/verify.ts`(SSE `verify`);前端 `api/paPolicy.ts`、`composables/{usePaPolicy,usePaPolicyCheck,usePaPolicyViz,usePaPolicyExport,usePolicyRuleDrawer}.ts`、`pages/firewall/Policies.vue`、`components/policies/*`;備份 `deploy/kb-backup/backup.sh`(`papolicy`);API.md §13、PA-LIVE-PLAN §4、ARCHITECTURE D22、`docs/WARROOM-DIRECTION-POLICY-PLAN.md` §3 |
| PA 威脅特徵碼(TS) | 收集器 `pa-collector/netops_pa/signatures.py`;後端 `backend/src/modules/pa-signature/`(含 `ai.ts`)、`backend/src/infra/redis/pa-signature.ts`、`backend/src/infra/store/pa-signature.ts`、`infra/clickhouse/reader.ts` 的 `signatureHitCounts` / `signatureHits` / `topApps`、`modules/pa-live/warroom.ts` 的 `newSignatureHits`;前端 `api/paSignature.ts`、`composables/{usePaSignature,usePaSignatureDrawer}.ts`、`pages/firewall/Signatures.vue`、`components/signatures/*`、`components/warroom/NewSignatureHitsBar.vue`;備份 `deploy/kb-backup/backup.sh`(`pa-signature`);API.md §14、PA-LIVE-PLAN §4、`docs/archive/THREAT-SIGNATURE-PLAN.md` |
| 事件處理紀錄(IR-1 ~ IR-4) | 後端 `backend/src/infra/db/incidents.ts`、`backend/src/modules/incident/{sources,service,routes}.ts`(附 `retentionDays`);前端 `api/incident.ts`、`composables/useIncidents.ts`、`pages/ops/Incidents.vue`(`/ops/incidents`)、`components/incident/{IncidentMiniTimeline,IncidentCreateModal,IncidentDetailDrawer,IncidentTimelineView,IncidentCalendarView,MarkButton,MarkDialog}.vue`、`components/incident/timelineOption.ts`、`ui/charts/echarts.ts`、`mock/incident.ts`;事件處理頁支援 `?id=` 開抽屜、安全事件頁 `pages/firewall/Events.vue` 支援 `from` / `to`;各頁標記入口(`pages/firewall/{Live,Search,Events}.vue`、`pages/ad/{Search,Insight}.vue`、`components/SliceDrawer.vue`);API.md §15、`docs/INCIDENT-REPORT-PLAN.md`、`docs/DATABASE.md` |
| 每日統計與管理報告(RP-1 ~ RP-3) | 後端 `backend/src/infra/db/{daily-metrics,reports}.ts`、`backend/src/modules/report/{sources,rollup,period,composer,service,routes}.ts`;前端 `api/report.ts`、`composables/useReports.ts`、`pages/ops/Reports.vue`(`/ops/reports`,R1–R8 含可點擊的精簡甘特圖;列印為全域 `ui/styles/base.css` `@media print` 與 `ui/print.ts`)、`components/report/reportCharts.ts`、`mock/report.ts`;API.md §16、`docs/INCIDENT-REPORT-PLAN.md` §4 |
| 操作手冊(IR / RP) | `docs/manual/ir-rp/index.html`(給系統 / 網路工程師的標記與報告操作手冊,測試區截圖在 `img/`)、`docs/manual/ir-rp/NetOps-IR-RP-操作手冊.pdf` |
| PA log 寫入 ClickHouse(C2) | `backend/src/ingest/`、`backend/src/infra/{clickhouse,redis/ingest.ts}`、`deploy/clickhouse/`、手冊 `docs/PA-LOG-CLICKHOUSE-GUIDE.md` §6;Redis 鍵 `docs/archive/PA-LIVE-PLAN.md` §4 |
| 新版部署 | `.gitlab-ci.yml`、`deploy/` |
| 正式區部署(主機 3) | `.gitlab-ci.yml` 的 `build-prod` / `deploy-prod` / `rbac-prod`、`deploy/host3-*.sh`、`deploy/netops-prod.env.example`、`deploy/RUNBOOK-prod.md`、`docs/PROD-RELEASE-IR-RP.md` |
| 接入規劃與決策 | `docs/ARCHITECTURE.md`、`docs/IMPL-PLAN.md`、`docs/archive/PA-LIVE-PLAN.md`(PA 即時監控與 AI 搬移) |
| 資料與 AI 流程(現況、過渡期、未來目標) | `docs/FLOW-ARCHITECTURE.md` |
| 新版畫面與主題色 | `docs/UI-GUIDE.md` |

## 6. 測試地圖

`backend/test/unit/`:OpenAPI 必填欄位、內部 Token 驗證與錯誤格式、部署區與服務設定、`/readyz`、長時間工作(`cd backend && npm test`)。`frontend/test/`:選單、路由守衛、應用層守衛、風格、工作 / 狀態輪詢、各頁純函式、網址條件、連結(`cd frontend && npm test`);畫面以 `MOCK=admin|viewer|noapp npm run dev` 在瀏覽器檢查。舊版沒有自動化測試,只有 `scripts/` 的手動探測;B2 已補上模組測試(`pa`、`ad`、`kb`、`logs` 以同一批假 log 與舊版 `server/lib` 比對)。

## 7. 已知差異(與 Gateway §10.7.2)

| 差異 | 狀態 |
| --- | --- |
| 整個後端使用 Express 與 JavaScript、沒有 OpenAPI | 新版已處理(B1、B2:Fastify + TypeScript、OpenAPI);舊版切換前保留(D12) |
| 前端 JavaScript、Element Plus,與 GigaItApp、入口網元件不同 | 新版 `frontend/` 已改用 `src/ui/` 與 TypeScript(F1);舊版 `src/` 與根目錄 Element Plus / Tailwind 依 D12、D18 保留到舊版停用(`docs/UI-GUIDE.md` §4) |
| 自建登入、Bearer Token 存 localStorage | B2、F1 移除 |
| 回應格式與時間不符 BACKEND-GUIDE §5 | 新版已處理(B2) |
| 資料寫在 `uploads/`、各模組自行讀寫 | 新版已集中到 `infra/store`(B2);不寫入資料庫(D20);即時資料規劃放 Redis(D19) |
