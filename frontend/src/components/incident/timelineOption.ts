/**
 * 事件時間線(甘特圖)與日曆 ECharts option 純函式組裝器(IR-3;docs/INCIDENT-REPORT-PLAN.md §3.9)。
 * 不直接 import echarts.ts(維持 GEChart 動態載入);所有 tooltip 字串皆經 escapeHtml 跳脫。
 */
import {
  CATEGORY_LABELS,
  ENTRY_TYPE_META,
  formatTaipeiTime,
  SEVERITY_META,
  SOURCE_LABELS,
  STATUS_META,
  type CalendarDay,
  type IncidentSeverity,
  type TimelineGroupBy,
  type TimelineItem,
} from '@/api/incident';

export interface ChartThemeTokens {
  critical: string;
  high: string;
  medium: string;
  low: string;
  primary: string;
  text: string;
  text2: string;
  text3: string;
  line: string;
  surface: string;
  heatLow: string;
  heatHigh: string;
}

export function escapeHtml(s: unknown): string {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export type TimelineRow =
  | { kind: 'group'; key: string; label: string }
  | { kind: 'item'; key: string; label: string; item: TimelineItem };

function primaryGroupOf(item: TimelineItem, groupBy: TimelineGroupBy): { key: string; label: string } {
  if (groupBy === 'category') {
    return { key: item.category, label: CATEGORY_LABELS[item.category] ?? item.category };
  }
  if (!item.sources.length) return { key: 'manual', label: '手動建單' };
  const primary = item.sources[0]!;
  return { key: primary, label: SOURCE_LABELS[primary] ?? primary.toUpperCase() };
}

/** 依來源或類別分組,回傳由上到下的顯示列(供 Y 軸 inverse: true 使用) */
export function buildTimelineRows(items: TimelineItem[], groupBy: TimelineGroupBy): TimelineRow[] {
  const buckets = new Map<string, { label: string; items: TimelineItem[] }>();
  for (const item of items) {
    const g = primaryGroupOf(item, groupBy);
    let b = buckets.get(g.key);
    if (!b) {
      b = { label: g.label, items: [] };
      buckets.set(g.key, b);
    }
    b.items.push(item);
  }
  const rows: TimelineRow[] = [];
  for (const [key, group] of buckets.entries()) {
    rows.push({ kind: 'group', key: `grp:${key}`, label: `── ${group.label} (${group.items.length})` });
    for (const item of group.items) {
      const shortTitle = item.title.length > 22 ? `${item.title.slice(0, 22)}…` : item.title;
      rows.push({ kind: 'item', key: item.id, label: `${item.id} ${shortTitle}`, item });
    }
  }
  return rows;
}

function severityColor(sev: IncidentSeverity, tokens: ChartThemeTokens): string {
  return tokens[sev] ?? tokens.medium;
}

/** 從時間線 / 報告 R7 甘特圖的 @pick 事件抽出事件單編號(B11,與 IncidentTimelineView 共用) */
export function pickTimelineIncidentId(p: { data?: unknown } | null | undefined): string | null {
  const data = p?.data as { incidentId?: unknown } | undefined;
  return typeof data?.incidentId === 'string' && data.incidentId.trim() ? data.incidentId.trim() : null;
}

/** 組裝甘特圖(ECharts custom + scatter + markLine) option */
export function buildTimelineOption(params: {
  items: TimelineItem[];
  groupBy: TimelineGroupBy;
  fromMs: number;
  toMs: number;
  nowMs: number;
  tokens: ChartThemeTokens;
  /** 是否允許點擊開啟事件單詳情(預設 true;無事件頁權限時設 false,不顯示點擊提示) */
  clickable?: boolean;
}): { option: Record<string, unknown>; rowCount: number } {
  const { items, groupBy, fromMs, toMs, nowMs, tokens, clickable = true } = params;
  const rows = buildTimelineRows(items, groupBy);
  const categories = rows.map((r) => r.label);

  // custom series 資料:[rowIndex, occurredStartMs, openedMs, endMs, isUnresolved(0|1)]
  const barData: {
    value: [number, number, number, number, number];
    incidentId: string;
    item: TimelineItem;
    color: string;
  }[] = [];

  // 處理紀錄點(scatter):滑過顯示時間、人、類型、前 50 字
  const entryPoints: {
    value: [number, number];
    incidentId: string;
    entry: TimelineItem['entries'][number];
    color: string;
  }[] = [];

  rows.forEach((row, idx) => {
    if (row.kind !== 'item') return;
    const it = row.item;
    const openedMs = Date.parse(it.openedAt);
    if (!Number.isFinite(openedMs)) return;
    const occurredMs = it.occurredFrom && Number.isFinite(Date.parse(it.occurredFrom)) ? Math.min(Date.parse(it.occurredFrom), openedMs) : openedMs;
    const isUnresolved = it.resolvedAt === null;
    const rawEndMs = isUnresolved ? Math.max(openedMs, nowMs) : Date.parse(it.resolvedAt!);
    const endMs = Number.isFinite(rawEndMs) ? Math.max(openedMs, rawEndMs) : openedMs;
    const color = severityColor(it.severity, tokens);

    barData.push({
      value: [idx, occurredMs, openedMs, endMs, isUnresolved ? 1 : 0],
      incidentId: it.id,
      item: it,
      color,
    });

    for (const en of it.entries) {
      const atMs = Date.parse(en.at);
      if (!Number.isFinite(atMs)) continue;
      entryPoints.push({
        value: [atMs, idx],
        incidentId: it.id,
        entry: en,
        color,
      });
    }
  });

  const showTodayLine = nowMs >= fromMs && nowMs <= toMs;

  const option: Record<string, unknown> = {
    tooltip: {
      trigger: 'item',
      confine: true,
      formatter: (raw: unknown) => {
        const p = raw as { seriesName?: string; data?: Record<string, unknown> };
        if (p.seriesName === '處理紀錄' && p.data?.entry) {
          const en = p.data.entry as TimelineItem['entries'][number];
          const typeLabel = ENTRY_TYPE_META[en.type]?.label ?? en.type;
          return [
            `<div style="font-weight:600;margin-bottom:4px">${escapeHtml(p.data.incidentId)} · ${escapeHtml(typeLabel)}</div>`,
            `<div>時間：${escapeHtml(formatTaipeiTime(en.at))}</div>`,
            `<div>人員：${escapeHtml(`${en.by.emp} ${en.by.name}`.trim())}</div>`,
            en.textPreview ? `<div style="margin-top:4px;max-width:280px;white-space:normal">${escapeHtml(en.textPreview)}</div>` : '',
          ].join('');
        }
        if (p.data?.item) {
          const it = p.data.item as TimelineItem;
          const sev = SEVERITY_META[it.severity]?.label ?? it.severity;
          const st = STATUS_META[it.status]?.label ?? it.status;
          const srcs = it.sources.length ? it.sources.map((s) => SOURCE_LABELS[s] ?? s.toUpperCase()).join('、') : '手動';
          return [
            `<div style="font-weight:600;margin-bottom:4px">${escapeHtml(it.id)} ${escapeHtml(it.title)}</div>`,
            `<div>嚴重度：${escapeHtml(sev)} · 狀態：${escapeHtml(st)} · 來源：${escapeHtml(srcs)}</div>`,
            it.occurredFrom ? `<div>事件發生：${escapeHtml(formatTaipeiTime(it.occurredFrom))}</div>` : '',
            `<div>建單時間：${escapeHtml(formatTaipeiTime(it.openedAt))}</div>`,
            `<div>${it.resolvedAt ? `結案時間：${escapeHtml(formatTaipeiTime(it.resolvedAt))}` : '尚未結案(延伸至今天)'}</div>`,
            clickable ? `<div style="margin-top:4px;opacity:0.75;font-size:11px">點擊開啟事件單詳情</div>` : '',
          ].join('');
        }
        return '';
      },
    },
    grid: { top: 28, right: 28, bottom: 52, left: 220, containLabel: false },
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
      axisLabel: {
        width: 205,
        overflow: 'truncate',
        color: tokens.text,
        fontSize: 12,
      },
      splitLine: { show: true, lineStyle: { color: tokens.line, type: 'dashed' } },
    },
    series: [
      {
        name: '事件期間',
        type: 'custom',
        clip: true,
        renderItem: (
          _params: unknown,
          api: {
            value: (idx: number) => number;
            coord: (val: [number, number]) => [number, number];
            size: (val: [number, number]) => [number, number];
          },
        ) => {
          const rowIdx = api.value(0);
          const occurredMs = api.value(1);
          const openedMs = api.value(2);
          const endMs = api.value(3);
          const isUnresolved = api.value(4) === 1;
          const datum = barData.find((d) => d.value[0] === rowIdx);
          const color = datum?.color ?? tokens.primary;

          const startOcc = api.coord([occurredMs, rowIdx]);
          const startOpen = api.coord([openedMs, rowIdx]);
          const endPt = api.coord([endMs, rowIdx]);
          const barHeight = Math.max(10, Math.min(18, api.size([0, 1])[1] * 0.52));
          const yTop = startOpen[1] - barHeight / 2;

          const children: Record<string, unknown>[] = [];

          // 1. 發生到發現(occurredFrom → openedAt):半透明淺色條
          if (startOpen[0] - startOcc[0] > 1) {
            children.push({
              type: 'rect',
              shape: {
                x: startOcc[0],
                y: yTop,
                width: Math.max(2, startOpen[0] - startOcc[0]),
                height: barHeight,
                r: [3, 0, 0, 3],
              },
              style: { fill: color, opacity: 0.28 },
            });
          }

          // 2. 處理中(openedAt → resolvedAt / 今天):嚴重度主色;未結案附斜線紋樣與 ▶ 箭頭
          const mainW = Math.max(4, endPt[0] - startOpen[0]);
          children.push({
            type: 'rect',
            shape: {
              x: startOpen[0],
              y: yTop,
              width: mainW,
              height: barHeight,
              r: startOpen[0] - startOcc[0] > 1 ? [0, 3, 3, 0] : 3,
            },
            style: {
              fill: color,
              opacity: isUnresolved ? 0.78 : 0.92,
              stroke: isUnresolved ? color : 'none',
              lineWidth: isUnresolved ? 1.2 : 0,
              lineDash: isUnresolved ? [4, 2] : undefined,
            },
          });

          // 未結案條上畫斜線紋樣(SVG 穩定相容) + 右端 ▶ 箭頭
          if (isUnresolved) {
            const step = 8;
            for (let sx = startOpen[0] + 4; sx < startOpen[0] + mainW - 4; sx += step) {
              children.push({
                type: 'line',
                silent: true,
                shape: { x1: sx, y1: yTop + barHeight, x2: Math.min(startOpen[0] + mainW, sx + 5), y2: yTop },
                style: { stroke: '#ffffff', opacity: 0.35, lineWidth: 1 },
              });
            }
            const ax = startOpen[0] + mainW;
            children.push({
              type: 'polygon',
              silent: true,
              shape: {
                points: [
                  [ax, yTop - 1],
                  [ax + 6, yTop + barHeight / 2],
                  [ax, yTop + barHeight + 1],
                ],
              },
              style: { fill: color },
            });
          } else {
            // 已結案:右端垂直收尾線 ▌
            const ex = startOpen[0] + mainW;
            children.push({
              type: 'rect',
              silent: true,
              shape: { x: ex - 2, y: yTop - 2, width: 3, height: barHeight + 4, r: 1 },
              style: { fill: color },
            });
          }

          return { type: 'group', children };
        },
        data: barData,
        markLine: showTodayLine
          ? {
              silent: true,
              symbol: ['none', 'none'],
              lineStyle: { color: tokens.critical, type: 'dashed', width: 1.5 },
              label: { formatter: '今天', color: tokens.critical, fontSize: 11, fontWeight: 600 },
              data: [{ xAxis: nowMs }],
            }
          : undefined,
      },
      {
        name: '處理紀錄',
        type: 'scatter',
        symbolSize: 8,
        z: 5,
        itemStyle: {
          color: tokens.surface,
          borderColor: tokens.text,
          borderWidth: 2,
        },
        data: entryPoints,
      },
    ],
  };

  return { option, rowCount: rows.length };
}

