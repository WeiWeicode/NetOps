// @vitest-environment happy-dom
/**
 * AO-4 VPN 使用紀錄與 AD 群組連動(V1–V5)前端掛載測試(docs/AD-OBJECT-VPN-PLAN.md §6、§8):
 *   - 權限控管:admin(含 netops.ad-object.read)可看「VPN 群組」「權限盤點」;viewer 不顯示且不呼叫群組/盤點 API
 *   - V1: 連線紀錄顯示 VPN 群組徽章與群組篩選下拉
 *   - V2: VPN 群組分頁 + 點開抽屜顯示成員與期間異動
 *   - V3/V4: 權限盤點五大異常 + 區分「網域未納管」vs「AD 查無此帳號」+ 開事件單按鈕
 *   - V5: 人員時間軸「依群組選人」與 >20 人截取提示
 */
import { flushPromises, mount } from '@vue/test-utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  VpnGroupMembersResponse,
  VpnGroupsResponse,
  VpnOverviewData,
  VpnPermissionReviewResponse,
  VpnSessionsPage,
  VpnTimelineData,
} from '@/api/vpn';
import Vpn from '@/pages/firewall/Vpn.vue';
import ui from '@/ui';

const perms = vi.hoisted(() => ({ personal: true, adObjectRead: true, export: true, incidentWrite: true }));

vi.mock('@/api/gateway', async (orig) => {
  const real = await orig<typeof import('@/api/gateway')>();
  return {
    ...real,
    can: (code: string) => {
      if (code === 'netops.vpn-page.personal' || code === 'netops.vpn-session.read') return perms.personal;
      if (code === 'netops.ad-object.read') return perms.adObjectRead;
      if (code === 'netops.vpn-page.export') return perms.export;
      if (code === 'netops.incident-page.write' || code === 'netops.incident.write') return perms.incidentWrite;
      return true;
    },
  };
});

const apiMocks = vi.hoisted(() => ({
  overview: vi.fn(),
  people: vi.fn(),
  sessions: vi.fn(),
  sessionEvents: vi.fn(),
  timeline: vi.fn(),
  failures: vi.fn(),
  failureDetails: vi.fn(),
  exportExcel: vi.fn(),
  groups: vi.fn(),
  groupMembers: vi.fn(),
  permissionReview: vi.fn(),
}));

vi.mock('@/api/vpn', async (orig) => {
  const real = await orig<typeof import('@/api/vpn')>();
  return {
    ...real,
    vpnApi: {
      ...real.vpnApi,
      ...apiMocks,
    },
  };
});

const META = {
  from: '2026-12-08',
  to: '2026-12-09',
  days: 2,
  hasData: true,
  todayLive: false,
  earliestDay: '2026-12-08',
  partialDays: [],
  missingDays: [],
  failedDays: [],
  nodataDays: [],
  incomplete: false,
};

const SAMPLE_OVERVIEW: VpnOverviewData = {
  metrics: { users: 5, sessions: 10, totalHours: 20, avgDurationMin: 120, peakConcurrent: 3, failures: 0 },
  prev: null,
  onlineCount: 1,
  onlineSessions: 1,
  dailyTrend: [],
  concurrentStepMin: 15,
  concurrent: [],
  prevConcurrent: null,
  heatmap: [],
  regions: [],
  successVsFail: [],
  clients: { os: [], clientVer: [] },
  meta: META,
};

const SAMPLE_GROUPS: VpnGroupsResponse = {
  items: [
    {
      groupGuid: '21000000-0000-4000-8000-000000000001',
      domain: 'gsmc.com.tw',
      name: 'VPNuse',
      sam: 'VPNUSE',
      dn: 'CN=VPNuse,OU=VPN Group,DC=gsmc,DC=com,DC=tw',
      ouPath: 'VPN Group',
      description: '基本 VPN 權限',
      descriptionMasked: false,
      kind: 'base',
      isManualKind: false,
      paRules: [{ name: 'VPN-GSMC-default', disabled: false, destinations: ['10.10.130.3'], services: [], applications: ['dns'], schedule: null }],
      paRuleNames: ['VPN-GSMC-default'],
      targetSummary: '10.10.130.3',
      descMatchesPolicy: true,
      note: null,
      version: null,
      memberCount: 25,
      activeMemberCount: 12,
      totalSessions: 30,
      totalHours: 48.5,
      lastUsedAt: '2026-12-09T10:00:00+08:00',
      inactive90dCount: 3,
      disabledMemberCount: 1,
    },
  ],
  summary: { totalGroups: 1, baseGroups: 1, accessGroups: 0, totalDistinctMembers: 25, activeMembers: 12, inactive90dMembers: 3 },
  policyAvailable: true,
  historyInfo: { earliestVpnDay: '2026-12-08', availableDays: 2, inactiveDays: 90, historyShorterThanThreshold: true },
  membershipNote: '群組成員以目前最新 AD 目錄快照為準',
  meta: META,
};

