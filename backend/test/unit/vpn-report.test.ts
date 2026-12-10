/**
 * VP-5 管理報告 R9 / R10、VPN 每日統計來源、定案重算與年報單元測試(docs/VPN-REPORT-PLAN.md §6、§10):
 *   - createVpnReportSource.rollupDay:寫入 7 項 daily_metric + 2 項 daily_top;nodata 拋 RollupNoDataError
 *   - VP-2 32 小時定案(final)後觸發 onDayFinalized 重算該日 VPN 每日統計
 *   - 缺漏依來源分開判定({ pa, ad, vpn }):VPN 缺某天只影響 R9、R10,不影響 PA / AD
 *   - R9 / R10 不含帳號、姓名或 IP 明細,Top N <= 5,AI 擬稿提示詞納入 R9/R10 與 VPN 缺漏日
 *   - 年報:REPORT_TYPES 含 yearly、期間 1/1–12/31 對照去年(含閏年 366 天)、R2 與 R9 按月 12 點、回補可補 VPN
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { GpEvent, GpQueryReader } from '../../src/infra/clickhouse/gp-reader.js';
import type { DailyMetricRow, DailyMetricStore, DailyRollupStatusRow, DailyTopRow } from '../../src/infra/db/daily-metrics.js';
import type { IncidentStore } from '../../src/infra/db/incidents.js';
import { parseMissingDays, serializeMissingDays, type ReportRecord, type ReportStore, type ReportSummaryItem } from '../../src/infra/db/reports.js';
import type { VpnDayRow, VpnSessionQueryStore, VpnSessionRow } from '../../src/infra/db/vpn-sessions.js';
import { JobRunner } from '../../src/infra/jobs/index.js';
import { buildAiDraftPrompt, composeReportContent } from '../../src/modules/report/composer.js';
import { isPeriodEnded, latestCompletedPeriodKey, parsePeriod, REPORT_TYPES } from '../../src/modules/report/period.js';
import { createDailyRollupService } from '../../src/modules/report/rollup.js';
import { createReportService } from '../../src/modules/report/service.js';
import { createVpnReportSource, RollupNoDataError, TOP_DIMENSIONS, VPN_HOURS_SCALE, VPN_METRICS } from '../../src/modules/report/sources.js';
import { createVpnSessionService } from '../../src/modules/vpn/service.js';

const tw = (s: string) => Date.parse(`${s.replace(' ', 'T')}+08:00`);

function makeMemDailyStore(): DailyMetricStore {
  const metrics = new Map<string, DailyMetricRow>();
  const tops = new Map<string, DailyTopRow[]>();
  const statuses = new Map<string, DailyRollupStatusRow>();
  return {
    async replaceDay(day, source, rollupVersion, payload, computedAt) {
      for (const k of [...metrics.keys()]) if (k.startsWith(`${day}|${source}|`)) metrics.delete(k);
      for (const [m, v] of Object.entries(payload.metrics)) metrics.set(`${day}|${source}|${m}`, { day, source, metric: m, value: Math.round(v) });
      for (const k of [...tops.keys()]) if (k.startsWith(`${day}|${source}|`)) tops.delete(k);
      for (const [dim, rows] of Object.entries(payload.tops)) {
        tops.set(
          `${day}|${source}|${dim}`,
          rows.slice(0, 50).map((r, i) => ({ day, source, dimension: dim, rankNo: i + 1, name: r.name, value: Math.round(r.value), extra: r.extra ?? null })),
        );
      }
      statuses.set(`${day}|${source}`, { day, source, rollupVersion, status: 'ok', error: null, computedAt: computedAt.toISOString() });
    },
    async recordFailure(day, source, rollupVersion, error, computedAt) {
      statuses.set(`${day}|${source}`, { day, source, rollupVersion, status: 'failed', error, computedAt: computedAt.toISOString() });
    },
    async recordNoData(day, source, rollupVersion, reason, computedAt) {
      statuses.set(`${day}|${source}`, { day, source, rollupVersion, status: 'nodata', error: reason, computedAt: computedAt.toISOString() });
    },
    async readMetrics(fromDay, toDay, source) {
      return [...metrics.values()].filter((r) => r.day >= fromDay && r.day <= toDay && (!source || r.source === source));
    },
    async readTops(fromDay, toDay, source, dimension) {
      const out: DailyTopRow[] = [];
      for (const list of tops.values()) {
        for (const r of list) {
          if (r.day >= fromDay && r.day <= toDay && (!source || r.source === source) && (!dimension || r.dimension === dimension)) out.push(r);
        }
      }
      return out;
    },
    async readStatus(fromDay, toDay) {
      return [...statuses.values()].filter((r) => (!fromDay || r.day >= fromDay) && (!toDay || r.day <= toDay));
    },
  };
}

describe('VP-5 VPN 每日統計來源與定案後重算', () => {
  it('createVpnReportSource.rollupDay 計算 7 項指標與 2 項排行;nodata 拋 RollupNoDataError', async () => {
    const days: VpnDayRow[] = [
      { day: '2026-12-07', status: 'final', sessionCount: 3, openCount: 0, pairVersion: 1, error: null, computedAt: '2026-12-09T00:00:00Z' },
      { day: '2026-11-01', status: 'nodata', sessionCount: 0, openCount: 0, pairVersion: 1, error: '早於 VP-1 上線', computedAt: '2026-12-09T00:00:00Z' },
    ];
    const sessions: VpnSessionRow[] = [
      {
        loginDay: '2026-12-07', account: 'S000001', accountRaw: 'corp\\S000001', machine: 'NB001',
        loginAt: tw('2026-12-07 09:00:00'), logoutAt: tw('2026-12-07 11:30:00'), durationSec: 9000,
        endReason: 'logout', publicIp: '203.0.113.1', privateIp: '172.16.3.1', region: 'TW', clientVer: '6.2.1', os: 'Windows',
      },
      {
        loginDay: '2026-12-07', account: 'S000002', accountRaw: 'corp\\S000002', machine: 'NB002',
        loginAt: tw('2026-12-07 10:00:00'), logoutAt: tw('2026-12-07 12:00:00'), durationSec: 7200,
        endReason: 'logout', publicIp: '203.0.113.2', privateIp: '172.16.3.2', region: 'SG', clientVer: '6.2.1', os: 'macOS',
      },
      {
        // unknown 不計入統計
        loginDay: '2026-12-07', account: 'S000003', accountRaw: 'corp\\S000003', machine: 'NB003',
        loginAt: tw('2026-12-07 08:00:00'), logoutAt: null, durationSec: null,
        endReason: 'unknown', publicIp: '203.0.113.3', privateIp: '', region: 'JP', clientVer: '6.2.1', os: 'Windows',
      },
    ];
    const fakeStore = {
      async readDays(f: string, t: string) {
        return days.filter((d) => d.day >= f && d.day <= t);
      },
      async readSessions() {
        return sessions;
      },
    } as unknown as VpnSessionQueryStore;
    const fakeReader = {
      async failureSummary() {
        return { totalFailures: 45, uniqueIps: 4, companyFailures: 1, nonCompanyFailures: 44, topCountries: [{ region: 'DE', count: 30 }, { region: 'US', count: 15 }] };
      },
      async failureTopIps() {
        return [{ publicIp: '198.51.100.1', region: 'DE', failCount: 30, distinctAccounts: 10, everSucceeded: false }];
      },
    } as unknown as GpQueryReader;

    const src = createVpnReportSource(fakeStore, fakeReader, 1096);
    const res = await src.rollupDay('2026-12-07');
    assert.equal(res.metrics[VPN_METRICS.users], 2);
    assert.equal(res.metrics[VPN_METRICS.sessions], 2);
    assert.equal(res.metrics[VPN_METRICS.hours], Math.round(4.5 * VPN_HOURS_SCALE)); // 2.5h + 2.0h = 4.50h
    assert.equal(res.metrics[VPN_METRICS.peakConcurrent], 2); // 10:00–11:30 同時 2 人
    assert.equal(res.metrics[VPN_METRICS.fail], 45);
    assert.equal(res.metrics[VPN_METRICS.failIps], 4);
    assert.equal(res.metrics[VPN_METRICS.foreignSuccess], 1); // SG
    assert.equal(res.tops[TOP_DIMENSIONS.failCountry]!.length, 2);
    assert.equal(res.tops[TOP_DIMENSIONS.failIp]!.length, 1);

    await assert.rejects(() => src.rollupDay('2026-11-01'), RollupNoDataError);
    await assert.rejects(() => src.rollupDay('2026-10-01'), RollupNoDataError);
  });

  it('VP-2 日結變為 final(32h 定案)後自動呼叫 onDayFinalized 重算該日 VPN 每日統計', async () => {
    const finalized: string[] = [];
    const savedDays = new Map<string, VpnDayRow>();
    const savedSessions = new Map<string, VpnSessionRow[]>();
    const vpnStore: VpnSessionQueryStore = {
      async replaceDay(day, sessions, status, pairVersion, computedAt) {
        savedSessions.set(day, sessions.map((s) => ({ ...s, loginDay: day })));
        savedDays.set(day, { day, status, sessionCount: sessions.length, openCount: 0, pairVersion, error: null, computedAt: computedAt.toISOString() });
      },
      async recordDay() {},
      async readDays(f, t) {
        return [...savedDays.values()].filter((d) => d.day >= f && d.day <= t);
      },
      async purgeBefore() {
        return 0;
      },
      async readSessions(flt) {
        return savedSessions.get(flt.fromDay) ?? [];
      },
      async querySessionsPage() {
        return { items: [], total: 0 };
      },
    };
    const evs: GpEvent[] = [
      {
        time: tw('2026-12-07 09:00:00'), account: 'S000001', accountRaw: 'S000001', machine: 'NB1',
        eventId: 'gateway-register', stage: 'login', status: 'success', description: '',
        publicIp: '203.0.113.1', privateIp: '0.0.0.0', region: 'TW', clientVer: '6.2', os: 'Windows',
      },
      {
        time: tw('2026-12-07 11:00:00'), account: 'S000001', accountRaw: 'S000001', machine: 'NB1',
        eventId: 'gateway-logout', stage: 'logout', status: 'success', description: 'client logout',
        publicIp: '203.0.113.1', privateIp: '172.16.3.1', region: 'TW', clientVer: '6.2', os: 'Windows',
      },
    ];
    const gpReader = {
      async earliest() {
        return tw('2026-12-01 00:00:00');
      },
      async sessionEvents() {
        return evs;
      },
      async failureSummary() {
        return { totalFailures: 3, uniqueIps: 1, companyFailures: 0, nonCompanyFailures: 3, topCountries: [{ region: 'DE', count: 3 }] };
      },
      async failureTopIps() {
        return [{ publicIp: '198.51.100.9', region: 'DE', failCount: 3, distinctAccounts: 2, everSucceeded: false }];
      },
    } as unknown as GpQueryReader;

    const dailyStore = makeMemDailyStore();
    const jobs = new JobRunner();
    const rollupSvc = createDailyRollupService({
      store: dailyStore,
      sources: [createVpnReportSource(vpnStore, gpReader, 1096)],
      jobs,
      now: () => new Date(tw('2026-12-09 10:00:00')),
      scheduleEnabled: false,
    });

    const vpnSvc = createVpnSessionService({
      store: vpnStore,
      reader: gpReader,
      ttlDays: 365,
      keepDays: 1096,
      now: () => tw('2026-12-09 10:00:00'), // 距離 12/07 結束已超過 32 小時 → final
      onDayFinalized: async (day) => {
        finalized.push(day);
        await rollupSvc.runDay(day, { sources: ['vpn'], force: true });
      },
      scheduleEnabled: false,
    });

    const r = await vpnSvc.runDay('2026-12-07');
    assert.equal(r.status, 'final');
    assert.deepEqual(finalized, ['2026-12-07']);
    const metrics = await dailyStore.readMetrics('2026-12-07', '2026-12-07', 'vpn');
    assert.equal(metrics.find((m) => m.metric === 'hours')?.value, 200); // 2.00h * 100
    jobs.close();
  });
});

describe('VP-5 缺漏依來源分開判定、R9/R10 與年報', () => {
  const zeroInc = { opened: 0, resolved: 0, open: 0, investigating: 0, falsePositive: 0, avgResolveMinutes: null, byCategory: {}, bySeverity: {}, bySource: {} };

  it('年報期間計算:REPORT_TYPES 含 yearly、跨年與閏年邊界、未結束年不可產出', () => {
    assert.ok(REPORT_TYPES.includes('yearly'));
    const b2025 = parsePeriod('yearly', '2025');
    assert.equal(b2025.fromDay, '2025-01-01');
    assert.equal(b2025.toDay, '2025-12-31');
    assert.equal(b2025.prevPeriodKey, '2024');
    assert.equal(b2025.prevFromDay, '2024-01-01');
    assert.equal(b2025.prevToDay, '2024-12-31');

    assert.equal(isPeriodEnded(b2025, new Date('2025-12-31T12:00:00+08:00')), false);
    assert.equal(isPeriodEnded(b2025, new Date('2026-01-01T04:00:00+08:00')), true);
    assert.equal(latestCompletedPeriodKey('yearly', new Date('2026-01-01T04:00:00+08:00')), '2025');
    assert.throws(() => parsePeriod('yearly', '2025-01'), /年報期間格式錯誤/);
  });

  it('VPN 缺漏只讓 R9/R10 資料不足,不影響 PA 與 AD;完整時產出 R9/R10 且不含帳號與 IP 明細', () => {
    const bounds = parsePeriod('weekly', '2026-W49');
    const days = ['2026-11-30', '2026-12-01', '2026-12-02', '2026-12-03', '2026-12-04', '2026-12-05', '2026-12-06'];
    const paAd = days.flatMap((day) => [
      { day, source: 'pa', metric: 'threat_total', value: 10 },
      { day, source: 'pa', metric: 'sev_critical', value: 1 },
      { day, source: 'pa', metric: 'sev_high', value: 2 },
      { day, source: 'pa', metric: 'sev_medium', value: 3 },
      { day, source: 'pa', metric: 'sev_low', value: 4 },
      { day, source: 'pa', metric: 'action_deny', value: 5 },
      { day, source: 'pa', metric: 'action_allow', value: 95 },
      { day, source: 'ad', metric: 'auth_fail', value: 2 },
      { day, source: 'ad', metric: 'lockout', value: 0 },
      { day, source: 'ad', metric: 'privilege_change', value: 0 },
      { day, source: 'ad', metric: 'repeat_lockout_accounts', value: 0 },
    ]);

    // 情境 1:VPN 缺 11/30(例如 VP-1 12/01 才上線)
    const vpnPartial = days.slice(1).flatMap((day) => [
      { day, source: 'vpn', metric: 'users', value: 8 },
      { day, source: 'vpn', metric: 'sessions', value: 12 },
      { day, source: 'vpn', metric: 'hours', value: 2400 },
      { day, source: 'vpn', metric: 'peak_concurrent', value: 4 },
      { day, source: 'vpn', metric: 'fail', value: 20 },
      { day, source: 'vpn', metric: 'fail_ips', value: 3 },
      { day, source: 'vpn', metric: 'foreign_success', value: 1 },
    ]);
    const c1 = composeReportContent({
      bounds,
      curMetrics: [...paAd, ...vpnPartial],
      prevMetrics: [],
      curTops: [],
      prevTops: [],
      curIncStats: zeroInc,
      prevIncStats: zeroInc,
      timelineItems: [],
    });
    assert.deepEqual(c1.meta.missingBySource, { pa: [], ad: [], vpn: ['2026-11-30'] });
    // V5-M1: missingDays 只含 PA / AD,VPN 缺漏不併入 missingDays
    assert.deepEqual(c1.meta.missingDays, []);
    assert.equal(c1.r1Kpis.find((k) => k.key === 'paThreatTotal')?.insufficient, false);
    assert.equal(c1.r6AdSecurity.insufficient, false);
    assert.equal(c1.r9VpnUsage?.insufficient, true);
    assert.equal(c1.r10VpnSecurity?.insufficient, true);
    assert.ok(buildAiDraftPrompt(c1).includes('VPN 缺 1 天:2026-11-30'));

    // 情境 2:VPN 7 天齊全,檢查 R9/R10 數字與隱私(不含帳號、不含 IP 明細、Top N <= 5)
    const vpnFull = days.flatMap((day) => [
      { day, source: 'vpn', metric: 'users', value: 8 },
      { day, source: 'vpn', metric: 'sessions', value: 12 },
      { day, source: 'vpn', metric: 'hours', value: 2400 }, // 24.00h / day
      { day, source: 'vpn', metric: 'peak_concurrent', value: 5 },
      { day, source: 'vpn', metric: 'fail', value: 20 },
      { day, source: 'vpn', metric: 'fail_ips', value: 3 },
      { day, source: 'vpn', metric: 'foreign_success', value: 1 },
    ]);
    const vpnTops: DailyTopRow[] = [
      ...['DE', 'US', 'PL', 'HK', 'NL', 'RU'].map((c, idx) => ({
        day: '2026-12-01', source: 'vpn', dimension: 'fail_country', rankNo: idx + 1, name: c, value: 100 - idx * 10, extra: null,
      })),
      { day: '2026-12-01', source: 'vpn', dimension: 'fail_ip', rankNo: 1, name: '198.51.100.77', value: 50, extra: null },
      { day: '2026-12-02', source: 'vpn', dimension: 'fail_ip', rankNo: 1, name: '198.51.100.77', value: 40, extra: null },
      { day: '2026-12-02', source: 'vpn', dimension: 'fail_ip', rankNo: 2, name: '198.51.100.88', value: 20, extra: null },
    ];
    const c2 = composeReportContent({
      bounds,
      curMetrics: [...paAd, ...vpnFull],
      prevMetrics: [],
      curTops: vpnTops,
      prevTops: [],
      curIncStats: zeroInc,
      prevIncStats: zeroInc,
      timelineItems: [],
      vpnDistinctUsers: 14,
    });
    assert.equal(c2.r9VpnUsage?.insufficient, false);
    assert.equal(c2.r9VpnUsage?.users, 14);
    assert.equal(c2.r9VpnUsage?.totalHours, 168); // 24 * 7
    assert.equal(c2.r9VpnUsage?.avgHoursPerUser, 12); // 168 / 14
    assert.equal(c2.r9VpnUsage?.peakConcurrent, 5);
    assert.equal(c2.r10VpnSecurity?.failCount, 140);
    assert.equal(c2.r10VpnSecurity?.foreignSuccess, 7);
    assert.equal(c2.r10VpnSecurity?.topFailCountries.length, 5); // Top N <= 5
    assert.ok(!JSON.stringify(c2).includes('198.51.100.77'), '報告內容不可出現來源 IP 明細');
    const prompt = buildAiDraftPrompt(c2);
    assert.ok(prompt.includes('VPN 使用(R9)'));
    assert.ok(prompt.includes('VPN 安全(R10)'));
    assert.ok(!prompt.includes('198.51.100.77'));
  });

  it('年報 R2 與 R9 趨勢按 12 個月輸出(1月–12月),缺漏月為 null', () => {
    const bounds = parsePeriod('yearly', '2025');
    // 只塞 1 月完整 31 天 PA 與 VPN 資料
    const janDays = Array.from({ length: 31 }, (_, i) => `2025-01-${String(i + 1).padStart(2, '0')}`);
    const curMetrics = janDays.flatMap((day) => [
      { day, source: 'pa', metric: 'threat_total', value: 10 },
      { day, source: 'vpn', metric: 'users', value: 6 },
    ]);
    const c = composeReportContent({
      bounds,
      curMetrics,
      prevMetrics: [],
      curTops: [],
      prevTops: [],
      curIncStats: zeroInc,
      prevIncStats: zeroInc,
      timelineItems: [],
    });
    assert.equal(c.r2Trend.granularity, 'month');
    assert.equal(c.r2Trend.labels.length, 12);
    assert.equal(c.r2Trend.labels[0], '1月');
    assert.equal(c.r2Trend.labels[11], '12月');
    assert.equal(c.r2Trend.current[0], 310);
    assert.equal(c.r2Trend.current[1], null); // 2月缺資料為 null
    assert.equal(c.r9VpnUsage?.trend.granularity, 'month');
    assert.equal(c.r9VpnUsage?.trend.labels.length, 12);
    assert.equal(c.r9VpnUsage?.trend.current[0], 6);
    assert.equal(c.r9VpnUsage?.trend.current[1], null);
    // V5-L3: 年報 R6 標籤與 R2 / R9 一致用「N月」
    assert.equal(c.r6AdSecurity.trend[0]?.day, '1月');
    assert.equal(c.r6AdSecurity.trend[11]?.day, '12月');
  });

  it('V5-M1: serializeMissingDays 遇年報 365 個缺漏日截斷到最後完整日期並加 "…",不超過 400 字元且可合法 JSON 解析', () => {
    const startMs = Date.parse('2025-01-01T00:00:00Z');
    const all365 = Array.from({ length: 365 }, (_, i) => new Date(startMs + i * 86_400_000).toISOString().slice(0, 10));
    const raw = serializeMissingDays(all365, 400);
    assert.ok(raw !== null);
    assert.ok(raw.length <= 400, `長度應 <= 400,實際為 ${raw.length}`);
    const parsed = JSON.parse(raw);
    assert.ok(Array.isArray(parsed));
    assert.equal(parsed[parsed.length - 1], '…');
    assert.ok(parsed.length > 25, '應保留多筆完整日期');
    for (const d of parsed.slice(0, -1)) {
      assert.match(d, /^\d{4}-\d{2}-\d{2}$/);
    }
    assert.deepEqual(parseMissingDays(raw), parsed);
    assert.equal(serializeMissingDays([]), null);
  });

  it('V5-M2: VPN 來源 retentionDays 對齊 gpTtlDays,回補超過保留期記 nodata 不寫 0 失敗', async () => {
    let rollupCalled = false;
    const fakeStore = {
      async readDays() {
        rollupCalled = true;
        return [{ day: '2026-12-01', status: 'final', sessionCount: 1, openCount: 0, pairVersion: 1, error: null, computedAt: '2026-12-09T00:00:00Z' }];
      },
      async readSessions() {
        return [];
      },
    } as unknown as VpnSessionQueryStore;
    const fakeReader = {
      async failureSummary() {
        return { totalFailures: 0, uniqueIps: 0, companyFailures: 0, nonCompanyFailures: 0, topCountries: [] };
      },
      async failureTopIps() {
        return [];
      },
    } as unknown as GpQueryReader;

    const src = createVpnReportSource(fakeStore, fakeReader, 3); // 模擬測試區 gpTtlDays = 3
    assert.equal(src.retentionDays, 3);
    const dailyStore = makeMemDailyStore();
    const jobs = new JobRunner();
    const rollupSvc = createDailyRollupService({
      store: dailyStore,
      sources: [src],
      jobs,
      now: () => new Date(tw('2026-12-09 10:00:00')),
      scheduleEnabled: false,
    });

    // 2026-12-01 距今 8 天 > gpTtlDays(3) → 應記 nodata 且不寫 0 指標
    await rollupSvc.runDay('2026-12-01', { sources: ['vpn'], force: true });
    assert.equal(rollupCalled, false);
    const statuses = await dailyStore.readStatus('2026-12-01', '2026-12-01');
    assert.equal(statuses[0]?.status, 'nodata');
    const metrics = await dailyStore.readMetrics('2026-12-01', '2026-12-01', 'vpn');
    assert.equal(metrics.length, 0);
    jobs.close();
  });

  it('V5-M3 + V5-L2 + V5-L1: 定案後自動重新產生含該日的未發布草稿(週/月/季/年),已發布不動;countDistinctUsers 失敗記 warn 並標近似值', async () => {
    const reports = new Map<string, ReportRecord>();
    const makeRec = (type: ReportSummaryItem['type'], periodKey: string, status: 'draft' | 'published', marker: number): ReportRecord => ({
      type,
      periodKey,
      status,
      missingDays: [],
      generatedAt: '2027-01-01T00:00:00.000Z',
      publishedAt: status === 'published' ? '2027-01-02T00:00:00.000Z' : null,
      publishedBy: status === 'published' ? { emp: 'S1', name: 'Admin' } : null,
      version: '0000000000000001',
      summary: null,
      content: { marker },
    });
    // 2026-12-07 落在 2026-W50、2026-12、2026-Q4、2026;不在 2026-W49
    reports.set('weekly|2026-W50', makeRec('weekly', '2026-W50', 'draft', 1));
    reports.set('monthly|2026-12', makeRec('monthly', '2026-12', 'draft', 1));
    reports.set('quarterly|2026-Q4', makeRec('quarterly', '2026-Q4', 'published', 999));
    reports.set('yearly|2026', makeRec('yearly', '2026', 'draft', 1));
    reports.set('weekly|2026-W49', makeRec('weekly', '2026-W49', 'draft', 777));

    const reportStore: ReportStore = {
      async list({ type, includeDrafts }) {
        return [...reports.values()].filter((r) => (!type || r.type === type) && (includeDrafts || r.status === 'published'));
      },
      async get(type, pk) {
        return reports.get(`${type}|${pk}`) ?? null;
      },
      async upsertDraft(input) {
        const cur = reports.get(`${input.type}|${input.periodKey}`);
        if (cur?.status === 'published') throw new Error('不可覆寫已發布報告');
        const next: ReportRecord = {
          type: input.type as ReportSummaryItem['type'],
          periodKey: input.periodKey,
          status: 'draft',
          missingDays: input.missingDays,
          generatedAt: input.generatedAt.toISOString(),
          publishedAt: null,
          publishedBy: null,
          version: '0000000000000002',
          summary: cur?.summary ?? null,
          content: input.content,
        };
        reports.set(`${input.type}|${input.periodKey}`, next);
        return next;
      },
      async updateSummary() {
        return null;
      },
      async publish() {
        return null;
      },
      async unpublish() {
        return null;
      },
    };
    const dailyStore = makeMemDailyStore();
    // 為 2026-W50(12/07–12/13)寫入完整 VPN 每日統計以驗 V5-L2 近似值標示
    for (let d = 7; d <= 13; d++) {
      const day = `2026-12-${String(d).padStart(2, '0')}`;
      await dailyStore.replaceDay(
        day,
        'vpn',
        1,
        {
          metrics: { users: 9, sessions: 12, hours: 1800, peak_concurrent: 4, fail: 15, fail_ips: 3, foreign_success: 1 },
          tops: {},
        },
        new Date('2027-01-03T00:00:00Z'),
      );
    }
    const incidentStore = {
      async stats() {
        return zeroInc;
      },
      async timeline() {
        return { items: [] };
      },
    } as unknown as IncidentStore;
    const warns: string[] = [];
    const failingVpnStore = {
      async countDistinctUsers() {
        throw new Error('sql timeout');
      },
    } as unknown as VpnSessionQueryStore;

    const jobs = new JobRunner();
    const svc = createReportService({
      reportStore,
      dailyStore,
      incidentStore,
      vpnStore: failingVpnStore,
      jobs,
      log: { warn: (_o, m) => warns.push(m) },
      now: () => new Date('2027-01-05T05:00:00+08:00'),
      scheduleEnabled: false,
    });

    const regResult = await svc.regenerateDraftsContainingDay('2026-12-07');
    assert.deepEqual(regResult.updated.sort(), ['monthly/2026-12', 'weekly/2026-W50', 'yearly/2026']);
    assert.deepEqual(regResult.failed, []);
    // 已發布的季報與無關的 W49 一律不動
    assert.deepEqual(reports.get('quarterly|2026-Q4')?.content, { marker: 999 });
    assert.deepEqual(reports.get('weekly|2026-W49')?.content, { marker: 777 });
    // V5-L2: countDistinctUsers 失敗記錄 warn 且標示 usersApproximate = true
    assert.ok(warns.some((m) => m.includes('去重使用人數失敗')));
    const w50 = reports.get('weekly|2026-W50')!.content as ReturnType<typeof composeReportContent>;
    assert.equal(w50.r9VpnUsage?.users, 9);
    assert.equal(w50.r9VpnUsage?.usersApproximate, true);
    const prompt = buildAiDraftPrompt(w50);
    assert.ok(prompt.includes('使用人數(約)'));
    assert.ok(prompt.includes('失敗來源 IP 數(約)')); // V5-L1
    jobs.close();
  });

  it('VP-6 #4: regenerateDraftsContainingDay 單份草稿失敗不中斷其餘草稿,記 log 並回傳 updated 與 failed 清單', async () => {
    const reports = new Map<string, ReportRecord>();
    const makeRec = (type: ReportSummaryItem['type'], periodKey: string): ReportRecord => ({
      type,
      periodKey,
      status: 'draft',
      content: { marker: 1 },
      summary: null,
      missingDays: [],
      generatedAt: '2027-01-02T00:00:00Z',
      publishedAt: null,
      publishedBy: null,
      version: '0000000000000001',
    });
    reports.set('weekly|2026-W50', makeRec('weekly', '2026-W50'));
    reports.set('monthly|2026-12', makeRec('monthly', '2026-12'));
    reports.set('yearly|2026', makeRec('yearly', '2026'));

    const reportStore: ReportStore = {
      async list({ type, includeDrafts }) {
        return [...reports.values()].filter((r) => (!type || r.type === type) && (includeDrafts || r.status === 'published'));
      },
      async get(type, periodKey) {
        return reports.get(`${type}|${periodKey}`) ?? null;
      },
      async upsertDraft(input) {
        if (input.type === 'monthly' && input.periodKey === '2026-12') {
          throw new Error('SQL deadlock on monthly draft');
        }
        const rec: ReportRecord = {
          type: input.type as ReportSummaryItem['type'],
          periodKey: input.periodKey,
          status: 'draft',
          content: input.content,
          summary: null,
          missingDays: input.missingDays,
          generatedAt: input.generatedAt.toISOString(),
          publishedAt: null,
          publishedBy: null,
          version: '0000000000000002',
        };
        reports.set(`${input.type}|${input.periodKey}`, rec);
        return rec;
      },
      async updateSummary() {
        return null;
      },
      async publish() {
        return null;
      },
      async unpublish() {
        return null;
      },
    };
    const dailyStore = makeMemDailyStore();
    const incidentStore = {
      async stats() {
        return zeroInc;
      },
      async timeline() {
        return { items: [] };
      },
    } as unknown as IncidentStore;
    const warns: string[] = [];
    const jobs = new JobRunner();
    const svc = createReportService({
      reportStore,
      dailyStore,
      incidentStore,
      jobs,
      log: { warn: (_o, m) => warns.push(m) },
      now: () => new Date('2027-01-05T05:00:00+08:00'),
      scheduleEnabled: false,
    });

    const res = await svc.regenerateDraftsContainingDay('2026-12-07');
    assert.deepEqual(res.updated.sort(), ['weekly/2026-W50', 'yearly/2026']);
    assert.equal(res.failed.length, 1);
    assert.equal(res.failed[0]!.report, 'monthly/2026-12');
    assert.match(res.failed[0]!.error, /SQL deadlock/);
    assert.ok(warns.some((m) => m.includes('繼續處理其餘草稿')));
    jobs.close();
  });

  it('V5-M4: onDayFinalized 失敗後記錄待重試日並於下次 catchUp 補算,亦支援重啟後依 findUnfinalizedRollupDays 補算', async () => {
    const savedDays = new Map<string, VpnDayRow>();
    const vpnStore: VpnSessionQueryStore = {
      async replaceDay(day, sessions, status, pairVersion, computedAt) {
        savedDays.set(day, { day, status, sessionCount: sessions.length, openCount: 0, pairVersion, error: null, computedAt: computedAt.toISOString() });
      },
      async recordDay() {},
      async readDays(f, t) {
        return [...savedDays.values()].filter((d) => d.day >= f && d.day <= t);
      },
      async purgeBefore() {
        return 0;
      },
      async readSessions() {
        return [];
      },
      async querySessionsPage() {
        return { items: [], total: 0 };
      },
    };
    const gpReader = {
      async earliest() {
        return tw('2026-12-07 00:00:00');
      },
      async sessionEvents() {
        return [];
      },
    } as unknown as GpQueryReader;

    let attempts = 0;
    const succeeded: string[] = [];
    const vpnSvc = createVpnSessionService({
      store: vpnStore,
      reader: gpReader,
      ttlDays: 365,
      keepDays: 1096,
      now: () => tw('2026-12-09 10:00:00'),
      onDayFinalized: async (day) => {
        attempts++;
        if (attempts === 1) throw new Error('DB transient error');
        succeeded.push(day);
      },
      scheduleEnabled: false,
    });

    // 第一次定案時 onDayFinalized 失敗 → 不中斷 runDay,進入待重試清單
    const r = await vpnSvc.runDay('2026-12-07');
    assert.equal(r.status, 'final');
    assert.equal(attempts, 1);
    assert.deepEqual(succeeded, []);

    // 下次 catchUp 自動重試待補算日並成功(12/08 則是 partial)
    await vpnSvc.catchUp();
    assert.deepEqual(succeeded, ['2026-12-07']);

    // 重啟模擬:新實例透過 findUnfinalizedRollupDays 偵測已 final 但尚未補算的 12/07
    const recovered: string[] = [];
    const restartedSvc = createVpnSessionService({
      store: vpnStore,
      reader: gpReader,
      ttlDays: 365,
      keepDays: 1096,
      now: () => tw('2026-12-09 11:00:00'),
      onDayFinalized: async (day) => {
        recovered.push(day);
      },
      findUnfinalizedRollupDays: async (_f, _t, finals) => finals.map((d) => d.day),
      scheduleEnabled: false,
    });
    await restartedSvc.catchUp();
    assert.deepEqual(recovered, ['2026-12-07']);
  });
});
