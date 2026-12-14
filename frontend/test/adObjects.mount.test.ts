// @vitest-environment happy-dom
/**
 * AO-3 AD 網域 › 網域物件頁元件掛載測試(docs/AD-OBJECT-VPN-PLAN.md §7、§8、§11 Q17):
 *   - 424 NETOPS_AD_DIRECTORY_NOT_SYNCED 顯示友善未同步狀態
 *   - 指標卡點擊篩選、刪除警告橫幅與人工確認、OU 樹選取、Q17 說明欄遮罩
 *   - 物件明細抽屜(跨頁跳轉按鈕、VPN 群組設定編輯)與健康檢查 9 大項
 */
import { flushPromises, mount } from '@vue/test-utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  AdHealthChecksResponse,
  AdObjectDetailResponse,
  AdObjectListItem,
  DirectoryStatusResponse,
  OuTreeNode,
} from '@/api/adObjects';
import Objects from '@/pages/ad/Objects.vue';
import ui from '@/ui';

const perms = vi.hoisted(() => ({ resync: true, editVpn: true, write: true, incidentWrite: true }));
const routeState = vi.hoisted(() => ({ query: {} as Record<string, string>, push: vi.fn() }));
const confirmMock = vi.hoisted(() => vi.fn(async () => true));

vi.mock('vue-router', () => ({
  useRoute: () => ({ query: routeState.query }),
  useRouter: () => ({ push: routeState.push }),
}));

vi.mock('@/api/gateway', async (orig) => {
  const real = await orig<typeof import('@/api/gateway')>();
  return {
    ...real,
    can: (code: string) => {
      if (code === 'netops.ad-object.resync') return perms.resync;
      if (code === 'netops.ad-vpn-group.write') return perms.editVpn;
      if (code === 'netops.ad-object.write') return perms.write;
      if (code === 'netops.incident-page.write' || code === 'netops.incident.write') return perms.incidentWrite;
      return true;
    },
  };
});

vi.mock('@/ui/feedback', async (orig) => {
  const real = await orig<typeof import('@/ui/feedback')>();
  return {
    ...real,
    confirm: confirmMock,
    toast: { success: vi.fn(), info: vi.fn(), warning: vi.fn(), error: vi.fn(), fromError: vi.fn() },
  };
});

const apiMocks = vi.hoisted(() => ({
  status: vi.fn(),
  resync: vi.fn(),
  confirmDeletion: vi.fn(),
  ouTree: vi.fn(),
  list: vi.fn(),
  exportCsv: vi.fn(),
  get: vi.fn(),
  healthChecks: vi.fn(),
  updateVpnGroup: vi.fn(),
}));

vi.mock('@/api/adObjects', async (orig) => {
  const real = await orig<typeof import('@/api/adObjects')>();
  return {
    ...real,
    adObjectsApi: {
      ...real.adObjectsApi,
      ...apiMocks,
    },
  };
});

const SAMPLE_STATUS: DirectoryStatusResponse = {
  domains: [
    {
      domain: 'gsmc.com.tw',
      counts: { total: 100, users: 50, enabledUsers: 45, disabledUsers: 5, groups: 20, computers: 25, ous: 5 },
      lastRun: {
        runId: 'r1',
        domain: 'gsmc.com.tw',
        computer: 'GSMC-DC1',
        dcDnsHostName: null,
        kind: 'full',
        segmentCount: 1,
        totalObjects: 100,
        upsertedCount: 100,
        deletedCount: 0,
        changeCount: 2,
        startedAt: '2026-12-10T03:00:00.000Z',
        finishedAt: '2026-12-10T03:00:10.000Z',
        status: 'warning',
        message: '物件數減少 30% 超過門檻 20%，已略過刪除標記',
      },
      lastFullRun: {
        runId: 'r1',
        domain: 'gsmc.com.tw',
        computer: 'GSMC-DC1',
        dcDnsHostName: null,
        kind: 'full',
        segmentCount: 1,
        totalObjects: 100,
        upsertedCount: 100,
        deletedCount: 0,
        changeCount: 2,
        startedAt: '2026-12-10T03:00:00.000Z',
        finishedAt: '2026-12-10T03:00:10.000Z',
        status: 'warning',
        message: '物件數減少 30% 超過門檻 20%，已略過刪除標記',
      },
      stale: false,
      deleteWarningPending: true,
      resyncPending: false,
      resyncCooldownSec: 0,
      agents: [],
    },
  ],
  recentRuns: [],
  checkedAt: '2026-12-10T03:10:00.000Z',
};

