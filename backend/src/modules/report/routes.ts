/**
 * 每日統計與管理報告 API 路由(RP-1 / RP-2;docs/INCIDENT-REPORT-PLAN.md §4.6、docs/API.md §16)。
 * 每支路由皆含 operationId、summary、description、x-permission、x-gherkin。
 */
import type { FastifyPluginAsync } from 'fastify';
import { AppError } from '../../errors.js';
import type { DailyRollupService } from './rollup.js';
import type { ReportService } from './service.js';

export interface ReportRoutesOpts {
  rollup: DailyRollupService;
  report: ReportService;
}

function ownerOf(req: { identity: { emp?: string; sub?: string } | null }): string {
  const id = req.identity?.emp?.trim() || req.identity?.sub?.trim();
  if (!id) throw new AppError(403, 'NETOPS_JOB_OWNER_UNKNOWN', '身分缺少工號或識別碼,無法啟動回補工作');
  return id;
}

function actorOf(req: { identity: { emp?: string; name?: string } | null }): { emp: string; name: string } {
  const emp = req.identity?.emp?.trim() ?? '';
  const name = req.identity?.name?.trim() ?? '';
  if (!emp) throw new AppError(403, 'NETOPS_INCIDENT_AUTHOR_UNKNOWN', '身分缺少工號,不可執行報告寫入操作');
  return { emp, name };
}

function canWriteReport(req: { identity: unknown }): boolean {
  const id = req.identity as { perms?: string[]; permissions?: string[]; roles?: string[] } | null;
  if (!id) return false;
  if (Array.isArray(id.perms) && id.perms.includes('netops.report.write')) return true;
  if (Array.isArray(id.permissions) && id.permissions.includes('netops.report.write')) return true;
  if (Array.isArray(id.roles) && id.roles.includes('netops-admin')) return true;
  return false;
}

