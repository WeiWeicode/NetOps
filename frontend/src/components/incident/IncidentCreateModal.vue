<script setup lang="ts">
/**
 * 手動新增事件單對話框(IR-2;docs/INCIDENT-REPORT-PLAN.md §3.2、§3.3)。
 */
import { reactive, ref, watch } from 'vue';
import {
  CATEGORY_LABELS,
  SEVERITY_META,
  type CreateIncidentPayload,
  type IncidentCategory,
  type IncidentSeverity,
} from '@/api/incident';

const open = defineModel<boolean>('open', { default: false });
const props = defineProps<{ saving?: boolean }>();
const emit = defineEmits<{ (e: 'submit', payload: CreateIncidentPayload): void }>();

const form = reactive<{
  title: string;
  severity: IncidentSeverity;
  category: IncidentCategory;
  note: string;
}>({
  title: '',
  severity: 'medium',
  category: 'other',
  note: '',
});
const formError = ref<string | null>(null);

watch(open, (v) => {
  if (v) {
    form.title = '';
    form.severity = 'medium';
    form.category = 'other';
    form.note = '';
    formError.value = null;
  }
});

const severityOptions = (Object.entries(SEVERITY_META) as [IncidentSeverity, { label: string }][]).map(([value, m]) => ({
  value,
  label: m.label,
}));
const categoryOptions = (Object.entries(CATEGORY_LABELS) as [IncidentCategory, string][]).map(([value, label]) => ({
  value,
  label,
}));

function onSubmit() {
  const title = form.title.trim();
  if (!title) {
    formError.value = '請輸入事件標題';
    return;
  }
  if (title.length > 100) {
    formError.value = '標題最長 100 字';
    return;
  }
  formError.value = null;
  emit('submit', {
    title,
    severity: form.severity,
    category: form.category,
    note: form.note.trim() || null,
  });
}
</script>

<template>
  <GModal v-model:open="open" title="新增事件單" subtitle="手動建立外部通報或使用者回報的事件單" icon="ticket" width="520px">
    <form class="inc-form" @submit.prevent="onSubmit">
      <GAlert v-if="formError" tone="danger">{{ formError }}</GAlert>
      <label class="field">
        <span>標題 *</span>
        <GInput v-model="form.title" placeholder="例:203.0.113.5 異常掃描內網" maxlength="100" />
      </label>
      <div class="row2">
        <label class="field">
          <span>嚴重度 *</span>
          <GSelect v-model="form.severity" :options="severityOptions" />
        </label>
        <label class="field">
          <span>類別 *</span>
          <GSelect v-model="form.category" :options="categoryOptions" />
        </label>
      </div>
      <label class="field">
        <span>初始說明(選填,最長 2,000 字)</span>
        <GTextarea v-model="form.note" :rows="4" placeholder="記錄通報來源、初步觀察或影響範圍" />
      </label>
    </form>
    <template #footer>
      <GButton variant="ghost" @click="open = false">取消</GButton>
      <GButton tone="primary" :loading="props.saving" @click="onSubmit">建立事件單</GButton>
    </template>
  </GModal>
</template>

<style scoped>
.inc-form {
  display: flex;
  flex-direction: column;
  gap: 12px;
}
.row2 {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 12px;
}
.field {
  display: flex;
  flex-direction: column;
  gap: 6px;
  font-size: 13px;
}
</style>