const SAMPLE_TREE: OuTreeNode[] = [
  {
    domain: 'gsmc.com.tw',
    path: '',
    name: 'gsmc.com.tw',
    hasGpLink: null,
    counts: { total: 100, users: 50, groups: 20, computers: 25, ous: 5 },
    directCounts: { total: 0, users: 0, groups: 0, computers: 0, ous: 2 },
    children: [
      {
        domain: 'gsmc.com.tw',
        path: 'IT',
        name: 'IT',
        hasGpLink: true,
        counts: { total: 10, users: 8, groups: 2, computers: 0, ous: 0 },
        directCounts: { total: 10, users: 8, groups: 2, computers: 0, ous: 0 },
        children: [],
      },
    ],
  },
];

const SAMPLE_USER: AdObjectListItem = {
  objectGuid: '10000000-0000-4000-8000-000000000001',
  domain: 'gsmc.com.tw',
  objectClass: 'user',
  dn: 'CN=S112009,OU=IT,DC=gsmc,DC=com,DC=tw',
  ouPath: 'IT',
  name: 'S112009',
  sam: 'S112009',
  upn: 's112009@gsmc.com.tw',
  displayName: '王小明',
  department: '資訊部',
  title: '工程師',
  mail: 's112009@gsmc.com.tw',
  description: '【說明疑似含密碼，已遮罩，請至 ADUC 清除】',
  descriptionMasked: true,
  disabled: false,
  passwordNeverExpires: true,
  passwordNotRequired: false,
  lockedOut: false,
  lockoutAt: null,
  expired: false,
  resignedOu: false,
  accountExpiresAt: null,
  lastLogonAt: '2026-12-09T08:00:00.000Z',
  pwdLastSetAt: '2026-06-01T00:00:00.000Z',
  groupScope: null,
  groupSecurity: null,
  memberCount: null,
  isVpnGroup: false,
  vpnGroupKind: null,
  dnsHostName: null,
  os: null,
  osVersion: null,
  hasGpLink: null,
  createdAt: '2025-01-01T00:00:00.000Z',
  changedAt: '2026-12-01T00:00:00.000Z',
  deletedAt: null,
  syncedAt: '2026-12-10T03:00:00.000Z',
};

const SAMPLE_DETAIL: AdObjectDetailResponse = {
  object: { ...SAMPLE_USER, managedBy: null },
  memberOf: [
    {
      objectGuid: '20000000-0000-4000-8000-000000000001',
      domain: 'gsmc.com.tw',
      objectClass: 'group',
      sam: 'VPNUSE',
      name: 'VPNuse',
      displayName: null,
      department: null,
      ouPath: 'VPN Group',
      disabled: false,
      minDepth: 1,
      viaGroupGuid: null,
      viaGroupName: null,
      isVpnGroup: true,
      vpnGroupKind: 'base',
    },
  ],
  members: [],
  vpnGroup: null,
  recentChanges: [],
};

const SAMPLE_HEALTH: AdHealthChecksResponse = {
  staleDays: 90,
  checkedAt: '2026-12-10T03:10:00.000Z',
  privilegedGroupNames: ['Domain Admins'],
  summary: {
    disabledInGroups: 1,
    staleUsers: 2,
    staleComputers: 0,
    passwordNeverExpires: 3,
    passwordNotRequired: 0,
    emptyGroups: 1,
    privilegedMembers: 1,
    recentGroupChanges: 0,
    descriptionSuspectedPassword: 1,
  },
  disabledInGroups: [],
  staleUsers: [],
  staleComputers: [],
  passwordNeverExpires: [],
  passwordNotRequired: [],
  emptyGroups: [],
  privilegedMembers: [],
  recentGroupChanges: [],
  descriptionSuspectedPassword: [
    {
      objectGuid: SAMPLE_USER.objectGuid,
      domain: 'gsmc.com.tw',
      objectClass: 'user',
      sam: 'S112009',
      name: 'S112009',
      displayName: '王小明',
      department: '資訊部',
      ouPath: 'IT',
      maskedNotice: '說明欄疑似包含密碼關鍵字，已遮罩；請至 ADUC 檢視並清除',
    },
  ],
};

function mountPage() {
  return mount(Objects, {
    global: {
      plugins: [ui],
      stubs: { MarkButton: { template: '<button class="mark-stub">開事件單</button>' } },
    },
    attachTo: document.body,
  });
}

afterEach(() => {
  document.body.innerHTML = '';
});

