<script setup lang="ts">
/**
 * AD 時段明細抽屜(AV-4;比照 components/SliceDrawer.vue):
 *   - 呼叫 GET /api/netops/ad/slice,202 時由 useAdSlice 經 useJob 輪詢,關閉抽屜時取消工作
 *   - 標題列顯示 GSourceBadge(hot / cold / mixed)
 *   - 429 顯示中性提示、requestId 與自動重試一次倒數;409 冷歸檔未開顯示可查起點 + requestId;
 *     404 冷歸檔缺日顯示缺日清單 + requestId;503 顯示稍後再試 + requestId;409 / 404 保留熱力圖格子的 tip 彙總
 *   - 姓名、部門與訊息一律純文字插值(不用 v-html),下鑽網址不放姓名與部門
 */
import { computed, ref, watch } from 'vue';
import { useRouter } from 'vue-router';
import type { ExplainInput } from '@/api/ai';
import { fmtNum, fmtTime } from '@/api/format';
import { can } from '@/api/gateway';
import { NETOPS } from '@/api/perms';
import type { AdHeatCell, AdSliceQuery, AdSliceRow } from '@/api/adViz';
import AiExplainPanel from '@/components/AiExplainPanel.vue';
import { buildAdSearchQuery, classifyAdVizError, type useAdSlice } from '@/composables/adViz';
import { formatRange, taipeiLocal } from '@/composables/vizTime';
import type { GBarListItem } from '@/ui/charts/GBarList.vue';
import type { Column } from '@/ui/components/GTable.vue';

const props = withDefaults(
  defineProps<{
    modelValue: boolean;
    slice: ReturnType<typeof useAdSlice>;
    cell?: AdHeatCell | null;
    canDrill?: boolean;
    weekHint?: string;
    /** AC-05:目前進行中的時段(end 已截到現在) */
    ongoing?: boolean;
    /** AV-3 / AV-4:「AI 解讀這個時段」按鈕權限代碼(UI.adInsightAi);未給或無權限時不顯示 */
    aiPerm?: string;
  }>(),
  {
    cell: null,
    canDrill: false,
    weekHint: '',
    ongoing: false,
    aiPerm: '',
  },
);

const emit = defineEmits<{
  (e: 'update:modelValue', v: boolean): void;
  (e: 'drill'): void;
}>();

const router = useRouter();
const canSearch = computed(() => can(NETOPS.adSearch));
const canAi = computed(() => Boolean(props.aiPerm) && can(props.aiPerm));

const aiInput = computed<ExplainInput | null>(() => {
  const q = props.slice.query.value;
  if (!q || !props.slice.result.value) return null;
  const params: AdSliceQuery = { start: q.start, end: q.end };
  if (q.metric) params.metric = q.metric;
  if (q.account) params.account = q.account;
  if (q.ip) params.ip = q.ip;
  if (q.computer) params.computer = q.computer;
  return { kind: 'ad-slice', params };
});

const METRIC_LABEL: Record<string, string> = {
  all: '全部事件',
  fail: '登入失敗',
  lockout: '帳號鎖定',
  priv: '特權異動',
};

const title = computed(() => {
  const q = props.slice.query.value;
  if (q) return formatRange(q.start, q.end);
  if (props.cell) return props.cell.t.slice(0, 16).replace('T', ' ');
  return 'AD 時段明細';
});

const errorInfo = computed(() => (props.slice.error.value ? classifyAdVizError(props.slice.error.value) : null));
const isNeutralError = computed(() => errorInfo.value?.kind === 'cold-disabled' || errorInfo.value?.kind === 'cold-not-found');

const filterChips = computed(() => {
  const q = props.slice.query.value;
  if (!q) return [];
  const chips: string[] = [`指標: ${METRIC_LABEL[q.metric ?? 'all'] ?? q.metric}`];
  if (q.account) chips.push(`帳號: ${q.account}`);
  if (q.ip) chips.push(`IP: ${q.ip}`);
  if (q.computer) chips.push(`DC: ${q.computer}`);
  return chips;
});

