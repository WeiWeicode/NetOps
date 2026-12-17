<script setup lang="ts">
/**
 * 群暉 NAS 分析儀表板 — 頁籤 C：存取與登入
 *   - 共用資料夾存取（share_access）趨勢、Top 10 共用資料夾、Top 10 帳號
 *   - Top 10 來源 IP（附電腦名稱 / 部門對照）
 *   - 登入失敗趨勢、Top 來源 IP 與 Top 帳號
 *   - 外部網域帳號清單（由後端沿用 correlation.ts 判定）
 *   - 僅顯示已收集之存取與登入事件，不畫讀取或寫入圖表
 */
import { computed } from 'vue';
import { fmtNum, fmtTime } from '@/api/format';
import type {
  NasInsightAccessAccountRow,
  NasInsightAccessBlock,
  NasInsightAccessIpRow,
  NasInsightExternalAccountRow,
} from '@/api/nas';
import GEChart from '@/ui/charts/GEChart.vue';
import type { Column } from '@/ui/components/GTable.vue';

const props = defineProps<{
  data: NasInsightAccessBlock | null;
  loading: boolean;
  from: string;
  to: string;
}>();

const emit = defineEmits<{
  drill: [q: Record<string, string | undefined>];
}>();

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
      { name: '共用資料夾存取', type: 'bar', data: pts.map((p) => p.shareAccess) },
      { name: '登入成功', type: 'line', smooth: false, data: pts.map((p) => p.loginOk) },
      { name: '登入失敗', type: 'line', smooth: false, data: pts.map((p) => p.loginFail) },
    ],
  };
});

const shareCols: Column[] = [
  { key: 'share', label: '共用資料夾', mono: true },
  { key: 'count', label: '存取次數', align: 'right', mono: true, width: '100px' },
  { key: 'distinctAccounts', label: '不同帳號數', align: 'right', mono: true, width: '105px' },
];

const accCols: Column[] = [
  { key: 'account', label: '帳號', mono: true },
  { key: 'who', label: '姓名 / 部門' },
  { key: 'count', label: '次數', align: 'right', mono: true, width: '85px' },
  { key: 'distinctIps', label: '來源 IP 數', align: 'right', mono: true, width: '95px' },
];

const ipCols: Column[] = [
  { key: 'srcIp', label: '來源 IP', mono: true, width: '130px' },
  { key: 'endpoint', label: '電腦 / 部門 / 持有者' },
  { key: 'shareAccess', label: '存取', align: 'right', mono: true, width: '75px' },
  { key: 'loginFail', label: '失敗', align: 'right', mono: true, width: '75px' },
  { key: 'total', label: '合計', align: 'right', mono: true, width: '80px' },
];

const failIpCols: Column[] = [
  { key: 'srcIp', label: '來源 IP', mono: true, width: '130px' },
  { key: 'endpoint', label: '電腦 / 部門 / 持有者' },
  { key: 'loginFail', label: '失敗次數', align: 'right', mono: true, width: '95px' },
];

const extCols: Column[] = [
  { key: 'domain', label: '網域', mono: true, width: '120px' },
  { key: 'account', label: '帳號', mono: true },
  { key: 'shareAccess', label: '共用存取', align: 'right', mono: true, width: '90px' },
  { key: 'loginOk', label: '登入成功', align: 'right', mono: true, width: '90px' },
  { key: 'loginFail', label: '登入失敗', align: 'right', mono: true, width: '90px' },
  { key: 'lastAt', label: '最後活動', mono: true, width: '155px' },
];

function endpointText(row: NasInsightAccessIpRow): string {
  return [row.computerName, row.department, row.deviceUser || row.ipName].filter(Boolean).join(' · ') || '—';
}

function drillShare(row: { share: string }) {
  emit('drill', { tab: 'events', action: 'share_access', q: row.share, from: props.from, to: props.to });
}

function drillAccount(row: NasInsightAccessAccountRow, action: 'share_access' | 'login_fail') {
  emit('drill', { tab: 'events', action, account: row.account, from: props.from, to: props.to });
}

function drillIp(row: NasInsightAccessIpRow, action?: string) {
  emit('drill', { tab: 'events', ip: row.srcIp, action, from: props.from, to: props.to });
}

