<script setup lang="ts">
/**
 * 群暉 NAS 分析儀表板 — 頁籤 A：檔案操作
 *   - 刪除 / 改名 / 搬移時間趨勢（依範圍自動選 5 分鐘 / 1 小時 / 1 天粒度）
 *   - Top 10 帳號（可切 全部 / 刪除 / 改名 / 搬移）
 *   - Top 10 部門（由 AD 目錄即時對應，未對應歸「未對應」，查詢失敗顯示警告不補 0）
 *   - Top 10 共用資料夾
 *   - 點擊圖表或表格列下鑽至事件查詢頁並帶上區間與條件
 */
import { computed, ref } from 'vue';
import { fmtNum, fmtTime } from '@/api/format';
import type {
  NasInsightCreatedRiskAccountRow,
  NasInsightFilesBlock,
  NasInsightFileAccountRow,
  NasInsightShareOpRow,
} from '@/api/nas';
import GEChart from '@/ui/charts/GEChart.vue';
import type { Column } from '@/ui/components/GTable.vue';

const props = defineProps<{
  data: NasInsightFilesBlock | null;
  loading: boolean;
  from: string;
  to: string;
}>();

const emit = defineEmits<{
  drill: [q: Record<string, string | undefined>];
}>();

const accountAction = ref<'all' | 'delete' | 'rename' | 'move' | 'create'>('all');
const actionOptions = [
  { value: 'all', label: '全部操作' },
  { value: 'delete', label: '刪除' },
  { value: 'rename', label: '改名' },
  { value: 'move', label: '搬移' },
  { value: 'create', label: '建立' },
];

const RISK_KIND_META: Record<'hashLeak' | 'dangerous' | 'countOnly' | 'code', { label: string; tone: string }> = {
  hashLeak: { label: '雜湊外洩', tone: 'danger' },
  dangerous: { label: '危險類型', tone: 'warning' },
  countOnly: { label: '捷徑檔', tone: 'info' },
  code: { label: '程式 / 套件', tone: 'neutral' },
};

const grainLabel = computed(() => {
  const g = props.data?.granularity;
  if (g === '5m') return '每 5 分鐘';
  if (g === '1d') return '每天';
  return '每小時';
});

const activeAccounts = computed<NasInsightFileAccountRow[]>(() => {
  if (!props.data) return [];
  return props.data.topAccounts[accountAction.value] ?? [];
});

const trendOption = computed(() => {
  const pts = props.data?.trend ?? [];
  const xs = pts.map((p) => (props.data?.granularity === '1d' ? p.t.slice(0, 10) : p.t.slice(5, 16).replace('T', ' ')));
  return {
    tooltip: { trigger: 'axis' },
    legend: { bottom: 0 },
    grid: { left: 52, right: 20, top: 20, bottom: 42 },
    xAxis: { type: 'category', data: xs },
    yAxis: { type: 'value', minInterval: 1 },
    series: [
      { name: '刪除', type: 'bar', stack: 'ops', data: pts.map((p) => p.delete) },
      { name: '改名', type: 'bar', stack: 'ops', data: pts.map((p) => p.rename) },
      { name: '搬移', type: 'bar', stack: 'ops', data: pts.map((p) => p.move) },
      { name: '建立', type: 'bar', stack: 'ops', data: pts.map((p) => p.create ?? 0) },
    ],
  };
});

const accountBarOption = computed(() => {
  const rows = [...activeAccounts.value].reverse();
  const pick = (r: NasInsightFileAccountRow) =>
    accountAction.value === 'all' ? r.total : (r[accountAction.value] ?? 0);
  return {
    tooltip: { trigger: 'axis', axisPointer: { type: 'shadow' } },
    grid: { left: 130, right: 24, top: 12, bottom: 24 },
    xAxis: { type: 'value', minInterval: 1 },
    yAxis: {
      type: 'category',
      data: rows.map((r) => (r.displayName ? `${r.account} (${r.displayName})` : r.account)),
    },
    series: [{ name: '筆數', type: 'bar', data: rows.map(pick) }],
  };
});

