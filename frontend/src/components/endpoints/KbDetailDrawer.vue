<script setup lang="ts">
/**
 * KB 明細與狀態管理抽屜(KB-1c;docs/WINUPDATE-KB-PLAN.md §6.1、§6.2):
 *   - 微軟資訊(標題、分類、發布日、適用產品、取代關係、CVE、微軟官方連結)
 *   - 依 OS 版本的 SmartIT 推算分布 + 點數字看電腦清單(點電腦名稱跳 SmartIT 端點頁)
 *   - 微軟 Release Health 已知問題
 *   - 公司狀態管理(樂觀鎖 version、暫緩必填原因、核准/暫緩/撤回註明「目前只記錄，派送功能上線後才會作用」、觀察中可勾選建立事件單)
 *   - 不可變狀態歷程
 */
import { computed, ref, watch } from 'vue';
import { describeError } from '@/api/gateway';
import { fmtTime, KNOWN_ISSUE_STATUS_META, safeMsUrl } from '@/api/endpoints';
import {
  KB_CATEGORY_LABEL,
  KB_ENDPOINT_STATE_META,
  KB_RECORD_ONLY_NOTICE,
  KB_RECORD_ONLY_STATUSES,
  KB_SEVERITY_META,
  KB_SOURCE_LABEL,
  KB_STATUS_META,
  type KbCatalogDetailResponse,
  type KbCompanyStatus,
  type KbEndpointListItem,
  type KbEndpointsQuery,
  type KbOsDistributionRow,
  type KbStatusHistoryRecord,
  type UpdateKbStatusPayload,
} from '@/api/kbCatalog';

const props = defineProps<{
  modelValue: boolean;
  detail: KbCatalogDetailResponse | null;
  loading: boolean;
  error: unknown;
  saving: boolean;
  conflictNotice?: string | null;
  canMark: boolean;
  canCreateIncident: boolean;
  epFilters: KbEndpointsQuery;
  epItems: KbEndpointListItem[];
  epTotal: number;
  epTotalPages: number;
  epLoading: boolean;
  epError: unknown;
  epSmartitAvailable: boolean;
  epSmartitNotice: string | null;
  historyItems: KbStatusHistoryRecord[];
}>();

const emit = defineEmits<{
  'update:modelValue': [boolean];
  saveStatus: [kb: string, body: UpdateKbStatusPayload];
  filterEndpoints: [kb: string, patch: Partial<KbEndpointsQuery>];
  gotoEpPage: [kb: string, page: number];
}>();

const statusOptions = (Object.keys(KB_STATUS_META) as KbCompanyStatus[]).map((k) => ({
  value: k,
  label: KB_RECORD_ONLY_STATUSES.includes(k)
    ? `${KB_STATUS_META[k].label}（僅記錄）`
    : KB_STATUS_META[k].label,
}));

const epStateOptions = [
  { value: '', label: '全部狀態' },
  { value: 'installed', label: '已安裝' },
  { value: 'needed', label: '推算需要未裝' },
  { value: 'failed', label: '近期失敗' },
];

const formStatus = ref<KbCompanyStatus>('new');
const formReason = ref('');
const formUntil = ref('');
const formCreateIncident = ref(false);
const formError = ref('');

function localToday(): string {
  const d = new Date();
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}
const minUntilDate = computed(() => localToday());

watch(
  () => props.detail,
  (d) => {
    if (!d) return;
    formStatus.value = d.companyStatus.status;
    formReason.value = d.companyStatus.reason ?? '';
    // 審查 !317:已過期的 until 預填時留空,避免修改其他欄位時被 min=today 擋下
    const rawUntil = d.companyStatus.until ?? '';
    formUntil.value = rawUntil && !d.companyStatus.expired && rawUntil >= minUntilDate.value ? rawUntil : '';
    formCreateIncident.value = false;
    formError.value = '';
  },
  { immediate: true },
);

watch(formStatus, (st) => {
  formError.value = '';
  if (st !== 'observing') formCreateIncident.value = false;
});

const isRecordOnlySelected = computed(() => KB_RECORD_ONLY_STATUSES.includes(formStatus.value));
const officialUrl = computed(() => safeMsUrl(props.detail?.infoUrl));

