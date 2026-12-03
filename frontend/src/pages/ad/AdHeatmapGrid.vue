<script setup lang="ts">
/**
 * AD 活動熱力圖格子元件(AV-4;比照 ui/charts/GHeatmap.vue):
 *   - 支援四種粒度:
 *     - year:7 欄(週一～週日)× 53 週由新到舊
 *     - month:28–31 欄(日)× 24 列(小時)
 *     - day:12 欄(每 5 分鐘)× 24 列(小時)
 *     - week:24 欄(00–23 時)× 7 列(週一～週日),抓非上班時段異常
 *   - v === null 顯示斜線底紋「無資料」,與 0 明確區分,點擊不開抽屜
 *   - 滑鼠懸停 / 鍵盤聚焦顯示毛玻璃 tooltip(全純文字,不用 v-html),呈現 tip 內容
 *   - 鍵盤方向鍵移動、Enter 選取、Shift+Enter 或雙擊下鑽(year / month → day)
 *   - 遵守 prefers-reduced-motion 與四種主題風格(玻璃/扁平 × 明亮/黑暗)
 */
import { computed, onBeforeUnmount, ref, watch } from 'vue';
import { fmtNum, fmtShort } from '@/api/format';
import type { AdHeatCell, AdHeatGranularity, AdHeatMetric, AdHeatWeekCell } from '@/api/adViz';
import { AD_DOW_LABELS } from '@/composables/adViz';
import { useReducedMotion } from '@/composables/useReducedMotion';
import { formatRange, plusSeconds } from '@/composables/vizTime';

const props = withDefaults(
  defineProps<{
    granularity: AdHeatGranularity;
    metric: AdHeatMetric;
    from: string;
    to: string;
    timeCells?: AdHeatCell[];
    weekCells?: AdHeatWeekCell[];
    loading?: boolean;
    selectedKey?: string | null;
  }>(),
  {
    timeCells: () => [],
    weekCells: () => [],
    loading: false,
    selectedKey: null,
  },
);

const emit = defineEmits<{
  (e: 'select-time', cell: AdHeatCell): void;
  (e: 'drill-time', cell: AdHeatCell): void;
  (e: 'select-week', cell: AdHeatWeekCell): void;
}>();

const { reduced } = useReducedMotion();

const OFFSET_MS = 8 * 3600_000;
const DAY_MS = 86_400_000;

/** 指標對應 tokens.css 既有色階變數(四種主題均已驗證 ≥ 3:1 對比) */
const COLOR_FAMILY: Record<AdHeatMetric, string> = {
  fail: 'ad',
  lockout: 'deny',
  priv: 'threat',
};

const METRIC_LABEL: Record<AdHeatMetric, string> = {
  fail: '登入失敗',
  lockout: '帳號鎖定',
  priv: '特權異動',
};

function localParts(iso: string) {
  const d = new Date(Date.parse(iso) + OFFSET_MS);
  return {
    year: d.getUTCFullYear(),
    month: d.getUTCMonth() + 1,
    day: d.getUTCDate(),
    dow: d.getUTCDay(),
    hour: d.getUTCHours(),
    minute: d.getUTCMinutes(),
  };
}

const bucketSec = computed(() => (props.granularity === 'year' ? 86400 : props.granularity === 'month' ? 3600 : 300));

const yearLead = computed(() => {
  const ms = Date.parse(props.from);
  return Number.isNaN(ms) ? 0 : (localParts(props.from).dow + 6) % 7;
});
const yearWeek = (iso: string) =>
  Math.max(0, Math.floor((Math.round((Date.parse(iso) - Date.parse(props.from)) / DAY_MS) + yearLead.value) / 7));
const lastWeek = computed(() => (props.timeCells.length ? yearWeek(props.timeCells[props.timeCells.length - 1]!.t) : 0));

const shape = computed(() => {
  if (props.granularity === 'week') return { cols: 24, rows: 7 };
  if (props.granularity === 'year') return { cols: 7, rows: Math.max(1, lastWeek.value + 1) };
  if (props.granularity === 'month') {
    const days = Math.max(1, Math.round((Date.parse(props.to) - Date.parse(props.from)) / DAY_MS));
    return { cols: days, rows: 24 };
  }
  return { cols: 12, rows: 24 };
});

interface PlacedItem {
  key: string;
  col: number;
  row: number;
  v: number | null;
  level: 0 | 1 | 2 | 3 | 4;
  label: string;
  offHours?: boolean;
  timeCell?: AdHeatCell;
  weekCell?: AdHeatWeekCell;
  style: Record<string, string | number>;
}

