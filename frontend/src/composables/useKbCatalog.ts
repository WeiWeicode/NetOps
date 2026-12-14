/**
 * Windows 更新 KB 目錄邏輯層(KB-1c;docs/WINUPDATE-KB-PLAN.md §6.1、§6.2):
 *   - 非同步載入(清單 / 明細 / 電腦分布 / 歷程)各自有獨立 seq 序號防護,避免舊請求覆寫新結果
 *   - 權限檢查:canMark 看 UI.winUpdateKbMark / API.kbCatalogWrite;canCreateIncident 看 UI.incidentWrite / API.incidentWrite
 */
import { computed, reactive, ref } from 'vue';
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
  const canMark = computed(() => can(UI.winUpdateKbMark) || can(API.kbCatalogWrite));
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
    detailOpen.value = true;
    detail.value = null;
    detailError.value = null;
    detailLoading.value = true;
    epFilters.state = initialEpFilter?.state ?? '';
    epFilters.product = initialEpFilter?.product ?? '';
    epFilters.version = initialEpFilter?.version ?? '';
    epFilters.q = initialEpFilter?.q ?? '';
    epFilters.page = 1;
    epItems.value = [];
    epTotal.value = 0;
    historyItems.value = [];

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
    saving.value = true;
    try {
      const res = await kbCatalogApi.setStatus(kb, body);
      toast.success(
        res.createdIncidentId
          ? `已更新 ${kb} 狀態並建立事件單 ${res.createdIncidentId}`
          : `已更新 ${kb} 公司狀態`,
      );
      await loadList();
      if (detailOpen.value && detail.value?.kb === kb) {
        const refreshed = await kbCatalogApi.get(kb);
        detail.value = refreshed;
        historyItems.value = refreshed.history;
      }
      return true;
    } catch (e) {
      toast.fromError(e, '更新 KB 狀態失敗');
      return false;
    } finally {
      saving.value = false;
    }
  }

  async function refreshCatalog() {
    refreshing.value = true;
    try {
      const r = await kbCatalogApi.refresh();
      toast.success(`已更新 MSRC 目錄（${r.kbCount} 筆 KB，成功 ${r.releasesOk}/${r.releasesTotal} 個月）`);
      await loadList();
    } catch (e) {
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
