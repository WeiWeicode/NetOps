<script setup lang="ts">
/**
 * NAS 總覽頁（NS-9；docs/NAS-SYSLOG-PLAN.md §6.1、NQ8、NQ26、GEMINI-PROMPT-NS9-ADDENDUM）：
 *   - 權限：netops.nas-overview.read（viewer 可看；全頁不含帳號、IP、路徑與 Redis 鍵）
 *   - 依 NQ26：KPI 與趨勢圖不放 write / read，僅呈現登入失敗、自動封鎖、管理員登入、組態異動、備份異常、檔案刪除、改名 / 搬移、檔案異動總計
 *   - 接收狀態：NB-7 靜默警示、ingest 落後或遺漏區間、dataComplete === false 時明確標示「資料不完整」
 *   - AI 按鈕：僅具備 netops.nas-overview.ai 顯示；依 NS-10 預定 API（kind: nas-insight）呼叫，後端未提供時顯示「AI 功能尚未提供」
 */
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { useRouter } from 'vue-router';
import { fmtNum, fmtTime } from '@/api/format';
import { can, describeError } from '@/api/gateway';
import {
  NAS_CATEGORY_LABELS,
  NAS_SEVERITY_META,
  nasApi,
  splitNasNotices,
  sumNasGlobalLogDropped,
  type NasOverviewResponse,
  type NasStatusResponse,
} from '@/api/nas';
import { NETOPS, UI } from '@/api/perms';
import AiExplainPanel from '@/components/AiExplainPanel.vue';
import GEChart from '@/ui/charts/GEChart.vue';
import type { Column } from '@/ui/components/GTable.vue';

const router = useRouter();

const hours = ref<string>('24');
const hourOptions = [
  { value: '24', label: '最近 24 小時' },
  { value: '72', label: '最近 3 天' },
  { value: '168', label: '最近 7 天' },
];

const loading = ref(false);
const error = ref('');
const statusData = ref<NasStatusResponse | null>(null);
const overviewData = ref<NasOverviewResponse | null>(null);
const aiOpen = ref(false);

let ctl: AbortController | null = null;

const canAi = computed(() => can(UI.nasOverviewAi));
const canFindings = computed(() => can(NETOPS.nasFindings));

const aiInput = computed(() => ({
  kind: 'nas-insight' as const,
  params: { hours: Number(hours.value) || 24 },
}));

const overviewNotices = computed(() => {
  if (!overviewData.value) return { incomplete: false, warnings: [] as string[], hints: [] as string[] };
  return splitNasNotices(overviewData.value);
});

const hostDroppedTotal = computed(() =>
  (statusData.value?.hosts ?? []).reduce((s, h) => s + (h.dropped || 0), 0),
);
const hostRateLimitedTotal = computed(() =>
  (statusData.value?.hosts ?? []).reduce((s, h) => s + (h.rateLimited || 0), 0),
);
const hasHostDropWarning = computed(() => hostDroppedTotal.value > 0 || hostRateLimitedTotal.value > 0);
const globalLogDroppedTotal = computed(() => sumNasGlobalLogDropped(statusData.value?.globalDropped));
const tlsErrorTotal = computed(() => statusData.value?.globalDropped.tlsError ?? 0);

const statusWarnings = computed(() => {
  const out: string[] = [];
  const st = statusData.value;
  if (!st) return out;
  if (!st.redisAvailable) out.push(st.notice || 'Redis 無法讀取即時接收狀態');
  if (st.hosts.some((h) => h.silentAlert)) out.push('偵測到 NAS 主機 Syslog 靜默逾時（NB-7），請確認網路與 Log Center 設定');
  if (hasHostDropWarning.value) {
    out.push(
      `偵測到 NAS 主機層級日誌丟棄：累計主機丟棄 ${fmtNum(hostDroppedTotal.value)} 筆（限速丟棄 ${fmtNum(hostRateLimitedTotal.value)} 筆），此期間統計與發現門檻可能偏低`,
    );
  }
  if (st.ingest.lagAlert) out.push('netops-ingest 寫入落後超過告警門檻，近期資料可能尚未完整入庫');
  if (st.ingest.state === 'gap' || st.ingest.recentGaps.length > 0) {
    out.push(`偵測到 ${st.ingest.recentGaps.length || 1} 筆 Syslog 遺漏區間，資料可能不完整`);
  }
  return out;
});

