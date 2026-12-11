/**
 * AD-1 整合測試:真 Redis 7.4 + 真 ClickHouse 26.3(CI check:ingest-int 的一次性容器;deploy/clickhouse 的 schema 與 migrations/005)。
 *   INT_REDIS_URL、INT_CLICKHOUSE_URL(127.0.0.1)、INT_CLICKHOUSE_PASSWORD_FILE(netops_writer)、INT_CLICKHOUSE_COLD_PASSWORD_FILE(netops_cold)、
 *   INT_AD_ARCHIVE_DIR(主機目錄;ClickHouse 容器唯讀掛在 user_files/ad-archive,同 Compose)
 * 驗證:
 *   - 接收端 Lua 水位:重送同一批、重送多了新事件、兩個相同請求同時到,Stream 都不重複;log_epoch 換世代照收(M2、H4)
 *   - 接收端 → Stream → netops-ingest → ad_events 的欄位;ad_heat_5m / 1h / 1d 物化檢視的計數與 Top 來源
 *   - ingest 寫入後、ACK 前重啟:重讀同一批,ad_events 與 ad_heat_* 都不重複(M2)
 *   - Parquet 冷歸檔:ad-archive/YYYY/ad_events_YYYY-MM-DD.parquet 列數 = 來源、manifest table_name = 'ad'
 * 每次執行用唯一的 DC 名稱(computer)區分自己的列;彙總表不分 DC,比對執行前後的差值。
 */
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { gzipSync } from 'node:zlib';
import { Redis } from 'ioredis';
import { buildAdReceiverApp } from '../../src/ad-receiver/app.js';
import { createAdMirror } from '../../src/ad-receiver/mirror.js';
import { parseTokenTable, sha256Hex } from '../../src/ad-receiver/tokens.js';
import { AD_ARCHIVE_KIND_LIST, addDays, createArchiveWriterClient, createColdFileClient, taipeiDay } from '../../src/infra/clickhouse/archive.js';
import { createClickHouseWriter } from '../../src/infra/clickhouse/index.js';
import { AD_KEYS, createAdReceiverRedis, type AdReceiverRedis } from '../../src/infra/redis/ad-receiver.js';
import { AD_DIR_GROUP, createAdDirectoryRedis } from '../../src/infra/redis/ad-directory.js';
import { createColdLock, type ColdLockClient } from '../../src/infra/redis/cold-lock.js';
import { createIngestRedis, type IngestRedis } from '../../src/infra/redis/ingest.js';
import { ARCHIVE_MARKER, Archiver } from '../../src/ingest/archive.js';
import { Writer } from '../../src/ingest/writer.js';
import { msg4625 } from '../fixtures/fake-ad-receiver.js';

const REDIS_URL = process.env.INT_REDIS_URL ?? '';
const CH_URL = process.env.INT_CLICKHOUSE_URL ?? '';
const AD_ARCHIVE_DIR = process.env.INT_AD_ARCHIVE_DIR ?? '';
const local = (u: string) => /^(redis|http):\/\/(127\.0\.0\.1|localhost)(:\d+)?(\/|$)/.test(u);
if (!local(REDIS_URL) || !local(CH_URL) || !AD_ARCHIVE_DIR || !path.isAbsolute(AD_ARCHIVE_DIR))
  throw new Error('整合測試只連本機一次性容器:請設定 INT_REDIS_URL、INT_CLICKHOUSE_URL(127.0.0.1)與 INT_AD_ARCHIVE_DIR(絕對路徑)');
const secret = (k: string) => fs.readFileSync(process.env[k] ?? '', 'utf8').trim();
const writerCfg = { url: CH_URL, user: 'netops_writer', password: secret('INT_CLICKHOUSE_PASSWORD_FILE') };
const ch = createClickHouseWriter(writerCfg);

