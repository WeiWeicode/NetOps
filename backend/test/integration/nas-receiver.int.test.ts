/**
 * NS-5 整合測試(真 Redis 7.4;CI check:ingest-int 或本機一次性 Redis 容器):
 *   只需 INT_REDIS_URL(只接受 127.0.0.1 / localhost)。
 *   驗證:
 *     - M1: 透過 connectNasReceiverRedis(enableOfflineQueue: false) + startNasReceiver 連真 Redis 啟動並產生存活檔
 *     - 寫入 netops:nas:log:events 與 netops:nas:log:files 兩條 Stream(欄位 host、receivedAt、raw)
 *     - 建議 10: 使用預設 maxLen 驗證 MINID ~ 保留期差異(events 2 天保留 3 小時前、修掉 2 天又 1 小時前;files 2 小時兩組都修掉)
 *     - M2 + 建議 5: 批次狀態鍵 netops:nas:status:{host}、netops:nas:hosts、_dropped、_mirror
 *     - 啟動重設背壓 paused 旗標:已存在的狀態 Hash 寫回 0,不存在的主機不建立空鍵
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { Redis } from 'ioredis';
import {
  createNasReceiverRedis,
  NAS_EVENTS_RETENTION_MS,
  NAS_FILES_RETENTION_MS,
  NAS_KEYS,
  type NasReceiverRedis,
} from '../../src/infra/redis/nas-receiver.js';
import { startNasReceiver } from '../../src/nas-receiver/main.js';

const REDIS_URL = process.env.INT_REDIS_URL ?? '';
const local = (u: string) => /^redis:\/\/(127\.0\.0\.1|localhost)(:\d+)?(\/|$)/.test(u);
if (!local(REDIS_URL)) {
  throw new Error('整合測試只連本機一次性容器:請設定 INT_REDIS_URL(redis://127.0.0.1:<port>/0)');
}

const HOST = `IT-NAS-${randomBytes(4).toString('hex').toUpperCase()}`;
let rawRedis: Redis;
let nasRedis: NasReceiverRedis;
let tmpDir: string;

before(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'netops-nas-int-'));
  rawRedis = new Redis(REDIS_URL, { maxRetriesPerRequest: 1, connectTimeout: 5_000 });
  // 建議 10: 使用預設 maxLen(15,000),不靠小 maxLen 掩蓋 MINID 修剪驗證
  nasRedis = createNasReceiverRedis(rawRedis);
  await nasRedis.waitReady(5_000);
  await nasRedis.ping();
});

after(async () => {
  if (rawRedis) {
    await rawRedis.del(NAS_KEYS.status(HOST), NAS_KEYS.mirror).catch(() => undefined);
    await rawRedis.srem(NAS_KEYS.hosts, HOST).catch(() => undefined);
    await rawRedis.quit().catch(() => undefined);
  }
  if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('NS-5 NasReceiverRedis 與 main.ts 真 Redis 整合測試', () => {
  it('M1: 使用真實 connectNasReceiverRedis(enableOfflineQueue=false) 呼叫 startNasReceiver 正常啟動並產生存活檔', async () => {
    const keyPath = path.join(tmpDir, 's.key');
    const certPath = path.join(tmpDir, 's.crt');
    execFileSync(
      'openssl',
      ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', keyPath, '-out', certPath, '-days', '1', '-subj', '/CN=127.0.0.1'],
      { stdio: 'pipe' },
    );
    const aliveFile = path.join(tmpDir, 'nas-int.alive');
    const running = await startNasReceiver({
      config: {
        gwEnv: 'test',
        redisUrl: REDIS_URL,
        release: 'int',
        allowedHosts: new Map([[HOST.toLowerCase(), HOST]]),
        tls: { cert: fs.readFileSync(certPath), key: fs.readFileSync(keyPath), clientCa: null, requireClientCert: false },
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
      },
      port: 0,
      host: '127.0.0.1',
      aliveFile,
      aliveIntervalMs: 60_000,
      statusFlushIntervalMs: 60_000,
      log: () => undefined,
    });
    try {
      assert.ok(running.port > 0);
      assert.equal(fs.existsSync(aliveFile), true);
    } finally {
      await running.stop();
    }
  });

  it('寫入兩條 Stream(events / files)並更新 status Hash 與 hosts Set', async () => {
    const now = Date.now();
    const iso = new Date(now).toISOString();
    const rawEvt = `<134>1 ${iso} ${HOST} Connection - - - User [user01] signed in to [DSM]`;
    const rawFile = `<134>1 ${iso} ${HOST} WinFileService - - - Event: Delete Path: /TEST/a.txt`;

    await nasRedis.writeMessage({ stream: 'events', host: HOST, receivedAt: iso, raw: rawEvt, truncated: false, nowMs: now });
    await nasRedis.writeMessage({ stream: 'files', host: HOST, receivedAt: iso, raw: rawFile, truncated: true, nowMs: now });

    const evEntries = await rawRedis.xrevrange(NAS_KEYS.events, '+', '-', 'COUNT', 5);
    const fileEntries = await rawRedis.xrevrange(NAS_KEYS.files, '+', '-', 'COUNT', 5);

    const parseFields = (arr: string[]) => {
      const out: Record<string, string> = {};
      for (let i = 0; i < arr.length; i += 2) out[arr[i]!] = arr[i + 1]!;
      return out;
    };

    const hitEvt = evEntries.map(([, f]) => parseFields(f)).find((f) => f.host === HOST);
    const hitFile = fileEntries.map(([, f]) => parseFields(f)).find((f) => f.host === HOST);
    assert.ok(hitEvt);
    assert.equal(hitEvt.raw, rawEvt);
    assert.equal(hitEvt.receivedAt, iso);
    assert.ok(hitFile);
    assert.equal(hitFile.raw, rawFile);

    const status = await rawRedis.hgetall(NAS_KEYS.status(HOST));
    assert.equal(status.lastReceivedAt, iso);
    assert.equal(status.received, '2');
    assert.equal(status.receivedEvents, '1');
    assert.equal(status.receivedFiles, '1');
    assert.equal(status.truncated, '1');

    const isMember = await rawRedis.sismember(NAS_KEYS.hosts, HOST);
    assert.equal(isMember, 1);
  });

  it('建議 10: 以預設 maxLen 驗證 MINID ~ 保留期差異(events 2 天 vs files 2 小時)', async () => {
    const now = Date.now();
    // 兩組時間: A = 2 天又 1 小時前(兩條 Stream 都應修掉)、B = 3 小時前(events 保留、files 修掉)
    const tTooOld = now - NAS_EVENTS_RETENTION_MS - 3_600_000;
    const tThreeHoursAgo = now - NAS_FILES_RETENTION_MS - 3_600_000;

    await rawRedis.del(NAS_KEYS.events, NAS_KEYS.files);
    const pipe = rawRedis.pipeline();
    // 每組寫入 150 筆(超過 Redis stream-node-max-entries=100,讓近似 MINID ~ 確實能清掉整個舊 listpack 節點)
    for (let i = 0; i < 150; i++) {
      pipe.xadd(NAS_KEYS.events, `${tTooOld + i}-0`, 'host', HOST, 'receivedAt', 'too-old', 'raw', `too-old-ev-${i}`);
      pipe.xadd(NAS_KEYS.files, `${tTooOld + i}-0`, 'host', HOST, 'receivedAt', 'too-old', 'raw', `too-old-file-${i}`);
    }
    for (let i = 0; i < 150; i++) {
      pipe.xadd(NAS_KEYS.events, `${tThreeHoursAgo + i}-0`, 'host', HOST, 'receivedAt', '3h-ago', 'raw', `3h-ev-${i}`);
      pipe.xadd(NAS_KEYS.files, `${tThreeHoursAgo + i}-0`, 'host', HOST, 'receivedAt', '3h-ago', 'raw', `3h-file-${i}`);
    }
    await pipe.exec();

    assert.equal(await rawRedis.xlen(NAS_KEYS.events), 300);
    assert.equal(await rawRedis.xlen(NAS_KEYS.files), 300);

    const iso = new Date(now).toISOString();
    await nasRedis.writeMessage({ stream: 'events', host: HOST, receivedAt: iso, raw: 'fresh-ev', truncated: false, nowMs: now });
    await nasRedis.writeMessage({ stream: 'files', host: HOST, receivedAt: iso, raw: 'fresh-file', truncated: false, nowMs: now });

    // events(2 天保留): 2 天又 1 小時前的舊節點被修掉,但 3 小時前的 150 筆必須保留
    const lenEv = await rawRedis.xlen(NAS_KEYS.events);
    assert.ok(lenEv >= 151 && lenEv < 301, `events 應保留 3 小時前並修掉 2 天前,實際長度 ${lenEv}`);
    const evHas3h = (await rawRedis.xrange(NAS_KEYS.events, `${tThreeHoursAgo}-0`, `${tThreeHoursAgo + 149}-0`, 'COUNT', 1)).length > 0;
    assert.equal(evHas3h, true);

    // files(2 小時保留): 兩組(2 天前與 3 小時前)都應被修掉,遠小於 150 筆
    const lenFile = await rawRedis.xlen(NAS_KEYS.files);
    assert.ok(lenFile < 150, `files 應修掉 2 天前與 3 小時前,實際長度 ${lenFile}`);
  });

  it('M2 + 建議 5: 批次沖洗主機丟棄、全域丟棄、連線數與轉送統計 _mirror', async () => {
    const iso = new Date().toISOString();
    await nasRedis.flushHostStatus(HOST, { rateLimited: 25, redisError: 2 }, iso, 1);
    await nasRedis.flushGlobalStatus({ unallowedHost: 10, malformed: 3 }, iso, 2);
    await nasRedis.writeMirrorStats({
      sent: 42,
      failed: 1,
      dropped: 0,
      retried: 1,
      queuedItems: 0,
      queuedBytes: 0,
      updatedAt: iso,
    });

    const hostStatus = await rawRedis.hgetall(NAS_KEYS.status(HOST));
    assert.equal(hostStatus.dropped, '27');
    assert.equal(hostStatus.rateLimited, '25');
    assert.equal(hostStatus.redisErrors, '2');
    assert.equal(hostStatus.connections, '1');

    const droppedStatus = await rawRedis.hgetall(NAS_KEYS.dropped);
    assert.ok(Number(droppedStatus.unallowedHost) >= 10);
    assert.ok(Number(droppedStatus.malformed) >= 3);
    assert.equal(droppedStatus.activeConnections, '2');

    const mirrorStatus = await rawRedis.hgetall(NAS_KEYS.mirror);
    assert.equal(mirrorStatus.sent, '42');
    assert.equal(mirrorStatus.failed, '1');
    assert.equal(mirrorStatus.updatedAt, iso);
  });

  it('resetPausedFlags: 殘留 paused=1 寫回 0、其他欄位不動,從未送過 log 的主機不建立狀態鍵', async () => {
    const neverSeen = `${HOST}-NEVER`;
    await rawRedis.del(NAS_KEYS.status(neverSeen));
    await nasRedis.flushHostStatus(HOST, {}, null, 0, { paused: true, pausedMsDelta: 1500 });
    assert.equal(await rawRedis.hget(NAS_KEYS.status(HOST), 'paused'), '1');

    await nasRedis.resetPausedFlags([HOST, neverSeen, HOST]);

    assert.equal(await rawRedis.hget(NAS_KEYS.status(HOST), 'paused'), '0');
    assert.ok(Number(await rawRedis.hget(NAS_KEYS.status(HOST), 'pausedMs')) >= 1500);
    assert.equal(await rawRedis.exists(NAS_KEYS.status(neverSeen)), 0);
  });
});
