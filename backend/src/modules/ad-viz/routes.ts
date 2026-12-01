/**
 * AD 圖表 API(AV-2;docs/AD-VIZ-PLAN.md §3、AD-AGENT-PLAN.md AD-4 第 1 項)。只做驗證、權限宣告與格式轉換,邏輯在 dashboard.ts、heat.ts。
 *   GET    /v1/ad/insight        netops.ad.read      儀表板 C1–C11
 *   GET    /v1/ad/heatmap        netops.ad.read      熱力圖(登入失敗 / 鎖定 / 特權異動)
 *   GET    /v1/ad/slice          netops.ad-log.read  時段明細(稽核 meta;x-timeout-ms 40000:同步等 30 秒)
 *   GET    /v1/ad/slices/:id     netops.ad-log.read  時段明細工作
 *   DELETE /v1/ad/slices/:id     netops.ad-log.read  取消時段明細工作
 * 路徑對齊 PA(/pa/insight/*、/pa/heatmap、/pa/slice、/pa/slices/:id)與 AD-AGENT-PLAN AD-4 的規劃;權限沿用既有代碼,不新增。
 */
import type { FastifyPluginAsync, FastifyReply } from 'fastify';
import { SLICE_METRICS } from '../../infra/clickhouse/ad-charts.js';
import { ownerOf } from '../../infra/jobs/index.js';
import { DAY, looseObject, NO_CONTENT, TIME } from '../../shared/schemas.js';
import { AD_INSIGHT_MAX_DAYS, type AdInsightQuery, type AdInsightService } from './dashboard.js';
import { AD_HEAT_GRANULARITIES, AD_HEAT_METRICS, AD_SLICE_SYNC_MS, WEEK_DEFAULT, WEEK_MAX, type AdGranularity, type AdHeatMetric, type AdHeatService, type AdSliceQuery } from './heat.js';

const TAGS = ['AD 圖表'];
const ID = { type: 'object', required: ['id'], properties: { id: { type: 'string', format: 'uuid' } } } as const;
export const AD_SLICE_QUERY = {
  type: 'object',
  required: ['start', 'end'],
  additionalProperties: false,
  properties: {
    start: TIME,
    end: TIME,
    metric: { type: 'string', enum: [...SLICE_METRICS], default: 'all', description: 'all 全部、fail 登入失敗、lockout 鎖定、priv 特權異動' },
    account: { type: 'string', maxLength: 100, pattern: '^[^\\u0000-\\u001f]*$', description: '帳號(包含比對,不分大小寫;同 AD 明細查詢)' },
    ip: { type: 'string', maxLength: 64, pattern: '^[0-9a-fA-F:.]*$', description: '來源 IP(包含比對)' },
    computer: { type: 'string', maxLength: 64, pattern: '^[\\w.-]*$', description: 'DC 主機名' },
    rows: { type: 'integer', minimum: 0, maximum: 200, default: 100 },
  },
} as const;

/** 429 時補 Retry-After(details.retryAfter 或錯誤上的 retryAfter) */
async function withRetry<T>(reply: FastifyReply, run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (err) {
    const e = err as { retryAfter?: number; details?: { retryAfter?: number } };
    const retry = e.retryAfter ?? e.details?.retryAfter;
    if (retry) reply.header('retry-after', String(retry));
    throw err;
  }
}

