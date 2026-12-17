/**
 * NS-5 netops-nas-receiver 單元測試(含 MR !327 審查 M1–M4 與建議 1–5、10 補強):
 *   - 兩種格式(RFC 5424 / RFC 3164)、兩種分框(octet-counting / 換行)、分段與黏包、超長截斷與對齊、錯誤長度前綴(fatal 斷線)
 *   - 分流純函式(僅 WinFileService(APP-NAME 或空 APP-NAME 時的 synotype)進 files,其餘進 events)與 8 KB / 64 KB 惡意輸入 ReDoS 防護(< 50 ms)
 *   - 非白名單主機丟棄(不組鍵)、1 萬筆灌入批次寫 Redis(呼叫次數有上限)、異常連線自動斷線
 *   - 兩層速率上限(單連線 + 全域)、同時連線上限、TLS 握手逾時、閒置無完整訊息逾時(防慢速佔位)
 *   - TLS 伺服器(正確 TLS、明文被拒、雙向 TLS)、Redis 失敗 / 背壓硬上限丟棄與「成功才轉送」
 *   - 轉送模組(正常 TLS、CA 不符被拒、真實逾時計時器、佇列滿丟棄、重試 1 次、統計寫入 _mirror)
 *   - 設定驗證(缺漏啟動失敗、test/prod 禁止明文、M4 預算上限檢查、非 prod 禁止轉送、禁止指向自己)
 *   - main.ts startNasReceiver 啟動流程(waitReady → ping → 存活檔、失敗清理、stop 冪等)
 *   - 容器日誌絕不含訊息內容或非白名單主機名稱
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import * as net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import * as tls from 'node:tls';
import type {
  NasGlobalDropReason,
  NasHostBackpressureDelta,
  NasHostDropReason,
  NasMirrorRedisStats,
  NasReceiverRedis,
  NasStreamWriteInput,
} from '../../src/infra/redis/nas-receiver.js';
import {
  isSelfMirrorHost,
  loadNasReceiverConfig,
  NasReceiverConfigError,
  type NasReceiverConfig,
} from '../../src/nas-receiver/config.js';
import { SyslogFramer, type SyslogFrame, type SyslogMalformedInfo } from '../../src/nas-receiver/framer.js';
import { startNasReceiver } from '../../src/nas-receiver/main.js';
import { createNasMirror, encodeOctetFrame, type Log, type NasMirrorSocket } from '../../src/nas-receiver/mirror.js';
import { createNasReceiverServer } from '../../src/nas-receiver/server.js';
import { classifyNasStream, parseSyslogHeader } from '../../src/nas-receiver/syslog.js';

interface TestPki {
  dir: string;
  caCertPath: string;
  otherCaCertPath: string;
  serverCertPath: string;
  serverKeyPath: string;
  clientCertPath: string;
  clientKeyPath: string;
  caCert: Buffer;
  otherCaCert: Buffer;
  serverCert: Buffer;
  serverKey: Buffer;
  clientCert: Buffer;
  clientKey: Buffer;
}

/** 條件等待工具(取代固定 setTimeout,避免偶發失敗) */
async function waitUntil(cond: () => boolean, timeoutMs = 3000, stepMs = 10): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error(`waitUntil 逾時(${timeoutMs} ms)`);
    await new Promise((r) => setTimeout(r, stepMs));
  }
}

/** 使用本機 openssl 產生測試專用暫存 CA、另一把不相關 CA、伺服器憑證(SAN IP:127.0.0.1)與用戶端憑證 */
function createTempPki(): TestPki {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'netops-nas-pki-'));
  const run = (args: string[]) => execFileSync('openssl', args, { cwd: dir, stdio: 'pipe' });

  const caKeyPath = path.join(dir, 'ca.key');
  const caCertPath = path.join(dir, 'ca.crt');
  const otherCaKeyPath = path.join(dir, 'other-ca.key');
  const otherCaCertPath = path.join(dir, 'other-ca.crt');
  const serverKeyPath = path.join(dir, 'server.key');
  const serverCsrPath = path.join(dir, 'server.csr');
  const serverCertPath = path.join(dir, 'server.crt');
  const serverExtPath = path.join(dir, 'server.ext');
  const clientKeyPath = path.join(dir, 'client.key');
  const clientCsrPath = path.join(dir, 'client.csr');
  const clientCertPath = path.join(dir, 'client.crt');
  const clientExtPath = path.join(dir, 'client.ext');

  run(['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', caKeyPath, '-out', caCertPath, '-days', '1', '-subj', '/CN=Test-NAS-CA']);
  run(['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', otherCaKeyPath, '-out', otherCaCertPath, '-days', '1', '-subj', '/CN=Other-Untrusted-CA']);

  fs.writeFileSync(
    serverExtPath,
    'basicConstraints=CA:FALSE\nkeyUsage=digitalSignature,keyEncipherment\nextendedKeyUsage=serverAuth\nsubjectAltName=IP:127.0.0.1,DNS:localhost\n',
  );
  run(['req', '-newkey', 'rsa:2048', '-nodes', '-keyout', serverKeyPath, '-out', serverCsrPath, '-subj', '/CN=127.0.0.1']);
  run(['x509', '-req', '-in', serverCsrPath, '-CA', caCertPath, '-CAkey', caKeyPath, '-CAcreateserial', '-out', serverCertPath, '-days', '1', '-extfile', serverExtPath]);

  fs.writeFileSync(
    clientExtPath,
    'basicConstraints=CA:FALSE\nkeyUsage=digitalSignature\nextendedKeyUsage=clientAuth\n',
  );
  run(['req', '-newkey', 'rsa:2048', '-nodes', '-keyout', clientKeyPath, '-out', clientCsrPath, '-subj', '/CN=GSMC-NAS']);
  run(['x509', '-req', '-in', clientCsrPath, '-CA', caCertPath, '-CAkey', caKeyPath, '-CAcreateserial', '-out', clientCertPath, '-days', '1', '-extfile', clientExtPath]);

  return {
    dir,
    caCertPath,
    otherCaCertPath,
    serverCertPath,
    serverKeyPath,
    clientCertPath,
    clientKeyPath,
    caCert: fs.readFileSync(caCertPath),
    otherCaCert: fs.readFileSync(otherCaCertPath),
    serverCert: fs.readFileSync(serverCertPath),
    serverKey: fs.readFileSync(serverKeyPath),
    clientCert: fs.readFileSync(clientCertPath),
    clientKey: fs.readFileSync(clientKeyPath),
  };
}

function createFakeRedis(overrides: Partial<NasReceiverRedis> = {}) {
  const writes: NasStreamWriteInput[] = [];
  const hostFlushes: {
    host: string;
    deltas: Partial<Record<NasHostDropReason, number>>;
    lastDroppedAt: string | null;
    connections: number | null;
    backpressure: NasHostBackpressureDelta | null;
  }[] = [];
  const globalFlushes: { deltas: Partial<Record<NasGlobalDropReason, number>>; activeConnections: number }[] = [];
  const mirrorStatsWrites: NasMirrorRedisStats[] = [];
  const resetPausedCalls: string[][] = [];
  let waitReadyCalls = 0;
  let pingCalls = 0;
  let quitCalls = 0;

  const redis: NasReceiverRedis = {
    async waitReady() {
      waitReadyCalls++;
    },
    async writeMessage(input) {
      writes.push(input);
    },
    async flushHostStatus(host, deltas, lastDroppedAt, connections, backpressure = null) {
      hostFlushes.push({ host, deltas: { ...deltas }, lastDroppedAt, connections, backpressure: backpressure ? { ...backpressure } : null });
    },
    async flushGlobalStatus(deltas, _lastDroppedAt, activeConnections) {
      globalFlushes.push({ deltas: { ...deltas }, activeConnections });
    },
    async resetPausedFlags(hosts) {
      resetPausedCalls.push([...hosts]);
    },
    async writeMirrorStats(stats) {
      mirrorStatsWrites.push({ ...stats });
    },
    async ping() {
      pingCalls++;
    },
    async quit() {
      quitCalls++;
    },
    ...overrides,
  };

  return {
    redis,
    writes,
    hostFlushes,
    globalFlushes,
    mirrorStatsWrites,
    resetPausedCalls,
    counts: () => ({ waitReadyCalls, pingCalls, quitCalls }),
  };
}

