/**
 * VP-4 VPN 使用紀錄工具函式與圖表 XSS 防護單元測試(docs/VPN-REPORT-PLAN.md §5、§5.5)。
 */
import { describe, expect, it } from 'vitest';
import {
  computePresetRange,
  formatVpnDuration,
  validateVpnExportRange,
  validateVpnQueryRange,
  validateVpnRange,
  vpnIncompleteNotice,
  type VpnOverviewData,
  type VpnPeopleData,
  type VpnTimelinePerson,
} from '@/api/vpn';
import type { ChartThemeTokens } from '@/components/incident/timelineOption';
import {
  buildG3TrendOption,
  buildG4ConcurrentOption,
  buildG5HeatmapOption,
  buildG6TopUsersOption,
  buildG8RegionsOption,
  buildG9SuccessFailOption,
  buildVpnTimelineOption,
} from '@/components/vpn/vpnCharts';

const TOKENS: ChartThemeTokens = {
  critical: '#e0483e',
  high: '#e0901a',
  medium: '#2f7de1',
  low: '#0891b2',
  primary: '#0369a1',
  text: '#0b2233',
  text2: '#475d6e',
  text3: '#6b7f8e',
  line: '#ccc',
  surface: '#fff',
  heatLow: '#e0f2fe',
  heatHigh: '#ef4444',
};

describe('VP-4 期間預設與驗證', () => {
  const NOW = Date.parse('2026-12-09T14:00:00+08:00');

  it('計算今天 / 7 天 / 30 天 / 本月 / 上個月 / 今年 / 去年', () => {
    expect(computePresetRange('today', NOW)).toEqual({ from: '2026-12-09', to: '2026-12-09' });
    expect(computePresetRange('7d', NOW)).toEqual({ from: '2026-12-03', to: '2026-12-09' });
    expect(computePresetRange('30d', NOW)).toEqual({ from: '2026-11-10', to: '2026-12-09' });
    expect(computePresetRange('thisMonth', NOW)).toEqual({ from: '2026-12-01', to: '2026-12-09' });
    expect(computePresetRange('lastMonth', NOW)).toEqual({ from: '2026-11-01', to: '2026-11-30' });
    expect(computePresetRange('thisYear', NOW)).toEqual({ from: '2026-01-01', to: '2026-12-09' });
    expect(computePresetRange('lastYear', NOW)).toEqual({ from: '2025-01-01', to: '2025-12-31' });
  });

  it('validateVpnQueryRange 上限 92 天提示改看年報或匯出 Excel;validateVpnExportRange 上限 366 天(V3-M4)', () => {
    expect(validateVpnQueryRange('2026-09-01', '2026-12-01')).toBeNull(); // 92 天
    expect(validateVpnQueryRange('2026-09-01', '2026-12-02')).toContain('年度請看管理報告年報或匯出 Excel'); // 93 天
    expect(validateVpnExportRange('2025-01-01', '2025-12-31')).toBeNull(); // 365 天
    expect(validateVpnExportRange('2025-01-01', '2026-01-02')).toContain('1 年'); // 367 天
    expect(validateVpnRange('2026-12-09', '2026-12-01')).toContain('不可晚於');
    expect(validateVpnRange('2026-02-30', '2026-03-01')).toContain('日期格式');
  });

  it('formatVpnDuration 與 vpnIncompleteNotice 格式正確', () => {
    expect(formatVpnDuration(null)).toBe('—');
    expect(formatVpnDuration(45)).toBe('45 秒');
    expect(formatVpnDuration(3900)).toBe('1 小時 5 分');

    expect(
      vpnIncompleteNotice({
        from: '2026-12-01',
        to: '2026-12-07',
        days: 7,
        hasData: false,
        todayLive: false,
        earliestDay: '2026-12-08',
        partialDays: [],
        missingDays: ['2026-12-01'],
        failedDays: [],
        nodataDays: [],
        incomplete: true,
      }),
    ).toContain('2026-12-08');

    expect(
      vpnIncompleteNotice({
        from: '2026-12-01',
        to: '2026-12-07',
        days: 7,
        hasData: true,
        todayLive: false,
        earliestDay: '2026-12-01',
        partialDays: ['2026-12-07'],
        missingDays: ['2026-12-02'],
        failedDays: [],
        nodataDays: [],
        incomplete: true,
      }),
    ).toContain('資料不完整');
  });
});

