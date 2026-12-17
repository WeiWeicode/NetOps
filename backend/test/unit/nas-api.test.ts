/**
 * NS-8 群暉 NAS API、設定版本衝突 409、CSV 公式防護、規則逾時回退、事件單來源 nas、OpenAPI 與 gateway-rbac.yaml 測試。
 * 全部使用 RFC 5737 假 IP 與假帳號,不含任何真實環境資料。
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
import { ClickHouseError } from '../../src/infra/clickhouse/index.js';
import {
  createNasChReader,
  NAS_RULE_QUERY_LIMITS,
  wildcardToLike,
  nasEventsWhere,
  nasFileActivitiesWhere,
  nasFileOpsWhere,
  type NasChReader,
  type NasEventFilter,
  type NasEventRecord,
  type NasFileActivityRow,
  type NasFileOpFilter,
  type NasFileOpRecord,
  type NasHeatRow,
  type NasRuleAuthEvent,
} from '../../src/infra/clickhouse/nas-reader.js';
import type { NasStatusRedis } from '../../src/infra/redis/nas-status.js';
import { getIncidentSource, listIncidentSources, prepareEvidencePayload } from '../../src/modules/incident/sources.js';

const NOW_MS = Date.parse('2026-12-15T10:30:00+08:00');
const WORK_T = Date.parse('2026-12-15T10:00:00+08:00');

function createFakeReader(opts: {
  events?: NasEventRecord[];
  fileOps?: NasFileOpRecord[];
  activities?: NasFileActivityRow[];
  heat?: NasHeatRow[];
  authEvents?: NasRuleAuthEvent[];
  delayRuleMs?: number;
  failCh?: boolean;
  failAd?: boolean;
  totalOverride?: number;
  truncatedAuth?: boolean;
  truncatedFile5m?: boolean;
  onRuleAdCall?: () => void;
  onSearchEvents?: (f: NasEventFilter) => void;
  onSearchFileOps?: (f: NasFileOpFilter) => void;
} = {}): NasChReader {
  const maybeFail = () => {
    if (opts.failCh) throw new ClickHouseError('ClickHouse HTTP 500: simulated failure', 209, 500);
  };
  return {
    async heatRows() {
      maybeFail();
      return opts.heat ?? [];
    },
    async heatEarliest() {
      maybeFail();
      return opts.heat?.length ? opts.heat[0]!.t : null;
    },
    async overviewCategoryCounts() {
      maybeFail();
      return { auth: 12, config: 1 };
    },
    async searchEvents(f, offset, limit) {
      maybeFail();
      opts.onSearchEvents?.(f);
      const rows = opts.events ?? [];
      return { rows: rows.slice(offset, offset + limit), total: opts.totalOverride ?? rows.length };
    },
    async exportEvents(_f, limit) {
      maybeFail();
      const rows = opts.events ?? [];
      return { rows: rows.slice(0, limit), more: rows.length > limit };
    },
    async searchFileOps(f, offset, limit) {
      maybeFail();
      opts.onSearchFileOps?.(f);
      const rows = opts.fileOps ?? [];
      return { rows: rows.slice(offset, offset + limit), total: opts.totalOverride ?? rows.length };
    },
    async exportFileOps(_f, limit) {
      maybeFail();
      const rows = opts.fileOps ?? [];
      return { rows: rows.slice(0, limit), more: rows.length > limit };
    },
    async fileActivities(_f, offset, limit) {
      maybeFail();
      const rows = opts.activities ?? [];
      return { rows: rows.slice(offset, offset + limit), total: rows.length };
    },
    async ruleAuthEvents(_f, _t, signal) {
      maybeFail();
      if (opts.delayRuleMs) {
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(resolve, opts.delayRuleMs);
          signal?.addEventListener('abort', () => {
            clearTimeout(timer);
            const e = new Error('aborted');
            e.name = 'AbortError';
            reject(e);
          });
        });
      }
      return { rows: opts.authEvents ?? [], truncated: Boolean(opts.truncatedAuth) };
    },
    async ruleConfigEvents() {
      maybeFail();
      return { rows: [], truncated: false };
    },
    async ruleFile5m() {
      maybeFail();
      return { rows: [], truncated: Boolean(opts.truncatedFile5m) };
    },
    async ruleSensitiveFileHours() {
      maybeFail();
      return { rows: [], truncated: false };
    },
    async ruleAdFailEvents() {
      opts.onRuleAdCall?.();
      if (opts.failAd) throw new ClickHouseError('AD query error', 209, 500);
      return { rows: [], truncated: false };
    },
  };
}

function createFakeStatusRedis(): NasStatusRedis {
  return {
    async readStatus() {
      return {
        hosts: [
          {
            host: 'TEST-NAS',
            fields: {
              lastReceivedAt: new Date(NOW_MS - 60_000).toISOString(),
              received: '100',
              receivedEvents: '30',
              receivedFiles: '70',
              truncated: '0',
              dropped: '0',
              rateLimited: '0',
              redisErrors: '0',
              connections: '1',
            },
          },
        ],
        dropped: { unallowedHost: '2', activeConnections: '1' },
        mirror: {},
        ingestHeartbeat: {
          updatedAt: new Date(NOW_MS - 10_000).toISOString(),
          nasState: 'ok',
          nasLagAlert: '0',
          nasMaxOldestAgeMs: '500',
          'inserted:nas_events': '30',
          'inserted:nas_files': '70',
          'pending:nas_events': '0',
          'pending:nas_files': '0',
        },
        ingestGaps: [
          JSON.stringify({ type: 'nas_files', kind: 'undelivered-trimmed', from: '1-0', to: '2-0', missed: 3, detectedAt: new Date(NOW_MS - 300_000).toISOString() }),
          JSON.stringify({ type: 'traffic', kind: 'undelivered-trimmed', from: '1-0', to: '2-0', missed: 1, detectedAt: new Date(NOW_MS - 300_000).toISOString() }),
        ],
      };
    },
    async close() {},
  };
}

describe('NS-8 NAS API 端點、設定、CSV 匯出與逾時保護', () => {
  let jwks: http.Server;
  let jwksUrl: string;
  let sign: (claims: Record<string, unknown>) => Promise<string>;
  let dataDir: string;
  let app: FastifyInstance;
  let adminToken: string;
  let otherAdminToken: string;

  const sampleEvents: NasEventRecord[] = [
    {
      eventTime: WORK_T,
      receivedAt: WORK_T + 500,
      host: 'TEST-NAS',
      app: 'Connection',
      severity: 4,
      category: 'auth',
      action: 'login_fail',
      protocol: 'dsm',
      eventId: '0x0015',
      seqId: 101,
      account: '=CMD|user01',
      accountType: 'local',
      isAdmin: false,
      srcIp: '192.0.2.10',
      target: '+DSM',
      result: 'failure',
      message: '@formula test -alert',
    },
  ];

  const sampleFileOps: NasFileOpRecord[] = [
    {
      eventTime: WORK_T,
      receivedAt: WORK_T + 200,
      host: 'TEST-NAS',
      protocol: 'smb',
      action: 'rename',
      account: 'DEMO\\user01',
      accountType: 'ad',
      srcIp: '192.0.2.10',
      share: 'Finance-Test',
      path: '/=evil.xlsx',
      pathTo: '/+evil2.xlsx',
      ext: 'xlsx',
      extTo: 'locked',
      isDir: false,
      fileSizeBytes: 2048,
      seqId: 201,
      sensitive: true,
    },
  ];

  const sampleAuthForAdminLogin: NasRuleAuthEvent[] = [
    {
      eventTime: WORK_T,
      host: 'TEST-NAS',
      action: 'login_ok',
      protocol: 'dsm',
      eventId: '0x0014',
      account: 'nas-admin',
      accountType: 'local',
      isAdmin: false,
      srcIp: '10.10.130.50',
      target: 'DSM',
      result: 'success',
    },
    ...Array.from({ length: 10 }, (_, i) => ({
      eventTime: WORK_T + i * 1000,
      host: 'TEST-NAS',
      action: 'login_fail',
      protocol: 'dsm',
      eventId: '0x0015',
      account: 'victim01',
      accountType: 'local',
      isAdmin: false,
      srcIp: '192.0.2.10',
      target: 'DSM',
      result: 'failure',
    })),
  ];

  const sampleHeat: NasHeatRow[] = [
    {
      t: WORK_T,
      totalEvents: 11,
      failLogins: 10,
      autoblocks: 0,
      adminLogins: 1,
      configChanges: 0,
      backupIssues: 0,
      fileTotal: 5,
      fileDelete: 2,
      fileRename: 3,
      fileWrite: 0,
      fileRead: 0,
    },
  ];

  before(async () => {
    const { publicKey, privateKey } = await generateKeyPair('ES256');
    const jwk = { ...(await exportJWK(publicKey)), kid: 'test', alg: 'ES256', use: 'sig' };
    jwks = http.createServer((_req, res) => res.setHeader('content-type', 'application/json').end(JSON.stringify({ keys: [jwk] })));
    await new Promise<void>((r) => jwks.listen(0, '127.0.0.1', r));
    jwksUrl = `http://127.0.0.1:${(jwks.address() as AddressInfo).port}/.well-known/jwks.json`;
    sign = (claims) =>
      new SignJWT(claims).setProtectedHeader({ alg: 'ES256', kid: 'test' }).setIssuer('giganexus-bff').setAudience('netops-api').setExpirationTime('120s').sign(privateKey);
    adminToken = await sign({ sub: '1', emp: 'S90001', name: '測試網管', dept: 'IT', roles: ['netops-admin'] });
    otherAdminToken = await sign({ sub: '2', emp: 'S90002', name: '測試網管B', dept: 'IT', roles: ['netops-admin'] });
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'netops-nas-api-'));

    app = await buildApp(
      loadConfig({ GW_ENV: 'dev', SERVICE_CODE: 'netops-api', GW_JWKS_URL: jwksUrl, LOG_LEVEL: 'silent', NETOPS_DATA_DIR: dataDir }),
      {
        nas: {
          reader: createFakeReader({
            events: sampleEvents,
            fileOps: sampleFileOps,
            activities: [
              {
                host: 'TEST-NAS',
                account: 'DEMO\\user01',
                srcIp: '192.0.2.10',
                share: 'Finance-Test',
                action: 'rename',
                opCount: 3,
                uniqPaths: 3,
                uniqDirs: 1,
                extChanged: 2,
                topExts: ['xlsx'],
                topExtTo: ['locked'],
              },
            ],
            heat: sampleHeat,
            authEvents: sampleAuthForAdminLogin,
          }),
          status: createFakeStatusRedis(),
          now: () => NOW_MS,
        },
      },
    );
  });

  after(async () => {
    await app.close();
    jwks.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  const req = (method: 'GET' | 'PUT' | 'DELETE', url: string, opts: { token?: string; payload?: unknown } = {}) =>
    app.inject({
      method,
      url,
      headers: { 'x-request-id': 'req-nas-1', 'x-internal-token': opts.token ?? adminToken },
      payload: opts.payload as never,
    });

  it('status / overview / heatmap 回應不含帳號、Redis 鍵與實體路徑', async () => {
    const st = await req('GET', '/v1/nas/status');
    assert.equal(st.statusCode, 200);
    const stBody = st.json();
    assert.equal(stBody.redisAvailable, true);
    assert.equal(stBody.hosts[0].host, 'TEST-NAS');
    assert.equal(stBody.ingest.state, 'ok');
    assert.equal(stBody.ingest.recentGaps.length, 1); // 只留 nas_files,過濾掉 traffic
    assert.ok(!st.body.includes('netops:nas:'));
    assert.ok(!st.body.includes('victim01'));
    assert.ok(!st.body.includes(dataDir));

    const ov = await req('GET', '/v1/nas/overview?hours=24');
    assert.equal(ov.statusCode, 200);
    const ovBody = ov.json();
    assert.equal(ovBody.kpi.failLogins, 10);
    assert.equal(ovBody.coverage.fileOpsRetentionDays, 2); // 非 prod 測試區 2 天(!333)
    assert.ok(ovBody.topFindings.length >= 1);
    assert.equal(ovBody.topFindings[0].account, undefined);
    assert.equal(ovBody.topFindings[0].srcIp, undefined);
    assert.ok(!ov.body.includes('victim01'));

    const hm = await req('GET', '/v1/nas/heatmap?granularity=month&metric=all&date=2026-12-15');
    assert.equal(hm.statusCode, 200);
    const hmBody = hm.json();
    assert.equal(hmBody.bucketSeconds, 3600);
    assert.equal(hmBody.cells[0].tip.topFailAccount, undefined);

    const hmOld = await req('GET', '/v1/nas/heatmap?granularity=day&date=2024-01-01');
    assert.equal(hmOld.statusCode, 422);
    assert.equal(hmOld.json().code, 'NETOPS_HEATMAP_OUT_OF_RETENTION');
  });

  it('events / file-ops / file-activities 分頁與預留關聯欄位正確', async () => {
    const ev = await req('GET', '/v1/nas/events?page=1&pageSize=20');
    assert.equal(ev.statusCode, 200);
    assert.equal(ev.json().items.length, 1);
    assert.equal(ev.json().items[0].correlation, undefined);
    assert.equal(ev.json().items[0].dataComplete, true);

    const fo = await req('GET', '/v1/nas/file-ops?sensitive=1&page=1&pageSize=20');
    assert.equal(fo.statusCode, 200);
    assert.equal(fo.json().items[0].sensitive, true);
    assert.equal(fo.json().retentionDays, 2);

    const fa = await req('GET', '/v1/nas/file-activities?sort=extChanged');
    assert.equal(fa.statusCode, 200);
    assert.equal(fa.json().items[0].extChanged, 2);

    const tooBig = await req('GET', '/v1/nas/events?pageSize=101');
    assert.equal(tooBig.statusCode, 400);
  });

  it('CSV 匯出防公式注入(= + - @ 加前置單引號)', async () => {
    const res = await req('GET', '/v1/nas/events/export?dataset=events');
    assert.equal(res.statusCode, 200);
    assert.match(String(res.headers['content-type']), /^text\/csv/);
    assert.ok(res.body.startsWith('\uFEFF'));
    assert.ok(res.body.includes("'=CMD|user01"));
    assert.ok(res.body.includes("'+DSM"));
    assert.ok(res.body.includes("'@formula test -alert"));

    const foCsv = await req('GET', '/v1/nas/events/export?dataset=file-ops');
    assert.equal(foCsv.statusCode, 200);
    assert.ok(foCsv.body.includes("'/=evil.xlsx") === false); // 以 / 開頭非公式,保持原路徑
  });

  it('設定 API: 空白未設定 → 填入清單後規則生效、版本衝突回 409、保留歷史', async () => {
    // 1. 尚未設定時 NA-6 不觸發
    const fBefore = await req('GET', '/v1/nas/findings?hours=24');
    assert.equal(fBefore.statusCode, 200);
    assert.equal(fBefore.json().listStatus.adminAccounts.label, '未設定');
    assert.equal(fBefore.json().items.filter((x: { rule: string }) => x.rule === 'NA-6').length, 0);

    // 2. GET settings 初始 version=0
    const s0 = await req('GET', '/v1/nas/settings');
    assert.equal(s0.statusCode, 200);
    assert.equal(s0.json().version, 0);
    assert.equal(s0.json().source, 'default');
    assert.equal(s0.json().listStatus.sensitiveShares.label, '未設定');

    // 3. 格式錯誤回 400 VALIDATION_FAILED
    const sBad = await req('PUT', '/v1/nas/settings', { payload: { version: 0, itAdminIps: ['999.0.0.1/40'] } });
    assert.equal(sBad.statusCode, 400);
    assert.equal(sBad.json().code, 'VALIDATION_FAILED');

    // 4. PUT 填入管理員清單 → version 變成 1,且 NA-6 立即生效為 high(IT 網段未設定不降級)
    const s1 = await req('PUT', '/v1/nas/settings', {
      payload: {
        version: 0,
        sensitiveShares: ['Finance-Test'],
        adminAccounts: ['nas-admin'],
        serviceAccounts: ['DEMO\\svc-backup'],
        itAdminIps: [],
        allowedPackages: ['Hyper Backup'],
        expectedBackupJobs: ['Daily-Test-Job'],
      },
    });
    assert.equal(s1.statusCode, 200);
    assert.equal(s1.json().version, 1);
    assert.equal(s1.json().listStatus.adminAccounts.label, '已設定');
    assert.equal(s1.json().listStatus.itAdminIps.label, '未設定');

    const fAfter = await req('GET', '/v1/nas/findings?hours=24');
    const na6 = fAfter.json().items.find((x: { rule: string }) => x.rule === 'NA-6');
    assert.ok(na6);
    assert.equal(na6.severity, 'high');

    // 5. 查詢單筆發現證據 & 找不到回 404
    const detail = await req('GET', `/v1/nas/findings/${encodeURIComponent(na6.key)}?hours=24`);
    assert.equal(detail.statusCode, 200);
    assert.equal(detail.json().finding.key, na6.key);
    assert.equal(detail.json().finding.correlation, undefined);

    const notFound = await req('GET', '/v1/nas/findings/NA-1:missing:0');
    assert.equal(notFound.statusCode, 404);
    assert.equal(notFound.json().code, 'NETOPS_NAS_FINDING_NOT_FOUND');
    assert.ok(String(notFound.json().message).includes('找不到發現（時間窗可能已變動，請重新整理清單）'));

    // 6. 舊 version 再次 PUT 回 409 NETOPS_NAS_SETTINGS_VERSION_CONFLICT
    const conflict = await req('PUT', '/v1/nas/settings', { payload: { version: 0, adminAccounts: [] } });
    assert.equal(conflict.statusCode, 409);
    assert.equal(conflict.json().code, 'NETOPS_NAS_SETTINGS_VERSION_CONFLICT');
    assert.equal(conflict.json().details.currentVersion, 1);

    // 7. 帶正確 version=1 補上 IT 網段 → version 2,產生歷史紀錄,且 NA-6 降為 info
    const s2 = await req('PUT', '/v1/nas/settings', {
      payload: { version: 1, adminAccounts: ['nas-admin'], itAdminIps: ['10.10.130.0/24'] },
    });
    assert.equal(s2.statusCode, 200);
    assert.equal(s2.json().version, 2);
    assert.ok(s2.json().history.length >= 1);

    const fInfo = await req('GET', '/v1/nas/findings?hours=24');
    assert.equal(fInfo.json().items.find((x: { rule: string }) => x.rule === 'NA-6')?.severity, 'info');
  });

  it('CSV 匯出超過同步門檻轉 202 工作模式(D6)且僅建立者可查', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'netops-nas-exp-'));
    const expApp = await buildApp(
      loadConfig({ GW_ENV: 'dev', SERVICE_CODE: 'netops-api', GW_JWKS_URL: jwksUrl, LOG_LEVEL: 'silent', NETOPS_DATA_DIR: dir }),
      {
        nas: {
          reader: createFakeReader({ events: sampleEvents, totalOverride: 10 }),
          status: null,
          now: () => NOW_MS,
          exportSyncMaxRows: 5,
        },
      },
    );
    try {
      const start = await expApp.inject({
        method: 'GET',
        url: '/v1/nas/events/export?dataset=events',
        headers: { 'x-internal-token': adminToken },
      });
      assert.equal(start.statusCode, 202);
      const jobId = start.json().id;
      assert.ok(jobId);

      // 其他人查詢回 404 NETOPS_JOB_NOT_FOUND
      const other = await expApp.inject({
        method: 'GET',
        url: `/v1/nas/events/exports/${jobId}`,
        headers: { 'x-internal-token': otherAdminToken },
      });
      assert.equal(other.statusCode, 404);
      assert.equal(other.json().code, 'NETOPS_JOB_NOT_FOUND');

      // 等待完成後建立者可下載 CSV
      await new Promise((r) => setTimeout(r, 50));
      const dl = await expApp.inject({
        method: 'GET',
        url: `/v1/nas/events/exports/${jobId}?download=true`,
        headers: { 'x-internal-token': adminToken },
      });
      assert.equal(dl.statusCode, 200);
      assert.match(String(dl.headers['content-type']), /^text\/csv/);

      // 取消工作冪等 204
      const del = await expApp.inject({
        method: 'DELETE',
        url: `/v1/nas/events/exports/${jobId}`,
        headers: { 'x-internal-token': adminToken },
      });
      assert.equal(del.statusCode, 204);
    } finally {
      await expApp.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('規則計算逾時(M1): 冷啟動無快取回 503；不同分鐘再次呼叫逾時回傳同時間長度 stale 結果；逾 5 分鐘回 503', async () => {
    let delay = 0;
    let fakeNow = NOW_MS;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'netops-nas-to-'));
    const slowReader = createFakeReader({ authEvents: sampleAuthForAdminLogin });
    const origAuth = slowReader.ruleAuthEvents.bind(slowReader);
    slowReader.ruleAuthEvents = async (f, t, sig) => {
      if (delay > 0) {
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(resolve, delay);
          sig?.addEventListener('abort', () => {
            clearTimeout(timer);
            const e = new Error('aborted');
            e.name = 'AbortError';
            reject(e);
          });
        });
      }
      return origAuth(f, t, sig);
    };
    const toApp = await buildApp(
      loadConfig({ GW_ENV: 'dev', SERVICE_CODE: 'netops-api', GW_JWKS_URL: jwksUrl, LOG_LEVEL: 'silent', NETOPS_DATA_DIR: dir }),
      { nas: { reader: slowReader, status: null, now: () => fakeNow, findingsTimeoutMs: 60 } },
    );
    try {
      // 1. 無快取直接逾時 → 503 NETOPS_CLICKHOUSE_UNAVAILABLE
      delay = 250;
      const cold = await toApp.inject({ url: '/v1/nas/findings?hours=24', headers: { 'x-internal-token': adminToken } });
      assert.equal(cold.statusCode, 503);
      assert.equal(cold.json().code, 'NETOPS_CLICKHOUSE_UNAVAILABLE');

      // 2. 第一次成功建立快取
      delay = 0;
      const warm = await toApp.inject({ url: '/v1/nas/findings?hours=24', headers: { 'x-internal-token': adminToken } });
      assert.equal(warm.statusCode, 200);
      assert.equal(warm.json().stale, false);
      assert.ok(warm.json().items.length >= 1);

      // 3. M1: 前進 2 分鐘（不同分鐘，快取 key 已不同，但在 5 分鐘 stale 窗內）且逾時 → 回傳最近一次同時間長度 stale 結果
      fakeNow += 120_000;
      delay = 250;
      const fallbackDiffMin = await toApp.inject({ url: '/v1/nas/findings?hours=24', headers: { 'x-internal-token': adminToken } });
      assert.equal(fallbackDiffMin.statusCode, 200);
      assert.equal(fallbackDiffMin.json().stale, true);
      assert.equal(fallbackDiffMin.json().dataComplete, false);
      assert.equal(fallbackDiffMin.json().items.length, warm.json().items.length);

      // 4. 超過 FINDINGS_STALE_MAX_MS(5 分鐘) 後逾時 → 不再用過舊快取，回 503
      fakeNow += 4 * 60_000;
      const expired = await toApp.inject({ url: '/v1/nas/findings?hours=24', headers: { 'x-internal-token': adminToken } });
      assert.equal(expired.statusCode, 503);
      assert.equal(expired.json().code, 'NETOPS_CLICKHOUSE_UNAVAILABLE');
    } finally {
      await toApp.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('B1 / B2 / M2 / N2: 預設不查 AD、規則截斷標 dataComplete=false、平行查詢與 getFinding 完全比對/多 IP 證據', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'netops-nas-b12-'));
    let adCalls = 0;
    const seenEventFilters: NasEventFilter[] = [];
    const multiIpAuth: NasRuleAuthEvent[] = [
      {
        eventTime: WORK_T,
        host: 'TEST-NAS',
        action: 'share_access',
        protocol: 'smb',
        eventId: '0x0004',
        account: 'DEMO\\user01',
        accountType: 'ad',
        isAdmin: false,
        srcIp: '192.0.2.50',
        target: 'SHARE01',
        result: 'success',
      },
      // 同一帳號從兩個 IP 合計 10 次登入失敗 → NA-1 多 IP
      ...Array.from({ length: 10 }, (_, i) => ({
        eventTime: WORK_T + i * 1000,
        host: 'TEST-NAS',
        action: 'login_fail',
        protocol: 'dsm',
        eventId: '0x0015',
        account: 'victim-multi',
        accountType: 'local',
        isAdmin: false,
        srcIp: i < 5 ? '192.0.2.61' : '192.0.2.62',
        target: 'DSM',
        result: 'failure',
      })),
    ];

    const reader = createFakeReader({
      authEvents: multiIpAuth,
      truncatedFile5m: true,
      failAd: true,
      onRuleAdCall: () => {
        adCalls++;
      },
      onSearchEvents: (f) => {
        seenEventFilters.push(f);
      },
    });
    const bApp = await buildApp(
      loadConfig({ GW_ENV: 'dev', SERVICE_CODE: 'netops-api', GW_JWKS_URL: jwksUrl, LOG_LEVEL: 'silent', NETOPS_DATA_DIR: dir }),
      { nas: { reader, status: createFakeStatusRedis(), now: () => NOW_MS } },
    );
    try {
      // 1. B1 預設 adCorrelationEnabled=false → 不呼叫 ruleAdFailEvents；B2 file5m truncated → dataComplete=false 且註明截斷
      const res1 = await bApp.inject({ url: '/v1/nas/findings?hours=24', headers: { 'x-internal-token': adminToken } });
      assert.equal(res1.statusCode, 200);
      assert.equal(adCalls, 0);
      assert.equal(res1.json().dataComplete, false);
      assert.ok(res1.json().incompleteReasons.some((x: string) => x.includes('規則輸入超過上限') && x.includes('5 分鐘檔案彙總')));

      // 2. N2: getFinding 多 IP 發現不帶單一 ip 過濾，且帳號改完全比對(accountExact=true)
      const na1 = res1.json().items.find((x: { rule: string }) => x.rule === 'NA-1');
      assert.ok(na1);
      const det = await bApp.inject({ url: `/v1/nas/findings/${encodeURIComponent(na1.key)}?hours=24`, headers: { 'x-internal-token': adminToken } });
      assert.equal(det.statusCode, 200);
      assert.equal(seenEventFilters.length, 1);
      assert.equal(seenEventFilters[0]!.account, 'victim-multi');
      assert.equal(seenEventFilters[0]!.accountExact, true);
      assert.equal(seenEventFilters[0]!.ip, undefined);

      // 3. B1 開啟 adCorrelationEnabled=true → 呼叫 ruleAdFailEvents；失敗時標示 SMB 失敗資料不完整
      const put = await bApp.inject({
        method: 'PUT',
        url: '/v1/nas/settings',
        headers: { 'x-internal-token': adminToken },
        payload: { version: 0, adCorrelationEnabled: true },
      });
      assert.equal(put.statusCode, 200);
      const res2 = await bApp.inject({ url: '/v1/nas/findings?hours=24', headers: { 'x-internal-token': adminToken } });
      assert.equal(res2.statusCode, 200);
      assert.equal(adCalls, 1);
      assert.ok(res2.json().incompleteReasons.some((x: string) => x.includes('SMB 失敗資料不完整')));
    } finally {
      await bApp.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('B2 / N2 ClickHouse Reader: limit+1 截斷偵測、ruleSensitiveFileHours ORDER BY 與 accountExact 篩選', async () => {
    // N2: 驗證子字串（預設）vs 完全比對（accountExact / ipExact）SQL
    const subEv = nasEventsWhere({ fromMs: WORK_T, toMs: WORK_T + 3600_000, account: 'ab', ip: '192.0.2.1' });
    assert.ok(subEv.where.includes('positionCaseInsensitiveUTF8(account'));
    assert.ok(subEv.where.includes('positionCaseInsensitiveUTF8('));
    const exactEv = nasEventsWhere({ fromMs: WORK_T, toMs: WORK_T + 3600_000, account: 'ab', accountExact: true, ip: '192.0.2.1', ipExact: true });
    assert.ok(exactEv.where.includes('lowerUTF8(account) ='));
    assert.ok(!exactEv.where.includes('positionCaseInsensitiveUTF8(account'));
    assert.ok(exactEv.where.includes('= {p'));
    const exactFo = nasFileOpsWhere({ fromMs: WORK_T, toMs: WORK_T + 3600_000, account: 'ab', accountExact: true });
    assert.ok(exactFo.where.includes('lowerUTF8(account) ='));
    const exactFa = nasFileActivitiesWhere({ fromMs: WORK_T, toMs: WORK_T + 3600_000, account: 'ab', accountExact: true });
    assert.ok(exactFa.where.includes('lowerUTF8(account) ='));

    // B2: 驗證 5 支規則查詢皆帶 limit+1 與固定 ORDER BY，超限時回 truncated=true 且只回 limit 筆
    const capturedSqls: { sql: string; lim: string | null }[] = [];
    const fakeFetch = (async (input: string | URL, init?: RequestInit) => {
      const u = new URL(String(input));
      const sql = String(init?.body ?? '');
      const lim = u.searchParams.get('param_lim');
      capturedSqls.push({ sql, lim });
      const cap = Number(lim ?? '1') - 1;
      // 回傳 cap + 1 筆（僅用小資料測試敏感小時與組態事件，避免測試吃過多記憶體：以 ruleConfigEvents / ruleSensitiveFileHours 為例）
      const rows = sql.includes('toStartOfHour')
        ? Array.from({ length: cap + 1 }, (_, i) => ({ h: 1_765_764_000 - i * 3600, account: `u${i}`, shares: ['S'] }))
        : Array.from({ length: cap + 1 }, (_, i) => ({
            et: 1_765_764_000 - i,
            host: 'TEST-NAS',
            action: 'user_modify',
            account: 'a',
            ip: '192.0.2.1',
            target: 'b',
            result: 'success',
          }));
      const body = rows.map((r) => JSON.stringify(r)).join('\n');
      return new Response(body, { status: 200, headers: { 'content-type': 'text/plain; charset=utf-8' } });
    }) as typeof fetch;

    const reader = createNasChReader({ url: 'http://127.0.0.1:8123', user: 'netops_reader', password: 'x', timeoutMs: 5000 }, fakeFetch);
    const cfgRes = await reader.ruleConfigEvents(WORK_T, WORK_T + 3600_000);
    assert.equal(cfgRes.truncated, true);
    assert.equal(cfgRes.rows.length, NAS_RULE_QUERY_LIMITS.configEvents);
    // 截斷較早時段並反轉回由舊到新
    assert.ok(cfgRes.rows[0]!.eventTime <= cfgRes.rows[cfgRes.rows.length - 1]!.eventTime);
    assert.equal(capturedSqls[0]!.lim, String(NAS_RULE_QUERY_LIMITS.configEvents + 1));
    assert.ok(capturedSqls[0]!.sql.includes('ORDER BY event_time DESC'));

    const sensRes = await reader.ruleSensitiveFileHours(WORK_T, WORK_T + 3600_000);
    assert.equal(sensRes.truncated, true);
    assert.equal(sensRes.rows.length, NAS_RULE_QUERY_LIMITS.sensitiveFileHours);
    assert.equal(capturedSqls[1]!.lim, String(NAS_RULE_QUERY_LIMITS.sensitiveFileHours + 1));
    assert.ok(capturedSqls[1]!.sql.includes('ORDER BY h DESC, account ASC'));
  });

  it('M2: computeFindings 以 Promise.all 平行發出獨立規則查詢與 Redis 狀態查詢', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'netops-nas-m2-'));
    let active = 0;
    let peak = 0;
    const track = async <T>(val: T): Promise<T> => {
      active++;
      if (active > peak) peak = active;
      await new Promise((r) => setTimeout(r, 30));
      active--;
      return val;
    };
    const base = createFakeReader();
    const parReader: NasChReader = {
      ...base,
      ruleAuthEvents: () => track({ rows: [], truncated: false }),
      ruleConfigEvents: () => track({ rows: [], truncated: false }),
      ruleFile5m: () => track({ rows: [], truncated: false }),
      ruleSensitiveFileHours: () => track({ rows: [], truncated: false }),
      heatRows: () => track([]),
    };
    const parStatus: NasStatusRedis = {
      async readStatus() {
        return track(await createFakeStatusRedis().readStatus());
      },
      async close() {},
    };
    const pApp = await buildApp(
      loadConfig({ GW_ENV: 'dev', SERVICE_CODE: 'netops-api', GW_JWKS_URL: jwksUrl, LOG_LEVEL: 'silent', NETOPS_DATA_DIR: dir }),
      { nas: { reader: parReader, status: parStatus, now: () => NOW_MS } },
    );
    try {
      const res = await pApp.inject({ url: '/v1/nas/findings?hours=24', headers: { 'x-internal-token': adminToken } });
      assert.equal(res.statusCode, 200);
      // 至少 ruleAuthEvents / ruleConfigEvents / ruleFile5m / heatRows / status 同時進行(5 支平行)
      assert.ok(peak >= 5, `預期至少 5 支平行查詢，實際 peak=${peak}`);
    } finally {
      await pApp.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('NS-10 §3.1: computeFindings 平行查詢任一失敗時立即 abort 其餘查詢，且不誤判為逾時', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'netops-nas-abort-'));
    const siblingSignals: AbortSignal[] = [];
    const base = createFakeReader();
    const abortReader: NasChReader = {
      ...base,
      async ruleAuthEvents() {
        await new Promise((r) => setTimeout(r, 15));
        throw new ClickHouseError('simulated single query failure', 209, 500);
      },
      async ruleConfigEvents(_f, _t, signal) {
        if (signal) siblingSignals.push(signal);
        return await new Promise((resolve, reject) => {
          const t = setTimeout(() => resolve({ rows: [], truncated: false }), 5000);
          signal?.addEventListener('abort', () => {
            clearTimeout(t);
            const e = new Error('aborted');
            e.name = 'AbortError';
            reject(e);
          });
        });
      },
      async ruleFile5m(_f, _t, signal) {
        if (signal) siblingSignals.push(signal);
        return await new Promise((resolve, reject) => {
          const t = setTimeout(() => resolve({ rows: [], truncated: false }), 5000);
          signal?.addEventListener('abort', () => {
            clearTimeout(t);
            const e = new Error('aborted');
            e.name = 'AbortError';
            reject(e);
          });
        });
      },
    };
    const aApp = await buildApp(
      loadConfig({ GW_ENV: 'dev', SERVICE_CODE: 'netops-api', GW_JWKS_URL: jwksUrl, LOG_LEVEL: 'silent', NETOPS_DATA_DIR: dir }),
      { nas: { reader: abortReader, status: null, now: () => NOW_MS } },
    );
    try {
      const res = await aApp.inject({ url: '/v1/nas/findings?hours=24', headers: { 'x-internal-token': adminToken } });
      assert.equal(res.statusCode, 503);
      assert.equal(res.json().code, 'NETOPS_CLICKHOUSE_UNAVAILABLE');
      assert.ok(siblingSignals.length >= 2, '應已將 AbortSignal 傳給平行查詢');
      assert.ok(siblingSignals.every((s) => s.aborted), '任一平行查詢失敗時其餘查詢的 signal 必須被立即 abort');
    } finally {
      await aApp.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('ClickHouse 失敗統一回 503 NETOPS_CLICKHOUSE_UNAVAILABLE', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'netops-nas-ch-'));
    const failApp = await buildApp(
      loadConfig({ GW_ENV: 'dev', SERVICE_CODE: 'netops-api', GW_JWKS_URL: jwksUrl, LOG_LEVEL: 'silent', NETOPS_DATA_DIR: dir }),
      { nas: { reader: createFakeReader({ failCh: true }), status: null, now: () => NOW_MS } },
    );
    try {
      for (const u of ['/v1/nas/overview', '/v1/nas/heatmap?granularity=day', '/v1/nas/events', '/v1/nas/file-ops', '/v1/nas/file-activities', '/v1/nas/findings']) {
        const res = await failApp.inject({ url: u, headers: { 'x-internal-token': adminToken } });
        assert.equal(res.statusCode, 503, u);
        assert.equal(res.json().code, 'NETOPS_CLICKHOUSE_UNAVAILABLE', u);
      }
    } finally {
      await failApp.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('OpenAPI 權限分層、稽核等級與 deploy/gateway-rbac.yaml 一致(NQ8)', async () => {
    const doc = (await app.inject('/openapi.json')).json();
    const paths = doc.paths as Record<string, Record<string, Record<string, unknown>>>;

    // viewer 只給 netops.nas.read 的 3 支 API
    for (const p of ['/v1/nas/status', '/v1/nas/overview', '/v1/nas/heatmap']) {
      assert.equal(paths[p]?.get?.['x-permission'], 'netops.nas.read', p);
    }
    // 明細、匯出、發現為 netops.nas-log.read + x-audit-level: meta
    for (const p of ['/v1/nas/events', '/v1/nas/file-ops', '/v1/nas/file-activities', '/v1/nas/events/export', '/v1/nas/findings', '/v1/nas/findings/{key}']) {
      assert.equal(paths[p]?.get?.['x-permission'], 'netops.nas-log.read', p);
      assert.equal(paths[p]?.get?.['x-audit-level'], 'meta', p);
    }
    assert.equal(paths['/v1/nas/settings']?.get?.['x-permission'], 'netops.nas-log.read');
    assert.equal(paths['/v1/nas/settings']?.put?.['x-permission'], 'netops.nas-settings.write');
    assert.equal(paths['/v1/nas/settings']?.put?.['x-audit-level'], 'body');
    // N4: OpenAPI 說明 key 會隨時間窗滑動而改變
    assert.ok(String(paths['/v1/nas/findings/{key}']?.get?.description ?? '').includes('時間窗滑動'));

    // 驗證 deploy/gateway-rbac.yaml:圖示已登記、menu 僅 includes .read、viewer 僅得 overview 與 heatmap
    const rbac = fs.readFileSync(path.resolve('../deploy/gateway-rbac.yaml'), 'utf8');
    const iconsSrc = fs.readFileSync(path.resolve('../frontend/src/ui/icons.ts'), 'utf8');
    const groupMatch = /code:\s*netops\.group\.nas,[^\n]*icon:\s*([a-z0-9-]+)/.exec(rbac);
    assert.ok(groupMatch, '缺少 netops.group.nas');
    assert.ok(new RegExp(`\\b${groupMatch[1]}:`).test(iconsSrc), `圖示 ${groupMatch[1]} 必須已在 icons.ts 登記`);

    // 檢查所有 NAS menu 節點的 includes 全部以 .read 結尾(Gateway BACKEND-GUIDE §6.1)
    for (const line of rbac.split(/\r?\n/)) {
      if (!line.includes('netops.nas-') || !line.includes('kind: menu')) continue;
      const m = /includes:\s*\[([^\]]+)\]/.exec(line);
      assert.ok(m, `menu 缺少 includes:${line}`);
      for (const perm of m[1]!.split(',').map((s) => s.trim())) {
        assert.ok(perm.endsWith('.read'), `menu 不可綁非 .read 權限:${perm}`);
      }
    }

    const viewerBlock = rbac.split('- code: netops-viewer')[1] ?? '';
    assert.ok(viewerBlock.includes('netops.nas-overview.read'));
    assert.ok(viewerBlock.includes('netops.nas-heatmap.read'));
    for (const forbidden of [
      'netops.nas-events.read',
      'netops.nas-events.export',
      'netops.nas-findings.read',
      'netops.nas-findings.incident',
      'netops.nas-settings.read',
      'netops.nas-settings.edit',
      'netops.nas-overview.ai',
    ]) {
      assert.ok(!viewerBlock.includes(forbidden), `netops-viewer 不得包含 ${forbidden}`);
    }
  });
});

describe('事件單來源 nas(sanitize 去除路徑與 message、keysOf、eventRange)', () => {
  it('已登記 code: nas 且 sanitize 嚴格去除完整路徑與原文 message(含巢狀)', () => {
    assert.ok(listIncidentSources().some((s) => s.code === 'nas' && s.label === '群暉 NAS'));
    const src = getIncidentSource('nas');
    assert.deepEqual(src.kinds, ['finding', 'events', 'file-activity']);

    const res = prepareEvidencePayload({
      source: 'nas',
      kind: 'finding',
      data: {
        rule: 'NF-2',
        ruleId: 'NAS_MASS_DELETE',
        severity: 'high',
        host: 'TEST-NAS',
        account: 'DEMO\\user01',
        srcIp: '192.0.2.10',
        share: 'Finance-Test',
        path: '/Finance-Test/secret/payroll.xlsx',
        pathTo: '/Finance-Test/secret/payroll.locked',
        fname: '/Finance-Test/secret/payroll.xlsx',
        message: 'Raw secret syslog line with token',
        count: 520,
        firstAt: '2026-12-15T10:00:00+08:00',
        lastAt: '2026-12-15T10:05:00+08:00',
        evidenceSummary: {
          opCount: 520,
          path: '/should-be-stripped',
          rawMessage: 'should-be-stripped',
        },
        events: [
          {
            time: '2026-12-15T10:01:00+08:00',
            host: 'TEST-NAS',
            account: 'DEMO\\user01',
            srcIp: '192.0.2.10',
            share: 'Finance-Test',
            path: '/secret/a.docx',
            message: 'secret row message',
            action: 'delete',
          },
        ],
      },
    });

    assert.equal(res.sanitizedData.share, 'Finance-Test');
    assert.equal(res.sanitizedData.count, 520);
    assert.equal(res.sanitizedData.path, undefined);
    assert.equal(res.sanitizedData.pathTo, undefined);
    assert.equal(res.sanitizedData.fname, undefined);
    assert.equal(res.sanitizedData.message, undefined);
    assert.ok(!res.serializedData.includes('payroll.xlsx'));
    assert.ok(!res.serializedData.includes('Raw secret syslog'));
    assert.ok(!res.serializedData.includes('should-be-stripped'));
    assert.ok(!res.serializedData.includes('secret row message'));

    assert.ok(res.keys.some((k) => k.type === 'account' && k.value === 'DEMO\\user01'));
    assert.ok(res.keys.some((k) => k.type === 'ip' && k.value === '192.0.2.10'));
    assert.ok(res.keys.some((k) => k.type === 'host' && k.value === 'TEST-NAS'));
    assert.ok(res.eventFrom);
    assert.ok(res.eventTo);
  });
});

describe('2026-12-17 Claude 修正:建立 log 規則查詢在 ClickHouse 預先篩選 / 彙總', () => {
  const capture = (rowsFor: (sql: string) => Record<string, unknown>[]) => {
    const calls: { sql: string; params: URLSearchParams }[] = [];
    const fetchImpl = (async (input: string | URL, init?: RequestInit) => {
      const u = new URL(String(input));
      const sql = String(init?.body ?? '');
      calls.push({ sql, params: u.searchParams });
      return new Response(rowsFor(sql).map((r) => JSON.stringify(r)).join('\n'), { status: 200 });
    }) as typeof fetch;
    return { calls, reader: createNasChReader({ url: 'http://127.0.0.1:8123', user: 'netops_reader', password: 'x', timeoutMs: 5000 }, fetchImpl) };
  };

  it('wildcardToLike 跳脫 LIKE 特殊字元並轉成小寫', () => {
    assert.equal(wildcardToLike('HOW_TO_*'), 'how\\_to\\_%');
    assert.equal(wildcardToLike('*README*.txt'), '%readme%.txt');
    assert.equal(wildcardToLike('a%b?c\\d'), 'a\\%b_c\\\\d');
  });

  it('ruleCreateFileOps 只取風險副檔名 / 方向控制字元 / 勒索信樣式候選,值一律以參數傳遞', async () => {
    const { calls, reader } = capture(() => []);
    await reader.ruleCreateFileOps!(WORK_T, WORK_T + 3600_000, {
      riskExts: ['exe', 'JS', '.searchconnector-ms', "bad'ext"],
      packageDirMarkers: ['node_modules/', 'site-packages/'],
      excludeJsInPackageDir: true,
      ransomNotePatterns: ["*README*.txt", "O'Brien_*"],
    });
    const { sql, params } = calls[0]!;
    assert.ok(sql.includes("action = 'create'") && sql.includes('is_dir = 0'));
    assert.ok(sql.includes('match(path, {bidi:String})'));
    assert.ok(sql.includes("NOT (ext = 'js' AND (position("));
    // 副檔名清單:小寫、去前導點、截到 16 字(與入庫 ext 欄一致),不合格式的值丟棄
    assert.equal(params.get('param_exts'), "['exe','js','searchconnector-']");
    assert.equal(params.get('param_pm0'), '/node_modules/');
    assert.equal(params.get('param_pm1'), '/site-packages/');
    assert.equal(params.get('param_rp0'), '%%readme%.txt');
    // 含單引號的樣式只出現在參數,不進 SQL 本文
    assert.ok(!sql.includes("O'Brien") && !sql.toLowerCase().includes("o'brien"));
    assert.ok(sql.includes('lowerUTF8(path) LIKE {rp1:String}'));
    assert.ok(params.get('param_rp1')!.startsWith("%o'brien"));
  });

  it('ruleCreateCodeBuckets 在 SQL 依 15 分鐘 × 帳號 × 副檔名 × 共用資料夾彙總,不取路徑', async () => {
    const { calls, reader } = capture(() => [
      { b: WORK_T / 1000, account: 'DEMO\\dev01', ex: 'py', share: 'Dev-Test', host: 'TEST-NAS', ips: ['192.0.2.40'], n: 7000, mn: WORK_T / 1000, mx: WORK_T / 1000 + 600 },
    ]);
    const res = await reader.ruleCreateCodeBuckets!(WORK_T, WORK_T + 86_400_000, { codeExts: ['py', 'js'], packageDirMarkers: ['node_modules/'] });
    const { sql, params } = calls[0]!;
    assert.ok(sql.includes('GROUP BY b, account, ex, share'));
    assert.ok(sql.includes('INTERVAL 15 MINUTE'));
    assert.ok(!/SELECT[\s\S]*\bpath\b[\s\S]*FROM/.test(sql.split('WHERE')[0]!), 'SELECT 不可帶 path');
    assert.equal(params.get('param_lim'), String(NAS_RULE_QUERY_LIMITS.createCodeBuckets + 1));
    assert.equal(res.rows[0]!.count, 7000);
    assert.equal(res.rows[0]!.bucket, WORK_T);
    assert.equal(res.truncated, false);

    // 沒有任何清單時不查詢
    const empty = capture(() => []);
    const r2 = await empty.reader.ruleCreateCodeBuckets!(WORK_T, WORK_T + 1, { codeExts: [], packageDirMarkers: [] });
    assert.equal(empty.calls.length, 0);
    assert.deepEqual(r2, { rows: [], truncated: false });
  });

  it('insightCreatedRiskFiles 用截斷後的副檔名比對,回傳時還原成設定中的完整名稱', async () => {
    const { calls, reader } = capture((sql) =>
      sql.includes('GROUP BY ex')
        ? [{ ex: 'searchconnector-', n: 2, accs: 1, shs: 1 }]
        : [{ account: 'DEMO\\emp01', n: 2, te: ['searchconnector-'], shs: ['S1'] }],
    );
    const res = await reader.insightCreatedRiskFiles!(WORK_T, WORK_T + 3600_000, ['searchconnector-ms', 'exe']);
    assert.equal(calls[0]!.params.get('param_exts'), "['searchconnector-','exe']");
    assert.equal(res.byExt[0]!.ext, 'searchconnector-ms');
    assert.deepEqual(res.topAccounts[0]!.topExts, ['searchconnector-ms']);
  });
});
