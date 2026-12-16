<script setup lang="ts">
/**
 * NAS 監控設定頁（NS-9；docs/NAS-SYSLOG-PLAN.md §4.4、§6.1、§6.3、GEMINI-PROMPT-NS9-ADDENDUM）：
 *   - 檢視權限：netops.nas-settings.read；編輯權限：按鈕節點 netops.nas-settings.edit（綁 netops.nas-settings.write）
 *   - 沒有編輯權限時全頁唯讀（disabled + 不顯示儲存按鈕）
 *   - 清單欄位不預填任何真實名單，並顯示 API 的 listStatus（已設定 / 未設定）與降級說明
 *   - 顯示並可切換 adCorrelationEnabled 與 fileLogSilentEnabled，說明文字取自 API ruleCatalog，不自行編寫結論
 *   - 儲存比對 version 樂觀鎖；遇 409 NETOPS_NAS_SETTINGS_VERSION_CONFLICT 顯示衝突警示與重新載入按鈕
 */
import { computed, onBeforeUnmount, onMounted, reactive, ref } from 'vue';
import { fmtTime } from '@/api/format';
import { ApiError, can, describeError } from '@/api/gateway';
import {
  NAS_RULE_STATUS_STYLE,
  nasApi,
  type NasConfig,
  type NasListKey,
  type NasSettingsResponse,
} from '@/api/nas';
import { API, UI } from '@/api/perms';
import { toast } from '@/ui';
import type { Column } from '@/ui/components/GTable.vue';

const loading = ref(false);
const saving = ref(false);
const error = ref('');
const conflictVersion = ref<number | null>(null);
const settings = ref<NasSettingsResponse | null>(null);

const canEdit = computed(() => can(UI.nasSettingsEdit) && can(API.nasSettingsWrite));

const form = reactive({
  sensitiveSharesText: '',
  adminAccountsText: '',
  serviceAccountsText: '',
  itAdminIpsText: '',
  allowedPackagesText: '',
  expectedBackupJobsText: '',
  ransomNotePatternsText: '',
  offHoursStart: '20',
  offHoursEnd: '7',
  holidaysText: '',
  maintenanceUntil: '',
  clockSkewSec: '120',
  adCorrelationEnabled: false,
  fileLogSilentEnabled: false,
  thresholds: {} as Record<string, string>,
});

const LIST_DEFS: { key: NasListKey; title: string; placeholder: string; textField: keyof typeof form }[] = [
  { key: 'sensitiveShares', title: '敏感共用資料夾', placeholder: '每行一個共用資料夾名稱（例：Finance-Test）', textField: 'sensitiveSharesText' },
  { key: 'adminAccounts', title: '管理員帳號', placeholder: '每行一個帳號（DOMAIN\\user 或本機帳號）', textField: 'adminAccountsText' },
  { key: 'serviceAccounts', title: '服務帳號白名單', placeholder: '每行一個備份 / 同步 / 排程帳號', textField: 'serviceAccountsText' },
  { key: 'itAdminIps', title: 'IT 管理 IP / CIDR', placeholder: '每行一筆 IPv4 或 CIDR（例：192.0.2.0/24）', textField: 'itAdminIpsText' },
  { key: 'allowedPackages', title: '允許安裝套件', placeholder: '每行一個套件名稱', textField: 'allowedPackagesText' },
  { key: 'expectedBackupJobs', title: '預期每日 Hyper Backup 工作', placeholder: '每行一個備份工作名稱', textField: 'expectedBackupJobsText' },
];

const historyCols: Column[] = [
  { key: 'version', label: '版本', width: '80px', mono: true },
  { key: 'updatedAt', label: '更新時間', mono: true },
  { key: 'updatedBy', label: '更新者' },
  { key: 'archivedAt', label: '備份時間', mono: true },
];

const adRuleInfo = computed(() => settings.value?.ruleCatalog.find((r) => r.code === 'NA-1') ?? null);
const nf7RuleInfo = computed(() => settings.value?.ruleCatalog.find((r) => r.code === 'NF-7') ?? null);
const thresholdKeys = computed(() => Object.keys(form.thresholds));

