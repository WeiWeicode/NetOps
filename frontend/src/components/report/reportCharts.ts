/**
 * 管理報告 R2–R7 ECharts option 純函式組裝器(RP-3;docs/INCIDENT-REPORT-PLAN.md §4.3、§4.8)。
 * 不直接 import echarts.ts(維持 GEChart 動態載入);所有 tooltip 字串皆經 escapeHtml 跳脫。
 */
import { CATEGORY_LABELS, type IncidentCategory } from '@/api/incident';
import type { ReportContent } from '@/api/report';
import { escapeHtml, type ChartThemeTokens } from '@/components/incident/timelineOption';

/** R2:威脅趨勢(本期 vs 上一期雙折線;季報週粒度與年報月粒度強制顯示全部標籤) */
export function buildR2TrendOption(content: ReportContent, tokens: ChartThemeTokens): Record<string, unknown> {
  const isWeek = content.r2Trend.granularity === 'week';
  const isMonth = content.r2Trend.granularity === 'month';
  return {
    tooltip: { trigger: 'axis' },
    legend: { top: 4, data: ['本期', '上一期'] },
    grid: { top: 36, right: 16, bottom: isWeek ? 38 : 28, left: 48 },
    xAxis: {
      type: 'category',
      data: content.r2Trend.labels,
      ...(isWeek ? { axisLabel: { interval: 0, fontSize: 11, rotate: 30 } } : isMonth ? { axisLabel: { interval: 0, fontSize: 11 } } : {}),
    },
    yAxis: { type: 'value' },
    series: [
      { name: '本期', type: 'line', smooth: true, connectNulls: false, data: content.r2Trend.current, itemStyle: { color: tokens.primary }, lineStyle: { width: 2.5 } },
      { name: '上一期', type: 'line', smooth: true, connectNulls: false, data: content.r2Trend.previous, itemStyle: { color: tokens.text3 }, lineStyle: { type: 'dashed', width: 1.5 } },
    ],
  };
}

/** R3:威脅嚴重度(本期 vs 上一期堆疊柱狀) */
export function buildR3SeverityOption(content: ReportContent, tokens: ChartThemeTokens): Record<string, unknown> {
  const cur = content.r3Severity.current;
  const prev = content.r3Severity.previous;
  return {
    tooltip: { trigger: 'axis', axisPointer: { type: 'shadow' } },
    legend: { top: 4 },
    grid: { top: 36, right: 16, bottom: 28, left: 48 },
    xAxis: { type: 'category', data: ['上一期', '本期'] },
    yAxis: { type: 'value' },
    series: [
      { name: '嚴重', type: 'bar', stack: 'sev', itemStyle: { color: tokens.critical }, data: [prev?.critical ?? 0, cur?.critical ?? 0] },
      { name: '高', type: 'bar', stack: 'sev', itemStyle: { color: tokens.high }, data: [prev?.high ?? 0, cur?.high ?? 0] },
      { name: '中', type: 'bar', stack: 'sev', itemStyle: { color: tokens.medium }, data: [prev?.medium ?? 0, cur?.medium ?? 0] },
      { name: '低', type: 'bar', stack: 'sev', itemStyle: { color: tokens.low }, data: [prev?.low ?? 0, cur?.low ?? 0] },
    ],
  };
}

/** R4:Top 5 威脅水平長條(新出現標「[新]」) */
export function buildR4TopThreatsOption(content: ReportContent, tokens: ChartThemeTokens): Record<string, unknown> {
  const rows = [...content.r4TopThreats].reverse();
  return {
    tooltip: {
      trigger: 'item',
      formatter: (raw: unknown) => {
        const p = raw as { dataIndex?: number };
        const r = rows[p.dataIndex ?? 0];
        if (!r) return '';
        const delta = r.isNew ? '（本期新出現）' : r.deltaPct !== null ? `（較前期 ${r.deltaPct >= 0 ? '+' : ''}${r.deltaPct}%）` : '';
        return `${escapeHtml(r.name)}<br/>次數：${r.count.toLocaleString()} ${escapeHtml(delta)}`;
      },
    },
    grid: { top: 12, right: 40, bottom: 24, left: 160 },
    xAxis: { type: 'value' },
    yAxis: {
      type: 'category',
      data: rows.map((r) => `${r.isNew ? '[新] ' : ''}${r.name}`),
      axisLabel: { width: 148, overflow: 'truncate' },
    },
    series: [{ type: 'bar', data: rows.map((r) => r.count), itemStyle: { color: tokens.high, borderRadius: [0, 4, 4, 0] } }],
  };
}

/** R5:外部來源 Top 5 國家水平長條 */
export function buildR5CountriesOption(content: ReportContent, tokens: ChartThemeTokens): Record<string, unknown> {
  const rows = [...content.r5TopCountries].reverse();
  return {
    tooltip: {
      trigger: 'item',
      formatter: (raw: unknown) => {
        const p = raw as { dataIndex?: number };
        const r = rows[p.dataIndex ?? 0];
        if (!r) return '';
        const delta = r.deltaPct !== null ? `（較前期 ${r.deltaPct >= 0 ? '+' : ''}${r.deltaPct}%）` : '';
        return `${escapeHtml(r.country)}<br/>次數：${r.count.toLocaleString()} ${escapeHtml(delta)}`;
      },
    },
    grid: { top: 12, right: 32, bottom: 24, left: 120 },
    xAxis: { type: 'value' },
    yAxis: { type: 'category', data: rows.map((r) => r.country), axisLabel: { width: 108, overflow: 'truncate' } },
    series: [{ type: 'bar', data: rows.map((r) => r.count), itemStyle: { color: tokens.primary, borderRadius: [0, 4, 4, 0] } }],
  };
}

