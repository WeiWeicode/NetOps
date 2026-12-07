// @vitest-environment happy-dom
/**
 * IR-2 事件處理頁 mount 測試:
 *   - 4 張 KPI 卡片、清單表格、新增事件單按鈕(admin 可見 / viewer 隱藏)
 *   - 點列開啟詳情抽屜:迷你時間線、證據卡片(過期連結灰掉)、不可變時間軸(無編輯/刪除鈕)、新增紀錄與版本衝突 409 提示
 */
import { flushPromises, mount } from '@vue/test-utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { reactive } from 'vue';
import ui from '@/ui';
import { ApiError } from '@/api/gateway';
import type { IncidentDetail, IncidentListResponse, IncidentStats } from '@/api/incident';
import Incidents from '@/pages/ops/Incidents.vue';

const perms = vi.hoisted(() => ({ write: true }));
const mockRouter = vi.hoisted(() => ({ push: vi.fn(), replace: vi.fn() }));
const mockRoute = reactive<{ query: Record<string, string | undefined> }>({ query: {} });

vi.mock('vue-router', () => ({
  useRouter: () => mockRouter,
  useRoute: () => mockRoute,
}));

vi.mock('@/api/gateway', async (orig) => {
  const real = await orig<typeof import('@/api/gateway')>();
  return {
    ...real,
    can: (code: string) => {
      if (code === 'netops.incident-page.write' || code === 'netops.incident.write') return perms.write;
      return true;
    },
  };
});

const apiMocks = vi.hoisted(() => ({
  list: vi.fn(),
  stats: vi.fn(),
  get: vi.fn(),
  create: vi.fn(),
  update: vi.fn(),
  addEntry: vi.fn(),
}));

vi.mock('@/api/incident', async (orig) => {
  const real = await orig<typeof import('@/api/incident')>();
  return {
    ...real,
    incidentApi: {
      ...real.incidentApi,
      list: apiMocks.list,
      stats: apiMocks.stats,
      get: apiMocks.get,
      create: apiMocks.create,
      update: apiMocks.update,
      addEntry: apiMocks.addEntry,
    },
  };
});

const SAMPLE_DETAIL: IncidentDetail = {
  id: 'INC-2026-0001',
  title: '203.0.113.5 掃描內網',
  severity: 'high',
  category: 'scan',
  status: 'open',
  sources: ['pa'],
  keys: [{ type: 'ip', value: '203.0.113.5' }],
  occurredFrom: '2026-12-03T01:00:00.000Z',
  occurredTo: '2026-12-03T02:00:00.000Z',
  assignee: null,
  openedAt: '2026-12-03T02:30:00.000Z',
  openedBy: { emp: 'S112009', name: '王網管' },
  resolvedAt: null,
  resolution: null,
  rootCause: null,
  updatedAt: '2026-12-03T02:30:00.000Z',
  updatedByEmp: 'S112009',
  version: '0000000000000001',
  evidence: [
    {
      id: 1,
      source: 'pa',
      kind: 'log',
      eventFrom: '2025-01-01T00:00:00.000Z',
      eventTo: '2025-01-01T01:00:00.000Z',
      summary: '超過 30 天的舊 log 快照',
      data: { ip: '203.0.113.5' },
      link: '/firewall/search?ip=203.0.113.5',
      capturedAt: '2025-01-01T02:00:00.000Z',
      capturedBy: { emp: 'S112009', name: '王網管' },
    },
  ],
  entries: [
    { id: 1, at: '2026-12-03T02:30:00.000Z', by: { emp: 'S112009', name: '王網管' }, type: 'status', text: '建立事件單', meta: { to: 'open' } },
  ],
};

const SAMPLE_LIST: IncidentListResponse = { items: [SAMPLE_DETAIL], total: 1, page: 1, pageSize: 20 };
const SAMPLE_STATS: IncidentStats = {
  opened: 3,
  resolved: 1,
  open: 1,
  investigating: 1,
  falsePositive: 0,
  avgResolveMinutes: 60,
  byCategory: {},
  bySeverity: {},
  bySource: {},
};

