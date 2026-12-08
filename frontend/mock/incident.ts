/**
 * 事件處理紀錄假 API(IR-2;只在 dev MOCK=admin|viewer 啟用,不進建置輸出)。
 * 獨立於 test/ 之外,符合 .dockerignore / ci-web-build-context.sh 規範。
 */
import type { MockCtx } from './types.ts';

interface MockEntry {
  id: number;
  at: string;
  by: { emp: string; name: string };
  type: string;
  text: string | null;
  meta: Record<string, unknown> | null;
}

interface MockEvidence {
  id: number;
  source: string;
  kind: string;
  eventFrom: string | null;
  eventTo: string | null;
  summary: string;
  data: Record<string, unknown>;
  link: string | null;
  capturedAt: string;
  capturedBy: { emp: string; name: string };
}

interface MockIncident {
  id: string;
  title: string;
  severity: string;
  category: string;
  status: string;
  sources: string[];
  keys: { type: string; value: string }[];
  occurredFrom: string | null;
  occurredTo: string | null;
  assignee: { emp: string; name: string } | null;
  openedAt: string;
  openedBy: { emp: string; name: string };
  resolvedAt: string | null;
  resolution: string | null;
  rootCause: string | null;
  updatedAt: string;
  updatedByEmp: string;
  version: string;
  evidence: MockEvidence[];
  entries: MockEntry[];
}

let seq = 2;
let ver = 10;
let evSeq = 10;
let enSeq = 10;
const nextVer = () => (ver++).toString(16).padStart(16, '0');

const STORE: MockIncident[] = [
  {
    id: 'INC-2026-0002',
    title: '203.0.113.5 外部掃描與 AD 密碼噴灑',
    severity: 'high',
    category: 'bruteforce',
    status: 'investigating',
    sources: ['ad', 'pa'],
    keys: [
      { type: 'ip', value: '203.0.113.5' },
      { type: 'account', value: 'S112009' },
    ],
    occurredFrom: '2026-12-03T01:10:00.000Z',
    occurredTo: '2026-12-03T03:40:00.000Z',
    assignee: { emp: 'T000001', name: '測試人員' },
    openedAt: '2026-12-03T02:00:00.000Z',
    openedBy: { emp: 'T000001', name: '測試人員' },
    resolvedAt: null,
    resolution: null,
    rootCause: null,
    updatedAt: '2026-12-03T04:00:00.000Z',
    updatedByEmp: 'T000001',
    version: '0000000000000002',
    evidence: [
      {
        id: 1,
        source: 'pa',
        kind: 'ip',
        eventFrom: '2026-12-03T01:10:00.000Z',
        eventTo: '2026-12-03T02:00:00.000Z',
        summary: '外部 IP 203.0.113.5 掃描多個連接埠(520 次)',
        data: { ip: '203.0.113.5', count: 520, action: 'deny' },
        link: '/firewall/search?ip=203.0.113.5',
        capturedAt: '2026-12-03T02:00:00.000Z',
        capturedBy: { emp: 'T000001', name: '測試人員' },
      },
      {
        id: 2,
        source: 'ad',
        kind: 'account',
        eventFrom: '2026-12-03T02:30:00.000Z',
        eventTo: '2026-12-03T03:40:00.000Z',
        summary: '同來源 IP 對 12 個帳號嘗試登入失敗',
        data: { srcIp: '203.0.113.5', account: 'S112009', failureCount: 38, dc: 'GSMC-DC1' },
        link: '/ad/search?ip=203.0.113.5',
        capturedAt: '2026-12-03T03:45:00.000Z',
        capturedBy: { emp: 'T000001', name: '測試人員' },
      },
    ],
    entries: [
      { id: 1, at: '2026-12-03T02:00:00.000Z', by: { emp: 'T000001', name: '測試人員' }, type: 'status', text: '建立事件單', meta: { to: 'open' } },
      { id: 2, at: '2026-12-03T02:15:00.000Z', by: { emp: 'T000001', name: '測試人員' }, type: 'action', text: '已於 PA 確認封鎖規則命中,持續觀察 AD 登入失敗', meta: null },
      { id: 3, at: '2026-12-03T03:45:00.000Z', by: { emp: 'T000001', name: '測試人員' }, type: 'evidence', text: '新增 AD 證據:同來源 IP 對 12 個帳號嘗試登入失敗', meta: null },
    ],
  },
  {
    id: 'INC-2026-0001',
    title: '高危威脅特徵碼觸發(已解決)',
    severity: 'critical',
    category: 'threat',
    status: 'resolved',
    sources: ['pa'],
    keys: [{ type: 'threat', value: 'HTTP SQL Injection Attempt' }],
    occurredFrom: '2026-12-01T06:00:00.000Z',
    occurredTo: '2026-12-01T06:20:00.000Z',
    assignee: { emp: 'T000001', name: '測試人員' },
    openedAt: '2026-12-01T06:30:00.000Z',
    openedBy: { emp: 'T000001', name: '測試人員' },
    resolvedAt: '2026-12-01T09:00:00.000Z',
    resolution: '確認已由 IPS 阻擋並封鎖來源',
    rootCause: 'external-attack',
    updatedAt: '2026-12-01T09:00:00.000Z',
    updatedByEmp: 'T000001',
    version: '0000000000000001',
    evidence: [],
    entries: [
      { id: 4, at: '2026-12-01T06:30:00.000Z', by: { emp: 'T000001', name: '測試人員' }, type: 'status', text: '建立事件單', meta: { to: 'open' } },
      { id: 5, at: '2026-12-01T09:00:00.000Z', by: { emp: 'T000001', name: '測試人員' }, type: 'status', text: '確認已由 IPS 阻擋並封鎖來源', meta: { to: 'resolved' } },
    ],
  },
];

