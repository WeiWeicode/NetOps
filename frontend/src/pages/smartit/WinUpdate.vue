<script setup lang="ts">
/**
 * SmartIT 端點資訊 › Windows 更新合規(SI-4;docs/SMARTIT-PLAN.md §5、§8):
 *   - 指標卡(點了套用篩選):電腦總數、停止支援、更新落後、即將停止支援、正常、近 30 天 OS 更新失敗、Agent 逾 30 天未回報、需處理未標記
 *   - OS 版本分布(支援期限、各狀態台數、組建分布、較舊組建台數)、近期失敗更新排行
 *   - 電腦清單(篩選、分頁、匯出 CSV)+ 明細抽屜 + 標記
 */
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { useRoute } from 'vue-router';
import { can, describeError } from '@/api/gateway';
import { API } from '@/api/perms';
import {
  buildEndpointIncidentDraft,
  CATEGORY_LABEL,
  endpointApi,
  extractKbs,
  FAMILY_LABEL,
  fmtTime,
  KNOWN_ISSUE_STATUS_META,
  MARK_META,
  safeMsUrl,
  STATUS_META,
  type EndpointAdviceStatus,
  type EndpointItem,
  type EndpointQuery,
  type KnownIssueSummaryItem,
  type MarkKind,
  type OsFamily,
  type OsRow,
  type WinUpdateStatus,
} from '@/api/endpoints';
import AiMarkdown from '@/components/AiMarkdown.vue';
import EndpointDetailDrawer from '@/components/endpoints/EndpointDetailDrawer.vue';
import EndpointMarkModal from '@/components/endpoints/EndpointMarkModal.vue';
import KbCatalogTab from '@/components/endpoints/KbCatalogTab.vue';
import MarkButton from '@/components/incident/MarkButton.vue';
import { useEndpoints } from '@/composables/useEndpoints';
import { toast } from '@/ui/feedback';
import type { TabItem } from '@/ui/components/GTabs.vue';

const route = useRoute();
const activeTab = ref<'overview' | 'catalog'>('overview');
const initialCatalogKb = ref('');
const pageTabs: TabItem[] = [
  { value: 'overview', label: '合規總覽', icon: 'shield' },
  { value: 'catalog', label: 'KB 目錄', icon: 'layers', permission: API.kbCatalogRead },
];
const ep = useEndpoints({ withSummary: true });
const s = computed(() => ep.summary.value);

// P2: AI 本週更新建議(K3:按按鈕背景產生、輪詢狀態、保留前次結果)
const canAiAdvice = computed(() => can(API.aiUse));
const advice = ref<EndpointAdviceStatus | null>(null);
const adviceError = ref<unknown>(null);
const adviceTriggering = ref(false);
let adviceTimer: ReturnType<typeof setTimeout> | null = null;
let advicePollErrors = 0;

function stopAdvicePoll() {
  if (adviceTimer) {
    clearTimeout(adviceTimer);
    adviceTimer = null;
  }
}
async function loadAdvice() {
  adviceError.value = null;
  try {
    const r = await endpointApi.advice();
    advicePollErrors = 0;
    advice.value = r;
    if (r.state === 'running') {
      stopAdvicePoll();
      adviceTimer = setTimeout(() => void loadAdvice(), 2000);
    } else {
      stopAdvicePoll();
    }
  } catch (e) {
    // 輪詢期間遇暫時性網路錯誤重試最多 3 次，避免單次抖動永久中斷輪詢
    if (advice.value?.state === 'running' && advicePollErrors < 3) {
      advicePollErrors++;
      stopAdvicePoll();
      adviceTimer = setTimeout(() => void loadAdvice(), 2500);
      return;
    }
    adviceError.value = e;
    stopAdvicePoll();
  }
}
async function generateAdvice() {
  adviceTriggering.value = true;
  try {
    const r = await endpointApi.generateAdvice();
    advice.value = r.status;
    toast.info(r.alreadyRunning ? 'AI 建議正在產生中，請稍候' : '已送出背景產生 AI 建議');
    stopAdvicePoll();
    adviceTimer = setTimeout(() => void loadAdvice(), 1500);
  } catch (e) {
    toast.fromError(e, '無法觸發 AI 更新建議');
  } finally {
    adviceTriggering.value = false;
  }
}
onBeforeUnmount(() => stopAdvicePoll());

