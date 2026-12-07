/**
 * 事件處理頁狀態與動作(IR-2;docs/INCIDENT-REPORT-PLAN.md §3.5、§3.10)。
 */
import { computed, reactive, ref } from 'vue';
import { ApiError, can, describeError } from '@/api/gateway';
import {
  currentTaipeiMonth,
  incidentApi,
  shiftTimelineAnchor,
  shiftYearMonth,
  taipeiDayUtcRange,
  timelineRangeBounds,
  type CalendarDay,
  type CreateIncidentPayload,
  type IncidentDetail,
  type IncidentRecord,
  type IncidentStats,
  type TimelineGroupBy,
  type TimelineItem,
  type TimelineZoom,
  type UpdateIncidentPayload,
} from '@/api/incident';
import { API, UI } from '@/api/perms';

function currentWeekUtcRange(now = new Date()): { from: string; to: string } {
  // 以台灣時間(UTC+8)週一 00:00 為本週起點(企劃 §4.2、Q12)
  const taipeiMs = now.getTime() + 8 * 3_600_000;
  const t = new Date(taipeiMs);
  const dow = (t.getUTCDay() + 6) % 7; // 0 = 週一
  const mondayStartTaipeiMs = Date.UTC(t.getUTCFullYear(), t.getUTCMonth(), t.getUTCDate() - dow, 0, 0, 0, 0);
  const fromUtc = new Date(mondayStartTaipeiMs - 8 * 3_600_000);
  return { from: fromUtc.toISOString(), to: now.toISOString() };
}

