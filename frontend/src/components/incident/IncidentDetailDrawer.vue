<script setup lang="ts">
/**
 * 單張事件單詳情抽屜(IR-2;docs/INCIDENT-REPORT-PLAN.md §3.5、§3.10)。
 * 包含:基本資訊編輯、狀態轉換操作、迷你時間線、證據快照卡片(過期連結灰掉)、不可變處理時間軸與新增紀錄。
 */
import { computed, reactive, ref, watch } from 'vue';
import { useRouter } from 'vue-router';
import {
  CATEGORY_LABELS,
  ENTRY_TYPE_META,
  evidenceDigest,
  formatTaipeiTime,
  isEvidenceLinkExpired,
  ROOT_CAUSE_LABELS,
  SEVERITY_META,
  SOURCE_LABELS,
  STATUS_META,
  type IncidentCategory,
  type IncidentDetail,
  type IncidentRootCause,
  type IncidentSeverity,
  type UpdateIncidentPayload,
} from '@/api/incident';
import IncidentMiniTimeline from './IncidentMiniTimeline.vue';

const props = defineProps<{
  modelValue: boolean;
  incident: IncidentDetail | null;
  loading: boolean;
  saving: boolean;
  error: string | null;
  versionConflict: boolean;
  canWrite: boolean;
}>();

const emit = defineEmits<{
  (e: 'update:modelValue', v: boolean): void;
  (e: 'reload'): void;
  (e: 'update', payload: UpdateIncidentPayload): void;
  (e: 'add-entry', payload: { type: 'note' | 'action'; text: string }): void;
}>();

const router = useRouter();

const editForm = reactive<{
  title: string;
  severity: IncidentSeverity;
  category: IncidentCategory;
  assigneeEmp: string;
  assigneeName: string;
}>({
  title: '',
  severity: 'medium',
  category: 'other',
  assigneeEmp: '',
  assigneeName: '',
});

const statusPanel = ref<null | 'resolve' | 'false-positive' | 'reopen'>(null);
const resolutionText = ref('');
const rootCause = ref<IncidentRootCause>('external-attack');
const reopenReason = ref('');

const entryType = ref<'note' | 'action'>('note');
const entryText = ref('');
const localMsg = ref<string | null>(null);

watch(
  () => props.incident,
  (inc) => {
    if (!inc) return;
    editForm.title = inc.title;
    editForm.severity = inc.severity;
    editForm.category = inc.category;
    editForm.assigneeEmp = inc.assignee?.emp ?? '';
    editForm.assigneeName = inc.assignee?.name ?? '';
    statusPanel.value = null;
    resolutionText.value = '';
    reopenReason.value = '';
    localMsg.value = null;
  },
  { immediate: true },
);

const severityOptions = (Object.entries(SEVERITY_META) as [IncidentSeverity, { label: string }][]).map(([value, m]) => ({
  value,
  label: m.label,
}));
const categoryOptions = (Object.entries(CATEGORY_LABELS) as [IncidentCategory, string][]).map(([value, label]) => ({
  value,
  label,
}));
const rootCauseOptions = (Object.entries(ROOT_CAUSE_LABELS) as [IncidentRootCause, string][]).map(([value, label]) => ({
  value,
  label,
}));
const entryTypeOptions = [
  { value: 'note', label: '說明 (note)' },
  { value: 'action', label: '處置動作 (action)' },
];

/** 證據快照摘要(B4),依證據 id 對應 */
const evDigests = computed(() => new Map((props.incident?.evidence ?? []).map((ev) => [ev.id, evidenceDigest(ev)])));

const drawerTitle = computed(() => (props.incident ? `${props.incident.id} — ${props.incident.title}` : '事件單詳情'));

function saveMeta() {
  if (!props.incident) return;
  const title = editForm.title.trim();
  if (!title) {
    localMsg.value = '標題不可為空';
    return;
  }
  localMsg.value = null;
  emit('update', {
    version: props.incident.version,
    title,
    severity: editForm.severity,
    category: editForm.category,
    assignee: editForm.assigneeEmp.trim() ? { emp: editForm.assigneeEmp.trim(), name: editForm.assigneeName.trim() } : null,
  });
}

function startInvestigating() {
  if (!props.incident) return;
  emit('update', { version: props.incident.version, status: 'investigating' });
}

