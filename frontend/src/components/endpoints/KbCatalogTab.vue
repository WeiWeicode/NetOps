<script setup lang="ts">
/**
 * SmartIT 端點資訊 › Windows 更新合規 › KB 目錄分頁(KB-1c;docs/WINUPDATE-KB-PLAN.md §6.1、§6.2、§11 Q9):
 *   - 2026-12-11 需求方決定:資料來源為 SmartIT(唯讀)+ MSRC + Release Health,不含任何 WSUS 指標卡與欄位
 *   - 畫面明確註明「依 SmartIT 安裝紀錄推算」與「核准 / 暫緩 / 撤回目前只記錄，派送功能上線後才會作用」
 *   - Windows 7 電腦列在「停止支援」區(Q9)
 */
import { computed, onMounted, ref, watch } from 'vue';
import { describeError } from '@/api/gateway';
import { fmtTime, safeMsUrl } from '@/api/endpoints';
import {
  KB_CATEGORY_LABEL,
  KB_RECORD_ONLY_NOTICE,
  KB_SEVERITY_META,
  KB_SOURCE_LABEL,
  KB_STATUS_META,
  type KbCatalogQuery,
  type KbCategory,
  type KbCompanyStatus,
  type KbSeverity,
  type KbSource,
  type UpdateKbStatusPayload,
} from '@/api/kbCatalog';
import KbDetailDrawer from '@/components/endpoints/KbDetailDrawer.vue';
import { useKbCatalog } from '@/composables/useKbCatalog';

const props = defineProps<{
  initialKb?: string;
}>();

const kb = useKbCatalog();
const activeKpi = ref('all');
const showWin7List = ref(false);

interface KpiDef {
  key: string;
  label: string;
  value: number | string;
  hint: string;
  tone: string;
  icon: string;
  filter: Partial<KbCatalogQuery> | null;
}

const kpis = computed<KpiDef[]>(() => {
  const s = kb.summary.value;
  const v = (n: number | undefined) => (s ? (n ?? 0) : '—');
  return [
    { key: 'all', label: 'KB 總數', value: v(s?.totalKbs), hint: 'MSRC（當月與前 3 個月）+ SmartIT 出現過的 KB', tone: 'primary', icon: 'layers', filter: {} },
    { key: 'newThisMonth', label: '本月新發布', value: v(s?.newThisMonth), hint: '本月微軟發布的更新', tone: 'info', icon: 'sparkles', filter: { sort: 'publishedAt' } },
    { key: 'observing', label: '觀察中', value: v(s?.observing), hint: '新 LCU 自動進觀察中（Q11）', tone: 'info', icon: 'eye', filter: { status: 'observing' } },
    { key: 'approved', label: '核准（僅記錄）', value: v(s?.approved), hint: KB_RECORD_ONLY_NOTICE, tone: 'success', icon: 'check-circle', filter: { status: 'approved' } },
    { key: 'paused', label: '暫緩（僅記錄）', value: v(s?.paused), hint: KB_RECORD_ONLY_NOTICE, tone: 'warning', icon: 'clock', filter: { status: 'paused' } },
    { key: 'knownIssues', label: '有微軟已知問題', value: v(s?.withKnownIssues), hint: '命中 Windows Release Health 已知問題', tone: 'danger', icon: 'alert', filter: { hasKnownIssue: 'yes' } },
    { key: 'win7', label: '停止支援（Win7）', value: v(s?.win7UnsupportedCount), hint: 'Windows 7 已停止支援，列於下方汰換區（Q9）', tone: 'neutral', icon: 'monitor', filter: null },
  ];
});

function pickKpi(k: KpiDef) {
  if (k.key === 'win7') {
    showWin7List.value = true;
    return;
  }
  activeKpi.value = k.key;
  if (k.filter) kb.quickFilter(k.filter);
}

