<script setup lang="ts">
/**
 * 左側可收合 OU 階層樹(AO-3;docs/AD-OBJECT-VPN-PLAN.md §7)。
 */
import { computed, ref } from 'vue';
import type { AdObjectClass, OuTreeNode } from '@/api/adObjects';

const props = defineProps<{
  nodes: OuTreeNode[];
  selectedDomain: string;
  selectedOuPath: string;
  activeClass: AdObjectClass;
}>();

const emit = defineEmits<{
  (e: 'select', domain: string, ouPath: string): void;
}>();

interface FlatNode {
  key: string;
  node: OuTreeNode;
  depth: number;
  hasChildren: boolean;
  expanded: boolean;
}

// 預設展開各網域根節點
const collapsedKeys = ref<Set<string>>(new Set());

function nodeKey(domain: string, path: string): string {
  return `${domain}|${path}`;
}

function toggleExpand(key: string) {
  const next = new Set(collapsedKeys.value);
  if (next.has(key)) next.delete(key);
  else next.add(key);
  collapsedKeys.value = next;
}

function countForClass(node: OuTreeNode): number {
  if (props.activeClass === 'user') return node.counts.users;
  if (props.activeClass === 'group') return node.counts.groups;
  if (props.activeClass === 'computer') return node.counts.computers;
  return node.counts.ous;
}

const flatRows = computed<FlatNode[]>(() => {
  const out: FlatNode[] = [];
  const walk = (node: OuTreeNode, depth: number) => {
    const key = nodeKey(node.domain, node.path);
    const hasChildren = node.children.length > 0;
    // 根節點預設展開,子層預設收合(點擊後展開)
    const isDefaultCollapsed = depth >= 1;
    const toggled = collapsedKeys.value.has(key);
    const expanded = isDefaultCollapsed ? toggled : !toggled;
    out.push({ key, node, depth, hasChildren, expanded });
    if (hasChildren && expanded) {
      for (const ch of node.children) walk(ch, depth + 1);
    }
  };
  for (const root of props.nodes) walk(root, 0);
  return out;
});

function isSelected(node: OuTreeNode): boolean {
  const domainMatches = !props.selectedDomain || props.selectedDomain === node.domain;
  return domainMatches && props.selectedOuPath === node.path;
}
</script>

<template>
  <div class="ou-tree" data-testid="ad-ou-tree">
    <div v-if="!flatRows.length" class="ou-empty">尚無 OU 結構</div>
    <ul v-else class="ou-list">
      <li v-for="row in flatRows" :key="row.key" class="ou-item">
        <div
          class="ou-row"
          :class="{ active: isSelected(row.node) }"
          :style="{ paddingLeft: `${8 + row.depth * 14}px` }"
          @click="emit('select', row.node.domain, row.node.path)"
        >
          <button
            v-if="row.hasChildren"
            type="button"
            class="ou-toggle"
            :aria-label="row.expanded ? '收合' : '展開'"
            @click.stop="toggleExpand(row.key)"
          >
            <GIcon :name="row.expanded ? 'chevron-down' : 'chevron-right'" :size="13" />
          </button>
          <span v-else class="ou-spacer" />
          <GIcon :name="row.depth === 0 ? 'gateway' : 'folder'" :size="14" class="ou-ic" />
          <span class="ou-name" :title="row.node.path || row.node.domain">{{ row.node.name }}</span>
          <span v-if="row.node.hasGpLink" class="ou-gpo" title="已連結 GPO">GPO</span>
          <span class="ou-count" :title="`總計 ${row.node.counts.total}`">{{ countForClass(row.node) }}</span>
        </div>
      </li>
    </ul>
  </div>
</template>

<style scoped>
.ou-tree {
  font-size: 13px;
}
.ou-empty {
  padding: 16px 8px;
  color: var(--text-3);
  text-align: center;
  font-size: 12px;
}
.ou-list {
  list-style: none;
  margin: 0;
  padding: 0;
}
.ou-row {
  display: flex;
  align-items: center;
  gap: 5px;
  padding: 5px 8px;
  border-radius: 6px;
  cursor: pointer;
  user-select: none;
  transition: background 0.12s;
}
.ou-row:hover {
  background: var(--bg-hover, rgba(128, 128, 128, 0.08));
}
.ou-row.active {
  background: var(--c-primary-soft, rgba(3, 105, 161, 0.12));
  color: var(--c-primary, #0369a1);
  font-weight: 600;
}
.ou-toggle {
  border: 0;
  background: transparent;
  color: inherit;
  padding: 0;
  width: 16px;
  height: 16px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
  flex-shrink: 0;
}
.ou-spacer {
  width: 16px;
  flex-shrink: 0;
}
.ou-ic {
  flex-shrink: 0;
  opacity: 0.75;
}
.ou-name {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.ou-gpo {
  font-size: 10px;
  padding: 1px 4px;
  border-radius: 4px;
  background: var(--bg-soft, rgba(128, 128, 128, 0.12));
  color: var(--text-3);
  flex-shrink: 0;
}
.ou-count {
  font-size: 11px;
  font-variant-numeric: tabular-nums;
  color: var(--text-3);
  flex-shrink: 0;
}
</style>