function confirmStatusChange() {
  if (!props.incident || !statusPanel.value) return;
  if (statusPanel.value === 'resolve') {
    if (!resolutionText.value.trim()) {
      localMsg.value = '請填寫結案說明';
      return;
    }
    localMsg.value = null;
    emit('update', {
      version: props.incident.version,
      status: 'resolved',
      resolution: resolutionText.value.trim(),
      rootCause: rootCause.value,
    });
  } else if (statusPanel.value === 'false-positive') {
    if (!resolutionText.value.trim()) {
      localMsg.value = '請填寫判定誤報說明';
      return;
    }
    localMsg.value = null;
    emit('update', {
      version: props.incident.version,
      status: 'false-positive',
      resolution: resolutionText.value.trim(),
    });
  } else if (statusPanel.value === 'reopen') {
    if (!reopenReason.value.trim()) {
      localMsg.value = '請填寫重開原因';
      return;
    }
    localMsg.value = null;
    emit('update', {
      version: props.incident.version,
      status: 'investigating',
      reopenReason: reopenReason.value.trim(),
    });
  }
}

function submitEntry() {
  const text = entryText.value.trim();
  if (!text) {
    localMsg.value = '請輸入處理紀錄內容';
    return;
  }
  localMsg.value = null;
  emit('add-entry', { type: entryType.value, text });
  entryText.value = '';
}

function jumpLink(link: string | null) {
  if (!link || !link.startsWith('/') || link.startsWith('//')) return;
  emit('update:modelValue', false);
  void router.push(link);
}
</script>

