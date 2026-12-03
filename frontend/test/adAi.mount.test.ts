// @vitest-environment happy-dom
/**
 * AV-4 AD 分析儀表板 AI 功能 + !206 審查 L 項(L1 / L4)掛載測試:
 *   - 權限控管:沒有 netops.ad-insight.ai 時看不到所有 AI 按鈕與 AD 每日摘要卡片
 *   - ad-insight:送出目前期間與 includeMachine;meta.partial / rawFrom 提示資料不完整;關對話框中止串流
 *   - ad-account:C3 / C4 每列「AI 解析」送出 { account, from, to };顯示 fails / lockouts(countsLowerBound 顯示「至少」);404 NETOPS_AD_NO_DATA 顯示「這段期間沒有登入失敗或鎖定」含 requestId
 *   - ad-slice:AdSliceDrawer「AI 解讀這個時段」送出目前 /ad/slice 條件;scan 事件顯示「查詢中」;關抽屜中止串流
 *   - 錯誤處理:400、404、409 NETOPS_AI_DISABLED、429(NETOPS_INSIGHT_BUSY / NETOPS_STREAM_BUSY 依 Retry-After)、503 一律含 requestId
 *   - AD 每日摘要卡片:GET /ai/ad-daily-summary,enabled: false 時不顯示,enabled: true 顯示筆數與摘要並可切換日期(days)
 *   - !206 L1 / L4:帳號異動 / 特權異動下鑽事件 ID 對齊後端;抽屜失敗原因下鑽經 reasonQuery()
 */
import { flushPromises, mount } from '@vue/test-utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { nextTick } from 'vue';
import type { AdAgentsResponse } from '@/api/ad';
import type { AdDailySummaryRecord, AdDailySummaryStatus } from '@/api/ai';
import type { AdInsightResponse, AdSliceResult } from '@/api/adViz';
import { ApiError } from '@/api/gateway';
import { UI } from '@/api/perms';

type OnEvent = (e: { event: string; data: unknown }) => void;