beforeEach(() => {
  vi.clearAllMocks();
  routeState.query = {};
  perms.resync = true;
  perms.editVpn = true;
  perms.write = true;
  apiMocks.status.mockResolvedValue(SAMPLE_STATUS);
  apiMocks.ouTree.mockResolvedValue({ domains: SAMPLE_TREE, totalObjects: 100, checkedAt: '2026-12-10T03:10:00.000Z' });
  apiMocks.list.mockResolvedValue({ items: [SAMPLE_USER], total: 1, page: 1, pageSize: 50, domains: ['gsmc.com.tw'] });
  apiMocks.get.mockResolvedValue(SAMPLE_DETAIL);
  apiMocks.healthChecks.mockResolvedValue(SAMPLE_HEALTH);
  apiMocks.confirmDeletion.mockResolvedValue({ ok: true, domain: 'gsmc.com.tw', runId: 'confirm-run-warn-1', targetRunId: 'run-warn-1', baselineTotalObjects: 100, acknowledgedAt: '2026-12-10T03:15:00.000Z' });
  apiMocks.resync.mockResolvedValue({ ok: true, domain: 'gsmc.com.tw', queued: true, cooldownSec: 300, requestedAt: '2026-12-10T03:15:00.000Z' });
});

describe('AO-3 網域物件頁元件掛載測試', () => {
  it('尚無快照(424 NETOPS_AD_DIRECTORY_NOT_SYNCED)顯示未同步提示頁', async () => {
    apiMocks.status.mockRejectedValueOnce({ code: 'NETOPS_AD_DIRECTORY_NOT_SYNCED', status: 424 });
    const w = mountPage();
    await flushPromises();
    expect(w.find('[data-testid="ad-not-synced"]').exists()).toBe(true);
    expect(w.text()).toContain('尚無任何 AD 目錄同步快照');
  });

  it('正常載入顯示 KPI 卡、刪除警告確認橫幅、OU 樹、清單與物件明細抽屜跳轉', async () => {
    const w = mountPage();
    await flushPromises();

    expect(w.find('[data-testid="ad-delete-warning-banner"]').exists()).toBe(true);
    expect(w.find('[data-testid="ad-ou-tree"]').text()).toContain('IT');
    expect(w.text()).toContain('S112009');
    expect(w.text()).toContain('密碼疑慮');

    // 點擊確認刪除警告(M2:應傳入畫面上該批的 runId 而非只傳 domain)
    await w.find('[data-testid="ad-ack-warning-btn"]').trigger('click');
    await flushPromises();
    expect(confirmMock).toHaveBeenCalledTimes(1);
    expect(apiMocks.confirmDeletion).toHaveBeenCalledWith('r1');

    // 點擊表格列開啟明細抽屜並點擊跳轉 VPN 連線紀錄(GDrawer 透過 Teleport 掛在 document.body)
    const row = w.find('tbody tr');
    await row.trigger('click');
    await flushPromises();
    expect(apiMocks.get).toHaveBeenCalledWith(SAMPLE_USER.objectGuid);
    const jumpBtn = document.body.querySelector<HTMLButtonElement>('[data-testid="jump-vpn-sessions"]');
    expect(jumpBtn).toBeTruthy();
    jumpBtn!.click();
    await flushPromises();
    expect(routeState.push).toHaveBeenCalledWith({
      path: '/firewall/vpn',
      query: { tab: 'sessions', account: 'S112009' },
    });
    w.unmount();
  });

  it('切換健康檢查分頁顯示 9 大項與 Q17 安全遮罩提示', async () => {
    const w = mountPage();
    await flushPromises();

    const healthBtn = w.find('[data-testid="ad-view-tabs"]').findAll('button').find((b) => b.text().includes('健康檢查'))!;
    await healthBtn.trigger('click');
    await flushPromises();

    expect(apiMocks.healthChecks).toHaveBeenCalledTimes(1);
    expect(w.find('[data-testid="ad-health-checks-tab"]').exists()).toBe(true);
    expect(w.find('[data-testid="health-card-descriptionSuspectedPassword"]').text()).toContain('1');
    expect(w.text()).toContain('Q17 安全遮罩');
  });

  it('S4: openDetail / loadHealth / loadOuTree 具獨立 seq 防護,慢回應不覆蓋新結果', async () => {
    const { useAdObjects } = await import('@/composables/useAdObjects');
    const ad = useAdObjects();

    let resolveOldDetail!: (v: AdObjectDetailResponse) => void;
    let resolveNewDetail!: (v: AdObjectDetailResponse) => void;
    apiMocks.get
      .mockImplementationOnce(() => new Promise((r) => { resolveOldDetail = r; }))
      .mockImplementationOnce(() => new Promise((r) => { resolveNewDetail = r; }));

    const p1 = ad.openDetail('old-guid');
    const p2 = ad.openDetail('new-guid');
    resolveNewDetail({ ...SAMPLE_DETAIL, object: { ...SAMPLE_DETAIL.object, objectGuid: 'new-guid', sam: 'NEW_USER' } });
    await p2;
    resolveOldDetail({ ...SAMPLE_DETAIL, object: { ...SAMPLE_DETAIL.object, objectGuid: 'old-guid', sam: 'OLD_USER' } });
    await p1;
    expect(ad.detail.value?.object.sam).toBe('NEW_USER');

    let resolveOldHealth!: (v: AdHealthChecksResponse) => void;
    let resolveNewHealth!: (v: AdHealthChecksResponse) => void;
    apiMocks.healthChecks
      .mockImplementationOnce(() => new Promise((r) => { resolveOldHealth = r; }))
      .mockImplementationOnce(() => new Promise((r) => { resolveNewHealth = r; }));

    const h1 = ad.loadHealth();
    const h2 = ad.loadHealth();
    resolveNewHealth({ ...SAMPLE_HEALTH, staleDays: 60 });
    await h2;
    resolveOldHealth({ ...SAMPLE_HEALTH, staleDays: 180 });
    await h1;
    expect(ad.health.value?.staleDays).toBe(60);
  });
});

