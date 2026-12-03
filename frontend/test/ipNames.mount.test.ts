// @vitest-environment happy-dom
/**
 * IP 對照表(AC3 + AV-4):
 *   - 名稱快取:收下 names、回應出現但沒有名稱的 IP 移除舊名稱、沒有 names 欄不動
 *   - GIpLabel / GTable ip 欄 / TopList:IP 旁邊顯示名稱(報讀文字含完整說明),沒有對照只顯示 IP
 *   - 單筆表單的 IP / 工號 / 部門代號檢查、lastSeenAt 超過 30 天過期判斷
 *   - IP 對照表頁:
 *     - 新欄位顯示(工號、部門代號、來源徽章、lastSeenAt > 30 天標示「可能過期」)、純文字防 XSS
 *     - 單筆新增(工號轉大寫、工號/姓名/部門/設備至少填一項)
 *     - 匯入預設合併:changed 只標出 fields 變更欄位「原本 → 新值」、before.source=manual 標示「覆蓋人工建立」、留白不變更說明、舊範本缺工號欄提示、進階「整份取代」列出 removed、NETOPS_IP_NAME_IMPORT_INVALID 提示改用合併
 *     - SmartIT 待確認:狀態顯示(未啟用 / 已啟用 / 錯誤 / 待確認)、立即比對(202 輪詢 / 429 / 503)、全部確認 / 逐筆勾選(ips) / 略過(取消) / 409 NETOPS_SMARTIT_STALE
 *     - 權限控管(netops.ip-name-page.write)
 * API 以假資料替換,不連任何服務。
 */
import { flushPromises, mount } from '@vue/test-utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { defineComponent, h } from 'vue';
import ui from '@/ui';
import { IP_LABEL_KEY } from '@/ui/ipLabel';
import { ApiError } from '@/api/gateway';
import { absorbNames, clearIpNames, ipLabel, ipNameOf } from '@/composables/ipNames';
import { codeFieldError, ipFieldError, isLastSeenStale } from '@/composables/ipNameForm';
import type { ImportPreview, IpNameEntry, SmartItPending, SmartItStatus } from '@/api/ipNames';
import GTable from '@/ui/components/GTable.vue';
import TopList from '@/components/TopList.vue';

const perms = vi.hoisted(() => ({ write: true }));
vi.mock('@/api/gateway', async (orig) => {
  const real = await orig<typeof import('@/api/gateway')>();
  return { ...real, can: (code: string) => (code === 'netops.ip-name-page.write' ? perms.write : true) };
});
const api = vi.hoisted(() => ({
  list: vi.fn(),
  create: vi.fn(),
  update: vi.fn(),
  remove: vi.fn(),
  exportFile: vi.fn(),
  template: vi.fn(),
  preview: vi.fn(),
  confirm: vi.fn(),
  discard: vi.fn(),
  smartItStatus: vi.fn(),
  smartItCompare: vi.fn(),
  smartItPending: vi.fn(),
  smartItConfirm: vi.fn(),
  smartItDiscard: vi.fn(),
}));
vi.mock('@/api/ipNames', async (orig) => {
  const real = await orig<typeof import('@/api/ipNames')>();
  return { ...real, ipNames: api };
});
const fb = vi.hoisted(() => ({
  confirm: vi.fn(),
  toast: {
    success: vi.fn(),
    info: vi.fn(),
    warning: vi.fn(),
    error: vi.fn(),
    fromError: vi.fn(),
  },
}));
vi.mock('@/ui/feedback', async (orig) => {
  const real = await orig<typeof import('@/ui/feedback')>();
  return { ...real, confirm: fb.confirm, toast: fb.toast };
});
// CR-05:mock 網段配對查詢,不連線 localhost:3000
vi.mock('@/composables/useSegmentPairing', () => ({
  useSegmentLookup: () => ({
    available: false,
    segmentOf: () => null,
  }),
}));

const L = (name: string, department = '', device = '', deviceType = '') => ({ name, department, device, deviceType });
const provide = { [IP_LABEL_KEY as symbol]: ipLabel };

afterEach(() => {
  clearIpNames();
  vi.useRealTimers();
  document.body.innerHTML = '';
});

