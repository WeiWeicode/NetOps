// @vitest-environment happy-dom
/**
 * RP-3 管理報告頁 mount 測試:
 *   - 網管(admin)可看草稿、R8 編輯框、AI 擬稿、發布、每日統計狀態按鈕
 *   - 檢視者(viewer)唯讀,不顯示編輯 / AI 擬稿 / 發布 / 每日統計狀態按鈕
 *   - 資料缺漏 KPI 顯示「資料不足」(絕不顯示 0)
 */
import { flushPromises, mount } from '@vue/test-utils';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import ui from '@/ui';
import type { ReportRecord } from '@/api/report';
import Reports from '@/pages/ops/Reports.vue';
import { useReports } from '@/composables/useReports';

const perms = vi.hoisted(() => ({ manage: true, incidentRead: true }));
const mockRouter = vi.hoisted(() => ({ push: vi.fn(), replace: vi.fn() }));

vi.mock('vue-router', () => ({
  useRouter: () => mockRouter,
}));

vi.mock('@/api/gateway', async (orig) => {
  const real = await orig<typeof import('@/api/gateway')>();
  return {
    ...real,
    can: (code: string) => {
      if (code === 'netops.report-page.manage' || code === 'netops.report.write') return perms.manage;
      if (code === 'netops.incident-page.read' || code === 'netops.incident.read') return perms.incidentRead;
      return true;
    },
  };
});

const apiMocks = vi.hoisted(() => ({
  list: vi.fn(),
  listDrafts: vi.fn(),
  get: vi.fn(),
  getDraft: vi.fn(),
  aiDraft: vi.fn(),
  getJob: vi.fn(),
  publish: vi.fn(),
  rollupStatus: vi.fn(),
  rollupBackfill: vi.fn(),
}));

vi.mock('@/api/report', async (orig) => {
  const real = await orig<typeof import('@/api/report')>();
  return {
    ...real,
    reportApi: {
      ...real.reportApi,
      list: apiMocks.list,
      listDrafts: apiMocks.listDrafts,
      get: apiMocks.get,
      getDraft: apiMocks.getDraft,
      aiDraft: apiMocks.aiDraft,
      getJob: apiMocks.getJob,
      publish: apiMocks.publish,
      rollupStatus: apiMocks.rollupStatus,
      rollupBackfill: apiMocks.rollupBackfill,
    },
  };
});

const GEChartStub = {
  name: 'GEChart',
  props: ['chart', 'option', 'height', 'loading', 'ariaLabel'],
  emits: ['pick'],
  template: '<div class="gechart-stub" :data-chart="chart" />',
};

const SAMPLE_DRAFT: ReportRecord = {
  type: 'weekly',
  periodKey: '2026-W48',
  status: 'draft',
  summary: '初步摘要',
  missingDays: ['2026-11-29'],
  generatedAt: '2026-11-30T04:00:00.000Z',
  publishedAt: null,
  publishedBy: null,
  version: '0000000000000001',
  content: {
    meta: {
      type: 'weekly',
      periodKey: '2026-W48',
      fromDay: '2026-11-23',
      toDay: '2026-11-29',
      prevPeriodKey: '2026-W47',
      prevFromDay: '2026-11-16',
      prevToDay: '2026-11-22',
      missingDays: ['2026-11-29'],
      prevMissingDays: [],
      topApproximate: true,
    },
    r1Kpis: [
      { key: 'paThreatTotal', label: 'PA 威脅總數', value: 500, prev: 400, deltaPct: 25, unit: '次', higherIsWorse: true, insufficient: false },
      { key: 'adAuthFail', label: 'AD 登入失敗', value: null, prev: null, deltaPct: null, unit: '次', higherIsWorse: true, insufficient: true },
    ],
    r2Trend: { granularity: 'day', labels: ['11-23'], current: [500], previous: [400] },
    r3Severity: { current: { critical: 5, high: 10, medium: 20, low: 30 }, previous: null },
    r4TopThreats: [{ name: 'SQLi', count: 80, prevCount: 0, deltaPct: null, isNew: true, severity: 'high' }],
    r5TopCountries: [{ country: 'US', count: 100, prevCount: 90, deltaPct: 11.1 }],
    r6AdSecurity: { trend: [], repeatLockoutAccounts: null, prevRepeatLockoutAccounts: null, insufficient: true },
    r7Incidents: {
      opened: 2,
      resolved: 1,
      unresolved: 1,
      avgResolveMinutes: 60,
      resolveRatePct: 50,
      byCategory: { threat: 2 },
      gantt: [
        {
          id: 'INC-2026-0003',
          title: '高危威脅事件',
          severity: 'high',
          category: 'threat',
          status: 'open',
          sources: ['pa'],
          occurredFrom: '2026-11-24T01:00:00.000Z',
          openedAt: '2026-11-24T02:00:00.000Z',
          resolvedAt: null,
        },
      ],
    },
  },
};

