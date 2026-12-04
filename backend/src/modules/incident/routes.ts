/**
 * 事件處理紀錄 API(IR-1;docs/INCIDENT-REPORT-PLAN.md §3.8、docs/API.md §15)。
 * 對外 /api/netops/incidents/*,後端 /v1/incidents/*。
 * 只做驗證、權限宣告與格式轉換;商業邏輯在 service.ts,SQL 在 infra/db/incidents.ts。
 * 所有寫入皆從 req.identity 取 emp + name,不信任前端傳入的身分;不提供刪除 API(稽核)。
 */
import type { FastifyPluginAsync } from 'fastify';
import { AppError } from '../../errors.js';
import type { IncidentActor } from '../../infra/db/incidents.js';
import { looseObject } from '../../shared/schemas.js';
import type { AddEntryRequest, CreateEvidenceRequest, CreateIncidentRequest, IncidentService, UpdateIncidentRequest } from './service.js';

/** 單一證據上限 256 KB;建單可帶多筆證據,Fastify bodyLimit 放寬以由應用層明確回 413 NETOPS_INCIDENT_TOO_LARGE */
const CREATE_BODY_LIMIT = 2 * 1024 * 1024;
const EVIDENCE_BODY_LIMIT = 512 * 1024;

const RES_LIST = looseObject('{ items, total, page, pageSize }');
const RES_OPEN_BY_KEY = looseObject('{ items }');
const RES_TIMELINE = looseObject('{ items, truncated }');
const RES_CALENDAR = looseObject('{ month, days }');
const RES_STATS = looseObject('{ opened, resolved, open, investigating, falsePositive, avgResolveMinutes, byCategory, bySeverity, bySource }');
const RES_DETAIL = looseObject('{ id, title, severity, category, status, sources, keys, occurredFrom, occurredTo, assignee, openedAt, openedBy, resolvedAt, resolution, rootCause, updatedAt, updatedByEmp, version, evidence, entries }');
const RES_ENTRY = looseObject('{ entry, incident }');
const RES_EVIDENCE = looseObject('{ evidence, incident }');

