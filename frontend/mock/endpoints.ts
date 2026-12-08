/**
 * 端點電腦 / Windows 更新合規假 API(SI-4;只在 dev MOCK=admin|viewer 啟用,不進建置輸出)。
 * 資料是固定產生的假電腦,判斷規則只做簡化版(真正的規則在 backend modules/endpoints)。
 */
import type { MockCtx } from './types.ts';

type Status = 'eol' | 'expiring' | 'behind' | 'ok' | 'unknown';
interface Mark {
  id: string;
  computerName: string;
  kind: string;
  note: string;
  until: string | null;
  incidentId: string | null;
  by: string;
  at: string;
  expired: boolean;
}

const OS = [
  { product: 'Windows 10 Pro', version: '22H2', family: 'win10', build: '19045.6456', supportEnd: '2025-10-14', esuEnd: '2028-10-10', status: 'eol' as Status },
  { product: 'Windows 11 Pro', version: '25H2', family: 'win11', build: '26200.9974', supportEnd: '2027-10-12', esuEnd: null, status: 'ok' as Status },
  { product: 'Windows 11 Pro', version: '25H2', family: 'win11', build: '26200.8875', supportEnd: '2027-10-12', esuEnd: null, status: 'behind' as Status },
  { product: 'Windows 7 Professional', version: null, family: 'legacy', build: '7601', supportEnd: '2020-01-14', esuEnd: null, status: 'eol' as Status },
  { product: 'Windows Server 2016 Standard', version: null, family: 'server', build: '14393.9612', supportEnd: '2027-01-12', esuEnd: null, status: 'expiring' as Status },
];
const DEPTS = ['資訊部', '財務部', '製造一課', '品保課', '研發部'];

const ITEMS = Array.from({ length: 64 }, (_, n) => {
  const os = OS[n % OS.length]!;
  const stale = n % 9 === 0;
  return {
    id: `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`,
    computerName: `${DEPTS[n % 5]!.slice(0, 2)}-PC${String(n + 1).padStart(3, '0')}`,
    ip: `10.10.${110 + (n % 5)}.${20 + n}`,
    mac: null,
    domain: 'gsmc.com.tw',
    user: { account: `S1${String(10000 + n)}`, employeeId: `S1${String(10000 + n)}`, name: `測試員${n + 1}`, deptCode: `D${n % 5}`, department: DEPTS[n % 5]! },
    inZone: n % 5 === 0,
    os: { family: os.family, product: os.product, version: os.version, build: Number(os.build.split('.')[0]), revision: Number(os.build.split('.')[1] ?? 0) || null, supportEnd: os.supportEnd, estimated: false, esuEnd: os.esuEnd, buildText: os.build },
    status: os.status,
    lastOsUpdate: os.status === 'ok' ? '2026-11-25' : os.status === 'behind' ? '2026-08-12' : '2025-11-11',
    daysSinceUpdate: os.status === 'ok' ? 13 : os.status === 'behind' ? 118 : 392,
    daysToEnd: os.supportEnd ? Math.round((Date.parse(os.supportEnd) - Date.parse('2026-12-08')) / 86_400_000) : null,
    osFailed: n % 7 === 0 ? 2 : 0,
    failedTitles: n % 7 === 0 ? ['2026-11 安全性修補程式 (KB5132061) (26200.9974)'] : [],
    esuLikely: n % 11 === 0 && os.status === 'eol',
    antivirus:
      n === 0
        ? { status: 'none' as const, hasDefender: false, items: [] }
        : n % 15 === 0
          ? { status: 'nonstandard' as const, hasDefender: true, items: [{ name: 'Windows Defender', version: '4.18', sort: 30, standard: false, defender: true }] }
          : { status: 'ok' as const, hasDefender: false, items: [{ name: 'Apex One Security Agent', version: '14.0', sort: 22, standard: true, defender: false }] },
    health: {
      diskLow: n % 13 === 0,
      sysDiskFreePct: n % 13 === 0 ? 6.2 : 46.7,
      sysDiskDrive: 'C:\\',
      memoryLow: n % 10 === 0,
      ssdLow: n % 17 === 0,
      minSsdHealth: n % 17 === 0 ? 65 : 96,
    },
    lifecycle: {
      uptimeDays: stale ? null : n % 8 === 0 ? 35 : 3,
      longUptime: !stale && n % 8 === 0,
      biosDate: n % 9 === 0 ? '2020-03-15' : '2024-06-01',
      machineAgeYears: n % 9 === 0 ? 6.7 : 2.5,
      replaceAge: n % 9 === 0,
    },
    paTraffic:
      stale && n === 9
        ? { status: 'hit' as const, sessions: 420, bytes: 38_400_000, lastSeenAt: '2026-12-08T01:00:00Z' }
        : { status: 'none' as const, sessions: 0, bytes: 0, lastSeenAt: null },
    agent: {
      online: !stale,
      lastCheckAt: stale ? '2026-09-30T08:00:00+08:00' : '2026-12-08T08:15:00+08:00',
      stale,
      version: n % 4 === 0 ? '10.1(10.1.24.1016_20241016)' : '10.1(10.1.26.0508_20260720)',
      outdated: n % 4 === 0,
      policy: n % 6 === 0 ? '_policy_unassigned' : '預設全集團USB RO Wifi Deny',
      policyApplySwitch: 'Y',
      noPolicy: n % 6 === 0,
    },
    inventory: { auditAt: n % 3 === 0 ? '2026-10-28T12:00:36+08:00' : '2026-12-07T12:01:23+08:00', stale: n % 3 === 0, firstSeenAt: '2024-11-18T09:29:16+08:00' },
    hardware: { cpu: 'Intel(R) Core(TM) i5-11400 @ 2.60GHz', cores: 6, memoryMb: n % 10 === 0 ? 3968 : 15986, diskMb: 487701, diskFreeMb: n % 13 === 0 ? 30000 : 227934, manufacturer: 'ASUSTeK COMPUTER INC.', model: 'EXPERTBOOK B1403', serialNumber: `SN${n}` },
    lastBootAt: '2026-12-07T08:34:38+08:00',
    knownIssues:
      n % 7 === 0
        ? [
            {
              id: 'ms-5112msg',
              title: 'Windows might not start on devices with old versions of the PxHlpa64.sys driver',
              status: 'confirmed' as const,
              kbs: ['KB5132061'],
              sourceUrl: 'https://learn.microsoft.com/en-us/windows/release-health/status-windows-11-24h2#5112msgdesc',
            },
          ]
        : [],
  };
});
const MARKS = new Map<string, Mark>();
const HISTORY: { id: string; computerName: string; action: 'set' | 'clear'; kind: string | null; note: string; until: string | null; incidentId: string | null; by: string; at: string }[] = [];

