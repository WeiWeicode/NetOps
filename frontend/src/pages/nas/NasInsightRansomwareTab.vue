<script setup lang="ts">
/**
 * 群暉 NAS 分析儀表板 — 頁籤 B：勒索軟體監看
 *   - 「改了副檔名」筆數趨勢與改名 / 搬移總筆數疊加並顯示比例
 *   - 區分「其他改副檔名（預設）」與「暫存檔互換（Office 存檔）」
 *   - Top 10 改名後副檔名（筆數、涉及帳號數、涉及共用資料夾數）
 *   - 改副檔名最多的 Top 10 帳號（筆數、比例、首次與最後時間）
 *   - 範圍內的 NF-1 / NF-2 發現，可直接開啟既有證據抽屜
 */
import { computed, ref } from 'vue';
import { fmtNum, fmtTime } from '@/api/format';
import {
  NAS_SEVERITY_META,
  type NasFindingItem,
  type NasInsightExtToRow,
  type NasInsightRansomAccountRow,
  type NasInsightRansomwareBlock,
} from '@/api/nas';
import GEChart from '@/ui/charts/GEChart.vue';
import type { Column } from '@/ui/components/GTable.vue';

const props = defineProps<{
  data: NasInsightRansomwareBlock | null;
  nf12Findings: NasFindingItem[];
  loading: boolean;
  from: string;
  to: string;
}>();

const emit = defineEmits<{
  drill: [q: Record<string, string | undefined>];
  openFinding: [item: NasFindingItem];
}>();

/** 預設看「其他改副檔名」（排除 Office .tmp 互換） */
const extMode = ref<'other' | 'tmpSwap'>('other');
const modeOptions = [
  { value: 'other', label: '其他改副檔名（預設）' },
  { value: 'tmpSwap', label: '暫存檔互換（Office 存檔）' },
];

const activeExtRows = computed<NasInsightExtToRow[]>(() => {
  if (!props.data) return [];
  return props.data.topExtTo[extMode.value] ?? [];
});

const activeAccRows = computed<NasInsightRansomAccountRow[]>(() => {
  if (!props.data) return [];
  return props.data.topAccounts[extMode.value] ?? [];
});

const trendOption = computed(() => {
  const pts = props.data?.trend ?? [];
  const xs = pts.map((p) => (props.data?.granularity === '1d' ? p.t.slice(0, 10) : p.t.slice(5, 16).replace('T', ' ')));
  const extData = extMode.value === 'other' ? pts.map((p) => p.extChangedOther) : pts.map((p) => p.extChangedTmpSwap);
  const ratioData =
    extMode.value === 'other'
      ? pts.map((p) => p.otherRatioPct)
      : pts.map((p) => (p.totalRenameMove > 0 ? Math.round((p.extChangedTmpSwap / p.totalRenameMove) * 1000) / 10 : 0));
  const seriesLabel = extMode.value === 'other' ? '其他改副檔名' : '暫存檔互換';
  return {
    tooltip: { trigger: 'axis' },
    legend: { bottom: 0 },
    grid: { left: 52, right: 52, top: 20, bottom: 42 },
    xAxis: { type: 'category', data: xs },
    yAxis: [
      { type: 'value', name: '筆數', minInterval: 1 },
      { type: 'value', name: '比例 (%)', min: 0, max: 100, axisLabel: { formatter: '{value}%' } },
    ],
    series: [
      { name: '改名 / 搬移總計', type: 'bar', data: pts.map((p) => p.totalRenameMove) },
      { name: seriesLabel, type: 'bar', data: extData },
      { name: '改副檔名比例 (%)', type: 'line', yAxisIndex: 1, smooth: false, data: ratioData },
    ],
  };
});

const extCols: Column[] = [
  { key: 'extTo', label: '改名後副檔名', mono: true },
  { key: 'count', label: '筆數', align: 'right', mono: true, width: '95px' },
  { key: 'distinctAccounts', label: '涉及帳號數', align: 'right', mono: true, width: '105px' },
  { key: 'distinctShares', label: '涉及共用資料夾數', align: 'right', mono: true, width: '130px' },
];

