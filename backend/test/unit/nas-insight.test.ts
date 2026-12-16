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
});
