/**
 * AD receiver 正式區轉送一份到測試區(需求方 2026-12-10 決定)單元測試:
 *   - 設定與安全防線(GW_ENV 檢查、循環防護、只接受 *_FILE 拒絕明文)
 *   - 轉送成功(/logs、/heartbeat、/directory 含 gzip 與白名單過濾;標頭 DC 名稱以正式區 Token 對應表為準)
 *   - 測試區掛掉或逾時時正式區照常回 200 且延遲不增加;最多重試 1 次;4xx 不重試
 *   - 佇列滿(筆數上限與總位元組上限)時丟棄並計數
 *   - 測試區接收端驗證(轉送 Token 錯誤 401、名單外或對應表外 DC 403、非測試區拒收 403、一般 DC Token 行為不變)
 *   - 測試區心跳回應(含 directoryResync)不回傳給 Agent
 *   - 同一筆轉送兩次依既有機制去重不重複
 *   - 日誌不含 Token、事件內容或目錄物件內容,且錯誤日誌節流
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { gzipSync } from 'node:zlib';
import { buildAdReceiverApp, type Log } from '../../src/ad-receiver/app.js';
import {
  AdReceiverConfigError,
  DEFAULT_MIRROR_QUEUE_MAX_BYTES,
  DEFAULT_MIRROR_QUEUE_MAX_ITEMS,
  DEFAULT_MIRROR_TIMEOUT_MS,
  loadAdReceiverConfig,
} from '../../src/ad-receiver/config.js';
import { createAdMirror, MIRROR_COMPUTER_HEADER, MIRROR_TOKEN_HEADER } from '../../src/ad-receiver/mirror.js';
import { parseMirrorAcceptTokenFile, parseTokenTable, sha256Hex, TokenFileError } from '../../src/ad-receiver/tokens.js';
import { agentEvent, DC1_TOKEN, DC2_TOKEN, FakeAdReceiverRedis, TOKEN_FILE } from '../fixtures/fake-ad-receiver.js';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'netops-ad-mirror-'));
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const MIRROR_TOKEN = 'm'.repeat(64);
const MIRROR_TOKEN_HASH = Buffer.from(sha256Hex(MIRROR_TOKEN), 'hex');
const SENSITIVE_SECRET_MSG = 'TOP_SECRET_PASSWORD_PAYLOAD_999';
const SENSITIVE_UNICODE_PWD = 'NEVER_LEAK_UNICODE_PWD_888';

const makeDirPayload = (runId: string, segment = 1, extra: Record<string, unknown> = {}) => ({
  schemaVersion: 1,
  computer: 'gsmc-dc1', // 故意小寫,驗證轉送以正式區 Token 對應表 GSMC-DC1 為準
  domain: 'gsmc.com.tw',
  agentVersion: '0.2.0',
  sync: {
    kind: 'full',
    runId,
    snapshotId: runId,
    startedAt: '2026-12-10T03:00:00.000Z',
    namingContext: 'DC=gsmc,DC=com,DC=tw',
    baseDn: 'DC=gsmc,DC=com,DC=tw',
    dcDnsHostName: 'GSMC-DC1.gsmc.com.tw',
    invocationId: '6f1d2c3b-4a59-4e68-8f7a-0b1c2d3e4f50',
    highestCommittedUsn: 100,
    segment,
    segmentCount: 1,
    totalObjects: 1,
  },
  objects: [
    {
      objectGuid: '13121110-1514-1716-1819-1a1b1c1d1e1f',
      objectClass: 'user',
      dn: 'CN=Alice,OU=IT,DC=gsmc,DC=com,DC=tw',
      samAccountName: 'alice',
      displayName: 'Alice Wang',
      lockoutTime: null,
      unicodePwd: SENSITIVE_UNICODE_PWD,
      ...extra,
    },
  ],
});

describe('轉送設定驗證:GW_ENV、循環防護、只接受 *_FILE', () => {
  const dcTokensFile = path.join(tmp, 'ad_agent_tokens');
  const mirrorTokenFile = path.join(tmp, 'ad_mirror_token');
  const mirrorAcceptFile = path.join(tmp, 'ad_mirror_accept_token');
  fs.writeFileSync(dcTokensFile, TOKEN_FILE);
  fs.writeFileSync(mirrorTokenFile, `${MIRROR_TOKEN}\n`);
  fs.writeFileSync(mirrorAcceptFile, `# 測試區轉送雜湊\nsha256:${sha256Hex(MIRROR_TOKEN)}\n`);

  const base = {
    REDIS_URL: 'redis://netops-redis:6379/0',
    AD_AGENT_TOKENS_FILE: dcTokensFile,
  };

  it('預設關閉時不需要 URL 或 Token 檔;prod 合法設定可載入且支援自訂上限', () => {
    const off = loadAdReceiverConfig({ ...base, GW_ENV: 'prod' });
    assert.equal(off.mirror, null);
    assert.equal(off.mirrorAccept, null);

    const on = loadAdReceiverConfig({
      ...base,
      GW_ENV: 'prod',
      NETOPS_AD_MIRROR_ENABLED: '1',
      NETOPS_AD_MIRROR_URL: 'http://10.10.130.124:51295/',
      NETOPS_AD_MIRROR_TOKEN_FILE: mirrorTokenFile,
    });
    assert.ok(on.mirror);
    assert.equal(on.mirror.url, 'http://10.10.130.124:51295');
    assert.equal(on.mirror.token, MIRROR_TOKEN);
    assert.equal(on.mirror.queueMaxItems, DEFAULT_MIRROR_QUEUE_MAX_ITEMS);
    assert.equal(on.mirror.queueMaxBytes, DEFAULT_MIRROR_QUEUE_MAX_BYTES);
    assert.equal(on.mirror.timeoutMs, DEFAULT_MIRROR_TIMEOUT_MS);

    const custom = loadAdReceiverConfig({
      ...base,
      GW_ENV: 'prod',
      NETOPS_AD_MIRROR_ENABLED: '1',
      NETOPS_AD_MIRROR_URL: 'http://10.10.130.124:51295',
      NETOPS_AD_MIRROR_TOKEN_FILE: mirrorTokenFile,
      NETOPS_AD_MIRROR_QUEUE_MAX_ITEMS: '50',
      NETOPS_AD_MIRROR_QUEUE_MAX_BYTES: '1048576',
      NETOPS_AD_MIRROR_TIMEOUT_MS: '3000',
    });
    assert.deepEqual(
      [custom.mirror!.queueMaxItems, custom.mirror!.queueMaxBytes, custom.mirror!.timeoutMs],
      [50, 1_048_576, 3000],
    );
  });

  it('非 prod 不可開啟轉送;明文 Token 環境變數一律拒絕;指向自己或非法 URL 啟動失敗', () => {
    for (const gwEnv of ['test', 'dev'] as const) {
      assert.throws(
        () =>
          loadAdReceiverConfig({
            ...base,
            GW_ENV: gwEnv,
            NETOPS_AD_MIRROR_ENABLED: '1',
            NETOPS_AD_MIRROR_URL: 'http://10.10.130.124:51295',
            NETOPS_AD_MIRROR_TOKEN_FILE: mirrorTokenFile,
          }),
        (e: unknown) => e instanceof AdReceiverConfigError && /GW_ENV=prod/.test(e.message),
      );
    }

    assert.throws(
      () => loadAdReceiverConfig({ ...base, GW_ENV: 'prod', NETOPS_AD_MIRROR_TOKEN: MIRROR_TOKEN }),
      /NETOPS_AD_MIRROR_TOKEN_FILE/,
    );
    assert.throws(
      () => loadAdReceiverConfig({ ...base, GW_ENV: 'test', NETOPS_AD_MIRROR_ACCEPT_TOKEN: MIRROR_TOKEN }),
      /NETOPS_AD_MIRROR_ACCEPT_TOKEN_FILE/,
    );

    const badUrls = [
      'http://localhost:51295',
      'http://127.0.0.1:51295',
      'http://127.0.1.1:51295',
      'http://[::1]:51295',
      'http://0.0.0.0:51295',
      'http://netops-ad-receiver:51295',
      'http://host.docker.internal:51295',
      'http://10.10.130.122:51295', // 正式區主機 3 自身 IP
      'ftp://10.10.130.124:51295',
      'http://user:pass@10.10.130.124:51295',
      'http://10.10.130.124:51295/ad/v1/logs',
    ];
    for (const url of badUrls) {
      assert.throws(
        () =>
          loadAdReceiverConfig({
            ...base,
            GW_ENV: 'prod',
            NETOPS_AD_MIRROR_ENABLED: '1',
            NETOPS_AD_MIRROR_URL: url,
            NETOPS_AD_MIRROR_TOKEN_FILE: mirrorTokenFile,
          }),
        AdReceiverConfigError,
        `應拒絕 URL: ${url}`,
      );
    }

    // 缺少 Token 檔或格式錯誤
    assert.throws(
      () =>
        loadAdReceiverConfig({
          ...base,
          GW_ENV: 'prod',
          NETOPS_AD_MIRROR_ENABLED: '1',
          NETOPS_AD_MIRROR_URL: 'http://10.10.130.124:51295',
          NETOPS_AD_MIRROR_TOKEN_FILE: path.join(tmp, 'missing'),
        }),
      /ENOENT/,
    );
  });

  it('測試區接收端:只有 GW_ENV=test 才接受轉送設定;必須是 sha256:<hex> 且設定允許清單', () => {
    const ok = loadAdReceiverConfig({
      ...base,
      GW_ENV: 'test',
      NETOPS_AD_MIRROR_ACCEPT_TOKEN_FILE: mirrorAcceptFile,
      NETOPS_AD_MIRROR_ALLOWED_COMPUTERS: 'GSMC-DC1, gsc-dc2',
    });
    assert.ok(ok.mirrorAccept);
    assert.deepEqual([...ok.mirrorAccept.allowedComputers].sort(), ['GSC-DC2', 'GSMC-DC1']);

    for (const gwEnv of ['prod', 'dev'] as const) {
      assert.throws(
        () =>
          loadAdReceiverConfig({
            ...base,
            GW_ENV: gwEnv,
            NETOPS_AD_MIRROR_ACCEPT_TOKEN_FILE: mirrorAcceptFile,
            NETOPS_AD_MIRROR_ALLOWED_COMPUTERS: 'GSMC-DC1',
          }),
        /GW_ENV=test/,
      );
    }

    // 缺少允許名單
    assert.throws(
      () =>
        loadAdReceiverConfig({
          ...base,
          GW_ENV: 'test',
          NETOPS_AD_MIRROR_ACCEPT_TOKEN_FILE: mirrorAcceptFile,
        }),
      /NETOPS_AD_MIRROR_ALLOWED_COMPUTERS/,
    );

    // 放明文(沒 sha256: 前綴)會被拒絕且訊息不洩漏雜湊或 Token
    const plainFile = path.join(tmp, 'bad_accept');
    fs.writeFileSync(plainFile, `${MIRROR_TOKEN}\n`);
    assert.throws(() => parseMirrorAcceptTokenFile(MIRROR_TOKEN), (e: unknown) => {
      return e instanceof TokenFileError && !e.message.includes(MIRROR_TOKEN);
    });
    assert.throws(
      () =>
        loadAdReceiverConfig({
          ...base,
          GW_ENV: 'test',
          NETOPS_AD_MIRROR_ACCEPT_TOKEN_FILE: plainFile,
          NETOPS_AD_MIRROR_ALLOWED_COMPUTERS: 'GSMC-DC1',
        }),
      /sha256:/,
    );
  });
});

describe('正式區轉送 → 測試區端對端驗證(/logs、/heartbeat、/directory、去重)', () => {
  it('三種端點都轉送已驗證與白名單過濾的資料;測試區心跳 directoryResync 不回傳給 Agent;重送不重複', async () => {
    const prodLogs: { level: string; msg: string; extra?: Record<string, unknown> }[] = [];
    const testLogs: { level: string; msg: string; extra?: Record<string, unknown> }[] = [];
    const logTo =
      (arr: typeof prodLogs): Log =>
      (level, msg, extra) =>
        void arr.push({ level, msg, extra });

    const prodRedis = new FakeAdReceiverRedis();
    const testRedis = new FakeAdReceiverRedis();
    const receivedHeaders: Record<string, string | string[] | undefined>[] = [];

    const testApp = buildAdReceiverApp({
      tokens: parseTokenTable(TOKEN_FILE),
      redis: testRedis,
      log: logTo(testLogs),
      mirrorAccept: {
        tokenHash: MIRROR_TOKEN_HASH,
        allowedComputers: new Set(['GSMC-DC1']),
      },
    });
    testApp.addHook('onRequest', async (req) => {
      receivedHeaders.push({ ...req.headers });
    });
    const testAddress = await testApp.listen({ host: '127.0.0.1', port: 0 });

    const mirror = createAdMirror({
      baseUrl: testAddress,
      token: MIRROR_TOKEN,
      queueMaxItems: 50,
      queueMaxBytes: 4 * 1024 * 1024,
      timeoutMs: 5000,
      retryDelayMs: 20,
      log: logTo(prodLogs),
    });
    const prodApp = buildAdReceiverApp({
      tokens: parseTokenTable(TOKEN_FILE),
      redis: prodRedis,
      log: logTo(prodLogs),
      mirror,
    });

    try {
      // 1. /ad/v1/logs: 1 筆合法(小寫 computer + 超長訊息) + 1 筆壞事件
      const logRes = await prodApp.inject({
        method: 'POST',
        url: '/ad/v1/logs',
        headers: { 'content-type': 'application/json', 'x-netops-ad-token': DC1_TOKEN },
        payload: JSON.stringify({
          computer: 'gsmc-dc1',
          domain: 'GSMC.COM.TW',
          agentVersion: '0.2.0',
          events: [
            agentEvent(101, { channel: 'Directory Service', message: `${SENSITIVE_SECRET_MSG}${'x'.repeat(4000)}` }),
            agentEvent(102, { channel: 'UnsupportedChannel' }),
          ],
        }),
      });
      assert.equal(logRes.statusCode, 200);
      assert.equal(logRes.json().accepted, 1);
      assert.equal(logRes.json().rejected, 1);

      // 2. /ad/v1/heartbeat: 測試區有 directoryResync 旗標,正式區沒有 → 正式區回應不能帶 directoryResync
      testRedis.dirResyncFlags.add('gsmc.com.tw');
      const hbRes = await prodApp.inject({
        method: 'POST',
        url: '/ad/v1/heartbeat',
        headers: { 'content-type': 'application/json', 'x-netops-ad-token': DC1_TOKEN },
        payload: JSON.stringify({
          computer: 'gsmc-dc1',
          domain: 'gsmc.com.tw',
          agentVersion: '0.2.0',
          directory: { enabled: true, objectCount: 10 },
          untrustedExtra: 'SHOULD_NOT_BE_MIRRORED',
        }),
      });
      assert.equal(hbRes.statusCode, 200);
      assert.equal(hbRes.json().directoryResync, undefined, '測試區 directoryResync 絕不回傳給 Agent');

      // 3. /ad/v1/directory: gzip + 白名單外欄位 unicodePwd → 轉送前先白名單過濾再重新 gzip
      const dirRunId = 'GSMC-DC1-20261210T030000Z-M1';
      const dirGz = gzipSync(Buffer.from(JSON.stringify(makeDirPayload(dirRunId)), 'utf8'));
      const dirRes = await prodApp.inject({
        method: 'POST',
        url: '/ad/v1/directory',
        headers: { 'content-type': 'application/json', 'content-encoding': 'gzip', 'x-netops-ad-token': DC1_TOKEN },
        payload: dirGz,
      });
      assert.equal(dirRes.statusCode, 200);
      assert.equal(dirRes.json().strippedFields, 1);

      await mirror.drain();
      assert.equal(mirror.stats().sent, 3);
      assert.equal(mirror.stats().failed, 0);

      // 確認測試區收到的標頭與內容
      assert.equal(receivedHeaders.length, 3);
      for (const h of receivedHeaders) {
        assert.equal(h[MIRROR_TOKEN_HEADER], MIRROR_TOKEN);
        assert.equal(h[MIRROR_COMPUTER_HEADER], 'GSMC-DC1', '標頭 computer 必須以正式區 Token 對應表為準(大寫 GSMC-DC1)');
      }
      assert.equal(receivedHeaders[2]!['content-encoding'], 'gzip', 'directory 轉送必須重新 gzip');

      // 測試區 /logs 只有 1 筆合法且截斷 3000 字的事件
      assert.equal(testRedis.stream.length, 1);
      const testEv = JSON.parse(testRedis.stream[0]!);
      assert.equal(testEv.computer, 'GSMC-DC1');
      assert.equal(testEv.channel, 'Directory_Service');
      assert.equal(testEv.message.length, 3000);

      // 測試區 /heartbeat 不含未驗證欄位 untrustedExtra
      const testHb = JSON.parse(testRedis.heartbeats.get('GSMC-DC1')!.data!);
      assert.equal(testHb.computer, 'GSMC-DC1');
      assert.equal(testHb.untrustedExtra, undefined);

      // 測試區 /directory 收到 1 段,且不含被正式區過濾掉的 unicodePwd
      assert.equal(testRedis.dirStream.length, 1);
      assert.doesNotMatch(testRedis.dirStream[0]!, new RegExp(SENSITIVE_UNICODE_PWD));
      assert.equal(testLogs.some((l) => l.msg.includes('白名單以外欄位')), false, '正式區已過濾白名單外欄位');

      // 4. 重送同樣的 logs 與 directory → 測試區去重不重複寫入 Stream
      const dupLog = await prodApp.inject({
        method: 'POST',
        url: '/ad/v1/logs',
        headers: { 'content-type': 'application/json', 'x-netops-ad-token': DC1_TOKEN },
        payload: JSON.stringify({
          computer: 'GSMC-DC1',
          domain: 'gsmc.com.tw',
          events: [agentEvent(101, { channel: 'Directory Service', message: 'again' })],
        }),
      });
      assert.equal(dupLog.statusCode, 200);
      const dupDir = await prodApp.inject({
        method: 'POST',
        url: '/ad/v1/directory',
        headers: { 'content-type': 'application/json', 'content-encoding': 'gzip', 'x-netops-ad-token': DC1_TOKEN },
        payload: dirGz,
      });
      assert.equal(dupDir.statusCode, 200);
      await mirror.drain();
      assert.equal(testRedis.stream.length, 1, '重複轉送事件不重複寫入測試區 Stream');
      assert.equal(testRedis.dirStream.length, 1, '重複轉送目錄分段不重複寫入測試區 Stream');

      // 5. 正式區 Redis 失敗回 503 時不得轉送
      prodRedis.fail = 1;
      const failRes = await prodApp.inject({
        method: 'POST',
        url: '/ad/v1/logs',
        headers: { 'content-type': 'application/json', 'x-netops-ad-token': DC1_TOKEN },
        payload: JSON.stringify({ computer: 'GSMC-DC1', domain: 'gsmc.com.tw', events: [agentEvent(200)] }),
      });
      assert.equal(failRes.statusCode, 503);
      await mirror.drain();
      assert.equal(testRedis.stream.length, 1, '正式區失敗時不轉送');

      // 6. 日誌絕不含 Token、事件內容或目錄物件機密
      const allLogs = JSON.stringify([...prodLogs, ...testLogs]);
      assert.doesNotMatch(allLogs, new RegExp(MIRROR_TOKEN));
      assert.doesNotMatch(allLogs, new RegExp(DC1_TOKEN));
      assert.doesNotMatch(allLogs, new RegExp(SENSITIVE_SECRET_MSG));
      assert.doesNotMatch(allLogs, new RegExp(SENSITIVE_UNICODE_PWD));
      assert.doesNotMatch(allLogs, /Alice Wang/);
    } finally {
      await mirror.close();
      await prodApp.close();
      await testApp.close();
    }
  });
});

describe('測試區掛掉或逾時、重試、佇列上限與日誌節流', () => {
  it('測試區逾時(卡住)時正式區照常快速回 200 且延遲不增加;背景最多重試 1 次', async () => {
    let attempts = 0;
    const slowServer = http.createServer((_req, res) => {
      attempts++;
      // 故意卡住超過 timeoutMs(150ms),2 秒後才回
      setTimeout(() => {
        if (!res.writableEnded) {
          res.statusCode = 200;
          res.end('{}');
        }
      }, 2000).unref();
    });
    await new Promise<void>((resolve) => slowServer.listen(0, '127.0.0.1', resolve));
    const addr = slowServer.address() as { port: number };

    const logs: { level: string; msg: string; extra?: Record<string, unknown> }[] = [];
    const mirror = createAdMirror({
      baseUrl: `http://127.0.0.1:${addr.port}`,
      token: MIRROR_TOKEN,
      queueMaxItems: 20,
      queueMaxBytes: 1024 * 1024,
      timeoutMs: 150,
      retryDelayMs: 20,
      log: (level, msg, extra) => void logs.push({ level, msg, extra }),
    });
    const prodRedis = new FakeAdReceiverRedis();
    const prodApp = buildAdReceiverApp({ tokens: parseTokenTable(TOKEN_FILE), redis: prodRedis, log: () => undefined, mirror });

    try {
      const t0 = Date.now();
      const res = await prodApp.inject({
        method: 'POST',
        url: '/ad/v1/logs',
        headers: { 'content-type': 'application/json', 'x-netops-ad-token': DC1_TOKEN },
        payload: JSON.stringify({ computer: 'GSMC-DC1', domain: 'gsmc.com.tw', events: [agentEvent(1)] }),
      });
      const elapsed = Date.now() - t0;
      assert.equal(res.statusCode, 200);
      assert.ok(elapsed < 100, `正式區回應不應被測試區逾時拖慢(實際 ${elapsed}ms)`);

      await mirror.drain();
      assert.equal(attempts, 2, '首次失敗後最多重試 1 次(共 2 次)');
      assert.deepEqual(
        [mirror.stats().sent, mirror.stats().failed, mirror.stats().retried],
        [0, 1, 1],
      );
      assert.ok(logs.some((l) => l.level === 'warn' && l.extra?.status === 'timeout' && l.extra?.attempts === 2));
      assert.doesNotMatch(JSON.stringify(logs), new RegExp(MIRROR_TOKEN));
    } finally {
      await mirror.close();
      await prodApp.close();
      slowServer.close();
    }
  });

  it('測試區掛掉(503 / 連線拒絕)與 403(不重試)各自符合重試規則且錯誤日誌節流', async () => {
    const logs: { level: string; msg: string; extra?: Record<string, unknown> }[] = [];
    let now = 1_000_000;
    let calls503 = 0;
    const m503 = createAdMirror({
      baseUrl: 'http://10.10.130.124:51295',
      token: MIRROR_TOKEN,
      queueMaxItems: 20,
      queueMaxBytes: 1024 * 1024,
      timeoutMs: 1000,
      retryDelayMs: 5,
      now: () => now,
      log: (level, msg, extra) => void logs.push({ level, msg, extra }),
      fetchFn: async () => {
        calls503++;
        return new Response('unavailable', { status: 503 });
      },
    });
    // 連續失敗 3 筆:同一分鐘內錯誤日誌節流只記 1 次
    for (let i = 0; i < 3; i++) m503.enqueue({ kind: 'heartbeat', computer: 'GSMC-DC1', count: 1, json: '{}' });
    await m503.drain();
    assert.equal(calls503, 6, '每筆最多 2 次(共 3 × 2 = 6)');
    assert.equal(m503.stats().failed, 3);
    assert.equal(m503.stats().retried, 3);
    assert.equal(logs.length, 1, '同類錯誤 60 秒內節流為 1 筆');
    // 過 61 秒後再失敗 1 筆會帶 skippedSimilar: 2
    now += 61_000;
    m503.enqueue({ kind: 'heartbeat', computer: 'GSMC-DC1', count: 1, json: '{}' });
    await m503.drain();
    assert.equal(logs.length, 2);
    assert.equal(logs[1]!.extra?.skippedSimilar, 2);
    await m503.close();

    // 403 不重試
    let calls403 = 0;
    const m403 = createAdMirror({
      baseUrl: 'http://10.10.130.124:51295',
      token: MIRROR_TOKEN,
      queueMaxItems: 10,
      queueMaxBytes: 1024 * 1024,
      timeoutMs: 1000,
      retryDelayMs: 5,
      log: () => undefined,
      fetchFn: async () => {
        calls403++;
        return new Response('forbidden', { status: 403 });
      },
    });
    m403.enqueue({ kind: 'logs', computer: 'GSMC-DC1', count: 2, json: '{}' });
    await m403.drain();
    assert.equal(calls403, 1, '403 不重試');
    assert.equal(m403.stats().retried, 0);
    assert.equal(m403.stats().failed, 1);
    await m403.close();
  });

  it('佇列滿(筆數上限與總位元組上限)時丟棄並累加 dropped,正式區照常回 200', async () => {
    let releaseFirst!: () => void;
    const gate = new Promise<void>((r) => {
      releaseFirst = r;
    });
    let inFlight = 0;

    // 1. 筆數上限(queueMaxItems = 2)
    const mItems = createAdMirror({
      baseUrl: 'http://10.10.130.124:51295',
      token: MIRROR_TOKEN,
      queueMaxItems: 2,
      queueMaxBytes: 1024 * 1024,
      timeoutMs: 5000,
      log: () => undefined,
      fetchFn: async () => {
        inFlight++;
        if (inFlight === 1) await gate;
        return new Response('{}', { status: 200 });
      },
    });
    // 第 1 筆立刻被 microtask 拿去送(先等一個 microtask 讓它在送出中)
    assert.equal(mItems.enqueue({ kind: 'heartbeat', computer: 'GSMC-DC1', count: 1, json: '{"a":1}' }), true);
    await new Promise((r) => setTimeout(r, 10));
    // 佇列放滿 2 筆,第 3、4 筆丟棄
    assert.equal(mItems.enqueue({ kind: 'heartbeat', computer: 'GSMC-DC1', count: 1, json: '{"a":2}' }), true);
    assert.equal(mItems.enqueue({ kind: 'heartbeat', computer: 'GSMC-DC1', count: 1, json: '{"a":3}' }), true);
    assert.equal(mItems.enqueue({ kind: 'heartbeat', computer: 'GSMC-DC1', count: 1, json: '{"a":4}' }), false);
    assert.equal(mItems.enqueue({ kind: 'heartbeat', computer: 'GSMC-DC1', count: 1, json: '{"a":5}' }), false);
    assert.equal(mItems.stats().dropped, 2);
    releaseFirst();
    await mItems.drain();
    assert.equal(mItems.stats().sent, 3);
    assert.equal(mItems.stats().dropped, 2);
    await mItems.close();

    // 2. 總位元組上限(queueMaxBytes = 100)
    const mBytes = createAdMirror({
      baseUrl: 'http://10.10.130.124:51295',
      token: MIRROR_TOKEN,
      queueMaxItems: 50,
      queueMaxBytes: 100,
      timeoutMs: 5000,
      log: () => undefined,
      fetchFn: async () => new Response('{}', { status: 200 }),
    });
    // 單筆超過 100 bytes → 直接丟棄
    assert.equal(mBytes.enqueue({ kind: 'logs', computer: 'GSMC-DC1', count: 1, json: 'x'.repeat(120) }), false);
    assert.equal(mBytes.stats().dropped, 1);
    // 連續塞兩筆各 60 bytes → 第 1 筆進佇列,第 2 筆使總計 120 > 100 而丟棄
    assert.equal(mBytes.enqueue({ kind: 'logs', computer: 'GSMC-DC1', count: 1, json: 'a'.repeat(60) }), true);
    assert.equal(mBytes.enqueue({ kind: 'logs', computer: 'GSMC-DC1', count: 1, json: 'b'.repeat(60) }), false);
    assert.equal(mBytes.stats().dropped, 2);
    await mBytes.drain();
    assert.equal(mBytes.stats().sent, 1);
    await mBytes.close();
  });
});

describe('測試區接收端驗證:轉送 Token、允許名單、對應表與一般 DC Token', () => {
  it('轉送 Token 代表名單外或對應表外 DC 回 403;錯誤 Token 回 401;未啟用接收端回 403;一般 DC Token 不受影響', async () => {
    const redis = new FakeAdReceiverRedis();
    // 允許名單含 GSMC-DC1(在對應表)與 UNKNOWN-DC(不在對應表);GSC-DC2 在對應表但不在允許名單
    const app = buildAdReceiverApp({
      tokens: parseTokenTable(TOKEN_FILE),
      redis,
      log: () => undefined,
      mirrorAccept: {
        tokenHash: MIRROR_TOKEN_HASH,
        allowedComputers: new Set(['GSMC-DC1', 'UNKNOWN-DC']),
      },
    });
    const sendMirror = (token: string, computer: string | undefined, body: Record<string, unknown>) =>
      app.inject({
        method: 'POST',
        url: '/ad/v1/heartbeat',
        headers: {
          'content-type': 'application/json',
          [MIRROR_TOKEN_HEADER]: token,
          ...(computer !== undefined ? { [MIRROR_COMPUTER_HEADER]: computer } : {}),
        },
        payload: JSON.stringify(body),
      });

    // 1. 轉送 Token 錯誤 → 401
    const badTok = await sendMirror('x'.repeat(64), 'GSMC-DC1', { computer: 'GSMC-DC1', domain: 'gsmc.com.tw' });
    assert.equal(badTok.statusCode, 401);
    assert.equal(badTok.json().code, 'NETOPS_AD_TOKEN_INVALID');

    // 2. 缺 computer 標頭 → 403
    const noComp = await sendMirror(MIRROR_TOKEN, undefined, { computer: 'GSMC-DC1', domain: 'gsmc.com.tw' });
    assert.equal(noComp.statusCode, 403);
    assert.equal(noComp.json().code, 'NETOPS_AD_MIRROR_FORBIDDEN');

    // 3. 在對應表但不在允許名單(GSC-DC2)→ 403
    const notAllowed = await sendMirror(MIRROR_TOKEN, 'GSC-DC2', { computer: 'GSC-DC2', domain: 'gsc.com.tw' });
    assert.equal(notAllowed.statusCode, 403);
    assert.equal(notAllowed.json().code, 'NETOPS_AD_MIRROR_FORBIDDEN');

    // 4. 在允許名單但不在測試區對應表(UNKNOWN-DC)→ 403
    const notInTable = await sendMirror(MIRROR_TOKEN, 'UNKNOWN-DC', { computer: 'UNKNOWN-DC', domain: 'unknown.local' });
    assert.equal(notInTable.statusCode, 403);
    assert.equal(notInTable.json().code, 'NETOPS_AD_MIRROR_FORBIDDEN');

    // 5. 合法轉送(標頭小寫 gsmc-dc1)→ 寫入身分以測試區對應表 GSMC-DC1 / gsmc.com.tw 為準
    const ok = await sendMirror(MIRROR_TOKEN, 'gsmc-dc1', { computer: 'gsmc-dc1', domain: 'GSMC.COM.TW' });
    assert.equal(ok.statusCode, 200);
    assert.equal(redis.heartbeats.get('GSMC-DC1')?.domain, 'gsmc.com.tw');

    // 6. 一般 DC Token(GSC-DC2)照常運作,不受允許名單限制
    const normalDc2 = await app.inject({
      method: 'POST',
      url: '/ad/v1/heartbeat',
      headers: { 'content-type': 'application/json', 'x-netops-ad-token': DC2_TOKEN },
      payload: JSON.stringify({ computer: 'GSC-DC2', domain: 'gsc.com.tw' }),
    });
    assert.equal(normalDc2.statusCode, 200);
    assert.equal(redis.heartbeats.get('GSC-DC2')?.domain, 'gsc.com.tw');

    // 7. 未啟用 mirrorAccept(例如正式區)收到轉送標頭 → 403
    const prodOnly = buildAdReceiverApp({ tokens: parseTokenTable(TOKEN_FILE), redis: new FakeAdReceiverRedis(), log: () => undefined });
    const rejectedOnProd = await prodOnly.inject({
      method: 'POST',
      url: '/ad/v1/heartbeat',
      headers: {
        'content-type': 'application/json',
        [MIRROR_TOKEN_HEADER]: MIRROR_TOKEN,
        [MIRROR_COMPUTER_HEADER]: 'GSMC-DC1',
      },
      payload: JSON.stringify({ computer: 'GSMC-DC1', domain: 'gsmc.com.tw' }),
    });
    assert.equal(rejectedOnProd.statusCode, 403);
    assert.equal(rejectedOnProd.json().code, 'NETOPS_AD_MIRROR_FORBIDDEN');

    await app.close();
    await prodOnly.close();
  });
});

describe('N11 / N12 / N13: healthz 統計、只轉送非重複事件、可設定防迴圈黑名單', () => {
  it('N11: GET /healthz 在啟用轉送時回傳 mirror 數字統計(不含 Token/URL),未啟用時維持 {status: ok}', async () => {
    const prodRedis = new FakeAdReceiverRedis();
    const mirror = createAdMirror({
      baseUrl: 'http://10.10.130.124:51295',
      token: MIRROR_TOKEN,
      queueMaxItems: 10,
      queueMaxBytes: 1024 * 1024,
      timeoutMs: 3000,
      log: () => undefined,
      fetchFn: async () => new Response('{}', { status: 200 }),
    });
    const appWithMirror = buildAdReceiverApp({ tokens: parseTokenTable(TOKEN_FILE), redis: prodRedis, mirror, log: () => undefined });
    const appNoMirror = buildAdReceiverApp({ tokens: parseTokenTable(TOKEN_FILE), redis: new FakeAdReceiverRedis(), log: () => undefined });

    try {
      const rNo = await appNoMirror.inject({ method: 'GET', url: '/healthz' });
      assert.equal(rNo.statusCode, 200);
      assert.deepEqual(rNo.json(), { status: 'ok' });

      const rYes = await appWithMirror.inject({ method: 'GET', url: '/healthz' });
      assert.equal(rYes.statusCode, 200);
      const body = rYes.json();
      assert.equal(body.status, 'ok');
      assert.deepEqual(body.mirror, { sent: 0, failed: 0, dropped: 0, queuedItems: 0 });
      assert.doesNotMatch(JSON.stringify(body), new RegExp(MIRROR_TOKEN));
      assert.doesNotMatch(JSON.stringify(body), /10\.10\.130\.124/);
    } finally {
      await mirror.close();
      await appWithMirror.close();
      await appNoMirror.close();
    }
  });

  it('N12: POST /ad/v1/logs 只轉送實際接受(非重複)的事件子集,全重複批次不轉送', async () => {
    const prodRedis = new FakeAdReceiverRedis();
    const forwardedPayloads: { events: { recordId: number }[] }[] = [];
    const mirror = createAdMirror({
      baseUrl: 'http://10.10.130.124:51295',
      token: MIRROR_TOKEN,
      queueMaxItems: 10,
      queueMaxBytes: 1024 * 1024,
      timeoutMs: 3000,
      log: () => undefined,
      fetchFn: async (_url, init) => {
        forwardedPayloads.push(JSON.parse(String(init?.body)) as { events: { recordId: number }[] });
        return new Response('{}', { status: 200 });
      },
    });
    const prodApp = buildAdReceiverApp({ tokens: parseTokenTable(TOKEN_FILE), redis: prodRedis, mirror, log: () => undefined });

    try {
      // 第 1 批: recordId 10, 11(皆為新事件) → 轉送 2 筆
      const r1 = await prodApp.inject({
        method: 'POST',
        url: '/ad/v1/logs',
        headers: { 'content-type': 'application/json', 'x-netops-ad-token': DC1_TOKEN },
        payload: JSON.stringify({ computer: 'GSMC-DC1', domain: 'gsmc.com.tw', events: [agentEvent(10), agentEvent(11)] }),
      });
      assert.equal(r1.statusCode, 200);
      assert.equal(r1.json().accepted, 2);
      await mirror.drain();
      assert.equal(forwardedPayloads.length, 1);
      assert.deepEqual(forwardedPayloads[0]!.events.map((e) => Number(e.recordId)), [10, 11]);

      // 第 2 批: 全重複(10, 11) → 正式區不轉送!
      const r2 = await prodApp.inject({
        method: 'POST',
        url: '/ad/v1/logs',
        headers: { 'content-type': 'application/json', 'x-netops-ad-token': DC1_TOKEN },
        payload: JSON.stringify({ computer: 'GSMC-DC1', domain: 'gsmc.com.tw', events: [agentEvent(10), agentEvent(11)] }),
      });
      assert.equal(r2.statusCode, 200);
      assert.equal(r2.json().accepted, 0);
      assert.equal(r2.json().duplicates, 2);
      await mirror.drain();
      assert.equal(forwardedPayloads.length, 1, '全重複批次不可轉送');

      // 第 3 批: 混合批次(11 重複 + 12 新事件) → 只轉送 recordId 12!
      const r3 = await prodApp.inject({
        method: 'POST',
        url: '/ad/v1/logs',
        headers: { 'content-type': 'application/json', 'x-netops-ad-token': DC1_TOKEN },
        payload: JSON.stringify({ computer: 'GSMC-DC1', domain: 'gsmc.com.tw', events: [agentEvent(11), agentEvent(12)] }),
      });
      assert.equal(r3.statusCode, 200);
      assert.equal(r3.json().accepted, 1);
      assert.equal(r3.json().duplicates, 1);
      await mirror.drain();
      assert.equal(forwardedPayloads.length, 2);
      assert.deepEqual(forwardedPayloads[1]!.events.map((e) => Number(e.recordId)), [12]);

      // 同時確認 /healthz 統計正確反映 sent=2
      const hz = await prodApp.inject({ method: 'GET', url: '/healthz' });
      assert.equal(hz.json().mirror.sent, 2);
    } finally {
      await mirror.close();
      await prodApp.close();
    }
  });

  it('N13 / S1: NETOPS_AD_MIRROR_SELF_HOSTS 與正式區預設自身主機黑名單(10.10.130.122)合併追加,不可覆寫移除預設值', () => {
    const dcTokensFile = path.join(tmp, 'ad_agent_tokens_n13');
    const mirrorTokenFile = path.join(tmp, 'ad_mirror_token_n13');
    fs.writeFileSync(dcTokensFile, TOKEN_FILE);
    fs.writeFileSync(mirrorTokenFile, `${MIRROR_TOKEN}\n`);
    const base = {
      GW_ENV: 'prod',
      REDIS_URL: 'redis://netops-redis:6379/0',
      AD_AGENT_TOKENS_FILE: dcTokensFile,
      NETOPS_AD_MIRROR_ENABLED: '1',
      NETOPS_AD_MIRROR_TOKEN_FILE: mirrorTokenFile,
    };

    // 自訂追加 10.20.30.40,prod-ad.local → 同時阻擋追加項與預設正式區自身 IP(10.10.130.122)
    for (const blockedUrl of [
      'http://10.20.30.40:51295',
      'http://prod-ad.local:51295',
      'http://10.10.130.122:51295',
    ]) {
      assert.throws(
        () =>
          loadAdReceiverConfig({
            ...base,
            NETOPS_AD_MIRROR_SELF_HOSTS: '10.20.30.40, prod-ad.local',
            NETOPS_AD_MIRROR_URL: blockedUrl,
          }),
        AdReceiverConfigError,
        `應阻擋自身主機: ${blockedUrl}`,
      );
    }

    // 測試區目標 10.10.130.124 不在黑名單中 → 放行
    const ok = loadAdReceiverConfig({
      ...base,
      NETOPS_AD_MIRROR_SELF_HOSTS: '10.20.30.40,prod-ad.local',
      NETOPS_AD_MIRROR_URL: 'http://10.10.130.124:51295',
    });
    assert.equal(ok.mirror?.url, 'http://10.10.130.124:51295');
  });
});