const markOpen = ref(false);
const markTarget = ref<EndpointItem | null>(null);
const prefillIncidentId = ref<string | null>(null);
function openMark(item: EndpointItem, incidentId: string | null = null) {
  markTarget.value = item;
  prefillIncidentId.value = incidentId;
  markOpen.value = true;
}
async function onIncidentLinked(item: EndpointItem, incidentId: string) {
  const res = await ep.linkIncident(item, incidentId);
  if (res === 'open-modal') openMark(item, incidentId);
}
async function onSave(v: { id: string; kind: MarkKind; note: string; until: string | null; incidentId: string | null }) {
  if (await ep.saveMark(v.id, v)) {
    markOpen.value = false;
    prefillIncidentId.value = null;
  }
}
async function onClear(id: string) {
  if (await ep.clearMark(id)) {
    markOpen.value = false;
    prefillIncidentId.value = null;
  }
}

interface Kpi {
  key: string;
  label: string;
  value: number | string;
  hint: string;
  tone: string;
  icon: string;
  filter: EndpointQuery;
}
const kpis = computed<Kpi[]>(() => {
  const x = s.value;
  const v = (n: number | undefined) => (x ? (n ?? 0) : '—');
  const r = x?.rules;
  const z = x?.zone;
  return [
    { key: 'total', label: '電腦總數', value: v(x?.total), hint: 'SmartIT 在用的電腦', tone: 'primary', icon: 'monitor', filter: {} },
    { key: 'eol', label: '停止支援', value: v(x?.byStatus.eol), hint: `OS 已過支援期限${x?.esuLikely ? `(其中 ${x.esuLikely} 台仍在裝更新,可能已購 ESU)` : ''}`, tone: 'danger', icon: 'shield-alert', filter: { status: 'eol' } },
    { key: 'behind', label: '更新落後', value: v(x?.byStatus.behind), hint: `仍有支援,但超過 ${r?.behindDays ?? 45} 天沒裝 Windows 更新`, tone: 'warning', icon: 'clock', filter: { status: 'behind' } },
    { key: 'expiring', label: '即將停止支援', value: v(x?.byStatus.expiring), hint: `${r?.expiringDays ?? 180} 天內到期`, tone: 'warning', icon: 'alert-triangle', filter: { status: 'expiring' } },
    { key: 'ok', label: '正常', value: v(x?.byStatus.ok), hint: x?.total ? `${((x.byStatus.ok / x.total) * 100).toFixed(1)}%` : '', tone: 'success', icon: 'shield-check', filter: { status: 'ok' } },
    { key: 'failed', label: `近 ${r?.failedDays ?? 30} 天 OS 更新失敗`, value: v(x?.osFailedPcs), hint: '累積 / 安全性 / 功能更新失敗且尚未補裝', tone: 'danger', icon: 'x', filter: { flag: 'failed' } },
    { key: 'agent', label: `Agent 逾 ${r?.staleDays ?? 30} 天未回報`, value: v(x?.agentStale), hint: '可能長期關機、報廢或 Agent 故障', tone: 'neutral', icon: 'server-off', filter: { flag: 'agent-stale' } },
    { key: 'unmarked', label: '需處理未標記', value: v(x?.unmarkedAttention), hint: '停止支援 / 即將到期 / 落後,且沒有有效標記', tone: 'info', icon: 'check-square', filter: { flag: 'attention' } },
    {
      key: 'zone',
      label: '專區未更新',
      value: z ? (z.configured ? z.needsAttention : '未設定') : '—',
      hint: z?.configured ? `網通 / IT 專區共 ${z.total} 台(停止支援 / 即將到期 / 落後)` : '尚未設定部門代碼',
      tone: z?.configured && z.needsAttention > 0 ? 'warning' : 'neutral',
      icon: 'gateway',
      filter: { zone: 'it' },
    },
  ];
});
const activeKpi = ref('total');
function pickKpi(k: Kpi) {
  activeKpi.value = k.key;
  ep.quickFilter(k.filter);
}

