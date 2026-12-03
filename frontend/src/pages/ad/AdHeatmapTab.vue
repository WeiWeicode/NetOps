<script setup lang="ts">
/**
 * AD 分析儀表板 › 熱力圖分頁(AV-4;比照 pages/firewall/Heatmap.vue):
 *   - 粒度:年 / 月 / 日 / 星期 × 小時(week,可選 1–13 週)
 *   - 指標:登入失敗(fail)/ 帳號鎖定(lockout)/ 特權異動(priv)
 *   - v === null 顯示為「無資料」(斜線底紋),不等於 0;tip 顯示完整彙總
 *   - 點擊有資料格子 → 開啟 AdSliceDrawer(GET /ad/slice,202 以 useJob 輪詢,關抽屜取消)
 *   - 422 超過日視圖 1 年保留範圍、503 等錯誤一律顯示 requestId
 */
import { computed, ref, watch } from 'vue';
import { fmtNum, fmtShort } from '@/api/format';
import { UI } from '@/api/perms';
import { isWeekHeatmap, type AdHeatCell, type AdHeatMetric, type AdHeatWeekCell } from '@/api/adViz';
import { AD_DOW_LABELS, AD_WEEK_MAX, AD_WEEK_MIN, classifyAdVizError, useAdHeatmap, useAdSlice } from '@/composables/adViz';
import { formatRange, taipeiDay, taipeiLocal } from '@/composables/vizTime';
import { toast } from '@/ui';
import AdHeatmapGrid from './AdHeatmapGrid.vue';
import AdSliceDrawer from './AdSliceDrawer.vue';

const h = useAdHeatmap();
const s = useAdSlice();

const drawer = ref(false);
const drawerOngoing = ref(false);
const selectedTimeCell = ref<AdHeatCell | null>(null);
const selectedKey = ref<string | null>(null);
const weekHint = ref('');

watch([h.granularity, h.date, h.weeks], () => {
  selectedTimeCell.value = null;
  selectedKey.value = null;
  weekHint.value = '';
});

const granularityOptions = h.granularityOptions.map((g) => ({ label: g.label, value: g.value }));
const weekOptions = Array.from({ length: AD_WEEK_MAX - AD_WEEK_MIN + 1 }, (_, i) => {
  const n = AD_WEEK_MIN + i;
  return { label: `近 ${n} 週`, value: String(n) };
});

const weeksModel = computed({
  get: () => String(h.weeks.value),
  set: (v: string) => {
    const n = Number(v);
    if (Number.isInteger(n) && n >= AD_WEEK_MIN && n <= AD_WEEK_MAX) h.weeks.value = n;
  },
});

const COLOR_FAMILY: Record<AdHeatMetric, string> = {
  fail: 'ad',
  lockout: 'deny',
  priv: 'threat',
};

const errorInfo = computed(() => (h.error.value ? classifyAdVizError(h.error.value) : null));
const earliestDay = computed(() => errorInfo.value?.earliest ?? h.retention.value.dayEarliest);

const periodLabel = computed(() => {
  const d = h.data.value;
  if (!d) return h.date.value;
  return formatRange(d.from, d.to);
});

const timeCells = computed<AdHeatCell[]>(() => {
  const d = h.data.value;
  if (!d || isWeekHeatmap(d)) return [];
  return d.cells;
});

const weekCells = computed<AdHeatWeekCell[]>(() => {
  const d = h.data.value;
  if (!d || !isWeekHeatmap(d)) return [];
  return d.cells;
});

const hasNullCells = computed(() => {
  const d = h.data.value;
  if (!d) return false;
  return d.cells.some((c) => c.v === null);
});

const sinceLabel = computed(() => {
  const since = h.data.value?.coverage.since;
  return since ? taipeiLocal(since).replace('T', ' ') : '';
});

const levelHints = computed(() => {
  const d = h.data.value;
  if (!d) return ['0', '低', '中', '高', '極高'];
  const th = d.levels.thresholds;
  if (th.length >= 3) {
    return ['0', `< ${fmtShort(th[0]!)}`, `≥ ${fmtShort(th[0]!)}`, `≥ ${fmtShort(th[1]!)}`, `≥ ${fmtShort(th[2]!)}`];
  }
  return ['0', '第 1 階', '第 2 階', '第 3 階', '第 4 階'];
});

