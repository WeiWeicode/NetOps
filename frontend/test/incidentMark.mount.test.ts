// @vitest-environment happy-dom
/**
 * IR-4 標記入口測試:
 *   - 權限控管:無 netops.incident-page.write(viewer)不顯示按鈕;admin 顯示
 *   - 同來源未結案事件單(open-by-key):預設可併入既有事件單(addEvidence)
 *   - 另開新事件單:AD 證據防禦性移除 message 全文
 *   - 資料庫斷線 424:顯示錯誤且不丟失使用者已輸入內容
 */
import { flushPromises, mount } from '@vue/test-utils';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import ui from '@/ui';
import { ApiError } from '@/api/gateway';
import MarkButton from '@/components/incident/MarkButton.vue';
import MarkDialog, { type MarkEvidenceDraft } from '@/components/incident/MarkDialog.vue';

const perms = vi.hoisted(() => ({ write: true }));
vi.mock('vue-router', () => ({ useRouter: () => ({ push: vi.fn() }) }));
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
      openByKey: apiMocks.openByKey,
      create: apiMocks.create,
      addEvidence: apiMocks.addEvidence,
    },
  };
});

const PA_DRAFT: MarkEvidenceDraft = {
  source: 'pa',
  kind: 'threat',
  summary: 'PA 威脅 SQLi (203.0.113.5)',
  defaultTitle: '203.0.113.5 SQLi 攻擊',
  defaultSeverity: 'high',
  defaultCategory: 'threat',
  lookupKey: { type: 'ip', value: '203.0.113.5' },
  link: '/firewall/search?src=203.0.113.5',
  data: { srcIp: '203.0.113.5', threat: 'SQLi' },
};

describe('IR-4 標記入口(MarkButton / MarkDialog)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    perms.write = true;
    apiMocks.openByKey.mockResolvedValue({ items: [] });
  });

  it('無寫入權限(viewer)完全不顯示 MarkButton,有權限(admin)才顯示', () => {
    perms.write = false;
    const wViewer = mount(MarkButton, { props: { draft: PA_DRAFT }, global: { plugins: [ui] } });
    expect(wViewer.find('button').exists()).toBe(false);

    perms.write = true;
    const wAdmin = mount(MarkButton, { props: { draft: PA_DRAFT }, global: { plugins: [ui] } });
    expect(wAdmin.find('button').exists()).toBe(true);
    expect(wAdmin.text()).toContain('標記');
  });

  it('同來源已有未結案事件單時預設選擇併入,送出呼叫 addEvidence', async () => {
    apiMocks.openByKey.mockResolvedValue({
      items: [
        {
          id: 'INC-2026-0009',
          title: '同來源既有單',
          severity: 'high',
          category: 'scan',
          status: 'investigating',
          sources: ['pa'],
          keys: [],
          occurredFrom: null,
          occurredTo: null,
          assignee: null,
          openedAt: '2026-12-03T00:00:00.000Z',
          openedBy: { emp: 'S1', name: 'A' },
          resolvedAt: null,
          resolution: null,
          rootCause: null,
          updatedAt: '2026-12-03T00:00:00.000Z',
          updatedByEmp: 'S1',
          version: '0000000000000001',
        },
      ],
    });
    apiMocks.addEvidence.mockResolvedValue({ evidence: { id: 1 }, incident: { id: 'INC-2026-0009' } });

    const w = mount(MarkDialog, {
      props: { open: false, draft: PA_DRAFT },
      global: { plugins: [ui], stubs: { teleport: true } },
    });
    await w.setProps({ open: true });
    await flushPromises();

    expect(apiMocks.openByKey).toHaveBeenCalledWith('ip', '203.0.113.5');
    expect(w.text()).toContain('INC-2026-0009');

    const submitBtn = w.findAll('button').find((b) => b.text().includes('併入事件單'));
    expect(submitBtn).toBeTruthy();
    await submitBtn!.trigger('click');
    await flushPromises();

    expect(apiMocks.addEvidence).toHaveBeenCalledTimes(1);
    expect(w.emitted('marked')?.[0]).toEqual(['INC-2026-0009']);
  });

  it('AD 標記另開新單時移除 message 全文,且 424 錯誤時保留使用者已輸入內容', async () => {
    const adDraft: MarkEvidenceDraft = {
      source: 'ad',
      kind: 'log',
      summary: 'AD 4625 登入失敗',
      defaultTitle: 'AD 帳號異常',
      data: { account: 'admin', eventId: 4625, message: 'SECRET RAW MESSAGE' },
      lookupKey: { type: 'account', value: 'admin' },
    };

    // 模擬 424 斷線
    apiMocks.create.mockRejectedValueOnce(new ApiError(424, 'NETOPS_DB_UNAVAILABLE', '資料庫暫時無法連線', 'req-1'));
    const w = mount(MarkDialog, {
      props: { open: false, draft: adDraft },
      global: { plugins: [ui], stubs: { teleport: true } },
    });
    await w.setProps({ open: true });
    await flushPromises();

    const textarea = w.find('textarea');
    await textarea.setValue('這是我打到一半的說明');

    const submitBtn = w.findAll('button').find((b) => b.text().includes('建立事件單'));
    await submitBtn!.trigger('click');
    await flushPromises();

    // 424 顯示錯誤且說明內容未被清空
    expect(w.text()).toContain('資料庫暫時無法連線');
    expect((w.find('textarea').element as HTMLTextAreaElement).value).toBe('這是我打到一半的說明');

    // 第二次送出成功,確認 message 未送出
    apiMocks.create.mockResolvedValueOnce({ id: 'INC-2026-0010' });
    await submitBtn!.trigger('click');
    await flushPromises();

    const sentPayload = apiMocks.create.mock.calls[1]![0] as { evidence: { data: Record<string, unknown> }[] };
    expect('message' in sentPayload.evidence[0]!.data).toBe(false);
    expect(w.emitted('marked')?.[0]).toEqual(['INC-2026-0010']);
  });
});
