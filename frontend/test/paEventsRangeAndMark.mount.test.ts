// @vitest-environment happy-dom
/**
 * N4 / N5 安全事件頁期間網址參數與「併入既有事件單」驗證:
 *   - N4:網址帶合法且在 current.days 內的 from / to → 套用該期間
 *   - N4:網址帶非法值(格式錯誤 / 起迄反轉 / 超出範圍)→ 退回預設最新一天並同步網址
 *   - N4:使用者改期間 → router.replace 同步 from / to 回網址
 *   - N5:從安全事件頁威脅列點「標記為事件」,mock open-by-key 回 INC-2026-0004,
 *        確認 MarkDialog 列出「併入既有事件單」清單,選取後送出 addEvidence(併入而非新建)
 */
import { DOMWrapper, flushPromises, mount } from '@vue/test-utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { nextTick } from 'vue';
import { createMemoryHistory, createRouter } from 'vue-router';

const overviewCalls: { type: string; from: string; to: string }[] = [];
const incidentMocks = vi.hoisted(() => ({
  openByKey: vi.fn(),
  addEvidence: vi.fn(),
  create: vi.fn(),
}));

vi.mock('@/api/gateway', async (orig) => ({
  ...(await orig<object>()),
  can: () => true,
}));

vi.mock('@/api/ai', () => ({
  AiStreamError: class extends Error {},
  ai: { explain: vi.fn() },
}));

vi.mock('@/api/incident', async (orig) => {
  const real = await orig<typeof import('@/api/incident')>();
  return {
    ...real,
    incidentApi: {
      ...real.incidentApi,
      openByKey: incidentMocks.openByKey,
      addEvidence: incidentMocks.addEvidence,
      create: incidentMocks.create,
    },
  };
});

const AVAILABLE_DAYS = ['2026-12-07', '2026-12-06', '2026-12-05', '2026-12-04'];
const COVERAGE = { from: '2026-12-04', to: '2026-12-07' };

vi.mock('@/api/paEvents', () => ({
  paEvents: {
    types: async () => ({
      types: [
        { type: 'threat', label: '威脅', source: 'clickhouse', files: 4, rows: 120, days: AVAILABLE_DAYS, coverage: COVERAGE },
        { type: 'url', label: 'URL 過濾', source: 'clickhouse', files: 4, rows: 50, days: AVAILABLE_DAYS, coverage: COVERAGE },
      ],
    }),
    overview: async (type: string, from: string, to: string) => {
      overviewCalls.push({ type, from, to });
      return {
        type,
        label: type === 'url' ? 'URL 過濾' : '威脅',
        source: 'clickhouse',
        from,
        to,
        files: 1,
        rows: 42,
        timeMin: `${from}T01:00:00+08:00`,
        timeMax: `${to}T23:59:00+08:00`,
        hours: [],
        kpis: [],
        tops:
          type === 'threat'
            ? [
                {
                  key: 'name',
                  title: '威脅名稱',
                  items: [{ key: 'Parked:hengstyle.co(109010003)', n: 18 }],
                },
              ]
            : [],
        missing: 0,
        topsState: 'ok',
        topsUntil: `${to}T23:59:00+08:00`,
        coverage: COVERAGE,
        partial: false,
        import: { busy: false, failed: 0 },
      };
    },
  },
}));

const { default: ui } = await import('@/ui');
const { default: Events } = await import('@/pages/firewall/Events.vue');

async function mountEvents(url: string) {
  const actions = document.createElement('div');
  actions.id = 'page-actions';
  document.body.appendChild(actions);

  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: '/firewall/events', component: Events },
      { path: '/ops/incidents', component: { template: '<div />' } },
    ],
  });
  await router.push(url);
  await router.isReady();

  const w = mount(Events, {
    global: { plugins: [ui, router] },
    attachTo: document.body,
  });
  await flushPromises();
  await new Promise((r) => setTimeout(r, 350)); // 等待頁面 debounce
  await flushPromises();
  return { w, router };
}

