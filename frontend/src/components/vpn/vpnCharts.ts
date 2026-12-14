/**
 * VPN 使用紀錄 ECharts option 純函式組裝器(VP-4;docs/VPN-REPORT-PLAN.md §5.1、§5.3)。
 * 不直接 import echarts(維持 GEChart 動態載入);所有 PA 來的字串在 tooltip 與 label 皆經 escapeHtml 跳脫防 XSS。
 */
import type { VpnEndReason, VpnOverviewData, VpnPeopleData, VpnTimelinePerson } from '@/api/vpn';
import { END_REASON_META, formatVpnDuration, formatVpnTime } from '@/api/vpn';
import { escapeHtml, type ChartThemeTokens } from '@/components/incident/timelineOption';

const WEEKDAYS = ['週日', '週一', '週二', '週三', '週四', '週五', '週六'];
const HOURS = Array.from({ length: 24 }, (_, h) => `${String(h).padStart(2, '0')}時`);

/** 查詢期間內各星期(0=週日)的日期清單,格式 MM/DD;日期缺漏或格式不符時回空清單 */
function datesByWeekday(from: string | undefined, to: string | undefined): string[][] {
  const out: string[][] = WEEKDAYS.map(() => []);
  const start = Date.parse(`${from}T00:00:00Z`);
  const end = Date.parse(`${to}T00:00:00Z`);
  if (Number.isNaN(start) || Number.isNaN(end)) return out;
  for (let t = start; t <= end; t += 86_400_000) {
    const d = new Date(t);
    out[d.getUTCDay()]!.push(`${String(d.getUTCMonth() + 1).padStart(2, '0')}/${String(d.getUTCDate()).padStart(2, '0')}`);
  }
  return out;
}

/** 圖表無資料時的純文字空狀態(不畫格線與座標軸) */
function emptyChartOption(tokens: ChartThemeTokens, message = '所選期間沒有資料'): Record<string, unknown> {
  return {
    graphic: [
      {
        type: 'text',
        left: 'center',
        top: 'middle',
        style: {
          text: message,
          fill: tokens.text3,
          fontSize: 13,
        },
      },
    ],
    series: [],
  };
}

/** G3 每日使用趨勢(柱狀:使用人數 + 折線:總時數;缺漏日為 null 斷點,不補 0) */
export function buildG3TrendOption(data: VpnOverviewData, tokens: ChartThemeTokens): Record<string, unknown> {
  const rows = data.dailyTrend;
  return {
    tooltip: {
      trigger: 'axis',
      confine: true,
      formatter: (raw: unknown) => {
        const list = Array.isArray(raw) ? raw : [raw];
        const idx = (list[0] as { dataIndex?: number } | undefined)?.dataIndex ?? 0;
        const r = rows[idx];
        if (!r) return '';
        if (r.users === null) {
          const reason = r.status === 'nodata' ? '無原始資料（不計為 0）' : '資料缺漏（不計為 0）';
          return `<div><strong>${escapeHtml(r.day)}</strong></div><div>${reason}</div>`;
        }
        return [
          `<div style="font-weight:600;margin-bottom:4px">${escapeHtml(r.day)}</div>`,
          `<div>使用人數：${r.users} 人</div>`,
          `<div>連線次數：${r.sessions ?? 0} 次</div>`,
          `<div>總時數：${(r.hours ?? 0).toFixed(2)} 小時</div>`,
        ].join('');
      },
    },
    legend: { top: 2, itemGap: 18, data: ['使用人數', '總時數(小時)'], textStyle: { color: tokens.text2, fontSize: 11, padding: [0, 2, 0, 2] } },
    grid: { top: 38, right: 52, bottom: 28, left: 46 },
    xAxis: { type: 'category', data: rows.map((r) => r.day.slice(5)), axisLabel: { color: tokens.text2 } },
    yAxis: [
      { type: 'value', name: '人數', axisLabel: { color: tokens.text2 }, splitLine: { lineStyle: { color: tokens.line } } },
      { type: 'value', name: '小時', axisLabel: { color: tokens.text2 }, splitLine: { show: false } },
    ],
    series: [
      {
        name: '使用人數',
        type: 'bar',
        data: rows.map((r) => r.users),
        itemStyle: { color: tokens.primary, borderRadius: [3, 3, 0, 0] },
      },
      {
        name: '總時數(小時)',
        type: 'line',
        yAxisIndex: 1,
        smooth: true,
        connectNulls: false,
        data: rows.map((r) => r.hours),
        itemStyle: { color: tokens.high },
        lineStyle: { width: 2.5 },
      },
    ],
  };
}