function baseConfig(pki: TestPki, overrides: Partial<NasReceiverConfig> = {}): NasReceiverConfig {
  return {
    gwEnv: 'test',
    redisUrl: 'redis://127.0.0.1:6379/0',
    release: 'test',
    allowedHosts: new Map([['gsmc-nas', 'GSMC-NAS']]),
    tls: {
      cert: pki.serverCert,
      key: pki.serverKey,
      clientCa: null,
      requireClientCert: false,
    },
    maxMessageBytes: 8192,
    maxConnections: 16,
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
    ...overrides,
  };
}

let pki: TestPki;

before(() => {
  pki = createTempPki();
});

after(() => {
  if (pki?.dir) fs.rmSync(pki.dir, { recursive: true, force: true });
});

describe('SyslogFramer 分框器', () => {
  it('支援 octet-counting 與換行分隔,以及跨封包分段與一包多筆(黏包)', () => {
    const frames: SyslogFrame[] = [];
    const malformed: SyslogMalformedInfo[] = [];
    const framer = new SyslogFramer({
      maxMessageBytes: 1024,
      onFrame: (f) => frames.push(f),
      onMalformed: (info) => malformed.push(info),
    });

    const m1 = '<134>1 2026-12-15T09:00:00+08:00 GSMC-NAS System - - - msg one';
    const m2 = '<134>Dec 15 09:00:01 GSMC-NAS WinFileService: Event: Delete';
    const m3 = '<134>1 2026-12-15T09:00:02+08:00 GSMC-NAS System - - - msg three';

    const stream = Buffer.concat([
      encodeOctetFrame(m1),
      Buffer.from(`${m2}\r\n`, 'utf8'),
      encodeOctetFrame(m3),
    ]);

    for (let i = 0; i < stream.length; i += 5) {
      framer.push(stream.subarray(i, i + 5));
    }
    framer.flush();

    assert.equal(malformed.length, 0);
    assert.equal(frames.length, 3);
    assert.deepEqual(frames.map((f) => f.raw), [m1, m2, m3]);
    assert.ok(frames.every((f) => !f.truncated));
  });

  it('超長訊息截斷至 maxMessageBytes 並計數,且能正確對齊下一筆(octet 與換行皆然)', () => {
    const frames: SyslogFrame[] = [];
    let malformed = 0;
    const framer = new SyslogFramer({
      maxMessageBytes: 80,
      onFrame: (f) => frames.push(f),
      onMalformed: () => malformed++,
    });

    const longOctet = `<134>1 2026-12-15T09:00:00+08:00 GSMC-NAS System - - - ${'A'.repeat(300)}`;
    const nextAfterOctet = '<134>1 2026-12-15T09:00:01+08:00 GSMC-NAS System - - - ok-after-octet';
    const longLine = `<134>Dec 15 09:00:02 GSMC-NAS System: ${'B'.repeat(300)}`;
    const nextAfterLine = '<134>Dec 15 09:00:03 GSMC-NAS System: ok-after-line';

    framer.push(
      Buffer.concat([
        encodeOctetFrame(longOctet),
        encodeOctetFrame(nextAfterOctet),
        Buffer.from(`${longLine}\n${nextAfterLine}\n`, 'utf8'),
      ]),
    );

    assert.equal(malformed, 0);
    assert.equal(frames.length, 4);
    assert.equal(frames[0]!.truncated, true);
    assert.equal(Buffer.byteLength(frames[0]!.raw, 'utf8'), 80);
    assert.equal(frames[1]!.truncated, false);
    assert.equal(frames[1]!.raw, nextAfterOctet);
    assert.equal(frames[2]!.truncated, true);
    assert.equal(Buffer.byteLength(frames[2]!.raw, 'utf8'), 80);
    assert.equal(frames[3]!.truncated, false);
    assert.equal(frames[3]!.raw, nextAfterLine);
  });

  it('錯誤長度前綴(0、過大、非數字)回報 fatal=true 讓連線端關閉重對齊(建議 1)', () => {
    const frames: SyslogFrame[] = [];
    const malformed: SyslogMalformedInfo[] = [];
    const framer = new SyslogFramer({
      maxMessageBytes: 512,
      maxOctetFrameBytes: 4096,
      onFrame: (f) => frames.push(f),
      onMalformed: (info) => malformed.push(info),
    });

    const good = '<134>Dec 15 09:00:05 GSMC-NAS System: recovered';
    framer.push(Buffer.from(`0 bad\n99999999 too-big\n12x malformed\n${good}\n`, 'utf8'));

    assert.equal(malformed.length, 3);
    assert.ok(malformed.every((m) => m.fatal === true));
    assert.equal(frames.length, 1);
    assert.equal(frames[0]!.raw, good);
  });
});

