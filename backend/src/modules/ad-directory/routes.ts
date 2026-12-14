/**
 * AD 目錄同步與網域物件 API(AO-2c / AO-3;docs/AD-OBJECT-VPN-PLAN.md §7、§8;docs/API.md §6.7):
 *   - GET  /v1/ad/directory-status         (netops.ad-object.read,  x-audit-level: meta)
 *   - POST /v1/ad/directory-resyncs        (netops.ad-object.write, x-audit-level: meta)
 *   - POST /v1/ad/directory-runs/:runId/deletion-confirmations (netops.ad-object.write, x-audit-level: body)
 *   - GET  /v1/ad/ou-tree                  (netops.ad-object.read,  x-audit-level: meta)
 *   - GET  /v1/ad/objects                  (netops.ad-object.read,  x-audit-level: meta)
 *   - GET  /v1/ad/objects/export           (netops.ad-object.read,  x-audit-level: meta)
 *   - GET  /v1/ad/objects/:guid            (netops.ad-object.read,  x-audit-level: meta)
 *   - GET  /v1/ad/objects/:guid/changes    (netops.ad-object.read,  x-audit-level: meta)
 *   - GET  /v1/ad/health-checks            (netops.ad-object.read,  x-audit-level: meta)
 *   - GET  /v1/ad/vpn-groups               (netops.ad-object.read,  x-audit-level: meta)
 *   - PUT  /v1/ad/vpn-groups/:guid         (netops.ad-object.write, x-audit-level: meta)
 */
import type { FastifyPluginAsync } from 'fastify';
import { AppError } from '../../errors.js';
import type { AdVpnGroupKind } from '../../infra/db/ad-directory.js';
import { looseObject } from '../../shared/schemas.js';
import {
  AD_OBJECT_EXPORT_MAX,
  AD_OBJECT_PAGE_MAX,
  AD_STALE_DAYS_MAX,
  AD_STALE_DAYS_MIN,
  type AdDirectoryService,
  type AdObjectListQuery,
} from './service.js';

export interface AdDirectoryRouteOptions {
  svc: AdDirectoryService;
}

const actorOf = (identity: { emp?: string; name?: string } | null) => {
  const emp = (identity?.emp?.trim() ?? '').slice(0, 20);
  const name = (identity?.name?.trim() ?? '').slice(0, 50);
  if (!emp) throw new AppError(403, 'NETOPS_AD_ACTOR_UNKNOWN', '無法識別操作者工號');
  return { emp, name: name || emp };
};

const OBJECT_FILTER_PROPS = {
  domain: { type: 'string', maxLength: 253, description: 'AD 網域(例 gsmc.com.tw)' },
  objectClass: {
    type: 'string',
    enum: ['user', 'group', 'computer', 'organizationalUnit'],
    description: '物件類別',
  },
  ouPath: { type: 'string', maxLength: 1000, description: 'OU 路徑前綴(例 IT 或 VPN Group)' },
  q: { type: 'string', maxLength: 200, description: '關鍵字(帳號 / 姓名 / 部門 / 說明 / DN)' },
  flag: {
    type: 'string',
    enum: [
      'enabled',
      'disabled',
      'locked',
      'pwd-never-expires',
      'pwd-not-required',
      'expired',
      'stale',
      'vpn-group',
      'desc-pwd-suspect',
    ],
    description: '狀態與盤點旗標篩選',
  },
  staleDays: {
    type: 'integer',
    minimum: AD_STALE_DAYS_MIN,
    maximum: AD_STALE_DAYS_MAX,
    description: '久未登入天數門檻(flag=stale 時使用,預設 90,下限 30)',
  },
  sort: {
    type: 'string',
    enum: ['name:asc', 'name:desc', 'sam:asc', 'sam:desc', 'lastLogonAt:desc', 'lastLogonAt:asc', 'changedAt:desc'],
    description: '排序欄位',
  },
} as const;

