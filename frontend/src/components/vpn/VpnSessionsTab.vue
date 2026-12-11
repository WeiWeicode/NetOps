<script setup lang="ts">
/**
 * VPN 連線紀錄分頁(VP-4;docs/VPN-REPORT-PLAN.md §5.2、§5.5):
 *   - 表格(姓名 / 部門欄依 Q5 先隱藏)、分頁(上限 100)、排序、篩選
 *   - 點擊一列展開該次連線前後的原始事件(呼叫 /v1/vpn/session-events,不用 vpn_session.id)
 *   - 匯出 Excel 按鈕(需 netops.vpn-page.export,超過 1 年先擋)
 */
import { computed } from 'vue';
import { useRouter } from 'vue-router';
import {
  END_REASON_META,
  formatVpnDuration,
  formatVpnTime,
  type VpnEndReason,
  type VpnGroupStatsItem,
  type VpnSessionEvent,
  type VpnSessionItem,
  type VpnSessionSort,
  type VpnSessionsPage,
} from '@/api/vpn';
import type { Column } from '@/ui/components/GTable.vue';

const props = defineProps<{
  data: VpnSessionsPage | null;
  from: string;
  to: string;
  loading: boolean;
  exporting: boolean;
  canExport: boolean;
  account: string;
  group?: string;
  vpnGroups?: VpnGroupStatsItem[];
  machine: string;
  region: string;
  endReason: '' | VpnEndReason;
  sort: VpnSessionSort;
  page: number;
  pageSize: number;
  eventsModalOpen: boolean;
  eventsTarget: VpnSessionItem | null;
  eventsLoading: boolean;
  eventsError: string | null;
  eventsList: VpnSessionEvent[];
}>();

const emit = defineEmits<{
  (e: 'update:account', v: string): void;
  (e: 'update:group', v: string): void;
  (e: 'update:machine', v: string): void;
  (e: 'update:region', v: string): void;
  (e: 'update:endReason', v: '' | VpnEndReason): void;
  (e: 'update:sort', v: VpnSessionSort): void;
  (e: 'update:page', v: number): void;
  (e: 'update:pageSize', v: number): void;
  (e: 'update:eventsModalOpen', v: boolean): void;
  (e: 'search'): void;
  (e: 'export'): void;
  (e: 'open-events', row: VpnSessionItem): void;
}>();

const groupSelectOptions = computed(() => [
  { value: '', label: '全部 VPN 群組' },
  ...(props.vpnGroups ?? []).map((g) => ({ value: g.groupGuid, label: `${g.name} (${g.memberCount})` })),
]);

const columns: Column[] = [
  { key: 'account', label: '帳號 / 姓名', width: '150px' },
  { key: 'vpnGroups', label: 'VPN 群組', hideSm: true },
  { key: 'machine', label: '主機名稱', mono: true },
  { key: 'smartItManaged', label: 'SmartIT 納管', align: 'center', width: '108px', hideSm: true },
  { key: 'loginAt', label: '登入時間', mono: true, width: '165px' },
  { key: 'logoutAt', label: '登出時間', mono: true, width: '165px' },
  { key: 'durationSec', label: '時長', align: 'right', width: '110px' },
  { key: 'publicIp', label: '來源 IP / 地區', mono: true },
  { key: 'privateIp', label: '內網 IP', mono: true, hideSm: true },
  { key: 'client', label: '用戶端', hideSm: true },
  { key: 'endReason', label: '結束原因', align: 'center', width: '110px' },
];

const eventColumns: Column[] = [
  { key: 'time', label: '時間', mono: true, width: '165px' },
  { key: 'status', label: '狀態', width: '80px' },
  { key: 'stage', label: 'Stage', width: '100px' },
  { key: 'eventId', label: 'Event ID', mono: true },
  { key: 'publicIp', label: '來源 IP', mono: true },
  { key: 'privateIp', label: '內網 IP', mono: true },
  { key: 'detail', label: '說明 / 錯誤' },
];

const endReasonOptions = [
  { value: '', label: '全部結束原因' },
  { value: 'logout', label: '正常登出' },
  { value: 'expired', label: '逾時登出' },
  { value: 'relogin', label: '重新登入' },
  { value: 'unknown', label: '未記錄登出' },
  { value: 'open', label: '目前在線' },
];