/** R6:AD 帳號安全小型組合圖(登入失敗柱狀 + 鎖定折線;V5-L3 年報標籤用「N月」與 R2/R9 一致) */
export function buildR6AdOption(content: ReportContent, tokens: ChartThemeTokens): Record<string, unknown> {
  const isYearly = content.meta.type === 'yearly';
  const labels = content.r6AdSecurity.trend.map((t) => {
    if (/^\d+月$/.test(t.day)) return t.day;
    if (isYearly && /^\d{4}-\d{2}$/.test(t.day)) return `${Number(t.day.slice(5))}月`;
    return t.day.slice(5);
  });
  return {
    tooltip: { trigger: 'axis' },
    legend: { top: 4, data: ['登入失敗', '帳號鎖定'] },
    grid: { top: 36, right: 40, bottom: 28, left: 48 },
    xAxis: { type: 'category', data: labels },
    yAxis: [
      { type: 'value', name: '失敗' },
      { type: 'value', name: '鎖定', splitLine: { show: false } },
    ],
    series: [
      { name: '登入失敗', type: 'bar', data: content.r6AdSecurity.trend.map((t) => t.authFail), itemStyle: { color: tokens.medium } },
      { name: '帳號鎖定', type: 'line', yAxisIndex: 1, smooth: true, data: content.r6AdSecurity.trend.map((t) => t.lockout), itemStyle: { color: tokens.critical } },
    ],
  };
}

/** R7:事件類別甜甜圈 */
export function buildR7CategoryDonutOption(content: ReportContent): Record<string, unknown> {
  const entries = Object.entries(content.r7Incidents.byCategory);
  return {
    tooltip: { trigger: 'item' },
    legend: { bottom: 0, type: 'scroll' },
    series: [
      {
        name: '事件類別',
        type: 'pie',
        radius: ['42%', '68%'],
        center: ['50%', '44%'],
        label: { show: false },
        data: entries.map(([k, v]) => ({
          name: CATEGORY_LABELS[k as IncidentCategory] ?? k,
          value: v,
        })),
      },
    ],
  };
}

/** R9:VPN 每日(或週/月)使用人數趨勢(本期 vs 上一期) */
export function buildR9VpnTrendOption(content: ReportContent, tokens: ChartThemeTokens): Record<string, unknown> {
  const t = content.r9VpnUsage?.trend;
  if (!t) return {};
  const isWeek = t.granularity === 'week';
  const isMonth = t.granularity === 'month';
  return {
    tooltip: { trigger: 'axis' },
    legend: { top: 4, data: ['本期', '上一期'] },
    grid: { top: 34, right: 16, bottom: isWeek ? 36 : 26, left: 42 },
    xAxis: {
      type: 'category',
      data: t.labels,
      ...(isWeek ? { axisLabel: { interval: 0, fontSize: 11, rotate: 30 } } : isMonth ? { axisLabel: { interval: 0, fontSize: 11 } } : {}),
    },
    yAxis: { type: 'value', minInterval: 1 },
    series: [
      { name: '本期', type: 'line', smooth: true, connectNulls: false, data: t.current, itemStyle: { color: tokens.primary }, lineStyle: { width: 2.5 } },
      { name: '上一期', type: 'line', smooth: true, connectNulls: false, data: t.previous, itemStyle: { color: tokens.text3 }, lineStyle: { type: 'dashed', width: 1.5 } },
    ],
  };
}

/** R10:VPN 登入失敗來源國家 Top 5 水平長條(不含 IP 明細) */
export function buildR10VpnCountriesOption(content: ReportContent, tokens: ChartThemeTokens): Record<string, unknown> {
  const rows = [...(content.r10VpnSecurity?.topFailCountries ?? [])].reverse();
  return {
    tooltip: {
      trigger: 'item',
      formatter: (raw: unknown) => {
        const p = raw as { dataIndex?: number };
        const r = rows[p.dataIndex ?? 0];
        if (!r) return '';
        const delta = r.deltaPct !== null ? `（較前期 ${r.deltaPct >= 0 ? '+' : ''}${r.deltaPct}%）` : '';
        return `${escapeHtml(r.country)}<br/>失敗次數：${r.count.toLocaleString()} ${escapeHtml(delta)}`;
      },
    },
    grid: { top: 10, right: 32, bottom: 24, left: 96 },
    xAxis: { type: 'value' },
    yAxis: { type: 'category', data: rows.map((r) => r.country), axisLabel: { width: 84, overflow: 'truncate' } },
    series: [{ type: 'bar', data: rows.map((r) => r.count), itemStyle: { color: tokens.high, borderRadius: [0, 4, 4, 0] } }],
  };
}
