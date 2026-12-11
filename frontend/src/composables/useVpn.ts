/**
 * VPN 使用紀錄頁狀態管理與權限分層載入(VP-4 / AO-4 V1–V5;docs/VPN-REPORT-PLAN.md §5、docs/AD-OBJECT-VPN-PLAN.md §6)。
 */
import { computed, reactive, ref } from 'vue';
import { isNotSyncedError } from '@/api/adObjects';
import { can, describeError } from '@/api/gateway';
import { API, UI } from '@/api/perms';
import {
  computePresetRange,
  validateVpnExportRange,
  validateVpnQueryRange,
  vpnApi,
  VPN_TIMELINE_MAX,
  type VpnConsistencyCheckResponse,
  type VpnEndReason,
  type VpnFailuresData,
  type VpnGroupMembersResponse,
  type VpnGroupsResponse,
  type VpnGroupStatsItem,
  type VpnOverviewData,
  type VpnPeopleData,
  type VpnPermissionReviewResponse,
  type VpnPreset,
  type VpnSessionEvent,
  type VpnSessionItem,
  type VpnSessionSort,
  type VpnSessionsPage,
  type VpnTab,
  type VpnTimelineData,
  type VpnUsageAuditResponse,
} from '@/api/vpn';

export function useVpn() {
  const canPersonal = computed(() => can(UI.vpnPersonal) && can(API.vpnSessionRead));
  const canAdObjects = computed(() => canPersonal.value && can(API.adObjectRead));
  const canExport = computed(() => can(UI.vpnExport) && can(API.vpnSessionRead));
  const canAi = computed(() => can(UI.vpnAi) && can(API.aiUse));
  const canEditVpnGroup = computed(() => can(UI.adVpnGroupWrite) && can(API.adObjectWrite));

  const activeTab = ref<VpnTab>('overview');
  const preset = ref<VpnPreset>('7d');
  const initialRange = computePresetRange('7d');
  const from = ref(initialRange.from);
  const to = ref(initialRange.to);

  const filters = reactive({
    account: '',
    group: '',
    region: '',
    machine: '',
    endReason: '' as '' | VpnEndReason,
    sort: 'loginAt:desc' as VpnSessionSort,
    nonCompanyOnly: false,
    failIp: '',
  });

  const rangeError = computed(() => validateVpnQueryRange(from.value, to.value));
  const exportRangeError = computed(() => validateVpnExportRange(from.value, to.value));

  const overview = ref<VpnOverviewData | null>(null);
  const people = ref<VpnPeopleData | null>(null);
  const overviewFailures = ref<VpnFailuresData | null>(null);
  const overviewFailuresError = ref<string | null>(null);
  const sessionsPage = ref<VpnSessionsPage | null>(null);
  const groupsData = ref<VpnGroupsResponse | null>(null);
  const reviewData = ref<VpnPermissionReviewResponse | null>(null);
  const usageAuditData = ref<VpnUsageAuditResponse | null>(null);
  const usageAuditLoading = ref(false);
  const usageAuditError = ref<string | null>(null);
  const usageDays = ref(30);
  const consistencyData = ref<VpnConsistencyCheckResponse | null>(null);
  const consistencyLoading = ref(false);
  const consistencyError = ref<string | null>(null);
  const timeline = ref<VpnTimelineData | null>(null);
  const failures = ref<VpnFailuresData | null>(null);
  // S5: 各頁籤 / 載入器各自維護 424 未同步旗標,避免併發查詢互相覆寫
  const groupsAdNotSynced = ref(false);
  const reviewAdNotSynced = ref(false);
  const usageAdNotSynced = ref(false);
  const consistencyAdNotSynced = ref(false);
  const usageTabAdNotSynced = computed(
    () => (usageAdNotSynced.value || consistencyAdNotSynced.value) && !usageAuditData.value && !consistencyData.value,
  );
  const inactiveDays = ref(90);

  // V1 / V5 供篩選與時間軸選人的群組選項(快取)
  const groupOptions = ref<VpnGroupStatsItem[]>([]);
  const selectedAccounts = ref<string[]>([]);
  const timelineGroup = ref('');
  const sessionPaging = reactive({ page: 1, pageSize: 20 });
  const failPaging = reactive({ page: 1, pageSize: 20 });

  const loading = ref(false);
  const exporting = ref(false);
  const error = ref<string | null>(null);
  const exportError = ref<string | null>(null);

  let loadSeq = 0;
  let groupsSeq = 0;
  let groupMembersSeq = 0;
  let reviewSeq = 0;
  let usageAuditSeq = 0;
  let consistencySeq = 0;
  let groupOptionsSeq = 0;

  // 單次連線原始事件對話框
  const eventsModalOpen = ref(false);
  const eventsTarget = ref<VpnSessionItem | null>(null);
  const eventsLoading = ref(false);
  const eventsError = ref<string | null>(null);
  const eventsList = ref<VpnSessionEvent[]>([]);

  // V2 單一群組成員抽屜
  const groupDrawerOpen = ref(false);
  const groupDrawerData = ref<VpnGroupMembersResponse | null>(null);
  const groupDrawerLoading = ref(false);
  const groupDrawerError = ref<string | null>(null);

  const visibleTabs = computed<{ value: VpnTab; label: string }[]>(() => {
    const list: { value: VpnTab; label: string }[] = [{ value: 'overview', label: '總覽' }];
    if (canPersonal.value) {
      list.push({ value: 'sessions', label: '連線紀錄' });
    }
    if (canAdObjects.value) {
      list.push({ value: 'groups', label: 'VPN 群組' });
      list.push({ value: 'review', label: '權限盤點' });
      list.push({ value: 'usage', label: '使用與一致性' });
    }
    if (canPersonal.value) {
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
    if ((tab === 'groups' || tab === 'review' || tab === 'usage') && !canAdObjects.value) {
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

  /** 靜默載入 VPN 群組選項(供 V1 篩選與 V5 時間軸依群組選人;AD 未同步或未授權時不阻斷頁面,也不覆寫頁籤旗標) */
  async function ensureGroupOptions() {
    if (!canAdObjects.value || groupOptions.value.length > 0 || rangeError.value) return;
    const seq = ++groupOptionsSeq;
    try {
      const res = await vpnApi.groups({ from: from.value, to: to.value, inactiveDays: inactiveDays.value });
      if (seq !== groupOptionsSeq) return;
      groupOptions.value = res.items;
    } catch {
      // 靜默忽略,交由各專屬頁籤載入器處理錯誤與 424 狀態
    }
  }

  async function loadOverview() {
    if (rangeError.value) return;
    const seq = ++loadSeq;
    loading.value = true;
    error.value = null;
    overviewFailuresError.value = null;
    try {
      const q = { from: from.value, to: to.value, region: filters.region.trim() || undefined };
      const [ov, flRes, pp] = await Promise.all([
        vpnApi.overview(q),
        vpnApi.failures({ ...q, page: 1, pageSize: 10 }).then(
          (data) => ({ data, err: null as string | null }),
          (e) => ({ data: null as VpnFailuresData | null, err: describeError(e) }),
        ),
        canPersonal.value ? vpnApi.people(q) : Promise.resolve(null),
      ]);
      if (seq !== loadSeq) return;
      overview.value = ov;
      overviewFailures.value = flRes.data;
      overviewFailuresError.value = flRes.err;
      people.value = pp;
    } catch (e) {
      if (seq !== loadSeq) return;
      error.value = describeError(e);
    } finally {
      if (seq === loadSeq) loading.value = false;
    }
  }

  async function loadSessions() {
    if (!canPersonal.value || rangeError.value) return;
    const seq = ++loadSeq;
    loading.value = true;
    error.value = null;
    void ensureGroupOptions();
    try {
      const res = await vpnApi.sessions({
        from: from.value,
        to: to.value,
        account: filters.account.trim() || undefined,
        group: filters.group.trim() || undefined,
        machine: filters.machine.trim() || undefined,
        region: filters.region.trim() || undefined,
        endReason: filters.endReason || undefined,
        page: sessionPaging.page,
        pageSize: sessionPaging.pageSize,
        sort: filters.sort,
      });
      if (seq !== loadSeq) return;
      sessionsPage.value = res;
    } catch (e) {
      if (seq !== loadSeq) return;
      error.value = describeError(e);
    } finally {
      if (seq === loadSeq) loading.value = false;
    }
  }

  async function loadGroups() {
    if (!canAdObjects.value || rangeError.value) return;
    const seq = ++groupsSeq;
    loading.value = true;
    error.value = null;
    groupsAdNotSynced.value = false;
    try {
      const res = await vpnApi.groups({
        from: from.value,
        to: to.value,
        inactiveDays: inactiveDays.value,
      });
      if (seq !== groupsSeq) return;
      groupsData.value = res;
      groupOptions.value = res.items;
    } catch (e) {
      if (seq !== groupsSeq) return;
      if (isNotSyncedError(e)) {
        groupsAdNotSynced.value = true;
        groupsData.value = null;
      } else if (activeTab.value === 'groups') {
        error.value = describeError(e);
      }
    } finally {
      if (seq === groupsSeq && activeTab.value === 'groups') loading.value = false;
    }
  }

  async function openGroupMembers(groupGuid: string) {
    if (!canAdObjects.value || rangeError.value) return;
    const seq = ++groupMembersSeq;
    groupDrawerOpen.value = true;
    groupDrawerLoading.value = true;
    groupDrawerError.value = null;
    try {
      const res = await vpnApi.groupMembers(groupGuid, {
        from: from.value,
        to: to.value,
        inactiveDays: inactiveDays.value,
      });
      if (seq !== groupMembersSeq) return;
      groupDrawerData.value = res;
    } catch (e) {
      if (seq !== groupMembersSeq) return;
      groupDrawerError.value = describeError(e);
    } finally {
      if (seq === groupMembersSeq) groupDrawerLoading.value = false;
    }
  }

  async function loadPermissionReview() {
    if (!canAdObjects.value || rangeError.value) return;
    const seq = ++reviewSeq;
    loading.value = true;
    error.value = null;
    reviewAdNotSynced.value = false;
    try {
      const res = await vpnApi.permissionReview({
        from: from.value,
        to: to.value,
        inactiveDays: inactiveDays.value,
      });
      if (seq !== reviewSeq) return;
      reviewData.value = res;
    } catch (e) {
      if (seq !== reviewSeq) return;
      if (isNotSyncedError(e)) {
        reviewAdNotSynced.value = true;
        reviewData.value = null;
      } else if (activeTab.value === 'review') {
        error.value = describeError(e);
      }
    } finally {
      if (seq === reviewSeq && activeTab.value === 'review') loading.value = false;
    }
  }

  async function loadTimeline() {
    if (!canPersonal.value || rangeError.value) return;
    const seq = ++loadSeq;
    loading.value = true;
    error.value = null;
    void ensureGroupOptions();
    try {
      const list = selectedAccounts.value.slice(0, VPN_TIMELINE_MAX);
      const res = await vpnApi.timeline({
        from: from.value,
        to: to.value,
        accounts: list.length ? list.join(',') : undefined,
        group: !list.length && timelineGroup.value ? timelineGroup.value : undefined,
      });
      if (seq !== loadSeq) return;
      timeline.value = res;
      if (timelineGroup.value && !list.length && res.accounts.length) {
        selectedAccounts.value = [...res.accounts];
      }
    } catch (e) {
      if (seq !== loadSeq) return;
      error.value = describeError(e);
    } finally {
      if (seq === loadSeq) loading.value = false;
    }
  }

  async function pickTimelineGroup(groupGuid: string) {
    timelineGroup.value = groupGuid;
    selectedAccounts.value = [];
    await loadTimeline();
  }

  async function loadFailures() {
    if (rangeError.value) return;
    const seq = ++loadSeq;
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
      const res = canPersonal.value
        ? await vpnApi.failureDetails({ ...common, account: filters.account.trim() || undefined })
        : await vpnApi.failures(common);
      if (seq !== loadSeq) return;
      failures.value = res;
    } catch (e) {
      if (seq !== loadSeq) return;
      error.value = describeError(e);
    } finally {
      if (seq === loadSeq) loading.value = false;
    }
  }

  async function loadUsageAudit(daysOverride?: number) {
    if (!canAdObjects.value) return;
    if (daysOverride !== undefined) usageDays.value = daysOverride;
    const seq = ++usageAuditSeq;
    usageAuditLoading.value = true;
    usageAuditError.value = null;
    usageAdNotSynced.value = false;
    try {
      const res = await vpnApi.usageAudit({ days: usageDays.value });
      if (seq !== usageAuditSeq) return;
      usageAdNotSynced.value = false;
      usageAuditData.value = res;
    } catch (e) {
      if (seq !== usageAuditSeq) return;
      if (isNotSyncedError(e)) {
        usageAdNotSynced.value = true;
        usageAuditData.value = null;
      } else {
        usageAuditError.value = describeError(e);
      }
    } finally {
      if (seq === usageAuditSeq) usageAuditLoading.value = false;
    }
  }

  async function loadConsistency() {
    if (!canAdObjects.value) return;
    const seq = ++consistencySeq;
    consistencyLoading.value = true;
    consistencyError.value = null;
    consistencyAdNotSynced.value = false;
    try {
      const res = await vpnApi.consistency();
      if (seq !== consistencySeq) return;
      consistencyAdNotSynced.value = false;
      consistencyData.value = res;
    } catch (e) {
      if (seq !== consistencySeq) return;
      if (isNotSyncedError(e)) {
        consistencyAdNotSynced.value = true;
        consistencyData.value = null;
      } else {
        consistencyError.value = describeError(e);
      }
    } finally {
      if (seq === consistencySeq) consistencyLoading.value = false;
    }
  }

  async function loadUsageAndConsistency() {
    if (!canAdObjects.value) return;
    error.value = null;
    await Promise.all([loadUsageAudit(), loadConsistency()]);
  }

  async function loadActiveTab() {
    if (activeTab.value === 'usage') return loadUsageAndConsistency();
    if (rangeError.value) return;
    if (activeTab.value === 'overview') return loadOverview();
    if (activeTab.value === 'sessions') return loadSessions();
    if (activeTab.value === 'groups') return loadGroups();
    if (activeTab.value === 'review') return loadPermissionReview();
    if (activeTab.value === 'timeline') return loadTimeline();
    return loadFailures();
  }

  function jumpToAccountSessions(account: string) {
    if (!canPersonal.value) return;
    filters.account = account;
    filters.group = '';
    sessionPaging.page = 1;
    groupDrawerOpen.value = false;
    setTab('sessions');
  }

  function jumpToGroupSessions(groupGuid: string) {
    if (!canPersonal.value) return;
    filters.account = '';
    filters.group = groupGuid;
    sessionPaging.page = 1;
    groupDrawerOpen.value = false;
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
    const err = validateVpnExportRange(from.value, to.value);
    if (err) {
      exportError.value = err;
      return false;
    }
    exporting.value = true;
    try {
      await vpnApi.exportExcel({
        from: from.value,
        to: to.value,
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
    canAdObjects,
    canExport,
    canAi,
    canEditVpnGroup,
    activeTab,
    visibleTabs,
    preset,
    from,
    to,
    filters,
    rangeError,
    exportRangeError,
    overview,
    people,
    overviewFailures,
    overviewFailuresError,
    sessionsPage,
    groupsData,
    reviewData,
    usageAuditData,
    usageAuditLoading,
    usageAuditError,
    usageDays,
    consistencyData,
    consistencyLoading,
    consistencyError,
    timeline,
    failures,
    groupsAdNotSynced,
    reviewAdNotSynced,
    usageAdNotSynced,
    consistencyAdNotSynced,
    usageTabAdNotSynced,
    inactiveDays,
    groupOptions,
    selectedAccounts,
    timelineGroup,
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
    groupDrawerOpen,
    groupDrawerData,
    groupDrawerLoading,
    groupDrawerError,
    setTab,
    applyPreset,
    loadActiveTab,
    loadOverview,
    loadSessions,
    loadGroups,
    openGroupMembers,
    loadPermissionReview,
    loadUsageAudit,
    loadConsistency,
    loadUsageAndConsistency,
    loadTimeline,
    pickTimelineGroup,
    loadFailures,
    jumpToAccountSessions,
    jumpToGroupSessions,
    openSessionEvents,
    exportXlsx,
    printOverview,
  };
}
