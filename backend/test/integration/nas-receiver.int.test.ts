/**
 * NS-5 整合測試(真 Redis 7.4;CI check:ingest-int 或本機一次性 Redis 容器):
 *   只需 INT_REDIS_URL(只接受 127.0.0.1 / localhost)。
 *   驗證:
 *     - 寫入 netops:nas:log:events 與 netops:nas:log:files 兩條 Stream(欄位 host、receivedAt、raw)
 *     - MINID ~ 保留期修剪(events 2 天、files 2 小時)與 MAXLEN ~ 上限保護
 *     - 狀態鍵 netops:nas:status:{host}、netops:nas:hosts 與固定鍵 netops:nas:status:_dropped(非白名單主機不可組鍵)
 */
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import { Redis } from 'ioredis';
import {
  createNasReceiverRedis,
  NAS_EVENTS_RETENTION_MS,
  NAS_FILES_RETENTION_MS,
  NAS_KEYS,
  type NasReceiverRedis,
} from '../../src/infra/redis/nas-receiver.js';

const REDIS_URL = process.env.INT_REDIS_URL ?? '';
const local = (u: string) => /^redis:\/\/(127\.0\.0\.1|localhost)(:\d+)?(\/|$)/.test(u);
if (!local(REDIS_URL)) {
  throw new Error('整合測試只連本機一次性容器:請設定 INT_REDIS_URL(redis://127.0.0.1:<port>/0)');
}

const HOST = `IT-NAS-${randomBytes(4).toString('hex').toUpperCase()}`;
let rawRedis: Redis;
let nasRedis: NasReceiverRedis;

before(async () => {
  rawRedis = new Redis(REDIS_URL, { maxRetriesPerRequest: 1, connectTimeout: 5_000 });
  nasRedis = createNasReceiverRedis(rawRedis, { eventsMaxLen: 50, filesMaxLen: 50 });
  await nasRedis.ping();
});

after(async () => {
  if (rawRedis) {
    await rawRedis.del(NAS_KEYS.status(HOST)).catch(() => undefined);
    await rawRedis.srem(NAS_KEYS.hosts, HOST).catch(() => undefined);
    await rawRedis.quit().catch(() => undefined);
  }
});

describe('NS-5 NasReceiverRedis 真 Redis 整合測試', () => {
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

  it('保留期修剪(MINID ~:events 2 天、files 2 小時)正常移除過期條目', async () => {
    const now = Date.now();
    // 塞入明顯過期的 ID(events 超過 2 天、files 超過 2 小時)
    const oldEventId = `${now - NAS_EVENTS_RETENTION_MS - 3_600_000}-0`;
    const oldFileId = `${now - NAS_FILES_RETENTION_MS - 600_000}-0`;

    // 用獨立測試用清理:先記下目前最舊 ID 確認寫入的過期資料會被修剪(MINID ~ 採近似修剪,填足夠多筆確保跨 listpack 節點)
    const pipe = rawRedis.pipeline();
    for (let i = 0; i < 200; i++) {
      pipe.xadd(NAS_KEYS.events, `${Number(oldEventId.split('-')[0]) + i}-0`, 'host', HOST, 'receivedAt', 'old', 'raw', `old-ev-${i}`);
      pipe.xadd(NAS_KEYS.files, `${Number(oldFileId.split('-')[0]) + i}-0`, 'host', HOST, 'receivedAt', 'old', 'raw', `old-file-${i}`);
    }
    // 舊條目若比現有最大 ID 小會報錯,因此我們清空兩條 Stream 後重測(此容器為一次性測試容器)
    await rawRedis.del(NAS_KEYS.events, NAS_KEYS.files);
    await pipe.exec();

    assert.equal(await rawRedis.xlen(NAS_KEYS.events), 200);
    assert.equal(await rawRedis.xlen(NAS_KEYS.files), 200);

    const iso = new Date(now).toISOString();
    await nasRedis.writeMessage({ stream: 'events', host: HOST, receivedAt: iso, raw: 'fresh-ev', truncated: false, nowMs: now });
    await nasRedis.writeMessage({ stream: 'files', host: HOST, receivedAt: iso, raw: 'fresh-file', truncated: false, nowMs: now });

    // 經過 MINID ~ + MAXLEN ~(50) 修剪後,總筆數應遠小於原本的 201 筆,且最新一筆保留
    const lenEv = await rawRedis.xlen(NAS_KEYS.events);
    const lenFile = await rawRedis.xlen(NAS_KEYS.files);
    assert.ok(lenEv <= 100, `events 應被修剪,實際長度 ${lenEv}`);
    assert.ok(lenFile <= 100, `files 應被修剪,實際長度 ${lenFile}`);
    const latestEv = await rawRedis.xrevrange(NAS_KEYS.events, '+', '-', 'COUNT', 1);
    assert.ok(latestEv.length === 1);
    assert.ok(latestEv[0]![1].includes('fresh-ev'));
  });

  it('主機丟棄、固定鍵全域丟棄與連線數調整(不小於 0)', async () => {
    const iso = new Date().toISOString();
    await nasRedis.recordHostDrop(HOST, 'rateLimited', iso);
    await nasRedis.recordGlobalDrop('unallowedHost', iso);
    await nasRedis.adjustHostConnections(HOST, 1);
    await nasRedis.adjustHostConnections(HOST, -1);
    await nasRedis.adjustHostConnections(HOST, -1); // 不應變成負數
    await nasRedis.setGlobalConnections(2);

    const hostStatus = await rawRedis.hgetall(NAS_KEYS.status(HOST));
    assert.equal(hostStatus.dropped, '1');
    assert.equal(hostStatus.rateLimited, '1');
    assert.equal(hostStatus.connections, '0');

    const droppedStatus = await rawRedis.hgetall(NAS_KEYS.dropped);
    assert.ok(Number(droppedStatus.unallowedHost) >= 1);
    assert.equal(droppedStatus.activeConnections, '2');
  });
});
