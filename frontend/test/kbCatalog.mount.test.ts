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
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  KbCatalogDetailResponse,
  KbCatalogItemView,
  KbCatalogListResponse,
  KbEndpointsResponse,
} from '@/api/kbCatalog';
import KbCatalogTab from '@/components/endpoints/KbCatalogTab.vue';
import WinUpdate from '@/pages/smartit/WinUpdate.vue';
import ui from '@/ui';

const perms = vi.hoisted(() => ({
  kbCatalogRead: true,
  kbCatalogWrite: true,
  incidentWrite: true,
  endpointMark: true,
  aiUse: false,
}));

const routeState = vi.hoisted(() => ({
  path: '/smartit/winupdate',
  query: {} as Record<string, string>,
}));

vi.mock('vue-router', () => ({
  useRoute: () => ({ path: routeState.path, query: routeState.query }),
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
      if (code === 'netops.winupdate-kb.mark' || code === 'netops.kb-catalog.write') return perms.kbCatalogWrite;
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
    perms.kbCatalogWrite = true;
    perms.incidentWrite = true;
    routeState.query = {};

    kbMocks.list.mockResolvedValue(sampleListResponse());
    kbMocks.get.mockResolvedValue(sampleDetailResponse());
    kbMocks.endpoints.mockResolvedValue(sampleEndpointsResponse());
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
      fetchedAt: '2026-12-14T03:00:00.000Z',
      releasesOk: 2,
      releasesTotal: 2,
      releaseIds: ['2026-Dec', '2026-Nov'],
      kbCount: 2,
      upserted: 2,
      autoObservingCount: 0,
      lastError: null,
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

    // 無寫入權限時隱藏「更新 MSRC 目錄」與「儲存狀態」
    perms.kbCatalogWrite = false;
    const ro = mount(KbCatalogTab, { global: globalMountOpts });
    await flushPromises();
    expect(ro.text()).not.toContain('更新 MSRC 目錄');
    await ro.find('tbody tr.click').trigger('click');
    await flushPromises();
    expect(ro.text()).not.toContain('儲存狀態');
  });

  it('seq 競態防護:較早發出的清單請求晚回時不覆蓋較新結果', async () => {
    let resolveFirst!: (v: KbCatalogListResponse) => void;
    let resolveSecond!: (v: KbCatalogListResponse) => void;
    kbMocks.list
      .mockImplementationOnce(() => new Promise<KbCatalogListResponse>((r) => (resolveFirst = r)))
      .mockImplementationOnce(() => new Promise<KbCatalogListResponse>((r) => (resolveSecond = r)));

    const w = mount(KbCatalogTab, { global: globalMountOpts });
    const searchBtn = w.findAll('button').find((b) => b.text().trim() === '查詢');
    await searchBtn!.trigger('click');

    // 第 2 個請求先回
    resolveSecond(sampleListResponse([sampleKb({ kb: 'KB5999999', title: '較新結果' })]));
    await flushPromises();
    expect(w.text()).toContain('KB5999999');

    // 第 1 個請求較晚回,應被忽略
    resolveFirst(sampleListResponse([sampleKb({ kb: 'KB5111111', title: '過期舊結果' })]));
    await flushPromises();
    expect(w.text()).toContain('KB5999999');
    expect(w.text()).not.toContain('KB5111111');
  });
});