const SAMPLE_GROUP_MEMBERS: VpnGroupMembersResponse = {
  group: SAMPLE_GROUPS.items[0]!,
  members: [
    {
      objectGuid: '11000000-0000-4000-8000-000000000001',
      domain: 'gsmc.com.tw',
      sam: 'S112009',
      displayName: '王小明',
      department: '資訊部',
      ouPath: 'IT',
      disabled: false,
      expired: false,
      lockedOut: false,
      resignedOu: false,
      minDepth: 1,
      lastAdLogonAt: '2026-12-09T08:00:00.000Z',
      lastVpnLoginAt: '2026-12-09T10:00:00+08:00',
      periodSessions: 4,
      periodHours: 8.5,
      inactive90d: false,
    },
  ],
  recentChanges: [
    { id: 1, occurredAt: '2026-12-08T09:00:00.000Z', changeType: 'member_add', memberGuid: '11000000-0000-4000-8000-000000000001', memberSam: 'S112009', memberName: '王小明', source: 'snapshot' },
  ],
  historyInfo: SAMPLE_GROUPS.historyInfo,
  membershipNote: SAMPLE_GROUPS.membershipNote,
  meta: META,
};

const SAMPLE_REVIEW: VpnPermissionReviewResponse = {
  from: '2026-12-08',
  to: '2026-12-09',
  inactiveDays: 90,
  managedDomains: ['gsmc.com.tw'],
  highPrivPatterns: ['VPN-*-mgmt'],
  historyInfo: SAMPLE_GROUPS.historyInfo,
  membershipNote: SAMPLE_GROUPS.membershipNote,
  summary: {
    disabledOrResignedInGroup: 1,
    inactiveMembers: 0,
    noVpnGroup: 1,
    missingBaseGroup: 0,
    unknownNotFound: 1,
    unknownUnmanagedDomain: 1,
    nonTwHighPrivLogins: 1,
    totalAnomalies: 4,
  },
  disabledOrResignedInGroup: [
    {
      objectGuid: '11000000-0000-4000-8000-000000000002',
      domain: 'gsmc.com.tw',
      account: 'S099999',
      displayName: '離職者',
      department: '研發部',
      ouPath: '離職員工',
      reasons: ['disabled', 'resigned-ou'],
      groups: [{ groupGuid: '21000000-0000-4000-8000-000000000001', name: 'VPNuse', kind: 'base' }],
      lastVpnLoginAt: null,
      lastAdLogonAt: null,
    },
  ],
  inactiveMembers: [],
  loggedInWithoutVpnGroup: [
    {
      objectGuid: '11000000-0000-4000-8000-000000000004',
      domain: 'gsmc.com.tw',
      account: 'S066666',
      displayName: '無群組者',
      department: '財務部',
      ouPath: 'Finance',
      subType: 'no-vpn-group',
      currentVpnGroups: [],
      sessionsCount: 2,
      lastLoginAt: '2026-12-09T10:00:00+08:00',
      regions: ['TW'],
    },
  ],
  unknownAdAccounts: [
    { account: 'W001', accountRaw: 'WHOLESUN\\W001', classification: 'unmanaged-domain', detectedDomain: 'wholesun.com.tw', sessionsCount: 1, lastLoginAt: '2026-12-09T10:00:00+08:00', regions: ['TW'], machines: ['NB-W'] },
    { account: 'GHOST01', accountRaw: 'GSMCTW\\ghost01', classification: 'not-found', detectedDomain: 'gsmc.com.tw', sessionsCount: 1, lastLoginAt: '2026-12-09T10:00:00+08:00', regions: ['TW'], machines: ['NB-G'] },
  ],
  nonTwHighPrivLogins: [
    { objectGuid: '11000000-0000-4000-8000-000000000005', domain: 'gsmc.com.tw', account: 'S112009', displayName: '網管', department: '資訊部', highPrivGroups: ['VPN-GSMC-mgmt'], sessionsCount: 1, regions: ['JP'], publicIps: ['198.51.100.8'], lastLoginAt: '2026-12-09T10:00:00+08:00' },
  ],
  meta: META,
};

