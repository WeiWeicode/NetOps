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
  buildG6TopUsersOption,
  buildG8RegionsOption,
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
});
