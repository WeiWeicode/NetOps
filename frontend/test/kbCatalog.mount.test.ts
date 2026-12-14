// @vitest-environment happy-dom
/**
 * KB-1c Windows 更新 KB 目錄前端掛載測試(docs/WINUPDATE-KB-PLAN.md §6.1、§6.2、§11 Q9):
 *   - WinUpdate 頁分頁切換「合規總覽 ↔ KB 目錄」與網址 ?tab=catalog&kb=... 自動帶入
 *   - 不顯示任何 WSUS 指標卡或欄位;明確註明「依 SmartIT 安裝紀錄推算」與「目前只記錄，派送功能上線後才會作用」
 *   - Windows 7 停止支援專區展開電腦清單(Q9)與 SmartIT 端點連結
 *   - 點擊已裝 / 推算需要台數開啟抽屜並依對應 state 篩選電腦清單
 *   - 抽屜公司狀態表單:暫緩必填原因、切換觀察中勾選建立事件單、樂觀鎖 version 送出、無寫入權限隱藏編輯表單與更新鈕
 *   - 非同步 seq 防護:舊清單回應較晚到達不會覆蓋較新的搜尋結果
 */
import { flushPromises, mount } from '@vue/test-utils';
import { reactive } from 'vue';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  KbCatalogDetailResponse,
  KbCatalogItemView,
  KbCatalogListResponse,
  KbEndpointsResponse,
  KbStatusHistoryRecord,
} from '@/api/kbCatalog';
import KbCatalogTab from '@/components/endpoints/KbCatalogTab.vue';
import { useKbCatalog } from '@/composables/useKbCatalog';
import WinUpdate from '@/pages/smartit/WinUpdate.vue';
import ui from '@/ui';
import { toast } from '@/ui/feedback';

const perms = vi.hoisted(() => ({
  kbCatalogRead: true,
  winUpdateKbMark: true,
  kbCatalogWrite: true,
  incidentWrite: true,
  endpointMark: true,
  aiUse: false,
}));

const routeState = vi.hoisted(() => ({
  path: '/smartit/winupdate',
  query: {} as Record<string, string>,
}));

const reactiveRoute = reactive(routeState);

vi.mock('vue-router', () => ({
  useRoute: () => reactiveRoute,
  useRouter: () => ({ push: vi.fn() }),
  RouterLink: {
    name: 'RouterLink',
    props: ['to'],
    template: '<a class="router-link-stub" :data-to="JSON.stringify(to)"><slot /></a>',
  },
}));

vi.mock('@/api/gateway', async (orig) => {
  const real = await orig<typeof import('@/api/gateway')>();
  return {
    ...real,
    can: (code: string) => {
      if (code === 'netops.kb-catalog.read') return perms.kbCatalogRead;
      if (code === 'netops.winupdate-kb.mark') return perms.winUpdateKbMark;
      if (code === 'netops.kb-catalog.write') return perms.kbCatalogWrite;
      if (code === 'netops.incident-page.write' || code === 'netops.incident.write') return perms.incidentWrite;
      if (code === 'netops.winupdate-page.mark' || code === 'netops.endpoint-mark.write') return perms.endpointMark;
      if (code === 'netops.ai.use') return perms.aiUse;
      return true;
    },
  };
});

vi.mock('@/ui/feedback', async (orig) => {
  const real = await orig<typeof import('@/ui/feedback')>();
  return {
    ...real,
    toast: {
      success: vi.fn(),
      info: vi.fn(),
      warning: vi.fn(),
      error: vi.fn(),
      fromError: vi.fn(),
    },
  };
});

const kbMocks = vi.hoisted(() => ({
  list: vi.fn(),
  get: vi.fn(),
  endpoints: vi.fn(),
  history: vi.fn(),
  setStatus: vi.fn(),
  refresh: vi.fn(),
  exportCsv: vi.fn(),
}));

