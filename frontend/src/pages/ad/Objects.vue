<script setup lang="ts">
/**
 * AD 網域 › 網域物件頁(AO-3;docs/AD-OBJECT-VPN-PLAN.md §7、§8):
 *   - 上方指標卡:使用者(啟用/停用)、群組、電腦、最後同步狀態(逾 1 小時標黃)與立即同步
 *   - 完整快照大量刪除警告人工確認入口(HANDOFF 待辦)
 *   - 左側可收合 OU 樹 + 右側物件分頁(使用者 / 群組 / 電腦 / OU)、篩選、匯出 CSV、明細抽屜
 *   - 健康檢查分頁(9 大項盤點,含 Q17 說明欄疑似密碼遮罩)
 */
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { useRoute } from 'vue-router';
import {
  formatAdTime,
  GROUP_SCOPE_LABELS,
  type AdObjectClass,
  type AdObjectFlagFilter,
  type AdObjectListItem,
  type AdObjectSort,
} from '@/api/adObjects';
import AdHealthChecksTab from '@/components/ad-objects/AdHealthChecksTab.vue';
import AdObjectDrawer from '@/components/ad-objects/AdObjectDrawer.vue';
import AdOuTree from '@/components/ad-objects/AdOuTree.vue';
import PersonSourceTag from '@/components/ad-objects/PersonSourceTag.vue';
import { useAdObjects, type AdObjectsView } from '@/composables/useAdObjects';
import { confirm, toast } from '@/ui';
import type { Column } from '@/ui/components/GTable.vue';

const route = useRoute();
const ad = useAdObjects();
const runsModalOpen = ref(false);

const viewOptions: { value: AdObjectsView; label: string }[] = [
  { value: 'objects', label: '網域物件' },
  { value: 'health', label: '健康檢查' },
];

const classOptions = computed<{ value: AdObjectClass; label: string }[]>(() => [
  { value: 'user', label: `使用者 (${ad.totalCounts.value.users})` },
  { value: 'group', label: `群組 (${ad.totalCounts.value.groups})` },
  { value: 'computer', label: `電腦 (${ad.totalCounts.value.computers})` },
  { value: 'organizationalUnit', label: `OU (${ad.totalCounts.value.ous})` },
]);

const flagOptions = computed<{ value: AdObjectFlagFilter; label: string }[]>(() => {
  const cls = ad.filters.objectClass;
  const base: { value: AdObjectFlagFilter; label: string }[] = [{ value: '', label: '全部狀態' }];
  if (cls === 'user') {
    base.push(
      { value: 'enabled', label: '啟用中' },
      { value: 'disabled', label: '已停用' },
      { value: 'locked', label: '鎖定中' },
      { value: 'expired', label: '已到期' },
      { value: 'stale', label: '久未登入 (>90天)' },
      { value: 'pwd-never-expires', label: '密碼永不過期' },
      { value: 'pwd-not-required', label: '不需密碼' },
      { value: 'desc-pwd-suspect', label: '說明欄疑似含密碼' },
    );
  } else if (cls === 'group') {
    base.push(
      { value: 'vpn-group', label: '僅 VPN 群組' },
      { value: 'desc-pwd-suspect', label: '說明欄疑似含密碼' },
    );
  } else if (cls === 'computer') {
    base.push(
      { value: 'enabled', label: '啟用中' },
      { value: 'disabled', label: '已停用' },
      { value: 'stale', label: '久未登入 (>90天)' },
      { value: 'desc-pwd-suspect', label: '說明欄疑似含密碼' },
    );
  } else {
    base.push({ value: 'desc-pwd-suspect', label: '說明欄疑似含密碼' });
  }
  return base;
});

const sortOptions: { value: AdObjectSort; label: string }[] = [
  { value: 'name:asc', label: '名稱（A → Z）' },
  { value: 'name:desc', label: '名稱（Z → A）' },
  { value: 'sam:asc', label: '帳號（A → Z）' },
  { value: 'lastLogonAt:desc', label: '最後登入（新到舊）' },
  { value: 'lastLogonAt:asc', label: '最後登入（舊到新）' },
  { value: 'changedAt:desc', label: 'AD 異動時間（新到舊）' },
];