const withMark = () => ITEMS.map((i) => ({ ...i, mark: MARKS.get(i.id) ?? null }));
const ORDER: Record<Status, number> = { eol: 0, expiring: 1, behind: 2, unknown: 3, ok: 4 };

function filtered(sp: URLSearchParams) {
  const st = sp.get('status') ?? '';
  const fam = sp.get('family') ?? '';
  const product = sp.get('product') ?? '';
  const version = sp.get('version') ?? '';
  const zone = sp.get('zone') ?? '';
  const av = sp.get('av') ?? '';
  const hw = sp.get('hw') ?? '';
  const lifecycle = sp.get('lifecycle') ?? '';
  const agentHealth = sp.get('agentHealth') ?? '';
  const agentVersion = sp.get('agentVersion') ?? '';
  const mark = sp.get('mark') ?? '';
  const flag = sp.get('flag') ?? '';
  const failed = sp.get('failed') ?? '';
  const knownIssue = sp.get('knownIssue') ?? '';
  const q = (sp.get('q') ?? '').trim().toLowerCase();
  const sort = sp.get('sort') ?? 'status';
  return withMark()
    .filter((i) => !st || i.status === st)
    .filter((i) => !fam || i.os.family === fam)
    .filter((i) => !product || i.os.product === product)
    .filter((i) => !version || (version === '__none__' ? i.os.version === null : i.os.version === version))
    .filter((i) => zone !== 'it' || i.inZone)
    .filter((i) => !av || (av === 'no-standard' ? i.antivirus.status !== 'ok' : i.antivirus.status === av))
    .filter((i) => !hw || (hw === 'disk-low' ? i.health.diskLow : hw === 'memory-low' ? i.health.memoryLow : i.health.ssdLow))
    .filter((i) => !lifecycle || (lifecycle === 'long-uptime' ? i.lifecycle.longUptime : i.lifecycle.replaceAge))
    .filter((i) => !agentHealth || (agentHealth === 'outdated' ? i.agent.outdated : i.agent.noPolicy))
    .filter((i) => !agentVersion || i.agent.version === agentVersion)
    .filter((i) => !mark || (mark === 'marked' ? i.mark : mark === 'unmarked' ? !i.mark : i.mark?.kind === mark))
    .filter((i) => !failed || i.failedTitles.includes(failed))
    .filter((i) => !knownIssue || i.knownIssues.some((k) => k.id === knownIssue))
    .filter((i) => flag !== 'attention' || (i.status !== 'ok' && !i.mark))
    .filter((i) => !flag || flag === 'attention' || (flag === 'failed' ? i.osFailed > 0 : flag === 'agent-stale' ? i.agent.stale : flag === 'inventory-stale' ? i.inventory.stale : flag === 'offline-with-traffic' ? i.paTraffic.status === 'hit' : i.esuLikely))
    .filter((i) => !q || [i.computerName, i.ip, i.user.name, i.user.department, i.os.product, i.mark?.note, i.mark?.incidentId].join(' ').toLowerCase().includes(q))
    .sort((a, b) => (sort === 'name' ? a.computerName.localeCompare(b.computerName) : ORDER[a.status] - ORDER[b.status] || a.computerName.localeCompare(b.computerName)));
}

