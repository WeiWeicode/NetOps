<script setup lang="ts">
/**
 * NAS 活動熱力圖頁（NS-9；docs/NAS-SYSLOG-PLAN.md §6.1、NQ8）：
 *   - 支援年 / 月 / 日 / 星期 × 小時（granularity），指標 all / auth / file / config / backup / delete / rename
 *   - viewer 只能檢視格子計數與 tooltip；只有具備 netops.nas-log.read 的 admin 點格才會開啟時段明細抽屜
 *   - 處理 422 NETOPS_HEATMAP_OUT_OF_RETENTION 與 503 NETOPS_CLICKHOUSE_UNAVAILABLE
 */
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { useRouter } from 'vue-router';
import { fmtTime } from '@/api/format';
import { ApiError, can, describeError } from '@/api/gateway';
import {
  formatNasFileSize,
  formatNasMovePath,
  isNasWeekHeatmap,
  nasApi,
  type NasEventItem,
  type NasFileOpItem,
  type NasHeatCell,
  type NasHeatGranularity,
  type NasHeatMetric,
  type NasHeatmapResponse,
} from '@/api/nas';
import { API, NETOPS } from '@/api/perms';
import { plusSeconds } from '@/composables/vizTime';
import type { Column } from '@/ui/components/GTable.vue';
import NasHeatmapGrid from './NasHeatmapGrid.vue';

const router = useRouter();

const granularity = ref<NasHeatGranularity>('month');
const metric = ref<NasHeatMetric>('all');
const date = ref<string>(new Date(Date.now() + 8 * 3_600_000).toISOString().slice(0, 10));
const weeks = ref<string>('4');

const loading = ref(false);
const error = ref('');
const data = ref<NasHeatmapResponse | null>(null);

const canOpenSlice = computed(() => can(API.nasLogRead));
const canEventsPage = computed(() => can(NETOPS.nasEvents));

// 時段明細抽屜（僅 admin）
const sliceOpen = ref(false);
const sliceRange = ref<{ from: string; to: string; label: string } | null>(null);
const sliceLoading = ref(false);
const sliceError = ref('');
const sliceEvents = ref<NasEventItem[]>([]);
const sliceFileOps = ref<NasFileOpItem[]>([]);
const selectedKey = ref<string | null>(null);

const granOptions = [
  { value: 'year', label: '年（日格）' },
  { value: 'month', label: '月（時格）' },
  { value: 'day', label: '日（5 分格）' },
  { value: 'week', label: '星期 × 小時' },
];

const metricOptions = [
  { value: 'all', label: '全部活動' },
  { value: 'auth', label: '驗證事件' },
  { value: 'file', label: '檔案操作' },
  { value: 'delete', label: '檔案刪除' },
  { value: 'rename', label: '改名 / 搬移' },
  { value: 'config', label: '組態異動' },
  { value: 'backup', label: '備份與系統' },
];

const weekOptions = [
  { value: '2', label: '近 2 週' },
  { value: '4', label: '近 4 週' },
  { value: '8', label: '近 8 週' },
  { value: '13', label: '近 13 週' },
];

const eventCols: Column[] = [
  { key: 'time', label: '時間', width: '160px', mono: true },
  { key: 'category', label: '分類', width: '90px' },
  { key: 'action', label: '動作', width: '110px', mono: true },
  { key: 'account', label: '帳號', mono: true },
  { key: 'srcIp', label: '來源 IP', mono: true },
  { key: 'target', label: '對象' },
];

const fileCols: Column[] = [
  { key: 'time', label: '時間', width: '160px', mono: true },
  { key: 'action', label: '動作', width: '90px', mono: true },
  { key: 'account', label: '帳號', mono: true },
  { key: 'share', label: '共用資料夾' },
  { key: 'path', label: '路徑' },
  { key: 'fileSizeBytes', label: '大小', width: '90px', align: 'right', mono: true },
];

let ctl: AbortController | null = null;
let sliceCtl: AbortController | null = null;

async function load() {
  ctl?.abort();
  ctl = new AbortController();
  loading.value = true;
  error.value = '';
  try {
    data.value = await nasApi.heatmap(
      {
        granularity: granularity.value,
        metric: metric.value,
        date: date.value || undefined,
        weeks: granularity.value === 'week' ? Number(weeks.value) || 4 : undefined,
      },
      ctl.signal,
    );
  } catch (e) {
    if ((e as Error)?.name === 'AbortError') return;
    if (e instanceof ApiError && e.code === 'NETOPS_HEATMAP_OUT_OF_RETENTION') {
      error.value = describeError(e);
    } else {
      error.value = describeError(e);
    }
    data.value = null;
  } finally {
    loading.value = false;
  }
}

