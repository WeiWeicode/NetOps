<script setup lang="ts">
/**
 * AD 帳號 AI 解析對話框(AV-3 / AV-4;kind: 'ad-account',params: { account, from, to }):
 *   - C3 登入失敗帳號、C4 帳號鎖定每列的「AI 解析」按鈕共用
 *   - 開啟時自動開始串流;關閉時面板卸載、中止串流
 *   - 顯示 meta 的 fails、lockouts(countsLowerBound 為 true 時加「至少」)
 *   - 姓名、部門僅作即時純文字顯示,不進網址、不存瀏覽器儲存
 */
import { computed } from 'vue';
import type { ExplainInput } from '@/api/ai';
import { fmtNum } from '@/api/format';
import AiExplainPanel from '@/components/AiExplainPanel.vue';

const props = withDefaults(
  defineProps<{
    account: string;
    ownerName?: string;
    ownerDept?: string;
    from: string;
    to: string;
  }>(),
  { ownerName: '', ownerDept: '' },
);

const open = defineModel<boolean>('open', { default: false });

const input = computed<ExplainInput | null>(() =>
  props.account.trim() && props.from && props.to
    ? { kind: 'ad-account', params: { account: props.account.trim(), from: props.from, to: props.to } }
    : null,
);

const subtitle = computed(() =>
  props.from && props.to ? `期間 ${props.from}${props.to !== props.from ? ` ~ ${props.to}` : ''}` : '',
);

const ownerText = computed(() => [props.ownerName, props.ownerDept].filter(Boolean).join(' · '));
</script>

<template>
  <GModal v-model:open="open" title="AI 帳號解析" :subtitle="subtitle" icon="sparkles" width="880px">
    <div class="ad-account-ai">
      <div class="ad-account-ai__target">
        <code class="ad-account-ai__name">{{ account }}</code>
        <span v-if="ownerText" class="small muted">{{ ownerText }}</span>
      </div>
      <AiExplainPanel
        v-if="open"
        :input="input"
        title="帳號 AI 解析"
        start-label="開始解析"
        hint="只把這個帳號在期間內的登入失敗與鎖定統計、來源 IP 與失敗原因（不是事件原文）送到公司內部的 AI 服務，不會傳到外部"
        frame="plain"
        auto-start
      >
        <template #meta="{ meta }">
          <div v-if="meta && meta.kind === 'ad-account'" class="ad-account-ai__stats" aria-label="帳號統計摘要">
            <GBadge tone="warning" variant="soft">
              登入失敗：{{ meta.countsLowerBound ? '至少 ' : '' }}{{ fmtNum(meta.fails ?? 0) }} 次
            </GBadge>
            <GBadge tone="danger" variant="soft">
              帳號鎖定：{{ meta.countsLowerBound ? '至少 ' : '' }}{{ fmtNum(meta.lockouts ?? 0) }} 次
            </GBadge>
          </div>
        </template>
      </AiExplainPanel>
    </div>
  </GModal>
</template>

<style scoped>
.ad-account-ai {
  display: flex;
  flex-direction: column;
  gap: 8px;
  min-width: 0;
}
.ad-account-ai__target {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  min-width: 0;
}
.ad-account-ai__name {
  min-width: 0;
  padding: 3px 8px;
  border-radius: var(--radius-sm);
  border: 1px solid var(--line);
  background: var(--glass-soft);
  font-size: var(--fs-sm, 0.875rem);
  overflow-wrap: anywhere;
}
.ad-account-ai__stats {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}
</style>
