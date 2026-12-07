/**
 * 管理報告假 API(RP-3;只在 dev MOCK=admin|viewer 啟用,不進建置輸出)。
 */
import type { MockCtx } from './types.ts';

const SAMPLE_REPORT = {
  type: 'weekly',
  periodKey: '2026-W48',
  status: 'published',
  summary: '本週 PA 威脅總數較上週下降 12.4%，高危事件均已由 IPS 阻擋；AD 登入失敗次數小幅上升，已開立事件單追蹤。',
  missingDays: [] as string[],
  generatedAt: '2026-11-30T04:00:00.000Z',
  publishedAt: '2026-11-30T06:00:00.000Z',
  publishedBy: { emp: 'T000001', name: '測試人員' },
  version: '0000000000000001',
  content: {
    meta: {
      type: 'weekly',
      periodKey: '2026-W48',
      fromDay: '2026-11-23',
      toDay: '2026-11-29',
      prevPeriodKey: '2026-W47',
      prevFromDay: '2026-11-16',
      prevToDay: '2026-11-22',
      missingDays: [],
      prevMissingDays: [],
      topApproximate: true,
    },
    r1Kpis: [
      { key: 'paThreatTotal', label: 'PA 威脅總數', value: 1240, prev: 1415, deltaPct: -12.4, unit: '次', higherIsWorse: true, insufficient: false },
      { key: 'paCriticalHigh', label: '嚴重 + 高危威脅', value: 48, prev: 60, deltaPct: -20.0, unit: '次', higherIsWorse: true, insufficient: false },
      { key: 'paBlockRate', label: '防火牆阻擋率', value: 98.5, prev: 97.2, deltaPct: 1.3, unit: '%', higherIsWorse: false, insufficient: false },
      { key: 'adAuthFail', label: 'AD 登入失敗', value: 320, prev: 280, deltaPct: 14.3, unit: '次', higherIsWorse: true, insufficient: false },
      { key: 'adLockout', label: 'AD 帳號鎖定', value: 12, prev: 15, deltaPct: -20.0, unit: '次', higherIsWorse: true, insufficient: false },
      { key: 'adPrivChange', label: '特權群組異動', value: 2, prev: 2, deltaPct: 0, unit: '次', higherIsWorse: true, insufficient: false },
      { key: 'incOpened', label: '事件單新增 / 結案', value: 3, prev: 2, deltaPct: 50, unit: '張', higherIsWorse: true, insufficient: false },
      { key: 'incUnresolved', label: '未結案事件單', value: 1, prev: 1, deltaPct: 0, unit: '張', higherIsWorse: true, insufficient: false },
    ],
    r2Trend: {
      granularity: 'day',
      labels: ['11-23', '11-24', '11-25', '11-26', '11-27', '11-28', '11-29'],
      current: [180, 210, 195, 160, 205, 150, 140],
      previous: [200, 220, 215, 190, 210, 195, 185],
    },
    r3Severity: {
      current: { critical: 8, high: 40, medium: 492, low: 700 },
      previous: { critical: 12, high: 48, medium: 555, low: 800 },
    },
    r4TopThreats: [
      { name: 'HTTP SQL Injection Attempt', count: 310, prevCount: 280, deltaPct: 10.7, isNew: false, severity: 'critical' },
      { name: 'SSH Brute Force', count: 245, prevCount: 0, deltaPct: null, isNew: true, severity: 'high' },
    ],
    r5TopCountries: [
      { country: 'United States', count: 410, prevCount: 450, deltaPct: -8.9 },
      { country: 'China', count: 290, prevCount: 310, deltaPct: -6.5 },
    ],
    r6AdSecurity: {
      trend: [
        { day: '2026-11-23', authFail: 50, lockout: 2 },
        { day: '2026-11-24', authFail: 42, lockout: 1 },
      ],
      repeatLockoutAccounts: 2,
      prevRepeatLockoutAccounts: 3,
      insufficient: false,
    },
    r7Incidents: {
      opened: 3,
      resolved: 2,
      unresolved: 1,
      avgResolveMinutes: 95,
      resolveRatePct: 66.7,
      byCategory: { threat: 2, bruteforce: 1 },
      gantt: [
        {
          id: 'INC-2026-0001',
          title: '高危威脅特徵碼觸發',
          severity: 'critical',
          category: 'threat',
          status: 'resolved',
          sources: ['pa'],
          occurredFrom: '2026-11-24T01:00:00.000Z',
          openedAt: '2026-11-24T02:00:00.000Z',
          resolvedAt: '2026-11-24T05:00:00.000Z',
        },
      ],
    },
  },
};