const deptBarOption = computed(() => {
  const rows = [...(props.data?.topDepartments ?? [])].reverse();
  return {
    tooltip: { trigger: 'axis', axisPointer: { type: 'shadow' } },
    legend: { bottom: 0 },
    grid: { left: 100, right: 24, top: 12, bottom: 36 },
    xAxis: { type: 'value', minInterval: 1 },
    yAxis: { type: 'category', data: rows.map((r) => r.department) },
    series: [
      { name: '刪除', type: 'bar', stack: 'dept', data: rows.map((r) => r.delete) },
      { name: '改名', type: 'bar', stack: 'dept', data: rows.map((r) => r.rename) },
      { name: '搬移', type: 'bar', stack: 'dept', data: rows.map((r) => r.move) },
      { name: '建立', type: 'bar', stack: 'dept', data: rows.map((r) => r.create ?? 0) },
    ],
  };
});

const shareBarOption = computed(() => {
  const rows = [...(props.data?.topShares ?? [])].reverse();
  return {
    tooltip: { trigger: 'axis', axisPointer: { type: 'shadow' } },
    legend: { bottom: 0 },
    grid: { left: 110, right: 24, top: 12, bottom: 36 },
    xAxis: { type: 'value', minInterval: 1 },
    yAxis: { type: 'category', data: rows.map((r) => r.share) },
    series: [
      { name: '刪除', type: 'bar', stack: 'sh', data: rows.map((r) => r.delete) },
      { name: '改名', type: 'bar', stack: 'sh', data: rows.map((r) => r.rename) },
      { name: '搬移', type: 'bar', stack: 'sh', data: rows.map((r) => r.move) },
      { name: '建立', type: 'bar', stack: 'sh', data: rows.map((r) => r.create ?? 0) },
    ],
  };
});

const riskExtRows = computed(() => props.data?.createdRiskFiles?.byExt ?? []);
const riskAccountRows = computed(() => props.data?.createdRiskFiles?.topAccounts ?? []);

const riskExtBarOption = computed(() => {
  const rows = [...riskExtRows.value].slice(0, 15).reverse();
  if (!rows.length) return null;
  return {
    tooltip: { trigger: 'axis', axisPointer: { type: 'shadow' } },
    grid: { left: 96, right: 24, top: 12, bottom: 24 },
    xAxis: { type: 'value', minInterval: 1 },
    yAxis: { type: 'category', data: rows.map((r) => `.${r.ext}（${RISK_KIND_META[r.kind]?.label ?? r.kind}）`) },
    series: [{ name: '建立筆數', type: 'bar', data: rows.map((r) => r.count) }],
  };
});

const accCols: Column[] = [
  { key: 'account', label: '帳號', mono: true },
  { key: 'who', label: '姓名 / 部門' },
  { key: 'delete', label: '刪除', align: 'right', mono: true, width: '75px' },
  { key: 'rename', label: '改名', align: 'right', mono: true, width: '75px' },
  { key: 'move', label: '搬移', align: 'right', mono: true, width: '75px' },
  { key: 'create', label: '建立', align: 'right', mono: true, width: '75px' },
  { key: 'total', label: '合計', align: 'right', mono: true, width: '85px' },
];

const shareCols: Column[] = [
  { key: 'share', label: '共用資料夾', mono: true },
  { key: 'delete', label: '刪除', align: 'right', mono: true, width: '78px' },
  { key: 'rename', label: '改名', align: 'right', mono: true, width: '78px' },
  { key: 'move', label: '搬移', align: 'right', mono: true, width: '78px' },
  { key: 'create', label: '建立', align: 'right', mono: true, width: '78px' },
  { key: 'total', label: '合計', align: 'right', mono: true, width: '88px' },
];

const riskAccCols: Column[] = [
  { key: 'account', label: '帳號', mono: true },
  { key: 'who', label: '姓名 / 部門' },
  { key: 'topExts', label: '主要副檔名', mono: true },
  { key: 'count', label: '建立筆數', align: 'right', mono: true, width: '95px' },
];

function bucketEndIso(startIso: string): string {
  const start = Date.parse(startIso);
  if (Number.isNaN(start)) return props.to;
  const stepMs = props.data?.granularity === '5m' ? 5 * 60_000 : props.data?.granularity === '1d' ? 86_400_000 : 3_600_000;
  return new Date(start + stepMs).toISOString();
}

function onTrendClick(p: { dataIndex?: number; seriesName?: string }) {
  const pt = typeof p.dataIndex === 'number' ? props.data?.trend[p.dataIndex] : undefined;
  if (!pt) return;
  const actionMap: Record<string, string> = { 刪除: 'delete', 改名: 'rename', 搬移: 'move', 建立: 'create' };
  emit('drill', {
    tab: 'file-ops',
    from: pt.t,
    to: bucketEndIso(pt.t),
    action: p.seriesName ? actionMap[p.seriesName] : undefined,
  });
}