function cellHeatColor(level: 0 | 1 | 2 | 3 | 4): string {
  return level ? `var(--heat-${COLOR_FAMILY[props.metric]}-${level})` : 'var(--heat-empty)';
}

function timeRangeText(c: AdHeatCell): string {
  return formatRange(c.t, plusSeconds(c.t, bucketSec.value));
}

const placed = computed<PlacedItem[]>(() => {
  if (props.granularity === 'week') {
    return props.weekCells.map((c, i) => {
      const dowName = AD_DOW_LABELS[c.dow] ?? `週${c.dow + 1}`;
      const hText = `${String(c.hour).padStart(2, '0')}:00–${String((c.hour + 1) % 24).padStart(2, '0')}:00`;
      const valText = c.v === null ? '無資料' : `${METRIC_LABEL[props.metric]} ${fmtShort(c.v)}`;
      const offHours = c.dow >= 5 || c.hour < 8 || c.hour >= 19;
      return {
        key: `${c.dow}:${c.hour}`,
        col: c.hour,
        row: c.dow,
        v: c.v,
        level: c.level,
        offHours,
        weekCell: c,
        label: `${dowName} ${hText}，${valText}`,
        style: {
          gridColumn: c.hour + 1,
          gridRow: c.dow + 1,
          '--heat': cellHeatColor(c.level),
          '--delay': `${Math.min(i * 3, 280)}ms`,
        },
      };
    });
  }

  return props.timeCells.map((c, i) => {
    const l = localParts(c.t);
    const pos =
      props.granularity === 'year'
        ? { col: (l.dow + 6) % 7, row: Math.max(0, lastWeek.value - yearWeek(c.t)) }
        : props.granularity === 'month'
          ? { col: l.day - 1, row: l.hour }
          : { col: Math.floor(l.minute / 5), row: l.hour };
    const range = timeRangeText(c);
    const valText = c.v === null ? '無資料' : `${METRIC_LABEL[props.metric]} ${fmtShort(c.v)}`;
    return {
      key: c.t,
      col: pos.col,
      row: pos.row,
      v: c.v,
      level: c.level,
      timeCell: c,
      label: `${range}，${valText}`,
      style: {
        gridColumn: pos.col + 1,
        gridRow: pos.row + 1,
        '--heat': cellHeatColor(c.level),
        '--delay': `${Math.min(i * 4, 340)}ms`,
      },
    };
  });
});

const byPos = computed(() => new Map(placed.value.map((p, idx) => [`${p.col}:${p.row}`, idx])));

const colHeaders = computed(() => {
  if (props.granularity === 'week') {
    return Array.from({ length: 24 }, (_, col) => ({ col, text: String(col).padStart(2, '0') }));
  }
  if (props.granularity === 'year') {
    return AD_DOW_LABELS.map((text, col) => ({ col, text }));
  }
  if (props.granularity === 'month') {
    return Array.from({ length: shape.value.cols }, (_, col) => ({ col, text: String(col + 1) }));
  }
  return Array.from({ length: 12 }, (_, col) => ({ col, text: `:${String(col * 5).padStart(2, '0')}` }));
});

const rowHeaders = computed(() => {
  if (props.granularity === 'week') {
    return AD_DOW_LABELS.map((text, row) => ({ row, text }));
  }
  if (props.granularity === 'year') {
    const headers: { row: number; text: string }[] = [];
    const fromMs = Date.parse(props.from);
    if (Number.isNaN(fromMs)) return headers;
    let prevMonth = -1;
    let prevYear = -1;
    for (let row = 0; row < shape.value.rows; row++) {
      const w = lastWeek.value - row;
      const d = new Date(fromMs + (w * 7 - yearLead.value) * DAY_MS + OFFSET_MS);
      const y = d.getUTCFullYear();
      const m = d.getUTCMonth() + 1;
      if (m !== prevMonth) {
        if (headers.length === 0 || row - headers[headers.length - 1]!.row >= 2) {
          headers.push({ row, text: y !== prevYear ? `${y}/${String(m).padStart(2, '0')}` : `${m}月` });
          prevYear = y;
        }
        prevMonth = m;
      }
    }
    return headers;
  }
  return Array.from({ length: 24 }, (_, row) => ({ row, text: `${String(row).padStart(2, '0')}:00` }));
});

/* ───── Tooltip 與鍵盤 / 雙擊互動 ───── */