describe('Incidents.vue(IR-2)', () => {
  beforeEach(() => {
    perms.write = true;
    mockRoute.query = {};
    vi.clearAllMocks();
    apiMocks.list.mockResolvedValue(SAMPLE_LIST);
    apiMocks.stats.mockResolvedValue(SAMPLE_STATS);
    apiMocks.get.mockResolvedValue(structuredClone(SAMPLE_DETAIL));
  });

  afterEach(() => {
    document.body.innerHTML = '';
  });

  it('admin 可看 4 張 KPI、新增按鈕、點列開抽屜看迷你時間線與過期證據灰掉,且 409 顯示版本衝突', async () => {
    apiMocks.update.mockRejectedValueOnce(new ApiError(409, 'NETOPS_INCIDENT_VERSION_CONFLICT', '版本衝突', 'req-1'));
    const w = mount(Incidents, { global: { plugins: [ui] }, attachTo: document.body });
    await flushPromises();

    expect(w.text()).toContain('未結案');
    expect(w.text()).toContain('處理中');
    expect(w.text()).toContain('本週新增');
    expect(w.text()).toContain('本週結案');
    expect(w.text()).toContain('新增事件單');
    expect(w.text()).toContain('INC-2026-0001');

    // 點擊事件列開啟詳情抽屜
    await w.find('tr.inc-row').trigger('click');
    await flushPromises();

    const bodyText = document.body.textContent ?? '';
    expect(bodyText).toContain('處理歷程時間線');
    expect(bodyText).toContain('回原頁查詢(已超過保留期限)');
    expect(bodyText).toContain('稽核紀錄不可修改');
    expect(bodyText).toContain('開始處理');

    // 觸發 409 版本衝突
    const startBtn = Array.from(document.body.querySelectorAll('button')).find((b) => b.textContent?.includes('開始處理'));
    expect(startBtn).toBeTruthy();
    startBtn!.click();
    await flushPromises();
    expect(document.body.textContent).toContain('此事件單已被其他人修改(版本衝突)');

    w.unmount();
  });

  it('viewer 隱藏「新增事件單」與抽屜內狀態 / 新增紀錄按鈕', async () => {
    perms.write = false;
    const w = mount(Incidents, { global: { plugins: [ui] }, attachTo: document.body });
    await flushPromises();

    expect(w.text()).not.toContain('新增事件單');
    await w.find('tr.inc-row').trigger('click');
    await flushPromises();

    const bodyText = document.body.textContent ?? '';
    expect(bodyText).toContain('處理歷程時間線');
    expect(bodyText).not.toContain('開始處理');
    expect(bodyText).not.toContain('新增紀錄');

    w.unmount();
  });

  it('B11:網址帶 ?id=INC-2026-0001 自動開抽屜(viewer 唯讀可看),關閉抽屜移除網址參數', async () => {
    perms.write = false;
    mockRoute.query = { id: 'INC-2026-0001' };
    const w = mount(Incidents, { global: { plugins: [ui] }, attachTo: document.body });
    await flushPromises();

    expect(apiMocks.get).toHaveBeenCalledWith('INC-2026-0001');
    const bodyText = document.body.textContent ?? '';
    expect(bodyText).toContain('INC-2026-0001');
    expect(bodyText).toContain('處理歷程時間線');
    expect(bodyText).not.toContain('開始處理');

    // 關閉抽屜 → router.replace 移除 id
    const closeBtn = document.body.querySelector('button.g-drawer__close') as HTMLButtonElement | null;
    expect(closeBtn).toBeTruthy();
    closeBtn!.click();
    await flushPromises();
    expect(mockRouter.replace).toHaveBeenCalledWith({ query: {} });

    w.unmount();
  });

  it('B11:網址帶非法 id 格式時顯示明確錯誤提示且不呼叫 API,不影響清單', async () => {
    mockRoute.query = { id: 'bad-id!!' };
    const w = mount(Incidents, { global: { plugins: [ui] }, attachTo: document.body });
    await flushPromises();
    expect(apiMocks.get).not.toHaveBeenCalled();
    expect(document.body.textContent).toContain('事件單編號格式不正確');
    expect(w.text()).toContain('INC-2026-0001');
    w.unmount();
  });

  it('B11:網址帶不存在的單號(404)時顯示後端錯誤提示,清單維持正常', async () => {
    mockRoute.query = { id: 'INC-2026-9999' };
    apiMocks.get.mockRejectedValueOnce(new ApiError(404, 'NETOPS_INCIDENT_NOT_FOUND', '找不到事件單 INC-2026-9999', 'req-404'));
    const w = mount(Incidents, { global: { plugins: [ui] }, attachTo: document.body });
    await flushPromises();
    expect(apiMocks.get).toHaveBeenCalledWith('INC-2026-9999');
    expect(document.body.textContent).toContain('找不到事件單 INC-2026-9999');
    expect(w.text()).toContain('INC-2026-0001');
    w.unmount();
  });
});
