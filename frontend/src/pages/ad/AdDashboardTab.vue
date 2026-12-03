<script setup lang="ts">
/**
 * AD 分析儀表板 › 儀表板分頁(AV-4;docs/AD-VIZ-PLAN.md §3.1 C1–C11、§5):
 *   - 期間:今天 / 7 天 / 30 天 / 自訂(最長 90 天)+ 「含電腦帳號」開關(includeMachine)
 *   - C1:6 張指標卡(含與前一期比較,prev 為 null 不顯示增減;第 6 張沿用 GET /ad/agents)
 *   - C2:事件趨勢堆疊面積圖(null 與 0 嚴格區分;connectNulls: false)
 *   - coverage.rawPartial 為 true 時在 C3–C11 上方提示「原始事件只保留到 X，之前的只有彙總」
 *   - C3 / C4:Top 15 水平長條 + 明細表(姓名、部門、來源 IP 持有者、relation 5 種標示、C4 repeated 反覆鎖定)
 *   - C5:失敗原因甜甜圈;C6:失敗來源 IP 長條;C7:密碼噴灑散佈圖;C8:部門長條;C9:特權異動時間軸;C10:帳號生命週期;C11:各 DC 事件量
 *   - 所有 *Truncated 旗標明確提示;姓名、部門與電腦名稱一律純文字(不用 v-html),下鑽網址不放個資
 */
import { computed, onBeforeUnmount, onMounted, reactive, ref } from 'vue';
import { useRouter } from 'vue-router';
import { fmtNum, fmtTime } from '@/api/format';
import { can } from '@/api/gateway';
import { NETOPS, UI } from '@/api/perms';
import type {
  AdDepartmentStat,
  AdFailReason,
  AdKpiCounts,
  AdNoAccountWorkstation,
  AdPrivChange,
  AdSprayPoint,
  AdTopFailAccount,
  AdTopFailSource,
  AdTopLockout,
} from '@/api/adViz';
import { useAdAgents } from '@/composables/adAgents';
import {
  AD_ACCOUNT_CHANGE_EVENT_IDS,
  AD_RELATION_META,
  adDeptLabel,
  buildAdSearchQuery,
  classifyAdVizError,
  useAdInsight,
  useAdSlice,
  type AdRangePreset,
} from '@/composables/adViz';
import { clampSliceEnd, plusSeconds, taipeiLocal } from '@/composables/vizTime';
import { toast } from '@/ui';
import { escapeHtml } from '@/ui/charts/echarts';
import GEChart from '@/ui/charts/GEChart.vue';
import type { ChartPick } from '@/ui/charts/viz-types';
import type { Column } from '@/ui/components/GTable.vue';
import AdAccountAiDialog from './AdAccountAiDialog.vue';
import AdDailySummaryCard from './AdDailySummaryCard.vue';
import AdSliceDrawer from './AdSliceDrawer.vue';

const router = useRouter();
const ins = useAdInsight();
const slice = useAdSlice();
const agentsEnabled = ref(true);
const agents = useAdAgents(agentsEnabled);

const canSearch = computed(() => can(NETOPS.adSearch));
const canEvents = computed(() => can(NETOPS.adEvents));
const canAi = computed(() => can(UI.adInsightAi));
const aiReady = computed(() => Boolean(ins.data.value) && !ins.rangeError.value);

const accountAiOpen = ref(false);
const accountAiTarget = ref<{ account: string; ownerName: string; ownerDept: string }>({ account: '', ownerName: '', ownerDept: '' });

function openAccountAi(row: Pick<AdTopFailAccount, 'account' | 'owner'>) {
  const dept = row.owner ? [row.owner.deptCode, row.owner.department].filter(Boolean).join(' ') : '';
  accountAiTarget.value = {
    account: row.account,
    ownerName: row.owner?.name ?? '',
    ownerDept: dept,
  };
  accountAiOpen.value = true;
}

const drawer = ref(false);
const drawerOngoing = ref(false);
const customOpen = ref(false);
const customFrom = ref(ins.range.value.from);
const customTo = ref(ins.range.value.to);

const errorInfo = computed(() => (ins.error.value ? classifyAdVizError(ins.error.value) : null));

function selectPreset(p: AdRangePreset) {
  if (p === 'custom') {
    customFrom.value = ins.range.value.from;
    customTo.value = ins.range.value.to;
    customOpen.value = true;
    return;
  }
  customOpen.value = false;
  ins.preset(p);
}

function applyCustomRange() {
  ins.setCustom(customFrom.value, customTo.value);
}

/* ───── 下鑽(嚴格不把姓名、部門放進網址) ───── */

/** AC-02 / AC-03:C1 卡片來自彙總表,下鑽起點用 kpi.coverFrom;C3–C11 來自原始表,早於保留起點時用 coverage.rawFrom */
const kpiDrillFrom = computed(() => {
  const cf = ins.data.value?.kpi.coverFrom;
  return cf ? taipeiLocal(cf) : ins.range.value.from;
});
const rawDrillFrom = computed(() => {
  const cov = ins.data.value?.coverage;
  if (cov?.rawPartial && cov.rawFrom) return taipeiLocal(cov.rawFrom);
  return ins.range.value.from;
});

function drillSearch(
  cond: {
    from?: string;
    to?: string;
    account?: string;
    ip?: string;
    eventId?: string;
    computer?: string;
    q?: string;
    reason?: string;
    issueOnly?: boolean;
    privileged?: boolean;
    excludeNoAccount?: boolean;
  } = {},
) {
  if (!canSearch.value) {
    toast.info('沒有 AD Log 明細查詢權限');
    return;
  }
  const { query, clamped } = buildAdSearchQuery({
    from: cond.from ?? rawDrillFrom.value,
    to: cond.to ?? ins.range.value.to,
    account: cond.account,
    ip: cond.ip,
    eventId: cond.eventId,
    computer: cond.computer,
    q: cond.q,
    reason: cond.reason,
    issueOnly: cond.issueOnly,
    privileged: cond.privileged,
    excludeNoAccount: cond.excludeNoAccount,
  });
  if (clamped) toast.info('Log 明細查詢最長 31 天', '已自動調整為期間最後 31 天');
  void router.push({ path: '/ad/search', query });
}

/** RA-04:失敗原因下鑽改用 reason 精確比對;「未知」或空白不提供下鑽 */
function drillReason(reason: string | undefined) {
  const r = String(reason ?? '').trim();
  if (!r || r === '未知') return;
  drillSearch({ eventId: '4625,4771,4776', reason: r, excludeNoAccount: true });
}

function openBucketSlice(tIso: string, bucketSeconds: number, metric: 'all' | 'fail' | 'lockout' | 'priv' = 'all') {
  if (!ins.canSlice.value) {
    toast.info('沒有時段明細權限', '需要「AD Log 明細查詢」權限才能開啟時段明細');
    return;
  }
  const { end, ongoing } = clampSliceEnd(tIso, bucketSeconds);
  drawerOngoing.value = ongoing;
  drawer.value = true;
  void slice.open({
    start: tIso,
    end,
    metric,
  });
}

function goAdEvents() {
  if (!canEvents.value) return;
  void router.push('/ad/events');
}

/* ───── 主題與窄螢幕響應(圖表重建) ───── */

const narrowMq = typeof window !== 'undefined' && window.matchMedia ? window.matchMedia('(max-width: 640px)') : null;
const narrow = ref(!!narrowMq?.matches);
const onNarrow = (e: MediaQueryListEvent) => (narrow.value = e.matches);
narrowMq?.addEventListener?.('change', onNarrow);

const themeTick = ref(0);
let mo: MutationObserver | null = null;

onMounted(() => {
  if (typeof document !== 'undefined') {
    mo = new MutationObserver(() => {
      themeTick.value++;
    });
    mo.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme', 'data-style'] });
  }
});

onBeforeUnmount(() => {
  narrowMq?.removeEventListener?.('change', onNarrow);
  mo?.disconnect();
});

function token(name: string, fallback: string): string {
  void themeTick.value;
  if (typeof document === 'undefined') return fallback;
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim() || fallback;
}

/* ───── 看表格無障礙切換 ───── */

const tableMode = reactive<Record<string, boolean>>({
  c2: false,
  c5: false,
  c6: false,
  c7: false,
  c8: false,
  c10: false,
  c11: false,
});

/* ───── C1:6 張指標卡(L1 / CR-06:事件 ID 集中於 composables/adViz.ts,對齊後端) ───── */

type KpiKey = 'fail' | 'lockout' | 'priv' | 'accountChanges' | 'issue';

const KPI_DEFS: readonly { key: KpiKey; label: string; icon: string; tone: string; drill: Parameters<typeof drillSearch>[0] }[] = [
  { key: 'fail', label: '登入失敗', icon: 'alert', tone: 'warning', drill: { eventId: '4625,4771,4776', excludeNoAccount: true } },
  { key: 'lockout', label: '帳號鎖定', icon: 'lock', tone: 'danger', drill: { eventId: '4740' } },
  { key: 'priv', label: '特權群組異動', icon: 'shield-alert', tone: 'danger', drill: { privileged: true } },
  { key: 'accountChanges', label: '帳號異動', icon: 'users', tone: 'info', drill: { eventId: AD_ACCOUNT_CHANGE_EVENT_IDS } },
  { key: 'issue', label: '高風險 / 需注意事件', icon: 'activity', tone: 'primary', drill: { issueOnly: true } },
];

/** AC-02:C1 彙總涵蓋起點標示(partial=true 時顯示) */
const kpiCoverageLabel = computed(() => {
  const kpi = ins.data.value?.kpi;
  if (!kpi?.partial) return '';
  if (!kpi.coverFrom) return '彙總無資料';
  return `自 ${taipeiLocal(kpi.coverFrom).replace('T', ' ')} 起`;
});