const root = ref<HTMLElement | null>(null);
const focusIndex = ref(0);
const activeItem = ref<PlacedItem | null>(null);
const tipPos = ref({ x: 0, y: 0, alignRight: false, alignBottom: false });

const DBLCLICK_MS = 240;
let clickTimer: ReturnType<typeof setTimeout> | undefined;

watch(
  () => [props.granularity, props.timeCells, props.weekCells],
  () => {
    focusIndex.value = 0;
    activeItem.value = null;
    clearTimeout(clickTimer);
  },
);

onBeforeUnmount(() => clearTimeout(clickTimer));

function showTip(item: PlacedItem, target: EventTarget | null) {
  activeItem.value = item;
  const el = target as HTMLElement | null;
  if (!el || !root.value) return;
  const rRect = root.value.getBoundingClientRect();
  const cRect = el.getBoundingClientRect();
  const x = cRect.left - rRect.left + cRect.width / 2;
  const y = cRect.top - rRect.top;
  tipPos.value = { x, y, alignRight: x > rRect.width - 170, alignBottom: y < 150 };
}

function hideTip() {
  activeItem.value = null;
}

function emitSelect(item: PlacedItem) {
  if (item.v === null) return;
  if (item.timeCell) emit('select-time', item.timeCell);
  else if (item.weekCell) emit('select-week', item.weekCell);
}

function onClick(e: MouseEvent, item: PlacedItem) {
  if (item.v === null) return;
  clearTimeout(clickTimer);
  if (e.detail > 1) return;
  if (props.granularity === 'year' || props.granularity === 'month') {
    clickTimer = setTimeout(() => emitSelect(item), DBLCLICK_MS);
  } else {
    emitSelect(item);
  }
}

function onDblClick(item: PlacedItem) {
  clearTimeout(clickTimer);
  if (item.v === null || !item.timeCell) return;
  if (props.granularity === 'year' || props.granularity === 'month') {
    emit('drill-time', item.timeCell);
  }
}

function onKeydown(e: KeyboardEvent, idx: number, item: PlacedItem) {
  if (e.key === 'Enter' || e.key === ' ') {
    e.preventDefault();
    if (item.v === null) return;
    if (e.shiftKey && item.timeCell && (props.granularity === 'year' || props.granularity === 'month')) {
      emit('drill-time', item.timeCell);
    } else {
      emitSelect(item);
    }
    return;
  }

  let dc = 0;
  let dr = 0;
  if (e.key === 'ArrowRight') dc = 1;
  else if (e.key === 'ArrowLeft') dc = -1;
  else if (e.key === 'ArrowDown') dr = 1;
  else if (e.key === 'ArrowUp') dr = -1;
  else return;

  e.preventDefault();
  const nextIdx = byPos.value.get(`${item.col + dc}:${item.row + dr}`);
  if (nextIdx === undefined) return;
  focusIndex.value = nextIdx;
  const btns = root.value?.querySelectorAll<HTMLButtonElement>('button.ad-heat__cell');
  btns?.[nextIdx]?.focus();
}
</script>

