/**
 * NS-5 netops-nas-receiver 單元測試:
 *   - 兩種格式(RFC 5424 / RFC 3164)、兩種分框(octet-counting / 換行)、分段與黏包、超長截斷與重新對齊、錯誤長度前綴
 *   - 分流純函式(檔案傳輸進 files、其餘與未知一律進 events)
 *   - 非白名單主機丟棄(不以輸入主機名組鍵)、速率上限、同時連線上限
 *   - TLS 伺服器(正確 TLS 接收、明文連線被拒、雙向 TLS)
 *   - 轉送模組(正常 TLS 轉送保留原 HOSTNAME、佇列滿丟棄、逾時與重試 1 次)
 *   - 設定驗證(缺漏啟動失敗、test/prod 禁止明文、非 prod 禁止啟用轉送、禁止指向自己、拒絕明文機密環境變數)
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
  NasHostDropReason,
  NasReceiverRedis,
  NasStreamWriteInput,
} from '../../src/infra/redis/nas-receiver.js';
import {
  isSelfMirrorHost,
  loadNasReceiverConfig,
  NasReceiverConfigError,
  type NasReceiverConfig,
} from '../../src/nas-receiver/config.js';
import { SyslogFramer, type SyslogFrame } from '../../src/nas-receiver/framer.js';
import { createNasMirror, encodeOctetFrame, type Log, type NasMirrorSocket } from '../../src/nas-receiver/mirror.js';
import { createNasReceiverServer } from '../../src/nas-receiver/server.js';
import { classifyNasStream, parseSyslogHeader } from '../../src/nas-receiver/syslog.js';

interface TestPki {
  dir: string;
  caCertPath: string;
  serverCertPath: string;
  serverKeyPath: string;
  clientCertPath: string;
  clientKeyPath: string;
  caCert: Buffer;
  serverCert: Buffer;
  serverKey: Buffer;
  clientCert: Buffer;
  clientKey: Buffer;
}

/** 使用本機 openssl 產生測試專用暫存 CA、伺服器憑證(SAN IP:127.0.0.1)與用戶端憑證 */
function createTempPki(): TestPki {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'netops-nas-pki-'));
  const run = (args: string[]) => execFileSync('openssl', args, { cwd: dir, stdio: 'pipe' });

  const caKeyPath = path.join(dir, 'ca.key');
  const caCertPath = path.join(dir, 'ca.crt');
  const serverKeyPath = path.join(dir, 'server.key');
  const serverCsrPath = path.join(dir, 'server.csr');
  const serverCertPath = path.join(dir, 'server.crt');
  const serverExtPath = path.join(dir, 'server.ext');
  const clientKeyPath = path.join(dir, 'client.key');
  const clientCsrPath = path.join(dir, 'client.csr');
  const clientCertPath = path.join(dir, 'client.crt');
  const clientExtPath = path.join(dir, 'client.ext');

  run(['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', caKeyPath, '-out', caCertPath, '-days', '1', '-subj', '/CN=Test-NAS-CA']);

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
    serverCertPath,
    serverKeyPath,
    clientCertPath,
    clientKeyPath,
    caCert: fs.readFileSync(caCertPath),
    serverCert: fs.readFileSync(serverCertPath),
    serverKey: fs.readFileSync(serverKeyPath),
    clientCert: fs.readFileSync(clientCertPath),
    clientKey: fs.readFileSync(clientKeyPath),
  };
}