function drillKpi(item: (typeof KPI_DEFS)[number]) {
  drillSearch({ ...item.drill, from: kpiDrillFrom.value });
}

function kpiDelta(k: keyof AdKpiCounts): number | null {
  const kpi = ins.data.value?.kpi;
  if (!kpi || !kpi.prev) return null;
  return kpi[k] - kpi.prev[k];
}

const agentSummary = computed(() => agents.data.value?.summary ?? null);

/* ───── C2:事件趨勢堆疊面積圖(區分 null vs 0) ───── */

const trendHasNull = computed(() => (ins.data.value?.trend ?? []).some((p) => p.fail === null));

const c2Option = computed<Record<string, unknown>>(() => {
  const pts = ins.data.value?.trend ?? [];
  const sec = ins.data.value?.bucketSeconds ?? 3600;
  const labels = pts.map((p) => {
    const loc = taipeiLocal(p.t);
    return sec >= 86400 ? loc.slice(0, 10) : loc.slice(5).replace('T', ' ');
  });
  const seriesDefs = [
    { key: 'fail' as const, name: '登入失敗', color: token('--c-warning', '#e0901a') },
    { key: 'lockout' as const, name: '帳號鎖定', color: token('--c-danger', '#e0483e') },
    { key: 'priv' as const, name: '特權異動', color: token('--c-violet', '#7c5cd6') },
    { key: 'accountChanges' as const, name: '帳號異動', color: token('--c-info', '#2f7de1') },
  ];

  return {
    tooltip: {
      trigger: 'axis',
      formatter: (params: unknown) => {
        const arr = (Array.isArray(params) ? params : [params]) as { dataIndex?: number; seriesName?: string; value?: number | null; color?: string }[];
        const idx = arr[0]?.dataIndex ?? 0;
        const pt = pts[idx];
        if (!pt) return '';
        const head = `<div style="margin-bottom:4px"><strong>${escapeHtml(taipeiLocal(pt.t).replace('T', ' '))}</strong></div>`;
        if (pt.fail === null && pt.lockout === null && pt.priv === null && pt.accountChanges === null) {
          return `${head}<div>無資料（彙總表起點之前，不等於 0）</div>`;
        }
        const rows = arr
          .map((item) => {
            const vText = item.value === null || item.value === undefined ? '無資料' : fmtNum(item.value);
            return `<div>${escapeHtml(item.seriesName)}：<strong>${escapeHtml(vText)}</strong></div>`;
          })
          .join('');
        return head + rows;
      },
    },
    legend: { top: 0 },
    grid: { top: 36, right: 20, bottom: 28, left: 52 },
    xAxis: { type: 'category', boundaryGap: false, data: labels },
    yAxis: { type: 'value', minInterval: 1 },
    series: seriesDefs.map((s) => ({
      name: s.name,
      type: 'line',
      stack: 'ad-trend',
      smooth: false,
      connectNulls: false,
      showSymbol: pts.length <= 48,
      symbolSize: 5,
      areaStyle: { opacity: 0.24 },
      itemStyle: { color: s.color },
      lineStyle: { width: 2, color: s.color },
      data: pts.map((p) => ({ value: p[s.key], rawT: p.t })),
    })),
  };
});

const c2Cols: Column[] = [
  { key: 'time', label: '時間', mono: true },
  { key: 'failFmt', label: '登入失敗', align: 'right' },
  { key: 'lockoutFmt', label: '帳號鎖定', align: 'right' },
  { key: 'privFmt', label: '特權異動', align: 'right' },
  { key: 'accFmt', label: '帳號異動', align: 'right' },
];

const c2Rows = computed(() =>
  (ins.data.value?.trend ?? []).map((p) => ({
    t: p.t,
    hasData: p.fail !== null,
    time: taipeiLocal(p.t).replace('T', ' '),
    failFmt: p.fail === null ? '無資料' : fmtNum(p.fail),
    lockoutFmt: p.lockout === null ? '無資料' : fmtNum(p.lockout),
    privFmt: p.priv === null ? '無資料' : fmtNum(p.priv),
    accFmt: p.accountChanges === null ? '無資料' : fmtNum(p.accountChanges),
  })),
);

function onC2Pick(p: ChartPick) {
  const d = p.data as { rawT?: string; value?: number | null } | undefined;
  if (!d?.rawT || d.value === null || d.value === undefined) return;
  openBucketSlice(d.rawT, ins.data.value?.bucketSeconds ?? 3600, 'all');
}

/* ───── coverage.rawPartial 提示 ───── */

const rawFromDay = computed(() => ins.data.value?.coverage.rawFrom?.slice(0, 10) ?? '');
/** C3–C11 原始事件涵蓋起點標示(coverage.rawPartial=true 時顯示,比照 C1 kpiCoverageLabel) */
const rawCoverageLabel = computed(() => {
  const cov = ins.data.value?.coverage;
  if (!cov?.rawPartial || !cov.rawFrom) return '';
  return `自 ${taipeiLocal(cov.rawFrom).replace('T', ' ')} 起`;
});

/* ───── C3:登入失敗帳號 Top 15(水平長條 + 明細表) ───── */

const c3Option = computed<Record<string, unknown>>(() => {
  const items = [...(ins.data.value?.topFailAccounts ?? [])].slice(0, 15).reverse();
  const danger = token('--c-danger', '#e0483e');
  const warning = token('--c-warning', '#e0901a');
  const primary = token('--chart-1', '#0369a1');

  return {
    grid: { top: 10, right: 32, bottom: 22, left: narrow.value ? '36%' : 175, containLabel: false },
    tooltip: {
      trigger: 'axis',
      axisPointer: { type: 'shadow' },
      formatter: (params: unknown) => {
        const arr = Array.isArray(params) ? params : [params];
        const first = arr[0] as { dataIndex?: number } | undefined;
        const it = items[first?.dataIndex ?? 0];
        if (!it) return '';
        const ownerText = it.owner ? `${it.owner.name}${it.owner.department ? `（${it.owner.department}）` : ''}` : '無對照資料';
        const relText = it.relation ? AD_RELATION_META[it.relation].label : '—';
        return [
          `<div><strong>${escapeHtml(it.account)}</strong></div>`,
          `<div>擁有者：${escapeHtml(ownerText)}</div>`,
          `<div>來源關係：<strong>${escapeHtml(relText)}</strong></div>`,
          `<div>失敗次數：<strong>${escapeHtml(fmtNum(it.fails))}</strong>（${escapeHtml(fmtNum(it.failSources))} 個來源 IP）</div>`,
          it.topReason ? `<div>最常見原因：${escapeHtml(it.topReason)}</div>` : '',
        ].join('');
      },
    },
    xAxis: { type: 'value', minInterval: 1 },
    yAxis: {
      type: 'category',
      data: items.map((x) => (x.owner?.name ? `${x.account} ${x.owner.name}` : x.account)),
      axisLabel: { width: narrow.value ? 105 : 162, overflow: 'truncate' },
    },
    series: [
      {
        name: '失敗次數',
        type: 'bar',
        barMaxWidth: 18,
        data: items.map((x) => ({
          value: x.fails,
          account: x.account,
          itemStyle: {
            color: x.relation === 'other' ? danger : x.relation === 'unregistered' ? warning : primary,
            borderRadius: [0, 4, 4, 0],
          },
        })),
      },
    ],
  };
});

const c3Cols = computed<Column[]>(() => [
  { key: 'account', label: '帳號', mono: true, width: '120px' },
  { key: 'owner', label: '姓名 / 部門', width: '150px' },
  { key: 'fails', label: '失敗次數', align: 'right', width: '90px' },
  { key: 'failSources', label: '來源 IP 數', align: 'right', width: '88px' },
  { key: 'relation', label: '來源關係', width: '124px' },
  { key: 'sources', label: '來源 IP 與持有者' },
  { key: 'topReason', label: '最常見原因', width: '150px' },
  { key: 'lastFailAt', label: '最後失敗時間', width: '150px', mono: true },
  ...(canAi.value ? [{ key: 'ai', label: 'AI', width: '96px' }] : []),
]);

const c3Rows = computed(() =>
  (ins.data.value?.topFailAccounts ?? []).map((x: AdTopFailAccount) => ({
    _id: x.account,
    ...x,
  })),
);

/* ───── C4:帳號鎖定 Top 15(水平長條 + 明細表) ───── */

const c4Option = computed<Record<string, unknown>>(() => {
  const items = [...(ins.data.value?.topLockouts ?? [])].slice(0, 15).reverse();
  const danger = token('--c-danger', '#e0483e');
  const warning = token('--c-warning', '#e0901a');

  return {
    grid: { top: 10, right: 32, bottom: 22, left: narrow.value ? '36%' : 175, containLabel: false },
    tooltip: {
      trigger: 'axis',
      axisPointer: { type: 'shadow' },
      formatter: (params: unknown) => {
        const arr = Array.isArray(params) ? params : [params];
        const first = arr[0] as { dataIndex?: number } | undefined;
        const it = items[first?.dataIndex ?? 0];
        if (!it) return '';
        const ownerText = it.owner ? `${it.owner.name}${it.owner.department ? `（${it.owner.department}）` : ''}` : '無對照資料';
        const relText = it.relation ? AD_RELATION_META[it.relation].label : '—';
        return [
          `<div><strong>${escapeHtml(it.account)}</strong>${it.repeated ? '（反覆鎖定）' : ''}</div>`,
          `<div>擁有者：${escapeHtml(ownerText)}</div>`,
          `<div>來源關係：<strong>${escapeHtml(relText)}</strong></div>`,
          `<div>鎖定次數：<strong>${escapeHtml(fmtNum(it.lockouts))}</strong>（24 小時內最多 ${escapeHtml(fmtNum(it.max24h))} 次）</div>`,
        ].join('');
      },
    },
    xAxis: { type: 'value', minInterval: 1 },
    yAxis: {
      type: 'category',
      data: items.map((x) => (x.owner?.name ? `${x.account} ${x.owner.name}` : x.account)),
      axisLabel: { width: narrow.value ? 105 : 162, overflow: 'truncate' },
    },
    series: [
      {
        name: '鎖定次數',
        type: 'bar',
        barMaxWidth: 18,
        data: items.map((x) => ({
          value: x.lockouts,
          account: x.account,
          itemStyle: {
            color: x.repeated ? danger : warning,
            borderRadius: [0, 4, 4, 0],
          },
        })),
      },
    ],
  };
});