const domainOptions = computed(() => [
  { value: '', label: '全部網域' },
  ...ad.domains.value.map((d) => ({ value: d, label: d })),
]);

const columns = computed<Column[]>(() => {
  const cls = ad.filters.objectClass;
  if (cls === 'user') {
    return [
      { key: 'sam', label: '帳號', mono: true, width: '130px' },
      { key: 'displayName', label: '姓名' },
      { key: 'department', label: '部門', hideSm: true },
      { key: 'ouPath', label: 'OU', hideSm: true },
      { key: 'status', label: '狀態', width: '160px' },
      { key: 'lastLogonAt', label: '最後登入（約）', mono: true, width: '155px' },
      { key: 'pwdLastSetAt', label: '密碼最後設定', mono: true, hideSm: true, width: '145px' },
    ];
  }
  if (cls === 'group') {
    return [
      { key: 'name', label: '群組名稱', mono: true },
      { key: 'groupScope', label: '類型', width: '130px' },
      { key: 'description', label: '說明' },
      { key: 'memberCount', label: '成員數', align: 'right', width: '90px' },
      { key: 'vpn', label: 'VPN 群組', align: 'center', width: '120px' },
    ];
  }
  if (cls === 'computer') {
    return [
      { key: 'name', label: '電腦名稱', mono: true, width: '150px' },
      { key: 'os', label: '作業系統' },
      { key: 'ouPath', label: 'OU', hideSm: true },
      { key: 'status', label: '狀態', width: '100px' },
      { key: 'lastLogonAt', label: '最後登入（約）', mono: true, width: '155px' },
    ];
  }
  return [
    { key: 'name', label: 'OU 名稱' },
    { key: 'ouPath', label: '完整路徑' },
    { key: 'hasGpLink', label: 'GPO', align: 'center', width: '90px' },
    { key: 'description', label: '說明' },
  ];
});

const syncCardTone = computed(() => {
  const ds = ad.domainSummary.value;
  if (!ds) return 'neutral';
  if (ds.deleteWarningPending || ds.stale) return 'warning';
  return 'success';
});

const syncCardValue = computed(() => {
  const ds = ad.domainSummary.value;
  if (!ds?.lastRun) return '尚未同步';
  return formatAdTime(ds.lastRun.finishedAt);
});

const syncCardHint = computed(() => {
  const ds = ad.domainSummary.value;
  if (!ds?.lastRun) return '尚無同步紀錄';
  const kind = ds.lastRun.kind === 'full' ? '完整快照' : '增量同步';
  const warn = ds.stale ? '（逾 1 小時未更新）' : '';
  return `${ds.lastRun.computer} · ${kind}${warn}`;
});

/* ───── P3:立即同步冷卻倒數(跟隨 domainSummary.resyncCooldownSec,每秒遞減;比照 pages/firewall/Policies.vue) ───── */
const resyncCooldown = ref(0);
let resyncCooldownTimer: ReturnType<typeof setInterval> | undefined;

function clearResyncCooldownTimer() {
  if (resyncCooldownTimer !== undefined) {
    clearInterval(resyncCooldownTimer);
    resyncCooldownTimer = undefined;
  }
}

// 監聽 domainSummary 物件本身:每次重新載入都換新物件,伺服器回相同冷卻秒數時也會重新倒數(code-reviewer 建議 1)
watch(
  () => ad.domainSummary.value,
  (ds) => {
    clearResyncCooldownTimer();
    resyncCooldown.value = Math.max(0, Math.ceil(ds?.resyncCooldownSec ?? 0));
    if (resyncCooldown.value > 0) {
      resyncCooldownTimer = setInterval(() => {
        resyncCooldown.value = Math.max(0, resyncCooldown.value - 1);
        if (resyncCooldown.value === 0) clearResyncCooldownTimer();
      }, 1000);
    }
  },
  { immediate: true },
);

onBeforeUnmount(clearResyncCooldownTimer);

