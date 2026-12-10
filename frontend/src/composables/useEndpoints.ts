/**
 * 端點電腦 / Windows 更新合規頁的狀態與動作(SI-4;docs/SMARTIT-PLAN.md §8)。兩頁共用:清單、篩選、分頁、明細抽屜、標記。
 *   - 快速切換篩選 / 分頁 / 明細時,較晚回來的舊請求不覆蓋新結果(遞增序號比對)
 *   - lastError:SmartIT 重讀失敗、沿用舊資料時由後端帶回,畫面顯示提醒
 */
import { computed, reactive, ref } from 'vue';
import { ApiError, can } from '@/api/gateway';
import { endpointApi, type EndpointDetail, type EndpointItem, type EndpointQuery, type MarkKind, type SourceError, type WinUpdateSummary } from '@/api/endpoints';
import { API, UI } from '@/api/perms';
import { toast } from '@/ui/feedback';

export function useEndpoints(opts: { withSummary?: boolean; defaults?: EndpointQuery } = {}) {
  const canMark = computed(() => can(UI.winUpdateMark) && can(API.endpointMarkWrite));

  const defaults: EndpointQuery = {
    status: '',
    family: '',
    product: '',
    version: '',
    zone: '',
    av: '',
    hw: '',
    lifecycle: '',
    agentHealth: '',
    agentVersion: '',
    q: '',
    mark: '',
    flag: '',
    failed: '',
    knownIssue: '',
    sort: 'status',
    page: 1,
    pageSize: 50,
    ...opts.defaults,
  };
  const filters = reactive<EndpointQuery>({ ...defaults });

  const items = ref<EndpointItem[]>([]);
  const total = ref(0);
  const generatedAt = ref<string | null>(null);
  const lastError = ref<SourceError | null>(null);
  const loading = ref(false);
  const error = ref<unknown>(null);
  const summary = ref<WinUpdateSummary | null>(null);
  const summaryError = ref<unknown>(null);
  const refreshing = ref(false);
  const saving = ref(false);

  const detail = ref<EndpointDetail | null>(null);
  const detailOpen = ref(false);
  const detailLoading = ref(false);
  const detailError = ref<unknown>(null);

  const totalPages = computed(() => Math.max(1, Math.ceil(total.value / (filters.pageSize ?? 50))));

  let listSeq = 0;
  let summarySeq = 0;
  let detailSeq = 0;

  /** 回傳是否成功 */
  async function loadList(): Promise<boolean> {
    const seq = ++listSeq;
    loading.value = true;
    error.value = null;
    try {
      const r = await endpointApi.list({ ...filters });
      if (seq !== listSeq) return true;
      items.value = r.items;
      total.value = r.total;
      generatedAt.value = r.generatedAt;
      lastError.value = r.lastError ?? null;
      return true;
    } catch (e) {
      if (seq !== listSeq) return false;
      error.value = e;
      items.value = [];
      total.value = 0;
      return false;
    } finally {
      if (seq === listSeq) loading.value = false;
    }
  }

  async function loadSummary(): Promise<boolean> {
    if (!opts.withSummary) return true;
    const seq = ++summarySeq;
    summaryError.value = null;
    try {
      const r = await endpointApi.summary();
      if (seq === summarySeq) summary.value = r;
      return true;
    } catch (e) {
      if (seq === summarySeq) summaryError.value = e;
      return false;
    }
  }

  async function load(): Promise<boolean> {
    const [a, b] = await Promise.all([loadList(), loadSummary()]);
    return a && b;
  }

  function applyFilter() {
    filters.page = 1;
    void loadList();
  }

  function resetFilter() {
    Object.assign(filters, defaults);
    void loadList();
  }

  /** 從摘要卡片 / 表格快速套用篩選 */
  function quickFilter(patch: EndpointQuery) {
    Object.assign(
      filters,
      { status: '', family: '', product: '', version: '', zone: '', av: '', hw: '', lifecycle: '', agentHealth: '', agentVersion: '', mark: '', flag: '', failed: '', knownIssue: '', q: '', sort: defaults.sort },
      patch,
      { page: 1 },
    );
    void loadList();
  }

  function gotoPage(p: number) {
    filters.page = Math.min(Math.max(1, p), totalPages.value);
    void loadList();
  }

  async function refresh() {
    refreshing.value = true;
    try {
      await endpointApi.refresh();
      if (await load()) toast.success('已重新讀取 SmartIT');
      else toast.error('重新讀取後載入失敗', '請稍後再試');
    } catch (e) {
      if (e instanceof ApiError && e.code === 'NETOPS_ENDPOINT_TOO_SOON') {
        const sec = Number((e.details as { retryAfter?: number } | undefined)?.retryAfter);
        toast.info('剛重新整理過', Number.isFinite(sec) && sec > 0 ? `請於 ${Math.ceil(sec)} 秒後再試` : e.message);
      } else {
        toast.fromError(e, '重新讀取失敗');
      }
    } finally {
      refreshing.value = false;
    }
  }

  async function openDetail(id: string) {
    const seq = ++detailSeq;
    detailOpen.value = true;
    detailLoading.value = true;
    detailError.value = null;
    try {
      const d = await endpointApi.get(id);
      if (seq === detailSeq) detail.value = d;
    } catch (e) {
      if (seq !== detailSeq) return;
      detail.value = null;
      detailError.value = e;
    } finally {
      if (seq === detailSeq) detailLoading.value = false;
    }
  }

  async function exportCsv() {
    try {
      await endpointApi.exportCsv({ ...filters });
    } catch (e) {
      toast.fromError(e, '匯出失敗');
    }
  }

  /** 標記;成功回 true(失敗時已顯示錯誤) */
  async function saveMark(id: string, body: { kind: MarkKind; note?: string; until?: string | null; incidentId?: string | null }): Promise<boolean> {
    saving.value = true;
    try {
      await endpointApi.setMark(id, body);
      toast.success('已標記');
      await afterMark(id);
      return true;
    } catch (e) {
      toast.fromError(e, '標記失敗');
      return false;
    } finally {
      saving.value = false;
    }
  }

  /**
   * 建立或併入事件單後的標記連動(MR !246 M1 方案 b):
   *   - 沒有端點標記權限:不呼叫標記 API,回傳 'noop'
   *   - 已有有效標記(有標記且未過期):只回寫 incidentId,標記種類 / 備註 / 有效日期都維持原值,回傳 'linked'
   *   - 沒有標記或標記已過期:不呼叫標記 API、不自動建立或改動標記,回傳 'open-modal' 由畫面開標記對話框並預填 INC 編號
   */
  async function linkIncident(item: EndpointItem, incidentId: string): Promise<'linked' | 'open-modal' | 'noop'> {
    if (!canMark.value) return 'noop';
    if (!item.mark || item.mark.expired) return 'open-modal';
    const ok = await saveMark(item.id, {
      kind: item.mark.kind,
      note: item.mark.note,
      until: item.mark.until,
      incidentId,
    });
    return ok ? 'linked' : 'noop';
  }

  async function clearMark(id: string): Promise<boolean> {
    saving.value = true;
    try {
      await endpointApi.clearMark(id);
      toast.success('已取消標記');
      await afterMark(id);
      return true;
    } catch (e) {
      toast.fromError(e, '取消標記失敗');
      return false;
    } finally {
      saving.value = false;
    }
  }

  async function afterMark(id: string) {
    await load();
    if (detailOpen.value && detail.value?.id === id) await openDetail(id);
  }

  return {
    canMark,
    filters,
    items,
    total,
    totalPages,
    generatedAt,
    lastError,
    loading,
    error,
    summary,
    summaryError,
    refreshing,
    saving,
    detail,
    detailOpen,
    detailLoading,
    detailError,
    load,
    loadList,
    applyFilter,
    resetFilter,
    quickFilter,
    gotoPage,
    refresh,
    openDetail,
    exportCsv,
    saveMark,
    linkIncident,
    clearMark,
  };
}