const statusOptions = [{ value: '', label: '全部狀態' }, ...(Object.keys(STATUS_META) as WinUpdateStatus[]).map((k) => ({ value: k, label: STATUS_META[k].label }))];
const zoneOptions = [
  { value: '', label: '全部專區' },
  { value: 'it', label: '網通 / IT 專區' },
];
const familyOptions = [{ value: '', label: '全部 OS' }, ...(Object.keys(FAMILY_LABEL) as OsFamily[]).map((k) => ({ value: k, label: FAMILY_LABEL[k] }))];
const markOptions = [{ value: '', label: '全部標記' }, { value: 'unmarked', label: '未標記' }, { value: 'marked', label: '已標記' }, ...(Object.keys(MARK_META) as MarkKind[]).map((k) => ({ value: k, label: MARK_META[k].label }))];
const flagOptions = [
  { value: '', label: '其他條件' },
  { value: 'failed', label: '近期 OS 更新失敗' },
  { value: 'agent-stale', label: 'Agent 逾期未回報' },
  { value: 'inventory-stale', label: '盤點逾期' },
  { value: 'esu', label: '可能已購 ESU' },
  { value: 'attention', label: '需處理未標記' },
];
const sortOptions = [
  { value: 'status', label: '依狀態(需處理在前)' },
  { value: 'name', label: '依電腦名稱' },
  { value: 'lastUpdate', label: '依最後更新(舊到新)' },
  { value: 'supportEnd', label: '依支援期限' },
  { value: 'agent', label: '依 Agent 回報(舊到新)' },
];

function osFilter(row: OsRow) {
  activeKpi.value = '';
  ep.quickFilter({ family: row.family, product: row.product, version: row.version ?? '__none__' });
}
function onFamilyChange() {
  ep.filters.product = '';
  ep.filters.version = '';
  ep.applyFilter();
}
function clearOsVersion() {
  ep.filters.product = '';
  ep.filters.version = '';
  ep.applyFilter();
}
const osVersionLabel = computed(() => {
  const parts = [ep.filters.product, ep.filters.version && ep.filters.version !== '__none__' ? ep.filters.version : ''].filter(Boolean);
  return parts.join(' ');
});
function failedFilter(title: string) {
  activeKpi.value = '';
  ep.quickFilter({ failed: title });
}
function knownIssueFilter(issue: KnownIssueSummaryItem) {
  activeKpi.value = '';
  ep.quickFilter({ knownIssue: issue.id });
}
const activeKnownIssueTitle = computed(() => {
  if (!ep.filters.knownIssue) return '';
  return s.value?.knownIssues?.items.find((x) => x.id === ep.filters.knownIssue)?.title ?? ep.filters.knownIssue;
});
function titleKnownIssues(title: string) {
  const byKb = s.value?.knownIssues?.byKb;
  if (!byKb) return [];
  const kbs = extractKbs(title);
  const seen = new Set<string>();
  const hits: { id: string; title: string; status: string; sourceUrl: string | null }[] = [];
  for (const kb of kbs) {
    for (const item of byKb[kb] ?? []) {
      if (seen.has(item.id)) continue;
      seen.add(item.id);
      hits.push(item);
    }
  }
  return hits;
}

// 審查 !317:改用 watch(route.query) 響應式切換分頁與帶入 KB,同頁跳轉 ?tab=catalog&kb=... 亦能生效
watch(
  () => route.query,
  (query) => {
    const tab = typeof query?.tab === 'string' ? query.tab.trim() : '';
    const kbParam = typeof query?.kb === 'string' ? query.kb.trim() : '';
    if ((tab === 'catalog' || kbParam) && can(API.kbCatalogRead)) {
      activeTab.value = 'catalog';
      if (kbParam) initialCatalogKb.value = kbParam;
    } else if (tab === 'overview') {
      activeTab.value = 'overview';
    }
  },
  { immediate: true, deep: true },
);

onMounted(() => {
  const q = typeof route.query?.q === 'string' ? route.query.q.trim() : '';
  if (q) ep.filters.q = q;
  void ep.load();
  void loadAdvice();
});
</script>