const periodSummary = computed(() => {
  const d = h.data.value;
  if (!d) return null;
  if (isWeekHeatmap(d)) {
    let total = 0;
    let offHoursTotal = 0;
    let activeCells = 0;
    for (const c of d.cells) {
      if (c.v === null) continue;
      activeCells++;
      total += c.v;
      if (c.dow >= 5 || c.hour < 8 || c.hour >= 19) offHoursTotal += c.v;
    }
    return { kind: 'week' as const, total, offHoursTotal, activeCells };
  }
  let total = 0;
  let fail = 0;
  let lockout = 0;
  let priv = 0;
  let issue = 0;
  for (const c of d.cells) {
    if (c.v === null) continue;
    total += c.tip.total;
    fail += c.tip.fail;
    lockout += c.tip.lockout;
    priv += c.tip.priv;
    issue += c.tip.issue;
  }
  return { kind: 'time' as const, total, fail, lockout, priv, issue };
});

const canDrillSelected = computed(() => {
  const c = selectedTimeCell.value;
  if (!c || h.granularity.value === 'day' || h.granularity.value === 'week') return false;
  return taipeiDay(Date.parse(c.t)) >= h.retention.value.dayEarliest;
});

function onSelectTime(cell: AdHeatCell) {
  if (cell.v === null) return;
  selectedTimeCell.value = cell;
  selectedKey.value = cell.t;
  weekHint.value = '';
  if (!h.canSlice.value) {
    toast.info('沒有時段明細權限', '需要「AD Log 明細查詢」權限才能開啟時段明細');
    return;
  }
  const q = h.sliceQuery(cell);
  const d = h.data.value;
  const sec = d && d.granularity !== 'week' ? d.bucketSeconds : h.granularity.value === 'year' ? 86400 : h.granularity.value === 'month' ? 3600 : 300;
  drawerOngoing.value = Date.parse(q.end) < Date.parse(cell.t) + sec * 1000;
  drawer.value = true;
  void s.open(q);
}

function onSelectWeek(cell: AdHeatWeekCell) {
  if (cell.v === null) return;
  selectedTimeCell.value = null;
  selectedKey.value = `${cell.dow}:${cell.hour}`;
  if (!h.canSlice.value) {
    toast.info('沒有時段明細權限', '需要「AD Log 明細查詢」權限才能開啟時段明細');
    return;
  }
  const q = h.sliceQueryForWeek(cell);
  if (!q) {
    toast.info('找不到對應的最近時段');
    return;
  }
  drawerOngoing.value = Date.parse(q.end) < Date.parse(q.start) + 3600_000;
  weekHint.value = `${AD_DOW_LABELS[cell.dow]} ${String(cell.hour).padStart(2, '0')}:00 最近一次時段`;
  drawer.value = true;
  void s.open(q);
}

function onDrillTime(cell: AdHeatCell) {
  if (cell.v === null) return;
  if (h.drill(cell)) {
    drawer.value = false;
    void s.close();
  }
}

function drillFromDrawer() {
  if (selectedTimeCell.value) onDrillTime(selectedTimeCell.value);
}

defineExpose({ refresh: h.refresh, loading: h.loading });
</script>