function summary() {
  const items = withMark();
  const byStatus = { eol: 0, expiring: 0, behind: 0, ok: 0, unknown: 0 };
  const marked = { exception: 0, tracking: 0, notified: 0, replace: 0, done: 0, expired: 0 };
  for (const i of items) {
    byStatus[i.status]++;
    if (i.mark) marked[i.mark.kind as keyof typeof marked]++;
  }
  const osRows = OS.filter((o, idx, arr) => arr.findIndex((x) => x.product === o.product && x.version === o.version) === idx).map((o) => {
    const rows = items.filter((i) => i.os.product === o.product && i.os.version === o.version);
    const bs = { eol: 0, expiring: 0, behind: 0, ok: 0, unknown: 0 };
    const builds = new Map<string, number>();
    for (const r of rows) {
      bs[r.status]++;
      builds.set(r.os.buildText, (builds.get(r.os.buildText) ?? 0) + 1);
    }
    const b = [...builds.entries()].map(([build, count]) => ({ build, count }));
    const latest = [...builds.keys()].sort((x, y) => y.localeCompare(x, undefined, { numeric: true }))[0] ?? null;
    return { product: o.product, version: o.version, family: o.family, count: rows.length, supportEnd: o.supportEnd, estimated: false, esuEnd: o.esuEnd, byStatus: bs, builds: b, latestBuild: latest, olderBuild: b.filter((x) => x.build !== latest).reduce((n, x) => n + x.count, 0) };
  });
  return {
    generatedAt: new Date().toISOString(),
    lastError: null,
    today: '2026-12-08',
    rules: { behindDays: 45, expiringDays: 180, staleDays: 30, failedDays: 30 },
    total: items.length,
    byStatus,
    osFailedPcs: items.filter((i) => i.osFailed).length,
    failedPcsByCategory: { 'os-quality': items.filter((i) => i.osFailed).length, store: 40 },
    agentStale: items.filter((i) => i.agent.stale).length,
    inventoryStale: items.filter((i) => i.inventory.stale).length,
    esuLikely: items.filter((i) => i.esuLikely).length,
    marked,
    unmarkedAttention: items.filter((i) => i.status !== 'ok' && !i.mark).length,
    osRows: osRows.sort((a, b) => b.count - a.count),
    topFailed: [
      { title: '2026-11 安全性修補程式 (KB5132061) (26200.9974)', category: 'os-quality', pcs: 5 },
      { title: '2024-01 適用於 x64 系統 Windows 10 Version 22H2 的安全性更新 (KB5034441)', category: 'os-quality', pcs: 3 },
      { title: 'Microsoft Office 2013 (KB5002274) 32 位元版本 的更新', category: 'office', pcs: 2 },
    ],
    zone: {
      configured: true,
      total: items.filter((i) => i.inZone).length,
      needsAttention: items.filter((i) => i.inZone && i.status !== 'ok').length,
      deptCodes: ['D0'],
      namePatterns: [],
    },
    healthRules: { diskLowPct: 10, memoryLowMb: 4096, ssdLowHealth: 80, antivirusStandardSorts: [19, 20, 22] },
    antivirus: {
      ok: items.filter((i) => i.antivirus.status === 'ok').length,
      nonstandard: items.filter((i) => i.antivirus.status === 'nonstandard').length,
      none: items.filter((i) => i.antivirus.status === 'none').length,
      defender: items.filter((i) => i.antivirus.status === 'nonstandard' && i.antivirus.hasDefender).length,
      noStandard: items.filter((i) => i.antivirus.status !== 'ok').length,
    },
    hardwareHealth: {
      diskLow: items.filter((i) => i.health.diskLow).length,
      memoryLow: items.filter((i) => i.health.memoryLow).length,
      ssdLow: items.filter((i) => i.health.ssdLow).length,
    },
    lifecycle: {
      longUptime: items.filter((i) => i.lifecycle.longUptime).length,
      replaceAge: items.filter((i) => i.lifecycle.replaceAge).length,
    },
    paTraffic: {
      state: 'ready' as const,
      error: null,
      hitCount: items.filter((i) => i.paTraffic.status === 'hit').length,
      reassignedCount: 0,
    },
    agentHealth: {
      latestVersion: '10.1(10.1.26.0508_20260720)',
      outdated: items.filter((i) => i.agent.outdated).length,
      unknownVersion: 0,
      noPolicy: items.filter((i) => i.agent.noPolicy).length,
      versions: [
        { version: '10.1(10.1.26.0508_20260720)', count: items.filter((i) => !i.agent.outdated).length, outdated: false },
        { version: '10.1(10.1.24.1016_20241016)', count: items.filter((i) => i.agent.outdated).length, outdated: true },
      ],
    },
    knownIssues: {
      state: 'ready' as const,
      fetchedAt: new Date().toISOString(),
      lastError: null,
      lastErrorAt: null,
      sourcesTotal: 7,
      sourcesOk: 7,
      matchedPcs: items.filter((i) => i.knownIssues.length > 0).length,
      items: [
        {
          id: 'ms-5112msg',
          title: 'Windows might not start on devices with old versions of the PxHlpa64.sys driver',
          summary: 'Affected devices might restart repeatedly or open the Windows recovery screen.',
          status: 'confirmed' as const,
          rawStatus: 'Confirmed',
          affectedVersions: ['Windows 11 24H2', 'Windows 11 25H2'],
          kbs: ['KB5132061'],
          resolvedByKbs: [],
          lastUpdated: '2026-12-02',
          sourceUrl: 'https://learn.microsoft.com/en-us/windows/release-health/status-windows-11-24h2#5112msgdesc',
          affectedPcs: items.filter((i) => i.knownIssues.length > 0).length,
          affectedComputers: items.filter((i) => i.knownIssues.length > 0).map((i) => i.computerName),
        },
      ],
      byKb: {
        KB5132061: [
          {
            id: 'ms-5112msg',
            title: 'Windows might not start on devices with old versions of the PxHlpa64.sys driver',
            status: 'confirmed' as const,
            sourceUrl: 'https://learn.microsoft.com/en-us/windows/release-health/status-windows-11-24h2#5112msgdesc',
          },
        ],
      },
    },
  };
}

