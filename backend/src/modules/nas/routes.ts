/**
 * 群暉 NAS Syslog API 路由(NS-8;docs/NAS-SYSLOG-PLAN.md §6.2、NQ8):
 *   GET    /v1/nas/status                netops.nas.read             接收狀態與 ingest 心跳(不含帳號)
 *   GET    /v1/nas/overview              netops.nas.read             KPI、趨勢、Top 10 發現計數(不含帳號)
 *   GET    /v1/nas/heatmap               netops.nas.read             熱力圖(格式同 /pa/heatmap、/ad/heatmap;僅計數)
 *   GET    /v1/nas/events                netops.nas-log.read (meta)  驗證 / 組態 / 備份 / 系統事件(分頁 ≤ 100)
 *   GET    /v1/nas/file-ops              netops.nas-log.read (meta)  檔案操作明細(分頁 ≤ 100)
 *   GET    /v1/nas/file-activities       netops.nas-log.read (meta)  5 分鐘檔案彙總排行(分頁 ≤ 100)
 *   GET    /v1/nas/events/export         netops.nas-log.read (meta)  CSV 匯出(公式防護、超過轉工作模式 D6)
 *   GET    /v1/nas/events/exports/:id    netops.nas-log.read (meta)  查詢 / 下載匯出工作(僅建立者可查)
 *   DELETE /v1/nas/events/exports/:id    netops.nas-log.read         取消匯出工作(冪等 204)
 *   GET    /v1/nas/findings              netops.nas-log.read (meta)  §5 規則發現(查詢時計算 NQ6)
 *   GET    /v1/nas/findings/:key         netops.nas-log.read (meta)  單筆發現證據
 *   GET    /v1/nas/settings              netops.nas-log.read         設定、五類清單狀態、規則目錄與歷史
 *   PUT    /v1/nas/settings              netops.nas-settings.write (body) 更新設定(version 409)
 */
import type { FastifyPluginAsync } from 'fastify';
import { AppError } from '../../errors.js';
import { ownerOf } from '../../infra/jobs/index.js';
import { DAY, looseObject, NO_CONTENT, TIME } from '../../shared/schemas.js';
import type { NasFindingSeverity, NasRuleCategory } from './rules.js';
import {
  NAS_EXPORT_MAX_ROWS,
  NAS_FINDINGS_MAX_HOURS,
  NAS_HEAT_GRANULARITIES,
  NAS_HEAT_METRICS,
  NAS_INSIGHT_TABS,
  NAS_WEEK_DEFAULT,
  NAS_WEEK_MAX,
  type NasHeatGranularity,
  type NasHeatMetric,
  type NasInsightTab,
  type NasService,
} from './service.js';

const TAGS = ['群暉 NAS'];
const SETTINGS_BODY_LIMIT = 256 * 1024;
const text = (max: number) => ({ type: 'string', maxLength: max, pattern: '^[^\\u0000-\\u001f]*$' });
const IP_FILTER = { type: 'string', maxLength: 64, pattern: '^[0-9a-fA-F:.]*$' } as const;
const ID_PARAM = { type: 'object', required: ['id'], properties: { id: { type: 'string', format: 'uuid' } } } as const;

