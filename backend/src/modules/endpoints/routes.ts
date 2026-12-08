/**
 * 端點電腦與 Windows 更新合規 API(SI-1 ~ SI-3;docs/SMARTIT-PLAN.md §7、docs/API.md §17)
 *   讀取(清單、摘要、明細、匯出、重新整理快取):netops.endpoint.read;標記 / 取消標記:netops.endpoint-mark.write(兩個都只給 netops-admin)
 *   內容含使用者帳號、姓名、部門(個資):稽核一律 x-audit-level meta;這裡不寫含內容的日誌
 *   資料來源 SmartIT(唯讀);未設定回 503 NETOPS_SMARTIT_DISABLED、連不上回 424 NETOPS_SMARTIT_UNAVAILABLE
 */
import type { FastifyPluginAsync } from 'fastify';
import { AppError } from '../../errors.js';
import { toCsv } from '../../shared/csv.js';
import { looseObject, NO_CONTENT } from '../../shared/schemas.js';
import { MARK_KINDS, type EndpointItem, type EndpointService, type ListQuery, type MarkKind } from './service.js';
import type { EndpointAdviceService } from './advice.js';
import { toTaipeiIso } from './winupdate.js';

const TAG = ['端點電腦'];
const ID = { type: 'object', required: ['id'], properties: { id: { type: 'string', minLength: 1, maxLength: 100, pattern: '^[0-9A-Za-z-]+$' } } } as const;
const LIST_QUERY = {
  type: 'object',
  additionalProperties: false,
  properties: {
    status: { type: 'string', enum: ['', 'eol', 'expiring', 'behind', 'ok', 'unknown'] },
    family: { type: 'string', enum: ['', 'win11', 'win10', 'win10-ltsc', 'server', 'legacy', 'unknown'] },
    product: { type: 'string', maxLength: 100 },
    version: { type: 'string', maxLength: 50 },
    zone: { type: 'string', enum: ['', 'it'] },
    av: { type: 'string', enum: ['', 'none', 'nonstandard', 'ok', 'no-standard'] },
    hw: { type: 'string', enum: ['', 'disk-low', 'memory-low', 'ssd-low'] },
    lifecycle: { type: 'string', enum: ['', 'long-uptime', 'replace-age'] },
    agentHealth: { type: 'string', enum: ['', 'outdated', 'no-policy'] },
    agentVersion: { type: 'string', maxLength: 80 },
    q: { type: 'string', maxLength: 100 },
    mark: { type: 'string', enum: ['', 'marked', 'unmarked', ...MARK_KINDS] },
    flag: { type: 'string', enum: ['', 'failed', 'agent-stale', 'inventory-stale', 'esu', 'attention', 'offline-with-traffic'] },
    failed: { type: 'string', maxLength: 300 },
    knownIssue: { type: 'string', maxLength: 80 },
    sort: { type: 'string', enum: ['name', 'status', 'lastUpdate', 'supportEnd', 'agent'], default: 'status' },
    page: { type: 'integer', minimum: 1, default: 1 },
    pageSize: { type: 'integer', minimum: 1, maximum: 100, default: 50 },
  },
} as const;
const { page: _p, pageSize: _ps, ...EXPORT_PROPS } = LIST_QUERY.properties;

const STATUS_LABEL: Record<EndpointItem['status'], string> = { eol: '停止支援', expiring: '即將停止支援', behind: '更新落後', ok: '正常', unknown: '無法判斷' };
const MARK_LABEL: Record<MarkKind, string> = { exception: '例外(不需更新)', tracking: '追蹤處理中', notified: '已通知使用者', replace: '待汰換', done: '已處理' };
const AV_LABEL: Record<EndpointItem['antivirus']['status'], string> = { ok: '標準', nonstandard: '非標準', none: '沒有防毒' };
const PA_TRAFFIC_LABEL: Record<EndpointItem['paTraffic']['status'], string> = {
  none: '',
  hit: '離線有流量(需確認)',
  'ip-reassigned': 'IP可能已改配',
  unknown: '無法判斷',
};
const EXPORT_COLUMNS = [
  '電腦名稱', 'IP', '使用者帳號', '工號', '姓名', '部門', '作業系統', '版本', '組建', '支援期限', '狀態', '最後 OS 更新', '距今天數', '近期 OS 更新失敗', 'Agent 最後回報', '完整盤點時間', '標記', '標記備註', '標記人', '標記時間',
  '專區', '防毒狀態', '防毒產品', '系統碟剩餘%', '記憶體(GB)', '最低SSD健康度', 'Agent版本', '政策名稱',
  '上次開機天數', '久未重開機', 'BIOS日期', '推估機齡(年)', '汰換評估',
  '離線但有PA流量(24h)', 'PA24h連線數', 'PA24h流量(MB)',
];

