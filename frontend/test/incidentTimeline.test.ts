import { describe, expect, it } from 'vitest';
import {
  isEvidenceLinkExpired,
  shiftTimelineAnchor,
  shiftYearMonth,
  taipeiDayUtcRange,
  timelineRangeBounds,
  type CalendarDay,
  type TimelineItem,
} from '@/api/incident';
import {
  buildCalendarOption,
  calendarChartHeight,
  calendarWeekCount,
  buildTimelineOption,
  buildTimelineRows,
  type ChartThemeTokens,
} from '@/components/incident/timelineOption';

const TOKENS: ChartThemeTokens = {
  critical: '#e0483e',
  high: '#e0901a',
  medium: '#2f7de1',
  low: '#0891b2',
  primary: '#0284c7',
  text: '#0b2233',
  text2: '#475d6e',
  text3: '#6b7f8e',
  line: '#cccccc',
  surface: '#ffffff',
  heatLow: '#e0f2fe',
  heatHigh: '#ef4444',
};

const SAMPLE_ITEMS: TimelineItem[] = [
  {
    id: 'INC-2026-0001',
    title: 'PA 掃描 <script>alert(1)</script>',
    severity: 'high',
    category: 'scan',
    status: 'resolved',
    sources: ['pa'],
    occurredFrom: '2026-12-01T01:00:00.000Z',
    occurredTo: '2026-12-01T02:00:00.000Z',
    openedAt: '2026-12-01T02:30:00.000Z',
    resolvedAt: '2026-12-01T06:00:00.000Z',
    entries: [
      {
        at: '2026-12-01T03:00:00.000Z',
        by: { emp: 'S112009', name: '王<網管>' },
        type: 'action',
        textPreview: '已確認 <b>規則</b> 封鎖',
      },
    ],
  },
  {
    id: 'INC-2026-0002',
    title: 'AD 密碼噴灑(未結案)',
    severity: 'critical',
    category: 'bruteforce',
    status: 'investigating',
    sources: ['ad'],
    occurredFrom: null,
    occurredTo: null,
    openedAt: '2026-12-03T02:00:00.000Z',
    resolvedAt: null,
    entries: [],
  },
  {
    id: 'INC-2026-0003',
    title: '手動回報異常',
    severity: 'low',
    category: 'other',
    status: 'open',
    sources: [],
    occurredFrom: null,
    occurredTo: null,
    openedAt: '2026-12-04T01:00:00.000Z',
    resolvedAt: null,
    entries: [],
  },
];

