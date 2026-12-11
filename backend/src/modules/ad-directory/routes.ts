/**
 * AD 目錄同步狀態與立即同步 API(AO-2c;docs/AD-OBJECT-VPN-PLAN.md §8;docs/API.md §6.7):
 *   - GET  /v1/ad/directory-status   (netops.ad-object.read,  x-audit-level: meta)
 *   - POST /v1/ad/directory-resyncs  (netops.ad-object.write, x-audit-level: meta)
 */
import type { FastifyPluginAsync } from 'fastify';
import type { AdDirectoryService } from './service.js';

export interface AdDirectoryRouteOptions {
  svc: AdDirectoryService;
}

const adDirectoryRoutes: FastifyPluginAsync<AdDirectoryRouteOptions> = async (app, { svc }) => {
  app.get(
    '/v1/ad/directory-status',
    {
      schema: {
        tags: ['AD'],
        operationId: 'netops.ad-directory.status',
        summary: '查詢各 AD 網域目錄同步狀態',
        description:
          '回傳各已納管 AD 網域的物件計數(使用者啟用 / 停用、群組、電腦、OU)、最近一次同步與最近一次完整快照結果、近期同步紀錄,以及 DC Agent 心跳的 directory 狀態。尚無任何同步快照時回傳 424 NETOPS_AD_DIRECTORY_NOT_SYNCED。',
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
          200: {
            type: 'object',
            additionalProperties: true,
            properties: {
              domains: { type: 'array', items: { type: 'object', additionalProperties: true } },
              recentRuns: { type: 'array', items: { type: 'object', additionalProperties: true } },
              checkedAt: { type: 'string' },
            },
          },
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
          202: {
            type: 'object',
            additionalProperties: true,
            properties: {
              ok: { type: 'boolean' },
              domain: { type: 'string' },
              queued: { type: 'boolean' },
              cooldownSec: { type: 'integer' },
              requestedAt: { type: 'string' },
            },
          },
        },
      },
    },
    async (req, reply) => {
      const result = await svc.requestResync(req.body?.domain);
      return reply.code(202).send(result);
    },
  );
};

export default adDirectoryRoutes;
