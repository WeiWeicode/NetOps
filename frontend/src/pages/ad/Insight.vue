<script setup lang="ts">
/**
 * AD 網域 › AD 分析儀表板(AV-4;docs/AD-VIZ-PLAN.md §3):
 *   - 兩個分頁:「儀表板」(C1–C11)與「熱力圖」(年 / 月 / 日 / 星期 × 小時 + 時段明細抽屜)
 *   - 權限節點:netops.ad-insight.read(僅網管 netops-admin,含姓名、部門個資);不將個資寫入網址或瀏覽器儲存
 *   - ECharts 只經由子元件 GEChart 動態載入(D40)
 *   - AV-3 / AV-4 AI 功能:按鈕與每日摘要依權限 netops.ad-insight.ai(UI.adInsightAi)顯示
 */
import { computed, ref } from 'vue';
import type { ExplainInput } from '@/api/ai';
import { can } from '@/api/gateway';
import { UI } from '@/api/perms';
import AiExplainPanel from '@/components/AiExplainPanel.vue';
import MarkButton from '@/components/incident/MarkButton.vue';
import type { MarkEvidenceDraft } from '@/components/incident/MarkDialog.vue';
import AdDashboardTab from './AdDashboardTab.vue';
import AdHeatmapTab from './AdHeatmapTab.vue';

type AdTab = 'dashboard' | 'heatmap';

const activeTab = ref<AdTab>('dashboard');
const dashRef = ref<InstanceType<typeof AdDashboardTab> | null>(null);
const heatRef = ref<InstanceType<typeof AdHeatmapTab> | null>(null);

const canAi = computed(() => can(UI.adInsightAi));
const aiOpen = ref(false);

const activeLoading = computed(() =>
  activeTab.value === 'dashboard' ? Boolean(dashRef.value?.loading) : Boolean(heatRef.value?.loading),
);

const includesToday = computed(() => activeTab.value === 'dashboard' && Boolean(dashRef.value?.includesToday));

const dashAiReady = computed(() => activeTab.value === 'dashboard' && Boolean(dashRef.value?.aiReady));

const aiInput = computed<ExplainInput | null>(() => {
  const r = dashRef.value?.range;
  if (!r?.from || !r?.to) return null;
  return {
    kind: 'ad-insight',
    params: {
      from: r.from,
      to: r.to,
      includeMachine: Boolean(dashRef.value?.includeMachine),
    },
  };
});

const aiSubtitle = computed(() => {
  const r = dashRef.value?.range;
  if (!r?.from || !r?.to) return '';
  const period = `${r.from}${r.to !== r.from ? ` ~ ${r.to}` : ''}`;
  return dashRef.value?.includeMachine ? `${period} · 含電腦帳號` : period;
});

const adInsightMarkDraft = computed<MarkEvidenceDraft | null>(() => {
  const r = dashRef.value?.range;
  if (!r?.from || !r?.to) return null;
  const summary = `AD 分析儀表板異常（${r.from} ~ ${r.to}）`;
  return {
    source: 'ad',
    kind: 'stat',
    summary,
    defaultTitle: summary,
    defaultSeverity: 'high',
    defaultCategory: 'bruteforce',
    eventFrom: `${r.from}T00:00:00+08:00`,
    eventTo: `${r.to}T23:59:59+08:00`,
    link: `/ad/search?from=${encodeURIComponent(r.from)}&to=${encodeURIComponent(r.to)}`,
    lookupKey: null,
    data: {
      from: r.from,
      to: r.to,
      query: {
        includeMachine: Boolean(dashRef.value?.includeMachine),
      },
    },
  };
});

function refreshActive() {
  if (activeTab.value === 'dashboard') dashRef.value?.refresh();
  else heatRef.value?.refresh();
}
</script>

<template>
  <div class="ad-insight stack">
    <GPageHeader
      title="AD 分析儀表板"
      subtitle="AD 網域登入失敗、帳號鎖定、特權異動多維度分析與活動熱力圖；點擊圖表可下鑽查詢或開啟時段明細"
    >
      <span v-if="includesToday" class="faint xs">含今日資料 · 每 60 秒自動更新</span>
      <GButton size="sm" variant="secondary" icon="refresh" :loading="activeLoading" @click="refreshActive">
        重新整理
      </GButton>
      <MarkButton v-if="adInsightMarkDraft" :draft="adInsightMarkDraft" label="標記異常" variant="secondary" />
      <GButton
        v-if="canAi && activeTab === 'dashboard'"
        size="sm"
        variant="primary"
        icon="sparkles"
        :disabled="!dashAiReady"
        @click="aiOpen = true"
      >
        AI 摘要本期異常
      </GButton>
    </GPageHeader>

    <!-- 分頁切換:儀表板 / 熱力圖 -->
    <div class="ad-insight__top">
      <nav class="ad-tabs glass" role="tablist" aria-label="AD 分析儀表板分頁">
        <button
          type="button"
          role="tab"
          class="ad-tabs__tab"
          :class="{ active: activeTab === 'dashboard' }"
          :aria-selected="activeTab === 'dashboard'"
          @click="activeTab = 'dashboard'"
        >
          <GIcon name="dashboard" :size="16" />
          <span>儀表板</span>
        </button>
        <button
          type="button"
          role="tab"
          class="ad-tabs__tab"
          :class="{ active: activeTab === 'heatmap' }"
          :aria-selected="activeTab === 'heatmap'"
          @click="activeTab = 'heatmap'"
        >
          <GIcon name="activity" :size="16" />
          <span>熱力圖</span>
        </button>
      </nav>
    </div>

    <AdDashboardTab v-if="activeTab === 'dashboard'" ref="dashRef" />
    <AdHeatmapTab v-else ref="heatRef" />

    <!-- AV-3:AD 儀表板 AI 摘要(開啟時自動開始;關閉時卸載中止串流) -->
    <GModal v-if="canAi" v-model:open="aiOpen" title="AI 摘要本期異常" :subtitle="aiSubtitle" icon="sparkles" width="880px">
      <AiExplainPanel
        v-if="aiOpen"
        :input="aiInput"
        title="本期異常摘要"
        start-label="開始摘要"
        hint="只把儀表板的統計、排行與前一期比較（不是事件原文）送到公司內部的 AI 服務，不會傳到外部"
        frame="plain"
        auto-start
      />
    </GModal>
  </div>
</template>

<style scoped>
.ad-insight__top {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 12px;
}
.ad-insight__ai-slot {
  display: inline-flex;
  align-items: center;
}
.ad-tabs {
  display: inline-flex;
  padding: 4px;
  gap: 4px;
  border-radius: var(--radius-md);
}
.ad-tabs__tab {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  height: 34px;
  padding: 0 14px;
  border: 0;
  border-radius: var(--radius-sm);
  background: transparent;
  color: var(--text-2);
  font: inherit;
  font-size: var(--fs-sm);
  font-weight: 600;
  cursor: pointer;
  transition: all var(--dur) var(--ease);
}
.ad-tabs__tab:hover {
  color: var(--text);
}
.ad-tabs__tab.active {
  color: var(--on-primary);
  background: var(--grad-primary);
  box-shadow: var(--shadow-sm);
}

@media (prefers-reduced-motion: reduce) {
  .ad-tabs__tab {
    transition: none;
  }
}
</style>