describe('parseSyslogHeader 與 classifyNasStream(M3 ReDoS + 建議 4)', () => {
  it('解析 RFC 5424 與 RFC 3164(含單日雙空白與 Structured Data)', () => {
    const r5424 = parseSyslogHeader(
      '<134>1 2026-12-15T09:00:00+08:00 GSMC-NAS WinFileService 1234 - [meta key="v 1"] User [GSMCTW\\u01] deleted /SHARE/a.txt',
    );
    assert.ok(r5424);
    assert.equal(r5424.format, 'rfc5424');
    assert.equal(r5424.hostname, 'GSMC-NAS');
    assert.equal(r5424.appName, 'WinFileService');
    assert.equal(r5424.message, 'User [GSMCTW\\u01] deleted /SHARE/a.txt');

    const r3164 = parseSyslogHeader('<134>Dec  5 09:00:00 GSMC-NAS Connection[99]: User [user01] signed in to [DSM]');
    assert.ok(r3164);
    assert.equal(r3164.format, 'rfc3164');
    assert.equal(r3164.hostname, 'GSMC-NAS');
    assert.equal(r3164.appName, 'Connection');
    assert.equal(r3164.message, 'User [user01] signed in to [DSM]');

    assert.equal(parseSyslogHeader('not a syslog line'), null);
    assert.equal(parseSyslogHeader('<134>1 2026-12-15T09:00:00Z - System - - - no host'), null);
  });

  it('分流:僅 WinFileService 進 files,其餘推測 APP-NAME / 內文關鍵字 / smbd / 未知皆保守進 events(NS-2 方案 1)', () => {
    const fileByApp = parseSyslogHeader('<134>1 2026-12-15T09:00:00+08:00 GSMC-NAS WinFileService - - - Event: Delete, Path: /S/a');
    // NS-2(方案 1):移除 hasFileTransferFeature() 內文猜測,synolog BSD 訊息改保守進 events(原 NS-5 斷言為 files)
    const fileByMsg = parseSyslogHeader('<134>Dec 15 09:00:00 GSMC-NAS synolog: File Transfer Event: Rename Path: /S/a -> /S/b');
    const fileByColumns = parseSyslogHeader('<134>Dec 15 09:00:00 GSMC-NAS synolog: File/Folder: File, File size: 12 KB, File name: /S/a');
    const smbdLogin = parseSyslogHeader('<134>Dec 15 09:00:00 GSMC-NAS smbd: User [GSMCTW\\u01] failed to sign in');
    const connEvt = parseSyslogHeader('<134>Dec 15 09:00:00 GSMC-NAS Connection: User [user01] from [10.10.1.1] signed in to [DSM]');
    const unknownEvt = parseSyslogHeader('<134>1 2026-12-15T09:00:00+08:00 GSMC-NAS CustomPkg - - - something unknown');

    assert.equal(classifyNasStream(fileByApp!), 'files');
    assert.equal(classifyNasStream(fileByMsg!), 'events');
    assert.equal(classifyNasStream(fileByColumns!), 'events');
    assert.equal(classifyNasStream(smbdLogin!), 'events');
    assert.equal(classifyNasStream(connEvt!), 'events');
    assert.equal(classifyNasStream(unknownEvt!), 'events');
  });

  it('NS-2 實測格式:三種 APP-NAME、synotype、SD 跳脫 ] 與 \\、BOM 與內文含 file transfer 的 System 進 events', () => {
    // 1. Connection(SD 含跳脫 \] 與 \\、兩段 SD、MSG 開頭 BOM;假 IP 用 RFC 5737)
    const connLine =
      '<12>1 2026-12-15T10:00:00+08:00 GSMC-NAS Connection - - ' +
      '[synolog@6574 event_id="0x0015" synotype="Connection" luser="GSMCTW\\\\user01" ' +
      'event="User [GSMCTW\\\\user01\\] from [192.0.2.10\\] failed to sign in to [DSM\\]."]' +
      '[meta sequenceId="101"] \uFEFFUser [GSMCTW\\user01] from [192.0.2.10] failed to sign in to [DSM].';
    const connParsed = parseSyslogHeader(connLine);
    assert.ok(connParsed);
    assert.equal(connParsed.appName, 'Connection');
    assert.equal(connParsed.synotype, 'Connection');
    assert.equal(connParsed.message, 'User [GSMCTW\\user01] from [192.0.2.10] failed to sign in to [DSM].');
    assert.equal(classifyNasStream(connParsed), 'events');

    // 2. System 內文含 "file transfer" 與 Event: delete 仍一律進 events
    const sysLine =
      '<14>1 2026-12-15T10:00:01+08:00 GSMC-NAS System - - ' +
      '[synolog@6574 synotype="System" luser="testadmin" ' +
      'event="SMB file transfer log setting changed: Event: delete, Path: /SHARE01/a [ok\\]."]' +
      '[meta sequenceId="102"] \uFEFFtestadmin:\tSMB file transfer log setting changed: Event: delete, Path: /SHARE01/a [ok].';
    const sysParsed = parseSyslogHeader(sysLine);
    assert.ok(sysParsed);
    assert.equal(sysParsed.appName, 'System');
    assert.equal(sysParsed.synotype, 'System');
    assert.ok(sysParsed.message.startsWith('testadmin:\t'));
    assert.equal(classifyNasStream(sysParsed), 'events');

    // 3. WinFileService(SD 含跳脫 \\、兩段 SD、MSG 開頭 BOM)進 files
    const fileLine =
      '<14>1 2026-12-15T10:00:02+08:00 GSMC-NAS WinFileService - - ' +
      '[synolog@6574 synotype="WinFileService" ip="192.0.2.10" luser="GSMCTW\\\\user01" event="rename" ' +
      'isdir="File" fsize="10 Bytes" fname="/SHARE01/a.txt -> /SHARE01/b.txt"]' +
      '[meta sequenceId="103"] \uFEFFEvent: rename, Path: /SHARE01/a.txt -> /SHARE01/b.txt';
    const fileParsed = parseSyslogHeader(fileLine);
    assert.ok(fileParsed);
    assert.equal(fileParsed.appName, 'WinFileService');
    assert.equal(fileParsed.synotype, 'WinFileService');
    assert.equal(fileParsed.message, 'Event: rename, Path: /SHARE01/a.txt -> /SHARE01/b.txt');
    assert.equal(classifyNasStream(fileParsed), 'files');

    // 4. APP-NAME 為 "-" 時改依 SD synotype 分流
    const bySynotypeFiles = parseSyslogHeader(
      '<14>1 2026-12-15T10:00:03+08:00 GSMC-NAS - - - [synolog@6574 synotype="WinFileService" event="delete"][meta sequenceId="104"] \uFEFFEvent: delete',
    );
    const bySynotypeEvents = parseSyslogHeader(
      '<14>1 2026-12-15T10:00:04+08:00 GSMC-NAS - - - [synolog@6574 synotype="Connection"][meta sequenceId="105"] \uFEFFUser signed in',
    );
    assert.equal(classifyNasStream(bySynotypeFiles!), 'files');
    assert.equal(classifyNasStream(bySynotypeEvents!), 'events');

    // 5. 未實測的推測 APP-NAME(FileStation)在方案 1 下保守進 events
    const guessedApp = parseSyslogHeader(
      '<14>1 2026-12-15T10:00:05+08:00 GSMC-NAS FileStation - - - Event: download, Path: /SHARE01/a.txt',
    );
    assert.equal(classifyNasStream(guessedApp!), 'events');
  });

  it('S1 / S2 / S5 邊界測試:未知 APP-NAME、非首段 SD、大小寫、空 SD、截斷與格式錯誤參數', () => {
    // (a) S1:未知非空 APP-NAME 即使 synotype=WinFileService 仍保守進 events
    const unknownAppWithFileSynotype = parseSyslogHeader(
      '<14>1 2026-12-15T10:00:10+08:00 GSMC-NAS CustomPkg - - [synolog@6574 synotype="WinFileService"] msg',
    );
    assert.ok(unknownAppWithFileSynotype);
    assert.equal(unknownAppWithFileSynotype.synotype, 'WinFileService');
    assert.equal(classifyNasStream(unknownAppWithFileSynotype), 'events');

    // (b) synolog@6574 在第二段([meta ...][synolog@6574 ...])且 APP-NAME="-" → 進 files
    const secondSd = parseSyslogHeader(
      '<14>1 2026-12-15T10:00:11+08:00 GSMC-NAS - - - [meta sequenceId="1"][synolog@6574 synotype="WinFileService"] msg',
    );
    assert.ok(secondSd);
    assert.equal(secondSd.synotype, 'WinFileService');
    assert.equal(classifyNasStream(secondSd), 'files');

    // (c) APP-NAME 與 SD-ID 大小寫不敏感
    const upperApp = parseSyslogHeader('<14>1 2026-12-15T10:00:12+08:00 GSMC-NAS WINFILESERVICE - - - msg');
    const upperSd = parseSyslogHeader(
      '<14>1 2026-12-15T10:00:13+08:00 GSMC-NAS - - - [SYNOLOG@6574 synotype="WINFILESERVICE"] msg',
    );
    assert.equal(classifyNasStream(upperApp!), 'files');
    assert.equal(classifyNasStream(upperSd!), 'files');

    // (d) 空 SD [] 不拋錯且進 events
    const emptySd = parseSyslogHeader('<14>1 2026-12-15T10:00:14+08:00 GSMC-NAS - - - [] msg');
    assert.ok(emptySd);
    assert.equal(emptySd.synotype, '');
    assert.equal(classifyNasStream(emptySd), 'events');

    // (e) 截斷:SD 無結尾 ]、synotype 值沒有結尾引號 → 不拋錯且進 events
    const truncNoBracket = parseSyslogHeader(
      '<14>1 2026-12-15T10:00:15+08:00 GSMC-NAS - - - [synolog@6574 event="unterminated',
    );
    const truncNoQuote = parseSyslogHeader(
      '<14>1 2026-12-15T10:00:16+08:00 GSMC-NAS - - - [synolog@6574 synotype="WinFile',
    );
    assert.ok(truncNoBracket);
    assert.ok(truncNoQuote);
    assert.equal(classifyNasStream(truncNoBracket), 'events');
    assert.equal(classifyNasStream(truncNoQuote), 'events');

    // (f) S5:key 沒有 "=" 時立刻停止解析,不誤吃後方帶引號文字中的 synotype
    const malformedParam = parseSyslogHeader(
      '<14>1 2026-12-15T10:00:17+08:00 GSMC-NAS - - - [synolog@6574 badkey synotype="WinFileService"] msg',
    );
    assert.ok(malformedParam);
    assert.equal(malformedParam.synotype, '');
    assert.equal(classifyNasStream(malformedParam), 'events');
  });

  it('M3 ReDoS 防護:8 KB 惡意重複輸入必須在 50 ms 內完成', () => {
    const evilBody = 'File/Folder File size '.repeat(400); // ~8.8 KB
    assert.ok(evilBody.length >= 8192);
    const parsed = parseSyslogHeader(`<134>1 2026-12-15T09:00:00+08:00 GSMC-NAS System - - - ${evilBody}`);
    assert.ok(parsed);

    const t0 = performance.now();
    const res = classifyNasStream(parsed);
    const elapsed = performance.now() - t0;

    assert.equal(res, 'events');
    assert.ok(elapsed < 50, `classifyNasStream 耗時過長:${elapsed.toFixed(2)} ms(應 < 50 ms)`);
  });

  it('S2 ReDoS 防護:64 KB(NAS_MAX_MESSAGE_BYTES 上限)惡意 SD 輸入皆須在 50 ms 內完成', () => {
    const cases: { name: string; raw: string }[] = [
      {
        name: '大量 [',
        raw: `<14>1 2026-12-15T10:00:00+08:00 GSMC-NAS - - - ${'['.repeat(65_536)}`,
      },
      {
        name: '大量 []',
        raw: `<14>1 2026-12-15T10:00:00+08:00 GSMC-NAS - - - ${'[]'.repeat(32_768)}`,
      },
      {
        name: '未結束引號加反斜線',
        raw: `<14>1 2026-12-15T10:00:00+08:00 GSMC-NAS - - - [synolog@6574 a="${'\\"\\\\'.repeat(17_000)}`,
      },
      {
        name: '大量不含 synotype 的 synolog@6574 元素',
        raw: `<14>1 2026-12-15T10:00:00+08:00 GSMC-NAS - - - ${'[synolog@6574 a="1" b="2"]'.repeat(2_600)}`,
      },
    ];

    for (const c of cases) {
      assert.ok(c.raw.length >= 65_536, `${c.name} 長度須達 64 KB`);
      const t0 = performance.now();
      const parsed = parseSyslogHeader(c.raw);
      assert.ok(parsed, `${c.name} 應回傳合法標頭`);
      const res = classifyNasStream(parsed);
      const elapsed = performance.now() - t0;

      assert.equal(res, 'events', `${c.name} 應保守進 events`);
      assert.ok(elapsed < 50, `${c.name} 耗時過長:${elapsed.toFixed(2)} ms(應 < 50 ms)`);
    }
  });
});

