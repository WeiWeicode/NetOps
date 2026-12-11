<script setup lang="ts">
/**
 * 防火牆 PA-560 › VPN 使用紀錄(VP-4;docs/VPN-REPORT-PLAN.md §5、§5.5、§7):
 *   - 四個分頁:總覽、連線紀錄(個人權限)、人員時間軸(個人權限)、登入失敗
 *   - 期間預設:今天 / 7 天 / 30 天 / 本月 / 上個月 / 今年 / 去年 / 自訂(上限 1 年)
 *   - 總覽提供「列印 / 存 PDF」按鈕(沿用全域 @media print + ui/print.ts,A4 橫式 1–2 頁,只含統計不含個人明細)
 *   - 匯出 Excel 按鈕(需 netops.vpn-page.export)呼叫 VP-3 export.xlsx,超過 1 年先擋
 *   - 所有 PA 字串一律純文字輸出,不使用 v-html
 */
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import { useRoute } from 'vue-router';
import { formatVpnTime, vpnIncompleteNotice, VPN_PRESET_OPTIONS, type VpnPreset, type VpnTab } from '@/api/vpn';
import type { ChartThemeTokens } from '@/components/incident/timelineOption';
import VpnFailuresTab from '@/components/vpn/VpnFailuresTab.vue';
import VpnGroupsTab from '@/components/vpn/VpnGroupsTab.vue';
import VpnOverviewTab from '@/components/vpn/VpnOverviewTab.vue';
import VpnPermissionReviewTab from '@/components/vpn/VpnPermissionReviewTab.vue';
import VpnSessionsTab from '@/components/vpn/VpnSessionsTab.vue';
import VpnTimelineTab from '@/components/vpn/VpnTimelineTab.vue';
import VpnUsageConsistencyTab from '@/components/vpn/VpnUsageConsistencyTab.vue';
import { useVpn } from '@/composables/useVpn';
import { toast } from '@/ui';

const vpn = useVpn();
let route: ReturnType<typeof useRoute> | null = null;
try {
  route = useRoute();
} catch {
  route = null;
}

const themeTick = ref(0);
const printedAt = ref('');
let mo: MutationObserver | null = null;

onMounted(() => {
  if (typeof document !== 'undefined') {
    mo = new MutationObserver(() => themeTick.value++);
    mo.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme', 'data-style'] });
  }
  printedAt.value = formatVpnTime(new Date().toISOString());

  // AO-3 / AO-4 跨頁跳轉參數(?tab=sessions&account=S112009 / ?tab=groups&group=...)
  const q = route?.query;
  const qTab = typeof q?.tab === 'string' ? q.tab.trim() : '';
  const qAcc = typeof q?.account === 'string' ? q.account.trim() : '';
  const qGrp = typeof q?.group === 'string' ? q.group.trim() : '';
  if (qAcc) vpn.filters.account = qAcc;
  if (qTab === 'sessions' && vpn.canPersonal.value) {
    if (qGrp) vpn.filters.group = qGrp;
    vpn.setTab('sessions');
    return;
  }
  if (qTab === 'groups' && vpn.canAdObjects.value) {
    vpn.setTab('groups');
    if (qGrp) void vpn.openGroupMembers(qGrp);
    return;
  }
  if (qTab === 'review' && vpn.canAdObjects.value) {
    vpn.setTab('review');
    return;
  }
  if (qTab === 'usage' && vpn.canAdObjects.value) {
    vpn.setTab('usage');
    return;
  }
  if (qTab === 'timeline' && vpn.canPersonal.value) {
    vpn.setTab('timeline');
    return;
  }
  void vpn.loadActiveTab();
});

onBeforeUnmount(() => mo?.disconnect());

function token(name: string, fallback: string): string {
  void themeTick.value;
  if (typeof document === 'undefined') return fallback;
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim() || fallback;
}