let ctl: AbortController | null = null;

function linesOf(text: string): string[] {
  return text
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function hydrate(res: NasSettingsResponse) {
  settings.value = res;
  const c = res.config;
  form.sensitiveSharesText = c.sensitiveShares.join('\n');
  form.adminAccountsText = c.adminAccounts.join('\n');
  form.serviceAccountsText = c.serviceAccounts.join('\n');
  form.itAdminIpsText = c.itAdminIps.join('\n');
  form.allowedPackagesText = c.allowedPackages.join('\n');
  form.expectedBackupJobsText = c.expectedBackupJobs.join('\n');
  form.ransomNotePatternsText = c.ransomNotePatterns.join('\n');
  form.offHoursStart = String(c.offHours.startHour);
  form.offHoursEnd = String(c.offHours.endHour);
  form.holidaysText = c.offHours.holidays.join('\n');
  form.maintenanceUntil = c.maintenanceUntil ?? '';
  form.clockSkewSec = String(c.clockSkewSec);
  form.adCorrelationEnabled = c.adCorrelationEnabled;
  form.fileLogSilentEnabled = c.fileLogSilentEnabled;
  const th: Record<string, string> = {};
  for (const [k, v] of Object.entries(c.thresholds)) th[k] = String(v);
  form.thresholds = th;
}

async function load() {
  ctl?.abort();
  ctl = new AbortController();
  loading.value = true;
  error.value = '';
  conflictVersion.value = null;
  try {
    const res = await nasApi.settings(ctl.signal);
    hydrate(res);
  } catch (e) {
    if ((e as Error)?.name === 'AbortError') return;
    error.value = describeError(e);
  } finally {
    loading.value = false;
  }
}

async function save() {
  if (!canEdit.value || !settings.value || saving.value) return;
  saving.value = true;
  error.value = '';
  conflictVersion.value = null;

  const thresholds: Record<string, number> = {};
  for (const [k, v] of Object.entries(form.thresholds)) {
    thresholds[k] = Number(v);
  }

  const payload: { version: number } & Partial<NasConfig> = {
    version: settings.value.version,
    sensitiveShares: linesOf(form.sensitiveSharesText),
    adminAccounts: linesOf(form.adminAccountsText),
    serviceAccounts: linesOf(form.serviceAccountsText),
    itAdminIps: linesOf(form.itAdminIpsText),
    allowedPackages: linesOf(form.allowedPackagesText),
    expectedBackupJobs: linesOf(form.expectedBackupJobsText),
    ransomNotePatterns: linesOf(form.ransomNotePatternsText),
    offHours: {
      startHour: Number(form.offHoursStart),
      endHour: Number(form.offHoursEnd),
      holidays: linesOf(form.holidaysText),
    },
    thresholds,
    maintenanceUntil: form.maintenanceUntil.trim() || null,
    clockSkewSec: Number(form.clockSkewSec),
    adCorrelationEnabled: form.adCorrelationEnabled,
    fileLogSilentEnabled: form.fileLogSilentEnabled,
  };

  try {
    const updated = await nasApi.updateSettings(payload);
    hydrate(updated);
    toast.success(`NAS 設定已儲存（版本 v${updated.version}）`);
  } catch (e) {
    if (e instanceof ApiError && (e.status === 409 || e.code === 'NETOPS_NAS_SETTINGS_VERSION_CONFLICT')) {
      const curVer = Number((e.details as { currentVersion?: number } | undefined)?.currentVersion);
      conflictVersion.value = Number.isFinite(curVer) ? curVer : settings.value.version + 1;
      error.value = describeError(e);
    } else {
      error.value = describeError(e);
    }
  } finally {
    saving.value = false;
  }
}

onMounted(() => void load());
onBeforeUnmount(() => ctl?.abort());
</script>

<template>
  <div class="nas-page">
    <div class="nas-toolbar">
      <div v-if="settings" class="nas-ver xs muted">
        <GBadge tone="info" mono>v{{ settings.version }}</GBadge>
        <span>來源：{{ settings.source }}</span>
        <span v-if="settings.updatedAt">最後修改：{{ fmtTime(settings.updatedAt) }}</span>
        <span v-if="settings.updatedBy">操作者：{{ settings.updatedBy.name }}（{{ settings.updatedBy.emp }}）</span>
      </div>
      <div class="spacer" />
      <GButton size="sm" variant="ghost" icon="refresh" :loading="loading" @click="load">重新載入</GButton>
      <GButton v-if="canEdit" size="sm" variant="primary" icon="save" :loading="saving" @click="save">儲存設定</GButton>
    </div>

    <GAlert v-if="!canEdit" tone="info">
      目前為唯讀檢視模式：缺少編輯權限（netops.nas-settings.edit），無法修改 NAS 設定。
    </GAlert>

    <GAlert v-if="conflictVersion !== null" tone="warning" title="設定版本衝突（409）">
      設定已被其他人員更新為 v{{ conflictVersion }}，請先重新載入最新設定再修改儲存。
      <GButton size="sm" variant="primary" icon="refresh" @click="load">重新載入最新設定</GButton>
    </GAlert>

    <GAlert v-else-if="error" tone="danger">{{ error }}</GAlert>

    <!-- 規則開關（B1 adCorrelationEnabled、B3 fileLogSilentEnabled；說明文字照 API ruleCatalog） -->
    <GCard title="進階偵測開關" icon="settings" subtitle="狀態與說明均依後端規則目錄即時呈現">
      <div class="switch-list">
        <div class="switch-row">
          <div class="switch-info">
            <div class="switch-head">
              <strong>AD 4625 / 4771 對應（adCorrelationEnabled）</strong>
              <GBadge
                v-if="adRuleInfo"
                :tone="NAS_RULE_STATUS_STYLE[adRuleInfo.effectiveStatus]?.tone ?? 'neutral'"
                :variant="NAS_RULE_STATUS_STYLE[adRuleInfo.effectiveStatus]?.variant ?? 'soft'"
              >
                {{ adRuleInfo.statusLabel }}
              </GBadge>
            </div>
            <p class="xs muted">{{ adRuleInfo?.missingSampleNote || '由後端規則目錄提供說明' }}</p>
          </div>
          <GSwitch v-model="form.adCorrelationEnabled" :disabled="!canEdit" aria-label="啟用 AD 對應" />
        </div>

        <div class="switch-row">
          <div class="switch-info">
            <div class="switch-head">
              <strong>NF-7 檔案日誌靜默偵測（fileLogSilentEnabled）</strong>
              <GBadge
                v-if="nf7RuleInfo"
                :tone="NAS_RULE_STATUS_STYLE[nf7RuleInfo.effectiveStatus]?.tone ?? 'neutral'"
                :variant="NAS_RULE_STATUS_STYLE[nf7RuleInfo.effectiveStatus]?.variant ?? 'soft'"
              >
                {{ nf7RuleInfo.statusLabel }}
              </GBadge>
            </div>
            <p class="xs muted">{{ nf7RuleInfo?.missingSampleNote || '由後端規則目錄提供說明' }}</p>
          </div>
          <GSwitch v-model="form.fileLogSilentEnabled" :disabled="!canEdit" aria-label="啟用 NF-7 偵測" />
        </div>
      </div>
    </GCard>

    <!-- 六類清單（NQ5：預設空白、依 API listStatus 標示已設定 / 未設定） -->
    <GCard title="監控與白名單清單（每行一筆）" icon="list" subtitle="未設定時對應規則依 NQ5 自動降級或不執行">
      <div class="list-grid">
        <label v-for="item in LIST_DEFS" :key="item.key" class="field">
          <div class="field-head">
            <span>{{ item.title }}</span>
            <GBadge
              v-if="settings?.listStatus[item.key]"
              :tone="settings.listStatus[item.key].configured ? 'success' : 'warning'"
            >
              {{ settings.listStatus[item.key].label }}（{{ settings.listStatus[item.key].count }}）
            </GBadge>
          </div>
          <GTextarea
            v-model="form[item.textField] as string"
            :rows="4"
            :disabled="!canEdit"
            :placeholder="item.placeholder"
          />
          <span v-if="settings?.listStatus[item.key]" class="xs muted">{{ settings.listStatus[item.key].degradedBehavior }}</span>
        </label>
      </div>
    </GCard>

    <!-- 非上班時段、維護與誤差容許 -->
    <GCard title="非上班時段、維護中開關與時間誤差" icon="clock">
      <div class="grid3">
        <label class="field">
          <span>平日非上班開始小時（0–23）</span>
          <GInput v-model="form.offHoursStart" type="number" :disabled="!canEdit" />
        </label>
        <label class="field">
          <span>平日非上班結束小時（0–23）</span>
          <GInput v-model="form.offHoursEnd" type="number" :disabled="!canEdit" />
        </label>
        <label class="field">
          <span>跨資料源時鐘誤差容許秒數（0–600）</span>
          <GInput v-model="form.clockSkewSec" type="number" :disabled="!canEdit" />
        </label>
      </div>
      <div class="grid2" style="margin-top: 10px">
        <label class="field">
          <span>維護中截止時間（ISO 8601 含時區，留空為關閉）</span>
          <GInput v-model="form.maintenanceUntil" :disabled="!canEdit" placeholder="例：2026-12-16T23:00:00+08:00" />
        </label>
        <label class="field">
          <span>國定假日（YYYY-MM-DD，每行一天）</span>
          <GTextarea v-model="form.holidaysText" :rows="3" :disabled="!canEdit" placeholder="2026-12-25" />
        </label>
      </div>
    </GCard>

    <!-- 規則門檻 -->
    <GCard title="偵測規則門檻覆寫" icon="gauge">
      <div class="th-grid">
        <label v-for="k in thresholdKeys" :key="k" class="field">
          <span class="mono">{{ k }}</span>
          <GInput v-model="form.thresholds[k]" type="number" :disabled="!canEdit" />
        </label>
      </div>
    </GCard>

    <!-- 修改歷史 -->
    <GCard title="設定修改歷史（最近 20 份）" icon="history">
      <GTable
        :columns="historyCols"
        :rows="settings?.history ?? []"
        row-key="archivedAt"
        :page-size="0"
        dense
        empty-title="尚無歷史備份紀錄"
      >
        <template #cell-version="{ row }">v{{ row.version }}</template>
        <template #cell-updatedAt="{ row }"><span class="mono">{{ fmtTime(row.updatedAt) }}</span></template>
        <template #cell-updatedBy="{ row }">{{ row.updatedBy ? `${row.updatedBy.name}（${row.updatedBy.emp}）` : '—' }}</template>
        <template #cell-archivedAt="{ row }"><span class="mono">{{ fmtTime(row.archivedAt) }}</span></template>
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
.nas-ver {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px 14px;
}
.spacer {
  flex: 1;
}
.switch-list {
  display: flex;
  flex-direction: column;
  gap: 12px;
}
.switch-row {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 12px;
  padding: 10px 12px;
  border-radius: var(--radius-sm);
  border: 1px solid var(--line);
  background: var(--glass-soft);
}
.switch-info {
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.switch-info p {
  margin: 0;
}
.switch-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}
.list-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(300px, 1fr));
  gap: 14px;
}
.grid2 {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(260px, 1fr));
  gap: 12px;
}
.grid3 {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(200px, 1fr));
  gap: 12px;
}
.th-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(140px, 1fr));
  gap: 10px;
}
.field {
  display: flex;
  flex-direction: column;
  gap: 6px;
  font-size: var(--fs-xs);
}
.field-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  font-weight: 600;
}
</style>
