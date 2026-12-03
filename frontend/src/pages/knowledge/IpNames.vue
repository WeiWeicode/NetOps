<script setup lang="ts">
/**
 * 網通知識 › IP 對照表(docs/API.md §11;IMPL-PLAN AC3,ARCHITECTURE D45,AD-VIZ-PLAN §4):
 *   IP / 網段 → 工號、使用者姓名、部門代號、部門、設備、來源、SmartIT 最後回報;
 *   查詢、匯出、下載範本、SmartIT 狀態與待確認檢視:netops.ip-name.read(選單 netops.ip-name-page.read,只給網管);
 *   新增 / 修改 / 刪除 / 匯入 / SmartIT 立即比對與確認:按鈕 netops.ip-name-page.write。
 *   匯入預設為合併(檔案沒有的不刪除,留白欄位不變更),「整份取代」為進階選項。
 *   姓名、電腦名稱、部門是個資:一律純文字顯示(不用 v-html),不放進網址、不存瀏覽器。
 */
import { computed, onMounted, reactive, ref, shallowRef, watch } from 'vue';
import { ApiError, can, describeError } from '@/api/gateway';
import { fmtNum, fmtTime } from '@/api/format';
import {
  DEVICE_TYPES,
  IMPORT_MAX_BYTES,
  IP_NAME_LIMITS,
  importFormatOf,
  ipNames,
  toBase64,
  type ImportChange,
  type ImportField,
  type ImportPreview,
  type IpNameBody,
  type IpNameEntry,
  type IpNameSource,
  type SmartItPending,
  type SmartItStatus,
} from '@/api/ipNames';
import { UI } from '@/api/perms';
import { codeFieldError, ipFieldError, isLastSeenStale } from '@/composables/ipNameForm';
import { usePolling } from '@/composables/usePolling';
import { useSegmentLookup } from '@/composables/useSegmentPairing';
import SmartItPendingModal from '@/components/SmartItPendingModal.vue';
import { confirm, toast } from '@/ui';

const PAGE_SIZE = 50;
const canWrite = computed(() => can(UI.ipNameWrite));
const segLookup = useSegmentLookup();

const SOURCE_META: Record<IpNameSource, { label: string; tone: string }> = {
  manual: { label: '人工', tone: 'neutral' },
  import: { label: '檔案匯入', tone: 'info' },
  smartit: { label: 'SmartIT', tone: 'success' },
};

const FIELD_LABELS: Record<ImportField, string> = {
  ip: 'IP / 網段',
  employeeId: '工號',
  name: '使用者姓名',
  deptCode: '部門代號',
  department: '部門',
  device: '設備名稱',
  deviceType: '設備類型',
  note: '備註',
};

// ---------- 清單 ----------
const q = ref('');
const rows = shallowRef<IpNameEntry[]>([]);
const total = ref(0);
const page = ref(1);
const loading = ref(false);
const error = ref<unknown>(null);
let seq = 0;

async function load(p = page.value) {
  const my = ++seq;
  loading.value = true;
  try {
    const r = await ipNames.list(q.value, p, PAGE_SIZE);
    if (my !== seq) return;
    rows.value = r.items;
    total.value = r.total;
    page.value = r.page;
    error.value = null;
  } catch (e) {
    if (my === seq) error.value = e;
  } finally {
    if (my === seq) loading.value = false;
  }
}
let debounce: ReturnType<typeof setTimeout> | undefined;
function onSearch() {
  clearTimeout(debounce);
  debounce = setTimeout(() => void load(1), 300);
}

// ---------- SmartIT 狀態與待確認 ----------
const smartItStatus = shallowRef<SmartItStatus | null>(null);
const smartItComparing = ref(false);
const smartItModalOpen = ref(false);
const smartItPendingData = shallowRef<SmartItPending | null>(null);
const smartItPendingLoading = ref(false);
const smartItPollFailed = ref(false);
let wasRunning = false;
let smartItPollErrors = 0;

const smartItPendingCount = computed(() => {
  const p = smartItStatus.value?.pending;
  return p ? p.counts.added + p.counts.changed : 0;
});
const smartItOptionalCount = computed(() => {
  const p = smartItStatus.value?.pending;
  return p ? (p.counts.optional ?? 0) : 0;
});
const smartItPendingTitle = computed(() => {
  const n = smartItPendingCount.value;
  const opt = smartItOptionalCount.value;
  if (n > 0 && opt > 0) return `SmartIT 有 ${fmtNum(n)} 筆差異待確認(可選 ${fmtNum(opt)})`;
  if (n > 0) return `SmartIT 有 ${fmtNum(n)} 筆差異待確認`;
  if (opt > 0) return `SmartIT 有 0 筆差異待確認(可選 ${fmtNum(opt)})`;
  return 'SmartIT 待確認差異';
});