async function onResync() {
  const res = await ad.triggerResync();
  if (res.ok) toast.success(res.message);
  else toast.error(res.message);
}

async function onAckWarning(domain: string, runId: string) {
  const ok = await confirm({
    title: `確認 ${domain} 大量刪除警告`,
    message: `即將確認批次 ${runId}：確認後系統會將該批次的物件數記為新的正常基準（status=ok），下一次完整快照將會正常標記被刪除的物件。確定此次大量減少為合法 AD 變更？`,
    confirmText: '確認更新基準',
    tone: 'danger',
  });
  if (!ok) return;
  const res = await ad.ackWarning(runId);
  if (res.ok) toast.success(res.message);
  else toast.error(res.message);
}

async function onExport() {
  const res = await ad.exportCsv();
  if (res.ok) toast.success('已下載 AD 網域物件 CSV');
  else if (res.error) toast.error(res.error);
}

async function onSaveVpnGroup(
  guid: string,
  payload: { kind: 'base' | 'access'; isManualKind: boolean; note: string | null; version?: string },
) {
  const res = await ad.saveVpnGroup(guid, payload);
  if (res.ok) toast.success('已更新 VPN 群組設定');
  else if (res.error) toast.error(res.error);
}

function onSearch() {
  ad.paging.page = 1;
  void ad.loadObjects();
}

function onDomainChange(val: string | number) {
  ad.filters.domain = String(val);
  ad.filters.ouPath = '';
  ad.paging.page = 1;
  void ad.loadOuTree();
  if (ad.activeView.value === 'objects') void ad.loadObjects();
  else void ad.loadHealth();
}

onMounted(async () => {
  const qGuid = typeof route?.query?.guid === 'string' ? route.query.guid.trim() : '';
  const qSearch = typeof route?.query?.q === 'string' ? route.query.q.trim() : '';
  const qView = typeof route?.query?.view === 'string' ? route.query.view.trim() : '';
  if (qSearch) ad.filters.q = qSearch;
  if (qView === 'health') ad.activeView.value = 'health';
  await ad.loadAll();
  if (qGuid && !ad.notSynced.value) {
    void ad.openDetail(qGuid);
  }
});
</script>

