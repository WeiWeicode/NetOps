<script setup lang="ts">
/**
 * VPN 使用紀錄 › VPN 群組分頁(AO-4 V2;docs/AD-OBJECT-VPN-PLAN.md §6 V2):
 *   - 一列一個群組:種類、目標系統 / PA 規則、成員數、期間活躍成員數、總時數、最後使用時間、90 天未使用成員數
 *   - 點開抽屜顯示成員清單(工號、姓名、部門、帳號狀態、最後 VPN 登入、期間時數)與期間成員加入 / 移出異動
 */
import { computed, ref } from 'vue';
import { formatAdTime } from '@/api/adObjects';
import {
  formatVpnTime,
  type VpnGroupMembersResponse,
  type VpnGroupsResponse,
  type VpnGroupStatsItem,
} from '@/api/vpn';
import type { Column } from '@/ui/components/GTable.vue';
import PersonSourceTag from '@/components/ad-objects/PersonSourceTag.vue';

const props = defineProps<{
  data: VpnGroupsResponse | null;
  loading: boolean;
  adNotSynced: boolean;
  drawerOpen: boolean;
  drawerData: VpnGroupMembersResponse | null;
  drawerLoading: boolean;
  drawerError: string | null;
}>();

const emit = defineEmits<{
  (e: 'update:drawerOpen', v: boolean): void;
  (e: 'open-group', guid: string): void;
  (e: 'pick-account', account: string): void;
  (e: 'pick-group-sessions', guid: string): void;
}>();

const keyword = ref('');
const kindFilter = ref<'' | 'base' | 'access'>('');

const filteredItems = computed(() => {
  const list = props.data?.items ?? [];
  const kw = keyword.value.trim().toLowerCase();
  return list.filter((g) => {
    if (kindFilter.value && g.kind !== kindFilter.value) return false;
    if (kw) {
      const hay = [g.name, g.sam, g.targetSummary, g.note ?? '', ...g.paRuleNames].join(' ').toLowerCase();
      if (!hay.includes(kw)) return false;
    }
    return true;
  });
});

const columns: Column[] = [
  { key: 'name', label: 'VPN 群組', mono: true },
  { key: 'kind', label: '種類', width: '105px', align: 'center' },
  { key: 'targetSummary', label: 'PA 授權目標 / 規則' },
  { key: 'memberCount', label: '成員數', align: 'right', width: '85px' },
  { key: 'activeMemberCount', label: '本期活躍', align: 'right', width: '90px' },
  { key: 'totalHours', label: '本期時數', align: 'right', width: '95px' },
  { key: 'lastUsedAt', label: '最後使用', mono: true, width: '150px' },
  { key: 'inactive90dCount', label: '90 天未使用', align: 'right', width: '110px' },
];

const memberColumns: Column[] = [
  { key: 'sam', label: '帳號', mono: true, width: '110px' },
  { key: 'displayName', label: '姓名 / 部門' },
  { key: 'status', label: 'AD 狀態', width: '130px' },
  { key: 'lastVpnLoginAt', label: '最後 VPN 登入', mono: true, width: '155px' },
  { key: 'periodHours', label: '本期時數', align: 'right', width: '90px' },
];
</script>

