/**
 * NS-INSIGHT 群暉 NAS 分析儀表板 API、權限、部門即時對應與失敗降級、暫存檔互換區分、
 * 超過保留期標示、主機丟棄警示（NS-11 P1）與選單順序 RBAC 單元測試。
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
import { ClickHouseError } from '../../src/infra/clickhouse/index.js';
import { isTempFileSwap, type NasChReader } from '../../src/infra/clickhouse/nas-reader.js';
import type { AdDirectoryStore, AdObjectRow } from '../../src/infra/db/ad-directory.js';
import type { NasStatusRedis } from '../../src/infra/redis/nas-status.js';
import { createNasCorrelator } from '../../src/modules/nas/correlation.js';
import { calcGlobalLogDropped } from '../../src/modules/nas/service.js';
import type { NanaPeopleLookup } from '../../src/modules/ad-directory/core/nana-enrich.js';

const NOW_MS = Date.parse('2026-12-16T12:00:00+08:00');
const WORK_T = Date.parse('2026-12-16T10:00:00+08:00');

function makeAdUser(sam: string, displayName: string, department: string): AdObjectRow {
  return {
    objectGuid: `guid-${sam}`,
    domain: 'gsmc.com.tw',
    objectClass: 'user',
    dn: `CN=${sam},OU=Dept,DC=gsmc,DC=com,DC=tw`,
    ouPath: 'Dept',
    name: sam,
    sam,
    upn: `${sam}@gsmc.com.tw`,
    displayName,
    department,
    title: null,
    mail: null,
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
  };
}

function createFakeInsightReader(opts: {
  failTopShares?: boolean;
  fileOpsEarliestMs?: number;
  file5mEarliestMs?: number;
} = {}): NasChReader {
  return {
    async heatRows() {
      return [
        { t: WORK_T, totalEvents: 80, failLogins: 5, autoblocks: 0, adminLogins: 1, configChanges: 0, backupIssues: 0, fileTotal: 150, fileDelete: 50, fileRename: 100, fileWrite: 0, fileRead: 0 },
      ];
    },
    async heatEarliest() {
      return opts.file5mEarliestMs ?? WORK_T - 2 * 86_400_000;
    },
    async overviewCategoryCounts() { return { auth: 80 }; },
    async searchEvents() { return { rows: [], total: 0 }; },
    async exportEvents() { return { rows: [], more: false }; },
    async searchFileOps() { return { rows: [], total: 0 }; },
    async exportFileOps() { return { rows: [], more: false }; },
    async fileActivities() { return { rows: [], total: 0 }; },
    async ruleAuthEvents() { return { rows: [], truncated: false }; },
    async ruleConfigEvents() { return { rows: [], truncated: false }; },
    async ruleFile5m() { return { rows: [], truncated: false }; },
    async ruleSensitiveFileHours() { return { rows: [], truncated: false }; },
    async ruleAdFailEvents() { return { rows: [], truncated: false }; },
    async file5mEarliest() {
      return opts.file5mEarliestMs ?? WORK_T - 2 * 86_400_000;
    },
    async fileOpsEarliest() {
      return opts.fileOpsEarliestMs ?? WORK_T - 12 * 3_600_000;
    },
    async eventsEarliest() {
      return WORK_T - 2 * 86_400_000;
    },
    async insightFileTrend() {
      return [
        { t: WORK_T, delete: 40, rename: 30, move: 20 },
        { t: WORK_T + 300_000, delete: 10, rename: 25, move: 25 },
      ];
    },
    async insightFileAccounts() {
      return [
        { account: 'GSMCTW\\emp01', delete: 40, rename: 20, move: 10, total: 70 },
        { account: 'GSMCTW\\unmapped01', delete: 10, rename: 35, move: 35, total: 80 },
      ];
    },
    async insightFileTopShares() {
      if (opts.failTopShares) throw new ClickHouseError('simulated topShares error', 209, 500);
      return [
        { share: 'Finance-Test', delete: 45, rename: 30, move: 25, total: 100 },
        { share: 'Public-Test', delete: 5, rename: 25, move: 20, total: 50 },
      ];
    },
    async insightRansomwareTrend() {
      return [
        { t: WORK_T, totalRenameMove: 200, extChangedOther: 40, extChangedTmpSwap: 120 },
      ];
    },
    async insightRansomwareTopExtTo(_f, _t, mode) {
      if (mode === 'tmpSwap') {
        return [{ extTo: 'tmp', count: 120, distinctAccounts: 5, distinctShares: 2 }];
      }
      return [{ extTo: 'locked', count: 40, distinctAccounts: 1, distinctShares: 1 }];
    },
    async insightRansomwareTopAccounts(_f, _t, mode) {
      if (mode === 'tmpSwap') {
        return [{ account: 'GSMCTW\\emp01', extChanged: 120, totalRenameMove: 160, firstAt: WORK_T, lastAt: WORK_T + 60_000 }];
      }
      return [{ account: 'GSMCTW\\emp01', extChanged: 40, totalRenameMove: 160, firstAt: WORK_T, lastAt: WORK_T + 120_000 }];
    },
    async insightAccessTrend() {
      return [{ t: WORK_T, shareAccess: 90, loginOk: 12, loginFail: 5 }];
    },
    async insightAccessTopShares() {
      return [{ share: 'Finance-Test', count: 90, distinctAccounts: 8 }];
    },
    async insightAccessTopAccounts(_f, _t, action) {
      return action === 'login_fail'
        ? [{ account: 'GSMCTW\\emp01', count: 5, distinctIps: 1 }]
        : [{ account: 'GSMCTW\\emp01', count: 60, distinctIps: 1 }];
    },
    async insightAccessTopIps(_f, _t, action) {
      return action === 'login_fail'
        ? [{ srcIp: '192.0.2.10', total: 5, shareAccess: 0, loginOk: 0, loginFail: 5 }]
        : [{ srcIp: '192.0.2.10', total: 70, shareAccess: 60, loginOk: 5, loginFail: 5 }];
    },
    async insightAccessAccountsSummary() {
      return [
        { account: 'GSMCTW\\emp01', total: 70, shareAccess: 60, loginOk: 5, loginFail: 5, lastAt: WORK_T },
        { account: 'WHOLESUN\\ext01', total: 15, shareAccess: 12, loginOk: 3, loginFail: 0, lastAt: WORK_T + 30_000 },
      ];
    },
  };
}

function createFakeStatusWithHostDrop(): NasStatusRedis {
  return {
    async readStatus() {
      return {
        hosts: [
          {
            host: 'TEST-NAS',
            fields: {
              lastReceivedAt: new Date(NOW_MS - 30_000).toISOString(),
              received: '26199',
              receivedEvents: '1200',
              receivedFiles: '24999',
              truncated: '0',
              dropped: '3986',
              rateLimited: '3986',
              redisErrors: '0',
              connections: '1',
            },
          },
        ],
        dropped: { unallowedHost: '0', malformed: '0', rateLimited: '0', activeConnections: '1' },
        mirror: {},
        ingestHeartbeat: {
          updatedAt: new Date(NOW_MS - 10_000).toISOString(),
          nasState: 'ok',
          nasLagAlert: '0',
          nasMaxOldestAgeMs: '300',
          'inserted:nas_events': '1200',
          'inserted:nas_files': '21000',
          'pending:nas_events': '0',
          'pending:nas_files': '0',
        },
        ingestGaps: [],
      };
    },
    async close() {},
  };
}

describe('NS-INSIGHT 暫存檔互換判定與分析儀表板 API', () => {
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

  it('isTempFileSwap 正確區分 Office 暫存檔互換與其他改副檔名', () => {
    assert.equal(isTempFileSwap('tmp', 'docx'), true);
    assert.equal(isTempFileSwap('xlsx', 'tmp'), true);
    assert.equal(isTempFileSwap('TMP', 'PDF'), true);
    assert.equal(isTempFileSwap('', 'tmp'), true);
    assert.equal(isTempFileSwap('docx', 'locked'), false);
    assert.equal(isTempFileSwap('xlsx', 'encrypted'), false);
    assert.equal(isTempFileSwap('docx', 'docx'), false);
  });

  it('GET /v1/nas/insight 權限、參數驗證、自動粒度、四頁籤回應、D50 ① 即時部門對應、超過保留期與主機丟棄警示', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'netops-nas-ins-'));
    let deptName = '財務部';
    const adDirStore = {
      async listAllActiveObjects() {
        return [makeAdUser('EMP01', '測試員工一', deptName)];
      },
    } as unknown as AdDirectoryStore;

    const app: FastifyInstance = await buildApp(
      loadConfig({ GW_ENV: 'dev', SERVICE_CODE: 'netops-api', GW_JWKS_URL: jwksUrl, LOG_LEVEL: 'silent', NETOPS_DATA_DIR: dir }),
      {
        adDirectory: { store: adDirStore, redis: null, worker: false },
        nas: { reader: createFakeInsightReader(), status: createFakeStatusWithHostDrop(), now: () => NOW_MS },
      },
    );

    try {
      const token = await sign({ sub: '1', emp: 'A001', name: '網管' });
      const headers = { 'x-internal-token': token };

      // 1. OpenAPI 權限必須與 /v1/nas/findings 相同（netops.nas-log.read + meta，viewer 不可存取）
      const doc = (await app.inject('/openapi.json')).json();
      assert.equal(doc.paths['/v1/nas/insight']?.get?.['x-permission'], 'netops.nas-log.read');
      assert.equal(doc.paths['/v1/nas/insight']?.get?.['x-audit-level'], 'meta');
      assert.ok(String(doc.paths['/v1/nas/insight']?.get?.['x-gherkin'] ?? '').includes('場景:'));

      // 2. gateway-rbac.yaml 選單新名稱與順位（總覽 10 → 分析儀表板 20 → 熱力圖 30 → 事件查詢 40 → 設定 50）
      const rbac = fs.readFileSync(path.resolve('../deploy/gateway-rbac.yaml'), 'utf8');
      assert.ok(/code:\s*netops\.nas-overview\.read,\s*name:\s*總覽,[^\n]*sort:\s*10/.test(rbac));
      assert.ok(/code:\s*netops\.nas-findings\.read,\s*name:\s*分析儀表板,[^\n]*sort:\s*20/.test(rbac));
      assert.ok(/code:\s*netops\.nas-heatmap\.read,\s*name:\s*熱力圖,[^\n]*sort:\s*30/.test(rbac));
      assert.ok(/code:\s*netops\.nas-events\.read,\s*name:\s*事件查詢,[^\n]*sort:\s*40/.test(rbac));
      assert.ok(/code:\s*netops\.nas-settings\.read,\s*name:\s*設定,[^\n]*sort:\s*50/.test(rbac));

      // 3. 參數驗證：to <= from 或超過 31 天皆回 400
      const badOrder = await app.inject({
        url: `/v1/nas/insight?from=${encodeURIComponent('2026-12-16T12:00:00+08:00')}&to=${encodeURIComponent('2026-12-16T10:00:00+08:00')}`,
        headers,
      });
      assert.equal(badOrder.statusCode, 400);
      const badSpan = await app.inject({
        url: `/v1/nas/insight?from=${encodeURIComponent('2026-10-01T00:00:00+08:00')}&to=${encodeURIComponent('2026-12-16T00:00:00+08:00')}`,
        headers,
      });
      assert.equal(badSpan.statusCode, 400);

      // 4. 24h → 粒度 5m；72h → 粒度 1h；14 天 → 粒度 1d
      const r24 = await app.inject({ url: '/v1/nas/insight?hours=24&tab=all', headers });
      assert.equal(r24.statusCode, 200);
      const body24 = r24.json();
      assert.equal(body24.granularity, '5m');
      assert.equal(body24.dataComplete, true);
      // Tab A: 部門即時對應 + 未對應歸類
      assert.equal(body24.files.departmentsAvailable, true);
      assert.ok(body24.files.topDepartments.some((d: { department: string; total: number }) => d.department === '財務部' && d.total === 70));
      assert.ok(body24.files.topDepartments.some((d: { department: string; total: number }) => d.department === '未對應' && d.total === 80));

      // D50 ①: 變更 AD 部門後再次呼叫立刻反映（不快取部門）
      deptName = '會計部';
      const r24b = await app.inject({ url: '/v1/nas/insight?hours=24&tab=files', headers });
      assert.ok(r24b.json().files.topDepartments.some((d: { department: string }) => d.department === '會計部'));

      // Tab B: 暫存檔互換 vs 其他改副檔名分開回傳，且 24h 起點早於 fileOpsEarliest(12h 前) → outOfRetention=true
      assert.equal(body24.ransomware.totals.extChangedOther, 40);
      assert.equal(body24.ransomware.totals.extChangedTmpSwap, 120);
      assert.equal(body24.ransomware.topExtTo.other[0].extTo, 'locked');
      assert.equal(body24.ransomware.topExtTo.tmpSwap[0].extTo, 'tmp');
      assert.equal(body24.ransomware.coverage.outOfRetention, true);
      assert.ok(body24.ransomware.coverage.earliest);

      // Tab C: 外部網域帳號（NQ15 沿用 correlation.ts）
      assert.equal(body24.access.externalDomainAccounts.length, 1);
      assert.equal(body24.access.externalDomainAccounts[0].account, 'WHOLESUN\\ext01');
      assert.equal(body24.access.externalDomainAccounts[0].domain, 'WHOLESUN');

      // Tab D: 主機層級丟棄 3,986（即使 globalDropped=0）→ hasHostDropWarning=true（NS-11 P1）
      assert.equal(body24.quality.receiveStatus.globalDroppedTotal, 0);
      assert.equal(body24.quality.receiveStatus.hostDroppedTotal, 3986);
      assert.equal(body24.quality.receiveStatus.hostRateLimitedTotal, 3986);
      assert.equal(body24.quality.receiveStatus.hasHostDropWarning, true);

      // 72h → 1h；14 天 → 1d
      const r72 = await app.inject({ url: '/v1/nas/insight?hours=72&tab=files', headers });
      assert.equal(r72.json().granularity, '1h');
      const r14d = await app.inject({
        url: `/v1/nas/insight?from=${encodeURIComponent('2026-12-02T00:00:00+08:00')}&to=${encodeURIComponent('2026-12-16T00:00:00+08:00')}&tab=files`,
        headers,
      });
      assert.equal(r14d.json().granularity, '1d');
    } finally {
      await app.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('部門對應失敗（AD 目錄異常）與部分 ClickHouse 子查詢失敗時，只標記受影響區塊 dataComplete=false（不補 0）', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'netops-nas-ins-fail-'));
    const failAdDir = {
      async listAllActiveObjects() {
        throw new Error('simulated AD DB unavailable');
      },
    } as unknown as AdDirectoryStore;
    const reader = createFakeInsightReader({ failTopShares: true });
    const correlator = createNasCorrelator({ reader, adDirectory: failAdDir, sourceTimeoutMs: 500 });

    const app = await buildApp(
      loadConfig({ GW_ENV: 'dev', SERVICE_CODE: 'netops-api', GW_JWKS_URL: jwksUrl, LOG_LEVEL: 'silent', NETOPS_DATA_DIR: dir }),
      {
        nas: { reader, status: createFakeStatusWithHostDrop(), correlator, now: () => NOW_MS },
      },
    );

    try {
      const token = await sign({ sub: '1', emp: 'A001', name: '網管' });
      const res = await app.inject({ url: '/v1/nas/insight?hours=24&tab=all', headers: { 'x-internal-token': token } });
      assert.equal(res.statusCode, 200);
      const body = res.json();
      assert.equal(body.dataComplete, false);
      // files 區塊：topShares 失敗 + AD 目錄失敗 → departmentsAvailable=false、topDepartments=[]、dataComplete=false
      assert.equal(body.files.dataComplete, false);
      assert.equal(body.files.departmentsAvailable, false);
      assert.deepEqual(body.files.topDepartments, []);
      assert.ok(body.files.incompleteReasons.some((x: string) => x.includes('ad-directory-unavailable')));
      assert.ok(body.files.incompleteReasons.some((x: string) => x.includes('檔案操作共用資料夾排行')));
      // 同一區塊未失敗的 trend 仍照常回傳
      assert.equal(body.files.trend.length, 2);
      // 其他正常區塊（quality）仍照常完整回傳
      assert.equal(body.quality.dataComplete, true);
    } finally {
      await app.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('A1 + A3 + A4: /v1/nas/status 暴露背壓欄位、主機最後丟棄落在查詢區間標示 dataComplete=false、NaNa 補齊 Top 10 部門、全域丟棄排除 tlsError', async () => {
    // A4 純函式驗證：tlsError 不計入全域 log 丟棄
    assert.equal(
      calcGlobalLogDropped({
        unallowedHost: 2,
        malformed: 3,
        connLimit: 1,
        tlsError: 30,
        rateLimited: 4,
        redisError: 5,
        activeConnections: 1,
        lastDroppedAt: null,
      }),
      15,
    );

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'netops-nas-a134-'));
    // AD 無部門，NaNa 有部門（工號格式：1–2 英文字母 + 6 位數）
    const adDirStore = {
      async listAllActiveObjects() {
        return [
          { ...makeAdUser('T000001', '', ''), displayName: null, department: null },
        ];
      },
    } as unknown as AdDirectoryStore;
    const nanaPeople: NanaPeopleLookup = {
      async lookup() {
        return new Map([
          ['T000001', { name: '張測試', deptName: '製造工程部' }],
        ]);
      },
    };
    const readerWithEmpId: NasChReader = {
      ...createFakeInsightReader(),
      async insightFileAccounts() {
        return [
          { account: 'GSMCTW\\t000001', delete: 40, rename: 20, move: 10, total: 70 },
          { account: 'GSMCTW\\unmapped01', delete: 10, rename: 35, move: 35, total: 80 },
        ];
      },
    };
    const dropAtIso = '2026-12-16T03:40:00.000Z'; // 台北時間 11:40，落在 [12:00-24h, 12:00] 查詢區間內
    const statusWithDropAndBp: NasStatusRedis = {
      async readStatus() {
        return {
          hosts: [
            {
              host: 'TEST-NAS',
              fields: {
                lastReceivedAt: new Date(NOW_MS - 15_000).toISOString(),
                received: '10000',
                receivedEvents: '1000',
                receivedFiles: '9000',
                truncated: '0',
                dropped: '120',
                rateLimited: '20',
                droppedBackpressureTimeout: '100',
                redisErrors: '0',
                connections: '1',
                paused: '1',
                pausedMs: '45200',
                lastDroppedAt: dropAtIso,
              },
            },
          ],
          dropped: {
            unallowedHost: '2',
            malformed: '0',
            connLimit: '0',
            tlsError: '30',
            rateLimited: '0',
            redisError: '0',
            activeConnections: '1',
            lastDroppedAt: dropAtIso,
          },
          mirror: {},
          ingestHeartbeat: {
            updatedAt: new Date(NOW_MS - 5_000).toISOString(),
            nasState: 'ok',
            nasLagAlert: '0',
            nasMaxOldestAgeMs: '120',
          },
          ingestGaps: [],
        };
      },
      async close() {},
    };

    const app = await buildApp(
      loadConfig({ GW_ENV: 'dev', SERVICE_CODE: 'netops-api', GW_JWKS_URL: jwksUrl, LOG_LEVEL: 'silent', NETOPS_DATA_DIR: dir }),
      {
        adDirectory: { store: adDirStore, redis: null, worker: false },
        nas: { reader: readerWithEmpId, status: statusWithDropAndBp, nanaPeople, now: () => NOW_MS },
      },
    );

    try {
      const token = await sign({ sub: '1', emp: 'A001', name: '網管' });
      const headers = { 'x-internal-token': token };

      // 1. /v1/nas/status 暴露主機 paused / pausedSeconds / droppedBackpressureTimeout / lastDroppedAt
      const stRes = await app.inject({ url: '/v1/nas/status', headers });
      assert.equal(stRes.statusCode, 200);
      const stHost = stRes.json().hosts[0];
      assert.equal(stHost.paused, true);
      assert.equal(stHost.pausedSeconds, 45.2);
      assert.equal(stHost.droppedBackpressureTimeout, 100);
      assert.equal(stHost.lastDroppedAt, dropAtIso);

      // 2. /v1/nas/insight：A3 Top 10 部門由 NaNa 補上「製造工程部」；A4 globalDroppedTotal 排除 tlsError(30) → 2；A1 涵蓋丟棄時段 → dataComplete=false + 台北時間 11:40 訊息
      const insRes = await app.inject({ url: '/v1/nas/insight?hours=24&tab=all', headers });
      assert.equal(insRes.statusCode, 200);
      const ins = insRes.json();
      assert.ok(ins.files.topDepartments.some((d: { department: string; total: number }) => d.department === '製造工程部' && d.total === 70));
      assert.equal(ins.quality.receiveStatus.globalDroppedTotal, 2);
      assert.equal(ins.quality.receiveStatus.tlsErrorTotal, 30);
      assert.equal(ins.quality.receiveStatus.hostBackpressureTimeoutTotal, 100);
      assert.equal(ins.dataComplete, false);
      assert.ok(ins.incompleteReasons.some((r: string) => r.includes('接收端最後一次丟棄在 11:40（台北時間；')));
      const dropReason = ins.incompleteReasons.find((r: string) => r.includes('接收端最後一次丟棄在'));
      assert.ok(dropReason?.includes('累計丟棄 120 筆') && dropReason.includes('無法精確對應時段'), `實際=${dropReason}`);
      // 不得再寫看似精確的時段 HH:mm–HH:mm
      assert.ok(!/\d{2}:\d{2}\s*[–-]\s*\d{2}:\d{2}/.test(dropReason ?? ''), `實際=${dropReason}`);

      // 3. /v1/nas/findings、/v1/nas/events、/v1/nas/file-ops、/v1/nas/file-activities 涵蓋丟棄時段皆回 dataComplete=false
      for (const url of [
        '/v1/nas/findings?hours=24',
        '/v1/nas/events?hours=24',
        '/v1/nas/file-ops?hours=24',
        '/v1/nas/file-activities?hours=24',
      ]) {
        const r = await app.inject({ url, headers });
        assert.equal(r.statusCode, 200, `${url} status`);
        const j = r.json();
        assert.equal(j.dataComplete, false, `${url} 應標記 dataComplete=false`);
        assert.ok(
          j.incompleteReasons.some((x: string) => x.includes('接收端最後一次丟棄在 11:40（台北時間；')),
          `${url} 應含接收端丟棄原因，實際=${JSON.stringify(j.incompleteReasons)}`,
        );
      }
    } finally {
      await app.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('B1 + B2 + B3: overview 與 insight 分開統計 create、回傳 createdRiskFiles，且 NF-8 證據抽屜顯示路徑但 AI 白名單絕不外洩檔名', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'netops-nas-b123-'));
    const capturedLlmBodies: string[] = [];
    const fakeLlmFetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      capturedLlmBodies.push(String(init?.body ?? ''));
      return new Response(
        'data: {"choices":[{"delta":{"content":"OK"}}]}\n\ndata: [DONE]\n\n',
        { status: 200, headers: { 'content-type': 'text/event-stream' } },
      );
    }) as typeof fetch;

    const secretFilename = 'secret-payroll-dropper.pdf.exe';
    const readerWithCreate: NasChReader = {
      ...createFakeInsightReader(),
      async insightFileTrend() {
        return [{ t: WORK_T, delete: 10, rename: 5, move: 3, create: 42 }];
      },
      async insightFileAccounts() {
        return [{ account: 'GSMCTW\\t000001', delete: 10, rename: 5, move: 3, create: 42, total: 60 }];
      },
      async insightFileTopShares() {
        return [{ share: 'Finance-Test', delete: 10, rename: 5, move: 3, create: 42, total: 60 }];
      },
      async insightCreatedRiskFiles() {
        return {
          byExt: [
            { ext: 'exe', count: 2, distinctAccounts: 1, distinctShares: 1 },
            { ext: 'py', count: 40, distinctAccounts: 1, distinctShares: 1 },
          ],
          topAccounts: [
            { account: 'GSMCTW\\t000001', count: 42, topExts: ['py', 'exe'], shares: ['Finance-Test'] },
          ],
        };
      },
      async ruleCreateFileOps() {
        return {
          truncated: false,
          rows: [
            {
              eventTime: WORK_T,
              host: 'TEST-NAS',
              account: 'GSMCTW\\t000001',
              srcIp: '192.0.2.10',
              share: 'Finance-Test',
              path: `/Finance-Test/2026-Secret/${secretFilename}`,
              ext: 'exe',
            },
          ],
        };
      },
      async searchFileOps() {
        return {
          total: 1,
          rows: [
            {
              eventTime: WORK_T,
              receivedAt: WORK_T + 100,
              host: 'TEST-NAS',
              protocol: 'smb',
              action: 'create',
              account: 'GSMCTW\\t000001',
              accountType: 'ad',
              srcIp: '192.0.2.10',
              share: 'Finance-Test',
              path: `/Finance-Test/2026-Secret/${secretFilename}`,
              pathTo: '',
              ext: 'exe',
              extTo: '',
              isDir: false,
              fileSizeBytes: 1024,
              seqId: 1,
              sensitive: true,
            },
          ],
        };
      },
    };

    const adDirStore = {
      async listAllActiveObjects() {
        return [makeAdUser('T000001', '陳測試', '財務部')];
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
        nas: { reader: readerWithCreate, status: null, now: () => NOW_MS },
      },
    );

    try {
      const token = await sign({ sub: '1', emp: 'A001', name: '網管' });
      const headers = { 'x-internal-token': token };

      // 1. Overview KPI 獨立包含 fileCreate
      const ov = (await app.inject({ url: '/v1/nas/overview?hours=24', headers })).json();
      assert.equal(ov.kpi.fileCreate, 42);

      // 2. Insight Tab A 分開計算 create 並回傳 createdRiskFiles
      const ins = (await app.inject({ url: '/v1/nas/insight?hours=24&tab=files', headers })).json();
      assert.equal(ins.files.totals.create, 42);
      assert.equal(ins.files.totals.total, 60);
      assert.equal(ins.files.topAccounts.create[0].create, 42);
      assert.equal(ins.files.createdRiskFiles.byExt[0].ext, 'exe');
      assert.equal(ins.files.createdRiskFiles.byExt[0].kind, 'dangerous');
      assert.equal(ins.files.createdRiskFiles.byExt[1].kind, 'code');
      assert.equal(ins.files.createdRiskFiles.topAccounts[0].displayName, '陳測試');

      // 3. NF-8 發現：證據抽屜（admin）有完整路徑與檔名，但 AI 單筆分析絕不送出完整路徑或檔名
      const fList = (await app.inject({ url: '/v1/nas/findings?hours=24', headers })).json();
      const nf8 = fList.items.find((x: { rule: string }) => x.rule === 'NF-8');
      assert.ok(nf8, '應產生 NF-8 發現');
      assert.equal(nf8.severity, 'high');
      assert.equal(JSON.stringify(nf8).includes(secretFilename), false, '發現清單本身不可含完整檔名');

      const det = (await app.inject({ url: `/v1/nas/findings/${encodeURIComponent(nf8.key)}?hours=24`, headers })).json();
      assert.equal(det.evidence.fileOps[0].path, `/Finance-Test/2026-Secret/${secretFilename}`);

      const aiRes = await app.inject({
        method: 'POST',
        url: '/v1/ai/explanations',
        headers,
        payload: { kind: 'nas-finding', params: { key: nf8.key, hours: 24 } },
      });
      assert.equal(aiRes.statusCode, 200);
      assert.equal(capturedLlmBodies.length, 1);
      assert.equal(capturedLlmBodies[0]!.includes(secretFilename), false, 'AI 絕不可收到檔名');
      assert.equal(capturedLlmBodies[0]!.includes('2026-Secret'), false, 'AI 絕不可收到子路徑');
      assert.ok(capturedLlmBodies[0]!.includes('Finance-Test'));
    } finally {
      await app.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
