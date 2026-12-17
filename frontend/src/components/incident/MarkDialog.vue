<script setup lang="ts">
/**
 * 標記為事件單對話框(IR-4;docs/INCIDENT-REPORT-PLAN.md §3.2、§3.6)。
 *   - 開啟時若提供 lookupKey,自動呼叫 GET /incidents/open-by-key 列出同來源未結案事件單
 *   - 可選擇「加到既有事件單」(POST /incidents/:id/evidence)或「另開新事件單」(POST /incidents)
 *   - 資料庫斷線(424)或驗證失敗時顯示錯誤訊息並保留使用者輸入內容
 *   - 防禦性移除 AD 證據中的 message 欄位(後端亦有白名單與遞迴清理)
 */
import { computed, reactive, ref, watch } from 'vue';
import { useRouter } from 'vue-router';
import { describeError } from '@/api/gateway';
import { taipeiEventRange } from '@/composables/dates';
import {
  CATEGORY_LABELS,
  incidentApi,
  SEVERITY_META,
  SOURCE_LABELS,
  STATUS_META,
  type IncidentCategory,
  type IncidentRecord,
  type IncidentSeverity,
  type MarkEvidenceDraft,
} from '@/api/incident';

export type { MarkEvidenceDraft };

const props = defineProps<{
  open: boolean;
  draft: MarkEvidenceDraft | null;
}>();

const emit = defineEmits<{
  (e: 'update:open', v: boolean): void;
  (e: 'marked', incidentId: string): void;
}>();

const router = useRouter();

const mode = ref<'new' | 'attach'>('new');
const selectedExistingId = ref<string>('');
const existingItems = ref<IncidentRecord[]>([]);
const lookupLoading = ref(false);
const submitting = ref(false);
const error = ref<string | null>(null);
const doneId = ref<string | null>(null);

const form = reactive<{
  title: string;
  severity: IncidentSeverity;
  category: IncidentCategory;
  note: string;
}>({
  title: '',
  severity: 'medium',
  category: 'threat',
  note: '',
});

const severityOptions = (Object.entries(SEVERITY_META) as [IncidentSeverity, { label: string }][]).map(([value, m]) => ({
  value,
  label: m.label,
}));
const categoryOptions = (Object.entries(CATEGORY_LABELS) as [IncidentCategory, string][]).map(([value, label]) => ({
  value,
  label,
}));

const modeOptions = computed(() => [
  { value: 'attach', label: `併入既有事件單 (${existingItems.value.length})` },
  { value: 'new', label: '另開新事件單' },
]);

/** 防禦性移除 AD 證據中的 message、AD 物件的 description，以及 NAS 證據中的完整路徑與 message 原文 */
function cleanDraftData(source: string, data: Record<string, unknown>): Record<string, unknown> {
  if (source !== 'ad' && source !== 'ad-object' && source !== 'nas') return data;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(data)) {
    const kl = k.toLowerCase();
    if (kl === 'message' || kl === 'raw') continue;
    if (source === 'ad-object' && kl === 'description') continue;
    if (source === 'nas' && (kl === 'path' || kl === 'pathto' || kl === 'fname' || kl === 'rawmessage')) continue;
    out[k] = v;
  }
  return out;
}

async function loadExisting(d: MarkEvidenceDraft) {
  existingItems.value = [];
  selectedExistingId.value = '';
  mode.value = 'new';
  if (!d.lookupKey?.value?.trim()) return;
  lookupLoading.value = true;
  try {
    const res = await incidentApi.openByKey(d.lookupKey.type, d.lookupKey.value.trim());
    existingItems.value = res.items;
    if (res.items.length > 0) {
      mode.value = 'attach';
      selectedExistingId.value = res.items[0]!.id;
    }
  } catch {
    // 查詢失敗不阻擋建單;送出時仍會回報實際錯誤
  } finally {
    lookupLoading.value = false;
  }
}

watch(
  () => [props.open, props.draft] as const,
  ([isOpen, d]) => {
    if (!isOpen || !d) return;
    error.value = null;
    doneId.value = null;
    form.title = (d.defaultTitle ?? d.summary).slice(0, 100);
    form.severity = d.defaultSeverity ?? 'medium';
    form.category =
      d.defaultCategory ??
      (d.source === 'ad'
        ? 'bruteforce'
        : d.source === 'ad-object'
          ? 'privilege'
          : d.source === 'endpoint'
            ? 'other'
            : 'threat');
    form.note = '';
    void loadExisting(d);
  },
);

async function submit() {
  const d = props.draft;
  if (!d) return;
  error.value = null;
  const evidencePayload = {
    source: d.source,
    kind: d.kind,
    summary: d.summary.slice(0, 500),
    data: cleanDraftData(d.source, d.data),
    ...taipeiEventRange(d.eventFrom, d.eventTo),
    link: d.link ?? null,
  };

  submitting.value = true;
  try {
    if (mode.value === 'attach' && selectedExistingId.value) {
      const res = await incidentApi.addEvidence(selectedExistingId.value, evidencePayload);
      doneId.value = res.incident.id;
      emit('marked', res.incident.id);
    } else {
      const title = form.title.trim();
      if (!title) {
        error.value = '請輸入事件標題';
        return;
      }
      const created = await incidentApi.create({
        title,
        severity: form.severity,
        category: form.category,
        evidence: [evidencePayload],
        note: form.note.trim() || null,
      });
      doneId.value = created.id;
      emit('marked', created.id);
    }
  } catch (e) {
    // 保留使用者已輸入的內容(企劃 §3.6)
    error.value = describeError(e);
  } finally {
    submitting.value = false;
  }
}

