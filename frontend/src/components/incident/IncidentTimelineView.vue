<script setup lang="ts">
/**
 * 事件時間線(甘特圖)檢視(IR-3;docs/INCIDENT-REPORT-PLAN.md §3.9)。
 *   - 縮放:週 / 月 / 季 + 拖曳平移(dataZoom) + 今天垂直線
 *   - 分組:依來源(PA / AD / 手動)或依類別切換
 *   - 每條分兩段:發生到發現(半透明) + 處理中(嚴重度色,未結案斜線延伸到今天)
 *   - 處理紀錄點(scatter)滑過顯示時間、人、類型、前 50 字;點條開啟單張詳情抽屜
 */
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import type { TimelineGroupBy, TimelineItem, TimelineZoom } from '@/api/incident';
import GEChart from '@/ui/charts/GEChart.vue';
import type { ChartPick } from '@/ui/charts/viz-types';
import { buildTimelineOption, type ChartThemeTokens } from './timelineOption';

const props = defineProps<{
  items: TimelineItem[];
  truncated: boolean;
  loading: boolean;
  error: string | null;
  zoom: TimelineZoom;
  groupBy: TimelineGroupBy;
  rangeFromMs: number;
  rangeToMs: number;
  rangeLabel: string;
  nowMs?: number;
}>();

const emit = defineEmits<{
  (e: 'update:zoom', v: TimelineZoom): void;
  (e: 'update:groupBy', v: TimelineGroupBy): void;
  (e: 'shift', dir: -1 | 1): void;
  (e: 'today'): void;
  (e: 'select', incidentId: string): void;
}>();

const zoomOptions = [
  { value: 'week', label: '週' },
  { value: 'month', label: '月' },
  { value: 'quarter', label: '季' },
];

const groupOptions = [
  { value: 'source', label: '依來源' },
  { value: 'category', label: '依類別' },
];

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
  heatHigh: token('--heat-4', 'rgba(224,72,62,0.42)'),
}));

const built = computed(() =>
  buildTimelineOption({
    items: props.items,
    groupBy: props.groupBy,
    fromMs: props.rangeFromMs,
    toMs: props.rangeToMs,
    nowMs: props.nowMs ?? Date.now(),
    tokens: tokens.value,
  }),
);

const chartHeight = computed(() => `${Math.max(260, Math.min(760, built.value.rowCount * 36 + 96))}px`);

function onPick(p: ChartPick) {
  const data = p.data as { incidentId?: string } | undefined;
  if (data?.incidentId) emit('select', data.incidentId);
}
</script>

<template>
  <GCard padding="md">
    <div class="tl-head">
      <div class="tl-controls">
        <GSegmented
          :model-value="zoom"
          :options="zoomOptions"
          @update:model-value="emit('update:zoom', $event as TimelineZoom)"
        />
        <GSegmented
          :model-value="groupBy"
          :options="groupOptions"
          @update:model-value="emit('update:groupBy', $event as TimelineGroupBy)"
        />
      </div>
      <div class="tl-nav">
        <GButton size="sm" variant="ghost" @click="emit('shift', -1)">上一期</GButton>
        <span class="tl-range-label">{{ rangeLabel }}</span>
        <GButton size="sm" variant="ghost" @click="emit('shift', 1)">下一期</GButton>
        <GButton size="sm" variant="ghost" @click="emit('today')">回到今天</GButton>
      </div>
    </div>

    <div class="tl-legend">
      <span class="lg-item"><span class="lg-swatch lg-occur" />發生到發現</span>
      <span class="lg-item"><span class="lg-swatch lg-solid" />處理中(嚴重度色)</span>
      <span class="lg-item"><span class="lg-swatch lg-open" />未結案(延伸至今天)</span>
      <span class="lg-item"><span class="lg-dot" />處理紀錄</span>
      <span class="lg-item"><span class="lg-today" />今天</span>
    </div>

    <GAlert v-if="error" tone="danger" class="tl-alert">{{ error }}</GAlert>
    <GAlert v-if="truncated" tone="warning" class="tl-alert">
      符合條件的事件單超過 500 張，目前僅顯示前 500 張；請縮小查詢期間或增加上方篩選條件。
    </GAlert>

    <div v-if="loading && !items.length" class="tl-state">載入時間線中…</div>
    <GEmpty v-else-if="!items.length" title="此期間內沒有符合條件的事件單" description="可切換上方期間(週 / 月 / 季)或調整篩選條件。" />
    <GEChart
      v-else
      chart="incident-timeline"
      :option="built.option"
      :height="chartHeight"
      :loading="loading"
      ariaLabel="事件單時間線甘特圖"
      @pick="onPick"
    />
  </GCard>
</template>

<style scoped>
.tl-head {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 12px;
  flex-wrap: wrap;
  margin-bottom: 10px;
}
.tl-controls,
.tl-nav {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.tl-range-label {
  font-size: 13px;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
  min-width: 110px;
  text-align: center;
}
.tl-legend {
  display: flex;
  gap: 14px;
  flex-wrap: wrap;
  font-size: 12px;
  color: var(--fg-muted, var(--text-2));
  margin-bottom: 10px;
}
.lg-item {
  display: inline-flex;
  align-items: center;
  gap: 6px;
}
.lg-swatch {
  display: inline-block;
  width: 16px;
  height: 10px;
  border-radius: 2px;
}
.lg-occur {
  background: var(--c-info, #2f7de1);
  opacity: 0.3;
}
.lg-solid {
  background: var(--c-warning, #e0901a);
}
.lg-open {
  background: repeating-linear-gradient(
    -45deg,
    var(--c-danger, #e0483e),
    var(--c-danger, #e0483e) 3px,
    rgba(255, 255, 255, 0.35) 3px,
    rgba(255, 255, 255, 0.35) 6px
  );
  border: 1px dashed var(--c-danger, #e0483e);
}
.lg-dot {
  display: inline-block;
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: var(--bg, #fff);
  border: 2px solid var(--text, #0b2233);
}
.lg-today {
  display: inline-block;
  width: 0;
  height: 12px;
  border-left: 2px dashed var(--c-danger, #e0483e);
}
.tl-alert {
  margin-bottom: 10px;
}
.tl-state {
  padding: 28px;
  text-align: center;
  color: var(--fg-muted, var(--text-2));
}
</style>
