/**
 * VP-1 GlobalProtect 逐筆保存(docs/VPN-REPORT-PLAN.md §4;VP-0 報告 docs/archive/test-reports/2026-12-09-vpn-vp0.md):
 * 帳號正規化、列轉換、即時與 FTP 的去重鍵一致、獨立 Writer、FTP 自動補漏(只補缺的列、範圍、重做、失敗)、心跳、設定。
 * 測試資料全部是假的(帳號 S000001 等、IP 用文件保留網段 203.0.113.0/24、198.51.100.0/24)。
 * 真 ClickHouse 的 ReplacingMergeTree 去重與 gpKeys 查詢在 test/integration/gp.int.test.ts。
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { gpKey, TABLES } from '../../src/infra/clickhouse/index.js';
import { createGpBackfillState, GP_BACKFILL_KEYS, type GpBackfillClient } from '../../src/infra/redis/gp-backfill.js';
import { GP_TYPES, INGEST_KEYS, INGEST_TYPES } from '../../src/infra/redis/ingest.js';
import { loadIngestConfig } from '../../src/ingest/config.js';
import { backfillGpFile, GP_BYTES_MAX, gpBackfillLoop, GpBackfillStatus, gpErrText, runGpBackfill, taipeiDayStartMs, type GpBackfillDeps } from '../../src/ingest/gp-backfill.js';
import { gpRowKey, normalizeGpUser, toGpRecordRow, toGpRow } from '../../src/ingest/gp-rows.js';
import { gpHeartbeatFields } from '../../src/ingest/main.js';
import { toRow } from '../../src/ingest/rows.js';
import { Writer } from '../../src/ingest/writer.js';
import { ClickHouseError } from '../../src/infra/clickhouse/index.js';
import { FakeClickHouse, FakeIngestRedis } from '../fixtures/fake-ingest.js';
import { createFakeFtp } from '../fixtures/fake-ftp.js';

/** 2026-12-08 09:00:05 台灣 */
const RECV = Date.UTC(2026, 11, 8, 1, 0, 5);
const LOGIN = {
  time: '2026/12/08 09:00:00', eventId: 'gateway-register', stage: 'login', auth: 'auth-sequence', user: 'corp\\S000001', region: 'TW',
  machine: 'NB000-S000001', publicIp: '203.0.113.10', privateIp: '0.0.0.0', clientVer: '6.2.1', os: 'Windows', status: 'success', portal: 'gw_portal', repeat: 1,
};
const LOGOUT = { ...LOGIN, time: '2026/12/08 17:30:00', eventId: 'gateway-logout', stage: 'logout', privateIp: '172.16.3.20', description: 'client logout' };
/** 即時轉送不送空白欄位(netops-pa 收集器去掉空值),所以 prelogin 沒有 user、machine */
const FAIL = { time: '2026/12/08 09:10:00', eventId: 'portal-auth', stage: 'login', user: 'admin', region: 'DE', publicIp: '198.51.100.7', privateIp: '0.0.0.0', clientVer: 'Browser', os: 'Windows', error: 'Authentication failed: Invalid username or password', status: 'failure', portal: 'gw_portal', repeat: 1 };

describe('VP-1 帳號正規化(企劃 §3 第 6 點 + VP-0 §2.5 的 UPN)', () => {
  it('去網域前綴、去 @ 之後的網域、去空白、轉大寫', () => {
    for (const [raw, want] of [
      ['corp\\S000001', 'S000001'],
      ['CORP\\s000001', 'S000001'],
      ['S000001@corp.example.com', 'S000001'],
      ['s000001@other.example.com', 'S000001'],
      [' S 000001 ', 'S000001'],
      ['a\\b\\S000001', 'S000001'],
      ['admin', 'ADMIN'],
      ['', ''],
    ] as const)
      assert.equal(normalizeGpUser(raw), want, raw);
    assert.equal(normalizeGpUser(undefined), '');
    assert.equal(normalizeGpUser(123), '123');
  });
});

