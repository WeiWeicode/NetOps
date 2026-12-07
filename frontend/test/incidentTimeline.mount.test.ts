// @vitest-environment happy-dom
/**
 * IR-3 時間線 / 日曆 mount 測試:
 *   - IncidentTimelineView:500 筆 truncated 警告、縮放 / 分組切換、點擊事件條 emit select
 *   - IncidentCalendarView:無威脅量資料時提示「無資料」、點擊日期 emit pick-day
 *   - Incidents.vue:清單 / 時間線 / 日曆切換、日曆點日期切回清單並帶入日期篩選條件
 */
import { flushPromises, mount } from '@vue/test-utils';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import ui from '@/ui';
import type { CalendarResponse, IncidentListResponse, IncidentStats, TimelineResponse } from '@/api/incident';
import IncidentCalendarView from '@/components/incident/IncidentCalendarView.vue';
import IncidentTimelineView from '@/components/incident/IncidentTimelineView.vue';
import Incidents from '@/pages/ops/Incidents.vue';

vi.mock('vue-router', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
  useRoute: () => ({ query: {} }),
}));

vi.mock('@/api/gateway', async (orig) => {
  const real = await orig<typeof import('@/api/gateway')>();
  return {
    ...real,
    can: () => true,
  };
});

const apiMocks = vi.hoisted(() => ({
  list: vi.fn(),
  stats: vi.fn(),
  timeline: vi.fn(),
  calendar: vi.fn(),
  get: vi.fn(),
}));

vi.mock('@/api/incident', async (orig) => {
  const real = await orig<typeof import('@/api/incident')>();
  return {
    ...real,
    incidentApi: {
      ...real.incidentApi,
      list: apiMocks.list,
      stats: apiMocks.stats,
      timeline: apiMocks.timeline,
      calendar: apiMocks.calendar,
      get: apiMocks.get,
    },
  };
});

const GEChartStub = {
  name: 'GEChart',
  props: ['chart', 'option', 'height', 'loading', 'ariaLabel'],
  emits: ['pick', 'ready'],
  template: '<div class="gechart-stub" :data-chart="chart" />',
};

const SAMPLE_LIST: IncidentListResponse = {
  items: [],
  total: 0,
  page: 1,
  pageSize: 20,
};

const SAMPLE_STATS: IncidentStats = {
  opened: 2,
  resolved: 1,
  open: 1,
  investigating: 0,
  falsePositive: 0,
  avgResolveMinutes: 60,
  byCategory: {},
  bySeverity: {},
  bySource: {},
};

const SAMPLE_TIMELINE: TimelineResponse = {
  items: [
    {
      id: 'INC-2026-0001',
      title: '外部掃描',
      severity: 'high',
      category: 'scan',
      status: 'investigating',
      sources: ['pa'],
      occurredFrom: '2026-12-03T01:00:00.000Z',
      occurredTo: null,
      openedAt: '2026-12-03T02:00:00.000Z',
      resolvedAt: null,
      entries: [],
    },
  ],
  truncated: false,
};

const SAMPLE_CALENDAR: CalendarResponse = {
  month: '2026-12',
  days: [
    { day: '2026-12-01', opened: 1, resolved: 0, active: 1, maxSeverity: 'high', threatCount: null },
    { day: '2026-12-02', opened: 0, resolved: 0, active: 1, maxSeverity: 'high', threatCount: null },
  ],
};

describe('IR-3 事件時間線與日曆元件', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    apiMocks.list.mockResolvedValue(SAMPLE_LIST);
    apiMocks.stats.mockResolvedValue(SAMPLE_STATS);
    apiMocks.timeline.mockResolvedValue(SAMPLE_TIMELINE);
    apiMocks.calendar.mockResolvedValue(SAMPLE_CALENDAR);
  });

  it('IncidentTimelineView 顯示 500 筆 truncated 警告且點條觸發 select', () => {
    const w = mount(IncidentTimelineView, {
      props: {
        items: SAMPLE_TIMELINE.items,
        truncated: true,
        loading: false,
        error: null,
        zoom: 'month',
        groupBy: 'source',
        rangeFromMs: Date.parse('2026-12-01T00:00:00.000Z'),
        rangeToMs: Date.parse('2026-12-31T23:59:59.000Z'),
        rangeLabel: '2026-12',
      },
      global: { plugins: [ui], stubs: { GEChart: GEChartStub } },
    });

    expect(w.text()).toContain('超過 500 張');
    const chart = w.findComponent(GEChartStub);
    chart.vm.$emit('pick', { chart: 'incident-timeline', data: { incidentId: 'INC-2026-0001' } });
    expect(w.emitted('select')?.[0]).toEqual(['INC-2026-0001']);
  });

  it('IncidentCalendarView 整月無威脅量時顯示無資料說明且點日觸發 pick-day', () => {
    const w = mount(IncidentCalendarView, {
      props: {
        month: '2026-12',
        days: SAMPLE_CALENDAR.days,
        loading: false,
        error: null,
      },
      global: { plugins: [ui], stubs: { GEChart: GEChartStub } },
    });

    expect(w.text()).toContain('無資料');
    const chart = w.findComponent(GEChartStub);
    chart.vm.$emit('pick', { chart: 'incident-calendar', data: { day: '2026-12-01' } });
    expect(w.emitted('pick-day')?.[0]).toEqual(['2026-12-01']);
  });

  it('Incidents.vue 切換時間線 / 日曆呼叫對應 API,點日曆日期切回清單並帶入日期篩選', async () => {
    const w = mount(Incidents, {
      global: { plugins: [ui], stubs: { GEChart: GEChartStub } },
    });
    await flushPromises();
    expect(apiMocks.list).toHaveBeenCalledTimes(1);

    // 切到時間線
    const tlBtn = w.findAll('button').find((b) => b.text().trim() === '時間線');
    expect(tlBtn).toBeTruthy();
    await tlBtn!.trigger('click');
    await flushPromises();
    expect(apiMocks.timeline).toHaveBeenCalledTimes(1);
    expect(w.find('[data-chart="incident-timeline"]').exists()).toBe(true);

    // 切到日曆
    const calBtn = w.findAll('button').find((b) => b.text().trim() === '日曆');
    expect(calBtn).toBeTruthy();
    await calBtn!.trigger('click');
    await flushPromises();
    expect(apiMocks.calendar).toHaveBeenCalledTimes(1);
    expect(w.find('[data-chart="incident-calendar"]').exists()).toBe(true);

    // 點日曆 2026-12-01 → 切回清單並帶入 from/to 篩選
    const chart = w.findComponent(GEChartStub);
    chart.vm.$emit('pick', { chart: 'incident-calendar', data: { day: '2026-12-01' } });
    await flushPromises();

    expect(w.text()).toContain('日期：2026-12-01');
    const lastListCall = apiMocks.list.mock.calls.at(-1)?.[0] as { from?: string; to?: string };
    expect(lastListCall?.from).toBe('2026-11-30T16:00:00.000Z');
    expect(lastListCall?.to).toBe('2026-12-01T15:59:59.999Z');
  });
});
