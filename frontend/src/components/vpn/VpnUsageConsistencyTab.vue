<script setup lang="ts">
/**
 * VPN 使用紀錄 › 使用與一致性分頁(AO-6 V6 & V7;docs/AD-OBJECT-VPN-PLAN.md §6):
 *   - V6 實際使用 vs 授權(ClickHouse 原始 TRAFFIC 表 from_zone='sslvpn',最長 30 天):
 *       ① 群組有授權但近 N 天未使用(多群組規則歸屬到使用者所屬群組)
 *       ② 啟用中的 VPN 規則從未命中
 *       ③ 依 deny / drop 規則被擋的 VPN 使用者
 *       + 群組實際使用彙總表
 *   - V7 設定一致性檢查(AD 物件 × PA 安全規則 × PA Group Mapping):
 *       ① AD 說明欄 IP 與 PA 規則目的不符
 *       ② PA 規則已停用但對應 AD 群組仍有成員
 *       ③ AD VPN 群組有成員但無啟用 PA 規則
 *       ④ PA Group Mapping 與 AD 群組差異
 *   - 每筆異常列均支援 V4 MarkButton(source: 'ad-object', kind: 'vpn-review')
 */
import { computed, ref } from 'vue';
import type { MarkEvidenceDraft } from '@/api/incident';
import {
  formatVpnTime,
  type VpnConsistencyCheckResponse,
  type VpnUsageAuditResponse,
} from '@/api/vpn';
import MarkButton from '@/components/incident/MarkButton.vue';
import PersonSourceTag from '@/components/ad-objects/PersonSourceTag.vue';

const props = defineProps<{
  usage: VpnUsageAuditResponse | null;
  usageLoading: boolean;
  usageError: string | null;
  usageDays: number;
  consistency: VpnConsistencyCheckResponse | null;
  consistencyLoading: boolean;
  consistencyError: string | null;
  adNotSynced: boolean;
}>();

const emit = defineEmits<{
  (e: 'change-days', days: number): void;
  (e: 'pick-account', account: string): void;
}>();

const DAYS_OPTIONS = [
  { value: '7', label: '近 7 天' },
  { value: '14', label: '近 14 天' },
  { value: '30', label: '近 30 天' },
];

type UsageSection = 'unused' | 'neverHit' | 'denied' | 'summary';
type ConsistencySection = 'descMismatch' | 'disabledRule' | 'noRules' | 'groupMapping';

const activeUsage = ref<UsageSection>('unused');
const activeConsistency = ref<ConsistencySection>('descMismatch');

const usageCards = computed(() => {
  const s = props.usage?.summary;
  const incomplete = Boolean(props.usage?.unusedAuthorizedIncomplete || props.usage?.truncated);
  return [
    {
      key: 'unused' as const,
      label: '① 有授權但未使用',
      count: s?.unusedAuthorizedCount ?? 0,
      // P1:0 個授權群組可檢查時不可顯示成綠色 0(避免誤以為全部有使用)
      badgeText: incomplete ? '不完整' : s && s.authorizedGroupsChecked === 0 ? '未檢查' : String(s?.unusedAuthorizedCount ?? 0),
      tone: 'warning',
    },
    { key: 'neverHit' as const, label: '② 規則從未命中', count: s?.neverHitRulesCount ?? 0, badgeText: String(s?.neverHitRulesCount ?? 0), tone: 'info' },
    { key: 'denied' as const, label: '③ 遭 Deny 規則阻擋', count: s?.deniedUsersCount ?? 0, badgeText: String(s?.deniedUsersCount ?? 0), tone: 'danger' },
    { key: 'summary' as const, label: '群組實際使用彙總', count: s?.authorizedGroupsChecked ?? 0, badgeText: String(s?.authorizedGroupsChecked ?? 0), tone: 'neutral' },
  ];
});