<template>
  <div class="vpn-groups no-print" data-testid="vpn-groups-tab">
    <GCard v-if="adNotSynced" data-testid="vpn-groups-not-synced">
      <GEmpty
        title="尚無 AD 目錄快照"
        description="請先於網域控制站啟用 AD Agent 目錄同步並完成首次快照，即可在此查看 VPN 群組與成員使用狀況。"
      />
    </GCard>

    <template v-else>
      <GAlert v-if="data" tone="info" :title="data.membershipNote">
        查過去期間時，群組成員清單呈現的是最新 AD 狀態；點開群組抽屜可查看期間內的成員加入 / 移出異動紀錄。
        <template v-if="data.historyInfo.historyShorterThanThreshold">
          目前 VPN 紀錄僅涵蓋 {{ data.historyInfo.availableDays }} 天（自 {{ data.historyInfo.earliestVpnDay || '—' }} 起），少於
          {{ data.historyInfo.inactiveDays }} 天門檻，「未使用」計數僅供參考。
        </template>
      </GAlert>

      <div v-if="data" class="vg-kpis">
        <GStatCard
          label="VPN 群組"
          :value="data.summary.totalGroups"
          :hint="`基本權限 ${data.summary.baseGroups} · 存取目標 ${data.summary.accessGroups}`"
          icon="layers"
        />
        <GStatCard
          label="涵蓋不重複成員"
          :value="data.summary.totalDistinctMembers"
          hint="所有 VPN 群組有效使用者聯集"
          icon="users"
        />
        <GStatCard
          label="本期活躍成員"
          :value="data.summary.activeMembers"
          hint="查詢期間內有成功 VPN 登入"
          icon="user-check"
          tone="success"
        />
        <GStatCard
          :label="`${data.historyInfo.inactiveDays} 天未使用成員`"
          :value="data.summary.inactive90dMembers"
          hint="建議定期盤點移除"
          icon="clock"
          :tone="data.summary.inactive90dMembers > 0 ? 'warning' : 'neutral'"
        />
      </div>

      <GCard class="vg-filter-card">
        <div class="vg-filter-bar">
          <GInput v-model="keyword" placeholder="搜尋群組名稱、目標系統或 PA 規則" />
          <GSelect
            v-model="kindFilter"
            :options="[
              { value: '', label: '全部種類' },
              { value: 'base', label: '基本權限 (base)' },
              { value: 'access', label: '存取目標 (access)' },
            ]"
          />
          <span v-if="data && !data.policyAvailable" class="muted xs">PA 規則快照暫時無法讀取，授權目標顯示已存資料或 AD 說明</span>
        </div>
      </GCard>

      <GCard>
        <GTable
          :columns="columns"
          :rows="filteredItems"
          row-key="groupGuid"
          :loading="loading"
          :page-size="50"
          clickable
          dense
          empty-title="查無符合條件的 VPN 群組"
          @row-click="(row: VpnGroupStatsItem) => emit('open-group', row.groupGuid)"
        >
          <template #cell-name="{ row }">
            <div class="vg-name">
              <span>{{ row.name }}</span>
              <GBadge v-if="row.disabledMemberCount > 0" tone="danger" variant="soft">
                異常帳號 {{ row.disabledMemberCount }}
              </GBadge>
              <GBadge v-if="row.descMatchesPolicy === false" tone="warning" variant="soft">說明與規則不符</GBadge>
            </div>
          </template>
          <template #cell-kind="{ row }">
            <GBadge :tone="row.kind === 'base' ? 'primary' : 'info'" variant="soft">
              {{ row.kind === 'base' ? '基本權限' : '存取目標' }}
            </GBadge>
          </template>
          <template #cell-targetSummary="{ row }">
            <div class="vg-target">
              <span>{{ row.targetSummary || '—' }}</span>
              <span v-if="row.paRuleNames.length" class="muted xs">（規則：{{ row.paRuleNames.join(', ') }}）</span>
            </div>
          </template>
          <template #cell-totalHours="{ row }">{{ row.totalHours.toFixed(1) }} h</template>
          <template #cell-lastUsedAt="{ row }">{{ formatVpnTime(row.lastUsedAt) }}</template>
          <template #cell-inactive90dCount="{ row }">
            <GBadge v-if="row.inactive90dCount > 0" tone="warning" variant="soft">{{ row.inactive90dCount }}</GBadge>
            <span v-else class="muted">0</span>
          </template>
        </GTable>
      </GCard>

      <!-- 單一 VPN 群組成員抽屜 -->
      <GDrawer
        :model-value="drawerOpen"
        :title="drawerData ? `VPN 群組：${drawerData.group.name}` : 'VPN 群組成員'"
        width="820px"
        @update:model-value="emit('update:drawerOpen', $event)"
      >
        <template #actions>
          <GButton
            v-if="drawerData"
            size="sm"
            variant="secondary"
            icon="search"
            @click="emit('pick-group-sessions', drawerData.group.groupGuid)"
          >
            查看此群組連線紀錄
          </GButton>
        </template>

        <div v-if="drawerLoading" class="pad muted">載入成員中…</div>
        <GAlert v-else-if="drawerError" tone="danger" :title="drawerError" />
        <div v-else-if="drawerData" class="vg-drawer" data-testid="vpn-group-members-drawer">
          <div class="vg-drawer-meta">
            <GBadge :tone="drawerData.group.kind === 'base' ? 'primary' : 'info'">
              {{ drawerData.group.kind === 'base' ? '基本權限 (base)' : '存取目標 (access)' }}
            </GBadge>
            <span>成員 {{ drawerData.group.memberCount }} 人 · 本期活躍 {{ drawerData.group.activeMemberCount }} 人 · 本期 {{ drawerData.group.totalHours.toFixed(1) }} h</span>
          </div>
          <div v-if="drawerData.group.paRules.length" class="vg-rules">
            <strong>對應 PA 規則：</strong>
            <span v-for="r in drawerData.group.paRules" :key="r.name" class="vg-rule-chip mono">
              {{ r.name }} ({{ r.destinations.join(', ') || 'any' }})
            </span>
          </div>

          <h4 class="sec-title">有效成員清單（點擊帳號查看連線紀錄）</h4>
          <GTable
            :columns="memberColumns"
            :rows="drawerData.members"
            row-key="objectGuid"
            :page-size="50"
            clickable
            dense
            empty-title="此群組目前無使用者成員"
            @row-click="(row: { sam: string }) => emit('pick-account', row.sam)"
          >
            <template #cell-displayName="{ row }">
              <span>{{ row.displayName || '—' }}</span>
              <span v-if="row.department" class="muted xs"> · {{ row.department }}</span>
              <PersonSourceTag :source="row.personSource" />
            </template>
            <template #cell-status="{ row }">
              <div class="badges">
                <GBadge v-if="row.disabled" tone="danger" variant="soft">停用</GBadge>
                <GBadge v-else-if="row.expired" tone="danger" variant="soft">已到期</GBadge>
                <GBadge v-else-if="row.resignedOu" tone="warning" variant="soft">離職 OU</GBadge>
                <GBadge v-else tone="success" variant="soft">啟用</GBadge>
                <GBadge v-if="row.inactive90d" tone="warning" variant="soft">久未使用</GBadge>
                <GBadge v-if="row.minDepth > 1" tone="info" variant="soft">巢狀</GBadge>
              </div>
            </template>
            <template #cell-lastVpnLoginAt="{ row }">{{ formatVpnTime(row.lastVpnLoginAt) }}</template>
            <template #cell-periodHours="{ row }">{{ row.periodHours.toFixed(1) }} h</template>
          </GTable>

          <h4 class="sec-title">期間 / 近 30 天群組成員異動紀錄</h4>
          <GEmpty v-if="!drawerData.recentChanges.length" title="期間內尚無群組成員加入或移出紀錄" />
          <div v-else class="ch-list">
            <div v-for="c in drawerData.recentChanges" :key="c.id" class="ch-row">
              <GBadge :tone="c.changeType === 'member_add' ? 'primary' : 'warning'" variant="soft">
                {{ c.changeType === 'member_add' ? '加入' : '移出' }}
              </GBadge>
              <span class="mono">{{ c.memberSam || c.memberName || c.memberGuid }}</span>
              <span v-if="c.memberName && c.memberName !== c.memberSam" class="muted">{{ c.memberName }}</span>
              <span class="muted xs">{{ formatAdTime(c.occurredAt) }} · {{ c.source }}</span>
            </div>
          </div>
        </div>
      </GDrawer>
    </template>
  </div>
