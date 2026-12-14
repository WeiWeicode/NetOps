<script setup lang="ts">
/**
 * VPN 使用紀錄 › 權限盤點異常分頁(AO-4 V3 & V4;docs/AD-OBJECT-VPN-PLAN.md §6 V3/V4、§10):
 *   ① 停用 / 到期 / 離職 OU 帳號仍在 VPN 群組
 *   ② VPN 群組成員逾 90 天無 VPN 登入
 *   ③ 成功登入但不在任何 VPN 群組 / 不在基本權限群組(VPNuse)
 *   ④ VPN 登入帳號在 AD 找不到(明確區分「網域未納管」vs「AD 查無此帳號」)
 *   ⑤ 非台灣地區登入且屬高權限 VPN 群組
 *   ⑥ 非 SmartIT 納管電腦;iOS / Android 另列「行動裝置」小節(AO 驗收,需求方 2026-12-11)
 *   V4: 每筆異常列提供「開事件單」(source: 'ad-object', kind: 'vpn-review')
 */
import { computed, ref } from 'vue';
import type { MarkEvidenceDraft } from '@/api/incident';
import { formatVpnTime, type VpnPermissionReviewResponse } from '@/api/vpn';
import MarkButton from '@/components/incident/MarkButton.vue';
import PersonSourceTag from '@/components/ad-objects/PersonSourceTag.vue';

const props = defineProps<{
  data: VpnPermissionReviewResponse | null;
  loading: boolean;
  adNotSynced: boolean;
}>();

const emit = defineEmits<{
  (e: 'pick-account', account: string): void;
}>();

type ReviewSection = 'disabled' | 'inactive' | 'noGroup' | 'unknown' | 'nonTwHighPriv' | 'unmanagedMachines';
const active = ref<ReviewSection>('disabled');

const REASON_LABEL: Record<string, string> = {
  disabled: '帳號已停用',
  expired: '帳號已到期',
  'resigned-ou': '位於離職 OU',
};

const cards = computed(() => {
  const s = props.data?.summary;
  return [
    { key: 'disabled' as const, label: '① 停用/到期/離職仍在群組', count: s?.disabledOrResignedInGroup ?? 0, tone: 'danger' },
    { key: 'inactive' as const, label: `② 逾 ${props.data?.inactiveDays ?? 90} 天未使用`, count: s?.inactiveMembers ?? 0, tone: 'warning' },
    { key: 'noGroup' as const, label: '③ 登入但不在 VPN 群組', count: (s?.noVpnGroup ?? 0) + (s?.missingBaseGroup ?? 0), tone: 'warning' },
    { key: 'unknown' as const, label: '④ AD 找不到帳號', count: (s?.unknownNotFound ?? 0) + (s?.unknownUnmanagedDomain ?? 0), tone: 'info' },
    { key: 'nonTwHighPriv' as const, label: '⑤ 非台灣登入高權限群組', count: s?.nonTwHighPrivLogins ?? 0, tone: 'danger' },
    { key: 'unmanagedMachines' as const, label: '⑥ 非 SmartIT 納管電腦', count: s?.unmanagedVpnMachines ?? 0, tone: 'warning' },
  ];
});

function buildDraft(
  checkType: string,
  title: string,
  account: string,
  extra: Record<string, unknown>,
  severity: 'critical' | 'high' | 'medium' | 'low' = 'high',
): MarkEvidenceDraft {
  const d = props.data;
  const summary = `VPN 權限盤點：${title}（${account}）`;
  return {
    source: 'ad-object',
    kind: 'vpn-review',
    summary,
    defaultTitle: summary.slice(0, 100),
    defaultSeverity: severity,
    defaultCategory: 'privilege',
    link: `/firewall/vpn?tab=sessions&account=${encodeURIComponent(account)}`,
    lookupKey: { type: 'account', value: account },
    data: {
      checkType,
      account,
      from: d?.from,
      to: d?.to,
      ...extra,
    },
  };
}
</script>