<template>
  <div
    ref="root"
    class="ad-heat"
    :class="[`is-${granularity}`, { 'is-loading': loading, 'is-reduced': reduced }]"
    @mouseleave="hideTip"
  >
    <div v-if="!placed.length" class="ad-heat__empty muted small">此範圍沒有熱力圖資料</div>

    <div v-else class="ad-heat__scroll">
      <div
        class="ad-heat__frame"
        :style="{
          '--cols': shape.cols,
          '--rows': shape.rows,
        }"
      >
        <!-- 上方欄標頭 -->
        <div class="ad-heat__col-head" aria-hidden="true">
          <span
            v-for="h in colHeaders"
            :key="h.col"
            class="ad-heat__col-lbl mono"
            :style="{ gridColumn: h.col + 1 }"
          >
            {{ h.text }}
          </span>
        </div>

        <!-- 左側列標頭 -->
        <div class="ad-heat__row-head" aria-hidden="true">
          <span
            v-for="h in rowHeaders"
            :key="h.row"
            class="ad-heat__row-lbl mono"
            :style="{ gridRow: h.row + 1 }"
          >
            {{ h.text }}
          </span>
        </div>

        <!-- 格子矩陣 -->
        <div class="ad-heat__grid" role="grid" :aria-label="`AD ${METRIC_LABEL[metric]} 熱力圖`">
          <button
            v-for="(item, idx) in placed"
            :key="item.key"
            type="button"
            class="ad-heat__cell"
            :class="{
              'is-null': item.v === null,
              'is-zero': item.v === 0,
              'is-selected': selectedKey === item.key,
              'is-offhours': item.offHours,
            }"
            :style="item.style"
            :tabindex="idx === focusIndex ? 0 : -1"
            :aria-label="item.label"
            @mouseenter="showTip(item, $event.currentTarget)"
            @focus="
              focusIndex = idx;
              showTip(item, $event.currentTarget);
            "
            @blur="hideTip"
            @click="onClick($event, item)"
            @dblclick="onDblClick(item)"
            @keydown="onKeydown($event, idx, item)"
          />
        </div>
      </div>
    </div>

    <!-- 毛玻璃 Tooltip(全純文字,不用 v-html) -->
    <div
      v-if="activeItem"
      class="ad-heat__tip glass-strong"
      :class="{ 'align-right': tipPos.alignRight, 'align-bottom': tipPos.alignBottom }"
      :style="{ left: `${tipPos.x}px`, top: `${tipPos.y}px` }"
      role="tooltip"
    >
      <template v-if="activeItem.timeCell">
        <div class="ad-heat__tip-title mono">{{ timeRangeText(activeItem.timeCell) }}</div>
        <div v-if="activeItem.timeCell.v === null" class="muted xs">無資料（早於彙總表最早紀錄，不等於 0）</div>
        <template v-else>
          <div class="ad-heat__tip-main">
            <span>{{ METRIC_LABEL[metric] }}</span>
            <strong class="num">{{ fmtNum(activeItem.timeCell.v) }}</strong>
          </div>
          <div class="ad-heat__tip-grid xs">
            <span>總事件 <strong class="num">{{ fmtNum(activeItem.timeCell.tip.total) }}</strong></span>
            <span>登入失敗 <strong class="num">{{ fmtNum(activeItem.timeCell.tip.fail) }}</strong></span>
            <span>帳號鎖定 <strong class="num">{{ fmtNum(activeItem.timeCell.tip.lockout) }}</strong></span>
            <span>特權異動 <strong class="num">{{ fmtNum(activeItem.timeCell.tip.priv) }}</strong></span>
            <span>帳號異動 <strong class="num">{{ fmtNum(activeItem.timeCell.tip.accountChanges) }}</strong></span>
            <span>需注意 <strong class="num">{{ fmtNum(activeItem.timeCell.tip.issue) }}</strong></span>
          </div>
          <div v-if="activeItem.timeCell.tip.topFailSrc || activeItem.timeCell.tip.topFailAccount" class="ad-heat__tip-top xs muted">
            <div v-if="activeItem.timeCell.tip.topFailSrc">
              Top 失敗 IP：<code class="mono">約 {{ activeItem.timeCell.tip.topFailSrc }}</code>
            </div>
            <div v-if="activeItem.timeCell.tip.topFailAccount">
              Top 失敗帳號：<code class="mono">約 {{ activeItem.timeCell.tip.topFailAccount }}</code>
            </div>
          </div>
        </template>
      </template>

      <template v-else-if="activeItem.weekCell">
        <div class="ad-heat__tip-title">
          {{ AD_DOW_LABELS[activeItem.weekCell.dow] }}
          {{ String(activeItem.weekCell.hour).padStart(2, '0') }}:00–{{ String((activeItem.weekCell.hour + 1) % 24).padStart(2, '0') }}:00
          <span v-if="activeItem.offHours" class="ad-heat__offtag xs">非上班時段</span>
        </div>
        <div v-if="activeItem.weekCell.v === null" class="muted xs">無資料（此星期時段尚未建立彙總，不等於 0）</div>
        <template v-else>
          <div class="ad-heat__tip-main">
            <span>{{ METRIC_LABEL[metric] }}（多週累計）</span>
            <strong class="num">{{ fmtNum(activeItem.weekCell.v) }}</strong>
          </div>
          <div class="muted xs">涵蓋 {{ fmtNum(activeItem.weekCell.hours) }} 個有資料小時；點擊檢視最近一次該時段明細</div>
        </template>
      </template>
    </div>
  </div>
</template>

