/**
 * KB-1a 單元測試(docs/WINUPDATE-KB-PLAN.md §3、§5;docs/DATABASE.md §6):
 *   1. Migration SQL Server 2012 相容性、schema 邊界、冪等保護、kb_status_history DENY UPDATE/DELETE
 *   2. MSRC CVRF v3.0 解析器與跨月合併(正常 fixture、取代反推、缺欄位 / 格式異常、safeMsUrl 白名單)
 *   3. MSRC Provider 快取與容錯(連不到、逾時、格式錯誤、超大回應、非微軟重導拒絕、部分月份失敗沿用舊快取、不回 5xx)
 *   4. KbCatalogDbStore 具名函式(SQL 2012 檢查、樂觀鎖 409、404、auto status 冪等、history 僅 INSERT)
 *   5. Config 驗證(NETOPS_KB_CATALOG_*)
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { AppError } from '../../src/errors.js';
import { loadEndpointsConfig } from '../../src/config.js';
import {
  createKbCatalogDbStore,
  findMigrationBoundaryViolations,
  findSql2012Violations,
  stripSqlCommentsAndStrings,
  type NetOpsDbClient,
} from '../../src/infra/db/index.js';
import {
  classifyFetchError,
  classifyMsrcKb,
  createMsrcCatalogProvider,
  DEFAULT_MSRC_BASE_URL,
  DEFAULT_MSRC_MAX_BYTES,
  DEFAULT_MSRC_TIMEOUT_MS,
  mergeMsrcItems,
  normalizeMsrcKbId,
  parseMsrcCvrfDocument,
  parseSupercedence,
  selectRecentMsrcReleases,
  validateMsrcCache,
  type MsrcCatalogConfig,
} from '../../src/infra/ms-update-catalog.js';
import { createEndpointMarkStore } from '../../src/infra/store/endpoints.js';

const FIXTURE_JSON = fs.readFileSync(path.resolve('test/fixtures/msrc-cvrf-sample.json'), 'utf8');

const UPDATES_FIXTURE = JSON.stringify({
  value: [
    {
      ID: '2026-Dec',
      CurrentReleaseDate: '2026-12-08T08:00:00Z',
      CvrfUrl: 'https://api.msrc.microsoft.com/cvrf/v3.0/cvrf/2026-Dec',
    },
    {
      ID: '2026-Nov',
      CurrentReleaseDate: '2026-11-10T08:00:00Z',
      CvrfUrl: 'https://api.msrc.microsoft.com/cvrf/v3.0/cvrf/2026-Nov',
    },
    {
      ID: '2026-Oct',
      CurrentReleaseDate: '2026-10-13T08:00:00Z',
      CvrfUrl: 'https://api.msrc.microsoft.com/cvrf/v3.0/cvrf/2026-Oct',
    },
    {
      ID: '2026-Sep',
      CurrentReleaseDate: '2026-09-08T08:00:00Z',
      CvrfUrl: 'https://api.msrc.microsoft.com/cvrf/v3.0/cvrf/2026-Sep',
    },
    {
      ID: '2026-Aug',
      CurrentReleaseDate: '2026-08-11T08:00:00Z',
      CvrfUrl: 'https://api.msrc.microsoft.com/cvrf/v3.0/cvrf/2026-Aug',
    },
  ],
});

const NOV_FIXTURE = JSON.stringify({
  DocumentTracking: {
    Identification: { ID: { Value: '2026-Nov' } },
    InitialReleaseDate: '2026-11-10T08:00:00Z',
  },
  ProductTree: {
    FullProductName: [{ ProductID: 'P-W11-24H2', Value: 'Windows 11 Version 24H2 for x64-based Systems' }],
  },
  Vulnerability: [
    {
      CVE: 'CVE-2026-80001',
      Title: { Value: 'Previous Month Kernel Fix' },
      Threats: [{ Type: 3, Description: { Value: 'Important' }, ProductID: ['P-W11-24H2'] }],
      Remediations: [
        {
          Type: 2,
          SubType: 'Security Update',
          Description: { Value: '5132061' },
          URL: 'https://catalog.update.microsoft.com/v7/site/Search.aspx?q=KB5132061',
          ProductID: ['P-W11-24H2'],
        },
      ],
    },
  ],
});

function baseConfig(over: Partial<MsrcCatalogConfig> = {}): MsrcCatalogConfig {
  return {
    enabled: true,
    baseUrl: DEFAULT_MSRC_BASE_URL,
    months: 4,
    intervalMs: 86_400_000,
    timeoutMs: 5000,
    maxBytes: 1024 * 1024,
    cooldownSec: 600,
    ...over,
  };
}

describe('KB-1a Migration SQL Server 2012 與防竄改檢查', () => {
  it('kb1-winupdate-catalog migration 符合 2012 語法、只含 netops.、冪等保護且 kb_status_history 設 DENY UPDATE/DELETE', () => {
    const dir = path.resolve(process.cwd(), 'db/migrations');
    const folder = fs.readdirSync(dir).find((f) => f.includes('kb1-winupdate-catalog'));
    assert.ok(folder, '應存在 kb1-winupdate-catalog migration 資料夾');
    const sqlText = fs.readFileSync(path.join(dir, folder, 'migration.sql'), 'utf8');

    assert.deepEqual(findSql2012Violations(sqlText), []);
    assert.deepEqual(findMigrationBoundaryViolations(sqlText), []);

    for (const tbl of ['kb_item', 'kb_status', 'kb_status_history']) {
      assert.match(sqlText, new RegExp(`IF OBJECT_ID\\(N'\\[netops\\]\\.\\[${tbl}\\]', N'U'\\) IS NULL`), `缺少 ${tbl} 冪等保護`);
    }
    // 確認實際 SQL(排除註解)沒有建不屬於這次範圍的表(WSUS / 派送)
    const stripped = stripSqlCommentsAndStrings(sqlText);
    for (const excluded of ['kb_endpoint_state', 'kb_rollout', 'ad_agent_job']) {
      assert.equal(stripped.includes(excluded), false, `本次不應建立 ${excluded}`);
    }
    assert.match(sqlText, /IF DATABASE_PRINCIPAL_ID\(N'netops_app_role'\) IS NULL/);
    assert.match(sqlText, /DENY UPDATE, DELETE ON OBJECT::\[netops\]\.\[kb_status_history\] TO \[netops_app_role\]/);
  });
});

describe('KB-1a MSRC CVRF v3.0 解析與合併(純函式)', () => {
  it('normalizeMsrcKbId 標準化純數字與大小寫 KB,拒絕無效字串', () => {
    assert.equal(normalizeMsrcKbId('5135566'), 'KB5135566');
    assert.equal(normalizeMsrcKbId('kb5135566'), 'KB5135566');
    assert.equal(normalizeMsrcKbId('Security Update (KB5135510)'), 'KB5135510');
    assert.equal(normalizeMsrcKbId('12345'), null);
    assert.equal(normalizeMsrcKbId('Release Notes'), null);
  });

  it('selectRecentMsrcReleases 依月份新到舊選出指定月數', () => {
    const list = selectRecentMsrcReleases(UPDATES_FIXTURE, DEFAULT_MSRC_BASE_URL, 4);
    assert.deepEqual(
      list.map((x) => x.id),
      ['2026-Dec', '2026-Nov', '2026-Oct', '2026-Sep'],
    );
    assert.throws(() => selectRecentMsrcReleases('{bad', DEFAULT_MSRC_BASE_URL, 4), /JSON/);
    assert.throws(() => selectRecentMsrcReleases('{}', DEFAULT_MSRC_BASE_URL, 4), /value/);
  });

  it('parseSupercedence 解析分號 / 逗號 / 空白多值並去重與排除自身(!315 M1)', () => {
    assert.deepEqual(parseSupercedence('5034763; 5034441'), ['KB5034763', 'KB5034441']);
    assert.deepEqual(parseSupercedence('KB5034763,KB5034441'), ['KB5034763', 'KB5034441']);
    assert.deepEqual(parseSupercedence('  5034763 ;  kb5034763 , 5034441  ', 'KB5034441'), ['KB5034763']);
    assert.deepEqual(parseSupercedence(''), []);
    assert.deepEqual(parseSupercedence(null), []);
  });

  it('parseMsrcCvrfDocument 正確解析 CVE、嚴重度、產品樹(含巢狀 Branch)、多值取代關係與 .NET on Windows 分類(!315 M1/M2)', () => {
    const res = parseMsrcCvrfDocument(FIXTURE_JSON, '2026-Dec');
    assert.equal(res.releaseId, '2026-Dec');
    assert.equal(res.publishedAt, '2026-12-08');
    assert.equal(res.skipped, 1, '非物件漏洞項目應略過並計數');
    assert.equal(res.items.length, 5);

    const w11 = res.items.find((x) => x.kb === 'KB5135566');
    assert.ok(w11);
    assert.equal(w11.category, 'os-quality');
    assert.equal(w11.isLcu, true);
    assert.equal(w11.cveCount, 2);
    assert.equal(w11.maxSeverity, 'critical');
    assert.deepEqual(w11.supersedes, ['KB5131001', 'KB5132061']);
    assert.deepEqual(w11.products, [
      'Windows 11 Version 24H2 for x64-based Systems',
      'Windows 11 Version 25H2 for x64-based Systems',
    ]);
    assert.equal(w11.infoUrl, 'https://catalog.update.microsoft.com/v7/site/Search.aspx?q=KB5135566');

    const dotnet = res.items.find((x) => x.kb === 'KB5135243');
    assert.ok(dotnet);
    assert.equal(dotnet.category, 'dotnet');
    assert.equal(dotnet.isLcu, false);
    assert.equal(dotnet.maxSeverity, 'moderate');

    // !315 M2: "Microsoft .NET Framework 3.5 and 4.8.1 on Windows 11 Version 22H2..." 必須歸為 dotnet 且 isLcu = false
    const dotnetOnWin = res.items.find((x) => x.kb === 'KB5135299');
    assert.ok(dotnetOnWin);
    assert.equal(dotnetOnWin.category, 'dotnet');
    assert.equal(dotnetOnWin.isLcu, false);
  });

  it('mergeMsrcItems 合併跨月資料並反推 supersededBy', () => {
    const dec = parseMsrcCvrfDocument(FIXTURE_JSON, '2026-Dec').items;
    const nov = parseMsrcCvrfDocument(NOV_FIXTURE, '2026-Nov').items;
    const merged = mergeMsrcItems([dec, nov]);
    const oldKb = merged.find((x) => x.kb === 'KB5132061');
    assert.ok(oldKb);
    assert.deepEqual(oldKb.supersededBy, ['KB5135566']);
  });

  it('B1: 同一 KB 出現在 9 月與 12 月 CVRF 時,publishedAt / releaseId / title 取最早的 9 月並合併 CVE 與產品', () => {
    const sepDoc = JSON.stringify({
      DocumentTracking: {
        Identification: { ID: { Value: '2026-Sep' } },
        InitialReleaseDate: '2026-09-08T08:00:00Z',
      },
      ProductTree: {
        FullProductName: [{ ProductID: 'P-W11-24H2', Value: 'Windows 11 Version 24H2 for x64-based Systems' }],
      },
      Vulnerability: [
        {
          CVE: 'CVE-2026-70001',
          Title: { Value: 'Sep Kernel Fix' },
          Threats: [{ Type: 3, Description: { Value: 'Important' }, ProductID: ['P-W11-24H2'] }],
          Remediations: [
            {
              Type: 2,
              SubType: 'Security Update',
              Description: { Value: '5122876' },
              ProductID: ['P-W11-24H2'],
            },
          ],
        },
      ],
    });
    const decDoc = JSON.stringify({
      DocumentTracking: {
        Identification: { ID: { Value: '2026-Dec' } },
        InitialReleaseDate: '2026-12-08T08:00:00Z',
      },
      ProductTree: {
        FullProductName: [
          { ProductID: 'P-W11-24H2', Value: 'Windows 11 Version 24H2 for x64-based Systems' },
          { ProductID: 'P-W11-25H2', Value: 'Windows 11 Version 25H2 for x64-based Systems' },
        ],
      },
      Vulnerability: [
        {
          CVE: 'CVE-2026-99001',
          Title: { Value: 'Dec Re-referenced CVE' },
          Threats: [{ Type: 3, Description: { Value: 'Critical' }, ProductID: ['P-W11-25H2'] }],
          Remediations: [
            {
              Type: 2,
              SubType: 'Security Update',
              Description: { Value: '5122876' },
              ProductID: ['P-W11-25H2'],
            },
          ],
        },
      ],
    });

    const sepItems = parseMsrcCvrfDocument(sepDoc, '2026-Sep').items;
    const decItems = parseMsrcCvrfDocument(decDoc, '2026-Dec').items;

    // 不論 [dec, sep] 或 [sep, dec] 順序,皆取 9 月
    for (const merged of [mergeMsrcItems([decItems, sepItems]), mergeMsrcItems([sepItems, decItems])]) {
      const kb = merged.find((x) => x.kb === 'KB5122876');
      assert.ok(kb);
      assert.equal(kb.publishedAt, '2026-09-08');
      assert.equal(kb.releaseId, '2026-Sep');
      assert.match(kb.title, /^2026-Sep\b/);
      assert.equal(kb.cveCount, 2);
      assert.equal(kb.maxSeverity, 'critical');
      assert.deepEqual(kb.products, [
        'Windows 11 Version 24H2 for x64-based Systems',
        'Windows 11 Version 25H2 for x64-based Systems',
      ]);
    }
  });

  it('B5: classifyMsrcKb 與 parseMsrcCvrfDocument 將 Security Hotpatch Update 歸為 hotpatch 且非 LCU', () => {
    const res = classifyMsrcKb(['Windows 11 Version 24H2 for x64-based Systems'], ['Security Hotpatch Update']);
    assert.deepEqual(res, { category: 'hotpatch', isLcu: false });

    const hotpatchDoc = JSON.stringify({
      DocumentTracking: {
        Identification: { ID: { Value: '2026-Dec' } },
        InitialReleaseDate: '2026-12-08T08:00:00Z',
      },
      ProductTree: {
        FullProductName: [{ ProductID: 'P-W11-24H2', Value: 'Windows 11 Version 24H2 for x64-based Systems' }],
      },
      Vulnerability: [
        {
          CVE: 'CVE-2026-95001',
          Title: { Value: 'Hotpatch Fix' },
          Threats: [{ Type: 3, Description: { Value: 'Important' }, ProductID: ['P-W11-24H2'] }],
          Remediations: [
            {
              Type: 2,
              SubType: 'Security Hotpatch Update',
              Description: { Value: '5143587' },
              ProductID: ['P-W11-24H2'],
            },
          ],
        },
      ],
    });
    const parsed = parseMsrcCvrfDocument(hotpatchDoc, '2026-Dec');
    const hp = parsed.items.find((x) => x.kb === 'KB5143587');
    assert.ok(hp);
    assert.equal(hp.category, 'hotpatch');
    assert.equal(hp.isLcu, false);
    assert.match(hp.title, /Hotpatch/);
  });

  it('防禦解析:格式錯誤與空字串不拋例外', () => {
    const bad = parseMsrcCvrfDocument('not json', '2026-Dec');
    assert.equal(bad.items.length, 0);
    assert.equal(bad.skipped, 1);
    const emptyObj = parseMsrcCvrfDocument('{}', '2026-Dec');
    assert.equal(emptyObj.items.length, 0);
    assert.equal(emptyObj.skipped, 1);
  });
});

describe('KB-1a MSRC Provider 抓取、快取與容錯(不回 5xx)', () => {
  it('成功抓取多個月份、寫入 store 快取;後續連不到時沿用舊快取並標 lastError 與資料日期', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'netops-msrc-'));
    try {
      const store = createEndpointMarkStore(dir);
      let failNetwork = false;
      let t = Date.parse('2026-12-14T02:00:00Z');
      const fetchFn: typeof fetch = async (input) => {
        if (failNetwork) {
          const err = new Error('network down') as Error & { cause: { code: string } };
          err.cause = { code: 'ECONNREFUSED' };
          throw err;
        }
        const url = String(input);
        if (url.endsWith('/updates')) {
          return new Response(UPDATES_FIXTURE, { status: 200, headers: { 'content-type': 'application/json' } });
        }
        if (url.endsWith('/2026-Dec')) {
          return new Response(FIXTURE_JSON, { status: 200, headers: { 'content-type': 'application/json' } });
        }
        if (url.endsWith('/2026-Nov')) {
          return new Response(NOV_FIXTURE, { status: 200, headers: { 'content-type': 'application/json' } });
        }
        return new Response('not found', { status: 404 });
      };

      const provider = createMsrcCatalogProvider({
        config: baseConfig({ months: 2 }),
        store,
        fetchFn,
        now: () => t,
      });

      const first = await provider.refresh();
      assert.equal(first.state, 'ready');
      assert.equal(first.releasesOk, 2);
      assert.equal(first.fetchedAt, '2026-12-14T02:00:00.000Z');
      assert.equal(first.lastError, null);
      assert.equal(first.items.length, 6);

      // 驗證重啟後可從 store 讀回快取
      const reloaded = createMsrcCatalogProvider({ config: baseConfig({ months: 2 }), store, fetchFn });
      assert.equal(reloaded.getSnapshot().state, 'ready');
      assert.equal(reloaded.getSnapshot().items.length, 6);

      // 模擬網路中斷:沿用上一次資料與資料日期,對外只顯示固定分類(不外洩 ECONNREFUSED;!315 S1)
      const logs: { level: string; msg: string; meta?: Record<string, unknown> }[] = [];
      const loggedProvider = createMsrcCatalogProvider({
        config: baseConfig({ months: 2 }),
        store,
        fetchFn,
        now: () => t,
        onLog: (level, msg, meta) => logs.push({ level, msg, meta }),
      });
      failNetwork = true;
      t += 3600_000;
      const degraded = await loggedProvider.refresh();
      assert.equal(degraded.state, 'error');
      assert.equal(degraded.fetchedAt, '2026-12-14T02:00:00.000Z');
      assert.equal(degraded.items.length, 6);
      assert.match(degraded.lastError ?? '', /連線失敗/);
      assert.equal((degraded.lastError ?? '').includes('ECONNREFUSED'), false, '對外錯誤不應洩漏原始 cause.code');
      assert.ok(logs.some((l) => l.meta?.detail === 'ECONNREFUSED'), '原始 cause.code 只寫進日誌');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('逾時、格式錯誤、超大回應與非微軟重導均安全降級為 error 且不拋例外', async () => {
    // 1. 逾時
    const timeoutProvider = createMsrcCatalogProvider({
      config: baseConfig({ months: 1 }),
      fetchFn: async () => {
        const err = new Error('timeout');
        err.name = 'TimeoutError';
        throw err;
      },
    });
    const s1 = await timeoutProvider.refresh();
    assert.equal(s1.state, 'error');
    assert.match(s1.lastError ?? '', /連線逾時/);

    // 2. 格式錯誤
    const badJsonProvider = createMsrcCatalogProvider({
      config: baseConfig({ months: 1 }),
      fetchFn: async (input) => {
        const url = String(input);
        if (url.endsWith('/updates')) return new Response(UPDATES_FIXTURE, { status: 200 });
        return new Response('{broken-json', { status: 200 });
      },
    });
    const s2 = await badJsonProvider.refresh();
    assert.equal(s2.state, 'error');
    assert.equal(s2.items.length, 0);

    // 3. 超大回應
    const bigProvider = createMsrcCatalogProvider({
      config: baseConfig({ months: 1, maxBytes: 128 }),
      fetchFn: async (input) => {
        const url = String(input);
        if (url.endsWith('/updates')) {
          return new Response(
            JSON.stringify({ value: [{ ID: '2026-Dec', CvrfUrl: 'https://api.msrc.microsoft.com/cvrf/v3.0/cvrf/2026-Dec' }] }),
            { status: 200 },
          );
        }
        return new Response('X'.repeat(512), { status: 200 });
      },
    });
    const s3 = await bigProvider.refresh();
    assert.equal(s3.state, 'error');
    assert.match(s3.lastError ?? '', /超過大小上限/);

    // 4. 非微軟重導拒絕
    const redirectProvider = createMsrcCatalogProvider({
      config: baseConfig({ months: 1 }),
      fetchFn: async () =>
        new Response('', { status: 302, headers: { location: 'https://evil.example.com/payload.json' } }),
    });
    const s4 = await redirectProvider.refresh();
    assert.equal(s4.state, 'error');
    assert.match(s4.lastError ?? '', /非微軟網域重導/);

    // 5. !315 S2: /updates 非 2xx 時應呼叫 res.body.cancel(); B2: 預設 maxBytes = 64 MB、timeout = 45 秒
    let cancelled = false;
    const errStream = new ReadableStream<Uint8Array>({
      cancel() {
        cancelled = true;
      },
    });
    const errProvider = createMsrcCatalogProvider({
      config: baseConfig({ months: 1 }),
      fetchFn: async () => new Response(errStream, { status: 503 }),
    });
    const s5 = await errProvider.refresh();
    assert.equal(s5.state, 'error');
    assert.match(s5.lastError ?? '', /HTTP 503/);
    assert.equal(cancelled, true, '非 2xx 回應應釋放 body stream');
    assert.equal(DEFAULT_MSRC_MAX_BYTES, 64 * 1024 * 1024);
    assert.equal(DEFAULT_MSRC_TIMEOUT_MS, 45_000);
    const defaultCfg = loadEndpointsConfig({});
    assert.equal(defaultCfg.kbCatalog.maxBytes, 64 * 1024 * 1024);
    assert.equal(defaultCfg.kbCatalog.timeoutMs, 45_000);
    assert.equal(classifyFetchError(new Error('internal secret details')).publicLabel, '連線失敗');
  });

  it('B3 / B4: 部分月份失敗時寫入 warn 日誌(含 releaseId 與錯誤類型、不含回應內容),且無舊快取月份明確標示沒有資料', async () => {
    const logs: { level: string; msg: string; meta?: Record<string, unknown> }[] = [];
    let phase = 1;
    const provider = createMsrcCatalogProvider({
      config: baseConfig({ months: 3, maxBytes: 4096 }),
      onLog: (level, msg, meta) => logs.push({ level, msg, meta }),
      fetchFn: async (input) => {
        const url = String(input);
        if (url.endsWith('/updates')) {
          return new Response(UPDATES_FIXTURE, { status: 200 });
        }
        if (url.endsWith('/2026-Dec')) {
          return new Response(FIXTURE_JSON, { status: 200 });
        }
        if (url.endsWith('/2026-Nov')) {
          if (phase === 1) return new Response(NOV_FIXTURE, { status: 200 });
          // 第 2 次抓取時 11 月回 503(有舊快取)
          return new Response('SECRET_UPSTREAM_BODY_DO_NOT_LOG', { status: 503 });
        }
        if (url.endsWith('/2026-Oct')) {
          // 10 月永遠超過大小上限(從未有舊快取)
          return new Response('X'.repeat(8192), { status: 200 });
        }
        return new Response('not found', { status: 404 });
      },
    });

    // 第 1 次:Dec/Nov 成功,Oct 超限且無舊快取
    const snap1 = await provider.refresh();
    assert.equal(snap1.state, 'error');
    assert.equal(snap1.releasesOk, 2);
    assert.equal(snap1.releasesTotal, 3);
    assert.match(snap1.lastError ?? '', /沒有資料：2026-Oct/);
    assert.equal((snap1.lastError ?? '').includes('沿用舊快取'), false, '無舊快取月份不得顯示沿用舊快取');

    const warn1 = logs.find((l) => l.level === 'warn' && l.msg.includes('部分 MSRC 月份抓取失敗'));
    assert.ok(warn1, '部分失敗應記錄 warn 日誌');
    const failed1 = warn1.meta?.failedReleases as { releaseId: string; errorType: string; usedCache: boolean }[];
    assert.equal(failed1.length, 1);
    assert.equal(failed1[0]?.releaseId, '2026-Oct');
    assert.equal(failed1[0]?.errorType, '回應超過大小上限');
    assert.equal(failed1[0]?.usedCache, false);

    // 第 2 次:Dec 成功,Nov 503(有舊快取),Oct 逾時(無舊快取)
    logs.length = 0;
    phase = 2;
    const snap2 = await provider.refresh();
    assert.equal(snap2.releasesOk, 1);
    assert.match(snap2.lastError ?? '', /2026-Nov.*沿用舊快取/);
    assert.match(snap2.lastError ?? '', /沒有資料：2026-Oct/);

    const warn2 = logs.find((l) => l.level === 'warn' && l.msg.includes('部分 MSRC 月份抓取失敗'));
    assert.ok(warn2);
    const failed2 = warn2.meta?.failedReleases as { releaseId: string; errorType: string; usedCache: boolean }[];
    assert.equal(failed2.length, 2);
    assert.ok(failed2.some((f) => f.releaseId === '2026-Nov' && f.errorType === 'HTTP 503' && f.usedCache === true));
    assert.ok(failed2.some((f) => f.releaseId === '2026-Oct' && f.errorType === '回應超過大小上限' && f.usedCache === false));
    assert.equal(JSON.stringify(logs).includes('SECRET_UPSTREAM_BODY_DO_NOT_LOG'), false, '日誌不得包含上游回應內容');
  });

  it('validateMsrcCache 遇損壞結構回 null', () => {
    assert.equal(validateMsrcCache(null), null);
    assert.equal(validateMsrcCache({ items: 'bad' }), null);
    const valid = validateMsrcCache({
      fetchedAt: '2026-12-14T00:00:00Z',
      items: [{ kb: '5135566', title: 'Test', category: 'os-quality', isLcu: true, infoUrl: 'javascript:alert(1)' }],
    });
    assert.ok(valid);
    assert.equal(valid.items.length, 1);
    assert.equal(valid.items[0]!.kb, 'KB5135566');
    assert.equal(valid.items[0]!.infoUrl, null, '非微軟連結應清除');
  });
});

describe('KB-1a KbCatalogDbStore 具名函式驗證(mock DB + SQL 2012 檢查)', () => {
  it('發出的 SQL 皆符合 SQL Server 2012 規範,且 kb_status_history 不含 UPDATE/DELETE', async () => {
    const executedSql: string[] = [];
    const itemsTable = new Map<string, Record<string, unknown>>();
    const statusTable = new Map<string, Record<string, unknown>>();
    const historyRows: Record<string, unknown>[] = [];
    let verSeq = 1;

    const fakeReq = () => {
      const inputs: Record<string, unknown> = {};
      return {
        input(name: string, _type: unknown, val?: unknown) {
          inputs[name] = arguments.length === 2 ? _type : val;
          return this;
        },
        async query(q: string) {
          executedSql.push(q);
          assert.deepEqual(findSql2012Violations(q), [], `SQL 違反 2012 規則:${q}`);
          assert.equal(/\b(?:UPDATE|DELETE)\s+(?:FROM\s+)?\[netops\]\.\[kb_status_history\]/i.test(q), false);

          if (/FROM \[netops\]\.\[kb_item\]/i.test(q) && /WHERE kb = @kb/i.test(q)) {
            const row = itemsTable.get(String(inputs.kb));
            return { recordset: row ? [row] : [], rowsAffected: [row ? 1 : 0] };
          }
          if (/INSERT INTO \[netops\]\.\[kb_item\]/i.test(q)) {
            const kb = String(inputs.kb);
            itemsTable.set(kb, {
              kb,
              title: inputs.title,
              category: inputs.category,
              is_lcu: inputs.isLcu,
              published_at: inputs.publishedAt,
              products: inputs.products,
              supersedes: inputs.supersedes,
              superseded_by: inputs.supersededBy,
              cve_count: inputs.cveCount,
              cves: inputs.cves,
              max_severity: inputs.maxSeverity,
              info_url: inputs.infoUrl,
              source: inputs.source,
              release_id: inputs.releaseId,
              updated_at: inputs.updatedAt,
            });
            return { recordset: [], rowsAffected: [1] };
          }
          if (/UPDATE \[netops\]\.\[kb_item\]/i.test(q)) {
            const kb = String(inputs.kb);
            const cur = itemsTable.get(kb);
            if (!cur) return { recordset: [], rowsAffected: [0] };
            const toDayStr = (v: unknown): string | null => {
              if (v === null || v === undefined) return null;
              if (v instanceof Date) return v.toISOString().slice(0, 10);
              const m = /^(\d{4}-\d{2}-\d{2})/.exec(String(v));
              return m ? m[1]! : null;
            };
            // 驗證 SQL 含有 M1 保護語句(title / published_at / release_id 同條件保留較早月份)
            assert.match(q, /SET\s+title\s*=\s*CASE\s+WHEN\s+published_at\s+IS\s+NOT\s+NULL\s+AND\s+\(@publishedAt\s+IS\s+NULL\s+OR\s+published_at\s*<\s*@publishedAt\)\s+THEN\s+title\s+ELSE\s+@title\s+END/i);
            assert.match(q, /published_at\s*=\s*CASE\s+WHEN\s+published_at\s+IS\s+NOT\s+NULL\s+AND\s+\(@publishedAt\s+IS\s+NULL\s+OR\s+published_at\s*<\s*@publishedAt\)\s+THEN\s+published_at\s+ELSE\s+@publishedAt\s+END/i);
            assert.match(q, /release_id\s*=\s*CASE\s+WHEN\s+published_at\s+IS\s+NOT\s+NULL\s+AND\s+\(@publishedAt\s+IS\s+NULL\s+OR\s+published_at\s*<\s*@publishedAt\)\s+THEN\s+release_id\s+ELSE\s+@releaseId\s+END/i);
            const curDay = toDayStr(cur.published_at);
            const nextDay = toDayStr(inputs.publishedAt);
            // 模擬 SQL Server SET 右側讀取更新前欄位值
            const keepOld = curDay !== null && (nextDay === null || curDay < nextDay);
            itemsTable.set(kb, {
              kb,
              title: keepOld ? cur.title : inputs.title,
              category: inputs.category,
              is_lcu: inputs.isLcu,
              published_at: keepOld ? cur.published_at : inputs.publishedAt,
              products: inputs.products,
              supersedes: inputs.supersedes,
              superseded_by: inputs.supersededBy,
              cve_count: inputs.cveCount,
              cves: inputs.cves,
              max_severity: inputs.maxSeverity,
              info_url: inputs.infoUrl,
              source: inputs.source,
              release_id: keepOld ? cur.release_id : inputs.releaseId,
              updated_at: inputs.updatedAt,
            });
            return { recordset: [], rowsAffected: [1] };
          }
          if (/FROM \[netops\]\.\[kb_status\]/i.test(q) && /WHERE kb = @kb/i.test(q)) {
            const row = statusTable.get(String(inputs.kb));
            return { recordset: row ? [row] : [], rowsAffected: [row ? 1 : 0] };
          }
          if (/INSERT INTO \[netops\]\.\[kb_status\]/i.test(q)) {
            const kb = String(inputs.kb);
            const buf = Buffer.alloc(8);
            buf.writeBigUInt64BE(BigInt(verSeq++));
            statusTable.set(kb, {
              kb,
              status: inputs.status,
              reason: inputs.reason,
              until: inputs.until,
              incident_id: inputs.incidentId,
              updated_at: inputs.updatedAt,
              updated_by_emp: inputs.emp,
              updated_by_name: inputs.name,
              row_ver: buf,
            });
            return { recordset: [], rowsAffected: [1] };
          }
          if (/UPDATE \[netops\]\.\[kb_status\]/i.test(q)) {
            const kb = String(inputs.kb);
            const cur = statusTable.get(kb);
            const expected = inputs.expectedVer as Buffer;
            if (!cur || !Buffer.isBuffer(cur.row_ver) || !cur.row_ver.equals(expected)) {
              return { recordset: [], rowsAffected: [0] };
            }
            const buf = Buffer.alloc(8);
            buf.writeBigUInt64BE(BigInt(verSeq++));
            statusTable.set(kb, {
              kb,
              status: inputs.status,
              reason: inputs.reason,
              until: inputs.until,
              incident_id: inputs.incidentId,
              updated_at: inputs.updatedAt,
              updated_by_emp: inputs.emp,
              updated_by_name: inputs.name,
              row_ver: buf,
            });
            return { recordset: [], rowsAffected: [1] };
          }
          if (/INSERT INTO \[netops\]\.\[kb_status_history\]/i.test(q)) {
            historyRows.push({
              id: historyRows.length + 1,
              kb: inputs.kb,
              from_status: inputs.fromStatus ?? null,
              to_status: inputs.toStatus,
              reason: inputs.reason ?? null,
              until: inputs.until ?? null,
              incident_id: inputs.incidentId ?? null,
              by_emp: inputs.emp,
              by_name: inputs.name,
              at: inputs.at,
              meta: inputs.meta ?? null,
            });
            return { recordset: [], rowsAffected: [1] };
          }
          if (/FROM \[netops\]\.\[kb_status_history\]/i.test(q)) {
            const kb = String(inputs.kb);
            return { recordset: [...historyRows].filter((h) => h.kb === kb).reverse(), rowsAffected: [historyRows.length] };
          }
          return { recordset: [...itemsTable.values()], rowsAffected: [itemsTable.size] };
        },
      };
    };

    // 簡易 Transaction stub(相容 pool.transaction() + tx.request())
    const fakePool = {
      request: fakeReq,
      transaction: () => ({
        async begin() {},
        async commit() {},
        async rollback() {},
        request: fakeReq,
      }),
    };

    // 驗證 config 載入
    const cfg = loadEndpointsConfig({ NETOPS_KB_CATALOG_MONTHS: '4', NETOPS_KB_CATALOG_COOLDOWN_SEC: '600' });
    assert.equal(cfg.kbCatalog.months, 4);
    assert.equal(cfg.kbCatalog.cooldownSec, 600);
    assert.throws(
      () => loadEndpointsConfig({ NETOPS_KB_CATALOG_BASE_URL: 'https://evil.example.com/cvrf' }),
      /NETOPS_KB_CATALOG_BASE_URL/,
    );

    // 測試不經過真 Transaction 的查詢(listItems / getItem / listHistory)
    const client: NetOpsDbClient = {
      withDb: async (fn) => fn(null as never, fakePool as never),
      ping: async () => true,
      close: async () => undefined,
    };
    const store = createKbCatalogDbStore(client);
    itemsTable.set('KB5135566', {
      kb: 'KB5135566',
      title: '2026-Dec 累積安全性更新 KB5135566',
      category: 'os-quality',
      is_lcu: 1,
      published_at: '2026-12-08',
      products: JSON.stringify(['Windows 11 Version 24H2 for x64-based Systems']),
      supersedes: JSON.stringify(['KB5132061']),
      superseded_by: null,
      cve_count: 2,
      cves: JSON.stringify([{ cve: 'CVE-2026-90001', severity: 'critical' }]),
      max_severity: 'critical',
      info_url: 'https://support.microsoft.com/help/5135566',
      source: 'msrc',
      release_id: '2026-Dec',
      updated_at: new Date('2026-12-14T00:00:00Z'),
    });
    const item = await store.getItem('KB5135566');
    assert.ok(item);
    assert.equal(item.isLcu, true);
    assert.equal(item.cveCount, 2);
    assert.deepEqual(item.supersedes, ['KB5132061']);
    const list = await store.listItems();
    assert.equal(list.length, 1);
    const hist = await store.listHistory('KB5135566', 50);
    assert.equal(hist.length, 0);
    await store.appendHistory({
      kb: 'KB5135566',
      fromStatus: 'paused',
      toStatus: 'observing',
      reason: '補寫歷程測試',
      until: null,
      incidentId: 'INC-2026-0001',
      actor: { emp: 'S112009', name: '測試' },
      at: new Date('2026-12-14T00:00:00Z'),
      meta: { createdIncidentId: 'INC-2026-0001' },
    });
    const histAfter = await store.listHistory('KB5135566', 50);
    assert.equal(histAfter.length, 1);
    assert.equal(histAfter[0]?.incidentId, 'INC-2026-0001');

    // M1(MR !319 審查):upsertItems 測試四種情境 + SQL Server 2012 檢查
    // 1) 既有 2026-09-08 / 2026-Sep,再 upsert 2026-12-08 / 2026-Dec → 保留 9 月,其他欄位照舊覆寫
    await store.upsertItems([
      {
        kb: 'KB5122876',
        title: '2026-Sep 累積安全性更新 KB5122876（Windows 11 24H2）',
        category: 'os-quality',
        isLcu: true,
        publishedAt: '2026-09-08',
        products: ['Windows 11 Version 24H2 for x64-based Systems'],
        supersedes: [],
        supersededBy: [],
        cveCount: 616,
        cves: [],
        maxSeverity: 'important',
        infoUrl: null,
        source: 'msrc',
        releaseId: '2026-Sep',
        updatedAt: new Date('2026-12-14T00:00:00Z'),
      },
    ]);
    await store.upsertItems([
      {
        kb: 'KB5122876',
        title: '2026-Dec 累積安全性更新 KB5122876（Windows 11 24H2）',
        category: 'hotpatch',
        isLcu: false,
        publishedAt: '2026-12-08',
        products: ['Windows 11 Version 24H2 for x64-based Systems', 'Windows 11 Version 25H2 for x64-based Systems'],
        supersedes: [],
        supersededBy: [],
        cveCount: 15,
        cves: [{ cve: 'CVE-2026-99001', severity: 'critical' }],
        maxSeverity: 'critical',
        infoUrl: null,
        source: 'msrc+smartit',
        releaseId: '2026-Dec',
        updatedAt: new Date('2027-01-14T00:00:00Z'),
      },
    ]);
    const keptSep = await store.getItem('KB5122876');
    assert.ok(keptSep);
    assert.equal(keptSep.publishedAt, '2026-09-08');
    assert.equal(keptSep.releaseId, '2026-Sep');
    assert.match(keptSep.title, /^2026-Sep\b/);
    assert.equal(keptSep.category, 'hotpatch', 'category 應照舊覆寫(B5)');
    assert.equal(keptSep.isLcu, false, 'is_lcu 應照舊覆寫(B5)');
    assert.equal(keptSep.products.length, 2, 'products 應照舊覆寫');
    assert.equal(keptSep.cves.length, 1, 'cves 應照舊覆寫');

    // 2) 既有 2026-12-08 / 2026-Dec(舊錯誤資料),再 upsert 2026-09-08 / 2026-Sep → 改正為 9 月
    await store.upsertItems([
      {
        kb: 'KB5122871',
        title: '2026-Dec 累積安全性更新 KB5122871（舊錯誤）',
        category: 'os-quality',
        isLcu: true,
        publishedAt: '2026-12-08',
        products: ['Windows 11 Version 24H2 for x64-based Systems'],
        supersedes: [],
        supersededBy: [],
        cveCount: 15,
        cves: [],
        maxSeverity: 'important',
        infoUrl: null,
        source: 'msrc',
        releaseId: '2026-Dec',
        updatedAt: new Date('2026-12-13T00:00:00Z'),
      },
    ]);
    await store.upsertItems([
      {
        kb: 'KB5122871',
        title: '2026-Sep 累積安全性更新 KB5122871（Windows 11 24H2）',
        category: 'os-quality',
        isLcu: true,
        publishedAt: '2026-09-08',
        products: ['Windows 11 Version 24H2 for x64-based Systems'],
        supersedes: [],
        supersededBy: [],
        cveCount: 679,
        cves: [],
        maxSeverity: 'critical',
        infoUrl: null,
        source: 'msrc',
        releaseId: '2026-Sep',
        updatedAt: new Date('2026-12-14T00:00:00Z'),
      },
    ]);
    const fixedSep = await store.getItem('KB5122871');
    assert.ok(fixedSep);
    assert.equal(fixedSep.publishedAt, '2026-09-08');
    assert.equal(fixedSep.releaseId, '2026-Sep');
    assert.match(fixedSep.title, /^2026-Sep\b/);

    // 3) 既有 published_at 為 NULL(例如先由 SmartIT 寫入),再 upsert 2026-09-08 → 採用新值
    await store.upsertItems([
      {
        kb: 'KB5129999',
        title: 'KB5129999',
        category: 'other',
        isLcu: false,
        publishedAt: null,
        products: [],
        supersedes: [],
        supersededBy: [],
        cveCount: 0,
        cves: [],
        maxSeverity: null,
        infoUrl: null,
        source: 'smartit',
        releaseId: null,
        updatedAt: new Date('2026-12-13T00:00:00Z'),
      },
    ]);
    await store.upsertItems([
      {
        kb: 'KB5129999',
        title: '2026-Sep 累積安全性更新 KB5129999（Windows 11 24H2）',
        category: 'os-quality',
        isLcu: true,
        publishedAt: '2026-09-08',
        products: ['Windows 11 Version 24H2 for x64-based Systems'],
        supersedes: [],
        supersededBy: [],
        cveCount: 5,
        cves: [],
        maxSeverity: 'important',
        infoUrl: null,
        source: 'msrc+smartit',
        releaseId: '2026-Sep',
        updatedAt: new Date('2026-12-14T00:00:00Z'),
      },
    ]);
    const filledFromNull = await store.getItem('KB5129999');
    assert.ok(filledFromNull);
    assert.equal(filledFromNull.publishedAt, '2026-09-08');
    assert.equal(filledFromNull.releaseId, '2026-Sep');
    assert.match(filledFromNull.title, /^2026-Sep\b/);

    assert.ok(executedSql.some((q) => /UPDATE \[netops\]\.\[kb_item\]/i.test(q)));
    assert.ok(AppError);
  });
});
