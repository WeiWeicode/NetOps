/**
 * SmartIT 端點稽核假 API(P7 / P8 / P9;只在 dev MOCK=admin|viewer 啟用)。
 */
import type { MockCtx } from './types.ts';

export function handleEndpointAudit(ctx: MockCtx): boolean {
  const p = ctx.path;
  if (!p.startsWith('/api/netops/endpoint-audit')) return false;
  if (!ctx.need('netops.endpoint-audit.read')) return true;
  const from = ctx.url.searchParams.get('from') ?? '2026-12-02';
  const to = ctx.url.searchParams.get('to') ?? '2026-12-08';

  if (ctx.method === 'GET' && p === '/api/netops/endpoint-audit/usb') {
    ctx.send(200, {
      from,
      to,
      includeHistory: false,
      cards: { insertCount: 12, computerCount: 5, portableCount: 4 },
      items: [
        {
          time: '2026-12-08 09:15:20',
          serial: 'ser-001',
          computerName: '資訊-PC001',
          user: { account: 'S112009', employeeId: 'S112009', name: '測試員1', department: '資訊部' },
          changeType: 'Portable ADD',
          deviceName: 'SanDisk Ultra USB 3.0',
          volSerial: '4A1B-9C2D',
          usbPolicy: 'readonly',
        },
      ],
      total: 1,
      page: 1,
      pageSize: 50,
      topComputers: [{ serial: 'ser-001', computerName: '資訊-PC001', count: 5 }],
      topUsers: [{ account: 'S112009', name: '測試員1', department: '資訊部', count: 5 }],
    });
    return true;
  }
  if (ctx.method === 'GET' && p === '/api/netops/endpoint-audit/usb/export') {
    ctx.sendFile('text/csv; charset=utf-8', `endpoint-audit-usb-${from}_${to}.csv`, '\uFEFF時間,電腦名稱,類型,裝置名稱\r\n2026-12-08 09:15:20,資訊-PC001,Portable ADD,SanDisk Ultra USB 3.0\r\n');
    return true;
  }
  if (ctx.method === 'GET' && p === '/api/netops/endpoint-audit/software-changes') {
    ctx.send(200, {
      from,
      to,
      includeHistory: false,
      cards: { addCount: 18, removeCount: 6, computerCount: 9 },
      items: [
        {
          time: '2026-12-08 10:05:11',
          serial: 'ser-001',
          computerName: '資訊-PC001',
          user: { account: 'S112009', employeeId: 'S112009', name: '測試員1', department: '資訊部' },
          action: 'add',
          changeType: 'SOFTWARE_CHANGE_TYPE_ADD',
          softwareName: 'Google Chrome (131.0.6778.86)',
          publisher: 'Google LLC',
        },
      ],
      total: 1,
      page: 1,
      pageSize: 50,
      topInstalled: [{ name: 'Google Chrome', count: 12 }],
    });
    return true;
  }
  if (ctx.method === 'GET' && p === '/api/netops/endpoint-audit/software-changes/export') {
    ctx.sendFile('text/csv; charset=utf-8', `endpoint-audit-software-${from}_${to}.csv`, '\uFEFF時間,電腦名稱,動作,軟體名稱\r\n2026-12-08 10:05:11,資訊-PC001,安裝,Google Chrome (131.0.6778.86)\r\n');
    return true;
  }
  if (ctx.method === 'GET' && p === '/api/netops/endpoint-audit/uploads') {
    ctx.send(200, {
      from,
      to,
      includeHistory: false,
      bulkThresholdMb: 100,
      cards: { totalCount: 142, totalBytes: 268_435_456, userCount: 14, bulkUserCount: 1 },
      dailyTrend: [{ day: '2026-12-08', imCount: 20, imBytes: 60_000_000, webCount: 35, webBytes: 120_000_000, totalCount: 55, totalBytes: 180_000_000 }],
      channels: [
        { source: 'web', channel: 'Chrome', count: 90, bytes: 180_000_000 },
        { source: 'im', channel: 'WeChat', count: 52, bytes: 88_435_456 },
      ],
      topUsers: [
        { account: 'S112009', name: '測試員1', department: '資訊部', count: 28, bytes: 150_000_000, imCount: 10, webCount: 18, maxDayBytes: 120_000_000, maxDay: '2026-12-08', bulkDays: 1, isBulk: true },
      ],
      topComputers: [
        { serial: 'ser-001', computerName: '資訊-PC001', count: 28, bytes: 150_000_000, imCount: 10, webCount: 18, maxDayBytes: 120_000_000, maxDay: '2026-12-08', bulkDays: 1, isBulk: true },
      ],
    });
    return true;
  }
  if (ctx.method === 'GET' && p === '/api/netops/endpoint-audit/uploads/export') {
    ctx.sendFile('text/csv; charset=utf-8', `endpoint-audit-uploads-${from}_${to}.csv`, '\uFEFF使用者帳號,姓名,總筆數,總容量(MB)\r\nS112009,測試員1,28,143.05\r\n');
    return true;
  }
  if (ctx.method === 'GET' && p === '/api/netops/endpoint-audit/licenses') {
    ctx.send(200, {
      generatedAt: new Date().toISOString(),
      authorized: [
        { key: 'vs-1', name: 'Microsoft Office 2021', authorizeType: 'CopyrightSoftware', installedPcs: 45, assignedLicenses: 40, licenseCount: 40, licenseUnmaintained: false, overused: true },
        { key: 'vs-2', name: '7-Zip', authorizeType: 'FreeSoftware', installedPcs: 180, assignedLicenses: 0, licenseCount: 0, licenseUnmaintained: true, overused: false },
      ],
      uncategorized: {
        items: [{ softwareName: 'Custom Internal Tool', publisher: 'GSMC', installedPcs: 15 }],
        total: 1,
        page: 1,
        pageSize: 50,
      },
    });
    return true;
  }
  if (ctx.method === 'GET' && p === '/api/netops/endpoint-audit/licenses/computers') {
    ctx.send(200, {
      items: [
        { serial: 'ser-001', computerName: '資訊-PC001', ip: '10.10.110.20', user: { account: 'S112009', employeeId: 'S112009', name: '測試員1', department: '資訊部' }, softwareName: 'Microsoft Office 2021', version: '16.0', installDate: '2025-05-01' },
      ],
    });
    return true;
  }
  return false;
}