<template>
  <div class="ad-heatmap stack">
    <!-- 工具列 -->
    <GCard padding="sm">
      <div class="ad-hm__toolbar">
        <div class="ad-hm__group">
          <span class="ad-hm__lbl">粒度</span>
          <GSegmented v-model="h.granularity.value" :options="granularityOptions" size="sm" />
        </div>

        <div v-if="h.granularity.value === 'week'" class="ad-hm__group">
          <span class="ad-hm__lbl">週數</span>
          <GSelect v-model="weeksModel" :options="weekOptions" aria-label="星期熱力圖週數" class="ad-hm__weeks" />
        </div>

        <div class="ad-hm__group">
          <span class="ad-hm__lbl">指標</span>
          <div class="ad-hm__metric-seg" role="radiogroup" aria-label="AD 熱力圖指標">
            <button
              v-for="m in h.metricOptions"
              :key="m.value"
              type="button"
              role="radio"
              class="ad-hm__metric-btn"
              :class="{ active: h.metric.value === m.value }"
              :aria-checked="h.metric.value === m.value"
              @click="h.metric.value = m.value"
            >
              {{ m.label }}
            </button>
          </div>
        </div>

        <div class="ad-hm__group">
          <GButton size="sm" variant="ghost" icon="chevron-left" aria-label="上一期" @click="h.prev()">上一期</GButton>
          <input v-model="h.date.value" type="date" class="ad-hm__date" aria-label="選擇基準日期" />
          <GButton size="sm" variant="ghost" icon-right="chevron-right" :disabled="!h.canNext.value" aria-label="下一期" @click="h.next()">
            下一期
          </GButton>
        </div>

        <div class="spacer" />

        <!-- 圖例(0 / L1-L4 / 無資料) -->
        <div class="ad-hm__legend" aria-label="AD 熱力圖色階圖例">
          <span class="ad-hm__leg-item" :title="levelHints[0]">
            <i class="ad-hm__swatch is-lv0" />
            <span>0</span>
          </span>
          <span v-for="lv in ([1, 2, 3, 4] as const)" :key="lv" class="ad-hm__leg-item" :title="levelHints[lv]">
            <i class="ad-hm__swatch" :style="{ background: `var(--heat-${COLOR_FAMILY[h.metric.value]}-${lv})` }" />
            <span>L{{ lv }}</span>
          </span>
          <span class="ad-hm__leg-item" title="早於彙總表最早紀錄，沒有資料（不等於 0）">
            <i class="ad-hm__swatch is-null" />
            <span>無資料</span>
          </span>
        </div>
      </div>
    </GCard>

    <!-- 錯誤提示(一律含 requestId) -->
    <GAlert v-if="errorInfo?.kind === 'out-of-retention'" tone="warning" :title="errorInfo.title">
      <div class="row">
        <span>{{ errorInfo.message }}</span>
        <GButton size="sm" variant="secondary" @click="h.date.value = earliestDay">跳至最早可查日</GButton>
        <GButton size="sm" variant="ghost" @click="h.granularity.value = 'month'">改看月視圖</GButton>
      </div>
    </GAlert>
    <GAlert v-else-if="errorInfo" :tone="errorInfo.tone" :title="errorInfo.title">
      <div class="row">
        <span>{{ errorInfo.message }}</span>
        <GButton size="sm" variant="secondary" @click="h.refresh()">重試</GButton>
      </div>
    </GAlert>

    <GAlert v-if="h.data.value && h.data.value.coverage.since === null" tone="info">
      AD 彙總表目前尚未有資料（斜線格代表無資料，不等於 0）。
    </GAlert>
    <GAlert v-else-if="hasNullCells" tone="info">
      顯示範圍含彙總表起點{{ sinceLabel ? `（${sinceLabel}）` : '' }}之前的時段；斜線格為「無資料」，不等於 0。
    </GAlert>

    <!-- 期間摘要列 -->
    <div v-if="periodSummary" class="ad-hm__summary">
      <div class="ad-hm__pill glass">
        <span class="faint xs">顯示期間</span>
        <strong class="mono small">{{ periodLabel }}</strong>
      </div>
      <template v-if="periodSummary.kind === 'time'">
        <div class="ad-hm__pill glass">
          <span class="faint xs">總事件</span>
          <strong class="num small">{{ fmtNum(periodSummary.total) }}</strong>
        </div>
        <div class="ad-hm__pill glass">
          <span class="faint xs">登入失敗</span>
          <strong class="num small c-warning">{{ fmtNum(periodSummary.fail) }}</strong>
        </div>
        <div class="ad-hm__pill glass">
          <span class="faint xs">帳號鎖定</span>
          <strong class="num small c-danger">{{ fmtNum(periodSummary.lockout) }}</strong>
        </div>
        <div class="ad-hm__pill glass">
          <span class="faint xs">特權異動</span>
          <strong class="num small">{{ fmtNum(periodSummary.priv) }}</strong>
        </div>
        <div class="ad-hm__pill glass">
          <span class="faint xs">需注意事件</span>
          <strong class="num small">{{ fmtNum(periodSummary.issue) }}</strong>
        </div>
      </template>
      <template v-else>
        <div class="ad-hm__pill glass">
          <span class="faint xs">累計週數</span>
          <strong class="num small">{{ h.weeks.value }} 週</strong>
        </div>
        <div class="ad-hm__pill glass">
          <span class="faint xs">所選指標累計</span>
          <strong class="num small">{{ fmtNum(periodSummary.total) }}</strong>
        </div>
        <div class="ad-hm__pill glass">
          <span class="faint xs">非上班時段累計（19–08 / 週末）</span>
          <strong class="num small c-warning">{{ fmtNum(periodSummary.offHoursTotal) }}</strong>
        </div>
      </template>
    </div>

    <!-- 熱力圖卡片 -->
    <GCard :title="`AD 活動熱力圖（${periodLabel}）`" padding="md">
      <template #actions>
        <span class="faint xs">
          {{
            h.granularity.value === 'week'
              ? '點擊格子查看最近一次該時段明細 · 框線格為非上班時段'
              : '方向鍵移動 · 點擊或 Enter 開明細 · 雙擊或 Shift+Enter 下鑽日視圖'
          }}
        </span>
      </template>

      <div v-if="h.loading.value && !h.data.value" class="stack">
        <GSkeleton height="180px" />
      </div>
      <AdHeatmapGrid
        v-else-if="h.data.value"
        :granularity="h.data.value.granularity"
        :metric="h.data.value.metric"
        :from="h.data.value.from"
        :to="h.data.value.to"
        :time-cells="timeCells"
        :week-cells="weekCells"
        :loading="h.loading.value"
        :selected-key="selectedKey"
        @select-time="onSelectTime"
        @drill-time="onDrillTime"
        @select-week="onSelectWeek"
      />
    </GCard>

    <!-- AD 時段明細抽屜 -->
    <AdSliceDrawer
      v-model="drawer"
      :slice="s"
      :cell="selectedTimeCell"
      :can-drill="canDrillSelected"
      :week-hint="weekHint"
      :ongoing="drawerOngoing"
      :ai-perm="UI.adInsightAi"
      @drill="drillFromDrawer"
    />
  </div>
