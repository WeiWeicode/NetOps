<script setup lang="ts">
/**
 * SmartIT 端點資訊 › 端點電腦(SI-4;docs/SMARTIT-PLAN.md §8):SmartIT 在用電腦的基本資訊清單(使用者、部門、IP、OS、硬體、磁碟、Agent 與盤點時間、標記),
 * 點一列開明細抽屜(與 Windows 更新合規頁共用)。
 */
import { onMounted, ref } from 'vue';
import { useRoute } from 'vue-router';
import { describeError } from '@/api/gateway';
import { buildEndpointIncidentDraft, FAMILY_LABEL, fmtMb, fmtTime, MARK_META, STATUS_META, type EndpointItem, type MarkKind, type OsFamily } from '@/api/endpoints';
import EndpointDetailDrawer from '@/components/endpoints/EndpointDetailDrawer.vue';
import EndpointMarkModal from '@/components/endpoints/EndpointMarkModal.vue';
import MarkButton from '@/components/incident/MarkButton.vue';
import { useEndpoints } from '@/composables/useEndpoints';

const route = useRoute();
const ep = useEndpoints({ defaults: { sort: 'name' } });

const markOpen = ref(false);
const markTarget = ref<EndpointItem | null>(null);
const prefillIncidentId = ref<string | null>(null);
function openMark(item: EndpointItem, incidentId: string | null = null) {
  markTarget.value = item;
  prefillIncidentId.value = incidentId;
  markOpen.value = true;
}
async function onIncidentLinked(item: EndpointItem, incidentId: string) {
  const res = await ep.linkIncident(item, incidentId);
  if (res === 'open-modal') openMark(item, incidentId);
}
async function onSave(v: { id: string; kind: MarkKind; note: string; until: string | null; incidentId: string | null }) {
  if (await ep.saveMark(v.id, v)) {
    markOpen.value = false;
    prefillIncidentId.value = null;
  }
}
async function onClear(id: string) {
  if (await ep.clearMark(id)) {
    markOpen.value = false;
    prefillIncidentId.value = null;
  }
}

const familyOptions = [{ value: '', label: '全部 OS' }, ...(Object.keys(FAMILY_LABEL) as OsFamily[]).map((k) => ({ value: k, label: FAMILY_LABEL[k] }))];
const flagOptions = [
  { value: '', label: '全部電腦' },
  { value: 'agent-stale', label: 'Agent 逾期未回報' },
  { value: 'inventory-stale', label: '盤點逾期' },
];
const markOptions = [{ value: '', label: '全部標記' }, { value: 'unmarked', label: '未標記' }, { value: 'marked', label: '已標記' }, ...(Object.keys(MARK_META) as MarkKind[]).map((k) => ({ value: k, label: MARK_META[k].label }))];
const sortOptions = [
  { value: 'name', label: '依電腦名稱' },
  { value: 'agent', label: '依 Agent 回報(舊到新)' },
  { value: 'status', label: '依更新狀態' },
];
const diskFreePct = (i: EndpointItem) => (i.hardware.diskMb && i.hardware.diskFreeMb !== null ? Math.round((i.hardware.diskFreeMb / i.hardware.diskMb) * 100) : null);

onMounted(() => {
  const q = typeof route.query?.q === 'string' ? route.query.q.trim() : '';
  if (q) ep.filters.q = q;
  void ep.load();
});
</script>