describe('名稱快取與表單檢查', () => {
  it('收下 names;回應出現但沒有名稱的 IP 移除舊名稱;沒有 names 欄不動', () => {
    absorbNames({ items: [{ src: '10.1.1.5', dst: '8.8.8.8' }], names: { '10.1.1.5': L('王小明', '資訊處') } });
    expect(ipNameOf('10.1.1.5')?.name).toBe('王小明');
    absorbNames({ items: [{ src: '10.1.1.5' }] });
    expect(ipNameOf('10.1.1.5')?.name).toBe('王小明');
    absorbNames({ items: [{ src: '10.1.1.5' }], names: {} });
    expect(ipNameOf('10.1.1.5')).toBeUndefined();
    absorbNames({ names: { 'not-ip': L('x'), '10.1.1.6': 'bad' } });
    expect(ipNameOf('10.1.1.6')).toBeUndefined();
  });

  it('ipLabel:短文字用姓名,沒有時設備名稱或部門;title 含部門與設備', () => {
    absorbNames({ names: { '10.1.1.5': L('王小明', '資訊處', 'NB-01', '筆電'), '10.1.2.0': L('', '機房', '') } });
    expect(ipLabel('10.1.1.5')).toEqual({ text: '王小明', title: '王小明 · 資訊處 · NB-01(筆電)' });
    expect(ipLabel('10.1.2.0')).toEqual({ text: '機房', title: '機房' });
    expect(ipLabel('8.8.8.8')).toBeUndefined();
  });

  it('ipFieldError / codeFieldError / isLastSeenStale', () => {
    for (const ok of ['10.1.1.5', '10.1.1.0/24', '0.0.0.0/0', ' 10.1.1.5／32 ']) expect(ipFieldError(ok)).toBe('');
    for (const bad of ['', '10.1.1', '010.1.1.1', '10.1.1.1/33', '::1', '10.1.1.256']) expect(ipFieldError(bad)).not.toBe('');
    expect(codeFieldError('S101027', '工號')).toBe('');
    expect(codeFieldError('GV112001', '工號')).toBe('');
    expect(codeFieldError('S101 027', '工號')).not.toBe('');
    const now = Date.parse('2026-12-02T00:00:00Z');
    expect(isLastSeenStale(null, now)).toBe(false);
    expect(isLastSeenStale('2026-11-20T00:00:00Z', now)).toBe(false);
    expect(isLastSeenStale('2026-10-01T00:00:00Z', now)).toBe(true);
  });
});

describe('IP 旁邊顯示名稱', () => {
  it('GTable 的 ip 欄:有對照顯示名稱與報讀文字,沒有只顯示 IP', () => {
    absorbNames({ names: { '10.1.1.5': L('王小明', '資訊處') } });
    const w = mount(GTable, {
      props: { columns: [{ key: 'src', label: '來源', mono: true, ip: true }], rows: [{ id: 1, src: '10.1.1.5' }, { id: 2, src: '8.8.8.8' }], rowKey: 'id' },
      global: { plugins: [ui], provide },
    });
    const cells = w.findAll('td');
    expect(cells[0]!.text()).toContain('10.1.1.5');
    expect(cells[0]!.text()).toContain('王小明');
    expect(cells[0]!.find('.sr-only').text()).toContain('資訊處');
    expect(cells[0]!.find('.g-ip').attributes('title')).toBe('10.1.1.5:王小明 · 資訊處');
    expect(cells[1]!.text()).toBe('8.8.8.8');
  });

  it('沒有注入查詢函式時只顯示 IP(ui 不依賴應用)', () => {
    absorbNames({ names: { '10.1.1.5': L('王小明') } });
    const w = mount(defineComponent({ render: () => h(GTable, { columns: [{ key: 'src', label: '來源', ip: true }], rows: [{ id: 1, src: '10.1.1.5' }], rowKey: 'id' }) }), { global: { plugins: [ui] } });
    expect(w.find('td').text()).toBe('10.1.1.5');
  });

  it('TopList:IP 項目附名稱,aria-label 含完整說明', () => {
    absorbNames({ names: { '10.1.1.5': L('王小明', '資訊處') } });
    const w = mount(TopList, { props: { title: '來源', items: [{ key: '10.1.1.5', n: 3 }, { key: 'dns', n: 1 }] }, global: { plugins: [ui] } });
    const items = w.findAll('.item');
    expect(items[0]!.find('.who').text()).toBe('王小明');
    expect(items[0]!.attributes('aria-label')).toContain('王小明 · 資訊處');
    expect(items[1]!.find('.who').exists()).toBe(false);
  });
});

