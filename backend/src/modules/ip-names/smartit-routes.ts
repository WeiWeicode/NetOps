/**
 * IP 對照表 SmartIT 比對(AV-1;AD-VIZ-PLAN §4.2,需求方 Q3、Q5)
 *   讀取狀態 / 待確認:netops.ip-name.read;立即比對、確認、取消:netops.ip-name.write(沿用對照表權限,不新增權限代碼)
 *   內容含姓名、部門、工號(個資):稽核一律 x-audit-level meta;不寫含內容的日誌
 */
import type { FastifyPluginAsync } from 'fastify';
import { AppError } from '../../errors.js';
import { looseObject, NO_CONTENT } from '../../shared/schemas.js';
import type { SmartItSyncService } from './smartit-sync.js';

const ID = { type: 'object', required: ['id'], properties: { id: { type: 'string', format: 'uuid' } } } as const;
const TAG = ['IP 對照表'];

const smartItRoutes: FastifyPluginAsync<{ sync: SmartItSyncService }> = async (app, { sync }) => {
  const author = (identity: { emp?: string; name?: string } | null) => {
    const who = [identity?.emp, identity?.name].filter(Boolean).join(' ');
    if (!who) throw new AppError(403, 'NETOPS_IP_NAME_AUTHOR_UNKNOWN', '無法識別修改人(沒有工號與姓名),不能修改對照表');
    return who;
  };

  app.get(
    '/v1/ip-name-smartit-status',
    {
      schema: {
        operationId: 'netops.ip-name-smartit.status',
        summary: '查詢 SmartIT 比對狀態',
        description:
          'SmartIT / NaNa 比對(AV-1)的狀態:enabled(主機是否設定 SmartIT 資料庫)、scheduleAt(每天自動比對時間)、nextRunAt、running、lastRunAt、lastSuccessAt、' +
          'lastError({ code, message, at },連線失敗時)、lastResult(最近一次成功比對的 counts、stats,沒有待確認時也保留)、pending(待確認摘要 { id, createdAt, trigger, counts: { added, changed, unchanged, touched, warnings }, stale });沒有待確認時 pending 為 null。' +
          '頁面上方用它顯示「SmartIT 有 N 筆差異待確認」。未啟用時 enabled = false(不是錯誤)。不改變資料。',
        tags: TAG,
        'x-permission': 'netops.ip-name.read',
        'x-audit-level': 'meta',
        'x-gherkin': [
          '場景: 查詢比對狀態',
          '  假如 使用者擁有 netops.ip-name.read',
          '  當 呼叫 GET /api/netops/ip-name-smartit-status',
          '  那麼 回應 200',
          '  而且 回應含 enabled、lastSuccessAt、lastError、pending',
          '',
          '場景: 主機沒有設定 SmartIT',
          '  假如 netops-api 沒有 SMARTIT_DB_HOST',
          '  當 呼叫 GET /api/netops/ip-name-smartit-status',
          '  那麼 回應 200',
          '  而且 enabled 為 false',
          '',
          '場景: 檢視者不能看',
          '  假如 使用者只有 netops-viewer 角色',
          '  當 呼叫 GET /api/netops/ip-name-smartit-status',
          '  那麼 回應 403',
        ].join('\n'),
        response: { 200: looseObject('{ enabled, scheduleAt, nextRunAt, running, lastRunAt, lastSuccessAt, lastError, lastResult, pending }') },
      },
    },
    async () => sync.status(),
  );

  app.post(
    '/v1/ip-name-smartit-comparisons',
    {
      schema: {
        operationId: 'netops.ip-name-smartit.compare',
        summary: '立即比對 SmartIT',
        description:
          '在背景讀 SmartIT(電腦、IP、UserID、最後回報)與 NaNa(姓名、部門代號、部門名稱),和對照表比對,內容不同的產生待確認結果(不寫入對照表);' +
          '內容相同、只有最後回報時間較新的列直接更新 lastSeenAt(不需確認、不改其他欄位,counts.touched)。' +
          '回 202 與目前狀態(running = true);用 GET /ip-name-smartit-status 查完成與錯誤。已在比對中時不重複執行。' +
          '新的比對會取代舊的待確認結果。主機沒有設定 SmartIT 時回 503 NETOPS_SMARTIT_DISABLED;上一次比對結束 60 秒內回 429 NETOPS_SMARTIT_TOO_SOON。',
        tags: TAG,
        'x-permission': 'netops.ip-name.write',
        'x-audit-level': 'meta',
        'x-gherkin': [
          '場景: 立即比對',
          '  假如 使用者擁有 netops.ip-name.write',
          '  當 呼叫 POST /api/netops/ip-name-smartit-comparisons',
          '  那麼 回應 202',
          '  而且 比對完成後 GET /api/netops/ip-name-smartit-status 的 pending 有差異筆數',
          '  而且 對照表的姓名、部門、設備還沒有改變',
          '',
          '場景: 只有回報時間較新時直接更新',
          '  假如 對照表 10.1.2.3 的工號、姓名、部門、設備都和 SmartIT 相同',
          '  而且 SmartIT 的最後回報時間比對照表的 lastSeenAt 新',
          '  當 比對完成',
          '  那麼 10.1.2.3 的 lastSeenAt 更新為 SmartIT 的回報時間',
          '  而且 其他欄位不變、不進待確認清單',
          '',
          '場景: 未啟用',
          '  假如 netops-api 沒有 SMARTIT_DB_HOST',
          '  當 呼叫 POST /api/netops/ip-name-smartit-comparisons',
          '  那麼 回應 503 NETOPS_SMARTIT_DISABLED',
          '',
          '場景: 剛比對完又按立即比對',
          '  假如 上一次比對在 60 秒內結束',
          '  當 呼叫 POST /api/netops/ip-name-smartit-comparisons',
          '  那麼 回應 429 NETOPS_SMARTIT_TOO_SOON',
        ].join('\n'),
        response: { 202: looseObject('比對狀態(同 GET /ip-name-smartit-status)') },
      },
    },
    async (_req, reply) => reply.status(202).send(sync.compareNow()),
  );

  app.get(
    '/v1/ip-name-smartit-pending',
    {
      schema: {
        operationId: 'netops.ip-name-smartit.pending',
        summary: '查詢 SmartIT 待確認的差異',
        description:
          '最近一次比對的待確認結果:{ id, createdAt, trigger, baseVersion, stale, counts, stats, added: [對照], changed: [{ before, after, fields }], warnings: [{ kind, ip, account, message }] }。' +
          'added 是新 IP;changed 是 IP 相同、內容不同(原本 → 新值,fields 是改變的欄位);對照表有、SmartIT 沒有的列不列出也不刪除。' +
          'warnings.kind:not-employee(UserID 不是工號格式)、not-in-nana(NaNa 查不到)、multi-dept、ip-conflict(同一 IP 多位使用者)、overwrite-manual(會覆蓋人工建立的列)、invalid-ip、invalid-time。' +
          'stale = true 表示比對後對照表已被修改,確認會回 409,要重新比對。沒有待確認時回 404 NETOPS_SMARTIT_PENDING_NOT_FOUND。不改變資料。',
        tags: TAG,
        'x-permission': 'netops.ip-name.read',
        'x-audit-level': 'meta',
        'x-gherkin': [
          '場景: 看會被覆蓋的列',
          '  假如 對照表的 10.10.1.5 姓名是舊格式,且 SmartIT 比對已完成',
          '  當 呼叫 GET /api/netops/ip-name-smartit-pending',
          '  那麼 回應 200',
          '  而且 changed 列出 10.10.1.5 的原本與新值',
          '',
          '場景: 沒有待確認',
          '  當 呼叫 GET /api/netops/ip-name-smartit-pending',
          '  那麼 回應 404 NETOPS_SMARTIT_PENDING_NOT_FOUND',
        ].join('\n'),
        response: { 200: looseObject('{ id, createdAt, trigger, baseVersion, stale, counts, stats, added, changed, warnings }') },
      },
    },
    async () => sync.pending(),
  );

  app.post<{ Params: { id: string }; Body: { ips?: string[] } | undefined }>(
    '/v1/ip-name-smartit-pending/:id/confirm',
    {
      schema: {
        operationId: 'netops.ip-name-smartit.confirm',
        summary: '確認 SmartIT 差異寫入對照表',
        description:
          '把待確認的差異寫入對照表(source = smartit,lastSeenAt = SmartIT 最後回報時間,修改人 = 登入者)。ips 省略 = 全部;帶 ips 只寫入這些 IP,其餘不動。' +
          '確認後待確認結果清除(其餘未勾選的要重新比對)。回 { added, changed, skipped, total }。' +
          'id 不是目前的待確認結果回 404 NETOPS_SMARTIT_PENDING_NOT_FOUND;比對後對照表被改過回 409 NETOPS_SMARTIT_STALE;ips 有不在清單裡的回 400 VALIDATION_FAILED。',
        tags: TAG,
        'x-permission': 'netops.ip-name.write',
        'x-audit-level': 'meta',
        'x-gherkin': [
          '場景: 全部確認',
          '  假如 SmartIT 比對有 2 筆新增、1 筆覆蓋',
          '  當 呼叫 POST /api/netops/ip-name-smartit-pending/{id}/confirm',
          '  那麼 回應 200',
          '  而且 對照表新增 2 筆、覆蓋 1 筆,其他列不變',
          '',
          '場景: 只確認勾選的',
          '  當 呼叫 POST /api/netops/ip-name-smartit-pending/{id}/confirm 帶 ips ["10.10.1.5"]',
          '  那麼 回應 200',
          '  而且 只有 10.10.1.5 被寫入',
          '',
          '場景: 比對後對照表被改過',
          '  假如 比對之後有人新增了一筆',
          '  當 呼叫 POST /api/netops/ip-name-smartit-pending/{id}/confirm',
          '  那麼 回應 409 NETOPS_SMARTIT_STALE',
        ].join('\n'),
        params: ID,
        body: {
          type: ['object', 'null'],
          additionalProperties: false,
          properties: { ips: { type: 'array', minItems: 1, maxItems: 20000, uniqueItems: true, items: { type: 'string', maxLength: 15, pattern: '^\\d{1,3}(\\.\\d{1,3}){3}$' } } },
        },
        response: { 200: looseObject('{ added, changed, skipped, total }') },
      },
    },
    async (req) => sync.confirm(req.params.id, req.body?.ips, author(req.identity)),
  );

  app.delete<{ Params: { id: string } }>(
    '/v1/ip-name-smartit-pending/:id',
    {
      schema: {
        operationId: 'netops.ip-name-smartit.discard',
        summary: '略過 SmartIT 待確認的差異',
        description: '丟棄待確認結果(不寫入對照表);不存在或不是目前的結果也回 204(冪等)。下一次自動或手動比對會重新產生。',
        tags: TAG,
        'x-permission': 'netops.ip-name.write',
        'x-audit-level': 'meta',
        'x-gherkin': ['場景: 略過差異', '  當 呼叫 DELETE /api/netops/ip-name-smartit-pending/{id}', '  那麼 回應 204', '  而且 對照表不變'].join('\n'),
        params: ID,
        response: NO_CONTENT,
      },
    },
    async (req, reply) => {
      sync.discard(req.params.id);
      return reply.status(204).send();
    },
  );
};

export default smartItRoutes;