const c4Cols = computed<Column[]>(() => [
  { key: 'account', label: '帳號', mono: true, width: '120px' },
  { key: 'owner', label: '姓名 / 部門', width: '150px' },
  { key: 'lockouts', label: '鎖定次數', align: 'right', width: '130px' },
  { key: 'relation', label: '來源關係', width: '124px' },
  { key: 'sources', label: '鎖定工作站 / 來源 IP 與持有者' },
  { key: 'lastLockAt', label: '最後鎖定時間', width: '150px', mono: true },
  ...(canAi.value ? [{ key: 'ai', label: 'AI', width: '96px' }] : []),
]);

const c4Rows = computed(() =>
  (ins.data.value?.topLockouts ?? []).map((x: AdTopLockout) => ({
    _id: x.account,
    ...x,
  })),
);

/* ───── C5:失敗原因分布(甜甜圈圖) ───── */

const c5Option = computed<Record<string, unknown>>(() => {
  const items = ins.data.value?.failReasons ?? [];
  return {
    tooltip: {
      trigger: 'item',
      formatter: (p: unknown) => {
        const it = p as { name?: string; value?: number; percent?: number };
        return `<div><strong>${escapeHtml(it.name)}</strong></div><div>次數：<strong>${escapeHtml(fmtNum(it.value ?? 0))}</strong>（${escapeHtml(it.percent ?? 0)}%）</div>`;
      },
    },
    legend: { bottom: 0, type: 'scroll' },
    series: [
      {
        name: '失敗原因',
        type: 'pie',
        radius: ['46%', '72%'],
        center: ['50%', '44%'],
        label: { show: false },
        emphasis: { label: { show: true, fontWeight: 'bold' } },
        data: items.map((x: AdFailReason) => ({ name: x.reason, value: x.count })),
      },
    ],
  };
});

const c5Cols: Column[] = [
  { key: 'reason', label: '失敗原因' },
  { key: 'countFmt', label: '次數', align: 'right', width: '110px' },
];
const c5Rows = computed(() =>
  (ins.data.value?.failReasons ?? []).map((x) => ({
    reason: x.reason,
    countFmt: fmtNum(x.count),
  })),
);

/* ───── C6:失敗來源 IP Top 15(水平長條圖) ───── */

const c6Option = computed<Record<string, unknown>>(() => {
  const items = [...(ins.data.value?.topFailSources ?? [])].slice(0, 15).reverse();
  const primary = token('--chart-2', '#0891b2');
  return {
    grid: { top: 10, right: 32, bottom: 22, left: narrow.value ? '38%' : 195, containLabel: false },
    tooltip: {
      trigger: 'axis',
      axisPointer: { type: 'shadow' },
      formatter: (params: unknown) => {
        const arr = Array.isArray(params) ? params : [params];
        const first = arr[0] as { dataIndex?: number } | undefined;
        const it = items[first?.dataIndex ?? 0];
        if (!it) return '';
        const hText = it.holder ? [it.holder.name, it.holder.department, it.holder.device].filter(Boolean).join(' · ') : '未登記';
        return [
          `<div><strong>${escapeHtml(it.ip)}</strong></div>`,
          `<div>持有者：${escapeHtml(hText)}</div>`,
          `<div>失敗次數：<strong>${escapeHtml(fmtNum(it.fails))}</strong></div>`,
          `<div>涉及帳號數：<strong>${escapeHtml(fmtNum(it.accounts))}</strong></div>`,
        ].join('');
      },
    },
    xAxis: { type: 'value', minInterval: 1 },
    yAxis: {
      type: 'category',
      data: items.map((x) => (x.holder?.name ? `${x.ip} ${x.holder.name}` : x.ip)),
      axisLabel: { width: narrow.value ? 110 : 182, overflow: 'truncate' },
    },
    series: [
      {
        name: '失敗次數',
        type: 'bar',
        barMaxWidth: 18,
        data: items.map((x) => ({
          value: x.fails,
          ip: x.ip,
          itemStyle: { color: primary, borderRadius: [0, 4, 4, 0] },
        })),
      },
    ],
  };
});

const c6Cols: Column[] = [
  { key: 'ip', label: '來源 IP', mono: true, width: '140px' },
  { key: 'holderText', label: '持有者（姓名 / 部門 / 設備）' },
  { key: 'failsFmt', label: '失敗次數', align: 'right', width: '96px' },
  { key: 'accountsFmt', label: '涉及帳號數', align: 'right', width: '100px' },
];
const c6Rows = computed(() =>
  (ins.data.value?.topFailSources ?? []).map((x: AdTopFailSource) => ({
    ip: x.ip,
    holderText: x.holder ? [x.holder.name, x.holder.deptCode || x.holder.department, x.holder.device].filter(Boolean).join(' · ') : '未登記',
    failsFmt: fmtNum(x.fails),
    accountsFmt: fmtNum(x.accounts),
  })),
);

/* ───── C7:密碼噴灑偵測(散佈圖 X=帳號數、Y=失敗次數) ───── */

const c7Option = computed<Record<string, unknown>>(() => {
  const pts = ins.data.value?.spray ?? [];
  const danger = token('--c-danger', '#e0483e');
  const warning = token('--c-warning', '#e0901a');
  const primary = token('--chart-1', '#0369a1');

  return {
    grid: { top: 20, right: 24, bottom: 42, left: 56 },
    tooltip: {
      trigger: 'item',
      formatter: (p: unknown) => {
        const d = (p as { data?: { ip?: string; accounts?: number; fails?: number } }).data;
        if (!d?.ip) return '';
        const hint = (d.accounts ?? 0) >= 5 ? '多帳號嘗試（疑似密碼噴灑）' : (d.fails ?? 0) >= 20 ? '單一 / 少數帳號高頻失敗（疑似暴力破解或舊密碼重試）' : '一般登入失敗';
        return [
          `<div><strong>${escapeHtml(d.ip)}</strong></div>`,
          `<div>失敗帳號數（X）：<strong>${escapeHtml(fmtNum(d.accounts ?? 0))}</strong></div>`,
          `<div>失敗次數（Y）：<strong>${escapeHtml(fmtNum(d.fails ?? 0))}</strong></div>`,
          `<div style="margin-top:4px">${escapeHtml(hint)}</div>`,
        ].join('');
      },
    },
    xAxis: { type: 'value', name: '失敗帳號數', nameLocation: 'middle', nameGap: 26, minInterval: 1 },
    yAxis: { type: 'value', name: '失敗次數', minInterval: 1 },
    series: [
      {
        name: '來源 IP',
        type: 'scatter',
        symbolSize: (val: number[]) => Math.min(28, Math.max(9, Math.round(Math.log2((val[1] ?? 1) + 1) * 4))),
        data: pts.map((x: AdSprayPoint) => ({
          value: [x.accounts, x.fails],
          ip: x.ip,
          accounts: x.accounts,
          fails: x.fails,
          itemStyle: {
            color: x.accounts >= 5 ? danger : x.fails >= 20 ? warning : primary,
            opacity: 0.85,
          },
        })),
      },
    ],
  };
});

const c7Cols: Column[] = [
  { key: 'ip', label: '來源 IP', mono: true },
  { key: 'accountsFmt', label: '失敗帳號數 (X)', align: 'right' },
  { key: 'failsFmt', label: '失敗次數 (Y)', align: 'right' },
];
const c7Rows = computed(() =>
  (ins.data.value?.spray ?? []).map((x) => ({
    ip: x.ip,
    accountsFmt: fmtNum(x.accounts),
    failsFmt: fmtNum(x.fails),
  })),
);

/* ───── C8:部門彙總(水平堆疊長條,區分 dept / unregistered / non-employee) ───── */

const c8Option = computed<Record<string, unknown>>(() => {
  const items = [...(ins.data.value?.departments ?? [])].slice(0, 15).reverse();
  const warning = token('--c-warning', '#e0901a');
  const danger = token('--c-danger', '#e0483e');

  return {
    grid: { top: 28, right: 28, bottom: 22, left: narrow.value ? '36%' : 170, containLabel: false },
    legend: { top: 0 },
    tooltip: {
      trigger: 'axis',
      axisPointer: { type: 'shadow' },
      formatter: (params: unknown) => {
        const arr = Array.isArray(params) ? params : [params];
        const first = arr[0] as { dataIndex?: number } | undefined;
        const it = items[first?.dataIndex ?? 0];
        if (!it) return '';
        const groupHint = it.group === 'dept' ? '部門' : it.group === 'unregistered' ? '工號未登記對照表' : '非工號帳號';
        return [
          `<div><strong>${escapeHtml(adDeptLabel(it))}</strong>（${escapeHtml(groupHint)}）</div>`,
          `<div>登入失敗：<strong>${escapeHtml(fmtNum(it.fails))}</strong></div>`,
          `<div>帳號鎖定：<strong>${escapeHtml(fmtNum(it.lockouts))}</strong></div>`,
          `<div>涉及帳號數：<strong>${escapeHtml(fmtNum(it.accounts))}</strong></div>`,
        ].join('');
      },
    },
    xAxis: { type: 'value', minInterval: 1 },
    yAxis: {
      type: 'category',
      data: items.map((x) => adDeptLabel(x)),
      axisLabel: { width: narrow.value ? 105 : 158, overflow: 'truncate' },
    },
    series: [
      { name: '登入失敗', type: 'bar', stack: 'dept', barMaxWidth: 18, itemStyle: { color: warning }, data: items.map((x) => x.fails) },
      { name: '帳號鎖定', type: 'bar', stack: 'dept', barMaxWidth: 18, itemStyle: { color: danger, borderRadius: [0, 4, 4, 0] }, data: items.map((x) => x.lockouts) },
    ],
  };
});

