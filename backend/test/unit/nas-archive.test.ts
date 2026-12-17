/**
 * NS-7 單元測試:NAS 每日雙份 Parquet 冷歸檔(NasArchiver,NQ4 / NQ10 / NQ21):
 *   - 兩份寫入(本機主要 + NAS 副本)、各自雜湊核對
 *   - NAS 複製失敗(寫入失敗 / 雜湊不符)絕不影響或刪除本機那份,manifest 標記 nasCopy: failed 並每小時重試
 *   - NAS 標記檔不存在 → 本機仍完成,NAS 不寫入、狀態 nas-missing
 *   - 本機標記檔不存在 → 不寫入、狀態 local-missing
 *   - 本機雜湊或列數不符 → 歸檔失敗、清掉暫存、不複製到 NAS
 *   - 敏感資料夾清單為空(nas_file_ops 0 筆)→ 不建檔仍正確記進 manifest status='ok' rows=0
 *   - exportSql('nas_events') 防禦性遮罩 0x0014 arg_5;exportSql('nas_file_ops') 過濾 sensitive = 1
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import {
  addDays,
  exportSql,
  type ArchiveKind,
  type ArchiveWriterClient,
  type ColdFileClient,
  type ManifestEntry,
} from '../../src/infra/clickhouse/archive.js';
import { COLD_RESERVE_KEY, createColdLock, type ColdLock } from '../../src/infra/redis/cold-lock.js';
import { ARCHIVE_MARKER } from '../../src/ingest/archive.js';
import {
  NAS_COPY_FAILED_PREFIX,
  NAS_COPY_MISSING_TAG,
  nasArchiveHeartbeatFields,
  NasArchiver,
} from '../../src/ingest/nas-archive.js';

const tmpRoot = mkdtempSync(path.join(os.tmpdir(), 'netops-nas-archive-'));
after(() => rmSync(tmpRoot, { recursive: true, force: true }));

let seq = 0;
function makeDirs(opts: { localMarker?: boolean; nasMarker?: boolean } = {}) {
  const base = path.join(tmpRoot, String(seq++));
  const localDir = path.join(base, 'local');
  const nasDir = path.join(base, 'nas');
  const staging = path.join(base, 'staging');
  mkdirSync(localDir, { recursive: true });
  mkdirSync(nasDir, { recursive: true });
  if (opts.localMarker ?? true) writeFileSync(path.join(localDir, ARCHIVE_MARKER), '');
  if (opts.nasMarker ?? true) writeFileSync(path.join(nasDir, ARCHIVE_MARKER), '');
  return { localDir, nasDir, staging };
}

function fakeCh(rows: Record<string, number> = {}) {
  const manifest = new Map<string, ManifestEntry>();
  const parquetRows: Record<string, number> = {};
  const k = (kind: ArchiveKind, day: string) => `${kind}:${day}`;
  const ch: ArchiveWriterClient = {
    async exportParquet(kind, day) {
      const body = Buffer.from(`PAR1-NAS-${kind}-${day}-${rows[k(kind, day)] ?? 0}`);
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
  return { ch, cold, manifest, rows, parquetRows };
}

function memLock(): ColdLock {
  let held: string | null = null;
  let reserved = false;
  return createColdLock({
    set: async (_k, v) => (held ? null : ((held = v), 'OK')),
    get: async () => (reserved ? '1' : null),
    async eval(script, _n, k, v) {
      if (k === COLD_RESERVE_KEY) return (reserved = script.includes("'set'")), 1;
      return held === v ? (script.includes('pexpire') ? 1 : ((held = null), 1)) : 0;
    },
    quit: async () => 'OK',
  });
}

const T0 = Date.parse('2026-12-15T03:00:00+08:00');
const DAY = '2026-12-14';
const signal = new AbortController().signal;

describe('NS-7: exportSql 防禦性規則與過濾', () => {
  it('nas_events 匯出 SQL 含 0x0014 arg_5 防禦性替換;nas_file_ops 僅匯出 sensitive = 1', () => {
    const evSql = exportSql('nas_events');
    assert.ok(evSql.includes('netops.nas_events'));
    assert.ok(evSql.includes("event_id = '0x0014'"));
    assert.ok(evSql.includes('<redacted>'));

    const foSql = exportSql('nas_file_ops');
    assert.ok(foSql.includes('netops.nas_file_ops'));
    assert.ok(foSql.includes('sensitive = 1'));
  });
});

describe('NS-7: NasArchiver 雙份歸檔(NQ10)與邊界情境', () => {
  it('兩份成功寫入:本機主要 + NAS 副本檔案、.sha256 與 manifest 皆一致', async () => {
    const dirs = makeDirs();
    const fc = fakeCh({ [`nas_events:${DAY}`]: 42, [`nas_file_ops:${DAY}`]: 7 });
    const a = new NasArchiver(
      { ch: fc.ch, cold: fc.cold, lock: memLock(), log: () => undefined, now: () => T0, pauseMs: 0, freeBytes: async () => 100 * 1024 ** 3 },
      { ...dirs, keepDays: 14, alertDays: 2, ttlDays: { nas_events: 3, nas_file_ops: 2 }, maxBytes: 1024 ** 2 },
    );

    await a.tick(signal);
    assert.equal(a.status.state, 'ok');
    assert.equal(a.status.nasCopyState, 'ok');
    assert.equal(a.status.nasCopyPending, 0);

    for (const kind of ['nas_events', 'nas_file_ops'] as const) {
      const localFile = path.join(dirs.localDir, '2026', `${kind}_${DAY}.parquet`);
      const nasFile = path.join(dirs.nasDir, '2026', `${kind}_${DAY}.parquet`);
      assert.ok(existsSync(localFile), `本機主要檔存在: ${kind}`);
      assert.ok(existsSync(`${localFile}.sha256`));
      assert.ok(existsSync(nasFile), `NAS 副本檔存在: ${kind}`);
      assert.ok(existsSync(`${nasFile}.sha256`));
      assert.deepEqual(readFileSync(localFile), readFileSync(nasFile));
      const sha = createHash('sha256').update(readFileSync(localFile)).digest('hex');
      const m = fc.manifest.get(`${kind}:${DAY}`);
      assert.equal(m?.status, 'ok');
      assert.equal(m?.error, '');
      assert.equal(m?.sha256, sha);
    }
  });

  it('NAS 副本雜湊不符(失敗):不影響也不刪除本機那份,manifest 記 nasCopy: failed,1 小時後重試成功', async () => {
    const dirs = makeDirs();
    const fc = fakeCh({ [`nas_events:${DAY}`]: 10, [`nas_file_ops:${DAY}`]: 0 });
    let corruptNas = true;
    let clock = T0;
    const a = new NasArchiver(
      {
        ch: fc.ch,
        cold: fc.cold,
        lock: memLock(),
        log: () => undefined,
        now: () => clock,
        pauseMs: 0,
        freeBytes: async () => 100 * 1024 ** 3,
        nasSha256File: async (p) => (corruptNas ? '0'.repeat(64) : createHash('sha256').update(readFileSync(p)).digest('hex')),
      },
      { ...dirs, keepDays: 14, alertDays: 2, ttlDays: { nas_events: 2, nas_file_ops: 2 }, maxBytes: 1024 ** 2 },
    );

    await a.tick(signal);
    const localFile = path.join(dirs.localDir, '2026', `nas_events_${DAY}.parquet`);
    const nasFile = path.join(dirs.nasDir, '2026', `nas_events_${DAY}.parquet`);
    assert.ok(existsSync(localFile), '本機主要一份完好無損');
    assert.ok(!existsSync(nasFile), '雜湊不符的 NAS 檔不會改名生效');
    assert.equal(a.status.state, 'ok', 'NAS 失敗不影響本機歸檔狀態');
    assert.equal(a.status.nasCopyState, 'failed');
    assert.equal(a.status.nasCopyPending, 1);

    const m1 = fc.manifest.get(`nas_events:${DAY}`);
    assert.equal(m1?.status, 'ok');
    assert.ok(m1?.error.startsWith(NAS_COPY_FAILED_PREFIX), m1?.error);

    // 1 小時後 NAS 恢復 → 重試複製成功並清除 manifest error
    corruptNas = false;
    clock += 3_600_001;
    await a.tick(signal);
    assert.ok(existsSync(nasFile));
    assert.equal(a.status.nasCopyState, 'ok');
    assert.equal(a.status.nasCopyPending, 0);
    assert.equal(fc.manifest.get(`nas_events:${DAY}`)?.error, '');
  });

  it('NAS 標記檔不存在:本機照常歸檔,NAS 不寫任何檔、心跳 nasArchiveNasCopyState=nas-missing', async () => {
    const dirs = makeDirs({ localMarker: true, nasMarker: false });
    const fc = fakeCh({ [`nas_events:${DAY}`]: 15, [`nas_file_ops:${DAY}`]: 0 });
    const a = new NasArchiver(
      { ch: fc.ch, cold: fc.cold, lock: memLock(), log: () => undefined, now: () => T0, pauseMs: 0, freeBytes: async () => 100 * 1024 ** 3 },
      { ...dirs, keepDays: 14, alertDays: 2, ttlDays: { nas_events: 2, nas_file_ops: 2 }, maxBytes: 1024 ** 2 },
    );

    await a.tick(signal);
    assert.equal(a.status.state, 'ok');
    assert.equal(a.status.nasCopyState, 'nas-missing');
    assert.ok(existsSync(path.join(dirs.localDir, '2026', `nas_events_${DAY}.parquet`)));
    assert.ok(!existsSync(path.join(dirs.nasDir, '2026')));
    assert.equal(fc.manifest.get(`nas_events:${DAY}`)?.error, NAS_COPY_MISSING_TAG);

    const hb = nasArchiveHeartbeatFields(a);
    assert.equal(hb.nasArchiveState, 'ok');
    assert.equal(hb.nasArchiveNasCopyState, 'nas-missing');
    assert.equal(hb.nasArchiveNasCopyPending, '1');
  });

  it('敏感資料夾清單為空(nas_file_ops 0 筆):不建立空檔仍正確記進 manifest status=ok rows=0', async () => {
    const dirs = makeDirs();
    const fc = fakeCh({ [`nas_events:${DAY}`]: 5, [`nas_file_ops:${DAY}`]: 0 });
    const a = new NasArchiver(
      { ch: fc.ch, cold: fc.cold, lock: memLock(), log: () => undefined, now: () => T0, pauseMs: 0, freeBytes: async () => 100 * 1024 ** 3 },
      { ...dirs, keepDays: 14, alertDays: 2, ttlDays: { nas_events: 2, nas_file_ops: 2 }, maxBytes: 1024 ** 2 },
    );

    await a.tick(signal);
    assert.equal(a.status.state, 'ok');
    assert.equal(a.status.nasCopyState, 'ok');
    const m = fc.manifest.get(`nas_file_ops:${DAY}`);
    assert.equal(m?.status, 'ok');
    assert.equal(m?.rows, 0);
    assert.equal(m?.bytes, 0);
    assert.equal(m?.path, '');
    assert.ok(!existsSync(path.join(dirs.localDir, '2026', `nas_file_ops_${DAY}.parquet`)));
  });

  it('本機標記檔不存在 → local-missing 不寫入;本機列數不符 → 本機失敗且不複製 NAS', async () => {
    const dirsNoLocal = makeDirs({ localMarker: false, nasMarker: true });
    const fc1 = fakeCh({ [`nas_events:${DAY}`]: 5 });
    const a1 = new NasArchiver(
      { ch: fc1.ch, cold: fc1.cold, lock: memLock(), log: () => undefined, now: () => T0, pauseMs: 0, freeBytes: async () => 100 * 1024 ** 3 },
      { ...dirsNoLocal, keepDays: 14, alertDays: 2, ttlDays: { nas_events: 2, nas_file_ops: 2 }, maxBytes: 1024 ** 2 },
    );
    await a1.tick(signal);
    assert.equal(a1.status.state, 'local-missing');
    assert.ok(!existsSync(path.join(dirsNoLocal.localDir, '2026')));

    const dirs2 = makeDirs();
    const fc2 = fakeCh({ [`nas_events:${DAY}`]: 10, [`nas_file_ops:${DAY}`]: 0 });
    fc2.parquetRows[`nas_events:${DAY}`] = 9; // 列數不符
    const a2 = new NasArchiver(
      { ch: fc2.ch, cold: fc2.cold, lock: memLock(), log: () => undefined, now: () => T0, pauseMs: 0, freeBytes: async () => 100 * 1024 ** 3 },
      { ...dirs2, keepDays: 14, alertDays: 2, ttlDays: { nas_events: 2, nas_file_ops: 2 }, maxBytes: 1024 ** 2 },
    );
    await a2.tick(signal);
    assert.equal(a2.status.state, 'failing');
    assert.equal(fc2.manifest.get(`nas_events:${DAY}`)?.status, 'failed');
    assert.ok(!existsSync(path.join(dirs2.localDir, '2026', `nas_events_${DAY}.parquet`)));
    assert.ok(!existsSync(path.join(dirs2.nasDir, '2026', `nas_events_${DAY}.parquet`)));
  });

  it('保留期限清理同步刪除本機與 NAS 過期檔並記 manifest expired', async () => {
    const dirs = makeDirs();
    const oldDay = '2026-11-01';
    for (const base of [dirs.localDir, dirs.nasDir]) {
      mkdirSync(path.join(base, '2026'), { recursive: true });
      writeFileSync(path.join(base, '2026', `nas_events_${oldDay}.parquet`), 'old');
      writeFileSync(path.join(base, '2026', `nas_events_${oldDay}.parquet.sha256`), 'sha');
    }
    const fc = fakeCh({ [`nas_events:${DAY}`]: 1, [`nas_file_ops:${DAY}`]: 0 });
    const a = new NasArchiver(
      { ch: fc.ch, cold: fc.cold, lock: memLock(), log: () => undefined, now: () => T0, pauseMs: 0, freeBytes: async () => 100 * 1024 ** 3 },
      { ...dirs, keepDays: 14, alertDays: 2, ttlDays: { nas_events: 2, nas_file_ops: 2 }, maxBytes: 1024 ** 2 },
    );

    await a.tick(signal);
    assert.ok(!existsSync(path.join(dirs.localDir, '2026', `nas_events_${oldDay}.parquet`)));
    assert.ok(!existsSync(path.join(dirs.nasDir, '2026', `nas_events_${oldDay}.parquet`)));
    assert.equal(fc.manifest.get(`nas_events:${oldDay}`)?.status, 'expired');
  });

  it('S3: NAS 副本超過 ClickHouse 保留天數(2 天)但在歸檔保留期(14 天)內仍持續重試補複製', async () => {
    const dirs = makeDirs();
    const olderDay = '2026-12-10'; // 距 2026-12-15 已 5 天,超出 nas_file_ops 測試區 TTL 2 天,但在 keepDays 14 天內
    const content = Buffer.from('PAR1-LOCAL-PRIMARY-BACKUP');
    const sha = createHash('sha256').update(content).digest('hex');
    mkdirSync(path.join(dirs.localDir, '2026'), { recursive: true });
    writeFileSync(path.join(dirs.localDir, '2026', `nas_file_ops_${olderDay}.parquet`), content);
    writeFileSync(path.join(dirs.localDir, '2026', `nas_file_ops_${olderDay}.parquet.sha256`), `${sha}  nas_file_ops_${olderDay}.parquet\n`);

    const fc = fakeCh({ [`nas_events:${DAY}`]: 0, [`nas_file_ops:${DAY}`]: 0 });
    await fc.ch.writeManifest([
      {
        day: olderDay,
        kind: 'nas_file_ops',
        status: 'ok',
        rows: 5,
        bytes: content.length,
        sha256: sha,
        path: `2026/nas_file_ops_${olderDay}.parquet`,
        error: NAS_COPY_MISSING_TAG,
        updatedAt: T0 - 5 * 86_400_000,
      },
    ]);

    const a = new NasArchiver(
      { ch: fc.ch, cold: fc.cold, lock: memLock(), log: () => undefined, now: () => T0, pauseMs: 0, freeBytes: async () => 100 * 1024 ** 3 },
      { ...dirs, keepDays: 14, alertDays: 2, ttlDays: { nas_events: 3, nas_file_ops: 2 }, maxBytes: 1024 ** 2 },
    );

    await a.tick(signal);
    const nasFile = path.join(dirs.nasDir, '2026', `nas_file_ops_${olderDay}.parquet`);
    assert.ok(existsSync(nasFile), '超出 ClickHouse 1 天 TTL 仍依歸檔保留期從本機主要檔補複製到 NAS');
    assert.deepEqual(readFileSync(nasFile), content);
    assert.equal(fc.manifest.get(`nas_file_ops:${olderDay}`)?.error, '');
    assert.equal(a.status.nasCopyState, 'ok');
    assert.equal(a.status.nasCopyPending, 0);
  });
});