function drillExtAcc(row: NasInsightExternalAccountRow) {
  emit('drill', { tab: 'events', account: row.account, from: props.from, to: props.to });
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
      事件明細僅保留 {{ data.coverage.retentionDays }} 天（最早可查 {{ fmtTime(data.coverage.earliest) }}），較早時段沒有資料且不補 0。
    </GAlert>

    <section v-if="data" class="ins-kpi-grid" aria-label="存取與登入指標">
      <GStatCard label="共用資料夾存取" :value="data.totals.shareAccess" icon="folder" tone="primary" />
      <GStatCard label="登入成功" :value="data.totals.loginOk" icon="user-check" tone="info" />
      <GStatCard label="登入失敗" :value="data.totals.loginFail" icon="shield-alert" :tone="data.totals.loginFail > 0 ? 'warning' : 'primary'" />
      <GStatCard
        label="外部網域帳號"
        :value="data.externalDomainAccounts.length"
        icon="globe"
        :tone="data.externalDomainAccounts.length > 0 ? 'warning' : 'primary'"
      />
    </section>

    <GCard title="共用資料夾存取與登入趨勢" icon="activity" subtitle="呈現共用資料夾連線、登入成功與登入失敗趨勢">
      <GEChart
        v-if="data?.trend.length"
        chart="nas-insight-access-trend"
        :option="trendOption"
        height="280px"
        ariaLabel="共用資料夾存取與登入趨勢圖"
      />
      <GEmpty v-else :title="loading ? '載入中…' : '此期間無存取與登入事件'" />
    </GCard>

    <div class="ins-two-col">
      <GCard title="Top 10 共用資料夾（存取次數）" icon="folder" subtitle="點列下鑽事件查詢">
        <GTable
          :columns="shareCols"
          :rows="data?.topShares ?? []"
          row-key="share"
          :loading="loading"
          :page-size="0"
          dense
          clickable
          empty-title="此期間無共用資料夾存取紀錄"
          @row-click="drillShare"
        >
          <template #cell-count="{ row }"><strong>{{ fmtNum(row.count) }}</strong></template>
          <template #cell-distinctAccounts="{ row }">{{ fmtNum(row.distinctAccounts) }}</template>
        </GTable>
      </GCard>

      <GCard title="Top 10 存取帳號" icon="users" subtitle="點列下鑽該帳號之共用存取事件">
        <GTable
          :columns="accCols"
          :rows="data?.topShareAccounts ?? []"
          row-key="account"
          :loading="loading"
          :page-size="0"
          dense
          clickable
          empty-title="此期間無存取帳號紀錄"
          @row-click="(r) => drillAccount(r, 'share_access')"
        >
          <template #cell-account="{ row }">
            <span class="mono">{{ row.account }}</span>
            <GBadge v-if="row.externalDomain" tone="warning" size="sm">外部網域</GBadge>
          </template>
          <template #cell-who="{ row }">
            <span class="xs">{{ [row.displayName, row.department].filter(Boolean).join(' · ') || '—' }}</span>
          </template>
          <template #cell-count="{ row }"><strong>{{ fmtNum(row.count) }}</strong></template>
          <template #cell-distinctIps="{ row }">{{ fmtNum(row.distinctIps) }}</template>
        </GTable>
      </GCard>
    </div>

    <GCard title="Top 10 來源 IP（附電腦名稱 / 部門對照）" icon="monitor" subtitle="即時對應 IP 對照表與 SmartIT 端點資料；點列下鑽事件查詢">
      <GTable
        :columns="ipCols"
        :rows="data?.topSourceIps ?? []"
        row-key="srcIp"
        :loading="loading"
        :page-size="0"
        dense
        clickable
        empty-title="此期間無來源 IP 紀錄"
        @row-click="(r) => drillIp(r)"
      >
        <template #cell-endpoint="{ row }"><span class="xs">{{ endpointText(row) }}</span></template>
        <template #cell-shareAccess="{ row }">{{ fmtNum(row.shareAccess) }}</template>
        <template #cell-loginFail="{ row }">{{ fmtNum(row.loginFail) }}</template>
        <template #cell-total="{ row }"><strong>{{ fmtNum(row.total) }}</strong></template>
      </GTable>
    </GCard>

    <div class="ins-two-col">
      <GCard title="登入失敗 Top 來源 IP" icon="shield-alert" subtitle="點列下鑽該來源之登入失敗事件">
        <GTable
          :columns="failIpCols"
          :rows="data?.loginFail.topIps ?? []"
          row-key="srcIp"
          :loading="loading"
          :page-size="0"
          dense
          clickable
          empty-title="此期間無登入失敗來源"
          @row-click="(r) => drillIp(r, 'login_fail')"
        >
          <template #cell-endpoint="{ row }"><span class="xs">{{ endpointText(row) }}</span></template>
          <template #cell-loginFail="{ row }"><strong>{{ fmtNum(row.loginFail) }}</strong></template>
        </GTable>
      </GCard>

      <GCard title="登入失敗 Top 帳號" icon="user-x" subtitle="點列下鑽該帳號之登入失敗事件">
        <GTable
          :columns="accCols"
          :rows="data?.loginFail.topAccounts ?? []"
          row-key="account"
          :loading="loading"
          :page-size="0"
          dense
          clickable
          empty-title="此期間無登入失敗帳號"
          @row-click="(r) => drillAccount(r, 'login_fail')"
        >
          <template #cell-who="{ row }">
            <span class="xs">{{ [row.displayName, row.department].filter(Boolean).join(' · ') || '—' }}</span>
          </template>
          <template #cell-count="{ row }"><strong>{{ fmtNum(row.count) }}</strong></template>
          <template #cell-distinctIps="{ row }">{{ fmtNum(row.distinctIps) }}</template>
        </GTable>
      </GCard>
    </div>

    <GCard title="外部網域帳號活動" icon="globe" subtitle="非 GSMCTW 本網域之登入與共用資料夾存取紀錄">
      <GTable
        :columns="extCols"
        :rows="data?.externalDomainAccounts ?? []"
        row-key="account"
        :loading="loading"
        :page-size="0"
        dense
        clickable
        empty-title="此期間無外部網域帳號活動"
        @row-click="drillExtAcc"
      >
        <template #cell-domain="{ row }"><GBadge tone="warning">{{ row.domain }}</GBadge></template>
        <template #cell-shareAccess="{ row }">{{ fmtNum(row.shareAccess) }}</template>
        <template #cell-loginOk="{ row }">{{ fmtNum(row.loginOk) }}</template>
        <template #cell-loginFail="{ row }">{{ fmtNum(row.loginFail) }}</template>
        <template #cell-lastAt="{ row }">{{ fmtTime(row.lastAt) }}</template>
      </GTable>
    </GCard>
  </div>
</template>

<style scoped>
.ins-tab { display: flex; flex-direction: column; gap: 16px; }
.ins-kpi-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(180px, 1fr)); gap: 12px; }
.ins-two-col { display: grid; grid-template-columns: repeat(auto-fit, minmax(360px, 1fr)); gap: 16px; align-items: start; }
.ins-ul { margin: 4px 0 0; padding-left: 18px; }
</style>