async function openSlice(cell: NasHeatCell) {
  if (!canOpenSlice.value || cell.v === null) return;
  const sec = data.value && !isNasWeekHeatmap(data.value) ? data.value.bucketSeconds : 300;
  const from = cell.t;
  const to = plusSeconds(cell.t, sec);
  selectedKey.value = cell.t;
  sliceRange.value = { from, to, label: `${fmtTime(from)} ～ ${fmtTime(to)}` };
  sliceOpen.value = true;
  sliceLoading.value = true;
  sliceError.value = '';
  sliceEvents.value = [];
  sliceFileOps.value = [];
  sliceCtl?.abort();
  sliceCtl = new AbortController();
  try {
    const [evRes, foRes] = await Promise.all([
      nasApi.events({ from, to, page: 1, pageSize: 20 }, sliceCtl.signal),
      nasApi.fileOps({ from, to, page: 1, pageSize: 20 }, sliceCtl.signal),
    ]);
    sliceEvents.value = evRes.items;
    sliceFileOps.value = foRes.items;
  } catch (e) {
    if ((e as Error)?.name === 'AbortError') return;
    sliceError.value = describeError(e);
  } finally {
    sliceLoading.value = false;
  }
}

function drillToDay(cell: NasHeatCell) {
  date.value = cell.t.slice(0, 10);
  granularity.value = 'day';
}

function jumpToEvents() {
  if (!sliceRange.value) return;
  sliceOpen.value = false;
  void router.push({ path: '/nas/events', query: { from: sliceRange.value.from, to: sliceRange.value.to } });
}

watch([granularity, metric, date, weeks], () => void load());
onMounted(() => void load());
onBeforeUnmount(() => {
  ctl?.abort();
  sliceCtl?.abort();
});
</script>

<template>
  <div class="nas-page">
    <GCard padding="sm">
      <div class="nas-controls">
        <GSegmented v-model="granularity" :options="granOptions" size="sm" />
        <GSelect v-model="metric" :options="metricOptions" aria-label="指標" />
        <GInput v-model="date" type="date" aria-label="基準日期" />
        <GSelect v-if="granularity === 'week'" v-model="weeks" :options="weekOptions" aria-label="週數" />
        <div class="spacer" />
        <GButton size="sm" variant="ghost" icon="refresh" :loading="loading" @click="load">重新整理</GButton>
      </div>
    </GCard>

    <GAlert v-if="error" tone="danger">{{ error }}</GAlert>

    <GAlert v-if="!canOpenSlice" tone="info">
      檢視模式：僅顯示統計計數與格子提示；點擊檢視時段明細限具備 NAS 日誌查詢權限之網管。
    </GAlert>

    <GCard title="NAS 活動熱力圖" icon="activity" :subtitle="data ? `範圍：${data.from.slice(0, 10)} ～ ${data.to.slice(0, 10)}` : ''">
      <template #actions>
        <span v-if="data?.coverage.since" class="xs muted">資料起點：{{ data.coverage.since.slice(0, 10) }}</span>
      </template>

      <NasHeatmapGrid
        v-if="data"
        :granularity="data.granularity"
        :metric="data.metric"
        :from="data.from"
        :to="data.to"
        :time-cells="isNasWeekHeatmap(data) ? [] : data.cells"
        :week-cells="isNasWeekHeatmap(data) ? data.cells : []"
        :loading="loading"
        :selected-key="selectedKey"
        :can-open-slice="canOpenSlice"
        @select-time="openSlice"
        @drill-time="drillToDay"
      />
      <GEmpty v-else-if="!loading && !error" title="沒有熱力圖資料" />
    </GCard>

    <!-- 時段明細抽屜（僅 admin 可觸發） -->
    <GModal v-model:open="sliceOpen" title="時段明細" :subtitle="sliceRange?.label" icon="clock" width="880px">
      <GAlert v-if="sliceError" tone="danger">{{ sliceError }}</GAlert>
      <div class="slice-section">
        <h4>驗證 / 系統事件（前 20 筆）</h4>
        <GTable :columns="eventCols" :rows="sliceEvents" row-key="seqId" :loading="sliceLoading" :page-size="0" dense empty-title="此時段無事件">
          <template #cell-time="{ row }"><span class="mono">{{ fmtTime(row.time) }}</span></template>
        </GTable>
      </div>
      <div class="slice-section">
        <h4>檔案操作明細（前 20 筆）</h4>
        <GTable :columns="fileCols" :rows="sliceFileOps" row-key="seqId" :loading="sliceLoading" :page-size="0" dense empty-title="此時段無檔案操作">
          <template #cell-time="{ row }"><span class="mono">{{ fmtTime(row.time) }}</span></template>
          <template #cell-path="{ row }"><span class="mono break-all">{{ formatNasMovePath(row.path, row.pathTo) }}</span></template>
          <template #cell-fileSizeBytes="{ row }">{{ formatNasFileSize(row.fileSizeBytes) }}</template>
        </GTable>
      </div>
      <template #footer>
        <GButton v-if="canEventsPage" variant="primary" size="sm" icon="search" @click="jumpToEvents">前往事件查詢頁檢視完整明細</GButton>
        <GButton variant="ghost" size="sm" @click="sliceOpen = false">關閉</GButton>
      </template>
    </GModal>
  </div>
</template>

<style scoped>
.nas-page {
  display: flex;
  flex-direction: column;
  gap: 16px;
}
.nas-controls {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 10px;
}
.spacer {
  flex: 1;
}
.slice-section {
  display: flex;
  flex-direction: column;
  gap: 8px;
  margin-bottom: 14px;
}
.slice-section h4 {
  margin: 0;
  font-size: var(--fs-sm);
}
.break-all {
  word-break: break-all;
}
</style>