function createFakeRedis(overrides: Partial<NasReceiverRedis> = {}) {
  const writes: NasStreamWriteInput[] = [];
  const hostDrops: { host: string; reason: NasHostDropReason }[] = [];
  const globalDrops: NasGlobalDropReason[] = [];
  const hostConns = new Map<string, number>();
  let globalConns = 0;

  const redis: NasReceiverRedis = {
    async writeMessage(input) {
      writes.push(input);
    },
    async recordHostDrop(host, reason) {
      hostDrops.push({ host, reason });
    },
    async recordGlobalDrop(reason) {
      globalDrops.push(reason);
    },
    async adjustHostConnections(host, delta) {
      hostConns.set(host, Math.max(0, (hostConns.get(host) ?? 0) + delta));
    },
    async setGlobalConnections(count) {
      globalConns = count;
    },
    async ping() {
      return undefined;
    },
    async quit() {
      return undefined;
    },
    ...overrides,
  };

  return { redis, writes, hostDrops, globalDrops, hostConns, getGlobalConns: () => globalConns };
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
    tlsHandshakeTimeoutMs: 5000,
    idleTimeoutMs: 60_000,
    eventsMaxLen: 500_000,
    filesMaxLen: 200_000,
    redisMaxInflight: 64,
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
    let malformed = 0;
    const framer = new SyslogFramer({
      maxMessageBytes: 1024,
      onFrame: (f) => frames.push(f),
      onMalformed: () => malformed++,
    });

    const m1 = '<134>1 2026-12-15T09:00:00+08:00 GSMC-NAS System - - - msg one';
    const m2 = '<134>Dec 15 09:00:01 GSMC-NAS WinFileService: Event: Delete';
    const m3 = '<134>1 2026-12-15T09:00:02+08:00 GSMC-NAS System - - - msg three';

    const stream = Buffer.concat([
      encodeOctetFrame(m1),
      Buffer.from(`${m2}\r\n`, 'utf8'),
      encodeOctetFrame(m3),
    ]);

    // 刻意切成 5 bytes 一個小片段(跨長度前綴、跨換行、黏包)
    for (let i = 0; i < stream.length; i += 5) {
      framer.push(stream.subarray(i, i + 5));
    }
    framer.flush();

    assert.equal(malformed, 0);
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

  it('錯誤長度前綴(0、過大、非數字)觸發 malformed 並跳到下一行對齊', () => {
    const frames: SyslogFrame[] = [];
    let malformed = 0;
    const framer = new SyslogFramer({
      maxMessageBytes: 512,
      maxOctetFrameBytes: 4096,
      onFrame: (f) => frames.push(f),
      onMalformed: () => malformed++,
    });

    const good = '<134>Dec 15 09:00:05 GSMC-NAS System: recovered';
    framer.push(Buffer.from(`0 bad\n99999999 too-big\n12x malformed\n${good}\n`, 'utf8'));

    assert.equal(malformed, 3);
    assert.equal(frames.length, 1);
    assert.equal(frames[0]!.raw, good);
  });
});

describe('parseSyslogHeader 與 classifyNasStream', () => {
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

  it('分流:檔案傳輸進 files,其餘與認不出來的進 events', () => {
    const fileByApp = parseSyslogHeader('<134>1 2026-12-15T09:00:00+08:00 GSMC-NAS WinFileService - - - Event: Delete, Path: /S/a');
    const fileByMsg = parseSyslogHeader('<134>Dec 15 09:00:00 GSMC-NAS synolog: File Transfer Event: Rename Path: /S/a -> /S/b');
    const connEvt = parseSyslogHeader('<134>Dec 15 09:00:00 GSMC-NAS Connection: User [user01] from [10.10.1.1] signed in to [DSM]');
    const unknownEvt = parseSyslogHeader('<134>1 2026-12-15T09:00:00+08:00 GSMC-NAS CustomPkg - - - something unknown');

    assert.equal(classifyNasStream(fileByApp!), 'files');
    assert.equal(classifyNasStream(fileByMsg!), 'files');
    assert.equal(classifyNasStream(connEvt!), 'events');
    assert.equal(classifyNasStream(unknownEvt!), 'events');
  });
});

