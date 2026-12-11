<script setup lang="ts">
/**
 * AD 網域物件 › 健康檢查分頁(AO-3;docs/AD-OBJECT-VPN-PLAN.md §7、§11 Q17):
 *   9 大項盤點:停用帳號仍在群組、久未登入使用者、久未登入電腦、密碼永不過期、不需密碼、
 *   空群組、特權群組成員、近 30 天群組異動、說明欄疑似含密碼(Q17 一律遮罩不顯示明文)。
 */
import { computed, ref } from 'vue';
import { useRouter } from 'vue-router';
import {
  formatAdTime,
  OBJECT_CLASS_LABELS,
  type AdHealthChecksResponse,
  type HealthObjectRef,
} from '@/api/adObjects';
import type { MarkEvidenceDraft } from '@/api/incident';
import MarkButton from '@/components/incident/MarkButton.vue';

const props = defineProps<{
  data: AdHealthChecksResponse | null;
  loading: boolean;
  error: string | null;
  staleDays: number;
}>();

const emit = defineEmits<{
  (e: 'update:staleDays', v: number): void;
  (e: 'refresh'): void;
  (e: 'open-guid', guid: string): void;
}>();

type SectionKey =
  | 'descriptionSuspectedPassword'
  | 'disabledInGroups'
  | 'privilegedMembers'
  | 'staleUsers'
  | 'staleComputers'
  | 'passwordNeverExpires'
  | 'passwordNotRequired'
  | 'emptyGroups'
  | 'recentGroupChanges'
  | 'adComputersNotInSmartIt'
  | 'adServersNotInSmartIt'
  | 'smartItDisabledUsers';

const activeSection = ref<SectionKey>('descriptionSuspectedPassword');

let router: ReturnType<typeof useRouter> | null = null;
try {
  router = useRouter();
} catch {
  router = null;
}

const SMARTIT_REASON_LABEL: Record<string, string> = {
  disabled: 'AD 停用',
  expired: 'AD 到期',
  'resigned-ou': '離職 OU',
};

function openSmartItEndpoint(computerName: string) {
  if (!computerName) return;
  void router?.push({ path: '/smartit/endpoints', query: { q: computerName } });
}

const sections = computed(() => {
  const s = props.data?.summary;
  const smartItOff = props.data?.smartItAvailable === false;
  return [
    { key: 'descriptionSuspectedPassword' as const, label: '說明欄疑似含密碼', count: s?.descriptionSuspectedPassword ?? 0, tone: 'danger', smartIt: false },
    { key: 'disabledInGroups' as const, label: '停用帳號仍在群組', count: s?.disabledInGroups ?? 0, tone: 'danger', smartIt: false },
    { key: 'privilegedMembers' as const, label: '特權群組成員', count: s?.privilegedMembers ?? 0, tone: 'warning', smartIt: false },
    { key: 'staleUsers' as const, label: `久未登入使用者 (>${props.staleDays}天)`, count: s?.staleUsers ?? 0, tone: 'warning', smartIt: false },
    { key: 'staleComputers' as const, label: `久未登入電腦 (>${props.staleDays}天)`, count: s?.staleComputers ?? 0, tone: 'info', smartIt: false },
    { key: 'passwordNeverExpires' as const, label: '密碼永不過期', count: s?.passwordNeverExpires ?? 0, tone: 'warning', smartIt: false },
    { key: 'passwordNotRequired' as const, label: '不需密碼', count: s?.passwordNotRequired ?? 0, tone: 'danger', smartIt: false },
    { key: 'emptyGroups' as const, label: '空群組', count: s?.emptyGroups ?? 0, tone: 'neutral', smartIt: false },
    { key: 'recentGroupChanges' as const, label: '近 30 天群組異動', count: s?.recentGroupChanges ?? 0, tone: 'info', smartIt: false },
    { key: 'adComputersNotInSmartIt' as const, label: 'SmartIT 未納管電腦（工作站）', count: s?.adComputersNotInSmartIt ?? 0, tone: 'warning', smartIt: true, off: smartItOff },
    { key: 'adServersNotInSmartIt' as const, label: 'SmartIT 未納管 Server（排除 DC）', count: s?.adServersNotInSmartIt ?? 0, tone: 'info', smartIt: true, off: smartItOff },
    { key: 'smartItDisabledUsers' as const, label: 'SmartIT 端點對應離職/停用帳號', count: s?.smartItDisabledUsers ?? 0, tone: 'danger', smartIt: true, off: smartItOff },
  ];
});