<template>
  <div class="vpn-review no-print" data-testid="vpn-review-tab">
    <GCard v-if="adNotSynced" data-testid="vpn-review-not-synced">
      <GEmpty
        title="尚無 AD 目錄快照"
        description="需要 AD 目錄同步快照才能執行 VPN 權限盤點。"
      />
    </GCard>

    <template v-else>
      <GAlert v-if="data" tone="info" :title="data.membershipNote">
        已納管網域：{{ data.managedDomains.join('、') || '—' }} · 高權限 VPN 群組樣式：{{ data.highPrivPatterns.join('、') }}。
        <template v-if="data.historyInfo.historyShorterThanThreshold">
          注意：VPN 歷史紀錄目前涵蓋 {{ data.historyInfo.availableDays }} 天（自 {{ data.historyInfo.earliestVpnDay || '—' }} 起），短於
          {{ data.inactiveDays }} 天門檻，第 ② 項結果僅供參考。
        </template>
      </GAlert>

      <div class="rv-cards">
        <button
          v-for="c in cards"
          :key="c.key"
          type="button"
          class="rv-card"
          :class="{ active: active === c.key }"
          :data-testid="`rv-card-${c.key}`"
          @click="active = c.key"
        >
          <span class="rv-label">{{ c.label }}</span>
          <GBadge :tone="c.count > 0 ? c.tone : 'success'" variant="soft">{{ c.count }}</GBadge>
        </button>
      </div>

      <GCard v-if="data" :loading="loading">
        <!-- ① 停用 / 到期 / 離職 OU 仍在 VPN 群組 -->
        <template v-if="active === 'disabled'">
          <GEmpty v-if="!data.disabledOrResignedInGroup.length" title="未發現停用、到期或離職 OU 帳號仍在 VPN 群組" />
          <div v-else class="rv-list">
            <div v-for="it in data.disabledOrResignedInGroup" :key="it.objectGuid" class="rv-row">
              <div class="rv-main">
                <button type="button" class="acct-link mono" @click="emit('pick-account', it.account)">{{ it.account }}</button>
                <span>{{ it.displayName || '—' }}<PersonSourceTag :source="it.personSource" /></span>
                <span v-if="it.department" class="muted xs">· {{ it.department }}</span>
                <GBadge v-for="r in it.reasons" :key="r" tone="danger" variant="soft">{{ REASON_LABEL[r] ?? r }}</GBadge>
                <GBadge v-for="g in it.groups" :key="g.groupGuid" tone="warning" variant="soft">{{ g.name }}</GBadge>
                <span class="muted xs">最後 VPN：{{ formatVpnTime(it.lastVpnLoginAt) }}</span>
              </div>
              <MarkButton
                :draft="
                  buildDraft('disabled-in-vpn-group', '異常帳號仍在 VPN 群組', it.account, {
                    displayName: it.displayName,
                    department: it.department,
                    ouPath: it.ouPath,
                    reason: it.reasons.map((r) => REASON_LABEL[r] ?? r).join('、'),
                    groups: it.groups.map((g) => g.name),
                    lastVpnLoginAt: it.lastVpnLoginAt,
                  })
                "
                label="開事件單"
              />
            </div>
          </div>
        </template>

        <!-- ② 逾 90 天未使用 -->
        <template v-else-if="active === 'inactive'">
          <GEmpty v-if="!data.inactiveMembers.length" :title="`沒有超過 ${data.inactiveDays} 天未登入 VPN 的群組成員`" />
          <div v-else class="rv-list">
            <div v-for="it in data.inactiveMembers" :key="it.objectGuid" class="rv-row">
              <div class="rv-main">
                <button type="button" class="acct-link mono" @click="emit('pick-account', it.account)">{{ it.account }}</button>
                <span>{{ it.displayName || '—' }}<PersonSourceTag :source="it.personSource" /></span>
                <span v-if="it.department" class="muted xs">· {{ it.department }}</span>
                <GBadge v-for="g in it.groups" :key="g.groupGuid" tone="info" variant="soft">{{ g.name }}</GBadge>
                <GBadge tone="warning" variant="soft">
                  {{ it.lastVpnLoginAt ? `最後 VPN ${formatVpnTime(it.lastVpnLoginAt)}（約 ${it.inactiveDays} 天前）` : '查無近期 VPN 登入' }}
                </GBadge>
              </div>
              <MarkButton
                :draft="
                  buildDraft(
                    'vpn-inactive-member',
                    `逾 ${data.inactiveDays} 天未使用 VPN`,
                    it.account,
                    {
                      displayName: it.displayName,
                      department: it.department,
                      groups: it.groups.map((g) => g.name),
                      lastVpnLoginAt: it.lastVpnLoginAt,
                      inactiveDays: it.inactiveDays,
                    },
                    'medium',
                  )
                "
                label="開事件單"
              />
            </div>
          </div>
        </template>

        <!-- ③ 成功登入但不在 VPN 群組 / 不在基本權限群組 -->
        <template v-else-if="active === 'noGroup'">
          <GEmpty v-if="!data.loggedInWithoutVpnGroup.length" title="本期成功登入的 AD 帳號皆已納入基本 VPN 群組" />
          <div v-else class="rv-list">
            <div v-for="it in data.loggedInWithoutVpnGroup" :key="it.objectGuid" class="rv-row">
              <div class="rv-main">
                <button type="button" class="acct-link mono" @click="emit('pick-account', it.account)">{{ it.account }}</button>
                <span>{{ it.displayName || '—' }}<PersonSourceTag :source="it.personSource" /></span>
                <GBadge :tone="it.subType === 'no-vpn-group' ? 'danger' : 'warning'" variant="soft">
                  {{ it.subType === 'no-vpn-group' ? '不在任何 VPN 群組' : '不在基本權限群組 (VPNuse)' }}
                </GBadge>
                <span class="muted xs">本期登入 {{ it.sessionsCount }} 次 · 最後 {{ formatVpnTime(it.lastLoginAt) }}</span>
              </div>
              <MarkButton
                :draft="
                  buildDraft(
                    it.subType,
                    it.subType === 'no-vpn-group' ? '登入 VPN 但不在任何 VPN 群組' : '登入 VPN 但不在基本權限群組',
                    it.account,
                    {
                      displayName: it.displayName,
                      department: it.department,
                      sessionsCount: it.sessionsCount,
                      lastVpnLoginAt: it.lastLoginAt,
                      groups: it.currentVpnGroups.map((g) => g.name),
                    },
                    'high',
                  )
                "
                label="開事件單"
              />
            </div>
          </div>
        </template>

        <!-- ④ AD 找不到帳號(區分網域未納管 vs 真的找不到) -->
        <template v-else-if="active === 'unknown'">
          <GEmpty v-if="!data.unknownAdAccounts.length" title="本期 VPN 登入帳號皆可在 AD 找到" />
          <div v-else class="rv-list">
            <div v-for="it in data.unknownAdAccounts" :key="`${it.account}-${it.accountRaw}`" class="rv-row">
              <div class="rv-main">
                <button type="button" class="acct-link mono" @click="emit('pick-account', it.account)">{{ it.account }}</button>
                <span class="mono muted xs">{{ it.accountRaw }}</span>
                <GBadge
                  :tone="it.classification === 'unmanaged-domain' ? 'info' : 'danger'"
                  variant="soft"
                  :data-testid="`unknown-cls-${it.classification}`"
                >
                  {{
                    it.classification === 'unmanaged-domain'
                      ? `網域未納管（${it.detectedDomain}）`
                      : 'AD 查無此帳號'
                  }}
                </GBadge>
                <span class="muted xs">本期 {{ it.sessionsCount }} 次 · 地區 {{ it.regions.join(', ') || '—' }} · 最後 {{ formatVpnTime(it.lastLoginAt) }}</span>
              </div>
              <MarkButton
                :draft="
                  buildDraft(
                    'unknown-ad-account',
                    it.classification === 'unmanaged-domain' ? 'VPN 登入帳號屬未納管網域' : 'VPN 登入帳號在 AD 找不到',
                    it.account,
                    {
                      accountRaw: it.accountRaw,
                      classification: it.classification,
                      detectedDomain: it.detectedDomain,
                      sessionsCount: it.sessionsCount,
                      lastVpnLoginAt: it.lastLoginAt,
                    },
                    it.classification === 'unmanaged-domain' ? 'medium' : 'high',
                  )
                "
                label="開事件單"
              />
            </div>
          </div>
        </template>

        <!-- ⑤ 非台灣地區登入且屬高權限 VPN 群組 -->
        <template v-else-if="active === 'nonTwHighPriv'">
          <GEmpty v-if="!data.nonTwHighPrivLogins.length" title="本期無非台灣地區登入之高權限 VPN 群組成員" />
          <div v-else class="rv-list">
            <div v-for="it in data.nonTwHighPrivLogins" :key="it.account" class="rv-row">
              <div class="rv-main">
                <button type="button" class="acct-link mono" @click="emit('pick-account', it.account)">{{ it.account }}</button>
                <span>{{ it.displayName || '—' }}<PersonSourceTag :source="it.personSource" /></span>
                <GBadge v-for="reg in it.regions" :key="reg" tone="danger" variant="soft">{{ reg }}</GBadge>
                <GBadge v-for="g in it.highPrivGroups" :key="g" tone="warning" variant="soft">{{ g }}</GBadge>
                <span class="muted xs">非台灣登入 {{ it.sessionsCount }} 次 · IP {{ it.publicIps.join(', ') }} · 最後 {{ formatVpnTime(it.lastLoginAt) }}</span>
              </div>
              <MarkButton
                :draft="
                  buildDraft(
                    'non-tw-high-priv-vpn',
                    '非台灣地區登入高權限 VPN 群組',
                    it.account,
                    {
                      displayName: it.displayName,
                      department: it.department,
                      groups: it.highPrivGroups,
                      region: it.regions.join(', '),
                      publicIp: it.publicIps[0],
                      sessionsCount: it.sessionsCount,
                      lastVpnLoginAt: it.lastLoginAt,
                    },
                    'critical',
                  )
                "
                label="開事件單"
              />
            </div>
          </div>
        </template>

        <!-- ⑥ AO-7 S1: 非 SmartIT 納管電腦 -->
        <template v-else>
          <GAlert
            v-if="data.smartItAvailable === false"
            tone="warning"
            title="SmartIT 無法連線"
            data-testid="rv-smartit-unavailable"
          >
            {{ data.smartItNotice || 'SmartIT 無法連線，僅非 SmartIT 納管電腦項目暫時無法顯示，其餘 ①–⑤ 項不受影響。' }}
          </GAlert>
          <GEmpty v-else-if="!(data.unmanagedVpnMachines?.length)" title="本期 VPN 連線電腦皆在 SmartIT 納管清單內（行動裝置另列於下方）" />
          <div v-else class="rv-list" data-testid="rv-unmanaged-machines-list">
            <div v-for="it in data.unmanagedVpnMachines" :key="it.normalizedMachine" class="rv-row">
              <div class="rv-main">
                <span class="mono">{{ it.machine }}</span>
                <GBadge tone="warning" variant="soft">非 SmartIT 納管</GBadge>
                <span v-if="it.os" class="muted xs">{{ it.os }}</span>
                <span class="muted xs">
                  帳號：
                  <template v-for="(acc, idx) in it.accounts.slice(0, 5)" :key="acc">
                    <template v-if="idx > 0">、</template>
                    <button type="button" class="acct-link mono" @click="emit('pick-account', acc)">{{ acc }}</button>
                  </template>
                </span>
                <span class="muted xs">本期 {{ it.sessionsCount }} 次 · 地區 {{ it.regions.join(', ') || '—' }} · 最後 {{ formatVpnTime(it.lastLoginAt) }}</span>
              </div>
              <MarkButton
                :draft="{
                  source: 'ad-object',
                  kind: 'vpn-review',
                  summary: `VPN 權限盤點：非 SmartIT 納管電腦連線（${it.machine}）`,
                  defaultTitle: `非 SmartIT 納管電腦 ${it.machine} 連線 VPN`.slice(0, 100),
                  defaultSeverity: 'high',
                  defaultCategory: 'policy',
                  link: `/firewall/vpn?tab=sessions&machine=${encodeURIComponent(it.machine)}`,
                  lookupKey: { type: 'host', value: it.machine },
                  data: {
                    checkType: 'vpn-unmanaged-machine',
                    machine: it.machine,
                    account: it.accounts[0],
                    from: data.from,
                    to: data.to,
                    sessionsCount: it.sessionsCount,
                    lastVpnLoginAt: it.lastLoginAt,
                    region: it.regions.join(', '),
                  },
                }"
                label="開事件單"
              />
            </div>
          </div>
          <div v-if="data.smartItAvailable !== false && data.mobileVpnMachines?.length" class="rv-mobile" data-testid="rv-mobile-machines">
            <h4 class="rv-subtitle">行動裝置（iOS / Android，不納管 SmartIT，不列為異常）· {{ data.mobileVpnMachines.length }} 台</h4>
            <div class="rv-list">
              <div v-for="it in data.mobileVpnMachines" :key="it.normalizedMachine" class="rv-row">
                <div class="rv-main">
                  <span class="mono">{{ it.machine }}</span>
                  <GBadge tone="info" variant="soft">行動裝置</GBadge>
                  <span v-if="it.os" class="muted xs">{{ it.os }}</span>
                  <span class="muted xs">
                    帳號：
                    <template v-for="(acc, idx) in it.accounts.slice(0, 5)" :key="acc">
                      <template v-if="idx > 0">、</template>
                      <button type="button" class="acct-link mono" @click="emit('pick-account', acc)">{{ acc }}</button>
                    </template>
                  </span>
                  <span class="muted xs">本期 {{ it.sessionsCount }} 次 · 地區 {{ it.regions.join(', ') || '—' }} · 最後 {{ formatVpnTime(it.lastLoginAt) }}</span>
                </div>
              </div>
            </div>
          </div>
        </template>
      </GCard>
    </template>
  </div>
