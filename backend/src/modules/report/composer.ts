/**
 * 管理報告 R1–R7 組合器與 R8 AI 擬稿純統計提示詞(RP-2;docs/INCIDENT-REPORT-PLAN.md §4.3)。
 * 原則:
 *   - 資料缺漏標示 insufficient: true / null,絕不顯示 0(AGENT §5)
 *   - 缺漏依來源判定(B6):PA 任一天沒有每日統計 → PA 類(R1 PA 項、R2–R5)資料不足;
 *     AD 任一天沒有 → AD 類(R1 AD 項、R6)資料不足;週、月、季報規則相同
 *   - 不放 IP 明細、log 明細、帳號 / 姓名;Top N 最多 5 項並標記近似值
 *   - R7 精簡甘特圖只列 critical / high 與未結案事件單,最多 10 筆
 */
import type { DailyMetricRow, DailyTopRow } from '../../infra/db/daily-metrics.js';
import type { IncidentStatsResult, TimelineItem } from '../../infra/db/incidents.js';
import type { PeriodBounds } from './period.js';
import { enumerateDays } from './rollup.js';
import { AD_METRICS, PA_METRICS, TOP_DIMENSIONS } from './sources.js';

export interface ReportKpiItem {
  key: string;
  label: string;
  value: number | null;
  prev: number | null;
  deltaPct: number | null;
  yoy?: number | null;
  unit: string;
  /** true = 上升為警示色(威脅、失敗、未結);false = 上升為正向色(阻擋率、結案率) */
  higherIsWorse: boolean;
  insufficient: boolean;
}

export interface ReportContent {
  meta: {
    type: PeriodBounds['type'];
    periodKey: string;
    fromDay: string;
    toDay: string;
    prevPeriodKey: string;
    prevFromDay: string;
    prevToDay: string;
    yoyPeriodKey?: string;
    /** 任一來源缺每日統計的日子(B6:PA 或 AD 缺都算) */
    missingDays: string[];
    prevMissingDays: string[];
    /** 各來源缺漏的日子(B6;舊版已發布報告沒有此欄位) */
    missingBySource?: { pa: string[]; ad: string[] };
    prevMissingBySource?: { pa: string[]; ad: string[] };
    topApproximate: boolean;
  };
  r1Kpis: ReportKpiItem[];
  r2Trend: {
    granularity: 'day' | 'week';
    labels: string[];
    current: (number | null)[];
    previous: (number | null)[];
  };
  r3Severity: {
    current: { critical: number; high: number; medium: number; low: number } | null;
    previous: { critical: number; high: number; medium: number; low: number } | null;
  };
  /** R4 / R5 是否因 PA 缺資料而不足(B6;舊版報告沒有此欄位) */
  r45Insufficient?: boolean;
  r4TopThreats: { name: string; count: number; prevCount: number | null; deltaPct: number | null; isNew: boolean; severity: string | null }[];
  r5TopCountries: { country: string; count: number; prevCount: number | null; deltaPct: number | null }[];
  r6AdSecurity: {
    trend: { day: string; authFail: number | null; lockout: number | null }[];
    repeatLockoutAccounts: number | null;
    prevRepeatLockoutAccounts: number | null;
    insufficient: boolean;
  };
  r7Incidents: {
    opened: number;
    resolved: number;
    unresolved: number;
    avgResolveMinutes: number | null;
    resolveRatePct: number | null;
    byCategory: Record<string, number>;
    gantt: Pick<TimelineItem, 'id' | 'title' | 'severity' | 'category' | 'status' | 'sources' | 'occurredFrom' | 'openedAt' | 'resolvedAt'>[];
  };
}

function pctDelta(cur: number | null, prev: number | null): number | null {
  if (cur === null || prev === null || prev === 0) return null;
  return Math.round(((cur - prev) / prev) * 1000) / 10;
}