<template>
  <GDrawer :model-value="modelValue" :title="drawerTitle" width="720px" @update:model-value="emit('update:modelValue', $event)">
    <div v-if="loading" class="pad">載入事件單中…</div>
    <div v-else-if="!incident" class="pad">
      <GAlert v-if="error" tone="danger">{{ error }}</GAlert>
      <GEmpty v-else title="找不到事件單" />
    </div>
    <div v-else class="detail">
      <GAlert v-if="versionConflict" tone="warning">
        <div class="conflict-row">
          <span>此事件單已被其他人修改(版本衝突),請先重新載入最新內容再操作。</span>
          <GButton size="sm" @click="emit('reload')">重新載入</GButton>
        </div>
      </GAlert>
      <GAlert v-else-if="error" tone="danger">{{ error }}</GAlert>
      <GAlert v-if="localMsg" tone="warning">{{ localMsg }}</GAlert>

      <!-- 頂部徽章與狀態操作 -->
      <section class="head-bar">
        <div class="badges">
          <GBadge :tone="SEVERITY_META[incident.severity].tone">{{ SEVERITY_META[incident.severity].label }}</GBadge>
          <GBadge :tone="STATUS_META[incident.status].tone">{{ STATUS_META[incident.status].label }}</GBadge>
          <GBadge v-for="s in incident.sources" :key="s" tone="info">{{ SOURCE_LABELS[s] ?? s.toUpperCase() }}</GBadge>
          <span class="meta-sm">建立:{{ incident.openedBy.emp }} {{ incident.openedBy.name }} · {{ formatTaipeiTime(incident.openedAt) }}</span>
        </div>

        <div v-if="canWrite" class="status-actions">
          <GButton v-if="incident.status === 'open'" size="sm" tone="primary" :loading="saving" @click="startInvestigating">開始處理</GButton>
          <GButton v-if="incident.status === 'investigating'" size="sm" tone="success" :disabled="saving" @click="statusPanel = 'resolve'">結案</GButton>
          <GButton
            v-if="incident.status === 'open' || incident.status === 'investigating'"
            size="sm"
            variant="ghost"
            :disabled="saving"
            @click="statusPanel = 'false-positive'"
          >
            判定誤報
          </GButton>
          <GButton
            v-if="incident.status === 'resolved' || incident.status === 'false-positive'"
            size="sm"
            tone="warning"
            :disabled="saving"
            @click="statusPanel = 'reopen'"
          >
            重開事件單
          </GButton>
        </div>
      </section>

      <!-- 狀態轉換表單 -->
      <section v-if="canWrite && statusPanel" class="status-box">
        <template v-if="statusPanel === 'resolve'">
          <h4>結案</h4>
          <GSelect v-model="rootCause" :options="rootCauseOptions" />
          <GTextarea v-model="resolutionText" :rows="3" placeholder="必填:結案說明與處置結果" />
        </template>
        <template v-else-if="statusPanel === 'false-positive'">
          <h4>判定誤報</h4>
          <GTextarea v-model="resolutionText" :rows="3" placeholder="必填:判定為誤報的依據說明" />
        </template>
        <template v-else>
          <h4>重開事件單</h4>
          <GTextarea v-model="reopenReason" :rows="3" placeholder="必填:重開原因" />
        </template>
        <div class="box-actions">
          <GButton size="sm" variant="ghost" @click="statusPanel = null">取消</GButton>
          <GButton size="sm" tone="primary" :loading="saving" @click="confirmStatusChange">確認送出</GButton>
        </div>
      </section>

      <!-- 迷你時間線(§3.9) -->
      <IncidentMiniTimeline :incident="incident" />

      <!-- 基本資訊 -->
      <section class="sec">
        <h4 class="sec-title">事件資訊</h4>
        <div v-if="canWrite" class="meta-form">
          <GInput v-model="editForm.title" maxlength="100" />
          <div class="grid2">
            <GSelect v-model="editForm.severity" :options="severityOptions" />
            <GSelect v-model="editForm.category" :options="categoryOptions" />
            <GInput v-model="editForm.assigneeEmp" placeholder="負責人工號(選填)" maxlength="20" />
            <GInput v-model="editForm.assigneeName" placeholder="負責人姓名(選填)" maxlength="50" />
          </div>
          <div class="box-actions">
            <GButton size="sm" :loading="saving" @click="saveMeta">儲存事件資訊</GButton>
          </div>
        </div>
        <dl v-else class="kv">
          <dt>類別</dt>
          <dd>{{ CATEGORY_LABELS[incident.category] }}</dd>
          <dt>負責人</dt>
          <dd>{{ incident.assignee ? `${incident.assignee.emp} ${incident.assignee.name}` : '未指派' }}</dd>
          <dt v-if="incident.resolution">結案說明</dt>
          <dd v-if="incident.resolution">{{ incident.resolution }}</dd>
        </dl>
        <p v-if="incident.resolution && canWrite" class="resolution-note">
          結案說明({{ incident.rootCause ? ROOT_CAUSE_LABELS[incident.rootCause] : '—' }}):{{ incident.resolution }}
        </p>
      </section>

      <!-- 證據卡片(§3.10) -->
      <section class="sec">
        <h4 class="sec-title">證據快照({{ incident.evidence.length }})</h4>
        <div v-if="incident.evidence.length" class="ev-list">
          <article v-for="ev in incident.evidence" :key="ev.id" class="ev-card">
            <div class="ev-head">
              <GBadge tone="info">{{ SOURCE_LABELS[ev.source] ?? ev.source.toUpperCase() }}</GBadge>
              <GBadge tone="neutral">{{ ev.kind }}</GBadge>
              <span class="ev-summary">{{ ev.summary }}</span>
            </div>
            <div class="ev-meta">
              <span>擷取:{{ ev.capturedBy.emp }} {{ ev.capturedBy.name }} · {{ formatTaipeiTime(ev.capturedAt) }}</span>
              <template v-if="ev.link">
                <GButton
                  v-if="!isEvidenceLinkExpired(ev, Date.now(), incident.retentionDays)"
                  size="sm"
                  variant="ghost"
                  icon="external"
                  @click="jumpLink(ev.link)"
                >
                  回原頁查詢
                </GButton>
                <span v-else class="expired-link" title="原始 log 已超過保留期限,僅保留此快照">回原頁查詢(已超過保留期限)</span>
              </template>
            </div>
            <!-- B4:先顯示摘要欄位,原始 JSON 收在可展開區塊 -->
            <dl v-if="evDigests.get(ev.id)" class="ev-digest">
              <dt>來源</dt>
              <dd>{{ evDigests.get(ev.id)!.source }}</dd>
              <dt>時間範圍</dt>
              <dd>{{ evDigests.get(ev.id)!.timeRange }}</dd>
              <dt>{{ ev.source === 'endpoint' ? '電腦資訊' : '查詢條件' }}</dt>
              <dd>
                <template v-if="evDigests.get(ev.id)!.conditions.length">
                  <span v-for="c in evDigests.get(ev.id)!.conditions" :key="c.key" class="ev-cond">{{ c.key }}={{ c.value }}</span>
                </template>
                <template v-else>—</template>
              </dd>
            </dl>
            <details class="ev-raw">
              <summary>原始資料(JSON)</summary>
              <pre class="ev-json">{{ JSON.stringify(ev.data, null, 2) }}</pre>
            </details>
          </article>
        </div>
        <p v-else class="muted-sm">尚無附加證據</p>
      </section>

      <!-- 不可變處理時間軸(§3.1、§3.10:只新增、不可修改或刪除) -->
      <section class="sec">
        <h4 class="sec-title">處理時間軸({{ incident.entries.length }} · 稽核紀錄不可修改)</h4>
        <ol class="entry-list">
          <li v-for="en in incident.entries" :key="en.id" class="entry-item">
            <div class="entry-head">
              <GBadge :tone="(ENTRY_TYPE_META[en.type] ?? { tone: 'neutral' }).tone">
                {{ (ENTRY_TYPE_META[en.type] ?? { label: en.type }).label }}
              </GBadge>
              <span class="entry-by">{{ en.by.emp }} {{ en.by.name }}</span>
              <span class="entry-at">{{ formatTaipeiTime(en.at) }}</span>
            </div>
            <p v-if="en.text" class="entry-text">{{ en.text }}</p>
          </li>
        </ol>

        <div v-if="canWrite" class="add-entry">
          <div class="entry-controls">
            <GSelect v-model="entryType" :options="entryTypeOptions" />
            <span class="muted-sm">「處置動作」在新建狀態時會自動轉為處理中</span>
          </div>
          <GTextarea v-model="entryText" :rows="3" placeholder="新增處理說明或處置紀錄(純文字,最長 2,000 字,送出後不可修改)" />
          <div class="box-actions">
            <GButton size="sm" tone="primary" :loading="saving" @click="submitEntry">新增紀錄</GButton>
          </div>
        </div>
      </section>
    </div>
  </GDrawer>