describe('VP-1 列轉換(B.5 → pa_globalprotect)', () => {
  it('即時轉送一筆 → 一列;帳號存正規化與原始兩份、IP 轉 IPv6、來源 http', () => {
    const issues = { badTime: false };
    const r = toGpRow(JSON.stringify(LOGOUT), RECV, issues);
    assert.deepEqual(r, {
      event_time: '2026-12-08 17:30:00', received_at: new Date(RECV).toISOString(), user: 'S000001', user_raw: 'corp\\S000001', machine: 'NB000-S000001',
      event_id: 'gateway-logout', stage: 'logout', status: 'success', public_ip: '::ffff:203.0.113.10', private_ip: '::ffff:172.16.3.20', auth: 'auth-sequence',
      region: 'TW', client_ver: '6.2.1', os: 'Windows', portal: 'gw_portal', error: '', description: 'client logout', repeat_count: 1, source: 'http',
    });
    assert.equal(issues.badTime, false);
  });

  it('缺欄位給空字串、不合法 IP 存 ::、repeat 字串也接受', () => {
    const r = toGpRow(JSON.stringify({ time: '2026/12/08 09:00:00', eventId: 'portal-prelogin', stage: 'before-login', status: 'success', publicIp: 'x', repeat: '3' }), RECV, { badTime: false })!;
    assert.equal(r.user, '');
    assert.equal(r.machine, '');
    assert.equal(r.public_ip, '::');
    assert.equal(r.private_ip, '::');
    assert.equal(r.repeat_count, 3);
  });

  it('時間不合法或偏差超過 7 天:改用收到時間並記 badTime', () => {
    const issues = { badTime: false };
    const r = toGpRow(JSON.stringify({ ...LOGIN, time: '2026/02/30 00:00:00' }), RECV, issues)!;
    assert.equal(issues.badTime, true);
    assert.equal(r.event_time, '2026-12-08 09:00:05');
  });

  it('不是 JSON 物件回 null;toRow 依類型轉給 gp-rows', () => {
    for (const bad of ['{', '[]', 'null', '"x"']) assert.equal(toGpRow(bad, RECV, { badTime: false }), null, bad);
    assert.equal(toRow('globalprotect', JSON.stringify(LOGIN), RECV, { badTime: false })?.event_id, 'gateway-register');
  });

  it('文字欄位截斷(單一欄位不會讓列過大)', () => {
    const r = toGpRow(JSON.stringify({ ...LOGIN, description: 'x'.repeat(5000), machine: 'm'.repeat(1000) }), RECV, { badTime: false })!;
    assert.equal(String(r.description).length, 1024);
    assert.equal(String(r.machine).length, 256);
  });

  it('FTP 沒有收到時間:received_at = 事件時間、來源 ftp;時間不合法回 null', () => {
    const r = toGpRecordRow({ ...LOGIN, repeat: '1' }, null, 'ftp', { badTime: false })!;
    assert.equal(r.event_time, '2026-12-08 09:00:00');
    assert.equal(r.received_at, new Date(Date.UTC(2026, 11, 8, 1, 0, 0)).toISOString());
    assert.equal(r.source, 'ftp');
    assert.equal(toGpRecordRow({ ...LOGIN, time: 'bad' }, null, 'ftp', { badTime: false }), null);
  });

  it('同一個事件:即時(JSON)與 FTP(CSV 字串欄位)的去重鍵相同;帳號寫法不同也相同', () => {
    const http = toGpRow(JSON.stringify(LOGIN), RECV, { badTime: false })!;
    const csv = Object.fromEntries(Object.entries({ ...LOGIN, user: 'CORP\\S000001' }).map(([k, v]) => [k, String(v)]));
    const ftp = toGpRecordRow(csv, null, 'ftp', { badTime: false })!;
    assert.equal(gpRowKey(http), gpRowKey(ftp));
    // 任何一個鍵欄位不同就不同
    for (const diff of [{ time: '2026/12/08 09:00:01' }, { machine: 'NB999' }, { eventId: 'gateway-auth' }, { stage: 'logout' }, { status: 'failure' }, { publicIp: '203.0.113.11' }, { user: 'corp\\S000002' }]) {
      const other = toGpRecordRow({ ...csv, ...diff }, null, 'ftp', { badTime: false })!;
      assert.notEqual(gpRowKey(other), gpRowKey(http), JSON.stringify(diff));
    }
  });

  it('gpKey:ClickHouse 回的 IPv6 字串大小寫不影響;欄位內含分隔字元也不會混淆', () => {
    const base = { sec: 1, user: 'A', machine: 'B', eventId: 'e', stage: 's', status: 'ok', publicIp: '2001:DB8::1' };
    assert.equal(gpKey(base), gpKey({ ...base, publicIp: '2001:db8::1' }));
    assert.notEqual(gpKey({ ...base, user: 'A","B', machine: '' }), gpKey({ ...base, user: 'A', machine: '","B' }));
  });
});