const mocks = vi.hoisted(() => {
  return {
    routerPush: vi.fn(),
    adInsight: vi.fn(),
    adHeatmap: vi.fn(),
    adSlice: vi.fn(),
    adSliceJob: vi.fn(),
    cancelAdSlice: vi.fn(),
    adAgents: vi.fn(),
    adDailySummary: vi.fn(),
    explainCalls: [] as unknown[],
    explainScript: (async () => {}) as (on: OnEvent, signal?: AbortSignal) => Promise<void>,
    perms: new Set<string>([
      'netops.app.access',
      'netops.ad-insight.read',
      'netops.ad.read',
      'netops.ad-log.read',
      'netops.ad-events.read',
      'netops.ad-search.read',
      'netops.ad-insight.ai',
    ]),
    echartsLib: {
      echarts: {
        init: () => ({
          setOption: () => undefined,
          showLoading: () => undefined,
          hideLoading: () => undefined,
          resize: () => undefined,
          on: () => undefined,
          dispose: () => undefined,
        }),
        format: { encodeHTML: (s: string) => String(s) },
      },
      buildTheme: () => ({}),
      themeKey: () => 'light/glass',
      escapeHtml: (s: unknown) =>
        String(s ?? '')
          .replace(/&/g, '&amp;')
          .replace(/</g, '&lt;')
          .replace(/>/g, '&gt;')
          .replace(/"/g, '&quot;')
          .replace(/'/g, '&#39;'),
    },
  };
});

vi.mock('vue-router', () => ({ useRouter: () => ({ push: mocks.routerPush }) }));
vi.mock('@/ui/charts/echarts', () => mocks.echartsLib);
// CR-01:此檔專測 AD AI 互動與串流,避免首次轉譯 marked + DOMPurify 與 9 個 GEChart 重複掛載造成隨機逾時(AiMarkdown 另有 markdownAi.test.ts,GEChart 另有 gechart.mount.test.ts)
vi.mock('@/components/AiMarkdown.vue', async () => {
  const { defineComponent, h } = await import('vue');
  return {
    default: defineComponent({
      name: 'AiMarkdown',
      props: { text: { type: String, default: '' } },
      setup(props) {
        return () => h('article', { class: 'ai-md' }, props.text);
      },
    }),
  };
});
vi.mock('@/ui/charts/GEChart.vue', async () => {
  const { defineComponent, h } = await import('vue');
  return {
    default: defineComponent({
      name: 'GEChart',
      props: { chart: { type: String, default: '' }, option: { type: Object, default: () => ({}) }, height: { type: String, default: '' }, ariaLabel: { type: String, default: '' } },
      emits: ['pick', 'ready'],
      setup(props) {
        return () => h('div', { class: 'g-echart-stub', 'data-chart': props.chart, 'aria-label': props.ariaLabel });
      },
    }),
  };
});
vi.mock('@/api/adViz', async (orig) => ({
  ...(await orig<typeof import('@/api/adViz')>()),
  adInsight: mocks.adInsight,
  adHeatmap: mocks.adHeatmap,
  adSlice: mocks.adSlice,
  adSliceJob: mocks.adSliceJob,
  cancelAdSlice: mocks.cancelAdSlice,
}));
vi.mock('@/api/ad', async (orig) => {
  const actual = await orig<typeof import('@/api/ad')>();
  return {
    ...actual,
    ad: { ...actual.ad, agents: mocks.adAgents },
  };
});
vi.mock('@/api/gateway', async (orig) => ({
  ...(await orig<typeof import('@/api/gateway')>()),
  can: (code: string) => mocks.perms.has(code),
}));
vi.mock('@/api/ai', async (orig) => {
  const actual = await orig<typeof import('@/api/ai')>();
  return {
    ...actual,
    ai: {
      ...actual.ai,
      adDailySummary: mocks.adDailySummary,
      explain: async (body: unknown, on: OnEvent, signal?: AbortSignal) => {
        mocks.explainCalls.push(body);
        await mocks.explainScript(on, signal);
      },
    },
  };
});

import ui from '@/ui';
import { useAdSlice } from '@/composables/adViz';
import { describeExplainError, explainNotices } from '@/composables/useAiExplain';
import AdDailySummaryCard from '@/pages/ad/AdDailySummaryCard.vue';
import AdSliceDrawer from '@/pages/ad/AdSliceDrawer.vue';
import AdInsightPage from '@/pages/ad/Insight.vue';

function sampleInsight(over: Partial<AdInsightResponse> = {}): AdInsightResponse {
  return {
    from: '2026-11-26',
    to: '2026-12-02',
    includeMachine: false,
    bucketSeconds: 3600,
    detailBucketSeconds: 86400,
    coverage: { since: '2026-11-20T00:00:00+08:00', rawFrom: '2026-11-30T00:00:00+08:00', rawPartial: false },
    kpi: {
      total: 500,
      issue: 12,
      fail: 80,
      lockout: 5,
      priv: 2,
      accountChanges: 9,
      prev: { total: 450, issue: 10, fail: 60, lockout: 3, priv: 1, accountChanges: 7 },
      prevFrom: '2026-11-19',
      prevTo: '2026-11-25',
    },
    trend: [{ t: '2026-12-01T08:00:00+08:00', fail: 10, lockout: 1, priv: 0, accountChanges: 2, total: 50 }],
    topFailAccounts: [
      {
        account: 'S101027',
        employeeId: 'S101027',
        machine: false,
        owner: { employeeId: 'S101027', name: '王小明', deptCode: 'IT', department: '資訊部', devices: [] },
        sources: [{ ip: '10.10.2.9', relation: 'other', holder: null }],
        relation: 'other',
        fails: 30,
        failSources: 2,
        topReason: '密碼錯誤 (0xC000006A)',
        lastFailAt: '2026-12-02T01:00:00+08:00',
      },
    ],
    topLockouts: [
      {
        account: 'S102033',
        employeeId: 'S102033',
        machine: false,
        owner: { employeeId: 'S102033', name: '林大華', deptCode: 'RD', department: '研發部', devices: [] },
        sources: [{ ip: '10.10.3.5', relation: 'self', holder: null }],
        relation: 'self',
        lockouts: 6,
        lastLockAt: '2026-12-02T01:30:00+08:00',
        workstations: ['PC-01'],
        max24h: 4,
        repeated: true,
      },
    ],
    failReasons: [{ reason: '密碼錯誤 (0xC000006A)', count: 30 }],
    topFailSources: [{ ip: '10.10.2.9', fails: 30, accounts: 1, holder: null }],
    spray: [{ ip: '10.10.2.9', accounts: 1, fails: 30 }],
    sprayTruncated: false,
    departments: [{ group: 'dept', deptCode: 'IT', department: '資訊部', fails: 30, lockouts: 0, accounts: 1 }],
    accountsTruncated: false,
    privChanges: [],
    privChangesTruncated: false,
    lifecycle: [],
    dcVolume: { computers: ['DC01'], points: [] },
    notes: [],
    generatedAt: '2026-12-02T02:00:00.000Z',
    ...over,
  };
}

function sampleAgents(): AdAgentsResponse {
  return {
    items: [],
    summary: { total: 2, ok: 2, stale: 0, offline: 0, unknown: 0, wrapRisk: 0 },
    staleSec: 600,
    offlineSec: 1800,
    source: 'clickhouse',
  };
}

function sampleDailyRec(over: Partial<AdDailySummaryRecord> = {}): AdDailySummaryRecord {
  return {
    day: '2026-12-01',
    state: 'done',
    tries: 1,
    at: '2026-12-02T00:15:00.000Z',
    result: {
      text: '## 昨日總結\nAD 登入失敗主要集中在 S101027。',
      model: 'qwen-test',
      partial: false,
      clipped: false,
      contextChars: 200,
      counts: { fail: 80, lockout: 5, priv: 2, accountChanges: 9, issue: 12 },
    },
    error: null,
    ...over,
  };
}

function sampleDailyStatus(over: Partial<AdDailySummaryStatus> = {}): AdDailySummaryStatus {
  return {
    enabled: true,
    at: '08:10',
    target: '2026-12-01',
    state: 'done',
    error: null,
    summary: sampleDailyRec(),
    days: [
      { day: '2026-12-01', state: 'done' },
      { day: '2026-11-30', state: 'done' },
    ],
    ...over,
  };
}

function sampleSliceResult(): AdSliceResult {
  return {
    source: 'hot',
    start: '2026-12-01T08:00:00+08:00',
    end: '2026-12-01T09:00:00+08:00',
    filters: { metric: 'fail' },
    summary: { total: 42, fail: 30, lockout: 2, priv: 0, accountChanges: 1, issue: 5 },
    top: {
      accounts: [{ key: 'S101027', count: 30, employeeId: 'S101027', name: '王小明', deptCode: 'IT', department: '資訊部' }],
      sources: [{ key: '10.10.2.9', count: 30 }],
      eventIds: [{ key: 4625, name: '登入失敗', count: 30 }],
      computers: [{ key: 'DC01', count: 42 }],
      reasons: [{ key: '密碼錯誤（0xC000006A）', count: 30 }],
    },
    rows: [],
    rowsLimit: 100,
    rowsTruncated: false,
    seconds: 0.4,
  };
}

beforeEach(() => {
  mocks.routerPush.mockReset();
  mocks.adInsight.mockReset().mockResolvedValue(sampleInsight());
  mocks.adAgents.mockReset().mockResolvedValue(sampleAgents());
  mocks.adDailySummary.mockReset().mockResolvedValue(sampleDailyStatus());
  mocks.adSlice.mockReset().mockResolvedValue({ kind: 'result', result: sampleSliceResult() });
  mocks.cancelAdSlice.mockReset().mockResolvedValue(undefined);
  mocks.explainCalls.length = 0;
  mocks.explainScript = async (on) => {
    on({ event: 'meta', data: { kind: 'ad-insight', model: 'qwen-test', source: 'clickhouse', partial: false, prev: true, contextChars: 100, clipped: false, notes: [], vectorError: false } });
    on({ event: 'content', data: { text: '## 本期摘要\nAD 異常摘要內容' } });
    on({ event: 'done', data: { finish: 'stop', truncated: false } });
  };
  mocks.perms = new Set([
    'netops.app.access',
    'netops.ad-insight.read',
    'netops.ad.read',
    'netops.ad-log.read',
    'netops.ad-events.read',
    'netops.ad-search.read',
    UI.adInsightAi,
  ]);
});

afterEach(() => {
  document.body.innerHTML = '';
});

describe('權限控管(netops.ad-insight.ai)', () => {
  it('缺少 netops.ad-insight.ai 時不顯示儀表板 AI 摘要、每日摘要卡片、C3/C4 AI 解析與抽屜 AI 解讀', async () => {
    mocks.perms.delete(UI.adInsightAi);
    const w = mount(AdInsightPage, { global: { plugins: [ui] }, attachTo: document.body });
    await flushPromises();

    expect(w.text()).not.toContain('AI 摘要本期異常');
    expect(w.text()).not.toContain('AD 每日 AI 摘要');
    expect(w.text()).not.toContain('AI 解析');
    expect(mocks.adDailySummary).not.toHaveBeenCalled();
    w.unmount();

    const s = useAdSlice();
    await s.open({ start: '2026-12-01T08:00:00+08:00', end: '2026-12-01T09:00:00+08:00', metric: 'fail' });
    const dw = mount(AdSliceDrawer, {
      props: { modelValue: true, slice: s, aiPerm: UI.adInsightAi },
      global: { plugins: [ui] },
      attachTo: document.body,
    });
    await flushPromises();
    expect(document.body.textContent).not.toContain('AI 解讀這個時段');
    dw.unmount();
  });
});

describe('儀表板 AI 摘要(kind: ad-insight)', () => {
  it('送出目前期間與 includeMachine;meta.partial / rawFrom 顯示資料不完整提示;關閉對話框中止串流', async () => {
    let aborted = false;
    mocks.explainScript = async (on, signal) => {
      on({
        event: 'meta',
        data: {
          kind: 'ad-insight',
          model: 'qwen-test',
          source: 'clickhouse',
          from: '2026-11-26',
          to: '2026-12-02',
          includeMachine: true,
          rawFrom: '2026-11-30T00:00:00+08:00',
          partial: true,
          prev: false,
          contextChars: 200,
          clipped: false,
          notes: [],
          vectorError: false,
        },
      });
      on({ event: 'content', data: { text: '## 本期摘要\nAD 整體狀況說明' } });
      await new Promise<void>((_r, reject) =>
        signal?.addEventListener('abort', () => {
          aborted = true;
          reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
        }),
      );
    };

    const w = mount(AdInsightPage, { global: { plugins: [ui] }, attachTo: document.body });
    await flushPromises();

    // 開啟「含電腦帳號」開關
    const sw = w.find('input[type="checkbox"]');
    await sw.setValue(true);
    await flushPromises();

    const aiBtn = w.findAll('button').find((b) => b.text().includes('AI 摘要本期異常'))!;
    expect(aiBtn).toBeTruthy();
    await aiBtn.trigger('click');
    await flushPromises();

    expect(mocks.explainCalls).toHaveLength(1);
    const sent = mocks.explainCalls[0] as { kind: string; params: { from: string; to: string; includeMachine: boolean }; think: boolean };
    expect(sent.kind).toBe('ad-insight');
    expect(sent.params.includeMachine).toBe(true);
    expect(sent.params.from).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(sent.params.to).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(sent.think).toBe(false);

    // meta.partial / rawFrom / prev:false 提示(不出現 PA 的 FTP 對帳字樣)
    const bodyText = document.body.textContent ?? '';
    expect(bodyText).toContain('資料不完整');
    expect(bodyText).toContain('2026-11-30');
    expect(bodyText).toContain('前一期資料不足');
    expect(bodyText).not.toContain('FTP 對帳');
    expect(bodyText).toContain('AD 整體狀況說明');

    // 關閉對話框時中止串流
    const closeBtn = Array.from(document.body.querySelectorAll('button')).find((b) => b.getAttribute('aria-label')?.includes('關閉'));
    expect(closeBtn).toBeTruthy();
    closeBtn!.click();
    await flushPromises();
    expect(aborted).toBe(true);
    w.unmount();
  });
});

describe('C3 / C4 帳號 AI 解析(kind: ad-account)', () => {
  it('點擊 C3 列「AI 解析」送出 { account, from, to };顯示 fails / lockouts 與 countsLowerBound「至少」', async () => {
    mocks.explainScript = async (on) => {
      on({
        event: 'meta',
        data: {
          kind: 'ad-account',
          model: 'qwen-test',
          source: 'clickhouse',
          account: 'S101027',
          from: '2026-11-26',
          to: '2026-12-02',
          fails: 2000,
          lockouts: 15,
          countsLowerBound: true,
          rawFrom: '2026-11-30T00:00:00+08:00',
          partial: true,
          truncated: true,
          contextChars: 300,
          clipped: false,
          notes: [],
          vectorError: false,
        },
      });
      on({ event: 'content', data: { text: '## 判斷\n可能為他人電腦嘗試登入' } });
      on({ event: 'done', data: { finish: 'stop', truncated: false } });
    };

    const w = mount(AdInsightPage, { global: { plugins: [ui] }, attachTo: document.body });
    await flushPromises();

    const btn = w.find('button[aria-label="AI 解析帳號 S101027"]');
    expect(btn.exists()).toBe(true);
    await btn.trigger('click');
    await flushPromises();

    expect(mocks.explainCalls).toHaveLength(1);
    const sent = mocks.explainCalls[0] as { kind: string; params: { account: string; from: string; to: string } };
    expect(sent.kind).toBe('ad-account');
    expect(sent.params.account).toBe('S101027');
    expect(sent.params.from).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(sent.params.to).toMatch(/^\d{4}-\d{2}-\d{2}$/);

    const bodyText = document.body.textContent ?? '';
    expect(bodyText).toContain('登入失敗：至少 2,000 次');
    expect(bodyText).toContain('帳號鎖定：至少 15 次');
    expect(bodyText).toContain('可能為他人電腦嘗試登入');
    w.unmount();
  });

  it('404 NETOPS_AD_NO_DATA 顯示「這段期間沒有登入失敗或鎖定」並含 requestId', async () => {
    mocks.explainScript = async () => {
      throw new ApiError(404, 'NETOPS_AD_NO_DATA', '這段期間這個帳號沒有登入失敗或鎖定紀錄', 'req-ad-nodata-999');
    };

    const w = mount(AdInsightPage, { global: { plugins: [ui] }, attachTo: document.body });
    await flushPromises();

    await w.find('button[aria-label="AI 解析帳號 S102033"]').trigger('click');
    await flushPromises();

    const bodyText = document.body.textContent ?? '';
    expect(bodyText).toContain('這段期間沒有登入失敗或鎖定');
    expect(bodyText).toContain('req-ad-nodat');
    w.unmount();
  });
});

describe('時段明細抽屜 AI 解讀(kind: ad-slice)與 RA-04', () => {
  it('送出 /ad/slice 條件;scan 事件顯示「查詢中」;關閉抽屜中止串流;失敗原因下鑽改帶 reason(不帶 q)', async () => {
    let aborted = false;
    mocks.explainScript = async (on, signal) => {
      on({ event: 'scan', data: { label: '查詢時段明細', source: 'clickhouse', step: 'slice', waiting: true } });
      await new Promise<void>((_r, reject) =>
        signal?.addEventListener('abort', () => {
          aborted = true;
          reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
        }),
      );
    };

    const s = useAdSlice();
    await s.open({ start: '2026-12-01T08:00:00+08:00', end: '2026-12-01T09:00:00+08:00', metric: 'fail', account: 'S101027' });

    const dw = mount(AdSliceDrawer, {
      props: { modelValue: true, slice: s, aiPerm: UI.adInsightAi },
      global: { plugins: [ui] },
      attachTo: document.body,
    });
    await flushPromises();

    // RA-04:切到「失敗原因」分頁並點擊項目 → 下鑽改帶 reason 原文與 excludeNoAccount=true,不帶 q
    const reasonTab = Array.from(document.body.querySelectorAll<HTMLButtonElement>('button[role="tab"]')).find((b) => b.textContent?.includes('失敗原因'))!;
    reasonTab.click();
    await nextTick();
    const barBtn = Array.from(document.body.querySelectorAll<HTMLButtonElement>('button')).find((b) => b.textContent?.includes('密碼錯誤（0xC000006A）'))!;
    barBtn.click();
    await flushPromises();
    const reasonCall = mocks.routerPush.mock.calls.at(-1)?.[0] as { path: string; query: Record<string, string> };
    expect(reasonCall.path).toBe('/ad/search');
    expect(reasonCall.query.eventId).toBe('4625,4771,4776');
    expect(reasonCall.query.reason).toBe('密碼錯誤（0xC000006A）');
    expect(reasonCall.query.excludeNoAccount).toBe('true');
    expect(reasonCall.query.q).toBeUndefined();

    // 點「AI 解讀」→ 送出 ad-slice 並顯示 scan「查詢中」
    const aiBtn = Array.from(document.body.querySelectorAll('button')).find((b) => b.textContent?.trim() === 'AI 解讀')!;
    aiBtn.click();
    await nextTick();

    expect(mocks.explainCalls).toEqual([
      {
        kind: 'ad-slice',
        params: { start: '2026-12-01T08:00:00+08:00', end: '2026-12-01T09:00:00+08:00', metric: 'fail', account: 'S101027' },
        think: false,
      },
    ]);
    const status = document.body.querySelector('[role="status"][aria-live="polite"]');
    expect(status?.textContent).toContain('時段明細還在查詢');

    // 關閉抽屜 → 中止串流
    await dw.setProps({ modelValue: false });
    await flushPromises();
    expect(aborted).toBe(true);
    dw.unmount();
  });
});

describe('錯誤處理(400 / 404 / 409 / 429 Retry-After / 503 一律含 requestId)', () => {
  it('describeExplainError 正確格式化各類錯誤並附 requestId', () => {
    expect(describeExplainError(new ApiError(400, 'VALIDATION_FAILED', '參數驗證失敗', 'req-400-123456', [{ field: 'account', message: '帳號不正確' }]))).toContain('req-400-1234');
    expect(describeExplainError(new ApiError(404, 'NETOPS_AD_NO_DATA', '原訊息', 'req-404-123456'))).toBe('這段期間沒有登入失敗或鎖定(requestId req-404-1234)');
    expect(describeExplainError(new ApiError(409, 'NETOPS_AI_DISABLED', '尚未設定 AI 服務', 'req-409-123456'))).toContain('req-409-1234');
    const busyInsight = describeExplainError(new ApiError(429, 'NETOPS_INSIGHT_BUSY', '儀表板查詢較多', 'req-429-111111', { retryAfter: 5 }));
    expect(busyInsight).toContain('5 秒');
    expect(busyInsight).toContain('req-429-1111');
    const busyStream = describeExplainError(new ApiError(429, 'NETOPS_STREAM_BUSY', 'AI 同時回答數已達上限', 'req-429-222222', { retryAfter: 12 }));
    expect(busyStream).toContain('12 秒');
    expect(busyStream).toContain('req-429-2222');
    expect(describeExplainError(new ApiError(503, 'NETOPS_CLICKHOUSE_UNAVAILABLE', 'ClickHouse 無法使用', 'req-503-123456'))).toContain('req-503-1234');
  });

  it('explainNotices 針對 ad-insight / ad-account / ad-slice 正確產出資料不完整提示', () => {
    const insNotices = explainNotices({
      kind: 'ad-insight',
      model: 'm',
      source: 'clickhouse',
      partial: true,
      rawFrom: '2026-11-30T00:00:00+08:00',
      prev: false,
      contextChars: 100,
      clipped: true,
      notes: [],
      vectorError: false,
    });
    expect(insNotices.map((n) => n.text).join('|')).toMatch(/2026-11-30.*前一期資料不足.*只送前面的部分/);
  });
});

describe('AD 每日 AI 摘要卡片(GET /ai/ad-daily-summary)', () => {
  it('enabled: false 時不顯示整張卡片', async () => {
    mocks.adDailySummary.mockResolvedValueOnce(sampleDailyStatus({ enabled: false, state: 'disabled', summary: null, days: [] }));
    const w = mount(AdDailySummaryCard, { global: { plugins: [ui] }, attachTo: document.body });
    await flushPromises();
    expect(w.find('.ad-daily-summary').exists()).toBe(false);
    expect(w.text().trim()).toBe('');
    w.unmount();
  });

  it('enabled: true 時顯示摘要、AD 五項筆數、可展開全文，並可切換日期(days)', async () => {
    mocks.adDailySummary.mockResolvedValueOnce(sampleDailyStatus());
    mocks.adDailySummary.mockResolvedValueOnce(
      sampleDailyStatus({
        summary: sampleDailyRec({
          day: '2026-11-30',
          result: { ...sampleDailyRec().result!, text: '## 昨日總結\n11/30 的 AD 摘要' },
        }),
      }),
    );

    const w = mount(AdDailySummaryCard, { global: { plugins: [ui] }, attachTo: document.body });
    await flushPromises();

    expect(mocks.adDailySummary).toHaveBeenCalledWith(undefined);
    expect(w.text()).toContain('AD 每日 AI 摘要');
    expect(w.text()).toContain('登入失敗 80');
    expect(w.text()).toContain('帳號鎖定 5');
    expect(w.text()).toContain('特權異動 2');
    expect(w.text()).toContain('帳號異動 9');
    expect(w.text()).toContain('需注意事件 12');
    expect(w.find('.ai-md').text()).toContain('S101027');

    // 展開全文
    const expandBtn = w.findAll('button').find((b) => b.text() === '展開全文')!;
    expect(expandBtn.attributes('aria-expanded')).toBe('false');
    await expandBtn.trigger('click');
    expect(w.findAll('button').find((b) => b.text() === '收合')!.attributes('aria-expanded')).toBe('true');

    // 切換日期到 2026-11-30
    const sel = w.find('select');
    await sel.setValue('2026-11-30');
    await flushPromises();
    expect(mocks.adDailySummary).toHaveBeenLastCalledWith('2026-11-30');
    expect(w.find('.ai-md').text()).toContain('11/30 的 AD 摘要');
    w.unmount();
  });
});

describe('!206 審查 L1 / CR-07:帳號異動與特權異動指標卡下鑽條件與後端一致', () => {
  it('點擊特權群組異動送出 privileged=true(不帶群組 eventId 清單);帳號異動送出與後端一致的 eventId', async () => {
    const w = mount(AdInsightPage, { global: { plugins: [ui] }, attachTo: document.body });
    await flushPromises();

    const privBtn = w.findAll('button.ad-kpi-card').find((b) => b.text().includes('特權群組異動'))!;
    await privBtn.trigger('click');
    const privCall = mocks.routerPush.mock.calls.at(-1)?.[0] as { path: string; query: Record<string, string> };
    expect(privCall.path).toBe('/ad/search');
    expect(privCall.query.privileged).toBe('true');
    expect(privCall.query.eventId).toBeUndefined();

    const accBtn = w.findAll('button.ad-kpi-card').find((b) => b.text().includes('帳號異動'))!;
    await accBtn.trigger('click');
    expect(mocks.routerPush).toHaveBeenLastCalledWith(
      expect.objectContaining({
        path: '/ad/search',
        query: expect.objectContaining({
          eventId: '4720,4722,4725,4726,4724,4738,4781,4767,4741,4743,4727,4731,4754,4728,4729,4732,4733,4756,4757,4704,4794',
        }),
      }),
    );
    w.unmount();
  });
});