const smartItPoller = usePolling(
  () => ipNames.smartItStatus(),
  (r) => {
    if (r instanceof Error) {
      smartItPollErrors++;
      if (smartItPollErrors < 3) return true;
      wasRunning = false;
      smartItPollFailed.value = true;
      if (smartItStatus.value) smartItStatus.value = { ...smartItStatus.value, running: false };
      toast.warning('無法取得比對狀態,請重新整理');
      return false;
    }
    smartItPollErrors = 0;
    smartItPollFailed.value = false;
    const prevRunning = wasRunning;
    smartItStatus.value = r;
    wasRunning = r.running;
    if (prevRunning && !r.running) {
      void load();
      if (r.lastError) {
        toast.warning('SmartIT 比對失敗', r.lastError.message);
      } else if (r.pending) {
        const n = r.pending.counts.added + r.pending.counts.changed;
        const opt = r.pending.counts.optional ?? 0;
        toast.info(
          'SmartIT 比對完成',
          opt > 0 ? `有 ${fmtNum(n)} 筆差異待確認、可選 ${fmtNum(opt)} 筆` : `有 ${fmtNum(n)} 筆差異待確認`,
        );
      } else {
        toast.success('SmartIT 比對完成', '對照表與 SmartIT 一致');
      }
    }
    return r.running;
  },
  2000,
);

async function loadSmartItStatus() {
  try {
    const r = await ipNames.smartItStatus();
    smartItPollErrors = 0;
    smartItPollFailed.value = false;
    smartItStatus.value = r;
    wasRunning = r.running;
    if (r.running) void smartItPoller.run();
  } catch {
    // 狀態讀取失敗時不阻擋對照表主功能
  }
}

async function triggerSmartItCompare() {
  if (!canWrite.value || !smartItStatus.value?.enabled) return;
  smartItComparing.value = true;
  smartItPollErrors = 0;
  smartItPollFailed.value = false;
  try {
    const r = await ipNames.smartItCompare();
    smartItStatus.value = r;
    wasRunning = r.running;
    if (r.running) {
      toast.info('已開始 SmartIT 比對', '完成後會自動更新差異清單');
      void smartItPoller.run();
    } else {
      await load();
    }
  } catch (e) {
    if (e instanceof ApiError && e.code === 'NETOPS_SMARTIT_TOO_SOON') {
      toast.warning('請稍後再試', e.message);
    } else if (e instanceof ApiError && e.code === 'NETOPS_SMARTIT_DISABLED') {
      if (smartItStatus.value) smartItStatus.value = { ...smartItStatus.value, enabled: false };
      toast.warning('SmartIT 比對未啟用', e.message);
    } else {
      toast.fromError(e, '無法觸發 SmartIT 比對');
    }
  } finally {
    smartItComparing.value = false;
  }
}

async function openSmartItPending() {
  smartItModalOpen.value = true;
  smartItPendingLoading.value = true;
  smartItPendingData.value = null;
  try {
    smartItPendingData.value = await ipNames.smartItPending();
  } catch (e) {
    smartItModalOpen.value = false;
    toast.fromError(e, '無法載入 SmartIT 待確認差異');
    void loadSmartItStatus();
  } finally {
    smartItPendingLoading.value = false;
  }
}

async function onSmartItConfirmed() {
  smartItPendingData.value = null;
  await Promise.all([load(), loadSmartItStatus()]);
}

async function onSmartItDiscarded() {
  smartItPendingData.value = null;
  await loadSmartItStatus();
}

function onSmartItStale() {
  void loadSmartItStatus();
}

onMounted(() => {
  void load(1);
  void loadSmartItStatus();
});

const COLUMNS = [
  { key: 'ip', label: 'IP / 網段', mono: true, width: '160px' },
  { key: 'segment', label: '網段' },
  { key: 'employeeId', label: '工號', mono: true, width: '110px' },
  { key: 'name', label: '使用者姓名' },
  { key: 'deptCode', label: '部門代號', mono: true, width: '100px' },
  { key: 'department', label: '部門' },
  { key: 'device', label: '設備' },
  { key: 'source', label: '來源', width: '140px' },
  { key: 'note', label: '備註', hideSm: true },
  { key: 'updatedAt', label: '最後修改', hideSm: true, width: '160px' },
  { key: 'actions', label: '', align: 'right' as const, width: '96px' },
];
const columns = computed(() =>
  COLUMNS.filter((c) => (c.key !== 'actions' || canWrite.value) && (c.key !== 'segment' || segLookup.available)),
);
const asEntry = (r: unknown) => r as IpNameEntry;
const typeTone: Record<string, string> = { 筆電: 'info', 桌機: 'primary', 伺服器: 'warning', 印表機: 'neutral', 網路設備: 'success', 其他: 'neutral' };