/** 這次執行專用的 DC 與 Token(一次性,不是任何環境的 Token) */
const DC = `IT-${randomBytes(4).toString('hex').toUpperCase()}`;
const TOKEN = randomBytes(32).toString('hex');
const tokens = parseTokenTable(`${DC} it.local ${sha256Hex(TOKEN)}\n`);
const D = addDays(taipeiDay(Date.now()), -1);
const evTime = (hh: string, mm: number) => `${D}T${hh}:${String(mm).padStart(2, '0')}:00.000+08:00`;

let r1: Redis;
let r2: Redis;
let r3: Redis;
let recv: AdReceiverRedis;
let ingest: IngestRedis;

async function query<T = Record<string, unknown>>(sql: string, params: Record<string, string> = {}): Promise<T[]> {
  const u = new URL(CH_URL);
  u.searchParams.set('query', `${sql} FORMAT JSONEachRow`);
  for (const [k, v] of Object.entries(params)) u.searchParams.set(`param_${k}`, v);
  const res = await fetch(u, { method: 'POST', headers: { 'X-ClickHouse-User': writerCfg.user, 'X-ClickHouse-Key': writerCfg.password } });
  const text = await res.text();
  if (!res.ok) throw new Error(text.split('\n', 1)[0]);
  return text.trim() ? text.trim().split('\n').map((l) => JSON.parse(l) as T) : [];
}
const adCount = async () => Number((await query<{ c: string }>('SELECT count() AS c FROM netops.ad_events WHERE computer = {dc:String}', { dc: DC }))[0]!.c);
/** 某一天所有 ad_heat_<g> 的合計(彙總表不分 DC:比對前後差值) */
const heat = async (g: '5m' | '1h' | '1d') =>
  (
    await query<{ t: string; f: string; l: string }>(
      `SELECT sum(total_events) AS t, sum(fail_logons) AS f, sum(lockouts) AS l FROM netops.ad_heat_${g} WHERE toDate(bucket) = toDate({d:String})`,
      { d: D },
    )
  ).map((x) => [Number(x.t), Number(x.f), Number(x.l)])[0] ?? [0, 0, 0];

const app = () => buildAdReceiverApp({ tokens, redis: recv, log: () => undefined });
const post = (a: ReturnType<typeof app>, events: unknown[]) =>
  a.inject({ method: 'POST', url: '/ad/v1/logs', headers: { 'content-type': 'application/json', 'x-netops-ad-token': TOKEN }, payload: JSON.stringify({ computer: DC, domain: 'it.local', events }) });
const ev = (recordId: number, over: Record<string, unknown> = {}) => ({
  time: evTime('10', recordId % 60),
  channel: 'Security',
  eventId: 4625,
  recordId,
  logEpoch: 0,
  level: 'Audit Failure',
  provider: 'Microsoft-Windows-Security-Auditing',
  message: msg4625(`it-user-${recordId % 3}`, '10.88.0.7'),
  ...over,
});

/** ingest 讀到沒有新資料為止 */
async function drain(w: Writer) {
  const stop = new AbortController();
  await w.drainPending(stop.signal);
  for (let i = 0; i < 20; i++) if ((await w.cycle(stop.signal)) === 0) break;
}
const writer = (redis: IngestRedis = ingest, wait?: (ms: number, s: AbortSignal) => Promise<void>) => new Writer(redis, ch, { batchMs: 300, batchMax: 5000 }, wait, undefined, ['ad']);

before(async () => {
  r1 = new Redis(REDIS_URL);
  r2 = new Redis(REDIS_URL);
  r3 = new Redis(REDIS_URL);
  // 只清 AD 的鍵(同一個 Redis 也跑 PA 的整合測試)
  await r1.del(
    AD_KEYS.log,
    AD_KEYS.directory,
    AD_KEYS.directoryResync('it.local'),
    AD_KEYS.directoryResyncCooldown('it.local'),
    AD_KEYS.hwm(DC),
    AD_KEYS.heartbeat(DC),
    AD_KEYS.computers,
    AD_KEYS.agentEvents,
    'netops:cold:lock',
  );
  recv = createAdReceiverRedis(r3);
  ingest = createIngestRedis(r1, r2);
  await ch.ping();
});
after(async () => {
  await ingest.quit();
  await recv.quit();
});

