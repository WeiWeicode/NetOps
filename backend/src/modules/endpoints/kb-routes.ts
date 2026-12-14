/**
 * Windows 更新 KB 目錄與標記 API(KB-1b;docs/WINUPDATE-KB-PLAN.md §9、docs/API.md §17.2):
 *   - 讀取(目錄、明細、CSV 匯出、電腦清單、歷程):netops.kb-catalog.read(由 netops.winupdate-page.read includes)
 *   - 寫入(改狀態、手動更新 MSRC 目錄):netops.kb-catalog.write(由按鈕 netops.winupdate-kb.mark includes,只給 netops-admin)
 *   - 本次不含派送相關 API(/kb-rollouts*、/ad-agent-jobs;需求方 2026-12-11 決定)
 *   - 含端點人員個資或寫入稽核之路由皆設 x-audit-level: meta,日誌不印電腦使用者姓名
 */
import type { FastifyPluginAsync } from 'fastify';
import { AppError } from '../../errors.js';
import { KB_CATEGORIES, KB_SEVERITIES, KB_SOURCES, KB_STATUSES, type KbActor } from '../../infra/db/kb-catalog.js';
import { looseObject } from '../../shared/schemas.js';
import type { KbCatalogListQuery } from './kb-catalog.js';
import type { KbCatalogService, KbEndpointsQuery, UpdateKbStatusBody } from './kb-catalog-service.js';

const TAG = ['Windows 更新 KB 目錄'];
const KB_PARAM = {
  type: 'object',
  required: ['kb'],
  properties: {
    kb: { type: 'string', pattern: '^[Kk][Bb]\\d{6,8}$', maxLength: 16 },
  },
} as const;

const LIST_QUERY_PROPS = {
  status: { type: 'string', enum: ['', ...KB_STATUSES] },
  category: { type: 'string', enum: ['', ...KB_CATEGORIES] },
  severity: { type: 'string', enum: ['', ...KB_SEVERITIES] },
  hasKnownIssue: { type: 'string', enum: ['', 'yes', 'no'] },
  source: { type: 'string', enum: ['', ...KB_SOURCES] },
  q: { type: 'string', maxLength: 100 },
  sort: { type: 'string', enum: ['publishedAt', 'severity', 'installed', 'needed', 'kb'], default: 'publishedAt' },
} as const;