const adVizRoutes: FastifyPluginAsync<{ insight: AdInsightService; heat: AdHeatService; syncMs?: number }> = async (app, { insight, heat, syncMs = AD_SLICE_SYNC_MS }) => {
  app.addHook('onClose', async () => heat.close());

  app.get<{ Querystring: AdInsightQuery }>(
    '/v1/ad/insight',
    {
      config: { ipNames: true },
      schema: {
        operationId: 'netops.ad-insight.get',
        summary: 'AD 儀表板',
        description: `一次回 AD 儀表板全部圖表的資料(docs/AD-VIZ-PLAN.md §3.1):kpi(C1 登入失敗、鎖定、特權異動、帳號異動、需要注意的事件與前一個同長度期間 prev;資料不足一整期時 prev 為 null)、trend(C2;≤ 31 天每小時、其他每天)、topFailAccounts(C3)、topLockouts(C4,max24h ≥ 3 為反覆鎖定)、failReasons(C5)、topFailSources(C6)、spray(C7,每個來源 IP 的失敗帳號數與次數)、departments(C8)、privChanges(C9)、lifecycle(C10)、dcVolume(C11;≤ 2 天每小時、其他每天)。C3、C4、C6 附 IP 對照表連動:owner(帳號擁有者姓名、部門、登記的電腦)、sources[].relation(self 本人電腦、other 他人電腦、unlinked 對照表沒有工號、unregistered 未登記、unknown 帳號不是工號格式不判斷)與 holder;回應另附 names(IP 對照)。電腦帳號(結尾 $)預設不列入 C3、C4、C8,includeMachine=true 才列。C1、C2 來自彙總表;C3–C11 來自原始事件,期間早於原始事件保留期限的部分不含(coverage.rawFrom、rawPartial)。期間 from / to 含當天,最長 ${AD_INSIGHT_MAX_DAYS} 天、最早 5 年內;實際計算(沒命中快取)全系統同時 2 個,超過回 429 NETOPS_INSIGHT_BUSY(Retry-After);ClickHouse 無法使用或全部查詢超過 35 秒回 503 NETOPS_CLICKHOUSE_UNAVAILABLE(x-timeout-ms 40000)。姓名、部門是個資,前端不放網址、不存瀏覽器。`,
        tags: TAGS,
        'x-permission': 'netops.ad.read',
        'x-timeout-ms': 40000,
        'x-gherkin': [
          '場景: AD 儀表板',
          '  當 呼叫 GET /api/netops/ad/insight?from=2026-11-25&to=2026-12-01',
          '  那麼 回應 200',
          '  而且 回應含 kpi、trend、topFailAccounts、topLockouts、failReasons、topFailSources、spray、departments、privChanges、lifecycle、dcVolume 與 coverage',
          '',
          '場景: 登入失敗帳號連動 IP 對照表',
          '  假如 IP 對照表 10.1.2.3 登記工號 S101027(王小明,部門 IT)',
          '  而且 期間內 S101027 從 10.1.2.3 登入失敗 5 次',
          '  當 呼叫 GET /api/netops/ad/insight',
          '  那麼 topFailAccounts 的 S101027 有 owner.name 為王小明、relation 為 self',
          '',
          '場景: 預設排除電腦帳號',
          '  假如 期間內電腦帳號 PC01$ 登入失敗',
          '  當 呼叫 GET /api/netops/ad/insight',
          '  那麼 topFailAccounts 沒有 PC01$',
          '  而且 加上 includeMachine=true 時會列出',
          '',
          '場景: 期間超過上限',
          `  當 呼叫 GET /api/netops/ad/insight 的期間 ${AD_INSIGHT_MAX_DAYS + 1} 天`,
          '  那麼 回應 400 VALIDATION_FAILED',
          '',
          '場景: 儀表板查詢過多',
          '  假如 已有 2 個儀表板正在計算',
          '  當 呼叫 GET /api/netops/ad/insight 的另一個期間',
          '  那麼 回應 429 NETOPS_INSIGHT_BUSY 與 Retry-After',
        ].join('\n'),
        querystring: {
          type: 'object',
          required: ['from', 'to'],
          additionalProperties: false,
          properties: { from: DAY, to: DAY, includeMachine: { type: 'boolean', default: false, description: '列入電腦帳號(結尾 $)' } },
        },
        response: { 200: looseObject('AD 儀表板(docs/AD-VIZ-PLAN.md §3.1)') },
      },
    },
    async (req, reply) => withRetry(reply, () => insight.insight(req.query)),
  );

  app.get<{ Querystring: { granularity: AdGranularity; metric?: AdHeatMetric; date?: string; weeks?: number } }>(
    '/v1/ad/heatmap',
    {
      config: { ipNames: true },
      schema: {
        operationId: 'netops.ad-heatmap.get',
        summary: 'AD 熱力圖',
        description: `AD 事件熱力圖(docs/AD-VIZ-PLAN.md §3.2),格子同 PA 熱力圖:year(53 週 × 7 天,每天一格)、month(每小時)、day(每 5 分鐘,只保留 1 年,超過回 422 NETOPS_HEATMAP_OUT_OF_RETENTION);另有 week = 星期 × 小時(7 × 24,date 往前 weeks 週加總,預設 ${WEEK_DEFAULT}、最多 ${WEEK_MAX} 週;dow 0 為星期一),用來看非上班時段。metric:fail 登入失敗(4625 / 4771 / 4776)、lockout 帳號鎖定(4740)、priv 特權異動(特權群組異動、1102、4794)。只讀彙總表;v 為 null 表示彙總表最早的格子之前(沒有資料),之後沒有事件為 0;level 依非 0 值的四分位分 1–4。tip 附該格各指標與登入失敗最多的來源 IP / 帳號(近似值)。`,
        tags: TAGS,
        'x-permission': 'netops.ad.read',
        'x-gherkin': [
          '場景: AD 月視圖',
          '  當 呼叫 GET /api/netops/ad/heatmap?granularity=month&metric=fail&date=2026-12-01',
          '  那麼 回應 200',
          '  而且 bucketSeconds 為 3600,cells 只到現在,每格有 t、v、level、tip',
          '',
          '場景: 星期 × 小時',
          '  當 呼叫 GET /api/netops/ad/heatmap?granularity=week&metric=lockout&weeks=4',
          '  那麼 回應 200',
          '  而且 cells 有 168 格,每格有 dow、hour、v、level',
          '',
          '場景: 沒有資料與沒有事件',
          '  假如 彙總表最早的格子是 2026-11-29 10:00',
          '  當 呼叫 GET /api/netops/ad/heatmap?granularity=month&metric=fail&date=2026-11-30',
          '  那麼 2026-11-29 10:00 之前的格子 v 為 null,之後沒有事件的格子 v 為 0',
          '',
          '場景: 日視圖超過 1 年',
          '  當 呼叫 GET /api/netops/ad/heatmap?granularity=day 帶 366 天前的 date',
          '  那麼 回應 422 NETOPS_HEATMAP_OUT_OF_RETENTION',
        ].join('\n'),
        querystring: {
          type: 'object',
          required: ['granularity'],
          additionalProperties: false,
          properties: {
            granularity: { type: 'string', enum: [...AD_HEAT_GRANULARITIES] },
            metric: { type: 'string', enum: [...AD_HEAT_METRICS], default: 'fail' },
            date: DAY,
            weeks: { type: 'integer', minimum: 1, maximum: WEEK_MAX, default: WEEK_DEFAULT, description: 'week 視圖加總幾週' },
          },
        },
        response: { 200: looseObject('AD 熱力圖') },
      },
    },
    async (req) => heat.heatmap(req.query),
  );

  app.get<{ Querystring: AdSliceQuery }>(
    '/v1/ad/slice',
    {
      config: { ipNames: true },
      schema: {
        operationId: 'netops.ad-slice.get',
        summary: 'AD 時段明細(熱力圖格子)',
        description:
          '一個時段(最長 1 天)的 AD 事件摘要(summary:total、fail、lockout、priv、accountChanges、issue)、各 Top 10(accounts 附對照表姓名 / 部門、sources、eventIds 附事件名稱、computers、reasons)與最多 200 筆事件(新到舊;只回訊息第一行 summary,完整訊息請用 AD 明細查詢)。30 秒內完成回 200;超過回 202 工作狀態,改用 GET /ad/slices/{id} 輪詢;同一人同條件在 30 分鐘內重送回同一個工作。開始時間早於原始事件保留期限(正式區 90 天、測試區 3 天)的部分讀 NAS 冷歸檔(ad-archive):冷歸檔關閉時回 409 NETOPS_COLD_ARCHIVE_DISABLED;有一天沒有歸檔成功回 404 NETOPS_COLD_ARCHIVE_NOT_FOUND(details.missing);冷查詢全系統同時 1 個(和 PA 冷查詢、每天的歸檔匯出共用),忙碌時回 429 NETOPS_COLD_QUERY_BUSY 與 Retry-After。',
        tags: TAGS,
        'x-permission': 'netops.ad-log.read',
        'x-audit-level': 'meta',
        'x-timeout-ms': 40000,
        'x-gherkin': [
          '場景: AD 熱資料時段明細',
          '  假如 2026-12-01 08:00–09:00 在原始事件保留範圍內',
          '  當 呼叫 GET /api/netops/ad/slice?start=2026-12-01T08:00:00%2B08:00&end=2026-12-01T09:00:00%2B08:00&metric=fail',
          '  那麼 回應 200',
          '  而且 source 為 "hot",回應含 summary、top、rows',
          '',
          '場景: 超過 30 秒轉成工作',
          '  假如 查詢 30 秒內沒有完成',
          '  當 呼叫 GET /api/netops/ad/slice',
          '  那麼 回應 202 與工作狀態',
          '  而且 之後 GET /api/netops/ad/slices/{id} 的 status 會變成 "done"',
          '',
          '場景: 時段超過 1 天',
          '  當 呼叫 GET /api/netops/ad/slice 的 end − start 超過 1 天',
          '  那麼 回應 400 VALIDATION_FAILED',
          '',
          '場景: 冷歸檔關閉',
          '  假如 冷歸檔未開放',
          '  當 呼叫 GET /api/netops/ad/slice 的 start 早於原始事件保留範圍',
          '  那麼 回應 409 NETOPS_COLD_ARCHIVE_DISABLED',
          '',
          '場景: 冷歸檔沒有那一天',
          '  假如 冷歸檔已開放,但 2026-10-01 沒有 AD 歸檔',
          '  當 呼叫 GET /api/netops/ad/slice 查 2026-10-01 的時段',
          '  那麼 回應 404 NETOPS_COLD_ARCHIVE_NOT_FOUND',
          '',
          '場景: 已有冷查詢在執行',
          '  假如 已有另一個冷查詢在執行',
          '  當 呼叫 GET /api/netops/ad/slice 查冷資料',
          '  那麼 回應 429 NETOPS_COLD_QUERY_BUSY 與 Retry-After',
        ].join('\n'),
        querystring: AD_SLICE_QUERY,
        response: { 200: looseObject('AD 時段明細'), 202: looseObject('工作狀態(docs/API.md §1.1)') },
      },
    },
    async (req, reply) => {
      const r = await withRetry(reply, () => heat.slice(ownerOf(req.identity), req.query, syncMs));
      return reply.status(r.status).send(r.body);
    },
  );

  app.get<{ Params: { id: string } }>(
    '/v1/ad/slices/:id',
    {
      config: { ipNames: true },
      schema: {
        operationId: 'netops.ad-slice.job-get',
        summary: 'AD 時段明細(查詢工作)',
        description: 'AD 時段明細工作的狀態;完成時 result 為明細(格式同 GET /ad/slice 的 200)。別人的工作、已逾期(30 分鐘)或服務重新啟動後回 404 NETOPS_JOB_NOT_FOUND。',
        tags: TAGS,
        'x-permission': 'netops.ad-log.read',
        'x-audit-level': 'meta',
        'x-gherkin': ['場景: 查詢 AD 時段明細工作', '  當 呼叫 GET /api/netops/ad/slices/{id}', '  那麼 回應 200', '', '場景: 別人的工作', '  當 另一位使用者查詢同一個 id', '  那麼 回應 404 NETOPS_JOB_NOT_FOUND'].join('\n'),
        params: ID,
        response: { 200: looseObject('工作狀態(docs/API.md §1.1)') },
      },
    },
    async (req) => heat.sliceJob(req.params.id, ownerOf(req.identity)),
  );

  app.delete<{ Params: { id: string } }>(
    '/v1/ad/slices/:id',
    {
      schema: {
        operationId: 'netops.ad-slice.cancel',
        summary: '取消 AD 時段明細工作',
        description: '取消自己的 AD 時段明細工作;已完成的工作則丟棄結果。已逾期或不存在也回 204(冪等)。',
        tags: TAGS,
        'x-permission': 'netops.ad-log.read',
        'x-gherkin': ['場景: 取消 AD 時段明細工作', '  當 呼叫 DELETE /api/netops/ad/slices/{id}', '  那麼 回應 204', '  而且 再呼叫一次也回 204'].join('\n'),
        params: ID,
        response: NO_CONTENT,
      },
    },
    async (req, reply) => {
      heat.cancelSlice(req.params.id, ownerOf(req.identity));
      return reply.status(204).send();
    },
  );
};

export default adVizRoutes;
