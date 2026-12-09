/**
 * VPN(GlobalProtect)使用紀錄 API 路由(VP-3;docs/VPN-REPORT-PLAN.md §5、§5.5、§7):
 *   權限分兩層(完全由 BFF 依 x-permission 控管;GatewayIdentity 不帶權限清單,比照 report/routes.ts !231 M1):
 *     - netops.vpn.read          統計與不含帳號的資料(/overview、/failures、/days)
 *     - netops.vpn-session.read  個人明細與匯出(/people、/sessions、/session-events、/timeline、/failure-details、/export.xlsx)
 */
import type { FastifyPluginAsync } from 'fastify';
import { DAY, looseObject } from '../../shared/schemas.js';
import { VPN_MAX_DAYS, VPN_PAGE_MAX, VPN_TIMELINE_MAX_ACCOUNTS, type VpnQueryService } from './query-service.js';

const XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

const RANGE_QUERY = {
  type: 'object',
  required: ['from', 'to'],
  additionalProperties: false,
  properties: {
    from: DAY,
    to: DAY,
  },
} as const;

const RANGE_REGION_QUERY = {
  type: 'object',
  required: ['from', 'to'],
  additionalProperties: false,
  properties: {
    from: DAY,
    to: DAY,
    region: { type: 'string', maxLength: 64 },
  },
} as const;

