<script setup lang="ts">
/**
 * SmartIT 端點資訊 › 端點電腦(SI-4 / P3–P6;docs/SMARTIT-PLAN.md §8、§9):
 *   SmartIT 在用電腦的基本資訊、網通 / IT 專區、防毒狀態、硬體與 SSD 健康、Agent 版本與政策、標記與事件單關聯。
 */
import { computed, onMounted, ref } from 'vue';
import { useRoute } from 'vue-router';
import { describeError } from '@/api/gateway';
import {
  AV_META,
  buildEndpointIncidentDraft,
  FAMILY_LABEL,
  fmtMb,
  fmtTime,
  MARK_META,
  paLast24hQuery,
  STATUS_META,
  type AntivirusStatus,
  type EndpointItem,
  type EndpointQuery,
  type MarkKind,
  type OsFamily,
} from '@/api/endpoints';
import { fmtBytes } from '@/api/endpointAudit';
import EndpointDetailDrawer from '@/components/endpoints/EndpointDetailDrawer.vue';
import EndpointMarkModal from '@/components/endpoints/EndpointMarkModal.vue';
import MarkButton from '@/components/incident/MarkButton.vue';
import { useEndpoints } from '@/composables/useEndpoints';

const route = useRoute();
const ep = useEndpoints({ withSummary: true, defaults: { sort: 'name' } });
const s = computed(() => ep.summary.value);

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

