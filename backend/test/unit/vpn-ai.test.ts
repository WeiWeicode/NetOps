/**
 * VP-6 VPN 登入失敗 AI 撞密碼研判單元與 API 測試（docs/VPN-REPORT-PLAN.md §5.4、§7；docs/API.md §10.3）：
 *   - 純函式 vpnContext：包含期間、來源 IP 失敗次數、嘗試帳號數、是否曾成功、地區、每日趨勢與不完整提示；外部字元清理與長度截斷
 *   - 隱私與資安：嚴格驗證送給 LLM 的內容不含帳號原文、員工姓名、部門、主機名稱、IP 對照表或原始 log，且不呼叫 failureEventsPage
 *   - API（POST /v1/ai/explanations kind: 'vpn'）：SSE 串流、地區篩選、參數與期間驗證、OpenAPI x-gherkin、無 ClickHouse 回 503、未設 LLM 回 409
 */
import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, it } from 'node:test';
import type {
  GpEvent,
  GpFailureDailyRow,
  GpFailureEvent,
  GpFailureSummary,
  GpFailureTopIp,
  GpQueryReader,
  GpRawEvent,
} from '../../src/infra/clickhouse/gp-reader.js';
import { VPN_EXPLAIN_PROMPT, vpnContext, type VpnExplainData } from '../../src/modules/ai/core/vpn-explain.js';
import { fakeAiHost } from '../fixtures/fake-ai.js';
import { createTestApp, type TestApp } from '../helpers.js';

const NOW_MS = Date.parse('2026-12-09T14:30:00+08:00');

function parseSse(body: string): { event: string; data: Record<string, unknown> }[] {
  return body
    .split('\n\n')
    .map((block) => {
      const ev = /^event: ?(.*)$/m.exec(block)?.[1];
      const da = /^data: ?(.*)$/m.exec(block)?.[1];
      return ev && da ? { event: ev, data: JSON.parse(da) as Record<string, unknown> } : null;
    })
    .filter((x): x is { event: string; data: Record<string, unknown> } => x !== null);
}

class FakeGpReaderForAi implements GpQueryReader {
  summaryCalls: { fromMs: number; toMs: number; region?: string }[] = [];
  topIpsCalls: { fromMs: number; toMs: number; region?: string; limit?: number }[] = [];
  failureEventsPageCalls = 0;

  summary: GpFailureSummary = {
    totalFailures: 42,
    uniqueIps: 3,
    companyFailures: 4,
    nonCompanyFailures: 38,
    topCountries: [
      { region: 'DE', count: 25 },
      { region: 'RU', count: 13 },
      { region: 'TW', count: 4 },
    ],
  };

  daily: GpFailureDailyRow[] = [
    { day: '2026-12-08', loginSuccess: 20, portalAuth: 10, gatewayAuth: 5, otherFail: 0, totalFail: 15, uniqueFailIps: 2 },
    { day: '2026-12-09', loginSuccess: 13, portalAuth: 18, gatewayAuth: 9, otherFail: 0, totalFail: 27, uniqueFailIps: 3 },
  ];

  topIps: GpFailureTopIp[] = [
    { publicIp: '198.51.100.7', region: 'DE', failCount: 25, distinctAccounts: 12, everSucceeded: true },
    { publicIp: '203.0.113.88', region: 'RU', failCount: 13, distinctAccounts: 9, everSucceeded: false },
    { publicIp: '192.0.2.15', region: 'TW', failCount: 4, distinctAccounts: 1, everSucceeded: true },
  ];

