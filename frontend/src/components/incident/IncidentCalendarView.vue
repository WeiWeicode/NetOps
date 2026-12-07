<script setup lang="ts">
/**
 * 事件月曆檢視(IR-3;docs/INCIDENT-REPORT-PLAN.md §3.9)。
 *   - ECharts calendar 座標 + heatmap 底色(PA 每日威脅量)+ custom 格內文字
 *   - 每天顯示「新增 N / 結案 M」與最高嚴重度色點
 *   - 沒有每日統計資料的日子(threatCount === null)不上色並標「無資料」,不當成 0
 *   - 點日期 → emit('pick-day', day) 切回清單篩選當天事件單
 */
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import type { CalendarDay } from '@/api/incident';
import GEChart from '@/ui/charts/GEChart.vue';
import type { ChartPick } from '@/ui/charts/viz-types';
import { buildCalendarOption, calendarChartHeight, type ChartThemeTokens } from './timelineOption';

const props = defineProps<{
  month: string;
  days: CalendarDay[];
  loading: boolean;
  error: string | null;
}>();

const emit = defineEmits<{
  (e: 'shift', delta: number): void;
  (e: 'this-month'): void;
  (e: 'pick-day', day: string): void;
}>();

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
  heatLow: token('--heat-1', 'rgba(47,125,225,0.10)'),
  heatHigh: token('--heat-4', 'rgba(224,72,62,0.36)'),
}));

const option = computed(() =>
  buildCalendarOption({
    month: props.month,
    days: props.days,
    tokens: tokens.value,
  }),
);

/** B7:依當月週數決定高度,第一週與最後一週不被切掉 */
const chartHeight = computed(() => `${calendarChartHeight(props.month)}px`);

const missingThreatCount = computed(() => props.days.filter((d) => d.threatCount === null).length);

function onPick(p: ChartPick) {
  const data = p.data as { day?: string } | [string, number] | undefined;
  const day = Array.isArray(data) ? data[0] : data?.day;
  if (day && /^\d{4}-\d{2}-\d{2}$/.test(day)) emit('pick-day', day);
}
</script>

<template>
  <GCard padding="md">
    <div class="cal-head">
      <div class="cal-nav">
        <GButton size="sm" variant="ghost" @click="emit('shift', -1)">上一月</GButton>
        <span class="cal-month">{{ month }}</span>
        <GButton size="sm" variant="ghost" @click="emit('shift', 1)">下一月</GButton>
        <GButton size="sm" variant="ghost" @click="emit('this-month')">本月</GButton>
      </div>
      <div class="cal-legend">
        <span class="lg-item"><span class="lg-heat" />底色深淺＝PA 威脅量（無資料不上色）</span>
        <span class="lg-item"><span class="lg-sev lg-crit" />嚴重</span>
        <span class="lg-item"><span class="lg-sev lg-high" />高</span>
        <span class="lg-item"><span class="lg-sev lg-med" />中</span>
        <span class="lg-item"><span class="lg-sev lg-low" />低</span>
      </div>
    </div>

    <GAlert v-if="error" tone="danger" class="cal-alert">{{ error }}</GAlert>
    <p v-if="!loading && days.length && missingThreatCount === days.length" class="cal-note">
      本月尚無每日統計資料，各日格底色不上色並標示「無資料」。點擊任一日期可切換回清單查看該日事件單。
    </p>

    <div v-if="loading && !days.length" class="cal-state">載入月曆中…</div>
    <GEmpty v-else-if="!days.length" title="無法載入本月日曆資料" />
    <GEChart
      v-else
      chart="incident-calendar"
      :option="option"
      :height="chartHeight"
      :loading="loading"
      ariaLabel="事件月曆與每日威脅量圖表"
      @pick="onPick"
    />
  </GCard>
</template>

<style scoped>
.cal-head {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 12px;
  flex-wrap: wrap;
  margin-bottom: 10px;
}
.cal-nav,
.cal-legend {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
}
.cal-month {
  font-size: 15px;
  font-weight: 700;
  font-variant-numeric: tabular-nums;
  min-width: 78px;
  text-align: center;
}
.cal-legend {
  font-size: 12px;
  color: var(--fg-muted, var(--text-2));
}
.lg-item {
  display: inline-flex;
  align-items: center;
  gap: 5px;
}
.lg-heat {
  display: inline-block;
  width: 24px;
  height: 10px;
  border-radius: 2px;
  background: linear-gradient(90deg, var(--heat-1, rgba(47, 125, 225, 0.12)), var(--heat-4, rgba(224, 72, 62, 0.36)));
}
.lg-sev {
  display: inline-block;
  width: 8px;
  height: 8px;
  border-radius: 50%;
}
.lg-crit {
  background: var(--c-danger, #e0483e);
}
.lg-high {
  background: var(--c-warning, #e0901a);
}
.lg-med {
  background: var(--c-info, #2f7de1);
}
.lg-low {
  background: var(--c-cyan, #0891b2);
}
.cal-alert {
  margin-bottom: 10px;
}
.cal-note {
  margin: 0 0 10px;
  font-size: 12px;
  color: var(--fg-muted, var(--text-2));
}
.cal-state {
  padding: 28px;
  text-align: center;
  color: var(--fg-muted, var(--text-2));
}
</style>