function sourceTitle(e: IpNameEntry): string {
  const base = SOURCE_META[e.source]?.label ?? e.source;
  if (!e.lastSeenAt) return base;
  return `${base} · SmartIT 最後回報 ${fmtTime(e.lastSeenAt)}`;
}

// ---------- 單筆新增 / 修改 ----------
const EMPTY: IpNameBody = { ip: '', employeeId: '', name: '', deptCode: '', department: '', device: '', deviceType: '', note: '' };
const dialog = reactive({ open: false, id: '', saving: false, touched: false, ...EMPTY });
const deviceOptions = DEVICE_TYPES.map((t) => ({ label: t, value: t }));
const ipError = computed(() => (dialog.touched ? ipFieldError(dialog.ip) : ''));
const employeeIdError = computed(() => (dialog.touched ? codeFieldError(dialog.employeeId, '工號', IP_NAME_LIMITS.employeeId) : ''));
const deptCodeError = computed(() => (dialog.touched ? codeFieldError(dialog.deptCode, '部門代號', IP_NAME_LIMITS.deptCode) : ''));
const whoError = computed(() =>
  dialog.touched && !dialog.employeeId.trim() && !dialog.name.trim() && !dialog.department.trim() && !dialog.device.trim()
    ? '工號、使用者姓名、部門、設備名稱至少填一項'
    : '',
);

function openDialog(e?: IpNameEntry) {
  Object.assign(dialog, {
    open: true,
    id: e?.id ?? '',
    saving: false,
    touched: false,
    ...EMPTY,
    ...(e
      ? {
          ip: e.ip,
          employeeId: e.employeeId ?? '',
          name: e.name,
          deptCode: e.deptCode ?? '',
          department: e.department,
          device: e.device,
          deviceType: e.deviceType,
          note: e.note,
        }
      : {}),
  });
}
async function save() {
  dialog.touched = true;
  const err = ipFieldError(dialog.ip) || employeeIdError.value || deptCodeError.value || whoError.value;
  if (err) return toast.warning(err);
  dialog.saving = true;
  const body: IpNameBody = {
    ip: dialog.ip.trim(),
    employeeId: dialog.employeeId.trim().toUpperCase(),
    name: dialog.name.trim(),
    deptCode: dialog.deptCode.trim(),
    department: dialog.department.trim(),
    device: dialog.device.trim(),
    deviceType: dialog.deviceType,
    note: dialog.note.trim(),
  };
  try {
    const r = dialog.id ? await ipNames.update(dialog.id, body) : await ipNames.create(body);
    toast.success(dialog.id ? '已修改對照' : '已新增對照', r.ip);
    dialog.open = false;
    await load();
    void loadSmartItStatus();
  } catch (e) {
    toast.fromError(e, '儲存失敗');
  } finally {
    dialog.saving = false;
  }
}
async function remove(e: IpNameEntry) {
  const ok = await confirm({ title: `刪除 ${e.ip} 的對照?`, message: '刪除後 PA 畫面不再顯示這個 IP 的名稱;不記歷史,無法復原。', confirmText: '刪除', tone: 'danger' });
  if (!ok) return;
  try {
    await ipNames.remove(e.id);
    toast.success('已刪除對照', e.ip);
    await load(rows.value.length === 1 && page.value > 1 ? page.value - 1 : page.value);
    void loadSmartItStatus();
  } catch (err) {
    toast.fromError(err, '刪除失敗');
  }
}

// ---------- 匯出 / 範本 ----------
const busy = ref('');
async function fileAction(kind: 'export' | 'template', format: 'xlsx' | 'csv') {
  busy.value = `${kind}-${format}`;
  try {
    await (kind === 'export' ? ipNames.exportFile(format) : ipNames.template(format));
  } catch (e) {
    toast.fromError(e, '下載失敗');
  } finally {
    busy.value = '';
  }
}

// ---------- 匯入(預設合併;整份取代為進階選項) ----------
const fileInput = ref<HTMLInputElement | null>(null);
const importReplace = ref(false);
const preview = shallowRef<ImportPreview | null>(null);
const previewOpen = ref(false);
const uploading = ref(false);
const confirming = ref(false);
const view = ref<'added' | 'changed' | 'removed' | 'errors'>('added');