const consistencyCards = computed(() => {
  const s = props.consistency?.summary;
  const gmCount = (s?.groupMappingPaOnlyNotFound ?? 0) + (s?.groupMappingPaOnlyUnmanaged ?? 0) + (s?.groupMappingAdOnly ?? 0);
  return [
    { key: 'descMismatch' as const, label: '① AD 說明與 PA 目的不符', count: s?.descPolicyMismatch ?? 0, tone: 'warning' },
    { key: 'disabledRule' as const, label: '② 停用規則仍有群組成員', count: s?.disabledRuleWithMembers ?? 0, tone: 'warning' },
    { key: 'noRules' as const, label: '③ 有成員但無啟用 PA 規則', count: s?.membersWithoutRules ?? 0, tone: 'danger' },
    { key: 'groupMapping' as const, label: '④ PA Group Mapping 差異', count: gmCount, tone: 'info' },
  ];
});

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 ** 2) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 ** 3) return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
  return `${(bytes / 1024 ** 3).toFixed(2)} GB`;
}

function buildUsageDraft(
  checkType: string,
  title: string,
  lookup: { type: 'account' | 'group'; value: string },
  extra: Record<string, unknown>,
  severity: 'critical' | 'high' | 'medium' | 'low' = 'medium',
): MarkEvidenceDraft {
  const u = props.usage;
  const summary = `VPN 實際使用稽核：${title}`;
  return {
    source: 'ad-object',
    kind: 'vpn-review',
    summary,
    defaultTitle: summary.slice(0, 100),
    defaultSeverity: severity,
    defaultCategory: 'policy',
    link:
      lookup.type === 'account'
        ? `/firewall/vpn?tab=sessions&account=${encodeURIComponent(lookup.value)}`
        : '/firewall/vpn?tab=usage',
    lookupKey: lookup,
    data: {
      checkType,
      from: u?.from,
      to: u?.to,
      ...extra,
    },
  };
}

function buildConsistencyDraft(
  checkType: string,
  title: string,
  groupName: string,
  extra: Record<string, unknown>,
  severity: 'critical' | 'high' | 'medium' | 'low' = 'medium',
): MarkEvidenceDraft {
  const summary = `VPN 設定一致性：${title}`;
  return {
    source: 'ad-object',
    kind: 'vpn-review',
    summary,
    defaultTitle: summary.slice(0, 100),
    defaultSeverity: severity,
    defaultCategory: 'policy',
    link: '/firewall/vpn?tab=usage',
    lookupKey: { type: 'group', value: groupName },
    data: {
      checkType,
      groupName,
      ...extra,
    },
  };
}
</script>