const c8Cols: Column[] = [
  { key: 'label', label: '部門 / 分類' },
  { key: 'groupLabel', label: '分組', width: '116px' },
  { key: 'failsFmt', label: '登入失敗', align: 'right', width: '96px' },
  { key: 'lockoutsFmt', label: '帳號鎖定', align: 'right', width: '96px' },
  { key: 'accountsFmt', label: '帳號數', align: 'right', width: '84px' },
];
const c8Rows = computed(() =>
  (ins.data.value?.departments ?? []).map((d: AdDepartmentStat, i: number) => ({
    _id: `${d.group}:${d.deptCode}:${d.department}:${i}`,
    label: adDeptLabel(d),
    groupLabel: d.group === 'dept' ? '已登記部門' : d.group === 'unregistered' ? '未登記' : '非工號帳號',
    failsFmt: fmtNum(d.fails),
    lockoutsFmt: fmtNum(d.lockouts),
    accountsFmt: fmtNum(d.accounts),
  })),
);

/* ───── C10:帳號生命週期(每日 / 每小時堆疊柱狀) ───── */

const LIFECYCLE_SERIES = [
  { key: 'created' as const, name: '建立 (4720)', eventId: '4720', token: '--c-success', fallback: '#12a150' },
  { key: 'deleted' as const, name: '刪除 (4726)', eventId: '4726', token: '--c-danger', fallback: '#e0483e' },
  { key: 'disabled' as const, name: '停用 (4725)', eventId: '4725', token: '--c-warning', fallback: '#e0901a' },
  { key: 'enabled' as const, name: '啟用 (4722)', eventId: '4722', token: '--c-info', fallback: '#2f7de1' },
  { key: 'passwordReset' as const, name: '重設密碼 (4724)', eventId: '4724', token: '--c-violet', fallback: '#7c5cd6' },
];

const c10Option = computed<Record<string, unknown>>(() => {
  const pts = ins.data.value?.lifecycle ?? [];
  const sec = ins.data.value?.detailBucketSeconds ?? 86400;
  const labels = pts.map((p) => {
    const loc = taipeiLocal(p.t);
    return sec >= 86400 ? loc.slice(0, 10) : loc.slice(5).replace('T', ' ');
  });

  return {
    tooltip: { trigger: 'axis', axisPointer: { type: 'shadow' } },
    legend: { top: 0, type: 'scroll' },
    grid: { top: 36, right: 20, bottom: 28, left: 48 },
    xAxis: { type: 'category', data: labels },
    yAxis: { type: 'value', minInterval: 1 },
    series: LIFECYCLE_SERIES.map((s) => ({
      name: s.name,
      type: 'bar',
      stack: 'life',
      barMaxWidth: 26,
      itemStyle: { color: token(s.token, s.fallback) },
      data: pts.map((p) => ({ value: p[s.key], rawT: p.t, eventId: s.eventId })),
    })),
  };
});

const c10Cols: Column[] = [
  { key: 'time', label: '時間', mono: true },
  { key: 'created', label: '建立', align: 'right' },
  { key: 'deleted', label: '刪除', align: 'right' },
  { key: 'disabled', label: '停用', align: 'right' },
  { key: 'enabled', label: '啟用', align: 'right' },
  { key: 'passwordReset', label: '重設密碼', align: 'right' },
];
const c10Rows = computed(() =>
  (ins.data.value?.lifecycle ?? []).map((p) => ({
    t: p.t,
    time: (ins.data.value?.detailBucketSeconds ?? 86400) >= 86400 ? taipeiLocal(p.t).slice(0, 10) : taipeiLocal(p.t).replace('T', ' '),
    created: fmtNum(p.created),
    deleted: fmtNum(p.deleted),
    disabled: fmtNum(p.disabled),
    enabled: fmtNum(p.enabled),
    passwordReset: fmtNum(p.passwordReset),
  })),
);

function onC10Pick(p: ChartPick) {
  const d = p.data as { rawT?: string; eventId?: string } | undefined;
  if (!d?.rawT) return;
  const sec = ins.data.value?.detailBucketSeconds ?? 86400;
  drillSearch({
    from: taipeiLocal(d.rawT),
    to: taipeiLocal(plusSeconds(d.rawT, Math.max(60, sec - 60))),
    eventId: d.eventId ?? '4720,4726,4725,4722,4724',
  });
}

/* ───── AC-01:無帳號的驗證失敗(4776 NTLM 帳號空白) ───── */

const noAccountFails = computed(() => {
  const n = ins.data.value?.noAccountAuthFails;
  return n && n.total > 0 ? n : null;
});

const noAccCols: Column[] = [
  { key: 'workstation', label: '來源工作站', mono: true, width: '180px' },
  { key: 'count', label: '次數', align: 'right', width: '100px' },
  { key: 'topReason', label: '主要原因' },
  { key: 'lastAt', label: '最後時間', mono: true, width: '158px' },
  { key: 'dcs', label: 'DC', mono: true, width: '160px' },
];

const noAccRows = computed(() =>
  (noAccountFails.value?.workstations ?? []).map((w: AdNoAccountWorkstation, idx: number) => ({
    _id: `${w.workstation || 'empty'}-${idx}`,
    ...w,
  })),
);

function asNoAccRow(r: unknown) {
  return r as AdNoAccountWorkstation;
}

/* ───── C11:各 DC 事件量(堆疊柱狀) ───── */

const c11LastEvents = computed(() =>
  (ins.data.value?.dcVolume.lastEventAt ?? []).filter((x): x is { computer: string; at: string } => Boolean(x?.computer && x?.at)),
);

const c11Times = computed(() => {
  const pts = ins.data.value?.dcVolume.points ?? [];
  return [...new Set(pts.map((x) => x.t))].sort();
});

const c11Option = computed<Record<string, unknown>>(() => {
  const dc = ins.data.value?.dcVolume;
  if (!dc) return {};
  const times = c11Times.value;
  const sec = ins.data.value?.detailBucketSeconds ?? 86400;
  const labels = times.map((t) => {
    const loc = taipeiLocal(t);
    return sec >= 86400 ? loc.slice(0, 10) : loc.slice(5).replace('T', ' ');
  });
  const byKey = new Map(dc.points.map((x) => [`${x.t}|${x.computer}`, x.count]));

  return {
    tooltip: { trigger: 'axis', axisPointer: { type: 'shadow' } },
    legend: { top: 0, type: 'scroll' },
    grid: { top: 36, right: 20, bottom: 28, left: 56 },
    xAxis: { type: 'category', data: labels },
    yAxis: { type: 'value', minInterval: 1 },
    series: dc.computers.map((comp) => ({
      name: comp,
      type: 'bar',
      stack: 'dc',
      barMaxWidth: 28,
      data: times.map((t) => ({ value: byKey.get(`${t}|${comp}`) ?? 0, rawT: t, computer: comp })),
    })),
  };
});

const c11Cols = computed<Column[]>(() => [
  { key: 'time', label: '時間', mono: true },
  ...(ins.data.value?.dcVolume.computers ?? []).map((c) => ({ key: c, label: c, align: 'right' as const })),
]);

const c11Rows = computed(() => {
  const dc = ins.data.value?.dcVolume;
  if (!dc) return [];
  const sec = ins.data.value?.detailBucketSeconds ?? 86400;
  const byKey = new Map(dc.points.map((x) => [`${x.t}|${x.computer}`, x.count]));
  return c11Times.value.map((t) => {
    const row: Record<string, string> = {
      t,
      time: sec >= 86400 ? taipeiLocal(t).slice(0, 10) : taipeiLocal(t).replace('T', ' '),
    };
    for (const c of dc.computers) row[c] = fmtNum(byKey.get(`${t}|${c}`) ?? 0);
    return row;
  });
});

function onC11Pick(p: ChartPick) {
  const d = p.data as { rawT?: string; computer?: string } | undefined;
  if (!d?.rawT) return;
  const sec = ins.data.value?.detailBucketSeconds ?? 86400;
  drillSearch({
    from: taipeiLocal(d.rawT),
    to: taipeiLocal(plusSeconds(d.rawT, Math.max(60, sec - 60))),
    computer: d.computer,
  });
}

function asFailRow(r: unknown) {
  return r as AdTopFailAccount;
}
function asLockRow(r: unknown) {
  return r as AdTopLockout;
}

defineExpose({
  refresh: () => {
    void ins.refresh();
    void agents.refresh();
  },
  loading: ins.loading,
  includesToday: ins.includesToday,
  range: ins.range,
  includeMachine: ins.includeMachine,
  aiReady,
});
</script>