/** G4 同時在線人數(每 15 分鐘 / 1 小時 / 1 天,可疊上一期;缺漏日以斷點顯示不補 0) */
export function buildG4ConcurrentOption(data: VpnOverviewData, tokens: ChartThemeTokens): Record<string, unknown> {
  const invalidDays = new Set<string>();
  for (const r of data.dailyTrend ?? []) {
    if (r.users === null || r.status === 'missing' || r.status === 'failed' || r.status === 'nodata') {
      invalidDays.add(r.day);
    }
  }
  const curValues = data.concurrent.map((p) => {
    if (p.count === null || p.count === undefined) return null;
    return invalidDays.has(p.t.slice(0, 10)) ? null : p.count;
  });
  const prevValues =
    data.prevConcurrent && data.prevConcurrent.length
      ? data.concurrent.map((_, i) => data.prevConcurrent?.[i]?.count ?? null)
      : null;

  const validCurCount = curValues.filter((v) => v !== null).length;
  const hasPrevValid = prevValues ? prevValues.some((v) => v !== null) : false;
  if (data.meta?.hasData === false || (validCurCount === 0 && !hasPrevValid)) {
    return emptyChartOption(tokens);
  }

  const labels = data.concurrent.map((p) => (data.concurrentStepMin === 1440 ? p.t.slice(5, 10) : p.t.slice(5, 16).replace('T', ' ')));
  const series: Record<string, unknown>[] = [
    {
      name: '本期',
      type: 'line',
      showSymbol: validCurCount === 1,
      connectNulls: false,
      areaStyle: { opacity: 0.14 },
      data: curValues,
      itemStyle: { color: tokens.primary },
      lineStyle: { width: 2 },
    },
  ];
  if (prevValues && hasPrevValid) {
    series.push({
      name: '上一期',
      type: 'line',
      showSymbol: false,
      connectNulls: false,
      data: prevValues,
      itemStyle: { color: tokens.text3 },
      lineStyle: { type: 'dashed', width: 1.5 },
    });
  }
  return {
    tooltip: {
      trigger: 'axis',
      confine: true,
      formatter: (raw: unknown) => {
        const list = (Array.isArray(raw) ? raw : [raw]) as { seriesName?: string; value?: number | null; axisValue?: string }[];
        const head = `<div style="font-weight:600;margin-bottom:4px">${escapeHtml(list[0]?.axisValue ?? '')}</div>`;
        const lines = list.map((p) => `<div>${escapeHtml(p.seriesName ?? '')}：${p.value === null || p.value === undefined ? '無資料' : `${p.value} 人`}</div>`);
        return head + lines.join('');
      },
    },
    legend: { top: 4, textStyle: { color: tokens.text2 } },
    grid: { top: 36, right: 20, bottom: 28, left: 44 },
    xAxis: { type: 'category', data: labels, axisLabel: { color: tokens.text2 } },
    yAxis: { type: 'value', minInterval: 1, axisLabel: { color: tokens.text2 }, splitLine: { lineStyle: { color: tokens.line } } },
    series,
  };
}