/* ───── Top 10 分頁 ───── */

type TopDim = 'accounts' | 'sources' | 'eventIds' | 'computers' | 'reasons';
const TOP_TABS: readonly { key: TopDim; label: string }[] = [
  { key: 'accounts', label: '帳號' },
  { key: 'sources', label: '來源 IP' },
  { key: 'eventIds', label: '事件 ID' },
  { key: 'computers', label: 'DC 主機' },
  { key: 'reasons', label: '失敗原因' },
];
const activeTop = ref<TopDim>('accounts');

watch(
  () => props.slice.result.value,
  (r) => {
    if (!r) return;
    if (!r.top[activeTop.value].length) {
      const first = TOP_TABS.find((t) => r.top[t.key].length > 0);
      if (first) activeTop.value = first.key;
    }
  },
);

type AdTopBarItem = GBarListItem & { rawKey: string };

const activeTopItems = computed<AdTopBarItem[]>(() => {
  const r = props.slice.result.value;
  if (!r) return [];
  if (activeTop.value === 'accounts') {
    return r.top.accounts.slice(0, 10).map((a) => {
      const dept = [a.deptCode, a.department].filter(Boolean).join(' ');
      const person = [a.name, dept].filter(Boolean).join(' · ');
      return {
        label: person ? `${a.key}（${person}）` : a.key,
        rawKey: a.key,
        value: a.count,
        hint: `${fmtNum(a.count)} 次`,
      };
    });
  }
  if (activeTop.value === 'eventIds') {
    return r.top.eventIds.slice(0, 10).map((e) => ({
      label: e.name ? `${e.key} ${e.name}` : String(e.key),
      rawKey: String(e.key),
      value: e.count,
      hint: `${fmtNum(e.count)} 次`,
    }));
  }
  const list = r.top[activeTop.value];
  return list.slice(0, 10).map((x) => ({
    label: x.key,
    rawKey: x.key,
    value: x.count,
    hint: `${fmtNum(x.count)} 次`,
  }));
});

/* ───── 下鑽至 AD Log 明細查詢(嚴格不含姓名與部門) ───── */

function openInAdSearch(
  extra: { account?: string; ip?: string; eventId?: string; computer?: string; q?: string; reason?: string; privileged?: boolean; excludeNoAccount?: boolean } = {},
) {
  const sq = props.slice.query.value;
  if (!sq || !canSearch.value) return;
  const from = taipeiLocal(sq.start);
  const endMs = Date.parse(sq.end);
  const to = taipeiLocal(new Date(Math.max(Date.parse(sq.start), endMs - 60_000)).toISOString());
  let eventId = extra.eventId;
  let privileged = extra.privileged;
  let excludeNoAccount = extra.excludeNoAccount;
  if (!eventId && !privileged) {
    if (sq.metric === 'fail') {
      eventId = '4625,4771,4776';
      excludeNoAccount = true;
    } else if (sq.metric === 'lockout') {
      eventId = '4740';
    } else if (sq.metric === 'priv') {
      privileged = true;
    }
  }
  const { query } = buildAdSearchQuery({
    from,
    to,
    account: extra.account ?? sq.account,
    ip: extra.ip ?? sq.ip,
    computer: extra.computer ?? sq.computer,
    eventId,
    privileged,
    excludeNoAccount,
    q: extra.q,
    reason: extra.reason,
  });
  void router.push({ path: '/ad/search', query });
}

function onPickTop(item: GBarListItem) {
  const raw = (item as AdTopBarItem).rawKey ?? item.label;
  if (!raw || !canSearch.value) return;
  if (activeTop.value === 'accounts') openInAdSearch({ account: raw });
  else if (activeTop.value === 'sources') openInAdSearch({ ip: raw });
  else if (activeTop.value === 'eventIds') openInAdSearch({ eventId: raw });
  else if (activeTop.value === 'computers') openInAdSearch({ computer: raw });
  else if (activeTop.value === 'reasons') {
    const r = raw.trim();
    if (r && r !== '未知') openInAdSearch({ eventId: '4625,4771,4776', reason: r, excludeNoAccount: true });
  }
}

