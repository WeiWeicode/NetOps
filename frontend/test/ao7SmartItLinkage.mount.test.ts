// @vitest-environment happy-dom
/**
 * AO-7 SmartIT 串接(S1–S3)前端掛載測試:
 *   - S1: VpnSessionsTab 顯示 SmartIT 納管(是 / 否 / —)
 *   - S1: VpnPermissionReviewTab 顯示 ⑥ 非 SmartIT 納管電腦 + 開事件單按鈕,以及 SmartIT 無法連線降級提醒
 *   - S2 / S3: AdHealthChecksTab 顯示未納管工作站 / Server(排除 DC)與 SmartIT 離職/停用帳號(附跳轉按鈕),以及 SmartIT 無法連線降級不影響其餘項目
 */
import { mount } from '@vue/test-utils';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AdHealthChecksResponse } from '@/api/adObjects';
import type { VpnPermissionReviewResponse, VpnSessionsPage } from '@/api/vpn';
import AdHealthChecksTab from '@/components/ad-objects/AdHealthChecksTab.vue';
import VpnPermissionReviewTab from '@/components/vpn/VpnPermissionReviewTab.vue';
import VpnSessionsTab from '@/components/vpn/VpnSessionsTab.vue';
import ui from '@/ui';

vi.mock('@/api/gateway', async (orig) => {
  const actual = await orig<typeof import('@/api/gateway')>();
  return { ...actual, can: () => true };
});

afterEach(() => {
  document.body.innerHTML = '';
});

const EMPTY_META = {
  from: '2026-12-09',
  to: '2026-12-09',
  days: 1,
  hasData: true,
  incomplete: false,
  todayLive: false,
  earliestDay: '2026-12-01',
  partialDays: [],
  missingDays: [],
  failedDays: [],
  nodataDays: [],
};