/** G5 星期 × 小時熱力圖(7 × 24,值 = 平均同時在線人數;無資料顯示純文字空狀態不畫棋盤) */
export function buildG5HeatmapOption(data: VpnOverviewData, tokens: ChartThemeTokens): Record<string, unknown> {
  let maxVal = 0;
  let hasSample = false;
  const cells: [number, number, number][] = [];
  for (const h of data.heatmap) {
    if (h.sampleDays <= 0) continue;
    hasSample = true;
    if (h.avgOnline > maxVal) maxVal = h.avgOnline;
    cells.push([h.hour, h.weekday, h.avgOnline]);
  }
  if (data.meta?.hasData === false || !hasSample || maxVal <= 0) {
    return emptyChartOption(tokens);
  }
  // 期間內某星期只有一天時直接標日期;多天是跨日平均,日期改列在提示框
  const dates = datesByWeekday(data.meta?.from, data.meta?.to);
  const yLabels = WEEKDAYS.map((w, i) => (dates[i]!.length === 1 ? `${w} ${dates[i]![0]}` : w));
  const hasDateLabel = dates.some((d) => d.length === 1);
  return {
    tooltip: {
      trigger: 'item',
      confine: true,
      formatter: (raw: unknown) => {
        const v = (raw as { value?: [number, number, number] }).value;
        if (!v) return '';
        const list = dates[v[1]] ?? [];
        const more = list.length > 1 ? `<div>${list.length} 天平均：${list.slice(-4).join('、')}${list.length > 4 ? '（僅列最近 4 天）' : ''}</div>` : '';
        return `<div><strong>${escapeHtml(yLabels[v[1]] ?? '')} ${String(v[0]).padStart(2, '0')}:00</strong></div><div>平均同時在線：${v[2].toFixed(2)} 人</div>${more}`;
      },
    },
    // 不用 splitArea:ECharts 預設的淺灰 / 白交錯底色在深色主題下,未取樣格子會變成刺眼的棋盤格;改用主題色細格線
    grid: { top: 8, right: 14, bottom: 56, left: hasDateLabel ? 82 : 46 },
    xAxis: { type: 'category', data: HOURS, axisLabel: { color: tokens.text2, fontSize: 10, margin: 6 }, splitArea: { show: false }, splitLine: { show: true, lineStyle: { color: tokens.line } } },
    yAxis: { type: 'category', data: yLabels, axisLabel: { color: tokens.text2, fontSize: 10 }, splitArea: { show: false }, splitLine: { show: true, lineStyle: { color: tokens.line } } },
    visualMap: {
      min: 0,
      max: Math.max(1, maxVal),
      calculable: false,
      orient: 'horizontal',
      left: 'center',
      bottom: 2,
      padding: [2, 6],
      itemHeight: 110,
      itemWidth: 10,
      inRange: { color: [tokens.heatLow, tokens.primary, tokens.high] },
      textStyle: { color: tokens.text2, fontSize: 10 },
    },
    series: [
      {
        name: '平均在線人數',
        type: 'heatmap',
        data: cells,
        emphasis: { itemStyle: { shadowBlur: 6, shadowColor: 'rgba(0,0,0,0.25)' } },
      },
    ],
  };
}

/** G6 使用時數 Top 10(水平長條,點擊進該人連線紀錄;僅持有個人權限時顯示) */
export function buildG6TopUsersOption(people: VpnPeopleData, tokens: ChartThemeTokens): Record<string, unknown> {
  const rows = [...people.topUsers].reverse();
  return {
    tooltip: {
      trigger: 'item',
      confine: true,
      formatter: (raw: unknown) => {
        const idx = (raw as { dataIndex?: number }).dataIndex ?? 0;
        const u = rows[idx];
        if (!u) return '';
        return [
          `<div style="font-weight:600">${escapeHtml(u.account)}</div>`,
          `<div>總時數：${u.hours.toFixed(2)} 小時</div>`,
          `<div>連線次數：${u.sessions} 次（平均 ${u.avgDurationMin} 分，不含目前在線）</div>`,
          `<div style="font-size:11px;opacity:0.75;margin-top:2px">點擊查看此人連線紀錄</div>`,
        ].join('');
      },
    },
    grid: { top: 10, right: 36, bottom: 24, left: 104 },
    xAxis: { type: 'value', name: '小時', axisLabel: { color: tokens.text2 }, splitLine: { lineStyle: { color: tokens.line } } },
    yAxis: {
      type: 'category',
      data: rows.map((u) => (u.name ? `${u.account} ${u.name}` : u.account)),
      axisLabel: { color: tokens.text, width: 94, overflow: 'truncate' },
    },
    series: [
      {
        type: 'bar',
        data: rows.map((u) => ({ value: u.hours, account: u.account })),
        itemStyle: { color: tokens.primary, borderRadius: [0, 4, 4, 0] },
      },
    ],
  };
}

/** G8 來源地區(成功登入;非 TW 以警示色標示) */
export function buildG8RegionsOption(data: VpnOverviewData, tokens: ChartThemeTokens): Record<string, unknown> {
  const rows = [...data.regions.slice(0, 12)].reverse();
  return {
    tooltip: {
      trigger: 'item',
      confine: true,
      formatter: (raw: unknown) => {
        const idx = (raw as { dataIndex?: number }).dataIndex ?? 0;
        const r = rows[idx];
        if (!r) return '';
        const warn = r.nonTw ? '<div style="color:#e0901a">非台灣地區登入</div>' : '';
        return `<div style="font-weight:600">${escapeHtml(r.region)}</div><div>成功登入：${r.count.toLocaleString()} 次</div>${warn}`;
      },
    },
    grid: { top: 10, right: 36, bottom: 24, left: 72 },
    xAxis: { type: 'value', axisLabel: { color: tokens.text2 }, splitLine: { lineStyle: { color: tokens.line } } },
    yAxis: { type: 'category', data: rows.map((r) => r.region), axisLabel: { color: tokens.text } },
    series: [
      {
        type: 'bar',
        data: rows.map((r) => ({
          value: r.count,
          itemStyle: { color: r.nonTw ? tokens.high : tokens.primary, borderRadius: [0, 4, 4, 0] },
        })),
      },
    ],
  };
}