describe('VP-1 Writer:GlobalProtect 另一個 Writer 寫 pa_globalprotect', () => {
  const make = (redis: FakeIngestRedis, ch: FakeClickHouse) => {
    let now = RECV;
    redis.onIdle = () => {
      now += 10_000;
    };
    return new Writer(redis, ch, { batchMs: 5_000, batchMax: 5_000 }, async (ms) => void (now += ms), () => now, GP_TYPES);
  };

  it('Stream 鍵與表名;PA 的類型清單不含 globalprotect(PA 主迴圈不讀它)', () => {
    assert.equal(INGEST_KEYS.log('globalprotect'), 'netops:pa:log:globalprotect');
    assert.equal(TABLES.gp, 'netops.pa_globalprotect');
    assert.equal((INGEST_TYPES as readonly string[]).includes('globalprotect'), false);
  });

  it('寫 pa_globalprotect,成功後 ACK;只讀 GlobalProtect 的 Stream;壞 JSON 計 malformed 並 ACK', async () => {
    const redis = new FakeIngestRedis();
    const ch = new FakeClickHouse();
    const w = make(redis, ch);
    await w.init();
    const ids = [redis.add('globalprotect', LOGIN, RECV), redis.add('globalprotect', LOGOUT, RECV + 1), redis.add('globalprotect', '{', RECV + 2)];
    redis.add('traffic', { time: '2026/12/08 09:00:00' });
    await w.cycle(new AbortController().signal);
    assert.equal(ch.tables.gp.length, 2);
    assert.equal(ch.tables.traffic.length, 0);
    assert.deepEqual(ch.tables.gp.map((r) => r.event_id), ['gateway-register', 'gateway-logout']);
    assert.deepEqual(redis.acked.globalprotect, ids);
    assert.equal(w.status.counts.globalprotect.inserted, 2);
    assert.equal(w.status.counts.globalprotect.malformed, 1);
    assert.equal(redis.stream('traffic').group, null);
  });

  it('pa_globalprotect 不存在(migration 沒套):不 ACK、退避重試,狀態為結構性錯誤;之後恢復照常寫入', async () => {
    const redis = new FakeIngestRedis();
    const ch = new FakeClickHouse();
    let waits = 0;
    let now = RECV;
    redis.onIdle = () => {
      now += 10_000;
    };
    const w = new Writer(redis, ch, { batchMs: 5_000, batchMax: 5_000 }, async (ms) => {
      now += ms;
      if (++waits === 2) ch.failWith = null; // 第二次退避後 migration 套好了
    }, () => now, GP_TYPES);
    await w.init();
    ch.failWith = new ClickHouseError("Code: 60. Table netops.pa_globalprotect doesn't exist", 60, 404);
    redis.add('globalprotect', LOGIN, RECV);
    await w.cycle(new AbortController().signal);
    assert.equal(waits, 2);
    assert.equal(ch.tables.gp.length, 1);
    assert.equal(redis.acked.globalprotect?.length, 1);
    assert.equal(w.status.insertFailures, 2);
  });

  it('心跳:GlobalProtect 寫在 gpState 與 read:globalprotect 等,FTP 補漏寫 gpBackfill*;不覆蓋 PA 的 state', async () => {
    const redis = new FakeIngestRedis();
    const ch = new FakeClickHouse();
    const w = make(redis, ch);
    await w.init();
    redis.add('globalprotect', LOGIN, RECV);
    await w.cycle(new AbortController().signal);
    const st = Object.assign(new GpBackfillStatus(), { lastRunAt: '2026-12-09T00:00:00.000Z', lastFiles: 1, lastInserted: 3, lastFailed: 0 });
    const f = gpHeartbeatFields(w, RECV + 60_000, st);
    assert.equal(f.gpState, 'ok');
    assert.equal(f['read:globalprotect'], '1');
    assert.equal(f['inserted:globalprotect'], '1');
    assert.equal(f.gpBackfillInserted, '3');
    assert.equal(f.gpBackfillError, undefined);
    assert.equal(f.state, undefined);
    assert.deepEqual(gpHeartbeatFields(null), {});
    // 還沒跑過補漏:沒有 gpBackfill 欄位
    assert.equal(gpHeartbeatFields(w, RECV, new GpBackfillStatus()).gpBackfillAt, undefined);
  });
});

/* ───────────── FTP 補漏 ───────────── */

