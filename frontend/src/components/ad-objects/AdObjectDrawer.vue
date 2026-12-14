<script setup lang="ts">
/**
 * AD 網域物件明細抽屜(AO-3;docs/AD-OBJECT-VPN-PLAN.md §7、§8):
 *   - 屬性(含 lockoutTime 三態、最後登入標「約」、說明欄疑似含密碼遮罩提示)
 *   - 隸屬群組(含巢狀來源)、群組成員(群組物件)、VPN 群組 PA 規則與編輯表單、異動歷史
 *   - 跳轉:使用者 → VPN 連線紀錄 / AD 事件查詢 / SmartIT 端點;電腦 → SmartIT 端點;VPN 群組 → VPN 群組分頁
 */
import { computed, reactive, ref, watch } from 'vue';
import { useRouter } from 'vue-router';
import {
  CHANGE_TYPE_LABELS,
  formatAdTime,
  GROUP_SCOPE_LABELS,
  OBJECT_CLASS_LABELS,
  type AdObjectDetailResponse,
  type AdVpnGroupKind,
} from '@/api/adObjects';
import type { MarkEvidenceDraft } from '@/api/incident';
import MarkButton from '@/components/incident/MarkButton.vue';
import PersonSourceTag from '@/components/ad-objects/PersonSourceTag.vue';
import { toast } from '@/ui';

const open = defineModel<boolean>({ default: false });

const props = defineProps<{
  detail: AdObjectDetailResponse | null;
  loading: boolean;
  error: string | null;
  canEditVpnGroup: boolean;
  savingVpnGroup: boolean;
}>();

const emit = defineEmits<{
  (e: 'open-guid', guid: string): void;
  (
    e: 'save-vpn-group',
    guid: string,
    payload: { kind: AdVpnGroupKind; isManualKind: boolean; note: string | null; version?: string },
  ): void;
}>();

const router = useRouter();
const tab = ref<'info' | 'memberOf' | 'members' | 'changes'>('info');
const editVpnOpen = ref(false);
const vpnForm = reactive<{ kind: AdVpnGroupKind; isManualKind: boolean; note: string }>({
  kind: 'access',
  isManualKind: false,
  note: '',
});

watch(
  () => props.detail,
  (d) => {
    tab.value = 'info';
    editVpnOpen.value = false;
    if (d?.vpnGroup) {
      vpnForm.kind = d.vpnGroup.kind;
      vpnForm.isManualKind = d.vpnGroup.isManualKind;
      vpnForm.note = d.vpnGroup.note ?? '';
    }
  },
);

const obj = computed(() => props.detail?.object ?? null);

const tabItems = computed(() => {
  const list: { label: string; value: 'info' | 'memberOf' | 'members' | 'changes'; count?: number }[] = [
    { label: '基本屬性', value: 'info' },
    { label: '隸屬群組', value: 'memberOf', count: props.detail?.memberOf.length ?? 0 },
  ];
  if (obj.value?.objectClass === 'group') {
    list.push({ label: '群組成員', value: 'members', count: props.detail?.members.length ?? 0 });
  }
  list.push({ label: '異動歷史', value: 'changes', count: props.detail?.recentChanges.length ?? 0 });
  return list;
});

const incidentDraft = computed<MarkEvidenceDraft | null>(() => {
  const o = obj.value;
  if (!o) return null;
  const label = o.sam ?? o.name ?? o.objectGuid;
  const summary = `AD ${OBJECT_CLASS_LABELS[o.objectClass]} ${label}${o.displayName ? `（${o.displayName}）` : ''}`;
  return {
    source: 'ad-object',
    kind: o.objectClass === 'group' ? 'group' : 'account',
    summary,
    defaultTitle: summary.slice(0, 100),
    defaultSeverity: o.descriptionMasked ? 'high' : 'medium',
    defaultCategory: 'privilege',
    link: `/ad/objects?guid=${encodeURIComponent(o.objectGuid)}`,
    lookupKey:
      o.objectClass === 'group'
        ? { type: 'group', value: o.name ?? o.sam ?? o.objectGuid }
        : o.sam
          ? { type: 'account', value: o.sam }
          : null,
    data: {
      objectGuid: o.objectGuid,
      domain: o.domain,
      objectClass: o.objectClass,
      sam: o.sam,
      account: o.objectClass === 'user' ? o.sam : undefined,
      groupName: o.objectClass === 'group' ? (o.name ?? o.sam) : undefined,
      displayName: o.displayName,
      department: o.department,
      ouPath: o.ouPath,
      disabled: o.disabled,
      expired: o.expired,
      resignedOu: o.resignedOu,
      lastLogonAt: o.lastLogonAt,
    },
  };
});

