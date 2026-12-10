/**
 * SmartIT 端點稽核 API(P7 / P8 / P9;docs/GEMINI-PROMPT-SMARTIT-P1-P11.md §4):
 *   - 全部路由權限:netops.endpoint-audit.read(獨立權限,只給 netops-admin;K1)
 *   - 稽核等級一律 x-audit-level: meta(回應含個資姓名、部門,日誌不印內容)
 *   - P8 外傳檔案統計只出筆數與容量統計,API 與 CSV 絕不含檔名、網址、檔案路徑與備份路徑(K2)
 */
import type { FastifyPluginAsync } from 'fastify';
import { toCsv } from '../../shared/csv.js';
import { looseObject } from '../../shared/schemas.js';
import type { EndpointAuditService } from './audit-service.js';
import { SOFTWARE_CHANGE_TYPES, USB_CHANGE_TYPES, type UsbPolicyKind } from './audit-utils.js';

const TAG = ['端點稽核'];

const USB_POLICY_LABEL: Record<UsbPolicyKind, string> = {
  readonly: '唯讀(R)',
  deny: '禁止(Y)',
  allow: '允許(N)',
  unknown: '—',
};

const DATE_PROPS = {
  from: { type: 'string', maxLength: 10 },
  to: { type: 'string', maxLength: 10 },
} as const;

const PAGE_PROPS = {
  page: { type: 'integer', minimum: 1, default: 1 },
  pageSize: { type: 'integer', minimum: 1, maximum: 100, default: 50 },
} as const;

