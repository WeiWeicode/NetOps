// @vitest-environment happy-dom
/**
 * VP-4 / VP-6 VPN 使用紀錄頁 mount 測試(docs/VPN-REPORT-PLAN.md §5、§5.5、§7):
 *   - 權限分層:admin 可看四個分頁、G2 在線名單、G6 Top 10、匯出 Excel、登入失敗 AI 判斷撞密碼;viewer 只看總覽(G2 只顯示人數、無 G6)與去識別化登入失敗(無 AI 按鈕)
 *   - 資料不完整標示(meta.incomplete)
 *   - 匯出期間超過 1 年先在前端擋下,不送出下載請求
 *   - 「列印 / 存 PDF」按鈕呼叫 window.print()
 *   - VP-6 登入失敗分頁 AI 按鈕呼叫 POST /api/netops/ai/explanations kind='vpn'(僅送期間與地區)
 */
import { flushPromises, mount } from '@vue/test-utils';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { VpnFailuresData, VpnOverviewData, VpnPeopleData } from '@/api/vpn';
import Vpn from '@/pages/firewall/Vpn.vue';
import ui from '@/ui';

const perms = vi.hoisted(() => ({ personal: true, export: true, incidentWrite: true, vpnAi: true, aiUse: true }));

vi.mock('@/api/gateway', async (orig) => {
  const real = await orig<typeof import('@/api/gateway')>();
  return {
    ...real,
    can: (code: string) => {
      if (code === 'netops.vpn-page.personal' || code === 'netops.vpn-session.read') return perms.personal;
      if (code === 'netops.vpn-page.export') return perms.export;
      if (code === 'netops.vpn-page.ai') return perms.vpnAi;
      if (code === 'netops.ai.use') return perms.aiUse;
      if (code === 'netops.incident-page.write' || code === 'netops.incident.write') return perms.incidentWrite;
      return true;
    },
  };
});

const aiExplainMock = vi.hoisted(() => vi.fn());
vi.mock('@/api/ai', async (orig) => {
  const real = await orig<typeof import('@/api/ai')>();
  return {
    ...real,
    ai: {
      ...real.ai,
      explain: aiExplainMock,
    },
  };
});

const apiMocks = vi.hoisted(() => ({
  overview: vi.fn(),
  people: vi.fn(),
  sessions: vi.fn(),
  sessionEvents: vi.fn(),
  timeline: vi.fn(),
  failures: vi.fn(),
  failureDetails: vi.fn(),
  exportExcel: vi.fn(),
}));

vi.mock('@/api/vpn', async (orig) => {
  const real = await orig<typeof import('@/api/vpn')>();
  return {
    ...real,
    vpnApi: {
      ...real.vpnApi,
      overview: apiMocks.overview,
      people: apiMocks.people,
      sessions: apiMocks.sessions,
      sessionEvents: apiMocks.sessionEvents,
      timeline: apiMocks.timeline,
      failures: apiMocks.failures,
      failureDetails: apiMocks.failureDetails,
      exportExcel: apiMocks.exportExcel,
    },
  };
});

const GEChartStub = {
  name: 'GEChart',
  props: ['chart', 'option', 'height', 'loading', 'ariaLabel'],
  emits: ['pick'],
  template: '<div class="gechart-stub" :data-chart="chart" />',
};

