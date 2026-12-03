/**
 * AV-2 AD 圖表(docs/AD-VIZ-PLAN.md §3、§5):儀表板 C1–C11、帳號 ↔ IP 對照表連動、熱力圖、時段明細熱 / 冷路由。
 * ClickHouse 以假 AdChartReader 注入;SQL 組裝(參數化、冷歸檔路徑)另以純函式驗證。
 */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { ACCOUNT_KEY, adSliceWhere, FAIL_WHERE, runAdSlice, type AdAccountStat, type AdChartReader, type AdHeatRow, type AdSliceData } from '../../src/infra/clickhouse/ad-charts.js';
import { adWhere } from '../../src/infra/clickhouse/ad-reader.js';
import { buildAdFilter } from '../../src/modules/ad/core/adlog.js';
import { adColdSource } from '../../src/infra/clickhouse/archive.js';
import { createColdLock } from '../../src/infra/redis/cold-lock.js';
import { adDetailGrain, adTrendGrain, createAdInsightService, fillSeries } from '../../src/modules/ad-viz/dashboard.js';
import { buildAdCells, buildWeekMatrix, createAdColdSlice, mergeAdSlices, type AdColdSlice } from '../../src/modules/ad-viz/heat.js';
import { ClickHouseError } from '../../src/infra/clickhouse/index.js';
import type { ColdFileClient, ManifestEntry } from '../../src/infra/clickhouse/archive.js';
import { createDashboardCache } from '../../src/infra/redis/cache.js';
import { AppError } from '../../src/errors.js';
import { accountInfo, deptOf, max24h, type AdLinker } from '../../src/modules/ad-viz/link.js';
import { buildEmployeeIndex, linkAccount } from '../../src/modules/ip-names/account.js';
import { buildIndex, type IpNameEntry } from '../../src/modules/ip-names/core.js';
import { parseDay } from '../../src/modules/pa-heat/heat.js';
import { createFakeFtp } from '../fixtures/fake-ftp.js';
import { createTestApp, type TestApp } from '../helpers.js';

const NOW = Date.parse('2026-12-01T10:07:30+08:00');
/**
 * 原始事件保留天數明確指定 3 天:熱 / 冷分界(2026-11-29)、rawPartial、跨分界合併的日期都以 3 天設計。
 * 非正式區預設在 MR !205 改成 14 天,測試不依賴預設值(develop pipeline 1382 失敗)
 */
const AD_ENV = { NETOPS_TTL_AD_DAYS: '3' };
const HOUR = 3600_000;
const D1201 = parseDay('2026-12-01');
const heatRow = (t: number, x: Partial<AdHeatRow> = {}): AdHeatRow => ({ t, total: 0, issue: 0, fail: 0, lockout: 0, priv: 0, accountChanges: 0, topFailSrc: [], topFailAccount: [], ...x });
const stat = (account: string, x: Partial<AdAccountStat> = {}): AdAccountStat => ({
  account,
  fails: 0,
  lockouts: 0,
  failSources: 0,
  topReason: '',
  lastFailAt: null,
  lastLockAt: null,
  failSrcIps: [],
  lockWorkstations: [],
  lockSrcIps: [],
  lockTimes: [],
  ...x,
});
const sliceData = (x: Partial<AdSliceData> = {}): AdSliceData => ({
  summary: { total: 3, fail: 2, noAccount: 0, lockout: 1, priv: 0, accountChanges: 0, issue: 1 },
  top: { accounts: [{ key: 'S101027', count: 2 }], sources: [{ key: '10.1.2.3', count: 2 }], eventIds: [{ key: 4625, count: 2 }], computers: [{ key: 'GSMC-DC1', count: 3 }], reasons: [{ key: '密碼錯誤', count: 2 }] },
  rows: [{ time: D1201 + 8 * HOUR, eventId: 4625, channel: 'Security', level: 'audit_failure', computer: 'GSMC-DC1', account: 's101027', actor: '', target: '', group: '', privileged: false, ip: '10.1.2.3', workstation: 'PC1', reason: '密碼錯誤', summary: '帳戶登入失敗。', source: 'agent' }],
  more: false,
  ...x,
});

const entry = (ip: string, employeeId: string, name: string, deptCode = 'IT01', department = '資訊部'): IpNameEntry =>
  ({ id: ip, ip, employeeId, name, deptCode, department, device: `PC-${name}`, deviceType: '桌機', note: '', source: 'manual', lastSeenAt: null, updatedAt: '', updatedBy: '' }) as IpNameEntry;

function fakeLinker(entries: IpNameEntry[]): AdLinker {
  const idx = buildIndex(entries);
  const emp = buildEmployeeIndex(entries);
  return { linkAccount: (a, ip) => linkAccount(idx, emp, a, ip), lookup: (ip) => idx.lookup(ip) };
}

