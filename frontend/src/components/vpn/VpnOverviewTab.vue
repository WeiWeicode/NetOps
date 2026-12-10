<script setup lang="ts">
/**
 * VPN 總覽分頁(VP-4;docs/VPN-REPORT-PLAN.md §5.1、§5.5):
 *   - G1 指標卡 6 張(附上一期比較)、G2 目前在線(沒有個人權限時只顯示人數)、
 *   - G3 每日趨勢、G4 同時在線、G5 星期 × 小時熱力圖、G6 使用時數 Top 10(僅個人權限顯示且不進 PDF)、
 *   - G8 來源地區(非 TW 警示色)、G9 成功 vs 失敗、G10 撞密碼來源 Top 10(紅標 + 開事件單)、G11 用戶端分布
 *   - PDF 列印僅保留彙整統計(G1、G3–G5、G8–G9、G11),不含任何個人明細(G2 名單、G6 皆標 .no-print)
 */
import { computed, ref } from 'vue';
import type { MarkEvidenceDraft } from '@/api/incident';
import {
  formatVpnTime,
  type VpnFailuresData,
  type VpnFailureTopIp,
  type VpnOverviewData,
  type VpnPeopleData,
} from '@/api/vpn';
import MarkButton from '@/components/incident/MarkButton.vue';
import type { ChartThemeTokens } from '@/components/incident/timelineOption';
import {
  buildG11DonutOption,
  buildG3TrendOption,
  buildG4ConcurrentOption,
  buildG5HeatmapOption,
  buildG6TopUsersOption,
  buildG8RegionsOption,
  buildG9SuccessFailOption,
} from '@/components/vpn/vpnCharts';
import GEChart from '@/ui/charts/GEChart.vue';
import type { ChartPick } from '@/ui/charts/viz-types';
import type { Column } from '@/ui/components/GTable.vue';

const props = defineProps<{
  overview: VpnOverviewData | null;
  people: VpnPeopleData | null;
  failures: VpnFailuresData | null;
  failuresError?: string | null;
  canPersonal: boolean;
  loading: boolean;
  tokens: ChartThemeTokens;
}>();

const emit = defineEmits<{
  (e: 'pick-account', account: string): void;
}>();

const onlineModalOpen = ref(false);

const stepLabel = computed(() => {
  const s = props.overview?.concurrentStepMin ?? 15;
  if (s === 15) return '每 15 分鐘取樣';
  if (s === 60) return '每小時峰值';
  return '每日峰值';
});

function deltaText(cur: number | null, prev: number | null | undefined, suffix = '', decimals = 0): string {
  if (cur === null) return '失敗統計暫時無法取得';
  if (prev === null || prev === undefined) return '無前期資料';
  const diff = cur - prev;
  if (Math.abs(diff) < (decimals > 0 ? 0.005 : 0.5)) return '與前期持平';
  const sign = diff > 0 ? '+' : '';
  const body = decimals > 0 ? diff.toFixed(decimals) : String(Math.round(diff));
  return `較前期 ${sign}${body}${suffix}`;
}

const g3Opt = computed(() => (props.overview ? buildG3TrendOption(props.overview, props.tokens) : {}));
const g4Opt = computed(() => (props.overview ? buildG4ConcurrentOption(props.overview, props.tokens) : {}));
const g5Opt = computed(() => (props.overview ? buildG5HeatmapOption(props.overview, props.tokens) : {}));
const g6Opt = computed(() => (props.people ? buildG6TopUsersOption(props.people, props.tokens) : {}));
const g8Opt = computed(() => (props.overview ? buildG8RegionsOption(props.overview, props.tokens) : {}));
const g9Opt = computed(() => (props.overview ? buildG9SuccessFailOption(props.overview.successVsFail, props.tokens) : {}));
const g11OsOpt = computed(() => (props.overview ? buildG11DonutOption('作業系統', props.overview.clients.os, props.tokens) : {}));
const g11VerOpt = computed(() => (props.overview ? buildG11DonutOption('用戶端版本', props.overview.clients.clientVer, props.tokens) : {}));

function onPickTopUser(p: ChartPick) {
  const acc = (p.data as { account?: string } | undefined)?.account;
  if (acc) emit('pick-account', acc);
}

