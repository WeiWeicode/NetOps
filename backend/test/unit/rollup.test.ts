/**
 * RP-1 每日統計單元測試:
 *   - PA / AD ReportSource.rollupDay 與既有 HeatReader / AdChartReader 數字一致,AD 不存帳號明細
 *   - 同天重算冪等、回補跳過已 ok 日期(可中斷續跑)、失敗記錄 failed 並標示缺日
 *   - API:202 回補工作、狀態查詢、拒絕尚未結束日期、無 DB 回 424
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
import type { AdChartReader } from '../../src/infra/clickhouse/ad-charts.js';
import type { HeatReader } from '../../src/infra/clickhouse/heat.js';
import type { NasChReader } from '../../src/infra/clickhouse/nas-reader.js';
import type { DailyMetricRow, DailyMetricStore, DailyRollupStatusRow, DailyTopRow } from '../../src/infra/db/daily-metrics.js';
import { JobRunner } from '../../src/infra/jobs/index.js';
import { defaultNasConfig } from '../../src/modules/nas/settings.js';
import { createDailyRollupService } from '../../src/modules/report/rollup.js';
import { AD_METRICS, createAdReportSource, createNasReportSource, createPaReportSource, NAS_METRICS, PA_METRICS, RollupNoDataError, TOP_DIMENSIONS } from '../../src/modules/report/sources.js';

function createMemoryDailyStore(): DailyMetricStore {
  const metrics = new Map<string, DailyMetricRow>();
  const tops = new Map<string, DailyTopRow[]>();
  const statuses = new Map<string, DailyRollupStatusRow>();

  return {
    async replaceDay(day, source, rollupVersion, payload, computedAt) {
      for (const k of [...metrics.keys()]) {
        if (k.startsWith(`${day}|${source}|`)) metrics.delete(k);
      }
      for (const [m, v] of Object.entries(payload.metrics)) {
        metrics.set(`${day}|${source}|${m}`, { day, source, metric: m, value: v });
      }
      for (const k of [...tops.keys()]) {
        if (k.startsWith(`${day}|${source}|`)) tops.delete(k);
      }
      for (const [dim, rows] of Object.entries(payload.tops)) {
        tops.set(
          `${day}|${source}|${dim}`,
          rows.slice(0, 50).map((r, i) => ({ day, source, dimension: dim, rankNo: i + 1, name: r.name, value: r.value, extra: r.extra ?? null })),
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
          if (r.day >= fromDay && r.day <= toDay && (!source || r.source === source) && (!dimension || r.dimension === dimension)) {
            out.push(r);
          }
        }
      }
      return out;
    },
    async readStatus(fromDay, toDay) {
      return [...statuses.values()]
        .filter((r) => (!fromDay || r.day >= fromDay) && (!toDay || r.day <= toDay))
        .sort((a, b) => b.day.localeCompare(a.day));
    },
  };
}

describe('RP-1 每日統計計算與續跑回補', () => {
  it('PA 與 AD rollupDay 數字與儀表板來源一致,且 AD 只計反覆鎖定帳號數不存帳號名', async () => {
    const fakeHeat = {
      async heatRows() {
        return [{ t: 0, sessions: 1000, bytes: 0, sent: 0, recv: 0, deny: 250, critical: 3, high: 12, medium: 20, low: 5, info: 0, topBytes: [], topDeny: [], topThreat: [] }];
      },
      async threatTopNames() {
        return [{ name: 'HTTP SQLi', severity: 'critical', count: 15 }];
      },
      async threatCountries() {
        return [{ country: 'United States', count: 18, critical: 2, high: 8 }];
      },
    } as unknown as HeatReader;

    const fakeAd = {
      // ad_heat_1d 最早的格子(UTC 毫秒):2026-11-20,早於受測日期
      async heatEarliest() {
        return Date.parse('2026-11-20T00:00:00Z');
      },
      async heatRows() {
        return [{ t: 0, total: 500, issue: 80, fail: 65, lockout: 6, priv: 2, accountChanges: 4, topFailSrc: [], topFailAccount: [] }];
      },
      async accountStats() {
        return [
          { account: 'ALICE', fails: 10, lockouts: 3, failSources: 1, topReason: '', lastFailAt: null, lastLockAt: null, failSrcIps: [], lockWorkstations: [], lockSrcIps: [], lockTimes: [] },
          { account: 'BOB', fails: 5, lockouts: 1, failSources: 1, topReason: '', lastFailAt: null, lastLockAt: null, failSrcIps: [], lockWorkstations: [], lockSrcIps: [], lockTimes: [] },
        ];
      },
    } as unknown as AdChartReader;

    const pa = await createPaReportSource(fakeHeat).rollupDay('2026-12-03');
    assert.equal(pa.metrics[PA_METRICS.threatTotal], 40);
    assert.equal(pa.metrics[PA_METRICS.actionDeny], 250);
    assert.equal(pa.metrics[PA_METRICS.actionAllow], 750);
    assert.equal(pa.tops[TOP_DIMENSIONS.threatName]?.[0]?.name, 'HTTP SQLi');
    assert.equal(pa.tops[TOP_DIMENSIONS.srcCountry]?.[0]?.name, 'United States');

    const ad = await createAdReportSource(fakeAd).rollupDay('2026-12-03');
    assert.equal(ad.metrics[AD_METRICS.authFail], 65);
    assert.equal(ad.metrics[AD_METRICS.lockout], 6);
    assert.equal(ad.metrics[AD_METRICS.privilegeChange], 2);
    assert.equal(ad.metrics[AD_METRICS.repeatLockoutAccounts], 1);
    assert.equal(JSON.stringify(ad).includes('ALICE'), false);

    // B6:這天開始前的 AD 每日彙總已被 TTL 刪掉(或從未有資料)→ 丟錯(由 runDay 記 failed),不回傳 0
    const purged = { ...fakeAd, heatEarliest: async () => Date.parse('2026-12-04T00:00:00Z') } as unknown as AdChartReader;
    await assert.rejects(createAdReportSource(purged).rollupDay('2026-12-03'), /超過資料保留期.*最早 2026-12-04.*不寫 0/);
    const empty = { ...fakeAd, heatEarliest: async () => null } as unknown as AdChartReader;
    await assert.rejects(createAdReportSource(empty).rollupDay('2026-12-03'), /尚無資料/);
    // 台灣日期 12-03 從 UTC 12-02 16:00 開始;最早格子為 UTC 12-02 00:00 時仍完整
    const utcBucket = { ...fakeAd, heatEarliest: async () => Date.parse('2026-12-02T00:00:00Z') } as unknown as AdChartReader;
    assert.equal((await createAdReportSource(utcBucket).rollupDay('2026-12-03')).metrics[AD_METRICS.authFail], 65);
  });

  it('runDay 冪等重算、預設跳過已 ok(續跑),失敗標記 failed 並列出缺日', async () => {
    const store = createMemoryDailyStore();
    let paCalls = 0;
    let failOnDay2 = true;
    const svc = createDailyRollupService({
      store,
      jobs: new JobRunner(),
      scheduleEnabled: false,
      sources: [
        {
          code: 'pa',
          label: 'PA',
          async rollupDay(day) {
            paCalls++;
            if (day === '2026-12-02' && failOnDay2) throw new Error('CH timeout');
            return { metrics: { threat_total: 10 }, tops: {} };
          },
        },
      ],
    });

    const r1 = await svc.runDay('2026-12-01');
    assert.deepEqual(r1.ok, ['pa']);
    assert.equal(paCalls, 1);

    // 未指定 force 時跳過已 ok
    const r1Again = await svc.runDay('2026-12-01');
    assert.deepEqual(r1Again.skipped, ['pa']);
    assert.equal(paCalls, 1);

    // 2026-12-02 失敗,2026-12-03 成功 → 狀態應標示 2026-12-02 缺漏與失敗
    const r2 = await svc.runDay('2026-12-02');
    assert.equal(r2.failed.length, 1);
    await svc.runDay('2026-12-03');

    const st = await svc.getStatus();
    assert.deepEqual(st.coverage, { from: '2026-12-01', to: '2026-12-03' });
    assert.deepEqual(st.missingDays, ['2026-12-02']);
    assert.equal(st.lastError?.day, '2026-12-02');

    // 修復後補跑成功
    failOnDay2 = false;
    await svc.runDay('2026-12-02', { force: true });
    const st2 = await svc.getStatus();
    assert.deepEqual(st2.missingDays, []);
  });

  it('!230 M1 / P3:超過保留期或早於來源最早資料記為 nodata(不寫 0、不列 failed、不重試),查詢錯誤才記 failed', async () => {
    const store = createMemoryDailyStore();
    let paCalls = 0;
    let adCalls = 0;
    let errCalls = 0;
    // 今天 2026-12-04:PA 保留 3 天(最早 2026-12-02)、AD 保留 14 天(最早 2026-11-21)
    const svc = createDailyRollupService({
      store,
      jobs: new JobRunner(),
      scheduleEnabled: false,
      now: () => new Date('2026-12-04T04:00:00.000Z'),
      sources: [
        {
          code: 'pa',
          label: 'PA',
          retentionDays: 3,
          async rollupDay() {
            paCalls++;
            return { metrics: { threat_total: 10 }, tops: {} };
          },
        },
        {
          code: 'ad',
          label: 'AD',
          retentionDays: 14,
          async rollupDay(day) {
            adCalls++;
            if (day === '2026-11-22') throw new RollupNoDataError('AD 最早 2026-11-24,尚無資料');
            if (day === '2026-12-02') {
              errCalls++;
              throw new Error('ClickHouse timeout');
            }
            return { metrics: { auth_fail: 5 }, tops: {} };
          },
        },
      ],
    });

    // 2026-12-01:PA 超過 3 天保留期 → nodata(不寫 0、不呼叫 rollupDay),AD 正常 ok
    const r1 = await svc.runDay('2026-12-01');
    assert.deepEqual(r1.ok, ['ad']);
    assert.equal(r1.failed.length, 0);
    assert.equal(r1.nodata.length, 1);
    assert.equal(r1.nodata[0]?.source, 'pa');
    assert.ok(r1.nodata[0]?.reason.includes('超過原始資料保留期'));
    assert.equal(paCalls, 0);
    assert.equal(adCalls, 1);

    // 2026-11-22:AD 丟 RollupNoDataError → nodata;PA 超過保留期 → nodata
    const r2 = await svc.runDay('2026-11-22');
    assert.equal(r2.failed.length, 0);
    assert.equal(r2.nodata.length, 2);

    // 2026-12-02:PA ok、AD 真實查詢錯誤 → failed
    const r3 = await svc.runDay('2026-12-02');
    assert.deepEqual(r3.ok, ['pa']);
    assert.equal(r3.failed.length, 1);
    assert.equal(r3.failed[0]?.source, 'ad');

    const st = await svc.getStatus();
    assert.equal(st.okCount, 2);
    assert.equal(st.nodataCount, 3);
    assert.equal(st.failedCount, 1);
    assert.equal(st.lastError?.source, 'ad');
    assert.equal(st.lastError?.day, '2026-12-02');
    // nodata 仍算缺漏(12-01 缺 PA、12-02 缺 AD)
    assert.deepEqual(st.missingDays, ['2026-12-01', '2026-12-02']);

    // 每小時重試只重試 failed(12-02 ad),絕不重試 nodata
    const retried = await svc.retryFailedOnce();
    assert.deepEqual(retried, [{ day: '2026-12-02', source: 'ad' }]);
    assert.equal(errCalls, 2);

    const paMetrics = await store.readMetrics('2026-12-01', '2026-12-01', 'pa');
    assert.equal(paMetrics.length, 0);
    const adMetrics = await store.readMetrics('2026-12-01', '2026-12-01', 'ad');
    assert.equal(adMetrics.length, 1);
  });
});

describe('RP-1 API 路由(/v1/reports/rollups/*)', () => {
  let app: FastifyInstance;
  let appNoDb: FastifyInstance;
  let jwks: http.Server;
  let dataDir: string;
  let sign: (claims: Record<string, unknown>) => Promise<string>;

  before(async () => {
    const { publicKey, privateKey } = await generateKeyPair('ES256');
    const jwk = { ...(await exportJWK(publicKey)), kid: 'test', alg: 'ES256', use: 'sig' };
    jwks = http.createServer((_req, res) => res.setHeader('content-type', 'application/json').end(JSON.stringify({ keys: [jwk] })));
    await new Promise<void>((r) => jwks.listen(0, '127.0.0.1', r));
    const jwksUrl = `http://127.0.0.1:${(jwks.address() as AddressInfo).port}/.well-known/jwks.json`;
    sign = (claims) =>
      new SignJWT(claims).setProtectedHeader({ alg: 'ES256', kid: 'test' }).setIssuer('giganexus-bff').setAudience('netops-api').setExpirationTime('60s').sign(privateKey);
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'netops-rp1-'));
    const cfg = loadConfig({ GW_ENV: 'dev', SERVICE_CODE: 'netops-api', GW_JWKS_URL: jwksUrl, LOG_LEVEL: 'silent', NETOPS_DATA_DIR: dataDir });

    app = await buildApp(cfg, {
      dailyMetricStore: createMemoryDailyStore(),
      reportSources: [{ code: 'pa', label: 'PA', async rollupDay() { return { metrics: { threat_total: 5 }, tops: {} }; } }],
      reportSchedule: false,
    });
    appNoDb = await buildApp(cfg, { dailyMetricStore: null, reportSchedule: false });
  });

  after(async () => {
    await app.close();
    await appNoDb.close();
    jwks.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  it('POST /v1/reports/rollups/backfill 回 202、GET status 回 200;未來日期回 400;無 DB 回 424', async () => {
    const token = await sign({ sub: '1', emp: 'S112009', name: '王網管' });
    const headers = { 'x-internal-token': token };

    const bf = await app.inject({
      method: 'POST',
      url: '/v1/reports/rollups/backfill',
      headers,
      payload: { from: '2026-12-01', to: '2026-12-02' },
    });
    assert.equal(bf.statusCode, 202);
    assert.ok(bf.json().jobId);

    const bad = await app.inject({
      method: 'POST',
      url: '/v1/reports/rollups/backfill',
      headers,
      payload: { from: '2099-01-01', to: '2099-01-02' },
    });
    assert.equal(bad.statusCode, 400);
    assert.equal(bad.json().code, 'NETOPS_REPORT_PERIOD_INVALID');

    const st = await app.inject({ method: 'GET', url: '/v1/reports/rollups/status', headers });
    assert.equal(st.statusCode, 200);
    assert.deepEqual(st.json().sources, ['pa']);

    const noDb = await appNoDb.inject({ method: 'GET', url: '/v1/reports/rollups/status', headers });
    assert.equal(noDb.statusCode, 424);
    assert.equal(noDb.json().code, 'NETOPS_DB_UNAVAILABLE');
  });

  it('NS-10 §3.2: NAS 每日統計只存純計數(登入失敗、各嚴重度發現、delete/rename/move),早於起點丟 RollupNoDataError 且支援 sources:["nas"] 回補', async () => {
    const dayMs = Date.parse('2026-12-15T02:00:00Z'); // 2026-12-15 10:00+08
    const fakeNasReader = {
      async heatEarliest() {
        return Date.parse('2026-12-14T16:00:00Z'); // 2026-12-15 00:00+08
      },
      async heatRows(grain: string) {
        if (grain === '1d') {
          return [{ t: Date.parse('2026-12-14T16:00:00Z'), totalEvents: 35, failLogins: 14, autoblocks: 0, adminLogins: 0, configChanges: 1, backupIssues: 0, fileTotal: 620, fileDelete: 510, fileRename: 110, fileWrite: 0, fileRead: 0 }];
        }
        return [];
      },
      async ruleAuthEvents() {
        // 10 次同帳號登入失敗 → NA-1 (high) + 5 個不同帳號同 IP → NA-2 (critical)
        return {
          rows: [
            ...Array.from({ length: 10 }, (_, i) => ({
              eventTime: dayMs + i * 1000,
              host: 'TEST-NAS',
              action: 'login_fail',
              protocol: 'dsm',
              eventId: '0x0015',
              account: 'DEMO\\secretuser',
              accountType: 'ad',
              isAdmin: false,
              srcIp: '192.0.2.50',
              target: 'DSM',
              result: 'failure',
            })),
            ...Array.from({ length: 5 }, (_, i) => ({
              eventTime: dayMs + 600_000 + i * 1000,
              host: 'TEST-NAS',
              action: 'login_fail',
              protocol: 'dsm',
              eventId: '0x0015',
              account: `spray${i}`,
              accountType: 'local',
              isAdmin: false,
              srcIp: '198.51.100.77',
              target: 'DSM',
              result: 'failure',
            })),
          ],
          truncated: false,
        };
      },
      async ruleConfigEvents() {
        // 1 筆 user_modify → NC-2 (medium)
        return {
          rows: [
            {
              eventTime: dayMs + 30_000,
              host: 'TEST-NAS',
              action: 'user_modify',
              account: 'admin01',
              srcIp: '192.0.2.10',
              target: 'target01',
              result: 'success',
            },
          ],
          truncated: false,
        };
      },
      async ruleFile5m() {
        return { rows: [], truncated: false };
      },
      async ruleSensitiveFileHours() {
        return { rows: [], truncated: false };
      },
      async ruleAdFailEvents() {
        return { rows: [], truncated: false };
      },
      async dailyFileActionCounts() {
        return { delete: 510, rename: 75, move: 35 };
      },
    } as unknown as NasChReader;

    const fakeSettings = { get: () => ({ config: defaultNasConfig() }) } as unknown as { get(): { config: ReturnType<typeof defaultNasConfig> } };
    const src = createNasReportSource(fakeNasReader, fakeSettings as never, 90);

    // 1. 正常日子：計數正確，不含任何帳號 / IP / 路徑
    const payload = await src.rollupDay('2026-12-15');
    assert.equal(payload.metrics[NAS_METRICS.loginFail], 14);
    assert.equal(payload.metrics[NAS_METRICS.findingsTotal], 3);
    assert.equal(payload.metrics[NAS_METRICS.findingsCritical], 1);
    assert.equal(payload.metrics[NAS_METRICS.findingsHigh], 1);
    assert.equal(payload.metrics[NAS_METRICS.findingsMedium], 1);
    assert.equal(payload.metrics[NAS_METRICS.findingsLow], 0);
    assert.equal(payload.metrics[NAS_METRICS.findingsInfo], 0);
    assert.equal(payload.metrics[NAS_METRICS.fileDelete], 510);
    assert.equal(payload.metrics[NAS_METRICS.fileRename], 75);
    assert.equal(payload.metrics[NAS_METRICS.fileMove], 35);
    assert.deepEqual(payload.tops, {});
    const json = JSON.stringify(payload);
    assert.equal(json.includes('secretuser'), false);
    assert.equal(json.includes('192.0.2.50'), false);
    assert.equal(json.includes('198.51.100.77'), false);

    // 2. 早於 heatEarliest('1d') → 丟 RollupNoDataError（不寫 0）
    await assert.rejects(() => src.rollupDay('2026-12-14'), RollupNoDataError);

    // 3. 透過 buildApp 自動登記 nas 來源，並可指定 sources: ['nas'] 回補
    const memStore = createMemoryDailyStore();
    const nasAppDir = fs.mkdtempSync(path.join(os.tmpdir(), 'netops-rp-nas-'));
    const cfg = loadConfig({
      GW_ENV: 'dev',
      SERVICE_CODE: 'netops-api',
      GW_JWKS_URL: `http://127.0.0.1:${(jwks.address() as AddressInfo).port}/.well-known/jwks.json`,
      LOG_LEVEL: 'silent',
      NETOPS_DATA_DIR: nasAppDir,
    });
    const nasApp = await buildApp(cfg, {
      dailyMetricStore: memStore,
      nas: { reader: fakeNasReader, status: null },
      reportSchedule: false,
    });
    try {
      const token = await sign({ sub: '1', emp: 'S112009', name: '王網管' });
      const headers = { 'x-internal-token': token };
      const st = await nasApp.inject({ method: 'GET', url: '/v1/reports/rollups/status', headers });
      assert.equal(st.statusCode, 200);
      assert.ok((st.json().sources as string[]).includes('nas'));

      const bf = await nasApp.inject({
        method: 'POST',
        url: '/v1/reports/rollups/backfill',
        headers,
        payload: { from: '2026-12-15', to: '2026-12-15', sources: ['nas'] },
      });
      assert.equal(bf.statusCode, 202);
      assert.ok(bf.json().jobId);
    } finally {
      await nasApp.close();
      fs.rmSync(nasAppDir, { recursive: true, force: true });
    }
  });
});