const SAMPLE_OVERVIEW: VpnOverviewData = {
  metrics: { users: 12, sessions: 28, totalHours: 64.5, avgDurationMin: 138.2, peakConcurrent: 7, failures: 42 },
  prev: { users: 10, sessions: 24, totalHours: 55.0, avgDurationMin: 137.5, peakConcurrent: 6, failures: 30 },
  onlineCount: 3,
  onlineSessions: 4,
  dailyTrend: [
    { day: '2026-12-07', users: null, sessions: null, hours: null, peakConcurrent: null, status: 'nodata' },
    { day: '2026-12-08', users: 8, sessions: 15, hours: 32.5, peakConcurrent: 5, status: 'partial' },
    { day: '2026-12-09', users: 6, sessions: 13, hours: 32.0, peakConcurrent: 7, status: 'live' },
  ],
  concurrentStepMin: 15,
  concurrent: [{ t: '2026-12-09T09:00:00+08:00', count: 5 }],
  prevConcurrent: null,
  heatmap: [{ weekday: 1, hour: 9, avgOnline: 3.5, sampleDays: 1 }],
  regions: [
    { region: 'TW', count: 25, nonTw: false },
    { region: 'SG', count: 3, nonTw: true },
  ],
  successVsFail: [{ day: '2026-12-09', success: 13, portalAuth: 25, gatewayAuth: 17, otherFail: 0, totalFail: 42 }],
  clients: { os: [{ name: 'Windows', count: 20 }], clientVer: [{ name: '6.2.1', count: 20 }] },
  meta: {
    from: '2026-12-07',
    to: '2026-12-09',
    days: 3,
    hasData: true,
    todayLive: true,
    earliestDay: '2026-12-08',
    partialDays: ['2026-12-08', '2026-12-09'],
    missingDays: [],
    failedDays: [],
    nodataDays: ['2026-12-07'],
    incomplete: true,
  },
};

const SAMPLE_PEOPLE: VpnPeopleData = {
  topUsers: [{ account: 'S000001', name: '', department: '', sessions: 6, hours: 18.5, avgDurationMin: 185 }],
  onlineList: [
    {
      account: 'S000005',
      name: '',
      department: '',
      machine: 'NB005',
      loginAt: '2026-12-09T13:00:00+08:00',
      publicIp: '203.0.113.55',
      privateIp: '172.16.3.55',
      region: 'TW',
      clientVer: '6.2.1',
      os: 'Windows',
    },
  ],
  meta: SAMPLE_OVERVIEW.meta,
};

const SAMPLE_FAILURES: VpnFailuresData = {
  summary: { totalFailures: 42, uniqueIps: 3, companyFailures: 2, nonCompanyFailures: 40, topCountries: [{ region: 'DE', count: 40 }] },
  daily: [{ day: '2026-12-09', success: 13, portalAuth: 25, gatewayAuth: 17, otherFail: 0, totalFail: 42 }],
  topIps: [{ publicIp: '198.51.100.7', region: 'DE', failCount: 25, distinctAccounts: 12, everSucceeded: true, suspicious: true }],
  items: [
    {
      time: '2026-12-09T10:00:00+08:00',
      publicIp: '198.51.100.7',
      region: 'DE',
      stage: 'login',
      eventId: 'portal-auth',
      reason: 'bad-credential',
      portal: 'GP',
      nonCompanyAccount: true,
    },
  ],
  total: 1,
  page: 1,
  pageSize: 20,
  meta: SAMPLE_OVERVIEW.meta,
};

