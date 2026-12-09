/**
 * VP-3 VPN 使用紀錄 API 與 Excel 匯出單元測試(docs/VPN-REPORT-PLAN.md §5、§5.5、§7):
 *   - OpenAPI 權限分層(netops.vpn.read vs netops.vpn-session.read)、x-audit-level、x-gherkin
 *   - 期間驗證(格式、from > to、超過 1 年回 422 NETOPS_VPN_RANGE_EXCEEDED)
 *   - 統計規則:排除 unknown、open 只出現於今天與目前在線、同人多機人數去重、跨日切分、缺漏日為 null 不補 0
 *   - 分頁上限 100、排序、session-events 不依賴 vpn_session.id、timeline 上限 20 人
 *   - failures(不含帳號)vs failure-details(含帳號)權限拆路由與非公司帳號標記
 *   - Excel 4 張工作表(<=62 天每日 / >62 天每月)、純文字、\p{Cf} 移除與公式注入防護(含全形 ＝ ＋ － ＠)
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { after, before, describe, it } from 'node:test';
import ExcelJS from 'exceljs';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../../src/app.js';
import { loadConfig } from '../../src/config.js';
import { ClickHouseError } from '../../src/infra/clickhouse/index.js';
import type {
  GpEvent,
  GpFailureDailyRow,
  GpFailureEvent,
  GpFailureSummary,
  GpFailureTopIp,
  GpQueryReader,
  GpRawEvent,
} from '../../src/infra/clickhouse/gp-reader.js';
import type { VpnDayRow, VpnSessionQueryStore, VpnSessionRow } from '../../src/infra/db/vpn-sessions.js';
import { cleanPaText, isCompanyAccount, safeExcelText } from '../../src/modules/vpn/core/sanitize.js';

const tw = (s: string) => Date.parse(`${s.replace(' ', 'T')}+08:00`);
const NOW_MS = tw('2026-12-09 14:30:00'); // 今天 = 2026-12-09

function makeSession(over: Partial<VpnSessionRow> = {}): VpnSessionRow {
  const loginAt = over.loginAt ?? tw('2026-12-07 09:00:00');
  const logoutAt = over.logoutAt === undefined ? tw('2026-12-07 11:00:00') : over.logoutAt;
  const durationSec = over.durationSec === undefined ? (logoutAt !== null ? Math.round((logoutAt - loginAt) / 1000) : null) : over.durationSec;
  return {
    loginDay: over.loginDay ?? '2026-12-07',
    account: over.account ?? 'S000001',
    accountRaw: over.accountRaw ?? 'corp\\S000001',
    machine: over.machine ?? 'NB001',
    loginAt,
    logoutAt,
    durationSec,
    endReason: over.endReason ?? 'logout',
    publicIp: over.publicIp ?? '203.0.113.10',
    privateIp: over.privateIp ?? '172.16.3.10',
    region: over.region ?? 'TW',
    clientVer: over.clientVer ?? '6.2.1',
    os: over.os ?? 'Windows',
  };
}

class FakeVpnStore implements VpnSessionQueryStore {
  sessions: VpnSessionRow[] = [];
  days: VpnDayRow[] = [];

  async replaceDay(): Promise<void> {}
  async recordDay(): Promise<void> {}
  async purgeBefore(): Promise<number> {
    return 0;
  }
  async readDays(fromDay: string, toDay: string): Promise<VpnDayRow[]> {
    return this.days.filter((d) => d.day >= fromDay && d.day <= toDay).sort((a, b) => a.day.localeCompare(b.day));
  }
  async readSessions(filter: {
    fromDay: string;
    toDay: string;
    includePrevDay?: boolean;
    account?: string;
    accounts?: readonly string[];
    machine?: string;
    region?: string;
    endReason?: string;
  }): Promise<VpnSessionRow[]> {
    const prevStart = new Date(Date.parse(`${filter.fromDay}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10);
    const minDay = filter.includePrevDay ? prevStart : filter.fromDay;
    return this.sessions.filter((s) => {
      if (s.loginDay < minDay || s.loginDay > filter.toDay) return false;
      if (filter.account && !s.account.toLowerCase().includes(filter.account.toLowerCase()) && !s.accountRaw.toLowerCase().includes(filter.account.toLowerCase()))
        return false;
      if (filter.accounts?.length && !filter.accounts.includes(s.account.toUpperCase())) return false;
      if (filter.machine && !s.machine.toLowerCase().includes(filter.machine.toLowerCase())) return false;
      if (filter.region && s.region !== filter.region) return false;
      if (filter.endReason && s.endReason !== filter.endReason) return false;
      return true;
    });
  }
  async querySessionsPage(filter: {
    fromDay: string;
    toDay: string;
    account?: string;
    machine?: string;
    region?: string;
    endReason?: string;
    page: number;
    pageSize: number;
    sort?: string;
  }) {
    const all = await this.readSessions(filter);
    const sorted = [...all].sort((a, b) => {
      if (filter.sort === 'loginAt:asc') return a.loginAt - b.loginAt;
      if (filter.sort === 'durationSec:desc') return (b.durationSec ?? -1) - (a.durationSec ?? -1);
      if (filter.sort === 'account:asc') return a.account.localeCompare(b.account);
      return b.loginAt - a.loginAt;
    });
    const start = (filter.page - 1) * filter.pageSize;
    return { items: sorted.slice(start, start + filter.pageSize), total: sorted.length };
  }
}

class FakeGpReader implements GpQueryReader {
  earliestMs: number | null = tw('2026-12-01 00:00:00');
  liveEvents: GpEvent[] = [];
  rawEvents: GpRawEvent[] = [];
  dailyFailures: GpFailureDailyRow[] = [];
  topIps: GpFailureTopIp[] = [];
  failureItems: GpFailureEvent[] = [];
  failNext = false;

  async sessionEvents(fromMs: number, toMs: number): Promise<GpEvent[]> {
    if (this.failNext) throw new ClickHouseError('simulated clickhouse down', 503, undefined);
    return this.liveEvents.filter((e) => e.time >= fromMs && e.time < toMs);
  }
  async earliest(): Promise<number | null> {
    if (this.failNext) throw new ClickHouseError('simulated clickhouse down', 503, undefined);
    return this.earliestMs;
  }
  async rawEventsForSession(opts: { account: string; machine: string; fromMs: number; toMs: number }): Promise<GpRawEvent[]> {
    if (this.failNext) throw new ClickHouseError('simulated clickhouse down', 503, undefined);
    return this.rawEvents.filter(
      (e) => e.time >= opts.fromMs && e.time < opts.toMs && e.account === opts.account && (!opts.machine || e.machine === opts.machine || e.status === 'failure'),
    );
  }
  async failureDailyStats(fromMs: number, toMs: number): Promise<GpFailureDailyRow[]> {
    if (this.failNext) throw new ClickHouseError('simulated clickhouse down', 503, undefined);
    const fromD = new Date(fromMs + 8 * 3_600_000).toISOString().slice(0, 10);
    const toD = new Date(toMs - 1 + 8 * 3_600_000).toISOString().slice(0, 10);
    return this.dailyFailures.filter((r) => r.day >= fromD && r.day <= toD);
  }
  async failureTopIps(): Promise<GpFailureTopIp[]> {
    if (this.failNext) throw new ClickHouseError('simulated clickhouse down', 503, undefined);
    return this.topIps;
  }
  async failureSummary(): Promise<GpFailureSummary> {
    if (this.failNext) throw new ClickHouseError('simulated clickhouse down', 503, undefined);
    const total = this.failureItems.length;
    const company = this.failureItems.filter((e) => isCompanyAccount(e.account)).length;
    const ips = new Set(this.failureItems.map((e) => e.publicIp).filter(Boolean));
    return {
      totalFailures: total,
      uniqueIps: ips.size,
      companyFailures: company,
      nonCompanyFailures: total - company,
      topCountries: [{ region: 'DE', count: total }],
    };
  }
  async failureEventsPage(opts: { account?: string; region?: string; ip?: string; nonCompanyOnly?: boolean; page: number; pageSize: number }) {
    if (this.failNext) throw new ClickHouseError('simulated clickhouse down', 503, undefined);
    let list = [...this.failureItems];
    if (opts.account) list = list.filter((e) => e.account.toLowerCase().includes(opts.account!.toLowerCase()));
    if (opts.region) list = list.filter((e) => e.region === opts.region);
    if (opts.ip) list = list.filter((e) => e.publicIp === opts.ip);
    if (opts.nonCompanyOnly) list = list.filter((e) => !isCompanyAccount(e.account));
    const start = (opts.page - 1) * opts.pageSize;
    return { items: list.slice(start, start + opts.pageSize), total: list.length };
  }
}

let app: FastifyInstance;
let jwks: http.Server;
let dataDir: string;
let token: string;
let store: FakeVpnStore;
let reader: FakeGpReader;

before(async () => {
  const { publicKey, privateKey } = await generateKeyPair('ES256');
  const jwk = { ...(await exportJWK(publicKey)), kid: 'vpn-test', alg: 'ES256', use: 'sig' };
  jwks = http.createServer((_req, res) => res.setHeader('content-type', 'application/json').end(JSON.stringify({ keys: [jwk] })));
  await new Promise<void>((r) => jwks.listen(0, '127.0.0.1', r));
  const jwksUrl = `http://127.0.0.1:${(jwks.address() as AddressInfo).port}/.well-known/jwks.json`;
  token = await new SignJWT({ sub: '1', emp: 'S112009', name: 'TestAdmin', roles: ['netops-admin'] })
    .setProtectedHeader({ alg: 'ES256', kid: 'vpn-test' })
    .setIssuer('giganexus-bff')
    .setAudience('netops-api')
    .setExpirationTime('10m')
    .sign(privateKey);

  store = new FakeVpnStore();
  reader = new FakeGpReader();
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'netops-vpn-api-'));
  app = await buildApp(loadConfig({ GW_ENV: 'dev', SERVICE_CODE: 'netops-api', GW_JWKS_URL: jwksUrl, LOG_LEVEL: 'silent', NETOPS_DATA_DIR: dataDir }), {
    vpn: { store, reader, schedule: false, now: () => NOW_MS },
    reportSchedule: false,
  });
});

after(async () => {
  await app.close();
  jwks.close();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

const reqGet = (url: string) => app.inject({ method: 'GET', url, headers: { 'x-internal-token': token, 'x-request-id': 'vpn-req' } });

describe('VP-3 清理與公式注入防護純函式', () => {
  it('移除 \\p{Cf} 格式字元並擋半形 / 全形公式前綴與 Tab / CR', () => {
    assert.equal(cleanPaText('ab\u202Ecd\u200Bef'), 'abcdef');
    assert.equal(safeExcelText("=CMD|'/C calc'!A0"), "'=CMD|'/C calc'!A0");
    assert.equal(safeExcelText('+1+1'), "'+1+1");
    assert.equal(safeExcelText('-2+3'), "'-2+3");
    assert.equal(safeExcelText('@SUM(A1)'), "'@SUM(A1)");
    assert.equal(safeExcelText('＝1+1'), "'＝1+1");
    assert.equal(safeExcelText('＋1'), "'＋1");
    assert.equal(safeExcelText('－1'), "'－1");
    assert.equal(safeExcelText('＠SUM(A1)'), "'＠SUM(A1)");
    assert.equal(safeExcelText('  =1+1'), "'  =1+1");
    assert.equal(safeExcelText('\u3000＝1+1'), "'\u3000＝1+1");
    assert.equal(safeExcelText('\t=1+1'), "' =1+1");
    assert.equal(safeExcelText('\r=1+1'), "' =1+1");
    assert.equal(safeExcelText('\u200B=HYPERLINK("http://x")'), "'=HYPERLINK(\"http://x\")");
    assert.equal(safeExcelText('NB001-TW'), 'NB001-TW');
  });

  it('公司工號格式判斷', () => {
    assert.equal(isCompanyAccount('S112009'), true);
    assert.equal(isCompanyAccount('GV112001'), true);
    assert.equal(isCompanyAccount('slut90'), false);
    assert.equal(isCompanyAccount('admin'), false);
    assert.equal(isCompanyAccount(''), false);
  });
});

describe('VP-3 OpenAPI 權限分層與稽核宣告', () => {
  it('統計與個人明細 API 正確宣告兩層權限與 x-audit-level', async () => {
    const doc = (await app.inject('/openapi.json')).json();
    assert.equal(doc.paths['/v1/vpn/overview'].get['x-permission'], 'netops.vpn.read');
    assert.equal(doc.paths['/v1/vpn/days'].get['x-permission'], 'netops.vpn.read');
    assert.equal(doc.paths['/v1/vpn/failures'].get['x-permission'], 'netops.vpn.read');

    assert.equal(doc.paths['/v1/vpn/people'].get['x-permission'], 'netops.vpn-session.read');
    assert.equal(doc.paths['/v1/vpn/sessions'].get['x-permission'], 'netops.vpn-session.read');
    assert.equal(doc.paths['/v1/vpn/session-events'].get['x-permission'], 'netops.vpn-session.read');
    assert.equal(doc.paths['/v1/vpn/timeline'].get['x-permission'], 'netops.vpn-session.read');
    assert.equal(doc.paths['/v1/vpn/failure-details'].get['x-permission'], 'netops.vpn-session.read');
    assert.equal(doc.paths['/v1/vpn/export.xlsx'].get['x-permission'], 'netops.vpn-session.read');
    assert.equal(doc.paths['/v1/vpn/export.xlsx'].get['x-audit-level'], 'meta');
  });
});

describe('VP-3 期間驗證與分頁上限', () => {
  it('from > to 與無效日期回 400;超過 1 年(366 天)回 422 NETOPS_VPN_RANGE_EXCEEDED', async () => {
    const r1 = await reqGet('/v1/vpn/overview?from=2026-12-08&to=2026-12-07');
    assert.equal(r1.statusCode, 400);
    assert.equal(r1.json().code, 'NETOPS_VPN_INVALID_RANGE');

    const r2 = await reqGet('/v1/vpn/overview?from=2026-02-30&to=2026-03-01');
    assert.equal(r2.statusCode, 400);
    assert.equal(r2.json().code, 'NETOPS_VPN_INVALID_RANGE');

    const r3 = await reqGet('/v1/vpn/export.xlsx?from=2025-01-01&to=2026-01-02');
    assert.equal(r3.statusCode, 422);
    assert.equal(r3.json().code, 'NETOPS_VPN_RANGE_EXCEEDED');

    const r4 = await reqGet('/v1/vpn/overview?from=2025-01-01&to=2026-01-05');
    assert.equal(r4.statusCode, 422);
    assert.equal(r4.json().code, 'NETOPS_VPN_RANGE_EXCEEDED');
  });

  it('分頁上限 100 超過被拒;時間軸超過 20 人回 400 NETOPS_VPN_TOO_MANY_ACCOUNTS', async () => {
    const r1 = await reqGet('/v1/vpn/sessions?from=2026-12-07&to=2026-12-08&pageSize=101');
    assert.equal(r1.statusCode, 400);

    const many = Array.from({ length: 21 }, (_, i) => `S0000${String(i).padStart(2, '0')}`).join(',');
    const r2 = await reqGet(`/v1/vpn/timeline?from=2026-12-07&to=2026-12-08&accounts=${many}`);
    assert.equal(r2.statusCode, 400);
    assert.equal(r2.json().code, 'NETOPS_VPN_TOO_MANY_ACCOUNTS');
  });
});

describe('VP-3 總覽、個人明細、時間軸、失敗與 Excel 匯出', () => {
  before(() => {
    reader.failNext = false;
    store.days = [
      { day: '2026-12-04', status: 'final', sessionCount: 1, openCount: 0, pairVersion: 1, error: null, computedAt: '2026-12-06T00:00:00Z' },
      { day: '2026-12-05', status: 'final', sessionCount: 1, openCount: 0, pairVersion: 1, error: null, computedAt: '2026-12-07T00:00:00Z' },
      { day: '2026-12-06', status: 'nodata', sessionCount: 0, openCount: 0, pairVersion: 1, error: '無原始資料', computedAt: '2026-12-08T00:00:00Z' },
      { day: '2026-12-07', status: 'final', sessionCount: 4, openCount: 0, pairVersion: 1, error: null, computedAt: '2026-12-09T00:00:00Z' },
      { day: '2026-12-08', status: 'partial', sessionCount: 1, openCount: 0, pairVersion: 1, error: null, computedAt: '2026-12-09T03:00:00Z' },
    ];
    store.sessions = [
      // 上一期(12/04–12/06)
      makeSession({ loginDay: '2026-12-04', account: 'S000001', loginAt: tw('2026-12-04 09:00:00'), logoutAt: tw('2026-12-04 11:00:00') }),
      makeSession({ loginDay: '2026-12-05', account: 'S000002', loginAt: tw('2026-12-05 10:00:00'), logoutAt: tw('2026-12-05 12:00:00') }),
      // 本期 12/07:S000001 兩台電腦同時在線(算 1 人、2 次連線);S000002 跨日 23:00-01:00(12/07 1h + 12/08 1h);S000003 unknown(不計入統計)
      makeSession({ loginDay: '2026-12-07', account: 'S000001', machine: 'NB001', loginAt: tw('2026-12-07 09:00:00'), logoutAt: tw('2026-12-07 11:00:00'), region: 'TW', os: 'Windows', clientVer: '6.2.1' }),
      makeSession({ loginDay: '2026-12-07', account: 'S000001', machine: 'IPHONE01', loginAt: tw('2026-12-07 09:30:00'), logoutAt: tw('2026-12-07 10:30:00'), region: 'SG', os: 'iOS', clientVer: '6.2.0' }),
      makeSession({ loginDay: '2026-12-07', account: 'S000002', machine: 'NB002', loginAt: tw('2026-12-07 23:00:00'), logoutAt: tw('2026-12-08 01:00:00'), region: 'TW', os: 'macOS', clientVer: '6.2.1' }),
      makeSession({ loginDay: '2026-12-07', account: 'S000003', machine: 'NB003', loginAt: tw('2026-12-07 08:00:00'), logoutAt: null, durationSec: null, endReason: 'unknown', region: 'JP' }),
      // 12/08:含惡意公式前綴與格式字元,驗 Excel 注入防護
      makeSession({
        loginDay: '2026-12-08',
        account: 'S000004',
        accountRaw: 'corp\\S000004',
        machine: '=CMD|\'/C calc\'!A0',
        loginAt: tw('2026-12-08 10:00:00'),
        logoutAt: tw('2026-12-08 12:00:00'),
        region: '＝US',
        os: '\u200B+Win11',
        clientVer: '－6.0',
      }),
    ];
    // 今天 12/09 即時事件:S000005 仍在線(open)
    reader.liveEvents = [
      {
        time: tw('2026-12-09 13:00:00'),
        account: 'S000005',
        accountRaw: 'corp\\S000005',
        machine: 'NB005',
        eventId: 'gateway-register',
        stage: 'login',
        status: 'success',
        description: '',
        publicIp: '203.0.113.55',
        privateIp: '172.16.3.55',
        region: 'TW',
        clientVer: '6.2.1',
        os: 'Windows',
      },
    ];
    reader.rawEvents = [
      {
        time: tw('2026-12-07 09:00:00'),
        account: 'S000001',
        accountRaw: 'corp\\S000001',
        machine: 'NB001',
        eventId: 'gateway-register',
        stage: 'login',
        status: 'success',
        publicIp: '203.0.113.10',
        privateIp: '0.0.0.0',
        region: 'TW',
        clientVer: '6.2.1',
        os: 'Windows',
        auth: 'LDAP',
        error: '',
        description: '',
        portal: 'GP',
      },
      {
        time: tw('2026-12-07 11:00:00'),
        account: 'S000001',
        accountRaw: 'corp\\S000001',
        machine: 'NB001',
        eventId: 'gateway-logout',
        stage: 'logout',
        status: 'success',
        publicIp: '203.0.113.10',
        privateIp: '172.16.3.10',
        region: 'TW',
        clientVer: '6.2.1',
        os: 'Windows',
        auth: 'LDAP',
        error: '',
        description: 'client logout',
        portal: 'GP',
      },
    ];
    reader.dailyFailures = [
      { day: '2026-12-07', portalAuth: 10, gatewayAuth: 5, otherFail: 0, totalFail: 15, uniqueFailIps: 2, loginSuccess: 3 },
      { day: '2026-12-08', portalAuth: 3, gatewayAuth: 2, otherFail: 1, totalFail: 6, uniqueFailIps: 1, loginSuccess: 1 },
    ];
    reader.topIps = [
      { publicIp: '198.51.100.7', region: 'DE', failCount: 12, distinctAccounts: 8, everSucceeded: true },
      { publicIp: '198.51.100.8', region: 'PL', failCount: 9, distinctAccounts: 6, everSucceeded: false },
    ];
    reader.failureItems = [
      {
        time: tw('2026-12-07 15:00:00'),
        account: 'SLUT90',
        accountRaw: 'slut90',
        machine: '',
        publicIp: '198.51.100.7',
        region: 'DE',
        stage: 'login',
        eventId: 'portal-auth',
        auth: '',
        error: 'Authentication failed',
        description: '',
        portal: 'GP',
      },
      {
        time: tw('2026-12-07 16:00:00'),
        account: 'S000001',
        accountRaw: 'corp\\S000001',
        machine: 'NB001',
        publicIp: '203.0.113.10',
        region: 'TW',
        stage: 'login',
        eventId: 'gateway-auth',
        auth: '',
        error: 'Invalid password',
        description: '',
        portal: 'GP',
      },
    ];
  });

  it('overview 排除 unknown、不含帳號、標示資料不完整、缺漏日為 null、今天計入目前在線人數', async () => {
    const res = await reqGet('/v1/vpn/overview?from=2026-12-06&to=2026-12-09');
    assert.equal(res.statusCode, 200);
    const body = res.json();
    // 不含任何個人帳號字串
    assert.ok(!JSON.stringify(body).includes('S000001'), 'overview 回應不應包含帳號');
    assert.ok(!JSON.stringify(body).includes('S000005'), 'overview 回應不應包含在線帳號');
    // 12/07(S000001 x2, S000002 x1) + 12/08(S000004 x1) + 12/09(S000005 open x1) = 4 人、5 次連線(S000003 unknown 不計)
    assert.equal(body.metrics.users, 4);
    assert.equal(body.metrics.sessions, 5);
    // 總時數:S000001(2h+1h=3h) + S000002(1h+1h=2h) + S000004(2h) = 7.00h(open 不加假時數)
    assert.equal(body.metrics.totalHours, 7);
    assert.equal(body.metrics.failures, 21);
    assert.equal(body.onlineCount, 1);
    assert.equal(body.onlineSessions, 1);
    // 12/06 nodata 在 dailyTrend 為 null(斷點,不補 0)
    const d06 = body.dailyTrend.find((x: { day: string }) => x.day === '2026-12-06');
    assert.equal(d06.users, null);
    assert.equal(d06.hours, null);
    // 12/08 partial + 12/09 live 都在 partialDays,12/06 在 nodataDays
    assert.equal(body.meta.incomplete, true);
    assert.deepEqual(body.meta.nodataDays, ['2026-12-06']);
    assert.deepEqual(body.meta.partialDays, ['2026-12-08', '2026-12-09']);
    // 12/07 S000001 兩台電腦同時在線,同人去重尖峰同時在線應為 1(非 2)
    const d07 = body.dailyTrend.find((x: { day: string }) => x.day === '2026-12-07');
    assert.equal(d07.peakConcurrent, 1);
    // G8 來源地區:SG 標示 nonTw = true,TW 為 false,JP(unknown)不列入
    assert.ok(body.regions.some((r: { region: string; nonTw: boolean }) => r.region === 'SG' && r.nonTw === true));
    assert.ok(!body.regions.some((r: { region: string }) => r.region === 'JP'));
  });

  it('空資料期間回 hasData = false 與 missingDays,不假裝正常空結果', async () => {
    const res = await reqGet('/v1/vpn/overview?from=2026-11-01&to=2026-11-03');
    assert.equal(res.statusCode, 200);
    const body = res.json();
    assert.equal(body.meta.hasData, false);
    assert.equal(body.meta.incomplete, true);
    assert.deepEqual(body.meta.missingDays, ['2026-11-01', '2026-11-02', '2026-11-03']);
    assert.equal(body.dailyTrend[0].users, null);
  });

  it('people 回傳 G6 Top 10(姓名部門為空字串)與 G2 目前在線名單', async () => {
    const res = await reqGet('/v1/vpn/people?from=2026-12-07&to=2026-12-09');
    assert.equal(res.statusCode, 200);
    const body = res.json();
    assert.equal(body.topUsers[0].account, 'S000001');
    assert.equal(body.topUsers[0].hours, 3);
    assert.equal(body.topUsers[0].name, '');
    assert.equal(body.topUsers[0].department, '');
    assert.equal(body.onlineList.length, 1);
    assert.equal(body.onlineList[0].account, 'S000005');
    assert.equal(body.onlineList[0].machine, 'NB005');
  });

  it('sessions 支援分頁、篩選、排序與今天即時合併', async () => {
    const res = await reqGet('/v1/vpn/sessions?from=2026-12-07&to=2026-12-09&page=1&pageSize=2&sort=loginAt:desc');
    assert.equal(res.statusCode, 200);
    const body = res.json();
    assert.equal(body.total, 6); // 含 unknown + 今天 open
    assert.equal(body.items.length, 2);
    assert.equal(body.items[0].account, 'S000005'); // 今天最新
    assert.equal(body.items[0].endReason, 'open');

    const onlyUnknown = await reqGet('/v1/vpn/sessions?from=2026-12-07&to=2026-12-08&endReason=unknown');
    assert.equal(onlyUnknown.statusCode, 200);
    assert.equal(onlyUnknown.json().total, 1);
    assert.equal(onlyUnknown.json().items[0].account, 'S000003');
  });

  it('session-events 以 account + machine + loginAt 查原始事件(不用 id)', async () => {
    const res = await reqGet('/v1/vpn/session-events?account=S000001&machine=NB001&loginAt=2026-12-07T09:00:00%2B08:00');
    assert.equal(res.statusCode, 200);
    const body = res.json();
    assert.equal(body.events.length, 2);
    assert.equal(body.events[0].eventId, 'gateway-register');
    assert.equal(body.events[1].eventId, 'gateway-logout');
  });

  it('timeline 切分跨日連線成每天時段', async () => {
    const res = await reqGet('/v1/vpn/timeline?accounts=S000002&from=2026-12-07&to=2026-12-08');
    assert.equal(res.statusCode, 200);
    const body = res.json();
    assert.equal(body.people.length, 1);
    assert.equal(body.people[0].segments.length, 2);
    assert.equal(body.people[0].segments[0].day, '2026-12-07');
    assert.equal(body.people[0].segments[0].startMinute, 23 * 60);
    assert.equal(body.people[0].segments[0].endMinute, 24 * 60);
    assert.equal(body.people[0].segments[1].day, '2026-12-08');
    assert.equal(body.people[0].segments[1].startMinute, 0);
    assert.equal(body.people[0].segments[1].endMinute, 60);
  });

  it('failures 不含帳號欄位;failure-details 含帳號欄位與非公司帳號標記;G10 suspicious 標示正確', async () => {
    const anon = await reqGet('/v1/vpn/failures?from=2026-12-07&to=2026-12-08');
    assert.equal(anon.statusCode, 200);
    const ab = anon.json();
    assert.equal(ab.items.length, 2);
    assert.equal('account' in ab.items[0], false);
    assert.equal('accountRaw' in ab.items[0], false);
    assert.equal(ab.items[0].nonCompanyAccount, true);
    assert.equal(ab.items[1].nonCompanyAccount, false);
    assert.equal(ab.topIps[0].suspicious, true); // failCount=12 + everSucceeded=true
    assert.equal(ab.topIps[1].suspicious, false);

    const personal = await reqGet('/v1/vpn/failure-details?from=2026-12-07&to=2026-12-08');
    assert.equal(personal.statusCode, 200);
    const pb = personal.json();
    assert.equal(pb.items[0].account, 'SLUT90');
    assert.equal(pb.items[1].account, 'S000001');
  });

  it('days 回傳每日日結狀態與缺漏摘要', async () => {
    const res = await reqGet('/v1/vpn/days?from=2026-12-06&to=2026-12-09');
    assert.equal(res.statusCode, 200);
    const body = res.json();
    assert.deepEqual(
      body.items.map((x: { day: string; status: string }) => [x.day, x.status]),
      [
        ['2026-12-06', 'nodata'],
        ['2026-12-07', 'final'],
        ['2026-12-08', 'partial'],
        ['2026-12-09', 'live'],
      ],
    );
  });

  it('export.xlsx(<=62 天)產出 4 張工作表、安全檔名、純文字、擋公式注入', async () => {
    const res = await reqGet('/v1/vpn/export.xlsx?from=2026-12-07&to=2026-12-08');
    assert.equal(res.statusCode, 200);
    assert.equal(res.headers['content-disposition'], 'attachment; filename="vpn-20261207-20261208.xlsx"');
    assert.equal(res.headers['x-content-type-options'], 'nosniff');

    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(res.rawPayload as unknown as ArrayBuffer);
    assert.deepEqual(
      wb.worksheets.map((w) => w.name),
      ['摘要', '每人統計', '每日統計', '連線明細'],
    );
    // 檢查所有儲存格都沒有公式或超連結,且惡意公式前綴已被前置單引號擋下
    const detail = wb.getWorksheet('連線明細')!;
    const rows: string[][] = [];
    detail.eachRow((row) => {
      const vals: string[] = [];
      row.eachCell({ includeEmpty: true }, (cell) => {
        assert.notEqual(cell.type, ExcelJS.ValueType.Formula, '不可含 Excel 公式');
        assert.notEqual(cell.type, ExcelJS.ValueType.Hyperlink, '不可含超連結');
        vals.push(String(cell.value ?? ''));
      });
      rows.push(vals);
    });
    const badRow = rows.find((r) => r[0] === 'S000004');
    assert.ok(badRow, '應包含 S000004 紀錄');
    assert.equal(badRow[1], ''); // 姓名空字串
    assert.equal(badRow[2], ''); // 部門空字串
    assert.equal(badRow[3], "'=CMD|'/C calc'!A0"); // 半形 = 擋下
    assert.equal(badRow[8], "'＝US"); // 全形 ＝ 擋下
    assert.equal(badRow[10], "'－6.0"); // 全形 － 擋下
    assert.equal(badRow[11], "'+Win11"); // \u200B + '+' 擋下
    assert.equal(badRow[6], '2.00'); // 小數 2 位小時
  });

  it('export.xlsx(>62 天)工作表 ③ 改為每月統計', async () => {
    const res = await reqGet('/v1/vpn/export.xlsx?from=2026-09-01&to=2026-12-08');
    assert.equal(res.statusCode, 200);
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(res.rawPayload as unknown as ArrayBuffer);
    assert.deepEqual(
      wb.worksheets.map((w) => w.name),
      ['摘要', '每人統計', '每月統計', '連線明細'],
    );
    const mSheet = wb.getWorksheet('每月統計')!;
    const periods: string[] = [];
    mSheet.eachRow((row, idx) => {
      if (idx > 1) periods.push(String(row.getCell(1).value));
    });
    assert.deepEqual(periods, ['2026-09', '2026-10', '2026-11', '2026-12']);
  });

  it('ClickHouse 失敗時 failures / session-events 明確回 503 NETOPS_CLICKHOUSE_UNAVAILABLE', async () => {
    reader.failNext = true;
    try {
      const r1 = await reqGet('/v1/vpn/failures?from=2026-12-07&to=2026-12-08');
      assert.equal(r1.statusCode, 503);
      assert.equal(r1.json().code, 'NETOPS_CLICKHOUSE_UNAVAILABLE');

      const r2 = await reqGet('/v1/vpn/session-events?account=S000001&machine=NB001&loginAt=2026-12-07T09:00:00%2B08:00');
      assert.equal(r2.statusCode, 503);
      assert.equal(r2.json().code, 'NETOPS_CLICKHOUSE_UNAVAILABLE');
    } finally {
      reader.failNext = false;
    }
  });
});