const sortOptions = [
  { value: 'loginAt:desc', label: '登入時間（新到舊）' },
  { value: 'loginAt:asc', label: '登入時間（舊到新）' },
  { value: 'durationSec:desc', label: '時長（長到短）' },
  { value: 'durationSec:asc', label: '時長（短到長）' },
  { value: 'account:asc', label: '帳號（A → Z）' },
  { value: 'account:desc', label: '帳號（Z → A）' },
];

const pageSizeOptions = [
  { value: '20', label: '每頁 20 筆' },
  { value: '50', label: '每頁 50 筆' },
  { value: '100', label: '每頁 100 筆' },
];

let router: ReturnType<typeof useRouter> | null = null;
try {
  router = useRouter();
} catch {
  router = null;
}

function openSmartItEndpoint(machine: string) {
  if (!machine) return;
  void router?.push({ path: '/smartit/endpoints', query: { q: machine } });
}

function rowKeyOf(row: VpnSessionItem): string {
  return `${row.account}|${row.machine}|${row.loginAt}`;
}
</script>

<template>
  <div class="vpn-sessions no-print" data-testid="vpn-sessions-tab">
    <GCard class="vpn-filter-card">
      <div class="vpn-filter-bar">
        <GInput
          :model-value="account"
          placeholder="帳號 / 工號"
          @update:model-value="emit('update:account', String($event))"
          @keyup.enter="emit('search')"
        />
        <GSelect
          v-if="(vpnGroups?.length ?? 0) > 0"
          :model-value="group ?? ''"
          :options="groupSelectOptions"
          data-testid="vpn-sessions-group-select"
          @update:model-value="emit('update:group', String($event)); emit('update:page', 1); emit('search')"
        />
        <GInput
          :model-value="machine"
          placeholder="主機名稱"
          @update:model-value="emit('update:machine', String($event))"
          @keyup.enter="emit('search')"
        />
        <GInput
          :model-value="region"
          placeholder="地區（例 TW、SG）"
          @update:model-value="emit('update:region', String($event))"
          @keyup.enter="emit('search')"
        />
        <GSelect
          :model-value="endReason"
          :options="endReasonOptions"
          @update:model-value="emit('update:endReason', String($event) as '' | VpnEndReason); emit('search')"
        />
        <GSelect
          :model-value="sort"
          :options="sortOptions"
          @update:model-value="emit('update:sort', String($event) as VpnSessionSort); emit('search')"
        />
        <GSelect
          :model-value="String(pageSize)"
          :options="pageSizeOptions"
          @update:model-value="emit('update:pageSize', Number($event)); emit('update:page', 1); emit('search')"
        />
        <GButton size="sm" variant="primary" icon="search" @click="emit('search')">查詢</GButton>
        <template v-if="canExport">
          <GButton
            size="sm"
            variant="secondary"
            icon="download"
            :loading="exporting"
            data-testid="vpn-export-xlsx-btn"
            @click="emit('export')"
          >
            匯出 Excel
          </GButton>
          <span class="vpn-hint-inline">（匯出完整期間：{{ from }} ~ {{ to }}，不套用表內篩選）</span>
        </template>
      </div>
      <div class="vpn-hint">點選任一連線列可展開查看前後原始 GlobalProtect 事件；姓名 / 部門與 VPN 群組取自最新 AD 目錄快照（AD 未同步時留空）。</div>
    </GCard>

    <GCard>
      <GTable
        :columns="columns"
        :rows="(data?.items ?? []).map((r) => ({ ...r, _key: rowKeyOf(r) }))"
        row-key="_key"
        :loading="loading"
        :total="data?.total ?? 0"
        :page="page"
        :page-size="pageSize"
        clickable
        dense
        empty-title="查無符合條件的 VPN 連線紀錄"
        @update:page="emit('update:page', $event); emit('search')"
        @row-click="emit('open-events', $event)"
      >
        <template #cell-account="{ row }">
          <div class="vpn-acc-cell">
            <span class="mono">{{ row.account }}</span>
            <span v-if="row.name" class="vpn-acc-sub">{{ row.name }}<template v-if="row.department"> · {{ row.department }}</template></span>
          </div>
        </template>
        <template #cell-vpnGroups="{ row }">
          <div v-if="row.vpnGroups?.length" class="vpn-grp-cell">
            <GBadge
              v-for="g in row.vpnGroups.slice(0, 3)"
              :key="g.groupGuid"
              :tone="g.kind === 'base' ? 'primary' : 'info'"
              variant="soft"
              class="vpn-grp-pill"
              @click.stop="emit('update:group', g.groupGuid); emit('update:page', 1); emit('search')"
            >
              {{ g.name }}
            </GBadge>
            <span v-if="row.vpnGroups.length > 3" class="vpn-hint-inline">+{{ row.vpnGroups.length - 3 }}</span>
          </div>
          <span v-else class="vpn-hint-inline">—</span>
        </template>
        <template #cell-smartItManaged="{ row }">
          <GBadge
            v-if="row.smartItManaged === true"
            tone="success"
            variant="soft"
            class="vpn-grp-pill"
            data-testid="vpn-smartit-yes"
            title="點此前往 SmartIT 端點電腦查詢"
            @click.stop="openSmartItEndpoint(row.machine)"
          >
            是
          </GBadge>
          <GBadge
            v-else-if="row.smartItManaged === false"
            tone="warning"
            variant="soft"
            data-testid="vpn-smartit-no"
          >
            否
          </GBadge>
          <span v-else class="vpn-hint-inline" data-testid="vpn-smartit-na">—</span>
        </template>
        <template #cell-loginAt="{ row }">{{ formatVpnTime(row.loginAt) }}</template>
        <template #cell-logoutAt="{ row }">{{ formatVpnTime(row.logoutAt) }}</template>
        <template #cell-durationSec="{ row }">{{ formatVpnDuration(row.durationSec) }}</template>
        <template #cell-publicIp="{ row }">
          <span>{{ row.publicIp || '—' }}</span>
          <GBadge
            v-if="row.region"
            class="vpn-reg-badge"
            :tone="row.region.toUpperCase() !== 'TW' ? 'warning' : 'neutral'"
            variant="soft"
          >
            {{ row.region }}
          </GBadge>
        </template>
        <template #cell-client="{ row }">
          <span>{{ [row.os, row.clientVer].filter(Boolean).join(' / ') || '—' }}</span>
        </template>
        <template #cell-endReason="{ row }">
          <GBadge :tone="END_REASON_META[row.endReason as VpnEndReason]?.tone ?? 'neutral'" variant="soft">
            {{ END_REASON_META[row.endReason as VpnEndReason]?.label ?? row.endReason }}
          </GBadge>
        </template>
      </GTable>
    </GCard>

    <!-- 單次連線原始事件展開對話框 -->
    <GModal
      :open="eventsModalOpen"
      :title="eventsTarget ? `原始事件：${eventsTarget.account} / ${eventsTarget.machine || '未知主機'}` : '原始事件'"
      width="860px"
      @update:open="emit('update:eventsModalOpen', $event)"
    >
      <div v-if="eventsTarget" class="vpn-modal-sub">
        登入時間：{{ formatVpnTime(eventsTarget.loginAt) }} · 登出時間：{{ formatVpnTime(eventsTarget.logoutAt) }}
      </div>
      <GAlert v-if="eventsError" tone="danger" :title="eventsError" />
      <GTable
        :columns="eventColumns"
        :rows="eventsList.map((e, i) => ({ ...e, _idx: `${e.time}-${i}` }))"
        row-key="_idx"
        :loading="eventsLoading"
        :page-size="50"
        empty-title="查無原始事件（可能已超過 ClickHouse 保留期）"
        dense
      >
        <template #cell-time="{ row }">{{ formatVpnTime(row.time) }}</template>
        <template #cell-status="{ row }">
          <GBadge :tone="row.status === 'success' ? 'success' : 'danger'" variant="soft">{{ row.status }}</GBadge>
        </template>
        <template #cell-detail="{ row }">
          <span>{{ row.error || row.description || '—' }}</span>
        </template>
      </GTable>
    </GModal>
  </div>
</template>

<style scoped>
.vpn-sessions {
  display: flex;
  flex-direction: column;
  gap: 12px;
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
.vpn-hint {
  margin-top: 8px;
  font-size: 12px;
  color: var(--text-3);
}
.vpn-hint-inline {
  font-size: 12px;
  color: var(--text-3);
}
.vpn-reg-badge {
  margin-left: 6px;
}
.vpn-modal-sub {
  font-size: 12px;
  color: var(--text-2);
  margin-bottom: 10px;
}
.vpn-acc-cell {
  display: flex;
  flex-direction: column;
  gap: 1px;
}
.vpn-acc-sub {
  font-size: 11px;
  color: var(--text-3);
}
.vpn-grp-cell {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
  align-items: center;
}
.vpn-grp-pill {
  cursor: pointer;
}
.mono {
  font-family: var(--font-mono, ui-monospace, monospace);
}
</style>