describe('安全事件頁網址期間(N4)與併入既有事件單(N5)', () => {
  beforeEach(() => {
    overviewCalls.length = 0;
    vi.clearAllMocks();
    incidentMocks.openByKey.mockResolvedValue({ items: [] });
  });

  afterEach(() => {
    document.body.innerHTML = '';
  });

  it('N4:網址帶合法期間且在 current.days 內 → 使用該期間查詢並保留網址', async () => {
    const { w, router } = await mountEvents('/firewall/events?type=threat&from=2026-12-04&to=2026-12-05');
    expect(overviewCalls).toEqual([{ type: 'threat', from: '2026-12-04', to: '2026-12-05' }]);
    expect(router.currentRoute.value.query).toMatchObject({
      type: 'threat',
      from: '2026-12-04',
      to: '2026-12-05',
    });
    w.unmount();
  });

  it('N4:網址帶非法日期或超出可查範圍 → 退回預設最新一天並同步網址', async () => {
    // 非法格式
    const r1 = await mountEvents('/firewall/events?type=threat&from=not-a-date&to=2026-12-05');
    expect(overviewCalls).toEqual([{ type: 'threat', from: '2026-12-07', to: '2026-12-07' }]);
    expect(r1.router.currentRoute.value.query).toMatchObject({ from: '2026-12-07', to: '2026-12-07' });
    r1.w.unmount();
    document.body.innerHTML = '';
    overviewCalls.length = 0;

    // 超出 current.days 範圍
    const r2 = await mountEvents('/firewall/events?type=threat&from=2026-11-01&to=2026-11-02');
    expect(overviewCalls).toEqual([{ type: 'threat', from: '2026-12-07', to: '2026-12-07' }]);
    expect(r2.router.currentRoute.value.query).toMatchObject({ from: '2026-12-07', to: '2026-12-07' });
    r2.w.unmount();
  });

  it('N4:使用者修改期間時同步寫回網址(router.replace)', async () => {
    const { w, router } = await mountEvents('/firewall/events?type=threat');
    const replaceSpy = vi.spyOn(router, 'replace');
    await w.find('.control').trigger('click');
    const body = new DOMWrapper(document.body);
    const [fromInput, toInput] = body.findAll('.drf-panel input');
    expect(fromInput).toBeTruthy();
    expect(toInput).toBeTruthy();

    await fromInput!.setValue('2026-12-05');
    await toInput!.setValue('2026-12-06');
    const applyBtn = body.findAll('.drf-panel button').find((b) => b.text() === '套用');
    expect(applyBtn).toBeTruthy();
    await applyBtn!.trigger('click');
    await nextTick();
    await flushPromises();

    expect(replaceSpy).toHaveBeenCalled();
    expect(router.currentRoute.value.query).toMatchObject({
      type: 'threat',
      from: '2026-12-05',
      to: '2026-12-06',
    });
    w.unmount();
  });

  it('N5:從安全事件頁按「標記為事件」且 open-by-key 回 INC-2026-0004 → 列出併入清單並送出併入', async () => {
    incidentMocks.openByKey.mockResolvedValue({
      items: [
        {
          id: 'INC-2026-0004',
          title: 'Parked:hengstyle.co 威脅處理',
          severity: 'high',
          category: 'threat',
          status: 'open',
          sources: ['pa'],
          keys: [{ type: 'threat', value: 'Parked:hengstyle.co(109010003)' }],
          occurredFrom: '2026-12-04T01:00:00.000Z',
          occurredTo: '2026-12-04T23:59:00.000Z',
          assignee: null,
          openedAt: '2026-12-04T02:00:00.000Z',
          openedBy: { emp: 'S112009', name: 'Tester' },
          resolvedAt: null,
          resolution: null,
          rootCause: null,
          updatedAt: '2026-12-04T02:00:00.000Z',
          updatedByEmp: 'S112009',
          version: '0000000000000001',
        },
      ],
    });
    incidentMocks.addEvidence.mockResolvedValue({
      evidence: { id: 99 },
      incident: { id: 'INC-2026-0004' },
    });

    const { w } = await mountEvents('/firewall/events?type=threat&from=2026-12-04&to=2026-12-04');

    const markBtn = [...document.querySelectorAll('#page-actions button')].find((b) =>
      b.textContent?.includes('標記為事件'),
    ) as HTMLButtonElement | undefined;
    expect(markBtn).toBeTruthy();
    markBtn!.click();
    await nextTick();
    await flushPromises();

    expect(incidentMocks.openByKey).toHaveBeenCalledWith('threat', 'Parked:hengstyle.co(109010003)');
    const dialog = document.body.querySelector('[role="dialog"]')!;
    expect(dialog).toBeTruthy();
    expect(dialog.textContent).toContain('併入既有事件單');
    expect(dialog.textContent).toContain('INC-2026-0004');
    expect(dialog.textContent).toContain('Parked:hengstyle.co 威脅處理');

    const submitBtn = [...dialog.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('併入事件單'),
    ) as HTMLButtonElement | undefined;
    expect(submitBtn).toBeTruthy();
    submitBtn!.click();
    await flushPromises();

    expect(incidentMocks.addEvidence).toHaveBeenCalledTimes(1);
    expect(incidentMocks.addEvidence.mock.calls[0]![0]).toBe('INC-2026-0004');
    expect(incidentMocks.addEvidence.mock.calls[0]![1]).toMatchObject({
      source: 'pa',
      kind: 'threat',
      link: '/firewall/events?type=threat&from=2026-12-04&to=2026-12-04',
    });
    expect(incidentMocks.create).not.toHaveBeenCalled();

    w.unmount();
  });
});