<template>
  <div class="ad-dash stack">
    <!-- 控制列:期間選擇 + 含電腦帳號開關 -->
    <GCard padding="sm">
      <div class="ad-dash__bar">
        <div class="ad-dash__presets">
          <div class="ad-preset-seg" role="radiogroup" aria-label="AD 儀表板統計期間">
            <button
              v-for="p in ins.presets"
              :key="p.value"
              type="button"
              role="radio"
              class="ad-preset-seg__btn"
              :class="{ active: (customOpen && p.value === 'custom') || (!customOpen && ins.activePreset.value === p.value) }"
              :aria-checked="(customOpen && p.value === 'custom') || (!customOpen && ins.activePreset.value === p.value)"
              @click="selectPreset(p.value)"
            >
              {{ p.label }}
            </button>
          </div>
          <span class="mono xs muted">{{ ins.range.value.from }} ~ {{ ins.range.value.to }}</span>
        </div>

        <div class="spacer" />

        <div class="ad-dash__switch">
          <GSwitch v-model="ins.includeMachine.value" label="含電腦帳號（結尾 $）" />
        </div>
      </div>

      <!-- 自訂期間輸入列(變更日期即套用,亦保留按鈕方便重送) -->
      <div v-if="customOpen || ins.activePreset.value === 'custom'" class="ad-dash__custom">
        <span class="small strong">自訂期間（最長 90 天）</span>
        <input v-model="customFrom" type="date" class="ad-date-input" aria-label="開始日期" @change="applyCustomRange" />
        <span class="muted">至</span>
        <input v-model="customTo" type="date" class="ad-date-input" aria-label="結束日期" @change="applyCustomRange" />
        <GButton size="sm" variant="primary" @click="applyCustomRange">套用期間</GButton>
        <span v-if="ins.rangeError.value" class="c-danger small" role="alert">{{ ins.rangeError.value }}</span>
      </div>
    </GCard>

    <!-- AV-3 / AV-4:AD 每日 AI 摘要卡片(enabled: false 時自動隱藏;依 netops.ad-insight.ai 權限顯示) -->
    <AdDailySummaryCard v-if="canAi" />

    <!-- 錯誤提示:429 依 Retry-After 自動重試一次並提示 / 503 與其他錯誤皆顯示 requestId -->
    <GAlert v-if="errorInfo?.kind === 'busy'" tone="info" :title="errorInfo.title">
      <div class="ad-dash__err-row">
        <div class="stack" style="--gap: 4px">
          <span>{{ errorInfo.message }}</span>
          <span v-if="ins.busyAutoRetrying.value" class="xs muted">將於 {{ ins.busyRetrySec.value }} 秒後自動重試一次…</span>
          <span v-else-if="ins.busyAutoRetried.value" class="xs muted">已自動重試一次，目前仍忙碌，請稍後點擊重試。</span>
        </div>
        <GButton size="sm" variant="secondary" @click="ins.refresh()">立即重試</GButton>
      </div>
    </GAlert>
    <GAlert v-else-if="errorInfo" :tone="errorInfo.tone" :title="errorInfo.title">
      <div class="ad-dash__err-row">
        <span>{{ errorInfo.message }}</span>
        <GButton size="sm" variant="secondary" @click="ins.refresh()">重試</GButton>
      </div>
    </GAlert>

    <!-- 骨架屏 -->
    <div v-if="ins.loading.value && !ins.data.value" class="stack">
      <div class="ad-kpi-grid">
        <GSkeleton v-for="i in 6" :key="i" height="108px" />
      </div>
      <GSkeleton height="300px" />
    </div>

    <template v-else-if="ins.data.value">
      <!-- ==================== C1:6 張指標卡 ==================== -->
      <div class="ad-kpi-grid" role="group" aria-label="AD 重點指標">
        <button
          v-for="item in KPI_DEFS"
          :key="item.key"
          type="button"
          class="ad-kpi-card glass glass-edge"
          :class="[`tone-${item.tone}`, { 'is-clickable': canSearch }]"
          @click="drillKpi(item)"
        >
          <div class="ad-kpi-card__top">
            <GIcon :name="item.icon" :size="15" />
            <span class="ad-kpi-card__lbl">{{ item.label }}</span>
          </div>
          <div class="ad-kpi-card__val num">{{ fmtNum(ins.data.value.kpi[item.key]) }}</div>
          <div class="ad-kpi-card__foot">
            <GBadge v-if="kpiCoverageLabel" tone="warning" variant="soft">{{ kpiCoverageLabel }}</GBadge>
            <template v-if="kpiDelta(item.key) !== null">
              <span
                class="ad-kpi-card__delta num"
                :class="{
                  'is-up': kpiDelta(item.key)! > 0,
                  'is-down': kpiDelta(item.key)! < 0,
                  'is-flat': kpiDelta(item.key) === 0,
                }"
              >
                {{
                  kpiDelta(item.key)! > 0
                    ? `+${fmtNum(kpiDelta(item.key)!)}`
                    : kpiDelta(item.key)! < 0
                      ? fmtNum(kpiDelta(item.key)!)
                      : '持平'
                }}
              </span>
              <span class="ad-kpi-card__prev">
                較前期（{{ ins.data.value.kpi.prevFrom.slice(5) }}~{{ ins.data.value.kpi.prevTo.slice(5) }}）
              </span>
            </template>
          </div>
        </button>

        <!-- 第 6 張卡:DC Agent 狀態(GET /ad/agents) -->
        <button
          type="button"
          class="ad-kpi-card glass glass-edge tone-primary"
          :class="{ 'is-clickable': canEvents }"
          @click="goAdEvents"
        >
          <div class="ad-kpi-card__top">
            <GIcon name="server" :size="15" />
            <span class="ad-kpi-card__lbl">DC Agent 狀態</span>
          </div>
          <template v-if="agents.redisUnavailable.value">
            <div class="ad-kpi-card__val small c-warning">暫時無法取得</div>
            <div class="ad-kpi-card__foot"><span class="ad-kpi-card__prev">Redis 狀態服務暫時不可用</span></div>
          </template>
          <template v-else-if="agentSummary">
            <div class="ad-kpi-card__val num">
              {{ fmtNum(agentSummary.ok) }}<span class="ad-kpi-card__denom"> / {{ fmtNum(agentSummary.total) }}</span>
            </div>
            <div class="ad-kpi-card__foot">
              <GBadge v-if="agentSummary.offline > 0" tone="danger" dot>離線 {{ fmtNum(agentSummary.offline) }}</GBadge>
              <GBadge v-if="agentSummary.stale > 0" tone="warning" dot>停止更新 {{ fmtNum(agentSummary.stale) }}</GBadge>
              <GBadge v-if="agentSummary.wrapRisk > 0" tone="warning">覆寫風險 {{ fmtNum(agentSummary.wrapRisk) }}</GBadge>
              <span v-if="!agentSummary.offline && !agentSummary.stale && !agentSummary.wrapRisk" class="ad-kpi-card__prev">
                {{ agentSummary.total > 0 ? '全部 DC 回報正常' : '尚未有 DC Agent 回報' }}
              </span>
            </div>
          </template>
          <template v-else-if="agents.error.value">
            <div class="ad-kpi-card__val small c-danger">讀取失敗</div>
            <div class="ad-kpi-card__foot"><span class="ad-kpi-card__prev">請至 AD 事件總覽查看</span></div>
          </template>
          <template v-else>
            <div class="ad-kpi-card__val muted">—</div>
            <div class="ad-kpi-card__foot"><span class="ad-kpi-card__prev">載入 DC Agent 狀態中…</span></div>
          </template>
        </button>
      </div>

      <!-- ==================== C2:事件趨勢(堆疊面積) ==================== -->
      <GAlert v-if="ins.data.value.coverage.since === null" tone="info">
        AD 彙總表尚未有資料（下方「無資料」與「0」分開標示）。
      </GAlert>
      <GAlert v-else-if="trendHasNull" tone="info">
        部分早期時段早於彙總表最早紀錄，圖表斷開處與表格顯示「無資料」，不等於 0。
      </GAlert>

      <GCard
        title="C2 事件趨勢（堆疊面積）"
        :subtitle="`時間粒度：每 ${ins.data.value.bucketSeconds >= 86400 ? '1 天' : '1 小時'}（點擊有資料點檢視時段明細）`"
      >
        <template #actions>
          <GButton size="sm" variant="ghost" icon="table" @click="tableMode.c2 = !tableMode.c2">
            {{ tableMode.c2 ? '看圖表' : '看表格' }}
          </GButton>
        </template>
        <GTable
          v-if="tableMode.c2"
          :columns="c2Cols"
          :rows="c2Rows"
          row-key="t"
          :page-size="12"
          dense
          clickable
          @row-click="(r) => (r.hasData ? openBucketSlice(String(r.t), ins.data.value?.bucketSeconds ?? 3600) : undefined)"
        />
        <GEChart v-else chart="ad-c2" :option="c2Option" height="300px" ariaLabel="AD 事件趨勢堆疊面積圖" @pick="onC2Pick" />
      </GCard>

      <!-- ==================== coverage.rawPartial 提示(C3–C11 上方) ==================== -->
      <GAlert v-if="ins.data.value.coverage.rawPartial" tone="warning" title="原始事件保留範圍提示">
        原始事件只保留到 {{ rawFromDay }}，之前的只有彙總；下方 C3–C11 僅包含 {{ rawFromDay }} 起的原始事件資料。
      </GAlert>

      <!-- ==================== C3:登入失敗帳號 Top 15 ==================== -->
      <GCard title="C3 登入失敗帳號 Top 15" subtitle="連動 IP 對照表姓名、部門與來源電腦持有者；點擊帳號或 IP 下鑽至 Log 明細查詢">
        <template #actions>
          <GBadge v-if="rawCoverageLabel" tone="warning" variant="soft">{{ rawCoverageLabel }}</GBadge>
          <GBadge v-if="ins.data.value.accountsTruncated" tone="warning" variant="soft">
            帳號超過上限，只列前 5,000 個帳號之排行結果
          </GBadge>
        </template>
        <GEmpty v-if="!ins.data.value.topFailAccounts.length" compact title="此期間無登入失敗帳號紀錄" />
        <div v-else class="stack" style="--gap: 14px">
          <div class="ad-c3-legend" aria-label="C3 長條圖來源關係圖例">
            <span class="ad-c3-legend__item">
              <i class="ad-c3-legend__swatch is-primary" aria-hidden="true" />
              <span>本人電腦 / 其他</span>
            </span>
            <span class="ad-c3-legend__item">
              <i class="ad-c3-legend__swatch is-warning" aria-hidden="true" />
              <span>未登記</span>
            </span>
            <span class="ad-c3-legend__item">
              <i class="ad-c3-legend__swatch is-danger" aria-hidden="true" />
              <span>他人電腦</span>
            </span>
          </div>
          <GEChart
            chart="ad-c3"
            :option="c3Option"
            :height="`${Math.max(200, ins.data.value.topFailAccounts.length * 26 + 44)}px`"
            ariaLabel="登入失敗帳號 Top 15 長條圖"
            @pick="(p) => drillSearch({ account: (p.data as { account?: string })?.account, eventId: '4625,4771,4776', excludeNoAccount: true })"
          />
          <GTable :columns="c3Cols" :rows="c3Rows" row-key="_id" dense>
            <template #cell-account="{ row }">
              <button
                v-if="canSearch"
                type="button"
                class="ad-link mono xs"
                @click="drillSearch({ account: asFailRow(row).account, eventId: '4625,4771,4776', excludeNoAccount: true })"
              >
                {{ asFailRow(row).account }}
              </button>
              <span v-else class="mono xs">{{ asFailRow(row).account }}</span>
            </template>
            <template #cell-owner="{ row }">
              <div v-if="asFailRow(row).owner" class="ad-person">
                <span class="strong">{{ asFailRow(row).owner!.name || '—' }}</span>
                <span class="xs muted">
                  {{ [asFailRow(row).owner!.deptCode, asFailRow(row).owner!.department].filter(Boolean).join(' ') }}
                </span>
              </div>
              <span v-else class="faint xs">—</span>
            </template>
            <template #cell-fails="{ row }">
              <strong class="num">{{ fmtNum(asFailRow(row).fails) }}</strong>
            </template>
            <template #cell-failSources="{ row }">
              <span class="num">{{ fmtNum(asFailRow(row).failSources) }}</span>
            </template>
            <template #cell-relation="{ row }">
              <span
                v-if="asFailRow(row).relation"
                class="ad-rel-wrap"
                :class="{ 'is-prominent': AD_RELATION_META[asFailRow(row).relation!].prominent }"
              >
                <GBadge :tone="AD_RELATION_META[asFailRow(row).relation!].tone" :variant="AD_RELATION_META[asFailRow(row).relation!].prominent ? 'solid' : 'soft'">
                  {{ AD_RELATION_META[asFailRow(row).relation!].label }}
                </GBadge>
              </span>
              <span v-else class="faint xs">—</span>
            </template>
            <template #cell-sources="{ row }">
              <div v-if="asFailRow(row).sources.length" class="ad-src-list">
                <div v-for="src in asFailRow(row).sources.slice(0, 3)" :key="src.ip" class="ad-src-item xs">
                  <button
                    v-if="canSearch"
                    type="button"
                    class="ad-link mono"
                    @click="drillSearch({ ip: src.ip, account: asFailRow(row).account, eventId: '4625,4771,4776', excludeNoAccount: true })"
                  >
                    {{ src.ip }}
                  </button>
                  <span v-else class="mono">{{ src.ip }}</span>
                  <span v-if="src.holder" class="muted">
                    （{{ [src.holder.name, src.holder.department, src.holder.device].filter(Boolean).join(' / ') }}）
                  </span>
                  <GBadge v-if="src.relation === 'other'" tone="danger" variant="soft">他人電腦</GBadge>
                </div>
              </div>
              <span v-else class="faint xs">—</span>
            </template>
            <template #cell-topReason="{ row }">
              <span class="xs">{{ asFailRow(row).topReason || '—' }}</span>
            </template>
            <template #cell-lastFailAt="{ row }">
              <span class="mono xs nowrap">{{ fmtTime(asFailRow(row).lastFailAt) }}</span>
            </template>
            <template #cell-ai="{ row }">
              <GButton
                size="sm"
                variant="ghost"
                icon="sparkles"
                :aria-label="`AI 解析帳號 ${asFailRow(row).account}`"
                @click.stop="openAccountAi(asFailRow(row))"
              >
                AI 解析
              </GButton>
            </template>
          </GTable>
        </div>
      </GCard>

      <!-- ==================== C4:帳號鎖定 Top 15 ==================== -->
      <GCard title="C4 帳號鎖定 Top 15" subtitle="事件 4740；24 小時內鎖定 ≥ 3 次標示為「反覆鎖定」">
        <template #actions>
          <GBadge v-if="rawCoverageLabel" tone="warning" variant="soft">{{ rawCoverageLabel }}</GBadge>
          <GBadge v-if="ins.data.value.accountsTruncated" tone="warning" variant="soft">
            帳號超過上限，只列前 5,000 個帳號之排行結果
          </GBadge>
        </template>
        <GEmpty v-if="!ins.data.value.topLockouts.length" compact title="此期間無帳號鎖定紀錄" />
        <div v-else class="stack" style="--gap: 14px">
          <GEChart
            chart="ad-c4"
            :option="c4Option"
            :height="`${Math.max(200, ins.data.value.topLockouts.length * 26 + 44)}px`"
            ariaLabel="帳號鎖定 Top 15 長條圖"
            @pick="(p) => drillSearch({ account: (p.data as { account?: string })?.account, eventId: '4740' })"
          />
          <GTable :columns="c4Cols" :rows="c4Rows" row-key="_id" dense>
            <template #cell-account="{ row }">
              <button
                v-if="canSearch"
                type="button"
                class="ad-link mono xs"
                @click="drillSearch({ account: asLockRow(row).account, eventId: '4740' })"
              >
                {{ asLockRow(row).account }}
              </button>
              <span v-else class="mono xs">{{ asLockRow(row).account }}</span>
            </template>
            <template #cell-owner="{ row }">
              <div v-if="asLockRow(row).owner" class="ad-person">
                <span class="strong">{{ asLockRow(row).owner!.name || '—' }}</span>
                <span class="xs muted">
                  {{ [asLockRow(row).owner!.deptCode, asLockRow(row).owner!.department].filter(Boolean).join(' ') }}
                </span>
              </div>
              <span v-else class="faint xs">—</span>
            </template>
            <template #cell-lockouts="{ row }">
              <div class="ad-lock-cell">
                <strong class="num">{{ fmtNum(asLockRow(row).lockouts) }}</strong>
                <GBadge v-if="asLockRow(row).repeated" tone="danger" variant="solid" :title="`24 小時內最多鎖定 ${asLockRow(row).max24h} 次`">
                  反覆鎖定
                </GBadge>
              </div>
            </template>
            <template #cell-relation="{ row }">
              <span
                v-if="asLockRow(row).relation"
                class="ad-rel-wrap"
                :class="{ 'is-prominent': AD_RELATION_META[asLockRow(row).relation!].prominent }"
              >
                <GBadge :tone="AD_RELATION_META[asLockRow(row).relation!].tone" :variant="AD_RELATION_META[asLockRow(row).relation!].prominent ? 'solid' : 'soft'">
                  {{ AD_RELATION_META[asLockRow(row).relation!].label }}
                </GBadge>
              </span>
              <span v-else class="faint xs">—</span>
            </template>
            <template #cell-sources="{ row }">
              <div class="ad-src-list">
                <div v-if="(asLockRow(row).workstations ?? []).length" class="xs muted">
                  工作站：<span class="mono">{{ asLockRow(row).workstations.join('、') }}</span>
                </div>
                <template v-if="(asLockRow(row).sources ?? []).length">
                  <div v-for="src in asLockRow(row).sources.slice(0, 3)" :key="src.ip" class="ad-src-item xs">
                    <button
                      v-if="canSearch"
                      type="button"
                      class="ad-link mono"
                      @click="drillSearch({ ip: src.ip, account: asLockRow(row).account, eventId: '4740' })"
                    >
                      {{ src.ip }}
                    </button>
                    <span v-else class="mono">{{ src.ip }}</span>
                    <span v-if="src.holder" class="muted">
                      （{{ [src.holder.name, src.holder.department, src.holder.device].filter(Boolean).join(' / ') }}）
                    </span>
                  </div>
                </template>
                <span v-else class="faint xs">事件未記錄來源 IP</span>
              </div>
            </template>
            <template #cell-lastLockAt="{ row }">
              <span class="mono xs nowrap">{{ fmtTime(asLockRow(row).lastLockAt) }}</span>
            </template>
            <template #cell-ai="{ row }">
              <GButton
                size="sm"
                variant="ghost"
                icon="sparkles"
                :aria-label="`AI 解析帳號 ${asLockRow(row).account}`"
                @click.stop="openAccountAi(asLockRow(row))"
              >
                AI 解析
              </GButton>
            </template>
          </GTable>
        </div>
      </GCard>

      <!-- ==================== C5 & C6:失敗原因甜甜圈 + 失敗來源 IP Top 15 ==================== -->
      <div class="grid grid-2">
        <GCard title="C5 登入失敗原因分布" subtitle="點擊原因區塊下鑽對應登入失敗事件">
          <template #actions>
            <GBadge v-if="rawCoverageLabel" tone="warning" variant="soft">{{ rawCoverageLabel }}</GBadge>
            <GButton size="sm" variant="ghost" icon="table" @click="tableMode.c5 = !tableMode.c5">
              {{ tableMode.c5 ? '看圖表' : '看表格' }}
            </GButton>
          </template>
          <GEmpty v-if="!ins.data.value.failReasons.length" compact title="無登入失敗原因資料" />
          <GTable
            v-else-if="tableMode.c5"
            :columns="c5Cols"
            :rows="c5Rows"
            row-key="reason"
            dense
            clickable
            @row-click="(r) => drillReason(String(r.reason))"
          />
          <GEChart
            v-else
            chart="ad-c5"
            :option="c5Option"
            height="320px"
            ariaLabel="登入失敗原因甜甜圈圖"
            @pick="(p) => drillReason(p.name)"
          />
        </GCard>

        <GCard title="C6 失敗來源 IP Top 15" subtitle="含對照表持有者姓名 / 部門；點擊 IP 下鑽">
          <template #actions>
            <GBadge v-if="rawCoverageLabel" tone="warning" variant="soft">{{ rawCoverageLabel }}</GBadge>
            <GButton size="sm" variant="ghost" icon="table" @click="tableMode.c6 = !tableMode.c6">
              {{ tableMode.c6 ? '看圖表' : '看表格' }}
            </GButton>
          </template>
          <GEmpty v-if="!ins.data.value.topFailSources.length" compact title="無來源 IP 失敗資料" />
          <GTable
            v-else-if="tableMode.c6"
            :columns="c6Cols"
            :rows="c6Rows"
            row-key="ip"
            dense
            clickable
            @row-click="(r) => drillSearch({ ip: String(r.ip), eventId: '4625,4771,4776', excludeNoAccount: true })"
          />
          <GEChart
            v-else
            chart="ad-c6"
            :option="c6Option"
            height="320px"
            ariaLabel="失敗來源 IP Top 15 長條圖"
            @pick="(p) => drillSearch({ ip: (p.data as { ip?: string })?.ip, eventId: '4625,4771,4776', excludeNoAccount: true })"
          />
        </GCard>
      </div>

      <!-- ==================== AC-01:無帳號的驗證失敗 ==================== -->
      <GCard
        v-if="noAccountFails"
        title="無帳號的驗證失敗"
        subtitle="4776 NTLM 驗證、帳號空白,不算登入失敗"
      >
        <template #actions>
          <span class="faint xs">
            共 {{ fmtNum(noAccountFails.total) }} 次 · {{ fmtNum(noAccountFails.sources) }} 個來源工作站
          </span>
          <GBadge v-if="noAccountFails.truncated" tone="warning" variant="soft">
            只列前 {{ fmtNum(noAccountFails.workstations.length) }} 個
          </GBadge>
        </template>
        <GTable
          :columns="noAccCols"
          :rows="noAccRows"
          row-key="_id"
          :page-size="10"
          dense
          :clickable="canSearch"
          @row-click="(r) => { const ws = asNoAccRow(r).workstation?.trim(); if (ws) drillSearch({ eventId: '4776', q: ws }); }"
        >
          <template #cell-workstation="{ row }">
            <button
              v-if="canSearch && asNoAccRow(row).workstation?.trim()"
              type="button"
              class="ad-link mono xs"
              @click.stop="drillSearch({ eventId: '4776', q: asNoAccRow(row).workstation.trim() })"
            >
              {{ asNoAccRow(row).workstation }}
            </button>
            <span v-else class="mono xs muted">{{ asNoAccRow(row).workstation || '—' }}</span>
          </template>
          <template #cell-count="{ row }">
            <strong class="num">{{ fmtNum(asNoAccRow(row).count) }}</strong>
          </template>
          <template #cell-topReason="{ row }">
            <span class="xs">{{ asNoAccRow(row).topReason || '—' }}</span>
          </template>
          <template #cell-lastAt="{ row }">
            <span class="mono xs nowrap">{{ fmtTime(asNoAccRow(row).lastAt) }}</span>
          </template>
          <template #cell-dcs="{ row }">
            <span class="mono xs">{{ (asNoAccRow(row).dcs ?? []).join('、') || '—' }}</span>
          </template>
        </GTable>
      </GCard>

      <!-- ==================== C7 & C8:密碼噴灑散佈圖 + 部門彙總 ==================== -->
      <div class="grid grid-2">
        <GCard title="C7 密碼噴灑偵測" subtitle="X = 失敗帳號數、Y = 失敗次數（每點為一個來源 IP；點擊下鑽）">
          <template #actions>
            <GBadge v-if="rawCoverageLabel" tone="warning" variant="soft">{{ rawCoverageLabel }}</GBadge>
            <GBadge v-if="ins.data.value.sprayTruncated" tone="warning" variant="soft">只列前 200 個來源 IP</GBadge>
            <GButton size="sm" variant="ghost" icon="table" @click="tableMode.c7 = !tableMode.c7">
              {{ tableMode.c7 ? '看圖表' : '看表格' }}
            </GButton>
          </template>
          <GEmpty v-if="!ins.data.value.spray.length" compact title="無來源 IP 散佈資料" />
          <GTable
            v-else-if="tableMode.c7"
            :columns="c7Cols"
            :rows="c7Rows"
            row-key="ip"
            :page-size="10"
            dense
            clickable
            @row-click="(r) => drillSearch({ ip: String(r.ip), eventId: '4625,4771,4776', excludeNoAccount: true })"
          />
          <GEChart
            v-else
            chart="ad-c7"
            :option="c7Option"
            height="320px"
            ariaLabel="密碼噴灑偵測散佈圖"
            @pick="(p) => drillSearch({ ip: (p.data as { ip?: string })?.ip, eventId: '4625,4771,4776', excludeNoAccount: true })"
          />
        </GCard>

        <GCard title="C8 部門彙總" subtitle="依對照表部門分組（已登記部門 / 未登記 / 非工號帳號）">
          <template #actions>
            <GBadge v-if="rawCoverageLabel" tone="warning" variant="soft">{{ rawCoverageLabel }}</GBadge>
            <GBadge v-if="ins.data.value.accountsTruncated" tone="warning" variant="soft">只依前 5,000 個帳號彙總</GBadge>
            <GButton size="sm" variant="ghost" icon="table" @click="tableMode.c8 = !tableMode.c8">
              {{ tableMode.c8 ? '看圖表' : '看表格' }}
            </GButton>
          </template>
          <GEmpty v-if="!ins.data.value.departments.length" compact title="無部門彙總資料" />
          <GTable v-else-if="tableMode.c8" :columns="c8Cols" :rows="c8Rows" row-key="_id" :page-size="10" dense />
          <GEChart v-else chart="ad-c8" :option="c8Option" height="320px" ariaLabel="部門失敗與鎖定彙總長條圖" />
        </GCard>
      </div>

      <!-- ==================== C9:特權群組異動時間軸 ==================== -->
      <GCard title="C9 特權群組異動時間軸" subtitle="特權群組成員異動、稽核清除（1102）與 DSRM 重設（4794）">
        <template #actions>
          <GBadge v-if="rawCoverageLabel" tone="warning" variant="soft">{{ rawCoverageLabel }}</GBadge>
          <GBadge v-if="ins.data.value.privChangesTruncated" tone="warning" variant="soft">只列最新前 200 筆</GBadge>
          <span v-else class="faint xs">共 {{ fmtNum(ins.data.value.privChanges.length) }} 筆</span>
        </template>
        <GEmpty v-if="!ins.data.value.privChanges.length" compact title="此期間無特權異動事件" />
        <ol v-else class="ad-timeline">
          <li v-for="(ev, idx) in ins.data.value.privChanges as AdPrivChange[]" :key="`${ev.time}-${ev.eventId}-${idx}`" class="ad-tl-item">
            <span class="ad-tl-dot" :class="{ 'is-priv': ev.privileged }" aria-hidden="true" />
            <div class="ad-tl-body">
              <div class="ad-tl-head">
                <span class="mono xs muted nowrap">{{ fmtTime(ev.time) }}</span>
                <button
                  v-if="canSearch"
                  type="button"
                  class="ad-link mono xs"
                  @click="drillSearch({ privileged: true, eventId: String(ev.eventId) })"
                >
                  #{{ ev.eventId }}
                </button>
                <span v-else class="mono xs">#{{ ev.eventId }}</span>
                <strong class="small">{{ ev.action || '特權異動' }}</strong>
                <GBadge v-if="ev.privileged" tone="danger" variant="soft">特權群組</GBadge>
                <span class="spacer" />
                <button
                  v-if="ev.computer && canSearch"
                  type="button"
                  class="ad-link mono xs"
                  @click="drillSearch({ privileged: true, computer: ev.computer, eventId: String(ev.eventId) })"
                >
                  {{ ev.computer }}
                </button>
                <span v-else-if="ev.computer" class="mono xs muted">{{ ev.computer }}</span>
              </div>
              <div class="ad-tl-meta xs muted">
                <span v-if="ev.actor">
                  執行者：
                  <button v-if="canSearch" type="button" class="ad-link mono" @click="drillSearch({ privileged: true, account: ev.actor })">{{ ev.actor }}</button>
                  <span v-else class="mono">{{ ev.actor }}</span>
                </span>
                <span v-if="ev.target">
                  對象：
                  <button v-if="canSearch" type="button" class="ad-link mono" @click="drillSearch({ privileged: true, account: ev.target })">{{ ev.target }}</button>
                  <span v-else class="mono">{{ ev.target }}</span>
                </span>
                <span v-if="ev.group">群組：<strong class="mono">{{ ev.group }}</strong></span>
              </div>
            </div>
          </li>
        </ol>
      </GCard>

      <!-- ==================== C10 & C11:帳號生命週期 + 各 DC 事件量 ==================== -->
      <div class="grid grid-2">
        <GCard title="C10 帳號生命週期" subtitle="建立 / 刪除 / 停用 / 啟用 / 重設密碼；點擊柱狀下鑽">
          <template #actions>
            <GBadge v-if="rawCoverageLabel" tone="warning" variant="soft">{{ rawCoverageLabel }}</GBadge>
            <GButton size="sm" variant="ghost" icon="table" @click="tableMode.c10 = !tableMode.c10">
              {{ tableMode.c10 ? '看圖表' : '看表格' }}
            </GButton>
          </template>
          <GEmpty v-if="!ins.data.value.lifecycle.length" compact title="無帳號生命週期事件" />
          <GTable v-else-if="tableMode.c10" :columns="c10Cols" :rows="c10Rows" row-key="t" :page-size="10" dense />
          <GEChart v-else chart="ad-c10" :option="c10Option" height="300px" ariaLabel="帳號生命週期柱狀圖" @pick="onC10Pick" />
        </GCard>

        <GCard title="C11 各 DC 事件量" subtitle="檢視網域控制站負載與收集連續性；點擊柱狀下鑽該 DC">
          <template #actions>
            <GBadge v-if="rawCoverageLabel" tone="warning" variant="soft">{{ rawCoverageLabel }}</GBadge>
            <GButton size="sm" variant="ghost" icon="table" @click="tableMode.c11 = !tableMode.c11">
              {{ tableMode.c11 ? '看圖表' : '看表格' }}
            </GButton>
          </template>
          <div v-if="c11LastEvents.length" class="ad-dc-last xs muted">
            <span v-for="dc in c11LastEvents" :key="dc.computer" class="ad-dc-last__item">
              <strong class="mono">{{ dc.computer }}</strong>
              <span>最後事件：</span>
              <span class="mono">{{ fmtTime(dc.at) }}</span>
            </span>
          </div>
          <GEmpty v-if="!ins.data.value.dcVolume.computers.length" compact title="無 DC 事件量資料" />
          <GTable v-else-if="tableMode.c11" :columns="c11Cols" :rows="c11Rows" row-key="t" :page-size="10" dense />
          <GEChart v-else chart="ad-c11" :option="c11Option" height="300px" ariaLabel="各 DC 事件量堆疊柱狀圖" @pick="onC11Pick" />
        </GCard>
      </div>
    </template>

    <!-- 時段明細抽屜(供 C2 點擊開啟) -->
    <AdSliceDrawer v-model="drawer" :slice="slice" :ongoing="drawerOngoing" :ai-perm="UI.adInsightAi" />

    <!-- AV-3 / AV-4:C3 / C4 帳號 AI 解析對話框 -->
    <AdAccountAiDialog
      v-if="canAi"
      v-model:open="accountAiOpen"
      :account="accountAiTarget.account"
      :owner-name="accountAiTarget.ownerName"
      :owner-dept="accountAiTarget.ownerDept"
      :from="ins.range.value.from"
      :to="ins.range.value.to"
    />
  </div>
