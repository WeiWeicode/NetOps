// @vitest-environment happy-dom
/**
 * SI-5 SmartIT 端點資訊前端掛載測試:
 *   - F2: 失敗排行說明文字
 *   - F3: 點 OS 版本分布列套用 product + version 篩選並顯示篩選標籤
 *   - F4: 標記對話框「有效到」日期欄設 min = 今天(本地時區)
 *   - F5: 「取消標記」須先確認;抽屜標記紀錄顯示取消的標記與關聯事件單
 *   - 方案 B: 有 / 無 incident 寫入權限控制 MarkButton 顯示、建立新事件單 / 併入既有事件單後回寫標記並顯示 INC 連結
 */
import { flushPromises, mount } from '@vue/test-utils';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { EndpointDetail, EndpointItem, WinUpdateSummary } from '@/api/endpoints';
import EndpointDetailDrawer from '@/components/endpoints/EndpointDetailDrawer.vue';
import EndpointMarkModal from '@/components/endpoints/EndpointMarkModal.vue';
import Endpoints from '@/pages/smartit/Endpoints.vue';
import WinUpdate from '@/pages/smartit/WinUpdate.vue';
import ui from '@/ui';

const perms = vi.hoisted(() => ({
  endpointMark: true,
  incidentWrite: true,
  aiUse: true,
}));

const routeState = vi.hoisted(() => ({
  query: {} as Record<string, string>,
  push: vi.fn(),
}));

const confirmMock = vi.hoisted(() => vi.fn());

vi.mock('vue-router', () => ({
  useRoute: () => ({ query: routeState.query }),
  useRouter: () => ({ push: routeState.push }),
}));

vi.mock('@/api/gateway', async (orig) => {
  const real = await orig<typeof import('@/api/gateway')>();
  return {
    ...real,
    can: (code: string) => {
      if (code === 'netops.winupdate-page.mark' || code === 'netops.endpoint-mark.write') return perms.endpointMark;
      if (code === 'netops.incident-page.write' || code === 'netops.incident.write') return perms.incidentWrite;
      if (code === 'netops.ai.use') return perms.aiUse;
      return true;
    },
  };
});

vi.mock('@/ui/feedback', async (orig) => {
  const real = await orig<typeof import('@/ui/feedback')>();
  return {
    ...real,
    confirm: confirmMock,
    toast: {
      success: vi.fn(),
      info: vi.fn(),
      warning: vi.fn(),
      error: vi.fn(),
      fromError: vi.fn(),
    },
  };
});

const epMocks = vi.hoisted(() => ({
  summary: vi.fn(),
  knownIssues: vi.fn(),
  advice: vi.fn(),
  generateAdvice: vi.fn(),
  list: vi.fn(),
  get: vi.fn(),
  setMark: vi.fn(),
  clearMark: vi.fn(),
  refresh: vi.fn(),
  exportCsv: vi.fn(),
}));

vi.mock('@/api/endpoints', async (orig) => {
  const real = await orig<typeof import('@/api/endpoints')>();
  return {
    ...real,
    endpointApi: {
      summary: epMocks.summary,
      knownIssues: epMocks.knownIssues,
      advice: epMocks.advice,
      generateAdvice: epMocks.generateAdvice,
      list: epMocks.list,
      get: epMocks.get,
      setMark: epMocks.setMark,
      clearMark: epMocks.clearMark,
      refresh: epMocks.refresh,
      exportCsv: epMocks.exportCsv,
    },
  };
});

const incMocks = vi.hoisted(() => ({
  openByKey: vi.fn(),
  create: vi.fn(),
  addEvidence: vi.fn(),
}));

vi.mock('@/api/incident', async (orig) => {
  const real = await orig<typeof import('@/api/incident')>();
  return {
    ...real,
    incidentApi: {
      ...real.incidentApi,
      openByKey: incMocks.openByKey,
      create: incMocks.create,
      addEvidence: incMocks.addEvidence,
    },
  };
});

function sampleItem(over: Partial<EndpointItem> = {}): EndpointItem {
  return {
    id: 'ser-001',
    computerName: 'IT-PC01',
    ip: '10.10.112.15',
    mac: null,
    domain: 'gsmc.com.tw',
    user: { account: 'S112009', employeeId: 'S112009', name: '王網管', department: '資訊部', deptCode: 'D-IT' },
    inZone: true,
    os: {
      family: 'win11',
      product: 'Windows 11 Pro',
      version: '25H2',
      build: 26200,
      revision: 9974,
      supportEnd: '2027-10-12',
      estimated: false,
      esuEnd: null,
      buildText: '26200.9974',
    },
    status: 'behind',
    lastOsUpdate: '2026-08-01',
    daysSinceUpdate: 129,
    daysToEnd: 308,
    osFailed: 1,
    failedTitles: ['2026-11 安全性修補程式 (KB5132061)'],
    esuLikely: false,
    antivirus: { status: 'ok', hasDefender: false, items: [{ name: 'Trend Micro Apex One', version: '14.0', sort: 22, standard: true, defender: false }] },
    health: { diskLow: false, sysDiskFreePct: 39.1, sysDiskDrive: 'C:\\', memoryLow: false, ssdLow: false, minSsdHealth: 96 },
    agent: { online: true, lastCheckAt: '2026-12-08T08:15:00+08:00', stale: false, version: '10.1(10.1.26.0508_20260720)', policy: 'default', policyApplySwitch: 'Y', outdated: false, noPolicy: false },
    inventory: { auditAt: '2026-12-07T12:00:00+08:00', stale: false, firstSeenAt: '2024-11-18T09:00:00+08:00' },
    hardware: { cpu: 'Intel i5', cores: 6, memoryMb: 16384, diskMb: 512000, diskFreeMb: 200000, manufacturer: 'ASUS', model: 'B1403', serialNumber: 'SN1' },
    lastBootAt: '2026-12-07T08:00:00+08:00',
    mark: null,
    ...over,
  };
}