function drillRiskAccount(row: NasInsightCreatedRiskAccountRow) {
  emit('drill', {
    tab: 'file-ops',
    account: row.account,
    action: 'create',
    from: props.from,
    to: props.to,
  });
}

function drillAccount(row: NasInsightFileAccountRow) {
  emit('drill', {
    tab: 'file-ops',
    account: row.account,
    action: accountAction.value === 'all' ? undefined : accountAction.value,
    from: props.from,
    to: props.to,
  });
}

function drillShare(row: NasInsightShareOpRow) {
  emit('drill', {
    tab: 'file-ops',
    share: row.share,
    from: props.from,
    to: props.to,
  });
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
      目前查詢區間早於檔案彙總最早紀錄（{{ fmtTime(data.coverage.earliest) }}），較早時段沒有資料且不補 0。
    </GAlert>

    <!-- KPI 摘要 -->
    <section v-if="data" class="ins-kpi-grid" aria-label="檔案操作關鍵指標">
      <GStatCard label="檔案異動總計" :value="data.totals.total" icon="folder" tone="primary" hint="刪除 / 改名 / 搬移 / 建立" />
      <GStatCard label="刪除" :value="data.totals.delete" icon="trash" :tone="data.totals.delete > 0 ? 'warning' : 'primary'" />
      <GStatCard label="改名" :value="data.totals.rename" icon="edit" tone="info" />
      <GStatCard label="搬移" :value="data.totals.move" icon="arrow-right" tone="info" />
      <GStatCard label="建立" :value="data.totals.create ?? 0" icon="file" tone="info" />
    </section>

    <!-- 趨勢圖 -->
    <GCard title="刪除 / 改名 / 搬移 / 建立趨勢" icon="activity" :subtitle="`自動粒度：${grainLabel}；點長條可下鑽至事件查詢頁`">
      <GEChart
        v-if="data?.trend.length"
        chart="nas-insight-files-trend"
        :option="trendOption"
        height="280px"
        ariaLabel="刪除、改名、搬移、建立時間趨勢圖"
        @chart-click="onTrendClick"
      />
      <GEmpty v-else :title="loading ? '載入中…' : '此期間無檔案異動紀錄'" description="請嘗試調整查詢時間區間" />
    </GCard>

    <!-- Top 10 帳號 & Top 10 部門 -->
    <div class="ins-two-col">
      <GCard title="Top 10 帳號" icon="users" subtitle="點帳號列可下鑽查詢該帳號之檔案操作明細">
        <template #actions>
          <GSegmented v-model="accountAction" :options="actionOptions" size="sm" />
        </template>
        <GEChart
          v-if="activeAccounts.length"
          chart="nas-insight-files-accounts"
          :option="accountBarOption"
          height="260px"
          ariaLabel="檔案操作 Top 10 帳號圖表"
        />
        <GTable
          :columns="accCols"
          :rows="activeAccounts"
          row-key="account"
          :loading="loading"
          :page-size="0"
          dense
          clickable
          empty-title="此期間無帳號操作紀錄"
          @row-click="drillAccount"
        >
          <template #cell-account="{ row }">
            <span class="mono">{{ row.account }}</span>
            <GBadge v-if="row.externalDomain" tone="warning" size="sm">外部網域</GBadge>
          </template>
          <template #cell-who="{ row }">
            <span class="xs">{{ [row.displayName, row.department].filter(Boolean).join(' · ') || '—' }}</span>
          </template>
          <template #cell-delete="{ row }">{{ fmtNum(row.delete) }}</template>
          <template #cell-rename="{ row }">{{ fmtNum(row.rename) }}</template>
          <template #cell-move="{ row }">{{ fmtNum(row.move) }}</template>
          <template #cell-create="{ row }">{{ fmtNum(row.create ?? 0) }}</template>
          <template #cell-total="{ row }"><strong>{{ fmtNum(row.total) }}</strong></template>
        </GTable>
      </GCard>

      <GCard title="Top 10 部門" icon="building" subtitle="依 AD 目錄即時對應帳號所屬部門，查無者歸類為「未對應」">
        <GAlert v-if="data && !data.departmentsAvailable" tone="warning" title="無法對應部門">
          {{ data.departmentsNotice || 'AD 目錄查詢失敗，暫時無法統計各部門分布（不以 0 顯示）' }}
        </GAlert>
        <template v-else-if="data?.topDepartments.length">
          <GEChart
            chart="nas-insight-files-depts"
            :option="deptBarOption"
            height="280px"
            ariaLabel="檔案操作 Top 10 部門圖表"
          />
          <div class="ins-dept-list">
            <div v-for="d in data.topDepartments" :key="d.department" class="ins-dept-row">
              <span class="dept-name">{{ d.department }} <small class="muted">({{ d.accountCount }} 人)</small></span>
              <span class="mono xs">刪 {{ fmtNum(d.delete) }} / 改 {{ fmtNum(d.rename) }} / 移 {{ fmtNum(d.move) }} / 建 {{ fmtNum(d.create ?? 0) }} · <strong>{{ fmtNum(d.total) }}</strong></span>
            </div>
          </div>
        </template>
        <GEmpty v-else :title="loading ? '載入中…' : '此期間無部門統計資料'" />
      </GCard>
    </div>

    <!-- Top 10 共用資料夾 -->
    <GCard title="Top 10 共用資料夾" icon="folder" subtitle="點共用資料夾列可下鑽查詢該資料夾明細">
      <div class="ins-two-col">
        <GEChart
          v-if="data?.topShares.length"
          chart="nas-insight-files-shares"
          :option="shareBarOption"
          height="260px"
          ariaLabel="檔案操作 Top 10 共用資料夾圖表"
        />
        <GTable
          :columns="shareCols"
          :rows="data?.topShares ?? []"
          row-key="share"
          :loading="loading"
          :page-size="0"
          dense
          clickable
          empty-title="此期間無共用資料夾操作紀錄"
          @row-click="drillShare"
        >
          <template #cell-delete="{ row }">{{ fmtNum(row.delete) }}</template>
          <template #cell-rename="{ row }">{{ fmtNum(row.rename) }}</template>
          <template #cell-move="{ row }">{{ fmtNum(row.move) }}</template>
          <template #cell-create="{ row }">{{ fmtNum(row.create ?? 0) }}</template>
          <template #cell-total="{ row }"><strong>{{ fmtNum(row.total) }}</strong></template>
        </GTable>
      </div>
    </GCard>

    <!-- B3: 建立的危險 / 程式檔（依副檔名分組 + Top 10 帳號） -->
    <GCard
      data-testid="nas-created-risk-files-card"
      title="建立的危險 / 程式檔"
      icon="shield-alert"
      subtitle="依副檔名分組統計建立筆數與 Top 10 帳號；點帳號列可下鑽查詢建立明細"
    >
      <div class="ins-two-col">
        <div>
          <GEChart
            v-if="riskExtBarOption"
            chart="nas-insight-created-risk-exts"
            :option="riskExtBarOption"
            height="260px"
            ariaLabel="建立的危險與程式檔依副檔名分布圖"
          />
          <GEmpty v-else :title="loading ? '載入中…' : '此期間無建立危險或程式 / 套件檔紀錄'" />
        </div>
        <GTable
          :columns="riskAccCols"
          :rows="riskAccountRows"
          row-key="account"
          :loading="loading"
          :page-size="0"
          dense
          clickable
          empty-title="此期間無相關建立帳號"
          @row-click="drillRiskAccount"
        >
          <template #cell-account="{ row }"><span class="mono">{{ row.account }}</span></template>
          <template #cell-who="{ row }">
            <span class="xs">{{ [row.displayName, row.department].filter(Boolean).join(' · ') || '—' }}</span>
          </template>
          <template #cell-topExts="{ row }">
            <span class="mono xs">{{ row.topExts.map((e: string) => `.${e}`).join(', ') || '—' }}</span>
          </template>
          <template #cell-count="{ row }"><strong>{{ fmtNum(row.count) }}</strong></template>
        </GTable>
      </div>
    </GCard>
  </div>
</template>

<style scoped>
.ins-tab { display: flex; flex-direction: column; gap: 16px; }
.ins-kpi-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(180px, 1fr)); gap: 12px; }
.ins-two-col { display: grid; grid-template-columns: repeat(auto-fit, minmax(360px, 1fr)); gap: 16px; align-items: start; }
.ins-ul { margin: 4px 0 0; padding-left: 18px; }
.ins-dept-list { display: flex; flex-direction: column; gap: 6px; margin-top: 8px; }
.ins-dept-row { display: flex; justify-content: space-between; align-items: center; padding: 6px 10px; border-radius: var(--radius-sm); background: var(--glass-soft); }
.dept-name { font-weight: 600; font-size: var(--fs-sm); }
</style>