</template>

<style scoped>
.pad {
  padding: 16px;
}
.detail {
  display: flex;
  flex-direction: column;
  gap: 16px;
  padding: 4px 0 24px;
}
.conflict-row {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.head-bar {
  display: flex;
  justify-content: space-between;
  align-items: flex-start;
  gap: 12px;
  flex-wrap: wrap;
}
.badges {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}
.meta-sm {
  font-size: 12px;
  color: var(--fg-muted);
}
.status-actions {
  display: flex;
  gap: 6px;
  flex-wrap: wrap;
}
.status-box {
  border: 1px solid var(--border);
  border-radius: 10px;
  padding: 12px;
  display: flex;
  flex-direction: column;
  gap: 10px;
  background: var(--bg-soft, transparent);
}
.status-box h4 {
  margin: 0;
  font-size: 13px;
}
.sec {
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.sec-title {
  margin: 0;
  font-size: 13px;
  font-weight: 600;
  color: var(--fg);
}
.meta-form {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.grid2 {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 8px;
}
.box-actions {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
}
.kv {
  display: grid;
  grid-template-columns: 80px 1fr;
  gap: 6px 12px;
  margin: 0;
  font-size: 13px;
}
.kv dt {
  color: var(--fg-muted);
}
.kv dd {
  margin: 0;
}
.resolution-note {
  margin: 0;
  font-size: 12px;
  color: var(--fg-muted);
  white-space: pre-wrap;
}
.ev-list {
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.ev-card {
  border: 1px solid var(--border);
  border-radius: 10px;
  padding: 10px 12px;
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.ev-head {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}
.ev-summary {
  font-size: 13px;
  font-weight: 600;
}
.ev-meta {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 8px;
  font-size: 12px;
  color: var(--fg-muted);
  flex-wrap: wrap;
}
.expired-link {
  font-size: 12px;
  color: var(--fg-muted);
  opacity: 0.7;
  cursor: not-allowed;
}
.ev-digest {
  display: grid;
  grid-template-columns: auto 1fr;
  gap: 2px 10px;
  margin: 0;
  font-size: 12px;
}
.ev-digest dt {
  color: var(--fg-muted);
}
.ev-digest dd {
  margin: 0;
  display: flex;
  flex-wrap: wrap;
  gap: 4px 8px;
  word-break: break-all;
}
.ev-cond {
  font-family: var(--font-mono, ui-monospace, monospace);
  font-size: 11px;
}
.ev-raw summary {
  cursor: pointer;
  font-size: 12px;
  color: var(--fg-muted);
}
.ev-raw .ev-json {
  margin-top: 6px;
}
.ev-json {
  margin: 0;
  padding: 8px;
  border-radius: 6px;
  background: var(--bg-soft, rgba(128, 128, 128, 0.08));
  font-size: 11px;
  max-height: 160px;
  overflow: auto;
  white-space: pre-wrap;
  word-break: break-all;
}
.entry-list {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.entry-item {
  border-left: 2px solid var(--border);
  padding-left: 10px;
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.entry-head {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 12px;
  flex-wrap: wrap;
}
.entry-by {
  font-weight: 600;
}
.entry-at {
  color: var(--fg-muted);
  font-variant-numeric: tabular-nums;
}
.entry-text {
  margin: 0;
  font-size: 13px;
  white-space: pre-wrap;
  word-break: break-word;
}
.add-entry {
  border-top: 1px solid var(--border);
  padding-top: 12px;
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.entry-controls {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
}
.muted-sm {
  margin: 0;
  font-size: 12px;
  color: var(--fg-muted);
}
</style>