async function onFile(ev: Event) {
  const input = ev.target as HTMLInputElement;
  const file = input.files?.[0];
  input.value = '';
  if (!file) return;
  const format = importFormatOf(file.name);
  if (!format) return toast.warning('只接受 Excel(.xlsx)或 CSV 檔', '請用頁面提供的範本');
  if (file.size > IMPORT_MAX_BYTES) return toast.warning(`檔案超過 ${IMPORT_MAX_BYTES / 1024 / 1024} MB`);
  uploading.value = true;
  const mode = importReplace.value ? 'replace' : 'merge';
  try {
    const p = await ipNames.preview(file.name, format, toBase64(await file.arrayBuffer()), mode);
    preview.value = p;
    view.value = p.counts.added ? 'added' : p.counts.changed ? 'changed' : p.counts.removed ? 'removed' : p.errors.length ? 'errors' : 'added';
    previewOpen.value = true;
  } catch (e) {
    if (e instanceof ApiError && e.code === 'NETOPS_IP_NAME_IMPORT_INVALID') {
      toast.error('無法讀取檔案', `${e.message}(可改用「合併」模式匯入)`);
    } else {
      toast.fromError(e, '無法讀取檔案');
    }
  } finally {
    uploading.value = false;
  }
}
const hasChanges = computed(() => {
  const c = preview.value?.counts;
  return !!c && c.added + c.changed + c.removed > 0;
});
const missingEmpOrDeptText = computed(() => {
  const f = preview.value?.fields;
  if (!f || !f.length) return '';
  const missing: string[] = [];
  if (!f.includes('employeeId')) missing.push('工號');
  if (!f.includes('deptCode')) missing.push('部門代號');
  if (!missing.length) return '';
  const joined = missing.join('、');
  return `此檔案沒有「${joined}」欄,${joined}不會變更。`;
});
const isReplacePreview = computed(() => preview.value?.mode === 'replace');

async function confirmImport() {
  const p = preview.value;
  if (!p) return;
  if (p.counts.removed) {
    const ok = await confirm({
      title: `確定刪除 ${fmtNum(p.counts.removed)} 筆對照?`,
      message: '整份取代模式會刪除檔案裡沒有的 IP,無法復原。',
      confirmText: '確定匯入',
      tone: 'danger',
    });
    if (!ok) return;
  }
  confirming.value = true;
  try {
    const r = await ipNames.confirm(p.id);
    const summary =
      r.removed > 0
        ? `新增 ${r.added}、覆蓋 ${r.changed}、刪除 ${r.removed},共 ${r.total} 筆`
        : `新增 ${r.added}、覆蓋 ${r.changed},共 ${r.total} 筆`;
    toast.success('已匯入對照表', summary);
    preview.value = null;
    previewOpen.value = false;
    importReplace.value = false;
    await load(1);
    void loadSmartItStatus();
  } catch (e) {
    toast.fromError(e, '匯入失敗');
  } finally {
    confirming.value = false;
  }
}
/** 關閉預覽(取消、Esc、右上角關閉;沒確認):丟棄伺服器上的預覽並恢復預設合併模式 */
watch(previewOpen, (open) => {
  if (open) return;
  importReplace.value = false;
  if (!preview.value) return;
  const id = preview.value.id;
  preview.value = null;
  void ipNames.discard(id).catch(() => {});
});
const viewOptions = computed(() => {
  const p = preview.value;
  if (!p) return [];
  const c = p.counts;
  const opts = [
    { label: `新增 ${fmtNum(c.added)}`, value: 'added' },
    { label: `會覆蓋 ${fmtNum(c.changed)}`, value: 'changed' },
  ];
  if (p.mode === 'replace' || c.removed > 0) {
    opts.push({ label: `刪除 ${fmtNum(c.removed)}`, value: 'removed' });
  }
  opts.push({ label: `有問題 ${fmtNum(p.errors.length)}`, value: 'errors' });
  return opts;
});
const viewCount = computed(() => {
  const p = preview.value;
  if (!p) return 0;
  return view.value === 'errors' ? p.errors.length : p.counts[view.value];
});
const listed = computed(() => {
  const p = preview.value;
  if (!p) return 0;
  return view.value === 'errors' ? p.errors.length : view.value === 'changed' ? p.diff.changed.length : p.diff[view.value].length;
});
const who = (e: IpNameEntry) =>
  [e.employeeId, e.name, [e.deptCode, e.department].filter(Boolean).join(' '), [e.device, e.deviceType].filter(Boolean).join(' ')].filter(Boolean).join(' · ') || '—';

function importFieldDiffs(c: ImportChange) {
  const keys = c.fields?.length ? c.fields : (['employeeId', 'name', 'deptCode', 'department', 'device', 'deviceType', 'note'] as ImportField[]).filter((k) => c.before[k] !== c.after[k]);
  return keys.map((f) => ({
    key: f,
    label: FIELD_LABELS[f] ?? f,
    before: c.before[f] || '(空白)',
    after: c.after[f] || '(空白)',
  }));
}
</script>