/** 月曆每格高度(px);寬度由 calendar 依容器寬度自動計算 */
const CALENDAR_CELL_HEIGHT = 78;
/** 月曆上方星期列與下方留白(px) */
const CALENDAR_TOP = 32;
const CALENDAR_BOTTOM = 8;

/** 某月(YYYY-MM)以週一為一週開頭時橫跨幾週(4–6;含上月 / 下月補位的第一週與最後一週) */
export function calendarWeekCount(month: string): number {
  const [y, m] = month.split('-').map(Number);
  if (!y || !m) return 6;
  const first = new Date(Date.UTC(y, m - 1, 1));
  const daysInMonth = new Date(Date.UTC(y, m, 0)).getUTCDate();
  const offset = (first.getUTCDay() + 6) % 7; // 週一 = 0
  return Math.ceil((offset + daysInMonth) / 7);
}

/** 月曆圖表需要的高度(px):依週數計算,第一週與最後一週都不被切掉(B7) */
export function calendarChartHeight(month: string): number {
  return CALENDAR_TOP + calendarWeekCount(month) * CALENDAR_CELL_HEIGHT + CALENDAR_BOTTOM;
}

/** 組裝月曆(ECharts calendar 座標 + heatmap 底色 + custom 格內文字) option */
export function buildCalendarOption(params: {
  month: string;
  days: CalendarDay[];
  tokens: ChartThemeTokens;
}): Record<string, unknown> {
  const { month, days, tokens } = params;
  const dayMap = new Map<string, CalendarDay>();
  for (const d of days) dayMap.set(d.day, d);

  // 有每日統計資料的日子才放進 heatmap 決定底色深淺;threatCount === null 不上色(§3.9)
  const threatData: [string, number][] = [];
  let maxThreat = 0;
  for (const d of days) {
    if (d.threatCount !== null) {
      threatData.push([d.day, d.threatCount]);
      if (d.threatCount > maxThreat) maxThreat = d.threatCount;
    }
  }

  const cellData = days.map((d) => ({
    value: [d.day, d.threatCount ?? -1],
    day: d.day,
    meta: d,
  }));

  return {
    tooltip: {
      trigger: 'item',
      confine: true,
      formatter: (raw: unknown) => {
        const p = raw as { data?: { day?: string; meta?: CalendarDay } | [string, number] };
        const dayKey = Array.isArray(p.data) ? p.data[0] : p.data?.day;
        const info = dayKey ? dayMap.get(dayKey) : undefined;
        if (!info) return '';
        const sevLabel = info.maxSeverity ? (SEVERITY_META[info.maxSeverity]?.label ?? info.maxSeverity) : '無';
        const threatLabel = info.threatCount === null ? '無資料' : info.threatCount.toLocaleString();
        return [
          `<div style="font-weight:600;margin-bottom:4px">${escapeHtml(info.day)}</div>`,
          `<div>事件單：新增 ${info.opened} / 結案 ${info.resolved}（處理中 ${info.active}）</div>`,
          `<div>最高嚴重度：${escapeHtml(sevLabel)}</div>`,
          `<div>PA 威脅量：${escapeHtml(threatLabel)}</div>`,
          `<div style="margin-top:4px;opacity:0.75;font-size:11px">點擊查看當天事件單清單</div>`,
        ].join('');
      },
    },
    visualMap:
      threatData.length > 0
        ? {
            show: false,
            seriesIndex: 0,
            min: 0,
            max: Math.max(1, maxThreat),
            inRange: {
              color: [tokens.heatLow, tokens.heatHigh],
            },
          }
        : undefined,
    // B7:一般月曆版面——星期一~日在上方一排(orient vertical + dayLabel position start),每週一列
    calendar: {
      top: CALENDAR_TOP,
      left: 8,
      right: 8,
      bottom: CALENDAR_BOTTOM,
      range: month,
      orient: 'vertical',
      cellSize: ['auto', CALENDAR_CELL_HEIGHT],
      splitLine: { show: true, lineStyle: { color: tokens.line, width: 1 } },
      itemStyle: { color: 'transparent', borderColor: tokens.line, borderWidth: 1 },
      yearLabel: { show: false },
      monthLabel: { show: false },
      dayLabel: {
        firstDay: 1,
        nameMap: ['日', '一', '二', '三', '四', '五', '六'],
        position: 'start',
        color: tokens.text2,
        fontSize: 12,
        margin: 8,
      },
    },
    series: [
      {
        name: 'PA 威脅量',
        type: 'heatmap',
        coordinateSystem: 'calendar',
        data: threatData,
      },
      {
        name: '每日事件',
        type: 'custom',
        coordinateSystem: 'calendar',
        z: 5,
        renderItem: (
          paramsArg: {
            dataIndex: number;
            coordSys?: { cellWidth?: number; cellHeight?: number };
          },
          // calendar 座標系的 custom series 只提供 api.coord / api.layout,沒有 api.size;
          // 格子寬高要從 params.coordSys(cellWidth / cellHeight)取(B1)
          api: { coord: (val: [string]) => [number, number] },
        ) => {
          const item = cellData[paramsArg.dataIndex];
          if (!item) return null;
          const info = item.meta;
          const center = api.coord([info.day]);
          if (!center || !Number.isFinite(center[0]) || !Number.isFinite(center[1])) return null;
          const cellW = paramsArg.coordSys?.cellWidth;
          const cellH = paramsArg.coordSys?.cellHeight;
          const w = Math.max(40, Number.isFinite(cellW) ? (cellW as number) : 0);
          const h = Math.max(48, Number.isFinite(cellH) ? (cellH as number) : CALENDAR_CELL_HEIGHT);
          const left = center[0] - w / 2;
          const top = center[1] - h / 2;
          const dayNum = String(Number(info.day.slice(8, 10)));

          const children: Record<string, unknown>[] = [
            // 透明命中矩形確保整格可點擊
            {
              type: 'rect',
              shape: { x: left, y: top, width: w, height: h },
              style: { fill: 'rgba(0,0,0,0)' },
            },
            // 左上日期數字
            {
              type: 'text',
              silent: true,
              style: {
                text: dayNum,
                x: left + 8,
                y: top + 14,
                fill: tokens.text,
                fontSize: 12,
                fontWeight: 600,
              },
            },
          ];

          // 右上最高嚴重度色點
          if (info.maxSeverity) {
            children.push({
              type: 'circle',
              silent: true,
              shape: { cx: left + w - 12, cy: top + 14, r: 5 },
              style: { fill: severityColor(info.maxSeverity, tokens) },
            });
          }

          // 中段:新增 N / 結案 M
          if (info.opened > 0 || info.resolved > 0 || info.active > 0) {
            children.push({
              type: 'text',
              silent: true,
              style: {
                text: `新增 ${info.opened} / 結案 ${info.resolved}`,
                x: left + 8,
                y: top + Math.round(h * 0.52),
                fill: tokens.text,
                fontSize: 11,
              },
            });
          }

          // 底部:PA 威脅量(null 顯示「無資料」,絕不當成 0)
          children.push({
            type: 'text',
            silent: true,
            style: {
              text: info.threatCount === null ? '無資料' : `威脅 ${info.threatCount.toLocaleString()}`,
              x: left + 8,
              y: top + h - 12,
              fill: info.threatCount === null ? tokens.text3 : tokens.text2,
              fontSize: 10,
            },
          });

          return { type: 'group', children };
        },
        data: cellData,
      },
    ],
  };
}