describe('RP-3 管理報告頁(Reports.vue)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    perms.manage = true;
    perms.incidentRead = true;
    const { summary: _s, content: _c, ...meta } = SAMPLE_DRAFT;
    apiMocks.list.mockResolvedValue({ items: [{ ...meta, status: 'published' }] });
    apiMocks.listDrafts.mockResolvedValue({ items: [meta] });
    apiMocks.get.mockResolvedValue({ ...SAMPLE_DRAFT, status: 'published' });
    apiMocks.getDraft.mockResolvedValue(SAMPLE_DRAFT);
    apiMocks.aiDraft.mockResolvedValue({ jobId: 'job-ai-1' });
    apiMocks.getJob.mockResolvedValue({ id: 'job-ai-1', status: 'done', result: { draft: 'AI 擬稿內容' } });
  });

  it('admin 呼叫草稿路由(/drafts、/draft)、AI 擬稿 202 輪詢並顯示「資料不足」', async () => {
    const w = mount(Reports, { global: { plugins: [ui], stubs: { GEChart: GEChartStub } } });
    await flushPromises();

    expect(apiMocks.listDrafts).toHaveBeenCalledTimes(1);
    expect(apiMocks.getDraft).toHaveBeenCalledWith('weekly', '2026-W48');
    expect(apiMocks.list).not.toHaveBeenCalled();

    expect(w.text()).toContain('2026-W48');
    expect(w.text()).toContain('統計期間：2026-W48（2026-11-23 ~ 2026-11-29）');
    expect(w.text()).toContain('對照前期：2026-W47（2026-11-16 ~ 2026-11-22）');
    expect(w.text()).toContain('資料不足');
    expect(w.text()).toContain('AI 擬稿');
    expect(w.text()).toContain('發布報告');
    expect(w.text()).toContain('每日統計狀態');
    expect(w.text()).toContain('近似值');

    const aiBtn = w.findAll('button').find((b) => b.text().includes('AI 擬稿'));
    await aiBtn!.trigger('click');
    await flushPromises();
    expect(apiMocks.aiDraft).toHaveBeenCalledWith('weekly', '2026-W48');
    expect(apiMocks.getJob).toHaveBeenCalledWith('job-ai-1');
    expect((w.find('textarea').element as HTMLTextAreaElement).value).toBe('AI 擬稿內容');
  });

  it('viewer 僅呼叫已發布路由(list / get)且不顯示管理與發布按鈕', async () => {
    perms.manage = false;

    const w = mount(Reports, { global: { plugins: [ui], stubs: { GEChart: GEChartStub } } });
    await flushPromises();

    expect(apiMocks.list).toHaveBeenCalledTimes(1);
    expect(apiMocks.get).toHaveBeenCalledWith('weekly', '2026-W48');
    expect(apiMocks.listDrafts).not.toHaveBeenCalled();
    expect(apiMocks.getDraft).not.toHaveBeenCalled();

    expect(w.text()).toContain('2026-W48');
    expect(w.text()).toContain('列印 / 存 PDF');
    expect(w.text()).not.toContain('AI 擬稿');
    expect(w.text()).not.toContain('發布報告');
    expect(w.text()).not.toContain('每日統計狀態');
  });

  it('B11:具備事件頁權限時點擊 R7 甘特圖導向 /ops/incidents?id=... 且提示含「點擊開啟事件單詳情」', async () => {
    perms.manage = false;
    perms.incidentRead = true;
    const w = mount(Reports, { global: { plugins: [ui], stubs: { GEChart: GEChartStub } } });
    await flushPromises();

    const gantt = w.findAllComponents(GEChartStub).find((c) => c.props('chart') === 'rp-r7-gantt')!;
    expect(gantt).toBeTruthy();
    const opt = gantt.props('option') as { tooltip: { formatter: (raw: unknown) => string } };
    const tip = opt.tooltip.formatter({
      data: { item: SAMPLE_DRAFT.content.r7Incidents.gantt[0] },
    });
    expect(tip).toContain('點擊開啟事件單詳情');

    gantt.vm.$emit('pick', { chart: 'rp-r7-gantt', data: { incidentId: 'INC-2026-0003' } });
    await flushPromises();
    expect(mockRouter.push).toHaveBeenCalledWith({ path: '/ops/incidents', query: { id: 'INC-2026-0003' } });
  });

  it('B11:沒有事件頁讀取權限時點擊 R7 甘特圖不導頁且提示不含「點擊開啟」', async () => {
    perms.manage = false;
    perms.incidentRead = false;
    const w = mount(Reports, { global: { plugins: [ui], stubs: { GEChart: GEChartStub } } });
    await flushPromises();

    const gantt = w.findAllComponents(GEChartStub).find((c) => c.props('chart') === 'rp-r7-gantt')!;
    expect(gantt).toBeTruthy();
    const opt = gantt.props('option') as { tooltip: { formatter: (raw: unknown) => string } };
    const tip = opt.tooltip.formatter({
      data: { item: SAMPLE_DRAFT.content.r7Incidents.gantt[0] },
    });
    expect(tip).not.toContain('點擊開啟');

    gantt.vm.$emit('pick', { chart: 'rp-r7-gantt', data: { incidentId: 'INC-2026-0003' } });
    await flushPromises();
    expect(mockRouter.push).not.toHaveBeenCalled();
  });

  it('P1 / P3:產生草稿改用下拉選單(無手打輸入框),每日統計狀態區分已完成 / 無資料 / 失敗且無資料不顯示錯誤警示', async () => {
    apiMocks.rollupStatus.mockResolvedValue({
      sources: ['pa', 'ad'],
      coverage: { from: '2026-11-07', to: '2026-12-06' },
      okCount: 43,
      nodataCount: 17,
      failedCount: 0,
      failedDays: [],
      nodataDays: [{ day: '2026-11-23', source: 'ad', reason: 'AD 最早 2026-11-24', computedAt: '2026-12-07T00:00:00Z' }],
      missingDays: ['2026-11-23'],
      lastError: null,
    });

    const w = mount(Reports, { global: { plugins: [ui], stubs: { GEChart: GEChartStub } }, attachTo: document.body });
    await flushPromises();

    // P1:頂部工具列不再有手打輸入框
    expect(w.find('.rp-toolbar input').exists()).toBe(false);

    // P3:開啟每日統計狀態對話框
    const statusBtn = w.findAll('button').find((b) => b.text().includes('每日統計狀態'))!;
    await statusBtn.trigger('click');
    await flushPromises();

    const bodyText = document.body.textContent ?? '';
    expect(bodyText).toContain('已完成 43 筆');
    expect(bodyText).toContain('無資料 17 筆');
    expect(bodyText).toContain('失敗 0 筆');
    expect(bodyText).not.toContain('最後錯誤');
    w.unmount();
    document.body.innerHTML = '';
  });
});

