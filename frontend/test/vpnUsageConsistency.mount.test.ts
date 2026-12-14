// @vitest-environment happy-dom
/**
 * AO-6 前端掛載測試(VpnUsageConsistencyTab.vue):
 *   - 渲染 V6(有授權但未使用、規則從未命中、遭 Deny 規則阻擋、保留期限提醒、天數切換)與 V4 MarkButton
 *   - 渲染 V7(說明與 PA 目的不符、停用規則仍有成員、有成員無規則、PA Group Mapping 差異含未納管網域區分)
 *   - V6 ClickHouse 失敗時不影響下方 V7 一致性檢查正常呈現
 *   - 舊快照未含 Group Mapping 時顯示友善提醒
 */
import { mount } from '@vue/test-utils';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { VpnConsistencyCheckResponse, VpnUsageAuditResponse } from '@/api/vpn';
import VpnUsageConsistencyTab from '@/components/vpn/VpnUsageConsistencyTab.vue';
import ui from '@/ui';

vi.mock('@/api/gateway', async (orig) => {
  const actual = await orig<typeof import('@/api/gateway')>();
  return {
    ...actual,
    can: () => true,
  };
});

const SAMPLE_USAGE: VpnUsageAuditResponse = {
  days: 30,
  from: '2026-11-12',
  to: '2026-12-11',
  policyAvailable: true,
  trafficTtlDays: 3,
  retentionShorterThanDays: true,
  retentionNotice: 'ClickHouse 原始流量表目前僅保留 3 天(少於查詢的 30 天)',
  truncated: false,
  truncatedNotice: null,
  unusedAuthorizedIncomplete: false,
  summary: {
    authorizedGroupsChecked: 1,
    unusedAuthorizedCount: 1,
    neverHitRulesCount: 1,
    deniedLogCount: 7,
    deniedUsersCount: 1,
    totalTrafficLogCount: 49,
  },
  groupUsageSummary: [
    {
      groupGuid: 'g-1',
      domain: 'gsmc.com.tw',
      name: 'VPN-ERP',
      sam: 'VPN-ERP',
      kind: 'access',
      paRuleNames: ['Rule-ERP'],
      targetSummary: '10.10.20.10',
      memberCount: 2,
      usedMemberCount: 1,
      unusedMemberCount: 1,
      totalLogCount: 42,
      totalBytes: 120000,
      lastUsedAt: '2026-12-11T15:00:00+08:00',
    },
  ],
  unusedAuthorizedGroups: [
    {
      objectGuid: 'u-2',
      domain: 'gsmc.com.tw',
      account: 'S100002',
      displayName: '林小明',
      department: '財會部',
      ouPath: 'Users',
      disabled: false,
      resignedOu: false,
      groupGuid: 'g-1',
      groupName: 'VPN-ERP',
      groupKind: 'access',
      paRuleNames: ['Rule-ERP'],
      targetSummary: '10.10.20.10',
    },
  ],
  neverHitRules: [
    {
      ruleName: 'Rule-Never-Hit',
      position: 2,
      action: 'allow',
      fromZones: ['sslvpn'],
      toZones: ['trust'],
      destinations: ['10.10.20.20'],
      sourceUsers: ['gsmctw\\VPN-ERP'],
      linkedGroups: [{ groupGuid: 'g-1', name: 'VPN-ERP', domain: 'gsmc.com.tw', memberCount: 2 }],
      schedule: null,
      description: null,
    },
  ],
  deniedVpnUsers: [
    {
      objectGuid: 'u-2',
      domain: 'gsmc.com.tw',
      account: 'S100002',
      accountRaw: 'gsmctw\\S100002',
      displayName: '林小明',
      department: '財會部',
      ruleName: 'Rule-VPN-Deny',
      action: 'deny',
      logCount: 7,
      bytes: 500,
      lastBlockedAt: '2026-12-11T15:30:00+08:00',
      vpnGroups: [{ groupGuid: 'g-1', name: 'VPN-ERP', kind: 'access' }],
    },
  ],
  topAccountRuleUsage: [],
};