const SAMPLE_SESSIONS: VpnSessionsPage = {
  items: [
    {
      account: 'S112009',
      accountRaw: 'GSMCTW\\S112009',
      name: '王小明',
      department: '資訊部',
      machine: 'NB-IT1',
      loginDay: '2026-12-09',
      loginAt: '2026-12-09T09:00:00+08:00',
      logoutAt: '2026-12-09T10:00:00+08:00',
      durationSec: 3600,
      endReason: 'logout',
      publicIp: '203.0.113.1',
      privateIp: '172.16.3.1',
      region: 'TW',
      clientVer: '6.2',
      os: 'Windows',
      vpnGroups: [{ groupGuid: '21000000-0000-4000-8000-000000000001', name: 'VPNuse', kind: 'base' }],
    },
  ],
  total: 1,
  page: 1,
  pageSize: 20,
  adSynced: true,
  meta: META,
};

const SAMPLE_TIMELINE: VpnTimelineData = {
  from: '2026-12-08',
  to: '2026-12-09',
  accounts: ['S112009'],
  availableAccounts: ['S112009'],
  people: [],
  group: { groupGuid: '21000000-0000-4000-8000-000000000001', name: 'VPNuse', totalMembers: 25, truncated: true },
  meta: META,
};

function mountPage() {
  return mount(Vpn, {
    global: {
      plugins: [ui],
      stubs: {
        GEChart: { template: '<div class="gechart-stub" />' },
        MarkButton: { template: '<button class="mark-stub">開事件單</button>' },
      },
    },
    attachTo: document.body,
  });
}

afterEach(() => {
  document.body.innerHTML = '';
});

beforeEach(() => {
  vi.clearAllMocks();
  perms.personal = true;
  perms.adObjectRead = true;
  perms.export = true;
  apiMocks.overview.mockResolvedValue(SAMPLE_OVERVIEW);
  apiMocks.people.mockResolvedValue({ topUsers: [], onlineList: [], meta: META });
  apiMocks.failures.mockResolvedValue({ summary: { totalFailures: 0, uniqueIps: 0, companyFailures: 0, nonCompanyFailures: 0, topCountries: [] }, daily: [], topIps: [], items: [], total: 0, page: 1, pageSize: 20, meta: META });
  apiMocks.failureDetails.mockResolvedValue({ summary: { totalFailures: 0, uniqueIps: 0, companyFailures: 0, nonCompanyFailures: 0, topCountries: [] }, daily: [], topIps: [], items: [], total: 0, page: 1, pageSize: 20, meta: META });
  apiMocks.sessions.mockResolvedValue(SAMPLE_SESSIONS);
  apiMocks.groups.mockResolvedValue(SAMPLE_GROUPS);
  apiMocks.groupMembers.mockResolvedValue(SAMPLE_GROUP_MEMBERS);
  apiMocks.permissionReview.mockResolvedValue(SAMPLE_REVIEW);
  apiMocks.timeline.mockResolvedValue(SAMPLE_TIMELINE);
});