describe('AD 圖表純函式', () => {
  it('粒度:趨勢 ≤ 31 天每小時;生命週期 / DC ≤ 2 天每小時', () => {
    assert.equal(adTrendGrain(31), '1h');
    assert.equal(adTrendGrain(32), '1d');
    assert.equal(adDetailGrain(2), '1h');
    assert.equal(adDetailGrain(3), '1d');
  });

  it('序列:since 之前 null、之後沒有列為 0、只到現在', () => {
    const s = fillSeries(0, 10 * HOUR, HOUR, [{ t: 5 * HOUR, n: 7 }], 2 * HOUR, 6 * HOUR, (r) => r?.n ?? 0);
    assert.deepEqual(
      s.map((x) => x.v),
      [null, null, 0, 0, 0, 7, 0],
    );
  });

  it('24 小時內最多次數(反覆鎖定)', () => {
    assert.equal(max24h([]), 0);
    assert.equal(max24h([0, HOUR, 23 * HOUR, 25 * HOUR]), 3);
    assert.equal(max24h([0, 24 * HOUR, 48 * HOUR]), 1);
  });

  it('帳號連動:本人電腦 / 他人電腦 / 未登記 / 非工號帳號;部門分組', () => {
    const l = fakeLinker([entry('10.1.2.3', 'S101027', '王小明'), entry('10.1.2.4', 'S101028', '李小華', 'FA02', '財務部'), entry('10.9.0.0/16', '', '', '', '')]);
    const a = accountInfo(l, 'GSMC\\s101027', ['10.1.2.3', '10.1.2.4', '10.9.1.1', '10.7.7.7']);
    assert.equal(a.employeeId, 'S101027');
    assert.equal(a.owner?.name, '王小明');
    assert.equal(a.owner?.devices[0]?.ip, '10.1.2.3');
    assert.deepEqual(
      a.sources.map((s) => s.relation),
      ['self', 'other', 'unlinked', 'unregistered'],
    );
    assert.equal(a.sources[1]!.holder?.name, '李小華');
    assert.equal(a.relation, 'self');
    const svc = accountInfo(l, 'svc_backup', ['10.1.2.3']);
    assert.equal(svc.relation, 'unknown');
    assert.equal(svc.owner, null);
    assert.equal(deptOf(a).key, 'dept:IT01');
    assert.equal(deptOf(accountInfo(l, 'S999999', [])).group, 'unregistered');
    assert.equal(deptOf(svc).group, 'non-employee');
    assert.equal(accountInfo(l, 'PC01$', []).machine, true);
  });

  it('熱力圖格子:since 之前 null、之後缺列 0、四分位分級', () => {
    const cells = [0, HOUR, 2 * HOUR, 3 * HOUR, 4 * HOUR, 5 * HOUR];
    const rows = [heatRow(2 * HOUR, { fail: 8, topFailSrc: ['10.1.2.3'] }), heatRow(3 * HOUR, { fail: 1 }), heatRow(4 * HOUR, { fail: 2 }), heatRow(5 * HOUR, { fail: 3 })];
    const r = buildAdCells(cells, 'fail', rows, HOUR);
    assert.deepEqual(
      r.cells.map((c) => c.v),
      [null, 0, 8, 1, 2, 3],
    );
    assert.deepEqual(r.levels.thresholds, [1, 2, 3]);
    assert.deepEqual(
      r.cells.map((c) => c.level),
      [0, 0, 4, 2, 3, 4],
    );
    assert.equal(r.cells[2]!.tip.topFailSrc, '10.1.2.3');
  });

  it('星期 × 小時:168 格、同一格加總(dow 0 = 星期一)', () => {
    const mon = parseDay('2026-11-30'); // 星期一
    const rows = [heatRow(mon + 2 * HOUR, { lockout: 2 }), heatRow(mon - 7 * 86_400_000 + 2 * HOUR, { lockout: 3 })];
    const m = buildWeekMatrix(rows, 'lockout', mon - 7 * 86_400_000, mon + 86_400_000, mon - 7 * 86_400_000, NOW);
    assert.equal(m.cells.length, 168);
    const c = m.cells.find((x) => x.dow === 0 && x.hour === 2)!;
    assert.equal(c.v, 5);
    assert.equal(c.hours, 2);
    assert.equal(m.cells.find((x) => x.dow === 0 && x.hour === 3)!.v, 0);
  });

  it('SQL:使用者條件只進參數;帳號正規化運算式;冷歸檔路徑只由常數與日期組成', () => {
    const { where, params } = adSliceWhere({ fromMs: 0, toMs: HOUR, metric: 'fail', account: "x' OR 1=1 --", ip: '10.1.2.3', computer: 'GSMC-DC1' });
    assert.ok(!where.includes("1=1"));
    assert.ok(Object.values(params).includes("x' OR 1=1 --"));
    // AC-01:4776 只算帳號不空白的(帳號空白的另列「無帳號的驗證失敗」)
    assert.ok(where.endsWith(`AND ${FAIL_WHERE}`));
    assert.equal(FAIL_WHERE, "(event_id IN (4625, 4771) OR (event_id = 4776 AND account != ''))");
    assert.match(ACCOUNT_KEY, /splitByChar\('@'/);
    const src = adColdSource(['2026-10-01', '2026-10-02']);
    assert.match(src, /file\('ad-archive\/2026\/ad_events_2026-10-01\.parquet', 'Parquet'\)/);
    assert.match(src, /UNION ALL/);
    assert.throws(() => adColdSource(['../etc']));
  });

  it('跨熱 / 冷合併:總數相加、排行合併、配對合併、明細依時間', () => {
    const a = sliceData({ pairs: [{ account: 'S101027', ip: '10.1.2.3', reason: '密碼錯誤', count: 2 }] });
    const b = sliceData({
      pairs: [{ account: 'S101027', ip: '10.1.2.3', reason: '密碼錯誤', count: 3 }],
      rows: [{ ...sliceData().rows[0]!, time: D1201 + 9 * HOUR }],
    });
    const m = mergeAdSlices(a, b, 1);
    assert.equal(m.summary.total, 6);
    assert.equal(m.top.accounts[0]!.count, 4);
    assert.equal(m.pairs?.[0]?.count, 5);
    assert.equal(m.rows.length, 1);
    assert.equal(m.rows[0]!.time, D1201 + 9 * HOUR);
    assert.equal(m.more, true);
  });

  it('RA-01:adWhere 與 FTP buildAdFilter 支援 excludeNoAccount=true 排除帳號空白的 4776', () => {
    const { where } = adWhere({ fromMs: 0, toMs: HOUR, eventId: '4625,4771,4776', excludeNoAccount: true });
    assert.ok(where.includes("NOT (event_id = 4776 AND account = '')"), where);
    const fn = buildAdFilter({ eventId: '4625,4771,4776', excludeNoAccount: true });
    assert.equal(fn({ eventId: 4776, account: '', message: '' } as never), false);
    assert.equal(fn({ eventId: 4776, account: '   ', message: '' } as never), false);
    assert.equal(fn({ eventId: 4776, account: 'S101027', message: '' } as never), true);
    assert.equal(fn({ eventId: 4625, account: '', message: '' } as never), true);
  });

  it('RA-04:adWhere 與 FTP buildAdFilter 支援 reason 參數完全比對(參數化)', () => {
    const { where, params } = adWhere({ fromMs: 0, toMs: HOUR, reason: "帳號不存在（0xC0000064）' OR 1=1" });
    assert.ok(!where.includes('1=1'), '不可直接拼接 SQL');
    assert.match(where, /reason = \{p\d+:String\}/);
    assert.ok(Object.values(params).includes("帳號不存在（0xC0000064）' OR 1=1"));
    const fn = buildAdFilter({ reason: '帳號不存在（0xC0000064）' });
    assert.equal(fn({ eventId: 4776, reason: '帳號不存在（0xC0000064）', message: '' } as never), true);
    assert.equal(fn({ eventId: 4625, reason: '不明的使用者名稱或錯誤密碼', message: '子狀態碼 0xC0000064' } as never), false);
  });

  it('RA-03 / RA-02:runAdSlice 在 metric=fail 時仍以時段全部事件算 summary.noAccount(>0)並回傳 pairs', async () => {
    const sqls: string[] = [];
    const fakeRows = async <R>(sql: string): Promise<R[]> => {
      sqls.push(sql);
      if (sql.includes('countIf(') && sql.includes('AS f,')) {
        return [{ n: 10, f: 10, na: 0, l: 0, p: 0, a: 0, i: 10 }] as unknown as R[];
      }
      if (sql.includes('AS na FROM')) {
        // RA-03:此查詢不應含 FAIL_WHERE
        assert.ok(!sql.includes(FAIL_WHERE), `noAccount 查詢不應受 metric=fail 影響: ${sql}`);
        return [{ na: 75202 }] as unknown as R[];
      }
      if (sql.includes('GROUP BY a, ip, r')) {
        return [{ a: 'S101027', ip: '10.10.124.28', r: '密碼錯誤', n: 4 }] as unknown as R[];
      }
      return [] as R[];
    };
    const res = await runAdSlice(fakeRows, 'netops.ad_events', { fromMs: 0, toMs: HOUR, metric: 'fail' }, 0, 20);
    assert.equal(res.summary.fail, 10);
    assert.equal(res.summary.noAccount, 75202);
    assert.deepEqual(res.pairs, [{ account: 'S101027', ip: '10.10.124.28', reason: '密碼錯誤', count: 4 }]);
    assert.ok(sqls.some((s) => s.includes('GROUP BY a, ip, r')));
  });
});

function fakeCharts(o: { gate?: Promise<void>; onStats?: () => void; sliceDelayMs?: number } = {}): AdChartReader & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    heatRows: async (grain, from, to) => {
      calls.push(`heat:${grain}`);
      const rows = [heatRow(D1201 + 8 * HOUR, { fail: 5, lockout: 1, priv: 1, total: 20, issue: 2, accountChanges: 1 })];
      if (grain === '1d') return [heatRow(D1201, { fail: 5, lockout: 1, priv: 1, total: 20, issue: 2, accountChanges: 1 })].filter((r) => r.t >= from && r.t < to);
      return rows.filter((r) => r.t >= from && r.t < to);
    },
    heatEarliest: async () => parseDay('2026-11-30'),
    accountStats: async (_f, _t, opt) => {
      calls.push(`accounts:${opt.includeMachine}`);
      o.onStats?.();
      if (o.gate) await o.gate;
      const list = [
        stat('S101027', { fails: 5, failSources: 2, topReason: '密碼錯誤', lastFailAt: D1201 + 8 * HOUR, failSrcIps: ['10.1.2.4', '10.1.2.3'] }),
        stat('S101028', { lockouts: 3, lastLockAt: D1201 + 9 * HOUR, lockWorkstations: ['PC9'], lockSrcIps: ['10.1.2.4'], lockTimes: [D1201, D1201 + HOUR, D1201 + 2 * HOUR] }),
        stat('SVC_BACKUP', { fails: 2, failSrcIps: ['10.7.7.7'] }),
      ];
      return opt.includeMachine ? [...list, stat('PC01$', { fails: 9 })] : list;
    },
    failReasons: async () => [{ reason: '密碼錯誤', count: 5 }, { reason: '', count: 2 }],
    failSources: async () => [{ ip: '10.1.2.4', fails: 4, accounts: 1 }, { ip: '10.7.7.7', fails: 3, accounts: 6 }],
    privChanges: async () => [{ t: D1201 + 8 * HOUR, eventId: 4728, actor: 'ADMIN1', target: 'S101027', group: 'Domain Admins', computer: 'GSMC-DC1', privileged: true }],
    lifecycle: async () => [{ t: D1201, created: 1, deleted: 0, disabled: 0, enabled: 0, passwordReset: 2 }],
    dcVolume: async () => [{ t: D1201, computer: 'GSMC-DC1', count: 20, last: D1201 + 10 * HOUR + 5 * 60_000 }],
    noAccountFails: async () => ({ total: 1500, sources: 2, items: [{ workstation: 'MON-01', count: 1400, topReason: '帳號不存在（0xC0000064）', lastAt: D1201 + 9 * HOUR, dcs: ['GSMC-DC1'] }, { workstation: 'NAS-01', count: 100, topReason: '', lastAt: D1201 + 3 * HOUR, dcs: ['GSMC-DC2'] }] }),
    slice: async () => {
      calls.push('slice');
      if (o.sliceDelayMs) await new Promise((r) => setTimeout(r, o.sliceDelayMs));
      return sliceData();
    },
  };
}

