<script setup lang="ts">
/**
 * SmartIT 待確認差異對話框(AV-4;AD-VIZ-PLAN §4.2):
 *   顯示三類:新增、會覆蓋(只標出 fields 變更欄位「原本 → 新值」,人工建立標示「覆蓋人工建立」)、警告(依 kind 中文說明)。
 *   支援全部確認、逐筆勾選確認(傳 ips)、略過(取消);409 NETOPS_SMARTIT_STALE 提示「對照表已變更,請重新比對」。
 *   姓名、電腦名稱、部門一律純文字顯示,不用 v-html。
 */
import { computed, ref, watch } from 'vue';
import { ApiError } from '@/api/gateway';
import { fmtNum, fmtTime } from '@/api/format';
import {
  ipNames,
  type ImportChange,
  type ImportField,
  type IpNameEntry,
  type SmartItPending,
  type SmartItWarningKind,
} from '@/api/ipNames';
import { confirm, toast } from '@/ui';

const props = defineProps<{
  open: boolean;
  pending: SmartItPending | null;
  loading: boolean;
  canWrite: boolean;
}>();

const emit = defineEmits<{
  'update:open': [value: boolean];
  confirmed: [];
  discarded: [];
  stale: [];
}>();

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

const WARNING_LABELS: Record<SmartItWarningKind, { label: string; tone: string }> = {
  'not-employee': { label: '非工號帳號', tone: 'neutral' },
  'not-in-nana': { label: 'NaNa 查無此人', tone: 'warning' },
  'multi-dept': { label: '多主要部門', tone: 'info' },
  'ip-conflict': { label: '同 IP 多使用者', tone: 'warning' },
  'overwrite-manual': { label: '覆蓋人工建立', tone: 'warning' },
  'invalid-ip': { label: 'IP 格式不符', tone: 'danger' },
  'invalid-time': { label: '回報時間異常', tone: 'danger' },
};

const tab = ref<'added' | 'changed' | 'warnings'>('added');
const selected = ref<Set<string>>(new Set());
/** AC-09:可勾選的警告列(預設不勾) */
const selectedOptional = ref<Set<string>>(new Set());
const submitting = ref(false);
const staleError = ref(false);

const allActionableIps = computed(() => {
  const p = props.pending;
  if (!p) return [];
  return [...p.added.map((e) => e.ip), ...p.changed.map((c) => c.after.ip)];
});

const optionalItems = computed(() => props.pending?.optional ?? []);
const optionalCount = computed(() => props.pending?.counts.optional ?? optionalItems.value.length);
const optionalIpSet = computed(() => new Set(optionalItems.value.map((o) => o.ip)));
/** 警告頁籤中非 optional 的一般警告列(同 IP 的 not-employee 已經在 optional 區塊呈現,不重複列出) */
const otherWarnings = computed(() =>
  (props.pending?.warnings ?? []).filter((w) => !(w.kind === 'not-employee' && optionalIpSet.value.has(w.ip))),
);

const isStale = computed(() => staleError.value || !!props.pending?.stale);
const selectedCount = computed(() => selected.value.size);
const selectedOptionalCount = computed(() => selectedOptional.value.size);
const totalSelectedCount = computed(() => selectedCount.value + selectedOptionalCount.value);
const totalActionable = computed(() => allActionableIps.value.length);
const allSelected = computed(() => totalActionable.value > 0 && selectedCount.value === totalActionable.value);
const allOptionalSelected = computed(
  () => optionalItems.value.length > 0 && selectedOptionalCount.value === optionalItems.value.length,
);

watch(
  () => props.pending,
  (p) => {
    staleError.value = false;
    selectedOptional.value = new Set();
    if (!p) {
      selected.value = new Set();
      return;
    }
    selected.value = new Set([...p.added.map((e) => e.ip), ...p.changed.map((c) => c.after.ip)]);
    tab.value = p.counts.changed ? 'changed' : p.counts.added ? 'added' : 'warnings';
  },
  { immediate: true },
);

const tabOptions = computed(() => {
  const c = props.pending?.counts;
  if (!c) return [];
  const warnLabel = optionalCount.value > 0 ? `警告 ${fmtNum(c.warnings)}(可選 ${fmtNum(optionalCount.value)})` : `警告 ${fmtNum(c.warnings)}`;
  return [
    { label: `新增 ${fmtNum(c.added)}`, value: 'added' },
    { label: `會覆蓋 ${fmtNum(c.changed)}`, value: 'changed' },
    { label: warnLabel, value: 'warnings' },
  ];
});

function isChecked(ip: string): boolean {
  return selected.value.has(ip);
}