</template>

<style scoped>
.ad-dash__bar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 10px 16px;
}
.ad-dash__presets {
  display: inline-flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 10px;
}
.ad-preset-seg {
  display: inline-flex;
  padding: 3px;
  gap: 2px;
  border-radius: var(--radius-sm);
  background: var(--glass-soft);
  border: 1px solid var(--line);
}
.ad-preset-seg__btn {
  height: 26px;
  padding: 0 11px;
  border: 0;
  border-radius: 7px;
  background: transparent;
  font: inherit;
  font-size: var(--fs-xs);
  font-weight: 600;
  color: var(--text-2);
  cursor: pointer;
}
.ad-preset-seg__btn.active {
  color: var(--text);
  background: var(--glass-strong);
  box-shadow: var(--shadow-sm);
}
.ad-dash__custom {
  margin-top: 10px;
  padding-top: 10px;
  border-top: 1px solid var(--line);
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px 10px;
}
.ad-date-input {
  height: 30px;
  padding: 0 10px;
  border-radius: var(--radius-xs);
  border: 1px solid var(--field-border);
  background: var(--field);
  color: var(--text);
  font: inherit;
  font-size: var(--fs-sm);
  color-scheme: inherit;
}
.ad-dash__err-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
}

/* C1 指標卡 6 欄響應式格線 */
.ad-kpi-grid {
  display: grid;
  grid-template-columns: repeat(6, minmax(0, 1fr));
  gap: 12px;
}
@media (max-width: 1280px) {
  .ad-kpi-grid {
    grid-template-columns: repeat(3, minmax(0, 1fr));
  }
}
@media (max-width: 680px) {
  .ad-kpi-grid {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
}
@media (max-width: 440px) {
  .ad-kpi-grid {
    grid-template-columns: minmax(0, 1fr);
  }
}

.ad-kpi-card {
  text-align: left;
  padding: 14px 16px;
  color: var(--text);
  font: inherit;
  display: flex;
  flex-direction: column;
  gap: 6px;
  border: 1px solid var(--line);
  border-radius: var(--radius-md);
  transition:
    transform var(--dur) var(--ease),
    background var(--dur) var(--ease);
}
.ad-kpi-card.is-clickable {
  cursor: pointer;
}
.ad-kpi-card.is-clickable:hover {
  transform: translateY(-2px);
  background: var(--glass-hover);
}
.ad-kpi-card__top {
  display: flex;
  align-items: center;
  gap: 6px;
  color: var(--text-2);
}
.ad-kpi-card__lbl {
  font-size: var(--fs-xs);
  font-weight: 700;
}
.ad-kpi-card__val {
  font-size: var(--fs-2xl);
  font-weight: 800;
  line-height: 1.15;
}
.ad-kpi-card__denom {
  font-size: var(--fs-sm);
  font-weight: 600;
  color: var(--text-3);
}
.ad-kpi-card__foot {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 5px;
  min-height: 20px;
}
.ad-kpi-card__delta {
  padding: 1px 6px;
  border-radius: 999px;
  font-size: 11px;
  font-weight: 700;
}
.ad-kpi-card__delta.is-up {
  color: color-mix(in srgb, var(--c-danger) 70%, var(--text));
  background: color-mix(in srgb, var(--c-danger) 15%, transparent);
}
.ad-kpi-card__delta.is-down {
  color: color-mix(in srgb, var(--c-success) 70%, var(--text));
  background: color-mix(in srgb, var(--c-success) 15%, transparent);
}
.ad-kpi-card__delta.is-flat {
  color: var(--text-2);
  background: var(--glass-soft);
}
.ad-kpi-card__prev {
  font-size: 11px;
  color: var(--text-3);
}

.ad-person {
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.ad-c3-legend {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 12px;
  font-size: var(--fs-xs);
  color: var(--text-2);
}
.ad-c3-legend__item {
  display: inline-flex;
  align-items: center;
  gap: 6px;
}
.ad-c3-legend__swatch {
  display: inline-block;
  width: 12px;
  height: 12px;
  border-radius: 3px;
}
.ad-c3-legend__swatch.is-primary {
  background: var(--chart-1, #0369a1);
}
.ad-c3-legend__swatch.is-warning {
  background: var(--c-warning, #e0901a);
}
.ad-c3-legend__swatch.is-danger {
  background: var(--c-danger, #e0483e);
}
.ad-dc-last {
  display: flex;
  flex-wrap: wrap;
  gap: 6px 14px;
  margin-bottom: 10px;
}
.ad-dc-last__item {
  display: inline-flex;
  align-items: center;
  gap: 4px;
}
.ad-src-list {
  display: flex;
  flex-direction: column;
  gap: 3px;
}
.ad-src-item {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px;
}
.ad-lock-cell {
  display: inline-flex;
  align-items: center;
  justify-content: flex-end;
  gap: 6px;
}
.ad-rel-wrap.is-prominent {
  display: inline-flex;
  border-radius: 999px;
  box-shadow: 0 0 0 2px color-mix(in srgb, var(--c-danger) 28%, transparent);
}
.ad-link {
  border: 0;
  padding: 0;
  background: transparent;
  color: var(--c-primary-text);
  font: inherit;
  cursor: pointer;
  text-decoration: underline;
  text-underline-offset: 2px;
}
.strong {
  font-weight: 650;
}

/* C9 特權異動時間軸 */
.ad-timeline {
  list-style: none;
  margin: 0;
  padding: 4px 0 0 12px;
  border-left: 2px solid var(--line-strong);
  display: flex;
  flex-direction: column;
  gap: 10px;
  max-height: 360px;
  overflow-y: auto;
}
.ad-tl-item {
  position: relative;
  padding-left: 14px;
}
.ad-tl-dot {
  position: absolute;
  left: -19px;
  top: 6px;
  width: 10px;
  height: 10px;
  border-radius: 50%;
  background: var(--c-info);
  border: 2px solid var(--bg);
}
.ad-tl-dot.is-priv {
  background: var(--c-danger);
}
.ad-tl-body {
  padding: 8px 12px;
  border-radius: var(--radius-sm);
  background: var(--glass-soft);
  border: 1px solid var(--line);
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.ad-tl-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}
.ad-tl-meta {
  display: flex;
  flex-wrap: wrap;
  gap: 6px 14px;
}

@media (prefers-reduced-motion: reduce) {
  .ad-kpi-card {
    transition: none;
  }
  .ad-kpi-card.is-clickable:hover {
    transform: none;
  }
}
</style>