const endpointAuditRoutes: FastifyPluginAsync<{ svc: EndpointAuditService }> = async (app, { svc }) => {
  app.get<{ Querystring: { from?: string; to?: string; changeType?: string; q?: string; page?: number; pageSize?: number } }>(
    '/v1/endpoint-audit/usb',
    {
      schema: {
        operationId: 'netops.endpoint-audit.usb',
        summary: '查詢端點 USB / 周邊異動稽核',
        description:
          '查 SmartIT system_change(跨 30 天自動 UNION ALL _history)的 USB / Portable 裝置事件，期間預設近 7 天、最長 90 天。回傳指標卡、分頁明細(含 USB 政策 deny_external)、電腦與使用者排行。不使用已停滯的 violation_log。',
        tags: TAG,
        'x-permission': 'netops.endpoint-audit.read',
        'x-timeout-ms': 60000,
        'x-audit-level': 'meta',
        'x-gherkin': [
          '場景: 查詢 USB 稽核明細與排行',
          '  假如 使用者擁有 netops.endpoint-audit.read',
          '  當 呼叫 GET /api/netops/endpoint-audit/usb?from=2026-12-01&to=2026-12-08',
          '  那麼 回應 200 且含 cards、items、topComputers、topUsers',
        ].join('\n'),
        querystring: {
          type: 'object',
          additionalProperties: false,
          properties: {
            ...DATE_PROPS,
            changeType: { type: 'string', enum: ['', ...USB_CHANGE_TYPES] },
            q: { type: 'string', maxLength: 100 },
            ...PAGE_PROPS,
          },
        },
        response: { 200: looseObject('{ from, to, includeHistory, cards, items, total, page, pageSize, topComputers, topUsers }') },
      },
    },
    async (req) => svc.usb(req.query),
  );

  app.get<{ Querystring: { from?: string; to?: string; changeType?: string; q?: string } }>(
    '/v1/endpoint-audit/usb/export',
    {
      schema: {
        operationId: 'netops.endpoint-audit.usb-export',
        summary: '匯出端點 USB / 周邊異動稽核(CSV)',
        description: '依期間與條件匯出 USB / Portable 異動明細(UTF-8 含 BOM)，最多 10,000 筆；超過上限回 422 NETOPS_EXPORT_TOO_LARGE（不靜默截斷）。內容含個資。',
        tags: TAG,
        produces: ['text/csv'],
        'x-permission': 'netops.endpoint-audit.read',
        'x-timeout-ms': 60000,
        'x-audit-level': 'meta',
        'x-gherkin': [
          '場景: 匯出 USB 稽核 CSV',
          '  假如 使用者擁有 netops.endpoint-audit.read',
          '  當 呼叫 GET /api/netops/endpoint-audit/usb/export',
          '  那麼 回應 200 且 content-type 為 text/csv',
          '',
          '場景: 匯出筆數超過 10,000 筆上限',
          '  假如 使用者擁有 netops.endpoint-audit.read',
          '  當 符合條件的 USB 異動紀錄超過 10,000 筆',
          '  那麼 回應 422 NETOPS_EXPORT_TOO_LARGE',
        ].join('\n'),
        querystring: {
          type: 'object',
          additionalProperties: false,
          properties: {
            ...DATE_PROPS,
            changeType: { type: 'string', enum: ['', ...USB_CHANGE_TYPES] },
            q: { type: 'string', maxLength: 100 },
          },
        },
      },
    },
    async (req, reply) => {
      const { from, to, items } = await svc.usbExport(req.query);
      const cols = ['時間', '電腦名稱', '使用者帳號', '姓名', '部門', '類型', '裝置名稱', '序號(volserial)', 'USB政策'];
      const rows = items.map((i) => [
        i.time ?? '',
        i.computerName,
        i.user.account ?? '',
        i.user.name ?? '',
        i.user.department ?? '',
        i.changeType,
        i.deviceName ?? '',
        i.volSerial ?? '',
        USB_POLICY_LABEL[i.usbPolicy],
      ]);
      const name = `endpoint-audit-usb-${from}_${to}.csv`;
      return reply
        .header('content-disposition', `attachment; filename*=UTF-8''${encodeURIComponent(name)}`)
        .header('x-content-type-options', 'nosniff')
        .header('cache-control', 'no-store')
        .header('content-type', 'text/csv; charset=utf-8')
        .send(toCsv(cols, rows));
    },
  );

  app.get<{ Querystring: { from?: string; to?: string; changeType?: string; q?: string; page?: number; pageSize?: number } }>(
    '/v1/endpoint-audit/software-changes',
    {
      schema: {
        operationId: 'netops.endpoint-audit.software-changes',
        summary: '查詢端點軟體安裝 / 移除異動稽核',
        description:
          '查 SmartIT software_change(跨 30 天 UNION ALL _history)的安裝與移除紀錄，期間最長 90 天。支援軟體名稱關鍵字篩選，並回傳去尾端版本號彙總之 Top 20 安裝排行。',
        tags: TAG,
        'x-permission': 'netops.endpoint-audit.read',
        'x-timeout-ms': 60000,
        'x-audit-level': 'meta',
        'x-gherkin': [
          '場景: 查詢軟體異動明細與 Top 20 安裝排行',
          '  假如 使用者擁有 netops.endpoint-audit.read',
          '  當 呼叫 GET /api/netops/endpoint-audit/software-changes',
          '  那麼 回應 200 且含 cards、items、topInstalled',
        ].join('\n'),
        querystring: {
          type: 'object',
          additionalProperties: false,
          properties: {
            ...DATE_PROPS,
            changeType: { type: 'string', enum: ['', ...SOFTWARE_CHANGE_TYPES] },
            q: { type: 'string', maxLength: 100 },
            ...PAGE_PROPS,
          },
        },
        response: { 200: looseObject('{ from, to, includeHistory, cards, items, total, page, pageSize, topInstalled }') },
      },
    },
    async (req) => svc.softwareChanges(req.query),
  );

  app.get<{ Querystring: { from?: string; to?: string; changeType?: string; q?: string } }>(
    '/v1/endpoint-audit/software-changes/export',
    {
      schema: {
        operationId: 'netops.endpoint-audit.software-changes-export',
        summary: '匯出端點軟體異動稽核(CSV)',
        description: '依期間與關鍵字匯出軟體安裝 / 移除明細(UTF-8 含 BOM)，最多 10,000 筆；超過上限回 422 NETOPS_EXPORT_TOO_LARGE（不靜默截斷）。內容含個資。',
        tags: TAG,
        produces: ['text/csv'],
        'x-permission': 'netops.endpoint-audit.read',
        'x-timeout-ms': 60000,
        'x-audit-level': 'meta',
        'x-gherkin': [
          '場景: 匯出軟體異動 CSV',
          '  假如 使用者擁有 netops.endpoint-audit.read',
          '  當 呼叫 GET /api/netops/endpoint-audit/software-changes/export',
          '  那麼 回應 200 且 content-type 為 text/csv',
          '',
          '場景: 匯出筆數超過 10,000 筆上限',
          '  假如 使用者擁有 netops.endpoint-audit.read',
          '  當 符合條件的軟體異動紀錄超過 10,000 筆',
          '  那麼 回應 422 NETOPS_EXPORT_TOO_LARGE',
        ].join('\n'),
        querystring: {
          type: 'object',
          additionalProperties: false,
          properties: {
            ...DATE_PROPS,
            changeType: { type: 'string', enum: ['', ...SOFTWARE_CHANGE_TYPES] },
            q: { type: 'string', maxLength: 100 },
          },
        },
      },
    },
    async (req, reply) => {
      const { from, to, items } = await svc.softwareChangesExport(req.query);
      const cols = ['時間', '電腦名稱', '使用者帳號', '姓名', '部門', '動作', '軟體名稱', '發行者'];
      const rows = items.map((i) => [
        i.time ?? '',
        i.computerName,
        i.user.account ?? '',
        i.user.name ?? '',
        i.user.department ?? '',
        i.action === 'remove' ? '移除' : '安裝',
        i.softwareName,
        i.publisher ?? '',
      ]);
      const name = `endpoint-audit-software-${from}_${to}.csv`;
      return reply
        .header('content-disposition', `attachment; filename*=UTF-8''${encodeURIComponent(name)}`)
        .header('x-content-type-options', 'nosniff')
        .header('cache-control', 'no-store')
        .header('content-type', 'text/csv; charset=utf-8')
        .send(toCsv(cols, rows));
    },
  );

  app.get<{ Querystring: { from?: string; to?: string; sort?: 'bytes' | 'count' } }>(
    '/v1/endpoint-audit/uploads',
    {
      schema: {
        operationId: 'netops.endpoint-audit.uploads',
        summary: '查詢外傳檔案統計排行(IM + 網頁上傳)',
        description:
          '依 K2 規範僅輸出外傳筆數、總容量、每日趨勢(IM vs 網頁)、通道統計與依人 / 依電腦 Top 50 排行(含單日大量門檻標示)；絕不查詢也不回傳檔名、網址、檔案路徑或備份路徑。',
        tags: TAG,
        'x-permission': 'netops.endpoint-audit.read',
        'x-timeout-ms': 60000,
        'x-audit-level': 'meta',
        'x-gherkin': [
          '場景: 查詢外傳檔案統計與排行',
          '  假如 使用者擁有 netops.endpoint-audit.read',
          '  當 呼叫 GET /api/netops/endpoint-audit/uploads?sort=bytes',
          '  那麼 回應 200 且僅含統計排行欄位，不含檔名或網址',
        ].join('\n'),
        querystring: {
          type: 'object',
          additionalProperties: false,
          properties: {
            ...DATE_PROPS,
            sort: { type: 'string', enum: ['bytes', 'count'], default: 'bytes' },
          },
        },
        response: { 200: looseObject('{ from, to, includeHistory, bulkThresholdMb, cards, dailyTrend, channels, topUsers, topComputers }') },
      },
    },
    async (req) => svc.uploads(req.query),
  );

  app.get<{ Querystring: { from?: string; to?: string; sort?: 'bytes' | 'count'; scope?: 'users' | 'computers' | 'daily' } }>(
    '/v1/endpoint-audit/uploads/export',
    {
      schema: {
        operationId: 'netops.endpoint-audit.uploads-export',
        summary: '匯出外傳檔案統計排行(CSV)',
        description: '依 scope(users / computers / daily)匯出外傳檔案統計 CSV(UTF-8 含 BOM)，僅含統計數據，絕不含檔名、網址或檔案路徑。',
        tags: TAG,
        produces: ['text/csv'],
        'x-permission': 'netops.endpoint-audit.read',
        'x-timeout-ms': 60000,
        'x-audit-level': 'meta',
        'x-gherkin': [
          '場景: 匯出外傳檔案統計 CSV',
          '  假如 使用者擁有 netops.endpoint-audit.read',
          '  當 呼叫 GET /api/netops/endpoint-audit/uploads/export?scope=users',
          '  那麼 回應 200 且僅含統計欄位',
        ].join('\n'),
        querystring: {
          type: 'object',
          additionalProperties: false,
          properties: {
            ...DATE_PROPS,
            sort: { type: 'string', enum: ['bytes', 'count'], default: 'bytes' },
            scope: { type: 'string', enum: ['users', 'computers', 'daily'], default: 'users' },
          },
        },
      },
    },
    async (req, reply) => {
      const data = await svc.uploads(req.query);
      const scope = req.query.scope ?? 'users';
      const mb = (b: number) => (b / (1024 * 1024)).toFixed(2);
      let cols: string[];
      let rows: (string | number)[][];
      if (scope === 'computers') {
        cols = ['電腦名稱', '總筆數', 'IM筆數', '網頁筆數', '總容量(MB)', '最大單日(MB)', '最大單日日期', '單日大量天數', '單日大量'];
        rows = data.topComputers.map((c) => [c.computerName, c.count, c.imCount, c.webCount, mb(c.bytes), mb(c.maxDayBytes), c.maxDay ?? '', c.bulkDays, c.isBulk ? '是' : '']);
      } else if (scope === 'daily') {
        cols = ['日期', 'IM筆數', 'IM容量(MB)', '網頁筆數', '網頁容量(MB)', '總筆數', '總容量(MB)'];
        rows = data.dailyTrend.map((d) => [d.day, d.imCount, mb(d.imBytes), d.webCount, mb(d.webBytes), d.totalCount, mb(d.totalBytes)]);
      } else {
        cols = ['使用者帳號', '姓名', '部門', '總筆數', 'IM筆數', '網頁筆數', '總容量(MB)', '最大單日(MB)', '最大單日日期', '單日大量天數', '單日大量'];
        rows = data.topUsers.map((u) => [u.account, u.name ?? '', u.department ?? '', u.count, u.imCount, u.webCount, mb(u.bytes), mb(u.maxDayBytes), u.maxDay ?? '', u.bulkDays, u.isBulk ? '是' : '']);
      }
      const name = `endpoint-audit-uploads-${scope}-${data.from}_${data.to}.csv`;
      return reply
        .header('content-disposition', `attachment; filename*=UTF-8''${encodeURIComponent(name)}`)
        .header('x-content-type-options', 'nosniff')
        .header('cache-control', 'no-store')
        .header('content-type', 'text/csv; charset=utf-8')
        .send(toCsv(cols, rows));
    },
  );

  app.get<{ Querystring: { q?: string; page?: number; pageSize?: number; refresh?: boolean } }>(
    '/v1/endpoint-audit/licenses',
    {
      schema: {
        operationId: 'netops.endpoint-audit.licenses',
        summary: '查詢軟體授權與未歸類軟體盤點',
        description:
          '回傳已歸類虛擬軟體(含授權類型、安裝台數、已指派授權數、授權數；授權數為 0 或空標示未維護且不判超用)與未歸類軟體分頁清單(獨立快取 15 分鐘)；refresh=true 在 60 秒冷卻內回 429 NETOPS_ENDPOINT_TOO_SOON(details.retryAfter 秒)。',
        tags: TAG,
        'x-permission': 'netops.endpoint-audit.read',
        'x-timeout-ms': 60000,
        'x-audit-level': 'meta',
        'x-gherkin': [
          '場景: 查詢軟體授權與未歸類軟體',
          '  假如 使用者擁有 netops.endpoint-audit.read',
          '  當 呼叫 GET /api/netops/endpoint-audit/licenses',
          '  那麼 回應 200 且含 authorized 與 uncategorized',
          '',
          '場景: 冷卻期間內強制重整授權快照',
          '  假如 距離上次讀取授權快照未滿 60 秒',
          '  當 呼叫 GET /api/netops/endpoint-audit/licenses?refresh=true',
          '  那麼 回應 429 NETOPS_ENDPOINT_TOO_SOON 且 details.retryAfter 為剩餘秒數',
        ].join('\n'),
        querystring: {
          type: 'object',
          additionalProperties: false,
          properties: {
            q: { type: 'string', maxLength: 100 },
            ...PAGE_PROPS,
            refresh: { type: 'boolean' },
          },
        },
        response: { 200: looseObject('{ generatedAt, authorized, uncategorized }') },
      },
    },
    async (req) => svc.licenses(req.query),
  );

  app.get<{ Querystring: { kind: 'authorized' | 'uncategorized'; key: string } }>(
    '/v1/endpoint-audit/licenses/computers',
    {
      schema: {
        operationId: 'netops.endpoint-audit.license-computers',
        summary: '查詢安裝指定軟體的電腦清單',
        description: '依 kind(authorized 虛擬軟體鍵值 / uncategorized 軟體名稱)查詢目前有效電腦(isdelete = 0)的安裝明細(電腦、使用者、版本、安裝日)。',
        tags: TAG,
        'x-permission': 'netops.endpoint-audit.read',
        'x-timeout-ms': 60000,
        'x-audit-level': 'meta',
        'x-gherkin': [
          '場景: 查詢安裝某軟體的電腦清單',
          '  假如 使用者擁有 netops.endpoint-audit.read',
          '  當 呼叫 GET /api/netops/endpoint-audit/licenses/computers?kind=authorized&key=vs-1',
          '  那麼 回應 200 且含 items',
        ].join('\n'),
        querystring: {
          type: 'object',
          additionalProperties: false,
          required: ['kind', 'key'],
          properties: {
            kind: { type: 'string', enum: ['authorized', 'uncategorized'] },
            key: { type: 'string', minLength: 1, maxLength: 300 },
          },
        },
        response: { 200: looseObject('{ items }') },
      },
    },
    async (req) => svc.softwareComputers(req.query),
  );
};

export default endpointAuditRoutes;