function toggleIp(ip: string, checked: boolean) {
  const next = new Set(selected.value);
  if (checked) next.add(ip);
  else next.delete(ip);
  selected.value = next;
}

function toggleAll(checked: boolean) {
  selected.value = checked ? new Set(allActionableIps.value) : new Set();
}

function isOptionalChecked(ip: string): boolean {
  return selectedOptional.value.has(ip);
}

function toggleOptionalIp(ip: string, checked: boolean) {
  const next = new Set(selectedOptional.value);
  if (checked) next.add(ip);
  else next.delete(ip);
  selectedOptional.value = next;
}

function toggleAllOptional(checked: boolean) {
  selectedOptional.value = checked ? new Set(optionalItems.value.map((o) => o.ip)) : new Set();
}

function fieldDiffs(c: ImportChange) {
  return c.fields.map((f) => ({
    key: f,
    label: FIELD_LABELS[f] ?? f,
    before: c.before[f] || '(空白)',
    after: c.after[f] || '(空白)',
  }));
}

function summaryText(e: IpNameEntry): string {
  return [e.employeeId, e.name, [e.deptCode, e.department].filter(Boolean).join(' '), e.device].filter(Boolean).join(' · ') || '—';
}

function close() {
  if (!submitting.value) emit('update:open', false);
}

async function doConfirm(all: boolean) {
  const p = props.pending;
  if (!p || isStale.value) return;
  const hasOptional = selectedOptional.value.size > 0;
  // AC-09:有勾選 optional 時送 ips = (勾選的)新增 + 覆蓋 + 勾選的 optional;沒勾選 optional 時沿用全部確認(省略 ips)或逐筆勾選
  const ips = all && !hasOptional ? undefined : [...selected.value, ...selectedOptional.value];
  if (ips !== undefined && !ips.length) return toast.warning('請至少勾選一筆差異');
  submitting.value = true;
  try {
    const r = await ipNames.smartItConfirm(p.id, ips);
    const parts = [`新增 ${r.added}`, `覆蓋 ${r.changed}`];
    if (r.optional) parts.push(`可選 ${r.optional}`);
    if (r.skipped) parts.push(`略過 ${r.skipped}`);
    if (r.optionalSkipped) parts.push(`略過可選 ${r.optionalSkipped}`);
    toast.success('已寫入 SmartIT 差異', `${parts.join('、')},共 ${r.total} 筆`);
    emit('confirmed');
    emit('update:open', false);
  } catch (e) {
    if (e instanceof ApiError && e.code === 'NETOPS_SMARTIT_STALE') {
      staleError.value = true;
      toast.warning('對照表已變更,請重新比對');
      emit('stale');
    } else {
      toast.fromError(e, '確認寫入失敗');
    }
  } finally {
    submitting.value = false;
  }
}

async function doDiscard() {
  const p = props.pending;
  if (!p) return;
  const ok = await confirm({
    title: '略過這次 SmartIT 待確認差異?',
    message: '略過後不會修改對照表,下次自動排程或手動「立即比對」會重新產生差異清單。',
    confirmText: '略過差異',
  });
  if (!ok) return;
  submitting.value = true;
  try {
    await ipNames.smartItDiscard(p.id);
    toast.success('已略過 SmartIT 待確認差異');
    emit('discarded');
    emit('update:open', false);
  } catch (e) {
    toast.fromError(e, '取消失敗');
  } finally {
    submitting.value = false;
  }
}
</script>

