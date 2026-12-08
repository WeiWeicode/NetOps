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
  safeMsUrl,
} from '../../src/modules/endpoints/known-issues.js';
import { createKnownIssuesProvider, readLimitedText, validateKnownIssuesCache } from '../../src/infra/ms-release-health.js';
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

  it('超大回應防護:超過 maxBytes 立即拒絕(含多 chunk 串流 cancel)', async () => {
    const big = new Response('A'.repeat(2048), { headers: { 'content-type': 'text/html' } });
    await assert.rejects(() => readLimitedText(big, 512), /超過上限/);
    let cancelled = false;
    const multiChunk = new ReadableStream<Uint8Array>({
      pull(ctrl) {
        ctrl.enqueue(new Uint8Array(300));
      },
      cancel() {
        cancelled = true;
      },
    });
    await assert.rejects(() => readLimitedText(new Response(multiChunk), 512), /超過上限/);
    assert.equal(cancelled, true);
    const ok = new Response('hello', { headers: { 'content-type': 'text/html' } });
    assert.equal(await readLimitedText(ok, 512), 'hello');
  });

  it('M3 safeMsUrl 白名單與 L 實體解碼順序(&amp; 最後解、&#x..;)', () => {
    assert.equal(safeMsUrl('https://learn.microsoft.com/en-us/windows/release-health/status-windows-11-24h2#5112msgdesc'), 'https://learn.microsoft.com/en-us/windows/release-health/status-windows-11-24h2#5112msgdesc');
    assert.equal(safeMsUrl('https://microsoft.com/test'), 'https://microsoft.com/test');
    assert.equal(safeMsUrl('http://learn.microsoft.com/en-us'), null, '不接受 http:');
    assert.equal(safeMsUrl('https://evilmicrosoft.com/a'), null, '不接受偽造網域');
    assert.equal(safeMsUrl('https://microsoft.com.evil.com/a'), null);
    assert.equal(safeMsUrl('javascript:alert(1)'), null);
    assert.equal(safeMsUrl(''), null);

    // JSON 帶入非微軟網址 → sourceUrl 存 null
    const jsonRes = parseKnownIssueDocument(
      JSON.stringify({ issues: [{ id: 'x1', title: 'Test', kbs: ['KB5132061'], sourceUrl: 'javascript:alert(1)' }] }),
      'application/json',
      'https://example.test/ki.json',
    );
    assert.equal(jsonRes.issues[0]?.sourceUrl, null);

    // 實體解碼:&amp;lt; 不得二次解成 <;支援 &#x27;
    const htmlWithEnt = `<table><thead><tr><th>Summary</th><th>Originating update</th><th>Status</th><th>Last updated</th></tr></thead><tbody>
      <tr><td><div id="99msg"></div><a href="#99msgdesc"><b>Error &amp;lt;tag&amp;gt; &#x27;quoted&#x27;</b></a></td><td>KB5132061</td><td>Confirmed</td><td>2026-12-01</td></tr>
    </tbody></table>`;
    const parsedEnt = parseReleaseHealthHtml(htmlWithEnt, SAMPLE_URL);
    assert.equal(parsedEnt.issues[0]?.title, "Error &lt;tag&gt; 'quoted'");
  });
});

