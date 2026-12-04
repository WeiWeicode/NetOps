import { describe, expect, it } from 'vitest';
import { isDraftOverdue, kpiDeltaTone, type ReportContent } from '@/api/report';
import type { ChartThemeTokens } from '@/components/incident/timelineOption';
import { buildR4TopThreatsOption } from '@/components/report/reportCharts';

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
});