const nasRoutes: FastifyPluginAsync<{ svc: NasService }> = async (app, { svc }) => {
  app.addHook('onClose', async () => svc.close());

  const actorOf = (identity: { emp?: string; name?: string } | null) => {
    const emp = (identity?.emp?.trim() ?? '').slice(0, 20);
    const name = (identity?.name?.trim() ?? '').slice(0, 50);
    if (!emp) throw new AppError(403, 'NETOPS_NAS_SETTINGS_AUTHOR_UNKNOWN', '無法識別操作者工號，禁止修改 NAS 設定');
    return { emp, name: name || emp };
  };

  app.get(
    '/v1/nas/status',
    {
      schema: {
        operationId: 'netops.nas-status.get',
        summary: '查詢 NAS Syslog 接收與寫入狀態',
        description:
          '回傳群暉 NAS Syslog 接收端各白名單主機狀態（最後收到時間、靜默分鐘數、累計筆數、丟棄與連線數）、全域丟棄計數、正式區轉送統計與 netops-ingest 寫入心跳（落後告警、遺漏區間、冷歸檔狀態）與維護中開關。不含帳號、Redis 鍵名與實體路徑。',
        tags: TAGS,
        'x-permission': 'netops.nas.read',
        'x-gherkin': [
          '場景: 查詢 NAS 接收狀態',
          '  假如 使用者擁有 netops.nas.read',
          '  當 呼叫 GET /api/netops/nas/status',
          '  那麼 回應 200',
          '  而且 回應含 hosts、ingest、maintenance 且不含任何帳號資訊',
        ].join('\n'),
        response: { 200: looseObject('{ generatedAt, redisAvailable, maintenance, hosts, globalDropped, mirror, ingest }') },
      },
    },
    async () => svc.status(),
  );

  app.get<{ Querystring: { hours?: number } }>(
    '/v1/nas/overview',
    {
      schema: {
        operationId: 'netops.nas-overview.get',
        summary: '查詢 NAS 總覽 KPI 與趨勢',
        description:
          '回傳期間內（預設最近 24 小時，最多 168 小時）NAS 彙總 KPI（登入失敗、自動封鎖、管理員登入、組態異動、備份異常、檔案刪除 / 改名 / 寫入 / 讀取筆數）、每小時趨勢、最新發現 Top 10（僅規則代碼與嚴重度計數，不含帳號與 IP）與五類清單設定狀態。ClickHouse 失敗回 503 NETOPS_CLICKHOUSE_UNAVAILABLE。',
        tags: TAGS,
        'x-permission': 'netops.nas.read',
        'x-gherkin': [
          '場景: 查詢 NAS 總覽',
          '  假如 使用者擁有 netops.nas.read',
          '  當 呼叫 GET /api/netops/nas/overview?hours=24',
          '  那麼 回應 200',
          '  而且 回應含 kpi、trend、topFindings、statusSummary 且不含帳號或路徑',
        ].join('\n'),
        querystring: {
          type: 'object',
          additionalProperties: false,
          properties: {
            hours: { type: 'integer', minimum: 1, maximum: NAS_FINDINGS_MAX_HOURS, default: 24 },
          },
        },
        response: { 200: looseObject('{ generatedAt, from, to, kpi, byCategory, trend, topFindings, statusSummary, listStatus, coverage }') },
      },
    },
    async (req) => svc.overview(req.query),
  );

  app.get<{ Querystring: { granularity: NasHeatGranularity; metric?: NasHeatMetric; date?: string; weeks?: number } }>(
    '/v1/nas/heatmap',
    {
      schema: {
        operationId: 'netops.nas-heatmap.get',
        summary: '查詢 NAS 活動熱力圖',
        description:
          '回傳 NAS 活動熱力圖（格式同 PA / AD 熱力圖）：year（53 週 × 7 天）、month（每小時）、day（每 5 分鐘，只保留 1 年，超過回 422 NETOPS_HEATMAP_OUT_OF_RETENTION）、week（星期 × 小時）。metric 支援 all / auth / file / config / backup / delete / rename。僅回傳計數，不含帳號與 IP（viewer 可看）。ClickHouse 失敗回 503 NETOPS_CLICKHOUSE_UNAVAILABLE。',
        tags: TAGS,
        'x-permission': 'netops.nas.read',
        'x-gherkin': [
          '場景: 查詢 NAS 月視圖熱力圖',
          '  假如 使用者擁有 netops.nas.read',
          '  當 呼叫 GET /api/netops/nas/heatmap?granularity=month&metric=all',
          '  那麼 回應 200',
          '  而且 bucketSeconds 為 3600 且每格僅含計數 tip',
          '',
          '場景: 日視圖超過 1 年',
          '  當 呼叫 GET /api/netops/nas/heatmap?granularity=day 帶 366 天前的 date',
          '  那麼 回應 422 NETOPS_HEATMAP_OUT_OF_RETENTION',
        ].join('\n'),
        querystring: {
          type: 'object',
          required: ['granularity'],
          additionalProperties: false,
          properties: {
            granularity: { type: 'string', enum: [...NAS_HEAT_GRANULARITIES] },
            metric: { type: 'string', enum: [...NAS_HEAT_METRICS], default: 'all' },
            date: DAY,
            weeks: { type: 'integer', minimum: 1, maximum: NAS_WEEK_MAX, default: NAS_WEEK_DEFAULT },
          },
        },
        response: { 200: looseObject('{ granularity, metric, date, from, to, coverage, levels, cells, generatedAt }') },
      },
    },
    async (req) => svc.heatmap(req.query),
  );

  app.get<{
    Querystring: {
      from?: string;
      to?: string;
      host?: string;
      category?: string;
      action?: string;
      protocol?: string;
      account?: string;
      ip?: string;
      target?: string;
      result?: string;
      q?: string;
      page?: number;
      pageSize?: number;
    };
  }>(
    '/v1/nas/events',
    {
      schema: {
        operationId: 'netops.nas-events.list',
        summary: '查詢 NAS 驗證 / 組態 / 備份 / 系統事件明細',
        description:
          '分頁查詢 netops.nas_events（pageSize 上限 100），支援時間、主機、分類、動作、協定、帳號、來源 IP、對象、結果與關鍵字篩選。含帳號與來源 IP 個資，僅限 netops-admin（netops.nas-log.read），稽核 meta；每列預留選填 correlation（NS-10 填入）、dataComplete、incompleteReasons。ClickHouse 失敗回 503 NETOPS_CLICKHOUSE_UNAVAILABLE。',
        tags: TAGS,
        'x-permission': 'netops.nas-log.read',
        'x-audit-level': 'meta',
        'x-gherkin': [
          '場景: 分頁查詢 NAS 事件明細',
          '  假如 使用者擁有 netops.nas-log.read',
          '  當 呼叫 GET /api/netops/nas/events?category=auth&page=1&pageSize=20',
          '  那麼 回應 200',
          '  而且 回應含 items、total、page、pageSize、dataComplete',
        ].join('\n'),
        querystring: {
          type: 'object',
          additionalProperties: false,
          properties: {
            from: TIME,
            to: TIME,
            host: text(64),
            category: { type: 'string', enum: ['auth', 'config', 'backup', 'system', 'other'] },
            action: text(64),
            protocol: text(32),
            account: text(128),
            ip: IP_FILTER,
            target: text(128),
            result: { type: 'string', enum: ['success', 'failure'] },
            q: text(100),
            page: { type: 'integer', minimum: 1, default: 1 },
            pageSize: { type: 'integer', minimum: 1, maximum: 100, default: 50 },
          },
        },
        response: { 200: looseObject('{ items, total, page, pageSize, from, to, retentionDays, dataComplete, incompleteReasons }') },
      },
    },
    async (req) => svc.listEvents(req.query),
  );

  app.get<{
    Querystring: {
      from?: string;
      to?: string;
      host?: string;
      action?: string;
      account?: string;
      ip?: string;
      share?: string;
      sensitive?: number;
      ext?: string;
      q?: string;
      page?: number;
      pageSize?: number;
    };
  }>(
    '/v1/nas/file-ops',
    {
      schema: {
        operationId: 'netops.nas-file-ops.list',
        summary: '查詢 NAS 檔案操作明細',
        description:
          '分頁查詢 netops.nas_file_ops（測試區保留 2 天、正式區 30 天；pageSize 上限 100），支援時間、主機、動作、帳號、來源 IP、共用資料夾、是否敏感（sensitive=1 含 S2 移入敏感資料夾）、副檔名與關鍵字篩選。含路徑與帳號個資，僅限 netops.nas-log.read，稽核 meta。ClickHouse 失敗回 503 NETOPS_CLICKHOUSE_UNAVAILABLE。',
        tags: TAGS,
        'x-permission': 'netops.nas-log.read',
        'x-audit-level': 'meta',
        'x-gherkin': [
          '場景: 分頁查詢 NAS 檔案操作明細',
          '  假如 使用者擁有 netops.nas-log.read',
          '  當 呼叫 GET /api/netops/nas/file-ops?action=delete&page=1&pageSize=20',
          '  那麼 回應 200',
          '  而且 回應含 items、total、page、pageSize、retentionDays',
        ].join('\n'),
        querystring: {
          type: 'object',
          additionalProperties: false,
          properties: {
            from: TIME,
            to: TIME,
            host: text(64),
            action: { type: 'string', enum: ['delete', 'rename', 'move', 'write', 'create', 'read', 'other'] },
            account: text(128),
            ip: IP_FILTER,
            share: text(128),
            sensitive: { type: 'integer', enum: [0, 1] },
            ext: text(16),
            q: text(100),
            page: { type: 'integer', minimum: 1, default: 1 },
            pageSize: { type: 'integer', minimum: 1, maximum: 100, default: 50 },
          },
        },
        response: { 200: looseObject('{ items, total, page, pageSize, from, to, retentionDays, dataComplete, incompleteReasons }') },
      },
    },
    async (req) => svc.listFileOps(req.query),
  );

  app.get<{
    Querystring: {
      from?: string;
      to?: string;
      host?: string;
      account?: string;
      ip?: string;
      share?: string;
      action?: string;
      sort?: 'count' | 'uniqPaths' | 'extChanged';
      page?: number;
      pageSize?: number;
    };
  }>(
    '/v1/nas/file-activities',
    {
      schema: {
        operationId: 'netops.nas-file-activities.list',
        summary: '查詢 NAS 檔案操作彙總排行',
        description:
          '由 netops.nas_file_5m 彙總每帳號 × 來源 IP × 共用資料夾 × 動作之操作次數、不同檔案數、不同資料夾數、改副檔名次數與 Top 副檔名（涵蓋全部操作含非敏感 Read），分頁上限 100。稽核 meta；ClickHouse 失敗回 503 NETOPS_CLICKHOUSE_UNAVAILABLE。',
        tags: TAGS,
        'x-permission': 'netops.nas-log.read',
        'x-audit-level': 'meta',
        'x-gherkin': [
          '場景: 查詢 NAS 檔案操作彙總排行',
          '  假如 使用者擁有 netops.nas-log.read',
          '  當 呼叫 GET /api/netops/nas/file-activities?sort=count&page=1&pageSize=20',
          '  那麼 回應 200',
          '  而且 回應含 items、total、page、pageSize',
        ].join('\n'),
        querystring: {
          type: 'object',
          additionalProperties: false,
          properties: {
            from: TIME,
            to: TIME,
            host: text(64),
            account: text(128),
            ip: IP_FILTER,
            share: text(128),
            action: { type: 'string', enum: ['delete', 'rename', 'move', 'write', 'create', 'read', 'other'] },
            sort: { type: 'string', enum: ['count', 'uniqPaths', 'extChanged'], default: 'count' },
            page: { type: 'integer', minimum: 1, default: 1 },
            pageSize: { type: 'integer', minimum: 1, maximum: 100, default: 50 },
          },
        },
        response: { 200: looseObject('{ items, total, page, pageSize, from, to, dataComplete, incompleteReasons }') },
      },
    },
    async (req) => svc.listFileActivities(req.query),
  );

  app.get<{
    Querystring: {
      dataset?: 'events' | 'file-ops';
      from?: string;
      to?: string;
      host?: string;
      category?: string;
      action?: string;
      protocol?: string;
      account?: string;
      ip?: string;
      target?: string;
      result?: string;
      share?: string;
      sensitive?: number;
      ext?: string;
      q?: string;
    };
  }>(
    '/v1/nas/events/export',
    {
      schema: {
        operationId: 'netops.nas-events.export',
        summary: '匯出 NAS 事件或檔案操作明細（CSV）',
        description:
          `依篩選條件匯出 UTF-8 含 BOM 之 CSV（對 = + - @ 等字元開頭欄位自動加前置單引號防公式注入）。dataset 預設 events（可選 file-ops）。硬上限 ${NAS_EXPORT_MAX_ROWS} 筆（超過回 422 NETOPS_EXPORT_TOO_LARGE）；超過同步門檻或執行逾時自動轉背景工作回 202（D6，改由 GET /nas/events/exports/{id} 輪詢下載，僅建立者可查）。稽核 meta。`,
        tags: TAGS,
        produces: ['text/csv', 'application/json'],
        'x-permission': 'netops.nas-log.read',
        'x-audit-level': 'meta',
        'x-gherkin': [
          '場景: 同步匯出 NAS 事件 CSV',
          '  假如 使用者擁有 netops.nas-log.read',
          '  當 呼叫 GET /api/netops/nas/events/export?dataset=events',
          '  那麼 回應 200 且 content-type 為 text/csv',
          '',
          '場景: 超過上限拒絕匯出',
          `  假如 符合條件超過 ${NAS_EXPORT_MAX_ROWS} 筆`,
          '  當 呼叫 GET /api/netops/nas/events/export',
          '  那麼 回應 422 NETOPS_EXPORT_TOO_LARGE',
        ].join('\n'),
        querystring: {
          type: 'object',
          additionalProperties: false,
          properties: {
            dataset: { type: 'string', enum: ['events', 'file-ops'], default: 'events' },
            from: TIME,
            to: TIME,
            host: text(64),
            category: { type: 'string', enum: ['auth', 'config', 'backup', 'system', 'other'] },
            action: text(64),
            protocol: text(32),
            account: text(128),
            ip: IP_FILTER,
            target: text(128),
            result: { type: 'string', enum: ['success', 'failure'] },
            share: text(128),
            sensitive: { type: 'integer', enum: [0, 1] },
            ext: text(16),
            q: text(100),
          },
        },
        response: {
          202: looseObject('工作狀態(D6)'),
        },
      },
    },
    async (req, reply) => {
      const out = await svc.exportEvents(ownerOf(req.identity), req.query);
      if (out.status === 202) return reply.status(202).send(out.job);
      return reply
        .header('content-disposition', `attachment; filename*=UTF-8''${encodeURIComponent(out.result.filename)}`)
        .header('x-content-type-options', 'nosniff')
        .header('cache-control', 'no-store')
        .header('content-type', 'text/csv; charset=utf-8')
        .send(out.result.csv);
    },
  );

  app.get<{ Params: { id: string }; Querystring: { download?: boolean } }>(
    '/v1/nas/events/exports/:id',
    {
      schema: {
        operationId: 'netops.nas-events.export-job-get',
        summary: '查詢或下載 NAS 匯出工作',
        description:
          '查詢自己的 NAS CSV 匯出背景工作狀態；完成後帶 download=true 直接回傳 text/csv。別人的工作或已逾期回 404 NETOPS_JOB_NOT_FOUND。稽核 meta。',
        tags: TAGS,
        'x-permission': 'netops.nas-log.read',
        'x-audit-level': 'meta',
        'x-gherkin': [
          '場景: 查詢別人的匯出工作',
          '  當 另一位使用者呼叫 GET /api/netops/nas/events/exports/{id}',
          '  那麼 回應 404 NETOPS_JOB_NOT_FOUND',
        ].join('\n'),
        params: ID_PARAM,
        querystring: {
          type: 'object',
          additionalProperties: false,
          properties: {
            download: { type: 'boolean', default: false },
          },
        },
        response: { 200: looseObject('匯出工作狀態或 CSV') },
      },
    },
    async (req, reply) => {
      const job = svc.exportJob(req.params.id, ownerOf(req.identity));
      if (req.query.download && job.status === 'done' && job.result) {
        return reply
          .header('content-disposition', `attachment; filename*=UTF-8''${encodeURIComponent(job.result.filename)}`)
          .header('x-content-type-options', 'nosniff')
          .header('cache-control', 'no-store')
          .header('content-type', 'text/csv; charset=utf-8')
          .send(job.result.csv);
      }
      // 狀態查詢不回整份 CSV 內容,僅回 metadata
      const { result, ...rest } = job;
      return { ...rest, result: result ? { filename: result.filename, rowCount: result.rowCount, dataset: result.dataset } : undefined };
    },
  );

  app.delete<{ Params: { id: string } }>(
    '/v1/nas/events/exports/:id',
    {
      schema: {
        operationId: 'netops.nas-events.export-cancel',
        summary: '取消 NAS 匯出工作',
        description: '取消自己的 NAS CSV 匯出背景工作並丟棄結果；不存在或已逾期亦回 204（冪等）。',
        tags: TAGS,
        'x-permission': 'netops.nas-log.read',
        'x-gherkin': [
          '場景: 取消匯出工作',
          '  當 呼叫 DELETE /api/netops/nas/events/exports/{id}',
          '  那麼 回應 204',
        ].join('\n'),
        params: ID_PARAM,
        response: NO_CONTENT,
      },
    },
    async (req, reply) => {
      svc.cancelExportJob(req.params.id, ownerOf(req.identity));
      return reply.status(204).send();
    },
  );

  app.get<{
    Querystring: {
      hours?: number;
      from?: string;
      to?: string;
      severity?: NasFindingSeverity;
      category?: NasRuleCategory;
      rule?: string;
      includeInfo?: boolean;
    };
  }>(
    '/v1/nas/findings',
    {
      schema: {
        operationId: 'netops.nas-findings.list',
        summary: '查詢 NAS 安全偵測發現（Findings）',
        description:
          '查詢時計算 §5 NAS 偵測規則（NQ6，預設最近 24 小時、最多 7 天），合併同一主體連續時間窗，並回傳 30 條規則完整目錄（標示啟用 / 未設定降級 / 待樣本）與五類清單狀態。每筆發現預留選填 correlation（NS-10 填入）、dataComplete、incompleteReasons；AD 4625/4771 查詢失敗時標示 SMB 失敗資料不完整。規則計算逾時時優先回傳近期快取並標 stale=true，無快取則回 503 NETOPS_CLICKHOUSE_UNAVAILABLE（不超過 10 秒逾時）。稽核 meta。',
        tags: TAGS,
        'x-permission': 'netops.nas-log.read',
        'x-audit-level': 'meta',
        'x-gherkin': [
          '場景: 查詢 NAS 偵測發現',
          '  假如 使用者擁有 netops.nas-log.read',
          '  當 呼叫 GET /api/netops/nas/findings?hours=24',
          '  那麼 回應 200',
          '  而且 回應含 summary、listStatus、rules、items、dataComplete',
        ].join('\n'),
        querystring: {
          type: 'object',
          additionalProperties: false,
          properties: {
            hours: { type: 'integer', minimum: 1, maximum: NAS_FINDINGS_MAX_HOURS, default: 24 },
            from: TIME,
            to: TIME,
            severity: { type: 'string', enum: ['critical', 'high', 'medium', 'low', 'info'] },
            category: { type: 'string', enum: ['auth', 'file', 'config', 'backup'] },
            rule: text(64),
            includeInfo: { type: 'boolean', default: true },
          },
        },
        response: { 200: looseObject('{ generatedAt, from, to, stale, dataComplete, incompleteReasons, summary, listStatus, rules, items }') },
      },
    },
    async (req) => svc.listFindings(req.query),
  );

  app.get<{ Params: { key: string }; Querystring: { hours?: number; from?: string; to?: string } }>(
    '/v1/nas/findings/:key',
    {
      schema: {
        operationId: 'netops.nas-findings.get',
        summary: '查詢單筆 NAS 發現證據與明細',
        description:
          '依發現 key 查詢單筆 NAS 規則結果與時間窗內最多 100 筆對應證據（事件、檔案操作或 5 分鐘彙總；帳號採完全比對，多 IP 發現不限單一 IP）。注意：key 由規則、主體與首次發生時間（分鐘）組成，會隨查詢時間窗滑動而改變；若時間窗移出原首筆事件導致找不到，將回傳 404 NETOPS_NAS_FINDING_NOT_FOUND（「找不到發現（時間窗可能已變動，請重新整理清單）」），前端應提示使用者重新整理清單。預留選填 correlation（NS-10 填入）、dataComplete、incompleteReasons。稽核 meta。',
        tags: TAGS,
        'x-permission': 'netops.nas-log.read',
        'x-audit-level': 'meta',
        'x-gherkin': [
          '場景: 查詢不存在的發現',
          '  假如 使用者擁有 netops.nas-log.read',
          '  當 呼叫 GET /api/netops/nas/findings/NA-1:missing:0',
          '  那麼 回應 404 NETOPS_NAS_FINDING_NOT_FOUND',
        ].join('\n'),
        params: {
          type: 'object',
          required: ['key'],
          properties: {
            key: { type: 'string', minLength: 3, maxLength: 160, pattern: '^[^\\u0000-\\u001f]+$' },
          },
        },
        querystring: {
          type: 'object',
          additionalProperties: false,
          properties: {
            hours: { type: 'integer', minimum: 1, maximum: NAS_FINDINGS_MAX_HOURS, default: 24 },
            from: TIME,
            to: TIME,
          },
        },
        response: { 200: looseObject('{ finding, evidence, dataComplete, incompleteReasons }') },
      },
    },
    async (req) => svc.getFinding(req.params.key, req.query),
  );

  app.get<{ Querystring: { hours?: number; from?: string; to?: string; tab?: NasInsightTab } }>(
    '/v1/nas/insight',
    {
      schema: {
        operationId: 'netops.nas-insight.get',
        summary: '查詢群暉 NAS 分析儀表板彙總資料',
        description:
          '提供分析儀表板四個頁籤的唯讀彙總資料：files（刪除 / 改名 / 搬移 / 建立趨勢、Top 10 帳號 / 部門 / 共用資料夾、建立的危險與程式檔分布）、ransomware（改副檔名趨勢與比例、區分 Office 暫存檔互換與其他改副檔名之 Top 10 副檔名 / 帳號）、access（共用資料夾存取與登入失敗趨勢 / 排行、來源 IP 對照、外部網域帳號；不收集 Read/Write）、quality（發現依規則 / 嚴重度分布、每小時接收量、主機與全域丟棄累計狀態）。含帳號、姓名與來源 IP 個資，僅限 netops.nas-log.read（同 /v1/nas/findings），稽核 meta；單一來源或區塊查詢失敗時於該區塊標示 dataComplete=false 與原因。',
        tags: TAGS,
        'x-permission': 'netops.nas-log.read',
        'x-audit-level': 'meta',
        'x-gherkin': [
          '場景: 網管查詢 NAS 分析儀表板檔案操作頁籤',
          '  假如 使用者擁有 netops.nas-log.read',
          '  當 呼叫 GET /api/netops/nas/insight?hours=24&tab=files',
          '  那麼 回應 200',
          '  而且 回應含 files.trend、files.topAccounts、files.topDepartments、files.topShares 與 dataComplete',
          '',
          '場景: AD 目錄無法連線時部門區塊標示不完整',
          '  假如 AD 目錄查詢失敗',
          '  當 呼叫 GET /api/netops/nas/insight?tab=files',
          '  那麼 files.departmentsAvailable 為 false 且 files.dataComplete 為 false',
          '',
          '場景: 自訂區間格式錯誤',
          '  當 呼叫 GET /api/netops/nas/insight 帶 to 早於 from',
          '  那麼 回應 400 VALIDATION_FAILED',
        ].join('\n'),
        querystring: {
          type: 'object',
          additionalProperties: false,
          properties: {
            hours: { type: 'integer', minimum: 1, maximum: NAS_FINDINGS_MAX_HOURS, default: 24 },
            from: TIME,
            to: TIME,
            tab: { type: 'string', enum: [...NAS_INSIGHT_TABS], default: 'all' },
          },
        },
        response: { 200: looseObject('{ generatedAt, from, to, granularity, tab, retention, dataComplete, incompleteReasons, files?, ransomware?, access?, quality? }') },
      },
    },
    async (req) => svc.insight(req.query),
  );

  app.get(
    '/v1/nas/settings',
    {
      schema: {
        operationId: 'netops.nas-settings.get',
        summary: '查詢 NAS 監控設定與清單狀態',
        description:
          '讀取 nas/config.json 設定內容（敏感共用資料夾、管理員帳號、服務帳號、IT 管理 IP / CIDR、允許套件、預期備份工作、規則門檻、非上班時段、維護中開關）、目前版本、五類清單「已設定 / 未設定」狀態、30 條規則生效狀態與最近 20 份修改歷史。不含實體檔案路徑。',
        tags: TAGS,
        'x-permission': 'netops.nas-log.read',
        'x-gherkin': [
          '場景: 查詢尚未建立的 NAS 設定',
          '  假如 使用者擁有 netops.nas-log.read 且尚無 nas/config.json',
          '  當 呼叫 GET /api/netops/nas/settings',
          '  那麼 回應 200',
          '  而且 version 為 0 且五類清單 listStatus 標示未設定',
        ].join('\n'),
        response: { 200: looseObject('{ version, source, updatedAt, updatedBy, config, listStatus, ruleCatalog, history }') },
      },
    },
    async () => svc.getSettings(),
  );

  app.put<{ Body: { version: number } & Record<string, unknown> }>(
    '/v1/nas/settings',
    {
      bodyLimit: SETTINGS_BODY_LIMIT,
      schema: {
        operationId: 'netops.nas-settings.update',
        summary: '更新 NAS 監控設定（整份）',
        description:
          '整份更新 nas/config.json（僅限 netops.nas-settings.write，稽核 body，不含機密）。必須帶回目前 version 進行樂觀鎖比對，版本不符回 409 NETOPS_NAS_SETTINGS_VERSION_CONFLICT（details.currentVersion）；格式驗證（共用資料夾、DOMAIN\\user 或本機帳號、IPv4 / CIDR、套件、Hyper Backup 工作、門檻、非上班時段、維護截止時間、clockSkewSec、adCorrelationEnabled、fileLogSilentEnabled）失敗回 400 VALIDATION_FAILED。寫入前自動備份舊檔至歷史（保留 20 份）。',
        tags: TAGS,
        'x-permission': 'netops.nas-settings.write',
        'x-audit-level': 'body',
        'x-gherkin': [
          '場景: 儲存 NAS 監控設定',
          '  假如 使用者擁有 netops.nas-settings.write 且目前 version 為 0',
          '  當 呼叫 PUT /api/netops/nas/settings 帶 version 0 與合法清單',
          '  那麼 回應 200 且 version 遞增為 1',
          '',
          '場景: 設定版本衝突',
          '  假如 目前 version 為 2',
          '  當 呼叫 PUT /api/netops/nas/settings 帶 version 1',
          '  那麼 回應 409 NETOPS_NAS_SETTINGS_VERSION_CONFLICT',
          '',
          '場景: 欄位格式驗證失敗',
          '  當 呼叫 PUT /api/netops/nas/settings 帶不合法的 itAdminIps ["999.0.0.1/40"]',
          '  那麼 回應 400 VALIDATION_FAILED',
        ].join('\n'),
        body: {
          type: 'object',
          required: ['version'],
          properties: {
            version: { type: 'integer', minimum: 0 },
            sensitiveShares: { type: 'array' },
            adminAccounts: { type: 'array' },
            serviceAccounts: { type: 'array' },
            itAdminIps: { type: 'array' },
            allowedPackages: { type: 'array' },
            expectedBackupJobs: { type: 'array' },
            offHours: { type: 'object' },
            thresholds: { type: 'object' },
            ransomNotePatterns: { type: 'array' },
            dangerousExtensions: { type: 'array' },
            hashLeakExtensions: { type: 'array' },
            countOnlyExtensions: { type: 'array' },
            dangerousAllowShares: { type: 'array' },
            codeFileExtensions: { type: 'array' },
            packageDirMarkers: { type: 'array' },
            codeBurstEnabled: { type: 'boolean' },
            maintenanceUntil: { anyOf: [{ type: 'string' }, { type: 'null' }] },
            clockSkewSec: { type: 'integer' },
            adCorrelationEnabled: { type: 'boolean' },
            fileLogSilentEnabled: { type: 'boolean' },
          },
        },
        response: { 200: looseObject('{ version, source, updatedAt, updatedBy, config, listStatus, ruleCatalog, history }') },
      },
    },
    async (req) => svc.updateSettings(req.body, actorOf(req.identity)),
  );
};

export default nasRoutes;
