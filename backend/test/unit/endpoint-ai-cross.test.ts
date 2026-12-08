/**
 * SmartIT 第 4 批(P2 AI 更新建議、P11 Agent 離線但 PA 仍有流量)單元測試:
 *   - P2: prompt 僅含彙總(斷言絕不含電腦名稱、姓名、部門、IP、帳號)、背景工作 202、單一併發、失敗保留舊結果、重啟中斷標記、最多留 10 次
 *   - P11: DHCP 同 IP 改配防誤判(ip-reassigned 不算 hit)、ClickHouse 查不到/失敗降級為無法判斷且端點頁照常 200(不回 5xx)
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createClickHouseReader } from '../../src/infra/clickhouse/reader.js';
import { LlmError } from '../../src/infra/llm/index.js';
import type { SmartItComputerRow, SmartItEndpointSnapshot, SmartItEndpointSource } from '../../src/infra/mssql/smartit-endpoints.js';
import {
  buildEndpointAdvicePrompt,
  createEndpointAdviceService,
  type EndpointAdviceFile,
} from '../../src/modules/endpoints/advice.js';
import { evaluateOfflinePaTraffic, isValidPaIp, MAX_PA_TRAFFIC_IPS } from '../../src/modules/endpoints/health.js';
import { PA_TRAFFIC_TIMEOUT_MS, type WinUpdateSummary } from '../../src/modules/endpoints/service.js';
import { createTestApp } from '../helpers.js';

const NOW = Date.parse('2026-12-08T10:00:00+08:00');

function sampleSummary(): WinUpdateSummary {
  return {
    generatedAt: '2026-12-08T01:00:00Z',
    lastError: null,
    today: '2026-12-08',
    rules: { behindDays: 45, expiringDays: 180, staleDays: 30, failedDays: 30 },
    total: 283,
    byStatus: { eol: 40, expiring: 5, behind: 39, ok: 199, unknown: 0 },
    osFailedPcs: 12,
    failedPcsByCategory: { 'os-quality': 12 },
    agentStale: 15,
    inventoryStale: 20,
    esuLikely: 3,
    marked: { exception: 2, tracking: 4, notified: 1, replace: 3, done: 0, expired: 1 },
    unmarkedAttention: 74,
    osRows: [
      {
        product: 'Windows 11 Pro',
        version: '25H2',
        family: 'win11',
        count: 199,
        supportEnd: '2027-10-12',
        estimated: false,
        esuEnd: null,
        byStatus: { eol: 0, expiring: 0, behind: 10, ok: 189, unknown: 0 },
        builds: [{ build: '26200.9974', count: 199 }],
        latestBuild: '26200.9974',
        olderBuild: 0,
      },
    ],
    topFailed: [{ title: '2026-11 安全性修補程式 (KB5132061)', category: 'os-quality', pcs: 8 }],
    zone: { configured: true, total: 10, needsAttention: 2, deptCodes: ['D-IT'], namePatterns: ['IT-*'] },
    healthRules: { diskLowPct: 10, memoryLowMb: 4096, ssdLowHealth: 80, antivirusStandardSorts: [19, 20, 22], rebootDays: 30, machineAgeYears: 5 },
    antivirus: { ok: 270, nonstandard: 11, none: 2, defender: 9, noStandard: 13 },
    hardwareHealth: { diskLow: 5, memoryLow: 4, ssdLow: 2 },
    lifecycle: { longUptime: 6, replaceAge: 18 },
    paTraffic: { state: 'ready', error: null, hitCount: 2, reassignedCount: 1 },
    agentHealth: { latestVersion: '10.1(10.1.26.0508_20260720)', outdated: 14, unknownVersion: 1, noPolicy: 64, versions: [] },
    knownIssues: {
      state: 'ready',
      fetchedAt: '2026-12-08T01:00:00Z',
      lastError: null,
      lastErrorAt: null,
      sourcesTotal: 7,
      sourcesOk: 7,
      matchedPcs: 2,
      items: [
        {
          id: 'ms-5112msg',
          title: 'PxHlpa64.sys boot issue',
          summary: 'Devices might restart repeatedly.',
          status: 'confirmed',
          rawStatus: 'Confirmed',
          affectedVersions: ['Windows 11 24H2'],
          kbs: ['KB5132061'],
          resolvedByKbs: [],
          lastUpdated: '2026-12-02',
          sourceUrl: 'https://learn.microsoft.com/en-us/windows/release-health/status-windows-11-24h2#5112msgdesc',
          affectedPcs: 2,
          affectedComputers: ['SECRET-CEO-PC', 'FIN-NB-99'],
        },
      ],
      byKb: {},
    },
  };
}

describe('P2 AI 更新建議純函式與背景工作生命週期', () => {
  it('buildEndpointAdvicePrompt:只含彙總統計與已知問題 KB,絕不含電腦名稱、姓名、部門、IP 或帳號', () => {
    const msgs = buildEndpointAdvicePrompt(sampleSummary());
    const fullText = msgs.map((m) => m.content).join('\n');
    // 應含彙總統計與已知問題 KB
    assert.ok(fullText.includes('283'));
    assert.ok(fullText.includes('KB5132061'));
    assert.ok(fullText.includes('PxHlpa64.sys'));
    assert.ok(fullText.includes('沒有防毒 2 台'));
    // 嚴禁出現受影響電腦名稱、IP、個資或部門代碼(含全文 IPv4 / 工號正則斷言)
    for (const forbidden of ['SECRET-CEO-PC', 'FIN-NB-99', '10.10.', 'S112009', 'D-IT', 'IT-*', '王網管', '資訊部']) {
      assert.ok(!fullText.includes(forbidden), `AI prompt 不得包含敏感或主機資訊: ${forbidden}`);
    }
    assert.ok(!/\b(?:\d{1,3}\.){3}\d{1,3}\b/.test(fullText), 'AI prompt 不得含任何 IPv4 位址');
    assert.ok(!/\b[A-Z]\d{6}\b/i.test(fullText), 'AI prompt 不得含任何員工工號');
  });

  it('M1 saveAdvice 拋錯時背景工作不產生 unhandledRejection、程序不崩且後續可重新觸發', async () => {
    let memFile: EndpointAdviceFile | null = null;
    let failSave = false;
    const warnings: unknown[] = [];
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);
    try {
      const svc = createEndpointAdviceService({
        getSummary: async () => sampleSummary(),
        llm: {
          async chatOnce() {
            return '### 建議\n- 測試';
          },
        },
        store: {
          readAdvice: <T>() => memFile as T | null,
          saveAdvice: <T>(d: T) => {
            if (failSave) throw new Error('ENOSPC: no space left on device');
            memFile = structuredClone(d) as unknown as EndpointAdviceFile;
          },
        },
        now: () => NOW,
        log: {
          warn(obj) {
            warnings.push(obj);
          },
        },
      });

      // 啟動寫入 running 成功，但背景工作內存檔（成功路徑與 catch 錯誤路徑）都丟 ENOSPC
      let saveCalls = 0;
      const flakySvc = createEndpointAdviceService({
        getSummary: async () => sampleSummary(),
        llm: { async chatOnce() { return '### 建議\n- 測試'; } },
        store: {
          readAdvice: <T>() => memFile as T | null,
          saveAdvice: <T>(d: T) => {
            saveCalls++;
            if (saveCalls >= 2 && failSave) throw new Error('ENOSPC');
            memFile = structuredClone(d) as unknown as EndpointAdviceFile;
          },
        },
        now: () => NOW,
        log: { warn(obj) { warnings.push(obj); } },
      });

      failSave = true;
      const r1 = await flakySvc.trigger('S112009 王網管');
      assert.equal(r1.accepted, true);
      await flakySvc.waitForIdle();
      // 等一個 tick 確認沒有 unhandledRejection
      await new Promise((r) => setImmediate(r));
      assert.equal(unhandled.length, 0, '背景存檔失敗不可產生 unhandledRejection');
      assert.ok(warnings.length > 0);
      assert.equal(flakySvc.status().state, 'error');

      // 磁碟恢復後可再次觸發並成功完成
      failSave = false;
      const r2 = await flakySvc.trigger('S112009 王網管');
      assert.equal(r2.alreadyRunning, false);
      await flakySvc.waitForIdle();
      assert.equal(flakySvc.status().state, 'idle');
      assert.ok(flakySvc.status().latest?.text.includes('測試'));
      void svc;
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('背景產生、單一併發、保留歷史(上限 10 筆)、失敗保留前次結果、重啟中斷標記', async () => {
    let memFile: EndpointAdviceFile | null = null;
    const fakeStore = {
      readAdvice: <T>() => memFile as T | null,
      saveAdvice: <T>(d: T) => {
        memFile = structuredClone(d) as unknown as EndpointAdviceFile;
      },
    };

    let releaseFirst!: () => void;
    let shouldFail = false;
    let clock = NOW;
    let calls = 0;

    const svc = createEndpointAdviceService({
      getSummary: async () => sampleSummary(),
      llm: {
        async chatOnce() {
          calls++;
          if (calls === 1) {
            await new Promise<void>((r) => {
              releaseFirst = r;
            });
          }
          if (shouldFail) throw new LlmError('AI 服務回應逾時', 'timeout');
          return `### 建議 #${calls}\n- 優先處理停止支援主機`;
        },
      },
      store: fakeStore,
      now: () => clock,
    });

    // 1. 觸發第一次 → 立即回 running,第二次並發觸發回 alreadyRunning=true(不會跑兩次 LLM)
    const r1 = await svc.trigger('S112009 王網管');
    assert.equal(r1.accepted, true);
    assert.equal(r1.alreadyRunning, false);
    assert.equal(r1.status.state, 'running');

    const rDup = await svc.trigger('S112009 王網管');
    assert.equal(rDup.alreadyRunning, true);
    assert.equal(calls, 1);

    releaseFirst();
    await svc.waitForIdle();
    const st1 = svc.status();
    assert.equal(st1.state, 'idle');
    assert.equal(st1.latest?.by, 'S112009 王網管');
    assert.ok(st1.latest?.text.includes('建議 #1'));

    // 2. 後續失敗:保留前次 latest,並帶分類錯誤 NETOPS_AI_UNAVAILABLE
    shouldFail = true;
    clock += 60_000;
    await svc.trigger('S112009 王網管');
    await svc.waitForIdle();
    const stFail = svc.status();
    assert.equal(stFail.state, 'error');
    assert.equal(stFail.lastError?.code, 'NETOPS_AI_UNAVAILABLE');
    assert.ok(stFail.latest?.text.includes('建議 #1'), '失敗時必須保留上一次成功的建議');

    // 3. 連續成功 11 次:history 最多留 10 次
    shouldFail = false;
    for (let i = 0; i < 11; i++) {
      clock += 60_000;
      await svc.trigger('S112009 王網管');
      await svc.waitForIdle();
    }
    assert.equal(svc.status().history.length, 10);

    // 4. 模擬程序重啟時檔案停在 running → 新實例啟動立即標記 NETOPS_AI_INTERRUPTED
    memFile!.state = 'running';
    memFile!.runningBy = 'S112009';
    const restarted = createEndpointAdviceService({
      getSummary: async () => sampleSummary(),
      llm: null,
      store: fakeStore,
      now: () => clock + 1000,
    });
    const stRestart = restarted.status();
    assert.equal(stRestart.state, 'error');
    assert.equal(stRestart.lastError?.code, 'NETOPS_AI_INTERRUPTED');
    assert.ok(stRestart.latest !== null, '重啟中斷仍保留前一次成功結果');
  });
});

describe('P11 Agent 離線但 PA 仍有流量純函式與 API 整合', () => {
  it('evaluateOfflinePaTraffic:DHCP 同 IP 改配不算命中;PA 不可用時標 unknown', () => {
    const pcs = [
      { id: 'c1', ip: '10.10.1.10', agentStale: true }, // 真實離線但有流量 → hit
      { id: 'c2', ip: '10.10.1.20', agentStale: true }, // 同 IP 已被 c3(正常)使用 → ip-reassigned
      { id: 'c3', ip: '10.10.1.20', agentStale: false }, // 正常電腦 → none
      { id: 'c4', ip: '10.10.1.30', agentStale: true }, // 離線且無流量 → none
    ];
    const act = new Map([
      ['10.10.1.10', { ip: '10.10.1.10', sessions: 120, bytes: 500_000, lastSeenMs: NOW - 3600_000 }],
      ['10.10.1.20', { ip: '10.10.1.20', sessions: 300, bytes: 900_000, lastSeenMs: NOW - 1800_000 }],
    ]);

    const res = evaluateOfflinePaTraffic(pcs, act, true);
    assert.equal(res.get('c1')?.status, 'hit');
    assert.equal(res.get('c1')?.sessions, 120);
    assert.equal(res.get('c2')?.status, 'ip-reassigned');
    assert.equal(res.get('c3')?.status, 'none');
    assert.equal(res.get('c4')?.status, 'none');

    // ClickHouse 失敗時:逾時電腦標 unknown,正常電腦仍 none
    const errRes = evaluateOfflinePaTraffic(pcs, new Map(), false);
    assert.equal(errRes.get('c1')?.status, 'unknown');
    assert.equal(errRes.get('c3')?.status, 'none');

    // M4 + L: IP null / 空字串 → none; 無效 IP 或未送查(截斷) IP → unknown(不判沒流量)
    const edgePcs = [
      { id: 'n1', ip: null, agentStale: true },
      { id: 'n2', ip: '   ', agentStale: true },
      { id: 'bad', ip: 'not-an-ip', agentStale: true },
      { id: 'trunc', ip: '10.10.9.9', agentStale: true },
      { id: 'queried-miss', ip: '10.10.9.10', agentStale: true },
    ];
    const queried = new Set(['10.10.9.10']);
    const edgeRes = evaluateOfflinePaTraffic(edgePcs, new Map(), true, queried);
    assert.equal(edgeRes.get('n1')?.status, 'none');
    assert.equal(edgeRes.get('n2')?.status, 'none');
    assert.equal(edgeRes.get('bad')?.status, 'unknown');
    assert.equal(edgeRes.get('trunc')?.status, 'unknown');
    assert.equal(edgeRes.get('queried-miss')?.status, 'none');
    assert.equal(isValidPaIp('10.10.1.1'), true);
    assert.equal(isValidPaIp('2001:db8::1'), true);
    assert.equal(isValidPaIp('fe80::1%eth0'), false);
    assert.equal(isValidPaIp('999.1.1.1'), false);
  });

  it('L: ClickHouse reader recentSrcActivity 過濾無效 IP、去重、截斷 2000 並正確格式化 param_ips', async () => {
    let capturedUrl = '';
    const reader = createClickHouseReader(
      { url: 'http://ch.local:8123', user: 'netops_reader', password: 'pw' },
      (async (u: string | URL) => {
        capturedUrl = String(u);
        return new Response('{"ip":"10.1.1.1","n":42,"b":2048,"last_h":1796691600}\n', { status: 200 });
      }) as typeof fetch,
    );
    const manyIps = [
      'invalid-ip',
      '10.1.1.1',
      ' 10.1.1.1 ',
      '2001:db8::1',
      ...Array.from({ length: 2005 }, (_, i) => `10.${Math.floor(i / 250) + 1}.${i % 250}.1`),
    ];
    const rows = await reader.recentSrcActivity!(manyIps, NOW - 86_400_000, NOW);
    assert.equal(rows.length, 1);
    assert.equal(rows[0]!.ip, '10.1.1.1');
    assert.equal(rows[0]!.sessions, 42);
    assert.equal(rows[0]!.lastSeenMs, 1796691600 * 1000);
    const paramIps = new URL(capturedUrl).searchParams.get('param_ips') ?? '';
    assert.ok(!paramIps.includes('invalid-ip'), '無效 IP 不得送進 param_ips');
    assert.ok(paramIps.startsWith("['10.1.1.1','2001:db8::1',"));
    // 總數截斷至 MAX_PA_TRAFFIC_IPS(2000)
    assert.equal(paramIps.split(',').length, MAX_PA_TRAFFIC_IPS);
  });

  it('API 整合:P2 GET/POST /v1/endpoint-advice 與 P11 篩選 / ClickHouse 失敗不回 5xx', async () => {
    const computer = (over: Partial<SmartItComputerRow>): SmartItComputerRow => ({
      serial: 'id-1',
      computerName: 'PC-01',
      userId: 'S112009',
      lastUserId: 'S112009',
      ip: '10.10.1.10',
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
        computer({ serial: 'stale-hit', computerName: 'STALE-HIT', ip: '10.10.1.10', agentOnline: 'L', agentLastCheck: '20261001000000' }),
        computer({ serial: 'stale-dhcp', computerName: 'STALE-DHCP', ip: '10.10.1.20', agentOnline: 'L', agentLastCheck: '20261001000000' }),
        computer({ serial: 'active-dhcp', computerName: 'ACTIVE-DHCP', ip: '10.10.1.20', agentOnline: 'Y', agentLastCheck: '20261208081532' }),
      ],
      lastHotfix: new Map([
        ['stale-hit', '20261125'],
        ['stale-dhcp', '20261125'],
        ['active-dhcp', '20261125'],
      ]),
      logs: [],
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

    let chBroken = false;
    const t = await createTestApp({
      endpoints: {
        source: epSource,
        now: () => NOW,
        cooldownMs: 0,
        paTraffic: {
          async recentSrcActivity(ips) {
            if (chBroken) throw new Error('ClickHouse ECONNREFUSED');
            return ips.map((ip) => ({ ip, sessions: 55, bytes: 1_048_576, lastSeenMs: NOW - 3600_000 }));
          },
        },
        adviceLlm: {
          async chatOnce() {
            return '### 本週建議\n- 測試建議內容';
          },
        },
      },
    });
    try {
      // P11 正常比對:只命中 stale-hit,不命中 stale-dhcp(IP 已改配給 active-dhcp)
      const sum = (await t.call({ url: '/v1/endpoint-winupdate-summary' })).json();
      assert.equal(sum.paTraffic.state, 'ready');
      assert.equal(sum.paTraffic.hitCount, 1);
      assert.equal(sum.paTraffic.reassignedCount, 1);

      const hits = (await t.call({ url: '/v1/endpoints?flag=offline-with-traffic' })).json();
      assert.deepEqual(hits.items.map((x: { id: string }) => x.id), ['stale-hit']);

      // ClickHouse 失敗:重新整理後端點頁仍 200,paTraffic.state = error,逾時電腦標 unknown
      chBroken = true;
      assert.equal((await t.call({ method: 'POST', url: '/v1/endpoint-refreshes' })).statusCode, 200);
      const sumErr = (await t.call({ url: '/v1/endpoint-winupdate-summary' })).json();
      assert.equal(sumErr.paTraffic.state, 'error');
      const allErr = (await t.call({ url: '/v1/endpoints' })).json();
      assert.equal(allErr.total, 3);
      assert.equal(allErr.items.find((x: { id: string }) => x.id === 'stale-hit').paTraffic.status, 'unknown');

      // P2 API: POST 202 → 輪詢 GET 直到非 running(避免固定 setTimeout 偶發失敗)
      const post = await t.call({ method: 'POST', url: '/v1/endpoint-advice' });
      assert.equal(post.statusCode, 202);
      let get = (await t.call({ url: '/v1/endpoint-advice' })).json();
      const deadline = Date.now() + 2000;
      while (get.state === 'running' && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 10));
        get = (await t.call({ url: '/v1/endpoint-advice' })).json();
      }
      assert.equal(get.enabled, true);
      assert.equal(get.state, 'idle');
      assert.ok(get.latest.text.includes('測試建議內容'));
    } finally {
      await t.close();
    }
  });

  it('M2 LLM 未設定回 409 NETOPS_AI_DISABLED、M3 P11 逾時 AbortSignal 降級 unknown、M4 >2000 IP 截斷標 unknown 且 log 不含 IP', async () => {
    assert.equal(PA_TRAFFIC_TIMEOUT_MS, 8_000);
    const mkPc = (serial: string, ip: string): SmartItComputerRow => ({
      serial,
      computerName: `PC-${serial}`,
      userId: 'S112009',
      lastUserId: 'S112009',
      ip,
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
      agentOnline: 'L',
      agentLastCheck: '20261001000000',
    });

    // M2 + M3: LLM 未設定回 409;PA 查詢逾時(透過 AbortSignal)降級為 error + unknown
    let receivedSignal: AbortSignal | undefined;
    const tTimeout = await createTestApp({
      endpoints: {
        source: {
          async snapshot() {
            return { computers: [mkPc('s1', '10.10.1.10')], lastHotfix: new Map(), logs: [], people: [] };
          },
          async detail() {
            return { disks: [], hotfixes: [], logs: [] };
          },
        },
        now: () => NOW,
        adviceLlm: null,
        paTrafficTimeoutMs: 30,
        paTraffic: {
          recentSrcActivity(_ips, _from, _to, signal) {
            receivedSignal = signal;
            return new Promise((_resolve, reject) => {
              signal?.addEventListener('abort', () => reject(signal.reason ?? new Error('aborted')));
            });
          },
        },
      },
    });
    try {
      const r409 = await tTimeout.call({ method: 'POST', url: '/v1/endpoint-advice' });
      assert.equal(r409.statusCode, 409);
      assert.equal(r409.json().code, 'NETOPS_AI_DISABLED');

      const sum = (await tTimeout.call({ url: '/v1/endpoint-winupdate-summary' })).json();
      assert.ok(receivedSignal instanceof AbortSignal, '必須傳入 AbortSignal 給 recentSrcActivity');
      assert.equal(receivedSignal?.aborted, true, '逾時應由 AbortSignal 中止');
      assert.equal(sum.paTraffic.state, 'error');
      const list = (await tTimeout.call({ url: '/v1/endpoints' })).json();
      assert.equal(list.items[0].paTraffic.status, 'unknown');
    } finally {
      await tTimeout.close();
    }

    // M4: 2002 個合法逾時 IP + 1 個無效 IP → 只送查前 2000 個，第 2001/2002 與無效 IP 標 unknown，且 log.warn 不帶 IP
    const computers: SmartItComputerRow[] = [
      mkPc('bad-ip', 'not-a-valid-ip'),
      ...Array.from({ length: 2002 }, (_, i) =>
        mkPc(`s-${i}`, `10.${Math.floor(i / 250) + 1}.${i % 250}.5`),
      ),
    ];
    let queriedCount = 0;
    const logLines: string[] = [];
    const tTrunc = await createTestApp({
      env: { LOG_LEVEL: 'warn' },
      logStream: { write(m) { logLines.push(m); } },
      endpoints: {
        source: {
          async snapshot() {
            return { computers, lastHotfix: new Map(), logs: [], people: [] };
          },
          async detail() {
            return { disks: [], hotfixes: [], logs: [] };
          },
        },
        now: () => NOW,
        paTraffic: {
          async recentSrcActivity(ips) {
            queriedCount = ips.length;
            return [];
          },
        },
      },
    });
    try {
      const listBad = (await tTrunc.call({ url: '/v1/endpoints?q=PC-bad-ip' })).json();
      assert.equal(queriedCount, MAX_PA_TRAFFIC_IPS);
      assert.equal(listBad.items[0].paTraffic.status, 'unknown', '無效 IP 必須標 unknown');

      const listTrunc = (await tTrunc.call({ url: '/v1/endpoints?q=PC-s-2001' })).json();
      assert.equal(listTrunc.items[0].paTraffic.status, 'unknown', '超過 2000 上限被截斷的 IP 必須標 unknown');

      const listInLimit = (await tTrunc.call({ url: '/v1/endpoints?q=PC-s-0&pageSize=10' })).json();
      const s0 = listInLimit.items.find((x: { id: string }) => x.id === 's-0');
      assert.equal(s0.paTraffic.status, 'none', '在 2000 上限內且查無流量才判 none');

      const warnLog = logLines.find((l) => l.includes('超過查詢上限'));
      assert.ok(warnLog, '超過 2000 上限應記 warn 日誌');
      assert.ok(!/\b10\.\d+\.\d+\.\d+\b/.test(warnLog!), 'warn 日誌只記數量，不得記錄任何 IP');
    } finally {
      await tTrunc.close();
    }
  });
});