function buildDraft(
  checkType: string,
  title: string,
  refObj: HealthObjectRef,
  extra: Record<string, unknown> = {},
  severity: 'critical' | 'high' | 'medium' | 'low' = 'medium',
): MarkEvidenceDraft {
  const label = refObj.sam ?? refObj.name ?? refObj.objectGuid;
  const summary = `AD 健康檢查：${title} — ${label}${refObj.displayName ? `（${refObj.displayName}）` : ''}`;
  return {
    source: 'ad-object',
    kind: 'health-check',
    summary,
    defaultTitle: summary.slice(0, 100),
    defaultSeverity: severity,
    defaultCategory: 'privilege',
    link: `/ad/objects?guid=${encodeURIComponent(refObj.objectGuid)}`,
    lookupKey:
      refObj.objectClass === 'group'
        ? { type: 'group', value: refObj.name ?? refObj.sam ?? refObj.objectGuid }
        : refObj.sam
          ? { type: 'account', value: refObj.sam }
          : null,
    data: {
      checkType,
      objectGuid: refObj.objectGuid,
      domain: refObj.domain,
      objectClass: refObj.objectClass,
      sam: refObj.sam,
      account: refObj.objectClass === 'user' ? refObj.sam : undefined,
      groupName: refObj.objectClass === 'group' ? (refObj.name ?? refObj.sam) : undefined,
      displayName: refObj.displayName,
      department: refObj.department,
      ouPath: refObj.ouPath,
      ...extra,
    },
  };
}

function onStaleDaysInput(v: string | number) {
  const n = Number(v);
  if (Number.isFinite(n)) emit('update:staleDays', Math.trunc(n));
}
</script>

