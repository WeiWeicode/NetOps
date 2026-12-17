<script setup lang="ts">
/**
 * 群暉 NAS 分析儀表板（/nas/findings；原 NAS 發現升級為 4 頁籤儀表板）：
 *   - 頁籤 A（預設）：檔案操作（趨勢、Top 10 帳號 / 部門 / 共用資料夾）
 *   - 頁籤 B：勒索軟體監看（改副檔名趨勢與比例、區分暫存檔互換與其他改副檔名、Top 10 副檔名 / 帳號、NF-1/NF-2 發現）
 *   - 頁籤 C：存取與登入（共用資料夾存取、來源 IP 對照、登入失敗、外部網域帳號）
 *   - 頁籤 D：發現與接收品質（發現依規則 / 嚴重度分布、每小時接收量、主機丟棄警示與接收狀態、原完整發現清單、30 條規則目錄、證據抽屜、AI 分析與開事件單）
 */
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { fmtNum, fmtTime } from '@/api/format';
import { ApiError, can, describeError } from '@/api/gateway';
import type { IncidentCategory, IncidentSeverity, MarkEvidenceDraft } from '@/api/incident';
import {
  escapeBidiChars,
  formatNasFileSize,
  formatNasMovePath,
  formatStaleClock,
  NAS_CATEGORY_LABELS,
  NAS_RULE_STATUS_STYLE,
  NAS_SEVERITY_META,
  nasApi,
  splitNasNotices,
  sumNasGlobalLogDropped,
  type NasFindingDetailResponse,
  type NasFindingItem,
  type NasFindingsResponse,
  type NasInsightResponse,
  type NasRuleCatalogEntry,
} from '@/api/nas';
import { API, NETOPS, UI } from '@/api/perms';
import AiExplainPanel from '@/components/AiExplainPanel.vue';
import MarkDialog from '@/components/incident/MarkDialog.vue';
import GEChart from '@/ui/charts/GEChart.vue';
import type { Column } from '@/ui/components/GTable.vue';
import NasCorrelationBadges from './NasCorrelationBadges.vue';
import NasInsightAccessTab from './NasInsightAccessTab.vue';
import NasInsightFilesTab from './NasInsightFilesTab.vue';
import NasInsightRansomwareTab from './NasInsightRansomwareTab.vue';

type DashboardTab = 'files' | 'ransomware' | 'access' | 'quality';
type RangeMode = '24' | '72' | '168' | 'custom';

const VALID_TABS: readonly DashboardTab[] = ['files', 'ransomware', 'access', 'quality'];

const route = useRoute();
const router = useRouter();

function initialTab(): DashboardTab {
  const q = typeof route.query.tab === 'string' ? route.query.tab : '';
  return (VALID_TABS as readonly string[]).includes(q) ? (q as DashboardTab) : 'files';
}

const activeTab = ref<DashboardTab>(initialTab());

// 時間區間（預設 24 小時；隨時顯示目前區間、可一鍵清除自訂區間）
const rangeMode = ref<RangeMode>('24');
const customFromInput = ref('');
const customToInput = ref('');
const appliedCustomFrom = ref('');
const appliedCustomTo = ref('');
const rangeError = ref('');

const rangeOptions = [
  { value: '24', label: '最近 24 小時' },
  { value: '72', label: '最近 3 天' },
  { value: '168', label: '最近 7 天' },
  { value: 'custom', label: '自訂區間' },
];

// 分析儀表板資料（依頁籤快取於記憶體，變更時間區間時清空重載）
const insightLoading = ref(false);
const insightError = ref('');
const insightData = ref<NasInsightResponse | null>(null);

// 原發現清單與篩選
const severityFilter = ref<string>('');
const categoryFilter = ref<string>('');
const includeInfo = ref(true);
const showCatalog = ref(true);
const findingsLoading = ref(false);
const findingsError = ref('');
const data = ref<NasFindingsResponse | null>(null);

// 頁首 AI 摘要對話框
const aiInsightOpen = ref(false);

// 證據抽屜
const drawerOpen = ref(false);
const drawerLoading = ref(false);
const drawerError = ref('');
const drawerWindowChanged = ref(false);
const selectedFinding = ref<NasFindingItem | null>(null);
const detail = ref<NasFindingDetailResponse | null>(null);

// 事件單對話框
const markOpen = ref(false);
const markDraft = ref<MarkEvidenceDraft | null>(null);

// 單筆發現 AI 分析
const showAi = ref(false);

const canIncident = computed(() => can(UI.nasFindingsIncident) && can(API.incidentWrite));
const canAi = computed(() => can(UI.nasOverviewAi));
const canEventsPage = computed(() => can(NETOPS.nasEvents));

const isCustomApplied = computed(() => rangeMode.value === 'custom' && Boolean(appliedCustomFrom.value && appliedCustomTo.value));

const activeRangeQuery = computed<{ hours?: number; from?: string; to?: string }>(() => {
  if (isCustomApplied.value) {
    return { from: appliedCustomFrom.value, to: appliedCustomTo.value };
  }
  const h = rangeMode.value === 'custom' ? 24 : Number(rangeMode.value) || 24;
  return { hours: h };
});

const activeFromIso = computed(() => insightData.value?.from ?? data.value?.from ?? appliedCustomFrom.value ?? '');
const activeToIso = computed(() => insightData.value?.to ?? data.value?.to ?? appliedCustomTo.value ?? '');

