/**
 * VPN(GlobalProtect)使用紀錄 API 路由(VP-3 / AO-4;docs/VPN-REPORT-PLAN.md §5、§5.5、§7;docs/AD-OBJECT-VPN-PLAN.md §6、§8):
 *   權限分三層(完全由 BFF 依 x-permission 控管;Gateway X-Internal-Token 不帶個別權限清單且每條路由只支援單一 x-permission,比照 report/routes.ts !231 M1 與 pa-signature/routes.ts TS-Q8):
 *     - netops.vpn.read          統計與不含帳號的資料(/overview、/failures、/days)
 *     - netops.vpn-session.read  個人明細與匯出(/people、/sessions、/session-events、/timeline、/failure-details、/export.xlsx;目前僅 netops-admin 持有,與 netops.ad-object.read 同步綁定於網管角色)
 *     - netops.ad-object.read    AD 群組統計與權限盤點(/groups、/groups/:guid/members、/permission-review;僅納入 netops.vpn-page.personal,絕不給 netops-viewer)
 */
import type { FastifyPluginAsync } from 'fastify';
import { DAY, looseObject } from '../../shared/schemas.js';
import {
  VPN_EXPORT_MAX_DAYS,
  VPN_EXPORT_MAX_ROWS,
  VPN_PAGE_MAX,
  VPN_QUERY_MAX_DAYS,
  VPN_TIMELINE_MAX_ACCOUNTS,
  VPN_USAGE_AUDIT_MAX_DAYS,
  type VpnQueryService,
} from './query-service.js';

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
        description: `回傳 G1 指標(附上一期)、G2 目前在線人數、G3 每日趨勢、G4 同時在線、G5 星期 × 小時熱力圖、G8 來源地區、G9 成功 vs 失敗、G11 用戶端分布與資料完整度 meta;排除 unknown 連線,不含任何個人帳號或姓名。期間上限 ${VPN_QUERY_MAX_DAYS} 天(超過回 422,年度請看管理報告年報或匯出 Excel)。`,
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
      group?: string;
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
        description: `分頁查詢配對後的連線紀錄(pageSize 上限 ${VPN_PAGE_MAX}),支援依帳號、AD VPN 群組(GUID 或名稱)、主機名稱、地區、結束原因篩選與排序;AD 已同步時自動附上帳號所屬 VPN 群組與 AD 姓名 / 部門。`,
        'x-permission': 'netops.vpn-session.read',
        'x-audit-level': 'meta',
        'x-gherkin': [
          '場景: 網管分頁查詢 VPN 連線紀錄',
          '  假設 使用者持有 netops.vpn-session.read',
          '  當 呼叫 GET /api/netops/vpn/sessions?from=2026-12-01&to=2026-12-07&page=1&pageSize=20',
          '  則 回應 200 且格式為 { items, total, page, pageSize, adSynced, meta }',
        ].join('\n'),
        querystring: {
          type: 'object',
          required: ['from', 'to'],
          additionalProperties: false,
          properties: {
            from: DAY,
            to: DAY,
            account: { type: 'string', maxLength: 256 },
            group: { type: 'string', maxLength: 256, description: 'AD VPN 群組 GUID 或名稱(AO-4 V1)' },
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

  app.get<{ Querystring: { accounts?: string; group?: string; from: string; to: string } }>(
    '/v1/vpn/timeline',
    {
      schema: {
        operationId: 'netops.vpn.timeline',
        tags: ['VPN 使用紀錄'],
        summary: '查詢人員 VPN 在線時間軸(甘特圖)',
        description: `查詢最多 ${VPN_TIMELINE_MAX_ACCOUNTS} 位人員於指定期間每天的在線時段(依台灣日期切段);支援依 accounts 或 AD VPN 群組(group)選人(超過 ${VPN_TIMELINE_MAX_ACCOUNTS} 人依本期時數排序截取並標示 truncated);未指定時預設取期間內時數前 10 名。`,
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
            group: { type: 'string', maxLength: 256, description: '依 AD VPN 群組選人(AO-4 V5)' },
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
        description: `回傳 G9 每日成功 vs 失敗、G10 撞密碼來源 IP Top 10(含是否曾成功標記)與去識別化失敗事件分頁(不含帳號、error、description、auth 原文,僅回傳 reason 分類碼與是否非公司帳號);期間上限 ${VPN_QUERY_MAX_DAYS} 天;需帳號或原文請改呼 /v1/vpn/failure-details。`,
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
    };
  }>(
    '/v1/vpn/export.xlsx',
    {
      schema: {
        operationId: 'netops.vpn.export',
        tags: ['VPN 使用紀錄'],
        summary: '匯出 VPN 統計與連線明細 Excel(.xlsx)',
        description: `產生 4 張工作表(摘要、每人統計、每日統計/期間超過 62 天為每月統計、連線明細)的串流 Excel 檔案供人資留存;只接受 from / to 期間參數(確保摘要與明細口徑一致),所有儲存格為純文字並防護公式注入;期間上限 ${VPN_EXPORT_MAX_DAYS} 天、明細筆數上限 ${VPN_EXPORT_MAX_ROWS.toLocaleString()} 筆(超過皆回 422)。`,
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
        querystring: RANGE_QUERY,
      },
    },
    async (req, reply) => {
      const { filename, stream } = await svc.exportExcelStream(req.query);
      return reply
        .header('content-type', XLSX_MIME)
        .header('content-disposition', `attachment; filename="${filename}"`)
        .header('x-content-type-options', 'nosniff')
        .header('cache-control', 'no-store')
        .send(stream);
    },
  );

  app.get<{ Querystring: { from: string; to: string; domain?: string; inactiveDays?: number } }>(
    '/v1/vpn/groups',
    {
      schema: {
        operationId: 'netops.vpn.groups',
        tags: ['VPN 使用紀錄'],
        summary: '查詢 VPN 群組清單與期間使用統計(AO-4 V2)',
        description:
          '結合 AD 目錄快照與 PA 安全原則快照,回傳每個 VPN 群組的種類(base / access)、PA 目標系統與規則、成員數、期間活躍成員數、總時數、最後使用時間與 90 天未使用成員數;群組成員以目前快照為準,若 VPN 歷史不足門檻天數會於 historyInfo 明確標示。尚無 AD 快照回 424 NETOPS_AD_DIRECTORY_NOT_SYNCED。',
        'x-permission': 'netops.ad-object.read',
        'x-audit-level': 'meta',
        'x-gherkin': [
          '場景: 網管查詢 VPN 群組使用狀況',
          '  假設 已同步 AD 目錄快照且使用者持有 netops.ad-object.read',
          '  當 呼叫 GET /api/netops/vpn/groups?from=2026-12-01&to=2026-12-07',
          '  則 回應 200 且包含每個 VPN 群組的成員數、活躍人數、時數與 90 天未使用人數',
        ].join('\n'),
        querystring: {
          type: 'object',
          required: ['from', 'to'],
          additionalProperties: false,
          properties: {
            from: DAY,
            to: DAY,
            domain: { type: 'string', maxLength: 253 },
            inactiveDays: { type: 'integer', minimum: 30, maximum: 3650, default: 90 },
          },
        },
        response: { 200: looseObject('VPN 群組清單與使用統計') },
      },
    },
    async (req) => svc.groups(req.query),
  );

  app.get<{ Params: { guid: string }; Querystring: { from: string; to: string; inactiveDays?: number } }>(
    '/v1/vpn/groups/:guid/members',
    {
      schema: {
        operationId: 'netops.vpn.group-members',
        tags: ['VPN 使用紀錄'],
        summary: '查詢單一 VPN 群組成員明細與異動紀錄(AO-4 V2)',
        description:
          '列出指定 VPN 群組的所有有效使用者成員(含工號、姓名、部門、帳號狀態、最後 VPN 登入、期間時數與 90 天未使用標記),以及期間內 / 近 30 天群組成員加入與移出異動紀錄。',
        'x-permission': 'netops.ad-object.read',
        'x-audit-level': 'meta',
        'x-gherkin': [
          '場景: 網管檢視單一 VPN 群組成員明細',
          '  假設 已同步 AD 目錄快照且存在指定 VPN 群組',
          '  當 呼叫 GET /api/netops/vpn/groups/{guid}/members?from=2026-12-01&to=2026-12-07',
          '  則 回應 200 且包含 group、members 與 recentChanges',
        ].join('\n'),
        params: {
          type: 'object',
          required: ['guid'],
          properties: { guid: { type: 'string', minLength: 1, maxLength: 256 } },
        },
        querystring: {
          type: 'object',
          required: ['from', 'to'],
          additionalProperties: false,
          properties: {
            from: DAY,
            to: DAY,
            inactiveDays: { type: 'integer', minimum: 30, maximum: 3650, default: 90 },
          },
        },
        response: { 200: looseObject('單一 VPN 群組成員明細與異動') },
      },
    },
    async (req) => svc.groupMembers(req.params.guid, req.query),
  );

  app.get<{ Querystring: { from: string; to: string; domain?: string; inactiveDays?: number } }>(
    '/v1/vpn/permission-review',
    {
      schema: {
        operationId: 'netops.vpn.permission-review',
        tags: ['VPN 使用紀錄'],
        summary: '查詢 VPN 權限盤點異常清單(AO-4 V3 / AO-7 S1)',
        description:
          '比對 AD VPN 群組、VPN 連線紀錄與 SmartIT 端點清單,列出 6 項權限異常:① 停用 / 到期 / 離職 OU 帳號仍在 VPN 群組 ② VPN 群組成員逾 90 天未登入 ③ 成功登入但不在任何 VPN 群組或不在基本權限群組 ④ AD 找不到帳號(區分網域未納管與真的找不到) ⑤ 非台灣地區登入且屬高權限 VPN 群組 ⑥ 非 SmartIT 納管電腦連線(SmartIT 無法連線時僅標示 smartItAvailable=false,不影響 ①–⑤)。',
        'x-permission': 'netops.ad-object.read',
        'x-audit-level': 'meta',
        'x-gherkin': [
          '場景: 網管檢視 VPN 權限盤點異常清單',
          '  假設 已同步 AD 目錄快照且使用者持有 netops.ad-object.read',
          '  當 呼叫 GET /api/netops/vpn/permission-review?from=2026-12-01&to=2026-12-07',
          '  則 回應 200 且包含五大異常清單、摘要與未納管網域區分',
        ].join('\n'),
        querystring: {
          type: 'object',
          required: ['from', 'to'],
          additionalProperties: false,
          properties: {
            from: DAY,
            to: DAY,
            domain: { type: 'string', maxLength: 253 },
            inactiveDays: { type: 'integer', minimum: 30, maximum: 3650, default: 90 },
          },
        },
        response: { 200: looseObject('VPN 權限盤點異常清單與摘要') },
      },
    },
    async (req) => svc.permissionReview(req.query),
  );

  app.get<{ Querystring: { days?: number; domain?: string } }>(
    '/v1/vpn/usage-audit',
    {
      schema: {
        operationId: 'netops.vpn.usage-audit',
        tags: ['VPN 使用紀錄'],
        summary: '查詢 VPN 實際使用 vs 授權稽核(AO-6 V6)',
        description: `比對 ClickHouse 原始 TRAFFIC 表(from_zone = 'sslvpn',最長 ${VPN_USAGE_AUDIT_MAX_DAYS} 天)與 AD VPN 群組授權及 PA 安全規則:列出群組有授權但近 N 天未用到、啟用中的 VPN 規則從未命中、依 deny 規則被擋的 VPN 使用者;超過 ${VPN_USAGE_AUDIT_MAX_DAYS} 天回 422 NETOPS_VPN_RANGE_EXCEEDED,ClickHouse 無法連線或逾時回 503 NETOPS_CLICKHOUSE_UNAVAILABLE。`,
        'x-permission': 'netops.ad-object.read',
        'x-audit-level': 'meta',
        'x-timeout-ms': 30000,
        'x-gherkin': [
          '場景: 網管查詢近 30 天 VPN 實際使用與授權稽核',
          '  假設 已同步 AD 目錄快照與 PA 安全規則快照且使用者持有 netops.ad-object.read',
          '  當 呼叫 GET /api/netops/vpn/usage-audit?days=30',
          '  則 回應 200 並包含 unusedAuthorizedGroups、neverHitRules 與 deniedVpnUsers',
        ].join('\n'),
        querystring: {
          type: 'object',
          additionalProperties: false,
          properties: {
            days: { type: 'integer', minimum: 1, maximum: 365, default: VPN_USAGE_AUDIT_MAX_DAYS },
            domain: { type: 'string', maxLength: 253 },
          },
        },
        response: { 200: looseObject('VPN 實際使用 vs 授權稽核結果') },
      },
    },
    async (req) => svc.usageAudit(req.query),
  );

  app.get<{ Querystring: { domain?: string } }>(
    '/v1/vpn/consistency',
    {
      schema: {
        operationId: 'netops.vpn.consistency',
        tags: ['VPN 使用紀錄'],
        summary: '查詢 VPN 設定一致性檢查(AO-6 V7)',
        description:
          '比對 AD VPN 群組與 PA 安全規則、PA Group Mapping 快照:列出 AD 說明欄 IP 與 PA 規則目的不符、PA 規則已停用但對應群組仍有成員、AD VPN 群組有成員但無啟用 PA 規則、以及 PA Group Mapping 與 AD 群組差異。',
        'x-permission': 'netops.ad-object.read',
        'x-audit-level': 'meta',
        'x-gherkin': [
          '場景: 網管查詢 VPN 設定一致性檢查',
          '  假設 已同步 AD 目錄快照與 PA 安全規則快照且使用者持有 netops.ad-object.read',
          '  當 呼叫 GET /api/netops/vpn/consistency',
          '  則 回應 200 並包含 descPolicyMismatch、disabledRuleWithMembers、membersWithoutRules 與 groupMappingDiff',
        ].join('\n'),
        querystring: {
          type: 'object',
          additionalProperties: false,
          properties: {
            domain: { type: 'string', maxLength: 253 },
          },
        },
        response: { 200: looseObject('VPN 設定一致性檢查結果') },
      },
    },
    async (req) => svc.consistency(req.query),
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