/* ───── 明細表欄位 ───── */

const rowColumns: Column[] = [
  { key: 'time', label: '時間', width: '158px', mono: true },
  { key: 'eventId', label: '事件 ID', width: '82px', mono: true },
  { key: 'computer', label: 'DC', width: '115px', mono: true },
  { key: 'account', label: '帳號', width: '120px', mono: true },
  { key: 'ip', label: '來源 IP', width: '126px', mono: true },
  { key: 'reason', label: '原因', width: '130px' },
  { key: 'summary', label: '摘要' },
];

const tableRows = computed(() =>
  (props.slice.result.value?.rows ?? []).map((row: AdSliceRow, idx: number) => ({
    _id: `${idx}-${row.time}-${row.eventId}`,
    ...row,
  })),
);

function onDrawerToggle(open: boolean) {
  emit('update:modelValue', open);
  if (!open) void props.slice.close();
}
</script>

<template>
  <GDrawer :model-value="modelValue" :title="title" @update:model-value="onDrawerToggle">
    <template #actions>
      <GSourceBadge v-if="slice.source.value" :source="slice.source.value" />
    </template>

    <!-- 篩選標籤與動作按鈕 -->
    <div v-if="filterChips.length || canDrill || canSearch" class="ad-slice__bar">
      <div class="ad-slice__chips">
        <GBadge v-for="chip in filterChips" :key="chip" tone="primary" variant="soft" mono>{{ chip }}</GBadge>
        <GBadge v-if="ongoing && slice.query.value" tone="info" variant="soft">
          進行中,資料到 {{ taipeiLocal(slice.query.value.end).slice(11) }}
        </GBadge>
        <GBadge v-if="weekHint" tone="neutral" variant="soft">{{ weekHint }}</GBadge>
      </div>
      <div class="ad-slice__btns">
        <GButton v-if="canDrill" size="sm" variant="secondary" icon="calendar" @click="emit('drill')">下鑽至日視圖</GButton>
        <GButton v-if="canSearch && slice.query.value" size="sm" variant="secondary" icon="external" @click="openInAdSearch()">
          在 Log 明細查詢開啟
        </GButton>
      </div>
    </div>

    <!-- 狀態 1:載入中 / 202 背景工作輪詢 -->
    <div
      v-if="slice.state.value === 'loading' || slice.state.value === 'waiting-job'"
      class="ad-slice__loading"
      :class="{ 'is-cold': slice.isCold.value }"
      role="status"
      aria-live="polite"
    >
      <div v-if="slice.isCold.value" class="ad-slice__scanline" aria-hidden="true" />
      <div class="ad-slice__loading-head">
        <span class="ad-slice__loading-title">
          {{ slice.isCold.value ? '讀取歷史冷歸檔中…' : '查詢 AD 時段明細中…' }}
        </span>
        <div v-if="slice.state.value === 'waiting-job'" class="ad-slice__job-bar">
          <span class="muted small">查詢較久，已轉為背景工作輪詢</span>
          <GButton size="sm" variant="secondary" @click="slice.cancel()">取消查詢</GButton>
        </div>
      </div>
      <GSkeleton :lines="4" />
      <GSkeleton height="120px" />
    </div>

    <!-- 狀態 2:429 冷查詢忙碌(依 Retry-After 自動重試一次 + requestId) -->
    <div v-else-if="slice.state.value === 'busy' && errorInfo" class="stack" role="status" aria-live="polite">
      <GAlert tone="info" :title="errorInfo.title">
        <div class="ad-slice__busy-row">
          <div class="stack" style="--gap: 4px">
            <span>{{ errorInfo.message }}</span>
            <span v-if="slice.autoRetrying.value" class="xs muted">將於 {{ slice.retryAfter.value }} 秒後自動重試一次…</span>
            <span v-else-if="slice.autoRetried.value" class="xs muted">已自動重試一次，目前仍忙碌，請稍後手動重試。</span>
          </div>
          <GButton size="sm" variant="primary" @click="slice.retry()">
            {{ slice.retryAfter.value > 0 ? `立即重試 (${slice.retryAfter.value}s)` : '立即重試' }}
          </GButton>
        </div>
      </GAlert>
    </div>

    <!-- 狀態 3:錯誤(409 / 404 中性提示並保留熱力圖格子的 tip;503 / 其他顯示 danger + requestId) -->
    <div v-else-if="slice.state.value === 'error' && errorInfo" class="stack">
      <GAlert :tone="errorInfo.tone" :title="errorInfo.title">
        <div class="ad-slice__busy-row">
          <span>{{ errorInfo.message }}</span>
          <GButton v-if="slice.retryable.value" size="sm" variant="secondary" @click="slice.retry()">重試</GButton>
        </div>
      </GAlert>

      <GCard v-if="isNeutralError && cell && cell.v !== null" title="此時段熱力圖彙總（保留自彙總表）" padding="sm">
        <div class="ad-slice__kpis">
          <div class="ad-slice__kpi">
            <span class="ad-slice__kpi-lbl">總事件</span>
            <strong class="ad-slice__kpi-val num">{{ fmtNum(cell.tip.total) }}</strong>
          </div>
          <div class="ad-slice__kpi">
            <span class="ad-slice__kpi-lbl">登入失敗</span>
            <strong class="ad-slice__kpi-val num c-warning">{{ fmtNum(cell.tip.fail) }}</strong>
          </div>
          <div class="ad-slice__kpi">
            <span class="ad-slice__kpi-lbl">帳號鎖定</span>
            <strong class="ad-slice__kpi-val num c-danger">{{ fmtNum(cell.tip.lockout) }}</strong>
          </div>
          <div class="ad-slice__kpi">
            <span class="ad-slice__kpi-lbl">特權異動</span>
            <strong class="ad-slice__kpi-val num">{{ fmtNum(cell.tip.priv) }}</strong>
          </div>
          <div class="ad-slice__kpi">
            <span class="ad-slice__kpi-lbl">帳號異動</span>
            <strong class="ad-slice__kpi-val num">{{ fmtNum(cell.tip.accountChanges) }}</strong>
          </div>
          <div class="ad-slice__kpi">
            <span class="ad-slice__kpi-lbl">需注意事件</span>
            <strong class="ad-slice__kpi-val num">{{ fmtNum(cell.tip.issue) }}</strong>
          </div>
        </div>
        <div class="ad-slice__approx muted small">
          <span>Top 失敗來源 IP：<code class="mono">{{ cell.tip.topFailSrc ? `約 ${cell.tip.topFailSrc}` : '—' }}</code></span>
          <span>Top 失敗帳號：<code class="mono">{{ cell.tip.topFailAccount ? `約 ${cell.tip.topFailAccount}` : '—' }}</code></span>
        </div>
      </GCard>
    </div>

    <!-- 狀態 4:結果 -->
    <div v-else-if="slice.result.value" class="ad-slice__content">
      <div class="ad-slice__kpis">
        <div class="ad-slice__kpi">
          <span class="ad-slice__kpi-lbl">總事件</span>
          <strong class="ad-slice__kpi-val num">{{ fmtNum(slice.result.value.summary.total) }}</strong>
          <span class="ad-slice__kpi-sub">耗時 {{ slice.result.value.seconds.toFixed(1) }} 秒</span>
        </div>
        <div class="ad-slice__kpi">
          <span class="ad-slice__kpi-lbl">登入失敗</span>
          <strong class="ad-slice__kpi-val num c-warning">{{ fmtNum(slice.result.value.summary.fail) }}</strong>
        </div>
        <div v-if="slice.result.value.summary.noAccount != null" class="ad-slice__kpi">
          <span class="ad-slice__kpi-lbl">無帳號的驗證失敗</span>
          <strong class="ad-slice__kpi-val num">{{ fmtNum(slice.result.value.summary.noAccount) }}</strong>
          <span class="ad-slice__kpi-sub">4776 帳號空白</span>
        </div>
        <div class="ad-slice__kpi">
          <span class="ad-slice__kpi-lbl">帳號鎖定</span>
          <strong class="ad-slice__kpi-val num c-danger">{{ fmtNum(slice.result.value.summary.lockout) }}</strong>
        </div>
        <div class="ad-slice__kpi">
          <span class="ad-slice__kpi-lbl">特權異動</span>
          <strong class="ad-slice__kpi-val num">{{ fmtNum(slice.result.value.summary.priv) }}</strong>
        </div>
        <div class="ad-slice__kpi">
          <span class="ad-slice__kpi-lbl">帳號異動</span>
          <strong class="ad-slice__kpi-val num">{{ fmtNum(slice.result.value.summary.accountChanges) }}</strong>
        </div>
        <div class="ad-slice__kpi">
          <span class="ad-slice__kpi-lbl">需注意事件</span>
          <strong class="ad-slice__kpi-val num">{{ fmtNum(slice.result.value.summary.issue) }}</strong>
        </div>
      </div>

      <!-- AV-3 / AV-4:AI 解讀這個時段(關抽屜時卸載並中止串流) -->
      <AiExplainPanel
        v-if="canAi && modelValue"
        :input="aiInput"
        title="AI 解讀這個時段"
        start-label="AI 解讀"
        hint="只把這個時段的摘要與 Top 10（不是事件列與原文）送到公司內部的 AI 服務，不會傳到外部"
      />

      <!-- Top 10 排行 -->
      <GCard title="Top 10 排行" padding="sm">
        <template #actions>
          <div class="ad-slice__tabs" role="tablist" aria-label="Top 10 維度">
            <button
              v-for="t in TOP_TABS"
              :key="t.key"
              type="button"
              role="tab"
              class="ad-slice__tab"
              :class="{ active: activeTop === t.key }"
              :aria-selected="activeTop === t.key"
              @click="activeTop = t.key"
            >
              {{ t.label }}
            </button>
          </div>
        </template>
        <GBarList
          v-if="activeTopItems.length"
          :items="activeTopItems"
          colorful
          :clickable="canSearch"
          pick-hint="點擊在 AD Log 明細查詢開啟"
          @pick="onPickTop"
        />
        <GEmpty v-else compact title="此時段無此項排行資料" />
      </GCard>

      <!-- 明細事件表 -->
      <GCard title="時段明細紀錄" padding="none">
        <template #actions>
          <span v-if="slice.result.value.rowsTruncated" class="faint xs">
            只顯示最新前 {{ fmtNum(slice.result.value.rowsLimit) }} 筆
          </span>
          <span v-else class="faint xs">共 {{ fmtNum(tableRows.length) }} 筆</span>
        </template>
        <GTable :columns="rowColumns" :rows="tableRows" row-key="_id" :page-size="10" dense empty-title="此時段查無明細紀錄">
          <template #cell-time="{ value }">
            <span class="mono xs nowrap">{{ fmtTime(String(value ?? '')) }}</span>
          </template>
          <template #cell-eventId="{ value }">
            <button
              v-if="value && canSearch"
              type="button"
              class="ad-slice__link mono xs nowrap"
              @click.stop="openInAdSearch({ eventId: String(value) })"
            >
              {{ value }}
            </button>
            <span v-else class="mono xs nowrap">{{ value || '—' }}</span>
          </template>
          <template #cell-account="{ value }">
            <button
              v-if="value && canSearch"
              type="button"
              class="ad-slice__link mono xs"
              @click.stop="openInAdSearch({ account: String(value) })"
            >
              {{ value }}
            </button>
            <span v-else class="mono xs">{{ value || '—' }}</span>
          </template>
          <template #cell-ip="{ value }">
            <button
              v-if="value && canSearch"
              type="button"
              class="ad-slice__link mono xs nowrap"
              @click.stop="openInAdSearch({ ip: String(value) })"
            >
              {{ value }}
            </button>
            <span v-else class="mono xs nowrap">{{ value || '—' }}</span>
          </template>
          <template #cell-reason="{ value }">
            <span class="xs">{{ value || '—' }}</span>
          </template>
          <template #cell-summary="{ value }">
            <span class="xs ad-slice__summary">{{ value || '—' }}</span>
          </template>
        </GTable>
      </GCard>
    </div>
  </GDrawer>