<template>
  <div class="wu stack">
    <div class="tab-bar">
      <GTabs v-model="activeTab" :items="pageTabs" />
    </div>

    <KbCatalogTab v-if="activeTab === 'catalog'" :initial-kb="initialCatalogKb" />

    <template v-else>
    <div class="toolbar">
      <span class="faint">{{ `資料來源 SmartIT · 讀取時間 ${fmtTime(s?.generatedAt ?? ep.generatedAt.value)}` }}</span>
      <span class="actions">
        <GButton size="sm" variant="secondary" icon="refresh" :loading="ep.refreshing.value" @click="ep.refresh()">重新整理</GButton>
        <GButton size="sm" variant="secondary" icon="download" @click="ep.exportCsv()">匯出 CSV</GButton>
      </span>
    </div>

    <GAlert v-if="ep.summaryError.value" tone="danger">摘要載入失敗:{{ describeError(ep.summaryError.value) }}</GAlert>
    <GAlert v-if="ep.error.value" tone="danger">{{ describeError(ep.error.value) }}</GAlert>
    <GAlert v-if="ep.lastError.value" tone="warning" title="SmartIT 暫時讀不到,顯示的是上一次的資料">{{ ep.lastError.value.message }}(失敗時間 {{ fmtTime(ep.lastError.value.at) }})</GAlert>

    <div class="kpis">
      <button v-for="k in kpis" :key="k.key" type="button" class="kpi" :class="{ active: activeKpi === k.key }" :title="k.hint" @click="pickKpi(k)">
        <GStatCard :label="k.label" :value="k.value" :tone="k.tone" :icon="k.icon" :hint="k.hint" />
      </button>
    </div>

    <GAlert tone="info" icon="info">
      OS 版本與組建來自 SmartIT 的完整盤點<template v-if="s?.inventoryStale">(<b>{{ s.inventoryStale }}</b> 台的盤點時間超過 {{ s.rules.staleDays }} 天,組建可能比實際舊)</template>;
      「最後 OS 更新」取 SmartIT 已安裝更新清單與 Windows Update 安裝紀錄(每天更新)中較新的一筆,只算作業系統的每月安全性 / 累積更新與功能更新,不含 .NET、Office、Defender、Store。
      支援期限依微軟產品生命週期,Windows 11 的 Pro 與 Enterprise / Education 期限不同;標「推估」的是微軟尚未公告的版本。
    </GAlert>

    <div class="two">
      <GCard title="OS 版本分布" icon="layers" padding="none">
        <div class="tw">
          <table class="tbl">
            <thead>
              <tr><th>作業系統</th><th>版本</th><th class="r">台數</th><th>支援期限</th><th>停止支援 / 落後</th><th>組建分布</th></tr>
            </thead>
            <tbody>
              <tr v-for="r in s?.osRows ?? []" :key="`${r.product}|${r.version}`" class="click" @click="osFilter(r)">
                <td>{{ r.product }}</td>
                <td>{{ r.version ?? '—' }}</td>
                <td class="r">{{ r.count }}</td>
                <td :class="{ danger: r.byStatus.eol > 0 }">
                  {{ r.supportEnd ?? '—' }}<span v-if="r.estimated" class="faint">(推估)</span>
                  <span v-if="r.byStatus.eol && r.esuEnd" class="faint xs">(可購 ESU)</span>
                </td>
                <td>
                  <GBadge v-if="r.byStatus.eol" tone="danger">停止支援 {{ r.byStatus.eol }}</GBadge>
                  <GBadge v-if="r.byStatus.expiring" tone="warning">即將到期 {{ r.byStatus.expiring }}</GBadge>
                  <GBadge v-if="r.byStatus.behind" tone="warning">落後 {{ r.byStatus.behind }}</GBadge>
                  <GBadge v-if="r.byStatus.ok" tone="success">正常 {{ r.byStatus.ok }}</GBadge>
                </td>
                <td class="mono xs">
                  {{ r.builds.slice(0, 3).map((b) => `${b.build}(${b.count})`).join('、') }}{{ r.builds.length > 3 ? '…' : '' }}
                  <div v-if="r.olderBuild" class="faint">比公司內最新 {{ r.latestBuild }} 舊:{{ r.olderBuild }} 台</div>
                </td>
              </tr>
              <tr v-if="s && !s.osRows.length"><td colspan="6" class="faint">沒有資料</td></tr>
            </tbody>
          </table>
        </div>
      </GCard>

      <GCard
        :title="`近 ${s?.rules.failedDays ?? 30} 天失敗的更新`"
        subtitle="含 .NET / Office / Defender 等非 OS 更新;指標卡只算 OS 更新"
        icon="alert-triangle"
        padding="none"
      >
        <div class="tw">
          <table class="tbl">
            <thead><tr><th>更新</th><th>分類</th><th class="r">台數</th></tr></thead>
            <tbody>
              <tr v-for="f in s?.topFailed ?? []" :key="f.title" class="click" @click="failedFilter(f.title)">
                <td>
                  <span>{{ f.title }}</span>
                  <GBadge v-if="titleKnownIssues(f.title).length" tone="danger" class="ml">有已知問題(建議先暫緩)</GBadge>
                </td>
                <td class="nowrap">{{ CATEGORY_LABEL[f.category] }}</td>
                <td class="r">{{ f.pcs }}</td>
              </tr>
              <tr v-if="s && !s.topFailed.length"><td colspan="3" class="faint">沒有失敗紀錄</td></tr>
            </tbody>
          </table>
        </div>
        <template #footer>
          <span class="faint xs">不含 Store App(近期 {{ s?.failedPcsByCategory.store ?? 0 }} 台有 Store App 更新失敗);失敗後已成功補裝的不算</span>
        </template>
      </GCard>
    </div>

    <GCard
      v-if="s?.knownIssues"
      title="微軟已知問題對照"
      :subtitle="s.knownIssues.fetchedAt ? `資料時間 ${fmtTime(s.knownIssues.fetchedAt)} · 公司命中 ${s.knownIssues.matchedPcs} 台` : '來源:微軟 Windows Release Health(只做本機 KB 比對，不傳送公司資料)'"
      icon="shield-alert"
      padding="none"
    >
      <div v-if="s.knownIssues.state === 'disabled'" class="ki-pad">
        <GAlert tone="info" icon="info">微軟已知問題抓取目前未啟用，暫無對照資料。</GAlert>
      </div>
      <div v-else-if="s.knownIssues.state === 'empty'" class="ki-pad">
        <GAlert tone="info" icon="info">尚未取得微軟已知問題資料（背景同步中或尚未成功抓取），請稍後重新整理。</GAlert>
      </div>
      <template v-else>
        <div v-if="s.knownIssues.lastError" class="ki-pad">
          <GAlert tone="warning" title="已知問題資料更新失敗">
            {{ s.knownIssues.lastError }}
            <template v-if="s.knownIssues.fetchedAt">（顯示最後成功時間 {{ fmtTime(s.knownIssues.fetchedAt) }} 的快取資料）</template>
          </GAlert>
        </div>
        <div v-if="s.knownIssues.items.length" class="tw">
          <table class="tbl">
            <thead>
              <tr><th>已知問題</th><th>狀態</th><th>影響版本</th><th>相關 KB</th><th class="r">受影響台數</th><th>官方頁</th></tr>
            </thead>
            <tbody>
              <tr v-for="ki in s.knownIssues.items" :key="ki.id" class="click" @click="knownIssueFilter(ki)">
                <td>
                  <div class="name">{{ ki.title }}</div>
                  <div v-if="ki.summary" class="faint xs">{{ ki.summary }}</div>
                  <div v-if="ki.affectedPcs > 0 && ki.status !== 'resolved'" class="warn xs">此 KB 有微軟已知問題，建議先暫緩或確認影響</div>
                </td>
                <td class="nowrap">
                  <GBadge :tone="KNOWN_ISSUE_STATUS_META[ki.status].tone">{{ KNOWN_ISSUE_STATUS_META[ki.status].label }}</GBadge>
                </td>
                <td class="xs">{{ ki.affectedVersions.join('、') }}</td>
                <td class="mono xs">{{ ki.kbs.length ? ki.kbs.join('、') : '—' }}</td>
                <td class="r" :class="{ danger: ki.affectedPcs > 0 && ki.status !== 'resolved' }">{{ ki.affectedPcs }}</td>
                <td class="nowrap" @click.stop>
                  <a v-if="safeMsUrl(ki.sourceUrl)" :href="safeMsUrl(ki.sourceUrl)!" target="_blank" rel="noopener noreferrer" class="inc-link">微軟說明</a>
                  <span v-else class="faint">—</span>
                </td>
              </tr>
            </tbody>
          </table>
        </div>
        <div v-else-if="!s.knownIssues.lastError" class="ki-pad faint xs">目前微軟 Release Health 來源頁無公開已知問題紀錄。</div>
      </template>
      <template #footer>
        <span class="faint xs">比對說明：已知問題篩選是依電腦已裝或失敗紀錄中的 KB 編號比對，並非依問題的「影響版本」欄位篩選。</span>
      </template>
    </GCard>

    <GCard
      title="本週建議（AI 更新建議）"
      subtitle="AI 產生，僅供參考 · 僅送出彙總統計，不含電腦名稱、姓名、部門、IP 與帳號"
      icon="sparkles"
      padding="sm"
    >
      <template #actions>
        <GButton
          v-if="canAiAdvice"
          size="sm"
          variant="primary"
          icon="sparkles"
          :loading="adviceTriggering || advice?.state === 'running'"
          :disabled="advice?.enabled === false"
          @click="generateAdvice()"
        >
          {{ advice?.state === 'running' ? '產生中…' : '產生建議' }}
        </GButton>
      </template>
      <div class="stack">
        <GAlert v-if="adviceError" tone="danger">載入 AI 建議狀態失敗：{{ describeError(adviceError) }}</GAlert>
        <GAlert v-if="advice?.lastError" tone="warning" title="前一次產生建議失敗">
          {{ advice.lastError.message }}（{{ fmtTime(advice.lastError.at) }}）
        </GAlert>
        <div v-if="advice?.state === 'running'" class="faint xs">
          正在背景產生本週更新建議（操作者：{{ advice.runningBy ?? '—' }}，開始時間 {{ fmtTime(advice.runningStartedAt) }}）…
        </div>
        <template v-if="advice?.latest">
          <div class="faint xs">
            最近產生時間：{{ fmtTime(advice.latest.at) }} · 產生者：{{ advice.latest.by }} · AI 產生，僅供參考
          </div>
          <AiMarkdown :text="advice.latest.text" />
        </template>
        <div v-else-if="advice && advice.enabled === false" class="faint xs">
          AI 服務目前未啟用（主機未設定 LLM_URL），無法產生本週建議。
        </div>
        <div v-else-if="advice && advice.state !== 'running'" class="faint xs">
          尚未產生過本週更新建議{{ canAiAdvice ? '，可點擊右上角「產生建議」' : '' }}。
        </div>
      </div>
    </GCard>

    <GAlert v-if="s?.zone && !s.zone.configured && ep.filters.zone === 'it'" tone="info" icon="info">
      尚未設定部門代碼(NETOPS_ENDPOINT_ZONE_DEPT_CODES)或電腦名稱規則(NETOPS_ENDPOINT_ZONE_NAME_PATTERNS)，目前網通 / IT 專區沒有符合電腦。
    </GAlert>

    <GCard padding="sm">
      <div class="filters">
        <GSelect v-model="ep.filters.zone" :options="zoneOptions" @update:model-value="ep.applyFilter()" />
        <GSelect v-model="ep.filters.status" :options="statusOptions" @update:model-value="ep.applyFilter()" />
        <GSelect v-model="ep.filters.family" :options="familyOptions" @update:model-value="onFamilyChange()" />
        <GSelect v-model="ep.filters.mark" :options="markOptions" @update:model-value="ep.applyFilter()" />
        <GSelect v-model="ep.filters.flag" :options="flagOptions" @update:model-value="ep.applyFilter()" />
        <GSelect v-model="ep.filters.sort" :options="sortOptions" @update:model-value="ep.applyFilter()" />
        <GInput v-model="ep.filters.q" icon="search" placeholder="電腦名稱 / IP / 使用者 / 部門 / 備註" clearable @keyup.enter="ep.applyFilter()" />
        <GButton size="sm" variant="primary" @click="ep.applyFilter()">查詢</GButton>
        <GButton size="sm" variant="ghost" @click="(activeKpi = 'total'), ep.resetFilter()">重設</GButton>
        <span v-if="osVersionLabel" class="chip">
          版本:{{ osVersionLabel }}
          <GButton size="sm" variant="ghost" icon="x" @click="clearOsVersion">清除</GButton>
        </span>
        <span v-if="ep.filters.failed" class="chip">
          失敗過:{{ ep.filters.failed }}
          <GButton size="sm" variant="ghost" icon="x" @click="ep.quickFilter({})">清除</GButton>
        </span>
        <span v-if="ep.filters.knownIssue" class="chip">
          已知問題:{{ activeKnownIssueTitle }}
          <GButton size="sm" variant="ghost" icon="x" @click="ep.quickFilter({})">清除</GButton>
        </span>
      </div>
      <div v-if="ep.filters.knownIssue" class="ki-filter-note faint xs">
        說明：已知問題篩選是依電腦已裝（或失敗紀錄）的 KB 比對，而非問題的「影響版本」，因此清單可能包含不同 OS 版本的電腦。
      </div>
    </GCard>

    <GCard padding="none">
      <div class="tw">
        <table class="tbl list">
          <thead>
            <tr>
              <th>電腦名稱</th><th>使用者 / 部門</th><th>作業系統</th><th>支援期限</th><th>狀態</th><th>最後 OS 更新</th><th>Agent 回報</th><th>標記</th><th />
            </tr>
          </thead>
          <tbody>
            <tr v-for="i in ep.items.value" :key="i.id" class="click" @click="ep.openDetail(i.id)">
              <td>
                <div class="name">{{ i.computerName }}</div>
                <div class="mono faint xs">{{ i.ip ?? '—' }}</div>
              </td>
              <td>
                <div>{{ i.user.name ?? i.user.account ?? '—' }}</div>
                <div class="faint xs">{{ i.user.department ?? '' }}</div>
              </td>
              <td>
                <div>{{ i.os.product }} {{ i.os.version ?? '' }}</div>
                <div class="mono faint xs">{{ i.os.buildText ?? '' }}</div>
              </td>
              <td class="nowrap">{{ i.os.supportEnd ?? '—' }}<span v-if="i.os.estimated" class="faint xs">(推估)</span></td>
              <td>
                <GBadge :tone="STATUS_META[i.status].tone">{{ STATUS_META[i.status].label }}</GBadge>
                <GBadge v-if="i.esuLikely" tone="info" class="ml">ESU?</GBadge>
                <GBadge v-if="i.osFailed" tone="danger" class="ml" :title="i.failedTitles.join('\n')">失敗 {{ i.osFailed }}</GBadge>
              </td>
              <td class="nowrap">
                {{ i.lastOsUpdate ?? '沒有紀錄' }}
                <div v-if="i.daysSinceUpdate !== null" class="faint xs">{{ i.daysSinceUpdate }} 天前</div>
              </td>
              <td class="nowrap" :class="{ warn: i.agent.stale }">{{ fmtTime(i.agent.lastCheckAt) }}</td>
              <td>
                <template v-if="i.mark">
                  <GBadge :tone="i.mark.expired ? 'neutral' : MARK_META[i.mark.kind].tone">{{ MARK_META[i.mark.kind].label }}{{ i.mark.expired ? '(已過期)' : '' }}</GBadge>
                  <div v-if="i.mark.incidentId" class="xs">
                    <RouterLink :to="{ path: '/ops/incidents', query: { id: i.mark.incidentId } }" class="inc-link mono" @click.stop>{{ i.mark.incidentId }}</RouterLink>
                  </div>
                  <div v-if="i.mark.note" class="faint xs note" :title="i.mark.note">{{ i.mark.note }}</div>
                </template>
                <span v-else class="faint">—</span>
              </td>
              <td class="nowrap" @click.stop>
                <div class="row-actions">
                  <GButton v-if="ep.canMark.value" size="sm" variant="ghost" icon="check-square" @click="openMark(i)">標記</GButton>
                  <MarkButton :draft="buildEndpointIncidentDraft(i, '/smartit/winupdate')" label="事件單" @marked="(id) => onIncidentLinked(i, id)" />
                </div>
              </td>
            </tr>
            <tr v-if="!ep.loading.value && !ep.items.value.length"><td colspan="9"><GEmpty compact title="沒有符合條件的電腦" /></td></tr>
            <tr v-if="ep.loading.value && !ep.items.value.length"><td colspan="9" class="faint">載入中…</td></tr>
          </tbody>
        </table>
      </div>
      <div v-if="ep.total.value" class="pager">
        <span class="faint">共 {{ ep.total.value }} 台 · 第 {{ ep.filters.page }} / {{ ep.totalPages.value }} 頁</span>
        <span>
          <GButton size="sm" variant="ghost" :disabled="(ep.filters.page ?? 1) <= 1" @click="ep.gotoPage((ep.filters.page ?? 1) - 1)">上一頁</GButton>
          <GButton size="sm" variant="ghost" :disabled="(ep.filters.page ?? 1) >= ep.totalPages.value" @click="ep.gotoPage((ep.filters.page ?? 1) + 1)">下一頁</GButton>
        </span>
      </div>
    </GCard>

    <EndpointDetailDrawer
      v-model="ep.detailOpen.value"
      :detail="ep.detail.value"
      :loading="ep.detailLoading.value"
      :error="ep.detailError.value"
      :can-mark="ep.canMark.value"
      page-path="/smartit/winupdate"
      @mark="openMark"
      @incident-linked="onIncidentLinked"
    />
    <EndpointMarkModal
      v-model:open="markOpen"
      :item="markTarget"
      :saving="ep.saving.value"
      :prefill-incident-id="prefillIncidentId"
      page-path="/smartit/winupdate"
      @save="onSave"
      @clear="onClear"
    />
    </template>
  </div>
