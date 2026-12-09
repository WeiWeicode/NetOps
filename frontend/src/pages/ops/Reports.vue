<script setup lang="ts">
/**
 * 管理報告頁(RP-3;docs/INCIDENT-REPORT-PLAN.md §4.3、§4.5、§4.8)。
 *   - 週 / 月 / 季報切換 + 期間下拉 + 瀏覽器列印(A4 橫式 @media print)
 *   - R8 重點摘要置頂(網管可編輯、AI 擬稿、發布 / 撤回;檢視者唯讀且看不到草稿)
 *   - R1 指標卡(依語意方向上色,缺資料顯示「資料不足」不顯示 0)
 *   - R2–R7 圖表(沿用 GEChart + R7 精簡甘特圖最多 10 筆)
 *   - 網管可開每日統計狀態與回補對話框
 */
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { useRouter } from 'vue-router';
import { can } from '@/api/gateway';
import { formatTaipeiTime } from '@/api/incident';
import { API, NETOPS } from '@/api/perms';
import {
  buildRegenPeriodOptions,
  formatMetaPeriod,
  formatPeriodOptionLabel,
  isDraftOverdue,
  kpiDeltaTone,
  REPORT_TYPE_LABELS,
  reportMissingNotice,
  type ReportType,
} from '@/api/report';
import { buildTimelineOption, pickTimelineIncidentId, type ChartThemeTokens } from '@/components/incident/timelineOption';
import {
  buildR10VpnCountriesOption,
  buildR2TrendOption,
  buildR3SeverityOption,
  buildR4TopThreatsOption,
  buildR5CountriesOption,
  buildR6AdOption,
  buildR7CategoryDonutOption,
  buildR9VpnTrendOption,
} from '@/components/report/reportCharts';
import { useReports } from '@/composables/useReports';
import GEChart from '@/ui/charts/GEChart.vue';
import type { ChartPick } from '@/ui/charts/viz-types';

const router = useRouter();
const rp = useReports();
/** B11:具備事件處理頁讀取權限時,R7 甘特圖才可點擊導向 /ops/incidents?id=... */
const canOpenIncident = computed(() => can(NETOPS.incidentPage) && can(API.incidentRead));
const summaryDraft = ref('');
const rollupModalOpen = ref(false);
const regenPeriodInput = ref('');

const typeOptions = [
  { value: 'weekly', label: '週報' },
  { value: 'monthly', label: '月報' },
  { value: 'quarterly', label: '季報' },
  { value: 'yearly', label: '年報' },
];

const periodOptions = computed(() =>
  rp.items.value.map((i) => ({
    value: i.periodKey,
    label: formatPeriodOptionLabel(i.type, i.periodKey, i.status),
  })),
);

/** P1:產生/重新產生草稿的週期下拉選項(含既有報告與最近已結束期間,不含未結束期間) */
const regenPeriodOptions = computed(() => buildRegenPeriodOptions(rp.reportType.value, rp.items.value));
watch(
  regenPeriodOptions,
  (opts) => {
    if (!opts.some((o) => o.value === regenPeriodInput.value)) {
      regenPeriodInput.value = opts[0]?.value ?? '';
    }
  },
  { immediate: true },
);

const themeTick = ref(0);
let mo: MutationObserver | null = null;
onMounted(() => {
  if (typeof document !== 'undefined') {
    mo = new MutationObserver(() => themeTick.value++);
    mo.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme', 'data-style'] });
  }
  void rp.refreshList();
});
onBeforeUnmount(() => mo?.disconnect());

function token(name: string, fallback: string): string {
  void themeTick.value;
  if (typeof document === 'undefined') return fallback;
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim() || fallback;
}

const tokens = computed<ChartThemeTokens>(() => ({
  critical: token('--c-danger', '#e0483e'),
  high: token('--c-warning', '#e0901a'),
  medium: token('--c-info', '#2f7de1'),
  low: token('--c-cyan', '#0891b2'),
  primary: token('--c-primary', '#0284c7'),
  text: token('--text', '#0b2233'),
  text2: token('--text-2', '#475d6e'),
  text3: token('--text-3', '#6b7f8e'),
  line: token('--line', 'rgba(11,34,51,0.12)'),
  surface: token('--bg', '#ffffff'),
  heatLow: token('--heat-1', 'rgba(47,125,225,0.12)'),
  heatHigh: token('--heat-4', 'rgba(224,72,62,0.36)'),
}));