const incidentRoutes: FastifyPluginAsync<{ svc: IncidentService }> = async (app, { svc }) => {
  const actorOf = (identity: { emp?: string; name?: string } | null): IncidentActor => {
    const emp = identity?.emp?.trim() ?? '';
    const name = identity?.name?.trim() ?? '';
    if (!emp) throw new AppError(403, 'NETOPS_INCIDENT_AUTHOR_UNKNOWN', '無法識別操作者工號,禁止寫入事件單');
    return { emp, name: name || emp };
  };

  app.get<{
    Querystring: {
      status?: string;
      severity?: string;
      category?: string;
      source?: string;
      assignee?: string;
      q?: string;
      from?: string;
      to?: string;
      page?: number;
      pageSize?: number;
    };
  }>(
    '/v1/incidents',
    {
      schema: {
        operationId: 'netops.incident.list',
        summary: '查詢事件單清單',
        description:
          '查詢事件單清單並分頁(pageSize 上限 100);可依 status、severity、category、source、assignee、關鍵字 q(標題 / 單號 / 對象 key)與期間(from / to)篩選。資料庫無法連線時回 424 NETOPS_DB_UNAVAILABLE。',
        tags: ['事件處理紀錄'],
        'x-permission': 'netops.incident.read',
        'x-gherkin': [
          '場景: 查詢事件單清單',
          '  假如 使用者擁有 netops.incident.read',
          '  當 呼叫 GET /api/netops/incidents?status=open&page=1&pageSize=20',
          '  那麼 回應 200',
          '  而且 回應含 items、total、page、pageSize',
        ].join('\n'),
        querystring: {
          type: 'object',
          properties: {
            status: { type: 'string' },
            severity: { type: 'string' },
            category: { type: 'string' },
            source: { type: 'string' },
            assignee: { type: 'string' },
            q: { type: 'string' },
            from: { type: 'string' },
            to: { type: 'string' },
            page: { type: 'integer', minimum: 1 },
            pageSize: { type: 'integer', minimum: 1, maximum: 100 },
          },
        },
        response: { 200: RES_LIST },
      },
    },
    async (req) => svc.list(req.query),
  );

  app.get<{ Querystring: { type: string; value: string } }>(
    '/v1/incidents/open-by-key',
    {
      schema: {
        operationId: 'netops.incident.open-by-key',
        summary: '查詢同來源未結案事件單',
        description:
          '依關鍵對象 type(ip / account / threat / host)與 value 查詢目前 open 或 investigating 的事件單,供各頁「標記」對話框提示加入既有單或另開新單。',
        tags: ['事件處理紀錄'],
        'x-permission': 'netops.incident.read',
        'x-gherkin': [
          '場景: 查找同 IP 未結案事件單',
          '  假如 已有針對 IP 203.0.113.5 的未結案事件單',
          '  當 呼叫 GET /api/netops/incidents/open-by-key?type=ip&value=203.0.113.5',
          '  那麼 回應 200 且 items 包含該事件單',
        ].join('\n'),
        querystring: {
          type: 'object',
          required: ['type', 'value'],
          properties: {
            type: { type: 'string' },
            value: { type: 'string' },
          },
        },
        response: { 200: RES_OPEN_BY_KEY },
      },
    },
    async (req) => svc.openByKey(req.query.type, req.query.value),
  );

  app.get<{
    Querystring: {
      from: string;
      to: string;
      status?: string;
      severity?: string;
      category?: string;
      source?: string;
      assignee?: string;
      q?: string;
    };
  }>(
    '/v1/incidents/timeline',
    {
      schema: {
        operationId: 'netops.incident.timeline',
        summary: '查詢事件時間線(甘特圖)',
        description:
          '查詢期間內(最長 1 年)有交集的事件單發生期間、處理期間與時間軸節點(每筆紀錄只回時間、操作者、類型與前 50 字)。最多回 500 張,超過回 truncated: true。',
        tags: ['事件處理紀錄'],
        'x-permission': 'netops.incident.read',
        'x-gherkin': [
          '場景: 查詢事件時間線',
          '  假如 使用者擁有 netops.incident.read',
          '  當 呼叫 GET /api/netops/incidents/timeline?from=2026-12-01T00:00:00Z&to=2026-12-31T23:59:59Z',
          '  那麼 回應 200 且含 items 與 truncated',
        ].join('\n'),
        querystring: {
          type: 'object',
          required: ['from', 'to'],
          properties: {
            from: { type: 'string' },
            to: { type: 'string' },
            status: { type: 'string' },
            severity: { type: 'string' },
            category: { type: 'string' },
            source: { type: 'string' },
            assignee: { type: 'string' },
            q: { type: 'string' },
          },
        },
        response: { 200: RES_TIMELINE },
      },
    },
    async (req) => svc.timeline(req.query),
  );

  app.get<{ Querystring: { month: string } }>(
    '/v1/incidents/calendar',
    {
      schema: {
        operationId: 'netops.incident.calendar',
        summary: '查詢事件日曆月資料',
        description:
          '依月份(month=YYYY-MM,台灣時間)回傳每天新增 / 結案 / 進行中事件單數、最高嚴重度,以及當天 PA 威脅量(讀自 netops.daily_metric;無資料時為 null,不當成 0)。',
        tags: ['事件處理紀錄'],
        'x-permission': 'netops.incident.read',
        'x-gherkin': [
          '場景: 查詢事件日曆',
          '  假如 使用者擁有 netops.incident.read',
          '  當 呼叫 GET /api/netops/incidents/calendar?month=2026-12',
          '  那麼 回應 200 且 days 包含該月每一天,無每日統計的日子 threatCount 為 null',
        ].join('\n'),
        querystring: {
          type: 'object',
          required: ['month'],
          properties: { month: { type: 'string' } },
        },
        response: { 200: RES_CALENDAR },
      },
    },
    async (req) => svc.calendar(req.query.month),
  );

  app.get<{ Querystring: { from: string; to: string } }>(
    '/v1/incidents/stats',
    {
      schema: {
        operationId: 'netops.incident.stats',
        summary: '查詢事件統計摘要',
        description:
          '統計指定期間內新增、結案、未結案、平均處理時間(分鐘),並依類別 / 嚴重度 / 來源彙整(事件頁指標卡與管理報告 R7 共用)。',
        tags: ['事件處理紀錄'],
        'x-permission': 'netops.incident.read',
        'x-gherkin': [
          '場景: 查詢事件統計',
          '  假如 使用者擁有 netops.incident.read',
          '  當 呼叫 GET /api/netops/incidents/stats?from=2026-12-01T00:00:00Z&to=2026-12-07T23:59:59Z',
          '  那麼 回應 200 且含 opened、resolved、open、investigating、avgResolveMinutes、byCategory、bySeverity、bySource',
        ].join('\n'),
        querystring: {
          type: 'object',
          required: ['from', 'to'],
          properties: { from: { type: 'string' }, to: { type: 'string' } },
        },
        response: { 200: RES_STATS },
      },
    },
    async (req) => svc.stats(req.query.from, req.query.to),
  );

  app.get<{ Params: { id: string } }>(
    '/v1/incidents/:id',
    {
      schema: {
        operationId: 'netops.incident.get',
        summary: '查詢單張事件單詳情',
        description: '依事件單編號(例 INC-2026-0001)回傳事件主資料、關鍵對象 keys、證據快照清單與不可變處理時間軸 entries;查無回 404 NETOPS_INCIDENT_NOT_FOUND。',
        tags: ['事件處理紀錄'],
        'x-permission': 'netops.incident.read',
        'x-gherkin': [
          '場景: 查詢單張事件單',
          '  假如 存在事件單 INC-2026-0001',
          '  當 呼叫 GET /api/netops/incidents/INC-2026-0001',
          '  那麼 回應 200 且含 evidence 與 entries',
        ].join('\n'),
        params: { type: 'object', required: ['id'], properties: { id: { type: 'string' } } },
        response: { 200: RES_DETAIL },
      },
    },
    async (req) => svc.get(req.params.id),
  );

  app.post<{ Body: CreateIncidentRequest }>(
    '/v1/incidents',
    {
      bodyLimit: CREATE_BODY_LIMIT,
      schema: {
        operationId: 'netops.incident.create',
        summary: '建立事件單',
        description:
          '建立新事件單(自動並行安全取號 INC-YYYY-NNNN),可同時附帶初始證據(依來源白名單清理,AD 不存 message 全文,單筆上限 256 KB 超過回 413 NETOPS_INCIDENT_TOO_LARGE)與第一筆說明。操作者取自 X-Internal-Token。',
        tags: ['事件處理紀錄'],
        'x-permission': 'netops.incident.write',
        'x-audit-level': 'meta',
        'x-gherkin': [
          '場景: 建立事件單並附帶 AD 證據',
          '  假如 使用者擁有 netops.incident.write',
          '  當 呼叫 POST /api/netops/incidents 附帶 AD 證據(含 message 欄位)',
          '  那麼 回應 201 且產生 INC-YYYY-NNNN 編號',
          '  而且 儲存的證據快照不含 message 全文',
        ].join('\n'),
        body: {
          type: 'object',
          required: ['title', 'severity', 'category'],
          properties: {
            title: { type: 'string' },
            severity: { type: 'string' },
            category: { type: 'string' },
            occurredFrom: { type: ['string', 'null'] },
            occurredTo: { type: ['string', 'null'] },
            assignee: { type: ['object', 'null'] },
            keys: { type: 'array' },
            evidence: { type: 'array' },
            note: { type: ['string', 'null'] },
          },
        },
        response: { 201: RES_DETAIL },
      },
    },
    async (req, reply) => {
      const created = await svc.create(actorOf(req.identity), req.body);
      return reply.code(201).send(created);
    },
  );

  app.patch<{ Params: { id: string }; Body: UpdateIncidentRequest }>(
    '/v1/incidents/:id',
    {
      schema: {
        operationId: 'netops.incident.update',
        summary: '更新事件單欄位與狀態',
        description:
          '更新事件單標題、嚴重度、類別、發生期間、負責人或狀態(open → investigating → resolved / false-positive,結案可重開)。須帶 version(ROWVERSION hex),版本衝突回 409 NETOPS_INCIDENT_VERSION_CONFLICT;不合法狀態轉換回 409 NETOPS_INCIDENT_INVALID_TRANSITION。',
        tags: ['事件處理紀錄'],
        'x-permission': 'netops.incident.write',
        'x-audit-level': 'meta',
        'x-gherkin': [
          '場景: 更新狀態與版本衝突',
          '  假如 存在事件單 INC-2026-0001 且版本已更新',
          '  當 呼叫 PATCH /api/netops/incidents/INC-2026-0001 帶舊 version',
          '  那麼 回應 409 NETOPS_INCIDENT_VERSION_CONFLICT',
        ].join('\n'),
        params: { type: 'object', required: ['id'], properties: { id: { type: 'string' } } },
        body: {
          type: 'object',
          required: ['version'],
          properties: {
            version: { type: 'string' },
            title: { type: 'string' },
            severity: { type: 'string' },
            category: { type: 'string' },
            status: { type: 'string' },
            occurredFrom: { type: ['string', 'null'] },
            occurredTo: { type: ['string', 'null'] },
            assignee: { type: ['object', 'null'] },
            resolution: { type: ['string', 'null'] },
            rootCause: { type: ['string', 'null'] },
            reopenReason: { type: ['string', 'null'] },
          },
        },
        response: { 200: RES_DETAIL },
      },
    },
    async (req) => svc.update(actorOf(req.identity), req.params.id, req.body),
  );

  app.post<{ Params: { id: string }; Body: AddEntryRequest }>(
    '/v1/incidents/:id/entries',
    {
      schema: {
        operationId: 'netops.incident.add-entry',
        summary: '新增處理紀錄',
        description:
          '在事件單時間軸新增一筆不可變處理紀錄(type: note 說明 / action 處置動作,text 純文字最長 2000 字)。open 狀態新增第一筆 action 紀錄時自動轉為 investigating。',
        tags: ['事件處理紀錄'],
        'x-permission': 'netops.incident.write',
        'x-audit-level': 'meta',
        'x-gherkin': [
          '場景: 新增處置紀錄自動轉處理中',
          '  假如 事件單 INC-2026-0001 目前狀態為 open',
          '  當 呼叫 POST /api/netops/incidents/INC-2026-0001/entries 帶 type=action',
          '  那麼 回應 201 且事件單狀態變為 investigating',
        ].join('\n'),
        params: { type: 'object', required: ['id'], properties: { id: { type: 'string' } } },
        body: {
          type: 'object',
          required: ['type', 'text'],
          properties: {
            type: { type: 'string' },
            text: { type: 'string' },
            meta: { type: ['object', 'null'] },
          },
        },
        response: { 201: RES_ENTRY },
      },
    },
    async (req, reply) => {
      const res = await svc.addEntry(actorOf(req.identity), req.params.id, req.body);
      return reply.code(201).send(res);
    },
  );

  app.post<{ Params: { id: string }; Body: CreateEvidenceRequest }>(
    '/v1/incidents/:id/evidence',
    {
      bodyLimit: EVIDENCE_BODY_LIMIT,
      schema: {
        operationId: 'netops.incident.add-evidence',
        summary: '附加證據快照',
        description:
          '附加一筆證據快照至既有事件單(依來源白名單清理,AD 不存 message 全文,log 最多 200 筆,單筆上限 256 KB 超過回 413 NETOPS_INCIDENT_TOO_LARGE),並自動更新事件單的 sources、keys 與發生期間及寫入時間軸。',
        tags: ['事件處理紀錄'],
        'x-permission': 'netops.incident.write',
        'x-audit-level': 'meta',
        'x-gherkin': [
          '場景: 附加證據超過 256 KB',
          '  假如 使用者擁有 netops.incident.write',
          '  當 呼叫 POST /api/netops/incidents/INC-2026-0001/evidence 帶超過 256 KB 的快照',
          '  那麼 回應 413 NETOPS_INCIDENT_TOO_LARGE',
        ].join('\n'),
        params: { type: 'object', required: ['id'], properties: { id: { type: 'string' } } },
        body: {
          type: 'object',
          required: ['source', 'kind', 'summary', 'data'],
          properties: {
            source: { type: 'string' },
            kind: { type: 'string' },
            summary: { type: 'string' },
            data: {},
            eventFrom: { type: ['string', 'null'] },
            eventTo: { type: ['string', 'null'] },
            link: { type: ['string', 'null'] },
          },
        },
        response: { 201: RES_EVIDENCE },
      },
    },
    async (req, reply) => {
      const res = await svc.addEvidence(actorOf(req.identity), req.params.id, req.body);
      return reply.code(201).send(res);
    },
  );
};

export default incidentRoutes;
