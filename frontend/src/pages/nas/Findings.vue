<script setup lang="ts">
/**
 * NAS 偵測發現頁（NS-9；docs/NAS-SYSLOG-PLAN.md §6.1、GEMINI-PROMPT-NS9-ADDENDUM #1–#6）：
 *   - 僅 netops-admin 可進入（netops.nas-findings.read + netops.nas-log.read）
 *   - Addendum #1：規則目錄一律以 statusLabel 顯示，effectiveStatus 六種狀態（含 no-source 與 pending-sample 分開）皆有獨立樣式
 *   - Addendum #2：「資料不完整」一律以 dataComplete === false 判斷；dataComplete === true 時的提示以 info 樣式呈現
 *   - Addendum #3：stale: true 顯示「顯示的是 HH:mm 計算的結果」（取 generatedAt）
 *   - Addendum #4：findings/{key} 回 404 NETOPS_NAS_FINDING_NOT_FOUND 時，抽屜顯示「時間窗已變動，請重新整理清單」與重新整理按鈕
 *   - 整合 MarkDialog（開事件單 / 併入事件單，來源 nas）與 AiExplainPanel（kind: nas-finding）
 */
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { useRouter } from 'vue-router';
import { fmtNum, fmtTime } from '@/api/format';
import { ApiError, can, describeError } from '@/api/gateway';
import type { IncidentCategory, IncidentSeverity, MarkEvidenceDraft } from '@/api/incident';
import {
  formatNasFileSize,
  formatNasMovePath,
  formatStaleClock,
  NAS_CATEGORY_LABELS,
  NAS_RULE_STATUS_STYLE,
  NAS_SEVERITY_META,
  nasApi,
  splitNasNotices,
  type NasFindingDetailResponse,
  type NasFindingItem,
  type NasFindingsResponse,
  type NasRuleCatalogEntry,
} from '@/api/nas';
import { API, NETOPS, UI } from '@/api/perms';
import AiExplainPanel from '@/components/AiExplainPanel.vue';
import MarkDialog from '@/components/incident/MarkDialog.vue';
import type { Column } from '@/ui/components/GTable.vue';
import NasCorrelationBadges from './NasCorrelationBadges.vue';

const router = useRouter();

const hours = ref<string>('24');
const severityFilter = ref<string>('');
const categoryFilter = ref<string>('');
const includeInfo = ref(true);
const showCatalog = ref(true);

const loading = ref(false);
const error = ref('');
const data = ref<NasFindingsResponse | null>(null);

// 證據抽屜
const drawerOpen = ref(false);
const drawerLoading = ref(false);
const drawerError = ref('');
const drawerWindowChanged = ref(false);
const selectedFinding = ref<NasFindingItem | null>(null);
const detail = ref<NasFindingDetailResponse | null>(null);

// 事件單對話框
const markOpen = ref(false);
const markDraft = ref<MarkEvidenceDraft | null>(null);

// 單筆發現 AI 分析
const showAi = ref(false);

const canIncident = computed(() => can(UI.nasFindingsIncident) && can(API.incidentWrite));
const canAi = computed(() => can(UI.nasOverviewAi));
const canEventsPage = computed(() => can(NETOPS.nasEvents));

const hourOptions = [
  { value: '24', label: '最近 24 小時' },
  { value: '72', label: '最近 3 天' },
  { value: '168', label: '最近 7 天' },
];

const sevOptions = [
  { value: '', label: '全部嚴重度' },
  { value: 'critical', label: '嚴重 (critical)' },
  { value: 'high', label: '高 (high)' },
  { value: 'medium', label: '中 (medium)' },
  { value: 'low', label: '低 (low)' },
  { value: 'info', label: '資訊 (info)' },
];

const catOptions = [
  { value: '', label: '全部類別' },
  { value: 'auth', label: '驗證與連線' },
  { value: 'file', label: '檔案操作' },
  { value: 'config', label: '組態異動' },
  { value: 'backup', label: '備份與系統' },
];