describe('loadNasReceiverConfig 設定驗證', () => {
  it('缺必要設定、test/prod 開明文、明文機密環境變數皆啟動失敗', () => {
    assert.throws(() => loadNasReceiverConfig({}), NasReceiverConfigError);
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
          NAS_ALLOW_PLAINTEXT: '1',
        }),
      /不允許明文/,
    );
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

describe('createNasReceiverServer TLS、白名單、速率、連線上限與日誌安全', () => {
  it('TLS 接收、拒絕明文連線、丟棄非白名單主機,且日誌絕不含訊息內容或攻擊者主機名', async () => {
    const fake = createFakeRedis();
    const logs: string[] = [];
    const log: Log = (level, msg, extra) => logs.push(JSON.stringify({ level, msg, ...extra }));

    const srv = createNasReceiverServer({ config: baseConfig(pki), redis: fake.redis, log, logThrottleMs: 0 });
    const port = await srv.listen(0, '127.0.0.1');

    try {
      // 1. 明文連線應被 TLS 伺服器拒絕並計入 tlsErrors
      await new Promise<void>((resolve) => {
        const plain = net.connect({ host: '127.0.0.1', port }, () => {
          plain.write('<134>Dec 15 09:00:00 GSMC-NAS System: SECRET_PLAINTEXT_TOKEN\n');
        });
        plain.on('error', () => undefined);
        plain.on('close', () => resolve());
      });

      // 2. 正確 TLS 連線送白名單 + 非白名單 + 檔案類訊息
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
      assert.equal(fake.writes[0]!.host, 'GSMC-NAS'); // 大小寫正規化為白名單名稱
      assert.equal(fake.writes[0]!.stream, 'events');
      assert.equal(fake.writes[1]!.stream, 'files');
      assert.ok(fake.globalDrops.includes('unallowedHost'));
      assert.ok(fake.globalDrops.includes('tlsError'));
      // 非白名單主機不可出現在任何 hostConns 或日誌
      assert.equal(fake.hostConns.has(attackerHost), false);
      const allLogs = logs.join('\n');
      assert.equal(allLogs.includes(secretPayload), false);
      assert.equal(allLogs.includes('SECRET_PLAINTEXT_TOKEN'), false);
      assert.equal(allLogs.includes(attackerHost), false);
    } finally {
      await srv.close();
    }
  });

  it('雙向 TLS(requireClientCert=true):未帶用戶端憑證被拒,帶合法憑證成功', async () => {
    const fake = createFakeRedis();
    const cfg = baseConfig(pki, {
      tls: { cert: pki.serverCert, key: pki.serverKey, clientCa: pki.caCert, requireClientCert: true },
    });
    const srv = createNasReceiverServer({ config: cfg, redis: fake.redis, log: () => undefined });
    const port = await srv.listen(0, '127.0.0.1');

    try {
      // 未帶用戶端憑證 → 握手失敗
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

      // 帶合法用戶端憑證 → 成功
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

  it('速率上限與同時連線數上限生效', async () => {
    const fake = createFakeRedis();
    const fixedNow = 1_765_760_400_000;
    const cfg = baseConfig(pki, { maxMessagesPerSec: 3, maxConnections: 1 });
    const srv = createNasReceiverServer({ config: cfg, redis: fake.redis, log: () => undefined, now: () => fixedNow });
    const port = await srv.listen(0, '127.0.0.1');

    try {
      const s1 = await new Promise<tls.TLSSocket>((resolve, reject) => {
        const sock = tls.connect({ host: '127.0.0.1', port, ca: pki.caCert, rejectUnauthorized: true }, () => resolve(sock));
        sock.once('error', reject);
      });

      // 第 2 條連線超過 maxConnections=1 應被立即關閉
      await new Promise<void>((resolve) => {
        const s2 = tls.connect({ host: '127.0.0.1', port, ca: pki.caCert, rejectUnauthorized: true });
        s2.on('error', () => undefined);
        s2.on('close', () => resolve());
      });

      // 在同一秒內送 5 筆:只收 3 筆,丟棄 2 筆
      for (let i = 0; i < 5; i++) {
        s1.write(`<134>Dec 15 09:00:00 GSMC-NAS System: msg-${i}\n`);
      }
      await new Promise<void>((resolve) => {
        s1.end();
        s1.once('close', () => resolve());
      });

      await srv.flushPending();
      const c = srv.counters();
      assert.equal(c.rejectedConnections, 1);
      assert.equal(c.received, 3);
      assert.equal(c.droppedRateLimited, 2);
      assert.equal(fake.hostDrops.filter((d) => d.reason === 'rateLimited').length, 2);
    } finally {
      await srv.close();
    }
  });
});

describe('createNasMirror 正式區轉送測試區', () => {
  it('正常走 TLS 驗證憑證轉送原始訊息(不改 HOSTNAME)', async () => {
    const targetRedis = createFakeRedis();
    const targetSrv = createNasReceiverServer({
      config: baseConfig(pki),
      redis: targetRedis.redis,
      log: () => undefined,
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
      await new Promise((r) => setTimeout(r, 50));
      await targetSrv.flushPending();

      assert.equal(mirror.stats().sent, 1);
      assert.equal(mirror.stats().failed, 0);
      assert.equal(targetRedis.writes.length, 1);
      assert.equal(targetRedis.writes[0]!.raw, raw);
      assert.equal(targetRedis.writes[0]!.host, 'GSMC-NAS');
    } finally {
      await mirror.close();
      await targetSrv.close();
    }
  });

  it('佇列滿(筆數與位元組上限)丟棄並計數,且失敗時最多重試 1 次', async () => {
    let attempts = 0;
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
          await new Promise<void>((r) => {
            releaseFirst = r;
          });
        }
        throw new Error('TIMEOUT');
      },
    });

    try {
      assert.equal(mirror.enqueue({ host: 'GSMC-NAS', raw: '<134>Dec 15 09:00:00 GSMC-NAS System: 1' }), true);
      await new Promise((r) => setTimeout(r, 10));
      // 第 1 筆正在處理,佇列再放 2 筆就滿,第 4 筆應被丟棄
      assert.equal(mirror.enqueue({ host: 'GSMC-NAS', raw: '<134>Dec 15 09:00:00 GSMC-NAS System: 2' }), true);
      assert.equal(mirror.enqueue({ host: 'GSMC-NAS', raw: '<134>Dec 15 09:00:00 GSMC-NAS System: 3' }), true);
      assert.equal(mirror.enqueue({ host: 'GSMC-NAS', raw: '<134>Dec 15 09:00:00 GSMC-NAS System: 4' }), false);

      releaseFirst();
      await mirror.drain();
      const s = mirror.stats();
      assert.equal(s.dropped, 1);
      assert.equal(s.failed, 3);
      assert.equal(s.retried, 3); // 每筆各重試 1 次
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
