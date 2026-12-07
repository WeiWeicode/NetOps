<script setup lang="ts">
/**
 * 共用「標記為事件」按鈕(IR-4;docs/INCIDENT-REPORT-PLAN.md §3.2、§5)。
 * 沒有 netops.incident-page.write / netops.incident.write 權限時完全不顯示。
 */
import { computed, ref } from 'vue';
import { can } from '@/api/gateway';
import { API, UI } from '@/api/perms';
import MarkDialog, { type MarkEvidenceDraft } from './MarkDialog.vue';

const props = withDefaults(
  defineProps<{
    draft: MarkEvidenceDraft;
    label?: string;
    size?: 'sm' | 'md';
    variant?: 'primary' | 'secondary' | 'ghost' | 'danger';
  }>(),
  {
    label: '標記',
    size: 'sm',
    variant: 'ghost',
  },
);

const emit = defineEmits<{
  (e: 'marked', incidentId: string): void;
}>();

const canMark = computed(() => can(UI.incidentWrite) && can(API.incidentWrite));
const open = ref(false);

function onClick(ev: MouseEvent) {
  ev.stopPropagation();
  open.value = true;
}
</script>

<template>
  <template v-if="canMark">
    <GButton :size="size" :variant="variant" icon="flag" @click="onClick">{{ label }}</GButton>
    <MarkDialog v-model:open="open" :draft="props.draft" @marked="emit('marked', $event)" />
  </template>
</template>