interface HealthKpi {
  key: string;
  label: string;
  value: number | string;
  hint: string;
  tone: string;
  icon: string;
  filter: EndpointQuery;
}
const healthKpis = computed<HealthKpi[]>(() => {
  const x = s.value;
  const v = (n: number | undefined) => (x ? (n ?? 0) : '—');
  const hr = x?.healthRules;
  const z = x?.zone;
  const av = x?.antivirus;
  const hw = x?.hardwareHealth;
  const lc = x?.lifecycle;
  const pa = x?.paTraffic;
  const ag = x?.agentHealth;
  return [
    {
      key: 'zone',
      label: '網通 / IT 專區',
      value: z ? (z.configured ? z.total : '未設定') : '—',
      hint: z?.configured ? `其中未更新 ${z.needsAttention} 台` : '尚未設定部門代碼',
      tone: z?.configured ? 'primary' : 'neutral',
      icon: 'gateway',
      filter: { zone: 'it' },
    },
    {
      key: 'av-none',
      label: '沒有防毒',
      value: v(av?.none),
      hint: 'software 無 is_antivirus=Y',
      tone: (av?.none ?? 0) > 0 ? 'danger' : 'success',
      icon: 'shield-alert',
      filter: { av: 'none' },
    },
    {
      key: 'av-nonstd',
      label: '非標準防毒',
      value: v(av?.nonstandard),
      hint: av?.defender ? `含 Windows Defender ${av.defender} 台` : '非公司標準防毒',
      tone: (av?.nonstandard ?? 0) > 0 ? 'warning' : 'success',
      icon: 'shield',
      filter: { av: 'nonstandard' },
    },
    {
      // 需求方 2026-12-08:新增「沒有趨勢科技」卡片(公司標準 = 趨勢科技;含沒裝防毒與 Windows Defender 等非標準)
      key: 'av-nostd',
      label: '沒有趨勢科技',
      value: v(av?.noStandard ?? (av ? av.none + av.nonstandard : undefined)),
      hint: '沒有公司標準防毒(含沒裝與非標準)',
      tone: (av?.noStandard ?? 0) > 0 ? 'warning' : 'success',
      icon: 'shield-alert',
      filter: { av: 'no-standard' },
    },
    {
      key: 'hw-disk',
      label: '硬碟快滿',
      value: v(hw?.diskLow),
      hint: `系統碟剩餘 < ${hr?.diskLowPct ?? 10}%`,
      tone: (hw?.diskLow ?? 0) > 0 ? 'danger' : 'success',
      icon: 'database',
      filter: { hw: 'disk-low' },
    },
    {
      key: 'hw-mem',
      label: '記憶體不足',
      value: v(hw?.memoryLow),
      hint: `實體記憶體 < ${((hr?.memoryLowMb ?? 4096) / 1024).toFixed(0)} GB`,
      tone: (hw?.memoryLow ?? 0) > 0 ? 'warning' : 'success',
      icon: 'cpu',
      filter: { hw: 'memory-low' },
    },
    {
      key: 'hw-ssd',
      label: 'SSD 健康度低',
      value: v(hw?.ssdLow),
      hint: `最低 ssdhealth < ${hr?.ssdLowHealth ?? 80}`,
      tone: (hw?.ssdLow ?? 0) > 0 ? 'warning' : 'success',
      icon: 'alert-triangle',
      filter: { hw: 'ssd-low' },
    },
    {
      key: 'ag-outdated',
      label: 'Agent 舊版',
      value: v(ag?.outdated),
      hint: ag?.latestVersion ? `最新 ${ag.latestVersion}` : '尚無版本基準',
      tone: (ag?.outdated ?? 0) > 0 ? 'warning' : 'success',
      icon: 'clock',
      filter: { agentHealth: 'outdated' },
    },
    {
      key: 'ag-nopolicy',
      label: '沒套政策',
      value: v(ag?.noPolicy),
      hint: '_policy_unassigned 或停用',
      tone: (ag?.noPolicy ?? 0) > 0 ? 'warning' : 'success',
      icon: 'settings',
      filter: { agentHealth: 'no-policy' },
    },
    {
      key: 'lc-reboot',
      label: '久未重開機',
      value: v(lc?.longUptime),
      hint: `距上次開機 ≥ ${hr?.rebootDays ?? 30} 天(Agent 逾時不算)`,
      tone: (lc?.longUptime ?? 0) > 0 ? 'warning' : 'success',
      icon: 'clock',
      filter: { lifecycle: 'long-uptime' },
    },
    {
      key: 'lc-age',
      label: '機齡汰換評估',
      value: v(lc?.replaceAge),
      hint: `≥ ${hr?.machineAgeYears ?? 5} 年(以 BIOS 日期推估)`,
      tone: (lc?.replaceAge ?? 0) > 0 ? 'warning' : 'success',
      icon: 'monitor',
      filter: { lifecycle: 'replace-age' },
    },
    {
      key: 'pa-offline',
      label: '離線但有流量',
      value: pa ? (pa.state === 'ready' ? pa.hitCount : '無法判斷') : '—',
      hint: pa?.state === 'ready' ? 'Agent 逾時但 PA 近 24h 有流量(需確認)' : (pa?.error ?? 'ClickHouse 未啟用'),
      tone: pa?.state === 'ready' && pa.hitCount > 0 ? 'danger' : 'neutral',
      icon: 'activity',
      filter: { flag: 'offline-with-traffic' },
    },
  ];
});
const activeKpi = ref('');
function pickKpi(k: HealthKpi) {
  if (activeKpi.value === k.key) {
    activeKpi.value = '';
    ep.resetFilter();
    return;
  }
  activeKpi.value = k.key;
  ep.quickFilter(k.filter);
}
function pickAgentVersion(ver: string) {
  activeKpi.value = '';
  ep.quickFilter({ agentVersion: ver === '(未知)' ? '__none__' : ver });
}

