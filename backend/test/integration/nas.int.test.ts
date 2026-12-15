/**
 * NS-7 整合測試:真 Redis 7.4 + 真 ClickHouse 26.3(CI check:ingest-int 的一次性容器;migrations/008-ns7-nas-syslog.sql)。
 * 環境變數:
 *   INT_REDIS_URL, INT_CLICKHOUSE_URL(127.0.0.1), INT_CLICKHOUSE_PASSWORD_FILE(netops_writer),
 *   INT_CLICKHOUSE_COLD_PASSWORD_FILE(netops_cold), INT_NAS_ARCHIVE_LOCAL_DIR, INT_NAS_ARCHIVE_NAS_DIR
 * 驗證:
 *   - 寫入 nas_events、nas_file_ops 與 nas_file_read_stage
 *   - NQ4 選項 A:非敏感 Read 不進 nas_file_ops,但正確彙總進 nas_file_5m 與 nas_heat_{5m,1h,1d};敏感 Read 兩邊都有
 *   - NQ19:0x0014 假權杖絕不出現在 ClickHouse 任何欄位或歸檔檔
 *   - 重讀同一批(寫入後 ACK 前中斷):去重 token 讓 nas_events / nas_file_ops / nas_file_5m / nas_heat_* 皆不重複
 *   - ClickHouse 暫時失敗後可重送並正確 ACK
 *   - 雙份 Parquet 歸檔(NQ10):本機主要一份列數與雜湊核對 + NAS 副本雜湊一致;nas_file_ops 只歸檔 sensitive = 1
 */
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { Redis } from 'ioredis';
import {
  createArchiveWriterClient,
  createColdFileClient,
  dayStartMs,
  taipeiDay,
} from '../../src/infra/clickhouse/archive.js';
import { ClickHouseError, createClickHouseWriter, type ClickHouseWriter } from '../../src/infra/clickhouse/index.js';
import { createColdLock, type ColdLockClient } from '../../src/infra/redis/cold-lock.js';
import { createNasIngestRedis, type NasIngestRedis } from '../../src/infra/redis/nas-ingest.js';
import { createNasReceiverRedis, NAS_KEYS, type NasReceiverRedis } from '../../src/infra/redis/nas-receiver.js';
import { ARCHIVE_MARKER } from '../../src/ingest/archive.js';
import { NasArchiver } from '../../src/ingest/nas-archive.js';
import { NasWriter } from '../../src/ingest/nas-writer.js';

const REDIS_URL = process.env.INT_REDIS_URL ?? '';
const CH_URL = process.env.INT_CLICKHOUSE_URL ?? '';
const LOCAL_ARCHIVE_DIR = process.env.INT_NAS_ARCHIVE_LOCAL_DIR ?? '';
const NAS_ARCHIVE_DIR = process.env.INT_NAS_ARCHIVE_NAS_DIR ?? '';
const local = (u: string) => /^(redis|http):\/\/(127\.0\.0\.1|localhost)(:\d+)?(\/|$)/.test(u);
if (
  !local(REDIS_URL) ||
  !local(CH_URL) ||
  !LOCAL_ARCHIVE_DIR ||
  !path.isAbsolute(LOCAL_ARCHIVE_DIR) ||
  !NAS_ARCHIVE_DIR ||
  !path.isAbsolute(NAS_ARCHIVE_DIR)
) {
  throw new Error(
    '整合測試只連本機一次性容器:請設定 INT_REDIS_URL、INT_CLICKHOUSE_URL(127.0.0.1)、INT_NAS_ARCHIVE_LOCAL_DIR 與 INT_NAS_ARCHIVE_NAS_DIR',
  );
}

const secret = (k: string) => fs.readFileSync(process.env[k] ?? '', 'utf8').trim();
const writerCfg = { url: CH_URL, user: 'netops_writer', password: secret('INT_CLICKHOUSE_PASSWORD_FILE') };
const coldCfg = { url: CH_URL, user: 'netops_cold', password: secret('INT_CLICKHOUSE_COLD_PASSWORD_FILE') };
const ch = createClickHouseWriter(writerCfg);