const activeRangeText = computed(() => {
  if (activeFromIso.value && activeToIso.value) {
    return `${fmtTime(activeFromIso.value)} ～ ${fmtTime(activeToIso.value)}`;
  }
  const h = activeRangeQuery.value.hours ?? 24;
  return h === 24 ? '最近 24 小時' : `最近 ${Math.round(h / 24)} 天`;
});

const aiInsightInput = computed(() => ({
  kind: 'nas-insight' as const,
  params: activeRangeQuery.value,
}));

const aiFindingInput = computed(() => {
  if (!selectedFinding.value) return null;
  return {
    kind: 'nas-finding' as const,
    params: {
      key: selectedFinding.value.key,
      ...activeRangeQuery.value,
    },
  };
});

const nf12Findings = computed(() => (data.value?.items ?? []).filter((f) => f.rule === 'NF-1' || f.rule === 'NF-2'));

const sevOptions = [
  { value: '', label: '全部嚴重度' },
  { value: 'critical', label: '嚴重 (critical)' },
  { value: 'high', label: '高 (high)' },
  { value: 'medium', label: '中 (medium)' },
  { value: 'low', label: '低 (low)' },
  { value: 'info', label: '資訊 (info)' },
];

const catOptions = [
  { value: '', label: '全部類別' },
  { value: 'auth', label: '驗證與連線' },
  { value: 'file', label: '檔案操作' },
  { value: 'config', label: '組態異動' },
  { value: 'backup', label: '備份與系統' },
];

const findingCols: Column[] = [
  { key: 'severity', label: '嚴重度', width: '85px' },
  { key: 'rule', label: '規則', width: '80px', mono: true },
  { key: 'title', label: '發現與摘要' },
  { key: 'subject', label: '主體', width: '160px', mono: true },
  { key: 'count', label: '次數 / 門檻', width: '110px', align: 'right', mono: true },
  { key: 'correlation', label: '關聯 / 狀態' },
  { key: 'lastAt', label: '最後時間', width: '160px', mono: true },
];

const catalogCols: Column[] = [
  { key: 'code', label: '代碼', width: '80px', mono: true },
  { key: 'category', label: '類別', width: '105px' },
  { key: 'title', label: '規則名稱', width: '210px' },
  { key: 'statusLabel', label: '目前狀態', width: '200px' },
  { key: 'currentThreshold', label: '門檻', width: '75px', align: 'right', mono: true },
  { key: 'note', label: '說明' },
];

const evCols: Column[] = [
  { key: 'time', label: '時間', width: '160px', mono: true },
  { key: 'action', label: '動作', width: '105px', mono: true },
  { key: 'account', label: '帳號', mono: true },
  { key: 'srcIp', label: '來源 IP', width: '120px', mono: true },
  { key: 'target', label: '對象' },
  { key: 'result', label: '結果', width: '80px' },
];

const foCols: Column[] = [
  { key: 'time', label: '時間', width: '160px', mono: true },
  { key: 'action', label: '動作', width: '85px', mono: true },
  { key: 'share', label: '共用資料夾', width: '110px' },
  { key: 'path', label: '路徑（搬移 / 改名：原 → 新）' },
  { key: 'fileSizeBytes', label: '大小', width: '85px', align: 'right', mono: true },
];

const hostCols: Column[] = [
  { key: 'host', label: 'NAS 主機', mono: true },
  { key: 'lastReceivedAt', label: '最後收到時間', mono: true },
  { key: 'silentMinutes', label: '靜默狀態' },
  { key: 'backpressure', label: '背壓狀態' },
  { key: 'received', label: '累計接收', align: 'right', mono: true },
  { key: 'dropped', label: '主機丟棄', align: 'right', mono: true },
  { key: 'rateLimited', label: '限速丟棄', align: 'right', mono: true },
];

const insightNotices = computed(() => {
  if (!insightData.value) return { incomplete: false, warnings: [] as string[], hints: [] as string[] };
  return splitNasNotices(insightData.value);
});

const listNotices = computed(() => {
  if (!data.value) return { incomplete: false, warnings: [] as string[], hints: [] as string[] };
  return splitNasNotices(data.value);
});

const detailNotices = computed(() => {
  if (!detail.value) return { incomplete: false, warnings: [] as string[], hints: [] as string[] };
  return splitNasNotices(detail.value);
});

const qualityBlock = computed(() => insightData.value?.quality ?? null);

const globalLogDroppedTotal = computed(() => {
  const rs = qualityBlock.value?.receiveStatus;
  if (!rs) return 0;
  return sumNasGlobalLogDropped(rs.globalDropped);
});

const tlsErrorTotal = computed(() => {
  const rs = qualityBlock.value?.receiveStatus;
  if (!rs) return 0;
  return rs.tlsErrorTotal ?? rs.globalDropped?.tlsError ?? 0;
});

const sevChartOption = computed(() => {
  const s = qualityBlock.value?.findingsSummary.bySeverity ?? data.value?.summary.bySeverity;
  if (!s) return null;
  return {
    tooltip: { trigger: 'axis', axisPointer: { type: 'shadow' } },
    grid: { left: 48, right: 20, top: 16, bottom: 28 },
    xAxis: { type: 'category', data: ['嚴重', '高', '中', '低', '資訊'] },
    yAxis: { type: 'value', minInterval: 1 },
    series: [{ name: '發現數', type: 'bar', data: [s.critical, s.high, s.medium, s.low, s.info] }],
  };
});