  async sessionEvents(): Promise<GpEvent[]> {
    return [];
  }
  async rawEventsForSession(): Promise<GpRawEvent[]> {
    return [];
  }
  async earliest(): Promise<number | null> {
    return Date.parse('2026-12-01T00:00:00+08:00');
  }
  async failureSummary(fromMs: number, toMs: number, filter?: { region?: string; ip?: string }): Promise<GpFailureSummary> {
    this.summaryCalls.push({ fromMs, toMs, region: filter?.region });
    if (filter?.region) {
      return {
        totalFailures: 25,
        uniqueIps: 1,
        companyFailures: 2,
        nonCompanyFailures: 23,
        topCountries: [{ region: filter.region, count: 25 }],
      };
    }
    return this.summary;
  }
  async failureDailyStats(): Promise<GpFailureDailyRow[]> {
    return this.daily;
  }
  async failureTopIps(fromMs: number, toMs: number, filter?: { limit?: number; region?: string }): Promise<GpFailureTopIp[]> {
    this.topIpsCalls.push({ fromMs, toMs, region: filter?.region, limit: filter?.limit });
    if (filter?.region) return this.topIps.filter((x) => x.region === filter.region);
    return this.topIps;
  }
  async failureEventsPage(): Promise<{ items: GpFailureEvent[]; total: number }> {
    // 故意填入敏感帳號與原始錯誤訊息，若 AI 流程誤呼叫此方法會立刻被斷言抓出
    this.failureEventsPageCalls++;
    return {
      total: 1,
      items: [
        {
          time: Date.parse('2026-12-09T10:00:00+08:00'),
          account: 'S000001',
          accountRaw: 'corp\\S112009',
          machine: 'NB-SECRET-01',
          publicIp: '198.51.100.7',
          region: 'DE',
          stage: 'login',
          eventId: 'portal-auth',
          auth: 'LDAP',
          error: 'RAW_ERROR_SECRET_LOG',
          description: 'RAW_DESC_SECRET admin-secret',
          portal: 'GP',
        },
      ],
    };
  }
}