/** G9 登入成功 vs 失敗(堆疊柱狀;失敗依 eventId:portal-auth / gateway-auth / 其他分色) */
export function buildG9SuccessFailOption(
  rows: { day: string; success: number | null; portalAuth: number | null; gatewayAuth: number | null; otherFail: number | null }[],
  tokens: ChartThemeTokens,
): Record<string, unknown> {
  const hasAny = rows.some((r) => r.success !== null || r.portalAuth !== null || r.gatewayAuth !== null || r.otherFail !== null);
  if (!rows.length || !hasAny) {
    return emptyChartOption(tokens);
  }
  return {
    tooltip: {
      trigger: 'axis',
      axisPointer: { type: 'shadow' },
      confine: true,
      formatter: (raw: unknown) => {
        const list = (Array.isArray(raw) ? raw : [raw]) as { seriesName?: string; value?: number | null; axisValue?: string }[];
        const head = `<div style="font-weight:600;margin-bottom:4px">${escapeHtml(list[0]?.axisValue ?? '')}</div>`;
        return (
          head +
          list
            .map((p) => `<div>${escapeHtml(p.seriesName ?? '')}：${p.value === null || p.value === undefined ? '無資料' : p.value.toLocaleString()}</div>`)
            .join('')
        );
      },
    },
    legend: {
      top: 2,
      left: 4,
      right: 4,
      type: 'plain',
      itemWidth: 14,
      itemHeight: 10,
      itemGap: 20,
      textStyle: { color: tokens.text2, fontSize: 11, padding: [0, 4, 0, 2] },
    },
    grid: { top: 44, right: 16, bottom: 26, left: 48 },
    xAxis: { type: 'category', data: rows.map((r) => r.day.slice(5)), axisLabel: { color: tokens.text2 } },
    yAxis: { type: 'value', axisLabel: { color: tokens.text2 }, splitLine: { lineStyle: { color: tokens.line } } },
    series: [
      { name: '登入成功', type: 'bar', stack: 'login', data: rows.map((r) => r.success), itemStyle: { color: tokens.primary } },
      { name: '失敗(Portal)', type: 'bar', stack: 'login', data: rows.map((r) => r.portalAuth), itemStyle: { color: tokens.high } },
      { name: '失敗(Gateway)', type: 'bar', stack: 'login', data: rows.map((r) => r.gatewayAuth), itemStyle: { color: tokens.critical } },
      { name: '失敗(其他)', type: 'bar', stack: 'login', data: rows.map((r) => r.otherFail), itemStyle: { color: tokens.medium } },
    ],
  };
}

/** G11 用戶端分布小甜甜圈(OS / GlobalProtect 版本) */
export function buildG11DonutOption(
  title: string,
  items: { name: string; count: number }[],
  tokens: ChartThemeTokens,
): Record<string, unknown> {
  const top = items.slice(0, 6);
  const rest = items.slice(6).reduce((s, x) => s + x.count, 0);
  const data = rest > 0 ? [...top, { name: '其他', count: rest }] : top;
  return {
    tooltip: {
      trigger: 'item',
      confine: true,
      formatter: (raw: unknown) => {
        const p = raw as { name?: string; value?: number; percent?: number };
        return `<div><strong>${escapeHtml(p.name ?? '')}</strong></div><div>${(p.value ?? 0).toLocaleString()} 次（${p.percent ?? 0}%）</div>`;
      },
    },
    legend: { bottom: 0, type: 'scroll', textStyle: { color: tokens.text2, fontSize: 11 } },
    series: [
      {
        name: title,
        type: 'pie',
        radius: ['42%', '68%'],
        center: ['50%', '42%'],
        label: { show: false },
        data: data.map((d) => ({ name: d.name, value: d.count })),
      },
    ],
  };
}