const findingCols: Column[] = [
  { key: 'severity', label: '嚴重度', width: '85px' },
  { key: 'rule', label: '規則', width: '80px', mono: true },
  { key: 'title', label: '發現與摘要' },
  { key: 'subject', label: '主體', width: '160px', mono: true },
  { key: 'count', label: '次數 / 門檻', width: '110px', align: 'right', mono: true },
  { key: 'correlation', label: '關聯 / 狀態' },
  { key: 'lastAt', label: '最後時間', width: '160px', mono: true },
];

const catalogCols: Column[] = [
  { key: 'code', label: '代碼', width: '80px', mono: true },
  { key: 'category', label: '類別', width: '105px' },
  { key: 'title', label: '規則名稱', width: '210px' },
  { key: 'statusLabel', label: '目前狀態', width: '200px' },
  { key: 'currentThreshold', label: '門檻', width: '75px', align: 'right', mono: true },
  { key: 'note', label: '說明' },
];

const evCols: Column[] = [
  { key: 'time', label: '時間', width: '160px', mono: true },
  { key: 'action', label: '動作', width: '105px', mono: true },
  { key: 'account', label: '帳號', mono: true },
  { key: 'srcIp', label: '來源 IP', width: '120px', mono: true },
  { key: 'target', label: '對象' },
  { key: 'result', label: '結果', width: '80px' },
];

const foCols: Column[] = [
  { key: 'time', label: '時間', width: '160px', mono: true },
  { key: 'action', label: '動作', width: '85px', mono: true },
  { key: 'share', label: '共用資料夾', width: '110px' },
  { key: 'path', label: '路徑（Move / Rename：原 → 新）' },
  { key: 'fileSizeBytes', label: '大小', width: '85px', align: 'right', mono: true },
];

const listNotices = computed(() => {
  if (!data.value) return { incomplete: false, warnings: [] as string[], hints: [] as string[] };
  return splitNasNotices(data.value);
});

const detailNotices = computed(() => {
  if (!detail.value) return { incomplete: false, warnings: [] as string[], hints: [] as string[] };
  return splitNasNotices(detail.value);
});

const aiFindingInput = computed(() => {
  if (!selectedFinding.value) return null;
  return {
    kind: 'nas-finding' as const,
    params: {
      key: selectedFinding.value.key,
      hours: Number(hours.value) || 24,
    },
  };
});

let ctl: AbortController | null = null;
let detCtl: AbortController | null = null;

async function load() {
  ctl?.abort();
  ctl = new AbortController();
  loading.value = true;
  error.value = '';
  try {
    data.value = await nasApi.findings(
      {
        hours: Number(hours.value) || 24,
        severity: severityFilter.value || undefined,
        category: categoryFilter.value || undefined,
        includeInfo: includeInfo.value,
      },
      ctl.signal,
    );
  } catch (e) {
    if ((e as Error)?.name === 'AbortError') return;
    error.value = describeError(e);
  } finally {
    loading.value = false;
  }
}

async function openFinding(item: NasFindingItem) {
  selectedFinding.value = item;
  detail.value = null;
  drawerError.value = '';
  drawerWindowChanged.value = false;
  showAi.value = false;
  drawerOpen.value = true;
  drawerLoading.value = true;
  detCtl?.abort();
  detCtl = new AbortController();
  try {
    detail.value = await nasApi.findingDetail(item.key, { hours: Number(hours.value) || 24 }, detCtl.signal);
  } catch (e) {
    if ((e as Error)?.name === 'AbortError') return;
    // Addendum #4: 404 NETOPS_NAS_FINDING_NOT_FOUND 明確引導重新整理清單
    if (e instanceof ApiError && (e.status === 404 || e.code === 'NETOPS_NAS_FINDING_NOT_FOUND')) {
      drawerWindowChanged.value = true;
      drawerError.value = '時間窗已變動，請重新整理清單';
    } else {
      drawerError.value = describeError(e);
    }
  } finally {
    drawerLoading.value = false;
  }
}

function refreshFromDrawer() {
  drawerOpen.value = false;
  void load();
}

