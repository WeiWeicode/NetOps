/**
 * NS-10 群暉 NAS 跨資料源即時關聯（AD / SmartIT / IP 對照 / VPN / PA）、D50 ① 不快取姓名、
 * AI 白名單單一出口（攔截實際 LLM 請求驗證零路徑 / 檔名 / message 外洩）與事件單 correlation sanitize 單元測試。
 * 全部使用 RFC 5737 假 IP 與假帳號，不含任何真實環境資料。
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
import { createNasChReader, type NasChReader, type NasEventRecord, type NasFileActivityRow, type NasFileOpRecord, type NasRuleAuthEvent, type NasRuleFile5mRow } from '../../src/infra/clickhouse/nas-reader.js';
import { AD_FLAG_DISABLED, type AdDirectoryStore, type AdObjectRow } from '../../src/infra/db/ad-directory.js';
import type { VpnSessionQueryStore, VpnSessionRow } from '../../src/infra/db/vpn-sessions.js';
import { buildNasFindingContext, buildNasInsightContext, safeShareName } from '../../src/modules/ai/core/nas-explain.js';
import type { NanaPeopleLookup } from '../../src/modules/ad-directory/core/nana-enrich.js';
import type { SmartItCrossRefSnapshot } from '../../src/modules/endpoints/service.js';
import { prepareEvidencePayload } from '../../src/modules/incident/sources.js';
import { createNasCorrelator, parseAccountDomain, type NasCorrelation } from '../../src/modules/nas/correlation.js';
import type { NasFinding } from '../../src/modules/nas/rules.js';
import { defaultNasConfig } from '../../src/modules/nas/settings.js';

const NOW_MS = Date.parse('2026-12-16T10:30:00+08:00');
const WORK_T = Date.parse('2026-12-16T10:00:00+08:00');
const OFF_T = Date.parse('2026-12-16T02:00:00+08:00');

function makeAdUser(overrides: Partial<AdObjectRow> & { sam: string }): AdObjectRow {
  return {
    objectGuid: `guid-${overrides.sam}`,
    domain: 'gsmc.com.tw',
    objectClass: 'user',
    dn: `CN=${overrides.sam},OU=IT,DC=gsmc,DC=com,DC=tw`,
    ouPath: 'IT',
    name: overrides.sam,
    upn: `${overrides.sam}@gsmc.com.tw`,
    displayName: `姓名_${overrides.sam}`,
    department: '資訊部',
    title: null,
    mail: `${overrides.sam}@example.invalid`,
    description: null,
    flags: 0,
    lockoutAt: null,
    lockoutKnown: true,
    accountExpiresAt: null,
    lastLogonAt: null,
    pwdLastSetAt: null,
    groupScope: null,
    groupSecurity: null,
    managedBy: null,
    dnsHostName: null,
    os: null,
    osVersion: null,
    hasGpLink: null,
    usnChanged: null,
    createdAt: null,
    changedAt: null,
    deletedAt: null,
    syncedAt: new Date(NOW_MS).toISOString(),
    ...overrides,
  };
}

function makeFinding(overrides: Partial<NasFinding>): NasFinding {
  return {
    key: 'NA-1:test:1',
    rule: 'NA-1',
    ruleId: 'NAS_BRUTE_FORCE_ACCOUNT',
    category: 'auth',
    title: '單一帳號短時間大量登入失敗',
    severity: 'high',
    subjectType: 'account',
    subject: 'GSMCTW\\emp01',
    host: 'TEST-NAS',
    account: 'GSMCTW\\emp01',
    srcIp: '192.0.2.10',
    count: 12,
    threshold: 10,
    window: '5m',
    firstAt: new Date(WORK_T).toISOString(),
    lastAt: new Date(WORK_T + 60_000).toISOString(),
    summary: 'test finding',
    evidenceSummary: {},
    dataComplete: true,
    incompleteReasons: [],
    ...overrides,
  };
}

function makeVpnSession(overrides: Partial<VpnSessionRow> = {}): VpnSessionRow {
  return {
    loginDay: '2026-12-16',
    account: 'EMP01',
    accountRaw: 'GSMCTW\\emp01',
    machine: 'PC-01',
    loginAt: WORK_T - 300_000,
    logoutAt: WORK_T + 300_000,
    durationSec: 600,
    endReason: 'logout',
    publicIp: '203.0.113.50',
    privateIp: '198.51.100.20',
    region: 'TW',
    clientVer: '6.2',
    os: 'Windows',
    ...overrides,
  };
}

describe('NS-10 跨資料源即時關聯引擎（AD / SmartIT / VPN / PA / 部分降級）', () => {
  it('adCorrelationEnabled=false 不查 AD 失敗(不標 dataComplete=false)，但仍查 AD 4740 鎖定與已停用帳號登入升級 critical', async () => {
    let adFailCalled = 0;
    let adLockoutCalled = 0;
    const reader = {
      async adLockoutsByAccounts(_f: number, _t: number, accounts: readonly string[]) {
        adLockoutCalled++;
        assert.ok(accounts.includes('EMP01'));
        return [{ account: 'EMP01', count: 2, lastAt: WORK_T }];
      },
      async adFailSummaryByIpOrAccount() {
        adFailCalled++;
        return [{ account: 'EMP01', srcIp: '192.0.2.10', eventId: 4776, count: 8 }];
      },
    } as unknown as NasChReader;

    const adDirectory: Pick<AdDirectoryStore, 'listAllActiveObjects'> = {
      async listAllActiveObjects() {
        return [
          makeAdUser({ sam: 'EMP01', displayName: '測試員工一', department: '研發部', flags: 0 }),
          makeAdUser({ sam: 'DISABLED01', displayName: '離職人員', department: '業務部', flags: AD_FLAG_DISABLED }),
        ];
      },
    };

    const corr = createNasCorrelator({ reader, adDirectory });
    const cfgOff = defaultNasConfig();
    assert.equal(cfgOff.adCorrelationEnabled, false);

    const fNa1 = makeFinding({ key: 'NA-1:emp01:1', rule: 'NA-1', account: 'GSMCTW\\emp01', srcIp: '192.0.2.10' });
    const fDisabledLogin = makeFinding({
      key: 'NA-8:disabled01:1',
      rule: 'NA-8',
      ruleId: 'NAS_LOGIN_FROM_UNUSUAL_SOURCE',
      severity: 'medium',
      account: 'GSMCTW\\disabled01',
      subject: 'GSMCTW\\disabled01',
      srcIp: '203.0.113.9',
    });

    const outOff = await corr.enrichFindings([fNa1, fDisabledLogin], cfgOff, WORK_T - 3600_000, NOW_MS);
    assert.equal(adFailCalled, 0, 'adCorrelationEnabled=false 不應查 AD 4625/4771/4776');
    assert.equal(adLockoutCalled, 1, 'AD 4740 鎖定查詢一律執行');
    assert.equal(outOff.dataComplete, true, 'AD 對應關閉是設定而非故障，dataComplete 必須維持 true');
    assert.deepEqual(outOff.incompleteReasons, []);

    const hitNa1 = outOff.items.find((x) => x.key === fNa1.key)!;
    const cNa1 = hitNa1.correlation as unknown as NasCorrelation;
    assert.equal(cNa1.account?.displayName, '測試員工一');
    assert.equal(cNa1.ad?.correlationEnabled, false);
    assert.equal(cNa1.ad?.note, 'AD 對應未啟用');
    assert.equal(cNa1.ad?.lockoutCount, 2);
    assert.ok(cNa1.flags?.includes('AD 帳號曾鎖定 (4740)'));

    const hitDis = outOff.items.find((x) => x.key === fDisabledLogin.key)!;
    const cDis = hitDis.correlation as unknown as NasCorrelation;
    assert.equal(hitDis.severity, 'critical', 'AD 已停用帳號仍登入 NAS 必須升級 critical');
    assert.equal(cDis.account?.disabledLogin, true);
    assert.equal(cDis.ad?.disabledAccountLogin, true);
    assert.ok(cDis.flags?.includes('AD 已停用帳號仍登入 NAS'));

    // 開啟 adCorrelationEnabled=true 時應查 AD 4625/4771/4776 並帶回 NTLM 4776
    const cfgOn = defaultNasConfig();
    cfgOn.adCorrelationEnabled = true;
    const outOn = await corr.enrichFindings([fNa1], cfgOn, WORK_T - 3600_000, NOW_MS);
    assert.equal(adFailCalled, 1);
    const cOn = outOn.items[0]!.correlation as unknown as NasCorrelation;
    assert.equal(cOn.ad?.correlationEnabled, true);
    assert.equal(cOn.ad?.failCount, 8);
    assert.deepEqual(cOn.ad?.eventIds, [4776]);
  });

  it('ClickHouse Reader 的 AD 失敗查詢 SQL 包含 NTLM 4776（4625, 4771, 4776）', async () => {
    const sqls: string[] = [];
    const fakeFetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      sqls.push(String(init?.body ?? ''));
      return new Response('', { status: 200, headers: { 'content-type': 'text/plain; charset=utf-8' } });
    }) as typeof fetch;

    const r = createNasChReader({ url: 'http://127.0.0.1:8123', user: 'netops_reader', password: 'x', timeoutMs: 5000 }, fakeFetch);
    await r.ruleAdFailEvents(WORK_T - 3600_000, WORK_T, ['192.0.2.10']);
    await r.adFailSummaryByIpOrAccount!(WORK_T - 3600_000, WORK_T, ['192.0.2.10'], ['EMP01']);
    assert.equal(sqls.length, 2);
    assert.ok(sqls[0]!.includes('4625, 4771, 4776'), 'ruleAdFailEvents 必須納入 NTLM 4776');
    assert.ok(sqls[1]!.includes('4625, 4771, 4776'), 'adFailSummaryByIpOrAccount 必須納入 NTLM 4776');
  });

  it('NQ15 外部網域帳號標記 + SmartIT 帳號與電腦使用者不符 + VPN 帳號不符升級 / 本人 VPN 降級 + clockSkew 邊界', async () => {
    assert.equal(parseAccountDomain('WHOLESUN\\ext01').externalDomain, true);
    assert.equal(parseAccountDomain('GSC\\partner01').externalDomain, true);
    assert.equal(parseAccountDomain('GIGAS_TW\\op01').externalDomain, true);
    assert.equal(parseAccountDomain('GSMCTW\\emp01').externalDomain, false);

    const smartItSnap: SmartItCrossRefSnapshot = {
      available: true,
      reason: 'ok',
      notice: null,
      generatedAt: new Date(NOW_MS).toISOString(),
      byName: new Map(),
      endpoints: [
        {
          serial: 'S1',
          computerName: 'PC-OTHER',
          normalizedName: 'PC-OTHER',
          domain: 'GSMCTW',
          ip: '192.0.2.88',
          userAccount: 'GSMCTW\\emp02',
          userName: '測試同仁乙',
          department: '財務部',
          agentOnline: true,
          agentLastCheckAt: null,
          auditAt: null,
        },
      ],
    };

    const vpnSessions: VpnSessionRow[] = [
      // 同帳號 VPN (落在 ±120s 邊界內：logoutAt = WORK_T - 119_000)
      makeVpnSession({
        account: 'EMP01',
        accountRaw: 'GSMCTW\\emp01',
        privateIp: '198.51.100.11',
        loginAt: WORK_T - 600_000,
        logoutAt: WORK_T - 119_000,
        region: 'JP',
      }),
      // 超出 ±120s 邊界（logoutAt = WORK_T - 121_000）→ 不應命中
      makeVpnSession({
        account: 'EMP01',
        accountRaw: 'GSMCTW\\emp01',
        privateIp: '198.51.100.12',
        loginAt: WORK_T - 600_000,
        logoutAt: WORK_T - 121_000,
        region: 'US',
      }),
      // VPN 帳號 ≠ NAS 帳號（衝突）
      makeVpnSession({
        account: 'EMP99',
        accountRaw: 'GSMCTW\\emp99',
        privateIp: '198.51.100.99',
        loginAt: WORK_T - 60_000,
        logoutAt: WORK_T + 300_000,
        region: 'DE',
      }),
    ];

    const vpnStore = { async readSessions() { return vpnSessions; } } as unknown as VpnSessionQueryStore;
    const corr = createNasCorrelator({ smartItCrossRef: async () => smartItSnap, vpnStore });
    const cfg = defaultNasConfig();
    cfg.clockSkewSec = 120;

    const fExtMismatch = makeFinding({
      key: 'NA-1:ext:1',
      rule: 'NA-1',
      account: 'WHOLESUN\\ext01',
      srcIp: '192.0.2.88',
    });
    const fVpnSameInSkew = makeFinding({
      key: 'NA-8:same:1',
      rule: 'NA-8',
      severity: 'medium',
      account: 'GSMCTW\\emp01',
      srcIp: '198.51.100.11',
      firstAt: new Date(WORK_T).toISOString(),
      lastAt: new Date(WORK_T + 10_000).toISOString(),
    });
    const fVpnOutsideSkew = makeFinding({
      key: 'NA-8:out:1',
      rule: 'NA-8',
      severity: 'medium',
      account: 'GSMCTW\\emp01',
      srcIp: '198.51.100.12',
      firstAt: new Date(WORK_T).toISOString(),
      lastAt: new Date(WORK_T + 10_000).toISOString(),
    });
    const fVpnMismatchNa8 = makeFinding({
      key: 'NA-8:mis:1',
      rule: 'NA-8',
      severity: 'medium',
      account: 'GSMCTW\\emp01',
      srcIp: '198.51.100.99',
    });
    const fVpnMismatchNa3 = makeFinding({
      key: 'NA-3:mis:1',
      rule: 'NA-3',
      severity: 'high',
      account: 'GSMCTW\\emp01',
      srcIp: '198.51.100.99',
    });

    const out = await corr.enrichFindings(
      [fExtMismatch, fVpnSameInSkew, fVpnOutsideSkew, fVpnMismatchNa8, fVpnMismatchNa3],
      cfg,
      WORK_T - 3600_000,
      NOW_MS,
    );

    // 外部網域 + SmartIT 帳號與電腦使用者不符
    const rExt = out.items.find((x) => x.key === fExtMismatch.key)!;
    const cExt = rExt.correlation as unknown as NasCorrelation;
    assert.equal(cExt.account?.externalDomain, true);
    assert.equal(cExt.account?.domain, 'WHOLESUN');
    assert.equal(cExt.endpoint?.userMismatch, true);
    assert.equal(cExt.endpoint?.computerName, 'PC-OTHER');
    assert.ok(cExt.flags?.includes('外部網域帳號'));
    assert.ok(cExt.flags?.includes('帳號與電腦使用者不符'));

    // VPN 本人連線（±120s 邊界內）→ NA-8 降為 info
    const rSame = out.items.find((x) => x.key === fVpnSameInSkew.key)!;
    assert.equal(rSame.severity, 'info');
    assert.equal((rSame.correlation as unknown as NasCorrelation).vpn?.accountMismatch, false);

    // 超出 ±120s 邊界 → 不匹配 VPN，維持 medium
    const rOut = out.items.find((x) => x.key === fVpnOutsideSkew.key)!;
    assert.equal(rOut.severity, 'medium');
    assert.equal((rOut.correlation as unknown as NasCorrelation)?.vpn, undefined);

    // VPN 帳號不符 → NA-8 升為 high、NA-3 升為 critical
    const rMis8 = out.items.find((x) => x.key === fVpnMismatchNa8.key)!;
    assert.equal(rMis8.severity, 'high');
    assert.equal((rMis8.correlation as unknown as NasCorrelation).vpn?.accountMismatch, true);
    const rMis3 = out.items.find((x) => x.key === fVpnMismatchNa3.key)!;
    assert.equal(rMis3.severity, 'critical');
  });

  it('PA 流量佐證（NF-6 0 bytes 標「PA 看不到（同網段或未經 PA）」）與 NF-1/NF-2 近期 PA 威脅標註', async () => {
    const reader = {
      async paTrafficBySrcIps(_f: number, _t: number, ips: readonly string[]) {
        // 192.0.2.61 有流量、192.0.2.62 沒有流量(同網段未經 PA)
        return ips.includes('192.0.2.61') ? [{ srcIp: '192.0.2.61', bytes: 1_048_576, sessions: 4 }] : [];
      },
      async paThreatsBySrcIps() {
        return [{ srcIp: '192.0.2.71', count: 3, threatNames: ['Ransomware.Generic(9999)'] }];
      },
    } as unknown as NasChReader;

    const corr = createNasCorrelator({ reader });
    const fNf6Seen = makeFinding({ key: 'NF-6:seen:1', rule: 'NF-6', category: 'file', srcIp: '192.0.2.61', firstAt: new Date(OFF_T).toISOString(), lastAt: new Date(OFF_T + 3600_000).toISOString() });
    const fNf6NotVisible = makeFinding({ key: 'NF-6:lan:1', rule: 'NF-6', category: 'file', srcIp: '192.0.2.62', firstAt: new Date(OFF_T).toISOString(), lastAt: new Date(OFF_T + 3600_000).toISOString() });
    const fNf1Threat = makeFinding({ key: 'NF-1:thr:1', rule: 'NF-1', category: 'file', srcIp: '192.0.2.71' });

    const out = await corr.enrichFindings([fNf6Seen, fNf6NotVisible, fNf1Threat], defaultNasConfig(), OFF_T, NOW_MS);
    const cSeen = out.items.find((x) => x.key === fNf6Seen.key)!.correlation as unknown as NasCorrelation;
    assert.equal(cSeen.pa?.trafficStatus, 'observed');
    assert.equal(cSeen.pa?.bytes, 1_048_576);

    const cLan = out.items.find((x) => x.key === fNf6NotVisible.key)!.correlation as unknown as NasCorrelation;
    assert.equal(cLan.pa?.trafficStatus, 'not-visible');
    assert.equal(cLan.pa?.trafficNote, 'PA 看不到（同網段或未經 PA）');
    assert.ok(!String(cLan.pa?.trafficNote).includes('無流量'));

    const cThr = out.items.find((x) => x.key === fNf1Threat.key)!.correlation as unknown as NasCorrelation;
    assert.equal(cThr.pa?.threatCount, 3);
    assert.deepEqual(cThr.pa?.threatNames, ['Ransomware.Generic(9999)']);
    assert.ok(cThr.flags?.includes('來源 IP 近期命中 PA 威脅'));
  });

  it('單一關聯來源失敗 / 逾時只標記該來源 dataComplete=false，其餘正常來源照常回傳', async () => {
    const adDirectory: Pick<AdDirectoryStore, 'listAllActiveObjects'> = {
      async listAllActiveObjects() {
        return [makeAdUser({ sam: 'EMP01', displayName: '正常回傳的姓名', department: '資安組' })];
      },
    };
    const vpnStore = {
      async readSessions() {
        throw new Error('simulated SQL timeout');
      },
    } as unknown as VpnSessionQueryStore;
    const reader = {
      async paTrafficBySrcIps() {
        await new Promise((r) => setTimeout(r, 500)); // 故意超時(測試 sourceTimeoutMs=40)
        return [];
      },
    } as unknown as NasChReader;

    const corr = createNasCorrelator({
      reader,
      adDirectory,
      smartItCrossRef: async () => ({
        available: false,
        reason: 'unavailable',
        notice: 'SmartIT 無法連線',
        generatedAt: null,
        byName: new Map(),
        endpoints: [],
      }),
      vpnStore,
      sourceTimeoutMs: 40,
    });

    const fNf6 = makeFinding({ key: 'NF-6:part:1', rule: 'NF-6', category: 'file', account: 'GSMCTW\\emp01', srcIp: '192.0.2.10' });
    const t0 = Date.now();
    const out = await corr.enrichFindings([fNf6], defaultNasConfig(), WORK_T - 3600_000, NOW_MS);
    const elapsed = Date.now() - t0;

    assert.ok(elapsed < 400, `逾時保護應快速中斷，實際耗時 ${elapsed}ms`);
    assert.equal(out.dataComplete, false);
    assert.ok(out.incompleteReasons.some((r) => r.includes('smartit-unavailable')));
    assert.ok(out.incompleteReasons.some((r) => r.includes('vpn-unavailable')));
    assert.ok(out.incompleteReasons.some((r) => r.includes('pa-unavailable')));
    assert.ok(!out.incompleteReasons.some((r) => r.includes('ad-directory-unavailable')));
    // 正常的 AD 目錄關聯仍完整保留
    const c = out.items[0]!.correlation as unknown as NasCorrelation;
    assert.equal(c.account?.displayName, '正常回傳的姓名');
    assert.equal(out.items[0]!.dataComplete, false);
  });
});

describe('NS-10 D50 ① 不快取姓名 + AI 單一出口白名單攔截測試 + 事件單 correlation sanitize', () => {
  let jwks: http.Server;
  let jwksUrl: string;
  let sign: (claims: Record<string, unknown>) => Promise<string>;

  before(async () => {
    const { publicKey, privateKey } = await generateKeyPair('ES256');
    const jwk = { ...(await exportJWK(publicKey)), kid: 'test', alg: 'ES256', use: 'sig' };
    jwks = http.createServer((_req, res) => res.setHeader('content-type', 'application/json').end(JSON.stringify({ keys: [jwk] })));
    await new Promise<void>((r) => jwks.listen(0, '127.0.0.1', r));
    jwksUrl = `http://127.0.0.1:${(jwks.address() as AddressInfo).port}/.well-known/jwks.json`;
    sign = (claims) =>
      new SignJWT(claims).setProtectedHeader({ alg: 'ES256', kid: 'test' }).setIssuer('giganexus-bff').setAudience('netops-api').setExpirationTime('60s').sign(privateKey);
  });

  after(async () => {
    jwks.close();
  });

  it('D50 ①: findingsCache 快取命中時仍即時重新關聯姓名（快取不存 displayName）', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'netops-nas-d50-'));
    let nowClock = NOW_MS;
    let ruleCalls = 0;
    let currentDisplayName = '測試姓名甲';

    const authEvents: NasRuleAuthEvent[] = Array.from({ length: 10 }, (_, i) => ({
      eventTime: WORK_T + i * 1000,
      host: 'TEST-NAS',
      action: 'login_fail',
      protocol: 'dsm',
      eventId: '0x0015',
      account: 'GSMCTW\\emp01',
      accountType: 'ad',
      isAdmin: false,
      srcIp: '192.0.2.10',
      target: 'DSM',
      result: 'failure',
    }));

    const reader = {
      async heatRows() { return []; },
      async heatEarliest() { return WORK_T; },
      async overviewCategoryCounts() { return {}; },
      async searchEvents() { return { rows: [], total: 0 }; },
      async exportEvents() { return { rows: [], more: false }; },
      async searchFileOps() { return { rows: [], total: 0 }; },
      async exportFileOps() { return { rows: [], more: false }; },
      async fileActivities() { return { rows: [], total: 0 }; },
      async ruleAuthEvents() { ruleCalls++; return { rows: authEvents, truncated: false }; },
      async ruleConfigEvents() { return { rows: [], truncated: false }; },
      async ruleFile5m() { return { rows: [], truncated: false }; },
      async ruleSensitiveFileHours() { return { rows: [], truncated: false }; },
      async ruleAdFailEvents() { return { rows: [], truncated: false }; },
    } as unknown as NasChReader;

    const adDirStore = {
      async listAllActiveObjects() {
        return [makeAdUser({ sam: 'EMP01', displayName: currentDisplayName, department: '測試部' })];
      },
    } as unknown as AdDirectoryStore;

    const app: FastifyInstance = await buildApp(
      loadConfig({ GW_ENV: 'dev', SERVICE_CODE: 'netops-api', GW_JWKS_URL: jwksUrl, LOG_LEVEL: 'silent', NETOPS_DATA_DIR: dir }),
      {
        adDirectory: { store: adDirStore, redis: null, worker: false },
        nas: { reader, status: null, now: () => nowClock },
      },
    );
    try {
      const token = await sign({ sub: '1', emp: 'A001', name: '網管' });
      const res1 = await app.inject({ url: '/v1/nas/findings?hours=24', headers: { 'x-internal-token': token } });
      assert.equal(res1.statusCode, 200);
      assert.equal(ruleCalls, 1);
      assert.equal(res1.json().items[0].correlation.account.displayName, '測試姓名甲');

      // 10 秒後（在 60 秒 findingsCache 有效期間內）變更 AD 目錄姓名 → 不重查 ClickHouse，但回應立刻拿到新姓名
      nowClock += 10_000;
      currentDisplayName = '測試姓名乙';
      const res2 = await app.inject({ url: '/v1/nas/findings?hours=24', headers: { 'x-internal-token': token } });
      assert.equal(res2.statusCode, 200);
      assert.equal(ruleCalls, 1, '應命中 findingsCache 不重查 ClickHouse');
      assert.equal(res2.json().items[0].correlation.account.displayName, '測試姓名乙', 'D50 ① 姓名絕不寫入快取，必須每次即時關聯');
    } finally {
      await app.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('AI 單一出口白名單: 攔截實際送往 LLM 的 HTTP 請求，驗證 nas-insight 與 nas-finding 絕不含完整路徑、檔名與 message 原文', async () => {
    assert.equal(safeShareName('/Finance-Test/2026/secret-salary-list.xlsx'), 'Finance-Test');

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'netops-nas-ai-'));
    const capturedBodies: string[] = [];

    const fakeLlmFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith('/v1/models')) {
        return new Response(JSON.stringify({ data: [{ id: 'test-model' }] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      capturedBodies.push(String(init?.body ?? ''));
      const sse = [
        `data: ${JSON.stringify({ choices: [{ delta: { content: '## 研判\n測試摘要完成。' } }] })}\n\n`,
        `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\n`,
        'data: [DONE]\n\n',
      ].join('');
      return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream; charset=utf-8' } });
    }) as typeof fetch;

    const secretFileOps: NasFileOpRecord[] = [
      {
        eventTime: WORK_T,
        receivedAt: WORK_T + 100,
        host: 'TEST-NAS',
        protocol: 'smb',
        action: 'rename',
        account: 'GSMCTW\\emp01',
        accountType: 'ad',
        srcIp: '192.0.2.10',
        share: 'Finance-Test',
        path: '/Finance-Test/2026-Payroll/secret-salary-list.xlsx',
        pathTo: '/Finance-Test/2026-Payroll/secret-salary-list.locked',
        ext: 'xlsx',
        extTo: 'locked',
        isDir: false,
        fileSizeBytes: 4096,
        seqId: 1,
        sensitive: true,
      },
    ];
    const secretEvents: NasEventRecord[] = [
      {
        eventTime: WORK_T,
        receivedAt: WORK_T + 100,
        host: 'TEST-NAS',
        app: 'Connection',
        severity: 4,
        category: 'auth',
        action: 'login_fail',
        protocol: 'dsm',
        eventId: '0x0015',
        seqId: 2,
        account: 'GSMCTW\\emp01',
        accountType: 'ad',
        isAdmin: false,
        srcIp: '192.0.2.10',
        target: 'DSM',
        result: 'failure',
        message: 'SECRET_RAW_SYSLOG_MESSAGE_TOKEN_999',
      },
    ];
    const activities: NasFileActivityRow[] = [
      {
        host: 'TEST-NAS',
        account: 'GSMCTW\\emp01',
        srcIp: '192.0.2.10',
        share: 'Finance-Test',
        action: 'rename',
        opCount: 250,
        uniqPaths: 250,
        uniqDirs: 5,
        extChanged: 250,
        topExts: ['xlsx', 'docx'],
        topExtTo: ['locked'],
      },
    ];
    const file5m: NasRuleFile5mRow[] = [
      {
        bucket: WORK_T,
        host: 'TEST-NAS',
        account: 'GSMCTW\\emp01',
        srcIp: '192.0.2.10',
        share: 'Finance-Test',
        action: 'rename',
        opCount: 250,
        uniqPaths: 250,
        uniqDirs: 5,
        extChanged: 250,
        topExtTo: ['locked'],
      },
    ];

    const reader = {
      async heatRows() {
        return [{ t: WORK_T, totalEvents: 15, failLogins: 5, autoblocks: 0, adminLogins: 1, configChanges: 0, backupIssues: 0, fileTotal: 250, fileDelete: 0, fileRename: 250, fileWrite: 0, fileRead: 0 }];
      },
      async heatEarliest() { return WORK_T - 3600_000; },
      async overviewCategoryCounts() { return { auth: 15 }; },
      async searchEvents() { return { rows: secretEvents, total: secretEvents.length }; },
      async exportEvents() { return { rows: secretEvents, more: false }; },
      async searchFileOps() { return { rows: secretFileOps, total: secretFileOps.length }; },
      async exportFileOps() { return { rows: secretFileOps, more: false }; },
      async fileActivities() { return { rows: activities, total: activities.length }; },
      async ruleAuthEvents() { return { rows: [], truncated: false }; },
      async ruleConfigEvents() { return { rows: [], truncated: false }; },
      async ruleFile5m() { return { rows: file5m, truncated: false }; },
      async ruleSensitiveFileHours() { return { rows: [], truncated: false }; },
      async ruleAdFailEvents() { return { rows: [], truncated: false }; },
    } as unknown as NasChReader;

    const adDirStore = {
      async listAllActiveObjects() {
        return [makeAdUser({ sam: 'EMP01', displayName: '測試員工甲', department: '財務部' })];
      },
    } as unknown as AdDirectoryStore;

    const app = await buildApp(
      loadConfig({
        GW_ENV: 'dev',
        SERVICE_CODE: 'netops-api',
        GW_JWKS_URL: jwksUrl,
        LOG_LEVEL: 'silent',
        NETOPS_DATA_DIR: dir,
        LLM_URL: 'http://127.0.0.1:11434',
        LLM_MODEL: 'test-model',
      }),
      {
        ai: { fetch: fakeLlmFetch },
        adDirectory: { store: adDirStore, redis: null, worker: false },
        nas: { reader, status: null, now: () => NOW_MS },
      },
    );

    try {
      const token = await sign({ sub: '1', emp: 'A001', name: '網管' });
      const headers = { 'x-internal-token': token };

      // 先取得 NF-1 的 key
      const fList = await app.inject({ url: '/v1/nas/findings?hours=24', headers });
      assert.equal(fList.statusCode, 200);
      const nf1Key = fList.json().items.find((x: { rule: string }) => x.rule === 'NF-1')?.key as string;
      assert.ok(nf1Key);

      // 1. 呼叫 kind: 'nas-insight'
      const res1 = await app.inject({
        method: 'POST',
        url: '/v1/ai/explanations',
        headers,
        payload: { kind: 'nas-insight', params: { hours: 24 } },
      });
      assert.equal(res1.statusCode, 200);
      assert.ok(res1.body.includes('event: meta'));
      assert.ok(res1.body.includes('"kind":"nas-insight"'));
      assert.ok(res1.body.includes('event: done'));

      // 2. 呼叫 kind: 'nas-finding'
      const res2 = await app.inject({
        method: 'POST',
        url: '/v1/ai/explanations',
        headers,
        payload: { kind: 'nas-finding', params: { key: nf1Key, hours: 24 } },
      });
      assert.equal(res2.statusCode, 200);
      assert.ok(res2.body.includes('event: meta'));
      assert.ok(res2.body.includes('"kind":"nas-finding"'));
      assert.ok(res2.body.includes('event: done'));

      assert.equal(capturedBodies.length, 2, '應攔截到兩次 LLM 請求');
      for (const [idx, body] of capturedBodies.entries()) {
        // 必須包含白名單統計與摘要（共用資料夾名、副檔名、規則、帳號 / 姓名）
        assert.ok(body.includes('Finance-Test'), `請求 #${idx} 應含共用資料夾名`);
        assert.ok(body.includes('locked'), `請求 #${idx} 應含新副檔名分布`);
        assert.ok(body.includes('NF-1'), `請求 #${idx} 應含規則代碼`);
        assert.ok(body.includes('emp01'), `請求 #${idx} 應含帳號(NQ9)`);
        assert.ok(body.includes('測試員工甲'), `請求 #${idx} 應含姓名(NQ9)`);
        // 嚴格斷言絕不含任何完整路徑、檔名、子資料夾或 message 原文
        assert.equal(body.includes('secret-salary-list'), false, `請求 #${idx} 不可洩漏檔名`);
        assert.equal(body.includes('2026-Payroll'), false, `請求 #${idx} 不可洩漏子路徑`);
        assert.equal(body.includes('SECRET_RAW_SYSLOG_MESSAGE_TOKEN_999'), false, `請求 #${idx} 不可洩漏 syslog 原文`);
      }
    } finally {
      await app.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('純函式 buildNasInsightContext / buildNasFindingContext 即使收到含斜線的 share 亦強制淨化不外洩子路徑', () => {
    const ins = buildNasInsightContext({
      from: '2026-12-16T00:00:00+08:00',
      to: '2026-12-16T10:00:00+08:00',
      hours: 24,
      dataComplete: true,
      incompleteReasons: [],
      notes: ['AD 對應未啟用'],
      kpi: { totalEvents: 10, failLogins: 2, autoblocks: 0, adminLogins: 0, configChanges: 0, backupIssues: 0, fileTotal: 50, fileDelete: 10, fileRename: 40 },
      statusSummary: { redisAvailable: true, ingestState: 'ok', lagAlert: false, hostCount: 1, silentAlert: false, maintenanceActive: false },
      hourlyTrend: [],
      topShares: [{ share: '/HR-Share/private/confidential.pdf', action: 'delete', opCount: 10, uniqPaths: 10, extChanged: 0, topExts: ['pdf', '../evil'], topExtTo: [] }],
      findings: [],
    });
    assert.ok(ins.text.includes('HR-Share'));
    assert.equal(ins.text.includes('confidential.pdf'), false);
    assert.equal(ins.text.includes('../evil'), false);

    const find = buildNasFindingContext({
      from: '2026-12-16T00:00:00+08:00',
      to: '2026-12-16T10:00:00+08:00',
      dataComplete: true,
      incompleteReasons: [],
      notes: [],
      finding: {
        key: 'NF-6:test:1',
        rule: 'NF-6',
        ruleId: 'NAS_OFF_HOURS_BULK',
        category: 'file',
        title: '非上班時段大量檔案操作',
        severity: 'high',
        subjectType: 'account',
        subject: 'GSMCTW\\emp01',
        host: 'TEST-NAS',
        account: 'GSMCTW\\emp01',
        srcIp: '192.0.2.10',
        share: '/HR-Share/sub/secret.docx',
        count: 350,
        threshold: 300,
        window: '1h',
        firstAt: '2026-12-16T02:00:00+08:00',
        lastAt: '2026-12-16T03:00:00+08:00',
        correlation: { pa: { trafficStatus: 'not-visible', trafficNote: 'PA 看不到（同網段或未經 PA）', bytes: 0, sessions: 0 } },
      },
      activitySummary: [],
      eventActionCounts: [],
    });
    assert.ok(find.text.includes('HR-Share'));
    assert.ok(find.text.includes('PA 看不到（同網段或未經 PA）'));
    assert.equal(find.text.includes('secret.docx'), false);
  });

  it('事件單來源 nas sanitize 保留有效 correlation 欄位並徹底去除 path / message / mail / phone / dn', () => {
    const res = prepareEvidencePayload({
      source: 'nas',
      kind: 'finding',
      data: {
        rule: 'NF-2',
        severity: 'critical',
        host: 'TEST-NAS',
        account: 'GSMCTW\\emp01',
        srcIp: '192.0.2.10',
        share: 'Finance-Test',
        count: 600,
        firstAt: '2026-12-16T01:00:00Z',
        lastAt: '2026-12-16T01:05:00Z',
        correlation: {
          account: {
            displayName: '測試員工甲',
            department: '財務部',
            disabled: true,
            disabledLogin: true,
            mail: 'leak@example.invalid',
            phone: '0900-000-000',
            dn: 'CN=emp01,OU=Finance,DC=example,DC=invalid',
          },
          vpn: { isVpn: true, vpnAccount: 'GSMCTW\\emp99', accountMismatch: true, region: 'DE' },
          pa: { trafficStatus: 'not-visible', trafficNote: 'PA 看不到（同網段或未經 PA）' },
          flags: ['AD 已停用帳號仍登入 NAS', 'VPN 帳號與 NAS 帳號不符'],
          path: '/Finance-Test/secret.xlsx',
          message: 'LEAKED_CORR_MESSAGE',
        },
      },
    });

    const corr = res.sanitizedData.correlation as Record<string, Record<string, unknown>>;
    assert.equal(corr.account?.displayName, '測試員工甲');
    assert.equal(corr.account?.disabledLogin, true);
    assert.equal(corr.account?.mail, undefined);
    assert.equal(corr.account?.phone, undefined);
    assert.equal(corr.account?.dn, undefined);
    assert.equal(corr.vpn?.accountMismatch, true);
    assert.ok(!res.serializedData.includes('leak@example.invalid'));
    assert.ok(!res.serializedData.includes('0900-000-000'));
    assert.ok(!res.serializedData.includes('CN=emp01'));
    assert.ok(!res.serializedData.includes('secret.xlsx'));
    assert.ok(!res.serializedData.includes('LEAKED_CORR_MESSAGE'));
  });

  it('A2: 攔截送往 LLM 的請求（nas-insight 與 nas-finding），firstAt=2026-12-16T03:40:00Z 時內容出現 11:40 與台北時間說明，不出現 03:40 與 Z 結尾 ISO', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'netops-nas-a2-'));
    const capturedBodies: string[] = [];
    const fakeLlmFetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      capturedBodies.push(String(init?.body ?? ''));
      const sse =
        'data: {"choices":[{"delta":{"content":"台北時間分析完成"}}]}\n\n' +
        'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n' +
        'data: [DONE]\n\n';
      return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    }) as typeof fetch;

    const firstUtcMs = Date.parse('2026-12-16T03:40:00Z'); // 台北時間 2026-12-16 11:40
    const nowMs = Date.parse('2026-12-16T04:00:00Z'); // 台北時間 2026-12-16 12:00

    const file5m: NasRuleFile5mRow[] = [
      {
        bucket: firstUtcMs,
        host: 'TEST-NAS',
        account: 'GSMCTW\\emp01',
        srcIp: '192.0.2.10',
        share: 'Finance-Test',
        action: 'rename',
        opCount: 250,
        uniqPaths: 250,
        uniqDirs: 5,
        extChanged: 250,
        topExtTo: ['locked'],
      },
    ];
    const reader = {
      async heatRows() {
        return [{ t: firstUtcMs, totalEvents: 10, failLogins: 2, autoblocks: 0, adminLogins: 0, configChanges: 0, backupIssues: 0, fileTotal: 250, fileDelete: 0, fileRename: 250, fileWrite: 0, fileRead: 0 }];
      },
      async heatEarliest() { return firstUtcMs - 3600_000; },
      async overviewCategoryCounts() { return { auth: 10 }; },
      async searchEvents() { return { rows: [], total: 0 }; },
      async exportEvents() { return { rows: [], more: false }; },
      async searchFileOps() { return { rows: [], total: 0 }; },
      async exportFileOps() { return { rows: [], more: false }; },
      async fileActivities() { return { rows: [], total: 0 }; },
      async ruleAuthEvents() { return { rows: [], truncated: false }; },
      async ruleConfigEvents() { return { rows: [], truncated: false }; },
      async ruleFile5m() { return { rows: file5m, truncated: false }; },
      async ruleSensitiveFileHours() { return { rows: [], truncated: false }; },
      async ruleAdFailEvents() { return { rows: [], truncated: false }; },
    } as unknown as NasChReader;

    const app = await buildApp(
      loadConfig({
        GW_ENV: 'dev',
        SERVICE_CODE: 'netops-api',
        GW_JWKS_URL: jwksUrl,
        LOG_LEVEL: 'silent',
        NETOPS_DATA_DIR: dir,
        LLM_URL: 'http://127.0.0.1:11434',
        LLM_MODEL: 'test-model',
      }),
      {
        ai: { fetch: fakeLlmFetch },
        nas: { reader, status: null, now: () => nowMs },
      },
    );

    try {
      const token = await sign({ sub: '1', emp: 'A001', name: '網管' });
      const headers = { 'x-internal-token': token };

      const fList = await app.inject({ url: '/v1/nas/findings?hours=24', headers });
      assert.equal(fList.statusCode, 200);
      const nf1Key = fList.json().items.find((x: { rule: string }) => x.rule === 'NF-1')?.key as string;
      assert.ok(nf1Key);

      const res1 = await app.inject({
        method: 'POST',
        url: '/v1/ai/explanations',
        headers,
        payload: { kind: 'nas-insight', params: { hours: 24 } },
      });
      assert.equal(res1.statusCode, 200);

      const res2 = await app.inject({
        method: 'POST',
        url: '/v1/ai/explanations',
        headers,
        payload: { kind: 'nas-finding', params: { key: nf1Key, hours: 24 } },
      });
      assert.equal(res2.statusCode, 200);

      assert.equal(capturedBodies.length, 2);
      const isoZPattern = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?Z/;
      for (const [idx, body] of capturedBodies.entries()) {
        assert.ok(body.includes('以下時間皆為台北時間'), `請求 #${idx} 應宣告台北時間`);
        assert.ok(body.includes('2026-12-16 11:40'), `請求 #${idx} 應包含轉換後的台北時間 2026-12-16 11:40`);
        assert.equal(body.includes('03:40'), false, `請求 #${idx} 不可含未轉換的 UTC 時間 03:40`);
        assert.equal(isoZPattern.test(body), false, `請求 #${idx} 不可含 Z 結尾 ISO 時間字串`);
      }
    } finally {
      await app.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('A3: AD 無部門、NaNa 有部門時，關聯徽章與 resolveAccounts 補上 NaNa 部門與姓名；NaNa 失敗時降級為工號並標示 incompleteReasons', async () => {
    const adDirectory: Pick<AdDirectoryStore, 'listAllActiveObjects'> = {
      async listAllActiveObjects() {
        return [
          makeAdUser({ sam: 'T000001', displayName: null, department: null }),
        ];
      },
    };
    const nanaOk: NanaPeopleLookup = {
      async lookup() {
        return new Map([
          ['T000001', { name: '林測試', deptName: '資訊系統課' }],
        ]);
      },
    };

    const corrOk = createNasCorrelator({ adDirectory, nanaPeople: nanaOk });
    const f1 = makeFinding({ key: 'NA-1:t000001:1', account: 'GSMCTW\\t000001', srcIp: '192.0.2.10' });
    const enriched = await corrOk.enrichFindings([f1], defaultNasConfig(), WORK_T - 3600_000, NOW_MS);
    assert.equal(enriched.dataComplete, true);
    const accCorr = (enriched.items[0]!.correlation as unknown as NasCorrelation).account;
    assert.equal(accCorr?.displayName, '林測試');
    assert.equal(accCorr?.department, '資訊系統課');

    const resolved = await corrOk.resolveAccounts(['GSMCTW\\t000001']);
    assert.equal(resolved.available, true);
    assert.deepEqual(resolved.incompleteReasons, []);
    assert.equal(resolved.byAccount.get('GSMCTW\\t000001')?.displayName, '林測試');
    assert.equal(resolved.byAccount.get('GSMCTW\\t000001')?.department, '資訊系統課');

    // NaNa 失敗時降級：不拋錯、不回 5xx、仍保留 AD 原始列（以工號降級）並在 incompleteReasons 標示 nana-unavailable
    const nanaFail: NanaPeopleLookup = {
      async lookup() {
        throw new Error('simulated NaNa DB timeout');
      },
    };
    const corrFail = createNasCorrelator({ adDirectory, nanaPeople: nanaFail });
    const degraded = await corrFail.enrichFindings([f1], defaultNasConfig(), WORK_T - 3600_000, NOW_MS);
    assert.equal(degraded.dataComplete, false);
    assert.ok(degraded.incompleteReasons.some((r) => r.includes('nana-unavailable')));
    const degradedAcc = (degraded.items[0]!.correlation as unknown as NasCorrelation).account;
    assert.equal(degradedAcc?.displayName, 'T000001');
    assert.equal(degradedAcc?.department, undefined);

    const resDegraded = await corrFail.resolveAccounts(['GSMCTW\\t000001']);
    assert.equal(resDegraded.available, true);
    assert.ok(resDegraded.incompleteReasons.some((r) => r.includes('nana-unavailable')));
  });
});