</template>

<style scoped>
.ad-hm__toolbar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 10px 14px;
}
.ad-hm__group {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.ad-hm__lbl {
  font-size: var(--fs-xs);
  font-weight: 700;
  color: var(--text-3);
}
.ad-hm__weeks {
  width: 108px;
}
.ad-hm__metric-seg {
  display: inline-flex;
  flex-wrap: wrap;
  padding: 3px;
  gap: 2px;
  border-radius: var(--radius-sm);
  background: var(--glass-soft);
  border: 1px solid var(--line);
}
.ad-hm__metric-btn {
  height: 26px;
  padding: 0 10px;
  border: 0;
  border-radius: 7px;
  background: transparent;
  font: inherit;
  font-size: var(--fs-xs);
  font-weight: 600;
  color: var(--text-2);
  cursor: pointer;
}
.ad-hm__metric-btn.active {
  color: var(--text);
  background: var(--glass-strong);
  box-shadow: var(--shadow-sm);
}
.ad-hm__date {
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
.ad-hm__legend {
  display: inline-flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 10px;
  font-size: var(--fs-xs);
  color: var(--text-2);
}
.ad-hm__leg-item {
  display: inline-flex;
  align-items: center;
  gap: 5px;
}
.ad-hm__swatch {
  display: inline-block;
  width: 13px;
  height: 13px;
  border-radius: 3px;
}
.ad-hm__swatch.is-lv0 {
  background: var(--heat-empty);
}
.ad-hm__swatch.is-null {
  background: repeating-linear-gradient(-45deg, var(--heat-empty) 0 2.5px, transparent 2.5px 5px);
  border: 1px solid var(--line-strong);
}
.ad-hm__summary {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(150px, 1fr));
  gap: 10px;
}
.ad-hm__pill {
  padding: 10px 14px;
  border-radius: var(--radius-sm);
  display: flex;
  flex-direction: column;
  gap: 3px;
}
</style>