<template>
  <div class="ep stack">
    <div class="toolbar">
      <span class="faint">{{ `資料來源 SmartIT · 讀取時間 ${fmtTime(ep.generatedAt.value)} · 共 ${ep.total.value} 台` }}</span>
      <span class="actions">
        <GButton size="sm" variant="secondary" icon="refresh" :loading="ep.refreshing.value" @click="ep.refresh()">重新整理</GButton>
        <GButton size="sm" variant="secondary" icon="download" @click="ep.exportCsv()">匯出 CSV</GButton>
      </span>
    </div>

    <GAlert v-if="ep.error.value" tone="danger">{{ describeError(ep.error.value) }}</GAlert>
    <GAlert v-if="ep.lastError.value" tone="warning" title="SmartIT 暫時讀不到,顯示的是上一次的資料">{{ ep.lastError.value.message }}(失敗時間 {{ fmtTime(ep.lastError.value.at) }})</GAlert>

    <GCard padding="sm">
      <div class="filters">
        <GSelect v-model="ep.filters.family" :options="familyOptions" @update:model-value="ep.applyFilter()" />
        <GSelect v-model="ep.filters.flag" :options="flagOptions" @update:model-value="ep.applyFilter()" />
        <GSelect v-model="ep.filters.mark" :options="markOptions" @update:model-value="ep.applyFilter()" />
        <GSelect v-model="ep.filters.sort" :options="sortOptions" @update:model-value="ep.applyFilter()" />
        <GInput v-model="ep.filters.q" icon="search" placeholder="電腦名稱 / IP / 使用者 / 部門 / OS" clearable @keyup.enter="ep.applyFilter()" />
        <GButton size="sm" variant="primary" @click="ep.applyFilter()">查詢</GButton>
        <GButton size="sm" variant="ghost" @click="ep.resetFilter()">重設</GButton>
      </div>
    </GCard>

    <GCard padding="none">
      <div class="tw">
        <table class="tbl">
          <thead>
            <tr>
              <th>電腦名稱 / IP</th><th>使用者 / 部門</th><th>作業系統</th><th>CPU / 記憶體</th><th>系統碟剩餘</th><th>機型</th><th>Agent 回報</th><th>完整盤點</th><th>更新</th><th>標記</th><th />
            </tr>
          </thead>
          <tbody>
            <tr v-for="i in ep.items.value" :key="i.id" class="click" @click="ep.openDetail(i.id)">
              <td>
                <div class="name">{{ i.computerName }}</div>
                <div class="mono faint xs">{{ i.ip ?? '—' }}</div>
              </td>
              <td>
                <div>{{ i.user.name ?? i.user.account ?? '—' }}<span v-if="i.user.employeeId" class="faint xs">({{ i.user.employeeId }})</span></div>
                <div class="faint xs">{{ i.user.department ?? '' }}</div>
              </td>
              <td>
                <div>{{ i.os.product }} {{ i.os.version ?? '' }}</div>
                <div class="mono faint xs">{{ i.os.buildText ?? '' }}</div>
              </td>
              <td>
                <div class="cpu" :title="i.hardware.cpu ?? ''">{{ i.hardware.cpu ?? '—' }}</div>
                <div class="faint xs" :class="{ warn: (i.hardware.memoryMb ?? 99999) < 4096 }">{{ fmtMb(i.hardware.memoryMb) }}</div>
              </td>
              <td class="nowrap" :class="{ warn: (diskFreePct(i) ?? 100) < 10 }">
                {{ fmtMb(i.hardware.diskFreeMb) }}<div class="faint xs">{{ diskFreePct(i) === null ? '' : `${diskFreePct(i)}% / ${fmtMb(i.hardware.diskMb)}` }}</div>
              </td>
              <td>
                <div>{{ i.hardware.manufacturer ?? '—' }}</div>
                <div class="faint xs">{{ i.hardware.model ?? '' }}</div>
              </td>
              <td class="nowrap" :class="{ warn: i.agent.stale }">{{ fmtTime(i.agent.lastCheckAt) }}</td>
              <td class="nowrap" :class="{ warn: i.inventory.stale }">{{ fmtTime(i.inventory.auditAt) }}</td>
              <td><GBadge :tone="STATUS_META[i.status].tone">{{ STATUS_META[i.status].label }}</GBadge></td>
              <td>
                <template v-if="i.mark">
                  <GBadge :tone="i.mark.expired ? 'neutral' : MARK_META[i.mark.kind].tone" :title="i.mark.note">{{ MARK_META[i.mark.kind].label }}</GBadge>
                  <div v-if="i.mark.incidentId" class="xs">
                    <RouterLink :to="{ path: '/ops/incidents', query: { id: i.mark.incidentId } }" class="inc-link mono" @click.stop>{{ i.mark.incidentId }}</RouterLink>
                  </div>
                </template>
                <span v-else class="faint">—</span>
              </td>
              <td class="nowrap" @click.stop>
                <div class="row-actions">
                  <GButton v-if="ep.canMark.value" size="sm" variant="ghost" icon="check-square" @click="openMark(i)">標記</GButton>
                  <MarkButton :draft="buildEndpointIncidentDraft(i, '/smartit/endpoints')" label="事件單" @marked="(id) => onIncidentLinked(i, id)" />
                </div>
              </td>
            </tr>
            <tr v-if="!ep.loading.value && !ep.items.value.length"><td colspan="11"><GEmpty compact title="沒有符合條件的電腦" /></td></tr>
            <tr v-if="ep.loading.value && !ep.items.value.length"><td colspan="11" class="faint">載入中…</td></tr>
          </tbody>
        </table>
      </div>
      <div v-if="ep.total.value" class="pager">
        <span class="faint">共 {{ ep.total.value }} 台 · 第 {{ ep.filters.page }} / {{ ep.totalPages.value }} 頁</span>
        <span>
          <GButton size="sm" variant="ghost" :disabled="(ep.filters.page ?? 1) <= 1" @click="ep.gotoPage((ep.filters.page ?? 1) - 1)">上一頁</GButton>
          <GButton size="sm" variant="ghost" :disabled="(ep.filters.page ?? 1) >= ep.totalPages.value" @click="ep.gotoPage((ep.filters.page ?? 1) + 1)">下一頁</GButton>
        </span>
      </div>
    </GCard>

    <EndpointDetailDrawer
      v-model="ep.detailOpen.value"
      :detail="ep.detail.value"
      :loading="ep.detailLoading.value"
      :error="ep.detailError.value"
      :can-mark="ep.canMark.value"
      page-path="/smartit/endpoints"
      @mark="openMark"
      @incident-linked="onIncidentLinked"
    />
    <EndpointMarkModal
      v-model:open="markOpen"
      :item="markTarget"
      :saving="ep.saving.value"
      :prefill-incident-id="prefillIncidentId"
      page-path="/smartit/endpoints"
      @save="onSave"
      @clear="onClear"
    />
  </div>