const kbCatalogRoutes: FastifyPluginAsync<{ svc: KbCatalogService }> = async (app, { svc }) => {
  const actorOf = (identity: { emp?: string; name?: string } | null): KbActor => {
    const emp = (identity?.emp?.trim() ?? '').slice(0, 20);
    const name = (identity?.name?.trim() ?? '').slice(0, 50);
    if (!emp) throw new AppError(403, 'NETOPS_KB_CATALOG_AUTHOR_UNKNOWN', '無法識別操作者工號，禁止變更 KB 目錄狀態');
    return { emp, name: name || emp };
  };

  app.get<{ Querystring: KbCatalogListQuery }>(
    '/v1/kbs',
    {
      schema: {
        operationId: 'netops.kb-catalog.list',
        summary: '查詢 Windows 更新 KB 目錄清單與指標摘要',
        description:
          '彙整 MSRC（當月與前 3 個月）與 SmartIT 端點出現過的 KB，依 SmartIT 安裝紀錄推算已裝 / 推算需要未裝（僅對 MSRC 標示適用產品計算）/ 失敗台數，並對照微軟 Release Health 已知問題、公司狀態與 Windows 7 停止支援電腦清單（Q9）。分頁上限 100 筆；MSRC 連不到時沿用舊快取並標示資料日期，不回 5xx。',
        tags: TAG,
        'x-permission': 'netops.kb-catalog.read',
        'x-timeout-ms': 60000,
        'x-audit-level': 'meta',
        'x-gherkin': [
          '場景: 查詢 KB 目錄清單',
          '  假如 使用者擁有 netops.kb-catalog.read',
          '  當 呼叫 GET /api/netops/kbs?page=1&pageSize=50',
          '  那麼 回應 200',
          '  而且 回應含 summary、items、total、legacyUnsupported、sources',
        ].join('\n'),
        querystring: {
          type: 'object',
          additionalProperties: false,
          properties: {
            ...LIST_QUERY_PROPS,
            page: { type: 'integer', minimum: 1, default: 1 },
            pageSize: { type: 'integer', minimum: 1, maximum: 100, default: 50 },
          },
        },
        response: {
          200: looseObject('{ summary, items, total, page, pageSize, legacyUnsupported, sources }'),
        },
      },
    },
    async (req) => svc.list(req.query),
  );

  app.get<{ Querystring: Omit<KbCatalogListQuery, 'page' | 'pageSize'> }>(
    '/v1/kbs/export',
    {
      schema: {
        operationId: 'netops.kb-catalog.export',
        summary: '匯出 Windows 更新 KB 目錄（CSV）',
        description:
          '依與 GET /v1/kbs 相同的篩選與排序條件匯出 UTF-8 含 BOM 之 CSV（具試算表公式防護），上限 10,000 筆；超過上限回 422 NETOPS_EXPORT_TOO_LARGE。',
        tags: TAG,
        produces: ['text/csv'],
        'x-permission': 'netops.kb-catalog.read',
        'x-timeout-ms': 60000,
        'x-audit-level': 'meta',
        'x-gherkin': [
          '場景: 匯出 KB 目錄 CSV',
          '  假如 使用者擁有 netops.kb-catalog.read',
          '  當 呼叫 GET /api/netops/kbs/export?status=observing',
          '  那麼 回應 200 且 content-type 為 text/csv',
        ].join('\n'),
        querystring: {
          type: 'object',
          additionalProperties: false,
          properties: LIST_QUERY_PROPS,
        },
      },
    },
    async (req, reply) => {
      const { csv, filename } = await svc.exportCsv(req.query);
      return reply
        .header('content-disposition', `attachment; filename*=UTF-8''${encodeURIComponent(filename)}`)
        .header('x-content-type-options', 'nosniff')
        .header('cache-control', 'no-store')
        .header('content-type', 'text/csv; charset=utf-8')
        .send(csv);
    },
  );

  app.get<{ Params: { kb: string } }>(
    '/v1/kbs/:kb',
    {
      schema: {
        operationId: 'netops.kb-catalog.get',
        summary: '查詢單一 KB 明細',
        description:
          '回傳指定 KB 的微軟資訊（標題、分類、發布日、適用產品、取代關係、CVE 與最高嚴重度、官方說明連結）、依 OS 版本的 SmartIT 推算分布、微軟 Release Health 已知問題、公司狀態與樂觀鎖 version、以及最近 50 筆狀態歷程。找不到回 404 NETOPS_KB_NOT_FOUND。',
        tags: TAG,
        'x-permission': 'netops.kb-catalog.read',
        'x-timeout-ms': 60000,
        'x-audit-level': 'meta',
        'x-gherkin': [
          '場景: 查詢單一 KB 明細',
          '  假如 使用者擁有 netops.kb-catalog.read 且 KB5135566 存在',
          '  當 呼叫 GET /api/netops/kbs/KB5135566',
          '  那麼 回應 200 且含 osBreakdown、knownIssues、companyStatus、history',
          '',
          '場景: 查詢不存在的 KB',
          '  當 呼叫 GET /api/netops/kbs/KB9999999',
          '  那麼 回應 404 NETOPS_KB_NOT_FOUND',
        ].join('\n'),
        params: KB_PARAM,
        response: {
          200: looseObject('{ kb, title, category, products, cves, companyStatus, osBreakdown, knownIssues, history, sources }'),
        },
      },
    },
    async (req) => svc.detail(req.params.kb),
  );

  app.get<{ Params: { kb: string }; Querystring: KbEndpointsQuery }>(
    '/v1/kbs/:kb/endpoints',
    {
      schema: {
        operationId: 'netops.kb-catalog.endpoints',
        summary: '查詢單一 KB 的電腦安裝分布清單',
        description:
          '依 SmartIT 安裝紀錄列出對該 KB 屬已裝（installed）、推算需要未裝（needed，僅針對 MSRC 標示適用產品計算）或近期失敗（failed）之電腦清單，支援依狀態、OS 產品 / 版本、關鍵字篩選與分頁（上限 100）。含使用者個資，稽核設為 meta。',
        tags: TAG,
        'x-permission': 'netops.kb-catalog.read',
        'x-timeout-ms': 60000,
        'x-audit-level': 'meta',
        'x-gherkin': [
          '場景: 查詢 KB 對應的電腦清單',
          '  假如 使用者擁有 netops.kb-catalog.read 且 KB5135566 存在',
          '  當 呼叫 GET /api/netops/kbs/KB5135566/endpoints?state=needed&page=1&pageSize=50',
          '  那麼 回應 200 且 items 每筆 state 皆為 needed',
        ].join('\n'),
        params: KB_PARAM,
        querystring: {
          type: 'object',
          additionalProperties: false,
          properties: {
            state: { type: 'string', enum: ['', 'installed', 'needed', 'failed'] },
            product: { type: 'string', maxLength: 100 },
            version: { type: 'string', maxLength: 50 },
            q: { type: 'string', maxLength: 100 },
            page: { type: 'integer', minimum: 1, default: 1 },
            pageSize: { type: 'integer', minimum: 1, maximum: 100, default: 50 },
          },
        },
        response: {
          200: looseObject('{ kb, estimationNote, smartitAvailable, smartitNotice, items, total, page, pageSize }'),
        },
      },
    },
    async (req) => svc.endpoints(req.params.kb, req.query),
  );

  app.get<{ Params: { kb: string }; Querystring: { limit?: number } }>(
    '/v1/kbs/:kb/history',
    {
      schema: {
        operationId: 'netops.kb-catalog.history',
        summary: '查詢單一 KB 的公司狀態異動歷程',
        description: '回傳指定 KB 的不可變狀態異動歷程（新到舊，預設 200 筆、上限 500 筆，含系統自動與人員操作紀錄）。找不到 KB 回 404 NETOPS_KB_NOT_FOUND。',
        tags: TAG,
        'x-permission': 'netops.kb-catalog.read',
        'x-audit-level': 'meta',
        'x-gherkin': [
          '場景: 查詢 KB 狀態異動歷程',
          '  假如 使用者擁有 netops.kb-catalog.read',
          '  當 呼叫 GET /api/netops/kbs/KB5135566/history',
          '  那麼 回應 200 且含 items',
        ].join('\n'),
        params: KB_PARAM,
        querystring: {
          type: 'object',
          additionalProperties: false,
          properties: {
            limit: { type: 'integer', minimum: 1, maximum: 500, default: 200 },
          },
        },
        response: {
          200: looseObject('{ kb, items }'),
        },
      },
    },
    async (req) => svc.history(req.params.kb, req.query.limit),
  );

  app.put<{ Params: { kb: string }; Body: UpdateKbStatusBody }>(
    '/v1/kbs/:kb/status',
    {
      schema: {
        operationId: 'netops.kb-catalog.status-put',
        summary: '更新 KB 公司狀態並記錄歷程',
        description:
          '設定指定 KB 的公司狀態（new / observing / approved / paused / recalled / not-applicable / superseded）。帶 version 進行樂觀鎖比對（不符回 409 NETOPS_KB_STATUS_VERSION_CONFLICT）；設為 paused 時 reason 必填，until 可選。切換為 observing 時可勾選 createIncident 自動建立 winupdate 事件單；既有或關聯事件單將於狀態變更時自動寫入時間軸。目前僅作記錄，派送功能上線後才會作用。',
        tags: TAG,
        'x-permission': 'netops.kb-catalog.write',
        'x-timeout-ms': 60000,
        'x-audit-level': 'meta',
        'x-gherkin': [
          '場景: 暫緩 KB 並寫入歷程',
          '  假如 使用者擁有 netops.kb-catalog.write',
          '  當 呼叫 PUT /api/netops/kbs/KB5135566/status，status = paused、reason = 等待確認已知問題、帶最新 version',
          '  那麼 回應 200 且 companyStatus.status 為 paused',
          '',
          '場景: 暫緩未填原因',
          '  當 呼叫 PUT /api/netops/kbs/KB5135566/status，status = paused 但未填 reason',
          '  那麼 回應 400 VALIDATION_FAILED',
        ].join('\n'),
        params: KB_PARAM,
        body: {
          type: 'object',
          required: ['status'],
          additionalProperties: false,
          properties: {
            status: { type: 'string', enum: [...KB_STATUSES] },
            version: { anyOf: [{ type: 'string', maxLength: 32 }, { type: 'null' }] },
            reason: { anyOf: [{ type: 'string', maxLength: 500 }, { type: 'null' }] },
            until: { anyOf: [{ type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$' }, { type: 'null' }] },
            incidentId: { anyOf: [{ type: 'string', maxLength: 30 }, { type: 'null' }] },
            createIncident: { type: 'boolean' },
          },
        },
        response: {
          200: looseObject('{ kb, companyStatus, createdIncidentId }'),
        },
      },
    },
    async (req) => svc.updateStatus(req.params.kb, req.body, actorOf(req.identity)),
  );

  app.post(
    '/v1/kb-catalog-refreshes',
    {
      schema: {
        operationId: 'netops.kb-catalog-refresh.create',
        summary: '手動觸發背景重抓微軟 MSRC 更新目錄',
        description:
          '非同步觸發背景重抓微軟 MSRC CVRF v3.0 當月與前 3 個月安全更新（完成後自動透過 onSynced 同步 DB 與 Q11 新 LCU 觀察中），立即回 202 { accepted, startedAt, retryAfter }；抓取結果請改看 GET /v1/kbs 的 sources.msrc。冷卻 10 分鐘自觸發前起算（429 NETOPS_KB_CATALOG_COOLDOWN，附 details.retryAfter）；MSRC 停用時回 424 NETOPS_KB_CATALOG_UNAVAILABLE。',
        tags: TAG,
        'x-permission': 'netops.kb-catalog.write',
        'x-audit-level': 'meta',
        'x-gherkin': [
          '場景: 手動觸發更新 MSRC 目錄',
          '  假如 使用者擁有 netops.kb-catalog.write 且未在冷卻中',
          '  當 呼叫 POST /api/netops/kb-catalog-refreshes',
          '  那麼 回應 202 且含 accepted、startedAt、retryAfter',
          '',
          '場景: 10 分鐘冷卻內重複觸發',
          '  假如 10 分鐘內已手動觸發更新',
          '  當 呼叫 POST /api/netops/kb-catalog-refreshes',
          '  那麼 回應 429 NETOPS_KB_CATALOG_COOLDOWN',
        ].join('\n'),
        response: {
          202: looseObject('{ accepted, startedAt, retryAfter }'),
        },
      },
    },
    async (req, reply) => {
      const result = await svc.refresh(actorOf(req.identity));
      return reply.code(202).send(result);
    },
  );
};

export default kbCatalogRoutes;