describe('loadNasReceiverConfig 設定驗證(含 M4 預算與建議 10)', () => {
  it('缺必要設定(GW_ENV / REDIS_URL / NAS_ALLOWED_HOSTS / CERT / KEY)、test/prod 開明文、明文機密皆啟動失敗', () => {
    assert.throws(() => loadNasReceiverConfig({}), NasReceiverConfigError);
    assert.throws(() => loadNasReceiverConfig({ GW_ENV: 'test' }), /REDIS_URL/);
    assert.throws(
      () => loadNasReceiverConfig({ GW_ENV: 'test', REDIS_URL: 'redis://127.0.0.1:6379/0' }),
      /NAS_ALLOWED_HOSTS/,
    );
    assert.throws(
      () =>
        loadNasReceiverConfig({
          GW_ENV: 'test',
          REDIS_URL: 'redis://127.0.0.1:6379/0',
          NAS_ALLOWED_HOSTS: 'GSMC-NAS',
        }),
      /NAS_TLS_CERT_FILE/,
    );
    assert.throws(
      () =>
        loadNasReceiverConfig({
          GW_ENV: 'test',
          REDIS_URL: 'redis://127.0.0.1:6379/0',
          NAS_ALLOWED_HOSTS: 'GSMC-NAS',
          NAS_TLS_CERT_FILE: pki.serverCertPath,
        }),
      /NAS_TLS_KEY_FILE/,
    );
    for (const envName of ['test', 'prod'] as const) {
      assert.throws(
        () =>
          loadNasReceiverConfig({
            GW_ENV: envName,
            REDIS_URL: 'redis://127.0.0.1:6379/0',
            NAS_ALLOWED_HOSTS: 'GSMC-NAS',
            NAS_ALLOW_PLAINTEXT: '1',
          }),
        /不允許明文/,
      );
    }
    assert.throws(
      () =>
        loadNasReceiverConfig({
          GW_ENV: 'prod',
          REDIS_URL: 'redis://127.0.0.1:6379/0',
          NAS_ALLOWED_HOSTS: 'GSMC-NAS',
          NAS_TLS_KEY: 'inline-secret',
        }),
      /不可用 NAS_TLS_KEY 明文/,
    );
    assert.throws(
      () =>
        loadNasReceiverConfig({
          GW_ENV: 'prod',
          REDIS_URL: 'redis://127.0.0.1:6379/0',
          NAS_ALLOWED_HOSTS: 'GSMC-NAS',
          NAS_TLS_CERT_FILE: pki.serverCertPath,
          NAS_TLS_KEY_FILE: pki.serverKeyPath,
          NAS_TLS_REQUIRE_CLIENT_CERT: '1',
        }),
      /NAS_TLS_CLIENT_CA_FILE/,
    );
  });

  it('M4: Stream 最壞情況容量超過 NAS_REDIS_BUDGET_BYTES 時啟動失敗', () => {
    assert.throws(
      () =>
        loadNasReceiverConfig({
          GW_ENV: 'test',
          REDIS_URL: 'redis://127.0.0.1:6379/0',
          NAS_ALLOWED_HOSTS: 'GSMC-NAS',
          NAS_TLS_CERT_FILE: pki.serverCertPath,
          NAS_TLS_KEY_FILE: pki.serverKeyPath,
          NAS_EVENTS_MAXLEN: '50000',
          NAS_FILES_MAXLEN: '50000',
          NAS_MAX_MESSAGE_BYTES: '8192',
        }),
      /NAS_REDIS_BUDGET_BYTES/,
    );

    const okCfg = loadNasReceiverConfig({
      GW_ENV: 'test',
      REDIS_URL: 'redis://127.0.0.1:6379/0',
      NAS_ALLOWED_HOSTS: 'GSMC-NAS',
      NAS_TLS_CERT_FILE: pki.serverCertPath,
      NAS_TLS_KEY_FILE: pki.serverKeyPath,
    });
    assert.equal(okCfg.eventsMaxLen, 15_000);
    assert.equal(okCfg.filesMaxLen, 15_000);
    assert.equal(okCfg.redisBudgetBytes, 256 * 1024 * 1024);
  });

  it('轉送設定:非 prod 拒絕啟用、禁止指向自己或預設正式區主機', () => {
    assert.throws(
      () =>
        loadNasReceiverConfig({
          GW_ENV: 'test',
          REDIS_URL: 'redis://127.0.0.1:6379/0',
          NAS_ALLOWED_HOSTS: 'GSMC-NAS',
          NAS_TLS_CERT_FILE: pki.serverCertPath,
          NAS_TLS_KEY_FILE: pki.serverKeyPath,
          NETOPS_NAS_MIRROR_ENABLED: '1',
          NETOPS_NAS_MIRROR_HOST: '10.10.130.124',
          NETOPS_NAS_MIRROR_CA_FILE: pki.caCertPath,
        }),
      /只有 GW_ENV=prod/,
    );

    for (const selfHost of ['127.0.0.1', 'localhost', '10.10.130.122', 'netops-nas-receiver']) {
      assert.throws(
        () =>
          loadNasReceiverConfig({
            GW_ENV: 'prod',
            REDIS_URL: 'redis://127.0.0.1:6379/0',
            NAS_ALLOWED_HOSTS: 'GSMC-NAS',
            NAS_TLS_CERT_FILE: pki.serverCertPath,
            NAS_TLS_KEY_FILE: pki.serverKeyPath,
            NETOPS_NAS_MIRROR_ENABLED: '1',
            NETOPS_NAS_MIRROR_HOST: selfHost,
            NETOPS_NAS_MIRROR_CA_FILE: pki.caCertPath,
          }),
        /不可指向本機或正式區自身/,
      );
    }

    assert.equal(isSelfMirrorHost('10.10.130.124', new Set(['10.10.130.122'])), false);
    const validProd = loadNasReceiverConfig({
      GW_ENV: 'prod',
      REDIS_URL: 'redis://127.0.0.1:6379/0',
      NAS_ALLOWED_HOSTS: 'GSMC-NAS',
      NAS_TLS_CERT_FILE: pki.serverCertPath,
      NAS_TLS_KEY_FILE: pki.serverKeyPath,
      NETOPS_NAS_MIRROR_ENABLED: '1',
      NETOPS_NAS_MIRROR_HOST: '10.10.130.124',
      NETOPS_NAS_MIRROR_CA_FILE: pki.caCertPath,
    });
    assert.ok(validProd.mirror);
    assert.equal(validProd.mirror.host, '10.10.130.124');
    assert.equal(validProd.mirror.port, 51296);
  });
});