const isDataIncomplete = computed(() => overviewNotices.value.incomplete || statusWarnings.value.length > 0);

const kpiCards = computed(() => {
  const k = overviewData.value?.kpi;
  if (!k) return [];
  // 依 NQ26：不放 fileWrite / fileRead（DSM SMB 只收 Move / Delete / Rename）
  return [
    { key: 'failLogins', label: '登入失敗', value: k.failLogins, tone: k.failLogins > 0 ? 'warning' : 'primary', icon: 'shield-alert' },
    { key: 'autoblocks', label: '自動封鎖', value: k.autoblocks, tone: k.autoblocks > 0 ? 'danger' : 'primary', icon: 'lock' },
    { key: 'adminLogins', label: '管理員登入', value: k.adminLogins, tone: 'info', icon: 'user-check' },
    { key: 'configChanges', label: '組態異動', value: k.configChanges, tone: k.configChanges > 0 ? 'warning' : 'primary', icon: 'settings' },
    { key: 'backupIssues', label: '備份 / 系統異常', value: k.backupIssues, tone: k.backupIssues > 0 ? 'danger' : 'primary', icon: 'database' },
    { key: 'fileTotal', label: '檔案異動總計', value: k.fileTotal, tone: 'primary', icon: 'folder', hint: 'Delete / Rename / Move / Create' },
    { key: 'fileDelete', label: '檔案刪除', value: k.fileDelete, tone: k.fileDelete > 0 ? 'warning' : 'primary', icon: 'trash' },
    { key: 'fileRename', label: '改名 / 搬移', value: k.fileRename, tone: 'info', icon: 'edit' },
    { key: 'fileCreate', label: '檔案建立', value: k.fileCreate ?? 0, tone: 'info', icon: 'file' },
  ];
});

const trendOption = computed(() => {
  const pts = overviewData.value?.trend ?? [];
  const xs = pts.map((p) => p.t.slice(5, 16).replace('T', ' '));
  return {
    tooltip: { trigger: 'axis' },
    legend: { bottom: 0 },
    grid: { left: 48, right: 20, top: 20, bottom: 42 },
    xAxis: { type: 'category', data: xs },
    yAxis: { type: 'value', minInterval: 1 },
    series: [
      { name: '登入失敗', type: 'line', smooth: false, data: pts.map((p) => p.failLogins) },
      { name: '組態異動', type: 'line', smooth: false, data: pts.map((p) => p.configChanges) },
      { name: '檔案刪除', type: 'bar', stack: 'file', data: pts.map((p) => p.fileDelete) },
      { name: '改名 / 搬移', type: 'bar', stack: 'file', data: pts.map((p) => p.fileRename) },
      { name: '檔案建立', type: 'bar', stack: 'file', data: pts.map((p) => p.fileCreate ?? 0) },
    ],
  };
});

const hostColumns: Column[] = [
  { key: 'host', label: 'NAS 主機', mono: true },
  { key: 'lastReceivedAt', label: '最後收到時間', mono: true },
  { key: 'silentMinutes', label: '靜默狀態' },
  { key: 'backpressure', label: '背壓狀態' },
  { key: 'receivedEvents', label: '驗證 / 系統', align: 'right', mono: true },
  { key: 'receivedFiles', label: '檔案操作', align: 'right', mono: true },
  { key: 'dropped', label: '丟棄 / 截斷', align: 'right', mono: true },
];

const findingColumns: Column[] = [
  { key: 'severity', label: '嚴重度', width: '90px' },
  { key: 'rule', label: '規則', width: '90px', mono: true },
  { key: 'category', label: '類別', width: '110px' },
  { key: 'title', label: '說明' },
  { key: 'count', label: '次數', width: '90px', align: 'right', mono: true },
  { key: 'lastAt', label: '最後時間', width: '170px', mono: true },
];

const unsetLists = computed(() => {
  const map = overviewData.value?.listStatus;
  if (!map) return [];
  return Object.values(map).filter((x) => !x.configured);
});

