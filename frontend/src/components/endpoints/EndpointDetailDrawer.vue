<script setup lang="ts">
/**
 * 單台電腦明細抽屜(SI-4):基本資訊、硬體與磁碟、Windows 更新狀態、近期失敗、安裝紀錄、已安裝更新、標記與異動紀錄。
 */
import { computed, ref } from 'vue';
import { describeError } from '@/api/gateway';
import { AV_META, buildEndpointIncidentDraft, CATEGORY_LABEL, extractKbs, fmtMb, fmtTime, KNOWN_ISSUE_STATUS_META, MARK_META, paLast24hQuery, safeMsUrl, STATUS_META, type EndpointDetail, type MatchedKnownIssueRef, type UpdateCategory } from '@/api/endpoints';
import { fmtBytes } from '@/api/endpointAudit';
import MarkButton from '@/components/incident/MarkButton.vue';

const open = defineModel<boolean>({ default: false });
const props = withDefaults(
  defineProps<{
    detail: EndpointDetail | null;
    loading: boolean;
    error: unknown;
    canMark: boolean;
    pagePath?: '/smartit/winupdate' | '/smartit/endpoints';
  }>(),
  { pagePath: '/smartit/winupdate' },
);
const emit = defineEmits<{ mark: [EndpointDetail]; incidentLinked: [EndpointDetail, string] }>();
const incidentDraft = computed(() => (props.detail ? buildEndpointIncidentDraft(props.detail, props.pagePath) : null));

const tab = ref<'info' | 'logs' | 'hotfix' | 'history'>('info');
const tabItems = computed(() => [
  { label: '基本資訊', value: 'info', icon: 'monitor' },
  { label: '安裝紀錄', value: 'logs', icon: 'history', count: props.detail?.logs.length },
  { label: '已安裝更新', value: 'hotfix', icon: 'package', count: props.detail?.hotfixes.length },
  { label: '標記紀錄', value: 'history', icon: 'check-square', count: props.detail?.history.length },
]);

const logCat = ref<'os' | 'all'>('os');
const logs = computed(() => (props.detail?.logs ?? []).filter((l) => logCat.value === 'all' || l.category === 'os-quality' || l.category === 'os-feature'));
const RESULT_TONE: Record<string, string> = { Succeeded: 'success', Failed: 'danger', Aborted: 'warning', InProgress: 'info' };
const RESULT_LABEL: Record<string, string> = { Succeeded: '成功', Failed: '失敗', Aborted: '中止', InProgress: '進行中' };
const catLabel = (c: UpdateCategory) => CATEGORY_LABEL[c] ?? c;
const fmtDay = (v: string | null) => (v && /^\d{8}$/.test(v) ? `${v.slice(0, 4)}-${v.slice(4, 6)}-${v.slice(6, 8)}` : (v ?? '—'));
const diskPct = (d: { totalMb: number | null; freeMb: number | null }) => (d.totalMb && d.freeMb !== null ? Math.round(((d.totalMb - d.freeMb) / d.totalMb) * 100) : null);
const knownIssuesByKb = computed(() => {
  const m = new Map<string, MatchedKnownIssueRef[]>();
  for (const ki of props.detail?.knownIssues ?? []) {
    for (const kb of ki.kbs) {
      const list = m.get(kb);
      if (list) list.push(ki);
      else m.set(kb, [ki]);
    }
  }
  return m;
});
function issuesForText(text: string | null): MatchedKnownIssueRef[] {
  const kbs = extractKbs(text);
  const seen = new Set<string>();
  const out: MatchedKnownIssueRef[] = [];
  for (const kb of kbs) {
    for (const ki of knownIssuesByKb.value.get(kb) ?? []) {
      if (seen.has(ki.id)) continue;
      seen.add(ki.id);
      out.push(ki);
    }
  }
  return out;
}
</script>