function sampleSummary(over: Partial<WinUpdateSummary> = {}): WinUpdateSummary {
  return {
    generatedAt: '2026-12-08T01:00:00Z',
    lastError: null,
    today: '2026-12-08',
    rules: { behindDays: 45, expiringDays: 180, staleDays: 30, failedDays: 30 },
    healthRules: { diskLowPct: 10, memoryLowMb: 4096, ssdLowHealth: 80, antivirusStandardSorts: [19, 20, 22] },
    total: 66,
    byStatus: { eol: 0, expiring: 0, behind: 10, ok: 56, unknown: 0 },
    osFailedPcs: 1,
    failedPcsByCategory: { 'os-quality': 1, defender: 2, store: 5 },
    agentStale: 0,
    inventoryStale: 0,
    esuLikely: 0,
    marked: { exception: 0, tracking: 1, notified: 0, replace: 0, done: 0, expired: 0 },
    unmarkedAttention: 9,
    zone: { configured: true, total: 5, needsAttention: 2, deptCodes: ['D-IT'], namePatterns: ['IT-*'] },
    antivirus: { ok: 60, nonstandard: 4, none: 2, defender: 3 },
    hardwareHealth: { diskLow: 3, memoryLow: 2, ssdLow: 1 },
    lifecycle: { longUptime: 2, replaceAge: 4 },
    agentHealth: {
      latestVersion: '10.1(10.1.26.0508_20260720)',
      outdated: 4,
      unknownVersion: 0,
      noPolicy: 2,
      versions: [
        { version: '10.1(10.1.26.0508_20260720)', count: 62, outdated: false },
        { version: '10.1(10.1.24.1016_20241016)', count: 4, outdated: true },
      ],
    },
    osRows: [
      {
        product: 'Windows 11 Pro',
        version: '25H2',
        family: 'win11',
        count: 66,
        supportEnd: '2027-10-12',
        estimated: false,
        esuEnd: null,
        byStatus: { eol: 0, expiring: 0, behind: 10, ok: 56, unknown: 0 },
        builds: [{ build: '26200.9974', count: 66 }],
        latestBuild: '26200.9974',
        olderBuild: 0,
      },
    ],
    topFailed: [{ title: '安全情報更新 Microsoft Defender Antivirus - KB2267602', category: 'defender', pcs: 2 }],
    ...over,
  };
}

const RouterLinkStub = {
  props: ['to'],
  template: '<a class="router-link-stub" :data-to="JSON.stringify(to)"><slot /></a>',
};