vi.mock('@/api/kbCatalog', async (orig) => {
  const real = await orig<typeof import('@/api/kbCatalog')>();
  return {
    ...real,
    kbCatalogApi: {
      list: kbMocks.list,
      get: kbMocks.get,
      endpoints: kbMocks.endpoints,
      history: kbMocks.history,
      setStatus: kbMocks.setStatus,
      refresh: kbMocks.refresh,
      exportCsv: kbMocks.exportCsv,
    },
  };
});

const epMocks = vi.hoisted(() => ({
  summary: vi.fn(),
  list: vi.fn(),
  advice: vi.fn(),
}));

vi.mock('@/api/endpoints', async (orig) => {
  const real = await orig<typeof import('@/api/endpoints')>();
  return {
    ...real,
    endpointApi: {
      ...real.endpointApi,
      summary: epMocks.summary,
      list: epMocks.list,
      advice: epMocks.advice,
    },
  };
});

function sampleKb(over: Partial<KbCatalogItemView> = {}): KbCatalogItemView {
  return {
    kb: 'KB5135566',
    title: '2026-Dec 累積安全性更新 KB5135566（Windows 11 24H2）',
    category: 'os-quality',
    isLcu: true,
    publishedAt: '2026-12-08',
    products: ['Windows 11 Version 24H2 for x64-based Systems'],
    supersedes: ['KB5132061'],
    supersededBy: [],
    cveCount: 3,
    cves: [{ cve: 'CVE-2026-90001', severity: 'critical', title: 'Kernel RCE' }],
    maxSeverity: 'critical',
    infoUrl: 'https://catalog.update.microsoft.com/v7/site/Search.aspx?q=KB5135566',
    source: 'msrc+smartit',
    releaseId: '2026-Dec',
    updatedAt: '2026-12-14T02:00:00.000Z',
    companyStatus: {
      status: 'observing',
      reason: '新發布累積更新自動進入觀察中（Q11）',
      until: null,
      expired: false,
      incidentId: null,
      updatedAt: '2026-12-14T02:00:00.000Z',
      updatedBy: { emp: 'system', name: '系統自動' },
      version: '0000000000000001',
    },
    installedCount: 12,
    neededCount: 8,
    failedCount: 1,
    osBreakdown: [
      { product: 'Windows 11 Pro', version: '24H2', family: 'win11', installed: 12, needed: 8, failed: 1, total: 21 },
    ],
    knownIssues: [
      {
        id: 'ms-5112',
        title: 'USB printer issue',
        status: 'confirmed',
        sourceUrl: 'https://learn.microsoft.com/en-us/windows/release-health/status-windows-11-24h2',
      },
    ],
    knownIssueCount: 1,
    ...over,
  };
}

function sampleListResponse(items: KbCatalogItemView[] = [sampleKb()]): KbCatalogListResponse {
  return {
    summary: {
      totalKbs: items.length,
      newThisMonth: 1,
      observing: 1,
      approved: 0,
      paused: 0,
      recalled: 0,
      withKnownIssues: 1,
      win7UnsupportedCount: 2,
    },
    items,
    total: items.length,
    page: 1,
    pageSize: 50,
    legacyUnsupported: {
      count: 2,
      recommendation: 'Windows 7 已停止支援，建議優先汰換或升級。',
      items: [
        {
          id: 'w7-1',
          computerName: 'OLD-WIN7-01',
          ip: '10.10.112.91',
          osProduct: 'Windows 7 Professional',
          osBuild: '7601',
          department: '管理部',
          agentLastCheckAt: '2026-12-10T08:00:00+08:00',
        },
      ],
    },
    sources: {
      estimationNote: '依 SmartIT 安裝紀錄推算',
      msrc: {
        state: 'ready',
        fetchedAt: '2026-12-14T02:00:00.000Z',
        lastError: null,
        lastErrorAt: null,
        releaseIds: ['2026-Dec', '2026-Nov'],
        releasesOk: 2,
        releasesTotal: 2,
      },
      smartit: {
        available: true,
        reason: 'ok',
        generatedAt: '2026-12-14T02:05:00.000Z',
        notice: null,
      },
      knownIssues: {
        state: 'ready',
        fetchedAt: '2026-12-14T02:00:00.000Z',
        lastError: null,
      },
    },
  };
}