const accCols: Column[] = [
  { key: 'account', label: '帳號', mono: true },
  { key: 'who', label: '姓名 / 部門' },
  { key: 'extChanged', label: '改副檔名筆數', align: 'right', mono: true, width: '115px' },
  { key: 'ratioPct', label: '佔比', align: 'right', mono: true, width: '80px' },
  { key: 'firstAt', label: '首次時間', mono: true, width: '150px' },
  { key: 'lastAt', label: '最後時間', mono: true, width: '150px' },
];

const nfCols: Column[] = [
  { key: 'severity', label: '嚴重度', width: '85px' },
  { key: 'rule', label: '規則', width: '75px', mono: true },
  { key: 'title', label: '發現與摘要' },
  { key: 'subject', label: '帳號', width: '150px', mono: true },
  { key: 'count', label: '次數', align: 'right', mono: true, width: '85px' },
  { key: 'lastAt', label: '最後時間', mono: true, width: '155px' },
];

function drillExt(row: NasInsightExtToRow) {
  emit('drill', { tab: 'file-ops', ext: row.extTo, from: props.from, to: props.to });
}

function drillAcc(row: NasInsightRansomAccountRow) {
  emit('drill', { tab: 'file-ops', account: row.account, action: 'rename', from: props.from, to: props.to });
}
</script>