const HEADER = ['Receive Time', 'Event ID', 'Stage', 'Authentication Method', 'Source User', 'Source Region', 'Machine Name', 'Public IP', 'Private IP', 'Client Version', 'Client OS', 'Error', 'Description', 'Status', 'Portal', 'Repeat Count'];
const csvLine = (r: Record<string, unknown>) =>
  [r.time, r.eventId, r.stage, r.auth, r.user, r.region, r.machine, r.publicIp, r.privateIp, r.clientVer, r.os, r.error, r.description, r.status, r.portal, r.repeat]
    .map((v) => `"${String(v ?? '').replace(/"/g, '""')}"`)
    .join(',');
const csv = (rows: Record<string, unknown>[]) => [HEADER.join(','), ...rows.map(csvLine)].join('\n') + '\n';

/** 假 Redis(只有補漏狀態用到的指令) */
function fakeStateClient() {
  const kv = new Map<string, string>();
  const h = new Map<string, string>();
  const c = {
    kv,
    h,
    async set(k: string, v: string, nx?: string) {
      if (nx === 'NX' && kv.has(k)) return null;
      kv.set(k, v);
      return 'OK';
    },
    async get(k: string) {
      return kv.get(k) ?? null;
    },
    async hgetall() {
      return Object.fromEntries(h);
    },
    async hset(_k: string, f: string, v: string) {
      h.set(f, v);
      return 1;
    },
    async hdel(_k: string, ...fs: string[]) {
      for (const f of fs) h.delete(f);
      return fs.length;
    },
    async quit() {
      return 'OK';
    },
  };
  return c;
}

const DIR = '/globalprotect';
const FILE_1208 = `${DIR}/PA-560_globalprotect_2026_12_09_last_calendar_day_0.csv`;
/** 2026-12-09 10:00 台灣 */
const NOW = Date.UTC(2026, 11, 9, 2, 0, 0);
const DAY = 86_400_000;

function setupBackfill(opts: { since?: number; ttlDays?: number } = {}) {
  const ftp = createFakeFtp();
  const ch = new FakeClickHouse();
  const client = fakeStateClient();
  if (opts.since !== undefined) client.kv.set(GP_BACKFILL_KEYS.since, String(opts.since));
  const state = createGpBackfillState(client as unknown as GpBackfillClient);
  const logs: { level: string; msg: string; extra?: Record<string, unknown> }[] = [];
  let now = NOW;
  const deps: GpBackfillDeps = {
    ch,
    ftp,
    state,
    log: (level, msg, extra) => void logs.push({ level, msg, extra }),
    signal: new AbortController().signal,
    rules: { dir: DIR, ttlDays: opts.ttlDays ?? 3 },
    now: () => now,
  };
  return { ftp, ch, client, state, deps, logs, setNow: (t: number) => void (now = t) };
}