</template>

<style scoped>
.rv-mobile {
  margin-top: 14px;
}
.rv-subtitle {
  margin: 0 0 6px;
  font-size: 13px;
  font-weight: 600;
  color: var(--fg-muted);
}
.vpn-review {
  display: flex;
  flex-direction: column;
  gap: 12px;
}
.rv-cards {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(210px, 1fr));
  gap: 8px;
}
.rv-card {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 10px 12px;
  border-radius: 10px;
  border: 1px solid var(--line);
  background: var(--bg);
  color: var(--text);
  cursor: pointer;
  text-align: left;
}
.rv-card:hover,
.rv-card.active {
  border-color: var(--c-primary, #0369a1);
  background: var(--c-primary-soft, rgba(3, 105, 161, 0.06));
}
.rv-label {
  font-size: 12.5px;
  font-weight: 500;
}
.rv-list {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.rv-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 8px 10px;
  border: 1px solid var(--line);
  border-radius: 8px;
}
.rv-main {
  display: flex;
  align-items: center;
  gap: 7px;
  flex-wrap: wrap;
  flex: 1;
  min-width: 0;
  font-size: 13px;
}
.acct-link {
  border: 0;
  background: transparent;
  padding: 0;
  color: var(--c-primary, #0369a1);
  cursor: pointer;
  font-weight: 600;
}
.acct-link:hover {
  text-decoration: underline;
}
.mono {
  font-family: var(--font-mono, ui-monospace, monospace);
}
.muted {
  color: var(--text-3);
}
.xs {
  font-size: 12px;
}
</style>