describe('時間線與日曆工具函式(IR-3)', () => {
  it('timelineRangeBounds 依台灣時間正確計算週 / 月 / 季與平移', () => {
    // 2026-12-04(週五)台灣 12:00 = UTC 04:00
    const anchor = Date.parse('2026-12-04T04:00:00.000Z');
    const wk = timelineRangeBounds('week', anchor);
    // 週一 2026-11-30 00:00+08 = 2026-11-29T16:00:00.000Z
    expect(wk.from).toBe('2026-11-29T16:00:00.000Z');
    expect(wk.label).toBe('2026/11/30 – 2026/12/06');

    const mo = timelineRangeBounds('month', anchor);
    expect(mo.from).toBe('2026-11-30T16:00:00.000Z');
    expect(mo.label).toBe('2026-12');

    const q = timelineRangeBounds('quarter', anchor);
    expect(q.from).toBe('2026-09-30T16:00:00.000Z');
    expect(q.label).toBe('2026 Q4');

    const prevMonthAnchor = shiftTimelineAnchor('month', anchor, -1);
    expect(timelineRangeBounds('month', prevMonthAnchor).label).toBe('2026-11');
  });

  it('shiftYearMonth 與 taipeiDayUtcRange 處理跨年與時區', () => {
    expect(shiftYearMonth('2026-12', 1)).toBe('2027-01');
    expect(shiftYearMonth('2026-01', -1)).toBe('2025-12');
    const day = taipeiDayUtcRange('2026-12-04');
    expect(day.from).toBe('2026-12-03T16:00:00.000Z');
    expect(day.to).toBe('2026-12-04T15:59:59.999Z');
  });

  it('MR !226 建議 1:isEvidenceLinkExpired 優先採用後端 retentionDays(如測試區 3/3/14 天)', () => {
    const now = Date.parse('2026-12-04T00:00:00.000Z');
    const d5 = new Date(now - 5 * 86_400_000).toISOString();
    const evThreat = { source: 'pa', kind: 'threat', eventFrom: d5, eventTo: d5, capturedAt: d5 };
    const evAd = { source: 'ad', kind: 'account', eventFrom: d5, eventTo: d5, capturedAt: d5 };

    // 預設(90 天)未過期
    expect(isEvidenceLinkExpired(evThreat, now)).toBe(false);
    // 測試區設定(paThreat: 3, ad: 14):PA threat 5 天已過期,AD 5 天尚未過期
    expect(isEvidenceLinkExpired(evThreat, now, { paTraffic: 3, paThreat: 3, ad: 14 })).toBe(true);
    expect(isEvidenceLinkExpired(evAd, now, { paTraffic: 3, paThreat: 3, ad: 14 })).toBe(false);
  });

  it('buildTimelineRows 支援依來源與依類別分組', () => {
    const bySource = buildTimelineRows(SAMPLE_ITEMS, 'source');
    const groupLabels = bySource.filter((r) => r.kind === 'group').map((r) => r.label);
    expect(groupLabels).toEqual(['── PA-560 (1)', '── AD 網域 (1)', '── 手動建單 (1)']);

    const byCat = buildTimelineRows(SAMPLE_ITEMS, 'category');
    const catLabels = byCat.filter((r) => r.kind === 'group').map((r) => r.label);
    expect(catLabels).toEqual(['── 掃描 (1)', '── 暴力破解 / 密碼噴灑 (1)', '── 其他 (1)']);
  });

  it('buildTimelineOption:未結案延伸至今天、今天垂直線、tooltip 跳脫 HTML 防 XSS', () => {
    const fromMs = Date.parse('2026-12-01T00:00:00.000Z');
    const toMs = Date.parse('2026-12-07T00:00:00.000Z');
    const nowMs = Date.parse('2026-12-05T00:00:00.000Z');
    const { option } = buildTimelineOption({
      items: SAMPLE_ITEMS,
      groupBy: 'source',
      fromMs,
      toMs,
      nowMs,
      tokens: TOKENS,
    });

    const series = option.series as {
      name: string;
      data: { value: number[]; incidentId: string; item?: TimelineItem; entry?: TimelineItem['entries'][number] }[];
      markLine?: { data: { xAxis: number }[] };
    }[];
    const barSeries = series[0]!;
    const entrySeries = series[1]!;

    // 未結案事件 INC-2026-0002 結束時間應延伸至 nowMs 且 isUnresolved = 1
    const openBar = barSeries.data.find((d) => d.incidentId === 'INC-2026-0002');
    expect(openBar?.value[3]).toBe(nowMs);
    expect(openBar?.value[4]).toBe(1);

    // 已結案事件 INC-2026-0001 保留發生到發現與結案時間,isUnresolved = 0
    const closedBar = barSeries.data.find((d) => d.incidentId === 'INC-2026-0001');
    expect(closedBar?.value[1]).toBe(Date.parse('2026-12-01T01:00:00.000Z'));
    expect(closedBar?.value[2]).toBe(Date.parse('2026-12-01T02:30:00.000Z'));
    expect(closedBar?.value[3]).toBe(Date.parse('2026-12-01T06:00:00.000Z'));
    expect(closedBar?.value[4]).toBe(0);

    // 今天垂直線存在
    expect(barSeries.markLine?.data[0]?.xAxis).toBe(nowMs);

    // tooltip 跳脫 HTML(不可含未跳脫 <script> 或 <b>)
    const fmt = (option.tooltip as { formatter: (raw: unknown) => string }).formatter;
    const barHtml = fmt({ seriesName: '事件期間', data: closedBar });
    expect(barHtml).not.toContain('<script>');
    expect(barHtml).toContain('&lt;script&gt;');

    const entryHtml = fmt({ seriesName: '處理紀錄', data: entrySeries.data[0] });
    expect(entryHtml).not.toContain('<b>規則</b>');
    expect(entryHtml).toContain('&lt;b&gt;規則&lt;/b&gt;');
    expect(entryHtml).toContain('&lt;網管&gt;');
  });

  it('buildCalendarOption:threatCount === null 不進 heatmap 底色且顯示「無資料」(不顯示 0)', () => {
    const days: CalendarDay[] = [
      { day: '2026-12-01', opened: 1, resolved: 1, active: 1, maxSeverity: 'critical', threatCount: 520 },
      { day: '2026-12-02', opened: 0, resolved: 0, active: 0, maxSeverity: null, threatCount: null },
    ];
    const opt = buildCalendarOption({ month: '2026-12', days, tokens: TOKENS });
    const series = opt.series as { name: string; data: unknown[] }[];

    // 只有 threatCount !== null 的 2026-12-01 進 heatmap 上色
    expect(series[0]!.data).toEqual([['2026-12-01', 520]]);

    // tooltip 對 null 顯示「無資料」,對 520 顯示「520」
    const fmt = (opt.tooltip as { formatter: (raw: unknown) => string }).formatter;
    const htmlNull = fmt({ data: { day: '2026-12-02' } });
    expect(htmlNull).toContain('PA 威脅量：無資料');
    expect(htmlNull).not.toContain('PA 威脅量：0');

    const htmlNum = fmt({ data: { day: '2026-12-01' } });
    expect(htmlNum).toContain('PA 威脅量：520');
  });

  it('buildCalendarOption:calendar 座標下 renderItem 只靠 api.coord 與 coordSys 格寬,不呼叫 api.size(B1)', () => {
    const days: CalendarDay[] = [
      { day: '2026-12-01', opened: 2, resolved: 1, active: 1, maxSeverity: 'high', threatCount: 520 },
      { day: '2026-12-02', opened: 0, resolved: 0, active: 0, maxSeverity: null, threatCount: null },
    ];
    const opt = buildCalendarOption({ month: '2026-12', days, tokens: TOKENS });
    const custom = (opt.series as { type: string; renderItem?: (...a: unknown[]) => unknown }[]).find(
      (s) => s.type === 'custom',
    )!;
    // 模擬 ECharts calendar prepareCustom:api 只有 coord / layout,沒有 size
    const api = { coord: () => [200, 100], layout: () => ({ rect: {} }) };
    const params = { dataIndex: 0, coordSys: { type: 'calendar', cellWidth: 120, cellHeight: 78 } };

    type Group = { type: string; children: { type: string; shape?: Record<string, number>; style?: { text?: string } }[] };
    const render = (p: typeof params) => custom.renderItem!(p, api) as Group;
    expect(() => render(params)).not.toThrow();
    const group = render(params);
    expect(group.type).toBe('group');
    const rect = group.children.find((c) => c.type === 'rect')!;
    expect(rect.shape).toEqual({ x: 140, y: 61, width: 120, height: 78 });
    const texts = group.children.filter((c) => c.type === 'text').map((c) => c.style?.text);
    expect(texts).toEqual(['1', '新增 2 / 結案 1', '威脅 520']);

    // 無資料日:仍畫出日期與「無資料」
    const g2 = render({ ...params, dataIndex: 1 });
    expect(g2.children.filter((c) => c.type === 'text').map((c) => c.style?.text)).toEqual(['2', '無資料']);
  });

  it('buildCalendarOption:星期在上方一排、每週一列(orient vertical、dayLabel 在上方)(B7)', () => {
    const opt = buildCalendarOption({ month: '2026-11', days: [], tokens: TOKENS });
    const cal = opt.calendar as { orient: string; dayLabel: { position: string; firstDay: number }; cellSize: [string, number] };
    expect(cal.orient).toBe('vertical');
    expect(cal.dayLabel.position).toBe('start');
    expect(cal.dayLabel.firstDay).toBe(1);
    expect(cal.cellSize[0]).toBe('auto');
  });

  it('calendarWeekCount / calendarChartHeight:依週數給高度,第一週與最後一週不被切掉(B7)', () => {
    // 2026-11-01 是週日:週一開頭時要 6 週
    expect(calendarWeekCount('2026-11')).toBe(6);
    // 2026-12-01 是週二:5 週
    expect(calendarWeekCount('2026-12')).toBe(5);
    // 2027-02-01 是週一,28 天剛好 4 週
    expect(calendarWeekCount('2027-02')).toBe(4);
    const opt = buildCalendarOption({ month: '2026-11', days: [], tokens: TOKENS });
    const cal = opt.calendar as { top: number; bottom: number; cellSize: [string, number] };
    expect(calendarChartHeight('2026-11')).toBe(cal.top + 6 * cal.cellSize[1] + cal.bottom);
    expect(calendarChartHeight('2026-11')).toBeGreaterThan(calendarChartHeight('2026-12'));
  });
});
