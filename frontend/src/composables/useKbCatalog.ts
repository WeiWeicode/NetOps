/**
 * Windows 更新 KB 目錄邏輯層(KB-1c;docs/WINUPDATE-KB-PLAN.md §6.1、§6.2):
 *   - 非同步載入(清單 / 明細 / 電腦分布 / 歷程)各自有獨立 seq 序號防護,避免舊請求覆寫新結果
 *   - 權限檢查:canMark 僅看 UI.winUpdateKbMark;canCreateIncident 看 UI.incidentWrite / API.incidentWrite
 */
import { computed, getCurrentScope, onScopeDispose, reactive, ref } from 'vue';
import { can } from '@/api/gateway';
import {
  kbCatalogApi,
  type KbCatalogDetailResponse,
  type KbCatalogItemView,
  type KbCatalogQuery,
  type KbCatalogSourcesMeta,
  type KbCatalogSummary,
  type KbEndpointListItem,
  type KbEndpointsQuery,
  type KbStatusHistoryRecord,
  type LegacyUnsupportedBlock,
  type UpdateKbStatusPayload,
} from '@/api/kbCatalog';
import { API, UI } from '@/api/perms';
import { toast } from '@/ui/feedback';

export function useKbCatalog() {
  const canRead = computed(() => can(API.kbCatalogRead));
  const canMark = computed(() => can(UI.winUpdateKbMark));
  const canCreateIncident = computed(() => can(UI.incidentWrite) || can(API.incidentWrite));

  const filters = reactive<KbCatalogQuery>({
    status: '',
    category: '',
    severity: '',
    hasKnownIssue: '',
    source: '',
    q: '',
    sort: 'publishedAt',
    page: 1,
    pageSize: 50,
  });

  const summary = ref<KbCatalogSummary | null>(null);
  const items = ref<KbCatalogItemView[]>([]);
  const total = ref(0);
  const legacyUnsupported = ref<LegacyUnsupportedBlock>({
    count: 0,
    recommendation: '',
    items: [],
  });
  const sources = ref<KbCatalogSourcesMeta | null>(null);
  const loading = ref(false);
  const error = ref<unknown>(null);
  const refreshing = ref(false);
  const cooldownRemaining = ref(0);
  const conflictNotice = ref<string | null>(null);

  let cooldownTimer: ReturnType<typeof setInterval> | null = null;

  function stopCooldownTimer() {
    if (cooldownTimer !== null) {
      clearInterval(cooldownTimer);
      cooldownTimer = null;
    }
  }

  function startCooldown(seconds: number) {
    const sec = Math.ceil(Number(seconds));
    if (!Number.isFinite(sec) || sec <= 0) return;
    cooldownRemaining.value = sec;
    stopCooldownTimer();
    cooldownTimer = setInterval(() => {
      if (cooldownRemaining.value <= 1) {
        cooldownRemaining.value = 0;
        stopCooldownTimer();
      } else {
        cooldownRemaining.value -= 1;
      }
    }, 1000);
  }

  if (getCurrentScope()) {
    onScopeDispose(stopCooldownTimer);
  }

  function extractRetryAfter(err: unknown): number {
    if (!err || typeof err !== 'object') return 0;
    const e = err as { status?: unknown; code?: unknown; details?: unknown };
    if (e.status !== 429 && e.code !== 'NETOPS_KB_CATALOG_COOLDOWN') return 0;
    if (e.details && typeof e.details === 'object') {
      const ra = Number((e.details as { retryAfter?: unknown }).retryAfter);
      if (Number.isFinite(ra) && ra > 0) return Math.ceil(ra);
    }
    return 0;
  }

  function isVersionConflict(err: unknown): boolean {
    if (!err || typeof err !== 'object') return false;
    const e = err as { status?: unknown; code?: unknown };
    return e.status === 409 || e.code === 'NETOPS_KB_STATUS_VERSION_CONFLICT';
  }

  const detailOpen = ref(false);
  const detail = ref<KbCatalogDetailResponse | null>(null);
  const detailLoading = ref(false);
  const detailError = ref<unknown>(null);
  const saving = ref(false);

  const epFilters = reactive<KbEndpointsQuery>({
    state: '',
    product: '',
    version: '',
    q: '',
    page: 1,
    pageSize: 50,
  });
  const epItems = ref<KbEndpointListItem[]>([]);
  const epTotal = ref(0);
  const epLoading = ref(false);
  const epError = ref<unknown>(null);
  const epSmartitAvailable = ref(true);
  const epSmartitNotice = ref<string | null>(null);

  const historyItems = ref<KbStatusHistoryRecord[]>([]);
  const historyLoading = ref(false);
  const historyError = ref<unknown>(null);

  const totalPages = computed(() => Math.max(1, Math.ceil(total.value / (filters.pageSize || 50))));
  const epTotalPages = computed(() => Math.max(1, Math.ceil(epTotal.value / (epFilters.pageSize || 50))));

  let listSeq = 0;
  let detailSeq = 0;
  let endpointsSeq = 0;
  let historySeq = 0;

  async function loadList() {
    const seq = ++listSeq;
    loading.value = true;
    error.value = null;
    try {
      const r = await kbCatalogApi.list({ ...filters });
      if (seq !== listSeq) return;
      summary.value = r.summary;
      items.value = r.items;
      total.value = r.total;
      legacyUnsupported.value = r.legacyUnsupported;
      sources.value = r.sources;
      const serverCool = r.sources?.msrc?.cooldownRemainingSec ?? 0;
      if (serverCool > 0) startCooldown(serverCool);
    } catch (e) {
      if (seq === listSeq) error.value = e;
    } finally {
      if (seq === listSeq) loading.value = false;
    }
  }

  function applyFilter() {
    filters.page = 1;
    void loadList();
  }

  function quickFilter(patch: Partial<KbCatalogQuery>) {
    filters.status = '';
    filters.category = '';
    filters.severity = '';
    filters.hasKnownIssue = '';
    filters.source = '';
    filters.q = '';
    Object.assign(filters, patch);
    filters.page = 1;
    void loadList();
  }

  function resetFilter() {
    quickFilter({ sort: 'publishedAt' });
  }

  function gotoPage(p: number) {
    filters.page = Math.max(1, Math.min(totalPages.value, p));
    void loadList();
  }

  async function loadEndpoints(kb: string) {
    const seq = ++endpointsSeq;
    epLoading.value = true;
    epError.value = null;
    try {
      const r = await kbCatalogApi.endpoints(kb, { ...epFilters });
      if (seq !== endpointsSeq) return;
      epItems.value = r.items;
      epTotal.value = r.total;
      epSmartitAvailable.value = r.smartitAvailable;
      epSmartitNotice.value = r.smartitNotice;
    } catch (e) {
      if (seq === endpointsSeq) epError.value = e;
    } finally {
      if (seq === endpointsSeq) epLoading.value = false;
    }
  }

  async function loadHistory(kb: string) {
    const seq = ++historySeq;
    historyLoading.value = true;
    historyError.value = null;
    try {
      const r = await kbCatalogApi.history(kb, 200);
      if (seq !== historySeq) return;
      historyItems.value = r.items;
    } catch (e) {
      if (seq === historySeq) historyError.value = e;
    } finally {
      if (seq === historySeq) historyLoading.value = false;
    }
  }

  async function openDetail(kb: string, initialEpFilter?: Partial<KbEndpointsQuery>) {
    const seq = ++detailSeq;
    // 審查 !317:切換明細開頭即遞增 endpointsSeq / historySeq,作廢前一個 KB 尚未返回的請求
    ++endpointsSeq;
    ++historySeq;
    detailOpen.value = true;
    detail.value = null;
    detailError.value = null;
    detailLoading.value = true;
    conflictNotice.value = null;
    epFilters.state = initialEpFilter?.state ?? '';
    epFilters.product = initialEpFilter?.product ?? '';
    epFilters.version = initialEpFilter?.version ?? '';
    epFilters.q = initialEpFilter?.q ?? '';
    epFilters.page = 1;
    epItems.value = [];
    epTotal.value = 0;
    epLoading.value = false;
    epError.value = null;
    historyItems.value = [];
    historyLoading.value = false;
    historyError.value = null;

    try {
      const r = await kbCatalogApi.get(kb);
      if (seq !== detailSeq) return;
      detail.value = r;
      historyItems.value = r.history;
      void loadEndpoints(r.kb);
    } catch (e) {
      if (seq === detailSeq) detailError.value = e;
    } finally {
      if (seq === detailSeq) detailLoading.value = false;
    }
  }

  function filterEndpoints(kb: string, patch: Partial<KbEndpointsQuery>) {
    Object.assign(epFilters, patch);
    epFilters.page = 1;
    void loadEndpoints(kb);
  }

  function gotoEpPage(kb: string, p: number) {
    epFilters.page = Math.max(1, Math.min(epTotalPages.value, p));
    void loadEndpoints(kb);
  }

  async function saveStatus(kb: string, body: UpdateKbStatusPayload): Promise<boolean> {
    // 審查 !317:記住儲存前 detailSeq,避免儲存期間切換抽屜被舊 KB 的 get(kb) 覆蓋
    const seqBefore = detailSeq;
    saving.value = true;
    conflictNotice.value = null;
    try {
      const res = await kbCatalogApi.setStatus(kb, body);
      toast.success(
        res.createdIncidentId
          ? `已更新 ${kb} 狀態並建立事件單 ${res.createdIncidentId}`
          : `已更新 ${kb} 公司狀態`,
      );
      await loadList();
      if (seqBefore === detailSeq && detailOpen.value && detail.value?.kb === kb) {
        const refreshSeq = ++detailSeq;
        const refreshed = await kbCatalogApi.get(kb);
        if (refreshSeq === detailSeq && detailOpen.value) {
          detail.value = refreshed;
          historyItems.value = refreshed.history;
        }
      }
      return true;
    } catch (e) {
      // B7: 409 版本衝突後自動重讀該 KB 最新狀態並提示使用者確認
      if (isVersionConflict(e) && seqBefore === detailSeq && detailOpen.value && detail.value?.kb === kb) {
        try {
          const refreshSeq = ++detailSeq;
          const refreshed = await kbCatalogApi.get(kb);
          if (refreshSeq === detailSeq && detailOpen.value) {
            detail.value = refreshed;
            historyItems.value = refreshed.history;
            conflictNotice.value = 'KB 狀態已被其他人更新，已自動重新載入最新狀態，請確認後再儲存。';
          }
          void loadList();
          toast.warning('KB 狀態已被其他人更新，已自動重新載入最新狀態');
          return false;
        } catch {
          // 重讀失敗時退回原本錯誤提示
        }
      }
      toast.fromError(e, '更新 KB 狀態失敗');
      return false;
    } finally {
      saving.value = false;
    }
  }

  async function refreshCatalog() {
    if (refreshing.value || cooldownRemaining.value > 0) return;
    refreshing.value = true;
    try {
      // 審查 !316 M2 + B6 + S2:後端立即回 202 並帶 retryAfter,前端啟動冷卻倒數停用按鈕
      const res = await kbCatalogApi.refresh();
      if (res?.retryAfter && res.retryAfter > 0) {
        startCooldown(res.retryAfter);
      }
      toast.info('已送出，約 1–3 分鐘後重新整理查看資料日期');
    } catch (e) {
      const retryAfter = extractRetryAfter(e);
      if (retryAfter > 0) startCooldown(retryAfter);
      toast.fromError(e, '更新 MSRC 目錄失敗');
    } finally {
      refreshing.value = false;
    }
  }

  async function exportCsv() {
    try {
      const { page: _p, pageSize: _ps, ...q } = filters;
      await kbCatalogApi.exportCsv(q);
      toast.success('已下載 KB 目錄 CSV');
    } catch (e) {
      toast.fromError(e, '匯出 KB 目錄 CSV 失敗');
    }
  }

  return {
    canRead,
    canMark,
    canCreateIncident,
    filters,
    summary,
    items,
    total,
    totalPages,
    legacyUnsupported,
    sources,
    loading,
    error,
    refreshing,
    cooldownRemaining,
    conflictNotice,
    detailOpen,
    detail,
    detailLoading,
    detailError,
    saving,
    epFilters,
    epItems,
    epTotal,
    epTotalPages,
    epLoading,
    epError,
    epSmartitAvailable,
    epSmartitNotice,
    historyItems,
    historyLoading,
    historyError,
    loadList,
    applyFilter,
    quickFilter,
    resetFilter,
    gotoPage,
    openDetail,
    loadEndpoints,
    filterEndpoints,
    gotoEpPage,
    loadHistory,
    saveStatus,
    refreshCatalog,
    exportCsv,
  };
}
