<script setup lang="ts">
/**
 * NAS 事件查詢頁（NS-9；docs/NAS-SYSLOG-PLAN.md §6.1、§7.4、GEMINI-PROMPT-NS9-ADDENDUM）：
 *   - 僅 netops-admin 可進入（netops.nas-events.read + netops.nas-log.read）
 *   - 支援三種資料集切換：驗證/系統事件（events）、檔案操作明細（file-ops）、5 分鐘彙總排行（file-activities）
 *   - 檔名、路徑、帳號與關聯結果一律純文字顯示（不用 v-html）
 *   - 檔案大小負數顯示「未知」（Addendum #5）；Move / Rename 顯示「原路徑 → 新路徑」（Addendum #6）
 *   - 匯出 CSV 走 NS-8 同步 200 / 202 背景工作模式（D6），支援取消背景工作
 */
import { computed, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { fmtNum, fmtTime } from '@/api/format';
import { can, describeError } from '@/api/gateway';
import {
  escapeBidiChars,
  formatNasFileSize,
  formatNasMovePath,
  nasApi,
  splitNasNotices,
  type NasEventItem,
  type NasExportJobView,
  type NasFileActivityItem,
  type NasFileOpItem,
} from '@/api/nas';
import { UI } from '@/api/perms';
import { toast } from '@/ui';
import type { Column } from '@/ui/components/GTable.vue';
import NasCorrelationBadges from './NasCorrelationBadges.vue';

const route = useRoute();
const router = useRouter();

type TabKind = 'events' | 'file-ops' | 'file-activities';
const VALID_TABS: readonly TabKind[] = ['events', 'file-ops', 'file-activities'];

function readQueryStr(v: unknown): string {
  return typeof v === 'string' ? v : '';
}

function isoToDatetimeLocal(iso: string): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function datetimeLocalToIso(local: string): string {
  if (!local) return '';
  const d = new Date(local);
  return Number.isNaN(d.getTime()) ? '' : d.toISOString();
}

function initialTabFromQuery(q: Record<string, unknown>): TabKind {
  const t = readQueryStr(q.tab);
  return (VALID_TABS as readonly string[]).includes(t) ? (t as TabKind) : 'events';
}

const tab = ref<TabKind>(initialTabFromQuery(route.query as Record<string, unknown>));

const tabOptions = [
  { value: 'events', label: '驗證 / 系統事件' },
  { value: 'file-ops', label: '檔案操作明細' },
  { value: 'file-activities', label: '5 分鐘彙總排行' },
];

const categoryOptions = [
  { value: '', label: '全部分類' },
  { value: 'auth', label: '驗證 (auth)' },
  { value: 'config', label: '組態 (config)' },
  { value: 'backup', label: '備份 (backup)' },
  { value: 'system', label: '系統 (system)' },
  { value: 'other', label: '其他 (other)' },
];

const fileActionOptions = [
  { value: '', label: '全部動作' },
  { value: 'delete', label: '刪除 (delete)' },
  { value: 'rename', label: '改名 (rename)' },
  { value: 'move', label: '搬移 (move)' },
  { value: 'other', label: '其他 (other)' },
];

const sensitiveOptions = [
  { value: '', label: '全部資料夾' },
  { value: '1', label: '僅敏感資料夾' },
  { value: '0', label: '非敏感資料夾' },
];

const sortOptions = [
  { value: 'count', label: '依操作次數' },
  { value: 'uniqPaths', label: '依不同檔案數' },
  { value: 'extChanged', label: '依改副檔名次數' },
];

const filters = reactive({
  from: readQueryStr(route.query.from),
  to: readQueryStr(route.query.to),
  host: readQueryStr(route.query.host),
  category: readQueryStr(route.query.category),
  action: readQueryStr(route.query.action),
  protocol: readQueryStr(route.query.protocol),
  account: readQueryStr(route.query.account),
  ip: readQueryStr(route.query.ip),
  share: readQueryStr(route.query.share),
  sensitive: readQueryStr(route.query.sensitive),
  ext: readQueryStr(route.query.ext),
  q: readQueryStr(route.query.q),
  sort: 'count' as 'count' | 'uniqPaths' | 'extChanged',
});

// 供 datetime-local 輸入框雙向顯示，同時保留 URL 下鑽帶入之精確秒數
const fromInput = ref(isoToDatetimeLocal(filters.from));
const toInput = ref(isoToDatetimeLocal(filters.to));
const actualFrom = ref('');
const actualTo = ref('');

function onFromInputChange(v: string) {
  fromInput.value = v;
  filters.from = datetimeLocalToIso(v);
}

function onToInputChange(v: string) {
  toInput.value = v;
  filters.to = datetimeLocalToIso(v);
}

const hasActiveRange = computed(() => Boolean(filters.from.trim() || filters.to.trim()));

const activeRangeText = computed(() => {
  if (hasActiveRange.value) {
    const f = filters.from.trim() ? fmtTime(filters.from.trim()) : '（未限起時）';
    const t = filters.to.trim() ? fmtTime(filters.to.trim()) : '（現在）';
    return `${f} ～ ${t}`;
  }
  if (actualFrom.value && actualTo.value) {
    return `${fmtTime(actualFrom.value)} ～ ${fmtTime(actualTo.value)}（預設區間）`;
  }
  return '預設最近 24 小時（未指定起訖時間）';
});

let syncingQuery = false;

function syncFromRouteQuery(q: Record<string, unknown>) {
  syncingQuery = true;
  try {
    const nextTab = initialTabFromQuery(q);
    tab.value = nextTab;
    filters.from = readQueryStr(q.from);
    filters.to = readQueryStr(q.to);
    filters.host = readQueryStr(q.host);
    filters.category = readQueryStr(q.category);
    filters.action = readQueryStr(q.action);
    filters.protocol = readQueryStr(q.protocol);
    filters.account = readQueryStr(q.account);
    filters.ip = readQueryStr(q.ip);
    filters.share = readQueryStr(q.share);
    filters.sensitive = readQueryStr(q.sensitive);
    filters.ext = readQueryStr(q.ext);
    filters.q = readQueryStr(q.q);
    fromInput.value = isoToDatetimeLocal(filters.from);
    toInput.value = isoToDatetimeLocal(filters.to);
    page.value = 1;
  } finally {
    syncingQuery = false;
  }
}

function clearRange() {
  filters.from = '';
  filters.to = '';
  fromInput.value = '';
  toInput.value = '';
  page.value = 1;
  if (route.query.from || route.query.to) {
    const nextQuery = { ...(route.query as Record<string, string>) };
    delete nextQuery.from;
    delete nextQuery.to;
    void router.replace?.({ query: nextQuery });
  }
  void load();
}

function clearAllFilters() {
  filters.from = '';
  filters.to = '';
  filters.host = '';
  filters.category = '';
  filters.action = '';
  filters.protocol = '';
  filters.account = '';
  filters.ip = '';
  filters.share = '';
  filters.sensitive = '';
  filters.ext = '';
  filters.q = '';
  fromInput.value = '';
  toInput.value = '';
  page.value = 1;
  if (Object.keys(route.query).length > 0) {
    void router.replace?.({ query: {} });
  }
  void load();
}

const page = ref(1);
const pageSize = 50;
const total = ref(0);
const retentionDays = ref<number | null>(null);
const loading = ref(false);
const error = ref('');
const dataComplete = ref(true);
const incompleteReasons = ref<string[]>([]);
const notes = ref<string[]>([]);

const eventRows = ref<NasEventItem[]>([]);
const fileOpRows = ref<NasFileOpItem[]>([]);
const activityRows = ref<NasFileActivityItem[]>([]);

const canExport = computed(() => can(UI.nasEventsExport) && (tab.value === 'events' || tab.value === 'file-ops'));
const exporting = ref(false);
const activeExportJob = ref<NasExportJobView | null>(null);
let exportPollTimer: ReturnType<typeof setTimeout> | undefined;
let ctl: AbortController | null = null;

const notices = computed(() => splitNasNotices({ dataComplete: dataComplete.value, incompleteReasons: incompleteReasons.value, notes: notes.value }));

const eventCols: Column[] = [
  { key: 'time', label: '時間', width: '165px', mono: true },
  { key: 'host', label: '主機', width: '120px', mono: true },
  { key: 'category', label: '分類', width: '90px' },
  { key: 'action', label: '動作', width: '115px', mono: true },
  { key: 'protocol', label: '協定', width: '80px', mono: true },
  { key: 'account', label: '帳號', mono: true },
  { key: 'srcIp', label: '來源 IP', width: '125px', mono: true },
  { key: 'target', label: '對象' },
  { key: 'correlation', label: '關聯' },
];

const fileOpCols: Column[] = [
  { key: 'time', label: '時間', width: '165px', mono: true },
  { key: 'host', label: '主機', width: '110px', mono: true },
  { key: 'action', label: '動作', width: '90px', mono: true },
  { key: 'account', label: '帳號', mono: true },
  { key: 'srcIp', label: '來源 IP', width: '120px', mono: true },
  { key: 'share', label: '共用資料夾', width: '120px' },
  { key: 'path', label: '路徑（Move / Rename：原 → 新）' },
  { key: 'fileSizeBytes', label: '大小', width: '90px', align: 'right', mono: true },
  { key: 'correlation', label: '關聯' },
];

const activityCols: Column[] = [
  { key: 'host', label: '主機', width: '120px', mono: true },
  { key: 'account', label: '帳號', mono: true },
  { key: 'srcIp', label: '來源 IP', width: '125px', mono: true },
  { key: 'share', label: '共用資料夾', width: '130px' },
  { key: 'action', label: '動作', width: '90px', mono: true },
  { key: 'opCount', label: '次數', width: '85px', align: 'right', mono: true },
  { key: 'uniqPaths', label: '不同檔案', width: '90px', align: 'right', mono: true },
  { key: 'extChanged', label: '改副檔名', width: '90px', align: 'right', mono: true },
  { key: 'topExtTo', label: '新副檔名' },
  { key: 'correlation', label: '關聯' },
];

function buildQuery() {
  const base: Record<string, string | number | undefined> = {
    from: filters.from.trim() || undefined,
    to: filters.to.trim() || undefined,
    host: filters.host.trim() || undefined,
    action: filters.action.trim() || undefined,
    account: filters.account.trim() || undefined,
    ip: filters.ip.trim() || undefined,
    page: page.value,
    pageSize,
  };
  if (tab.value === 'events') {
    return {
      ...base,
      category: filters.category || undefined,
      protocol: filters.protocol.trim() || undefined,
      q: filters.q.trim() || undefined,
    };
  }
  if (tab.value === 'file-ops') {
    return {
      ...base,
      share: filters.share.trim() || undefined,
      sensitive: filters.sensitive === '0' || filters.sensitive === '1' ? Number(filters.sensitive) : undefined,
      ext: filters.ext.trim() || undefined,
      q: filters.q.trim() || undefined,
    };
  }
  return {
    ...base,
    share: filters.share.trim() || undefined,
    sort: filters.sort,
  };
}

async function load() {
  ctl?.abort();
  ctl = new AbortController();
  loading.value = true;
  error.value = '';
  try {
    const q = buildQuery();
    if (tab.value === 'events') {
      const res = await nasApi.events(q, ctl.signal);
      eventRows.value = res.items;
      total.value = res.total;
      actualFrom.value = res.from;
      actualTo.value = res.to;
      retentionDays.value = res.retentionDays;
      dataComplete.value = res.dataComplete;
      incompleteReasons.value = res.incompleteReasons ?? [];
      notes.value = res.notes ?? [];
    } else if (tab.value === 'file-ops') {
      const res = await nasApi.fileOps(q, ctl.signal);
      fileOpRows.value = res.items;
      total.value = res.total;
      actualFrom.value = res.from;
      actualTo.value = res.to;
      retentionDays.value = res.retentionDays;
      dataComplete.value = res.dataComplete;
      incompleteReasons.value = res.incompleteReasons ?? [];
      notes.value = res.notes ?? [];
    } else {
      const res = await nasApi.fileActivities(q, ctl.signal);
      activityRows.value = res.items;
      total.value = res.total;
      actualFrom.value = res.from;
      actualTo.value = res.to;
      retentionDays.value = null;
      dataComplete.value = res.dataComplete;
      incompleteReasons.value = res.incompleteReasons ?? [];
      notes.value = res.notes ?? [];
    }
  } catch (e) {
    if ((e as Error)?.name === 'AbortError') return;
    error.value = describeError(e);
  } finally {
    loading.value = false;
  }
}

function search() {
  page.value = 1;
  void load();
}

async function pollExport(id: string, fallbackName: string) {
  try {
    const job = await nasApi.exportJob(id);
    activeExportJob.value = job;
    if (job.status === 'done') {
      await nasApi.downloadExportJob(id, job.result?.filename || fallbackName);
      toast.success(`已下載匯出檔（${fmtNum(job.result?.rowCount ?? 0)} 筆）`);
      activeExportJob.value = null;
      exporting.value = false;
      return;
    }
    if (job.status === 'failed' || job.status === 'cancelled') {
      error.value = job.error?.message || '匯出工作失敗或已取消';
      activeExportJob.value = null;
      exporting.value = false;
      return;
    }
    exportPollTimer = setTimeout(() => void pollExport(id, fallbackName), 1000);
  } catch (e) {
    error.value = describeError(e);
    activeExportJob.value = null;
    exporting.value = false;
  }
}

async function doExport() {
  if (!canExport.value || exporting.value) return;
  const dataset = tab.value === 'file-ops' ? 'file-ops' : 'events';
  const fallback = `nas-${dataset}.csv`;
  const q = { ...buildQuery(), dataset, page: undefined, pageSize: undefined };
  exporting.value = true;
  error.value = '';
  try {
    const res = await nasApi.exportStart(q, fallback);
    if (res.kind === 'downloaded') {
      toast.success(`已下載 ${res.filename}`);
      exporting.value = false;
    } else {
      activeExportJob.value = res.job;
      exportPollTimer = setTimeout(() => void pollExport(res.job.id, fallback), 1000);
    }
  } catch (e) {
    error.value = describeError(e);
    exporting.value = false;
  }
}

async function cancelExport() {
  const id = activeExportJob.value?.id;
  clearTimeout(exportPollTimer);
  activeExportJob.value = null;
  exporting.value = false;
  if (id) {
    try {
      await nasApi.cancelExportJob(id);
    } catch {
      // 取消冪等，忽略網路錯誤
    }
  }
}

watch(tab, () => {
  if (syncingQuery) return;
  page.value = 1;
  void load();
});
watch(
  () => route.query,
  (q) => {
    syncFromRouteQuery((q ?? {}) as Record<string, unknown>);
    void load();
  },
);
watch(page, () => void load());
onMounted(() => void load());
onBeforeUnmount(() => {
  ctl?.abort();
  clearTimeout(exportPollTimer);
});
</script>

<template>
  <div class="nas-page">
    <div class="nas-toolbar">
      <GSegmented v-model="tab" :options="tabOptions" size="sm" />
      <div class="spacer" />
      <GButton v-if="canExport" size="sm" variant="secondary" icon="download" :loading="exporting" @click="doExport">
        匯出 CSV
      </GButton>
      <GButton size="sm" variant="ghost" icon="refresh" :loading="loading" @click="load">重新整理</GButton>
    </div>

    <GAlert v-if="activeExportJob" tone="info">
      背景匯出工作進行中（狀態：{{ activeExportJob.status }}）…
      <GButton size="sm" variant="ghost" @click="cancelExport">取消匯出</GButton>
    </GAlert>

    <!-- 目前時間區間隨時可見，可一鍵清除 -->
    <div class="nas-active-range xs muted" data-testid="nas-events-active-range">
      <span>目前區間：</span>
      <span class="mono">{{ activeRangeText }}</span>
      <GButton v-if="hasActiveRange" size="sm" variant="ghost" @click="clearRange">清除區間</GButton>
      <GButton size="sm" variant="ghost" @click="clearAllFilters">清除全部篩選</GButton>
    </div>

    <GCard padding="sm">
      <form class="nas-filters" @submit.prevent="search">
        <label class="range-field">
          <span class="xs muted">起時</span>
          <input
            :value="fromInput"
            type="datetime-local"
            class="range-input"
            aria-label="起時"
            @input="onFromInputChange(($event.target as HTMLInputElement).value)"
          />
        </label>
        <label class="range-field">
          <span class="xs muted">迄時</span>
          <input
            :value="toInput"
            type="datetime-local"
            class="range-input"
            aria-label="迄時"
            @input="onToInputChange(($event.target as HTMLInputElement).value)"
          />
        </label>
        <GInput v-model="filters.account" placeholder="帳號" aria-label="帳號" />
        <GInput v-model="filters.ip" placeholder="來源 IP" aria-label="來源 IP" />
        <GSelect v-if="tab === 'events'" v-model="filters.category" :options="categoryOptions" aria-label="分類" />
        <GSelect v-if="tab !== 'events'" v-model="filters.action" :options="fileActionOptions" aria-label="動作" />
        <GInput v-if="tab !== 'events'" v-model="filters.share" placeholder="共用資料夾" aria-label="共用資料夾" />
        <GSelect v-if="tab === 'file-ops'" v-model="filters.sensitive" :options="sensitiveOptions" aria-label="敏感資料夾" />
        <GInput v-if="tab === 'file-ops'" v-model="filters.ext" placeholder="副檔名" aria-label="副檔名" />
        <GSelect v-if="tab === 'file-activities'" v-model="filters.sort" :options="sortOptions" aria-label="排序" />
        <GInput v-if="tab !== 'file-activities'" v-model="filters.q" placeholder="關鍵字" aria-label="關鍵字" />
        <GButton type="submit" size="sm" variant="primary" icon="search">查詢</GButton>
      </form>
    </GCard>

    <GAlert v-if="error" tone="danger">{{ error }}</GAlert>

    <GAlert v-if="notices.incomplete" tone="warning" title="資料不完整">
      <ul class="nas-ul">
        <li v-for="w in notices.warnings" :key="w">{{ w }}</li>
      </ul>
    </GAlert>
    <GAlert v-for="h in notices.hints" :key="h" tone="info">{{ h }}</GAlert>

    <GCard
      :title="tab === 'events' ? '驗證 / 系統事件明細' : tab === 'file-ops' ? '檔案操作明細' : '5 分鐘檔案彙總排行'"
      :subtitle="`共 ${fmtNum(total)} 筆${retentionDays ? ` · 明細保留 ${retentionDays} 天` : ''}`"
    >
      <GTable
        v-if="tab === 'events'"
        v-model:page="page"
        :columns="eventCols"
        :rows="eventRows"
        row-key="seqId"
        :loading="loading"
        :total="total"
        :page-size="pageSize"
        empty-title="查無符合條件的 NAS 事件"
      >
        <template #cell-time="{ row }"><span class="mono">{{ fmtTime(row.time) }}</span></template>
        <template #cell-account="{ row }">
          <span class="mono">{{ row.account || '—' }}</span>
        </template>
        <template #cell-target="{ row }"><span class="break-all">{{ escapeBidiChars(row.target) || '—' }}</span></template>
        <template #cell-correlation="{ row }">
          <NasCorrelationBadges v-if="row.correlation" :correlation="row.correlation" compact />
          <span v-else />
        </template>
      </GTable>

      <GTable
        v-else-if="tab === 'file-ops'"
        v-model:page="page"
        :columns="fileOpCols"
        :rows="fileOpRows"
        row-key="seqId"
        :loading="loading"
        :total="total"
        :page-size="pageSize"
        empty-title="查無符合條件的檔案操作紀錄"
      >
        <template #cell-time="{ row }"><span class="mono">{{ fmtTime(row.time) }}</span></template>
        <template #cell-account="{ row }"><span class="mono">{{ row.account || '—' }}</span></template>
        <template #cell-share="{ row }">
          <span>{{ escapeBidiChars(row.share) || '—' }}</span>
          <GBadge v-if="row.sensitive" tone="danger">敏感</GBadge>
        </template>
        <template #cell-path="{ row }">
          <span class="mono break-all">{{ formatNasMovePath(row.path, row.pathTo) }}</span>
        </template>
        <template #cell-fileSizeBytes="{ row }">{{ formatNasFileSize(row.fileSizeBytes) }}</template>
        <template #cell-correlation="{ row }">
          <NasCorrelationBadges v-if="row.correlation" :correlation="row.correlation" compact />
          <span v-else />
        </template>
      </GTable>

      <GTable
        v-else
        v-model:page="page"
        :columns="activityCols"
        :rows="activityRows"
        row-key="account"
        :loading="loading"
        :total="total"
        :page-size="pageSize"
        empty-title="查無檔案彙總資料"
      >
        <template #cell-opCount="{ row }">{{ fmtNum(row.opCount) }}</template>
        <template #cell-uniqPaths="{ row }">{{ fmtNum(row.uniqPaths) }}</template>
        <template #cell-extChanged="{ row }">{{ fmtNum(row.extChanged) }}</template>
        <template #cell-topExtTo="{ row }">
          <span v-if="row.topExtTo?.length" class="mono">{{ row.topExtTo.join(', ') }}</span>
          <span v-else class="muted">—</span>
        </template>
        <template #cell-correlation="{ row }">
          <NasCorrelationBadges v-if="row.correlation" :correlation="row.correlation" compact />
          <span v-else />
        </template>
      </GTable>
    </GCard>
  </div>
</template>

<style scoped>
.nas-page {
  display: flex;
  flex-direction: column;
  gap: 16px;
}
.nas-toolbar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 10px;
}
.spacer {
  flex: 1;
}
.nas-filters {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(150px, 1fr));
  gap: 8px;
  align-items: end;
}
.nas-active-range {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}
.range-field {
  display: flex;
  flex-direction: column;
  gap: 3px;
}
.range-input {
  padding: 6px 8px;
  border-radius: var(--radius-sm);
  border: 1px solid var(--line-strong);
  background: var(--glass-soft);
  color: var(--text);
  font: inherit;
  font-size: var(--fs-sm);
}
.nas-ul {
  margin: 4px 0 0;
  padding-left: 18px;
}
.break-all {
  word-break: break-all;
}
</style>
