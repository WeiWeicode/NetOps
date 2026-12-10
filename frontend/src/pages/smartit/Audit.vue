<script setup lang="ts">
/**
 * SmartIT 端點資訊 › 端點稽核(P7 / P8 / P9;docs/GEMINI-PROMPT-SMARTIT-P1-P11.md §4):
 *   四分頁:USB / 周邊、軟體異動、外傳檔案統計(K2 只出統計排行)、軟體授權盤點(P9)
 */
import { computed, onMounted, reactive, ref, watch } from 'vue';
import { ApiError, describeError } from '@/api/gateway';
import { fmtTime } from '@/api/endpoints';
import {
  AUTHORIZE_TYPE_LABEL,
  endpointAuditApi,
  fmtBytes,
  inclusiveDaysBetween,
  mergeSoftwareComputers,
  softwareChangeTypeLabel,
  USB_POLICY_META,
  type LicenseOverviewResponse,
  type SoftwareChangeResponse,
  type SoftwareComputerItem,
  type UploadStatsResponse,
  type UsbAuditResponse,
} from '@/api/endpointAudit';
import { toast } from '@/ui/feedback';

type TabKey = 'usb' | 'software' | 'uploads' | 'licenses';
const tab = ref<TabKey>('usb');
const tabItems = [
  { label: 'USB / 周邊', value: 'usb', icon: 'hard-drive' },
  { label: '軟體異動', value: 'software', icon: 'package' },
  { label: '外傳檔案統計', value: 'uploads', icon: 'upload' },
  { label: '軟體授權', value: 'licenses', icon: 'shield-check' },
];

