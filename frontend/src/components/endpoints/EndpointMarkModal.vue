<script setup lang="ts">
/**
 * 標記電腦(SI-3 / SI-5;docs/SMARTIT-PLAN.md §6):一台電腦一個標記;備註 200 字內、有效日期選填、可關聯事件單(方案 B)。
 */
import { computed, ref, watch } from 'vue';
import { buildEndpointIncidentDraft, MARK_META, type EndpointItem, type MarkKind } from '@/api/endpoints';
import MarkButton from '@/components/incident/MarkButton.vue';
import { confirm, toast } from '@/ui/feedback';

const open = defineModel<boolean>('open', { default: false });
const props = withDefaults(
  defineProps<{
    item: EndpointItem | null;
    saving?: boolean;
    pagePath?: '/smartit/winupdate' | '/smartit/endpoints';
    /** M1 方案 b:建單後開啟對話框時預填的事件單編號 */
    prefillIncidentId?: string | null;
  }>(),
  { pagePath: '/smartit/winupdate', prefillIncidentId: null },
);
const emit = defineEmits<{
  save: [{ id: string; kind: MarkKind; note: string; until: string | null; incidentId: string | null }];
  clear: [string];
}>();

function localToday(): string {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

const kind = ref<MarkKind>('tracking');
const note = ref('');
const until = ref('');
const incidentId = ref<string | null>(null);
/** L1:在對話框內剛建立 / 加到的事件單,或由 M1 預填但尚未儲存連到標記的 INC 編號 */
const unsavedIncidentId = ref<string | null>(null);
const minDate = ref(localToday());

const kindOptions = (Object.keys(MARK_META) as MarkKind[]).map((k) => ({ value: k, label: MARK_META[k].label }));
const incidentDraft = computed(() => (props.item ? buildEndpointIncidentDraft(props.item, props.pagePath) : null));

watch(
  () => [open.value, props.item, props.prefillIncidentId] as const,
  ([o, item, prefill]) => {
    if (!o) {
      unsavedIncidentId.value = null;
      return;
    }
    if (!item) return;
    minDate.value = localToday();
    kind.value = item.mark?.kind ?? (item.status === 'eol' ? 'replace' : 'tracking');
    note.value = item.mark?.note ?? '';
    // 已過期標記的舊日期早於今天,開啟對話框時清空有效日期讓使用者重新選擇
    until.value = item.mark && !item.mark.expired ? (item.mark.until ?? '') : '';
    incidentId.value = prefill ?? item.mark?.incidentId ?? null;
    unsavedIncidentId.value = prefill ?? null;
  },
  { immediate: true },
);

function onIncidentMarked(id: string) {
  incidentId.value = id;
  unsavedIncidentId.value = id;
}

function unlinkIncident() {
  incidentId.value = null;
  unsavedIncidentId.value = null;
}

async function requestClose() {
  const pending = unsavedIncidentId.value;
  if (pending && incidentId.value === pending) {
    const wantSave = await confirm({
      title: '事件單尚未連到標記',
      message: `事件單 ${pending} 已建立但尚未連到標記，要儲存嗎？`,
      confirmText: '儲存標記',
      tone: 'primary',
    });
    if (wantSave) {
      await submit();
      return;
    }
  }
  unsavedIncidentId.value = null;
  open.value = false;
}

function onModalOpenChange(next: boolean) {
  if (next) open.value = true;
  else void requestClose();
}

async function requestClear() {
  if (!props.item?.mark) return;
  const label = MARK_META[props.item.mark.kind].label;
  const ok = await confirm({
    title: '確認取消標記？',
    message: `將移除 ${props.item.computerName} 的「${label}」標記${props.item.mark.note ? `（${props.item.mark.note}）` : ''}，異動紀錄會保留此次取消的標記與備註。`,
    confirmText: '取消標記',
    tone: 'danger',
  });
  if (ok) {
    unsavedIncidentId.value = null;
    emit('clear', props.item.id);
  }
}

async function submit() {
  if (!props.item) return;
  if (until.value && !/^\d{4}-\d{2}-\d{2}$/.test(until.value)) return toast.warning('有效日期格式要是 YYYY-MM-DD');
  unsavedIncidentId.value = null;
  emit('save', { id: props.item.id, kind: kind.value, note: note.value.trim(), until: until.value || null, incidentId: incidentId.value || null });
}
</script>

<template>
  <GModal :open="open" title="標記電腦" :subtitle="item?.computerName" icon="check-square" width="480px" @update:open="onModalOpenChange">
    <div class="form">
      <GSelect v-model="kind" label="標記" :options="kindOptions" required />
      <GTextarea v-model="note" label="備註" placeholder="例:產線機台不可重開機、已請使用者 12/15 前更新" :rows="3" hint="200 字內" />
      <GInput v-model="until" type="date" :min="minDate" label="有效到(選填)" hint="過期後畫面標示「已過期」,重新算入需處理" />
      <div v-if="item" class="inc-row">
        <span class="lbl">關聯事件單(選填)</span>
        <div class="inc-box">
          <template v-if="incidentId">
            <RouterLink :to="{ path: '/ops/incidents', query: { id: incidentId } }" class="inc-link mono" @click="open = false">{{ incidentId }}</RouterLink>
            <GButton size="sm" variant="ghost" icon="x" @click="unlinkIncident">移除關聯</GButton>
          </template>
          <span v-else class="faint xs">未關聯</span>
          <MarkButton v-if="incidentDraft" :draft="incidentDraft" :label="incidentId ? '更換 / 加到事件單' : '建立 / 加到事件單'" variant="secondary" @marked="onIncidentMarked" />
        </div>
        <p v-if="unsavedIncidentId && incidentId === unsavedIncidentId" class="faint xs">事件單 {{ unsavedIncidentId }} 尚未連到標記，請按「儲存」寫入。</p>
      </div>
      <p v-if="item?.mark" class="faint xs">
        目前標記:{{ MARK_META[item.mark.kind].label }}{{ item.mark.expired ? `(已過期,原有效到 ${item.mark.until})` : '' }} · {{ item.mark.by }}
      </p>
    </div>
    <template #footer>
      <GButton v-if="item?.mark" variant="ghost" icon="trash" :disabled="saving" @click="requestClear">取消標記</GButton>
      <span class="spacer" />
      <GButton variant="ghost" @click="requestClose">取消</GButton>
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
.inc-row {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.lbl {
  font-size: var(--fs-sm);
  font-weight: 600;
  color: var(--text-2);
}
.inc-box {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.inc-link {
  color: var(--c-primary);
  font-size: 13px;
  font-weight: 600;
  text-decoration: none;
}
.inc-link:hover {
  text-decoration: underline;
}
.spacer {
  flex: 1;
}
</style>
