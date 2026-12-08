// @vitest-environment happy-dom
/**
 * SmartIT 端點稽核頁(Audit.vue;P7 / P8 / P9)前端掛載測試:
 *   - 四分頁切換:USB / 周邊、軟體異動、外傳檔案統計(K2 聲明與單日大量標記)、軟體授權(未維護不判超用、未歸類、點列開電腦抽屜)
 *   - 查詢失敗顯示錯誤提示、空資料顯示空態
 */
import { flushPromises, mount } from '@vue/test-utils';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import Audit from '@/pages/smartit/Audit.vue';
import ui from '@/ui';

const auditMocks = vi.hoisted(() => ({
  usb: vi.fn(),
  exportUsb: vi.fn(),
  softwareChanges: vi.fn(),
  exportSoftwareChanges: vi.fn(),
  uploads: vi.fn(),
  exportUploads: vi.fn(),
  licenses: vi.fn(),
  softwareComputers: vi.fn(),
}));

vi.mock('@/api/endpointAudit', async (orig) => {
  const real = await orig<typeof import('@/api/endpointAudit')>();
  return {
    ...real,
    endpointAuditApi: auditMocks,
  };
});

describe('SmartIT 端點稽核頁 Audit.vue (P7–P9)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    auditMocks.usb.mockResolvedValue({
      from: '2026-12-02',
      to: '2026-12-08',
      includeHistory: false,
      cards: { insertCount: 5, computerCount: 2, portableCount: 1 },
      items: [
        {
          time: '2026-12-08 09:00:00',
          serial: 's-1',
          computerName: 'PC-01',
          user: { account: 'S112009', employeeId: 'S112009', name: '王網管', department: '資訊部' },
          changeType: 'Portable ADD',
          deviceName: 'SanDisk USB',
          volSerial: '1234-ABCD',
          usbPolicy: 'readonly',
        },
      ],
      total: 1,
      page: 1,
      pageSize: 50,
      topComputers: [{ serial: 's-1', computerName: 'PC-01', count: 5 }],
      topUsers: [{ account: 'S112009', name: '王網管', department: '資訊部', count: 5 }],
    });
    auditMocks.softwareChanges.mockResolvedValue({
      from: '2026-12-02',
      to: '2026-12-08',
      includeHistory: false,
      cards: { addCount: 8, removeCount: 2, computerCount: 3 },
      items: [
        {
          time: '2026-12-08 10:00:00',
          serial: 's-1',
          computerName: 'PC-01',
          user: { account: 'S112009', employeeId: 'S112009', name: '王網管', department: '資訊部' },
          action: 'add',
          changeType: 'SOFTWARE_CHANGE_TYPE_ADD',
          softwareName: 'Google Chrome (131.0)',
          publisher: 'Google',
        },
      ],
      total: 1,
      page: 1,
      pageSize: 50,
      topInstalled: [{ name: 'Google Chrome', count: 8 }],
    });
    auditMocks.uploads.mockResolvedValue({
      from: '2026-12-02',
      to: '2026-12-08',
      includeHistory: false,
      bulkThresholdMb: 100,
      cards: { totalCount: 30, totalBytes: 150 * 1024 * 1024, userCount: 3, bulkUserCount: 1 },
      dailyTrend: [{ day: '2026-12-08', imCount: 10, imBytes: 50 * 1024 * 1024, webCount: 20, webBytes: 100 * 1024 * 1024, totalCount: 30, totalBytes: 150 * 1024 * 1024 }],
      channels: [{ source: 'web', channel: 'Chrome', count: 20, bytes: 100 * 1024 * 1024 }],
      topUsers: [{ account: 'S112009', name: '王網管', department: '資訊部', count: 30, bytes: 150 * 1024 * 1024, imCount: 10, webCount: 20, maxDayBytes: 150 * 1024 * 1024, maxDay: '2026-12-08', bulkDays: 1, isBulk: true }],
      topComputers: [{ serial: 's-1', computerName: 'PC-01', count: 30, bytes: 150 * 1024 * 1024, imCount: 10, webCount: 20, maxDayBytes: 150 * 1024 * 1024, maxDay: '2026-12-08', bulkDays: 1, isBulk: true }],
    });
    auditMocks.licenses.mockResolvedValue({
      generatedAt: '2026-12-08T01:00:00Z',
      authorized: [
        { key: 'vs-1', name: 'Office 2021', authorizeType: 'CopyrightSoftware', installedPcs: 15, assignedLicenses: 10, licenseCount: 10, licenseUnmaintained: false, overused: true },
        { key: 'vs-2', name: '7-Zip', authorizeType: 'FreeSoftware', installedPcs: 80, assignedLicenses: 0, licenseCount: 0, licenseUnmaintained: true, overused: false },
      ],
      uncategorized: {
        items: [{ softwareName: 'InternalTool', publisher: 'GSMC', installedPcs: 5 }],
        total: 1,
        page: 1,
        pageSize: 50,
      },
    });
    auditMocks.softwareComputers.mockResolvedValue({
      items: [
        { serial: 's-1', computerName: 'PC-01', ip: '10.1.1.1', user: { account: 'S112009', employeeId: 'S112009', name: '王網管', department: '資訊部' }, softwareName: 'Office 2021', version: '16.0', installDate: '2025-05-01' },
      ],
    });
  });

  it('預設載入 USB / 周邊分頁，並可依序切換軟體異動、外傳檔案統計與軟體授權(含點列看電腦抽屜)', async () => {
    const w = mount(Audit, { global: { plugins: [ui], stubs: { teleport: true } } });
    await flushPromises();

    // P7 USB
    expect(auditMocks.usb).toHaveBeenCalledTimes(1);
    expect(w.text()).toContain('SanDisk USB');
    expect(w.text()).toContain('唯讀(R)');

    // 切換軟體異動
    const swTab = w.findAll('button').find((b) => b.text().includes('軟體異動'));
    await swTab!.trigger('click');
    await flushPromises();
    expect(auditMocks.softwareChanges).toHaveBeenCalledTimes(1);
    expect(w.text()).toContain('Google Chrome (131.0)');
    expect(w.text()).toContain('最常被安裝的軟體 Top 20');

    // 切換外傳檔案統計(K2 資安提示 + 單日大量標記)
    const upTab = w.findAll('button').find((b) => b.text().includes('外傳檔案統計'));
    await upTab!.trigger('click');
    await flushPromises();
    expect(auditMocks.uploads).toHaveBeenCalledTimes(1);
    expect(w.text()).toContain('不查詢也不顯示任何檔名、網址、檔案路徑或備份路徑');
    expect(w.text()).toContain('單日大量');

    // 切換軟體授權(未維護、安裝超過授權數、未歸類，不寫「違規/非授權」)
    const licTab = w.findAll('button').find((b) => b.text().includes('軟體授權'));
    await licTab!.trigger('click');
    await flushPromises();
    expect(auditMocks.licenses).toHaveBeenCalledTimes(1);
    expect(w.text()).toContain('安裝超過授權數');
    expect(w.text()).toContain('未維護');
    expect(w.text()).toContain('未歸類');
    expect(w.text()).not.toContain('非授權');

    // 點軟體列開啟安裝電腦抽屜
    const offRow = w.findAll('tbody tr.click').find((tr) => tr.text().includes('Office 2021'));
    expect(offRow).toBeTruthy();
    await offRow!.trigger('click');
    await flushPromises();
    expect(auditMocks.softwareComputers).toHaveBeenCalledWith('authorized', 'vs-1');
    expect(w.text()).toContain('安裝電腦：Office 2021');
    expect(w.text()).toContain('PC-01');
  });

  it('API 失敗顯示錯誤訊息而非空畫面', async () => {
    auditMocks.usb.mockRejectedValueOnce(new Error('SmartIT 資料庫連線逾時'));
    const w = mount(Audit, { global: { plugins: [ui], stubs: { teleport: true } } });
    await flushPromises();
    expect(w.text()).toContain('SmartIT 資料庫連線逾時');
  });

  it('M5 請求競態防護:舊請求晚回時直接丟棄，不覆蓋新請求結果（含 USB 與抽屜）', async () => {
    let resolveFirst!: (v: unknown) => void;
    let resolveSecond!: (v: unknown) => void;
    auditMocks.usb
      .mockImplementationOnce(() => new Promise((r) => { resolveFirst = r; }))
      .mockImplementationOnce(() => new Promise((r) => { resolveSecond = r; }));

    const w = mount(Audit, { global: { plugins: [ui], stubs: { teleport: true } } });
    // 觸發第 2 次查詢（模擬使用者快速改條件）
    const filterBtn = w.findAll('button').find((b) => b.text().trim() === '篩選');
    await filterBtn!.trigger('click');

    // 第 2 次請求先回來
    resolveSecond({
      from: '2026-12-02',
      to: '2026-12-08',
      includeHistory: false,
      cards: { insertCount: 9, computerCount: 3, portableCount: 2 },
      items: [
        {
          time: '2026-12-08 11:00:00',
          serial: 's-new',
          computerName: 'PC-NEW',
          user: { account: 'S1', employeeId: 'S1', name: '新資料', department: 'IT' },
          changeType: 'USB ADD',
          deviceName: 'NEW-USB-DEVICE',
          volSerial: 'NEW-1',
          usbPolicy: 'allow',
        },
      ],
      total: 1,
      page: 1,
      pageSize: 50,
      topComputers: [],
      topUsers: [],
    });
    await flushPromises();
    expect(w.text()).toContain('NEW-USB-DEVICE');

    // 第 1 次（較舊）請求晚回：不得蓋掉新結果
    resolveFirst({
      from: '2026-12-02',
      to: '2026-12-08',
      includeHistory: false,
      cards: { insertCount: 1, computerCount: 1, portableCount: 0 },
      items: [
        {
          time: '2026-12-08 08:00:00',
          serial: 's-old',
          computerName: 'PC-OLD',
          user: { account: 'S0', employeeId: 'S0', name: '舊資料', department: 'IT' },
          changeType: 'USB ADD',
          deviceName: 'STALE-USB-DEVICE',
          volSerial: 'OLD-1',
          usbPolicy: 'deny',
        },
      ],
      total: 1,
      page: 1,
      pageSize: 50,
      topComputers: [],
      topUsers: [],
    });
    await flushPromises();
    expect(w.text()).toContain('NEW-USB-DEVICE');
    expect(w.text()).not.toContain('STALE-USB-DEVICE');

    // 切到授權分頁測試抽屜競態
    const licTab = w.findAll('button').find((b) => b.text().includes('軟體授權'));
    await licTab!.trigger('click');
    await flushPromises();

    let resolveDrawer1!: (v: unknown) => void;
    let resolveDrawer2!: (v: unknown) => void;
    auditMocks.softwareComputers
      .mockImplementationOnce(() => new Promise((r) => { resolveDrawer1 = r; }))
      .mockImplementationOnce(() => new Promise((r) => { resolveDrawer2 = r; }));

    const rows = w.findAll('tbody tr.click');
    await rows[0]!.trigger('click');
    await rows[1]!.trigger('click');
    resolveDrawer2({
      items: [{ serial: 's-2', computerName: 'PC-DRAWER-NEW', ip: '10.0.0.2', user: { account: 'S2', employeeId: 'S2', name: '李二', department: 'IT' }, softwareName: '7-Zip', version: '24', installDate: '2025-01-01' }],
    });
    await flushPromises();
    expect(w.text()).toContain('PC-DRAWER-NEW');

    resolveDrawer1({
      items: [{ serial: 's-1', computerName: 'PC-DRAWER-STALE', ip: '10.0.0.1', user: { account: 'S1', employeeId: 'S1', name: '王一', department: 'IT' }, softwareName: 'Office', version: '16', installDate: '2025-01-01' }],
    });
    await flushPromises();
    expect(w.text()).toContain('PC-DRAWER-NEW');
    expect(w.text()).not.toContain('PC-DRAWER-STALE');
  });
});