<template>
  <div class="stack" style="--gap: 16px">
    <GCard padding="sm">
      <div class="toolbar">
        <GInput v-model="q" icon="search" placeholder="IP、工號、姓名、部門代號、部門、設備、備註" clearable class="grow" aria-label="搜尋對照表" @update:model-value="onSearch" />
        <div class="actions">
          <GButton v-if="canWrite" variant="primary" icon="plus" @click="openDialog()">新增</GButton>
          <GButton v-if="canWrite" icon="upload" :loading="uploading" @click="fileInput?.click()">匯入檔案</GButton>
          <GButton icon="download" :loading="busy === 'export-xlsx'" @click="fileAction('export', 'xlsx')">匯出 Excel</GButton>
          <GButton variant="ghost" icon="file-down" :loading="busy === 'export-csv'" @click="fileAction('export', 'csv')">CSV</GButton>
        </div>
        <input ref="fileInput" type="file" accept=".xlsx,.csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet,text/csv" class="sr-only" tabindex="-1" aria-hidden="true" @change="onFile" />
      </div>
    </GCard>

    <GCard v-if="smartItStatus" padding="sm">
      <div class="smartit-bar">
        <div class="smartit-info">
          <span class="smartit-title">
            <strong>SmartIT 自動比對</strong>
            <GBadge v-if="!smartItStatus.enabled" tone="neutral">未啟用</GBadge>
            <GBadge v-else-if="smartItStatus.running" tone="info">比對中…</GBadge>
            <GBadge v-else-if="smartItStatus.lastError" tone="danger">上次比對失敗</GBadge>
            <GBadge v-else tone="success">已啟用</GBadge>
          </span>
          <span v-if="smartItStatus.enabled" class="small muted smartit-meta">
            <span>最後成功比對:{{ smartItStatus.lastSuccessAt ? fmtTime(smartItStatus.lastSuccessAt) : '尚未比對' }}</span>
            <span v-if="smartItStatus.nextRunAt">下次排程:{{ fmtTime(smartItStatus.nextRunAt) }}</span>
            <span v-else-if="smartItStatus.scheduleAt">排程:每日 {{ smartItStatus.scheduleAt }}</span>
            <span v-if="smartItStatus.lastResult?.counts.touched">僅更新最後回報時間 {{ fmtNum(smartItStatus.lastResult.counts.touched) }} 筆(不需確認)</span>
          </span>
          <span v-else class="small muted">主機尚未設定 SmartIT 資料庫連線,不影響對照表手動維護與檔案匯入。</span>
        </div>
        <div class="smartit-actions">
          <GButton
            v-if="canWrite && smartItStatus.enabled"
            size="sm"
            icon="refresh"
            :loading="smartItComparing || smartItStatus.running"
            @click="triggerSmartItCompare"
          >
            立即比對
          </GButton>
        </div>
      </div>

      <GAlert v-if="smartItPollFailed" tone="warning" class="mt-sm">
        無法取得比對狀態,請重新整理
      </GAlert>

      <GAlert v-if="smartItStatus.enabled && smartItStatus.lastError" tone="danger" class="mt-sm">
        {{ smartItStatus.lastError.message }}({{ fmtTime(smartItStatus.lastError.at) }})
      </GAlert>

      <GAlert
        v-if="smartItStatus.pending"
        tone="warning"
        :title="smartItPendingTitle"
        class="mt-sm"
      >
        <div class="pending-banner">
          <p class="note small">
            新增 {{ fmtNum(smartItStatus.pending.counts.added) }} 筆、會覆蓋 {{ fmtNum(smartItStatus.pending.counts.changed) }} 筆<template v-if="smartItOptionalCount > 0">、可選 {{ fmtNum(smartItOptionalCount) }} 筆</template>、警告 {{ fmtNum(smartItStatus.pending.counts.warnings) }} 筆。
            <span v-if="smartItStatus.pending.stale" class="c-danger">對照表已變更,請重新比對。</span>
          </p>
          <GButton size="sm" variant="primary" icon="eye" @click="openSmartItPending">檢視差異</GButton>
        </div>
      </GAlert>
    </GCard>

    <GAlert v-if="canWrite" tone="info" title="匯入方式(預設為合併)">
      <p class="note">
        下載範本填好後匯入:第一列是欄名,兩列範例會自動略過;設備類型可選 {{ DEVICE_TYPES.join('、') }}。預設為<strong>合併</strong>(檔案裡的 IP 新增或覆蓋,檔案沒有的不刪除);<strong>留白的欄位不會變更;要清除請在表格中編輯</strong>。先顯示差異,確認後才寫入。網段重疊時範圍最小的優先。
      </p>
      <div class="tpl">
        <GButton size="sm" icon="file-text" :loading="busy === 'template-xlsx'" @click="fileAction('template', 'xlsx')">下載 Excel 範本</GButton>
        <GButton size="sm" variant="ghost" icon="file-text" :loading="busy === 'template-csv'" @click="fileAction('template', 'csv')">CSV 範本</GButton>
        <GCheckbox v-model="importReplace" label="整份取代(進階:檔案沒有的列會被刪除)" tone="danger" class="replace-opt" />
      </div>
      <p v-if="importReplace" class="small c-danger mt-xs note">已勾選「整份取代」:檔案沒有的列會被刪除,請於預覽仔細確認。</p>
    </GAlert>

    <GCard padding="none" title="IP 對照表" icon="users" :subtitle="`共 ${fmtNum(total)} 筆 · PA / AD 畫面會依對照表顯示名稱`">
      <GAlert v-if="error" tone="danger" class="pad">{{ describeError(error) }}</GAlert>
      <GTable
        v-model:page="page"
        :loading="loading && !rows.length"
        :rows="rows"
        :total="total"
        :page-size="PAGE_SIZE"
        row-key="id"
        dense
        :columns="columns"
        :empty-title="q ? '沒有符合的對照' : '對照表還沒有資料'"
        :empty-description="q ? '換個關鍵字試試' : canWrite ? '可以單筆新增,或下載範本填好後匯入' : ''"
        @update:page="(p) => load(p)"
      >
        <template #cell-segment="{ row }">
          <GBadge v-if="segLookup.segmentOf(asEntry(row).ip)" tone="info">{{ segLookup.segmentOf(asEntry(row).ip)!.label }}</GBadge>
          <span v-else class="faint">—</span>
        </template>
        <template #cell-employeeId="{ row }">
          <span class="mono">{{ asEntry(row).employeeId || '—' }}</span>
        </template>
        <template #cell-name="{ row }">
          <span>{{ asEntry(row).name || '—' }}</span>
        </template>
        <template #cell-deptCode="{ row }">
          <span class="mono">{{ asEntry(row).deptCode || '—' }}</span>
        </template>
        <template #cell-department="{ row }">
          <span>{{ asEntry(row).department || '—' }}</span>
        </template>
        <template #cell-device="{ row }">
          <span class="device">
            <span>{{ asEntry(row).device || '—' }}</span>
            <GBadge v-if="asEntry(row).deviceType" :tone="typeTone[asEntry(row).deviceType] ?? 'neutral'">{{ asEntry(row).deviceType }}</GBadge>
          </span>
        </template>
        <template #cell-source="{ row }">
          <span class="device" :title="sourceTitle(asEntry(row))">
            <GBadge :tone="SOURCE_META[asEntry(row).source]?.tone ?? 'neutral'">{{ SOURCE_META[asEntry(row).source]?.label ?? asEntry(row).source }}</GBadge>
            <GBadge v-if="isLastSeenStale(asEntry(row).lastSeenAt)" tone="warning">可能過期</GBadge>
          </span>
        </template>
        <template #cell-note="{ row }">
          <span class="small muted clamp" :title="asEntry(row).note">{{ asEntry(row).note || '' }}</span>
        </template>
        <template #cell-updatedAt="{ row }">
          <span class="small faint nowrap" :title="asEntry(row).updatedBy">{{ fmtTime(asEntry(row).updatedAt) }}</span>
        </template>
        <template #cell-actions="{ row }">
          <span class="row-actions">
            <GButton size="sm" variant="ghost" icon="edit" :aria-label="`修改 ${asEntry(row).ip}`" @click="openDialog(asEntry(row))" />
            <GButton size="sm" variant="ghost" icon="trash" :aria-label="`刪除 ${asEntry(row).ip}`" @click="remove(asEntry(row))" />
          </span>
        </template>
      </GTable>
    </GCard>

    <GModal v-model:open="dialog.open" :title="dialog.id ? '修改對照' : '新增對照'" icon="edit" width="660px" :persistent="dialog.saving">
      <form class="stack form" style="--gap: 12px" @submit.prevent="save">
        <GInput v-model="dialog.ip" label="IP 或網段" placeholder="10.10.1.5 或 10.10.1.0/24" required :error="ipError" hint="網段重疊時範圍最小的優先" @blur="dialog.touched = true" />
        <div class="grid2">
          <GInput
            v-model="dialog.employeeId"
            label="工號"
            placeholder="例 S101027、GV112001"
            hint="1–2 個英文字母 + 6 位數字(例 S101027、GV112001)"
            :error="employeeIdError"
            @blur="dialog.touched = true"
          />
          <GInput v-model="dialog.name" label="使用者姓名" :hint="`最多 ${IP_NAME_LIMITS.name} 字`" :error="whoError" />
          <GInput
            v-model="dialog.deptCode"
            label="部門代號"
            placeholder="例 S1710"
            :hint="`最多 ${IP_NAME_LIMITS.deptCode} 字`"
            :error="deptCodeError"
            @blur="dialog.touched = true"
          />
          <GInput v-model="dialog.department" label="部門" :hint="`最多 ${IP_NAME_LIMITS.department} 字`" />
          <GInput v-model="dialog.device" label="設備名稱" placeholder="例 IT-NB-001" :hint="`最多 ${IP_NAME_LIMITS.device} 字`" />
          <GSelect v-model="dialog.deviceType" label="設備類型" :options="deviceOptions" placeholder="不指定" />
        </div>
        <GTextarea v-model="dialog.note" label="備註" :rows="2" :hint="`最多 ${IP_NAME_LIMITS.note} 字`" />
        <button type="submit" hidden />
      </form>
      <template #footer>
        <GButton :disabled="dialog.saving" @click="dialog.open = false">取消</GButton>
        <GButton variant="primary" icon="save" :loading="dialog.saving" @click="save">儲存</GButton>
      </template>
    </GModal>

    <GModal
      v-model:open="previewOpen"
      :title="isReplacePreview ? '匯入預覽(整份取代)' : '匯入預覽(合併)'"
      :subtitle="preview?.fileName"
      icon="upload"
      width="880px"
      :persistent="confirming"
    >
      <div v-if="preview" class="stack" style="--gap: 12px">
        <div class="stats" :class="{ 'stats-4': !isReplacePreview && !preview.counts.removed }" role="list" aria-label="匯入差異">
          <div role="listitem" class="stat"><span class="num big c-success">{{ fmtNum(preview.counts.added) }}</span><span class="small muted">新增</span></div>
          <div role="listitem" class="stat"><span class="num big c-primary">{{ fmtNum(preview.counts.changed) }}</span><span class="small muted">會覆蓋</span></div>
          <div v-if="isReplacePreview || preview.counts.removed" role="listitem" class="stat"><span class="num big c-danger">{{ fmtNum(preview.counts.removed) }}</span><span class="small muted">刪除</span></div>
          <div role="listitem" class="stat"><span class="num big">{{ fmtNum(preview.counts.unchanged) }}</span><span class="small muted">不變</span></div>
          <div role="listitem" class="stat"><span class="num big c-warning">{{ fmtNum(preview.errors.length) }}</span><span class="small muted">有問題(不匯入)</span></div>
        </div>
        <p class="small muted note">
          檔案共 {{ fmtNum(preview.total) }} 筆有效資料{{ preview.skipped ? `,已略過 ${preview.skipped} 列範例` : '' }}。留白的欄位不會變更;要清除請在表格中編輯。預覽保留到 {{ fmtTime(preview.expiresAt) }}。
        </p>
        <GAlert v-if="missingEmpOrDeptText" tone="info">{{ missingEmpOrDeptText }}</GAlert>
        <GAlert v-if="preview.counts.removed" tone="warning">整份取代模式:檔案裡沒有的 {{ fmtNum(preview.counts.removed) }} 筆會被刪除,無法復原;若不需刪除請取消並改用「合併」模式。</GAlert>
        <GAlert v-if="!hasChanges && !preview.errors.length" tone="info">檔案內容和目前的對照表相同,不需要匯入。</GAlert>
        <GSegmented v-model="view" :options="viewOptions" size="sm" />
        <div class="diff" tabindex="0" :aria-label="`${viewOptions.find((o) => o.value === view)?.label} 清單`">
          <p v-if="!viewCount" class="small muted empty">沒有項目</p>
          <ul v-else-if="view === 'errors'" class="list">
            <li v-for="e in preview.errors" :key="`${e.row}`">
              <span class="small num faint">第 {{ e.row }} 列</span>
              <span class="mono small">{{ e.ip || '(空白)' }}</span>
              <span class="small c-danger">{{ e.message }}</span>
            </li>
          </ul>
          <ul v-else-if="view === 'changed'" class="list">
            <li v-for="c in preview.diff.changed" :key="c.after.ip" class="change-item">
              <div class="change-head">
                <span class="mono small ip">{{ c.after.ip }}</span>
                <GBadge v-if="c.before.source === 'manual'" tone="warning">覆蓋人工建立</GBadge>
              </div>
              <div class="change-fields">
                <span v-for="f in importFieldDiffs(c)" :key="f.key" class="field-chip small">
                  <span class="muted">{{ f.label }}:</span>
                  <span class="muted strike">{{ f.before }}</span>
                  <span aria-hidden="true">→</span>
                  <span>{{ f.after }}</span>
                </span>
              </div>
            </li>
          </ul>
          <ul v-else class="list">
            <li v-for="e in preview.diff[view]" :key="e.ip">
              <span class="mono small ip">{{ e.ip }}</span>
              <span class="small" :class="{ 'muted strike': view === 'removed' }">{{ who(e) }}</span>
            </li>
          </ul>
          <p v-if="listed < viewCount" class="small faint more">只列出前 {{ fmtNum(listed) }} 筆,共 {{ fmtNum(viewCount) }} 筆</p>
        </div>
      </div>
      <template #footer>
        <GButton :disabled="confirming" @click="previewOpen = false">取消</GButton>
        <GButton :variant="preview?.counts.removed ? 'danger' : 'primary'" icon="check" :loading="confirming" :disabled="!hasChanges" @click="confirmImport">確認匯入</GButton>
      </template>
    </GModal>

    <SmartItPendingModal
      v-model:open="smartItModalOpen"
      :pending="smartItPendingData"
      :loading="smartItPendingLoading"
      :can-write="canWrite"
      @confirmed="onSmartItConfirmed"
      @discarded="onSmartItDiscarded"
      @stale="onSmartItStale"
    />
  </div>
