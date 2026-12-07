<script setup lang="ts">
/**
 * 單張事件單迷你橫向時間線(IR-2;docs/INCIDENT-REPORT-PLAN.md §3.9)。
 * 依時間排序標出:證據發生時間、建單、每筆處理紀錄 / 狀態變更、結案。
 */
import { computed } from 'vue';
import { ENTRY_TYPE_META, formatTaipeiTime, type IncidentDetail } from '@/api/incident';

const props = defineProps<{ incident: IncidentDetail }>();

interface MiniPoint {
  key: string;
  at: string;
  ms: number;
  label: string;
  sub: string;
  tone: string;
}

const points = computed<MiniPoint[]>(() => {
  const list: MiniPoint[] = [];
  const inc = props.incident;

  if (inc.occurredFrom) {
    const ms = Date.parse(inc.occurredFrom);
    if (Number.isFinite(ms)) {
      list.push({ key: 'occ-from', at: inc.occurredFrom, ms, label: '事件發生', sub: '發生起點', tone: 'warning' });
    }
  }
  for (const ev of inc.evidence) {
    const t = ev.eventFrom ?? ev.capturedAt;
    const ms = Date.parse(t);
    if (Number.isFinite(ms)) {
      list.push({
        key: `ev-${ev.id}`,
        at: t,
        ms,
        label: `${ev.source.toUpperCase()} 證據`,
        sub: ev.summary.slice(0, 32),
        tone: 'info',
      });
    }
  }
  for (const en of inc.entries) {
    const ms = Date.parse(en.at);
    if (Number.isFinite(ms)) {
      const m = ENTRY_TYPE_META[en.type] ?? { label: en.type, tone: 'neutral' };
      list.push({
        key: `en-${en.id}`,
        at: en.at,
        ms,
        label: m.label,
        sub: `${en.by.name || en.by.emp}${en.text ? ` · ${en.text.slice(0, 28)}` : ''}`,
        tone: m.tone,
      });
    }
  }
  if (inc.resolvedAt) {
    const ms = Date.parse(inc.resolvedAt);
    if (Number.isFinite(ms)) {
      list.push({ key: 'resolved', at: inc.resolvedAt, ms, label: '結案', sub: formatTaipeiTime(inc.resolvedAt), tone: 'success' });
    }
  }
  return list.sort((a, b) => a.ms - b.ms);
});
</script>

<template>
  <div class="mini-tl" role="region" aria-label="事件迷你時間線">
    <div class="mini-tl-head">
      <span class="mini-tl-title">處理歷程時間線</span>
      <span class="mini-tl-span">
        發生:{{ formatTaipeiTime(incident.occurredFrom) }} ~ {{ formatTaipeiTime(incident.occurredTo) }}
      </span>
    </div>
    <ol v-if="points.length" class="mini-tl-track">
      <li v-for="p in points" :key="p.key" class="mini-tl-node" :title="`${formatTaipeiTime(p.at)} ${p.label}: ${p.sub}`">
        <span class="dot" :class="`tone-${p.tone}`" />
        <span class="time">{{ formatTaipeiTime(p.at).slice(5) }}</span>
        <span class="lbl">{{ p.label }}</span>
        <span class="sub">{{ p.sub }}</span>
      </li>
    </ol>
    <p v-else class="mini-tl-empty">尚無時間軸節點</p>
  </div>
</template>

<style scoped>
.mini-tl {
  border: 1px solid var(--border);
  border-radius: 10px;
  padding: 10px 12px;
  background: var(--bg-soft, transparent);
}
.mini-tl-head {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 8px;
  margin-bottom: 10px;
  flex-wrap: wrap;
}
.mini-tl-title {
  font-size: 12px;
  font-weight: 600;
  color: var(--fg);
}
.mini-tl-span {
  font-size: 11px;
  color: var(--fg-muted);
}
.mini-tl-track {
  list-style: none;
  margin: 0;
  padding: 4px 0 2px;
  display: flex;
  gap: 12px;
  overflow-x: auto;
  position: relative;
}
.mini-tl-node {
  flex: 0 0 auto;
  min-width: 112px;
  max-width: 160px;
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding-top: 2px;
  position: relative;
}
.dot {
  width: 10px;
  height: 10px;
  border-radius: 50%;
  background: var(--tone, var(--primary));
  margin-bottom: 4px;
}
.time {
  font-size: 11px;
  color: var(--fg-muted);
  font-variant-numeric: tabular-nums;
}
.lbl {
  font-size: 12px;
  font-weight: 600;
  color: var(--fg);
}
.sub {
  font-size: 11px;
  color: var(--fg-muted);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.mini-tl-empty {
  margin: 0;
  font-size: 12px;
  color: var(--fg-muted);
}
</style>