function submitStatus() {
  if (!props.detail) return;
  formError.value = '';
  const trimmedReason = formReason.value.trim();
  if (formStatus.value === 'paused' && !trimmedReason) {
    formError.value = '將 KB 設為「暫緩」時必須填寫原因';
    return;
  }
  const untilVal = formUntil.value.trim() || null;
  if (untilVal && untilVal < minUntilDate.value) {
    formError.value = '有效日期不能早於今天';
    return;
  }
  const payload: UpdateKbStatusPayload = {
    status: formStatus.value,
    version: props.detail.companyStatus.version,
    reason: trimmedReason || null,
    until: untilVal,
    createIncident: formStatus.value === 'observing' && formCreateIncident.value ? true : undefined,
  };
  emit('saveStatus', props.detail.kb, payload);
}

function pickOsCount(row: KbOsDistributionRow, state: '' | 'installed' | 'needed' | 'failed') {
  if (!props.detail) return;
  emit('filterEndpoints', props.detail.kb, {
    state,
    product: row.product,
    version: row.version ?? '__none__',
  });
}

function clearOsFilter() {
  if (!props.detail) return;
  emit('filterEndpoints', props.detail.kb, { product: '', version: '' });
}
</script>

<template>
  <GDrawer
    :model-value="modelValue"
    :title="detail ? `${detail.kb} 明細` : 'KB 明細'"
    width="760px"
    @update:model-value="emit('update:modelValue', $event)"
  >
    <div v-if="loading && !detail" class="stack">
      <GSkeleton :rows="6" />
    </div>
    <GAlert v-else-if="error" tone="danger">{{ describeError(error) }}</GAlert>

    <div v-else-if="detail" class="stack kb-drawer">
      <div class="head-block">
        <div class="head-top">
          <span class="mono kb-code">{{ detail.kb }}</span>
          <GBadge :tone="KB_STATUS_META[detail.companyStatus.status].tone">
            {{ KB_STATUS_META[detail.companyStatus.status].label }}{{ detail.companyStatus.expired ? '（已過期）' : '' }}
          </GBadge>
          <GBadge v-if="detail.isLcu" tone="info">累積更新 LCU</GBadge>
          <GBadge v-if="detail.category === 'hotpatch'" tone="neutral">Hotpatch（已排除）</GBadge>
          <GBadge v-if="detail.maxSeverity" :tone="KB_SEVERITY_META[detail.maxSeverity].tone">
            {{ KB_SEVERITY_META[detail.maxSeverity].label }}
          </GBadge>
          <a
            v-if="officialUrl"
            :href="officialUrl"
            target="_blank"
            rel="noopener noreferrer"
            class="ms-link xs"
          >
            微軟官方說明 ↗
          </a>
        </div>
        <div class="title-text">{{ detail.title }}</div>
        <div class="meta-line faint xs">
          <span>分類：{{ KB_CATEGORY_LABEL[detail.category] }}</span>
          <span>發布日：{{ detail.publishedAt ?? '—' }}</span>
          <span>來源：{{ KB_SOURCE_LABEL[detail.source] }}</span>
          <span v-if="detail.releaseId">MSRC 月份：{{ detail.releaseId }}</span>
          <span>CVE：{{ detail.cveCount }}</span>
        </div>
      </div>

      <!-- 微軟資訊與取代關係 -->
      <GCard title="微軟資訊與 CVE" icon="info" padding="sm">
        <div class="stack-sm xs">
          <div>
            <span class="faint">適用產品（MSRC）：</span>
            <span v-if="detail.products.length">{{ detail.products.join('、') }}</span>
            <span v-else class="faint">無 MSRC 產品資訊（僅來自 SmartIT 安裝紀錄，無法推算需要未裝台數）</span>
          </div>
          <div v-if="detail.category === 'hotpatch'" class="faint">
            適用範圍：公司未使用 Hotpatch，已排除於 LCU 觀察清單與「推算需要未裝」之外。
          </div>
          <div v-if="detail.supersedes.length">
            <span class="faint">取代舊 KB：</span>
            <span class="mono">{{ detail.supersedes.join('、') }}</span>
          </div>
          <div v-if="detail.supersededBy.length">
            <span class="faint">已被新 KB 取代：</span>
            <span class="mono">{{ detail.supersededBy.join('、') }}</span>
          </div>
          <div v-if="detail.cves.length" class="cve-list">
            <div class="faint">修補 CVE（顯示前 {{ Math.min(detail.cves.length, 20) }} / {{ detail.cveCount }} 筆）：</div>
            <div class="cve-tags">
              <span v-for="c in detail.cves.slice(0, 20)" :key="c.cve" class="cve-chip mono" :title="c.title ?? c.cve">
                {{ c.cve }}
                <template v-if="c.severity">({{ KB_SEVERITY_META[c.severity].label }})</template>
              </span>
            </div>
          </div>
        </div>
      </GCard>

      <!-- 微軟已知問題(Release Health) -->
      <GCard title="微軟已知問題（Release Health）" icon="alert" padding="sm">
        <div v-if="detail.knownIssues.length" class="stack-sm">
          <div v-for="ki in detail.knownIssues" :key="ki.id" class="ki-row">
            <div class="ki-head">
              <GBadge :tone="KNOWN_ISSUE_STATUS_META[ki.status].tone">{{ KNOWN_ISSUE_STATUS_META[ki.status].label }}</GBadge>
              <span class="name">{{ ki.title }}</span>
            </div>
            <a
              v-if="safeMsUrl(ki.sourceUrl)"
              :href="safeMsUrl(ki.sourceUrl)!"
              target="_blank"
              rel="noopener noreferrer"
              class="ms-link xs"
            >
              微軟 Release Health 說明 ↗
            </a>
          </div>
        </div>
        <div v-else class="faint xs">目前微軟 Release Health 無此 KB 的公開已知問題。</div>
      </GCard>

      <!-- 公司狀態管理 -->
      <GCard title="公司狀態標記" icon="edit" padding="sm">
        <div class="stack-sm">
          <GAlert tone="info" icon="info">
            核准 / 暫緩 / 撤回：<b>{{ KB_RECORD_ONLY_NOTICE }}</b>。
          </GAlert>

          <div v-if="detail.companyStatus.incidentId" class="xs">
            關聯事件單：
            <RouterLink
              :to="{ path: '/ops/incidents', query: { id: detail.companyStatus.incidentId } }"
              class="ms-link mono"
            >
              {{ detail.companyStatus.incidentId }}
            </RouterLink>
          </div>

          <GAlert v-if="conflictNotice" tone="warning">{{ conflictNotice }}</GAlert>

          <template v-if="canMark">
            <div class="status-grid">
              <label class="field">
                <span class="label">公司狀態</span>
                <GSelect v-model="formStatus" :options="statusOptions" />
              </label>
              <label class="field">
                <span class="label">有效到（選填）</span>
                <GInput v-model="formUntil" type="date" :min="minUntilDate" />
              </label>
            </div>
            <div v-if="isRecordOnlySelected" class="warn xs">
              提示：「{{ KB_STATUS_META[formStatus].label }}」{{ KB_RECORD_ONLY_NOTICE }}
            </div>
            <label class="field">
              <span class="label">原因 / 備註<span v-if="formStatus === 'paused'" class="danger"> *（暫緩必填）</span></span>
              <GTextarea
                v-model="formReason"
                :rows="2"
                :placeholder="formStatus === 'paused' ? '請填寫暫緩原因（例：等待微軟修補印表機異常）' : '選填備註'"
              />
            </label>
            <div v-if="formStatus === 'observing' && canCreateIncident && !detail.companyStatus.incidentId" class="inc-check">
              <GCheckbox
                v-model="formCreateIncident"
                label="開始觀察時自動建立事件單（來源 Windows 更新，後續狀態變更與已知問題新增會自動寫入時間軸）"
              />
            </div>
            <GAlert v-if="formError" tone="danger">{{ formError }}</GAlert>
            <div class="status-actions">
              <GButton size="sm" variant="primary" icon="save" :loading="saving" @click="submitStatus">
                儲存狀態
              </GButton>
              <span v-if="detail.companyStatus.updatedAt" class="faint xs">
                最後更新：{{ fmtTime(detail.companyStatus.updatedAt) }}
                <template v-if="detail.companyStatus.updatedBy">
                  · {{ detail.companyStatus.updatedBy.name }} ({{ detail.companyStatus.updatedBy.emp }})
                </template>
              </span>
            </div>
          </template>
          <div v-else class="faint xs">
            目前狀態：{{ KB_STATUS_META[detail.companyStatus.status].label }}
            <template v-if="detail.companyStatus.reason"> · {{ detail.companyStatus.reason }}</template>
            <template v-if="detail.companyStatus.until"> · 有效到 {{ detail.companyStatus.until }}</template>
          </div>
        </div>
      </GCard>

      <!-- OS 分布 + 電腦清單 -->
      <GCard
        title="OS 版本分布與電腦清單"
        subtitle="依 SmartIT 安裝紀錄推算；點台數可篩選下方電腦清單"
        icon="layers"
        padding="none"
      >
        <div v-if="!epSmartitAvailable" class="pad">
          <GAlert tone="warning">{{ epSmartitNotice ?? 'SmartIT 暫時無法連線，無法推算安裝分布' }}</GAlert>
        </div>
        <template v-else>
          <div class="tw">
            <table class="tbl">
              <thead>
                <tr>
                  <th>作業系統</th>
                  <th>版本</th>
                  <th class="r">已裝</th>
                  <th class="r">推算需要未裝</th>
                  <th class="r">近期失敗</th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="r in detail.osBreakdown" :key="`${r.product}|${r.version}`">
                  <td>{{ r.product }}</td>
                  <td>{{ r.version ?? '—' }}</td>
                  <td class="r">
                    <button type="button" class="num-link" @click="pickOsCount(r, 'installed')">{{ r.installed }}</button>
                  </td>
                  <td class="r">
                    <button
                      v-if="r.needed !== null"
                      type="button"
                      class="num-link"
                      :class="{ warn: r.needed > 0 }"
                      @click="pickOsCount(r, 'needed')"
                    >
                      {{ r.needed }}
                    </button>
                    <span v-else class="faint">—</span>
                  </td>
                  <td class="r">
                    <button
                      type="button"
                      class="num-link"
                      :class="{ danger: r.failed > 0 }"
                      @click="pickOsCount(r, 'failed')"
                    >
                      {{ r.failed }}
                    </button>
                  </td>
                </tr>
                <tr v-if="!detail.osBreakdown.length">
                  <td colspan="5" class="faint">目前無符合之 SmartIT 端點紀錄</td>
                </tr>
              </tbody>
            </table>
          </div>

          <div class="pad ep-bar">
            <GSelect
              :model-value="epFilters.state ?? ''"
              :options="epStateOptions"
              @update:model-value="emit('filterEndpoints', detail.kb, { state: $event as KbEndpointsQuery['state'] })"
            />
            <GInput
              :model-value="epFilters.q ?? ''"
              icon="search"
              placeholder="篩選電腦 / IP / 部門"
              clearable
              @update:model-value="emit('filterEndpoints', detail.kb, { q: String($event ?? '') })"
            />
            <span v-if="epFilters.product" class="chip xs">
              OS：{{ epFilters.product }} {{ epFilters.version && epFilters.version !== '__none__' ? epFilters.version : '' }}
              <GButton size="sm" variant="ghost" icon="x" @click="clearOsFilter">清除</GButton>
            </span>
          </div>

          <GAlert v-if="epError" tone="danger" class="pad">{{ describeError(epError) }}</GAlert>
          <div class="tw">
            <table class="tbl">
              <thead>
                <tr>
                  <th>電腦名稱</th>
                  <th>使用者 / 部門</th>
                  <th>OS</th>
                  <th>推算狀態</th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="pc in epItems" :key="pc.id">
                  <td>
                    <RouterLink :to="{ path: '/smartit/endpoints', query: { q: pc.computerName } }" class="ms-link">
                      {{ pc.computerName }}
                    </RouterLink>
                    <div class="mono faint xs">{{ pc.ip ?? '—' }}</div>
                  </td>
                  <td>
                    <div>{{ pc.userName ?? pc.userAccount ?? '—' }}</div>
                    <div class="faint xs">{{ pc.department ?? '' }}</div>
                  </td>
                  <td>
                    <div>{{ pc.osProduct }} {{ pc.osVersion ?? '' }}</div>
                    <div class="mono faint xs">{{ pc.osBuild ?? '' }}</div>
                  </td>
                  <td>
                    <GBadge :tone="KB_ENDPOINT_STATE_META[pc.state].tone">
                      {{ KB_ENDPOINT_STATE_META[pc.state].label }}
                    </GBadge>
                  </td>
                </tr>
                <tr v-if="!epLoading && !epItems.length">
                  <td colspan="4" class="faint">沒有符合條件的電腦</td>
                </tr>
                <tr v-if="epLoading && !epItems.length">
                  <td colspan="4" class="faint">載入中…</td>
                </tr>
              </tbody>
            </table>
          </div>
          <div v-if="epTotal" class="pager xs">
            <span class="faint">共 {{ epTotal }} 台 · 第 {{ epFilters.page ?? 1 }} / {{ epTotalPages }} 頁</span>
            <span>
              <GButton
                size="sm"
                variant="ghost"
                :disabled="(epFilters.page ?? 1) <= 1"
                @click="emit('gotoEpPage', detail.kb, (epFilters.page ?? 1) - 1)"
              >
                上一頁
              </GButton>
              <GButton
                size="sm"
                variant="ghost"
                :disabled="(epFilters.page ?? 1) >= epTotalPages"
                @click="emit('gotoEpPage', detail.kb, (epFilters.page ?? 1) + 1)"
              >
                下一頁
              </GButton>
            </span>
          </div>
        </template>
      </GCard>

      <!-- 狀態異動歷程 -->
      <GCard title="狀態異動歷程" icon="clock" padding="none">
        <div class="tw">
          <table class="tbl">
            <thead>
              <tr>
                <th>時間</th>
                <th>操作者</th>
                <th>狀態變更</th>
                <th>原因 / 事件單</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="h in historyItems" :key="h.id">
                <td class="nowrap xs">{{ fmtTime(h.at) }}</td>
                <td class="nowrap xs">{{ h.by.name }} <span class="faint">({{ h.by.emp }})</span></td>
                <td class="nowrap xs">
                  <span v-if="h.fromStatus" class="faint">{{ KB_STATUS_META[h.fromStatus].label }} → </span>
                  <GBadge :tone="KB_STATUS_META[h.toStatus].tone">{{ KB_STATUS_META[h.toStatus].label }}</GBadge>
                </td>
                <td class="xs">
                  <div>{{ h.reason ?? '—' }}</div>
                  <div v-if="h.until" class="faint">有效到：{{ h.until }}</div>
                  <div v-if="h.incidentId">
                    <RouterLink :to="{ path: '/ops/incidents', query: { id: h.incidentId } }" class="ms-link mono">
                      {{ h.incidentId }}
                    </RouterLink>
                  </div>
                </td>
              </tr>
              <tr v-if="!historyItems.length">
                <td colspan="4" class="faint">尚無狀態異動紀錄</td>
              </tr>
            </tbody>
          </table>
        </div>
      </GCard>
    </div>
  </GDrawer>