const HOST = `IT-NAS-${randomBytes(4).toString('hex').toUpperCase()}`;
// 使用今日最近 1 分鐘內時間:與執行時段無關,避開 nas_file_read_stage TTL 1 HOUR 與測試區 nas_file_ops TTL 2 DAY 過期
const NOW_MS = Date.now();
const D = taipeiDay(NOW_MS);
const BASE_MS = Math.max(dayStartMs(D), NOW_MS - 60_000);
const ts = (offsetSec: number) => {
  const iso = new Date(BASE_MS + offsetSec * 1000 + 8 * 3_600_000).toISOString().slice(0, 19);
  return `${iso}+08:00`;
};
const RECEIVED_ISO = new Date(NOW_MS).toISOString();

let r1: Redis;
let r2: Redis;
let r3: Redis;
let recv: NasReceiverRedis;
let ingest: NasIngestRedis;

async function query<T = Record<string, unknown>>(sql: string, params: Record<string, string> = {}): Promise<T[]> {
  const u = new URL(CH_URL);
  u.searchParams.set('query', `${sql} FORMAT JSONEachRow`);
  for (const [k, v] of Object.entries(params)) u.searchParams.set(`param_${k}`, v);
  const res = await fetch(u, {
    method: 'POST',
    headers: { 'X-ClickHouse-User': writerCfg.user, 'X-ClickHouse-Key': writerCfg.password },
  });
  const text = await res.text();
  if (!res.ok) throw new Error(text.split('\n', 1)[0]);
  return text.trim() ? text.trim().split('\n').map((l) => JSON.parse(l) as T) : [];
}

async function drain(w: NasWriter) {
  const stop = new AbortController();
  await w.drainPending(stop.signal);
  for (let i = 0; i < 20; i++) if ((await w.cycle(stop.signal)) === 0) break;
}

const listsReader = {
  getLists: () => ({
    sensitiveShares: new Set(['it-secret']),
    adminAccounts: new Set(['it-admin']),
  }),
};

const mkWriter = (redis: NasIngestRedis = ingest, chWriter: ClickHouseWriter = ch, wait?: (ms: number, s: AbortSignal) => Promise<void>) =>
  new NasWriter(redis, chWriter, listsReader, { batchMs: 300, batchMax: 1000 }, wait);

before(async () => {
  r1 = new Redis(REDIS_URL);
  r2 = new Redis(REDIS_URL);
  r3 = new Redis(REDIS_URL);
  await r1.del(NAS_KEYS.events, NAS_KEYS.files, NAS_KEYS.status(HOST), NAS_KEYS.hosts, 'netops:cold:lock');
  recv = createNasReceiverRedis(r3);
  ingest = createNasIngestRedis(r1, r2);
  await ch.ping();
});

after(async () => {
  await ingest.quit();
  await recv.quit();
});