describe('P3 立即同步冷卻秒數倒數', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('按下立即同步後每秒倒數,到 0 恢復按鈕;卸載時清除計時器', async () => {
    vi.useFakeTimers();
    const cooling: DirectoryStatusResponse = {
      ...SAMPLE_STATUS,
      domains: [{ ...SAMPLE_STATUS.domains[0]!, resyncCooldownSec: 3 }],
    };
    // 每次回新物件(同實際 fetch 解析 JSON)
    apiMocks.status.mockResolvedValueOnce(SAMPLE_STATUS).mockImplementation(async () => structuredClone(cooling));
    const w = mountPage();
    await flushPromises();
    const btn = () => w.get('[data-testid="ad-resync-btn"]');
    expect(btn().text()).toContain('立即同步');
    expect(btn().attributes('disabled')).toBeUndefined();

    await btn().trigger('click');
    await flushPromises();
    expect(btn().text()).toContain('冷卻中 (3s)');
    expect(btn().attributes('disabled')).toBeDefined();

    await vi.advanceTimersByTimeAsync(1000);
    expect(btn().text()).toContain('冷卻中 (2s)');
    await vi.advanceTimersByTimeAsync(2000);
    expect(btn().text()).toContain('立即同步');
    expect(btn().attributes('disabled')).toBeUndefined();
    expect(vi.getTimerCount()).toBe(0);

    // 再按一次,伺服器又回同樣的 3 秒:要重新倒數(code-reviewer 建議 1)
    await btn().trigger('click');
    await flushPromises();
    expect(btn().text()).toContain('冷卻中 (3s)');
    await vi.advanceTimersByTimeAsync(3000);
    expect(btn().text()).toContain('立即同步');

    // 冷卻中卸載:計時器要清掉
    apiMocks.status.mockImplementation(async () => structuredClone(cooling));
    const w2 = mountPage();
    await flushPromises();
    expect(vi.getTimerCount()).toBeGreaterThan(0);
    w2.unmount();
    w.unmount();
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('AO 驗收:姓名部門來源標示(AD / NaNa)', () => {
  it('清單部門欄顯示來源標示;沒有 personSource 時不顯示', async () => {
    apiMocks.list.mockResolvedValue({
      items: [
        { ...SAMPLE_USER, objectGuid: 'n1', sam: 'S100004', displayName: '林小明', department: '財會部', personSource: 'nana' },
        { ...SAMPLE_USER, objectGuid: 'n2', sam: 'S100005', displayName: 'AD 姓名', department: 'AD 部門', personSource: 'ad' },
        { ...SAMPLE_USER, objectGuid: 'n3', sam: 'svc', displayName: null, department: null, personSource: null },
      ],
      total: 3,
      page: 1,
      pageSize: 50,
      domains: ['gsmc.com.tw'],
    });
    const w = mountPage();
    await flushPromises();
    const tags = w.findAll('[data-testid="person-source"]').map((t) => t.text());
    expect(tags).toEqual(['NaNa', 'AD']);
    expect(w.text()).toContain('財會部');
  });
});
