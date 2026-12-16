<script setup lang="ts">
/**
 * 群暉 NAS 跨資料源關聯結果顯示元件（NS-9 / NS-10 共用）。
 *   - 僅在 correlation 有實際內容時顯示；沒有值時不渲染任何佔位元素
 *   - 姓名、部門、端點、VPN 帳號、網域與標記一律純文字顯示（不用 v-html，§7.4）
 */
import { computed } from 'vue';
import { fmtSize } from '@/api/format';
import type { NasCorrelation } from '@/api/nas';

const props = defineProps<{
  correlation?: NasCorrelation | null;
  compact?: boolean;
}>();

const hasAny = computed(() => {
  const c = props.correlation;
  if (!c) return false;
  return Boolean(
    c.account?.displayName ||
      c.account?.department ||
      c.account?.externalDomain ||
      c.account?.disabledLogin ||
      c.endpoint?.ipName ||
      c.endpoint?.computerName ||
      c.endpoint?.userMismatch ||
      c.vpn?.isVpn ||
      c.vpn?.vpnAccount ||
      c.ad?.note ||
      (c.ad?.failCount ?? 0) > 0 ||
      (c.ad?.lockoutCount ?? 0) > 0 ||
      c.ad?.disabledAccountLogin ||
      c.pa?.trafficStatus ||
      (c.pa?.threatCount ?? 0) > 0 ||
      (c.flags && c.flags.length > 0),
  );
});

const personText = computed(() => {
  const a = props.correlation?.account;
  const e = props.correlation?.endpoint;
  const name = a?.displayName || e?.ipName || '';
  const dept = a?.department || e?.department || '';
  if (name && dept) return `${name}（${dept}）`;
  return name || dept;
});
</script>

<template>
  <div v-if="hasAny && correlation" class="nas-corr" :class="{ 'is-compact': compact }">
    <GBadge v-if="personText" tone="info" icon="user">{{ personText }}</GBadge>

    <GBadge v-if="correlation.account?.externalDomain" tone="warning" icon="globe">
      外部網域帳號{{ correlation.account.domain ? `（${correlation.account.domain}）` : '' }}
    </GBadge>

    <GBadge v-if="correlation.account?.disabledLogin || correlation.ad?.disabledAccountLogin" tone="danger" icon="user-x">
      AD 已停用帳號登入
    </GBadge>

    <GBadge v-if="correlation.endpoint?.computerName" tone="neutral" icon="monitor">
      端點：{{ correlation.endpoint.computerName }}{{ correlation.endpoint.deviceUser ? ` / ${correlation.endpoint.deviceUser}` : '' }}
    </GBadge>

    <GBadge v-if="correlation.endpoint?.userMismatch" tone="danger" icon="alert">
      帳號與電腦使用者不符
    </GBadge>

    <GBadge v-if="correlation.vpn?.isVpn" :tone="correlation.vpn.accountMismatch ? 'danger' : 'warning'" icon="wifi">
      VPN：{{ correlation.vpn.vpnAccount || 'VPN 位址池' }}{{ correlation.vpn.accountMismatch ? '（VPN 帳號不符）' : '' }}
    </GBadge>

    <GBadge v-if="(correlation.ad?.failCount ?? 0) > 0" tone="warning" icon="shield-alert">
      AD 失敗 {{ correlation.ad!.failCount }} 次
    </GBadge>

    <GBadge v-if="(correlation.ad?.lockoutCount ?? 0) > 0" tone="danger" icon="lock">
      AD 4740 鎖定 {{ correlation.ad!.lockoutCount }} 次
    </GBadge>

    <GBadge v-if="correlation.ad?.note" tone="neutral" variant="outline" icon="info">
      {{ correlation.ad.note }}
    </GBadge>

    <GBadge v-if="correlation.pa?.trafficStatus === 'observed'" tone="info" icon="activity">
      PA 流量 {{ fmtSize(correlation.pa.bytes ?? 0) }}
    </GBadge>

    <GBadge v-else-if="correlation.pa?.trafficStatus === 'not-visible'" tone="neutral" variant="outline" icon="eye-off">
      {{ correlation.pa.trafficNote || 'PA 看不到（同網段或未經 PA）' }}
    </GBadge>

    <GBadge v-if="(correlation.pa?.threatCount ?? 0) > 0" tone="danger" icon="shield-alert">
      PA 威脅 {{ correlation.pa!.threatCount }} 筆
    </GBadge>
  </div>
</template>

<style scoped>
.nas-corr {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  align-items: center;
}
.nas-corr.is-compact {
  gap: 4px;
}
</style>