const adDirectoryRoutes: FastifyPluginAsync<AdDirectoryRouteOptions> = async (app, { svc }) => {
  app.get(
    '/v1/ad/directory-status',
    {
      schema: {
        tags: ['AD'],
        operationId: 'netops.ad-directory.status',
        summary: '查詢各 AD 網域目錄同步狀態',
        description:
          '回傳各已納管 AD 網域的物件計數(使用者啟用 / 停用、群組、電腦、OU)、最近一次同步與最近一次完整快照結果、刪除警告待確認狀態、近期同步紀錄,以及 DC Agent 心跳的 directory 狀態。尚無任何同步快照時回傳 424 NETOPS_AD_DIRECTORY_NOT_SYNCED。',
        'x-permission': 'netops.ad-object.read',
        'x-audit-level': 'meta',
        'x-gherkin': [
          '場景: 查詢各網域 AD 目錄同步狀態',
          '  假設 已具備 netops.ad-object.read 權限且至少完成過一次 AD 目錄快照',
          '  當 呼叫 GET /api/netops/ad/directory-status',
          '  那麼 回傳 200 與各網域物件計數、最近同步紀錄及 DC Agent 心跳目錄狀態',
          '場景: 尚未有任何目錄快照',
          '  假設 資料庫尚無任何 AD 目錄同步快照',
          '  當 呼叫 GET /api/netops/ad/directory-status',
          '  那麼 回傳 424 與錯誤代碼 NETOPS_AD_DIRECTORY_NOT_SYNCED',
        ].join('\n'),
        response: {
          200: looseObject('{ domains, recentRuns, checkedAt }'),
        },
      },
    },
    async () => svc.status(),
  );

  app.post<{ Body?: { domain?: string } }>(
    '/v1/ad/directory-resyncs',
    {
      schema: {
        tags: ['AD'],
        operationId: 'netops.ad-directory.resync',
        summary: '觸發 AD 網域目錄立即同步',
        description:
          '設定指定 AD 網域的立即同步旗標(netops:ad:dir:resync:{domain}),由該網域啟用目錄同步的 DC Agent 在下一次心跳收到 directoryResync: true 後執行一次增量同步。同網域冷卻 5 分鐘,冷卻中回傳 429 NETOPS_AD_RESYNC_COOLDOWN 並附 details.retryAfter(秒)。',
        'x-permission': 'netops.ad-object.write',
        'x-audit-level': 'meta',
        'x-gherkin': [
          '場景: 觸發單一網域目錄立即同步',
          '  假設 已具備 netops.ad-object.write 權限且該網域不在 5 分鐘冷卻期間',
          '  當 呼叫 POST /api/netops/ad/directory-resyncs 並傳入 domain',
          '  那麼 回傳 202 並於 Redis 寫入一次性立即同步旗標與 5 分鐘冷卻',
          '場景: 5 分鐘冷卻期間重複觸發立即同步',
          '  假設 該網域於 5 分鐘內已觸發過立即同步',
          '  當 再次呼叫 POST /api/netops/ad/directory-resyncs',
          '  那麼 回傳 429 NETOPS_AD_RESYNC_COOLDOWN 且 details.retryAfter 為剩餘秒數',
        ].join('\n'),
        body: {
          type: 'object',
          additionalProperties: false,
          properties: {
            domain: { type: 'string', maxLength: 253, description: '目標 AD 網域(例 gsmc.com.tw);只有單一網域時可省略' },
          },
        },
        response: {
          202: looseObject('{ ok, domain, queued, cooldownSec, requestedAt }'),
        },
      },
    },
    async (req, reply) => {
      const result = await svc.requestResync(req.body?.domain);
      return reply.code(202).send(result);
    },
  );

  app.post<{ Params: { runId: string } }>(
    '/v1/ad/directory-runs/:runId/deletion-confirmations',
    {
      schema: {
        tags: ['AD'],
        operationId: 'netops.ad-directory.confirm-deletion',
        summary: '人工確認指定 AD 完整快照批次的刪除警告並更新基準',
        description:
          '針對畫面上顯示的指定 runId(完整快照刪除防護 warning 批次),於單一交易(UPDLOCK, HOLDLOCK)驗證該 runId 仍是該網域最新 full warning 批且尚未確認後,寫入 confirm-{runId} 的 ok 基準紀錄(message 只記工號不記姓名)。已被更新批次取代或重複確認回 409 NETOPS_AD_NO_PENDING_WARNING。',
        'x-permission': 'netops.ad-object.write',
        'x-audit-level': 'body',
        'x-gherkin': [
          '場景: 網管確認指定 runId 的大量刪除警告並更新基準',
          '  假設 runId 為該網域最新待確認的 full warning 批次且使用者持有 netops.ad-object.write',
          '  當 呼叫 POST /api/netops/ad/directory-runs/{runId}/deletion-confirmations',
          '  那麼 回傳 200 並寫入 run_id 為 confirm-{runId}、computer 為 manual、status 為 ok 的新基準紀錄',
          '場景: 該 runId 已被較新批次取代或重複確認',
          '  當 再次呼叫 POST /api/netops/ad/directory-runs/{runId}/deletion-confirmations',
          '  那麼 回傳 409 NETOPS_AD_NO_PENDING_WARNING',
        ].join('\n'),
        params: {
          type: 'object',
          required: ['runId'],
          properties: {
            runId: { type: 'string', minLength: 1, maxLength: 80, description: '欲確認的完整快照 warning 批次 runId' },
          },
        },
        response: {
          200: looseObject('{ ok, domain, runId, targetRunId, baselineTotalObjects, acknowledgedAt, acknowledgedBy }'),
        },
      },
    },
    async (req) => svc.confirmDeletionWarning(req.params.runId, actorOf(req.identity)),
  );

  app.get<{ Querystring: { domain?: string } }>(
    '/v1/ad/ou-tree',
    {
      schema: {
        tags: ['AD'],
        operationId: 'netops.ad-object.ou-tree',
        summary: '查詢 AD 網域 OU 階層樹與物件數',
        description: '依網域與 ou_path 建構階層式 OU 樹,每個節點包含直屬與含子樹的各類別物件數量與 gPLink 有無標記。尚無任何快照時回傳 424 NETOPS_AD_DIRECTORY_NOT_SYNCED。',
        'x-permission': 'netops.ad-object.read',
        'x-audit-level': 'meta',
        'x-gherkin': [
          '場景: 查詢 AD 網域 OU 樹',
          '  假設 已完成 AD 目錄快照且使用者持有 netops.ad-object.read',
          '  當 呼叫 GET /api/netops/ad/ou-tree',
          '  那麼 回傳 200 且包含各網域 OU 階層樹與各類別物件數',
        ].join('\n'),
        querystring: {
          type: 'object',
          additionalProperties: false,
          properties: {
            domain: { type: 'string', maxLength: 253 },
          },
        },
        response: { 200: looseObject('{ domains, totalObjects, checkedAt }') },
      },
    },
    async (req) => svc.ouTree(req.query.domain),
  );

  app.get<{ Querystring: AdObjectListQuery }>(
    '/v1/ad/objects',
    {
      schema: {
        tags: ['AD'],
        operationId: 'netops.ad-object.list',
        summary: '分頁查詢 AD 網域物件清單',
        description: `查詢 AD 使用者、群組、電腦與 OU 清單(pageSize 上限 ${AD_OBJECT_PAGE_MAX}),支援依網域、類別、OU 路徑、關鍵字與狀態旗標篩選;說明欄若疑似含密碼(Q17)一律遮罩且不以原始密碼明文進行搜尋比對。`,
        'x-permission': 'netops.ad-object.read',
        'x-audit-level': 'meta',
        'x-gherkin': [
          '場景: 分頁查詢 AD 使用者物件並自動遮罩疑似密碼說明欄',
          '  假設 已同步 AD 目錄快照且使用者持有 netops.ad-object.read',
          '  當 呼叫 GET /api/netops/ad/objects?objectClass=user&page=1&pageSize=20',
          '  那麼 回傳 200 與 { items, total, page, pageSize, domains }',
          '  而且 說明欄疑似含密碼的物件已被遮罩且 descriptionMasked 為 true',
        ].join('\n'),
        querystring: {
          type: 'object',
          additionalProperties: false,
          properties: {
            ...OBJECT_FILTER_PROPS,
            page: { type: 'integer', minimum: 1, default: 1 },
            pageSize: { type: 'integer', minimum: 1, maximum: AD_OBJECT_PAGE_MAX, default: 50 },
          },
        },
        response: { 200: looseObject('{ items, total, page, pageSize, domains }') },
      },
    },
    async (req) => svc.listObjects(req.query),
  );

  app.get<{ Querystring: Omit<AdObjectListQuery, 'page' | 'pageSize'> }>(
    '/v1/ad/objects/export',
    {
      schema: {
        tags: ['AD'],
        operationId: 'netops.ad-object.export',
        summary: '匯出 AD 網域物件 CSV',
        description: `依篩選條件匯出 AD 網域物件 CSV(含 UTF-8 BOM 與公式注入防護,筆數上限 ${AD_OBJECT_EXPORT_MAX.toLocaleString()} 筆,超過回 422 NETOPS_AD_EXPORT_TOO_LARGE);說明欄疑似含密碼者一律遮罩,絕不匯出明文。`,
        'x-permission': 'netops.ad-object.read',
        'x-audit-level': 'meta',
        'x-gherkin': [
          '場景: 匯出篩選後的 AD 物件 CSV',
          '  假設 已同步 AD 目錄快照且使用者持有 netops.ad-object.read',
          '  當 呼叫 GET /api/netops/ad/objects/export?objectClass=user',
          '  那麼 回傳 200 text/csv 檔案且疑似含密碼的說明欄皆已遮罩',
        ].join('\n'),
        querystring: {
          type: 'object',
          additionalProperties: false,
          properties: OBJECT_FILTER_PROPS,
        },
      },
    },
    async (req, reply) => {
      const { filename, csv } = await svc.exportObjectsCsv(req.query);
      return reply
        .header('content-type', 'text/csv; charset=utf-8')
        .header('content-disposition', `attachment; filename="${filename}"`)
        .header('x-content-type-options', 'nosniff')
        .header('cache-control', 'no-store')
        .send(csv);
    },
  );

  app.get<{ Params: { guid: string } }>(
    '/v1/ad/objects/:guid',
    {
      schema: {
        tags: ['AD'],
        operationId: 'netops.ad-object.get',
        summary: '查詢單一 AD 網域物件明細',
        description:
          '依 objectGUID 回傳 AD 物件完整白名單屬性、隸屬群組(含巢狀來源)、群組成員(群組物件)、VPN 群組設定與近期異動歷史;說明欄疑似含密碼者一律遮罩。找不到回傳 404 NETOPS_AD_OBJECT_NOT_FOUND。',
        'x-permission': 'netops.ad-object.read',
        'x-audit-level': 'meta',
        'x-gherkin': [
          '場景: 查詢單一 AD 物件明細',
          '  假設 資料庫存在指定的 AD 物件 GUID',
          '  當 呼叫 GET /api/netops/ad/objects/{guid}',
          '  那麼 回傳 200 且包含 object、memberOf、members、vpnGroup 與 recentChanges',
          '場景: 查詢不存在的 AD 物件',
          '  當 呼叫 GET /api/netops/ad/objects/00000000-0000-0000-0000-000000000000',
          '  那麼 回傳 404 NETOPS_AD_OBJECT_NOT_FOUND',
        ].join('\n'),
        params: {
          type: 'object',
          required: ['guid'],
          properties: { guid: { type: 'string', minLength: 36, maxLength: 36 } },
        },
        response: { 200: looseObject('{ object, memberOf, members, vpnGroup, recentChanges }') },
      },
    },
    async (req) => svc.getObject(req.params.guid),
  );

  app.get<{ Params: { guid: string }; Querystring: { limit?: number } }>(
    '/v1/ad/objects/:guid/changes',
    {
      schema: {
        tags: ['AD'],
        operationId: 'netops.ad-object.changes',
        summary: '查詢單一 AD 物件異動歷史',
        description: '依時間新到舊回傳物件屬性異動與群組成員加入 / 移出歷史(含關聯物件名稱),異動內容中疑似含密碼的 description 亦一律遮罩。',
        'x-permission': 'netops.ad-object.read',
        'x-audit-level': 'meta',
        'x-gherkin': [
          '場景: 查詢 AD 物件異動歷史',
          '  假設 存在該 AD 物件 GUID',
          '  當 呼叫 GET /api/netops/ad/objects/{guid}/changes',
          '  那麼 回傳 200 與依時間新到舊排序的異動紀錄清單',
        ].join('\n'),
        params: {
          type: 'object',
          required: ['guid'],
          properties: { guid: { type: 'string', minLength: 36, maxLength: 36 } },
        },
        querystring: {
          type: 'object',
          additionalProperties: false,
          properties: {
            limit: { type: 'integer', minimum: 1, maximum: 500, default: 100 },
          },
        },
        response: { 200: looseObject('{ objectGuid, items }') },
      },
    },
    async (req) => svc.getObjectChanges(req.params.guid, req.query.limit),
  );

  app.get<{ Querystring: { domain?: string; staleDays?: number } }>(
    '/v1/ad/health-checks',
    {
      schema: {
        tags: ['AD'],
        operationId: 'netops.ad-object.health-checks',
        summary: '查詢 AD 網域物件健康檢查盤點報表',
        description:
          '產出 9 項 AD 盤點報表 + AO-7 SmartIT 交叉檢查(S2 / S3):停用帳號仍在群組、久未登入使用者 / 電腦(門檻 staleDays 可調,預設 90 天、下限 30 天)、密碼永不過期、不需密碼、空群組、特權群組成員(含巢狀深度)、近 30 天群組異動、說明欄疑似含密碼(Q17 一律遮罩不回傳明文);另附 S2(近 staleDays 天內有活動、未進 SmartIT 的 AD 電腦 / 伺服器,排除 DC;與久未登入電腦 > staleDays 互補不重疊不漏網)與 S3(SmartIT 仍在用但 AD 已停用帳號)。',
        'x-permission': 'netops.ad-object.read',
        'x-audit-level': 'meta',
        'x-gherkin': [
          '場景: 查詢 AD 網域物件健康檢查報表',
          '  假設 已同步 AD 目錄快照且使用者持有 netops.ad-object.read',
          '  當 呼叫 GET /api/netops/ad/health-checks?staleDays=90',
          '  那麼 回傳 200 且包含 9 項盤點摘要與明細,且疑似含密碼說明欄不含原始明文',
        ].join('\n'),
        querystring: {
          type: 'object',
          additionalProperties: false,
          properties: {
            domain: { type: 'string', maxLength: 253 },
            staleDays: { type: 'integer', minimum: AD_STALE_DAYS_MIN, maximum: AD_STALE_DAYS_MAX, default: 90 },
          },
        },
        response: { 200: looseObject('AD 健康檢查 9 大項摘要與清單') },
      },
    },
    async (req) => svc.healthChecks(req.query),
  );

  app.get<{ Querystring: { domain?: string } }>(
    '/v1/ad/vpn-groups',
    {
      schema: {
        tags: ['AD'],
        operationId: 'netops.ad-vpn-group.list',
        summary: '查詢 AD VPN 群組清單與 PA 規則對應',
        description: '列出所有 VPN 群組(依設定 OU、PA 安全原則 sourceUsers 對應與已儲存設定),顯示種類(base / access)、PA 規則目標、說明欄一致性、有效成員數與網管備註。',
        'x-permission': 'netops.ad-object.read',
        'x-audit-level': 'meta',
        'x-gherkin': [
          '場景: 查詢 AD VPN 群組清單',
          '  假設 已同步 AD 目錄快照且使用者持有 netops.ad-object.read',
          '  當 呼叫 GET /api/netops/ad/vpn-groups',
          '  那麼 回傳 200 與 VPN 群組清單、PA 對應規則及成員數',
        ].join('\n'),
        querystring: {
          type: 'object',
          additionalProperties: false,
          properties: {
            domain: { type: 'string', maxLength: 253 },
          },
        },
        response: { 200: looseObject('{ items, policyAvailable, checkedAt }') },
      },
    },
    async (req) => svc.listVpnGroups(req.query.domain),
  );

  app.put<{
    Params: { guid: string };
    Body: { kind?: AdVpnGroupKind; isManualKind?: boolean; note?: string | null; version?: string };
  }>(
    '/v1/ad/vpn-groups/:guid',
    {
      schema: {
        tags: ['AD'],
        operationId: 'netops.ad-vpn-group.update',
        summary: '修正 AD VPN 群組種類與網管備註',
        description:
          '更新指定 AD VPN 群組的種類(base 基本權限 / access 存取目標)、是否手動固定種類與網管備註;已存在紀錄時支援 version 樂觀鎖(衝突回 409 NETOPS_AD_VPN_GROUP_VERSION_CONFLICT)。',
        'x-permission': 'netops.ad-object.write',
        'x-audit-level': 'meta',
        'x-gherkin': [
          '場景: 網管更新 VPN 群組備註與種類',
          '  假設 存在該 AD 群組且使用者持有 netops.ad-object.write',
          '  當 呼叫 PUT /api/netops/ad/vpn-groups/{guid} 帶 kind 與 note',
          '  那麼 回傳 200 並儲存更新後的 VPN 群組設定與新 version',
        ].join('\n'),
        params: {
          type: 'object',
          required: ['guid'],
          properties: { guid: { type: 'string', minLength: 36, maxLength: 36 } },
        },
        body: {
          type: 'object',
          additionalProperties: false,
          properties: {
            kind: { type: 'string', enum: ['base', 'access'] },
            isManualKind: { type: 'boolean' },
            note: { type: ['string', 'null'], maxLength: 1000 },
            version: { type: 'string', maxLength: 32 },
          },
        },
        response: { 200: looseObject('更新後的 VPN 群組設定') },
      },
    },
    async (req) => svc.updateVpnGroup(req.params.guid, req.body ?? {}, actorOf(req.identity)),
  );
};

export default adDirectoryRoutes;
