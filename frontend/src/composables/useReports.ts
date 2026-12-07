/**
 * 管理報告頁狀態與動作(RP-3;docs/INCIDENT-REPORT-PLAN.md §4.5、§4.8)。
 */
import { computed, ref } from 'vue';
import { ApiError, can, describeError } from '@/api/gateway';
import { API, UI } from '@/api/perms';
import {
  reportApi,
  type ReportRecord,
  type ReportSummaryItem,
  type ReportType,
  type RollupStatusSummary,
} from '@/api/report';

export function useReports() {
  const canManage = computed(() => can(UI.reportManage) && can(API.reportWrite));
  const reportType = ref<ReportType>('weekly');
  const items = ref<ReportSummaryItem[]>([]);
  const selectedPeriod = ref<string>('');
  const detail = ref<ReportRecord | null>(null);
  const loading = ref(false);
  const detailLoading = ref(false);
  const saving = ref(false);
  const aiLoading = ref(false);
  const error = ref<string | null>(null);
  const versionConflict = ref(false);

  const rollupStatus = ref<RollupStatusSummary | null>(null);
  const rollupLoading = ref(false);
  const backfillMsg = ref<string | null>(null);

  async function fetchList() {
    return canManage.value ? reportApi.listDrafts(reportType.value) : reportApi.list(reportType.value);
  }

  async function refreshList() {
    loading.value = true;
    error.value = null;
    try {
      const res = await fetchList();
      items.value = res.items;
      if (res.items.length > 0) {
        if (!res.items.some((i) => i.periodKey === selectedPeriod.value)) {
          selectedPeriod.value = res.items[0]!.periodKey;
        }
        await loadDetail(selectedPeriod.value);
      } else {
        selectedPeriod.value = '';
        detail.value = null;
      }
    } catch (e) {
      error.value = describeError(e);
    } finally {
      loading.value = false;
    }
  }

  async function loadDetail(periodKey: string) {
    if (!periodKey) return;
    selectedPeriod.value = periodKey;
    detailLoading.value = true;
    error.value = null;
    versionConflict.value = false;
    try {
      detail.value = canManage.value
        ? await reportApi.getDraft(reportType.value, periodKey)
        : await reportApi.get(reportType.value, periodKey);
    } catch (e) {
      error.value = describeError(e);
      detail.value = null;
    } finally {
      detailLoading.value = false;
    }
  }

  async function regenerate(periodKey: string) {
    saving.value = true;
    error.value = null;
    try {
      const rec = await reportApi.regenerate(reportType.value, periodKey);
      detail.value = rec;
      selectedPeriod.value = rec.periodKey;
      const listRes = await fetchList();
      items.value = listRes.items;
    } catch (e) {
      error.value = describeError(e);
    } finally {
      saving.value = false;
    }
  }

  async function saveSummary(summary: string) {
    if (!detail.value) return;
    saving.value = true;
    error.value = null;
    versionConflict.value = false;
    try {
      detail.value = await reportApi.updateSummary(detail.value.type, detail.value.periodKey, {
        version: detail.value.version,
        summary: summary.trim() || null,
      });
    } catch (e) {
      if (e instanceof ApiError && e.code === 'NETOPS_REPORT_VERSION_CONFLICT') {
        versionConflict.value = true;
      }
      error.value = describeError(e);
    } finally {
      saving.value = false;
    }
  }

  async function requestAiDraft(): Promise<string | null> {
    if (!detail.value) return null;
    aiLoading.value = true;
    error.value = null;
    try {
      const { jobId } = await reportApi.aiDraft(detail.value.type, detail.value.periodKey);
      for (let i = 0; i < 180; i++) {
        const job = await reportApi.getJob<{ draft?: string }>(jobId);
        if (job.status === 'done') return job.result?.draft ?? '';
        if (job.status === 'failed' || job.status === 'cancelled') {
          error.value = job.error?.message || 'AI 擬稿失敗';
          return null;
        }
        await new Promise((r) => setTimeout(r, 1000));
      }
      error.value = 'AI 擬稿逾時，請稍後再試';
      return null;
    } catch (e) {
      error.value = describeError(e);
      return null;
    } finally {
      aiLoading.value = false;
    }
  }

  async function publish() {
    if (!detail.value) return;
    saving.value = true;
    error.value = null;
    try {
      detail.value = await reportApi.publish(detail.value.type, detail.value.periodKey);
      const listRes = await fetchList();
      items.value = listRes.items;
    } catch (e) {
      error.value = describeError(e);
    } finally {
      saving.value = false;
    }
  }

  async function unpublish() {
    if (!detail.value) return;
    saving.value = true;
    error.value = null;
    try {
      detail.value = await reportApi.unpublish(detail.value.type, detail.value.periodKey);
      const listRes = await fetchList();
      items.value = listRes.items;
    } catch (e) {
      error.value = describeError(e);
    } finally {
      saving.value = false;
    }
  }

  async function loadRollupStatus() {
    rollupLoading.value = true;
    try {
      rollupStatus.value = await reportApi.rollupStatus();
    } catch (e) {
      error.value = describeError(e);
    } finally {
      rollupLoading.value = false;
    }
  }

  async function startBackfill(days = 30) {
    rollupLoading.value = true;
    backfillMsg.value = null;
    try {
      const res = await reportApi.rollupBackfill({ days });
      // B8:後端依資料保留期縮短範圍時,說明實際區間比要求的短
      const shortened = res.totalDays < days ? `，已依資料保留期縮短（要求 ${days} 天）` : '';
      backfillMsg.value = `已啟動回補工作 ${res.jobId}（${res.from} ~ ${res.to}，共 ${res.totalDays} 天${shortened}）`;
    } catch (e) {
      error.value = describeError(e);
    } finally {
      rollupLoading.value = false;
    }
  }

  return {
    canManage,
    reportType,
    items,
    selectedPeriod,
    detail,
    loading,
    detailLoading,
    saving,
    aiLoading,
    error,
    versionConflict,
    rollupStatus,
    rollupLoading,
    backfillMsg,
    refreshList,
    loadDetail,
    regenerate,
    saveSummary,
    requestAiDraft,
    publish,
    unpublish,
    loadRollupStatus,
    startBackfill,
  };
}