function gotoIncidents() {
  emit('update:open', false);
  void router.push(doneId.value ? { path: '/ops/incidents', query: { id: doneId.value } } : '/ops/incidents');
}
</script>

<template>
  <GModal
    :open="open"
    title="標記為事件單"
    width="620px"
    @update:open="emit('update:open', $event)"
  >
    <div v-if="draft" class="mark-body">
      <div class="ev-preview">
        <div class="ev-badges">
          <GBadge tone="info">{{ SOURCE_LABELS[draft.source] ?? draft.source.toUpperCase() }}</GBadge>
          <GBadge tone="neutral">{{ draft.kind }}</GBadge>
        </div>
        <div class="ev-summary">{{ draft.summary }}</div>
      </div>

      <GAlert v-if="error" tone="danger">{{ error }}</GAlert>
      <GAlert v-if="doneId" tone="success">
        已將證據記錄至事件單 <strong>{{ doneId }}</strong>。
        <GButton size="sm" variant="ghost" @click="gotoIncidents">前往事件處理頁</GButton>
      </GAlert>

      <template v-if="!doneId">
        <div v-if="lookupLoading" class="muted">正在查詢同來源未結案事件單…</div>

        <template v-if="existingItems.length">
          <GSegmented v-model="mode" :options="modeOptions" />
        </template>

        <div v-if="mode === 'attach' && existingItems.length" class="existing-list">
          <p class="muted">同來源已有未結案事件單，可將本筆證據直接併入：</p>
          <label
            v-for="item in existingItems"
            :key="item.id"
            class="existing-item"
            :class="{ active: selectedExistingId === item.id }"
          >
            <input v-model="selectedExistingId" type="radio" :value="item.id" />
            <span class="mono">{{ item.id }}</span>
            <GBadge :tone="SEVERITY_META[item.severity].tone">{{ SEVERITY_META[item.severity].label }}</GBadge>
            <GBadge :tone="STATUS_META[item.status].tone">{{ STATUS_META[item.status].label }}</GBadge>
            <span class="ex-title">{{ item.title }}</span>
          </label>
        </div>

        <div v-else class="new-form">
          <label class="field">
            <span>標題 *</span>
            <GInput v-model="form.title" maxlength="100" placeholder="例：203.0.113.5 掃描內網" />
          </label>
          <div class="grid2">
            <label class="field">
              <span>嚴重度</span>
              <GSelect v-model="form.severity" :options="severityOptions" />
            </label>
            <label class="field">
              <span>類別</span>
              <GSelect v-model="form.category" :options="categoryOptions" />
            </label>
          </div>
          <label class="field">
            <span>第一筆處理說明（選填）</span>
            <GTextarea v-model="form.note" :rows="3" maxlength="2000" placeholder="初步觀察、影響範圍或待查事項" />
          </label>
        </div>
      </template>
    </div>

    <template #footer>
      <GButton variant="ghost" @click="emit('update:open', false)">{{ doneId ? '關閉' : '取消' }}</GButton>
      <GButton v-if="!doneId" tone="primary" :loading="submitting" @click="submit">
        {{ mode === 'attach' && existingItems.length ? '併入事件單' : '建立事件單' }}
      </GButton>
    </template>
  </GModal>
</template>

<style scoped>
.mark-body {
  display: flex;
  flex-direction: column;
  gap: 12px;
}
.ev-preview {
  padding: 10px 12px;
  border-radius: 8px;
  border: 1px solid var(--border, var(--line));
  background: var(--bg-soft, rgba(128, 128, 128, 0.05));
}
.ev-badges {
  display: flex;
  gap: 6px;
  margin-bottom: 4px;
}
.ev-summary {
  font-size: 13px;
  font-weight: 500;
}
.existing-list {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.existing-item {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 8px 10px;
  border-radius: 8px;
  border: 1px solid var(--border, var(--line));
  cursor: pointer;
  font-size: 13px;
}
.existing-item.active {
  border-color: var(--c-primary, #0284c7);
  background: var(--bg-hover, rgba(2, 132, 199, 0.06));
}
.ex-title {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.new-form {
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.grid2 {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 10px;
}
.field {
  display: flex;
  flex-direction: column;
  gap: 4px;
  font-size: 12px;
  color: var(--fg-muted, var(--text-2));
}
.mono {
  font-variant-numeric: tabular-nums;
  font-weight: 600;
}
.muted {
  margin: 0;
  font-size: 12px;
  color: var(--fg-muted, var(--text-2));
}
</style>