async function seedNames(t: TestApp) {
  t.app.ipNames.create({ ip: '10.1.2.3', employeeId: 'S101027', name: '王小明', deptCode: 'IT01', department: '資訊部', device: 'PC-A', deviceType: '桌機' }, 'test');
  t.app.ipNames.create({ ip: '10.1.2.4', employeeId: 'S101028', name: '李小華', deptCode: 'FA02', department: '財務部', device: 'PC-B', deviceType: '筆電' }, 'test');
}

describe('GET /v1/ad/insight', () => {
  let t: TestApp;
  let charts: ReturnType<typeof fakeCharts>;
  before(async () => {
    charts = fakeCharts();
    t = await createTestApp({ ftp: createFakeFtp(), env: AD_ENV, ad: { charts, now: () => NOW } });
    await seedNames(t);
  });
  after(() => t.close());

  it('C1–C11 與帳號連動(姓名、部門、本人 / 他人電腦)', async () => {
    const res = await t.call({ url: '/v1/ad/insight?from=2026-12-01&to=2026-12-01' });
    assert.equal(res.statusCode, 200);
    const b = res.json();
    assert.equal(b.kpi.fail, 5);
    // AC-02:C1 和 C2 同一份彙總;彙總表最早(11-30)早於期間開始,涵蓋完整
    assert.equal(b.kpi.partial, false);
    assert.equal(b.kpi.coverFrom, '2026-12-01T00:00:00+08:00');
    // AC-01:無帳號的驗證失敗另列(工作站去掉開頭反斜線由讀取層處理)
    assert.equal(b.noAccountAuthFails.total, 1500);
    assert.deepEqual(b.noAccountAuthFails.workstations[1], { workstation: 'NAS-01', count: 100, topReason: '未知', lastAt: '2026-12-01T03:00:00+08:00', dcs: ['GSMC-DC2'] });
    assert.equal(b.noAccountAuthFails.truncated, false);
    // AC-08:每台 DC 的最後一筆事件
    assert.deepEqual(b.dcVolume.lastEventAt, [{ computer: 'GSMC-DC1', at: '2026-12-01T10:05:00+08:00' }]);
    // 前一期(11-30)在彙總表資料起點之後:有比較值
    assert.deepEqual(b.kpi.prev, { total: 0, issue: 0, fail: 0, lockout: 0, priv: 0, accountChanges: 0 });
    assert.equal(b.kpi.prevFrom, '2026-11-30');
    assert.equal(b.bucketSeconds, 3600);
    assert.equal(b.trend.find((x: { t: string }) => x.t === '2026-12-01T08:00:00+08:00').fail, 5);
    assert.equal(b.trend[0].fail, 0);
    const c3 = b.topFailAccounts[0];
    assert.equal(c3.account, 'S101027');
    assert.equal(c3.owner.name, '王小明');
    assert.equal(c3.owner.deptCode, 'IT01');
    assert.equal(c3.relation, 'other');
    assert.equal(c3.sources[0].holder.name, '李小華');
    assert.equal(c3.sources[1].relation, 'self');
    assert.equal(c3.lastFailAt, '2026-12-01T08:00:00+08:00');
    assert.equal(b.topFailAccounts.find((x: { account: string }) => x.account === 'SVC_BACKUP').relation, 'unknown');
    const c4 = b.topLockouts[0];
    assert.equal(c4.account, 'S101028');
    assert.equal(c4.repeated, true);
    assert.equal(c4.relation, 'self');
    assert.deepEqual(b.failReasons[1], { reason: '未知', count: 2 });
    assert.equal(b.topFailSources[0].holder.name, '李小華');
    assert.equal(b.spray[1].accounts, 6);
    const it = b.departments.find((x: { deptCode: string }) => x.deptCode === 'IT01');
    assert.equal(it.fails, 5);
    assert.ok(b.departments.some((x: { group: string }) => x.group === 'non-employee'));
    assert.equal(b.privChanges[0].action, '加入全域安全群組');
    assert.equal(b.lifecycle[0].passwordReset, 2);
    assert.deepEqual(b.dcVolume.computers, ['GSMC-DC1']);
    assert.equal(b.coverage.rawFrom, '2026-11-29T00:00:00+08:00');
    assert.equal(b.coverage.rawPartial, false);
    assert.equal(b.names['10.1.2.3'].name, '王小明');
  });

  it('電腦帳號預設排除,includeMachine=true 才列', async () => {
    const a = (await t.call({ url: '/v1/ad/insight?from=2026-11-30&to=2026-12-01' })).json();
    assert.ok(!a.topFailAccounts.some((x: { account: string }) => x.account.endsWith('$')));
    const b = (await t.call({ url: '/v1/ad/insight?from=2026-11-30&to=2026-12-01&includeMachine=true' })).json();
    assert.equal(b.topFailAccounts[0].account, 'PC01$');
    assert.equal(b.topFailAccounts[0].machine, true);
  });

  it('期間早於原始事件保留期限:C3–C11 只查保留期限內,rawPartial 為 true;整段超過時不查原始表', async () => {
    const before = charts.calls.length;
    const b = (await t.call({ url: '/v1/ad/insight?from=2026-11-01&to=2026-11-10' })).json();
    assert.equal(b.coverage.rawPartial, true);
    assert.deepEqual(b.topFailAccounts, []);
    assert.ok(!charts.calls.slice(before).some((c) => c.startsWith('accounts')));
    assert.ok(b.notes.some((n: string) => n.includes('2026-11-29')));
  });

  it('非正式區預設保留 14 天(MR !205):原始事件範圍從 2026-11-18 起,11-20 不算超過保留期限', async () => {
    const d = await createTestApp({ ftp: createFakeFtp(), ad: { charts: fakeCharts(), now: () => NOW } });
    try {
      const b = (await d.call({ url: '/v1/ad/insight?from=2026-11-20&to=2026-11-21' })).json();
      assert.equal(b.coverage.rawFrom, '2026-11-18T00:00:00+08:00');
      assert.equal(b.coverage.rawPartial, false);
      const old = (await d.call({ url: '/v1/ad/insight?from=2026-11-10&to=2026-11-20' })).json();
      assert.equal(old.coverage.rawPartial, true);
    } finally {
      await d.close();
    }
  });

  it('期間 91 天、晚於今天、不存在的日期回 400', async () => {
    assert.equal((await t.call({ url: '/v1/ad/insight?from=2026-09-01&to=2026-11-30' })).statusCode, 400);
    assert.equal((await t.call({ url: '/v1/ad/insight?from=2026-12-01&to=2026-12-02' })).statusCode, 400);
    assert.equal((await t.call({ url: '/v1/ad/insight?from=2026-02-31&to=2026-03-01' })).statusCode, 400);
  });

  it('沒有 ClickHouse 回 503 NETOPS_CLICKHOUSE_UNAVAILABLE', async () => {
    const n = await createTestApp({ ftp: createFakeFtp(), env: AD_ENV, ad: { charts: null, now: () => NOW } });
    try {
      const r = await n.call({ url: '/v1/ad/insight?from=2026-12-01&to=2026-12-01' });
      assert.equal(r.statusCode, 503);
      assert.equal(r.json().code, 'NETOPS_CLICKHOUSE_UNAVAILABLE');
    } finally {
      await n.close();
    }
  });

  it('實際計算全系統同時 2 個:第 3 個回 429 + Retry-After', { timeout: 20_000 }, async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let entered = 0;
    let bothIn!: () => void;
    const both = new Promise<void>((r) => (bothIn = r));
    const slow = fakeCharts({ gate, onStats: () => ++entered === 2 && bothIn() });
    const s = await createTestApp({ ftp: createFakeFtp(), env: AD_ENV, ad: { charts: slow, now: () => NOW } });
    try {
      const p1 = s.call({ url: '/v1/ad/insight?from=2026-11-30&to=2026-11-30' });
      const p2 = s.call({ url: '/v1/ad/insight?from=2026-11-29&to=2026-11-29' });
      await both;
      const r3 = await s.call({ url: '/v1/ad/insight?from=2026-12-01&to=2026-12-01' });
      assert.equal(r3.statusCode, 429);
      assert.equal(r3.json().code, 'NETOPS_INSIGHT_BUSY');
      assert.equal(r3.headers['retry-after'], '5');
      release();
      assert.equal((await p1).statusCode, 200);
      assert.equal((await p2).statusCode, 200);
    } finally {
      release();
      await s.close();
    }
  });
});