function localDay(offsetDays = 0): string {
  const d = new Date(Date.now() + offsetDays * 86_400_000);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
const MAX_AUDIT_DAYS = 90;
const range = reactive({ from: localDay(-6), to: localDay(0) });

/** O2: 檢查期間(含起訖共 90 天);超過上限回錯誤訊息(含實際天數),否則回 null */
function validateRangeMessage(): string | null {
  const days = inclusiveDaysBetween(range.from, range.to);
  if (days !== null && days > MAX_AUDIT_DAYS) {
    return `查詢期間最長含起訖共 ${MAX_AUDIT_DAYS} 天（目前 ${days} 天），請縮小查詢範圍`;
  }
  return null;
}

/** 格式化稽核錯誤:400 超長期間與 429 授權冷卻(details.retryAfter)顯示友善文案 */
function describeAuditError(err: unknown): string {
  if (typeof err === 'string') return err;
  if (err instanceof ApiError && err.code === 'NETOPS_AUDIT_RANGE_TOO_LONG') {
    const days = inclusiveDaysBetween(range.from, range.to);
    const tail = err.requestId ? `(requestId ${err.requestId.slice(0, 12)})` : '';
    if (days !== null) return `查詢期間最長含起訖共 ${MAX_AUDIT_DAYS} 天（目前 ${days} 天）${tail}`;
    return `查詢期間最長含起訖共 ${MAX_AUDIT_DAYS} 天：${err.message}${tail}`;
  }
  if (err instanceof ApiError && err.code === 'NETOPS_ENDPOINT_TOO_SOON') {
    const sec = Number((err.details as { retryAfter?: number } | undefined)?.retryAfter);
    const tail = err.requestId ? `(requestId ${err.requestId.slice(0, 12)})` : '';
    if (Number.isFinite(sec) && sec > 0) return `授權快照剛重新整理過，請於 ${Math.ceil(sec)} 秒後再試${tail}`;
  }
  return describeError(err);
}

// --- P7 USB ---
const usbFilters = reactive({ changeType: '', q: '', page: 1, pageSize: 50 });
const usbLoading = ref(false);
const usbError = ref<unknown>(null);
const usbData = ref<UsbAuditResponse | null>(null);
const usbTypeOptions = [
  { value: '', label: '全部 USB / 周邊類型' },
  { value: 'USB ADD', label: 'USB 插入 (USB ADD)' },
  { value: 'USB Remove', label: 'USB 移除 (USB Remove)' },
  { value: 'Portable ADD', label: '隨身碟/手機插入 (Portable ADD)' },
  { value: 'Portable Remove', label: '隨身碟/手機移除 (Portable Remove)' },
  { value: 'Portable Initial', label: '隨身碟/手機初始化 (Portable Initial)' },
];
const usbPages = computed(() => Math.max(1, Math.ceil((usbData.value?.total ?? 0) / usbFilters.pageSize)));
let usbSeq = 0;
async function loadUsb() {
  const my = ++usbSeq;
  const rangeErr = validateRangeMessage();
  if (rangeErr) {
    usbError.value = rangeErr;
    usbData.value = null;
    usbLoading.value = false;
    return;
  }
  usbLoading.value = true;
  usbError.value = null;
  try {
    const res = await endpointAuditApi.usb({ from: range.from, to: range.to, ...usbFilters });
    if (my !== usbSeq) return;
    usbData.value = res;
  } catch (e) {
    if (my !== usbSeq) return;
    usbError.value = e;
    usbData.value = null;
  } finally {
    if (my === usbSeq) usbLoading.value = false;
  }
}

// --- P7 軟體異動 ---
const swFilters = reactive({ changeType: '', q: '', page: 1, pageSize: 50 });
const swLoading = ref(false);
const swError = ref<unknown>(null);
const swData = ref<SoftwareChangeResponse | null>(null);
const swTypeOptions = [
  { value: '', label: '全部動作' },
  { value: 'SOFTWARE_CHANGE_TYPE_ADD', label: '安裝' },
  { value: 'SOFTWARE_CHANGE_TYPE_REMOVE', label: '移除' },
];
const swPages = computed(() => Math.max(1, Math.ceil((swData.value?.total ?? 0) / swFilters.pageSize)));
let swSeq = 0;
async function loadSoftware() {
  const my = ++swSeq;
  const rangeErr = validateRangeMessage();
  if (rangeErr) {
    swError.value = rangeErr;
    swData.value = null;
    swLoading.value = false;
    return;
  }
  swLoading.value = true;
  swError.value = null;
  try {
    const res = await endpointAuditApi.softwareChanges({ from: range.from, to: range.to, ...swFilters });
    if (my !== swSeq) return;
    swData.value = res;
  } catch (e) {
    if (my !== swSeq) return;
    swError.value = e;
    swData.value = null;
  } finally {
    if (my === swSeq) swLoading.value = false;
  }
}

// --- P8 外傳檔案統計 (K2) ---
const uploadSort = ref<'bytes' | 'count'>('bytes');
const uploadLoading = ref(false);
const uploadError = ref<unknown>(null);
const uploadData = ref<UploadStatsResponse | null>(null);
let uploadSeq = 0;
async function loadUploads() {
  const my = ++uploadSeq;
  const rangeErr = validateRangeMessage();
  if (rangeErr) {
    uploadError.value = rangeErr;
    uploadData.value = null;
    uploadLoading.value = false;
    return;
  }
  uploadLoading.value = true;
  uploadError.value = null;
  try {
    const res = await endpointAuditApi.uploads({ from: range.from, to: range.to, sort: uploadSort.value });
    if (my !== uploadSeq) return;
    uploadData.value = res;
  } catch (e) {
    if (my !== uploadSeq) return;
    uploadError.value = e;
    uploadData.value = null;
  } finally {
    if (my === uploadSeq) uploadLoading.value = false;
  }
}

// --- P9 軟體授權 ---
const licFilters = reactive({ q: '', page: 1, pageSize: 50 });
const licLoading = ref(false);
const licError = ref<unknown>(null);
const licData = ref<LicenseOverviewResponse | null>(null);
const licUncatPages = computed(() => Math.max(1, Math.ceil((licData.value?.uncategorized.total ?? 0) / licFilters.pageSize)));
let licSeq = 0;
async function loadLicenses(refresh = false) {
  const my = ++licSeq;
  licLoading.value = true;
  licError.value = null;
  try {
    const res = await endpointAuditApi.licenses({ ...licFilters, refresh });
    if (my !== licSeq) return;
    licData.value = res;
  } catch (e) {
    if (my !== licSeq) return;
    licError.value = e;
    if (!refresh) licData.value = null;
  } finally {
    if (my === licSeq) licLoading.value = false;
  }
}

// P9 安裝電腦抽屜(O5: 同一台電腦多個版本合併成一列,台數以電腦去重)
const swDrawerOpen = ref(false);
const swDrawerTitle = ref('');
const swDrawerLoading = ref(false);
const swDrawerError = ref<unknown>(null);
const swDrawerItems = ref<SoftwareComputerItem[]>([]);
const mergedSwDrawerItems = computed(() => mergeSoftwareComputers(swDrawerItems.value));
let swDrawerSeq = 0;
async function openSoftwareComputers(kind: 'authorized' | 'uncategorized', key: string, label: string) {
  const my = ++swDrawerSeq;
  swDrawerOpen.value = true;
  swDrawerTitle.value = label;
  swDrawerLoading.value = true;
  swDrawerError.value = null;
  swDrawerItems.value = [];
  try {
    const r = await endpointAuditApi.softwareComputers(kind, key);
    if (my !== swDrawerSeq) return;
    swDrawerItems.value = r.items;
  } catch (e) {
    if (my !== swDrawerSeq) return;
    swDrawerError.value = e;
  } finally {
    if (my === swDrawerSeq) swDrawerLoading.value = false;
  }
}

function reloadActive() {
  if (tab.value === 'usb') {
    usbFilters.page = 1;
    void loadUsb();
  } else if (tab.value === 'software') {
    swFilters.page = 1;
    void loadSoftware();
  } else if (tab.value === 'uploads') {
    void loadUploads();
  } else {
    licFilters.page = 1;
    void loadLicenses();
  }
}

async function doExport(fn: () => Promise<void>) {
  const rangeErr = validateRangeMessage();
  if (rangeErr) {
    toast.error('匯出失敗', rangeErr);
    return;
  }
  try {
    await fn();
  } catch (e) {
    toast.fromError(e, '匯出失敗');
  }
}

watch(tab, () => reloadActive());
onMounted(() => void loadUsb());
</script>

<template>
  <div class="audit stack">
    <div class="top-bar">
      <GTabs v-model="tab" :items="tabItems" />
      <div v-if="tab !== 'licenses'" class="date-bar">
        <label class="xs faint">期間(含起訖共 90 天)</label>
        <input v-model="range.from" type="date" class="date-input" aria-label="起始日期" />
        <span class="faint">~</span>
        <input v-model="range.to" type="date" class="date-input" aria-label="結束日期" />
        <GButton size="sm" variant="primary" @click="reloadActive()">查詢</GButton>
      </div>
    </div>

    <!-- P7: USB / 周邊 -->
    <template v-if="tab === 'usb'">
      <GAlert v-if="usbError" tone="danger">{{ describeAuditError(usbError) }}</GAlert>
      <div class="kpis k3">
        <GStatCard label="期間內插入次數" :value="usbData ? usbData.cards.insertCount : '—'" tone="warning" icon="hard-drive" hint="USB ADD + Portable ADD" />
        <GStatCard label="涉及電腦數" :value="usbData ? usbData.cards.computerCount : '—'" tone="primary" icon="monitor" hint="期間內有 USB / 周邊事件的電腦" />
        <GStatCard label="隨身碟 / 手機事件" :value="usbData ? usbData.cards.portableCount : '—'" tone="info" icon="shield-alert" hint="Portable ADD / Remove / Initial" />
      </div>

      <GCard padding="sm">
        <div class="filters">
          <GSelect v-model="usbFilters.changeType" :options="usbTypeOptions" @update:model-value="(usbFilters.page = 1), loadUsb()" />
          <GInput v-model="usbFilters.q" icon="search" placeholder="電腦名稱 / 裝置名稱 / 帳號" clearable @keyup.enter="(usbFilters.page = 1), loadUsb()" />
          <GButton size="sm" variant="primary" @click="(usbFilters.page = 1), loadUsb()">篩選</GButton>
          <GButton size="sm" variant="secondary" icon="download" @click="doExport(() => endpointAuditApi.exportUsb({ from: range.from, to: range.to, changeType: usbFilters.changeType, q: usbFilters.q }))">匯出 CSV</GButton>
          <span v-if="usbData?.includeHistory" class="faint xs">已合併歷史封存表(_history)</span>
        </div>
      </GCard>

      <div class="two">
        <GCard title="電腦排行 Top 20" subtitle="排行統計為期間全部（不含類型與關鍵字篩選）" icon="monitor" padding="none">
          <div class="tw">
            <table class="tbl">
              <thead><tr><th>電腦名稱</th><th class="r">次數</th></tr></thead>
              <tbody>
                <tr v-for="c in usbData?.topComputers ?? []" :key="c.serial">
                  <td class="name">{{ c.computerName }}</td>
                  <td class="r">{{ c.count }}</td>
                </tr>
                <tr v-if="usbData && !usbData.topComputers.length"><td colspan="2" class="faint">無紀錄</td></tr>
              </tbody>
            </table>
          </div>
        </GCard>
        <GCard title="使用者排行 Top 20" subtitle="排行統計為期間全部（不含類型與關鍵字篩選）" icon="users" padding="none">
          <div class="tw">
            <table class="tbl">
              <thead><tr><th>使用者</th><th>部門</th><th class="r">次數</th></tr></thead>
              <tbody>
                <tr v-for="u in usbData?.topUsers ?? []" :key="u.account">
                  <td>{{ u.name ?? u.account }} <span v-if="u.name" class="faint xs">({{ u.account }})</span></td>
                  <td class="faint">{{ u.department ?? '—' }}</td>
                  <td class="r">{{ u.count }}</td>
                </tr>
                <tr v-if="usbData && !usbData.topUsers.length"><td colspan="3" class="faint">無紀錄</td></tr>
              </tbody>
            </table>
          </div>
        </GCard>
      </div>

      <GCard title="USB / 周邊異動明細" icon="list" padding="none">
        <div class="tw">
          <table class="tbl">
            <thead>
              <tr><th>時間</th><th>電腦</th><th>使用者 / 部門</th><th>類型</th><th>裝置名稱</th><th>volserial</th><th>USB 政策</th></tr>
            </thead>
            <tbody>
              <tr v-for="(row, idx) in usbData?.items ?? []" :key="idx">
                <td class="mono nowrap">{{ row.time ?? '—' }}</td>
                <td class="name nowrap">{{ row.computerName }}</td>
                <td>
                  <div>{{ row.user.name ?? row.user.account ?? '—' }}</div>
                  <div class="faint xs">{{ row.user.department ?? '' }}</div>
                </td>
                <td class="nowrap"><GBadge :tone="row.changeType.includes('ADD') ? 'warning' : 'neutral'">{{ row.changeType }}</GBadge></td>
                <td>{{ row.deviceName ?? '—' }}</td>
                <td class="mono xs">{{ row.volSerial ?? '—' }}</td>
                <td class="nowrap"><GBadge :tone="USB_POLICY_META[row.usbPolicy].tone">{{ USB_POLICY_META[row.usbPolicy].label }}</GBadge></td>
              </tr>
              <tr v-if="!usbLoading && usbData && !usbData.items.length"><td colspan="7"><GEmpty compact title="期間內沒有 USB / 周邊異動紀錄" /></td></tr>
              <tr v-if="usbLoading"><td colspan="7" class="faint">載入中…</td></tr>
            </tbody>
          </table>
        </div>
        <div v-if="usbData?.total" class="pager">
          <span class="faint">共 {{ usbData.total }} 筆 · 第 {{ usbFilters.page }} / {{ usbPages }} 頁</span>
          <span>
            <GButton size="sm" variant="ghost" :disabled="usbFilters.page <= 1" @click="usbFilters.page--, loadUsb()">上一頁</GButton>
            <GButton size="sm" variant="ghost" :disabled="usbFilters.page >= usbPages" @click="usbFilters.page++, loadUsb()">下一頁</GButton>
          </span>
        </div>
      </GCard>
    </template>

    <!-- P7: 軟體異動 -->
    <template v-else-if="tab === 'software'">
      <GAlert v-if="swError" tone="danger">{{ describeAuditError(swError) }}</GAlert>
      <div class="kpis k3">
        <GStatCard label="期間安裝數" :value="swData ? swData.cards.addCount : '—'" tone="primary" icon="package" :hint="softwareChangeTypeLabel('SOFTWARE_CHANGE_TYPE_ADD')" />
        <GStatCard label="期間移除數" :value="swData ? swData.cards.removeCount : '—'" tone="warning" icon="x" :hint="softwareChangeTypeLabel('SOFTWARE_CHANGE_TYPE_REMOVE')" />
        <GStatCard label="涉及電腦數" :value="swData ? swData.cards.computerCount : '—'" tone="info" icon="monitor" hint="有軟體安裝或移除紀錄的電腦" />
      </div>

      <GCard padding="sm">
        <div class="filters">
          <GSelect v-model="swFilters.changeType" :options="swTypeOptions" @update:model-value="(swFilters.page = 1), loadSoftware()" />
          <GInput v-model="swFilters.q" icon="search" placeholder="軟體名稱 / 發行者 / 電腦名稱" clearable @keyup.enter="(swFilters.page = 1), loadSoftware()" />
          <GButton size="sm" variant="primary" @click="(swFilters.page = 1), loadSoftware()">篩選</GButton>
          <GButton size="sm" variant="secondary" icon="download" @click="doExport(() => endpointAuditApi.exportSoftwareChanges({ from: range.from, to: range.to, changeType: swFilters.changeType, q: swFilters.q }))">匯出 CSV</GButton>
        </div>
      </GCard>

      <GCard title="最常被安裝的軟體 Top 20" subtitle="期間全部，已去掉尾端「(版本)」後合併統計" icon="layers" padding="none">
        <div class="tw">
          <table class="tbl">
            <thead><tr><th>軟體名稱</th><th class="r">安裝次數</th></tr></thead>
            <tbody>
              <tr v-for="t in swData?.topInstalled ?? []" :key="t.name">
                <td class="name">{{ t.name }}</td>
                <td class="r">{{ t.count }}</td>
              </tr>
              <tr v-if="swData && !swData.topInstalled.length"><td colspan="2" class="faint">無安裝紀錄</td></tr>
            </tbody>
          </table>
        </div>
      </GCard>

      <GCard title="軟體安裝 / 移除明細" icon="list" padding="none">
        <div class="tw">
          <table class="tbl">
            <thead>
              <tr><th>時間</th><th>電腦</th><th>使用者 / 部門</th><th>動作</th><th>軟體名稱</th><th>發行者</th></tr>
            </thead>
            <tbody>
              <tr v-for="(row, idx) in swData?.items ?? []" :key="idx">
                <td class="mono nowrap">{{ row.time ?? '—' }}</td>
                <td class="name nowrap">{{ row.computerName }}</td>
                <td>
                  <div>{{ row.user.name ?? row.user.account ?? '—' }}</div>
                  <div class="faint xs">{{ row.user.department ?? '' }}</div>
                </td>
                <td class="nowrap">
                  <GBadge :tone="row.changeType === 'SOFTWARE_CHANGE_TYPE_ADD' ? 'primary' : row.changeType === 'SOFTWARE_CHANGE_TYPE_REMOVE' ? 'warning' : 'neutral'">
                    {{ softwareChangeTypeLabel(row.changeType) }}
                  </GBadge>
                </td>
                <td>{{ row.softwareName }}</td>
                <td class="faint">{{ row.publisher ?? '—' }}</td>
              </tr>
              <tr v-if="!swLoading && swData && !swData.items.length"><td colspan="6"><GEmpty compact title="期間內沒有軟體異動紀錄" /></td></tr>
              <tr v-if="swLoading"><td colspan="6" class="faint">載入中…</td></tr>
            </tbody>
          </table>
        </div>
        <div v-if="swData?.total" class="pager">
          <span class="faint">共 {{ swData.total }} 筆 · 第 {{ swFilters.page }} / {{ swPages }} 頁</span>
          <span>
            <GButton size="sm" variant="ghost" :disabled="swFilters.page <= 1" @click="swFilters.page--, loadSoftware()">上一頁</GButton>
            <GButton size="sm" variant="ghost" :disabled="swFilters.page >= swPages" @click="swFilters.page++, loadSoftware()">下一頁</GButton>
          </span>
        </div>
      </GCard>
    </template>

    <!-- P8: 外傳檔案統計 (K2 僅統計排行，不含檔名 / 網址 / 路徑) -->
    <template v-else-if="tab === 'uploads'">
      <GAlert tone="info" icon="info">
        依資安規範（K2）本頁僅統計 IM 與瀏覽器外傳檔案之筆數、容量與趨勢，<strong>不查詢也不顯示任何檔名、網址、檔案路徑或備份路徑</strong>。
      </GAlert>
      <GAlert v-if="uploadError" tone="danger">{{ describeAuditError(uploadError) }}</GAlert>

      <div class="kpis k4">
        <GStatCard label="外傳總筆數" :value="uploadData ? uploadData.cards.totalCount : '—'" tone="primary" icon="upload" hint="IM 傳檔 + 網頁上傳" />
        <GStatCard label="外傳總大小" :value="uploadData ? fmtBytes(uploadData.cards.totalBytes) : '—'" tone="warning" icon="database" hint="期間內累計容量" />
        <GStatCard label="涉及人數" :value="uploadData ? uploadData.cards.userCount : '—'" tone="info" icon="users" hint="有外傳紀錄的不重複帳號" />
        <GStatCard
          label="單日大量人數"
          :value="uploadData ? uploadData.cards.bulkUserCount : '—'"
          :tone="(uploadData?.cards.bulkUserCount ?? 0) > 0 ? 'danger' : 'success'"
          icon="shield-alert"
          :hint="`單日外傳 ≥ ${uploadData?.bulkThresholdMb ?? 100} MB`"
        />
      </div>

      <GCard padding="sm">
        <div class="filters">
          <GSegmented
            v-model="uploadSort"
            :options="[{ label: '依容量排序', value: 'bytes' }, { label: '依筆數排序', value: 'count' }]"
            size="sm"
            @update:model-value="loadUploads()"
          />
          <GButton size="sm" variant="secondary" icon="download" @click="doExport(() => endpointAuditApi.exportUploads({ from: range.from, to: range.to, sort: uploadSort, scope: 'users' }))">匯出使用者排行 Top 50 CSV</GButton>
          <GButton size="sm" variant="secondary" icon="download" @click="doExport(() => endpointAuditApi.exportUploads({ from: range.from, to: range.to, sort: uploadSort, scope: 'computers' }))">匯出電腦排行 Top 50 CSV</GButton>
          <GButton size="sm" variant="secondary" icon="download" @click="doExport(() => endpointAuditApi.exportUploads({ from: range.from, to: range.to, sort: uploadSort, scope: 'daily' }))">匯出每日趨勢 CSV</GButton>
        </div>
      </GCard>

      <GCard title="每日外傳趨勢（IM vs 網頁）" icon="activity" padding="none">
        <div class="tw">
          <table class="tbl">
            <thead>
              <tr><th>日期</th><th class="r">IM 筆數</th><th class="r">IM 容量</th><th class="r">網頁筆數</th><th class="r">網頁容量</th><th class="r">總筆數</th><th class="r">總容量</th></tr>
            </thead>
            <tbody>
              <tr v-for="d in uploadData?.dailyTrend ?? []" :key="d.day">
                <td class="mono">{{ d.day }}</td>
                <td class="r">{{ d.imCount }}</td>
                <td class="r mono">{{ fmtBytes(d.imBytes) }}</td>
                <td class="r">{{ d.webCount }}</td>
                <td class="r mono">{{ fmtBytes(d.webBytes) }}</td>
                <td class="r name">{{ d.totalCount }}</td>
                <td class="r mono name">{{ fmtBytes(d.totalBytes) }}</td>
              </tr>
              <tr v-if="!uploadLoading && uploadData && !uploadData.dailyTrend.length"><td colspan="7"><GEmpty compact title="期間內無外傳紀錄" /></td></tr>
              <tr v-if="uploadLoading"><td colspan="7" class="faint">載入中…</td></tr>
            </tbody>
          </table>
        </div>
      </GCard>

      <div class="two">
        <GCard title="外傳排行 Top 50（依人）" icon="users" padding="none">
          <div class="tw">
            <table class="tbl">
              <thead><tr><th>使用者 / 部門</th><th class="r">筆數</th><th class="r">總容量</th><th class="r">最大單日</th><th>標記</th></tr></thead>
              <tbody>
                <tr v-for="u in uploadData?.topUsers ?? []" :key="u.account">
                  <td>
                    <div class="name">{{ u.name ?? u.account }}</div>
                    <div class="faint xs">{{ u.department ?? u.account }}</div>
                  </td>
                  <td class="r">{{ u.count }}<div class="faint xs">IM {{ u.imCount }} / 網 {{ u.webCount }}</div></td>
                  <td class="r mono">{{ fmtBytes(u.bytes) }}</td>
                  <td class="r mono xs">{{ fmtBytes(u.maxDayBytes) }}<div class="faint">{{ u.maxDay ?? '' }}</div></td>
                  <td><GBadge v-if="u.isBulk" tone="danger">單日大量</GBadge><span v-else class="faint">—</span></td>
                </tr>
                <tr v-if="uploadData && !uploadData.topUsers.length"><td colspan="5" class="faint">無紀錄</td></tr>
              </tbody>
            </table>
          </div>
        </GCard>

        <GCard title="外傳排行 Top 50（依電腦）" icon="monitor" padding="none">
          <div class="tw">
            <table class="tbl">
              <thead><tr><th>電腦名稱</th><th class="r">筆數</th><th class="r">總容量</th><th class="r">最大單日</th><th>標記</th></tr></thead>
              <tbody>
                <tr v-for="c in uploadData?.topComputers ?? []" :key="c.serial || c.computerName">
                  <td class="name">{{ c.computerName }}</td>
                  <td class="r">{{ c.count }}<div class="faint xs">IM {{ c.imCount }} / 網 {{ c.webCount }}</div></td>
                  <td class="r mono">{{ fmtBytes(c.bytes) }}</td>
                  <td class="r mono xs">{{ fmtBytes(c.maxDayBytes) }}<div class="faint">{{ c.maxDay ?? '' }}</div></td>
                  <td><GBadge v-if="c.isBulk" tone="danger">單日大量</GBadge><span v-else class="faint">—</span></td>
                </tr>
                <tr v-if="uploadData && !uploadData.topComputers.length"><td colspan="5" class="faint">無紀錄</td></tr>
              </tbody>
            </table>
          </div>
        </GCard>
      </div>
    </template>

    <!-- P9: 軟體授權 -->
    <template v-else>
      <GAlert v-if="licError" :tone="licError instanceof ApiError && licError.code === 'NETOPS_ENDPOINT_TOO_SOON' ? 'warning' : 'danger'">{{ describeAuditError(licError) }}</GAlert>
      <GCard padding="sm">
        <div class="filters">
          <GInput v-model="licFilters.q" icon="search" placeholder="軟體名稱 / 發行者" clearable @keyup.enter="(licFilters.page = 1), loadLicenses()" />
          <GButton size="sm" variant="primary" @click="(licFilters.page = 1), loadLicenses()">篩選</GButton>
          <GButton size="sm" variant="secondary" icon="refresh" :loading="licLoading" @click="loadLicenses(true)">重新整理快照</GButton>
          <span v-if="licData?.generatedAt" class="faint xs">快照時間 {{ fmtTime(licData.generatedAt) }}（獨立快取 15 分鐘；僅統計有效電腦）</span>
        </div>
      </GCard>

      <GCard title="授權軟體（已歸類虛擬軟體）" subtitle="授權數為 0 或未填時顯示「未維護」，不判定超用；點列查看安裝電腦" icon="shield-check" padding="none">
        <div class="tw">
          <table class="tbl">
            <thead>
              <tr><th>虛擬軟體名稱</th><th>類型</th><th class="r">安裝台數</th><th class="r">已指派授權</th><th class="r">授權數</th><th>狀態</th></tr>
            </thead>
            <tbody>
              <tr
                v-for="a in licData?.authorized ?? []"
                :key="a.key"
                class="click"
                @click="openSoftwareComputers('authorized', a.key, a.name)"
              >
                <td class="name">{{ a.name }}</td>
                <td>{{ AUTHORIZE_TYPE_LABEL[a.authorizeType ?? ''] ?? a.authorizeType ?? '—' }}</td>
                <td class="r">{{ a.installedPcs }}</td>
                <td class="r">{{ a.assignedLicenses }}</td>
                <td class="r">
                  <span v-if="a.licenseUnmaintained" class="faint">未維護</span>
                  <span v-else>{{ a.licenseCount }}</span>
                </td>
                <td>
                  <GBadge v-if="a.overused" tone="danger">安裝超過授權數</GBadge>
                  <GBadge v-else-if="a.licenseUnmaintained" tone="neutral">未維護</GBadge>
                  <GBadge v-else tone="success">正常</GBadge>
                </td>
              </tr>
              <tr v-if="!licLoading && licData && !licData.authorized.length"><td colspan="6"><GEmpty compact title="沒有已歸類虛擬軟體" /></td></tr>
              <tr v-if="licLoading"><td colspan="6" class="faint">載入中…</td></tr>
            </tbody>
          </table>
        </div>
      </GCard>

      <GCard title="未歸類軟體" subtitle="尚未對應至 SmartIT virtual_software_mapping 之軟體（僅供盤點，不代表違規）；點列查看安裝電腦" icon="package" padding="none">
        <div class="tw">
          <table class="tbl">
            <thead><tr><th>軟體名稱</th><th>發行者</th><th class="r">安裝台數</th><th>狀態</th></tr></thead>
            <tbody>
              <tr
                v-for="u in licData?.uncategorized.items ?? []"
                :key="u.softwareName"
                class="click"
                @click="openSoftwareComputers('uncategorized', u.softwareName, u.softwareName)"
              >
                <td class="name">{{ u.softwareName }}</td>
                <td class="faint">{{ u.publisher ?? '—' }}</td>
                <td class="r">{{ u.installedPcs }}</td>
                <td><GBadge tone="neutral">未歸類</GBadge></td>
              </tr>
              <tr v-if="!licLoading && licData && !licData.uncategorized.items.length"><td colspan="4"><GEmpty compact title="沒有未歸類軟體" /></td></tr>
            </tbody>
          </table>
        </div>
        <div v-if="licData?.uncategorized.total" class="pager">
          <span class="faint">共 {{ licData.uncategorized.total }} 套 · 第 {{ licFilters.page }} / {{ licUncatPages }} 頁</span>
          <span>
            <GButton size="sm" variant="ghost" :disabled="licFilters.page <= 1" @click="licFilters.page--, loadLicenses()">上一頁</GButton>
            <GButton size="sm" variant="ghost" :disabled="licFilters.page >= licUncatPages" @click="licFilters.page++, loadLicenses()">下一頁</GButton>
          </span>
        </div>
      </GCard>
    </template>

    <!-- P9 安裝電腦清單抽屜(O5: 依電腦合併版本、台數去重) -->
    <GDrawer v-model="swDrawerOpen" :title="`安裝電腦：${swDrawerTitle}`" width="700px">
      <div v-if="swDrawerLoading" class="pad faint">載入中…</div>
      <GAlert v-else-if="swDrawerError" tone="danger">{{ describeAuditError(swDrawerError) }}</GAlert>
      <div v-else class="tw">
        <div v-if="mergedSwDrawerItems.length" class="drawer-meta faint xs">共 {{ mergedSwDrawerItems.length }} 台（同一台電腦多個版本已合併顯示）</div>
        <table class="tbl">
          <thead><tr><th>電腦名稱 / IP</th><th>使用者 / 部門</th><th>版本</th><th>安裝日期</th></tr></thead>
          <tbody>
            <tr v-for="c in mergedSwDrawerItems" :key="c.serial || c.computerName">
              <td>
                <div class="name">{{ c.computerName }}</div>
                <div class="mono faint xs">{{ c.ip ?? '—' }}</div>
              </td>
              <td>
                <div>{{ c.user.name ?? c.user.account ?? '—' }}</div>
                <div class="faint xs">{{ c.user.department ?? '' }}</div>
              </td>
              <td class="mono xs">{{ c.versions.length ? c.versions.join('、') : '—' }}</td>
              <td class="mono nowrap">{{ c.installDate ?? '—' }}</td>
            </tr>
            <tr v-if="!mergedSwDrawerItems.length"><td colspan="4"><GEmpty compact title="沒有有效電腦安裝此軟體" /></td></tr>
          </tbody>
        </table>
      </div>
    </GDrawer>
  </div>
</template>

<style scoped>
.stack {
  display: flex;
  flex-direction: column;
  gap: 14px;
}
.top-bar {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 12px;
  flex-wrap: wrap;
}
.date-bar {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.date-input {
  padding: 5px 8px;
  border-radius: 6px;
  border: 1px solid var(--border, rgba(128, 128, 128, 0.3));
  background: var(--bg-card, transparent);
  color: inherit;
  font-size: 13px;
}
.kpis {
  display: grid;
  gap: 10px;
}
.kpis.k3 {
  grid-template-columns: repeat(auto-fit, minmax(220px, 1fr));
}
.kpis.k4 {
  grid-template-columns: repeat(auto-fit, minmax(200px, 1fr));
}
.two {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(360px, 1fr));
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
  border-bottom: 1px solid var(--border, rgba(128, 128, 128, 0.16));
  text-align: left;
  vertical-align: middle;
}
.tbl th {
  color: var(--text-3);
  font-weight: 500;
  white-space: nowrap;
}
.tbl tbody tr.click {
  cursor: pointer;
}
.tbl tbody tr.click:hover {
  background: var(--bg-hover, rgba(128, 128, 128, 0.06));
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
.mono {
  font-family: var(--font-mono, monospace);
}
.faint {
  color: var(--text-3);
}
.xs {
  font-size: 12px;
}
.pad {
  padding: 20px;
}
.drawer-meta {
  padding: 0 10px 8px;
}
.pager {
  display: flex;
  justify-content: space-between;
  align-items: center;
  padding: 10px 14px;
}
</style>
