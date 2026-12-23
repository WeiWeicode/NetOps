/**
 * Fastify 應用程式(由 Gateway samples/node-backend 複製,IMPL-PLAN B0):
 *   - 驗證 X-Internal-Token(BACKEND-GUIDE.md §4.2),身分放在 req.identity;dev 也不略過(AGENT.md §7.1)
 *   - 錯誤格式 { code, message, requestId, details? }(§5.3),不回傳堆疊或內部路徑
 *   - GET /healthz、GET /readyz、GET /openapi.json(§5.4、§6)
 *   - setupGateway:API 監控送 giga-observe、開始服務後自動註冊(§7.5、§11)
 *   - app.store:資料存取(infra/store,ARCHITECTURE D8);app.jobs:長時間工作(infra/jobs,D6)
 */
import swagger from '@fastify/swagger';
import { createTokenVerifier, errorBody, INTERNAL_TOKEN_HEADER, type GatewayIdentity } from '@giganexus/backend-sdk';
import { setupGateway } from '@giganexus/backend-sdk/fastify';
import Fastify, { type FastifyInstance } from 'fastify';
import type { Config } from './config.js';
import { AppError } from './errors.js';
import { JobRunner } from './infra/jobs/index.js';
import { DataFileError } from './infra/store/files.js';
import { createStore, type Store } from './infra/store/index.js';
import { createFtp, type Ftp } from './infra/ftp/index.js';
import { createAdImporter } from './modules/ad/importer.js';
import adRoutes from './modules/ad/routes.js';
import adReconRoutes from './modules/ad/recon-routes.js';
import { createAdReconciler } from './modules/ad/reconcile.js';
import { createChAdSource, createFtpAdSource, type AdQuerySource } from './modules/ad/source.js';
import { createAdChReader, type AdChReader } from './infra/clickhouse/ad-reader.js';
import { connectAdStatusRedis, type AdStatusRedis } from './infra/redis/ad-status.js';
import { connectAdBackfillQueue, type AdBackfillQueue } from './infra/redis/ad-backfill.js';
import { ACCOUNT_CHANGES, CHANNEL_EVENTS, SECURITY_EVENTS } from './modules/ad/core/adlog.js';
import adFtpRoutes from './modules/ftp/ad-routes.js';
import { createAdChartReader, type AdChartReader } from './infra/clickhouse/ad-charts.js';
import { createAdInsightService } from './modules/ad-viz/dashboard.js';
import { createAdColdSlice, createAdHeatService, type AdColdSlice } from './modules/ad-viz/heat.js';
import adVizRoutes from './modules/ad-viz/routes.js';
import ftpRoutes from './modules/ftp/routes.js';
import kbRoutes from './modules/kb/routes.js';
import { createKbService } from './modules/kb/service.js';
import { createEventImporter } from './modules/pa-events/importer.js';
import paEventRoutes from './modules/pa-events/routes.js';
import { createTrafficImporter } from './modules/pa/importer.js';
import logRoutes from './modules/pa/log-routes.js';
import paRoutes from './modules/pa/routes.js';
import { dataQuality } from './modules/pa/data-quality.js';
import { createDropMonitor } from './modules/pa/drop-monitor.js';
import paLiveRoutes, { type StreamTestOptions } from './modules/pa-live/routes.js';
import { connectPaLiveRedis, type PaLiveRedis } from './infra/redis/index.js';
import paLiveLiveRoutes, { type LiveStreamOptions } from './modules/pa-live/live-routes.js';
import { createPaLiveService } from './modules/pa-live/service.js';
import warroomRoutes from './modules/pa-live/warroom-routes.js';
import { createWarroomService } from './modules/pa-live/warroom.js';
import segmentRoutes from './modules/pa-live/segments-routes.js';
import { createSegmentSettingsService } from './modules/pa-live/segments.js';
import { loadGeoIp, type GeoIp } from './infra/geoip/index.js';
import pingRoutes from './modules/ping/routes.js';
import { registerAi } from './modules/ai/index.js';
import type { DailySummaryScheduler } from './modules/ai/daily-summary.js';
import { swaggerOptions } from './openapi.js';
import { createClickHouseReader, type ClickHouseReader } from './infra/clickhouse/reader.js';
import { connectDashboardCache, createDashboardCache, type DashboardCache } from './infra/redis/cache.js';
import { createChSummaryBuilder, type ChSummaryBuilder } from './modules/pa/ch-summary.js';
import { eventsForAi, type ChOverviewDeps } from './modules/pa/ch-overview.js';
import { createReconciler } from './modules/pa/reconcile.js';
import { adDayReady, createDailySync } from './modules/ftp/daily-sync.js';
import reconRoutes from './modules/pa/recon-routes.js';
import { connectBackfillQueue, type BackfillQueue } from './infra/redis/backfill.js';
import { connectPaQueryStore, type PaQueryStore } from './infra/redis/pa-query.js';
import paQueryRoutes from './modules/pa-query/routes.js';
import { createPaQueryService } from './modules/pa-query/service.js';
import { createHeatReader, type HeatReader } from './infra/clickhouse/heat.js';
import { connectColdLock, type ColdLock } from './infra/redis/cold-lock.js';
import { createColdFileClient } from './infra/clickhouse/archive.js';
import { createColdSlice } from './modules/pa-heat/cold.js';
import heatRoutes from './modules/pa-heat/routes.js';
import { createHeatService, type ColdSlice } from './modules/pa-heat/service.js';
import insightRoutes from './modules/pa-insight/routes.js';
import { createInsightService } from './modules/pa-insight/service.js';
import ipNameRoutes from './modules/ip-names/routes.js';
import paPolicyRoutes from './modules/pa-policy/routes.js';
import { createPaPolicyService } from './modules/pa-policy/service.js';
import { connectPaPolicyRedis, type PaPolicyRedis } from './infra/redis/pa-policy.js';
import paSignatureRoutes from './modules/pa-signature/routes.js';
import { createPaSignatureService, type NewSignatureEntry } from './modules/pa-signature/service.js';
import { connectPaSignatureRedis, type PaSignatureRedis } from './infra/redis/pa-signature.js';
import { createIpNameService, type IpNameService } from './modules/ip-names/service.js';
import smartItRoutes from './modules/ip-names/smartit-routes.js';
import { createSmartItSync } from './modules/ip-names/smartit-sync.js';
import { createNanaPeopleSource, createSmartItSource, type SmartItSource } from './infra/mssql/smartit.js';
import { createNanaPeopleLookup, indexNanaPeople, type NanaPeopleLookup } from './modules/ad-directory/core/nana-enrich.js';
import { createSmartItEndpointSource, type SmartItEndpointSource } from './infra/mssql/smartit-endpoints.js';
import { createSmartItAuditSource, type SmartItAuditSource } from './infra/mssql/smartit-audit.js';
import endpointRoutes from './modules/endpoints/routes.js';
import { createEndpointService } from './modules/endpoints/service.js';
import { createEndpointAdviceService } from './modules/endpoints/advice.js';
import type { PaSrcActivity } from './modules/endpoints/health.js';
import endpointAuditRoutes from './modules/endpoints/audit-routes.js';
import { createEndpointAuditService } from './modules/endpoints/audit-service.js';
import type { EndpointHealthRules, EndpointZoneConfig } from './modules/endpoints/health.js';
import { createKnownIssuesProvider, type KnownIssuesProvider } from './infra/ms-release-health.js';
import { createMsrcCatalogProvider, type MsrcCatalogProvider } from './infra/ms-update-catalog.js';
import { createNetOpsDbClient, type NetOpsDbClient } from './infra/db/client.js';
import { createKbCatalogDbStore, type KbCatalogStore } from './infra/db/kb-catalog.js';
import kbCatalogRoutes from './modules/endpoints/kb-routes.js';
import { createKbCatalogService } from './modules/endpoints/kb-catalog-service.js';
import { createIncidentDbStore, type IncidentStore } from './infra/db/incidents.js';
import { createDailyMetricDbStore, type DailyMetricStore } from './infra/db/daily-metrics.js';
import { createReportDbStore, type ReportStore } from './infra/db/reports.js';
import incidentRoutes from './modules/incident/routes.js';
import { createIncidentService } from './modules/incident/service.js';
import { createDailyRollupService } from './modules/report/rollup.js';
import { createGpReader, type GpQueryReader } from './infra/clickhouse/gp-reader.js';
import { createVpnSessionDbStore, type VpnSessionQueryStore } from './infra/db/vpn-sessions.js';
import { createVpnSessionService } from './modules/vpn/service.js';
import { createVpnQueryService } from './modules/vpn/query-service.js';
import vpnRoutes from './modules/vpn/routes.js';
import { createAdDirectoryDbStore, type AdDirectoryStore } from './infra/db/ad-directory.js';
import { connectAdDirectoryRedis, type AdDirectoryRedis } from './infra/redis/ad-directory.js';
import { createAdDirectoryService } from './modules/ad-directory/service.js';
import { createAdDirectoryWriter } from './modules/ad-directory/writer.js';
import adDirectoryRoutes from './modules/ad-directory/routes.js';
import reportRoutes from './modules/report/routes.js';
import { createReportService } from './modules/report/service.js';
import { createLlm } from './infra/llm/index.js';
import { createAdReportSource, createNasReportSource, createPaReportSource, createVpnReportSource, type ReportSource } from './modules/report/sources.js';
import { createNasChReader, type NasChReader } from './infra/clickhouse/nas-reader.js';
import { connectNasStatusRedis, type NasStatusRedis } from './infra/redis/nas-status.js';
import { createNasSettingsService } from './modules/nas/settings.js';
import { createNasCorrelator, type NasCorrelator } from './modules/nas/correlation.js';
import { createNasService } from './modules/nas/service.js';
import nasRoutes from './modules/nas/routes.js';

