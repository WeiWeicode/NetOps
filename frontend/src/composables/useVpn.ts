/**
 * VPN 使用紀錄頁狀態管理與權限分層載入(VP-4;docs/VPN-REPORT-PLAN.md §5、§5.5、§7)。
 */
import { computed, reactive, ref } from 'vue';
import { can, describeError } from '@/api/gateway';
import { API, UI } from '@/api/perms';
import {
  computePresetRange,
  validateVpnRange,
  vpnApi,
  VPN_TIMELINE_MAX,
  type VpnEndReason,
  type VpnFailuresData,
  type VpnOverviewData,
  type VpnPeopleData,
  type VpnPreset,
  type VpnSessionEvent,
  type VpnSessionItem,
  type VpnSessionSort,
  type VpnSessionsPage,
  type VpnTab,
  type VpnTimelineData,
} from '@/api/vpn';

export function useVpn() {
  const canPersonal = computed(() => can(UI.vpnPersonal) && can(API.vpnSessionRead));
  const canExport = computed(() => can(UI.vpnExport) && can(API.vpnSessionRead));

  const activeTab = ref<VpnTab>('overview');
  const preset = ref<VpnPreset>('7d');
  const initialRange = computePresetRange('7d');
  const from = ref(initialRange.from);
  const to = ref(initialRange.to);

  const filters = reactive({
    account: '',
    region: '',
    machine: '',
    endReason: '' as '' | VpnEndReason,
    sort: 'loginAt:desc' as VpnSessionSort,
    nonCompanyOnly: false,
    failIp: '',
  });

  const rangeError = computed(() => validateVpnRange(from.value, to.value));

  const overview = ref<VpnOverviewData | null>(null);
  const people = ref<VpnPeopleData | null>(null);
  const overviewFailures = ref<VpnFailuresData | null>(null);
  const sessionsPage = ref<VpnSessionsPage | null>(null);
  const timeline = ref<VpnTimelineData | null>(null);
  const failures = ref<VpnFailuresData | null>(null);

  const selectedAccounts = ref<string[]>([]);
  const sessionPaging = reactive({ page: 1, pageSize: 20 });
  const failPaging = reactive({ page: 1, pageSize: 20 });

  const loading = ref(false);
  const exporting = ref(false);
  const error = ref<string | null>(null);
  const exportError = ref<string | null>(null);

  // 單次連線原始事件對話框
  const eventsModalOpen = ref(false);
  const eventsTarget = ref<VpnSessionItem | null>(null);
  const eventsLoading = ref(false);
  const eventsError = ref<string | null>(null);
  const eventsList = ref<VpnSessionEvent[]>([]);

  const visibleTabs = computed<{ value: VpnTab; label: string }[]>(() => {
    const list: { value: VpnTab; label: string }[] = [{ value: 'overview', label: '總覽' }];
    if (canPersonal.value) {
      list.push({ value: 'sessions', label: '連線紀錄' });
      list.push({ value: 'timeline', label: '人員時間軸' });
    }
    list.push({ value: 'failures', label: '登入失敗' });
    return list;
  });

  function setTab(tab: VpnTab) {
    if ((tab === 'sessions' || tab === 'timeline') && !canPersonal.value) {
      activeTab.value = 'overview';
      return;
    }
    activeTab.value = tab;
    void loadActiveTab();
  }

  function applyPreset(p: VpnPreset) {
    preset.value = p;
    if (p !== 'custom') {
      const r = computePresetRange(p);
      from.value = r.from;
      to.value = r.to;
      sessionPaging.page = 1;
      failPaging.page = 1;
      void loadActiveTab();
    }
  }

  async function loadOverview() {
    if (rangeError.value) return;
    loading.value = true;
    error.value = null;
    try {
      const q = { from: from.value, to: to.value, region: filters.region.trim() || undefined };
      const [ov, fl, pp] = await Promise.all([
        vpnApi.overview(q),
        vpnApi.failures({ ...q, page: 1, pageSize: 10 }).catch(() => null),
        canPersonal.value ? vpnApi.people(q) : Promise.resolve(null),
      ]);
      overview.value = ov;
      overviewFailures.value = fl;
      people.value = pp;
    } catch (e) {
      error.value = describeError(e);
    } finally {
      loading.value = false;
    }
  }

  async function loadSessions() {
    if (!canPersonal.value || rangeError.value) return;
    loading.value = true;
    error.value = null;
    try {
      sessionsPage.value = await vpnApi.sessions({
        from: from.value,
        to: to.value,
        account: filters.account.trim() || undefined,
        machine: filters.machine.trim() || undefined,
        region: filters.region.trim() || undefined,
        endReason: filters.endReason || undefined,
        page: sessionPaging.page,
        pageSize: sessionPaging.pageSize,
        sort: filters.sort,
      });
    } catch (e) {
      error.value = describeError(e);
    } finally {
      loading.value = false;
    }
  }

  async function loadTimeline() {
    if (!canPersonal.value || rangeError.value) return;
    loading.value = true;
    error.value = null;
    try {
      const list = selectedAccounts.value.slice(0, VPN_TIMELINE_MAX);
      timeline.value = await vpnApi.timeline({
        from: from.value,
        to: to.value,
        accounts: list.length ? list.join(',') : undefined,
      });
    } catch (e) {
      error.value = describeError(e);
    } finally {
      loading.value = false;
    }
  }

  async function loadFailures() {
    if (rangeError.value) return;
    loading.value = true;
    error.value = null;
    try {
      const common = {
        from: from.value,
        to: to.value,
        region: filters.region.trim() || undefined,
        ip: filters.failIp.trim() || undefined,
        nonCompanyOnly: filters.nonCompanyOnly || undefined,
        page: failPaging.page,
        pageSize: failPaging.pageSize,
      };
      failures.value = canPersonal.value
        ? await vpnApi.failureDetails({ ...common, account: filters.account.trim() || undefined })
        : await vpnApi.failures(common);
    } catch (e) {
      error.value = describeError(e);
    } finally {
      loading.value = false;
    }
  }

  async function loadActiveTab() {
    if (rangeError.value) return;
    if (activeTab.value === 'overview') return loadOverview();
    if (activeTab.value === 'sessions') return loadSessions();
    if (activeTab.value === 'timeline') return loadTimeline();
    return loadFailures();
  }

  function jumpToAccountSessions(account: string) {
    if (!canPersonal.value) return;
    filters.account = account;
    sessionPaging.page = 1;
    setTab('sessions');
  }

  async function openSessionEvents(item: VpnSessionItem) {
    if (!canPersonal.value) return;
    eventsTarget.value = item;
    eventsModalOpen.value = true;
    eventsLoading.value = true;
    eventsError.value = null;
    eventsList.value = [];
    try {
      const res = await vpnApi.sessionEvents({ account: item.account, machine: item.machine, loginAt: item.loginAt });
      eventsList.value = res.events;
    } catch (e) {
      eventsError.value = describeError(e);
    } finally {
      eventsLoading.value = false;
    }
  }

  async function exportXlsx(): Promise<boolean> {
    exportError.value = null;
    if (!canExport.value) {
      exportError.value = '沒有匯出 Excel 權限';
      return false;
    }
    const err = validateVpnRange(from.value, to.value);
    if (err) {
      exportError.value = err;
      return false;
    }
    exporting.value = true;
    try {
      await vpnApi.exportExcel({
        from: from.value,
        to: to.value,
        account: filters.account.trim() || undefined,
        machine: filters.machine.trim() || undefined,
        region: filters.region.trim() || undefined,
        endReason: filters.endReason || undefined,
      });
      return true;
    } catch (e) {
      exportError.value = describeError(e);
      return false;
    } finally {
      exporting.value = false;
    }
  }

  function printOverview() {
    if (typeof window !== 'undefined' && typeof window.print === 'function') {
      window.print();
    }
  }

  return {
    canPersonal,
    canExport,
    activeTab,
    visibleTabs,
    preset,
    from,
    to,
    filters,
    rangeError,
    overview,
    people,
    overviewFailures,
    sessionsPage,
    timeline,
    failures,
    selectedAccounts,
    sessionPaging,
    failPaging,
    loading,
    exporting,
    error,
    exportError,
    eventsModalOpen,
    eventsTarget,
    eventsLoading,
    eventsError,
    eventsList,
    setTab,
    applyPreset,
    loadActiveTab,
    loadOverview,
    loadSessions,
    loadTimeline,
    loadFailures,
    jumpToAccountSessions,
    openSessionEvents,
    exportXlsx,
    printOverview,
  };
}