describe('SI-5 SmartIT 端點資訊前端元件與事件單綁定', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    perms.endpointMark = true;
    perms.incidentWrite = true;
    perms.aiUse = true;
    routeState.query = {};
    confirmMock.mockResolvedValue(true);
    epMocks.summary.mockResolvedValue(sampleSummary());
    epMocks.advice.mockResolvedValue({ enabled: true, state: 'idle', runningBy: null, runningStartedAt: null, lastError: null, latest: null, history: [] });
    epMocks.generateAdvice.mockResolvedValue({
      accepted: true,
      alreadyRunning: false,
      status: { enabled: true, state: 'running', runningBy: 'S112009 王網管', runningStartedAt: '2026-12-08T01:00:00Z', lastError: null, latest: null, history: [] },
    });
    epMocks.list.mockResolvedValue({
      items: [
        sampleItem({
          mark: {
            id: 'ser-001',
            computerName: 'IT-PC01',
            kind: 'tracking',
            note: '追蹤中',
            until: '2026-12-31',
            incidentId: 'INC-2026-0008',
            by: 'S112009 王網管',
            at: '2026-12-08T01:00:00Z',
            expired: false,
          },
        }),
      ],
      total: 1,
      page: 1,
      pageSize: 50,
      generatedAt: '2026-12-08T01:00:00Z',
      lastError: null,
    });
    epMocks.setMark.mockResolvedValue({
      id: 'ser-001',
      computerName: 'IT-PC01',
      kind: 'tracking',
      note: '追蹤中',
      until: '2026-12-31',
      incidentId: 'INC-2026-0099',
      by: 'S112009 王網管',
      at: '2026-12-08T01:10:00Z',
    });
    incMocks.openByKey.mockResolvedValue({ items: [] });
    incMocks.create.mockResolvedValue({ id: 'INC-2026-0099' });
    incMocks.addEvidence.mockResolvedValue({ evidence: { id: 1 }, incident: { id: 'INC-2026-0015' } });
  });

  it('F2 / F3 / 方案 B:WinUpdate 顯示失敗排行說明、點 OS 列套用該版本篩選、顯示 INC 連結與權限控管', async () => {
    const w = mount(WinUpdate, {
      global: { plugins: [ui], stubs: { RouterLink: RouterLinkStub, teleport: true } },
    });
    await flushPromises();

    // F2: 失敗排行說明文字
    expect(w.text()).toContain('含 .NET / Office / Defender 等非 OS 更新;指標卡只算 OS 更新');

    // 方案 B: 標記欄顯示 INC 連結並指向 /ops/incidents?id=INC-2026-0008
    const incLink = w.find('a.router-link-stub');
    expect(incLink.exists()).toBe(true);
    expect(incLink.text()).toBe('INC-2026-0008');
    expect(incLink.attributes('data-to')).toContain('/ops/incidents');
    expect(incLink.attributes('data-to')).toContain('INC-2026-0008');

    // F3: 點 OS 版本分布列套用 family + product + version
    const osRow = w.findAll('tbody tr.click').find((tr) => tr.text().includes('Windows 11 Pro') && tr.text().includes('25H2'));
    expect(osRow).toBeTruthy();
    await osRow!.trigger('click');
    await flushPromises();

    expect(epMocks.list).toHaveBeenLastCalledWith(
      expect.objectContaining({ family: 'win11', product: 'Windows 11 Pro', version: '25H2', page: 1 }),
    );
    expect(w.text()).toContain('版本:Windows 11 Pro 25H2');

    // 權限控管: 有 incidentWrite 時顯示「事件單」按鈕
    expect(w.findAll('button').some((b) => b.text().trim() === '事件單')).toBe(true);

    // 無 incidentWrite 時完全不顯示「事件單」按鈕
    perms.incidentWrite = false;
    const wNoInc = mount(WinUpdate, {
      global: { plugins: [ui], stubs: { RouterLink: RouterLinkStub, teleport: true } },
    });
    await flushPromises();
    expect(wNoInc.findAll('button').some((b) => b.text().trim() === '事件單')).toBe(false);
  });

  it('方案 B / M1:有有效標記時直接回寫 incidentId(種類 / 備註 / 有效日不變);無標記與過期標記不自動寫入,改開標記對話框預填 INC', async () => {
    // 1. 有有效標記(notified / 已通知 / 2026-12-31) → 建立新單後直接回寫 incidentId,維持原標記欄位
    epMocks.list.mockResolvedValueOnce({
      items: [
        sampleItem({
          mark: {
            id: 'ser-001',
            computerName: 'IT-PC01',
            kind: 'notified',
            note: '已通知使用者',
            until: '2026-12-31',
            incidentId: null,
            by: 'S112009 王網管',
            at: '2026-12-08T01:00:00Z',
            expired: false,
          },
        }),
      ],
      total: 1,
      page: 1,
      pageSize: 50,
      generatedAt: '2026-12-08T01:00:00Z',
      lastError: null,
    });
    const w = mount(WinUpdate, {
      global: { plugins: [ui], stubs: { RouterLink: RouterLinkStub, teleport: true } },
    });
    await flushPromises();

    // L2: 確認 row-actions 在 td 內層 div,不在 td 上
    expect(w.find('td.row-actions').exists()).toBe(false);
    expect(w.find('td > div.row-actions').exists()).toBe(true);

    const evBtn = w.findAll('button').find((b) => b.text().trim() === '事件單');
    expect(evBtn).toBeTruthy();
    await evBtn!.trigger('click');
    await flushPromises();

    expect(incMocks.openByKey).toHaveBeenCalledWith('serial', 'ser-001');
    const createBtn = w.findAll('button').find((b) => b.text().includes('建立事件單'));
    expect(createBtn).toBeTruthy();
    await createBtn!.trigger('click');
    await flushPromises();

    expect(incMocks.create).toHaveBeenCalledTimes(1);
    const createdPayload = incMocks.create.mock.calls[0]![0] as { evidence: { source: string; data: { serial: string; computerName: string } }[] };
    expect(createdPayload.evidence[0]!.source).toBe('endpoint');
    expect(createdPayload.evidence[0]!.data.serial).toBe('ser-001');
    expect(createdPayload.evidence[0]!.data.computerName).toBe('IT-PC01');
    expect(epMocks.setMark).toHaveBeenCalledTimes(1);
    expect(epMocks.setMark).toHaveBeenCalledWith('ser-001', {
      kind: 'notified',
      note: '已通知使用者',
      until: '2026-12-31',
      incidentId: 'INC-2026-0099',
    });

    // 2. 沒有標記 + 併入既有事件單 → 不呼叫 setMark,改開標記對話框預填 INC-2026-0015,按儲存後才寫入
    vi.clearAllMocks();
    incMocks.openByKey.mockResolvedValue({
      items: [
        {
          id: 'INC-2026-0015',
          title: '既有端點事件單',
          severity: 'high',
          category: 'other',
          status: 'open',
          sources: ['endpoint'],
          keys: [{ type: 'serial', value: 'ser-001' }],
          occurredFrom: null,
          occurredTo: null,
          assignee: null,
          openedAt: '2026-12-08T00:00:00Z',
          openedBy: { emp: 'S1', name: 'A' },
          resolvedAt: null,
          resolution: null,
          rootCause: null,
          updatedAt: '2026-12-08T00:00:00Z',
          updatedByEmp: 'S1',
          version: '0000000000000001',
        },
      ],
    });
    incMocks.addEvidence.mockResolvedValue({ evidence: { id: 2 }, incident: { id: 'INC-2026-0015' } });
    epMocks.summary.mockResolvedValue(sampleSummary());
    epMocks.list.mockResolvedValue({ items: [sampleItem({ mark: null })], total: 1, page: 1, pageSize: 50, generatedAt: '2026-12-08T01:00:00Z', lastError: null });
    epMocks.setMark.mockResolvedValue({ id: 'ser-001', computerName: 'IT-PC01', kind: 'tracking', note: '', until: null, incidentId: 'INC-2026-0015', by: 'S1', at: '2026-12-08T01:00:00Z' });

    const w2 = mount(WinUpdate, {
      global: { plugins: [ui], stubs: { RouterLink: RouterLinkStub, teleport: true } },
    });
    await flushPromises();
    const evBtn2 = w2.findAll('button').find((b) => b.text().trim() === '事件單');
    await evBtn2!.trigger('click');
    await flushPromises();

    const attachBtn = w2.findAll('button').find((b) => b.text().includes('併入事件單'));
    expect(attachBtn).toBeTruthy();
    await attachBtn!.trigger('click');
    await flushPromises();

    expect(incMocks.addEvidence).toHaveBeenCalledWith('INC-2026-0015', expect.objectContaining({ source: 'endpoint' }));
    // M1 方案 b: 尚未按儲存前絕不呼叫 setMark,且已開啟標記對話框並預填 INC-2026-0015
    expect(epMocks.setMark).not.toHaveBeenCalled();
    expect(w2.text()).toContain('標記電腦');
    expect(w2.text()).toContain('INC-2026-0015');

    const saveBtn2 = w2.findAll('button').find((b) => b.text().trim() === '儲存');
    expect(saveBtn2).toBeTruthy();
    await saveBtn2!.trigger('click');
    await flushPromises();
    expect(epMocks.setMark).toHaveBeenCalledWith('ser-001', expect.objectContaining({ kind: 'tracking', incidentId: 'INC-2026-0015' }));

    // 3. 標記已過期(expired: true) → 同沒有標記:不呼叫 setMark,改開標記對話框預填 INC 並清空已過期日期
    vi.clearAllMocks();
    incMocks.openByKey.mockResolvedValue({ items: [] });
    incMocks.create.mockResolvedValue({ id: 'INC-2026-0077' });
    epMocks.list.mockResolvedValue({
      items: [
        sampleItem({
          mark: {
            id: 'ser-001',
            computerName: 'IT-PC01',
            kind: 'exception',
            note: '舊例外已過期',
            until: '2026-11-01',
            incidentId: null,
            by: 'S112009 王網管',
            at: '2026-10-01T01:00:00Z',
            expired: true,
          },
        }),
      ],
      total: 1,
      page: 1,
      pageSize: 50,
      generatedAt: '2026-12-08T01:00:00Z',
      lastError: null,
    });
    const w3 = mount(Endpoints, {
      global: { plugins: [ui], stubs: { RouterLink: RouterLinkStub, teleport: true } },
    });
    await flushPromises();
    expect(w3.find('td.row-actions').exists()).toBe(false);
    expect(w3.find('td > div.row-actions').exists()).toBe(true);

    const evBtn3 = w3.findAll('button').find((b) => b.text().trim() === '事件單');
    await evBtn3!.trigger('click');
    await flushPromises();
    const createBtn3 = w3.findAll('button').find((b) => b.text().includes('建立事件單'));
    await createBtn3!.trigger('click');
    await flushPromises();

    expect(epMocks.setMark).not.toHaveBeenCalled();
    expect(w3.text()).toContain('標記電腦');
    expect(w3.text()).toContain('INC-2026-0077');
    const dateInput3 = w3.find('input[type="date"]');
    expect((dateInput3.element as HTMLInputElement).value).toBe('');
  });

  it('L1:在標記對話框內建立事件單後按取消,提示尚未連到標記並可選擇直接儲存或放棄關閉', async () => {
    const w = mount(EndpointMarkModal, {
      props: { open: true, item: sampleItem({ mark: null }), saving: false },
      global: { plugins: [ui], stubs: { RouterLink: RouterLinkStub, teleport: true } },
    });
    await flushPromises();

    // 在對話框內按「建立 / 加到事件單」並建單
    const incBtn = w.findAll('button').find((b) => b.text().includes('建立 / 加到事件單'));
    expect(incBtn).toBeTruthy();
    await incBtn!.trigger('click');
    await flushPromises();
    const createBtn = w.findAll('button').find((b) => b.text().includes('建立事件單'));
    await createBtn!.trigger('click');
    await flushPromises();

    expect(w.text()).toContain('INC-2026-0099');
    expect(w.text()).toContain('尚未連到標記');

    // 按「取消」→ 提示是否儲存;使用者選「確認(儲存)」→ 觸發 save 帶 INC-2026-0099
    confirmMock.mockResolvedValueOnce(true);
    const cancelBtn = w.findAll('button').find((b) => b.text().trim() === '取消');
    expect(cancelBtn).toBeTruthy();
    await cancelBtn!.trigger('click');
    await flushPromises();

    expect(confirmMock).toHaveBeenCalledTimes(1);
    expect(confirmMock.mock.calls[0]![0]).toEqual(
      expect.objectContaining({ message: expect.stringContaining('已建立但尚未連到標記') }),
    );
    expect(w.emitted('save')?.[0]).toEqual([
      expect.objectContaining({ id: 'ser-001', incidentId: 'INC-2026-0099' }),
    ]);

    // 另一情境:預填事件單後按「取消」且選「不儲存」→ 不送 save 並關閉對話框
    vi.clearAllMocks();
    const w2 = mount(EndpointMarkModal, {
      props: { open: true, item: sampleItem({ mark: null }), saving: false, prefillIncidentId: 'INC-2026-0088' },
      global: { plugins: [ui], stubs: { RouterLink: RouterLinkStub, teleport: true } },
    });
    await flushPromises();
    confirmMock.mockResolvedValueOnce(false);
    const cancelBtn2 = w2.findAll('button').find((b) => b.text().trim() === '取消');
    await cancelBtn2!.trigger('click');
    await flushPromises();

    expect(confirmMock).toHaveBeenCalledTimes(1);
    expect(w2.emitted('save')).toBeUndefined();
    expect(w2.emitted('update:open')?.[0]).toEqual([false]);
  });

  it('F4 / F5:EndpointMarkModal 日期欄設 min=今天,取消標記需經確認', async () => {
    const markedItem = sampleItem({
      mark: {
        id: 'ser-001',
        computerName: 'IT-PC01',
        kind: 'tracking',
        note: '測試備註',
        until: '2026-12-31',
        incidentId: 'INC-2026-0008',
        by: 'S112009 王網管',
        at: '2026-12-08T01:00:00Z',
        expired: false,
      },
    });
    const w = mount(EndpointMarkModal, {
      props: { open: true, item: markedItem, saving: false },
      global: { plugins: [ui], stubs: { RouterLink: RouterLinkStub, teleport: true } },
    });
    await flushPromises();

    // F4: type="date" 的 min 為本地今天 YYYY-MM-DD
    const d = new Date();
    const expectedToday = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    const dateInput = w.find('input[type="date"]');
    expect(dateInput.exists()).toBe(true);
    expect(dateInput.attributes('min')).toBe(expectedToday);

    // F5: 取消確認時不送出 clear;確認後才送出 clear
    const clearBtn = w.findAll('button').find((b) => b.text().includes('取消標記'));
    expect(clearBtn).toBeTruthy();

    confirmMock.mockResolvedValueOnce(false);
    await clearBtn!.trigger('click');
    await flushPromises();
    expect(confirmMock).toHaveBeenCalledTimes(1);
    expect(w.emitted('clear')).toBeUndefined();

    confirmMock.mockResolvedValueOnce(true);
    await clearBtn!.trigger('click');
    await flushPromises();
    expect(w.emitted('clear')?.[0]).toEqual(['ser-001']);
  });

  it('抽屜標記紀錄顯示取消的標記與關聯事件單編號', async () => {
    const detail: EndpointDetail = {
      ...sampleItem({
        mark: {
          id: 'ser-001',
          computerName: 'IT-PC01',
          kind: 'tracking',
          note: '開單追蹤',
          until: null,
          incidentId: 'INC-2026-0008',
          by: 'S112009 王網管',
          at: '2026-12-08T01:00:00Z',
          expired: false,
        },
      }),
      disks: [],
      hotfixes: [],
      logs: [],
      history: [
        { id: 'ser-001', computerName: 'IT-PC01', action: 'clear', kind: 'replace', note: '舊備註', until: null, incidentId: 'INC-2026-0003', by: 'S112009 王網管', at: '2026-12-08T02:00:00Z' },
      ],
    };
    const w = mount(EndpointDetailDrawer, {
      props: { modelValue: true, detail, loading: false, error: null, canMark: true },
      global: { plugins: [ui], stubs: { RouterLink: RouterLinkStub, teleport: true } },
    });
    await flushPromises();

    // 頂部有「建立 / 加到事件單」與目前標記關聯的 INC 編號
    expect(w.text()).toContain('建立 / 加到事件單');
    expect(w.text()).toContain('INC-2026-0008');

    // 切換到「標記紀錄」分頁
    const histTab = w.findAll('button').find((b) => b.text().includes('標記紀錄'));
    expect(histTab).toBeTruthy();
    await histTab!.trigger('click');
    await flushPromises();

    expect(w.text()).toContain('取消');
    expect(w.text()).toContain('待汰換');
    expect(w.text()).toContain('舊備註');
    expect(w.text()).toContain('INC-2026-0003');
  });

  it('P3 ~ P6:WinUpdate 顯示專區未更新卡(已設定 / 未設定);Endpoints 顯示健康 KPI、點 Agent 版本分布篩選', async () => {
    // 1. 專區未設定時 WinUpdate 顯示「未設定」與「尚未設定部門代碼」提示
    epMocks.summary.mockResolvedValueOnce(sampleSummary({ zone: { configured: false, total: 0, needsAttention: 0, deptCodes: [], namePatterns: [] } }));
    const wUnconf = mount(WinUpdate, {
      global: { plugins: [ui], stubs: { RouterLink: RouterLinkStub, teleport: true } },
    });
    await flushPromises();
    expect(wUnconf.text()).toContain('專區未更新');
    expect(wUnconf.text()).toContain('未設定');
    expect(wUnconf.text()).toContain('尚未設定部門代碼');

    // 2. 專區已設定時 Endpoints 顯示健康指標卡與 Agent 版本分布,點擊舊版列觸發 agentVersion 篩選
    epMocks.summary.mockResolvedValue(sampleSummary());
    epMocks.list.mockResolvedValue({
      items: [
        sampleItem({
          antivirus: { status: 'none', hasDefender: false, items: [] },
          health: { diskLow: true, sysDiskFreePct: 7.5, sysDiskDrive: 'C:\\', memoryLow: true, ssdLow: true, minSsdHealth: 68 },
          agent: {
            online: true,
            lastCheckAt: '2026-12-08T08:15:00+08:00',
            stale: false,
            version: '10.1(10.1.24.1016_20241016)',
            policy: '_policy_unassigned',
            policyApplySwitch: 'Y',
            outdated: true,
            noPolicy: true,
          },
        }),
      ],
      total: 1,
      page: 1,
      pageSize: 50,
      generatedAt: '2026-12-08T01:00:00Z',
      lastError: null,
    });
    const wEp = mount(Endpoints, {
      global: { plugins: [ui], stubs: { RouterLink: RouterLinkStub, teleport: true } },
    });
    await flushPromises();
    expect(wEp.text()).toContain('網通 / IT 專區');
    expect(wEp.text()).toContain('沒有防毒');
    expect(wEp.text()).toContain('非標準防毒');
    expect(wEp.text()).toContain('硬碟快滿');
    expect(wEp.text()).toContain('記憶體不足');
    expect(wEp.text()).toContain('SSD 健康度低');
    expect(wEp.text()).toContain('Agent 舊版');
    expect(wEp.text()).toContain('沒套政策');
    expect(wEp.text()).toContain('久未重開機');
    expect(wEp.text()).toContain('機齡汰換評估');
    expect(wEp.text()).toContain('SSD 68%');

    // 需求方 2026-12-08「沒有趨勢科技」卡片:點擊套用 av=no-standard
    const noTrend = wEp.findAll('button.kpi').find((b) => b.text().includes('沒有趨勢科技'));
    expect(noTrend).toBeTruthy();
    await noTrend!.trigger('click');
    await flushPromises();
    expect(epMocks.list).toHaveBeenLastCalledWith(expect.objectContaining({ av: 'no-standard', page: 1 }));
    await noTrend!.trigger('click');
    await flushPromises();

    const oldVerRow = wEp.findAll('tbody tr.click').find((tr) => tr.text().includes('10.1(10.1.24.1016_20241016)'));
    expect(oldVerRow).toBeTruthy();
    await oldVerRow!.trigger('click');
    await flushPromises();
    expect(epMocks.list).toHaveBeenLastCalledWith(
      expect.objectContaining({ agentVersion: '10.1(10.1.24.1016_20241016)', page: 1 }),
    );
  });

  it('P1 微軟已知問題:WinUpdate 顯示無資料 / 失敗保留快取 / 有資料三態與點列篩選;抽屜標示有已知問題', async () => {
    // 1. 無資料態(empty)
    epMocks.summary.mockResolvedValueOnce(
      sampleSummary({
        knownIssues: { state: 'empty', fetchedAt: null, lastError: null, lastErrorAt: null, sourcesTotal: 7, sourcesOk: 0, matchedPcs: 0, items: [], byKb: {} },
      }),
    );
    const wEmpty = mount(WinUpdate, {
      global: { plugins: [ui], stubs: { RouterLink: RouterLinkStub, teleport: true } },
    });
    await flushPromises();
    expect(wEmpty.text()).toContain('尚未取得微軟已知問題資料');

    // 2. 抓取失敗但有舊快取態(error) + 失敗排行標示 KB + 點列篩選 knownIssue
    epMocks.summary.mockResolvedValueOnce(
      sampleSummary({
        topFailed: [{ title: '2026-11 安全性修補程式 (KB5132061)', category: 'os-quality', pcs: 3 }],
        knownIssues: {
          state: 'error',
          fetchedAt: '2026-12-08T01:00:00Z',
          lastError: '無法取得微軟已知問題資料（ETIMEDOUT）',
          lastErrorAt: '2026-12-08T02:00:00Z',
          sourcesTotal: 7,
          sourcesOk: 7,
          matchedPcs: 2,
          items: [
            {
              id: 'ms-5112msg',
              title: 'PxHlpa64.sys driver boot issue',
              summary: 'Affected devices might restart repeatedly.',
              status: 'confirmed',
              rawStatus: 'Confirmed',
              affectedVersions: ['Windows 11 24H2'],
              kbs: ['KB5132061'],
              resolvedByKbs: [],
              lastUpdated: '2026-12-02',
              sourceUrl: 'https://learn.microsoft.com/en-us/windows/release-health/status-windows-11-24h2#5112msgdesc',
              affectedPcs: 2,
              affectedComputers: ['IT-PC01', 'IT-PC02'],
            },
          ],
          byKb: {
            KB5132061: [
              {
                id: 'ms-5112msg',
                title: 'PxHlpa64.sys driver boot issue',
                status: 'confirmed',
                sourceUrl: 'https://learn.microsoft.com/en-us/windows/release-health/status-windows-11-24h2#5112msgdesc',
              },
            ],
          },
        },
      }),
    );
    const wReady = mount(WinUpdate, {
      global: { plugins: [ui], stubs: { RouterLink: RouterLinkStub, teleport: true } },
    });
    await flushPromises();
    expect(wReady.text()).toContain('已知問題資料更新失敗');
    expect(wReady.text()).toContain('PxHlpa64.sys driver boot issue');
    expect(wReady.text()).toContain('有已知問題(建議先暫緩)');

    const kiRow = wReady.findAll('tbody tr.click').find((tr) => tr.text().includes('PxHlpa64.sys driver boot issue'));
    expect(kiRow).toBeTruthy();
    await kiRow!.trigger('click');
    await flushPromises();
    expect(epMocks.list).toHaveBeenLastCalledWith(expect.objectContaining({ knownIssue: 'ms-5112msg', page: 1 }));

    // 3. 抽屜:已安裝更新與安裝紀錄標示「有已知問題」
    const detail: EndpointDetail = {
      ...sampleItem({
        knownIssues: [
          {
            id: 'ms-5112msg',
            title: 'PxHlpa64.sys driver boot issue',
            status: 'confirmed',
            kbs: ['KB5132061'],
            sourceUrl: 'https://learn.microsoft.com/en-us/windows/release-health/status-windows-11-24h2#5112msgdesc',
          },
        ],
      }),
      disks: [],
      hotfixes: [{ product: 'Microsoft Windows', hotfix: 'Security Update(KB5132061)', installOn: '20261125' }],
      logs: [{ type: 1, category: 'os-quality', result: 'Failed', title: '2026-11 安全性修補程式 (KB5132061)', installDate: '2026/12/01 01:00:00' }],
      history: [],
    };
    const wDrawer = mount(EndpointDetailDrawer, {
      props: { modelValue: true, detail, loading: false, error: null, canMark: true },
      global: { plugins: [ui], stubs: { RouterLink: RouterLinkStub, teleport: true } },
    });
    await flushPromises();
    expect(wDrawer.text()).toContain('命中 1 項微軟已知問題');
    const logsTab = wDrawer.findAll('button').find((b) => b.text().includes('安裝紀錄'));
    await logsTab!.trigger('click');
    await flushPromises();
    expect(wDrawer.text()).toContain('有已知問題(已確認)');
    const hfTab = wDrawer.findAll('button').find((b) => b.text().includes('已安裝更新'));
    await hfTab!.trigger('click');
    await flushPromises();
    expect(wDrawer.text()).toContain('有已知問題(已確認)');

    // M3: 非微軟網址 / javascript: 不渲染 <a> 連結
    const unsafeDetail: EndpointDetail = {
      ...sampleItem({
        knownIssues: [
          {
            id: 'ms-bad',
            title: 'Untrusted Link Issue',
            status: 'confirmed',
            kbs: ['KB5132061'],
            sourceUrl: 'javascript:alert(1)',
          },
        ],
      }),
      disks: [],
      hotfixes: [{ product: 'Microsoft Windows', hotfix: 'Security Update(KB5132061)', installOn: '20261125' }],
      logs: [{ type: 1, category: 'os-quality', result: 'Failed', title: '2026-11 安全性修補程式 (KB5132061)', installDate: '2026/12/01 01:00:00' }],
      history: [],
    };
    const wUnsafe = mount(EndpointDetailDrawer, {
      props: { modelValue: true, detail: unsafeDetail, loading: false, error: null, canMark: true },
      global: { plugins: [ui], stubs: { RouterLink: RouterLinkStub, teleport: true } },
    });
    await flushPromises();
    const unsafeLogsTab = wUnsafe.findAll('button').find((b) => b.text().includes('安裝紀錄'));
    await unsafeLogsTab!.trigger('click');
    await flushPromises();
    expect(wUnsafe.text()).toContain('Untrusted Link Issue');
    expect(wUnsafe.find('a[href^="javascript:"]').exists()).toBe(false);
  });

  it('P2 AI 更新建議權限控管與產生流程;P11 離線但有流量卡片、需確認標記與 PA 查詢連結', async () => {
    // 1. P2: 有 aiUse 權限顯示「產生建議」按鈕與最近結果;無 aiUse 權限不顯示按鈕
    epMocks.advice.mockResolvedValueOnce({
      enabled: true,
      state: 'idle',
      runningBy: null,
      runningStartedAt: null,
      lastError: null,
      latest: { id: 'adv-1', at: '2026-12-08T01:00:00Z', by: 'S112009 王網管', summaryGeneratedAt: '2026-12-08T01:00:00Z', text: '### 本週重點\n- 優先補齊更新落後主機' },
      history: [],
    });
    const wAi = mount(WinUpdate, {
      global: { plugins: [ui], stubs: { RouterLink: RouterLinkStub, teleport: true } },
    });
    await flushPromises();
    expect(wAi.text()).toContain('本週建議');
    expect(wAi.text()).toContain('AI 產生，僅供參考');
    expect(wAi.text()).toContain('優先補齊更新落後主機');
    const genBtn = wAi.findAll('button').find((b) => b.text().trim() === '產生建議');
    expect(genBtn).toBeTruthy();
    await genBtn!.trigger('click');
    await flushPromises();
    expect(epMocks.generateAdvice).toHaveBeenCalledTimes(1);

    perms.aiUse = false;
    epMocks.advice.mockResolvedValueOnce({ enabled: true, state: 'idle', runningBy: null, runningStartedAt: null, lastError: null, latest: null, history: [] });
    const wNoAi = mount(WinUpdate, {
      global: { plugins: [ui], stubs: { RouterLink: RouterLinkStub, teleport: true } },
    });
    await flushPromises();
    expect(wNoAi.findAll('button').some((b) => b.text().trim() === '產生建議')).toBe(false);

    // 2. P11: Endpoints 顯示「離線但有流量」卡、需確認標記與 /firewall/search?src=... 連結
    epMocks.summary.mockResolvedValueOnce(
      sampleSummary({ paTraffic: { state: 'ready', error: null, hitCount: 1, reassignedCount: 1 } }),
    );
    epMocks.list.mockResolvedValueOnce({
      items: [
        sampleItem({
          ip: '10.10.112.15',
          paTraffic: { status: 'hit', sessions: 88, bytes: 2_097_152, lastSeenAt: '2026-12-08T01:00:00Z' },
        }),
        sampleItem({
          id: 'ser-002',
          computerName: 'DHCP-PC02',
          ip: '10.10.112.20',
          paTraffic: { status: 'ip-reassigned', sessions: 12, bytes: 1024, lastSeenAt: '2026-12-08T01:00:00Z' },
        }),
      ],
      total: 2,
      page: 1,
      pageSize: 50,
      generatedAt: '2026-12-08T01:00:00Z',
      lastError: null,
    });
    const wPa = mount(Endpoints, {
      global: { plugins: [ui], stubs: { RouterLink: RouterLinkStub, teleport: true } },
    });
    await flushPromises();
    expect(wPa.text()).toContain('離線但有流量');
    expect(wPa.text()).toContain('離線有流量(需確認)');
    expect(wPa.text()).toContain('IP 可能已改配');
    const paLink = wPa.findAll('a.router-link-stub').find((a) => a.text().includes('查 PA 明細'));
    expect(paLink).toBeTruthy();
    const epTo = JSON.parse(paLink!.attributes('data-to') ?? '{}') as { path?: string; query?: { src?: string; from?: string; to?: string } };
    expect(epTo.path).toBe('/firewall/search');
    expect(epTo.query?.src).toBe('10.10.112.15');
    expect(epTo.query?.from).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/);
    expect(epTo.query?.to).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/);
    expect(Date.parse(epTo.query!.to!) - Date.parse(epTo.query!.from!)).toBe(24 * 3600_000);

    // M5 + L: EndpointDetailDrawer 的 PA 連結亦帶 src + 24h from/to，並標註「最後出現（小時）」
    const paDetail: EndpointDetail = {
      ...sampleItem({
        ip: '10.10.112.15',
        paTraffic: { status: 'hit', sessions: 88, bytes: 2_097_152, lastSeenAt: '2026-12-08T01:00:00Z' },
      }),
      disks: [],
      hotfixes: [],
      logs: [],
      history: [],
    };
    const wPaDrawer = mount(EndpointDetailDrawer, {
      props: { modelValue: true, detail: paDetail, loading: false, error: null, canMark: true },
      global: { plugins: [ui], stubs: { RouterLink: RouterLinkStub, teleport: true } },
    });
    await flushPromises();
    expect(wPaDrawer.text()).toContain('最後出現（小時）');
    const drawerPaLink = wPaDrawer.findAll('a.router-link-stub').find((a) => a.text().includes('查 PA 明細'));
    expect(drawerPaLink).toBeTruthy();
    const drTo = JSON.parse(drawerPaLink!.attributes('data-to') ?? '{}') as { path?: string; query?: { src?: string; from?: string; to?: string } };
    expect(drTo.path).toBe('/firewall/search');
    expect(drTo.query?.src).toBe('10.10.112.15');
    expect(drTo.query?.from).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/);
    expect(drTo.query?.to).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/);
    expect(Date.parse(drTo.query!.to!) - Date.parse(drTo.query!.from!)).toBe(24 * 3600_000);
  });

  it('O3 已知問題篩選說明與 429 retryAfter 冷卻提示', async () => {
    const { ApiError } = await import('@/api/gateway');
    const { toast } = await import('@/ui/feedback');
    epMocks.summary.mockResolvedValue(
      sampleSummary({
        knownIssues: {
          state: 'ready',
          fetchedAt: '2026-12-08T01:00:00Z',
          lastError: null,
          lastErrorAt: null,
          sourcesTotal: 7,
          sourcesOk: 7,
          matchedPcs: 1,
          items: [
            {
              id: 'ki-1',
              title: '列印異常',
              summary: '安裝 KB5041234 後可能影響列印',
              status: 'confirmed',
              rawStatus: 'Confirmed',
              affectedVersions: ['Windows 11 24H2'],
              kbs: ['KB5041234'],
              resolvedByKbs: [],
              lastUpdated: '2026-12-07',
              sourceUrl: 'https://learn.microsoft.com/en-us/windows/release-health/',
              affectedPcs: 1,
              affectedComputers: ['PC-01'],
            },
          ],
          byKb: {},
        },
      }),
    );
    epMocks.list.mockResolvedValue({
      items: [sampleItem()],
      total: 1,
      page: 1,
      pageSize: 50,
      generatedAt: '2026-12-08T01:00:00Z',
      lastError: null,
    });
    epMocks.advice.mockResolvedValue({
      enabled: true,
      state: 'idle',
      runningBy: null,
      runningStartedAt: null,
      lastError: null,
      latest: null,
      history: [],
    });

    const w = mount(WinUpdate, {
      global: { plugins: [ui], stubs: { RouterLink: RouterLinkStub, teleport: true } },
    });
    await flushPromises();
    expect(w.text()).toContain('已知問題篩選是依電腦已裝');
    expect(w.text()).toContain('影響版本');

    // 點擊已知問題列套用篩選，篩選區下方出現 O3 說明
    const kiRow = w.findAll('tbody tr.click').find((tr) => tr.text().includes('列印異常'));
    expect(kiRow).toBeTruthy();
    await kiRow!.trigger('click');
    await flushPromises();
    expect(w.text()).toContain('說明：已知問題篩選是依電腦已裝');

    // 重新整理回 429 帶 details.retryAfter 時顯示剩餘秒數
    epMocks.refresh.mockRejectedValueOnce(new ApiError(429, 'NETOPS_ENDPOINT_TOO_SOON', '冷卻中', 'req-429', { retryAfter: 37 }));
    const refreshBtn = w.findAll('button').find((b) => b.text().includes('重新整理'));
    await refreshBtn!.trigger('click');
    await flushPromises();
    expect(toast.info).toHaveBeenCalledWith('剛重新整理過', '請於 37 秒後再試');
  });
});