describe('GET /v1/ad/heatmap', () => {
  let t: TestApp;
  before(async () => {
    t = await createTestApp({ ftp: createFakeFtp(), env: AD_ENV, ad: { charts: fakeCharts(), now: () => NOW } });
  });
  after(() => t.close());

  it('月視圖:每小時一格、只到現在;since 之前 null、之後 0', async () => {
    const b = (await t.call({ url: '/v1/ad/heatmap?granularity=month&metric=fail&date=2026-12-01' })).json();
    assert.equal(b.bucketSeconds, 3600);
    assert.equal(b.cells.length, 11);
    assert.equal(b.cells[8].v, 5);
    assert.equal(b.cells[8].tip.lockout, 1);
    assert.equal(b.cells[0].v, 0);
    const nov = (await t.call({ url: '/v1/ad/heatmap?granularity=month&metric=fail&date=2026-11-15' })).json();
    assert.equal(nov.cells[0].v, null);
  });

  it('星期 × 小時 168 格', async () => {
    const b = (await t.call({ url: '/v1/ad/heatmap?granularity=week&metric=lockout&weeks=2' })).json();
    assert.equal(b.cells.length, 168);
    assert.equal(b.weeks, 2);
  });

  it('日視圖超過 1 年回 422;未知指標 400', async () => {
    const r = await t.call({ url: '/v1/ad/heatmap?granularity=day&metric=fail&date=2025-11-01' });
    assert.equal(r.statusCode, 422);
    assert.equal(r.json().code, 'NETOPS_HEATMAP_OUT_OF_RETENTION');
    assert.equal((await t.call({ url: '/v1/ad/heatmap?granularity=day&metric=traffic' })).statusCode, 400);
  });
});