const g10Columns: Column[] = [
  { key: 'publicIp', label: '來源 IP', mono: true },
  { key: 'region', label: '地區', width: '90px' },
  { key: 'failCount', label: '失敗次數', align: 'right', width: '100px' },
  { key: 'distinctAccounts', label: '嘗試帳號數', align: 'right', width: '110px' },
  { key: 'everSucceeded', label: '曾成功登入', align: 'center', width: '120px' },
  { key: 'actions', label: '處置', align: 'center', width: '110px' },
];

const onlineColumns: Column[] = [
  { key: 'account', label: '帳號', mono: true },
  { key: 'machine', label: '主機名稱', mono: true },
  { key: 'loginAt', label: '登入時間', mono: true },
  { key: 'publicIp', label: '來源 IP', mono: true },
  { key: 'region', label: '地區', width: '80px' },
  { key: 'privateIp', label: '內網 IP', mono: true },
  { key: 'os', label: '系統' },
];

function buildBruteDraft(ip: VpnFailureTopIp): MarkEvidenceDraft {
  const from = props.overview?.meta.from ?? '';
  const to = props.overview?.meta.to ?? '';
  return {
    source: 'pa',
    kind: 'ip',
    summary: `VPN 撞密碼來源 ${ip.publicIp}（${ip.region || '未知'}）：失敗 ${ip.failCount} 次、嘗試 ${ip.distinctAccounts} 帳號${ip.everSucceeded ? '、曾有成功登入' : ''}`,
    data: {
      ip: ip.publicIp,
      region: ip.region,
      failCount: ip.failCount,
      distinctAccounts: ip.distinctAccounts,
      everSucceeded: ip.everSucceeded,
      from,
      to,
    },
    defaultTitle: `VPN 撞密碼來源 ${ip.publicIp}${ip.everSucceeded ? '（曾成功登入）' : ''}`,
    defaultSeverity: ip.suspicious ? 'high' : 'medium',
    defaultCategory: 'bruteforce',
    lookupKey: { type: 'ip', value: ip.publicIp },
    link: '/firewall/vpn',
  };
}
</script>

