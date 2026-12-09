import { describe, expect, it } from 'vitest';
import {
  buildRegenPeriodOptions,
  formatMetaPeriod,
  formatPeriodOptionLabel,
  isDraftOverdue,
  kpiDeltaTone,
  periodDateRange,
  recentCompletedPeriods,
  reportMissingNotice,
  type ReportContent,
  type ReportSummaryItem,
} from '@/api/report';
import type { ChartThemeTokens } from '@/components/incident/timelineOption';
import { buildR10VpnCountriesOption, buildR2TrendOption, buildR4TopThreatsOption, buildR6AdOption, buildR9VpnTrendOption } from '@/components/report/reportCharts';

const TOKENS: ChartThemeTokens = {
  critical: '#e0483e',
  high: '#e0901a',
  medium: '#2f7de1',
  low: '#0891b2',
  primary: '#0284c7',
  text: '#0b2233',
  text2: '#475d6e',
  text3: '#6b7f8e',
  line: '#ccc',
  surface: '#fff',
  heatLow: '#e0f2fe',
  heatHigh: '#ef4444',
};

describe('RP-3 管理報告工具函式', () => {
  it('isDraftOverdue 判斷草稿超過 3 個工作天未發布(排除週末)', () => {
    // 2026-12-01(週二)建立 → 2026-12-04(週五)剛好 3 個工作天(未逾期);2026-12-07(週一)第 4 個工作天(逾期)
    expect(isDraftOverdue('2026-12-01T00:00:00.000Z', Date.parse('2026-12-04T00:00:00.000Z'))).toBe(false);
    expect(isDraftOverdue('2026-12-01T00:00:00.000Z', Date.parse('2026-12-07T00:00:00.000Z'))).toBe(true);
  });

  it('kpiDeltaTone 依指標語意決定紅綠方向(威脅上升 danger、阻擋率上升 success)', () => {
    expect(kpiDeltaTone(15, true)).toBe('danger');
    expect(kpiDeltaTone(-10, true)).toBe('success');
    expect(kpiDeltaTone(5, false)).toBe('success');
    expect(kpiDeltaTone(-5, false)).toBe('danger');
    expect(kpiDeltaTone(0, true)).toBe('neutral');
    expect(kpiDeltaTone(null, true)).toBe('neutral');
  });

  it('buildR4TopThreatsOption tooltip 跳脫 HTML 防 XSS 且新出現標記 [新]', () => {
    const content = {
      r4TopThreats: [{ name: '<img src=x onerror=alert(1)>', count: 99, prevCount: 0, deltaPct: null, isNew: true, severity: 'high' }],
    } as unknown as ReportContent;
    const opt = buildR4TopThreatsOption(content, TOKENS);
    const yData = (opt.yAxis as { data: string[] }).data;
    expect(yData[0]).toContain('[新]');
    const fmt = (opt.tooltip as { formatter: (raw: unknown) => string }).formatter;
    const html = fmt({ dataIndex: 0 });
    expect(html).not.toContain('<img');
    expect(html).toContain('&lt;img');
  });

  it('N6:buildR2TrendOption 週粒度(季報 14 週)強制 axisLabel.interval === 0,日粒度維持自動間隔', () => {
    const labels14 = Array.from({ length: 14 }, (_, i) => `第 ${i + 1} 週`);
    const weekOpt = buildR2TrendOption(
      {
        r2Trend: {
          granularity: 'week',
          labels: labels14,
          current: Array(14).fill(100),
          previous: Array(14).fill(80),
        },
      } as unknown as ReportContent,
      TOKENS,
    );
    const weekX = weekOpt.xAxis as { data: string[]; axisLabel?: { interval?: number } };
    expect(weekX.data).toHaveLength(14);
    expect(weekX.data[13]).toBe('第 14 週');
    expect(weekX.axisLabel?.interval).toBe(0);

    const dayOpt = buildR2TrendOption(
      {
        r2Trend: {
          granularity: 'day',
          labels: ['11-01', '11-02'],
          current: [10, 20],
          previous: [5, 15],
        },
      } as unknown as ReportContent,
      TOKENS,
    );
    const dayX = dayOpt.xAxis as { axisLabel?: { interval?: number } };
    expect(dayX.axisLabel?.interval).toBeUndefined();
  });
});