describe('VP-1 FTP 補漏:只補缺的列', () => {
  it('即時已寫入的列略過,缺的補上(source = ftp);檔內重複的列只寫一次', async () => {
    const { ftp, ch, deps, client } = setupBackfill({ since: Date.UTC(2026, 11, 7, 16) });
    // 即時已寫:登入(帳號寫法和 FTP 的大小寫不同,正規化後相同)
    ch.tables.gp.push(toGpRow(JSON.stringify(LOGIN), RECV, { badTime: false })!);
    ftp.put(FILE_1208, csv([{ ...LOGIN, user: 'CORP\\S000001' }, FAIL, FAIL, LOGOUT]), new Date(Date.UTC(2026, 11, 8, 22, 0)));
    const r = await runGpBackfill(deps);
    assert.deepEqual(r, { files: 1, inserted: 2, failed: 0, lastFileError: null });
    assert.deepEqual(ch.tables.gp.map((x) => [x.event_id, x.source]), [['gateway-register', 'http'], ['portal-auth', 'ftp'], ['gateway-logout', 'ftp']]);
    const saved = JSON.parse(client.h.get(FILE_1208)!);
    assert.equal(saved.state, 'done');
    assert.equal(saved.read, 4);
    assert.equal(saved.inserted, 2);
    assert.equal(saved.skipped, 2); // 即時已有 1 + 檔內重複 1
    // 欄位和即時一致(除了來源與收到時間)
    const ftpFail = ch.tables.gp.find((x) => x.event_id === 'portal-auth')!;
    const httpFail = toGpRow(JSON.stringify(FAIL), RECV, { badTime: false })!;
    assert.deepEqual({ ...ftpFail, source: '', received_at: '' }, { ...httpFail, source: '', received_at: '' });
  });

  it('同一個檔沒變:下一輪不再讀;大小或修改時間變了重做,已寫的列不重複', async () => {
    const { ftp, ch, deps } = setupBackfill({ since: Date.UTC(2026, 11, 7, 16) });
    ftp.put(FILE_1208, csv([LOGIN, LOGOUT]), new Date(Date.UTC(2026, 11, 8, 22, 0)));
    await runGpBackfill(deps);
    const opened = ftp.opened;
    assert.deepEqual(await runGpBackfill(deps), { files: 0, inserted: 0, failed: 0, lastFileError: null });
    assert.equal(ftp.opened, opened);
    ftp.put(FILE_1208, csv([LOGIN, LOGOUT, FAIL]), new Date(Date.UTC(2026, 11, 8, 23, 0)));
    assert.deepEqual(await runGpBackfill(deps), { files: 1, inserted: 1, failed: 0, lastFileError: null });
    assert.equal(ch.tables.gp.length, 3);
  });

  it('重做時去重 token 依批次內容:部分寫入後重做,缺的列仍會寫入(不被當成重送略過)', async () => {
    const { ftp, ch, deps } = setupBackfill({ since: Date.UTC(2026, 11, 7, 16) });
    ftp.put(FILE_1208, csv([LOGIN, LOGOUT]), new Date(Date.UTC(2026, 11, 8, 22, 0)));
    await runGpBackfill(deps);
    const first = ch.calls.filter((c) => c.table === 'gp').map((c) => c.token);
    // 模擬只寫了登入:刪掉登出,檔案「變了」觸發重做
    ch.tables.gp.splice(1, 1);
    ftp.put(FILE_1208, csv([LOGIN, LOGOUT]), new Date(Date.UTC(2026, 11, 8, 23, 0)));
    await runGpBackfill(deps);
    const second = ch.calls.filter((c) => c.table === 'gp').map((c) => c.token);
    assert.equal(ch.tables.gp.length, 2);
    assert.notEqual(second.at(-1), first[0]);
    assert.match(first[0]!, /^gpftp:[0-9a-f]{40}$/);
  });
});

describe('VP-1 FTP 補漏:範圍(Q10 從上線那天起算、保留期限)', () => {
  it('第一次執行把開始保存時間設為當天台灣 00:00;更早的列不補(outOfRange)', async () => {
    const { ftp, ch, deps, client } = setupBackfill();
    ftp.put(FILE_1208, csv([LOGIN, { ...LOGIN, time: '2026/12/09 08:00:00' }]), new Date(Date.UTC(2026, 11, 9, 0, 30)));
    await runGpBackfill(deps);
    assert.equal(client.kv.get(GP_BACKFILL_KEYS.since), String(Date.UTC(2026, 11, 8, 16)));
    assert.equal(ch.tables.gp.length, 1);
    assert.equal(ch.tables.gp[0]!.event_time, '2026-12-09 08:00:00');
    assert.equal(JSON.parse(client.h.get(FILE_1208)!).outOfRange, 1);
  });

  it('開始保存時間設定後不變(SET NX)', async () => {
    const { deps, client, setNow } = setupBackfill();
    await runGpBackfill(deps);
    setNow(NOW + 5 * DAY);
    await runGpBackfill(deps);
    assert.equal(client.kv.get(GP_BACKFILL_KEYS.since), String(taipeiDayStartMs(NOW)));
  });

  it('超過保留期限的列不補;修改時間早於範圍起點的檔整個不讀', async () => {
    const { ftp, ch, deps, client } = setupBackfill({ since: Date.UTC(2026, 10, 1), ttlDays: 3 });
    const old = `${DIR}/PA-560_globalprotect_2026_12_01_last_calendar_day_0.csv`;
    ftp.put(old, csv([{ ...LOGIN, time: '2026/11/30 09:00:00' }]), new Date(Date.UTC(2026, 10, 30, 22)));
    ftp.put(FILE_1208, csv([{ ...LOGIN, time: '2026/12/05 09:00:00' }, { ...LOGIN, time: '2026/12/06 12:00:00' }]), new Date(Date.UTC(2026, 11, 8, 22)));
    const r = await runGpBackfill(deps);
    assert.equal(r.files, 1);
    assert.equal(ftp.opened, 1);
    assert.equal(JSON.parse(client.h.get(old)!).read, 0);
    assert.deepEqual(ch.tables.gp.map((x) => x.event_time), ['2026-12-06 12:00:00']);
  });

  it('時間在未來(超過現在 5 分鐘)或不合法的列不補', async () => {
    const { ftp, ch, deps, client } = setupBackfill({ since: Date.UTC(2026, 11, 7, 16) });
    ftp.put(FILE_1208, csv([LOGIN, { ...LOGIN, time: '2026/12/09 11:00:00' }, { ...LOGIN, time: 'bad' }]), new Date(Date.UTC(2026, 11, 8, 22)));
    await runGpBackfill(deps);
    assert.equal(ch.tables.gp.length, 1);
    const saved = JSON.parse(client.h.get(FILE_1208)!);
    assert.equal(saved.outOfRange, 1);
    assert.equal(saved.badTime, 1);
  });

  it('只看 CSV 檔;FTP 已經沒有的檔的紀錄清掉', async () => {
    const { ftp, deps, client } = setupBackfill({ since: Date.UTC(2026, 11, 7, 16) });
    client.h.set(`${DIR}/gone.csv`, JSON.stringify({ state: 'done' }));
    ftp.put(`${DIR}/notes.txt`, 'x', new Date(Date.UTC(2026, 11, 8, 22)));
    ftp.put(FILE_1208, csv([LOGIN]), new Date(Date.UTC(2026, 11, 8, 22)));
    await runGpBackfill(deps);
    assert.deepEqual([...client.h.keys()], [FILE_1208]);
  });
});