<template>
  <div class="ad-health" data-testid="ad-health-checks-tab">
    <GCard class="health-bar">
      <div class="health-bar-row">
        <div class="health-days">
          <span>久未登入門檻（天，最低 30 天）：</span>
          <GInput
            type="number"
            :model-value="String(staleDays)"
            min="30"
            max="3650"
            style="width: 96px"
            @update:model-value="onStaleDaysInput"
            @keyup.enter="emit('refresh')"
          />
          <GButton size="sm" variant="secondary" :loading="loading" @click="emit('refresh')">重新計算</GButton>
        </div>
        <span v-if="data" class="muted xs">
          檢查時間：{{ formatAdTime(data.checkedAt) }} · lastLogonTimestamp 精度約 9–14 天
        </span>
      </div>
    </GCard>

    <GAlert v-if="error" tone="danger" :title="error" />

    <!-- 9 項摘要卡 -->
    <div class="health-grid">
      <button
        v-for="sec in sections"
        :key="sec.key"
        type="button"
        class="health-card"
        :class="{ active: activeSection === sec.key }"
        :data-testid="`health-card-${sec.key}`"
        @click="activeSection = sec.key"
      >
        <div class="hc-label">{{ sec.label }}</div>
        <div class="hc-val">
          <GBadge v-if="sec.off" tone="neutral" variant="soft">無法連線</GBadge>
          <GBadge v-else :tone="sec.count > 0 ? sec.tone : 'success'" variant="soft">{{ sec.count }}</GBadge>
        </div>
      </button>
    </div>

    <GCard v-if="data">
      <!-- 說明欄疑似含密碼(Q17) -->
      <template v-if="activeSection === 'descriptionSuspectedPassword'">
        <GAlert tone="danger" title="Q17 安全遮罩：此清單絕不顯示說明欄原文">
          命中的 AD 物件在清單、明細與匯出 CSV 一律遮罩，請網管至 ADUC 檢視並清除密碼字樣。
        </GAlert>
        <GEmpty v-if="!data.descriptionSuspectedPassword.length" title="未發現說明欄疑似含密碼的物件" />
        <div v-else class="hc-list">
          <div v-for="it in data.descriptionSuspectedPassword" :key="it.objectGuid" class="hc-row">
            <div class="hc-main" @click="emit('open-guid', it.objectGuid)">
              <span class="mono">{{ it.sam || it.name }}</span>
              <GBadge tone="neutral" variant="soft">{{ OBJECT_CLASS_LABELS[it.objectClass] }}</GBadge>
              <span v-if="it.displayName">{{ it.displayName }}</span>
              <span class="muted xs">{{ it.ouPath || '（根目錄）' }}</span>
              <span class="danger-txt xs">{{ it.maskedNotice }}</span>
            </div>
            <MarkButton
              :draft="buildDraft('desc-pwd-suspect', '說明欄疑似含密碼', it, { reason: 'AD 說明欄疑似含密碼關鍵字' }, 'high')"
              label="開事件單"
            />
          </div>
        </div>
      </template>

      <!-- 停用帳號仍在群組 -->
      <template v-else-if="activeSection === 'disabledInGroups'">
        <GEmpty v-if="!data.disabledInGroups.length" title="沒有停用帳號仍在群組" />
        <div v-else class="hc-list">
          <div v-for="it in data.disabledInGroups" :key="it.objectGuid" class="hc-row">
            <div class="hc-main" @click="emit('open-guid', it.objectGuid)">
              <span class="mono">{{ it.sam }}</span>
              <span>{{ it.displayName || '—' }}</span>
              <span v-if="it.department" class="muted xs">· {{ it.department }}</span>
              <GBadge v-for="g in it.groups" :key="g.groupGuid" :tone="g.isVpnGroup ? 'danger' : 'warning'" variant="soft">
                {{ g.name }}
              </GBadge>
            </div>
            <MarkButton
              :draft="buildDraft('disabled-in-groups', '停用帳號仍在群組', it, { groups: it.groups.map((g) => g.name), disabled: true }, 'high')"
              label="開事件單"
            />
          </div>
        </div>
      </template>

      <!-- 特權群組成員 -->
      <template v-else-if="activeSection === 'privilegedMembers'">
        <div class="muted xs pad-b">監控特權群組：{{ data.privilegedGroupNames.join('、') }}</div>
        <GEmpty v-if="!data.privilegedMembers.length" title="查無特權群組成員" />
        <div v-else class="hc-list">
          <div v-for="it in data.privilegedMembers" :key="`${it.groupGuid}-${it.member.objectGuid}`" class="hc-row">
            <div class="hc-main" @click="emit('open-guid', it.member.objectGuid)">
              <GBadge tone="warning" variant="soft">{{ it.groupName }}</GBadge>
              <span class="mono">{{ it.member.sam || it.member.name }}</span>
              <span v-if="it.member.displayName">{{ it.member.displayName }}</span>
              <GBadge v-if="it.disabled" tone="danger" variant="soft">停用</GBadge>
              <GBadge v-if="it.minDepth > 1" tone="info" variant="soft">巢狀（第 {{ it.minDepth }} 層）</GBadge>
              <span class="muted xs">最後登入：{{ formatAdTime(it.lastLogonAt, true) }}</span>
            </div>
            <MarkButton
              :draft="buildDraft('privileged-member', `特權群組 ${it.groupName} 成員`, it.member, { groupName: it.groupName, disabled: it.disabled, lastLogonAt: it.lastLogonAt }, 'high')"
              label="開事件單"
            />
          </div>
        </div>
      </template>

      <!-- 久未登入使用者 / 電腦 -->
      <template v-else-if="activeSection === 'staleUsers' || activeSection === 'staleComputers'">
        <GEmpty
          v-if="!(activeSection === 'staleUsers' ? data.staleUsers : data.staleComputers).length"
          :title="`沒有超過 ${staleDays} 天未登入的${activeSection === 'staleUsers' ? '使用者' : '電腦'}`"
        />
        <div v-else class="hc-list">
          <div
            v-for="it in activeSection === 'staleUsers' ? data.staleUsers : data.staleComputers"
            :key="it.objectGuid"
            class="hc-row"
          >
            <div class="hc-main" @click="emit('open-guid', it.objectGuid)">
              <span class="mono">{{ it.sam || it.name }}</span>
              <span v-if="it.displayName">{{ it.displayName }}</span>
              <span v-if="it.os" class="muted xs">{{ it.os }}</span>
              <span class="muted xs">{{ it.ouPath || '（根目錄）' }}</span>
              <GBadge tone="warning" variant="soft">
                {{ it.lastLogonAt ? `最後登入 ${formatAdTime(it.lastLogonAt, true)}` : '從未登入' }}
                {{ it.inactiveDays !== null ? `（約 ${it.inactiveDays} 天）` : '' }}
              </GBadge>
            </div>
            <MarkButton
              :draft="buildDraft(activeSection, `逾 ${staleDays} 天未登入`, it, { lastLogonAt: it.lastLogonAt, inactiveDays: it.inactiveDays }, 'medium')"
              label="開事件單"
            />
          </div>
        </div>
      </template>

      <!-- 密碼永不過期 / 不需密碼 -->
      <template v-else-if="activeSection === 'passwordNeverExpires' || activeSection === 'passwordNotRequired'">
        <GEmpty
          v-if="!(activeSection === 'passwordNeverExpires' ? data.passwordNeverExpires : data.passwordNotRequired).length"
          title="無符合項目"
        />
        <div v-else class="hc-list">
          <div
            v-for="it in activeSection === 'passwordNeverExpires' ? data.passwordNeverExpires : data.passwordNotRequired"
            :key="it.objectGuid"
            class="hc-row"
          >
            <div class="hc-main" @click="emit('open-guid', it.objectGuid)">
              <span class="mono">{{ it.sam }}</span>
              <span>{{ it.displayName || '—' }}</span>
              <span v-if="it.department" class="muted xs">· {{ it.department }}</span>
              <span class="muted xs">密碼最後設定：{{ formatAdTime(it.pwdLastSetAt) }}</span>
              <span class="muted xs">最後登入：{{ formatAdTime(it.lastLogonAt, true) }}</span>
            </div>
            <MarkButton
              :draft="buildDraft(activeSection, activeSection === 'passwordNotRequired' ? '帳號設定不需密碼' : '帳號設定密碼永不過期', it, { lastLogonAt: it.lastLogonAt }, activeSection === 'passwordNotRequired' ? 'high' : 'medium')"
              label="開事件單"
            />
          </div>
        </div>
      </template>

      <!-- 空群組 -->
      <template v-else-if="activeSection === 'emptyGroups'">
        <GEmpty v-if="!data.emptyGroups.length" title="沒有空群組" />
        <div v-else class="hc-list">
          <div v-for="it in data.emptyGroups" :key="it.objectGuid" class="hc-row">
            <div class="hc-main" @click="emit('open-guid', it.objectGuid)">
              <span class="mono">{{ it.name || it.sam }}</span>
              <GBadge v-if="it.isVpnGroup" tone="primary" variant="soft">VPN 群組</GBadge>
              <span class="muted xs">{{ it.ouPath || '（根目錄）' }}</span>
            </div>
          </div>
        </div>
      </template>

      <!-- 近 30 天群組異動 -->
      <template v-else-if="activeSection === 'recentGroupChanges'">
        <GEmpty v-if="!data.recentGroupChanges.length" title="近 30 天尚無群組成員異動紀錄" />
        <div v-else class="hc-list">
          <div v-for="it in data.recentGroupChanges" :key="it.id" class="hc-row">
            <div class="hc-main" @click="emit('open-guid', it.groupGuid)">
              <GBadge :tone="it.changeType === 'member_add' ? 'primary' : 'warning'" variant="soft">
                {{ it.changeType === 'member_add' ? '加入' : '移出' }}
              </GBadge>
              <span class="mono">{{ it.groupName }}</span>
              <span>{{ it.memberSam || it.memberName || it.memberGuid }}</span>
              <span class="muted xs">{{ formatAdTime(it.occurredAt) }} · {{ it.source }}</span>
            </div>
          </div>
        </div>
      </template>

      <!-- AO-7 S2: AD 電腦 / Server 未納管 SmartIT(已排除 DC) -->
      <template v-else-if="activeSection === 'adComputersNotInSmartIt' || activeSection === 'adServersNotInSmartIt'">
        <GAlert
          v-if="data.smartItAvailable === false"
          tone="warning"
          title="SmartIT 無法連線"
          data-testid="health-smartit-unavailable"
        >
          {{ data.smartItNotice || 'SmartIT 無法連線，僅 SmartIT 交叉比對項目暫時無法顯示，其餘 AD 健康檢查不受影響。' }}
        </GAlert>
        <template v-else>
          <div class="muted xs pad-b">
            檢查條件：AD 啟用且近 {{ staleDays }} 天內曾登入、非 Domain Controller、未出現在 SmartIT 納管清單。
          </div>
          <GEmpty
            v-if="!(activeSection === 'adComputersNotInSmartIt' ? data.adComputersNotInSmartIt : data.adServersNotInSmartIt)?.length"
            :title="`所有近期活躍的 AD ${activeSection === 'adComputersNotInSmartIt' ? '工作站電腦' : 'Server（已排除 DC）'}皆已納管 SmartIT`"
          />
          <div v-else class="hc-list" :data-testid="`health-list-${activeSection}`">
            <div
              v-for="it in (activeSection === 'adComputersNotInSmartIt' ? data.adComputersNotInSmartIt : data.adServersNotInSmartIt) ?? []"
              :key="it.objectGuid"
              class="hc-row"
            >
              <div class="hc-main" @click="emit('open-guid', it.objectGuid)">
                <span class="mono">{{ it.name || it.sam }}</span>
                <GBadge :tone="it.isServer ? 'info' : 'warning'" variant="soft">
                  {{ it.isServer ? 'Server' : '工作站' }}
                </GBadge>
                <span v-if="it.os" class="muted xs">{{ it.os }}</span>
                <span class="muted xs">{{ it.ouPath || '（根目錄）' }}</span>
                <span class="muted xs">AD 最後登入：{{ formatAdTime(it.lastLogonAt, true) }}</span>
              </div>
              <MarkButton
                :draft="
                  buildDraft(
                    activeSection,
                    it.isServer ? 'AD Server 未納管 SmartIT' : 'AD 電腦未納管 SmartIT',
                    it,
                    { computerName: it.name || it.sam, lastLogonAt: it.lastLogonAt },
                    it.isServer ? 'low' : 'medium',
                  )
                "
                label="開事件單"
              />
            </div>
          </div>
        </template>
      </template>

      <!-- AO-7 S3: SmartIT 端點對應離職 / 停用 / 到期 AD 帳號 -->
      <template v-else>
        <GAlert
          v-if="data.smartItAvailable === false"
          tone="warning"
          title="SmartIT 無法連線"
          data-testid="health-smartit-unavailable"
        >
          {{ data.smartItNotice || 'SmartIT 無法連線，僅 SmartIT 交叉比對項目暫時無法顯示，其餘 AD 健康檢查不受影響。' }}
        </GAlert>
        <template v-else>
          <GEmpty
            v-if="!(data.smartItDisabledUsers?.length)"
            title="未發現 SmartIT 端點對應的 AD 帳號為停用、到期或離職 OU"
          />
          <div v-else class="hc-list" data-testid="health-list-smartItDisabledUsers">
            <div v-for="it in data.smartItDisabledUsers" :key="`${it.serial}:${it.adObjectGuid}`" class="hc-row">
              <div class="hc-main" @click="emit('open-guid', it.adObjectGuid)">
                <span class="mono">{{ it.computerName }}</span>
                <span class="mono">{{ it.adSam }}</span>
                <span v-if="it.adDisplayName || it.smartItUserName">{{ it.adDisplayName || it.smartItUserName }}</span>
                <span v-if="it.smartItDepartment" class="muted xs">· {{ it.smartItDepartment }}</span>
                <GBadge v-for="r in it.reasons" :key="r" tone="danger" variant="soft">
                  {{ SMARTIT_REASON_LABEL[r] ?? r }}
                </GBadge>
                <GBadge :tone="it.agentOnline ? 'warning' : 'neutral'" variant="soft">
                  {{ it.agentOnline ? 'SmartIT 在線' : '離線' }}
                </GBadge>
                <span class="muted xs">最後回報：{{ formatAdTime(it.agentLastCheckAt) }}</span>
              </div>
              <div class="hc-actions">
                <GButton
                  size="sm"
                  variant="ghost"
                  data-testid="smartit-jump-btn"
                  @click="openSmartItEndpoint(it.computerName)"
                >
                  看 SmartIT 端點
                </GButton>
                <MarkButton
                  :draft="{
                    source: 'ad-object',
                    kind: 'health-check',
                    summary: `AD 健康檢查：SmartIT 端點 ${it.computerName} 對應停用/離職帳號 ${it.adSam}`,
                    defaultTitle: `SmartIT 端點 ${it.computerName} 對應異常 AD 帳號 ${it.adSam}`.slice(0, 100),
                    defaultSeverity: it.agentOnline ? 'high' : 'medium',
                    defaultCategory: 'privilege',
                    link: `/smartit/endpoints?q=${encodeURIComponent(it.computerName)}`,
                    lookupKey: { type: 'serial', value: it.serial },
                    data: {
                      checkType: 'smartit-disabled-user',
                      serial: it.serial,
                      computerName: it.computerName,
                      objectGuid: it.adObjectGuid,
                      domain: it.adDomain,
                      account: it.adSam,
                      agentLastCheckAt: it.agentLastCheckAt,
                      reason: it.reasons.join(','),
                    },
                  }"
                  label="開事件單"
                />
              </div>
            </div>
          </div>
        </template>
      </template>
    </GCard>
  </div>
</template>

<style scoped>
.ad-health {
  display: flex;
  flex-direction: column;
  gap: 12px;
}
.health-bar {
  padding: 12px 14px;
}
.health-bar-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
}
.health-days {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 13px;
  flex-wrap: wrap;
}
.health-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(185px, 1fr));
  gap: 8px;
}
.health-card {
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
  transition: border-color 0.15s;
}
.health-card:hover,
.health-card.active {
  border-color: var(--c-primary, #0369a1);
  background: var(--c-primary-soft, rgba(3, 105, 161, 0.06));
}
.hc-label {
  font-size: 12.5px;
  font-weight: 500;
}
.hc-list {
  display: flex;
  flex-direction: column;
  gap: 6px;
  margin-top: 8px;
}
.hc-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 8px 10px;
  border: 1px solid var(--line);
  border-radius: 8px;
}
.hc-main {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  flex: 1;
  min-width: 0;
  cursor: pointer;
  font-size: 13px;
}
.hc-actions {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-shrink: 0;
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
.danger-txt {
  color: var(--c-danger, #e0483e);
}
.pad-b {
  margin-bottom: 8px;
}
</style>