export function handleEndpoints(ctx: MockCtx): boolean {
  const p = ctx.path;
  if (!p.startsWith('/api/netops/endpoint')) return false;
  if (ctx.method === 'GET' && p === '/api/netops/endpoint-winupdate-summary') {
    if (ctx.need('netops.endpoint.read')) ctx.send(200, summary());
    return true;
  }
  if (ctx.method === 'GET' && p === '/api/netops/endpoint-known-issues') {
    if (ctx.need('netops.endpoint.read')) ctx.send(200, summary().knownIssues);
    return true;
  }
  if (ctx.method === 'GET' && p === '/api/netops/endpoint-advice') {
    if (ctx.need('netops.endpoint.read')) {
      ctx.send(200, {
        enabled: true,
        state: 'idle',
        runningBy: null,
        runningStartedAt: null,
        lastError: null,
        latest: {
          id: 'adv-mock',
          at: new Date().toISOString(),
          by: 'T000001 測試人員',
          summaryGeneratedAt: new Date().toISOString(),
          text: '### 本週端點更新建議\n- 優先處理已停止支援的 Windows 10 電腦並安排汰換或 ESU 評估。\n- 注意微軟已知問題 KB5132061，建議先確認相容性再全面推送。',
        },
        history: [],
      });
    }
    return true;
  }
  if (ctx.method === 'POST' && p === '/api/netops/endpoint-advice') {
    if (ctx.need('netops.ai.use')) {
      ctx.send(202, {
        accepted: true,
        alreadyRunning: false,
        status: { enabled: true, state: 'idle', runningBy: null, runningStartedAt: null, lastError: null, latest: null, history: [] },
      });
    }
    return true;
  }
  if (ctx.method === 'GET' && p === '/api/netops/endpoints') {
    if (!ctx.need('netops.endpoint.read')) return true;
    const list = filtered(ctx.url.searchParams);
    const page = Math.max(1, Number(ctx.url.searchParams.get('page') ?? 1));
    const pageSize = Math.min(100, Math.max(1, Number(ctx.url.searchParams.get('pageSize') ?? 50)));
    ctx.send(200, { items: list.slice((page - 1) * pageSize, page * pageSize), total: list.length, page, pageSize, generatedAt: new Date().toISOString(), lastError: null });
    return true;
  }
  if (ctx.method === 'GET' && p === '/api/netops/endpoints/export') {
    if (!ctx.need('netops.endpoint.read')) return true;
    const rows = filtered(ctx.url.searchParams).map((i) => [i.computerName, i.ip, i.user.name, i.os.product, i.status].join(','));
    ctx.sendFile('text/csv; charset=utf-8', 'windows-update.csv', `\uFEFF電腦名稱,IP,姓名,作業系統,狀態\r\n${rows.join('\r\n')}\r\n`);
    return true;
  }
  if (ctx.method === 'POST' && p === '/api/netops/endpoint-refreshes') {
    if (ctx.need('netops.endpoint.read')) ctx.send(200, { generatedAt: new Date().toISOString(), total: ITEMS.length });
    return true;
  }
  if (ctx.method === 'GET' && p === '/api/netops/endpoint-mark-history') {
    if (ctx.need('netops.endpoint.read')) ctx.send(200, { items: HISTORY });
    return true;
  }
  const detail = /^\/api\/netops\/endpoints\/([^/]+)$/.exec(p);
  if (ctx.method === 'GET' && detail) {
    if (!ctx.need('netops.endpoint.read')) return true;
    const item = withMark().find((i) => i.id === detail[1]);
    if (!item) return void ctx.fail(404, 'NETOPS_ENDPOINT_NOT_FOUND', '找不到這台電腦'), true;
    ctx.send(200, {
      ...item,
      disks: [
        { drive: 'C:\\', type: 'Fixed', fileSystem: 'NTFS', totalMb: item.hardware.diskMb, freeMb: item.hardware.diskFreeMb, system: true },
        { drive: 'S:\\', type: 'Remote', fileSystem: 'NTFS', totalMb: 4194303, freeMb: 2863285, system: false },
      ],
      hotfixes: [
        { product: 'Microsoft Windows', hotfix: 'Security Update(KB5132061)', installOn: '20261125' },
        { product: 'Microsoft Office Professional Plus 2013', hotfix: 'Update for Microsoft Office 2013 (KB5002252) 32-Bit Edition', installOn: '20220915' },
      ],
      logs: [
        { type: 1, category: 'os-quality', result: item.osFailed ? 'Failed' : 'Succeeded', title: '2026-11 安全性修補程式 (KB5132061) (26200.9974)', installDate: '2026/11/25 01:00:00' },
        { type: 3, category: 'defender', result: 'Succeeded', title: '安全情報更新 Microsoft Defender Antivirus - KB2267602 (版本 1.463.642.0)', installDate: '2026/12/07 00:36:48' },
        { type: 2, category: 'store', result: 'Failed', title: '9NBLGGH3FRZM-Microsoft.VCLibs.140.00', installDate: '2026/11/02 02:20:45' },
      ],
      history: HISTORY.filter((h) => h.id === item.id),
    });
    return true;
  }
  const mark = /^\/api\/netops\/endpoint-marks\/([^/]+)$/.exec(p);
  if (mark && (ctx.method === 'PUT' || ctx.method === 'DELETE')) {
    if (!ctx.need('netops.endpoint-mark.write')) return true;
    const item = ITEMS.find((i) => i.id === mark[1]);
    if (!item) return void ctx.fail(404, 'NETOPS_ENDPOINT_NOT_FOUND', '找不到這台電腦'), true;
    const at = new Date().toISOString();
    if (ctx.method === 'DELETE') {
      const prev = MARKS.get(item.id);
      if (prev && MARKS.delete(item.id)) {
        HISTORY.unshift({ id: item.id, computerName: item.computerName, action: 'clear', kind: prev.kind, note: prev.note, until: prev.until, incidentId: prev.incidentId, by: ctx.user, at });
      }
      ctx.send(204, null);
      return true;
    }
    const b = (ctx.body ?? {}) as { kind?: string; note?: string; until?: string | null; incidentId?: string | null };
    if (!b.kind) return void ctx.fail(400, 'VALIDATION_FAILED', '缺少 kind'), true;
    const m: Mark = { id: item.id, computerName: item.computerName, kind: b.kind, note: b.note ?? '', until: b.until ?? null, incidentId: b.incidentId ?? null, by: ctx.user, at, expired: false };
    MARKS.set(item.id, m);
    HISTORY.unshift({ id: item.id, computerName: item.computerName, action: 'set', kind: m.kind, note: m.note, until: m.until, incidentId: m.incidentId, by: ctx.user, at });
    ctx.send(200, m);
    return true;
  }
  return false;
}