const tokens = computed<ChartThemeTokens>(() => ({
  critical: token('--c-danger', '#e0483e'),
  high: token('--c-warning', '#e0901a'),
  medium: token('--c-info', '#2f7de1'),
  low: token('--c-cyan', '#0891b2'),
  primary: token('--c-primary', '#0369a1'),
  text: token('--text', '#0b2233'),
  text2: token('--text-2', '#475d6e'),
  text3: token('--text-3', '#6b7f8e'),
  line: token('--line', 'rgba(11,34,51,0.12)'),
  surface: token('--bg', '#ffffff'),
  heatLow: token('--heat-1', 'rgba(47,125,225,0.12)'),
  heatHigh: token('--heat-4', 'rgba(224,72,62,0.36)'),
}));

const activeMeta = computed(() => {
  if (vpn.activeTab.value === 'overview') return vpn.overview.value?.meta ?? null;
  if (vpn.activeTab.value === 'sessions') return vpn.sessionsPage.value?.meta ?? null;
  if (vpn.activeTab.value === 'groups') return vpn.groupsData.value?.meta ?? null;
  if (vpn.activeTab.value === 'review') return vpn.reviewData.value?.meta ?? null;
  if (vpn.activeTab.value === 'usage') return null;
  if (vpn.activeTab.value === 'timeline') return vpn.timeline.value?.meta ?? null;
  return vpn.failures.value?.meta ?? null;
});

const incompleteNotice = computed(() => vpnIncompleteNotice(activeMeta.value));

function onPresetChange(val: string | number) {
  vpn.applyPreset(String(val) as VpnPreset);
}

function onCustomQuery() {
  vpn.preset.value = 'custom';
  vpn.sessionPaging.page = 1;
  vpn.failPaging.page = 1;
  void vpn.loadActiveTab();
}

async function onExport() {
  const ok = await vpn.exportXlsx();
  if (!ok && vpn.exportError.value) {
    toast.error(vpn.exportError.value);
  }
}

function onPrint() {
  printedAt.value = formatVpnTime(new Date().toISOString());
  vpn.printOverview();
}
</script>

