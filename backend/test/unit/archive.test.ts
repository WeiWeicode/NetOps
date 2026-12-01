/**
 * C4 冷歸檔單元測試:歸檔排程(Archiver,真暫存目錄 + 假 ClickHouse)、檔名與路徑、設定、冷明細的歸檔檢查與錯誤對應。
 * 真 ClickHouse 的匯出 / file() 讀回在 test/integration/archive.int.test.ts。
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { AppError } from '../../src/errors.js';
import {
  addDays,
  archiveRelPath,
  coldSource,
  daysCovering,
  exportSql,
  isDay,
  parseArchiveName,
  taipeiDay,
  type ArchiveKind,
  type ArchiveWriterClient,
  type ColdFileClient,
  type ManifestEntry,
} from '../../src/infra/clickhouse/archive.js';
import { ClickHouseError } from '../../src/infra/clickhouse/index.js';
import { COLD_RESERVE_KEY, createColdLock, type ColdLock } from '../../src/infra/redis/cold-lock.js';
import { ARCHIVE_MARKER, archiveHeartbeatFields, Archiver, brief, defaultAlertDays, keepReason, MIN_FREE_BYTES } from '../../src/ingest/archive.js';
import { IngestConfigError, loadIngestConfig } from '../../src/ingest/config.js';
import { createColdSlice, missingDays } from '../../src/modules/pa-heat/cold.js';

const tmpRoot = mkdtempSync(path.join(os.tmpdir(), 'netops-archive-'));
after(() => rmSync(tmpRoot, { recursive: true, force: true }));
let seq = 0;
function dirs(marker = true) {
  const base = path.join(tmpRoot, String(seq++));
  const dir = path.join(base, 'nas');
  const staging = path.join(base, 'staging');
  mkdirSync(dir, { recursive: true });
  if (marker) writeFileSync(path.join(dir, ARCHIVE_MARKER), '');
  return { dir, staging };
}

/** 假 ClickHouse:每天的來源列數、匯出內容(位元組)、manifest */
function fakeCh(rows: Record<string, number> = {}) {
  const manifest = new Map<string, ManifestEntry>();
  const exports: string[] = [];
  let failExport = false;
  /** Parquet 讀回的列數(預設同來源) */
  const parquetRows: Record<string, number> = {};
  const k = (kind: ArchiveKind, day: string) => `${kind}:${day}`;
  const ch: ArchiveWriterClient = {
    async exportParquet(kind, day) {
      if (failExport) throw new ClickHouseError('ClickHouse 連線失敗:ECONNREFUSED', undefined, undefined);
      exports.push(k(kind, day));
      const body = Buffer.from(`PAR1-${kind}-${day}-${rows[k(kind, day)] ?? 0}`);
      return new ReadableStream<Uint8Array>({
        start(c) {
          c.enqueue(new Uint8Array(body));
          c.close();
        },
      });
    },
    countDay: async (kind, day) => rows[k(kind, day)] ?? 0,
    async countDays(kind, from, to) {
      const m = new Map<string, number>();
      for (let d = from; d <= to; d = addDays(d, 1)) m.set(d, rows[k(kind, d)] ?? 0);
      return m;
    },
    manifest: async (days) => [...manifest.values()].filter((e) => days.includes(e.day)),
    async writeManifest(entries) {
      for (const e of entries) manifest.set(k(e.kind, e.day), e);
    },
  };
  const cold: ColdFileClient = {
    parquetCount: async (kind, day) => parquetRows[k(kind, day)] ?? rows[k(kind, day)] ?? 0,
    manifest: ch.manifest,
    rows: async () => [],
  };
  return { ch, cold, manifest, exports, rows, parquetRows, setFailExport: (v: boolean) => (failExport = v) };
}

function memLock(): ColdLock & { held: () => string | null; hold: (v: string | null) => void; reserved: () => boolean } {
  let held: string | null = null;
  let reserved = false;
  const lock = createColdLock({
    set: async (_k, v) => (held ? null : ((held = v), 'OK')),
    get: async () => (reserved ? '1' : null),
    async eval(script, _n, k, v) {
      if (k === COLD_RESERVE_KEY) return (reserved = script.includes("'set'")), 1;
      return held === v ? (script.includes('pexpire') ? 1 : ((held = null), 1)) : 0;
    },
    quit: async () => 'OK',
  });
  return Object.assign(lock, { held: () => held, hold: (v: string | null) => (held = v), reserved: () => reserved });
}

const logs: { level: string; msg: string }[] = [];
const log = (level: 'info' | 'warn' | 'error', msg: string) => void logs.push({ level, msg });
/** 2026-11-12 03:00 台灣時間 */
const T0 = Date.parse('2026-11-12T03:00:00+08:00');
const opts = (d: { dir: string; staging: string }, extra: Partial<{ keepDays: number; alertDays: number; maxBytes: number }> = {}) => ({
  ...d,
  keepDays: extra.keepDays ?? 14,
  alertDays: extra.alertDays ?? 2,
  ttlDays: { traffic: 3, threat: 3 },
  maxBytes: extra.maxBytes ?? 1024 * 1024,
});
const signal = new AbortController().signal;
/** 只看原始表(traffic / threat)的項目;彙總表另外驗證 */
const RAW = /^(traffic|threat):/;
const raw = (xs: readonly string[]) => xs.filter((x) => RAW.test(x));
const derivedOnly = (xs: readonly string[]) => xs.filter((x) => !RAW.test(x));
const AGG = ['heat_5m', 'heat_1h', 'heat_1d', 'hourly_app', 'hourly_src'];