<template>
  <GDrawer v-model="open" :title="detail?.computerName ?? '電腦明細'" width="760px">
    <template #actions>
      <MarkButton
        v-if="detail && incidentDraft"
        :draft="incidentDraft"
        label="建立 / 加到事件單"
        variant="secondary"
        @marked="(id) => detail && emit('incidentLinked', detail, id)"
      />
      <GButton v-if="detail && canMark" size="sm" variant="primary" icon="check-square" @click="emit('mark', detail)">標記</GButton>
    </template>
    <div v-if="loading" class="pad faint">載入中…</div>
    <GAlert v-else-if="error" tone="danger">{{ describeError(error) }}</GAlert>
    <div v-else-if="detail" class="stack">
      <div class="head">
        <GBadge :tone="STATUS_META[detail.status].tone">{{ STATUS_META[detail.status].label }}</GBadge>
        <GBadge v-if="detail.esuLikely" tone="info">可能已購 ESU</GBadge>
        <GBadge v-if="detail.agent.stale" tone="warning">Agent 逾期未回報</GBadge>
        <GBadge v-if="detail.knownIssues?.length" tone="danger">命中 {{ detail.knownIssues.length }} 項微軟已知問題</GBadge>
        <GBadge v-if="detail.mark" :tone="MARK_META[detail.mark.kind].tone" icon="check-square">
          {{ MARK_META[detail.mark.kind].label }}{{ detail.mark.expired ? '(已過期)' : '' }}
        </GBadge>
        <RouterLink
          v-if="detail.mark?.incidentId"
          :to="{ path: '/ops/incidents', query: { id: detail.mark.incidentId } }"
          class="inc-link mono"
          @click="open = false"
        >
          {{ detail.mark.incidentId }}
        </RouterLink>
        <span class="faint xs">{{ STATUS_META[detail.status].hint }}</span>
      </div>
      <GAlert v-if="detail.mark?.note" tone="neutral" icon="message">{{ detail.mark.note }} — {{ detail.mark.by }} · {{ fmtTime(detail.mark.at) }}{{ detail.mark.until ? ` · 有效到 ${detail.mark.until}` : '' }}</GAlert>

      <GTabs v-model="tab" :items="tabItems" />

      <template v-if="tab === 'info'">
        <dl class="kv">
          <dt>使用者</dt>
          <dd>{{ detail.user.name ? `${detail.user.name}(${detail.user.employeeId})` : (detail.user.account ?? '—') }} <span v-if="detail.user.department" class="faint">· {{ detail.user.department }}</span></dd>
          <dt>IP / MAC</dt>
          <dd class="mono">{{ detail.ip ?? '—' }} / {{ detail.mac ?? '—' }}</dd>
          <dt>網域</dt>
          <dd>{{ detail.domain ?? '—' }}</dd>
          <dt>作業系統</dt>
          <dd>{{ detail.os.product }} {{ detail.os.version ?? '' }} <span class="mono faint">({{ detail.os.buildText ?? '—' }})</span></dd>
          <dt>支援期限</dt>
          <dd>
            {{ detail.os.supportEnd ?? '—' }}<span v-if="detail.os.estimated" class="faint">(推估)</span>
            <span v-if="detail.daysToEnd !== null" class="faint"> · {{ detail.daysToEnd < 0 ? `已過期 ${-detail.daysToEnd} 天` : `剩 ${detail.daysToEnd} 天` }}</span>
            <span v-if="detail.os.esuEnd" class="faint"> · ESU 可延到 {{ detail.os.esuEnd }}</span>
          </dd>
          <dt>最後 OS 更新</dt>
          <dd>{{ detail.lastOsUpdate ?? '沒有紀錄' }}<span v-if="detail.daysSinceUpdate !== null" class="faint">({{ detail.daysSinceUpdate }} 天前)</span></dd>
          <dt>近期 OS 更新失敗</dt>
          <dd>
            <template v-if="detail.osFailed">{{ detail.osFailed }} 次<ul class="fail"><li v-for="t in detail.failedTitles" :key="t">{{ t }}</li></ul></template>
            <template v-else>無</template>
          </dd>
          <dt>Agent</dt>
          <dd>
            {{ detail.agent.online === null ? '—' : detail.agent.online ? '線上' : '離線' }} · 最後回報 {{ fmtTime(detail.agent.lastCheckAt) }} · 版本 {{ detail.agent.version ?? '—' }}
            <GBadge v-if="detail.agent.outdated === true" tone="warning" class="ml">舊版</GBadge>
          </dd>
          <dt>政策</dt>
          <dd>
            {{ detail.agent.policy ?? '—' }}
            <GBadge v-if="detail.agent.noPolicy" tone="warning" class="ml">沒套政策</GBadge>
          </dd>
          <dt v-if="detail.antivirus">防毒軟體</dt>
          <dd v-if="detail.antivirus">
            <GBadge :tone="AV_META[detail.antivirus.status].tone">
              {{ detail.antivirus.status === 'nonstandard' && detail.antivirus.hasDefender ? 'Windows Defender(非標準)' : AV_META[detail.antivirus.status].label }}
            </GBadge>
            <span v-if="detail.antivirus.items.length" class="faint ml">
              {{ detail.antivirus.items.map((a) => `${a.name}${a.version ? ` ${a.version}` : ''}`).join(' / ') }}
            </span>
          </dd>
          <dt v-if="detail.health">硬體健康</dt>
          <dd v-if="detail.health">
            <GBadge v-if="detail.health.diskLow" tone="danger" class="ml">硬碟快滿({{ detail.health.sysDiskFreePct }}%)</GBadge>
            <GBadge v-if="detail.health.memoryLow" tone="warning" class="ml">記憶體不足({{ fmtMb(detail.hardware.memoryMb) }})</GBadge>
            <GBadge v-if="detail.health.ssdLow" tone="warning" class="ml">SSD 健康度低({{ detail.health.minSsdHealth }}%)</GBadge>
            <span v-if="!detail.health.diskLow && !detail.health.memoryLow && !detail.health.ssdLow" class="faint">
              正常{{ detail.health.sysDiskFreePct !== null ? ` · 系統碟剩餘 ${detail.health.sysDiskFreePct}%` : '' }}{{ detail.health.minSsdHealth !== null ? ` · SSD ${detail.health.minSsdHealth}%` : '' }}
            </span>
          </dd>
          <dt v-if="detail.paTraffic && detail.paTraffic.status !== 'none'">PA 近 24h 流量</dt>
          <dd v-if="detail.paTraffic && detail.paTraffic.status !== 'none'">
            <template v-if="detail.paTraffic.status === 'hit'">
              <GBadge tone="danger">離線但有流量(需確認)</GBadge>
              <span class="ml">{{ detail.paTraffic.sessions }} 次連線 · {{ fmtBytes(detail.paTraffic.bytes) }} · 最後出現（小時） {{ fmtTime(detail.paTraffic.lastSeenAt) }}</span>
              <RouterLink v-if="detail.ip" :to="{ path: '/firewall/search', query: paLast24hQuery(detail.ip) }" class="inc-link ml" @click="open = false">查 PA 明細</RouterLink>
            </template>
            <template v-else-if="detail.paTraffic.status === 'ip-reassigned'">
              <GBadge tone="neutral">IP 可能已改配</GBadge>
              <span class="faint ml">同 IP 近 24h 已出現在另一台正常電腦，不計為離線異常</span>
            </template>
            <span v-else class="faint">無法判斷（PA 流量資料暫時不可用）</span>
          </dd>
          <dt>完整盤點</dt>
          <dd>{{ fmtTime(detail.inventory.auditAt) }}<span v-if="detail.inventory.stale" class="warn">(逾 30 天,組建可能比實際舊)</span> · 首次納管 {{ fmtTime(detail.inventory.firstSeenAt) }}</dd>
          <dt>最後開機</dt>
          <dd>
            {{ fmtTime(detail.lastBootAt) }}
            <template v-if="detail.lifecycle">
              <span v-if="detail.lifecycle.uptimeDays !== null" class="faint ml">(已開機 {{ detail.lifecycle.uptimeDays }} 天)</span>
              <span v-else class="faint ml">(無法判斷)</span>
              <GBadge v-if="detail.lifecycle.longUptime" tone="warning" class="ml">久未重開機</GBadge>
              <span class="faint xs ml">（Windows 快速啟動可能使上次開機時間較實際早）</span>
            </template>
          </dd>
          <dt v-if="detail.lifecycle">機齡</dt>
          <dd v-if="detail.lifecycle">
            <template v-if="detail.lifecycle.machineAgeYears !== null">
              <span>{{ detail.lifecycle.machineAgeYears }} 年</span>
              <span class="faint ml">BIOS {{ detail.lifecycle.biosDate }}(以 BIOS 日期推估)</span>
              <GBadge v-if="detail.lifecycle.replaceAge" tone="warning" class="ml">汰換評估</GBadge>
            </template>
            <span v-else class="faint">無法判斷(以 BIOS 日期推估)</span>
          </dd>
          <dt>硬體</dt>
          <dd>{{ detail.hardware.manufacturer ?? '' }} {{ detail.hardware.model ?? '' }} <span class="mono faint">SN {{ detail.hardware.serialNumber ?? '—' }}</span></dd>
          <dt>CPU / 記憶體</dt>
          <dd>{{ detail.hardware.cpu ?? '—' }}({{ detail.hardware.cores ?? '?' }} 核)· {{ fmtMb(detail.hardware.memoryMb) }}</dd>
        </dl>
        <h4 class="sub">磁碟</h4>
        <table class="mini">
          <thead><tr><th>磁碟機</th><th>類型</th><th>檔案系統</th><th class="r">總量</th><th class="r">剩餘</th><th class="r">使用率</th></tr></thead>
          <tbody>
            <tr v-for="d in detail.disks" :key="d.drive">
              <td class="mono">{{ d.drive }}<GBadge v-if="d.system" tone="neutral" class="ml">系統</GBadge></td>
              <td>{{ d.type ?? '—' }}</td>
              <td>{{ d.fileSystem ?? '—' }}</td>
              <td class="r">{{ fmtMb(d.totalMb) }}</td>
              <td class="r">{{ fmtMb(d.freeMb) }}</td>
              <td class="r" :class="{ warn: (diskPct(d) ?? 0) >= 90 }">{{ diskPct(d) === null ? '—' : `${diskPct(d)}%` }}</td>
            </tr>
            <tr v-if="!detail.disks.length"><td colspan="6" class="faint">沒有資料</td></tr>
          </tbody>
        </table>
      </template>

      <template v-else-if="tab === 'logs'">
        <GSegmented v-model="logCat" :options="[{ label: '只看 OS 更新', value: 'os' }, { label: '全部', value: 'all' }]" size="sm" />
        <table class="mini">
          <thead><tr><th>安裝時間</th><th>結果</th><th>分類</th><th>更新</th></tr></thead>
          <tbody>
            <tr v-for="(l, i) in logs" :key="i">
              <td class="mono nowrap">{{ l.installDate ?? '—' }}</td>
              <td><GBadge :tone="RESULT_TONE[l.result ?? ''] ?? 'neutral'">{{ RESULT_LABEL[l.result ?? ''] ?? l.result ?? '—' }}</GBadge></td>
              <td class="nowrap">{{ catLabel(l.category) }}</td>
              <td>
                <div>{{ l.title ?? '—' }}</div>
                <div v-for="ki in issuesForText(l.title)" :key="ki.id" class="ki-note">
                  <GBadge :tone="KNOWN_ISSUE_STATUS_META[ki.status].tone">有已知問題({{ KNOWN_ISSUE_STATUS_META[ki.status].label }})</GBadge>
                  <a v-if="safeMsUrl(ki.sourceUrl)" :href="safeMsUrl(ki.sourceUrl)!" target="_blank" rel="noopener noreferrer" class="inc-link ml">{{ ki.title }}</a>
                  <span v-else class="faint ml">{{ ki.title }}</span>
                </div>
              </td>
            </tr>
            <tr v-if="!logs.length"><td colspan="4" class="faint">沒有紀錄</td></tr>
          </tbody>
        </table>
      </template>

      <template v-else-if="tab === 'hotfix'">
        <table class="mini">
          <thead><tr><th>安裝日</th><th>產品</th><th>更新</th></tr></thead>
          <tbody>
            <tr v-for="(h, i) in detail.hotfixes" :key="i">
              <td class="mono nowrap">{{ fmtDay(h.installOn) }}</td>
              <td>{{ h.product ?? '—' }}</td>
              <td>
                <div>{{ h.hotfix ?? '—' }}</div>
                <div v-for="ki in issuesForText(h.hotfix)" :key="ki.id" class="ki-note">
                  <GBadge :tone="KNOWN_ISSUE_STATUS_META[ki.status].tone">有已知問題({{ KNOWN_ISSUE_STATUS_META[ki.status].label }})</GBadge>
                  <a v-if="safeMsUrl(ki.sourceUrl)" :href="safeMsUrl(ki.sourceUrl)!" target="_blank" rel="noopener noreferrer" class="inc-link ml">{{ ki.title }}</a>
                  <span v-else class="faint ml">{{ ki.title }}</span>
                </div>
              </td>
            </tr>
            <tr v-if="!detail.hotfixes.length"><td colspan="3" class="faint">沒有資料</td></tr>
          </tbody>
        </table>
      </template>

      <template v-else>
        <table class="mini">
          <thead><tr><th>時間</th><th>動作</th><th>標記</th><th>事件單</th><th>備註</th><th>人員</th></tr></thead>
          <tbody>
            <tr v-for="(h, i) in detail.history" :key="i">
              <td class="mono nowrap">{{ fmtTime(h.at) }}</td>
              <td>{{ h.action === 'set' ? '標記' : '取消' }}</td>
              <td>{{ h.kind ? MARK_META[h.kind].label : '—' }}{{ h.until ? `(到 ${h.until})` : '' }}</td>
              <td class="mono nowrap">
                <RouterLink
                  v-if="h.incidentId"
                  :to="{ path: '/ops/incidents', query: { id: h.incidentId } }"
                  class="inc-link"
                  @click="open = false"
                >
                  {{ h.incidentId }}
                </RouterLink>
                <span v-else class="faint">—</span>
              </td>
              <td>{{ h.note || '—' }}</td>
              <td class="nowrap">{{ h.by }}</td>
            </tr>
            <tr v-if="!detail.history.length"><td colspan="6" class="faint">沒有紀錄</td></tr>
          </tbody>
        </table>
      </template>
    </div>
  </GDrawer>