</template>

<style scoped>
.vpn-groups {
  display: flex;
  flex-direction: column;
  gap: 12px;
}
.vg-kpis {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(180px, 1fr));
  gap: 10px;
}
.vg-filter-card {
  padding: 12px 14px;
}
.vg-filter-bar {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.vg-name,
.badges {
  display: flex;
  align-items: center;
  gap: 5px;
  flex-wrap: wrap;
}
.vg-target {
  display: flex;
  flex-direction: column;
  gap: 2px;
  font-size: 12.5px;
}
.vg-drawer {
  display: flex;
  flex-direction: column;
  gap: 12px;
}
.vg-drawer-meta {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
  font-size: 13px;
}
.vg-rules {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  align-items: center;
  font-size: 12px;
}
.vg-rule-chip {
  padding: 2px 6px;
  border-radius: 6px;
  background: var(--bg-soft, rgba(128, 128, 128, 0.1));
}
.sec-title {
  margin: 6px 0 0;
  font-size: 13.5px;
}
.ch-list {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.ch-row {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 6px 10px;
  border: 1px solid var(--line);
  border-radius: 8px;
  font-size: 12.5px;
  flex-wrap: wrap;
}
.mono {
  font-family: var(--font-mono, ui-monospace, monospace);
}
.muted {
  color: var(--text-3);
}
.xs {
  font-size: 12px;
}
.pad {
  padding: 20px;
}
</style>