const ruleChartOption = computed(() => {
  const rows = [...(qualityBlock.value?.findingsSummary.byRule ?? [])].slice(0, 10).reverse();
  if (!rows.length) return null;
  return {
    tooltip: { trigger: 'axis', axisPointer: { type: 'shadow' } },
    grid: { left: 90, right: 24, top: 12, bottom: 24 },
    xAxis: { type: 'value', minInterval: 1 },
    yAxis: { type: 'category', data: rows.map((r) => r.rule) },
    series: [{ name: '發現數', type: 'bar', data: rows.map((r) => r.count) }],
  };
});

const hourlyChartOption = computed(() => {
  const pts = qualityBlock.value?.hourlyVolume ?? [];
  if (!pts.length) return null;
  const xs = pts.map((p) => p.t.slice(5, 16).replace('T', ' '));
  return {
    tooltip: { trigger: 'axis' },
    legend: { bottom: 0 },
    grid: { left: 52, right: 20, top: 20, bottom: 42 },
    xAxis: { type: 'category', data: xs },
    yAxis: { type: 'value', minInterval: 1 },
    series: [
      { name: '驗證 / 系統事件', type: 'line', smooth: false, data: pts.map((p) => p.totalEvents) },
      { name: '檔案操作', type: 'bar', data: pts.map((p) => p.fileTotal) },
    ],
  };
});

let insCtl: AbortController | null = null;
let findCtl: AbortController | null = null;
let detCtl: AbortController | null = null;

function toIsoWithTaipeiOffset(localValue: string): string | null {
  if (!localValue) return null;
  const normalized = localValue.length === 16 ? `${localValue}:00+08:00` : `${localValue}+08:00`;
  const ms = Date.parse(normalized);
  return Number.isNaN(ms) ? null : normalized;
}

function applyCustomRange() {
  rangeError.value = '';
  const fromIso = toIsoWithTaipeiOffset(customFromInput.value);
  const toIso = toIsoWithTaipeiOffset(customToInput.value);
  if (!fromIso || !toIso) {
    rangeError.value = '請選擇完整的開始與結束時間';
    return;
  }
  if (Date.parse(toIso) <= Date.parse(fromIso)) {
    rangeError.value = '結束時間必須晚於開始時間';
    return;
  }
  appliedCustomFrom.value = fromIso;
  appliedCustomTo.value = toIso;
  void refreshAll();
}

function clearCustomRange() {
  rangeMode.value = '24';
  customFromInput.value = '';
  customToInput.value = '';
  appliedCustomFrom.value = '';
  appliedCustomTo.value = '';
  rangeError.value = '';
}

async function loadInsight(tab: DashboardTab) {
  insCtl?.abort();
  insCtl = new AbortController();
  insightLoading.value = true;
  insightError.value = '';
  try {
    const res = await nasApi.insight({ ...activeRangeQuery.value, tab }, insCtl.signal);
    insightData.value = {
      ...(insightData.value ?? res),
      ...res,
      files: res.files ?? insightData.value?.files,
      ransomware: res.ransomware ?? insightData.value?.ransomware,
      access: res.access ?? insightData.value?.access,
      quality: res.quality ?? insightData.value?.quality,
    };
  } catch (e) {
    if ((e as Error)?.name === 'AbortError') return;
    insightError.value = describeError(e);
  } finally {
    insightLoading.value = false;
  }
}

async function loadFindings() {
  findCtl?.abort();
  findCtl = new AbortController();
  findingsLoading.value = true;
  findingsError.value = '';
  try {
    data.value = await nasApi.findings(
      {
        ...activeRangeQuery.value,
        severity: severityFilter.value || undefined,
        category: categoryFilter.value || undefined,
        includeInfo: includeInfo.value,
      },
      findCtl.signal,
    );
  } catch (e) {
    if ((e as Error)?.name === 'AbortError') return;
    findingsError.value = describeError(e);
  } finally {
    findingsLoading.value = false;
  }
}

async function refreshAll() {
  insightData.value = null;
  const tasks: Promise<unknown>[] = [loadInsight(activeTab.value)];
  if (activeTab.value === 'quality' || activeTab.value === 'ransomware') {
    tasks.push(loadFindings());
  }
  await Promise.all(tasks);
}

function selectTab(tab: DashboardTab) {
  activeTab.value = tab;
  if (!insightData.value?.[tab]) {
    void loadInsight(tab);
  }
  if ((tab === 'quality' || tab === 'ransomware') && !data.value) {
    void loadFindings();
  }
}

async function openFinding(item: NasFindingItem) {
  selectedFinding.value = item;
  detail.value = null;
  drawerError.value = '';
  drawerWindowChanged.value = false;
  showAi.value = false;
  drawerOpen.value = true;
  drawerLoading.value = true;
  detCtl?.abort();
  detCtl = new AbortController();
  try {
    detail.value = await nasApi.findingDetail(item.key, activeRangeQuery.value, detCtl.signal);
  } catch (e) {
    if ((e as Error)?.name === 'AbortError') return;
    if (e instanceof ApiError && (e.status === 404 || e.code === 'NETOPS_NAS_FINDING_NOT_FOUND')) {
      drawerWindowChanged.value = true;
    } else {
      drawerError.value = describeError(e);
    }
  } finally {
    drawerLoading.value = false;
  }
}