const toRow = (i: EndpointItem) => [
  i.computerName,
  i.ip ?? '',
  i.user.account ?? '',
  i.user.employeeId ?? '',
  i.user.name ?? '',
  i.user.department ?? '',
  i.os.product,
  i.os.version ?? '',
  i.os.buildText ?? '',
  i.os.supportEnd ? `${i.os.supportEnd}${i.os.estimated ? '(推估)' : ''}` : '',
  STATUS_LABEL[i.status] + (i.esuLikely ? '(可能已購 ESU)' : ''),
  i.lastOsUpdate ?? '',
  i.daysSinceUpdate ?? '',
  i.osFailed,
  i.agent.lastCheckAt ?? '',
  i.inventory.auditAt ?? '',
  i.mark ? MARK_LABEL[i.mark.kind] + (i.mark.expired ? '(已過期)' : '') : '',
  i.mark?.note ?? '',
  i.mark?.by ?? '',
  toTaipeiIso(i.mark?.at) ?? '',
  i.inZone ? '網通/IT' : '',
  AV_LABEL[i.antivirus.status],
  i.antivirus.items.map((a) => (a.version ? `${a.name} ${a.version}` : a.name)).join(' / '),
  i.health.sysDiskFreePct !== null ? `${i.health.sysDiskFreePct}%` : '',
  i.hardware.memoryMb !== null ? (i.hardware.memoryMb / 1024).toFixed(1) : '',
  i.health.minSsdHealth !== null ? i.health.minSsdHealth : '',
  i.agent.version ?? '',
  i.agent.policy ?? '',
  i.lifecycle.uptimeDays !== null ? i.lifecycle.uptimeDays : '',
  i.lifecycle.longUptime ? '是' : '',
  i.lifecycle.biosDate ?? '',
  i.lifecycle.machineAgeYears !== null ? i.lifecycle.machineAgeYears : '',
  i.lifecycle.replaceAge ? '汰換評估' : '',
  PA_TRAFFIC_LABEL[i.paTraffic.status],
  i.paTraffic.sessions || '',
  i.paTraffic.bytes ? (i.paTraffic.bytes / (1024 * 1024)).toFixed(2) : '',
];