watch(
  () => rp.detail.value,
  (rec) => {
    summaryDraft.value = rec?.summary ?? '';
  },
  { immediate: true },
);

const overdueDraft = computed(() => {
  const rec = rp.detail.value;
  return rec && rec.status === 'draft' && isDraftOverdue(rec.generatedAt);
});

/** B6:依來源說明缺資料 */
const missingNotice = computed(() => (rp.detail.value ? reportMissingNotice(rp.detail.value.content.meta) : null));
const r2Opt = computed(() => (rp.detail.value ? buildR2TrendOption(rp.detail.value.content, tokens.value) : {}));
const r3Opt = computed(() => (rp.detail.value ? buildR3SeverityOption(rp.detail.value.content, tokens.value) : {}));
const r4Opt = computed(() => (rp.detail.value ? buildR4TopThreatsOption(rp.detail.value.content, tokens.value) : {}));
const r5Opt = computed(() => (rp.detail.value ? buildR5CountriesOption(rp.detail.value.content, tokens.value) : {}));
const r6Opt = computed(() => (rp.detail.value ? buildR6AdOption(rp.detail.value.content, tokens.value) : {}));
const r7DonutOpt = computed(() => (rp.detail.value ? buildR7CategoryDonutOption(rp.detail.value.content) : {}));
const r9Opt = computed(() => (rp.detail.value?.content.r9VpnUsage ? buildR9VpnTrendOption(rp.detail.value.content, tokens.value) : {}));
const r10Opt = computed(() => (rp.detail.value?.content.r10VpnSecurity ? buildR10VpnCountriesOption(rp.detail.value.content, tokens.value) : {}));
const r7Gantt = computed(() => {
  const rec = rp.detail.value;
  if (!rec || !rec.content.r7Incidents.gantt.length) return null;
  const fromMs = Date.parse(`${rec.content.meta.fromDay}T00:00:00+08:00`);
  const toMs = Date.parse(`${rec.content.meta.toDay}T23:59:59+08:00`);
  return buildTimelineOption({
    items: rec.content.r7Incidents.gantt.map((g) => ({ ...g, occurredTo: null, entries: [] })),
    groupBy: 'source',
    fromMs,
    toMs,
    nowMs: Date.now(),
    tokens: tokens.value,
    clickable: canOpenIncident.value,
  });
});

function onPickR7Gantt(p: ChartPick) {
  if (!canOpenIncident.value) return;
  const id = pickTimelineIncidentId(p);
  if (!id) return;
  void router.push({ path: '/ops/incidents', query: { id } });
}

function onTypeChange(t: string) {
  rp.reportType.value = t as ReportType;
  void rp.refreshList();
}

async function onAiDraft() {
  const text = await rp.requestAiDraft();
  if (text !== null) summaryDraft.value = text;
}

function openRollupModal() {
  rollupModalOpen.value = true;
  void rp.loadRollupStatus();
}

function printReport() {
  window.print();
}
</script>