const reportRoutes: FastifyPluginAsync<ReportRoutesOpts> = async (app, opts) => {
  const { rollup, report } = opts;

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

  app.get<{ Querystring: { type?: string } }>(
    '/v1/reports',
    {
      schema: {
        operationId: 'netops.report.list',
        tags: ['report'],
        summary: '查詢管理報告清單',
        description: '依報告種類(weekly / monthly / quarterly)列出報告;無 netops.report.write 權限者只回傳已發布的報告。',
        'x-permission': 'netops.report.read',
        'x-gherkin':
          'Scenario: 檢視者查詢管理報告清單\n  Given 使用者僅持有 netops.report.read\n  When 呼叫 GET /api/netops/reports\n  Then 僅回傳 status 為 published 的報告',
      } as Record<string, unknown>,
    },
    async (req) => report.list({ type: req.query.type, canWrite: canWriteReport(req) }),
  );

  app.get<{ Params: { type: string; periodKey: string } }>(
    '/v1/reports/:type/:periodKey',
    {
      schema: {
        operationId: 'netops.report.get',
        tags: ['report'],
        summary: '查詢單份管理報告',
        description: '回傳指定種類與期間的管理報告(R1–R7 固定內容與 R8 重點摘要);無寫入權限者無法讀取草稿。',
        'x-permission': 'netops.report.read',
        'x-gherkin':
          'Scenario: 檢視者讀取已發布報告\n  Given 報告狀態為 published\n  When 呼叫 GET /api/netops/reports/{type}/{periodKey}\n  Then 回傳完整 R1-R8 內容;若為 draft 且無寫入權限則回 404',
      } as Record<string, unknown>,
    },
    async (req) => report.get(req.params.type, req.params.periodKey, { canWrite: canWriteReport(req) }),
  );

  app.post<{ Params: { type: string; periodKey: string } }>(
    '/v1/reports/:type/:periodKey/regenerate',
    {
      schema: {
        operationId: 'netops.report.regenerate',
        tags: ['report'],
        summary: '產生或重新產生報告草稿',
        description: '由每日統計與事件單組合 R1–R7 寫入草稿;期間未結束回 400,已發布回 409。',
        'x-permission': 'netops.report.write',
        'x-audit-level': 'meta',
        'x-gherkin':
          'Scenario: 網管重新產生報告草稿\n  Given 期間已結束且報告尚未發布\n  When 呼叫 POST /api/netops/reports/{type}/{periodKey}/regenerate\n  Then 重算 R1-R7 並回傳最新草稿',
      } as Record<string, unknown>,
    },
    async (req) => report.regenerate(req.params.type, req.params.periodKey),
  );

  app.patch<{ Params: { type: string; periodKey: string }; Body: { version?: string; summary?: string | null } }>(
    '/v1/reports/:type/:periodKey',
    {
      schema: {
        operationId: 'netops.report.update',
        tags: ['report'],
        summary: '更新報告 R8 重點摘要',
        description: '更新草稿報告的 R8 重點摘要(需帶樂觀鎖 version,不一致回 409)。',
        'x-permission': 'netops.report.write',
        'x-audit-level': 'meta',
        'x-gherkin':
          'Scenario: 網管編輯報告重點摘要\n  Given 報告為 draft 且帶入正確 version\n  When 呼叫 PATCH /api/netops/reports/{type}/{periodKey}\n  Then 更新 summary 並回傳新 version',
      } as Record<string, unknown>,
    },
    async (req) => {
      actorOf(req);
      return report.updateSummary(req.params.type, req.params.periodKey, req.body ?? {});
    },
  );

  app.post<{ Params: { type: string; periodKey: string } }>(
    '/v1/reports/:type/:periodKey/publish',
    {
      schema: {
        operationId: 'netops.report.publish',
        tags: ['report'],
        summary: '發布管理報告',
        description: '將草稿報告設為已發布,固定內容供主管檢視。',
        'x-permission': 'netops.report.write',
        'x-audit-level': 'meta',
        'x-gherkin':
          'Scenario: 網管發布報告\n  Given 報告為 draft\n  When 呼叫 POST /api/netops/reports/{type}/{periodKey}/publish\n  Then 狀態改為 published 並記錄發布者與時間',
      } as Record<string, unknown>,
    },
    async (req) => report.publish(req.params.type, req.params.periodKey, actorOf(req)),
  );

  app.post<{ Params: { type: string; periodKey: string } }>(
    '/v1/reports/:type/:periodKey/unpublish',
    {
      schema: {
        operationId: 'netops.report.unpublish',
        tags: ['report'],
        summary: '撤回已發布管理報告',
        description: '將舊版歸檔至 netops.report_history(保留最近 5 版)並將狀態退回 draft 以利重新產生或修改。',
        'x-permission': 'netops.report.write',
        'x-audit-level': 'meta',
        'x-gherkin':
          'Scenario: 網管撤回已發布報告\n  Given 報告為 published\n  When 呼叫 POST /api/netops/reports/{type}/{periodKey}/unpublish\n  Then 舊版寫入 report_history 並退回 draft',
      } as Record<string, unknown>,
    },
    async (req) => {
      actorOf(req);
      return report.unpublish(req.params.type, req.params.periodKey);
    },
  );

  app.post<{ Params: { type: string; periodKey: string } }>(
    '/v1/reports/:type/:periodKey/ai-draft',
    {
      schema: {
        operationId: 'netops.report.ai-draft',
        tags: ['report'],
        summary: 'AI 擬定報告 R8 重點摘要草稿',
        description: '僅送出 R1–R7 統計數字(不含 IP、帳號、姓名、明細)給公司內部 AI 服務產生 3–5 行摘要草稿。',
        'x-permission': 'netops.report.write',
        'x-audit-level': 'meta',
        'x-gherkin':
          'Scenario: 網管請 AI 擬定 R8 摘要草稿\n  Given 持有 netops.report.write 且已設定內部 LLM_URL\n  When 呼叫 POST /api/netops/reports/{type}/{periodKey}/ai-draft\n  Then 回傳僅依統計數字擬定的摘要草稿',
      } as Record<string, unknown>,
    },
    async (req) => {
      actorOf(req);
      return report.aiDraft(req.params.type, req.params.periodKey);
    },
  );
};

export default reportRoutes;