export function handleReport(ctx: MockCtx): boolean {
  if (!ctx.path.startsWith('/api/netops/reports')) return false;
  const sub = ctx.path.slice('/api/netops/reports'.length);

  if (ctx.method === 'GET' && sub === '/rollups/status') {
    if (!ctx.need('netops.report.write')) return true;
    ctx.send(200, { sources: ['pa', 'ad'], coverage: { from: '2026-11-16', to: '2026-12-03' }, okCount: 36, failedDays: [], missingDays: [], lastError: null });
    return true;
  }

  if (ctx.method === 'POST' && sub === '/rollups/backfill') {
    if (!ctx.need('netops.report.write')) return true;
    ctx.send(202, { jobId: 'mock-bf-1', from: '2026-11-04', to: '2026-12-03', totalDays: 30 });
    return true;
  }

  if (ctx.method === 'GET' && sub === '') {
    if (!ctx.need('netops.report.read')) return true;
    const { summary: _s, content: _c, ...meta } = SAMPLE_REPORT;
    ctx.send(200, { items: SAMPLE_REPORT.status === 'published' ? [meta] : [] });
    return true;
  }

  if (ctx.method === 'GET' && sub === '/drafts') {
    if (!ctx.need('netops.report.write')) return true;
    const { summary: _s, content: _c, ...meta } = SAMPLE_REPORT;
    ctx.send(200, { items: [meta] });
    return true;
  }

  if (ctx.method === 'GET' && sub.startsWith('/jobs/')) {
    if (!ctx.need('netops.report.write')) return true;
    ctx.send(200, { id: sub.slice('/jobs/'.length), status: 'done', result: { draft: SAMPLE_REPORT.summary } });
    return true;
  }

  const m = /^\/(weekly|monthly|quarterly)\/([^/]+)(\/draft|\/regenerate|\/publish|\/unpublish|\/ai-draft)?$/.exec(sub);
  if (!m) return false;
  const tail = m[3] ?? '';

  if (ctx.method === 'GET' && !tail) {
    if (!ctx.need('netops.report.read')) return true;
    if (SAMPLE_REPORT.status !== 'published') return ctx.fail(404, 'NETOPS_REPORT_NOT_FOUND', '找不到已發布報告'), true;
    ctx.send(200, SAMPLE_REPORT);
    return true;
  }
  if (ctx.method === 'GET' && tail === '/draft') {
    if (!ctx.need('netops.report.write')) return true;
    ctx.send(200, SAMPLE_REPORT);
    return true;
  }
  if (ctx.method === 'POST' && tail === '/ai-draft') {
    if (!ctx.need('netops.report.write')) return true;
    ctx.send(202, { jobId: 'mock-ai-draft-1' });
    return true;
  }
  if (ctx.method === 'PATCH' && !tail) {
    if (!ctx.need('netops.report.write')) return true;
    SAMPLE_REPORT.summary = String((ctx.body as { summary?: string })?.summary ?? '');
    ctx.send(200, SAMPLE_REPORT);
    return true;
  }
  if (ctx.method === 'POST' && tail === '/publish') {
    if (!ctx.need('netops.report.write')) return true;
    SAMPLE_REPORT.status = 'published';
    ctx.send(200, SAMPLE_REPORT);
    return true;
  }
  if (ctx.method === 'POST' && tail === '/unpublish') {
    if (!ctx.need('netops.report.write')) return true;
    SAMPLE_REPORT.status = 'draft';
    ctx.send(200, SAMPLE_REPORT);
    return true;
  }
  if (ctx.method === 'POST' && tail === '/regenerate') {
    if (!ctx.need('netops.report.write')) return true;
    ctx.send(200, SAMPLE_REPORT);
    return true;
  }
  return false;
}