const statusOptions = [
  { value: '', label: '全部公司狀態' },
  ...(Object.keys(KB_STATUS_META) as KbCompanyStatus[]).map((k) => ({ value: k, label: KB_STATUS_META[k].label })),
];
const categoryOptions = [
  { value: '', label: '全部分類' },
  ...(Object.keys(KB_CATEGORY_LABEL) as KbCategory[]).map((k) => ({ value: k, label: KB_CATEGORY_LABEL[k] })),
];
const severityOptions = [
  { value: '', label: '全部嚴重度' },
  ...(Object.keys(KB_SEVERITY_META) as KbSeverity[]).map((k) => ({ value: k, label: KB_SEVERITY_META[k].label })),
];
const knownIssueOptions = [
  { value: '', label: '全部已知問題' },
  { value: 'yes', label: '有微軟已知問題' },
  { value: 'no', label: '無已知問題' },
];
const sourceOptions = [
  { value: '', label: '全部來源' },
  ...(Object.keys(KB_SOURCE_LABEL) as KbSource[]).map((k) => ({ value: k, label: KB_SOURCE_LABEL[k] })),
];
const sortOptions = [
  { value: 'publishedAt', label: '依發布日（新到舊）' },
  { value: 'severity', label: '依嚴重度（高到低）' },
  { value: 'needed', label: '依推算需要台數（多到少）' },
  { value: 'installed', label: '依已裝台數（多到少）' },
  { value: 'kb', label: '依 KB 編號' },
];

const msrcAlertTitle = computed(() => {
  const m = kb.sources.value?.msrc;
  if (!m) return 'MSRC 資料更新失敗';
  // S1(MR !319 審查):以 lastError 開頭區分部分失敗與全部失敗,避免全部失敗時誤用舊快取的 releasesOk 顯示「部分失敗」
  if (m.lastError?.startsWith('部分')) {
    return '部分 MSRC 月份資料抓取失敗';
  }
  return m.fetchedAt ? 'MSRC 資料更新失敗，沿用上一次資料' : 'MSRC 資料更新失敗，目前沒有資料';
});

function onSaveStatus(kbCode: string, body: UpdateKbStatusPayload) {
  void kb.saveStatus(kbCode, body);
}

onMounted(() => {
  void kb.loadList();
  if (props.initialKb && /^KB\d{6,8}$/i.test(props.initialKb.trim())) {
    void kb.openDetail(props.initialKb.trim().toUpperCase());
  }
});

watch(
  () => props.initialKb,
  (val) => {
    if (val && /^KB\d{6,8}$/i.test(val.trim())) {
      void kb.openDetail(val.trim().toUpperCase());
    }
  },
);
</script>