export function useIncidents() {
  const canWrite = computed(() => can(UI.incidentWrite) && can(API.incidentWrite));

  const filters = reactive({
    status: '',
    severity: '',
    category: '',
    source: '',
    q: '',
    from: '',
    to: '',
    page: 1,
    pageSize: 20,
  });
  /** 從日曆點某一天帶入清單篩選時記錄 YYYY-MM-DD(供畫面顯示與清除) */
  const dayFilter = ref<string | null>(null);

  const items = ref<IncidentRecord[]>([]);
  const total = ref(0);
  const stats = ref<IncidentStats | null>(null);
  const loading = ref(false);
  const error = ref<string | null>(null);

  // IR-3:時間線(甘特圖)狀態
  const timelineZoom = ref<TimelineZoom>('month');
  const timelineGroupBy = ref<TimelineGroupBy>('source');
  const timelineAnchorMs = ref<number>(Date.now());
  const timelineRange = computed(() => timelineRangeBounds(timelineZoom.value, timelineAnchorMs.value));
  const timelineItems = ref<TimelineItem[]>([]);
  const timelineTruncated = ref(false);
  const timelineLoading = ref(false);
  const timelineError = ref<string | null>(null);

  // IR-3:日曆狀態
  const calendarMonth = ref<string>(currentTaipeiMonth());
  const calendarDays = ref<CalendarDay[]>([]);
  const calendarLoading = ref(false);
  const calendarError = ref<string | null>(null);

  const selectedId = ref<string | null>(null);
  const drawerOpen = ref(false);
  const detail = ref<IncidentDetail | null>(null);
  const detailLoading = ref(false);
  const detailError = ref<string | null>(null);
  const versionConflict = ref(false);
  const saving = ref(false);

  const openCount = computed(() => (stats.value ? stats.value.open + stats.value.investigating : null));
  const totalPages = computed(() => Math.max(1, Math.ceil(total.value / filters.pageSize)));

  async function refreshList() {
    loading.value = true;
    error.value = null;
    try {
      const week = currentWeekUtcRange();
      const [listRes, statsRes] = await Promise.all([
        incidentApi.list({
          status: filters.status || undefined,
          severity: filters.severity || undefined,
          category: filters.category || undefined,
          source: filters.source || undefined,
          q: filters.q.trim() || undefined,
          from: filters.from || undefined,
          to: filters.to || undefined,
          page: filters.page,
          pageSize: filters.pageSize,
        }),
        incidentApi.stats(week.from, week.to),
      ]);
      items.value = listRes.items;
      total.value = listRes.total;
      stats.value = statsRes;
    } catch (e) {
      error.value = describeError(e);
    } finally {
      loading.value = false;
    }
  }

  async function openDetail(id: string) {
    selectedId.value = id;
    drawerOpen.value = true;
    versionConflict.value = false;
    detailError.value = null;
    detailLoading.value = true;
    try {
      detail.value = await incidentApi.get(id);
    } catch (e) {
      detailError.value = describeError(e);
      detail.value = null;
    } finally {
      detailLoading.value = false;
    }
  }

  async function reloadDetail() {
    if (!selectedId.value) return;
    await openDetail(selectedId.value);
  }

  async function create(payload: CreateIncidentPayload): Promise<IncidentDetail> {
    saving.value = true;
    try {
      const created = await incidentApi.create(payload);
      await refreshList();
      selectedId.value = created.id;
      detail.value = created;
      drawerOpen.value = true;
      versionConflict.value = false;
      detailError.value = null;
      return created;
    } finally {
      saving.value = false;
    }
  }

  async function update(payload: UpdateIncidentPayload): Promise<IncidentDetail | null> {
    if (!detail.value) return null;
    saving.value = true;
    detailError.value = null;
    versionConflict.value = false;
    try {
      const updated = await incidentApi.update(detail.value.id, payload);
      detail.value = updated;
      await refreshList();
      return updated;
    } catch (e) {
      if (e instanceof ApiError && e.code === 'NETOPS_INCIDENT_VERSION_CONFLICT') {
        versionConflict.value = true;
      }
      detailError.value = describeError(e);
      return null;
    } finally {
      saving.value = false;
    }
  }

  async function addEntry(type: 'note' | 'action', text: string): Promise<boolean> {
    if (!detail.value) return false;
    saving.value = true;
    detailError.value = null;
    try {
      const res = await incidentApi.addEntry(detail.value.id, { type, text });
      detail.value = res.incident;
      await refreshList();
      return true;
    } catch (e) {
      detailError.value = describeError(e);
      return false;
    } finally {
      saving.value = false;
    }
  }

  async function refreshTimeline() {
    timelineLoading.value = true;
    timelineError.value = null;
    try {
      const bounds = timelineRange.value;
      const res = await incidentApi.timeline({
        from: bounds.from,
        to: bounds.to,
        status: filters.status || undefined,
        severity: filters.severity || undefined,
        category: filters.category || undefined,
        source: filters.source || undefined,
        q: filters.q.trim() || undefined,
      });
      timelineItems.value = res.items;
      timelineTruncated.value = res.truncated;
    } catch (e) {
      timelineError.value = describeError(e);
    } finally {
      timelineLoading.value = false;
    }
  }

  function shiftTimeline(dir: -1 | 1) {
    timelineAnchorMs.value = shiftTimelineAnchor(timelineZoom.value, timelineAnchorMs.value, dir);
    void refreshTimeline();
  }

  function jumpTimelineToday() {
    timelineAnchorMs.value = Date.now();
    void refreshTimeline();
  }

  async function refreshCalendar() {
    calendarLoading.value = true;
    calendarError.value = null;
    try {
      const res = await incidentApi.calendar(calendarMonth.value);
      calendarDays.value = res.days;
    } catch (e) {
      calendarError.value = describeError(e);
    } finally {
      calendarLoading.value = false;
    }
  }

  function shiftCalendarMonth(delta: number) {
    calendarMonth.value = shiftYearMonth(calendarMonth.value, delta);
    void refreshCalendar();
  }

  function jumpCalendarThisMonth() {
    calendarMonth.value = currentTaipeiMonth();
    void refreshCalendar();
  }

  function filterByDay(day: string) {
    const range = taipeiDayUtcRange(day);
    dayFilter.value = day;
    filters.from = range.from;
    filters.to = range.to;
    filters.page = 1;
    void refreshList();
  }

  function clearDayFilter() {
    dayFilter.value = null;
    filters.from = '';
    filters.to = '';
    filters.page = 1;
    void refreshList();
  }

  function resetFilters() {
    filters.status = '';
    filters.severity = '';
    filters.category = '';
    filters.source = '';
    filters.q = '';
    filters.from = '';
    filters.to = '';
    dayFilter.value = null;
    filters.page = 1;
  }

  return {
    canWrite,
    filters,
    dayFilter,
    items,
    total,
    stats,
    openCount,
    totalPages,
    loading,
    error,
    selectedId,
    drawerOpen,
    detail,
    detailLoading,
    detailError,
    versionConflict,
    saving,
    timelineZoom,
    timelineGroupBy,
    timelineAnchorMs,
    timelineRange,
    timelineItems,
    timelineTruncated,
    timelineLoading,
    timelineError,
    calendarMonth,
    calendarDays,
    calendarLoading,
    calendarError,
    refreshList,
    refreshTimeline,
    shiftTimeline,
    jumpTimelineToday,
    refreshCalendar,
    shiftCalendarMonth,
    jumpCalendarThisMonth,
    filterByDay,
    clearDayFilter,
    openDetail,
    reloadDetail,
    create,
    update,
    addEntry,
    resetFilters,
  };
}