describe('AD 接收端:Lua 水位去重(真 Redis)', () => {
  it('重送同一批、重送多了新事件、相同請求同時到:Stream 都不重複;換世代照收', async () => {
    const a = app();
    const before = await r1.xlen(AD_KEYS.log);
    assert.equal((await post(a, [ev(1), ev(2), ev(3)])).json().accepted, 3);
    assert.deepEqual((await post(a, [ev(1), ev(2), ev(3)])).json().duplicates, 3);
    const more = (await post(a, [ev(2), ev(3), ev(4), ev(5)])).json();
    assert.deepEqual([more.accepted, more.duplicates], [2, 2]);
    const both = await Promise.all([post(a, [ev(6), ev(7)]), post(a, [ev(6), ev(7)])]);
    assert.equal(both.reduce((n, r) => n + r.json().accepted, 0), 2);
    // Event Log 清除後重編號:log_epoch 1 從 1 開始
    assert.equal((await post(a, [ev(1, { logEpoch: 1 }), ev(2, { logEpoch: 1, eventId: 4740, message: '帳戶被鎖定' })])).json().accepted, 2);
    assert.equal((await r1.xlen(AD_KEYS.log)) - before, 9);
    assert.equal(await r1.hget(AD_KEYS.hwm(DC), 'Security:0'), '7');
    assert.ok((await r1.ttl(AD_KEYS.hwm(DC))) > 0);
    assert.ok(await r1.sismember(AD_KEYS.computers, DC));
    assert.equal(await r1.hget(AD_KEYS.heartbeat(DC), 'received'), '9');
  });

  it('心跳:Hash 整個換新但保留 received;回應帶目前世代與水位', async () => {
    const a = app();
    const r = await a.inject({
      method: 'POST',
      url: '/ad/v1/heartbeat',
      headers: { 'content-type': 'application/json', 'x-netops-ad-token': TOKEN },
      payload: JSON.stringify({ computer: DC, domain: 'it.local', agentVersion: '0.1.0', watchdogEvents: [{ type: 'agent_restarted', cause: 'hung' }] }),
    });
    assert.equal(r.statusCode, 200);
    assert.deepEqual(r.json().channels, { Security: { logEpoch: 1, lastRecordId: 2 } });
    const hb = await r1.hgetall(AD_KEYS.heartbeat(DC));
    assert.equal(hb.received, '9');
    assert.equal(hb.agentVersion, '0.1.0');
    assert.ok(hb.updatedAt);
    assert.equal(JSON.parse((await r1.lindex(AD_KEYS.agentEvents, 0))!).computer, DC);
  });

  it('心跳讀水位失敗(真 Redis WRONGTYPE)回 503,不回空的 channels、不寫心跳與 Watchdog 事件', async () => {
    const a = app();
    const key = AD_KEYS.hwm(DC);
    const backup = `${key}:it-backup`;
    // 前一個測試已建立水位;這裡不依賴它:有才備份
    const had = (await r1.exists(key)) === 1;
    if (had) await r1.rename(key, backup);
    const hb0 = await r1.hgetall(AD_KEYS.heartbeat(DC));
    const ev0 = await r1.llen(AD_KEYS.agentEvents);
    try {
      await r1.set(key, 'not-a-hash');
      const r = await a.inject({
        method: 'POST',
        url: '/ad/v1/heartbeat',
        headers: { 'content-type': 'application/json', 'x-netops-ad-token': TOKEN },
        payload: JSON.stringify({ computer: DC, domain: 'it.local', agentVersion: '0.1.1', watchdogEvents: [{ type: 'agent_restarted', cause: 'hung' }] }),
      });
      assert.equal(r.statusCode, 503);
      assert.equal(r.json().code, 'NETOPS_AD_UNAVAILABLE');
      assert.equal(r.json().channels, undefined);
      assert.doesNotMatch(r.body, /WRONGTYPE/);
      assert.deepEqual(await r1.hgetall(AD_KEYS.heartbeat(DC)), hb0);
      assert.equal(await r1.llen(AD_KEYS.agentEvents), ev0);
    } finally {
      await r1.del(key);
      if (had) await r1.rename(backup, key);
    }
  });

  it('AO-2b 目錄快照分段:gzip 寫入 netops:ad:dir、同 runId+segment 並行重送冪等、心跳原子消耗 directoryResync(真 Redis)', async () => {
    const a = app();
    const runId = `${DC}-20261210T030000Z-F1`;
    const payload = {
      schemaVersion: 1,
      computer: DC,
      domain: 'it.local',
      agentVersion: '0.2.0',
      sync: {
        kind: 'full',
        runId,
        snapshotId: runId,
        startedAt: '2026-12-10T03:00:00.000Z',
        namingContext: 'DC=it,DC=local',
        baseDn: 'DC=it,DC=local',
        dcDnsHostName: `${DC}.it.local`,
        invocationId: '6f1d2c3b-4a59-4e68-8f7a-0b1c2d3e4f50',
        highestCommittedUsn: 100,
        segment: 1,
        segmentCount: 1,
        totalObjects: 1,
      },
      objects: [
        {
          objectGuid: '13121110-1514-1716-1819-1a1b1c1d1e1f',
          objectClass: 'user',
          dn: 'CN=U1,OU=IT,DC=it,DC=local',
          samAccountName: 'U1',
          lockoutTime: null,
          unicodePwd: 'SHOULD_STRIP',
        },
      ],
    };
    const gz = gzipSync(Buffer.from(JSON.stringify(payload), 'utf8'));
    const sendDir = () =>
      a.inject({
        method: 'POST',
        url: '/ad/v1/directory',
        headers: { 'content-type': 'application/json', 'content-encoding': 'gzip', 'x-netops-ad-token': TOKEN },
        payload: gz,
      });

    const beforeLen = await r1.xlen(AD_KEYS.directory);
    const [rA, rB] = await Promise.all([sendDir(), sendDir()]);
    assert.equal(rA.statusCode, 200);
    assert.equal(rB.statusCode, 200);
    assert.equal([rA.json().accepted, rB.json().accepted].filter(Boolean).length, 1);
    assert.equal([rA.json().duplicate, rB.json().duplicate].filter(Boolean).length, 1);
    assert.equal((await r1.xlen(AD_KEYS.directory)) - beforeLen, 1);
    assert.ok((await r1.ttl(AD_KEYS.directorySegment(DC, runId, 1))) > 0);

    // 心跳原子消耗 directoryResync
    await r1.set(AD_KEYS.directoryResync('it.local'), '1', 'EX', 600);
    const hbNoDir = await a.inject({
      method: 'POST',
      url: '/ad/v1/heartbeat',
      headers: { 'content-type': 'application/json', 'x-netops-ad-token': TOKEN },
      payload: JSON.stringify({ computer: DC, domain: 'it.local' }),
    });
    assert.equal(hbNoDir.statusCode, 200);
    assert.equal(hbNoDir.json().directoryResync, undefined);
    assert.equal(await r1.exists(AD_KEYS.directoryResync('it.local')), 1);

    const hbWithDir = await a.inject({
      method: 'POST',
      url: '/ad/v1/heartbeat',
      headers: { 'content-type': 'application/json', 'x-netops-ad-token': TOKEN },
      payload: JSON.stringify({ computer: DC, domain: 'it.local', directory: { enabled: true, objectCount: 1 } }),
    });
    assert.equal(hbWithDir.statusCode, 200);
    assert.equal(hbWithDir.json().directoryResync, true);
    assert.equal(await r1.exists(AD_KEYS.directoryResync('it.local')), 0);

    // AO-2c:AdDirectoryRedis consumer group 讀取、pending 重啟接續、ack 與立即同步冷卻 Lua(真 Redis)
    const dirRedis = createAdDirectoryRedis(r1, r2);
    await dirRedis.ensureGroup();
    const batch = await dirRedis.readNew(10, 50);
    assert.equal(batch.length, 1);
    const pending = await dirRedis.readPending('0-0', 10);
    assert.equal(pending.length, 1);
    assert.equal(pending[0]!.id, batch[0]!.id);
    await dirRedis.ack([batch[0]!.id]);
    assert.equal((await dirRedis.readPending('0-0', 10)).length, 0);

    // requestResync 原子冷卻 + receiver 心跳消耗端到端
    const req1 = await dirRedis.requestResync('it.local', 60, 120);
    assert.deepEqual(req1, { accepted: true, retryAfterSec: 0 });
    const req2 = await dirRedis.requestResync('it.local', 60, 120);
    assert.equal(req2.accepted, false);
    assert.ok(req2.retryAfterSec >= 1 && req2.retryAfterSec <= 60);
    const st = await dirRedis.getResyncState('it.local');
    assert.equal(st.pending, true);
    assert.ok(st.cooldownRemainingSec > 0);
    assert.ok(AD_DIR_GROUP === 'dir-writer');
  });
});