describe('VP-1 FTP 補漏:失敗要明確(AGENT §5)', () => {
  it('ClickHouse 失敗:檔案標 failed(錯誤只留分類),下一輪重做', async () => {
    const { ftp, ch, deps, client, logs } = setupBackfill({ since: Date.UTC(2026, 11, 7, 16) });
    ftp.put(FILE_1208, csv([LOGIN]), new Date(Date.UTC(2026, 11, 8, 22)));
    ch.failWith = new ClickHouseError('Code: 241. Memory limit (for query) exceeded: S000001', 241, 500);
    assert.deepEqual(await runGpBackfill(deps), { files: 1, inserted: 0, failed: 1, lastFileError: 'ClickHouse 錯誤(code 241)' });
    const saved = JSON.parse(client.h.get(FILE_1208)!);
    assert.equal(saved.state, 'failed');
    assert.equal(saved.error, 'ClickHouse 錯誤(code 241)');
    assert.ok(!JSON.stringify(logs).includes('S000001'));
    ch.failWith = null;
    assert.deepEqual(await runGpBackfill(deps), { files: 1, inserted: 1, failed: 0, lastFileError: null });
  });

  it('FTP 讀到一半斷線:標 failed,不寫入半個檔', async () => {
    const { ftp, ch, deps, client } = setupBackfill({ since: Date.UTC(2026, 11, 7, 16) });
    ftp.put(FILE_1208, csv(Array.from({ length: 2000 }, (_, i) => ({ ...FAIL, time: `2026/12/08 10:${String(Math.floor(i / 60) % 60).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}`, publicIp: `198.51.100.${i % 250}` }))), new Date(Date.UTC(2026, 11, 8, 22)));
    ftp.failNext = true;
    const r = await runGpBackfill(deps);
    assert.equal(r.failed, 1);
    assert.equal(ch.tables.gp.length, 0);
    assert.equal(JSON.parse(client.h.get(FILE_1208)!).state, 'failed');
  });

  it('不是 PA 匯出的 CSV(沒有 Receive Time):標 failed', async () => {
    const { ftp, deps, client } = setupBackfill({ since: Date.UTC(2026, 11, 7, 16) });
    ftp.put(FILE_1208, 'a,b,c\n1,2,3\n', new Date(Date.UTC(2026, 11, 8, 22)));
    assert.equal((await runGpBackfill(deps)).failed, 1);
    assert.equal(JSON.parse(client.h.get(FILE_1208)!).state, 'failed');
  });

  it('錯誤訊息只留分類,不帶 FTP 路徑或資料', () => {
    assert.equal(gpErrText(Object.assign(new Error('讀取 FTP 檔案失敗 /globalprotect/x.csv:550'), { code: 'NETOPS_FTP_UNAVAILABLE' })), 'FTP 讀取失敗');
    assert.equal(gpErrText(new ClickHouseError('ClickHouse 連線失敗:ECONNREFUSED', undefined, undefined)), 'ClickHouse 無法使用');
    assert.equal(gpErrText(new TypeError('S000001')), '補漏失敗(TypeError)');
  });

  it('單檔:沒有範圍內的列時不查 ClickHouse', async () => {
    const { ftp, ch, deps } = setupBackfill();
    ftp.put(FILE_1208, csv([LOGIN]), new Date(Date.UTC(2026, 11, 8, 22)));
    const entry = (await ftp.listDir(DIR))[0]!;
    const c = await backfillGpFile(entry, { from: NOW, to: NOW + DAY }, deps);
    assert.deepEqual(c, { read: 1, inserted: 0, skipped: 0, outOfRange: 1, badTime: 0 });
    assert.equal(ch.gpKeysCalls, 0);
  });
});