<template>
  <div class="rp-page">
    <!-- 頂部工具列(列印時隱藏) -->
    <div class="rp-toolbar no-print">
      <div class="rp-controls">
        <GSegmented :model-value="rp.reportType.value" :options="typeOptions" @update:model-value="onTypeChange" />
        <GSelect
          v-if="periodOptions.length"
          :model-value="rp.selectedPeriod.value"
          :options="periodOptions"
          @update:model-value="rp.loadDetail($event)"
        />
        <template v-if="rp.canManage.value">
          <GSelect
            v-model="regenPeriodInput"
            :options="regenPeriodOptions"
            aria-label="選擇產生草稿的週期"
            style="min-width: 220px"
          />
          <GButton
            size="sm"
            variant="secondary"
            :disabled="!regenPeriodInput.trim()"
            :loading="rp.saving.value"
            @click="rp.regenerate(regenPeriodInput.trim())"
          >
            產生草稿
          </GButton>
        </template>
      </div>
      <div class="rp-actions">
        <GButton v-if="rp.canManage.value" size="sm" variant="ghost" @click="openRollupModal">每日統計狀態</GButton>
        <GButton v-if="rp.detail.value" size="sm" variant="secondary" icon="printer" @click="printReport">列印 / 存 PDF</GButton>
      </div>
    </div>

    <GAlert v-if="rp.error.value" tone="danger" class="no-print">{{ rp.error.value }}</GAlert>

    <div v-if="rp.loading.value && !rp.detail.value" class="rp-state">載入管理報告中…</div>
    <GEmpty
      v-else-if="!rp.detail.value"
      :title="`目前尚無已建立的${REPORT_TYPE_LABELS[rp.reportType.value]}`"
      :description="rp.canManage.value ? '可於上方輸入已結束期間產生草稿，或等待排程於 04:00 自動產出。' : '目前尚無已發布的管理報告。'"
    />

    <template v-else>
      <!-- 報告抬頭(含列印用標題) -->
      <header class="rp-header">
        <div>
          <h2 class="rp-title">
            NetOps 資安管理{{ REPORT_TYPE_LABELS[rp.detail.value.type] }} · {{ rp.detail.value.periodKey }}
          </h2>
          <p class="rp-sub">
            統計期間：{{ formatMetaPeriod(rp.detail.value.content.meta.periodKey, rp.detail.value.content.meta.fromDay, rp.detail.value.content.meta.toDay) }}
            · 對照前期：{{ formatMetaPeriod(rp.detail.value.content.meta.prevPeriodKey, rp.detail.value.content.meta.prevFromDay, rp.detail.value.content.meta.prevToDay) }}
            <span v-if="rp.detail.value.publishedAt">
              · 發布於 {{ formatTaipeiTime(rp.detail.value.publishedAt) }}
              <template v-if="rp.detail.value.publishedBy">（{{ rp.detail.value.publishedBy.name || rp.detail.value.publishedBy.emp }}）</template>
            </span>
          </p>
        </div>
        <div class="rp-header-right no-print">
          <GBadge :tone="rp.detail.value.status === 'published' ? 'success' : 'warning'">
            {{ rp.detail.value.status === 'published' ? '已發布' : '草稿' }}
          </GBadge>
          <template v-if="rp.canManage.value">
            <GButton
              v-if="rp.detail.value.status === 'draft'"
              size="sm"
              variant="ghost"
              :loading="rp.saving.value"
              @click="rp.regenerate(rp.detail.value.periodKey)"
            >
              重新產生
            </GButton>
            <GButton
              v-if="rp.detail.value.status === 'draft'"
              size="sm"
              variant="primary"
              :loading="rp.saving.value"
              @click="rp.publish()"
            >
              發布報告
            </GButton>
            <GButton
              v-else
              size="sm"
              variant="secondary"
              :loading="rp.saving.value"
              @click="rp.unpublish()"
            >
              撤回發布
            </GButton>
          </template>
        </div>
      </header>

      <GAlert v-if="overdueDraft" tone="warning" class="no-print">
        此草稿建立已超過 3 個工作天尚未發布，請確認摘要後儘速發布。
      </GAlert>
      <GAlert v-if="missingNotice" tone="warning">
        {{ missingNotice }}
      </GAlert>

      <!-- R8 重點摘要(置頂,§4.3) -->
      <GCard padding="md" class="rp-sec">
        <div class="sec-head">
          <h3>重點摘要（R8）</h3>
          <div v-if="rp.canManage.value && rp.detail.value.status === 'draft'" class="sec-btns no-print">
            <GButton size="sm" variant="ghost" icon="sparkles" :loading="rp.aiLoading.value" @click="onAiDraft">AI 擬稿</GButton>
            <GButton size="sm" variant="primary" :loading="rp.saving.value" @click="rp.saveSummary(summaryDraft)">儲存摘要</GButton>
          </div>
        </div>
        <template v-if="rp.canManage.value && rp.detail.value.status === 'draft'">
          <GTextarea
            v-model="summaryDraft"
            :rows="4"
            maxlength="2000"
            class="no-print"
            placeholder="請撰寫 3–5 行給主管看的本期重點摘要，或點「AI 擬稿」（僅送 R1–R7 統計數字）"
          />
          <p class="summary-print print-only">{{ summaryDraft || '（尚未填寫摘要）' }}</p>
        </template>
        <p v-else class="summary-text">{{ rp.detail.value.summary || '（無重點摘要）' }}</p>
      </GCard>

      <!-- R1 重點指標(§4.3、§4.8 語意升降色) -->
      <section class="rp-kpi-grid rp-sec">
        <GCard v-for="k in rp.detail.value.content.r1Kpis" :key="k.key" padding="sm" class="kpi-card">
          <div class="kpi-label">{{ k.label }}</div>
          <div class="kpi-val">
            <template v-if="k.insufficient || k.value === null">
              <span class="insufficient">資料不足</span>
            </template>
            <template v-else>
              {{ k.value.toLocaleString() }}<span class="kpi-unit">{{ k.unit }}</span>
            </template>
          </div>
          <div class="kpi-meta">
            <span
              v-if="k.deltaPct !== null"
              class="kpi-delta"
              :class="`is-${kpiDeltaTone(k.deltaPct, k.higherIsWorse)}`"
            >
              {{ k.deltaPct > 0 ? '▲' : k.deltaPct < 0 ? '▼' : '—' }} {{ Math.abs(k.deltaPct) }}%
            </span>
            <span class="kpi-prev">前期：{{ k.prev !== null ? k.prev.toLocaleString() : '資料不足' }}</span>
            <span v-if="k.yoy !== undefined && k.yoy !== null" class="kpi-prev">· 去年同月：{{ k.yoy.toLocaleString() }}</span>
          </div>
        </GCard>
      </section>

      <!-- R2 威脅趨勢 + R3 威脅嚴重度 -->
      <div class="rp-grid2">
        <GCard padding="md" class="rp-sec">
          <h3>威脅趨勢：本期 vs 上一期（R2）</h3>
          <GEChart chart="rp-r2" :option="r2Opt" height="240px" ariaLabel="威脅趨勢比較折線圖" />
        </GCard>
        <GCard padding="md" class="rp-sec">
          <h3>威脅嚴重度組成（R3）</h3>
          <div v-if="!rp.detail.value.content.r3Severity.current" class="rp-insufficient">資料不足</div>
          <GEChart v-else chart="rp-r3" :option="r3Opt" height="240px" ariaLabel="威脅嚴重度堆疊柱狀圖" />
        </GCard>
      </div>

      <!-- R4 Top 5 威脅 + R5 Top 5 外部來源國家 -->
      <div class="rp-grid2">
        <GCard padding="md" class="rp-sec">
          <div class="sec-head">
            <h3>Top 5 威脅（R4）</h3>
            <span class="muted">由每日前 50 合併（近似值）</span>
          </div>
          <div v-if="!rp.detail.value.content.r4TopThreats.length" class="rp-insufficient">資料不足</div>
          <GEChart v-else chart="rp-r4" :option="r4Opt" height="230px" ariaLabel="Top 5 威脅長條圖" />
        </GCard>
        <GCard padding="md" class="rp-sec">
          <div class="sec-head">
            <h3>外部來源 Top 5 國家（R5）</h3>
            <span class="muted">由每日前 50 合併（近似值）</span>
          </div>
          <div v-if="!rp.detail.value.content.r5TopCountries.length" class="rp-insufficient">資料不足</div>
          <GEChart v-else chart="rp-r5" :option="r5Opt" height="230px" ariaLabel="外部來源 Top 5 國家長條圖" />
        </GCard>
      </div>

      <!-- R6 AD 帳號安全 + R7 事件處理 -->
      <div class="rp-grid2">
        <GCard padding="md" class="rp-sec">
          <div class="sec-head">
            <h3>AD 帳號安全（R6）</h3>
            <GBadge tone="warning">
              反覆鎖定帳號數：{{ rp.detail.value.content.r6AdSecurity.repeatLockoutAccounts ?? '資料不足' }}
            </GBadge>
          </div>
          <div v-if="rp.detail.value.content.r6AdSecurity.insufficient" class="rp-insufficient">資料不足</div>
          <GEChart v-else chart="rp-r6" :option="r6Opt" height="230px" ariaLabel="AD 登入失敗與鎖定趨勢圖" />
        </GCard>

        <GCard padding="md" class="rp-sec">
          <div class="sec-head">
            <h3>事件處理統計（R7）</h3>
            <span class="muted">
              平均處理：{{ rp.detail.value.content.r7Incidents.avgResolveMinutes !== null ? `${rp.detail.value.content.r7Incidents.avgResolveMinutes} 分` : '資料不足' }}
              · 結案率：{{ rp.detail.value.content.r7Incidents.resolveRatePct !== null ? `${rp.detail.value.content.r7Incidents.resolveRatePct}%` : '資料不足' }}
            </span>
          </div>
          <div v-if="!Object.keys(rp.detail.value.content.r7Incidents.byCategory).length" class="rp-insufficient">本期無事件單</div>
          <GEChart v-else chart="rp-r7-donut" :option="r7DonutOpt" height="230px" ariaLabel="事件單類別分佈圖" />
        </GCard>
      </div>

      <!-- R7 精簡甘特圖(只列 critical/high 與未結案,最多 10 筆) -->
      <GCard v-if="r7Gantt" padding="md" class="rp-sec">
        <div class="sec-head">
          <h3>本期重大與未結案事件時間線（R7，最多 10 筆）</h3>
        </div>
        <GEChart
          chart="rp-r7-gantt"
          :option="r7Gantt.option"
          :height="`${Math.max(200, r7Gantt.rowCount * 34 + 80)}px`"
          ariaLabel="本期重大與未結案事件精簡甘特圖"
          @pick="onPickR7Gantt"
        />
      </GCard>

      <!-- R9 VPN 使用 + R10 VPN 安全(VP-5;舊版已發布報告無此欄位時隱藏,不重算) -->
      <div
        v-if="rp.detail.value.content.r9VpnUsage || rp.detail.value.content.r10VpnSecurity"
        class="rp-grid2"
        data-testid="rp-vpn-section"
      >
        <GCard v-if="rp.detail.value.content.r9VpnUsage" padding="md" class="rp-sec" data-testid="rp-r9">
          <div class="sec-head">
            <h3>VPN 使用（R9）</h3>
            <span class="muted">依帳號去重，不含個人明細</span>
          </div>
          <div v-if="rp.detail.value.content.r9VpnUsage.insufficient" class="rp-insufficient">資料不足</div>
          <template v-else>
            <div class="rp-vpn-kpis">
              <div class="rp-vpn-kpi">
                <div class="kpi-label">使用人數{{ rp.detail.value.content.r9VpnUsage.usersApproximate ? '（約）' : '' }}</div>
                <div class="rp-vpn-val">{{ rp.detail.value.content.r9VpnUsage.users ?? '—' }}<span class="kpi-unit">人</span></div>
                <div class="kpi-prev">前期：{{ rp.detail.value.content.r9VpnUsage.prevUsers ?? '資料不足' }}</div>
              </div>
              <div class="rp-vpn-kpi">
                <div class="kpi-label">總時數</div>
                <div class="rp-vpn-val">{{ rp.detail.value.content.r9VpnUsage.totalHours?.toFixed(2) ?? '—' }}<span class="kpi-unit">時</span></div>
                <div class="kpi-prev">前期：{{ rp.detail.value.content.r9VpnUsage.prevTotalHours?.toFixed(2) ?? '資料不足' }}</div>
              </div>
              <div class="rp-vpn-kpi">
                <div class="kpi-label">平均每人時數</div>
                <div class="rp-vpn-val">{{ rp.detail.value.content.r9VpnUsage.avgHoursPerUser?.toFixed(2) ?? '—' }}<span class="kpi-unit">時</span></div>
                <div class="kpi-prev">前期：{{ rp.detail.value.content.r9VpnUsage.prevAvgHoursPerUser?.toFixed(2) ?? '資料不足' }}</div>
              </div>
              <div class="rp-vpn-kpi">
                <div class="kpi-label">尖峰同時在線</div>
                <div class="rp-vpn-val">{{ rp.detail.value.content.r9VpnUsage.peakConcurrent ?? '—' }}<span class="kpi-unit">人</span></div>
                <div class="kpi-prev">前期：{{ rp.detail.value.content.r9VpnUsage.prevPeakConcurrent ?? '資料不足' }}</div>
              </div>
            </div>
            <GEChart chart="rp-r9" :option="r9Opt" height="200px" ariaLabel="VPN 使用人數趨勢圖" />
          </template>
        </GCard>

        <GCard v-if="rp.detail.value.content.r10VpnSecurity" padding="md" class="rp-sec" data-testid="rp-r10">
          <div class="sec-head">
            <h3>VPN 安全（R10）</h3>
            <span class="muted">失敗來源國家 Top 5（不含 IP 明細）</span>
          </div>
          <div v-if="rp.detail.value.content.r10VpnSecurity.insufficient" class="rp-insufficient">資料不足</div>
          <template v-else>
            <div class="rp-vpn-kpis rp-vpn-kpis-3">
              <div class="rp-vpn-kpi">
                <div class="kpi-label">登入失敗次數</div>
                <div class="rp-vpn-val c-danger">{{ rp.detail.value.content.r10VpnSecurity.failCount?.toLocaleString() ?? '—' }}</div>
                <div class="kpi-prev">前期：{{ rp.detail.value.content.r10VpnSecurity.prevFailCount?.toLocaleString() ?? '資料不足' }}</div>
              </div>
              <div class="rp-vpn-kpi">
                <div class="kpi-label">失敗來源 IP 數（約）</div>
                <div class="rp-vpn-val">{{ rp.detail.value.content.r10VpnSecurity.failIps?.toLocaleString() ?? '—' }}</div>
                <div class="kpi-prev">前期：{{ rp.detail.value.content.r10VpnSecurity.prevFailIps?.toLocaleString() ?? '資料不足' }}</div>
              </div>
              <div class="rp-vpn-kpi">
                <div class="kpi-label">非台灣成功登入</div>
                <div class="rp-vpn-val" :class="{ 'c-warning': (rp.detail.value.content.r10VpnSecurity.foreignSuccess ?? 0) > 0 }">
                  {{ rp.detail.value.content.r10VpnSecurity.foreignSuccess?.toLocaleString() ?? '—' }}
                </div>
                <div class="kpi-prev">前期：{{ rp.detail.value.content.r10VpnSecurity.prevForeignSuccess?.toLocaleString() ?? '資料不足' }}</div>
              </div>
            </div>
            <div v-if="!rp.detail.value.content.r10VpnSecurity.topFailCountries.length" class="rp-insufficient">本期無失敗來源國家紀錄</div>
            <GEChart v-else chart="rp-r10" :option="r10Opt" height="200px" ariaLabel="VPN 登入失敗來源國家 Top 5" />
          </template>
        </GCard>
      </div>
    </template>

    <!-- 每日統計狀態與回補對話框(網管限定) -->
    <GModal :open="rollupModalOpen" title="每日統計狀態與回補" width="560px" @update:open="rollupModalOpen = $event">
      <div class="rollup-box">
        <div v-if="rp.rollupLoading.value && !rp.rollupStatus.value" class="muted">載入中…</div>
        <template v-else-if="rp.rollupStatus.value">
          <p><strong>資料來源：</strong>{{ rp.rollupStatus.value.sources.join('、') || '無' }}</p>
          <p>
            <strong>涵蓋期間：</strong>
            {{ rp.rollupStatus.value.coverage.from ?? '無資料' }} ~ {{ rp.rollupStatus.value.coverage.to ?? '無資料' }}
          </p>
          <div class="rollup-badges">
            <GBadge tone="success">已完成 {{ rp.rollupStatus.value.okCount }} 筆</GBadge>
            <GBadge tone="neutral">無資料 {{ rp.rollupStatus.value.nodataCount ?? 0 }} 筆</GBadge>
            <GBadge :tone="(rp.rollupStatus.value.failedCount ?? rp.rollupStatus.value.failedDays.length) > 0 ? 'danger' : 'neutral'">
              失敗 {{ rp.rollupStatus.value.failedCount ?? rp.rollupStatus.value.failedDays.length }} 筆
            </GBadge>
          </div>
          <p v-if="(rp.rollupStatus.value.nodataCount ?? 0) > 0" class="muted">
            無資料代表該日期超過原始資料保留期或早於來源最早資料，屬正常現象（不計為錯誤、不會自動重試，報告中仍標示資料不足）。
          </p>
          <p v-if="rp.rollupStatus.value.missingDays.length">
            <strong>缺漏日期（{{ rp.rollupStatus.value.missingDays.length }}）：</strong>
            {{ rp.rollupStatus.value.missingDays.slice(0, 10).join('、') }}
          </p>
          <GAlert v-if="rp.rollupStatus.value.lastError" tone="danger">
            最後錯誤（{{ rp.rollupStatus.value.lastError.day }} / {{ rp.rollupStatus.value.lastError.source }}）：{{ rp.rollupStatus.value.lastError.error }}
          </GAlert>
        </template>
        <GAlert v-if="rp.backfillMsg.value" tone="success">{{ rp.backfillMsg.value }}</GAlert>
      </div>
      <template #footer>
        <GButton variant="ghost" @click="rollupModalOpen = false">關閉</GButton>
        <GButton variant="secondary" :loading="rp.rollupLoading.value" @click="rp.startBackfill(30)">回補近 30 天</GButton>
        <GButton variant="primary" :loading="rp.rollupLoading.value" @click="rp.startBackfill(89)">回補近 89 天</GButton>
      </template>
    </GModal>
  </div>