describe('AO-4 VPN 群組連動前端掛載測試(V1–V5)', () => {
  it('無 netops.ad-object.read 權限時不顯示 VPN 群組與權限盤點分頁', async () => {
    perms.adObjectRead = false;
    const w = mountPage();
    await flushPromises();
    const tabsText = w.find('[data-testid="vpn-tabs"]').text();
    expect(tabsText).not.toContain('VPN 群組');
    expect(tabsText).not.toContain('權限盤點');
  });

  it('V1 連線紀錄顯示 VPN 群組徽章與篩選;V2 VPN 群組分頁與成員抽屜', async () => {
    const w = mountPage();
    await flushPromises();

    // 切到連線紀錄
    const tabs = () => w.find('[data-testid="vpn-tabs"]').findAll('button');
    await tabs().find((b) => b.text().includes('連線紀錄'))!.trigger('click');
    await flushPromises();
    expect(w.text()).toContain('王小明');
    expect(w.text()).toContain('VPNuse');

    // 切到 VPN 群組並點擊列開抽屜
    await tabs().find((b) => b.text().includes('VPN 群組'))!.trigger('click');
    await flushPromises();
    expect(w.find('[data-testid="vpn-groups-tab"]').exists()).toBe(true);
    expect(w.text()).toContain('群組成員以目前最新 AD 目錄快照為準');
    await w.find('tbody tr').trigger('click');
    await flushPromises();
    expect(apiMocks.groupMembers).toHaveBeenCalledTimes(1);
    const drawerEl = document.body.querySelector('[data-testid="vpn-group-members-drawer"]');
    expect(drawerEl).toBeTruthy();
    expect(drawerEl!.textContent).toContain('S112009');
    w.unmount();
  });

  it('V3/V4 權限盤點顯示五大異常、區分網域未納管與 AD 查無此帳號、附開事件單按鈕', async () => {
    const w = mountPage();
    await flushPromises();
    await w.find('[data-testid="vpn-tabs"]').findAll('button').find((b) => b.text().includes('權限盤點'))!.trigger('click');
    await flushPromises();

    expect(w.find('[data-testid="vpn-review-tab"]').exists()).toBe(true);
    expect(w.text()).toContain('S099999');
    expect(w.find('.mark-stub').exists()).toBe(true);

    // 切到 ④ AD 找不到帳號
    await w.find('[data-testid="rv-card-unknown"]').trigger('click');
    await flushPromises();
    expect(w.find('[data-testid="unknown-cls-unmanaged-domain"]').text()).toContain('wholesun.com.tw');
    expect(w.find('[data-testid="unknown-cls-not-found"]').text()).toContain('AD 查無此帳號');
  });

  it('V5 人員時間軸顯示依群組選人下拉與超過 20 人截取提示', async () => {
    const w = mountPage();
    await flushPromises();
    await w.find('[data-testid="vpn-tabs"]').findAll('button').find((b) => b.text().includes('人員時間軸'))!.trigger('click');
    await flushPromises();

    expect(w.find('[data-testid="vpn-timeline-group-select"]').exists()).toBe(true);
    expect(w.text()).toContain('時間軸上限 20 人');
  });

  it('S4: useVpn 的 openGroupMembers / loadGroups / loadPermissionReview 具獨立 seq 防護不互蓋', async () => {
    const { useVpn } = await import('@/composables/useVpn');
    const v = useVpn();

    let resolveOldMember!: (val: VpnGroupMembersResponse) => void;
    let resolveNewMember!: (val: VpnGroupMembersResponse) => void;
    apiMocks.groupMembers
      .mockImplementationOnce(() => new Promise((r) => { resolveOldMember = r; }))
      .mockImplementationOnce(() => new Promise((r) => { resolveNewMember = r; }));

    const m1 = v.openGroupMembers('grp-old');
    const m2 = v.openGroupMembers('grp-new');
    resolveNewMember({ ...SAMPLE_GROUP_MEMBERS, group: { ...SAMPLE_GROUP_MEMBERS.group, name: 'VPN-NEW' } });
    await m2;
    resolveOldMember({ ...SAMPLE_GROUP_MEMBERS, group: { ...SAMPLE_GROUP_MEMBERS.group, name: 'VPN-OLD' } });
    await m1;
    expect(v.groupDrawerData.value?.group.name).toBe('VPN-NEW');

    let resolveOldGroups!: (val: VpnGroupsResponse) => void;
    let resolveNewGroups!: (val: VpnGroupsResponse) => void;
    apiMocks.groups
      .mockImplementationOnce(() => new Promise((r) => { resolveOldGroups = r; }))
      .mockImplementationOnce(() => new Promise((r) => { resolveNewGroups = r; }));

    const g1 = v.loadGroups();
    const g2 = v.loadGroups();
    resolveNewGroups({ ...SAMPLE_GROUPS, summary: { ...SAMPLE_GROUPS.summary, totalGroups: 9 } });
    await g2;
    resolveOldGroups({ ...SAMPLE_GROUPS, summary: { ...SAMPLE_GROUPS.summary, totalGroups: 1 } });
    await g1;
    expect(v.groupsData.value?.summary.totalGroups).toBe(9);

    let resolveOldRev!: (val: VpnPermissionReviewResponse) => void;
    let resolveNewRev!: (val: VpnPermissionReviewResponse) => void;
    apiMocks.permissionReview
      .mockImplementationOnce(() => new Promise((r) => { resolveOldRev = r; }))
      .mockImplementationOnce(() => new Promise((r) => { resolveNewRev = r; }));

    const r1 = v.loadPermissionReview();
    const r2 = v.loadPermissionReview();
    resolveNewRev({ ...SAMPLE_REVIEW, inactiveDays: 60 });
    await r2;
    resolveOldRev({ ...SAMPLE_REVIEW, inactiveDays: 180 });
    await r1;
    expect(v.reviewData.value?.inactiveDays).toBe(60);
  });
});