</template>

<style scoped>
.toolbar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 10px 12px;
}
.grow {
  flex: 1 1 260px;
  min-width: 0;
}
.actions,
.tpl {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px 12px;
}
.tpl {
  margin-top: 8px;
}
.replace-opt {
  margin-left: auto;
}
.note {
  margin: 0;
}
.mt-sm {
  margin-top: 10px;
}
.mt-xs {
  margin-top: 6px;
}
.pad {
  margin: 0 var(--space-4) var(--space-3);
}
.smartit-bar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px 12px;
}
.smartit-info {
  display: flex;
  flex-direction: column;
  gap: 4px;
  min-width: 0;
}
.smartit-title {
  display: inline-flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}
.smartit-meta {
  display: flex;
  flex-wrap: wrap;
  gap: 4px 14px;
}
.smartit-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}
.pending-banner {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px 12px;
}
.device {
  display: inline-flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px 6px;
}
.clamp {
  display: -webkit-box;
  -webkit-line-clamp: 2;
  line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
}
.row-actions {
  display: inline-flex;
  gap: 2px;
}
.grid2 {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 12px;
}
.stats {
  display: grid;
  grid-template-columns: repeat(5, minmax(0, 1fr));
  gap: 8px;
}
.stats-4 {
  grid-template-columns: repeat(4, minmax(0, 1fr));
}
.stat {
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding: 10px 12px;
  border: 1px solid var(--glass-border-2);
  border-radius: 10px;
  background: var(--glass-soft);
}
.big {
  font-size: 22px;
  font-weight: 700;
  line-height: 1.1;
}
.c-success {
  color: var(--c-success);
}
.c-primary {
  color: var(--c-primary-text);
}
.c-warning {
  color: var(--c-warning);
}
.diff {
  max-height: 46vh;
  overflow: auto;
  border: 1px solid var(--glass-border-2);
  border-radius: 10px;
  padding: 4px 0;
}
.diff:focus-visible {
  outline: 2px solid var(--c-primary);
  outline-offset: 2px;
}
.list {
  list-style: none;
  margin: 0;
  padding: 0;
}
.list li {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 4px 10px;
  padding: 6px 12px;
  border-bottom: 1px solid var(--glass-border-2);
}
.list li:last-child {
  border-bottom: 0;
}
.change-item {
  flex-direction: column;
  align-items: flex-start !important;
  gap: 4px !important;
}
.change-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}
.change-fields {
  display: flex;
  flex-wrap: wrap;
  gap: 4px 12px;
}
.field-chip {
  display: inline-flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 4px;
}
.ip {
  min-width: 9.5em;
}
.strike {
  text-decoration: line-through;
}
.empty,
.more {
  margin: 0;
  padding: 10px 12px;
}
.sr-only {
  position: absolute;
  width: 1px;
  height: 1px;
  overflow: hidden;
  clip: rect(0, 0, 0, 0);
  white-space: nowrap;
}
@media (max-width: 760px) {
  .grid2 {
    grid-template-columns: 1fr;
  }
  .stats,
  .stats-4 {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
  .actions {
    width: 100%;
  }
  .actions > * {
    flex: 1 1 auto;
  }
  .replace-opt {
    margin-left: 0;
  }
}
</style>