const vpnRoutes: FastifyPluginAsync<{ svc: VpnQueryService }> = async (app, { svc }) => {
  app.get<{ Querystring: { from: string; to: string; region?: string } }>(
    '/v1/vpn/overview',
    {
      schema: {
        operationId: 'netops.vpn.overview',
        tags: ['VPN 使用紀錄'],
        summary: '查詢 VPN 總覽統計圖表(不含個人帳號)',
        description: `回傳 G1 指標(附上一期)、G2 目前在線人數、G3 每日趨勢、G4 同時在線、G5 星期 × 小時熱力圖、G8 來源地區、G9 成功 vs 失敗、G11 用戶端分布與資料完整度 meta;排除 unknown 連線,不含任何個人帳號或姓名。期間上限 ${VPN_MAX_DAYS} 天(超過回 422)。`,
        'x-permission': 'netops.vpn.read',
        'x-gherkin': [
          '場景: 檢視者查詢 VPN 總覽統計',
          '  假設 使用者持有 netops.vpn.read',
          '  當 呼叫 GET /api/netops/vpn/overview?from=2026-12-01&to=2026-12-07',
          '  則 回應 200 且包含 metrics、dailyTrend、concurrent、heatmap、regions、successVsFail、clients 與 meta',
          '  而且 回應不含任何帳號或姓名欄位',
        ].join('\n'),
        querystring: RANGE_REGION_QUERY,
        response: { 200: looseObject('VPN 總覽統計資料(G1–G11,不含個人帳號)') },
      },
    },
    async (req) => svc.overview(req.query),
  );

  app.get<{ Querystring: { from: string; to: string; region?: string } }>(
    '/v1/vpn/people',
    {
      schema: {
        operationId: 'netops.vpn.people',
        tags: ['VPN 使用紀錄'],
        summary: '查詢 VPN 使用時數 Top 10 與目前在線名單',
        description: '回傳 G6 使用時數 Top 10 與 G2 目前在線名單(帳號、主機、來源 IP 與地區;姓名 / 部門依 Q5 先留空字串)。需個人明細權限 netops.vpn-session.read。',
        'x-permission': 'netops.vpn-session.read',
        'x-audit-level': 'meta',
        'x-gherkin': [
          '場景: 網管查詢 VPN 使用時數排行與在線名單',
          '  假設 使用者持有 netops.vpn-session.read',
          '  當 呼叫 GET /api/netops/vpn/people?from=2026-12-01&to=2026-12-07',
          '  則 回應 200 且包含 topUsers(最多 10 筆)與 onlineList',
        ].join('\n'),
        querystring: RANGE_REGION_QUERY,
        response: { 200: looseObject('VPN 個人排行與目前在線名單') },
      },
    },
    async (req) => svc.people(req.query),
  );

  app.get<{
    Querystring: {
      from: string;
      to: string;
      account?: string;
      machine?: string;
      region?: string;
      endReason?: string;
      page?: number;
      pageSize?: number;
      sort?: string;
    };
  }>(
    '/v1/vpn/sessions',
    {
      schema: {
        operationId: 'netops.vpn.sessions',
        tags: ['VPN 使用紀錄'],
        summary: '查詢 VPN 個人連線紀錄分頁',
        description: `分頁查詢配對後的連線紀錄(pageSize 上限 ${VPN_PAGE_MAX}),支援依帳號、主機名稱、地區、結束原因篩選與排序(loginAt:desc/asc、durationSec:desc/asc、account:asc/desc);今天為即時配對。`,
        'x-permission': 'netops.vpn-session.read',
        'x-audit-level': 'meta',
        'x-gherkin': [
          '場景: 網管分頁查詢 VPN 連線紀錄',
          '  假設 使用者持有 netops.vpn-session.read',
          '  當 呼叫 GET /api/netops/vpn/sessions?from=2026-12-01&to=2026-12-07&page=1&pageSize=20',
          '  則 回應 200 且格式為 { items, total, page, pageSize, meta }',
        ].join('\n'),
        querystring: {
          type: 'object',
          required: ['from', 'to'],
          additionalProperties: false,
          properties: {
            from: DAY,
            to: DAY,
            account: { type: 'string', maxLength: 256 },
            machine: { type: 'string', maxLength: 256 },
            region: { type: 'string', maxLength: 64 },
            endReason: { type: 'string', enum: ['logout', 'expired', 'relogin', 'unknown', 'open'] },
            page: { type: 'integer', minimum: 1, default: 1 },
            pageSize: { type: 'integer', minimum: 1, maximum: VPN_PAGE_MAX, default: 20 },
            sort: {
              type: 'string',
              enum: ['loginAt:desc', 'loginAt:asc', 'durationSec:desc', 'durationSec:asc', 'account:asc', 'account:desc'],
              default: 'loginAt:desc',
            },
          },
        },
        response: { 200: looseObject('VPN 連線紀錄分頁回應') },
      },
    },
    async (req) => svc.sessions(req.query),
  );

  app.get<{ Querystring: { account: string; machine?: string; loginAt: string } }>(
    '/v1/vpn/session-events',
    {
      schema: {
        operationId: 'netops.vpn.session-events',
        tags: ['VPN 使用紀錄'],
        summary: '查詢單次連線前後的 GlobalProtect 原始事件',
        description: '以帳號 + 主機名稱 + 登入時間(不使用會隨 partial 重算改變的 vpn_session.id)查詢 ClickHouse pa_globalprotect 該次連線前後的登入、登出與失敗事件。',
        'x-permission': 'netops.vpn-session.read',
        'x-audit-level': 'meta',
        'x-gherkin': [
          '場景: 網管展開單次 VPN 連線的原始事件',
          '  假設 使用者持有 netops.vpn-session.read',
          '  當 呼叫 GET /api/netops/vpn/session-events?account=S000001&machine=NB001&loginAt=2026-12-08T09:00:00%2B08:00',
          '  則 回應 200 並依時間順序列出該次連線前後的原始事件',
        ].join('\n'),
        querystring: {
          type: 'object',
          required: ['account', 'loginAt'],
          additionalProperties: false,
          properties: {
            account: { type: 'string', minLength: 1, maxLength: 256 },
            machine: { type: 'string', maxLength: 256 },
            loginAt: { type: 'string', minLength: 1, maxLength: 64 },
          },
        },
        response: { 200: looseObject('單次連線原始事件列表') },
      },
    },
    async (req) => svc.sessionEvents(req.query),
  );

  app.get<{ Querystring: { accounts?: string; from: string; to: string } }>(
    '/v1/vpn/timeline',
    {
      schema: {
        operationId: 'netops.vpn.timeline',
        tags: ['VPN 使用紀錄'],
        summary: '查詢人員 VPN 在線時間軸(甘特圖)',
        description: `查詢最多 ${VPN_TIMELINE_MAX_ACCOUNTS} 位人員於指定期間每天的在線時段(依台灣日期切段);未指定 accounts 時預設取期間內時數前 10 名並附可用帳號清單。`,
        'x-permission': 'netops.vpn-session.read',
        'x-audit-level': 'meta',
        'x-gherkin': [
          '場景: 網管查詢人員 VPN 在線時間軸',
          '  假設 使用者持有 netops.vpn-session.read',
          '  當 呼叫 GET /api/netops/vpn/timeline?accounts=S000001,S000002&from=2026-12-01&to=2026-12-07',
          '  則 回應 200 且包含每位人員依台灣日期切分的在線時段',
        ].join('\n'),
        querystring: {
          type: 'object',
          required: ['from', 'to'],
          additionalProperties: false,
          properties: {
            from: DAY,
            to: DAY,
            accounts: { type: 'string', maxLength: 2048 },
          },
        },
        response: { 200: looseObject('人員在線時間軸資料') },
      },
    },
    async (req) => svc.timeline(req.query),
  );

  app.get<{
    Querystring: {
      from: string;
      to: string;
      region?: string;
      ip?: string;
      nonCompanyOnly?: boolean;
      page?: number;
      pageSize?: number;
    };
  }>(
    '/v1/vpn/failures',
    {
      schema: {
        operationId: 'netops.vpn.failures',
        tags: ['VPN 使用紀錄'],
        summary: '查詢 VPN 登入失敗統計與去識別化清單(不含帳號)',
        description: '回傳 G9 每日成功 vs 失敗、G10 撞密碼來源 IP Top 10(含是否曾成功標記)與不含帳號欄位的失敗事件分頁(標記非公司帳號);需帳號欄位請改呼 /v1/vpn/failure-details。',
        'x-permission': 'netops.vpn.read',
        'x-gherkin': [
          '場景: 檢視者查詢 VPN 登入失敗統計',
          '  假設 使用者持有 netops.vpn.read',
          '  當 呼叫 GET /api/netops/vpn/failures?from=2026-12-01&to=2026-12-07',
          '  則 回應 200 包含 summary、daily、topIps 與不含 account 的失敗分頁',
        ].join('\n'),
        querystring: {
          type: 'object',
          required: ['from', 'to'],
          additionalProperties: false,
          properties: {
            from: DAY,
            to: DAY,
            region: { type: 'string', maxLength: 64 },
            ip: { type: 'string', maxLength: 45 },
            nonCompanyOnly: { type: 'boolean' },
            page: { type: 'integer', minimum: 1, default: 1 },
            pageSize: { type: 'integer', minimum: 1, maximum: VPN_PAGE_MAX, default: 20 },
          },
        },
        response: { 200: looseObject('VPN 登入失敗統計與不含帳號的失敗分頁') },
      },
    },
    async (req) => svc.failures(req.query),
  );

  app.get<{
    Querystring: {
      from: string;
      to: string;
      account?: string;
      region?: string;
      ip?: string;
      nonCompanyOnly?: boolean;
      page?: number;
      pageSize?: number;
    };
  }>(
    '/v1/vpn/failure-details',
    {
      schema: {
        operationId: 'netops.vpn.failure-details',
        tags: ['VPN 使用紀錄'],
        summary: '查詢 VPN 登入失敗清單(含帳號欄位)',
        description: '與 /v1/vpn/failures 相同統計,另於失敗事件清單回傳嘗試帳號(account、accountRaw)、主機名稱與是否為非公司帳號;需個人明細權限 netops.vpn-session.read。',
        'x-permission': 'netops.vpn-session.read',
        'x-audit-level': 'meta',
        'x-gherkin': [
          '場景: 網管查詢含帳號欄位的 VPN 登入失敗清單',
          '  假設 使用者持有 netops.vpn-session.read',
          '  當 呼叫 GET /api/netops/vpn/failure-details?from=2026-12-01&to=2026-12-07',
          '  則 回應 200 且每筆失敗事件包含 account、accountRaw 與 nonCompanyAccount 標記',
        ].join('\n'),
        querystring: {
          type: 'object',
          required: ['from', 'to'],
          additionalProperties: false,
          properties: {
            from: DAY,
            to: DAY,
            account: { type: 'string', maxLength: 256 },
            region: { type: 'string', maxLength: 64 },
            ip: { type: 'string', maxLength: 45 },
            nonCompanyOnly: { type: 'boolean' },
            page: { type: 'integer', minimum: 1, default: 1 },
            pageSize: { type: 'integer', minimum: 1, maximum: VPN_PAGE_MAX, default: 20 },
          },
        },
        response: { 200: looseObject('VPN 登入失敗統計與含帳號明細分頁') },
      },
    },
    async (req) => svc.failureDetails(req.query),
  );

  app.get<{
    Querystring: {
      from: string;
      to: string;
      account?: string;
      machine?: string;
      region?: string;
      endReason?: string;
    };
  }>(
    '/v1/vpn/export.xlsx',
    {
      schema: {
        operationId: 'netops.vpn.export',
        tags: ['VPN 使用紀錄'],
        summary: '匯出 VPN 統計與連線明細 Excel(.xlsx)',
        description: `產生 4 張工作表(摘要、每人統計、每日統計/期間超過 62 天為每月統計、連線明細)的 Excel 檔案供人資留存;所有儲存格為純文字並防護公式注入;期間上限 ${VPN_MAX_DAYS} 天(超過回 422)。`,
        'x-permission': 'netops.vpn-session.read',
        'x-audit-level': 'meta',
        'x-timeout-ms': 30000,
        'x-gherkin': [
          '場景: 網管匯出 VPN 統計 Excel 檔案',
          '  假設 使用者持有 netops.vpn-session.read',
          '  當 呼叫 GET /api/netops/vpn/export.xlsx?from=2026-12-01&to=2026-12-07',
          '  則 回應 200 且為含四張工作表的 .xlsx 檔案,檔名為 vpn-20261201-20261207.xlsx',
          '',
          '場景: 匯出期間超過 1 年',
          '  當 呼叫 GET /api/netops/vpn/export.xlsx?from=2025-01-01&to=2026-12-31',
          '  則 回應 422 NETOPS_VPN_RANGE_EXCEEDED',
        ].join('\n'),
        querystring: {
          type: 'object',
          required: ['from', 'to'],
          additionalProperties: false,
          properties: {
            from: DAY,
            to: DAY,
            account: { type: 'string', maxLength: 256 },
            machine: { type: 'string', maxLength: 256 },
            region: { type: 'string', maxLength: 64 },
            endReason: { type: 'string', enum: ['logout', 'expired', 'relogin', 'unknown', 'open'] },
          },
        },
      },
    },
    async (req, reply) => {
      const { filename, buffer } = await svc.exportExcel(req.query);
      return reply
        .header('content-type', XLSX_MIME)
        .header('content-disposition', `attachment; filename="${filename}"`)
        .header('x-content-type-options', 'nosniff')
        .header('cache-control', 'no-store')
        .send(buffer);
    },
  );

  app.get<{ Querystring: { from: string; to: string } }>(
    '/v1/vpn/days',
    {
      schema: {
        operationId: 'netops.vpn.days',
        tags: ['VPN 使用紀錄'],
        summary: '查詢 VPN 每日日結狀態',
        description: '回傳指定期間每一天的日結狀態(final / partial / failed / nodata / live / missing)與缺漏摘要,供前端標示資料不完整。',
        'x-permission': 'netops.vpn.read',
        'x-gherkin': [
          '場景: 查詢 VPN 每日日結狀態',
          '  假設 使用者持有 netops.vpn.read',
          '  當 呼叫 GET /api/netops/vpn/days?from=2026-12-01&to=2026-12-07',
          '  則 回應 200 且列出每日狀態與 meta 缺漏資訊',
        ].join('\n'),
        querystring: RANGE_QUERY,
        response: { 200: looseObject('VPN 每日日結狀態與完整度摘要') },
      },
    },
    async (req) => svc.days(req.query),
  );
};

export default vpnRoutes;