</template>

<style scoped>
.toolbar {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 12px;
  flex-wrap: wrap;
}
.toolbar .actions {
  display: flex;
  gap: 8px;
}
.stack {
  display: flex;
  flex-direction: column;
  gap: 14px;
}
.filters {
  display: flex;
  gap: 8px;
  flex-wrap: wrap;
  align-items: center;
}
.tw {
  overflow-x: auto;
}
.tbl {
  width: 100%;
  border-collapse: collapse;
  font-size: 13px;
}
.tbl th,
.tbl td {
  padding: 8px 10px;
  border-bottom: 1px solid var(--border, rgba(128, 128, 128, 0.18));
  text-align: left;
  vertical-align: top;
}
.tbl th {
  color: var(--text-3);
  font-weight: 500;
  white-space: nowrap;
}
.click {
  cursor: pointer;
}
.click:hover {
  background: var(--bg-hover, rgba(128, 128, 128, 0.08));
}
.nowrap {
  white-space: nowrap;
}
.name {
  font-weight: 600;
}
.cpu {
  max-width: 220px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.warn {
  color: var(--c-warning);
}
.inc-link {
  color: var(--c-primary);
  font-weight: 600;
  text-decoration: none;
}
.inc-link:hover {
  text-decoration: underline;
}
.row-actions {
  display: inline-flex;
  align-items: center;
  gap: 4px;
}
.pager {
  display: flex;
  justify-content: space-between;
  align-items: center;
  padding: 10px 14px;
}
</style>