function indexByDayMetric(rows: DailyMetricRow[], source: string): Map<string, Map<string, number>> {
  const map = new Map<string, Map<string, number>>();
  for (const r of rows) {
    if (r.source !== source) continue;
    let dayMap = map.get(r.day);
    if (!dayMap) {
      dayMap = new Map();
      map.set(r.day, dayMap);
    }
    dayMap.set(r.metric, r.value);
  }
  return map;
}

function sumMetric(dayMap: Map<string, Map<string, number>>, days: string[], metric: string): number | null {
  let hasAny = false;
  let total = 0;
  for (const d of days) {
    const v = dayMap.get(d)?.get(metric);
    if (v !== undefined) {
      hasAny = true;
      total += v;
    }
  }
  return hasAny ? total : null;
}

/** 每一天都有該來源的每日統計才加總;任一天缺 → null(資料不足,不把部分天數當成完整,B6) */
function sumComplete(dayMap: Map<string, Map<string, number>>, days: string[], metric: string): number | null {
  if (!days.length || days.some((d) => !dayMap.has(d))) return null;
  return sumMetric(dayMap, days, metric);
}

const IPV4_RANGE_OR_CIDR_RE = /^\d{1,3}(?:\.\d{1,3}){1,3}(?:\s*-\s*\d{1,3}(?:\.\d{1,3}){0,3}|\/\d{1,2})?$/;
const IPV6_RANGE_OR_CIDR_RE = /^[0-9a-f:]+(?:\s*-\s*[0-9a-f:]+|\/\d{1,3})?$/i;

/** P4:排除 PA srcloc 對私有/保留位址填入的 IP 範圍(RFC1918、loopback、link-local、CGNAT、CIDR、IPv6) */
export function isIpRangeCountry(label: string): boolean {
  const s = label.trim();
  if (!s) return true;
  if (IPV4_RANGE_OR_CIDR_RE.test(s)) return true;
  if (s.includes(':') && IPV6_RANGE_OR_CIDR_RE.test(s)) return true;
  return false;
}

function aggregateTop(rows: DailyTopRow[], dimension: string): Map<string, { value: number; extra: string | null }> {
  const map = new Map<string, { value: number; extra: string | null }>();
  for (const r of rows) {
    if (r.dimension !== dimension) continue;
    const cur = map.get(r.name);
    if (cur) cur.value += r.value;
    else map.set(r.name, { value: r.value, extra: r.extra });
  }
  return map;
}

function buildTrend(
  type: PeriodBounds['type'],
  curDays: string[],
  prevDays: string[],
  curPa: Map<string, Map<string, number>>,
  prevPa: Map<string, Map<string, number>>,
): ReportContent['r2Trend'] {
  if (type === 'quarterly') {
    const chunk = (days: string[], src: Map<string, Map<string, number>>) => {
      const out: (number | null)[] = [];
      for (let i = 0; i < days.length; i += 7) {
        // 週內任一天缺 → 該週為斷點(null),不畫成部分加總
        out.push(sumComplete(src, days.slice(i, i + 7), PA_METRICS.threatTotal));
      }
      return out;
    };
    const c = chunk(curDays, curPa);
    const p = chunk(prevDays, prevPa);
    // N2:x 軸以本期為準,上期依序對齊,超出本期長度的點捨去
    const len = c.length;
    return {
      granularity: 'week',
      labels: Array.from({ length: len }, (_, i) => `第 ${i + 1} 週`),
      current: c,
      previous: Array.from({ length: len }, (_, i) => p[i] ?? null),
    };
  }
  // N2:x 軸以本期天數為準,上期依序對齊(不出現多餘的 Day 31)
  const len = curDays.length;
  return {
    granularity: 'day',
    labels: curDays.map((d) => d.slice(5)),
    current: curDays.map((d) => curPa.get(d)?.get(PA_METRICS.threatTotal) ?? null),
    previous: Array.from({ length: len }, (_, i) => (prevDays[i] ? (prevPa.get(prevDays[i]!)?.get(PA_METRICS.threatTotal) ?? null) : null)),
  };
}