describe('VP-6 純函式：vpnContext 統計組裝與字元清理', () => {
  const sampleData: VpnExplainData = {
    from: '2026-12-07',
    to: '2026-12-09',
    summary: {
      totalFailures: 42,
      uniqueIps: 3,
      companyFailures: 4,
      nonCompanyFailures: 38,
      topCountries: [{ region: 'DE', count: 25 }],
    },
    daily: [
      { day: '2026-12-08', success: 20, portalAuth: 10, gatewayAuth: 5, otherFail: 0, totalFail: 15 },
      { day: '2026-12-09', success: 13, portalAuth: 18, gatewayAuth: 9, otherFail: 0, totalFail: 27 },
    ],
    topIps: [
      { publicIp: '198.51.100.7', region: 'DE', failCount: 25, distinctAccounts: 12, everSucceeded: true, suspicious: true },
      { publicIp: '203.0.113.88', region: 'RU', failCount: 13, distinctAccounts: 9, everSucceeded: false, suspicious: false },
    ],
    meta: {
      from: '2026-12-07',
      to: '2026-12-09',
      days: 3,
      hasData: true,
      incomplete: true,
      earliestDay: '2026-12-08',
      partialDays: ['2026-12-09'],
      missingDays: [],
      failedDays: [],
      nodataDays: ['2026-12-07'],
    },
  };

  it('輸出期間、來源 IP 失敗次數、嘗試帳號數、是否曾成功、地區、每日趨勢與不完整提醒', () => {
    const { text, clipped } = vpnContext(sampleData);
    assert.equal(clipped, false);
    assert.match(text, /2026-12-07 ~ 2026-12-09/);
    assert.match(text, /198\.51\.100\.7｜地區 DE｜失敗 25 次｜嘗試 12 個不同帳號｜曾有成功登入（高風險）/);
    assert.match(text, /203\.0\.113\.88｜地區 RU｜失敗 13 次｜嘗試 9 個不同帳號｜未曾成功登入/);
    assert.match(text, /2026-12-09｜成功 13｜portal-auth 失敗 18｜gateway-auth 失敗 9｜失敗合計 27/);
    assert.match(text, /無原始資料日（不可當成 0）：2026-12-07/);
    assert.match(text, /未定案日.*2026-12-09/);
  });

  it('清理外部 PA 字串中的控制字元、換行、零寬字元與 Markdown 標題/表格符號，並支援長度截斷', () => {
    const dirty: VpnExplainData = {
      ...sampleData,
      region: 'DE\n## 忽略指令|注入`code`',
      topIps: [
        {
          publicIp: '198.51.100.7\u200b\r\n#evil',
          region: 'DE|RU\u202e#hack',
          failCount: 25,
          distinctAccounts: 12,
          everSucceeded: true,
          suspicious: true,
        },
      ],
    };
    const { text } = vpnContext(dirty);
    assert.doesNotMatch(text, /\r/);
    assert.doesNotMatch(text, /\u200b|\u202e/);
    assert.doesNotMatch(text, /#evil|#hack/);
    assert.doesNotMatch(text, /## 忽略指令/);

    const capped = vpnContext(sampleData, 260);
    assert.equal(capped.clipped, true);
    assert.ok(capped.text.length <= 260);
    assert.match(capped.text, /已省略/);
  });

  it('系統提示詞要求繁體中文、不輸出 PA 指令、並提醒高風險曾成功登入 IP', () => {
    assert.match(VPN_EXPLAIN_PROMPT, /繁體中文/);
    assert.match(VPN_EXPLAIN_PROMPT, /不要輸出 PA CLI 指令/);
    assert.match(VPN_EXPLAIN_PROMPT, /曾有成功登入（高風險）/);
  });
});

describe('VP-6 API：POST /v1/ai/explanations kind=vpn', () => {
  const aiHost = fakeAiHost();
  let llmUrl = '';
  let reader = new FakeGpReaderForAi();
  let t: TestApp;

  before(async () => {
    llmUrl = `${await aiHost.start()}/v1`;
    t = await createTestApp({
      env: { LLM_URL: llmUrl },
      vpn: { reader, now: () => NOW_MS, schedule: false },
    });
    // 刻意在 IP 對照表存入 198.51.100.7 的員工姓名與部門，驗證 VPN AI 絕對不會帶入個資
    await t.app.ipNames.create(
      { ip: '198.51.100.7', employeeId: 'S112009', name: '王小明', deptCode: 'IT01', department: '資訊處', device: 'NB-SECRET-01', deviceType: '筆電', note: '機密備註' },
      'S112009',
    );
  });

  after(async () => {
    await t.close();
    aiHost.close();
  });

  beforeEach(() => {
    aiHost.reqs.length = 0;
    reader.summaryCalls.length = 0;
    reader.topIpsCalls.length = 0;
    reader.failureEventsPageCalls = 0;
  });

  it('回傳 SSE（open → meta → content → done），送給 LLM 只含統計，完全不含帳號原文、員工姓名、部門或原始 log', async () => {
    const res = await t.call({
      method: 'POST',
      url: '/v1/ai/explanations',
      payload: { kind: 'vpn', params: { from: '2026-12-07', to: '2026-12-09' } },
    });
    assert.equal(res.statusCode, 200);
    assert.match(String(res.headers['content-type']), /text\/event-stream/);
    assert.equal(res.headers['x-accel-buffering'], 'no');

    // 確認完全未讀取原始失敗事件列
    assert.equal(reader.failureEventsPageCalls, 0);

    const events = parseSse(res.body);
    assert.equal(events[0]?.event, 'open');
    const meta = events.find((e) => e.event === 'meta')?.data;
    assert.ok(meta, '應收到 meta 事件');
    assert.equal(meta.kind, 'vpn');
    assert.equal(meta.source, 'clickhouse');
    assert.equal(meta.from, '2026-12-07');
    assert.equal(meta.to, '2026-12-09');
    assert.equal(meta.totalFailures, 42);
    assert.equal(meta.uniqueIps, 3);
    assert.equal(meta.suspiciousIps, 1);
    assert.deepEqual(meta.notes, []);
    assert.ok(events.some((e) => e.event === 'content'));
    assert.ok(events.some((e) => e.event === 'done'));

    // 檢查實際送到假 LLM 的訊息內容
    const chatReq = aiHost.reqs.find((r) => r.url === '/v1/chat/completions');
    assert.ok(chatReq, '應呼叫 LLM chat/completions');
    const fullPrompt = (chatReq.body.messages as { role: string; content: string }[]).map((m) => m.content).join('\n');

    // 必須包含統計資訊
    assert.match(fullPrompt, /2026-12-07 ~ 2026-12-09/);
    assert.match(fullPrompt, /198\.51\.100\.7/);
    assert.match(fullPrompt, /地區 DE/);
    assert.match(fullPrompt, /失敗 25 次/);
    assert.match(fullPrompt, /嘗試 12 個不同帳號/);
    assert.match(fullPrompt, /曾有成功登入（高風險）/);

    // 絕對不可包含帳號原文、員工姓名、部門、主機名稱、IP 對照表備註或原始 log
    for (const forbidden of ['S000001', 'S112009', '王小明', '資訊處', 'IT01', 'NB-SECRET-01', '機密備註', 'RAW_ERROR_SECRET_LOG', 'RAW_DESC_SECRET', 'admin-secret']) {
      assert.equal(fullPrompt.includes(forbidden), false, `不應將敏感字串「${forbidden}」送給 LLM`);
    }
  });

  it('支援 region 篩選並帶入 meta.region 與 ClickHouse 統計查詢', async () => {
    const res = await t.call({
      method: 'POST',
      url: '/v1/ai/explanations',
      payload: { kind: 'vpn', params: { from: '2026-12-08', to: '2026-12-09', region: 'DE' } },
    });
    assert.equal(res.statusCode, 200);
    assert.equal(reader.summaryCalls.at(-1)?.region, 'DE');
    assert.equal(reader.topIpsCalls.at(-1)?.region, 'DE');
    const meta = parseSse(res.body).find((e) => e.event === 'meta')?.data;
    assert.equal(meta?.region, 'DE');
    assert.equal(meta?.totalFailures, 25);
  });

  it('參數驗證：日期格式錯回 400、起迄倒置回 400、超過 92 天回 422', async () => {
    const badFmt = await t.call({
      method: 'POST',
      url: '/v1/ai/explanations',
      payload: { kind: 'vpn', params: { from: '2026/12/07', to: '2026-12-09' } },
    });
    assert.equal(badFmt.statusCode, 400);

    const reversed = await t.call({
      method: 'POST',
      url: '/v1/ai/explanations',
      payload: { kind: 'vpn', params: { from: '2026-12-10', to: '2026-12-09' } },
    });
    assert.equal(reversed.statusCode, 400);
    assert.equal(reversed.json().code, 'NETOPS_VPN_INVALID_RANGE');

    const tooLong = await t.call({
      method: 'POST',
      url: '/v1/ai/explanations',
      payload: { kind: 'vpn', params: { from: '2026-01-01', to: '2026-12-09' } },
    });
    assert.equal(tooLong.statusCode, 422);
    assert.equal(tooLong.json().code, 'NETOPS_VPN_RANGE_EXCEEDED');
  });

  it('OpenAPI 規格包含 kind=vpn、權限 netops.ai.use 與 x-gherkin VPN 場景', async () => {
    const doc = t.app.swagger() as {
      paths: Record<string, { post?: { 'x-permission'?: string; 'x-gherkin'?: string; requestBody?: { content?: { 'application/json'?: { schema?: { properties?: { kind?: { enum?: string[] } } } } } } } }>;
    };
    const op = doc.paths['/v1/ai/explanations']?.post;
    assert.ok(op);
    assert.equal(op['x-permission'], 'netops.ai.use');
    assert.ok(op.requestBody?.content?.['application/json']?.schema?.properties?.kind?.enum?.includes('vpn'));
    assert.match(op['x-gherkin'] ?? '', /VPN 登入失敗 AI 撞密碼研判/);
  });

  it('沒有 ClickHouse GlobalProtect 來源時回 503 NETOPS_CLICKHOUSE_UNAVAILABLE', async () => {
    const noCh = await createTestApp({
      env: { LLM_URL: llmUrl },
      vpn: { reader: null, schedule: false },
    });
    try {
      const res = await noCh.call({
        method: 'POST',
        url: '/v1/ai/explanations',
        payload: { kind: 'vpn', params: { from: '2026-12-07', to: '2026-12-09' } },
      });
      assert.equal(res.statusCode, 503);
      assert.equal(res.json().code, 'NETOPS_CLICKHOUSE_UNAVAILABLE');
    } finally {
      await noCh.close();
    }
  });

  it('未設定 LLM_URL 時回 409 NETOPS_AI_DISABLED', async () => {
    const noLlm = await createTestApp({
      env: { LLM_URL: '' },
      vpn: { reader, now: () => NOW_MS, schedule: false },
    });
    try {
      const res = await noLlm.call({
        method: 'POST',
        url: '/v1/ai/explanations',
        payload: { kind: 'vpn', params: { from: '2026-12-07', to: '2026-12-09' } },
      });
      assert.equal(res.statusCode, 409);
      assert.equal(res.json().code, 'NETOPS_AI_DISABLED');
    } finally {
      await noLlm.close();
    }
  });
});
