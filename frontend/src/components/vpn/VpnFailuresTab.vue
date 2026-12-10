<script setup lang="ts">
/**
 * VPN 登入失敗分頁(VP-4 / VP-6;docs/VPN-REPORT-PLAN.md §5.4):
 *   - 統計 KPI + AI 判斷撞密碼(VP-6,需 netops.vpn-page.ai + netops.ai.use,只送彙整統計、不含帳號與原始 log)
 *   - G9 每日成功 vs 失敗 + G10 撞密碼來源 Top 10(高風險紅色 + 一鍵開事件單)
 *   - 失敗事件清單:標示「非公司帳號」;沒有個人明細權限時隱藏帳號欄位與帳號篩選
 */
import { computed } from 'vue';
import type { ExplainInput } from '@/api/ai';
import type { MarkEvidenceDraft } from '@/api/incident';
import {
  FAILURE_REASON_LABELS,
  formatVpnTime,
  type VpnFailureReason,
  type VpnFailuresData,
  type VpnFailureTopIp,
} from '@/api/vpn';
import AiExplainPanel from '@/components/AiExplainPanel.vue';
import MarkButton from '@/components/incident/MarkButton.vue';
import type { ChartThemeTokens } from '@/components/incident/timelineOption';
import { buildG9SuccessFailOption } from '@/components/vpn/vpnCharts';
import GEChart from '@/ui/charts/GEChart.vue';
import type { Column } from '@/ui/components/GTable.vue';

const props = defineProps<{
  data: VpnFailuresData | null;
  loading: boolean;
  canPersonal: boolean;
  canAi?: boolean;
  from?: string;
  to?: string;
  account: string;
  region: string;
  ip: string;
  nonCompanyOnly: boolean;
  page: number;
  pageSize: number;
  tokens: ChartThemeTokens;
}>();

const emit = defineEmits<{
  (e: 'update:account', v: string): void;
  (e: 'update:region', v: string): void;
  (e: 'update:ip', v: string): void;
  (e: 'update:nonCompanyOnly', v: boolean): void;
  (e: 'update:page', v: number): void;
  (e: 'search'): void;
}>();

const g9Opt = computed(() => (props.data ? buildG9SuccessFailOption(props.data.daily, props.tokens) : {}));

const aiInput = computed<ExplainInput | null>(() => {
  const f = props.from ?? props.data?.meta.from ?? '';
  const t = props.to ?? props.data?.meta.to ?? '';
  if (!f || !t) return null;
  const reg = props.region.trim();
  return { kind: 'vpn', params: reg ? { from: f, to: t, region: reg } : { from: f, to: t } };
});

const topIpColumns: Column[] = [
  { key: 'publicIp', label: '來源 IP', mono: true },
  { key: 'region', label: '地區', width: '90px' },
  { key: 'failCount', label: '失敗次數', align: 'right', width: '100px' },
  { key: 'distinctAccounts', label: '嘗試帳號數', align: 'right', width: '110px' },
  { key: 'everSucceeded', label: '是否曾成功', align: 'center', width: '130px' },
  { key: 'actions', label: '處置', align: 'center', width: '120px' },
];

const listColumns = computed<Column[]>(() => {
  const cols: Column[] = [
    { key: 'time', label: '時間', mono: true, width: '165px' },
    { key: 'publicIp', label: '來源 IP', mono: true, width: '140px' },
    { key: 'region', label: '地區', width: '80px' },
  ];
  if (props.canPersonal) {
    cols.push({ key: 'account', label: '嘗試帳號', mono: true, width: '140px' });
  }
  cols.push(
    { key: 'nonCompanyAccount', label: '帳號類型', align: 'center', width: '110px' },
    { key: 'eventId', label: '階段 / 事件', mono: true, width: '150px' },
    { key: 'error', label: '失敗原因' },
  );
  return cols;
});

function buildDraft(ip: VpnFailureTopIp): MarkEvidenceDraft {
  const from = props.data?.meta.from ?? '';
  const to = props.data?.meta.to ?? '';
  return {
    source: 'pa',
    kind: 'ip',
    summary: `VPN 撞密碼來源 ${ip.publicIp}（${ip.region || '未知'}）：失敗 ${ip.failCount} 次、嘗試 ${ip.distinctAccounts} 帳號${ip.everSucceeded ? '、曾有成功登入' : ''}`,
    data: {
      ip: ip.publicIp,
      region: ip.region,
      failCount: ip.failCount,
      distinctAccounts: ip.distinctAccounts,
      everSucceeded: ip.everSucceeded,
      from,
      to,
    },
    defaultTitle: `VPN 撞密碼來源 ${ip.publicIp}${ip.everSucceeded ? '（曾成功登入）' : ''}`,
    defaultSeverity: ip.suspicious ? 'high' : 'medium',
    defaultCategory: 'bruteforce',
    lookupKey: { type: 'ip', value: ip.publicIp },
    link: '/firewall/vpn',
  };
}
</script>