<template>
  <div class="vpn-overview">
    <GEmpty v-if="!loading && !overview" title="尚無資料" description="請選擇查詢期間載入 VPN 總覽統計" />

    <template v-else-if="overview">
      <!-- G1 指標卡 6 張 + G2 目前在線 -->
      <section class="vpn-kpi-grid" aria-label="VPN 重點指標">
        <GCard class="vpn-kpi-card">
          <div class="vpn-kpi-label">使用人數（去重）</div>
          <div class="vpn-kpi-val">{{ overview.meta.hasData ? overview.metrics.users.toLocaleString() : '—' }}</div>
          <div class="vpn-kpi-sub">{{ deltaText(overview.metrics.users, overview.prev?.users, ' 人') }}</div>
        </GCard>
        <GCard class="vpn-kpi-card">
          <div class="vpn-kpi-label">連線次數</div>
          <div class="vpn-kpi-val">{{ overview.meta.hasData ? overview.metrics.sessions.toLocaleString() : '—' }}</div>
          <div class="vpn-kpi-sub">{{ deltaText(overview.metrics.sessions, overview.prev?.sessions, ' 次') }}</div>
        </GCard>
        <GCard class="vpn-kpi-card">
          <div class="vpn-kpi-label">總使用時數</div>
          <div class="vpn-kpi-val">{{ overview.meta.hasData ? `${overview.metrics.totalHours.toFixed(2)} 小時` : '—' }}</div>
          <div class="vpn-kpi-sub">{{ deltaText(overview.metrics.totalHours, overview.prev?.totalHours, ' 小時', 2) }}</div>
        </GCard>
        <GCard class="vpn-kpi-card">
          <div class="vpn-kpi-label">平均每次時長（不含目前在線）</div>
          <div class="vpn-kpi-val">{{ overview.meta.hasData ? `${overview.metrics.avgDurationMin} 分` : '—' }}</div>
          <div class="vpn-kpi-sub">{{ deltaText(overview.metrics.avgDurationMin, overview.prev?.avgDurationMin, ' 分', 1) }}</div>
        </GCard>
        <GCard class="vpn-kpi-card">
          <div class="vpn-kpi-label">尖峰同時在線</div>
          <div class="vpn-kpi-val">{{ overview.meta.hasData ? `${overview.metrics.peakConcurrent} 人` : '—' }}</div>
          <div class="vpn-kpi-sub">{{ deltaText(overview.metrics.peakConcurrent, overview.prev?.peakConcurrent, ' 人') }}</div>
        </GCard>
        <GCard class="vpn-kpi-card">
          <div class="vpn-kpi-label">登入失敗次數</div>
          <div class="vpn-kpi-val c-danger" data-testid="vpn-kpi-failures">
            {{ overview.metrics.failures === null ? '暫時無法取得' : overview.meta.hasData || overview.metrics.failures > 0 ? overview.metrics.failures.toLocaleString() : '—' }}
          </div>
          <div class="vpn-kpi-sub">{{ overview.metrics.failures === null ? deltaText(null, null) : overview.meta.hasData || overview.metrics.failures > 0 ? deltaText(overview.metrics.failures, overview.prev?.failures, ' 次') : '無前期資料' }}</div>
        </GCard>
      </section>

      <!-- G2 目前在線(僅範圍包含今天時顯示;無個人權限時只顯示人數) -->
      <GCard v-if="overview.onlineCount !== null" class="vpn-online-banner">
        <div class="vpn-online-row">
          <div class="vpn-online-info">
            <GBadge tone="success" variant="soft">目前在線</GBadge>
            <strong class="vpn-online-num" data-testid="vpn-online-count">{{ overview.onlineCount }} 人</strong>
            <span class="vpn-muted">（共 {{ overview.onlineSessions ?? overview.onlineCount }} 條進行中連線）</span>
          </div>
          <GButton
            v-if="canPersonal"
            class="no-print"
            size="sm"
            variant="secondary"
            icon="users"
            data-testid="vpn-online-list-btn"
            @click="onlineModalOpen = true"
          >
            查看在線名單
          </GButton>
        </div>
      </GCard>

      <!-- 主要圖表雙欄網格(列印 A4 橫式 1-2 頁緊湊排版) -->
      <section class="vpn-chart-grid">
        <GCard class="vpn-chart-card">
          <template #header>
            <div class="vpn-card-head">
              <h3>每日使用趨勢（G3）</h3>
              <span class="vpn-muted">使用人數 + 總時數（缺漏日為斷點）</span>
            </div>
          </template>
          <GEChart chart="vpn-g3" :option="g3Opt" height="250px" :loading="loading" ariaLabel="每日 VPN 使用趨勢" />
        </GCard>

        <GCard class="vpn-chart-card">
          <template #header>
            <div class="vpn-card-head">
              <h3>同時在線人數（G4）</h3>
              <span class="vpn-muted">{{ stepLabel }}</span>
            </div>
          </template>
          <GEChart chart="vpn-g4" :option="g4Opt" height="250px" :loading="loading" ariaLabel="VPN 同時在線人數" />
        </GCard>

        <GCard class="vpn-chart-card">
          <template #header>
            <div class="vpn-card-head">
              <h3>星期 × 小時使用熱力圖（G5）</h3>
              <span class="vpn-muted">平均同時在線人數</span>
            </div>
          </template>
          <GEChart chart="vpn-g5" :option="g5Opt" height="250px" :loading="loading" ariaLabel="星期與小時 VPN 熱力圖" />
        </GCard>

        <GCard class="vpn-chart-card">
          <template #header>
            <div class="vpn-card-head">
              <h3>來源地區分布（G8）</h3>
              <span class="vpn-muted">成功登入（非 TW 標示警示色）</span>
            </div>
          </template>
          <GEChart chart="vpn-g8" :option="g8Opt" height="250px" :loading="loading" ariaLabel="VPN 來源地區分布" />
        </GCard>

        <GCard class="vpn-chart-card">
          <template #header>
            <div class="vpn-card-head">
              <h3>登入成功 vs 失敗（G9）</h3>
              <span class="vpn-muted">失敗依 Portal / Gateway 分類</span>
            </div>
          </template>
          <GEChart chart="vpn-g9" :option="g9Opt" height="250px" :loading="loading" ariaLabel="VPN 登入成功與失敗趨勢" />
        </GCard>

        <GCard class="vpn-chart-card">
          <template #header>
            <div class="vpn-card-head">
              <h3>用戶端分布（G11）</h3>
              <span class="vpn-muted">作業系統與 GlobalProtect 版本</span>
            </div>
          </template>
          <div class="vpn-donut-pair">
            <div>
              <div class="vpn-donut-title">作業系統</div>
              <GEChart chart="vpn-g11-os" :option="g11OsOpt" height="220px" :loading="loading" ariaLabel="VPN 作業系統分布" />
            </div>
            <div>
              <div class="vpn-donut-title">用戶端版本</div>
              <GEChart chart="vpn-g11-ver" :option="g11VerOpt" height="220px" :loading="loading" ariaLabel="VPN 用戶端版本分布" />
            </div>
          </div>
        </GCard>

        <!-- G6 使用時數 Top 10:僅持有個人明細權限時顯示,且不進 PDF 列印 -->
        <GCard v-if="canPersonal && people" class="vpn-chart-card vpn-span-2 no-print" data-testid="vpn-g6-card">
          <template #header>
            <div class="vpn-card-head">
              <h3>使用時數 Top 10（G6）</h3>
              <span class="vpn-muted">點擊長條查看該帳號連線紀錄（僅顯示工號，不含 PDF 列印）</span>
            </div>
          </template>
          <GEChart
            chart="vpn-g6"
            :option="g6Opt"
            height="280px"
            :loading="loading"
            ariaLabel="VPN 使用時數前十名"
            @pick="onPickTopUser"
          />
        </GCard>
      </section>

      <!-- G10 撞密碼來源 Top 10(無帳號明細,可顯示於總覽與 PDF;載入失敗明確提示 V4-L1) -->
      <GCard v-if="failuresError" class="vpn-chart-card">
        <template #header>
          <div class="vpn-card-head">
            <h3>撞密碼來源 Top 10（G10）</h3>
          </div>
        </template>
        <GAlert tone="warning" title="失敗統計載入失敗" data-testid="vpn-g10-error">
          {{ failuresError }}
        </GAlert>
      </GCard>
      <GCard v-else-if="failures && failures.topIps.length > 0" class="vpn-chart-card vpn-g10-card">
        <template #header>
          <div class="vpn-card-head">
            <h3>撞密碼來源 Top 10（G10）</h3>
            <span class="vpn-muted">失敗多次且曾成功登入之 IP 以紅色標示</span>
          </div>
        </template>
        <GTable :columns="g10Columns" :rows="failures.topIps" row-key="publicIp" :page-size="0" dense>
          <template #cell-publicIp="{ row }">
            <span :class="{ 'c-danger vpn-bold': row.suspicious }">{{ row.publicIp }}</span>
          </template>
          <template #cell-region="{ row }">
            <GBadge :tone="row.region && row.region.toUpperCase() !== 'TW' ? 'warning' : 'neutral'" variant="soft">
              {{ row.region || '未知' }}
            </GBadge>
          </template>
          <template #cell-everSucceeded="{ row }">
            <GBadge v-if="row.suspicious" tone="danger" variant="solid">曾成功（高風險）</GBadge>
            <GBadge v-else-if="row.everSucceeded" tone="warning" variant="soft">曾成功</GBadge>
            <span v-else class="vpn-muted">否</span>
          </template>
          <template #cell-actions="{ row }">
            <div class="no-print" data-testid="vpn-g10-mark-wrap">
              <MarkButton :draft="buildBruteDraft(row)" label="開事件單" />
            </div>
          </template>
        </GTable>
      </GCard>
    </template>

    <!-- G2 目前在線名單對話框(僅個人權限可開啟) -->
    <GModal v-model:open="onlineModalOpen" title="目前在線人員名單（G2）" width="760px">
      <GTable
        :columns="onlineColumns"
        :rows="people?.onlineList ?? []"
        row-key="loginAt"
        :page-size="20"
        empty-title="目前沒有在線人員"
        dense
      >
        <template #cell-loginAt="{ row }">{{ formatVpnTime(row.loginAt) }}</template>
      </GTable>
    </GModal>
  </div>