<template>
  <div class="vpn-page">
    <!-- 列印專用抬頭(僅在 @media print 顯示,A4 橫式 1–2 頁) -->
    <header class="vpn-print-header">
      <h1>VPN（GlobalProtect）使用統計總覽</h1>
      <div class="vpn-print-meta">
        <span>統計期間：{{ vpn.from.value }} ~ {{ vpn.to.value }}</span>
        <span>產生時間：{{ printedAt }}</span>
        <span>僅含彙整統計，不含個人明細</span>
      </div>
    </header>

    <!-- 上方工具列(期間、分頁、列印 / 匯出;列印時隱藏) -->
    <GCard class="vpn-toolbar no-print">
      <div class="vpn-toolbar-row">
        <GSegmented
          :model-value="vpn.activeTab.value"
          :options="vpn.visibleTabs.value"
          data-testid="vpn-tabs"
          @update:model-value="vpn.setTab(String($event) as VpnTab)"
        />
        <div class="vpn-toolbar-actions">
          <GButton
            v-if="vpn.activeTab.value === 'overview'"
            size="sm"
            variant="secondary"
            icon="printer"
            data-testid="vpn-print-btn"
            @click="onPrint"
          >
            列印 / 存 PDF
          </GButton>
          <template v-if="vpn.canExport.value">
            <span class="vpn-export-period" data-testid="vpn-export-period">
              匯出期間：{{ vpn.from.value }} ~ {{ vpn.to.value }}
            </span>
            <GButton
              size="sm"
              variant="primary"
              icon="download"
              :loading="vpn.exporting.value"
              data-testid="vpn-toolbar-export-btn"
              @click="onExport"
            >
              匯出 Excel
            </GButton>
          </template>
          <GButton size="sm" variant="ghost" icon="refresh" :loading="vpn.loading.value" @click="vpn.loadActiveTab()">
            重新整理
          </GButton>
        </div>
      </div>

      <div class="vpn-toolbar-row vpn-range-row">
        <GSegmented :model-value="vpn.preset.value" :options="VPN_PRESET_OPTIONS" @update:model-value="onPresetChange" />
        <div class="vpn-custom-dates">
          <GInput
            v-model="vpn.from.value"
            type="date"
            aria-label="開始日期"
            @change="vpn.preset.value = 'custom'"
          />
          <span class="vpn-sep">~</span>
          <GInput
            v-model="vpn.to.value"
            type="date"
            aria-label="結束日期"
            @change="vpn.preset.value = 'custom'"
          />
          <GInput
            v-if="vpn.activeTab.value === 'overview'"
            v-model="vpn.filters.region"
            placeholder="地區篩選（選填）"
            @keyup.enter="onCustomQuery"
          />
          <GButton size="sm" variant="secondary" @click="onCustomQuery">套用</GButton>
        </div>
      </div>
    </GCard>

    <!-- 驗證 / API / 匯出錯誤與資料完整度提示 -->
    <GAlert
      v-if="vpn.rangeError.value"
      :tone="vpn.exportRangeError.value ? 'danger' : 'warning'"
      :title="vpn.rangeError.value"
      data-testid="vpn-range-error"
    />
    <GAlert v-if="vpn.exportError.value" tone="danger" :title="vpn.exportError.value" data-testid="vpn-export-error" />
    <GAlert v-if="vpn.error.value" tone="danger" :title="vpn.error.value" />
    <GAlert
      v-if="incompleteNotice && !vpn.rangeError.value"
      tone="warning"
      title="資料不完整提醒"
      data-testid="vpn-incomplete-alert"
    >
      {{ incompleteNotice }}
    </GAlert>

    <!-- 四個分頁 -->
    <VpnOverviewTab
      v-if="vpn.activeTab.value === 'overview'"
      :overview="vpn.overview.value"
      :people="vpn.people.value"
      :failures="vpn.overviewFailures.value"
      :failures-error="vpn.overviewFailuresError.value"
      :can-personal="vpn.canPersonal.value"
      :loading="vpn.loading.value"
      :tokens="tokens"
      @pick-account="vpn.jumpToAccountSessions"
    />

    <VpnSessionsTab
      v-else-if="vpn.activeTab.value === 'sessions' && vpn.canPersonal.value"
      :data="vpn.sessionsPage.value"
      :from="vpn.from.value"
      :to="vpn.to.value"
      :loading="vpn.loading.value"
      :exporting="vpn.exporting.value"
      :can-export="vpn.canExport.value"
      v-model:account="vpn.filters.account"
      v-model:group="vpn.filters.group"
      :vpn-groups="vpn.groupOptions.value"
      v-model:machine="vpn.filters.machine"
      v-model:region="vpn.filters.region"
      v-model:end-reason="vpn.filters.endReason"
      v-model:sort="vpn.filters.sort"
      v-model:page="vpn.sessionPaging.page"
      v-model:page-size="vpn.sessionPaging.pageSize"
      v-model:events-modal-open="vpn.eventsModalOpen.value"
      :events-target="vpn.eventsTarget.value"
      :events-loading="vpn.eventsLoading.value"
      :events-error="vpn.eventsError.value"
      :events-list="vpn.eventsList.value"
      @search="vpn.loadSessions()"
      @export="onExport"
      @open-events="vpn.openSessionEvents"
    />

    <VpnGroupsTab
      v-else-if="vpn.activeTab.value === 'groups' && vpn.canAdObjects.value"
      :data="vpn.groupsData.value"
      :loading="vpn.loading.value"
      :ad-not-synced="vpn.groupsAdNotSynced.value"
      v-model:drawer-open="vpn.groupDrawerOpen.value"
      :drawer-data="vpn.groupDrawerData.value"
      :drawer-loading="vpn.groupDrawerLoading.value"
      :drawer-error="vpn.groupDrawerError.value"
      @open-group="vpn.openGroupMembers"
      @pick-account="vpn.jumpToAccountSessions"
      @pick-group-sessions="vpn.jumpToGroupSessions"
    />

    <VpnPermissionReviewTab
      v-else-if="vpn.activeTab.value === 'review' && vpn.canAdObjects.value"
      :data="vpn.reviewData.value"
      :loading="vpn.loading.value"
      :ad-not-synced="vpn.reviewAdNotSynced.value"
      @pick-account="vpn.jumpToAccountSessions"
    />

    <VpnUsageConsistencyTab
      v-else-if="vpn.activeTab.value === 'usage' && vpn.canAdObjects.value"
      :usage="vpn.usageAuditData.value"
      :usage-loading="vpn.usageAuditLoading.value"
      :usage-error="vpn.usageAuditError.value"
      :usage-days="vpn.usageDays.value"
      :consistency="vpn.consistencyData.value"
      :consistency-loading="vpn.consistencyLoading.value"
      :consistency-error="vpn.consistencyError.value"
      :ad-not-synced="vpn.usageTabAdNotSynced.value"
      @change-days="vpn.loadUsageAudit($event)"
      @pick-account="vpn.jumpToAccountSessions"
    />

    <VpnTimelineTab
      v-else-if="vpn.activeTab.value === 'timeline' && vpn.canPersonal.value"
      :data="vpn.timeline.value"
      v-model:selected-accounts="vpn.selectedAccounts.value"
      :selected-group="vpn.timelineGroup.value"
      :vpn-groups="vpn.groupOptions.value"
      :loading="vpn.loading.value"
      :tokens="tokens"
      @pick-group="vpn.pickTimelineGroup"
      @refresh="vpn.loadTimeline()"
    />

    <VpnFailuresTab
      v-else
      :data="vpn.failures.value"
      :loading="vpn.loading.value"
      :can-personal="vpn.canPersonal.value"
      :can-ai="vpn.canAi.value"
      :from="vpn.rangeError.value ? '' : vpn.from.value"
      :to="vpn.rangeError.value ? '' : vpn.to.value"
      v-model:account="vpn.filters.account"
      v-model:region="vpn.filters.region"
      v-model:ip="vpn.filters.failIp"
      v-model:non-company-only="vpn.filters.nonCompanyOnly"
      v-model:page="vpn.failPaging.page"
      :page-size="vpn.failPaging.pageSize"
      :tokens="tokens"
      @search="vpn.loadFailures()"
    />
  </div>