describe('createNasReceiverServer TLS、M2 批次丟棄、速率、連線與逾時保護', () => {
  it('TLS 接收、拒絕明文連線、丟棄非白名單主機,且日誌絕不含訊息內容或攻擊者主機名', async () => {
    const fake = createFakeRedis();
    const logs: string[] = [];
    const log: Log = (level, msg, extra) => logs.push(JSON.stringify({ level, msg, ...extra }));

    const srv = createNasReceiverServer({
      config: baseConfig(pki),
      redis: fake.redis,
      log,
      logThrottleMs: 0,
      statusFlushIntervalMs: 60_000,
    });
    const port = await srv.listen(0, '127.0.0.1');

    try {
      await new Promise<void>((resolve) => {
        const plain = net.connect({ host: '127.0.0.1', port }, () => {
          plain.write('<134>Dec 15 09:00:00 GSMC-NAS System: SECRET_PLAINTEXT_TOKEN\n');
        });
        plain.on('error', () => undefined);
        plain.on('close', () => resolve());
      });

      const secretPayload = 'SENSITIVE_FILE_PATH_SECRET_999';
      const attackerHost = 'EVIL-SPOOFED-HOST-XYZ';
      await new Promise<void>((resolve, reject) => {
        const client = tls.connect({ host: '127.0.0.1', port, ca: pki.caCert, rejectUnauthorized: true }, () => {
          const msgAllowedEvt = `<134>1 2026-12-15T09:00:00+08:00 gsmc-nas Connection - - - ${secretPayload}`;
          const msgAllowedFile = `<134>Dec 15 09:00:01 GSMC-NAS WinFileService: Event: Delete ${secretPayload}\n`;
          const msgUnallowed = `<134>Dec 15 09:00:02 ${attackerHost} System: ${secretPayload}\n`;
          client.write(encodeOctetFrame(msgAllowedEvt));
          client.write(msgAllowedFile);
          client.write(msgUnallowed);
          client.end();
        });
        client.on('error', reject);
        client.on('close', () => resolve());
      });

      await srv.flushPending();
      const c = srv.counters();
      assert.equal(c.tlsErrors >= 1, true);
      assert.equal(c.received, 2);
      assert.equal(c.receivedEvents, 1);
      assert.equal(c.receivedFiles, 1);
      assert.equal(c.droppedUnallowedHost, 1);

      assert.equal(fake.writes.length, 2);
      assert.equal(fake.writes[0]!.host, 'GSMC-NAS');
      assert.equal(fake.writes[0]!.stream, 'events');
      assert.equal(fake.writes[1]!.stream, 'files');
      assert.ok(fake.globalFlushes.some((g) => (g.deltas.unallowedHost ?? 0) >= 1 && (g.deltas.tlsError ?? 0) >= 1));
      assert.equal(fake.hostFlushes.some((h) => h.host === attackerHost), false);
      const allLogs = logs.join('\n');
      assert.equal(allLogs.includes(secretPayload), false);
      assert.equal(allLogs.includes('SECRET_PLAINTEXT_TOKEN'), false);
      assert.equal(allLogs.includes(attackerHost), false);
    } finally {
      await srv.close();
    }
  });

  it('M2 + A1: 白名單背壓暫停逾時退回丟棄 10,000 筆時,Redis 批次 flush 次數遠低於筆數且記為 droppedBackpressureTimeout', async () => {
    const fake = createFakeRedis();
    let currentNow = 1_765_760_400_000;
    const cfg = baseConfig(pki, {
      maxMessagesPerSec: 10,
      maxMessagesPerConnPerSec: 10,
      backpressureMaxPauseMs: 1_000,
    });
    const srv = createNasReceiverServer({
      config: cfg,
      redis: fake.redis,
      log: () => undefined,
      now: () => currentNow,
      statusFlushIntervalMs: 60_000,
    });
    const port = await srv.listen(0, '127.0.0.1');

    try {
      const bulk = Array.from({ length: 10_000 }, (_, i) => `<134>Dec 15 09:00:00 GSMC-NAS System: flood-${i}\n`).join('');
      const sock = await new Promise<tls.TLSSocket>((resolve, reject) => {
        const s = tls.connect({ host: '127.0.0.1', port, ca: pki.caCert, rejectUnauthorized: true }, () => resolve(s));
        s.once('error', reject);
      });
      sock.end(bulk);

      // 前 10 筆進入 Redis,其餘 9,990 筆先進入背壓暫停而非立刻丟棄
      await waitUntil(() => srv.counters().received === 10 && srv.counters().backpressurePauses >= 1);
      assert.equal(srv.counters().droppedRateLimited, 0);
      assert.equal(srv.counters().droppedBackpressureTimeout, 0);

      // 模擬連續暫停超過 backpressureMaxPauseMs(同一個速率秒內仍無額度 → 改由同一秒但模擬 inflight 或逾時推進)
      // 推進時間 1000ms 並再灌滿新秒額度會消耗 10 筆,因此這裡直接測「仍在同一暫停起始點且超過 1000ms」:
      // 推進 1_000 ms 後新秒會收走 10 筆,接著第 11 筆(仍是同一背壓視窗)達 backpressureMaxPauseMs → 進入逾時退回模式並讀完剩餘封包全數丟棄
      currentNow += 1_000;
      await waitUntil(() => srv.counters().received + srv.counters().droppedBackpressureTimeout === 10_000, 5000);
      await srv.flushPending();

      const c = srv.counters();
      assert.equal(c.received, 20);
      assert.equal(c.droppedRateLimited, 0);
      assert.equal(c.droppedBackpressureTimeout, 9980);
      // M2 核心斷言: 大量背壓逾時丟棄只產生極少次數批次 flush(<= 5 次),而非 9980 次 Redis 呼叫
      assert.ok(fake.hostFlushes.length >= 1 && fake.hostFlushes.length <= 5, `hostFlushes=${fake.hostFlushes.length}`);
      const totalFlushedTimeout = fake.hostFlushes.reduce((acc, f) => acc + (f.deltas.backpressureTimeout ?? 0), 0);
      assert.equal(totalFlushedTimeout, 9980);
    } finally {
      await srv.close();
    }
  });

  it('A1: 白名單單連線 2,000 筆/秒持續 3 秒(6,000 筆)走背壓 0 丟棄全數寫入 Redis,並記錄背壓暫停秒數', async () => {
    const fake = createFakeRedis();
    let currentNow = 1_765_760_400_000;
    // 刻意用預設限速(單連線 800/s、全域 1000/s)承受 2,000 筆/秒 × 3 秒 = 6,000 筆突波
    const cfg = baseConfig(pki, {
      maxMessagesPerSec: 1000,
      maxMessagesPerConnPerSec: 800,
      backpressureMaxPauseMs: 30_000,
    });
    const srv = createNasReceiverServer({
      config: cfg,
      redis: fake.redis,
      log: () => undefined,
      now: () => currentNow,
      statusFlushIntervalMs: 60_000,
    });
    const port = await srv.listen(0, '127.0.0.1');

    // 每 15ms 推進模擬時鐘 1 秒,模擬 2,000/s 灌入 3 秒後再由背壓平滑排空(總共需要 8 秒模擬時間,遠低於 30s 逾時)
    const clockTick = setInterval(() => {
      currentNow += 1000;
    }, 20);

    try {
      const sock = await new Promise<tls.TLSSocket>((resolve, reject) => {
        const s = tls.connect({ host: '127.0.0.1', port, ca: pki.caCert, rejectUnauthorized: true }, () => resolve(s));
        s.once('error', reject);
      });

      // 分 3 批各送 2,000 筆(模擬 2,000 筆/秒 × 3 秒 = 6,000 筆)
      for (let sec = 0; sec < 3; sec++) {
        const batch = Array.from({ length: 2000 }, (_, i) => `<134>Dec 15 09:00:0${sec} GSMC-NAS WinFileService: Event: Delete, Path: /share/f-${sec}-${i}.txt\n`).join('');
        sock.write(batch);
        await new Promise((r) => setTimeout(r, 20));
      }
      sock.end();

      await waitUntil(() => srv.counters().received === 6000, 8000);
      await srv.flushPending();

      const c = srv.counters();
      assert.equal(c.received, 6000);
      assert.equal(c.receivedFiles, 6000);
      assert.equal(c.droppedRateLimited, 0);
      assert.equal(c.droppedBackpressureTimeout, 0);
      assert.equal(c.droppedRedisError, 0);
      assert.ok(c.backpressurePauses >= 1, '突波超過 800/s 必須觸發背壓暫停而非丟棄');
      assert.equal(fake.writes.length, 6000);
      const totalPausedMs = fake.hostFlushes.reduce((acc, f) => acc + (f.backpressure?.pausedMsDelta ?? 0), 0);
      assert.ok(totalPausedMs > 0, `應記錄累計背壓暫停毫秒數,實際=${totalPausedMs}`);
    } finally {
      clearInterval(clockTick);
      await srv.close();
    }
  });

  it('A1: 非白名單主機超速或灌爆維持直接丟棄(不走背壓),白名單主機才走背壓', async () => {
    const fake = createFakeRedis();
    const cfg = baseConfig(pki, { maxMessagesPerSec: 5, maxMessagesPerConnPerSec: 5 });
    const srv = createNasReceiverServer({
      config: cfg,
      redis: fake.redis,
      log: () => undefined,
      statusFlushIntervalMs: 60_000,
    });
    const port = await srv.listen(0, '127.0.0.1');

    try {
      await new Promise<void>((resolve) => {
        const s = tls.connect({ host: '127.0.0.1', port, ca: pki.caCert, rejectUnauthorized: true }, () => {
          for (let i = 0; i < 30; i++) {
            if (!s.writable) break;
            s.write(`<134>Dec 15 09:00:00 ROGUE-NAS System: flood-${i}\n`);
          }
          s.end();
        });
        s.on('error', () => undefined);
        s.on('close', () => resolve());
      });

      await srv.flushPending();
      const c = srv.counters();
      assert.equal(c.received, 0);
      assert.equal(c.backpressurePauses, 0);
      assert.ok(c.droppedUnallowedHost >= 20);
      assert.equal(fake.hostFlushes.length, 0);
    } finally {
      await srv.close();
    }
  });

  it('M2 + 建議 1: 單一連線大量異常訊息或 octet 長度前綴錯誤時主動斷開連線', async () => {
    const fake = createFakeRedis();
    const srv = createNasReceiverServer({
      config: baseConfig(pki),
      redis: fake.redis,
      log: () => undefined,
      statusFlushIntervalMs: 60_000,
    });
    const port = await srv.listen(0, '127.0.0.1');

    try {
      // 1. 連續送 100 筆非白名單訊息: 達到 20 筆門檻後伺服器應主動斷線,不需收完 100 筆
      await new Promise<void>((resolve) => {
        const s = tls.connect({ host: '127.0.0.1', port, ca: pki.caCert, rejectUnauthorized: true }, () => {
          for (let i = 0; i < 100; i++) {
            if (!s.writable) break;
            s.write(`<134>Dec 15 09:00:00 ATTACKER-${i} System: spam\n`);
          }
        });
        s.on('error', () => undefined);
        s.on('close', () => resolve());
      });

      // 2. 錯誤 octet 長度前綴(建議 1): 立即斷線
      await new Promise<void>((resolve) => {
        const s = tls.connect({ host: '127.0.0.1', port, ca: pki.caCert, rejectUnauthorized: true }, () => {
          s.write('0 invalid-octet-without-newline');
        });
        s.on('error', () => undefined);
        s.on('close', () => resolve());
      });

      await srv.flushPending();
      assert.ok(srv.counters().droppedUnallowedHost >= 20);
      assert.ok(srv.counters().droppedMalformed >= 1);
      assert.ok(fake.globalFlushes.length <= 5);
    } finally {
      await srv.close();
    }
  });

  it('建議 2 + A1: 兩層速率上限(白名單單連線達上限暫停,另一條連線仍保有剩餘全域額度,下一秒全數續送 0 丟棄)與連線上限', async () => {
    const fake = createFakeRedis();
    let currentNow = 1_765_760_400_000;
    const cfg = baseConfig(pki, { maxMessagesPerSec: 5, maxMessagesPerConnPerSec: 3, maxConnections: 2 });
    const srv = createNasReceiverServer({
      config: cfg,
      redis: fake.redis,
      log: () => undefined,
      now: () => currentNow,
      statusFlushIntervalMs: 60_000,
    });
    const port = await srv.listen(0, '127.0.0.1');

    try {
      const connect = () =>
        new Promise<tls.TLSSocket>((resolve, reject) => {
          const sock = tls.connect({ host: '127.0.0.1', port, ca: pki.caCert, rejectUnauthorized: true }, () => resolve(sock));
          sock.once('error', reject);
        });

      const s1 = await connect();
      const s2 = await connect();

      // 第 3 條超過 maxConnections=2 被拒
      await new Promise<void>((resolve) => {
        const s3 = tls.connect({ host: '127.0.0.1', port, ca: pki.caCert, rejectUnauthorized: true });
        s3.on('error', () => undefined);
        s3.on('close', () => resolve());
      });

      // s1 送 5 筆: 單連線上限 3,先收 3 筆,剩餘 2 筆暫停背壓不丟棄
      for (let i = 0; i < 5; i++) s1.write(`<134>Dec 15 09:00:00 GSMC-NAS System: c1-${i}\n`);
      await waitUntil(() => srv.counters().received === 3 && srv.counters().backpressurePauses >= 1);
      assert.equal(srv.counters().droppedRateLimited, 0);

      // s2 送 3 筆: 剩餘全域額度 2,先收 2 筆,剩餘 1 筆暫停背壓不丟棄
      for (let i = 0; i < 3; i++) s2.write(`<134>Dec 15 09:00:00 GSMC-NAS System: c2-${i}\n`);
      await waitUntil(() => srv.counters().received === 5);
      assert.equal(srv.counters().droppedRateLimited, 0);

      // 進入下一秒: 兩條連線暫存的 3 筆自動恢復送出,總計 8 筆全數送達 0 丟棄
      currentNow += 1_000;
      await waitUntil(() => srv.counters().received === 8);

      s1.destroy();
      s2.destroy();
      await srv.flushPending();

      const c = srv.counters();
      assert.equal(c.rejectedConnections, 1);
      assert.equal(c.received, 8);
      assert.equal(c.droppedRateLimited, 0);
      assert.equal(c.droppedBackpressureTimeout, 0);
    } finally {
      await srv.close();
    }
  });

  it('建議 3 + 建議 10: TLS 握手逾時與閒置無完整訊息逾時(慢速 1-byte 佔位被斷線)', async () => {
    const fake = createFakeRedis();
    const cfg = baseConfig(pki, { tlsHandshakeTimeoutMs: 120, idleTimeoutMs: 150 });
    const srv = createNasReceiverServer({
      config: cfg,
      redis: fake.redis,
      log: () => undefined,
      statusFlushIntervalMs: 60_000,
    });
    const port = await srv.listen(0, '127.0.0.1');

    try {
      // 1. TLS 握手逾時: 建 TCP 連線後不送 ClientHello,伺服器應於 handshakeTimeout 後關閉
      await new Promise<void>((resolve, reject) => {
        const rawSock = net.connect({ host: '127.0.0.1', port });
        rawSock.resume();
        const t = setTimeout(() => {
          rawSock.destroy();
          reject(new Error('TLS 握手逾時未關閉連線'));
        }, 2000);
        rawSock.on('error', () => undefined);
        rawSock.on('close', () => {
          clearTimeout(t);
          resolve();
        });
      });

      // 2. 慢速 1-byte 佔位: 完成 TLS 握手後每 40ms 送 1 byte 但不送換行,應在 idleTimeoutMs(150ms) 被強制關閉
      await new Promise<void>((resolve, reject) => {
        const s = tls.connect({ host: '127.0.0.1', port, ca: pki.caCert, rejectUnauthorized: true }, () => {
          s.resume();
          const drip = setInterval(() => {
            if (!s.destroyed && s.writable) s.write('x');
          }, 40);
          s.once('close', () => {
            clearInterval(drip);
            clearTimeout(t);
            resolve();
          });
        });
        const t = setTimeout(() => {
          s.destroy();
          reject(new Error('慢速佔位連線未被關閉'));
        }, 2000);
        s.on('error', () => undefined);
      });

      await srv.flushPending();
      assert.ok(srv.counters().tlsErrors >= 1);
    } finally {
      await srv.close();
    }
  });

  it('N1: TLS 握手完成後保持安靜超過 tlsHandshakeTimeoutMs(但小於 idleTimeoutMs),連線不可被切斷且 tlsErrors 為 0', async () => {
    const fake = createFakeRedis();
    const cfg = baseConfig(pki, { tlsHandshakeTimeoutMs: 120, idleTimeoutMs: 1000 });
    const srv = createNasReceiverServer({
      config: cfg,
      redis: fake.redis,
      log: () => undefined,
      statusFlushIntervalMs: 60_000,
    });
    const port = await srv.listen(0, '127.0.0.1');

    try {
      const sock = await new Promise<tls.TLSSocket>((resolve, reject) => {
        const s = tls.connect({ host: '127.0.0.1', port, ca: pki.caCert, rejectUnauthorized: true }, () => {
          s.resume();
          resolve(s);
        });
        s.once('error', reject);
      });

      let closedEarly = false;
      sock.once('close', () => {
        closedEarly = true;
      });

      sock.write('<134>Dec 15 09:00:00 GSMC-NAS System: before-quiet\n');
      await waitUntil(() => srv.counters().received === 1);

      // 保持安靜 260 ms(> tlsHandshakeTimeoutMs 120 ms, < idleTimeoutMs 1000 ms)
      await new Promise((r) => setTimeout(r, 260));
      assert.equal(closedEarly, false, '已握手的連線不應在 tlsHandshakeTimeoutMs 後被切斷');
      assert.equal(srv.counters().tlsErrors, 0);

      // 安靜期後仍可正常送第 2 筆訊息
      sock.end('<134>Dec 15 09:00:01 GSMC-NAS System: after-quiet\n');
      await waitUntil(() => srv.counters().received === 2);
      await srv.flushPending();

      assert.equal(srv.counters().received, 2);
      assert.equal(srv.counters().tlsErrors, 0);
    } finally {
      await srv.close();
    }
  });

  it('雙向 TLS(requireClientCert=true):未帶用戶端憑證被拒,帶合法憑證成功', async () => {
    const fake = createFakeRedis();
    const cfg = baseConfig(pki, {
      tls: { cert: pki.serverCert, key: pki.serverKey, clientCa: pki.caCert, requireClientCert: true },
    });
    const srv = createNasReceiverServer({ config: cfg, redis: fake.redis, log: () => undefined, statusFlushIntervalMs: 60_000 });
    const port = await srv.listen(0, '127.0.0.1');

    try {
      await assert.rejects(
        () =>
          new Promise<void>((resolve, reject) => {
            const s = tls.connect({ host: '127.0.0.1', port, ca: pki.caCert, rejectUnauthorized: true }, () => {
              s.write('<134>Dec 15 09:00:00 GSMC-NAS System: should-fail\n');
              s.end();
            });
            s.on('error', reject);
            s.on('close', () => resolve());
          }),
      );

      await new Promise<void>((resolve, reject) => {
        const s = tls.connect(
          {
            host: '127.0.0.1',
            port,
            ca: pki.caCert,
            cert: pki.clientCert,
            key: pki.clientKey,
            rejectUnauthorized: true,
          },
          () => {
            s.write('<134>Dec 15 09:00:00 GSMC-NAS System: mtls-ok\n');
            s.end();
          },
        );
        s.on('error', reject);
        s.on('close', () => resolve());
      });

      await srv.flushPending();
      assert.equal(fake.writes.length, 1);
      assert.match(fake.writes[0]!.raw, /mtls-ok/);
    } finally {
      await srv.close();
    }
  });

  it('建議 10 + M2 + A1: Redis 寫入失敗不進轉送佇列;白名單觸及 inflightRedis 上限優先背壓不丟,僅於暫停逾時才退回丟棄', async () => {
    let failWrites = true;
    const resolvers: (() => void)[] = [];
    const fake = createFakeRedis({
      async writeMessage(input) {
        if (failWrites) throw new Error('ECONNREFUSED');
        await new Promise<void>((r) => resolvers.push(r));
        fake.writes.push(input);
      },
    });
    const mirrorEnqueued: string[] = [];
    const fakeMirror = {
      enqueue(item: { host: string; raw: string }) {
        mirrorEnqueued.push(item.raw);
        return true;
      },
      stats: () => ({ queuedItems: 0, queuedBytes: 0, sent: mirrorEnqueued.length, failed: 0, dropped: 0, retried: 0 }),
      drain: async () => undefined,
      close: async () => undefined,
    };

    let currentNow = 1_765_760_400_000;
    const cfg = baseConfig(pki, { redisMaxInflight: 2, backpressureMaxPauseMs: 2_000 });
    const srv = createNasReceiverServer({
      config: cfg,
      redis: fake.redis,
      mirror: fakeMirror,
      log: () => undefined,
      now: () => currentNow,
      statusFlushIntervalMs: 60_000,
    });
    const port = await srv.listen(0, '127.0.0.1');

    try {
      // 1. Redis 失敗: 計入 droppedRedisError,且絕不轉送給 mirror
      await new Promise<void>((resolve, reject) => {
        const s = tls.connect({ host: '127.0.0.1', port, ca: pki.caCert, rejectUnauthorized: true }, () => {
          s.end('<134>Dec 15 09:00:00 GSMC-NAS System: redis-fail\n');
        });
        s.on('error', reject);
        s.on('close', () => resolve());
      });
      await srv.flushPending();
      assert.equal(srv.counters().droppedRedisError, 1);
      assert.equal(mirrorEnqueued.length, 0);

      // 2. inflightRedis 硬上限(redisMaxInflight=2): 白名單送 6 筆,先發 2 筆進寫入,剩餘 4 筆背壓暫停而非丟棄
      failWrites = false;
      const burst = Array.from({ length: 6 }, (_, i) => `<134>Dec 15 09:00:00 GSMC-NAS System: bp-${i}\n`).join('');
      const sock = await new Promise<tls.TLSSocket>((resolve, reject) => {
        const s = tls.connect({ host: '127.0.0.1', port, ca: pki.caCert, rejectUnauthorized: true }, () => resolve(s));
        s.once('error', reject);
      });
      sock.end(burst);
      await waitUntil(() => resolvers.length === 2 && srv.counters().backpressurePauses >= 1);
      assert.equal(srv.counters().droppedRedisError, 1);
      assert.equal(srv.counters().droppedBackpressureTimeout, 0);

      // 放行前 2 筆後,背壓佇列再放出 2 筆;這次模擬長時間卡住超過 backpressureMaxPauseMs → 剩餘 2 筆退回丟棄
      resolvers.shift()!();
      resolvers.shift()!();
      await waitUntil(() => resolvers.length === 2 && srv.counters().received === 2);

      currentNow += 2_500;
      await waitUntil(() => srv.counters().droppedBackpressureTimeout === 2);

      // 放行最後進行中的 2 筆
      while (resolvers.length > 0) resolvers.shift()!();
      await srv.flushPending();

      assert.equal(srv.counters().received, 4);
      assert.equal(mirrorEnqueued.length, 4); // 只有寫入成功的 4 筆進轉送佇列
      const totalRedisErr = fake.hostFlushes.reduce((acc, f) => acc + (f.deltas.redisError ?? 0), 0);
      assert.equal(totalRedisErr, 1);
      const totalBpTimeout = fake.hostFlushes.reduce((acc, f) => acc + (f.deltas.backpressureTimeout ?? 0), 0);
      assert.equal(totalBpTimeout, 2);
      // 建議 5: 轉送統計也寫入 _mirror
      assert.ok(fake.mirrorStatsWrites.length >= 1);
    } finally {
      await srv.close();
    }
  });
});