</template>

<style scoped>
.vpn-overview {
  display: flex;
  flex-direction: column;
  gap: 14px;
}
.vpn-kpi-grid {
  display: grid;
  grid-template-columns: repeat(6, minmax(0, 1fr));
  gap: 12px;
}
.vpn-kpi-card {
  padding: 12px 14px;
}
.vpn-kpi-label {
  font-size: 12px;
  color: var(--text-2);
}
.vpn-kpi-val {
  font-size: 22px;
  font-weight: 700;
  margin-top: 4px;
  color: var(--text);
}
.vpn-kpi-sub {
  font-size: 11px;
  color: var(--text-3);
  margin-top: 4px;
}
.vpn-online-banner {
  padding: 10px 14px;
}
.vpn-online-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
}
.vpn-online-info {
  display: flex;
  align-items: center;
  gap: 10px;
}
.vpn-online-num {
  font-size: 18px;
}
.vpn-chart-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 14px;
}
.vpn-span-2 {
  grid-column: span 2;
}
.vpn-card-head {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
}
.vpn-card-head h3 {
  margin: 0;
  font-size: 14px;
}
.vpn-donut-pair {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 8px;
}
.vpn-donut-title {
  text-align: center;
  font-size: 12px;
  color: var(--text-2);
  margin-bottom: 4px;
}
.vpn-muted {
  color: var(--text-3);
  font-size: 12px;
}
.vpn-bold {
  font-weight: 700;
}