describe('IP 對照表頁', () => {
  const entry = (ip: string, name: string, extra: Partial<IpNameEntry> = {}): IpNameEntry => ({
    id: `id-${ip}`,
    ip,
    employeeId: 'S101027',
    name,
    deptCode: 'S1710',
    department: '資訊處',
    device: '',
    deviceType: '',
    note: '',
    source: 'manual',
    lastSeenAt: null,
    updatedAt: '2026-11-13T01:00:00Z',
    updatedBy: 'S1 測試',
    ...extra,
  });

  const statusObj = (o: Partial<SmartItStatus> = {}): SmartItStatus => ({
    enabled: true,
    scheduleAt: '07:00',
    nextRunAt: '2026-12-03T07:00:00+08:00',
    running: false,
    lastRunAt: '2026-12-02T07:00:00+08:00',
    lastSuccessAt: '2026-12-02T07:00:05+08:00',
    lastError: null,
    lastResult: { counts: { added: 0, changed: 0, unchanged: 10, touched: 2, warnings: 0 }, stats: { rows: 12, live: 12, ips: 10, proposed: 0 } },
    pending: null,
    ...o,
  });

  const preview = (o: Partial<ImportPreview> = {}): ImportPreview => ({
    id: 'p1',
    fileName: 'a.xlsx',
    mode: 'merge',
    fields: ['ip', 'employeeId', 'name', 'deptCode', 'department', 'device', 'deviceType', 'note'],
    total: 2,
    skipped: 2,
    errors: [{ row: 5, ip: 'bad', message: '不是合法的 IPv4' }],
    counts: { added: 1, changed: 1, removed: 0, unchanged: 1 },
    diff: {
      added: [entry('10.1.1.7', '新同仁', { source: 'import' })],
      changed: [
        {
          before: entry('10.1.1.5', '王小明', { source: 'manual', department: '資訊處' }),
          after: entry('10.1.1.5', '王小明', { source: 'import', department: '網通課' }),
          fields: ['department'],
        },
      ],
      removed: [],
      unchanged: 1,
    },
    expiresAt: '2026-11-13T02:00:00Z',
    ...o,
  });

  const pendingObj = (o: Partial<SmartItPending> = {}): SmartItPending => ({
    id: 'sp-1',
    createdAt: '2026-12-02T07:00:05+08:00',
    trigger: 'schedule',
    baseVersion: 3,
    stale: false,
    counts: { added: 1, changed: 1, unchanged: 5, touched: 1, warnings: 2 },
    stats: { rows: 10, live: 10, ips: 8, proposed: 2 },
    added: [entry('10.1.1.20', '陳新人', { employeeId: 'GV112001', deptCode: 'S1800', department: '研發部', device: 'RD-NB-01', source: 'smartit', lastSeenAt: '2026-12-02T06:30:00+08:00' })],
    changed: [
      {
        before: entry('10.1.1.5', 's101027(王小明)', { employeeId: '', deptCode: '', department: 'S1710(資訊處)', source: 'manual' }),
        after: entry('10.1.1.5', '王小明', { employeeId: 'S101027', deptCode: 'S1710', department: '資訊處', source: 'smartit', lastSeenAt: '2026-12-02T06:45:00+08:00' }),
        fields: ['employeeId', 'name', 'deptCode', 'department'],
      },
    ],
    warnings: [
      { kind: 'overwrite-manual', ip: '10.1.1.5', account: 'S101027', message: '會覆蓋人工建立的對照' },
      { kind: 'not-in-nana', ip: '10.1.1.99', account: 'S999999', message: '工號在 NaNa 查不到,不提議' },
    ],
    ...o,
  });

  async function mountPage() {
    const { default: Page } = await import('@/pages/knowledge/IpNames.vue');
    const w = mount(Page, { global: { plugins: [ui], stubs: { teleport: true }, provide }, attachTo: document.body });
    await flushPromises();
    return w;
  }
  const button = (w: Awaited<ReturnType<typeof mountPage>>, text: string) => w.findAll('button').find((b) => b.text().includes(text));

  beforeEach(() => {
    perms.write = true;
    for (const f of Object.values(api)) f.mockReset();
    fb.confirm.mockReset();
    for (const f of Object.values(fb.toast)) f.mockReset();
    api.list.mockResolvedValue({
      items: [
        entry('10.1.1.5', '王小明', { employeeId: 'S101027', deptCode: 'S1710', device: 'NB-01', deviceType: '筆電', source: 'manual' }),
        entry('10.1.1.6', '<script>alert(1)</script>', { employeeId: 'GV112001', deptCode: 'S1800', source: 'smartit', lastSeenAt: '2026-09-01T00:00:00Z' }),
      ],
      total: 2,
      page: 1,
      pageSize: 50,
      version: 3,
    });
    api.smartItStatus.mockResolvedValue(statusObj());
    api.discard.mockResolvedValue(undefined);
    api.smartItDiscard.mockResolvedValue(undefined);
  });

  it('新欄位顯示:工號、部門代號、來源徽章、lastSeenAt > 30 天標示「可能過期」、純文字防 XSS、權限控管', async () => {
    const w = await mountPage();
    expect(api.list).toHaveBeenCalledWith('', 1, 50);
    const text = w.text();
    expect(text).toContain('10.1.1.5');
    expect(text).toContain('S101027');
    expect(text).toContain('S1710');
    expect(text).toContain('王小明');
    expect(text).toContain('筆電');
    expect(text).toContain('人工');
    expect(text).toContain('SmartIT');
    expect(text).toContain('可能過期');
    // XSS 防護:以純文字顯示,沒有插入 <script> 節點
    expect(text).toContain('<script>alert(1)</script>');
    expect(w.find('table script').exists()).toBe(false);
    expect(button(w, '新增')).toBeTruthy();
    expect(button(w, '立即比對')).toBeTruthy();
    expect(w.find('[aria-label="刪除 10.1.1.5"]').exists()).toBe(true);
    w.unmount();

    perms.write = false;
    const r = await mountPage();
    expect(button(r, '新增')).toBeFalsy();
    expect(button(r, '匯入檔案')).toBeFalsy();
    expect(button(r, '立即比對')).toBeFalsy();
    expect(r.find('[aria-label="刪除 10.1.1.5"]').exists()).toBe(false);
    expect(button(r, '匯出 Excel')).toBeTruthy();
    r.unmount();
  });

  it('單筆新增:工號轉大寫送出,格式不符或主要欄位全空不送出', async () => {
    const w = await mountPage();
    await button(w, '新增')!.trigger('click');
    const save = () => button(w, '儲存')!.trigger('click');
    await save();
    expect(api.create).not.toHaveBeenCalled();

    const inputs = w.findAll('.g-modal input');
    // inputs: [0] ip, [1] employeeId, [2] name, [3] deptCode, [4] department, [5] device
    await inputs[0]!.setValue('10.1.1.0/24');
    await save();
    expect(api.create).not.toHaveBeenCalled();

    await inputs[1]!.setValue('gv112001');
    await inputs[3]!.setValue('S1800');
    await inputs[4]!.setValue('業務部');
    api.create.mockResolvedValue(entry('10.1.1.0/24', '', { employeeId: 'GV112001', deptCode: 'S1800', department: '業務部' }));
    await save();
    await flushPromises();
    expect(api.create).toHaveBeenCalledWith({
      ip: '10.1.1.0/24',
      employeeId: 'GV112001',
      name: '',
      deptCode: 'S1800',
      department: '業務部',
      device: '',
      deviceType: '',
      note: '',
    });
    expect(api.list).toHaveBeenCalledTimes(2);
    w.unmount();
  });

  it('匯入預設合併:標示變更欄位、覆蓋人工建立、舊範本缺工號提示;進階整份取代與 NETOPS_IP_NAME_IMPORT_INVALID 提示', async () => {
    api.preview.mockResolvedValueOnce(
      preview({
        fields: ['ip', 'name', 'department', 'device', 'deviceType', 'note'], // 舊範本無工號與部門代號
      }),
    );
    api.confirm.mockResolvedValue({ added: 1, changed: 1, removed: 0, unchanged: 1, total: 3, mode: 'merge' });
    const w = await mountPage();
    const input = w.find('input[type="file"]');
    const file = new File(['x'], 'a.xlsx');
    Object.defineProperty(input.element, 'files', { value: [file], configurable: true });
    await input.trigger('change');
    await flushPromises();

    // 預設傳 merge
    expect(api.preview).toHaveBeenCalledWith('a.xlsx', 'xlsx', expect.any(String), 'merge');
    expect(w.text()).toContain('留白的欄位不會變更;要清除請在表格中編輯');
    expect(w.text()).toContain('工號、部門代號不會變更');

    // 切到「會覆蓋」看 fields 差異與「覆蓋人工建立」
    await w.findAll('.g-modal button').find((b) => b.text().includes('會覆蓋'))!.trigger('click');
    await flushPromises();
    expect(w.text()).toContain('覆蓋人工建立');
    expect(w.text()).toContain('部門:');
    expect(w.text()).toContain('資訊處');
    expect(w.text()).toContain('網通課');

    // 合併無刪除不跳二次 confirm 直接確認
    await button(w, '確認匯入')!.trigger('click');
    await flushPromises();
    expect(fb.confirm).not.toHaveBeenCalled();
    expect(api.confirm).toHaveBeenCalledWith('p1');

    // 勾選進階「整份取代」並收到 NETOPS_IP_NAME_IMPORT_INVALID → 提示改用合併
    const replaceCheck = w.find('input[type="checkbox"]');
    await replaceCheck.setValue(true);
    expect(w.text()).toContain('檔案沒有的列會被刪除');
    api.preview.mockRejectedValueOnce(new ApiError(400, 'NETOPS_IP_NAME_IMPORT_INVALID', '整份取代時檔案不能有錯誤列', 'req-1'));
    Object.defineProperty(input.element, 'files', { value: [file], configurable: true });
    await input.trigger('change');
    await flushPromises();
    expect(api.preview).toHaveBeenLastCalledWith('a.xlsx', 'xlsx', expect.any(String), 'replace');
    expect(fb.toast.error).toHaveBeenCalledWith('無法讀取檔案', expect.stringContaining('改用「合併」'));

    // 整份取代有 removed 時需二次確認;取消預覽呼叫 discard
    api.preview.mockResolvedValueOnce(
      preview({
        id: 'p2',
        mode: 'replace',
        counts: { added: 1, changed: 0, removed: 1, unchanged: 1 },
        diff: { added: [entry('10.1.1.7', '新同仁')], changed: [], removed: [entry('10.1.1.9', '離職者')], unchanged: 1 },
      }),
    );
    Object.defineProperty(input.element, 'files', { value: [file], configurable: true });
    await input.trigger('change');
    await flushPromises();
    expect(w.text()).toContain('檔案裡沒有的 1 筆會被刪除');
    fb.confirm.mockResolvedValueOnce(false);
    await button(w, '確認匯入')!.trigger('click');
    await flushPromises();
    expect(api.confirm).toHaveBeenCalledTimes(1);
    await w.findAll('.g-modal button').find((b) => b.text() === '取消')!.trigger('click');
    await flushPromises();
    expect(api.discard).toHaveBeenCalledWith('p2');
    w.unmount();
  });

  it('SmartIT 立即比對:202 輪詢直到 running=false;429 提示稍後再試;503 隱藏立即比對按鈕', async () => {
    vi.useFakeTimers();
    api.smartItCompare.mockResolvedValueOnce(statusObj({ running: true }));
    api.smartItStatus
      .mockResolvedValueOnce(statusObj({ running: false })) // mount
      .mockResolvedValueOnce(statusObj({ running: true })) // poll 1
      .mockResolvedValueOnce(
        statusObj({
          running: false,
          pending: { id: 'sp-1', createdAt: '2026-12-02T07:00:05+08:00', trigger: 'manual', counts: { added: 1, changed: 1, unchanged: 5, touched: 1, warnings: 2 }, stale: false },
        }),
      ); // poll 2

    const w = await mountPage();
    await button(w, '立即比對')!.trigger('click');
    await flushPromises();
    expect(api.smartItCompare).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(2100);
    await flushPromises();
    expect(w.text()).toContain('SmartIT 有 2 筆差異待確認');

    // 429 NETOPS_SMARTIT_TOO_SOON
    api.smartItCompare.mockRejectedValueOnce(new ApiError(429, 'NETOPS_SMARTIT_TOO_SOON', '上一次比對剛結束,請 50 秒後再試', 'req-429'));
    await button(w, '立即比對')!.trigger('click');
    await flushPromises();
    expect(fb.toast.warning).toHaveBeenCalledWith('請稍後再試', expect.stringContaining('50 秒後再試'));

    // 503 NETOPS_SMARTIT_DISABLED → 隱藏立即比對按鈕
    api.smartItCompare.mockRejectedValueOnce(new ApiError(503, 'NETOPS_SMARTIT_DISABLED', 'SmartIT 比對未啟用', 'req-503'));
    await button(w, '立即比對')!.trigger('click');
    await flushPromises();
    expect(button(w, '立即比對')).toBeFalsy();
    expect(w.text()).toContain('未啟用');
    w.unmount();
  });

  it('SmartIT 待確認:三類檢視、逐筆勾選確認(ips)、略過取消、409 NETOPS_SMARTIT_STALE 提示', async () => {
    api.smartItStatus.mockResolvedValue(
      statusObj({
        pending: { id: 'sp-1', createdAt: '2026-12-02T07:00:05+08:00', trigger: 'schedule', counts: { added: 1, changed: 1, unchanged: 5, touched: 1, warnings: 2 }, stale: false },
      }),
    );
    api.smartItPending.mockResolvedValue(pendingObj());

    const w = await mountPage();
    expect(w.text()).toContain('SmartIT 有 2 筆差異待確認');

    // 點開待確認視窗
    await button(w, '檢視差異')!.trigger('click');
    await flushPromises();
    expect(api.smartItPending).toHaveBeenCalledTimes(1);
    expect(w.text()).toContain('覆蓋人工建立');
    expect(w.text()).toContain('s101027(王小明)');
    expect(w.text()).toContain('王小明');

    // 切到警告 tab 確認中文說明
    await w.findAll('.g-modal button').find((b) => b.text().includes('警告'))!.trigger('click');
    await flushPromises();
    expect(w.text()).toContain('NaNa 查無此人');
    expect(w.text()).toContain('S999999');

    // 切回「會覆蓋」,取消勾選 10.1.1.5 → 只確認勾選的 10.1.1.20
    await w.findAll('.g-modal button').find((b) => b.text().includes('會覆蓋'))!.trigger('click');
    await flushPromises();
    const cb = w.find('[aria-label="勾選覆蓋 10.1.1.5"]');
    await cb.setValue(false);
    await flushPromises();
    api.smartItConfirm.mockResolvedValueOnce({ added: 1, changed: 0, skipped: 1, total: 3 });
    await button(w, '確認勾選 (1)')!.trigger('click');
    await flushPromises();
    expect(api.smartItConfirm).toHaveBeenCalledWith('sp-1', ['10.1.1.20']);

    // 再打開一次:測試 409 NETOPS_SMARTIT_STALE
    await button(w, '檢視差異')!.trigger('click');
    await flushPromises();
    api.smartItConfirm.mockRejectedValueOnce(new ApiError(409, 'NETOPS_SMARTIT_STALE', '比對之後對照表已被修改,請重新比對', 'req-409'));
    await button(w, '全部確認 (2)')!.trigger('click');
    await flushPromises();
    expect(api.smartItConfirm).toHaveBeenLastCalledWith('sp-1', undefined);
    expect(fb.toast.warning).toHaveBeenCalledWith('對照表已變更,請重新比對');
    expect(w.text()).toContain('對照表已變更,請重新比對');

    // 測試略過全部(取消)
    fb.confirm.mockResolvedValueOnce(true);
    await button(w, '略過全部')!.trigger('click');
    await flushPromises();
    expect(api.smartItDiscard).toHaveBeenCalledWith('sp-1');
    w.unmount();
  });

  it('不是 xlsx / csv 不上傳', async () => {
    const w = await mountPage();
    const input = w.find('input[type="file"]');
    Object.defineProperty(input.element, 'files', { value: [new File(['x'], 'a.xls')], configurable: true });
    await input.trigger('change');
    await flushPromises();
    expect(api.preview).not.toHaveBeenCalled();
    w.unmount();
  });

  it('AC-10 / CR-02 / CR-03 / CR-04:更新回報時間文案、輪詢連錯 3 次停止提示、缺單欄提示、關閉/確認匯入重設整份取代', async () => {
    vi.useFakeTimers();
    api.smartItStatus
      .mockResolvedValueOnce(
        statusObj({
          pending: { id: 'sp-1', createdAt: '2026-12-02T07:00:05+08:00', trigger: 'schedule', counts: { added: 1, changed: 1, unchanged: 5, touched: 2, warnings: 0 }, stale: false },
        }),
      )
      .mockRejectedValueOnce(new Error('network 1'))
      .mockRejectedValueOnce(new Error('network 2'))
      .mockRejectedValueOnce(new Error('network 3'));
    api.smartItPending.mockResolvedValueOnce(pendingObj({ counts: { added: 1, changed: 1, unchanged: 5, touched: 2, warnings: 0 } }));

    const w = await mountPage();
    // AC-10:狀態區與待確認視窗同步用詞
    expect(w.text()).toContain('僅更新最後回報時間 2 筆(不需確認)');
    await button(w, '檢視差異')!.trigger('click');
    await flushPromises();
    expect(w.text()).toContain('僅更新最後回報時間(不需確認)');
    await w.findAll('.g-modal button').find((b) => b.text() === '關閉')!.trigger('click');
    await flushPromises();

    // CR-03:只缺部門代號欄時精準組字;CR-04:關閉預覽後 importReplace 重設為 false
    const replaceCheck = w.find('input[type="checkbox"]');
    await replaceCheck.setValue(true);
    expect((replaceCheck.element as HTMLInputElement).checked).toBe(true);
    api.preview.mockResolvedValueOnce(
      preview({
        id: 'p-dept',
        mode: 'replace',
        fields: ['ip', 'employeeId', 'name', 'department', 'device', 'deviceType', 'note'],
      }),
    );
    const input = w.find('input[type="file"]');
    Object.defineProperty(input.element, 'files', { value: [new File(['x'], 'a.xlsx')], configurable: true });
    await input.trigger('change');
    await flushPromises();
    expect(w.text()).toContain('此檔案沒有「部門代號」欄,部門代號不會變更。');
    expect(w.text()).not.toContain('工號、部門代號不會變更');
    await w.findAll('.g-modal button').find((b) => b.text() === '取消')!.trigger('click');
    await flushPromises();
    expect((replaceCheck.element as HTMLInputElement).checked).toBe(false);

    // CR-02:SmartIT 輪詢遇錯不馬上停,連續失敗 3 次才停並提示「無法取得比對狀態,請重新整理」
    api.smartItCompare.mockResolvedValueOnce(statusObj({ running: true }));
    await button(w, '立即比對')!.trigger('click');
    await flushPromises();
    // 第 1 次失敗(run 立即執行):仍在輪詢中
    expect(fb.toast.warning).not.toHaveBeenCalledWith('無法取得比對狀態,請重新整理');
    expect(w.text()).toContain('比對中');
    // 第 2 次失敗:仍在輪詢中
    await vi.advanceTimersByTimeAsync(2100);
    await flushPromises();
    expect(fb.toast.warning).not.toHaveBeenCalledWith('無法取得比對狀態,請重新整理');
    expect(w.text()).toContain('比對中');
    // 第 3 次失敗:停止輪詢、解除比對中並顯示提示
    await vi.advanceTimersByTimeAsync(2100);
    await flushPromises();
    expect(fb.toast.warning).toHaveBeenCalledWith('無法取得比對狀態,請重新整理');
    expect(w.text()).toContain('無法取得比對狀態,請重新整理');
    expect(w.text()).not.toContain('比對中');
    w.unmount();
  });

  it('AC-09:SmartIT 警告可勾選(預設不勾、before→after 電腦名稱、ips 三種情境、結果提示與只剩 optional 可開啟)', async () => {
    const optNew = entry('10.1.1.88', '', { employeeId: '', deptCode: '', department: '', device: 'KIOSK-01', source: 'smartit' });
    const optBefore = entry('10.1.1.89', '', { employeeId: '', deptCode: '', department: '', device: 'OLD-PC', source: 'manual' });
    const optAfter = entry('10.1.1.89', '', { employeeId: '', deptCode: '', department: '', device: 'NEW-PC', source: 'manual' });

    const pendingWithOpt = pendingObj({
      counts: { added: 1, changed: 1, unchanged: 5, touched: 1, warnings: 3, optional: 2 },
      warnings: [
        { kind: 'not-employee', ip: '10.1.1.88', account: 'SYSTEM', message: 'UserID 不是工號格式;可勾選只寫入電腦名稱' },
        { kind: 'not-employee', ip: '10.1.1.89', account: 'GUEST', message: 'UserID 不是工號格式;可勾選只寫入電腦名稱' },
        { kind: 'not-in-nana', ip: '10.1.1.99', account: 'S999999', message: '工號在 NaNa 查不到,不提議' },
      ],
      optional: [
        { ip: '10.1.1.88', account: 'SYSTEM', kind: 'not-employee', before: null, after: optNew, fields: ['device'] },
        { ip: '10.1.1.89', account: 'GUEST', kind: 'not-employee', before: optBefore, after: optAfter, fields: ['device'] },
      ],
    });

    api.smartItStatus.mockResolvedValue(
      statusObj({
        pending: {
          id: 'sp-1',
          createdAt: '2026-12-02T07:00:05+08:00',
          trigger: 'schedule',
          counts: { added: 1, changed: 1, unchanged: 5, touched: 1, warnings: 3, optional: 2 },
          stale: false,
        },
      }),
    );
    api.smartItPending.mockResolvedValue(pendingWithOpt);

    const w = await mountPage();
    // 狀態區「待確認」用 added+changed(2),另顯示「可選 2」
    expect(w.text()).toContain('SmartIT 有 2 筆差異待確認(可選 2)');
    expect(w.text()).toContain('可選 2 筆');

    await button(w, '檢視差異')!.trigger('click');
    await flushPromises();

    // 情境 1:沒勾 optional 直接點「全部確認」→ 省略 ips(undefined)
    api.smartItConfirm.mockResolvedValueOnce({ added: 1, changed: 1, skipped: 0, optional: 0, optionalSkipped: 2, total: 10 });
    await button(w, '全部確認 (2)')!.trigger('click');
    await flushPromises();
    expect(api.smartItConfirm).toHaveBeenLastCalledWith('sp-1', undefined);
    expect(fb.toast.success).toHaveBeenLastCalledWith('已寫入 SmartIT 差異', '新增 1、覆蓋 1、略過可選 2,共 10 筆');

    // 情境 2:打開視窗切到警告頁籤,驗證預設不勾、說明文字、before→after 電腦名稱;勾選一筆 optional → 送 ips = 新增 + 覆蓋 + 勾選的 optional
    await button(w, '檢視差異')!.trigger('click');
    await flushPromises();
    await w.findAll('.g-modal button').find((b) => b.text().includes('警告'))!.trigger('click');
    await flushPromises();
    expect(w.text()).toContain('只寫入電腦名稱(工號、姓名、部門留白)');
    expect(w.text()).toContain('OLD-PC');
    expect(w.text()).toContain('NEW-PC');
    expect(w.text()).toContain('KIOSK-01');

    const optCb1 = w.find('[aria-label="勾選可選 10.1.1.88"]');
    const optCb2 = w.find('[aria-label="勾選可選 10.1.1.89"]');
    expect((optCb1.element as HTMLInputElement).checked).toBe(false);
    expect((optCb2.element as HTMLInputElement).checked).toBe(false);

    await optCb2.setValue(true);
    await flushPromises();
    api.smartItConfirm.mockResolvedValueOnce({ added: 1, changed: 1, skipped: 0, optional: 1, optionalSkipped: 1, total: 11 });
    await button(w, '確認寫入 (3)')!.trigger('click');
    await flushPromises();
    expect(api.smartItConfirm).toHaveBeenLastCalledWith('sp-1', ['10.1.1.20', '10.1.1.5', '10.1.1.89']);
    expect(fb.toast.success).toHaveBeenLastCalledWith('已寫入 SmartIT 差異', '新增 1、覆蓋 1、可選 1、略過可選 1,共 11 筆');

    // 情境 3:保留原本逐筆勾選新增 / 覆蓋(未勾 optional)
    await button(w, '檢視差異')!.trigger('click');
    await flushPromises();
    const chgCb = w.find('[aria-label="勾選覆蓋 10.1.1.5"]');
    await chgCb.setValue(false);
    await flushPromises();
    api.smartItConfirm.mockResolvedValueOnce({ added: 1, changed: 0, skipped: 1, optional: 0, optionalSkipped: 2, total: 11 });
    await button(w, '確認勾選 (1)')!.trigger('click');
    await flushPromises();
    expect(api.smartItConfirm).toHaveBeenLastCalledWith('sp-1', ['10.1.1.20']);
    w.unmount();

    // 情境 4:只剩 optional 時(added=0, changed=0)仍顯示狀態橫幅且可開啟確認視窗
    api.smartItStatus.mockResolvedValueOnce(
      statusObj({
        pending: {
          id: 'sp-opt-only',
          createdAt: '2026-12-02T07:00:05+08:00',
          trigger: 'schedule',
          counts: { added: 0, changed: 0, unchanged: 5, touched: 0, warnings: 1, optional: 1 },
          stale: false,
        },
      }),
    );
    api.smartItPending.mockResolvedValueOnce(
      pendingObj({
        id: 'sp-opt-only',
        counts: { added: 0, changed: 0, unchanged: 5, touched: 0, warnings: 1, optional: 1 },
        added: [],
        changed: [],
        warnings: [{ kind: 'not-employee', ip: '10.1.1.88', account: 'SYSTEM', message: 'UserID 不是工號格式' }],
        optional: [{ ip: '10.1.1.88', account: 'SYSTEM', kind: 'not-employee', before: null, after: optNew, fields: ['device'] }],
      }),
    );
    const wOpt = await mountPage();
    expect(wOpt.text()).toContain('SmartIT 有 0 筆差異待確認(可選 1)');
    await button(wOpt, '檢視差異')!.trigger('click');
    await flushPromises();
    const onlyOptCb = wOpt.find('[aria-label="勾選可選 10.1.1.88"]');
    expect(onlyOptCb.exists()).toBe(true);
    await onlyOptCb.setValue(true);
    await flushPromises();
    api.smartItConfirm.mockResolvedValueOnce({ added: 0, changed: 0, skipped: 0, optional: 1, optionalSkipped: 0, total: 12 });
    await button(wOpt, '確認寫入 (1)')!.trigger('click');
    await flushPromises();
    expect(api.smartItConfirm).toHaveBeenLastCalledWith('sp-opt-only', ['10.1.1.88']);
    wOpt.unmount();
  });
});