function refreshFromDrawer() {
  drawerOpen.value = false;
  drawerWindowChanged.value = false;
  void loadFindings();
}

function mapIncidentCategory(f: NasFindingItem): IncidentCategory {
  if (f.rule === 'NA-1' || f.rule === 'NA-2' || f.rule === 'NA-3') return 'bruteforce';
  if (f.rule === 'NA-5') return 'lockout';
  if (f.category === 'config') return 'privilege';
  if (f.category === 'file') return 'threat';
  return 'other';
}

function mapIncidentSeverity(sev: string): IncidentSeverity {
  if (sev === 'critical' || sev === 'high' || sev === 'medium' || sev === 'low') return sev;
  return 'low';
}

function openMarkIncident(f: NasFindingItem) {
  const sanitizedEvidence: Record<string, unknown> = {
    key: f.key,
    rule: f.rule,
    ruleId: f.ruleId,
    title: f.title,
    severity: f.severity,
    subjectType: f.subjectType,
    subject: f.subject,
    host: f.host,
    account: f.account,
    srcIp: f.srcIp,
    share: f.share,
    count: f.count,
    threshold: f.threshold,
    window: f.window,
    firstAt: f.firstAt,
    lastAt: f.lastAt,
    summary: f.summary,
    dataComplete: f.dataComplete,
    evidenceSummary: f.evidenceSummary,
    ...(f.correlation ? { correlation: f.correlation } : {}),
  };
  markDraft.value = {
    source: 'nas',
    kind: 'finding',
    summary: `[${f.rule}] ${f.title}（${f.subject}，${f.count} 次）`,
    defaultTitle: `NAS 異常：${f.title}（${f.subject}）`,
    defaultSeverity: mapIncidentSeverity(f.severity),
    defaultCategory: mapIncidentCategory(f),
    eventFrom: f.firstAt,
    eventTo: f.lastAt,
    link: `/nas/findings?tab=quality`,
    lookupKey: f.account
      ? { type: 'account', value: f.account }
      : f.srcIp
        ? { type: 'ip', value: f.srcIp }
        : f.host
          ? { type: 'host', value: f.host }
          : null,
    data: sanitizedEvidence,
  };
  markOpen.value = true;
}

function drillToEvents(q: Record<string, string | undefined>) {
  if (!canEventsPage.value) return;
  const cleaned: Record<string, string> = {};
  for (const [k, v] of Object.entries(q)) {
    if (v) cleaned[k] = v;
  }
  void router.push({ path: '/nas/events', query: cleaned });
}

function jumpEvents(f: NasFindingItem) {
  drillToEvents({
    tab: f.category === 'file' ? 'file-ops' : 'events',
    from: f.firstAt,
    to: f.lastAt,
    account: f.account || undefined,
    ip: f.srcIp || undefined,
  });
}

function ruleStyleOf(r: NasRuleCatalogEntry) {
  return NAS_RULE_STATUS_STYLE[r.effectiveStatus] ?? NAS_RULE_STATUS_STYLE.disabled;
}

watch(rangeMode, (next) => {
  rangeError.value = '';
  if (next !== 'custom') {
    appliedCustomFrom.value = '';
    appliedCustomTo.value = '';
    void refreshAll();
  }
});

watch([severityFilter, categoryFilter, includeInfo], () => {
  if (activeTab.value === 'quality' || data.value) {
    void loadFindings();
  }
});

watch(
  () => route.query.tab,
  (q) => {
    if (typeof q === 'string' && (VALID_TABS as readonly string[]).includes(q)) {
      selectTab(q as DashboardTab);
    }
  },
);

onMounted(() => void refreshAll());
onBeforeUnmount(() => {
  insCtl?.abort();
  findCtl?.abort();
  detCtl?.abort();
});
</script>