<template>
  <div class="kb-tab stack">
    <div class="toolbar">
      <span class="faint xs">
        MSRC 資料日期：{{ fmtTime(kb.sources.value?.msrc.fetchedAt) }}
        <template v-if="kb.sources.value?.smartit.generatedAt">
          · SmartIT 讀取：{{ fmtTime(kb.sources.value.smartit.generatedAt) }}
        </template>
      </span>
      <span class="actions">
        <GButton
          v-if="kb.canMark.value"
          size="sm"
          variant="secondary"
          icon="refresh"
          :loading="kb.refreshing.value"
          :disabled="kb.refreshing.value || kb.cooldownRemaining.value > 0"
          @click="kb.refreshCatalog()"
        >
          {{ kb.cooldownRemaining.value > 0 ? `更新 MSRC 目錄（${kb.cooldownRemaining.value}s）` : '更新 MSRC 目錄' }}
        </GButton>
        <GButton size="sm" variant="secondary" icon="download" @click="kb.exportCsv()">匯出 CSV</GButton>
      </span>
    </div>

    <GAlert v-if="kb.error.value" tone="danger">{{ describeError(kb.error.value) }}</GAlert>

    <GAlert v-if="kb.sources.value?.msrc.lastError" tone="warning" :title="msrcAlertTitle">
      {{ kb.sources.value.msrc.lastError }}
      <template v-if="kb.sources.value.msrc.fetchedAt">
        （資料日期：{{ fmtTime(kb.sources.value.msrc.fetchedAt) }}）
      </template>
    </GAlert>

    <GAlert v-if="kb.sources.value && !kb.sources.value.smartit.available" tone="warning">
      {{ kb.sources.value.smartit.notice ?? 'SmartIT 無法連線，暫時無法推算安裝分布' }}
    </GAlert>

    <div class="kpis">
      <button
        v-for="k in kpis"
        :key="k.key"
        type="button"
        class="kpi"
        :class="{ active: activeKpi === k.key }"
        :title="k.hint"
        @click="pickKpi(k)"
      >
        <GStatCard :label="k.label" :value="k.value" :tone="k.tone" :icon="k.icon" :hint="k.hint" />
      </button>
    </div>

    <GAlert tone="info" icon="info">
      安裝分布與「推算需要未裝」<b>依 SmartIT 安裝紀錄推算</b>（「推算需要未裝」僅針對 MSRC 標示適用產品 / OS 版本計算，已安裝取代版不重複計入）。
      公司狀態中的「核准 / 暫緩 / 撤回」<b>{{ KB_RECORD_ONLY_NOTICE }}</b>。
    </GAlert>

    <!-- 篩選列 -->
    <GCard padding="sm">
      <div class="filters">
        <GSelect v-model="kb.filters.status" :options="statusOptions" @update:model-value="kb.applyFilter()" />
        <GSelect v-model="kb.filters.category" :options="categoryOptions" @update:model-value="kb.applyFilter()" />
        <GSelect v-model="kb.filters.severity" :options="severityOptions" @update:model-value="kb.applyFilter()" />
        <GSelect v-model="kb.filters.hasKnownIssue" :options="knownIssueOptions" @update:model-value="kb.applyFilter()" />
        <GSelect v-model="kb.filters.source" :options="sourceOptions" @update:model-value="kb.applyFilter()" />
        <GSelect v-model="kb.filters.sort" :options="sortOptions" @update:model-value="kb.applyFilter()" />
        <GInput
          v-model="kb.filters.q"
          icon="search"
          placeholder="KB 編號 / 標題 / CVE / 產品"
          clearable
          @keyup.enter="kb.applyFilter()"
        />
        <GButton size="sm" variant="primary" @click="kb.applyFilter()">查詢</GButton>
        <GButton size="sm" variant="ghost" @click="(activeKpi = 'all'), kb.resetFilter()">重設</GButton>
      </div>
    </GCard>

    <!-- KB 目錄表格 -->
    <GCard padding="none">
      <div class="tw">
        <table class="tbl">
          <thead>
            <tr>
              <th>KB</th>
              <th>標題</th>
              <th>分類</th>
              <th>發布日</th>
              <th>CVE / 嚴重度</th>
              <th class="r">已裝 / 推算需要</th>
              <th>已知問題</th>
              <th>公司狀態</th>
              <th />
            </tr>
          </thead>
          <tbody>
            <tr v-for="item in kb.items.value" :key="item.kb" class="click" @click="kb.openDetail(item.kb)">
              <td class="nowrap">
                <div class="mono name">{{ item.kb }}</div>
                <div class="faint xs">{{ KB_SOURCE_LABEL[item.source] }}</div>
              </td>
              <td>
                <div class="kb-title">{{ item.title }}</div>
                <div class="xs meta-sub">
                  <GBadge v-if="item.isLcu" tone="info">LCU</GBadge>
                  <GBadge v-if="item.category === 'hotpatch'" tone="neutral">Hotpatch</GBadge>
                  <span v-if="item.supersededBy.length" class="faint">
                    已被 <span class="mono">{{ item.supersededBy.join('、') }}</span> 取代
                  </span>
                  <a
                    v-if="safeMsUrl(item.infoUrl)"
                    :href="safeMsUrl(item.infoUrl)!"
                    target="_blank"
                    rel="noopener noreferrer"
                    class="ms-link"
                    @click.stop
                  >
                    微軟說明 ↗
                  </a>
                </div>
              </td>
              <td class="nowrap xs">{{ KB_CATEGORY_LABEL[item.category] }}</td>
              <td class="nowrap mono xs">{{ item.publishedAt ?? '—' }}</td>
              <td class="nowrap">
                <template v-if="item.cveCount > 0">
                  <GBadge v-if="item.maxSeverity" :tone="KB_SEVERITY_META[item.maxSeverity].tone">
                    {{ KB_SEVERITY_META[item.maxSeverity].label }}
                  </GBadge>
                  <span class="xs faint ml">{{ item.cveCount }} CVE</span>
                </template>
                <span v-else class="faint xs">—</span>
              </td>
              <td class="r nowrap" @click.stop>
                <button
                  type="button"
                  class="num-link"
                  title="檢視已安裝此 KB 的電腦（依 SmartIT 推算）"
                  @click="kb.openDetail(item.kb, { state: 'installed' })"
                >
                  {{ item.installedCount }}
                </button>
                <span class="faint"> / </span>
                <button
                  v-if="item.neededCount !== null"
                  type="button"
                  class="num-link"
                  :class="{ warn: item.neededCount > 0 }"
                  title="檢視推算需要未裝的電腦（依 SmartIT 推算）"
                  @click="kb.openDetail(item.kb, { state: 'needed' })"
                >
                  {{ item.neededCount }}
                </button>
                <span
                  v-else
                  class="faint"
                  :title="
                    item.category === 'hotpatch'
                      ? 'Hotpatch 更新（公司未使用，不計入推算需要未裝）'
                      : '無 MSRC 適用產品資訊，無法推算需要未裝'
                  "
                >
                  —
                </span>
                <div v-if="item.failedCount > 0" class="xs danger">失敗 {{ item.failedCount }}</div>
              </td>
              <td class="nowrap">
                <GBadge v-if="item.knownIssueCount > 0" tone="danger">
                  {{ item.knownIssueCount }} 項
                </GBadge>
                <span v-else class="faint xs">—</span>
              </td>
              <td>
                <GBadge :tone="item.companyStatus.expired ? 'neutral' : KB_STATUS_META[item.companyStatus.status].tone">
                  {{ KB_STATUS_META[item.companyStatus.status].label }}{{ item.companyStatus.expired ? '（已過期）' : '' }}
                </GBadge>
                <div v-if="item.companyStatus.incidentId" class="xs" @click.stop>
                  <RouterLink
                    :to="{ path: '/ops/incidents', query: { id: item.companyStatus.incidentId } }"
                    class="ms-link mono"
                  >
                    {{ item.companyStatus.incidentId }}
                  </RouterLink>
                </div>
                <div v-if="item.companyStatus.reason" class="faint xs reason-ellipsis" :title="item.companyStatus.reason">
                  {{ item.companyStatus.reason }}
                </div>
              </td>
              <td class="nowrap" @click.stop>
                <GButton size="sm" variant="ghost" icon="eye" @click="kb.openDetail(item.kb)">
                  {{ kb.canMark.value ? '明細 / 標記' : '明細' }}
                </GButton>
              </td>
            </tr>
            <tr v-if="!kb.loading.value && !kb.items.value.length">
              <td colspan="9"><GEmpty compact title="沒有符合條件的 KB 項目" /></td>
            </tr>
            <tr v-if="kb.loading.value && !kb.items.value.length">
              <td colspan="9" class="faint">載入中…</td>
            </tr>
          </tbody>
        </table>
      </div>
      <div v-if="kb.total.value" class="pager">
        <span class="faint">共 {{ kb.total.value }} 筆 KB · 第 {{ kb.filters.page }} / {{ kb.totalPages.value }} 頁</span>
        <span>
          <GButton size="sm" variant="ghost" :disabled="(kb.filters.page ?? 1) <= 1" @click="kb.gotoPage((kb.filters.page ?? 1) - 1)">
            上一頁
          </GButton>
          <GButton
            size="sm"
            variant="ghost"
            :disabled="(kb.filters.page ?? 1) >= kb.totalPages.value"
            @click="kb.gotoPage((kb.filters.page ?? 1) + 1)"
          >
            下一頁
          </GButton>
        </span>
      </div>
    </GCard>

    <!-- Windows 7 停止支援區(Q9) -->
    <GCard
      title="停止支援（Windows 7）"
      :subtitle="`共 ${kb.legacyUnsupported.value.count} 台 · 不列入 KB 適用與派送範圍（Q9）`"
      icon="alert"
      padding="sm"
    >
      <template #actions>
        <GButton
          v-if="kb.legacyUnsupported.value.count > 0"
          size="sm"
          variant="ghost"
          @click="showWin7List = !showWin7List"
        >
          {{ showWin7List ? '收合清單' : '展開電腦清單' }}
        </GButton>
      </template>
      <div class="stack-sm">
        <div class="xs faint">{{ kb.legacyUnsupported.value.recommendation || 'Windows 7 已停止支援，建議優先汰換或升級。' }}</div>
        <div v-if="showWin7List && kb.legacyUnsupported.value.items.length" class="tw">
          <table class="tbl">
            <thead>
              <tr>
                <th>電腦名稱</th>
                <th>IP</th>
                <th>作業系統</th>
                <th>組建</th>
                <th>部門</th>
                <th>Agent 最後回報</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="pc in kb.legacyUnsupported.value.items" :key="pc.id">
                <td>
                  <RouterLink :to="{ path: '/smartit/endpoints', query: { q: pc.computerName } }" class="ms-link">
                    {{ pc.computerName }}
                  </RouterLink>
                </td>
                <td class="mono xs">{{ pc.ip ?? '—' }}</td>
                <td class="xs">{{ pc.osProduct }}</td>
                <td class="mono xs">{{ pc.osBuild ?? '—' }}</td>
                <td class="xs">{{ pc.department ?? '—' }}</td>
                <td class="nowrap xs">{{ fmtTime(pc.agentLastCheckAt) }}</td>
              </tr>
            </tbody>
          </table>
        </div>
        <div v-else-if="kb.legacyUnsupported.value.count === 0" class="faint xs">目前 SmartIT 無 Windows 7 在用電腦。</div>
      </div>
    </GCard>

    <KbDetailDrawer
      v-model="kb.detailOpen.value"
      :detail="kb.detail.value"
      :loading="kb.detailLoading.value"
      :error="kb.detailError.value"
      :saving="kb.saving.value"
      :conflict-notice="kb.conflictNotice.value"
      :can-mark="kb.canMark.value"
      :can-create-incident="kb.canCreateIncident.value"
      :ep-filters="kb.epFilters"
      :ep-items="kb.epItems.value"
      :ep-total="kb.epTotal.value"
      :ep-total-pages="kb.epTotalPages.value"
      :ep-loading="kb.epLoading.value"
      :ep-error="kb.epError.value"
      :ep-smartit-available="kb.epSmartitAvailable.value"
      :ep-smartit-notice="kb.epSmartitNotice.value"
      :history-items="kb.historyItems.value"
      @save-status="onSaveStatus"
      @filter-endpoints="(code, patch) => kb.filterEndpoints(code, patch)"
      @goto-ep-page="(code, p) => kb.gotoEpPage(code, p)"
    />
  </div>