declare module 'fastify' {
  interface FastifyInstance {
    config: Config;
    store: Store;
    jobs: JobRunner;
    /** ClickHouse 每小時摘要(C3;沒有設定 ClickHouse 時為 null) */
    chSummary: ChSummaryBuilder | null;
    /** IP 對照表(AC3):PA 各 API 的 names、Log 明細名稱搜尋、AI 提示詞 */
    ipNames: IpNameService;
    /** AI 每日摘要排程(AC7) */
    aiDaily: DailySummaryScheduler;
    /** AV-3 AD AI 每日摘要排程 */
    adAiDaily: DailySummaryScheduler;
    /** NetOps 自有 SQL Server(DB-1,D51;未設定時為 null) */
    db: NetOpsDbClient | null;
  }
  interface FastifyRequest {
    identity: GatewayIdentity | null;
  }
  interface FastifyContextConfig {
    /** false:不驗證 Token(健康檢查、OpenAPI) */
    gatewayAuth?: boolean;
    /** true:回應(物件)附上 names = 本回應出現的 IP 的對照名稱(AC3;沿用該 API 的權限) */
    ipNames?: boolean;
  }
}

/** deps:測試時注入假 FTP(AGENT.md §9)與縮短的串流間隔;正式執行一律由設定建立 */
export async function buildApp(
  config: Config,
  deps: {
    ftp?: Ftp;
    streamTest?: StreamTestOptions;
    paLiveRedis?: PaLiveRedis;
    liveStream?: LiveStreamOptions;
    /** 戰情室 GeoIP(測試注入;預設依 GEOIP_DB) */
    geoIp?: GeoIp;
    /** NetOps 自有 SQL Server(DB-1;測試注入,預設依 config.db) */
    db?: NetOpsDbClient | null;
    /** 事件單儲存(IR-1;單元測試可注入假 store,正式執行由 db 建立) */
    incidentStore?: IncidentStore | null;
    /** 每日統計與管理報告儲存(RP-1 / RP-2;單元測試可注入假 store) */
    dailyMetricStore?: DailyMetricStore | null;
    reportStore?: ReportStore | null;
    reportSources?: ReportSource[];
    reportSchedule?: boolean;
    /** VPN 連線紀錄日結與查詢(VP-2 / VP-3;測試注入) */
    vpn?: { store?: VpnSessionQueryStore | null; reader?: GpQueryReader | null; schedule?: boolean; now?: () => number };
    /** AD 目錄快照背景寫入與狀態 API(AO-2c;測試注入) */
    adDirectory?: {
      store?: AdDirectoryStore | null;
      redis?: AdDirectoryRedis | null;
      worker?: boolean;
      now?: () => number;
      /** AO 驗收:NaNa 姓名部門補值(測試注入;undefined 時依 SMARTIT_DB_HOST 自動建立,null 關閉) */
      nanaPeople?: NanaPeopleLookup | null;
    };
    /** 戰情室的「現在」(測試用) */
    warroomNow?: () => number;
    /** 測試區手動開關可否使用(預設依 GW_ENV:正式區 false) */
    paLiveControl?: boolean;
    ai?: { fetch?: typeof fetch; heartbeatMs?: number };
    /** ClickHouse 唯讀查詢(C3);測試注入假實作,null = 不使用 */
    chReader?: ClickHouseReader | null;
    /** 儀表板快取;測試注入(預設依 REDIS_URL) */
    cache?: DashboardCache;
    /** 每小時摘要的「現在」(測試用) */
    chNow?: () => number;
    /** FTP 補漏佇列(C3);測試注入 */
    backfillQueue?: BackfillQueue | null;
    /** AD-3:AD 的 ClickHouse 查詢、DC Agent 心跳、AD 補漏佇列;測試注入(null = 不使用) */
    ad?: {
      reader?: AdChReader | null;
      status?: AdStatusRedis | null;
      backfillQueue?: AdBackfillQueue | null;
      now?: () => number;
      /** AV-2:AD 圖表查詢、冷資料(null = 不使用)、時段明細同步等待(測試縮短) */
      charts?: AdChartReader | null;
      cold?: AdColdSlice | null;
      syncMs?: number;
    };
    /** 熱力圖與時段明細(V-a);測試注入假實作。冷資料(C4 前)沒有實作,冷路由回 409 */
    heat?: { reader?: HeatReader | null; cold?: ColdSlice | null; coldLock?: ColdLock | null; now?: () => number; syncMs?: number };
    /** PA 精準查詢(C5);測試注入,null = 沒有 Redis */
    paQuery?: { store?: PaQueryStore | null; now?: () => number };
    /** PA 安全規則(PR-2);測試注入,null = 沒有 Redis */
    paPolicy?: { redis?: PaPolicyRedis | null; now?: () => number; syncMs?: number };
    /** PA 威脅特徵碼(TS-2);測試注入,null = 沒有 Redis */
    paSignature?: { redis?: PaSignatureRedis | null; now?: () => number; syncMs?: number; syncWaitMs?: number };
    /** SmartIT 比對(AV-1);測試注入假資料來源(null = 未啟用)與排程時間(-1 = 不自動) */
    smartit?: { source?: SmartItSource | null; syncHour?: number; now?: () => number; cooldownMs?: number };
    /** 端點電腦 / Windows 更新(SI-1 / P1 / P3–P6 / P7–P10);測試注入假資料來源(null = 未啟用) */
    endpoints?: {
      source?: SmartItEndpointSource | null;
      auditSource?: SmartItAuditSource | null;
      now?: () => number;
      cooldownMs?: number;
      cacheMs?: number;
      warm?: boolean;
      zone?: EndpointZoneConfig;
      healthRules?: EndpointHealthRules;
      knownIssues?: KnownIssuesProvider | null;
      bulkUploadMbPerDay?: number;
      /** P11: 注入 PA 近 24h 流量來源(null = 未啟用) */
      paTraffic?: { recentSrcActivity(ips: readonly string[], fromMs: number, toMs: number, signal?: AbortSignal): Promise<PaSrcActivity[]> } | null;
      /** P11: 測試用縮短 PA 流量查詢逾時 */
      paTrafficTimeoutMs?: number;
      /** P2: 注入測試用 LLM */
      adviceLlm?: { chatOnce: ReturnType<typeof createLlm>['chatOnce'] } | null;
    };
    /** KB-1b: Windows 更新 KB 目錄與 MSRC 同步(測試注入) */
    kbCatalog?: {
      store?: KbCatalogStore | null;
      msrc?: MsrcCatalogProvider | null;
      msrcFactory?: (onSynced: () => Promise<void>) => MsrcCatalogProvider;
      schedule?: boolean;
      cooldownSec?: number;
      now?: () => number;
    };
    /** NS-8 / NS-10: 群暉 NAS Syslog API、偵測規則、跨資料源即時關聯與設定(測試注入) */
    nas?: {
      reader?: NasChReader | null;
      status?: NasStatusRedis | null;
      correlator?: NasCorrelator | null;
      /** A3: NAS 即時 NaNa 補值來源(測試注入;undefined 時依 SMARTIT_DB_HOST 建立無快取查詢,null 關閉) */
      nanaPeople?: NanaPeopleLookup | null;
      now?: () => number;
      findingsTimeoutMs?: number;
      exportSyncMs?: number;
      exportSyncMaxRows?: number;
    };
    /** 服務日誌的輸出(測試檢查日誌內容用;預設 stdout) */
    logStream?: { write(msg: string): void };
  } = {},
): Promise<FastifyInstance> {
  const app = Fastify({
    logger: { level: config.logLevel, redact: ['req.headers["x-internal-token"]'], ...(deps.logStream ? { stream: deps.logStream } : {}) },
    // 沿用 Gateway 傳下來的 X-Request-Id,寫入每一筆日誌(§5.2)
    requestIdHeader: 'x-request-id',
  });
  app.decorate('config', config);
  app.decorate('store', createStore(config.dataDir));
  const dbClient = deps.db !== undefined ? deps.db : config.db ? createNetOpsDbClient(config.db, { guard: config.gateway.gwEnv === 'dev', log: app.log }) : null;
  app.decorate('db', dbClient);
  if (dbClient) app.addHook('onClose', async () => dbClient.close());
  app.decorate('jobs', new JobRunner({}, (kind, err) => app.log.error({ err, kind }, '工作執行發生非預期錯誤')));
  app.addHook('onClose', async () => app.jobs.close());
  const verify = createTokenVerifier({ jwksUrl: config.gateway.jwksUrl!, audience: config.gateway.serviceCode });

  await app.register(swagger, swaggerOptions(config.gateway.serviceCode, config.gateway.project));
  // 監控 + 自動註冊;需在路由之前註冊。version 隨心跳回報
  await app.register(setupGateway, { env: config.gateway, monitor: config.monitor, version: process.env.npm_package_version });

  app.decorateRequest('identity', null);
  app.addHook('onRequest', async (req) => {
    // 找不到路由交給 404;健康檢查與 OpenAPI 不驗證
    if (!req.routeOptions.url || req.routeOptions.config.gatewayAuth === false) return;
    const token = req.headers[INTERNAL_TOKEN_HEADER];
    if (typeof token !== 'string' || !token) throw new AppError(401, 'NETOPS_INTERNAL_TOKEN_INVALID', '缺少內部 Token');
    try {
      req.identity = await verify(token);
    } catch {
      // 只有 Token 驗證失敗才回 401;Gateway 收到會視為設定錯誤並告警(§5.3)
      throw new AppError(401, 'NETOPS_INTERNAL_TOKEN_INVALID', '內部 Token 無效');
    }
  });

  // IP 對照表(AC3):標了 config.ipNames 的 PA API 回應附上 names(只含本回應出現的 IP;對照表讀取失敗不影響原本的回應)
  app.decorate('ipNames', createIpNameService(app.store.ipNames));
  app.addHook('preSerialization', async (req, reply, payload) => {
    if (!req.routeOptions.config.ipNames || reply.statusCode >= 300 || !payload || typeof payload !== 'object' || Array.isArray(payload)) return payload;
    try {
      return { ...(payload as Record<string, unknown>), names: app.ipNames.namesFor(payload) };
    } catch (err) {
      req.log.error({ err }, 'IP 對照表讀取失敗,回應不附名稱');
      return payload;
    }
  });

  app.addHook('onSend', async (_req, reply) => {
    reply.removeHeader('x-powered-by');
  });

  app.setErrorHandler((err, req, reply) => {
    if (err instanceof AppError) {
      // 外部系統錯誤(FTP 等,帶 cause)的原文只寫日誌,回應只有分類過的訊息;預期內的 503(忙碌、未就緒)不記 error
      const cause = (err as { cause?: unknown }).cause;
      if (cause) req.log.error({ err, cause }, err.code);
      return reply.status(err.status).send(errorBody(err.code, err.message, req.id, err.details));
    }
    const e = err as { validation?: { instancePath: string; message?: string }[]; statusCode?: number };
    if (e.validation)
      return reply.status(400).send(
        errorBody(
          'VALIDATION_FAILED',
          '參數驗證失敗',
          req.id,
          e.validation.map((v) => ({ field: v.instancePath.replace(/^\//, '') || '(body)', message: v.message ?? '' })),
        ),
      );
    if (e.statusCode && e.statusCode < 500) return reply.status(e.statusCode).send(errorBody('VALIDATION_FAILED', '請求格式錯誤', req.id));
    // 資料檔損壞不當成沒有資料(AGENT.md §5);回應不帶檔名,細節只寫日誌
    if (err instanceof DataFileError) {
      req.log.error({ err }, '資料檔無法讀取');
      return reply.status(500).send(errorBody('NETOPS_DATA_CORRUPT', '資料檔損壞或無法讀取,請通知系統負責人', req.id));
    }
    req.log.error({ err }, '非預期錯誤');
    return reply.status(500).send(errorBody('INTERNAL_ERROR', '系統發生錯誤', req.id));
  });
  app.setNotFoundHandler((req, reply) => reply.status(404).send(errorBody('NETOPS_NOT_FOUND', '找不到此 API', req.id)));

  const noAuth = { config: { gatewayAuth: false }, schema: { hide: true } };
  app.get('/healthz', noAuth, async () => ({ status: 'ok' }));
  // 資料目錄可寫入才算就緒;FTP 是外部來源,連不到時由各功能回報,不影響就緒(§5.4)
  app.get('/readyz', noAuth, async (req, reply) =>
    (await app.store.ready()) ? { status: 'ok' } : reply.status(503).send(errorBody('NETOPS_NOT_READY', '資料目錄無法讀寫', req.id)),
  );
  app.get('/openapi.json', noAuth, async () => app.swagger());

  for (const w of config.startupWarnings ?? []) app.log.warn(w);
  await app.register(pingRoutes);
  // S0 串流驗證(SSE,PA-LIVE-PLAN §7)
  await app.register(paLiveRoutes, deps.streamTest ?? {});
  // PA 即時監控(R1):只讀 netops-redis;Redis 停止時只有即時監控受影響(不影響 /readyz 與其他功能)
  const paLiveRedis = deps.paLiveRedis ?? (config.redisUrl ? connectPaLiveRedis(config.redisUrl, app.log) : null);
  if (paLiveRedis) app.addHook('onClose', async () => paLiveRedis.close());
  // 戰情室(WR-1、WR-2):離線 GeoIP + 網段設定檔;SSE logs 每筆補 country、segment;TS-2 附新特徵碼命中提示
  let newSigMap: (() => Map<string, NewSignatureEntry>) | null = null;
  const warroom = createWarroomService(paLiveRedis, {
    geo: deps.geoIp ?? loadGeoIp(config.geoipDb, app.log),
    store: app.store.warroom,
    log: app.log,
    now: deps.warroomNow,
    newSignatures: () => newSigMap?.() ?? new Map(),
  });
  await app.register(paLiveLiveRoutes, {
    live: createPaLiveService(paLiveRedis, { log: app.log, controlAllowed: deps.paLiveControl ?? ['dev', 'test'].includes(config.gateway.gwEnv) }),
    stream: deps.liveStream,
    enrich: warroom.enrich,
  });
  await app.register(warroomRoutes, { warroom });
  // 網段設定(SG-1):畫面維護 warroom/warroom.json,存檔後戰情室下一次請求就套用
  await app.register(segmentRoutes, { svc: createSegmentSettingsService({ store: app.store.warroom, warroom, now: deps.warroomNow }) });

  // PA 匯入(背景同步在程序內執行,單一容器,D9)
  const ftp = deps.ftp ?? createFtp(config.ftp);
  const paDeps = { ftp, store: app.store.pa, ftpConfig: config.ftp, log: app.log };
  // TRAFFIC 同步只排 FTP 保留期限內的檔(#4)
  const traffic = createTrafficImporter({ ...paDeps, retentionDays: config.ftpRetentionDays });
  const events = createEventImporter(paDeps);
  const ad = createAdImporter({ ftp, store: app.store.ad, ftpConfig: config.ftp, log: app.log });
  app.addHook('onReady', async () => {
    traffic.start();
    events.start();
    ad.start();
  });
  app.addHook('onClose', async () => {
    ad.stop();
    await Promise.all([traffic.stop(), events.stop()]);
  });
  // ClickHouse 查詢(C3):總覽與安全事件依設定切換來源;每小時摘要在背景建(單一容器,D9)
  const chReader = deps.chReader !== undefined ? deps.chReader : config.clickhouse ? createClickHouseReader(config.clickhouse) : null;
  const chBuilder = chReader ? createChSummaryBuilder({ reader: chReader, store: app.store.pa, log: app.log, ...config.chSummary, now: deps.chNow }) : null;
  app.decorate('chSummary', chBuilder);
  const cache = deps.cache ?? (config.redisUrl ? connectDashboardCache(config.redisUrl) : createDashboardCache(null));
  app.addHook('onClose', async () => cache.close());
  if (chBuilder) {
    app.addHook('onReady', async () => chBuilder.start());
    app.addHook('onClose', async () => chBuilder.stop());
  }
  const ch: ChOverviewDeps = { reader: chReader, builder: chBuilder, cache, log: app.log };
  // PA 總覽、安全事件、明細只查 ClickHouse(ARCHITECTURE D43);FTP 只做對帳與補漏、AD 與 AI
  await app.register(paRoutes, { ch, quality: (from, to) => dataQuality(app.store.pa, from, to) });
  // 收集器丟棄 log 的監看(每分鐘讀心跳);結果顯示在流量總覽
  if (paLiveRedis) {
    const drops = createDropMonitor({ redis: paLiveRedis, store: app.store.pa, log: app.log });
    app.addHook('onReady', async () => drops.start());
    app.addHook('onClose', async () => drops.stop());
  }
  await app.register(logRoutes, { limit: config.search.limit, seconds: config.search.seconds, ch });
  // FTP 對帳與補漏(C3,D33):對帳在本服務(只用已分析的 FTP 摘要);補漏工作交給 netops-ingest(Redis 佇列)
  const backfillQueue = deps.backfillQueue !== undefined ? deps.backfillQueue : config.redisUrl ? connectBackfillQueue(config.redisUrl) : null;
  if (backfillQueue) app.addHook('onClose', async () => backfillQueue.close());
  // 對帳後每日同步解密 / GlobalProtect / User-ID / AD(AC1;NETOPS_DAILY_SYNC=0 關閉;跟著自動對帳跑,沒有對帳就不跑)
  const daily = createDailySync({
    events,
    ad,
    log: app.log,
    enabled: config.dailySync && Boolean(chReader && chBuilder) && config.reconAt >= 0,
    at: config.reconAt,
    retentionDays: config.ftpRetentionDays,
    now: deps.chNow,
  });
  // AC7:AI 每日摘要在 registerAi 建立(下面);對帳每一輪、每日同步之後在背景觸發,不等 AI 回答(AI 主機無法使用不影響對帳與同步)
  let aiDaily: { kick(): void } | null = null;
  // AV-3:AD AI 每日摘要(PA 每日摘要之後;PA 產生中時等下一輪)
  let adAiDaily: { kick(): void } | null = null;
  // AD-3:AD 對帳在每日同步(含 AD 匯入)之後;錯誤只寫日誌
  let adRecon: { run(): Promise<void> } | null = null;
  const afterRecon = async () => {
    await daily.run();
    await adRecon?.run().catch((err) => app.log.warn({ err: (err as Error).name }, '[AD 對帳] 失敗'));
    aiDaily?.kick();
    adAiDaily?.kick();
  };
  // 對帳發現缺口時自動送補漏(需求方 2026-11-13 決定;NETOPS_RECON_AUTO_BACKFILL=0 關閉)
  const recon =
    chReader && chBuilder
      ? createReconciler({
          traffic,
          reader: chReader,
          builder: chBuilder,
          store: app.store.pa,
          log: app.log,
          at: config.reconAt,
          backfill: { queue: backfillQueue, enabled: config.reconAutoBackfill, retentionDays: config.ftpRetentionDays },
          after: afterRecon,
          now: deps.chNow,
        })
      : null;
  if (recon) {
    app.addHook('onReady', async () => recon.start());
    app.addHook('onClose', async () => recon.stop());
  }
  await app.register(reconRoutes, { recon, queue: backfillQueue });
  // PA 精準查詢(C5,D31):netops-api 只驗證與送出,PA-560 由 netops-pa 查(PA_QUERY_ENABLED)
  const paQueryStore = deps.paQuery?.store !== undefined ? deps.paQuery.store : config.redisUrl ? connectPaQueryStore(config.redisUrl) : null;
  await app.register(paQueryRoutes, { svc: createPaQueryService(paQueryStore, deps.paQuery?.now) });
  // 活動熱力圖、時段明細(V-a):只讀彙總表與 1 天內的原始表;更早的時段讀 NAS 冷歸檔(C4,NETOPS_ARCHIVE_ENABLED=1 才開放)
  const heatReader = deps.heat?.reader !== undefined ? deps.heat.reader : config.clickhouse ? createHeatReader(config.clickhouse) : null;
  const cold = deps.heat?.cold !== undefined ? deps.heat.cold : config.clickhouseCold ? createColdSlice(createColdFileClient(config.clickhouseCold), app.log) : null;
  // 冷查詢鎖(全系統 1 個,和 netops-ingest 的歸檔匯出共用);沒有 Redis 時冷查詢一律回 429(不回 5xx)
  const coldLock = deps.heat?.coldLock !== undefined ? deps.heat.coldLock : cold && config.redisUrl ? connectColdLock(config.redisUrl) : null;
  if (coldLock) app.addHook('onClose', async () => coldLock.close());
  const heatSvc = createHeatService({
    heat: heatReader,
    cache,
    recon,
    ttlDays: config.paTtlDays,
    cold,
    coldLock,
    log: app.log,
    now: deps.heat?.now,
  });
  await app.register(heatRoutes, { svc: heatSvc, syncMs: deps.heat?.syncMs });
  // 分析儀表板(V-b1):彙總表與威脅原始表,最長 90 天
  const insightSvc = createInsightService({ heat: heatReader, cache, recon, log: app.log, now: deps.heat?.now });
  await app.register(insightRoutes, { svc: insightSvc });
  await app.register(paEventRoutes, { events, ch });
  // AD-3:查詢來源(NETOPS_AD_SOURCE)、DC Agent 狀態、FTP 對帳與補漏
  const adReader =
    deps.ad?.reader !== undefined
      ? deps.ad.reader
      : config.clickhouse
        ? createAdChReader(config.clickhouse, fetch, { securityEvents: SECURITY_EVENTS, channelEvents: CHANNEL_EVENTS, accountChanges: ACCOUNT_CHANGES })
        : null;
  if (config.ad.source === 'clickhouse' && !adReader) throw new Error('NETOPS_AD_SOURCE=clickhouse 需要 ClickHouse 設定');
  const adSource: AdQuerySource = config.ad.source === 'clickhouse' && adReader ? createChAdSource(adReader) : createFtpAdSource(ad);
  const adStatus = deps.ad?.status !== undefined ? deps.ad.status : config.redisUrl ? connectAdStatusRedis(config.redisUrl) : null;
  if (adStatus) app.addHook('onClose', async () => adStatus.close());
  const adQueue = deps.ad?.backfillQueue !== undefined ? deps.ad.backfillQueue : config.redisUrl ? connectAdBackfillQueue(config.redisUrl) : null;
  if (adQueue) app.addHook('onClose', async () => adQueue.close());
  const adReconciler =
    adReader && config.ftp
      ? createAdReconciler({
          ad,
          reader: adReader,
          queue: adQueue,
          log: app.log,
          adDir: config.ftp.adDir,
          ftpRetentionDays: config.ftpRetentionDays,
          ttlDays: config.ad.ttlDays,
          autoBackfill: config.reconAutoBackfill,
          now: deps.ad?.now,
        })
      : null;
  adRecon = adReconciler;
  await app.register(adRoutes, { ad, source: adSource, status: adStatus, heartbeat: { staleSec: config.ad.heartbeatStaleSec, offlineSec: config.ad.heartbeatOfflineSec }, now: deps.ad?.now });
  await app.register(adReconRoutes, { recon: adReconciler, queue: adQueue });
  // AO-2c / AO-3:AD 目錄快照背景寫入工作(單一容器,AGENT §7.3)與網域物件 / 同步狀態 / 健康檢查 / VPN 群組 API
  let readPaPolicySnapshot: (() => Promise<import('./modules/pa-policy/core.js').Snapshot | null>) | null = null;
  let readSmartItCrossRef: (() => Promise<import('./modules/endpoints/service.js').SmartItCrossRefSnapshot>) | null = null;
  const adDirStore = deps.adDirectory?.store !== undefined ? deps.adDirectory.store : dbClient ? createAdDirectoryDbStore(dbClient) : null;
  const adDirRedis = deps.adDirectory?.redis !== undefined ? deps.adDirectory.redis : config.redisUrl ? connectAdDirectoryRedis(config.redisUrl) : null;
  const adDirSvc = createAdDirectoryService({
    store: adDirStore,
    dirRedis: adDirRedis,
    statusRedis: adStatus,
    heartbeat: { staleSec: config.ad.heartbeatStaleSec, offlineSec: config.ad.heartbeatOfflineSec },
    resyncCooldownSec: config.ad.dirResyncCooldownSec,
    lockoutDurationMin: config.ad.dirLockoutDurationMin,
    staleDays: config.ad.dirStaleDays,
    vpnOu: config.ad.dirVpnOu,
    resignedOus: config.ad.dirResignedOus,
    privilegedGroups: config.ad.dirPrivilegedGroups,
    highPrivVpnGroups: config.ad.dirHighPrivVpnGroups,
    netbiosMap: config.ad.dirNetbiosMap,
    vpnBaseDestinations: config.ad.dirVpnBaseDestinations,
    vpnBaseGroups: config.ad.dirVpnBaseGroups,
    builtinGroups: config.ad.dirBuiltinGroups,
    nanaPeople:
      deps.adDirectory?.nanaPeople !== undefined
        ? deps.adDirectory.nanaPeople
        : config.smartit
          ? createNanaPeopleLookup({ fetchPeople: createNanaPeopleSource(config.smartit.db).fetchPeople, log: app.log })
          : null,
    policySnapshot: async () => (readPaPolicySnapshot ? readPaPolicySnapshot() : null),
    smartItCrossRef: async () =>
      readSmartItCrossRef
        ? readSmartItCrossRef()
        : { available: false, reason: 'disabled', notice: '尚未設定 SmartIT 資料庫連線，無法執行 SmartIT 交叉比對', generatedAt: null, byName: new Map(), endpoints: [] },
    now: deps.adDirectory?.now ?? deps.ad?.now,
  });
  await app.register(adDirectoryRoutes, { svc: adDirSvc });
  const adDirWriter =
    adDirStore && adDirRedis && deps.adDirectory?.worker !== false
      ? createAdDirectoryWriter({
          redis: adDirRedis,
          store: adDirStore,
          log: app.log,
          segmentTimeoutMs: config.ad.dirSegmentTimeoutMin * 60_000,
          deleteDropThresholdPct: config.ad.dirDeleteDropThresholdPct,
          now: deps.adDirectory?.now,
        })
      : null;
  if (adDirWriter) {
    app.addHook('onReady', async () => adDirWriter.start());
  }
  if (adDirWriter || adDirRedis) {
    app.addHook('onClose', async () => {
      const stopping = adDirWriter?.stop();
      await adDirRedis?.close();
      await stopping;
    });
  }
  // AV-2:AD 圖表(儀表板 C1–C11、熱力圖、時段明細);只讀 ClickHouse(ad_events、ad_heat_*),冷資料讀 NAS ad-archive(冷查詢鎖和 PA 共用)
  const adCharts = deps.ad?.charts !== undefined ? deps.ad.charts : config.clickhouse ? createAdChartReader(config.clickhouse) : null;
  const adCold = deps.ad?.cold !== undefined ? deps.ad.cold : config.clickhouseCold ? createAdColdSlice(createColdFileClient(config.clickhouseCold), app.log) : null;
  const adLinker = { linkAccount: app.ipNames.linkAccount, lookup: app.ipNames.lookup };
  const adInsightSvc = createAdInsightService({ reader: adCharts, cache, linker: adLinker, rawTtlDays: config.ad.ttlDays, log: app.log, now: deps.ad?.now });
  const adHeatSvc = createAdHeatService({ reader: adCharts, cache, linker: adLinker, rawTtlDays: config.ad.ttlDays, cold: adCold, coldLock, log: app.log, now: deps.ad?.now });
  await app.register(adVizRoutes, {
    insight: adInsightSvc,
    heat: adHeatSvc,
    syncMs: deps.ad?.syncMs,
  });
  await app.register(adFtpRoutes, { ad, daily: daily.status });
  const kb = createKbService(app.store.kb, app.log);
  await app.register(kbRoutes, { kb });
  await app.register(ipNameRoutes, { svc: app.ipNames });
  // SmartIT / NaNa 比對(AV-1):每天 SMARTIT_SYNC_HOUR 點比對、只產生待確認結果;未設定 SMARTIT_DB_HOST 時關閉(API 回 NETOPS_SMARTIT_DISABLED)
  const smartIt = createSmartItSync({
    source: deps.smartit?.source !== undefined ? deps.smartit.source : config.smartit ? createSmartItSource(config.smartit.db) : null,
    ipNames: app.ipNames,
    store: app.store.ipNames,
    log: app.log,
    syncHour: deps.smartit?.syncHour ?? config.smartit?.syncHour ?? -1,
    now: deps.smartit?.now,
    cooldownMs: deps.smartit?.cooldownMs,
  });
  await app.register(smartItRoutes, { sync: smartIt });
  app.addHook('onReady', async () => smartIt.start());
  app.addHook('onClose', async () => smartIt.stop());
  // 端點電腦與 Windows 更新合規(SI-1 ~ SI-3 / P1 / P3–P6):同一組 SmartIT 唯讀連線,記憶體快取 15 分鐘;標記存 infra/store
  const knownIssuesProvider: KnownIssuesProvider | null =
    deps.endpoints?.knownIssues !== undefined
      ? deps.endpoints.knownIssues
      : deps.endpoints?.source === undefined && config.smartit && config.endpoints.knownIssues.enabled
        ? createKnownIssuesProvider({
            config: config.endpoints.knownIssues,
            store: app.store.endpoints,
            now: deps.endpoints?.now,
            onLog: (level, msg, meta) => app.log[level](meta ?? {}, msg),
          })
        : null;
  const paTrafficSource =
    deps.endpoints?.paTraffic !== undefined
      ? deps.endpoints.paTraffic
      : chReader?.recentSrcActivity
        ? {
            recentSrcActivity: (ips: readonly string[], fromMs: number, toMs: number, signal?: AbortSignal) =>
              chReader.recentSrcActivity!(ips, fromMs, toMs, signal),
          }
        : null;
  const endpointSvc = createEndpointService({
    source: deps.endpoints?.source !== undefined ? deps.endpoints.source : config.smartit ? createSmartItEndpointSource(config.smartit.db) : null,
    marks: app.store.endpoints,
    zone: deps.endpoints?.zone ?? config.endpoints.zone,
    healthRules: deps.endpoints?.healthRules ?? config.endpoints.health,
    knownIssues: knownIssuesProvider,
    paTraffic: paTrafficSource,
    paTrafficTimeoutMs: deps.endpoints?.paTrafficTimeoutMs,
    now: deps.endpoints?.now,
    cooldownMs: deps.endpoints?.cooldownMs,
    cacheMs: deps.endpoints?.cacheMs,
    log: app.log,
  });
  readSmartItCrossRef = () => endpointSvc.crossReference();
  const adviceLlm =
    deps.endpoints?.adviceLlm !== undefined
      ? deps.endpoints.adviceLlm
      : config.ai.llm.url
        ? createLlm(config.ai.llm, deps.ai?.fetch ?? fetch)
        : null;
  const endpointAdviceSvc = createEndpointAdviceService({
    getSummary: () => endpointSvc.summary(),
    llm: adviceLlm,
    store: app.store.endpoints,
    now: deps.endpoints?.now,
    log: app.log,
  });
  await app.register(endpointRoutes, { svc: endpointSvc, advice: endpointAdviceSvc });
  // P7–P9 端點稽核(K1 獨立權限 netops.endpoint-audit.read;獨立查詢不進 15 分鐘端點快照)
  const endpointAuditSvc = createEndpointAuditService({
    source: deps.endpoints?.auditSource !== undefined ? deps.endpoints.auditSource : config.smartit ? createSmartItAuditSource(config.smartit.db) : null,
    bulkUploadMbPerDay: deps.endpoints?.bulkUploadMbPerDay ?? config.endpoints.audit.bulkUploadMbPerDay,
    now: deps.endpoints?.now,
    log: app.log,
  });
  await app.register(endpointAuditRoutes, { svc: endpointAuditSvc });
  // 啟動後在背景預熱快取,第一個開頁的人不用等完整讀取(失敗只記錄)
  if (deps.endpoints?.warm !== false) app.addHook('onReady', async () => void endpointSvc.warm());
  if (knownIssuesProvider && deps.endpoints?.knownIssues === undefined) {
    app.addHook('onReady', async () => knownIssuesProvider.start());
    app.addHook('onClose', async () => knownIssuesProvider.stop());
  }
  // PA 安全規則(PR-2):只讀 netops-pa 寫的快照;內容雜湊變了存版本(每 5 分鐘也檢查一次,沒人開頁面時版本也不漏)
  const paPolicyRedis = deps.paPolicy?.redis !== undefined ? deps.paPolicy.redis : config.redisUrl ? connectPaPolicyRedis(config.redisUrl) : null;
  if (paPolicyRedis) app.addHook('onClose', async () => paPolicyRedis.close());
  const paPolicy = createPaPolicyService({ redis: paPolicyRedis, store: app.store.paPolicy, log: app.log, now: deps.paPolicy?.now });
  readPaPolicySnapshot = async () => (await paPolicy.currentSnapshot())?.snap ?? null;
  await app.register(paPolicyRoutes, { svc: paPolicy });
  if (paPolicyRedis && deps.paPolicy?.syncMs !== 0) {
    const t = setInterval(() => void paPolicy.sync().catch(() => undefined), deps.paPolicy?.syncMs ?? 300_000);
    t.unref();
    app.addHook('onClose', async () => clearInterval(t));
  }
  // PA 威脅特徵碼(TS-2):單一容器內背景定期同步(預設 10 分鐘,D1/D2),比對 Redis 清單與 infra/store 上一版精簡索引存差異檔(保留 90 份)
  const paSignatureRedis = deps.paSignature?.redis !== undefined ? deps.paSignature.redis : config.redisUrl ? connectPaSignatureRedis(config.redisUrl) : null;
  if (paSignatureRedis) app.addHook('onClose', async () => paSignatureRedis.close());
  const paSignature = createPaSignatureService({
    redis: paSignatureRedis,
    store: app.store.paSignature,
    chReader,
    policy: paPolicy,
    jobs: app.jobs,
    log: app.log,
    now: deps.paSignature?.now,
    syncWaitMs: deps.paSignature?.syncWaitMs,
  });
  newSigMap = paSignature.newSignatureMap;
  await app.register(paSignatureRoutes, { svc: paSignature });
  if (paSignatureRedis && deps.paSignature?.syncMs !== 0) {
    app.addHook('onReady', async () => void paSignature.sync().catch(() => undefined));
    const t = setInterval(() => void paSignature.sync().catch(() => undefined), deps.paSignature?.syncMs ?? 600_000);
    t.unref();
    app.addHook('onClose', async () => clearInterval(t));
  }
  // VP-2 / VP-3 / VP-5 / VP-6 / AO-4:VPN 連線紀錄儲存與查詢(供日結、VP-3 API、AO-4 AD 群組連動、VP-6 AI 撞密碼研判與 RP 每日統計共用)
  const vpnStore = deps.vpn?.store !== undefined ? deps.vpn.store : dbClient ? createVpnSessionDbStore(dbClient) : null;
  const gpReader = deps.vpn?.reader !== undefined ? deps.vpn.reader : config.clickhouse ? createGpReader(config.clickhouse) : null;
  const vpnQuerySvc = createVpnQueryService({
    store: vpnStore,
    reader: gpReader,
    chReader,
    adDirectory: adDirSvc,
    adDirStore,
    policySnapshot: async () => (readPaPolicySnapshot ? readPaPolicySnapshot() : null),
    smartItCrossRef: () => endpointSvc.crossReference(),
    trafficTtlDays: config.paTtlDays.traffic,
    now: deps.vpn?.now,
    log: app.log,
  });

  // NS-8 / NS-10:群暉 NAS Syslog API、偵測規則(查詢時計算 NQ6)、跨資料源即時關聯(D50 ①)與設定(nas/config.json)
  const nasReader = deps.nas?.reader !== undefined ? deps.nas.reader : config.clickhouse ? createNasChReader(config.clickhouse) : null;
  const nasStatusRedis = deps.nas?.status !== undefined ? deps.nas.status : config.redisUrl ? connectNasStatusRedis(config.redisUrl) : null;
  if (nasStatusRedis) app.addHook('onClose', async () => nasStatusRedis.close());
  const nasSettingsSvc = createNasSettingsService({ store: app.store.nas, now: deps.nas?.now });
  const nasNanaPeople: NanaPeopleLookup | null =
    deps.nas?.nanaPeople !== undefined
      ? deps.nas.nanaPeople
      : deps.adDirectory?.nanaPeople !== undefined
        ? deps.adDirectory.nanaPeople
        : config.smartit
          ? (() => {
              const src = createNanaPeopleSource(config.smartit.db);
              // D50 ①: NAS 關聯不快取姓名與部門，每次回應即時向 NaNa 查詢並保留錯誤供 incompleteReasons 標示
              return {
                async lookup(employeeIds) {
                  if (!employeeIds.length) return new Map();
                  return indexNanaPeople(await src.fetchPeople(employeeIds));
                },
              };
            })()
          : null;
  const nasCorrelator =
    deps.nas?.correlator !== undefined
      ? deps.nas.correlator
      : createNasCorrelator({
          reader: nasReader,
          adDirectory: adDirStore,
          nanaPeople: nasNanaPeople,
          ipNames: app.ipNames,
          smartItCrossRef: () => endpointSvc.crossReference(),
          vpnStore,
          log: app.log,
        });
  const nasSvc = createNasService({
    reader: nasReader,
    status: nasStatusRedis,
    settings: nasSettingsSvc,
    correlator: nasCorrelator,
    eventsTtlDays: config.nas.eventsTtlDays,
    fileOpsTtlDays: config.nas.fileOpsTtlDays,
    log: app.log,
    now: deps.nas?.now,
    findingsTimeoutMs: deps.nas?.findingsTimeoutMs,
    exportSyncMs: deps.nas?.exportSyncMs,
    exportSyncMaxRows: deps.nas?.exportSyncMaxRows,
  });

  // AI 分析、問答、語意搜尋、外部 IP 自動學習(IMPL-PLAN A1;deps.ai 只給測試注入假 AI 主機)
  // AC4:AI 解讀用時段明細(同一人同條件重用 pa-slice 工作)與儀表板快取;AC5:熱力圖(同 GET /pa/heatmap 快取)與威脅彙總
  // AC6:安全事件頁四類總覽(同 GET /pa-events/overview 快取)
  const explain = {
    slice: heatSvc.slice,
    insight: insightSvc,
    heatmap: heatSvc.heatmap,
    threat: heatSvc.threatProfile,
    events: (q: { from: string; to: string }) => eventsForAi(ch, q.from, q.to),
    // PR-5:安全規則排序檢查結果(只送檢查項目與相關規則,不附 IP 對照表名稱)
    paPolicy: (q: { unusedDays?: number }) => paPolicy.forAi(q.unusedDays ?? 90),
    // TS-3:PA 威脅特徵碼 AI 摘要(只送統計與前 50 筆新增高危特徵,不含 IP、姓名與原始 log)
    paSignature: (q: { days?: 7 | 30 | 90 }) => paSignature.forAi(q.days ?? 30),
    // AV-3:AD AI 解析(儀表板快取、單一帳號彙整、時段明細工作);沒有 AD 圖表的 ClickHouse 時不提供(AI 回 503,AD 每日摘要不啟用)
    ...(adCharts
      ? {
          adInsight: adInsightSvc.insight,
          adAccount: adInsightSvc.account,
          adSlice: adHeatSvc.slice,
        }
      : {}),
    // VP-6:VPN 登入失敗 AI 撞密碼研判(只送統計,不送帳號原文與原始 log;沒有 ClickHouse gpReader 時不提供,AI 回 503)
    ...(gpReader ? { vpn: (q: { from: string; to: string; region?: string }) => vpnQuerySvc.failuresForAi(q) } : {}),
    // NS-10:群暉 NAS 整體活動與單筆發現 AI 分析(單一出口白名單,絕不送完整路徑 / 檔名 / message 原文)
    ...(nasReader
      ? {
          nasInsight: (q: { hours?: number; from?: string; to?: string }) => nasSvc.forAiInsight(q),
          nasFinding: (q: { key: string; hours?: number; from?: string; to?: string }) => nasSvc.forAiFinding(q),
        }
      : {}),
  };
  // 每日同步這一輪結束(完成 / 停止重試 / 未啟用),或沒有要同步的類型(沒有啟用 PA 三類也沒有 AD)
  const syncReady = () => {
    const s = daily.status();
    return s.categories.length === 0 || ['done', 'gave-up', 'disabled'].includes(s.state);
  };
  // AC-06(2026-12-02):AD 每日摘要只要每日同步的 AD 類別「前一天」已匯入(或沒有 AD 類別、AD 判定中斷)就可以產生,
  //   不等 PA 解密 / GlobalProtect / User-ID:PA 前一天的檔晚到時每日同步會一直重試到約 23:00,AD 摘要原本也跟著延到那時
  const adSyncReady = () => syncReady() || adDayReady(daily.status());
  const aiReg = await registerAi(app, {
    config,
    traffic,
    events,
    ad,
    adSource,
    kb,
    ftp,
    paStore: app.store.pa,
    chReader,
    chBuilder,
    now: deps.chNow,
    explain,
    daily: { autoRecon: Boolean(recon) && config.reconAt >= 0, syncReady, adSyncReady },
    hourly: { sources: warroom, store: app.store.warroom, now: deps.warroomNow },
    ...deps.ai,
  });
  aiDaily = aiReg.daily;
  adAiDaily = aiReg.adDaily;
  app.decorate('aiDaily', aiReg.daily);
  app.decorate('adAiDaily', aiReg.adDaily);
  await app.register(ftpRoutes, {
    ftp,
    traffic,
    events,
    daily: daily.status,
    logDir: config.ftp?.logDir ?? '',
    root: config.ftp?.root ?? '',
    pattern: config.ftp?.pattern.source ?? '',
  });
  // IR-1:事件處理紀錄 API(SQL Server schema netops;無 DB 設定時回 424 NETOPS_DB_UNAVAILABLE)
  const incidentStore = deps.incidentStore !== undefined ? deps.incidentStore : dbClient ? createIncidentDbStore(dbClient) : null;
  const incidentSvc = createIncidentService({
    store: incidentStore,
    retentionDays: {
      paTraffic: config.paTtlDays.traffic,
      paThreat: config.paTtlDays.threat,
      ad: config.ad.ttlDays,
    },
  });
  await app.register(incidentRoutes, { svc: incidentSvc });
  await app.register(nasRoutes, { svc: nasSvc });
  // KB-1b:Windows 更新 KB 目錄(SmartIT 唯讀 + MSRC CVRF v3.0 + Release Health + SQL Server netops.kb_*)
  const kbCatalogStore = deps.kbCatalog?.store !== undefined ? deps.kbCatalog.store : dbClient ? createKbCatalogDbStore(dbClient) : null;
  let syncKbCatalogAfterMsrc: (() => Promise<void>) | null = null;
  const msrcProvider: MsrcCatalogProvider | null =
    deps.kbCatalog?.msrcFactory !== undefined
      ? deps.kbCatalog.msrcFactory(async () => {
          await syncKbCatalogAfterMsrc?.();
        })
      : deps.kbCatalog?.msrc !== undefined
        ? deps.kbCatalog.msrc
        : config.endpoints.kbCatalog.enabled
          ? createMsrcCatalogProvider({
              config: config.endpoints.kbCatalog,
              store: app.store.endpoints,
              now: deps.kbCatalog?.now ?? deps.endpoints?.now,
              onLog: (level, msg, meta) => app.log[level](meta ?? {}, msg),
              onSynced: async () => {
                await syncKbCatalogAfterMsrc?.();
              },
            })
          : null;
  const kbCatalogSvc = createKbCatalogService({
    kbStore: kbCatalogStore,
    msrc: msrcProvider,
    endpoints: endpointSvc,
    knownIssues: knownIssuesProvider,
    incidents: incidentStore ? incidentSvc : null,
    cooldownSec: deps.kbCatalog?.cooldownSec ?? config.endpoints.kbCatalog.cooldownSec,
    now: deps.kbCatalog?.now ?? deps.endpoints?.now,
    log: app.log,
  });
  syncKbCatalogAfterMsrc = async () => {
    await kbCatalogSvc.syncCatalog();
  };
  await app.register(kbCatalogRoutes, { svc: kbCatalogSvc });
  // 僅於非測試注入且已啟用 DB 或 SmartIT 時自動啟動每日 MSRC 排程,避免 dev / print-openapi 發外部請求
  const shouldStartKbCatalog =
    deps.kbCatalog?.schedule === true ||
    (deps.kbCatalog?.schedule !== false &&
      deps.kbCatalog?.msrc === undefined &&
      Boolean(msrcProvider) &&
      Boolean(config.db || config.smartit));
  if (shouldStartKbCatalog) {
    app.addHook('onReady', async () => kbCatalogSvc.start());
    app.addHook('onClose', async () => kbCatalogSvc.stop());
  }
  // RP-1 / RP-2 / VP-5:每日統計與管理報告 API(SQL Server netops.daily_* / netops.report*)
  const dailyMetricStore =
    deps.dailyMetricStore !== undefined ? deps.dailyMetricStore : dbClient ? createDailyMetricDbStore(dbClient) : null;
  const reportStore = deps.reportStore !== undefined ? deps.reportStore : dbClient ? createReportDbStore(dbClient) : null;
  const reportSources: ReportSource[] =
    deps.reportSources ??
    [
      ...(heatReader ? [createPaReportSource(heatReader, config.paTtlDays.threat)] : []),
      ...(adCharts ? [createAdReportSource(adCharts, config.ad.ttlDays)] : []),
      // V5-M2:VPN 來源保留期須對齊 ClickHouse gpTtlDays,避免回補超過 TTL 的日子寫入 0 失敗
      ...(vpnStore && gpReader ? [createVpnReportSource(vpnStore, gpReader, config.vpn.gpTtlDays)] : []),
      // NS-10 §3.2:群暉 NAS 每日統計(只存計數;對齊 nas_events 保留期)
      ...(nasReader ? [createNasReportSource(nasReader, nasSettingsSvc, config.nas.eventsTtlDays)] : []),
    ];
  const rollupSvc = createDailyRollupService({
    store: dailyMetricStore,
    sources: reportSources,
    jobs: app.jobs,
    log: app.log,
    maxBackfillDays: Math.max(config.paTtlDays.threat, config.ad.ttlDays, config.nas.eventsTtlDays, Math.min(366, config.vpn.gpTtlDays)),
    scheduleEnabled: deps.reportSchedule ?? Boolean(dailyMetricStore && reportSources.length),
  });
  const reportLlm = config.ai.llm.url ? createLlm(config.ai.llm, deps.ai?.fetch ?? fetch) : null;
  const reportSvc = createReportService({
    reportStore,
    dailyStore: dailyMetricStore,
    incidentStore,
    vpnStore,
    llm: reportLlm,
    jobs: app.jobs,
    log: app.log,
    scheduleEnabled: deps.reportSchedule ?? Boolean(reportStore && dailyMetricStore && incidentStore),
  });
  await app.register(reportRoutes, { rollup: rollupSvc, report: reportSvc });
  // VP-2 / VP-5:VPN 連線紀錄日結(03:00 起算前一天,在 RP 03:30 之前;32 小時後定案 final 時自動重算該日 VPN 每日統計並更新未發布草稿)
  const vpnSvc =
    vpnStore && gpReader
      ? createVpnSessionService({
          store: vpnStore,
          reader: gpReader,
          ttlDays: config.vpn.gpTtlDays,
          keepDays: config.vpn.keepDays,
          onDayFinalized: dailyMetricStore
            ? async (day) => {
                await rollupSvc.runDay(day, { sources: ['vpn'], force: true });
                // V5-M3 / VP-6:重算後自動重新產生含該日的未發布草稿(週 / 月 / 季 / 年),單份失敗不中斷其餘草稿,已發布報告不動
                if (reportStore && incidentStore) {
                  const res = await reportSvc.regenerateDraftsContainingDay(day);
                  if (res.updated.length) {
                    app.log.info({ day, updated: res.updated }, 'VPN 定案後已重算管理報告草稿');
                  }
                  if (res.failed.length) {
                    app.log.warn({ day, updated: res.updated, failed: res.failed }, 'VPN 定案後部分管理報告草稿重算失敗');
                  }
                }
              }
            : undefined,
          // V5-M4:重啟後檢查已 final 但 VPN 每日統計尚未於定案後重算的日子,交由每小時排程補算
          findUnfinalizedRollupDays: dailyMetricStore
            ? async (fromDay, toDay, finalDays) => {
                const statusRows = await dailyMetricStore.readStatus(fromDay, toDay);
                const vpnOkAt = new Map<string, number>();
                for (const r of statusRows) {
                  if (r.source === 'vpn' && r.status === 'ok') {
                    vpnOkAt.set(r.day, Date.parse(r.computedAt));
                  }
                }
                return finalDays
                  .filter((d) => {
                    const okAt = vpnOkAt.get(d.day);
                    return okAt === undefined || okAt < Date.parse(d.computedAt);
                  })
                  .map((d) => d.day);
              }
            : undefined,
          log: app.log,
          now: deps.vpn?.now,
          scheduleEnabled: deps.vpn?.schedule ?? deps.reportSchedule ?? true,
        })
      : null;
  await app.register(vpnRoutes, { svc: vpnQuerySvc });
  app.addHook('onReady', async () => {
    rollupSvc.start();
    reportSvc.start();
    vpnSvc?.start();
  });
  app.addHook('onClose', async () => {
    rollupSvc.stop();
    reportSvc.stop();
    vpnSvc?.stop();
  });
  return app;
}