export function composeReportContent(input: {
  bounds: PeriodBounds;
  curMetrics: DailyMetricRow[];
  prevMetrics: DailyMetricRow[];
  yoyMetrics?: DailyMetricRow[];
  curTops: DailyTopRow[];
  prevTops: DailyTopRow[];
  curIncStats: IncidentStatsResult;
  prevIncStats: IncidentStatsResult;
  timelineItems: TimelineItem[];
}): ReportContent {
  const { bounds, curMetrics, prevMetrics, yoyMetrics = [], curTops, prevTops, curIncStats, prevIncStats, timelineItems } = input;
  const curDays = enumerateDays(bounds.fromDay, bounds.toDay);
  const prevDays = enumerateDays(bounds.prevFromDay, bounds.prevToDay);
  const yoyDays = bounds.yoyFromDay && bounds.yoyToDay ? enumerateDays(bounds.yoyFromDay, bounds.yoyToDay) : [];

  const curPa = indexByDayMetric(curMetrics, 'pa');
  const prevPa = indexByDayMetric(prevMetrics, 'pa');
  const yoyPa = indexByDayMetric(yoyMetrics, 'pa');
  const curAd = indexByDayMetric(curMetrics, 'ad');
  const prevAd = indexByDayMetric(prevMetrics, 'ad');

  // B6:依來源判定缺漏(原本 PA 與 AD 都缺才算缺,任一來源有資料就把另一來源的缺漏當成完整)
  const paMissing = curDays.filter((d) => !curPa.has(d));
  const adMissing = curDays.filter((d) => !curAd.has(d));
  const prevPaMissing = prevDays.filter((d) => !prevPa.has(d));
  const prevAdMissing = prevDays.filter((d) => !prevAd.has(d));
  const missingDays = curDays.filter((d) => !curPa.has(d) || !curAd.has(d));
  const prevMissingDays = prevDays.filter((d) => !prevPa.has(d) || !prevAd.has(d));

  const paThreat = sumComplete(curPa, curDays, PA_METRICS.threatTotal);
  const prevPaThreat = sumComplete(prevPa, prevDays, PA_METRICS.threatTotal);
  const yoyPaThreat = yoyDays.length ? sumComplete(yoyPa, yoyDays, PA_METRICS.threatTotal) : undefined;

  const paCrit = sumComplete(curPa, curDays, PA_METRICS.sevCritical);
  const paHigh = sumComplete(curPa, curDays, PA_METRICS.sevHigh);
  const paMed = sumComplete(curPa, curDays, PA_METRICS.sevMedium);
  const paLow = sumComplete(curPa, curDays, PA_METRICS.sevLow);
  const paCritHigh = paCrit !== null && paHigh !== null ? paCrit + paHigh : null;

  const prevCrit = sumComplete(prevPa, prevDays, PA_METRICS.sevCritical);
  const prevHigh = sumComplete(prevPa, prevDays, PA_METRICS.sevHigh);
  const prevMed = sumComplete(prevPa, prevDays, PA_METRICS.sevMedium);
  const prevLow = sumComplete(prevPa, prevDays, PA_METRICS.sevLow);
  const prevCritHigh = prevCrit !== null && prevHigh !== null ? prevCrit + prevHigh : null;

  const paDeny = sumComplete(curPa, curDays, PA_METRICS.actionDeny);
  const paAllow = sumComplete(curPa, curDays, PA_METRICS.actionAllow);
  const paBlockRate = paDeny !== null && paAllow !== null && paDeny + paAllow > 0 ? Math.round((paDeny / (paDeny + paAllow)) * 1000) / 10 : null;

  const prevDeny = sumComplete(prevPa, prevDays, PA_METRICS.actionDeny);
  const prevAllow = sumComplete(prevPa, prevDays, PA_METRICS.actionAllow);
  const prevBlockRate = prevDeny !== null && prevAllow !== null && prevDeny + prevAllow > 0 ? Math.round((prevDeny / (prevDeny + prevAllow)) * 1000) / 10 : null;

  const adFail = sumComplete(curAd, curDays, AD_METRICS.authFail);
  const prevAdFail = sumComplete(prevAd, prevDays, AD_METRICS.authFail);
  const adLock = sumComplete(curAd, curDays, AD_METRICS.lockout);
  const prevAdLock = sumComplete(prevAd, prevDays, AD_METRICS.lockout);
  const adPriv = sumComplete(curAd, curDays, AD_METRICS.privilegeChange);
  const prevAdPriv = sumComplete(prevAd, prevDays, AD_METRICS.privilegeChange);
  const adRepeat = sumComplete(curAd, curDays, AD_METRICS.repeatLockoutAccounts);
  const prevAdRepeat = sumComplete(prevAd, prevDays, AD_METRICS.repeatLockoutAccounts);

  const incUnresolved = curIncStats.open + curIncStats.investigating;
  const prevIncUnresolved = prevIncStats.open + prevIncStats.investigating;
  const resolveRatePct = curIncStats.opened > 0 ? Math.round((curIncStats.resolved / curIncStats.opened) * 1000) / 10 : null;

  const r1Kpis: ReportKpiItem[] = [
    { key: 'paThreatTotal', label: 'PA 威脅總數', value: paThreat, prev: prevPaThreat, deltaPct: pctDelta(paThreat, prevPaThreat), yoy: yoyPaThreat, unit: '次', higherIsWorse: true, insufficient: paThreat === null },
    { key: 'paCriticalHigh', label: '嚴重 + 高危威脅', value: paCritHigh, prev: prevCritHigh, deltaPct: pctDelta(paCritHigh, prevCritHigh), unit: '次', higherIsWorse: true, insufficient: paCritHigh === null },
    { key: 'paBlockRate', label: '防火牆阻擋率', value: paBlockRate, prev: prevBlockRate, deltaPct: pctDelta(paBlockRate, prevBlockRate), unit: '%', higherIsWorse: false, insufficient: paBlockRate === null },
    { key: 'adAuthFail', label: 'AD 登入失敗', value: adFail, prev: prevAdFail, deltaPct: pctDelta(adFail, prevAdFail), unit: '次', higherIsWorse: true, insufficient: adFail === null },
    { key: 'adLockout', label: 'AD 帳號鎖定', value: adLock, prev: prevAdLock, deltaPct: pctDelta(adLock, prevAdLock), unit: '次', higherIsWorse: true, insufficient: adLock === null },
    { key: 'adPrivChange', label: '特權群組異動', value: adPriv, prev: prevAdPriv, deltaPct: pctDelta(adPriv, prevAdPriv), unit: '次', higherIsWorse: true, insufficient: adPriv === null },
    { key: 'incOpened', label: '事件單新增 / 結案', value: curIncStats.opened, prev: prevIncStats.opened, deltaPct: pctDelta(curIncStats.opened, prevIncStats.opened), unit: '張', higherIsWorse: true, insufficient: false },
    { key: 'incUnresolved', label: '未結案事件單', value: incUnresolved, prev: prevIncUnresolved, deltaPct: pctDelta(incUnresolved, prevIncUnresolved), unit: '張', higherIsWorse: true, insufficient: false },
  ];

  // R4 Top 5 威脅(本期新出現標 isNew)
  // B6:PA 有缺漏時 Top 5 只是部分天數的排行,不列出,改標資料不足
  const paInsufficient = paMissing.length > 0;
  const curThreatMap = paInsufficient ? new Map<string, { value: number; extra: string | null }>() : aggregateTop(curTops, TOP_DIMENSIONS.threatName);
  const prevThreatMap = aggregateTop(prevTops, TOP_DIMENSIONS.threatName);
  // 前期 PA 有缺漏時不做「新出現」與前期次數比較
  const hasPrevTop = prevThreatMap.size > 0 && prevPaMissing.length === 0;
  const r4TopThreats = [...curThreatMap.entries()]
    .sort((a, b) => b[1].value - a[1].value)
    .slice(0, 5)
    .map(([name, info]) => {
      const prev = hasPrevTop ? (prevThreatMap.get(name)?.value ?? null) : null;
      return {
        name,
        count: info.value,
        prevCount: hasPrevTop ? (prev ?? 0) : null,
        deltaPct: prev !== null ? pctDelta(info.value, prev) : null,
        isNew: hasPrevTop && prev === null,
        severity: info.extra,
      };
    });

  // R5 Top 5 外部來源國家(P4:排除私有/保留網段 IP 範圍後再取 Top 5)
  const curCountryMap = paInsufficient ? new Map<string, { value: number; extra: string | null }>() : aggregateTop(curTops, TOP_DIMENSIONS.srcCountry);
  const prevCountryMap = aggregateTop(prevTops, TOP_DIMENSIONS.srcCountry);
  // 前期 PA 有缺漏時不和前期比較(同 R4)
  const hasPrevCountry = prevPaMissing.length === 0;
  const r5TopCountries = [...curCountryMap.entries()]
    .filter(([country]) => !isIpRangeCountry(country))
    .sort((a, b) => b[1].value - a[1].value)
    .slice(0, 5)
    .map(([country, info]) => {
      const prev = hasPrevCountry ? (prevCountryMap.get(country)?.value ?? null) : null;
      return { country, count: info.value, prevCount: prev, deltaPct: pctDelta(info.value, prev) };
    });

  // R7 精簡甘特圖:只列 critical / high 與未結案,最多 10 筆
  const gantt = timelineItems
    .filter((i) => i.severity === 'critical' || i.severity === 'high' || i.resolvedAt === null)
    .slice(0, 10)
    .map((i) => ({
      id: i.id,
      title: i.title,
      severity: i.severity,
      category: i.category,
      status: i.status,
      sources: i.sources,
      occurredFrom: i.occurredFrom,
      openedAt: i.openedAt,
      resolvedAt: i.resolvedAt,
    }));

  return {
    meta: {
      type: bounds.type,
      periodKey: bounds.periodKey,
      fromDay: bounds.fromDay,
      toDay: bounds.toDay,
      prevPeriodKey: bounds.prevPeriodKey,
      prevFromDay: bounds.prevFromDay,
      prevToDay: bounds.prevToDay,
      ...(bounds.yoyPeriodKey ? { yoyPeriodKey: bounds.yoyPeriodKey } : {}),
      missingDays,
      prevMissingDays,
      missingBySource: { pa: paMissing, ad: adMissing },
      prevMissingBySource: { pa: prevPaMissing, ad: prevAdMissing },
      topApproximate: true,
    },
    r1Kpis,
    r2Trend: buildTrend(bounds.type, curDays, prevDays, curPa, prevPa),
    r3Severity: {
      // 任一嚴重度缺值 → 整組資料不足,不以 0 補
      current: paCrit !== null && paHigh !== null && paMed !== null && paLow !== null ? { critical: paCrit, high: paHigh, medium: paMed, low: paLow } : null,
      previous:
        prevCrit !== null && prevHigh !== null && prevMed !== null && prevLow !== null ? { critical: prevCrit, high: prevHigh, medium: prevMed, low: prevLow } : null,
    },
    r45Insufficient: paInsufficient,
    r4TopThreats,
    r5TopCountries,
    r6AdSecurity: {
      trend: curDays.map((day) => ({
        day,
        authFail: curAd.get(day)?.get(AD_METRICS.authFail) ?? null,
        lockout: curAd.get(day)?.get(AD_METRICS.lockout) ?? null,
      })),
      repeatLockoutAccounts: adRepeat,
      prevRepeatLockoutAccounts: prevAdRepeat,
      // 有缺漏日,或每天都有列但指標全缺 → 資料不足
      insufficient: adMissing.length > 0 || (adFail === null && adLock === null && adPriv === null),
    },
    r7Incidents: {
      opened: curIncStats.opened,
      resolved: curIncStats.resolved,
      unresolved: incUnresolved,
      avgResolveMinutes: curIncStats.avgResolveMinutes,
      resolveRatePct,
      byCategory: curIncStats.byCategory,
      gantt,
    },
  };
}