function mapIncidentCategory(f: NasFindingItem): IncidentCategory {
  if (f.rule === 'NA-1' || f.rule === 'NA-2' || f.rule === 'NA-3') return 'bruteforce';
  if (f.rule === 'NA-5') return 'lockout';
  if (f.category === 'config') return 'privilege';
  if (f.category === 'file') return 'threat';
  return 'other';
}

function mapIncidentSeverity(sev: NasFindingItem['severity']): IncidentSeverity {
  return sev === 'info' ? 'low' : sev;
}

function openMarkIncident(f: NasFindingItem) {
  markDraft.value = {
    source: 'nas',
    kind: 'finding',
    summary: `[${f.rule}] ${f.summary}`,
    data: {
      rule: f.rule,
      ruleId: f.ruleId,
      title: f.title,
      severity: f.severity,
      host: f.host,
      account: f.account,
      srcIp: f.srcIp,
      share: f.share,
      count: f.count,
      threshold: f.threshold,
      firstAt: f.firstAt,
      lastAt: f.lastAt,
      evidenceSummary: f.evidenceSummary,
    },
    eventFrom: f.firstAt,
    eventTo: f.lastAt,
    link: `/nas/findings`,
    defaultTitle: `[NAS ${f.rule}] ${f.title}（${f.subject}）`,
    defaultSeverity: mapIncidentSeverity(f.severity),
    defaultCategory: mapIncidentCategory(f),
    lookupKey: f.account ? { type: 'account', value: f.account } : f.srcIp ? { type: 'ip', value: f.srcIp } : null,
  };
  markOpen.value = true;
}

function jumpEvents(f: NasFindingItem) {
  drawerOpen.value = false;
  void router.push({
    path: '/nas/events',
    query: {
      from: f.firstAt,
      to: f.lastAt,
      account: f.account || undefined,
      ip: f.srcIp || undefined,
    },
  });
}

function ruleStyleOf(r: NasRuleCatalogEntry) {
  return NAS_RULE_STATUS_STYLE[r.effectiveStatus] ?? NAS_RULE_STATUS_STYLE.disabled;
}

watch([hours, severityFilter, categoryFilter, includeInfo], () => void load());
onMounted(() => void load());
onBeforeUnmount(() => {
  ctl?.abort();
  detCtl?.abort();
});
</script>