</template>

<style scoped>
.stack {
  display: flex;
  flex-direction: column;
  gap: 14px;
}
.stack-sm {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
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
.kpis {
  display: grid;
  grid-template-columns: repeat(7, minmax(0, 1fr));
  grid-auto-rows: 1fr;
  align-items: stretch;
  gap: 10px;
}
@media (max-width: 1440px) {
  .kpis {
    grid-template-columns: repeat(4, minmax(0, 1fr));
  }
}
@media (max-width: 900px) {
  .kpis {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
}
.kpi {
  all: unset;
  box-sizing: border-box;
  display: flex;
  flex-direction: column;
  align-items: stretch;
  width: 100%;
  height: 100%;
  text-align: left;
  cursor: pointer;
  border-radius: 14px;
  outline: 2px solid transparent;
  transition: outline-color 0.15s;
}
.kpi :deep(.g-stat) {
  flex: 1;
  height: 100%;
  min-height: 136px;
  box-sizing: border-box;
}
.kpi.active,
.kpi:focus-visible {
  outline-color: var(--c-primary);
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
.r {
  text-align: right !important;
}
.nowrap {
  white-space: nowrap;
}
.name {
  font-weight: 600;
}
.kb-title {
  font-weight: 500;
  max-width: 380px;
}
.meta-sub {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
  margin-top: 2px;
}
.ms-link {
  color: var(--c-primary);
  font-weight: 600;
  text-decoration: none;
}
.ms-link:hover {
  text-decoration: underline;
}
.num-link {
  all: unset;
  cursor: pointer;
  color: var(--c-primary);
  font-weight: 600;
  padding: 1px 4px;
  border-radius: 4px;
}
.num-link:hover {
  text-decoration: underline;
  background: var(--bg-hover, rgba(128, 128, 128, 0.12));
}
.danger {
  color: var(--c-danger);
}
.warn {
  color: var(--c-warning);
}
.ml {
  margin-left: 6px;
}
.reason-ellipsis {
  max-width: 180px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.pager {
  display: flex;
  justify-content: space-between;
  align-items: center;
  padding: 10px 14px;
}
</style>