/** 將日期清單壓成區間(2026-11-30 ~ 2026-12-02、2026-12-05) */
function dayRanges(days: string[]): string {
  const out: string[] = [];
  let start: string | null = null;
  let prev: string | null = null;
  const flush = () => {
    if (start && prev) out.push(start === prev ? start : `${start} ~ ${prev}`);
  };
  for (const d of [...days].sort()) {
    if (prev && Date.parse(`${d}T00:00:00Z`) - Date.parse(`${prev}T00:00:00Z`) === 86_400_000) {
      prev = d;
      continue;
    }
    flush();
    start = d;
    prev = d;
  }
  flush();
  return out.join('、');
}

/** AI 擬稿的缺資料說明:依來源列出缺漏日期(B6);舊版內容沒有 missingBySource 時只列總天數 */
function missingPromptLines(content: ReportContent): string[] {
  const by = content.meta.missingBySource;
  if (!by) return content.meta.missingDays.length ? [`【缺資料日期】共缺 ${content.meta.missingDays.length} 天`] : [];
  const lines: string[] = [];
  if (by.pa.length) lines.push(`【缺資料日期】防火牆 PA 缺 ${by.pa.length} 天:${dayRanges(by.pa)}(PA 類指標、趨勢、Top 5 為資料不足)`);
  if (by.ad.length) lines.push(`【缺資料日期】AD 缺 ${by.ad.length} 天:${dayRanges(by.ad)}(AD 類指標為資料不足)`);
  return lines;
}