<template>
  <div class="vpn-usage-consistency no-print" data-testid="vpn-usage-tab">
    <GCard v-if="adNotSynced" data-testid="vpn-usage-not-synced">
      <GEmpty
        title="尚無 AD 目錄快照"
        description="需要 AD 目錄同步快照才能執行 VPN 實際使用稽核與設定一致性檢查。"
      />
    </GCard>

    <template v-else>
      <!-- V6: 實際使用 vs 授權 -->
      <section class="uc-section" data-testid="v6-usage-section">
        <div class="uc-header">
          <div>
            <h2 class="uc-title">實際使用 vs 授權（V6）</h2>
            <p class="uc-sub muted xs">
              查詢 ClickHouse 原始 TRAFFIC（<code>from_zone = sslvpn</code>，上限 30 天）比對 AD VPN 群組授權與 PA 安全規則
            </p>
          </div>
          <GSegmented
            :model-value="String(usageDays)"
            :options="DAYS_OPTIONS"
            data-testid="v6-days-select"
            @update:model-value="emit('change-days', Number($event))"
          />
        </div>

        <GAlert v-if="usageError" tone="danger" title="無法載入 VPN 實際流量稽核（不影響下方設定一致性檢查）" data-testid="v6-usage-error">
          {{ usageError }}
        </GAlert>
        <GAlert
          v-else-if="usage && usage.retentionShorterThanDays && usage.retentionNotice"
          tone="warning"
          title="原始流量保留期限短於查詢區間"
          data-testid="v6-retention-alert"
        >
          {{ usage.retentionNotice }}
        </GAlert>
        <GAlert
          v-if="usage && usage.truncated"
          tone="warning"
          title="資料量超過上限，未使用清單不完整"
          data-testid="v6-truncated-alert"
        >
          {{ usage.truncatedNotice || '使用者流量組合超過 50,000 筆上限，為避免誤報不輸出「有授權但未使用」清單，請縮小查詢天數。' }}
        </GAlert>

        <div class="uc-cards">
          <button
            v-for="c in usageCards"
            :key="c.key"
            type="button"
            class="uc-card"
            :class="{ active: activeUsage === c.key }"
            :data-testid="`v6-card-${c.key}`"
            @click="activeUsage = c.key"
          >
            <span class="uc-card-label">{{ c.label }}</span>
            <GBadge :tone="c.key === 'summary' ? 'neutral' : c.badgeText === '不完整' || c.badgeText === '未檢查' || c.count > 0 ? c.tone : 'success'" variant="soft">
              {{ c.badgeText }}
            </GBadge>
          </button>
        </div>

        <GCard v-if="!usageError" :loading="usageLoading">
          <template v-if="!usage">
            <GEmpty title="載入中..." />
          </template>

          <!-- V6-① 群組有授權但近 N 天未使用 -->
          <template v-else-if="activeUsage === 'unused'">
            <GAlert
              v-if="usage.unusedAuthorizedIncomplete || usage.truncated"
              tone="warning"
              title="資料量超過上限，清單不完整"
              data-testid="v6-unused-truncated"
            >
              {{ usage.truncatedNotice || '資料量超過上限，為避免誤報未使用人員，請縮小查詢天數（例如改查近 7 天或 14 天）。' }}
            </GAlert>
            <GEmpty
              v-else-if="usage.summary.authorizedGroupsChecked === 0"
              title="沒有可檢查的授權群組(群組未對應到 PA 規則)"
              data-testid="v6-unused-no-groups"
            />
            <GEmpty
              v-else-if="!usage.unusedAuthorizedGroups.length"
              :title="`近 ${usage.days} 天內所有授權群組成員皆有實際流量`"
            />
            <div v-else class="uc-list" data-testid="v6-unused-list">
              <div
                v-for="it in usage.unusedAuthorizedGroups"
                :key="`${it.groupGuid}:${it.objectGuid}`"
                class="uc-row"
              >
                <div class="uc-main">
                  <button type="button" class="acct-link mono" @click="emit('pick-account', it.account)">
                    {{ it.account }}
                  </button>
                  <span>{{ it.displayName || '—' }}</span>
                  <span v-if="it.department" class="muted xs">· {{ it.department }}</span>
                  <PersonSourceTag :source="it.personSource" />
                  <GBadge tone="warning" variant="soft">{{ it.groupName }}</GBadge>
                  <GBadge v-if="it.disabled" tone="danger" variant="soft">帳號停用/到期</GBadge>
                  <GBadge v-if="it.resignedOu" tone="danger" variant="soft">離職 OU</GBadge>
                  <span class="muted xs">規則：{{ it.paRuleNames.join('、') }}</span>
                  <span v-if="it.targetSummary" class="muted xs">目標：{{ it.targetSummary }}</span>
                </div>
                <MarkButton
                  size="sm"
                  label="開事件單"
                  :draft="
                    buildUsageDraft(
                      'vpn-unused-authorized',
                      `${it.account} 持有 ${it.groupName} 但近 ${usage.days} 天未使用`,
                      { type: 'account', value: it.account },
                      {
                        account: it.account,
                        domain: it.domain,
                        groupGuid: it.groupGuid,
                        groupName: it.groupName,
                        groupKind: it.groupKind,
                        rule: it.paRuleNames[0],
                        disabled: it.disabled,
                        resignedOu: it.resignedOu,
                      },
                      it.disabled || it.resignedOu ? 'high' : 'medium',
                    )
                  "
                />
              </div>
            </div>
          </template>

          <!-- V6-② 啟用中的 VPN 規則從未命中 -->
          <template v-else-if="activeUsage === 'neverHit'">
            <GEmpty
              v-if="!usage.neverHitRules.length"
              :title="`近 ${usage.days} 天內所有啟用中的 VPN 規則皆有命中`"
            />
            <div v-else class="uc-list" data-testid="v6-never-hit-list">
              <div v-for="r in usage.neverHitRules" :key="r.ruleName" class="uc-row">
                <div class="uc-main">
                  <span class="mono">#{{ r.position }} {{ r.ruleName }}</span>
                  <GBadge tone="info" variant="soft">{{ r.action }}</GBadge>
                  <span class="muted xs">目的：{{ r.destinations.join(', ') || '—' }}</span>
                  <GBadge v-for="g in r.linkedGroups" :key="g.groupGuid" tone="neutral" variant="soft">
                    {{ g.name }}（{{ g.memberCount }} 人）
                  </GBadge>
                  <span v-if="r.schedule" class="muted xs">排程：{{ r.schedule }}</span>
                </div>
                <MarkButton
                  size="sm"
                  label="開事件單"
                  :draft="
                    buildUsageDraft(
                      'vpn-never-hit-rule',
                      `PA VPN 規則 ${r.ruleName} 近 ${usage.days} 天從未命中`,
                      { type: 'group', value: r.linkedGroups[0]?.name ?? r.ruleName },
                      {
                        rule: r.ruleName,
                        action: r.action,
                        groupName: r.linkedGroups[0]?.name,
                        groups: r.linkedGroups.map((g) => g.name),
                      },
                      'low',
                    )
                  "
                />
              </div>
            </div>
          </template>

          <!-- V6-③ 依 deny 規則被擋的 VPN 使用者 -->
          <template v-else-if="activeUsage === 'denied'">
            <GEmpty
              v-if="!usage.deniedVpnUsers.length"
              :title="`近 ${usage.days} 天內無遭 Deny 規則阻擋的 VPN 使用者`"
            />
            <div v-else class="uc-list" data-testid="v6-denied-list">
              <div v-for="d in usage.deniedVpnUsers" :key="`${d.account}:${d.ruleName}:${d.action}`" class="uc-row">
                <div class="uc-main">
                  <button type="button" class="acct-link mono" @click="emit('pick-account', d.account)">
                    {{ d.account }}
                  </button>
                  <span>{{ d.displayName || '—' }}</span>
                  <span v-if="d.department" class="muted xs">· {{ d.department }}</span>
                  <PersonSourceTag :source="d.personSource" />
                  <GBadge tone="danger" variant="soft">{{ d.action }}</GBadge>
                  <span class="mono xs">規則：{{ d.ruleName }}</span>
                  <span class="muted xs">{{ d.logCount.toLocaleString() }} 筆 log · 最後：{{ formatVpnTime(d.lastBlockedAt) }}</span>
                  <GBadge v-for="g in d.vpnGroups" :key="g.groupGuid" tone="neutral" variant="soft">{{ g.name }}</GBadge>
                </div>
                <MarkButton
                  size="sm"
                  label="開事件單"
                  :draft="
                    buildUsageDraft(
                      'vpn-denied-user',
                      `${d.account} 遭規則 ${d.ruleName}（${d.action}）阻擋 ${d.logCount} 筆`,
                      { type: 'account', value: d.account },
                      {
                        account: d.account,
                        domain: d.domain ?? undefined,
                        rule: d.ruleName,
                        action: d.action,
                        sessionsCount: d.logCount,
                        lastBlockedAt: d.lastBlockedAt,
                        groups: d.vpnGroups.map((g) => g.name),
                      },
                      'high',
                    )
                  "
                />
              </div>
            </div>
          </template>

          <!-- V6 群組實際使用彙總 -->
          <template v-else>
            <GEmpty v-if="!usage.groupUsageSummary.length" title="尚無對應 PA 規則的 AD VPN 群組" />
            <div v-else class="uc-table-wrap">
              <table class="uc-table">
                <thead>
                  <tr>
                    <th>VPN 群組</th>
                    <th>PA 規則</th>
                    <th class="num">成員數</th>
                    <th class="num">已使用</th>
                    <th class="num">未使用</th>
                    <th class="num">Log 筆數</th>
                    <th class="num">流量</th>
                    <th>最後命中</th>
                  </tr>
                </thead>
                <tbody>
                  <tr v-for="g in usage.groupUsageSummary" :key="g.groupGuid">
                    <td>
                      <span class="mono">{{ g.name }}</span>
                      <span class="muted xs"> · {{ g.domain }}</span>
                    </td>
                    <td class="xs">{{ g.paRuleNames.join('、') }}</td>
                    <td class="num">{{ g.memberCount }}</td>
                    <td class="num">{{ g.usedMemberCount }}</td>
                    <td class="num">
                      <span v-if="g.unusedMemberCount === null" class="muted">—</span>
                      <GBadge v-else :tone="g.unusedMemberCount > 0 ? 'warning' : 'success'" variant="soft">
                        {{ g.unusedMemberCount }}
                      </GBadge>
                    </td>
                    <td class="num">{{ g.totalLogCount.toLocaleString() }}</td>
                    <td class="num">{{ formatBytes(g.totalBytes) }}</td>
                    <td class="xs muted">{{ formatVpnTime(g.lastUsedAt) }}</td>
                  </tr>
                </tbody>
              </table>
            </div>
          </template>
        </GCard>
      </section>

      <!-- V7: 設定一致性檢查 -->
      <section class="uc-section" data-testid="v7-consistency-section">
        <div class="uc-header">
          <div>
            <h2 class="uc-title">設定一致性檢查（V7）</h2>
            <p class="uc-sub muted xs">
              比對 AD 物件說明欄、PA 安全規則與 PA Group Mapping 快照
              <template v-if="consistency?.policyFetchedAt">
                · PA 快照時間：{{ formatVpnTime(consistency.policyFetchedAt) }}
              </template>
            </p>
          </div>
        </div>

        <GAlert v-if="consistencyError" tone="danger" title="無法載入設定一致性檢查" data-testid="v7-consistency-error">
          {{ consistencyError }}
        </GAlert>
        <GAlert
          v-else-if="consistency && !consistency.policyAvailable"
          tone="warning"
          title="尚無 PA 安全原則快照"
        >
          目前尚未取得 PA-560 安全原則快照，與 PA 相關的項目無法比對。
        </GAlert>

        <div class="uc-cards">
          <button
            v-for="c in consistencyCards"
            :key="c.key"
            type="button"
            class="uc-card"
            :class="{ active: activeConsistency === c.key }"
            :data-testid="`v7-card-${c.key}`"
            @click="activeConsistency = c.key"
          >
            <span class="uc-card-label">{{ c.label }}</span>
            <GBadge :tone="c.count > 0 ? c.tone : 'success'" variant="soft">{{ c.count }}</GBadge>
          </button>
        </div>

        <GCard v-if="!consistencyError" :loading="consistencyLoading">
          <template v-if="!consistency">
            <GEmpty title="載入中..." />
          </template>

          <!-- V7-① AD 說明欄 IP 與 PA 規則目的不符 -->
          <template v-else-if="activeConsistency === 'descMismatch'">
            <GEmpty
              v-if="!consistency.descPolicyMismatch.length"
              title="所有含 IP 的 AD VPN 群組說明皆與 PA 規則目的相符"
            />
            <div v-else class="uc-list" data-testid="v7-desc-mismatch-list">
              <div v-for="it in consistency.descPolicyMismatch" :key="it.groupGuid" class="uc-row">
                <div class="uc-main">
                  <span class="mono">{{ it.name }}</span>
                  <span class="muted xs">（{{ it.memberCount }} 人）</span>
                  <GBadge tone="warning" variant="soft">說明 IP：{{ it.descIpHints.join(', ') }}</GBadge>
                  <GBadge tone="info" variant="soft">PA 目的：{{ it.policyDestinations.join(', ') }}</GBadge>
                  <span class="muted xs">規則：{{ it.paRuleNames.join('、') }}</span>
                </div>
                <MarkButton
                  size="sm"
                  label="開事件單"
                  :draft="
                    buildConsistencyDraft(
                      'vpn-desc-policy-mismatch',
                      `群組 ${it.name} AD 說明與 PA 規則目的不符`,
                      it.name,
                      {
                        domain: it.domain,
                        groupGuid: it.groupGuid,
                        rule: it.paRuleNames[0],
                        memberCount: it.memberCount,
                      },
                    )
                  "
                />
              </div>
            </div>
          </template>

          <!-- V7-② 停用規則仍有群組成員 -->
          <template v-else-if="activeConsistency === 'disabledRule'">
            <GEmpty
              v-if="!consistency.disabledRuleWithMembers.length"
              title="未發現已停用的 VPN 規則對應群組仍有成員"
            />
            <div v-else class="uc-list" data-testid="v7-disabled-rule-list">
              <div
                v-for="it in consistency.disabledRuleWithMembers"
                :key="`${it.ruleName}:${it.groupGuid}`"
                class="uc-row"
              >
                <div class="uc-main">
                  <span class="mono">#{{ it.position }} {{ it.ruleName }}</span>
                  <GBadge tone="danger" variant="soft">已停用</GBadge>
                  <GBadge tone="warning" variant="soft">{{ it.groupName }}（{{ it.memberCount }} 人）</GBadge>
                  <span class="muted xs">
                    {{ it.activeRuleCount === 0 ? '該群組無其他啟用規則' : `另有 ${it.activeRuleCount} 條啟用規則` }}
                  </span>
                </div>
                <MarkButton
                  size="sm"
                  label="開事件單"
                  :draft="
                    buildConsistencyDraft(
                      'vpn-disabled-rule-members',
                      `停用規則 ${it.ruleName} 對應群組 ${it.groupName} 仍有 ${it.memberCount} 名成員`,
                      it.groupName,
                      {
                        domain: it.domain,
                        groupGuid: it.groupGuid,
                        rule: it.ruleName,
                        memberCount: it.memberCount,
                      },
                      it.activeRuleCount === 0 ? 'high' : 'medium',
                    )
                  "
                />
              </div>
            </div>
          </template>

          <!-- V7-③ 有成員但無啟用 PA 規則 -->
          <template v-else-if="activeConsistency === 'noRules'">
            <GEmpty
              v-if="!consistency.membersWithoutRules.length"
              title="所有有成員的 AD VPN 群組皆有對應的啟用中 PA 規則"
            />
            <div v-else class="uc-list" data-testid="v7-no-rules-list">
              <div v-for="it in consistency.membersWithoutRules" :key="it.groupGuid" class="uc-row">
                <div class="uc-main">
                  <span class="mono">{{ it.name }}</span>
                  <GBadge tone="danger" variant="soft">
                    {{ it.reason === 'no-pa-rule' ? '無 PA 規則' : '全部規則已停用' }}
                  </GBadge>
                  <span class="muted xs">{{ it.memberCount }} 人 · {{ it.domain }}</span>
                  <span v-if="it.disabledRuleNames.length" class="muted xs">
                    停用規則：{{ it.disabledRuleNames.join('、') }}
                  </span>
                </div>
                <MarkButton
                  size="sm"
                  label="開事件單"
                  :draft="
                    buildConsistencyDraft(
                      'vpn-members-without-rules',
                      `AD VPN 群組 ${it.name} 有 ${it.memberCount} 名成員但無啟用 PA 規則`,
                      it.name,
                      {
                        domain: it.domain,
                        groupGuid: it.groupGuid,
                        groupKind: it.kind,
                        reason: it.reason,
                        memberCount: it.memberCount,
                      },
                      'high',
                    )
                  "
                />
              </div>
            </div>
          </template>

          <!-- V7-④ PA Group Mapping 與 AD 差異 -->
          <template v-else>
            <div data-testid="v7-group-mapping-panel">
              <GAlert
                v-if="!consistency.groupMappingDiff.available"
                :tone="consistency.groupMappingDiff.error ? 'warning' : 'info'"
                :title="consistency.groupMappingDiff.error ? `PA Group Mapping 無法取得（${consistency.groupMappingDiff.error}）` : '尚未取得 PA Group Mapping 快照'"
                data-testid="v7-gm-unavailable"
              >
                {{ consistency.groupMappingDiff.notice }}
              </GAlert>

              <template v-else>
                <GAlert
                  v-if="consistency.groupMappingDiff.unmappedDomains?.length"
                  tone="warning"
                  title="Group Mapping 網域未對應"
                  class="uc-mb"
                  data-testid="v7-gm-unmapped"
                >
                  未對應的 NetBIOS 網域名稱：{{ consistency.groupMappingDiff.unmappedDomains.join('、') }}。請在環境變數
                  <code>NETOPS_AD_NETBIOS_MAP</code> 補上對應後再比對。
                </GAlert>
                <GAlert v-else-if="consistency.groupMappingDiff.notice" tone="info" title="Group Mapping 比對說明" class="uc-mb">
                  {{ consistency.groupMappingDiff.notice }}
                </GAlert>

                <div v-if="consistency.groupMappingDiff.mappings.length" class="uc-gm-bar">
                  <GBadge
                    v-for="m in consistency.groupMappingDiff.mappings"
                    :key="m.name"
                    :tone="m.disabled ? 'neutral' : 'info'"
                    variant="soft"
                  >
                    {{ m.name }}{{ m.userDomain ? ` (${m.userDomain})` : '' }} ·
                    {{ m.disabled ? '已停用' : m.mode === 'include-list' ? `清單 ${m.includeCount} 筆` : '同步全部群組' }}
                  </GBadge>
                </div>

                <GEmpty
                  v-if="!consistency.groupMappingDiff.paOnly.length && !consistency.groupMappingDiff.adOnly.length"
                  title="PA Group Mapping 與 AD 群組一致，未發現差異"
                />

                <div v-if="consistency.groupMappingDiff.paOnly.length" class="uc-subblock">
                  <h3 class="uc-subtitle">PA Group Mapping 有但 AD 查無（{{ consistency.groupMappingDiff.paOnly.length }}）</h3>
                  <div class="uc-list">
                    <div
                      v-for="it in consistency.groupMappingDiff.paOnly"
                      :key="`${it.mappingName}:${it.entryRaw}`"
                      class="uc-row"
                    >
                      <div class="uc-main">
                        <span class="mono">{{ it.extractedName }}</span>
                        <GBadge :tone="it.classification === 'not-found' ? 'danger' : 'neutral'" variant="soft">
                          {{ it.classification === 'not-found' ? 'AD 查無此群組' : `未納管網域（${it.detectedDomain ?? '未知'}）` }}
                        </GBadge>
                        <span class="muted xs">Mapping：{{ it.mappingName }}</span>
                        <span class="muted xs mono">{{ it.entryRaw }}</span>
                      </div>
                      <MarkButton
                        v-if="it.classification === 'not-found'"
                        size="sm"
                        label="開事件單"
                        :draft="
                          buildConsistencyDraft(
                            'vpn-group-mapping-pa-only',
                            `PA Group Mapping ${it.mappingName} 含 AD 找不到的群組 ${it.extractedName}`,
                            it.extractedName,
                            {
                              mappingName: it.mappingName,
                              classification: it.classification,
                              detectedDomain: it.detectedDomain ?? undefined,
                            },
                            'medium',
                          )
                        "
                      />
                    </div>
                  </div>
                </div>

                <div v-if="consistency.groupMappingDiff.adOnly.length" class="uc-subblock">
                  <h3 class="uc-subtitle">AD VPN 群組未列於 PA Group Mapping Include List（{{ consistency.groupMappingDiff.adOnly.length }}）</h3>
                  <div class="uc-list">
                    <div v-for="it in consistency.groupMappingDiff.adOnly" :key="it.groupGuid" class="uc-row">
                      <div class="uc-main">
                        <span class="mono">{{ it.name }}</span>
                        <GBadge tone="warning" variant="soft">PA 漏列</GBadge>
                        <span class="muted xs">{{ it.domain }} · {{ it.memberCount }} 人</span>
                        <span v-if="it.paRuleNames.length" class="muted xs">規則：{{ it.paRuleNames.join('、') }}</span>
                      </div>
                      <MarkButton
                        size="sm"
                        label="開事件單"
                        :draft="
                          buildConsistencyDraft(
                            'vpn-group-mapping-ad-only',
                            `AD VPN 群組 ${it.name} 未列入 PA Group Mapping`,
                            it.name,
                            {
                              domain: it.domain,
                              groupGuid: it.groupGuid,
                              memberCount: it.memberCount,
                              rule: it.paRuleNames[0],
                            },
                            'high',
                          )
                        "
                      />
                    </div>
                  </div>
                </div>
              </template>
            </div>
          </template>
        </GCard>
      </section>
    </template>
  </div>