<template>
  <div class="nas-page">
    <!-- 共通時間區間與操作列 -->
    <div class="nas-toolbar">
      <GSegmented v-model="rangeMode" :options="rangeOptions" size="sm" />
      <div class="spacer" />
      <GButton v-if="canAi" size="sm" variant="primary" icon="sparkles" @click="aiInsightOpen = true">AI 摘要</GButton>
      <GButton size="sm" variant="ghost" icon="refresh" :loading="insightLoading || findingsLoading" @click="refreshAll">重新整理</GButton>
    </div>

    <!-- 自訂區間輸入列 -->
    <div v-if="rangeMode === 'custom'" class="nas-custom-range glass">
      <label class="range-field">
        <span class="xs muted">開始時間</span>
        <input v-model="customFromInput" type="datetime-local" class="range-input" aria-label="開始時間" />
      </label>
      <label class="range-field">
        <span class="xs muted">結束時間</span>
        <input v-model="customToInput" type="datetime-local" class="range-input" aria-label="結束時間" />
      </label>
      <GButton size="sm" variant="primary" @click="applyCustomRange">套用區間</GButton>
      <GButton size="sm" variant="ghost" @click="clearCustomRange">清除區間</GButton>
      <span v-if="rangeError" class="xs danger-text">{{ rangeError }}</span>
    </div>

    <!-- 目前查詢區間隨時可見、可清除 -->
    <div class="nas-active-range" data-testid="nas-active-range">
      <GBadge tone="info" icon="clock">目前區間：{{ activeRangeText }}</GBadge>
      <GButton v-if="isCustomApplied || rangeMode !== '24'" size="sm" variant="ghost" @click="clearCustomRange">
        清除 / 重設為 24 小時
      </GButton>
    </div>

    <!-- 4 頁籤導覽（第一個頁籤「檔案操作」為預設） -->
    <nav class="nas-tabs glass" role="tablist" aria-label="群暉 NAS 分析儀表板分頁">
      <button
        type="button"
        role="tab"
        class="nas-tabs__tab"
        :class="{ active: activeTab === 'files' }"
        :aria-selected="activeTab === 'files'"
        @click="selectTab('files')"
      >
        <GIcon name="folder" :size="16" />
        <span>檔案操作</span>
      </button>
      <button
        type="button"
        role="tab"
        class="nas-tabs__tab"
        :class="{ active: activeTab === 'ransomware' }"
        :aria-selected="activeTab === 'ransomware'"
        @click="selectTab('ransomware')"
      >
        <GIcon name="shield-alert" :size="16" />
        <span>勒索軟體監看</span>
      </button>
      <button
        type="button"
        role="tab"
        class="nas-tabs__tab"
        :class="{ active: activeTab === 'access' }"
        :aria-selected="activeTab === 'access'"
        @click="selectTab('access')"
      >
        <GIcon name="users" :size="16" />
        <span>存取與登入</span>
      </button>
      <button
        type="button"
        role="tab"
        class="nas-tabs__tab"
        :class="{ active: activeTab === 'quality' }"
        :aria-selected="activeTab === 'quality'"
        @click="selectTab('quality')"
      >
        <GIcon name="activity" :size="16" />
        <span>發現與接收品質</span>
        <GBadge v-if="qualityBlock?.receiveStatus.hasHostDropWarning" tone="warning" size="sm">丟棄</GBadge>
      </button>
    </nav>

    <GAlert v-if="insightError" tone="danger">{{ insightError }}</GAlert>
    <GAlert v-if="insightNotices.incomplete" tone="warning" title="資料不完整">
      <ul class="nas-ul">
        <li v-for="w in insightNotices.warnings" :key="w">{{ w }}</li>
      </ul>
    </GAlert>

    <!-- 頁籤 A：檔案操作 -->
    <NasInsightFilesTab
      v-if="activeTab === 'files'"
      :data="insightData?.files ?? null"
      :loading="insightLoading"
      :from="activeFromIso"
      :to="activeToIso"
      @drill="drillToEvents"
    />

    <!-- 頁籤 B：勒索軟體監看 -->
    <NasInsightRansomwareTab
      v-else-if="activeTab === 'ransomware'"
      :data="insightData?.ransomware ?? null"
      :nf12-findings="nf12Findings"
      :loading="insightLoading || findingsLoading"
      :from="activeFromIso"
      :to="activeToIso"
      @drill="drillToEvents"
      @open-finding="openFinding"
    />

    <!-- 頁籤 C：存取與登入 -->
    <NasInsightAccessTab
      v-else-if="activeTab === 'access'"
      :data="insightData?.access ?? null"
      :loading="insightLoading"
      :from="activeFromIso"
      :to="activeToIso"
      @drill="drillToEvents"
    />

    <!-- 頁籤 D：發現與接收品質（保留原發現頁全部功能 + 分布圖 + 接收量與主機丟棄警示） -->
    <div v-else class="nas-quality-tab">
      <GAlert v-if="findingsError" tone="danger">{{ findingsError }}</GAlert>

      <!-- 主機層級丟棄 > 0 強制警示（僅顯示累計值與最後丟棄時間，不畫假趨勢線） -->
      <GAlert
        v-if="qualityBlock?.receiveStatus.hasHostDropWarning"
        tone="warning"
        title="偵測到 NAS 主機層級日誌丟棄"
      >
        累計主機丟棄 {{ fmtNum(qualityBlock.receiveStatus.hostDroppedTotal) }} 筆（其中限速丟棄
        {{ fmtNum(qualityBlock.receiveStatus.hostRateLimitedTotal) }} 筆<template
          v-if="(qualityBlock.receiveStatus.hostBackpressureTimeoutTotal ?? 0) > 0"
        >、背壓逾時丟棄 {{ fmtNum(qualityBlock.receiveStatus.hostBackpressureTimeoutTotal ?? 0) }} 筆</template>）、全域丟棄
        {{ fmtNum(globalLogDroppedTotal) }} 筆
        <template v-if="qualityBlock.receiveStatus.globalDropped.lastDroppedAt">
          （最後全域丟棄時間：{{ fmtTime(qualityBlock.receiveStatus.globalDropped.lastDroppedAt) }}）
        </template>
        ；此期間統計與發現門檻可能因日誌遺漏而偏低。
      </GAlert>

      <!-- 發現分布圖（依嚴重度 / 依規則） -->
      <div class="nas-two-col">
        <GCard title="發現依嚴重度分布" icon="shield-alert">
          <GEChart
            v-if="sevChartOption"
            chart="nas-quality-severity"
            :option="sevChartOption"
            height="220px"
            ariaLabel="發現依嚴重度分布圖"
          />
          <GEmpty v-else title="尚無嚴重度分布資料" />
        </GCard>
        <GCard title="發現依規則分布" icon="list">
          <GEChart
            v-if="ruleChartOption"
            chart="nas-quality-rules"
            :option="ruleChartOption"
            height="220px"
            ariaLabel="發現依規則分布圖"
          />
          <GEmpty v-else title="此期間無觸發規則" />
        </GCard>
      </div>

      <!-- 每小時接收量趨勢 -->
      <GCard title="每小時收到事件數與檔案操作筆數" icon="activity">
        <GEChart
          v-if="hourlyChartOption"
          chart="nas-quality-hourly"
          :option="hourlyChartOption"
          height="240px"
          ariaLabel="每小時接收事件數與檔案操作筆數圖"
        />
        <GEmpty v-else title="此期間尚無每小時接收量紀錄" />
      </GCard>

      <!-- 目前接收狀態（累計值，無時間序列） -->
      <GCard
        v-if="qualityBlock?.receiveStatus"
        data-testid="nas-receive-status-card"
        title="目前接收品質與累計丟棄狀態"
        icon="server"
        :tone="qualityBlock.receiveStatus.hasHostDropWarning || qualityBlock.receiveStatus.ingest.lagAlert ? 'warning' : 'primary'"
      >
        <template #actions>
          <GBadge :tone="qualityBlock.receiveStatus.hasHostDropWarning ? 'warning' : 'success'">
            主機丟棄：{{ fmtNum(qualityBlock.receiveStatus.hostDroppedTotal) }}
          </GBadge>
          <GBadge :tone="globalLogDroppedTotal > 0 ? 'warning' : 'neutral'" data-testid="nas-findings-global-dropped">
            全域丟棄：{{ fmtNum(globalLogDroppedTotal) }}
          </GBadge>
          <GBadge v-if="tlsErrorTotal > 0" tone="warning" data-testid="nas-findings-tls-error">
            連線錯誤（TLS）：{{ fmtNum(tlsErrorTotal) }}
          </GBadge>
          <GBadge :tone="qualityBlock.receiveStatus.ingest.lagAlert ? 'warning' : 'success'">
            寫入延遲：{{ qualityBlock.receiveStatus.ingest.maxOldestAgeMs }} ms
          </GBadge>
        </template>
        <GTable
          :columns="hostCols"
          :rows="qualityBlock.receiveStatus.hosts"
          row-key="host"
          :page-size="0"
          dense
          empty-title="尚無 NAS 主機狀態資料"
        >
          <template #cell-lastReceivedAt="{ row }"><span class="mono">{{ fmtTime(row.lastReceivedAt) }}</span></template>
          <template #cell-silentMinutes="{ row }">
            <GBadge v-if="row.silentAlert" tone="danger" icon="alert">靜默 {{ row.silentMinutes }} 分</GBadge>
            <GBadge v-else-if="row.silentMinutes !== null" tone="success">正常（{{ row.silentMinutes }} 分前）</GBadge>
            <span v-else class="muted">—</span>
          </template>
          <template #cell-backpressure="{ row }">
            <GBadge v-if="row.paused" tone="warning" icon="clock">暫停中（累計 {{ row.pausedSeconds ?? 0 }} 秒）</GBadge>
            <GBadge v-else-if="(row.pausedSeconds ?? 0) > 0" tone="info">曾背壓 {{ row.pausedSeconds }} 秒</GBadge>
            <span v-else class="muted">正常</span>
          </template>
          <template #cell-received="{ row }">{{ fmtNum(row.received) }}</template>
          <template #cell-dropped="{ row }">
            <GBadge v-if="row.dropped > 0" tone="warning">{{ fmtNum(row.dropped) }}</GBadge>
            <span v-else>0</span>
          </template>
          <template #cell-rateLimited="{ row }">
            <GBadge v-if="row.rateLimited > 0" tone="warning">{{ fmtNum(row.rateLimited) }}</GBadge>
            <span v-else>0</span>
          </template>
        </GTable>
        <div class="nas-meta-row xs muted">
          <span>寫入狀態：{{ qualityBlock.receiveStatus.ingest.state }}</span>
          <span>最後全域丟棄時間：{{ fmtTime(qualityBlock.receiveStatus.globalDropped.lastDroppedAt) }}</span>
          <span>說明：丟棄數為接收端累計值，無時間序列。</span>
        </div>
      </GCard>

      <!-- 原發現頁篩選列與提示（100% 保留既有功能） -->
      <div class="nas-toolbar">
        <GSelect v-model="severityFilter" :options="sevOptions" aria-label="嚴重度" />
        <GSelect v-model="categoryFilter" :options="catOptions" aria-label="類別" />
        <GCheckbox v-model="includeInfo" label="顯示資訊層級 (info)" />
      </div>

      <GAlert v-if="data?.stale" tone="warning" title="規則計算逾時（快取回退）">
        顯示的是 {{ formatStaleClock(data.generatedAt) }} 計算的結果，資料可能非最新。
      </GAlert>

      <GAlert v-if="listNotices.incomplete" tone="warning" title="資料不完整">
        <ul class="nas-ul">
          <li v-for="w in listNotices.warnings" :key="w">{{ w }}</li>
        </ul>
      </GAlert>

      <GAlert v-for="h in listNotices.hints" :key="h" tone="info">{{ h }}</GAlert>

      <!-- 安全偵測發現清單 -->
      <GCard
        title="安全偵測發現"
        icon="shield-alert"
        :subtitle="data ? `共 ${fmtNum(data.summary.total)} 筆（嚴重 ${data.summary.bySeverity.critical} / 高 ${data.summary.bySeverity.high} / 中 ${data.summary.bySeverity.medium}）` : ''"
      >
        <GTable
          data-testid="nas-findings-table"
          :columns="findingCols"
          :rows="data?.items ?? []"
          row-key="key"
          :loading="findingsLoading"
          :page-size="25"
          clickable
          empty-title="此期間無偵測發現"
          empty-description="請同時確認下方 32 條規則狀態（未設定清單、不收集、停用或待樣本規則不會產生發現）"
          @row-click="openFinding"
        >
          <template #cell-severity="{ row }">
            <GBadge :tone="NAS_SEVERITY_META[row.severity as keyof typeof NAS_SEVERITY_META]?.tone ?? 'neutral'">
              {{ NAS_SEVERITY_META[row.severity as keyof typeof NAS_SEVERITY_META]?.label ?? row.severity }}
            </GBadge>
          </template>
          <template #cell-title="{ row }">
            <div class="find-title">{{ row.title }}</div>
            <div class="xs muted">{{ escapeBidiChars(row.summary) }}</div>
          </template>
          <template #cell-subject="{ row }"><span class="mono break-all">{{ row.subject }}</span></template>
          <template #cell-count="{ row }">
            <span>{{ fmtNum(row.count) }}{{ row.threshold !== null ? ` / ≥${fmtNum(row.threshold)}` : '' }}</span>
          </template>
          <template #cell-correlation="{ row }">
            <div class="find-meta">
              <NasCorrelationBadges v-if="row.correlation" :correlation="row.correlation" compact />
              <GBadge v-if="row.dataComplete === false" tone="warning" icon="alert">資料不完整</GBadge>
              <GBadge v-else-if="splitNasNotices(row).hints.length > 0" tone="info" icon="info">
                {{ splitNasNotices(row).hints[0] }}
              </GBadge>
            </div>
          </template>
          <template #cell-lastAt="{ row }"><span class="mono">{{ fmtTime(row.lastAt) }}</span></template>
        </GTable>
      </GCard>

      <!-- 32 條偵測規則狀態目錄 -->
      <GCard title="32 條偵測規則狀態目錄" icon="list" subtitle="狀態文字直接對齊後端規則目錄；不收集、待樣本、停用與未設定皆獨立標示">
        <template #actions>
          <GButton size="sm" variant="ghost" @click="showCatalog = !showCatalog">
            {{ showCatalog ? '收合目錄' : '展開目錄' }}
          </GButton>
        </template>
        <GTable
          v-if="showCatalog"
          :columns="catalogCols"
          :rows="data?.rules ?? []"
          row-key="code"
          :loading="findingsLoading"
          :page-size="0"
          dense
        >
          <template #cell-category="{ row }">{{ NAS_CATEGORY_LABELS[row.category as keyof typeof NAS_CATEGORY_LABELS] ?? row.category }}</template>
          <template #cell-statusLabel="{ row }">
            <GBadge
              :tone="ruleStyleOf(row).tone"
              :variant="ruleStyleOf(row).variant"
              :icon="ruleStyleOf(row).icon"
              :data-effective-status="row.effectiveStatus"
            >
              {{ row.statusLabel }}
            </GBadge>
          </template>
          <template #cell-currentThreshold="{ row }">{{ row.currentThreshold ?? '—' }}</template>
          <template #cell-note="{ row }">
            <div class="xs muted">
              <div v-if="row.missingSampleNote">{{ row.missingSampleNote }}</div>
              <div v-if="row.whenConfiguredNote">{{ row.whenConfiguredNote }}</div>
              <span v-if="!row.missingSampleNote && !row.whenConfiguredNote">—</span>
            </div>
          </template>
        </GTable>
      </GCard>
    </div>

    <!-- 頁首 AI 摘要對話框（白名單，不送路徑 / 檔名 / 日誌原文） -->
    <GModal v-if="canAi" v-model:open="aiInsightOpen" title="群暉 NAS AI 摘要" :subtitle="activeRangeText" icon="sparkles" width="780px">
      <AiExplainPanel
        v-if="aiInsightOpen"
        :input="aiInsightInput"
        title="群暉 NAS AI 摘要"
        start-label="開始 AI 摘要"
        hint="僅將彙總計數、共用資料夾名稱、副檔名分布與規則摘要送往公司內部 AI，絕不送出檔案路徑、檔名與日誌原文"
        frame="plain"
        auto-start
      />
    </GModal>

    <!-- 證據抽屜（頁籤 B NF-1/NF-2 與頁籤 D 發現清單共用） -->
    <GModal
      v-model:open="drawerOpen"
      :title="selectedFinding ? `[${selectedFinding.rule}] ${selectedFinding.title}` : '發現證據'"
      :subtitle="selectedFinding ? `${selectedFinding.subject} · ${fmtTime(selectedFinding.firstAt)} ～ ${fmtTime(selectedFinding.lastAt)}` : ''"
      icon="shield-alert"
      width="900px"
    >
      <GAlert v-if="drawerWindowChanged" tone="warning" title="時間窗已變動">
        時間窗已變動，請重新整理清單。
        <GButton size="sm" variant="primary" icon="refresh" @click="refreshFromDrawer">重新整理清單</GButton>
      </GAlert>
      <GAlert v-else-if="drawerError" tone="danger">{{ drawerError }}</GAlert>

      <template v-if="selectedFinding && !drawerWindowChanged">
        <div class="drawer-block">
          <div class="drawer-summary">{{ escapeBidiChars(selectedFinding.summary) }}</div>
          <NasCorrelationBadges :correlation="detail?.finding.correlation ?? selectedFinding.correlation" />

          <GAlert v-if="detailNotices.incomplete" tone="warning" title="資料不完整">
            <ul class="nas-ul">
              <li v-for="w in detailNotices.warnings" :key="w">{{ w }}</li>
            </ul>
          </GAlert>
          <GAlert v-for="h in detailNotices.hints" :key="h" tone="info">{{ h }}</GAlert>
        </div>

        <div class="drawer-actions">
          <GButton v-if="canIncident" size="sm" variant="primary" icon="ticket" @click="openMarkIncident(detail?.finding ?? selectedFinding)">
            開事件單 / 併入事件單
          </GButton>
          <GButton v-if="canAi" size="sm" variant="secondary" icon="sparkles" @click="showAi = !showAi">
            {{ showAi ? '隱藏 AI 分析' : 'AI 分析此發現' }}
          </GButton>
          <GButton v-if="canEventsPage" size="sm" variant="ghost" icon="search" @click="jumpEvents(selectedFinding)">
            前往事件查詢頁
          </GButton>
        </div>

        <AiExplainPanel
          v-if="showAi && canAi"
          :input="aiFindingInput"
          title="單筆發現 AI 分析"
          start-label="開始 AI 分析"
          hint="僅送出規則彙總、共用資料夾名稱、副檔名分布與關聯資訊至公司內部 AI，不送完整路徑與日誌原文"
          auto-start
        />

        <div v-if="detail?.evidence.events.length" class="drawer-block">
          <h4>相關事件（前 {{ detail.evidence.events.length }} 筆）</h4>
          <GTable :columns="evCols" :rows="detail.evidence.events" row-key="seqId" :page-size="0" dense>
            <template #cell-time="{ row }"><span class="mono">{{ fmtTime(row.time) }}</span></template>
            <template #cell-target="{ row }"><span class="break-all">{{ escapeBidiChars(row.target) || '—' }}</span></template>
          </GTable>
        </div>

        <div v-if="detail?.evidence.fileOps.length" class="drawer-block">
          <h4>相關檔案操作（前 {{ detail.evidence.fileOps.length }} 筆）</h4>
          <GTable :columns="foCols" :rows="detail.evidence.fileOps" row-key="seqId" :page-size="0" dense>
            <template #cell-time="{ row }"><span class="mono">{{ fmtTime(row.time) }}</span></template>
            <template #cell-path="{ row }"><span class="mono break-all">{{ formatNasMovePath(row.path, row.pathTo) }}</span></template>
            <template #cell-fileSizeBytes="{ row }">{{ formatNasFileSize(row.fileSizeBytes) }}</template>
          </GTable>
        </div>

        <div v-if="drawerLoading" class="muted small">載入證據中…</div>
      </template>

      <template #footer>
        <GButton variant="ghost" size="sm" @click="drawerOpen = false">關閉</GButton>
      </template>
    </GModal>

    <MarkDialog v-model:open="markOpen" :draft="markDraft" />
  </div>