const SAMPLE_CONSISTENCY: VpnConsistencyCheckResponse = {
  checkedAt: '2026-12-11T16:00:00+08:00',
  policyAvailable: true,
  policyFetchedAt: '2026-12-11T15:30:00+08:00',
  managedDomains: ['gsmc.com.tw'],
  summary: {
    descPolicyMismatch: 1,
    disabledRuleWithMembers: 1,
    membersWithoutRules: 1,
    groupMappingPaOnlyNotFound: 1,
    groupMappingPaOnlyUnmanaged: 1,
    groupMappingAdOnly: 1,
    totalAnomalies: 5,
  },
  descPolicyMismatch: [
    {
      groupGuid: 'g-1',
      domain: 'gsmc.com.tw',
      name: 'VPN-ERP',
      sam: 'VPN-ERP',
      description: 'ERP 10.10.99.99',
      descIpHints: ['10.10.99.99'],
      paRuleNames: ['Rule-ERP'],
      policyDestinations: ['10.10.20.10'],
      memberCount: 2,
    },
  ],
  disabledRuleWithMembers: [
    {
      ruleName: 'Rule-Disabled-Old',
      position: 3,
      action: 'allow',
      destinations: ['10.10.30.10'],
      groupGuid: 'g-3',
      groupName: 'VPN-OLD',
      groupSam: 'VPN-OLD',
      domain: 'gsmc.com.tw',
      memberCount: 1,
      activeRuleCount: 0,
    },
  ],
  membersWithoutRules: [
    {
      groupGuid: 'g-4',
      domain: 'gsmc.com.tw',
      name: 'VPN-ORPHAN',
      sam: 'VPN-ORPHAN',
      kind: 'access',
      ouPath: 'VPN',
      memberCount: 1,
      reason: 'no-pa-rule',
      disabledRuleNames: [],
    },
  ],
  groupMappingDiff: {
    available: true,
    error: null,
    notice: null,
    unmappedDomains: [],
    mappings: [
      { name: 'AD-GSMC', disabled: false, userDomain: 'gsmctw', serverProfile: 'LDAP-GSMC', includeCount: 3, mode: 'include-list' },
    ],
    paOnly: [
      { mappingName: 'AD-GSMC', entryRaw: 'cn=vpn-ghost,dc=gsmc,dc=com,dc=tw', extractedName: 'vpn-ghost', detectedDomain: 'gsmc.com.tw', classification: 'not-found' },
      { mappingName: 'AD-GSMC', entryRaw: 'cn=vpn-ext,dc=other,dc=local', extractedName: 'vpn-ext', detectedDomain: 'other.local', classification: 'unmanaged-domain' },
    ],
    adOnly: [
      { groupGuid: 'g-2', domain: 'gsmc.com.tw', name: 'VPN-CRM', sam: 'VPN-CRM', dn: 'CN=VPN-CRM,DC=gsmc,DC=com,DC=tw', memberCount: 1, paRuleNames: ['Rule-ERP'] },
    ],
  },
};

afterEach(() => {
  document.body.innerHTML = '';
});