function sampleDetailResponse(): KbCatalogDetailResponse {
  return {
    ...sampleKb(),
    history: [
      {
        id: 1,
        kb: 'KB5135566',
        fromStatus: null,
        toStatus: 'observing',
        reason: '新發布累積更新自動進入觀察中（Q11）',
        until: null,
        incidentId: null,
        by: { emp: 'system', name: '系統自動' },
        at: '2026-12-14T02:00:00.000Z',
        meta: null,
      },
    ],
    sources: sampleListResponse().sources,
  };
}

function sampleEndpointsResponse(): KbEndpointsResponse {
  return {
    kb: 'KB5135566',
    estimationNote: '依 SmartIT 安裝紀錄推算',
    smartitAvailable: true,
    smartitNotice: null,
    items: [
      {
        id: 'pc-2',
        computerName: 'IT-NB-02',
        ip: '10.10.112.22',
        osProduct: 'Windows 11 Pro',
        osVersion: '24H2',
        osFamily: 'win11',
        osBuild: '26100.2000',
        userAccount: 'S112010',
        userName: '王小華',
        department: '資訊部',
        agentOnline: true,
        agentLastCheckAt: '2026-12-14T09:00:00+08:00',
        state: 'needed',
      },
    ],
    total: 1,
    page: 1,
    pageSize: 50,
  };
}

const RouterLinkStub = {
  name: 'RouterLink',
  props: ['to'],
  template: '<a class="router-link-stub" :data-to="JSON.stringify(to)"><slot /></a>',
};

const globalMountOpts = {
  plugins: [ui],
  stubs: {
    teleport: true,
    RouterLink: RouterLinkStub,
  },
};

