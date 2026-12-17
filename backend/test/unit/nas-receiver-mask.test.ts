/**
 * NS-5b 接收端 DSM 登入權杖遮罩單元測試(NQ19;docs/NAS-SYSLOG-PARSING.md §2):
 *   - 0x0014 精準遮罩 arg_5 為 <redacted>,其餘位元組(含 BOM、其他參數、[meta]、MSG)完全相同
 *   - 非目標事件(0x0004 arg_5="CIFS"、0x0015、System、WinFileService、BSD、無 arg_5 的 0x0014)原樣不動
 *   - 跳脫字元(\" / \\ / \])與偽造 arg_5=" 字樣(event 前後、[meta]、MSG)不誤判不外洩
 *   - fail-closed:值截斷、結尾單獨反斜線、未閉合引號接 ]、前置格式錯誤皆從 arg_5=" 遮至結尾
 *   - 惡意輸入耗時(8 KB / 64 KB)每次 < 50 ms(取最大值),且中位數呈線性非平方成長
 *   - 整合接收流程(createNasReceiverServer + 假 Redis + 假 mirror):寫入 Redis、轉送佇列與超長截斷落於權杖中間皆不外洩
 *
 * 所有範例皆用假值與 RFC 5737 文件位址(192.0.2.x),不含任何真實資料。
 */
import assert from 'node:assert/strict';
import * as net from 'node:net';
import { describe, it } from 'node:test';
import type {
  NasReceiverRedis,
  NasStreamWriteInput,
} from '../../src/infra/redis/nas-receiver.js';
import type { NasReceiverConfig } from '../../src/nas-receiver/config.js';
import { maskNasRaw, NAS_TOKEN_REDACTED } from '../../src/nas-receiver/mask.js';
import type { NasMirror, NasMirrorItem } from '../../src/nas-receiver/mirror.js';
import { createNasReceiverServer } from '../../src/nas-receiver/server.js';

async function waitUntil(cond: () => boolean, timeoutMs = 3000, stepMs = 10): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error(`waitUntil 逾時(${timeoutMs} ms)`);
    await new Promise((r) => setTimeout(r, stepMs));
  }
}

function makeFakeRedis() {
  const writes: NasStreamWriteInput[] = [];
  const redis: NasReceiverRedis = {
    async waitReady() {},
    async writeMessage(input) {
      writes.push(input);
    },
    async flushHostStatus() {},
    async flushGlobalStatus() {},
    async resetPausedFlags() {},
    async writeMirrorStats() {},
    async ping() {},
    async quit() {},
  };
  return { redis, writes };
}

function makeFakeMirror() {
  const items: NasMirrorItem[] = [];
  const mirror: NasMirror = {
    enqueue(item) {
      items.push(item);
      return true;
    },
    stats() {
      return { queuedItems: 0, queuedBytes: 0, sent: items.length, failed: 0, dropped: 0, retried: 0 };
    },
    async drain() {},
    async close() {},
  };
  return { mirror, items };
}