<template>
  <div class="vpn-failures no-print" data-testid="vpn-failures-tab">
    <section v-if="data" class="vpn-fail-kpis">
      <GCard class="vpn-kpi">
        <div class="vpn-kpi-l">登入失敗總數</div>
        <div class="vpn-kpi-v c-danger">{{ data.summary.totalFailures.toLocaleString() }}</div>
      </GCard>
      <GCard class="vpn-kpi">
        <div class="vpn-kpi-l">非公司帳號失敗</div>
        <div class="vpn-kpi-v c-warning">{{ data.summary.nonCompanyFailures.toLocaleString() }}</div>
      </GCard>
      <GCard class="vpn-kpi">
        <div class="vpn-kpi-l">公司工號失敗</div>
        <div class="vpn-kpi-v">{{ data.summary.companyFailures.toLocaleString() }}</div>
      </GCard>
      <GCard class="vpn-kpi">
        <div class="vpn-kpi-l">來源 IP 數</div>
        <div class="vpn-kpi-v">{{ data.summary.uniqueIps.toLocaleString() }}</div>
      </GCard>
    </section>

    <AiExplainPanel
      v-if="canAi"
      data-testid="vpn-ai-panel"
      :input="aiInput"
      title="AI 判斷撞密碼"
      start-label="AI 判斷撞密碼"
      hint="只把期間內的登入失敗統計、來源 IP 失敗次數、嘗試帳號數、是否曾成功與地區（不含帳號原文與原始 log）送到公司內部 AI"
      frame="card"
    />

    <section class="vpn-fail-charts">
      <GCard>
        <template #header><h3 class="vpn-h3">登入成功 vs 失敗（G9）</h3></template>
        <GEChart chart="vpn-fail-g9" :option="g9Opt" height="240px" :loading="loading" ariaLabel="VPN 登入失敗趨勢" />
      </GCard>

      <GCard>
        <template #header><h3 class="vpn-h3">撞密碼來源 Top 10（G10）</h3></template>
        <GTable :columns="topIpColumns" :rows="data?.topIps ?? []" row-key="publicIp" :page-size="0" dense empty-title="無撞密碼紀錄">
          <template #cell-publicIp="{ row }">
            <span :class="{ 'c-danger vpn-bold': row.suspicious }">{{ row.publicIp }}</span>
          </template>
          <template #cell-everSucceeded="{ row }">
            <GBadge v-if="row.suspicious" tone="danger" variant="solid">曾成功（高風險）</GBadge>
            <GBadge v-else-if="row.everSucceeded" tone="warning" variant="soft">曾成功</GBadge>
            <span v-else class="vpn-muted">否</span>
          </template>
          <template #cell-actions="{ row }">
            <MarkButton :draft="buildDraft(row)" label="開事件單" />
          </template>
        </GTable>
      </GCard>
    </section>

    <GCard class="vpn-filter-card">
      <div class="vpn-filter-bar">
        <GInput
          v-if="canPersonal"
          :model-value="account"
          placeholder="嘗試帳號"
          @update:model-value="emit('update:account', String($event))"
          @keyup.enter="emit('search')"
        />
        <GInput
          :model-value="ip"
          placeholder="來源 IP"
          @update:model-value="emit('update:ip', String($event))"
          @keyup.enter="emit('search')"
        />
        <GInput
          :model-value="region"
          placeholder="地區（例 DE、US）"
          @update:model-value="emit('update:region', String($event))"
          @keyup.enter="emit('search')"
        />
        <GCheckbox
          :model-value="nonCompanyOnly"
          label="只看非公司帳號"
          @update:model-value="emit('update:nonCompanyOnly', Boolean($event)); emit('search')"
        />
        <GButton size="sm" variant="primary" icon="search" @click="emit('search')">篩選</GButton>
      </div>
    </GCard>

    <GCard>
      <GTable
        :columns="listColumns"
        :rows="(data?.items ?? []).map((e, i) => ({ ...e, _k: `${e.time}-${e.publicIp}-${i}` }))"
        row-key="_k"
        :loading="loading"
        :total="data?.total ?? 0"
        :page="page"
        :page-size="pageSize"
        dense
        empty-title="查無登入失敗事件"
        @update:page="emit('update:page', $event); emit('search')"
      >
        <template #cell-time="{ row }">{{ formatVpnTime(row.time) }}</template>
        <template #cell-account="{ row }">
          <span>{{ row.accountRaw || row.account || '（空白）' }}</span>
        </template>
        <template #cell-nonCompanyAccount="{ row }">
          <GBadge v-if="row.nonCompanyAccount" tone="warning" variant="soft">非公司帳號</GBadge>
          <GBadge v-else tone="info" variant="soft">公司工號</GBadge>
        </template>
        <template #cell-eventId="{ row }">
          <span>{{ row.eventId || row.stage }}</span>
        </template>
        <template #cell-error="{ row }">
          <span v-if="canPersonal">{{ row.error || row.description || (row.reason ? FAILURE_REASON_LABELS[row.reason as VpnFailureReason] : '—') }}</span>
          <span v-else>{{ row.reason ? (FAILURE_REASON_LABELS[row.reason as VpnFailureReason] ?? row.reason) : '其他失敗' }}</span>
        </template>
      </GTable>
    </GCard>
  </div>
</template>

<style scoped>
.vpn-failures {
  display: flex;
  flex-direction: column;
  gap: 12px;
}
.vpn-fail-kpis {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 12px;
}
.vpn-kpi {
  padding: 12px 14px;
}
.vpn-kpi-l {
  font-size: 12px;
  color: var(--text-2);
}
.vpn-kpi-v {
  font-size: 22px;
  font-weight: 700;
  margin-top: 4px;
}
.vpn-fail-charts {
  display: grid;
  grid-template-columns: 1fr 1.2fr;
  gap: 12px;
}
.vpn-h3 {
  margin: 0;
  font-size: 14px;
}
.vpn-filter-card {
  padding: 12px 14px;
}
.vpn-filter-bar {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  align-items: center;
}
.vpn-muted {
  color: var(--text-3);
  font-size: 12px;
}
.vpn-bold {
  font-weight: 700;
}
@media (max-width: 1100px) {
  .vpn-fail-kpis {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
  .vpn-fail-charts {
    grid-template-columns: 1fr;
  }
}
</style>
