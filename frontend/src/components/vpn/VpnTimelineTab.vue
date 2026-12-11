<script setup lang="ts">
/**
 * VPN 人員時間軸分頁(VP-4;docs/VPN-REPORT-PLAN.md §5.3):
 *   - 選取人員(最多 20 人)與期間,以甘特圖(沿用 IR 時間線 custom series 模式)顯示每天在線時段
 */
import { computed, ref } from 'vue';
import { VPN_TIMELINE_MAX, type VpnGroupStatsItem, type VpnTimelineData } from '@/api/vpn';
import type { ChartThemeTokens } from '@/components/incident/timelineOption';
import { buildVpnTimelineOption } from '@/components/vpn/vpnCharts';
import GEChart from '@/ui/charts/GEChart.vue';

const props = defineProps<{
  data: VpnTimelineData | null;
  selectedAccounts: string[];
  selectedGroup?: string;
  vpnGroups?: VpnGroupStatsItem[];
  loading: boolean;
  tokens: ChartThemeTokens;
}>();

const emit = defineEmits<{
  (e: 'update:selectedAccounts', v: string[]): void;
  (e: 'pick-group', groupGuid: string): void;
  (e: 'refresh'): void;
}>();

const groupOptions = computed(() => [
  { value: '', label: '依 VPN 群組選人…' },
  ...(props.vpnGroups ?? []).map((g) => ({ value: g.groupGuid, label: `${g.name} (${g.memberCount} 人)` })),
]);

const manualInput = ref('');
const limitMsg = ref<string | null>(null);

function toggleAccount(acc: string) {
  limitMsg.value = null;
  const set = new Set(props.selectedAccounts);
  if (set.has(acc)) {
    set.delete(acc);
  } else {
    if (set.size >= VPN_TIMELINE_MAX) {
      limitMsg.value = `最多同時選取 ${VPN_TIMELINE_MAX} 位人員`;
      return;
    }
    set.add(acc);
  }
  emit('update:selectedAccounts', [...set]);
  emit('refresh');
}

function addManualAccount() {
  limitMsg.value = null;
  const parts = manualInput.value
    .split(/[,\s]+/)
    .map((s) => s.trim().toUpperCase())
    .filter(Boolean);
  if (!parts.length) return;
  const set = new Set(props.selectedAccounts);
  for (const p of parts) {
    if (set.size >= VPN_TIMELINE_MAX && !set.has(p)) {
      limitMsg.value = `最多同時選取 ${VPN_TIMELINE_MAX} 位人員`;
      break;
    }
    set.add(p);
  }
  manualInput.value = '';
  emit('update:selectedAccounts', [...set]);
  emit('refresh');
}

function clearSelection() {
  limitMsg.value = null;
  emit('update:selectedAccounts', []);
  emit('refresh');
}

const gantt = computed(() => {
  if (!props.data || !props.data.people.length) return { option: {}, rowCount: 0 };
  return buildVpnTimelineOption({
    people: props.data.people,
    from: props.data.from,
    to: props.data.to,
    tokens: props.tokens,
  });
});

const chartHeight = computed(() => `${Math.max(240, Math.min(720, 96 + gantt.value.rowCount * 36))}px`);
</script>

<template>
  <div class="vpn-timeline no-print" data-testid="vpn-timeline-tab">
    <GCard class="vpn-tl-picker">
      <div class="vpn-tl-controls">
        <GSelect
          v-if="(vpnGroups?.length ?? 0) > 0"
          :model-value="selectedGroup ?? ''"
          :options="groupOptions"
          data-testid="vpn-timeline-group-select"
          @update:model-value="emit('pick-group', String($event))"
        />
        <GInput
          v-model="manualInput"
          placeholder="輸入工號新增（逗號分隔，最多 20 人）"
          @keyup.enter="addManualAccount"
        />
        <GButton size="sm" variant="secondary" icon="plus" @click="addManualAccount">加入</GButton>
        <GButton v-if="selectedAccounts.length" size="sm" variant="ghost" @click="clearSelection">改看前 10 名</GButton>
        <span class="vpn-muted">已選 {{ selectedAccounts.length }} / {{ VPN_TIMELINE_MAX }}（未選時預設顯示本期前 10 名）</span>
      </div>
      <GAlert
        v-if="data?.group?.truncated"
        tone="warning"
        :title="`群組「${data.group.name}」共 ${data.group.totalMembers} 位成員，時間軸上限 ${VPN_TIMELINE_MAX} 人，已依本期使用時數前 ${VPN_TIMELINE_MAX} 名顯示`"
        class="vpn-tl-alert"
      />
      <GAlert v-if="limitMsg" tone="warning" :title="limitMsg" class="vpn-tl-alert" />
      <div v-if="data?.availableAccounts.length" class="vpn-chips">
        <GButton
          v-for="acc in data.availableAccounts.slice(0, 30)"
          :key="acc"
          size="sm"
          :variant="selectedAccounts.includes(acc) ? 'primary' : 'ghost'"
          @click="toggleAccount(acc)"
        >
          {{ acc }}
        </GButton>
      </div>
    </GCard>

    <GCard>
      <template #header>
        <div class="vpn-tl-head">
          <h3>人員在線時間軸（甘特圖）</h3>
          <div class="vpn-legend">
            <GBadge tone="info" variant="soft">正常 / 逾時</GBadge>
            <GBadge tone="warning" variant="soft">重新登入</GBadge>
            <GBadge tone="danger" variant="soft">未記錄登出</GBadge>
            <GBadge tone="success" variant="soft">目前在線</GBadge>
          </div>
        </div>
      </template>
      <GEmpty
        v-if="!loading && (!data || data.people.length === 0)"
        title="沒有可顯示的時間軸資料"
        description="所選期間或人員尚無 VPN 連線紀錄"
      />
      <GEChart
        v-else
        chart="vpn-timeline"
        :option="gantt.option"
        :height="chartHeight"
        :loading="loading"
        ariaLabel="人員 VPN 在線時間軸"
      />
    </GCard>
  </div>
</template>

<style scoped>
.vpn-timeline {
  display: flex;
  flex-direction: column;
  gap: 12px;
}
.vpn-tl-picker {
  padding: 12px 14px;
}
.vpn-tl-controls {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.vpn-tl-alert {
  margin-top: 8px;
}
.vpn-chips {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  margin-top: 10px;
}
.vpn-tl-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
}
.vpn-tl-head h3 {
  margin: 0;
  font-size: 14px;
}
.vpn-legend {
  display: flex;
  gap: 6px;
  flex-wrap: wrap;
}
.vpn-muted {
  font-size: 12px;
  color: var(--text-3);
}
</style>