describe('VpnUsageConsistencyTab (AO-6 V6 & V7)', () => {
  it('渲染 V6 與 V7 異常卡片、切換子頁籤並提供開事件單按鈕', async () => {
    const w = mount(VpnUsageConsistencyTab, {
      attachTo: document.body,
      global: { plugins: [ui] },
      props: {
        usage: SAMPLE_USAGE,
        usageLoading: false,
        usageError: null,
        usageDays: 30,
        consistency: SAMPLE_CONSISTENCY,
        consistencyLoading: false,
        consistencyError: null,
        adNotSynced: false,
      },
    });

    // 保留期限提醒與 V6 未使用清單
    expect(w.find('[data-testid="v6-retention-alert"]').text()).toContain('3 天');
    expect(w.find('[data-testid="v6-unused-list"]').text()).toContain('S100002');
    expect(w.find('[data-testid="v6-unused-list"]').text()).toContain('開事件單');

    // 切換 V6-② 規則從未命中 & V6-③ 遭 Deny 阻擋
    await w.find('[data-testid="v6-card-neverHit"]').trigger('click');
    expect(w.find('[data-testid="v6-never-hit-list"]').text()).toContain('Rule-Never-Hit');
    await w.find('[data-testid="v6-card-denied"]').trigger('click');
    expect(w.find('[data-testid="v6-denied-list"]').text()).toContain('Rule-VPN-Deny');

    // V7-① 說明不符 → 切換到 V7-④ Group Mapping 差異
    expect(w.find('[data-testid="v7-desc-mismatch-list"]').text()).toContain('10.10.99.99');
    await w.find('[data-testid="v7-card-groupMapping"]').trigger('click');
    const gmText = w.find('[data-testid="v7-group-mapping-panel"]').text();
    expect(gmText).toContain('vpn-ghost');
    expect(gmText).toContain('AD 查無此群組');
    expect(gmText).toContain('未納管網域');
    expect(gmText).toContain('VPN-CRM');

    w.unmount();
  });

  it('V6 ClickHouse 失敗時獨立顯示錯誤且不影響 V7 正常顯示,並支援 M1 groupMappingsError 與 S2 unmappedDomains 提示', async () => {
    const w = mount(VpnUsageConsistencyTab, {
      attachTo: document.body,
      global: { plugins: [ui] },
      props: {
        usage: null,
        usageLoading: false,
        usageError: 'ClickHouse 查詢逾時',
        usageDays: 30,
        consistency: {
          ...SAMPLE_CONSISTENCY,
          groupMappingDiff: {
            available: false,
            error: 'PaApiError',
            notice: 'PA Group Mapping 上次收集失敗(PaApiError)',
            unmappedDomains: [],
            mappings: [],
            paOnly: [],
            adOnly: [],
          },
        },
        consistencyLoading: false,
        consistencyError: null,
        adNotSynced: false,
      },
    });

    expect(w.find('[data-testid="v6-usage-error"]').text()).toContain('ClickHouse 查詢逾時');
    expect(w.find('[data-testid="v7-desc-mismatch-list"]').text()).toContain('VPN-ERP');
    await w.find('[data-testid="v7-card-groupMapping"]').trigger('click');
    expect(w.find('[data-testid="v7-gm-unavailable"]').text()).toContain('PaApiError');

    w.unmount();

    // M2 truncated=true 與 S2 unmappedDomains 畫面提示
    const w2 = mount(VpnUsageConsistencyTab, {
      attachTo: document.body,
      global: { plugins: [ui] },
      props: {
        usage: {
          ...SAMPLE_USAGE,
          truncated: true,
          unusedAuthorizedIncomplete: true,
          truncatedNotice: '使用者 × 規則明細超過 50,000 列上限,已停用未使用清單',
          unusedAuthorizedGroups: [],
          summary: { ...SAMPLE_USAGE.summary, unusedAuthorizedCount: null },
        },
        usageLoading: false,
        usageError: null,
        usageDays: 30,
        consistency: {
          ...SAMPLE_CONSISTENCY,
          groupMappingDiff: {
            ...SAMPLE_CONSISTENCY.groupMappingDiff,
            unmappedDomains: ['gsc'],
          },
        },
        consistencyLoading: false,
        consistencyError: null,
        adNotSynced: false,
      },
    });

    expect(w2.find('[data-testid="v6-card-unused"]').text()).toContain('不完整');
    expect(w2.find('[data-testid="v6-unused-truncated"]').text()).toContain('50,000');
    await w2.find('[data-testid="v7-card-groupMapping"]').trigger('click');
    expect(w2.find('[data-testid="v7-gm-unmapped"]').text()).toContain('NETOPS_AD_NETBIOS_MAP');
    expect(w2.find('[data-testid="v7-gm-unmapped"]').text()).toContain('gsc');

    w2.unmount();
  });
});