/** 人員時間軸甘特圖(沿用 IR 時間線 ECharts custom series 模式) */
export function buildVpnTimelineOption(params: {
  people: VpnTimelinePerson[];
  from: string;
  to: string;
  tokens: ChartThemeTokens;
}): { option: Record<string, unknown>; rowCount: number } {
  const { people, from, to, tokens } = params;
  const fromMs = Date.parse(`${from}T00:00:00+08:00`);
  const toMs = Date.parse(`${to}T23:59:59+08:00`) + 1000;
  const categories = people.map((p) => `${p.account} (${p.totalHours.toFixed(1)}h)`);

  const reasonColor = (r: VpnEndReason): string => {
    if (r === 'open') return tokens.low;
    if (r === 'relogin') return tokens.high;
    if (r === 'unknown') return tokens.critical;
    if (r === 'expired') return tokens.medium;
    return tokens.primary;
  };

  const bars: {
    value: [number, number, number];
    account: string;
    seg: VpnTimelinePerson['segments'][number];
    color: string;
  }[] = [];

  people.forEach((person, rowIdx) => {
    for (const seg of person.segments) {
      const sMs = Date.parse(seg.startAt);
      const eMs = Date.parse(seg.endAt);
      if (!Number.isFinite(sMs) || !Number.isFinite(eMs)) continue;
      bars.push({
        value: [rowIdx, sMs, Math.max(eMs, sMs + 60_000)],
        account: person.account,
        seg,
        color: reasonColor(seg.endReason),
      });
    }
  });

  const option: Record<string, unknown> = {
    tooltip: {
      trigger: 'item',
      confine: true,
      formatter: (raw: unknown) => {
        const d = (raw as { data?: (typeof bars)[number] }).data;
        if (!d?.seg) return '';
        const s = d.seg;
        const reason = END_REASON_META[s.endReason]?.label ?? s.endReason;
        return [
          `<div style="font-weight:600;margin-bottom:4px">${escapeHtml(d.account)} · ${escapeHtml(s.machine || '未知主機')}</div>`,
          `<div>起迄：${escapeHtml(formatVpnTime(s.startAt))} ~ ${escapeHtml(formatVpnTime(s.endAt))}</div>`,
          `<div>時長：${escapeHtml(s.endReason === 'unknown' ? '不計入統計' : formatVpnDuration(s.durationSec))} · ${escapeHtml(reason)}</div>`,
          `<div>來源：${escapeHtml(s.publicIp || '—')}（${escapeHtml(s.region || '未知')}）</div>`,
        ].join('');
      },
    },
    grid: { top: 32, right: 24, bottom: 48, left: 150, containLabel: false },
    dataZoom: [
      { type: 'inside', xAxisIndex: 0, filterMode: 'none' },
      { type: 'slider', xAxisIndex: 0, height: 18, bottom: 8, filterMode: 'none' },
    ],
    xAxis: {
      type: 'time',
      min: fromMs,
      max: toMs,
      position: 'top',
      axisLabel: { color: tokens.text2 },
      splitLine: { show: true, lineStyle: { color: tokens.line } },
    },
    yAxis: {
      type: 'category',
      data: categories,
      inverse: true,
      axisLine: { show: false },
      axisTick: { show: false },
      axisLabel: { width: 138, overflow: 'truncate', color: tokens.text, fontSize: 12 },
      splitLine: { show: true, lineStyle: { color: tokens.line, type: 'dashed' } },
    },
    series: [
      {
        name: '在線時段',
        type: 'custom',
        clip: true,
        renderItem: (
          paramsArg: { dataIndex: number },
          api: {
            value: (idx: number) => number;
            coord: (val: [number, number]) => [number, number];
            size: (val: [number, number]) => [number, number];
          },
        ) => {
          const rowIdx = api.value(0);
          const start = api.coord([api.value(1), rowIdx]);
          const end = api.coord([api.value(2), rowIdx]);
          const barH = Math.max(10, Math.min(20, api.size([0, 1])[1] * 0.56));
          const datum = bars[paramsArg.dataIndex];
          return {
            type: 'rect',
            shape: {
              x: start[0],
              y: start[1] - barH / 2,
              width: Math.max(4, end[0] - start[0]),
              height: barH,
              r: 3,
            },
            style: {
              fill: datum?.color ?? tokens.primary,
              opacity: datum?.seg.endReason === 'unknown' ? 0.55 : 0.9,
            },
          };
        },
        data: bars,
      },
    ],
  };

  return { option, rowCount: people.length };
}