</template>

<style scoped>
.rp-page {
  display: flex;
  flex-direction: column;
  gap: 14px;
}
.rp-toolbar {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 12px;
  flex-wrap: wrap;
}
.rp-controls,
.rp-actions,
.rp-header-right,
.sec-btns {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.rp-header {
  display: flex;
  justify-content: space-between;
  align-items: flex-start;
  gap: 12px;
  flex-wrap: wrap;
}
.rp-vpn-kpis {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 8px;
  margin-bottom: 10px;
}
.rp-vpn-kpis-3 {
  grid-template-columns: repeat(3, minmax(0, 1fr));
}
.rp-vpn-kpi {
  padding: 8px 10px;
  border-radius: 8px;
  background: var(--glass-soft);
}
.rp-vpn-val {
  font-size: 18px;
  font-weight: 700;
  margin-top: 2px;
}
.rp-title {
  margin: 0;
  font-size: 20px;
}
.rp-sub {
  margin: 4px 0 0;
  font-size: 12px;
  color: var(--fg-muted, var(--text-2));
}
.sec-head {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 8px;
  margin-bottom: 8px;
}
.sec-head h3,
.rp-sec h3 {
  margin: 0 0 8px;
  font-size: 14px;
}
.sec-head h3 {
  margin-bottom: 0;
}
.rp-kpi-grid {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 10px;
}
.rp-grid2 {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 12px;
}
@media (max-width: 960px) {
  .rp-kpi-grid {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
  .rp-grid2 {
    grid-template-columns: 1fr;
  }
}
.kpi-label {
  font-size: 12px;
  color: var(--fg-muted, var(--text-2));
}
.kpi-val {
  font-size: 22px;
  font-weight: 700;
  font-variant-numeric: tabular-nums;
  margin: 4px 0;
}
.kpi-unit {
  font-size: 12px;
  font-weight: 400;
  margin-left: 3px;
}
.insufficient,
.rp-insufficient {
  font-size: 14px;
  color: var(--fg-muted, var(--text-3));
}
.rp-insufficient {
  padding: 40px 12px;
  text-align: center;
}
.kpi-meta {
  font-size: 11px;
  display: flex;
  gap: 6px;
  flex-wrap: wrap;
}
.kpi-delta.is-danger {
  color: var(--c-danger, #e0483e);
  font-weight: 600;
}
.kpi-delta.is-success {
  color: var(--c-success, #12a150);
  font-weight: 600;
}
.kpi-prev,
.muted {
  font-size: 12px;
  color: var(--fg-muted, var(--text-2));
}
.summary-text,
.summary-print {
  margin: 0;
  white-space: pre-wrap;
  line-height: 1.6;
  font-size: 14px;
}
.print-only {
  display: none;
}
.rp-state {
  padding: 32px;
  text-align: center;
  color: var(--fg-muted, var(--text-2));
}
.rollup-box {
  display: flex;
  flex-direction: column;
  gap: 8px;
  font-size: 13px;
}
.rollup-box p {
  margin: 0;
}
.rollup-badges {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}

/* 企劃 §4.8、§7:A4 橫式列印、強制淺色、隱藏選單與按鈕、圖表不被切半 */
/* @page、應用外殼與淺色主題見全域 ui/styles/base.css(B10:scoped 樣式管不到外殼) */
@media print {
  .no-print {
    display: none !important;
  }
  .print-only {
    display: block !important;
  }
  .rp-page {
    background: #ffffff !important;
    color: #111111 !important;
    gap: 10px;
  }
  .rp-sec {
    break-inside: avoid;
    page-break-inside: avoid;
    box-shadow: none !important;
    border: 1px solid #d0d7de !important;
    background: #ffffff !important;
  }
  .rp-kpi-grid {
    grid-template-columns: repeat(4, minmax(0, 1fr)) !important;
  }
  .rp-grid2 {
    grid-template-columns: repeat(2, minmax(0, 1fr)) !important;
  }
}
</style>
