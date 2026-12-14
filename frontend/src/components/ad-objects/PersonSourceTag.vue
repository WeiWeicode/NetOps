<script setup lang="ts">
/**
 * 姓名 / 部門來源標示(AO 驗收;需求方 2026-12-11):AD 的部門、職稱空白且帳號是工號時,後端用 NaNa 補值,
 * 回應欄位 personSource = 'nana' | 'ad' | null;null / 未提供時不顯示。
 */
defineProps<{ source?: 'ad' | 'nana' | null }>();
</script>

<template>
  <span
    v-if="source"
    class="person-src"
    :class="`person-src--${source}`"
    :title="source === 'nana' ? '姓名 / 部門來自 NaNa 人員資料(AD 未填)' : '姓名 / 部門來自 AD'"
    data-testid="person-source"
  >{{ source === 'nana' ? 'NaNa' : 'AD' }}</span>
</template>

<style scoped>
.person-src {
  display: inline-block;
  margin-left: 4px;
  padding: 0 4px;
  border-radius: 3px;
  font-size: 10px;
  line-height: 14px;
  vertical-align: middle;
  border: 1px solid var(--field-border);
  color: var(--fg-muted);
}
.person-src--nana {
  border-color: var(--c-info);
  color: var(--c-info);
}
</style>
