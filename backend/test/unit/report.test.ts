/**
 * RP-2 管理報告單元測試:
 *   - 跨年週(2026-W53 / 2027-W01)、閏年(2028-02 / 2027-02 YoY)、季邊界(2026-Q1 → 2025-Q4)
 *   - 資料缺漏標示 insufficient: true / null(絕不顯示 0)、Top 5 新出現標 isNew、R7 精簡甘特圖最多 10 筆
 *   - 已發布不可重新產生(409)、撤回發布退回 draft 並歸檔歷史、版本衝突 409、viewer 看不到草稿(404)、AI 擬稿只送統計數字
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../../src/app.js';
import { loadConfig } from '../../src/config.js';
import { AppError } from '../../src/errors.js';
import type { DailyMetricStore } from '../../src/infra/db/daily-metrics.js';
import type { IncidentStore } from '../../src/infra/db/incidents.js';
import type { ReportRecord, ReportStore } from '../../src/infra/db/reports.js';
import { buildAiDraftPrompt, composeReportContent, isIpRangeCountry } from '../../src/modules/report/composer.js';
import { isPeriodEnded, parsePeriod } from '../../src/modules/report/period.js';
import { createReportService } from '../../src/modules/report/service.js';

function createMemoryReportStore(): { store: ReportStore; historyCount: () => number } {
  const map = new Map<string, ReportRecord>();
  const history: unknown[] = [];
  let ver = 1;
  const nextVer = () => (ver++).toString(16).padStart(16, '0');

  const store: ReportStore = {
    async list({ type, includeDrafts }) {
      return [...map.values()]
        .filter((r) => (!type || r.type === type) && (includeDrafts || r.status === 'published'))
        .map(({ summary: _s, content: _c, ...rest }) => rest);
    },
    async get(type, periodKey) {
      return map.get(`${type}:${periodKey}`) ?? null;
    },
    async upsertDraft(input) {
      const k = `${input.type}:${input.periodKey}`;
      const cur = map.get(k);
      if (cur && cur.status === 'published') {
        throw new AppError(409, 'NETOPS_REPORT_PUBLISHED', '報告已發布,請先撤回發布後再重新產生');
      }
      const next: ReportRecord = {
        type: input.type as 'weekly' | 'monthly' | 'quarterly',
        periodKey: input.periodKey,
        status: 'draft',
        summary: cur?.summary ?? null,
        content: input.content,
        missingDays: input.missingDays,
        generatedAt: input.generatedAt.toISOString(),
        publishedAt: null,
        publishedBy: null,
        version: nextVer(),
      };
      map.set(k, next);
      return next;
    },
    async updateSummary(type, periodKey, version, summary) {
      const k = `${type}:${periodKey}`;
      const cur = map.get(k);
      if (!cur) return null;
      if (cur.status === 'published') throw new AppError(409, 'NETOPS_REPORT_PUBLISHED', '已發布不可編輯');
      if (cur.version !== version) throw new AppError(409, 'NETOPS_REPORT_VERSION_CONFLICT', '版本衝突');
      const next: ReportRecord = { ...cur, summary, version: nextVer() };
      map.set(k, next);
      return next;
    },
    async publish(type, periodKey, actor, at) {
      const k = `${type}:${periodKey}`;
      const cur = map.get(k);
      if (!cur) return null;
      const next: ReportRecord = { ...cur, status: 'published', publishedAt: at.toISOString(), publishedBy: actor, version: nextVer() };
      map.set(k, next);
      return next;
    },
    async unpublish(type, periodKey, at) {
      const k = `${type}:${periodKey}`;
      const cur = map.get(k);
      if (!cur) return null;
      if (cur.status === 'published') history.push({ ...cur, archivedAt: at.toISOString() });
      const next: ReportRecord = { ...cur, status: 'draft', publishedAt: null, publishedBy: null, version: nextVer() };
      map.set(k, next);
      return next;
    },
  };
  return { store, historyCount: () => history.length };
}

describe('RP-2 期間計算與報告組合純函式', () => {
  it('跨年 ISO 週(2026-W53 / 2027-W01)、閏年(2028-02)與季邊界(2026-Q1 → 2025-Q4)', () => {
    const w53 = parsePeriod('weekly', '2026-W53');
    assert.equal(w53.fromDay, '2026-12-28');
    assert.equal(w53.toDay, '2027-01-03');
    assert.equal(w53.prevPeriodKey, '2026-W52');

    const w01 = parsePeriod('weekly', '2027-W01');
    assert.equal(w01.fromDay, '2027-01-04');
    assert.equal(w01.toDay, '2027-01-10');
    assert.equal(w01.prevPeriodKey, '2026-W53');

    const leap = parsePeriod('monthly', '2028-02');
    assert.equal(leap.fromDay, '2028-02-01');
    assert.equal(leap.toDay, '2028-02-29');
    assert.equal(leap.yoyPeriodKey, '2027-02');
    assert.equal(leap.yoyToDay, '2027-02-28');

    const q1 = parsePeriod('quarterly', '2026-Q1');
    assert.equal(q1.fromDay, '2026-01-01');
    assert.equal(q1.toDay, '2026-03-31');
    assert.equal(q1.prevPeriodKey, '2025-Q4');
    assert.equal(q1.prevFromDay, '2025-10-01');
    assert.equal(q1.prevToDay, '2025-12-31');

    // 尚未結束判定
    assert.equal(isPeriodEnded(w53, new Date('2027-01-03T10:00:00Z')), false);
    assert.equal(isPeriodEnded(w53, new Date('2027-01-04T00:00:00Z')), true);
  });

  it('資料缺漏標示 insufficient / null(不顯示 0)、Top 5 標 isNew、R7 甘特圖最多 10 筆且 AI 提示只送統計', () => {
    const bounds = parsePeriod('weekly', '2026-W48');
    const content = composeReportContent({
      bounds,
      // PA 七天齊全(Top 5 才會列出),AD 全缺
      curMetrics: ['23', '24', '25', '26', '27', '28', '29'].map((d) => ({ day: `2026-11-${d}`, source: 'pa', metric: 'threat_total', value: 120 })),
      prevMetrics: ['16', '17', '18', '19', '20', '21', '22'].map((d) => ({ day: `2026-11-${d}`, source: 'pa', metric: 'threat_total', value: 100 })),
      curTops: [
        { day: '2026-11-23', source: 'pa', dimension: 'threat_name', rankNo: 1, name: 'New Exploit', value: 80, extra: 'critical' },
      ],
      prevTops: [
        { day: '2026-11-16', source: 'pa', dimension: 'threat_name', rankNo: 1, name: 'Old Scan', value: 50, extra: 'medium' },
      ],
      curIncStats: { opened: 2, resolved: 1, open: 1, investigating: 0, falsePositive: 0, avgResolveMinutes: 45, byCategory: { threat: 2 }, bySeverity: {}, bySource: {} },
      prevIncStats: { opened: 1, resolved: 1, open: 0, investigating: 0, falsePositive: 0, avgResolveMinutes: 30, byCategory: {}, bySeverity: {}, bySource: {} },
      timelineItems: Array.from({ length: 12 }, (_, i) => ({
        id: `INC-2026-${String(i + 1).padStart(4, '0')}`,
        title: `高危事件 ${i + 1}`,
        severity: 'high' as const,
        category: 'threat' as const,
        status: 'open' as const,
        sources: ['pa'],
        occurredFrom: null,
        occurredTo: null,
        openedAt: '2026-11-24T00:00:00.000Z',
        resolvedAt: null,
        entries: [],
      })),
    });

    // AD 無資料 → insufficient: true, value: null(絕不是 0)
    const adFailKpi = content.r1Kpis.find((k) => k.key === 'adAuthFail');
    assert.equal(adFailKpi?.insufficient, true);
    assert.equal(adFailKpi?.value, null);
    assert.equal(content.r6AdSecurity.insufficient, true);
    // B6:任一來源缺就算缺漏日(AD 七天都缺 → 7 天),並依來源列出
    assert.equal(content.meta.missingDays.length, 7);
    assert.deepEqual(content.meta.missingBySource?.pa, []);
    assert.equal(content.meta.missingBySource?.ad.length, 7);
    const paKpi = content.r1Kpis.find((k) => k.key === 'paThreatTotal');
    assert.equal(paKpi?.value, 840);
    assert.equal(paKpi?.insufficient, false);

    // Top 5 新出現標 isNew: true
    assert.equal(content.r4TopThreats[0]?.isNew, true);

    // R7 精簡甘特圖最多 10 筆
    assert.equal(content.r7Incidents.gantt.length, 10);

    // AI 提示只含統計與「資料不足」
    const prompt = buildAiDraftPrompt(content);
    assert.ok(prompt.includes('資料不足'));
    assert.ok(prompt.includes('New Exploit'));
  });

  it('N2 趨勢圖 x 軸以本期天數 / 週數為準,不出現 Day 31', () => {
    const zeroInc = { opened: 0, resolved: 0, open: 0, investigating: 0, falsePositive: 0, avgResolveMinutes: null, byCategory: {}, bySeverity: {}, bySource: {} };
    const dayList = (from: string, to: string) => {
      const out: string[] = [];
      for (let t = Date.parse(`${from}T00:00:00Z`); t <= Date.parse(`${to}T00:00:00Z`); t += 86_400_000) out.push(new Date(t).toISOString().slice(0, 10));
      return out;
    };
    const makePa = (days: string[], base: number) => days.map((day, idx) => ({ day, source: 'pa', metric: 'threat_total', value: base + idx }));

    // 案例 1:本期 30 天(2026-11)、上期 31 天(2026-10)→ 長度 30、不出現 Day 、上期第 31 天捨去
    const nov = parsePeriod('monthly', '2026-11');
    const novDays = dayList(nov.fromDay, nov.toDay);
    const octDays = dayList(nov.prevFromDay, nov.prevToDay);
    assert.equal(novDays.length, 30);
    assert.equal(octDays.length, 31);
    const novReport = composeReportContent({
      bounds: nov,
      curMetrics: makePa(novDays, 100),
      prevMetrics: makePa(octDays, 200),
      curTops: [],
      prevTops: [],
      curIncStats: zeroInc,
      prevIncStats: zeroInc,
      timelineItems: [],
    });
    assert.equal(novReport.r2Trend.labels.length, 30);
    assert.equal(novReport.r2Trend.current.length, 30);
    assert.equal(novReport.r2Trend.previous.length, 30);
    assert.equal(novReport.r2Trend.labels.some((l) => l.includes('Day ')), false);
    assert.equal(novReport.r2Trend.labels[29], '11-30');
    assert.equal(novReport.r2Trend.previous[29], 229);

    // 案例 2:本期 31 天(2026-10)、上期 30 天(2026-09)→ 長度 31、不出現 Day 、上期最後一天補 null
    const oct = parsePeriod('monthly', '2026-10');
    const octCurDays = dayList(oct.fromDay, oct.toDay);
    const sepDays = dayList(oct.prevFromDay, oct.prevToDay);
    assert.equal(octCurDays.length, 31);
    assert.equal(sepDays.length, 30);
    const octReport = composeReportContent({
      bounds: oct,
      curMetrics: makePa(octCurDays, 300),
      prevMetrics: makePa(sepDays, 400),
      curTops: [],
      prevTops: [],
      curIncStats: zeroInc,
      prevIncStats: zeroInc,
      timelineItems: [],
    });
    assert.equal(octReport.r2Trend.labels.length, 31);
    assert.equal(octReport.r2Trend.current.length, 31);
    assert.equal(octReport.r2Trend.previous.length, 31);
    assert.equal(octReport.r2Trend.labels.some((l) => l.includes('Day ')), false);
    assert.equal(octReport.r2Trend.labels[30], '10-31');
    assert.equal(octReport.r2Trend.current[30], 330);
    assert.equal(octReport.r2Trend.previous[30], null);

    // 案例 3:季報(2026-Q1 90 天 = 13 週、上期 2025-Q4 92 天 = 14 週)→ 以本期 13 週為準
    const q1 = parsePeriod('quarterly', '2026-Q1');
    const q1Days = dayList(q1.fromDay, q1.toDay);
    const q4Days = dayList(q1.prevFromDay, q1.prevToDay);
    const q1Report = composeReportContent({
      bounds: q1,
      curMetrics: makePa(q1Days, 10),
      prevMetrics: makePa(q4Days, 20),
      curTops: [],
      prevTops: [],
      curIncStats: zeroInc,
      prevIncStats: zeroInc,
      timelineItems: [],
    });
    assert.equal(q1Report.r2Trend.granularity, 'week');
    assert.equal(q1Report.r2Trend.labels.length, 13);
    assert.equal(q1Report.r2Trend.current.length, 13);
    assert.equal(q1Report.r2Trend.previous.length, 13);
  });

  it('P4:R5 外部來源國家排除私有/保留網段 IP 範圍,排除後仍取滿 5 筆真正國家並同步套用於 AI 擬稿', () => {
    assert.equal(isIpRangeCountry('10.0.0.0-10.255.255.255'), true);
    assert.equal(isIpRangeCountry('172.16.0.0-172.31.255.255'), true);
    assert.equal(isIpRangeCountry('192.168.0.0-192.168.255.255'), true);
    assert.equal(isIpRangeCountry('127.0.0.0-127.255.255.255'), true);
    assert.equal(isIpRangeCountry('169.254.0.0-169.254.255.255'), true);
    assert.equal(isIpRangeCountry('100.64.0.0-100.127.255.255'), true);
    assert.equal(isIpRangeCountry('Timor-Leste'), false);
    assert.equal(isIpRangeCountry('United States'), false);

    const bounds = parsePeriod('weekly', '2026-W48');
    const days = ['23', '24', '25', '26', '27', '28', '29'].map((d) => `2026-11-${d}`);
    const zeroInc = { opened: 0, resolved: 0, open: 0, investigating: 0, falsePositive: 0, avgResolveMinutes: null, byCategory: {}, bySeverity: {}, bySource: {} };
    const content = composeReportContent({
      bounds,
      curMetrics: days.map((day) => ({ day, source: 'pa', metric: 'threat_total', value: 10 })),
      prevMetrics: [],
      curTops: [
        { day: '2026-11-23', source: 'pa', dimension: 'src_country', rankNo: 1, name: '172.16.0.0-172.31.255.255', value: 900, extra: null },
        { day: '2026-11-23', source: 'pa', dimension: 'src_country', rankNo: 2, name: '10.0.0.0-10.255.255.255', value: 800, extra: null },
        { day: '2026-11-23', source: 'pa', dimension: 'src_country', rankNo: 3, name: '192.168.0.0-192.168.255.255', value: 700, extra: null },
        { day: '2026-11-23', source: 'pa', dimension: 'src_country', rankNo: 4, name: 'United States', value: 500, extra: null },
        { day: '2026-11-23', source: 'pa', dimension: 'src_country', rankNo: 5, name: 'Netherlands', value: 400, extra: null },
        { day: '2026-11-23', source: 'pa', dimension: 'src_country', rankNo: 6, name: 'Germany', value: 300, extra: null },
        { day: '2026-11-23', source: 'pa', dimension: 'src_country', rankNo: 7, name: 'Japan', value: 200, extra: null },
        { day: '2026-11-23', source: 'pa', dimension: 'src_country', rankNo: 8, name: 'Timor-Leste', value: 100, extra: null },
        { day: '2026-11-23', source: 'pa', dimension: 'src_country', rankNo: 9, name: 'France', value: 50, extra: null },
      ],
      prevTops: [],
      curIncStats: zeroInc,
      prevIncStats: zeroInc,
      timelineItems: [],
    });

    assert.deepEqual(
      content.r5TopCountries.map((c) => c.country),
      ['United States', 'Netherlands', 'Germany', 'Japan', 'Timor-Leste'],
    );
    const prompt = buildAiDraftPrompt(content);
    assert.ok(!prompt.includes('172.16.0.0'));
    assert.ok(!prompt.includes('10.0.0.0'));
    assert.ok(prompt.includes('Timor-Leste'));
  });
});

describe('B6 報告缺資料依來源判定(週 / 月 / 季一致)', () => {
  const zeroInc = { opened: 0, resolved: 0, open: 0, investigating: 0, falsePositive: 0, avgResolveMinutes: null, byCategory: {}, bySeverity: {}, bySource: {} };
  const dayList = (from: string, to: string) => {
    const out: string[] = [];
    for (let t = Date.parse(`${from}T00:00:00Z`); t <= Date.parse(`${to}T00:00:00Z`); t += 86_400_000) out.push(new Date(t).toISOString().slice(0, 10));
    return out;
  };
  const paRows = (days: string[]) =>
    days.flatMap((day) => [
      { day, source: 'pa', metric: 'threat_total', value: 100 },
      { day, source: 'pa', metric: 'sev_critical', value: 10 },
      { day, source: 'pa', metric: 'sev_high', value: 20 },
      { day, source: 'pa', metric: 'sev_medium', value: 30 },
      { day, source: 'pa', metric: 'sev_low', value: 40 },
      { day, source: 'pa', metric: 'action_deny', value: 5 },
      { day, source: 'pa', metric: 'action_allow', value: 95 },
    ]);
  const adRows = (days: string[]) =>
    days.flatMap((day) => [
      { day, source: 'ad', metric: 'auth_fail', value: 3 },
      { day, source: 'ad', metric: 'lockout', value: 1 },
      { day, source: 'ad', metric: 'privilege_change', value: 0 },
      { day, source: 'ad', metric: 'repeat_lockout_accounts', value: 0 },
    ]);
  const vpnRows = (days: string[]) =>
    days.flatMap((day) => [
      { day, source: 'vpn', metric: 'users', value: 5 },
      { day, source: 'vpn', metric: 'sessions', value: 8 },
      { day, source: 'vpn', metric: 'hours', value: 1250 },
      { day, source: 'vpn', metric: 'peak_concurrent', value: 3 },
      { day, source: 'vpn', metric: 'fail', value: 10 },
      { day, source: 'vpn', metric: 'fail_ips', value: 2 },
      { day, source: 'vpn', metric: 'foreign_success', value: 0 },
    ]);
  const topRows = (days: string[]) =>
    days.flatMap((day) => [
      { day, source: 'pa', dimension: 'threat_name', rankNo: 1, name: 'Scan', value: 9, extra: 'high' },
      { day, source: 'pa', dimension: 'src_country', rankNo: 1, name: 'US', value: 7, extra: null },
    ]);

  function compose(type: 'weekly' | 'monthly' | 'quarterly', key: string, paSkip: string[], adSkip: string[], vpnSkip: string[] = []) {
    const bounds = parsePeriod(type, key);
    const cur = dayList(bounds.fromDay, bounds.toDay);
    const prev = dayList(bounds.prevFromDay, bounds.prevToDay);
    return composeReportContent({
      bounds,
      curMetrics: [
        ...paRows(cur.filter((d) => !paSkip.includes(d))),
        ...adRows(cur.filter((d) => !adSkip.includes(d))),
        ...vpnRows(cur.filter((d) => !vpnSkip.includes(d))),
      ],
      prevMetrics: [...paRows(prev), ...adRows(prev), ...vpnRows(prev)],
      curTops: topRows(cur.filter((d) => !paSkip.includes(d))),
      prevTops: topRows(prev),
      curIncStats: zeroInc,
      prevIncStats: zeroInc,
      timelineItems: [],
    });
  }
  const kpi = (c: ReturnType<typeof compose>, key: string) => c.r1Kpis.find((k) => k.key === key)!;
  const PA_KEYS = ['paThreatTotal', 'paCriticalHigh', 'paBlockRate'];
  const AD_KEYS = ['adAuthFail', 'adLockout', 'adPrivChange'];

  for (const [type, key, gap] of [
    ['weekly', '2026-W49', ['2026-12-01', '2026-12-02']],
    ['monthly', '2026-11', ['2026-11-10', '2026-11-11']],
    ['quarterly', '2026-Q3', ['2026-08-05', '2026-08-06']],
  ] as const) {
    it(`${type}:只有 PA 缺 → PA 類(R1 PA 項、R2–R5)資料不足,AD 類照常;趨勢缺漏日為斷點`, () => {
      const c = compose(type, key, [...gap], []);
      for (const k of PA_KEYS) {
        assert.equal(kpi(c, k).insufficient, true, k);
        assert.equal(kpi(c, k).value, null, k);
        assert.equal(kpi(c, k).deltaPct, null, k);
      }
      for (const k of AD_KEYS) assert.equal(kpi(c, k).insufficient, false, k);
      assert.equal(kpi(c, 'adPrivChange').value, 0, 'AD 齊全時 0 是真的 0');
      assert.equal(c.r3Severity.current, null);
      assert.deepEqual(c.r4TopThreats, []);
      assert.deepEqual(c.r5TopCountries, []);
      assert.equal(c.r45Insufficient, true);
      assert.equal(c.r6AdSecurity.insufficient, false);
      assert.deepEqual(c.meta.missingDays, [...gap]);
      assert.deepEqual(c.meta.missingBySource, { pa: [...gap], ad: [], vpn: [] });
      // 趨勢:日報表該日為 null;季報該週為 null(不是部分加總或 0);比沒有缺漏時多出斷點
      const nulls = (x: ReturnType<typeof compose>) => x.r2Trend.current.filter((v) => v === null).length;
      assert.ok(nulls(c) > nulls(compose(type, key, [], [])));
      assert.ok(!c.r2Trend.current.includes(0));
      const prompt = buildAiDraftPrompt(c);
      assert.ok(prompt.includes(`防火牆 PA 缺 2 天:${gap[0]} ~ ${gap[1]}`), prompt);
      assert.ok(!prompt.includes('AD 缺'));
    });

    it(`${type}:只有 AD 缺 → AD 類(R1 AD 項、R6)資料不足,PA 類照常`, () => {
      const c = compose(type, key, [], [...gap]);
      for (const k of AD_KEYS) {
        assert.equal(kpi(c, k).insufficient, true, k);
        assert.equal(kpi(c, k).value, null, k);
      }
      for (const k of PA_KEYS) assert.equal(kpi(c, k).insufficient, false, k);
      assert.equal(c.r6AdSecurity.insufficient, true);
      assert.equal(c.r6AdSecurity.repeatLockoutAccounts, null);
      assert.equal(c.r45Insufficient, false);
      assert.equal(c.r4TopThreats.length, 1);
      // AD 缺不影響 PA 趨勢(斷點數與沒有缺漏時相同;月報長度依前期補齊的 null 不算)
      assert.deepEqual(c.r2Trend.current, compose(type, key, [], []).r2Trend.current);
      assert.deepEqual(c.meta.missingDays, [...gap]);
      assert.deepEqual(c.meta.missingBySource, { pa: [], ad: [...gap], vpn: [] });
      const prompt = buildAiDraftPrompt(c);
      assert.ok(prompt.includes(`AD 缺 2 天:${gap[0]} ~ ${gap[1]}`), prompt);
      assert.ok(!prompt.includes('防火牆 PA 缺'));
    });

    it(`${type}:每天都有列但部分指標缺值 → 不以 0 補(R3 整組不足、嚴重+高危不足、R6 指標全缺時不足)`, () => {
      const bounds = parsePeriod(type, key);
      const cur = dayList(bounds.fromDay, bounds.toDay);
      const c = composeReportContent({
        bounds,
        // PA 少了 sev_low;AD 每天只有 repeat_lockout_accounts
        curMetrics: [
          ...paRows(cur).filter((r) => r.metric !== 'sev_low' && r.metric !== 'sev_high'),
          ...cur.map((day) => ({ day, source: 'ad', metric: 'repeat_lockout_accounts', value: 0 })),
        ],
        prevMetrics: [],
        curTops: [],
        prevTops: [],
        curIncStats: zeroInc,
        prevIncStats: zeroInc,
        timelineItems: [],
      });
      assert.equal(c.r3Severity.current, null);
      assert.equal(kpi(c, 'paCriticalHigh').value, null);
      assert.equal(kpi(c, 'paThreatTotal').value !== null, true);
      assert.equal(c.r6AdSecurity.insufficient, true);
    });

    it(`${type}:PA 與 AD 缺不同天 → 兩類都資料不足,missingDays 為聯集`, () => {
      const c = compose(type, key, [gap[0]], [gap[1]]);
      for (const k of [...PA_KEYS, ...AD_KEYS]) assert.equal(kpi(c, k).insufficient, true, k);
      assert.deepEqual(c.meta.missingDays, [...gap]);
      assert.deepEqual(c.meta.missingBySource, { pa: [gap[0]], ad: [gap[1]], vpn: [] });
      const prompt = buildAiDraftPrompt(c);
      assert.ok(prompt.includes(`防火牆 PA 缺 1 天:${gap[0]}`) && prompt.includes(`AD 缺 1 天:${gap[1]}`), prompt);
    });
  }
});

describe('B6 重新產生報告只採用狀態 ok 的每日統計', () => {
  it('先前算成 ok(AD 寫 0)、後來重算為 failed 的日子,舊的每日統計列不算數 → AD 資料不足', async () => {
    const days = ['2026-11-30', '2026-12-01', '2026-12-02', '2026-12-03', '2026-12-04', '2026-12-05', '2026-12-06'];
    const metrics = days.flatMap((day) => [
      { day, source: 'pa', metric: 'threat_total', value: 10 },
      { day, source: 'ad', metric: 'auth_fail', value: 0 },
      { day, source: 'vpn', metric: 'users', value: 2 },
    ]);
    const daily: DailyMetricStore = {
      async replaceDay() {},
      async recordFailure() {},
      async recordNoData() {},
      async readMetrics(from, to) {
        return metrics.filter((m) => m.day >= from && m.day <= to);
      },
      async readTops() {
        return [];
      },
      async readStatus() {
        // AD 11-30 ~ 12-02 重算後為 failed(超過保留期),舊的 0 仍留在 daily_metric
        return days.flatMap((day) => [
          { day, source: 'pa', rollupVersion: 1, status: 'ok' as const, error: null, computedAt: '2026-12-07T00:00:00.000Z' },
          {
            day,
            source: 'ad',
            rollupVersion: 1,
            status: day <= '2026-12-02' ? ('nodata' as const) : ('ok' as const),
            error: null,
            computedAt: '2026-12-07T00:00:00.000Z',
          },
          { day, source: 'vpn', rollupVersion: 1, status: 'ok' as const, error: null, computedAt: '2026-12-07T00:00:00.000Z' },
        ]);
      },
    };
    let saved: { missingDays: string[]; content: unknown } | null = null;
    const reportStore = {
      async upsertDraft(input: { missingDays: string[]; content: unknown }) {
        saved = input;
        return input;
      },
    } as unknown as ReportStore;
    const incidentStore = {
      async stats() {
        return { opened: 0, resolved: 0, open: 0, investigating: 0, falsePositive: 0, avgResolveMinutes: null, byCategory: {}, bySeverity: {}, bySource: {} };
      },
      async timeline() {
        return { items: [], truncated: false };
      },
    } as unknown as IncidentStore;
    const svc = createReportService({
      reportStore,
      dailyStore: daily,
      incidentStore,
      jobs: { submit: () => ({ id: 'x' }) } as never,
      now: () => new Date('2026-12-07T02:00:00Z'),
    });
    await svc.regenerate('weekly', '2026-W49');
    const content = saved!.content as ReturnType<typeof composeReportContent>;
    assert.deepEqual(saved!.missingDays, ['2026-11-30', '2026-12-01', '2026-12-02']);
    assert.deepEqual(content.meta.missingBySource, { pa: [], ad: ['2026-11-30', '2026-12-01', '2026-12-02'], vpn: [] });
    const ad = content.r1Kpis.find((k) => k.key === 'adAuthFail')!;
    assert.equal(ad.insufficient, true);
    assert.equal(ad.value, null);
    assert.equal(content.r1Kpis.find((k) => k.key === 'paThreatTotal')!.value, 70);
  });
});

describe('RP-2 管理報告 API 流程(草稿 / 發布 / 撤回 / viewer 隔離 / AI 擬稿)', () => {
  let app: FastifyInstance;
  let jwks: http.Server;
  let dataDir: string;
  let sign: (claims: Record<string, unknown>) => Promise<string>;
  let historyCount: () => number;

  before(async () => {
    const { publicKey, privateKey } = await generateKeyPair('ES256');
    const jwk = { ...(await exportJWK(publicKey)), kid: 'test', alg: 'ES256', use: 'sig' };
    jwks = http.createServer((_req, res) => res.setHeader('content-type', 'application/json').end(JSON.stringify({ keys: [jwk] })));
    await new Promise<void>((r) => jwks.listen(0, '127.0.0.1', r));
    const jwksUrl = `http://127.0.0.1:${(jwks.address() as AddressInfo).port}/.well-known/jwks.json`;
    sign = (claims) =>
      new SignJWT(claims).setProtectedHeader({ alg: 'ES256', kid: 'test' }).setIssuer('giganexus-bff').setAudience('netops-api').setExpirationTime('60s').sign(privateKey);
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'netops-rp2-'));
    const cfg = loadConfig({
      GW_ENV: 'dev',
      SERVICE_CODE: 'netops-api',
      GW_JWKS_URL: jwksUrl,
      LOG_LEVEL: 'silent',
      NETOPS_DATA_DIR: dataDir,
      LLM_URL: 'http://127.0.0.1:9999/v1',
      LLM_MODEL: 'test-model',
    });

    const rep = createMemoryReportStore();
    historyCount = rep.historyCount;
    const emptyDaily: DailyMetricStore = {
      async replaceDay() {},
      async recordFailure() {},
      async recordNoData() {},
      async readMetrics() { return []; },
      async readTops() { return []; },
      async readStatus() { return []; },
    };
    const emptyInc = {
      async stats() {
        return { opened: 1, resolved: 1, open: 0, investigating: 0, falsePositive: 0, avgResolveMinutes: 20, byCategory: {}, bySeverity: {}, bySource: {} };
      },
      async timeline() {
        return { items: [], truncated: false };
      },
    } as unknown as IncidentStore;

    app = await buildApp(cfg, {
      reportStore: rep.store,
      dailyMetricStore: emptyDaily,
      incidentStore: emptyInc,
      reportSchedule: false,
      ai: {
        fetch: (async () =>
          new Response(JSON.stringify({ choices: [{ message: { content: '本期威脅平穩，事件單皆已結案。' } }] }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          })) as typeof fetch,
      },
    });
  });

  after(async () => {
    await app.close();
    jwks.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  it('完整流程:regenerate → 已發布路由不可看草稿(404) / 草稿路由可看 → AI 擬稿 202 工作模式 → 更新 R8 → publish → 已發布不可重產(409) → unpublish 寫歷史', async () => {
    const adminTok = await sign({ sub: '1', emp: 'S112009', name: '王網管' });

    // 1. 產生過去一期草稿
    const gen = await app.inject({
      method: 'POST',
      url: '/v1/reports/weekly/2026-W48/regenerate',
      headers: { 'x-internal-token': adminTok },
    });
    assert.equal(gen.statusCode, 200);
    const draft = gen.json();
    assert.equal(draft.status, 'draft');

    // 2. !231 M1:已發布路由(/v1/reports、/v1/reports/:t/:p)不回草稿;草稿路由(/drafts、/:t/:p/draft)回草稿
    const pubList = await app.inject({ method: 'GET', url: '/v1/reports?type=weekly', headers: { 'x-internal-token': adminTok } });
    assert.equal(pubList.json().items.length, 0);
    const pubGet = await app.inject({ method: 'GET', url: '/v1/reports/weekly/2026-W48', headers: { 'x-internal-token': adminTok } });
    assert.equal(pubGet.statusCode, 404);

    const draftList = await app.inject({ method: 'GET', url: '/v1/reports/drafts?type=weekly', headers: { 'x-internal-token': adminTok } });
    assert.equal(draftList.statusCode, 200);
    assert.equal(draftList.json().items.length, 1);
    const draftGet = await app.inject({ method: 'GET', url: '/v1/reports/weekly/2026-W48/draft', headers: { 'x-internal-token': adminTok } });
    assert.equal(draftGet.statusCode, 200);
    assert.equal(draftGet.json().status, 'draft');

    // 3. !231 M2:AI 擬稿回 202 + jobId,經 infra/llm 執行完成後可由 /v1/jobs/:id 取得 draft
    const ai = await app.inject({ method: 'POST', url: '/v1/reports/weekly/2026-W48/ai-draft', headers: { 'x-internal-token': adminTok } });
    assert.equal(ai.statusCode, 202);
    const jobId = ai.json().jobId as string;
    assert.ok(jobId);

    let aiDraftText = '';
    for (let i = 0; i < 20; i++) {
      const jr = await app.inject({ method: 'GET', url: `/v1/reports/jobs/${jobId}`, headers: { 'x-internal-token': adminTok } });
      const jb = jr.json();
      if (jb.status === 'done') {
        aiDraftText = jb.result.draft;
        break;
      }
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.ok(aiDraftText.includes('本期威脅平穩'));

    // 4. 更新摘要(舊 version 409、正確 version 200)
    const badPatch = await app.inject({
      method: 'PATCH',
      url: '/v1/reports/weekly/2026-W48',
      headers: { 'x-internal-token': adminTok },
      payload: { version: 'ffffffffffffffff', summary: '衝突' },
    });
    assert.equal(badPatch.statusCode, 409);
    assert.equal(badPatch.json().code, 'NETOPS_REPORT_VERSION_CONFLICT');

    const okPatch = await app.inject({
      method: 'PATCH',
      url: '/v1/reports/weekly/2026-W48',
      headers: { 'x-internal-token': adminTok },
      payload: { version: draft.version, summary: aiDraftText },
    });
    assert.equal(okPatch.statusCode, 200);

    // 5. 發布 → 已發布路由看得到;已發布不可重新產生(409)
    const pub = await app.inject({ method: 'POST', url: '/v1/reports/weekly/2026-W48/publish', headers: { 'x-internal-token': adminTok } });
    assert.equal(pub.statusCode, 200);
    assert.equal(pub.json().status, 'published');

    const pubGet2 = await app.inject({ method: 'GET', url: '/v1/reports/weekly/2026-W48', headers: { 'x-internal-token': adminTok } });
    assert.equal(pubGet2.statusCode, 200);

    const regenPub = await app.inject({ method: 'POST', url: '/v1/reports/weekly/2026-W48/regenerate', headers: { 'x-internal-token': adminTok } });
    assert.equal(regenPub.statusCode, 409);
    assert.equal(regenPub.json().code, 'NETOPS_REPORT_PUBLISHED');

    // 6. 撤回發布 → 歸檔至 report_history 並退回 draft
    const unpub = await app.inject({ method: 'POST', url: '/v1/reports/weekly/2026-W48/unpublish', headers: { 'x-internal-token': adminTok } });
    assert.equal(unpub.statusCode, 200);
    assert.equal(unpub.json().status, 'draft');
    assert.equal(historyCount(), 1);
  });
});