async function load() {
  ctl?.abort();
  ctl = new AbortController();
  loading.value = true;
  error.value = '';
  try {
    const [st, ov] = await Promise.all([
      nasApi.status(ctl.signal),
      nasApi.overview(Number(hours.value) || 24, ctl.signal),
    ]);
    statusData.value = st;
    overviewData.value = ov;
  } catch (e) {
    if ((e as Error)?.name === 'AbortError') return;
    error.value = describeError(e);
  } finally {
    loading.value = false;
  }
}

watch(hours, () => void load());
onMounted(() => void load());
onBeforeUnmount(() => ctl?.abort());
</script>

<template>
  <div class="nas-page">
    <div class="nas-toolbar">
      <GSegmented v-model="hours" :options="hourOptions" size="sm" />
      <div class="spacer" />
      <GButton v-if="canAi" size="sm" variant="primary" icon="sparkles" @click="aiOpen = true">AI 摘要</GButton>
      <GButton size="sm" variant="ghost" icon="refresh" :loading="loading" @click="load">重新整理</GButton>
    </div>

    <GAlert v-if="error" tone="danger">{{ error }}</GAlert>

    <GAlert v-if="isDataIncomplete" tone="warning" title="資料不完整">
      <ul class="nas-ul">
        <li v-for="w in [...statusWarnings, ...overviewNotices.warnings]" :key="w">{{ w }}</li>
      </ul>
    </GAlert>

    <GAlert v-for="h in overviewNotices.hints" :key="h" tone="info">{{ h }}</GAlert>

    <GAlert v-if="statusData?.maintenance.active" tone="info">
      目前處於維護時段（截止 {{ fmtTime(statusData.maintenance.until) }}），NB-7 靜默告警已暫停。
    </GAlert>

    <!-- KPI 卡片（NQ26：不含 write / read） -->
    <section v-if="kpiCards.length" class="nas-kpi-grid" aria-label="NAS 關鍵指標">
      <GStatCard
        v-for="c in kpiCards"
        :key="c.key"
        :label="c.label"
        :value="c.value"
        :tone="c.tone"
        :icon="c.icon"
        :hint="c.hint"
      />
    </section>

    <!-- 接收與寫入狀態 -->
    <GCard title="Syslog 接收與寫入狀態" icon="server" :tone="statusWarnings.length ? 'warning' : 'primary'">
      <template #actions>
        <GBadge v-if="statusData" :tone="statusData.ingest.state === 'ok' && !statusData.ingest.lagAlert ? 'success' : 'warning'">
          ingest：{{ statusData.ingest.state }}
        </GBadge>
        <GBadge v-if="statusData" :tone="hasHostDropWarning ? 'warning' : 'success'">
          主機丟棄：{{ fmtNum(hostDroppedTotal) }}
        </GBadge>
        <GBadge v-if="statusData" :tone="globalLogDroppedTotal > 0 ? 'warning' : 'neutral'">
          全域丟棄：{{ fmtNum(globalLogDroppedTotal) }}
        </GBadge>
        <GBadge v-if="statusData && tlsErrorTotal > 0" tone="info">
          連線錯誤（TLS）：{{ fmtNum(tlsErrorTotal) }}
        </GBadge>
      </template>

      <GTable
        :columns="hostColumns"
        :rows="statusData?.hosts ?? []"
        row-key="host"
        :loading="loading"
        :page-size="0"
        empty-title="尚無 NAS 主機接收紀錄"
      >
        <template #cell-lastReceivedAt="{ row }">
          <span class="mono">{{ fmtTime(row.lastReceivedAt) }}</span>
        </template>
        <template #cell-silentMinutes="{ row }">
          <GBadge v-if="row.silentAlert" tone="danger" icon="alert">靜默 {{ row.silentMinutes }} 分（NB-7）</GBadge>
          <GBadge v-else-if="row.silentMinutes !== null" tone="success">正常（{{ row.silentMinutes }} 分前）</GBadge>
          <span v-else class="muted">—</span>
        </template>
        <template #cell-backpressure="{ row }">
          <GBadge v-if="row.paused" tone="warning">暫停中（累計 {{ row.pausedSeconds ?? 0 }} 秒）</GBadge>
          <span v-else-if="(row.pausedSeconds ?? 0) > 0" class="xs muted">累計 {{ row.pausedSeconds }} 秒</span>
          <span v-else class="muted">正常</span>
        </template>
        <template #cell-receivedEvents="{ row }">{{ fmtNum(row.receivedEvents) }}</template>
        <template #cell-receivedFiles="{ row }">{{ fmtNum(row.receivedFiles) }}</template>
        <template #cell-dropped="{ row }">
          <GBadge v-if="row.dropped > 0" tone="warning">{{ fmtNum(row.dropped) }} / {{ fmtNum(row.truncated) }}</GBadge>
          <span v-else>{{ fmtNum(row.dropped) }} / {{ fmtNum(row.truncated) }}</span>
        </template>
      </GTable>

      <div v-if="statusData" class="nas-meta-row xs muted">
        <span>事件保留 {{ overviewData?.coverage.eventsRetentionDays ?? '—' }} 天</span>
        <span>檔案明細保留 {{ overviewData?.coverage.fileOpsRetentionDays ?? '—' }} 天</span>
        <span>events 待寫入 {{ fmtNum(statusData.ingest.streams.events.pending) }}</span>
        <span>files 待寫入 {{ fmtNum(statusData.ingest.streams.files.pending) }}</span>
        <span v-if="unsetLists.length">尚未設定清單：{{ unsetLists.length }} 項</span>
      </div>
    </GCard>

    <!-- 趨勢圖（ECharts） -->
    <GCard title="事件與檔案操作趨勢" icon="activity" subtitle="顯示登入失敗、組態異動、檔案刪除、改名 / 搬移與檔案建立（不含未收集之讀取與寫入）">
      <GEChart
        v-if="overviewData?.trend.length"
        chart="nas-overview-trend"
        :option="trendOption"
        height="280px"
        ariaLabel="群暉 NAS 事件與檔案操作趨勢圖"
      />
      <GEmpty v-else title="尚無趨勢資料" description="此查詢期間尚未累積每小時彙總資料" />
    </GCard>

    <!-- 最新發現 Top 10（嚴格不含帳號 / IP / 路徑，viewer 可看） -->
    <GCard title="最新偵測發現 Top 10" icon="shield-alert" subtitle="僅顯示規則與嚴重度計數，明細與帳號限網管於分析儀表板檢視">
      <template #actions>
        <GButton v-if="canFindings" size="sm" variant="ghost" icon="arrow-right" @click="router.push('/nas/findings')">
          前往分析儀表板
        </GButton>
      </template>
      <GTable
        :columns="findingColumns"
        :rows="overviewData?.topFindings ?? []"
        row-key="rule"
        :loading="loading"
        :page-size="0"
        empty-title="此期間無偵測發現"
      >
        <template #cell-severity="{ row }">
          <GBadge :tone="NAS_SEVERITY_META[row.severity as keyof typeof NAS_SEVERITY_META]?.tone ?? 'neutral'">
            {{ NAS_SEVERITY_META[row.severity as keyof typeof NAS_SEVERITY_META]?.label ?? row.severity }}
          </GBadge>
        </template>
        <template #cell-category="{ row }">{{ NAS_CATEGORY_LABELS[row.category as keyof typeof NAS_CATEGORY_LABELS] ?? row.category }}</template>
        <template #cell-count="{ row }">{{ fmtNum(row.count) }}</template>
        <template #cell-lastAt="{ row }"><span class="mono">{{ fmtTime(row.lastAt) }}</span></template>
      </GTable>
    </GCard>

    <!-- AI 總覽摘要對話框 -->
    <GModal v-model:open="aiOpen" title="NAS 總覽 AI 摘要" icon="sparkles" width="760px">
      <AiExplainPanel
        v-if="aiOpen"
        :input="aiInput"
        title="NAS 總覽 AI 摘要"
        start-label="開始 AI 摘要"
        hint="僅將彙總計數、資料夾名稱、副檔名分布與規則結果送往公司內部 AI，絕不送出檔案路徑、檔名與日誌原文"
        frame="plain"
        auto-start
      />
    </GModal>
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
.nas-kpi-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(175px, 1fr));
  gap: 12px;
}
.nas-ul {
  margin: 4px 0 0;
  padding-left: 18px;
}
.nas-meta-row {
  display: flex;
  flex-wrap: wrap;
  gap: 8px 16px;
  margin-top: 10px;
}
</style>
