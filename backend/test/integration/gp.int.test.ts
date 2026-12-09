/**
 * VP-1 整合測試:真 Redis 7.4 + 真 ClickHouse 26.3(CI check:ingest-int 的一次性容器;deploy/clickhouse 的 migrations/007)。
 *   INT_REDIS_URL、INT_CLICKHOUSE_URL(127.0.0.1)、INT_CLICKHOUSE_PASSWORD_FILE(netops_writer)
 * 驗證:
 *   - Stream netops:pa:log:globalprotect → GlobalProtect Writer → pa_globalprotect 的欄位與型別(IPv4→IPv6、台灣時間、正規化帳號)
 *   - ingest 寫入後、ACK 前重啟:重讀同一批不重複(insert_deduplication_token)
 *   - 即時與 FTP 補漏寫進同一個事件(帳號寫法不同):ReplacingMergeTree 依組合欄位去重,FINAL 只有一列
 *   - gpKeys 查回的去重鍵和程式算的 gpRowKey 一致(補漏只補缺的列的前提)
 * 每個測試用唯一的主機名稱(machine)區分自己的列。測試資料全部是假的。
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { after, before, describe, it } from 'node:test';
import { Redis } from 'ioredis';
import { createClickHouseWriter } from '../../src/infra/clickhouse/index.js';
import { createIngestRedis, GP_TYPES, type IngestRedis } from '../../src/infra/redis/ingest.js';
import { gpRowKey, toGpRecordRow } from '../../src/ingest/gp-rows.js';
import { Writer } from '../../src/ingest/writer.js';

const REDIS_URL = process.env.INT_REDIS_URL ?? '';
const CH_URL = process.env.INT_CLICKHOUSE_URL ?? '';
const PW_FILE = process.env.INT_CLICKHOUSE_PASSWORD_FILE ?? '';
const local = (u: string) => /^(redis|http):\/\/(127\.0\.0\.1|localhost)(:\d+)?(\/|$)/.test(u);
if (!local(REDIS_URL) || !local(CH_URL) || !PW_FILE) throw new Error('整合測試只連本機一次性容器:請設定 INT_REDIS_URL、INT_CLICKHOUSE_URL(127.0.0.1)與 INT_CLICKHOUSE_PASSWORD_FILE');

const password = readFileSync(PW_FILE, 'utf8').trim();
const ch = createClickHouseWriter({ url: CH_URL, user: 'netops_writer', password });
let r1: Redis;
let r2: Redis;
let ingest: IngestRedis;

async function query<T = Record<string, unknown>>(sql: string, params: Record<string, string> = {}): Promise<T[]> {
  const u = new URL(CH_URL);
  u.searchParams.set('query', `${sql} FORMAT JSONEachRow`);
  for (const [k, v] of Object.entries(params)) u.searchParams.set(`param_${k}`, v);
  const res = await fetch(u, { method: 'POST', headers: { 'X-ClickHouse-User': 'netops_writer', 'X-ClickHouse-Key': password } });
  const text = await res.text();
  if (!res.ok) throw new Error(text.split('\n', 1)[0]);
  return text.trim() ? text.trim().split('\n').map((l) => JSON.parse(l) as T) : [];
}

/** 測試資料的日期:台灣時間的昨天(測試區 TTL 3 天,不能寫死日期) */
const D_DASH = new Date(Date.now() - 86_400_000 + 8 * 3600_000).toISOString().slice(0, 10);
const D_SLASH = D_DASH.replace(/-/g, '/');
const login = (machine: string, extra: Record<string, unknown> = {}) => ({
  time: `${D_SLASH} 09:00:00`, eventId: 'gateway-register', stage: 'login', auth: 'auth-sequence', user: 'corp\\S000001', region: 'TW',
  machine, publicIp: '203.0.113.10', privateIp: '0.0.0.0', clientVer: '6.2.1', os: 'Windows', status: 'success', portal: 'gw_portal', repeat: 1, ...extra,
});
const xadd = (d: object) => r1.xadd('netops:pa:log:globalprotect', '*', 'd', JSON.stringify(d));

async function runUntilIdle(w: Writer) {
  const stop = new AbortController();
  await w.drainPending(stop.signal);
  for (let i = 0; i < 20; i++) if ((await w.cycle(stop.signal)) === 0) break;
}
const newWriter = () => new Writer(ingest, ch, { batchMs: 300, batchMax: 5000 }, undefined, undefined, GP_TYPES);
const countFinal = async (machine: string) => Number((await query<{ c: string }>('SELECT count() AS c FROM netops.pa_globalprotect FINAL WHERE machine = {m:String}', { m: machine }))[0]!.c);

before(async () => {
  r1 = new Redis(REDIS_URL);
  r2 = new Redis(REDIS_URL);
  await r1.flushdb();
  ingest = createIngestRedis(r1, r2);
  await ch.ping();
});
after(async () => {
  await ingest.quit();
});