</template>

<style scoped>
.nas-page { display: flex; flex-direction: column; gap: 14px; }
.nas-toolbar { display: flex; flex-wrap: wrap; align-items: center; gap: 10px; }
.spacer { flex: 1; }
.nas-custom-range { display: flex; flex-wrap: wrap; align-items: flex-end; gap: 10px; padding: 10px 14px; border-radius: var(--radius-md); }
.range-field { display: flex; flex-direction: column; gap: 4px; }
.range-input { padding: 6px 10px; border-radius: var(--radius-sm); border: 1px solid var(--line-strong); background: var(--glass-soft); color: var(--text); font: inherit; }
.danger-text { color: var(--c-danger); }
.nas-active-range { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
.nas-tabs { display: inline-flex; flex-wrap: wrap; gap: 4px; padding: 4px; border-radius: var(--radius-md); align-self: flex-start; }
.nas-tabs__tab { display: inline-flex; align-items: center; gap: 6px; padding: 8px 14px; border: 0; border-radius: calc(var(--radius-md) - 4px); background: transparent; color: var(--text-2); font: inherit; font-weight: 600; cursor: pointer; transition: background var(--dur), color var(--dur); }
.nas-tabs__tab:hover { color: var(--text); background: var(--glass-soft); }
.nas-tabs__tab.active { color: var(--text); background: var(--glass-strong); box-shadow: var(--shadow-sm); }
.nas-quality-tab { display: flex; flex-direction: column; gap: 16px; }
.nas-two-col { display: grid; grid-template-columns: repeat(auto-fit, minmax(360px, 1fr)); gap: 16px; }
.nas-meta-row { display: flex; flex-wrap: wrap; gap: 14px; margin-top: 10px; padding-top: 8px; border-top: 1px solid var(--line); }
.nas-ul { margin: 4px 0 0; padding-left: 18px; }
.find-title { font-weight: 600; }
.find-meta { display: flex; flex-wrap: wrap; gap: 4px; align-items: center; }
.break-all { word-break: break-all; }
.drawer-block { display: flex; flex-direction: column; gap: 8px; margin-bottom: 14px; }
.drawer-block h4 { margin: 0; font-size: var(--fs-sm); color: var(--text-2); }
.drawer-summary { font-size: var(--fs-md); font-weight: 500; }
.drawer-actions { display: flex; flex-wrap: wrap; gap: 8px; margin-bottom: 14px; }
@media (prefers-reduced-motion: reduce) {
  .nas-tabs__tab { transition: none; }
}
</style>