</template>

<style scoped>
.vpn-page {
  display: flex;
  flex-direction: column;
  gap: 14px;
}
.vpn-toolbar {
  padding: 12px 14px;
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.vpn-toolbar-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
}
.vpn-toolbar-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.vpn-export-period {
  font-size: 12px;
  color: var(--text-3);
}
.vpn-custom-dates {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}
.vpn-sep {
  color: var(--text-3);
}
.vpn-print-header {
  display: none;
}

@media print {
  @page {
    size: A4 landscape;
    margin: 8mm 10mm;
  }
  .vpn-page {
    display: block !important;
  }
  .vpn-page > :deep(.g-alert) {
    padding: 6px 10px;
    font-size: 11px;
    line-height: 1.35;
    margin-bottom: 6px;
    break-inside: avoid;
    page-break-inside: avoid;
  }
  .vpn-print-header {
    display: block !important;
    border-bottom: 1px solid #cbd5e1;
    padding-bottom: 4px;
    margin-bottom: 6px;
  }
  .vpn-print-header h1 {
    margin: 0 0 2px 0;
    font-size: 15px;
  }
  .vpn-print-meta {
    display: flex;
    gap: 18px;
    font-size: 10.5px;
    color: #475d6e;
  }
}
</style>

<style>
@media print {
  /* 隱藏外框重複頁首，並改為 block 流避免 Chromium flex column 造成列印整塊跳頁 */
  .tabbed:has(.vpn-page) {
    display: block !important;
  }
  .tabbed:has(.vpn-page) > .g-page-header {
    display: none !important;
  }
}
</style>
