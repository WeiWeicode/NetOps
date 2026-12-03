// @vitest-environment happy-dom
/**
 * AV-4 AD 分析儀表板(儀表板 C1–C11 + 熱力圖 + 時段明細抽屜)掛載與邏輯測試:
 *   - 權限隱藏:缺少 netops.ad-insight.read 時不顯示選單、路由守衛導向 /403;具備時顯示於 AD 網域群組
 *   - C1–C11:前一期比較(prev=null 不顯示增減)、第 6 張 DC Agent 卡(含 424 降級)、coverage.rawPartial 與 *Truncated 提示、includeMachine 開關
 *   - C3 relation 標示:self(本人電腦) / other(他人電腦,醒目) / unlinked(對照表無工號) / unregistered(未登記) / unknown(非工號帳號),與 C4 repeated(反覆鎖定)
 *   - 資安防護:姓名 / 部門 / 電腦名純文字輸出(防 XSS,無 v-html);下鑽 /ad/search 網址不含姓名與部門個資
 *   - null vs 0:C2 趨勢圖與表格、熱力圖格子與 tooltip 明確區分「無資料」與 0;null 格點擊不送明細請求
 *   - 熱力圖:年 / 月 / 日 / 星期 × 小時(1–13 週)、指標切換(fail / lockout / priv)、422 保留期限提示
 *   - 202 輪詢與取消:GET /ad/slice 回 202 時用 useJob 輪詢至 done;關閉抽屜呼叫 DELETE /ad/slices/{id} 取消工作;顯示 source(hot / cold / mixed)
 *   - 錯誤代碼提示:429 依 Retry-After 自動重試一次並提示、409 冷歸檔未開顯示可查起點、404 冷歸檔缺日、503 稍後再試,一律顯示 requestId
 */
import { flushPromises, mount } from '@vue/test-utils';
import { defineComponent, h } from 'vue';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AdAgentsResponse } from '@/api/ad';
import type {
  AdHeatCell,
  AdInsightResponse,
  AdSliceJob,
  AdSliceResult,
  AdTimeHeatmapResponse,
  AdWeekHeatmapResponse,
} from '@/api/adViz';
import { ApiError } from '@/api/gateway';
import { API, NETOPS } from '@/api/perms';
import { buildAdSearchQuery, useAdHeatmap, useAdSlice } from '@/composables/adViz';
import { decideGuard } from '@/composables/guard';
import { buildMenu, type MenuGroupDef, type MenuPage } from '@/composables/menu';
import AdHeatmapGrid from '@/pages/ad/AdHeatmapGrid.vue';
import AdSliceDrawer from '@/pages/ad/AdSliceDrawer.vue';
import AdInsightPage from '@/pages/ad/Insight.vue';
import ui from '@/ui';