/** R8 AI 擬稿提示詞:只送 R1–R7 統計數字,絕不含 IP / 帳號 / 姓名 / log 明細(§4.1、§4.3、Q8) */
export function buildAiDraftPrompt(content: ReportContent): string {
  const kpiLines = content.r1Kpis.map((k) => {
    if (k.insufficient || k.value === null) return `- ${k.label}:資料不足`;
    const delta = k.deltaPct !== null ? `(較前期 ${k.deltaPct >= 0 ? '+' : ''}${k.deltaPct}%)` : '';
    return `- ${k.label}:${k.value} ${k.unit} ${delta}`;
  });
  const topThreats = content.r4TopThreats.map((t) => `${t.name}(${t.count}次${t.isNew ? ',新出現' : ''})`).join('、') || '無資料';
  const topCountries = content.r5TopCountries.map((c) => `${c.country}(${c.count}次)`).join('、') || '無資料';
  return [
    `請以繁體中文撰寫 3 到 5 行給資訊主管看的資安管理報告重點摘要(期間 ${content.meta.periodKey}:${content.meta.fromDay} ~ ${content.meta.toDay})。`,
    '規則:只陳述下方統計數字與趨勢,不要編造未出現的數字,資料不足處請如實註明,語氣簡潔客觀。',
    '',
    '【重點指標】',
    ...kpiLines,
    `【Top 5 威脅(近似)】${topThreats}`,
    `【Top 5 來源國家】${topCountries}`,
    `【AD 反覆鎖定帳號數】${content.r6AdSecurity.repeatLockoutAccounts ?? '資料不足'}`,
    `【事件處理】新增 ${content.r7Incidents.opened} 張、結案 ${content.r7Incidents.resolved} 張、未結案 ${content.r7Incidents.unresolved} 張`,
    ...missingPromptLines(content),
  ]
    .filter(Boolean)
    .join('\n');
}