describe('P1 M1 部分失敗保留該來源快取、M2 壞快取檔保護、M4 Redirect 限制', () => {
  it('M1: 兩頁中有 1 頁失敗時，失敗那頁沿用舊快取記錄，受影響台數不歸零', async () => {
    const urlA = 'https://learn.microsoft.com/en-us/windows/release-health/status-windows-11-24h2';
    const urlB = 'https://learn.microsoft.com/en-us/windows/release-health/status-windows-10-22h2';
    const htmlB = `<table><thead><tr><th>Summary</th><th>Originating update</th><th>Status</th><th>Last updated</th></tr></thead><tbody>
      <tr><td><div id="8888msg"></div><a href="#8888msgdesc"><b>Win10 Issue B</b></a></td><td>KB5099999</td><td>Confirmed</td><td>2026-12-01</td></tr>
    </tbody></table>`;
    let failB = false;
    const provider = createKnownIssuesProvider({
      config: { enabled: true, urls: [urlA, urlB], intervalMs: 3600_000, timeoutMs: 5000, maxBytes: 500_000 },
      fetchFn: async (u) => {
        if (String(u) === urlB) {
          if (failB) throw new Error('ETIMEDOUT');
          return new Response(htmlB, { status: 200, headers: { 'content-type': 'text/html' } });
        }
        return new Response(FIXTURE_HTML, { status: 200, headers: { 'content-type': 'text/html' } });
      },
    });
    await provider.refresh();
    assert.equal(provider.getSnapshot().issues.length, 3);
    assert.ok(provider.getSnapshot().issues.some((x) => x.id === 'ms-8888msg'));

    // 第二次刷新:urlB 失敗,urlA 成功 → urlB 的 ms-8888msg 必須保留,且 state=error 標示失敗來源
    failB = true;
    await provider.refresh();
    const snap = provider.getSnapshot();
    assert.equal(snap.state, 'error');
    assert.ok(snap.lastError?.includes('status-windows-10-22h2'));
    assert.equal(snap.issues.length, 3, '失敗來源的舊已知問題不得被清空');
    assert.ok(snap.issues.some((x) => x.id === 'ms-8888msg'));
    provider.start();
    provider.stop();
  });

  it('M2: 快取檔格式損壞當成無快取，provider 拋錯時端點頁仍 200 不回 5xx', async () => {
    assert.equal(validateKnownIssuesCache('not-an-object'), null);
    assert.equal(validateKnownIssuesCache({ fetchedAt: '2026-12-08', issues: 'bad' }), null);
    const corruptStore = {
      readKnownIssues: <T>() => ({ broken: true }) as unknown as T,
      saveKnownIssues: () => undefined,
    };
    const p = createKnownIssuesProvider({
      config: { enabled: true, urls: [SAMPLE_URL], intervalMs: 3600_000, timeoutMs: 5000, maxBytes: 500_000 },
      store: corruptStore,
    });
    assert.equal(p.getSnapshot().state, 'empty');

    const epSource: SmartItEndpointSource = {
      async snapshot() {
        return { computers: [], lastHotfix: new Map(), logs: [], people: [] };
      },
      async detail() {
        return { disks: [], hotfixes: [], logs: [] };
      },
    };
    const throwingProvider = {
      getSnapshot() {
        throw new Error('corrupt state');
      },
      async refresh() {
        throw new Error('corrupt state');
      },
      start() {},
      stop() {},
    };
    const t = await createTestApp({ endpoints: { source: epSource, knownIssues: throwingProvider, cooldownMs: 0 } });
    try {
      const r1 = await t.call({ url: '/v1/endpoints' });
      assert.equal(r1.statusCode, 200);
      const r2 = await t.call({ url: '/v1/endpoint-winupdate-summary' });
      assert.equal(r2.statusCode, 200);
      assert.equal(r2.json().knownIssues.state, 'error');
    } finally {
      await t.close();
    }
  });

  it('M4: redirect 至非微軟網域或 http 拒絕;redirect 至微軟 https 允許跟隨', async () => {
    const evilProvider = createKnownIssuesProvider({
      config: { enabled: true, urls: [SAMPLE_URL], intervalMs: 3600_000, timeoutMs: 5000, maxBytes: 500_000 },
      fetchFn: async (_u, init) => {
        assert.equal(init?.redirect, 'manual');
        return new Response(null, { status: 302, headers: { location: 'https://evil.example.com/phish' } });
      },
    });
    await evilProvider.refresh();
    assert.equal(evilProvider.getSnapshot().state, 'error');
    assert.equal(evilProvider.getSnapshot().issues.length, 0);

    let hops = 0;
    const msRedirectProvider = createKnownIssuesProvider({
      config: { enabled: true, urls: [SAMPLE_URL], intervalMs: 3600_000, timeoutMs: 5000, maxBytes: 500_000 },
      fetchFn: async (u) => {
        hops++;
        if (hops === 1) {
          return new Response(null, { status: 301, headers: { location: 'https://learn.microsoft.com/en-us/windows/release-health/status-windows-11-24h2' } });
        }
        assert.equal(String(u), 'https://learn.microsoft.com/en-us/windows/release-health/status-windows-11-24h2');
        return new Response(FIXTURE_HTML, { status: 200, headers: { 'content-type': 'text/html' } });
      },
    });
    await msRedirectProvider.refresh();
    assert.equal(msRedirectProvider.getSnapshot().state, 'ready');
    assert.equal(msRedirectProvider.getSnapshot().issues.length, 2);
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