</template>

<style scoped>
.toolbar {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 12px;
  flex-wrap: wrap;
}
.toolbar .actions {
  display: flex;
  gap: 8px;
}
.stack {
  display: flex;
  flex-direction: column;
  gap: 14px;
}
.kpis {
  display: grid;
  grid-template-columns: repeat(9, minmax(0, 1fr));
  grid-auto-rows: 1fr;
  align-items: stretch;
  gap: 10px;
}
@media (max-width: 1560px) {
  .kpis {
    grid-template-columns: repeat(5, minmax(0, 1fr));
  }
}
@media (max-width: 1000px) {
  .kpis {
    grid-template-columns: repeat(3, minmax(0, 1fr));
  }
}
@media (max-width: 640px) {
  .kpis {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
}
.kpi {
  all: unset;
  box-sizing: border-box;
  display: flex;
  flex-direction: column;
  align-items: stretch;
  width: 100%;
  height: 100%;
  text-align: left;
  cursor: pointer;
  border-radius: 14px;
  outline: 2px solid transparent;
  transition: outline-color 0.15s;
}
.kpi :deep(.g-stat) {
  flex: 1;
  height: 100%;
  min-height: 152px;
  box-sizing: border-box;
}
.kpi :deep(.g-stat .body) {
  display: flex;
  flex-direction: column;
}
.kpi :deep(.g-stat .bottom) {
  align-items: flex-start;
}
.kpi.active,
.kpi:focus-visible {
  outline-color: var(--c-primary);
}
.two {
  display: grid;
  grid-template-columns: minmax(0, 3fr) minmax(0, 2fr);
  gap: 14px;
}
@media (max-width: 1200px) {
  .two {
    grid-template-columns: 1fr;
  }
}
.tw {
  overflow-x: auto;
}
.tbl {
  width: 100%;
  border-collapse: collapse;
  font-size: 13px;
}
.tbl th,
.tbl td {
  padding: 8px 10px;
  border-bottom: 1px solid var(--border, rgba(128, 128, 128, 0.18));
  text-align: left;
  vertical-align: top;
}
.tbl th {
  color: var(--text-3);
  font-weight: 500;
  white-space: nowrap;
}
.tbl :deep(.g-badge),
.ml {
  margin: 0 4px 2px 0;
}
.click {
  cursor: pointer;
}
.click:hover {
  background: var(--bg-hover, rgba(128, 128, 128, 0.08));
}
.r {
  text-align: right !important;
}
.nowrap {
  white-space: nowrap;
}
.danger {
  color: var(--c-danger);
}
.warn {
  color: var(--c-warning);
}
.name {
  font-weight: 600;
}
.note {
  max-width: 180px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.inc-link {
  color: var(--c-primary);
  font-weight: 600;
  text-decoration: none;
}
.inc-link:hover {
  text-decoration: underline;
}
.row-actions {
  display: inline-flex;
  align-items: center;
  gap: 4px;
}
.filters {
  display: flex;
  gap: 8px;
  flex-wrap: wrap;
  align-items: center;
}
.chip {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 2px 8px;
  border-radius: 6px;
  font-size: 12px;
  background: var(--bg-hover, rgba(128, 128, 128, 0.1));
  max-width: 520px;
}
.pager {
  display: flex;
  justify-content: space-between;
  align-items: center;
  padding: 10px 14px;
}
.ki-pad {
  padding: 12px 14px;
}
.ki-filter-note {
  margin-top: 8px;
}
.ml {
  margin-left: 6px;
}
</style>
