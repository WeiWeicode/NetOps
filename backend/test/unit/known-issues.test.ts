/**
 * P1 微軟已知問題對照單元測試(docs/GEMINI-PROMPT-SMARTIT-KNOWN-ISSUES.md):
 *   - 解析器:公開樣本 HTML、缺欄位、亂格式、JSON 格式、超大回應保護
 *   - KB 抽取與精準對照、跨頁合併
 *   - 快取與斷路器:抓取失敗退回舊快取並標 lastError(不回 5xx)、停用設定
 *   - API:GET /v1/endpoint-known-issues、GET /v1/endpoint-winupdate-summary、GET /v1/endpoints?knownIssue=...
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  extractKbs,
  matchKnownIssuesByKbs,
  mergeKnownIssues,
  parseKnownIssueDocument,
  parseReleaseHealthHtml,
} from '../../src/modules/endpoints/known-issues.js';
import { createKnownIssuesProvider, readLimitedText } from '../../src/infra/ms-release-health.js';
import type { SmartItComputerRow, SmartItEndpointSnapshot, SmartItEndpointSource } from '../../src/infra/mssql/smartit-endpoints.js';
import { createTestApp } from '../helpers.js';

const FIXTURE_HTML = fs.readFileSync(path.resolve('test/fixtures/ms-release-health-sample.html'), 'utf8');
const SAMPLE_URL = 'https://learn.microsoft.com/en-us/windows/release-health/status-windows-11-24h2';

describe('P1 微軟已知問題純函式解析與 KB 對照', () => {
  it('解析公開樣本 HTML:正確抽取標題、狀態、起源 KB、修補 KB、略過壞列並計數', () => {
    const res = parseReleaseHealthHtml(FIXTURE_HTML, SAMPLE_URL);
    assert.equal(res.issues.length, 2);
    assert.equal(res.skipped, 2, '空標題列與欄位不足列應略過並計數');

    const [first, second] = res.issues;
    assert.equal(first!.id, 'ms-5112msg');
    assert.equal(first!.status, 'confirmed');
    assert.deepEqual(first!.kbs, ['KB5132061']);
    assert.deepEqual(first!.resolvedByKbs, []);
    assert.deepEqual(first!.affectedVersions, ['Windows 11 24H2']);
    assert.equal(first!.lastUpdated, '2026-12-02');
    assert.equal(first!.sourceUrl, `${SAMPLE_URL}#5112msgdesc`);

    assert.equal(second!.id, 'ms-4984msg');
    assert.equal(second!.status, 'resolved');
    assert.deepEqual(second!.kbs, ['KB5124008']);
    assert.deepEqual(second!.resolvedByKbs, ['KB5132061']);
  });

  it('防禦解析:亂格式、空字串、缺欄位 JSON 不拋例外', () => {
    assert.deepEqual(parseReleaseHealthHtml('', SAMPLE_URL), { issues: [], skipped: 0 });
    assert.deepEqual(parseReleaseHealthHtml('<html><body><table><tr><td>hello</td></tr></table></body></html>', SAMPLE_URL), { issues: [], skipped: 0 });

    const badJson = parseKnownIssueDocument('{not-json', 'application/json', 'https://example.test/ki.json');
    assert.equal(badJson.issues.length, 0);
    assert.equal(badJson.skipped, 1);

    const goodJson = parseKnownIssueDocument(
      JSON.stringify({
        issues: [
          { id: 'j-1', title: 'Safeguard hold on KB5199999', status: 'Paused', kbs: ['kb5199999'], affectedVersions: ['Windows 11 25H2'] },
          { id: 'bad-no-title' },
        ],
      }),
      'application/json',
      'https://example.test/ki.json',
    );
    assert.equal(goodJson.issues.length, 1);
    assert.equal(goodJson.skipped, 1);
    assert.equal(goodJson.issues[0]!.status, 'paused');
    assert.deepEqual(goodJson.issues[0]!.kbs, ['KB5199999']);
  });

  it('KB 抽取、跨頁合併與精準 KB 比對', () => {
    assert.deepEqual(extractKbs('Security Update (kb5132061) and KB5132061 / KB5124008 / KB123'), ['KB5132061', 'KB5124008']);
    const p24 = parseReleaseHealthHtml(FIXTURE_HTML, SAMPLE_URL).issues;
    const p25 = parseReleaseHealthHtml(FIXTURE_HTML, 'https://learn.microsoft.com/en-us/windows/release-health/status-windows-11-25h2').issues;
    const merged = mergeKnownIssues([p24, p25]);
    assert.equal(merged.length, 2);
    const m5112 = merged.find((x) => x.id === 'ms-5112msg');
    assert.deepEqual(m5112?.affectedVersions, ['Windows 11 24H2', 'Windows 11 25H2']);

    const hits = matchKnownIssuesByKbs(new Set(['KB5132061']), merged);
    // 僅比對起源 KB(KB5132061 是 ms-5112msg 的起源 KB,不是 ms-4984msg 的起源 KB)
    assert.deepEqual(hits.map((x) => x.id), ['ms-5112msg']);
  });

  it('超大回應防護:超過 maxBytes 立即拒絕', async () => {
    const big = new Response('A'.repeat(2048), { headers: { 'content-type': 'text/html' } });
    await assert.rejects(() => readLimitedText(big, 512), /超過上限/);
    const ok = new Response('hello', { headers: { 'content-type': 'text/html' } });
    assert.equal(await readLimitedText(ok, 512), 'hello');
  });
});

describe('P1 抓取快取與端點 API 整合', () => {
  it('抓取成功寫入 store;後續抓取失敗保留舊快取並標 lastError(不回 5xx);API 篩選 knownIssue', async () => {
    let shouldFail = false;
    let clock = Date.parse('2026-12-08T02:00:00Z');
    const mockFetch: typeof fetch = async () => {
      if (shouldFail) throw new Error('ECONNRESET');
      return new Response(FIXTURE_HTML, { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } });
    };

    const computer = (over: Partial<SmartItComputerRow>): SmartItComputerRow => ({
      serial: 'id-1',
      computerName: 'PC-01',
      userId: 'S112009',
      lastUserId: 'S112009',
      ip: '10.1.1.1',
      mac: null,
      domain: 'gsmc.com.tw',
      os: 'Windows 11 Pro',
      osDisplayVersion: '25H2',
      osBuild: '26200.9974',
      cpu: 'Intel',
      cpuCores: 4,
      memoryMb: 16384,
      diskMb: 500000,
      diskFreeMb: 200000,
      manufacturer: 'ASUS',
      model: 'B1403',
      serialNumber: 'SN1',
      lastBoot: '20261207083438000',
      auditDate: '20261201120000',
      firstSeen: '20241118092916',
      agentVersion: '10.1(10.1.26.0508_20260720)',
      policyName: 'default',
      policyApplySwitch: 'Y',
      agentOnline: 'Y',
      agentLastCheck: '20261208081532',
      ...over,
    });

    const snap: SmartItEndpointSnapshot = {
      computers: [
        computer({ serial: 'k1', computerName: 'HIT-HOTFIX' }),
        computer({ serial: 'k2', computerName: 'HIT-LOG' }),
        computer({ serial: 'k3', computerName: 'CLEAN-PC' }),
      ],
      lastHotfix: new Map([
        ['k1', '20261125'],
        ['k2', '20261125'],
        ['k3', '20261125'],
      ]),
      installedHotfixes: new Map([
        ['k1', ['Security Update (KB5132061)']],
        ['k3', ['Security Update (KB5999999)']],
      ]),
      logs: [
        { serial: 'k2', type: 1, result: 'Failed', title: '2026-11 安全性修補程式 (KB5132061)', installDate: '2026/12/01 01:00:00' },
      ],
      people: [],
    };
    const epSource: SmartItEndpointSource = {
      async snapshot() {
        return snap;
      },
      async detail() {
        return { disks: [], hotfixes: [], logs: [] };
      },
    };

    let memCache: unknown = null;
    const fakeStore = {
      readKnownIssues: <T>() => memCache as T | null,
      saveKnownIssues: <T>(data: T) => {
        memCache = data;
      },
    };

    const provider = createKnownIssuesProvider({
      config: { enabled: true, urls: [SAMPLE_URL], intervalMs: 3600_000, timeoutMs: 5000, maxBytes: 500_000 },
      store: fakeStore,
      fetchFn: mockFetch,
      now: () => clock,
    });

    // 尚未抓取 → empty
    assert.equal(provider.getSnapshot().state, 'empty');

    // 首次抓取成功 → ready 並落盤
    await provider.refresh();
    assert.equal(provider.getSnapshot().state, 'ready');
    assert.ok(memCache !== null);

    const t = await createTestApp({ endpoints: { source: epSource, knownIssues: provider, now: () => clock, cooldownMs: 0 } });
    try {
      const sum = (await t.call({ url: '/v1/endpoint-winupdate-summary' })).json();
      assert.equal(sum.knownIssues.state, 'ready');
      assert.equal(sum.knownIssues.matchedPcs, 2);
      const hit5112 = sum.knownIssues.items.find((x: { id: string }) => x.id === 'ms-5112msg');
      assert.equal(hit5112.affectedPcs, 2);
      assert.deepEqual(hit5112.affectedComputers, ['HIT-HOTFIX', 'HIT-LOG']);
      assert.ok(sum.knownIssues.byKb.KB5132061?.length === 1);

      // 既有狀態數字不變
      assert.deepEqual(sum.byStatus, { eol: 0, expiring: 0, behind: 0, ok: 3, unknown: 0 });

      // 專用路由 GET /v1/endpoint-known-issues
      const kiRes = await t.call({ url: '/v1/endpoint-known-issues' });
      assert.equal(kiRes.statusCode, 200);
      assert.equal(kiRes.json().matchedPcs, 2);

      // knownIssue 篩選清單
      const filtered = (await t.call({ url: '/v1/endpoints?knownIssue=ms-5112msg' })).json();
      assert.deepEqual(filtered.items.map((x: { id: string }) => x.id).sort(), ['k1', 'k2']);

      // 後續抓取失敗:保留舊快取並標 lastError,API 依然 200(不回 5xx)
      shouldFail = true;
      clock += 60_000;
      await provider.refresh();
      const degraded = (await t.call({ url: '/v1/endpoint-known-issues' })).json();
      assert.equal(degraded.state, 'error');
      assert.ok(degraded.lastError);
      assert.equal(degraded.items.length, 2, '抓取失敗應保留舊快取');
      assert.equal(degraded.matchedPcs, 2);
    } finally {
      await t.close();
    }

    // 停用設定
    const disabledProvider = createKnownIssuesProvider({
      config: { enabled: false, urls: [], intervalMs: 3600_000, timeoutMs: 5000, maxBytes: 500_000 },
    });
    assert.equal(disabledProvider.getSnapshot().state, 'disabled');
  });
});