describe('GET /v1/ad/slice', () => {
  const q = (start: string, end: string, extra = '') => `/v1/ad/slice?start=${encodeURIComponent(start)}&end=${encodeURIComponent(end)}${extra}`;

  it('熱資料:200、對照表姓名、事件名稱、ISO 時間;同條件重用快取 / 工作', async () => {
    const charts = fakeCharts();
    const t = await createTestApp({ ftp: createFakeFtp(), env: AD_ENV, ad: { charts, now: () => NOW } });
    try {
      await seedNames(t);
      const res = await t.call({ url: q('2026-12-01T08:00:00+08:00', '2026-12-01T09:00:00+08:00', '&metric=fail') });
      assert.equal(res.statusCode, 200);
      const b = res.json();
      assert.equal(b.source, 'hot');
      assert.equal(b.filters.metric, 'fail');
      assert.equal(b.top.accounts[0].name, '王小明');
      assert.equal(b.top.eventIds[0].name.length > 0, true);
      assert.equal(b.rows[0].time, '2026-12-01T08:00:00+08:00');
      assert.ok(!('message' in b.rows[0]));
      await t.call({ url: q('2026-12-01T08:00:00+08:00', '2026-12-01T09:00:00+08:00', '&metric=fail') });
      assert.equal(charts.calls.filter((c) => c === 'slice').length, 1);
    } finally {
      await t.close();
    }
  });

  it('超過同步等待回 202,之後輪詢完成;別人查不到', async () => {
    const t = await createTestApp({ ftp: createFakeFtp(), env: AD_ENV, ad: { charts: fakeCharts({ sliceDelayMs: 150 }), now: () => NOW, syncMs: 10 } });
    try {
      const r = await t.call({ url: q('2026-12-01T08:00:00+08:00', '2026-12-01T09:00:00+08:00') });
      assert.equal(r.statusCode, 202);
      const id = r.json().id;
      assert.equal((await t.call({ url: `/v1/ad/slices/${id}`, emp: 'S999999' })).statusCode, 404);
      // 輪詢到完成(不靠固定等待時間:CI 主機忙的時候 300ms 不一定夠)
      let done = (await t.call({ url: `/v1/ad/slices/${id}` })).json();
      for (let i = 0; i < 100 && done.status !== 'done' && done.status !== 'failed'; i++) {
        await new Promise((x) => setTimeout(x, 50));
        done = (await t.call({ url: `/v1/ad/slices/${id}` })).json();
      }
      assert.equal(done.status, 'done');
      assert.equal(done.result.source, 'hot');
      assert.equal((await t.call({ method: 'DELETE', url: `/v1/ad/slices/${id}` })).statusCode, 204);
      assert.equal((await t.call({ method: 'DELETE', url: `/v1/ad/slices/${id}` })).statusCode, 204);
    } finally {
      await t.close();
    }
  });

  it('時段超過 1 天、結束早於開始回 400', async () => {
    const t = await createTestApp({ ftp: createFakeFtp(), env: AD_ENV, ad: { charts: fakeCharts(), now: () => NOW } });
    try {
      assert.equal((await t.call({ url: q('2026-11-29T08:00:00+08:00', '2026-11-30T09:00:00+08:00') })).statusCode, 400);
      assert.equal((await t.call({ url: q('2026-12-01T09:00:00+08:00', '2026-12-01T08:00:00+08:00') })).statusCode, 400);
    } finally {
      await t.close();
    }
  });

  it('冷資料:冷歸檔關閉 409;開放時讀冷歸檔、跨分界合併;忙碌 429', async () => {
    const off = await createTestApp({ ftp: createFakeFtp(), env: AD_ENV, ad: { charts: fakeCharts(), cold: null, now: () => NOW } });
    try {
      const r = await off.call({ url: q('2026-11-20T08:00:00+08:00', '2026-11-20T09:00:00+08:00') });
      assert.equal(r.statusCode, 409);
      assert.equal(r.json().code, 'NETOPS_COLD_ARCHIVE_DISABLED');
    } finally {
      await off.close();
    }
    let held: string | null = null;
    const coldLock = createColdLock({ set: async (_k, v) => (held ? null : ((held = v), 'OK')), eval: async (_s, _n, _k, v) => (held === v ? ((held = null), 1) : 0), quit: async () => 'OK' });
    const spans: [number, number][] = [];
    const cold: AdColdSlice = { query: async (f) => (spans.push([f.fromMs, f.toMs]), sliceData()) };
    const t = await createTestApp({ ftp: createFakeFtp(), env: AD_ENV, heat: { coldLock }, ad: { charts: fakeCharts(), cold, now: () => NOW } });
    try {
      const c = (await t.call({ url: q('2026-11-20T08:00:00+08:00', '2026-11-20T09:00:00+08:00') })).json();
      assert.equal(c.source, 'cold');
      const m = (await t.call({ url: q('2026-11-28T20:00:00+08:00', '2026-11-29T04:00:00+08:00') })).json();
      assert.equal(m.source, 'mixed');
      assert.equal(m.summary.total, 6);
      assert.equal(spans[1]![1], parseDay('2026-11-29'));
      held = 'other';
      const busy = await t.call({ url: q('2026-11-21T08:00:00+08:00', '2026-11-21T09:00:00+08:00') });
      assert.equal(busy.statusCode, 429);
      assert.equal(busy.json().code, 'NETOPS_COLD_QUERY_BUSY');
      assert.equal(busy.headers['retry-after'], '10');
    } finally {
      await t.close();
    }
  });
});