<template>
  <GModal
    :open="open"
    title="SmartIT 待確認差異"
    :subtitle="pending ? `比對時間 ${fmtTime(pending.createdAt)} · ${pending.trigger === 'manual' ? '手動比對' : '排程比對'}` : ''"
    icon="refresh"
    width="920px"
    :persistent="submitting"
    @update:open="(v) => !submitting && emit('update:open', v)"
  >
    <div v-if="loading && !pending" class="stack" style="--gap: 12px">
      <GSkeleton :rows="4" />
    </div>
    <div v-else-if="pending" class="stack" style="--gap: 12px">
      <GAlert v-if="isStale" tone="warning" title="對照表已變更,請重新比對">
        比對完成後對照表已被修改,無法直接寫入這份差異;請關閉視窗後點擊「立即比對」重新產生。
      </GAlert>

      <div class="stats" :class="{ 'stats-6': optionalCount > 0 }" role="list" aria-label="SmartIT 比對摘要">
        <div role="listitem" class="stat">
          <span class="num big c-success">{{ fmtNum(pending.counts.added) }}</span>
          <span class="small muted">新增</span>
        </div>
        <div role="listitem" class="stat">
          <span class="num big c-primary">{{ fmtNum(pending.counts.changed) }}</span>
          <span class="small muted">會覆蓋</span>
        </div>
        <div v-if="optionalCount > 0" role="listitem" class="stat">
          <span class="num big c-info">{{ fmtNum(optionalCount) }}</span>
          <span class="small muted">可選</span>
        </div>
        <div role="listitem" class="stat">
          <span class="num big c-warning">{{ fmtNum(pending.counts.warnings) }}</span>
          <span class="small muted">警告</span>
        </div>
        <div role="listitem" class="stat">
          <span class="num big">{{ fmtNum(pending.counts.unchanged) }}</span>
          <span class="small muted">相同</span>
        </div>
        <div role="listitem" class="stat">
          <span class="num big">{{ fmtNum(pending.counts.touched) }}</span>
          <span class="small muted">僅更新最後回報時間(不需確認)</span>
        </div>
      </div>

      <div class="bar">
        <GSegmented v-model="tab" :options="tabOptions" size="sm" />
        <div v-if="canWrite && totalActionable > 0 && tab !== 'warnings'" class="pick-bar">
          <GCheckbox :model-value="allSelected" label="全選" :disabled="isStale || submitting" @update:model-value="toggleAll" />
          <span class="small muted">已勾選 {{ fmtNum(selectedCount) }} / {{ fmtNum(totalActionable) }} 筆</span>
        </div>
        <div v-else-if="canWrite && optionalItems.length > 0 && tab === 'warnings'" class="pick-bar">
          <GCheckbox
            :model-value="allOptionalSelected"
            label="全選可選項目"
            :disabled="isStale || submitting"
            @update:model-value="toggleAllOptional"
          />
          <span class="small muted">已勾選可選 {{ fmtNum(selectedOptionalCount) }} / {{ fmtNum(optionalItems.length) }} 筆</span>
        </div>
      </div>

      <div class="diff" tabindex="0" :aria-label="`${tabOptions.find((o) => o.value === tab)?.label} 清單`">
        <template v-if="tab === 'added'">
          <p v-if="!pending.added.length" class="small muted empty">沒有新增項目</p>
          <ul v-else class="list">
            <li v-for="e in pending.added" :key="e.ip">
              <GCheckbox
                v-if="canWrite"
                :model-value="isChecked(e.ip)"
                :aria-label="`勾選新增 ${e.ip}`"
                :disabled="isStale || submitting"
                @update:model-value="(v) => toggleIp(e.ip, v)"
              />
              <span class="mono small ip">{{ e.ip }}</span>
              <span class="small grow-text">{{ summaryText(e) }}</span>
              <span v-if="e.lastSeenAt" class="small faint nowrap">回報 {{ fmtTime(e.lastSeenAt) }}</span>
            </li>
          </ul>
        </template>

        <template v-else-if="tab === 'changed'">
          <p v-if="!pending.changed.length" class="small muted empty">沒有會覆蓋的項目</p>
          <ul v-else class="list">
            <li v-for="c in pending.changed" :key="c.after.ip" class="change-row">
              <div class="change-head">
                <GCheckbox
                  v-if="canWrite"
                  :model-value="isChecked(c.after.ip)"
                  :aria-label="`勾選覆蓋 ${c.after.ip}`"
                  :disabled="isStale || submitting"
                  @update:model-value="(v) => toggleIp(c.after.ip, v)"
                />
                <span class="mono small ip">{{ c.after.ip }}</span>
                <GBadge v-if="c.before.source === 'manual'" tone="warning">覆蓋人工建立</GBadge>
              </div>
              <div class="change-fields">
                <span v-for="f in fieldDiffs(c)" :key="f.key" class="field-chip small">
                  <span class="muted">{{ f.label }}:</span>
                  <span class="muted strike">{{ f.before }}</span>
                  <span aria-hidden="true">→</span>
                  <span>{{ f.after }}</span>
                </span>
              </div>
            </li>
          </ul>
        </template>

        <template v-else>
          <p v-if="!optionalItems.length && !pending.warnings.length" class="small muted empty">沒有警告項目</p>
          <template v-else>
            <div v-if="optionalItems.length" class="optional-section">
              <p class="small muted optional-hint">
                以下項目可勾選匯入(預設不勾):只寫入電腦名稱(工號、姓名、部門留白)。
              </p>
              <ul class="list">
                <li v-for="o in optionalItems" :key="o.ip" class="change-row">
                  <div class="change-head">
                    <GCheckbox
                      v-if="canWrite"
                      :model-value="isOptionalChecked(o.ip)"
                      :aria-label="`勾選可選 ${o.ip}`"
                      :disabled="isStale || submitting"
                      @update:model-value="(v) => toggleOptionalIp(o.ip, v)"
                    />
                    <GBadge :tone="WARNING_LABELS[o.kind as SmartItWarningKind]?.tone ?? 'neutral'">
                      {{ WARNING_LABELS[o.kind as SmartItWarningKind]?.label ?? o.kind }}
                    </GBadge>
                    <GBadge v-if="o.before?.source === 'manual'" tone="warning">覆蓋人工建立</GBadge>
                    <span class="mono small ip">{{ o.ip }}</span>
                    <span v-if="o.account" class="mono small muted">{{ o.account }}</span>
                  </div>
                  <div class="change-fields">
                    <span class="field-chip small">
                      <span class="muted">電腦名稱:</span>
                      <template v-if="o.before">
                        <span class="muted strike">{{ o.before.device || '(空白)' }}</span>
                        <span aria-hidden="true">→</span>
                      </template>
                      <span>{{ o.after.device || '(空白)' }}</span>
                    </span>
                    <span class="small faint">只寫入電腦名稱(工號、姓名、部門留白)</span>
                  </div>
                </li>
              </ul>
            </div>
            <ul v-if="otherWarnings.length" class="list">
              <li v-for="(w, idx) in otherWarnings" :key="`${w.kind}-${w.ip}-${w.account}-${idx}`">
                <GBadge :tone="WARNING_LABELS[w.kind]?.tone ?? 'warning'">{{ WARNING_LABELS[w.kind]?.label ?? w.kind }}</GBadge>
                <span v-if="w.ip" class="mono small ip">{{ w.ip }}</span>
                <span v-if="w.account" class="mono small muted">{{ w.account }}</span>
                <span class="small">{{ w.message }}</span>
              </li>
            </ul>
          </template>
        </template>
      </div>
    </div>

    <template #footer>
      <GButton v-if="canWrite && pending" variant="ghost" :disabled="submitting" @click="doDiscard">略過全部</GButton>
      <span class="spacer" />
      <GButton :disabled="submitting" @click="close">關閉</GButton>
      <template v-if="canWrite && pending">
        <template v-if="selectedOptionalCount > 0">
          <GButton
            variant="primary"
            icon="check"
            :loading="submitting"
            :disabled="isStale || totalSelectedCount === 0"
            @click="doConfirm(false)"
          >
            確認寫入 ({{ fmtNum(totalSelectedCount) }})
          </GButton>
        </template>
        <template v-else>
          <GButton
            v-if="selectedCount > 0 && selectedCount < totalActionable"
            icon="check"
            :loading="submitting"
            :disabled="isStale"
            @click="doConfirm(false)"
          >
            確認勾選 ({{ fmtNum(selectedCount) }})
          </GButton>
          <GButton
            v-if="totalActionable > 0"
            variant="primary"
            icon="check-check"
            :loading="submitting"
            :disabled="isStale"
            @click="doConfirm(true)"
          >
            全部確認 ({{ fmtNum(totalActionable) }})
          </GButton>
          <GButton
            v-else-if="optionalItems.length > 0"
            variant="primary"
            icon="check"
            disabled
          >
            請勾選要匯入的可選項目
          </GButton>
        </template>
      </template>
    </template>
  </GModal>