describe('reportMissingNotice:依來源說明缺資料(B6)', () => {
  const baseMeta: Omit<ReportContent['meta'], 'missingDays'> = {
    type: 'weekly',
    periodKey: '2026-W49',
    fromDay: '2026-11-30',
    toDay: '2026-12-06',
    prevPeriodKey: '2026-W48',
    prevFromDay: '2026-11-23',
    prevToDay: '2026-11-29',
    prevMissingDays: [],
    topApproximate: true,
  };

  it('沒有缺漏回 null', () => {
    expect(reportMissingNotice({ ...baseMeta, missingDays: [], missingBySource: { pa: [], ad: [] } })).toBeNull();
  });

  it('只有 PA 缺:寫出 PA 缺幾天與日期,不提 AD', () => {
    const t = reportMissingNotice({
      ...baseMeta,
      missingDays: ['2026-11-30', '2026-12-01', '2026-12-02'],
      missingBySource: { pa: ['2026-11-30', '2026-12-01', '2026-12-02'], ad: [] },
    })!;
    expect(t).toContain('防火牆 PA缺 3 天（2026-11-30、2026-12-01、2026-12-02）');
    expect(t).not.toContain('AD 缺');
    expect(t).toContain('不計為 0');
  });

  it('只有 AD 缺 / 兩者都缺:分別列出來源', () => {
    const ad = reportMissingNotice({ ...baseMeta, missingDays: ['2026-12-01'], missingBySource: { pa: [], ad: ['2026-12-01'] } })!;
    expect(ad).toContain('AD 缺 1 天（2026-12-01）');
    expect(ad).not.toContain('防火牆 PA缺');
    const both = reportMissingNotice({
      ...baseMeta,
      missingDays: ['2026-12-01', '2026-12-02'],
      missingBySource: { pa: ['2026-12-01'], ad: ['2026-12-02'] },
    })!;
    expect(both).toContain('防火牆 PA缺 1 天（2026-12-01）');
    expect(both).toContain('AD 缺 1 天（2026-12-02）');
  });

  it('舊版報告(沒有 missingBySource)只寫總天數;超過 5 天只列前 5 天', () => {
    const days = ['2026-11-01', '2026-11-02', '2026-11-03', '2026-11-04', '2026-11-05', '2026-11-06', '2026-11-07'];
    const old = reportMissingNotice({ ...baseMeta, missingDays: days })!;
    expect(old).toContain('本期共有 7 天缺少每日統計資料');
    const many = reportMissingNotice({ ...baseMeta, missingDays: days, missingBySource: { pa: [], ad: days } })!;
    expect(many).toContain('2026-11-05 等 7 天');
    expect(many).not.toContain('2026-11-06');
  });
});