describe('VP-1 審查修正(資安 M2、M3、L1、L4;程式碼審查 5)', () => {
  it('控制字元(含 C1)換成空白', () => {
    const r = toGpRow(JSON.stringify({ ...LOGIN, machine: 'NB\u0000-\u001b[31m\u0085X', description: 'a\nb' }), RECV, { badTime: false })!;
    assert.equal(r.machine, 'NB - [31m X');
    assert.equal(r.description, 'a b');
  });

  it('開始保存時間在未來(Redis 被改):這一輪改用今天 00:00 並告警,檔案照常補', async () => {
    const { ftp, ch, deps, logs } = setupBackfill({ since: NOW + 30 * DAY });
    const status = new GpBackfillStatus();
    ftp.put(FILE_1208, csv([{ ...LOGIN, time: '2026/12/09 08:00:00' }]), new Date(Date.UTC(2026, 11, 9, 0, 30)));
    await runGpBackfill({ ...deps, status });
    assert.equal(ch.tables.gp.length, 1);
    assert.ok(logs.some((l) => l.level === 'warn' && /開始保存時間在未來/.test(l.msg)));
    assert.equal(status.since, new Date(taipeiDayStartMs(NOW)).toISOString());
  });

  it('檔內時間跨度超過 2 天:視為異常檔(failed),不寫入', async () => {
    const { ftp, ch, deps, client } = setupBackfill({ since: Date.UTC(2026, 10, 1), ttlDays: 30 });
    ftp.put(FILE_1208, csv([{ ...LOGIN, time: '2026/12/01 09:00:00' }, { ...LOGIN, time: '2026/12/08 09:00:00' }]), new Date(Date.UTC(2026, 11, 8, 22)));
    assert.equal((await runGpBackfill(deps)).failed, 1);
    assert.equal(ch.tables.gp.length, 0);
    assert.match(JSON.parse(client.h.get(FILE_1208)!).error, /時間跨度/);
  });

  it('修改時間只比範圍起點早幾小時的檔仍會讀(FTP 時間沒有時區,多留一天)', async () => {
    const { ftp, deps } = setupBackfill({ since: Date.UTC(2026, 11, 8, 16) });
    ftp.put(FILE_1208, csv([{ ...LOGIN, time: '2026/12/09 08:00:00' }]), new Date(Date.UTC(2026, 11, 8, 10)));
    assert.equal((await runGpBackfill(deps)).files, 1);
    assert.equal(ftp.opened, 1);
  });

  it('gpErrText:只有 ClickHouseError 才標 ClickHouse;FTP 的數字 code 不誤標', () => {
    assert.equal(gpErrText(Object.assign(new Error('550 /globalprotect/x'), { code: 550, name: 'FTPError' })), '補漏失敗(FTPError)');
    assert.equal(gpErrText(new ClickHouseError('x', 241, 500)), 'ClickHouse 錯誤(code 241)');
  });
});

describe('VP-1 Gemini 審查修正(!265)', () => {
  it('#1 GP_BYTES_MAX 是 64 MB(netops-ingest 容器 512m 無 swap)', () => {
    assert.equal(GP_BYTES_MAX, 64 * 1024 * 1024);
  });

  it('#1 單檔待寫資料超過大小上限:拋 NETOPS_BACKFILL_TOO_LARGE,不寫入', async () => {
    const { ftp, ch, deps } = setupBackfill();
    ftp.put(FILE_1208, csv([LOGIN, LOGOUT, FAIL]), new Date(Date.UTC(2026, 11, 8, 22)));
    const entry = (await ftp.listDir(DIR))[0]!;
    await assert.rejects(backfillGpFile(entry, { from: 0, to: NOW + DAY }, deps, { bytes: 600 }), (e: { code?: string }) => e.code === 'NETOPS_BACKFILL_TOO_LARGE');
    assert.equal(ch.tables.gp.length, 0);
  });
});