const zoneOptions = [
  { value: '', label: '全部專區' },
  { value: 'it', label: '網通 / IT 專區' },
];
const avOptions = [
  { value: '', label: '全部防毒' },
  ...(['none', 'nonstandard', 'ok'] as AntivirusStatus[]).map((k) => ({ value: k, label: AV_META[k].label })),
  { value: 'no-standard', label: '沒有趨勢科技' },
];
const hwOptions = [
  { value: '', label: '全部硬體健康' },
  { value: 'disk-low', label: '硬碟快滿' },
  { value: 'memory-low', label: '記憶體不足' },
  { value: 'ssd-low', label: 'SSD 健康度低' },
];
const lifecycleOptions = [
  { value: '', label: '全部重開機 / 機齡' },
  { value: 'long-uptime', label: '久未重開機' },
  { value: 'replace-age', label: '汰換評估(機齡)' },
];
const agentHealthOptions = [
  { value: '', label: '全部 Agent / 政策' },
  { value: 'outdated', label: 'Agent 舊版' },
  { value: 'no-policy', label: '沒套政策' },
];
const familyOptions = [{ value: '', label: '全部 OS' }, ...(Object.keys(FAMILY_LABEL) as OsFamily[]).map((k) => ({ value: k, label: FAMILY_LABEL[k] }))];
const flagOptions = [
  { value: '', label: '全部電腦' },
  { value: 'agent-stale', label: 'Agent 逾期未回報' },
  { value: 'offline-with-traffic', label: '離線但有流量(需確認)' },
  { value: 'inventory-stale', label: '盤點逾期' },
];
const markOptions = [{ value: '', label: '全部標記' }, { value: 'unmarked', label: '未標記' }, { value: 'marked', label: '已標記' }, ...(Object.keys(MARK_META) as MarkKind[]).map((k) => ({ value: k, label: MARK_META[k].label }))];
const sortOptions = [
  { value: 'name', label: '依電腦名稱' },
  { value: 'agent', label: '依 Agent 回報(舊到新)' },
  { value: 'status', label: '依更新狀態' },
];
const diskFreePct = (i: EndpointItem) =>
  i.health?.sysDiskFreePct !== undefined && i.health.sysDiskFreePct !== null
    ? Math.round(i.health.sysDiskFreePct)
    : i.hardware.diskMb && i.hardware.diskFreeMb !== null
      ? Math.round((i.hardware.diskFreeMb / i.hardware.diskMb) * 100)
      : null;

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
    <GAlert v-if="s?.paTraffic?.state === 'error'" tone="warning" title="PA 流量交叉檢查暫時無法判斷">
      {{ s.paTraffic.error ?? 'ClickHouse 查詢失敗，端點清單照常顯示。' }}
    </GAlert>

    <div class="kpis">
      <button v-for="k in healthKpis" :key="k.key" type="button" class="kpi" :class="{ active: activeKpi === k.key }" :title="k.hint" @click="pickKpi(k)">
        <GStatCard :label="k.label" :value="k.value" :tone="k.tone" :icon="k.icon" :hint="k.hint" />
      </button>
    </div>

    <GAlert v-if="s?.zone && !s.zone.configured" tone="info" icon="info">
      網通 / IT 專區尚未設定部門代碼(NETOPS_ENDPOINT_ZONE_DEPT_CODES)或電腦名稱規則(NETOPS_ENDPOINT_ZONE_NAME_PATTERNS)，設定後即可篩選專區電腦。
    </GAlert>

    <GCard v-if="s?.agentHealth?.versions.length" title="Agent 版本分布" :subtitle="s.agentHealth.latestVersion ? `公司內最新:${s.agentHealth.latestVersion}(點列套用篩選)` : '點列套用篩選'" icon="layers" padding="none">
      <div class="tw">
        <table class="tbl compact">
          <thead>
            <tr><th>Agent 版本</th><th class="r">台數</th><th>狀態</th></tr>
          </thead>
          <tbody>
            <tr v-for="v in s.agentHealth.versions" :key="v.version" class="click" @click="pickAgentVersion(v.version)">
              <td class="mono">{{ v.version }}</td>
              <td class="r">{{ v.count }}</td>
              <td>
                <GBadge v-if="v.outdated === true" tone="warning">舊版</GBadge>
                <GBadge v-else-if="v.outdated === false" tone="success">最新</GBadge>
                <GBadge v-else tone="neutral">無法判斷</GBadge>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
    </GCard>

    <GCard padding="sm">
      <div class="filters">
        <GSelect v-model="ep.filters.zone" :options="zoneOptions" @update:model-value="ep.applyFilter()" />
        <GSelect v-model="ep.filters.av" :options="avOptions" @update:model-value="ep.applyFilter()" />
        <GSelect v-model="ep.filters.hw" :options="hwOptions" @update:model-value="ep.applyFilter()" />
        <GSelect v-model="ep.filters.lifecycle" :options="lifecycleOptions" @update:model-value="ep.applyFilter()" />
        <GSelect v-model="ep.filters.agentHealth" :options="agentHealthOptions" @update:model-value="ep.applyFilter()" />
        <GSelect v-model="ep.filters.family" :options="familyOptions" @update:model-value="ep.applyFilter()" />
        <GSelect v-model="ep.filters.flag" :options="flagOptions" @update:model-value="ep.applyFilter()" />
        <GSelect v-model="ep.filters.mark" :options="markOptions" @update:model-value="ep.applyFilter()" />
        <GSelect v-model="ep.filters.sort" :options="sortOptions" @update:model-value="ep.applyFilter()" />
        <GInput v-model="ep.filters.q" icon="search" placeholder="電腦名稱 / IP / 使用者 / 部門 / OS" clearable @keyup.enter="ep.applyFilter()" />
        <GButton size="sm" variant="primary" @click="ep.applyFilter()">查詢</GButton>
        <GButton size="sm" variant="ghost" @click="(activeKpi = ''), ep.resetFilter()">重設</GButton>
        <span v-if="ep.filters.agentVersion" class="chip">
          Agent 版本:{{ ep.filters.agentVersion === '__none__' ? '(未知)' : ep.filters.agentVersion }}
          <GButton size="sm" variant="ghost" icon="x" @click="ep.quickFilter({})">清除</GButton>
        </span>
      </div>
    </GCard>

    <GCard padding="none">
      <div class="tw">
        <table class="tbl">
          <thead>
            <tr>
              <th>電腦名稱 / IP</th><th>使用者 / 部門</th><th>作業系統</th><th>防毒</th><th>CPU / 記憶體</th><th>系統碟 / SSD</th><th>上次開機</th><th>機齡</th><th>Agent / 政策</th><th>完整盤點</th><th>更新</th><th>標記</th><th />
            </tr>
          </thead>
          <tbody>
            <tr v-for="i in ep.items.value" :key="i.id" class="click" @click="ep.openDetail(i.id)">
              <td>
                <div class="name">
                  {{ i.computerName }}
                  <GBadge v-if="i.inZone" tone="primary" class="ml">專區</GBadge>
                </div>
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
                <template v-if="i.antivirus">
                  <GBadge :tone="AV_META[i.antivirus.status].tone">
                    {{ i.antivirus.status === 'nonstandard' && i.antivirus.hasDefender ? 'Windows Defender' : AV_META[i.antivirus.status].label }}
                  </GBadge>
                  <div v-if="i.antivirus.items.length" class="faint xs av-name" :title="i.antivirus.items.map((a) => `${a.name}${a.version ? ` ${a.version}` : ''}`).join(' / ')">
                    {{ i.antivirus.items[0]!.name }}{{ i.antivirus.items[0]!.version ? ` ${i.antivirus.items[0]!.version}` : '' }}
                  </div>
                </template>
                <span v-else class="faint">—</span>
              </td>
              <td>
                <div class="cpu" :title="i.hardware.cpu ?? ''">{{ i.hardware.cpu ?? '—' }}</div>
                <div class="faint xs" :class="{ warn: i.health?.memoryLow ?? ((i.hardware.memoryMb ?? 99999) < 4096) }">{{ fmtMb(i.hardware.memoryMb) }}</div>
              </td>
              <td class="nowrap">
                <div :class="{ warn: i.health?.diskLow ?? ((diskFreePct(i) ?? 100) < 10) }">
                  {{ diskFreePct(i) === null ? fmtMb(i.hardware.diskFreeMb) : `${diskFreePct(i)}% 剩餘` }}
                </div>
                <div v-if="i.health?.minSsdHealth !== null && i.health?.minSsdHealth !== undefined" class="xs" :class="i.health.ssdLow ? 'warn' : 'faint'">
                  SSD {{ i.health.minSsdHealth }}%
                </div>
              </td>
              <td class="nowrap">
                <template v-if="i.lifecycle && i.lifecycle.uptimeDays !== null">
                  <div :class="{ warn: i.lifecycle.longUptime }">{{ i.lifecycle.uptimeDays }} 天前</div>
                  <div class="faint xs">{{ fmtTime(i.lastBootAt) }}</div>
                  <GBadge v-if="i.lifecycle.longUptime" tone="warning">久未重開機</GBadge>
                </template>
                <span v-else class="faint xs">無法判斷</span>
              </td>
              <td class="nowrap">
                <template v-if="i.lifecycle && i.lifecycle.machineAgeYears !== null">
                  <div :class="{ warn: i.lifecycle.replaceAge }">{{ i.lifecycle.machineAgeYears }} 年</div>
                  <div class="faint xs" title="以 BIOS 日期推估">BIOS {{ i.lifecycle.biosDate }}</div>
                  <GBadge v-if="i.lifecycle.replaceAge" tone="warning">汰換評估</GBadge>
                </template>
                <span v-else class="faint xs">無法判斷</span>
              </td>
              <td class="nowrap">
                <div :class="{ warn: i.agent.stale }">{{ fmtTime(i.agent.lastCheckAt) }}</div>
                <div class="xs">
                  <GBadge v-if="i.agent.outdated === true" tone="warning" class="mr">舊版</GBadge>
                  <GBadge v-if="i.agent.noPolicy" tone="warning">沒套政策</GBadge>
                </div>
                <div v-if="i.paTraffic && i.paTraffic.status !== 'none'" class="xs">
                  <template v-if="i.paTraffic.status === 'hit'">
                    <GBadge tone="danger">離線有流量(需確認)</GBadge>
                    <div class="faint">{{ i.paTraffic.sessions }} 連線 · {{ fmtBytes(i.paTraffic.bytes) }}</div>
                    <RouterLink v-if="i.ip" :to="{ path: '/firewall/search', query: paLast24hQuery(i.ip) }" class="inc-link" @click.stop>查 PA 明細</RouterLink>
                  </template>
                  <GBadge v-else-if="i.paTraffic.status === 'ip-reassigned'" tone="neutral">IP 可能已改配</GBadge>
                  <span v-else-if="i.paTraffic.status === 'unknown'" class="faint">PA 流量無法判斷</span>
                </div>
              </td>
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
            <tr v-if="!ep.loading.value && !ep.items.value.length"><td colspan="13"><GEmpty compact title="沒有符合條件的電腦" /></td></tr>
            <tr v-if="ep.loading.value && !ep.items.value.length"><td colspan="13" class="faint">載入中…</td></tr>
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
.kpis {
  display: grid;
  grid-template-columns: repeat(8, minmax(0, 1fr));
  grid-auto-rows: 1fr;
  align-items: stretch;
  gap: 10px;
}
@media (max-width: 1400px) {
  .kpis {
    grid-template-columns: repeat(4, minmax(0, 1fr));
  }
}
@media (max-width: 640px) {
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
  min-height: 148px;
  box-sizing: border-box;
}
.kpi :deep(.g-stat .body) {
  display: flex;
  flex-direction: column;
}
.kpi :deep(.g-stat .bottom) {
  align-items: flex-start;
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
.chip {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 2px 8px;
  border-radius: 6px;
  font-size: 12px;
  background: var(--bg-hover, rgba(128, 128, 128, 0.1));
}
.tw {
  overflow-x: auto;
}
.tbl {
  width: 100%;
  border-collapse: collapse;
  font-size: 13px;
}
.tbl.compact th,
.tbl.compact td {
  padding: 6px 10px;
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
.r {
  text-align: right !important;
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
.cpu,
.av-name {
  max-width: 190px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.ml {
  margin-left: 4px;
}
.mr {
  margin-right: 4px;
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