function go(path: string, query?: Record<string, string>) {
  open.value = false;
  if (router?.push) {
    void router.push({ path, query });
  }
}

function submitVpnEdit() {
  if (!obj.value) return;
  emit('save-vpn-group', obj.value.objectGuid, {
    kind: vpnForm.kind,
    isManualKind: vpnForm.isManualKind,
    note: vpnForm.note.trim() || null,
    version: props.detail?.vpnGroup?.version ?? undefined,
  });
  editVpnOpen.value = false;
  toast.info('已送出 VPN 群組設定更新');
}

function fmtDiffValue(v: unknown): string {
  if (v === null || v === undefined || v === '') return '（空）';
  if (typeof v === 'boolean') return v ? '是' : '否';
  return String(v);
}
</script>

<template>
  <GDrawer v-model="open" :title="obj ? `${obj.sam || obj.name || obj.objectGuid}` : '物件明細'" width="760px">
    <template #actions>
      <MarkButton v-if="incidentDraft" :draft="incidentDraft" label="開事件單" variant="secondary" />
    </template>

    <div v-if="loading" class="pad muted">載入中…</div>
    <GAlert v-else-if="error" tone="danger" :title="error" />
    <div v-else-if="detail && obj" class="drawer-body" data-testid="ad-object-drawer">
      <!-- 頂部徽章與快速跳轉 -->
      <div class="head-badges">
        <GBadge tone="info">{{ OBJECT_CLASS_LABELS[obj.objectClass] }}</GBadge>
        <GBadge tone="neutral">{{ obj.domain }}</GBadge>
        <GBadge v-if="obj.disabled" tone="danger">已停用</GBadge>
        <GBadge v-else-if="obj.objectClass === 'user' || obj.objectClass === 'computer'" tone="success" variant="soft">啟用</GBadge>
        <GBadge v-if="obj.expired" tone="danger" variant="soft">帳號已到期</GBadge>
        <GBadge v-if="obj.resignedOu" tone="warning" variant="soft">離職 OU</GBadge>
        <GBadge v-if="obj.lockedOut === true" tone="danger">帳號鎖定中</GBadge>
        <GBadge v-else-if="obj.objectClass === 'user' && obj.lockedOut === null" tone="neutral" variant="soft">鎖定狀態不明</GBadge>
        <GBadge v-if="obj.isVpnGroup" tone="primary">
          VPN 群組（{{ obj.vpnGroupKind === 'base' ? '基本權限' : '存取目標' }}）
        </GBadge>
        <GBadge v-if="obj.descriptionMasked" tone="danger">說明欄疑似含密碼（已遮罩）</GBadge>
      </div>

      <!-- 跨頁跳轉按鈕(§7) -->
      <div class="jump-row">
        <template v-if="obj.objectClass === 'user' && obj.sam">
          <GButton
            size="sm"
            variant="secondary"
            icon="globe"
            data-testid="jump-vpn-sessions"
            @click="go('/firewall/vpn', { tab: 'sessions', account: obj.sam })"
          >
            VPN 連線紀錄
          </GButton>
          <GButton
            size="sm"
            variant="secondary"
            icon="search"
            data-testid="jump-ad-search"
            @click="go('/ad/search', { account: obj.sam })"
          >
            AD 事件查詢
          </GButton>
          <GButton
            size="sm"
            variant="secondary"
            icon="monitor"
            data-testid="jump-smartit-user"
            @click="go('/smartit/endpoints', { q: obj.sam })"
          >
            SmartIT 端點
          </GButton>
        </template>
        <template v-else-if="obj.objectClass === 'computer' && (obj.name || obj.sam)">
          <GButton
            size="sm"
            variant="secondary"
            icon="monitor"
            data-testid="jump-smartit-computer"
            @click="go('/smartit/endpoints', { q: (obj.name || obj.sam || '').replace(/\$$/, '') })"
          >
            SmartIT 端點明細
          </GButton>
        </template>
        <template v-else-if="obj.objectClass === 'group' && obj.isVpnGroup">
          <GButton
            size="sm"
            variant="secondary"
            icon="globe"
            data-testid="jump-vpn-group"
            @click="go('/firewall/vpn', { tab: 'groups', group: obj.objectGuid })"
          >
            檢視 VPN 群組使用狀況
          </GButton>
        </template>
      </div>

      <GAlert v-if="obj.descriptionMasked" tone="danger" title="說明欄疑似包含密碼（Q17 已遮罩）">
        系統偵測到此物件的 AD 說明欄含有密碼相關字詞，已自動遮罩以防明文外洩；請網管至 ADUC 檢視並清除。
      </GAlert>

      <GTabs v-model="tab" :items="tabItems" />

      <!-- 基本屬性 -->
      <template v-if="tab === 'info'">
        <dl class="kv">
          <dt>帳號 (sAM)</dt>
          <dd class="mono">{{ obj.sam || '—' }}</dd>
          <dt>名稱</dt>
          <dd>{{ obj.name || '—' }}</dd>
          <template v-if="obj.objectClass === 'user'">
            <dt>姓名 / 部門</dt>
            <dd>{{ obj.displayName || '—' }} <span v-if="obj.department" class="muted">· {{ obj.department }}</span><PersonSourceTag :source="obj.personSource" /></dd>
            <dt>職稱 / 信箱</dt>
            <dd>{{ obj.title || '—' }} <span v-if="obj.mail" class="muted">· {{ obj.mail }}</span></dd>
            <dt>UPN</dt>
            <dd class="mono">{{ obj.upn || '—' }}</dd>
            <dt>密碼旗標</dt>
            <dd>
              <GBadge v-if="obj.passwordNeverExpires" tone="warning" variant="soft">密碼永不過期</GBadge>
              <GBadge v-if="obj.passwordNotRequired" tone="danger" variant="soft">不需密碼</GBadge>
              <span v-if="!obj.passwordNeverExpires && !obj.passwordNotRequired" class="muted">無異常旗標</span>
            </dd>
            <dt>密碼最後設定</dt>
            <dd class="mono">{{ formatAdTime(obj.pwdLastSetAt) }}</dd>
            <dt>帳號到期</dt>
            <dd class="mono">{{ obj.accountExpiresAt ? formatAdTime(obj.accountExpiresAt) : '永不到期' }}</dd>
            <dt>鎖定時間</dt>
            <dd class="mono">
              {{ obj.lockedOut === null ? '不明（未送出 lockoutTime）' : obj.lockoutAt ? formatAdTime(obj.lockoutAt) : '未鎖定' }}
            </dd>
          </template>
          <template v-if="obj.objectClass === 'user' || obj.objectClass === 'computer'">
            <dt>最後登入（約）</dt>
            <dd class="mono">
              {{ formatAdTime(obj.lastLogonAt, true) }}
              <span class="muted xs">（lastLogonTimestamp 精度約 9–14 天）</span>
            </dd>
          </template>
          <template v-if="obj.objectClass === 'computer'">
            <dt>DNS 主機名稱</dt>
            <dd class="mono">{{ obj.dnsHostName || '—' }}</dd>
            <dt>作業系統</dt>
            <dd>{{ [obj.os, obj.osVersion].filter(Boolean).join(' ') || '—' }}</dd>
          </template>
          <template v-if="obj.objectClass === 'group'">
            <dt>群組範圍 / 類型</dt>
            <dd>
              {{ obj.groupScope ? (GROUP_SCOPE_LABELS[obj.groupScope] ?? obj.groupScope) : '—' }}
              · {{ obj.groupSecurity === true ? '安全性群組' : obj.groupSecurity === false ? '發布群組' : '—' }}
            </dd>
            <dt>管理者 (managedBy)</dt>
            <dd class="mono break">{{ obj.managedBy || '—' }}</dd>
          </template>
          <template v-if="obj.objectClass === 'organizationalUnit'">
            <dt>連結 GPO</dt>
            <dd>{{ obj.hasGpLink === true ? '有連結 GPO' : obj.hasGpLink === false ? '無' : '—' }}</dd>
          </template>
          <dt>OU 路徑</dt>
          <dd>{{ obj.ouPath || '（網域根目錄）' }}</dd>
          <dt>說明</dt>
          <dd :class="{ 'masked-text': obj.descriptionMasked }">{{ obj.description || '—' }}</dd>
          <dt>DN</dt>
          <dd class="mono break xs">{{ obj.dn }}</dd>
          <dt>建立 / 異動 / 同步</dt>
          <dd class="mono xs">
            建立 {{ formatAdTime(obj.createdAt) }} · AD 異動 {{ formatAdTime(obj.changedAt) }} · 同步 {{ formatAdTime(obj.syncedAt) }}
          </dd>
        </dl>

        <!-- VPN 群組設定與 PA 規則對應 -->
        <GCard v-if="detail.vpnGroup" class="vpn-box">
          <template #header>
            <div class="vpn-box-head">
              <strong>VPN 群組設定與 PA 安全原則對應</strong>
              <GButton
                v-if="canEditVpnGroup"
                size="sm"
                variant="secondary"
                icon="edit"
                data-testid="edit-vpn-group-btn"
                @click="editVpnOpen = !editVpnOpen"
              >
                {{ editVpnOpen ? '取消編輯' : '編輯設定' }}
              </GButton>
            </div>
          </template>
          <dl class="kv">
            <dt>種類</dt>
            <dd>
              <GBadge :tone="detail.vpnGroup.kind === 'base' ? 'primary' : 'info'">
                {{ detail.vpnGroup.kind === 'base' ? '基本權限 (base)' : '存取目標 (access)' }}
              </GBadge>
              <span v-if="detail.vpnGroup.isManualKind" class="muted xs">（手動固定）</span>
            </dd>
            <dt>對應 PA 規則</dt>
            <dd>
              <div v-if="detail.vpnGroup.paRules.length" class="rule-list">
                <div v-for="r in detail.vpnGroup.paRules" :key="r.name" class="rule-item">
                  <span class="mono">{{ r.name }}</span>
                  <GBadge v-if="r.disabled" tone="warning" variant="soft">規則停用</GBadge>
                  <span class="muted xs">目的：{{ r.destinations.join(', ') || 'any' }}</span>
                </div>
              </div>
              <span v-else class="muted">尚無對應 PA 規則（或 PA 規則快照不可用）</span>
            </dd>
            <dt>AD 說明與規則一致</dt>
            <dd>
              <GBadge v-if="detail.vpnGroup.descMatchesPolicy === true" tone="success" variant="soft">一致</GBadge>
              <GBadge v-else-if="detail.vpnGroup.descMatchesPolicy === false" tone="warning" variant="soft">不一致（以 PA 規則為準）</GBadge>
              <span v-else class="muted">未比對</span>
            </dd>
            <dt>網管備註</dt>
            <dd>{{ detail.vpnGroup.note || '—' }}</dd>
          </dl>

          <div v-if="editVpnOpen" class="vpn-edit-form" data-testid="vpn-group-edit-form">
            <label class="field">
              <span>群組種類</span>
              <GSelect
                v-model="vpnForm.kind"
                :options="[
                  { value: 'base', label: '基本權限 (base)' },
                  { value: 'access', label: '存取目標 (access)' },
                ]"
              />
            </label>
            <label class="chk-field">
              <GCheckbox v-model="vpnForm.isManualKind" label="手動固定種類（不隨 PA 規則重算覆蓋）" />
            </label>
            <label class="field">
              <span>網管備註</span>
              <GTextarea v-model="vpnForm.note" :rows="2" maxlength="1000" placeholder="選填備註" />
            </label>
            <div class="vpn-edit-actions">
              <GButton size="sm" variant="primary" :loading="savingVpnGroup" @click="submitVpnEdit">儲存</GButton>
              <GButton size="sm" variant="ghost" @click="editVpnOpen = false">取消</GButton>
            </div>
          </div>
        </GCard>
      </template>

      <!-- 隸屬群組 -->
      <template v-else-if="tab === 'memberOf'">
        <GEmpty v-if="!detail.memberOf.length" title="無隸屬群組" />
        <div v-else class="ref-list">
          <div
            v-for="g in detail.memberOf"
            :key="g.objectGuid"
            class="ref-row"
            @click="emit('open-guid', g.objectGuid)"
          >
            <div class="ref-main">
              <span class="mono">{{ g.name || g.sam }}</span>
              <GBadge v-if="g.isVpnGroup" tone="primary" variant="soft">VPN</GBadge>
              <GBadge v-if="g.minDepth > 1" tone="info" variant="soft">巢狀（第 {{ g.minDepth }} 層）</GBadge>
            </div>
            <div class="muted xs">
              {{ g.ouPath || '（根目錄）' }}
              <span v-if="g.viaGroupName"> · 經由群組：{{ g.viaGroupName }}</span>
            </div>
          </div>
        </div>
      </template>

      <!-- 群組成員 -->
      <template v-else-if="tab === 'members'">
        <GEmpty v-if="!detail.members.length" title="此群組目前無成員" />
        <div v-else class="ref-list">
          <div
            v-for="m in detail.members"
            :key="m.objectGuid"
            class="ref-row"
            @click="emit('open-guid', m.objectGuid)"
          >
            <div class="ref-main">
              <span class="mono">{{ m.sam || m.name }}</span>
              <span v-if="m.displayName">{{ m.displayName }}</span>
              <span v-if="m.department" class="muted xs">· {{ m.department }}</span><PersonSourceTag :source="m.personSource" />
              <GBadge v-if="m.disabled" tone="danger" variant="soft">停用</GBadge>
              <GBadge v-if="m.minDepth > 1" tone="info" variant="soft">巢狀（第 {{ m.minDepth }} 層）</GBadge>
            </div>
            <div class="muted xs">{{ OBJECT_CLASS_LABELS[m.objectClass] }} · {{ m.ouPath || '（根目錄）' }}</div>
          </div>
        </div>
      </template>

      <!-- 異動歷史 -->
      <template v-else>
        <GEmpty v-if="!detail.recentChanges.length" title="尚無異動紀錄" />
        <div v-else class="change-list">
          <div v-for="c in detail.recentChanges" :key="c.id" class="change-item">
            <div class="change-head">
              <GBadge :tone="CHANGE_TYPE_LABELS[c.changeType]?.tone ?? 'neutral'" variant="soft">
                {{ CHANGE_TYPE_LABELS[c.changeType]?.label ?? c.changeType }}
              </GBadge>
              <span class="mono xs">{{ formatAdTime(c.occurredAt) }}</span>
              <span class="muted xs">{{ c.source }}</span>
            </div>
            <div v-if="c.changeType === 'member_add' || c.changeType === 'member_remove'" class="change-detail">
              群組 <strong>{{ c.objectName || c.objectGuid }}</strong>
              {{ c.changeType === 'member_add' ? '加入成員' : '移出成員' }}
              <span class="mono">{{ c.relatedSam || c.relatedName || c.relatedGuid }}</span>
            </div>
            <div v-else-if="c.changes" class="change-detail">
              <div v-for="(val, field) in c.changes" :key="field" class="diff-line">
                <span class="mono">{{ field }}</span>：{{ fmtDiffValue(val.old) }} → <strong>{{ fmtDiffValue(val.new) }}</strong>
              </div>
            </div>
          </div>
        </div>
      </template>
    </div>
  </GDrawer>