<template>
  <div class="ad-obj-page" data-testid="ad-objects-page">
    <!-- 尚無任何快照(424 NETOPS_AD_DIRECTORY_NOT_SYNCED) -->
    <GCard v-if="ad.notSynced.value" class="not-synced" data-testid="ad-not-synced">
      <GEmpty
        title="尚無任何 AD 目錄同步快照"
        description="請確認網域控制站已升級 AD Agent 0.2.0 並於單一 DC 開啟 [directory] enabled = true，待首次完整快照傳入後即可瀏覽網域物件。"
      >
        <GButton v-if="ad.canResync.value" variant="primary" icon="refresh" :loading="ad.resyncing.value" @click="onResync">
          嘗試觸發立即同步
        </GButton>
      </GEmpty>
    </GCard>

    <template v-else>
      <GAlert v-if="ad.statusError.value" tone="danger" :title="ad.statusError.value" />

      <!-- 刪除防護警告人工確認橫幅(HANDOFF 待辦) -->
      <GAlert
        v-for="wd in ad.warningDomains.value"
        :key="wd.domain"
        tone="warning"
        :title="`網域 ${wd.domain} 完整快照觸發大量刪除防護（未標記刪除）`"
        data-testid="ad-delete-warning-banner"
      >
        <div class="warn-row">
          <span>{{ wd.lastFullRun?.message || '物件數減少超過門檻，已暫停標記刪除。若確認屬正常清理，請點擊更新基準。' }}</span>
          <GButton
            v-if="ad.canResync.value && wd.lastFullRun"
            size="sm"
            variant="secondary"
            :loading="ad.ackingWarning.value"
            data-testid="ad-ack-warning-btn"
            @click="onAckWarning(wd.domain, wd.lastFullRun.runId)"
          >
            確認更新刪除基準
          </GButton>
        </div>
      </GAlert>

      <!-- 上方指標卡(點了套用篩選) -->
      <div class="kpi-grid">
        <GStatCard
          label="使用者（啟用 / 停用）"
          :value="ad.totalCounts.value.users"
          :hint="`啟用 ${ad.totalCounts.value.enabledUsers} · 停用 ${ad.totalCounts.value.disabledUsers}`"
          icon="users"
          clickable
          data-testid="kpi-users"
          @click="ad.applyQuickFilter({ objectClass: 'user', flag: '' })"
        />
        <GStatCard
          label="停用使用者"
          :value="ad.totalCounts.value.disabledUsers"
          hint="點擊篩選停用帳號"
          icon="user-x"
          :tone="ad.totalCounts.value.disabledUsers > 0 ? 'warning' : 'neutral'"
          clickable
          data-testid="kpi-disabled-users"
          @click="ad.applyQuickFilter({ objectClass: 'user', flag: 'disabled' })"
        />
        <GStatCard
          label="群組"
          :value="ad.totalCounts.value.groups"
          hint="點擊查看群組清單"
          icon="layers"
          clickable
          data-testid="kpi-groups"
          @click="ad.applyQuickFilter({ objectClass: 'group', flag: '' })"
        />
        <GStatCard
          label="電腦"
          :value="ad.totalCounts.value.computers"
          hint="點擊查看電腦清單"
          icon="monitor"
          clickable
          data-testid="kpi-computers"
          @click="ad.applyQuickFilter({ objectClass: 'computer', flag: '' })"
        />
        <GStatCard
          label="最後同步時間"
          :value="syncCardValue"
          :hint="syncCardHint"
          icon="clock"
          :tone="syncCardTone"
          clickable
          data-testid="kpi-sync-status"
          @click="runsModalOpen = true"
        />
      </div>

      <!-- 主工具列 -->
      <GCard class="toolbar-card">
        <div class="toolbar-row">
          <GSegmented
            :model-value="ad.activeView.value"
            :options="viewOptions"
            data-testid="ad-view-tabs"
            @update:model-value="ad.setView(String($event) as AdObjectsView)"
          />
          <div class="toolbar-actions">
            <GSelect
              v-if="ad.domains.value.length > 1"
              :model-value="ad.filters.domain"
              :options="domainOptions"
              @update:model-value="onDomainChange"
            />
            <GButton size="sm" variant="ghost" icon="history" @click="runsModalOpen = true">同步紀錄</GButton>
            <GButton
              v-if="ad.canResync.value"
              size="sm"
              variant="secondary"
              icon="refresh"
              :loading="ad.resyncing.value"
              :disabled="resyncCooldown > 0"
              data-testid="ad-resync-btn"
              @click="onResync"
            >
              {{ resyncCooldown > 0 ? `冷卻中 (${resyncCooldown}s)` : '立即同步' }}
            </GButton>
            <GButton size="sm" variant="ghost" icon="refresh-cw" :loading="ad.loading.value" @click="ad.loadAll()">
              重新整理
            </GButton>
          </div>
        </div>
      </GCard>

      <!-- 主體：物件清單（左側 OU 樹 + 右側清單） -->
      <div v-if="ad.activeView.value === 'objects'" class="split-layout">
        <GCard class="ou-pane" :class="{ collapsed: ad.ouCollapsed.value }">
          <div class="ou-pane-head">
            <strong v-if="!ad.ouCollapsed.value">OU 樹</strong>
            <GButton
              size="sm"
              variant="ghost"
              :icon="ad.ouCollapsed.value ? 'panel-open' : 'panel-close'"
              :aria-label="ad.ouCollapsed.value ? '展開 OU 樹' : '收合 OU 樹'"
              @click="ad.ouCollapsed.value = !ad.ouCollapsed.value"
            />
          </div>
          <AdOuTree
            v-if="!ad.ouCollapsed.value"
            :nodes="ad.ouTree.value"
            :selected-domain="ad.filters.domain"
            :selected-ou-path="ad.filters.ouPath"
            :active-class="ad.filters.objectClass"
            @select="ad.selectOu"
          />
        </GCard>

        <div class="list-pane">
          <GCard class="filter-card">
            <div class="filter-top">
              <GSegmented
                :model-value="ad.filters.objectClass"
                :options="classOptions"
                data-testid="ad-class-tabs"
                @update:model-value="ad.setObjectClass(String($event) as AdObjectClass)"
              />
              <div class="filter-right">
                <GBadge v-if="ad.filters.ouPath" tone="primary" variant="soft">
                  OU：{{ ad.filters.ouPath }}
                  <button type="button" class="clear-ou" aria-label="清除 OU 篩選" @click="ad.selectOu(ad.filters.domain, '')">×</button>
                </GBadge>
                <GButton
                  size="sm"
                  variant="secondary"
                  icon="download"
                  :loading="ad.exporting.value"
                  data-testid="ad-export-csv-btn"
                  @click="onExport"
                >
                  匯出 CSV
                </GButton>
              </div>
            </div>

            <div class="filter-inputs">
              <GInput
                v-model="ad.filters.q"
                placeholder="搜尋帳號 / 姓名 / 部門 / 說明 / DN"
                @keyup.enter="onSearch"
              />
              <GSelect
                :model-value="ad.filters.flag"
                :options="flagOptions"
                @update:model-value="ad.filters.flag = String($event) as AdObjectFlagFilter; onSearch()"
              />
              <GSelect
                :model-value="ad.filters.sort"
                :options="sortOptions"
                @update:model-value="ad.filters.sort = String($event) as AdObjectSort; onSearch()"
              />
              <GButton size="sm" variant="primary" icon="search" @click="onSearch">查詢</GButton>
            </div>
          </GCard>

          <GAlert v-if="ad.error.value" tone="danger" :title="ad.error.value" />

          <GCard>
            <GTable
              :columns="columns"
              :rows="ad.items.value"
              row-key="objectGuid"
              :loading="ad.loading.value"
              :total="ad.total.value"
              :page="ad.paging.page"
              :page-size="ad.paging.pageSize"
              clickable
              dense
              empty-title="查無符合條件的 AD 網域物件"
              @update:page="ad.paging.page = $event; ad.loadObjects()"
              @row-click="(row: AdObjectListItem) => ad.openDetail(row.objectGuid)"
            >
              <template #cell-status="{ row }">
                <div class="status-badges">
                  <GBadge v-if="row.disabled" tone="danger" variant="soft">停用</GBadge>
                  <GBadge v-else tone="success" variant="soft">啟用</GBadge>
                  <GBadge v-if="row.lockedOut === true" tone="danger">鎖定</GBadge>
                  <GBadge v-if="row.expired" tone="warning" variant="soft">已到期</GBadge>
                  <GBadge v-if="row.descriptionMasked" tone="danger" variant="soft">密碼疑慮</GBadge>
                </div>
              </template>
              <template #cell-department="{ row }">
                {{ row.department || '—' }}<PersonSourceTag :source="row.personSource" />
              </template>
              <template #cell-lastLogonAt="{ row }">{{ formatAdTime(row.lastLogonAt, true) }}</template>
              <template #cell-pwdLastSetAt="{ row }">{{ formatAdTime(row.pwdLastSetAt) }}</template>
              <template #cell-groupScope="{ row }">
                {{ row.groupScope ? (GROUP_SCOPE_LABELS[row.groupScope] ?? row.groupScope) : '—' }}
                <span class="muted xs">{{ row.groupSecurity === false ? '· 發布' : '· 安全性' }}</span>
              </template>
              <template #cell-description="{ row }">
                <span :class="{ 'masked-cell': row.descriptionMasked }">{{ row.description || '—' }}</span>
              </template>
              <template #cell-vpn="{ row }">
                <GBadge v-if="row.isVpnGroup" :tone="row.vpnGroupKind === 'base' ? 'primary' : 'info'" variant="soft">
                  {{ row.vpnGroupKind === 'base' ? 'VPN 基本' : 'VPN 存取' }}
                </GBadge>
                <span v-else class="muted">—</span>
              </template>
              <template #cell-hasGpLink="{ row }">
                <GBadge v-if="row.hasGpLink" tone="info" variant="soft">有 GPO</GBadge>
                <span v-else class="muted">—</span>
              </template>
            </GTable>
          </GCard>
        </div>
      </div>

      <!-- 健康檢查分頁 -->
      <AdHealthChecksTab
        v-else
        :data="ad.health.value"
        :loading="ad.healthLoading.value"
        :error="ad.healthError.value"
        v-model:stale-days="ad.healthStaleDays.value"
        @refresh="ad.loadHealth()"
        @open-guid="ad.openDetail"
      />

      <!-- 物件明細抽屜 -->
      <AdObjectDrawer
        v-model="ad.drawerOpen.value"
        :detail="ad.detail.value"
        :loading="ad.detailLoading.value"
        :error="ad.detailError.value"
        :can-edit-vpn-group="ad.canEditVpnGroup.value"
        :saving-vpn-group="ad.savingVpnGroup.value"
        @open-guid="ad.openDetail"
        @save-vpn-group="onSaveVpnGroup"
      />

      <!-- 近期同步紀錄對話框 -->
      <GModal v-model:open="runsModalOpen" title="近期 AD 目錄同步紀錄" width="840px">
        <GEmpty v-if="!ad.status.value?.recentRuns.length" title="尚無同步紀錄" />
        <div v-else class="runs-list">
          <div v-for="r in ad.status.value.recentRuns" :key="r.runId" class="run-row">
            <div class="run-head">
              <GBadge :tone="r.status === 'ok' ? 'success' : r.status === 'warning' ? 'warning' : 'danger'" variant="soft">
                {{ r.status }}
              </GBadge>
              <span class="mono">{{ r.domain }} · {{ r.computer }}</span>
              <GBadge tone="neutral" variant="soft">{{ r.kind === 'full' ? '完整快照' : '增量' }}</GBadge>
              <span class="muted xs">{{ formatAdTime(r.finishedAt) }}</span>
            </div>
            <div class="muted xs">
              物件 {{ r.totalObjects }} · 更新 {{ r.upsertedCount }} · 刪除 {{ r.deletedCount }} · 異動 {{ r.changeCount }}
              <span v-if="r.message"> · {{ r.message }}</span>
            </div>
          </div>
        </div>
      </GModal>
    </template>
  </div>