describe('AO-7 SmartIT 前端串接(S1–S3)', () => {
  it('S1: VpnSessionsTab 顯示 SmartIT 納管「是 / 否 / —」', () => {
    const pageData: VpnSessionsPage = {
      total: 3,
      page: 1,
      pageSize: 20,
      adSynced: true,
      smartItAvailable: true,
      meta: EMPTY_META,
      items: [
        {
          account: 'S100001', accountRaw: 'GSMCTW\\S100001', name: '王小明', department: '資訊部',
          machine: 'NB-MANAGED', loginDay: '2026-12-09', loginAt: '2026-12-09T09:00:00+08:00',
          logoutAt: '2026-12-09T10:00:00+08:00', durationSec: 3600, endReason: 'logout',
          publicIp: '203.0.113.1', privateIp: '172.16.3.1', region: 'TW', clientVer: '6.2', os: 'Windows',
          vpnGroups: [], smartItManaged: true, smartItSerial: 'SER-001',
        },
        {
          account: 'S100002', accountRaw: 'GSMCTW\\S100002', name: '林小美', department: '財會部',
          machine: 'HOME-PC', loginDay: '2026-12-09', loginAt: '2026-12-09T11:00:00+08:00',
          logoutAt: '2026-12-09T12:00:00+08:00', durationSec: 3600, endReason: 'logout',
          publicIp: '203.0.113.2', privateIp: '172.16.3.2', region: 'TW', clientVer: '6.2', os: 'Windows',
          vpnGroups: [], smartItManaged: false, smartItSerial: null,
        },
        {
          account: 'S100003', accountRaw: 'GSMCTW\\S100003', name: '陳大華', department: '業務部',
          machine: '', loginDay: '2026-12-09', loginAt: '2026-12-09T13:00:00+08:00',
          logoutAt: '2026-12-09T14:00:00+08:00', durationSec: 3600, endReason: 'logout',
          publicIp: '203.0.113.3', privateIp: '172.16.3.3', region: 'TW', clientVer: '6.2', os: 'Windows',
          vpnGroups: [], smartItManaged: null, smartItSerial: null,
        },
      ],
    };

    const w = mount(VpnSessionsTab, {
      attachTo: document.body,
      global: { plugins: [ui] },
      props: {
        data: pageData, from: '2026-12-09', to: '2026-12-09', loading: false, exporting: false, canExport: false,
        account: '', machine: '', region: '', endReason: '', sort: 'loginAt:desc', page: 1, pageSize: 20,
        eventsModalOpen: false, eventsTarget: null, eventsLoading: false, eventsError: null, eventsList: [],
      },
    });

    expect(w.find('[data-testid="vpn-smartit-yes"]').text()).toBe('是');
    expect(w.find('[data-testid="vpn-smartit-no"]').text()).toBe('否');
    expect(w.find('[data-testid="vpn-smartit-na"]').text()).toBe('—');
    w.unmount();
  });

  it('S1: VpnPermissionReviewTab 顯示 ⑥ 非 SmartIT 納管電腦與 SmartIT 無法連線降級提醒', async () => {
    const baseReview: VpnPermissionReviewResponse = {
      from: '2026-12-09', to: '2026-12-09', inactiveDays: 90, managedDomains: ['gsmc.com.tw'],
      highPrivPatterns: ['VPN-*-mgmt'],
      historyInfo: { earliestVpnDay: '2026-01-01', availableDays: 340, inactiveDays: 90, historyShorterThanThreshold: false },
      membershipNote: '群組成員以目前最新 AD 目錄快照為準',
      smartItAvailable: true,
      smartItNotice: null,
      summary: {
        disabledOrResignedInGroup: 0, inactiveMembers: 0, noVpnGroup: 0, missingBaseGroup: 0,
        unknownNotFound: 0, unknownUnmanagedDomain: 0, nonTwHighPrivLogins: 0, unmanagedVpnMachines: 1, totalAnomalies: 1,
      },
      disabledOrResignedInGroup: [], inactiveMembers: [], loggedInWithoutVpnGroup: [],
      unknownAdAccounts: [], nonTwHighPrivLogins: [],
      unmanagedVpnMachines: [
        { machine: 'HOME-BYOD-PC', normalizedMachine: 'HOME-BYOD-PC', sessionsCount: 3, lastLoginAt: '2026-12-09T10:00:00+08:00', accounts: ['S100001'], regions: ['TW'], os: 'Windows' },
      ],
      meta: EMPTY_META,
    };

    const w = mount(VpnPermissionReviewTab, {
      attachTo: document.body,
      global: { plugins: [ui] },
      props: { data: baseReview, loading: false, adNotSynced: false },
    });
    await w.find('[data-testid="rv-card-unmanagedMachines"]').trigger('click');
    expect(w.find('[data-testid="rv-unmanaged-machines-list"]').text()).toContain('HOME-BYOD-PC');
    expect(w.find('[data-testid="rv-unmanaged-machines-list"]').text()).toContain('開事件單');
    w.unmount();

    const wOff = mount(VpnPermissionReviewTab, {
      attachTo: document.body,
      global: { plugins: [ui] },
      props: {
        data: { ...baseReview, smartItAvailable: false, smartItNotice: 'SmartIT 無法連線', unmanagedVpnMachines: [] },
        loading: false,
        adNotSynced: false,
      },
    });
    await wOff.find('[data-testid="rv-card-unmanagedMachines"]').trigger('click');
    expect(wOff.find('[data-testid="rv-smartit-unavailable"]').text()).toContain('SmartIT 無法連線');
    wOff.unmount();
  });

  it('S2 / S3: AdHealthChecksTab 顯示未納管工作站/Server 與 SmartIT 停用帳號及降級狀態', async () => {
    const baseHealth: AdHealthChecksResponse = {
      staleDays: 90,
      checkedAt: '2026-12-11T08:00:00.000Z',
      privilegedGroupNames: ['Domain Admins'],
      smartItAvailable: true,
      smartItNotice: null,
      summary: {
        disabledInGroups: 0, staleUsers: 0, staleComputers: 0, passwordNeverExpires: 0,
        passwordNotRequired: 0, emptyGroups: 0, privilegedMembers: 0, recentGroupChanges: 0,
        descriptionSuspectedPassword: 0, adComputersNotInSmartIt: 1, adServersNotInSmartIt: 1, smartItDisabledUsers: 1,
      },
      disabledInGroups: [], staleUsers: [], staleComputers: [], passwordNeverExpires: [],
      passwordNotRequired: [], emptyGroups: [], privilegedMembers: [], recentGroupChanges: [],
      descriptionSuspectedPassword: [],
      adComputersNotInSmartIt: [
        { objectGuid: 'c-1', domain: 'gsmc.com.tw', objectClass: 'computer', sam: 'NB-UNMANAGED$', name: 'NB-UNMANAGED', displayName: null, department: null, ouPath: 'Workstations', dnsHostName: 'nb-unmanaged.gsmc.com.tw', os: 'Windows 11 Pro', osVersion: '24H2', lastLogonAt: '2026-12-10T01:00:00Z', isServer: false },
      ],
      adServersNotInSmartIt: [
        { objectGuid: 'c-2', domain: 'gsmc.com.tw', objectClass: 'computer', sam: 'APP-SRV01$', name: 'APP-SRV01', displayName: null, department: null, ouPath: 'Servers', dnsHostName: 'app-srv01.gsmc.com.tw', os: 'Windows Server 2022', osVersion: null, lastLogonAt: '2026-12-10T01:00:00Z', isServer: true },
      ],
      smartItDisabledUsers: [
        { serial: 'SER-001', computerName: 'NB-MANAGED', ip: '10.10.10.11', domain: 'gsmc.com.tw', smartItUserAccount: 'S100002', smartItUserName: '停用陳', smartItDepartment: '資訊部', agentOnline: true, agentLastCheckAt: '2026-12-11T07:00:00Z', auditAt: '2026-12-10T01:00:00Z', adObjectGuid: 'u-2', adDomain: 'gsmc.com.tw', adSam: 'S100002', adDisplayName: '停用陳', adOuPath: 'Users', reasons: ['disabled'] },
      ],
    };

    const w = mount(AdHealthChecksTab, {
      attachTo: document.body,
      global: { plugins: [ui] },
      props: { data: baseHealth, loading: false, error: null, staleDays: 90 },
    });

    await w.find('[data-testid="health-card-adComputersNotInSmartIt"]').trigger('click');
    expect(w.find('[data-testid="health-list-adComputersNotInSmartIt"]').text()).toContain('NB-UNMANAGED');

    await w.find('[data-testid="health-card-adServersNotInSmartIt"]').trigger('click');
    expect(w.find('[data-testid="health-list-adServersNotInSmartIt"]').text()).toContain('APP-SRV01');

    await w.find('[data-testid="health-card-smartItDisabledUsers"]').trigger('click');
    const s3Text = w.find('[data-testid="health-list-smartItDisabledUsers"]').text();
    expect(s3Text).toContain('NB-MANAGED');
    expect(s3Text).toContain('S100002');
    expect(s3Text).toContain('看 SmartIT 端點');
    expect(s3Text).toContain('開事件單');
    w.unmount();

    const wOff = mount(AdHealthChecksTab, {
      attachTo: document.body,
      global: { plugins: [ui] },
      props: {
        data: { ...baseHealth, smartItAvailable: false, smartItNotice: 'SmartIT 無法連線', adComputersNotInSmartIt: [], adServersNotInSmartIt: [], smartItDisabledUsers: [] },
        loading: false, error: null, staleDays: 90,
      },
    });
    await wOff.find('[data-testid="health-card-smartItDisabledUsers"]').trigger('click');
    expect(wOff.find('[data-testid="health-smartit-unavailable"]').text()).toContain('SmartIT 無法連線');
    wOff.unmount();
  });
});