<style scoped>
.ad-heat {
  position: relative;
  user-select: none;
}
.ad-heat.is-loading {
  opacity: 0.65;
}
.ad-heat__empty {
  padding: 28px 12px;
  text-align: center;
}
.ad-heat__scroll {
  overflow-x: auto;
  padding-bottom: 4px;
}
.ad-heat__frame {
  display: grid;
  grid-template-columns: 58px max-content;
  grid-template-rows: 22px max-content;
  gap: 6px 8px;
  align-items: center;
}
.ad-heat__col-head {
  grid-column: 2;
  grid-row: 1;
  display: grid;
  grid-template-columns: repeat(var(--cols), var(--cell-w, 22px));
  gap: var(--cell-gap, 4px);
}
.ad-heat__col-lbl {
  font-size: 11px;
  color: var(--text-3);
  text-align: center;
  line-height: 1;
}
.ad-heat__row-head {
  grid-column: 1;
  grid-row: 2;
  display: grid;
  grid-template-rows: repeat(var(--rows), var(--cell-h, 22px));
  gap: var(--cell-gap, 4px);
}
.ad-heat__row-lbl {
  font-size: 11px;
  color: var(--text-3);
  text-align: right;
  line-height: var(--cell-h, 22px);
  white-space: nowrap;
}
.ad-heat__grid {
  grid-column: 2;
  grid-row: 2;
  display: grid;
  grid-template-columns: repeat(var(--cols), var(--cell-w, 22px));
  grid-template-rows: repeat(var(--rows), var(--cell-h, 22px));
  gap: var(--cell-gap, 4px);
}

.ad-heat.is-year {
  --cell-w: 36px;
  --cell-h: 16px;
  --cell-gap: 4px;
}
.ad-heat.is-month {
  --cell-w: 22px;
  --cell-h: 18px;
  --cell-gap: 3px;
}
.ad-heat.is-day {
  --cell-w: 44px;
  --cell-h: 18px;
  --cell-gap: 4px;
}
.ad-heat.is-week {
  --cell-w: 30px;
  --cell-h: 30px;
  --cell-gap: 4px;
}

.ad-heat__cell {
  width: 100%;
  height: 100%;
  padding: 0;
  border: 1px solid transparent;
  border-radius: 4px;
  background: var(--heat, var(--heat-empty));
  cursor: pointer;
  transition:
    transform 120ms var(--ease),
    box-shadow 120ms var(--ease);
}
.ad-heat__cell:hover:not(.is-null),
.ad-heat__cell:focus-visible {
  transform: scale(1.16);
  z-index: 2;
  outline: 2px solid var(--c-primary);
  outline-offset: 1px;
}
.ad-heat__cell.is-null {
  cursor: default;
  background: repeating-linear-gradient(-45deg, var(--heat-empty) 0 3px, transparent 3px 6px);
  border-color: var(--line-strong);
}
.ad-heat__cell.is-offhours:not(.is-null) {
  box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--line-strong) 70%, transparent);
}
.ad-heat__cell.is-selected {
  outline: 2px solid var(--c-primary);
  outline-offset: 1px;
}

.ad-heat__tip {
  position: absolute;
  z-index: 20;
  min-width: 220px;
  max-width: 300px;
  padding: 10px 12px;
  border-radius: var(--radius-sm);
  border: 1px solid var(--glass-border);
  background: var(--glass-strong);
  box-shadow: var(--shadow-pop);
  backdrop-filter: var(--glass-blur);
  pointer-events: none;
  transform: translate(-50%, calc(-100% - 10px));
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.ad-heat__tip.align-right {
  transform: translate(-100%, calc(-100% - 10px));
}
.ad-heat__tip.align-bottom {
  transform: translate(-50%, 26px);
}
.ad-heat__tip.align-right.align-bottom {
  transform: translate(-100%, 26px);
}
.ad-heat__tip-title {
  font-size: var(--fs-xs);
  font-weight: 700;
  color: var(--text);
  display: flex;
  align-items: center;
  gap: 6px;
}
.ad-heat__offtag {
  padding: 1px 6px;
  border-radius: 999px;
  background: color-mix(in srgb, var(--c-warning) 16%, transparent);
  color: color-mix(in srgb, var(--c-warning) 75%, var(--text));
  font-weight: 600;
}
.ad-heat__tip-main {
  display: flex;
  justify-content: space-between;
  align-items: baseline;
  font-size: var(--fs-sm);
}
.ad-heat__tip-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 3px 10px;
  color: var(--text-2);
}
.ad-heat__tip-top {
  border-top: 1px solid var(--line);
  padding-top: 5px;
  display: flex;
  flex-direction: column;
  gap: 2px;
}

@media (prefers-reduced-motion: reduce) {
  .ad-heat__cell {
    transition: none;
  }
  .ad-heat__cell:hover:not(.is-null),
  .ad-heat__cell:focus-visible {
    transform: none;
  }
}
</style>