</template>

<style scoped>
.ad-obj-page {
  display: flex;
  flex-direction: column;
  gap: 12px;
}
.kpi-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(180px, 1fr));
  gap: 10px;
}
.toolbar-card,
.filter-card {
  padding: 12px 14px;
}
.toolbar-row,
.filter-top,
.warn-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
}
.toolbar-actions,
.filter-right,
.filter-inputs {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.filter-inputs {
  margin-top: 10px;
}
.split-layout {
  display: grid;
  grid-template-columns: 260px minmax(0, 1fr);
  gap: 12px;
  align-items: start;
}
.split-layout:has(.ou-pane.collapsed) {
  grid-template-columns: 52px minmax(0, 1fr);
}
@media (max-width: 960px) {
  .split-layout,
  .split-layout:has(.ou-pane.collapsed) {
    grid-template-columns: minmax(0, 1fr);
  }
}
.ou-pane {
  padding: 10px;
  max-height: 75vh;
}
/* 捲動放在內層:卡片本身捲動時,玻璃邊框(.glass-edge::before)會跟著內容移動,看起來像內容超出卡片 */
.ou-pane :deep(.body) {
  min-height: 0;
  overflow-y: auto;
}
.ou-pane-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin-bottom: 6px;
}
.list-pane {
  display: flex;
  flex-direction: column;
  gap: 12px;
  min-width: 0;
}
.status-badges {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
}
.clear-ou {
  border: 0;
  background: transparent;
  color: inherit;
  cursor: pointer;
  margin-left: 4px;
  font-weight: 700;
}
.masked-cell {
  color: var(--c-danger, #e0483e);
  font-size: 12px;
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
.runs-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.run-row {
  padding: 8px 10px;
  border: 1px solid var(--line);
  border-radius: 8px;
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.run-head {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  font-size: 13px;
}
</style>
