/**
 * 每日統計與管理報告 API 路由(RP-1 / RP-2;docs/INCIDENT-REPORT-PLAN.md §4.6、docs/API.md §16)。
 * !231 M1:已發布報告(/v1/reports、/v1/reports/:type/:periodKey,netops.report.read)與草稿(/v1/reports/drafts、/v1/reports/:type/:periodKey/draft,netops.report.write)拆成獨立路由,完全交由 BFF 依 x-permission 控管。
 * !231 M2:AI 擬稿採工作模式(202 + jobId,透過 infra/llm 呼叫),不觸發 BFF 10 秒逾時。
 * !231 M3:所有 x-gherkin 一律使用「場景:」開頭。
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
  if (!id) throw new AppError(403, 'NETOPS_JOB_OWNER_UNKNOWN', '身分缺少工號或識別碼,無法啟動背景工作');
  return id;
}

function actorOf(req: { identity: { emp?: string; name?: string } | null }): { emp: string; name: string } {
  const emp = req.identity?.emp?.trim() ?? '';
  const name = req.identity?.name?.trim() ?? '';
  if (!emp) throw new AppError(403, 'NETOPS_INCIDENT_AUTHOR_UNKNOWN', '身分缺少工號,不可執行報告寫入操作');
  return { emp, name };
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
        description: '以背景工作一天一天回補 PA / AD / VPN / NAS 每日統計至 SQL Server(預設跳過已完成日期,超過各來源保留期不寫 0),回傳 202 與 jobId。',
        'x-permission': 'netops.report.write',
        'x-audit-level': 'meta',
        'x-gherkin':
          '場景: 網管啟動每日統計回補\n  假設 使用者持有 netops.report.write\n  當 呼叫 POST /api/netops/reports/rollups/backfill\n  則 回傳 202 與工作 ID 並可於 /jobs/{id} 查詢進度',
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
          '場景: 網管檢視每日統計狀態\n  假設 使用者持有 netops.report.write\n  當 呼叫 GET /api/netops/reports/rollups/status\n  則 回傳涵蓋區間、缺漏日期與失敗狀態',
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
        summary: '查詢已發布管理報告清單',
        description: '依報告種類(weekly / monthly / quarterly / yearly)列出已發布的報告(供一般檢視者與主管使用)。',
        'x-permission': 'netops.report.read',
        'x-gherkin':
          '場景: 檢視者查詢已發布管理報告清單\n  假設 使用者持有 netops.report.read\n  當 呼叫 GET /api/netops/reports\n  則 僅回傳 status 為 published 的報告',
      } as Record<string, unknown>,
    },
    async (req) => report.listPublished(req.query.type),
  );

  app.get<{ Querystring: { type?: string } }>(
    '/v1/reports/drafts',
    {
      schema: {
        operationId: 'netops.report.list-drafts',
        tags: ['report'],
        summary: '查詢全部管理報告清單(含草稿)',
        description: '依報告種類(weekly / monthly / quarterly / yearly)列出草稿與已發布報告(僅限持有 netops.report.write 的網管)。',
        'x-permission': 'netops.report.write',
        'x-gherkin':
          '場景: 網管查詢含草稿的管理報告清單\n  假設 使用者持有 netops.report.write\n  當 呼叫 GET /api/netops/reports/drafts\n  則 回傳所有草稿與已發布的報告清單',
      } as Record<string, unknown>,
    },
    async (req) => report.listDrafts(req.query.type),
  );

  app.get<{ Params: { type: string; periodKey: string } }>(
    '/v1/reports/:type/:periodKey/draft',
    {
      schema: {
        operationId: 'netops.report.get-draft',
        tags: ['report'],
        summary: '查詢單份管理報告(含草稿)',
        description: '回傳指定種類與期間的管理報告(草稿與已發布皆可讀取,僅限持有 netops.report.write 的網管)。',
        'x-permission': 'netops.report.write',
        'x-gherkin':
          '場景: 網管讀取草稿管理報告\n  假設 使用者持有 netops.report.write\n  當 呼叫 GET /api/netops/reports/{type}/{periodKey}/draft\n  則 回傳該期草稿或已發布報告內容',
      } as Record<string, unknown>,
    },
    async (req) => report.getDraft(req.params.type, req.params.periodKey),
  );

  app.get<{ Params: { type: string; periodKey: string } }>(
    '/v1/reports/:type/:periodKey',
    {
      schema: {
        operationId: 'netops.report.get',
        tags: ['report'],
        summary: '查詢單份已發布管理報告',
        description: '回傳指定種類與期間的已發布管理報告(R1–R7 固定內容與 R8 摘要);草稿一律回 404。',
        'x-permission': 'netops.report.read',
        'x-gherkin':
          '場景: 檢視者讀取單份已發布報告\n  假設 報告狀態為 published\n  當 呼叫 GET /api/netops/reports/{type}/{periodKey}\n  則 回傳完整 R1-R8 內容,草稿則回 404',
      } as Record<string, unknown>,
    },
    async (req) => report.getPublished(req.params.type, req.params.periodKey),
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
          '場景: 網管重新產生報告草稿\n  假設 期間已結束且報告尚未發布\n  當 呼叫 POST /api/netops/reports/{type}/{periodKey}/regenerate\n  則 重算 R1-R7 並回傳最新草稿',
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
          '場景: 網管編輯報告重點摘要\n  假設 報告為 draft 且帶入正確 version\n  當 呼叫 PATCH /api/netops/reports/{type}/{periodKey}\n  則 更新 summary 並回傳新 version',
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
          '場景: 網管發布報告\n  假設 報告為 draft\n  當 呼叫 POST /api/netops/reports/{type}/{periodKey}/publish\n  則 狀態改為 published 並記錄發布者與時間',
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
          '場景: 網管撤回已發布報告\n  假設 報告為 published\n  當 呼叫 POST /api/netops/reports/{type}/{periodKey}/unpublish\n  則 舊版寫入 report_history 並退回 draft',
      } as Record<string, unknown>,
    },
    async (req) => {
      actorOf(req);
      return report.unpublish(req.params.type, req.params.periodKey);
    },
  );

  app.get<{ Params: { id: string } }>(
    '/v1/reports/jobs/:id',
    {
      schema: {
        operationId: 'netops.report.job-get',
        tags: ['report'],
        summary: '查詢報告背景工作狀態(回補 / AI 擬稿)',
        description: '查詢每日統計回補或 AI 擬稿工作進度與結果(只有建立者本人可查,D6)。',
        'x-permission': 'netops.report.write',
        'x-gherkin':
          '場景: 網管查詢報告背景工作進度\n  假設 使用者為該工作建立者且持有 netops.report.write\n  當 呼叫 GET /api/netops/reports/jobs/{id}\n  則 回傳工作狀態、進度與完成結果',
      } as Record<string, unknown>,
    },
    async (req) => {
      const owner = ownerOf(req);
      const job = app.jobs.get(req.params.id, owner);
      if (!job) throw new AppError(404, 'NETOPS_JOB_NOT_FOUND', `找不到工作:${req.params.id}`);
      return job;
    },
  );

  app.post<{ Params: { type: string; periodKey: string } }>(
    '/v1/reports/:type/:periodKey/ai-draft',
    {
      schema: {
        operationId: 'netops.report.ai-draft',
        tags: ['report'],
        summary: '啟動 AI 擬定報告 R8 重點摘要工作',
        description: '採背景工作模式(回傳 202 與 jobId),僅透過 infra/llm 送出 R1–R7 統計數字(不含 IP、帳號、姓名、明細)給公司內部 AI 服務產生摘要草稿。',
        'x-permission': 'netops.report.write',
        'x-audit-level': 'meta',
        'x-gherkin':
          '場景: 網管啟動 AI 擬定 R8 摘要草稿工作\n  假設 持有 netops.report.write 且已設定內部 LLM_URL\n  當 呼叫 POST /api/netops/reports/{type}/{periodKey}/ai-draft\n  則 回傳 202 與 jobId,完成後於 /jobs/{id} 取得摘要草稿',
      } as Record<string, unknown>,
    },
    async (req, reply) => {
      const owner = ownerOf(req);
      const res = await report.startAiDraftJob(owner, req.params.type, req.params.periodKey);
      return reply.code(202).send(res);
    },
  );
};

export default reportRoutes;