describe('createNasMirror 正式區轉送測試區(含建議 10 真實逾時與 CA 驗證)', () => {
  it('正常走 TLS 驗證憑證轉送原始訊息(不改 HOSTNAME)', async () => {
    const targetRedis = createFakeRedis();
    const targetSrv = createNasReceiverServer({
      config: baseConfig(pki),
      redis: targetRedis.redis,
      log: () => undefined,
      statusFlushIntervalMs: 60_000,
    });
    const targetPort = await targetSrv.listen(0, '127.0.0.1');

    const mirror = createNasMirror({
      host: '127.0.0.1',
      port: targetPort,
      ca: pki.caCert,
      queueMaxItems: 10,
      queueMaxBytes: 1024 * 1024,
      timeoutMs: 3000,
      retryDelayMs: 20,
      log: () => undefined,
    });

    try {
      const raw = '<134>1 2026-12-15T09:00:00+08:00 GSMC-NAS System - - - forwarded-raw';
      assert.equal(mirror.enqueue({ host: 'GSMC-NAS', raw }), true);
      await mirror.drain();
      await waitUntil(() => targetRedis.writes.length === 1);
      await targetSrv.flushPending();

      assert.equal(mirror.stats().sent, 1);
      assert.equal(mirror.stats().failed, 0);
      assert.equal(targetRedis.writes[0]!.raw, raw);
      assert.equal(targetRedis.writes[0]!.host, 'GSMC-NAS');
    } finally {
      await mirror.close();
      await targetSrv.close();
    }
  });

  it('建議 10: CA 不符被拒(rejectUnauthorized)與真實計時器逾時路徑', async () => {
    // 1. CA 不符: 目標使用 pki.caCert,轉送端用不相關的 pki.otherCaCert
    const targetRedis = createFakeRedis();
    const targetSrv = createNasReceiverServer({
      config: baseConfig(pki),
      redis: targetRedis.redis,
      log: () => undefined,
      statusFlushIntervalMs: 60_000,
    });
    const targetPort = await targetSrv.listen(0, '127.0.0.1');

    const badCaMirror = createNasMirror({
      host: '127.0.0.1',
      port: targetPort,
      ca: pki.otherCaCert,
      queueMaxItems: 5,
      queueMaxBytes: 4096,
      timeoutMs: 1000,
      retryDelayMs: 10,
      log: () => undefined,
    });

    // 2. 真實逾時: 連到黑洞 TCP server(接受連線但不回應 TLS handshake),觸發 defaultTlsConnect 內真實 setTimeout
    const blackholeSockets = new Set<net.Socket>();
    const blackhole = net.createServer((s) => {
      blackholeSockets.add(s);
      s.once('close', () => blackholeSockets.delete(s));
    });
    const blackholePort = await new Promise<number>((resolve) => {
      blackhole.listen(0, '127.0.0.1', () => {
        const addr = blackhole.address();
        resolve(typeof addr === 'object' && addr ? addr.port : 0);
      });
    });
    const timeoutMirror = createNasMirror({
      host: '127.0.0.1',
      port: blackholePort,
      ca: pki.caCert,
      queueMaxItems: 5,
      queueMaxBytes: 4096,
      timeoutMs: 80,
      retryDelayMs: 10,
      log: () => undefined,
    });

    try {
      badCaMirror.enqueue({ host: 'GSMC-NAS', raw: '<134>Dec 15 09:00:00 GSMC-NAS System: bad-ca' });
      await badCaMirror.drain();
      assert.equal(badCaMirror.stats().sent, 0);
      assert.equal(badCaMirror.stats().failed, 1);
      assert.equal(targetRedis.writes.length, 0);

      timeoutMirror.enqueue({ host: 'GSMC-NAS', raw: '<134>Dec 15 09:00:00 GSMC-NAS System: slow-target' });
      await timeoutMirror.drain();
      assert.equal(timeoutMirror.stats().sent, 0);
      assert.equal(timeoutMirror.stats().retried, 1);
      assert.equal(timeoutMirror.stats().failed, 1);
    } finally {
      await badCaMirror.close();
      await timeoutMirror.close();
      await targetSrv.close();
      for (const s of blackholeSockets) s.destroy();
      await new Promise<void>((resolve) => blackhole.close(() => resolve()));
    }
  });

  it('佇列滿(筆數與位元組上限)丟棄並計數,且失敗時最多重試 1 次', async () => {
    let attempts = 0;
    let firstEntered!: () => void;
    const firstAttemptReady = new Promise<void>((r) => {
      firstEntered = r;
    });
    let releaseFirst: () => void = () => undefined;
    const mirror = createNasMirror({
      host: '10.10.130.124',
      port: 51296,
      ca: pki.caCert,
      queueMaxItems: 2,
      queueMaxBytes: 1024,
      timeoutMs: 100,
      retryDelayMs: 10,
      log: () => undefined,
      connectFn: async () => {
        attempts++;
        if (attempts === 1) {
          firstEntered();
          await new Promise<void>((r) => {
            releaseFirst = r;
          });
        }
        throw new Error('TIMEOUT');
      },
    });

    try {
      assert.equal(mirror.enqueue({ host: 'GSMC-NAS', raw: '<134>Dec 15 09:00:00 GSMC-NAS System: 1' }), true);
      await firstAttemptReady;
      assert.equal(mirror.enqueue({ host: 'GSMC-NAS', raw: '<134>Dec 15 09:00:00 GSMC-NAS System: 2' }), true);
      assert.equal(mirror.enqueue({ host: 'GSMC-NAS', raw: '<134>Dec 15 09:00:00 GSMC-NAS System: 3' }), true);
      assert.equal(mirror.enqueue({ host: 'GSMC-NAS', raw: '<134>Dec 15 09:00:00 GSMC-NAS System: 4' }), false);

      releaseFirst();
      await mirror.drain();
      const s = mirror.stats();
      assert.equal(s.dropped, 1);
      assert.equal(s.failed, 3);
      assert.equal(s.retried, 3);
      assert.equal(attempts, 6);
    } finally {
      await mirror.close();
    }
  });

  it('首次寫入失敗後重試 1 次成功', async () => {
    let calls = 0;
    const mirror = createNasMirror({
      host: '10.10.130.124',
      port: 51296,
      ca: pki.caCert,
      queueMaxItems: 5,
      queueMaxBytes: 4096,
      timeoutMs: 500,
      retryDelayMs: 10,
      log: () => undefined,
      connectFn: async () => {
        calls++;
        if (calls === 1) throw new Error('ECONNRESET');
        const sock: NasMirrorSocket = {
          destroyed: false,
          writable: true,
          write(_data, cb) {
            cb?.(null);
            return true;
          },
          destroy() {},
          once() {
            return this;
          },
          off() {
            return this;
          },
        };
        return sock;
      },
    });

    try {
      mirror.enqueue({ host: 'GSMC-NAS', raw: '<134>Dec 15 09:00:00 GSMC-NAS System: retry-ok' });
      await mirror.drain();
      assert.equal(mirror.stats().sent, 1);
      assert.equal(mirror.stats().retried, 1);
      assert.equal(mirror.stats().failed, 0);
    } finally {
      await mirror.close();
    }
  });
});