describe('P1 / P2 管理報告期間下拉與日期範圍格式', () => {
  it('P1:跨年 ISO 週(2026-W53 / 2027-W01)與閏年 2 月(2028-02 / 2027-02)日期計算與後端一致', () => {
    expect(periodDateRange('weekly', '2026-W53')).toEqual({ fromDay: '2026-12-28', toDay: '2027-01-03' });
    expect(periodDateRange('weekly', '2027-W01')).toEqual({ fromDay: '2027-01-04', toDay: '2027-01-10' });
    expect(periodDateRange('weekly', '2027-W53')).toBeNull();
    expect(periodDateRange('monthly', '2028-02')).toEqual({ fromDay: '2028-02-01', toDay: '2028-02-29' });
    expect(periodDateRange('monthly', '2027-02')).toEqual({ fromDay: '2027-02-01', toDay: '2027-02-28' });
    expect(periodDateRange('quarterly', '2026-Q3')).toEqual({ fromDay: '2026-07-01', toDay: '2026-09-30' });

    // 2027-01-03(台灣時間)當天 2026-W53 尚未結束 → 最新已結束為 2026-W52
    const onJan3 = recentCompletedPeriods('weekly', new Date('2027-01-03T04:00:00Z'));
    expect(onJan3).toHaveLength(12);
    expect(onJan3[0]?.periodKey).toBe('2026-W52');

    // 2027-01-04(台灣時間)2026-W53 已結束 → 最新已結束為 2026-W53
    const onJan4 = recentCompletedPeriods('weekly', new Date('2027-01-04T04:00:00Z'));
    expect(onJan4[0]?.periodKey).toBe('2026-W53');

    // 月報 12 筆、季報 4 筆,不含未結束期間
    const months = recentCompletedPeriods('monthly', new Date('2028-03-01T04:00:00Z'));
    expect(months).toHaveLength(12);
    expect(months[0]).toEqual({ periodKey: '2028-02', fromDay: '2028-02-01', toDay: '2028-02-29' });

    const quarters = recentCompletedPeriods('quarterly', new Date('2026-12-07T04:00:00Z'));
    expect(quarters).toHaveLength(4);
    expect(quarters.map((q) => q.periodKey)).toEqual(['2026-Q3', '2026-Q2', '2026-Q1', '2025-Q4']);
  });

  it('P1:buildRegenPeriodOptions 合併既有報告並附日期範圍與狀態', () => {
    expect(formatPeriodOptionLabel('weekly', '2026-W46')).toBe('2026-W46（11-09 ~ 11-15）');
    expect(formatPeriodOptionLabel('monthly', '2026-11')).toBe('2026-11');
    expect(formatPeriodOptionLabel('quarterly', '2026-Q3')).toBe('2026-Q3（07-01 ~ 09-30）');

    const existing: ReportSummaryItem[] = [
      { type: 'weekly', periodKey: '2026-W49', status: 'draft', missingDays: [], generatedAt: '2026-12-07T00:00:00Z', publishedAt: null, publishedBy: null, version: '1' },
      { type: 'weekly', periodKey: '2026-W20', status: 'published', missingDays: [], generatedAt: '2026-05-18T00:00:00Z', publishedAt: '2026-05-18T01:00:00Z', publishedBy: null, version: '1' },
    ];
    const opts = buildRegenPeriodOptions('weekly', existing, new Date('2026-12-07T04:00:00Z'));
    expect(opts).toHaveLength(13); // 12 週 + 較早的 2026-W20
    expect(opts[0]).toEqual({ value: '2026-W49', label: '2026-W49（11-30 ~ 12-06） · 草稿' });
    expect(opts.at(-1)?.value).toBe('2026-W20');
    expect(opts.at(-1)?.label).toContain('已發布');
  });

  it('P2:formatMetaPeriod 顯示週期與日期範圍,舊報告無日期時僅顯示週期代碼', () => {
    expect(formatMetaPeriod('2026-W45', '2026-11-02', '2026-11-08')).toBe('2026-W45（2026-11-02 ~ 2026-11-08）');
    expect(formatMetaPeriod('2026-W45', undefined, undefined)).toBe('2026-W45');
  });

  it('VP-5:年報期間工具只列已結束年份,並支援 VPN 缺漏提示、R2 月粒度與 R9/R10 圖表 XSS 跳脫', () => {
    expect(periodDateRange('yearly', '2025')).toEqual({ fromDay: '2025-01-01', toDay: '2025-12-31' });
    expect(formatPeriodOptionLabel('yearly', '2025')).toBe('2025');
    // 2026-12-09 當天 2026 年尚未結束,只列 2025..2021
    const years = recentCompletedPeriods('yearly', new Date('2026-12-09T04:00:00Z'));
    expect(years.map((y) => y.periodKey)).toEqual(['2025', '2024', '2023', '2022', '2021']);

    // V5-M1: missingDays 只含 PA/AD(為空)但 missingBySource.vpn 有缺漏時仍顯示 VPN 缺漏提示
    const notice = reportMissingNotice({
      type: 'monthly',
      periodKey: '2026-12',
      fromDay: '2026-12-01',
      toDay: '2026-12-31',
      prevPeriodKey: '2026-11',
      prevFromDay: '2026-11-01',
      prevToDay: '2026-11-30',
      missingDays: [],
      prevMissingDays: [],
      missingBySource: { pa: [], ad: [], vpn: ['2026-12-01', '2026-12-02'] },
      topApproximate: true,
    });
    expect(notice).toContain('VPN 缺 2 天');
    expect(notice).toContain('R9、R10');

    // V5-L3: 年報 R6 x 軸標籤用「N月」(同時相容新版「1月」與舊版「2025-01」)
    const r6Yearly = buildR6AdOption(
      {
        meta: { type: 'yearly' },
        r6AdSecurity: {
          trend: [
            { day: '1月', authFail: 10, lockout: 1 },
            { day: '2025-02', authFail: 20, lockout: 2 },
          ],
        },
      } as unknown as ReportContent,
      TOKENS,
    );
    expect((r6Yearly.xAxis as { data: string[] }).data).toEqual(['1月', '2月']);

    const monthOpt = buildR2TrendOption(
      {
        r2Trend: {
          granularity: 'month',
          labels: Array.from({ length: 12 }, (_, i) => `${i + 1}月`),
          current: Array(12).fill(50),
          previous: Array(12).fill(40),
        },
      } as unknown as ReportContent,
      TOKENS,
    );
    expect((monthOpt.xAxis as { axisLabel?: { interval?: number } }).axisLabel?.interval).toBe(0);

    const r9 = buildR9VpnTrendOption(
      {
        r9VpnUsage: {
          trend: { granularity: 'month', labels: ['1月', '2月'], current: [10, null], previous: [8, 9] },
        },
      } as unknown as ReportContent,
      TOKENS,
    );
    expect((r9.series as { connectNulls: boolean }[])[0]!.connectNulls).toBe(false);

    const r10 = buildR10VpnCountriesOption(
      {
        r10VpnSecurity: {
          topFailCountries: [{ country: '<svg onload=alert(1)>', count: 55, prevCount: null, deltaPct: null }],
        },
      } as unknown as ReportContent,
      TOKENS,
    );
    const html = (r10.tooltip as { formatter: (raw: unknown) => string }).formatter({ dataIndex: 0 });
    expect(html).not.toContain('<svg');
    expect(html).toContain('&lt;svg');
  });
});
