<script setup lang="ts">
/**
 * 事件處理頁(IR-2;docs/INCIDENT-REPORT-PLAN.md §3.10)。
 *   - 頂部切換檢視:清單(IR-2)/ 時間線(IR-3)/ 日曆(IR-3)
 *   - 4 張 KPI 指標卡:未結案、處理中、本週新增、本週結案
 *   - 篩選列 + 事件清單表格 + 右側詳情抽屜(含迷你時間線、證據快照、不可變處理時間軸)
 */
import { onMounted, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import {
  CATEGORY_LABELS,
  formatElapsed,
  formatTaipeiTime,
  SEVERITY_META,
  SOURCE_LABELS,
  STATUS_META,
  type CreateIncidentPayload,
  type TimelineGroupBy,
  type TimelineZoom,
} from '@/api/incident';
import IncidentCalendarView from '@/components/incident/IncidentCalendarView.vue';
import IncidentCreateModal from '@/components/incident/IncidentCreateModal.vue';
import IncidentDetailDrawer from '@/components/incident/IncidentDetailDrawer.vue';
import IncidentTimelineView from '@/components/incident/IncidentTimelineView.vue';
import { useIncidents } from '@/composables/useIncidents';

const route = useRoute();
const router = useRouter();
const inc = useIncidents();
const viewMode = ref<'list' | 'timeline' | 'calendar'>('list');
const createOpen = ref(false);

/** B11:支援 /ops/incidents?id=<事件單號或 id> 自動開啟抽屜;關閉時移除 id 參數 */
const VALID_INCIDENT_ID_RE = /^(INC-\d{4}-\d+|\d+)$/i;

function queryIncidentId(): string {
  const raw = route.query?.id;
  return typeof raw === 'string' ? raw.trim() : '';
}

function openFromQueryId(id: string) {
  if (!id) return;
  if (!VALID_INCIDENT_ID_RE.test(id)) {
    inc.selectedId.value = null;
    inc.detail.value = null;
    inc.versionConflict.value = false;
    inc.detailLoading.value = false;
    inc.detailError.value = `事件單編號格式不正確（${id}），請確認連結是否完整。`;
    inc.drawerOpen.value = true;
    return;
  }
  void inc.openDetail(id);
}

const viewOptions = [
  { value: 'list', label: '清單' },
  { value: 'timeline', label: '時間線' },
  { value: 'calendar', label: '日曆' },
];

const statusOptions = [
  { value: '', label: '全部狀態' },
  ...Object.entries(STATUS_META).map(([value, m]) => ({ value, label: m.label })),
];
const severityOptions = [
  { value: '', label: '全部嚴重度' },
  ...Object.entries(SEVERITY_META).map(([value, m]) => ({ value, label: m.label })),
];
const categoryOptions = [
  { value: '', label: '全部類別' },
  ...Object.entries(CATEGORY_LABELS).map(([value, label]) => ({ value, label })),
];
const sourceOptions = [
  { value: '', label: '全部來源' },
  ...Object.entries(SOURCE_LABELS).map(([value, label]) => ({ value, label })),
];

function refreshActiveView() {
  if (viewMode.value === 'timeline') void inc.refreshTimeline();
  else if (viewMode.value === 'calendar') void inc.refreshCalendar();
  else void inc.refreshList();
}

function applyFilter() {
  inc.filters.page = 1;
  if (viewMode.value === 'timeline') void inc.refreshTimeline();
  else void inc.refreshList();
}

function clearFilter() {
  inc.resetFilters();
  refreshActiveView();
}

function gotoPage(p: number) {
  inc.filters.page = p;
  void inc.refreshList();
}

function onZoomChange(z: TimelineZoom) {
  inc.timelineZoom.value = z;
  void inc.refreshTimeline();
}

function onGroupByChange(g: TimelineGroupBy) {
  inc.timelineGroupBy.value = g;
}

function onPickCalendarDay(day: string) {
  viewMode.value = 'list';
  inc.filterByDay(day);
}

async function onCreate(payload: CreateIncidentPayload) {
  await inc.create(payload);
  createOpen.value = false;
  if (viewMode.value === 'timeline') void inc.refreshTimeline();
  else if (viewMode.value === 'calendar') void inc.refreshCalendar();
}

watch(viewMode, (mode) => {
  if (mode === 'timeline') void inc.refreshTimeline();
  else if (mode === 'calendar') void inc.refreshCalendar();
});

watch(
  () => route.query?.id,
  () => {
    const id = queryIncidentId();
    if (id && (!inc.drawerOpen.value || inc.selectedId.value !== id)) {
      openFromQueryId(id);
    }
  },
);

watch(
  () => inc.drawerOpen.value,
  (open) => {
    if (!open && route.query?.id !== undefined) {
      const nextQuery = { ...route.query };
      delete nextQuery.id;
      void router.replace({ query: nextQuery });
    }
  },
);

onMounted(() => {
  void inc.refreshList();
  const id = queryIncidentId();
  if (id) openFromQueryId(id);
});
</script>

<template>
  <div class="inc-page">
    <!-- 頂部工具列 -->
    <div class="toolbar">
      <GSegmented v-model="viewMode" :options="viewOptions" />
      <div class="toolbar-actions">
        <GButton v-if="inc.canWrite.value" tone="primary" icon="plus" @click="createOpen = true">新增事件單</GButton>
        <GButton
          variant="ghost"
          icon="refresh"
          :loading="inc.loading.value || inc.timelineLoading.value || inc.calendarLoading.value"
          @click="refreshActiveView()"
        >
          重新整理
        </GButton>
      </div>
    </div>

    <GAlert v-if="inc.error.value" tone="danger">{{ inc.error.value }}</GAlert>

    <!-- 4 張指標卡(§3.10) -->
    <div class="kpi-grid">
      <GStatCard label="未結案" :value="inc.openCount.value ?? '—'" tone="warning" icon="alert" />
      <GStatCard label="處理中" :value="inc.stats.value?.investigating ?? '—'" tone="primary" icon="activity" />
      <GStatCard label="本週新增" :value="inc.stats.value?.opened ?? '—'" tone="info" icon="ticket" />
      <GStatCard label="本週結案" :value="inc.stats.value?.resolved ?? '—'" tone="success" icon="check-circle" />
    </div>

    <!-- 篩選列 -->
    <GCard padding="sm">
      <div class="filter-bar">
        <GSelect v-model="inc.filters.status" :options="statusOptions" @update:model-value="applyFilter" />
        <GSelect v-model="inc.filters.severity" :options="severityOptions" @update:model-value="applyFilter" />
        <GSelect v-model="inc.filters.category" :options="categoryOptions" @update:model-value="applyFilter" />
        <GSelect v-model="inc.filters.source" :options="sourceOptions" @update:model-value="applyFilter" />
        <GInput v-model="inc.filters.q" placeholder="搜尋標題 / 編號 / IP / 帳號" @keyup.enter="applyFilter" />
        <GButton size="sm" tone="primary" @click="applyFilter">查詢</GButton>
        <GButton size="sm" variant="ghost" @click="clearFilter">重設</GButton>
        <span v-if="inc.dayFilter.value" class="day-chip">
          日期：{{ inc.dayFilter.value }}
          <GButton size="sm" variant="ghost" @click="inc.clearDayFilter()">清除</GButton>
        </span>
      </div>
    </GCard>

    <!-- 清單檢視 -->
    <GCard v-if="viewMode === 'list'" padding="none">
      <div v-if="inc.loading.value && !inc.items.value.length" class="state-pad">載入中…</div>
      <GEmpty v-else-if="!inc.items.value.length" title="目前沒有符合條件的事件單" />
      <div v-else class="table-wrap">
        <table class="inc-table">
          <thead>
            <tr>
              <th>編號</th>
              <th>嚴重度</th>
              <th>標題</th>
              <th>類別</th>
              <th>來源</th>
              <th>負責人</th>
              <th>狀態</th>
              <th>建立時間</th>
              <th>經過時間</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="row in inc.items.value" :key="row.id" class="inc-row" @click="inc.openDetail(row.id)">
              <td class="mono">{{ row.id }}</td>
              <td>
                <GBadge :tone="SEVERITY_META[row.severity].tone">{{ SEVERITY_META[row.severity].label }}</GBadge>
              </td>
              <td class="title-col">{{ row.title }}</td>
              <td>{{ CATEGORY_LABELS[row.category] }}</td>
              <td>
                <div class="src-badges">
                  <GBadge v-for="s in row.sources" :key="s" tone="info">{{ SOURCE_LABELS[s] ?? s.toUpperCase() }}</GBadge>
                  <span v-if="!row.sources.length" class="muted">手動</span>
                </div>
              </td>
              <td>{{ row.assignee ? `${row.assignee.emp} ${row.assignee.name}` : '—' }}</td>
              <td>
                <GBadge :tone="STATUS_META[row.status].tone">{{ STATUS_META[row.status].label }}</GBadge>
              </td>
              <td class="mono">{{ formatTaipeiTime(row.openedAt) }}</td>
              <td>{{ formatElapsed(row.openedAt, row.resolvedAt) }}</td>
            </tr>
          </tbody>
        </table>
      </div>
      <div v-if="inc.total.value > 0" class="pager">
        <span class="muted">共 {{ inc.total.value }} 筆 · 第 {{ inc.filters.page }} / {{ inc.totalPages.value }} 頁</span>
        <div class="pager-btns">
          <GButton size="sm" variant="ghost" :disabled="inc.filters.page <= 1" @click="gotoPage(inc.filters.page - 1)">上一頁</GButton>
          <GButton size="sm" variant="ghost" :disabled="inc.filters.page >= inc.totalPages.value" @click="gotoPage(inc.filters.page + 1)">下一頁</GButton>
        </div>
      </div>
    </GCard>

    <!-- 時間線(甘特圖)檢視(IR-3;§3.9) -->
    <IncidentTimelineView
      v-else-if="viewMode === 'timeline'"
      :items="inc.timelineItems.value"
      :truncated="inc.timelineTruncated.value"
      :loading="inc.timelineLoading.value"
      :error="inc.timelineError.value"
      :zoom="inc.timelineZoom.value"
      :group-by="inc.timelineGroupBy.value"
      :range-from-ms="inc.timelineRange.value.fromMs"
      :range-to-ms="inc.timelineRange.value.toMs"
      :range-label="inc.timelineRange.value.label"
      @update:zoom="onZoomChange"
      @update:group-by="onGroupByChange"
      @shift="inc.shiftTimeline($event)"
      @today="inc.jumpTimelineToday()"
      @select="inc.openDetail($event)"
    />

    <!-- 日曆檢視(IR-3;§3.9) -->
    <IncidentCalendarView
      v-else
      :month="inc.calendarMonth.value"
      :days="inc.calendarDays.value"
      :loading="inc.calendarLoading.value"
      :error="inc.calendarError.value"
      @shift="inc.shiftCalendarMonth($event)"
      @this-month="inc.jumpCalendarThisMonth()"
      @pick-day="onPickCalendarDay"
    />

    <!-- 新增事件單 -->
    <IncidentCreateModal v-model:open="createOpen" :saving="inc.saving.value" @submit="onCreate" />

    <!-- 單張詳情抽屜 -->
    <IncidentDetailDrawer
      v-model="inc.drawerOpen.value"
      :incident="inc.detail.value"
      :loading="inc.detailLoading.value"
      :saving="inc.saving.value"
      :error="inc.detailError.value"
      :version-conflict="inc.versionConflict.value"
      :can-write="inc.canWrite.value"
      @reload="inc.reloadDetail()"
      @update="inc.update($event)"
      @add-entry="inc.addEntry($event.type, $event.text)"
    />
  </div>
</template>

<style scoped>
.inc-page {
  display: flex;
  flex-direction: column;
  gap: 14px;
}
.toolbar {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 12px;
  flex-wrap: wrap;
}
.toolbar-actions {
  display: flex;
  gap: 8px;
}
.kpi-grid {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 12px;
}
@media (max-width: 960px) {
  .kpi-grid {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
}
.filter-bar {
  display: flex;
  gap: 8px;
  flex-wrap: wrap;
  align-items: center;
}
.day-chip {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 2px 8px;
  border-radius: 6px;
  font-size: 12px;
  background: var(--bg-hover, rgba(128, 128, 128, 0.1));
}
.table-wrap {
  overflow-x: auto;
}
.inc-table {
  width: 100%;
  border-collapse: collapse;
  font-size: 13px;
}
.inc-table th,
.inc-table td {
  padding: 10px 12px;
  text-align: left;
  border-bottom: 1px solid var(--border);
  white-space: nowrap;
}
.inc-table th {
  font-size: 12px;
  color: var(--fg-muted);
  font-weight: 600;
}
.inc-row {
  cursor: pointer;
}
.inc-row:hover {
  background: var(--bg-hover, rgba(128, 128, 128, 0.06));
}
.title-col {
  white-space: normal;
  min-width: 200px;
  font-weight: 500;
}
.mono {
  font-variant-numeric: tabular-nums;
}
.src-badges {
  display: flex;
  gap: 4px;
  flex-wrap: wrap;
}
.muted {
  font-size: 12px;
  color: var(--fg-muted);
}
.state-pad {
  padding: 24px;
  text-align: center;
  color: var(--fg-muted);
}
.pager {
  display: flex;
  justify-content: space-between;
  align-items: center;
  padding: 10px 12px;
}
.pager-btns {
  display: flex;
  gap: 6px;
}
</style>