describe('VP-1 pa_globalprotect', () => {
  it('Stream → Writer → 表:欄位型別、正規化帳號、IPv4→IPv6、台灣時間;寫入後 ACK', async () => {
    const m = `IT-${randomUUID()}`;
    await xadd(login(m));
    await xadd(login(m, { time: `${D_SLASH} 17:30:00`, eventId: 'gateway-logout', stage: 'logout', privateIp: '172.16.3.20', description: 'client logout' }));
    const w = newWriter();
    await w.init();
    await runUntilIdle(w);
    const rows = await query<Record<string, string | number>>(
      `SELECT toString(event_time) AS et, toUnixTimestamp(event_time) AS ets, user, user_raw, event_id, stage, status, toString(public_ip) AS pub,
              toString(private_ip) AS priv, description, repeat_count, source
         FROM netops.pa_globalprotect WHERE machine = {m:String} ORDER BY event_time`,
      { m },
    );
    assert.equal(rows.length, 2);
    assert.equal(rows[0]!.et, `${D_DASH} 09:00:00`);
    assert.equal(Number(rows[0]!.ets), Date.parse(`${D_DASH}T01:00:00Z`) / 1000, '台灣時間 09:00 = UTC 01:00');
    assert.equal(rows[0]!.user, 'S000001');
    assert.equal(rows[0]!.user_raw, 'corp\\S000001');
    assert.equal(rows[0]!.pub, '::ffff:203.0.113.10');
    assert.equal(rows[1]!.priv, '::ffff:172.16.3.20');
    assert.equal(rows[1]!.description, 'client logout');
    assert.equal(Number(rows[0]!.repeat_count), 1);
    assert.equal(rows[0]!.source, 'http');
    const pending = (await r1.xpending('netops:pa:log:globalprotect', 'ch-writer')) as [number];
    assert.equal(pending[0], 0);
  });

  it('寫入後、ACK 前重啟:重讀同一批(同一個 token)不重複', async () => {
    const m = `IT-${randomUUID()}`;
    await xadd(login(m));
    // 模擬當機:先讀進待處理清單、寫入 ClickHouse,但不 ACK
    const res = (await r2.xreadgroup('GROUP', 'ch-writer', 'ingest-1', 'COUNT', 10, 'STREAMS', 'netops:pa:log:globalprotect', '>')) as [string, [string, string[]][]][];
    const entries = res[0]![1];
    const row = toGpRecordRow(JSON.parse(entries[0]![1][1]!) as Record<string, unknown>, Number(entries[0]![0].split('-')[0]), 'http', { badTime: false })!;
    await ch.insert('gp', [row], `globalprotect:${entries[0]![0]}:${entries[0]![0]}:1`);
    const w = newWriter();
    await w.init();
    await runUntilIdle(w);
    assert.equal(Number((await query<{ c: string }>('SELECT count() AS c FROM netops.pa_globalprotect WHERE machine = {m:String}', { m }))[0]!.c), 1);
  });

  it('即時與 FTP 補漏寫進同一個事件(帳號寫法不同):FINAL 只有一列', async () => {
    const m = `IT-${randomUUID()}`;
    const http = toGpRecordRow(login(m), Date.now(), 'http', { badTime: false })!;
    const ftp = toGpRecordRow({ ...login(m, { user: 'S000001@corp.example.com' }), repeat: '1' }, null, 'ftp', { badTime: false })!;
    await ch.insert('gp', [http], `it:${randomUUID()}`);
    await ch.insert('gp', [ftp], `it:${randomUUID()}`);
    assert.equal(await countFinal(m), 1);
    // 不同主機名稱 = 不同事件
    await ch.insert('gp', [{ ...ftp, machine: `${m}-2` }], `it:${randomUUID()}`);
    assert.equal(await countFinal(`${m}-2`), 1);
  });

  it('gpKeys:查回的去重鍵等於程式算的 gpRowKey(IPv4、IPv6、空 IP、含特殊字元的主機名稱)', async () => {
    const m = `IT-${randomUUID()}\t"\\`;
    const rows = [
      toGpRecordRow(login(m), null, 'ftp', { badTime: false })!,
      toGpRecordRow(login(m, { publicIp: '2001:DB8::10', time: `${D_SLASH} 09:00:01` }), null, 'ftp', { badTime: false })!,
      toGpRecordRow(login(m, { publicIp: '', user: '', time: `${D_SLASH} 09:00:02` }), null, 'ftp', { badTime: false })!,
    ];
    await ch.insert('gp', rows, `it:${randomUUID()}`);
    const from = Date.parse(`${D_DASH}T01:00:00Z`);
    const keys = await ch.gpKeys(from, from + 3000);
    for (const r of rows) assert.ok(keys.has(gpRowKey(r)), JSON.stringify(r.public_ip));
    // 範圍外不回
    const later = await ch.gpKeys(from + 3000, from + 4000);
    for (const r of rows) assert.equal(later.has(gpRowKey(r)), false);
  });
});
