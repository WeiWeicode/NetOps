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
import { useRoute } from 'vue-router';
import { fmtNum, fmtTime } from '@/api/format';
import { can, describeError } from '@/api/gateway';
import {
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

type TabKind = 'events' | 'file-ops' | 'file-activities';
const tab = ref<TabKind>('events');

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
  from: typeof route.query.from === 'string' ? route.query.from : '',
  to: typeof route.query.to === 'string' ? route.query.to : '',
  host: typeof route.query.host === 'string' ? route.query.host : '',
  category: typeof route.query.category === 'string' ? route.query.category : '',
  action: typeof route.query.action === 'string' ? route.query.action : '',
  protocol: '',
  account: typeof route.query.account === 'string' ? route.query.account : '',
  ip: typeof route.query.ip === 'string' ? route.query.ip : '',
  share: typeof route.query.share === 'string' ? route.query.share : '',
  sensitive: '',
  ext: '',
  q: '',
  sort: 'count' as 'count' | 'uniqPaths' | 'extChanged',
});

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
      retentionDays.value = res.retentionDays;
      dataComplete.value = res.dataComplete;
      incompleteReasons.value = res.incompleteReasons ?? [];
      notes.value = res.notes ?? [];
    } else if (tab.value === 'file-ops') {
      const res = await nasApi.fileOps(q, ctl.signal);
      fileOpRows.value = res.items;
      total.value = res.total;
      retentionDays.value = res.retentionDays;
      dataComplete.value = res.dataComplete;
      incompleteReasons.value = res.incompleteReasons ?? [];
      notes.value = res.notes ?? [];
    } else {
      const res = await nasApi.fileActivities(q, ctl.signal);
      activityRows.value = res.items;
      total.value = res.total;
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
  page.value = 1;
  void load();
});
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

    <GCard padding="sm">
      <form class="nas-filters" @submit.prevent="search">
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
        <template #cell-target="{ row }"><span class="break-all">{{ row.target || '—' }}</span></template>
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
          <span>{{ row.share || '—' }}</span>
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
  align-items: center;
}
.nas-ul {
  margin: 4px 0 0;
  padding-left: 18px;
}
.break-all {
  word-break: break-all;
}
</style>