const mocks = vi.hoisted(() => {
  const charts: {
    options: Record<string, unknown>[];
    handlers: Record<string, (e: unknown) => void>;
    disposed: boolean;
  }[] = [];
  return {
    charts,
    routerPush: vi.fn(),
    adInsight: vi.fn(),
    adHeatmap: vi.fn(),
    adSlice: vi.fn(),
    adSliceJob: vi.fn(),
    cancelAdSlice: vi.fn(),
    adAgents: vi.fn(),
    perms: new Set<string>([
      'netops.app.access',
      'netops.ad-insight.read',
      'netops.ad.read',
      'netops.ad-log.read',
      'netops.ad-events.read',
      'netops.ad-search.read',
    ]),
    echartsLib: {
      echarts: {
        init: () => {
          const c = {
            options: [] as Record<string, unknown>[],
            handlers: {} as Record<string, (e: unknown) => void>,
            disposed: false,
          };
          charts.push(c);
          return {
            setOption: (o: Record<string, unknown>) => c.options.push(o),
            showLoading: () => undefined,
            hideLoading: () => undefined,
            resize: () => undefined,
            on: (ev: string, fn: (e: unknown) => void) => (c.handlers[ev] = fn),
            dispose: () => (c.disposed = true),
          };
        },
        format: {
          encodeHTML: (s: string) =>
            String(s)
              .replace(/&/g, '&amp;')
              .replace(/</g, '&lt;')
              .replace(/>/g, '&gt;')
              .replace(/"/g, '&quot;')
              .replace(/'/g, '&#39;'),
        },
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
    ad: {
      ...actual.ad,
      agents: mocks.adAgents,
    },
  };
});
vi.mock('@/api/gateway', async (orig) => ({
  ...(await orig<typeof import('@/api/gateway')>()),
  can: (c: string) => mocks.perms.has(c),
}));

function sampleAgents(): AdAgentsResponse {
  return {
    items: [],
    summary: { total: 2, ok: 2, stale: 0, offline: 0, unknown: 0, wrapRisk: 0 },
    staleSec: 120,
    offlineSec: 300,
    source: 'clickhouse',
  };
}

function sampleInsight(over: Partial<AdInsightResponse> = {}): AdInsightResponse {
  return {
    from: '2026-11-25',
    to: '2026-12-01',
    includeMachine: false,
    bucketSeconds: 3600,
    detailBucketSeconds: 86400,
    coverage: { since: '2026-11-26T00:00:00+08:00', rawFrom: '2026-11-29T00:00:00+08:00', rawPartial: true },
    kpi: {
      total: 120,
      issue: 18,
      fail: 42,
      lockout: 4,
      priv: 2,
      accountChanges: 7,
      prev: { total: 100, issue: 20, fail: 30, lockout: 4, priv: 1, accountChanges: 5 },
      prevFrom: '2026-11-18',
      prevTo: '2026-11-24',
    },
    trend: [
      { t: '2026-11-25T00:00:00+08:00', fail: null, lockout: null, priv: null, accountChanges: null, total: null },
      { t: '2026-11-26T00:00:00+08:00', fail: 0, lockout: 0, priv: 0, accountChanges: 0, total: 0 },
      { t: '2026-11-26T01:00:00+08:00', fail: 5, lockout: 1, priv: 0, accountChanges: 1, total: 12 },
    ],
    topFailAccounts: [
      {
        account: 'S101027',
        employeeId: 'S101027',
        machine: false,
        owner: { employeeId: 'S101027', name: '王小明<img src=x onerror=alert(1)>', deptCode: 'IT01', department: '資訊部', devices: [] },
        sources: [
          {
            ip: '10.1.2.4',
            relation: 'other',
            holder: { ip: '10.1.2.4', employeeId: 'S101028', name: '李小華', deptCode: 'FA02', department: '財務部', device: 'PC-B', deviceType: '桌機' },
          },
        ],
        relation: 'other',
        fails: 15,
        failSources: 2,
        topReason: '密碼錯誤',
        lastFailAt: '2026-12-01T08:00:00+08:00',
      },
      {
        account: 'S101028',
        employeeId: 'S101028',
        machine: false,
        owner: { employeeId: 'S101028', name: '李小華', deptCode: 'FA02', department: '財務部', devices: [] },
        sources: [{ ip: '10.1.2.4', relation: 'self', holder: null }],
        relation: 'self',
        fails: 10,
        failSources: 1,
        topReason: '帳號鎖定',
        lastFailAt: '2026-12-01T08:10:00+08:00',
      },
      {
        account: 'S101029',
        employeeId: 'S101029',
        machine: false,
        owner: null,
        sources: [{ ip: '10.9.1.1', relation: 'unlinked', holder: null }],
        relation: 'unlinked',
        fails: 6,
        failSources: 1,
        topReason: '',
        lastFailAt: '2026-12-01T08:15:00+08:00',
      },
      {
        account: 'S101030',
        employeeId: 'S101030',
        machine: false,
        owner: null,
        sources: [{ ip: '10.7.7.7', relation: 'unregistered', holder: null }],
        relation: 'unregistered',
        fails: 4,
        failSources: 1,
        topReason: '',
        lastFailAt: '2026-12-01T08:20:00+08:00',
      },
      {
        account: 'SVC_BACKUP',
        employeeId: null,
        machine: false,
        owner: null,
        sources: [{ ip: '10.1.2.3', relation: 'unknown', holder: null }],
        relation: 'unknown',
        fails: 3,
        failSources: 1,
        topReason: '',
        lastFailAt: '2026-12-01T08:25:00+08:00',
      },
    ],
    topLockouts: [
      {
        account: 'S101028',
        employeeId: 'S101028',
        machine: false,
        owner: { employeeId: 'S101028', name: '李小華', deptCode: 'FA02', department: '財務部', devices: [] },
        sources: [{ ip: '10.1.2.4', relation: 'self', holder: null }],
        relation: 'self',
        lockouts: 4,
        lastLockAt: '2026-12-01T09:00:00+08:00',
        workstations: ['PC-FIN-01'],
        max24h: 3,
        repeated: true,
      },
    ],
    failReasons: [
      { reason: '密碼錯誤', count: 30 },
      { reason: '未知', count: 12 },
    ],
    topFailSources: [
      {
        ip: '10.1.2.4',
        fails: 20,
        accounts: 2,
        holder: { ip: '10.1.2.4', employeeId: 'S101028', name: '李小華', deptCode: 'FA02', department: '財務部', device: 'PC-B', deviceType: '桌機' },
      },
    ],
    spray: [
      { ip: '10.7.7.7', accounts: 8, fails: 16 },
      { ip: '10.1.2.4', accounts: 1, fails: 20 },
    ],
    sprayTruncated: true,
    departments: [
      { group: 'dept', deptCode: 'IT01', department: '資訊部', fails: 15, lockouts: 0, accounts: 1 },
      { group: 'unregistered', deptCode: '', department: '', fails: 10, lockouts: 0, accounts: 2 },
      { group: 'non-employee', deptCode: '', department: '', fails: 3, lockouts: 0, accounts: 1 },
    ],
    accountsTruncated: true,
    privChanges: [
      {
        time: '2026-12-01T08:30:00+08:00',
        eventId: 4728,
        action: '加入全域安全群組',
        actor: 'ADMIN1',
        target: 'S101027',
        group: 'Domain Admins',
        computer: 'GSMC-DC1',
        privileged: true,
      },
    ],
    privChangesTruncated: true,
    lifecycle: [{ t: '2026-12-01T00:00:00+08:00', created: 1, deleted: 0, disabled: 1, enabled: 0, passwordReset: 3 }],
    dcVolume: { computers: ['GSMC-DC1'], points: [{ t: '2026-12-01T00:00:00+08:00', computer: 'GSMC-DC1', count: 120 }] },
    notes: [],
    generatedAt: '2026-12-01T10:00:00.000Z',
    ...over,
  };
}

function sampleMonthHeatmap(): AdTimeHeatmapResponse {
  const cells: AdHeatCell[] = [
    {
      t: '2026-12-01T00:00:00+08:00',
      v: null,
      level: 0,
      tip: { total: 0, fail: 0, lockout: 0, priv: 0, accountChanges: 0, issue: 0, topFailSrc: null, topFailAccount: null },
    },
    {
      t: '2026-12-01T01:00:00+08:00',
      v: 0,
      level: 0,
      tip: { total: 2, fail: 0, lockout: 0, priv: 0, accountChanges: 0, issue: 0, topFailSrc: null, topFailAccount: null },
    },
    {
      t: '2026-12-01T02:00:00+08:00',
      v: 9,
      level: 4,
      tip: { total: 20, fail: 9, lockout: 1, priv: 1, accountChanges: 2, issue: 3, topFailSrc: '10.1.2.4', topFailAccount: 'S101027' },
    },
  ];
  return {
    granularity: 'month',
    metric: 'fail',
    date: '2026-12-01',
    from: '2026-12-01T00:00:00+08:00',
    to: '2026-12-02T00:00:00+08:00',
    bucketSeconds: 3600,
    coverage: { since: '2026-12-01T01:00:00+08:00' },
    levels: { method: 'quantile', thresholds: [2, 5, 8] },
    cells,
    generatedAt: '2026-12-01T10:00:00.000Z',
  };
}

function sampleWeekHeatmap(weeks = 4): AdWeekHeatmapResponse {
  const cells = [];
  for (let dow = 0; dow < 7; dow++) {
    for (let hour = 0; hour < 24; hour++) {
      cells.push({ dow, hour, v: dow === 0 && hour === 2 ? 7 : 0, level: (dow === 0 && hour === 2 ? 4 : 0) as 0 | 4, hours: weeks });
    }
  }
  return {
    granularity: 'week',
    metric: 'fail',
    date: '2026-12-01',
    weeks,
    from: '2026-11-04T00:00:00+08:00',
    to: '2026-12-02T00:00:00+08:00',
    coverage: { since: '2026-11-01T00:00:00+08:00' },
    levels: { method: 'quantile', thresholds: [1, 3, 5] },
    cells,
    generatedAt: '2026-12-01T10:00:00.000Z',
  };
}

function sampleSliceResult(source: 'hot' | 'cold' | 'mixed' = 'hot'): AdSliceResult {
  return {
    source,
    start: '2026-12-01T02:00:00+08:00',
    end: '2026-12-01T03:00:00+08:00',
    filters: { metric: 'fail' },
    summary: { total: 20, fail: 9, lockout: 1, priv: 1, accountChanges: 2, issue: 3 },
    top: {
      accounts: [{ key: 'S101027', count: 9, employeeId: 'S101027', name: '王小明', deptCode: 'IT01', department: '資訊部' }],
      sources: [{ key: '10.1.2.4', count: 9 }],
      eventIds: [{ key: 4625, name: '登入失敗', count: 9 }],
      computers: [{ key: 'GSMC-DC1', count: 20 }],
      reasons: [{ key: '密碼錯誤', count: 9 }],
    },
    rows: [
      {
        time: '2026-12-01T02:15:00+08:00',
        eventId: 4625,
        channel: 'Security',
        level: 'audit_failure',
        computer: 'GSMC-DC1',
        account: 'S101027',
        actor: '',
        target: '',
        group: '',
        privileged: false,
        ip: '10.1.2.4',
        workstation: 'PC-B',
        reason: '密碼錯誤',
        summary: '帳戶登入失敗。',
        source: 'agent',
      },
    ],
    rowsLimit: 100,
    rowsTruncated: false,
    seconds: 0.4,
  };
}

const GEChartStub = defineComponent({
  name: 'GEChart',
  props: {
    chart: { type: String, default: '' },
    option: { type: Object, required: true },
    height: { type: String, default: '320px' },
    ariaLabel: { type: String, default: '' },
  },
  emits: ['pick', 'ready'],
  setup(props) {
    mocks.charts.push({ options: [props.option as Record<string, unknown>], handlers: {}, disposed: false });
    return () => h('div', { class: 'g-echart-stub', 'data-chart': props.chart, 'aria-label': props.ariaLabel });
  },
});

const globalOpts = () => ({ plugins: [ui], stubs: { GEChart: GEChartStub, Teleport: true } });

async function flush(n = 6) {
  for (let i = 0; i < n; i++) await flushPromises();
}

beforeEach(() => {
  mocks.charts.length = 0;
  mocks.routerPush.mockReset();
  mocks.adInsight.mockReset();
  mocks.adHeatmap.mockReset();
  mocks.adSlice.mockReset();
  mocks.adSliceJob.mockReset();
  mocks.cancelAdSlice.mockReset().mockResolvedValue(undefined);
  mocks.adAgents.mockReset().mockResolvedValue(sampleAgents());
  mocks.perms = new Set([
    'netops.app.access',
    'netops.ad-insight.read',
    'netops.ad.read',
    'netops.ad-log.read',
    'netops.ad-events.read',
    'netops.ad-search.read',
  ]);
  window.matchMedia = ((q: string) => ({
    matches: q.includes('reduce'),
    media: q,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  })) as unknown as typeof window.matchMedia;
});

afterEach(() => {
  vi.useRealTimers();
});

describe('AV-4 權限隱藏與路由守衛', () => {
  const GROUPS: MenuGroupDef[] = [{ key: 'ad', code: 'netops.group.ad', title: 'AD 網域', icon: 'gateway' }];
  const PAGES: MenuPage[] = [
    { path: '/ad/insight', group: 'ad', title: 'AD 分析儀表板', permission: NETOPS.adInsight, requires: [API.adRead] },
    { path: '/ad/events', group: 'ad', title: 'AD 事件總覽', permission: NETOPS.adEvents, requires: [API.adRead] },
  ];

  it('一般檢視者缺少 netops.ad-insight.read 時不顯示選單，直接存取導向 /403', () => {
    const viewerPerms = [NETOPS.app, NETOPS.adEvents, API.adRead];
    const menu = buildMenu(GROUPS, PAGES, { can: (c) => viewerPerms.includes(c as never) });
    expect(menu[0]!.children.map((p) => p.path)).toEqual(['/ad/events']);

    const decision = decideGuard({
      me: { permissions: viewerPerms },
      matched: [{}, { permission: NETOPS.adInsight, requires: [API.adRead] }, {}],
      path: '/ad/insight',
      fromRoot: false,
      can: (c) => viewerPerms.includes(c as never),
      pageFirstTab: () => '/ad/insight',
      firstAllowed: () => '/ad/events',
    });
    expect(decision).toEqual({ kind: 'redirect', to: '/403' });
  });

  it('網管具備 netops.ad-insight.read 與 netops.ad.read 時顯示選單並放行', () => {
    const adminPerms = [NETOPS.app, NETOPS.adInsight, NETOPS.adEvents, API.adRead];
    const menu = buildMenu(GROUPS, PAGES, { can: (c) => adminPerms.includes(c as never) });
    expect(menu[0]!.children.map((p) => p.path)).toEqual(['/ad/insight', '/ad/events']);

    const decision = decideGuard({
      me: { permissions: adminPerms },
      matched: [{}, { permission: NETOPS.adInsight, requires: [API.adRead] }, {}],
      path: '/ad/insight',
      fromRoot: false,
      can: (c) => adminPerms.includes(c as never),
      pageFirstTab: () => '/ad/insight',
      firstAllowed: () => '/ad/insight',
    });
    expect(decision).toEqual({ kind: 'allow' });
  });
});

describe('AV-4 AD 儀表板(C1–C11、C3 relation、null vs 0、防 XSS 與下鑽)', () => {
  it('顯示 C1 指標與前一期比較、DC Agent 卡、rawPartial / Truncated 提示、C3 全部 relation 與 C4 反覆鎖定，並防 XSS 且無 AI 按鈕', async () => {
    mocks.adInsight.mockResolvedValue(sampleInsight());
    const w = mount(AdInsightPage, { global: globalOpts() });
    await flush();

    const text = w.text();
    // 不做 AI 按鈕(AV-3 尚未實作)
    expect(text).not.toContain('AI 摘要');
    expect(text).not.toContain('AI 解析');

    // C1 指標 + 第 6 張 DC Agent 卡
    expect(text).toContain('登入失敗');
    expect(text).toContain('+12');
    expect(text).toContain('持平');
    expect(text).toContain('2 / 2');

    // rawPartial 與各 Truncated 提示
    expect(text).toContain('原始事件只保留到 2026-11-29');
    expect(text).toContain('只列前 5,000 個帳號');
    expect(text).toContain('只列前 200 個來源 IP');

    // C3 全部 5 種 relation 標示 + 他人電腦醒目樣式 + AC-12 長條圖圖例
    expect(text).toContain('他人電腦');
    expect(text).toContain('本人電腦');
    expect(text).toContain('對照表無工號');
    expect(text).toContain('未登記');
    expect(text).toContain('非工號帳號');
    expect(w.find('.ad-c3-legend').exists()).toBe(true);
    expect(w.find('.ad-c3-legend').text()).toContain('本人電腦 / 其他');
    expect(w.find('.ad-c3-legend').text()).toContain('未登記');
    expect(w.find('.ad-c3-legend').text()).toContain('他人電腦');
    expect(w.find('.ad-rel-wrap.is-prominent').exists()).toBe(true);

    // C4 反覆鎖定標示
    expect(text).toContain('反覆鎖定');

    // 姓名純文字輸出(無 v-html 注入 img 元素)
    expect(text).toContain('王小明<img src=x onerror=alert(1)>');
    expect(w.findAll('img').length).toBe(0);

    // C2 趨勢圖:驗證 ECharts option 區分 null 與 0 且 connectNulls=false，切換「看表格」顯示「無資料」
    const c2Opt = mocks.charts[0]!.options[0] as { series: { connectNulls: boolean; data: { value: number | null }[] }[] };
    expect(c2Opt.series[0]!.connectNulls).toBe(false);
    expect(c2Opt.series[0]!.data[0]!.value).toBeNull();
    expect(c2Opt.series[0]!.data[1]!.value).toBe(0);
    const tableBtns = w.findAll('button').filter((b) => b.text().includes('看表格'));
    await tableBtns[0]!.trigger('click');
    await flush();
    expect(w.text()).toContain('無資料');

    // 點擊 C3 帳號下鑽 /ad/search:網址帶 account 與 eventId，絕不帶姓名或部門
    const accBtn = w.findAll('button.ad-link').find((b) => b.text().trim() === 'S101027')!;
    await accBtn.trigger('click');
    expect(mocks.routerPush).toHaveBeenCalledTimes(1);
    const nav = mocks.routerPush.mock.calls[0]![0] as { path: string; query: Record<string, string> };
    expect(nav.path).toBe('/ad/search');
    expect(nav.query.account).toBe('S101027');
    expect(nav.query.eventId).toBe('4625,4771,4776');
    expect(nav.query.name).toBeUndefined();
    expect(JSON.stringify(nav.query)).not.toContain('王小明');
    expect(JSON.stringify(nav.query)).not.toContain('資訊部');

    w.unmount();
  });

  it('C1 prev 為 null 時不顯示增減；424 Redis 異常時 DC Agent 卡降級顯示且不影響圖表；含電腦帳號開關會帶 includeMachine=true', async () => {
    mocks.adAgents.mockRejectedValue(new ApiError(424, 'NETOPS_REDIS_UNAVAILABLE', 'Redis 無法使用', 'req-redis-1234'));
    mocks.adInsight.mockResolvedValue(
      sampleInsight({
        coverage: { since: null, rawFrom: '2026-11-29T00:00:00+08:00', rawPartial: false },
        kpi: {
          total: 10,
          issue: 2,
          fail: 5,
          lockout: 0,
          priv: 0,
          accountChanges: 0,
          prev: null,
          prevFrom: '2026-11-18',
          prevTo: '2026-11-24',
        },
      }),
    );

    const w = mount(AdInsightPage, { global: globalOpts() });
    await flush();

    expect(w.text()).not.toContain('較前一期');
    expect(w.text()).toContain('暫時無法取得');

    // 切換「含電腦帳號」開關
    const sw = w.find('input[type="checkbox"]');
    await sw.setValue(true);
    await flush();
    expect(mocks.adInsight).toHaveBeenLastCalledWith(
      expect.objectContaining({ includeMachine: true }),
    );
    w.unmount();
  });

  it('buildAdSearchQuery 超過 31 天會自動裁切且永遠不含姓名與部門', () => {
    const r = buildAdSearchQuery({ from: '2026-09-01', to: '2026-11-30', account: 'S101027', ip: '10.1.2.4' });
    expect(r.clamped).toBe(true);
    expect(r.query.from).toBe('2026-10-31');
    expect(r.query.to).toBe('2026-11-30');
    expect(r.query.account).toBe('S101027');
    expect(r.query.ip).toBe('10.1.2.4');
    expect(r.query.name).toBeUndefined();
  });

  it('儀表板 429 NETOPS_INSIGHT_BUSY 依 Retry-After 自動重試一次並顯示 requestId，第二次 429 不再自動循環', async () => {
    vi.useFakeTimers();
    mocks.adInsight
      .mockRejectedValueOnce(new ApiError(429, 'NETOPS_INSIGHT_BUSY', '儀表板查詢較多', 'req-429-abcdef1234', { retryAfter: 3 }))
      .mockRejectedValueOnce(new ApiError(429, 'NETOPS_INSIGHT_BUSY', '儀表板查詢較多', 'req-429-second9999', { retryAfter: 3 }));

    const w = mount(AdInsightPage, { global: globalOpts() });
    await flush();

    expect(mocks.adInsight).toHaveBeenCalledTimes(1);
    expect(w.text()).toContain('req-429-abcd');
    expect(w.text()).toContain('3 秒後自動重試一次');

    // 3 秒後自動重試一次
    await vi.advanceTimersByTimeAsync(3100);
    await flush();
    expect(mocks.adInsight).toHaveBeenCalledTimes(2);
    expect(w.text()).toContain('req-429-seco');
    expect(w.text()).toContain('已自動重試一次');

    // 再經過 10 秒不再自動重試(只自動重試一次)
    await vi.advanceTimersByTimeAsync(10_000);
    await flush();
    expect(mocks.adInsight).toHaveBeenCalledTimes(2);

    w.unmount();
  });

  it('儀表板 503 NETOPS_CLICKHOUSE_UNAVAILABLE 顯示稍後再試與 requestId', async () => {
    mocks.adInsight.mockRejectedValue(
      new ApiError(503, 'NETOPS_CLICKHOUSE_UNAVAILABLE', 'AD 事件資料庫(ClickHouse)暫時無法使用,請稍後再試', 'req-503-xyz987654'),
    );
    const w = mount(AdInsightPage, { global: globalOpts() });
    await flush();

    expect(w.text()).toContain('稍後再試');
    expect(w.text()).toContain('req-503-xyz9');
    w.unmount();
  });
});

describe('AV-4 AD 熱力圖(null vs 0、tip、星期 × 小時、422)', () => {
  it('AdHeatmapGrid 區分 v = null(無資料斜線格，點擊不發 select-time)與 v = 0，懸停顯示 tip 內容', async () => {
    vi.useFakeTimers();
    const hm = sampleMonthHeatmap();
    const w = mount(AdHeatmapGrid, {
      props: {
        granularity: 'month',
        metric: 'fail',
        timeCells: hm.cells,
        from: hm.from,
        to: hm.to,
      },
      global: { plugins: [ui] },
    });

    const cells = w.findAll('button.ad-heat__cell');
    expect(cells.length).toBe(3);
    // 第 0 格 v = null
    expect(cells[0]!.classes()).toContain('is-null');
    expect(cells[0]!.attributes('aria-label')).toContain('無資料');
    await cells[0]!.trigger('click', { detail: 1 });
    await vi.advanceTimersByTimeAsync(300);
    expect(w.emitted('select-time')).toBeUndefined();

    // 第 1 格 v = 0(不是 is-null)
    expect(cells[1]!.classes()).not.toContain('is-null');
    expect(cells[1]!.classes()).toContain('is-zero');

    // 第 2 格懸停顯示 tip 內容(topFailSrc / topFailAccount)
    await cells[2]!.trigger('mouseenter');
    const tipText = w.find('.ad-heat__tip').text();
    expect(tipText).toContain('約 S101027');
    expect(tipText).toContain('約 10.1.2.4');
    expect(tipText).toContain('總事件');

    await cells[2]!.trigger('click', { detail: 1 });
    await vi.advanceTimersByTimeAsync(300);
    expect(w.emitted('select-time')?.[0]?.[0]).toEqual(hm.cells[2]);
    w.unmount();
  });

  it('熱力圖分頁支援星期 × 小時(168 格)與指標切換，以及 422 保留期限提示(含 requestId)', async () => {
    mocks.adInsight.mockResolvedValue(sampleInsight());
    mocks.adHeatmap.mockResolvedValueOnce(sampleMonthHeatmap()).mockResolvedValueOnce(sampleWeekHeatmap(4));

    const w = mount(AdInsightPage, { global: globalOpts() });
    await flush();

    // 切到「熱力圖」分頁
    const hmTab = w.findAll('button[role="tab"]').find((b) => b.text().includes('熱力圖'))!;
    await hmTab.trigger('click');
    await flush();
    expect(mocks.adHeatmap).toHaveBeenCalledTimes(1);

    // 切到「星期 × 小時」
    const weekBtn = w.findAll('button').find((b) => b.text().trim() === '星期 × 小時')!;
    await weekBtn.trigger('click');
    await flush();
    expect(mocks.adHeatmap).toHaveBeenLastCalledWith(
      expect.objectContaining({ granularity: 'week', weeks: 4, metric: 'fail' }),
    );
    expect(w.findAll('button.ad-heat__cell').length).toBe(168);

    // 422 日視圖超過保留範圍
    mocks.adHeatmap.mockRejectedValueOnce(
      new ApiError(422, 'NETOPS_HEATMAP_OUT_OF_RETENTION', '日視圖只保留 1 年', 'req-422-ret12345', { earliest: '2025-12-01' }),
    );
    const dayBtn = w.findAll('button').find((b) => b.text().trim() === '日')!;
    await dayBtn.trigger('click');
    await flush();
    expect(w.text()).toContain('2025-12-01');
    expect(w.text()).toContain('req-422-ret1');

    w.unmount();
  });
});

describe('AV-4 AD 時段明細抽屜(202 輪詢與取消、source、409 / 404 / 429 / 503)', () => {
  it('202 工作使用 useJob 輪詢直到完成並顯示冷/熱 source；關閉抽屜時取消進行中的工作', async () => {
    vi.useFakeTimers();
    const pendingJob: AdSliceJob = {
      id: 'job-ad-1',
      kind: 'ad-slice',
      status: 'running',
      createdAt: '2026-12-01T10:00:00Z',
      startedAt: '2026-12-01T10:00:00Z',
      finishedAt: null,
      progress: null,
      error: null,
      result: null,
    };
    const doneJob: AdSliceJob = {
      ...pendingJob,
      status: 'done',
      finishedAt: '2026-12-01T10:00:02Z',
      result: sampleSliceResult('cold'),
    };
    mocks.adSlice.mockResolvedValue({ kind: 'job', job: pendingJob });
    mocks.adSliceJob.mockResolvedValueOnce(pendingJob).mockResolvedValueOnce(doneJob);

    const s = useAdSlice({ pollMs: 500 });
    const w = mount(AdSliceDrawer, {
      props: { modelValue: true, slice: s },
      global: { plugins: [ui], stubs: { Teleport: true } },
    });

    void s.open({ start: '2026-10-01T02:00:00+08:00', end: '2026-10-01T03:00:00+08:00', metric: 'fail' });
    await flush();

    expect(s.state.value).toBe('waiting-job');
    expect(w.text()).toContain('背景工作輪詢');

    // 第一次輪詢仍為 running
    await vi.advanceTimersByTimeAsync(520);
    await flush();
    expect(mocks.adSliceJob).toHaveBeenCalledWith('job-ad-1');
    expect(s.state.value).toBe('waiting-job');

    // 第二次輪詢完成，顯示冷資料來源徽章與結果
    await vi.advanceTimersByTimeAsync(520);
    await flush();
    expect(s.state.value).toBe('done');
    expect(s.source.value).toBe('cold');
    expect(w.text()).toContain('歷史冷歸檔');
    expect(w.text()).toContain('帳戶登入失敗。');

    // 再開一個 202 工作，關閉抽屜時呼叫 cancelAdSlice 取消
    const pendingJob2: AdSliceJob = { ...pendingJob, id: 'job-ad-2' };
    mocks.adSlice.mockResolvedValueOnce({ kind: 'job', job: pendingJob2 });
    void s.open({ start: '2026-10-02T02:00:00+08:00', end: '2026-10-02T03:00:00+08:00', metric: 'fail' });
    await flush();
    expect(s.state.value).toBe('waiting-job');

    // 觸發抽屜關閉(GDrawer update:modelValue=false)
    await w.findComponent({ name: 'GDrawer' }).vm.$emit('update:modelValue', false);
    await flush();
    expect(mocks.cancelAdSlice).toHaveBeenCalledWith('job-ad-2');
    expect(s.state.value).toBe('idle');

    w.unmount();
  });

  it('409 冷歸檔未開放顯示可查起點 + requestId 並保留格子彙總；404 冷歸檔缺日列出缺日 + requestId', async () => {
    const cell = sampleMonthHeatmap().cells[2]!;
    const s = useAdSlice();
    const w = mount(AdSliceDrawer, {
      props: { modelValue: true, slice: s, cell },
      global: { plugins: [ui], stubs: { Teleport: true } },
    });

    // 409 冷歸檔未開
    mocks.adSlice.mockRejectedValueOnce(
      new ApiError(409, 'NETOPS_COLD_ARCHIVE_DISABLED', '冷歸檔尚未提供', 'req-409-hot12345', { hotFrom: '2026-11-29T00:00:00+08:00' }),
    );
    await s.open({ start: '2026-10-01T02:00:00+08:00', end: '2026-10-01T03:00:00+08:00', metric: 'fail' });
    await flush();
    expect(w.text()).toContain('2026-11-29');
    expect(w.text()).toContain('req-409-hot1');
    expect(w.text()).toContain('此時段熱力圖彙總');
    expect(w.text()).toContain('約 S101027');

    // 404 冷歸檔缺日
    mocks.adSlice.mockRejectedValueOnce(
      new ApiError(404, 'NETOPS_COLD_ARCHIVE_NOT_FOUND', '缺檔', 'req-404-miss5678', {
        missing: [{ type: 'ad', day: '2026-10-01', status: 'missing' }],
      }),
    );
    await s.open({ start: '2026-10-01T02:00:00+08:00', end: '2026-10-01T03:00:00+08:00', metric: 'fail' });
    await flush();
    expect(w.text()).toContain('2026-10-01');
    expect(w.text()).toContain('尚未歸檔');
    expect(w.text()).toContain('req-404-miss');

    w.unmount();
  });

  it('時段明細 429 NETOPS_COLD_QUERY_BUSY 依 Retry-After 自動重試一次並顯示 requestId', async () => {
    vi.useFakeTimers();
    mocks.adSlice
      .mockRejectedValueOnce(new ApiError(429, 'NETOPS_COLD_QUERY_BUSY', '冷查詢忙碌', 'req-429-cold1234', { retryAfter: 2 }))
      .mockResolvedValueOnce({ kind: 'result', result: sampleSliceResult('cold') });

    const s = useAdSlice();
    const w = mount(AdSliceDrawer, {
      props: { modelValue: true, slice: s },
      global: { plugins: [ui], stubs: { Teleport: true } },
    });

    await s.open({ start: '2026-10-01T02:00:00+08:00', end: '2026-10-01T03:00:00+08:00', metric: 'fail' });
    await flush();
    expect(s.state.value).toBe('busy');
    expect(w.text()).toContain('req-429-cold');
    expect(w.text()).toContain('2 秒後自動重試一次');

    await vi.advanceTimersByTimeAsync(2100);
    await flush();
    expect(mocks.adSlice).toHaveBeenCalledTimes(2);
    expect(s.state.value).toBe('done');
    expect(s.source.value).toBe('cold');

    w.unmount();
  });

  it('AC-05 / 自訂期間:AD 熱力圖進行中 5 分鐘格截到現在並於抽屜註明進行中;自訂期間改日期即套用', async () => {
    const nowMs = Date.parse('2026-12-02T10:37:20+08:00');
    const hm = useAdHeatmap({ granularity: 'day', date: '2026-12-02', immediate: false, now: () => nowMs });
    const ongoingQ = hm.sliceQuery({
      t: '2026-12-02T10:35:00+08:00',
      v: 5,
      level: 2,
      tip: { total: 5, fail: 5, lockout: 0, priv: 0, accountChanges: 0, issue: 0, topFailSrc: null, topFailAccount: null },
    });
    expect(ongoingQ.end).toBe('2026-12-02T10:37:20+08:00');

    mocks.adSlice.mockResolvedValueOnce({ kind: 'result', result: sampleSliceResult('hot') });
    const s = useAdSlice();
    await s.open(ongoingQ);
    const dw = mount(AdSliceDrawer, {
      props: { modelValue: true, slice: s, ongoing: true },
      global: { plugins: [ui], stubs: { Teleport: true } },
    });
    await flush();
    expect(dw.text()).toContain('進行中,資料到 10:37');
    dw.unmount();

    // 自訂期間改日期即套用
    mocks.adInsight.mockResolvedValue(sampleInsight());
    const w = mount(AdInsightPage, { global: globalOpts() });
    await flush();
    const customBtn = w.findAll('button[role="radio"]').find((b) => b.text().trim() === '自訂')!;
    await customBtn.trigger('click');
    await flush();
    const fromInput = w.find('input[aria-label="開始日期"]');
    const toInput = w.find('input[aria-label="結束日期"]');
    await fromInput.setValue('2026-11-19');
    await toInput.setValue('2026-11-25');
    await flush();
    expect(w.text()).toContain('2026-11-19 ~ 2026-11-25');
    expect(mocks.adInsight).toHaveBeenLastCalledWith(
      expect.objectContaining({ from: '2026-11-19', to: '2026-11-25' }),
    );
    w.unmount();
  });

  it('AC-01:無帳號的驗證失敗有資料時顯示區塊並可下鑽 eventId=4776&q=<工作站>;total=0 時隱藏;時段明細顯示 summary.noAccount', async () => {
    mocks.adInsight.mockResolvedValueOnce(
      sampleInsight({
        noAccountAuthFails: {
          total: 1234,
          sources: 55,
          truncated: true,
          workstations: [
            {
              workstation: 'MON-SRV-01',
              count: 900,
              topReason: '帳號不存在',
              lastAt: '2026-12-01T09:30:00+08:00',
              dcs: ['GSMC-DC1', 'GSMC-DC2'],
            },
          ],
        },
      }),
    );
    const w = mount(AdInsightPage, { global: globalOpts() });
    await flush();
    expect(w.text()).toContain('無帳號的驗證失敗');
    expect(w.text()).toContain('4776 NTLM 驗證、帳號空白,不算登入失敗');
    expect(w.text()).toContain('MON-SRV-01');
    expect(w.text()).toContain('900');
    expect(w.text()).toContain('帳號不存在');
    expect(w.text()).toContain('只列前 1 個');

    const wsBtn = w.findAll('button.ad-link').find((b) => b.text().trim() === 'MON-SRV-01')!;
    await wsBtn.trigger('click');
    expect(mocks.routerPush).toHaveBeenLastCalledWith(
      expect.objectContaining({
        path: '/ad/search',
        query: expect.objectContaining({
          eventId: '4776',
          q: 'MON-SRV-01',
        }),
      }),
    );
    w.unmount();

    // total = 0 時隱藏
    mocks.adInsight.mockResolvedValueOnce(
      sampleInsight({
        noAccountAuthFails: { total: 0, sources: 0, workstations: [], truncated: false },
      }),
    );
    const w0 = mount(AdInsightPage, { global: globalOpts() });
    await flush();
    expect(w0.text()).not.toContain('無帳號的驗證失敗');
    w0.unmount();

    // 熱力圖時段明細摘要卡片顯示 summary.noAccount
    const sr = sampleSliceResult('hot');
    sr.summary = { ...sr.summary, noAccount: 321 };
    mocks.adSlice.mockResolvedValueOnce({ kind: 'result', result: sr });
    const s = useAdSlice();
    await s.open({ start: '2026-12-01T08:00:00+08:00', end: '2026-12-01T09:00:00+08:00', metric: 'fail' });
    const dw = mount(AdSliceDrawer, {
      props: { modelValue: true, slice: s },
      global: { plugins: [ui], stubs: { Teleport: true } },
    });
    await flush();
    expect(dw.text()).toContain('無帳號的驗證失敗');
    expect(dw.text()).toContain('321');
    dw.unmount();
  });

  it('AC-02 / AC-03:kpi.partial 顯示「自 {coverFrom} 起」或「彙總無資料」,C1 下鑽 from=coverFrom,C3 下鑽用 coverage.rawFrom', async () => {
    mocks.adInsight.mockResolvedValueOnce(
      sampleInsight({
        coverage: { since: '2026-11-29T11:00:00+08:00', rawFrom: '2026-11-28T00:00:00+08:00', rawPartial: true },
        kpi: {
          total: 120,
          issue: 18,
          fail: 42,
          lockout: 4,
          priv: 2,
          accountChanges: 7,
          coverFrom: '2026-11-29T11:00:00+08:00',
          partial: true,
          prev: null,
          prevFrom: '2026-11-18',
          prevTo: '2026-11-24',
        },
      }),
    );
    const w = mount(AdInsightPage, { global: globalOpts() });
    await flush();
    expect(w.text()).toContain('自 2026-11-29 11:00 起');

    // C1 卡片下鑽 from 用 kpi.coverFrom
    const failCard = w.findAll('button.ad-kpi-card').find((b) => b.text().includes('登入失敗'))!;
    await failCard.trigger('click');
    expect(mocks.routerPush).toHaveBeenLastCalledWith(
      expect.objectContaining({
        path: '/ad/search',
        query: expect.objectContaining({
          from: '2026-11-29T11:00',
          eventId: '4625,4771,4776',
        }),
      }),
    );

    // C3 下鑽 from 用 coverage.rawFrom
    const accBtn = w.findAll('button.ad-link').find((b) => b.text().trim() === 'S101027')!;
    await accBtn.trigger('click');
    expect(mocks.routerPush).toHaveBeenLastCalledWith(
      expect.objectContaining({
        path: '/ad/search',
        query: expect.objectContaining({
          from: '2026-11-28T00:00',
          account: 'S101027',
          eventId: '4625,4771,4776',
        }),
      }),
    );
    w.unmount();

    // kpi.partial=true 且 coverFrom=null 時顯示「彙總無資料」
    mocks.adInsight.mockResolvedValueOnce(
      sampleInsight({
        kpi: {
          total: 0,
          issue: 0,
          fail: 0,
          lockout: 0,
          priv: 0,
          accountChanges: 0,
          coverFrom: null,
          partial: true,
          prev: null,
          prevFrom: '2026-11-18',
          prevTo: '2026-11-24',
        },
      }),
    );
    const wNull = mount(AdInsightPage, { global: globalOpts() });
    await flush();
    expect(wNull.text()).toContain('彙總無資料');
    wNull.unmount();
  });

  it('CR-07 / AC-11 / C11:特權下鑽帶 privileged=true;C4 顯示鎖定工作站與「事件未記錄來源 IP」;C11 顯示 DC 最後事件時間', async () => {
    mocks.adInsight.mockResolvedValueOnce(
      sampleInsight({
        topLockouts: [
          {
            account: 'S101028',
            employeeId: 'S101028',
            machine: false,
            owner: { employeeId: 'S101028', name: '李小華', deptCode: 'FA02', department: '財務部', devices: [] },
            sources: [],
            relation: null,
            lockouts: 4,
            lastLockAt: '2026-12-01T09:00:00+08:00',
            workstations: ['WS-LOCK-01'],
            max24h: 3,
            repeated: true,
          },
        ],
        dcVolume: {
          computers: ['GSMC-DC1', 'GSMC-DC2'],
          points: [{ t: '2026-12-01T00:00:00+08:00', computer: 'GSMC-DC1', count: 120 }],
          lastEventAt: [
            { computer: 'GSMC-DC1', at: '2026-12-01T09:55:00+08:00' },
            { computer: 'GSMC-DC2', at: null },
          ],
        },
      }),
    );
    const w = mount(AdInsightPage, { global: globalOpts() });
    await flush();

    // AC-11:有工作站、來源 IP 空白時同時顯示工作站與「事件未記錄來源 IP」
    expect(w.text()).toContain('WS-LOCK-01');
    expect(w.text()).toContain('事件未記錄來源 IP');

    // C11:GSMC-DC1 顯示最後事件時間;GSMC-DC2 為 null 不顯示
    const dcLastText = w.find('.ad-dc-last').text();
    expect(dcLastText).toContain('GSMC-DC1');
    expect(dcLastText).toContain('最後事件');
    expect(dcLastText).not.toContain('GSMC-DC2');

    // CR-07:C1 特權群組異動與 C9 下鑽帶 privileged=true
    const privCard = w.findAll('button.ad-kpi-card').find((b) => b.text().includes('特權群組異動'))!;
    await privCard.trigger('click');
    const c1PrivCall = mocks.routerPush.mock.calls.at(-1)?.[0] as { path: string; query: Record<string, string> };
    expect(c1PrivCall.query.privileged).toBe('true');
    expect(c1PrivCall.query.eventId).toBeUndefined();

    const c9ActorBtn = w.findAll('button.ad-link').find((b) => b.text().trim() === 'ADMIN1')!;
    await c9ActorBtn.trigger('click');
    expect(mocks.routerPush).toHaveBeenLastCalledWith(
      expect.objectContaining({
        path: '/ad/search',
        query: expect.objectContaining({
          privileged: 'true',
          account: 'ADMIN1',
        }),
      }),
    );
    w.unmount();

    // 時段明細 metric=priv 下鑽帶 privileged=true
    mocks.adSlice.mockResolvedValueOnce({ kind: 'result', result: sampleSliceResult('hot') });
    const s = useAdSlice();
    await s.open({ start: '2026-12-01T08:00:00+08:00', end: '2026-12-01T09:00:00+08:00', metric: 'priv' });
    const dw = mount(AdSliceDrawer, {
      props: { modelValue: true, slice: s },
      global: { plugins: [ui], stubs: { Teleport: true } },
    });
    await flush();
    const openSearchBtn = dw.findAll('button').find((b) => b.text().includes('在 Log 明細查詢開啟'))!;
    await openSearchBtn.trigger('click');
    const slicePrivCall = mocks.routerPush.mock.calls.at(-1)?.[0] as { path: string; query: Record<string, string> };
    expect(slicePrivCall.query.privileged).toBe('true');
    expect(slicePrivCall.query.eventId).toBeUndefined();
    dw.unmount();
  });

  it('RA-01 / L1(!215):登入失敗相關下鑽帶 excludeNoAccount=true;無帳號區塊不帶且空白工作站列不可點下鑽', async () => {
    mocks.adInsight.mockResolvedValueOnce(
      sampleInsight({
        noAccountAuthFails: {
          total: 200,
          sources: 2,
          truncated: false,
          workstations: [
            { workstation: 'MON-SRV-01', count: 150, topReason: '帳號不存在', lastAt: '2026-12-03T08:00:00+08:00', dcs: ['GSMC-DC1'] },
            { workstation: '', count: 50, topReason: '帳號不存在', lastAt: '2026-12-03T08:01:00+08:00', dcs: ['GSMC-DC1'] },
          ],
        },
      }),
    );
    const w = mount(AdInsightPage, { global: globalOpts() });
    await flush();

    // C1 登入失敗卡片帶 excludeNoAccount=true
    const failCard = w.findAll('button.ad-kpi-card').find((b) => b.text().includes('登入失敗'))!;
    await failCard.trigger('click');
    const c1Fail = mocks.routerPush.mock.calls.at(-1)?.[0] as { path: string; query: Record<string, string> };
    expect(c1Fail.query.eventId).toBe('4625,4771,4776');
    expect(c1Fail.query.excludeNoAccount).toBe('true');

    // 無帳號區塊有工作站的列下鑽不帶 excludeNoAccount
    const wsBtn = w.findAll('button.ad-link').find((b) => b.text().trim() === 'MON-SRV-01')!;
    await wsBtn.trigger('click');
    const wsCall = mocks.routerPush.mock.calls.at(-1)?.[0] as { path: string; query: Record<string, string> };
    expect(wsCall.query.eventId).toBe('4776');
    expect(wsCall.query.q).toBe('MON-SRV-01');
    expect(wsCall.query.excludeNoAccount).toBeUndefined();

    // L1(!215):工作站空白的列點擊不觸發下鑽
    const prevCalls = mocks.routerPush.mock.calls.length;
    const emptyWsRow = w.findAll('tbody tr').find((tr) => tr.text().includes('50') && tr.text().includes('—'))!;
    await emptyWsRow.trigger('click');
    expect(mocks.routerPush.mock.calls.length).toBe(prevCalls);
    w.unmount();

    // 熱力圖時段抽屜 metric=fail 點擊「在 Log 明細查詢開啟」帶 excludeNoAccount=true
    mocks.adSlice.mockResolvedValueOnce({ kind: 'result', result: sampleSliceResult('hot') });
    const s = useAdSlice();
    await s.open({ start: '2026-12-03T08:00:00+08:00', end: '2026-12-03T09:00:00+08:00', metric: 'fail' });
    const dw = mount(AdSliceDrawer, {
      props: { modelValue: true, slice: s },
      global: { plugins: [ui], stubs: { Teleport: true } },
    });
    await flush();
    const openSearchBtn = dw.findAll('button').find((b) => b.text().includes('在 Log 明細查詢開啟'))!;
    await openSearchBtn.trigger('click');
    const sliceFailCall = mocks.routerPush.mock.calls.at(-1)?.[0] as { path: string; query: Record<string, string> };
    expect(sliceFailCall.query.eventId).toBe('4625,4771,4776');
    expect(sliceFailCall.query.excludeNoAccount).toBe('true');
    dw.unmount();
  });

  it('RA-04 / C5 起點:C5 下鑽帶 reason(不帶 q)且「未知」不觸發下鑽;coverage.rawPartial 時 C3–C11 標示「自 {rawFrom} 起」', async () => {
    mocks.adInsight.mockResolvedValueOnce(
      sampleInsight({
        coverage: { since: '2026-11-29T11:00:00+08:00', rawFrom: '2026-11-28T00:00:00+08:00', rawPartial: true },
        failReasons: [
          { reason: '帳號不存在（0xC0000064）', count: 1326 },
          { reason: '未知', count: 12 },
        ],
      }),
    );
    const w = mount(AdInsightPage, { global: globalOpts() });
    await flush();

    // C3–C11 卡片標題旁顯示「自 2026-11-28 00:00 起」
    const rawBadges = w.findAll('.g-badge').filter((b) => b.text().trim() === '自 2026-11-28 00:00 起');
    expect(rawBadges.length).toBeGreaterThanOrEqual(9);

    // 切到 C5 表格模式並點擊原因
    const c5Card = w.findAll('.g-card').find((c) => c.text().includes('C5 登入失敗原因分布'))!;
    await c5Card.findAll('button').find((b) => b.text().includes('看表格'))!.trigger('click');
    await flush();

    const reasonRow = c5Card.findAll('tbody tr').find((tr) => tr.text().includes('帳號不存在（0xC0000064）'))!;
    await reasonRow.trigger('click');
    const c5Call = mocks.routerPush.mock.calls.at(-1)?.[0] as { path: string; query: Record<string, string> };
    expect(c5Call.path).toBe('/ad/search');
    expect(c5Call.query.eventId).toBe('4625,4771,4776');
    expect(c5Call.query.reason).toBe('帳號不存在（0xC0000064）');
    expect(c5Call.query.excludeNoAccount).toBe('true');
    expect(c5Call.query.q).toBeUndefined();

    // 「未知」不提供下鑽
    const prevCount = mocks.routerPush.mock.calls.length;
    const unknownRow = c5Card.findAll('tbody tr').find((tr) => tr.text().includes('未知'))!;
    await unknownRow.trigger('click');
    expect(mocks.routerPush.mock.calls.length).toBe(prevCount);
    w.unmount();

    // coverage.rawPartial = false 時不顯示「自 {rawFrom} 起」
    mocks.adInsight.mockResolvedValueOnce(
      sampleInsight({
        coverage: { since: '2026-11-20T00:00:00+08:00', rawFrom: '2026-11-20T00:00:00+08:00', rawPartial: false },
      }),
    );
    const wFull = mount(AdInsightPage, { global: globalOpts() });
    await flush();
    expect(wFull.text()).not.toContain('自 2026-11-20 00:00 起');
    wFull.unmount();
  });
});