describe('AD 寫入 ClickHouse(真 ClickHouse,migrations/005)', () => {
  it('Stream → ad_events 欄位;ad_heat_5m / 1h / 1d 物化檢視計數與 Top 來源', async () => {
    const h0 = await Promise.all([heat('5m'), heat('1h'), heat('1d')]);
    const w = writer();
    await w.init();
    await drain(w);
    assert.equal(await adCount(), 9);
    const row = (
      await query<Record<string, unknown>>(
        `SELECT toString(event_time) AS et, ad_domain, channel, event_id, log_epoch, toString(record_id) AS rid, level, account, IPv6NumToString(src_ip) AS ip, src_ip_raw, workstation, reason, is_issue, source
         FROM netops.ad_events WHERE computer = {dc:String} AND record_id = 4 AND log_epoch = 0`,
        { dc: DC },
      )
    )[0]!;
    assert.deepEqual(
      [row.et, row.ad_domain, row.channel, row.event_id, row.log_epoch, row.rid, row.level, row.account, row.ip, row.src_ip_raw, row.workstation, row.reason, row.is_issue, row.source],
      [`${D} 10:04:00`, 'it.local', 'Security', 4625, 0, '4', 'audit_failure', 'it-user-1', '::ffff:10.88.0.7', '10.88.0.7', 'PC-it-user-1', '不明的使用者名稱或錯誤密碼。', 1, 'agent'],
    );
    const h1 = await Promise.all([heat('5m'), heat('1h'), heat('1d')]);
    // 9 筆:8 筆 4625(登入失敗)+ 1 筆 4740(鎖定);三個粒度都要加到
    for (let i = 0; i < 3; i++) assert.deepEqual(h1[i]!.map((v, j) => v - h0[i]![j]!), [9, 8, 1], `粒度 ${i}`);
    const top = await query<{ ip: string }>(
      `SELECT IPv6NumToString(arrayJoin(topKIfMerge(3)(top_fail_src))) AS ip FROM netops.ad_heat_1d WHERE toDate(bucket) = toDate({d:String})`,
      { d: D },
    );
    assert.ok(top.some((x) => x.ip === '::ffff:10.88.0.7'), JSON.stringify(top));
  });

  it('ingest 寫入後、ACK 前重啟:重讀同一批,ad_events 與 ad_heat_* 都不重複(M2)', async () => {
    const a = app();
    assert.equal((await post(a, [ev(20), ev(21), ev(22)])).json().accepted, 3);
    const n0 = await adCount();
    const h0 = await Promise.all([heat('5m'), heat('1h'), heat('1d')]);
    // 第一個程序:寫進 ClickHouse 後 ACK 失敗,退避時被停止(模擬當機)
    const stop = new AbortController();
    const broken: IngestRedis = { ...ingest, ack: async () => Promise.reject(new Error('connection lost')) };
    const w1 = writer(broken, async () => stop.abort());
    await w1.init();
    await w1.cycle(stop.signal);
    assert.equal(await adCount(), n0 + 3);
    // 第二個程序:先補待處理清單(同一批、同一個 token)
    const w2 = writer();
    await w2.init();
    await drain(w2);
    assert.equal(await adCount(), n0 + 3, 'ad_events 沒有重複');
    const h1 = await Promise.all([heat('5m'), heat('1h'), heat('1d')]);
    for (let i = 0; i < 3; i++) assert.deepEqual(h1[i]!.map((v, j) => v - h0[i]![j]!), [3, 3, 0], `粒度 ${i} 沒有重複計數`);
    // Agent 再重送同一批:接收端擋下,ClickHouse 也不變
    assert.equal((await post(a, [ev(20), ev(21), ev(22)])).json().duplicates, 3);
    await drain(w2);
    assert.equal(await adCount(), n0 + 3);
    const dup = await query<{ c: string }>(
      'SELECT count() AS c FROM (SELECT channel, log_epoch, record_id FROM netops.ad_events WHERE computer = {dc:String} GROUP BY channel, log_epoch, record_id HAVING count() > 1)',
      { dc: DC },
    );
    assert.equal(Number(dup[0]!.c), 0);
  });
});