</template>

<style scoped>
.stack {
  display: flex;
  flex-direction: column;
  gap: 12px;
}
.pad {
  padding: 24px;
}
.head {
  display: flex;
  gap: 6px;
  flex-wrap: wrap;
  align-items: center;
}
.kv {
  display: grid;
  grid-template-columns: 120px 1fr;
  gap: 6px 12px;
  margin: 0;
  font-size: 13px;
}
.kv dt {
  color: var(--text-3);
}
.kv dd {
  margin: 0;
}
.sub {
  margin: 8px 0 0;
  font-size: 13px;
}
.mini {
  width: 100%;
  border-collapse: collapse;
  font-size: 12.5px;
}
.mini th,
.mini td {
  padding: 6px 8px;
  border-bottom: 1px solid var(--border, rgba(128, 128, 128, 0.2));
  text-align: left;
  vertical-align: top;
}
.mini th {
  color: var(--text-3);
  font-weight: 500;
}
.r {
  text-align: right !important;
}
.nowrap {
  white-space: nowrap;
}
.ml {
  margin-left: 6px;
}
.warn {
  color: var(--c-warning);
}
.fail {
  margin: 4px 0 0;
  padding-left: 18px;
  color: var(--text-2);
}
.inc-link {
  color: var(--c-primary);
  font-size: 12px;
  font-weight: 600;
  text-decoration: none;
}
.inc-link:hover {
  text-decoration: underline;
}
.ki-note {
  margin-top: 4px;
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 4px;
}
</style>