describe('AO 驗收:權限盤點 ④ 事件單按鈕與 ⑥ 行動裝置小節', () => {
  const review = (): VpnPermissionReviewResponse => ({
    from: '2026-12-09', to: '2026-12-09', inactiveDays: 90, managedDomains: ['gsmc.com.tw'],
    highPrivPatterns: ['VPN-*-mgmt'],
    historyInfo: { earliestVpnDay: '2026-01-01', availableDays: 340, inactiveDays: 90, historyShorterThanThreshold: false },
    membershipNote: '群組成員以目前最新 AD 目錄快照為準',
    smartItAvailable: true,
    smartItNotice: null,
    summary: {
      disabledOrResignedInGroup: 0, inactiveMembers: 0, noVpnGroup: 0, missingBaseGroup: 0,
      unknownNotFound: 1, unknownUnmanagedDomain: 1, nonTwHighPrivLogins: 0, unmanagedVpnMachines: 1, mobileVpnMachines: 1, totalAnomalies: 2,
    },
    disabledOrResignedInGroup: [], inactiveMembers: [], loggedInWithoutVpnGroup: [],
    unknownAdAccounts: [
      { account: 'GHOST01', accountRaw: 'gsmctw\\ghost01', classification: 'not-found', detectedDomain: 'gsmc.com.tw', sessionsCount: 2, lastLoginAt: '2026-12-09T10:00:00+08:00', regions: ['TW'], machines: [] },
      { account: 'A001', accountRaw: 'gsc\\a001', classification: 'unmanaged-domain', detectedDomain: 'gsc', sessionsCount: 1, lastLoginAt: '2026-12-09T09:00:00+08:00', regions: ['TW'], machines: [] },
    ],
    nonTwHighPrivLogins: [],
    unmanagedVpnMachines: [
      { machine: 'HOME-BYOD-PC', normalizedMachine: 'HOME-BYOD-PC', sessionsCount: 3, lastLoginAt: '2026-12-09T10:00:00+08:00', accounts: ['S100001'], regions: ['TW'], os: 'Windows' },
    ],
    mobileVpnMachines: [
      { machine: 'Alice-iPhone', normalizedMachine: 'ALICE-IPHONE', sessionsCount: 2, lastLoginAt: '2026-12-09T11:00:00+08:00', accounts: ['S100001'], regions: ['TW'], os: 'Apple iOS 17.1' },
    ],
    meta: EMPTY_META,
  });

  it('④ 每一列(含網域未納管)都有開事件單按鈕', async () => {
    const w = mount(VpnPermissionReviewTab, {
      attachTo: document.body,
      global: { plugins: [ui] },
      props: { data: review(), loading: false, adNotSynced: false },
    });
    await w.find('[data-testid="rv-card-unknown"]').trigger('click');
    const rows = w.findAll('.rv-row');
    expect(rows).toHaveLength(2);
    for (const r of rows) expect(r.text()).toContain('開事件單');
    w.unmount();
  });

  it('⑥ iOS / Android 另列「行動裝置」小節,不混入非 SmartIT 納管清單', async () => {
    const w = mount(VpnPermissionReviewTab, {
      attachTo: document.body,
      global: { plugins: [ui] },
      props: { data: review(), loading: false, adNotSynced: false },
    });
    await w.find('[data-testid="rv-card-unmanagedMachines"]').trigger('click');
    expect(w.find('[data-testid="rv-unmanaged-machines-list"]').text()).not.toContain('Alice-iPhone');
    const mobile = w.find('[data-testid="rv-mobile-machines"]');
    expect(mobile.text()).toContain('行動裝置');
    expect(mobile.text()).toContain('Alice-iPhone');
    expect(w.find('[data-testid="rv-card-unmanagedMachines"]').text()).toContain('1');
    w.unmount();
  });
});