describe('AD 冷資料與失敗處理', () => {
  const ok = (day: string): ManifestEntry => ({ day, kind: 'ad', status: 'ok', rows: 1, bytes: 1, sha256: '', path: '', error: '', updatedAt: 0 });
  const client = (o: { manifest?: ManifestEntry[]; rows?: () => Promise<unknown[]> }): ColdFileClient => ({
    parquetCount: async () => 0,
    manifest: async () => o.manifest ?? [],
    rows: (async () => (o.rows ? o.rows() : [])) as ColdFileClient['rows'],
  });
  const log = { warn: () => undefined };
  const f = { fromMs: parseDay('2026-10-01') + 8 * HOUR, toMs: parseDay('2026-10-01') + 9 * HOUR };
  const sig = new AbortController().signal;

  it('冷歸檔:沒有那一天 404(不含路徑)、檔案讀不到 404 unreadable、其他錯誤 503;成功時用 Parquet 子查詢', async () => {
    await assert.rejects(createAdColdSlice(client({}), log).query(f, 10, sig), (e: AppError) => e.status === 404 && e.code === 'NETOPS_COLD_ARCHIVE_NOT_FOUND' && JSON.stringify(e.details).includes('"missing"') && !JSON.stringify(e.details).includes('parquet'));
    const gone = client({ manifest: [ok('2026-10-01')], rows: async () => Promise.reject(new ClickHouseError('x', 107, 404)) });
    await assert.rejects(createAdColdSlice(gone, log).query(f, 10, sig), (e: AppError) => e.status === 404 && JSON.stringify(e.details).includes('unreadable'));
    const down = client({ manifest: [ok('2026-10-01')], rows: async () => Promise.reject(new ClickHouseError('x', 241, 500)) });
    await assert.rejects(createAdColdSlice(down, log).query(f, 10, sig), (e: AppError) => e.status === 503 && e.code === 'NETOPS_CLICKHOUSE_UNAVAILABLE' && !e.message.includes('PA'));
    const sqls: string[] = [];
    const good: ColdFileClient = { ...client({ manifest: [ok('2026-10-01')] }), rows: (async (sql: string) => (sqls.push(sql), [])) as ColdFileClient['rows'] };
    const data = await createAdColdSlice(good, log).query(f, 10, sig);
    assert.equal(data.summary.total, 0);
    assert.ok(sqls.every((x) => x.includes("file('ad-archive/2026/ad_events_2026-10-01.parquet'")));
  });

  it('冷資料同一人同條件併發:重用同一個工作,不回 429', async () => {
    let held: string | null = null;
    const coldLock = createColdLock({ set: async (_k, v) => (held ? null : ((held = v), 'OK')), eval: async (_s, _n, _k, v) => (held === v ? ((held = null), 1) : 0), quit: async () => 'OK' });
    let n = 0;
    const cold: AdColdSlice = { query: async () => (n++, await new Promise((r) => setTimeout(r, 50)), sliceData()) };
    const t = await createTestApp({ ftp: createFakeFtp(), env: AD_ENV, heat: { coldLock }, ad: { charts: fakeCharts(), cold, now: () => NOW } });
    try {
      const url = `/v1/ad/slice?start=${encodeURIComponent('2026-11-20T08:00:00+08:00')}&end=${encodeURIComponent('2026-11-20T09:00:00+08:00')}`;
      const [a, b] = await Promise.all([t.call({ url }), t.call({ url })]);
      assert.deepEqual([a.statusCode, b.statusCode], [200, 200]);
      assert.equal(n, 1);
    } finally {
      await t.close();
    }
  });

  it('工作失敗回原本的錯誤(503),之後可重送', async () => {
    let fail = true;
    const charts = { ...fakeCharts(), slice: async () => (fail ? Promise.reject(new ClickHouseError('x', 241, 500)) : sliceData()) } as AdChartReader;
    const t = await createTestApp({ ftp: createFakeFtp(), env: AD_ENV, ad: { charts, now: () => NOW } });
    try {
      const url = `/v1/ad/slice?start=${encodeURIComponent('2026-12-01T08:00:00+08:00')}&end=${encodeURIComponent('2026-12-01T09:00:00+08:00')}`;
      const r = await t.call({ url });
      assert.equal(r.statusCode, 503);
      assert.equal(r.json().code, 'NETOPS_CLICKHOUSE_UNAVAILABLE');
      fail = false;
      assert.equal((await t.call({ url })).statusCode, 200);
    } finally {
      await t.close();
    }
  });

  it('儀表板總期限:查詢超過期限中止並回 503', async () => {
    const hang = {
      ...fakeCharts(),
      heatRows: (_g: unknown, _f: unknown, _t: unknown, signal?: AbortSignal) =>
        new Promise((_r, rej) => signal?.addEventListener('abort', () => rej(new ClickHouseError('ClickHouse 連線失敗:已取消', undefined, undefined)))),
    } as unknown as AdChartReader;
    const svc = createAdInsightService({ reader: hang, cache: createDashboardCache(null), linker: fakeLinker([]), rawTtlDays: 3, log: { warn: () => undefined }, now: () => NOW, deadlineMs: 30 });
    // AbortSignal.timeout 的計時器不會讓事件迴圈繼續(unref):測試期間沒有其他工作時,node:test 會判定「Promise 還沒完成但事件迴圈已結束」
    // 而取消這個測試(CI pipeline 1369 / 1371 cancelled 1)。正式環境有 HTTP 伺服器撐住事件迴圈;這裡用一個 ref 的計時器撐到結束
    const keepAlive = setInterval(() => undefined, 1000);
    try {
      await assert.rejects(svc.insight({ from: '2026-12-01', to: '2026-12-01' }), (e: AppError) => e.status === 503 && e.code === 'NETOPS_CLICKHOUSE_UNAVAILABLE');
    } finally {
      clearInterval(keepAlive);
    }
  });
});