export function handleIncident(ctx: MockCtx): boolean {
  if (!ctx.path.startsWith('/api/netops/incidents')) return false;
  const sub = ctx.path.slice('/api/netops/incidents'.length);
  const [emp = 'T000001', name = '測試人員'] = ctx.user.split(' ');
  const actor = { emp, name };

  if (ctx.method === 'GET' && sub === '') {
    if (!ctx.need('netops.incident.read')) return true;
    const status = ctx.url.searchParams.get('status') ?? '';
    const severity = ctx.url.searchParams.get('severity') ?? '';
    const category = ctx.url.searchParams.get('category') ?? '';
    const source = ctx.url.searchParams.get('source') ?? '';
    const q = (ctx.url.searchParams.get('q') ?? '').trim().toLowerCase();
    const fromStr = ctx.url.searchParams.get('from');
    const toStr = ctx.url.searchParams.get('to');
    const fromMs = fromStr ? Date.parse(fromStr) : NaN;
    const toMs = toStr ? Date.parse(toStr) : NaN;
    let list = STORE.slice();
    if (status) list = list.filter((i) => i.status === status);
    if (severity) list = list.filter((i) => i.severity === severity);
    if (category) list = list.filter((i) => i.category === category);
    if (source) list = list.filter((i) => i.sources.includes(source));
    if (q) list = list.filter((i) => i.title.toLowerCase().includes(q) || i.id.toLowerCase().includes(q));
    if (Number.isFinite(fromMs)) {
      list = list.filter((i) => !i.resolvedAt || Date.parse(i.resolvedAt) >= fromMs);
    }
    if (Number.isFinite(toMs)) {
      list = list.filter((i) => Date.parse(i.openedAt) <= toMs);
    }
    const page = Math.max(1, Number(ctx.url.searchParams.get('page') ?? 1));
    const pageSize = Math.min(100, Math.max(1, Number(ctx.url.searchParams.get('pageSize') ?? 20)));
    ctx.send(200, { items: list.slice((page - 1) * pageSize, page * pageSize), total: list.length, page, pageSize });
    return true;
  }

  if (ctx.method === 'GET' && sub === '/timeline') {
    if (!ctx.need('netops.incident.read')) return true;
    const status = ctx.url.searchParams.get('status') ?? '';
    const severity = ctx.url.searchParams.get('severity') ?? '';
    const category = ctx.url.searchParams.get('category') ?? '';
    const source = ctx.url.searchParams.get('source') ?? '';
    const q = (ctx.url.searchParams.get('q') ?? '').trim().toLowerCase();
    const fromMs = Date.parse(ctx.url.searchParams.get('from') ?? '');
    const toMs = Date.parse(ctx.url.searchParams.get('to') ?? '');
    let list = STORE.slice();
    if (status) list = list.filter((i) => i.status === status);
    if (severity) list = list.filter((i) => i.severity === severity);
    if (category) list = list.filter((i) => i.category === category);
    if (source) list = list.filter((i) => i.sources.includes(source));
    if (q) list = list.filter((i) => i.title.toLowerCase().includes(q) || i.id.toLowerCase().includes(q));
    if (Number.isFinite(fromMs) && Number.isFinite(toMs)) {
      list = list.filter((i) => {
        const start = Math.min(Date.parse(i.openedAt), i.occurredFrom ? Date.parse(i.occurredFrom) : Infinity);
        const end = i.resolvedAt ? Date.parse(i.resolvedAt) : Date.now();
        return start <= toMs && end >= fromMs;
      });
    }
    const items = list.slice(0, 500).map((i) => ({
      id: i.id,
      title: i.title,
      severity: i.severity,
      category: i.category,
      status: i.status,
      sources: i.sources,
      occurredFrom: i.occurredFrom,
      occurredTo: i.occurredTo,
      openedAt: i.openedAt,
      resolvedAt: i.resolvedAt,
      entries: i.entries.map((e) => ({
        at: e.at,
        by: e.by,
        type: e.type,
        textPreview: (e.text ?? '').slice(0, 50),
      })),
    }));
    ctx.send(200, { items, truncated: list.length > 500 });
    return true;
  }

  if (ctx.method === 'GET' && sub === '/calendar') {
    if (!ctx.need('netops.incident.read')) return true;
    const month = ctx.url.searchParams.get('month') ?? '2026-12';
    const match = /^(\d{4})-(\d{2})$/.exec(month);
    const y = match ? Number(match[1]) : 2026;
    const m = match ? Number(match[2]) : 12;
    const daysInMonth = new Date(Date.UTC(y, m, 0)).getUTCDate();
    const sevRank: Record<string, number> = { critical: 4, high: 3, medium: 2, low: 1 };
    const days = [];
    for (let d = 1; d <= daysInMonth; d++) {
      const dayStr = `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
      const startMs = Date.UTC(y, m - 1, d, 0, 0, 0) - 8 * 3_600_000;
      const endMs = startMs + 86_400_000 - 1;
      let opened = 0;
      let resolved = 0;
      let active = 0;
      let maxSeverity: string | null = null;
      for (const inc of STORE) {
        const op = Date.parse(inc.openedAt);
        const rs = inc.resolvedAt ? Date.parse(inc.resolvedAt) : null;
        if (op >= startMs && op <= endMs) opened++;
        if (rs !== null && rs >= startMs && rs <= endMs) resolved++;
        if (op <= endMs && (rs === null || rs >= startMs)) {
          active++;
          if (!maxSeverity || (sevRank[inc.severity] ?? 0) > (sevRank[maxSeverity] ?? 0)) {
            maxSeverity = inc.severity;
          }
        }
      }
      // 模擬部分日期有每日統計威脅量,其餘為 null(畫面須標示「無資料」而非 0)
      const threatCount = d <= 4 ? [142, 310, 580, 95][d - 1]! : null;
      days.push({ day: dayStr, opened, resolved, active, maxSeverity, threatCount });
    }
    ctx.send(200, { month, days });
    return true;
  }

  if (ctx.method === 'GET' && sub === '/stats') {
    if (!ctx.need('netops.incident.read')) return true;
    ctx.send(200, {
      opened: STORE.length,
      resolved: STORE.filter((i) => i.status === 'resolved').length,
      open: STORE.filter((i) => i.status === 'open').length,
      investigating: STORE.filter((i) => i.status === 'investigating').length,
      falsePositive: STORE.filter((i) => i.status === 'false-positive').length,
      avgResolveMinutes: 150,
      byCategory: {},
      bySeverity: {},
      bySource: {},
    });
    return true;
  }

  if (ctx.method === 'GET' && sub === '/open-by-key') {
    if (!ctx.need('netops.incident.read')) return true;
    const type = ctx.url.searchParams.get('type') ?? '';
    const value = (ctx.url.searchParams.get('value') ?? '').toLowerCase();
    const items = STORE.filter((i) => (i.status === 'open' || i.status === 'investigating') && i.keys.some((k) => k.type === type && k.value.toLowerCase() === value));
    ctx.send(200, { items });
    return true;
  }

  if (ctx.method === 'POST' && sub === '') {
    if (!ctx.need('netops.incident.write')) return true;
    const b = (ctx.body ?? {}) as Record<string, unknown>;
    const now = new Date().toISOString();
    seq++;
    const rawEvidence = Array.isArray(b.evidence) ? (b.evidence as Record<string, unknown>[]) : [];
    const evidence: MockEvidence[] = rawEvidence.map((ev) => ({
      id: ++evSeq,
      source: String(ev.source ?? 'pa'),
      kind: String(ev.kind ?? 'log'),
      eventFrom: (ev.eventFrom as string | null) ?? null,
      eventTo: (ev.eventTo as string | null) ?? null,
      summary: String(ev.summary ?? ''),
      data: (ev.data as Record<string, unknown>) ?? {},
      link: (ev.link as string | null) ?? null,
      capturedAt: now,
      capturedBy: actor,
    }));
    const sources = [...new Set(evidence.map((e) => e.source))].sort();
    const keys: { type: string; value: string }[] = Array.isArray(b.keys) ? (b.keys as { type: string; value: string }[]).slice() : [];
    for (const ev of evidence) {
      if (ev.source === 'endpoint') {
        if (typeof ev.data.serial === 'string' && ev.data.serial) keys.push({ type: 'serial', value: ev.data.serial });
        if (typeof ev.data.computerName === 'string' && ev.data.computerName) keys.push({ type: 'host', value: ev.data.computerName });
      }
    }
    const rec: MockIncident = {
      id: `INC-2026-${String(seq).padStart(4, '0')}`,
      title: String(b.title ?? ''),
      severity: String(b.severity ?? 'medium'),
      category: String(b.category ?? 'other'),
      status: 'open',
      sources,
      keys,
      occurredFrom: (b.occurredFrom as string | null) ?? null,
      occurredTo: (b.occurredTo as string | null) ?? null,
      assignee: (b.assignee as { emp: string; name: string } | null) ?? null,
      openedAt: now,
      openedBy: actor,
      resolvedAt: null,
      resolution: null,
      rootCause: null,
      updatedAt: now,
      updatedByEmp: actor.emp,
      version: nextVer(),
      evidence,
      entries: [
        { id: ++enSeq, at: now, by: actor, type: 'status', text: '建立事件單', meta: { to: 'open' } },
        ...(b.note ? [{ id: ++enSeq, at: now, by: actor, type: 'note', text: String(b.note), meta: null }] : []),
      ],
    };
    STORE.unshift(rec);
    ctx.send(201, rec);
    return true;
  }

  const m = /^\/([^/]+)(\/entries|\/evidence)?$/.exec(sub);
  if (!m) return false;
  const code = decodeURIComponent(m[1]!);
  const tail = m[2] ?? '';
  const target = STORE.find((i) => i.id === code);

  if (ctx.method === 'GET' && !tail) {
    if (!ctx.need('netops.incident.read')) return true;
    if (!target) return ctx.fail(404, 'NETOPS_INCIDENT_NOT_FOUND', `找不到事件單:${code}`), true;
    ctx.send(200, { ...target, retentionDays: { paTraffic: 30, paThreat: 90, ad: 90 } });
    return true;
  }

  if (ctx.method === 'PATCH' && !tail) {
    if (!ctx.need('netops.incident.write')) return true;
    if (!target) return ctx.fail(404, 'NETOPS_INCIDENT_NOT_FOUND', `找不到事件單:${code}`), true;
    const b = (ctx.body ?? {}) as Record<string, unknown>;
    if (b.version !== target.version) return ctx.fail(409, 'NETOPS_INCIDENT_VERSION_CONFLICT', '事件單已被其他人修改,請重新載入'), true;
    const now = new Date().toISOString();
    if (b.title !== undefined) target.title = String(b.title);
    if (b.severity !== undefined) target.severity = String(b.severity);
    if (b.category !== undefined) target.category = String(b.category);
    if (b.status && b.status !== target.status) {
      const prev = target.status;
      target.status = String(b.status);
      if (target.status === 'resolved' || target.status === 'false-positive') {
        target.resolvedAt = now;
        target.resolution = String(b.resolution ?? '');
        target.rootCause = String(b.rootCause ?? 'false-positive');
        target.entries.push({ id: ++enSeq, at: now, by: actor, type: 'status', text: target.resolution, meta: { from: prev, to: target.status } });
      } else if (prev === 'resolved' || prev === 'false-positive') {
        target.resolvedAt = null;
        target.entries.push({ id: ++enSeq, at: now, by: actor, type: 'reopen', text: String(b.reopenReason ?? ''), meta: { from: prev, to: target.status } });
      } else {
        target.entries.push({ id: ++enSeq, at: now, by: actor, type: 'status', text: `狀態變更:${prev} → ${target.status}`, meta: { from: prev, to: target.status } });
      }
    }
    target.updatedAt = now;
    target.updatedByEmp = actor.emp;
    target.version = nextVer();
    ctx.send(200, target);
    return true;
  }

  if (ctx.method === 'POST' && tail === '/entries') {
    if (!ctx.need('netops.incident.write')) return true;
    if (!target) return ctx.fail(404, 'NETOPS_INCIDENT_NOT_FOUND', `找不到事件單:${code}`), true;
    const b = (ctx.body ?? {}) as { type: string; text: string };
    const now = new Date().toISOString();
    const entry: MockEntry = { id: ++enSeq, at: now, by: actor, type: b.type, text: b.text, meta: null };
    target.entries.push(entry);
    if (b.type === 'action' && target.status === 'open') {
      target.status = 'investigating';
      target.entries.push({ id: ++enSeq, at: now, by: actor, type: 'status', text: '第一筆處置紀錄自動轉為處理中', meta: { from: 'open', to: 'investigating' } });
    }
    target.updatedAt = now;
    target.version = nextVer();
    ctx.send(201, { entry, incident: target });
    return true;
  }

  if (ctx.method === 'POST' && tail === '/evidence') {
    if (!ctx.need('netops.incident.write')) return true;
    if (!target) return ctx.fail(404, 'NETOPS_INCIDENT_NOT_FOUND', `找不到事件單:${code}`), true;
    const b = (ctx.body ?? {}) as Record<string, unknown>;
    const now = new Date().toISOString();
    const ev: MockEvidence = {
      id: ++evSeq,
      source: String(b.source ?? 'pa'),
      kind: String(b.kind ?? 'log'),
      eventFrom: (b.eventFrom as string | null) ?? null,
      eventTo: (b.eventTo as string | null) ?? null,
      summary: String(b.summary ?? ''),
      data: (b.data as Record<string, unknown>) ?? {},
      link: (b.link as string | null) ?? null,
      capturedAt: now,
      capturedBy: actor,
    };
    target.evidence.push(ev);
    if (!target.sources.includes(ev.source)) target.sources.push(ev.source);
    if (ev.source === 'endpoint') {
      if (typeof ev.data.serial === 'string' && ev.data.serial && !target.keys.some((k) => k.type === 'serial' && k.value === ev.data.serial)) {
        target.keys.push({ type: 'serial', value: ev.data.serial });
      }
      if (typeof ev.data.computerName === 'string' && ev.data.computerName && !target.keys.some((k) => k.type === 'host' && k.value === ev.data.computerName)) {
        target.keys.push({ type: 'host', value: ev.data.computerName });
      }
    }
    target.entries.push({ id: ++enSeq, at: now, by: actor, type: 'evidence', text: `新增 ${ev.source.toUpperCase()} 證據:${ev.summary}`, meta: null });
    target.updatedAt = now;
    target.version = nextVer();
    ctx.send(201, { evidence: ev, incident: target });
    return true;
  }

  return false;
}