describe('VP-1 Gemini 審查修正(!265)#3 邊界測試', () => {
  it('normalizeGpUser:只有網域前綴、只有 @ 網域都是空帳號;同時有 \ 與 @ 取中間', () => {
    assert.equal(normalizeGpUser('corp\\'), '');
    assert.equal(normalizeGpUser('@corp.example.com'), '');
    assert.equal(normalizeGpUser('corp\\s000001@corp.example.com'), 'S000001');
  });

  it('FTP 列目錄失敗:這一輪拋錯、不清除既有的檔案紀錄;補漏迴圈把錯誤分類記在 lastError', async () => {
    const { ftp, deps, client } = setupBackfill({ since: Date.UTC(2026, 11, 7, 16) });
    client.h.set(FILE_1208, JSON.stringify({ state: 'done', size: 1, modified: 'x' }));
    ftp.withSession = async () => {
      throw Object.assign(new Error('530 Login incorrect /globalprotect'), { code: 'NETOPS_FTP_UNAVAILABLE' });
    };
    await assert.rejects(runGpBackfill(deps), /530/);
    assert.ok(client.h.has(FILE_1208), '不 prune');
    const ctl = new AbortController();
    const status = new GpBackfillStatus();
    await gpBackfillLoop({ ...deps, signal: ctl.signal, status, firstDelayMs: 0, intervalMs: 60_000, log: (level) => void (level === 'warn' && ctl.abort()) });
    assert.equal(status.lastError, 'FTP 讀取失敗');
    assert.ok(client.h.has(FILE_1208));
  });

  it('單檔超過列數上限:這個檔標 failed(NETOPS_BACKFILL_TOO_MANY),不寫入', async () => {
    const { ftp, ch, deps } = setupBackfill();
    ftp.put(FILE_1208, csv([LOGIN, LOGOUT, FAIL]), new Date(Date.UTC(2026, 11, 8, 22)));
    const entry = (await ftp.listDir(DIR))[0]!;
    await assert.rejects(backfillGpFile(entry, { from: 0, to: NOW + DAY }, deps, { rows: 2 }), (e: { code?: string }) => e.code === 'NETOPS_BACKFILL_TOO_MANY');
    assert.equal(ch.tables.gp.length, 0);
  });
});

describe('VP-1 Gemini 審查修正(!265)#4 單檔失敗留在 lastError', () => {
  it('整輪沒拋錯但有檔案失敗:lastError = 最後一個檔的失敗分類;之後全部成功才清空', async () => {
    const { ftp, deps } = setupBackfill({ since: Date.UTC(2026, 11, 7, 16) });
    ftp.put(FILE_1208, 'a,b,c\n1,2,3\n', new Date(Date.UTC(2026, 11, 8, 22)));
    const status = new GpBackfillStatus();
    let ctl = new AbortController();
    const once = () => gpBackfillLoop({ ...deps, signal: ctl.signal, status, firstDelayMs: 0, intervalMs: 60_000, log: () => ctl.abort() });
    await once();
    assert.equal(status.lastFailed, 1);
    assert.equal(status.lastError, '補漏失敗(Error)'); // 格式錯誤的 CSV:錯誤只留分類
    ftp.put(FILE_1208, csv([LOGIN]), new Date(Date.UTC(2026, 11, 8, 23)));
    ctl = new AbortController();
    await once();
    assert.equal(status.lastFailed, 0);
    assert.equal(status.lastError, null);
  });
});

describe('VP-1 設定', () => {
  const base = { GW_ENV: 'test', REDIS_URL: 'redis://r:6379/0', CLICKHOUSE_URL: 'http://ch:8123', CLICKHOUSE_USER: 'netops_writer', CLICKHOUSE_PASSWORD: 'x' };
  it('NETOPS_TTL_GP_DAYS:正式區預設 365、其他 3;可設定(1–3650)', () => {
    assert.equal(loadIngestConfig(base).gpTtlDays, 3);
    assert.equal(loadIngestConfig({ ...base, NETOPS_TTL_GP_DAYS: '30' }).gpTtlDays, 30);
    assert.throws(() => loadIngestConfig({ ...base, NETOPS_TTL_GP_DAYS: '0' }), /NETOPS_TTL_GP_DAYS/);
  });
  it('taipeiDayStartMs:台灣當天 00:00', () => {
    assert.equal(taipeiDayStartMs(Date.UTC(2026, 11, 9, 2)), Date.UTC(2026, 11, 8, 16));
    assert.equal(taipeiDayStartMs(Date.UTC(2026, 11, 8, 16)), Date.UTC(2026, 11, 8, 16));
    assert.equal(taipeiDayStartMs(Date.UTC(2026, 11, 8, 15, 59)), Date.UTC(2026, 11, 7, 16));
  });
});