describe('AD 冷歸檔(真 ClickHouse,ad-archive)', () => {
  it('ad-archive/YYYY/ad_events_YYYY-MM-DD.parquet:列數 = 來源、manifest table_name = ad', async () => {
    fs.writeFileSync(path.join(AD_ARCHIVE_DIR, ARCHIVE_MARKER), '');
    const staging = fs.mkdtempSync(path.join(os.tmpdir(), 'netops-ad-int-'));
    try {
      const archiver = new Archiver(
        {
          ch: createArchiveWriterClient(writerCfg),
          cold: createColdFileClient({ url: CH_URL, user: 'netops_cold', password: secret('INT_CLICKHOUSE_COLD_PASSWORD_FILE') }),
          lock: createColdLock(r1 as unknown as ColdLockClient),
          log: () => undefined,
          lockWaitMs: 2000,
          pauseMs: 0,
          freeBytes: async () => 100 * 1024 ** 3,
        },
        { dir: AD_ARCHIVE_DIR, staging, keepDays: 14, alertDays: 2, ttlDays: { traffic: 3, threat: 3, ad: 3 }, maxBytes: 1024 ** 3, kinds: AD_ARCHIVE_KIND_LIST },
      );
      const e = await archiver.archiveOne('ad', D, new AbortController().signal);
      const file = path.join(AD_ARCHIVE_DIR, D.slice(0, 4), `ad_events_${D}.parquet`);
      assert.ok(fs.statSync(file).size > 0);
      assert.ok(e.rows >= 12, String(e.rows));
      assert.equal(e.path, `${D.slice(0, 4)}/ad_events_${D}.parquet`);
      const cold = createColdFileClient({ url: CH_URL, user: 'netops_cold', password: secret('INT_CLICKHOUSE_COLD_PASSWORD_FILE') });
      assert.equal(await cold.parquetCount('ad', D), e.rows);
      const m = (await cold.manifest([D])).find((x) => x.kind === 'ad');
      assert.deepEqual([m?.status, m?.rows], ['ok', e.rows]);
      // 這次的 DC 的列都在檔案裡(IP 轉成文字)
      const inFile = await query<{ c: string }>(`SELECT count() AS c FROM netops.ad_events WHERE computer = {dc:String}`, { dc: DC });
      assert.ok(Number(inFile[0]!.c) <= e.rows);
    } finally {
      fs.rmSync(staging, { recursive: true, force: true });
    }
  });
});