</template>

<style scoped>
.drawer-body {
  display: flex;
  flex-direction: column;
  gap: 12px;
}
.head-badges,
.jump-row {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  align-items: center;
}
.kv {
  display: grid;
  grid-template-columns: 130px minmax(0, 1fr);
  gap: 8px 12px;
  margin: 0;
  font-size: 13px;
}
.kv dt {
  color: var(--text-3);
}
.kv dd {
  margin: 0;
}
.mono {
  font-family: var(--font-mono, ui-monospace, monospace);
}
.break {
  word-break: break-all;
}
.muted {
  color: var(--text-3);
}
.xs {
  font-size: 12px;
}
.masked-text {
  color: var(--c-danger, #e0483e);
  font-weight: 500;
}
.vpn-box-head {
  display: flex;
  justify-content: space-between;
  align-items: center;
}
.rule-list {
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.rule-item {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  align-items: center;
}
.vpn-edit-form {
  margin-top: 12px;
  padding-top: 12px;
  border-top: 1px solid var(--line);
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.field {
  display: flex;
  flex-direction: column;
  gap: 4px;
  font-size: 12px;
  color: var(--text-2);
}
.vpn-edit-actions {
  display: flex;
  gap: 8px;
}
.ref-list,
.change-list {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.ref-row {
  padding: 8px 10px;
  border: 1px solid var(--line);
  border-radius: 8px;
  cursor: pointer;
}
.ref-row:hover {
  border-color: var(--c-primary, #0369a1);
}
.ref-main {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
  font-size: 13px;
}
.change-item {
  padding: 8px 10px;
  border: 1px solid var(--line);
  border-radius: 8px;
  font-size: 13px;
}
.change-head {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-bottom: 4px;
}
.diff-line {
  font-size: 12px;
  margin-top: 2px;
}
.pad {
  padding: 20px;
}
</style>
