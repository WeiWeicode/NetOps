/**
 * AD 網域 › 網域物件頁狀態管理(AO-3;docs/AD-OBJECT-VPN-PLAN.md §7、§8)。
 */
import { computed, reactive, ref } from 'vue';
import {
  adObjectsApi,
  isNotSyncedError,
  type AdHealthChecksResponse,
  type AdObjectClass,
  type AdObjectDetailResponse,
  type AdObjectFlagFilter,
  type AdObjectListItem,
  type AdObjectSort,
  type AdVpnGroupKind,
  type DirectoryStatusResponse,
  type OuTreeNode,
} from '@/api/adObjects';
import { can, describeError } from '@/api/gateway';
import { API, UI } from '@/api/perms';

export type AdObjectsView = 'objects' | 'health';

export function useAdObjects() {
  const canResync = computed(() => can(UI.adObjectResync) && can(API.adObjectWrite));
  const canEditVpnGroup = computed(() => can(UI.adVpnGroupWrite) && can(API.adObjectWrite));

  const activeView = ref<AdObjectsView>('objects');
  const notSynced = ref(false);
  const status = ref<DirectoryStatusResponse | null>(null);
  const statusError = ref<string | null>(null);
  const ouTree = ref<OuTreeNode[]>([]);
  const ouCollapsed = ref(false);

  const filters = reactive<{
    domain: string;
    objectClass: AdObjectClass;
    ouPath: string;
    q: string;
    flag: AdObjectFlagFilter;
    staleDays: number;
    sort: AdObjectSort;
  }>({
    domain: '',
    objectClass: 'user',
    ouPath: '',
    q: '',
    flag: '',
    staleDays: 90,
    sort: 'name:asc',
  });

  const paging = reactive({ page: 1, pageSize: 50 });
  const items = ref<AdObjectListItem[]>([]);
  const total = ref(0);
  const domains = ref<string[]>([]);
  const loading = ref(false);
  const error = ref<string | null>(null);
  const exporting = ref(false);

  const resyncing = ref(false);
  const ackingWarning = ref(false);

  // 物件明細抽屜
  const drawerOpen = ref(false);
  const detail = ref<AdObjectDetailResponse | null>(null);
  const detailLoading = ref(false);
  const detailError = ref<string | null>(null);
  const savingVpnGroup = ref(false);

  // 健康檢查
  const health = ref<AdHealthChecksResponse | null>(null);
  const healthLoading = ref(false);
  const healthError = ref<string | null>(null);
  const healthStaleDays = ref(90);

  let listSeq = 0;
  let ouTreeSeq = 0;
  let healthSeq = 0;
  let detailSeq = 0;

  const domainSummary = computed(() => {
    const list = status.value?.domains ?? [];
    if (filters.domain) {
      return list.find((d) => d.domain === filters.domain) ?? list[0] ?? null;
    }
    return list[0] ?? null;
  });

  const totalCounts = computed(() => {
    const list = status.value?.domains ?? [];
    const target = filters.domain ? list.filter((d) => d.domain === filters.domain) : list;
    return target.reduce(
      (acc, d) => {
        acc.total += d.counts.total;
        acc.users += d.counts.users;
        acc.enabledUsers += d.counts.enabledUsers;
        acc.disabledUsers += d.counts.disabledUsers;
        acc.groups += d.counts.groups;
        acc.computers += d.counts.computers;
        acc.ous += d.counts.ous;
        return acc;
      },
      { total: 0, users: 0, enabledUsers: 0, disabledUsers: 0, groups: 0, computers: 0, ous: 0 },
    );
  });

  const warningDomains = computed(() => (status.value?.domains ?? []).filter((d) => d.deleteWarningPending));

  async function loadStatus() {
    statusError.value = null;
    try {
      const res = await adObjectsApi.status();
      status.value = res;
      notSynced.value = false;
      domains.value = res.domains.map((d) => d.domain);
    } catch (e) {
      if (isNotSyncedError(e)) {
        notSynced.value = true;
        status.value = null;
      } else {
        statusError.value = describeError(e);
      }
    }
  }

  async function loadOuTree() {
    if (notSynced.value) return;
    const seq = ++ouTreeSeq;
    try {
      const res = await adObjectsApi.ouTree(filters.domain || undefined);
      if (seq !== ouTreeSeq) return;
      ouTree.value = res.domains;
    } catch (e) {
      if (seq !== ouTreeSeq) return;
      if (isNotSyncedError(e)) {
        notSynced.value = true;
      }
    }
  }

  async function loadObjects() {
    if (notSynced.value) return;
    const seq = ++listSeq;
    loading.value = true;
    error.value = null;
    try {
      const res = await adObjectsApi.list({
        domain: filters.domain || undefined,
        objectClass: filters.objectClass,
        ouPath: filters.ouPath || undefined,
        q: filters.q.trim() || undefined,
        flag: filters.flag || undefined,
        staleDays: filters.flag === 'stale' ? filters.staleDays : undefined,
        page: paging.page,
        pageSize: paging.pageSize,
        sort: filters.sort,
      });
      if (seq !== listSeq) return;
      items.value = res.items;
      total.value = res.total;
      if (res.domains.length) domains.value = res.domains;
      notSynced.value = false;
    } catch (e) {
      if (seq !== listSeq) return;
      if (isNotSyncedError(e)) {
        notSynced.value = true;
      } else {
        error.value = describeError(e);
      }
    } finally {
      if (seq === listSeq) loading.value = false;
    }
  }

  async function loadHealth() {
    if (notSynced.value) return;
    const seq = ++healthSeq;
    healthLoading.value = true;
    healthError.value = null;
    try {
      const days = Math.max(30, Math.min(3650, Math.trunc(Number(healthStaleDays.value) || 90)));
      healthStaleDays.value = days;
      const res = await adObjectsApi.healthChecks({
        domain: filters.domain || undefined,
        staleDays: days,
      });
      if (seq !== healthSeq) return;
      health.value = res;
    } catch (e) {
      if (seq !== healthSeq) return;
      if (isNotSyncedError(e)) {
        notSynced.value = true;
      } else {
        healthError.value = describeError(e);
      }
    } finally {
      if (seq === healthSeq) healthLoading.value = false;
    }
  }

  async function loadAll() {
    await loadStatus();
    if (notSynced.value) return;
    await Promise.all([
      loadOuTree(),
      activeView.value === 'objects' ? loadObjects() : loadHealth(),
    ]);
  }

  function selectOu(domain: string, ouPath: string) {
    if (domains.value.length > 1) {
      filters.domain = domain;
    }
    filters.ouPath = ouPath;
    paging.page = 1;
    activeView.value = 'objects';
    void loadObjects();
  }

  function setObjectClass(cls: AdObjectClass) {
    filters.objectClass = cls;
    // 切換類別時清掉只屬於其他類別的旗標
    if (cls !== 'group' && filters.flag === 'vpn-group') filters.flag = '';
    if (cls !== 'user' && ['locked', 'pwd-never-expires', 'pwd-not-required', 'expired'].includes(filters.flag)) {
      filters.flag = '';
    }
    paging.page = 1;
    activeView.value = 'objects';
    void loadObjects();
  }

  function applyQuickFilter(patch: { objectClass?: AdObjectClass; flag?: AdObjectFlagFilter; ouPath?: string }) {
    if (patch.objectClass !== undefined) filters.objectClass = patch.objectClass;
    if (patch.flag !== undefined) filters.flag = patch.flag;
    if (patch.ouPath !== undefined) filters.ouPath = patch.ouPath;
    paging.page = 1;
    activeView.value = 'objects';
    void loadObjects();
  }

  function setView(view: AdObjectsView) {
    activeView.value = view;
    if (view === 'health' && !health.value) {
      void loadHealth();
    } else if (view === 'objects') {
      void loadObjects();
    }
  }

  async function openDetail(guid: string) {
    const seq = ++detailSeq;
    drawerOpen.value = true;
    detailLoading.value = true;
    detailError.value = null;
    try {
      const res = await adObjectsApi.get(guid);
      if (seq !== detailSeq) return;
      detail.value = res;
    } catch (e) {
      if (seq !== detailSeq) return;
      detailError.value = describeError(e);
    } finally {
      if (seq === detailSeq) detailLoading.value = false;
    }
  }

  async function saveVpnGroup(
    guid: string,
    payload: { kind: AdVpnGroupKind; isManualKind: boolean; note: string | null; version?: string },
  ): Promise<{ ok: boolean; error?: string }> {
    savingVpnGroup.value = true;
    try {
      const updated = await adObjectsApi.updateVpnGroup(guid, payload);
      if (detail.value && detail.value.object.objectGuid.toLowerCase() === guid.toLowerCase()) {
        detail.value = { ...detail.value, vpnGroup: updated };
      }
      void loadObjects();
      return { ok: true };
    } catch (e) {
      return { ok: false, error: describeError(e) };
    } finally {
      savingVpnGroup.value = false;
    }
  }

  async function triggerResync(domain?: string): Promise<{ ok: boolean; message: string }> {
    resyncing.value = true;
    try {
      const res = await adObjectsApi.resync(domain || filters.domain || undefined);
      await loadStatus();
      return { ok: true, message: `已排入 ${res.domain} 立即同步（冷卻 ${res.cooldownSec} 秒）` };
    } catch (e) {
      return { ok: false, message: describeError(e) };
    } finally {
      resyncing.value = false;
    }
  }

  async function ackWarning(runId: string): Promise<{ ok: boolean; message: string }> {
    ackingWarning.value = true;
    try {
      const res = await adObjectsApi.confirmDeletion(runId);
      await loadStatus();
      return {
        ok: true,
        message: `已確認 ${res.domain} 批次 ${res.targetRunId} 刪除基準（新基準 ${res.baselineTotalObjects} 筆），下次完整快照將依新基準比對`,
      };
    } catch (e) {
      return { ok: false, message: describeError(e) };
    } finally {
      ackingWarning.value = false;
    }
  }

  async function exportCsv(): Promise<{ ok: boolean; error?: string }> {
    exporting.value = true;
    try {
      await adObjectsApi.exportCsv({
        domain: filters.domain || undefined,
        objectClass: filters.objectClass,
        ouPath: filters.ouPath || undefined,
        q: filters.q.trim() || undefined,
        flag: filters.flag || undefined,
        staleDays: filters.flag === 'stale' ? filters.staleDays : undefined,
        sort: filters.sort,
      });
      return { ok: true };
    } catch (e) {
      return { ok: false, error: describeError(e) };
    } finally {
      exporting.value = false;
    }
  }

  return {
    canResync,
    canEditVpnGroup,
    activeView,
    notSynced,
    status,
    statusError,
    domainSummary,
    totalCounts,
    warningDomains,
    ouTree,
    ouCollapsed,
    filters,
    paging,
    items,
    total,
    domains,
    loading,
    error,
    exporting,
    resyncing,
    ackingWarning,
    drawerOpen,
    detail,
    detailLoading,
    detailError,
    savingVpnGroup,
    health,
    healthLoading,
    healthError,
    healthStaleDays,
    loadStatus,
    loadOuTree,
    loadObjects,
    loadHealth,
    loadAll,
    selectOu,
    setObjectClass,
    applyQuickFilter,
    setView,
    openDetail,
    saveVpnGroup,
    triggerResync,
    ackWarning,
    exportCsv,
  };
}