describe('AD 正式區轉送測試區(真 Redis 去重)', () => {
  it('正式區轉送事件與目錄分段到測試區;重送同一筆依真 Redis Lua 冪等去重不重複', async () => {
    const mirrorDc = `ITM-${randomBytes(4).toString('hex').toUpperCase()}`;
    const dcTok = randomBytes(32).toString('hex');
    const mirrorTok = randomBytes(32).toString('hex');
    const mirrorTokens = parseTokenTable(`${mirrorDc} it.local ${sha256Hex(dcTok)}\n`);

    const testApp = buildAdReceiverApp({
      tokens: mirrorTokens,
      redis: recv,
      log: () => undefined,
      mirrorAccept: {
        tokenHash: Buffer.from(sha256Hex(mirrorTok), 'hex'),
        allowedComputers: new Set([mirrorDc]),
      },
    });
    const testAddr = await testApp.listen({ host: '127.0.0.1', port: 0 });

    const mirror = createAdMirror({
      baseUrl: testAddr,
      token: mirrorTok,
      queueMaxItems: 20,
      queueMaxBytes: 4 * 1024 * 1024,
      timeoutMs: 5000,
      retryDelayMs: 20,
      log: () => undefined,
    });
    // 測試區與正式區各自共用同一個一次性 Redis,改用不同鍵前綴太複雜;這裡用 FakeAdReceiverRedis 模擬正式區、真 Redis 跑測試區接收端
    const { FakeAdReceiverRedis } = await import('../fixtures/fake-ad-receiver.js');
    const prodApp = buildAdReceiverApp({
      tokens: mirrorTokens,
      redis: new FakeAdReceiverRedis(),
      log: () => undefined,
      mirror,
    });

    try {
      await r1.del(AD_KEYS.hwm(mirrorDc), AD_KEYS.heartbeat(mirrorDc));
      const logBefore = await r1.xlen(AD_KEYS.log);
      const dirBefore = await r1.xlen(AD_KEYS.directory);
      const batch = JSON.stringify({ computer: mirrorDc, domain: 'it.local', events: [ev(501), ev(502)] });

      // 送兩次同樣事件:N12 正式區第 2 次全重複不再轉送;再送一次直連測試區的重複事件驗證測試區真 Redis Lua 亦會去重
      assert.equal(
        (await prodApp.inject({ method: 'POST', url: '/ad/v1/logs', headers: { 'content-type': 'application/json', 'x-netops-ad-token': dcTok }, payload: batch })).statusCode,
        200,
      );
      assert.equal(
        (await prodApp.inject({ method: 'POST', url: '/ad/v1/logs', headers: { 'content-type': 'application/json', 'x-netops-ad-token': dcTok }, payload: batch })).statusCode,
        200,
      );
      await mirror.drain();
      const dupDirect = await testApp.inject({
        method: 'POST',
        url: '/ad/v1/logs',
        headers: {
          'content-type': 'application/json',
          'x-netops-ad-mirror-token': mirrorTok,
          'x-netops-ad-mirror-computer': mirrorDc,
        },
        payload: batch,
      });
      assert.equal(dupDirect.statusCode, 200);
      assert.equal(dupDirect.json().duplicates, 2);

      // 目錄分段轉送兩次:測試區真 Redis Lua runId+segment 必須去重
      const runId = `${mirrorDc}-20261210T030000Z-M1`;
      const dirGz = gzipSync(
        Buffer.from(
          JSON.stringify({
            schemaVersion: 1,
            computer: mirrorDc,
            domain: 'it.local',
            agentVersion: '0.2.0',
            sync: {
              kind: 'full',
              runId,
              snapshotId: runId,
              startedAt: '2026-12-10T03:00:00.000Z',
              namingContext: 'DC=it,DC=local',
              baseDn: 'DC=it,DC=local',
              dcDnsHostName: `${mirrorDc}.it.local`,
              invocationId: '6f1d2c3b-4a59-4e68-8f7a-0b1c2d3e4f50',
              highestCommittedUsn: 10,
              segment: 1,
              segmentCount: 1,
              totalObjects: 1,
            },
            objects: [{ objectGuid: '13121110-1514-1716-1819-1a1b1c1d1e1f', objectClass: 'user', dn: 'CN=M1,DC=it,DC=local', samAccountName: 'M1' }],
          }),
          'utf8',
        ),
      );
      for (let i = 0; i < 2; i++) {
        assert.equal(
          (
            await prodApp.inject({
              method: 'POST',
              url: '/ad/v1/directory',
              headers: { 'content-type': 'application/json', 'content-encoding': 'gzip', 'x-netops-ad-token': dcTok },
              payload: dirGz,
            })
          ).statusCode,
          200,
        );
      }

      await mirror.drain();
      assert.equal(mirror.stats().sent, 3, 'N12: 1 次新事件轉送(第 2 次全重複不轉送) + 2 次目錄轉送');
      assert.equal((await r1.xlen(AD_KEYS.log)) - logBefore, 2, '真 Redis 水位去重後只寫入 2 筆事件');
      assert.equal((await r1.xlen(AD_KEYS.directory)) - dirBefore, 1, '真 Redis runId+segment 去重後只寫入 1 筆目錄分段');
      assert.equal(await r1.hget(AD_KEYS.hwm(mirrorDc), 'Security:0'), '502');
    } finally {
      await mirror.close();
      await prodApp.close();
      await testApp.close();
      await r1.del(AD_KEYS.hwm(mirrorDc), AD_KEYS.heartbeat(mirrorDc));
    }
  });

  it('S6: ACCEPT_LUA 回傳精確 acceptedEvents 索引(含單批次內重複 recordId 與跨批次重複)', async () => {
    const dcS6 = `ITS6-${randomBytes(4).toString('hex').toUpperCase()}`;
    const mk = (recordId: number) => ({
      channel: 'Security',
      logEpoch: 0,
      recordId,
      json: JSON.stringify({ computer: dcS6, channel: 'Security', logEpoch: 0, recordId }),
    });
    try {
      await r1.del(AD_KEYS.hwm(dcS6), AD_KEYS.heartbeat(dcS6));
      const before = await r1.xlen(AD_KEYS.log);

      // 1. 單批次含重複 recordId([10, 10, 11, 11, 12])→ 僅接受 [10, 11, 12]
      const rBatch1 = await recv.acceptEvents(dcS6, [mk(10), mk(10), mk(11), mk(11), mk(12)]);
      assert.equal(rBatch1.accepted, 3);
      assert.equal(rBatch1.duplicates, 2);
      assert.deepEqual(
        rBatch1.acceptedEvents.map((e) => e.recordId),
        [10, 11, 12],
      );

      // 2. 跨批次混合(既有重複 11, 12 + 新事件 13 + 批次內重複 13)→ 僅接受 [13]
      const rBatch2 = await recv.acceptEvents(dcS6, [mk(11), mk(12), mk(13), mk(13)]);
      assert.equal(rBatch2.accepted, 1);
      assert.equal(rBatch2.duplicates, 3);
      assert.deepEqual(
        rBatch2.acceptedEvents.map((e) => e.recordId),
        [13],
      );

      // 3. 全重複批次 → accepted=0, acceptedEvents=[]
      const rBatch3 = await recv.acceptEvents(dcS6, [mk(12), mk(13)]);
      assert.equal(rBatch3.accepted, 0);
      assert.equal(rBatch3.duplicates, 2);
      assert.deepEqual(rBatch3.acceptedEvents, []);

      assert.equal((await r1.xlen(AD_KEYS.log)) - before, 4);
      assert.equal(await r1.hget(AD_KEYS.hwm(dcS6), 'Security:0'), '13');
    } finally {
      await r1.del(AD_KEYS.hwm(dcS6), AD_KEYS.heartbeat(dcS6));
    }
  });
});
