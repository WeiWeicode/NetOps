/**
 * 每日統計與管理報告 API 路由(RP-1 起;docs/INCIDENT-REPORT-PLAN.md §4.6、docs/API.md §16)。
 * 每支路由皆含 operationId、summary、description、x-permission、x-gherkin。
 */
import type { FastifyPluginAsync } from 'fastify';
import { AppError } from '../../errors.js';
import type { DailyRollupService } from './rollup.js';

export interface ReportRoutesOpts {
  rollup: DailyRollupService;
}

function ownerOf(req: { identity: { emp?: string; sub?: string } | null }): string {
  const id = req.identity?.emp?.trim() || req.identity?.sub?.trim();
  if (!id) throw new AppError(403, 'NETOPS_JOB_OWNER_UNKNOWN', '身分缺少工號或識別碼,無法啟動回補工作');
  return id;
}

const reportRoutes: FastifyPluginAsync<ReportRoutesOpts> = async (app, opts) => {
  const { rollup } = opts;

  app.post<{ Body: { from?: string; to?: string; days?: number; force?: boolean; sources?: string[] } }>(
    '/v1/reports/rollups/backfill',
    {
      schema: {
        operationId: 'netops.report.rollups-backfill',
        tags: ['report'],
        summary: '啟動每日統計回補工作',
        description: '以背景工作一天一天回補 PA / AD 每日統計至 SQL Server(預設跳過已完成日期,可中斷續跑),回傳 202 與 jobId。',
        'x-permission': 'netops.report.write',
        'x-audit-level': 'meta',
        'x-gherkin':
          'Scenario: 網管啟動每日統計回補\n  Given 使用者持有 netops.report.write\n  When 呼叫 POST /api/netops/reports/rollups/backfill\n  Then 回傳 202 與工作 ID 並可於 /jobs/{id} 查詢進度',
      } as Record<string, unknown>,
    },
    async (req, reply) => {
      const owner = ownerOf(req);
      const res = rollup.startBackfill(owner, req.body ?? {});
      return reply.code(202).send(res);
    },
  );

  app.get(
    '/v1/reports/rollups/status',
    {
      schema: {
        operationId: 'netops.report.rollups-status',
        tags: ['report'],
        summary: '查詢每日統計狀態',
        description: '回傳每日統計已涵蓋期間、缺少日期、失敗清單與最後一筆錯誤訊息。',
        'x-permission': 'netops.report.write',
        'x-gherkin':
          'Scenario: 網管檢視每日統計狀態\n  Given 使用者持有 netops.report.write\n  When 呼叫 GET /api/netops/reports/rollups/status\n  Then 回傳涵蓋區間、缺漏日期與失敗狀態',
      } as Record<string, unknown>,
    },
    async () => rollup.getStatus(),
  );
};

export default reportRoutes;