describe('main.ts startNasReceiver 啟動流程(M1)', () => {
  it('啟動先等 waitReady 再 ping、產生存活檔,且 stop() 冪等不重入', async () => {
    const order: string[] = [];
    const fake = createFakeRedis({
      async waitReady() {
        order.push('waitReady');
      },
      async ping() {
        order.push('ping');
      },
    });
    const aliveFile = path.join(pki.dir, 'nas-receiver.alive');
    const logs: Record<string, unknown>[] = [];
    const running = await startNasReceiver({
      config: baseConfig(pki),
      redis: fake.redis,
      port: 0,
      host: '127.0.0.1',
      aliveFile,
      aliveIntervalMs: 60_000,
      statusFlushIntervalMs: 60_000,
      log: (level, msg, extra) => logs.push({ level, msg, ...extra }),
    });

    try {
      assert.deepEqual(order, ['waitReady', 'ping']);
      assert.ok(running.port > 0);
      assert.equal(fs.existsSync(aliveFile), true);
      assert.ok(logs.some((l) => l.msg === 'netops-nas-receiver 啟動' && l.clientCaConfigured === false));

      // 同時呼叫兩次 stop() 應冪等,只印一次已停止
      await Promise.all([running.stop(), running.stop()]);
      assert.equal(logs.filter((l) => l.msg === 'netops-nas-receiver 已停止').length, 1);
    } finally {
      await running.stop();
    }
  });

  it('啟動時在 ping 之後、開始收 log 之前,把所有白名單主機的背壓 paused 旗標寫回 0', async () => {
    const order: string[] = [];
    const fake = createFakeRedis({
      async waitReady() {
        order.push('waitReady');
      },
      async ping() {
        order.push('ping');
      },
      async resetPausedFlags(hosts) {
        order.push(`reset:${[...hosts].join(',')}`);
      },
    });
    const running = await startNasReceiver({
      config: baseConfig(pki, {
        allowedHosts: new Map([
          ['nas-a', 'NAS-A'],
          ['nas-b', 'NAS-B'],
        ]),
      }),
      redis: fake.redis,
      port: 0,
      host: '127.0.0.1',
      aliveFile: path.join(pki.dir, 'nas-receiver-reset.alive'),
      aliveIntervalMs: 60_000,
      statusFlushIntervalMs: 60_000,
      log: () => undefined,
    });
    try {
      assert.deepEqual(order.slice(0, 3), ['waitReady', 'ping', 'reset:NAS-A,NAS-B']);
    } finally {
      await running.stop();
    }
  });

  it('重設 paused 旗標失敗只記警告,不阻擋接收端啟動', async () => {
    const fake = createFakeRedis({
      async resetPausedFlags() {
        throw new Error('NOSCRIPT');
      },
    });
    const logs: Record<string, unknown>[] = [];
    const running = await startNasReceiver({
      config: baseConfig(pki),
      redis: fake.redis,
      port: 0,
      host: '127.0.0.1',
      aliveFile: path.join(pki.dir, 'nas-receiver-reset-fail.alive'),
      aliveIntervalMs: 60_000,
      statusFlushIntervalMs: 60_000,
      log: (level, msg, extra) => logs.push({ level, msg, ...extra }),
    });
    try {
      assert.ok(running.port > 0);
      assert.ok(logs.some((l) => l.level === 'warn' && l.msg === '重設 NAS 主機背壓暫停旗標失敗'));
    } finally {
      await running.stop();
    }
  });

  it('waitReady 逾時失敗時啟動失敗並向上拋錯', async () => {
    const fake = createFakeRedis({
      async waitReady() {
        throw new Error('等待 Redis 就緒逾時');
      },
    });
    await assert.rejects(
      () =>
        startNasReceiver({
          config: baseConfig(pki),
          redis: fake.redis,
          port: 0,
          host: '127.0.0.1',
          aliveFile: path.join(pki.dir, 'should-not-exist.alive'),
          log: () => undefined,
        }),
      /逾時/,
    );
  });
});