describe('NS-7 整合測試:Redis Stream → ClickHouse 寫入與 MV 聚合(真 Redis + 真 ClickHouse)', () => {
  it('寫入 nas_events / nas_file_ops / nas_file_read_stage,驗證 NQ4 與 NQ19 縱深防禦', async () => {
    const fakeToken = 'FAKE_INT_TOKEN_DO_NOT_STORE_999';
    const heatBefore = await query<{ ev: string; fl: string; ft: string; fr: string }>(
      `SELECT sum(total_events) AS ev, sum(fail_logins) AS fl, sum(file_total) AS ft, sum(file_read) AS fr FROM netops.nas_heat_5m WHERE toDate(bucket) = toDate({d:String})`,
      { d: D },
    );
    const b0 = heatBefore[0] ?? { ev: '0', fl: '0', ft: '0', fr: '0' };

    await recv.writeMessage({
      stream: 'events',
      host: HOST,
      receivedAt: RECEIVED_ISO,
      truncated: false,
      raw:
        `<12>1 ${ts(1)} ${HOST} Connection - - ` +
        '[synolog@6574 event_id="0x0015" synotype="Connection" luser="it-user01" arg_3="192.0.2.10" arg_4="DSM"][meta sequenceId="1"] \uFEFFLogin fail',
    });
    await recv.writeMessage({
      stream: 'events',
      host: HOST,
      receivedAt: RECEIVED_ISO,
      truncated: false,
      raw:
        `<14>1 ${ts(2)} ${HOST} Connection - - ` +
        `[synolog@6574 event_id="0x0014" synotype="Connection" luser="it-admin" arg_3="192.0.2.10" arg_4="DSM" arg_5="${fakeToken}"][meta sequenceId="2"] \uFEFFLogin ok`,
    });
    // 檔案:1 筆 delete(非敏感)、1 筆 rename 改副檔名(敏感)、1 筆 move 移入敏感資料夾(S2: sensitive=1)、1 筆 read(敏感 → 存明細)、2 筆 read(非敏感 → 不存明細但進 nas_file_5m)
    await recv.writeMessage({
      stream: 'files',
      host: HOST,
      receivedAt: RECEIVED_ISO,
      truncated: false,
      raw:
        `<14>1 ${ts(3)} ${HOST} WinFileService - - ` +
        '[synolog@6574 synotype="WinFileService" ip="192.0.2.10" luser="GSMCTW\\\\ituser1" event="delete" isdir="File" fsize="100 Bytes" fname="/PUB/d1/a.txt"][meta sequenceId="3"] \uFEFFdel',
    });
    await recv.writeMessage({
      stream: 'files',
      host: HOST,
      receivedAt: RECEIVED_ISO,
      truncated: false,
      raw:
        `<14>1 ${ts(4)} ${HOST} WinFileService - - ` +
        '[synolog@6574 synotype="WinFileService" ip="192.0.2.10" luser="GSMCTW\\\\ituser1" event="rename" isdir="File" fsize="2 KB" fname="/IT-SECRET/d1/r.xlsx -> /IT-SECRET/d1/r.locked"][meta sequenceId="4"] \uFEFFren',
    });
    await recv.writeMessage({
      stream: 'files',
      host: HOST,
      receivedAt: RECEIVED_ISO,
      truncated: false,
      raw:
        `<14>1 ${ts(5)} ${HOST} WinFileService - - ` +
        '[synolog@6574 synotype="WinFileService" ip="192.0.2.10" luser="GSMCTW\\\\ituser1" event="move" isdir="File" fsize="1 KB" fname="/PUB/d1/in.docx -> /IT-SECRET/d1/in.docx"][meta sequenceId="5"] \uFEFFmove-in',
    });
    await recv.writeMessage({
      stream: 'files',
      host: HOST,
      receivedAt: RECEIVED_ISO,
      truncated: false,
      raw:
        `<14>1 ${ts(6)} ${HOST} WinFileService - - ` +
        '[synolog@6574 synotype="WinFileService" ip="192.0.2.10" luser="GSMCTW\\\\ituser1" event="read" isdir="File" fsize="3 KB" fname="/IT-SECRET/d1/s.docx"][meta sequenceId="6"] \uFEFFread-s',
    });
    await recv.writeMessage({
      stream: 'files',
      host: HOST,
      receivedAt: RECEIVED_ISO,
      truncated: false,
      raw:
        `<14>1 ${ts(7)} ${HOST} WinFileService - - ` +
        '[synolog@6574 synotype="WinFileService" ip="192.0.2.10" luser="GSMCTW\\\\ituser1" event="read" isdir="File" fsize="4 KB" fname="/PUB/d1/p1.pdf"][meta sequenceId="7"] \uFEFFread-p1',
    });
    await recv.writeMessage({
      stream: 'files',
      host: HOST,
      receivedAt: RECEIVED_ISO,
      truncated: false,
      raw:
        `<14>1 ${ts(8)} ${HOST} WinFileService - - ` +
        '[synolog@6574 synotype="WinFileService" ip="192.0.2.10" luser="GSMCTW\\\\ituser1" event="read" isdir="File" fsize="5 KB" fname="/PUB/d2/p2.pdf"][meta sequenceId="8"] \uFEFFread-p2',
    });

    const w = mkWriter();
    await w.init();
    await drain(w);

    // 1. nas_events 驗證 + 絕不含假權杖
    const evRows = await query<Record<string, unknown>>(
      `SELECT event_id, action, is_admin, toString(seq_id) AS seq_id, message FROM netops.nas_events WHERE host = {h:String} ORDER BY seq_id`,
      { h: HOST },
    );
    assert.equal(evRows.length, 2);
    assert.equal(evRows[0]!.event_id, '0x0015');
    assert.equal(evRows[1]!.event_id, '0x0014');
    assert.equal(Number(evRows[1]!.is_admin), 1);
    assert.ok(!JSON.stringify(evRows).includes(fakeToken), 'ClickHouse 欄位不得含假權杖');

    // 2. nas_file_ops 只存 4 筆(delete + sensitive rename + S2 move-in + sensitive read),非敏感 read 不可在內
    const foRows = await query<{ action: string; share: string; sensitive: number }>(
      `SELECT action, share, sensitive FROM netops.nas_file_ops WHERE host = {h:String} ORDER BY seq_id`,
      { h: HOST },
    );
    assert.equal(foRows.length, 4);
    assert.equal(foRows.filter((x) => x.action === 'read' && x.sensitive === 0).length, 0);
    assert.equal(foRows.filter((x) => x.sensitive === 1).length, 3, 'rename + S2 move-in + sensitive read 共 3 筆 sensitive=1');

    // 3. nas_file_5m 包含非敏感 read(2 筆、2 個不同檔案、2 個不同資料夾)與敏感 rename(ext_changed = 1)
    const f5Read = await query<{ ops: string; upaths: string; udirs: string }>(
      `SELECT sum(op_count) AS ops, uniqMerge(uniq_paths) AS upaths, uniqMerge(uniq_dirs) AS udirs
       FROM netops.nas_file_5m WHERE host = {h:String} AND share = 'PUB' AND action = 'read'`,
      { h: HOST },
    );
    assert.deepEqual([Number(f5Read[0]!.ops), Number(f5Read[0]!.upaths), Number(f5Read[0]!.udirs)], [2, 2, 2]);

    const f5Ren = await query<{ ops: string; extc: string }>(
      `SELECT sum(op_count) AS ops, sum(ext_changed) AS extc FROM netops.nas_file_5m WHERE host = {h:String} AND action = 'rename'`,
      { h: HOST },
    );
    assert.deepEqual([Number(f5Ren[0]!.ops), Number(f5Ren[0]!.extc)], [1, 1]);

    // 4. nas_heat_5m 差值:2 筆事件(1 筆登入失敗)+ 6 筆檔案操作(3 筆 read,含 2 筆非敏感)
    const heatAfter = await query<{ ev: string; fl: string; ft: string; fr: string }>(
      `SELECT sum(total_events) AS ev, sum(fail_logins) AS fl, sum(file_total) AS ft, sum(file_read) AS fr FROM netops.nas_heat_5m WHERE toDate(bucket) = toDate({d:String})`,
      { d: D },
    );
    const a0 = heatAfter[0]!;
    assert.deepEqual(
      [Number(a0.ev) - Number(b0.ev), Number(a0.fl) - Number(b0.fl), Number(a0.ft) - Number(b0.ft), Number(a0.fr) - Number(b0.fr)],
      [2, 1, 6, 3],
    );
  });

  it('寫入後 ACK 前重啟重讀同一批:去重 token 讓原始表與 MV 皆不重複;ClickHouse 暫時失敗可重送', async () => {
    await recv.writeMessage({
      stream: 'events',
      host: HOST,
      receivedAt: RECEIVED_ISO,
      truncated: false,
      raw:
        `<12>1 ${ts(12)} ${HOST} Connection - - ` +
        '[synolog@6574 event_id="0x0015" synotype="Connection" luser="dup-u" arg_3="192.0.2.15" arg_4="DSM"][meta sequenceId="20"] \uFEFFdup-test',
    });

    const beforeCount = Number(
      (await query<{ c: string }>('SELECT count() AS c FROM netops.nas_events WHERE host = {h:String}', { h: HOST }))[0]!.c,
    );

    // 1) 模擬寫入成功但 ACK 失敗中斷
    const stop1 = new AbortController();
    const brokenAck: NasIngestRedis = { ...ingest, ack: async () => Promise.reject(new Error('redis down')) };
    const w1 = mkWriter(brokenAck, ch, async () => stop1.abort());
    await w1.init();
    await w1.cycle(stop1.signal);

    const midCount = Number(
      (await query<{ c: string }>('SELECT count() AS c FROM netops.nas_events WHERE host = {h:String}', { h: HOST }))[0]!.c,
    );
    assert.equal(midCount, beforeCount + 1);

    // 2) 重啟先補 pending(同一批、同去重 token),且第 1 次模擬 ClickHouse 暫時失敗後成功
    let failOnce = true;
    const flakyCh: ClickHouseWriter = {
      ...ch,
      async insert(table, rows, token) {
        if (failOnce) {
          failOnce = false;
          throw new ClickHouseError('ClickHouse 連線失敗:ECONNRESET', undefined, undefined);
        }
        await ch.insert(table, rows, token);
      },
    };
    const w2 = mkWriter(ingest, flakyCh, async () => undefined);
    await w2.init();
    await drain(w2);

    const afterCount = Number(
      (await query<{ c: string }>('SELECT count() AS c FROM netops.nas_events WHERE host = {h:String}', { h: HOST }))[0]!.c,
    );
    assert.equal(afterCount, beforeCount + 1, '重讀同一批不可重複寫入');
  });
});