describe('maskNasRaw 接收端 DSM 登入權杖遮罩(NS-5b)', () => {
  it('遮罩前後:0x0014 只改 arg_5 的值為 <redacted>,其餘位元組完全相同', () => {
    const fakeToken = 'FAKE-DSM-SESSION-TOKEN-999999-DO-NOT-LEAK';
    const prefix =
      '<14>1 2026-12-15T10:00:05+08:00 GSMC-NAS Connection - - ' +
      '[synolog@6574 event_id="0x0014" synotype="Connection" username="nas-test01" luser="nas-test01" ' +
      'event="User [nas-test01\\] from [192.0.2.10\\] signed in to [DSM\\] successfully via [password\\]." ' +
      'arg_1="nas-test01" arg_2="1036" arg_3="192.0.2.10" arg_4="DSM" arg_5="';
    const suffix =
      '" arg_6="Mozilla/5.0 (Windows NT 10.0; Win64; x64)" arg_7="NO" arg_8="password"]' +
      '[meta sequenceId="102"] \uFEFFUser [nas-test01] from [192.0.2.10] signed in to [DSM] successfully via [password].';

    const raw = prefix + fakeToken + suffix;
    const masked = maskNasRaw(raw);

    assert.equal(masked, prefix + NAS_TOKEN_REDACTED + suffix);
    assert.ok(!masked.includes(fakeToken));

    // arg_5 出現在 event_id 之前,或 synolog@6574 在第二段 SD,同樣精準遮罩
    const reordered =
      '<14>1 2026-12-15T10:00:06+08:00 GSMC-NAS Connection - - ' +
      `[meta sequenceId="103"][synolog@6574 arg_5="${fakeToken}" event_id="0x0014"] \uFEFFok`;
    assert.equal(
      maskNasRaw(reordered),
      `<14>1 2026-12-15T10:00:06+08:00 GSMC-NAS Connection - - [meta sequenceId="103"][synolog@6574 arg_5="${NAS_TOKEN_REDACTED}" event_id="0x0014"] \uFEFFok`,
    );
  });

  it('其他不動:0x0004(CIFS)、0x0015、System、WinFileService、BSD、無 arg_5 的 0x0014 原樣回傳', () => {
    const untouchedCases = [
      // 0x0004 SMB 存取: arg_5="CIFS" 絕不可被遮罩
      '<14>1 2026-12-15T10:01:00+08:00 GSMC-NAS Connection - - ' +
        '[synolog@6574 event_id="0x0004" synotype="Connection" luser="GSMCTW\\\\user01" ' +
        'arg_3="192.0.2.11" arg_4="HOST01" arg_5="CIFS" arg_6="SMB3" arg_7="SHARE01"][meta sequenceId="104"] \uFEFFmsg',
      // 0x0015 DSM 登入失敗
      '<12>1 2026-12-15T10:00:00+08:00 GSMC-NAS Connection - - ' +
        '[synolog@6574 event_id="0x0015" synotype="Connection" luser="nas-test01" ' +
        'arg_3="192.0.2.10" arg_4="DSM" arg_5="" arg_7="password"][meta sequenceId="101"] \uFEFFmsg',
      // System
      '<14>1 2026-12-15T10:03:00+08:00 GSMC-NAS System - - ' +
        '[synolog@6574 synotype="System" luser="testadmin" event="arg_5=\\"not-a-token\\""][meta sequenceId="301"] \uFEFFtestadmin:\tmsg',
      // WinFileService
      '<14>1 2026-12-15T10:02:00+08:00 GSMC-NAS WinFileService - - ' +
        '[synolog@6574 synotype="WinFileService" ip="192.0.2.10" luser="nas-test01" event="delete" fname="/netops-test/a.txt"][meta sequenceId="201"] \uFEFFmsg',
      // BSD (RFC 3164) 格式(即使內文含 event_id="0x0014" 與 arg_5="...")
      '<14>Dec 15 10:00:05 GSMC-NAS Connection: [synolog@6574 event_id="0x0014" arg_5="FAKE-BSD"] msg',
      // 沒有 arg_5 的 0x0014
      '<14>1 2026-12-15T10:00:05+08:00 GSMC-NAS Connection - - ' +
        '[synolog@6574 event_id="0x0014" synotype="Connection" luser="nas-test01" arg_4="DSM"][meta sequenceId="105"] \uFEFFmsg',
      // SD 為 "-"
      '<14>1 2026-12-15T10:00:05+08:00 GSMC-NAS Connection - - - event_id="0x0014" arg_5="FAKE-MSG"',
    ];

    for (const raw of untouchedCases) {
      assert.strictEqual(maskNasRaw(raw), raw);
    }
  });

  it('跳脫字元與偽造 arg_5=" 字樣:權杖內含 \\" / \\\\ / \\] 不殘留,偽造字樣不被誤改', () => {
    const escapedToken = 'FAKE_PART1\\"FAKE_PART2\\\\FAKE_PART3\\]FAKE_PART4';
    const spoofBefore = 'User [fake\\] arg_5=\\"SPOOF_BEFORE\\"';
    const spoofAfter = 'UA arg_5=\\"SPOOF_AFTER\\"';
    const raw =
      '<14>1 2026-12-15T10:00:05+08:00 GSMC-NAS Connection - - ' +
      `[synolog@6574 event_id="0x0014" event="${spoofBefore}" arg_5="${escapedToken}" arg_6="${spoofAfter}"]` +
      '[meta sequenceId="106" arg_5="META_KEEP"] \uFEFFMSG arg_5="MSG_KEEP"';

    const masked = maskNasRaw(raw);
    const expected =
      '<14>1 2026-12-15T10:00:05+08:00 GSMC-NAS Connection - - ' +
      `[synolog@6574 event_id="0x0014" event="${spoofBefore}" arg_5="${NAS_TOKEN_REDACTED}" arg_6="${spoofAfter}"]` +
      '[meta sequenceId="106" arg_5="META_KEEP"] \uFEFFMSG arg_5="MSG_KEEP"';

    assert.equal(masked, expected);
    for (const frag of ['FAKE_PART1', 'FAKE_PART2', 'FAKE_PART3', 'FAKE_PART4']) {
      assert.ok(!masked.includes(frag), `不應殘留權杖片段 ${frag}`);
    }
    // 偽造的 event、[meta]、MSG 均原封不動
    assert.ok(masked.includes('SPOOF_BEFORE'));
    assert.ok(masked.includes('SPOOF_AFTER'));
    assert.ok(masked.includes('META_KEEP'));
    assert.ok(masked.includes('MSG_KEEP'));
  });

  it('fail-closed:值截斷、結尾單獨反斜線、缺結尾引號接 ]、前置壞參數皆整段遮掉', () => {
    // 1. 截斷在權杖中間(無結尾引號、無 ])
    const truncMid =
      '<14>1 2026-12-15T10:00:05+08:00 GSMC-NAS Connection - - ' +
      '[synolog@6574 event_id="0x0014" arg_4="DSM" arg_5="FAKE_TRUNCATED_SECRET_123';
    const m1 = maskNasRaw(truncMid);
    assert.equal(
      m1,
      '<14>1 2026-12-15T10:00:05+08:00 GSMC-NAS Connection - - ' +
        `[synolog@6574 event_id="0x0014" arg_4="DSM" arg_5="${NAS_TOKEN_REDACTED}`,
    );
    assert.ok(!m1.includes('FAKE_TRUNCATED_SECRET'));

    // 2. 截斷點剛好落在反斜線
    const truncSlash =
      '<14>1 2026-12-15T10:00:05+08:00 GSMC-NAS Connection - - ' +
      '[synolog@6574 event_id="0x0014" arg_5="FAKE_SLASH_SECRET\\';
    const m2 = maskNasRaw(truncSlash);
    assert.ok(m2.endsWith(`arg_5="${NAS_TOKEN_REDACTED}`));
    assert.ok(!m2.includes('FAKE_SLASH_SECRET'));

    // 3. 缺結尾引號直接接未跳脫 ] 與後續段落
    const missingQuoteBeforeBracket =
      '<14>1 2026-12-15T10:00:05+08:00 GSMC-NAS Connection - - ' +
      '[synolog@6574 event_id="0x0014" arg_5="FAKE_BROKEN_NO_QUOTE][meta sequenceId="107"] msg';
    const m3 = maskNasRaw(missingQuoteBeforeBracket);
    assert.equal(
      m3,
      '<14>1 2026-12-15T10:00:05+08:00 GSMC-NAS Connection - - ' +
        `[synolog@6574 event_id="0x0014" arg_5="${NAS_TOKEN_REDACTED}`,
    );
    assert.ok(!m3.includes('FAKE_BROKEN_NO_QUOTE'));

    // 4. arg_5 之前出現格式損毀參數
    const malformedBeforeArg5 =
      '<14>1 2026-12-15T10:00:05+08:00 GSMC-NAS Connection - - ' +
      '[synolog@6574 event_id="0x0014" corrupted_token arg_5="FAKE_AFTER_CORRUPT"] msg';
    const m4 = maskNasRaw(malformedBeforeArg5);
    assert.ok(m4.endsWith(`arg_5="${NAS_TOKEN_REDACTED}`));
    assert.ok(!m4.includes('FAKE_AFTER_CORRUPT'));

    // 5. M1(!331 審查):arg_5 排在 event_id 之前且值含未跳脫 ],不依賴參數順序仍須遮掉
    const head = '<14>1 2026-12-15T10:00:05+08:00 GSMC-NAS Connection - - ';
    const arg5BeforeEventId = head + '[synolog@6574 arg_5="FAKE_ORDER]SECRET" event_id="0x0014"] msg';
    const m5 = maskNasRaw(arg5BeforeEventId);
    assert.equal(m5, `${head}[synolog@6574 arg_5="${NAS_TOKEN_REDACTED}`);
    assert.ok(!m5.includes('FAKE_ORDER'));

    // 6. arg_5 在前且訊息截斷於 arg_5 值中間(event_id 尚未出現)→ 遮掉
    const arg5TruncNoEventId = head + '[synolog@6574 arg_4="DSM" arg_5="FAKE_TRUNC_NO_EVENTID';
    const m6 = maskNasRaw(arg5TruncNoEventId);
    assert.equal(m6, `${head}[synolog@6574 arg_4="DSM" arg_5="${NAS_TOKEN_REDACTED}`);
    assert.ok(!m6.includes('FAKE_TRUNC_NO_EVENTID'));

    // 7. 已先讀到非目標 event_id(0x0004)時,arg_5 未閉合仍原樣保留(不誤遮 CIFS 類訊息)
    const nonTargetUnclosed = head + '[synolog@6574 event_id="0x0004" arg_5="CIFS';
    assert.equal(maskNasRaw(nonTargetUnclosed), nonTargetUnclosed);
  });

  it('惡意輸入耗時:8 KB / 64 KB 各種對抗輸入單次 < 50 ms 且呈線性非平方成長', () => {
    const buildCases = (targetBytes: number) => {
      const head = '<14>1 2026-12-15T10:00:05+08:00 GSMC-NAS Connection - - ';
      const bodyLen = targetBytes - head.length;
      return [
        {
          name: '大量反斜線',
          raw: `${head}[synolog@6574 event_id="0x0014" arg_5="${'\\\\'.repeat(Math.ceil(bodyLen / 2))}`,
        },
        {
          name: '大量重複 arg_5="',
          raw: `${head}[synolog@6574 event_id="0x0014" event="${'arg_5=\\"x\\" '.repeat(Math.ceil(bodyLen / 11))}" arg_5="FAKE_END"] msg`,
        },
        {
          name: '大量跳脫引號 \\"',
          raw: `${head}[synolog@6574 event_id="0x0014" arg_5="${'\\"'.repeat(Math.ceil(bodyLen / 2))}"] msg`,
        },
        {
          name: '巢狀 [ 與 ]',
          raw: `${head}${'['.repeat(Math.ceil(bodyLen / 2))}${']'.repeat(Math.ceil(bodyLen / 2))}`,
        },
      ];
    };

    // 每次耗時都記下:單次上限檢查用最大值(任何一次都不可超過 50 ms);
    // 線性成長檢查用中位數(排除 CI 主機偶發 GC / 排程停頓造成的單次尖峰,develop pipeline 1781 曾因此誤判)
    const measure = (raw: string, runs = 21): { max: number; median: number } => {
      const times: number[] = [];
      for (let r = 0; r < runs; r++) {
        const t0 = performance.now();
        maskNasRaw(raw);
        times.push(performance.now() - t0);
      }
      times.sort((a, b) => a - b);
      return { max: times[times.length - 1]!, median: times[Math.floor(times.length / 2)]! };
    };

    const cases8k = buildCases(8192);
    const cases64k = buildCases(65_536);

    for (let idx = 0; idx < cases8k.length; idx++) {
      const c8 = cases8k[idx]!;
      const c64 = cases64k[idx]!;
      assert.ok(c8.raw.length >= 8192);
      assert.ok(c64.raw.length >= 65_536);

      // 先暖機避免 JIT 首次編譯雜訊
      maskNasRaw(c8.raw);
      maskNasRaw(c64.raw);

      const t8 = measure(c8.raw);
      const t64 = measure(c64.raw);

      assert.ok(t8.max < 50, `${c8.name}(8 KB) 耗時過長:${t8.max.toFixed(2)} ms(應 < 50 ms)`);
      assert.ok(t64.max < 50, `${c64.name}(64 KB) 耗時過長:${t64.max.toFixed(2)} ms(應 < 50 ms)`);
      // 8 倍輸入若為 O(n^2) 應成長 ~64 倍;要求中位數耗時不超過 max(8 KB 中位數 * 20, 10 ms) 以驗證線性成長(門檻不變)
      const linearCeiling = Math.max(t8.median * 20, 10);
      assert.ok(
        t64.median < linearCeiling,
        `${c64.name} 疑似非線性成長:中位數 8 KB=${t8.median.toFixed(3)} ms,64 KB=${t64.median.toFixed(3)} ms`,
      );
    }
  });

  it('整合接收流程:寫入 Redis、轉送佇列與超長截斷落於權杖中間皆不含假權杖,0x0004 原樣保留', async () => {
    const fakeRedis = makeFakeRedis();
    const fakeMirror = makeFakeMirror();
    const logs: { level: string; msg: string; extra?: Record<string, unknown> }[] = [];

    const config: NasReceiverConfig = {
      gwEnv: 'dev',
      redisUrl: 'redis://127.0.0.1:6379/0',
      release: 'test',
      allowedHosts: new Map([['gsmc-nas', 'GSMC-NAS']]),
      tls: null,
      // 刻意設小上限 220 bytes,驗證截斷點落在 arg_5 假權杖中間時仍 fail-closed 遮罩
      maxMessageBytes: 220,
      maxConnections: 8,
      maxMessagesPerSec: 1000,
      maxMessagesPerConnPerSec: 800,
      tlsHandshakeTimeoutMs: 5000,
      idleTimeoutMs: 60_000,
      eventsMaxLen: 15_000,
      filesMaxLen: 15_000,
      redisBudgetBytes: 256 * 1024 * 1024,
      redisMaxInflight: 64,
      backpressureMaxPauseMs: 30_000,
      mirror: null,
    };

    const server = createNasReceiverServer({
      config,
      redis: fakeRedis.redis,
      mirror: fakeMirror.mirror,
      log: (level, msg, extra) => logs.push({ level, msg, extra }),
    });

    const port = await server.listen(0, '127.0.0.1');
    try {
      const tokenNormal = 'FAKE-LIVE-TOKEN-ALPHA-12345';
      const tokenTrunc = 'FAKE-TRUNC-TOKEN-BETA-' + 'Z'.repeat(200);

      // 1. 正常長度 0x0014
      const msg0014 =
        '<14>1 2026-12-15T10:00:05+08:00 GSMC-NAS Connection - - ' +
        `[synolog@6574 event_id="0x0014" arg_4="DSM" arg_5="${tokenNormal}" arg_7="NO"][meta sequenceId="1"] ok`;
      assert.ok(Buffer.byteLength(msg0014, 'utf8') < 220);

      // 2. 正常 0x0004(arg_5="CIFS" 原樣保留)
      const msg0004 =
        '<14>1 2026-12-15T10:01:00+08:00 GSMC-NAS Connection - - ' +
        '[synolog@6574 event_id="0x0004" arg_5="CIFS" arg_7="netops-test"][meta sequenceId="2"] ok';

      // 3. 超長 0x0014:截斷點(220 bytes)落在 arg_5 權杖值中間
      const msg0014Trunc =
        '<14>1 2026-12-15T10:00:06+08:00 GSMC-NAS Connection - - ' +
        `[synolog@6574 event_id="0x0014" arg_4="DSM" arg_5="${tokenTrunc}" arg_7="NO"][meta sequenceId="3"] ok`;
      assert.ok(Buffer.byteLength(msg0014Trunc, 'utf8') > 220);

      const sock = net.createConnection({ host: '127.0.0.1', port });
      await new Promise<void>((resolve, reject) => {
        sock.once('connect', resolve);
        sock.once('error', reject);
      });
      sock.write(`${msg0014}\n${msg0004}\n${msg0014Trunc}\n`, 'utf8');
      sock.end();

      await waitUntil(() => fakeRedis.writes.length === 3 && fakeMirror.items.length === 3);

      // 驗證 1: 正常 0x0014 寫入 Redis 與轉送佇列皆已遮罩且兩邊一致
      const w0 = fakeRedis.writes[0]!;
      const m0 = fakeMirror.items[0]!;
      assert.equal(w0.stream, 'events');
      assert.equal(w0.truncated, false);
      assert.ok(!w0.raw.includes(tokenNormal));
      assert.ok(w0.raw.includes(`arg_5="${NAS_TOKEN_REDACTED}"`));
      assert.equal(m0.raw, w0.raw);

      // 驗證 2: 0x0004 原樣進入 Redis 與轉送佇列
      const w1 = fakeRedis.writes[1]!;
      const m1 = fakeMirror.items[1]!;
      assert.equal(w1.raw, msg0004);
      assert.equal(m1.raw, msg0004);

      // 驗證 3: 超長截斷點落在 arg_5 中間仍 fail-closed 遮罩,不漏任何權杖片段
      const w2 = fakeRedis.writes[2]!;
      const m2 = fakeMirror.items[2]!;
      assert.equal(w2.truncated, true);
      assert.ok(!w2.raw.includes('FAKE-TRUNC-TOKEN'));
      assert.ok(!w2.raw.includes('ZZZZ'));
      assert.ok(w2.raw.endsWith(`arg_5="${NAS_TOKEN_REDACTED}`));
      assert.equal(m2.raw, w2.raw);

      // 驗證計數與容器日誌絕不含假權杖
      assert.equal(server.counters().masked, 2);
      const logDump = JSON.stringify(logs);
      assert.ok(!logDump.includes(tokenNormal));
      assert.ok(!logDump.includes('FAKE-TRUNC-TOKEN'));
    } finally {
      await server.close();
    }
  });
});