function mountPage() {
  return mount(Vpn, {
    global: {
      plugins: [ui],
      stubs: { GEChart: GEChartStub, MarkButton: { template: '<button class="mark-stub">開事件單</button>' } },
    },
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  perms.personal = true;
  perms.export = true;
  perms.incidentWrite = true;
  perms.vpnAi = true;
  perms.aiUse = true;
  aiExplainMock.mockResolvedValue(undefined);
  apiMocks.overview.mockResolvedValue(SAMPLE_OVERVIEW);
  apiMocks.people.mockResolvedValue(SAMPLE_PEOPLE);
  apiMocks.sessions.mockResolvedValue({ items: [], total: 0, page: 1, pageSize: 20, meta: SAMPLE_OVERVIEW.meta });
  apiMocks.timeline.mockResolvedValue({ from: '2026-12-07', to: '2026-12-09', accounts: [], availableAccounts: [], people: [], meta: SAMPLE_OVERVIEW.meta });
  apiMocks.failures.mockResolvedValue(SAMPLE_FAILURES);
  apiMocks.failureDetails.mockResolvedValue(SAMPLE_FAILURES);
  apiMocks.exportExcel.mockResolvedValue(undefined);
});

describe('VP-4 VPN 使用紀錄頁元件測試', () => {
  it('網管權限:顯示四個分頁、G2 在線名單按鈕、G6 Top 10、匯出 Excel、資料不完整提示;總覽頁不顯示登入失敗 AI 面板', async () => {
    const w = mountPage();
    await flushPromises();

    const text = w.text();
    expect(text).toContain('總覽');
    expect(text).toContain('連線紀錄');
    expect(text).toContain('人員時間軸');
    expect(text).toContain('登入失敗');
    expect(w.find('[data-testid="vpn-online-count"]').text()).toContain('3 人');
    expect(w.find('[data-testid="vpn-online-list-btn"]').exists()).toBe(true);
    expect(w.find('[data-testid="vpn-g6-card"]').exists()).toBe(true);
    expect(w.find('[data-testid="vpn-toolbar-export-btn"]').exists()).toBe(true);
    const alertEl = w.find('[data-testid="vpn-incomplete-alert"]');
    expect(alertEl.exists()).toBe(true);
    expect(alertEl.text()).toContain('資料不完整提醒');
    expect(alertEl.text()).toContain('未定案');
    expect(alertEl.text()).toContain('無原始資料');
    expect(text).not.toContain('AI 判斷撞密碼');
    expect(apiMocks.people).toHaveBeenCalledTimes(1);
  });

  it('檢視者權限(無 personal / export):只顯示總覽與登入失敗、G2 只顯示人數、無 G6、無匯出按鈕,不呼叫 /people', async () => {
    perms.personal = false;
    perms.export = false;
    const w = mountPage();
    await flushPromises();

    const text = w.text();
    expect(text).toContain('總覽');
    expect(text).toContain('登入失敗');
    expect(text).not.toContain('連線紀錄');
    expect(text).not.toContain('人員時間軸');
    expect(w.find('[data-testid="vpn-online-count"]').text()).toContain('3 人');
    expect(w.find('[data-testid="vpn-online-list-btn"]').exists()).toBe(false);
    expect(w.find('[data-testid="vpn-g6-card"]').exists()).toBe(false);
    expect(w.find('[data-testid="vpn-toolbar-export-btn"]').exists()).toBe(false);
    expect(apiMocks.people).not.toHaveBeenCalled();
  });

  it('匯出期間超過 1 年時在前端先擋下並顯示錯誤,不送出 export.xlsx 請求', async () => {
    const w = mountPage();
    await flushPromises();

    const dateInputs = w.findAll('input[type="date"]');
    await dateInputs[0]!.setValue('2024-01-01');
    await dateInputs[1]!.setValue('2026-12-09');
    await flushPromises();

    expect(w.find('[data-testid="vpn-range-error"]').exists()).toBe(true);
    await w.find('[data-testid="vpn-toolbar-export-btn"]').trigger('click');
    await flushPromises();
    expect(apiMocks.exportExcel).not.toHaveBeenCalled();
    expect(w.find('[data-testid="vpn-export-error"]').exists()).toBe(true);
  });

  it('點擊「列印 / 存 PDF」呼叫 window.print()', async () => {
    const origPrint = window.print;
    const printMock = vi.fn();
    Object.defineProperty(window, 'print', { value: printMock, configurable: true, writable: true });
    try {
      const w = mountPage();
      await flushPromises();

      await w.find('[data-testid="vpn-print-btn"]').trigger('click');
      expect(printMock).toHaveBeenCalledTimes(1);
    } finally {
      Object.defineProperty(window, 'print', { value: origPrint, configurable: true, writable: true });
    }
  });

  it('V4-M1: 匯出按鈕旁顯示匯出期間,且只帶 from / to(不帶入個人篩選條件)', async () => {
    const w = mountPage();
    await flushPromises();

    const periodBadge = w.find('[data-testid="vpn-export-period"]');
    expect(periodBadge.exists()).toBe(true);
    expect(periodBadge.text()).toContain('匯出期間：');

    // 切到連線紀錄輸入帳號篩選後再按工具列匯出,仍只應送出 { from, to }
    const tabBtns = w.find('[data-testid="vpn-tabs"]').findAll('button');
    const sessBtn = tabBtns.find((b) => b.text().includes('連線紀錄'))!;
    await sessBtn.trigger('click');
    await flushPromises();

    const accInput = w.find('input[placeholder="帳號 / 工號"]');
    await accInput.setValue('S000001');
    await w.find('[data-testid="vpn-toolbar-export-btn"]').trigger('click');
    await flushPromises();

    expect(apiMocks.exportExcel).toHaveBeenCalledTimes(1);
    const arg = apiMocks.exportExcel.mock.calls[0]![0];
    expect(Object.keys(arg).sort()).toEqual(['from', 'to']);
  });

  it('V4-M2 + V4-L3: G6、在線名單按鈕、G10 開事件單容器與其他三個分頁根節點皆帶 no-print', async () => {
    const w = mountPage();
    await flushPromises();

    expect(w.find('[data-testid="vpn-g6-card"]').classes()).toContain('no-print');
    expect(w.find('[data-testid="vpn-online-list-btn"]').classes()).toContain('no-print');
    expect(w.find('[data-testid="vpn-g10-mark-wrap"]').classes()).toContain('no-print');

    const tabBtns = w.find('[data-testid="vpn-tabs"]').findAll('button');
    await tabBtns.find((b) => b.text().includes('連線紀錄'))!.trigger('click');
    await flushPromises();
    expect(w.find('[data-testid="vpn-sessions-tab"]').classes()).toContain('no-print');

    await tabBtns.find((b) => b.text().includes('人員時間軸'))!.trigger('click');
    await flushPromises();
    expect(w.find('[data-testid="vpn-timeline-tab"]').classes()).toContain('no-print');

    await tabBtns.find((b) => b.text().includes('登入失敗'))!.trigger('click');
    await flushPromises();
    expect(w.find('[data-testid="vpn-failures-tab"]').classes()).toContain('no-print');
  });

  it('V4-M2 + V3-M1: 無 personal 權限進入登入失敗分頁只呼叫 failures、不呼叫 failureDetails,且顯示 reason 中文標籤', async () => {
    perms.personal = false;
    perms.export = false;
    const w = mountPage();
    await flushPromises();
    apiMocks.failures.mockClear();
    apiMocks.failureDetails.mockClear();

    const failBtn = w.find('[data-testid="vpn-tabs"]').findAll('button').find((b) => b.text().includes('登入失敗'))!;
    await failBtn.trigger('click');
    await flushPromises();

    expect(apiMocks.failures).toHaveBeenCalledTimes(1);
    expect(apiMocks.failureDetails).not.toHaveBeenCalled();
    expect(w.text()).toContain('帳號或密碼錯誤');
  });

  it('V4-L1 + V3-M2: 總覽載入失敗統計出錯顯示「失敗統計載入失敗」;metrics.failures 為 null 顯示「暫時無法取得」', async () => {
    apiMocks.overview.mockResolvedValueOnce({
      ...SAMPLE_OVERVIEW,
      metrics: { ...SAMPLE_OVERVIEW.metrics, failures: null },
      meta: { ...SAMPLE_OVERVIEW.meta, failuresUnavailable: true },
    });
    apiMocks.failures.mockRejectedValueOnce(new Error('ClickHouse timeout'));

    const w = mountPage();
    await flushPromises();

    const g10Err = w.find('[data-testid="vpn-g10-error"]');
    expect(g10Err.exists()).toBe(true);
    expect(g10Err.text()).toContain('失敗統計載入失敗');
    expect(g10Err.text()).toContain('ClickHouse timeout');
    expect(w.find('[data-testid="vpn-kpi-failures"]').text()).toContain('暫時無法取得');
  });

  it('V4-L2: 請求序號過濾過期回應,先發慢回的舊回應不會覆蓋新結果', async () => {
    let resolveFirst!: (v: VpnOverviewData) => void;
    const firstPromise = new Promise<VpnOverviewData>((r) => {
      resolveFirst = r;
    });
    apiMocks.overview.mockReturnValueOnce(firstPromise);

    const w = mountPage();
    // 第二次查詢先完成(users = 99)
    apiMocks.overview.mockResolvedValueOnce({
      ...SAMPLE_OVERVIEW,
      metrics: { ...SAMPLE_OVERVIEW.metrics, users: 99 },
    });
    const refreshBtn = w.findAll('button').find((b) => b.text().includes('重新整理'))!;
    await refreshBtn.trigger('click');
    await flushPromises();
    expect(w.text()).toContain('99');

    // 第一次查詢這時才回來(users = 12),應被丟棄
    resolveFirst(SAMPLE_OVERVIEW);
    await flushPromises();
    expect(w.text()).toContain('99');
  });

  it('V3-M4 配合: 選擇超過 92 天(如去年)在非匯出分頁先擋並提示年報或 Excel,仍可匯出 Excel', async () => {
    const w = mountPage();
    await flushPromises();
    apiMocks.overview.mockClear();

    const lastYearBtn = w.findAll('button').find((b) => b.text().trim() === '去年')!;
    await lastYearBtn.trigger('click');
    await flushPromises();

    expect(apiMocks.overview).not.toHaveBeenCalled();
    expect(w.find('[data-testid="vpn-range-error"]').text()).toContain('年度請看管理報告年報或匯出 Excel');

    await w.find('[data-testid="vpn-toolbar-export-btn"]').trigger('click');
    await flushPromises();
    expect(apiMocks.exportExcel).toHaveBeenCalledTimes(1);
  });

  it('驗收 §4-1: 資料不完整提醒透過 GAlert 預設 slot 顯示缺漏與未定案天數說明', async () => {
    apiMocks.overview.mockResolvedValueOnce({
      ...SAMPLE_OVERVIEW,
      meta: {
        ...SAMPLE_OVERVIEW.meta,
        partialDays: ['2026-12-08', '2026-12-09'],
        missingDays: ['2026-12-03', '2026-12-04', '2026-12-05', '2026-12-06'],
        nodataDays: [],
        incomplete: true,
      },
    });
    const w = mountPage();
    await flushPromises();

    const alertText = w.find('[data-testid="vpn-incomplete-alert"]').text();
    expect(alertText).toContain('資料不完整提醒');
    expect(alertText).toContain('未定案 / 今日即時 2 天');
    expect(alertText).toContain('缺漏 4 天');
  });

  it('驗收 §4-2: 列印抬頭含期間與無個資聲明，統計圖表區與 G10 表格可供列印且排除個人明細', async () => {
    const w = mountPage();
    await flushPromises();

    const header = w.find('.vpn-print-header');
    expect(header.exists()).toBe(true);
    expect(header.text()).toContain('僅含彙整統計，不含個人明細');
    expect(w.find('.vpn-chart-grid').exists()).toBe(true);
    expect(w.find('.vpn-g10-card').exists()).toBe(true);
    expect(w.find('.vpn-toolbar').classes()).toContain('no-print');
    expect(w.find('[data-testid="vpn-g6-card"]').classes()).toContain('no-print');
  });

  it('驗收 §4-4: 總覽平均每次時長指標卡標註「不含目前在線」', async () => {
    const w = mountPage();
    await flushPromises();
    expect(w.text()).toContain('平均每次時長（不含目前在線）');
  });

  it('VP-6 !275 L2: 今日為 nodata 時隱藏目前在線橫幅、失敗卡顯示「—」不誤顯示 0', async () => {
    apiMocks.overview.mockResolvedValueOnce({
      ...SAMPLE_OVERVIEW,
      metrics: { users: 0, sessions: 0, totalHours: 0, avgDurationMin: 0, peakConcurrent: 0, failures: 0 },
      prev: null,
      onlineCount: null,
      onlineSessions: null,
      dailyTrend: [{ day: '2026-12-09', users: null, sessions: null, hours: null, peakConcurrent: null, status: 'nodata' }],
      concurrent: [{ t: '2026-12-09T00:00:00+08:00', count: null }],
      successVsFail: [{ day: '2026-12-09', success: null, portalAuth: null, gatewayAuth: null, otherFail: null, totalFail: null }],
      meta: {
        from: '2026-12-09',
        to: '2026-12-09',
        days: 1,
        hasData: false,
        todayLive: false,
        earliestDay: null,
        partialDays: [],
        missingDays: [],
        failedDays: [],
        nodataDays: ['2026-12-09'],
        incomplete: true,
        failuresUnavailable: false,
        openNotCountedNote: null,
      },
    });
    const w = mountPage();
    await flushPromises();

    expect(w.find('[data-testid="vpn-online-count"]').exists()).toBe(false);
    expect(w.find('[data-testid="vpn-kpi-failures"]').text().trim()).toBe('—');
    expect(w.find('[data-testid="vpn-incomplete-alert"]').text()).toContain('所選期間尚無 VPN 統計資料');
  });

  it('VP-6: 網管進入登入失敗分頁顯示「AI 判斷撞密碼」面板並以 kind=vpn 呼叫 AI 解讀(只送期間/地區)', async () => {
    aiExplainMock.mockImplementationOnce(async (_body, onEvent: (e: { event: string; data: unknown }) => void) => {
      onEvent({
        event: 'meta',
        data: {
          kind: 'vpn',
          model: 'test-model',
          source: 'clickhouse',
          from: '2026-12-07',
          to: '2026-12-09',
          totalFailures: 42,
          uniqueIps: 3,
          suspiciousIps: 1,
          partial: false,
          gapsKnown: true,
          contextChars: 300,
          clipped: false,
          notes: [],
          vectorError: false,
        },
      });
      onEvent({ event: 'content', data: { text: '## 整體研判\n198.51.100.7 高度疑似撞密碼並曾成功登入。' } });
      onEvent({ event: 'done', data: { finish: 'stop', truncated: false } });
    });

    const w = mountPage();
    await flushPromises();

    const failBtn = w.find('[data-testid="vpn-tabs"]').findAll('button').find((b) => b.text().includes('登入失敗'))!;
    await failBtn.trigger('click');
    await flushPromises();

    const aiPanel = w.find('[data-testid="vpn-ai-panel"]');
    expect(aiPanel.exists()).toBe(true);
    const runBtn = aiPanel.findAll('button').find((b) => b.text().includes('AI 判斷撞密碼'))!;
    expect(runBtn).toBeTruthy();

    await runBtn.trigger('click');
    await flushPromises();

    expect(aiExplainMock).toHaveBeenCalledTimes(1);
    const reqBody = aiExplainMock.mock.calls[0]![0];
    expect(reqBody.kind).toBe('vpn');
    expect(reqBody.params).toHaveProperty('from');
    expect(reqBody.params).toHaveProperty('to');
    expect(reqBody.params).not.toHaveProperty('account');
    expect(aiPanel.text()).toContain('198.51.100.7 高度疑似撞密碼並曾成功登入');
  });

  it('VP-6: 無 netops.vpn-page.ai 權限(檢視者)於登入失敗分頁隱藏 AI 判斷撞密碼面板', async () => {
    perms.personal = false;
    perms.export = false;
    perms.vpnAi = false;

    const w = mountPage();
    await flushPromises();

    const failBtn = w.find('[data-testid="vpn-tabs"]').findAll('button').find((b) => b.text().includes('登入失敗'))!;
    await failBtn.trigger('click');
    await flushPromises();

    expect(w.find('[data-testid="vpn-ai-panel"]').exists()).toBe(false);
    expect(w.text()).not.toContain('AI 判斷撞密碼');
  });
});