describe('VP-4 圖表建構與 XSS 跳脫', () => {
  it('G3 趨勢圖缺漏日維持 null 且 connectNulls 為 false', () => {
    const data = {
      dailyTrend: [
        { day: '2026-12-06', users: null, sessions: null, hours: null, peakConcurrent: null, status: 'nodata' },
        { day: '2026-12-07', users: 10, sessions: 12, hours: 25.5, peakConcurrent: 5, status: 'final' },
      ],
    } as unknown as VpnOverviewData;
    const opt = buildG3TrendOption(data, TOKENS);
    const series = opt.series as { data: unknown[]; connectNulls?: boolean }[];
    expect(series[0]!.data[0]).toBeNull();
    expect(series[1]!.connectNulls).toBe(false);
  });

  it('G8 非 TW 地區使用警示色且 tooltip 跳脫 XSS', () => {
    const data = {
      regions: [
        { region: 'TW', count: 50, nonTw: false },
        { region: '<img src=x onerror=alert(1)>', count: 5, nonTw: true },
      ],
    } as unknown as VpnOverviewData;
    const opt = buildG8RegionsOption(data, TOKENS);
    const s = (opt.series as { data: { itemStyle: { color: string } }[] }[])[0]!;
    // reversed: index 0 is nonTw, index 1 is TW
    expect(s.data[0]!.itemStyle.color).toBe(TOKENS.high);
    expect(s.data[1]!.itemStyle.color).toBe(TOKENS.primary);
    const fmt = (opt.tooltip as { formatter: (raw: unknown) => string }).formatter;
    const html = fmt({ dataIndex: 0 });
    expect(html).not.toContain('<img');
    expect(html).toContain('&lt;img');
  });

  it('G6 與人員時間軸 tooltip 皆跳脫 PA 字串防 XSS', () => {
    const people = {
      topUsers: [{ account: '<b>S000001</b>', name: '', department: '', sessions: 3, hours: 4.5, avgDurationMin: 90 }],
      onlineList: [],
    } as unknown as VpnPeopleData;
    const g6 = buildG6TopUsersOption(people, TOKENS);
    const g6Html = (g6.tooltip as { formatter: (raw: unknown) => string }).formatter({ dataIndex: 0 });
    expect(g6Html).not.toContain('<b>S000001');
    expect(g6Html).toContain('&lt;b&gt;S000001');
    expect(g6Html).toContain('不含目前在線');

    const tlPeople: VpnTimelinePerson[] = [
      {
        account: 'S000001',
        name: '',
        department: '',
        totalHours: 2,
        sessionsCount: 1,
        segments: [
          {
            day: '2026-12-07',
            startAt: '2026-12-07T09:00:00+08:00',
            endAt: '2026-12-07T11:00:00+08:00',
            startMinute: 540,
            endMinute: 660,
            durationSec: 7200,
            endReason: 'logout',
            machine: '<script>x</script>',
            region: 'TW',
            publicIp: '203.0.113.10',
          },
        ],
      },
    ];
    const tl = buildVpnTimelineOption({ people: tlPeople, from: '2026-12-07', to: '2026-12-07', tokens: TOKENS });
    const barDatum = ((tl.option.series as { data: unknown[] }[])[0]!.data)[0];
    const tlHtml = (tl.option.tooltip as { formatter: (raw: unknown) => string }).formatter({ data: barDatum });
    expect(tlHtml).not.toContain('<script>');
    expect(tlHtml).toContain('&lt;script&gt;');
  });

  it('驗收 §4-3/§4-6: G5 無資料時回純文字空狀態不畫格子;有資料時預留 bottom 空間避免 visualMap 蓋到 X 軸', () => {
    const emptyData = {
      heatmap: Array.from({ length: 168 }, (_, i) => ({
        weekday: Math.floor(i / 24),
        hour: i % 24,
        avgOnline: 0,
        sampleDays: 0,
      })),
      meta: { hasData: false },
    } as unknown as VpnOverviewData;
    const emptyOpt = buildG5HeatmapOption(emptyData, TOKENS);
    expect(emptyOpt.series).toEqual([]);
    expect(emptyOpt.xAxis).toBeUndefined();
    expect(emptyOpt.visualMap).toBeUndefined();
    const graphic = emptyOpt.graphic as { style?: { text?: string } }[];
    expect(graphic[0]?.style?.text).toBe('所選期間沒有資料');

    const withData = {
      heatmap: [
        { weekday: 1, hour: 9, avgOnline: 3.5, sampleDays: 2 },
        { weekday: 2, hour: 10, avgOnline: 0, sampleDays: 0 },
      ],
      meta: { hasData: true },
    } as unknown as VpnOverviewData;
    const opt = buildG5HeatmapOption(withData, TOKENS);
    const grid = opt.grid as { bottom: number };
    const vm = opt.visualMap as { bottom: number };
    expect(grid.bottom).toBeGreaterThanOrEqual(52);
    expect(grid.bottom - vm.bottom).toBeGreaterThanOrEqual(50);
    const cells = ((opt.series as { data: unknown[] }[])[0]!).data;
    // 未取樣(sampleDays === 0)格子不寫入，避免顯示假 0
    expect(cells).toEqual([[9, 1, 3.5]]);
  });

  it('G5 星期列加月/日:期間內只有一天時標在軸上,多天時列在提示框', () => {
    const make = (from: string, to: string) =>
      ({ heatmap: [{ weekday: 0, hour: 7, avgOnline: 1, sampleDays: 1 }], meta: { hasData: true, from, to } }) as unknown as VpnOverviewData;
    const week = buildG5HeatmapOption(make('2026-12-08', '2026-12-14'), TOKENS);
    expect((week.yAxis as { data: string[] }).data).toEqual(['週日 12/13', '週一 12/14', '週二 12/08', '週三 12/09', '週四 12/10', '週五 12/11', '週六 12/12']);
    const two = buildG5HeatmapOption(make('2026-12-01', '2026-12-14'), TOKENS);
    expect((two.yAxis as { data: string[] }).data[0]).toBe('週日');
    const tip = (two.tooltip as { formatter: (v: unknown) => string }).formatter({ value: [7, 0, 1] });
    expect(tip).toContain('2 天平均：12/06、12/13');
  });

  it('驗收複查:G5 有部分資料時不畫 splitArea 交錯底色(未取樣格子不成棋盤格),改用主題色格線', () => {
    const withData = {
      heatmap: [{ weekday: 1, hour: 9, avgOnline: 3.5, sampleDays: 2 }],
      meta: { hasData: true },
    } as unknown as VpnOverviewData;
    const opt = buildG5HeatmapOption(withData, TOKENS);
    for (const axis of [opt.xAxis, opt.yAxis] as { splitArea?: { show?: boolean }; splitLine?: { show?: boolean; lineStyle?: { color?: string } } }[]) {
      expect(axis.splitArea?.show).toBe(false);
      expect(axis.splitLine?.show).toBe(true);
      expect(axis.splitLine?.lineStyle?.color).toBe(TOKENS.line);
    }
  });

  it('驗收 §4-6: G4 缺漏日資料點強制為 null 且 connectNulls=false，全缺漏時顯示空狀態不畫 0', () => {
    const partialData = {
      dailyTrend: [
        { day: '2026-12-08', users: null, sessions: null, hours: null, peakConcurrent: null, status: 'missing' },
        { day: '2026-12-09', users: 3, sessions: 5, hours: 4.5, peakConcurrent: 2, status: 'live' },
      ],
      concurrentStepMin: 15,
      concurrent: [
        { t: '2026-12-08T23:30:00+08:00', count: 0 },
        { t: '2026-12-08T23:45:00+08:00', count: 0 },
        { t: '2026-12-09T00:00:00+08:00', count: 1 },
        { t: '2026-12-09T00:15:00+08:00', count: 2 },
      ],
      prevConcurrent: null,
      meta: { hasData: true },
    } as unknown as VpnOverviewData;
    const opt = buildG4ConcurrentOption(partialData, TOKENS);
    const s0 = (opt.series as { data: (number | null)[]; connectNulls: boolean }[])[0]!;
    expect(s0.connectNulls).toBe(false);
    expect(s0.data).toEqual([null, null, 1, 2]);

    const emptyData = {
      dailyTrend: [{ day: '2026-12-09', users: null, sessions: null, hours: null, peakConcurrent: null, status: 'nodata' }],
      concurrentStepMin: 15,
      concurrent: [{ t: '2026-12-09T00:00:00+08:00', count: null }],
      prevConcurrent: null,
      meta: { hasData: false },
    } as unknown as VpnOverviewData;
    const emptyOpt = buildG4ConcurrentOption(emptyData, TOKENS);
    expect(emptyOpt.series).toEqual([]);
    const graphic = emptyOpt.graphic as { style?: { text?: string } }[];
    expect(graphic[0]?.style?.text).toBe('所選期間沒有資料');
  });

  it('驗收 §4-3: G9 圖例設為可換行、足夠間距與 grid.top 避免「失敗(Portal)」被截斷', () => {
    const opt = buildG9SuccessFailOption(
      [{ day: '2026-12-09', success: 5, portalAuth: 1200, gatewayAuth: 640, otherFail: 25 }],
      TOKENS,
    );
    const legend = opt.legend as { type: string; itemGap: number; left: number; right: number };
    const grid = opt.grid as { top: number };
    expect(legend.type).toBe('plain');
    expect(legend.itemGap).toBeGreaterThanOrEqual(16);
    expect(legend.left).toBeDefined();
    expect(legend.right).toBeDefined();
    expect(grid.top).toBeGreaterThanOrEqual(42);
  });

  it('VP-6 !275 L2: 今天為 nodata 時 G3 tooltip 標「無原始資料（不計為 0）」,G9 全 null 回空狀態不畫 0', () => {
    const nodataOverview = {
      dailyTrend: [
        { day: '2026-12-08', users: null, sessions: null, hours: null, peakConcurrent: null, status: 'missing' },
        { day: '2026-12-09', users: null, sessions: null, hours: null, peakConcurrent: null, status: 'nodata' },
      ],
      meta: { hasData: false },
    } as unknown as VpnOverviewData;
    const g3 = buildG3TrendOption(nodataOverview, TOKENS);
    const fmt = (g3.tooltip as { formatter: (raw: unknown) => string }).formatter;
    expect(fmt([{ dataIndex: 1 }])).toContain('無原始資料（不計為 0）');
    expect(fmt([{ dataIndex: 0 }])).toContain('資料缺漏（不計為 0）');

    const g9Empty = buildG9SuccessFailOption(
      [{ day: '2026-12-09', success: null, portalAuth: null, gatewayAuth: null, otherFail: null }],
      TOKENS,
    );
    expect(g9Empty.series).toEqual([]);
    const graphic = g9Empty.graphic as { style?: { text?: string } }[];
    expect(graphic[0]?.style?.text).toBe('所選期間沒有資料');
  });
});