</template>

<style scoped>
.stack {
  display: flex;
  flex-direction: column;
  gap: 14px;
}
.stack-sm {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.head-block {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.head-top {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.kb-code {
  font-size: 16px;
  font-weight: 700;
}
.title-text {
  font-size: 14px;
  font-weight: 600;
  color: var(--text);
}
.meta-line {
  display: flex;
  gap: 12px;
  flex-wrap: wrap;
}
.ms-link {
  color: var(--c-primary);
  font-weight: 600;
  text-decoration: none;
}
.ms-link:hover {
  text-decoration: underline;
}
.cve-tags {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  margin-top: 4px;
}
.cve-chip {
  padding: 2px 6px;
  border-radius: 6px;
  background: var(--bg-hover, rgba(128, 128, 128, 0.12));
  border: 1px solid var(--border, rgba(128, 128, 128, 0.2));
}
.ki-row {
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding-bottom: 6px;
  border-bottom: 1px solid var(--border, rgba(128, 128, 128, 0.16));
}
.ki-row:last-child {
  border-bottom: 0;
  padding-bottom: 0;
}
.ki-head {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}
.status-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 10px;
}
@media (max-width: 600px) {
  .status-grid {
    grid-template-columns: 1fr;
  }
}
.field {
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.label {
  font-size: 12px;
  color: var(--text-2);
  font-weight: 500;
}
.status-actions {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
}
.pad {
  padding: 10px 14px;
}
.ep-bar {
  display: flex;
  gap: 8px;
  flex-wrap: wrap;
  align-items: center;
  border-top: 1px solid var(--border, rgba(128, 128, 128, 0.16));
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
  vertical-align: top;
}
.tbl th {
  color: var(--text-3);
  font-weight: 500;
  white-space: nowrap;
}
.r {
  text-align: right !important;
}
.nowrap {
  white-space: nowrap;
}
.num-link {
  all: unset;
  cursor: pointer;
  color: var(--c-primary);
  font-weight: 600;
  padding: 1px 4px;
  border-radius: 4px;
}
.num-link:hover {
  text-decoration: underline;
  background: var(--bg-hover, rgba(128, 128, 128, 0.12));
}
.danger {
  color: var(--c-danger);
}
.warn {
  color: var(--c-warning);
}
.name {
  font-weight: 600;
}
.chip {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 2px 8px;
  border-radius: 6px;
  background: var(--bg-hover, rgba(128, 128, 128, 0.12));
}
.pager {
  display: flex;
  justify-content: space-between;
  align-items: center;
  padding: 8px 14px;
}
</style>