describe('NS-7 整合測試:雙份 Parquet 冷歸檔(真 ClickHouse + netops_cold 核對)', () => {
  it('nas_events 全部 + nas_file_ops 僅 sensitive=1 歸檔至本機主要與 NAS 副本,列數與雜湊皆一致', async () => {
    fs.writeFileSync(path.join(LOCAL_ARCHIVE_DIR, ARCHIVE_MARKER), '');
    fs.writeFileSync(path.join(NAS_ARCHIVE_DIR, ARCHIVE_MARKER), '');
    const staging = fs.mkdtempSync(path.join(os.tmpdir(), 'netops-nas-arc-int-'));
    try {
      const archiver = new NasArchiver(
        {
          ch: createArchiveWriterClient(writerCfg),
          cold: createColdFileClient(coldCfg),
          lock: createColdLock(r1 as unknown as ColdLockClient),
          log: () => undefined,
          lockWaitMs: 2000,
          pauseMs: 0,
          freeBytes: async () => 100 * 1024 ** 3,
        },
        {
          localDir: LOCAL_ARCHIVE_DIR,
          nasDir: NAS_ARCHIVE_DIR,
          staging,
          keepDays: 14,
          alertDays: 2,
          ttlDays: { nas_events: 3, nas_file_ops: 2 },
          maxBytes: 1024 ** 3,
        },
      );

      const evRes = await archiver.archiveOne('nas_events', D, new AbortController().signal);
      assert.equal(evRes.nasCopy, 'ok');
      assert.ok(evRes.entry.rows >= 3);

      const foRes = await archiver.archiveOne('nas_file_ops', D, new AbortController().signal);
      assert.equal(foRes.nasCopy, 'ok');
      // nas_file_ops 只有 sensitive = 1 的列被歸檔(本次測試 2 筆:rename + read)
      const sensitiveCount = Number(
        (await query<{ c: string }>('SELECT count() AS c FROM netops.nas_file_ops WHERE toDate(event_time) = toDate({d:String}) AND sensitive = 1', { d: D }))[0]!.c,
      );
      assert.equal(foRes.entry.rows, sensitiveCount);

      for (const [kind, res] of [
        ['nas_events', evRes],
        ['nas_file_ops', foRes],
      ] as const) {
        const localFile = path.join(LOCAL_ARCHIVE_DIR, D.slice(0, 4), `${kind}_${D}.parquet`);
        const nasFile = path.join(NAS_ARCHIVE_DIR, D.slice(0, 4), `${kind}_${D}.parquet`);
        assert.ok(fs.existsSync(localFile));
        assert.ok(fs.existsSync(nasFile));
        const hLocal = createHash('sha256').update(fs.readFileSync(localFile)).digest('hex');
        const hNas = createHash('sha256').update(fs.readFileSync(nasFile)).digest('hex');
        assert.equal(hLocal, res.entry.sha256);
        assert.equal(hNas, res.entry.sha256);
        const cold = createColdFileClient(coldCfg);
        assert.equal(await cold.parquetCount(kind, D), res.entry.rows);
      }
    } finally {
      fs.rmSync(staging, { recursive: true, force: true });
    }
  });
});