const endpointRoutes: FastifyPluginAsync<{ svc: EndpointService; advice?: EndpointAdviceService }> = async (app, { svc, advice }) => {
  const author = (identity: { emp?: string; name?: string } | null) => {
    const who = [identity?.emp, identity?.name].filter(Boolean).join(' ');
    if (!who) throw new AppError(403, 'NETOPS_ENDPOINT_AUTHOR_UNKNOWN', '無法識別操作者(沒有工號與姓名),不能標記');
    return who;
  };

  app.get(
    '/v1/endpoint-winupdate-summary',
    {
      schema: {
        operationId: 'netops.endpoint-winupdate.summary',
        summary: '查詢 Windows 更新合規摘要',
        description:
          'SmartIT 在用電腦(isdelete = 0)的 Windows 更新合規與端點健康摘要:total、byStatus(eol/expiring/behind/ok/unknown 互斥)、osFailedPcs、failedPcsByCategory、agentStale、inventoryStale、esuLikely、marked、unmarkedAttention、osRows、topFailed、' +
          'zone(網通/IT 專區設定與未更新台數)、healthRules、antivirus(防毒狀態統計)、hardwareHealth(硬碟快滿/記憶體不足/SSD 健康度低)、agentHealth(最新版本/舊版/沒套政策/版本分布)、generatedAt、rules。' +
          '快取 15 分鐘;未設定回 503 NETOPS_SMARTIT_DISABLED、連不上回 424 NETOPS_SMARTIT_UNAVAILABLE。',
        tags: TAG,
        'x-permission': 'netops.endpoint.read',
        // 快取過期時要重讀 SmartIT(數秒;最長 SMARTIT_DB_REQUEST_TIMEOUT_MS)
        'x-timeout-ms': 60000,
        'x-audit-level': 'meta',
        'x-gherkin': [
          '場景: 查詢合規摘要',
          '  假如 使用者擁有 netops.endpoint.read',
          '  當 呼叫 GET /api/netops/endpoint-winupdate-summary',
          '  那麼 回應 200',
          '  而且 byStatus 的 eol、expiring、behind、ok、unknown 相加等於 total',
          '',
          '場景: SmartIT 未設定',
          '  假如 netops-api 沒有 SMARTIT_DB_HOST',
          '  當 呼叫 GET /api/netops/endpoint-winupdate-summary',
          '  那麼 回應 503 NETOPS_SMARTIT_DISABLED',
          '',
          '場景: SmartIT 連不上',
          '  假如 SmartIT 資料庫連線逾時',
          '  當 呼叫 GET /api/netops/endpoint-winupdate-summary',
          '  那麼 回應 424 NETOPS_SMARTIT_UNAVAILABLE',
        ].join('\n'),
        response: {
          200: looseObject(
            '{ generatedAt, lastError, today, rules, total, byStatus, osFailedPcs, failedPcsByCategory, agentStale, inventoryStale, esuLikely, marked, unmarkedAttention, osRows, topFailed, zone, healthRules, antivirus, hardwareHealth, agentHealth }',
          ),
        },
      },
    },
    async () => svc.summary(),
  );

  app.get(
    '/v1/endpoint-known-issues',
    {
      schema: {
        operationId: 'netops.endpoint-known-issues.list',
        summary: '查詢微軟已知問題與受影響電腦統計',
        description:
          '對照微軟 Windows Release Health 已知問題與公司電腦已安裝／近期安裝紀錄 KB 編號，回傳狀態(ready/empty/error/disabled)、最後成功抓取時間、錯誤提示、已知問題清單（標題、狀態、影響版本、相關 KB、來源連結、公司受影響台數與電腦名稱）與 byKb 對照表。抓取外部來源失敗不回 5xx，保留舊快取並標示 lastError。',
        tags: TAG,
        'x-permission': 'netops.endpoint.read',
        'x-timeout-ms': 60000,
        'x-audit-level': 'meta',
        'x-gherkin': [
          '場景: 查詢微軟已知問題清單',
          '  假如 使用者擁有 netops.endpoint.read',
          '  當 呼叫 GET /api/netops/endpoint-known-issues',
          '  那麼 回應 200 且含 state、fetchedAt、items、byKb',
        ].join('\n'),
        response: { 200: looseObject('{ state, fetchedAt, lastError, lastErrorAt, sourcesTotal, sourcesOk, matchedPcs, items, byKb }') },
      },
    },
    async () => svc.knownIssues(),
  );

  app.get(
    '/v1/endpoint-advice',
    {
      schema: {
        operationId: 'netops.endpoint-advice.get',
        summary: '查詢 AI 端點更新建議與產生狀態',
        description:
          '回傳最近一次 AI 產生的本週端點更新建議（含產生時間、操作者、最近 10 次歷史）、目前是否產生中與分類錯誤；送給 AI 的輸入僅含彙總統計，不含電腦名稱、姓名、部門、IP 或帳號。',
        tags: TAG,
        'x-permission': 'netops.endpoint.read',
        'x-audit-level': 'meta',
        'x-gherkin': [
          '場景: 查詢最近一次 AI 端點更新建議',
          '  假如 使用者擁有 netops.endpoint.read',
          '  當 呼叫 GET /api/netops/endpoint-advice',
          '  那麼 回應 200 且含 enabled、state、latest、history',
        ].join('\n'),
        response: { 200: looseObject('{ enabled, state, runningBy, runningStartedAt, lastError, latest, history }') },
      },
    },
    async () => {
      if (!advice) return { enabled: false, state: 'idle', runningBy: null, runningStartedAt: null, lastError: null, latest: null, history: [] };
      return advice.status();
    },
  );

  app.post(
    '/v1/endpoint-advice',
    {
      schema: {
        operationId: 'netops.endpoint-advice.create',
        summary: '觸發背景產生 AI 端點更新建議',
        description:
          '按按鈕觸發背景產生本週端點更新建議（K3，不排程），立即回應 202 並由前端輪詢 GET /v1/endpoint-advice；同時只允許一個產生中工作；送 AI 資料僅含統計彙總。沿用 netops.ai.use 權限。LLM_URL 未設定時回 409 NETOPS_AI_DISABLED。',
        tags: TAG,
        'x-permission': 'netops.ai.use',
        'x-audit-level': 'meta',
        'x-gherkin': [
          '場景: 觸發產生 AI 端點更新建議',
          '  假如 使用者擁有 netops.ai.use 且已設定 LLM_URL',
          '  當 呼叫 POST /api/netops/endpoint-advice',
          '  那麼 回應 202 且 status.state 為 running',
          '',
          '場景: LLM 未設定',
          '  假如 主機未設定 LLM_URL',
          '  當 呼叫 POST /api/netops/endpoint-advice',
          '  那麼 回應 409 NETOPS_AI_DISABLED',
        ].join('\n'),
        response: { 202: looseObject('{ accepted, alreadyRunning, status }') },
      },
    },
    async (req, reply) => {
      if (!advice) throw new AppError(409, 'NETOPS_AI_DISABLED', 'AI 服務未啟用（主機尚未設定 LLM_URL）');
      const who = [req.identity?.emp, req.identity?.name].filter(Boolean).join(' ') || '未知使用者';
      const r = await advice.trigger(who);
      return reply.status(202).send(r);
    },
  );

  app.get<{ Querystring: ListQuery }>(
    '/v1/endpoints',
    {
      schema: {
        operationId: 'netops.endpoint.list',
        summary: '查詢端點電腦清單',
        description:
          'SmartIT 在用電腦清單(pageSize 上限 100):每台含電腦名稱、IP、user(含 deptCode/姓名/部門)、inZone(網通/IT 專區)、OS、更新狀態、antivirus(防毒)、health(系統碟%/記憶體/SSD)、agent(含 outdated/noPolicy/policyApplySwitch)、盤點、硬體與標記。' +
          '篩選:status、family、product、version(__none__ 表無版本)、zone(it)、av(none/nonstandard/ok/no-standard〔沒有公司標準防毒 = none + nonstandard〕)、hw(disk-low/memory-low/ssd-low)、agentHealth(outdated/no-policy)、agentVersion、q、mark、flag(failed/agent-stale/inventory-stale/esu/attention)、failed、sort。' +
          '回 { items, total, page, pageSize, generatedAt, lastError }。快取 15 分鐘;標記即時反映。',
        tags: TAG,
        'x-permission': 'netops.endpoint.read',
        // 快取過期時要重讀 SmartIT(數秒;最長 SMARTIT_DB_REQUEST_TIMEOUT_MS)
        'x-timeout-ms': 60000,
        'x-audit-level': 'meta',
        'x-gherkin': [
          '場景: 查詢停止支援的電腦',
          '  假如 使用者擁有 netops.endpoint.read',
          '  當 呼叫 GET /api/netops/endpoints?status=eol&page=1&pageSize=50',
          '  那麼 回應 200',
          '  而且 items 每一筆的 status 都是 eol',
          '',
          '場景: 只看尚未標記的電腦',
          '  當 呼叫 GET /api/netops/endpoints?mark=unmarked',
          '  那麼 items 每一筆的 mark 都是 null',
          '',
          '場景: 檢視者不能看',
          '  假如 使用者只有 netops-viewer 角色',
          '  當 呼叫 GET /api/netops/endpoints',
          '  那麼 回應 403',
        ].join('\n'),
        querystring: LIST_QUERY,
        response: {
          200: looseObject(
            '{ items: [{ id, computerName, ip, user(deptCode), inZone, os, status, antivirus, health, agent(outdated, noPolicy), inventory, hardware, mark }], total, page, pageSize, generatedAt, lastError }',
          ),
        },
      },
    },
    async (req) => svc.list(req.query),
  );

  app.get<{ Querystring: Omit<ListQuery, 'page' | 'pageSize'> }>(
    '/v1/endpoints/export',
    {
      schema: {
        operationId: 'netops.endpoint.export',
        summary: '匯出端點電腦清單(CSV)',
        description: '依清單相同的篩選條件(含 zone/av/hw/agentHealth/agentVersion,不分頁)匯出 CSV(UTF-8 含 BOM):基本與更新欄位、標記，及專區、防毒狀態／產品、系統碟剩餘%、記憶體(GB)、最低 SSD 健康度、Agent 版本與政策。內容含個資。',
        tags: TAG,
        produces: ['text/csv'],
        'x-permission': 'netops.endpoint.read',
        // 快取過期時要重讀 SmartIT(數秒;最長 SMARTIT_DB_REQUEST_TIMEOUT_MS)
        'x-timeout-ms': 60000,
        'x-audit-level': 'meta',
        'x-gherkin': [
          '場景: 匯出更新落後的電腦',
          '  假如 使用者擁有 netops.endpoint.read',
          '  當 呼叫 GET /api/netops/endpoints/export?status=behind',
          '  那麼 回應 200 且 content-type 為 text/csv',
          '  而且 第一列是欄位名稱',
        ].join('\n'),
        querystring: { type: 'object', additionalProperties: false, properties: EXPORT_PROPS },
      },
    },
    async (req, reply) => {
      const { items, generatedAt } = await svc.all(req.query);
      const name = `windows-update-${generatedAt.slice(0, 10)}.csv`;
      return reply
        .header('content-disposition', `attachment; filename*=UTF-8''${encodeURIComponent(name)}`)
        .header('x-content-type-options', 'nosniff')
        .header('cache-control', 'no-store')
        .header('content-type', 'text/csv; charset=utf-8')
        .send(toCsv(EXPORT_COLUMNS, items.map(toRow)));
    },
  );

  app.get<{ Params: { id: string } }>(
    '/v1/endpoints/:id',
    {
      schema: {
        operationId: 'netops.endpoint.get',
        summary: '查詢單台電腦明細',
        description:
          '清單欄位 + 磁碟(logical_disk:磁碟機、類型、檔案系統、總量 / 剩餘 MB、是否系統碟)、已安裝更新清單(hotfix,最多 500 筆,新到舊)、Windows Update 安裝紀錄(hotfixlog,最多 500 筆,含分類 category)、標記異動紀錄(最多 50 筆)。' +
          'id 是 SmartIT 主表 serial;找不到回 404 NETOPS_ENDPOINT_NOT_FOUND。不改變資料。',
        tags: TAG,
        'x-permission': 'netops.endpoint.read',
        // 快取過期時要重讀 SmartIT(數秒;最長 SMARTIT_DB_REQUEST_TIMEOUT_MS)
        'x-timeout-ms': 60000,
        'x-audit-level': 'meta',
        'x-gherkin': [
          '場景: 查看一台電腦的更新紀錄',
          '  假如 使用者擁有 netops.endpoint.read',
          '  當 呼叫 GET /api/netops/endpoints/{id}',
          '  那麼 回應 200',
          '  而且 回應含 disks、hotfixes、logs、history',
          '',
          '場景: 電腦不存在',
          '  當 呼叫 GET /api/netops/endpoints/not-exist',
          '  那麼 回應 404 NETOPS_ENDPOINT_NOT_FOUND',
        ].join('\n'),
        params: ID,
        response: { 200: looseObject('EndpointItem + { disks, hotfixes, logs, history }') },
      },
    },
    async (req) => svc.detail(req.params.id),
  );

  app.post(
    '/v1/endpoint-refreshes',
    {
      schema: {
        operationId: 'netops.endpoint-refresh.create',
        summary: '重新讀取 SmartIT 資料',
        description:
          '不等 15 分鐘快取過期,立即重新讀 SmartIT(約數秒);回 { generatedAt, total }。上一次讀取結束 60 秒內回 429 NETOPS_ENDPOINT_TOO_SOON(details.retryAfter 秒)。只更新 netops-api 記憶體中的快取,不寫入任何資料。',
        tags: TAG,
        'x-permission': 'netops.endpoint.read',
        // 快取過期時要重讀 SmartIT(數秒;最長 SMARTIT_DB_REQUEST_TIMEOUT_MS)
        'x-timeout-ms': 60000,
        'x-gherkin': [
          '場景: 重新整理',
          '  假如 使用者擁有 netops.endpoint.read',
          '  當 呼叫 POST /api/netops/endpoint-refreshes',
          '  那麼 回應 200 且含 generatedAt、total',
          '',
          '場景: 剛重新整理過',
          '  假如 上一次讀取在 60 秒內結束',
          '  當 呼叫 POST /api/netops/endpoint-refreshes',
          '  那麼 回應 429 NETOPS_ENDPOINT_TOO_SOON',
        ].join('\n'),
        response: { 200: looseObject('{ generatedAt, total }') },
      },
    },
    async () => svc.refresh(),
  );

  app.put<{ Params: { id: string }; Body: { kind: MarkKind; note?: string; until?: string | null; incidentId?: string | null } }>(
    '/v1/endpoint-marks/:id',
    {
      schema: {
        operationId: 'netops.endpoint-mark.put',
        summary: '標記電腦',
        description:
          '一台電腦一個標記(重複呼叫以最後一次為準,冪等)。kind:exception 例外(不需更新,例如產線機台)、tracking 追蹤處理中、notified 已通知使用者、replace 待汰換、done 已處理;' +
          'note 備註(200 字內)、until 有效到哪天(YYYY-MM-DD,過期後畫面標示「已過期」、重新算入需處理)、incidentId 關聯事件單編號(選填,例 INC-2026-0001)。標記人取登入者工號與姓名。另記一筆異動紀錄。' +
          '電腦不存在回 404 NETOPS_ENDPOINT_NOT_FOUND。',
        tags: TAG,
        'x-permission': 'netops.endpoint-mark.write',
        'x-timeout-ms': 60000,
        'x-audit-level': 'meta',
        'x-gherkin': [
          '場景: 標記產線電腦為例外',
          '  假如 使用者擁有 netops.endpoint-mark.write',
          '  當 呼叫 PUT /api/netops/endpoint-marks/{id},kind = exception,note = 產線機台不可重開機',
          '  那麼 回應 200',
          '  而且 GET /api/netops/endpoints 這台電腦的 mark.kind 為 exception',
          '  而且 合規摘要的 unmarkedAttention 不再算這台',
          '',
          '場景: 檢視者不能標記',
          '  假如 使用者只有 netops.endpoint.read',
          '  當 呼叫 PUT /api/netops/endpoint-marks/{id}',
          '  那麼 回應 403',
        ].join('\n'),
        params: ID,
        body: {
          type: 'object',
          required: ['kind'],
          additionalProperties: false,
          properties: {
            kind: { type: 'string', enum: [...MARK_KINDS] },
            note: { type: 'string', maxLength: 200 },
            until: { anyOf: [{ type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$' }, { type: 'null' }] },
            incidentId: { anyOf: [{ type: 'string', maxLength: 30 }, { type: 'null' }] },
          },
        },
        response: { 200: looseObject('{ id, computerName, kind, note, until, incidentId, by, at }') },
      },
    },
    async (req) => svc.setMark(req.params.id, req.body, author(req.identity)),
  );

  app.delete<{ Params: { id: string } }>(
    '/v1/endpoint-marks/:id',
    {
      schema: {
        operationId: 'netops.endpoint-mark.delete',
        summary: '取消電腦標記',
        description: '刪除這台電腦的標記並記一筆異動紀錄;本來就沒有標記也回 204(冪等)。',
        tags: TAG,
        'x-permission': 'netops.endpoint-mark.write',
        'x-timeout-ms': 60000,
        'x-audit-level': 'meta',
        'x-gherkin': [
          '場景: 取消標記',
          '  假如 這台電腦有標記',
          '  當 呼叫 DELETE /api/netops/endpoint-marks/{id}',
          '  那麼 回應 204',
          '  而且 這台電腦的 mark 為 null',
        ].join('\n'),
        params: ID,
        response: NO_CONTENT,
      },
    },
    async (req, reply) => {
      await svc.clearMark(req.params.id, author(req.identity));
      return reply.status(204).send();
    },
  );

  app.get(
    '/v1/endpoint-mark-history',
    {
      schema: {
        operationId: 'netops.endpoint-mark-history.list',
        summary: '查詢標記異動紀錄',
        description: '最近 200 筆標記異動(新到舊):{ items: [{ id, computerName, action(set / clear), kind, note, until, by, at }] }。不改變資料。',
        tags: TAG,
        'x-permission': 'netops.endpoint.read',
        // 快取過期時要重讀 SmartIT(數秒;最長 SMARTIT_DB_REQUEST_TIMEOUT_MS)
        'x-timeout-ms': 60000,
        'x-audit-level': 'meta',
        'x-gherkin': ['場景: 查詢異動紀錄', '  假如 使用者擁有 netops.endpoint.read', '  當 呼叫 GET /api/netops/endpoint-mark-history', '  那麼 回應 200 且含 items'].join('\n'),
        response: { 200: looseObject('{ items }') },
      },
    },
    async () => ({ items: svc.history() }),
  );
};

export default endpointRoutes;