describe('回補訊息(B8)', () => {
  it('範圍被資料保留期縮短時註明「已依資料保留期縮短」;沒縮短時不註明', async () => {
    const rp = useReports();
    apiMocks.rollupBackfill.mockResolvedValueOnce({ jobId: 'j1', from: '2026-11-23', to: '2026-12-06', totalDays: 14 });
    await rp.startBackfill(30);
    expect(apiMocks.rollupBackfill).toHaveBeenLastCalledWith({ days: 30 });
    expect(rp.backfillMsg.value).toContain('2026-11-23 ~ 2026-12-06，共 14 天，已依資料保留期縮短（要求 30 天）');

    apiMocks.rollupBackfill.mockResolvedValueOnce({ jobId: 'j2', from: '2026-11-07', to: '2026-12-06', totalDays: 30 });
    await rp.startBackfill(30);
    expect(rp.backfillMsg.value).not.toContain('已依資料保留期縮短');
  });
});

describe('VP-5 年報切換、R9/R10 顯示與舊報告相容', () => {
  it('舊版已發布報告沒有 vpn / r9 / r10 欄位時正常顯示,不顯示 VPN 區塊也不報錯;新版含 R9/R10 時正確渲染且提供年報切換', async () => {
    // 1. 舊報告(SAMPLE_DRAFT 無 r9VpnUsage / r10VpnSecurity)
    const wOld = mount(Reports, { global: { plugins: [ui], stubs: { GEChart: GEChartStub } } });
    await flushPromises();
    expect(wOld.text()).toContain('年報');
    expect(wOld.find('[data-testid="rp-vpn-section"]').exists()).toBe(false);
    wOld.unmount();

    // 2. 新報告含 R9 與 R10
    const withVpn: ReportRecord = {
      ...SAMPLE_DRAFT,
      content: {
        ...SAMPLE_DRAFT.content,
        r9VpnUsage: {
          users: 15,
          prevUsers: 12,
          usersDeltaPct: 25,
          usersApproximate: true,
          sessions: 40,
          prevSessions: 32,
          totalHours: 120.5,
          prevTotalHours: 100,
          hoursDeltaPct: 20.5,
          avgHoursPerUser: 8.03,
          prevAvgHoursPerUser: 8.33,
          peakConcurrent: 7,
          prevPeakConcurrent: 5,
          peakDeltaPct: 40,
          trend: { granularity: 'day', labels: ['11-24', '11-25'], current: [10, 12], previous: [8, 9] },
          insufficient: false,
        },
        r10VpnSecurity: {
          failCount: 320,
          prevFailCount: 200,
          failDeltaPct: 60,
          failIps: 14,
          prevFailIps: 10,
          foreignSuccess: 2,
          prevForeignSuccess: 0,
          topFailCountries: [{ country: 'DE', count: 180, prevCount: 100, deltaPct: 80 }],
          insufficient: false,
        },
      },
    };
    apiMocks.getDraft.mockResolvedValueOnce(withVpn);
    const wNew = mount(Reports, { global: { plugins: [ui], stubs: { GEChart: GEChartStub } } });
    await flushPromises();
    expect(wNew.find('[data-testid="rp-r9"]').exists()).toBe(true);
    expect(wNew.find('[data-testid="rp-r10"]').exists()).toBe(true);
    expect(wNew.text()).toContain('使用人數（約）');
    expect(wNew.text()).toContain('失敗來源 IP 數（約）');
    expect(wNew.text()).toContain('120.50');
    expect(wNew.text()).toContain('320');
    wNew.unmount();
  });
});