describe('KB-1c KB 目錄分頁與明細抽屜掛載測試', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    perms.kbCatalogRead = true;
    perms.winUpdateKbMark = true;
    perms.kbCatalogWrite = true;
    perms.incidentWrite = true;
    reactiveRoute.query = {};

    kbMocks.list.mockResolvedValue(sampleListResponse());
    kbMocks.get.mockResolvedValue(sampleDetailResponse());
    kbMocks.endpoints.mockResolvedValue(sampleEndpointsResponse());
    kbMocks.history.mockResolvedValue({ kb: 'KB5135566', items: sampleDetailResponse().history });
    kbMocks.setStatus.mockResolvedValue({
      kb: 'KB5135566',
      companyStatus: {
        ...sampleKb().companyStatus,
        status: 'paused',
        reason: '等待印表機修補',
        version: '0000000000000002',
      },
      createdIncidentId: null,
    });
    kbMocks.refresh.mockResolvedValue({
      accepted: true,
      startedAt: '2026-12-14T03:00:00.000Z',
      retryAfter: 600,
    });

    epMocks.summary.mockResolvedValue({
      generatedAt: '2026-12-14T02:00:00Z',
      lastError: null,
      today: '2026-12-14',
      rules: { behindDays: 45, expiringDays: 180, staleDays: 30, failedDays: 30 },
      total: 1,
      byStatus: { eol: 0, expiring: 0, behind: 0, ok: 1, unknown: 0 },
      osFailedPcs: 0,
      failedPcsByCategory: {},
      agentStale: 0,
      inventoryStale: 0,
      esuLikely: 0,
      marked: { exception: 0, tracking: 0, notified: 0, replace: 0, done: 0, expired: 0 },
      unmarkedAttention: 0,
      osRows: [],
      topFailed: [],
      zone: { configured: false, total: 0, needsAttention: 0, deptCodes: [], namePatterns: [] },
    });
    epMocks.list.mockResolvedValue({ items: [], total: 0, page: 1, pageSize: 50, generatedAt: '2026-12-14T02:00:00Z', lastError: null });
    epMocks.advice.mockResolvedValue({ enabled: false, state: 'idle', runningBy: null, runningStartedAt: null, lastError: null, latest: null, history: [] });
  });

  it('WinUpdate 頁可切換至「KB 目錄」分頁,且完全不含 WSUS 指標或欄位並顯示推算與僅記錄註明', async () => {
    const w = mount(WinUpdate, { global: globalMountOpts });
    await flushPromises();
    const tabBtn = w.findAll('button[role="tab"]').find((b) => b.text().includes('KB 目錄'));
    expect(tabBtn).toBeTruthy();
    await tabBtn!.trigger('click');
    await flushPromises();

    const text = w.text();
    expect(text).toContain('KB5135566');
    expect(text).toContain('依 SmartIT 安裝紀錄推算');
    expect(text).toContain('目前只記錄，派送功能上線後才會作用');
    expect(text).not.toContain('WSUS');
    expect(text).toContain('停止支援（Windows 7）');
  });

  it('點擊推算需要台數開啟抽屜並查 needed 端點;Windows 7 專區可展開顯示電腦清單', async () => {
    const w = mount(KbCatalogTab, { global: globalMountOpts });
    await flushPromises();

    // 展開 Windows 7 停止支援區(Q9)
    const expandBtn = w.findAll('button').find((b) => b.text().includes('展開電腦清單'));
    expect(expandBtn).toBeTruthy();
    await expandBtn!.trigger('click');
    expect(w.text()).toContain('OLD-WIN7-01');

    // 點擊推算需要台數(8)
    const numBtns = w.findAll('button.num-link');
    const neededBtn = numBtns.find((b) => b.text().trim() === '8');
    expect(neededBtn).toBeTruthy();
    await neededBtn!.trigger('click');
    await flushPromises();

    expect(kbMocks.get).toHaveBeenCalledWith('KB5135566');
    expect(kbMocks.endpoints).toHaveBeenCalledWith(
      'KB5135566',
      expect.objectContaining({ state: 'needed' }),
    );
    expect(w.text()).toContain('IT-NB-02');
    expect(w.text()).toContain('USB printer issue');
  });

  it('抽屜狀態表單:暫緩未填原因擋下;填原因後送出帶 version 樂觀鎖;無寫權限隱藏更新與編輯表單', async () => {
    const w = mount(KbCatalogTab, { global: globalMountOpts });
    await flushPromises();
    await w.find('tbody tr.click').trigger('click');
    await flushPromises();

    // 切換狀態為 paused 且清空原因 → 應驗證擋下不呼叫 API
    const drawer = w.findComponent({ name: 'KbDetailDrawer' });
    const selects = drawer.findAll('select');
    await selects[0]!.setValue('paused');
    const textarea = drawer.find('textarea');
    await textarea.setValue('');
    const saveBtn = drawer.findAll('button').find((b) => b.text().includes('儲存狀態'));
    expect(saveBtn).toBeTruthy();
    await saveBtn!.trigger('click');
    expect(kbMocks.setStatus).not.toHaveBeenCalled();
    expect(drawer.text()).toContain('必須填寫原因');

    // 填寫原因後送出
    await textarea.setValue('等待印表機修補');
    await saveBtn!.trigger('click');
    await flushPromises();
    expect(kbMocks.setStatus).toHaveBeenCalledWith(
      'KB5135566',
      expect.objectContaining({
        status: 'paused',
        version: '0000000000000001',
        reason: '等待印表機修補',
      }),
    );

    // 無按鈕權限(UI.winUpdateKbMark=false,即使 API.kbCatalogWrite=true)時隱藏「更新 MSRC 目錄」與「儲存狀態」(!317)
    perms.winUpdateKbMark = false;
    perms.kbCatalogWrite = true;
    const ro = mount(KbCatalogTab, { global: globalMountOpts });
    await flushPromises();
    expect(ro.text()).not.toContain('更新 MSRC 目錄');
    await ro.find('tbody tr.click').trigger('click');
    await flushPromises();
    expect(ro.text()).not.toContain('儲存狀態');
  });

  it('!316 M2 / !317:更新目錄提示非同步送出、過期 until 預填留空、route.query 響應式切換分頁', async () => {
    // 1. 按下「更新 MSRC 目錄」顯示非同步提示且不重載清單
    const w = mount(KbCatalogTab, { global: globalMountOpts });
    await flushPromises();
    const listCallsBefore = kbMocks.list.mock.calls.length;
    const refreshBtn = w.findAll('button').find((b) => b.text().includes('更新 MSRC 目錄'));
    expect(refreshBtn).toBeTruthy();
    await refreshBtn!.trigger('click');
    await flushPromises();
    expect(kbMocks.refresh).toHaveBeenCalledTimes(1);
    expect(toast.info).toHaveBeenCalledWith('已送出，約 1–2 分鐘後重新整理查看資料日期');
    expect(kbMocks.list.mock.calls.length).toBe(listCallsBefore);

    // 2. 過期的 until 預填留空
    kbMocks.get.mockResolvedValueOnce({
      ...sampleDetailResponse(),
      companyStatus: {
        ...sampleDetailResponse().companyStatus,
        status: 'paused',
        reason: '舊暫緩',
        until: '2020-01-01',
        expired: true,
      },
    });
    await w.find('tbody tr.click').trigger('click');
    await flushPromises();
    const dateInput = w.find('input[type="date"]');
    expect((dateInput.element as HTMLInputElement).value).toBe('');

    // 3. WinUpdate.vue watch(route.query) 響應式切換至 KB 目錄並開啟指定 KB
    const page = mount(WinUpdate, { global: globalMountOpts });
    await flushPromises();
    expect(page.findComponent(KbCatalogTab).exists()).toBe(false);
    reactiveRoute.query = { tab: 'catalog', kb: 'KB5135566' };
    await flushPromises();
    expect(page.findComponent(KbCatalogTab).exists()).toBe(true);
    expect(kbMocks.get).toHaveBeenCalledWith('KB5135566');
  });

  it('seq 競態防護:清單、明細、電腦清單、歷程與 saveStatus 舊請求晚回時均不覆蓋新結果(!317)', async () => {
    // 1. 清單 seq
    let resolveFirst!: (v: KbCatalogListResponse) => void;
    let resolveSecond!: (v: KbCatalogListResponse) => void;
    kbMocks.list
      .mockImplementationOnce(() => new Promise<KbCatalogListResponse>((r) => (resolveFirst = r)))
      .mockImplementationOnce(() => new Promise<KbCatalogListResponse>((r) => (resolveSecond = r)));

    const kbA = sampleKb({ kb: 'KB5111111', title: 'KB-A 舊明細' });
    const kbB = sampleKb({ kb: 'KB5222222', title: 'KB-B 新明細' });
    const w = mount(KbCatalogTab, { global: globalMountOpts });
    const searchBtn = w.findAll('button').find((b) => b.text().trim() === '查詢');
    await searchBtn!.trigger('click');

    resolveSecond(sampleListResponse([kbA, kbB]));
    await flushPromises();
    expect(w.text()).toContain('KB5222222');

    resolveFirst(sampleListResponse([sampleKb({ kb: 'KB5000000', title: '過期舊清單' })]));
    await flushPromises();
    expect(w.text()).toContain('KB5222222');
    expect(w.text()).not.toContain('過期舊清單');

    // 2. 明細 seq + 電腦清單 seq(openDetail 開頭遞增 endpointsSeq)
    let resolveDetailA!: (v: KbCatalogDetailResponse) => void;
    let resolveDetailB!: (v: KbCatalogDetailResponse) => void;
    let resolveEpA!: (v: KbEndpointsResponse) => void;
    let resolveEpB!: (v: KbEndpointsResponse) => void;

    kbMocks.get
      .mockImplementationOnce(() => new Promise<KbCatalogDetailResponse>((r) => (resolveDetailA = r)))
      .mockImplementationOnce(() => new Promise<KbCatalogDetailResponse>((r) => (resolveDetailB = r)));
    kbMocks.endpoints
      .mockImplementationOnce(() => new Promise<KbEndpointsResponse>((r) => (resolveEpA = r)))
      .mockImplementationOnce(() => new Promise<KbEndpointsResponse>((r) => (resolveEpB = r)));

    const rows = w.findAll('tbody tr.click');
    await rows[0]!.trigger('click');
    await rows[1]!.trigger('click');

    // B 明細先回、A 明細晚回 → 抽屜仍顯示 B
    const drawer = w.findComponent({ name: 'KbDetailDrawer' });
    resolveDetailB({ ...sampleDetailResponse(), ...kbB });
    await flushPromises();
    expect(drawer.text()).toContain('KB-B 新明細');
    resolveDetailA({ ...sampleDetailResponse(), ...kbA });
    await flushPromises();
    expect(drawer.text()).toContain('KB-B 新明細');
    expect(drawer.text()).not.toContain('KB-A 舊明細');

    // 切換 B 抽屜內電腦清單篩選:第二次先回、第一次晚回
    const epStateSelect = drawer.findAll('select')[1]!;
    await epStateSelect.setValue('installed');
    resolveEpB({
      ...sampleEndpointsResponse(),
      kb: 'KB5222222',
      items: [{ ...sampleEndpointsResponse().items[0]!, computerName: 'NEW-EP-B' }],
    });
    await flushPromises();
    expect(drawer.text()).toContain('NEW-EP-B');
    resolveEpA({
      ...sampleEndpointsResponse(),
      kb: 'KB5222222',
      items: [{ ...sampleEndpointsResponse().items[0]!, computerName: 'STALE-EP-A' }],
    });
    await flushPromises();
    expect(drawer.text()).toContain('NEW-EP-B');
    expect(drawer.text()).not.toContain('STALE-EP-A');

    // 3. 歷程 seq + openDetail 作廢舊歷程 + saveStatus detailSeq 防護
    const c = useKbCatalog();
    let resolveHist1!: (v: { kb: string; items: KbStatusHistoryRecord[] }) => void;
    let resolveHist2!: (v: { kb: string; items: KbStatusHistoryRecord[] }) => void;
    kbMocks.history
      .mockImplementationOnce(() => new Promise((r) => (resolveHist1 = r)))
      .mockImplementationOnce(() => new Promise((r) => (resolveHist2 = r)));

    const h1 = c.loadHistory('KB5111111');
    const h2 = c.loadHistory('KB5222222');
    resolveHist2({
      kb: 'KB5222222',
      items: [{ ...sampleDetailResponse().history[0]!, kb: 'KB5222222', reason: '新歷程' }],
    });
    await h2;
    resolveHist1({
      kb: 'KB5111111',
      items: [{ ...sampleDetailResponse().history[0]!, kb: 'KB5111111', reason: '舊歷程' }],
    });
    await h1;
    expect(c.historyItems.value[0]?.reason).toBe('新歷程');

    // saveStatus 期間切換抽屜至 KB-B:saveStatus 的後續 get 不得覆蓋 KB-B
    let resolveSave!: (v: unknown) => void;
    kbMocks.get.mockResolvedValueOnce({ ...sampleDetailResponse(), ...kbA });
    kbMocks.endpoints.mockResolvedValueOnce(sampleEndpointsResponse());
    await c.openDetail('KB5111111');
    kbMocks.setStatus.mockImplementationOnce(() => new Promise((r) => (resolveSave = r)));
    kbMocks.list.mockResolvedValueOnce(sampleListResponse([kbA, kbB]));
    const savePromise = c.saveStatus('KB5111111', { status: 'approved', version: '0000000000000001' });

    // 儲存尚未回來前切換抽屜至 KB-B
    kbMocks.get.mockResolvedValueOnce({ ...sampleDetailResponse(), ...kbB });
    kbMocks.endpoints.mockResolvedValueOnce(sampleEndpointsResponse());
    await c.openDetail('KB5222222');
    expect(c.detail.value?.kb).toBe('KB5222222');

    // 舊的 saveStatus 完成,不應蓋掉目前開啟的 KB5222222
    resolveSave({
      kb: 'KB5111111',
      companyStatus: { ...kbA.companyStatus, status: 'approved', version: '0000000000000002' },
      createdIncidentId: null,
    });
    await savePromise;
    expect(c.detail.value?.kb).toBe('KB5222222');
  });
});