</template>

<style scoped>
.vpn-usage-consistency {
  display: flex;
  flex-direction: column;
  gap: 20px;
}
.uc-section {
  display: flex;
  flex-direction: column;
  gap: 12px;
}
.uc-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
}
.uc-title {
  margin: 0;
  font-size: 16px;
  font-weight: 600;
  color: var(--text);
}
.uc-sub {
  margin: 4px 0 0;
}
.uc-cards {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(200px, 1fr));
  gap: 10px;
}
.uc-card {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 12px 14px;
  border-radius: 10px;
  border: 1px solid var(--line);
  background: var(--panel);
  color: var(--text);
  cursor: pointer;
  text-align: left;
  transition: border-color 0.15s ease, background 0.15s ease;
}
.uc-card:hover {
  border-color: var(--c-primary);
}
.uc-card.active {
  border-color: var(--c-primary);
  background: var(--bg-soft, var(--panel));
}
.uc-card-label {
  font-size: 13px;
  font-weight: 500;
}
.uc-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.uc-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 10px 12px;
  border: 1px solid var(--line);
  border-radius: 8px;
  background: var(--bg);
  flex-wrap: wrap;
}
.uc-main {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  flex: 1 1 auto;
}
.uc-subblock {
  margin-top: 12px;
}
.uc-subtitle {
  margin: 0 0 8px;
  font-size: 13px;
  font-weight: 600;
  color: var(--text-2);
}
.uc-gm-bar {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  margin-bottom: 10px;
}
.uc-mb {
  margin-bottom: 10px;
}
.uc-table-wrap {
  overflow-x: auto;
}
.uc-table {
  width: 100%;
  border-collapse: collapse;
  font-size: 13px;
}
.uc-table th,
.uc-table td {
  padding: 8px 10px;
  border-bottom: 1px solid var(--line);
  text-align: left;
}
.uc-table th.num,
.uc-table td.num {
  text-align: right;
  font-variant-numeric: tabular-nums;
}
.acct-link {
  border: 0;
  background: none;
  padding: 0;
  color: var(--c-primary);
  cursor: pointer;
  font-weight: 600;
}
.acct-link:hover {
  text-decoration: underline;
}
.mono {
  font-family: var(--font-mono, monospace);
}
.muted {
  color: var(--text-3);
}
.xs {
  font-size: 12px;
}
</style>