@media (max-width: 1200px) {
  .vpn-kpi-grid {
    grid-template-columns: repeat(3, minmax(0, 1fr));
  }
  .vpn-chart-grid {
    grid-template-columns: 1fr;
  }
  .vpn-span-2 {
    grid-column: span 1;
  }
}

@media print {
  /* 列印時改用 block 流避免 Chromium flex column 把整個圖表網格推到下一頁造成空白頁 */
  .vpn-overview {
    display: block !important;
  }
  .vpn-kpi-grid {
    grid-template-columns: repeat(6, minmax(0, 1fr)) !important;
    gap: 6px;
    margin-bottom: 6px;
    break-inside: avoid;
    page-break-inside: avoid;
  }
  .vpn-kpi-card {
    padding: 0;
  }
  .vpn-kpi-card :deep(.body) {
    padding: 6px 8px;
  }
  .vpn-kpi-label {
    font-size: 10px;
  }
  .vpn-kpi-val {
    font-size: 16px;
    margin-top: 2px;
  }
  .vpn-kpi-sub {
    font-size: 9.5px;
    margin-top: 2px;
  }
  .vpn-online-banner {
    padding: 0;
    margin-bottom: 6px;
    break-inside: avoid;
    page-break-inside: avoid;
  }
  .vpn-online-banner :deep(.body) {
    padding: 5px 10px;
  }
  .vpn-online-num {
    font-size: 14px;
  }
  .vpn-chart-grid {
    display: grid !important;
    grid-template-columns: repeat(2, minmax(0, 1fr)) !important;
    gap: 6px 8px;
    margin-bottom: 6px;
  }
  .vpn-chart-card {
    break-inside: avoid;
    page-break-inside: avoid;
  }
  .vpn-chart-card :deep(.head) {
    padding: 6px 10px 0;
    gap: 4px 8px;
  }
  .vpn-chart-card :deep(.body) {
    padding: 4px 8px 6px;
  }
  .vpn-card-head h3 {
    font-size: 12px;
  }
  .vpn-card-head .vpn-muted {
    font-size: 10px;
  }
  .vpn-chart-card :deep(.g-echart) {
    height: 185px !important;
  }
  .vpn-donut-pair :deep(.g-echart) {
    height: 160px !important;
  }
  .vpn-donut-title {
    font-size: 10.5px;
    margin-bottom: 2px;
  }
  .vpn-g10-card {
    break-inside: auto;
    page-break-inside: auto;
  }
  .vpn-g10-card :deep(th),
  .vpn-g10-card :deep(td) {
    padding: 4px 8px;
    font-size: 11px;
  }
  .vpn-g10-card :deep(tr) {
    break-inside: avoid;
    page-break-inside: avoid;
  }
}
</style>