</template>

<style scoped>
.ad-slice__bar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.ad-slice__chips,
.ad-slice__btns {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}
.ad-slice__loading {
  position: relative;
  overflow: hidden;
  padding: 16px;
  border-radius: var(--radius-md);
  background: var(--glass-soft);
  border: 1px solid var(--line);
  display: flex;
  flex-direction: column;
  gap: 14px;
}
.ad-slice__scanline {
  position: absolute;
  inset: 0;
  background: linear-gradient(180deg, transparent 0%, color-mix(in srgb, var(--badge-cold) 18%, transparent) 50%, transparent 100%);
  animation: adColdScan 1.6s linear infinite;
  pointer-events: none;
}
@keyframes adColdScan {
  from {
    transform: translateY(-100%);
  }
  to {
    transform: translateY(100%);
  }
}
.ad-slice__loading-head {
  position: relative;
  z-index: 1;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.ad-slice__loading-title {
  font-weight: 650;
  color: var(--text);
}
.ad-slice__job-bar,
.ad-slice__busy-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
}
.ad-slice__content {
  display: flex;
  flex-direction: column;
  gap: 14px;
}
.ad-slice__kpis {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 10px;
}
@media (max-width: 540px) {
  .ad-slice__kpis {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
}
.ad-slice__kpi {
  padding: 10px 12px;
  border-radius: var(--radius-sm);
  background: var(--glass-soft);
  border: 1px solid var(--line);
  display: flex;
  flex-direction: column;
  gap: 3px;
}
.ad-slice__kpi-lbl {
  font-size: var(--fs-xs);
  color: var(--text-2);
  font-weight: 600;
}
.ad-slice__kpi-val {
  font-size: var(--fs-xl);
  font-weight: 750;
}
.ad-slice__kpi-sub {
  font-size: 11px;
  color: var(--text-3);
}
.ad-slice__approx {
  margin-top: 10px;
  display: flex;
  flex-wrap: wrap;
  gap: 10px 16px;
}
.ad-slice__tabs {
  display: inline-flex;
  flex-wrap: wrap;
  gap: 4px;
}
.ad-slice__tab {
  border: 1px solid var(--line);
  background: var(--glass-soft);
  color: var(--text-2);
  border-radius: 999px;
  padding: 3px 10px;
  font: inherit;
  font-size: var(--fs-xs);
  font-weight: 600;
  cursor: pointer;
}
.ad-slice__tab.active {
  background: var(--glass-strong);
  border-color: var(--c-primary);
  color: var(--c-primary-text);
}
.ad-slice__link {
  border: 0;
  padding: 0;
  background: transparent;
  color: var(--c-primary-text);
  font: inherit;
  cursor: pointer;
  text-decoration: underline;
  text-underline-offset: 2px;
}
.ad-slice__summary {
  display: inline-block;
  max-width: 280px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
@media (prefers-reduced-motion: reduce) {
  .ad-slice__scanline {
    animation: none !important;
  }
}
</style>