<template>
  <div class="nas-page">
    <div class="nas-toolbar">
      <GSegmented v-model="hours" :options="hourOptions" size="sm" />
      <GSelect v-model="severityFilter" :options="sevOptions" aria-label="嚴重度" />
      <GSelect v-model="categoryFilter" :options="catOptions" aria-label="類別" />
      <GCheckbox v-model="includeInfo" label="顯示資訊層級 (info)" />
      <div class="spacer" />
      <GButton size="sm" variant="ghost" icon="refresh" :loading="loading" @click="load">重新整理</GButton>
    </div>

    <GAlert v-if="error" tone="danger">{{ error }}</GAlert>

    <!-- Addendum #3: stale: true 顯示「顯示的是 HH:mm 計算的結果」 -->
    <GAlert v-if="data?.stale" tone="warning" title="規則計算逾時（快取回退）">
      顯示的是 {{ formatStaleClock(data.generatedAt) }} 計算的結果，資料可能非最新。
    </GAlert>

    <!-- Addendum #2: 僅 dataComplete === false 顯示資料不完整警示 -->
    <GAlert v-if="listNotices.incomplete" tone="warning" title="資料不完整">
      <ul class="nas-ul">
        <li v-for="w in listNotices.warnings" :key="w">{{ w }}</li>
      </ul>
    </GAlert>

    <!-- Addendum #2: dataComplete === true 時的說明顯示為 info 提示 -->
    <GAlert v-for="h in listNotices.hints" :key="h" tone="info">{{ h }}</GAlert>

    <!-- 發現清單 -->
    <GCard
      title="安全偵測發現"
      icon="shield-alert"
      :subtitle="data ? `共 ${fmtNum(data.summary.total)} 筆（嚴重 ${data.summary.bySeverity.critical} / 高 ${data.summary.bySeverity.high} / 中 ${data.summary.bySeverity.medium}）` : ''"
    >
      <GTable
        :columns="findingCols"
        :rows="data?.items ?? []"
        row-key="key"
        :loading="loading"
        :page-size="25"
        clickable
        empty-title="此期間無偵測發現"
        empty-description="請同時確認下方 30 條規則狀態（未設定清單、不收集或待樣本規則不會產生發現）"
        @row-click="openFinding"
      >
        <template #cell-severity="{ row }">
          <GBadge :tone="NAS_SEVERITY_META[row.severity as keyof typeof NAS_SEVERITY_META]?.tone ?? 'neutral'">
            {{ NAS_SEVERITY_META[row.severity as keyof typeof NAS_SEVERITY_META]?.label ?? row.severity }}
          </GBadge>
        </template>
        <template #cell-title="{ row }">
          <div class="find-title">{{ row.title }}</div>
          <div class="xs muted">{{ row.summary }}</div>
        </template>
        <template #cell-subject="{ row }"><span class="mono break-all">{{ row.subject }}</span></template>
        <template #cell-count="{ row }">
          <span>{{ fmtNum(row.count) }}{{ row.threshold !== null ? ` / ≥${fmtNum(row.threshold)}` : '' }}</span>
        </template>
        <template #cell-correlation="{ row }">
          <div class="find-meta">
            <NasCorrelationBadges v-if="row.correlation" :correlation="row.correlation" compact />
            <GBadge v-if="row.dataComplete === false" tone="warning" icon="alert">資料不完整</GBadge>
            <GBadge v-else-if="splitNasNotices(row).hints.length > 0" tone="info" icon="info">
              {{ splitNasNotices(row).hints[0] }}
            </GBadge>
          </div>
        </template>
        <template #cell-lastAt="{ row }"><span class="mono">{{ fmtTime(row.lastAt) }}</span></template>
      </GTable>
    </GCard>

    <!-- 30 條規則狀態目錄（Addendum #1：一律用 statusLabel，6 種 effectiveStatus 各自有樣式） -->
    <GCard title="30 條偵測規則狀態目錄" icon="list" subtitle="狀態文字直接對齊後端規則目錄；不收集（NQ26）、待樣本、停用與未設定皆獨立標示">
      <template #actions>
        <GButton size="sm" variant="ghost" @click="showCatalog = !showCatalog">
          {{ showCatalog ? '收合目錄' : '展開目錄' }}
        </GButton>
      </template>
      <GTable
        v-if="showCatalog"
        :columns="catalogCols"
        :rows="data?.rules ?? []"
        row-key="code"
        :loading="loading"
        :page-size="0"
        dense
      >
        <template #cell-category="{ row }">{{ NAS_CATEGORY_LABELS[row.category as keyof typeof NAS_CATEGORY_LABELS] ?? row.category }}</template>
        <template #cell-statusLabel="{ row }">
          <GBadge
            :tone="ruleStyleOf(row).tone"
            :variant="ruleStyleOf(row).variant"
            :icon="ruleStyleOf(row).icon"
            :data-effective-status="row.effectiveStatus"
          >
            {{ row.statusLabel }}
          </GBadge>
        </template>
        <template #cell-currentThreshold="{ row }">{{ row.currentThreshold ?? '—' }}</template>
        <template #cell-note="{ row }">
          <div class="xs muted">
            <div v-if="row.missingSampleNote">{{ row.missingSampleNote }}</div>
            <div v-if="row.whenConfiguredNote">{{ row.whenConfiguredNote }}</div>
            <span v-if="!row.missingSampleNote && !row.whenConfiguredNote">—</span>
          </div>
        </template>
      </GTable>
    </GCard>

    <!-- 證據抽屜 -->
    <GModal
      v-model:open="drawerOpen"
      :title="selectedFinding ? `[${selectedFinding.rule}] ${selectedFinding.title}` : '發現證據'"
      :subtitle="selectedFinding ? `${selectedFinding.subject} · ${fmtTime(selectedFinding.firstAt)} ～ ${fmtTime(selectedFinding.lastAt)}` : ''"
      icon="shield-alert"
      width="900px"
    >
      <GAlert v-if="drawerWindowChanged" tone="warning" title="時間窗已變動">
        時間窗已變動，請重新整理清單。
        <GButton size="sm" variant="primary" icon="refresh" @click="refreshFromDrawer">重新整理清單</GButton>
      </GAlert>
      <GAlert v-else-if="drawerError" tone="danger">{{ drawerError }}</GAlert>

      <template v-if="selectedFinding && !drawerWindowChanged">
        <div class="drawer-block">
          <div class="drawer-summary">{{ selectedFinding.summary }}</div>
          <NasCorrelationBadges :correlation="detail?.finding.correlation ?? selectedFinding.correlation" />

          <GAlert v-if="detailNotices.incomplete" tone="warning" title="資料不完整">
            <ul class="nas-ul">
              <li v-for="w in detailNotices.warnings" :key="w">{{ w }}</li>
            </ul>
          </GAlert>
          <GAlert v-for="h in detailNotices.hints" :key="h" tone="info">{{ h }}</GAlert>
        </div>

        <div class="drawer-actions">
          <GButton v-if="canIncident" size="sm" variant="primary" icon="ticket" @click="openMarkIncident(detail?.finding ?? selectedFinding)">
            開事件單 / 併入事件單
          </GButton>
          <GButton v-if="canAi" size="sm" variant="secondary" icon="sparkles" @click="showAi = !showAi">
            {{ showAi ? '隱藏 AI 分析' : 'AI 分析此發現' }}
          </GButton>
          <GButton v-if="canEventsPage" size="sm" variant="ghost" icon="search" @click="jumpEvents(selectedFinding)">
            前往事件查詢頁
          </GButton>
        </div>

        <AiExplainPanel
          v-if="showAi && canAi"
          :input="aiFindingInput"
          title="單筆發現 AI 分析"
          start-label="開始 AI 分析"
          hint="僅送出規則彙總、資料夾名稱、副檔名分布與關聯資訊至公司內部 AI，不送完整路徑與日誌原文"
          auto-start
        />

        <div v-if="detail?.evidence.events.length" class="drawer-block">
          <h4>相關事件（前 {{ detail.evidence.events.length }} 筆）</h4>
          <GTable :columns="evCols" :rows="detail.evidence.events" row-key="seqId" :page-size="0" dense>
            <template #cell-time="{ row }"><span class="mono">{{ fmtTime(row.time) }}</span></template>
          </GTable>
        </div>

        <div v-if="detail?.evidence.fileOps.length" class="drawer-block">
          <h4>相關檔案操作（前 {{ detail.evidence.fileOps.length }} 筆）</h4>
          <GTable :columns="foCols" :rows="detail.evidence.fileOps" row-key="seqId" :page-size="0" dense>
            <template #cell-time="{ row }"><span class="mono">{{ fmtTime(row.time) }}</span></template>
            <template #cell-path="{ row }"><span class="mono break-all">{{ formatNasMovePath(row.path, row.pathTo) }}</span></template>
            <template #cell-fileSizeBytes="{ row }">{{ formatNasFileSize(row.fileSizeBytes) }}</template>
          </GTable>
        </div>

        <div v-if="drawerLoading" class="muted small">載入證據中…</div>
      </template>

      <template #footer>
        <GButton variant="ghost" size="sm" @click="drawerOpen = false">關閉</GButton>
      </template>
    </GModal>

    <MarkDialog v-model:open="markOpen" :draft="markDraft" />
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
.nas-ul {
  margin: 4px 0 0;
  padding-left: 18px;
}
.find-title {
  font-weight: 600;
}
.find-meta {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
}
.drawer-block {
  display: flex;
  flex-direction: column;
  gap: 8px;
  margin-bottom: 14px;
}
.drawer-block h4 {
  margin: 0;
  font-size: var(--fs-sm);
}
.drawer-summary {
  font-size: var(--fs-sm);
  font-weight: 500;
}
.drawer-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  margin-bottom: 14px;
}
.break-all {
  word-break: break-all;
}
</style>