describe('歸檔檔名與日期', () => {
  it('日期驗證、台灣日、涵蓋的日子', () => {
    assert.ok(isDay('2026-11-12'));
    for (const bad of ['2026-11-31', '2026-1-1', '../2026-11-12', '2026-11-12/..', '']) assert.equal(isDay(bad), false, bad);
    assert.equal(taipeiDay(Date.parse('2026-11-11T16:00:00Z')), '2026-11-12');
    assert.equal(addDays('2026-01-01', -1), '2025-12-31');
    assert.deepEqual(daysCovering(Date.parse('2026-11-10T22:00:00+08:00'), Date.parse('2026-11-11T02:00:00+08:00')), ['2026-11-10', '2026-11-11']);
    assert.deepEqual(daysCovering(Date.parse('2026-11-10T00:00:00+08:00'), Date.parse('2026-11-11T00:00:00+08:00')), ['2026-11-10']);
  });

  it('路徑只由常數與日期組成;不是本系統的檔名不處理', () => {
    assert.equal(archiveRelPath('traffic', '2026-11-12'), '2026/pa_traffic_2026-11-12.parquet');
    assert.throws(() => archiveRelPath('threat', "2026-11-12' OR 1"));
    assert.deepEqual(parseArchiveName('pa_threat_2026-11-01.parquet.sha256'), { kind: 'threat', day: '2026-11-01', ext: '.sha256' });
    assert.equal(parseArchiveName('netops-kb-test-20261104.tar.gz'), null);
    assert.equal(parseArchiveName('pa_traffic_2026-13-01.parquet'), null);
  });

  it('彙總表檔名:pa_traffic 與 pa_traffic_hourly_app 不會混淆', () => {
    assert.equal(archiveRelPath('heat_1d', '2026-11-14'), '2026/pa_heat_1d_2026-11-14.parquet');
    assert.equal(archiveRelPath('hourly_app', '2026-11-14'), '2026/pa_traffic_hourly_app_2026-11-14.parquet');
    assert.deepEqual(parseArchiveName('pa_traffic_hourly_app_2026-11-14.parquet'), { kind: 'hourly_app', day: '2026-11-14', ext: '' });
    assert.deepEqual(parseArchiveName('pa_traffic_hourly_src_2026-11-14.parquet.tmp'), { kind: 'hourly_src', day: '2026-11-14', ext: '.tmp' });
    assert.deepEqual(parseArchiveName('pa_heat_5m_2026-11-14.parquet.sha256'), { kind: 'heat_5m', day: '2026-11-14', ext: '.sha256' });
    assert.equal(parseArchiveName('pa_heat_2m_2026-11-14.parquet'), null);
    assert.equal(parseArchiveName('pa_traffic_hourly_2026-11-14.parquet'), null);
  });

  it('匯出 SQL:原始表格式不變;彙總表 FINAL、欄位順序不變(REPLACE)、聚合狀態轉 hex、IP 轉文字', () => {
    const t = exportSql('traffic');
    assert.match(t, /^SELECT \* EXCEPT \(src, dst, nat_src, nat_dst\), replaceRegexpOne\(toString\(src\)/);
    assert.match(t, /FROM netops\.pa_traffic_logs\s+WHERE event_time >= toDateTime\(\{from:UInt32\}\) AND event_time < toDateTime\(\{to:UInt32\}\)/);
    assert.doesNotMatch(t, /FINAL/);
    const h = exportSql('heat_5m');
    assert.match(h, /^SELECT \* REPLACE \(hex\(CAST\(top_bytes_src AS String\)\) AS top_bytes_src, hex\(CAST\(top_deny_src AS String\)\) AS top_deny_src, hex\(CAST\(top_thr_src AS String\)\) AS top_thr_src\)/);
    assert.match(h, /FROM netops\.pa_heat_5m FINAL\s+WHERE bucket >= toDateTime\(\{from:UInt32\}\) AND bucket < toDateTime\(\{to:UInt32\}\)/);
    assert.match(exportSql('heat_1d'), /FROM netops\.pa_heat_1d FINAL/);
    assert.match(exportSql('hourly_src'), /^SELECT \* REPLACE \(replaceRegexpOne\(toString\(src\), '\^::ffff:', ''\) AS src\) FROM netops\.pa_traffic_hourly_src FINAL\s+WHERE hour >= /);
    assert.match(exportSql('hourly_app'), /^SELECT \* FROM netops\.pa_traffic_hourly_app FINAL\s+WHERE hour >= /);
  });

  it('冷資料來源:IP 轉回 IPv6、時間轉回台灣時區、跨日 UNION ALL;日期不合法丟錯', () => {
    const s = coldSource('traffic', ['2026-11-01', '2026-11-02']);
    assert.match(s, /file\('archive\/2026\/pa_traffic_2026-11-01\.parquet', 'Parquet'\) UNION ALL/);
    assert.match(s, /toIPv6\(nat_dst\) AS nat_dst/);
    assert.match(s, /toDateTime\(session_start, 'Asia\/Taipei'\) AS session_start/);
    assert.doesNotMatch(coldSource('threat', ['2026-11-01']), /session_start/);
    assert.throws(() => coldSource('traffic', ["2026-11-01') --"]));
  });
});

describe('Archiver.archiveOne', () => {
  it('匯出 → 暫存 → NAS:正式檔、.sha256、manifest ok;暫存與 .tmp 清掉', async () => {
    const d = dirs();
    const f = fakeCh({ 'traffic:2026-11-11': 42 });
    const a = new Archiver({ ch: f.ch, cold: f.cold, lock: memLock(), log, pauseMs: 0, freeBytes: async () => Infinity, now: () => T0 }, opts(d));
    const e = await a.archiveOne('traffic', '2026-11-11', signal);
    const final = path.join(d.dir, '2026', 'pa_traffic_2026-11-11.parquet');
    const body = readFileSync(final);
    const sha = createHash('sha256').update(body).digest('hex');
    assert.equal(e.status, 'ok');
    assert.equal(e.rows, 42);
    assert.equal(e.bytes, body.length);
    assert.equal(e.sha256, sha);
    assert.equal(e.path, '2026/pa_traffic_2026-11-11.parquet');
    assert.equal(readFileSync(`${final}.sha256`, 'utf8'), `${sha}  pa_traffic_2026-11-11.parquet\n`);
    assert.equal(f.manifest.get('traffic:2026-11-11')?.status, 'ok');
    assert.deepEqual(readdirSync(path.join(d.dir, '2026')).sort(), ['pa_traffic_2026-11-11.parquet', 'pa_traffic_2026-11-11.parquet.sha256']);
    assert.deepEqual(readdirSync(d.staging), []);
  });

  it('Parquet 讀回列數和來源不同:失敗,不留 .tmp,原本的正式檔不動', async () => {
    const d = dirs();
    const f = fakeCh({ 'threat:2026-11-11': 10 });
    mkdirSync(path.join(d.dir, '2026'));
    writeFileSync(path.join(d.dir, '2026', 'pa_threat_2026-11-11.parquet'), 'old');
    f.parquetRows['threat:2026-11-11'] = 9;
    const a = new Archiver({ ch: f.ch, cold: f.cold, lock: memLock(), log, pauseMs: 0, freeBytes: async () => Infinity, now: () => T0 }, opts(d));
    await assert.rejects(a.archiveOne('threat', '2026-11-11', signal), /列數不一致:來源 10、Parquet 9/);
    assert.deepEqual(readdirSync(path.join(d.dir, '2026')), ['pa_threat_2026-11-11.parquet']);
    assert.equal(readFileSync(path.join(d.dir, '2026', 'pa_threat_2026-11-11.parquet'), 'utf8'), 'old');
    assert.deepEqual(readdirSync(d.staging), []);
  });
});

describe('Archiver.tick', () => {
  it('沒有標記檔:不寫任何檔,狀態 nas-missing', async () => {
    const d = dirs(false);
    const f = fakeCh({ 'traffic:2026-11-11': 5 });
    const a = new Archiver({ ch: f.ch, cold: f.cold, lock: memLock(), log, pauseMs: 0, freeBytes: async () => Infinity, now: () => T0 }, opts(d));
    await a.tick(signal);
    assert.equal(a.status.state, 'nas-missing');
    assert.deepEqual(f.exports, []);
    assert.deepEqual(readdirSync(d.dir), []);
    assert.match(archiveHeartbeatFields(a).archiveError ?? '', /標記檔/);
  });

  it('02:30 後處理前一天,並補原始表還完整的更早日子(TTL 3 天 → 前天、昨天);第二輪沒有要做的', async () => {
    const d = dirs();
    const f = fakeCh({ 'traffic:2026-11-10': 1, 'traffic:2026-11-11': 2, 'threat:2026-11-11': 3 });
    const a = new Archiver({ ch: f.ch, cold: f.cold, lock: memLock(), log, pauseMs: 0, freeBytes: async () => Infinity, now: () => T0 }, opts(d));
    await a.tick(signal);
    assert.deepEqual(raw(f.exports), ['threat:2026-11-10', 'traffic:2026-11-10', 'threat:2026-11-11', 'traffic:2026-11-11']);
    // 彙總表同樣兩天,同一天排在原始表後面
    assert.deepEqual(f.exports.slice(0, 7), ['threat:2026-11-10', 'traffic:2026-11-10', 'heat_1d:2026-11-10', 'heat_1h:2026-11-10', 'heat_5m:2026-11-10', 'hourly_app:2026-11-10', 'hourly_src:2026-11-10']);
    assert.equal(derivedOnly(f.exports).length, 10);
    assert.equal(a.status.state, 'ok');
    assert.equal(a.status.archived, 14);
    assert.deepEqual(a.status.lastOk, { threat: '2026-11-11', traffic: '2026-11-11', heat_5m: '2026-11-11', heat_1h: '2026-11-11', heat_1d: '2026-11-11', hourly_app: '2026-11-11', hourly_src: '2026-11-11' });
    assert.equal(f.manifest.get('heat_1d:2026-11-11')?.path, '2026/pa_heat_1d_2026-11-11.parquet');
    assert.ok(existsSync(path.join(d.dir, '2026', 'pa_traffic_hourly_src_2026-11-10.parquet.sha256')));
    await a.tick(signal);
    assert.equal(f.exports.length, 14);
    const hb = archiveHeartbeatFields(a);
    assert.equal(hb.archiveState, 'ok');
    assert.equal(hb['archiveLastOk:traffic'], '2026-11-11');
    assert.equal(hb['archiveLastOk:heat_5m'], '2026-11-11');
  });

  it('02:30 前不處理前一天', async () => {
    const d = dirs();
    const f = fakeCh();
    const a = new Archiver({ ch: f.ch, cold: f.cold, lock: memLock(), log, pauseMs: 0, freeBytes: async () => Infinity, now: () => Date.parse('2026-11-12T02:29:00+08:00') }, opts(d));
    await a.tick(signal);
    assert.deepEqual(raw(f.exports), ['threat:2026-11-10', 'traffic:2026-11-10']);
    assert.deepEqual(derivedOnly(f.exports), AGG.map((k) => `${k}:2026-11-10`).sort());
  });

  it('失敗記 failed、1 小時後才重試;D+alertDays 還沒成功 → late(心跳告警)', async () => {
    const d = dirs();
    const f = fakeCh();
    let now = T0;
    const a = new Archiver({ ch: f.ch, cold: f.cold, lock: memLock(), log, pauseMs: 0, freeBytes: async () => Infinity, now: () => now }, opts(d, { alertDays: 2 }));
    f.setFailExport(true);
    await a.tick(signal);
    assert.equal(f.manifest.get('traffic:2026-11-11')?.status, 'failed');
    assert.match(f.manifest.get('traffic:2026-11-11')?.error ?? '', /ECONNREFUSED/);
    // 2026-11-10 是 D+2 → late
    assert.equal(a.status.state, 'late');
    // 逾期告警只算原始表
    assert.deepEqual(a.status.late, ['traffic:2026-11-10', 'threat:2026-11-10']);
    assert.equal(f.manifest.get('heat_5m:2026-11-11')?.status, 'failed');
    assert.ok(logs.some((l) => l.level === 'error' && /逾期/.test(l.msg)));
    f.setFailExport(false);
    now = T0 + 30 * 60_000;
    await a.tick(signal);
    assert.deepEqual(f.exports, []);
    now = T0 + 61 * 60_000;
    await a.tick(signal);
    assert.equal(f.exports.length, 14);
    assert.equal(a.status.state, 'ok');
    assert.deepEqual(a.status.late, []);
  });

  it('冷查詢鎖被佔用:這一輪不歸檔;歸檔中持有鎖,結束後釋放', async () => {
    const d = dirs();
    const f = fakeCh({ 'traffic:2026-11-11': 1 });
    const lock = memLock();
    lock.hold('someone');
    const a = new Archiver({ ch: f.ch, cold: f.cold, lock, log, pauseMs: 0, freeBytes: async () => Infinity, now: () => T0, lockWaitMs: 1 }, opts(d));
    await a.tick(signal);
    assert.deepEqual(f.exports, []);
    lock.hold(null);
    await a.tick(signal);
    assert.equal(f.exports.length, 14);
    assert.equal(lock.held(), null);
  });

  it('歸檔後來源列數變了(補漏、去重):重新歸檔', async () => {
    const d = dirs();
    const f = fakeCh({ 'traffic:2026-11-11': 5 });
    let now = T0;
    const a = new Archiver({ ch: f.ch, cold: f.cold, lock: memLock(), log, pauseMs: 0, freeBytes: async () => Infinity, now: () => now }, opts(d));
    await a.tick(signal);
    f.rows['traffic:2026-11-11'] = 7;
    now = T0 + 61 * 60_000;
    await a.tick(signal);
    assert.equal(f.exports.at(-1), 'traffic:2026-11-11');
    assert.equal(f.manifest.get('traffic:2026-11-11')?.rows, 7);
  });

  it('來源已被 TTL 刪除(0 列)但歸檔有資料:不用 0 列檔覆寫,保留既有檔與 manifest,只記一次 warn(MR !205 M2-1)', async () => {
    const d = dirs();
    const f = fakeCh({ 'traffic:2026-11-11': 5, 'threat:2026-11-11': 3 });
    let now = T0;
    const a = new Archiver({ ch: f.ch, cold: f.cold, lock: memLock(), log, pauseMs: 0, freeBytes: async () => Infinity, now: () => now }, opts(d));
    await a.tick(signal);
    const file = path.join(d.dir, archiveRelPath('traffic', '2026-11-11'));
    const before = readFileSync(file);
    const exportsBefore = f.exports.length;
    const warnsBefore = logs.filter((x) => x.level === 'warn' && x.msg.includes('保留既有歸檔')).length;
    f.rows['traffic:2026-11-11'] = 0;
    f.rows['threat:2026-11-11'] = 0;
    now = T0 + 61 * 60_000;
    await a.tick(signal);
    now = T0 + 122 * 60_000;
    await a.tick(signal);
    assert.equal(raw(f.exports.slice(exportsBefore)).length, 0, '不可重新匯出 0 列');
    assert.deepEqual(readFileSync(file), before);
    assert.equal(f.manifest.get('traffic:2026-11-11')?.rows, 5);
    assert.equal(f.manifest.get('traffic:2026-11-11')?.status, 'ok');
    assert.equal(logs.filter((x) => x.level === 'warn' && x.msg.includes('保留既有歸檔')).length - warnsBefore, 2, 'traffic、threat 各記一次');
  });

  it('keepReason:0 列、快到期(age ≥ ttl − 2)變少不覆寫;較新的日子變少、變多照常覆寫', () => {
    // (來源, 既有歸檔, age, ttl)
    assert.equal(keepReason(0, 5, 0, 14), 'empty');
    assert.equal(keepReason(3, 5, 12, 14), 'near-expiry', '剛好 ttl − 2');
    assert.equal(keepReason(3, 5, 13, 14), 'near-expiry');
    assert.equal(keepReason(3, 5, 11, 14), null, 'ttl − 3:去重,照常覆寫');
    assert.equal(keepReason(7, 5, 13, 14), null, '變多(補漏)照常覆寫');
    assert.equal(keepReason(5, 5, 13, 14), null);
    assert.equal(keepReason(0, 0, 13, 14), null, '既有歸檔本來就空');
    assert.equal(keepReason(0, -1, 13, 14), null, '既有檔讀不到');
  });

  it('快到期的日子來源變少:不縮小、只記一次 warn;較新的日子變少照常重新歸檔(去重);變多照常;寫入前同一規則(需求方 2026-12-01)', async () => {
    const d = dirs();
    // TTL 5 天:今天 11-12,範圍 11-08 ~ 11-11;11-09 age 3 = ttl − 2(快到期)、11-10 age 2 = ttl − 3
    const f = fakeCh({ 'traffic:2026-11-09': 10, 'traffic:2026-11-10': 10, 'threat:2026-11-09': 1, 'threat:2026-11-10': 1 });
    let now = T0;
    const o = { ...opts(d), ttlDays: { traffic: 5, threat: 5 } };
    const a = new Archiver({ ch: f.ch, cold: f.cold, lock: memLock(), log, pauseMs: 0, freeBytes: async () => Infinity, now: () => now }, o);
    await a.tick(signal);
    assert.equal(f.manifest.get('traffic:2026-11-09')?.rows, 10);
    const file09 = path.join(d.dir, archiveRelPath('traffic', '2026-11-09'));
    const before09 = readFileSync(file09);
    const warnsBefore = logs.filter((x) => x.level === 'warn' && x.msg.includes('不縮小')).length;
    f.rows['traffic:2026-11-09'] = 6;
    f.rows['traffic:2026-11-10'] = 6;
    now = T0 + 61 * 60_000;
    await a.tick(signal);
    now = T0 + 122 * 60_000;
    await a.tick(signal);
    assert.equal(f.manifest.get('traffic:2026-11-09')?.rows, 10, 'ttl − 2:不縮小');
    assert.deepEqual(readFileSync(file09), before09);
    assert.equal(f.manifest.get('traffic:2026-11-10')?.rows, 6, 'ttl − 3:跟著去重');
    assert.equal(logs.filter((x) => x.level === 'warn' && x.msg.includes('不縮小')).length - warnsBefore, 1, '每類型每天一次');
    // 快到期的日子變多(補漏)照常重新歸檔
    f.rows['traffic:2026-11-09'] = 12;
    now = T0 + 183 * 60_000;
    await a.tick(signal);
    assert.equal(f.manifest.get('traffic:2026-11-09')?.rows, 12);
    // 寫入前同一規則:manifest 找不到、快到期、NAS 既有檔 12 列、來源變 8 列 → 不覆寫、不記 failed
    f.manifest.delete('traffic:2026-11-09');
    f.rows['traffic:2026-11-09'] = 8;
    f.parquetRows['traffic:2026-11-09'] = 12;
    const exportsBefore = f.exports.length;
    now = T0 + 244 * 60_000;
    await a.tick(signal);
    assert.equal(f.exports.slice(exportsBefore).filter((x) => x === 'traffic:2026-11-09').length, 0);
    assert.notEqual(f.manifest.get('traffic:2026-11-09')?.status, 'failed');
    assert.notEqual(a.status.state, 'failing');
  });

  it('寫入端防線:manifest 找不到(或失敗)但 NAS 已有非空正式檔、來源 0 列:不覆蓋、不記 failed(資安審查 L)', async () => {
    const d = dirs();
    const f = fakeCh({ 'traffic:2026-11-11': 5, 'threat:2026-11-11': 3 });
    let now = T0;
    const a = new Archiver({ ch: f.ch, cold: f.cold, lock: memLock(), log, pauseMs: 0, freeBytes: async () => Infinity, now: () => now }, opts(d));
    await a.tick(signal);
    const file = path.join(d.dir, archiveRelPath('traffic', '2026-11-11'));
    const before = readFileSync(file);
    // manifest 表重建(紀錄不見)、來源已被 TTL 刪光;NAS 上的正式檔還在(讀回 5 列)
    f.manifest.delete('traffic:2026-11-11');
    f.rows['traffic:2026-11-11'] = 0;
    f.parquetRows['traffic:2026-11-11'] = 5;
    const exportsBefore = f.exports.length;
    now = T0 + 11 * 60_000;
    await a.tick(signal);
    assert.equal(f.exports.slice(exportsBefore).filter((x) => x === 'traffic:2026-11-11').length, 0);
    assert.deepEqual(readFileSync(file), before);
    assert.notEqual(f.manifest.get('traffic:2026-11-11')?.status, 'failed');
    assert.notEqual(a.status.state, 'failing');
    // 既有檔是空的(或讀不到)時照常歸檔
    const d2 = dirs();
    const f2 = fakeCh({ 'traffic:2026-11-11': 0, 'threat:2026-11-11': 0 });
    const a2 = new Archiver({ ch: f2.ch, cold: f2.cold, lock: memLock(), log, pauseMs: 0, freeBytes: async () => Infinity, now: () => T0 }, opts(d2));
    await a2.tick(signal);
    assert.equal(f2.manifest.get('traffic:2026-11-11')?.status, 'ok');
    assert.equal(f2.manifest.get('traffic:2026-11-11')?.rows, 0);
  });

  it('既有正式檔讀不到列數:不覆寫、不記 failed、1 小時後再試;保留既有歸檔時清掉逾期告警(Gemini 複審 note 1407)', async () => {
    const d = dirs();
    const f = fakeCh({ 'traffic:2026-11-10': 5, 'threat:2026-11-10': 2, 'traffic:2026-11-11': 5, 'threat:2026-11-11': 2 });
    let now = T0;
    const a = new Archiver({ ch: f.ch, cold: f.cold, lock: memLock(), log, pauseMs: 0, freeBytes: async () => Infinity, now: () => now }, opts(d));
    await a.tick(signal);
    const file = path.join(d.dir, archiveRelPath('traffic', '2026-11-10'));
    const before = readFileSync(file);
    // ① manifest 遺失、netops_cold 暫時讀不到既有檔:不覆寫
    f.manifest.delete('traffic:2026-11-10');
    const realCount = f.cold.parquetCount;
    f.cold.parquetCount = async (kind, day, tmp) => {
      if (!tmp && kind === 'traffic' && day === '2026-11-10') throw new ClickHouseError('ClickHouse 連線失敗:逾時', undefined, undefined);
      return realCount(kind, day, tmp);
    };
    f.rows['traffic:2026-11-10'] = 7;
    const exportsBefore = f.exports.length;
    const warnsBefore = logs.filter((x) => x.msg.includes('讀不到列數')).length;
    now = T0 + 11 * 60_000;
    await a.tick(signal);
    assert.equal(f.exports.slice(exportsBefore).filter((x) => x === 'traffic:2026-11-10').length, 0, '讀不到既有檔時不匯出、不覆寫');
    assert.deepEqual(readFileSync(file), before);
    assert.notEqual(f.manifest.get('traffic:2026-11-10')?.status, 'failed');
    assert.notEqual(a.status.state, 'failing');
    assert.equal(logs.filter((x) => x.msg.includes('讀不到列數')).length - warnsBefore, 1);
    // 1 小時內不再試;恢復後照常(來源變多 → 重新歸檔)
    f.cold.parquetCount = realCount;
    now = T0 + 21 * 60_000;
    await a.tick(signal);
    assert.equal(f.manifest.get('traffic:2026-11-10'), undefined);
    now = T0 + 72 * 60_000;
    await a.tick(signal);
    assert.equal(f.manifest.get('traffic:2026-11-10')?.rows, 7);
    // ② manifest 遺失、逾 alertDays(late)、來源 0 列 → 保留既有歸檔並清掉 late
    f.manifest.delete('traffic:2026-11-10');
    f.rows['traffic:2026-11-10'] = 0;
    f.parquetRows['traffic:2026-11-10'] = 7;
    const a2 = new Archiver({ ch: f.ch, cold: f.cold, lock: memLock(), log, pauseMs: 0, freeBytes: async () => Infinity, now: () => now }, opts(d, { alertDays: 1 }));
    await a2.tick(signal);
    assert.ok(!a2.status.late.includes('traffic:2026-11-10'), `late 應清掉:${a2.status.late.join(',')}`);
  });

  it('匯出期間快到期的日子又被 TTL 刪掉一部分:改名前再判斷一次,不覆寫(資安審查 L3)', async () => {
    const d = dirs();
    const f = fakeCh({ 'traffic:2026-11-09': 10, 'threat:2026-11-09': 1 });
    let now = T0;
    const a = new Archiver({ ch: f.ch, cold: f.cold, lock: memLock(), log, pauseMs: 0, freeBytes: async () => Infinity, now: () => now }, { ...opts(d), ttlDays: { traffic: 5, threat: 5 } });
    await a.tick(signal);
    const file = path.join(d.dir, archiveRelPath('traffic', '2026-11-09'));
    const before = readFileSync(file);
    // 補漏讓來源變多(12,通過匯出前檢查);匯出時 TTL 又刪到 6
    f.rows['traffic:2026-11-09'] = 12;
    f.parquetRows['traffic:2026-11-09'] = 12;
    const exp = f.ch.exportParquet;
    f.ch.exportParquet = async (kind, day, sig) => {
      const body = await exp(kind, day, sig);
      if (kind === 'traffic' && day === '2026-11-09') {
        f.rows['traffic:2026-11-09'] = 6;
        delete f.parquetRows['traffic:2026-11-09'];
      }
      return body;
    };
    now = T0 + 61 * 60_000;
    await a.tick(signal);
    assert.deepEqual(readFileSync(file), before, '正式檔不變');
    assert.equal(f.manifest.get('traffic:2026-11-09')?.rows, 10);
    assert.ok(!existsSync(`${file}.tmp`));
    assert.notEqual(a.status.state, 'failing');
  });

  it('原始表重新歸檔後,依賴它的彙總表下一輪跟著重做;之後不再重做', async () => {
    const d = dirs();
    const f = fakeCh({ 'traffic:2026-11-11': 5, 'threat:2026-11-11': 2 });
    let now = T0;
    const a = new Archiver({ ch: f.ch, cold: f.cold, lock: memLock(), log, pauseMs: 0, freeBytes: async () => Infinity, now: () => now }, opts(d));
    await a.tick(signal);
    assert.equal(f.exports.length, 14);
    // 彙總表的來源列數變了(補漏只改數值)不會觸發;原始表 THREAT 列數變了才會
    f.rows['heat_5m:2026-11-11'] = 99;
    f.rows['threat:2026-11-11'] = 3;
    now = T0 + 61 * 60_000;
    await a.tick(signal);
    assert.deepEqual(f.exports.slice(14), ['threat:2026-11-11']);
    now = T0 + 71 * 60_000;
    await a.tick(signal);
    // heat 依賴 TRAFFIC + 威脅;hourly 只依賴 TRAFFIC
    assert.deepEqual(f.exports.slice(15), ['heat_1d:2026-11-11', 'heat_1h:2026-11-11', 'heat_5m:2026-11-11']);
    assert.equal(f.manifest.get('heat_5m:2026-11-11')?.rows, 99);
    now = T0 + 81 * 60_000;
    await a.tick(signal);
    assert.equal(f.exports.length, 18);
  });

  it('保留期限:刪除超過天數的本系統檔案、manifest 記 expired;其他檔不動;0 = 不刪', async () => {
    const d = dirs();
    mkdirSync(path.join(d.dir, '2026'));
    for (const n of ['pa_traffic_2026-10-28.parquet', 'pa_traffic_2026-10-28.parquet.sha256', 'pa_threat_2026-10-29.parquet', 'pa_heat_1d_2026-10-28.parquet', 'other.txt']) writeFileSync(path.join(d.dir, '2026', n), 'x');
    const f = fakeCh();
    const keep0 = new Archiver({ ch: f.ch, cold: f.cold, lock: memLock(), log, pauseMs: 0, freeBytes: async () => Infinity, now: () => T0 }, opts(d, { keepDays: 0 }));
    await keep0.retention('2026-11-12');
    assert.equal(readdirSync(path.join(d.dir, '2026')).length, 5);
    const a = new Archiver({ ch: f.ch, cold: f.cold, lock: memLock(), log, pauseMs: 0, freeBytes: async () => Infinity, now: () => T0 }, opts(d, { keepDays: 14 }));
    await a.retention('2026-11-12');
    // 2026-11-12 − 14 天 = 10-29:10-28 刪除、10-29 保留
    assert.deepEqual(readdirSync(path.join(d.dir, '2026')).sort(), ['other.txt', 'pa_threat_2026-10-29.parquet']);
    assert.equal(f.manifest.get('traffic:2026-10-28')?.status, 'expired');
    assert.equal(f.manifest.get('heat_1d:2026-10-28')?.status, 'expired');
    assert.equal(f.manifest.has('threat:2026-10-29'), false);
  });

  it('啟動時清掉中斷留下的暫存檔', async () => {
    const d = dirs();
    mkdirSync(d.staging, { recursive: true });
    writeFileSync(path.join(d.staging, 'pa_traffic_2026-11-11.parquet.part'), 'x');
    writeFileSync(path.join(d.staging, 'pa_traffic_hourly_src_2026-11-11.parquet.part'), 'x');
    writeFileSync(path.join(d.staging, 'keep.txt'), 'x');
    const f = fakeCh();
    await new Archiver({ ch: f.ch, cold: f.cold, lock: memLock(), log, pauseMs: 0, freeBytes: async () => Infinity }, opts(d)).cleanStaging();
    assert.deepEqual(readdirSync(d.staging), ['keep.txt']);
  });

  it('告警天數預設:正式區 25、測試區(TTL 3)2', () => {
    assert.equal(defaultAlertDays(30), 25);
    assert.equal(defaultAlertDays(3), 2);
    assert.equal(defaultAlertDays(1), 1);
    assert.deepEqual(archiveHeartbeatFields(null), { archiveState: 'disabled' });
  });
});

describe('冷歸檔設定(netops-ingest)', () => {
  const pw = path.join(tmpRoot, 'pw');
  writeFileSync(pw, 'secret-value');
  const base = { GW_ENV: 'test', REDIS_URL: 'redis://r:6379/0', CLICKHOUSE_URL: 'http://ch:8123', CLICKHOUSE_USER: 'netops_writer', CLICKHOUSE_PASSWORD_FILE: pw };

  it('預設關閉;開啟時需要冷查詢密碼;測試區保留 14 天、告警 2 天', () => {
    assert.equal(loadIngestConfig(base).archive, null);
    assert.throws(() => loadIngestConfig({ ...base, NETOPS_ARCHIVE_ENABLED: '1' }), /CLICKHOUSE_COLD_PASSWORD_FILE/);
    assert.throws(() => loadIngestConfig({ ...base, NETOPS_ARCHIVE_ENABLED: 'yes' }), IngestConfigError);
    const a = loadIngestConfig({ ...base, NETOPS_ARCHIVE_ENABLED: '1', CLICKHOUSE_COLD_PASSWORD_FILE: pw }).archive!;
    assert.deepEqual({ dir: a.dir, staging: a.staging, keepDays: a.keepDays, alertDays: a.alertDays, user: a.cold.user }, { dir: '/archive', staging: '/var/lib/netops-ingest/staging', keepDays: 14, alertDays: 2, user: 'netops_cold' });
    assert.throws(() => loadIngestConfig({ ...base, NETOPS_ARCHIVE_ENABLED: '1', CLICKHOUSE_COLD_PASSWORD_FILE: pw, INGEST_ARCHIVE_DIR: '/archive/../etc' }), /絕對路徑/);
  });

  it('正式區:預設不刪;保留天數設定時至少 366(CQ12)', () => {
    const prod = { ...base, GW_ENV: 'prod', NETOPS_ARCHIVE_ENABLED: '1', CLICKHOUSE_COLD_PASSWORD_FILE: pw };
    const a = loadIngestConfig(prod).archive!;
    assert.equal(a.keepDays, 0);
    assert.equal(a.alertDays, 25);
    assert.throws(() => loadIngestConfig({ ...prod, INGEST_ARCHIVE_KEEP_DAYS: '30' }), /至少 366/);
    assert.equal(loadIngestConfig({ ...prod, INGEST_ARCHIVE_KEEP_DAYS: '400' }).archive!.keepDays, 400);
  });
});

describe('冷明細(netops-api,C4 / V-a 冷路由)', () => {
  const entry = (kind: ArchiveKind, day: string, status: ManifestEntry['status']): ManifestEntry => ({ day, kind, status, rows: 1, bytes: 1, sha256: '', path: '', error: '', updatedAt: 0 });
  const quiet = { warn: () => undefined };
  const filter = { fromMs: Date.parse('2026-11-01T22:00:00+08:00'), toMs: Date.parse('2026-11-02T02:00:00+08:00') };

  it('缺的日子與狀態:TRAFFIC 明細另外要威脅歸檔', () => {
    const m = missingDays([entry('traffic', '2026-11-01', 'ok'), entry('threat', '2026-11-01', 'expired'), entry('traffic', '2026-11-02', 'failed')], ['traffic', 'threat'], ['2026-11-01', '2026-11-02']);
    assert.deepEqual(m, [
      { type: 'traffic', day: '2026-11-02', status: 'failed' },
      { type: 'threat', day: '2026-11-01', status: 'expired' },
      { type: 'threat', day: '2026-11-02', status: 'missing' },
    ]);
  });

  it('期間內有一天沒歸檔:404 NETOPS_COLD_ARCHIVE_NOT_FOUND,不送查詢', async () => {
    let queried = 0;
    const client: ColdFileClient = { parquetCount: async () => 0, manifest: async () => [entry('traffic', '2026-11-01', 'ok'), entry('threat', '2026-11-01', 'ok')], rows: async () => (queried++, []) };
    const err = await createColdSlice(client, quiet)
      .query('traffic', filter, 10, 'time', signal)
      .catch((e: unknown) => e);
    assert.ok(err instanceof AppError);
    assert.equal(err.status, 404);
    assert.equal(err.code, 'NETOPS_COLD_ARCHIVE_NOT_FOUND');
    assert.deepEqual((err.details as { missing: unknown[] }).missing.length, 2);
    assert.equal(queried, 0);
  });

  it('都歸檔了:查 Parquet 子查詢;檔案讀不到(107)→ 404 unreadable;其他錯誤 → 503,不帶原文', async () => {
    const ok = ['2026-11-01', '2026-11-02'].flatMap((d) => [entry('traffic', d, 'ok'), entry('threat', d, 'ok')]);
    const sqls: string[] = [];
    const client: ColdFileClient = { parquetCount: async () => 0, manifest: async () => ok, rows: async <T>(sql: string) => (sqls.push(sql), [] as T[]) };
    const r = await createColdSlice(client, quiet).query('traffic', filter, 10, 'time', signal);
    assert.equal(r.summary.sessions, 0);
    assert.ok(sqls.every((s) => /FROM \(SELECT toDateTime\(event_time, 'Asia\/Taipei'\) AS event_time/.test(s)));
    assert.ok(sqls.some((s) => /pa_threat_2026-11-02\.parquet/.test(s)));

    const fail = (code: number): ColdFileClient => ({ ...client, rows: async () => Promise.reject(new ClickHouseError('ClickHouse HTTP 500:secret path /var/lib', code, 500)) });
    const e1 = await createColdSlice(fail(107), quiet).query('threat', filter, 10, 'time', signal).catch((e: unknown) => e);
    assert.ok(e1 instanceof AppError && e1.status === 404);
    assert.equal((e1.details as { missing: { status: string }[] }).missing[0]!.status, 'unreadable');
    const e2 = await createColdSlice(fail(241), quiet).query('threat', filter, 10, 'time', signal).catch((e: unknown) => e);
    assert.ok(e2 instanceof AppError && e2.status === 503);
    assert.doesNotMatch(e2.message, /secret path/);
  });

  it('冷查詢鎖:refresh 只延長自己的鎖', async () => {
    const lock = memLock();
    assert.equal(await lock.acquire('a'), true);
    assert.equal(await lock.refresh('a'), true);
    assert.equal(await lock.refresh('b'), false);
    await lock.release('a');
    assert.equal(lock.held(), null);
    assert.equal(existsSync(tmpRoot), true);
  });
});

describe('審查修正(C4)', () => {
  it('剩餘空間不足:不匯出,狀態 disk-low', async () => {
    const d = dirs();
    const f = fakeCh({ 'traffic:2026-11-11': 1 });
    const a = new Archiver({ ch: f.ch, cold: f.cold, lock: memLock(), log, pauseMs: 0, freeBytes: async () => MIN_FREE_BYTES - 1, now: () => T0 }, opts(d, { alertDays: 5 }));
    await a.tick(signal);
    assert.deepEqual(f.exports, []);
    assert.equal(a.status.state, 'disk-low');
  });

  it('單一檔案超過上限:中止、不留檔案,記 failed', async () => {
    const d = dirs();
    const f = fakeCh({ 'traffic:2026-11-11': 1 });
    const a = new Archiver({ ch: f.ch, cold: f.cold, lock: memLock(), log, pauseMs: 0, freeBytes: async () => Infinity, now: () => T0 }, opts(d, { maxBytes: 5 }));
    await assert.rejects(a.archiveOne('traffic', '2026-11-11', signal), /超過上限/);
    assert.deepEqual(readdirSync(d.staging), []);
    assert.equal(existsSync(path.join(d.dir, '2026', 'pa_traffic_2026-11-11.parquet')), false);
  });

  it('一輪最多原始表 6 個檔、彙總表 15 個檔;歸檔時預約,結束後清掉;預約期間 netops-api 拿不到鎖', async () => {
    const d = dirs();
    const f = fakeCh();
    const lock = memLock();
    const a = new Archiver({ ch: f.ch, cold: f.cold, lock, log, pauseMs: 0, freeBytes: async () => Infinity, now: () => T0 }, { ...opts(d), ttlDays: { traffic: 10, threat: 10 } });
    await a.tick(signal);
    assert.equal(raw(f.exports).length, 6);
    assert.equal(derivedOnly(f.exports).length, 15);
    // 兩種上限涵蓋同樣 3 天(原始表先歸檔,彙總表不會因原始表後到而多做一次)
    assert.deepEqual([...new Set(f.exports.map((x) => x.split(':')[1]))], ['2026-11-03', '2026-11-04', '2026-11-05']);
    assert.equal(lock.reserved(), false);
    await lock.reserve(60_000);
    assert.equal(await lock.acquire('api'), false);
    assert.equal(await lock.acquire('ingest', { ignoreReservation: true }), true);
  });

  it('心跳 / manifest 的錯誤訊息不帶檔案路徑;fs 錯誤只留代碼', () => {
    assert.equal(brief(Object.assign(new Error("EACCES: permission denied, open '/archive/2026/x.parquet.tmp'"), { code: 'EACCES' })), '檔案系統錯誤 EACCES');
    assert.equal(brief(new Error('Cannot read /var/lib/clickhouse/user_files/archive/2026/a.parquet')), 'Cannot read <path>');
  });

  it('保留天數不能少於原始表保留', () => {
    const pw = path.join(tmpRoot, 'pw2');
    writeFileSync(pw, 'x');
    const env = { GW_ENV: 'test', REDIS_URL: 'redis://r:6379/0', CLICKHOUSE_URL: 'http://ch:8123', CLICKHOUSE_USER: 'netops_writer', CLICKHOUSE_PASSWORD_FILE: pw, NETOPS_ARCHIVE_ENABLED: '1', CLICKHOUSE_COLD_PASSWORD_FILE: pw };
    assert.throws(() => loadIngestConfig({ ...env, INGEST_ARCHIVE_KEEP_DAYS: '2' }), /不能少於/);
    assert.equal(loadIngestConfig(env).archive!.maxBytes, 4096 * 1024 * 1024);
  });

  it('manifest 的 updated_at 遞增(時鐘回跳時仍比上一筆新)', async () => {
    const d = dirs();
    const f = fakeCh({ 'traffic:2026-11-11': 1 });
    let now = T0;
    const a = new Archiver({ ch: f.ch, cold: f.cold, lock: memLock(), log, pauseMs: 0, freeBytes: async () => Infinity, now: () => now }, opts(d));
    const e1 = await a.archiveOne('traffic', '2026-11-11', signal);
    now = T0 - 60_000;
    const e2 = await a.archiveOne('traffic', '2026-11-11', signal);
    assert.ok(e2.updatedAt > e1.updatedAt);
  });
});