</template>

<style scoped>
.stats {
  display: grid;
  grid-template-columns: repeat(5, minmax(0, 1fr));
  gap: 8px;
}
.stats-6 {
  grid-template-columns: repeat(6, minmax(0, 1fr));
}
.optional-section {
  border-bottom: 1px solid var(--glass-border-2);
}
.optional-hint {
  margin: 0;
  padding: 8px 12px 4px;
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
.bar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px 12px;
}
.pick-bar {
  display: inline-flex;
  align-items: center;
  gap: 10px;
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
  align-items: center;
  gap: 6px 10px;
  padding: 8px 12px;
  border-bottom: 1px solid var(--glass-border-2);
}
.list li:last-child {
  border-bottom: 0;
}
.change-row {
  flex-direction: column;
  align-items: flex-start !important;
  gap: 6px !important;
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
  gap: 6px 12px;
  padding-left: 28px;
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
.grow-text {
  flex: 1 1 200px;
  min-width: 0;
}
.strike {
  text-decoration: line-through;
}
.empty {
  margin: 0;
  padding: 12px;
}
.spacer {
  flex: 1;
}
@media (max-width: 760px) {
  .stats {
    grid-template-columns: repeat(3, minmax(0, 1fr));
  }
  .change-fields {
    padding-left: 0;
  }
}
</style>