<template>
  <div class="ins-tab">
    <GAlert v-if="data && !data.dataComplete" tone="warning" title="部分資料不完整">
      <ul class="ins-ul">
        <li v-for="r in data.incompleteReasons" :key="r">{{ r }}</li>
      </ul>
    </GAlert>

    <GAlert v-if="data?.coverage.outOfRetention && data.coverage.earliest" tone="info">
      檔案操作明細僅保留 {{ data.coverage.retentionDays }} 天（最早可查 {{ fmtTime(data.coverage.earliest) }}），較早時段沒有資料且不補 0。
    </GAlert>

    <div class="ins-mode-bar">
      <GSegmented v-model="extMode" :options="modeOptions" size="sm" />
      <span class="xs muted">
        Office 存檔會產生大量 .tmp 與文件副檔名互換，預設檢視「其他改副檔名」以聚焦異常加密或批次改名行為。
      </span>
    </div>

    <section v-if="data" class="ins-kpi-grid" aria-label="勒索軟體監看指標">
      <GStatCard label="改名 / 搬移總筆數" :value="data.totals.totalRenameMove" icon="edit" tone="primary" />
      <GStatCard
        label="其他改副檔名"
        :value="data.totals.extChangedOther"
        icon="shield-alert"
        :tone="data.totals.extChangedOther > 0 ? 'warning' : 'primary'"
        :hint="`佔改名/搬移 ${data.totals.otherRatioPct}%`"
      />
      <GStatCard label="暫存檔互換（Office）" :value="data.totals.extChangedTmpSwap" icon="file-text" tone="info" />
      <GStatCard
        label="大量改名 / 刪除發現"
        :value="nf12Findings.length"
        icon="alert"
        :tone="nf12Findings.length > 0 ? 'danger' : 'primary'"
        hint="NF-1 / NF-2"
      />
    </section>

    <GCard
      title="改副檔名筆數與改名 / 搬移總量趨勢"
      icon="activity"
      :subtitle="extMode === 'other' ? '目前顯示：其他改副檔名（已排除暫存檔互換）與佔比 (%)' : '目前顯示：Office 暫存檔互換與佔比 (%)'"
    >
      <GEChart
        v-if="data?.trend.length"
        chart="nas-insight-ransomware-trend"
        :option="trendOption"
        height="290px"
        ariaLabel="改副檔名筆數與比例趨勢圖"
      />
      <GEmpty v-else :title="loading ? '載入中…' : '此期間無改名 / 搬移明細'" description="請確認查詢區間落在檔案明細保留天數內" />
    </GCard>

    <div class="ins-two-col">
      <GCard
        :title="extMode === 'other' ? 'Top 10 改名後副檔名（排除暫存檔互換）' : 'Top 10 暫存檔互換副檔名'"
        icon="list"
        subtitle="點列下鑽至事件查詢頁（依副檔名篩選）"
      >
        <GTable
          :columns="extCols"
          :rows="activeExtRows"
          row-key="extTo"
          :loading="loading"
          :page-size="0"
          dense
          clickable
          empty-title="此模式無改副檔名紀錄"
          @row-click="drillExt"
        >
          <template #cell-extTo="{ row }"><span class="mono">.{{ row.extTo }}</span></template>
          <template #cell-count="{ row }"><strong>{{ fmtNum(row.count) }}</strong></template>
          <template #cell-distinctAccounts="{ row }">{{ fmtNum(row.distinctAccounts) }}</template>
          <template #cell-distinctShares="{ row }">{{ fmtNum(row.distinctShares) }}</template>
        </GTable>
      </GCard>

      <GCard
        :title="extMode === 'other' ? '改副檔名 Top 10 帳號（排除暫存檔互換）' : '暫存檔互換 Top 10 帳號'"
        icon="users"
        subtitle="顯示筆數、佔該帳號改名/搬移比例、首次與最後時間"
      >
        <GTable
          :columns="accCols"
          :rows="activeAccRows"
          row-key="account"
          :loading="loading"
          :page-size="0"
          dense
          clickable
          empty-title="此模式無改副檔名帳號"
          @row-click="drillAcc"
        >
          <template #cell-who="{ row }">
            <span class="xs">{{ [row.displayName, row.department].filter(Boolean).join(' · ') || '—' }}</span>
          </template>
          <template #cell-extChanged="{ row }"><strong>{{ fmtNum(row.extChanged) }}</strong></template>
          <template #cell-ratioPct="{ row }">{{ row.ratioPct }}%</template>
          <template #cell-firstAt="{ row }">{{ fmtTime(row.firstAt) }}</template>
          <template #cell-lastAt="{ row }">{{ fmtTime(row.lastAt) }}</template>
        </GTable>
      </GCard>
    </div>

    <!-- 範圍內 NF-1 / NF-2 發現（點列直接開既有證據抽屜） -->
    <GCard title="期間內 NF-1（大量改名/搬移）與 NF-2（大量刪除）發現" icon="shield-alert" subtitle="點擊任一發現可直接檢視證據抽屜、AI 分析或開立事件單">
      <GTable
        :columns="nfCols"
        :rows="nf12Findings"
        row-key="key"
        :loading="loading"
        :page-size="0"
        dense
        clickable
        empty-title="此期間無 NF-1 / NF-2 偵測發現"
        @row-click="(r) => emit('openFinding', r)"
      >
        <template #cell-severity="{ row }">
          <GBadge :tone="NAS_SEVERITY_META[row.severity as keyof typeof NAS_SEVERITY_META]?.tone ?? 'neutral'">
            {{ NAS_SEVERITY_META[row.severity as keyof typeof NAS_SEVERITY_META]?.label ?? row.severity }}
          </GBadge>
        </template>
        <template #cell-title="{ row }">
          <div class="find-title">{{ row.title }}</div>
          <div class="xs muted">{{ row.summary }}</div>
        </template>
        <template #cell-count="{ row }">{{ fmtNum(row.count) }}</template>
        <template #cell-lastAt="{ row }">{{ fmtTime(row.lastAt) }}</template>
      </GTable>
    </GCard>
  </div>
</template>

<style scoped>
.ins-tab { display: flex; flex-direction: column; gap: 16px; }
.ins-mode-bar { display: flex; flex-wrap: wrap; align-items: center; gap: 12px; }
.ins-kpi-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(180px, 1fr)); gap: 12px; }
.ins-two-col { display: grid; grid-template-columns: repeat(auto-fit, minmax(360px, 1fr)); gap: 16px; align-items: start; }
.ins-ul { margin: 4px 0 0; padding-left: 18px; }
.find-title { font-weight: 600; }
</style>
