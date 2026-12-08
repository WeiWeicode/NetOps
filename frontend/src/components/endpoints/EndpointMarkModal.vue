<script setup lang="ts">
/**
 * 標記電腦(SI-3;docs/SMARTIT-PLAN.md §6):一台電腦一個標記;備註 200 字內、有效日期選填。
 */
import { ref, watch } from 'vue';
import { MARK_META, type EndpointItem, type MarkKind } from '@/api/endpoints';
import { toast } from '@/ui/feedback';

const open = defineModel<boolean>('open', { default: false });
const props = defineProps<{ item: EndpointItem | null; saving?: boolean }>();
const emit = defineEmits<{ save: [{ id: string; kind: MarkKind; note: string; until: string | null }]; clear: [string] }>();

const kind = ref<MarkKind>('tracking');
const note = ref('');
const until = ref('');

const kindOptions = (Object.keys(MARK_META) as MarkKind[]).map((k) => ({ value: k, label: MARK_META[k].label }));

watch(
  () => [open.value, props.item] as const,
  ([o, item]) => {
    if (!o || !item) return;
    kind.value = item.mark?.kind ?? (item.status === 'eol' ? 'replace' : 'tracking');
    note.value = item.mark?.note ?? '';
    until.value = item.mark?.until ?? '';
  },
  { immediate: true },
);

async function submit() {
  if (!props.item) return;
  if (until.value && !/^\d{4}-\d{2}-\d{2}$/.test(until.value)) return toast.warning('有效日期格式要是 YYYY-MM-DD');
  emit('save', { id: props.item.id, kind: kind.value, note: note.value.trim(), until: until.value || null });
}
</script>

<template>
  <GModal v-model:open="open" title="標記電腦" :subtitle="item?.computerName" icon="check-square" width="480px">
    <div class="form">
      <GSelect v-model="kind" label="標記" :options="kindOptions" required />
      <GTextarea v-model="note" label="備註" placeholder="例:產線機台不可重開機、已請使用者 12/15 前更新" :rows="3" hint="200 字內" />
      <GInput v-model="until" type="date" label="有效到(選填)" hint="過期後畫面標示「已過期」,重新算入需處理" />
      <p v-if="item?.mark" class="faint xs">目前標記:{{ MARK_META[item.mark.kind].label }} · {{ item.mark.by }}</p>
    </div>
    <template #footer>
      <GButton v-if="item?.mark" variant="ghost" icon="trash" :disabled="saving" @click="item && emit('clear', item.id)">取消標記</GButton>
      <span class="spacer" />
      <GButton variant="ghost" @click="open = false">取消</GButton>
      <GButton variant="primary" icon="save" :loading="saving" :disabled="note.length > 200" @click="submit">儲存</GButton>
    </template>
  </GModal>
</template>

<style scoped>
.form {
  display: flex;
  flex-direction: column;
  gap: 12px;
}
.spacer {
  flex: 1;
}
</style>
